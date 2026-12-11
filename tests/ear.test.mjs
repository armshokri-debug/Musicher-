import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';

const html=readFileSync('index.html','utf8');
const start=html.indexOf('      function midiToCanonicalNoteName(');
const end=html.indexOf('      function playCurrentEarChallenge(',start);
assert.ok(start>=0&&end>start);
let draws=[], cursor=0;
const math=Object.create(Math);
math.random=()=>{const x=draws[cursor++];assert.ok(x>=0&&x<1,'unexpected random draw');return x};
const context=vm.createContext({Math:math,state:{activeCourseId:'ear'}});
vm.runInContext(html.slice(start,end),context);
const names=['C','C#','D','D#','E','F','F#','G','G#','A','A#','B'];
function midi(note){
  const m=/^([A-G]#?)(\d+)$/.exec(note);
  assert.ok(m,note);
  return (Number(m[2])+1)*12+names.indexOf(m[1]);
}
function generate(answer,values){
  draws=values;cursor=0;
  return vm.runInContext('generateSingleEarChallenge("step-skip",'+JSON.stringify(answer)+')',context);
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
    const [first,second]=q.notes.map(midi);
    const distance=Math.abs(second-first);
    assert.ok(first>=48&&first<=72&&second>=48&&second<=72);
    assert.ok(answer==='step'?distance===1||distance===2:distance>=3&&distance<=7,
      JSON.stringify({answer,notes:q.notes,distance,draws:[a,b,c]}));
    seen.add(answer+':'+distance+':'+Math.sign(second-first));count++;
  }
  for(const sign of [-1,1]){
    for(const n of [1,2])assert.ok(seen.has('step:'+n+':'+sign));
    for(const n of [3,4,5,6,7])assert.ok(seen.has('skip:'+n+':'+sign));
  }
  assert.equal(count,2000);
});

test('the ear tool "step-leap" mode generates real step/skip challenges, not a silent fallback',()=>{
  draws=[0.1,0.2,0.3,0.4,0.5,0.6];cursor=0;
  const list=vm.runInContext('buildEarChallenges({type:"ear-choice",mode:"step-leap"},null)',context);
  assert.equal(list.length,10);
  for(const q of list){
    assert.ok(q.answer==='step'||q.answer==='skip',JSON.stringify(q));
    assert.equal(q.subMode,'step-skip',JSON.stringify(q));
    const [first,second]=q.notes.map(midi);
    const distance=Math.abs(second-first);
    assert.ok(q.answer==='step'?distance===1||distance===2:distance>=3&&distance<=7,
      JSON.stringify({answer:q.answer,notes:q.notes,distance}));
  }
});
