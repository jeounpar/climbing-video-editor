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

// Slow drift of a hand-held camera: low frequencies only, so it reads as "held" rather than bobbing.
const sway = (t, p) =>
  (Math.sin(2 * Math.PI * 0.11 * t + p) + 0.55 * Math.sin(2 * Math.PI * 0.23 * t + p * 2.3 + 1) + 0.25 * Math.sin(2 * Math.PI * 0.41 * t + p * 3.1 + 2)) / 1.8;

const RATE = 10; // camera planning samples per second
const SPREAD = 0.5; // seconds a containment push is spread over, each way
const ROUND = 0.15; // seconds of blur that rounds the corners containment leaves
const ENVELOPE = 0.3; // seconds of body movement, each way, that must fit in the crop
const HEADROOM = 0.06; // framing sits this much of the crop above the climber, leaving room to move into

// Bounds cross when the body is larger than the crop: centre on the body.
const clampMid = (v, lo, hi) => (lo > hi ? (lo + hi) / 2 : clamp(v, lo, hi));

// Zero-phase blur; edges reflect.
function gaussian(x, sigma) {
  if (sigma <= 0 || x.length < 2) return [...x];
  const r = Math.ceil(sigma * 3);
  const n = x.length;
  return x.map((_, i) => {
    let sum = 0;
    let wsum = 0;
    for (let k = -r; k <= r; k++) {
      let j = i + k;
      if (j < 0) j = -j;
      if (j >= n) j = 2 * (n - 1) - j;
      const w = Math.exp((-k * k) / (2 * sigma * sigma));
      sum += w * x[clamp(j, 0, n - 1)];
      wsum += w;
    }
    return sum / wsum;
  });
}

// Median over +-3 neighbours; the window shrinks near the ends so they are not pulled inward.
function median7(values) {
  return values.map((_, i) => {
    const r = Math.min(3, i, values.length - 1 - i);
    const window = values.slice(i - r, i + r + 1).sort((a, b) => a - b);
    return window[window.length >> 1];
  });
}

// Linear interpolation of (ts, vs) at the given times; the ends are held.
function resampleAt(ts, vs, times) {
  let j = 0;
  return times.map((t) => {
    if (t <= ts[0]) return vs[0];
    if (t >= ts[ts.length - 1]) return vs[vs.length - 1];
    while (ts[j + 1] < t) j++;
    return ts[j + 1] === ts[j] ? vs[j + 1] : lerp(vs[j], vs[j + 1], (t - ts[j]) / (ts[j + 1] - ts[j]));
  });
}

const medianOf = (values) => {
  const s = [...values].sort((a, b) => a - b);
  return s.length ? s[s.length >> 1] : 0;
};

// One sample whose centre jumps off the line between its neighbours while its box nearly doubles
// is a wrong box (a hold or another person merged in), not a move.
function isSpike(path, i, body) {
  if (i < 1 || i + 1 >= path.length) return false;
  const [a, p, b] = [path[i - 1], path[i], path[i + 1]];
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const px = p.x - a.x;
  const py = p.y - a.y;
  const along = clamp((px * dx + py * dy) / Math.max(dx * dx + dy * dy, 1e-9), 0, 1);
  const off = Math.hypot(px - along * dx, py - along * dy);
  const wider = p.w / Math.max((a.w + b.w) / 2, 1);
  const taller = p.h / Math.max((a.h + b.h) / 2, 1);
  return off > 0.15 * body && off > Math.hypot(dx, dy) && Math.max(wider, taller) > 1.8;
}

// Drops detections the camera must not chase: far from their neighbours with a very different size.
function dropGlitches(path) {
  if (path.length <= 6) return path;
  const body = medianOf(path.map((p) => p.h));
  const mx = median7(path.map((p) => p.x));
  const my = median7(path.map((p) => p.y));
  const area = median7(path.map((p) => p.w * p.h));
  return path.filter((p, i) => {
    const jump = Math.hypot(p.x - mx[i], p.y - my[i]) > 0.2 * body;
    const ratio = (p.w * p.h) / Math.max(area[i], 1);
    return !(jump && (ratio > 2.5 || ratio < 0.4)) && !isSpike(path, i, body);
  });
}

/**
 * Dynamic problems (dynos, swings, fast moves) need more room and a quicker camera than static ones.
 * Dynamic when the climber moves faster than one body height per second for at least 5% of the clip.
 * @param samples  track samples in pixels or any unit where x and y share one scale
 */
export function detectStyle(samples) {
  const body = medianOf(samples.map((s) => s.h));
  if (samples.length < 2 || body <= 0) return 'static';
  let fast = 0;
  let total = 0;
  let j = 0;
  for (const p of samples) {
    while (j < samples.length && samples[j].t < p.t + 0.5) j++;
    if (j >= samples.length) break;
    const q = samples[j];
    total++;
    if (Math.hypot(q.x - p.x, q.y - p.y) / (q.t - p.t) / body > 1) fast++;
  }
  return total > 0 && fast / total >= 0.05 ? 'dynamic' : 'static';
}

// Crop height that holds a whole swing, so the camera can stay put instead of chasing each extreme.
function swingEnvelope(path, typicalBody, aspect) {
  const heights = [];
  let lo = 0;
  let hi = 0;
  for (const p of path) {
    while (path[lo].t < p.t - 0.6) lo++;
    while (hi < path.length && path[hi].t <= p.t + 0.6) hi++;
    const window = path.slice(lo, hi);
    const span = Math.max(...window.map((s) => s.x + s.w / 2)) - Math.min(...window.map((s) => s.x - s.w / 2));
    const travel = Math.abs(window[window.length - 1].x - window[0].x);
    if (span <= typicalBody * 0.6 || travel >= span * 0.4) continue;
    const height = Math.max(...window.map((s) => s.y + s.h / 2)) - Math.min(...window.map((s) => s.y - s.h / 2));
    heights.push(Math.max(height, span / aspect));
  }
  // A real swing lasts a while; a couple of noisy samples must not zoom out the whole clip.
  if (heights.length < 3) return 0;
  return heights.sort((a, b) => a - b)[heights.length - 3];
}

// Camera that does not move: as wide as the source allows, centred on where the climber goes.
function fixedFraming(out, samples, range) {
  const kept = samples.filter((s) => s.t >= range.start && s.t <= range.end);
  const used = kept.length ? kept : samples;
  if (!used.length) return out;
  const middle = (values) => (Math.min(...values) + Math.max(...values)) / 2;
  const halfW = (out.z[0] * out.wOverZ) / 2;
  const halfH = out.z[0] / 2;
  out.cx.fill(clampMid(middle(used.map((s) => s.x)), halfW, 1 - halfW));
  out.cy.fill(clampMid(middle(used.map((s) => s.y)), halfH, 1 - halfH));
  return out;
}

// A camera operator holds the shot while the subject stays inside a comfort zone and only
// re-frames when they leave it: move just enough to keep the target within +-zone.
function holdAndFollow(target, zone) {
  let pos = target[0];
  return target.map((value) => {
    if (value > pos + zone) pos = value - zone;
    if (value < pos - zone) pos = value + zone;
    return pos;
  });
}

// Runs the hold-and-follow both ways in time and averages, so the camera starts a move a
// little before the climber leaves the zone instead of always chasing from behind.
function holdAndFollowCentered(target, zone) {
  const forward = holdAndFollow(target, zone);
  const backward = holdAndFollow([...target].reverse(), zone).reverse();
  return forward.map((value, i) => (value + backward[i]) / 2);
}

// Smoothing lags fast moves: push the camera wherever the body would poke out of the crop,
// spread over about a second so the push reads as part of the move.
function contain(x, y, w, h, envelope, now, srcW, srcH) {
  const clampAll = (xs, ys, body, m) => {
    const outX = xs.map((v, i) => clamp(clampMid(v, body.maxX[i] + m - w / 2, body.minX[i] - m + w / 2), w / 2, srcW - w / 2));
    const outY = ys.map((v, i) => clamp(clampMid(v, body.maxY[i] + m - h / 2, body.minY[i] - m + h / 2), h / 2, srcH - h / 2));
    return [outX, outY];
  };
  const reach = Math.round(SPREAD * RATE);
  const spread = (pushed, original) => {
    const push = pushed.map((v, i) => v - original[i]);
    const widened = push.map((_, i) =>
      push.slice(Math.max(i - reach, 0), i + reach + 1).reduce((a, b) => (Math.abs(b) > Math.abs(a) ? b : a)),
    );
    const soft = gaussian(widened, (SPREAD / 2.5) * RATE);
    return original.map((v, i) => v + soft[i]);
  };
  // The soft push aims for everything the body is about to sweep through; the hard clamp
  // afterwards only acts on where the body is right now, so it rarely leaves a corner in the path.
  const [cx, cy] = clampAll(x, y, envelope, 0.04 * h);
  const [ex, ey] = clampAll(spread(cx, x), spread(cy, y), envelope, 0.02 * h);
  return clampAll(ex, ey, now, 0.02 * h);
}

/**
 * @param samples  target track samples [{t,x,y,w,h}], normalized to the source frame
 * @param opts     { duration, srcW, srcH, outW, outH, smooth 0..1, shake 0..1, zoom 0..1,
 *                   style 'auto'|'dynamic'|'static', range {start,end} the part that will be kept,
 *                   follow false for a camera that stays put }
 * @returns { fps, n, cx, cy, z, wOverZ, style } where z is crop height / source height and
 *          z * wOverZ is crop width / source width.
 */
export function buildCameraPath(samples, opts) {
  const fps = opts.fps || FPS;
  const { duration, srcW, srcH, outW, outH } = opts;
  const smooth = opts.smooth ?? 0.6;
  const shake = opts.shake ?? 0.12;
  const zoom = opts.zoom ?? 0.5;
  const aspect = outW / outH;
  const wOverZ = aspect / (srcW / srcH);
  const n = Math.max(1, Math.round(duration * fps));
  const maxH = Math.min(srcH, srcW / aspect);
  const out = { fps, n, cx: new Float32Array(n).fill(0.5), cy: new Float32Array(n).fill(0.5), z: new Float32Array(n).fill(maxH / srcH), wOverZ, style: 'static' };

  if (opts.follow === false) return fixedFraming(out, samples, opts.range || { start: 0, end: duration });

  const path = dropGlitches(samples.map((s) => ({ t: s.t, x: s.x * srcW, y: s.y * srcH, w: s.w * srcW, h: s.h * srcH })));
  if (!path.length) return out;
  const range = opts.range || { start: 0, end: duration };
  const kept = path.filter((p) => p.t >= range.start && p.t <= range.end);
  const sized = kept.length >= 4 ? kept : path;
  const style = opts.style && opts.style !== 'auto' ? opts.style : detectStyle(sized);
  out.style = style;
  const dynamic = style === 'dynamic';

  // One zoom for the whole clip, so the picture only pans and never pumps: sized for the typical
  // body, but large enough for the widest pose that lasts two samples and for a whole swing.
  const fill = lerp(0.3, 0.7, zoom) * (dynamic ? 0.8 : 1);
  const typical = medianOf(sized.map((p) => p.h));
  const extents = sized.map((p) => Math.max(p.h, p.w / aspect));
  const persistent = extents.map((e, i) => Math.min(e, Math.max(extents[i - 1] ?? 0, extents[i + 1] ?? 0)));
  // Zooming in enlarges pixels; allow about 2x, but always leave some room to follow on small sources.
  const minH = Math.max(0.22 * srcH, Math.min(outH / 2.2, 0.6 * maxH));
  const h = clamp(Math.max(typical / fill, Math.max(...persistent) / 0.9, swingEnvelope(sized, typical, aspect) / 0.95), minH, maxH);
  const w = h * aspect;

  const count = Math.max(Math.ceil(duration * RATE) + 1, 2);
  const times = Array.from({ length: count }, (_, i) => i / RATE);
  const ts = path.map((p) => p.t);
  // Everything the body sweeps through within +-ENVELOPE, with the edges rounded: a steady thing to
  // keep in frame, where the raw box edges jump with every limb.
  const reach = Math.round(ENVELOPE * RATE);
  const edges = (around) => ({
    minX: around(resampleAt(ts, path.map((p) => p.x - p.w / 2), times), Math.min),
    maxX: around(resampleAt(ts, path.map((p) => p.x + p.w / 2), times), Math.max),
    minY: around(resampleAt(ts, path.map((p) => p.y - p.h / 2), times), Math.min),
    maxY: around(resampleAt(ts, path.map((p) => p.y + p.h / 2), times), Math.max),
  });
  const now = edges((raw) => raw);
  const envelope = edges((raw, pick) => gaussian(raw.map((_, i) => pick(...raw.slice(Math.max(i - reach, 0), i + reach + 1))), ENVELOPE * 0.5 * RATE));
  // A 0.7 s median on the raw detections keeps a leg flicking out from swinging the camera.
  const aimX = resampleAt(ts, median7(path.map((p) => p.x)), times).map((v) => clampMid(v, w / 2, srcW - w / 2));
  const aimY = resampleAt(ts, median7(path.map((p) => p.y)), times).map((v) => clampMid(v, h * (0.5 + HEADROOM), srcH - h * (0.5 - HEADROOM)));

  // Position: hold while the climber is inside the comfort zone, then round every start and stop
  // with a symmetric blur. The blur has no lag and cannot overshoot, so the picture never swings back.
  const quick = dynamic ? 0.5 : 1;
  const zone = lerp(0.6, 1.3, smooth) * quick;
  const ease = lerp(0.35, 1.1, smooth) * quick * RATE;
  const sx = gaussian(holdAndFollowCentered(aimX, 0.11 * w * zone), ease);
  const sy = gaussian(holdAndFollowCentered(aimY, 0.09 * h * zone), ease);
  const [px, py] = contain(sx, sy.map((v) => v - h * HEADROOM), w, h, envelope, now, srcW, srcH);

  // Slow drift of a hand-held camera on top, then keep the crop inside the frame.
  const amp = shake * 0.02;
  const frameTimes = Array.from({ length: n }, (_, i) => i / fps);
  const fx = gaussian(resampleAt(times, gaussian(px, ROUND * RATE), frameTimes), 0.05 * fps);
  const fy = gaussian(resampleAt(times, gaussian(py, ROUND * RATE), frameTimes), 0.05 * fps);
  for (let i = 0; i < n; i++) {
    out.cx[i] = clamp(fx[i] + amp * w * sway(frameTimes[i], 1.3), w / 2, srcW - w / 2) / srcW;
    out.cy[i] = clamp(fy[i] + amp * h * sway(frameTimes[i], 4.1), h / 2, srcH - h / 2) / srcH;
    out.z[i] = h / srcH;
  }
  return out;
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

// FFmpeg expression that reads values[n] for frame n and holds the last value after the end.
// Positions go in as an expression because some FFmpeg builds ignore crop commands sent mid-stream.
export function frameExpression(values) {
  const runs = [];
  values.forEach((value, from) => {
    if (!runs.length || runs[runs.length - 1].value !== value) runs.push({ from, value });
  });
  const build = (lo, hi) => {
    if (hi - lo === 1) return String(runs[lo].value);
    const mid = (lo + hi) >> 1;
    return `if(lt(n,${runs[mid].from}),${build(lo, mid)},${build(mid, hi)})`;
  };
  return build(0, runs.length);
}

// The moving crop sits on a grid this many times finer than the output's pixels.
const FINE = 2;

/**
 * Turns a camera path into what FFmpeg needs for [start, start+duration):
 * a window of whole source pixels that follows the camera, one resize (the zoom is fixed),
 * and a crop inside the enlarged window that places the picture between source pixels.
 */
export function toRenderPlan(path, { srcW, srcH, outW, outH, start, duration }) {
  const { fps } = path;
  const first = clamp(Math.round(start * fps), 0, path.n - 1);
  const count = Math.max(1, Math.min(Math.round(duration * fps), path.n - first));
  const ch = path.z[first] * srcH;
  const cw = ch * (outW / outH);
  const evenFloor = (v) => Math.floor(v / 2) * 2;
  const window = { w: Math.min(even(Math.ceil(cw) + 4), evenFloor(srcW)), h: Math.min(even(Math.ceil(ch) + 4), evenFloor(srcH)) };
  const fine = { w: outW * FINE, h: outH * FINE };
  const scale = { w: Math.max(fine.w, even((window.w * fine.h) / ch)), h: Math.max(fine.h, even((window.h * fine.h) / ch)) };
  const kx = scale.w / window.w;
  const ky = scale.h / window.h;
  const windowXs = [];
  const windowYs = [];
  const xs = [];
  const ys = [];
  for (let i = first; i < first + count; i++) {
    const left = path.cx[i] * srcW - cw / 2;
    const top = path.cy[i] * srcH - ch / 2;
    const windowX = clamp(evenFloor(left), 0, evenFloor(srcW - window.w));
    const windowY = clamp(evenFloor(top), 0, evenFloor(srcH - window.h));
    windowXs.push(windowX);
    windowYs.push(windowY);
    xs.push(clamp(Math.round((left - windowX) * kx), 0, scale.w - fine.w));
    ys.push(clamp(Math.round((top - windowY) * ky), 0, scale.h - fine.h));
  }
  return {
    window,
    windowX: frameExpression(windowXs),
    windowY: frameExpression(windowYs),
    scale,
    fine,
    cropX: frameExpression(xs),
    cropY: frameExpression(ys),
    frames: count,
    duration: count / fps,
  };
}
