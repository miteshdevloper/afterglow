import assert from 'node:assert/strict';
import { chromium } from 'playwright';

// Run against a built UI served by `node server/index.js`.
const browser = await chromium.launch({ headless: true });
const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
const ids = ['abcdefghijk', 'lmnopqrstuv'];
const local = ['local-0123456789abcdef01234567', 'local-0123456789abcdef01234568'];
const tracks = ids.map((id, index) => ({ id, title: `Offline song ${index + 1}`, artist: 'Tester', duration: 0, thumbnail: '' }));
const localTracks = tracks.map((track, index) => ({ ...track, id: local[index], youtubeId: track.id }));
const playlist = { id: 'playlist-test', name: 'Offline mix', tracks };
// 2 s mono PCM, 44.1 kHz; WebView/Chrome can play the same byte-range source.
const samples = 88200;
const wav = Buffer.alloc(44 + samples * 2);
wav.write('RIFF', 0); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8);
wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
wav.writeUInt32LE(44100, 24); wav.writeUInt32LE(88200, 28);
wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
wav.write('data', 36); wav.writeUInt32LE(samples * 2, 40);
let streamRequests = 0;
const localRequests = [];
await page.route('**/api/**', async route => {
  const url = new URL(route.request().url());
  const path = url.pathname;
  if (path === '/api/local') return route.fulfill({ json: { tracks: localTracks, folder: 'Test music' } });
  if (path === '/api/playlists') return route.fulfill({ json: { playlists: [playlist] } });
  if (path.startsWith('/api/local/')) {
    localRequests.push(path);
    return route.fulfill({ status: 200, contentType: 'audio/wav', body: wav });
  }
  if (path.startsWith('/api/stream/')) {
    streamRequests++;
    return route.fulfill({ status: 404, body: 'Unexpected remote request' });
  }
  if (path.startsWith('/api/recommendations')) return route.fulfill({ json: { tracks: [] } });
  if (path.startsWith('/api/prefetch')) return route.fulfill({ json: { ok: true } });
  return route.continue();
});
const errors = [];
page.on('pageerror', error => errors.push(error.message));
try {
  await page.goto(process.env.TEST_URL || 'http://127.0.0.1:4173', { waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: 'More actions for Blinding Lights' }).click();
  await page.getByRole('dialog', { name: 'Actions for Blinding Lights' }).getByRole('button', { name: 'Add to favorites' }).click();
  await page.locator('.mobile-tabs').getByRole('button', { name: 'Liked' }).click();
  await page.getByRole('button', { name: 'Play Blinding Lights by The Weeknd' }).waitFor();
  await page.locator('.mobile-tabs').getByRole('button', { name: 'Playlists' }).click();
  await page.getByRole('button', { name: 'Open Offline mix' }).click();
  await page.getByRole('button', { name: 'More actions for Offline song 1' }).click();
  await page.getByRole('dialog', { name: 'Actions for Offline song 1' }).getByRole('button', { name: 'Remove from playlist' }).waitFor();
  await page.getByRole('dialog', { name: 'Actions for Offline song 1' }).getByRole('button', { name: 'Cancel' }).click();
  await page.getByRole('button', { name: 'Play playlist in order' }).click();
  await page.waitForFunction(id => [...document.querySelectorAll('audio')]
    .some(audio => audio.currentSrc.includes(id) && !audio.paused && audio.currentTime > 0), local[1], { timeout: 12000 });
  assert(localRequests.some(path => path.endsWith(local[0])), 'first song must use its offline file');
  assert(localRequests.some(path => path.endsWith(local[1])), 'next song must auto-advance to the next offline file');
  assert.equal(streamRequests, 0, 'no YouTube stream when local files exist');
  assert.equal(errors.length, 0, errors.join('\n'));
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
  assert.equal(overflow, false, 'mobile playlist should not overflow horizontally');
  await page.getByRole('button', { name: 'Open full-screen player' }).click();
  await page.getByRole('group', { name: 'Player controls' }).getByRole('button', { name: /^(Play|Pause)$/ }).waitFor();
  await page.getByRole('group', { name: 'Player controls' }).getByRole('button', { name: 'Close player' }).click();
  await page.getByRole('group', { name: 'Player controls' }).waitFor({ state: 'hidden' });
  console.log('PASS: steel song picker actions, mobile offline playlist, player controls, no horizontal overflow or page errors');
} catch (error) {
  console.error('UI state:', await page.locator('.track-row').allTextContents(),
    'audio:', await page.locator('audio').evaluateAll(nodes => nodes.map(node =>
      ({ src: node.currentSrc, paused: node.paused, readyState: node.readyState, error: node.error?.message, time: node.currentTime }))),
    'local requests:', localRequests, 'stream requests:', streamRequests, 'page errors:', errors);
  throw error;
} finally {
  await browser.close();
}
