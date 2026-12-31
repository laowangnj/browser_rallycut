// 浏览器端导出：MP4 解封装 → VideoDecoder 解码 → 按回合区间重排时间轴
// → VideoEncoder(H.264) / AudioEncoder(AAC，回退 Opus) 重新编码 → mp4-muxer 封装为 MP4。
// 与 GUI 的 ffmpeg 导出（libx264 crf19 + aac 160k）功能对齐：合并回合 MP4 / 单回合切片。

import * as MP4Box from '../../vendor/mp4box.all.mjs';
import { Muxer, ArrayBufferTarget } from '../../vendor/mp4-muxer.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

function abortError() {
  try { return new DOMException('已取消', 'AbortError'); } catch (_) { return new Error('已取消'); }
}

// ---------- 解封装 ----------
async function demuxVideo(file, onLog) {
  const mp4 = MP4Box.createFile();
  let info = null, videoTrack = null, trak = null, description = null;
  let err = null;
  let editOffset = 0;
  const samples = [];
  let resolveSamples = null;
  const samplesReady = new Promise((res) => { resolveSamples = res; });

  mp4.onError = (e) => { err = new Error('MP4 解析失败: ' + e); };
  mp4.onReady = (inf) => {
    info = inf;
    videoTrack = inf.videoTracks && inf.videoTracks[0];
    if (!videoTrack) { err = new Error('文件中没有视频轨道'); return; }
    trak = mp4.getTrackById(videoTrack.id);
    const edits = videoTrack.edits;
    if (edits && edits.length) {
      const e = edits.find((x) => x.media_time >= 0) || edits[0];
      if (e && e.media_time > 0) editOffset = e.media_time;
    }
    try {
      const entry = trak.mdia.minf.stbl.stsd.entries[0];
      const box = entry.avcC || entry.hvcC || entry.vpcC || entry.av1C;
      if (box) {
        const ds = new MP4Box.DataStream(undefined, 0, MP4Box.DataStream.BIG_ENDIAN);
        box.write(ds);
        description = new Uint8Array(ds.buffer, 8);
      }
    } catch (_) { /* 交给 decoder 自行判断 */ }
    mp4.onSamples = (id, user, list) => {
      if (id !== videoTrack.id) return;
      for (const s of list) {
        samples.push({
          data: s.data,
          cts: (s.cts - editOffset) / s.timescale,
          dts: s.dts / s.timescale,
          dur: s.duration / s.timescale,
          isSync: !!s.is_sync,
        });
      }
      if (videoTrack.nb_samples && samples.length >= videoTrack.nb_samples) resolveSamples();
    };
    mp4.setExtractionOptions(videoTrack.id, null, { nbSamples: 200 });
    mp4.start();
  };

  const CHUNK = 4 * 1024 * 1024;
  let offset = 0;
  while (offset < file.size) {
    const ab = await file.slice(offset, offset + CHUNK).arrayBuffer();
    ab.fileStart = offset;
    mp4.appendBuffer(ab);
    offset += CHUNK;
    if (err) throw err;
    await sleep(0);
  }
  mp4.flush();
  if (err) throw err;
  if (!info) throw new Error('无法解析该文件（仅支持 MP4 / MOV 容器）');
  if (videoTrack.nb_samples && samples.length < videoTrack.nb_samples) {
    await Promise.race([samplesReady, sleep(2500)]);
  }
  if (!samples.length) throw new Error('解封装未得到视频样本');

  const width = videoTrack.track_width || (videoTrack.video && videoTrack.video.width) || 0;
  const height = videoTrack.track_height || (videoTrack.video && videoTrack.video.height) || 0;
  const duration = info.duration / info.timescale || (samples[samples.length - 1].cts + samples[samples.length - 1].dur);
  if (!width || !height) throw new Error('无法获取视频尺寸');

  // 估算源帧率（解码顺序 dts 单调递增）
  const deltas = [];
  for (let i = 1; i < Math.min(samples.length, 91); i++) {
    const d = samples[i].dts - samples[i - 1].dts;
    if (d > 0.002) deltas.push(d);
  }
  deltas.sort((a, b) => a - b);
  const fps = deltas.length ? 1 / deltas[Math.floor(deltas.length / 2)] : 30;

  if (onLog) {
    onLog(`导出源：${videoTrack.codec} ${width}×${height} · ${duration.toFixed(2)}s · ${samples.length} 帧样本 · ~${fps.toFixed(2)} fps`, 'dim');
  }
  return {
    codec: videoTrack.codec, width, height, duration, fps,
    description, samples, nbSamples: videoTrack.nb_samples || samples.length,
  };
}

// ---------- 音频解码（48 kHz） ----------
async function decodeAudio48k(file, onLog) {
  const OAC = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  if (!OAC) return null;
  let buf;
  try {
    const ab = await file.arrayBuffer();
    const ctx = new OAC(2, 1, 48000);
    buf = await ctx.decodeAudioData(ab);
  } catch (e) {
    if (onLog) onLog(`音频解码失败，将仅导出视频：${e && e.message ? e.message : e}`, 'warn');
    return null;
  }
  if (!buf || !buf.length) return null;
  const sr = buf.sampleRate; // 48000
  const nch = buf.numberOfChannels;
  let channels;
  if (nch <= 2) {
    channels = [];
    for (let c = 0; c < nch; c++) channels.push(buf.getChannelData(c));
  } else {
    // >2 声道折叠为立体声
    const n = buf.length;
    const L = new Float32Array(n), R = new Float32Array(n);
    const w = 0.6 / Math.max(1, nch - 2);
    for (let c = 0; c < nch; c++) {
      const d = buf.getChannelData(c);
      if (c === 0) { for (let i = 0; i < n; i++) L[i] += d[i]; }
      else if (c === 1) { for (let i = 0; i < n; i++) R[i] += d[i]; }
      else { for (let i = 0; i < n; i++) { L[i] += d[i] * w; R[i] += d[i] * w; } }
    }
    channels = [L, R];
  }
  return { sampleRate: sr, channels, length: buf.length, numberOfChannels: channels.length };
}

// ---------- 编码配置协商 ----------
async function pickVideoConfig(info) {
  const encW = info.width - (info.width % 2);
  const encH = info.height - (info.height % 2);
  const fps = Math.min(60, Math.max(1, Math.round(info.fps || 30)));
  const pix = encW * encH;
  let codecs;
  if (pix <= 1280 * 720) codecs = ['avc1.64001f', 'avc1.4d001f', 'avc1.42001f'];
  else if (pix <= 1920 * 1080) codecs = ['avc1.640028', 'avc1.4d0028', 'avc1.42001f'];
  else if (pix <= 2560 * 1440) codecs = ['avc1.640032', 'avc1.4d0032', 'avc1.640028'];
  else codecs = ['avc1.640033', 'avc1.640034', 'avc1.4d0034', 'avc1.640028'];
  const bitrate = Math.round(Math.min(16e6, Math.max(1.5e6, pix * Math.min(fps, 60) * 0.12)));
  for (const accel of ['no-preference', 'prefer-software']) {
    for (const codec of codecs) {
      const cfg = {
        codec, width: encW, height: encH, bitrate, framerate: fps,
        hardwareAcceleration: accel, avc: { format: 'avc' },
        latencyMode: 'quality',
      };
      try {
        const s = await VideoEncoder.isConfigSupported(cfg);
        if (s && s.supported) return s.config || cfg;
      } catch (_) { /* 尝试下一个 */ }
    }
  }
  throw new Error('浏览器不支持 H.264 编码（WebCodecs VideoEncoder）');
}

async function pickAudioConfig(audioInfo) {
  if (!audioInfo || typeof AudioEncoder === 'undefined') return null;
  const ch = Math.min(2, audioInfo.numberOfChannels);
  const candidates = [
    { codec: 'mp4a.40.2', mux: 'aac', cfg: { codec: 'mp4a.40.2', sampleRate: 48000, numberOfChannels: ch, bitrate: 160000 } },
    { codec: 'opus', mux: 'opus', cfg: { codec: 'opus', sampleRate: 48000, numberOfChannels: ch, bitrate: 128000 } },
  ];
  for (const c of candidates) {
    try {
      const s = await AudioEncoder.isConfigSupported(c.cfg);
      if (s && s.supported) return { ...c, config: s.config || c.cfg };
    } catch (_) { /* 尝试下一个 */ }
  }
  return null;
}

// ---------- 样本区间 ----------
function lowerBound(samples, t) {
  let lo = 0, hi = samples.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (samples[mid].cts < t) lo = mid + 1; else hi = mid;
  }
  return lo;
}

function lowerBoundArr(arr, t) {
  let lo = 0, hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (arr[mid] < t) lo = mid + 1; else hi = mid;
  }
  return lo;
}

/** 解码顺序（onSamples 顺序）与展示顺序（cts 升序）的映射。 */
function buildPresentationOrder(samples) {
  const order = new Array(samples.length);
  for (let i = 0; i < samples.length; i++) order[i] = i;
  order.sort((a, b) => samples[a].cts - samples[b].cts || a - b);
  const cts = new Float64Array(order.length);
  for (let i = 0; i < order.length; i++) cts[i] = samples[order[i]].cts;
  const keys = [];
  for (let i = 0; i < samples.length; i++) if (samples[i].isSync) keys.push(i);
  return { order, cts, keys };
}

/** 为若干输出区间求需要送入解码器的样本范围 [startIdx, endIdx)（解码顺序，按段合并）。 */
function sampleRanges(samples, segments, frameDur, pres) {
  const { order, cts, keys } = pres;
  const keyBefore = (idx) => {
    let lo = 0, hi = keys.length - 1, ans = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (keys[mid] <= idx) { ans = keys[mid]; lo = mid + 1; } else hi = mid - 1;
    }
    return ans;
  };
  const ranges = [];
  const fd = Math.max(1 / 120, frameDur || 1 / 30);
  for (const seg of segments) {
    const p0 = lowerBoundArr(cts, seg.a - 1e-6);
    const p1 = lowerBoundArr(cts, seg.b + fd);
    if (p0 >= p1) continue;
    let minIdx = samples.length, maxIdx = -1;
    for (let p = p0; p < p1; p++) {
      const di = order[p];
      if (di < minIdx) minIdx = di;
      if (di > maxIdx) maxIdx = di;
    }
    const start = keyBefore(minIdx);
    const end = Math.max(maxIdx + 1, minIdx + 1);
    if (ranges.length && start <= ranges[ranges.length - 1][1]) {
      ranges[ranges.length - 1][1] = Math.max(ranges[ranges.length - 1][1], end);
    } else {
      ranges.push([start, end]);
    }
  }
  return ranges;
}

// ---------- 单个输出渲染 ----------
async function renderOne(ctx) {
  const {
    info, samples, audio, segments, name, videoCfg, audioCfg,
    onProgress, signal, onLog,
  } = ctx;
  const checkAbort = () => { if (signal && signal.aborted) throw abortError(); };

  const encW = videoCfg.width, encH = videoCfg.height;
  const needScale = (info.width !== encW || info.height !== encH);
  let scaleCanvas = null, scaleCtx = null;
  if (needScale) {
    scaleCanvas = new OffscreenCanvas(encW, encH);
    scaleCtx = scaleCanvas.getContext('2d');
  }

  // 1. 音频编码 + 创建 muxer
  let target = new ArrayBufferTarget();
  const makeMuxer = (withAudio) => {
    const o = {
      target,
      video: { codec: 'avc', width: encW, height: encH },
      fastStart: 'in-memory',
      firstTimestampBehavior: 'offset',
    };
    if (withAudio && audio && audioCfg) {
      o.audio = {
        codec: audioCfg.mux,
        numberOfChannels: audioCfg.config.numberOfChannels,
        sampleRate: audioCfg.config.sampleRate,
      };
    }
    return new Muxer(o);
  };

  let muxer = makeMuxer(true);
  let useAudio = false;
  let audioErr = null;
  let acceptAudio = true;
  let audioEncoder = null;

  if (audio && audioCfg) {
    audioEncoder = new AudioEncoder({
      output: (chunk, meta) => {
        if (!acceptAudio) return;
        try { muxer.addAudioChunk(chunk, meta); } catch (e) { audioErr = e; }
      },
      error: (e) => { audioErr = e; },
    });
    try {
      audioEncoder.configure(audioCfg.config);
      const sr = audio.sampleRate;
      const nch = audioCfg.config.numberOfChannels;
      const CHUNK = 4800;
      let outSamples = 0;
      for (const seg of segments) {
        const s0 = Math.max(0, Math.round(seg.a * sr));
        const s1 = Math.min(audio.length, Math.round(seg.b * sr));
        const len = s1 - s0;
        let pos = 0;
        while (pos < len) {
          checkAbort();
          if (audioErr) throw audioErr;
          const n = Math.min(CHUNK, len - pos);
          const data = new Float32Array(n * nch);
          for (let c = 0; c < nch; c++) {
            const src = audio.channels[Math.min(c, audio.channels.length - 1)];
            data.set(src.subarray(s0 + pos, s0 + pos + n), c * n);
          }
          const ad = new AudioData({
            format: 'f32-planar', sampleRate: sr, numberOfFrames: n, numberOfChannels: nch,
            timestamp: Math.round((outSamples / sr) * 1e6), data,
          });
          audioEncoder.encode(ad);
          ad.close();
          outSamples += n; pos += n;
          while (audioEncoder.encodeQueueSize > 32) {
            if (audioErr) throw audioErr;
            checkAbort();
            await sleep(2);
          }
        }
      }
      await audioEncoder.flush();
      if (audioErr) throw audioErr;
      audioEncoder.close();
      audioEncoder = null;
      useAudio = true;
    } catch (e) {
      checkAbort();
      // 音频不可用：丢弃已写入的音频 chunk，重建不含音轨的 muxer，仅导出视频
      if (onLog) onLog(`音频编码不可用（${e && e.message ? e.message : e}），回退为无音频导出`, 'warn');
      acceptAudio = false;
      try { audioEncoder.close(); } catch (_) { /* ignore */ }
      audioEncoder = null;
      audioErr = null;
      useAudio = false;
      target = new ArrayBufferTarget();
      muxer = makeMuxer(false);
    }
  }

  // 2. 视频解码 + 重编码
  let videoErr = null;
  let encErr = null;
  const segStarted = new Set();
  let segIdx = 0;
  let lastTs = -1;
  let encodedFrames = 0;
  const fpsFallback = Math.max(1, info.fps || 30);

  const videoEncoder = new VideoEncoder({
    output: (chunk, meta) => {
      try { muxer.addVideoChunk(chunk, meta); } catch (e) { videoErr = e; }
    },
    error: (e) => { videoErr = e; },
  });
  videoEncoder.configure(videoCfg);

  const frameDurUs = Math.max(1, Math.round(1e6 / fpsFallback));
  const onFrame = (frame) => {
    try {
      if (videoErr) { encErr = videoErr; return; }
      const t = frame.timestamp / 1e6;
      while (segIdx < segments.length && t >= segments[segIdx].b - 1e-6) segIdx++;
      const seg = segments[segIdx];
      if (!seg || t < seg.a - 1e-6) return;
      const outSec = seg.out + (t - seg.a);
      let ts = Math.round(outSec * 1e6);
      if (ts <= lastTs) ts = lastTs + 1;
      lastTs = ts;
      const durUs = frame.duration ? Math.round(frame.duration) : frameDurUs;
      let vf;
      if (!needScale) {
        vf = new VideoFrame(frame, { timestamp: ts, duration: durUs });
      } else {
        scaleCtx.drawImage(frame, 0, 0, encW, encH);
        vf = new VideoFrame(scaleCanvas, { timestamp: ts, duration: durUs });
      }
      const key = !segStarted.has(segIdx);
      if (key) segStarted.add(segIdx);
      videoEncoder.encode(vf, { keyFrame: key });
      vf.close();
      encodedFrames++;
    } catch (e) {
      encErr = e;
    } finally {
      try { frame.close(); } catch (_) { /* ignore */ }
    }
  };

  const decoder = new VideoDecoder({
    output: onFrame,
    error: (e) => { encErr = encErr || e; },
  });
  try {
    decoder.configure({
      codec: info.codec,
      codedWidth: info.width,
      codedHeight: info.height,
      description: info.description || undefined,
      hardwareAcceleration: 'no-preference',
      optimizeForLatency: false,
    });
  } catch (e) {
    try { videoEncoder.close(); } catch (_) { /* ignore */ }
    throw new Error(`浏览器无法解码源视频 ${info.codec}：${e && e.message ? e.message : e}（建议使用 H.264 MP4）`);
  }

  const ranges = sampleRanges(samples, segments, 1 / fpsFallback, ctx.pres);
  const totalSamples = ranges.reduce((s, [a, b]) => s + (b - a), 0) || 1;
  let fed = 0;
  let lastProg = now();
  try {
    for (const [start, end] of ranges) {
      for (let si = start; si < end; si++) {
        checkAbort();
        if (encErr) throw encErr;
        if (videoErr) throw videoErr;
        while (decoder.decodeQueueSize > 16 || videoEncoder.encodeQueueSize > 8) {
          checkAbort();
          if (encErr) throw encErr;
          if (videoErr) throw videoErr;
          await sleep(2);
        }
        const s = samples[si];
        decoder.decode(new EncodedVideoChunk({
          type: s.isSync ? 'key' : 'delta',
          timestamp: Math.round(s.cts * 1e6),
          duration: Math.round(s.dur * 1e6),
          data: s.data,
        }));
        fed++;
        const tNow = now();
        if (tNow - lastProg > 120) {
          lastProg = tNow;
          if (onProgress) onProgress(0.08 + 0.9 * (fed / totalSamples));
          await sleep(0);
        }
      }
      await decoder.flush();
    }
    if (encErr) throw encErr;
    if (videoErr) throw videoErr;
  } finally {
    try { decoder.close(); } catch (_) { /* ignore */ }
  }

  try {
    await videoEncoder.flush();
    if (encErr) throw encErr;
    if (videoErr) throw videoErr;
    videoEncoder.close();
  } catch (e) {
    try { videoEncoder.close(); } catch (_) { /* ignore */ }
    throw e;
  }
  if (audioErr) throw audioErr;

  checkAbort();
  muxer.finalize();
  const buffer = target.buffer;
  if (!buffer) throw new Error('MP4 封装失败（未产生数据）');
  const blob = new Blob([buffer], { type: 'video/mp4' });
  if (onLog) {
    onLog(`✔ ${name} · ${(blob.size / 1048576).toFixed(2)} MB · ${encodedFrames} 帧${useAudio ? '' : '（无音频）'}`, 'accent');
  }
  return { blob, audio: useAudio, encodedFrames };
}

/**
 * 导出回合视频。
 * @param {File} file 源视频
 * @param {Array<[number, number]>} spans 回合区间（秒，已含前后留白）
 * @param {{mode?: 'merged'|'clips'|'both', onLog?: Function, onProgress?: Function, signal?: AbortSignal}} opts
 * @returns {Promise<{outputs: Array<{name:string, kind:string, index:number|null, blob:Blob, size:number, start?:number, end?:number}>, audioCodec:string|null, videoCodec:string, width:number, height:number}>}
 */
export async function exportRallies(file, spans, opts = {}) {
  const { mode = 'merged', onLog = () => {}, onProgress = () => {}, signal } = opts;
  const checkAbort = () => { if (signal && signal.aborted) throw abortError(); };
  const log = (t, k) => onLog(t, k || 'info');

  if (typeof VideoEncoder === 'undefined' || typeof VideoDecoder === 'undefined') {
    throw new Error('当前浏览器不支持 WebCodecs，无法在本地导出视频');
  }
  const clean = (spans || [])
    .map(([a, b]) => [Math.max(0, +a), Math.max(Math.max(0, +a) + 0.04, +b)])
    .filter(([a, b]) => b > a);
  if (!clean.length) throw new Error('没有可导出的回合区间');

  onProgress(0, '导出：解封装', '读取源视频样本…');
  const info = await demuxVideo(file, log);
  checkAbort();

  onProgress(0.02, '导出：解码音频', '正在解码 48 kHz 音频…');
  const audio = await decodeAudio48k(file, log);
  checkAbort();

  const videoCfg = await pickVideoConfig(info);
  const audioCfg = await pickAudioConfig(audio);
  info.pres = buildPresentationOrder(info.samples);
  if (audio && !audioCfg) log('浏览器不支持 AAC/Opus 音频编码，将仅导出视频', 'warn');
  log(`编码参数：${videoCfg.codec} ${videoCfg.width}×${videoCfg.height} @${videoCfg.framerate}fps ≈${(videoCfg.bitrate / 1e6).toFixed(2)}Mbps${audioCfg ? ' + ' + audioCfg.mux.toUpperCase() + ' ' + (audioCfg.config.bitrate / 1000) + 'kbps' : '（无音频）'}`, 'dim');

  const stem = (file.name || 'video').replace(/\.[^.]+$/, '') || 'video';
  const defs = [];
  if (mode === 'merged' || mode === 'both') {
    let off = 0;
    const segments = clean.map(([a, b]) => {
      const seg = { a, b, out: off };
      off += (b - a);
      return seg;
    });
    defs.push({ name: `${stem}.rallies.mp4`, kind: 'merged', index: null, segments });
  }
  if (mode === 'clips' || mode === 'both') {
    clean.forEach(([a, b], i) => {
      defs.push({
        name: `rally_${String(i + 1).padStart(3, '0')}.mp4`,
        kind: 'clip', index: i + 1, start: a, end: b,
        segments: [{ a, b, out: 0 }],
      });
    });
  }

  const outputs = [];
  for (let di = 0; di < defs.length; di++) {
    checkAbort();
    const def = defs[di];
    log(`▶ 导出${def.kind === 'merged' ? '合并回合视频' : `单回合切片 #${def.index}`}：${def.name}`, 'accent');
    const base = di / defs.length;
    const span = 1 / defs.length;
    const res = await renderOne(
      {
        info, samples: info.samples, pres: info.pres, audio, segments: def.segments, name: def.name,
        videoCfg, audioCfg, signal, onLog: log,
        onProgress: (local) => onProgress(0.04 + 0.94 * (base + span * local), `导出 (${di + 1}/${defs.length})`, def.name),
      },
    );
    outputs.push({
      name: def.name, kind: def.kind, index: def.index,
      start: def.start, end: def.end, blob: res.blob, size: res.blob.size,
    });
    onProgress(0.04 + 0.94 * ((di + 1) / defs.length), `导出 (${di + 1}/${defs.length})`, def.name);
  }
  onProgress(1, '导出完成', `共 ${outputs.length} 个文件`);
  return {
    outputs,
    audioCodec: audioCfg ? audioCfg.mux : null,
    videoCodec: videoCfg.codec,
    width: videoCfg.width,
    height: videoCfg.height,
  };
}
