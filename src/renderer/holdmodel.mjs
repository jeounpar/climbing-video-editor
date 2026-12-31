// Finds holds and volumes on a still picture of the wall with a YOLO26-seg model, through ONNX Runtime Web.
// The model file is optional: without it the colour-keep filter falls back to going by colour alone.
import { createSession } from './analyze.mjs';
import { decodeHolds, rasterizeHolds } from '../shared/holds.mjs';

const MODEL = new URL('../../models/holds.onnx', import.meta.url).href;
const SIZE = 960; // model input, square; the picture is fitted inside and the rest left grey

let enginePromise = null;

async function createEngine() {
  const found = await fetch(MODEL, { method: 'HEAD' }).then((response) => response.ok, () => false);
  if (!found) return null;
  let backend = navigator.gpu ? 'webgpu' : 'wasm';
  let engine;
  try {
    engine = await createSession(backend, MODEL);
  } catch (err) {
    if (backend === 'wasm') throw err;
    backend = 'wasm';
    engine = await createSession(backend, MODEL);
  }
  return { ...engine, backend };
}

/**
 * @param plate   { data, width, height }
 * @param picture the same scene as a sharper picture to look at, when there is one; the holds still come back at the plate's size
 * @returns holds as rasterizeHolds gives them, or null when there is no model
 */
export async function findHolds(plate, picture = null) {
  if (!enginePromise) enginePromise = createEngine().catch(() => null);
  let engine = await enginePromise;
  if (!engine) return null;
  const { width, height } = plate;
  const scale = SIZE / Math.max(width, height);
  const source = document.createElement('canvas');
  source.width = width;
  source.height = height;
  source.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(plate.data), width, height), 0, 0);
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = SIZE;
  const context = canvas.getContext('2d', { willReadFrequently: true });
  context.fillStyle = 'rgb(114,114,114)';
  context.fillRect(0, 0, SIZE, SIZE);
  context.imageSmoothingQuality = 'high';
  context.drawImage(picture || source, 0, 0, Math.round(width * scale), Math.round(height * scale));
  const pixels = context.getImageData(0, 0, SIZE, SIZE).data;
  const plane = SIZE * SIZE;
  const input = new Float32Array(3 * plane);
  for (let p = 0, i = 0; p < plane; p++, i += 4) {
    input[p] = pixels[i] / 255;
    input[plane + p] = pixels[i + 1] / 255;
    input[2 * plane + p] = pixels[i + 2] / 255;
  }
  const run = () => engine.session.run({ [engine.session.inputNames[0]]: new engine.ort.Tensor('float32', input, [1, 3, SIZE, SIZE]) });
  let out;
  try {
    out = await run();
  } catch (err) {
    if (engine.backend === 'wasm') throw err;
    enginePromise = createSession('wasm', MODEL).then((made) => ({ ...made, backend: 'wasm' }));
    engine = await enginePromise;
    out = await run();
  }
  const [rows, protos] = engine.session.outputNames.map((name) => out[name]);
  const holds = decodeHolds(rows.data, rows.dims[2], protos.dims[1]);
  return rasterizeHolds(holds, { data: protos.data, width: protos.dims[3], height: protos.dims[2] }, scale, width, height, SIZE);
}
