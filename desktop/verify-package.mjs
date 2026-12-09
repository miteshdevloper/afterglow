import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const defaultOutput = path.join(path.dirname(fileURLToPath(import.meta.url)), 'release');
const output = path.resolve(process.argv[2] || defaultOutput);
const resources = path.join(output, 'win-unpacked', 'resources');
const app = path.join(resources, 'app');

for (const item of ['desktop/main.js', 'server/index.js', 'dist/index.html', 'node_modules/express/package.json']) {
  assert(existsSync(path.join(app, item)), `Missing packaged file: ${item}`);
}
assert(existsSync(path.join(resources, 'bin', 'yt-dlp.exe')), 'Missing bundled yt-dlp.exe');
for (const item of ['after glow audio', 'src', 'node_modules/vite', 'node_modules/electron']) {
  assert(!existsSync(path.join(app, item)), `Unexpected packaged file: ${item}`);
}
assert(!existsSync(path.join(resources, 'app.asar')), 'The server requires a real cwd, not app.asar');
console.log('Packaged server, UI, Express and yt-dlp found; source audio and dev dependencies excluded.');
