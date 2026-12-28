// Downloads the person-detection model (Apache-2.0, from Google's MediaPipe model zoo) into models/.
import { mkdir, writeFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const models = [
  {
    file: 'efficientdet_lite0.tflite',
    url: 'https://storage.googleapis.com/mediapipe-models/object_detector/efficientdet_lite0/float16/1/efficientdet_lite0.tflite',
  },
];

await mkdir(path.join(root, 'models'), { recursive: true });
for (const m of models) {
  const dest = path.join(root, 'models', m.file);
  try {
    if ((await stat(dest)).size > 100000) continue;
  } catch {}
  try {
    const res = await fetch(m.url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    await writeFile(dest, Buffer.from(await res.arrayBuffer()));
    console.log(`downloaded ${m.file}`);
  } catch (e) {
    console.warn(`could not download ${m.file}: ${e.message}. Run "node scripts/fetch-models.mjs" again later.`);
  }
}
