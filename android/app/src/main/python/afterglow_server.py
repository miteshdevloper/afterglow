"""Standalone loopback API for the bundled Android UI. No external server is required."""
import hashlib
import json
import mimetypes
import os
import re
import shutil
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import yt_dlp

VIDEO = re.compile(r"^[\w-]{11}$", re.ASCII)
LOCAL = re.compile(r"^local-[a-f0-9]{24}$")
AUDIO_EXT = {".mp3", ".m4a", ".aac", ".ogg", ".opus", ".wav", ".flac", ".webm"}
MIMES = {".mp3": "audio/mpeg", ".m4a": "audio/mp4", ".aac": "audio/aac",
         ".ogg": "audio/ogg", ".opus": "audio/ogg", ".wav": "audio/wav",
         ".flac": "audio/flac", ".webm": "audio/webm"}
MAX_UPLOAD = 250 * 1024 * 1024
MAX_SAVE = 1024 * 1024 * 1024
_server = None
_cache = {}
_recommendations = {}
_lock = threading.RLock()
_quickjs_path = None
_resolving = {}
_resolver_pool = ThreadPoolExecutor(max_workers=2, thread_name_prefix="AfterGlowAudio")
_warm_failures = {}
_warm_active = None
_foreground = 0
WARM_CANDIDATES = 3  # Only consider the top few valid search results.
WARM_RETRY_SECONDS = 120
_progress = {}


def ydl_options(**options):
    if _quickjs_path is not None:
        options["js_runtimes"] = {"quickjs": {"path": _quickjs_path}}
    return options


def start(web_dir, music_dir, data_dir, quickjs_path=None, port=41739):
    global _server, _quickjs_path
    with _lock:
        if _server is not None:
            return _server.server_port
        if quickjs_path is not None:
            if not Path(quickjs_path).is_file():
                raise RuntimeError(f"Bundled QuickJS executable is missing: {quickjs_path}")
            _quickjs_path = quickjs_path
        web, music, data = Path(web_dir), Path(music_dir), Path(data_dir)
        music.mkdir(parents=True, exist_ok=True)
        handler = type("AfterGlowHandler", (Handler,), {
            "web": web, "music": music, "playlists_path": data / "playlists.json"
        })
        # A stable loopback origin keeps WebView localStorage (likes, queue and
        # appearance) across launches. An ephemeral port silently loses it.
        _server = ThreadingHTTPServer(("127.0.0.1", port), handler)
        _server.daemon_threads = True
        threading.Thread(target=_server.serve_forever, daemon=True, name="AfterGlowHTTP").start()
        return _server.server_port


def video_info(vid):
    with yt_dlp.YoutubeDL(ydl_options(quiet=True, no_warnings=True, noplaylist=True,
                                     skip_download=True)) as ydl:
        return ydl.extract_info("https://www.youtube.com/watch?v=" + vid, download=False)


def song(entry):
    vid = entry["id"]
    return {"id": vid, "title": entry.get("title") or "Untitled track",
            "artist": entry.get("channel") or entry.get("uploader") or "Unknown artist",
            "duration": entry.get("duration") or 0,
            "thumbnail": f"https://i.ytimg.com/vi/{vid}/hqdefault.jpg"}


def recommend_tracks(seed, artist, title, excluded_id=None):
    """Use only yt-dlp flat search metadata; never request the audio."""
    tracks, seen = [], {seed, excluded_id}
    for query in (f"{artist} songs like {title}", f"{artist} similar songs"):
        with yt_dlp.YoutubeDL(ydl_options(quiet=True, no_warnings=True, extract_flat=True,
                                         skip_download=True)) as ydl:
            entries = (ydl.extract_info(f"ytsearch14:{query}", download=False) or {}).get("entries") or []
        for entry in entries:
            if not isinstance(entry, dict):
                continue
            vid = entry.get("id")
            if not isinstance(vid, str) or not VIDEO.fullmatch(vid) or vid in seen:
                continue
            seen.add(vid)
            tracks.append(song(entry))
            if len(tracks) == 8:
                return tracks
    return tracks


def _resolve_source(vid):
    """Resolve one source once, even when prefetch and playback overlap."""
    info = video_info(vid)
    formats = [f for f in info.get("formats", []) if f.get("url", "").startswith("https://")
               and f.get("acodec") not in (None, "none")
               and f.get("vcodec") == "none"
               and f.get("protocol") in ("https", "http")]
    if not formats:
        raise ValueError("No compatible direct audio stream is available for this video.")
    formats.sort(key=lambda f: (f.get("ext") == "m4a", f.get("abr") or 0), reverse=True)
    selected = formats[0]
    url = selected["url"]
    ext = selected.get("ext", "m4a")
    if ext not in ("m4a", "webm", "mp3", "ogg", "opus"):
        ext = "m4a"
    query = urllib.parse.parse_qs(urllib.parse.urlsplit(url).query)
    try:
        expiry = float(query.get("expire", [0])[0])
    except ValueError:
        expiry = 0
    with _lock:
        _cache[vid] = (url, ext, expiry if expiry > time.time() else time.time() + 900)
        if len(_cache) > 128:
            _cache.pop(next(iter(_cache)))
    return url, ext


def source_for(vid, refresh=False, timing=None):
    global _foreground
    started = time.monotonic()
    with _lock:
        cached = _cache.get(vid)
        if not refresh and cached and cached[2] > time.time() + 60:
            if timing is not None:
                timing.update(cache="hit", resolve_ms=0)
            return cached[:2]
        future = _resolving.get(vid)
        if future is None or (refresh and future.done()):
            future = _resolver_pool.submit(_resolve_source, vid)
            _resolving[vid] = future
            state = "refresh" if refresh else "miss"
        else:
            state = "inflight"
        _foreground += 1
    if timing is not None:
        timing["cache"] = state
    try:
        return future.result(timeout=65)
    finally:
        if timing is not None:
            timing["resolve_ms"] = round((time.monotonic() - started) * 1000)
        with _lock:
            _foreground -= 1
            if _resolving.get(vid) is future and future.done():
                _resolving.pop(vid, None)


def forget_resolution(vid, future):
    global _warm_active
    with _lock:
        if _warm_active is future:
            _warm_active = None
        if _resolving.get(vid) is future:
            _resolving.pop(vid, None)
        if future.exception() is not None:
            _warm_failures[vid] = time.monotonic()
            if len(_warm_failures) > 128:
                _warm_failures.pop(next(iter(_warm_failures)))
        else:
            _warm_failures.pop(vid, None)


def prefetch_first(entries, music=None):
    """Try one of the top three unsaved tracks. Return scheduled, cached or busy.

    Only one speculative job can run; the other executor worker stays available
    for a foreground playback request. No background queue is created.
    """
    global _warm_active
    saved = {track["youtubeId"] for track in library(music)} if music is not None else set()
    seen = set()
    cached_candidate = False
    for entry in entries:
        vid = entry.get("id", "") if isinstance(entry, dict) else ""
        if not isinstance(vid, str) or not VIDEO.fullmatch(vid) or vid in seen:
            continue
        seen.add(vid)
        if len(seen) > WARM_CANDIDATES:
            break
        if vid in saved:
            continue
        with _lock:
            cached = _cache.get(vid)
            if cached and cached[2] > time.time() + 60:
                cached_candidate = True
                continue
            if vid in _resolving:
                return "scheduled"  # Already resolving, no duplicate YouTube call.
            if time.monotonic() - _warm_failures.get(vid, float("-inf")) < WARM_RETRY_SECONDS:
                continue
            if _warm_active is None and _foreground == 0:
                future = _resolver_pool.submit(_resolve_source, vid)
                _resolving[vid] = future
                _warm_active = future
                future.add_done_callback(lambda done, key=vid: forget_resolution(key, done))
                return "scheduled"
            return "busy"
    return "cached" if cached_candidate else "busy"


def set_progress(vid, phase, downloaded=0, total=None):
    with _lock:
        _progress[vid] = {
            "phase": phase, "downloaded": downloaded, "total": total,
            "percent": round(downloaded * 100 / total) if total and phase == "downloading" else
                       100 if phase == "complete" else None,
        }


def upstream(url, range_header=None):
    headers = {"User-Agent": "Mozilla/5.0"}
    if range_header:
        headers["Range"] = range_header
    return urllib.request.urlopen(urllib.request.Request(url, headers=headers), timeout=30)


def download_audio(url, temporary, vid):
    """Download ranged audio concurrently where supported, otherwise stream once."""
    with upstream(url, "bytes=0-0") as probe:
        match = re.fullmatch(r"bytes 0-0/(\d+)", probe.headers.get("Content-Range", ""))
        size = int(match.group(1)) if getattr(probe, "status", None) == 206 and match else None
    if size is not None and size > MAX_SAVE:
        raise ValueError("Audio exceeds 1 GB limit.")
    if size is not None and size > 256 * 1024:
        chunk_size = 256 * 1024
        parts = [(offset, min(offset + chunk_size - 1, size - 1))
                 for offset in range(0, size, chunk_size)]
        completed = 0
        set_progress(vid, "downloading", 0, size)
        with temporary.open("wb") as output:
            output.truncate(size)

        def fetch_part(part):
            nonlocal completed
            begin, end = part
            last_error = None
            for _ in range(2):
                try:
                    with upstream(url, f"bytes={begin}-{end}") as response:
                        if response.status != 206 or response.headers.get("Content-Range") != f"bytes {begin}-{end}/{size}":
                            raise OSError("Audio server did not honor the requested range.")
                        data = response.read(end - begin + 2)
                    if len(data) != end - begin + 1:
                        raise OSError("Audio download was incomplete.")
                    with temporary.open("r+b") as output:
                        output.seek(begin)
                        output.write(data)
                    with _lock:
                        completed += len(data)
                        set_progress(vid, "downloading", completed, size)
                    return
                except (OSError, urllib.error.URLError) as error:
                    last_error = error
            raise last_error

        with ThreadPoolExecutor(max_workers=min(4, len(parts))) as pool:
            list(pool.map(fetch_part, parts))
        with temporary.open("r+b") as output:
            output.flush()
            os.fsync(output.fileno())
        return size

    # Some audio servers do not support byte ranges; streaming still works.
    with temporary.open("wb") as output:
        with upstream(url) as response:
            expected = response.headers.get("Content-Length")
            expected = int(expected) if expected and expected.isdecimal() else None
            if expected is not None and expected > MAX_SAVE:
                raise ValueError("Audio exceeds 1 GB limit.")
            downloaded = 0
            set_progress(vid, "downloading", 0, expected)
            while True:
                chunk = response.read(65536)
                if not chunk:
                    break
                downloaded += len(chunk)
                if downloaded > MAX_SAVE:
                    raise ValueError("Audio exceeds 1 GB limit.")
                output.write(chunk)
                set_progress(vid, "downloading", downloaded, expected)
        if downloaded == 0 or (expected is not None and downloaded != expected):
            raise OSError("Audio download was incomplete.")
        output.flush()
        os.fsync(output.fileno())
    return downloaded


def library(music):
    found = []
    # Only regular files in the app-owned library. Never follow symlink directories.
    for path in music.rglob("*"):
        if path.is_symlink() or not path.is_file() or path.suffix.lower() not in AUDIO_EXT:
            continue
        relative = path.relative_to(music)
        vid = re.search(r" - yt-([A-Za-z0-9_-]{11})$", path.stem)
        found.append({
            "id": "local-" + hashlib.sha256(str(relative).lower().encode()).hexdigest()[:24],
            "file": path, "name": path.name,
            "title": (path.stem[:vid.start()] if vid else path.stem).replace("_", " "),
            "youtubeId": vid.group(1) if vid else None,
            "artist": relative.parent.name if relative.parent != Path(".") else "Your library",
            "duration": 0, "thumbnail": "",
            "modifiedAt": datetime.fromtimestamp(path.stat().st_mtime, timezone.utc).isoformat()
        })
    found.sort(key=lambda t: t["title"].lower())
    return found


def public(track):
    return {key: value for key, value in track.items() if key not in ("file", "name")}


def validate_playlists(value):
    if not isinstance(value, dict) or set(value) != {"playlists"} or not isinstance(value["playlists"], list) or len(value["playlists"]) > 100:
        raise ValueError("Expected {playlists} with at most 100 playlists.")
    seen = set()
    for playlist in value["playlists"]:
        if (not isinstance(playlist, dict) or set(playlist) != {"id", "name", "tracks"}
                or not isinstance(playlist["id"], str)
                or not re.fullmatch(r"[a-zA-Z0-9_-]{1,64}", playlist["id"])
                or playlist["id"] in seen or not isinstance(playlist["name"], str)
                or not playlist["name"].strip() or len(playlist["name"]) > 120
                or not isinstance(playlist["tracks"], list) or len(playlist["tracks"]) > 500):
            raise ValueError("Invalid playlist (id, name, tracks or duplicate id).")
        seen.add(playlist["id"])
        for track in playlist["tracks"]:
            if (not isinstance(track, dict) or set(track) != {"id", "title", "artist", "duration", "thumbnail"}
                    or not isinstance(track["id"], str) or not (VIDEO.fullmatch(track["id"]) or LOCAL.fullmatch(track["id"]))
                    or any(not isinstance(track[k], str) or len(track[k]) > limit
                           for k, limit in (("title", 200), ("artist", 200), ("thumbnail", 500)))
                    or not isinstance(track["duration"], (int, float)) or isinstance(track["duration"], bool)
                    or not 0 <= track["duration"] <= 604800
                    or (track["thumbnail"] and not track["thumbnail"].startswith("https://"))):
                raise ValueError("Invalid track (id, title, artist, duration or thumbnail).")
    return value


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, format, *args):
        pass

    def json_response(self, code, value):
        body = json.dumps(value, ensure_ascii=False, allow_nan=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def error(self, code, message):
        self.json_response(code, {"error": str(message)})

    def body(self, limit=65536):
        length = int(self.headers.get("Content-Length", "-1"))
        if length < 0 or length > limit:
            raise ValueError("Request body is missing or too large.")
        return self.rfile.read(length)

    def read_playlists(self):
        if not self.playlists_path.exists():
            return {"playlists": []}
        try:
            return validate_playlists(json.loads(self.playlists_path.read_text(encoding="utf-8")))
        except (ValueError, UnicodeError) as exc:
            raise RuntimeError("Stored playlists are invalid; the file was not changed.") from exc

    def request_path(self):
        host = self.headers.get("Host", "")
        if host != f"127.0.0.1:{self.server.server_port}":
            raise PermissionError("Invalid host.")
        parsed = urllib.parse.urlsplit(self.path)
        return urllib.parse.unquote(parsed.path), urllib.parse.parse_qs(parsed.query)

    def require_same_origin(self):
        expected = f"http://127.0.0.1:{self.server.server_port}"
        if self.headers.get("Origin") != expected:
            raise PermissionError("Request must come from the app.")

    def do_GET(self):
        try:
            path, query = self.request_path()
            if path == "/api/playlists":
                with _lock:
                    self.json_response(200, self.read_playlists())
            elif path == "/api/local":
                self.json_response(200, {"tracks": [public(t) for t in library(self.music)],
                                         "folder": str(self.music)})
            elif path.startswith("/api/save-status/"):
                vid = path.removeprefix("/api/save-status/")
                if not VIDEO.fullmatch(vid):
                    return self.error(400, "Invalid video ID.")
                with _lock:
                    state = _progress.get(vid)
                if state is None:
                    return self.error(404, "No download started.")
                self.json_response(200, state)
            elif path == "/api/search":
                text = (query.get("q", [""])[0].strip())[:100]
                if len(text) < 2:
                    return self.error(400, "Enter at least two characters.")
                with yt_dlp.YoutubeDL(ydl_options(quiet=True, no_warnings=True, extract_flat=True,
                                                   skip_download=True)) as ydl:
                    entries = ydl.extract_info(f"ytsearch18:{text}", download=False).get("entries", [])
                self.json_response(200, {"tracks": [song(e) for e in entries if e and VIDEO.fullmatch(e.get("id", ""))]})
                prefetch_first(entries, self.music)
            elif path == "/api/recommendations":
                seed = query.get("seed", [""])[0]
                if not (VIDEO.fullmatch(seed) or LOCAL.fullmatch(seed)):
                    return self.error(400, "Invalid track ID.")
                artist = query.get("artist", [""])[0].strip()[:120]
                title = query.get("title", [""])[0].strip()[:120]
                local = (next((t for t in library(self.music) if t["id"] == seed), None)
                         if LOCAL.fullmatch(seed) else None)
                if LOCAL.fullmatch(seed) and local is None:
                    return self.error(404, "Seed track not found.")
                if not artist or not title:
                    track = local if local is not None else song(video_info(seed))
                    artist = artist or track["artist"]
                    title = title or track["title"]
                if not artist or not title:
                    return self.error(400, "Artist and title are required.")
                key = (seed, artist.lower(), title.lower())
                with _lock:
                    cached = _recommendations.get(key)
                    if cached and time.monotonic() - cached[0] < 600:
                        return self.json_response(200, {"tracks": cached[1]})
                original = re.search(r" - yt-([\w-]{11})\.[^.]+$", local["name"]) if local else None
                tracks = recommend_tracks(seed, artist, title, original.group(1) if original else None)
                with _lock:
                    _recommendations[key] = (time.monotonic(), tracks)
                    if len(_recommendations) > 100:
                        _recommendations.pop(next(iter(_recommendations)))
                self.json_response(200, {"tracks": tracks})
            elif path.startswith("/api/track/"):
                vid = path.removeprefix("/api/track/")
                if not VIDEO.fullmatch(vid):
                    return self.error(400, "Invalid video ID.")
                self.json_response(200, {"track": song(video_info(vid))})
            elif path.startswith("/api/artwork/"):
                vid = path.removeprefix("/api/artwork/")
                if not VIDEO.fullmatch(vid):
                    return self.error(400, "Invalid video ID.")
                with upstream(f"https://i.ytimg.com/vi/{vid}/hqdefault.jpg") as response:
                    if not response.headers.get("Content-Type", "").lower().startswith("image/jpeg"):
                        return self.error(502, "Artwork unavailable.")
                    data = response.read(2 * 1024 * 1024 + 1)
                if len(data) > 2 * 1024 * 1024:
                    return self.error(502, "Artwork exceeds size limit.")
                self.send_response(200)
                self.send_header("Content-Type", "image/jpeg")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)
            elif path.startswith("/api/local/"):
                track = self.find_local(path.removeprefix("/api/local/"))
                if track:
                    self.file_response(track["file"])
            elif path.startswith("/api/stream/") or path.startswith("/api/download/"):
                vid = path.rsplit("/", 1)[-1]
                if not VIDEO.fullmatch(vid):
                    return self.error(400, "Invalid video ID.")
                self.stream_video(vid, path.startswith("/api/download/"))
            elif path.startswith("/api/"):
                self.error(404, "Unknown endpoint.")
            else:
                # Contained within web assets; no arbitrary filesystem paths.
                target = (self.web / path.lstrip("/")).resolve()
                if not target.is_relative_to(self.web.resolve()) or target.is_dir():
                    target = self.web / "index.html"
                if not target.is_file():
                    target = self.web / "index.html"
                self.file_response(target, static=True)
        except (BrokenPipeError, ConnectionResetError):
            pass
        except PermissionError as exc:
            self.error(403, exc)
        except (urllib.error.URLError, yt_dlp.utils.DownloadError) as exc:
            self.error(502, str(exc))
        except (OSError, ValueError, RuntimeError, KeyError) as exc:
            self.error(500, str(exc))

    def find_local(self, vid):
        if not LOCAL.fullmatch(vid):
            self.error(400, "Invalid track ID.")
            return None
        track = next((t for t in library(self.music) if t["id"] == vid), None)
        if track is None:
            self.error(404, "Track not found in after glow audio.")
        return track

    def file_response(self, path, static=False):
        size = path.stat().st_size
        mime = mimetypes.guess_type(path.name)[0] if static else MIMES.get(path.suffix.lower())
        range_header = self.headers.get("Range", "") if not static else ""
        match = re.fullmatch(r"bytes=(\d*)-(\d*)", range_header)
        start, end = 0, size - 1
        if match:
            a, b = match.groups()
            if not a and not b:
                match = None
            elif not a:
                start = max(0, size - int(b))
            else:
                start = int(a)
                end = min(size - 1, int(b)) if b else size - 1
        if match and (start >= size or start > end):
            self.send_response(416)
            self.send_header("Content-Range", f"bytes */{size}")
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        self.send_response(206 if match else 200)
        self.send_header("Content-Type", mime or "application/octet-stream")
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(end - start + 1))
        if match:
            self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
        self.end_headers()
        with path.open("rb") as handle:
            handle.seek(start)
            remaining = end - start + 1
            while remaining:
                data = handle.read(min(65536, remaining))
                if not data:
                    break
                self.wfile.write(data)
                remaining -= len(data)

    def stream_video(self, vid, download):
        started = time.monotonic()
        timing = {}
        url, ext = source_for(vid, timing=timing)
        upstream_started = time.monotonic()
        try:
            try:
                response = upstream(url, self.headers.get("Range"))
            except urllib.error.HTTPError as exc:
                if exc.code in (403, 410):
                    url, ext = source_for(vid, refresh=True, timing=timing)
                    upstream_started = time.monotonic()
                    response = upstream(url, self.headers.get("Range"))
                elif exc.code == 416:
                    response = exc
                else:
                    raise
        except urllib.error.URLError:
            # urllib's exception text may contain a signed upstream URL.
            return self.error(502, "Audio source unavailable.")
        with response:
            if response.status not in (200, 206, 416):
                return self.error(502, "Audio source unavailable.")
            upstream_ms = round((time.monotonic() - upstream_started) * 1000)
            # Read the first byte before sending headers so time-to-first-byte
            # includes the upstream's initial response body, not just its headers.
            first = response.read(1) if response.status != 416 else b""
            first_byte_ms = round((time.monotonic() - started) * 1000) if first else None
            self.send_response(response.status)
            for key in ("Content-Length", "Content-Range"):
                if response.headers.get(key):
                    self.send_header(key, response.headers[key])
            self.send_header("Content-Type", response.headers.get("Content-Type", MIMES.get("." + ext, "audio/mp4")))
            self.send_header("Accept-Ranges", "bytes")
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-AfterGlow-Source-Cache", timing.get("cache", "unknown"))
            self.send_header("X-AfterGlow-Resolve-Ms", str(timing.get("resolve_ms", 0)))
            self.send_header("X-AfterGlow-Upstream-Ms", str(upstream_ms))
            if first_byte_ms is not None:
                self.send_header("X-AfterGlow-First-Byte-Ms", str(first_byte_ms))
            if download:
                self.send_header("Content-Disposition", f'attachment; filename="afterglow-{vid}.{ext}"')
            # Unknown upstream size: close connection at EOF so WebView detects completion.
            if not response.headers.get("Content-Length"):
                self.send_header("Connection", "close")
                self.close_connection = True
            self.end_headers()
            if first:
                self.wfile.write(first)
            while True:
                chunk = response.read(65536)
                if not chunk:
                    break
                self.wfile.write(chunk)

    def do_POST(self):
        saving_vid = None
        try:
            path, _ = self.request_path()
            self.require_same_origin()
            if path == "/api/local/upload":
                raw_name = urllib.parse.unquote(self.headers.get("x-filename", ""))
                name = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "_", Path(raw_name).name).rstrip(". ")[:180]
                if not name or Path(name).suffix.lower() not in AUDIO_EXT:
                    return self.error(400, "Choose an audio file (MP3, M4A, WAV, FLAC, OGG, AAC, OPUS or WEBM).")
                length = int(self.headers.get("Content-Length", "-1"))
                if length > MAX_UPLOAD:
                    return self.error(413, "Files must be smaller than 250 MB.")
                if length < 1:
                    return self.error(400, "The file was empty.")
                dest = self.music / name
                if dest.exists():
                    return self.error(409, f"{name} already exists in after glow audio.")
                with tempfile.NamedTemporaryFile(prefix=".upload-", dir=self.music, delete=False) as temp:
                    temporary = Path(temp.name)
                try:
                    with temporary.open("wb") as temp:
                        remaining = length
                        while remaining:
                            chunk = self.rfile.read(min(65536, remaining))
                            if not chunk:
                                raise OSError("Incomplete upload.")
                            temp.write(chunk)
                            remaining -= len(chunk)
                        temp.flush()
                        os.fsync(temp.fileno())
                    # Exclusive create: never replace an existing track.
                    with dest.open("xb") as target, temporary.open("rb") as source:
                        shutil.copyfileobj(source, target)
                    self.json_response(201, {"track": public(next(t for t in library(self.music) if t["file"] == dest))})
                finally:
                    temporary.unlink(missing_ok=True)
            elif path.startswith("/api/save/"):
                vid = path.removeprefix("/api/save/")
                if not VIDEO.fullmatch(vid):
                    return self.error(400, "Invalid video ID.")
                request = json.loads(self.body())
                title = request.get("title", "track") if isinstance(request, dict) else "track"
                name = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "_", str(title)).rstrip(". ")[:90] or "track"
                with _lock:
                    if _progress.get(vid, {}).get("phase") in ("resolving", "downloading", "saving"):
                        return self.error(409, "This track is already downloading.")
                    set_progress(vid, "resolving")
                    saving_vid = vid
                with _lock:
                    existing = next((t for t in library(self.music) if t["youtubeId"] == vid), None)
                    if existing:
                        size = existing["file"].stat().st_size
                        set_progress(vid, "complete", size, size)
                        return self.json_response(200, {"track": public(existing)})
                url, ext = source_for(vid)
                dest = self.music / f"{name} - yt-{vid}.{ext}"
                fd, tmp_name = tempfile.mkstemp(prefix=".upload-", dir=self.music)
                temporary = Path(tmp_name)
                try:
                    os.close(fd)
                    try:
                        total = download_audio(url, temporary, vid)
                    except urllib.error.HTTPError as exc:
                        if exc.code not in (403, 410):
                            raise
                        url, _ = source_for(vid, refresh=True)
                        total = download_audio(url, temporary, vid)
                    set_progress(vid, "saving", total, total)
                    with _lock:
                        if not dest.exists():
                            try:
                                os.link(temporary, dest)
                            except OSError:
                                # Android's emulated external storage may not support
                                # hard links. Exclusive creation still protects files.
                                created = False
                                try:
                                    with dest.open("xb") as target:
                                        created = True
                                        with temporary.open("rb") as source:
                                            shutil.copyfileobj(source, target)
                                except BaseException:
                                    if created:
                                        dest.unlink(missing_ok=True)
                                    raise
                    set_progress(vid, "complete", total, total)
                    self.json_response(200, {"track": public(next(t for t in library(self.music) if t["file"] == dest))})
                finally:
                    temporary.unlink(missing_ok=True)
            elif path.startswith("/api/prefetch/"):
                vid = path.removeprefix("/api/prefetch/")
                if not VIDEO.fullmatch(vid):
                    return self.error(400, "Invalid video ID.")
                outcome = prefetch_first([{"id": vid}], self.music)
                if outcome == "busy":
                    return self.error(429, "Prefetch is busy or temporarily unavailable; try again later.")
                self.json_response(200 if outcome == "cached" else 202, {"ok": True})
            else:
                self.error(404, "Unknown endpoint.")
        except PermissionError as exc:
            if saving_vid is not None:
                set_progress(saving_vid, "error")
            self.error(403, exc)
        except (yt_dlp.utils.DownloadError, urllib.error.URLError) as exc:
            if saving_vid is not None:
                set_progress(saving_vid, "error")
            self.error(502, str(exc))
        except (ValueError, json.JSONDecodeError) as exc:
            if saving_vid is not None:
                set_progress(saving_vid, "error")
            self.error(400, str(exc))
        except (OSError, KeyError, StopIteration) as exc:
            if saving_vid is not None:
                set_progress(saving_vid, "error")
            self.error(500, str(exc))

    def do_DELETE(self):
        try:
            path, _ = self.request_path()
            self.require_same_origin()
            if not path.startswith("/api/local/"):
                return self.error(404, "Unknown endpoint.")
            track = self.find_local(path.removeprefix("/api/local/"))
            if track:
                track["file"].unlink()
                self.json_response(200, {"ok": True})
        except PermissionError as exc:
            self.error(403, exc)
        except OSError as exc:
            self.error(500, str(exc))

    def do_PUT(self):
        try:
            path, _ = self.request_path()
            self.require_same_origin()
            if path != "/api/playlists":
                return self.error(404, "Unknown endpoint.")
            value = validate_playlists(json.loads(self.body()))
            with _lock:
                self.read_playlists()  # refuse to overwrite corrupt data
                fd, tmp_name = tempfile.mkstemp(prefix=".playlists-", dir=self.playlists_path.parent)
                try:
                    with os.fdopen(fd, "w", encoding="utf-8") as output:
                        json.dump(value, output, ensure_ascii=False)
                        output.flush()
                        os.fsync(output.fileno())
                    os.replace(tmp_name, self.playlists_path)
                finally:
                    if os.path.exists(tmp_name):
                        os.unlink(tmp_name)
            self.json_response(200, value)
        except PermissionError as exc:
            self.error(403, exc)
        except (ValueError, json.JSONDecodeError) as exc:
            self.error(400, str(exc))
        except (OSError, RuntimeError) as exc:
            self.error(500, str(exc))
