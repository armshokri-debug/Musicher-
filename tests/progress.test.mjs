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
  let denied=false,quota=false;
  const localStorage={
    getItem(k){if(denied)throw Error('unavailable');return data.get(k)??null},
    setItem(k,v){if(denied||quota)throw Error('cannot write');data.set(k,v)}
  };
  const ctx=vm.createContext({window:{localStorage},data});
  vm.runInContext(`
    const STORAGE_KEY='musicher_app_state_v3',HABIT_STORAGE_KEY='musicher_habit',SCORE_PROGRESS_STORAGE_KEY='musicher_score_progress';
    const COURSES=[{id:'piano'},{id:'rhythm'},{id:'ear'}];
    const DEFAULT_STATE={lang:'fa',activeCourseId:'piano',completedLessons:[],activeDaysHistory:[],courseProgress:{},theme:'light'};
    let state={};let ui={pianoPractice:{completedByLesson:{}},selfCheckState:{}};
    function ensureCourseProgressMap(){}function syncTopLevelFromActiveCourse(){}function syncActiveCourseFromTopLevel(){}
  `+guard+habit+score+practices,ctx);
  return {run:code=>vm.runInContext(code,ctx),data,deny:()=>{denied=true},fill:()=>{quota=true}};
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
