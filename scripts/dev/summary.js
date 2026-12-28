const r = JSON.parse(require('fs').readFileSync(process.argv[2]));
if (r.error) { console.log(r.error); process.exit(); }
console.log(r.width + 'x' + r.height, 'dur', r.duration.toFixed(1), 'ms', Math.round(r.ms), 'tracks', r.tracks.length, 'static', r.staticCamera, 'target', r.targetId, 'backend', r.backend);
for (const t of r.tracks) { const s = t.samples; const f = s.map((a) => a.y + a.h / 2);
  console.log(' id', t.id, 'n', s.length, 't', s[0].t.toFixed(1) + '-' + s.at(-1).t.toFixed(1), 'feet', Math.min(...f).toFixed(2) + '..' + Math.max(...f).toFixed(2), 'h~', s[s.length >> 1].h.toFixed(2)); }
