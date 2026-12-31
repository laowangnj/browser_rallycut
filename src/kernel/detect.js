// 主检测流程：逐行移植 rallycut/detect.py。

import {
  FPS, clip, percentile, median, meanRange, maxRange, minRange, sumRange,
  groups, flatnonzeroRange, pyRound, roundHalfEven, maxWithInitial, minWithInitial,
  convolveFull,
} from './num.js';
import {
  parseCourt, onSeat, staticSeats, quietWindows, analyzeBoundaries, trimSpans,
} from './boundary.js';
import { cameraClusters, selectShots, courtPlay } from './scenes.js';

const px = (p, k) => p[3 * k];
const py = (p, k) => p[3 * k + 1];
const pc = (p, k) => p[3 * k + 2];

function maxOver(arr, idxs) {
  let m = -Infinity;
  for (const i of idxs) if (arr[i] > m) m = arr[i];
  return m;
}

function meanBoolRange(arr, lo, hi, pred) {
  if (hi <= lo) return NaN;
  let c = 0;
  for (let i = lo; i < hi; i++) if (pred(arr[i])) c++;
  return c / (hi - lo);
}

function anyRange(arr, lo, hi, pred) {
  for (let i = Math.max(0, lo); i < Math.min(arr.length, hi); i++) if (pred(arr[i])) return true;
  return false;
}

// ---------- 球员候选与运动信号 ----------
export function athletes(frame) {
  const out = [];
  for (const row of frame) {
    const x = row[0], y = row[1], h = row[3];
    if (!(h > 32 && h < 340 && x > 85 && x < 555 && y > 170 && y < 480)) continue;
    const p = row.subarray(5);
    if (Math.min((pc(p, 11) + pc(p, 12)) / 2, (pc(p, 15) + pc(p, 16)) / 2) < 0.42) continue;
    const shx = (px(p, 5) + px(p, 6)) / 2, shy = (py(p, 5) + py(p, 6)) / 2;
    const hpx = (px(p, 11) + px(p, 12)) / 2, hpy = (py(p, 11) + py(p, 12)) / 2;
    const knx = (px(p, 13) + px(p, 14)) / 2, kny = (py(p, 13) + py(p, 14)) / 2;
    const ftx = (px(p, 15) + px(p, 16)) / 2, fty = (py(p, 15) + py(p, 16)) / 2;
    void shx; void knx; void ftx;
    const torso = hpy - shy;
    if (torso < 0.10 * h || fty < hpy + 0.2 * h) continue;
    if (torso > 0.41 * h && (kny - hpy) < 0.08 * h && (fty - hpy) < 0.68 * torso) continue;
    const size = Math.max(0.82 * h, 1.17 * (fty - shy));
    out.push([size, [hpx, hpy], p]);
  }
  return out;
}

export function courtSignals(court) {
  const playersAll = court.players;
  const n = playersAll.length;
  const edgePresent = maxRange(court.edge_height, 0, n) > 80;
  const nCore = new Int32Array(n);
  const farBoost = new Float64Array(n);
  const raw = new Float64Array(n);
  const wrists = new Float64Array(n);
  let previous = [];
  for (let fi = 0; fi < n; fi++) {
    const players = playersAll[fi];
    nCore[fi] = players.length;
    const features = [];
    for (const pl of players) {
      const h = pl.sz, pos = pl.hip, p = pl.p;
      const wide = Math.hypot(px(p, 15) - px(p, 16), py(p, 15) - py(p, 16)) / h;
      const knees = Math.abs(px(p, 13) - px(p, 14)) / h;
      let arms = null;
      for (const i of [9, 10]) if (pc(p, i) > 0.4) {
        const v = (py(p, i - 4) - py(p, i)) / h;
        if (arms === null || v > arms) arms = v;
      }
      if (arms === null) arms = -0.3;
      let speed = 0.0, speedWide = 0.0;
      if (previous.length) {
        let distance = Infinity;
        for (const pr of previous) {
          const d = Math.hypot(pr.hip[0] - pos[0], pr.hip[1] - pos[1]) / h + 0.18 * Math.abs(pr.sz / h - 1);
          if (d < distance) distance = d;
        }
        if (distance < 0.48) speed = distance * FPS;
        if (distance < 0.85) speedWide = distance * FPS;
      }
      if (h >= 0.36 * players[0].sz) {
        features.push([wide, knees, arms, speed]);
      } else if (players.length === 2 && h >= 0.22 * players[0].sz) {
        const st = clip((wide + 0.65 * knees - 0.38) * 3, 0, 1);
        const bu = clip((speedWide - 0.55) * 1.6, 0, 1);
        const sw = clip((arms + 0.1) * 3, 0, 1);
        farBoost[fi] = Math.max(farBoost[fi], 0.65 * st + 0.22 * sw + 0.42 * bu);
      }
    }
    previous = players;
    const scores = [];
    let wr = -0.3;
    for (const [wide, knees, arms, speed] of features) {
      const stance = clip((wide + 0.65 * knees - 0.38) * 3, 0, 1);
      const burst = clip((speed - 0.55) * 1.6, 0, 1);
      const swing = clip((arms + 0.1) * 3, 0, 1);
      scores.push(0.65 * stance + 0.22 * swing + 0.42 * burst);
      if (arms > wr) wr = arms;
    }
    wrists[fi] = wr;
    scores.sort((a, b) => b - a);
    raw[fi] = (scores[0] || 0) + (scores[1] || 0);
  }
  return [raw, wrists, edgePresent, nCore, farBoost];
}

// ---------- 小工具：区间合并 / 短回合恢复 ----------
export function mergeSorted(spans, gap = 0.0) {
  const sorted = spans.map(([a, b]) => [a, b]).sort((x, y) => (x[0] - y[0]) || (x[1] - y[1]));
  const merged = [];
  for (let [a, b] of sorted) {
    if (merged.length && a <= merged[merged.length - 1][1] + gap) {
      const [x, y] = merged.pop();
      a = x;
      b = Math.max(b, y);
    }
    merged.push([pyRound(a, 3), pyRound(b, 3)]);
  }
  return merged;
}

export function shortReturns(smooth, raw, wrists, impacts, spans, opts = {}) {
  const minRaw = opts.min_raw ?? 0.5;
  const minWrist = opts.min_wrist ?? -0.08;
  const recovered = [];
  const idx = flatnonzeroRange(smooth, (v) => v > 0.18);
  for (const group of groups(idx, FPS + 1)) {
    const i = group[0];
    const j = group[group.length - 1] + 1;
    if (group.length < FPS || maxOver(raw, group) < minRaw || maxOver(wrists, group) < minWrist) continue;
    if (spans.some(([x, y]) => x < j / FPS && y > i / FPS)) continue;
    const start = Math.max(0, i - 2 * FPS);
    const hits = [];
    for (let t = start; t < j; t++) if (impacts[t] > 0.55) hits.push(t);
    if (hits.length < 2 || hits[hits.length - 1] - hits[0] < FPS / 2 || hits[hits.length - 1] < i) continue;
    if (!anyRange(wrists, start, i + 1, (v) => v > -0.1)) continue;
    recovered.push([Math.min(i, hits[0]) / FPS, j / FPS]);
  }
  return recovered;
}

// ---------- 远端保护 + 微调 ----------
export function refineWithFar(spans, farProtected, smooth, wrists, impacts, duration, before, after, pEnd) {
  const adjusted = [];
  const adjFar = [];
  for (let k = 0; k < spans.length; k++) {
    let [a, b] = spans[k];
    const fe = farProtected[k];
    const left = roundHalfEven(a * FPS);
    if (adjusted.length && a <= adjusted[adjusted.length - 1][1]) {
      const last = adjusted[adjusted.length - 1];
      last[1] = Math.max(last[1], b);
      adjFar[adjFar.length - 1] = Math.max(adjFar[adjFar.length - 1], fe);
      continue;
    }
    if (adjusted.length && a - adjusted[adjusted.length - 1][1] <= 3) {
      const lastArr = adjusted[adjusted.length - 1];
      const last = lastArr[1];
      const i = roundHalfEven(last * FPS);
      if (
        minWithInitial(smooth, i, left, 1.0) > 0.11 &&
        meanBoolRange(wrists, i, left, (v) => v > -0.1) > 0.35 &&
        anyRange(wrists, i, i + 3, (v) => v > -0.1)
      ) {
        lastArr[1] = b;
        adjFar[adjFar.length - 1] = Math.max(adjFar[adjFar.length - 1], fe);
        continue;
      }
      const base = Math.max(0, i - 2 * FPS);
      const reset = [];
      for (let t = base; t < left; t++) if (wrists[t] < -0.15) reset.push(t);
      const rests = groups(reset, 1).filter((g) => g.length >= FPS);
      if (rests.length) {
        let rest = rests[0];
        for (const g of rests) if (g.length > rest.length) rest = g;
        const restart = rest[rest.length - 1] + 1;
        if (restart < left && anyRange(wrists, restart, left, (v) => v > 0.0)) {
          const stop = Math.max(lastArr[0] + 1.0, rest[0] / FPS + after);
          const newStart = Math.max(stop, (restart - 1) / FPS - before);
          if (stop + 0.3 < newStart) {
            lastArr[1] = Math.min(last, stop);
            a = Math.min(a, newStart);
          }
        }
      }
    }
    adjusted.push([a, b]);
    adjFar.push(fe);
  }

  if (meanBoolRange(impacts, 0, impacts.length, (v) => v > 0.55) < 0.2) {
    for (let k = 0; k < adjusted.length; k++) {
      let [a, b] = adjusted[k];
      const i = roundHalfEven(a * FPS);
      const j = roundHalfEven(b * FPS);
      if (a >= 1 && (k === 0 || a - adjusted[k - 1][1] > 1.5)) {
        const prior = [];
        for (let t = i - 4; t < i; t++) if (t >= 0 && impacts[t] > 0.8) prior.push(t);
        if (prior.length) a = prior[prior.length - 1] / FPS;
      }
      if (
        (k + 1 === adjusted.length || adjusted[k + 1][0] - b > 1.5) &&
        anyRange(impacts, j, j + 2, (v) => v > 0.5)
      ) {
        if (pEnd == null || maxWithInitial(pEnd, Math.max(0, j - 1), j + 2, 0) > 0.50) b += 0.6;
      }
      adjusted[k] = [a, b];
    }
  }
  return [
    adjusted.map(([a, b]) => [pyRound(Math.max(0.0, a), 3), pyRound(Math.min(duration, b), 3)]),
    adjFar,
  ];
}

// ---------- 短交互恢复 ----------
function shortExchanges(spans, smooth, wrists, impacts, nCore, pStart, pEnd, allStill, allWalk, pickupBow, duration, before, after) {
  const context = 2 * FPS;
  const occupied = new Uint8Array(smooth.length);
  for (const [a, b] of spans) {
    const s = roundHalfEven(a * FPS);
    const e = roundHalfEven(b * FPS);
    for (let t = Math.max(0, s); t < Math.min(occupied.length, e); t++) occupied[t] = 1;
  }
  const extra = [];
  const hitIdx = flatnonzeroRange(impacts, (v) => v > 0.65);
  for (const hits of groups(hitIdx, FPS)) {
    const i = hits[0];
    const j = hits[hits.length - 1] + 1;
    if (hits.length < 3 || j - i > 3 * FPS) continue;
    let sep = false;
    for (let k = 1; k < hits.length; k++) if (hits[k] - hits[k - 1] > 1) { sep = true; break; }
    if (!sep) continue;
    if (i < context || j + context > smooth.length) continue;
    const a = Math.max(0.0, i / FPS - before);
    const b = Math.min(duration, j / FPS + after);
    const lo = Math.min(i - context, roundHalfEven(a * FPS));
    const hi = Math.max(j + context, roundHalfEven(b * FPS));
    let occ = false;
    for (let t = Math.max(0, lo); t < Math.min(occupied.length, hi); t++) if (occupied[t]) { occ = true; break; }
    if (occ) continue;

    const setupS = i - context, setupE = i;
    const playS = i - 1, playE = j + 1;
    const resetS = j, resetE = j + context;
    if (
      meanBoolRange(nCore, setupS, setupE, (v) => v >= 2) < 0.6 ||
      meanRange(allStill, setupS, setupE) < 0.5 ||
      meanRange(allWalk, playS, playE) > 0.2 ||
      anyRange(pickupBow, playS, playE, (v) => v > 0)
    ) continue;
    const stationary = meanRange(allStill, playS, playE) > 0.8;
    const netExchange = stationary &&
      maxRange(wrists, setupS, setupE) > 0 &&
      maxRange(wrists, playS, playE) > -0.10 &&
      maxRange(pStart, playS, playE) >= 0.60 &&
      maxRange(pEnd, playS, playE) >= 0.55 &&
      countGreaterRange(pickupBow, j + 2, j + context, 0.5) >= 2 &&
      !anyRange(pickupBow, setupS, setupE, (v) => v > 0);
    if (netExchange) {
      extra.push([a, b]);
      continue;
    }
    if (meanRange(allStill, resetS, resetE) >= 0.8) continue;
    const peakMin = stationary ? 0.65 : 0.30;
    if (
      maxRange(smooth, playS, playE) < peakMin ||
      maxRange(wrists, playS, playE) < -0.10 ||
      maxRange(pStart, playS, playE) < 0.50 ||
      maxRange(pEnd, playS, playE) < 0.50
    ) continue;
    extra.push([a, b]);
  }
  return extra;
}

function countGreaterRange(arr, lo, hi, th) {
  let c = 0;
  const s = Math.max(0, lo), e = Math.min(arr.length, hi);
  for (let i = s; i < e; i++) if (arr[i] > th) c++;
  return c;
}

// ---------- 中心球员朝向 ----------
function centerPlayerFacingAndH(frames, seats) {
  const n = frames.length;
  const fdir = new Int8Array(n);
  const hMain = new Float32Array(n);
  for (let fi = 0; fi < n; fi++) {
    const frame = frames[fi];
    let cands = frame.filter((row) =>
      32 < row[3] && row[3] < 390 && 170 < row[1] && row[1] < 480 && 200 < row[0] && row[0] < 460 &&
      !(seats.length && onSeat(row[0], row[1], seats)));
    if (!cands.length) {
      cands = frame.filter((row) => 150 < row[3] && row[3] < 390 && 40 < row[0] && row[0] < 600 && 170 < row[1] && row[1] < 480);
    }
    if (!cands.length) continue;
    let row = cands[0];
    for (const r of cands) if (r[3] > row[3]) row = r;
    const h = row[3];
    hMain[fi] = h;
    const p = row.subarray(5);
    if (pc(p, 5) > 0.4 && pc(p, 6) > 0.4) {
      const dx = (px(p, 6) - px(p, 5)) / (h + 1e-6);
      if (dx > 0.05) fdir[fi] = 1;
      else if (dx < -0.05) fdir[fi] = -1;
    }
  }
  return [fdir, hMain];
}

function extendRearViewTails(spans, frames, impacts, raw, pickupBow, duration, impRate) {
  if (!spans.length || !(impRate > 0.01 && impRate < 0.16)) return spans;
  const n = frames.length;
  const seats = staticSeats(frames);
  const [fdir, hMain] = centerPlayerFacingAndH(frames, seats);
  const validH = [];
  for (let i = 0; i < n; i++) if (hMain[i] > 0) validH.push(hMain[i]);
  if (validH.length < 50) return spans;
  const inRallyF = [];
  for (const [a, b] of spans) {
    const i = Math.max(0, roundHalfEven(a * FPS));
    const j = Math.min(n, roundHalfEven(b * FPS));
    for (let k = i; k < j; k++) if (fdir[k] !== 0) inRallyF.push(fdir[k]);
  }
  if (inRallyF.length < 20 || meanBoolRange(inRallyF, 0, inRallyF.length, (v) => v > 0) < 0.65) return spans;

  const medH = median(validH);
  const hCap = 1.55 * medH;
  const strongPersp = percentile(validH, 95) / Math.max(percentile(validH, 15), 1.0) >= 1.65;

  const out = [];
  for (let idx = 0; idx < spans.length; idx++) {
    const [a, b] = spans[idx];
    const nextA = idx + 1 < spans.length ? spans[idx + 1][0] : duration;
    let curJ = Math.min(n, roundHalfEven(b * FPS));
    const maxJ = Math.min(n, roundHalfEven(Math.min(duration, nextA - 0.4) * FPS), curJ + Math.trunc(5.5 * FPS));
    let usedBig = false;
    while (curJ < maxJ) {
      if (hMain[curJ] === 0) {
        const prevPos = [];
        for (let t = Math.max(0, curJ - 3); t < curJ; t++) if (hMain[t] > 0) prevPos.push(hMain[t]);
        const atFarNet = prevPos.length > 0 && prevPos[prevPos.length - 1] <= 85.0;
        let anyNear = false;
        if (curJ + 4 <= n) {
          for (let t = curJ; t < curJ + 4; t++) if (hMain[t] > 0) { anyNear = true; break; }
        }
        if (!atFarNet || (curJ + 4 <= n && !anyNear)) break;
      }
      if (curJ + 1 < n && fdir[curJ] < 0 && fdir[curJ + 1] < 0) break;
      if (pickupBow != null && pickupBow[curJ] > 0.5) break;

      // 1) 后场跳杀 / 深高远球
      const winBigEnd = Math.min(maxJ, curJ + 5);
      if (!usedBig && winBigEnd - curJ >= 2) {
        let hMax = -Infinity, impMax = -Infinity, impLast = -1;
        for (let t = curJ; t < winBigEnd; t++) {
          if (hMain[t] > hMax) hMax = hMain[t];
          if (impacts[t] > impMax) impMax = impacts[t];
          if (impacts[t] > 0.65) impLast = t - curJ;
        }
        if (
          hMax > hCap && impMax > 0.65 &&
          !(curJ > 0 && fdir[curJ - 1] < 0 && fdir[curJ] < 0) &&
          hMain[curJ] <= hCap * 1.65 && impLast >= 0
        ) {
          const adv = Math.min(maxJ, curJ + impLast + 4);
          usedBig = true;
          if (adv > curJ) { curJ = adv; continue; }
        }
      }

      // 2) 强透视后视镜头的网前 / 纵深冲刺延续
      if (strongPersp) {
        const winEnd = Math.min(maxJ, curJ + 9);
        let hitOff = -1;
        for (let t = curJ; t < winEnd; t++) if (impacts[t] > 0.65) { hitOff = t - curJ; break; }
        if (hitOff >= 0) {
          const kHit = curJ + hitOff;
          const segH = [], segF = [];
          let segBowAny = false;
          for (let t = curJ; t <= kHit; t++) {
            segH.push(hMain[t]);
            segF.push(fdir[t]);
            if (pickupBow != null && pickupBow[t] > 0.5) segBowAny = true;
          }
          const hPos = segH.filter((v) => v > 0);
          const atTinyNet = hPos.length > 0 && median(hPos) <= 85.0;
          const zeroFrac = segH.length ? segH.filter((v) => v === 0).length / segH.length : 0;
          const hasZero = segH.some((v) => v === 0);
          const leftCourt = hPos.length === 0 || (hasZero && !atTinyNet) || (segH.length >= 4 && zeroFrac > 0.65);
          const turnedCam = segF.filter((v) => v < 0).length >= 2;
          const inNet = hPos.length > 0 && median(hPos) <= 0.92 * medH;
          const depthMove = hPos.length >= 2 && Math.abs(Math.log(hPos[hPos.length - 1] / hPos[0])) >= 0.15;
          if (
            !leftCourt && !turnedCam && !segBowAny &&
            segF.some((v) => v > 0) && (inNet || depthMove)
          ) {
            curJ = Math.min(maxJ, kHit + 3);
            continue;
          }
        }
        if (
          curJ + 4 <= maxJ && fdir[curJ] > 0 &&
          hMain[curJ] > 0 && hMain[curJ] <= 0.92 * medH
        ) {
          const wEnd = Math.min(maxJ, curJ + 8);
          let rLast = -1;
          for (let t = curJ; t < wEnd; t++) if (raw[t] >= 0.55) rLast = t - curJ;
          if (rLast >= 0) {
            const kR = curJ + rLast;
            let bad = false;
            for (let t = curJ; t <= kR; t++) if (fdir[t] < 0 || hMain[t] === 0) { bad = true; break; }
            if (!bad) { curJ = Math.min(maxJ, kR + 3); continue; }
          }
        }
      }
      break;
    }
    out.push([a, pyRound(Math.min(duration, Math.max(b, curJ / FPS)), 3)]);
  }
  return out;
}

// ---------- 仍静止后的纵深爆发 ----------
function postStillDepthBursts(frames, raw, pStart, allWalk, allStill, spans, duration, before, after) {
  const n = frames.length;
  if (n < 20) return [];
  const seats = staticSeats(frames);
  let prev = [];
  let nid = 0;
  const tracks = new Map();
  for (let fi = 0; fi < n; fi++) {
    const cands = [];
    for (const row of frames[fi]) {
      const x = row[0], y = row[1], h = row[3];
      if (!(h > 32 && h < 390 && x > 85 && x < 555 && y > 170 && y < 480)) continue;
      if (seats.length && onSeat(x, y, seats)) continue;
      const pt = row.subarray(5);
      if (Math.min((pc(pt, 11) + pc(pt, 12)) / 2, (pc(pt, 15) + pc(pt, 16)) / 2) < 0.42) continue;
      const shy = (py(pt, 5) + py(pt, 6)) / 2;
      const hpx = (px(pt, 11) + px(pt, 12)) / 2, hpy = (py(pt, 11) + py(pt, 12)) / 2;
      const kny = (py(pt, 13) + py(pt, 14)) / 2;
      const fty = (py(pt, 15) + py(pt, 16)) / 2;
      const torso = hpy - shy;
      if (torso < 0.10 * h || fty < hpy + 0.2 * h) continue;
      if (torso > 0.41 * h && (kny - hpy) < 0.08 * h && (fty - hpy) < 0.68 * torso) continue;
      const sz = Math.max(0.82 * h, 1.17 * (fty - shy));
      cands.push([sz, [hpx, hpy]]);
    }
    cands.sort((a, b) => b[0] - a[0]);
    const valid = cands.slice(0, 4);
    const pairs = [];
    for (let ci = 0; ci < valid.length; ci++) {
      for (let pi = 0; pi < prev.length; pi++) {
        const pr = prev[pi];
        const dist = Math.hypot(pr.hp[0] - valid[ci][1][0], pr.hp[1] - valid[ci][1][1]) / valid[ci][0] + 0.18 * Math.abs(pr.h / valid[ci][0] - 1);
        if (dist < 0.9) pairs.push([dist, ci, pi]);
      }
    }
    pairs.sort((a, b) => (a[0] - b[0]) || (a[1] - b[1]) || (a[2] - b[2]));
    const uc = new Set(), up = new Set(), matched = new Map();
    for (const [, ci, pi] of pairs) {
      if (!uc.has(ci) && !up.has(pi)) { uc.add(ci); up.add(pi); matched.set(ci, pi); }
    }
    const cur = [];
    for (let ci = 0; ci < valid.length; ci++) {
      const [sz, hp] = valid[ci];
      const tid = matched.has(ci) ? prev[matched.get(ci)].tid : nid++;
      cur.push({ tid, h: sz, hp });
      if (!tracks.has(tid)) tracks.set(tid, []);
      tracks.get(tid).push({ fi, h: sz, hp });
    }
    prev = cur;
  }

  const recovered = [];
  for (const g of groups(flatnonzeroRange(allStill, (v) => v > 0.5), 1)) {
    if (g.length < 12) continue;
    const tEnd = g[g.length - 1] + 1;
    if (tEnd + 4 >= n) continue;
    const w0 = tEnd, w1 = Math.min(n, tEnd + 8);
    if (spans.some(([a, b]) => a < w1 / FPS + 1.0 && b > w0 / FPS - 1.0)) continue;
    if (meanRange(allWalk, w0, w1) >= 0.25 || meanRange(allStill, w0, w1) >= 0.25) continue;
    if (maxRange(pStart, w0, w1) < 0.35) continue;
    let maxDisp = 0.0, maxDh = 0.0, maxDsp = 0.0;
    for (const pts of tracks.values()) {
      const sub = pts.filter((q) => tEnd - 1 <= q.fi && q.fi <= w1);
      if (sub.length < 4) continue;
      const hs = sub.map((q) => q.h);
      const hps = sub.map((q) => q.hp);
      const h0 = hs[0];
      const pre = pts.filter((q) => tEnd - 6 <= q.fi && q.fi <= tEnd - 1);
      if (pre.length >= 3) {
        let mx = 0, my = 0;
        for (const q of pre) { mx += q.hp[0]; my += q.hp[1]; }
        mx /= pre.length; my /= pre.length;
        let rad = 0;
        for (const q of pre) rad = Math.max(rad, Math.hypot(q.hp[0] - mx, q.hp[1] - my));
        if (rad / (h0 + 1e-6) < 0.14) {
          maxDisp = Math.max(maxDisp, Math.hypot(hps[hps.length - 1][0] - hps[0][0], hps[hps.length - 1][1] - hps[0][1]) / (h0 + 1e-6));
          maxDh = Math.max(maxDh, Math.abs(Math.log(Math.max(...hs) / (Math.min(...hs) + 1e-6))));
        }
      }
      for (let k = 1; k < sub.length - 1; k++) {
        const f0 = sub[k - 1].fi, h0k = sub[k - 1].h;
        const f2 = sub[k + 1].fi, h1 = sub[k].h, h2 = sub[k + 1].h;
        if (f2 - f0 <= 3 && (h1 - h0k) * (h2 - h1) > 0) {
          const dsp = Math.abs(Math.log(h2 / (h0k + 1e-6))) / ((f2 - f0) / FPS);
          if (dsp > maxDsp) maxDsp = dsp;
        }
      }
    }
    const radialSprint = maxDh >= 0.32 && maxDsp >= 0.42 && maxDisp >= 0.45;
    const lungeBurst = maxDsp >= 0.60 && maxRange(raw, w0, w1) >= 0.70 && maxRange(pStart, w0, w1) >= 0.65;
    if (radialSprint || lungeBurst) {
      let endF = w1;
      while (endF > w0 + 4 && raw[endF - 1] < 0.25 && pStart[endF - 1] < 0.45) endF--;
      const a = Math.max(0.0, w0 / FPS - Math.min(before, 0.8));
      const b = Math.min(duration, endF / FPS + Math.min(after, 0.35));
      recovered.push([pyRound(a, 3), pyRound(b, 3)]);
    }
  }
  return recovered;
}

// ---------- 直线走路判定 ----------
function isStraightWalkSpan(subFrames) {
  let prev = [];
  let nid = 0;
  const tracks = new Map();
  for (const frame of subFrames) {
    const cands = athletes(frame).sort((a, b) => b[0] - a[0]).slice(0, 4);
    const pairs = [];
    for (let ci = 0; ci < cands.length; ci++) {
      for (let pi = 0; pi < prev.length; pi++) {
        const pr = prev[pi];
        const dist = Math.hypot(pr.hip[0] - cands[ci][1][0], pr.hip[1] - cands[ci][1][1]) / cands[ci][0] + 0.18 * Math.abs(pr.sz / cands[ci][0] - 1);
        if (dist < 0.9) pairs.push([dist, ci, pi]);
      }
    }
    pairs.sort((a, b) => (a[0] - b[0]) || (a[1] - b[1]) || (a[2] - b[2]));
    const uc = new Set(), up = new Set(), matched = new Map();
    for (const [, ci, pi] of pairs) {
      if (!uc.has(ci) && !up.has(pi)) { uc.add(ci); up.add(pi); matched.set(ci, pi); }
    }
    const cur = [];
    for (let ci = 0; ci < cands.length; ci++) {
      const [sz, hip] = cands[ci];
      const tid = matched.has(ci) ? prev[matched.get(ci)].tid : nid++;
      cur.push({ tid, sz, hip });
      if (!tracks.has(tid)) tracks.set(tid, []);
      tracks.get(tid).push({ sz, hip });
    }
    prev = cur;
  }
  const movers = [];
  for (const pts of tracks.values()) {
    if (pts.length < 4) continue;
    const hips = pts.map((q) => q.hip);
    const hmed = median(pts.map((q) => q.sz));
    let plen = 0;
    for (let k = 0; k < hips.length - 1; k++) plen += Math.hypot(hips[k + 1][0] - hips[k][0], hips[k + 1][1] - hips[k][1]);
    const disp = Math.hypot(hips[hips.length - 1][0] - hips[0][0], hips[hips.length - 1][1] - hips[0][1]);
    if (plen / (hmed + 1e-6) > 0.30) movers.push([disp / (plen + 1e-6), disp / (hmed + 1e-6)]);
  }
  if (!movers.length) return false;
  const minEff = Math.min(...movers.map((m) => m[0]));
  const maxNdisp = Math.max(...movers.map((m) => m[1]));
  const wEff = movers.reduce((s, m) => s + m[0] * m[1], 0) / (movers.reduce((s, m) => s + m[1], 0) + 1e-6);
  return minEff >= 0.70 && wEff >= 0.85 && maxNdisp >= 1.20;
}

// ---------- 固定机位复核 ----------
function refineFixedCam(spans, frames, impacts, raw, smooth, wrists, nCore, pStart, pEnd, allWalk, maxArms, pickupBow, allStill, duration, before, after, opts) {
  const noisyAudio = opts.noisyAudio ?? false;
  const impRate = opts.impRate ?? 0.0;
  const n = frames.length;
  const topHs = [];
  for (const frame of frames) {
    let bestH = 0.0;
    for (const row of frame) {
      const h = row[3], x = row[0], y = row[1];
      if (32 < h && h < 390 && 85 < x && x < 555 && 170 < y && y < 480 && h > bestH) bestH = h;
    }
    if (bestH > 0) topHs.push(bestH);
  }
  const medH = topHs.length >= 50 ? median(topHs) : 100.0;
  const hCap = topHs.length >= 50 ? 1.55 * medH : 1e9;
  const nearBig = new Uint8Array(n);
  for (let fi = 0; fi < n; fi++) {
    for (const row of frames[fi]) {
      if (hCap < row[3] && row[3] < 390 && 20 < row[0] && row[0] < 620 && 170 < row[1] && row[1] < 480) {
        nearBig[fi] = 1;
        break;
      }
    }
  }

  // 1) 合并后场杀球/高远球造成的瞬时分裂
  let merged = [spans[0]];
  for (let k = 1; k < spans.length; k++) {
    const [a, b] = spans[k];
    const [pa, pb] = merged[merged.length - 1];
    const gap = a - pb;
    const iG = Math.max(0, roundHalfEven(pb * FPS));
    const jG = Math.min(n, roundHalfEven(a * FPS));
    if (gap <= 2.4) {
      const loG = Math.max(0, iG - 4), hiG = Math.min(n, jG + 4);
      let bigInGap = 0;
      for (let t = loG; t < hiG; t++) if (nearBig[t]) bigInGap++;
      const impInGap = countGreaterRange(impacts, loG, hiG, 0.60);
      const stillInGap = allStill != null && jG > iG ? meanRange(allStill, iG, jG) : 0.0;
      if ((bigInGap >= 3 && impInGap >= 1) || (gap <= 0.8 && stillInGap < 0.5 && impInGap >= 1)) {
        merged[merged.length - 1] = [pa, Math.max(pb, b)];
        continue;
      }
    }
    merged.push([a, b]);
  }
  spans = merged;

  // 2) 剪掉 2s 死谷之后出画的捡球尾巴
  const snipped = [];
  for (let [a, b] of spans) {
    const i = Math.max(0, roundHalfEven(a * FPS)), j = Math.min(n, roundHalfEven(b * FPS));
    if (j - i >= 45 && allWalk != null && maxArms != null) {
      const lowIdx = [];
      for (let t = i; t < j; t++) if (pEnd[t] < 0.35) lowIdx.push(t - i);
      const lowRuns = groups(lowIdx, 1).filter((g) => g.length >= 10);
      for (let ri = lowRuns.length - 1; ri >= 0; ri--) {
        const lg = lowRuns[ri];
        const g0 = lg[0], g1 = lg[lg.length - 1] + 1;
        if (g0 >= 15 && (j - i) - g1 >= 5 && (j - i) - g1 <= 30) {
          const tI = i + g1, tJ = j;
          const tImp = countGreaterRange(impacts, tI, tJ, 0.65);
          const tWk = meanRange(allWalk, tI, tJ);
          const tBow = pickupBow != null ? countGreaterRange(pickupBow, tI, tJ, 0.5) : 0;
          const tArm = maxWithInitial(maxArms, tI, Math.max(tI + 1, tJ - 4), -0.3);
          if (tImp === 0 && (tWk >= 0.30 || tBow >= 1) && tArm < -0.05) {
            b = pyRound((i + g0) / FPS + 0.5, 3);
            break;
          }
        }
      }
    }
    snipped.push([a, b]);
  }
  spans = snipped;

  // 3) 恢复清晰音频下的低能量单打
  if (!noisyAudio && impRate > 0.01 && impRate < 0.16 && allWalk != null && allStill != null) {
    const extra = [];
    const idx = flatnonzeroRange(smooth, (v) => v > 0.14);
    for (const g of groups(idx, FPS + 1)) {
      const gi = g[0], gj = g[g.length - 1] + 1;
      if (spans.some(([x, y]) => x < gj / FPS + 0.5 && y > gi / FPS - 0.5)) continue;
      const rMax = maxRange(raw, gi, gj);
      const wMax = maxWithInitial(wrists, Math.max(0, gi - 2), Math.min(n, gj + 2), -0.3);
      const psMax = maxWithInitial(pStart, gi, gj, 0.0);
      const peMax = maxWithInitial(pEnd, gi, gj, 0.0);
      const wkM = meanRange(allWalk, gi, gj);
      const impHi = countGreaterRange(impacts, Math.max(0, gi - 4), Math.min(n, gj + 8), 0.65);
      const impStr = maxWithInitial(impacts, Math.max(0, gi - 4), Math.min(n, gj + 4), 0.0);
      const sustSingles = g.length >= 12 && rMax >= 0.42 && wMax >= 0.10 && psMax >= 0.80 && peMax >= 0.80 && wkM < 0.15 && impHi >= 3;
      const preSt = gi >= 16 ? meanRange(allStill, Math.max(0, gi - 16), Math.max(1, gi - 2)) : 0.0;
      const preImp = gi >= 16 ? countGreaterRange(impacts, Math.max(0, gi - 16), Math.max(1, gi - 2), 0.65) : 9;
      const shortSingles = g.length >= 6 && rMax >= 0.40 && rMax < 0.70 && wMax >= 0.10 && impStr >= 0.90 && preSt >= 0.90 && preImp === 0 && psMax >= 0.65;
      if (sustSingles || shortSingles) {
        const aR = Math.max(0.0, gi / FPS - Math.min(before, 1.0));
        const bR = Math.min(duration, gj / FPS + Math.min(after, 1.0));
        extra.push([pyRound(aR, 3), pyRound(bR, 3)]);
      }
    }
    if (extra.length) spans = mergeSorted(spans.concat(extra), 0.5);
  }

  // 4) 过滤静音拖地 / 镜头扫过 / 直线走入 / 场边拉伸
  const impSpans = [], psSpans = [];
  for (const [a, b] of spans) {
    const ia = Math.max(0, Math.trunc(a * FPS)), ib = Math.min(n, Math.trunc(b * FPS));
    impSpans.push(maxWithInitial(impacts, ia, ib, 0.0));
    psSpans.push(maxWithInitial(pStart, ia, ib, 0.0));
  }
  const fracImp50 = impSpans.length ? impSpans.filter((x) => x > 0.50).length / impSpans.length : 0.0;
  const medPs = psSpans.length ? median(psSpans) : 0.0;
  const filtered = [];
  for (const [a, b] of spans) {
    const i = Math.max(0, roundHalfEven(a * FPS)), j = Math.min(n, roundHalfEven(b * FPS));
    if (j <= i) continue;
    const durS = b - a;
    const rMax = maxRange(raw, i, j);
    const smMax = maxRange(smooth, i, j);
    const psM = maxRange(pStart, i, j);
    const peM = maxRange(pEnd, i, j);
    const wkM = allWalk != null ? meanRange(allWalk, i, j) : 0.0;
    const armM = maxArms != null ? maxWithInitial(maxArms, i, j, -0.3) : 0.0;
    const impM = maxWithInitial(impacts, i, j, 0.0);

    if (fracImp50 >= 0.70 && medPs >= 0.90 && durS <= 3.5 && impM < 0.20 && rMax <= 1.15 && psM <= 0.78 && peM <= 0.70 && wkM >= 0.12) continue;

    let postEmpty = 0.0;
    if (j < n) {
      const end = Math.min(n, j + 15);
      let c = 0;
      for (let t = j; t < end; t++) if (nCore[t] === 0) c++;
      postEmpty = c / (end - j);
    }
    let nb = 0;
    for (let t = i; t < j; t++) if (nearBig[t]) nb++;
    if (durS <= 3.5 && smMax < 0.28 && nb >= 3 && postEmpty >= 0.50) continue;

    if (durS <= 3.5 && wkM >= 0.32 && isStraightWalkSpan(frames.slice(i, j))) continue;

    const topXs = [];
    for (let f = i; f < j; f++) {
      let best = null;
      for (const row of frames[f]) {
        if (32 < row[3] && row[3] < 340 && 85 < row[0] && row[0] < 555 && 170 < row[1] && row[1] < 480) {
          if (!best || row[3] > best[3]) best = row;
        }
      }
      if (best) topXs.push(best[0]);
    }
    const inMid = topXs.length ? topXs.filter((x) => x > 180 && x < 460).length / topXs.length : 1.0;
    const bowN = pickupBow != null ? countGreaterRange(pickupBow, i, j, 0.5) : 0;
    if (inMid < 0.18 && armM < 0.0 && bowN >= 2) continue;
    filtered.push([a, b]);
  }
  return extendRearViewTails(filtered, frames, impacts, raw, pickupBow, duration, impRate);
}

function dropCourtEntries(spans, frames, raw, nCore) {
  const medNc = nCore.length ? median(nCore) : 0.0;
  if (medNc < 3.0) return spans;
  const kept = [];
  for (const [a, b] of spans) {
    if (b - a >= 5.0) { kept.push([a, b]); continue; }
    const i0 = Math.max(0, roundHalfEven(a * FPS));
    const i1 = Math.min(raw.length, roundHalfEven(b * FPS));
    if (i1 - i0 < 5) { kept.push([a, b]); continue; }
    const preStart = Math.max(0, i0 - 25);
    const preLen = i0 - preStart;
    if (
      preLen >= 10 &&
      meanRange(nCore, preStart, i0) < 0.55 * medNc &&
      percentile(raw.subarray(i0, i1), 80) < 0.60 &&
      isStraightWalkSpan(frames.slice(i0, i1))
    ) continue;
    kept.push([a, b]);
  }
  return kept;
}

// ---------- 主流程 ----------
export function detect(frames, impacts, duration, before = 1.0, after = 0.7, opts = {}) {
  const { thumbnails = null, clusters: clustersIn = null, trace = null } = opts;
  const tr = trace || (() => {});
  const n = frames.length;
  if (!n) return [];
  const clusters = clustersIn == null ? cameraClusters(thumbnails) : clustersIn;
  const isFixedCam = !clusters.length;
  const court = parseCourt(frames, isFixedCam);
  const [raw, wrists, edge, nCore, farBoost] = courtSignals(court);
  const rawMin = minRange(raw), rawMax = maxRange(raw);
  if (rawMax - rawMin < 1e-5) return [];

  let emptyCount = 0;
  for (let i = 0; i < n; i++) if (nCore[i] === 0) emptyCount++;
  const emptyRatio = emptyCount / n;
  let anyImp = false;
  for (let i = 0; i < impacts.length; i++) if (impacts[i] !== 0) { anyImp = true; break; }
  let impRate = 0.0;
  if (anyImp) {
    let c = 0;
    for (let i = 0; i < n; i++) if (impacts[i] > 0.65) c++;
    impRate = c / n;
  }
  if (isFixedCam && emptyRatio >= 0.45 && emptyRatio < 0.96 && rawMax > 0.50 && impRate > 0.02 && impRate < 0.25) {
    const hits = flatnonzeroRange(impacts, (v) => v > 0.65);
    const audioSpans = [];
    for (const g of groups(hits, Math.trunc(2.4 * FPS))) {
      if (g.length >= 4 && (g[g.length - 1] - g[0]) >= Math.trunc(1.6 * FPS)) {
        const a = Math.max(0.0, g[0] / FPS - Math.min(before, 0.7));
        const b = Math.min(duration, (g[g.length - 1] + 1) / FPS + Math.min(after, 0.7));
        audioSpans.push([pyRound(a, 3), pyRound(b, 3)]);
      }
    }
    if (audioSpans.length) return mergeSorted(audioSpans);
  }

  // support = convolve(impacts, [.5,1,.5], 'full')[1:-1].clip(0,1)
  const conv = convolveFull(impacts, [0.5, 1, 0.5]);
  const support = new Float64Array(n);
  for (let i = 0; i < n; i++) support[i] = clip(conv[i + 1], 0, 1);

  const moving = [], idle = [];
  for (let i = 0; i < n; i++) {
    if (raw[i] > 0.45) moving.push(impacts[i]);
    if (raw[i] < 0.1) idle.push(impacts[i]);
  }
  const mr = moving.length ? moving.filter((v) => v > 0.8).length / moving.length : 0;
  const ir = idle.length ? idle.filter((v) => v > 0.8).length / idle.length : 0;
  const clear = moving.length >= 30 && idle.length >= 50 && mr > Math.max(0.12, 3 * ir);
  const noisyAudio = (!clear) && impRate > 0.25;
  const audioW = noisyAudio ? 0.06 : 0.23;
  const scoreArr = new Float64Array(n);
  for (let i = 0; i < n; i++) scoreArr[i] = raw[i] + audioW * support[i] * (raw[i] > 0.1 ? 1 : 0);
  const convS = convolveFull(scoreArr, [0.2, 0.2, 0.2, 0.2, 0.2]);
  const smooth = new Float64Array(n);
  for (let i = 0; i < n; i++) smooth[i] = convS[i + 2];
  const threshold = clip(0.4 * percentile(smooth, 95), 0.28, 0.55);
  const instant = new Uint8Array(n);
  for (let i = 0; i < n; i++) if (raw[i] > 0.4 && impacts[i] > 0.8 && clear) instant[i] = 1;
  const quiet = !anyImp;
  if (quiet) {
    for (let i = 0; i < n; i++) {
      if (!(raw[i] > 0.46)) continue;
      if (
        i >= 10 && meanRange(raw, i - 10, i) < 0.05 &&
        maxRange(wrists, i - 2, i + 2) > -0.06
      ) {
        let cnt = 0;
        for (let f = i - 10; f < i; f++) if (athletes(frames[f]).length > 0) cnt++;
        if (cnt >= 8) instant[i] = 1;
      }
    }
  }

  let pStart = null, pEnd = null, allFrozen = null, allWalk = null, maxArms = null, pickupBow = null, allStill = null;
  let quietMaskFixed = null;
  if (isFixedCam) {
    quietMaskFixed = quietWindows(impacts);
    [pStart, pEnd, allFrozen, allWalk, maxArms, pickupBow, allStill] = analyzeBoundaries(
      frames, impacts, { return_still: true, court, quiet_mask: quietMaskFixed },
    );
  }

  const rawGroups = [];
  const spansClear = [];
  const condIdx = [];
  for (let i = 0; i < n; i++) if (smooth[i] > threshold || instant[i]) condIdx.push(i);
  for (const group of groups(condIdx, clear ? 8 : 10)) {
    const left = group[0];
    const right = group[group.length - 1] + 1;
    const peak = maxOver(smooth, group);
    const start = left / FPS, end = right / FPS;
    const anyInstant = group.some((g) => instant[g]);
    if (clear) {
      const strongLen = countGreaterRange(impacts, left, right, 0.65);
      const strongPadLen = countGreaterRange(impacts, Math.max(0, left - 2), right + 2, 0.65);
      if (peak < 0.46 || group.length < 4) {
        let setupCnt = 0;
        for (let f = Math.max(0, left - 10); f < left; f++) if (athletes(frames[f]).length > 0) setupCnt++;
        if (
          !anyInstant || setupCnt < 6 ||
          (spansClear.length && start - spansClear[spansClear.length - 1][1] < 3)
        ) continue;
        if (pStart != null) {
          const loC = Math.max(0, left - 2), hiC = Math.min(pStart.length, right + 2);
          if (
            maxWithInitial(pStart, loC, hiC, 0) < 0.62 &&
            maxWithInitial(pEnd, loC, hiC, 0) < 0.60
          ) continue;
        }
      }
      if (strongLen === 0 && peak < 0.65) continue;
      if (
        strongPadLen < 2 && group.length <= 5 &&
        maxOver(raw, group) < 0.75 && maxOver(wrists, group) < 0.0
      ) continue;
      spansClear.push([start - before, end + after]);
    } else {
      let confirmedBurst = false;
      if (isFixedCam && !noisyAudio && pStart != null && allWalk != null) {
        const loB = Math.max(0, left - 4), hiB = Math.min(raw.length, right + 4);
        const rmx = maxWithInitial(raw, loB, hiB, 0.0);
        confirmedBurst = (
          (rmx >= 0.68 || (
            rmx >= 0.64 &&
            maxWithInitial(pStart, loB, hiB, 0.0) >= 0.85 &&
            maxWithInitial(pEnd, loB, hiB, 0.0) >= 0.80
          )) &&
          maxWithInitial(impacts, loB, hiB, 0.0) >= 0.80 &&
          maxWithInitial(wrists, loB, hiB, -0.3) >= 0.05 &&
          maxWithInitial(pStart, loB, hiB, 0.0) >= 0.78 &&
          maxWithInitial(pEnd, loB, hiB, 0.0) >= 0.66 &&
          meanRange(allWalk, loB, hiB) < 0.25
        );
      }
      let allQuiet = true;
      if (quietMaskFixed) for (let t = left; t < right; t++) if (!quietMaskFixed[t]) { allQuiet = false; break; }
      else allQuiet = false;
      const silentSwing = isFixedCam && group.length >= 7 && peak >= 0.40 && allQuiet &&
        sumRange(allStill, Math.max(0, left - 3 * FPS), left) >= FPS &&
        maxRange(raw, left, right) >= 0.80 &&
        maxRange(pStart, left, right) >= 0.90 &&
        maxRange(pEnd, left, right) >= 0.90;
      const sustainedRally = isFixedCam && pStart != null && allWalk != null &&
        ((group.length >= 9 && peak >= 0.48) || silentSwing) &&
        maxWithInitial(wrists, left, right, -0.3) >= 0.10 &&
        maxWithInitial(pStart, left, right, 0.0) >= 0.80 &&
        maxWithInitial(pEnd, left, right, 0.0) >= 0.80 &&
        meanRange(allWalk, left, right) < 0.15;
      const rawGroupMax = maxOver(raw, group);
      const peakTh = rawGroupMax >= 0.80
        ? Math.max(0.46, threshold + 0.12)
        : Math.max(0.46, threshold + 0.15);
      if (!anyInstant && !confirmedBurst && !sustainedRally && (peak < peakTh || group.length < 4)) continue;
      if (
        !anyInstant && !confirmedBurst && group.length < 9 && peak < 0.6 && rawGroupMax < 0.8 &&
        (group.length < 5 || maxRange(wrists, Math.max(0, left - 2), right + 1) < -0.12)
      ) continue;
    }
    rawGroups.push([left, right]);
  }

  // 回合中段分裂修复
  if (isFixedCam && rawGroups.length > 1 && pEnd != null) {
    const merged = [rawGroups[0]];
    for (let gi = 1; gi < rawGroups.length; gi++) {
      const [left, right] = rawGroups[gi];
      const [pl, pr] = merged[merged.length - 1];
      const gf = left - pr;
      if (gf <= 28) {
        let deadFrames = 0;
        for (let t = pr; t < left; t++) {
          if (allStill != null && allStill[t] > 0.5 && raw[t] < 0.15 && smooth[t] < 0.08 && pStart[t] < 0.35) deadFrames++;
        }
        const deadGap = allStill != null && gf >= 8 && deadFrames >= 7;
        const highClear = !deadGap && gf <= 20 &&
          maxWithInitial(raw, pr, left, 0) > 0.70 &&
          maxWithInitial(wrists, pr, left, -0.3) > -0.12 &&
          countGreaterRange(impacts, pr, left, 0.80) > 0 &&
          meanRange(pEnd, pr, left) > 0.25;
        let edgeCnt = 0;
        for (let t = pr; t < left; t++) if (edge[t] && nCore[t] <= 1) edgeCnt++;
        const edgeChase = edgeCnt >= Math.max(4, Math.trunc(0.35 * gf)) && countGreaterRange(impacts, pr, left, 0.75) >= 3;
        if (highClear || edgeChase) {
          merged[merged.length - 1][1] = right;
          continue;
        }
      }
      merged.push([left, right]);
    }
    rawGroups.length = 0;
    rawGroups.push(...merged);
  }

  let spans = [];
  let farProtected = [];
  const spanRawBounds = [];
  for (const rg of rawGroups) {
    let [left, right] = rg;
    let farEndT = 0.0;
    if (!clear && isFixedCam) {
      let ext = right;
      while (ext < Math.min(raw.length, right + 25)) {
        const winEnd = Math.min(raw.length, ext + 12);
        let idxLast = -1;
        for (let t = ext; t < winEnd; t++) if (farBoost[t] > 0.55) idxLast = t - ext;
        if (idxLast >= 0 && maxWithInitial(impacts, ext, winEnd, 0) > 0.75) {
          ext = ext + idxLast + 1;
        } else break;
      }
      if (ext > right) {
        const win2End = Math.min(raw.length, ext + 10);
        let idx2Last = -1;
        for (let t = ext; t < win2End; t++) if (raw[t] > 0.35 && impacts[t] > 0.80) idx2Last = t - ext;
        if (idx2Last >= 0) ext = ext + idx2Last + 1;
        right = ext;
        farEndT = right / FPS + after;
      }
    }
    let start = left / FPS, end = right / FPS;
    if (clear) {
      let curL = left;
      while (curL > 0) {
        const winLo = Math.max(0, curL - 14);
        let firstHit = -1;
        for (let t = winLo; t < curL; t++) if (impacts[t] > 0.65) { firstHit = t; break; }
        if (firstHit < 0) break;
        const cand = firstHit;
        if (curL - cand > 0) {
          const segSm = smooth.subarray(cand, curL);
          const segPs = pStart != null ? pStart.subarray(cand, curL) : new Float64Array([1]);
          if (
            segSm.length &&
            maxRange(segSm) > 0.30 &&
            maxRange(segPs) > 0.70 &&
            meanRange(segSm) > 0.10
          ) curL = cand;
          else break;
        } else break;
      }
      left = curL;
      start = left / FPS;
      const strong = [];
      for (let t = left; t < right; t++) if (impacts[t] > 0.65) strong.push(t - left);
      const priorLo = Math.max(0, left - 11);
      const prior = [];
      for (let t = priorLo; t < left; t++) if (impacts[t] > 0.65) prior.push(t - priorLo);
      if (prior.length >= 2) start = Math.min(start, (priorLo + prior[0]) / FPS + 0.5);
      else if (strong.length && strong[0] <= 1) start -= 0.6;
      else start -= 0.25;
      if (strong.length) {
        const last = (left + strong[strong.length - 1]) / FPS;
        if (end - last <= 0.6) end += 0.3;
        else if (end - last >= 1.0) end = Math.max(end, Math.min(end + 0.65, last + 2.2));
      }
    } else {
      if (quiet || moving.length < 0.18 * raw.length) {
        start -= 0.65;
        end += 0.6;
        let tailLast = -1;
        for (let t = right; t < right + 8 && t < n; t++) if (raw[t] > 0.5) tailLast = t - right;
        if (tailLast >= 0) end = Math.max(end, (right + tailLast + 1) / FPS);
        while (left > 1 && left / FPS > start - 0.8 && smooth[left - 1] > 0.12) left -= 1;
        start = Math.min(start, left / FPS);
      } else if (isFixedCam && pStart != null && allStill != null && allWalk != null) {
        const minT = spans.length ? spans[spans.length - 1][1] + 1.25 + before : 0.0;
        let curL = left;
        while (
          curL > 0 && (left - curL) < Math.trunc(3.0 * FPS) &&
          (curL - 1) / FPS > minT && smooth[curL - 1] > 0.18 &&
          allStill[curL - 1] < 0.5 && allWalk[curL - 1] < 0.5
        ) curL--;
        if (curL < left) { left = curL; start = Math.min(start, left / FPS); }
      }
    }
    let a = Math.max(0.0, start - before);
    let b = Math.min(duration, end + after);
    if (spans.length && a <= spans[spans.length - 1][1] + 1.25) {
      const [prevL, prevR] = spanRawBounds[spanRawBounds.length - 1];
      let deadValley = false;
      if (isFixedCam && pStart != null && allStill != null && left - prevR >= 8) {
        let deadFrames = 0;
        for (let t = prevR; t < left; t++) {
          if (allStill[t] > 0.5 && raw[t] < 0.15 && smooth[t] < 0.08 && pStart[t] < 0.35) deadFrames++;
        }
        let stillLow = 0;
        for (let t = prevR; t < left; t++) {
          if (allStill[t] > 0.5 && pStart[t] < 0.35 && pEnd[t] < 0.35) stillLow++;
        }
        const briefStill = (prevR - prevL) <= 3 &&
          meanRange(allStill, prevR, left) >= 0.80 &&
          minWithInitial(smooth, prevR, left, 1.0) < 0.08 &&
          stillLow >= 5;
        if (deadFrames >= 7 || briefStill) deadValley = true;
      }
      if (deadValley) {
        const mid = (prevR + left) / (2.0 * FPS);
        const lastSpan = spans[spans.length - 1];
        lastSpan[1] = pyRound(Math.min(lastSpan[1], mid - 0.05), 3);
        a = Math.max(a, mid + 0.05);
      } else {
        const popped = spans.pop();
        a = popped[0];
        farEndT = Math.max(farEndT, farProtected.pop());
        const poppedBounds = spanRawBounds.pop();
        left = poppedBounds[0];
      }
    }
    spans.push([pyRound(a, 3), pyRound(b, 3)]);
    farProtected.push(farEndT);
    spanRawBounds.push([left, right]);
  }

  tr('before_short', spans);
  let shortExtra = [];
  if (clear) {
    for (const [start, end] of shortReturns(smooth, raw, wrists, impacts, spans, { min_raw: 0.45, min_wrist: 0.0 })) {
      const loC = Math.max(0, Math.trunc(start * FPS) - 2);
      const hiC = pStart != null ? Math.min(pStart.length, Math.trunc(end * FPS) + 2) : 0;
      if (pStart == null || maxWithInitial(pStart, loC, hiC, 0) >= 0.65) {
        shortExtra.push([
          pyRound(Math.max(0.0, start - Math.min(before, 0.9)), 3),
          pyRound(Math.min(duration, end + Math.min(after, 0.7)), 3),
        ]);
      }
    }
  } else {
    const res = refineWithFar(spans, farProtected, smooth, wrists, impacts, duration, before, after, pEnd);
    spans = res[0];
    farProtected = res[1];
    tr('after_refine_far', spans);
    if (moving.length < 0.2 * raw.length && meanBoolRange(impacts, 0, n, (v) => v > 0.55) < 0.2) {
      for (const [start, end] of shortReturns(smooth, raw, wrists, impacts, spans)) {
        shortExtra.push([
          pyRound(Math.max(0.0, start - Math.min(before, 0.5)), 3),
          pyRound(Math.min(duration, end + Math.min(after, 0.4)), 3),
        ]);
      }
    }
  }

  if (clusters.length) {
    if (shortExtra.length) spans = mergeSorted(spans.concat(shortExtra));
    const shots = selectShots(thumbnails, smooth, { clusters });
    if (shots.length) {
      const cuts = new Set();
      for (const [l, r] of shots) { cuts.add(l); cuts.add(r); }
      const boundary = analyzeBoundaries(frames, impacts, {
        is_fixed_cam: false, cut_frames: Array.from(cuts), return_still: true, court,
      });
      return courtPlay(thumbnails, smooth, spans, duration, before, after, { shots, boundary });
    }
  }

  if (spans.length && pStart != null) {
    const preTrimSpans = spans.map(([x, y]) => [x, y]);
    let trimKw = {};
    if (clear) trimKw = { th_s: 0.56, th_e: 0.54, pad_l: 1.35, pad_r: 1.10 };
    else if (noisyAudio) trimKw = { th_s: 0.60, pad_l: 1.15 };
    spans = trimSpans(spans, farProtected, pStart, pEnd, allFrozen, allWalk, duration, {
      max_arms: maxArms, pickup_bow: pickupBow, all_still: allStill, impacts, noisy_audio: noisyAudio, ...trimKw,
    });
    tr('after_trim', spans);
    if (isFixedCam && spans.length) spans = dropCourtEntries(spans, frames, raw, nCore);
    if (isFixedCam && !clear && allStill != null && allWalk != null) {
      const depthExtra = postStillDepthBursts(frames, raw, pStart, allWalk, allStill, preTrimSpans, duration, before, after);
      if (depthExtra.length) shortExtra = shortExtra.concat(depthExtra);
    }
  }
  if (shortExtra.length) spans = mergeSorted(spans.concat(shortExtra), clear ? 1.5 : 0.0);
  tr('before_refine_fixed', spans);
  if (isFixedCam && spans.length && pStart != null) {
    spans = refineFixedCam(spans, frames, impacts, raw, smooth, wrists, nCore, pStart, pEnd, allWalk, maxArms, pickupBow, allStill, duration, before, after, { noisyAudio, impRate });
    tr('after_refine_fixed', spans);
  }
  if (isFixedCam && impRate > 0 && impRate < 0.25) {
    const extra = shortExchanges(spans, smooth, wrists, impacts, nCore, pStart, pEnd, allStill, allWalk, pickupBow, duration, before, after);
    tr('short_exchanges', extra);
    if (extra.length) spans = mergeSorted(spans.concat(extra));
  }
  return spans;
}
