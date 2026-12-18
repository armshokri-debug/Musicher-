// Offline-first synchronization client. Local writes are always
// authoritative for the learner; the server is a ledger with per-record
// compare-and-set. Conflicts are resolved with the deterministic family
// merge policies and re-pushed; interrupted pushes are safe because every
// push is idempotent for identical revisions.
import {mergeFamilies} from "./merge.js";
import {randomToken} from "./oidc.js";

const SYNC_STATE_KEY = "musicher_sync_state";

export function loadSyncState(storage) {
  try {
    return JSON.parse(storage.getItem(SYNC_STATE_KEY) || "{}") || {};
  } catch (err) {
    return {};
  }
}

export function saveSyncState(storage, state) {
  storage.setItem(SYNC_STATE_KEY, JSON.stringify(state));
}

export function createSyncClient({endpoint, storage, journal, getAccessToken, now = () => Date.now()}) {
  const persisted = loadSyncState(storage);
  const state = {
    deviceId: persisted.deviceId || randomToken(),
    cursor: persisted.cursor || 0,
    lastSyncAt: persisted.lastSyncAt || null,
    pendingServer: persisted.pendingServer || []
  };
  const persist = () => saveSyncState(storage, state);
  persist();

  const authHeaders = (token) => ({
    Authorization: "Bearer " + token,
    "Content-Type": "application/json"
  });

  return {
    deviceId: state.deviceId,
    lastSyncAt: () => state.lastSyncAt,
    pendingServer: () => (state.pendingServer || []).slice(),
    // Push local records, resolving conflicts with the deterministic
    // policies (bounded rounds), then pull records newer than the cursor.
    // Pulled records are held as "pending server changes": applying them
    // into the local stores is an explicit learner action, so a sync can
    // never silently rewrite local progress.
    async sync() {
      const token = await getAccessToken();
      if (!token) throw new Error("session-expired");
      const results = [];
      let records = journal.localRecords(now());
      for (let round = 0; round < 3; round++) {
        const response = await fetch(endpoint + "/sync/push", {
          method: "POST",
          headers: authHeaders(token),
          body: JSON.stringify({records: Object.values(records)})
        });
        if (response.status === 401) throw new Error("session-expired");
        if (!response.ok) throw new Error("sync-push-failed");
        const body = await response.json();
        results.push(...(body.results || []));
        const conflicts = (body.results || []).filter((result) => result.status === "conflict");
        if (conflicts.length === 0) break;
        for (const conflict of conflicts) {
          records = mergeFamilies(records, {[conflict.key]: conflict.current});
          records[conflict.key] = {...records[conflict.key], rev: {updatedAt: now(), deviceId: state.deviceId}};
        }
      }
      const pullResponse = await fetch(endpoint + "/sync/pull?since=" + encodeURIComponent(state.cursor || 0), {
        headers: authHeaders(token)
      });
      if (pullResponse.status === 401) throw new Error("session-expired");
      if (!pullResponse.ok) throw new Error("sync-pull-failed");
      const pullBody = await pullResponse.json();
      state.cursor = Math.max(Number(state.cursor) || 0, Number(pullBody.cursor) || 0);
      // This device's own push echoes are not server changes: they are
      // already local. Everything else is held for explicit apply.
      state.pendingServer = (pullBody.records || []).filter((record) => !record.rev || record.rev.deviceId !== state.deviceId);
      state.lastSyncAt = now();
      persist();
      return {results, pendingServer: state.pendingServer.slice()};
    },
    // Explicit learner action: merges pulled server records into the local
    // stores with the deterministic policies. Returns the applied count.
    applyServer() {
      const pending = state.pendingServer || [];
      if (pending.length === 0) return {applied: 0, changed: false};
      const before = JSON.stringify(pending.map((r) => [r.key, r.data, !!r.deleted]));
      journal.applyRecords(pending, now());
      const remaining = pending.filter((record) => record.family === "assignment" && !record.deleted);
      state.pendingServer = remaining;
      state.lastAppliedAt = now();
      persist();
      return {applied: pending.length, changed: true, before};
    },
    // Assignments live in their own family; the learner applies them
    // automatically (server-authoritative, no local data is overwritten).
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
