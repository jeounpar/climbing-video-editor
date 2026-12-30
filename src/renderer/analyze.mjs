// Finds and follows people in a clip. Runs fully on this computer: YOLO26n trained on climbing clips, through ONNX Runtime
// Web, on the graphics card (WebGPU) when it works and on the CPU (WebAssembly) otherwise.
import { Tracker } from '../shared/tracker.mjs';

const ORT_DIR = new URL('../../node_modules/onnxruntime-web/dist/', import.meta.url).href;
const MODEL = new URL('../../models/yolo26n-climb.onnx', import.meta.url).href;
const SIZE = 640; // model input, square; the frame is stretched to it (no letterbox)
const PERSON = 0; // class index
const MIN_SCORE = 0.25;

let detectorPromise = null;

async function createSession(backend) {
  const ort = await import(`${ORT_DIR}${backend === 'webgpu' ? 'ort.all.bundle.min.mjs' : 'ort.wasm.bundle.min.mjs'}`);
  ort.env.wasm.wasmPaths = ORT_DIR;
  const session = await ort.InferenceSession.create(MODEL, { executionProviders: [backend] });
  return { ort, session };
}

async function createDetector() {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = SIZE;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  const input = new Float32Array(3 * SIZE * SIZE);
  const plane = SIZE * SIZE;

  let backend = navigator.gpu ? 'webgpu' : 'wasm';
  let engine;
  try {
    engine = await createSession(backend);
  } catch (err) {
    if (backend === 'wasm') throw err;
    backend = 'wasm';
    engine = await createSession(backend);
  }

  const run = () => engine.session.run({ images: new engine.ort.Tensor('float32', input, [1, 3, SIZE, SIZE]) });

  return {
    get backend() {
      return backend;
    },
    // Returns people as pixel boxes in the source's own coordinates.
    async detect(source) {
      ctx.drawImage(source, 0, 0, SIZE, SIZE);
      const px = ctx.getImageData(0, 0, SIZE, SIZE).data;
      for (let p = 0, i = 0; p < plane; p++, i += 4) {
        input[p] = px[i] / 255;
        input[plane + p] = px[i + 1] / 255;
        input[2 * plane + p] = px[i + 2] / 255;
      }
      let out;
      try {
        out = await run();
      } catch (err) {
        // Some graphics drivers accept the model and then fail while running it: fall back to the CPU once.
        if (backend === 'wasm') throw err;
        backend = 'wasm';
        engine = await createSession(backend);
        out = await run();
      }
      const rows = out.output0.data; // per detection: left, top, right, bottom in input pixels, score, class
      const count = out.output0.dims[1];
      const sx = source.width / SIZE;
      const sy = source.height / SIZE;
      const detections = [];
      for (let k = 0; k < count; k++) {
        const r = k * 6;
        const score = rows[r + 4];
        if (rows[r + 5] !== PERSON || score < MIN_SCORE) continue;
        detections.push({
          boundingBox: { originX: rows[r] * sx, originY: rows[r + 1] * sy, width: (rows[r + 2] - rows[r]) * sx, height: (rows[r + 3] - rows[r + 1]) * sy },
          categories: [{ score }],
        });
      }
      detections.sort((p, q) => q.categories[0].score - p.categories[0].score);
      return { detections: detections.slice(0, 10) };
    },
  };
}

export function getDetector() {
  if (!detectorPromise) {
    detectorPromise = createDetector();
    detectorPromise.catch(() => (detectorPromise = null));
  }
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

const medianBackground = (frames, mh) => medianPicture(frames, MW * mh);

function medianPicture(frames, pixels) {
  const n = frames.length;
  const bg = new Uint8ClampedArray(pixels * 4);
  const buf = new Uint8Array(n);
  for (let i = 0; i < pixels * 4; i++) {
    if ((i & 3) === 3) {
      bg[i] = 255;
      continue;
    }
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
 * @returns {Promise<{duration:number, width:number, height:number, staticCamera:boolean, tracks:Array, plate:object|null}>}
 *          plate is the scene without the climber ({ data, width, height }), for a still camera only
 */
export async function analyzeVideo(url, { onProgress = () => {}, signal, rate = 8, forceDetector = false } = {}) {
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
  const whole = document.createElement('canvas');
  whole.width = W;
  whole.height = H;
  const wctx = whole.getContext('2d', { willReadFrequently: true });
  const abort = () => {
    if (signal && signal.aborted) throw new DOMException('aborted', 'AbortError');
  };

  // Pass 1: background picture from frames spread over the clip.
  const bgCount = Math.min(31, Math.max(9, Math.floor(duration)));
  const bgFrames = [];
  const wholeFrames = [];
  for (let i = 0; i < bgCount; i++) {
    abort();
    await seek(video, ((i + 0.5) / bgCount) * (duration - 0.1));
    bgFrames.push(grabSmall(sctx, video, mh));
    wctx.drawImage(video, 0, 0, W, H);
    wholeFrames.push(wctx.getImageData(0, 0, W, H).data);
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

  const plate = staticCamera ? { data: medianPicture(wholeFrames, W * H), width: W, height: H } : null;
  wholeFrames.length = 0;

  // Looks for a person inside a square region; returns boxes in full-frame coordinates.
  const detectIn = async (cx, cy, side) => {
    side = Math.min(Math.min(W, H), side);
    const ox = Math.min(W - side, Math.max(0, cx * W - side / 2));
    const oy = Math.min(H - side, Math.max(0, cy * H - side / 2));
    rctx.drawImage(frame, ox, oy, side, side, 0, 0, roi.width, roi.height);
    return toBoxes(await detector.detect(roi), ox, oy, side / roi.width, side / roi.height, W, H);
  };

  // The person detector does the main work. If it cannot be started at all (no usable graphics
  // card and no WebAssembly), a still-camera clip can still be followed by motion alone.
  let detector = null;
  try {
    detector = await getDetector();
  } catch (err) {
    if (!staticCamera) throw err;
  }
  const overlaps = (a, b) => {
    const ix = Math.max(0, Math.min(a.x + a.w / 2, b.x + b.w / 2) - Math.max(a.x - a.w / 2, b.x - b.w / 2));
    const iy = Math.max(0, Math.min(a.y + a.h / 2, b.y + b.h / 2) - Math.max(a.y - a.h / 2, b.y - b.h / 2));
    return (ix * iy) / Math.min(a.w * a.h, b.w * b.h) > 0.3;
  };

  // Pass 2: detect and track.
  const tracker = new Tracker();
  const steps = Math.max(1, Math.floor(duration * rate));
  for (let i = 0; i < steps; i++) {
    abort();
    const t = Math.min(duration - 0.05, i / rate);
    await seek(video, t);
    fctx.drawImage(video, 0, 0, W, H);
    const boxes = detector ? dedupe(toBoxes(await detector.detect(frame), 0, 0, 1, 1, W, H)) : [];

    // Still camera: whatever differs from the background is moving. Where the detector missed
    // it (a climber who is tiny, twisted, or half hidden), the moving blob keeps the track
    // going. A blob may only start a new track when nobody is being followed, so shadows
    // and swinging holds do not become extra "people".
    if (staticCamera && !forceDetector) {
      const blobs = motionBlobs(grabSmall(sctx, frame, mh), bg, mh) || [];
      const following = tracker.active(t).length > 0;
      for (const b of blobs) {
        if (boxes.some((o) => overlaps(o, b))) continue;
        boxes.push({ x: b.x, y: b.y, w: b.w, h: b.h, score: following ? 0.3 : 0.45, motion: true });
      }
    }
    const lost = tracker.update(t, boxes);

    // Still lost: look again, zoomed in, where each person was last seen.
    if (detector) {
      for (const tr of lost) {
        if (tr.samples.length < 3) continue;
        const last = tr.samples[tr.samples.length - 1];
        const found = (await detectIn(last.x, last.y, Math.max(last.w * W, last.h * H) * 2.4))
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
  return { duration, width: W, height: H, thumb, staticCamera, backend: detector ? detector.backend : 'motion', tracks: tracker.result(), plate };
}

export const _debug = { MW, grabSmall, medianBackground, motionBlobs };
