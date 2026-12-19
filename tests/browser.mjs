import assert from 'node:assert/strict';
import {spawn,spawnSync} from 'node:child_process';
import {createServer} from 'node:http';
import {mkdtemp,readFile,rm,stat,writeFile} from 'node:fs/promises';
import {join,resolve,extname,sep} from 'node:path';
import {tmpdir} from 'node:os';
import {startTestIssuer} from './platform/issuer.js';
import {startPlatformService} from './platform/service.js';

const delay=ms=>new Promise(r=>setTimeout(r,ms));
const servedLog=[];
async function until(fn,label,ms=20000){
  const end=Date.now()+ms;
  let lastErr=null;
  do{try{const x=await fn();if(x)return x}catch(err){lastErr=err}await delay(100)}while(Date.now()<end);
  if(errors.length)console.log('BROWSER ERRORS:',errors.join('\n---\n'));
  console.log('SERVED REQUESTS:',servedLog.slice(-60).join(' | '));
  if(lastErr)console.log('LAST POLL ERROR:',lastErr&&lastErr.stack?lastErr.stack:String(lastErr));
  throw Error('Timeout: '+label);
}
const dir=resolve('dist');
const prefix='/Musicher-/';
const mime={'.html':'text/html; charset=utf-8','.js':'text/javascript','.json':'application/json','.css':'text/css','.woff2':'font/woff2','.jpeg':'image/jpeg','.png':'image/png','.ttf':'font/ttf','.musicxml':'application/xml'};
let swBody=null;const failPaths=new Set();let tamperAssets=false;
const server=createServer(async(req,res)=>{
  try{
    const path=new URL(req.url,'http://localhost').pathname;
    servedLog.push(path+(tamperAssets&&path===prefix+'icon.svg'?'(TAMPERED)':'')+(failPaths.has(path)?'(BLOCKED)':''));
    if(servedLog.length>500)servedLog.splice(0,servedLog.length-500);
    if(!path.startsWith(prefix)){
      // A real same-origin document: an opaque error page would not expose
      // the Cache Storage API needed to observe release activation.
      res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store'});
      res.end('<!doctype html><title>outside</title>');
      return;
    }
    if(failPaths.has(path)){res.writeHead(404).end();return}
    if(tamperAssets&&(path===prefix+'icon.svg'||path===prefix+'content/lessons/lesson-01.json')){
      // Deliberately wrong bytes with HTTP 200: release-scoped caches must
      // never be overwritten by them.
      res.writeHead(200,{'Content-Type':'application/json','Cache-Control':'no-store'});
      res.end('{"tampered":true}');
      return;
    }
    if(swBody!==null&&path===prefix+'sw.js'){
      res.writeHead(200,{'Content-Type':'text/javascript; charset=utf-8','Cache-Control':'no-store'});
      res.end(swBody);return;
    }
    const file=resolve(dir,decodeURIComponent(path.slice(prefix.length))||'index.html');
    if(!file.startsWith(dir+sep)||!(await stat(file)).isFile()){res.writeHead(404).end();return}
    res.writeHead(200,{'Content-Type':mime[extname(file)]||'application/octet-stream','Cache-Control':'no-store'});
    res.end(await readFile(file));
  }catch{res.writeHead(404).end()}
});
await new Promise(r=>server.listen(0,'127.0.0.1',r));
const url='http://127.0.0.1:'+server.address().port+prefix;
let testIssuer=null,platformService=null;
const issuerLog=[];
const profile=await mkdtemp(join(tmpdir(),'musicher-browser-'));
let chrome,ws;const pending=new Map();let sequence=0;const errors=[];let contextId=null;
try{
  assert.ok(process.env.MUSICHER_CHROME,'Chrome executable required');
  chrome=spawn(process.env.MUSICHER_CHROME,['--headless=new','--no-sandbox','--disable-dev-shm-usage','--disable-background-networking','--no-first-run','--remote-debugging-port=0','--user-data-dir='+profile,'about:blank'],{stdio:'ignore'});
  const port=await until(async()=>Number((await readFile(join(profile,'DevToolsActivePort'),'utf8')).split('\n')[0]),'Chrome debug port');
  const target=await until(async()=>(await (await fetch('http://127.0.0.1:'+port+'/json/list')).json()).find(x=>x.type==='page'),'Chrome tab');
  ws=new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r,j)=>{ws.addEventListener('open',r,{once:true});ws.addEventListener('error',j,{once:true})});
  ws.addEventListener('message',event=>{
    const msg=JSON.parse(event.data);
    if(msg.id){const p=pending.get(msg.id);if(p){pending.delete(msg.id);clearTimeout(p.timer);msg.error?p.reject(Error(msg.error.message)):p.resolve(msg.result)}}
    else if(msg.method==='Runtime.exceptionThrown')errors.push(msg.params.exceptionDetails.exception?.description||msg.params.exceptionDetails.text);
    else if(msg.method==='Runtime.executionContextCreated'&&msg.params.context&&msg.params.context.auxData&&msg.params.context.auxData.isDefault)contextId=msg.params.context.id;
  });
  function send(method,params={}){
    return new Promise((resolve,reject)=>{
      const id=++sequence;
      const timer=setTimeout(()=>{pending.delete(id);reject(Error('CDP timeout '+method))},20000);
      pending.set(id,{resolve,reject,timer});ws.send(JSON.stringify({id,method,params}));
    });
  }
  async function evaluate(expression){
    // Always evaluate in the newest default context: after cross-origin
    // navigations the previous default context keeps answering stale
    // globals, which silently falsifies every poll.
    const result=await send('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true,userGesture:true,...(contextId?{contextId}:{})});
    if(result.exceptionDetails)throw Error(result.exceptionDetails.exception?.description||result.exceptionDetails.text);
    return result.result.value;
  }
  await send('Runtime.enable');await send('Page.enable');
  await send('Page.navigate',{url});
  await until(()=>evaluate('typeof COURSES!=="undefined"&&ui.screen==="welcome"&&COURSE_LESSONS.piano.length===37&&COURSE_LESSONS.rhythm.length===12&&COURSE_LESSONS.ear.length===10'),'bilingual boot');
  assert.equal(await evaluate('document.documentElement.dir'),'rtl');
  await evaluate('document.querySelector("[data-action=toggle-lang]").click()');
  assert.equal(await evaluate('document.documentElement.dir'),'ltr');
  // A local profile must not imply authentication or ask for credentials.
  assert.equal(await evaluate('document.querySelector("[data-action=go-signin]").textContent.trim()'),'Local profile');
  await evaluate('document.querySelector("[data-action=go-signin]").click()');
  assert.equal(await evaluate('ui.screen==="signin"&&Boolean(document.querySelector("#local-profile-name"))&&!document.querySelector("#signin-form input[type=password],#signin-form input[type=email]")'),true);
  assert.equal(await evaluate('document.querySelector(".serif-heading").textContent.trim()'),'Local profile');
  await evaluate('state.userEmail="legacy@example.invalid";document.querySelector("#local-profile-name").value="Synthetic learner";document.querySelector("#signin-form").requestSubmit()');
  assert.equal(await evaluate('state.userName==="Synthetic learner"&&state.userEmail==="legacy@example.invalid"'),true);
  // Synthetic local-only learner. Exercise the actual save/load and course UI.
  await evaluate('state.onboardingComplete=true;ui.screen="home";saveState();render();');
  await evaluate('recordLessonCompletion(1);render();');
  assert.equal(await evaluate('state.completedLessons.includes(1)'),true);
  await evaluate('document.querySelector("[data-action=nav-tab][data-tab=path]").click()');
  assert.equal(await evaluate('ui.screen'),'path');
  await evaluate('document.querySelector("[data-action=select-course][data-course-id=rhythm]").click()');
  assert.equal(await evaluate('state.activeCourseId'),'rhythm');
  assert.equal(await evaluate('state.completedLessons.includes(1)'),false);
  await evaluate('markLessonPracticeCompleted({id:1});recordLessonCompletion(2);render();');
  await evaluate('document.querySelector("[data-action=select-course][data-course-id=piano]").click()');
  assert.equal(await evaluate('isLessonPracticeCompleted({id:1})'),false);
  assert.equal(await evaluate('state.completedLessons.includes(1)'),true);
  await send('Page.reload');
  try{
    await until(()=>evaluate('typeof ui!=="undefined"&&ui.screen==="home"&&COURSE_LESSONS.ear.length===10'),'reload');
  }catch(err){
    try{
      console.log('RELOAD STATE:',await evaluate('JSON.stringify({screen:ui.screen,earCount:COURSE_LESSONS.ear.length,pianoCount:COURSE_LESSONS.piano.length,controlled:Boolean(navigator.serviceWorker.controller)})'));
      const probe=(rel)=>evaluate(`Promise.race([fetch(${JSON.stringify(rel)},{cache:"no-store"}).then((r)=>"http"+r.status),new Promise((resolve)=>setTimeout(()=>resolve("TIMEOUT"),3000))])`);
      console.log('FETCH PROBES:',JSON.stringify({
        locale:await probe('locales/en.json'),
        lesson:await probe('content/lessons/lesson-01.json'),
        earLesson:await probe('content/courses/ear/lesson-01.json')
      }));
    }catch(ignored){}
    throw err;
  }
  assert.equal(await evaluate('state.courseProgress.rhythm.completedLessons.includes(2)&&state.courseProgress.piano.completedLessons.includes(1)'),true);
  console.log('PASS: 59 lessons, RTL/LTR, course switch, persisted course isolation');
  // Reserve the same missed day twice and complete after that rest day.
  await evaluate(`(()=>{const d=parseDateKey(getLocalDateKey());d.setDate(d.getDate()-2);state.lastCompletedDate=getLocalDateKey(d);state.streakCount=5;state.freeDayUsedWeekKey=null;const h=loadHabitState();h.freeDaysUsed={};saveHabitState(h);evaluateStreakOnLoad();evaluateStreakOnLoad()})()`);
  assert.equal(await evaluate('state.streakCount'),5);
  await evaluate('recordLessonCompletion(2)');
  assert.equal(await evaluate('state.streakCount'),6);
  console.log('PASS: free-day reservation is idempotent and completion retains streak');
  // Actual adaptive review navigation: exposure must not count as retrieval.
  await evaluate(`(()=>{const h=loadHabitState();h.reviews["piano:1"]={lastReviewed:"2026-01-01",intervalIdx:0};saveHabitState(h);ui.screen="home";render()})()`);
  assert.equal(await evaluate('Array.from(document.querySelectorAll("[data-action=open-review-lesson]")).some(b=>b.dataset.lessonId==="1")'),true);
  const reviewBefore=await evaluate('JSON.stringify(loadHabitState().reviews["piano:1"])');
  await evaluate('Array.from(document.querySelectorAll("[data-action=open-review-lesson]")).find(b=>b.dataset.lessonId==="1").click()');
  assert.equal(await evaluate('ui.screen==="review"&&Boolean(document.querySelector("[data-action=answer-adaptive-review]"))'),true);
  assert.equal(await evaluate('JSON.stringify(loadHabitState().reviews["piano:1"])'),reviewBefore);
  await evaluate('document.querySelector("[data-action=close-adaptive-review]").click()');
  assert.equal(await evaluate('JSON.stringify(loadHabitState().reviews["piano:1"])'),reviewBefore);
  await evaluate('Array.from(document.querySelectorAll("[data-action=open-review-lesson]")).find(b=>b.dataset.lessonId==="1").click()');
  await evaluate('Array.from(document.querySelectorAll("[data-action=answer-adaptive-review]")).find(b=>Number(b.dataset.option)===(currentAdaptiveReviewQuestion().question.correctIndex+1)%currentAdaptiveReviewQuestion().question.options.en.length).click()');
  assert.equal(await evaluate('ui.reviewSession.answered&&ui.reviewSession.correct===false&&ui.reviewSession.saved===true&&ui.reviewSession.interval===1'),true);
  const afterReview=await evaluate('JSON.stringify(loadHabitState().reviews["piano:1"])');
  await evaluate('answerAdaptiveReview(currentAdaptiveReviewQuestion().question.correctIndex)');
  assert.equal(await evaluate('JSON.stringify(loadHabitState().reviews["piano:1"])'),afterReview);
  await evaluate('document.querySelector("[data-action=close-adaptive-review]").click()');
  console.log('PASS: review opening/abandonment does not write; first answer determines next interval');
  // Real Web Audio nodes in Chrome, no hardware-latency claim.
  await evaluate('setActiveCourse("rhythm");ui.screen="lesson";ui.activeLessonId=1;ui.multiPractice.lessonKey=null;render();unlockPianoAudio()');
  await until(()=>evaluate('getOrCreatePianoAudioCtx()?.state==="running"'),'audio context');
  // Real context + rendered calibration controls; synthetic timing samples are
  // not evidence of physical device latency or a learner's actual accuracy.
  assert.equal(await evaluate('Boolean(document.querySelector("[data-action=mp-rhythm-calibrate]"))'),true);
  await evaluate('document.querySelector("[data-action=mp-rhythm-calibrate]").click()');
  await until(()=>evaluate('Boolean(ui.multiPractice.rhythmCalibrationRun)'),"calibration started");
  assert.equal(await evaluate('percussionVoices.size>0&&ui.multiPractice.rhythmManualAlignment===null'),true);
  await evaluate('document.querySelector("[data-action=mp-rhythm-calibration-cancel]").click()');
  assert.equal(await evaluate('ui.multiPractice.rhythmCalibrationRun===null&&percussionVoices.size===0'),true);
  await evaluate('document.querySelector("[data-action=mp-rhythm-start]").click()');
  await until(()=>evaluate('Boolean(ui.multiPractice.rhythmClock)&&ui.multiPractice.rhythmPhase==="countin"'),"assessment presentation clock");
  assert.equal(await evaluate('["timestamp","reported","output-only","uncompensated"].includes(ui.multiPractice.rhythmClock.mode)'),true);
  await evaluate('Object.defineProperty(document,"hidden",{configurable:true,get:()=>true});document.dispatchEvent(new Event("visibilitychange"))');
  assert.equal(await evaluate('ui.multiPractice.rhythmPhase==="idle"&&ui.multiPractice.rhythmClock===null&&ui.multiPractice.rhythmSchedulerTimer===null'),true);
  await evaluate('Object.defineProperty(document,"hidden",{configurable:true,get:()=>false});document.dispatchEvent(new Event("visibilitychange"))');
  console.log('PASS: actual rhythm calibration start/cancel and presentation clock interruption');
  // Complete calibration with deterministic synthetic samples in a real
  // running context, then verify explicit opt-in and local persistence.
  await evaluate('document.querySelector("[data-action=mp-rhythm-calibrate]").click()');
  await until(()=>evaluate('Boolean(ui.multiPractice.rhythmCalibrationRun)'),"second calibration");
  await evaluate('(()=>{const run=ui.multiPractice.rhythmCalibrationRun;for(let i=RHYTHM_CAL_WARMUP;i<RHYTHM_CAL_CLICKS;i++)rhythmCalibrationTap(run.samples,run.start,run.start+i*RHYTHM_CAL_STEP+0.075);run.input="keyboard"})()');
  await until(()=>evaluate('Boolean(ui.multiPractice.rhythmAlignmentCandidate)'),"completed calibration",18000);
  assert.equal(await evaluate('state.rhythmCalibration.residualMs===75&&state.rhythmCalibration.samples===8&&ui.multiPractice.rhythmManualAlignment===null'),true);
  assert.equal(await evaluate('JSON.parse(localStorage.getItem(STORAGE_KEY)).rhythmCalibration.residualMs'),75);
  await evaluate('document.querySelector("[data-action=mp-rhythm-alignment]").click()');
  assert.equal(await evaluate('ui.multiPractice.rhythmManualAlignment.residualMs'),75);
  await evaluate('invalidateRhythmTiming()');
  assert.equal(await evaluate('ui.multiPractice.rhythmManualAlignment===null&&ui.multiPractice.rhythmAlignmentCandidate===null'),true);
  console.log('PASS: completed calibration with synthetic samples, explicit opt-in, persisted summary and invalidation');
  await evaluate('startRhythmDemo()');
  await until(()=>evaluate('percussionVoices.size>0'),'scheduled rhythm audio');
  await evaluate('stopMultiPracticeTimers()');
  assert.equal(await evaluate('percussionVoices.size===0&&ui.multiPractice.rhythmSchedulerTimer===null&&!ui.multiPractice.playingDemo'),true);
  assert.equal(await evaluate('(()=>{const ctx=getOrCreatePianoAudioCtx();playMetronomeClickSound(true,ctx.currentTime-1);return percussionVoices.size})()'),0);
  await evaluate('(()=>{const lesson=getActivePracticeContextLesson();const mp=ui.multiPractice;mp.rhythmResults=parseRhythmPattern(lesson.practice.pattern).events.map(e=>({grade:e.kind==="rest"?"rest-ok":"perfect",errorMs:0}));finalizeRhythmExercise(lesson)})()');
  assert.equal(await evaluate('state.rhythmBestByLesson["rhythm-1"]'),100);
  await evaluate('setActiveCourse("piano");ui.screen="home";render()');
  await send('Page.reload');
  await until(()=>evaluate('typeof ui!=="undefined"&&ui.screen==="home"&&COURSE_LESSONS.ear.length===10'),'score reload');
  assert.equal(await evaluate('state.rhythmBestByLesson["rhythm-1"]'),100);
  assert.equal(await evaluate('state.rhythmCalibration.residualMs===75&&ui.multiPractice.rhythmManualAlignment===null'),true);
  console.log('PASS: real audio context, rhythm cancellation, stale sound rejection and persisted rhythm best score and alignment summary');
  // Actual ear practice UI and Web Audio clock, not mocked scoring.
  await evaluate('setActiveCourse("ear");ui.screen="lesson";ui.activeLessonId=1;ui.lessonStepIndex=0;ui.multiPractice.lessonKey=null;render()');
  const allLocked='[...document.querySelectorAll("[data-action=mp-ear-answer]")].every(b=>b.disabled)&&document.querySelectorAll("[data-action=mp-ear-answer]").length>0';
  const clickAnswer='document.querySelector("[data-action=mp-ear-answer][data-choice="+ui.multiPractice.earChallenges[ui.multiPractice.earRoundIdx].answer+"]").click()';
  assert.equal(await evaluate(allLocked),true);
  // Dispatch a synthetic event even on a disabled button: handler must also refuse.
  await evaluate('document.querySelector("[data-action=mp-ear-answer]").dispatchEvent(new MouseEvent("click",{bubbles:true}))');
  assert.equal(await evaluate('ui.multiPractice.earScore===0&&!ui.multiPractice.earAnswered'),true);
  await evaluate('document.querySelector("[data-action=mp-ear-play]").click()');
  assert.equal(await evaluate(allLocked),true);
  await until(()=>evaluate('Boolean(ui.multiPractice.earPlayback?.voices.length)'),"ear voices scheduled");
  // Cancel midway; stale timers must not unlock the question.
  await evaluate('stopMultiPracticeTimers();refreshLessonPianoMount(false)');
  await delay(3000);
  assert.equal(await evaluate(allLocked),true);
  assert.equal(await evaluate('!ui.multiPractice.earReady&&!ui.multiPractice.earPlayback'),true);
  await evaluate('document.querySelector("[data-action=mp-ear-play]").click()');
  await until(()=>evaluate('ui.multiPractice.earReady&&!ui.multiPractice.earPlayback'),"complete ear audio");
  assert.equal(await evaluate(allLocked),false);
  await evaluate(clickAnswer);
  assert.equal(await evaluate('ui.multiPractice.earAnswered&&ui.multiPractice.earScore===1'),true);
  await evaluate('document.querySelector("[data-action=mp-ear-next]").click()');
  assert.equal(await evaluate('ui.multiPractice.earRoundIdx===1&&!ui.multiPractice.earReady'),true);
  assert.equal(await evaluate(allLocked),true);
  await evaluate('stopMultiPracticeTimers();ui.activeLessonId=9;ui.multiPractice.lessonKey=null;render()');
  assert.equal(await evaluate(allLocked),true);
  await evaluate('document.querySelector("[data-action=mp-ear-play]").click()');
  await until(()=>evaluate('ui.multiPractice.earReady'),"quarter-tone round completes");
  await evaluate(clickAnswer);
  assert.equal(await evaluate('ui.multiPractice.earScore===1'),true);
  await evaluate('stopMultiPracticeTimers();setActiveCourse("piano");ui.screen="home";render()');
  console.log('PASS: ear answers locked until audio-clock completion, canceled rounds stay locked, next round reset and koron playback');
  // Test suggestion UI from synthetic completed-assessment evidence (not a learner outcome).
  await evaluate('(()=>{setActiveCourse("ear");ui.screen="lesson";ui.activeLessonId=1;recordLearningAssessment(getCourseLessons("ear")[0],"ear-choice",40);setActiveCourse("piano");ui.screen="home";render()})()');
  assert.equal(await evaluate('Array.from(document.querySelectorAll("[data-action=open-adaptive-practice]")).some(b=>b.dataset.courseId==="ear"&&b.dataset.lessonId==="1")'),true);
  await evaluate('document.querySelector("[data-action=open-adaptive-practice]").click()');
  assert.equal(await evaluate('state.activeCourseId==="ear"&&ui.activeLessonId===1&&ui.screen==="lesson"'),true);
  await evaluate('setActiveCourse("piano");ui.screen="home";render()');
  console.log('PASS: evidence-based cross-course practice suggestion opens exact lesson');
  // Real-instrument capabilities: the MIDI affordance appears only where the
  // API exists, and microphone capture failure degrades to the manual flow.
  await evaluate('setActiveCourse("piano");ui.screen="lesson";ui.activeLessonId=4;ui.lessonStepIndex=0;ui.pianoPractice.lessonId=null;render()');
  const midiCap=await evaluate('typeof navigator.requestMIDIAccess==="function"');
  assert.equal(await evaluate(`Boolean(document.querySelector("[data-action=midi-toggle]"))===${midiCap}`),true);
  await evaluate('setActiveCourse("ear");ui.screen="lesson";ui.activeLessonId=8;ui.lessonStepIndex=0;ui.multiPractice.lessonKey=null;render()');
  const micCap=await evaluate('Boolean(navigator.mediaDevices&&typeof navigator.mediaDevices.getUserMedia==="function")');
  assert.equal(await evaluate(`Boolean(document.querySelector("[data-action=mp-sing-mic-toggle]"))===${micCap}`),true);
  if(micCap){
    await evaluate('document.querySelector("[data-action=mp-sing-mic-toggle]").click()');
    await until(()=>evaluate('ui.multiPractice.singMicError===true||Boolean(ui.multiPractice.singMic)'),'microphone capture resolution',8000);
    // Either the capture started (fully provisioned runner) or the documented
    // fallback message shows and the manual confirm flow stays available.
    assert.equal(await evaluate('ui.multiPractice.singMicError===true?Boolean(document.querySelector("[data-action=mp-sing-confirm]")):Boolean(ui.multiPractice.singMic&&ui.multiPractice.singMic.analyser)'),true);
  }
  await evaluate('stopMultiPracticeTimers()');
  assert.equal(await evaluate('ui.multiPractice.singMic===null'),true);
  console.log('PASS: MIDI affordance is capability-aware and microphone failure falls back safely');
  // Skill path: deterministic recommendation, mastery off by default.
  await evaluate('setActiveCourse("piano");ui.screen="path";render()');
  assert.equal(await evaluate('Boolean(document.querySelector("[data-action=toggle-mastery-mode]"))'),true);
  assert.equal(await evaluate('Boolean(state.masteryMode)'),false);
  const rec=JSON.parse(await evaluate('JSON.stringify(chooseNextSkill(getSkillGraph(),state.courseProgress||{},"piano"))'));
  await evaluate(`document.querySelector('[data-action=open-course-lesson][data-course-id="piano"][data-lesson-id="${rec.lessonId}"]').click()`);
  assert.equal(await evaluate(`ui.screen==="lesson"&&ui.activeLessonId===${rec.lessonId}`),true);
  await evaluate('setActiveCourse("piano");ui.screen="path";render()');
  await evaluate('document.querySelector("[data-action=toggle-mastery-mode]").click()');
  assert.equal(await evaluate('Boolean(state.masteryMode)'),true);
  const blocked=await evaluate('(()=>{for(const l of LESSONS){if(isPathLessonMasteryLocked(l.id))return l.id}return 0})()');
  if(blocked){
    await evaluate(`document.querySelector("[data-action=path-lesson-tap][data-lesson-id=\\"${blocked}\\"]").click()`);
    assert.equal(await evaluate('ui.screen==="path"&&Boolean(document.querySelector(".toast-banner"))'),true);
  }
  await evaluate('document.querySelector("[data-action=toggle-mastery-mode]").click()');
  assert.equal(await evaluate('Boolean(state.masteryMode)'),false);
  console.log('PASS: skill path recommendation, optional mastery gating and course-scoped graph');
  // Draft placement flow reusing authored questions; results open exact lessons.
  await evaluate('setActiveCourse("piano");ui.screen="path";render()');
  await evaluate('document.querySelector("[data-action=open-placement]").click()');
  assert.equal(await evaluate('ui.screen==="placement"&&Boolean(document.querySelector("[data-action=answer-placement]"))'),true);
  await evaluate(`(async()=>{for(let i=0;i<60&&!ui.placement.finished;i++){const btns=[...document.querySelectorAll("[data-action=answer-placement]")];if(btns.length)btns[0].click();else document.querySelector("[data-action=skip-placement]")?.click();await new Promise(r=>setTimeout(r,25))}})()`);
  await until(()=>evaluate('Boolean(ui.placement&&ui.placement.finished)'),'placement finished');
  assert.equal(await evaluate('ui.placement.plan.tracks.length>=3'),true);
  await until(()=>evaluate('Boolean(document.querySelector("[data-action=open-course-lesson]"))'),'placement results rendered');
  await evaluate('document.querySelector("[data-action=close-placement]").click()');
  assert.equal(await evaluate('ui.screen==="path"&&ui.placement===null'),true);
  console.log('PASS: draft placement probes, results and explicit reset');
  // Hidden page must stop score playback (same policy as rhythm/ear) and stay resumable.
  await evaluate('setActiveCourse("piano");ui.screen="lesson";ui.activeLessonId=37;ui.lessonStepIndex=0;ui.scorePlayer.lessonKey=null;render()');
  await until(()=>evaluate('ui.scorePlayer.osmdReady'),'score mounted');
  await evaluate('toggleScorePlayback()');
  assert.equal(await evaluate('ui.scorePlayer.isPlaying'),true);
  await until(()=>evaluate('ui.scorePlayer.currentBeat>0.05'),'score playback started');
  await evaluate('Object.defineProperty(document,"hidden",{configurable:true,get:()=>true});document.dispatchEvent(new Event("visibilitychange"))');
  assert.equal(await evaluate('ui.scorePlayer.isPlaying'),false);
  assert.equal(await evaluate('ui.scorePlayer.isPaused'),true);
  const beatAtHide=await evaluate('ui.scorePlayer.currentBeat');
  assert.ok(beatAtHide>0.05);
  await evaluate('Object.defineProperty(document,"hidden",{configurable:true,get:()=>false});document.dispatchEvent(new Event("visibilitychange"))');
  await evaluate('toggleScorePlayback()');
  assert.equal(await evaluate('ui.scorePlayer.isPlaying'),true);
  assert.ok(await evaluate('ui.scorePlayer.currentBeat')>0.04,'resume keeps the hidden-time beat');
  await evaluate('stopScorePlayer(false);ui.screen="home";render()');
  console.log('PASS: hidden page stops score playback and play resumes from the same beat');
  await evaluate('ui.screen="profile";render();');
  assert.equal(await evaluate('Boolean(document.querySelector("[data-action=export-local-progress]"))'),true);
  const backup=await evaluate('createLocalProgressBackup()');
  assert.equal(backup.schemaVersion,2);
  assert.ok(JSON.parse(backup.stored.musicher_app_state_v3).courseProgress.piano.completedLessons.includes(2));
  // Real browser import preview and explicit confirmation, including a reload.
  await evaluate('document.querySelector("[data-action=open-progress-restore]").click()');
  await evaluate(`(()=>{const b=createLocalProgressBackup();const m=JSON.parse(b.stored[STORAGE_KEY]);m.userName="Restored learner";b.stored[STORAGE_KEY]=JSON.stringify(m);const input=document.querySelector("#restore-progress-file");const dt=new DataTransfer();dt.items.add(new File([JSON.stringify(b)],"backup.json",{type:"application/json"}));input.files=dt.files;input.dispatchEvent(new Event("change",{bubbles:true}))})()`);
  await until(()=>evaluate('restoreFileText!==null'),"backup file loaded");
  await evaluate('document.querySelector("[data-action=preview-progress-restore][data-choice=stored]").click()');
  assert.equal(await evaluate('Boolean(restorePreview)&&JSON.parse(localStorage.getItem(STORAGE_KEY)).userName!=="Restored learner"'),true);
  await evaluate('document.querySelector("[data-action=confirm-progress-restore]").click()');
  await until(()=>evaluate('typeof ui!=="undefined"&&ui.screen==="home"&&state.userName==="Restored learner"'),"restored browser reload");
  assert.equal(await evaluate('localStorage.getItem(RESTORE_JOURNAL_KEY)===null'),true);
  await evaluate('ui.screen="profile";render()');
  console.log('PASS: local backup file preview, explicit restore and reload');
  // Simulate another tab having changed the key after this tab loaded.
  await evaluate('localStorage.setItem(STORAGE_KEY,JSON.stringify({...state,userName:"newer"}));state.userName="stale";saveState();render()');
  assert.equal(await evaluate('JSON.parse(localStorage.getItem(STORAGE_KEY)).userName'),'newer');
  assert.equal(await evaluate('createLocalProgressBackup().pending[STORAGE_KEY].userName'),'stale');
  assert.equal(await evaluate('Boolean(document.querySelector("[role=alert] [data-action=export-local-progress]"))'),true);
  await evaluate('localStorage.setItem(STORAGE_KEY,"{corrupt");localStorage.setItem(HABIT_STORAGE_KEY,"[bad");');
  await send('Page.reload');
  await until(()=>evaluate('typeof ui!=="undefined"&&ui.screen==="welcome"&&Boolean(document.querySelector("[role=alert]"))'),'corrupt recovery');
  assert.equal(await evaluate('localStorage.getItem(STORAGE_KEY)'),'{corrupt');
  assert.equal(await evaluate('localStorage.getItem(HABIT_STORAGE_KEY)'),'[bad');
  // Offline-first release model bound to the actual build artifact: the
  // release cache identity and every essential-asset digest come from the
  // build's release manifest (tools/build-release.mjs).
  await until(()=>evaluate('navigator.serviceWorker.getRegistrations().then((rs)=>rs.length===1)'),'service worker registered',15000);
  await until(()=>evaluate('navigator.serviceWorker.ready.then((r)=>Boolean(r.active&&r.active.state==="activated"))'),'service worker activated',15000);
  const swCaches=async()=>evaluate('caches.keys().then((ks)=>JSON.stringify(ks.filter((k)=>k.startsWith("musicher-web-")&&!k.startsWith("musicher-web-stage-")&&!k.startsWith("musicher-web-runtime-"))))');
  const cachesA=JSON.parse(await swCaches());
  assert.equal(cachesA.length,1);
  const releaseA=cachesA[0];
  // Digest verification: every cached essential asset matches the manifest.
  const digestOk=async(cacheName)=>evaluate(`(async()=>{const c=await caches.open(${JSON.stringify(cacheName)});const m=await (await c.match(new URL("./release-manifest.json",location.href).href)).json();for(const rel of m.essential){const r=await c.match(new URL(rel,location.href).href);if(!r)return "missing:"+rel;const hex=[...new Uint8Array(await crypto.subtle.digest("SHA-256",await r.arrayBuffer()))].map((b)=>b.toString(16).padStart(2,"0")).join("");if(hex!==m.assets[rel].sha256)return "mismatch:"+rel}return "ok"})()`);
  assert.equal(await digestOk(releaseA),'ok');
  // Cache isolation: a cache belonging to another application must survive.
  await evaluate('caches.open("other-product-cache-v9").then((c)=>c.put("/unrelated",new Response("keep")))');
  // No mid-session controller swap: the controller (or its absence) is
  // stable within the running session.
  const controllerBefore=await evaluate('navigator.serviceWorker.controller?navigator.serviceWorker.controller.scriptURL:null');
  await delay(400);
  assert.equal(await evaluate('navigator.serviceWorker.controller?(navigator.serviceWorker.controller.scriptURL):null'),controllerBefore);
  const updateState=()=>evaluate('(async()=>{const rs=await navigator.serviceWorker.getRegistrations();const r=rs[0];const ks=await caches.keys();return JSON.stringify({waiting:Boolean(r&&r.waiting),caches:ks.filter((k)=>k.startsWith("musicher-web-")&&!k.startsWith("musicher-web-stage-")&&!k.startsWith("musicher-web-runtime-"))})})()').then((s)=>JSON.parse(s));
  const outsideUrl=url.replace('/Musicher-/','/out-of-scope-release/');
  // A new release activates only when the previous release has no clients,
  // so the test navigates outside the worker scope to drain them.
  const drainAndActivate=async(prevName,nextName)=>{
    await send('Page.navigate',{url:outsideUrl});
    try{
      await until(async()=>{const c=JSON.parse(await swCaches());return c.length===1&&c[0]===nextName},nextName+' activated and '+prevName+' retired',30000);
    }catch(err){
      try{
        console.log('DRAIN STATE:',await updateState(),
          'URL:',await evaluate('location.href'),
          'controlled:',await evaluate('Boolean(navigator.serviceWorker.controller)'),
          'registration:',await evaluate('navigator.serviceWorker.getRegistrations().then((rs)=>JSON.stringify(rs.map((r)=>({active:r.active&&r.active.state,waiting:!!r.waiting,installing:!!r.installing,scope:r.scope}))))'));
      }catch(ignored){}
      throw err;
    }
  };
  const boot=()=>until(()=>evaluate('typeof ui!=="undefined"&&COURSE_LESSONS.ear.length===10'),'app boot',20000);
  const iconOriginal=await readFile('public/icon.svg');
  try{
    // Upgrade to a genuinely different production build: change a build
    // input, rebuild, and verify the release identity follows the artifact.
    await writeFile('public/icon.svg',Buffer.concat([iconOriginal,Buffer.from('\n<!-- release acceptance marker B -->\n')]));
    assert.equal(spawnSync('npm',['run','build'],{stdio:'ignore'}).status,0);
    const manifestB=JSON.parse(await readFile('dist/release-manifest.json','utf8'));
    const releaseB='musicher-web-'+manifestB.releaseId;
    assert.notEqual(manifestB.releaseId,releaseA.slice('musicher-web-'.length));
    await send('Page.reload');
    await until(async()=>{const s=await updateState();return s.waiting||(s.caches.length===2&&s.caches.includes(releaseB))},'build B installed at navigation',30000);
    await drainAndActivate(releaseA,releaseB);
    await send('Page.navigate',{url});
    await boot();
    assert.deepEqual(JSON.parse(await swCaches()),[releaseB]);
    assert.equal(await evaluate('caches.keys().then((ks)=>ks.includes("other-product-cache-v9"))'),true);
    assert.equal(await digestOk(releaseB),'ok');
    // Unverified network responses can never overwrite release-scoped
    // assets: the release cache has no runtime writers at all, so tampered
    // content is served live into the runtime cache only and the verified
    // release cache stays digest-exact.
    tamperAssets=true;
    const tamperedBody=await evaluate('(async()=>{const r=await fetch("content/lessons/lesson-01.json",{cache:"no-store"});return r.text()})()');
    assert.ok(tamperedBody.includes('tampered'),'tampered network response served live');
    assert.equal(await digestOk(releaseB),'ok','release cache untouched by unverified network responses');
    tamperAssets=false;
    // Mixed-release prevention at the gate: tampered essential bytes fail
    // digest verification and the previous working release is preserved.
    await writeFile('public/icon.svg',Buffer.concat([iconOriginal,Buffer.from('\n<!-- release acceptance marker C -->\n')]));
    assert.equal(spawnSync('npm',['run','build'],{stdio:'ignore'}).status,0);
    const manifestC=JSON.parse(await readFile('dist/release-manifest.json','utf8'));
    const releaseC='musicher-web-'+manifestC.releaseId;
    assert.notEqual(manifestC.releaseId,manifestB.releaseId);
    tamperAssets=true;
    await send('Page.navigate',{url});
    await boot();
    await delay(1500);
    assert.deepEqual(JSON.parse(await swCaches()),[releaseB]);
    assert.equal(await evaluate('caches.keys().then((ks)=>ks.includes("other-product-cache-v9"))'),true);
    // Recovery: untampered bytes verify and build C completes safely.
    tamperAssets=false;
    await send('Page.reload');
    await until(async()=>{const s=await updateState();return s.waiting||(s.caches.length===2&&s.caches.includes(releaseC))},'build C installed after recovery',30000);
    await drainAndActivate(releaseB,releaseC);
    await send('Page.navigate',{url});
    await boot();
    assert.deepEqual(JSON.parse(await swCaches()),[releaseC]);
    assert.equal(await digestOk(releaseC),'ok');
    // Missing essential asset: installation fails, previous release stays.
    failPaths.add(prefix+'icon.svg');
    await send('Page.navigate',{url});
    await boot();
    await delay(1500);
    assert.deepEqual(JSON.parse(await swCaches()),[releaseC]);
    assert.equal(await evaluate('caches.keys().then((ks)=>ks.includes("other-product-cache-v9"))'),true);
    failPaths.clear();
    await send('Page.navigate',{url});
    await boot();
    assert.deepEqual(JSON.parse(await swCaches()),[releaseC]);
    console.log('PASS: artifact-bound release identity, digest-verified installs, tamper and missing-asset rollback, two genuine builds, isolation and no takeover');
  }finally{
    await writeFile('public/icon.svg',iconOriginal);
  }
  // Offline reload must serve the cached bilingual shell and content —
  // including after the browser terminates the idle worker: the release
  // cache identity comes from the immutable BUILD_RELEASE_ID, so a
  // restarted worker serves the same release.
  await send('ServiceWorker.enable');
  await send('ServiceWorker.stopAllWorkers');
  await send('Network.enable');
  await send('Network.emulateNetworkConditions',{offline:true,latency:0,downloadThroughput:-1,uploadThroughput:-1});
  await send('Page.reload');
  await until(()=>evaluate('typeof ui!=="undefined"&&ui.screen==="welcome"&&COURSE_LESSONS.ear.length===10'),'offline boot from cache after worker restart',20000);
  await send('Network.emulateNetworkConditions',{offline:false,latency:0,downloadThroughput:-1,uploadThroughput:-1});
  console.log('PASS: offline reload serves the cached bilingual shell and content after worker restart');
  // Stage 6C platform integration, exercised in the real browser against
  // the isolated test infrastructure (test-only OIDC issuer stub + durable
  // ledger). No real identity provider, no real users. Test infrastructure
  // lives under tests/platform/ and must never ship (dist gate).
  testIssuer=await startTestIssuer({port:0,log:(...a)=>issuerLog.push(a.join(' '))});
  platformService=await startPlatformService({issuer:testIssuer.issuer,audience:'musicher-test',port:0,adminToken:'browser-admin',log:(...a)=>console.log('[platform]',...a)});
  const adminFetch=(path,body)=>fetch(platformService.endpoint+path,{method:'POST',headers:{'Content-Type':'application/json','X-Admin-Token':'browser-admin'},body:JSON.stringify(body)}).then((r)=>{assert.equal(r.status,200);return r});
  await adminFetch('/platform-test/__memberships',{memberships:[{tenant:'studio-1',sub:'learner-1',role:'student'},{tenant:'studio-1',sub:'teacher-1',role:'teacher'}],profiles:[{sub:'learner-1',name:'Learner One'},{sub:'teacher-1',name:'Teacher One'}]});
  const setPlatformClaims=async(claims)=>{const r=await fetch(testIssuer.issuer.replace(/\/platform-test\/oidc$/,'')+'/platform-test/__config',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(claims)});assert.equal(r.status,200)};
  // Node-side probes of the dance: the in-process issuer/ledger are the
  // observers, so no CDP evaluate runs while the page navigates.
  const {createHash}=await import('node:crypto');
  const nodeTokens=async(sub,roles,org)=>{
    await setPlatformClaims({sub,roles,org,name:sub==='learner-1'?'Learner One':sub});
    const verifier='node-verifier-'+sub;
    const redirectUri='http://127.0.0.1/node';
    const redirect=await fetch(testIssuer.issuer+'/authorize?'+new URLSearchParams({response_type:'code',client_id:'musicher-test',redirect_uri:redirectUri,scope:'openid profile',state:'node-'+sub,nonce:'node-'+sub,code_challenge:createHash('sha256').update(verifier).digest('base64url'),code_challenge_method:'S256'}),{redirect:'manual'});
    assert.equal(redirect.status,302);
    const code=new URL(redirect.headers.get('location')).searchParams.get('code');
    const tokens=await (await fetch(testIssuer.issuer+'/token',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams({grant_type:'authorization_code',code,redirect_uri:redirectUri,client_id:'musicher-test',code_verifier:verifier})})).json();
    assert.ok(tokens.access_token);
    return tokens.access_token;
  };
  const tokenIssued=(sub)=>until(()=>issuerLog.some((l)=>l==='token-issued '+sub),'token issued for '+sub,30000);
  const nodePull=async(sub,roles,org)=>{
    const tokens=await nodeTokens(sub,roles,org);
    return (await (await fetch(platformService.endpoint+'/sync/pull?since=0',{headers:{Authorization:'Bearer '+tokens}})).json()).records||[];
  };
  await evaluate('ui.screen="profile";render()');
  // Without an owner configuration the install renders no platform section.
  assert.equal(await evaluate('Boolean(document.querySelector("[data-action^=platform-]"))'),false);
  // The earlier corrupt-recovery scenario intentionally left broken stores;
  // rebuild a small valid progress state for the sync scenario.
  await evaluate('localStorage.setItem(STORAGE_KEY,JSON.stringify({onboardingComplete:true,courseProgress:{piano:{completedLessons:[1,2]},rhythm:{completedLessons:[2]}},completedLessons:[1,2]}))');
  await evaluate('localStorage.setItem(HABIT_STORAGE_KEY,JSON.stringify({reviews:{}}));localStorage.setItem("musicher_score_progress",JSON.stringify({}))');
  await evaluate(`localStorage.setItem("musicher_platform_config",JSON.stringify({issuer:${JSON.stringify(testIssuer.issuer)},clientId:"musicher-test",syncEndpoint:${JSON.stringify(platformService.endpoint)}}))`);
  await setPlatformClaims({sub:'learner-1',roles:['student'],org:'studio-1',name:'Learner One'});
  await send('Page.reload');
  await delay(1200);
  await until(()=>evaluate('typeof ui!=="undefined"&&ui.screen==="home"&&COURSE_LESSONS.ear.length===10'),'platform boot');
  await evaluate('ui.screen="profile";render()');
  assert.equal(await evaluate('Boolean(document.querySelector("[data-action=platform-signin]"))'),true);
  // Full redirect dance through the issuer stub back to the app, observed
  // from the node side; the session is then asserted on a CDP reloaded page.
  await evaluate('document.querySelector("[data-action=platform-signin]").click()');
  await tokenIssued('learner-1');
  await delay(1200);
  await send('Page.reload');
  await delay(1200);
  await until(()=>evaluate('typeof ui!=="undefined"&&ui.screen==="home"'),'post-dance boot');
  const pollResults=[];
  try{
    await until(async()=>{
      let entry;
      try{
        const flag=await evaluate('window.__platformHasSession');
        const sub=await evaluate('(JSON.parse(sessionStorage.getItem("musicher_platform_session")||"null")||{claims:{}}).claims.sub');
        entry=[String(flag),String(sub)];
      }catch(err){entry=['ERR',String(err&&err.message).slice(0,90)]}
      pollResults.push(entry.join('|'));
      return entry[0]==='true'&&entry[1]==='learner-1';
    },'learner session restored',45000);
  }catch(err){
    try{console.log('POLL RESULTS:',pollResults.slice(-12).join(' ; '))}catch(ignored){}
    try{console.log('DUMP:',await evaluate('JSON.stringify({flag:window.__platformHasSession===true,session:sessionStorage.getItem("musicher_platform_session"),module:Boolean(window.MusicherPlatform),consentCard:Boolean(document.querySelector("[data-action=platform-consent-import]")),trace:window.__platformTrace||null,href:location.href})'))}catch(ignored){}
    throw err;
  }
  assert.equal(await evaluate('location.search'),'','redirect cleaned from the address');
  // A brand-new account cannot sync until the learner consents.
  await evaluate('ui.screen="profile";render()');
  assert.equal(await evaluate('Boolean(document.querySelector("[data-action=platform-consent-import]"))'),true,'consent card for a new account');
  assert.equal(await evaluate('Boolean(document.querySelector("[data-action=platform-signout]"))'),false,'no sync actions before consent');
  assert.equal(await evaluate('localStorage.getItem("musicher_sync_state:learner-1")===null'),true,'no sync journal before consent');
  await evaluate('document.querySelector("[data-action=platform-consent-import]").click()');
  // Consent activates the account scope and reloads; the automatic first
  // sync then pushes the imported guest progress into the ledger.
  await until(async()=>(await nodePull('learner-1',['student'],'studio-1')).some((r)=>r.family==='completed'),'learner progress reached the ledger after consent',30000);
  await send('Page.reload');
  await delay(1200);
  await until(()=>evaluate('typeof ui!=="undefined"&&ui.screen==="home"'),'post-consent boot');
  await evaluate('ui.screen="profile";render()');
  assert.equal(await evaluate('Boolean(document.querySelector("[data-action=platform-consent-import]"))'),false,'consent resolved');
  assert.equal(await evaluate('Boolean(document.querySelector("[data-action=platform-signout]"))'),true);
  assert.equal(await evaluate('Boolean(document.querySelector("[data-action=platform-dashboard]"))'),false,'student sees no dashboard link');
  // Push local progress: the imported state holds piano 1 and 2.
  await evaluate('document.querySelector("[data-action=platform-sync-now]").click()');
  await until(()=>evaluate('JSON.parse(localStorage.getItem("musicher_sync_state:learner-1")).lastSyncAt!==null'),'learner push');
  await until(()=>evaluate('JSON.parse(localStorage.getItem("musicher_sync_state:learner-1")).pendingServer.length===0'),'learner pull empty');
  assert.equal(await evaluate('JSON.parse(localStorage.getItem("musicher_app_state_v3")).courseProgress.piano.completedLessons.includes(2)'),true,'local progress untouched by sync');
  // Educator: reconfigure the stub claims, sign out, sign in as a teacher.
  await setPlatformClaims({sub:'teacher-1',roles:['teacher','studio-admin'],org:'studio-1',name:'Teacher One'});
  await evaluate('document.querySelector("[data-action=platform-signout]").click()');
  await until(()=>issuerLog.some((l)=>l.startsWith('logout')),'logout redirect reached the issuer',30000);
  await delay(1200);
  await send('Page.reload');
  await delay(1200);
  await until(()=>evaluate('typeof ui!=="undefined"&&COURSE_LESSONS.ear.length===10'),'post-signout boot');
  await until(()=>evaluate('window.__platformHasSession===false'),'sign out cleared on reload',45000);
  // Signing out restored the guest scope exactly.
  assert.equal(await evaluate('JSON.parse(localStorage.getItem("musicher_app_state_v3")).courseProgress.piano.completedLessons.includes(2)'),true,'guest scope restored on sign-out');
  await evaluate('ui.screen="profile";render()');
  assert.equal(await evaluate('Boolean(document.querySelector("[data-action=platform-signin]"))'),true,'signed-out profile shows sign-in');
  await evaluate('document.querySelector("[data-action=platform-signin]").click()');
  await tokenIssued('teacher-1');
  await delay(1200);
  await send('Page.reload');
  await delay(1200);
  await until(()=>evaluate('typeof ui!=="undefined"&&COURSE_LESSONS.ear.length===10'),'post-teacher-dance boot');
  const teacherPollResults=[];
  try{
    await until(async()=>{
      let entry;
      try{
        const flag=await evaluate('window.__platformHasSession');
        const sub=await evaluate('(JSON.parse(sessionStorage.getItem("musicher_platform_session")||"null")||{claims:{}}).claims.sub');
        entry=[String(flag),String(sub)];
      }catch(err){entry=['ERR',String(err&&err.message).slice(0,90)]}
      teacherPollResults.push(entry.join('|'));
      return entry[0]==='true'&&entry[1]==='teacher-1';
    },'teacher session restored',45000);
  }catch(err){
    try{console.log('TEACHER POLL RESULTS:',teacherPollResults.slice(-12).join(' ; '))}catch(ignored){}
    try{console.log('TEACHER DUMP:',await evaluate('JSON.stringify({flag:window.__platformHasSession===true,session:sessionStorage.getItem("musicher_platform_session"),trace:window.__platformTrace||null,href:location.href,scope:localStorage.getItem("musicher_platform_active_scope")})'))}catch(ignored){}
    throw err;
  }
  // The teacher declines the import: the live stores start fresh for the
  // account, the guest snapshot is untouched, and nothing of the learner's
  // progress syncs under the teacher.
  await evaluate('ui.screen="profile";render()');
  assert.equal(await evaluate('Boolean(document.querySelector("[data-action=platform-consent-fresh]"))'),true,'consent card for the teacher account');
  await evaluate('document.querySelector("[data-action=platform-consent-fresh]").click()');
  await delay(1500);
  await send('Page.reload');
  await delay(1200);
  await until(()=>evaluate('typeof ui!=="undefined"&&COURSE_LESSONS.ear.length===10'),'post-teacher-consent boot');
  assert.equal(await evaluate('window.__platformHasSession===true&&(JSON.parse(sessionStorage.getItem("musicher_platform_session")||"null")||{claims:{}}).claims.sub')==='teacher-1',true);
  assert.equal(await evaluate('JSON.parse(localStorage.getItem("musicher_app_state_v3")).courseProgress.piano===undefined||JSON.parse(localStorage.getItem("musicher_app_state_v3")).courseProgress.piano.completedLessons.length===0'),true,'teacher account starts fresh');
  assert.equal(await evaluate('JSON.parse(localStorage.getItem("musicher_platform_scope:guest:musicher_app_state_v3")).courseProgress.piano.completedLessons.includes(2)'),true,'guest snapshot untouched under the teacher scope');
  assert.equal((await nodePull('teacher-1',['teacher'],'studio-1')).some((r)=>r.family==='completed'),false,'the learner progress never synced under the teacher');
  assert.equal((await nodePull('learner-1',['student'],'studio-1')).some((r)=>r.family==='completed'),true,'the learner ledger is untouched by account switching');
  await evaluate('state.lang="en";ui.screen="profile";render()');
  assert.equal(await evaluate('Boolean(document.querySelector("[data-action=platform-dashboard]"))'),true);
  await evaluate('document.querySelector("[data-action=platform-dashboard]").click()');
  await until(()=>evaluate('ui.screen==="platform-dashboard"'),'dashboard opens');
  await until(()=>evaluate('document.querySelectorAll("#musicher-dashboard-body tbody tr").length>0'),'learners table');
  assert.ok(await evaluate('document.querySelector("#musicher-dashboard-body").textContent.includes("Learner One")'),'studio-1 learner visible');
  assert.equal(await evaluate('document.querySelector("#musicher-dashboard-body").textContent.includes("teacher-x")'),false,'no cross-tenant learners');
  // Create an assignment for the learner; it appears in the educator list.
  await evaluate('document.querySelector("#platform-learner").value="learner-1";document.querySelector("#platform-lesson").value="3"');
  await evaluate('document.querySelector("[data-action=platform-assign]").click()');
  await until(()=>evaluate('document.querySelector("#musicher-dashboard-body").textContent.includes("Lesson 3")'),'assignment listed');
  console.log('PASS: OIDC redirect sign-in, consent, account switching, sync, tenant isolation and educator dashboard in actual browser');
  await evaluate('ui.screen="profile";render()');
  await evaluate('document.querySelector("[data-action=platform-signout]").click()');
  await until(()=>issuerLog.filter((l)=>l.startsWith('logout')).length>=2,'final logout redirect reached the issuer',30000);
  await delay(1200);
  await send('Page.reload');
  await delay(1200);
  await until(()=>evaluate('typeof ui!=="undefined"&&window.__platformHasSession===false'),'final sign out cleared on reload');
  assert.equal(await evaluate('JSON.parse(localStorage.getItem("musicher_app_state_v3")).courseProgress.piano.completedLessons.includes(2)'),true,'guest scope restored again');
  await testIssuer.server.close();testIssuer=null;
  await platformService.close();platformService=null;
  assert.deepEqual(errors,[]);
  console.log('PASS: backup data, conflict protection and corrupt record preservation in actual browser');
}finally{
  if(ws)ws.close();
  if(chrome){chrome.kill();await delay(500)}
  await new Promise(r=>server.close(r));
  if(testIssuer)await testIssuer.server.close();
  if(platformService)await platformService.server.close();
  await rm(profile,{recursive:true,force:true,maxRetries:5,retryDelay:100});
}
