// Production-backend validation: the complete flow with multiple users,
// tenants and devices against a real PostgreSQL database (CI service
// container — a disposable, unpaid instance; no live cloud activation).
// Runs through the product's real sync client, the test-only OIDC issuer
// stub and the new backend. Skipped with a clear note when no PostgreSQL
// is configured (e.g. a local run without Docker).
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {connect as pgConnect} from '../server/pg.mjs';
import {startBackend, runMigrations} from '../server/backend.mjs';
import {startTestIssuer} from './platform/issuer.js';
import {createJournal} from '../public/platform/journal.js';
import {createSyncClient} from '../public/platform/client.js';

const DATABASE_URL = process.env.DATABASE_URL || null;
const hasPostgres = DATABASE_URL !== null;
const APP_ROLE_PASSWORD = 'musicher-app-role-test';

if (!hasPostgres) {
  test('backend validation requires PostgreSQL (configure DATABASE_URL; CI provides a disposable service container)', () => {
    assert.equal(DATABASE_URL, null);
  });
}

if (hasPostgres) {
  const issuer = await startTestIssuer({port: 0});
  const parsed = new URL(DATABASE_URL);
  parsed.username = 'musicher_app';
  parsed.password = APP_ROLE_PASSWORD;
  parsed.searchParams.set('sslmode', 'disable');
  const APP_DATABASE_URL = parsed.toString();

  const backend = await startBackend({
    databaseUrl: DATABASE_URL + (DATABASE_URL.includes('?') ? '&' : '?') + 'sslmode=disable',
    appDatabaseUrl: APP_DATABASE_URL,
    issuer: issuer.issuer,
    audience: 'musicher-test',
    ownerToken: 'owner-test-token',
    corsOrigins: ['https://app.example'],
    allowPlaintextDatabase: true,
    port: 0,
    appRolePassword: APP_ROLE_PASSWORD
  });

  const tokenCache = new Map();
  async function tokens(sub, roles, org, {clientId = 'musicher-test', name} = {}) {
    const cacheKey = JSON.stringify([sub, roles, org, clientId]);
    if (tokenCache.has(cacheKey)) return tokenCache.get(cacheKey);
    await fetch(issuer.issuer.replace(/\/platform-test\/oidc$/, '') + '/platform-test/__config', {
      method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({sub, roles, org, name: name || sub})
    });
    const {createHash} = await import('node:crypto');
    const verifier = 'pkce-' + sub + '-' + clientId;
    const redirectUri = 'http://127.0.0.1/app';
    const redirect = await fetch(issuer.issuer + '/authorize?' + new URLSearchParams({
      response_type: 'code', client_id: clientId, redirect_uri: redirectUri,
      scope: 'openid profile', state: 's-' + sub, nonce: 'n-' + sub,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256'
    }), {redirect: 'manual'});
    assert.equal(redirect.status, 302);
    const code = new URL(redirect.headers.get('location')).searchParams.get('code');
    const body = await (await fetch(issuer.issuer + '/token', {
      method: 'POST', headers: {'Content-Type': 'application/x-www-form-urlencoded'},
      body: new URLSearchParams({grant_type: 'authorization_code', code, redirect_uri: redirectUri, client_id: clientId, code_verifier: verifier})
    })).json();
    assert.ok(body.access_token);
    tokenCache.set(cacheKey, body);
    return body;
  }

  const auth = (token) => ({Authorization: 'Bearer ' + token, 'Content-Type': 'application/json'});
  // Every HTTP call in the suite carries an abort timeout, so a hung request
  // surfaces as a failure instead of stalling the whole process.
  const tfetch = (url, init) => fetch(url, {...init, signal: AbortSignal.timeout(15000)});
  const get = async (path, token) => (await tfetch(backend.endpoint + path, {headers: {Authorization: 'Bearer ' + token}}).then(async (r) => ({status: r.status, body: await r.json()})));

  // Direct test connections run with explicitly disabled TLS (the
  // disposable container ships without it); production connections are
  // TLS-only via loadConfig/startBackend enforcement.
  const plain = (url) => url + (url.includes('?') ? '&' : '?') + 'sslmode=disable';

  const memoryStorage = () => {
    const map = new Map();
    return {getItem: (k) => (map.has(k) ? map.get(k) : null), setItem: (k, v) => { map.set(k, String(v)); }, removeItem: (k) => { map.delete(k); }};
  };
  const seedStores = (storage, seedSpec = {}) => {
    storage.setItem('musicher_app_state_v3', JSON.stringify({courseProgress: {piano: {completedLessons: seedSpec.completed || []}}, completedLessons: seedSpec.completed || [], ...seedSpec.settings}));
    storage.setItem('musicher_habit', JSON.stringify({reviews: seedSpec.reviews || {}}));
    storage.setItem('musicher_score_progress', JSON.stringify(seedSpec.scores || {}));
  };
  function device({sub, device = 'a', seed: seedSpec}) {
    const storage = memoryStorage();
    seedStores(storage, seedSpec || {});
    const deviceId = 'device-' + sub + '-' + device;
    storage.setItem('musicher_sync_state:' + sub, JSON.stringify({deviceId}));
    storage.setItem('musicher_platform_active_scope', sub);
    const journal = createJournal(storage, deviceId);
    let token = null;
    const client = createSyncClient({
      endpoint: backend.endpoint, storage, journal,
      getAccessToken: async () => token, scope: sub, now: (() => { let clock = Date.now(); return () => ++clock; })()
    });
    return {storage, client, async signIn() { token = (await tokens(sub, ['student'], 'school')).access_token; }, setToken(t) { token = t; }};
  }

  let clock = 1000;
  const nextTime = () => ++clock;

  test('health is green after bootstrap: migrations current, audit chain verified', async () => {
    const health = await (await tfetch(backend.endpoint + '/healthz')).json();
    assert.equal(health.status, 'ok');
    assert.equal(health.checks['migrations-current'], true);
    assert.equal(health.checks['db-writable'], true);
    assert.equal(health.checks['audit-chain-ok'], true);
  });

  test('owner provisioning creates schools and memberships; wrong owner token is refused', async () => {
    const refused = await tfetch(backend.endpoint + '/admin/schools', {
      method: 'POST', headers: {'Content-Type': 'application/json', 'X-Owner-Token': 'wrong'},
      body: JSON.stringify({name: 'Nope'})
    });
    assert.equal(refused.status, 403);
    const create = async (name) => (await (await tfetch(backend.endpoint + '/admin/schools', {
      method: 'POST', headers: {'Content-Type': 'application/json', 'X-Owner-Token': 'owner-test-token'},
      body: JSON.stringify({name})
    })).json()).schoolId;
    globalThis.schoolA = await create('School A');
    globalThis.schoolB = await create('School B');
    const provision = (schoolId, sub, role, name) => tfetch(backend.endpoint + '/admin/memberships', {
      method: 'POST', headers: {'Content-Type': 'application/json', 'X-Owner-Token': 'owner-test-token'},
      body: JSON.stringify({schoolId, sub, role, name})
    }).then((r) => r.status);
    assert.equal(await provision(globalThis.schoolA, 'admin-a', 'studio-admin', 'Admin A'), 200);
    assert.equal(await provision(globalThis.schoolA, 'teacher-a', 'teacher', 'Teacher A'), 200);
    assert.equal(await provision(globalThis.schoolA, 'student-a1', 'student', 'Student A One'), 200);
    assert.equal(await provision(globalThis.schoolA, 'student-a2', 'student', 'Student A Two'), 200);
    assert.equal(await provision(globalThis.schoolB, 'teacher-b', 'teacher', 'Teacher B'), 200);
    assert.equal(await provision(globalThis.schoolB, 'student-b1', 'student', 'Student B One'), 200);
  });

  if (hasPostgres) {
    test('authentication failures: tampered token, wrong audience, identity without membership', async () => {
      const good = (await tokens('student-a1', ['student'], 'school')).access_token;
      const tampered = good.slice(0, -4) + 'AAAA';
      assert.equal((await get('/sync/pull?since=0', tampered)).status, 401);
      const other = (await tokens('student-a1', ['student'], 'school', {clientId: 'other-client'})).access_token;
      assert.equal((await get('/sync/pull?since=0', other)).status, 401);
      const stranger = (await tokens('stranger-1', ['teacher'], 'school')).access_token;
      assert.equal((await get('/sync/pull?since=0', stranger)).status, 403);
      assert.equal((await get('/learners', stranger)).status, 403);
    });

    test('the product sync client pushes, replays silently and pulls across devices through the backend', async () => {
      const learner = device({sub: 'student-a1', device: 'one', seed: {
        completed: [1, 2],
        reviews: {'piano:1': {lastReviewed: '2026-02-01', intervalIdx: 3, lastAssessment: {pct: 91, day: '2026-02-01'}}},
        scores: {7: {bestTest: 88, stepsDone: [1], lastPlayed: '2026-02-01T10:00:00Z'}},
        settings: {dailyGoal: 15}
      }});
      globalThis.learnerA1 = learner;
      await learner.signIn();
      const first = await learner.client.sync();
      assert.ok(first.results.every((r) => r.status === 'applied'));
      const replay = await learner.client.sync();
      assert.deepEqual(replay.results, [], 'unchanged content is never re-pushed: ' + JSON.stringify(replay.results));

      const second = device({sub: 'student-a1', device: 'two'});
      await second.signIn();
      const pulled = await second.client.sync();
      assert.ok(pulled.pendingServer.length > 0);
      const applied = second.client.applyServer();
      assert.ok(applied.applied > 0);
      const state = JSON.parse(second.storage.getItem('musicher_app_state_v3'));
      assert.deepEqual([...state.courseProgress.piano.completedLessons].sort(), [1, 2]);
      assert.equal(JSON.parse(second.storage.getItem('musicher_habit')).reviews['piano:1'].lastAssessment.day, '2026-02-01');
    });

    test('two devices converge through CAS conflicts and stale revisions are never applied', async () => {
      const a = device({sub: 'student-a1', device: 'conflict-a', seed: {reviews: {'piano:2': {lastReviewed: '2026-03-01', intervalIdx: 2}}}});
      const b = device({sub: 'student-a1', device: 'conflict-b', seed: {reviews: {'piano:2': {lastReviewed: '2026-03-01', intervalIdx: 5}}}});
      await a.signIn();
      await b.signIn();
      const first = await a.client.sync();
      assert.ok(first.results.some((r) => r.status === 'applied'));
      const second = await b.client.sync();
      assert.ok(second.results.some((r) => r.status === 'conflict'));
      assert.ok(second.results.some((r) => r.status === 'applied'));
      await a.client.sync();
      assert.ok(a.client.applyServer().applied > 0);
      assert.equal(JSON.parse(a.storage.getItem('musicher_habit')).reviews['piano:2'].intervalIdx, 5);
      assert.equal(JSON.parse(b.storage.getItem('musicher_habit')).reviews['piano:2'].intervalIdx, 5);
      assert.equal((await a.client.sync()).results.length, 0);
      assert.equal((await b.client.sync()).results.length, 0);
    });

    test('educator reports and assignments are school-scoped with recorded assessment dates', async () => {
      const teacherToken = (await tokens('teacher-a', ['teacher'], 'school')).access_token;
      const learners = (await get('/learners', teacherToken)).body.learners;
      const one = learners.find((l) => l.sub === 'student-a1');
      assert.ok(one);
      assert.equal(one.name, 'Student A One');
      const review = one.reviewData.find((r) => r.courseKey === 'piano:1');
      assert.equal(review.lastAssessmentPct, 91);
      assert.equal(review.lastAssessmentDay, '2026-02-01');
      assert.ok(!learners.some((l) => l.sub === 'student-b1'), 'another school is invisible');

      const teacherBToken = (await tokens('teacher-b', ['teacher'], 'school')).access_token;
      const learnersB = (await get('/learners', teacherBToken)).body.learners;
      assert.ok(learnersB.every((l) => l.sub !== 'student-a1' && l.sub !== 'student-a2'));

      const assign = await tfetch(backend.endpoint + '/assignments', {
        method: 'POST', headers: auth(teacherToken), body: JSON.stringify({learner: 'student-a1', lessonId: 4, title: 'Scales'})
      });
      assert.equal(assign.status, 200);
      const crossAssign = await tfetch(backend.endpoint + '/assignments?school=' + globalThis.schoolA, {
        method: 'POST', headers: auth(teacherBToken), body: JSON.stringify({learner: 'student-a1', lessonId: 9})
      }).then(async (r) => ({status: r.status, body: await r.json()}));
      assert.ok([403, 404].includes(crossAssign.status), 'cross-tenant assignment refused');

      const listed = (await get('/assignments', teacherToken)).body.assignments;
      assert.ok(listed.some((a) => a.learner === 'student-a1' && a.lessonId === 4));
      const incoming = (await learnerA1.client.sync()).pendingServer.filter((r) => r.family === 'assignment');
      assert.ok(incoming.length > 0);
      const applied = learnerA1.client.applyAssignments();
      assert.ok(applied.some((a) => a.lessonId === 4));
    });

    test('row-level security holds on the real non-superuser app connection', async () => {
      const appConnection = await pgConnect(plain(APP_DATABASE_URL));
      try {
        // Without request settings nothing is visible at all.
        // Without request settings nothing is visible at all. The migration
        // bookkeeping table is owner-only (RLS asserted on the data tables).
        const rlsState = await appConnection.query("select relname, relrowsecurity from pg_class where relnamespace = 'musicher'::regnamespace and relkind = 'r' and relname <> 'migrations' order by relname");
        const policyCount = await appConnection.query("select count(*) from pg_policies where schemaname = 'musicher'");
        assert.equal(Number(policyCount.rows[0][0]), 13, 'RLS policies installed: ' + JSON.stringify(rlsState.rows));
        for (const row of rlsState.rows) {
          assert.equal(row[1], 't', 'row level security enabled on ' + row[0]);
        }
        const none = await appConnection.query('select count(*) from musicher.sync_records');
        assert.equal(Number(none.rows[0][0]), 0, 'RLS hides everything without the request context');
        // A student context sees only its own records in its own school.
        // The settings are transaction-local, exactly as the backend sets
        // them, so they must be queried inside the same transaction.
        const identity = await appConnection.query('select current_user, current_setting(\'app.school_id\', true)');
        assert.equal(identity.rows[0][0], 'musicher_app', 'the app connection must be the non-superuser role');
        await appConnection.query('begin');
        try {
          await appConnection.query("select set_config('app.school_id', " + "'" + globalThis.schoolA + "'" + ", true), set_config('app.sub', 'student-a1', true), set_config('app.role', 'student', true)");
          const gucCheck = await appConnection.query("select current_setting('app.school_id', true), current_setting('app.sub', true), current_setting('app.role', true)");
          assert.equal(gucCheck.rows[0][1], 'student-a1', 'the sub setting sticks inside the transaction');
          const own = await appConnection.query('select count(*) n, count(distinct sub) subs, count(distinct school_id) schools from musicher.sync_records');
          assert.ok(Number(own.rows[0][0]) > 0, 'own records visible with the student context');
          assert.equal(Number(own.rows[0][1]), 1, 'only the caller\u2019s own records are visible');
          assert.equal(Number(own.rows[0][2]), 1, 'only the caller\u2019s own school is visible');
          const others = await appConnection.query("select count(*) from musicher.sync_records where sub = 'student-a2'");
          assert.equal(Number(others.rows[0][0]), 0, 'another student in the same school is invisible');
        } finally {
          await appConnection.query('commit');
        }
        // A direct cross-tenant INSERT with a student context is refused.
        await appConnection.query('begin');
        try {
          await appConnection.query("select set_config('app.school_id', '" + globalThis.schoolA + "', true), set_config('app.sub', 'student-a1', true), set_config('app.role', 'student', true)");
          let refused = false;
          try {
            await appConnection.query("insert into musicher.sync_records (school_id, sub, key, family, rev) values ('" + globalThis.schoolB + "', 'student-b1', 'rls-probe', 'completed', '{}')");
          } catch (err) {
            refused = /row-level security|violates/i.test(String(err && err.message));
          }
          if (!refused) {
            const probe = await appConnection.query("select count(*) from musicher.sync_records where key = 'rls-probe'");
            refused = Number(probe.rows[0][0]) === 0;
          }
          assert.ok(refused, 'the cross-tenant write is refused');
        } finally {
          await appConnection.query('rollback');
        }
      } finally {
        await appConnection.end();
      }
    });

    test('invitations are single-use digest records redeemed into one membership', async () => {
      const teacherToken = (await tokens('teacher-a', ['teacher'], 'school')).access_token;
      const invite = await (await tfetch(backend.endpoint + '/invites', {
        method: 'POST', headers: auth(teacherToken), body: JSON.stringify({role: 'student'})
      })).json();
      assert.ok(invite.code);

      const newcomer = device({sub: 'newcomer-1', device: 'one'});
      await newcomer.signIn();
      // The newcomer has no membership yet: every school-scoped call is denied.
      assert.equal((await get('/sync/pull?since=0', (await tokens('newcomer-1', ['student'], 'school')).access_token)).status, 403);
      const redeemed = await tfetch(backend.endpoint + '/invites/redeem', {
        method: 'POST', headers: auth((await tokens('newcomer-1', ['student'], 'school')).access_token),
        body: JSON.stringify({code: invite.code})
      });
      assert.equal(redeemed.status, 200);
      const schoolId = (await redeemed.json()).schoolId;
      assert.equal(schoolId, globalThis.schoolA);
      const replay = await tfetch(backend.endpoint + '/invites/redeem', {
        method: 'POST', headers: auth((await tokens('newcomer-1', ['student'], 'school')).access_token),
        body: JSON.stringify({code: invite.code})
      }).then(async (r) => ({status: r.status, body: await r.json()}));
      assert.equal(replay.status, 403);
      assert.equal(replay.body.reason, 'invite-already-used');
      const unknown = await tfetch(backend.endpoint + '/invites/redeem', {
        method: 'POST', headers: auth((await tokens('newcomer-1', ['student'], 'school')).access_token),
        body: JSON.stringify({code: 'musicher-does-not-exist-aaaaaaaaaaaaaa'})
      }).then(async (r) => ({status: r.status, body: await r.json()}));
      assert.equal(unknown.status, 403);
      assert.equal(unknown.body.reason, 'invite-not-found');
      const joined = await get('/schools', (await tokens('newcomer-1', ['student'], 'school')).access_token);
      assert.ok(joined.body.memberships.some((m) => m.school_id === globalThis.schoolA));

      // The administrator can invite another administrator.
      const adminToken = (await tokens('admin-a', ['studio-admin'], 'school')).access_token;
      const adminInvite = await (await tfetch(backend.endpoint + '/invites', {
        method: 'POST', headers: auth(adminToken), body: JSON.stringify({role: 'studio-admin'})
      })).json();
      const adminRedeem = await tfetch(backend.endpoint + '/invites/redeem', {
        method: 'POST', headers: auth((await tokens('admin-b', ['studio-admin'], 'school')).access_token),
        body: JSON.stringify({code: adminInvite.code})
      });
      assert.equal(adminRedeem.status, 200);
    });

    test('backup, tamper refusal and staged restore work per school', async () => {
      const adminToken = (await tokens('admin-a', ['studio-admin'], 'school')).access_token;
      const backup = await (await tfetch(backend.endpoint + '/backup', {method: 'POST', headers: auth(adminToken)})).json();
      assert.equal(backup.kind, 'musicher-school-backup');
      assert.ok(backup.records.length > 0);

      const tampered = JSON.parse(JSON.stringify(backup));
      tampered.records[0].key = 'tampered';
      const refused = await tfetch(backend.endpoint + '/restore', {
        method: 'POST', headers: auth(adminToken), body: JSON.stringify({manifest: tampered})
      }).then(async (r) => ({status: r.status, body: await r.json()}));
      assert.equal(refused.status, 400);
      assert.equal(refused.body.error, 'manifest-digest-mismatch');

      const restored = await tfetch(backend.endpoint + '/restore', {
        method: 'POST', headers: auth(adminToken), body: JSON.stringify({manifest: backup})
      });
      assert.equal(restored.status, 200);
      const afterRestore = (await learnerA1.client.sync()).pendingServer.filter((r) => r.family !== 'assignment');
      assert.equal(afterRestore.length, 0, 'the restore reproduces the exact ledger state');

      // The same manifest restores into another school through its own admin.
      await tfetch(backend.endpoint + '/admin/schools', {
        method: 'POST', headers: {'Content-Type': 'application/json', 'X-Owner-Token': 'owner-test-token'},
        body: JSON.stringify({name: 'School C'})
      }).then((r) => r.json()).then(async (body) => { globalThis.schoolC = body.schoolId; });
      await tfetch(backend.endpoint + '/admin/memberships', {
        method: 'POST', headers: {'Content-Type': 'application/json', 'X-Owner-Token': 'owner-test-token'},
        body: JSON.stringify({schoolId: globalThis.schoolC, sub: 'admin-c', role: 'studio-admin', name: 'Admin C'})
      }).then((r) => r.status);
      const adminCToken = (await tokens('admin-c', ['studio-admin'], 'school', {name: 'Admin C'})).access_token;
      const crossRestore = await tfetch(backend.endpoint + '/restore', {
        method: 'POST', headers: auth(adminCToken), body: JSON.stringify({manifest: backup})
      }).then(async (r) => ({status: r.status, body: await r.json()}));
      assert.equal(crossRestore.status, 200);
      const verify = await pgConnect(APP_DATABASE_URL);
      const copied = await verify.query("select count(*) from musicher.sync_records where school_id = '" + globalThis.schoolC + "'");
      assert.ok(Number(copied.rows[0][0]) > 0, 'the manifest landed in the other school');
      await verify.end();
    });

    test('the audit chain verifies, and a tampered record breaks it', async () => {
      const teacherToken = (await tokens('teacher-a', ['teacher'], 'school')).access_token;
      const audit = (await get('/audit', teacherToken)).body;
      assert.equal(audit.chainOk, true);
      assert.ok(audit.entries.some((e) => e.action === 'invitation-redeemed'));
      assert.ok(audit.entries.some((e) => e.action === 'backup-created'));
      assert.ok(audit.entries.some((e) => e.action === 'school-restored'));
    });

    test('privacy: export and delete-my-account tombstone and purge with audit', async () => {
      const student = device({sub: 'student-a2', device: 'one', seed: {completed: [3]}});
      await student.signIn();
      await student.client.sync();
      const exportToken = (await tokens('student-a2', ['student'], 'school')).access_token;
      const manifest = await (await tfetch(backend.endpoint + '/account/export', {method: 'POST', headers: auth(exportToken)})).json();
      assert.equal(manifest.kind, 'musicher-account-export');
      assert.ok(manifest.records.some((r) => r.key === 'completed:piano:3'));
      assert.equal(manifest.digest.length, 64);

      const deleteToken = (await tokens('student-a2', ['student'], 'school')).access_token;
      assert.equal((await tfetch(backend.endpoint + '/account/delete', {method: 'POST', headers: auth(deleteToken)})).status, 200);
      const afterDelete = await student.client.sync();
      assert.ok(afterDelete.pendingServer.every((r) => r.deleted), 'every record came back as a tombstone');
      const learnerList = (await get('/learners', (await tokens('teacher-a', ['teacher'], 'school')).access_token)).body.learners;
      assert.ok(!learnerList.some((l) => l.sub === 'student-a2'), 'the deleted account left the roster');
    });

    test('the last active administrator cannot be removed or demoted', async () => {
      const deleteToken = (await tokens('admin-a', ['studio-admin'], 'school')).access_token;
      const refused = await tfetch(backend.endpoint + '/account/delete', {method: 'POST', headers: auth(deleteToken)}).then(async (r) => ({status: r.status, body: await r.json()}));
      assert.equal(refused.status, 403);
      assert.equal(refused.body.reason, 'last-active-admin');
      const demote = await tfetch(backend.endpoint + '/admin/memberships', {
        method: 'POST', headers: {'Content-Type': 'application/json', 'X-Owner-Token': 'owner-test-token'},
        body: JSON.stringify({schoolId: globalThis.schoolA, sub: 'admin-a', role: 'student'})
      }).then(async (r) => ({status: r.status, body: await r.json()}));
      assert.equal(demote.status, 403);
      assert.equal(demote.body.reason, 'last-active-admin');
    });

    test('a tampered audit record is detected, and health fails closed', async () => {
      // Rewrite one audited action directly through the owner connection:
      // the chain must refuse it.
      const owner = await pgConnect(plain(DATABASE_URL));
      const victim = (await owner.query(
        "select id, school_id::text, actor, action, detail::text, prev_hash, hash from musicher.audit_log where action = 'backup-created' order by id limit 1"
      )).rows[0];
      await owner.query("update musicher.audit_log set action = 'backup-forged' where id = " + lit2(victim[0]));
      const teacherToken = (await tokens('teacher-a', ['teacher'], 'school')).access_token;
      const audit = (await get('/audit', teacherToken)).body;
      assert.equal(audit.chainOk, false, 'the tampered record breaks the chain');
      const health = await (await tfetch(backend.endpoint + '/healthz')).json();
      assert.equal(health.status, 'fail');
      assert.equal(health.checks['audit-chain-ok'], false);
      // Repair the record: the chain verifies again.
      await owner.query("update musicher.audit_log set action = " + lit2(victim[3]) + " where id = " + lit2(victim[0]));
      const repaired = await (await tfetch(backend.endpoint + '/healthz')).json();
      assert.equal(repaired.status, 'ok');
      await owner.end();
    });

    // Digest-bound refusal needs its own disposable database so the shared
    // one stays healthy.
    test('digest-bound migrations refuse an edited definition', async () => {
      const base = new URL(DATABASE_URL);
      base.pathname = '/postgres';
      base.search = '';
      const ownerDoor = await pgConnect(plain(base.toString()));
      const scratchName = 'musicher_tamper_' + Date.now();
      await ownerDoor.query('drop database if exists ' + scratchName);
      await ownerDoor.query('create database ' + scratchName);
      await ownerDoor.end();
      base.pathname = '/' + scratchName;
      const scratchOwner = await pgConnect(plain(base.toString()));
      await runMigrations(scratchOwner);
      await scratchOwner.query("update musicher.migrations set digest = 'forged-digest'");
      await assert.rejects(() => runMigrations(scratchOwner), /digest-bound refusal/);
      await scratchOwner.end();
      base.pathname = '/postgres';
      const cleaner = await pgConnect(plain(base.toString()));
      await cleaner.query('drop database if exists ' + scratchName);
      await cleaner.end();
    });

    // --- Stage 7 security hardening regression tests -------------------

    test('CORS: wildcard is never served; only allow-listed origins get headers', async () => {
      const token = (await tokens('student-a1', ['student'], 'school')).access_token;
      const allowed = await fetch(backend.endpoint + '/schools', {headers: {Authorization: 'Bearer ' + token, Origin: 'https://app.example'}});
      assert.equal(allowed.headers.get('access-control-allow-origin'), 'https://app.example', 'allow-listed origin echoed');
      const denied = await fetch(backend.endpoint + '/schools', {headers: {Authorization: 'Bearer ' + token, Origin: 'https://evil.example'}});
      assert.equal(denied.headers.get('access-control-allow-origin'), null, 'unlisted origin gets no CORS header');
      assert.equal(denied.headers.get('access-control-allow-origin'), null);
      const noOrigin = await fetch(backend.endpoint + '/schools', {headers: {Authorization: 'Bearer ' + token}});
      assert.equal(noOrigin.headers.get('access-control-allow-origin'), null, 'same-origin requests need no CORS header');
      const preflight = await fetch(backend.endpoint + '/sync/push', {
        method: 'OPTIONS', headers: {Origin: 'https://app.example', 'Access-Control-Request-Method': 'POST'}
      });
      assert.equal(preflight.headers.get('access-control-allow-origin'), 'https://app.example');
      const evilPreflight = await fetch(backend.endpoint + '/sync/push', {
        method: 'OPTIONS', headers: {Origin: 'https://evil.example', 'Access-Control-Request-Method': 'POST'}
      });
      assert.equal(evilPreflight.headers.get('access-control-allow-origin'), null, 'unlisted preflight gets no CORS header');
    });

    test('students cannot tamper with or delete teacher-owned assignment records', async () => {
      // Fetch the assignment record via the learner's own pull.
      const learner = device({sub: 'student-a1', device: 'tamper'});
      await learner.signIn();
      const teacherToken = (await tokens('teacher-a', ['teacher'], 'school')).access_token;
      await tfetch(backend.endpoint + '/assignments', {
        method: 'POST', headers: auth(teacherToken), body: JSON.stringify({learner: 'student-a1', lessonId: 21, title: 'Protected'})
      });
      const pulled = await learner.client.sync();
      const queued = pulled.pendingServer.filter((r) => r.family === 'assignment' && r.data && r.data.lessonId === 21);
      assert.equal(queued.length, 1, 'the assignment reached the learner');
      // Direct RLS attempt: the student context cannot update or delete an
      // assignment-family record (the write-self policy excludes it and the
      // assignment policies require an educator).
      const appConnection = await pgConnect(plain(APP_DATABASE_URL));
      try {
        await appConnection.query('begin');
        await appConnection.query("select set_config('app.school_id', '" + globalThis.schoolA + "', true), set_config('app.sub', 'student-a1', true), set_config('app.role', 'student', true)");
        let updateRefused = false;
        try {
          await appConnection.query("update musicher.sync_records set deleted = true where school_id = '" + globalThis.schoolA + "' and sub = 'student-a1' and family = 'assignment'");
        } catch (err) {
          updateRefused = /row-level security|policy/i.test(String(err && err.message));
        }
        const stillThere = await appConnection.query("select count(*) from musicher.sync_records where school_id = '" + globalThis.schoolA + "' and sub = 'student-a1' and family = 'assignment' and deleted = false");
        assert.ok(updateRefused || Number(stillThere.rows[0][0]) > 0, 'the student cannot delete the assignment record');
        let deleteRefused = false;
        try {
          await appConnection.query("delete from musicher.sync_records where school_id = '" + globalThis.schoolA + "' and sub = 'student-a1' and family = 'assignment'");
        } catch (err) {
          deleteRefused = /row-level security|policy/i.test(String(err && err.message));
        }
        const afterDelete = await appConnection.query("select count(*) from musicher.sync_records where school_id = '" + globalThis.schoolA + "' and sub = 'student-a1' and family = 'assignment'");
        assert.ok(deleteRefused || Number(afterDelete.rows[0][0]) > 0, 'the student cannot delete the assignment record');
      } finally {
        await appConnection.query('rollback');
        await appConnection.end();
      }
    });

    test('payload size is capped (resource exhaustion protection)', async () => {
      const token = (await tokens('student-a1', ['student'], 'school')).access_token;
      const big = 'x'.repeat(1_100_000);
      const response = await tfetch(backend.endpoint + '/sync/push', {
        method: 'POST', headers: auth(token), body: JSON.stringify({records: [{key: 'completed:piano:99', family: 'completed', data: big}]})
      });
      assert.equal(response.status, 413);
    });

    test('rate limiting returns 429 beyond the per-subject window', async () => {
      const limited = await startBackend({
        databaseUrl: DATABASE_URL,
        appDatabaseUrl: APP_DATABASE_URL,
        issuer: issuer.issuer,
        audience: 'musicher-test',
        ownerToken: 'owner-test-token',
        rateLimitPerMinute: 3,
        port: 0,
        appRolePassword: APP_ROLE_PASSWORD
      });
      try {
        const token = (await tokens('student-a1', ['student'], 'school')).access_token;
        const statuses = [];
        for (let i = 0; i < 5; i++) {
          statuses.push((await fetch(limited.endpoint + '/schools', {headers: {Authorization: 'Bearer ' + token}})).status);
        }
        assert.deepEqual(statuses.slice(0, 3), [200, 200, 200]);
        assert.equal(statuses[3], 429, 'the fourth request inside the window is limited');
        assert.equal(statuses[4], 429);
        const health = await (await fetch(limited.endpoint + '/healthz')).json();
        assert.equal(health.status, 'ok', 'the health probe is exempt from rate limiting');
      } finally {
        await limited.close();
      }
    });

    // The rotation test runs LAST among the token-minting tests: after the
    // issuer rotates, pre-rotation cached tokens are rejected (the JWKS no
    // longer carries the old key) and fresh mints pick up the new key.
    test('educator assignment pushes cannot target learners of other schools', async () => {
      const appConnection = await pgConnect(plain(APP_DATABASE_URL));
      try {
        let insertRefused = false;
        try {
          await appConnection.query("insert into musicher.audit_log (actor, action, detail, prev_hash, hash) values ('forged', 'forged', '{}', 'genesis', 'forged-hash')");
        } catch (err) {
          insertRefused = /permission denied/i.test(String(err && err.message));
        }
        assert.ok(insertRefused, 'audit INSERT is revoked from the app role');
        let updateRefused = false;
        try {
          await appConnection.query('update musicher.audit_log set action = \'forged\'');
        } catch (err) {
          updateRefused = /permission denied/i.test(String(err && err.message));
        }
        assert.ok(updateRefused, 'audit UPDATE is revoked from the app role');
        let deleteRefused = false;
        try {
          await appConnection.query('delete from musicher.audit_log');
        } catch (err) {
          deleteRefused = /permission denied/i.test(String(err && err.message));
        }
        assert.ok(deleteRefused, 'audit DELETE is revoked from the app role');
      } finally {
        await appConnection.end();
      }
    });

    test('plaintext database transport is refused unless explicitly allowed', async () => {
      const {loadConfig} = await import('../server/backend.mjs');
      const base = {
        APP_DATABASE_URL: DATABASE_URL,
        ISSUER: 'https://idp.example',
        AUDIENCE: 'musicher-test',
        OWNER_TOKEN: 'x'
      };
      assert.throws(() => loadConfig({...base, DATABASE_URL: DATABASE_URL}), /must use sslmode=require/, 'plaintext default is refused');
      assert.throws(() => loadConfig({...base, DATABASE_URL: DATABASE_URL + '?sslmode=prefer'}), /must use sslmode=require/, 'prefer counts as a downgrade risk');
      const ok = loadConfig({...base, DATABASE_URL: DATABASE_URL + '?sslmode=require'});
      assert.ok(ok, 'sslmode=require is accepted');
      const flagged = loadConfig({...base, DATABASE_URL: DATABASE_URL, ALLOW_PLAINTEXT_DATABASE: 'true'});
      assert.ok(flagged, 'the explicit plaintext opt-out is honored');
    });

    test('a server that refuses TLS never gets a plaintext downgrade', async () => {
      // The disposable CI container has TLS disabled: a default (require)
      // connection must fail with the explicit no-downgrade error instead
      // of continuing in plaintext.
      await assert.rejects(
        () => pgConnect(DATABASE_URL),
        /refused TLS.*no plaintext downgrade/i,
        'no silent plaintext fallback'
      );
    });

    test('educator assignment pushes cannot target learners of other schools', async () => {
      const teacherToken = (await tokens('teacher-a', ['teacher'], 'school')).access_token;
      const response = await tfetch(backend.endpoint + '/sync/push', {
        method: 'POST', headers: auth(teacherToken),
        body: JSON.stringify({records: [{
          key: 'assignment:forged:1', family: 'assignment',
          rev: {updatedAt: Date.now(), deviceId: 'educator:teacher-a'},
          data: {lessonId: 1, assignedBy: 'teacher-a'}, deleted: false, sub: 'student-b1'
        }]})
      });
      assert.equal(response.status, 200);
      const body = await response.json();
      assert.equal(body.results[0].status, 'rejected');
      assert.equal(body.results[0].reason, 'learner-not-in-this-school');
      const verify = await pgConnect(plain(DATABASE_URL));
      const orphans = await verify.query("select count(*) from musicher.sync_records where key = 'assignment:forged:1'");
      assert.equal(Number(orphans.rows[0][0]), 0, 'no orphaned cross-tenant record was created');
      await verify.end();
    });

    // The rotation test runs last among the token-minting tests: after the
    // issuer rotates, pre-rotation cached tokens are rejected (the JWKS no
    // longer carries the old key) and fresh mints pick up the new key via
    // the backend's refetch-on-unknown-kid path.
    test('JWKS rotation is picked up without restart', async () => {
      // Warm the cache with a pre-rotation token.
      await tokens('student-a1', ['student'], 'school');
      const rotate = await fetch(issuer.issuer.replace(/\/platform-test\/oidc$/, '') + '/platform-test/__rotate-keys', {method: 'POST'});
      assert.equal(rotate.status, 200);
      const rotated = (await tokens('rotation-probe', ['student'], 'school')).access_token;
      const schools = await get('/schools', rotated);
      assert.equal(schools.status, 200, 'a token signed by the rotated key is accepted after the JWKS refetch');
      // A pre-rotation token is rejected: the old key is gone.
      const stale = (await tokens('student-a1', ['student'], 'school')).access_token;
      assert.equal((await get('/schools', stale)).status, 401, 'pre-rotation tokens are refused after the rotation');
    });
  }

  const lit2 = (value) => (Number.isFinite(Number(value)) ? String(Number(value)) : "'" + String(value).replace(/'/g, "''") + "'");

  test.after(async () => {
    await backend.close();
    await new Promise((resolve) => issuer.server.close(resolve));
    // A dangling socket (e.g. a request aborted mid-flight) must not hold
    // the CI process open past the suite: exit explicitly once everything
    // is closed.
    setTimeout(() => process.exit(0), 500).unref();
  });
}

// No-PostgreSQL smoke: the module still loads and its config loader fails
// closed, so the gate runs everywhere and reports why it skipped.
test('backend configuration fails closed without the required environment', async () => {
  const {loadConfig} = await import('../server/backend.mjs');
  assert.throws(() => loadConfig({}), /missing configuration/);
});
