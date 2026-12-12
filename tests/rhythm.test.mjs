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

test('presentation timestamp is used once, without adding reported latency',()=>{
  const x=run(`(()=>{const ctx={state:"running",currentTime:10.15,baseLatency:0.05,outputLatency:0.1,getOutputTimestamp:()=>({contextTime:10,performanceTime:1000})};const c=createRhythmClock(ctx,1000);return JSON.stringify({mode:c.mode,time:readRhythmClock(c,ctx,1000)})})()`);
  assert.deepEqual(JSON.parse(x),{mode:'timestamp',time:10});
});
test('reported fallback compensates render and output delay, missing output stays uncorrected',()=>{
  const x=JSON.parse(run(`(()=>{const ctx={state:"running",currentTime:10.15,baseLatency:0.05,outputLatency:0.1};const c=createRhythmClock(ctx,1000);const time=readRhythmClock(c,ctx,1000,970);return JSON.stringify({mode:c.mode,time,partial:rhythmReportedDelay({outputLatency:0.1}),none:rhythmReportedDelay({baseLatency:0.05})})})()`));
  assert.equal(x.mode,'reported');assert.ok(Math.abs(x.time-9.97)<1e-8);
  assert.deepEqual(x.partial,{mode:'output-only',delay:0.1});assert.deepEqual(x.none,{mode:'uncompensated',delay:0});
});
test('injected 150 ms latency and dispatch delay do not turn an accurate tap into a late grade',()=>{
  const x=JSON.parse(run(`(()=>{const ctx={state:"running",currentTime:11.18,baseLatency:0.05,outputLatency:0.1};const c=createRhythmClock(ctx,1000);const time=readRhythmClock(c,ctx,1000,970);return JSON.stringify({grade:evaluateRhythmTap(parseRhythmPattern("1 1 1").events,[],time-10,1),deadline:rhythmDeadline(time)})})()`));
  assert.deepEqual(x.grade,{index:1,errorMs:0,grade:'perfect'});
  assert.ok(Math.abs(x.deadline-10.9)<1e-8);
});
test('timing discontinuity, route change, stale timestamp and late delivery fail closed',()=>{
  for(const changed of ['ctx.state="interrupted"','ctx.outputLatency=0.25','ctx.currentTime=20','ctx.currentTime=10.05;now=900','event=850']){
    assert.equal(run(`(()=>{const ctx={state:"running",currentTime:10,baseLatency:0.02,outputLatency:0.08};const c=createRhythmClock(ctx,1000);let now=1000,event=1000;${changed};return readRhythmClock(c,ctx,now,event)})()`),null,changed);
  }
  assert.equal(run(`(()=>{const ctx={state:"running",currentTime:10.1,getOutputTimestamp:()=>({contextTime:10,performanceTime:1000})};const c=createRhythmClock(ctx,1000);ctx.currentTime=10.7;return readRhythmClock(c,ctx,1600)})()`),null);
});
test('calibration ignores warmup and duplicates, rejects inconsistent samples and filters outlier',()=>{
  const x=JSON.parse(run(`(()=>{const samples={};const start=1;rhythmCalibrationTap(samples,start,1);for(let i=4;i<12;i++)rhythmCalibrationTap(samples,start,start+i*RHYTHM_CAL_STEP+(i===11?0.31:0.08));rhythmCalibrationTap(samples,start,start+4*RHYTHM_CAL_STEP+0.12);return JSON.stringify({n:Object.keys(samples).length,result:summarizeRhythmCalibration(samples),bad:summarizeRhythmCalibration({4:-180,5:180,6:-160,7:160,8:-140,9:140,10:-120,11:120}),few:summarizeRhythmCalibration({4:10})})})()`));
  assert.equal(x.n,8);assert.deepEqual(x.result,{residualMs:80,spreadMs:0,samples:7});assert.equal(x.bad,null);assert.equal(x.few,null);
});
test('personal alignment is a separate signed residual, applied to the same expiry clock',()=>{
  for(const offset of [80,-80]){
    const x=JSON.parse(run(`(()=>{const ctx={state:"running",currentTime:11.1+${offset}/1000,outputLatency:0.1};const c=createRhythmClock(ctx,1000);c.residualMs=${offset};const time=readRhythmClock(c,ctx,1000);return JSON.stringify({tap:evaluateRhythmTap(parseRhythmPattern("1 1 1").events,[],time-10,1),deadline:rhythmDeadline(time)})})()`));
    assert.deepEqual(x.tap,{index:1,errorMs:0,grade:'perfect'});assert.ok(Math.abs(x.deadline-10.9)<1e-8);
  }
});
