// Пролёт по просвету: node tools/fly-montage.js vol.bin out.ppm ix iy iz n [W] [thr]
//   авто-вход, затем n кадров с шагом 5 мм вперёд по направлению → montage (сетка)
const fs = require('fs');
const path = require('path');
const src = fs.readFileSync(path.join(__dirname, '..', 'js', 've-worker.js'), 'utf8');

let last = null;
const self = { postMessage(m) { last = m; }, onmessage: null };
new Function('self', src)(self); // локальный файл проекта

const bin = process.argv[2], out = process.argv[3];
const ix = parseInt(process.argv[4], 10), iy = parseInt(process.argv[5], 10), iz = parseInt(process.argv[6], 10);
const n = parseInt(process.argv[7] || '6', 10);
const W = parseInt(process.argv[8] || '192', 10);
const thr = parseFloat(process.argv[9] || '-500');

const meta = JSON.parse(fs.readFileSync(bin.replace(/\.bin$/, '.json'), 'utf8'));
const buf = fs.readFileSync(bin);
const data = new Int16Array(buf.buffer, buf.byteOffset, buf.length / 2);
const V = Object.assign({ data }, meta);

self.onmessage({ data: { cmd: 'volume', volume: V } });
self.onmessage({ data: { cmd: 'seed', ix, iy, iz, thr } });
const seed = last;
if (!seed.ok) { console.log('seed failed', seed.message); process.exit(1); }
console.log('seed', JSON.stringify({ pos: seed.pos, dir: seed.dir, d: seed.diameterMm }));

const params = {
  px: seed.pos[0], py: seed.pos[1], pz: seed.pos[2],
  dx: seed.dir[0], dy: seed.dir[1], dz: seed.dir[2],
  ux: 0, uy: 1, uz: 0,
  fov: 65, thr, width: 200, dens: 0.6, density: 0.55,
  step: Math.min(V.sx, V.sy, V.sz) * 0.5,
  shading: true, ambient: 0.38, light: [0.45, -0.55, 0.70], bg: [6, 8, 12]
};

const frames = [];
let ms = 0;
for (let k = 0; k < n; k++) {
  const p = Object.assign({}, params);
  p.px += p.dx * 5 * k; p.py += p.dy * 5 * k; p.pz += p.dz * 5 * k;
  self.onmessage({ data: { cmd: 'render', id: k, W, H: W, t0: Date.now(), params: p } });
  ms += last.ms;
  frames.push(last.pixels);
}
console.log('среднее время кадра:', Math.round(ms / n), 'мс');

const cols = 3, rows = Math.ceil(n / cols);
const head = Buffer.from(`P6\n${cols * W} ${rows * W}\n255\n`);
const body = Buffer.alloc(cols * W * rows * W * 3, 20);
for (let k = 0; k < n; k++) {
  const ox = (k % cols) * W, oy = Math.floor(k / cols) * W;
  const px = frames[k];
  for (let y = 0; y < W; y++) for (let x = 0; x < W; x++) {
    const si = (y * W + x) * 4, di = ((oy + y) * cols * W + (ox + x)) * 3;
    body[di] = px[si]; body[di + 1] = px[si + 1]; body[di + 2] = px[si + 2];
  }
}
fs.writeFileSync(out, Buffer.concat([head, body]));
console.log('->', out);
