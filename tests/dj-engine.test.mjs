import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import ts from 'typescript';

// Keep the engine's browser implementation under test without a DOM dependency.
const source = await readFile(new URL('../src/dj-engine.ts', import.meta.url), 'utf8');
const compiled = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText;
const { DjEngine } = await import(`data:text/javascript;base64,${Buffer.from(compiled).toString('base64')}`);

class Deck extends EventTarget {
  paused = true;
  readyState = 0;
  duration = 100;
  currentTime = 0;
  volume = 1;
  preload = '';
  src = '';
  loadCount = 0;
  load() { this.loadCount++; this.readyState = this.src ? 4 : 0; if (this.src) queueMicrotask(() => this.dispatchEvent(new Event('canplay'))); }
  removeAttribute(key) { if (key === 'src') this.src = ''; }
  async play() { this.paused = false; this.dispatchEvent(new Event('play')); }
  pause() { this.paused = true; this.dispatchEvent(new Event('pause')); }
}

class AudioContextFake {
  state = 'running';
  gains = [];
  createAnalyser() { return { fftSize: 0, smoothingTimeConstant: 0, frequencyBinCount: 128, connect() {} }; }
  createGain() { const gain = { gain: { value: 0 }, connect() {} }; this.gains.push(gain); return gain; }
  createMediaElementSource() { return { connect() {} }; }
  async resume() {}
  async close() {}
}

function setup() {
  const decks = [new Deck(), new Deck()];
  const switches = [];
  let settled = 0;
  let ends = 0;
  const engine = new DjEngine(decks, {
    switched: id => switches.push(id),
    settled: () => { settled++; },
    ready() {}, time() {}, playing() {}, blocked() {},
    ended: () => { ends++; }, error() { throw new Error('Unexpected deck error'); }
  });
  return { decks, switches, engine, get settled() { return settled; }, get ends() { return ends; } };
}

test('two decks overlap once, hand off once, and retire the outgoing deck', async () => {
  const original = globalThis.AudioContext;
  const raf = globalThis.requestAnimationFrame;
  const caf = globalThis.cancelAnimationFrame;
  globalThis.AudioContext = AudioContextFake;
  globalThis.requestAnimationFrame = callback => setTimeout(() => callback(performance.now()), 16);
  globalThis.cancelAnimationFrame = clearTimeout;
  try {
    const state = setup();
    const { engine, decks, switches } = state;
    engine.configure(true, 3, 0.75);
    engine.enableAudio();
    engine.load('first-song', true);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(engine.trackId, 'first-song');
    assert.equal(engine.isPlaying, true);
    engine.preload('second-song');
    decks[0].currentTime = 98;
    decks[0].dispatchEvent(new Event('timeupdate'));
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(switches, ['second-song']);
    assert.equal(engine.trackId, 'second-song');
    assert.equal(decks[0].paused, false, 'outgoing audio overlaps during fade');
    assert.equal(decks[1].paused, false);
    decks[0].dispatchEvent(new Event('ended'));
    assert.equal(state.ends, 0, 'outgoing deck never advances playlist twice');
    engine.configure(false, 3, 0.75);
    assert.equal(state.settled, 1);
    assert.equal(decks[0].paused, true);
    assert.equal(decks[0].src, '');
    assert.equal(engine.trackId, 'second-song');
    engine.dispose();
  } finally {
    globalThis.AudioContext = original;
    globalThis.requestAnimationFrame = raf;
    globalThis.cancelAnimationFrame = caf;
  }
});

test('ordinary playback stays audible when Web Audio is unavailable', async () => {
  const original = globalThis.AudioContext;
  globalThis.AudioContext = class { constructor() { throw new Error('AudioContext unavailable'); } };
  try {
    const { engine, decks } = setup();
    engine.configure(true, 6, 0.6);
    engine.load('local-123', true);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(engine.isPlaying, true);
    assert.equal(decks[0].volume, 0.6);
    engine.preload('next-song');
    decks[0].currentTime = 99;
    decks[0].dispatchEvent(new Event('timeupdate'));
    assert.equal(engine.trackId, 'local-123', 'no unsafe fade without Web Audio');
    engine.dispose();
  } finally {
    globalThis.AudioContext = original;
  }
});

test('downloaded YouTube playlist references play from the local library', async () => {
  const { engine, decks } = setup();
  const youtubeId = 'abcdefghijk';
  const localId = 'local-0123456789abcdef01234567';
  engine.setDownloadedTracks([{ id: localId, youtubeId }]);
  assert.equal(engine.isDownloaded(youtubeId), true);
  engine.load(youtubeId, false);
  assert.equal(engine.trackId, youtubeId, 'playlist keeps its original track identity and order');
  assert.equal(decks[0].src, `/api/local/${localId}`);
  assert.equal(engine.isUsingDownloadedCopy, true);
  engine.dropDownloaded(youtubeId);
  engine.load(youtubeId, false);
  assert.equal(decks[0].src, `/api/stream/${youtubeId}`, 'broken local copy can fall back online');
  engine.dispose();
});

test('ordinary playback reuses a ready next deck without requesting its audio again', async () => {
  const { engine, decks, switches } = setup();
  engine.configure(false, 6, 0.7);
  engine.load('abcdefghijk', true);
  await new Promise(resolve => setImmediate(resolve));
  engine.preload('lmnopqrstuv');
  const loads = decks[1].loadCount;
  assert.equal(decks[1].src, '/api/stream/lmnopqrstuv');
  engine.load('lmnopqrstuv', true, true);
  assert.equal(engine.trackId, 'lmnopqrstuv');
  assert.deepEqual(switches, ['lmnopqrstuv']);
  assert.equal(decks[1].loadCount, loads, 'do not reload prebuffered next song');
  assert.equal(engine.isPlaying, true);
  assert.equal(decks[1].volume, 0.7);
  engine.dispose();
});

test('a completed local playlist track advances to the next downloaded song', async () => {
  const decks = [new Deck(), new Deck()];
  const playlist = ['abcdefghijk', 'lmnopqrstuv'];
  const mapped = [
    { id: 'local-0123456789abcdef01234567', youtubeId: playlist[0] },
    { id: 'local-0123456789abcdef01234568', youtubeId: playlist[1] }
  ];
  let next = 0;
  // Real app consumes its ordered source in the ended callback.
  const fresh = new DjEngine(decks, {
    switched() {}, settled() {}, ready() {}, time() {}, playing() {}, blocked() {},
    error() { throw new Error('Unexpected offline error'); },
    ended() { next++; if (next < playlist.length) fresh.load(playlist[next], true); }
  });
  fresh.setDownloadedTracks(mapped);
  fresh.load(playlist[0], true);
  await new Promise(resolve => setImmediate(resolve));
  decks[0].dispatchEvent(new Event('ended'));
  assert.equal(next, 1);
  assert.equal(fresh.trackId, playlist[1]);
  assert.equal(decks[0].src, `/api/local/${mapped[1].id}`);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(fresh.isPlaying, true);
  fresh.dispose();
});
