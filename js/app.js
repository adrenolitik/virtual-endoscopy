'use strict';
/* Виртуальная эндоскопия — интерфейс и загрузка DICOM */

const $ = (s, r) => (r || document).querySelector(s);
const $$ = (s, r) => Array.from((r || document).querySelectorAll(s));

const st = {
  files: [], series: [], volume: null,
  worker: null, workerReady: false,
  sliceIdx: 0,
  cam: { px: 0, py: 0, pz: 0, dx: 0, dy: 0, dz: -1, ux: 0, uy: 1, uz: 0, fov: 60 },
  seed: null,
  render: { thr: -500, width: 200, dens: 0.55, size: 256, step: 0.5, shading: true, inv: false, ambient: 0.38 },
  fly: false,
  dirty: true, inFlight: false, lastTouch: 0, lastQuick: false,
  frameMs: 0, frames: 0, lastFpsT: 0, fps: 0,
  veTab: false
};

/* ---------------- утилиты ---------------- */
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
// yield без таймера: setTimeout в скрытой вкладке Chrome троттлит до ~1 с на вызов,
// а MessageChannel не троттлится
const _mc = typeof MessageChannel !== 'undefined' ? new MessageChannel() : null;
const _mcQueue = [];
if (_mc) _mc.port1.onmessage = () => { const r = _mcQueue.shift(); if (r) r(); };
function nextFrame() {
  if (!_mc) return new Promise((r) => setTimeout(r, 0));
  return new Promise((r) => { _mcQueue.push(r); _mc.port2.postMessage(0); });
}
function setProgress(p) { $('#bar').style.width = Math.max(0, Math.min(100, p)) + '%'; }
function status(t) { $('#loadStatus').textContent = t; }

/* ---------------- вкладки ---------------- */
function showTab(name) {
  $$('.tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === name));
  ['load', 'slice', 've', 'help'].forEach((id) => {
    const el = $('#tab-' + id);
    if (el) el.hidden = (id !== name);
  });
  const isVe = name === 've';
  if (isVe !== st.veTab) { st.veTab = isVe; st.dirty = true; }
  if (name === 'slice') drawSlice();
  if (name === 've') { resizeVeCanvas(); st.dirty = true; }
  window.__tab = name;
}
$$('.tab').forEach((t) => t.addEventListener('click', () => showTab(t.dataset.tab)));

/* ---------------- дисклеймер ---------------- */
$('#discOk').addEventListener('click', () => { $('#disc').hidden = true; });
$('#disc').hidden = false;

/* ---------------- воркер ---------------- */
function createVeWorker() {
  // Chrome не даёт грузить Worker по file:// (origin 'null') — делаем воркер из Blob.
  try {
    return new Worker('js/ve-worker.js');
  } catch (e) {
    if (!window.VE_WORKER_SRC) throw new Error('Нет исходника воркера: js/ve-worker-src.js не подключён. Запустите python tools/sync-worker.py');
    const url = URL.createObjectURL(new Blob([window.VE_WORKER_SRC], { type: 'text/javascript' }));
    return new Worker(url);
  }
}
st.worker = createVeWorker();
st.worker.onmessage = (ev) => {
  const m = ev.data;
  if (m.cmd === 'volume-ready') { st.workerReady = true; st.dirty = true; }
  else if (m.cmd === 'frame') {
    st.inFlight = false;
    drawFrame(m);
    st.frameMs = m.ms; st.frames++;
    const now = performance.now();
    if (now - st.lastFpsT > 700) { st.fps = Math.round(st.frames * 1000 / (now - st.lastFpsT)); st.frames = 0; st.lastFpsT = now; }
    updateHud();
  }
  else if (m.cmd === 'seedResult') {
    if (!m.ok) { status(m.message); alert(m.message); return; }
    st.seed = m;
    setCam(m.pos, m.dir);
    const tabs = $$('.tab');
    tabs.forEach((t) => { if (t.dataset.tab === 'slice' || t.dataset.tab === 've') t.disabled = false; });
    showTab('ve');
    // перейти на срез камеры
    st.sliceIdx = Math.max(0, Math.min(st.volume.nz - 1, m.voxel[2]));
    $('#slRange').value = st.sliceIdx; $('#slIdx').textContent = st.sliceIdx + 1;
    st.dirty = true;
    status('Камера установлена: просвет ' + m.diameterMm.toFixed(1) + ' мм, ось найдена.');
  }
  else if (m.cmd === 'error') { console.error('worker:', m.message); st.inFlight = false; alert('Ошибка рендера: ' + m.message); }
};

/* ---------------- чтение DICOM ---------------- */
function dsNumber(ds, tag) {
  try { const v = ds.string(tag); if (v == null) return null; const n = parseFloat(String(v).split('\\')[0]); return isFinite(n) ? n : null; }
  catch (e) { return null; }
}
function dsNumList(ds, tag) {
  try {
    const v = ds.string(tag);
    if (!v) return null;
    const a = String(v).split('\\').map((x) => parseFloat(x));
    return a.every((x) => isFinite(x)) ? a : null;
  } catch (e) { return null; }
}
function dsStr(ds, tag) { try { return String(ds.string(tag) || '').trim(); } catch (e) { return ''; } }

function parseHeader(ds) {
  const rows = ds.uint16('x00280010'), cols = ds.uint16('x00280011');
  const bits = ds.uint16('x00280100') || 16;
  const signed = ds.uint16('x00280103') || 0;
  // (0028,1053) Rescale Slope, (0028,1052) Rescale Intercept — не перепутать
  const slope = dsNumber(ds, 'x00281053');
  const inter = dsNumber(ds, 'x00281052');
  const ps = dsNumList(ds, 'x00280030') || [1, 1];
  const ipp = dsNumList(ds, 'x00200032') || [0, 0, 0];
  const iop = dsNumList(ds, 'x00200037') || [1, 0, 0, 0, 1, 0];
  const th = dsNumber(ds, 'x00180050');
  return {
    rows: rows, cols: cols, bits: bits, signed: signed,
    slope: slope == null ? 1 : slope, inter: inter == null ? 0 : inter,
    ps: ps, ipp: ipp, iop: iop, thick: th,
    series: dsStr(ds, 'x0020000e'),
    desc: dsStr(ds, 'x0008103e'),
    modality: dsStr(ds, 'x00080060'),
    inst: dsNumber(ds, 'x00200013')
  };
}

async function readFiles(fileList) {
  const files = Array.from(fileList).filter((f) => f.size > 0);
  if (!files.length) { status('Файлы не выбраны.'); return; }
  status('Чтение ' + files.length + ' файлов…');
  setProgress(2);

  const bySeries = new Map();
  let parsed = 0, firstHdr = null;
  let target = parseInt($('#qualitySel').value, 10) || 224;

  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    let buf;
    try { buf = await f.arrayBuffer(); } catch (e) { continue; }
    let ds;
    try { ds = dicomParser.parseDicom(new Uint8Array(buf)); } catch (e) { continue; }
    let hdr;
    try { hdr = parseHeader(ds); } catch (e) { continue; }
    if (!hdr.rows || !hdr.cols) continue;
    if (!firstHdr) firstHdr = hdr;
    const key = hdr.series || 'single';
    if (!bySeries.has(key)) bySeries.set(key, { uid: key, desc: hdr.desc || hdr.modality || key, modality: hdr.modality, slices: [] });
    const s = bySeries.get(key);
    s.slices.push({ file: f, hdr: hdr, ds: ds });
    parsed++;
    if (i % 8 === 0) {
      setProgress(2 + 40 * (i + 1) / files.length);
      status('Чтение ' + (i + 1) + ' / ' + files.length + ' · найдено срезов: ' + parsed);
      await nextFrame();
    }
  }

  if (!parsed) { status('DICOM-файлы не найдены (или повреждены).'); return; }

  st.series = Array.from(bySeries.values()).filter((s) => s.slices.length > 0);
  st.series.sort((a, b) => b.slices.length - a.slices.length);

  // таблица серий
  const body = $('#seriesBody');
  body.innerHTML = '';
  st.series.forEach((s, idx) => {
    const h = s.slices[0].hdr;
    const tr = document.createElement('tr');
    tr.innerHTML = '<td><input type="radio" name="ser" value="' + idx + '"' + (idx === 0 ? ' checked' : '') + '></td>' +
      '<td>' + esc(s.desc) + '<div class="muted">' + esc(s.modality) + ' · ' + esc(s.uid.slice(0, 26)) + '</div></td>' +
      '<td>' + s.slices.length + '</td>' +
      '<td>' + h.cols + '×' + h.rows + ' · ' + h.bits + ' бит' + (h.signed ? ' (знак)' : '') + '</td>' +
      '<td>' + (h.thick != null ? h.thick.toFixed(2) + ' мм' : '—') + '</td>';
    body.appendChild(tr);
  });
  $('#seriesCard').hidden = false;
  setProgress(45);
  status('Серий: ' + st.series.length + '. Выберите серию и нажмите «Построить том».');
  $('#buildBtn').disabled = false;
}

/* ---------------- построение тома ---------------- */
function cross(a, b) { return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]; }
function norm(v) { const n = Math.hypot(v[0], v[1], v[2]) || 1; return [v[0] / n, v[1] / n, v[2] / n]; }
function dot(a, b) { return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]; }

function readPixels(ds, rows, cols, bits, signed, slope, inter, fxy) {
  const el = ds.elements.x7fe00010;
  if (!el) return null;
  if (el.encapsulatedPixelData) return null;
  const off = ds.byteArray.byteOffset + el.dataOffset;
  const nPix = rows * cols;
  const bw = Math.floor(cols / fxy), bh = Math.floor(rows / fxy);
  const out = new Int16Array(bw * bh);

  // быстрый путь: типизированное представление прямо на буфер (без DataView на каждый пиксель)
  let src = null;
  const aligned2 = (off % 2) === 0;
  if (bits === 16 && aligned2) {
    src = signed ? new Int16Array(ds.byteArray.buffer, off, nPix) : new Uint16Array(ds.byteArray.buffer, off, nPix);
  } else if (bits === 8) {
    src = new Uint8Array(ds.byteArray.buffer, off, nPix);
  }
  const dv = src ? null : new DataView(ds.byteArray.buffer, off, el.length);
  const get = (i) => (src ? src[i] : (bits === 16 ? (signed ? dv.getInt16(i * 2, true) : dv.getUint16(i * 2, true)) : dv.getUint8(i)));

  if (fxy === 1) {
    for (let i = 0; i < nPix; i++) out[i] = Math.round(get(i) * slope + inter);
    return out;
  }
  // прореживание усреднением
  for (let by = 0; by < bh; by++) {
    for (let bx = 0; bx < bw; bx++) {
      let sum = 0;
      for (let dy = 0; dy < fxy; dy++) {
        const rowOff = (by * fxy + dy) * cols + bx * fxy;
        for (let dx = 0; dx < fxy; dx++) sum += src ? src[rowOff + dx] : get(rowOff + dx);
      }
      out[by * bw + bx] = Math.round(sum / (fxy * fxy) * slope + inter);
    }
  }
  return out;
}

async function buildVolume() {
  const radio = document.querySelector('input[name="ser"]:checked');
  const idx = radio ? parseInt(radio.value, 10) : 0;
  const ser = st.series[idx];
  if (!ser) return;
  const target = parseInt($('#qualitySel').value, 10) || 224;
  const first = ser.slices[0].hdr;
  // floor: при «качестве» 288 это даёт полное разрешение 512, а не 256
  const fxy = Math.max(1, Math.floor(Math.max(first.rows, first.cols) / target));

  $('#buildBtn').disabled = true;
  status('Построение тома: ' + ser.slices.length + ' срезов…');
  setProgress(46);

  // нормаль среза
  const rowDir = [first.iop[0], first.iop[1], first.iop[2]];
  const colDir = [first.iop[3], first.iop[4], first.iop[5]];
  const nrm = norm(cross(rowDir, colDir));

  const items = [];
  for (let i = 0; i < ser.slices.length; i++) {
    const s = ser.slices[i];
    const h = s.hdr;
    const px = readPixels(s.ds, h.rows, h.cols, h.bits, h.signed, h.slope, h.inter, fxy);
    if (!px) {
      status('Сжатые пиксельные данные не поддерживаются (transfer syntax ' + (function () { try { return s.ds.string('x00020010'); } catch (e) { return '?'; } })() + ').');
      $('#buildBtn').disabled = false;
      return;
    }
    items.push({ t: dot(h.ipp, nrm), px: px, rows: h.rows, cols: h.cols });
    if (i % 4 === 0) {
      setProgress(46 + 34 * (i + 1) / ser.slices.length);
      status('Срезы → том: ' + (i + 1) + ' / ' + ser.slices.length);
      await nextFrame();
    }
    s.ds = null;
  }

  items.sort((a, b) => a.t - b.t);

  const nx = Math.floor(first.cols / fxy), ny = Math.floor(first.rows / fxy);
  const nzAll = items.length;
  const sx = (first.ps[1] || 1) * fxy, sy = (first.ps[0] || 1) * fxy;

  // шаг по z
  let dzs = [];
  for (let i = 1; i < Math.min(nzAll, 40); i++) {
    const d = Math.abs(items[i].t - items[i - 1].t);
    if (d > 1e-3) dzs.push(d);
  }
  dzs.sort((a, b) => a - b);
  let sz = dzs.length ? dzs[Math.floor(dzs.length / 2)] : (first.thick || 1);

  // бюджет вокселей
  const BUDGET = 32e6;
  const fz = Math.max(1, Math.ceil(nzAll / Math.max(1, Math.floor(BUDGET / (nx * ny)))));
  const nz = Math.ceil(nzAll / fz);

  const data = new Int16Array(nx * ny * nz);
  let minHU = 32767, maxHU = -32768;
  for (let k = 0; k < nz; k++) {
    const base = k * nx * ny;
    const group = items.slice(k * fz, (k + 1) * fz);
    for (let y = 0; y < ny; y++) {
      for (let x = 0; x < nx; x++) {
        let s = 0;
        for (let g = 0; g < group.length; g++) s += group[g].px[y * nx + x];
        const v = Math.round(s / group.length);
        data[base + y * nx + x] = v;
        if (v < minHU) minHU = v;
        if (v > maxHU) maxHU = v;
      }
    }
  }

  st.volume = { nx: nx, ny: ny, nz: nz, sx: sx, sy: sy, sz: sz * fz, data: data, minHU: minHU, maxHU: maxHU, desc: ser.desc, modality: ser.modality };
  st.sliceIdx = Math.floor(nz / 2);

  $('#volInfo').innerHTML = 'Серия: <b>' + esc(ser.desc) + '</b> · из ' + nzAll + ' срезов → ' + nz + ' (шаг ' + fz + ')<br>' +
    'Том: ' + nx + '×' + ny + '×' + nz + ' вокселей · воксель ' + sx.toFixed(2) + '×' + sy.toFixed(2) + '×' + (sz * fz).toFixed(2) + ' мм<br>' +
    'Плотность HU: от ' + Math.round(minHU) + ' до ' + Math.round(maxHU);
  $('#volCard').hidden = false;

  // срез-UI
  const rng = $('#slRange');
  rng.min = 0; rng.max = nz - 1; rng.value = st.sliceIdx;
  $('#slMax').textContent = nz; $('#slIdx').textContent = st.sliceIdx + 1;

  // без transfer: буфер нужен и на главном потоке (срезы 2D), воркер получает копию
  st.worker.postMessage({ cmd: 'volume', volume: { nx: nx, ny: ny, nz: nz, sx: sx, sy: sy, sz: sz * fz, data: data } });
  st.workerReady = true;

  $$('.tab').forEach((t) => { if (t.dataset.tab === 'slice' || t.dataset.tab === 've') t.disabled = false; });
  setProgress(100);
  status('Том готов: ' + nx + '×' + ny + '×' + nz + '. Открываю срез…');
  showTab('slice');
  st.dirty = true;
}

$('#dirInput').addEventListener('change', (e) => readFiles(e.target.files));
$('#fileInput').addEventListener('change', (e) => readFiles(e.target.files));
$('#buildBtn').addEventListener('click', buildVolume);

/* ---------------- 2D-срез ---------------- */
const slCanvas = $('#sliceCanvas');
slCanvas.addEventListener('mouseup', onSliceClick);

function sliceImage(idx) {
  const v = st.volume;
  const i = Math.max(0, Math.min(v.nz - 1, idx));
  const wl = parseInt($('#wlRange').value, 10), ww = Math.max(1, parseInt($('#wwRange').value, 10));
  const lo = wl - ww / 2;
  const img = new ImageData(v.nx, v.ny);
  const d = img.data;
  const base = i * v.nx * v.ny;
  for (let p = 0, n = v.nx * v.ny; p < n; p++) {
    let g = (v.data[base + p] - lo) / ww;
    g = g < 0 ? 0 : (g > 1 ? 1 : g);
    const c = g * 255;
    d[p * 4] = c; d[p * 4 + 1] = c; d[p * 4 + 2] = c; d[p * 4 + 3] = 255;
  }
  return img;
}

function drawSlice() {
  const v = st.volume; if (!v) return;
  slCanvas.width = v.nx; slCanvas.height = v.ny;
  const ctx = slCanvas.getContext('2d');
  ctx.putImageData(sliceImage(st.sliceIdx), 0, 0);
  $('#slIdx').textContent = st.sliceIdx + 1;
  $('#wlVal').textContent = $('#wlRange').value;
  $('#wwVal').textContent = $('#wwRange').value;
  $('#thrVal2').textContent = $('#thrRange2').value;
  window.__sliceIdx = st.sliceIdx;
}

function onSliceClick(ev) {
  const v = st.volume; if (!v) return;
  const r = slCanvas.getBoundingClientRect();
  const ix = Math.floor((ev.clientX - r.left) / r.width * v.nx);
  const iy = Math.floor((ev.clientY - r.top) / r.height * v.ny);
  if (ix < 0 || iy < 0 || ix >= v.nx || iy >= v.ny) return;
  const thr = parseInt($('#thrRange2').value, 10);
  requestSeed(ix, iy, st.sliceIdx, thr);
}

function requestSeed(ix, iy, iz, thr) {
  const v = st.volume;
  if (!v) return;
  const idx = (iz * v.ny + iy) * v.nx + ix;
  status('Поиск просвета из точки (' + ix + ', ' + iy + ', ' + iz + '), HU=' + Math.round(v.data[idx]) + '…');
  st.worker.postMessage({ cmd: 'seed', ix: ix, iy: iy, iz: iz, thr: thr });
}

$('#slRange').addEventListener('input', (e) => { st.sliceIdx = parseInt(e.target.value, 10); drawSlice(); });
['wlRange', 'wwRange', 'thrRange2'].forEach((id) => $('#' + id).addEventListener('input', () => {
  drawSlice();
  $('#thrRange').value = $('#thrRange2').value; $('#thrVal').textContent = $('#thrRange2').value;
  st.render.thr = parseInt($('#thrRange').value, 10);
  st.dirty = true;
}));

/* ---------------- камера VE ---------------- */
const veCanvas = $('#veCanvas');
let veCtx = null;

function setCam(pos, dir) {
  st.cam.px = pos[0]; st.cam.py = pos[1]; st.cam.pz = pos[2];
  const d = norm(dir);
  st.cam.dx = d[0]; st.cam.dy = d[1]; st.cam.dz = d[2];
  // подобрать перпендикулярный «верх»
  const cands = [[0, 0, 1], [1, 0, 0], [0, 1, 0]];
  let u = cands[0];
  for (const c of cands) { if (Math.abs(dot(d, c)) < 0.9) { u = c; break; } }
  st.up = u;
  st.dirty = true;
  markTouch();      // первый кадр — быстрый (половинный), затем уточнение в полном размере
}

function rotateAxis(v, axis, ang) {
  const [ax, ay, az] = axis;
  const c = Math.cos(ang), s = Math.sin(ang);
  const p = dot(v, axis);
  const cx = ay * v[2] - az * v[1], cy = az * v[0] - ax * v[2], cz = ax * v[1] - ay * v[0];
  const d = 1 - c;
  return [
    v[0] * c + cx * s + ax * p * d,
    v[1] * c + cy * s + ay * p * d,
    v[2] * c + cz * s + az * p * d
  ];
}

function camDir() { return [st.cam.dx, st.cam.dy, st.cam.dz]; }
function camUp() { return norm(st.up); }
function camRight() { return norm(cross(camDir(), camUp())); }

function yaw(deg) {
  const a = deg * Math.PI / 180;
  const d = norm(rotateAxis(camDir(), camUp(), a));
  st.cam.dx = d[0]; st.cam.dy = d[1]; st.cam.dz = d[2];
  st.dirty = true;
}
function pitch(deg) {
  const a = deg * Math.PI / 180;
  const r = camRight();
  const d = norm(rotateAxis(camDir(), r, a));
  st.cam.dx = d[0]; st.cam.dy = d[1]; st.cam.dz = d[2];
  st.up = rotateAxis(camUp(), r, a);
  st.dirty = true;
}
function moveFwd(mm) {
  const d = camDir();
  st.cam.px += d[0] * mm; st.cam.py += d[1] * mm; st.cam.pz += d[2] * mm;
  st.dirty = true; markTouch();
}
function strafe(mm) {
  const r = camRight();
  st.cam.px += r[0] * mm; st.cam.py += r[1] * mm; st.cam.pz += r[2] * mm;
  st.dirty = true; markTouch();
}
function moveUp(mm) {
  const u = camUp();
  st.cam.px += u[0] * mm; st.cam.py += u[1] * mm; st.cam.pz += u[2] * mm;
  st.dirty = true; markTouch();
}
function flipCam() {
  const d = camDir();
  st.cam.dx = -d[0]; st.cam.dy = -d[1]; st.cam.dz = -d[2];
  st.dirty = true;
}

function markTouch() { st.lastTouch = performance.now(); }

/* ---------------- рендер ---------------- */
function resizeVeCanvas() {
  if (!st.volume) return;
  const want = parseInt($('#szRange').value, 10) || 256;
  const dpr = 1;
  if (veCanvas.width !== want) { veCanvas.width = want; veCanvas.height = want; }
  st.render.size = want;
  st.dirty = true;
}

function sendRender(quick) {
  if (!st.volume || st.inFlight) return;
  st.inFlight = true;
  const size = quick ? Math.max(112, Math.round(st.render.size * 0.5)) : st.render.size;
  const R = st.render;
  const thr = R.thr;
  const step = Math.max(0.25, Math.min(st.volume.sx, st.volume.sy, st.volume.sz) * 0.5);
  st.worker.postMessage({
    cmd: 'render', id: ++st.frameId | 0 || 1, W: size, H: size, t0: Date.now(),
    params: {
      px: st.cam.px, py: st.cam.py, pz: st.cam.pz,
      dx: st.cam.dx, dy: st.cam.dy, dz: st.cam.dz,
      ux: camUp()[0], uy: camUp()[1], uz: camUp()[2],
      fov: st.cam.fov, thr: thr, width: R.width, dens: R.dens, density: 0.55,
      step: step, shading: R.shading, ambient: R.ambient, invert: R.inv,
      light: [0.45, -0.55, 0.70], bg: [6, 8, 12]
    }
  });
}

function tick() {
  if (!st.veTab || !st.volume) return;
  if (st.fly) moveFwd((parseInt($('#spdRange').value, 10) || 5) * 0.4);
  const idle = performance.now() - st.lastTouch > 220;
  if (st.inFlight) return;
  if (st.dirty || (st.lastQuick && idle)) {
    st.dirty = false;
    st.lastQuick = !idle;
    sendRender(!idle);
  }
}
function animate() {
  requestAnimationFrame(animate);
  tick();
}
requestAnimationFrame(animate);
// в скрытой/фоновой вкладке requestAnimationFrame не вызывается — дублируем таймером
setInterval(tick, 60);

function drawFrame(m) {
  if (!veCtx) veCtx = veCanvas.getContext('2d');
  if (veCanvas.width !== m.W) { veCanvas.width = m.W; veCanvas.height = m.H; }
  const img = new ImageData(m.pixels, m.W, m.H);
  veCtx.putImageData(img, 0, 0);
  window.__frames = (window.__frames || 0) + 1;
}

function updateHud() {
  const c = st.cam, v = st.volume; if (!v) return;
  const ix = Math.floor(c.px / v.sx), iy = Math.floor(c.py / v.sy), iz = Math.floor(c.pz / v.sz);
  $('#veHud').innerHTML = 'поз. ' + ix + ', ' + iy + ', ' + iz + ' (срез ' + (iz + 1) + '/' + v.nz + ')<br>' +
    'FOV ' + st.cam.fov + '° · порог ' + st.render.thr + ' HU · ' + (st.fps || 0) + ' кадр/с · ' + Math.round(st.frameMs) + ' мс' +
    (st.seed ? '<br>просвет ≈ ' + st.seed.diameterMm.toFixed(1) + ' мм' : '');
}

/* ---------------- обработка ввода VE ---------------- */
$('#resetCam').addEventListener('click', () => {
  if (st.seed) { setCam(st.seed.pos, st.seed.dir); st.dirty = true; }
});
$('#flipCam').addEventListener('click', flipCam);
$('#flyBtn').addEventListener('click', () => {
  st.fly = !st.fly;
  $('#flyBtn').textContent = st.fly ? '■ Стоп' : '▶ Авто-полёт';
  $('#flyBtn').classList.toggle('primary', st.fly);
});
$('#shotBtn').addEventListener('click', saveShot);

function saveShot() {
  veCanvas.toBlob((blob) => {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 've_' + new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-') + '.png';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  }, 'image/png');
}

/* sliders */
$('#thrRange').addEventListener('input', (e) => {
  st.render.thr = parseInt(e.target.value, 10);
  $('#thrVal').textContent = e.target.value;
  $('#thrRange2').value = e.target.value; $('#thrVal2').textContent = e.target.value;
  st.dirty = true; markTouch();
});
$('#widRange').addEventListener('input', (e) => { st.render.width = parseInt(e.target.value, 10); $('#widVal').textContent = e.target.value; st.dirty = true; markTouch(); });
$('#denRange').addEventListener('input', (e) => { st.render.dens = parseInt(e.target.value, 10) / 100; $('#denVal').textContent = st.render.dens.toFixed(2); st.dirty = true; markTouch(); });
$('#fovRange').addEventListener('input', (e) => { st.cam.fov = parseInt(e.target.value, 10); $('#fovVal').textContent = e.target.value; st.dirty = true; markTouch(); });
$('#spdRange').addEventListener('input', (e) => { $('#spdVal').textContent = e.target.value; });
$('#szRange').addEventListener('input', (e) => { $('#szVal').textContent = e.target.value; resizeVeCanvas(); });
$('#shadeChk').addEventListener('change', (e) => { st.render.shading = e.target.checked; st.dirty = true; markTouch(); });
$('#invChk').addEventListener('change', (e) => { st.render.inv = e.target.checked; st.dirty = true; markTouch(); });

/* клавиатура */
const held = {};
document.addEventListener('keydown', (e) => {
  if (e.target && /INPUT|SELECT|TEXTAREA/.test(e.target.tagName)) return;
  if (!st.veTab) return;
  const k = e.key.toLowerCase();
  held[k] = true;
  const spd = parseInt($('#spdRange').value, 10) || 5;
  if (k === 'w' || k === 'arrowup') { moveFwd(spd); e.preventDefault(); }
  else if (k === 's' || k === 'arrowdown') { moveFwd(-spd); e.preventDefault(); }
  else if (k === 'arrowleft') { yaw(-6); e.preventDefault(); }
  else if (k === 'arrowright') { yaw(6); e.preventDefault(); }
  else if (k === 'a') { strafe(-spd); }
  else if (k === 'd') { strafe(spd); }
  else if (k === 'q') { moveUp(spd); }
  else if (k === 'e') { moveUp(-spd); }
  else if (k === 'r') { if (st.seed) { setCam(st.seed.pos, st.seed.dir); } }
  else if (k === 'f') { flipCam(); }
  else if (k === 'p') { saveShot(); }
  else if (k === ' ') { $('#flyBtn').click(); e.preventDefault(); }
  else if (k === 'i') { pitch(6); }
  else if (k === 'k') { pitch(-6); }
});
document.addEventListener('keyup', (e) => { held[e.key.toLowerCase()] = false; });

/* мышь */
let drag = null;
veCanvas.addEventListener('pointerdown', (e) => {
  veCanvas.setPointerCapture(e.pointerId);
  drag = { x: e.clientX, y: e.clientY, btn: e.button };
  veCanvas.classList.add('grabbing');
  e.preventDefault();
});
veCanvas.addEventListener('pointermove', (e) => {
  if (!drag) return;
  const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
  drag.x = e.clientX; drag.y = e.clientY;
  if (drag.btn === 2) {
    moveFwd(-dy * 0.5);
  } else {
    yaw(dx * 0.35);
    pitch(-dy * 0.35);
  }
  markTouch();
});
veCanvas.addEventListener('pointerup', (e) => {
  drag = null; veCanvas.classList.remove('grabbing');
});
veCanvas.addEventListener('contextmenu', (e) => e.preventDefault());
veCanvas.addEventListener('wheel', (e) => {
  e.preventDefault();
  const spd = parseInt($('#spdRange').value, 10) || 5;
  moveFwd(e.deltaY < 0 ? spd : -spd);
}, { passive: false });

/* пресеты */
const PRESETS = {
  bronch: { thr: -500, width: 200, dens: 0.60, fov: 65, inv: false },
  colon: { thr: -400, width: 250, dens: 0.50, fov: 75, inv: false },
  sinus: { thr: -400, width: 200, dens: 0.60, fov: 70, inv: false },
  angio: { thr: 160, width: 160, dens: 0.75, fov: 55, inv: false }
};
$$('.chip').forEach((ch) => ch.addEventListener('click', () => {
  const p = PRESETS[ch.dataset.preset]; if (!p) return;
  $$('.chip').forEach((c) => c.classList.toggle('on', c === ch));
  st.render.thr = p.thr; st.render.width = p.width; st.render.dens = p.dens; st.cam.fov = p.fov; st.render.inv = p.inv;
  $('#thrRange').value = p.thr; $('#thrVal').textContent = p.thr;
  $('#thrRange2').value = p.thr; $('#thrVal2').textContent = p.thr;
  $('#widRange').value = p.width; $('#widVal').textContent = p.width;
  $('#denRange').value = Math.round(p.dens * 100); $('#denVal').textContent = p.dens.toFixed(2);
  $('#fovRange').value = p.fov; $('#fovVal').textContent = p.fov;
  $('#invChk').checked = p.inv;
  st.dirty = true; markTouch();
}));

/* ошибки страницы уже собираются ранним обработчиком в index.html (window.__errs) */

/* отладка: программный ввод точки входа */
window.veApi = {
  seed: (ix, iy, iz, thr) => requestSeed(ix, iy, iz, thr == null ? st.render.thr : thr),
  state: () => st,
  setThr: (v) => { st.render.thr = v; st.dirty = true; },
  getCam: () => JSON.parse(JSON.stringify(st.cam)),
  render: (quick) => sendRender(!!quick),
  tick: () => tick(),
  key: (k) => document.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true })),
  moveFwd: moveFwd
};
