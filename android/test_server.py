"""Run `python android/test_server.py` for offline API contract smoke tests."""
import importlib.util
import io
import json
import sys
import tempfile
import threading
import time
import types
import unittest
import urllib.error
import urllib.request
from concurrent.futures import Future
from pathlib import Path
from unittest.mock import patch

# The real package is installed by Chaquopy during APK build; offline tests don't use it.
fake = types.ModuleType("yt_dlp")
fake.utils = types.SimpleNamespace(DownloadError=type("DownloadError", (Exception,), {}))
sys.modules["yt_dlp"] = fake
spec = importlib.util.spec_from_file_location("afterglow_server", Path(__file__).parent / "app/src/main/python/afterglow_server.py")
server = importlib.util.module_from_spec(spec)
spec.loader.exec_module(server)


class ContractTests(unittest.TestCase):
    def test_quickjs_config(self):
        server._quickjs_path = "/example/nativeLibraryDir/libqjs.so"
        self.assertEqual(server.ydl_options(quiet=True),
                         {"quiet": True, "js_runtimes": {
                             "quickjs": {"path": "/example/nativeLibraryDir/libqjs.so"}}})
        server._quickjs_path = None

    def test_prefetched_source_is_reused_by_playback(self):
        vid = "abcdefghijk"
        info = {"formats": [{"url": "https://example.invalid/a.m4a?expire=9999999999",
                             "acodec": "mp4a.40.2", "vcodec": "none",
                             "protocol": "https", "ext": "m4a", "abr": 128}]}
        with patch.object(server, "video_info", return_value=info) as extract:
            server.prefetch_first([{"id": vid}])
            self.assertEqual(server.source_for(vid)[1], "m4a")
            extract.assert_called_once_with(vid)

    def test_warming_reserves_worker_deduplicates_skips_saved_and_retries_after_failure(self):
        ids = [f"warm{i:07d}" for i in range(5)]
        saved = {"youtubeId": ids[0]}
        pending = []

        def submit(_fn, vid):
            future = Future()
            pending.append((vid, future))
            return future

        with patch.object(server, "library", return_value=[saved]), \
                patch.object(server._resolver_pool, "submit", side_effect=submit):
            try:
                entries = [{"id": ids[0]}, {"id": ids[1]}, {"id": ids[1]},
                           {"id": "invalid"}, {"id": ids[2]}, {"id": ids[3]}]
                self.assertEqual(server.prefetch_first(entries, Path("unused")), "scheduled")
                self.assertEqual(server.prefetch_first(entries, Path("unused")), "scheduled")
                self.assertEqual(server.prefetch_first([{"id": ids[2]}], Path("unused")), "busy")
                self.assertEqual([vid for vid, _ in pending], [ids[1]])
                self.assertEqual(len(server._resolving), 1)
                pending[0][1].set_exception(ValueError("offline"))
                self.assertNotIn(ids[1], server._resolving)
                server.prefetch_first([{"id": ids[1]}], Path("unused"))
                self.assertEqual(len(pending), 1)  # failed warmups have a cooldown
                self.assertEqual(server.prefetch_first(entries, Path("unused")), "scheduled")
                self.assertEqual([vid for vid, _ in pending], ids[1:3])
                pending[1][1].set_result(("https://example.invalid/audio", "m4a"))
                server._warm_failures[ids[1]] = time.monotonic() - server.WARM_RETRY_SECONDS - 1
                server.prefetch_first([{"id": ids[1]}], Path("unused"))
                self.assertEqual(len(pending), 3)
                pending[-1][1].set_result(("https://example.invalid/audio", "m4a"))
            finally:
                for _, future in pending:
                    if not future.done():
                        future.set_result(("https://example.invalid/audio", "m4a"))
                with server._lock:
                    for vid in ids:
                        server._resolving.pop(vid, None)
                        server._warm_failures.pop(vid, None)

    def test_blocked_warmup_does_not_queue_foreground_playback(self):
        warm_id, clicked_id = "warmresult1", "clickednext"
        entered, release = threading.Event(), threading.Event()
        info = {"formats": [{"url": "https://example.invalid/audio", "acodec": "mp4a",
                             "vcodec": "none", "protocol": "https", "ext": "m4a"}]}

        def extract(vid):
            if vid == warm_id:
                entered.set()
                if not release.wait(4):
                    raise TimeoutError("Warmup did not resume")
            return info

        try:
            with patch.object(server, "video_info", side_effect=extract) as video:
                self.assertEqual(server.prefetch_first([{"id": warm_id}]), "scheduled")
                self.assertTrue(entered.wait(2))
                self.assertEqual(server.prefetch_first([{"id": "othertrack1"}]), "busy")
                result = []
                worker = threading.Thread(target=lambda: result.append(server.source_for(clicked_id)))
                worker.start()
                worker.join(2)
                self.assertFalse(worker.is_alive(), "Foreground was queued behind speculative extraction")
                self.assertEqual(result[0][1], "m4a")
                self.assertFalse(release.is_set())
                video.assert_any_call(clicked_id)
        finally:
            release.set()
            with server._lock:
                server._cache.pop(warm_id, None)
                server._cache.pop(clicked_id, None)

    def test_foreground_in_progress_prevents_new_warmup(self):
        foreground_id, warm_id = "foreground1", "warmagain11"
        entered, release = threading.Event(), threading.Event()
        info = {"formats": [{"url": "https://example.invalid/audio", "acodec": "mp4a",
                             "vcodec": "none", "protocol": "https", "ext": "m4a"}]}

        def extract(vid):
            if vid == foreground_id:
                entered.set()
                if not release.wait(4):
                    raise TimeoutError("Foreground did not resume")
            return info

        with patch.object(server, "video_info", side_effect=extract):
            worker = threading.Thread(target=lambda: server.source_for(foreground_id))
            worker.start()
            try:
                self.assertTrue(entered.wait(2))
                self.assertEqual(server.prefetch_first([{"id": warm_id}]), "busy")
                self.assertNotIn(warm_id, server._resolving)
            finally:
                release.set()
                worker.join(3)
                with server._lock:
                    server._cache.pop(foreground_id, None)

    def test_stream_timing_headers_and_prefetched_cache_hit(self):
        vid = "timing12345"
        info = {"formats": [{"url": "https://example.invalid/a.m4a?expire=9999999999",
                             "acodec": "mp4a", "vcodec": "none", "protocol": "https",
                             "ext": "m4a", "abr": 128}]}

        def audio(*_):
            response = io.BytesIO(b"audio")
            response.status = 206
            response.headers = {"Content-Length": "5", "Content-Range": "bytes 0-4/5"}
            return response

        with patch.object(server, "video_info", return_value=info) as extract, \
                patch.object(server, "upstream", side_effect=audio):
            try:
                server.prefetch_first([{"id": vid}])
                self.assertEqual(server.source_for(vid)[1], "m4a")
                code, headers, data = self.call("/api/stream/" + vid, headers={"Range": "bytes=0-4"})
                self.assertEqual((code, data), (206, b"audio"))
                self.assertEqual(headers["X-AfterGlow-Source-Cache"], "hit")
                self.assertEqual(headers["X-AfterGlow-Resolve-Ms"], "0")
                for name in ("X-AfterGlow-Upstream-Ms", "X-AfterGlow-First-Byte-Ms"):
                    self.assertGreaterEqual(int(headers[name]), 0)
                self.assertFalse(any("example.invalid" in str(value) for value in headers.values()))
                extract.assert_called_once_with(vid)
            finally:
                with server._lock:
                    server._cache.pop(vid, None)

    def test_stream_cold_resolution_and_upstream_error_do_not_expose_signed_url(self):
        vid = "coldstream1"
        signed = "https://example.invalid/audio?token=secret"
        info = {"formats": [{"url": signed, "acodec": "mp4a", "vcodec": "none",
                             "protocol": "https", "ext": "m4a"}]}
        with patch.object(server, "video_info", return_value=info), \
                patch.object(server, "upstream", side_effect=urllib.error.HTTPError(
                    signed, 500, "failure", {}, None)):
            try:
                code, headers, body = self.call("/api/stream/" + vid)
                self.assertEqual(code, 502)
                self.assertNotIn("secret", str(headers) + body.decode())
                self.assertEqual(server.source_for(vid)[1], "m4a")
                timing = {}
                server.source_for(vid, timing=timing)
                self.assertEqual(timing, {"cache": "hit", "resolve_ms": 0})
            finally:
                with server._lock:
                    server._cache.pop(vid, None)

    def test_recommendations_with_fake_yt_dlp_are_bounded_deduplicated_and_cached(self):
        seed = "seedseed123"
        ids = [f"track{i:06d}" for i in range(12)]
        queries = []

        class FakeYDL:
            def __init__(self, options):
                self.options = options

            def __enter__(self):
                return self

            def __exit__(self, *_):
                pass

            def extract_info(self, query, download=False):
                queries.append(query)
                self_test.assertTrue(self.options["extract_flat"])
                self_test.assertTrue(self.options["skip_download"])
                if "like Title" in query:
                    return {"entries": [None, {"id": seed}, {"id": "bad/url"},
                                        *({"id": vid, "title": vid, "channel": "Artist"} for vid in ids[:3])]}
                return {"entries": [{"id": ids[1]}, *({"id": vid, "title": vid} for vid in ids[3:])]}

        self_test = self
        with patch.object(fake, "YoutubeDL", FakeYDL, create=True):
            endpoint = f"/api/recommendations?seed={seed}&artist=Artist&title=Title"
            code, _, data = self.call(endpoint)
            tracks = json.loads(data)["tracks"]
            self.assertEqual(code, 200)
            self.assertEqual(len(tracks), 8)
            self.assertEqual(len({track["id"] for track in tracks}), 8)
            self.assertTrue(all(set(track) == {"id", "title", "artist", "duration", "thumbnail"} for track in tracks))
            self.assertEqual(self.call(endpoint)[0], 200)
            self.assertEqual(len(queries), 2)
        self.assertEqual(queries, ["ytsearch14:Artist songs like Title", "ytsearch14:Artist similar songs"])

    def test_recommendation_metadata_fallback_and_prefetch_security(self):
        vid = "different12"
        info = {"id": vid, "title": "Seed title", "channel": "Seed artist"}
        with patch.object(server, "video_info", return_value=info) as video, \
                patch.object(server, "recommend_tracks", return_value=[]) as recommend:
            code, _, data = self.call("/api/recommendations?seed=" + vid)
            self.assertEqual((code, json.loads(data)), (200, {"tracks": []}))
            video.assert_called_once_with(vid)
            recommend.assert_called_once_with(vid, "Seed artist", "Seed title", None)
        self.assertEqual(self.call("/api/recommendations?seed=http%3A%2F%2Fevil.invalid")[0], 400)
        self.assertEqual(self.call("/api/recommendations?seed=local-0123456789abcdef01234567")[0], 404)
        with patch.object(server, "prefetch_first") as warm:
            self.assertEqual(self.call("/api/prefetch/bad", "POST", b"")[0], 400)
            self.assertEqual(self.call("/api/prefetch/" + vid, "POST", b"",
                                       {"Origin": "https://evil.example"})[0], 403)
            self.assertEqual(self.call("/api/prefetch/" + vid, "POST", b"")[0], 202)
            warm.assert_called_once_with([{"id": vid}], server._server.RequestHandlerClass.music)

    def test_saved_local_seed_excludes_its_original_youtube_id(self):
        local_id = "local-0123456789abcdef01234567"
        original = "original123"
        local = {"id": local_id, "name": f"song - yt-{original}.m4a",
                 "artist": "Band", "title": "Song"}
        with patch.object(server, "library", return_value=[local]), \
                patch.object(server, "recommend_tracks", return_value=[]) as recommend:
            self.assertEqual(self.call("/api/recommendations?seed=" + local_id)[0], 200)
            recommend.assert_called_once_with(local_id, "Band", "Song", original)

    @classmethod
    def setUpClass(cls):
        cls.temp = tempfile.TemporaryDirectory()
        base = Path(cls.temp.name)
        (base / "web").mkdir()
        (base / "web/index.html").write_text("<html>Afterglow</html>")
        cls.port = server.start(str(base / "web"), str(base / "Music"), str(base), port=0)
        cls.base = f"http://127.0.0.1:{cls.port}"

    @classmethod
    def tearDownClass(cls):
        server._server.shutdown()
        cls.temp.cleanup()

    def call(self, path, method="GET", data=None, headers=None):
        request = urllib.request.Request(self.base + path, data=data, method=method,
                                         headers={"Origin": self.base, **(headers or {})})
        try:
            response = urllib.request.urlopen(request, timeout=5)
        except urllib.error.HTTPError as error:
            response = error
        with response:
            return response.status, dict(response.headers), response.read()

    def test_assets_and_local_byte_ranges(self):
        self.assertIn(b"Afterglow", self.call("/")[2])
        code, _, data = self.call("/api/local/upload", "POST", b"abcdef",
                                  {"x-filename": "test.mp3", "Content-Type": "application/octet-stream"})
        self.assertEqual(code, 201)
        track = json.loads(data)["track"]
        self.assertTrue(track["id"].startswith("local-"))
        self.assertIsNone(track["youtubeId"])
        code, headers, data = self.call("/api/local/" + track["id"], headers={"Range": "bytes=2-4"})
        self.assertEqual((code, data, headers["Content-Range"]), (206, b"cde", "bytes 2-4/6"))
        self.assertEqual(self.call("/api/local/" + track["id"], headers={"Range": "bytes=99-"})[0], 416)
        self.assertEqual(self.call("/api/local/" + track["id"], method="DELETE")[0], 200)

    def test_playlists_and_reject_cross_origin(self):
        playlist = {"playlists": [{"id": "p1", "name": "Favorites", "tracks": []}]}
        self.assertEqual(self.call("/api/playlists", "PUT", json.dumps(playlist).encode(),
                                   {"Content-Type": "application/json"})[0], 200)
        self.assertEqual(json.loads(self.call("/api/playlists")[2]), playlist)
        self.assertEqual(self.call("/api/playlists", "PUT", b'{"playlists":[{}]}')[0], 400)
        self.assertEqual(self.call("/api/local/upload", "POST", b"abc",
                                    {"x-filename": "a.mp3", "Origin": "https://evil.example"})[0], 403)

    def test_save_reports_live_progress_and_never_overwrites(self):
        vid = "abcdefghijk"
        waiting, resume = threading.Event(), threading.Event()

        class Audio(io.BytesIO):
            headers = {"Content-Length": "131072"}

            def read(self, size=-1):
                if self.tell() >= 65536 and not waiting.is_set():
                    waiting.set()
                    if not resume.wait(4):
                        raise TimeoutError("Test did not resume the download")
                return super().read(size)

        response = []
        with patch.object(server, "source_for", return_value=("https://example.invalid/audio", "m4a")), \
                patch.object(server, "upstream", side_effect=lambda *_: Audio(b"a" * 131072)):
            worker = threading.Thread(target=lambda: response.append(self.call(
                "/api/save/" + vid, "POST", b'{"title":"Progress test"}',
                {"Content-Type": "application/json"})))
            worker.start()
            try:
                self.assertTrue(waiting.wait(4), "The download did not begin")
                status, _, body = self.call("/api/save-status/" + vid)
                self.assertEqual(status, 200)
                progress = json.loads(body)
                self.assertEqual((progress["phase"], progress["percent"]), ("downloading", 50))
                self.assertEqual(progress["downloaded"], 65536)
            finally:
                resume.set()
                worker.join(5)
        self.assertEqual(response[0][0], 200)
        track = json.loads(response[0][2])["track"]
        self.assertEqual(track["youtubeId"], vid)
        with patch.object(server, "source_for", side_effect=AssertionError("existing audio must not resolve")), \
                patch.object(server, "download_audio", side_effect=AssertionError("existing audio must not download")):
            repeated = self.call("/api/save/" + vid, "POST", b'{"title":"Another title"}',
                                 {"Content-Type": "application/json"})
        self.assertEqual(repeated[0], 200)
        self.assertEqual(json.loads(repeated[2])["track"], track)
        local_tracks = json.loads(self.call("/api/local")[2])["tracks"]
        self.assertEqual(next(item for item in local_tracks if item["id"] == track["id"])["youtubeId"], vid)
        self.assertEqual(json.loads(self.call("/api/save-status/" + vid)[2])["percent"], 100)
        status, _, data = self.call("/api/local/" + track["id"], headers={"Range": "bytes=0-3"})
        self.assertEqual((status, data), (206, b"aaaa"))

    def test_library_maps_only_saved_filename_pattern_to_youtube_id(self):
        with tempfile.TemporaryDirectory() as folder:
            music = Path(folder)
            vid = "dQw4w9WgXcQ"
            for name in (f"Old title - yt-{vid}.webm", "Imported.mp3", "Almost - yt-short.mp3"):
                (music / name).write_bytes(b"audio")
            tracks = {track["title"]: server.public(track) for track in server.library(music)}
            self.assertEqual(tracks["Old title"]["youtubeId"], vid)
            self.assertIsNone(tracks["Imported"]["youtubeId"])
            self.assertIsNone(tracks["Almost - yt-short"]["youtubeId"])

    def test_parallel_range_download_preserves_all_bytes(self):
        content = bytes(range(256)) * 2300
        requested = []

        def ranged(_url, range_header=None):
            requested.append(range_header)
            begin, end = map(int, range_header.removeprefix("bytes=").split("-"))
            response = io.BytesIO(content[begin:end + 1])
            response.status = 206
            response.headers = {"Content-Range": f"bytes {begin}-{end}/{len(content)}"}
            return response

        with tempfile.TemporaryDirectory() as folder, patch.object(server, "upstream", side_effect=ranged):
            output = Path(folder) / "audio.m4a"
            size = server.download_audio("https://example.invalid/audio", output, "parallel123")
            self.assertEqual(size, len(content))
            self.assertEqual(output.read_bytes(), content)
        self.assertGreaterEqual(len(requested), 3)


if __name__ == "__main__":
    unittest.main()
