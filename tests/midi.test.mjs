import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';

const html = readFileSync('index.html', 'utf8');
const start = html.indexOf('function midiSupported()');
const end = html.indexOf('function formatNoteWithSolfege(', start);
assert.ok(start >= 0 && end > start);
const slice = html.slice(start, end);

const calls = {start: [], release: [], trigger: [], toast: []};
const context = vm.createContext({
  ui: {},
  Date,
  startHeldPianoVoice: (n) => calls.start.push(n),
  releaseHeldPianoVoice: (n) => calls.release.push(n),
  handlePianoNoteTriggered: (n) => calls.trigger.push(n),
  showToast: (m) => calls.toast.push(m),
  t: (key) => key,
  escapeHtml: (s) => s,
  refreshLessonPianoMount: () => {},
  getOrCreatePianoAudioCtx: () => null,
  navigator: {}
});
vm.runInContext(slice, context);
const run = (code) => vm.runInContext(code, context);

test('MIDI note numbers map to the piano range only', () => {
  assert.equal(run('midiNumberToNoteName(60)'), 'C4');
  assert.equal(run('midiNumberToNoteName(61)'), 'C#4');
  assert.equal(run('midiNumberToNoteName(69)'), 'A4');
  assert.equal(run('midiNumberToNoteName(21)'), 'A0');
  assert.equal(run('midiNumberToNoteName(108)'), 'C8');
  assert.equal(run('midiNumberToNoteName(20)'), null);
  assert.equal(run('midiNumberToNoteName(109)'), null);
  assert.equal(run('midiNumberToNoteName(NaN)'), null);
});

test('velocity maps to the existing audible volume range', () => {
  assert.equal(run('midiVelocityToVolume(0)'), 1);
  assert.equal(run('midiVelocityToVolume(127)'), 1);
  assert.equal(run('midiVelocityToVolume(200)'), 1);
  assert.equal(run('midiVelocityToVolume(NaN)'), 1);
  const soft = run('midiVelocityToVolume(1)');
  assert.ok(soft > 0.25 && soft < 0.27, String(soft));
  const mid = run('midiVelocityToVolume(64)');
  assert.ok(mid > 0.6 && mid < 0.65, String(mid));
});

test('stuck-note guard sweeps, releases all and clears state', () => {
  const out = run(`(()=>{
    const released=[];
    const guard=createStuckNoteGuard();
    // Rebind the release target through a stub via message flow is covered
    // elsewhere; here exercise the map semantics directly.
    guard.noteOn('C4', 0); guard.noteOn('D4', 0); guard.noteOff('D4');
    const afterOff=guard.size();
    guard.sweep(5000);
    const afterSweepKeep=guard.size();
    guard.sweep(10001);
    const afterSweepRelease=guard.size();
    guard.noteOn('E4', 0);
    guard.releaseAll();
    return JSON.stringify({afterOff,afterSweepKeep,afterSweepRelease,final:guard.size()});
  })()`);
  const x = JSON.parse(out);
  assert.equal(x.afterOff, 1);
  assert.equal(x.afterSweepKeep, 1);
  assert.equal(x.afterSweepRelease, 0);
  assert.equal(x.final, 0);
});

test('MIDI messages route to the same held-voice and practice handlers', () => {
  calls.start.length = 0; calls.release.length = 0; calls.trigger.length = 0;
  run('midiBridge={access:{onstatechange:null},inputs:new Set(),guard:createStuckNoteGuard()}');
  run('handleMidiMessage({data:[0x90,60,100]},midiBridge.guard)');
  assert.deepEqual(calls.start, ['C4']);
  assert.deepEqual(calls.trigger, ['C4']);
  run('handleMidiMessage({data:[0x80,60,0]},midiBridge.guard)');
  assert.deepEqual(calls.release, ['C4']);
  calls.start.length = 0; calls.trigger.length = 0; calls.release.length = 0;
  // Velocity-zero note-on is a note-off.
  run('handleMidiMessage({data:[0x90,62,0]},midiBridge.guard)');
  assert.deepEqual(calls.release, ['D4']);
  assert.deepEqual(calls.start, []);
  // Out-of-range and non-note messages are ignored.
  run('handleMidiMessage({data:[0x90,0,100]},midiBridge.guard)');
  run('handleMidiMessage({data:[0xC0,60]},midiBridge.guard)');
  run('handleMidiMessage({data:[0x90,60]},midiBridge.guard)');
  assert.deepEqual(calls.start, []);
  assert.deepEqual(calls.trigger, []);
});

test('repeated note-ons retrigger and one note-off releases once', () => {
  calls.start.length = 0; calls.release.length = 0; calls.trigger.length = 0;
  run('midiBridge={access:{onstatechange:null},inputs:new Set(),guard:createStuckNoteGuard()}');
  run('handleMidiMessage({data:[0x90,60,100]},midiBridge.guard)');
  run('handleMidiMessage({data:[0x90,60,80]},midiBridge.guard)');
  assert.deepEqual(calls.start, ['C4', 'C4']);
  assert.equal(run('midiBridge.guard.size()'), 1);
  run('handleMidiMessage({data:[0x80,60,0]},midiBridge.guard)');
  assert.deepEqual(calls.release, ['C4']);
  assert.equal(run('midiBridge.guard.size()'), 0);
});

test('permission denial and unsupported browsers degrade without throwing', async () => {
  const denied = new vm.Script('connectMidiBridge()', {filename: 'denied.vm.js'});
  const deniedContext = vm.createContext({
    ui: {},
    Date,
    navigator: {requestMIDIAccess: () => Promise.reject(new Error('denied'))},
    showToast: () => {},
    t: (k) => k,
    refreshLessonPianoMount: () => {}
  });
  vm.runInContext(slice, deniedContext);
  const result = await vm.runInContext('connectMidiBridge()', deniedContext);
  assert.equal(result, false);
  assert.equal(vm.runInContext('ui.midiConnected', deniedContext), false);
  assert.equal(vm.runInContext('ui.midiError', deniedContext), true);
  assert.equal(vm.runInContext('midiBridge', deniedContext), null);
});

test('the capability check hides the affordance when the API is missing', () => {
  assert.equal(run('midiSupported()'), false);
  assert.equal(run('renderMidiToggleHtml()'), '');
});
