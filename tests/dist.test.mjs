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
  // Release safety: the worker must never claim an already-running page
  // mid-session (mixed asset versions); updates apply on the next navigation.
  assert.ok(!readFileSync('dist/sw.js','utf8').includes('clients.claim'),'no clients.claim');
});
