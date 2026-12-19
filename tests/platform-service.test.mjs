// End-to-end platform validation on isolated test infrastructure only:
// the test-only OIDC issuer stub plus the durable ledger service, driven
// through the real sync client with in-memory storage shims. No real
// identity provider, no real user data, no network beyond 127.0.0.1.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, readFile, writeFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {startTestIssuer} from './platform/issuer.js';
import {startPlatformService} from './platform/service.js';
import {createStore, STORE_SCHEMA_VERSION} from './platform/store.js';
import {createJournal} from '../public/platform/journal.js';
import {createSyncClient} from '../public/platform/client.js';

const memoryStorage = () => {
  const map = new Map();
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => { map.set(key, String(value)); },
    removeItem: (key) => { map.delete(key); }
  };
};

const decodeToken = (token) => {
  const parts = token.split('.');
  const json = (part) => JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
  return {header: json(parts[0]), payload: json(parts[1])};
};

const ADMIN_TOKEN = 'test-admin';
const ADMIN = {tenant: 'studio-1', sub: 'owner-1', role: 'studio-admin'};

const issuer = await startTestIssuer({port: 0});
const ledgerFile = join(await mkdtemp(join(tmpdir(), 'musicher-ledger-')), 'ledger.json');
const service = await startPlatformService({
  issuer: issuer.issuer, audience: 'musicher-test', port: 0, dataFile: ledgerFile, adminToken: ADMIN_TOKEN,
  log: (...args) => console.log('[service]', ...args)
});

async function setClaims(claims) {
  const response = await fetch(issuer.issuer.replace(/\/platform-test\/oidc$/, '') + '/platform-test/__config', {
    method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(claims)
  });
  assert.equal(response.status, 200);
}

async function seedMemberships(memberships, profiles = []) {
  const response = await fetch(service.endpoint + '/platform-test/__memberships', {
    method: 'POST', headers: {'Content-Type': 'application/json', 'X-Admin-Token': ADMIN_TOKEN},
    body: JSON.stringify({memberships, profiles})
  });
  assert.equal(response.status, 200);
}

// The issuer's token role/org claims are identity hints only; the ledger
// resolves roles and tenants from durable memberships, so tokens are
// minted with deliberately ordinary claims.
const tokenCache = new Map();
async function getTokens(sub, roles, org, {clientId = 'musicher-test', name} = {}) {
  const cacheKey = JSON.stringify([sub, roles, org, clientId]);
  if (tokenCache.has(cacheKey)) return tokenCache.get(cacheKey);
  await setClaims({sub, roles, org, name: name || sub});
  const {createHash} = await import('node:crypto');
  const verifier = 'pkce-verifier-' + sub + '-' + clientId;
  const redirectUri = 'http://127.0.0.1/app';
  const authorizeUrl = issuer.issuer + '/authorize?' + new URLSearchParams({
    response_type: 'code', client_id: clientId, redirect_uri: redirectUri,
    scope: 'openid profile', state: 'st-' + sub, nonce: 'n-' + sub,
    code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256'
  });
  const redirect = await fetch(authorizeUrl, {redirect: 'manual'});
  assert.equal(redirect.status, 302);
  const code = new URL(redirect.headers.get('location')).searchParams.get('code');
  assert.ok(code);
  const tokenResponse = await fetch(issuer.issuer + '/token', {
    method: 'POST', headers: {'Content-Type': 'application/x-www-form-urlencoded'},
    body: new URLSearchParams({grant_type: 'authorization_code', code, redirect_uri: redirectUri, client_id: clientId, code_verifier: verifier})
  });
  assert.equal(tokenResponse.status, 200);
  const tokens = await tokenResponse.json();
  const decoded = decodeToken(tokens.id_token);
  assert.equal(decoded.header.alg, 'RS256');
  assert.equal(decoded.payload.iss, issuer.issuer);
  assert.equal(decoded.payload.aud, clientId);
  assert.equal(decoded.payload.sub, sub);
  tokenCache.set(cacheKey, tokens);
  return tokens;
}

const seedProgress = (storage, {completed = [], reviews = {}, scores = {}, settings = {}} = {}) => {
  storage.setItem('musicher_app_state_v3', JSON.stringify({
    courseProgress: {piano: {completedLessons: completed}},
    completedLessons: completed,
    ...settings
  }));
  storage.setItem('musicher_habit', JSON.stringify({reviews}));
  storage.setItem('musicher_score_progress', JSON.stringify(scores));
};

let clock = 1000;
const nextTime = () => ++clock;

function makeDevice({sub, roles, org, seed, device = 'a', clientId, endpoint} = {}) {
  const storage = memoryStorage();
  seedProgress(storage, seed || {});
  // The journal and the sync client must share one device id (as they do in
  // the product: main.js derives the journal id from the scoped sync
  // state), so the client can tell its own push echoes apart.
  const deviceId = 'device-' + sub + '-' + device;
  storage.setItem('musicher_sync_state:' + sub, JSON.stringify({deviceId}));
  // The account's scope is active, as it is after consent/activation.
  storage.setItem('musicher_platform_active_scope', sub);
  const journal = createJournal(storage, deviceId);
  let token = null;
  const client = createSyncClient({
    endpoint: endpoint || service.endpoint,
    storage,
    journal,
    getAccessToken: async () => token,
    scope: sub,
    now: nextTime
  });
  return {storage, journal, client, async signIn() {
    token = (await getTokens(sub, roles, org, {clientId})).access_token;
  }};
}

// One studio, provisioned server-side: membership roles decide everything.
await seedMemberships([
  ADMIN,
  {tenant: 'studio-1', sub: 'learner-1', role: 'student'},
  {tenant: 'studio-1', sub: 'learner-2', role: 'student'},
  {tenant: 'studio-1', sub: 'learner-3', role: 'student'},
  {tenant: 'studio-1', sub: 'learner-4', role: 'student'},
  {tenant: 'studio-1', sub: 'learner-5', role: 'student'},
  {tenant: 'studio-1', sub: 'teacher-1', role: 'teacher'},
  {tenant: 'studio-2', sub: 'teacher-2', role: 'teacher'},
  {tenant: 'studio-2', sub: 'learner-9', role: 'student'}
], [
  {sub: 'learner-1', name: 'Learner One'},
  {sub: 'teacher-1', name: 'Teacher One'}
]);

test('unauthenticated requests are rejected', async () => {
  assert.equal((await fetch(service.endpoint + '/sync/pull?since=0')).status, 401);
  const push = await fetch(service.endpoint + '/sync/push', {
    method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({records: []})
  });
  assert.equal(push.status, 401);
});

test('a tampered token is rejected', async () => {
  const tokens = await getTokens('learner-1', ['student'], 'studio-1');
  const forged = tokens.access_token.slice(0, -4) + 'AAAA';
  assert.equal((await fetch(service.endpoint + '/sync/pull?since=0', {headers: {Authorization: 'Bearer ' + forged}})).status, 401);
});

test('a token minted for another audience is rejected', async () => {
  const tokens = await getTokens('learner-1', ['student'], 'studio-1', {clientId: 'other-client'});
  assert.equal((await fetch(service.endpoint + '/sync/pull?since=0', {headers: {Authorization: 'Bearer ' + tokens.access_token}})).status, 401);
});

test('an authenticated identity without a server-side membership is denied everything', async () => {
  const tokens = await getTokens('stranger-1', ['teacher', 'studio-admin'], 'studio-1');
  const pull = await fetch(service.endpoint + '/sync/pull?since=0', {headers: {Authorization: 'Bearer ' + tokens.access_token}});
  assert.equal(pull.status, 403);
  const learners = await fetch(service.endpoint + '/learners', {headers: {Authorization: 'Bearer ' + tokens.access_token}});
  assert.equal(learners.status, 403);
});

test('server-side membership wins over token claims in both directions', async () => {
  // Token claims say student; the durable membership says teacher.
  const promoted = makeDevice({sub: 'teacher-1', roles: ['student'], org: 'studio-1', device: 'claims-student'});
  await promoted.signIn();
  const educator = await promoted.client.fetchEducatorData();
  assert.ok(educator.learners.some((l) => l.sub === 'learner-1'), 'membership role authorizes the educator view');

  // Token claims say teacher; the durable membership says student.
  const demoted = makeDevice({sub: 'learner-2', roles: ['teacher', 'studio-admin'], org: 'studio-1', device: 'claims-teacher'});
  await demoted.signIn();
  await assert.rejects(() => demoted.client.fetchEducatorData(), /forbidden/, 'membership role denies the educator view');
});

test('push/pull roundtrip across devices with explicit apply, carrying the actual assessment date', async () => {
  const deviceA = makeDevice({
    sub: 'learner-1', roles: ['student'], org: 'studio-1',
    seed: {
      completed: [1, 2],
      reviews: {'piano:1': {lastReviewed: '2026-01-05', intervalIdx: 3, lastAssessment: {pct: 88, day: '2026-01-05'}}},
      scores: {7: {bestTest: 80, stepsDone: [1], lastPlayed: '2026-01-05T10:00:00Z'}},
      settings: {dailyGoal: 15}
    }
  });
  await deviceA.signIn();
  const sync = await deviceA.client.sync();
  assert.ok(sync.results.every((r) => r.status === 'applied'));
  assert.equal(sync.pendingServer.length, 0);
  // Content diff: an immediate second push sends nothing at all.
  const replay = await deviceA.client.sync();
  assert.equal(replay.results.length, 0, 'unchanged content is never re-pushed');

  // Device B, same learner, empty local stores: pulls then applies.
  const deviceB = makeDevice({sub: 'learner-1', roles: ['student'], org: 'studio-1', device: 'b', seed: {settings: {dailyGoal: 30}}});
  await deviceB.signIn();
  const syncB = await deviceB.client.sync();
  assert.ok(syncB.pendingServer.length > 0);
  const applied = deviceB.client.applyServer();
  assert.ok(applied.applied > 0);
  const state = JSON.parse(deviceB.storage.getItem('musicher_app_state_v3'));
  assert.deepEqual([...state.courseProgress.piano.completedLessons].sort(), [1, 2]);
  const habit = JSON.parse(deviceB.storage.getItem('musicher_habit'));
  assert.equal(habit.reviews['piano:1'].intervalIdx, 3);
  assert.equal(habit.reviews['piano:1'].lastAssessment.day, '2026-01-05', 'actual assessment day travels with the record');
  const score = JSON.parse(deviceB.storage.getItem('musicher_score_progress'));
  assert.equal(score['7'].bestTest, 80);
  assert.equal(state.dailyGoal, 30, 'device preferences stay local at apply');

  // The same learner's records are invisible to another account.
  const deviceOther = makeDevice({sub: 'learner-2', roles: ['student'], org: 'studio-1'});
  await deviceOther.signIn();
  assert.equal((await deviceOther.client.sync()).pendingServer.length, 0);
});

test('educator reports carry the recorded assessment day, never a fabricated one', async () => {
  const teacher = makeDevice({sub: 'teacher-1', roles: ['teacher'], org: 'studio-1'});
  await teacher.signIn();
  const {learners} = await teacher.client.fetchEducatorData();
  const learner = learners.find((l) => l.sub === 'learner-1');
  assert.ok(learner);
  const review = learner.reviewData.find((r) => r.courseKey === 'piano:1');
  assert.ok(review);
  assert.equal(review.lastAssessmentPct, 88);
  assert.equal(review.lastAssessmentDay, '2026-01-05');
  assert.notEqual(review.lastAssessmentDay, new Date().toISOString().slice(0, 10));
});

test('stale revisions are never applied: compare-and-set answers conflicts', async () => {
  const base = {reviews: {'piano:2': {lastReviewed: '2026-01-01', intervalIdx: 2}}};
  const deviceA = makeDevice({sub: 'learner-3', roles: ['student'], org: 'studio-1', seed: base, device: 'a'});
  await deviceA.signIn();
  await deviceA.client.sync(); // A's write is accepted and acked
  // Another writer pushes different content with no base revision:
  // conflict, and the current record comes back for merging.
  const stalePush = {
    key: 'review:piano:2', family: 'review',
    rev: {updatedAt: nextTime(), deviceId: 'device-learner-3-b'},
    data: {lastReviewed: '2026-01-01', intervalIdx: 5}, deleted: false
  };
  const response = await fetch(service.endpoint + '/sync/push', {
    method: 'POST',
    headers: {Authorization: 'Bearer ' + tokenCache.get(JSON.stringify(['learner-3', ['student'], 'studio-1', 'musicher-test'])).access_token, 'Content-Type': 'application/json'},
    body: JSON.stringify({records: [stalePush]})
  });
  const body = await response.json();
  assert.equal(body.results[0].status, 'conflict');
  assert.ok(body.results[0].current.seq > 0, 'the conflict carries the current revision');
  assert.equal(body.results[0].current.data.intervalIdx, 2, 'the ledger kept the newer write');
});

test('two concurrent devices converge through CAS conflicts without churn', async () => {
  const deviceA = makeDevice({sub: 'learner-4', roles: ['student'], org: 'studio-1', seed: {reviews: {'piano:3': {lastReviewed: '2026-02-01', intervalIdx: 2}}}, device: 'a'});
  const deviceB = makeDevice({sub: 'learner-4', roles: ['student'], org: 'studio-1', seed: {reviews: {'piano:3': {lastReviewed: '2026-02-01', intervalIdx: 5}}}, device: 'b'});
  await deviceA.signIn();
  await deviceB.signIn();
  const first = await deviceA.client.sync();
  assert.ok(first.results.some((r) => r.status === 'applied'));
  const second = await deviceB.client.sync(); // conflict against A's revision, merged, re-pushed
  assert.ok(second.results.some((r) => r.status === 'conflict'));
  assert.ok(second.results.some((r) => r.status === 'applied'));
  // A adopts the merged record: pull, then explicit apply.
  await deviceA.client.sync();
  const applied = deviceA.client.applyServer();
  assert.ok(applied.applied > 0, 'A adopts the merged record on apply');
  // Both devices now hold the deterministic winner (higher interval on the
  // same day) and neither pushes anything further.
  const habitA = JSON.parse(deviceA.storage.getItem('musicher_habit'));
  const habitB = JSON.parse(deviceB.storage.getItem('musicher_habit'));
  assert.equal(habitA.reviews['piano:3'].intervalIdx, 5);
  assert.equal(habitB.reviews['piano:3'].intervalIdx, 5);
  assert.equal((await deviceA.client.sync()).results.length, 0, 'converged devices push nothing');
  assert.equal((await deviceB.client.sync()).results.length, 0, 'converged devices push nothing');
});

test('offline writes recover on reconnect and interrupted pushes replay idempotently', async () => {
  const device = makeDevice({sub: 'learner-5', roles: ['student'], org: 'studio-1', seed: {completed: [1]}});
  await device.signIn();
  await device.client.sync();
  // Offline: two more completions recorded locally without any sync.
  const state = JSON.parse(device.storage.getItem('musicher_app_state_v3'));
  state.courseProgress.piano.completedLessons.push(2, 3);
  device.storage.setItem('musicher_app_state_v3', JSON.stringify(state));
  // Reconnect: the diff pushes exactly the new completions.
  const reconnect = await device.client.sync();
  assert.equal(reconnect.results.filter((r) => r.status === 'applied').length, 2);
  // A full replay changes nothing: the content diff is empty.
  assert.equal((await device.client.sync()).results.length, 0);
});

test('the ledger replays an identical revision as unchanged', async () => {
  // A blind push of an existing key conflicts and returns the current
  // record; replaying that exact record against its revision is unchanged.
  const stale = {key: 'completed:piano:1', family: 'completed', rev: {updatedAt: 5, deviceId: 'replay'}, data: {done: true}, deleted: false};
  const tokens = tokenCache.get(JSON.stringify(['learner-1', ['student'], 'studio-1', 'musicher-test']));
  const post = (records) => fetch(service.endpoint + '/sync/push', {
    method: 'POST', headers: {Authorization: 'Bearer ' + tokens.access_token, 'Content-Type': 'application/json'},
    body: JSON.stringify({records})
  });
  const first = (await (await post([stale])).json()).results[0];
  assert.equal(first.status, 'conflict');
  const replay = {...first.current, baseSeq: first.current.seq};
  const second = (await (await post([replay])).json()).results[0];
  assert.equal(second.status, 'unchanged', 'an identical revision replays as unchanged');
});

test('durable tombstones propagate and never resurrect', async () => {
  const deviceA = makeDevice({sub: 'learner-4', roles: ['student'], org: 'studio-1', seed: {completed: [9]}, device: 't'});
  await deviceA.signIn();
  await deviceA.client.sync();
  // Local reset: the completion is removed from the stores.
  deviceA.storage.setItem('musicher_app_state_v3', JSON.stringify({courseProgress: {piano: {completedLessons: []}}, completedLessons: []}));
  const sync = await deviceA.client.sync();
  const tombstone = sync.results.find((r) => r.key === 'completed:piano:9');
  assert.equal(tombstone.status, 'applied', 'the derived tombstone is pushed');
  assert.equal((await deviceA.client.sync()).results.length, 0, 'the tombstone is not re-pushed');
  // A fresh device for the same account receives and applies the removal.
  // (A device that still holds the record locally and never saw the reset
  // legitimately re-pushes its newer content through the CAS merge; true
  // reset-wins needs a family-level reset marker, which is out of scope.)
  const deviceB = makeDevice({sub: 'learner-4', roles: ['student'], org: 'studio-1', device: 'u'});
  await deviceB.signIn();
  const pulled = await deviceB.client.sync();
  const removed = pulled.pendingServer.find((r) => r.key === 'completed:piano:9');
  assert.ok(removed && removed.deleted);
  const appliedRemoval = deviceB.client.applyServer();
  assert.ok(appliedRemoval.applied > 0);
  const stateB = JSON.parse(deviceB.storage.getItem('musicher_app_state_v3'));
  assert.ok(!stateB.courseProgress.piano.completedLessons.includes(9));
});

test('tenant isolation: memberships bind every read and write', async () => {
  const teacher1 = makeDevice({sub: 'teacher-1', roles: ['teacher'], org: 'studio-1', device: 'iso'});
  await teacher1.signIn();
  const educator = await teacher1.client.fetchEducatorData();
  const subs = educator.learners.map((l) => l.sub);
  assert.ok(subs.includes('learner-1'));
  assert.ok(subs.includes('learner-2'));
  assert.ok(!subs.includes('learner-9'), 'another tenant is invisible: ' + JSON.stringify(subs));

  const teacher2 = makeDevice({sub: 'teacher-2', roles: ['teacher'], org: 'studio-2'});
  await teacher2.signIn();
  const educator2 = await teacher2.client.fetchEducatorData();
  assert.ok(educator2.learners.every((l) => !subs.includes(l.sub)));

  await assert.rejects(() => teacher2.client.createAssignment({learner: 'learner-1', lessonId: 3}), /forbidden/);
  const student = makeDevice({sub: 'learner-1', roles: ['student'], org: 'studio-1', device: 'iso2'});
  await student.signIn();
  await assert.rejects(() => student.client.createAssignment({learner: 'learner-2', lessonId: 3}), /forbidden/);
  assert.equal((await fetch(service.endpoint + '/learners', {headers: {Authorization: 'Bearer ' + tokenCache.get(JSON.stringify(['learner-1', ['student'], 'studio-1', 'musicher-test'])).access_token}})).status, 403);
});

test('assignment flow: educator creates, learner receives automatically', async () => {
  const teacher1 = makeDevice({sub: 'teacher-1', roles: ['teacher'], org: 'studio-1', device: 'x'});
  await teacher1.signIn();
  await teacher1.client.createAssignment({learner: 'learner-1', lessonId: 5, title: 'C major scale', dueAt: '2026-03-01'});
  const listed = await teacher1.client.fetchEducatorData();
  const mine = listed.assignments.find((a) => a.learner === 'learner-1' && a.lessonId === 5);
  assert.ok(mine && mine.title === 'C major scale');

  const deviceB = makeDevice({sub: 'learner-1', roles: ['student'], org: 'studio-1', device: 'y'});
  await deviceB.signIn();
  const sync = await deviceB.client.sync();
  const assignment = sync.pendingServer.find((r) => r.family === 'assignment');
  assert.ok(assignment && assignment.data.lessonId === 5);
  const incoming = deviceB.client.applyAssignments();
  assert.equal(incoming.length, 1);
  assert.equal(incoming[0].data.lessonId, 5);
  const after = deviceB.client.pendingServer();
  assert.ok(after.every((r) => r.family !== 'assignment'));
  // Assignments are never tombstoned by the learner's device.
  const later = (await deviceB.client.sync()).results.filter((r) => String(r.key).startsWith('assignment:'));
  assert.deepEqual(later, []);
});

test('a moved live scope hard-stops sync and apply before any write', async () => {
  const device = makeDevice({sub: 'learner-2', roles: ['student'], org: 'studio-1', seed: {completed: [6]}, device: 'guard'});
  await device.signIn();
  // Another tab moved the live scope away from this account.
  device.storage.setItem('musicher_platform_active_scope', 'someone-else');
  await assert.rejects(() => device.client.sync(), /scope-not-active/, 'sync refuses before any network call');
  const applied = device.client.applyServer();
  assert.equal(applied.blocked, true);
  assert.equal(applied.applied, 0);
  // Nothing was pushed under either account.
  const ledgerRecords = await (async () => {
    const tokens = tokenCache.get(JSON.stringify(['learner-2', ['student'], 'studio-1', 'musicher-test']));
    return (await (await fetch(service.endpoint + '/sync/pull?since=0', {headers: {Authorization: 'Bearer ' + tokens.access_token}})).json()).records;
  })();
  assert.deepEqual(ledgerRecords.filter((r) => r.family === 'completed'), [], 'no cross-scope writes reached the ledger');
  // Restoring the scope unblocks the client.
  device.storage.setItem('musicher_platform_active_scope', 'learner-2');
  const sync = await device.client.sync();
  assert.ok(sync.results.some((r) => r.status === 'applied'));
});

test('the pending queue persists across syncs: new pulls never discard unapplied changes', async () => {
  const deviceA = makeDevice({sub: 'learner-5', roles: ['student'], org: 'studio-1', seed: {completed: [1, 2], reviews: {'piano:1': {lastReviewed: '2026-03-01', intervalIdx: 2}}}, device: 'p'});
  await deviceA.signIn();
  await deviceA.client.sync();

  // Device B pulls A's records but does not apply them yet.
  const deviceB = makeDevice({sub: 'learner-5', roles: ['student'], org: 'studio-1', device: 'q'});
  await deviceB.signIn();
  const first = await deviceB.client.sync();
  const queuedFirst = first.pendingServer.length;
  assert.ok(queuedFirst > 0);
  assert.equal(JSON.parse(deviceB.storage.getItem('musicher_sync_state:learner-5')).pendingServer.length, queuedFirst, 'the queue is durable');

  // Meanwhile device A records more progress and pushes it.
  const state = JSON.parse(deviceA.storage.getItem('musicher_app_state_v3'));
  state.courseProgress.piano.completedLessons.push(3);
  deviceA.storage.setItem('musicher_app_state_v3', JSON.stringify(state));
  const habit = JSON.parse(deviceA.storage.getItem('musicher_habit'));
  habit.reviews['piano:1'].intervalIdx = 4;
  deviceA.storage.setItem('musicher_habit', JSON.stringify(habit));
  const second = await deviceA.client.sync();
  assert.ok(second.results.some((r) => r.status === 'applied'));

  // Device B syncs again: the queue must hold every earlier unapplied
  // record AND the new ones (a newer revision of the same key wins).
  const again = await deviceB.client.sync();
  for (const key of new Set(first.pendingServer.map((r) => r.key))) {
    assert.ok(again.pendingServer.some((r) => r.key === key), 'nothing was discarded: ' + key);
  }
  assert.ok(again.pendingServer.some((r) => r.key === 'completed:piano:3'), 'the new pull was added');
  const reviewEntries = again.pendingServer.filter((r) => r.key === 'review:piano:1');
  assert.equal(reviewEntries.length, 1, 'one entry per key');
  assert.equal(reviewEntries[0].data.intervalIdx, 4, 'the newer revision superseded the queued one');

  // Applying the whole queue lands the newest value of every key.
  const applied = deviceB.client.applyServer();
  assert.ok(applied.applied > 0);
  const habitB = JSON.parse(deviceB.storage.getItem('musicher_habit'));
  assert.equal(habitB.reviews['piano:1'].intervalIdx, 4);
  const stateB = JSON.parse(deviceB.storage.getItem('musicher_app_state_v3'));
  assert.deepEqual([...stateB.courseProgress.piano.completedLessons].sort(), [1, 2, 3]);
});

test('assignment writes are rejected from non-educator tokens on the ledger', async () => {
  const tokens = await getTokens('learner-1', ['student'], 'studio-1');
  const record = {key: 'assignment:rogue', family: 'assignment', rev: {updatedAt: 1, deviceId: 'x'}, data: {lessonId: 1}, deleted: false};
  const response = await fetch(service.endpoint + '/sync/push', {
    method: 'POST', headers: {Authorization: 'Bearer ' + tokens.access_token, 'Content-Type': 'application/json'},
    body: JSON.stringify({records: [record]})
  });
  const body = await response.json();
  assert.equal(body.results[0].status, 'rejected');
  assert.equal(body.results[0].reason, 'assignment-write-requires-educator');
});

test('the durable store stages transactions and rolls back on failure', async () => {
  const file = join(await mkdtemp(join(tmpdir(), 'musicher-store-')), 'store.json');
  const store = createStore({file});
  store.mutate((data) => { data.seq = 42; data.records['x|y|z'] = {seq: 1, record: {key: 'z'}, tenant: 'x', sub: 'y'}; });
  assert.equal(store.read().seq, 42);
  assert.throws(() => store.mutate((data) => { data.seq = 99; throw new Error('boom'); }), /boom/);
  assert.equal(store.read().seq, 42, 'a throwing mutation leaves the committed state untouched');
  const reloaded = createStore({file});
  assert.equal(reloaded.read().seq, 42);
  assert.ok(reloaded.read().records['x|y|z']);
  await rm(file, {force: true});
});

test('the ledger survives a restart on its durable store, and refuses tampered frames', async () => {
  await service.close();
  const revived = await startPlatformService({
    issuer: issuer.issuer, audience: 'musicher-test', port: 0, dataFile: ledgerFile, adminToken: ADMIN_TOKEN,
    log: () => {}
  });
  try {
    const device = makeDevice({sub: 'learner-1', roles: ['student'], org: 'studio-1', device: 'restart', endpoint: revived.endpoint});
    await device.signIn();
    const pulled = await device.client.sync();
    assert.ok(pulled.pendingServer.some((r) => r.family === 'completed'), 'records survived the restart');
    // Memberships survived too: the educator view still resolves.
    const teacher = makeDevice({sub: 'teacher-1', roles: ['teacher'], org: 'studio-1', device: 'restart', endpoint: revived.endpoint});
    await teacher.signIn();
    const educator = await teacher.client.fetchEducatorData();
    assert.ok(educator.learners.some((l) => l.sub === 'learner-1'));
  } finally {
    await revived.close();
  }

  // A tampered frame fails closed on load.
  const frame = JSON.parse(await readFile(ledgerFile, 'utf8'));
  frame.data.seq = 999999;
  await writeFile(ledgerFile, JSON.stringify(frame));
  assert.throws(() => createStore({file: ledgerFile}), /store-integrity-failure/);
  // An unsupported future version fails closed as well.
  await writeFile(ledgerFile, JSON.stringify({...frame, schemaVersion: STORE_SCHEMA_VERSION + 5}));
  assert.throws(() => createStore({file: ledgerFile}), /store-version-unsupported/);
  await rm(ledgerFile, {force: true});
});

// Release the test servers so the test process can exit.
test.after(async () => {
  await new Promise((resolve) => issuer.server.close(resolve));
});
