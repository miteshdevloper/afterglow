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
_lock = threading.RLock()
_quickjs_path = None


def ydl_options(**options):
    if _quickjs_path is not None:
        options["js_runtimes"] = {"quickjs": {"path": _quickjs_path}}
    return options


def start(web_dir, music_dir, data_dir, quickjs_path=None):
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
        _server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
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


def source_for(vid, refresh=False):
    with _lock:
        cached = _cache.get(vid)
        if not refresh and cached and cached[2] > time.time() + 60:
            return cached[:2]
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
    return url, ext


def upstream(url, range_header=None):
    headers = {"User-Agent": "Mozilla/5.0"}
    if range_header:
        headers["Range"] = range_header
    return urllib.request.urlopen(urllib.request.Request(url, headers=headers), timeout=30)


def library(music):
    found = []
    # Only regular files in the app-owned library. Never follow symlink directories.
    for path in music.rglob("*"):
        if path.is_symlink() or not path.is_file() or path.suffix.lower() not in AUDIO_EXT:
            continue
        relative = path.relative_to(music)
        vid = re.search(r" - yt-([\w-]{11})$", path.stem)
        found.append({
            "id": "local-" + hashlib.sha256(str(relative).lower().encode()).hexdigest()[:24],
            "file": path, "name": path.name,
            "title": re.sub(r" - yt-[\w-]{11}$", "", path.stem).replace("_", " "),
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
            elif path == "/api/search":
                text = (query.get("q", [""])[0].strip())[:100]
                if len(text) < 2:
                    return self.error(400, "Enter at least two characters.")
                with yt_dlp.YoutubeDL(ydl_options(quiet=True, no_warnings=True, extract_flat=True,
                                                  skip_download=True)) as ydl:
                    entries = ydl.extract_info(f"ytsearch18:{text}", download=False).get("entries", [])
                self.json_response(200, {"tracks": [song(e) for e in entries if e and VIDEO.fullmatch(e.get("id", ""))]})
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
        url, ext = source_for(vid)
        try:
            response = upstream(url, self.headers.get("Range"))
        except urllib.error.HTTPError as exc:
            if exc.code in (403, 410):
                url, ext = source_for(vid, refresh=True)
                response = upstream(url, self.headers.get("Range"))
            elif exc.code == 416:
                response = exc
            else:
                raise
        with response:
            if response.status not in (200, 206, 416):
                return self.error(502, "Audio source unavailable.")
            self.send_response(response.status)
            for key in ("Content-Length", "Content-Range"):
                if response.headers.get(key):
                    self.send_header(key, response.headers[key])
            self.send_header("Content-Type", response.headers.get("Content-Type", MIMES.get("." + ext, "audio/mp4")))
            self.send_header("Accept-Ranges", "bytes")
            self.send_header("Cache-Control", "no-store")
            if download:
                self.send_header("Content-Disposition", f'attachment; filename="afterglow-{vid}.{ext}"')
            # Unknown upstream size: close connection at EOF so WebView detects completion.
            if not response.headers.get("Content-Length"):
                self.send_header("Connection", "close")
                self.close_connection = True
            self.end_headers()
            while True:
                chunk = response.read(65536)
                if not chunk:
                    break
                self.wfile.write(chunk)

    def do_POST(self):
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
                url, ext = source_for(vid)
                with _lock:
                    existing = next((t for t in library(self.music) if t["name"].endswith(f"-{vid}.{ext}")), None)
                    if existing:
                        return self.json_response(200, {"track": public(existing)})
                dest = self.music / f"{name} - yt-{vid}.{ext}"
                fd, tmp_name = tempfile.mkstemp(prefix=".upload-", dir=self.music)
                temporary = Path(tmp_name)
                try:
                    with os.fdopen(fd, "wb") as output:
                        try:
                            response = upstream(url)
                        except urllib.error.HTTPError as exc:
                            if exc.code not in (403, 410):
                                raise
                            url, _ = source_for(vid, refresh=True)
                            response = upstream(url)
                        with response:
                            total = 0
                            while True:
                                chunk = response.read(65536)
                                if not chunk:
                                    break
                                total += len(chunk)
                                if total > MAX_SAVE:
                                    raise ValueError("Audio exceeds 1 GB limit.")
                                output.write(chunk)
                        if total == 0:
                            raise ValueError("Audio source was empty.")
                        output.flush()
                        os.fsync(output.fileno())
                    with _lock:
                        if not dest.exists():
                            with dest.open("xb") as target, temporary.open("rb") as source:
                                shutil.copyfileobj(source, target)
                    self.json_response(200, {"track": public(next(t for t in library(self.music) if t["file"] == dest))})
                finally:
                    temporary.unlink(missing_ok=True)
            else:
                self.error(404, "Unknown endpoint.")
        except PermissionError as exc:
            self.error(403, exc)
        except (yt_dlp.utils.DownloadError, urllib.error.URLError) as exc:
            self.error(502, str(exc))
        except (ValueError, json.JSONDecodeError) as exc:
            self.error(400, str(exc))
        except (OSError, KeyError, StopIteration) as exc:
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
