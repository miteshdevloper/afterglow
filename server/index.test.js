import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import express from 'express';
import { createPrefetchQueue, likelyPrefetchIds, migrateLegacyAudio, recommendTracks, relayAudio } from './index.js';

async function serve(app) {
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  };
}

test('copies nested legacy files without altering old or existing bytes, and retries idempotently', async () => {
  const temp = await mkdtemp(path.join(tmpdir(), 'afterglow-migration-'));
  const old = path.join(temp, 'project', 'after glow audio');
  const current = path.join(temp, 'Music', 'after glow audio');
  try {
    await mkdir(path.join(old, 'Albums'), { recursive: true });
    await mkdir(path.join(current, 'Albums'), { recursive: true });
    await writeFile(path.join(old, 'Albums', 'shared.mp3'), Buffer.from([0, 1, 2, 255]));
    await writeFile(path.join(old, 'Albums', 'other.flac'), 'legacy track');
    await writeFile(path.join(current, 'Albums', 'shared.mp3'), 'preexisting audio');
    await migrateLegacyAudio(old, current);
    assert.deepEqual(await readFile(path.join(old, 'Albums', 'shared.mp3')), Buffer.from([0, 1, 2, 255]));
    assert.equal(await readFile(path.join(old, 'Albums', 'other.flac'), 'utf8'), 'legacy track');
    assert.equal(await readFile(path.join(current, 'Albums', 'shared.mp3'), 'utf8'), 'preexisting audio');
    assert.deepEqual(await readFile(path.join(current, 'Albums', 'shared-legacy-1.mp3')), Buffer.from([0, 1, 2, 255]));
    assert.equal(await readFile(path.join(current, 'Albums', 'other.flac'), 'utf8'), 'legacy track');
    await migrateLegacyAudio(old, current);
    assert.deepEqual((await readdir(path.join(current, 'Albums'))).sort(), ['other.flac', 'shared-legacy-1.mp3', 'shared.mp3']);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

test('a conflicting destination folder is preserved and migration uses a sibling', async () => {
  const temp = await mkdtemp(path.join(tmpdir(), 'afterglow-migration-'));
  try {
    const old = path.join(temp, 'old');
    const current = path.join(temp, 'new');
    await mkdir(path.join(old, 'mix'), { recursive: true });
    await mkdir(current);
    await writeFile(path.join(old, 'mix', 'song.wav'), 'old audio');
    await writeFile(path.join(current, 'mix'), 'existing file');
    await migrateLegacyAudio(old, current);
    await migrateLegacyAudio(old, current);
    assert.equal(await readFile(path.join(current, 'mix'), 'utf8'), 'existing file');
    assert.equal(await readFile(path.join(current, 'mix-legacy-1', 'song.wav'), 'utf8'), 'old audio');
    assert.deepEqual((await readdir(current)).sort(), ['mix', 'mix-legacy-1']);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

test('missing legacy library leaves the canonical library ready', async () => {
  const temp = await mkdtemp(path.join(tmpdir(), 'afterglow-migration-'));
  try {
    const current = path.join(temp, 'Music', 'after glow audio');
    await migrateLegacyAudio(path.join(temp, 'missing'), current);
    assert.deepEqual(await readdir(current), []);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

test('a new app version does not change audio already in the durable library', async () => {
  const temp = await mkdtemp(path.join(tmpdir(), 'afterglow-update-'));
  try {
    const music = path.join(temp, 'Music', 'after glow audio');
    const oldApp = path.join(temp, 'app-v1', 'after glow audio');
    const newApp = path.join(temp, 'app-v2', 'after glow audio');
    await mkdir(music, { recursive: true });
    await mkdir(oldApp, { recursive: true });
    await mkdir(newApp, { recursive: true });
    const preserved = Buffer.from([0x52, 0x49, 0x46, 0x46, 0xff, 0x80]);
    await writeFile(path.join(music, 'my-downloaded-song.wav'), preserved);
    await writeFile(path.join(newApp, 'other-song.wav'), 'new version media');
    await migrateLegacyAudio(oldApp, music);
    await migrateLegacyAudio(newApp, music);
    assert.deepEqual(await readFile(path.join(music, 'my-downloaded-song.wav')), preserved);
    assert.equal(await readFile(path.join(music, 'other-song.wav'), 'utf8'), 'new version media');
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

test('playlists survive a new app instance, GET is read-only, and audio is never modified', async () => {
  const temp = await mkdtemp(path.join(tmpdir(), 'afterglow-playlists-'));
  const priorPlaylistFile = process.env.AFTER_GLOW_PLAYLISTS_FILE;
  const priorAudioDir = process.env.AFTER_GLOW_AUDIO_DIR;
  const dataFile = path.join(temp, 'appdata', 'After Glow', 'playlists.json');
  const audioDir = path.join(temp, 'Music', 'after glow audio');
  let server;
  try {
    process.env.AFTER_GLOW_PLAYLISTS_FILE = dataFile;
    process.env.AFTER_GLOW_AUDIO_DIR = audioDir;
    await mkdir(audioDir, { recursive: true });
    const audio = Buffer.from([0, 255, 17, 91]);
    await writeFile(path.join(audioDir, 'a.wav'), audio);
    server = await serve((await import(`./index.js?instance=${Math.random()}`)).app);
    const get = () => fetch(`${server.url}/api/playlists`);
    assert.deepEqual(await (await get()).json(), { playlists: [] });
    assert.rejects(readFile(dataFile), { code: 'ENOENT' });
    const playlists = [{ id: 'road-trip_1', name: 'Road trip', tracks: [
      { id: 'dQw4w9WgXcQ', title: 'Song', artist: 'Artist', duration: 213, thumbnail: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg' },
      { id: 'local-0123456789abcdef01234567', title: 'Offline', artist: 'Your library', duration: 0, thumbnail: '' }
    ] }];
    const put = await fetch(`${server.url}/api/playlists`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ playlists })
    });
    assert.equal(put.status, 200);
    assert.deepEqual(await put.json(), { playlists });
    await server.close();
    server = await serve((await import(`./index.js?instance=${Math.random()}`)).app);
    const before = await readFile(dataFile);
    assert.deepEqual(await (await get()).json(), { playlists });
    assert.deepEqual(await readFile(dataFile), before);
    assert.deepEqual(await readFile(path.join(audioDir, 'a.wav')), audio);
    const local = await (await fetch(`${server.url}/api/local`)).json();
    assert.equal(local.tracks.length, 1);
    assert.ok(!Number.isNaN(Date.parse(local.tracks[0].modifiedAt)));
    assert.match(local.tracks[0].id, /^local-[a-f0-9]{24}$/);
    assert.equal((await (await fetch(`${server.url}/api/local`)).json()).tracks[0].id, local.tracks[0].id);
  } finally {
    if (server) await server.close();
    if (priorPlaylistFile === undefined) delete process.env.AFTER_GLOW_PLAYLISTS_FILE;
    else process.env.AFTER_GLOW_PLAYLISTS_FILE = priorPlaylistFile;
    if (priorAudioDir === undefined) delete process.env.AFTER_GLOW_AUDIO_DIR;
    else process.env.AFTER_GLOW_AUDIO_DIR = priorAudioDir;
    await rm(temp, { recursive: true, force: true });
  }
});

test('invalid playlists and malformed JSON fail without replacing stored data', async () => {
  const temp = await mkdtemp(path.join(tmpdir(), 'afterglow-invalid-'));
  const previous = process.env.AFTER_GLOW_PLAYLISTS_FILE;
  let server;
  try {
    process.env.AFTER_GLOW_PLAYLISTS_FILE = path.join(temp, 'playlists.json');
    server = await serve((await import(`./index.js?instance=${Math.random()}`)).app);
    const put = async value => fetch(`${server.url}/api/playlists`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value)
    });
    assert.equal((await put({ playlists: [] })).status, 200);
    const initial = await readFile(process.env.AFTER_GLOW_PLAYLISTS_FILE);
    const track = { id: 'dQw4w9WgXcQ', title: 'Song', artist: 'Artist', duration: 12, thumbnail: '' };
    for (const value of [
      { playlists: [], surprise: true }, { playlists: Array.from({ length: 101 }, (_, id) => ({ id: `p${id}`, name: 'x', tracks: [] })) },
      { playlists: [{ id: 'x', name: 'x', tracks: Array(501).fill(track) }] },
      { playlists: [{ id: 'x', name: 'x', tracks: [{ ...track, id: 'invalid' }] }] },
      { playlists: [{ id: 'x', name: 'x', tracks: [{ ...track, extra: true }] }] },
      { playlists: [{ id: 'x', name: 'x', tracks: [{ ...track, thumbnail: 'http://localhost/private' }] }] }
    ]) {
      const response = await put(value);
      assert.equal(response.status, 400);
      assert.equal(typeof (await response.json()).error, 'string');
      assert.deepEqual(await readFile(process.env.AFTER_GLOW_PLAYLISTS_FILE), initial);
    }
    const malformed = await fetch(`${server.url}/api/playlists`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: '{"playlists":'
    });
    assert.equal(malformed.status, 400);
    assert.equal(typeof (await malformed.json()).error, 'string');
    assert.deepEqual(await readFile(process.env.AFTER_GLOW_PLAYLISTS_FILE), initial);
    assert.equal((await fetch(`${server.url}/api/artwork/not-valid`)).status, 400);
    await writeFile(process.env.AFTER_GLOW_PLAYLISTS_FILE, '{broken');
    const corrupt = await fetch(`${server.url}/api/playlists`);
    assert.equal(corrupt.status, 500);
    assert.equal(typeof (await corrupt.json()).error, 'string');
    assert.equal((await put({ playlists: [] })).status, 500);
    assert.equal(await readFile(process.env.AFTER_GLOW_PLAYLISTS_FILE, 'utf8'), '{broken');
  } finally {
    if (server) await server.close();
    if (previous === undefined) delete process.env.AFTER_GLOW_PLAYLISTS_FILE;
    else process.env.AFTER_GLOW_PLAYLISTS_FILE = previous;
    await rm(temp, { recursive: true, force: true });
  }
});

test('artwork fetches only the fixed YouTube thumbnail URL and limits its size', async () => {
  const server = await serve((await import(`./index.js?instance=${Math.random()}`)).app);
  const originalFetch = globalThis.fetch;
  let requested;
  try {
    globalThis.fetch = async url => {
      requested = url;
      return new Response(Buffer.from([255, 216, 255, 217]), {
        headers: { 'Content-Type': 'image/jpeg' }
      });
    };
    const image = await originalFetch(`${server.url}/api/artwork/dQw4w9WgXcQ`);
    assert.equal(image.status, 200);
    assert.equal(image.headers.get('content-type'), 'image/jpeg');
    assert.match(image.headers.get('cache-control'), /max-age=86400/);
    assert.deepEqual(Buffer.from(await image.arrayBuffer()), Buffer.from([255, 216, 255, 217]));
    assert.equal(requested, 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg');
    requested = undefined;
    assert.equal((await originalFetch(`${server.url}/api/artwork/%2f%2flocalhost`)).status, 400);
    assert.equal(requested, undefined);
    globalThis.fetch = async () => new Response(Buffer.alloc(2 * 1024 * 1024 + 1), {
      headers: { 'Content-Type': 'image/jpeg' }
    });
    const oversized = await originalFetch(`${server.url}/api/artwork/dQw4w9WgXcQ`);
    assert.equal(oversized.status, 502);
    assert.equal(typeof (await oversized.json()).error, 'string');
  } finally {
    globalThis.fetch = originalFetch;
    await server.close();
  }
});

test('recommendations use contextual searches, exclude seed and duplicates, validate IDs, and cap at eight', async () => {
  const seed = 'seedseed123';
  const ids = Array.from({ length: 12 }, (_, n) => `track${String(n).padStart(6, '0')}`);
  const queries = [];
  const tracks = await recommendTracks(seed, 'Artist', 'Title', async query => {
    queries.push(query);
    return query.includes('like Title')
      ? [{ id: seed }, { id: 'bad/url' }, null, ...ids.slice(0, 3).map(id => ({ id, title: id, channel: 'Artist', duration: 30 }))]
      : [null, { id: ids[1] }, ...ids.slice(3).map(id => ({ id, title: id }))];
  });
  assert.deepEqual(queries, ['Artist songs like Title', 'Artist similar songs']);
  assert.equal(tracks.length, 8);
  assert.equal(new Set(tracks.map(track => track.id)).size, 8);
  assert.ok(tracks.every(track => Object.keys(track).sort().join() === 'artist,duration,id,thumbnail,title'));
  assert.equal(tracks[0].artist, 'Artist');
  assert.deepEqual((await recommendTracks('local-0123456789abcdef01234567', 'Artist', 'Title',
    async () => [{ id: seed }, { id: ids[0] }], seed)).map(track => track.id), [ids[0]]);
});

test('recommendation and prefetch endpoints reject invalid IDs before any yt-dlp work', async () => {
  const instance = await serve((await import(`./index.js?instance=${Math.random()}`)).app);
  try {
    assert.equal((await fetch(`${instance.url}/api/recommendations?seed=https%3A%2F%2Fevil.example&artist=x&title=y`)).status, 400);
    assert.equal((await fetch(`${instance.url}/api/recommendations?seed=local-0123456789abcdef01234567`)).status, 404);
    assert.equal((await fetch(`${instance.url}/api/prefetch/not-valid`, { method: 'POST' })).status, 400);
  } finally { await instance.close(); }
});

test('search prefetch selects only two distinct valid results in order', () => {
  assert.deepEqual(likelyPrefetchIds([
    null, { id: 'invalid' }, { id: 'track000001' }, { id: 'track000001' },
    { id: 'track000002' }, { id: 'track000003' }
  ]), ['track000001', 'track000002']);
});

test('prefetch queue limits running work and pending IDs, deduplicates, and prioritizes manual requests', async () => {
  const started = [];
  const releases = new Map();
  const queue = createPrefetchQueue(id => {
    started.push(id);
    return new Promise(resolve => releases.set(id, resolve));
  }, { concurrency: 2, maxPending: 2 });
  const tick = () => new Promise(resolve => setImmediate(resolve));
  assert.equal(queue.enqueue('a'), true);
  assert.equal(queue.enqueue('b'), true);
  await tick();
  assert.deepEqual(started, ['a', 'b']);
  assert.equal(queue.enqueue('c'), true);
  assert.equal(queue.enqueue('c'), true);
  assert.equal(queue.enqueue('d'), true);
  assert.equal(queue.enqueue('e'), false);
  assert.equal(queue.enqueue('b'), true);
  releases.get('a')();
  await tick();
  assert.deepEqual(started, ['a', 'b', 'c']);
  assert.equal(queue.enqueue('e', true), true);
  releases.get('b')();
  await tick();
  assert.deepEqual(started, ['a', 'b', 'c', 'e']);
  releases.get('c')();
  await tick();
  assert.deepEqual(started, ['a', 'b', 'c', 'e', 'd']);
  releases.get('e')();
  releases.get('d')();
  await tick();
  assert.equal(queue.enqueue('a'), true);
  await tick();
  releases.get('a')();
  await tick();
});

test('stream and download report resolver cache status and upstream header latency, including retries and errors', async () => {
  const testApp = express();
  const calls = [];
  testApp.get('/stream/:id', (req, res) => {
    void relayAudio(req, res, false, async (_id, refresh) => {
      calls.push(`resolve:${Boolean(refresh)}`);
      return { url: refresh ? 'https://media.example/fresh' : 'https://media.example/old' };
    }, async (url, options) => {
      calls.push(`${url}:${options.headers.Range}`);
      return url.endsWith('/old')
        ? new Response(null, { status: 403 })
        : new Response('audio', { status: 206, headers: { 'Content-Type': 'audio/mp4', 'Content-Range': 'bytes 0-4/5' } });
    });
  });
  testApp.get('/download/:id', (req, res) => {
    void relayAudio(req, res, true, async () => { throw new Error('resolver failed'); });
  });
  const instance = await serve(testApp);
  try {
    const stream = await fetch(`${instance.url}/stream/track000001`, { headers: { Range: 'bytes=0-4' } });
    assert.equal(stream.status, 206);
    assert.equal(await stream.text(), 'audio');
    assert.match(stream.headers.get('server-timing'), /^media-resolve;dur=\d+\.\d;desc="cache-miss", upstream-response;dur=\d+\.\d$/);
    assert.deepEqual(calls, [
      'resolve:false', 'https://media.example/old:bytes=0-4',
      'resolve:true', 'https://media.example/fresh:bytes=0-4'
    ]);
    const failed = await fetch(`${instance.url}/download/track000001`);
    assert.equal(failed.status, 502);
    assert.match(failed.headers.get('server-timing'), /media-resolve;dur=\d+\.\d;desc="cache-miss"/);
    assert.equal((await failed.json()).error, 'resolver failed');
  } finally { await instance.close(); }
});

test('local tracks expose filename YouTube IDs and repeated saves reuse existing audio', async () => {
  const temp = await mkdtemp(path.join(tmpdir(), 'afterglow-local-id-'));
  const previous = process.env.AFTER_GLOW_AUDIO_DIR;
  let instance;
  try {
    process.env.AFTER_GLOW_AUDIO_DIR = temp;
    const id = 'dQw4w9WgXcQ';
    const bytes = Buffer.from([0, 255, 12, 42]);
    await mkdir(path.join(temp, 'Album'));
    await writeFile(path.join(temp, 'Album', `Old title - yt-${id}.mp3`), bytes);
    await writeFile(path.join(temp, 'Imported.mp3'), bytes);
    await writeFile(path.join(temp, 'Near match - yt-short.mp3'), bytes);
    instance = await serve((await import(`./index.js?instance=${Math.random()}`)).app);
    const tracks = (await (await fetch(`${instance.url}/api/local`)).json()).tracks;
    const saved = tracks.find(track => track.youtubeId === id);
    assert.equal(saved.title, 'Old title');
    assert.equal(saved.artist, 'Album');
    assert.equal(tracks.find(track => track.title === 'Imported').youtubeId, null);
    assert.equal(tracks.find(track => track.title === 'Near match - yt-short').youtubeId, null);
    const response = await fetch(`${instance.url}/api/save/${id}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'A different title' })
    });
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).track, saved);
    assert.deepEqual(await readFile(path.join(temp, 'Album', `Old title - yt-${id}.mp3`)), bytes);
    assert.deepEqual((await readdir(temp)).sort(), ['Album', 'Imported.mp3', 'Near match - yt-short.mp3']);
  } finally {
    if (instance) await instance.close();
    if (previous === undefined) delete process.env.AFTER_GLOW_AUDIO_DIR;
    else process.env.AFTER_GLOW_AUDIO_DIR = previous;
    await rm(temp, { recursive: true, force: true });
  }
});
