// Finds and follows people in a clip. Runs fully on this computer (MediaPipe, WebAssembly/GPU).
import { FilesetResolver, ObjectDetector } from '../../node_modules/@mediapipe/tasks-vision/vision_bundle.mjs';
import { Tracker } from '../shared/tracker.mjs';

const WASM_DIR = new URL('../../node_modules/@mediapipe/tasks-vision/wasm', import.meta.url).href;
const MODEL = new URL('../../models/efficientdet_lite0.tflite', import.meta.url).href;

let detectorPromise = null;

async function createDetector() {
  const fileset = await FilesetResolver.forVisionTasks(WASM_DIR);
  const make = (delegate) =>
    ObjectDetector.createFromOptions(fileset, {
      baseOptions: { modelAssetPath: MODEL, delegate },
      runningMode: 'IMAGE',
      categoryAllowlist: ['person'],
      scoreThreshold: 0.25,
      maxResults: 10,
    });
  try {
    return await make('GPU');
  } catch {
    return make('CPU');
  }
}

export function getDetector() {
  if (!detectorPromise) detectorPromise = createDetector();
  return detectorPromise;
}

function seek(video, t) {
  return new Promise((resolve, reject) => {
    const done = () => {
      video.removeEventListener('seeked', done);
      video.removeEventListener('error', fail);
      resolve();
    };
    const fail = () => reject(new Error('영상을 읽지 못했습니다'));
    video.addEventListener('seeked', done);
    video.addEventListener('error', fail);
    video.currentTime = t;
  });
}

function loadVideo(url) {
  return new Promise((resolve, reject) => {
    const video = document.createElement('video');
    video.muted = true;
    video.preload = 'auto';
    video.playsInline = true;
    video.onloadeddata = () => resolve(video);
    video.onerror = () => reject(new Error('영상을 열지 못했습니다'));
    video.src = url;
  });
}

const toBoxes = (result, ox, oy, sw, sh, W, H) =>
  result.detections.map((d) => {
    const b = d.boundingBox;
    const w = (b.width * sw) / W;
    const h = (b.height * sh) / H;
    return {
      x: (ox + b.originX * sw + (b.width * sw) / 2) / W,
      y: (oy + b.originY * sh + (b.height * sh) / 2) / H,
      w,
      h,
      score: d.categories[0].score,
    };
  });

// Drops boxes that mostly repeat a stronger one.
function dedupe(boxes) {
  const kept = [];
  for (const b of [...boxes].sort((p, q) => q.score - p.score)) {
    const dup = kept.some((k) => {
      const ix = Math.max(0, Math.min(k.x + k.w / 2, b.x + b.w / 2) - Math.max(k.x - k.w / 2, b.x - b.w / 2));
      const iy = Math.max(0, Math.min(k.y + k.h / 2, b.y + b.h / 2) - Math.max(k.y - k.h / 2, b.y - b.h / 2));
      return (ix * iy) / Math.min(k.w * k.h, b.w * b.h) > 0.6;
    });
    if (!dup) kept.push(b);
  }
  return kept;
}

// ---- Motion cue -------------------------------------------------------------
// Most climbing clips are shot from a phone standing still, so the climber is the main thing
// that moves. A background picture (per-pixel median over the clip) makes them stand out even
// when they are too small for the person detector.
const MW = 96;

function grabSmall(ctx, source, mh) {
  ctx.drawImage(source, 0, 0, MW, mh);
  return ctx.getImageData(0, 0, MW, mh).data;
}

function medianBackground(frames, mh) {
  const n = frames.length;
  const bg = new Uint8ClampedArray(MW * mh * 4);
  const buf = new Uint8Array(n);
  for (let i = 0; i < MW * mh * 4; i++) {
    if ((i & 3) === 3) continue;
    for (let k = 0; k < n; k++) buf[k] = frames[k][i];
    buf.sort();
    bg[i] = buf[n >> 1];
  }
  return bg;
}

// Returns moving blobs as normalized boxes, or null when most of the picture moved (camera not still).
function motionBlobs(data, bg, mh) {
  const size = MW * mh;
  const raw = new Uint8Array(size);
  let count = 0;
  for (let p = 0, i = 0; p < size; p++, i += 4) {
    const d = Math.abs(data[i] - bg[i]) + Math.abs(data[i + 1] - bg[i + 1]) + Math.abs(data[i + 2] - bg[i + 2]);
    if (d > 70) {
      // A shadow only darkens the background and keeps its colour: skip it, so a climber's
      // shadow on the mat or wall is not mistaken for a second person.
      const sum = data[i] + data[i + 1] + data[i + 2] + 1;
      const bsum = bg[i] + bg[i + 1] + bg[i + 2] + 1;
      const ratio = sum / bsum;
      if (ratio > 0.45 && ratio < 0.97 && Math.abs(data[i] / sum - bg[i] / bsum) + Math.abs(data[i + 1] / sum - bg[i + 1] / bsum) < 0.035) continue;
      raw[p] = 1;
      count++;
    }
  }
  if (count > size * 0.25) return null;
  // Open (drop specks) then dilate (join body parts).
  const mask = new Uint8Array(size);
  for (let y = 1; y < mh - 1; y++) {
    for (let x = 1; x < MW - 1; x++) {
      const p = y * MW + x;
      if (!raw[p]) continue;
      const neighbours = raw[p - 1] + raw[p + 1] + raw[p - MW] + raw[p + MW];
      if (neighbours < 2) continue;
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const yy = y + dy;
          const xx = x + dx;
          if (yy >= 0 && yy < mh && xx >= 0 && xx < MW) mask[yy * MW + xx] = 1;
        }
      }
    }
  }
  const blobs = [];
  const stack = [];
  for (let s = 0; s < size; s++) {
    if (mask[s] !== 1) continue;
    let x0 = MW, x1 = 0, y0 = mh, y1 = 0, area = 0;
    stack.push(s);
    mask[s] = 2;
    while (stack.length) {
      const p = stack.pop();
      const x = p % MW;
      const y = (p - x) / MW;
      area++;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
      if (x > 0 && mask[p - 1] === 1) { mask[p - 1] = 2; stack.push(p - 1); }
      if (x < MW - 1 && mask[p + 1] === 1) { mask[p + 1] = 2; stack.push(p + 1); }
      if (y > 0 && mask[p - MW] === 1) { mask[p - MW] = 2; stack.push(p - MW); }
      if (y < mh - 1 && mask[p + MW] === 1) { mask[p + MW] = 2; stack.push(p + MW); }
    }
    const w = (x1 - x0 + 1) / MW;
    const h = (y1 - y0 + 1) / mh;
    if (area < 14 || h < 0.035 || w > 0.7 || h > 0.9) continue;
    blobs.push({ x: (x0 + x1 + 1) / 2 / MW, y: (y0 + y1 + 1) / 2 / mh, w, h, area });
  }
  return blobs.sort((a, b) => b.area - a.area).slice(0, 3);
}

/**
 * @returns {Promise<{duration:number, width:number, height:number, staticCamera:boolean, tracks:Array}>}
 */
export async function analyzeVideo(url, { onProgress = () => {}, signal, rate = 8 } = {}) {
  const detector = await getDetector();
  const video = await loadVideo(url);
  const W = video.videoWidth;
  const H = video.videoHeight;
  const duration = video.duration;
  const frame = document.createElement('canvas');
  frame.width = W;
  frame.height = H;
  const fctx = frame.getContext('2d');
  const roi = document.createElement('canvas');
  roi.width = roi.height = 384;
  const rctx = roi.getContext('2d');
  const mh = Math.round((MW * H) / W);
  const small = document.createElement('canvas');
  small.width = MW;
  small.height = mh;
  const sctx = small.getContext('2d', { willReadFrequently: true });
  const abort = () => {
    if (signal && signal.aborted) throw new DOMException('aborted', 'AbortError');
  };

  // Pass 1: background picture from frames spread over the clip.
  const bgCount = Math.min(31, Math.max(9, Math.floor(duration)));
  const bgFrames = [];
  for (let i = 0; i < bgCount; i++) {
    abort();
    await seek(video, ((i + 0.5) / bgCount) * (duration - 0.1));
    bgFrames.push(grabSmall(sctx, video, mh));
    onProgress((0.12 * (i + 1)) / bgCount);
  }
  const bg = medianBackground(bgFrames, mh);
  // A small still for the clip list.
  const tc = document.createElement('canvas');
  tc.width = 92;
  tc.height = 116;
  const ts = Math.max(tc.width / W, tc.height / H);
  tc.getContext('2d').drawImage(video, (tc.width - W * ts) / 2, (tc.height - H * ts) / 2, W * ts, H * ts);
  const thumb = tc.toDataURL('image/jpeg', 0.7);
  // If the background picture explains most sampled frames, the phone was standing still.
  const staticCamera = bgFrames.filter((f) => motionBlobs(f, bg, mh) === null).length < bgCount * 0.3;

  // Looks for a person inside a square region; returns boxes in full-frame coordinates.
  const detectIn = (cx, cy, side) => {
    side = Math.min(Math.min(W, H), side);
    const ox = Math.min(W - side, Math.max(0, cx * W - side / 2));
    const oy = Math.min(H - side, Math.max(0, cy * H - side / 2));
    rctx.drawImage(frame, ox, oy, side, side, 0, 0, roi.width, roi.height);
    return toBoxes(detector.detect(roi), ox, oy, side / roi.width, side / roi.height, W, H);
  };

  // Pass 2: detect and track.
  const tracker = new Tracker();
  const steps = Math.max(1, Math.floor(duration * rate));
  for (let i = 0; i < steps; i++) {
    abort();
    const t = Math.min(duration - 0.05, i / rate);
    await seek(video, t);
    if (staticCamera) {
      // Still camera: whatever differs from the background is a moving person. This follows
      // climbers who are far too small or too twisted for the person detector.
      const blobs = motionBlobs(grabSmall(sctx, video, mh), bg, mh) || [];
      tracker.update(t, blobs.map((b) => ({ x: b.x, y: b.y, w: b.w, h: b.h, score: 0.6, motion: true })));
    } else {
      // Moving camera: rely on the person detector, and look again, zoomed in, where a
      // person was last seen when the full-frame pass loses them.
      fctx.drawImage(video, 0, 0, W, H);
      const boxes = dedupe(toBoxes(detector.detect(frame), 0, 0, 1, 1, W, H));
      const lost = tracker.update(t, boxes);
      for (const tr of lost) {
        if (tr.samples.length < 3) continue;
        const last = tr.samples[tr.samples.length - 1];
        const found = detectIn(last.x, last.y, Math.max(last.w * W, last.h * H) * 2.4)
          .filter((b) => Math.min(b.h, last.h) / Math.max(b.h, last.h) > 0.5)
          .filter((b) => !boxes.some((o) => Math.hypot(o.x - b.x, o.y - b.y) < 0.3 * Math.max(b.w, b.h)))
          .sort((p, q) => Math.hypot(p.x - last.x, p.y - last.y) - Math.hypot(q.x - last.x, q.y - last.y))[0];
        if (found && Math.hypot(found.x - last.x, found.y - last.y) < Math.max(last.w, last.h)) tracker.add(tr, t, found);
      }
    }
    onProgress(0.12 + (0.88 * (i + 1)) / steps);
  }
  video.removeAttribute('src');
  video.load();
  return { duration, width: W, height: H, thumb, staticCamera, tracks: tracker.result() };
}

export const _debug = { MW, grabSmall, medianBackground, motionBlobs };
