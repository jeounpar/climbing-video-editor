// Virtual camera: turns the climber's track into a smooth, hand-held-looking crop path.
// Everything is normalized to the source frame (0..1), so the same path drives preview and export.

export const FPS = 30;

export const FORMATS = {
  reels: { label: '릴스', ratio: '9:16', w: 1080, h: 1920, safe: { top: 0.14, bottom: 0.35, left: 0.06, right: 0.06 } },
  post45: { label: '게시물', ratio: '4:5', w: 1080, h: 1350, safe: null },
  post34: { label: '게시물', ratio: '3:4', w: 1080, h: 1440, safe: null },
  square: { label: '게시물', ratio: '1:1', w: 1080, h: 1080, safe: null },
};

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const lerp = (a, b, k) => a + (b - a) * k;

// Resample track samples onto a regular grid; gaps are bridged linearly, ends are held.
export function resample(samples, duration, fps = FPS) {
  const n = Math.max(1, Math.round(duration * fps));
  const keys = ['x', 'y', 'w', 'h'];
  const out = { x: new Float32Array(n), y: new Float32Array(n), w: new Float32Array(n), h: new Float32Array(n) };
  if (!samples.length) {
    out.x.fill(0.5);
    out.y.fill(0.5);
    out.w.fill(0.2);
    out.h.fill(0.5);
    return out;
  }
  let j = 0;
  for (let i = 0; i < n; i++) {
    const t = i / fps;
    while (j < samples.length - 2 && samples[j + 1].t < t) j++;
    const a = samples[j];
    const b = samples[Math.min(j + 1, samples.length - 1)];
    const k = b.t > a.t ? clamp((t - a.t) / (b.t - a.t), 0, 1) : 0;
    for (const key of keys) out[key][i] = lerp(a[key], b[key], k);
  }
  return out;
}

export function gaussianSmooth(arr, sigmaFrames) {
  if (sigmaFrames < 0.3) return Float32Array.from(arr);
  const r = Math.ceil(sigmaFrames * 3);
  const kernel = [];
  for (let i = -r; i <= r; i++) kernel.push(Math.exp((-i * i) / (2 * sigmaFrames * sigmaFrames)));
  const out = new Float32Array(arr.length);
  for (let i = 0; i < arr.length; i++) {
    let sum = 0;
    let wsum = 0;
    for (let k = -r; k <= r; k++) {
      const idx = clamp(i + k, 0, arr.length - 1);
      sum += arr[idx] * kernel[k + r];
      wsum += kernel[k + r];
    }
    out[i] = sum / wsum;
  }
  return out;
}

export function medianFilter(arr, radius) {
  const out = new Float32Array(arr.length);
  const buf = [];
  for (let i = 0; i < arr.length; i++) {
    buf.length = 0;
    for (let k = Math.max(0, i - radius); k <= Math.min(arr.length - 1, i + radius); k++) buf.push(arr[k]);
    buf.sort((a, b) => a - b);
    out[i] = buf[buf.length >> 1];
  }
  return out;
}

// A camera operator: ignores small wiggles (dead zone), then follows like a damped spring.
function follow(target, omega, deadZone, fps) {
  const n = target.length;
  const out = new Float32Array(n);
  const dt = 1 / fps;
  const sub = 4;
  let pos = target[0];
  let vel = 0;
  for (let i = 0; i < n; i++) {
    const err = target[i] - pos;
    const dz = typeof deadZone === 'number' ? deadZone : deadZone[i];
    const goal = pos + Math.sign(err) * Math.max(0, Math.abs(err) - dz);
    for (let s = 0; s < sub; s++) {
      const acc = omega * omega * (goal - pos) - 2 * omega * vel;
      vel += (acc * dt) / sub;
      pos += (vel * dt) / sub;
    }
    out[i] = pos;
  }
  return out;
}

const shift = (arr, frames) => {
  const out = new Float32Array(arr.length);
  for (let i = 0; i < arr.length; i++) out[i] = arr[clamp(i + frames, 0, arr.length - 1)];
  return out;
};

const sway = (t, p) =>
  (Math.sin(2 * Math.PI * 0.31 * t + p) + 0.6 * Math.sin(2 * Math.PI * 0.73 * t + p * 2.3 + 1) + 0.3 * Math.sin(2 * Math.PI * 1.37 * t + p * 3.1 + 2)) / 1.9;

/**
 * @param samples  target track samples [{t,x,y,w,h}]
 * @param opts     { duration, srcW, srcH, outW, outH, smooth 0..1, shake 0..1, zoom 0..1 }
 * @returns { fps, n, cx, cy, z, widthFrac } where z is crop height / source height and
 *          widthFrac(i) is crop width / source width.
 */
export function buildCameraPath(samples, opts) {
  const fps = opts.fps || FPS;
  const { duration, srcW, srcH, outW, outH } = opts;
  const smooth = opts.smooth ?? 0.6;
  const shake = opts.shake ?? 0.35;
  const zoom = opts.zoom ?? 0.5;
  const srcAspect = srcW / srcH;
  const outAspect = outW / outH;
  const wOverZ = outAspect / srcAspect; // crop width fraction = z * wOverZ

  const tr = resample(samples, duration, fps);
  const n = tr.x.length;

  // Zoom: keep the climber at a steady share of the frame height; change it only slowly.
  const fill = lerp(0.24, 0.62, zoom);
  const zMax = Math.min(1, 1 / wOverZ);
  // Zooming in enlarges pixels; allow about 2x, but always leave some room to follow on small sources.
  const zMin = Math.max(0.22, Math.min(outH / (2.2 * srcH), 0.6 * zMax));
  const bodyH = gaussianSmooth(medianFilter(tr.h, Math.round(0.8 * fps)), 1.4 * fps);
  const zRaw = new Float32Array(n);
  for (let i = 0; i < n; i++) zRaw[i] = clamp(bodyH[i] / fill, zMin, zMax);
  const z = gaussianSmooth(follow(zRaw, 1.2, 0.02, fps), 0.5 * fps);

  // Follow: aim a little above the body centre so there is room in the direction of travel.
  const omega = lerp(7, 1.6, smooth);
  const look = Math.round((0.55 / omega) * fps);
  const tx = shift(gaussianSmooth(tr.x, 0.18 * fps), look);
  const tyBase = shift(gaussianSmooth(tr.y, 0.18 * fps), look);
  const ty = new Float32Array(n);
  const dzX = new Float32Array(n);
  const dzY = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    ty[i] = tyBase[i] - 0.06 * z[i];
    dzX[i] = 0.05 * z[i] * wOverZ * (0.5 + smooth);
    dzY[i] = 0.04 * z[i] * (0.5 + smooth);
  }
  const cx = follow(tx, omega, dzX, fps);
  const cy = follow(ty, omega, dzY, fps);

  const amp = shake * 0.014;
  for (let i = 0; i < n; i++) {
    const t = i / fps;
    z[i] = clamp(z[i] * (1 + shake * 0.006 * sway(t * 0.6, 5.1)), zMin, zMax);
    const halfW = (z[i] * wOverZ) / 2;
    const halfH = z[i] / 2;
    cx[i] = clamp(cx[i] + amp * z[i] * wOverZ * sway(t, 1.3), halfW, 1 - halfW);
    cy[i] = clamp(cy[i] + amp * z[i] * sway(t, 4.1), halfH, 1 - halfH);
  }
  return { fps, n, cx, cy, z, wOverZ };
}

const pct = (arr, p) => {
  const s = [...arr].sort((a, b) => a - b);
  return s[clamp(Math.round(p * (s.length - 1)), 0, s.length - 1)];
};

// Finds the part of the clip where the climber is off the ground.
export function detectClimb(samples, duration, pad = { before: 1.5, after: 1.2 }) {
  const whole = { start: 0, end: duration, found: false };
  if (samples.length < 8) return whole;
  const feet = samples.map((s) => s.y + s.h / 2);
  const ground = pct(feet, 0.95);
  const nearGround = samples.filter((s, i) => feet[i] > ground - 0.03).map((s) => s.h);
  const body = pct(nearGround.length ? nearGround : samples.map((s) => s.h), 0.5);
  const threshold = ground - 0.3 * body;
  const runs = [];
  let cur = null;
  samples.forEach((s, i) => {
    if (feet[i] < threshold) {
      if (cur && s.t - cur.end < 1.5) cur.end = s.t;
      else runs.push((cur = { start: s.t, end: s.t }));
    }
  });
  const longest = runs.sort((a, b) => b.end - b.start - (a.end - a.start))[0];
  if (!longest || longest.end - longest.start < 1.5) return whole;
  // Widen the run to the moments the feet actually left and returned to the ground, so a slow
  // or low start is not cut off.
  const near = ground - 0.08 * body;
  let a = samples.findIndex((p) => p.t >= longest.start);
  let b = samples.length - 1;
  while (b > 0 && samples[b].t > longest.end) b--;
  while (a > 0 && feet[a - 1] < near && samples[a].t - samples[a - 1].t < 1.5) a--;
  while (b < samples.length - 1 && feet[b + 1] < near && samples[b + 1].t - samples[b].t < 1.5) b++;
  let start = Math.max(0, samples[a].t - pad.before);
  let end = Math.min(duration, samples[b].t + pad.after);
  if (start < 1) start = 0;
  if (duration - end < 1) end = duration;
  return { start, end, found: true };
}

const even = (v) => Math.max(2, Math.round(v / 2) * 2);

/**
 * Turns a camera path into what FFmpeg needs for [start, start+duration):
 * a fixed pre-crop around everything the camera will see, then a per-frame resize
 * and a fixed-size crop whose position moves every frame.
 */
export function toRenderPlan(path, { srcW, srcH, outW, outH, start, duration }) {
  const { fps } = path;
  const first = clamp(Math.round(start * fps), 0, path.n - 1);
  const count = Math.max(1, Math.min(Math.round(duration * fps), path.n - first));
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (let i = first; i < first + count; i++) {
    const ch = path.z[i] * srcH;
    const cw = ch * (outW / outH);
    x0 = Math.min(x0, path.cx[i] * srcW - cw / 2);
    x1 = Math.max(x1, path.cx[i] * srcW + cw / 2);
    y0 = Math.min(y0, path.cy[i] * srcH - ch / 2);
    y1 = Math.max(y1, path.cy[i] * srcH + ch / 2);
  }
  const px = clamp(Math.floor((x0 - 2) / 2) * 2, 0, srcW - 2);
  const py = clamp(Math.floor((y0 - 2) / 2) * 2, 0, srcH - 2);
  const precrop = {
    x: px,
    y: py,
    w: Math.min(even(Math.ceil(x1 + 2 - px)), Math.floor((srcW - px) / 2) * 2),
    h: Math.min(even(Math.ceil(y1 + 2 - py)), Math.floor((srcH - py) / 2) * 2),
  };
  const lines = [];
  let scale0 = null;
  let crop0 = null;
  for (let k = 0; k < count; k++) {
    const i = first + k;
    const ch = path.z[i] * srcH;
    const s = outH / ch;
    const w = Math.max(outW, even(precrop.w * s));
    const h = Math.max(outH, even(precrop.h * s));
    const sx = w / precrop.w;
    const sy = h / precrop.h;
    const x = clamp(Math.round((path.cx[i] * srcW - precrop.x) * sx - outW / 2), 0, w - outW);
    const y = clamp(Math.round((path.cy[i] * srcH - precrop.y) * sy - outH / 2), 0, h - outH);
    if (k === 0) {
      scale0 = { w, h };
      crop0 = { x, y };
    }
    const t = Math.max(0, k / fps - 0.004).toFixed(4);
    lines.push(`${t} scale@s width ${w}, scale@s height ${h}, crop@c x ${x}, crop@c y ${y};`);
  }
  return { precrop, scale0, crop0, commands: lines.join('\n') + '\n', frames: count, duration: count / fps };
}
