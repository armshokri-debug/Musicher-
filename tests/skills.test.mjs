import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import vm from 'node:vm';

const html = readFileSync('index.html', 'utf8');
const slice = html.split('/* MUSICHER_SKILL_GRAPH_START */')[1].split('/* MUSICHER_SKILL_GRAPH_END */')[0];
const context = vm.createContext({});
vm.runInContext(slice, context);
const run = (code) => vm.runInContext(code, context);

const read = (p) => JSON.parse(readFileSync(p, 'utf8'));
const courses = read('content/courses.json');
const lessonsByCourse = {};
for (const course of courses.filter((c) => c.status === 'ready')) {
  lessonsByCourse[course.id] = [];
  for (let i = 1; i <= course.lessonCount; i++) {
    lessonsByCourse[course.id].push(read(join(course.lessonsDir, 'lesson-' + String(i).padStart(2, '0') + '.json')));
  }
}
context.courses = courses;
context.lessonsByCourse = lessonsByCourse;
run('windowGraph = buildSkillGraph(courses, lessonsByCourse)');
const graph = run('windowGraph');
const skill = (id) => graph.skills.find((s) => s.id === id);
const skillOfCourse = (courseId, n) => skill(courseId + '-skill-' + n);
const firstLessonOf = (courseId, n) => skillOfCourse(courseId, n).lessonIds[0];

test('the skill graph derives a versioned per-course chapter chain from shipped content', () => {
  assert.equal(graph.version, 1);
  assert.ok(graph.skills.length > 0);
  const seen = new Set();
  for (const s of graph.skills) {
    assert.equal(s.version, 1, s.id);
    assert.ok(s.lessonIds.length > 0, s.id);
    assert.ok(s.chapter, s.id + ' chapter');
    const n = Number(s.id.split('-skill-')[1]);
    // Compare serialized: skills come from a vm realm with its own Array prototype.
    assert.equal(JSON.stringify(s.requires), JSON.stringify(n > 1 ? [s.courseId + '-skill-' + (n - 1)] : []), s.id);
    for (const id of s.lessonIds) {
      const key = s.courseId + ':' + id;
      assert.ok(!seen.has(key), key + ' appears twice');
      seen.add(key);
    }
  }
  const readyTotal = courses.filter((c) => c.status === 'ready').reduce((a, c) => a + c.lessonCount, 0);
  assert.equal(seen.size, readyTotal);
  // Hidden (not ready) courses contribute no skills.
  assert.ok(!graph.skills.some((s) => {
    const course = courses.find((c) => c.id === s.courseId);
    return !course || course.status !== 'ready';
  }));
});

test('recommendation is deterministic, prerequisite-aware and course-scoped', () => {
  const fresh = JSON.parse(run('JSON.stringify(chooseNextSkill(windowGraph, {}, "piano"))'));
  assert.equal(fresh.reason, 'begin');
  assert.equal(fresh.lessonId, 1);
  const skill1 = skillOfCourse('piano', 1).lessonIds;
  const partial = {piano: {completedLessons: [skill1[0]]}};
  context.partial = partial;
  const resuming = JSON.parse(run('JSON.stringify(chooseNextSkill(windowGraph, partial, "piano"))'));
  assert.equal(resuming.reason, 'resume');
  assert.equal(resuming.lessonId, skill1[1]);
  const chapterDone = {piano: {completedLessons: [...skill1]}};
  context.chapterDone = chapterDone;
  const next = JSON.parse(run('JSON.stringify(chooseNextSkill(windowGraph, chapterDone, "piano"))'));
  assert.equal(next.lessonId, firstLessonOf('piano', 2));
  // Piano progress must not leak into the rhythm recommendation.
  const rhythm = JSON.parse(run('JSON.stringify(chooseNextSkill(windowGraph, chapterDone, "rhythm"))'));
  assert.equal(rhythm.reason, 'begin');
  assert.equal(rhythm.lessonId, 1);
  // Without a course scope the first incomplete course wins, in catalog order.
  const any = JSON.parse(run('JSON.stringify(chooseNextSkill(windowGraph, chapterDone, null))'));
  assert.equal(any.skill.courseId, 'piano');
});

test('optional mastery gating blocks only later chapters of the same course', () => {
  const secondPiano = firstLessonOf('piano', 2);
  const secondRhythm = firstLessonOf('rhythm', 2);
  assert.equal(run(`masteryBlocksLesson(windowGraph, {}, "piano", ${secondPiano})`), true);
  assert.equal(run(`masteryBlocksLesson(windowGraph, {}, "piano", 1)`), false);
  context.chapterDoneRef = {piano: {completedLessons: [...skillOfCourse('piano', 1).lessonIds]}};
  assert.equal(run(`masteryBlocksLesson(windowGraph, chapterDoneRef, "piano", ${secondPiano})`), false);
  // Completing piano chapters never unlocks rhythm chapters.
  assert.equal(run(`masteryBlocksLesson(windowGraph, chapterDoneRef, "rhythm", ${secondRhythm})`), true);
  // Unknown lessons and first chapters are never blocked.
  assert.equal(run('masteryBlocksLesson(windowGraph, {}, "piano", 9999)'), false);
});
