// Dev check: CLIMBCUT_DEV_SCRIPT=scripts/dev/e2e.js E2E_OUT=<dir> E2E_VIDEOS=a.mp4;b.mp4 [E2E_MUSIC=x.wav] [E2E_GRAY=1] [E2E_OUTLINES=1] [E2E_TRIM=start,end] electron .
// Drives the real window: loads clips, waits for analysis, saves screenshots, exports.
const fs = require('node:fs');
const path = require('node:path');
module.exports = async ({ win, app, allow }) => {
  const out = path.resolve(process.env.E2E_OUT);
  const videos = process.env.E2E_VIDEOS.split(';').map((p) => path.resolve(p));
  const js = (code) => win.webContents.executeJavaScript(code, true);
  const shot = async (name) => fs.writeFileSync(path.join(out, name + '.png'), (await win.webContents.capturePage()).toPNG());
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  try {
    await sleep(1500); await shot('0-empty');
    await js(`window.__climbcut.state.outDir = ${JSON.stringify(out)}; window.__climbcut.addFiles(${JSON.stringify(videos)})`);
    await sleep(2500);
    await shot('1-analyzing');
    for (;;) {
      const st = await js(`window.__climbcut.state.clips.map(c => c.status + (c.error ? ':' + c.error : ''))`);
      if (st.every((s) => s === 'ready' || s.startsWith('error'))) { console.log('status', st); break; }
      await sleep(1000);
    }
    console.log('clips', JSON.stringify(await js(`window.__climbcut.state.clips.map(c => ({ n: c.name, target: c.targetId, tracks: c.tracks.length, trim: c.trim, d: c.duration }))`)));
    if (process.env.E2E_TRIM) await js(`(() => { const [start, end] = [${process.env.E2E_TRIM}]; for (const c of window.__climbcut.state.clips) c.trim = { start, end }; })()`);
    if (process.env.E2E_GRAY) {
      await js(`document.getElementById('gray').click()`);
      console.log('gray', JSON.stringify(await js(`window.__climbcut.state.clips.map(c => ({ n: c.name, holds: c.holds ? c.holds.length : null, route: c.route, hue: c.routeHue }))`)));
    }
    if (process.env.E2E_GRAY && process.env.E2E_OUTLINES) {
      const t = Date.now();
      for (;;) {
        const c = await js(`(() => { const c = window.__climbcut.state.clips[0]; return { off: !!c.outlineOff, n: c.outlines ? c.outlines.size : 0, busy: c.outlineProgress != null }; })()`);
        if (c.off || (c.n && !c.busy)) { console.log('outlines', JSON.stringify(c), 'ms', Date.now() - t); break; }
        await sleep(1000);
      }
    }
    if (process.env.E2E_GRAY) {
      // click a hold of another colour, then the same hold again
      const click = `(() => { const c = window.__climbcut.state.clips[0]; const h = c.holds && c.holds.find((x) => x.kind === 'colour' && !(c.route && c.route.kind === 'colour' && ((c.route.low < c.route.high) ? (x.hue >= c.route.low && x.hue < c.route.high) : (x.hue >= c.route.low || x.hue < c.route.high)))); if (!h) return 'no other hold'; const cv = document.querySelector('canvas'); const r = cv.getBoundingClientRect(); const px = Math.floor((h.left + h.right) / 2), py = Math.floor((h.top + h.bottom) / 2); cv.dispatchEvent(new MouseEvent('click', { clientX: r.left + (px + 0.5) / c.plate.width * r.width, clientY: r.top + (py + 0.5) / c.plate.height * r.height, bubbles: true })); return JSON.stringify({ hue: Math.round(h.hue), route: c.route, picked: c.chosen ? c.chosen.size : null, auto: c.auto.size, kept: c.keep.reduce((n, v) => n + (v ? 1 : 0), 0) }); })()`;
      await js(`document.querySelector('[data-view=source]').click()`);
      await sleep(500);
      console.log('pick', await js(click));
      await sleep(500); await shot('2b-picked');
      await js(`document.querySelector('[data-view=result]').click()`); await sleep(500); await shot('2c-picked-result');
      await js(`document.querySelector('[data-view=source]').click()`); await sleep(300);
      if (process.env.E2E_CLICK) {
        const [fx, fy] = process.env.E2E_CLICK.split(',').map(Number);
        console.log('click', await js(`(() => { const c = window.__climbcut.state.clips[0]; const cv = document.querySelector('canvas'); const r = cv.getBoundingClientRect(); const before = c.chosen.size; cv.dispatchEvent(new MouseEvent('click', { clientX: r.left + ${fx} * r.width, clientY: r.top + ${fy} * r.height, bubbles: true })); const id = c.owner[Math.floor(${fy} * c.plate.height) * c.plate.width + Math.floor(${fx} * c.plate.width)]; const h = id ? c.holds[id - 1] : null; return JSON.stringify({ hold: h && { kind: h.kind, hue: h.hue && Math.round(h.hue), score: +h.score.toFixed(2), area: h.area }, before, after: c.chosen.size }); })()`));
        await sleep(500); await shot('2d-clicked');
      }
      await js(`document.getElementById('holdResetBtn').click()`); console.log('reset', await js(`(() => { const c = window.__climbcut.state.clips[0]; return JSON.stringify({ chosen: c.chosen, auto: c.auto.size }); })()`));
      await js(`document.querySelector('[data-view=result]').click()`);
    }
    await js(`document.getElementById('playBtn').click()`);
    await sleep(1500);
    await shot('2-result');
    await js(`document.querySelector('[data-view=source]').click()`);
    await sleep(600);
    await shot('3-source'); console.log('view', await js(`window.__climbcut.state.view + ' ' + document.querySelector('[data-view=source]').className`));
    await js(`document.getElementById('playBtn').click(); document.querySelector('[data-view=result]').click()`);
    if (process.env.E2E_MUSIC) {
      const music = path.resolve(process.env.E2E_MUSIC);
      console.log('music', JSON.stringify(await js(`(async () => { const s = window.__climbcut.state; const m = await window.api.loadMusic(${JSON.stringify(music)}); const { detectBeats } = await import('../shared/beats.mjs'); s.music = { file: ${JSON.stringify(music)}, name: m.name, duration: m.duration, grid: detectBeats(m.pcm, m.sampleRate) }; return { bpm: s.music.grid && s.music.grid.bpm, first: s.music.grid && s.music.grid.first }; })()`)));
    }
    if (process.env.E2E_FPS) await js(`document.querySelector('[data-fps="${process.env.E2E_FPS}"]').click()`);
    const t0 = Date.now();
    await js(`window.__climbcut.exportClips([window.__climbcut.state.clips[0]])`);
    console.log('single export ms', Date.now() - t0);
    if (videos.length > 1) {
      await js(`document.querySelector('[data-format=post45]').click()`);
      const t1 = Date.now();
      await js(`window.__climbcut.exportCompilation(window.__climbcut.checkedClips())`);
      console.log('compilation ms', Date.now() - t1);
    }
    await sleep(300);
    await shot('4-done');
    console.log('toasts', JSON.stringify(await js(`[...document.querySelectorAll('.toast p')].map(p => p.textContent)`)));
  } catch (e) {
    console.log('E2E ERROR', e);
  }
  app.quit();
};
