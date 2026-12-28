import test from 'node:test';
import assert from 'node:assert/strict';
import { buildCameraPath, detectClimb, toRenderPlan, FORMATS } from '../src/shared/camera.mjs';
import { detectBeats, beatLength, snapToBeat } from '../src/shared/beats.mjs';
import { Tracker, pickTarget } from '../src/shared/tracker.mjs';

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

test('render plan keeps every crop inside the scaled picture', () => {
  for (const key of Object.keys(FORMATS)) {
    for (const [srcW, srcH] of [[3840, 2160], [1080, 1920], [720, 960]]) {
      const f = FORMATS[key];
      const path = buildCameraPath(climberSamples(), { duration: 16, srcW, srcH, outW: f.w, outH: f.h });
      const plan = toRenderPlan(path, { srcW, srcH, outW: f.w, outH: f.h, start: 2, duration: 12 });
      assert.ok(plan.precrop.x + plan.precrop.w <= srcW && plan.precrop.y + plan.precrop.h <= srcH);
      assert.equal(plan.precrop.w % 2, 0);
      const lines = plan.commands.trim().split('\n');
      assert.equal(lines.length, plan.frames);
      for (const line of lines) {
        const [, w, h, x, y] = /width (\d+), scale@s height (\d+), crop@c x (\d+), crop@c y (\d+)/.exec(line).map(Number);
        assert.ok(w % 2 === 0 && h % 2 === 0 && x + f.w <= w && y + f.h <= h, line);
      }
    }
  }
});

test('climb detection finds the time off the ground', () => {
  const climb = detectClimb(climberSamples(), 16);
  assert.ok(climb.found);
  assert.ok(climb.start > 1 && climb.start < 4.5, `start ${climb.start}`);
  assert.ok(climb.end > 12.5 && climb.end <= 16, `end ${climb.end}`);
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
