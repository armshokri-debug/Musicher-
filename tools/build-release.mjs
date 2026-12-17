#!/usr/bin/env node
/* Binds the service worker's release identity to the actual build artifact
   (SFP release standards: digest binding, complete manifest, no hand-bumped
   versions). Runs after `vite build`:
   - computes the SHA-256 of every recorded artifact in dist,
   - derives the release id from the essential assets,
   - injects that id into dist/sw.js (so a genuinely different build always
     produces genuinely different worker bytes),
   - writes dist/release-manifest.json with per-asset digests and sizes.
   Zero dependencies; deterministic for identical inputs. */
import {createHash} from 'node:crypto';
import {readFile, writeFile} from 'node:fs/promises';
import {join} from 'node:path';

const dist = 'dist';
const ESSENTIAL = ['./index.html', './manifest.webmanifest', './icon.svg', './locales/en.json', './locales/fa.json'];
const RECORDED = [...ESSENTIAL, './sw.js'];
const PLACEHOLDER = 'const BUILD_RELEASE_ID = "__RELEASE_ID__";';

const assets = {};
for (const rel of RECORDED) {
  const bytes = await readFile(join(dist, rel.slice(2)));
  assets[rel] = {sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length};
}

const essential = {};
for (const rel of ESSENTIAL) {
  essential[rel] = {sha256: assets[rel].sha256, bytes: assets[rel].bytes};
}
const releaseId = createHash('sha256').update(JSON.stringify(essential)).digest('hex');

const swSource = await readFile(join(dist, 'sw.js'), 'utf8');
if (!swSource.includes(PLACEHOLDER)) {
  throw new Error('dist/sw.js is missing the release-id placeholder; the packaged worker is stale');
}
const swOut = swSource.replace(PLACEHOLDER, `const BUILD_RELEASE_ID = "${releaseId}";`);
assets['./sw.js'] = {
  sha256: createHash('sha256').update(swOut, 'utf8').digest('hex'),
  bytes: Buffer.byteLength(swOut, 'utf8')
};

const manifest = {schemaVersion: 1, kind: 'musicher-release-manifest', releaseId, essential: ESSENTIAL, assets};
await writeFile(join(dist, 'sw.js'), swOut);
await writeFile(join(dist, 'release-manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
console.log('release', releaseId);
