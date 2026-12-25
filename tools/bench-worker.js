// Бенчмарк воркера без браузера:
//   node tools/bench-worker.js            — синтетический цилиндр
//   node tools/bench-worker.js <vol.bin>  — реальный том (Int16 + vol.json рядом)
const fs = require('fs');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, '..', 'js', 've-worker.js'), 'utf8');

let lastMsg = null;
const self = { postMessage(m) { lastMsg = m; }, onmessage: null };
new Function('self', src)(self); // локальный файл проекта, санитайзер не нужен

let V;

if (process.argv[2]) {
  const bin = process.argv[2];
  const meta = JSON.parse(fs.readFileSync(bin.replace(/\.bin$/, '.json'), 'utf8'));
  const buf = fs.readFileSync(bin);
  const data = new Int16Array(buf.buffer, buf.byteOffset, buf.length / 2);
  V = Object.assign({ data }, meta);
  console.log('реальный том', meta.nx, meta.ny, meta.nz, 'HU', meta.minHU, meta.maxHU);
} else {
  const nx = 256, ny = 256, nz = 109, sx = 1.654, sy = 1.654, sz = 1.6;
  const data = new Int16Array(nx * ny * nz);
  for (let z = 0; z < nz; z++) for (let y = 0; y < ny; y++) for (let x = 0; x < nx; x++) {
    const r = Math.hypot(x - 128, y - 128);
    data[(z * ny + y) * nx + x] = r < 18 ? -950 : (r < 26 ? 250 : -1000);
  }
  V = { nx, ny, nz, sx, sy, sz, data };
}

self.onmessage({ data: { cmd: 'volume', volume: V } });

const cam = {
  px: 133.5 * V.sx, py: 131.5 * V.sy, pz: 76.5 * V.sz,
  dx: 0.1137, dy: -0.2425, dz: -0.9635,
  ux: 0, uy: 1, uz: 0
};

const base = Object.assign({
  fov: 60, thr: -500, width: 200, dens: 0.55, density: 0.55,
  step: Math.min(V.sx, V.sy, V.sz) * 0.5, shading: true, ambient: 0.38,
  light: [0.45, -0.55, 0.70], bg: [6, 8, 12]
}, cam);

for (const [W, shading] of [[128, false], [128, true], [256, true]]) {
  const t0 = Date.now();
  self.onmessage({ data: { cmd: 'render', id: 1, W, H: W, t0, params: Object.assign({}, base, { shading }) } });
  console.log(`W=${W} shading=${shading}: ${lastMsg && lastMsg.ms} ms`);
}

// доля пикселей, отличных от фона (проверка, что что-то нарисовано)
if (lastMsg && lastMsg.pixels) {
  let nonBg = 0;
  for (let i = 0; i < lastMsg.pixels.length; i += 4) {
    if (lastMsg.pixels[i] + lastMsg.pixels[i + 1] + lastMsg.pixels[i + 2] > 40) nonBg++;
  }
  console.log('непустых пикселей:', nonBg, 'из', lastMsg.W * lastMsg.H);
}
