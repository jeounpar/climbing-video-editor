// The climber's outline for the colour-keep filter, cut out by a model (renderer/climbermodel.mjs) at steps
// through the clip. An outline is a square of SIDE pixels placed somewhere in the picture, one bit per pixel.

import { morph, regions } from './colorkeep.mjs';

export const SIDE = 512;
export const RATE = 15; // outlines per second; the frames between are blended
export const FEATHER = 1; // softness of the edge, in outline pixels

const SPECK = 150; // a loose piece smaller than this is not the climber
const PINHOLE = 25;

export function packBits(mask) {
  const bits = new Uint8Array(mask.length >> 3);
  for (let at = 0; at < mask.length; at++) if (mask[at]) bits[at >> 3] |= 1 << (at & 7);
  return bits;
}

export function unpackBits(bits) {
  const mask = new Uint8Array(bits.length << 3);
  for (let at = 0; at < mask.length; at++) if (bits[at >> 3] & (1 << (at & 7))) mask[at] = 255;
  return mask;
}

// Brightness and the two colour differences of one RGBA pixel.
function colourOf(data, at) {
  const luma = 0.2126 * data[at] + 0.7152 * data[at + 1] + 0.0722 * data[at + 2];
  return [luma, (data[at + 2] - luma) * 0.4734, (data[at] - luma) * 0.5578];
}

// A coloured hold behind the climber that the model took along: it has the colour the empty wall has there.
// Colour is compared in proportion to brightness, so a hold in the climber's shadow counts too.
function isWall(frame, plate, at) {
  const [wallLuma, wallBlue, wallRed] = colourOf(plate, at);
  const wallColour = Math.hypot(wallBlue, wallRed);
  const bluish = wallBlue > 2;
  if (!(wallColour > 38 || (wallColour > 9 && bluish))) return false;
  const [luma, blue, red] = colourOf(frame, at);
  const colour = Math.hypot(blue, red);
  if (colour <= 5) return false;
  const sameHue = (blue * wallBlue + red * wallRed) / (colour * wallColour + 1e-3);
  const strength = colour / (luma + 8) / (wallColour / (wallLuma + 8) + 1e-3);
  return sameHue > (bluish ? 0.93 : 0.975) && strength > 0.6 && strength < 1.6;
}

/**
 * Tidies an outline in place: takes out wall the model took for the climber, loose specks and pinholes.
 * @param mask   SIDE x SIDE bytes, 0 or 255
 * @param frame  the same square of the frame, RGBA
 * @param plate  the same square of the scene without the climber, RGBA
 */
export function cleanOutline(mask, frame, plate) {
  const wall = new Uint8Array(mask.length);
  for (let at = 0; at < mask.length; at++) if (mask[at] && isWall(frame, plate, at * 4)) wall[at] = 255;
  const scratch = new Uint8Array(mask.length);
  morph(wall, SIDE, SIDE, false, scratch);
  morph(wall, SIDE, SIDE, true, scratch);
  morph(wall, SIDE, SIDE, true, scratch);
  for (let at = 0; at < mask.length; at++) if (wall[at]) mask[at] = 0;

  const pieces = regions(mask, SIDE, SIDE);
  const drop = pieces.sizes.length > 2;
  for (let at = 0; at < mask.length; at++) if (drop && mask[at] && pieces.sizes[pieces.labels[at]] < SPECK) mask[at] = 0;
  const gaps = regions(mask.map((value) => 255 - value), SIDE, SIDE);
  for (let at = 0; at < mask.length; at++) if (!mask[at] && gaps.sizes[gaps.labels[at]] < PINHOLE) mask[at] = 255;
  return mask;
}

const FAR = 1e6;

// Distance from each pixel to the nearest pixel that is (inside = true) outside the mask, or inside it.
function distances(mask, inside) {
  const far = new Float32Array(mask.length);
  for (let at = 0; at < mask.length; at++) far[at] = !mask[at] === inside ? 0 : FAR;
  const relax = (at, x, y, step) => {
    let best = far[at];
    if (x - step >= 0 && x - step < SIDE) best = Math.min(best, far[at - step] + 1);
    if (y - step < 0 || y - step >= SIDE) return best;
    best = Math.min(best, far[at - step * SIDE] + 1);
    if (x > 0) best = Math.min(best, far[at - step * SIDE - 1] + 1.4142);
    if (x < SIDE - 1) best = Math.min(best, far[at - step * SIDE + 1] + 1.4142);
    return best;
  };
  for (let at = 0; at < far.length; at++) far[at] = relax(at, at % SIDE, (at / SIDE) | 0, 1);
  for (let at = far.length - 1; at >= 0; at--) far[at] = relax(at, at % SIDE, (at / SIDE) | 0, -1);
  return far;
}

// How deep inside the outline each pixel of the square at (x, y) lies; negative outside.
function depth(outline, x, y) {
  const moved = new Uint8Array(SIDE * SIDE);
  const mask = unpackBits(outline.bits);
  const shiftX = outline.x - x;
  const shiftY = outline.y - y;
  for (let row = Math.max(0, shiftY); row < Math.min(SIDE, SIDE + shiftY); row++) {
    const from = (row - shiftY) * SIDE + Math.max(0, -shiftX);
    moved.set(mask.subarray(from, from + SIDE - Math.abs(shiftX)), row * SIDE + Math.max(0, shiftX));
  }
  const inner = distances(moved, true);
  const outer = distances(moved, false);
  return inner.map((value, at) => value - outer[at]);
}

/**
 * The outline at a time. Between two steps the shapes are blended by how deep each pixel lies in them,
 * so a moving limb lands halfway instead of showing twice.
 * @param outlines Map of step (time * RATE) to { x, y, bits }
 * @returns { x, y, mask } with mask SIDE x SIDE bytes 0..255, or null when no step near the time was cut out
 */
export function outlineAt(outlines, time) {
  const step = time * RATE;
  const before = outlines.get(Math.floor(step));
  const after = outlines.get(Math.floor(step) + 1);
  const mix = step - Math.floor(step);
  const only = mix < 0.02 || !after ? before : mix > 0.98 || !before ? after : null;
  if (only) return { x: only.x, y: only.y, mask: unpackBits(only.bits) };
  if (!before) return null;
  const x = Math.round(before.x + (after.x - before.x) * mix);
  const y = Math.round(before.y + (after.y - before.y) * mix);
  const first = depth(before, x, y);
  const second = depth(after, x, y);
  const mask = new Uint8Array(SIDE * SIDE);
  for (let at = 0; at < mask.length; at++) mask[at] = Math.min(1, Math.max(0, first[at] * (1 - mix) + second[at] * mix + 0.3)) * 255;
  return { x, y, mask };
}

// The climber's box at a time, between the samples of the track; null without a track.
export function climberBoxAt(samples, time) {
  if (!samples.length) return null;
  let after = samples.findIndex((sample) => sample.t >= time);
  if (after < 0) after = samples.length - 1;
  const [a, b] = [samples[Math.max(0, after - 1)], samples[after]];
  const mix = b.t > a.t ? Math.min(1, Math.max(0, (time - a.t) / (b.t - a.t))) : 0;
  const between = (key) => a[key] + (b[key] - a[key]) * mix;
  return { x: between('x'), y: between('y'), w: between('w'), h: between('h') };
}
