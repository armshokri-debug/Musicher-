import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,readdirSync,statSync} from 'node:fs';
import {join} from 'node:path';

const read=p=>JSON.parse(readFileSync(p,'utf8'));
const courses=read('content/courses.json');
const text=(v,label)=>{
  for(const lang of ['en','fa'])assert.ok(typeof v?.[lang]==='string'&&v[lang].trim().length,label+' '+lang);
};
const array=(v,label)=>{
  for(const lang of ['en','fa']){
    assert.ok(Array.isArray(v?.[lang])&&v[lang].length>0,label+' '+lang);
    for(const item of v[lang])assert.ok(typeof item==='string'&&item.trim().length,label+' '+lang);
  }
  assert.equal(v.en.length,v.fa.length,label+' translated item count');
};
test('course catalog identities and ready course lesson counts',()=>{
  assert.ok(Array.isArray(courses)&&courses.length>0);
  assert.equal(new Set(courses.map(c=>c.id)).size,courses.length);
  for(const c of courses){
    text(c.title,c.id);text(c.subtitle,c.id);
    assert.ok(Number.isInteger(c.lessonCount)&&c.lessonCount>=0,c.id);
    assert.ok(/^content\/(lessons|courses\/[a-z-]+)$/.test(c.lessonsDir),c.id);
    if(c.status!=='ready')continue;
    const files=readdirSync(c.lessonsDir).filter(n=>/^lesson-\d+\.json$/.test(n));
    assert.equal(files.length,c.lessonCount,c.id);
    assert.ok(c.lessonCount>0,c.id);
    for(let i=1;i<=c.lessonCount;i++){
      const file=join(c.lessonsDir,'lesson-'+String(i).padStart(2,'0')+'.json');
      assert.equal(read(file).id,i,file);
    }
  }
});
for(const course of courses.filter(c=>c.status==='ready')){
  test(course.id+' bilingual lesson and quiz contracts',()=>{
    for(let i=1;i<=course.lessonCount;i++){
      const file=join(course.lessonsDir,'lesson-'+String(i).padStart(2,'0')+'.json');
      const lesson=read(file);
      for(const field of ['chapter','title','goal','see','summary','tomorrow'])text(lesson[field],file+' '+field);
      assert.ok(Number.isFinite(lesson.minutes)&&lesson.minutes>0,file+' minutes');
      for(const field of ['steps','selfCheck'])array(lesson[field],file+' '+field);
      assert.ok(Array.isArray(lesson.quiz)&&lesson.quiz.length>0,file+' quiz');
      for(const q of lesson.quiz){
        text(q.question,file+' question');array(q.options,file+' options');
        assert.ok(Number.isInteger(q.correctIndex)&&q.correctIndex>=0&&q.correctIndex<q.options.en.length,file+' correctIndex');
        text(q.feedbackRight,file+' feedbackRight');text(q.feedbackWrong,file+' feedbackWrong');
      }
    }
  });
}
test('score catalog references committed score files without promoting review status',()=>{
  const scores=read('content/scores/index.json');
  assert.equal(new Set(scores.map(s=>s.id)).size,scores.length);
  for(const s of scores){
    text(s.title,s.id);
    assert.ok(/^[a-zA-Z0-9-]+\.musicxml$/.test(s.file),s.id);
    assert.ok(statSync(join('content/scores',s.file)).size>0,s.id);
    assert.equal(typeof s.verified,'boolean',s.id);
  }
});
// Versioned practice contracts (docs/curriculum-contracts.md). Required fields
// are enforced; unknown extra fields stay allowed for forward compatibility.
const PRACTICE_CONTRACTS = {
  "keyboard-follow": {required: {notes: "noteArray"}, optional: ["type", "mode", "tempo", "hand"]},
  score: {required: {file: "scorePath"}, optional: ["type", "scoreId", "tempo", "verified"]},
  "listen-sing": {required: {notes: "noteArray"}, optional: ["type", "tempo"]},
  "ear-choice": {required: {mode: "nonEmptyText"}, optional: ["type", "rounds", "subModes"]},
  "rhythm-tap": {required: {meter: "nonEmptyText", tempo: "positiveNumber", pattern: "nonEmptyText"}, optional: ["type"]}
};
const practiceCheckers = {
  nonEmptyText: (v) => typeof v === "string" && v.trim().length > 0,
  positiveNumber: (v) => Number.isFinite(v) && v > 0,
  noteArray: (v) => Array.isArray(v) && v.length > 0 && v.every((n) => typeof n === "string" && /^[A-G](#|b)?k?\d$/.test(n)),
  scorePath: (v) => typeof v === "string" && v.startsWith("content/scores/") && v.endsWith(".musicxml")
};
test('every shipped exercise matches its versioned practice contract',()=>{
  for(const course of courses.filter(c=>c.status==='ready')){
    for(let i=1;i<=course.lessonCount;i++){
      const file=join(course.lessonsDir,'lesson-'+String(i).padStart(2,'0')+'.json');
      const lesson=read(file);
      if(!lesson.practice)continue;
      const type=lesson.practice.type||(Array.isArray(lesson.practice.notes)?'keyboard-follow':null);
      const contract=type&&PRACTICE_CONTRACTS[type];
      assert.ok(contract,file+' unknown practice type '+JSON.stringify(type));
      for(const [field,kind] of Object.entries(contract.required)){
        assert.ok(practiceCheckers[kind](lesson.practice[field]),file+' '+field+' fails '+kind);
      }
    }
  }
});

test('both locales include the primary navigation and lesson sections',()=>{
  for(const lang of ['en','fa']){
    const locale=read('locales/'+lang+'.json');
    for(const key of ['nav','home','path','lesson','practice','library','profile'])assert.ok(locale[key],lang+' '+key);
  }
});

// Ear training pitch regression uses the existing curriculum CI gate.
import './ear.test.mjs';
