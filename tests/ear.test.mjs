import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';

const html=readFileSync('index.html','utf8');
const start=html.indexOf('      function midiToCanonicalNoteName(');
const end=html.indexOf('      function playCurrentEarChallenge(',start);
assert.ok(start>=0&&end>start);

// Deterministic pseudo-random stream (mulberry32). A challenge generator may
// consume as many draws as it needs, so the harness provides a reproducible
// stream instead of a finite list that runs out; explicit fixtures still win.
function mulberry32(seed){
  let a=seed>>>0;
  return ()=>{
    a=(a+0x6d2b79f5)>>>0;
    let t=a;
    t=Math.imul(t^(t>>>15),t|1);
    t^=t+Math.imul(t^(t>>>7),t|61);
    return ((t^(t>>>14))>>>0)/4294967296;
  };
}
let draws=null,cursor=0,stream=null,drawCount=0;
function useDraws(values){draws=values;cursor=0;stream=null;drawCount=0}
function useSeed(seed){draws=null;cursor=0;stream=mulberry32(seed);drawCount=0}
const math=Object.create(Math);
math.random=()=>{
  const x=draws?draws[cursor++]:stream();
  drawCount+=1;
  assert.ok(typeof x==='number'&&x>=0&&x<1,'unexpected random draw');
  assert.ok(draws?cursor<=draws.length:drawCount<=100000,'random stream ran away');
  return x;
};
const context=vm.createContext({Math:math,state:{activeCourseId:'ear'}});
vm.runInContext(html.slice(start,end),context);
const names=['C','C#','D','D#','E','F','F#','G','G#','A','A#','B'];
function midi(note){
  const m=/^([A-G]#?)(\d+)$/.exec(note);
  assert.ok(m,note);
  return (Number(m[2])+1)*12+names.indexOf(m[1]);
}
function generate(answer,values){
  useDraws(values);
  return vm.runInContext('generateSingleEarChallenge("step-skip",'+JSON.stringify(answer)+')',context);
}
function stepSkipChallenges(){
  return vm.runInContext('buildEarChallenges({type:"ear-choice",mode:"step-leap"},null)',context);
}
function assertStepSkip(q){
  assert.ok(q.answer==='step'||q.answer==='skip',JSON.stringify(q));
  assert.equal(q.subMode,'step-skip',JSON.stringify(q));
  const [first,second]=q.notes.map(midi);
  const distance=Math.abs(second-first);
  assert.ok(first>=48&&first<=72&&second>=48&&second<=72,JSON.stringify(q.notes));
  assert.ok(q.answer==='step'?distance===1||distance===2:distance>=3&&distance<=7,
    JSON.stringify({answer:q.answer,notes:q.notes,distance}));
  return distance;
}

test('ear lesson 3 and mixed review: step/skip labels match actual pitches at every random boundary',()=>{
  const lesson=JSON.parse(readFileSync('content/courses/ear/lesson-03.json','utf8'));
  const review=JSON.parse(readFileSync('content/courses/ear/lesson-10.json','utf8'));
  assert.equal(lesson.practice.mode,'step-skip');
  assert.ok(review.practice.subModes.includes('step-skip'));
  const values=[0,0.1,0.2,0.4,0.499999,0.5,0.649999,0.65,0.8,0.999999];
  let count=0;
  const seen=new Set();
  for(const answer of ['step','skip'])for(const a of values)for(const b of values)for(const c of values){
    const q=generate(answer,[a,b,c]);
    assert.equal(q.answer,answer);
    const distance=assertStepSkip(q);
    seen.add(answer+':'+distance+':'+Math.sign(midi(q.notes[1])-midi(q.notes[0])));count++;
  }
  for(const sign of [-1,1]){
    for(const n of [1,2])assert.ok(seen.has('step:'+n+':'+sign));
    for(const n of [3,4,5,6,7])assert.ok(seen.has('skip:'+n+':'+sign));
  }
  assert.equal(count,2000);
});

test('the ear tool "step-leap" mode generates real step/skip challenges, not a silent fallback',()=>{
  useSeed(0x5eed);
  const list=stepSkipChallenges();
  assert.equal(list.length,10);
  for(const q of list)assertStepSkip(q);

  // The same seed reproduces the same challenges; a different seed does not.
  useSeed(0x5eed);
  assert.deepEqual(stepSkipChallenges(),list);
  useSeed(0x5eed+1);
  assert.notDeepEqual(stepSkipChallenges(),list);
});
