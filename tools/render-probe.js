// Рендер кадра в PPM из Node: node tools/render-probe.js vol.bin out.ppm W [dx dy dz] [px py pz]
const fs = require('fs');
const path = require('path');
const src = fs.readFileSync(path.join(__dirname, '..', 'js', 've-worker.js'), 'utf8');

let lastMsg = null;
const self = { postMessage(m) { lastMsg = m; }, onmessage: null };
new Function('self', src)(self);

const bin = process.argv[2];
const out = process.argv[3];
const W = parseInt(process.argv[4] || '256', 10);
const meta = JSON.parse(fs.readFileSync(bin.replace(/\.bin$/, '.json'), 'utf8'));
const buf = fs.readFileSync(bin);
const data = new Int16Array(buf.buffer, buf.byteOffset, buf.length / 2);
const V = Object.assign({ data }, meta);

self.onmessage({ data: { cmd: 'volume', volume: V } });

const params = {
  px: parseFloat(process.argv[8] || (133.5 * V.sx)),
  py: parseFloat(process.argv[9] || (131.5 * V.sy)),
  pz: parseFloat(process.argv[10] || (76.5 * V.sz)),
  dx: parseFloat(process.argv[5] || '0.1137'),
  dy: parseFloat(process.argv[6] || '-0.2425'),
  dz: parseFloat(process.argv[7] || '-0.9635'),
  ux: 0, uy: 1, uz: 0,
  fov: 60, thr: -500, width: 200, dens: 0.55, density: 0.55,
  step: Math.min(V.sx, V.sy, V.sz) * 0.5,
  shading: true, ambient: 0.38,
  light: [0.45, -0.55, 0.70], bg: [6, 8, 12]
};

self.onmessage({ data: { cmd: 'render', id: 1, W, H: W, t0: Date.now(), params } });
const px = lastMsg.pixels;
const header = Buffer.from(`P6\n${W} ${W}\n255\n`);
const body = Buffer.alloc(W * W * 3);
for (let i = 0, j = 0; i < W * W; i++, j += 3) {
  body[j] = px[i * 4]; body[j + 1] = px[i * 4 + 1]; body[j + 2] = px[i * 4 + 2];
}
fs.writeFileSync(out, Buffer.concat([header, body]));
console.log('render', lastMsg.ms, 'ms ->', out);
