// 65 抽头 Kaiser 窗 sinc 多相重采样器（对齐 Android/iOS 移植的 SincResampler.kt）
// 用于把解码后的 48 kHz 单声道 PCM 重采样到 16 kHz，尽量贴近 ffmpeg swr 的输出。

const TAPS = 65;
const HALF = 32;
const PHASES = 1024;
const CUTOFF = 0.97;
const BETA = 4.0;
const HALF_SPAN = (TAPS - 1) / 2.0;
const PI = Math.PI;

function besselI0(x) {
  let sum = 1.0;
  let term = 1.0;
  const q = (x * x) / 4.0;
  for (let k = 1; k <= 30; k++) {
    term *= q / (k * k);
    sum += term;
    if (term < 1e-16 * sum) break;
  }
  return sum;
}

function designRow(frac, cut) {
  const row = new Float64Array(TAPS);
  const i0b = besselI0(BETA);
  let sum = 0;
  for (let k = 0; k < TAPS; k++) {
    const d = k - HALF - frac;
    const t = d / HALF_SPAN;
    if (Math.abs(t) >= 1.0) continue;
    const win = besselI0(BETA * Math.sqrt(1.0 - t * t)) / i0b;
    const u = cut * d;
    const sinc = Math.abs(u) < 1e-12 ? 1.0 : Math.sin(PI * u) / (PI * u);
    const v = cut * sinc * win;
    row[k] = v;
    sum += v;
  }
  if (sum !== 0.0) {
    for (let k = 0; k < TAPS; k++) row[k] /= sum;
  }
  return row;
}

let tableCacheKey = '';
let tableCache = null;

function tableFor(srcRate, dstRate) {
  const cut = CUTOFF * Math.min(1.0, dstRate / srcRate);
  const key = cut.toFixed(9);
  if (tableCache && tableCacheKey === key) return tableCache;
  const rows = new Array(PHASES + 1);
  for (let q = 0; q <= PHASES; q++) rows[q] = designRow(q / PHASES, cut);
  tableCache = rows;
  tableCacheKey = key;
  return rows;
}

/**
 * 整段重采样（Int16 单声道）。
 * @param {Int16Array} mono
 * @param {number} srcRate
 * @param {number} dstRate
 * @returns {Int16Array}
 */
export function resampleSinc(mono, srcRate, dstRate) {
  if (srcRate === dstRate || !mono.length) return mono;
  const outLen = Math.floor((mono.length * dstRate) / srcRate);
  if (outLen <= 0) return new Int16Array(0);
  const out = new Int16Array(outLen);
  const rows = tableFor(srcRate, dstRate);
  const step = srcRate / dstRate;
  const totalIn = mono.length;
  for (let o = 0; o < outLen; o++) {
    const p = o * step;
    const base = Math.floor(p);
    const frac = p - base;
    const ph = frac * PHASES;
    let q0 = Math.floor(ph);
    const w = ph - q0;
    if (q0 >= PHASES) q0 = PHASES - 1;
    const r0 = rows[q0];
    const r1 = rows[q0 + 1];
    const start = base - HALF;
    let acc = 0.0;
    if (w === 0.0) {
      for (let k = 0; k < TAPS; k++) {
        const gi = start + k;
        if (gi < 0 || gi >= totalIn) continue;
        acc += mono[gi] * r0[k];
      }
    } else {
      const w1 = 1.0 - w;
      for (let k = 0; k < TAPS; k++) {
        const gi = start + k;
        if (gi < 0 || gi >= totalIn) continue;
        acc += mono[gi] * (r0[k] * w1 + r1[k] * w);
      }
    }
    let v = Math.round(acc);
    if (v < -32768) v = -32768;
    else if (v > 32767) v = 32767;
    out[o] = v;
  }
  return out;
}
