// Local-only YouTube audio import for KAPPA.
//
// Adds GET /api/yt-audio?url=<youtube link> to the Vite dev and preview servers.
// It runs yt-dlp on your own machine, downloads the audio track to a temp folder
// and sends it back to the browser, which then feeds it into stem separation just
// like an uploaded file. It does not exist in a static deploy (e.g. Netlify).
//
// Requirements: yt-dlp on PATH (Windows: `winget install yt-dlp`), or set the
// YT_DLP_PATH environment variable to its full path. ffmpeg is not needed.
//
// Only download audio you have the right to use; YouTube's Terms of Service
// restrict downloading content without permission.

import { spawn } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';

const YT_HOSTS = new Set([
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'music.youtube.com',
  'youtu.be',
]);
const MAX_SECONDS = 20 * 60; // long videos make for very slow separation
const TIMEOUT_MS = 3 * 60 * 1000;

const MIME = {
  '.m4a': 'audio/mp4',
  '.mp4': 'audio/mp4',
  '.webm': 'audio/webm',
  '.opus': 'audio/ogg',
  '.ogg': 'audio/ogg',
  '.mp3': 'audio/mpeg',
};

function sendJson(res, status, error) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify({ error }));
}

function parseYoutubeUrl(raw) {
  let u;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  if (!YT_HOSTS.has(u.hostname.toLowerCase())) return null;
  return u.toString();
}

function runYtDlp(url, outDir) {
  const bin = process.env.YT_DLP_PATH || 'yt-dlp';
  const args = [
    '--no-playlist',
    '--no-warnings',
    '--match-filter', `duration<=${MAX_SECONDS}`,
    // A single audio-only file, so no ffmpeg merge/convert step is needed.
    '-f', 'bestaudio[ext=m4a]/bestaudio',
    '-o', join(outDir, '%(id)s.%(ext)s'),
    '--no-simulate',
    '--print', '%(title)s',
    '--print', '%(id)s',
    '--print', 'after_move:filepath',
    '--', // everything after this is the URL, never an option
    url,
  ];

  return new Promise((resolve, reject) => {
    // No shell: the URL is passed as one argument and is never interpreted.
    const child = spawn(bin, args, { windowsHide: true });
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(Object.assign(new Error('Download timed out after 3 minutes.'), { status: 504 }));
    }, TIMEOUT_MS);

    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', (e) => {
      clearTimeout(timer);
      if (e.code === 'ENOENT') {
        reject(Object.assign(
          new Error('yt-dlp is not installed or not on PATH. Install it (Windows: winget install yt-dlp), then restart npm run dev.'),
          { status: 501 },
        ));
      } else {
        reject(e);
      }
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      const lines = out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      const filepath = lines.length >= 3 ? lines[lines.length - 1] : '';
      if (code === 0 && filepath) {
        resolve({ title: lines[0], id: lines[1], filepath });
        return;
      }
      if (code === 0) {
        reject(Object.assign(
          new Error(`Video skipped: it is longer than ${MAX_SECONDS / 60} minutes or is a live stream.`),
          { status: 422 },
        ));
        return;
      }
      const reason = err.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).pop() || `yt-dlp exited with code ${code}`;
      reject(Object.assign(new Error(reason.replace(/^ERROR:\s*/, '')), { status: 502 }));
    });
  });
}

async function handle(req, res) {
  const url = parseYoutubeUrl(new URL(req.url, 'http://localhost').searchParams.get('url') || '');
  if (!url) {
    sendJson(res, 400, 'That does not look like a YouTube link.');
    return;
  }

  let outDir;
  try {
    outDir = await mkdtemp(join(tmpdir(), 'kappa-yt-'));
    const { title, id, filepath } = await runYtDlp(url, outDir);
    const { size } = await stat(filepath);
    const ext = extname(filepath).toLowerCase();

    res.statusCode = 200;
    res.setHeader('Content-Type', MIME[ext] || 'application/octet-stream');
    res.setHeader('Content-Length', size);
    res.setHeader('X-Audio-Title', encodeURIComponent(title));
    res.setHeader('X-Audio-Id', encodeURIComponent(id));
    res.setHeader('X-Audio-Ext', ext.replace('.', ''));
    res.setHeader('Access-Control-Expose-Headers', 'X-Audio-Title, X-Audio-Id, X-Audio-Ext');
    res.setHeader('Cache-Control', 'no-store');

    const stream = createReadStream(filepath);
    stream.on('error', () => res.destroy());
    res.on('close', () => rm(outDir, { recursive: true, force: true }).catch(() => {}));
    stream.pipe(res);
  } catch (e) {
    if (outDir) rm(outDir, { recursive: true, force: true }).catch(() => {});
    if (!res.headersSent) sendJson(res, e.status || 500, e.message || 'Could not fetch audio.');
    else res.destroy();
  }
}

export function youtubeAudioPlugin() {
  const middleware = (req, res, next) => {
    if (!req.url || !req.url.startsWith('/api/yt-audio')) return next();
    if (req.method !== 'GET') return sendJson(res, 405, 'Use GET.');
    handle(req, res);
  };
  return {
    name: 'kappa-youtube-audio',
    configureServer(server) { server.middlewares.use(middleware); },
    configurePreviewServer(server) { server.middlewares.use(middleware); },
  };
}
