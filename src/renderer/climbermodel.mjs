// Cuts the climber out of the frames of a clip with SAM 2.1 small, through ONNX Runtime Web.
// The model file is optional, and it runs on the graphics card only: on the CPU one outline takes seconds.
// Without either, the colour-keep filter finds the climber by comparing with the empty wall.
import { createSession, getDetector, loadVideo, seek } from './analyze.mjs';
import { SIDE, RATE, cleanOutline, packBits, climberBoxAt } from '../shared/outline.mjs';

const MODEL = new URL('../../models/climber.onnx', import.meta.url).href;
const SIZE = 1024; // model input, square
const MARGIN = 12; // around the person's box, in input pixels

let enginePromise = null;

async function createEngine() {
  if (!navigator.gpu) return null;
  const found = await fetch(MODEL, { method: 'HEAD' }).then((response) => response.ok, () => false);
  return found ? createSession('webgpu', MODEL) : null;
}

const canvasOf = (side) => {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = side;
  return canvas;
};

// One square for the whole clip, roomy enough for a stretched-out pose; in pixels of the picture.
export function outlineSquare(windowSize, width, height) {
  return Math.min(width, height, Math.max(windowSize.w, windowSize.h));
}

// The person in the square, as the model wants the box: the detector's best find, else the track's box.
async function personBox(detector, square, track, corner, scale) {
  const found = detector ? await detector.detect(square).catch(() => []) : [];
  const best = found.sort((a, b) => b.width * b.height * b.score - a.width * a.height * a.score)[0];
  const box = best
    ? [best.left, best.top, best.left + best.width, best.top + best.height]
    : [track.left - corner.x, track.top - corner.y, track.right - corner.x, track.bottom - corner.y].map((value) => value * scale);
  return Float32Array.from([box[0] - MARGIN, box[1] - MARGIN, box[2] + MARGIN, box[3] + MARGIN]);
}

/**
 * @param url       the clip, at the size of the plate
 * @param plate     { data, width, height }, the scene without the climber
 * @param samples   the climber's track
 * @param square    side of the square to look in, from outlineSquare
 * @param steps     which outlines to make: step numbers, time * RATE
 * @param onOutline called with (step, { x, y, bits }) as each one is ready; x and y in outline pixels
 * @returns false when there is no model or no graphics card to run it on
 */
export async function outlineClimber({ url, plate, samples, square, steps, onOutline, signal }) {
  if (!enginePromise) enginePromise = createEngine().catch(() => null);
  const engine = await enginePromise;
  if (!engine) return false;
  const detector = await getDetector().catch(() => null);
  const video = await loadVideo(url);
  const { width, height } = plate;
  const wall = document.createElement('canvas');
  wall.width = width;
  wall.height = height;
  wall.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(plate.data), width, height), 0, 0);
  const large = canvasOf(SIZE);
  const largeContext = large.getContext('2d', { willReadFrequently: true });
  largeContext.imageSmoothingQuality = 'high';
  const small = canvasOf(SIDE).getContext('2d', { willReadFrequently: true });
  const plane = SIZE * SIZE;
  const input = new Float32Array(3 * plane);
  const smallPixels = (source, corner) => {
    small.drawImage(source, corner.x, corner.y, square, square, 0, 0, SIDE, SIDE);
    return small.getImageData(0, 0, SIDE, SIDE).data;
  };

  for (const step of steps) {
    if (signal && signal.aborted) throw new DOMException('aborted', 'AbortError');
    const time = step / RATE;
    // half a frame in, so the seek lands on the frame and not on the one before
    await seek(video, Math.min(video.duration - 0.05, time + 1 / 60));
    const at = climberBoxAt(samples, time);
    const corner = {
      x: Math.round(Math.min(width - square, Math.max(0, at.x * width - square / 2))),
      y: Math.round(Math.min(height - square, Math.max(0, at.y * height - square / 2))),
    };
    largeContext.drawImage(video, corner.x, corner.y, square, square, 0, 0, SIZE, SIZE);
    const pixels = largeContext.getImageData(0, 0, SIZE, SIZE).data;
    for (let p = 0, i = 0; p < plane; p++, i += 4) {
      input[p] = pixels[i] / 255;
      input[plane + p] = pixels[i + 1] / 255;
      input[2 * plane + p] = pixels[i + 2] / 255;
    }
    const track = { left: (at.x - at.w / 2) * width, top: (at.y - at.h / 2) * height, right: (at.x + at.w / 2) * width, bottom: (at.y + at.h / 2) * height };
    const box = await personBox(detector, large, track, corner, SIZE / square);
    const out = await engine.session.run({
      image: new engine.ort.Tensor('float32', input, [1, 3, SIZE, SIZE]),
      box: new engine.ort.Tensor('float32', box, [1, 4]),
    });
    const mask = Uint8Array.from(out.mask.data, (value) => (value > 0 ? 255 : 0));
    cleanOutline(mask, smallPixels(video, corner), smallPixels(wall, corner));
    const scale = SIDE / square;
    onOutline(step, { x: Math.round(corner.x * scale), y: Math.round(corner.y * scale), bits: packBits(mask) });
  }
  video.removeAttribute('src');
  video.load();
  return true;
}
