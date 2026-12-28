// Dev tool: node scripts/dev/path-metrics.mjs <tracks.json>...
// Prints how restless the virtual camera is for tracking results saved by scripts/dev/analyze.js.
import fs from 'node:fs';
import { buildCameraPath, FORMATS } from '../../src/shared/camera.mjs';

const f = FORMATS.reels;
for (const file of process.argv.slice(2)) {
  const r = JSON.parse(fs.readFileSync(file, 'utf8'));
  const tr = r.tracks.find((t) => t.id === r.targetId);
  const p = buildCameraPath(tr.samples, { duration: r.duration, srcW: 1080, srcH: 1440, outW: f.w, outH: f.h, smooth: 0.6, shake: Number(process.env.SHAKE ?? 0.12), zoom: 0.5 });
  const stats = (a, scale) => {
    let acc = 0, rev = 0, lastSign = 0, travel = 0;
    for (let i = 2; i < a.length; i++) {
      const v1 = (a[i - 1] - a[i - 2]) * p.fps, v2 = (a[i] - a[i - 1]) * p.fps;
      acc += ((v2 - v1) * p.fps / scale) ** 2;
      travel += Math.abs(v2) / p.fps / scale;
      const s = Math.abs(v2) < 0.004 * scale ? 0 : Math.sign(v2);
      if (s && lastSign && s !== lastSign) rev++;
      if (s) lastSign = s;
    }
    return { rmsAcc: Math.sqrt(acc / a.length).toFixed(3), reversalsPerMin: (rev / (r.duration / 60)).toFixed(1), travel: travel.toFixed(2) };
  };
  const zs = Array.from(p.z);
  // Units: crop-heights. Climber offset = how far the climber sits from the crop centre.
  let maxOff = 0;
  for (const s of tr.samples) { const i = Math.min(p.n - 1, Math.round(s.t * p.fps)); maxOff = Math.max(maxOff, Math.abs(s.y - p.cy[i]) / p.z[i], Math.abs(s.x - p.cx[i]) / (p.z[i] * p.wOverZ)); }
  console.log(file.split(/[\\/]/).pop(), 'x', JSON.stringify(stats(p.cx, 0.5)), 'y', JSON.stringify(stats(p.cy, 0.5)), 'zoom range', Math.min(...zs).toFixed(3) + '-' + Math.max(...zs).toFixed(3), 'zoom', JSON.stringify(stats(p.z, 0.5)), 'max climber offset', maxOff.toFixed(2));
}
