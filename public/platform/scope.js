// Account-scoped local progress. The app's three stores stay exactly as
// they are (same keys, same shapes, same guards) but their CONTENT is the
// active scope's: signing in swaps the live stores for the account's
// snapshot, snapshots the previous scope first, and signing out restores
// the guest scope — but only when the signing-out tab owns the live scope
// (another tab may have moved it). A new account is activated only after
// the learner consents: import this device's guest progress into the
// account, or start fresh; the import source is always the guest scope's
// own snapshot, never another account's live stores. Declining keeps the
// guest data in its own scope and never lets it sync under the account.
//
// Activation is resumable: an intent marker is written first and each
// step is idempotent, so a tab closed mid-switch leaves a recoverable
// state (recoverSwitch) instead of a half-swapped one. Pure functions
// over a storage object so the rules are unit-testable and the browser
// just executes them.
export const SCOPE_KEY = "musicher_platform_active_scope";
const SWITCH_KEY = "musicher_platform_switch";
const PREFIX = "musicher_platform_scope:";

const STORES = [
  {name: "app", live: "musicher_app_state_v3", empty: "{}"},
  {name: "habit", live: "musicher_habit", empty: "{}"},
  {name: "score", live: "musicher_score_progress", empty: "{}"}
];

export const GUEST_SCOPE = "guest";

export function currentScope(storage) {
  return storage.getItem(SCOPE_KEY) || GUEST_SCOPE;
}

// Snapshot keys carry the live store's full key name, so a scope's content
// is always readable back into the same key it came from.
const scopeStoreKey = (scope, liveKey) => `${PREFIX}${scope}:${liveKey}`;

export function scopeExists(storage, scope) {
  return storage.getItem(scopeStoreKey(scope, STORES[0].live)) !== null;
}

// What the platform must do for this account before sync may run:
// active — the account's stores are live; switch — an existing snapshot
// needs an explicit activation (never automatic: another tab may own the
// live scope right now); consent — the account has no snapshot yet and
// the learner must choose to import or start fresh.
export function scopeStatusFor(storage, sub) {
  if (!sub || sub === GUEST_SCOPE) return {state: "active", scope: sub || GUEST_SCOPE};
  const current = currentScope(storage);
  if (current === sub) return {state: "active", scope: sub};
  if (scopeExists(storage, sub)) return {state: "switch", scope: sub, from: current};
  return {state: "consent", scope: sub, from: current};
}

// A signed-out (or signing-out) tab may only hand the live stores back to
// the guest scope when it owns them; otherwise another account's content
// is live and must be left alone.
export function signOutRestoresGuest(storage, sub) {
  return Boolean(sub) && currentScope(storage) === sub;
}

const readSwitch = (storage) => {
  try {
    return JSON.parse(storage.getItem(SWITCH_KEY) || "null");
  } catch (err) {
    return null;
  }
};

// Completes the target side of an activation. Idempotent: every branch
// fully rewrites the live stores from a determinate source.
function finishActivation(storage, {to, importGuest}) {
  const existed = scopeExists(storage, to);
  if (existed) {
    for (const store of STORES) {
      storage.setItem(store.live, storage.getItem(scopeStoreKey(to, store.live)));
    }
  } else if (importGuest) {
    // The import source is always the guest scope's own snapshot — never
    // another account's live stores.
    for (const store of STORES) {
      const guest = storage.getItem(scopeStoreKey(GUEST_SCOPE, store.live));
      storage.setItem(store.live, guest === null ? store.empty : guest);
      storage.setItem(scopeStoreKey(to, store.live), storage.getItem(store.live));
    }
  } else {
    // Fresh start: empty the live stores; the guest content remains in the
    // guest scope only. This account must never sync it.
    for (const store of STORES) {
      storage.setItem(store.live, store.empty);
      storage.setItem(scopeStoreKey(to, store.live), store.empty);
    }
  }
  storage.setItem(SCOPE_KEY, to);
  storage.removeItem(SWITCH_KEY);
}

// Activates the target scope: the live stores are snapshotted into the
// current scope first (never lost), then the target's stores become live.
// The intent is journalled before any live store changes, so an
// interruption leaves a state recoverSwitch() completes deterministically.
// Returns true when the live content changed (the caller should reload the
// app so its in-memory state follows).
export function activateScope(storage, {target, importGuest = false} = {}) {
  if (!target) throw new Error("scope-target-required");
  const from = currentScope(storage);
  if (from === target) {
    storage.removeItem(SWITCH_KEY);
    return false;
  }

  // Journal the intent before touching any live store.
  storage.setItem(SWITCH_KEY, JSON.stringify({from, to: target, importGuest}));

  // Snapshot the live stores into the current scope: nothing is lost. The
  // loop only writes snapshot keys, never the live stores, so re-running
  // it after an interruption is safe.
  for (const store of STORES) {
    const live = storage.getItem(store.live);
    if (live === null) storage.setItem(store.live, store.empty);
    storage.setItem(scopeStoreKey(from, store.live), storage.getItem(store.live));
  }

  finishActivation(storage, {to: target, importGuest});
  return true;
}

// Completes an activation that was interrupted mid-switch. Returns true
// when it changed the live content (the caller should reload).
export function recoverSwitch(storage) {
  const marker = readSwitch(storage);
  if (!marker || !marker.to) return false;
  // The snapshot step only writes snapshot keys, so it can always be
  // re-run safely; the activation step fully rewrites the live stores
  // from a determinate source.
  const from = currentScope(storage);
  for (const store of STORES) {
    const live = storage.getItem(store.live);
    if (live === null) storage.setItem(store.live, store.empty);
    storage.setItem(scopeStoreKey(from, store.live), storage.getItem(store.live));
  }
  finishActivation(storage, {to: marker.to, importGuest: !!marker.importGuest});
  return true;
}
