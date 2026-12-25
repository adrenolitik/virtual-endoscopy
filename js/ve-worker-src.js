/* Автогенерировано из js/ve-worker.js скриптом tools/sync-worker.py — не редактировать вручную. */
window.VE_WORKER_SRC = String.raw`'use strict';
/*
 * Виртуальная эндоскопия — воркер рендера.
 * Чистая реализация (перспективный ray casting по томографии), без кода сторонних программ.
 */

let V = null; // {nx, ny, nz, sx, sy, sz, data: Int16Array}

self.onmessage = function (ev) {
  const m = ev.data;
  try {
    if (m.cmd === 'volume') {
      V = m.volume;
      buildOccupancy(V);
      self.postMessage({ cmd: 'volume-ready', nx: V.nx, ny: V.ny, nz: V.nz });
    } else if (m.cmd === 'render') {
      const res = renderFrame(m);
      self.postMessage(res, [res.pixels.buffer]);
    } else if (m.cmd === 'seed') {
      const res = autoSeed(m);
      self.postMessage(res);
    }
  } catch (err) {
    self.postMessage({ cmd: 'error', message: String(err && err.stack || err) });
  }
};

/* ---------- сетка занятости (space leaping) ---------- */
const BS = 4;                     // блок 4×4×4 вокселя
let OCC = null;

function buildOccupancy(vol) {
  const gx = Math.ceil(vol.nx / BS), gy = Math.ceil(vol.ny / BS), gz = Math.ceil(vol.nz / BS);
  const max = new Int16Array(gx * gy * gz);
  max.fill(-32768);
  const nx = vol.nx, ny = vol.ny, d = vol.data;
  for (let z = 0; z < vol.nz; z++) {
    const bz = (z / BS) | 0;
    for (let y = 0; y < ny; y++) {
      const by = (y / BS) | 0;
      let row = (z * ny + y) * nx;
      for (let x = 0; x < nx; x++) {
        const gi = (bz * gy + by) * gx + ((x / BS) | 0);
        const v = d[row + x];
        if (v > max[gi]) max[gi] = v;
      }
    }
  }
  OCC = { gx: gx, gy: gy, gz: gz, max: max };
}

/* ---------- трилинейная выборка, координаты в мм ---------- */
function makeSampler(V) {
  const nx = V.nx, ny = V.ny, nz = V.nz;
  const sx = V.sx, sy = V.sy, sz = V.sz;
  const data = V.data;
  const nx1 = nx - 1, ny1 = ny - 1, nz1 = nz - 1;
  return function hu(x, y, z) {
    const fx = x / sx, fy = y / sy, fz = z / sz;
    if (fx < 0 || fy < 0 || fz < 0 || fx > nx1 || fy > ny1 || fz > nz1) return -1024;
    const x0 = fx | 0, y0 = fy | 0, z0 = fz | 0;
    const x1 = x0 < nx1 ? x0 + 1 : nx1;
    const y1 = y0 < ny1 ? y0 + 1 : ny1;
    const z1 = z0 < nz1 ? z0 + 1 : nz1;
    const tx = fx - x0, ty = fy - y0, tz = fz - z0;
    const base = z0 * ny * nx;
    const base1 = z1 * ny * nx;
    const i00 = base + y0 * nx, i01 = base + y1 * nx;
    const j00 = base1 + y0 * nx, j01 = base1 + y1 * nx;
    const v000 = data[i00 + x0], v001 = data[i00 + x1];
    const v010 = data[i01 + x0], v011 = data[i01 + x1];
    const v100 = data[j00 + x0], v101 = data[j00 + x1];
    const v110 = data[j01 + x0], v111 = data[j01 + x1];
    const a0 = v000 + (v001 - v000) * tx;
    const a1 = v010 + (v011 - v010) * tx;
    const a2 = v100 + (v101 - v100) * tx;
    const a3 = v110 + (v111 - v110) * tx;
    const b0 = a0 + (a1 - a0) * ty;
    const b1 = a2 + (a3 - a2) * ty;
    return b0 + (b1 - b0) * tz;
  };
}

/* ---------- цвет и прозрачность ---------- */
function makeTransfer(thr, width, dens, invert) {
  const lo = thr - width * 0.5;
  const inv = 1 / Math.max(1e-6, width);
  // палитра «ткань»: низкая плотность — тёмно-красная, средняя — розовая, высокая — кость
  const C0 = [150, 60, 55], C1 = [225, 145, 130], C2 = [246, 240, 224];
  function alphaOf(h) {
    const t = invert ? (thr + width * 0.5 - h) * inv : (h - lo) * inv;
    if (t <= 0) return 0;
    const s = t >= 1 ? 1 : t * t * (3 - 2 * t);
    return s * dens;
  }
  function colorOf(h) {
    let t = (h - thr) / (width * 4 + 200);
    if (t < 0) t = 0; else if (t > 1) t = 1;
    if (t < 0.5) {
      const k = t * 2;
      return [C0[0] + (C1[0] - C0[0]) * k, C0[1] + (C1[1] - C0[1]) * k, C0[2] + (C1[2] - C0[2]) * k];
    }
    const k = (t - 0.5) * 2;
    return [C1[0] + (C2[0] - C1[0]) * k, C1[1] + (C2[1] - C1[1]) * k, C1[2] + (C2[2] - C1[2]) * k];
  }
  return { alphaOf: alphaOf, colorOf: colorOf };
}

/* ---------- перспективный ray casting ---------- */
/* Таблицы HU: 1 запись = 4 HU, диапазон -1024..4096 (1280 записей) */
const LUT_LO = -1024, LUT_SHIFT = 2, LUT_N = 1280;
let LUT_A = null, LUT_R = null, LUT_G = null, LUT_B = null;

function buildLuts(thr, width, dens, invert) {
  if (!LUT_A) {
    LUT_A = new Float32Array(LUT_N);
    LUT_R = new Uint8Array(LUT_N);
    LUT_G = new Uint8Array(LUT_N);
    LUT_B = new Uint8Array(LUT_N);
  }
  const tr = makeTransfer(thr, width, dens, invert);
  for (let i = 0; i < LUT_N; i++) {
    const h = LUT_LO + (i << LUT_SHIFT);
    LUT_A[i] = tr.alphaOf(h);
    const c = tr.colorOf(h);
    LUT_R[i] = c[0] > 255 ? 255 : c[0] < 0 ? 0 : c[0];
    LUT_G[i] = c[1] > 255 ? 255 : c[1] < 0 ? 0 : c[1];
    LUT_B[i] = c[2] > 255 ? 255 : c[2] < 0 ? 0 : c[2];
  }
}

function renderFrame(m) {
  const W = m.W | 0, H = m.H | 0;
  const p = m.params;
  const out = new Uint8ClampedArray(W * H * 4);

  let fx = p.dx, fy = p.dy, fz = p.dz;
  let nn = Math.sqrt(fx * fx + fy * fy + fz * fz) || 1;
  fx /= nn; fy /= nn; fz /= nn;
  let rx = fy * p.uz - fz * p.uy, ry = fz * p.ux - fx * p.uz, rz = fx * p.uy - fy * p.ux;
  nn = Math.sqrt(rx * rx + ry * ry + rz * rz);
  if (nn < 1e-6) { rx = 1; ry = 0; rz = 0; nn = 1; }
  rx /= nn; ry /= nn; rz /= nn;
  const ux2 = ry * fz - rz * fy, uy2 = rz * fx - rx * fz, uz2 = rx * fy - ry * fx;

  const tanHalf = Math.tan((p.fov * Math.PI) / 360);
  const aspect = W / H;

  // объём — локальные копии (быстрее, чем обращения к V внутри цикла)
  const nx = V.nx, ny = V.ny, nz = V.nz;
  const sx = V.sx, sy = V.sy, sz = V.sz;
  const nx1 = nx - 1, ny1 = ny - 1, nz1 = nz - 1;
  const data = V.data;
  const invSx = 1 / sx, invSy = 1 / sy, invSz = 1 / sz;
  const exMax = nx1 * sx, eyMax = ny1 * sy, ezMax = nz1 * sz;

  const step = p.step;
  const bgR = (p.bg || [6, 8, 12])[0], bgG = (p.bg || [6, 8, 12])[1], bgB = (p.bg || [6, 8, 12])[2];
  const doShade = !!p.shading;
  const ambient = p.ambient == null ? 0.38 : p.ambient;
  const light = p.light || [0.45, -0.55, 0.70];
  const lx = light[0], ly = light[1], lz = light[2];
  const dens = p.density || 0.55;
  const thrLo = p.thr - p.width * 0.5;

  // сетка занятости
  const occ = OCC || null;
  const occMax = occ ? occ.max : null, ogx = occ ? occ.gx : 0, ogy = occ ? occ.gy : 0;
  const gxmm = BS * sx, gymm = BS * sy, gzmm = BS * sz;

  buildLuts(p.thr, p.width, p.dens, !!p.invert);
  const lutA = LUT_A, lutR = LUT_R, lutG = LUT_G, lutB = LUT_B;

  const diag = Math.sqrt(exMax * exMax + eyMax * eyMax + ezMax * ezMax);
  const maxT = diag * 2.2;

  const px0 = p.px, py0 = p.py, pz0 = p.pz;

  // трилинейная выборка HU (мм) — локальная функция, движок её инлайнит
  function HU(x, y, z) {
    const fxv = x * invSx, fyv = y * invSy, fzv = z * invSz;
    if (fxv < 0 || fyv < 0 || fzv < 0 || fxv > nx1 || fyv > ny1 || fzv > nz1) return -1024;
    const x0 = fxv | 0, y0 = fyv | 0, z0 = fzv | 0;
    const x1 = x0 < nx1 ? x0 + 1 : nx1;
    const y1 = y0 < ny1 ? y0 + 1 : ny1;
    const z1 = z0 < nz1 ? z0 + 1 : nz1;
    const tx = fxv - x0, ty = fyv - y0, tz = fzv - z0;
    const i00 = z0 * nx * ny + y0 * nx, i01 = i00 + nx;
    const j00 = z1 * nx * ny + y0 * nx, j01 = j00 + nx;
    const a0 = data[i00 + x0] + (data[i00 + x1] - data[i00 + x0]) * tx;
    const a1 = data[i01 + x0] + (data[i01 + x1] - data[i01 + x0]) * tx;
    const a2 = data[j00 + x0] + (data[j00 + x1] - data[j00 + x0]) * tx;
    const a3 = data[j01 + x0] + (data[j01 + x1] - data[j01 + x0]) * tx;
    const b0 = a0 + (a1 - a0) * ty;
    const b1 = a2 + (a3 - a2) * ty;
    return b0 + (b1 - b0) * tz;
  }

  const ex = sx * 0.6, ey = sy * 0.6, ez = sz * 0.6;
  const stepMax = step * 2.5;

  for (let y = 0; y < H; y++) {
    const vy = (1 - ((y + 0.5) / H) * 2) * tanHalf;
    for (let x = 0; x < W; x++) {
      const vx = (((x + 0.5) / W) * 2 - 1) * tanHalf * aspect;
      let dx = fx + rx * vx + ux2 * vy;
      let dy = fy + ry * vx + uy2 * vy;
      let dz = fz + rz * vx + uz2 * vy;
      const dn = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1;
      dx /= dn; dy /= dn; dz /= dn;

      const o = (y * W + x) * 4;

      // пересечение с объёмом (slab method)
      let t0 = 0, t1 = maxT, ok = true;
      if (dx > 1e-9 || dx < -1e-9) {
        let ta = (0 - px0) / dx, tb = (exMax - px0) / dx;
        if (ta > tb) { const tt = ta; ta = tb; tb = tt; }
        if (ta > t0) t0 = ta;
        if (tb < t1) t1 = tb;
      } else if (px0 < 0 || px0 > exMax) ok = false;
      if (ok) {
        if (dy > 1e-9 || dy < -1e-9) {
          let ta = (0 - py0) / dy, tb = (eyMax - py0) / dy;
          if (ta > tb) { const tt = ta; ta = tb; tb = tt; }
          if (ta > t0) t0 = ta;
          if (tb < t1) t1 = tb;
        } else if (py0 < 0 || py0 > eyMax) ok = false;
      }
      if (ok) {
        if (dz > 1e-9 || dz < -1e-9) {
          let ta = (0 - pz0) / dz, tb = (ezMax - pz0) / dz;
          if (ta > tb) { const tt = ta; ta = tb; tb = tt; }
          if (ta > t0) t0 = ta;
          if (tb < t1) t1 = tb;
        } else if (pz0 < 0 || pz0 > ezMax) ok = false;
      }
      if (t1 <= t0) ok = false;
      if (!ok) {
        out[o] = bgR; out[o + 1] = bgG; out[o + 2] = bgB; out[o + 3] = 255;
        continue;
      }

      let t = t0, A = 0, cr = 0, cg = 0, cb = 0, st = step;
      while (t < t1) {
        const pxv = px0 + dx * t, pyv = py0 + dy * t, pzv = pz0 + dz * t;

        // space leaping по прозрачным блокам
        if (occMax) {
          const bxi = ((pxv * invSx) | 0) >> 2, byi = ((pyv * invSy) | 0) >> 2, bzi = ((pzv * invSz) | 0) >> 2;
          if (occMax[(bzi * ogy + byi) * ogx + bxi] < thrLo) {
            let te = 1e9;
            if (dx > 1e-9) { const v = ((bxi + 1) * gxmm - pxv) / dx; if (v < te) te = v; }
            else if (dx < -1e-9) { const v = (bxi * gxmm - pxv) / dx; if (v < te) te = v; }
            if (dy > 1e-9) { const v = ((byi + 1) * gymm - pyv) / dy; if (v < te) te = v; }
            else if (dy < -1e-9) { const v = (byi * gymm - pyv) / dy; if (v < te) te = v; }
            if (dz > 1e-9) { const v = ((bzi + 1) * gzmm - pzv) / dz; if (v < te) te = v; }
            else if (dz < -1e-9) { const v = (bzi * gzmm - pzv) / dz; if (v < te) te = v; }
            if (!(te > 0) || te >= 1e9) te = st;
            t += te + 1e-3;
            continue;
          }
        }

        const h = HU(pxv, pyv, pzv);
        if (h < thrLo) {
          // пусто — шагаем крупнее (адаптивный шаг)
          st = st * 1.6 < stepMax ? st * 1.6 : stepMax;
          t += st;
          continue;
        }

        let li = (h - LUT_LO) >> LUT_SHIFT | 0;
        if (li < 0) li = 0; else if (li >= LUT_N) li = LUT_N - 1;
        const a = lutA[li];
        if (a <= 0) { st = step; t += st; continue; }

        let sh = 1;
        if (doShade) {
          const nxv = HU(pxv + ex, pyv, pzv) - HU(pxv - ex, pyv, pzv);
          const nyv = HU(pxv, pyv + ey, pzv) - HU(pxv, pyv - ey, pzv);
          const nzv = HU(pxv, pyv, pzv + ez) - HU(pxv, pyv, pzv - ez);
          const nl2 = nxv * nxv + nyv * nyv + nzv * nzv;
          if (nl2 > 1e-6) {
            const ndl = -(nxv * lx + nyv * ly + nzv * lz) / Math.sqrt(nl2);
            sh = ambient + (1 - ambient) * (ndl > 0 ? ndl : 0);
            if (sh > 1.35) sh = 1.35;
          }
        }

        let as = a * st * dens;
        if (as > 0.9) as = 0.9;
        const wgt = (1 - A) * as;
        cr += wgt * lutR[li] * sh;
        cg += wgt * lutG[li] * sh;
        cb += wgt * lutB[li] * sh;
        A += wgt;
        if (A > 0.995) break;
        st = step;               // снова мелкий шаг у стенки
        t += st;
      }

      out[o] = cr + (1 - A) * bgR;
      out[o + 1] = cg + (1 - A) * bgG;
      out[o + 2] = cb + (1 - A) * bgB;
      out[o + 3] = 255;
    }
  }

  return { cmd: 'frame', id: m.id, W: W, H: H, pixels: out, ms: m.t0 ? (Date.now() - m.t0) : 0 };
}

/* ---------- авто-вход в просвет: BFS + дистанционная карта + PCA ---------- */
function autoSeed(m) {
  const { ix, iy, iz, thr } = m;
  const nx = V.nx, ny = V.ny, nz = V.nz;
  const data = V.data;
  const total = nx * ny * nz;
  const idx = (iz * ny + iy) * nx + ix;

  if (data[idx] >= thr) {
    return { cmd: 'seedResult', ok: false, message: 'Точка не в просвете: HU=' + Math.round(data[idx]) + ', нужно ниже порога ' + Math.round(thr) };
  }

  const comp = new Uint8Array(total);
  const q = new Int32Array(total);
  const depth = new Int32Array(total);   // геодезическая (BFS) глубина от точки ввода
  let qh = 0, qt = 0;
  comp[idx] = 1; q[qt++] = idx;

  const nxS = nx, nzS = nx * ny;
  while (qh < qt) {
    const cur = q[qh++];
    const cx = cur % nx;
    const cy = ((cur / nx) | 0) % ny;
    const cz = (cur / nzS) | 0;

    const nd = depth[cur] + 1;
    if (cx > 0) { const k = cur - 1; if (!comp[k] && data[k] < thr) { comp[k] = 1; depth[k] = nd; q[qt++] = k; } }
    if (cx < nx - 1) { const k = cur + 1; if (!comp[k] && data[k] < thr) { comp[k] = 1; depth[k] = nd; q[qt++] = k; } }
    if (cy > 0) { const k = cur - nx; if (!comp[k] && data[k] < thr) { comp[k] = 1; depth[k] = nd; q[qt++] = k; } }
    if (cy < ny - 1) { const k = cur + nx; if (!comp[k] && data[k] < thr) { comp[k] = 1; depth[k] = nd; q[qt++] = k; } }
    if (cz > 0) { const k = cur - nzS; if (!comp[k] && data[k] < thr) { comp[k] = 1; depth[k] = nd; q[qt++] = k; } }
    if (cz < nz - 1) { const k = cur + nzS; if (!comp[k] && data[k] < thr) { comp[k] = 1; depth[k] = nd; q[qt++] = k; } }
  }
  const compCount = qt;

  // дистанция до стенки: многоисточниковый BFS от границы компоненты
  const dist = new Uint16Array(total);
  let qh2 = 0, qt2 = 0;
  const q2 = new Int32Array(compCount);
  for (let i = 0; i < compCount; i++) {
    const cur = q[i];
    const cx = cur % nx, cy = ((cur / nx) | 0) % ny, cz = (cur / nxS0(nx)) | 0;
    let edge = false;
    if (cx === 0 || cx === nx - 1 || cy === 0 || cy === ny - 1 || cz === 0 || cz === nz - 1) edge = true;
    else if (!comp[cur - 1] || !comp[cur + 1] || !comp[cur - nx] || !comp[cur + nx] || !comp[cur - nzS] || !comp[cur + nzS]) edge = true;
    if (edge) { dist[cur] = 1; q2[qt2++] = cur; }
  }
  let level = 1;
  while (qh2 < qt2) {
    const layerEnd = qt2;
    while (qh2 < layerEnd) {
      const cur = q2[qh2++];
      const cx = cur % nx, cy = ((cur / nx) | 0) % ny, cz = (cur / nxS0(nx)) | 0;
      const nd = level + 1;
      if (cx > 0) { const k = cur - 1; if (comp[k] && dist[k] === 0) { dist[k] = nd; q2[qt2++] = k; } }
      if (cx < nx - 1) { const k = cur + 1; if (comp[k] && dist[k] === 0) { dist[k] = nd; q2[qt2++] = k; } }
      if (cy > 0) { const k = cur - nx; if (comp[k] && dist[k] === 0) { dist[k] = nd; q2[qt2++] = k; } }
      if (cy < ny - 1) { const k = cur + nx; if (comp[k] && dist[k] === 0) { dist[k] = nd; q2[qt2++] = k; } }
      if (cz > 0) { const k = cur - nzS; if (comp[k] && dist[k] === 0) { dist[k] = nd; q2[qt2++] = k; } }
      if (cz < nz - 1) { const k = cur + nzS; if (comp[k] && dist[k] === 0) { dist[k] = nd; q2[qt2++] = k; } }
    }
    level++;
  }

  // центр просвета: максимум дистанционной карты рядом с точкой ввода
  // (геодезически близко — чтобы не уехать в лёгкое или соседний орган)
  const R_MM = 8;
  const rxw = Math.max(3, Math.round(R_MM / V.sx));
  const ryw = Math.max(3, Math.round(R_MM / V.sy));
  const rzw = Math.max(3, Math.round(R_MM / V.sz));
  const DEPTH_MAX = 14;   // геодезический шаг ≤ 14 вокселей — не уехать в соседнюю полость (лёгкое)
  let best = idx, bestD = 0;
  for (let i = 0; i < compCount; i++) {
    const cur = q[i];
    if (depth[cur] > DEPTH_MAX) break;   // очередь BFS упорядочена по глубине
    const cx = cur % nx, cy = ((cur / nx) | 0) % ny, cz = (cur / nzS) | 0;
    if (Math.abs(cx - ix) > rxw || Math.abs(cy - iy) > ryw || Math.abs(cz - iz) > rzw) continue;
    const d = dist[cur];
    if (d > bestD) { bestD = d; best = cur; }
  }
  if (bestD === 0) { best = idx; bestD = Math.max(1, dist[idx]); }

  const bx = best % nx, by = ((best / nx) | 0) % ny, bz = (best / nzS) | 0;

  // --- уточнение центра и оси: локальный BFS от найденной точки ---
  // (обычный центроид по срезу «утаскивает» в соседнюю воздушную полость за тонкой стенкой,
  //  поэтому берём только воксели, достижимые по воздуху за ≤ 10 шагов от центра просвета)
  const seen = new Uint8Array(total);
  const q3 = new Int32Array(600000);
  let q3h = 0, q3t = 0;
  const ld = new Map(); // индекс -> глубина (мало записей)
  seen[best] = 1; q3[q3t++] = best; ld.set(best, 0);
  const DEPTH_LOCAL = 34;   // хватает, чтобы пройти по просвету ~25 мм вниз и вверх
  while (q3h < q3t) {
    const cur = q3[q3h++];
    const dcur = ld.get(cur);
    if (dcur >= DEPTH_LOCAL) continue;
    const cx = cur % nx, cy = ((cur / nx) | 0) % ny, cz = (cur / nzS) | 0;
    // важно: идём только по воздуху (comp), иначе BFS зальёт весь объём шаром и центроид станет тривиальным
    const push = (k) => { if (!seen[k] && comp[k]) { seen[k] = 1; ld.set(k, dcur + 1); q3[q3t++] = k; } };
    if (cx > 0) push(cur - 1);
    if (cx < nx - 1) push(cur + 1);
    if (cy > 0) push(cur - nx);
    if (cy < ny - 1) push(cur + nx);
    if (cz > 0) push(cur - nzS);
    if (cz < nz - 1) push(cur + nzS);
  }

  const zwin = Math.min(14, Math.max(3, Math.round(12 / V.sz)));   // ±12 срезов ≈ ±19 мм
  const zlo = Math.max(0, bz - zwin), zhi = Math.min(nz - 1, bz + zwin);
  const nsl = zhi - zlo + 1;
  const sumX = new Float64Array(nsl), sumY = new Float64Array(nsl), cntZ = new Int32Array(nsl);
  for (let i = 0; i < q3t; i++) {
    const cur = q3[i];
    const cz = (cur / nzS) | 0;
    if (cz < zlo || cz > zhi) continue;
    const k = cz - zlo;
    sumX[k] += cur % nx; sumY[k] += ((cur / nx) | 0) % ny; cntZ[k]++;
  }
  const ctr = (k) => (cntZ[k] > 0 ? [sumX[k] / cntZ[k], sumY[k] / cntZ[k]] : null);

  let cx0 = bx, cy0 = by;
  const c0 = ctr(bz - zlo);
  if (c0) { cx0 = c0[0]; cy0 = c0[1]; }

  // направление оси: линейная регрессия центров по срезам (крайние срезы BFS дают
  // «тонкую корку» у оси и смещают оценку, поэтому берём срезы с достаточным числом вокселей)
  let vx = 0, vy = 0, vz = -1;
  let maxCnt = 0, kHi = -1, kLo = -1;
  for (let k = 0; k < nsl; k++) { if (cntZ[k] > maxCnt) maxCnt = cntZ[k]; if (cntZ[k] > 3) { if (kHi < 0) kHi = k; kLo = k; } }
  let dbgA = null, dbgB = null;
  if (maxCnt > 0 && kLo > kHi) {
    const thr = Math.max(6, maxCnt * 0.35);
    let n = 0, sz = 0, sxsum = 0, sysum = 0, szz = 0, szx = 0, szy = 0;
    for (let k = 0; k < nsl; k++) {
      if (cntZ[k] < thr) continue;
      const c = ctr(k);
      const zv = k - (bz - zlo);         // относительный индекс среза
      n++; sz += zv; sxsum += c[0]; sysum += c[1];
      szz += zv * zv; szx += zv * c[0]; szy += zv * c[1];
    }
    if (n >= 3) {
      const den = n * szz - sz * sz;
      if (Math.abs(den) > 1e-9) {
        const bx_ = (n * szx - sz * sxsum) / den;   // dx/dslice
        const by_ = (n * szy - sz * sysum) / den;   // dy/dslice
        // «вниз по просвету» = к уменьшению индекса среза
        const dxv = -bx_ * V.sx, dyv = -by_ * V.sy, dzv = -V.sz;
        const ln = Math.sqrt(dxv * dxv + dyv * dyv + dzv * dzv);
        if (ln > 1e-6) { vx = dxv / ln; vy = dyv / ln; vz = dzv / ln; }
        dbgA = { n: n, bx: bx_, by: by_ };
      }
    }
  }

  const sx = V.sx, sy = V.sy, sz = V.sz;
  const diameter = 2 * bestD * Math.min(sx, sy, sz);

  return {
    cmd: 'seedResult', ok: true,
    pos: [(cx0 + 0.5) * sx, (cy0 + 0.5) * sy, (bz + 0.5) * sz],
    dir: [vx, vy, vz],
    voxel: [Math.round(cx0), Math.round(cy0), bz],
    diameterMm: diameter,
    componentVoxels: compCount,
    lumenRadiusVoxels: bestD,
    dbg: { kHi: zlo + kHi, kLo: zlo + kLo, a: dbgA, b: dbgB, localCount: q3t }
  };
}

// вспомогательная: nx*ny
function nxS0(nx) { return V.nx * V.ny; }
`;
