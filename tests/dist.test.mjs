import {test} from 'node:test';
import assert from 'node:assert/strict';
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
test('offline shell manifest, icon and service worker are packaged and linked',()=>{
  assert.ok(statSync('dist/manifest.webmanifest').size>0,'manifest');
  assert.ok(statSync('dist/sw.js').size>0,'service worker');
  assert.ok(statSync('dist/icon.svg').size>0,'icon');
  const html=readFileSync('dist/index.html','utf8');
  assert.ok(html.includes('manifest.webmanifest'),'manifest link');
  assert.ok(html.includes('serviceWorker.register'),'registration');
  const swSource=readFileSync('dist/sw.js','utf8');
  // Release safety invariants.
  assert.ok(!swSource.includes('clients.claim'),'no mid-session controller claim');
  assert.ok(!swSource.includes('skipWaiting'),'no skip-waiting takeover path');
  assert.ok(swSource.includes('musicher-web-'),'application-scoped release cache identity');
  assert.ok(swSource.includes('missing-essential-assets'),'complete-essential-install gate');
});
