# After Glow

A personal YouTube music browser. Search videos without an API key, stream their audio without downloading a full track first, build a queue, save favorites, import local audio, customize the appearance, and download only when you choose to.

## Requirements

- Node.js 20+
- `yt-dlp` on your PATH (run `yt-dlp --version` to check). Keep it updated as YouTube changes.

## Run

```sh
npm install
npm run dev
```

Open **http://127.0.0.1:4173**. To run the optimized build: `npm run build` then `NODE_ENV=production npm start` (on PowerShell: `$env:NODE_ENV='production'; npm start`).

The app binds to localhost, not your public network. Search and stream URL resolution run through `yt-dlp`; audio bytes stream through the local server with HTTP range support. Playback does **not** download a track into a server cache. Clicking Download saves the selected track to your durable local library in the source audio format (usually `.m4a`, sometimes `.webm`), which then appears in Local music.

**Local library:** The source of truth is `%USERPROFILE%\Music\after glow audio` on Windows (or `~/Music/after glow audio` elsewhere), **outside the app/project directory**. To choose another durable location, set `AFTER_GLOW_AUDIO_DIR` before starting the server (PowerShell: `$env:AFTER_GLOW_AUDIO_DIR='D:\Music\after glow audio'; npm run dev`). Keep the same override on subsequent starts. Copy MP3, M4A, WAV, FLAC, OGG, AAC, OPUS or WEBM files into this directory (subfolders work), then open Local music or press Refresh folder. The app checks for folder changes every 10 seconds while that view is open. Import and Download write to this directory; local playback and the library API read from it. Removing a local track in the app asks for confirmation because it **deletes the canonical file from disk**. Local music can be played offline.

**Existing libraries and updates:** On startup, the server copies files (including subfolders) from the old project-local `after glow audio/` directory into the canonical directory. It **never moves or deletes the old files**, and it never replaces a destination file. Differing files with the same name are retained with `-legacy-1`, `-legacy-2`, etc. before the extension; repeated starts do not make duplicate copies. The old directory remains for manual inspection/backup and is no longer used for playback or new saves. App updates/reinstalls should replace app code only: do not remove the user data directory or change `AFTER_GLOW_AUDIO_DIR` without moving your library. If an old server process is still running, stop it and start the updated server when convenient; that process keeps writing to its old directory until restarted, and the next startup copies those files too.

Favorites, queue and appearance preferences persist in browser storage. Playlists persist separately at `%APPDATA%\After Glow\playlists.json` on Windows; set `AFTER_GLOW_PLAYLISTS_FILE` to use another durable path. They contain track references and metadata, **not audio files**: removing a playlist never deletes downloaded music. Playlists can mix YouTube tracks and local songs; if a local file is deleted or moved, its old playlist reference will no longer play. Keep the playlist data file when updating or reinstalling. Only download media you have permission to keep.

## Desktop app

See [desktop/BUILD.md](desktop/BUILD.md) for the Windows portable build and its persistent music and playlist locations.

## Android app

See [android/README.md](android/README.md) for the standalone Android build. Imported and saved local audio works offline. Live YouTube search, streaming and download have been tested in an Android emulator; media-session playback and screen-off progression have also been checked on a Motorola Edge 70.

Version 1.2.0 adds a native Android shell. Playback is backed by a `mediaPlayback` foreground service with a partial wake lock and a Wi-Fi lock, so the WebView audio pipeline is not frozen when the display sleeps. A platform `MediaSession` drives lock-screen, notification and Bluetooth controls, with play/pause, previous, next and stop. The splash screen, status/navigation bars and safe-area insets follow the app's dark theme; a containing frame keeps the WebView clear of the three-button navigation and status bars; the system back gesture closes an open sheet before leaving; button presses use native haptics; and DM Sans/Manrope are bundled in the APK instead of requesting Google Fonts at launch. The WebView still decodes audio, preserving DJ crossfade. On a Motorola Edge 70, the media-session position advanced for 60 seconds while the phone was dozing; audible output with the screen off still needs human confirmation.

Version 1.0.1 targets mobile responsiveness: the bundled UI is extracted only when the APK changes, the library is scanned when you open it instead of every ten seconds, the visualizer updates one visible stage at a lower rate, large blur filters are dropped on small screens, and the Local page no longer overflows horizontally. Audio resolution is cached and prefetched for the top result, downloads run in parallel ranged chunks, and the app shows a live percentage with a progress bar while a track is downloading.

## Mobile and visuals

**DJ controls:** Open a playlist and tap **Play playlist in order**, then enable **DJ crossfade** and set the fade time (3–12 seconds). Two audio decks overlap when the next song is ready; otherwise playback advances normally. Queue items play first, are consumed, and can be moved up/down; playlist order can be moved up/down as well. Long-press a song (or use its More button) for Play next, Queue, or Add to playlist. The recommendations panel offers similar songs for the current track that you can choose to queue or save. The next two YouTube URLs are warmed, and the next audio deck preloads only metadata. Even with DJ disabled, ordinary playback reuses the preloaded deck instead of requesting the next song again. Recommendations use local yt-dlp searches—not an external account or hosted service. DJ performs equal-power *volume crossfades*, not beat or BPM matching.

**Playback latency:** Search and queue prefetch can make selected tracks start quickly after their signed audio URL is resolved, but first-time uncached YouTube extraction still depends on the network and YouTube. Prefetch is bounded to avoid excessive requests and never silently downloads entire songs. Compare cold vs warmed tracks separately; a ~1-second *cold* start is not guaranteed.

**Offline playlists:** On startup the library is scanned for downloaded tracks; playlist references to their original YouTube IDs then play directly from the downloaded file, with an OFFLINE badge. Downloads and playlists remain separate, so reorder operations never modify audio. If a local copy cannot play, playback tries online once, then skips unavailable tracks rather than stopping the entire playlist. Local filenames containing ` - yt-<video-id>` are recognized as saved YouTube songs; arbitrary imports remain local-only.

Playback regression checks: `npm test` tests the deck handoff and offline-source selection; `python android/test_server.py` tests the standalone backend. For the optional interactive browser smoke test, install Playwright and its Chromium browser, serve the built UI with `node server/index.js`, then run `node tests/ui-smoke.mjs`. It verifies that a mobile playlist automatically advances between two downloaded songs without contacting the stream endpoint.

The mobile layout uses a dark graphite-steel iPod-inspired shell with a simple, full-width charcoal song picker instead of a featured dashboard. Tap a song to play it, or use its three-dot menu for favorites, queue and playlist actions; mobile libraries open as lists by default, while the grid option remains available. The now-playing display retains the Wave / Artwork switch, fullscreen listening and a functional click-wheel-style player (Menu, previous, play/pause, next, queue). The wave reads frequency bands from decoded music via Web Audio. The opening screen splits a shiny LJ monogram apart without delaying startup; Android's system splash and launcher icon also use LJ. Customize still includes a visual-intensity slider, three backdrop styles, four preset accents and optional artwork-derived accents. System reduced-motion preferences and the ambient-motion switch disable nonessential motion and audio-reactive animation.

Local music and playlists can be browsed as cover grids or lists. Local collections support text filtering and sorting by recently added, title or artist. Use the playlist button on any track to add it to an existing or new mix.

**Fullscreen listening:** Select the maximize icon on either visual stage. The visual fills the screen, with unobtrusive transport controls and a Minimize button; Escape also exits. It uses browser fullscreen when supported and falls back to a full-viewport overlay.

## Update safety

Downloaded and imported music never belongs in `dist/`, `node_modules/` or an installer-managed app directory. Preserve `%USERPROFILE%\Music\after glow audio` (or the configured `AFTER_GLOW_AUDIO_DIR`) when updating the app. The project-local `after glow audio/` is retained as a migration backup only; the new canonical folder is the source of truth. Run `npm test` to verify non-destructive migration and upgrade behavior.
