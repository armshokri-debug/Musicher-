#!/usr/bin/env node
/* Binds the service worker's release identity to the actual build artifact
   (SFP release standards: digest binding, complete manifest, no hand-bumped
   versions). Runs after `vite build`:
   - records the COMPLETE production runtime inventory of dist (every file,
     with SHA-256 and size),
   - records the worker template digest (public/sw.js before injection),
   - derives the release id from the essential assets, the worker template
     and the complete inventory,
   - injects that id into dist/sw.js (so genuinely different builds always
     produce genuinely different worker bytes),
   - writes dist/release-manifest.json with the full inventory.
   Zero dependencies; deterministic for identical inputs. The worker script
   itself is recorded separately after injection (its bytes carry the id). */
import {createHash} from 'node:crypto';
import {readFile, writeFile, readdir} from 'node:fs/promises';
import {join} from 'node:path';

const dist = 'dist';
const templatePath = 'public/sw.js';
const ESSENTIAL = ['./index.html', './manifest.webmanifest', './icon.svg', './locales/en.json', './locales/fa.json'];
const PLACEHOLDER = 'const BUILD_RELEASE_ID = "__RELEASE_ID__";';

async function walk(dir) {
  const entries = await readdir(dir, {withFileTypes: true});
  const files = [];
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...await walk(path));
    else files.push(path);
  }
  return files;
}

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

// Complete production runtime inventory: every dist file except the worker
// (recorded after injection) and the manifest itself (self-recording).
const distFiles = await walk(dist);
const inventory = {};
for (const path of distFiles.sort()) {
  const rel = './' + path.slice(dist.length + 1).split('\\').join('/');
  if (rel === './sw.js' || rel === './release-manifest.json') continue;
  const bytes = await readFile(path);
  inventory[rel] = {sha256: sha256(bytes), bytes: bytes.length};
}

const essential = {};
for (const rel of ESSENTIAL) {
  const asset = inventory[rel];
  if (!asset) throw new Error('essential asset missing from the build: ' + rel);
  essential[rel] = {sha256: asset.sha256, bytes: asset.bytes};
}

const templateBytes = await readFile(templatePath);
const workerTemplate = {sha256: sha256(templateBytes), bytes: templateBytes.length};

const releaseId = createHash('sha256')
  .update(JSON.stringify({essential, workerTemplate, inventory}))
  .digest('hex');

const swSource = await readFile(join(dist, 'sw.js'), 'utf8');
if (!swSource.includes(PLACEHOLDER)) {
  throw new Error('dist/sw.js is missing the release-id placeholder; the packaged worker is stale');
}
const swOut = swSource.replace(PLACEHOLDER, `const BUILD_RELEASE_ID = "${releaseId}";`);
const assets = {...inventory, './sw.js': {sha256: sha256(Buffer.from(swOut, 'utf8')), bytes: Buffer.byteLength(swOut, 'utf8')}};

const manifest = {schemaVersion: 1, kind: 'musicher-release-manifest', releaseId, workerTemplate, essential: ESSENTIAL, assets};
await writeFile(join(dist, 'sw.js'), swOut);
await writeFile(join(dist, 'release-manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
console.log('release', releaseId);
