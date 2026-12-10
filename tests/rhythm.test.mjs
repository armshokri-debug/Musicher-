import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
const html=readFileSync('index.html','utf8');
const extract=name=>html.split('/* MUSICHER_'+name+'_START */')[1].split('/* MUSICHER_'+name+'_END */')[0];
const parse=html.slice(html.indexOf('      function parseRhythmPattern('),html.indexOf('      function getRhythmMeterConfig('));
const c=vm.createContext({});
vm.runInContext(extract('RHYTHM_EVALUATION')+extract('PERCUSSION_LIFECYCLE')+parse,c);
const run=code=>vm.runInContext(code,c);
const tap=(pattern,elapsed,results=[],beat=1)=>JSON.parse(JSON.stringify(run('evaluateRhythmTap(parseRhythmPattern('+JSON.stringify(pattern)+').events,'+JSON.stringify(results)+','+elapsed+','+beat+')')));
test('precise grading thresholds and sign',()=>{
  for(const [offset,grade] of [[0,'perfect'],[60,'perfect'],[61,'good'],[-120,'good'],[121,'late'],[-200,'early']]){
    assert.deepEqual(tap('1 1 1',1+offset/1000),{index:1,errorMs:offset,grade});
  }
  assert.equal(tap('1 1 1',1.201),null);
});
test('duplicate and distant taps cannot consume future notes',()=>{
  assert.equal(tap('1 1 1',0.04,[{grade:'perfect'}]),null);
  assert.equal(tap('1 1 1',0.5,[{grade:'perfect'}]),null);
  assert.equal(tap('1 1 1',1.01,[{grade:'perfect'}]).index,1);
});
test('rest timing, repeated rest taps and next-note boundary',()=>{
  assert.deepEqual(tap('1 r1 1',1.4),{index:1,grade:'rest-mistake',errorMs:0});
  assert.equal(tap('1 r1 1',1.5,[null,{grade:'rest-mistake'}]),null);
  assert.deepEqual(tap('1 r1 1',1.95),{index:2,errorMs:-50,grade:'perfect'});
  assert.equal(tap('1 r1 1',1.75).grade,'rest-mistake');
});
test('fractional beats, shortest unresolved cursor and invalid inputs',()=>{
  assert.equal(tap('0.5 0.5 1',0.26,[],0.5).index,1);
  assert.equal(run('evaluateRhythmTap([],[],NaN,1)'),null);
  assert.equal(run('evaluateRhythmTap([],[],0,0)'),null);
  assert.equal(run('(()=>{const mp={rhythmResults:[null,{grade:"good"},null]};updateRhythmCursor(mp);return mp.rhythmStepIdx})()'),0);
});
test('stale scheduled sounds are dropped and unbounded metronome catches up without a backlog',()=>{
  assert.equal(run('livePercussionTime(10,9)'),null);
  assert.equal(run('livePercussionTime(10,9.98)'),10);
  assert.equal(run('livePercussionTime(10,10.1)'),10.1);
  assert.equal(run('livePercussionTime(10,null)'),10);
  assert.equal(run('nextLiveClickIndex(0,0.5,1,10000)'),20000);
  assert.equal(run('nextLiveClickIndex(0,0.5,7,2)'),7);
});
test('cancel scheduled percussion, clean ended nodes and allow a short active release',()=>{
  const result=run(`(()=>{
    const calls=[],ctx={currentTime:2};
    function voice(start){const osc={stop:t=>calls.push(['stop',t]),disconnect:()=>calls.push(['osc-off'])};
      const gain={disconnect:()=>calls.push(['gain-off']),gain:{cancelAndHoldAtTime:t=>calls.push(['hold',t]),linearRampToValueAtTime:(v,t)=>calls.push(['ramp',v,t])}};
      trackPercussionVoice(ctx,osc,gain,start);return osc;}
    const ended=voice(0);ended.onended();voice(3);voice(1);cancelPercussionVoices();
    return JSON.stringify({calls,count:percussionVoices.size});
  })()`);
  const x=JSON.parse(result);assert.equal(x.count,0);
  assert.ok(x.calls.some(a=>a[0]==='stop'&&a[1]===2));
  assert.ok(x.calls.some(a=>a[0]==='ramp'&&a[1]===0&&a[2]===2.005));
  assert.ok(x.calls.some(a=>a[0]==='osc-off'));
});
test('all existing rhythm curriculum patterns have positive finite durations',()=>{
  for(let i=1;i<=12;i++){
    const l=JSON.parse(readFileSync('content/courses/rhythm/lesson-'+String(i).padStart(2,'0')+'.json','utf8'));
    const pattern=JSON.stringify(l.practice.pattern);
    assert.ok(run('parseRhythmPattern('+pattern+').events.every(e=>Number.isFinite(e.beats)&&e.beats>0)'));
    assert.ok(run('parseRhythmPattern('+pattern+').totalBeats>0'));
  }
});
