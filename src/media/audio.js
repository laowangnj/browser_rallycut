// 主线程：用 WebAudio 解码视频音轨为 48 kHz 单声道，再经 sinc 多相重采样到 16 kHz Int16 PCM，
// 供 Worker 计算击球 onset（对齐 Python 侧 ffmpeg 16k 单声道 PCM 与 Android/iOS 移植）。

import { resampleSinc } from './sinc.js';

/**
 * @param {File} file
 * @returns {Promise<Int16Array|null>} 16k 单声道 PCM（int16），无音轨/解码失败返回 null
 */
export async function decodeAudioMono16k(file) {
  const OAC = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  if (!OAC) return null;
  let ab;
  try {
    ab = await file.arrayBuffer();
  } catch (_) {
    return null;
  }
  let buf;
  try {
    // 以 48 kHz 解码（避免浏览器内部重采样），再由 sinc 重采样到 16 kHz
    const ctx = new OAC(2, 1, 48000);
    buf = await ctx.decodeAudioData(ab);
  } catch (_) {
    return null;
  }
  if (!buf || !buf.length) return null;
  const n = buf.length;
  const ch = buf.numberOfChannels;
  const monoF = new Float32Array(n);
  for (let c = 0; c < ch; c++) {
    const d = buf.getChannelData(c);
    for (let i = 0; i < n; i++) monoF[i] += d[i] / ch;
  }
  // float [-1,1] → int16（×32768 后取整并截幅，接近 ffmpeg swr 的 s16 转换）
  const mono = new Int16Array(n);
  for (let i = 0; i < n; i++) {
    let v = Math.round(monoF[i] * 32768);
    if (v > 32767) v = 32767;
    else if (v < -32768) v = -32768;
    mono[i] = v;
  }
  const sr = buf.sampleRate;
  if (sr === 16000) return mono;
  return resampleSinc(mono, sr, 16000);
}
