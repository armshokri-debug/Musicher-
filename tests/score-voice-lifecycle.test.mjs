import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';

const html=readFileSync('index.html','utf8');
const start=html.indexOf('/* MUSICHER_SCORE_VOICE_LIFECYCLE_START */');
const end=html.indexOf('/* MUSICHER_SCORE_VOICE_LIFECYCLE_END */',start);
assert.ok(start>=0&&end>start);
const section=html.slice(start,end+ '/* MUSICHER_SCORE_VOICE_LIFECYCLE_END */'.length);

function harness(currentTime=5){
  const calls=[],voices=[];
  const ctx={currentTime};
  const context=vm.createContext({
    unlockPianoAudio(){calls.push('unlock')},
    getOrCreatePianoAudioCtx:()=>ctx,
    currentInstrument:'piano',
    getNoteFrequency:()=>440,
    createInstrumentVoice(_ctx,_inst,_freq,when,volume){
      const voice={when,volume,canceled:0,releasedAt:null,
        cancel(){this.canceled++;calls.push(['cancel',when])},
        release(t){this.releasedAt=t}};
      voices.push(voice);return voice;
    }
  });
  vm.runInContext(section,context);
  return {run:code=>vm.runInContext(code,context),calls,voices,ctx};
}

test('score-owned pitched voices are tracked and cancel through the existing voice API',()=>{
  const h=harness(5);
  const voice=h.run("playScorePianoNoteSound('C4',2,10)");
  assert.equal(voice.when,10);
  assert.equal(voice.releasedAt,12);
  assert.equal(h.run('scorePianoVoiceCount()'),1);

  h.run('cancelScorePianoVoices()');
  assert.equal(voice.canceled,1);
  assert.equal(h.run('scorePianoVoiceCount()'),0);
  assert.deepEqual(h.calls,[['unlock'],['cancel',10]]);
});

test('past-due score notes are clamped and expired registry entries are pruned',()=>{
  const h=harness(7);
  const voice=h.run("playScorePianoNoteSound('D4',1,2)");
  assert.equal(voice.when,7);

  h.run("playScorePianoNoteSound('E4',1,10)");
  assert.equal(h.run('scorePianoVoiceCount()'),2);
  h.run('pruneScorePianoVoices(11)');
  assert.equal(h.run('scorePianoVoiceCount()'),1);
  h.run('pruneScorePianoVoices(13)');
  assert.equal(h.run('scorePianoVoiceCount()'),0);
});

test('resume, loop and tempo re-seeding start at the first note at or after the beat',()=>{
  const h=harness();
  assert.equal(h.run('scoreNoteIndexAtOrAfter([{startBeat:0},{startBeat:2}],1.5)'),1);
  assert.equal(h.run('scoreNoteIndexAtOrAfter([{startBeat:0},{startBeat:2}],2)'),1);
  assert.equal(h.run('scoreNoteIndexAtOrAfter([{startBeat:0}],3)'),0);
});

test('only the score scheduler owns this registry; other pitched engines are untouched',()=>{
  assert.ok(section.includes('function playScorePianoNoteSound'));
  assert.ok(!section.includes('heldPianoVoices'));
  assert.ok(!section.includes('startHeldPianoVoice'));

  const between=(name,next)=>{
    const a=html.indexOf(`      function ${name}(`);
    const b=html.indexOf(`      function ${next}(`,a+1);
    assert.ok(a>=0&&b>a,name);
    return html.slice(a,b);
  };
  const scheduler=between('runScoreLookaheadScheduler','toggleScorePlayback');
  assert.match(scheduler,/playScorePianoNoteSound\(n\.pitch/);
  assert.ok(!/playPianoNoteSound\(n\.pitch/.test(scheduler));
  assert.match(between('stopScorePlayer','updateScoreControlsDOM'),/cancelScorePianoVoices\(\)/);
  assert.match(between('toggleScorePlayback','stopScorePlaybackAction'),/cancelScorePianoVoices\(\)/);
  assert.match(between('setScoreBpm','changeScoreBpm'),/cancelScorePianoVoices\(\)/);
  assert.match(scheduler,/cancelScorePianoVoices\(\)/);
  assert.match(between('stopPianoWatchDemo','getActivePracticeContextLesson'),/stopMultiPracticeTimers\(\)/);
  assert.match(html,/document\.addEventListener\("visibilitychange"[\s\S]*stopPianoWatchDemo\(\)/);
});
