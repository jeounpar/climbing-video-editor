import test from 'node:test';
import assert from 'node:assert/strict';
import { buildCameraPath, detectStyle, toRenderPlan, FORMATS } from '../src/shared/camera.mjs';
import { detectBeats, beatLength, snapToBeat } from '../src/shared/beats.mjs';
import { Tracker, pickTarget, stitch } from '../src/shared/tracker.mjs';
import { pickRouteHue, buildKeepMask, createMatte, climberWindowSize, climberWindowAt } from '../src/shared/colorkeep.mjs';

// A climber who stands for 3 s, climbs for 10 s with jittery detections, then drops.
function climberSamples() {
  const out = [];
  for (let i = 0; i < 16 * 8; i++) {
    const t = i / 8;
    const up = t < 3 ? 0 : t < 13 ? (t - 3) / 10 : Math.max(0, 1 - (t - 13) * 2);
    const jitter = Math.sin(i * 12.9898) * 0.01;
    out.push({ t, x: 0.4 + 0.15 * up + jitter, y: 0.8 - 0.55 * up + jitter, w: 0.08, h: 0.16 });
  }
  return out;
}

test('camera path stays inside the frame and moves smoothly', () => {
  const f = FORMATS.reels;
  const path = buildCameraPath(climberSamples(), { duration: 16, srcW: 1080, srcH: 1920, outW: f.w, outH: f.h, smooth: 0.6, shake: 0.35, zoom: 0.5 });
  assert.equal(path.n, 480);
  let maxStep = 0;
  for (let i = 0; i < path.n; i++) {
    const halfW = (path.z[i] * path.wOverZ) / 2;
    const halfH = path.z[i] / 2;
    assert.ok(path.cx[i] - halfW >= -1e-6 && path.cx[i] + halfW <= 1 + 1e-6);
    assert.ok(path.cy[i] - halfH >= -1e-6 && path.cy[i] + halfH <= 1 + 1e-6);
    if (i) maxStep = Math.max(maxStep, Math.abs(path.cy[i] - path.cy[i - 1]));
  }
  assert.ok(maxStep < 0.02, `camera jumps ${maxStep}`);
  // Mid-climb the climber is inside the crop window.
  const i = 8 * 30;
  const s = climberSamples()[8 * 8];
  assert.ok(Math.abs(s.y - path.cy[i]) < path.z[i] / 2);
  assert.ok(Math.abs(s.x - path.cx[i]) < (path.z[i] * path.wOverZ) / 2);
});

// Evaluates an FFmpeg if/lt expression for frame n.
const frameValue = (expression, n) => new Function('n', 'lt', 'iff', 'return ' + expression.replaceAll('if(', 'iff('))(n, (a, b) => a < b, (c, a, b) => (c ? a : b));

// Top edge of the exported picture, in source pixels.
const cropTop = (plan, n) => frameValue(plan.windowY, n) + (frameValue(plan.cropY, n) * plan.window.h) / plan.scale.h;
const outputPerSource = (path, f, srcH) => f.h / (path.z[0] * srcH);

test('render plan keeps every crop inside the scaled picture and follows the path', () => {
  for (const key of Object.keys(FORMATS)) {
    for (const [srcW, srcH] of [[3840, 2160], [1080, 1920], [720, 960]]) {
      const f = FORMATS[key];
      const path = buildCameraPath(climberSamples(), { duration: 16, srcW, srcH, outW: f.w, outH: f.h });
      const plan = toRenderPlan(path, { srcW, srcH, outW: f.w, outH: f.h, start: 2, duration: 12 });
      assert.ok(plan.window.w <= srcW && plan.window.h <= srcH);
      assert.ok(plan.window.w % 2 === 0 && plan.window.h % 2 === 0);
      assert.ok(plan.scale.w % 2 === 0 && plan.scale.h % 2 === 0 && plan.scale.w >= plan.fine.w && plan.scale.h >= plan.fine.h);
      assert.equal(plan.frames, 360);
      for (const n of [0, 1, 100, 250, 359, 400]) {
        const windowX = frameValue(plan.windowX, n);
        const windowY = frameValue(plan.windowY, n);
        const x = frameValue(plan.cropX, n);
        const y = frameValue(plan.cropY, n);
        assert.ok(windowX >= 0 && windowY >= 0 && windowX % 2 === 0 && windowY % 2 === 0, key + ' window at frame ' + n);
        assert.ok(windowX + plan.window.w <= srcW && windowY + plan.window.h <= srcH, key + ' window at frame ' + n);
        assert.ok(x >= 0 && y >= 0 && x + plan.fine.w <= plan.scale.w && y + plan.fine.h <= plan.scale.h, key + ' frame ' + n);
        const i = 60 + Math.min(n, 359);
        const wantTop = path.cy[i] * srcH - (path.z[i] * srcH) / 2;
        assert.ok(Math.abs(cropTop(plan, n) - wantTop) * outputPerSource(path, f, srcH) <= 0.5, key + ' y at frame ' + n);
      }
    }
  }
  // The climber goes up the wall, so the crop must actually move during the export.
  const f = FORMATS.reels;
  const path = buildCameraPath(climberSamples(), { duration: 16, srcW: 2160, srcH: 3840, outW: f.w, outH: f.h });
  const plan = toRenderPlan(path, { srcW: 2160, srcH: 3840, outW: f.w, outH: f.h, start: 2, duration: 12 });
  assert.ok((cropTop(plan, 0) - cropTop(plan, 300)) * outputPerSource(path, f, 3840) > 200);
});

test('a slow pan moves the picture in steps smaller than one output pixel', () => {
  const f = FORMATS.reels;
  const n = 300;
  // 0.3 output pixels per frame: a crop that can only sit on whole pixels would stand still, then hop.
  const z = 0.6;
  const perFrame = (0.3 * z) / f.h;
  const path = { fps: 30, n, cx: new Float32Array(n).fill(0.5), cy: Float32Array.from({ length: n }, (_, i) => 0.4 + perFrame * i), z: new Float32Array(n).fill(z), wOverZ: 1 };
  const plan = toRenderPlan(path, { srcW: 720, srcH: 960, outW: f.w, outH: f.h, start: 0, duration: 10 });
  const scale = outputPerSource(path, f, 960);
  let largest = 0;
  for (let i = 1; i < n; i++) largest = Math.max(largest, (cropTop(plan, i) - cropTop(plan, i - 1)) * scale);
  assert.ok(largest <= 0.75, `largest step ${largest} output pixels`);
});

test('beat detection recovers tempo and phase of a click track', () => {
  const sr = 11025;
  const pcm = new Float32Array(sr * 30);
  const interval = 60 / 128;
  for (let t = 0.2; t < 30; t += interval) {
    const o = Math.round(t * sr);
    for (let i = 0; i < 400; i++) pcm[o + i] = Math.sin(i * 0.5) * Math.exp(-i / 80);
  }
  const grid = detectBeats(pcm, sr);
  assert.ok(Math.abs(grid.bpm - 128) < 1, `bpm ${grid.bpm}`);
  const phase = ((grid.first - 0.2) / interval) % 1;
  assert.ok(Math.min(phase, 1 - phase) * interval < 0.06, `phase off by ${phase}`);
  assert.ok(Math.abs(beatLength(grid, 10, 60) / grid.interval - Math.round(10 / grid.interval)) < 1e-6);
  assert.ok(snapToBeat(grid, 5) >= 5);
});

test('tracker keeps the climber apart from a bystander and picks the climber', () => {
  const tracker = new Tracker();
  for (const s of climberSamples()) {
    tracker.update(s.t, [
      { x: s.x, y: s.y, w: s.w, h: s.h, score: 0.8 },
      { x: 0.85, y: 0.82, w: 0.08, h: 0.2, score: 0.7 },
    ]);
  }
  const tracks = tracker.result();
  assert.equal(tracks.length, 2);
  const target = pickTarget(tracks, 16);
  assert.ok(Math.min(...target.samples.map((s) => s.y)) < 0.4);
});

test('zoom stays fixed and a sudden wide move stays in the picture', () => {
  const f = FORMATS.reels;
  const samples = climberSamples().map((s) => (s.t >= 8 && s.t < 9 ? { ...s, x: s.x + 0.12 * Math.sin((s.t - 8) * Math.PI), w: 0.2 } : s));
  const path = buildCameraPath(samples, { duration: 16, srcW: 1080, srcH: 1920, outW: f.w, outH: f.h, shake: 0, range: { start: 3, end: 13 } });
  assert.equal(Math.min(...path.z), Math.max(...path.z));
  for (const s of samples.filter((p) => p.t >= 3 && p.t <= 12.5)) {
    const i = Math.round(s.t * path.fps);
    const halfW = (path.z[i] * path.wOverZ) / 2;
    const slack = 0.02 * path.z[i] * path.wOverZ;
    assert.ok(s.x - s.w / 2 >= path.cx[i] - halfW - slack && s.x + s.w / 2 <= path.cx[i] + halfW + slack, 'body cut at ' + s.t);
    assert.ok(s.y - s.h / 2 >= path.cy[i] - path.z[i] / 2 - slack && s.y + s.h / 2 <= path.cy[i] + path.z[i] / 2 + slack, 'body cut at ' + s.t);
  }
});

test('one wrong box does not move the camera', () => {
  const f = FORMATS.reels;
  const opts = { duration: 16, srcW: 1080, srcH: 1920, outW: f.w, outH: f.h, shake: 0 };
  const clean = buildCameraPath(climberSamples(), opts);
  const glitched = buildCameraPath(climberSamples().map((s, i) => (i === 64 ? { ...s, x: s.x + 0.3, w: 0.3, h: 0.4 } : s)), opts);
  assert.equal(glitched.z[0], clean.z[0]);
  for (let i = 0; i < clean.n; i++) assert.ok(Math.abs(glitched.cx[i] - clean.cx[i]) < 0.01, 'camera chased the glitch at frame ' + i);
});

test('fast moves are recognised as a dynamic problem and get a wider shot', () => {
  const px = (list) => list.map((s) => ({ ...s, x: s.x * 1080, y: s.y * 1920, w: s.w * 1080, h: s.h * 1920 }));
  const climbing = climberSamples().filter((s) => s.t <= 13);
  assert.equal(detectStyle(px(climbing)), 'static');
  const swing = climbing.map((s) => (s.t >= 6 && s.t < 9 ? { ...s, x: s.x + 0.12 * Math.sin((s.t - 6) * 7) } : s));
  assert.equal(detectStyle(px(swing)), 'dynamic');
  const f = FORMATS.reels;
  const opts = { duration: 13, srcW: 2160, srcH: 3840, outW: f.w, outH: f.h };
  assert.equal(buildCameraPath(climbing, opts).style, 'static');
  assert.equal(buildCameraPath(swing, opts).style, 'dynamic');
  assert.ok(buildCameraPath(climbing, { ...opts, style: 'dynamic' }).z[0] > buildCameraPath(climbing, opts).z[0]);
});

test('a bystander in view the whole clip is not picked over a climber seen for part of it', () => {
  const climber = { id: 1, samples: climberSamples().filter((s) => s.t >= 3 && s.t <= 13) };
  const bystander = { id: 2, samples: climberSamples().map((s) => ({ t: s.t, x: 0.1, y: 0.75, w: 0.05, h: 0.1 })) };
  assert.equal(pickTarget([bystander, climber], 16).id, 1);
});

test('the still-camera ghost that started first is joined after the climber, not kept as a rival', () => {
  const all = climberSamples();
  const before = { id: 1, samples: all.filter((s) => s.t < 6) };
  const ghost = all.filter((s) => s.t < 6).map((s) => ({ t: s.t, x: 0.5, y: 0.45, w: 0.1, h: 0.2, motion: true }));
  const after = { id: 2, samples: [...ghost, ...all.filter((s) => s.t >= 6)] };
  const tracks = stitch([after, before]);
  assert.equal(tracks.length, 1);
  assert.equal(tracks[0].samples.length, all.length);
  assert.ok(tracks[0].samples.every((s) => !s.motion));
  // Two real people who overlap in time stay two tracks.
  const other = { id: 3, samples: all.map((s) => ({ t: s.t, x: 0.45, y: 0.5, w: 0.08, h: 0.16 })) };
  assert.equal(stitch([other, before]).length, 2);
});

test('with following off the camera stays put and still frames the climb', () => {
  const f = FORMATS.reels;
  const samples = climberSamples();
  const path = buildCameraPath(samples, { duration: 16, srcW: 1920, srcH: 1080, outW: f.w, outH: f.h, follow: false, shake: 0.4 });
  assert.equal(path.n, 480);
  assert.ok(path.cx.every((value) => value === path.cx[0]) && path.cy.every((value) => value === path.cy[0]));
  const halfW = (path.z[0] * path.wOverZ) / 2;
  assert.ok(path.cx[0] - halfW >= -1e-6 && path.cx[0] + halfW <= 1 + 1e-6);
  const xs = samples.map((s) => s.x);
  assert.ok(Math.abs(path.cx[0] - (Math.min(...xs) + Math.max(...xs)) / 2) < 0.01);
});

// A grey wall with two green holds beside the climber's line and a red hold far from it.
function wallPlate() {
  const width = 120;
  const height = 160;
  const data = new Uint8Array(width * height * 4).fill(150);
  const paint = (left, top, size, colour) => {
    for (let y = top; y < top + size; y++) for (let x = left; x < left + size; x++) data.set(colour, (y * width + x) * 4);
  };
  paint(50, 30, 14, [30, 170, 60, 255]);
  paint(56, 90, 14, [30, 170, 60, 255]);
  paint(4, 130, 14, [200, 30, 30, 255]);
  // chalk in the middle of the upper green hold
  paint(54, 34, 5, [150, 165, 150, 255]);
  return { data, width, height };
}
const wallClimber = () => Array.from({ length: 40 }, (_, index) => ({ t: index / 4, x: 0.5, y: 0.75 - index * 0.012, w: 0.2, h: 0.3 }));
const at = (plate, x, y) => y * plate.width + x;

test('the colour kept is the one around the climber, with the chalked middle of a hold filled in', () => {
  const plate = wallPlate();
  const range = pickRouteHue(plate, wallClimber());
  assert.ok(range && range.low <= 130 && range.high > 130, JSON.stringify(range));
  const keep = buildKeepMask(plate, range);
  assert.equal(keep[at(plate, 57, 37)], 255);
  assert.equal(keep[at(plate, 56, 36)], 255, 'chalk inside the hold');
  assert.equal(keep[at(plate, 60, 95)], 255);
  assert.equal(keep[at(plate, 10, 136)], 0, 'red hold of another problem');
  assert.equal(keep[at(plate, 100, 80)], 0, 'bare wall');
});

test('a wall with no colour near the climber keeps no holds', () => {
  const plate = wallPlate();
  const range = pickRouteHue(plate, wallClimber().map((s) => ({ ...s, x: 0.85 })));
  assert.equal(range, null);
  assert.ok(buildKeepMask(plate, range).every((value) => value === 0));
});

test('the climber is found against the plate and a shadow is not', () => {
  const plate = wallPlate();
  const frame = Uint8Array.from(plate.data);
  const paint = (left, top, size, colour) => {
    for (let y = top; y < top + size; y++) for (let x = left; x < left + size; x++) frame.set(colour, (y * plate.width + x) * 4);
  };
  paint(70, 60, 16, [210, 160, 130, 255]); // skin
  paint(20, 60, 16, [105, 105, 105, 255]); // shadow: darker wall, same colour
  const mask = createMatte(plate)(frame, { x: 10, y: 40, w: 100, h: 60 });
  assert.equal(mask[at(plate, 78, 68)], 255);
  assert.equal(mask[at(plate, 28, 68)], 0);
  assert.equal(mask[at(plate, 78, 20)], 0, 'outside the window');
});

test('a shadow on a coloured hold is not the climber, a limb across it is', () => {
  const plate = wallPlate();
  const paint = (data, left, top, size, colour) => {
    for (let y = top; y < top + size; y++) for (let x = left; x < left + size; x++) data.set(colour, (y * plate.width + x) * 4);
  };
  paint(plate.data, 20, 60, 16, [230, 200, 30, 255]); // yellow hold
  paint(plate.data, 70, 60, 16, [230, 200, 30, 255]);
  const frame = Uint8Array.from(plate.data);
  paint(frame, 20, 60, 16, [138, 120, 18, 255]); // the same yellow at 60% brightness
  paint(frame, 70, 60, 16, [210, 160, 130, 255]); // skin
  const mask = createMatte(plate)(frame, { x: 10, y: 40, w: 100, h: 60 });
  assert.equal(mask[at(plate, 28, 68)], 0, 'shaded hold');
  assert.equal(mask[at(plate, 78, 68)], 255, 'skin over the hold');
});

test('the window around the climber follows the track and stays inside the picture', () => {
  const samples = wallClimber();
  const size = climberWindowSize(samples, 540, 960);
  assert.ok(size.w >= 0.2 * 540 && size.h >= 0.3 * 960 && size.w <= 540 && size.h <= 960);
  for (const time of [-1, 0, 3.3, 9.75, 20]) {
    const corner = climberWindowAt(samples, time, size, 540, 960);
    assert.ok(corner.x >= 0 && corner.y >= 0 && corner.x + size.w <= 540 && corner.y + size.h <= 960);
  }
  const middle = climberWindowAt(samples, 5, size, 540, 960);
  assert.ok(Math.abs(middle.y + size.h / 2 - (0.75 - 20 * 0.012) * 960) < 2);
});
