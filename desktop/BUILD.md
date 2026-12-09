# Windows desktop build

From the repository root, run `npm ci` and `npm run desktop:build` on Windows.
The portable executable is written to `desktop/release/After-Glow-1.0.0-portable.exe`.
The build script downloads the pinned, SHA-256-verified official Windows
standalone `yt-dlp.exe` if missing; both that binary and release outputs are
ignored by Git. The packaged app prepends its bundled downloader directory to
PATH, so end users do not need Python, yt-dlp, or a global Node installation.
For development, use `npm run desktop` after installing `yt-dlp` on PATH.
The Windows icon is `desktop/icon.ico` (editable generator:
`python desktop/make_icon.py`, which requires Pillow).
If C: lacks space for electron-builder's unpacked staging tree, the builder
output can be overridden with
`npm exec -- electron-builder --win portable --x64 --config.directories.output=D:\afterglow-desktop-build`
after `npm run build` and the downloader script; copy only the final portable
EXE back to `desktop/release/`.

Tracks live in `%USERPROFILE%\Music\after glow audio`; playlists live in
`%APPDATA%\After Glow\playlists.json`. These paths persist across upgrades and
are not packaged in the executable. The server also copies any legacy audio
directory beside the portable executable on launch, without removing its
source. Portable executables are unsigned; Windows SmartScreen may display a
publisher warning until a release is code-signed.
