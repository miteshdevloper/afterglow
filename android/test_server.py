"""Run `python android/test_server.py` for offline API contract smoke tests."""
import importlib.util
import io
import json
import sys
import tempfile
import threading
import types
import unittest
import urllib.error
import urllib.request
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
        self.assertEqual(json.loads(self.call("/api/save-status/" + vid)[2])["percent"], 100)
        status, _, data = self.call("/api/local/" + track["id"], headers={"Range": "bytes=0-3"})
        self.assertEqual((status, data), (206, b"aaaa"))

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
