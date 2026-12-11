import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';

const html=readFileSync('index.html','utf8');
const start=html.indexOf('      function unlockPianoAudio() {');
const end=html.indexOf('      // INSTRUMENT SOUNDS',start);
assert.ok(start>=0&&end>start);
const source=html.slice(start,end);

function harness(state){
  const calls={resume:0};
  const ctx={
    state,
    destination:{},
    resume(){calls.resume+=1;this.state='running';return Promise.resolve()},
    createBuffer(){return {}},
    createBufferSource(){return {connect(){},start(){}}}
  };
  const context=vm.createContext({
    ui:{pianoAudioUnlocked:true},
    document:{querySelectorAll:()=>[]},
    getOrCreatePianoAudioCtx:()=>ctx
  });
  vm.runInContext(source,context);
  return {unlock:()=>vm.runInContext('unlockPianoAudio()',context),calls,ctx};
}

test('a suspended or iOS-interrupted audio context is resumed on the next user gesture',()=>{
  for(const state of ['suspended','interrupted']){
    const h=harness(state);
    h.unlock();
    assert.equal(h.calls.resume,1,state);
  }
});

test('a running audio context is not resumed again',()=>{
  const h=harness('running');
  h.unlock();
  assert.equal(h.calls.resume,0);
});
