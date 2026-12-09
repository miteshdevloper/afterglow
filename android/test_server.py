"""Run `python android/test_server.py` for offline API contract smoke tests."""
import importlib.util
import json
import sys
import tempfile
import types
import unittest
import urllib.error
import urllib.request
from pathlib import Path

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

    @classmethod
    def setUpClass(cls):
        cls.temp = tempfile.TemporaryDirectory()
        base = Path(cls.temp.name)
        (base / "web").mkdir()
        (base / "web/index.html").write_text("<html>Afterglow</html>")
        cls.port = server.start(str(base / "web"), str(base / "Music"), str(base))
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


if __name__ == "__main__":
    unittest.main()
