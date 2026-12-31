// Colour-keep filter: the climber and the holds of the climber's route stay in colour, the rest goes grey.
// Works on a still-camera clip, from a "plate": the scene with the climber removed.
// Pictures are RGBA bytes, row by row; masks are one byte per pixel, 0 or 255.

import { colourHolds, pickRoute, onRoute, isSure, holdsMask } from './holds.mjs';

const BINS = 36; // hue bins of 10 degrees
const VIVID = 110; // saturation a pixel needs to count when looking for the route colour
const STRONG = 70; // saturation of a sure hold pixel
const WEAK = 35; // chalked or shaded part of the same hold
const DARK = 40;

// Hue in degrees, saturation and value 0..255.
function hsv(red, green, blue) {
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

function hueShares(image, left, top, right, bottom, into) {
  const { data, width } = image;
  for (let y = top; y < bottom; y += 2) {
    for (let x = left; x < right; x += 2) {
      const at = (y * width + x) * 4;
      const [hue, saturation, value] = hsv(data[at], data[at + 1], data[at + 2]);
      if (saturation >= VIVID && value >= DARK) into[Math.min(BINS - 1, Math.floor(hue / 10))]++;
    }
  }
}

const normalized = (counts) => {
  const total = counts.reduce((sum, count) => sum + count, 0) || 1;
  return Array.from(counts, (count) => count / total);
};

/**
 * The hold colour that shows up around the climber more than on the wall as a whole.
 * @param plate    { data, width, height }
 * @param samples  the climber's track, boxes normalized to the frame
 * @returns { low, high } hue range in degrees (low > high when it wraps past red), or null when
 *          the route has no colour to keep (white, grey, black holds) or there is no climber.
 */
export function pickRouteHue(plate, samples) {
  if (!samples.length) return null;
  const { width, height } = plate;
  const wall = new Float64Array(BINS);
  hueShares(plate, 0, 0, width, height, wall);
  const near = new Float64Array(BINS);
  const step = Math.max(1, Math.floor(samples.length / 80));
  for (let index = 0; index < samples.length; index += step) {
    const box = samples[index];
    const left = Math.max(0, Math.round((box.x - box.w * 0.6) * width));
    const right = Math.min(width, Math.round((box.x + box.w * 0.6) * width));
    const top = Math.max(0, Math.round((box.y - box.h * 0.6) * height));
    const bottom = Math.min(height, Math.round((box.y + box.h * 0.6) * height));
    hueShares(plate, left, top, right, bottom, near);
  }
  const wallShare = normalized(wall);
  const nearShare = normalized(near);
  const gain = nearShare.map((share, bin) => share - wallShare[bin]);
  const peak = gain.indexOf(Math.max(...gain));
  if (gain[peak] < 0.03) return null;
  let low = peak;
  let high = peak;
  while (high - low < 10 && gain[(low - 1 + BINS) % BINS] > 0.004) low--;
  while (high - low < 10 && gain[(high + 1) % BINS] > 0.004) high++;
  return { low: ((low + BINS) % BINS) * 10, high: (((high + 1) % BINS) || BINS) * 10 };
}

const inRange = (hue, range) => (range.low < range.high ? hue >= range.low && hue < range.high : hue >= range.low || hue < range.high);

// 3x3 minimum (grow = false) or maximum (grow = true), done as rows then columns.
export function morph(mask, width, height, grow, scratch) {
  const pick = grow ? Math.max : Math.min;
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      scratch[row + x] = pick(mask[row + Math.max(0, x - 1)], mask[row + x], mask[row + Math.min(width - 1, x + 1)]);
    }
  }
  for (let y = 0; y < height; y++) {
    const above = Math.max(0, y - 1) * width;
    const row = y * width;
    const below = Math.min(height - 1, y + 1) * width;
    for (let x = 0; x < width; x++) mask[row + x] = pick(scratch[above + x], scratch[row + x], scratch[below + x]);
  }
}

function repeatMorph(mask, width, height, grow, times, scratch) {
  for (let pass = 0; pass < times; pass++) morph(mask, width, height, grow, scratch);
}

// Labels the 4-connected regions of non-zero pixels; returns the label map and each region's size.
export function regions(mask, width, height) {
  const labels = new Int32Array(width * height);
  const sizes = [0];
  const stack = [];
  let label = 0;
  const visit = (at) => {
    if (!mask[at] || labels[at]) return;
    labels[at] = label;
    stack.push(at);
  };
  for (let seed = 0; seed < labels.length; seed++) {
    if (!mask[seed] || labels[seed]) continue;
    label = sizes.length;
    let size = 0;
    visit(seed);
    while (stack.length) {
      const at = stack.pop();
      size++;
      const x = at % width;
      if (x > 0) visit(at - 1);
      if (x < width - 1) visit(at + 1);
      if (at >= width) visit(at - width);
      if (at < labels.length - width) visit(at + width);
    }
    sizes.push(size);
  }
  return { labels, sizes };
}

// Background that cannot be reached from the picture's edge is a hole inside a hold.
function fillHoles(mask, width, height) {
  const outside = new Uint8Array(mask.length);
  const stack = [];
  const visit = (at) => {
    if (mask[at] || outside[at]) return;
    outside[at] = 1;
    stack.push(at);
  };
  for (let x = 0; x < width; x++) {
    visit(x);
    visit((height - 1) * width + x);
  }
  for (let y = 0; y < height; y++) {
    visit(y * width);
    visit(y * width + width - 1);
  }
  while (stack.length) {
    const at = stack.pop();
    const x = at % width;
    if (x > 0) visit(at - 1);
    if (x < width - 1) visit(at + 1);
    if (at >= width) visit(at - width);
    if (at < mask.length - width) visit(at + width);
  }
  for (let at = 0; at < mask.length; at++) if (!outside[at]) mask[at] = 255;
}

/**
 * Marks the holds of the given colour on the plate.
 * @returns Uint8Array, one byte per pixel, 255 where the colour is kept
 */
export function buildKeepMask(plate, range) {
  const { data, width, height } = plate;
  const size = width * height;
  const keep = new Uint8Array(size);
  if (!range) return keep;
  const strong = new Uint8Array(size);
  const either = new Uint8Array(size);
  for (let at = 0; at < size; at++) {
    const [hue, saturation, value] = hsv(data[at * 4], data[at * 4 + 1], data[at * 4 + 2]);
    if (!inRange(hue, range)) continue;
    if (saturation >= STRONG && value >= DARK) strong[at] = 255;
    if (saturation >= WEAK && value >= DARK * 0.6) either[at] = 255;
  }
  const scratch = new Uint8Array(size);
  morph(strong, width, height, false, scratch);
  morph(strong, width, height, true, scratch);
  const sure = regions(strong, width, height);
  const minArea = Math.max(12, Math.round(size / 9000));
  for (let at = 0; at < size; at++) if (strong[at] && sure.sizes[sure.labels[at]] < minArea) strong[at] = 0;

  // A hold's faded part joins it; a faded region several times larger than its sure part is the wall.
  const grown = regions(either, width, height);
  const sureArea = new Float64Array(grown.sizes.length);
  for (let at = 0; at < size; at++) if (strong[at]) sureArea[grown.labels[at]]++;
  for (let at = 0; at < size; at++) {
    const label = grown.labels[at];
    const joins = label && sureArea[label] > 0 && grown.sizes[label] <= sureArea[label] * 3;
    keep[at] = strong[at] || joins ? 255 : 0;
  }
  repeatMorph(keep, width, height, true, 3, scratch);
  repeatMorph(keep, width, height, false, 3, scratch);
  fillHoles(keep, width, height);
  morph(keep, width, height, true, scratch);
  return keep;
}

// The same picture FFmpeg compares in: video-range luma and chroma.
function toYuv(data, at, into, to) {
  const red = data[at];
  const green = data[at + 1];
  const blue = data[at + 2];
  const luma = 0.2126 * red + 0.7152 * green + 0.0722 * blue;
  into[to] = 16 + luma * 0.8588;
  into[to + 1] = 128 + (blue - luma) * 0.4734;
  into[to + 2] = 128 + (red - luma) * 0.5578;
}

// The export redoes this in FFmpeg from the same numbers.
export const MATTE = { brighter: 28, darker: 0.45, chroma: 8, shade: 0.5, open: 1, close: 4, feather: 1.5 };

/**
 * Finds the climber as whatever differs from the plate inside a window around them. A shadow only
 * darkens the wall and keeps its colour, so it is not taken for the climber. On a coloured hold a
 * shadow also dims the colour, so the more colour the plate has, the more it may change.
 * @returns function (frame RGBA bytes, window { x, y, w, h } in pixels) => mask of the whole picture
 */
export function createMatte(plate) {
  const { width, height } = plate;
  const size = width * height;
  const base = new Float32Array(size * 3);
  for (let at = 0; at < size; at++) toYuv(plate.data, at * 4, base, at * 3);
  const mask = new Uint8Array(size);
  const now = new Float32Array(3);
  let part = new Uint8Array(0);
  let scratch = part;
  return (frame, window) => {
    mask.fill(0);
    if (part.length !== window.w * window.h) {
      part = new Uint8Array(window.w * window.h);
      scratch = new Uint8Array(part.length);
    }
    for (let y = 0; y < window.h; y++) {
      for (let x = 0; x < window.w; x++) {
        const at = (window.y + y) * width + window.x + x;
        toYuv(frame, at * 4, now, 0);
        const luma = base[at * 3];
        const differs =
          now[0] > luma + MATTE.brighter ||
          now[0] < luma * MATTE.darker ||
          Math.abs(now[1] - base[at * 3 + 1]) > MATTE.chroma + MATTE.shade * Math.abs(base[at * 3 + 1] - 128) ||
          Math.abs(now[2] - base[at * 3 + 2]) > MATTE.chroma + MATTE.shade * Math.abs(base[at * 3 + 2] - 128);
        part[y * window.w + x] = differs ? 255 : 0;
      }
    }
    repeatMorph(part, window.w, window.h, false, MATTE.open, scratch);
    repeatMorph(part, window.w, window.h, true, MATTE.open + MATTE.close, scratch);
    repeatMorph(part, window.w, window.h, false, MATTE.close, scratch);
    for (let y = 0; y < window.h; y++) mask.set(part.subarray(y * window.w, (y + 1) * window.w), (window.y + y) * width + window.x);
    return mask;
  };
}

const percentile = (values, share) => [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(share * values.length))];

// One window size for the whole clip, roomy enough for a stretched-out pose.
export function climberWindowSize(samples, width, height) {
  if (!samples.length) return { w: 0, h: 0 };
  const wide = percentile(samples.map((sample) => sample.w), 0.95) * 1.6 * width;
  const tall = percentile(samples.map((sample) => sample.h), 0.95) * 1.35 * height;
  return { w: Math.min(width, Math.ceil(wide / 2) * 2), h: Math.min(height, Math.ceil(tall / 2) * 2) };
}

// Top-left corner of the window at time t: follows the track, holding its first and last position.
export function climberWindowAt(samples, time, size, width, height) {
  let after = samples.findIndex((sample) => sample.t >= time);
  if (after < 0) after = samples.length - 1;
  const before = Math.max(0, after - 1);
  const [a, b] = [samples[before], samples[after]];
  const mix = b.t > a.t ? Math.min(1, Math.max(0, (time - a.t) / (b.t - a.t))) : 0;
  const centreX = (a.x + (b.x - a.x) * mix) * width;
  const centreY = (a.y + (b.y - a.y) * mix) * height;
  return {
    x: Math.min(width - size.w, Math.max(0, Math.round(centreX - size.w / 2))),
    y: Math.min(height - size.h, Math.max(0, Math.round(centreY - size.h / 2))),
  };
}

/**
 * Everything the filter needs for one clip and one climber.
 * @param holds  holds found on the plate by the model (renderer/holdmodel.mjs), or null to go by colour alone
 * @param chosen Set of holds the user chose to keep; null to keep the holds of the route worked out
 * @returns { routeHue, route, mask, windowSize, byModel, owner, auto }
 *          routeHue is null when the route has no colour to keep; owner maps each pixel to its hold (index + 1);
 *          auto is the Set of holds the app would keep by itself
 */
export function prepareKeep(plate, samples, holds = null, chosen = null) {
  const windowSize = climberWindowSize(samples, plate.width, plate.height);
  if (!holds) {
    const routeHue = pickRouteHue(plate, samples);
    return { routeHue, mask: buildKeepMask(plate, routeHue), windowSize, byModel: false, owner: null, auto: null };
  }
  const owner = colourHolds(plate, holds);
  const route = pickRoute(holds, samples);
  const coloured = route && route.kind === 'colour';
  const routeHue = coloured ? { low: route.low, high: route.high } : null;
  const auto = new Set(coloured ? holds.filter((hold) => isSure(hold) && onRoute(hold, route)) : []);
  return { routeHue, route, mask: holdsMask(plate, holds, owner, chosen || auto), windowSize, byModel: true, owner, auto };
}
