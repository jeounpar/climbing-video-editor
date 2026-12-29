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
        const bEnd = b.samples[b.samples.length - 1];
        if (bEnd.t <= end.t) continue; // b must end later
        let join = b.samples;
        if (join[0].t <= a.samples[0].t) {
          // b started first: fine only if, until a ended, b was the still-camera "ghost" the
          // background picture leaves where the climber spends most of the clip.
          const k = join.findIndex((p) => p.t > end.t);
          if (k <= 0 || join.slice(0, k).some((p) => !p.motion)) continue;
          join = join.slice(k);
        }
        const start = join[0];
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
        if (cost < 1 && (!best || cost < best.cost)) best = { a, b, cost, cut, join };
      }
    }
    if (!best) return list;
    best.a.samples.length = best.cut;
    best.a.samples.push(...best.join);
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

// The climber moves up and down the wall, sits higher in the frame and stays in view; people
// watching stand still near the bottom for just as long, so time in view only scales the rest.
// Small flickers (shadows, a swinging hold) cover little ground and are rarely seen as a person.
export function scoreTrack(tr, duration) {
  const ys = tr.samples.map((s) => s.y);
  const xs = tr.samples.map((s) => s.x);
  const vertical = pct(ys, 0.95) - pct(ys, 0.05);
  const sideways = pct(xs, 0.95) - pct(xs, 0.05);
  const height = 1 - ys.reduce((sum, y) => sum + y, 0) / ys.length;
  const span = (tr.samples[tr.samples.length - 1].t - tr.samples[0].t) / Math.max(duration, 1e-6);
  const seenAsPerson = tr.samples.filter((s) => !s.motion).length / tr.samples.length;
  return span * (0.3 + 3 * vertical + 0.5 * sideways + height) * (0.7 + 0.3 * seenAsPerson);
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
