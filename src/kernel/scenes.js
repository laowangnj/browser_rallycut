// 机位聚类与多机位镜头过滤：逐行移植 rallycut/scenes.py。

import {
  FPS, percentile, linspaceInt, groups, flatnonzeroRange, maxWithInitial,
  meanRange, maxRange, pyRound, roundHalfEven,
} from './num.js';
import { trimSpans } from './boundary.js';

const PIX = 400;
const DIM = 1200;

/** 每像素 RGB L1 均值 → 80 分位（与 scenes._pixel_diff 一致，输入为 Uint8Array(1200)）。 */
function pixelDiff(x, ref) {
  const vals = new Float64Array(PIX);
  for (let p = 0; p < PIX; p++) {
    const o = p * 3;
    vals[p] = (Math.abs(x[o] - ref[o]) + Math.abs(x[o + 1] - ref[o + 1]) + Math.abs(x[o + 2] - ref[o + 2])) / 3;
  }
  return percentile(vals, 80);
}

/** x_flat 两个 1200 维向量逐元素平均绝对差。 */
function flatMeanAbs(a, b) {
  let s = 0;
  for (let i = 0; i < DIM; i++) s += Math.abs(a[i] - b[i]);
  return s / DIM;
}

/**
 * @param {Uint8Array[]} thumbnails 每项 20×20×3 RGB
 * @returns {Array<Array<[number, number]>>}
 */
export function cameraClusters(thumbnails, maxClusters = 4) {
  if (!thumbnails || thumbnails.length < FPS * 10) return [];
  const n = thumbnails.length;
  const change = new Float64Array(n - 1);
  for (let i = 1; i < n; i++) change[i - 1] = flatMeanAbs(thumbnails[i], thumbnails[i - 1]);

  const sc = Math.min(n, 220);
  const sampleIdx = linspaceInt(0, n - 1, sc);
  const sample = Array.from(sampleIdx, (i) => thumbnails[i]);
  const remaining = new Uint8Array(sc).fill(1);
  const clusters = [];

  for (let iter = 0; iter < maxClusters; iter++) {
    const idxs = [];
    for (let i = 0; i < sc; i++) if (remaining[i]) idxs.push(i);
    if (idxs.length < 4) break;
    const sub = idxs.map((i) => sample[i]);
    const neighbors = new Int32Array(sub.length);
    let maxN = -1;
    for (let a = 0; a < sub.length; a++) {
      let cnt = 0;
      for (let b = 0; b < sub.length; b++) if (pixelDiff(sub[a], sub[b]) < 7) cnt++;
      neighbors[a] = cnt;
      if (cnt > maxN) maxN = cnt;
    }
    if (maxN < Math.max(4, 0.08 * sc)) break;
    let bestI = 0;
    for (let a = 0; a < sub.length; a++) if (neighbors[a] === maxN) { bestI = a; break; }
    const reference = sub[bestI];
    for (const i of idxs) {
      if (pixelDiff(sample[i], reference) < 11) remaining[i] = 0;
    }
    const same = new Uint8Array(n);
    let sameCnt = 0;
    for (let i = 0; i < n; i++) {
      if (pixelDiff(thumbnails[i], reference) < 7) { same[i] = 1; sameCnt++; }
    }
    if (sameCnt / n > 0.93) return [];

    const transitions = [];
    let prev = 0;
    for (let i = 0; i < n; i++) {
      if (same[i] !== prev) { transitions.push(i); prev = same[i]; }
    }
    if (prev !== 0) transitions.push(n);

    const shots = [];
    let switches = 0;
    for (let b = 0; b + 1 < transitions.length; b += 2) {
      const start = transitions[b];
      const stop = transitions[b + 1];
      if (stop - start < 2 * FPS) continue;
      if (start) {
        const lo = Math.max(0, start - 4);
        const stepIn = Math.max(change[start - 1], flatMeanAbs(thumbnails[start], thumbnails[lo]));
        if (stepIn < 11) continue;
      }
      if (stop < n) {
        const hi = Math.min(n - 1, stop + 3);
        const stepOut = Math.max(change[stop - 1], flatMeanAbs(thumbnails[hi], thumbnails[stop - 1]));
        if (stepOut < 11) continue;
      }
      switches += (start > 0 ? 1 : 0) + (stop < n ? 1 : 0);
      shots.push([start, stop]);
    }
    const minCov = shots.length >= 2 ? 0.08 : 0.25;
    const cov = shots.reduce((s, [i, j]) => s + (j - i), 0);
    if (switches >= 2 && cov >= minCov * n) clusters.push(shots);
  }
  return clusters;
}

export function selectShots(thumbnails, score, opts = {}) {
  let clusters = opts.clusters;
  if (clusters == null) clusters = cameraClusters(thumbnails);
  if (!clusters.length) return [];
  let best = [];
  let bestEnergy = -1.0, bestCov = -1;
  for (const shots of clusters) {
    let energy = 0, cov = 0;
    for (const [l, r] of shots) {
      for (let i = l; i < r; i++) if (score[i] - 0.45 > 0) energy += score[i] - 0.45;
      cov += r - l;
    }
    if (energy > bestEnergy || (energy === bestEnergy && cov > bestCov)) {
      best = shots;
      bestEnergy = energy;
      bestCov = cov;
    }
  }
  return best;
}

export function courtPlay(thumbnails, score, spans, duration, before, after, opts = {}) {
  const cutBefore = opts.cut_before ?? -0.1;
  const cutAfter = opts.cut_after ?? -0.1;
  const boundary = opts.boundary ?? null;
  let shots = opts.shots;
  if (shots == null) shots = selectShots(thumbnails, score);
  if (!shots.length) return spans;

  const n = thumbnails.length;
  const result = [];
  let totalActive = 0;

  for (const [left, right] of shots) {
    const active = [];
    for (let i = left; i < right; i++) if (score[i] > 0.18) active.push(i - left);
    const peak = right > left ? maxRange(score, left, right) : 0.0;
    const minActive = peak >= 0.50 ? 3 : FPS;
    if (active.length < minActive || peak < 0.42) continue;
    totalActive += active.length;

    for (const run of groups(active, FPS * 5)) {
      let rpeak = -Infinity;
      for (const i of run) rpeak = Math.max(rpeak, score[left + i]);
      const rmin = rpeak >= 0.50 ? 3 : FPS;
      if (run.length < rmin || rpeak < 0.42) continue;
      const a = (left + run[0]) / FPS;
      const b = (left + run[run.length - 1] + 1) / FPS;
      let start = a - left / FPS < 5.5 ? left / FPS : a;
      let end = right / FPS - b < 3 ? right / FPS : b;
      const lo = left > 0 ? Math.max(0.0, left / FPS - cutBefore) : 0.0;
      const hi = right < n ? Math.min(duration, right / FPS + cutAfter) : duration;
      start = Math.max(lo, start - before);
      end = Math.min(hi, end + after);

      if (boundary != null) {
        const [pStart, pEnd, allFrozen, allWalk, maxArms, pickupBow, allStill] = boundary;
        const i0 = Math.max(0, roundHalfEven(start * FPS));
        const j0 = Math.min(n, roundHalfEven(end * FPS));
        if (
          j0 - i0 >= 8 && end - start <= 5.5 &&
          (meanRange(allWalk, i0, j0) >= 0.65 || meanRange(allStill, i0, j0) >= 0.85) &&
          maxWithInitial(maxArms, i0, j0, -0.3) < -0.05
        ) continue;
        for (const sg of groups(flatnonzeroRange(allStill, (v) => v > 0.5, i0, j0), 1)) {
          if (sg.length < 5) continue;
          const sSt = sg[0] - i0;
          const sEn = sg[sg.length - 1] + 1 - i0;
          if (
            sSt <= 15 && sEn <= 50 && (j0 - i0) - sEn >= 8 &&
            maxWithInitial(pStart, i0 + sEn, j0, 0.0) > 0.80
          ) {
            start = Math.max(lo, (i0 + sEn) / FPS - 1.05);
            break;
          }
        }
        const len = n;
        const psEff = new Float64Array(len), peEff = new Float64Array(len), frozenEff = new Float64Array(len);
        for (let i = 0; i < len; i++) {
          psEff[i] = pStart[i] * (1.0 - 0.65 * allStill[i]);
          peEff[i] = score[i] < 0.35 ? pEnd[i] * 0.55 : pEnd[i];
          frozenEff[i] = Math.max(allFrozen[i], allStill[i]);
        }
        const trimmed = trimSpans(
          [[pyRound(start, 3), pyRound(end, 3)]], [0.0], psEff, peEff, frozenEff, allWalk, duration,
          { max_arms: maxArms, pickup_bow: pickupBow, th_s: 0.55, th_e: 0.55, pad_l: 1.05, pad_r: 0.80 },
        );
        start = Math.max(lo, trimmed[0][0]);
        end = Math.min(hi, trimmed[0][1]);
        const ti0 = Math.max(0, roundHalfEven(start * FPS));
        const tj0 = Math.min(n, roundHalfEven(end * FPS));
        if (
          tj0 - ti0 >= 6 && end - start <= 4.5 &&
          meanRange(allStill, ti0, tj0) >= 0.85 && maxWithInitial(maxArms, ti0, tj0, -0.3) < -0.05
        ) continue;
      }
      if (result.length && start <= result[result.length - 1][1] + 1.0) {
        start = result.pop()[0];
      }
      result.push([pyRound(start, 3), pyRound(end, 3)]);
    }
  }
  let shotLen = 0;
  for (const [i, j] of shots) shotLen += j - i;
  if (totalActive < 0.15 * shotLen || !result.length) return spans;
  return result;
}
