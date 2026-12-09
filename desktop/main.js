import { app, BrowserWindow, dialog, shell } from 'electron';
import express from 'express';
import { promises as fs } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { app as webApp, migrateLegacyAudio } from '../server/index.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.join(root, 'dist');
let server;
let window;

app.setName('After Glow');

// The server's existing Windows defaults use %USERPROFILE%\Music for audio
// and %APPDATA%\After Glow for playlists, outside this replaceable app bundle.

function installBundledDownloader() {
  if (!app.isPackaged) return;
  const bin = path.join(process.resourcesPath, 'bin');
  process.env.PATH = `${bin}${path.delimiter}${process.env.PATH || ''}`;
}

function openExternal(url) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return;
    // Do not hand local application URLs to an external browser.
    if (['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)) return;
    void shell.openExternal(parsed.href);
  } catch {
    // Ignore malformed link targets.
  }
}

function createWindow(origin) {
  window = new BrowserWindow({
    width: 1240,
    height: 840,
    minWidth: 780,
    minHeight: 560,
    backgroundColor: '#111015',
    autoHideMenuBar: true,
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true
    }
  });
  window.webContents.setWindowOpenHandler(({ url }) => {
    openExternal(url);
    return { action: 'deny' };
  });
  window.webContents.on('will-navigate', (event, url) => {
    if (url !== origin && url !== `${origin}/`) {
      event.preventDefault();
      openExternal(url);
    }
  });
  window.on('closed', () => { window = null; });
  void window.loadURL(origin);
}

async function startServer() {
  await fs.access(path.join(dist, 'index.html'));
  installBundledDownloader();
  await migrateLegacyAudio();
  if (app.isPackaged) {
    // Older portable releases may have stored audio beside the executable.
    const executableDir = process.env.PORTABLE_EXECUTABLE_DIR || path.dirname(process.execPath);
    await migrateLegacyAudio(path.join(executableDir, 'after glow audio'));
  }
  webApp.use(express.static(dist));
  webApp.get('*', (_req, res) => res.sendFile(path.join(dist, 'index.html')));
  server = createServer(webApp);
  // Port 0 asks the OS for an available port; never bind a packaged server
  // beyond loopback, and never assume 4173 is free.
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  return `http://127.0.0.1:${server.address().port}`;
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!window) return;
    if (window.isMinimized()) window.restore();
    window.focus();
  });
  app.on('window-all-closed', () => app.quit());
  app.on('before-quit', () => { server?.close(); });
  app.whenReady().then(async () => {
    try {
      createWindow(await startServer());
    } catch (error) {
      server?.close();
      dialog.showErrorBox('After Glow could not start', String(error?.stack || error));
      app.quit();
    }
  });
}
