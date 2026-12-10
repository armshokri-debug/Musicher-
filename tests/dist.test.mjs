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
