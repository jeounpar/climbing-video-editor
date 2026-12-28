// Tempo and beat grid from mono PCM. Assumes a steady tempo, which holds for most music used on reels.

export function detectBeats(pcm, sampleRate) {
  const hop = 256;
  const win = 512;
  const frames = Math.floor((pcm.length - win) / hop);
  if (frames < 200) return null;
  const rate = sampleRate / hop; // envelope frames per second
  const energy = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    let e = 0;
    const o = i * hop;
    for (let j = 0; j < win; j++) e += pcm[o + j] * pcm[o + j];
    energy[i] = Math.log(1 + 1000 * e / win);
  }
  // Onset strength: positive change in log energy, minus its local average.
  const flux = new Float32Array(frames);
  for (let i = 1; i < frames; i++) flux[i] = Math.max(0, energy[i] - energy[i - 1]);
  const env = new Float32Array(frames);
  const half = Math.round(rate * 0.5);
  let acc = 0;
  const prefix = new Float64Array(frames + 1);
  for (let i = 0; i < frames; i++) prefix[i + 1] = (acc += flux[i]);
  for (let i = 0; i < frames; i++) {
    const a = Math.max(0, i - half);
    const b = Math.min(frames, i + half);
    env[i] = Math.max(0, flux[i] - (prefix[b] - prefix[a]) / (b - a));
  }

  // Tempo by autocorrelation, searched between 70 and 180 BPM with a mild preference near 120.
  const at = (x) => {
    const i = Math.floor(x);
    if (i < 0 || i + 1 >= frames) return 0;
    return env[i] + (env[i + 1] - env[i]) * (x - i);
  };
  let bestBpm = 120;
  let bestScore = -1;
  for (let bpm = 70; bpm <= 180; bpm += 0.25) {
    const lag = (60 / bpm) * rate;
    let s = 0;
    for (let i = 0; i < frames - lag * 2 - 1; i += 2) s += env[i] * (at(i + lag) + 0.5 * at(i + 2 * lag));
    const prior = Math.exp(-0.5 * Math.pow(Math.log2(bpm / 120) / 0.9, 2));
    if (s * prior > bestScore) {
      bestScore = s * prior;
      bestBpm = bpm;
    }
  }
  // Refine tempo and phase together: a comb of beats laid over the whole track only lines up
  // when the tempo is right to a fraction of a percent, which keeps late beats from drifting.
  const comb = (period, step) => {
    let phase = 0;
    let sum = -1;
    for (let p = 0; p < period; p += step) {
      let s = 0;
      for (let x = p; x < frames - 1; x += period) s += at(x);
      if (s > sum) {
        sum = s;
        phase = p;
      }
    }
    return { phase, sum };
  };
  let bestPhase = 0;
  let bestSum = -1;
  const coarse = bestBpm;
  for (let bpm = coarse * 0.97; bpm <= coarse * 1.03; bpm += 0.02) {
    const r = comb((60 / bpm) * rate, 1);
    if (r.sum > bestSum) {
      bestSum = r.sum;
      bestBpm = bpm;
    }
  }
  const period = (60 / bestBpm) * rate;
  bestPhase = comb(period, 0.25).phase;
  const interval = 60 / bestBpm;
  const first = (bestPhase * hop + win / 2) / sampleRate;
  const beats = [];
  for (let t = first; t < pcm.length / sampleRate; t += interval) beats.push(t);
  return { bpm: Math.round(bestBpm * 10) / 10, interval, first, beats };
}

// First beat at or after `offset` seconds.
export function snapToBeat(grid, offset) {
  if (!grid) return offset;
  const k = Math.ceil((offset - grid.first) / grid.interval - 1e-6);
  return grid.first + Math.max(0, k) * grid.interval;
}

// Closest whole number of beats to `duration` that still fits in `maxDuration`.
export function beatLength(grid, duration, maxDuration, minBeats = 4) {
  if (!grid) return Math.min(duration, maxDuration);
  let beats = Math.max(minBeats, Math.round(duration / grid.interval));
  while (beats > 1 && beats * grid.interval > maxDuration + 1e-6) beats--;
  return Math.min(maxDuration, beats * grid.interval);
}
