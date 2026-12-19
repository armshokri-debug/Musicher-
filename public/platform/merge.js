// Deterministic merge policies for the per-record families. Pure functions
// only: no storage, no network, no clock. Both this module and the ledger
// service (service.js) resolve conflicts with the same rules, so the
// outcome is the same whichever side merges first.
//
// Record shape: {key, family, rev:{updatedAt, deviceId}, data, deleted}
// - completed  union of completions; a newer-revision tombstone removes one.
// - review     latest lastReviewed wins; same day, higher intervalIdx wins.
// - score      higher bestTest wins; tie, later lastPlayed wins.
// - setting    last writer wins by revision.
// - assignment server-authoritative list; tombstones remove entries.
// Unknown families are ignored (never invented here).

const tsOf = (rev) => {
  if (!rev) return 0;
  const value = rev.updatedAt;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
};

// Total order over revisions: timestamp first, deviceId as the tiebreak so
// two devices writing the same millisecond still converge.
const isNewer = (a, b) => {
  const ta = tsOf(a && a.rev);
  const tb = tsOf(b && b.rev);
  if (ta !== tb) return ta > tb;
  const da = (a && a.rev && a.rev.deviceId) || "";
  const db = (b && b.rev && b.rev.deviceId) || "";
  return da > db;
};

const newer = (a, b) => (isNewer(a, b) ? a : b);

// A tombstone beats an older live record regardless of family policy.
const tombstoneWins = (local, server) => {
  if (local && local.deleted && server && !server.deleted) return isNewer(local, server) ? local : null;
  if (server && server.deleted && local && !local.deleted) return isNewer(server, local) ? server : null;
  return null;
};

const mergeCompleted = (local, server) => {
  const tombstone = tombstoneWins(local, server);
  if (tombstone) return tombstone;
  const winner = newer(local, server);
  return {
    ...winner,
    data: {done: true},
    deleted: !!(local.deleted && server.deleted)
  };
};

const mergeReview = (local, server) => {
  const tombstone = tombstoneWins(local, server);
  if (tombstone) return tombstone;
  const ld = (local && local.data) || {};
  const sd = (server && server.data) || {};
  const localDay = ld.lastReviewed ? String(ld.lastReviewed).slice(0, 10) : null;
  const serverDay = sd.lastReviewed ? String(sd.lastReviewed).slice(0, 10) : null;
  let winner;
  if (localDay && serverDay && localDay === serverDay) {
    winner = (sd.intervalIdx || 0) > (ld.intervalIdx || 0) ? server : local;
  } else {
    winner = String(ld.lastReviewed || "") > String(sd.lastReviewed || "") ? local : server;
  }
  const loser = winner === local ? server : local;
  return {
    ...winner,
    data: {...(loser && loser.data || {}), ...winner.data},
    deleted: !!(local.deleted && server.deleted)
  };
};

const mergeScore = (local, server) => {
  const tombstone = tombstoneWins(local, server);
  if (tombstone) return tombstone;
  const ld = (local && local.data) || {};
  const sd = (server && server.data) || {};
  const lb = ld.bestTest || 0;
  const sb = sd.bestTest || 0;
  let winner;
  if (sb > lb) winner = server;
  else if (lb > sb) winner = local;
  else winner = String(sd.lastPlayed || "") > String(ld.lastPlayed || "") ? server : local;
  const loser = winner === local ? server : local;
  return {
    ...winner,
    data: {...(loser && loser.data || {}), ...winner.data},
    deleted: !!(local.deleted && server.deleted)
  };
};

const mergeSetting = (local, server) => ({...newer(local, server), deleted: !!(local.deleted && server.deleted)});

const mergeAssignment = (local, server) => server;

const POLICIES = {
  completed: mergeCompleted,
  review: mergeReview,
  score: mergeScore,
  setting: mergeSetting,
  assignment: mergeAssignment
};

// Merges two record maps keyed by record key into one, applying the family
// policy per key. Records present on only one side pass through. Unknown
// families and malformed records are ignored.
export function mergeFamilies(localRecords, serverRecords) {
  const merged = {};
  const keys = new Set([...Object.keys(localRecords || {}), ...Object.keys(serverRecords || {})]);
  for (const key of keys) {
    const local = (localRecords || {})[key];
    const server = (serverRecords || {})[key];
    if (local && !local.family) continue;
    if (server && !server.family) continue;
    const family = (local && local.family) || (server && server.family);
    const policy = POLICIES[family];
    if (!policy) continue;
    if (local && server) merged[key] = policy(local, server);
    else merged[key] = local || server;
  }
  return merged;
}
