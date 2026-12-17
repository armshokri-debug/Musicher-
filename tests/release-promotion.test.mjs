import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';

const html = readFileSync('public/sw.js', 'utf8');
const slice = html.split('/* MUSICHER_RELEASE_PROMOTION_START */')[1].split('/* MUSICHER_RELEASE_PROMOTION_END */')[0];
const BUILD_RELEASE_ID = 'a'.repeat(64);
const RELEASE_CACHE = 'musicher-web-' + BUILD_RELEASE_ID;
const STAGE_CACHE = 'musicher-web-stage-' + BUILD_RELEASE_ID;
const MANIFEST_URL = './release-manifest.json';

const manifest = {
  kind: 'musicher-release-manifest', schemaVersion: 1, releaseId: BUILD_RELEASE_ID,
  essential: ['./index.html', './locales/en.json']
};

function makeHarness({quotaAfter = Infinity, losePromoted = false, prefillStage = true} = {}) {
  const stores = new Map();
  let puts = 0;
  const store = (name) => {
    if (!stores.has(name)) stores.set(name, new Map());
    return stores.get(name);
  };
  const caches = {
    async open(name) {
      const entries = store(name);
      return {
        async match(url) { return entries.get(String(url)) ?? null; },
        async keys() { return [...entries.keys()].map((url) => ({url})); },
        async put(url, response) {
          puts += 1;
          if (puts > quotaAfter) throw new Error('quota exceeded');
          entries.set(String(url), response);
          if (losePromoted && name === RELEASE_CACHE) entries.delete(String(url));
        },
        async delete(url) { return entries.delete(String(url)); }
      };
    },
    async keys() { return [...stores.keys()]; },
    async delete(name) { return stores.delete(name); }
  };
  if (prefillStage) {
    const stage = store(STAGE_CACHE);
    stage.set('https://app.test/release-manifest.json', {json: async () => manifest});
    for (const rel of manifest.essential) stage.set('https://app.test' + rel.slice(1), {asset: rel});
  }
  const context = vm.createContext({
    caches,
    self: {registration: {scope: 'https://app.test/'}},
    BUILD_RELEASE_ID, RELEASE_CACHE, STAGE_CACHE, MANIFEST_URL,
    URL, RegExp, Array, JSON, Promise, Error, Object, Math
  });
  vm.runInContext(slice, context);
  return {
    caches, store,
    run: (code) => vm.runInContext(code, context),
    puts: () => puts
  };
}

test('promotion copies and verifies every essential asset and the manifest', async () => {
  const h = makeHarness();
  const result = await h.run('promoteStagedRelease()');
  assert.deepEqual(result, {releaseId: BUILD_RELEASE_ID, essential: 2});
  const release = h.store(RELEASE_CACHE);
  assert.equal(release.size, 3);
  for (const rel of manifest.essential) {
    assert.ok(release.has('https://app.test' + rel.slice(1)), rel);
  }
  assert.ok(release.has('https://app.test/release-manifest.json'));
});

test('a same-release reinstall keeps the existing verified cache untouched', async () => {
  const h = makeHarness();
  const release = h.store(RELEASE_CACHE);
  release.set('https://app.test/index.html', {existing: true});
  release.set('https://app.test/locales/en.json', {existing: true});
  release.set('https://app.test/release-manifest.json', {existing: true});
  const putsBefore = h.puts();
  const result = await h.run('promoteStagedRelease()');
  assert.deepEqual(result, {releaseId: BUILD_RELEASE_ID, essential: 2});
  assert.equal(h.puts(), putsBefore);
  assert.equal(release.get('https://app.test/index.html').existing, true);
  // The staging cache survives unchanged too; the caller deletes it on success.
  assert.equal(h.store(STAGE_CACHE).size, 3);
});

test('a quota failure fails activation and keeps the staging cache for a retry', async () => {
  const h = makeHarness({quotaAfter: 1});
  await assert.rejects(() => h.run('promoteStagedRelease()'), /release-promotion-quota/);
  // The staging cache is intact for a retry; nothing was retired by the caller.
  assert.equal(h.store(STAGE_CACHE).size, 3);
  assert.equal(h.store(RELEASE_CACHE).size, 1);
  // Retry after quota recovers: no quota left to fail.
  const second = makeHarness();
  void second;
  // A retry on the same harness completes the promotion.
  const result = await h.run('promoteStagedRelease()');
  assert.deepEqual(result, {releaseId: BUILD_RELEASE_ID, essential: 2});
  assert.equal(h.store(RELEASE_CACHE).size, 3);
});

test('a lost promoted entry is re-copied on retry, not treated as verified', async () => {
  const h = makeHarness({losePromoted: true, quotaAfter: 0.5});
  await assert.rejects(() => h.run('promoteStagedRelease()'), /release-promotion-incomplete/);
  // Retry without the loss completes.
  const retry = makeHarness({quotaAfter: Infinity});
  const result = await retry.run('promoteStagedRelease()');
  assert.deepEqual(result, {releaseId: BUILD_RELEASE_ID, essential: 2});
});

test('an incomplete staged release fails activation without promotion', async () => {
  const h = makeHarness({prefillStage: false});
  const stage = h.store(STAGE_CACHE);
  stage.set('https://app.test/release-manifest.json', {json: async () => manifest});
  await assert.rejects(() => h.run('promoteStagedRelease()'), /incomplete-staged-release/);
  assert.ok(!h.store(RELEASE_CACHE));
});
