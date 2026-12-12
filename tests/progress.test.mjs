import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';

const html=readFileSync('index.html','utf8');
const guard=html.split('/* MUSICHER_PROGRESS_GUARD_START */')[1].split('/* MUSICHER_PROGRESS_GUARD_END */')[0];
const practices=html.slice(html.indexOf('      function getPracticeLessonKey('),html.indexOf('      function getPracticeType('));
const habit=html.slice(html.indexOf('      function loadHabitState()'),html.indexOf('      function syncHabitFromMainState('));
const score=html.slice(html.indexOf('      function loadScoreProgressMap()'),html.indexOf('      function getLessonScoreProgress('));
const key='musicher_app_state_v3';
function harness(initial={}){
  const data=new Map(Object.entries(initial));
  let denied=false,quota=false,failKey=null;
  const localStorage={
    getItem(k){if(denied)throw Error('unavailable');return data.get(k)??null},
    setItem(k,v){if(denied||quota||k===failKey)throw Error('cannot write');data.set(k,v)},
    removeItem(k){if(denied)throw Error('cannot remove');data.delete(k)}
  };
  const ctx=vm.createContext({window:{localStorage},data});
  vm.runInContext(`
    const STORAGE_KEY='musicher_app_state_v3',HABIT_STORAGE_KEY='musicher_habit',SCORE_PROGRESS_STORAGE_KEY='musicher_score_progress';
    const COURSES=[{id:'piano'},{id:'rhythm'},{id:'ear'}];
    const DEFAULT_STATE={lang:'fa',activeCourseId:'piano',completedLessons:[],activeDaysHistory:[],courseProgress:{},theme:'light',userName:'',userEmail:'',onboardingComplete:false,motivations:[],teacherNotifyInstruments:[],advisorHistory:[]};
    let state={};let ui={pianoPractice:{completedByLesson:{}},selfCheckState:{}};
    function ensureCourseProgressMap(){}function syncTopLevelFromActiveCourse(){}function syncActiveCourseFromTopLevel(){}
  `+guard+habit+score+practices,ctx);
  return {run:code=>vm.runInContext(code,ctx),data,deny:()=>{denied=true},fill:()=>{quota=true},failOn:k=>{failKey=k}};
}
test('legacy JSON loads and saves without changing the key or dropping unknown fields',()=>{
  const raw=JSON.stringify({lang:'en',completedLessons:[1,2],extra:{keep:true}});
  const h=harness({[key]:raw});h.run('loadState()');
  assert.equal(h.run('state.completedLessons.length'),2);
  h.run('state.completedLessons.push(3)');
  assert.equal(h.run('saveState()'),true);
  assert.deepEqual(JSON.parse(h.data.get(key)).completedLessons,[1,2,3]);
  assert.equal(JSON.parse(h.data.get(key)).extra.keep,true);
});
test('invalid main JSON or shape is never automatically replaced',()=>{
  for(const raw of ['{broken','[]','null','{"completedLessons":"bad"}','{"courseProgress":{"piano":null}}','{"activeCourseId":"__proto__"}']){
    const h=harness({[key]:raw});h.run('loadState()');
    assert.equal(h.run('saveState()'),false);
    assert.equal(h.data.get(key),raw);
    assert.equal(h.run('progressSnapshots.get(STORAGE_KEY).error'),'corrupt');
  }
});
test('external update and deletion are detected before a stale write',()=>{
  for(const replacement of ['{"lang":"en","completedLessons":[9]}',null]){
    const h=harness({[key]:'{"completedLessons":[1]}'});h.run('loadState()');
    if(replacement===null)h.data.delete(key);else h.data.set(key,replacement);
    assert.equal(h.run('saveState()'),false);
    assert.equal(h.data.get(key)??null,replacement);
    assert.equal(h.run('progressSnapshots.get(STORAGE_KEY).error'),'changed');
  }
});
test('blocked storage and quota do not pretend a save succeeded',()=>{
  const h=harness({[key]:'{"completedLessons":[1]}'});
  h.run('loadState()');h.fill();
  assert.equal(h.run('saveState()'),false);
  assert.equal(h.data.get(key),'{"completedLessons":[1]}');
  const unavailable=harness();unavailable.deny();unavailable.run('loadState()');
  assert.equal(unavailable.run('saveState()'),false);
});
test('new empty state and repeated writes retain the same format',()=>{
  const h=harness();h.run('loadState()');
  assert.equal(h.run('saveState()'),true);
  h.run('state.completedLessons.push(1)');
  assert.equal(h.run('saveState()'),true);
  assert.deepEqual(JSON.parse(h.data.get(key)).completedLessons,[1]);
});
test('habit and score malformed records are preserved',()=>{
  const h=harness({musicher_habit:'{"practiceDays":"bad"}',musicher_score_progress:'[]'});
  assert.equal(h.run('loadHabitState().practiceDays.length'),0);
  assert.equal(h.run('saveHabitState(loadHabitState())'),false);
  assert.equal(h.run('saveScoreProgressMap(loadScoreProgressMap())'),false);
  assert.equal(h.data.get('musicher_habit'),'{"practiceDays":"bad"}');
  assert.equal(h.data.get('musicher_score_progress'),'[]');
});
test('habit and score valid writes stay independent',()=>{
  const h=harness();h.run('loadHabitState();loadScoreProgressMap()');
  assert.equal(h.run('saveHabitState({practiceDays:["2026-12-10"]})'),true);
  assert.equal(h.run('saveScoreProgressMap({"37":{stepsDone:[1]}})'),true);
  assert.equal(h.run('loadHabitState().practiceDays.length'),1);
  assert.equal(h.run('loadScoreProgressMap()["37"].stepsDone[0]'),1);
});
test('practice completion never leaks between courses with the same lesson ID',()=>{
  const h=harness();
  h.run('state.activeCourseId="rhythm";markLessonPracticeCompleted({id:1})');
  assert.equal(h.run('isLessonPracticeCompleted({id:1})'),true);
  h.run('state.activeCourseId="piano"');
  assert.equal(h.run('isLessonPracticeCompleted({id:1})'),false);
  h.run('state.activeCourseId="ear"');
  assert.equal(h.run('isLessonPracticeCompleted({id:1})'),false);
  h.run('state.activeCourseId="piano";markLessonPracticeCompleted({id:1})');
  assert.equal(h.run('isLessonPracticeCompleted({id:1})'),true);
  assert.equal(h.run('Object.hasOwn(ui.pianoPractice.completedByLesson,"1")'),false);
});
test('actual inline application script parses',()=>{
  const script=html.split('<script>')[1].split('</script>')[0];
  new vm.Script(script);
});

test('unsaved habit and score changes survive repeated reads without replacing corrupt records',()=>{
  const h=harness({musicher_habit:'broken',musicher_score_progress:'[]'});
  h.run('loadHabitState();loadScoreProgressMap()');
  h.run('saveHabitState({practiceDays:["2026-12-10"]});saveScoreProgressMap({"37":{stepsDone:[1]}})');
  assert.equal(h.run('loadHabitState().practiceDays[0]'),'2026-12-10');
  assert.equal(h.run('loadScoreProgressMap()["37"].stepsDone[0]'),1);
  assert.equal(h.data.get('musicher_habit'),'broken');
  assert.equal(h.data.get('musicher_score_progress'),'[]');
});
test('invalid calendar dates and malformed lesson IDs cannot silently overwrite stored progress',()=>{
  for(const value of [{lastCompletedDate:'2026-02-30'},{activeDaysHistory:['invalid']},{completedLessons:[{}]}]){
    const raw=JSON.stringify(value),h=harness({[key]:raw});
    h.run('loadState()');
    assert.equal(h.run('saveState()'),false);
    assert.equal(h.data.get(key),raw);
  }
});
test('failed habit writes preserve the latest in-memory candidate even after quota recovers',()=>{
  const h=harness();
  h.run('loadHabitState()');h.fill();
  assert.equal(h.run('saveHabitState({practiceDays:["2026-12-10"]})'),false);
  assert.equal(h.run('loadHabitState().practiceDays.length'),1);
  assert.equal(h.run('saveHabitState({practiceDays:["2026-12-10","2026-12-11"]})'),false);
  assert.equal(h.run('loadHabitState().practiceDays.length'),2);
  assert.equal(h.data.has('musicher_habit'),false);
});

const keys=['musicher_app_state_v3','musicher_habit','musicher_score_progress'];
const journalKey='musicher_restore_journal_v1';
const backup={schemaVersion:2,stored:{[keys[0]]:JSON.stringify({lang:'en',completedLessons:[1,2]}),[keys[1]]:JSON.stringify({practiceDays:['2026-12-10']}),[keys[2]]:JSON.stringify({'37':{stepsDone:[1]}})},pending:{},readFailures:[],unsavedMainState:{lang:'en',completedLessons:[1,2,3]}};
const prepare=(h,document=backup,choice='stored')=>h.run('prepareProgressRestore(buildRestoreTarget('+JSON.stringify(JSON.stringify(document))+','+JSON.stringify(choice)+'))');
const commit=(h,j)=>h.run('commitProgressRestore('+JSON.stringify(j)+')');
test('all three saved records round-trip, pending main is explicitly selected',()=>{
  for(const choice of ['stored','pending']){
    const h=harness();
    const plan=prepare(h,backup,choice);
    assert.equal(h.data.size,0,'preview must not write');
    assert.equal(commit(h,plan),true);
    assert.equal(h.data.has(journalKey),false);
    assert.equal(h.data.get(keys[1]),backup.stored[keys[1]]);
    assert.equal(h.data.get(keys[2]),backup.stored[keys[2]]);
    assert.deepEqual(JSON.parse(h.data.get(keys[0])).completedLessons,choice==='stored'?[1,2]:[1,2,3]);
  }
});
test('malformed, incomplete, dangerous and oversized backup is rejected before writes',()=>{
  const h=harness();
  for(const doc of [{...backup,schemaVersion:1},{...backup,readFailures:[keys[0]]},{...backup,stored:{...backup.stored,[keys[0]]:'{bad'}},{...backup,stored:{...backup.stored,[keys[0]]:'{"__proto__":{}}'}},{...backup,stored:{...backup.stored,[keys[0]]:'{"userName":{}}'}}]){
    assert.throws(()=>prepare(h,doc));
    assert.equal(h.data.size,0);
  }
  assert.throws(()=>h.run('buildRestoreTarget("x".repeat(MAX_RESTORE_BYTES+1),"stored")'));
  assert.equal(h.data.size,0);
});
test('corrupt destination, unsaved current progress and stale preview are not overwritten',()=>{
  const broken=harness({[key]:'{corrupt'});
  assert.throws(()=>prepare(broken));assert.equal(broken.data.get(key),'{corrupt');
  const stale=harness();const plan=prepare(stale);stale.data.set(key,'{"completedLessons":[9]}');
  assert.throws(()=>commit(stale,plan));assert.equal(stale.data.get(key),'{"completedLessons":[9]}');
  assert.equal(stale.data.has(journalKey),false);
  const pending=harness();pending.run('loadState()');pending.failOn(key);pending.run('saveState()');pending.failOn(null);
  assert.throws(()=>prepare(pending));assert.equal(pending.data.size,0);
});
test('journal is durable before writes and resumes after partial write and reload',()=>{
  const h=harness();const plan=prepare(h);
  h.failOn(journalKey);assert.throws(()=>commit(h,plan));assert.equal(h.data.size,0);
  h.failOn(keys[1]);assert.throws(()=>commit(h,plan));
  assert.equal(h.data.get(key),backup.stored[key]);assert.equal(h.data.has(journalKey),true);
  const restarted=harness(Object.fromEntries(h.data));
  restarted.run('loadState()');assert.equal(restarted.run('saveState()'),false);
  assert.equal(restarted.run('continueProgressRestore()'),true);
  assert.equal(restarted.data.has(journalKey),false);
  for(const k of keys)assert.equal(restarted.data.get(k),backup.stored[k]);
});
test('recovery refuses external conflict and retains journal; missing backup records are never deleted',()=>{
  const h=harness();const plan=prepare(h);h.failOn(keys[1]);assert.throws(()=>commit(h,plan));h.failOn(null);
  h.data.set(keys[1],'{"practiceDays":["2026-12-11"]}');
  assert.throws(()=>h.run('continueProgressRestore()'));
  assert.equal(h.data.get(keys[1]),'{"practiceDays":["2026-12-11"]}');
  assert.equal(h.data.has(journalKey),true);
  const existing=harness({[keys[2]]:'{"37":{"stepsDone":[2]}}'});
  const absent={...backup,stored:{...backup.stored,[keys[2]]:null}};
  assert.equal(commit(existing,prepare(existing,absent)),true);
  assert.equal(existing.data.get(keys[2]),'{"37":{"stepsDone":[2]}}');
});

test('valid pending data can be recovered from a damaged saved backup into a clean destination',()=>{
  const h=harness();const document={...backup,stored:{...backup.stored,[keys[0]]:'{corrupt'},pending:{[keys[0]]:{lang:'fa',completedLessons:[7]}}};
  assert.throws(()=>prepare(h,document,'stored'));assert.equal(h.data.size,0);
  assert.equal(commit(h,prepare(h,document,'pending')),true);
  assert.deepEqual(JSON.parse(h.data.get(key)).completedLessons,[7]);
});

test('optional calibration record survives local save and legacy backups without changing the format',()=>{
  const h=harness({[key]:'{"completedLessons":[1]}' });h.run('loadState();state.rhythmCalibration={residualMs:80,spreadMs:12,samples:7,mode:"reported",input:"touch"};saveState()');assert.equal(JSON.parse(h.data.get(key)).rhythmCalibration.residualMs,80);const restored=harness();const doc={...backup,stored:{...backup.stored,[key]:h.data.get(key)}};assert.equal(commit(restored,prepare(restored,doc)),true);assert.equal(JSON.parse(restored.data.get(key)).rhythmCalibration.samples,7);
});

test('adaptive review intervals depend on first answer, not opening or repeated same-day attempts',()=>{
  const h=harness();
  const result=JSON.parse(h.run(`(()=>{const a=nextAdaptiveReview({intervalIdx:3,lastReviewed:"2026-11-01"},"2026-12-01",true,0);const b=nextAdaptiveReview(a,"2026-12-03",true,1);const c=nextAdaptiveReview(b,"2026-12-07",false,0);const d=nextAdaptiveReview(c,"2026-12-08",true,1);return JSON.stringify({intervals:[a,b,c,d].map(adaptiveReviewInterval),same:nextAdaptiveReview(c,"2026-12-07",true,0),future:nextAdaptiveReview(c,"2026-12-06",true,0),early:adaptiveReviewInterval(nextAdaptiveReview(b,"2026-12-04",true,0))})})()`));
  assert.deepEqual(result.intervals,[2,4,1,2]);assert.equal(result.same,null);assert.equal(result.future,null);assert.equal(result.early,4);
});
test('review selection is deterministic, course-isolated, legacy safe, and excludes unverified score',()=>{
  const h=harness();
  assert.equal(h.run(`(()=>{const lessons=[{id:3,quiz:[{}]},{id:1,quiz:[{}]},{id:37,quiz:[{}],practice:{verified:false}}];const reviews={"piano:1":{lastReviewed:"2026-12-10",intervalIdx:0},"ear:3":{lastReviewed:"2026-12-12",intervalIdx:3}};return chooseAdaptiveReview(lessons,[37,3,1],reviews,"piano","2026-12-12").id})()`),1);
  assert.equal(h.run(`chooseAdaptiveReview([{id:1,quiz:[{}]}],[1],{"piano:1":{lastReviewed:"2026-12-12",intervalIdx:0}},"piano","2026-12-12")`),null);
  assert.equal(h.run('adaptiveReviewDue({lastReviewed:"2026-12-01",intervalIdx:-100},"2026-12-03")'),0);
});
test('personal suggestions use recent relevant evidence only, not corrected or uncalibrated rhythm scores',()=>{
  const h=harness();
  const result=h.run(`(()=>{const lessons=[{courseId:"rhythm",lesson:{id:1}},{courseId:"ear",lesson:{id:1}}];const reviews={"rhythm:1":{lastAssessment:{version:1,day:"2026-12-12",source:"rhythm-aligned",pct:20}},"ear:1":{lastAssessment:{version:1,day:"2026-12-10",source:"ear-choice",pct:60}}};return chooseAdaptivePractice(lessons,reviews,"2026-12-12").courseId})()`);
  assert.equal(result,'ear');
  assert.equal(h.run(`chooseAdaptivePractice([{courseId:"ear",lesson:{id:1}}],{"ear:1":{lastAssessment:{version:1,day:"2026-11-01",source:"ear-choice",pct:0}}},"2026-12-12")`),null);
});
test('adaptive review fields survive existing habit persistence and backup restore',()=>{
  const h=harness();h.run('loadHabitState();const habitRecord=loadHabitState();habitRecord.reviews["ear:1"]=nextAdaptiveReview({},"2026-12-12",false,0);saveHabitState(habitRecord)');
  const stored=h.data.get(keys[1]);assert.equal(JSON.parse(stored).reviews["ear:1"].lastOutcome,'retry');
  const restored=harness();const doc={...backup,stored:{...backup.stored,[keys[1]]:stored}};assert.equal(commit(restored,prepare(restored,doc)),true);
  assert.equal(restored.run('loadHabitState().reviews["ear:1"].lastOutcome'),'retry');
});
