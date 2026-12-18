import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import vm from 'node:vm';

const html = readFileSync('index.html', 'utf8');
const skillSlice = html.split('/* MUSICHER_SKILL_GRAPH_START */')[1].split('/* MUSICHER_SKILL_GRAPH_END */')[0];
const placementSlice = html.split('/* MUSICHER_PLACEMENT_START */')[1].split('/* MUSICHER_PLACEMENT_END */')[0];
const context = vm.createContext({});
vm.runInContext(skillSlice + placementSlice, context);
const run = (code) => vm.runInContext(code, context);

const read = (p) => JSON.parse(readFileSync(p, 'utf8'));
const courses = read('content/courses.json');
const lessonsByCourse = {};
for (const c of courses.filter((c) => c.status === 'ready')) {
  lessonsByCourse[c.id] = [];
  for (let i = 1; i <= c.lessonCount; i++) {
    lessonsByCourse[c.id].push(read(join(c.lessonsDir, 'lesson-' + String(i).padStart(2, '0') + '.json')));
  }
}
context.courses = courses;
context.lessonsByCourse = lessonsByCourse;
run('windowGraph = buildSkillGraph(courses, lessonsByCourse)');
run('windowPlan = buildPlacementPlan(windowGraph)');
const plan = JSON.parse(run('JSON.stringify(windowPlan)'));
const probeQuestion = (track, probe) =>
  lessonsByCourse[track.courseId].find((l) => l.id === probe.lessonId).quiz[probe.questionIndex];

test('the draft placement plan probes distinct deterministic chapters with real authored questions', () => {
  assert.equal(plan.version, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(plan.tracks.map((t) => t.id))), ["piano", "theory-notation", "rhythm", "ear"]);
  for (const track of plan.tracks) {
    assert.ok(track.probes.length > 0 && track.probes.length <= 4, track.id);
    const skillIds = track.probes.map((p) => p.skillId);
    assert.equal(new Set(skillIds).size, skillIds.length, track.id + ' duplicate probes');
    for (const probe of track.probes) {
      const lesson = lessonsByCourse[track.courseId].find((l) => l.id === probe.lessonId);
      assert.ok(lesson, track.id + ' lesson ' + probe.lessonId);
      assert.ok(lesson.quiz && lesson.quiz[probe.questionIndex], track.id + ' question');
      const graphSkill = JSON.parse(run('JSON.stringify(windowGraph.skills.find(s=>s.id===' + JSON.stringify(probe.skillId) + '))'));
      assert.ok(graphSkill.lessonIds.includes(probe.lessonId), probe.skillId);
    }
    if (track.id === 'theory-notation') {
      const indices = track.probes.map((p) => Number(p.skillId.split('-skill-')[1]));
      assert.ok(Math.min(...indices) >= 3, track.id + ' must draw from later piano chapters');
    }
  }
});

test('scoring sends the first failure to its skill, all-correct to the last probe, and unanswered is incorrect', () => {
  const correct = {};
  for (const track of plan.tracks) {
    track.probes.forEach((probe, i) => {
      const q = probeQuestion(track, probe);
      correct[track.id + ':' + i] = q.correctIndex;
    });
  }
  context.correct = correct;
  const all = JSON.parse(run('JSON.stringify(scorePlacementPlan(windowPlan, correct, lessonsByCourse))'));
  for (const r of all.results) {
    const track = plan.tracks.find((t) => t.id === r.trackId);
    assert.equal(r.correctCount, r.total, r.trackId);
    assert.equal(r.level, 'secure', r.trackId);
    assert.equal(r.recommendedSkillId, track.probes[track.probes.length - 1].skillId, r.trackId);
  }
  const wrongAtSecond = {...correct};
  const pianoTrack = plan.tracks.find((t) => t.id === 'piano');
  const q = probeQuestion(pianoTrack, pianoTrack.probes[1]);
  wrongAtSecond['piano:1'] = (q.correctIndex + 1) % q.options.en.length;
  context.wrongAtSecond = wrongAtSecond;
  const res = JSON.parse(run('JSON.stringify(scorePlacementPlan(windowPlan, wrongAtSecond, lessonsByCourse))'));
  const piano = res.results.find((r) => r.trackId === 'piano');
  assert.equal(piano.recommendedSkillId, pianoTrack.probes[1].skillId);
  assert.equal(piano.level, 'developing');
  const skipped = {...correct};
  const rhythmTrack = plan.tracks.find((t) => t.id === 'rhythm');
  skipped['rhythm:0'] = -1;
  context.skipped = skipped;
  const res2 = JSON.parse(run('JSON.stringify(scorePlacementPlan(windowPlan, skipped, lessonsByCourse))'));
  const rhythm = res2.results.find((r) => r.trackId === 'rhythm');
  assert.equal(rhythm.recommendedSkillId, rhythmTrack.probes[0].skillId);
  assert.equal(rhythm.level, 'developing');
  const none = {};
  for (const track of plan.tracks) track.probes.forEach((p, i) => { none[track.id + ':' + i] = -1; });
  context.none = none;
  const res3 = JSON.parse(run('JSON.stringify(scorePlacementPlan(windowPlan, none, lessonsByCourse))'));
  for (const r of res3.results) {
    const track = plan.tracks.find((t) => t.id === r.trackId);
    assert.equal(r.level, 'begin', r.trackId);
    assert.equal(r.correctCount, 0, r.trackId);
    assert.equal(r.recommendedSkillId, track.probes[0].skillId, r.trackId);
  }
});
