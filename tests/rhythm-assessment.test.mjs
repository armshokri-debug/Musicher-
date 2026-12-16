import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
const html = readFileSync('index.html', 'utf8');
const extract = (name) => html.split('/* MUSICHER_' + name + '_START */')[1].split('/* MUSICHER_' + name + '_END */')[0];
const parse = html.slice(html.indexOf('      function parseRhythmPattern('), html.indexOf('      function getRhythmMeterConfig('));
const c = vm.createContext({});
vm.runInContext(extract('RHYTHM_EVALUATION') + extract('PERCUSSION_LIFECYCLE') + parse, c);
const run = (code) => vm.runInContext(code, c);
const tap = (pattern, elapsed, results = [], beat = 1) =>
  JSON.parse(JSON.stringify(run('evaluateRhythmTap(parseRhythmPattern(' + JSON.stringify(pattern) + ').events,' + JSON.stringify(results) + ',' + elapsed + ',' + beat + ')')));

test('extra taps outside matching windows neither grade nor consume future notes', () => {
  const results = [{grade: 'perfect'}, {grade: 'good'}, null];
  // Between resolved onsets: nearest onset is already graded.
  assert.equal(tap('1 1 1', 0.9, results), null);
  // Long after the exercise: no window matches.
  assert.equal(tap('1 1 1', 2.5, results), null);
  assert.deepEqual(results, [{grade: 'perfect'}, {grade: 'good'}, null]);
});

test('fast subdivisions keep separate windows without overlap-stealing', () => {
  assert.deepEqual(tap('0.5 0.5 1', 0.24, [], 0.5), {index: 1, errorMs: -10, grade: 'perfect'});
  assert.deepEqual(tap('0.5 0.5 1', 0.26, [], 0.5), {index: 1, errorMs: 10, grade: 'perfect'});
  assert.deepEqual(tap('0.5 0.5 1', 0.51, [], 0.5), {index: 2, errorMs: 10, grade: 'perfect'});
  const mixed = [null, null, null];
  assert.deepEqual(tap('0.5 0.5 1', 0.02, mixed, 0.5), {index: 0, errorMs: 20, grade: 'perfect'});
  assert.deepEqual(tap('0.5 0.5 1', 0.26, mixed, 0.5), {index: 1, errorMs: 10, grade: 'perfect'});
  assert.deepEqual(tap('0.5 0.5 1', 0.51, mixed, 0.5), {index: 2, errorMs: 10, grade: 'perfect'});
});

test('extra taps inside an already resolved rest do not double-penalize', () => {
  const results = [null, {grade: 'rest-mistake', errorMs: 0}, null];
  assert.equal(tap('1 r1 1', 1.4, results), null);
  assert.deepEqual(results, [null, {grade: 'rest-mistake', errorMs: 0}, null]);
});
