import express from 'express';
import { spawn } from 'node:child_process';
import { createReadStream, createWriteStream } from 'node:fs';
import { promises as fs } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const legacyMusicDir = path.join(root, 'after glow audio');
const musicDir = path.resolve(process.env.AFTER_GLOW_AUDIO_DIR || path.join(homedir(), 'Music', 'after glow audio'));
const playlistsFile = path.resolve(process.env.AFTER_GLOW_PLAYLISTS_FILE || path.join(
  process.env.APPDATA || path.join(homedir(), 'AppData', 'Roaming'), 'After Glow', 'playlists.json'
));
const app = express();
const searches = new Map();
const recommendations = new Map();
const streams = new Map();
const resolving = new Map();
const saving = new Map();
const videoId = /^[\w-]{11}$/;
const port = Number(process.env.PORT || 4173);
const audioExt = /\.(mp3|m4a|aac|ogg|opus|wav|flac|webm)$/i;
const maxUpload = 250 * 1024 * 1024;

// A small shared queue prevents bursts of searches or explicit prefetch requests
// from launching one yt-dlp process per ID. The pending list is bounded too.
export function createPrefetchQueue(resolve, { concurrency = 2, maxPending = 12 } = {}) {
  const pending = [];
  const scheduled = new Set();
  let active = 0;
  function pump() {
    while (active < concurrency && pending.length) {
      const id = pending.shift();
      active++;
      Promise.resolve().then(() => resolve(id)).catch(() => {
        // Prefetch is best effort; playback will retry if resolution failed.
      }).finally(() => {
        active--;
        scheduled.delete(id);
        pump();
      });
    }
  }
  return {
    enqueue(id, priority = false) {
      if (scheduled.has(id)) return true;
      if (pending.length >= maxPending) return false;
      scheduled.add(id);
      if (priority) pending.unshift(id);
      else pending.push(id);
      pump();
      return true;
    }
  };
}

export function likelyPrefetchIds(tracks, limit = 2) {
  const ids = [];
  const seen = new Set();
  for (const track of tracks) {
    if (!videoId.test(track?.id) || seen.has(track.id)) continue;
    seen.add(track.id);
    ids.push(track.id);
    if (ids.length === limit) break;
  }
  return ids;
}

app.disable('x-powered-by');
app.use(express.json({ limit: '64mb' }));
// Always report malformed request bodies as JSON, like the other API errors.
app.use((error, _req, res, next) => {
  if (error instanceof SyntaxError && error.status === 400 && 'body' in error)
    return res.status(400).json({ error: 'Malformed JSON request.' });
  if (error.type === 'entity.too.large')
    return res.status(413).json({ error: 'Request body is too large.' });
  next(error);
});
async function sameFileContents(source, destination) {
  const [sourceStat, destinationStat] = await Promise.all([fs.stat(source), fs.lstat(destination)]);
  if (!sourceStat.isFile() || !destinationStat.isFile() || sourceStat.size !== destinationStat.size) return false;
  const digest = async file => {
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(file)) hash.update(chunk);
    return hash.digest('hex');
  };
  return (await digest(source)) === (await digest(destination));
}

async function ensureDirectory(folder) {
  const parent = path.dirname(folder);
  if (parent !== folder) await ensureDirectory(parent);
  else if ((await fs.stat(folder)).isDirectory()) return;
  else throw new Error(`Not a real directory: ${folder}`);
  try { await fs.mkdir(folder); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  if (!(await fs.stat(folder)).isDirectory()) throw new Error(`Not a real directory: ${folder}`);
}

// Copies rather than moves: even a failed or interrupted migration leaves the old library intact.
export async function migrateLegacyAudio(legacy = legacyMusicDir, canonical = musicDir) {
  await ensureDirectory(canonical);
  const legacyInfo = await fs.lstat(legacy).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!legacyInfo) return;
  if (legacyInfo.isSymbolicLink()) {
    if ((await fs.realpath(legacy)) === (await fs.realpath(canonical))) return;
    throw new Error(`Legacy audio path is a link to another location: ${legacy}`);
  }
  if (!legacyInfo.isDirectory()) throw new Error(`Legacy audio path is not a directory: ${legacy}`);
  const oldReal = await fs.realpath(legacy);
  const newReal = await fs.realpath(canonical);
  if (oldReal === newReal) return;
  const within = (parent, child) => {
    const relative = path.relative(parent, child);
    return relative && !relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative);
  };
  if (within(oldReal, newReal) || within(newReal, oldReal))
    throw new Error('Audio directory must not be inside the legacy audio directory (or vice versa).');

  async function walk(sourceFolder, destinationFolder) {
    for (const entry of await fs.readdir(sourceFolder, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      const source = path.join(sourceFolder, entry.name);
      const destination = path.join(destinationFolder, entry.name);
      if (entry.isDirectory()) {
        // A conflicting file in the target must never be replaced by a legacy folder.
        let folder = destination;
        let suffix = 0;
        while (true) {
          try {
            await ensureDirectory(folder);
            break;
          } catch (error) {
            if (error.code !== 'ENOTDIR' && !String(error.message).startsWith('Not a real directory:')) throw error;
            suffix++;
            folder = path.join(destinationFolder, `${entry.name}-legacy-${suffix}`);
          }
        }
        await walk(source, folder);
      } else if (entry.isFile()) {
        let candidate = destination;
        let suffix = 0;
        while (true) {
          try {
            await fs.copyFile(source, candidate, fs.constants.COPYFILE_EXCL);
            break;
          } catch (error) {
            if (error.code !== 'EEXIST') throw error;
            if (await sameFileContents(source, candidate)) break;
            // Preserve both versions, and reuse the same name on subsequent starts.
            const ext = path.extname(entry.name);
            suffix++;
            candidate = path.join(destinationFolder, `${path.basename(entry.name, ext)}-legacy-${suffix}${ext}`);
          }
        }
      }
    }
  }
  await walk(legacy, canonical);
}

function run(args, timeout = 45000) {
  return new Promise((resolve, reject) => {
    const child = spawn('yt-dlp', args, { windowsHide: true, cwd: root });
    let output = '';
    let errors = '';
    const timer = setTimeout(() => { child.kill(); reject(new Error('The request timed out. Try again.')); }, timeout);
    child.stdout.on('data', chunk => {
      output += chunk;
      if (output.length > 8_000_000) { child.kill(); reject(new Error('Response was too large.')); }
    });
    child.stderr.on('data', chunk => { errors = (errors + chunk).slice(-4000); });
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.on('close', code => {
      clearTimeout(timer);
      if (code === 0) resolve(output);
      else reject(new Error(errors.trim().split('\n').at(-1) || 'Could not access this video.'));
    });
  });
}

function song(entry) {
  return {
    id: entry.id,
    title: entry.title || 'Untitled track',
    artist: entry.channel || entry.uploader || 'Unknown artist',
    duration: Number(entry.duration) || 0,
    thumbnail: `https://i.ytimg.com/vi/${entry.id}/hqdefault.jpg`
  };
}

const localId = /^local-[a-f0-9]{24}$/;
const recommendationTTL = 10 * 60 * 1000;

// Search results are flat metadata only: never fetch or download their audio here.
export async function recommendTracks(seed, artist, title, search = async query => {
  const raw = await run(['--flat-playlist', '--dump-single-json', '--skip-download', '--no-warnings', `ytsearch14:${query}`], 60000);
  return JSON.parse(raw).entries || [];
}, excludedId = null) {
  const tracks = [];
  const seen = new Set([seed, excludedId]);
  for (const query of [`${artist} songs like ${title}`, `${artist} similar songs`]) {
    const entries = await search(query);
    for (const entry of entries) {
      if (!entry || typeof entry.id !== 'string' || !videoId.test(entry.id) || seen.has(entry.id)) continue;
      seen.add(entry.id);
      tracks.push(song(entry));
      if (tracks.length === 8) return tracks;
    }
  }
  return tracks;
}

function playlistError(message) {
  const error = new Error(message);
  error.code = 'INVALID_PLAYLISTS';
  return error;
}

function exactKeys(value, keys) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function validatePlaylists(value) {
  if (!exactKeys(value, ['playlists']) || !Array.isArray(value.playlists) || value.playlists.length > 100)
    throw playlistError('Expected {playlists} with at most 100 playlists.');
  const ids = new Set();
  for (const playlist of value.playlists) {
    if (!exactKeys(playlist, ['id', 'name', 'tracks']) ||
        typeof playlist.id !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(playlist.id) ||
        ids.has(playlist.id) || typeof playlist.name !== 'string' ||
        !playlist.name.trim() || playlist.name.length > 120 ||
        !Array.isArray(playlist.tracks) || playlist.tracks.length > 500)
      throw playlistError('Invalid playlist (id, name, tracks or duplicate id).');
    ids.add(playlist.id);
    for (const track of playlist.tracks) {
      if (!exactKeys(track, ['id', 'title', 'artist', 'duration', 'thumbnail']) ||
          typeof track.id !== 'string' || !(videoId.test(track.id) || /^local-[a-f0-9]{24}$/.test(track.id)) ||
          typeof track.title !== 'string' || track.title.length > 200 ||
          typeof track.artist !== 'string' || track.artist.length > 200 ||
          typeof track.duration !== 'number' || !Number.isFinite(track.duration) ||
          track.duration < 0 || track.duration > 604800 ||
          typeof track.thumbnail !== 'string' || track.thumbnail.length > 500 ||
          (track.thumbnail !== '' && !/^https:\/\/[^\s]+$/i.test(track.thumbnail)))
        throw playlistError('Invalid track (id, title, artist, duration or thumbnail).');
    }
  }
  return value;
}

async function readPlaylists() {
  let raw;
  try { raw = await fs.readFile(playlistsFile, 'utf8'); }
  catch (error) {
    if (error.code === 'ENOENT') return { playlists: [] };
    throw error;
  }
  try { return validatePlaylists(JSON.parse(raw)); }
  catch {
    throw playlistError('Stored playlists are invalid; the file was not changed.');
  }
}

async function writePlaylists(value) {
  // Never silently replace a corrupt or otherwise unreadable existing data file.
  await readPlaylists();
  await ensureDirectory(path.dirname(playlistsFile));
  const temporary = path.join(path.dirname(playlistsFile), `.playlists-${randomUUID()}.tmp`);
  try {
    const file = await fs.open(temporary, 'wx');
    try {
      await file.writeFile(JSON.stringify(value));
      await file.sync();
    } finally { await file.close(); }
    await fs.rename(temporary, playlistsFile);
  } finally { await fs.rm(temporary, { force: true }).catch(() => {}); }
}

let playlistWrites = Promise.resolve();
app.get('/api/playlists', async (_req, res) => {
  try {
    await playlistWrites;
    res.json(await readPlaylists());
  } catch (error) { res.status(500).json({ error: error.message }); }
});
app.put('/api/playlists', async (req, res) => {
  let value;
  try { value = validatePlaylists(req.body); }
  catch (error) { return res.status(400).json({ error: error.message }); }
  const write = playlistWrites.then(() => writePlaylists(value));
  playlistWrites = write.catch(() => {});
  try { await write; res.json(value); }
  catch (error) { res.status(500).json({ error: error.message }); }
});

app.get('/api/search', async (req, res) => {
  const q = String(req.query.q || '').trim().slice(0, 100);
  if (q.length < 2) return res.status(400).json({ error: 'Enter at least two characters.' });
  try {
    const cached = searches.get(q.toLowerCase());
    if (cached && Date.now() - cached.time < 600000) {
      res.json({ tracks: cached.tracks });
      prefetchSearchResults(cached.tracks);
      return;
    }
    const raw = await run(['--flat-playlist', '--dump-single-json', '--skip-download', '--no-warnings', `ytsearch18:${q}`], 60000);
    const tracks = JSON.parse(raw).entries.filter(entry => entry && videoId.test(entry.id)).map(song);
    searches.set(q.toLowerCase(), { time: Date.now(), tracks });
    if (searches.size > 100) searches.delete(searches.keys().next().value);
    res.json({ tracks });
    prefetchSearchResults(tracks);
  } catch (error) { res.status(502).json({ error: error.message }); }
});

app.get('/api/recommendations', async (req, res) => {
  const seed = String(req.query.seed || '');
  if (!videoId.test(seed) && !localId.test(seed))
    return res.status(400).json({ error: 'Invalid track ID.' });
  let artist = String(req.query.artist || '').trim().slice(0, 120);
  let title = String(req.query.title || '').trim().slice(0, 120);
  try {
    const local = localId.test(seed) ? (await localLibrary()).find(item => item.id === seed) : null;
    if (localId.test(seed) && !local) return res.status(404).json({ error: 'Seed track not found.' });
    if (!artist || !title) {
      const track = local || song(JSON.parse(await run(['--dump-single-json', '--skip-download', '--no-warnings', '--no-playlist',
          `https://www.youtube.com/watch?v=${seed}`], 60000)));
      artist ||= track.artist;
      title ||= track.title;
    }
    if (!artist || !title) return res.status(400).json({ error: 'Artist and title are required.' });
    const key = JSON.stringify([seed, artist.toLowerCase(), title.toLowerCase()]);
    const cached = recommendations.get(key);
    if (cached && Date.now() - cached.time < recommendationTTL) return res.json({ tracks: cached.tracks });
    const originalId = local?.name.match(/ - yt-([\w-]{11})\.[^.]+$/)?.[1];
    const tracks = await recommendTracks(seed, artist, title, undefined, originalId);
    recommendations.set(key, { time: Date.now(), tracks });
    if (recommendations.size > 100) recommendations.delete(recommendations.keys().next().value);
    res.json({ tracks });
  } catch (error) { res.status(502).json({ error: error.message || 'Recommendations unavailable.' }); }
});

app.get('/api/track/:id', async (req, res) => {
  if (!videoId.test(req.params.id)) return res.status(400).json({ error: 'Invalid video ID.' });
  try {
    const raw = await run(['--dump-single-json', '--skip-download', '--no-warnings', '--no-playlist', `https://www.youtube.com/watch?v=${req.params.id}`], 60000);
    res.json({ track: song(JSON.parse(raw)) });
  } catch (error) { res.status(502).json({ error: error.message }); }
});

app.get('/api/artwork/:id', async (req, res) => {
  if (!videoId.test(req.params.id)) return res.status(400).json({ error: 'Invalid video ID.' });
  try {
    const upstream = await fetch(`https://i.ytimg.com/vi/${req.params.id}/hqdefault.jpg`, {
      signal: AbortSignal.timeout(8000)
    });
    if (!upstream.ok || !upstream.body || !upstream.headers.get('content-type')?.toLowerCase().startsWith('image/jpeg'))
      return res.status(502).json({ error: 'Artwork unavailable.' });
    const maxArtwork = 2 * 1024 * 1024;
    if (Number(upstream.headers.get('content-length')) > maxArtwork)
      return res.status(502).json({ error: 'Artwork exceeds size limit.' });
    const chunks = [];
    let size = 0;
    for await (const chunk of upstream.body) {
      size += chunk.length;
      if (size > maxArtwork) {
        return res.status(502).json({ error: 'Artwork exceeds size limit.' });
      }
      chunks.push(chunk);
    }
    res.set({ 'Content-Type': 'image/jpeg', 'Cache-Control': 'public, max-age=86400' });
    res.send(Buffer.concat(chunks));
  } catch {
    res.status(502).json({ error: 'Artwork unavailable.' });
  }
});

async function localLibrary() {
  const found = [];
  async function walk(folder, relative = '') {
    const entries = await fs.readdir(folder, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const subpath = path.join(relative, entry.name);
      if (entry.isDirectory()) await walk(path.join(folder, entry.name), subpath);
      else if (entry.isFile() && audioExt.test(entry.name)) {
        const id = `local-${createHash('sha256').update(subpath.toLowerCase()).digest('hex').slice(0, 24)}`;
        const file = path.join(folder, entry.name);
        const stem = path.basename(entry.name, path.extname(entry.name));
        const youtubeId = stem.match(/ - yt-([A-Za-z0-9_-]{11})$/)?.[1] || null;
        found.push({
          id, file, name: entry.name,
          title: (youtubeId ? stem.slice(0, -` - yt-${youtubeId}`.length) : stem).replace(/_/g, ' '),
          youtubeId,
          artist: relative ? path.basename(relative) : 'Your library',
          duration: 0, thumbnail: '', modifiedAt: (await fs.stat(file)).mtime.toISOString()
        });
      }
    }
  }
  await walk(musicDir);
  return found.sort((a, b) => a.title.localeCompare(b.title));
}
function publicTrack({ file, name, ...track }) { return track; }
app.get('/api/local', async (_req, res) => {
  try { res.json({ tracks: (await localLibrary()).map(publicTrack), folder: musicDir }); }
  catch (error) { res.status(500).json({ error: error.message }); }
});
app.post('/api/local/upload', async (req, res) => {
  const name = path.basename(String(req.headers['x-filename'] || ''))
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/[. ]+$/, '').slice(0, 180);
  if (!name || !audioExt.test(name)) return res.status(400).json({ error: 'Choose an audio file (MP3, M4A, WAV, FLAC, OGG, AAC, OPUS or WEBM).' });
  if (Number(req.headers['content-length']) > maxUpload) return res.status(413).json({ error: 'Files must be smaller than 250 MB.' });
  const destination = path.join(musicDir, name);
  const temporary = path.join(musicDir, `.upload-${randomUUID()}`);
  let received = 0;
  const limiter = new Transform({
    transform(chunk, _encoding, callback) {
      received += chunk.length;
      callback(received > maxUpload ? new Error('Files must be smaller than 250 MB.') : null, chunk);
    }
  });
  try {
    if (await fs.stat(destination).then(() => true).catch(() => false))
      return res.status(409).json({ error: `${name} already exists in after glow audio.` });
    await pipeline(req, limiter, createWriteStream(temporary, { flags: 'wx' }));
    if (!received) throw new Error('The file was empty.');
    await fs.copyFile(temporary, destination, fs.constants.COPYFILE_EXCL);
    const track = (await localLibrary()).find(x => x.file === destination);
    res.status(201).json({ track: publicTrack(track) });
  } catch (error) {
    res.status(received > maxUpload ? 413 : 500).json({ error: error.message });
  } finally { await fs.rm(temporary, { force: true }).catch(() => {}); }
});
async function findLocal(req, res) {
  if (!/^local-[a-f0-9]{24}$/.test(req.params.id)) { res.status(400).json({ error: 'Invalid track ID.' }); return null; }
  const track = (await localLibrary()).find(x => x.id === req.params.id);
  if (!track) { res.status(404).json({ error: 'Track not found in after glow audio.' }); return null; }
  return track;
}
app.get('/api/local/:id', async (req, res) => {
  try {
    const track = await findLocal(req, res);
    if (!track) return;
    const size = (await fs.stat(track.file)).size;
    const ext = path.extname(track.file).toLowerCase();
    const mime = { '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.ogg': 'audio/ogg', '.opus': 'audio/ogg', '.wav': 'audio/wav', '.flac': 'audio/flac', '.webm': 'audio/webm' }[ext] || 'application/octet-stream';
    res.set({ 'Content-Type': mime, 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store' });
    const match = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
    if (match) {
      let start = match[1] ? Number(match[1]) : 0;
      let end = match[2] ? Number(match[2]) : size - 1;
      if (!match[1] && match[2]) { start = Math.max(0, size - Number(match[2])); end = size - 1; }
      if (start >= size || start > end) return res.status(416).set('Content-Range', `bytes */${size}`).end();
      end = Math.min(end, size - 1);
      res.status(206).set({ 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': end - start + 1 });
      createReadStream(track.file, { start, end }).pipe(res);
    } else {
      res.set('Content-Length', size);
      createReadStream(track.file).pipe(res);
    }
  } catch (error) { if (!res.headersSent) res.status(500).json({ error: error.message }); else res.end(); }
});
app.delete('/api/local/:id', async (req, res) => {
  try {
    const track = await findLocal(req, res);
    if (!track) return;
    await fs.unlink(track.file);
    res.json({ ok: true });
  } catch (error) { res.status(500).json({ error: error.message }); }
});

async function resolveAudio(id, refresh = false) {
  const cached = streams.get(id);
  if (!refresh && cached && cached.expires > Date.now() + 60000) return cached;
  if (resolving.has(id)) return resolving.get(id);
  const pending = (async () => {
    const url = (await run([
      '-g', '--no-playlist', '--no-warnings',
      '-f', 'bestaudio[ext=m4a]/bestaudio',
      `https://www.youtube.com/watch?v=${id}`
    ], 60000)).trim().split(/\r?\n/)[0];
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:') throw new Error('Invalid audio source.');
    const expire = Number(parsed.searchParams.get('expire')) * 1000;
    const result = { url, expires: Number.isFinite(expire) && expire > Date.now() ? expire : Date.now() + 15 * 60000 };
    streams.set(id, result);
    return result;
  })();
  resolving.set(id, pending);
  try { return await pending; } finally { resolving.delete(id); }
}

const prefetchQueue = createPrefetchQueue(id => resolveAudio(id));
function enqueuePrefetch(id, priority = false) {
  if (streams.get(id)?.expires > Date.now() + 60000) return true;
  return prefetchQueue.enqueue(id, priority);
}
function prefetchSearchResults(tracks) {
  for (const id of likelyPrefetchIds(tracks)) enqueuePrefetch(id);
}

app.post('/api/prefetch/:id', (req, res) => {
  const id = req.params.id;
  if (!videoId.test(id)) return res.status(400).json({ error: 'Invalid video ID.' });
  if (!enqueuePrefetch(id, true))
    return res.status(429).json({ error: 'Prefetch queue is full. Try again later.' });
  res.status(202).json({ ok: true });
});

// Durations measure time until upstream response headers, not the audio transfer.
export async function relayAudio(req, res, download = false, resolve = resolveAudio, requestUpstream = fetch) {
  const id = req.params.id;
  if (!videoId.test(id)) return res.status(400).json({ error: 'Invalid video ID.' });
  let cache = streams.get(id)?.expires > Date.now() + 60000 ? 'hit' : 'miss';
  let resolveMs = 0;
  let upstreamMs = 0;
  const timing = () => res.set('Server-Timing',
    `media-resolve;dur=${resolveMs.toFixed(1)};desc="cache-${cache}", upstream-response;dur=${upstreamMs.toFixed(1)}`);
  const resolveSource = async refresh => {
    if (refresh) cache = 'miss';
    const start = performance.now();
    try { return await resolve(id, refresh); }
    finally { resolveMs += performance.now() - start; }
  };
  const fetchSource = async (url, headers) => {
    const start = performance.now();
    try { return await requestUpstream(url, { headers }); }
    finally { upstreamMs += performance.now() - start; }
  };
  try {
    let source = await resolveSource(false);
    const headers = { 'User-Agent': 'Mozilla/5.0', ...(req.headers.range ? { Range: req.headers.range } : {}) };
    let upstream = await fetchSource(source.url, headers);
    if (upstream.status === 403 || upstream.status === 410) {
      await upstream.body?.cancel();
      source = await resolveSource(true);
      upstream = await fetchSource(source.url, headers);
    }
    timing();
    if (![200, 206, 416].includes(upstream.status) || !upstream.body)
      return res.status(502).json({ error: `Audio source returned ${upstream.status}. Try again.` });
    const mime = upstream.headers.get('content-type') || 'audio/mp4';
    const extension = mime.includes('webm') ? 'webm' : mime.includes('mpeg') ? 'mp3' : 'm4a';
    res.status(upstream.status);
    res.set('Content-Type', mime);
    res.set('Accept-Ranges', 'bytes');
    res.set('Cache-Control', 'no-store');
    for (const header of ['content-length', 'content-range']) {
      const value = upstream.headers.get(header);
      if (value) res.set(header, value);
    }
    if (download) res.set('Content-Disposition', `attachment; filename="afterglow-${id}.${extension}"`);
    const stream = Readable.fromWeb(upstream.body);
    res.on('close', () => stream.destroy());
    stream.on('error', () => { if (!res.headersSent) res.status(502); res.end(); });
    stream.pipe(res);
  } catch (error) {
    if (!res.headersSent) {
      timing();
      res.status(502).json({ error: error.message || 'Audio unavailable.' });
    }
    else res.end();
  }
}
app.get('/api/stream/:id', (req, res) => { void relayAudio(req, res); });
app.get('/api/download/:id', (req, res) => { void relayAudio(req, res, true); });
async function saveRangedAudio(url, temporary) {
  const headers = { 'User-Agent': 'Mozilla/5.0' };
  const probe = await fetch(url, { headers: { ...headers, Range: 'bytes=0-0' }, signal: AbortSignal.timeout(30000) });
  const size = Number(/\/(\d+)$/.exec(probe.headers.get('content-range') || '')?.[1]);
  await probe.body?.cancel();
  if (probe.status !== 206 || !Number.isSafeInteger(size) || size < 1 || size > 1024 * 1024 * 1024)
    throw new Error('Could not determine audio file size.');
  const file = await fs.open(temporary, 'wx');
  try {
    await file.truncate(size);
    const chunkSize = 512 * 1024;
    const count = Math.ceil(size / chunkSize);
    let index = 0;
    await Promise.all(Array.from({ length: Math.min(6, count) }, async () => {
      while (index < count) {
        const part = index++;
        const start = part * chunkSize;
        const end = Math.min(size - 1, start + chunkSize - 1);
        let lastError;
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            const response = await fetch(url, { headers: { ...headers, Range: `bytes=${start}-${end}` }, signal: AbortSignal.timeout(30000) });
            if (response.status !== 206) throw new Error(`Audio chunk returned ${response.status}.`);
            const bytes = Buffer.from(await response.arrayBuffer());
            if (bytes.length !== end - start + 1) throw new Error('Incomplete audio chunk.');
            await file.write(bytes, 0, bytes.length, start);
            lastError = null;
            break;
          } catch (error) { lastError = error; }
        }
        if (lastError) throw lastError;
      }
    }));
  } finally { await file.close(); }
}
app.post('/api/save/:id', async (req, res) => {
  const id = req.params.id;
  if (!videoId.test(id)) return res.status(400).json({ error: 'Invalid video ID.' });
  const name = String(req.body?.title || 'track').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/[. ]+$/, '').slice(0, 90) || 'track';
  if (!saving.has(id)) {
    const work = (async () => {
      const existing = (await localLibrary()).find(track => track.youtubeId === id);
      if (existing) return publicTrack(existing);
      let source = await resolveAudio(id);
      const url = new URL(source.url);
      const mime = decodeURIComponent(url.searchParams.get('mime') || '');
      const extension = mime.includes('webm') ? 'webm' : mime.includes('mpeg') ? 'mp3' : 'm4a';
      const file = path.join(musicDir, `${name} - yt-${id}.${extension}`);
      const temporary = path.join(musicDir, `.upload-${randomUUID()}`);
      try {
        try { await saveRangedAudio(source.url, temporary); }
        catch (error) {
          if (!String(error.message).includes('403')) throw error;
          await fs.rm(temporary, { force: true });
          source = await resolveAudio(id, true);
          await saveRangedAudio(source.url, temporary);
        }
        await fs.copyFile(temporary, file, fs.constants.COPYFILE_EXCL);
        return publicTrack((await localLibrary()).find(track => track.file === file));
      } finally { await fs.rm(temporary, { force: true }).catch(() => {}); }
    })();
    saving.set(id, work);
    work.finally(() => saving.delete(id)).catch(() => {});
  }
  try { res.json({ track: await saving.get(id) }); }
  catch (error) { res.status(502).json({ error: error.message }); }
});

export { app };

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await migrateLegacyAudio();
  if (process.env.NODE_ENV !== 'production') {
    const { createServer } = await import('vite');
    const vite = await createServer({ root, server: { middlewareMode: true, hmr: { host: '127.0.0.1' } }, appType: 'spa' });
    app.use(vite.middlewares);
  } else {
    app.use(express.static(path.join(root, 'dist')));
    app.get('*', (_req, res) => res.sendFile(path.join(root, 'dist', 'index.html')));
  }
  app.listen(port, '127.0.0.1', () => console.log(`Afterglow is ready at http://127.0.0.1:${port}`));
}
