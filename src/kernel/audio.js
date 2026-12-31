// 音频击球 onset：与 rallycut/audio.py 的 attacks() 数值等价。
// 输入：16 kHz 单声道 PCM（Int16Array）。输出：长度 = frames 的 [0,1] onset 曲线。

import { clip, median } from './num.js';

const N = 160; // 10 ms 帧
const K_LO = 2;
const K_HI = 80; // 不含
const BANDS = [[2, 10], [10, 30], [30, 55], [55, 80]];

let _table = null;
function tables() {
  if (_table) return _table;
  const win = new Float64Array(N);
  for (let n = 0; n < N; n++) win[n] = 0.5 - 0.5 * Math.cos((2 * Math.PI * n) / (N - 1));
  const cosT = new Float64Array((K_HI - K_LO) * N);
  const sinT = new Float64Array((K_HI - K_LO) * N);
  for (let k = K_LO; k < K_HI; k++) {
    const off = (k - K_LO) * N;
    for (let n = 0; n < N; n++) {
      const ang = (2 * Math.PI * k * n) / N;
      cosT[off + n] = Math.cos(ang);
      sinT[off + n] = Math.sin(ang);
    }
  }
  _table = { win, cosT, sinT };
  return _table;
}

/**
 * @param {Int16Array} pcm 16k 单声道 PCM
 * @param {number} length 视频帧数（5fps），输出长度 = length*20 个 10ms 帧
 * @returns {Float64Array} onsets 长度 = length
 */
export function audioOnsets(pcm, length) {
  const nFrames = Math.floor(pcm.length / N);
  const out = new Float64Array(length);
  if (nFrames < 12 || length <= 0) return out;
  const { win, cosT, sinT } = tables();
  const x = new Float64Array(N);
  const energy = new Float64Array(nFrames);
  const nb = BANDS.length;

  for (let f = 0; f < nFrames; f++) {
    const base = f * N;
    for (let n = 0; n < N; n++) x[n] = pcm[base + n] * win[n];
    let acc = 0;
    for (let b = 0; b < nb; b++) {
      const [a, e] = BANDS[b];
      let sumPow = 0;
      for (let k = a; k < e; k++) {
        const off = (k - K_LO) * N;
        let re = 0, im = 0;
        for (let n = 0; n < N; n++) {
          re += x[n] * cosT[off + n];
          im -= x[n] * sinT[off + n];
        }
        sumPow += re * re + im * im;
      }
      acc += 10 * Math.log10(1 + sumPow / (e - a));
    }
    energy[f] = acc / nb;
  }

  const n = energy.length;
  // background = convolve(pad(energy,(11,0),'edge'), ones(10)/10, 'valid')[:-2]
  const padded = new Float64Array(n + 11);
  for (let i = 0; i < n + 11; i++) padded[i] = energy[Math.max(0, i - 11)];
  const bg = new Float64Array(n);
  let s = 0;
  for (let i = 0; i < 10; i++) s += padded[i];
  for (let i = 0; i < n; i++) {
    if (i > 0) s += padded[i + 9] - padded[i - 1];
    bg[i] = s / 10;
  }
  const med = median(energy);
  const delta = new Float64Array(n);
  for (let i = 0; i < n; i++) delta[i] = energy[i] - 0.7 * bg[i] - 0.3 * med;

  const group = 20;
  const buf = new Float64Array(length * group);
  const m = Math.min(delta.length, buf.length);
  for (let i = 0; i < m; i++) buf[i] = delta[i];
  for (let i = 0; i < length; i++) {
    let mx = -Infinity;
    const o = i * group;
    for (let j = 0; j < group; j++) if (buf[o + j] > mx) mx = buf[o + j];
    out[i] = clip((mx - 8) / 7, 0, 1);
  }
  return out;
}
