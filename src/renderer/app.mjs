import { analyzeVideo } from './analyze.mjs';
import { pickTarget } from '../shared/tracker.mjs';
import { FORMATS, clamp, buildCameraPath, toRenderPlan, frameExpression } from '../shared/camera.mjs';
import { MATTE, prepareKeep, createMatte, climberWindowAt } from '../shared/colorkeep.mjs';
import { findHolds } from './holdmodel.mjs';
import { outlineClimber, outlineSquare } from './climbermodel.mjs';
import { SIDE, RATE, FEATHER, outlineAt } from '../shared/outline.mjs';
import { detectBeats, snapToBeat, beatLength } from '../shared/beats.mjs';

const api = window.api;
const $ = (id) => document.getElementById(id);
const fmtTime = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

const PRESETS = {
  calm: { smooth: 85, shake: 0, zoom: 40 },
  natural: { smooth: 60, shake: 12, zoom: 50 },
  lively: { smooth: 30, shake: 40, zoom: 62 },
};

const state = {
  clips: [],
  activeId: null,
  view: 'result',
  format: 'reels',
  fps: 'auto', // 'auto' | 30 | 60
  smooth: 60,
  shake: 12,
  zoom: 50,
  follow: true,
  gray: false,
  safe: true,
  labels: true,
  originalVolume: 100,
  music: null, // { file, name, duration, grid }
  musicOffset: 0,
  musicVolume: 80,
  beatSync: true,
  outDir: '',
  job: null,
};

const video = document.createElement('video');
video.playsInline = true;
video.preload = 'auto';
const audio = new Audio();
const canvas = $('canvas');
const ctx = canvas.getContext('2d');

const activeClip = () => state.clips.find((c) => c.id === state.activeId) || null;
const readyClips = () => state.clips.filter((c) => c.status === 'ready');
const checkedClips = () => readyClips().filter((c) => c.checked);

// ---------------------------------------------------------------- toasts
function toast(text, { error = false, file = null } = {}) {
  const el = document.createElement('div');
  el.className = 'toast' + (error ? ' err' : '');
  const p = document.createElement('p');
  p.textContent = text;
  el.append(p);
  if (file) {
    const b = document.createElement('button');
    b.className = 'btn primary';
    b.textContent = '폴더 열기';
    b.onclick = () => api.showInFolder(file);
    el.append(b);
  }
  $('toasts').append(el);
  setTimeout(() => el.remove(), error ? 12000 : 9000);
}

// ---------------------------------------------------------------- library
let nextId = 1;
const queue = [];
let working = false;

async function addFiles(files) {
  for (const file of files) {
    if (!(await api.isVideo(file))) continue;
    if (state.clips.some((c) => c.file === file)) continue;
    const clip = {
      id: nextId++,
      file,
      name: file.split(/[\\/]/).pop(),
      status: 'waiting',
      progress: 0,
      checked: true,
      meta: null,
      proxyUrl: null,
      tracks: [],
      targetId: null,
      trim: { start: 0, end: 0 },
      thumb: null,
      pathCache: null,
    };
    state.clips.push(clip);
    queue.push(clip);
    if (!state.activeId) state.activeId = clip.id;
  }
  renderLibrary();
  pump();
}

async function pump() {
  if (working) return;
  working = true;
  while (queue.length) {
    const clip = queue.shift();
    if (!state.clips.includes(clip)) continue;
    try {
      clip.status = 'preparing';
      renderLibrary();
      const prep = await api.prepareVideo({ id: clip.id, file: clip.file });
      if (!prep.meta.hasVideo) throw new Error('영상이 들어 있지 않은 파일입니다');
      clip.meta = prep.meta;
      clip.proxyUrl = api.mediaUrl(prep.proxy);
      clip.status = 'analyzing';
      clip.progress = 0;
      renderLibrary();
      if (clip.id === state.activeId) loadActive();
      clip.abort = new AbortController();
      const result = await analyzeVideo(clip.proxyUrl, {
        signal: clip.abort.signal,
        onProgress: (p) => {
          clip.progress = p;
          updateClipRow(clip);
        },
      });
      clip.tracks = result.tracks;
      clip.thumb = result.thumb;
      clip.plate = result.plate;
      clip.duration = Math.min(result.duration, clip.meta.duration || result.duration);
      const target = pickTarget(clip.tracks, clip.duration);
      clip.targetId = target ? target.id : null;
      clip.trim = { start: 0, end: clip.duration };
      // holds and volumes on the wall, for the colour-keep filter; without the model it goes by colour alone
      clip.holds = clip.plate ? await findHolds(clip.plate, await sharpPlate(clip)).catch(() => null) : null;
      refreshKeep(clip);
      clip.status = 'ready';
    } catch (err) {
      if (err.name === 'AbortError') continue;
      clip.status = 'error';
      clip.error = String(err.message || err).split('\n')[0].slice(0, 120);
    }
    renderLibrary();
    if (clip.id === state.activeId) loadActive();
  }
  working = false;
}

// The empty wall at twice the preview's size, straight from the source: the hold model misses holds on the soft preview copy.
async function sharpPlate(clip) {
  try {
    const file = await api.sharpPlate({ file: clip.file, duration: clip.duration, width: clip.plate.width * 2, height: clip.plate.height * 2 });
    const picture = new Image();
    picture.src = api.mediaUrl(file);
    await picture.decode();
    return picture;
  } catch (err) {
    console.warn('no sharp plate, finding holds on the preview copy', err);
    return null;
  }
}

const targetSamples = (clip) => {
  const tr = clip.tracks.find((t) => t.id === clip.targetId);
  return tr ? tr.samples : [];
};

// What the colour-keep filter needs for a clip; redone when another person is picked.
function refreshKeep(clip) {
  if (!clip.plate) return;
  const kept = prepareKeep(clip.plate, targetSamples(clip), clip.holds, clip.chosen || null);
  clip.auto = kept.auto;
  clip.outline = null;
  clip.owner = kept.owner;
  clip.routeHue = kept.routeHue;
  clip.route = kept.route || null;
  clip.keep = kept.mask;
  clip.windowSize = kept.windowSize;
  shown.clipId = null;
}

const grayOn = (clip) => state.gray && !!clip.keep;

// ---------------------------------------------------------------- climber outlines
let outlining = Promise.resolve();

// Steps of the clip's cut that have no outline yet.
function missingOutlines(clip, outlines) {
  const steps = [];
  for (let step = Math.floor(clip.trim.start * RATE); step <= Math.ceil(clip.trim.end * RATE); step++) {
    if (!outlines.has(step)) steps.push(step);
  }
  return steps;
}

async function cutOutlines(clip) {
  if (!state.clips.includes(clip) || !clip.plate || clip.outlineOff || !targetSamples(clip).length || !clip.windowSize.w) return;
  clip.outlines = clip.outlines || new Map();
  // kept apart from clip.outlines: picking another person throws those away while this still runs
  const outlines = clip.outlines;
  const steps = missingOutlines(clip, outlines);
  if (!steps.length) return;
  clip.outlineSquare = clip.outlineSquare || outlineSquare(clip.windowSize, clip.plate.width, clip.plate.height);
  clip.outlineAbort = new AbortController();
  let done = 0;
  const onOutline = (step, outline) => {
    outlines.set(step, outline);
    clip.outlineProgress = ++done / steps.length;
    shown.clipId = null;
    if (state.job && state.job.outlining) $('jobProgress').style.width = `${Math.round(clip.outlineProgress * 100)}%`;
    if (clip.id === state.activeId) updateStageInfo();
  };
  try {
    const made = await outlineClimber({ url: clip.proxyUrl, plate: clip.plate, samples: targetSamples(clip), square: clip.outlineSquare, steps, onOutline, signal: clip.outlineAbort.signal });
    if (!made) clip.outlineOff = true;
  } finally {
    clip.outlineProgress = null;
    if (clip.id === state.activeId) updateStageInfo();
  }
}

// Cuts the climber out for the clip's cut, one clip at a time. Settles when the outlines are all there or cannot be made.
function ensureOutlines(clip) {
  outlining = outlining
    .then(() => cutOutlines(clip))
    .catch((err) => {
      if (err.name === 'AbortError') return;
      console.warn('climber outlines failed', err);
      clip.outlineOff = true;
      toast(`${clip.name}: 등반자 윤곽을 따지 못해 벽과 비교하는 방식으로 색을 남깁니다.`, { error: true });
    });
  return outlining;
}

function wantOutlines() {
  const clip = activeClip();
  if (state.gray && clip && clip.status === 'ready') ensureOutlines(clip);
}

function dropOutlines(clip) {
  if (clip.outlineAbort) clip.outlineAbort.abort();
  clip.outlines = null;
  clip.outlineSquare = null;
}

const outlinesOn = (clip) => !!clip.outlines && !clip.outlineOff;

function statusText(clip) {
  switch (clip.status) {
    case 'waiting': return ['대기 중', ''];
    case 'preparing': return ['불러오는 중', ''];
    case 'analyzing': return ['등반자 찾는 중', ''];
    case 'ready': return clip.exported ? ['내보냄', 'ok'] : clip.targetId ? [`준비됨 · ${fmtTime(clip.trim.end - clip.trim.start)}`, ''] : ['사람을 찾지 못함 · 가운데 고정', 'err'];
    default: return [clip.error || '오류', 'err'];
  }
}

function updateClipRow(clip) {
  const row = document.querySelector(`.clip[data-id="${clip.id}"]`);
  if (!row) return;
  const [text, cls] = statusText(clip);
  const st = row.querySelector('.state');
  st.textContent = text;
  st.className = 'state ' + cls;
  const mini = row.querySelector('.mini');
  const busy = clip.status === 'preparing' || clip.status === 'analyzing';
  mini.classList.toggle('hidden', !busy);
  mini.firstChild.style.width = `${Math.round(clip.progress * 100)}%`;
  if (clip.thumb) row.querySelector('.thumb').style.backgroundImage = `url(${clip.thumb})`;
}

function renderLibrary() {
  const list = $('clipList');
  list.textContent = '';
  for (const clip of state.clips) {
    const row = document.createElement('div');
    row.className = 'clip' + (clip.id === state.activeId ? ' active' : '');
    row.dataset.id = clip.id;
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = clip.checked;
    cb.title = '내보낼 영상으로 선택';
    cb.onclick = (e) => e.stopPropagation();
    cb.onchange = () => {
      clip.checked = cb.checked;
      updateButtons();
    };
    const thumb = document.createElement('div');
    thumb.className = 'thumb';
    const body = document.createElement('div');
    const name = document.createElement('div');
    name.className = 'name';
    name.textContent = clip.name;
    name.title = clip.name;
    const st = document.createElement('div');
    st.className = 'state';
    const mini = document.createElement('div');
    mini.className = 'mini';
    mini.append(document.createElement('i'));
    body.append(name, st, mini);
    const rm = document.createElement('button');
    rm.className = 'remove';
    rm.textContent = '×';
    rm.title = '목록에서 빼기';
    rm.onclick = (e) => {
      e.stopPropagation();
      removeClip(clip);
    };
    row.append(cb, thumb, body, rm);
    row.onclick = () => {
      state.activeId = clip.id;
      renderLibrary();
      loadActive();
    };
    list.append(row);
    updateClipRow(clip);
  }
  $('libraryEmpty').classList.toggle('hidden', state.clips.length > 0);
  $('dropHint').classList.toggle('hidden', state.clips.length > 0);
  document.querySelector('.stage').classList.toggle('empty', state.clips.length === 0);
  updateButtons();
}

function removeClip(clip) {
  if (clip.abort) clip.abort.abort();
  dropOutlines(clip);
  state.clips = state.clips.filter((c) => c !== clip);
  if (state.activeId === clip.id) state.activeId = state.clips[0] ? state.clips[0].id : null;
  renderLibrary();
  loadActive();
}

function updateButtons() {
  const clip = activeClip();
  const idle = !state.job;
  const n = checkedClips().length;
  $('exportOne').disabled = !(idle && clip && clip.status === 'ready');
  $('exportBatch').disabled = !(idle && n >= 1);
  $('exportBatch').textContent = n > 1 ? `선택한 ${n}개 각각 내보내기` : '선택한 영상 각각 내보내기';
  $('exportCompile').disabled = !(idle && n >= 2);
  $('exportCompile').textContent = n >= 2 ? `선택한 ${n}개 모아서 한 편으로` : '선택한 영상 모아서 한 편으로';
  $('selectedCount').textContent = state.clips.length ? `${state.clips.filter((c) => c.checked).length} / ${state.clips.length}` : '';
  $('checkAll').checked = state.clips.length > 0 && state.clips.every((c) => c.checked);
}

// ---------------------------------------------------------------- camera path
// Frames per second of the exported video. "자동" keeps 60 for sources shot at 50 fps or more.
const sourceFps = (clip) => (clip.meta && clip.meta.fps >= 50 ? 60 : 30);
function exportFps(clips) {
  if (state.fps !== 'auto') return state.fps;
  return clips.some((c) => c && sourceFps(c) === 60) ? 60 : 30;
}

function cameraPath(clip, fps = exportFps([clip])) {
  const f = FORMATS[state.format];
  const key = [fps, state.format, state.follow, state.smooth, state.shake, state.zoom, clip.targetId, clip.duration, clip.trim.start, clip.trim.end].join('|');
  if (clip.pathCache && clip.pathCache.key === key) return clip.pathCache.path;
  const path = buildCameraPath(targetSamples(clip), {
    duration: clip.duration,
    fps,
    srcW: clip.meta.width,
    srcH: clip.meta.height,
    outW: f.w,
    outH: f.h,
    smooth: state.smooth / 100,
    shake: state.shake / 100,
    zoom: state.zoom / 100,
    follow: state.follow,
    range: clip.trim,
  });
  clip.pathCache = { key, path };
  return path;
}

// ---------------------------------------------------------------- preview
function loadActive() {
  const clip = activeClip();
  video.pause();
  audio.pause();
  if (!clip || !clip.proxyUrl) {
    video.removeAttribute('src');
    video.load();
  } else if (video.dataset.id !== String(clip.id)) {
    video.dataset.id = String(clip.id);
    video.src = clip.proxyUrl;
    video.currentTime = clip.status === 'ready' ? clip.trim.start : 0;
  } else if (clip.status === 'ready') {
    video.currentTime = clip.trim.start;
  }
  if (!clip) delete video.dataset.id;
  const busy = clip && clip.status !== 'ready' && clip.status !== 'error';
  $('busy').classList.toggle('hidden', !busy);
  updateStageInfo();
  updateButtons();
  wantOutlines();
}

function updateStageInfo() {
  const clip = activeClip();
  const f = FORMATS[state.format];
  const fpsNote = state.fps === 'auto' ? (clip && clip.meta ? `${exportFps([clip])}fps` : '원본에 맞춘 30 또는 60fps') : `${state.fps}fps`;
  $('formatHint').textContent = `${f.w}×${f.h}, H.264 MP4, ${fpsNote}로 저장됩니다.` + (f.safe ? ' 릴스 화면의 버튼과 글에 가려지는 부분을 안전 영역으로 표시합니다.' : '');
  $('safeToggleWrap').classList.toggle('hidden', !f.safe || state.view !== 'result');
  const canPickHold = !!(state.gray && clip && clip.status === 'ready' && clip.holds);
  $('sourceTip').classList.toggle('hidden', !(clip && clip.status === 'ready' && (state.view === 'source' || canPickHold)));
  $('sourceTip').textContent = !canPickHold
    ? '따라갈 사람을 클릭하세요'
    : state.view === 'source' ? '사람 클릭: 따라갈 대상 · 홀드 클릭: 색 넣기/빼기' : '홀드를 클릭해 색을 남길 홀드를 넣거나 뺍니다';
  $('holdResetBtn').classList.toggle('hidden', !(canPickHold && clip.chosen));
  canvas.classList.toggle('pick', state.view === 'source' || !!(state.gray && clip && clip.holds));
  if (!clip || !clip.meta) {
    $('stageInfo').textContent = '';
    return;
  }
  const parts = [`${clip.meta.width}×${clip.meta.height}`, fmtTime(clip.meta.duration)];
  const ready = clip.status === 'ready';
  if (ready && clip.targetId && state.follow) parts.push(cameraPath(clip).style === 'dynamic' ? '다이나믹 문제 · 넓게, 빠르게 따라감' : '스태틱 문제 · 가깝게, 차분하게 따라감');
  if (ready && !state.follow) parts.push('화면 고정');
  if (ready && state.gray && !clip.plate) parts.push('카메라가 움직인 영상이라 흑백 필터를 쓸 수 없습니다');
  if (ready && state.gray && clip.chosen) parts.unshift(`직접 고른 홀드 ${clip.chosen.size}개`);
  if (ready && state.gray && clip.plate && !clip.routeHue && !clip.chosen) {
    const plain = clip.route && { white: '흰색', black: '검은색' }[clip.route.kind];
    parts.push(plain ? `${plain} 홀드 루트라 등반자만 색을 남깁니다` : '홀드 색을 찾지 못해 등반자만 색을 남깁니다');
  }
  if (ready && state.gray && clip.outlineProgress != null) parts.unshift(`등반자 윤곽 따는 중 ${Math.round(clip.outlineProgress * 100)}%`);
  if (clip.meta.hdr) parts.push('HDR 영상은 색이 다소 옅게 나올 수 있습니다');
  $('stageInfo').textContent = parts.join(' · ');
}

function fitCanvas(aspect) {
  const vp = $('viewport').getBoundingClientRect();
  const maxW = vp.width - 36;
  const maxH = vp.height - 14;
  let h = maxH;
  let w = h * aspect;
  if (w > maxW) {
    w = maxW;
    h = w / aspect;
  }
  const dpr = window.devicePixelRatio || 1;
  const cw = Math.max(2, Math.round(w * dpr));
  const ch = Math.max(2, Math.round(h * dpr));
  if (canvas.width !== cw || canvas.height !== ch) {
    canvas.width = cw;
    canvas.height = ch;
    canvas.style.width = `${Math.round(w)}px`;
    canvas.style.height = `${Math.round(h)}px`;
  }
}

function drawSafeZone(safe) {
  const { width: w, height: h } = canvas;
  const top = safe.top * h;
  const bottom = safe.bottom * h;
  const side = safe.left * w;
  ctx.fillStyle = 'rgba(0,0,0,0.38)';
  ctx.fillRect(0, 0, w, top);
  ctx.fillRect(0, h - bottom, w, bottom);
  ctx.fillRect(0, top, side, h - top - bottom);
  ctx.fillRect(w - side, top, side, h - top - bottom);
  ctx.strokeStyle = 'rgba(255,255,255,0.7)';
  ctx.setLineDash([6 * devicePixelRatio, 5 * devicePixelRatio]);
  ctx.lineWidth = devicePixelRatio;
  ctx.strokeRect(side, top, w - 2 * side, h - top - bottom);
  ctx.setLineDash([]);
  ctx.fillStyle = 'rgba(255,255,255,0.75)';
  ctx.font = `${11 * devicePixelRatio}px sans-serif`;
  ctx.textAlign = 'center';
  ctx.fillText('계정 이름 · 설명 · 버튼에 가려지는 부분', w / 2, h - bottom / 2);
}

// Colour-keep preview: the mask for the frame on screen, redone only when the frame changes.
const smallCanvas = document.createElement('canvas');
const smallContext = smallCanvas.getContext('2d', { willReadFrequently: true });
const maskCanvas = document.createElement('canvas');
const maskContext = maskCanvas.getContext('2d');
const layerCanvas = document.createElement('canvas');
const layerContext = layerCanvas.getContext('2d');
const shown = { clipId: null, time: -1, image: null };

function updateMask(clip) {
  const { width, height } = clip.plate;
  if (shown.clipId === clip.id && shown.time === video.currentTime) return;
  if (maskCanvas.width !== width || maskCanvas.height !== height || !shown.image) {
    smallCanvas.width = maskCanvas.width = width;
    smallCanvas.height = maskCanvas.height = height;
    shown.image = maskContext.createImageData(width, height);
  }
  const samples = targetSamples(clip);
  const outline = outlinesOn(clip) ? outlineAt(clip.outlines, video.currentTime) : null;
  let person = null;
  if (!outline && samples.length && clip.windowSize.w) {
    smallContext.drawImage(video, 0, 0, width, height);
    const corner = climberWindowAt(samples, video.currentTime, clip.windowSize, width, height);
    clip.matte = clip.matte || createMatte(clip.plate);
    person = clip.matte(smallContext.getImageData(0, 0, width, height).data, { ...corner, ...clip.windowSize });
  }
  const alpha = shown.image.data;
  for (let at = 0; at < clip.keep.length; at++) alpha[at * 4 + 3] = clip.keep[at] || (person && person[at]) ? 255 : 0;
  maskContext.putImageData(shown.image, 0, 0);
  if (outline) drawOutline(clip, outline);
  shown.clipId = clip.id;
  shown.time = video.currentTime;
}

const outlineCanvas = document.createElement('canvas');
outlineCanvas.width = outlineCanvas.height = SIDE;
const outlineContext = outlineCanvas.getContext('2d');
const outlineImage = outlineContext.createImageData(SIDE, SIDE);

// Adds the climber's outline to the mask of what stays in colour.
function drawOutline(clip, outline) {
  for (let at = 0; at < outline.mask.length; at++) outlineImage.data[at * 4 + 3] = outline.mask[at];
  outlineContext.putImageData(outlineImage, 0, 0);
  const size = clip.outlineSquare / SIDE;
  maskContext.drawImage(outlineCanvas, outline.x * size, outline.y * size, SIDE * size, SIDE * size);
}

function drawPicture(clip, sx, sy, sw, sh) {
  const { width, height } = canvas;
  if (!grayOn(clip)) {
    ctx.drawImage(video, sx, sy, sw, sh, 0, 0, width, height);
    return;
  }
  updateMask(clip);
  ctx.filter = 'grayscale(1)';
  ctx.drawImage(video, sx, sy, sw, sh, 0, 0, width, height);
  ctx.filter = 'none';
  if (layerCanvas.width !== width || layerCanvas.height !== height) {
    layerCanvas.width = width;
    layerCanvas.height = height;
  }
  layerContext.globalCompositeOperation = 'copy';
  layerContext.drawImage(video, sx, sy, sw, sh, 0, 0, width, height);
  layerContext.globalCompositeOperation = 'destination-in';
  layerContext.filter = `blur(${((MATTE.feather * width) / sw).toFixed(1)}px)`;
  layerContext.drawImage(maskCanvas, sx, sy, sw, sh, 0, 0, width, height);
  layerContext.filter = 'none';
  ctx.drawImage(layerCanvas, 0, 0);
}

// The holds whose colour is kept now: the user's own choice, or the ones the app picked.
const keptHolds = (clip) => clip.chosen || clip.auto || new Set();

// White lines with a dark edge around the kept holds, at the plate's size.
function holdOutlines(clip) {
  if (clip.outline) return clip.outline;
  const { width, height } = clip.plate;
  const REACH = 6;
  const on = new Uint8Array(clip.holds.length + 1);
  for (const hold of keptHolds(clip)) on[clip.holds.indexOf(hold) + 1] = 1;
  // steps from each pixel to the nearest kept hold, up to REACH
  const far = new Uint8Array(width * height).fill(255);
  let edge = [];
  for (let at = 0; at < far.length; at++) if (clip.owner[at] && on[clip.owner[at]]) far[at] = 0;
  for (let at = 0; at < far.length; at++) if (far[at] === 0) edge.push(at);
  for (let step = 1; step <= REACH; step++) {
    const next = [];
    for (const at of edge) {
      const x = at % width;
      for (const to of [x > 0 ? at - 1 : -1, x < width - 1 ? at + 1 : -1, at - width, at + width]) {
        if (to < 0 || to >= far.length || far[to] !== 255) continue;
        far[to] = step;
        next.push(to);
      }
    }
    edge = next;
  }
  const picture = document.createElement('canvas');
  picture.width = width;
  picture.height = height;
  const image = new ImageData(width, height);
  for (let i = 0; i < far.length; i++) {
    const d = far[i];
    if (d < 1 || d > REACH) continue;
    const white = d >= 2 && d <= 4;
    image.data[i * 4] = image.data[i * 4 + 1] = image.data[i * 4 + 2] = white ? 255 : 0;
    image.data[i * 4 + 3] = white ? 255 : d === 6 ? 90 : 190;
  }
  picture.getContext('2d').putImageData(image, 0, 0);
  clip.outline = picture;
  return picture;
}

// Shown while choosing: when paused, in the source view, and for a moment after a click.
let outlineUntil = 0;

function drawHoldOutlines(clip, crop) {
  if (!grayOn(clip) || !clip.owner) return;
  if (!(video.paused || state.view === 'source' || performance.now() < outlineUntil)) return;
  const picture = holdOutlines(clip);
  const { width, height } = clip.plate;
  ctx.drawImage(picture, crop.x * width, crop.y * height, crop.w * width, crop.h * height, 0, 0, canvas.width, canvas.height);
}

// The part of the source picture now on the canvas, as shares of the source.
let lastCrop = { x: 0, y: 0, w: 1, h: 1 };

function draw() {
  requestAnimationFrame(draw);
  const clip = activeClip();
  if (!clip || !clip.meta || video.readyState < 2) return;
  const f = FORMATS[state.format];
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  const ready = clip.status === 'ready';

  if (ready && !video.paused) {
    if (video.currentTime >= clip.trim.end - 0.02 || video.currentTime < clip.trim.start - 0.3) {
      video.currentTime = clip.trim.start;
      syncAudio(clip);
    }
  }

  if (state.view === 'result' && ready) {
    fitCanvas(f.w / f.h);
    const path = cameraPath(clip);
    const i = clamp(Math.round(video.currentTime * path.fps), 0, path.n - 1);
    const sh = path.z[i] * vh;
    const sw = sh * (f.w / f.h) * ((clip.meta.width / clip.meta.height) / (vw / vh));
    const sx = clamp(path.cx[i] * vw - sw / 2, 0, vw - sw);
    const sy = clamp(path.cy[i] * vh - sh / 2, 0, vh - sh);
    drawPicture(clip, sx, sy, sw, sh);
    lastCrop = { x: sx / vw, y: sy / vh, w: sw / vw, h: sh / vh };
    drawHoldOutlines(clip, lastCrop);
    if (f.safe && state.safe) drawSafeZone(f.safe);
  } else {
    fitCanvas(vw / vh);
    if (ready) drawPicture(clip, 0, 0, vw, vh);
    else ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    lastCrop = { x: 0, y: 0, w: 1, h: 1 };
    if (ready) drawHoldOutlines(clip, lastCrop);
    if (ready) drawSourceOverlay(clip);
  }
  updateTransport(clip);
}

function boxAt(track, t) {
  const s = track.samples;
  if (t < s[0].t - 0.3 || t > s[s.length - 1].t + 0.3) return null;
  let best = s[0];
  for (const a of s) if (Math.abs(a.t - t) < Math.abs(best.t - t)) best = a;
  return Math.abs(best.t - t) < 0.6 ? best : null;
}

function drawSourceOverlay(clip) {
  const { width: w, height: h } = canvas;
  const t = video.currentTime;
  const dpr = devicePixelRatio;
  const path = cameraPath(clip);
  const i = clamp(Math.round(t * path.fps), 0, path.n - 1);
  const ch = path.z[i] * h;
  const cw = path.z[i] * path.wOverZ * w;
  const cx = path.cx[i] * w - cw / 2;
  const cy = path.cy[i] * h - ch / 2;
  ctx.fillStyle = 'rgba(0,0,0,0.5)';
  ctx.beginPath();
  ctx.rect(0, 0, w, h);
  ctx.rect(cx, cy, cw, ch);
  ctx.fill('evenodd');
  ctx.strokeStyle = '#fff';
  ctx.lineWidth = 1.5 * dpr;
  ctx.strokeRect(cx, cy, cw, ch);
  for (const tr of clip.tracks) {
    const b = boxAt(tr, t);
    if (!b) continue;
    const isTarget = tr.id === clip.targetId;
    ctx.strokeStyle = isTarget ? '#ff7a45' : 'rgba(255,255,255,0.55)';
    ctx.lineWidth = (isTarget ? 2.5 : 1.2) * dpr;
    ctx.strokeRect((b.x - b.w / 2) * w, (b.y - b.h / 2) * h, b.w * w, b.h * h);
  }
}

// ---------------------------------------------------------------- transport
function updateTransport(clip) {
  const d = clip.duration || video.duration || 1;
  const pct = (v) => `${(clamp(v / d, 0, 1) * 100).toFixed(2)}%`;
  $('tlHead').style.left = pct(video.currentTime);
  if (clip.status === 'ready') {
    $('tlStart').style.left = pct(clip.trim.start);
    $('tlEnd').style.left = pct(clip.trim.end);
    $('tlRange').style.left = pct(clip.trim.start);
    $('tlRange').style.width = pct(clip.trim.end - clip.trim.start);
    $('timeText').textContent = `${fmtTime(Math.max(0, video.currentTime - clip.trim.start))} / ${fmtTime(clip.trim.end - clip.trim.start)}`;
  }
  $('playBtn').classList.toggle('playing', !video.paused);
}

function syncAudio(clip) {
  video.volume = state.originalVolume / 100;
  if (!state.music) return;
  audio.volume = state.musicVolume / 100;
  const t = musicStart() + Math.max(0, video.currentTime - clip.trim.start);
  if (t < state.music.duration) {
    audio.currentTime = t;
    if (!video.paused) audio.play().catch(() => {});
  } else {
    audio.pause();
  }
}

function togglePlay() {
  const clip = activeClip();
  if (!clip || clip.status !== 'ready') return;
  if (video.paused) {
    if (video.currentTime >= clip.trim.end - 0.05 || video.currentTime < clip.trim.start) video.currentTime = clip.trim.start;
    video.play().catch(() => {});
    syncAudio(clip);
  } else {
    video.pause();
    audio.pause();
  }
}

function setupTimeline() {
  const tl = $('timeline');
  let drag = null;
  const timeAt = (e) => {
    const clip = activeClip();
    const r = tl.getBoundingClientRect();
    return clamp((e.clientX - r.left) / r.width, 0, 1) * (clip.duration || 0);
  };
  tl.addEventListener('pointerdown', (e) => {
    const clip = activeClip();
    if (!clip || clip.status !== 'ready') return;
    drag = e.target.id === 'tlStart' ? 'start' : e.target.id === 'tlEnd' ? 'end' : 'seek';
    tl.setPointerCapture(e.pointerId);
    video.pause();
    audio.pause();
    move(e);
  });
  const move = (e) => {
    const clip = activeClip();
    if (!drag || !clip) return;
    const t = timeAt(e);
    if (drag === 'start') {
      clip.trim.start = clamp(t, 0, clip.trim.end - 1);
      video.currentTime = clip.trim.start;
    } else if (drag === 'end') {
      clip.trim.end = clamp(t, clip.trim.start + 1, clip.duration);
      video.currentTime = Math.max(clip.trim.start, clip.trim.end - 0.05);
    } else {
      video.currentTime = t;
    }
    if (drag !== 'seek') updateClipRow(clip);
  };
  tl.addEventListener('pointermove', move);
  tl.addEventListener('pointerup', () => {
    drag = null;
    wantOutlines();
  });
  tl.addEventListener('pointercancel', () => (drag = null));
}

// ---------------------------------------------------------------- music
const musicStart = () => (state.music ? (state.beatSync ? snapToBeat(state.music.grid, state.musicOffset) : state.musicOffset) : 0);

async function chooseMusic() {
  const file = await api.pickMusic();
  if (!file) return;
  $('musicName').textContent = '박자 분석 중…';
  try {
    const m = await api.loadMusic(file);
    const grid = detectBeats(m.pcm, m.sampleRate);
    state.music = { file, name: m.name, duration: m.duration, grid };
    state.musicOffset = 0;
    audio.src = api.mediaUrl(file);
  } catch (err) {
    state.music = null;
    toast('음악 파일을 읽지 못했습니다.', { error: true });
  }
  renderMusic();
}

function renderMusic() {
  const m = state.music;
  $('musicName').textContent = m ? m.name : '음악 없음';
  $('musicName').classList.toggle('set', !!m);
  $('musicClear').classList.toggle('hidden', !m);
  $('musicOptions').classList.toggle('hidden', !m);
  if (!m) return;
  $('bpmText').textContent = m.grid ? `빠르기 약 ${m.grid.bpm} BPM. 영상 길이와 장면 전환을 박자에 맞춥니다.` : '박자를 찾지 못해 박자 맞춤 없이 음악만 넣습니다.';
  $('beatSync').disabled = !m.grid;
  $('musicOffset').max = String(Math.max(0, Math.floor(m.duration - 5)));
  $('musicOffset').value = String(state.musicOffset);
  $('musicOffsetText').textContent = `${Math.round(state.musicOffset)}초`;
}

// ---------------------------------------------------------------- export
function clipLength(clip) {
  const wanted = clip.trim.end - clip.trim.start;
  const room = clip.duration - clip.trim.start;
  return state.music && state.beatSync ? beatLength(state.music.grid, wanted, room) : wanted;
}

function labelPng(text, f) {
  const c = document.createElement('canvas');
  c.width = f.w;
  c.height = f.h;
  const x = c.getContext('2d');
  x.font = '600 46px "Pretendard", "Segoe UI", "Apple SD Gothic Neo", "Malgun Gothic", sans-serif';
  const padX = 30;
  const w = x.measureText(text).width + padX * 2;
  const h = 84;
  const left = f.w * 0.07;
  const top = f.h * (f.safe ? f.safe.top + 0.015 : 0.045);
  x.fillStyle = 'rgba(0,0,0,0.55)';
  x.beginPath();
  x.roundRect(left, top, w, h, 42);
  x.fill();
  x.fillStyle = '#fff';
  x.textBaseline = 'middle';
  x.fillText(text, left + padX, top + h / 2 + 3);
  return c.toDataURL('image/png');
}

function keepPng(clip) {
  const { width, height } = clip.plate;
  const picture = document.createElement('canvas');
  picture.width = width;
  picture.height = height;
  const context = picture.getContext('2d');
  const image = context.createImageData(width, height);
  for (let at = 0; at < clip.keep.length; at++) {
    image.data.fill(clip.keep[at], at * 4, at * 4 + 3);
    image.data[at * 4 + 3] = 255;
  }
  context.putImageData(image, 0, 0);
  return picture.toDataURL('image/png');
}

// What the export needs to redo the preview's colour-keep: the hold mask and where to look for the climber.
function grayJob(clip, fps, frames) {
  const { width, height } = clip.plate;
  const samples = targetSamples(clip);
  const size = clip.windowSize;
  const job = { width, height, keepPng: keepPng(clip), sourceDuration: clip.duration, window: null, matte: MATTE, frames };
  if (!samples.length || !size.w) return job;
  const first = Math.round(clip.trim.start * fps);
  const corners = Array.from({ length: frames }, (_, frame) => climberWindowAt(samples, (first + frame) / fps, size, width, height));
  job.window = { w: size.w, h: size.h, x: frameExpression(corners.map((corner) => corner.x)), y: frameExpression(corners.map((corner) => corner.y)) };
  return job;
}

function buildClipJob(clip, label, fps) {
  const f = FORMATS[state.format];
  const duration = clipLength(clip);
  const plan = toRenderPlan(cameraPath(clip, fps), { srcW: clip.meta.width, srcH: clip.meta.height, outW: f.w, outH: f.h, start: clip.trim.start, duration });
  return {
    src: clip.file,
    hasAudio: clip.meta.hasAudio,
    start: clip.trim.start,
    fps,
    duration: plan.duration,
    window: plan.window,
    windowX: plan.windowX,
    windowY: plan.windowY,
    scale: plan.scale,
    fine: plan.fine,
    cropX: plan.cropX,
    cropY: plan.cropY,
    outW: f.w,
    outH: f.h,
    srcW: clip.meta.width,
    srcH: clip.meta.height,
    gray: grayOn(clip) ? grayJob(clip, fps, plan.frames) : null,
    originalVolume: state.originalVolume / 100,
    labelPng: label ? labelPng(label, f) : null,
  };
}

// The climber's outline for every frame of the export, handed over in batches for FFmpeg to read as a video.
async function attachOutlines(clip, job) {
  if (!job.gray || !job.gray.window || !outlinesOn(clip)) return job;
  const scale = SIDE / clip.outlineSquare;
  const even = (value) => Math.max(SIDE, Math.round(value / 2) * 2);
  const [width, height] = [even(clip.plate.width * scale), even(clip.plate.height * scale)];
  const tag = `${clip.id}x${Date.now().toString(36)}`;
  const first = Math.round(clip.trim.start * job.fps);
  const corners = [];
  const BATCH = 16;
  let batch = new Uint8Array(BATCH * SIDE * SIDE);
  for (let frame = 0; frame < job.gray.frames; frame++) {
    const outline = outlineAt(clip.outlines, (first + frame) / job.fps) || { x: 0, y: 0, mask: new Uint8Array(SIDE * SIDE) };
    corners.push({ x: clamp(outline.x, 0, width - SIDE), y: clamp(outline.y, 0, height - SIDE) });
    batch.set(outline.mask, (frame % BATCH) * SIDE * SIDE);
    const filled = (frame % BATCH) + 1;
    if (filled < BATCH && frame < job.gray.frames - 1) continue;
    await api.appendOutlines(tag, batch.subarray(0, filled * SIDE * SIDE));
    batch = new Uint8Array(BATCH * SIDE * SIDE);
  }
  const person = { tag, side: SIDE, width, height, feather: FEATHER, x: frameExpression(corners.map((corner) => corner.x)), y: frameExpression(corners.map((corner) => corner.y)) };
  return { ...job, gray: { ...job.gray, window: null, person } };
}

// With the colour-keep filter on, an export waits for the outlines of its clips. Null when the wait was called off.
async function exportJobs(clips, build) {
  if (state.gray) {
    state.job = { id: null, outlining: true };
    $('jobText').textContent = '등반자 윤곽 따는 중';
    $('jobProgress').style.width = '0%';
    $('jobBar').classList.remove('hidden');
    updateButtons();
    for (const clip of clips) await ensureOutlines(clip);
    if (state.job.canceled) return null;
  }
  const jobs = [];
  for (const [index, clip] of clips.entries()) jobs.push(await attachOutlines(clip, build(clip, index)));
  return jobs;
}

const musicJob = () => (state.music ? { file: state.music.file, offset: musicStart(), volume: state.musicVolume / 100 } : null);
const stem = (name) => name.replace(/\.[^.]+$/, '');
const suffix = () => (state.format === 'reels' ? '릴스' : `게시물 ${FORMATS[state.format].ratio.replace(':', 'x')}`);

async function runJob(text, job) {
  const jobId = `j${Date.now().toString(36)}`;
  state.job = { id: jobId };
  $('jobText').textContent = text;
  $('jobProgress').style.width = '0%';
  $('jobBar').classList.remove('hidden');
  updateButtons();
  return api.exportJob({ ...job, jobId, outDir: state.outDir });
}

function endJob() {
  state.job = null;
  $('jobBar').classList.add('hidden');
  updateButtons();
}

async function exportClips(clips) {
  let done = 0;
  let last = null;
  for (const [i, clip] of clips.entries()) {
    const text = clips.length > 1 ? `내보내는 중 (${i + 1}/${clips.length}) · ${clip.name}` : `내보내는 중 · ${clip.name}`;
    const jobs = await exportJobs([clip], () => buildClipJob(clip, null, exportFps([clip])));
    if (!jobs) break;
    const r = await runJob(text, { outName: `${stem(clip.name)} - ${suffix()}.mp4`, clips: jobs, music: musicJob() });
    if (r.canceled) break;
    if (r.ok) {
      done++;
      last = r.outFile;
      clip.exported = true;
      updateClipRow(clip);
    } else {
      toast(`${clip.name} 내보내기에 실패했습니다. ${r.error || ''}`, { error: true });
    }
  }
  endJob();
  if (done) toast(done > 1 ? `영상 ${done}개를 저장했습니다.` : '영상을 저장했습니다.', { file: last });
}

async function exportCompilation(clips) {
  const fps = exportFps(clips);
  const jobs = await exportJobs(clips, (clip, i) => buildClipJob(clip, state.labels ? `시도 ${i + 1}/${clips.length}` : null, fps));
  if (!jobs) return endJob();
  const r = await runJob(`시도 ${clips.length}개를 한 편으로 만드는 중`, { outName: `시도 모음 ${clips.length}개 - ${suffix()}.mp4`, clips: jobs, music: musicJob() });
  endJob();
  if (r.ok) toast('시도 모음 영상을 저장했습니다.', { file: r.outFile });
  else if (!r.canceled) toast(`시도 모음 만들기에 실패했습니다. ${r.error || ''}`, { error: true });
}

// ---------------------------------------------------------------- wiring
function setPresetActive() {
  for (const b of $('presets').children) {
    const p = PRESETS[b.dataset.preset];
    b.classList.toggle('active', p.smooth === state.smooth && p.shake === state.shake && p.zoom === state.zoom);
  }
}

function wire() {
  const pick = async () => addFiles(await api.pickVideos());
  $('addBtn').onclick = pick;
  $('addBtn2').onclick = pick;

  $('viewMode').onclick = (e) => {
    const v = e.target.dataset.view;
    if (!v) return;
    state.view = v;
    for (const b of $('viewMode').children) b.classList.toggle('active', b.dataset.view === v);
    updateStageInfo();
  };
  $('safeToggle').onchange = (e) => (state.safe = e.target.checked);

  $('formats').onclick = (e) => {
    const b = e.target.closest('[data-format]');
    if (!b) return;
    state.format = b.dataset.format;
    for (const x of $('formats').children) x.classList.toggle('active', x === b);
    updateStageInfo();
  };

  $('fpsMode').onclick = (e) => {
    const v = e.target.dataset.fps;
    if (!v) return;
    state.fps = v === 'auto' ? 'auto' : Number(v);
    for (const b of $('fpsMode').children) b.classList.toggle('active', b === e.target);
    updateStageInfo();
  };

  $('follow').onchange = (e) => {
    state.follow = e.target.checked;
    for (const control of [...$('presets').children, $('smooth'), $('shake'), $('zoom')]) control.disabled = !state.follow;
    updateStageInfo();
  };
  $('holdResetBtn').onclick = () => {
    const clip = activeClip();
    if (!clip || !clip.chosen) return;
    clip.chosen = null;
    outlineUntil = performance.now() + 2500;
    refreshKeep(clip);
    updateStageInfo();
  };
  $('gray').onchange = (e) => {
    state.gray = e.target.checked;
    wantOutlines();
    updateStageInfo();
  };

  $('presets').onclick = (e) => {
    const p = PRESETS[e.target.dataset.preset];
    if (!p) return;
    Object.assign(state, p);
    for (const k of ['smooth', 'shake', 'zoom']) $(k).value = String(state[k]);
    setPresetActive();
  };
  for (const k of ['smooth', 'shake', 'zoom']) {
    $(k).oninput = (e) => {
      state[k] = Number(e.target.value);
      setPresetActive();
    };
  }

  $('musicBtn').onclick = chooseMusic;
  $('musicClear').onclick = () => {
    state.music = null;
    audio.pause();
    audio.removeAttribute('src');
    renderMusic();
  };
  $('beatSync').onchange = (e) => (state.beatSync = e.target.checked);
  $('musicOffset').oninput = (e) => {
    state.musicOffset = Number(e.target.value);
    $('musicOffsetText').textContent = `${Math.round(state.musicOffset)}초`;
    const clip = activeClip();
    if (clip && !video.paused) syncAudio(clip);
  };
  $('musicVolume').oninput = (e) => {
    state.musicVolume = Number(e.target.value);
    audio.volume = state.musicVolume / 100;
  };
  $('originalVolume').oninput = (e) => {
    state.originalVolume = Number(e.target.value);
    video.volume = state.originalVolume / 100;
  };
  $('labels').onchange = (e) => (state.labels = e.target.checked);

  $('checkAll').onchange = (e) => {
    for (const c of state.clips) c.checked = e.target.checked;
    renderLibrary();
  };

  $('playBtn').onclick = togglePlay;
  $('fullCutBtn').onclick = () => {
    const clip = activeClip();
    if (!clip || clip.status !== 'ready') return;
    clip.trim = { start: 0, end: clip.duration };
    updateClipRow(clip);
    wantOutlines();
  };

  canvas.addEventListener('click', (e) => {
    const clip = activeClip();
    if (!clip || clip.status !== 'ready') return;
    const r = canvas.getBoundingClientRect();
    const x = lastCrop.x + ((e.clientX - r.left) / r.width) * lastCrop.w;
    const y = lastCrop.y + ((e.clientY - r.top) / r.height) * lastCrop.h;
    // With the colour-keep filter on, a click on a hold puts it among the kept holds or takes it out. The first
    // click starts from the holds the app picked.
    if (grayOn(clip) && clip.owner) {
      const { width, height } = clip.plate;
      const index = clip.owner[clamp(Math.floor(y * height), 0, height - 1) * width + clamp(Math.floor(x * width), 0, width - 1)];
      if (index) {
        const hold = clip.holds[index - 1];
        clip.chosen = clip.chosen || new Set(clip.auto);
        if (!clip.chosen.delete(hold)) clip.chosen.add(hold);
        outlineUntil = performance.now() + 2500;
        refreshKeep(clip);
        updateStageInfo();
        return;
      }
    }
    if (state.view !== 'source') return;
    let best = null;
    let bestD = Infinity;
    for (const tr of clip.tracks) {
      const b = boxAt(tr, video.currentTime);
      if (!b) continue;
      const inside = Math.abs(x - b.x) <= b.w / 2 + 0.02 && Math.abs(y - b.y) <= b.h / 2 + 0.02;
      const d = Math.hypot(x - b.x, y - b.y);
      if (inside && d < bestD) {
        bestD = d;
        best = tr;
      }
    }
    if (best && best.id !== clip.targetId) {
      clip.targetId = best.id;
      refreshKeep(clip);
      dropOutlines(clip);
      wantOutlines();
      updateClipRow(clip);
      updateStageInfo();
    }
  });

  $('outDirBtn').onclick = async () => {
    const dir = await api.pickFolder();
    if (dir) {
      state.outDir = dir;
      $('outDirBtn').textContent = dir;
    }
  };
  $('openOutDirBtn').onclick = async () => {
    const failure = await api.openFolder(state.outDir).catch((error) => String(error));
    if (failure) toast('저장 폴더를 열지 못했습니다.', { error: true });
  };
  $('exportOne').onclick = () => exportClips([activeClip()]);
  $('exportBatch').onclick = () => exportClips(checkedClips());
  $('exportCompile').onclick = () => exportCompilation(checkedClips());
  $('jobCancel').onclick = () => {
    if (!state.job) return;
    if (!state.job.outlining) return api.cancelExport(state.job.id);
    state.job.canceled = true;
    for (const clip of state.clips) if (clip.outlineAbort) clip.outlineAbort.abort();
  };

  api.onProgress(({ id, stage, p }) => {
    if (stage === 'export' && state.job && state.job.id === id) {
      $('jobProgress').style.width = `${Math.round(p * 100)}%`;
    } else if (stage === 'proxy') {
      const clip = state.clips.find((c) => c.id === id);
      if (clip) {
        clip.progress = p;
        updateClipRow(clip);
        if (clip.id === state.activeId) $('busyBar').style.width = `${Math.round(p * 100)}%`;
      }
    }
  });
  setInterval(() => {
    const clip = activeClip();
    if (!clip || clip.status === 'ready' || clip.status === 'error') return;
    $('busyText').textContent = clip.status === 'analyzing' ? '등반자를 찾는 중' : clip.status === 'preparing' ? '영상을 불러오는 중' : '차례를 기다리는 중';
    $('busyBar').style.width = `${Math.round(clip.progress * 100)}%`;
  }, 200);

  window.addEventListener('keydown', (e) => {
    if (e.code === 'Space' && !/INPUT|BUTTON/.test(document.activeElement.tagName)) {
      e.preventDefault();
      togglePlay();
    }
  });

  let depth = 0;
  window.addEventListener('dragenter', (e) => {
    e.preventDefault();
    depth++;
    $('dropVeil').classList.remove('hidden');
  });
  window.addEventListener('dragleave', () => {
    if (--depth <= 0) {
      depth = 0;
      $('dropVeil').classList.add('hidden');
    }
  });
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', (e) => {
    e.preventDefault();
    depth = 0;
    $('dropVeil').classList.add('hidden');
    addFiles([...e.dataTransfer.files].map((f) => api.pathForFile(f)).filter(Boolean));
  });
}

async function init() {
  wire();
  setupTimeline();
  state.outDir = await api.defaultOutDir();
  $('outDirBtn').textContent = state.outDir;
  renderLibrary();
  renderMusic();
  updateStageInfo();
  requestAnimationFrame(draw);
  // Test hook: lets automated checks drive the app without the file dialog.
  window.__climbcut = { state, addFiles, exportClips, exportCompilation, checkedClips };
}

init();
