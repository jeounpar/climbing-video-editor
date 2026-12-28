// Links per-frame person detections into tracks and picks the climber.
// Boxes are normalized to the frame: { x, y } is the centre, { w, h } the size, all 0..1.

export function iou(a, b) {
  const x1 = Math.max(a.x - a.w / 2, b.x - b.w / 2);
  const x2 = Math.min(a.x + a.w / 2, b.x + b.w / 2);
  const y1 = Math.max(a.y - a.h / 2, b.y - b.h / 2);
  const y2 = Math.min(a.y + a.h / 2, b.y + b.h / 2);
  const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
  return inter / (a.w * a.h + b.w * b.h - inter || 1);
}

function affinity(track, det, t) {
  const last = track.samples[track.samples.length - 1];
  const gap = t - last.t;
  const reach = Math.max(last.w, last.h) * (1 + gap * 2);
  const dist = Math.hypot(det.x - last.x, det.y - last.y);
  if (dist > reach) return 0;
  const sizeRatio = Math.min(det.h, last.h) / Math.max(det.h, last.h);
  if (sizeRatio < 0.3) return 0;
  return iou(last, det) + 0.5 * (1 - dist / reach) + 0.2 * sizeRatio;
}

export class Tracker {
  constructor({ maxGap = 2.0 } = {}) {
    this.maxGap = maxGap;
    this.tracks = [];
    this.nextId = 1;
  }

  active(t) {
    return this.tracks.filter((tr) => t - tr.samples[tr.samples.length - 1].t <= this.maxGap);
  }

  // Returns the active tracks that found no detection in this frame.
  update(t, detections) {
    const tracks = this.active(t);
    const pairs = [];
    for (const tr of tracks) {
      for (const det of detections) {
        const a = affinity(tr, det, t);
        if (a > 0) pairs.push({ tr, det, a });
      }
    }
    pairs.sort((p, q) => q.a - p.a);
    const usedT = new Set();
    const usedD = new Set();
    for (const { tr, det } of pairs) {
      if (usedT.has(tr) || usedD.has(det)) continue;
      usedT.add(tr);
      usedD.add(det);
      tr.samples.push({ t, ...det });
    }
    for (const det of detections) {
      if (usedD.has(det) || det.score < 0.4) continue;
      this.tracks.push({ id: this.nextId++, samples: [{ t, ...det }] });
    }
    return tracks.filter((tr) => !usedT.has(tr));
  }

  add(track, t, det) {
    track.samples.push({ t, ...det });
  }

  result(minSamples = 4) {
    return stitch(this.tracks.filter((tr) => tr.samples.length >= minSamples));
  }
}

// Joins pieces of the same person: a track that ends, and another that starts soon after
// close to where the first one stopped. The pieces may overlap for a few seconds when a
// person was briefly seen as two blobs; then the join happens where the second piece starts.
export function stitch(tracks, maxGap = 6, maxOverlap = 6) {
  const list = tracks.map((tr) => ({ id: tr.id, samples: [...tr.samples] }));
  for (;;) {
    let best = null;
    for (const a of list) {
      const end = a.samples[a.samples.length - 1];
      for (const b of list) {
        if (a === b) continue;
        const start = b.samples[0];
        const bEnd = b.samples[b.samples.length - 1];
        if (start.t <= a.samples[0].t || bEnd.t <= end.t) continue; // b must start and end later
        const gap = start.t - end.t;
        if (gap > maxGap || gap < -maxOverlap) continue;
        // Where a was when b appeared (or where a ended, if b appeared afterwards).
        let at = end;
        let cut = a.samples.length;
        if (gap <= 0) {
          cut = a.samples.findIndex((p) => p.t >= start.t);
          at = a.samples[Math.max(0, cut - 1)];
        }
        const size = Math.max(at.h, start.h);
        const dist = Math.hypot(start.x - at.x, start.y - at.y);
        const cost = gap > 0 ? dist / (size * (0.8 + gap * 0.6)) : dist / (size * 0.7);
        if (gap > 0 && Math.min(at.h, start.h) / size < 0.3) continue;
        if (cost < 1 && (!best || cost < best.cost)) best = { a, b, cost, cut };
      }
    }
    if (!best) return list;
    best.a.samples.length = best.cut;
    best.a.samples.push(...best.b.samples);
    list.splice(list.indexOf(best.b), 1);
  }
}

const median = (arr) => {
  const s = [...arr].sort((a, b) => a - b);
  return s.length ? s[Math.floor(s.length / 2)] : 0;
};

const pct = (arr, p) => {
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.round(p * (s.length - 1))))];
};

// The climber is the one who covers the most wall and stays in view for most of the clip.
// Small flickers (shadows, a swinging hold) cover little ground and do not last.
export function scoreTrack(tr, duration) {
  const ys = tr.samples.map((s) => s.y);
  const xs = tr.samples.map((s) => s.x);
  const travel = pct(ys, 0.95) - pct(ys, 0.05) + 0.5 * (pct(xs, 0.95) - pct(xs, 0.05));
  const span = (tr.samples[tr.samples.length - 1].t - tr.samples[0].t) / Math.max(duration, 1e-6);
  const seenAsPerson = tr.samples.filter((s) => !s.motion).length / tr.samples.length;
  return 2 * travel + span + 0.5 * seenAsPerson * span;
}

export function pickTarget(tracks, duration) {
  let best = null;
  let bestScore = -Infinity;
  for (const tr of tracks) {
    const score = scoreTrack(tr, duration);
    if (score > bestScore) {
      bestScore = score;
      best = tr;
    }
  }
  return best;
}
