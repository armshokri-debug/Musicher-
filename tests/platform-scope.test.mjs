import {test} from 'node:test';
import assert from 'node:assert/strict';
import {currentScope, scopeStatusFor, activateScope, GUEST_SCOPE} from '../public/platform/scope.js';
import {createSyncClient} from '../public/platform/client.js';

const memoryStorage = () => {
  const map = new Map();
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => { map.set(key, String(value)); },
    removeItem: (key) => { map.delete(key); }
  };
};

const seedGuest = (storage, {completed = [1, 2], dailyGoal = 15} = {}) => {
  storage.setItem('musicher_app_state_v3', JSON.stringify({
    onboardingComplete: true,
    courseProgress: {piano: {completedLessons: completed}},
    completedLessons: completed,
    dailyGoal
  }));
  storage.setItem('musicher_habit', JSON.stringify({reviews: {}}));
  storage.setItem('musicher_score_progress', JSON.stringify({}));
};

const liveState = (storage) => JSON.parse(storage.getItem('musicher_app_state_v3'));
const guestState = (storage) => JSON.parse(storage.getItem('musicher_platform_scope:guest:musicher_app_state_v3'));
const accountState = (storage, sub) => JSON.parse(storage.getItem(`musicher_platform_scope:${sub}:musicher_app_state_v3`));
// A fresh scope's stores are empty objects: course progress is absent.
const progressOf = (state) => state.courseProgress || {};

test('without a platform account everything lives in the guest scope', () => {
  const storage = memoryStorage();
  seedGuest(storage);
  assert.equal(currentScope(storage), GUEST_SCOPE);
  assert.equal(scopeStatusFor(storage, null).state, 'active');
});

test('a new account requires consent before its scope is activated', () => {
  const storage = memoryStorage();
  seedGuest(storage);
  const status = scopeStatusFor(storage, 'learner-1');
  assert.equal(status.state, 'consent');
  assert.equal(status.from, GUEST_SCOPE);
  // Until consent, nothing has changed.
  assert.equal(liveState(storage).dailyGoal, 15);
});

test('importing consent keeps the guest content live and snapshots it into the account', () => {
  const storage = memoryStorage();
  seedGuest(storage);
  assert.equal(activateScope(storage, {target: 'learner-1', importGuest: true}), true);
  assert.equal(currentScope(storage), 'learner-1');
  assert.equal(scopeStatusFor(storage, 'learner-1').state, 'active');
  assert.deepEqual(liveState(storage).courseProgress.piano.completedLessons, [1, 2]);
  assert.deepEqual(accountState(storage, 'learner-1').courseProgress.piano.completedLessons, [1, 2]);
  assert.deepEqual(guestState(storage).courseProgress.piano.completedLessons, [1, 2]);
});

test('declining consent empties the live stores for the account and keeps the guest data in its own scope', () => {
  const storage = memoryStorage();
  seedGuest(storage);
  assert.equal(activateScope(storage, {target: 'learner-2', importGuest: false}), true);
  assert.equal(currentScope(storage), 'learner-2');
  assert.deepEqual(progressOf(liveState(storage)), {});
  assert.deepEqual(progressOf(accountState(storage, 'learner-2')), {});
  // The guest data is intact in its own scope and was not copied into the account.
  assert.deepEqual(progressOf(guestState(storage)).piano.completedLessons, [1, 2]);
});

test('a guest account can never leak into a fresh account through the journal', () => {
  const storage = memoryStorage();
  seedGuest(storage);
  activateScope(storage, {target: 'learner-2', importGuest: false});
  // The journal reads the live stores; under the fresh account they hold
  // nothing that belongs to the guest or to another account.
  assert.ok(!progressOf(liveState(storage)).piano);
  assert.equal(liveState(storage).dailyGoal, undefined);
});

test('switching accounts snapshots each account and never mixes content', () => {
  const storage = memoryStorage();
  seedGuest(storage);
  activateScope(storage, {target: 'learner-1', importGuest: true});
  // The learner completes a third lesson under the account.
  const state = liveState(storage);
  state.courseProgress.piano.completedLessons.push(3);
  storage.setItem('musicher_app_state_v3', JSON.stringify(state));
  // Switch to a second account: fresh (declined import), then back.
  activateScope(storage, {target: 'learner-2', importGuest: false});
  assert.deepEqual(progressOf(liveState(storage)), {});
  // The first account's extra lesson is safe in its own scope.
  assert.deepEqual(accountState(storage, 'learner-1').courseProgress.piano.completedLessons, [1, 2, 3]);
  // An existing account needs no consent: switching is enough.
  assert.equal(scopeStatusFor(storage, 'learner-1').state, 'switch');
  activateScope(storage, {target: 'learner-1'});
  assert.deepEqual(liveState(storage).courseProgress.piano.completedLessons, [1, 2, 3]);
});

test('signing out restores the guest scope exactly', () => {
  const storage = memoryStorage();
  seedGuest(storage, {completed: [4], dailyGoal: 30});
  activateScope(storage, {target: 'learner-1', importGuest: true});
  storage.setItem('musicher_app_state_v3', JSON.stringify({onboardingComplete: false, courseProgress: {}}));
  activateScope(storage, {target: GUEST_SCOPE});
  assert.equal(currentScope(storage), GUEST_SCOPE);
  const restored = liveState(storage);
  assert.deepEqual(restored.courseProgress.piano.completedLessons, [4]);
  assert.equal(restored.dailyGoal, 30);
  assert.equal(restored.onboardingComplete, true);
});

test('activating the same scope again is a no-op', () => {
  const storage = memoryStorage();
  seedGuest(storage);
  activateScope(storage, {target: 'learner-1', importGuest: true});
  assert.equal(activateScope(storage, {target: 'learner-1'}), false);
});

test('sync state, acked revisions and assignments are keyed per account', () => {
  const storage = memoryStorage();
  const journal = {localRecords: () => ({}), applyRecords: () => ({})};
  const clientA = createSyncClient({endpoint: 'http://127.0.0.1:1', storage, journal, getAccessToken: async () => null, scope: 'learner-1'});
  const clientB = createSyncClient({endpoint: 'http://127.0.0.1:1', storage, journal, getAccessToken: async () => null, scope: 'learner-2'});
  assert.equal(clientA.scope, 'learner-1');
  assert.notEqual(clientA.deviceId, clientB.deviceId);
  assert.notEqual(storage.getItem('musicher_sync_state:learner-1'), storage.getItem('musicher_sync_state:learner-2'));
  assert.equal(storage.getItem('musicher_sync_seqs:learner-1'), '{}');
  assert.equal(storage.getItem('musicher_sync_seqs:learner-2'), '{}');
});
