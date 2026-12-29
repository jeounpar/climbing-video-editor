'use strict';
const { spawn } = require('node:child_process');
const fsp = require('node:fs/promises');

// Inside a packaged app the binaries live in app.asar.unpacked.
const unpacked = (p) => p.replace('app.asar', 'app.asar.unpacked');
const FFMPEG = unpacked(require('ffmpeg-static'));
const FFPROBE = unpacked(require('ffprobe-static').path);

function run(bin, args, { onStderr, onStdout, onChild } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { windowsHide: true });
    if (onChild) onChild(child);
    let tail = '';
    const out = [];
    child.stdout.on('data', (d) => (onStdout ? onStdout(d) : out.push(d)));
    child.stderr.on('data', (d) => {
      const s = d.toString();
      tail = (tail + s).slice(-4000);
      if (onStderr) onStderr(s);
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) return resolve(Buffer.concat(out));
      const err = new Error(child.canceledByUser ? 'canceled' : `ffmpeg exited with ${code}: ${tail}`);
      err.canceled = !!child.canceledByUser;
      reject(err);
    });
  });
}

const timeOf = (s) => {
  const m = /time=(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(s);
  return m ? +m[1] * 3600 + +m[2] * 60 + +m[3] : null;
};

async function probe(file) {
  const buf = await run(FFPROBE, ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file]);
  const info = JSON.parse(buf.toString());
  const v = (info.streams || []).find((s) => s.codec_type === 'video' && !(s.disposition && s.disposition.attached_pic));
  const a = (info.streams || []).find((s) => s.codec_type === 'audio');
  const duration = parseFloat((info.format && info.format.duration) || (v && v.duration) || 0);
  if (!v) return { duration, hasVideo: false, hasAudio: !!a };
  let rotation = 0;
  for (const sd of v.side_data_list || []) if (sd.rotation !== undefined) rotation = Number(sd.rotation);
  if (v.tags && v.tags.rotate) rotation = Number(v.tags.rotate);
  const swap = Math.abs(rotation) % 180 === 90;
  const [n, d] = String(v.avg_frame_rate || v.r_frame_rate || '30/1').split('/').map(Number);
  return {
    duration,
    hasVideo: true,
    hasAudio: !!a,
    width: swap ? v.height : v.width, // as displayed, after rotation
    height: swap ? v.width : v.height,
    fps: d ? n / d : 30,
    codec: v.codec_name,
    hdr: /arib-std-b67|smpte2084/.test(v.color_transfer || ''),
  };
}

function makeProxy(src, dest, meta, onProgress) {
  const args = [
    '-nostdin', '-y', '-i', src,
    '-vf', "fps=30,scale='if(gt(iw,ih),-2,540)':'if(gt(iw,ih),540,-2)',format=yuv420p",
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '26', '-g', '10', '-bf', '0',
    '-c:a', 'aac', '-b:a', '96k', '-ac', '2', '-movflags', '+faststart', dest,
  ];
  return run(FFMPEG, args, {
    onStderr: (s) => {
      const t = timeOf(s);
      if (t !== null && meta.duration) onProgress(Math.min(1, t / meta.duration));
    },
  });
}

// Mono float PCM for beat detection, capped at maxSeconds.
async function decodePcm(file, sampleRate, maxSeconds) {
  const buf = await run(FFMPEG, ['-nostdin', '-v', 'error', '-t', String(maxSeconds), '-i', file, '-vn', '-ac', '1', '-ar', String(sampleRate), '-f', 'f32le', '-']);
  return new Float32Array(buf.buffer, buf.byteOffset, Math.floor(buf.byteLength / 4)).slice();
}

const videoOut = (fps) => ['-c:v', 'libx264', '-preset', 'medium', '-crf', '18', '-pix_fmt', 'yuv420p', '-r', String(fps), '-profile:v', 'high', '-level', '4.2'];
const AUDIO_OUT = ['-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2'];

function musicChain(music, inputIndex, duration, label) {
  const fade = Math.min(1.2, duration / 4);
  return `[${inputIndex}:a]atrim=start=${music.offset.toFixed(3)},asetpts=PTS-STARTPTS,atrim=duration=${duration.toFixed(3)},` +
    `volume=${music.volume.toFixed(3)},afade=t=out:st=${(duration - fade).toFixed(3)}:d=${fade.toFixed(3)},aresample=48000[${label}]`;
}

// clip: { src, hasAudio, start, duration, window{w,h}, scale{w,h}, fine{w,h}, windowX, windowY, cropX, cropY (per-frame expressions),
//         outW, outH, graphFile, labelFile, originalVolume, music?: { file, offset, volume }, outFile }
async function renderClip(clip, onProgress, onChild) {
  const { window, scale, fine, outW, outH, duration } = clip;
  const fps = clip.fps === 60 ? 60 : 30;
  const args = ['-nostdin', '-y', '-ss', clip.start.toFixed(3), '-t', (duration + 0.5).toFixed(3), '-i', clip.src];
  let next = 1;
  let labelIdx = -1;
  let musicIdx = -1;
  if (clip.labelFile) {
    args.push('-loop', '1', '-framerate', String(fps), '-t', '2.4', '-i', clip.labelFile);
    labelIdx = next++;
  }
  if (clip.music) {
    args.push('-i', clip.music.file);
    musicIdx = next++;
  }
  const graph = [];
  let v =
    `[0:v]fps=${fps},setpts=PTS-STARTPTS,crop=${window.w}:${window.h}:'${clip.windowX}':'${clip.windowY}',` +
    // 4:4:4 here: on 4:2:0 a crop can only start on even pixels, which shows as 2-pixel hops in a slow pan.
    `scale=${scale.w}:${scale.h}:flags=bicubic,format=yuv444p,crop=${fine.w}:${fine.h}:'${clip.cropX}':'${clip.cropY}',` +
    `scale=${outW}:${outH}:flags=bicubic,setsar=1`;
  if (labelIdx >= 0) {
    graph.push(v + '[base]');
    graph.push(`[${labelIdx}:v]format=rgba,fade=t=in:st=0:d=0.25:alpha=1,fade=t=out:st=1.9:d=0.4:alpha=1[label]`);
    v = '[base][label]overlay=0:0:eof_action=pass';
  }
  graph.push(v + ',format=yuv420p[v]');

  const d = duration.toFixed(3);
  const orig = clip.hasAudio && clip.originalVolume > 0.001
    ? `[0:a]asetpts=PTS-STARTPTS,volume=${clip.originalVolume.toFixed(3)},aresample=48000,apad[orig]`
    : `anullsrc=r=48000:cl=stereo[orig]`;
  graph.push(orig);
  if (musicIdx >= 0) {
    graph.push(musicChain(clip.music, musicIdx, duration, 'music'));
    graph.push(`[orig][music]amix=inputs=2:duration=first:normalize=0,atrim=duration=${d}[a]`);
  } else {
    graph.push(`[orig]atrim=duration=${d}[a]`);
  }
  // From a file: the per-frame crop positions make the graph longer than a Windows command line allows.
  await fsp.writeFile(clip.graphFile, graph.join(';'));
  args.push('-filter_complex_script', clip.graphFile, '-map', '[v]', '-map', '[a]', '-t', d, ...videoOut(fps), ...AUDIO_OUT, '-movflags', '+faststart', clip.outFile);
  return run(FFMPEG, args, {
    onChild,
    onStderr: (s) => {
      const t = timeOf(s);
      if (t !== null) onProgress(Math.min(duration, t));
    },
  });
}

async function concat({ parts, music, total, outFile, listFile }, onChild) {
  await fsp.writeFile(listFile, parts.map((p) => `file '${p.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`).join('\n'));
  const args = ['-nostdin', '-y', '-f', 'concat', '-safe', '0', '-i', listFile];
  if (music) {
    args.push('-i', music.file, '-filter_complex',
      `${musicChain(music, 1, total, 'music')};[0:a][music]amix=inputs=2:duration=first:normalize=0[a]`,
      '-map', '0:v', '-map', '[a]', '-c:v', 'copy', ...AUDIO_OUT);
  } else {
    args.push('-c', 'copy');
  }
  args.push('-movflags', '+faststart', outFile);
  try {
    await run(FFMPEG, args, { onChild });
  } finally {
    fsp.unlink(listFile).catch(() => {});
  }
}

module.exports = { probe, makeProxy, decodePcm, renderClip, concat, FFMPEG };
