// Account-scoped local progress. The app's three stores stay exactly as
// they are (same keys, same shapes, same guards) but their CONTENT is the
// active scope's: signing in swaps the live stores for the account's
// snapshot, snapshots the previous scope first, and signing out restores
// the guest scope. A new account is activated only after the learner
// consents: import this device's guest progress into the account, or
// start fresh. Declining keeps the guest data in its own scope and never
// lets it sync under the account. Pure functions over a storage object so
// the rules are unit-testable and the browser just executes them.
const SCOPE_KEY = "musicher_platform_active_scope";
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
// just needs activating; consent — the account has no snapshot yet and the
// learner must choose to import or start fresh.
export function scopeStatusFor(storage, sub) {
  if (!sub || sub === GUEST_SCOPE) return {state: "active", scope: GUEST_SCOPE};
  const current = currentScope(storage);
  if (current === sub) return {state: "active", scope: sub};
  if (scopeExists(storage, sub)) return {state: "switch", scope: sub, from: current};
  return {state: "consent", scope: sub, from: current};
}

// Activates the target scope: the live stores are snapshotted into the
// current scope first (never lost), then the target's stores become live.
// For a brand-new account, importGuest copies the live (guest) content
// into the account; otherwise the live stores are emptied and the guest
// content stays only in its own scope. Returns true when the live content
// changed (the caller should reload the app so its in-memory state
// follows).
export function activateScope(storage, {target, importGuest = false} = {}) {
  if (!target) throw new Error("scope-target-required");
  const from = currentScope(storage);
  if (from === target) return false;

  // Snapshot the live stores into the current scope first: nothing is lost.
  for (const store of STORES) {
    const live = storage.getItem(store.live);
    if (live === null) storage.setItem(store.live, store.empty);
    storage.setItem(scopeStoreKey(from, store.live), storage.getItem(store.live));
  }

  const existed = scopeExists(storage, target);
  if (existed) {
    for (const store of STORES) {
      storage.setItem(store.live, storage.getItem(scopeStoreKey(target, store.live)));
    }
  } else if (importGuest) {
    // The live stores already hold the guest content; snapshot it into the
    // new account scope as-is.
    for (const store of STORES) {
      storage.setItem(scopeStoreKey(target, store.live), storage.getItem(store.live));
    }
  } else {
    // Fresh start: empty the live stores; the guest content remains in the
    // guest scope only. This account must never sync it.
    for (const store of STORES) {
      storage.setItem(store.live, store.empty);
      storage.setItem(scopeStoreKey(target, store.live), store.empty);
    }
  }
  storage.setItem(SCOPE_KEY, target);
  return true;
}
