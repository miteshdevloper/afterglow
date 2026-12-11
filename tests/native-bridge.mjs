import assert from 'node:assert/strict';
import { chromium } from 'playwright';

// Exercises the JavaScript side of the Android shell: playback state forwarded
// to the bridge, lock-screen commands routed back to the queue, and back
// handled by the page before the Activity leaves.
const browser = await chromium.launch({ headless: true });
const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
const local = ['local-0123456789abcdef01234567'];
const track = { id: local[0], title: 'Bridge song', artist: 'Tester', duration: 2, thumbnail: '', youtubeId: 'abcdefghijk' };
const samples = 88200;
const wav = Buffer.alloc(44 + samples * 2);
wav.write('RIFF', 0); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8);
wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
wav.writeUInt32LE(44100, 24); wav.writeUInt32LE(88200, 28);
wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
wav.write('data', 36); wav.writeUInt32LE(samples * 2, 40);
let streamRequests = 0;

await page.addInitScript(() => {
  window.__nativeCalls = [];
  window.AfterGlowNative = {
    update: json => window.__nativeCalls.push({ update: JSON.parse(json) }),
    haptic: kind => window.__nativeCalls.push({ haptic: kind }),
    keepAwake: awake => window.__nativeCalls.push({ keepAwake: awake })
  };
});

await page.route('**/api/**', async route => {
  const path = new URL(route.request().url()).pathname;
  if (path === '/api/local') return route.fulfill({ json: { tracks: [track], folder: 'Test music' } });
  if (path === '/api/playlists') return route.fulfill({ json: { playlists: [] } });
  if (path.startsWith('/api/local/')) return route.fulfill({ status: 200, contentType: 'audio/wav', body: wav });
  if (path.startsWith('/api/stream/')) { streamRequests++; return route.fulfill({ status: 404, body: 'Unexpected stream' }); }
  if (path.startsWith('/api/recommendations')) return route.fulfill({ json: { tracks: [] } });
  if (path.startsWith('/api/prefetch')) return route.fulfill({ json: { ok: true } });
  return route.continue();
});

try {
  await page.goto(process.env.TEST_URL || 'http://127.0.0.1:4173', { waitUntil: 'domcontentloaded' });
  await page.locator('.mobile-tabs').getByRole('button', { name: 'Local' }).click();
  await page.getByRole('button', { name: 'List view' }).click();
  await page.locator('.track-row .row-main').first().click();
  await page.waitForFunction(() => window.__nativeCalls.some(call =>
    call.update && call.update.playing && call.update.id === 'local-0123456789abcdef01234567'), null, { timeout: 10000 });
  assert.equal(streamRequests, 0, 'downloaded audio must not hit the stream endpoint');

  const playing = await page.evaluate(() => window.__nativeCalls.filter(call => call.update).at(-1).update);
  assert.equal(playing.title, 'Bridge song');
  assert.equal(playing.artist, 'Tester');
  assert.equal(playing.artwork, '', 'local tracks have no remote artwork');
  assert.equal(playing.canPrev, true);

  await page.evaluate(() => window.__afterglowNative.command('pause'));
  await page.waitForFunction(() => [...document.querySelectorAll('audio')].every(audio => audio.paused));
  await page.evaluate(() => window.__afterglowNative.command('play'));
  await page.waitForFunction(() => [...document.querySelectorAll('audio')].some(audio => !audio.paused), null, { timeout: 5000 });
  await page.evaluate(() => window.__afterglowNative.command('seek', 1000));
  await page.waitForFunction(() => [...document.querySelectorAll('audio')].some(audio => Math.abs(audio.currentTime - 1) < 0.25), null, { timeout: 5000 });

  await page.evaluate(() => window.__afterglowNative.command('toggle'));
  await page.waitForFunction(() => window.__nativeCalls.some(call => call.haptic));

  await page.locator('.player-open').click();
  await page.waitForSelector('.mobile-now-playing');
  assert.equal(await page.evaluate(() => window.__afterglowBack()), true);
  await page.waitForFunction(() => !document.querySelector('.mobile-now-playing'));
  console.log('PASS: native bridge forwards playback state, routes media commands and closes the player on back');
} finally {
  await browser.close();
}
