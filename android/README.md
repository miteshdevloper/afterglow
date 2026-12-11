# Afterglow Android

Standalone Android app: the Vite UI and a Python/yt-dlp loopback API run **on the phone**. No desktop companion or hosted backend. Internet is needed for YouTube discovery/streaming/saving; imported and saved audio plays offline. YouTube extraction can change upstream and may require an app update.

## Build

Install JDK 17, Android SDK Platform 35/Build Tools, NDK 27.1.12297006, Gradle 8.9+ (or open `android/` in Android Studio), Node/npm and Python 3.12. Set `ANDROID_HOME` to your SDK directory and `ANDROID_NDK_HOME` if the NDK is not installed at `$ANDROID_HOME/ndk/27.1.12297006`. The build downloads the pinned QuickJS 2026-06-04 source from bellard.org, verifies SHA-256, and cross-compiles an executable for arm64-v8a and x86_64. Subsequent builds reuse the verified archive in `android/app/build/quickjs-source`. Network access to PyPI is needed on the first build to resolve pinned `yt-dlp==2026.11.23` and `yt-dlp-ejs==0.8.0`. From the repository root run:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\android\build-apk.ps1
```

The Gradle `bundleWeb` task runs `npm run build` and copies `dist/` into APK assets. The resulting debug APK is `android/app/build/outputs/apk/debug/app-debug.apk`; install with `adb install -r <path>`. A debug APK is signed with the machine's Android debug key; distribute a separately signed release APK for stable updates. Keep the same application ID and signing key across updates.

On-device startup extracts the bundled UI only when the APK changes, rather than on every launch. The loopback server uses a stable port so WebView preferences persist across subsequent launches. Older preview builds used a random port and their WebView preferences may not carry over; their music and playlists remain untouched.

DJ mode is opt-in on the playlist screen and in Customize. On supported devices, overlapping playback uses Web Audio gain controls for an equal-power volume crossfade; it does not time-stretch, detect BPM/key, or automatically match beats. Reorder playlist and queue tracks with the up/down buttons; hold a song for actions. Preloading warms the next remote URLs and the next deck's audio metadata, even with DJ disabled, and never saves a song as an offline download. YouTube access and extraction are only necessary for tracks that have not been downloaded to the library. Previously saved YouTube tracks are identified by the ` - yt-<video-id>` suffix on their filename and are preferred when a playlist refers to the original video ID.

## Screen-off playback and native shell

`PlaybackService` is a `mediaPlayback` foreground service started by the page through `window.AfterGlowNative.update(state)`. While audio is playing it holds a partial wake lock and a Wi-Fi lock, publishes a platform `MediaSession` with title, artist and album art, and shows a MediaStyle notification. Notification, lock-screen, headset and Bluetooth buttons are sent back into the page as `window.__afterglowNative.command(...)` with `play`, `pause`, `toggle`, `next`, `previous`, `seek` or `stop`. The WebView keeps decoding audio, so the two-deck crossfade and the Web Audio visualizer work exactly as in the foreground. Paused playback releases both locks. Dismissing the notification or destroying the Activity stops the service.

Android 13+ asks for notification permission on first launch. Without it, audio still plays but the notification is hidden by the system. The Activity is edge-to-edge on Android 15, applies system-bar, cutout and keyboard insets to the WebView, supplies a dark splash screen, routes predictive back into the page, and exposes only light haptics. It does not call `WebView.onPause()` when the Activity stops, because that suspends the HTML audio elements; the foreground service is what keeps the process alive. The UI's DM Sans and Manrope files are bundled, so startup makes no font request.

The service path has been compiled, linted and exercised at the JavaScript bridge level, but screen-off continuity still needs a physical device: the emulator cannot prove how an OEM battery manager treats the process.

Imports use Android's system audio file picker (SAF); the uploaded copy and YouTube saves live in the app-specific external files `Music` directory (fallback to internal files if unavailable). Playlists are in internal app files and likes/queue/preferences are in WebView localStorage. **All persist through normal updates, not uninstall/clear-data.** File-manager visibility varies by Android version; use the Local tab's importer. Deleting a track from Local deletes the app-owned copy, not its original SAF document. Downloads are not converted to MP3; the selected original audio format is stored for offline playback.

The APK includes QuickJS 2026-06-04 as `libqjs.so` (an executable extracted into Android's `nativeLibraryDir`) and `yt-dlp-ejs==0.8.0`, matching yt-dlp's pinned companion version. The Activity passes the executable's full path to the Python server, which configures `js_runtimes={"quickjs": {"path": ...}}` for both search and video extraction. The build omits QuickJS's interactive REPL; file-script execution, used by yt-dlp, remains available. The runtime does **not** use WebView JavaScript. QuickJS's MIT license is bundled at `assets/licenses/QuickJS-LICENSE.txt` (upstream: https://bellard.org/quickjs/). No ffmpeg is bundled: formats needing conversion or merging still won't work.

The on-device API resolves an audio source once per video and caches it, and search warms the first result so the next tap starts faster. Downloads are fetched as parallel byte ranges when the source supports them, and `GET /api/save-status/<id>` reports the current phase, downloaded bytes, total bytes and percentage so the UI can show live progress.

Online playback still depends on YouTube access and yt-dlp extraction; restricted videos, live streams, unavailable formats, or YouTube API changes can break it. On an Android x86_64 emulator, the installed APK served its UI, returned 18 live YouTube search results, resolved track metadata, streamed audio with HTTP range support, downloaded a short track to the app library, and served that track offline. A local audio import, playlist save, and preservation of both across `adb install -r` were also verified. Audible WebView playback and physical-phone behavior have not been verified, and the screen-off foreground-service path specifically needs a real device test.

Run offline API smoke tests with `python android/test_server.py`. These test contract, storage, and runtime configuration, not Android process execution, media playback, or live YouTube.
