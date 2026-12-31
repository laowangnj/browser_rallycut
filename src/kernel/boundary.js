// 方向性边界与球场解析：逐行移植 rallycut/boundary.py。

import {
  FPS, clip, percentile, median, meanRange, maxRange, minRange, sumRange,
  groups, flatnonzeroRange, pyRound, roundHalfEven, maxWithInitial, minWithInitial,
} from './num.js';

// ---------- 小工具 ----------
export function rmean(x, w) {
  const n = x.length;
  if (w <= 1 || n === 0) return Float64Array.from(x);
  const pl = Math.floor(w / 2);
  const out = new Float64Array(n);
  const inv = 1 / w;
  for (let i = 0; i < n; i++) {
    let s = 0;
    for (let t = 0; t < w; t++) {
      let j = i + t - pl;
      if (j < 0) j = 0; else if (j >= n) j = n - 1;
      s += x[j];
    }
    out[i] = s * inv;
  }
  return out;
}

export function rmax(x, w) {
  const n = x.length;
  if (w <= 1 || n === 0) return Float64Array.from(x);
  const pl = Math.floor(w / 2);
  const out = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    let m = -Infinity;
    for (let t = 0; t < w; t++) {
      let j = i + t - pl;
      if (j < 0) j = 0; else if (j >= n) j = n - 1;
      const v = x[j];
      if (v > m) m = v;
    }
    out[i] = m;
  }
  return out;
}

export function quietWindows(impacts) {
  const radius = 15 * FPS;
  const mx = rmax(impacts, 2 * radius + 1);
  const out = new Uint8Array(mx.length);
  for (let i = 0; i < mx.length; i++) out[i] = mx[i] <= 0.65 ? 1 : 0;
  return out;
}

function pastMean(x, w) {
  const n = x.length;
  const out = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    let s = 0;
    for (let t = 0; t < w; t++) {
      let j = i - (w - 1) + t;
      if (j < 0) j = 0;
      s += x[j];
    }
    out[i] = s / w;
  }
  return out;
}

function futureMean(x, w) {
  const n = x.length;
  const out = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    let s = 0;
    for (let t = 0; t < w; t++) {
      let j = i + t;
      if (j >= n) j = n - 1;
      s += x[j];
    }
    out[i] = s / w;
  }
  return out;
}

function normV(x, floor = 0.35) {
  const n = x.length;
  const p95 = n ? Math.max(percentile(x, 95), floor) : floor;
  const out = new Float64Array(n);
  for (let i = 0; i < n; i++) out[i] = clip(x[i] / p95, 0.0, 1.5);
  return out;
}

export function medianRange(arr, lo, hi) {
  const n = hi - lo;
  if (n <= 0) return NaN;
  const tmp = new Float64Array(n);
  for (let i = 0; i < n; i++) tmp[i] = arr[lo + i];
  return median(tmp);
}

function countGreater(arr, lo, hi, th) {
  let c = 0;
  for (let i = lo; i < hi; i++) if (arr[i] > th) c++;
  return c;
}

// ---------- 座位 / 球场解析 ----------
export function staticSeats(frames) {
  const n = frames.length;
  if (n < 200) return [];
  const grid16 = new Map();
  const grid48 = new Map();
  for (let fi = 0; fi < n; fi++) {
    const frame = frames[fi];
    const s16 = new Set();
    const s48 = new Set();
    for (let r = 0; r < frame.length; r++) {
      const row = frame[r];
      const x = row[0], y = row[1], h = row[3];
      if (!(h > 25 && h < 340 && x > 85 && x < 555 && y > 170 && y < 480)) continue;
      const k16 = Math.floor(x / 16) + ',' + Math.floor(y / 16);
      if (!s16.has(k16)) {
        s16.add(k16);
        grid16.set(k16, (grid16.get(k16) || 0) + 1);
      }
      if (y >= 410) {
        for (const dx of [0, 24]) {
          for (const dy of [0, 16]) {
            const key = Math.floor((x + dx) / 48) + ',' + Math.floor((y + dy) / 32) + ',' + dx + ',' + dy;
            if (!s48.has(key)) {
              s48.add(key);
              grid48.set(key, (grid48.get(key) || 0) + 1);
            }
          }
        }
      }
    }
  }
  const seats = [];
  for (const [key, cnt] of grid16) {
    if (cnt >= 0.45 * n) {
      const [gx, gy] = key.split(',').map(Number);
      seats.push([gx * 16 + 8.0, gy * 16 + 8.0, 14.0]);
    }
  }
  for (const [key, cnt] of grid48) {
    if (cnt >= 0.50 * n) {
      const [gx, gy, dx, dy] = key.split(',').map(Number);
      seats.push([gx * 48 + 24.0 - dx, gy * 32 + 16.0 - dy, 26.0]);
    }
  }
  return seats;
}

export function onSeat(x, y, seats) {
  for (const [sx, sy, sr] of seats) {
    if (Math.abs(x - sx) <= sr && Math.abs(y - sy) <= sr) return true;
  }
  return false;
}

const px = (p, k) => p[3 * k];
const py = (p, k) => p[3 * k + 1];
const pc = (p, k) => p[3 * k + 2];

export function parseCourt(frames, isFixedCam) {
  const n = frames.length;
  const seats = isFixedCam ? staticSeats(frames) : [];
  const preHs = [];
  for (let fi = 0; fi < n; fi++) {
    let bestH = 0.0;
    for (const row of frames[fi]) {
      const x = row[0], y = row[1], h = row[3];
      if (h > 32 && h < 390 && x > 85 && x < 555 && y > 170 && y < 480 && h > bestH) bestH = h;
    }
    if (bestH > 0) preHs.push(bestH);
  }
  const closeBaseline = isFixedCam && preHs.length >= 50 && median(preHs) >= 225.0;
  const preMedH = preHs.length ? median(preHs) : 100.0;

  const parsed = new Array(n);
  const edgeHeight = new Float64Array(n);
  const pickupBow = new Float64Array(n);
  const topHs = [];

  for (let fi = 0; fi < n; fi++) {
    const frame = frames[fi];
    const cands = [];
    for (let r = 0; r < frame.length; r++) {
      const row = frame[r];
      const x = row[0], y = row[1], h = row[3];
      if (!(h > 32 && h < 390 && y > 170 && y < 480)) continue;
      const inX = (x > 85 && x < 555) || (closeBaseline && x > 20 && x < 620 && h >= 0.65 * preMedH);
      if (!inX) {
        if ((x > 15 && x <= 85) || (x >= 555 && x < 625)) edgeHeight[fi] = Math.max(edgeHeight[fi], h);
        continue;
      }
      if (seats.length && onSeat(x, y, seats)) continue;
      const p = row.subarray(5);
      if (Math.min(pc(p, 11) + pc(p, 12), pc(p, 15) + pc(p, 16)) < 2 * 0.42) continue;
      const shY = (py(p, 5) + py(p, 6)) * 0.5;
      const hipX = (px(p, 11) + px(p, 12)) * 0.5, hipY = (py(p, 11) + py(p, 12)) * 0.5;
      const knY = (py(p, 13) + py(p, 14)) * 0.5;
      const ftY = (py(p, 15) + py(p, 16)) * 0.5;
      const torso = hipY - shY;
      if (ftY < hipY + 0.2 * h) continue;
      let armsH = null;
      for (const i of [9, 10]) {
        if (pc(p, i) > 0.4) {
          const v = (py(p, i - 4) - py(p, i)) / h;
          if (armsH === null || v > armsH) armsH = v;
        }
      }
      if (armsH === null) armsH = -0.3;
      let lowWH = null;
      for (const wi of [9, 10]) {
        if (pc(p, wi) > 0.35) {
          const v = (py(p, wi) - hipY) / h;
          if (lowWH === null || v > lowWH) lowWH = v;
        }
      }
      if (lowWH === null) lowWH = -0.5;
      if (torso < 0.23 * h && lowWH > 0.08 && armsH < -0.15) pickupBow[fi] = 1.0;
      if (torso < 0.10 * h) continue;
      if (torso > 0.41 * h && (knY - hipY) < 0.08 * h && (ftY - hipY) < 0.68 * torso) continue;
      const sz = Math.max(0.82 * h, 1.17 * (ftY - shY));
      cands.push({ sz, hip: [hipX, hipY], p });
    }
    cands.sort((a, b) => b.sz - a.sz);
    if (cands.length) topHs.push(cands[0].sz);
    parsed[fi] = cands;
  }

  const medH = topHs.length ? median(topHs) : 100.0;
  const hCap = isFixedCam && topHs.length >= 50 ? 1.55 * medH : 1e9;
  for (let i = 0; i < n; i++) parsed[i] = parsed[i].filter((c) => c.sz <= hCap).slice(0, 4);
  return { players: parsed, median_height: medH, edge_height: edgeHeight, pickup_bow: pickupBow };
}

// ---------- 边界概率 ----------
const START_COEF = [
  1.12011, 1.99088, 1.39771, -1.87312, -0.53699, 0.57367, 0.86279,
  1.56686, -1.34082, 0.21830, 0.53808, 0.07962, -0.09624, -0.59305,
  0.57651, 0.22491, 2.34479, -0.00463, 1.11247,
];
const START_BIAS = -2.48660;
const END_COEF = [
  0.88682, 1.63550, 1.07471, -2.02092, -0.40939, 0.56541, 0.69990,
  1.66203, -1.03723, -0.13766, 0.37875, 0.15249, -0.00486, -0.66853,
  0.53458, 0.18819, 2.57693, 0.03554, 2.78107,
];
const END_BIAS = -2.88166;

export function analyzeBoundaries(frames, impacts, opts = {}) {
  const {
    is_fixed_cam: isFixedCam = true,
    cut_frames: cutFrames = [],
    return_still: returnStill = false,
    court: courtIn = null,
    quiet_mask: quietIn = null,
  } = opts;
  const n = frames.length;
  if (n === 0) {
    const z = new Float64Array(0);
    return returnStill ? [z, z, z, z, z, z, z] : [z, z, z, z, z, z];
  }
  const cutSet = new Set(cutFrames);
  const court = courtIn || parseCourt(frames, isFixedCam);
  const medH = court.median_height;
  const edgeAct = new Float64Array(n);
  for (let i = 0; i < n; i++) edgeAct[i] = court.edge_height[i] > 75 ? 1 : 0;
  const pickupBow = court.pickup_bow;

  let prev = [];
  let nextId = 0;
  const byTid = new Map();
  const perFrame = new Array(n);
  const rawClean = new Float64Array(n);
  const nearAct = new Float64Array(n);
  const farAct = new Float64Array(n);

  for (let fi = 0; fi < n; fi++) {
    const valid = court.players[fi];
    if (cutSet.size && cutSet.has(fi)) prev = [];
    const pairs = [];
    for (let ci = 0; ci < valid.length; ci++) {
      const c = valid[ci];
      for (let pi = 0; pi < prev.length; pi++) {
        const pr = prev[pi];
        const d = Math.hypot(pr.hip[0] - c.hip[0], pr.hip[1] - c.hip[1]) / c.sz + 0.18 * Math.abs(pr.sz / c.sz - 1);
        if (d < 0.90) pairs.push([d, ci, pi]);
      }
    }
    pairs.sort((a, b) => (a[0] - b[0]) || (a[1] - b[1]) || (a[2] - b[2]));
    const uc = new Set(), up = new Set(), matched = new Map();
    for (const [, ci, pi] of pairs) {
      if (!uc.has(ci) && !up.has(pi)) {
        uc.add(ci);
        up.add(pi);
        matched.set(ci, pi);
      }
    }
    const cur = [];
    const finfo = [];
    const maxH = valid.length ? valid[0].sz : 0.0;
    const minR = valid.length === 2 ? 0.24 : 0.35;
    const scs = [];

    for (let ci = 0; ci < valid.length; ci++) {
      const { sz, hip, p } = valid[ci];
      const wide = Math.hypot(px(p, 15) - px(p, 16), py(p, 15) - py(p, 16)) / sz;
      const knees = Math.abs(px(p, 13) - px(p, 14)) / sz;
      let arms = null;
      for (const i of [9, 10]) {
        if (pc(p, i) > 0.4) {
          const v = (py(p, i - 4) - py(p, i)) / sz;
          if (arms === null || v > arms) arms = v;
        }
      }
      if (arms === null) arms = -0.3;
      let vel = [0, 0], sp = 0, acc = 0, vy = 0, w2d = 0, ankSp = 0;
      let tid;
      if (matched.has(ci)) {
        const pr = prev[matched.get(ci)];
        const oh = pr.sz, opos = pr.hip, op = pr.p;
        vel = [(hip[0] - opos[0]) / sz * FPS, (hip[1] - opos[1]) / sz * FPS];
        sp = Math.hypot(vel[0], vel[1]);
        vy = Math.abs(vel[1]);
        acc = Math.hypot(vel[0] - pr.vel[0], vel[1] - pr.vel[1]);
        let wmax = 0, wAny = false;
        for (const wi of [9, 10]) {
          if (pc(p, wi) > 0.4 && pc(op, wi) > 0.4) {
            const d = Math.hypot(
              (px(p, wi) - hip[0]) / sz - (px(op, wi) - opos[0]) / oh,
              (py(p, wi) - hip[1]) / sz - (py(op, wi) - opos[1]) / oh,
            ) * FPS;
            if (!wAny || d > wmax) wmax = d;
            wAny = true;
          }
        }
        w2d = wAny ? wmax : 0.0;
        let amax = 0, aAny = false;
        for (const ai of [15, 16]) {
          if (pc(p, ai) > 0.4 && pc(op, ai) > 0.4) {
            const d = Math.hypot(
              (px(p, ai) - hip[0]) / sz - (px(op, ai) - opos[0]) / oh,
              (py(p, ai) - hip[1]) / sz - (py(op, ai) - opos[1]) / oh,
            ) * FPS;
            if (!aAny || d > amax) amax = d;
            aAny = true;
          }
        }
        ankSp = aAny ? amax : 0.0;
        tid = pr.tid;
      } else {
        tid = nextId++;
      }
      cur.push({ tid, sz, hip, vel, p });
      if (sz >= minR * maxH) {
        const st = clip((wide + 0.65 * knees - 0.38) * 3, 0, 1);
        const sw = clip((arms + 0.1) * 3, 0, 1);
        const bu = clip((sp - 0.55) * 1.6, 0, 1);
        const sc = 0.65 * st + 0.22 * sw + 0.42 * bu;
        scs.push(sc);
        const rec = {
          tid, h: sz, hip, arms,
          sp: Math.min(sp, 4.0), acc: Math.min(acc, 4.0), v_y: Math.min(vy, 3.0),
          w2d: Math.min(w2d, 5.0), ank: Math.min(ankSp, 5.0), st, sw,
        };
        finfo.push(rec);
        if (!byTid.has(tid)) byTid.set(tid, []);
        byTid.get(tid).push([fi, rec]);
        const actV = 0.45 * st + 0.40 * sw + 0.45 * Math.min(acc, 2.5) / 2.5 + 0.30 * Math.min(w2d, 3.0) / 3.0;
        if (sz >= 0.72 * medH) nearAct[fi] = Math.max(nearAct[fi], actV);
        else farAct[fi] = Math.max(farAct[fi], actV);
      }
    }
    prev = cur;
    perFrame[fi] = finfo;
    scs.sort((a, b) => b - a);
    rawClean[fi] = (scs[0] || 0) + (scs[1] || 0);
  }

  // ---- 轨迹级特征 ----
  const tortS = new Float64Array(n);
  const walkS = new Float64Array(n);
  const frozenS = new Float64Array(n);
  const tidWalkStrict = new Set();
  const tidStillWin = new Set();
  let quietMask = quietIn;
  if (quietMask == null && isFixedCam) quietMask = quietWindows(impacts);

  for (const [tid, pts] of byTid) {
    const m = pts.length;
    if (m < 4) continue;
    const fis = new Float64Array(m);
    const hips = new Array(m);
    const hs = new Float64Array(m);
    const armsA = new Float64Array(m);
    const accsA = new Float64Array(m);
    const spsA = new Float64Array(m);
    const w2dA = new Float64Array(m);
    for (let k = 0; k < m; k++) {
      fis[k] = pts[k][0];
      hips[k] = pts[k][1].hip;
      hs[k] = pts[k][1].h;
      armsA[k] = pts[k][1].arms;
      accsA[k] = pts[k][1].acc;
      spsA[k] = pts[k][1].sp;
      w2dA[k] = pts[k][1].w2d;
    }
    for (let i = 0; i < m; i++) {
      const fi = fis[i];
      const loS = Math.max(0, i - 2), hiS = Math.min(m - 1, i + 2);
      if (hiS - loS >= 3 && fis[hiS] - fis[loS] <= (hiS - loS) + 2) {
        let mx = 0, my = 0;
        for (let k = loS; k <= hiS; k++) { mx += hips[k][0]; my += hips[k][1]; }
        const cnt = hiS - loS + 1;
        mx /= cnt; my /= cnt;
        let rad = 0;
        for (let k = loS; k <= hiS; k++) rad = Math.max(rad, Math.hypot(hips[k][0] - mx, hips[k][1] - my));
        const hMedS = medianRange(hs, loS, hiS + 1);
        if (rad < 0.16 * hMedS && maxRange(armsA, loS, hiS + 1) < -0.08) tidStillWin.add(tid + ',' + fi);
      }
      const lo = Math.max(0, i - 3), hi = Math.min(m - 1, i + 3);
      if (hi - lo >= 3 && fis[hi] - fis[lo] <= (hi - lo) + 2) {
        let plen = 0;
        for (let k = lo; k < hi; k++) plen += Math.hypot(hips[k + 1][0] - hips[k][0], hips[k + 1][1] - hips[k][1]);
        const disp = Math.hypot(hips[hi][0] - hips[lo][0], hips[hi][1] - hips[lo][1]);
        const hMed = medianRange(hs, lo, hi + 1);
        const excess = (plen - disp) / (hMed * Math.max(1, hi - lo) / FPS + 1e-6);
        if (excess > tortS[fi]) tortS[fi] = Math.min(excess, 3.0);
        const eff = disp / (plen + 1e-6);
        const ndisp = disp / (hMed + 1e-6);
        const medArms = medianRange(armsA, lo, hi + 1);
        const medAcc = medianRange(accsA, lo, hi + 1);
        const medSp = medianRange(spsA, lo, hi + 1);
        if (eff > 0.78 && ndisp > 0.30 && medArms < -0.10 && medAcc < 1.15 && medSp < 1.70) {
          walkS[fi] = Math.max(walkS[fi], eff);
        }
        const soloChase = quietMask != null && quietMask[fi] && perFrame[fi].length === 1 && medSp >= 1.25;
        if (
          eff > 0.80 && ndisp > 0.35 && medArms < -0.14 &&
          maxRange(armsA, lo, hi + 1) < -0.05 && medAcc < 1.05 && medSp < 1.65 && !soloChase
        ) {
          tidWalkStrict.add(tid + ',' + fi);
        }
      }
      const lo2 = Math.max(0, i - 4), hi2 = Math.min(m - 1, i + 4);
      if (
        hi2 - lo2 >= 7 && fis[hi2] - fis[lo2] <= (hi2 - lo2) + 2 &&
        maxRange(spsA, lo2, hi2 + 1) < 0.42 && maxRange(accsA, lo2, hi2 + 1) < 0.50 &&
        maxRange(w2dA, lo2, hi2 + 1) < 0.65 && maxRange(armsA, lo2, hi2 + 1) < -0.08
      ) {
        frozenS[fi] = 1.0;
      }
    }
  }

  const sp1 = new Float64Array(n), acc1 = new Float64Array(n), vy1 = new Float64Array(n);
  const st1 = new Float64Array(n), st2 = new Float64Array(n), sw1 = new Float64Array(n);
  const w2d1 = new Float64Array(n), ank1 = new Float64Array(n);
  const maxArms = new Float64Array(n).fill(-0.3);
  const walkOnly = new Float64Array(n), allWalk = new Float64Array(n);

  for (let fi = 0; fi < n; fi++) {
    const finfo = perFrame[fi];
    if (!finfo.length) continue;
    let msp = -Infinity, macc = -Infinity, mvy = -Infinity, msw = -Infinity, mw = -Infinity, mank = -Infinity, marm = -Infinity;
    let s1 = 0, s2 = 0;
    for (const p of finfo) {
      if (p.sp > msp) msp = p.sp;
      if (p.acc > macc) macc = p.acc;
      if (p.v_y > mvy) mvy = p.v_y;
      if (p.sw > msw) msw = p.sw;
      if (p.w2d > mw) mw = p.w2d;
      if (p.ank > mank) mank = p.ank;
      if (p.arms > marm) marm = p.arms;
      if (p.st > s1) { s2 = s1; s1 = p.st; } else if (p.st > s2) s2 = p.st;
    }
    sp1[fi] = msp; acc1[fi] = macc; vy1[fi] = mvy;
    st1[fi] = s1; st2[fi] = s2;
    sw1[fi] = msw; w2d1[fi] = mw; ank1[fi] = mank; maxArms[fi] = marm;
    if (walkS[fi] > 0.78 && sw1[fi] < 0.15 && acc1[fi] < 1.15) walkOnly[fi] = 1.0;
    const movers = finfo.filter((p) => p.sp > 0.40 || p.acc > 0.60 || p.arms > -0.08);
    if (movers.length && movers.every((p) => tidWalkStrict.has(p.tid + ',' + fi))) allWalk[fi] = 1.0;
  }

  const nVis = new Int32Array(n);
  for (let i = 0; i < n; i++) nVis[i] = perFrame[i].length;

  const calm = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    calm[i] = nVis[i] >= 1 && edgeAct[i] < 0.5 && sp1[i] < 0.45 && acc1[i] < 0.55 && w2d1[i] < 0.70 && maxArms[i] < -0.08 ? 1 : 0;
  }
  const allFrozen = new Float64Array(n);
  for (const g of groups(flatnonzeroRange(calm, (v) => v === 1), 1)) {
    if (g.length >= 8) for (const idx of g) allFrozen[idx] = 1.0;
  }

  const edgeChase = new Uint8Array(n);
  for (let i = 0; i < n; i++) edgeChase[i] = edgeAct[i] >= 0.5 && nVis[i] <= 1 ? 1 : 0;
  const fgStill = new Uint8Array(n);
  for (let fi = 0; fi < n; fi++) {
    const finfo = perFrame[fi];
    if (!finfo.length || edgeChase[fi]) continue;
    let maxHF = -Infinity;
    for (const p of finfo) if (p.h > maxHF) maxHF = p.h;
    const fg = finfo.filter((p) => p.h >= 0.50 * maxHF);
    if (fg.length && fg.every((p) => tidStillWin.has(p.tid + ',' + fi))) fgStill[fi] = 1;
  }
  const still = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    still[i] = nVis[i] >= 1 && !edgeChase[i] && sp1[i] < 0.45 && acc1[i] < 0.70 ? 1 : 0;
  }
  const allStill = new Float64Array(n);
  for (const g of groups(flatnonzeroRange(still, (v) => v === 1), 1)) {
    if (g.length >= 6) for (const idx of g) allStill[idx] = 1.0;
  }
  const stillOrFg = new Uint8Array(n);
  for (let i = 0; i < n; i++) stillOrFg[i] = still[i] || fgStill[i] ? 1 : 0;
  for (const g of groups(flatnonzeroRange(stillOrFg, (v) => v === 1), 2)) {
    if (g.length >= 12) {
      const a = g[0], b = g[g.length - 1];
      for (let i = a; i <= b; i++) allStill[i] = 1.0;
    }
  }

  const dyn = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    dyn[i] = (1.0 - 0.85 * walkOnly[i]) * (
      0.40 * clip(sp1[i] - 0.4, 0, 2.5) +
      0.65 * clip(acc1[i] - 0.4, 0, 2.5) +
      0.35 * clip(w2d1[i] - 0.5, 0, 3.0) +
      0.35 * clip(vy1[i] - 0.2, 0, 2.0)
    );
  }
  const nRawClean = normV(rawClean, 0.55);
  const nDyn = normV(dyn, 0.55);
  const instE = new Float64Array(n);
  for (let i = 0; i < n; i++) instE[i] = nRawClean[i] * (1.0 - 0.5 * frozenS[i]) + 0.6 * nDyn[i];
  const pE8 = pastMean(instE, 8);
  const fE8 = futureMean(instE, 8);
  const nearMax = rmax(nearAct, 7);
  const farMax = rmax(farAct, 7);
  const both14 = new Float64Array(n);
  for (let i = 0; i < n; i++) both14[i] = Math.min(nearMax[i], farMax[i]);

  const impSm5 = rmean(impacts, 5);
  let impBase = 0.0;
  let anyImp = false;
  for (let i = 0; i < n; i++) if (impacts[i] !== 0) { anyImp = true; break; }
  if (anyImp) impBase = percentile(rmean(impacts, 15), 30);
  const impR5 = new Float64Array(n);
  for (let i = 0; i < n; i++) impR5[i] = clip(impSm5[i] - impBase, 0.0, 1.0);

  const base = [
    normV(rmean(rawClean, 3), 0.55),
    normV(rmean(rawClean, 5), 0.55),
    rmean(st1, 3),
    rmean(st2, 3),
    normV(rmean(sp1, 3), 0.60),
    normV(rmean(acc1, 3), 0.60),
    normV(rmean(vy1, 3), 0.35),
    normV(rmean(w2d1, 3), 0.70),
    normV(rmean(ank1, 3), 0.70),
    rmax(sw1, 5),
    normV(rmean(tortS, 5), 0.30),
    rmean(walkOnly, 3),
    rmean(frozenS, 3),
    normV(rmean(dyn, 3), 0.55),
    normV(rmean(dyn, 5), 0.55),
    normV(both14, 0.35),
    impR5,
    rmean(edgeAct, 5),
  ];
  const pStart = new Float64Array(n);
  const pEnd = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    let zs = pE8[i] * START_COEF[18] + START_BIAS;
    let ze = fE8[i] * END_COEF[18] + END_BIAS;
    for (let c = 0; c < 18; c++) {
      const v = base[c][i];
      zs += v * START_COEF[c];
      ze += v * END_COEF[c];
    }
    const ls = clip(zs, -15.0, 15.0);
    const le = clip(ze, -15.0, 15.0);
    pStart[i] = 1.0 / (1.0 + Math.exp(-ls));
    pEnd[i] = 1.0 / (1.0 + Math.exp(-le));
  }
  if (returnStill) return [pStart, pEnd, allFrozen, allWalk, maxArms, pickupBow, allStill];
  return [pStart, pEnd, allFrozen, allWalk, maxArms, pickupBow];
}

// ---------- 区间裁剪 ----------
export function trimSpans(spans, farProtected, pStart, pEnd, allFrozen, allWalk, duration, opts = {}) {
  const {
    max_arms: maxArms = null,
    pickup_bow: pickupBow = null,
    all_still: allStill = null,
    impacts = null,
    noisy_audio: noisyAudio = false,
    th_s: thS = 0.68,
    th_e: thE = 0.60,
    pad_l: padL = 0.95,
    pad_r: padR = 0.82,
    snip_th: snipTh = 0.42,
  } = opts;
  if (!spans.length || pStart.length === 0) return spans;
  const n = pStart.length;
  const ps = new Float64Array(n), pe = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const a = Math.max(0, i - 1), b = Math.min(n - 1, i + 1);
    ps[i] = 0.25 * pStart[a] + 0.5 * pStart[i] + 0.25 * pStart[b];
    pe[i] = 0.25 * pEnd[a] + 0.5 * pEnd[i] + 0.25 * pEnd[b];
  }
  const frozenDead = new Uint8Array(n);
  for (let i = 0; i < n; i++) frozenDead[i] = allFrozen[i] > 0.5 && pe[i] < 0.55 ? 1 : 0;
  const psLead = new Float64Array(n);
  for (let i = 0; i < n; i++) psLead[i] = ps[i] * (1.0 - 0.75 * frozenDead[i]);
  let hasRealPlay = false;
  for (let i = 0; i < n; i++) if (pStart[i] > 0.80) { hasRealPlay = true; break; }

  const trimmed = [];
  for (let k = 0; k < spans.length; k++) {
    const [a, b] = spans[k];
    const fe = farProtected[k] ?? 0.0;
    const i = Math.max(0, roundHalfEven(a * FPS));
    const j = Math.min(ps.length, roundHalfEven(b * FPS));
    if (j - i < 8) {
      trimmed.push([a, b]);
      continue;
    }
    if (allStill != null && hasRealPlay) {
      const psM = maxRange(pStart, i, j);
      const peM = maxRange(pEnd, i, j);
      const awM = meanRange(allWalk, i, j);
      const stM = meanRange(allStill, i, j);
      if (psM < 0.70 && peM < 0.66 && (awM >= 0.30 || (j - i >= 15 && stM >= 0.50))) continue;
      const bowCnt = pickupBow ? countGreater(pickupBow, i, j, 0.5) : 0;
      if (
        b - a < 4.0 &&
        (
          (awM >= 0.50 && psM < 0.75 && peM < 0.72 && maxArms != null && maxWithInitial(maxArms, i, j, -0.3) < -0.05) ||
          (bowCnt >= 3 && awM >= 0.40)
        ) &&
        (noisyAudio || (impacts != null && maxWithInitial(impacts, i, j, 0.0) < 0.65))
      ) continue;
      if (
        b - a < 3.5 && stM >= 0.90 && psM < 0.80 && peM < 0.76 &&
        (noisyAudio || (maxArms != null && maxWithInitial(maxArms, i, j, -0.3) < 0.0))
      ) continue;
    }

    const segS = psLead.subarray(i, j);
    const segE = pe.subarray(i, j);
    const segW = allWalk.subarray(i, j);
    const segF = frozenDead.subarray(i, j);
    const segSt = allStill != null ? allStill.subarray(i, j) : null;
    const segBow = pickupBow != null ? pickupBow.subarray(i, j) : null;

    let lRel = 0;
    let rRel = segE.length;

    // 1a) 末尾走路 / 捡球尾巴
    {
      const lowRuns = groups(flatnonzeroRange(segE, (v) => v < snipTh), 1).filter((g) => g.length >= 5);
      for (let ri = lowRuns.length - 1; ri >= 0; ri--) {
        const g0 = lowRuns[ri][0];
        const g1 = lowRuns[ri][lowRuns[ri].length - 1] + 1;
        if (g0 >= 6 && segE.length - g1 <= 24) {
          const tl = segE.length - g1;
          const tail = segE.subarray(g1);
          const hasPickup = segBow != null && tl > 0 && tl <= 10 && countGreater(segBow, g1, segE.length, 0.5) > 0 && meanRange(tail) < 0.65;
          if (tl === 0 || (maxRange(tail) < 0.68 && meanRange(tail) < 0.52) || hasPickup) {
            rRel = g0;
            break;
          }
        }
      }
    }

    // 1a2) 末尾弯腰捡球
    if (segBow != null && rRel === segE.length) {
      const dipRuns = groups(flatnonzeroRange(segE, (v) => v < 0.55), 1).filter((g) => g.length >= 3);
      for (let ri = dipRuns.length - 1; ri >= 0; ri--) {
        const dStart = dipRuns[ri][0];
        const dEnd = dipRuns[ri][dipRuns[ri].length - 1] + 1;
        if (
          dStart >= 6 && segE.length - dEnd > 0 && segE.length - dEnd <= 14 &&
          maxRange(segE, 0, dStart) >= 0.65 && countGreater(segBow, dEnd, segE.length, 0.5) >= 2
        ) {
          rRel = dStart;
          break;
        }
      }
    }

    // 1b) 末尾垂臂直线走路
    {
      const wRuns = groups(flatnonzeroRange(segW.subarray(0, rRel), (v) => v > 0.5), 2).filter((g) => g.length >= 5);
      for (let ri = wRuns.length - 1; ri >= 0; ri--) {
        const wg = wRuns[ri];
        const wStart = wg[0];
        const wEnd = wg[wg.length - 1] + 1;
        if (wStart >= 6 && rRel - wEnd <= 20) {
          const preSeg = segE.subarray(0, wStart);
          const walkSeg = segE.subarray(wStart, wEnd);
          const tail = segE.subarray(wEnd, rRel);
          const tailClap = wg.length >= 6 && maxRange(preSeg) >= 0.90 && meanRange(walkSeg) < 0.66 && tail.length > 0 && tail.length <= 14 && maxRange(tail) < 0.85;
          if (
            maxRange(preSeg) >= 0.72 && meanRange(walkSeg) < 0.72 &&
            (tail.length === 0 || (maxRange(tail) < 0.78 && meanRange(tail) < 0.65) || tailClap)
          ) {
            rRel = wStart;
            break;
          }
        }
      }
    }

    // 1c) 发球前短暂干扰
    {
      const fRuns = groups(flatnonzeroRange(segF.subarray(0, rRel), (v) => v !== 0), 1).filter((g) => g.length >= 5);
      for (const fg of fRuns) {
        const fStart = fg[0];
        const fEnd = fg[fg.length - 1] + 1;
        if (fStart >= 2 && fStart <= 15 && fEnd <= 28 && rRel - fEnd >= 8) {
          if (maxRange(segS, fEnd, rRel) > 0.75) {
            lRel = fEnd;
            break;
          }
        }
      }
    }

    // 1c2) 发球前长时间静止 / 走动等待
    if (segSt != null) {
      const len = rRel - lRel;
      const leadIdle = new Uint8Array(len);
      for (let t = 0; t < len; t++) leadIdle[t] = segSt[lRel + t] > 0.5 || segW[lRel + t] > 0.5 ? 1 : 0;
      const stRuns = groups(flatnonzeroRange(leadIdle, (v) => v === 1), 2).filter((g) => g.length >= 12);
      for (const sg of stRuns) {
        const sSt = lRel + sg[0];
        const sEn = lRel + sg[sg.length - 1] + 1;
        const impIn = impacts != null ? countGreater(impacts, i + sSt, i + sEn, 0.65) : 0;
        if (
          sSt - lRel <= 20 && sEn <= 75 && rRel - sEn >= 8 &&
          impIn < 0.15 * sg.length &&
          meanRange(segSt, sSt, sEn) >= 0.78 &&
          maxWithInitial(ps, i + sEn, i + rRel, 0.0) > 0.82 &&
          meanRange(segSt, sEn, rRel) < 0.60 &&
          (
            sg.length >= 20 ||
            maxWithInitial(ps, i + sSt, i + sEn, 0.0) <= maxWithInitial(ps, i + sEn, i + rRel, 0.0)
          )
        ) {
          lRel = sEn;
        } else {
          break;
        }
      }
    }

    const coreS = segS.subarray(lRel, rRel);
    let aNew = a;
    if (coreS.length) {
      const ts = Math.min(thS, 0.74 * maxRange(coreS));
      const hiL = flatnonzeroRange(coreS, (v) => v >= ts);
      if (hiL.length) {
        const runs = groups(hiL, 1);
        let firstIdx = runs[0][0];
        if (maxArms != null && runs.length >= 2) {
          const r0 = runs[0], r1 = runs[1];
          const g0 = r0[r0.length - 1] + 1;
          const g1 = r1[0];
          const gap = g1 - g0;
          if (
            r0.length <= 6 && gap >= 3 && g1 <= 28 &&
            maxRange(coreS, r0[0], r0[r0.length - 1] + 1) < 0.88 &&
            r1.length >= 6 && maxRange(coreS, r1[0], r1[r1.length - 1] + 1) > 0.85
          ) {
            const gapAw = sumRange(allWalk, i + lRel + g0, i + lRel + g1);
            const gapArms = maxWithInitial(maxArms, i + lRel + g0, i + lRel + g1, -0.3);
            if (gapAw >= 1.0 && gapArms <= -0.10) firstIdx = r1[0];
          }
        }
        let newL = lRel + firstIdx;
        while (
          newL < rRel - 4 &&
          (frozenDead[i + newL] || (segSt != null && segSt[newL] > 0.5 && ps[i + newL] < 0.70))
        ) newL++;
        const aCand = Math.max(a, (i + newL) / FPS - padL);
        aNew = a === 0.0 && aCand < 1.5 ? a : aCand;
      }
    }
    if (k === 0 && aNew > 0.0 && aNew <= 1.2 && maxRange(ps, 0, Math.min(ps.length, 8)) > 0.45) aNew = 0.0;

    const coreE = segE.subarray(lRel, rRel);
    let bNew = b;
    if (coreE.length) {
      const te = Math.min(thE, 0.60 * maxRange(coreE));
      const hiR = flatnonzeroRange(coreE, (v) => v >= te);
      if (hiR.length) {
        let newR = lRel + hiR[hiR.length - 1] + 1;
        while (newR > lRel + 5 && allWalk[i + newR - 1] > 0.5) newR--;
        const bCand = Math.min(b, (i + newR) / FPS + padR);
        bNew = b >= duration - 0.05 && duration - bCand < 1.5 ? b : bCand;
      }
    }

    if (fe > 0) bNew = Math.max(bNew, Math.min(b, fe));
    if (bNew - aNew < 1.6) { aNew = a; bNew = b; }
    if (allStill != null && hasRealPlay && bNew - aNew < 4.0) {
      const iN = Math.max(0, roundHalfEven(aNew * FPS));
      const jN = Math.min(allWalk.length, roundHalfEven(bNew * FPS));
      const bowN = pickupBow ? countGreater(pickupBow, iN, jN, 0.5) : 0;
      const awN = jN > iN ? meanRange(allWalk, iN, jN) : 0.0;
      let idleN = 0.0;
      if (jN > iN) {
        let c = 0;
        for (let t = iN; t < jN; t++) if (allWalk[t] > 0.5 || allStill[t] > 0.5) c++;
        idleN = c / (jN - iN);
      }
      if (
        jN > iN &&
        (
          (
            awN >= 0.50 &&
            (
              (
                maxWithInitial(pStart, iN, jN, 0.0) < 0.75 &&
                maxWithInitial(pEnd, iN, jN, 0.0) < 0.72 &&
                maxArms != null && maxWithInitial(maxArms, iN, jN, -0.3) < -0.05
              ) ||
              (bNew - aNew < 3.0 && idleN >= 0.80 && maxArms != null && maxWithInitial(maxArms, iN, jN, -0.3) < 0.0)
            )
          ) ||
          (bowN >= 3 && awN >= 0.40)
        ) &&
        (noisyAudio || (impacts != null && maxWithInitial(impacts, iN, jN, 0.0) < 0.65))
      ) continue;
    }
    trimmed.push([pyRound(Math.max(0.0, aNew), 3), pyRound(Math.min(duration, bNew), 3)]);
  }
  return trimmed;
}
