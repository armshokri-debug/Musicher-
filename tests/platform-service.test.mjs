// End-to-end platform validation on isolated test infrastructure only:
// the test-only OIDC issuer stub plus the in-memory ledger service, driven
// through the real sync client with in-memory storage shims. No real
// identity provider, no real user data, no network beyond 127.0.0.1.
import {test, after} from 'node:test';
import assert from 'node:assert/strict';
import {startTestIssuer} from '../public/platform/issuer.js';
import {startPlatformService} from '../public/platform/service.js';
import {createJournal} from '../public/platform/journal.js';
import {createSyncClient} from '../public/platform/client.js';

const memoryStorage = () => {
  const map = new Map();
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => { map.set(key, String(value)); },
    removeItem: (key) => { map.delete(key); },
    _map: map
  };
};

const b64urlJson = (part) => JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
const decodeToken = (token) => {
  const parts = token.split('.');
  return {header: b64urlJson(parts[0]), payload: b64urlJson(parts[1])};
};

const issuer = await startTestIssuer({port: 0});
const service = await startPlatformService({issuer: issuer.issuer, audience: 'musicher-test', port: 0, log: (...args) => console.log('[service]', ...args)});

// Claims snapshots are set per sign-in through the test config endpoint.
async function setClaims(claims) {
  const response = await fetch(issuer.issuer.replace(/\/platform-test\/oidc$/, '') + '/platform-test/__config', {
    method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(claims)
  });
  assert.equal(response.status, 200);
}

const tokenCache = new Map();
async function getTokens(sub, roles, org, name) {
  const cacheKey = JSON.stringify([sub, roles, org]);
  if (tokenCache.has(cacheKey)) return tokenCache.get(cacheKey);
  await setClaims({sub, roles, org, name: name || sub});
  const {createHash} = await import('node:crypto');
  const verifier = 'pkce-verifier-' + sub;
  const codeChallenge = createHash('sha256').update(verifier).digest('base64url');
  const redirectUri = 'http://127.0.0.1/app';
  const authorizeUrl = issuer.issuer + '/authorize?' + new URLSearchParams({
    response_type: 'code', client_id: 'musicher-test', redirect_uri: redirectUri,
    scope: 'openid profile', state: 'st-' + sub, nonce: 'n-' + sub,
    code_challenge: codeChallenge, code_challenge_method: 'S256'
  });
  const redirect = await fetch(authorizeUrl, {redirect: 'manual'});
  assert.equal(redirect.status, 302);
  const code = new URL(redirect.headers.get('location')).searchParams.get('code');
  assert.ok(code);
  const tokenResponse = await fetch(issuer.issuer + '/token', {
    method: 'POST', headers: {'Content-Type': 'application/x-www-form-urlencoded'},
    body: new URLSearchParams({
      grant_type: 'authorization_code', code, redirect_uri: redirectUri,
      client_id: 'musicher-test', code_verifier: verifier
    })
  });
  assert.equal(tokenResponse.status, 200);
  const tokens = await tokenResponse.json();
  const decoded = decodeToken(tokens.id_token);
  assert.equal(decoded.header.alg, 'RS256');
  assert.equal(decoded.payload.iss, issuer.issuer);
  assert.equal(decoded.payload.aud, 'musicher-test');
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

function makeDevice({sub, roles, org, seed, device = 'a'} = {}) {
  const storage = memoryStorage();
  seedProgress(storage, seed || {});
  // The journal and the sync client must share one device id (as they do in
  // the product: main.js derives the journal id from the sync state), so
  // the client can tell its own push echoes from other devices' records.
  const deviceId = 'device-' + sub + '-' + device;
  storage.setItem('musicher_sync_state', JSON.stringify({deviceId}));
  const journal = createJournal(storage, deviceId);
  let token = null;
  const client = createSyncClient({
    endpoint: service.endpoint,
    storage,
    journal,
    getAccessToken: async () => token,
    now: nextTime
  });
  return {storage, journal, client, async signIn() {
    token = (await getTokens(sub, roles, org)).access_token;
  }};
}

test('unauthenticated requests are rejected', async () => {
  const response = await fetch(service.endpoint + '/sync/pull?since=0');
  assert.equal(response.status, 401);
  const push = await fetch(service.endpoint + '/sync/push', {
    method: 'POST', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({records: []})
  });
  assert.equal(push.status, 401);
});

test('a tampered token is rejected', async () => {
  const tokens = await getTokens('learner-1', ['student'], 'studio-1');
  const forged = tokens.access_token.slice(0, -4) + 'AAAA';
  const response = await fetch(service.endpoint + '/sync/pull?since=0', {headers: {Authorization: 'Bearer ' + forged}});
  assert.equal(response.status, 401);
});

test('push/pull roundtrip across devices with explicit apply', async () => {
  const deviceA = makeDevice({sub: 'learner-1', roles: ['student'], org: 'studio-1', seed: {completed: [1, 2], reviews: {'piano:1': {lastReviewed: '2026-01-05', intervalIdx: 3, lastAssessment: {pct: 88}}}, scores: {7: {bestTest: 80, stepsDone: [1], lastPlayed: '2026-01-05T10:00:00Z'}}, settings: {dailyGoal: 15}}});
  await deviceA.signIn();
  const sync = await deviceA.client.sync();
  assert.ok(sync.results.every((r) => r.status === 'applied'));
  assert.equal(sync.pendingServer.length, 0);

  // Device B, same learner, empty local stores except a device preference:
  // pulls then applies (settings are device preferences and stay local).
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
  const score = JSON.parse(deviceB.storage.getItem('musicher_score_progress'));
  assert.equal(score['7'].bestTest, 80);
  assert.equal(state.dailyGoal, 30, 'device preferences stay local at apply');

  // The same learner's records are invisible to another learner.
  const deviceOther = makeDevice({sub: 'learner-2', roles: ['student'], org: 'studio-1'});
  await deviceOther.signIn();
  const otherSync = await deviceOther.client.sync();
  assert.equal(otherSync.pendingServer.length, 0);
});

test('conflicting writes resolve with the deterministic policies', async () => {
  // Two devices write the same review key: the ledger resolves LWW by rev,
  // the client re-merges on conflict.
  const base = {reviews: {'piano:2': {lastReviewed: '2026-01-01', intervalIdx: 0}}};
  const deviceA = makeDevice({sub: 'learner-3', roles: ['student'], org: 'studio-1', seed: base, device: 'a'});
  const deviceB = makeDevice({sub: 'learner-3', roles: ['student'], org: 'studio-1', seed: base, device: 'b'});
  await deviceA.signIn();
  await deviceB.signIn();
  // B pushes first (later clock), A pushes an older revision after: the
  // ledger answers "conflict" and returns the current record.
  await deviceB.client.sync();
  const localA = deviceA.journal.localRecords(nextTime());
  localA['review:piano:2'].rev = {updatedAt: 5, deviceId: 'device-learner-3'};
  const tokensA = tokenCache.get(JSON.stringify(['learner-3', ['student'], 'studio-1']));
  const response = await fetch(service.endpoint + '/sync/push', {
    method: 'POST', headers: {Authorization: 'Bearer ' + tokensA.access_token, 'Content-Type': 'application/json'},
    body: JSON.stringify({records: Object.values(localA)})
  });
  const body = await response.json();
  const result = body.results.find((r) => r.key === 'review:piano:2');
  assert.equal(result.status, 'conflict');
  assert.ok(result.current.rev.updatedAt > 5, 'ledger kept the later write');
  // Client-driven conflict resolution: the client merges and re-pushes.
  const syncA = await deviceA.client.sync();
  assert.ok(syncA.results.length > 0);
});

test('tombstone reset propagates to other devices', async () => {
  const deviceA = makeDevice({sub: 'learner-4', roles: ['student'], org: 'studio-1', seed: {completed: [1]}});
  await deviceA.signIn();
  await deviceA.client.sync();
  // Reset progress locally (remove the completion), then push: journal emits no
  // record for it, so push an explicit tombstone instead.
  const tombstone = {key: 'completed:piano:1', family: 'completed', rev: {updatedAt: nextTime(), deviceId: 'device-learner-4-a'}, data: {done: true}, deleted: true};
  const response = await fetch(service.endpoint + '/sync/push', {
    method: 'POST', headers: {Authorization: 'Bearer ' + tokenCache.get(JSON.stringify(['learner-4', ['student'], 'studio-1'])).access_token, 'Content-Type': 'application/json'},
    body: JSON.stringify({records: [tombstone]})
  });
  assert.equal((await response.json()).results[0].status, 'applied');
  // A fresh device that never had the completion pulls the tombstone.
  const deviceB = makeDevice({sub: 'learner-4', roles: ['student'], org: 'studio-1', device: 'b'});
  await deviceB.signIn();
  const sync = await deviceB.client.sync();
  const removed = sync.pendingServer.find((r) => r.key === 'completed:piano:1');
  assert.ok(removed && removed.deleted);
  deviceB.client.applyServer();
  // A device that still holds the stale completion applies the tombstone
  // and removes it locally (tombstones are authoritative at apply time).
  const deviceC = makeDevice({sub: 'learner-4', roles: ['student'], org: 'studio-1', seed: {completed: [1]}, device: 'c'});
  deviceC.journal.applyRecords([tombstone], 1);
  const stateC = JSON.parse(deviceC.storage.getItem('musicher_app_state_v3'));
  assert.ok(!stateC.courseProgress.piano.completedLessons.includes(1));
  assert.ok(!stateC.completedLessons.includes(1));
});

test('tenant isolation: cross-org and cross-role boundaries', async () => {
  // Teacher of studio-1 sees only studio-1 learners.
  const teacher1 = makeDevice({sub: 'teacher-1', roles: ['teacher'], org: 'studio-1'});
  await teacher1.signIn();
  const educator = await teacher1.client.fetchEducatorData();
  const subs = educator.learners.map((l) => l.sub);
  assert.ok(subs.includes('learner-1'));
  assert.ok(!subs.includes('learner-x'), JSON.stringify(subs));
  assert.ok(educator.learners.every((l) => l.name));

  // A teacher of another studio cannot even see studio-1 learners.
  const teacher2 = makeDevice({sub: 'teacher-2', roles: ['teacher'], org: 'studio-2'});
  await teacher2.signIn();
  const educator2 = await teacher2.client.fetchEducatorData();
  assert.ok(educator2.learners.every((l) => !subs.includes(l.sub)));

  // Cross-org assignment is forbidden.
  await assert.rejects(() => teacher2.client.createAssignment({learner: 'learner-1', lessonId: 3}), /forbidden/);
  // Students cannot create assignments at all.
  const student = makeDevice({sub: 'learner-1', roles: ['student'], org: 'studio-1'});
  await student.signIn();
  await assert.rejects(() => student.client.createAssignment({learner: 'learner-2', lessonId: 3}), /forbidden/);
  // Students cannot list learners either.
  const learnersResponse = await fetch(service.endpoint + '/learners', {headers: {Authorization: 'Bearer ' + tokenCache.get(JSON.stringify(['learner-1', ['student'], 'studio-1'])).access_token}});
  assert.equal(learnersResponse.status, 403);
});

test('assignment flow: educator creates, learner receives automatically', async () => {
  const teacher1 = makeDevice({sub: 'teacher-1', roles: ['teacher'], org: 'studio-1'});
  await teacher1.signIn();
  await teacher1.client.createAssignment({learner: 'learner-1', lessonId: 5, title: 'C major scale', dueAt: '2026-03-01'});
  const listed = await teacher1.client.fetchEducatorData();
  const mine = listed.assignments.find((a) => a.learner === 'learner-1' && a.lessonId === 5);
  assert.ok(mine && mine.title === 'C major scale');

  const deviceB = makeDevice({sub: 'learner-1', roles: ['student'], org: 'studio-1'});
  await deviceB.signIn();
  const sync = await deviceB.client.sync();
  const assignment = sync.pendingServer.find((r) => r.family === 'assignment');
  assert.ok(assignment && assignment.data.lessonId === 5);
  const incoming = deviceB.client.applyAssignments();
  assert.equal(incoming.length, 1);
  assert.equal(incoming[0].data.lessonId, 5);
  // Applying server records must not duplicate the assignment (kept pending removed).
  const after = deviceB.client.pendingServer();
  assert.ok(after.every((r) => r.family !== 'assignment'));
});

test('interrupted push replay is idempotent', async () => {
  const device = makeDevice({sub: 'learner-5', roles: ['student'], org: 'studio-1', seed: {completed: [2]}});
  await device.signIn();
  const records = Object.values(device.journal.localRecords(9000));
  const post = () => fetch(service.endpoint + '/sync/push', {
    method: 'POST', headers: {Authorization: 'Bearer ' + tokenCache.get(JSON.stringify(['learner-5', ['student'], 'studio-1'])).access_token, 'Content-Type': 'application/json'},
    body: JSON.stringify({records})
  });
  const first = (await (await post()).json()).results;
  const second = (await (await post()).json()).results;
  assert.ok(first.every((r) => r.status === 'applied'));
  assert.ok(second.every((r) => r.status === 'unchanged'));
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

// Release the test servers so the test process can exit.
after(async () => {
  await Promise.all([
    new Promise((resolve) => issuer.server.close(resolve)),
    new Promise((resolve) => service.server.close(resolve))
  ]);
});
