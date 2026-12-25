// Сквозная проба без браузера: node tools/ve-probe.js vol.bin out.ppm ix iy iz [W] [thr]
//   авто-вход в просвет из точки (ix,iy,iz) → рендер → PPM
const fs = require('fs');
const path = require('path');
const src = fs.readFileSync(path.join(__dirname, '..', 'js', 've-worker.js'), 'utf8');

let last = null;
const self = { postMessage(m) { last = m; }, onmessage: null };
new Function('self', src)(self); // локальный файл проекта

const bin = process.argv[2], out = process.argv[3];
const ix = parseInt(process.argv[4], 10), iy = parseInt(process.argv[5], 10), iz = parseInt(process.argv[6], 10);
const W = parseInt(process.argv[7] || '256', 10);
const thr = parseFloat(process.argv[8] || '-500');

const meta = JSON.parse(fs.readFileSync(bin.replace(/\.bin$/, '.json'), 'utf8'));
const buf = fs.readFileSync(bin);
const data = new Int16Array(buf.buffer, buf.byteOffset, buf.length / 2);
const V = Object.assign({ data }, meta);

self.onmessage({ data: { cmd: 'volume', volume: V } });
self.onmessage({ data: { cmd: 'seed', ix, iy, iz, thr } });
const seed = last;
console.log('seed:', JSON.stringify({ ok: seed.ok, pos: seed.pos, dir: seed.dir, d: seed.diameterMm, voxel: seed.voxel }));
if (!seed.ok) process.exit(1);

const params = {
  px: seed.pos[0], py: seed.pos[1], pz: seed.pos[2],
  dx: seed.dir[0], dy: seed.dir[1], dz: seed.dir[2],
  ux: 0, uy: 1, uz: 0,
  fov: 60, thr, width: 200, dens: 0.6, density: 0.55,
  step: Math.min(V.sx, V.sy, V.sz) * 0.5,
  shading: true, ambient: 0.38, light: [0.45, -0.55, 0.70], bg: [6, 8, 12]
};
self.onmessage({ data: { cmd: 'render', id: 1, W, H: W, t0: Date.now(), params } });
const px = last.pixels;
console.log('render:', last.ms, 'ms');
const head = Buffer.from(`P6\n${W} ${W}\n255\n`);
const body = Buffer.alloc(W * W * 3);
for (let i = 0, j = 0; i < W * W; i++, j += 3) {
  body[j] = px[i * 4]; body[j + 1] = px[i * 4 + 1]; body[j + 2] = px[i * 4 + 2];
}
fs.writeFileSync(out, Buffer.concat([head, body]));
console.log('->', out);
