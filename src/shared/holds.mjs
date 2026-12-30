// Holds and volumes found by the segmentation model, and what the colour-keep filter makes of them:
// each hold's colour, which colour is the climber's route, and the mask of that route's holds.
// Pictures are RGBA bytes, row by row; masks are one byte per pixel, 0 or 255.

const MIN_SCORE = 0.05; // below SURE a hold is only a guess: the user can still pick it, the app does not
export const SURE = 0.25;
const MAX_OVERLAP = 0.6; // boxes overlapping more than this are the same hold found twice
const BINS = 36; // hue bins of 10 degrees
const VIVID = 70; // saturation of a pixel that shows a hold's colour
const DARK = 40;

// Hue in degrees, saturation and value 0..255.
export function hsv(red, green, blue) {
  const max = Math.max(red, green, blue);
  const min = Math.min(red, green, blue);
  const delta = max - min;
  if (delta === 0) return [0, 0, max];
  let hue;
  if (max === red) hue = ((green - blue) / delta) % 6;
  else if (max === green) hue = (blue - red) / delta + 2;
  else hue = (red - green) / delta + 4;
  return [(hue * 60 + 360) % 360, (delta / max) * 255, max];
}

// OKLab: a colour space where equal distances look about equally different.
const linear = (byte) => {
  const c = byte / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
};
export function oklab(red, green, blue) {
  const [r, g, b] = [linear(red), linear(green), linear(blue)];
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s, 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s];
}

const iou = (a, b) => {
  const width = Math.min(a.right, b.right) - Math.max(a.left, b.left);
  const height = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
  if (width <= 0 || height <= 0) return 0;
  const shared = width * height;
  return shared / ((a.right - a.left) * (a.bottom - a.top) + (b.right - b.left) * (b.bottom - b.top) - shared);
};

/**
 * Reads the model's raw output: per candidate, box centre and size in input pixels, one score, 32 mask weights.
 * @param rows   Float32Array laid out [4 + 1 + weights][candidates]
 * @returns candidates worth keeping, strongest first: { left, top, right, bottom (input pixels), score, weights }
 */
export function decodeHolds(rows, candidates, weightCount = 32) {
  const found = [];
  for (let k = 0; k < candidates; k++) {
    const score = rows[4 * candidates + k];
    if (score < MIN_SCORE) continue;
    const [x, y, w, h] = [rows[k], rows[candidates + k], rows[2 * candidates + k], rows[3 * candidates + k]];
    const weights = new Float32Array(weightCount);
    for (let n = 0; n < weightCount; n++) weights[n] = rows[(5 + n) * candidates + k];
    found.push({ left: x - w / 2, top: y - h / 2, right: x + w / 2, bottom: y + h / 2, score, weights });
  }
  found.sort((a, b) => b.score - a.score);
  const kept = [];
  for (const hold of found) if (!kept.some((other) => iou(other, hold) > MAX_OVERLAP)) kept.push(hold);
  return kept;
}

/**
 * Draws each hold's mask at the picture's size.
 * @param holds   from decodeHolds
 * @param protos  { data: Float32Array [count][height][width], width, height } covering the model's whole input
 * @param scale   input pixels per picture pixel
 * @returns holds as { left, top, right, bottom (picture pixels, right and bottom exclusive), score, mask, area }
 *          where mask covers only the hold's own box
 */
export function rasterizeHolds(holds, protos, scale, width, height, inputSize) {
  const perInput = protos.width / inputSize;
  const plane = protos.width * protos.height;
  const result = [];
  for (const hold of holds) {
    const left = Math.max(0, Math.floor(hold.left / scale));
    const top = Math.max(0, Math.floor(hold.top / scale));
    const right = Math.min(width, Math.ceil(hold.right / scale));
    const bottom = Math.min(height, Math.ceil(hold.bottom / scale));
    if (right - left < 2 || bottom - top < 2) continue;
    const mask = new Uint8Array((right - left) * (bottom - top));
    let area = 0;
    for (let y = top; y < bottom; y++) {
      const py = Math.min(protos.height - 1.001, Math.max(0, (y + 0.5) * scale * perInput - 0.5));
      const y0 = Math.floor(py);
      const fy = py - y0;
      for (let x = left; x < right; x++) {
        const px = Math.min(protos.width - 1.001, Math.max(0, (x + 0.5) * scale * perInput - 0.5));
        const x0 = Math.floor(px);
        const fx = px - x0;
        const at = y0 * protos.width + x0;
        let sum = 0;
        for (let n = 0; n < hold.weights.length; n++) {
          const base = n * plane + at;
          const upper = protos.data[base] * (1 - fx) + protos.data[base + 1] * fx;
          const lower = protos.data[base + protos.width] * (1 - fx) + protos.data[base + protos.width + 1] * fx;
          sum += hold.weights[n] * (upper * (1 - fy) + lower * fy);
        }
        if (sum > 0) {
          mask[(y - top) * (right - left) + x - left] = 255;
          area++;
        }
      }
    }
    if (area >= 6) result.push({ left, top, right, bottom, score: hold.score, mask, area });
  }
  return result;
}

/**
 * Gives every hold its colour. A hold sitting on a volume is its own hold, so the volume's colour is read
 * from the part no smaller hold covers.
 * Adds to each hold: kind ('colour' | 'white' | 'black' | 'grey'), hue (degrees, for 'colour'), x, y (centre, 0..1).
 * @returns owner map: for each picture pixel, index + 1 of the smallest hold covering it (0 = wall)
 */
export function colourHolds(plate, holds) {
  const { data, width, height } = plate;
  const owner = new Int32Array(width * height);
  // a smaller hold on a bigger one owns its pixels, and a guess never takes pixels from a sure hold
  const sure = (hold) => (hold.score === undefined || hold.score >= SURE ? 1 : 0);
  const order = holds.map((_, index) => index).sort((a, b) => sure(holds[a]) - sure(holds[b]) || holds[b].area - holds[a].area);
  for (const index of order) {
    const hold = holds[index];
    const span = hold.right - hold.left;
    for (let y = hold.top; y < hold.bottom; y++) {
      for (let x = hold.left; x < hold.right; x++) if (hold.mask[(y - hold.top) * span + x - hold.left]) owner[y * width + x] = index + 1;
    }
  }
  holds.forEach((hold, index) => {
    const span = hold.right - hold.left;
    const hues = new Float64Array(BINS);
    const values = [];
    let vivid = 0;
    let own = 0;
    const sums = [0, 0, 0];
    let satSum = 0;
    let sumX = 0;
    let sumY = 0;
    for (let y = hold.top; y < hold.bottom; y++) {
      for (let x = hold.left; x < hold.right; x++) {
        if (!hold.mask[(y - hold.top) * span + x - hold.left]) continue;
        sumX += x;
        sumY += y;
        const at = y * width + x;
        if (owner[at] !== index + 1) continue;
        own++;
        const [hue, saturation, value] = hsv(data[at * 4], data[at * 4 + 1], data[at * 4 + 2]);
        if (saturation >= VIVID && value >= DARK) {
          vivid++;
          hues[Math.min(BINS - 1, Math.floor(hue / 10))] += saturation;
          satSum += saturation;
          sums[0] += data[at * 4];
          sums[1] += data[at * 4 + 1];
          sums[2] += data[at * 4 + 2];
        } else values.push(value);
      }
    }
    hold.x = (sumX / hold.area + 0.5) / width;
    hold.y = (sumY / hold.area + 0.5) / height;
    hold.own = own;
    if (own && vivid >= own * 0.3) {
      // peak of the hue histogram, smoothed over neighbours, then the weighted mean around it
      let peak = 0;
      let best = -1;
      for (let bin = 0; bin < BINS; bin++) {
        const around = hues[(bin + BINS - 1) % BINS] + hues[bin] * 2 + hues[(bin + 1) % BINS];
        if (around > best) [best, peak] = [around, bin];
      }
      const before = hues[(peak + BINS - 1) % BINS];
      const after = hues[(peak + 1) % BINS];
      hold.kind = 'colour';
      hold.sat = satSum / vivid;
      hold.lab = oklab(sums[0] / vivid, sums[1] / vivid, sums[2] / vivid);
      hold.hue = (((peak + 0.5 + (after - before) / (before + hues[peak] + after)) * 10) % 360 + 360) % 360;
    } else {
      values.sort((a, b) => a - b);
      const middle = values.length ? values[values.length >> 1] : 128;
      hold.kind = middle < 75 ? 'black' : middle > 165 ? 'white' : 'grey';
      hold.hue = null;
      hold.lab = null;
    }
  });
  return owner;
}

const hueGap = (a, b) => Math.abs(((a - b + 540) % 360) - 180);

/**
 * Sorts the coloured holds into colours. Hues of one colour bunch together (red sits within a few degrees,
 * pink a little way off), so the bunches are the peaks of the holds' hue histogram; a hold belongs to the
 * peak nearest to it.
 * @returns list of { low, high } hue ranges in degrees, low inclusive, high exclusive, wrapping past 360
 */
export function hueGroups(holds) {
  const density = new Float64Array(360);
  const SIGMA = 1.5;
  for (const hold of holds) {
    if (hold.kind !== 'colour') continue;
    for (let offset = -6; offset <= 6; offset++) {
      const at = ((Math.round(hold.hue) + offset) % 360 + 360) % 360;
      density[at] += Math.exp(-(offset * offset) / (2 * SIGMA * SIGMA));
    }
  }
  let peaks = [];
  for (let hue = 0; hue < 360; hue++) {
    const here = density[hue];
    if (here > 0.5 && here >= density[(hue + 359) % 360] && here > density[(hue + 1) % 360]) peaks.push(hue);
  }
  if (!peaks.length) return [];
  const gap = (a, b) => Math.abs(((a - b + 540) % 360) - 180);
  // lowest point on the way from one peak to the next
  const dipBetween = (from, to) => {
    let lowest = density[from];
    for (let hue = from; hue !== to; hue = (hue + 1) % 360) lowest = Math.min(lowest, density[hue]);
    return lowest;
  };
  // a peak is its own colour only if a real dip parts it from its stronger neighbour, or it is far from it;
  // a lone hold a few degrees off (in shade, chalked) is the same colour
  for (let changed = true; changed && peaks.length > 1; ) {
    changed = false;
    for (let index = 0; index < peaks.length; index++) {
      const here = peaks[index];
      const next = peaks[(index + 1) % peaks.length];
      const weaker = density[here] < density[next] ? here : next;
      const shallow = dipBetween(here, next) > 0.5 * density[weaker];
      const stray = density[weaker] < 1.6 && gap(here, next) <= 8;
      if (shallow || stray) {
        peaks = peaks.filter((peak) => peak !== weaker);
        changed = true;
        break;
      }
    }
  }
  if (peaks.length < 2) return [{ low: 0, high: 360 }];
  const halfway = (from, to) => (from + Math.round((((to - from) % 360) + 360) % 360 / 2)) % 360;
  const borders = peaks.map((peak, index) => halfway(peak, peaks[(index + 1) % peaks.length]));
  return peaks.map((_, index) => ({ low: borders[(index + peaks.length - 1) % peaks.length], high: borders[index] }));
}

const inHues = (hue, range) => {
  const at = Math.round(hue) % 360;
  if (range.low === 0 && range.high === 360) return true;
  return range.low < range.high ? at >= range.low && at < range.high : at >= range.low || at < range.high;
};

/**
 * The colour of the route the climber is on. Hands and feet are at the top and bottom of the climber's box,
 * so a hold that keeps showing up there is one they use; a route's holds are nearly all used, while the holds
 * of other routes are mostly never reached. Grey things (bolt covers, screw-on chips, shaded wall) are no route.
 * @param samples  the climber's track, boxes normalized to the picture
 * @returns { kind: 'colour', low, high } | { kind: 'white' | 'black' } | null when nothing stands out
 */
export function pickRoute(all, samples) {
  const holds = all.filter(isSure);
  if (!holds.length || !samples.length) return null;
  const step = Math.max(1, Math.floor(samples.length / 300));
  const visits = [];
  for (let index = 0; index < samples.length; index += step) visits.push(samples[index]);
  for (const hold of holds) {
    let used = 0;
    for (const box of visits) {
      const across = Math.abs(hold.x - box.x) / (box.w / 2);
      const down = (hold.y - box.y) / (box.h / 2);
      if (across <= 1.15 && Math.abs(down) <= 1.15 && (down < -0.55 || down > 0.6)) used++;
    }
    hold.near = used / visits.length;
  }
  const score = (members) => {
    let weight = 0;
    let used = 0;
    for (const hold of members) {
      weight += Math.sqrt(hold.area) * hold.near;
      if (hold.near > 0.03) used++;
    }
    return used >= 2 ? (weight * used) / members.length : 0;
  };
  let best = null;
  let bestScore = 0;
  for (const kind of ['white', 'black']) {
    const value = score(holds.filter((hold) => hold.kind === kind));
    if (value > bestScore) [bestScore, best] = [value, { kind }];
  }
  for (const range of hueGroups(holds)) {
    const value = score(holds.filter((hold) => hold.kind === 'colour' && inHues(hold.hue, range)));
    if (value > bestScore) [bestScore, best] = [value, { kind: 'colour', ...range }];
  }
  return best;
}

/** False for a hold the model only guessed at. */
export const isSure = (hold) => hold.score === undefined || hold.score >= SURE;

export const onRoute = (hold, route) => !!route && hold.kind === route.kind && (route.kind !== 'colour' || inHues(hold.hue, route));

/** Mask of the route's holds: see holdsMask. */
export function routeMask(plate, holds, owner, route) {
  if (!route || route.kind !== 'colour') return new Uint8Array(plate.width * plate.height);
  return holdsMask(plate, holds, owner, new Set(holds.filter((hold) => onRoute(hold, route))));
}

/**
 * Mask of the chosen holds. Inside a hold the model's outline decides, so chalked and shaded parts stay;
 * at the rim the hold's own colour decides, so the edge sits on the real edge.
 * @param chosen Set of holds
 * @returns Uint8Array, 255 where colour is kept
 */
export function holdsMask(plate, holds, owner, chosen) {
  const { data, width, height } = plate;
  const keep = new Uint8Array(width * height);
  const RIM = 3;
  holds.forEach((hold, index) => {
    if (!chosen.has(hold)) return;
    const span = hold.right - hold.left;
    const inMask = (x, y) => x >= hold.left && x < hold.right && y >= hold.top && y < hold.bottom && hold.mask[(y - hold.top) * span + x - hold.left] > 0;
    for (let y = Math.max(0, hold.top - RIM); y < Math.min(height, hold.bottom + RIM); y++) {
      for (let x = Math.max(0, hold.left - RIM); x < Math.min(width, hold.right + RIM); x++) {
        const at = y * width + x;
        const inside = inMask(x, y);
        if (inside && owner[at] !== index + 1) continue; // a smaller hold sits here; it speaks for itself
        // deep inside: every neighbour is the hold too
        if (inside && inMask(x - 1, y) && inMask(x + 1, y) && inMask(x, y - 1) && inMask(x, y + 1)) {
          keep[at] = 255;
          continue;
        }
        // rim, or just outside the outline: only what has the hold's colour
        let close = inside;
        for (let dy = -RIM; dy <= RIM && !close; dy++) for (let dx = -RIM; dx <= RIM && !close; dx++) close = inMask(x + dx, y + dy);
        if (!close || hold.kind !== 'colour' || (owner[at] && owner[at] !== index + 1)) continue;
        const [hue, saturation, value] = hsv(data[at * 4], data[at * 4 + 1], data[at * 4 + 2]);
        // as vivid as the hold itself: a wall of the same hue (plywood behind a yellow hold) is paler
        if (saturation >= Math.max(VIVID, hold.sat * 0.6) && value >= DARK && hueGap(hue, hold.hue) <= 18) keep[at] = 255;
      }
    }
  });
  return keep;
}
