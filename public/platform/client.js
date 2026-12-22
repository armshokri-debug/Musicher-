// Offline-first synchronization client. Local writes are always
// authoritative for the learner; the server is a ledger with per-record
// revision compare-and-set. A push carries the revision number the record
// is based on (durably acked per account); a stale base revision is
// answered with a conflict carrying the current record, which the client
// resolves with the deterministic family policies inside bounded rounds
// and re-pushes against the server's revision. Interrupted pushes are
// safe: only records whose content differs from the last acked push are
// sent, and acked-but-vanished keys become durable tombstones. Sync state,
// acked revisions and the pending-apply queue are isolated per account
// scope, so switching accounts never mixes journals, cursors or
// assignments. Pulled records are held as "pending server changes" and
// applied only by the learner's explicit action; assignments are the
// server-authoritative family and apply automatically.
import {mergeFamilies} from "./merge.js";
import {randomToken} from "./oidc.js";
import {currentScope} from "./scope.js";

const SYNC_STATE_PREFIX = "musicher_sync_state:";
const SEQ_PREFIX = "musicher_sync_seqs:";

const familyOf = (key) => String(key).slice(0, String(key).indexOf(":"));
const contentOf = (record) => JSON.stringify([record.family, record.data === undefined ? null : record.data, !!record.deleted]);
const TOMBSTONE_CONTENT = JSON.stringify(["__tombstone__"]);

export function loadSyncState(storage, scope) {
  try {
    return JSON.parse(storage.getItem(SYNC_STATE_PREFIX + scope) || "{}") || {};
  } catch (err) {
    return {};
  }
}

export function saveSyncState(storage, scope, state) {
  storage.setItem(SYNC_STATE_PREFIX + scope, JSON.stringify(state));
}

export function createSyncClient({endpoint, storage, journal, getAccessToken, scope, now = () => Date.now()}) {
  if (!scope) throw new Error("sync-scope-required");
  const persisted = loadSyncState(storage, scope);
  const state = {
    deviceId: persisted.deviceId || randomToken(),
    cursor: persisted.cursor || 0,
    lastSyncAt: persisted.lastSyncAt || null,
    lastAppliedAt: persisted.lastAppliedAt || null,
    pendingServer: persisted.pendingServer || []
  };
  // Durable per-account sync bookkeeping: the revision each record is
  // based on (acked from the server) and the content last acked as pushed.
  let seqs = {};
  let lastPushed = {};
  try {
    seqs = JSON.parse(storage.getItem(SEQ_PREFIX + scope) || "{}") || {};
    lastPushed = JSON.parse(storage.getItem(SEQ_PREFIX + scope + ":pushed") || "{}") || {};
  } catch (err) {
    seqs = {};
    lastPushed = {};
  }
  const persist = () => saveSyncState(storage, scope, state);
  const persistDurable = () => {
    storage.setItem(SEQ_PREFIX + scope, JSON.stringify(seqs));
    storage.setItem(SEQ_PREFIX + scope + ":pushed", JSON.stringify(lastPushed));
  };
  persist();
  persistDurable();
  const ack = (key, record) => {
    lastPushed[key] = record && !record.deleted ? contentOf(record) : TOMBSTONE_CONTENT;
  };

  const authHeaders = (token) => ({
    Authorization: "Bearer " + token,
    "Content-Type": "application/json"
  });

  // The device's own push echoes are not server changes: they are already
  // local. Everything else is held for explicit apply.
  const pendingOf = (records) => (records || []).filter((record) => !record.rev || record.rev.deviceId !== state.deviceId);

  return {
    deviceId: state.deviceId,
    scope,
    lastSyncAt: () => state.lastSyncAt,
    pendingServer: () => (state.pendingServer || []).slice(),
    // Push local changes, resolving conflicts with the deterministic
    // policies (bounded rounds) against the server's revision, then pull
    // records newer than the cursor.
    async sync() {
      const token = await getAccessToken();
      if (!token) throw new Error("session-expired");
      // Another tab may have moved the live scope since this client was
      // created; syncing then would push another account's local content
      // under this scope. Hard stop before any network call.
      if (currentScope(storage) !== scope) throw new Error("scope-not-active");

      const live = {...journal.localRecords(now())};
      // Durable tombstones: keys this device acked that no longer exist
      // locally (assignment is server-authoritative and never tombstoned
      // by the learner).
      const pushable = {};
      for (const [key, seq] of Object.entries(seqs)) {
        if (live[key]) continue;
        const family = familyOf(key);
        if (family === "assignment") {
          delete seqs[key];
          delete lastPushed[key];
          continue;
        }
        if (lastPushed[key] === TOMBSTONE_CONTENT) continue;
        pushable[key] = {key, family, rev: {updatedAt: now(), deviceId: state.deviceId}, data: null, deleted: true, baseSeq: seq};
      }
      // Content diff: only records whose content differs from the last
      // acked push are sent; everything else stays quiet.
      for (const record of Object.values(live)) {
        const content = contentOf(record);
        if (lastPushed[record.key] === content) continue;
        pushable[record.key] = {...record, baseSeq: seqs[record.key]};
      }

      let pending = Object.values(pushable);
      const results = [];
      for (let round = 0; round < 3; round++) {
        if (pending.length === 0) break;
        const response = await fetch(endpoint + "/sync/push", {
          method: "POST",
          headers: authHeaders(token),
          body: JSON.stringify({records: pending})
        });
        if (response.status === 401) throw new Error("session-expired");
        if (!response.ok) {
          let reason = "";
          try { reason = ": " + ((await response.json()).reason || JSON.stringify(body || {})); } catch (err) {}
          throw new Error("sync-push-failed" + reason);
        }
        const body = await response.json();
        const outcome = body.results || [];
        results.push(...outcome);
        const conflicts = new Map();
        for (const result of outcome) {
          if (result.status === "applied" || result.status === "unchanged") {
            if (result.seq !== undefined) seqs[result.key] = result.seq;
            ack(result.key, pending.find((record) => record.key === result.key));
          } else if (result.status === "conflict" && result.current) {
            conflicts.set(result.key, result.current);
          }
        }
        if (conflicts.size === 0) break;
        // Merge each conflict with the deterministic policy and re-push
        // against the server's revision. Assignments are server-
        // authoritative: they are never re-pushed by the learner.
        const merged = [];
        for (const record of pending) {
          const current = conflicts.get(record.key);
          if (!current) continue; // resolved in this round
          if (record.family === "assignment") continue;
          const combined = mergeFamilies({[record.key]: record}, {[record.key]: current});
          const winner = combined[record.key];
          if (!winner) continue;
          merged.push({...winner, rev: {updatedAt: now(), deviceId: state.deviceId}, baseSeq: current.seq});
        }
        pending = merged;
      }
      persistDurable();

      const pullResponse = await fetch(endpoint + "/sync/pull?since=" + encodeURIComponent(state.cursor || 0), {
        headers: authHeaders(token)
      });
      if (pullResponse.status === 401) throw new Error("session-expired");
      if (!pullResponse.ok) {
        let reason = "";
        try { reason = ": " + JSON.stringify(await pullResponse.json()); } catch (err) {}
        throw new Error("sync-pull-failed" + reason);
      }
      const pullBody = await pullResponse.json();
      state.cursor = Math.max(Number(state.cursor) || 0, Number(pullBody.cursor) || 0);
      // The pending queue is persistent: a new pull merges into it instead
      // of replacing it, so previously pulled-but-unapplied changes are
      // never discarded. A newer revision of the same key supersedes the
      // queued one.
      const merged = new Map((state.pendingServer || []).map((record) => [record.key, record]));
      for (const record of pendingOf(pullBody.records)) {
        const existing = merged.get(record.key);
        if (!existing || ((record.seq ?? Infinity) >= (existing.seq ?? -Infinity))) merged.set(record.key, record);
      }
      state.pendingServer = [...merged.values()].sort((a, b) => (a.seq || 0) - (b.seq || 0));
      state.lastSyncAt = now();
      persist();
      return {results, pendingServer: state.pendingServer.slice()};
    },
    // Explicit learner action: applies pulled server records into the
    // local stores (authoritative; settings are device preferences) and
    // acks their revisions durably. Returns the applied count.
    applyServer() {
      if (currentScope(storage) !== scope) return {applied: 0, changed: false, blocked: true};
      const pending = (state.pendingServer || []).slice().sort((a, b) => (a.seq || 0) - (b.seq || 0));
      if (pending.length === 0) return {applied: 0, changed: false};
      const before = JSON.stringify(pending.map((r) => [r.key, r.data, !!r.deleted]));
      journal.applyRecords(pending, now());
      for (const record of pending) {
        if (record.seq !== undefined) seqs[record.key] = record.seq;
        ack(record.key, record);
      }
      const remaining = pending.filter((record) => record.family === "assignment" && !record.deleted);
      state.pendingServer = remaining;
      state.lastAppliedAt = now();
      persist();
      persistDurable();
      return {applied: pending.length, changed: true, before};
    },
    // Assignments live in their own family; the learner applies them
    // automatically (server-authoritative, no local data is overwritten).
    // Their revisions are never acked: only the educator's ledger owns
    // them, so they cannot become learner tombstones.
    applyAssignments() {
      const pending = (state.pendingServer || []).filter((record) => record.family === "assignment");
      state.pendingServer = (state.pendingServer || []).filter((record) => record.family !== "assignment");
      persist();
      return pending.filter((record) => !record.deleted);
    },
    async createAssignment({learner, lessonId, title, dueAt}) {
      const token = await getAccessToken();
      if (!token) throw new Error("session-expired");
      const response = await fetch(endpoint + "/assignments", {
        method: "POST",
        headers: authHeaders(token),
        body: JSON.stringify({learner, lessonId, title, dueAt})
      });
      if (response.status === 403) throw new Error("forbidden");
      if (!response.ok) throw new Error("assignment-failed");
      return response.json();
    },
    async fetchEducatorData() {
      const token = await getAccessToken();
      if (!token) throw new Error("session-expired");
      const [learners, assignments] = await Promise.all([
        fetch(endpoint + "/learners", {headers: {Authorization: "Bearer " + token}}),
        fetch(endpoint + "/assignments", {headers: {Authorization: "Bearer " + token}})
      ]);
      if (learners.status === 403 || assignments.status === 403) throw new Error("forbidden");
      if (!learners.ok || !assignments.ok) throw new Error("educator-fetch-failed");
      return {learners: (await learners.json()).learners || [], assignments: (await assignments.json()).assignments || []};
    }
  };
}
