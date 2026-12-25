// Проверка авто-входа (autoSeed) без браузера: node tools/seed-probe.js vol.bin ix iy iz [thr]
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
self.onmessage({ data: {
  cmd: 'seed',
  ix: parseInt(process.argv[3], 10), iy: parseInt(process.argv[4], 10), iz: parseInt(process.argv[5], 10),
  thr: parseFloat(process.argv[6] || '-500')
} });

console.log(JSON.stringify(last, null, 1));
if (last && last.ok) {
  const vx = last.pos[0] / V.sx, vy = last.pos[1] / V.sy, vz = last.pos[2] / V.sz;
  console.log('воксель камеры:', vx.toFixed(1), vy.toFixed(1), vz.toFixed(1), 'мм:', last.pos.map((x) => x.toFixed(1)).join(', '));
}
