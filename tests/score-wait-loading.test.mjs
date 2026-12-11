import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';

const html=readFileSync('index.html','utf8');
const start=html.indexOf('      function scoreWaitState(');
const end=html.indexOf('      function buildScoreWaitSteps(',start);
assert.ok(start>=0&&end>start);
const context=vm.createContext({});
vm.runInContext(html.slice(start,end),context);
const state=(waitMode,waitSteps,osmdReady,loadError=null)=>
  vm.runInContext(`scoreWaitState(${JSON.stringify({
    waitMode,waitSteps,osmdReady,loadError
  })})`,context);

test('wait mode never reports a finished exercise while the score is still loading',()=>{
  const loading=state(true,[],false);
  assert.equal(loading.active,true);
  assert.equal(loading.waitingForScore,true);
  assert.equal(loading.waitDone,false);

  // Once the score is ready with real steps, the exercise is not done yet.
  const ready=state(true,[{targetNotes:[{midi:60}]}],true);
  assert.equal(ready.waitingForScore,false);
  assert.equal(ready.waitDone,false);

  // Only a loaded score with no playable target is finished.
  assert.equal(state(true,[],true).waitDone,true);
});

test('wait mode fails closed, never "done", while the score cannot load',()=>{
  const failed=state(true,[],false,'score load failed');
  assert.equal(failed.waitingForScore,false);
  assert.equal(failed.waitDone,false);
});

test('wait mode off is off regardless of score state',()=>{
  for(const osmdReady of [true,false]){
    const off=state(false,[],osmdReady);
    assert.equal(off.active,false);
    assert.equal(off.waitDone,false);
    assert.equal(off.waitingForScore,false);
  }
});
