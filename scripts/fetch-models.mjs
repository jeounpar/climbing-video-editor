// Downloads the person-detection model into models/.
// YOLO26s (Ultralytics, AGPL-3.0), ONNX export published by onnx-community on Hugging Face.
import { mkdir, writeFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const models = [
  {
    file: 'yolo26s.onnx',
    url: 'https://huggingface.co/onnx-community/yolo26s-ONNX/resolve/main/onnx/model.onnx',
    minBytes: 30_000_000,
  },
];

await mkdir(path.join(root, 'models'), { recursive: true });
for (const m of models) {
  const dest = path.join(root, 'models', m.file);
  try {
    if ((await stat(dest)).size > m.minBytes) continue;
  } catch {}
  try {
    const res = await fetch(m.url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = Buffer.from(await res.arrayBuffer());
    if (data.length < m.minBytes) throw new Error('file is smaller than expected');
    await writeFile(dest, data);
    console.log(`downloaded ${m.file}`);
  } catch (e) {
    console.warn(`could not download ${m.file}: ${e.message}. Run "node scripts/fetch-models.mjs" again later.`);
  }
}
