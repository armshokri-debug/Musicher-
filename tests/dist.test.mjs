import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync,readdirSync,statSync} from 'node:fs';
import {join} from 'node:path';

function verifyTree(source){
  for(const entry of readdirSync(source,{withFileTypes:true})){
    const path=join(source,entry.name);
    if(entry.isDirectory())verifyTree(path);
    else if(entry.isFile())assert.deepEqual(readFileSync(join('dist',path)),readFileSync(path),path);
    else assert.fail('Unexpected curriculum entry '+path);
  }
}
test('production bundle contains the original bilingual curriculum and score data',()=>{
  assert.ok(statSync('dist/index.html').size>0);
  verifyTree('content');verifyTree('locales');
});
test('dist/platform ships exactly the production platform modules and no test infrastructure',()=>{
  const files=readdirSync('dist/platform').sort();
  assert.deepEqual(files,['client.js','journal.js','main.js','merge.js','oidc.js','scope.js','ui.js']);
  const bundled=readFileSync('dist/platform/main.js','utf8');
  assert.ok(!bundled.includes('startTestIssuer'),'no test issuer in the bundle');
  assert.ok(!bundled.includes('startPlatformService'),'no test ledger in the bundle');
});
test('offline shell manifest, icon and service worker are packaged and linked',()=>{
  assert.ok(statSync('dist/manifest.webmanifest').size>0,'manifest');
  assert.ok(statSync('dist/sw.js').size>0,'service worker');
  assert.ok(statSync('dist/icon.svg').size>0,'icon');
  const swSource=readFileSync('dist/sw.js','utf8');
  // Release safety invariants.
  assert.ok(!swSource.includes('clients.claim'),'no mid-session controller claim');
  assert.ok(!swSource.includes('skipWaiting'),'no skip-waiting takeover path');
  assert.ok(swSource.includes('musicher-web-'),'application-scoped release cache identity');
  assert.ok(swSource.includes('musicher-web-stage-'),'staged installation');
  assert.ok(!swSource.includes('caches.delete(RELEASE_CACHE)'),'install never deletes the active release cache');
  assert.ok(swSource.includes('missing-essential-assets'),'complete-essential-install gate');
  assert.ok(swSource.includes('asset-digest-mismatch'),'digest-verification gate');
  assert.ok(swSource.includes('release-promotion-quota'),'promotion quota gate');
  assert.ok(swSource.includes('release-promotion-incomplete'),'promotion verification gate');
  assert.ok(!swSource.includes('__RELEASE_ID__'),'release id injected from the build artifact');
  const manifest=JSON.parse(readFileSync('dist/release-manifest.json','utf8'));
  assert.equal(manifest.kind,'musicher-release-manifest');
  assert.ok(/^[0-9a-f]{64}$/.test(manifest.releaseId),'digest-bound release id');
  assert.ok(swSource.includes(manifest.releaseId),'worker bytes carry this build\u2019s release id');
  // The worker template digest binds the release id to the template bytes.
  assert.equal(manifest.workerTemplate.sha256,createHash('sha256').update(readFileSync('public/sw.js')).digest('hex'),'worker template digest');
  // The manifest covers the complete production runtime inventory.
  const recorded=new Set(Object.keys(manifest.assets));
  const walk=(dir)=>{
    for(const entry of readdirSync(dir,{withFileTypes:true})){
      const path=join(dir,entry.name);
      if(entry.isDirectory())walk(path);
      else{
        const rel='./'+path.slice(5).split('\\').join('/');
        if(rel==='./release-manifest.json')continue;
        assert.ok(recorded.has(rel),'runtime inventory missing '+rel);
      }
    }
  };
  walk('dist');
  assert.equal(manifest.assets['./sw.js'].sha256,createHash('sha256').update(swSource).digest('hex'),'worker bytes digest');
  // The release id recomputes exactly from essential assets, the worker
  // template and the complete inventory (excluding the injected worker).
  const essential={};
  for(const rel of manifest.essential)essential[rel]=manifest.assets[rel];
  const inventory={};
  for(const rel of Object.keys(manifest.assets).sort()){
    if(rel!=='./sw.js')inventory[rel]=manifest.assets[rel];
  }
  const expectedId=createHash('sha256')
    .update(JSON.stringify({essential,workerTemplate:manifest.workerTemplate,inventory}))
    .digest('hex');
  assert.equal(manifest.releaseId,expectedId,'release id binds template and complete inventory');
});
