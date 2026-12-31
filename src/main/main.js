'use strict';
const { app, BrowserWindow, ipcMain, dialog, protocol, shell } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const crypto = require('node:crypto');
const { Readable } = require('node:stream');
const ff = require('./ffmpeg');

const ROOT = path.resolve(__dirname, '..', '..');
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json',
  '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.mp4': 'video/mp4',
  '.m4a': 'audio/mp4',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.aac': 'audio/aac',
  '.ogg': 'audio/ogg',
  '.flac': 'audio/flac',
};

protocol.registerSchemesAsPrivileged([
  { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } },
]);

let win = null;
// Local media the renderer may read: only files the user picked, plus our own temp files.
const allowedMedia = new Set();
const workDir = () => path.join(app.getPath('temp'), 'climb-cut');

function allow(p) {
  allowedMedia.add(path.resolve(p));
  return p;
}

async function serveFile(file, request) {
  let stat;
  try {
    stat = await fsp.stat(file);
  } catch {
    return new Response('not found', { status: 404 });
  }
  const type = MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';
  const range = /^bytes=(\d*)-(\d*)$/.exec(request.headers.get('range') || '');
  const headers = { 'content-type': type, 'accept-ranges': 'bytes', 'cache-control': 'no-store' };
  if (range && stat.size > 0) {
    let start = range[1] ? parseInt(range[1], 10) : 0;
    let end = range[2] ? parseInt(range[2], 10) : stat.size - 1;
    if (!range[1] && range[2]) {
      start = Math.max(0, stat.size - parseInt(range[2], 10));
      end = stat.size - 1;
    }
    end = Math.min(end, stat.size - 1);
    if (start > end) return new Response('bad range', { status: 416 });
    headers['content-range'] = `bytes ${start}-${end}/${stat.size}`;
    headers['content-length'] = String(end - start + 1);
    return new Response(Readable.toWeb(fs.createReadStream(file, { start, end })), { status: 206, headers });
  }
  headers['content-length'] = String(stat.size);
  return new Response(Readable.toWeb(fs.createReadStream(file)), { status: 200, headers });
}

function registerProtocol() {
  protocol.handle('app', (request) => {
    const url = new URL(request.url);
    // Media is served from the same origin as the page so frames can be read back for analysis.
    if (url.hostname === 'app' && url.pathname.startsWith('/__media/')) {
      const file = path.resolve(decodeURIComponent(url.pathname.slice('/__media/'.length)));
      if (!allowedMedia.has(file)) return new Response('forbidden', { status: 403 });
      return serveFile(file, request);
    }
    if (url.hostname === 'app') {
      const rel = decodeURIComponent(url.pathname).replace(/^\/+/, '');
      const file = path.resolve(ROOT, rel);
      if (!file.startsWith(ROOT + path.sep)) return new Response('forbidden', { status: 403 });
      return serveFile(file, request);
    }
    return new Response('not found', { status: 404 });
  });
}

function createWindow() {
  win = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 1080,
    minHeight: 680,
    backgroundColor: '#0f1115',
    title: 'Climb Cut',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });
  win.loadURL('app://app/src/renderer/index.html');
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  // Development only: run a script inside the window (used by scripts/dev/e2e.js).
  if (!app.isPackaged && process.env.CLIMBCUT_DEV_SCRIPT) {
    win.webContents.on('console-message', (_e, _level, message) => console.log('[page]', message));
    win.webContents.once('did-finish-load', () => require(path.resolve(process.env.CLIMBCUT_DEV_SCRIPT))({ win, app, allow }));
  }
  win.on('closed', () => {
    win = null;
  });
}

const send = (channel, payload) => {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
};

const VIDEO_EXT = ['mp4', 'mov', 'm4v', 'mkv', 'avi', 'webm'];
const AUDIO_EXT = ['mp3', 'm4a', 'wav', 'aac', 'flac', 'ogg'];

function hashOf(file, stat) {
  return crypto.createHash('sha1').update(`${file}|${stat.size}|${stat.mtimeMs}`).digest('hex').slice(0, 16);
}

ipcMain.handle('pick-videos', async () => {
  const r = await dialog.showOpenDialog(win, {
    title: '클라이밍 영상 선택',
    properties: ['openFile', 'multiSelections'],
    filters: [{ name: '영상', extensions: VIDEO_EXT }],
  });
  return r.canceled ? [] : r.filePaths;
});

ipcMain.handle('pick-music', async () => {
  const r = await dialog.showOpenDialog(win, {
    title: '음악 파일 선택',
    properties: ['openFile'],
    filters: [{ name: '음악', extensions: AUDIO_EXT }],
  });
  return r.canceled ? null : r.filePaths[0];
});

ipcMain.handle('pick-folder', async () => {
  const r = await dialog.showOpenDialog(win, { title: '저장할 폴더 선택', properties: ['openDirectory', 'createDirectory'] });
  return r.canceled ? null : r.filePaths[0];
});

ipcMain.handle('default-out-dir', async () => {
  const dir = path.join(app.getPath('videos'), 'Climb Cut');
  await fsp.mkdir(dir, { recursive: true });
  return dir;
});

ipcMain.handle('is-video', (_e, file) => VIDEO_EXT.includes(path.extname(file).slice(1).toLowerCase()));

// Probe a source video and build a small, seek-friendly proxy for analysis and preview.
ipcMain.handle('prepare-video', async (_e, { id, file }) => {
  const stat = await fsp.stat(file);
  const meta = await ff.probe(file);
  await fsp.mkdir(workDir(), { recursive: true });
  const proxy = path.join(workDir(), `proxy-${hashOf(file, stat)}.mp4`);
  await buildOnce(proxy, (part) => ff.makeProxy(file, part, meta, (p) => send('progress', { id, stage: 'proxy', p })));
  allow(proxy);
  return { meta, proxy };
});

ipcMain.handle('load-music', async (_e, file) => {
  const [meta, pcm] = await Promise.all([ff.probe(file).catch(() => null), ff.decodePcm(file, 11025, 240)]);
  allow(file);
  return { name: path.basename(file), duration: meta ? meta.duration : pcm.length / 11025, sampleRate: 11025, pcm };
});

const jobs = new Map();

async function writeTemp(name, data) {
  await fsp.mkdir(workDir(), { recursive: true });
  const file = path.join(workDir(), name);
  await fsp.writeFile(file, data);
  return file;
}

// Builds into a side file first, so a run that dies midway never leaves a broken cache.
async function buildOnce(file, build) {
  if (await fsp.stat(file).then((found) => found.size > 1000, () => false)) return;
  const part = file + '.part' + path.extname(file);
  await build(part);
  await fsp.rename(part, file);
}

async function uniquePath(dir, base) {
  await fsp.mkdir(dir, { recursive: true });
  const ext = path.extname(base);
  const stem = base.slice(0, base.length - ext.length).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_');
  for (let i = 0; ; i++) {
    const candidate = path.join(dir, i === 0 ? `${stem}${ext}` : `${stem} (${i})${ext}`);
    try {
      await fsp.access(candidate);
    } catch {
      return candidate;
    }
  }
}

// The scene without the climber, from the source itself: sharper than the preview copy, for finding holds.
ipcMain.handle('sharp-plate', async (_e, { file, duration, width, height }) => {
  const stat = await fsp.stat(file);
  await fsp.mkdir(workDir(), { recursive: true });
  const picture = path.join(workDir(), `plate-${hashOf(file, stat)}-${width}x${height}.png`);
  await buildOnce(picture, (part) => ff.makePlate(file, part, duration, width, height));
  return allow(picture);
});

const outlinesFile = (tag) => path.join(workDir(), `outlines-${tag}.gray`);

// The climber's outlines for an export arrive in batches, ahead of the export itself.
ipcMain.handle('append-outlines', async (_e, { tag, bytes }) => {
  if (!/^[a-z0-9]+$/i.test(tag)) throw new Error('bad tag');
  await fsp.mkdir(workDir(), { recursive: true });
  await fsp.appendFile(outlinesFile(tag), bytes);
});

// Files the colour-keep filter needs: the mask of holds to keep, and the climber's outlines or else the scene without the climber.
async function prepareGray(jobId, clip, tag) {
  const { width, height, keepPng, sourceDuration } = clip.gray;
  const gray = { ...clip.gray, keepFile: await writeTemp(`keep-${tag}.png`, Buffer.from(keepPng.split(',')[1], 'base64')) };
  if (gray.person) return { ...gray, personFile: outlinesFile(gray.person.tag) };
  if (!gray.window) return gray;
  const stat = await fsp.stat(clip.src);
  const plateFile = path.join(workDir(), `plate-${hashOf(clip.src, stat)}-${width}x${height}.nut`);
  await buildOnce(plateFile, (part) => ff.makePlate(clip.src, part, sourceDuration, width, height, (child) => jobs.set(jobId, child)));
  return { ...gray, plateFile };
}

async function renderClip(jobId, clip, outFile, onProgress) {
  const tag = crypto.randomBytes(4).toString('hex');
  const graphFile = await writeTemp(`graph-${tag}.txt`, '');
  let labelFile = null;
  if (clip.labelPng) {
    labelFile = await writeTemp(`label-${tag}.png`, Buffer.from(clip.labelPng.split(',')[1], 'base64'));
  }
  let gray = null;
  try {
    if (clip.gray) gray = await prepareGray(jobId, clip, tag);
    await ff.renderClip({ ...clip, gray, graphFile, labelFile, outFile }, onProgress, (child) => jobs.set(jobId, child));
  } finally {
    if (gray) fsp.unlink(gray.keepFile).catch(() => {});
    if (clip.gray && clip.gray.person) fsp.unlink(outlinesFile(clip.gray.person.tag)).catch(() => {});
    fsp.unlink(graphFile).catch(() => {});
    if (labelFile) fsp.unlink(labelFile).catch(() => {});
  }
}

// job: { jobId, outDir, outName, clips: [clip...], music?: {...}, }
// One clip => a normal export. Several clips => rendered one by one, then joined ("시도 모아 보기").
ipcMain.handle('export', async (_e, job) => {
  const outFile = await uniquePath(job.outDir, job.outName);
  const total = job.clips.reduce((s, c) => s + c.duration, 0) || 1;
  const report = (done) => send('progress', { id: job.jobId, stage: 'export', p: Math.min(1, done / total) });
  const temps = [];
  try {
    if (job.clips.length === 1) {
      await renderClip(job.jobId, { ...job.clips[0], music: job.music }, outFile, report);
    } else {
      let done = 0;
      for (const [i, clip] of job.clips.entries()) {
        const part = path.join(workDir(), `part-${job.jobId}-${i}.mp4`);
        temps.push(part);
        await renderClip(job.jobId, { ...clip, music: null }, part, (sec) => report((done + sec) * 0.95));
        done += clip.duration;
      }
      await ff.concat({ parts: temps, music: job.music, total, outFile, listFile: path.join(workDir(), `list-${job.jobId}.txt`) }, (child) =>
        jobs.set(job.jobId, child),
      );
    }
    report(total);
    return { ok: true, outFile };
  } catch (err) {
    fsp.unlink(outFile).catch(() => {});
    return { ok: false, canceled: !!err.canceled, error: String(err.message || err).slice(-600) };
  } finally {
    jobs.delete(job.jobId);
    for (const t of temps) fsp.unlink(t).catch(() => {});
  }
});

ipcMain.handle('cancel-export', (_e, jobId) => {
  const child = jobs.get(jobId);
  if (child) {
    child.canceledByUser = true;
    child.kill();
  }
});

ipcMain.handle('show-in-folder', (_e, file) => shell.showItemInFolder(file));

// Resolves to an empty string, or to the reason the folder could not be opened.
ipcMain.handle('open-folder', async (_e, dir) => {
  await fsp.mkdir(dir, { recursive: true });
  return shell.openPath(dir);
});

app.whenReady().then(() => {
  // The packaged app carries its own icon; run from source, the Dock would show Electron's.
  if (!app.isPackaged && app.dock) app.dock.setIcon(path.join(ROOT, 'build', 'icon.png'));
  registerProtocol();
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  for (const child of jobs.values()) child.kill();
  if (process.platform !== 'darwin') app.quit();
});
