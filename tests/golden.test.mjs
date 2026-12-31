// 内核回归：用 Python 原版 rallycut 0.9.1 在真实视频（60s 片段）上导出的夹具，
// 逐项比对 JS 内核的 onset / 特征 / 边界概率 / spans。

import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import {
  audioOnsets, parseCourt, courtSignals, analyzeBoundaries, quietWindows, detect, FPS,
} from '../src/kernel/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES = path.resolve(__dirname, './fixtures');
const FIX = process.env.RALLYCUT_FIXTURE || path.join(FIXTURES, 'py_sample60.json');
const PCM = process.env.RALLYCUT_PCM || path.join(FIXTURES, 'ref16k.pcm');

let failed = 0;
function check(name, cond, detail = '') {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
  if (!cond) failed++;
}
function corr(a, b) {
  const n = Math.min(a.length, b.length);
  let sa = 0, sb = 0;
  for (let i = 0; i < n; i++) { sa += a[i]; sb += b[i]; }
  const ma = sa / n, mb = sb / n;
  let cov = 0, va = 0, vb = 0, maxd = 0;
  for (let i = 0; i < n; i++) {
    const x = a[i] - ma, y = b[i] - mb;
    cov += x * y; va += x * x; vb += y * y;
    const d = Math.abs(a[i] - b[i]);
    if (d > maxd) maxd = d;
  }
  return { corr: cov / Math.sqrt(va * vb + 1e-30), maxd };
}

if (!existsSync(FIX)) {
  console.error('缺少夹具：', FIX, '\n可通过 RALLYCUT_FIXTURE / RALLYCUT_PCM 指定路径');
  process.exit(2);
}
const fx = JSON.parse(readFileSync(FIX, 'utf8'));
const n = fx.frames.length;
console.log(`fixture: ${fx.video}  frames=${n}  duration=${fx.duration}  spans=${JSON.stringify(fx.spans)}`);

// ---------- 1. 音频 onset ----------
{
  const buf = readFileSync(PCM);
  const pcm = new Int16Array(buf.buffer, buf.byteOffset, Math.floor(buf.byteLength / 2));
  const t0 = performance.now();
  const hits = audioOnsets(pcm, n);
  const ms = performance.now() - t0;
  const ref = Float64Array.from(fx.hits);
  const { corr: c, maxd } = corr(hits, ref);
  let okN = 0;
  for (let i = 0; i < n; i++) if (Math.abs(hits[i] - ref[i]) > 0.01) okN++;
  check('audio onset 与 Python 一致', maxd < 5e-3, `max|Δ|=${maxd.toExponential(2)} corr=${c.toFixed(6)} 超0.01帧=${okN} (${ms.toFixed(0)}ms)`);
}

// ---------- 2. 特征层 ----------
const frames = fx.frames.map((rows) => rows.map((row) => Float32Array.from(row)));
const hits = Float64Array.from(fx.hits);
let court, sig;
{
  const t0 = performance.now();
  court = parseCourt(frames, true);
  sig = courtSignals(court);
  const ms = performance.now() - t0;
  const [raw, wrists, edge, nCore, farBoost] = sig;
  const d = fx.diag;
  const rawC = corr(raw, d.raw);
  const wrC = corr(wrists, d.wrists);
  let ncMis = 0;
  for (let i = 0; i < n; i++) if (nCore[i] !== d.n_core[i]) ncMis++;
  check('parse_court med_h', Math.abs(court.median_height - d.med_h) < 1e-3, `js=${court.median_height} py=${d.med_h}`);
  check('_court_signals raw', rawC.maxd < 1e-5, `max|Δ|=${rawC.maxd.toExponential(2)} corr=${rawC.corr.toFixed(8)} (${ms.toFixed(0)}ms)`);
  check('_court_signals wrists', wrC.maxd < 1e-5, `max|Δ|=${wrC.maxd.toExponential(2)}`);
  check('_court_signals n_core', ncMis === 0, `mismatch=${ncMis}`);
}

// ---------- 3. 边界概率 ----------
{
  const qm = quietWindows(hits);
  const t0 = performance.now();
  const [ps, pe, af, aw, ma, pb, ast] = analyzeBoundaries(frames, hits, { return_still: true, court, quiet_mask: qm });
  const ms = performance.now() - t0;
  const d = fx.diag;
  const psC = corr(ps, d.p_start);
  const peC = corr(pe, d.p_end);
  check('analyze_boundaries p_start', psC.maxd < 2e-4, `max|Δ|=${psC.maxd.toExponential(2)} corr=${psC.corr.toFixed(8)} (${ms.toFixed(0)}ms)`);
  check('analyze_boundaries p_end', peC.maxd < 2e-4, `max|Δ|=${peC.maxd.toExponential(2)} corr=${peC.corr.toFixed(8)}`);
  for (const [name, arr, ref] of [['all_frozen', af, d.all_frozen], ['all_walk', aw, d.all_walk], ['all_still', ast, d.all_still], ['max_arms', ma, d.max_arms], ['pickup_bow', pb, d.pickup_bow]]) {
    let mis = 0;
    for (let i = 0; i < n; i++) if (Math.abs(arr[i] - ref[i]) > 1e-3) mis++;
    check(`analyze_boundaries ${name}`, mis === 0, `mismatch=${mis}`);
  }
}

// ---------- 4. 端到端 spans（给定 Python poses + hits） ----------
{
  const t0 = performance.now();
  const spans = detect(frames, hits, fx.duration, fx.before, fx.after, { thumbnails: null, clusters: [] });
  const ms = performance.now() - t0;
  const ref = fx.spans;
  const same = spans.length === ref.length && spans.every((s, i) => Math.abs(s[0] - ref[i][0]) < 0.0011 && Math.abs(s[1] - ref[i][1]) < 0.0011);
  console.log('js spans:', JSON.stringify(spans));
  console.log('py spans:', JSON.stringify(ref));
  check('detect spans', same, `${spans.length}/${ref.length} 回合，用时 ${ms.toFixed(0)}ms`);
  let maxd = 0;
  if (spans.length === ref.length) {
    for (let i = 0; i < spans.length; i++) maxd = Math.max(maxd, Math.abs(spans[i][0] - ref[i][0]), Math.abs(spans[i][1] - ref[i][1]));
  }
  check('spans 边界误差 ≤ 1ms', same, `max|Δ|=${maxd.toFixed(4)}s`);
}

console.log(failed ? `\n${failed} 项失败` : '\n全部通过');
process.exit(failed ? 1 : 0);
