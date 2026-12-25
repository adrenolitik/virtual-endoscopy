// Отладка рендера на синтетическом томе: node tools/dbg-render.js vol_synth.bin
const fs = require('fs');
const path = require('path');
const src = fs.readFileSync(path.join(__dirname, '..', 'js', 've-worker.js'), 'utf8');
let last = null;
const self = { postMessage(m) { last = m; }, onmessage: null };
new Function('self', src)(self);

const bin = process.argv[2];
const meta = JSON.parse(fs.readFileSync(bin.replace(/\.bin$/, '.json'), 'utf8'));
const buf = fs.readFileSync(bin);
const data = new Int16Array(buf.buffer, buf.byteOffset, buf.length / 2);
const V = Object.assign({ data }, meta);
self.onmessage({ data: { cmd: 'volume', volume: V } });

const p = {
  px: 128 * V.sx, py: 128 * V.sy, pz: 64,
  dx: 0, dy: 0, dz: -1, ux: 0, uy: 1, uz: 0,
  fov: 60, thr: -500, width: 200, dens: 0.6, density: 0.55,
  step: V.sx * 0.5, shading: false, ambient: 0.38, light: [0.45, -0.55, 0.7], bg: [6, 8, 12]
};
self.onmessage({ data: { cmd: 'render', id: 1, W: 64, H: 64, t0: Date.now(), params: p } });
const px = last.pixels;
let bright = 0, max = 0;
for (let i = 0; i < 64 * 64; i++) {
  const s = px[i * 4] + px[i * 4 + 1] + px[i * 4 + 2];
  if (s > 40) bright++;
  if (s > max) max = s;
}
console.log('64x64: bright', bright, 'max', max, 'ms', last.ms);
// центр и угол
const idx = (y, x) => (y * 64 + x) * 4;
for (const [y, x, nm] of [[32, 32, 'центр'], [2, 2, 'угол'], [32, 2, 'край-лево']]) {
  const o = idx(y, x);
  console.log(nm, px[o], px[o + 1], px[o + 2]);
}
