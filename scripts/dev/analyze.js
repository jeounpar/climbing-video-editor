// Dev tool: node_modules/.bin/electron scripts/dev/analyze.js <video> <out.json>
// Runs the same person tracking the app uses and writes the tracks as JSON.
const { app, BrowserWindow, protocol, ipcMain } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const { Readable } = require('node:stream');
const ROOT = path.resolve(__dirname, '..', '..');
const [video, out] = process.argv.slice(2).map((p) => path.resolve(p));
protocol.registerSchemesAsPrivileged([{ scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } }]);
const types = { '.html': 'text/html', '.mjs': 'text/javascript', '.js': 'text/javascript', '.wasm': 'application/wasm', '.mp4': 'video/mp4', '.onnx': 'application/octet-stream' };
app.whenReady().then(() => {
  protocol.handle('app', (req) => {
    const u = new URL(req.url);
    const file = u.pathname.startsWith('/__media/') ? video : path.join(ROOT, decodeURIComponent(u.pathname));
    const size = fs.statSync(file).size;
    const m = /bytes=(\d+)-(\d*)/.exec(req.headers.get('range') || '');
    const headers = { 'content-type': types[path.extname(file)] || 'application/octet-stream', 'accept-ranges': 'bytes' };
    if (m) {
      const s = +m[1], e = m[2] ? +m[2] : size - 1;
      return new Response(Readable.toWeb(fs.createReadStream(file, { start: s, end: e })), { status: 206, headers: { ...headers, 'content-range': `bytes ${s}-${e}/${size}`, 'content-length': String(e - s + 1) } });
    }
    return new Response(Readable.toWeb(fs.createReadStream(file)), { headers: { ...headers, 'content-length': String(size) } });
  });
  const win = new BrowserWindow({ show: false, webPreferences: { preload: path.join(__dirname, 'preload.js'), backgroundThrottling: false } });
  ipcMain.on('dev-result', (_e, json) => { const r = JSON.parse(json); if (r.sheet) { fs.writeFileSync(out.replace(/\.json$/, '.jpg'), Buffer.from(r.sheet.split(',')[1], 'base64')); delete r.sheet; } for (const [name, url] of Object.entries(r.files || {})) fs.writeFileSync(out.replace(/\.json$/, `-${name}.png`), Buffer.from(url.split(',')[1], 'base64')); delete r.files; fs.writeFileSync(out, JSON.stringify(r)); app.quit(); });
  win.webContents.on('console-message', (_e, _l, msg) => console.log('[page]', msg));
  win.loadURL('app://app/src/renderer/' + (process.env.DEV_PAGE || 'devtest') + '.html?v=' + encodeURIComponent('app://app/__media/v.mp4') + (process.env.FORCE_DETECTOR ? '&force=1' : '') + (process.env.SEG_MODEL ? '&model=' + encodeURIComponent(process.env.SEG_MODEL) : ''));
});
