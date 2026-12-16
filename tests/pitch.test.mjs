import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';

const html = readFileSync('index.html', 'utf8');
const start = html.indexOf('/* 3b. MICROPHONE PITCH CHECK');
const end = html.indexOf('/* 4. TIMER ENGINE */', start);
assert.ok(start >= 0 && end > start);
const context = vm.createContext({
  ui: {multiPractice: {}},
  document: {hidden: false},
  navigator: {}
});
vm.runInContext(html.slice(start, end), context);
const run = (code) => vm.runInContext(code, context);

const sampleRate = 44100;
function sine(freq, n = 2048, amp = 0.5) {
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = amp * Math.sin((2 * Math.PI * freq * i) / sampleRate);
  return out;
}
function noise(seed, n = 2048) {
  let a = seed >>> 0;
  const rand = () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = (rand() * 2 - 1) * 0.2;
  return out;
}
const detect = (fixture) => {
  context.fixture = fixture;
  return run(`detectPitchAutocorr(fixture, ${sampleRate})`);
};

test('pure sine tones resolve to the fundamental, never an octave error', () => {
  for (const [freq, tol] of [[80, 1], [110, 1], [220, 1], [330, 1.5], [440, 1.5], [660, 3]]) {
    const pitch = detect(sine(freq));
    assert.ok(pitch, 'no pitch for ' + freq);
    assert.ok(Math.abs(pitch.frequency - freq) <= tol, freq + ' Hz -> ' + pitch.frequency);
    assert.ok(pitch.clarity > 0.9, 'clarity ' + pitch.clarity + ' for ' + freq);
  }
});

test('centsBetween measures equal-tempered offsets', () => {
  assert.equal(run('centsBetween(440,440)'), 0);
  assert.ok(Math.abs(run('centsBetween(440,880)') - 1200) < 1e-6);
  assert.ok(Math.abs(run('centsBetween(440,415.3047)') + 100) < 0.5);
  assert.ok(Number.isNaN(run('centsBetween(0,440)')));
  assert.ok(Number.isNaN(run('centsBetween(440,NaN)')));
});

test('noise, silence and short buffers return no pitch instead of a guess', () => {
  assert.equal(detect(noise(42)), null);
  assert.equal(detect(new Float32Array(2048)), null);
  assert.equal(detect(sine(220, 512)), null);
  assert.equal(detect(null), null);
});
