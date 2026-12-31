// RallyCut Web Worker：解封装 → WebCodecs 解码抽帧 → ORT Web 推理 → JS 内核检测。
// 在独立线程中运行，主线程只负责 UI、音频解码与导出。

import * as ort from '../vendor/ort/ort.all.min.mjs';
import * as MP4Box from '../vendor/mp4box.all.mjs';
import * as K from './kernel/index.js';

const IMG = 640;
const PLANE = IMG * IMG;
const FPS_OUT = K.FPS; // 5
const MODEL_URL = '/models/pose.onnx';

ort.env.wasm.wasmPaths = new URL('../vendor/ort/', self.location.href).href;
ort.env.wasm.simd = true;
ort.env.wasm.numThreads = Math.max(1, Math.min(4, (self.navigator && self.navigator.hardwareConcurrency) || 4));
ort.env.logLevel = 'error';

let session = null;
let inputName = null;
let backend = null;
let gpuInfo = '';
let preferBackend = 'auto';
let initPromise = null;

function post(msg, transfer) {
  self.postMessage(msg, transfer || []);
}
function log(text, kind = 'info') {
  post({ type: 'log', text, kind });
}

// ---------- 推理会话 ----------
async function createSession(ep) {
  const resp = await fetch(MODEL_URL);
  if (!resp.ok) throw new Error(`模型加载失败 HTTP ${resp.status}: ${MODEL_URL}`);
  const buf = await resp.arrayBuffer();
  if (ep === 'webgpu') {
    if (!self.navigator || !self.navigator.gpu) throw new Error('当前浏览器不支持 WebGPU');
    // WebGPU 默认 powerPreference 为 low-power，双显卡机器会落到集显；显式要求高性能适配器（独显）
    let adapter = await self.navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
    if (!adapter) adapter = await self.navigator.gpu.requestAdapter();
    if (!adapter) throw new Error('没有可用的 WebGPU 适配器');
    try {
      const info = adapter.info || (typeof adapter.requestAdapterInfo === 'function' ? await adapter.requestAdapterInfo() : null);
      gpuInfo = [info && (info.description || info.device), info && info.vendor, info && info.architecture]
        .filter(Boolean).join(' / ');
    } catch (_) { gpuInfo = ''; }
    // 把选定的适配器交给 ORT，避免 ORT 内部再次 requestAdapter 时回落到集显
    ort.env.webgpu.adapter = adapter;
    return ort.InferenceSession.create(buf, {
      executionProviders: [{ name: 'webgpu' }],
      graphOptimizationLevel: 'all',
    });
  }
  return ort.InferenceSession.create(buf, {
    executionProviders: [{ name: 'wasm' }],
    graphOptimizationLevel: 'all',
  });
}

async function initSession() {
  if (session) return;
  if (initPromise) return initPromise;
  initPromise = (async () => {
    const order = preferBackend === 'wasm' ? ['wasm'] : ['webgpu', 'wasm'];
    let lastErr = null;
    for (const ep of order) {
      try {
        const t0 = performance.now();
        const sess = await createSession(ep);
        const names = sess.inputNames || [];
        inputName = names[0] || 'images';
        session = sess;
        backend = ep;
        const gpuNote = ep === 'webgpu' && gpuInfo ? `〔${gpuInfo}〕` : '';
        log(`推理后端：${ep === 'webgpu' ? 'WebGPU' + gpuNote : 'WASM (SIMD' + (ort.env.wasm.numThreads > 1 ? ` ×${ort.env.wasm.numThreads} 线程` : '') + ')'} · 会话创建 ${(performance.now() - t0).toFixed(0)} ms`, 'accent');
        post({ type: 'ready', backend, inputName, gpu: gpuInfo, threads: ort.env.wasm.numThreads });
        return;
      } catch (e) {
        lastErr = e;
        log(`初始化 ${ep} 后端失败：${e && e.message ? e.message : e}`, 'warn');
      }
    }
    throw lastErr || new Error('无法创建推理会话');
  })();
  try {
    await initPromise;
  } finally {
    initPromise = null;
  }
}

async function runInfer(tensor) {
  if (!session) await initSession();
  const feeds = { [inputName]: new ort.Tensor('float32', tensor, [1, 3, IMG, IMG]) };
  let outputs;
  try {
    outputs = await session.run(feeds);
  } catch (e) {
    // 运行时失败（例如 WebGPU 算子不支持）：回退 WASM 重试一次
    if (backend === 'webgpu') {
      log(`WebGPU 推理失败（${e && e.message ? e.message : e}），回退 WASM`, 'warn');
      try { await session.release(); } catch (_) { /* ignore */ }
      session = null;
      preferBackend = 'wasm';
      inputName = null;
      await initSession();
      outputs = await session.run(feeds);
    } else {
      throw e;
    }
  }
  const keys = Object.keys(outputs);
  const out = outputs[keys[0]];
  let data = out.data;
  if (!(data instanceof Float32Array)) {
    data = typeof Float16Array !== 'undefined' && data instanceof Float16Array ? Float32Array.from(data) : new Float32Array(data);
  }
  return K.posePeople(data, 8400);
}

// ---------- MP4 解封装 ----------
async function demuxMp4(file, wantAudio) {
  const mp4 = MP4Box.createFile();
  let info = null, videoTrack = null, audioTrack = null, trak = null, description = null;
  let err = null;
  let editOffset = 0;
  const samples = [];
  let got = 0;
  let resolveSamples = null;
  const samplesDone = new Promise((res) => { resolveSamples = res; });

  mp4.onError = (e) => { err = new Error('MP4 解析失败: ' + e); };
  mp4.onReady = (inf) => {
    info = inf;
    videoTrack = inf.videoTracks && inf.videoTracks[0];
    audioTrack = (inf.audioTracks && inf.audioTracks[0]) || null;
    if (!videoTrack) { err = new Error('文件中没有视频轨道'); return; }
    trak = mp4.getTrackById(videoTrack.id);
    // 编辑列表（elst）：去掉容器的时间轴前置偏移（B 帧延迟），与 ffmpeg 的 pts 对齐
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
    } catch (_) { /* 无 description 时交给 decoder 自己判断 */ }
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
      got += list.length;
      if (got >= videoTrack.nb_samples) resolveSamples();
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
    // 让出事件循环，保持进度消息可发
    await new Promise((r) => setTimeout(r, 0));
  }
  mp4.flush();
  if (err) throw err;
  if (!info) throw new Error('无法解析该文件（仅支持 MP4 / MOV 容器）');
  if (!samples.length) {
    await Promise.race([samplesDone, new Promise((r) => setTimeout(r, 1500))]);
  }
  if (videoTrack.nb_samples && samples.length < videoTrack.nb_samples) {
    await Promise.race([samplesDone, new Promise((r) => setTimeout(r, 1500))]);
  }
  if (!samples.length) throw new Error('解封装未得到视频样本');
  return { info, videoTrack, audioTrack, trak, description, samples };
}

function estimateSrcFps(samples) {
  // 解码顺序的 dts 单调递增（B 帧重排会让 cts 乱序，不能用 cts 估计）
  const deltas = [];
  const lim = Math.min(samples.length, 90);
  for (let i = 1; i < lim; i++) {
    const d = samples[i].dts - samples[i - 1].dts;
    if (d > 0.002) deltas.push(d);
  }
  if (!deltas.length) return 30;
  deltas.sort((a, b) => a - b);
  return 1 / deltas[Math.floor(deltas.length / 2)];
}

function makeThumb(rgba) {
  // 与 pose.py 相同：640×640 letterbox 图上 rgb[::4, ::4] 再 8×8 均值池化到 20×20
  const th = new Uint8Array(1200);
  for (let ty = 0; ty < 20; ty++) {
    for (let tx = 0; tx < 20; tx++) {
      let sr = 0, sg = 0, sb = 0;
      for (let ry = 0; ry < 8; ry++) {
        const py = ty * 32 + ry * 4;
        for (let rx = 0; rx < 8; rx++) {
          const px = tx * 32 + rx * 4;
          const o = (py * IMG + px) * 4;
          sr += rgba[o]; sg += rgba[o + 1]; sb += rgba[o + 2];
        }
      }
      const o = (ty * 20 + tx) * 3;
      th[o] = Math.floor(sr / 64);
      th[o + 1] = Math.floor(sg / 64);
      th[o + 2] = Math.floor(sb / 64);
    }
  }
  return th;
}

function fillTensor(rgba, tensor) {
  for (let i = 0, j = 0; i < PLANE; i++, j += 4) {
    tensor[i] = rgba[j] / 255;
    tensor[PLANE + i] = rgba[j + 1] / 255;
    tensor[2 * PLANE + i] = rgba[j + 2] / 255;
  }
}

async function analyzeVideo(file, hooks) {
  const { onProgress, debug } = hooks;
  const decodedTimes = [];
  post({ type: 'status', stage: 'demux', text: '解封装 MP4…' });
  const demux = await demuxMp4(file);
  const { info, videoTrack, audioTrack, description, samples } = demux;
  const duration = info.duration / info.timescale;
  const width = videoTrack.track_width || (videoTrack.video && videoTrack.video.width) || 0;
  const height = videoTrack.track_height || (videoTrack.video && videoTrack.video.height) || 0;
  log(`输入：${videoTrack.codec} ${width}×${height} · ${duration.toFixed(2)}s · ${samples.length} 帧样本 · 音频${audioTrack ? '有' : '无'}`, 'dim');

  const srcFps = estimateSrcFps(samples);
  const frameDur = 1 / Math.max(srcFps, 1);
  // 与 ffmpeg fps=5 及安卓/ iOS 移植相同的取帧规则
  const half = Math.max(0, 0.5 / FPS_OUT - frameDur);
  log(`抽帧：源 ~${srcFps.toFixed(2)} fps → 5 fps（half=${half.toFixed(4)}s）`, 'dim');

  const config = {
    codec: videoTrack.codec,
    codedWidth: width || undefined,
    codedHeight: height || undefined,
    hardwareAcceleration: 'no-preference',
    optimizeForLatency: true,
  };
  if (description) config.description = description;

  const canvas = new OffscreenCanvas(IMG, IMG);
  const ctx = canvas.getContext('2d', { willReadFrequently: true, alpha: false });
  ctx.fillStyle = 'rgb(114,114,114)';

  const poses = [];
  const thumbs = [];
  const times = [];
  let nextTick = 0;
  let produced = 0;
  const estTotal = Math.max(1, Math.round(duration * FPS_OUT) + 1);

  const queue = [];
  let notify = null;
  let feedDone = false;
  let decodeErr = null;
  const wake = () => { if (notify) { const n = notify; notify = null; n(); } };

  const decoder = new VideoDecoder({
    output: (frame) => { queue.push(frame); wake(); },
    error: (e) => { decodeErr = e; wake(); },
  });
  try {
    decoder.configure(config);
  } catch (e) {
    throw new Error(`浏览器无法解码 ${videoTrack.codec}：${e && e.message ? e.message : e}（建议用 H.264 编码的 MP4）`);
  }

  const feed = (async () => {
    try {
      let lastYield = performance.now();
      for (let si = 0; si < samples.length; si++) {
        const s = samples[si];
        while (decoder.decodeQueueSize > 16) {
          if (decodeErr) break;
          await new Promise((r) => setTimeout(r, 2));
        }
        if (decodeErr) break;
        const chunk = new EncodedVideoChunk({
          type: s.isSync ? 'key' : 'delta',
          timestamp: Math.round(s.cts * 1e6),
          duration: Math.round(s.dur * 1e6),
          data: s.data,
        });
        decoder.decode(chunk);
        if (performance.now() - lastYield > 30) {
          await new Promise((r) => setTimeout(r, 0));
          lastYield = performance.now();
        }
      }
      await decoder.flush();
    } catch (e) {
      if (!decodeErr) decodeErr = e;
    }
    feedDone = true;
    wake();
  })();

  try {
    while (!feedDone || queue.length) {
      if (decodeErr) throw decodeErr;
      if (!queue.length) {
        await new Promise((r) => { notify = r; setTimeout(r, 50); });
        continue;
      }
      const frame = queue.shift();
      try {
        const t = frame.timestamp / 1e6;
        if (debug && decodedTimes.length < 3000) decodedTimes.push(Math.round(frame.timestamp));
        if (t + 1e-6 >= nextTick / FPS_OUT + half) {
          const srcW = frame.displayWidth || frame.codedWidth || width;
          const srcH = frame.displayHeight || frame.codedHeight || height;
          const scale = Math.min(IMG / srcW, IMG / srcH);
          const dw = Math.min(IMG, Math.max(1, Math.floor(srcW * scale + 0.5)));
          const dh = Math.min(IMG, Math.max(1, Math.floor(srcH * scale + 0.5)));
          const left = Math.floor((IMG - dw) / 2);
          const top = Math.floor((IMG - dh) / 2);
          ctx.fillStyle = 'rgb(114,114,114)';
          ctx.fillRect(0, 0, IMG, IMG);
          ctx.imageSmoothingEnabled = true;
          ctx.imageSmoothingQuality = 'low';
          ctx.drawImage(frame, left, top, dw, dh);
          const rgba = ctx.getImageData(0, 0, IMG, IMG).data;
          thumbs.push(makeThumb(rgba));
          const tensor = new Float32Array(3 * PLANE);
          fillTensor(rgba, tensor);
          const rows = await runInfer(tensor);
          poses.push(rows);
          times.push(t);
          produced++;
          nextTick = Math.floor((t - half) * FPS_OUT) + 1;
          if (nextTick < produced) nextTick = produced;
          if (produced === 1 || produced % 5 === 0) {
            onProgress(produced, Math.min(estTotal, Math.max(produced, Math.round(duration * FPS_OUT))));
          }
        }
      } finally {
        frame.close();
      }
      await new Promise((r) => setTimeout(r, 0));
    }
  } finally {
    try { decoder.close(); } catch (_) { /* ignore */ }
    while (queue.length) { try { queue.shift().close(); } catch (_) { /* ignore */ } }
  }
  if (decodeErr) throw decodeErr;
  const realDuration = duration > 0 ? duration : produced / FPS_OUT;
  onProgress(produced, produced);
  return { poses, thumbs, times, decodedTimes, srcFps, half, duration: realDuration, width, height, hasAudio: !!audioTrack, audioTrack };
}

// ---------- 缓存（IndexedDB） ----------
function idbOpen() {
  return new Promise((res, rej) => {
    const req = indexedDB.open('rallycut-web', 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains('features')) req.result.createObjectStore('features');
    };
    req.onsuccess = () => res(req.result);
    req.onerror = () => rej(req.error);
  });
}
async function cacheGet(key) {
  try {
    const db = await idbOpen();
    return await new Promise((res, rej) => {
      const g = db.transaction('features', 'readonly').objectStore('features').get(key);
      g.onsuccess = () => res(g.result || null);
      g.onerror = () => rej(g.error);
    });
  } catch (_) { return null; }
}
async function cachePut(key, val) {
  try {
    const db = await idbOpen();
    await new Promise((res, rej) => {
      const tx = db.transaction('features', 'readwrite');
      tx.objectStore('features').put(val, key);
      tx.oncomplete = () => res();
      tx.onerror = () => rej(tx.error);
    });
  } catch (_) { /* 缓存失败不影响主流程 */ }
}
function serializeFeatures(feat) {
  let total = 0;
  for (const frame of feat.poses) total += frame.length;
  const flat = new Float32Array(total * 56);
  const offsets = new Int32Array(feat.poses.length + 1);
  let off = 0;
  for (let i = 0; i < feat.poses.length; i++) {
    offsets[i] = off;
    const rows = feat.poses[i];
    for (const row of rows) { flat.set(row, off); off += 56; }
  }
  offsets[feat.poses.length] = off;
  const thumbs = new Uint8Array(feat.thumbs.length * 1200);
  for (let i = 0; i < feat.thumbs.length; i++) thumbs.set(feat.thumbs[i], i * 1200);
  return {
    version: 1, savedAt: Date.now(),
    posesFlat: flat, offsets, thumbs, hits: Float32Array.from(feat.hits), duration: feat.duration,
  };
}
function deserializeFeatures(obj) {
  const { posesFlat, offsets, thumbs, hits, duration } = obj;
  const n = offsets.length - 1;
  const poses = new Array(n);
  for (let i = 0; i < n; i++) {
    const count = (offsets[i + 1] - offsets[i]) / 56;
    const rows = new Array(count);
    for (let r = 0; r < count; r++) rows[r] = posesFlat.subarray(offsets[i] + r * 56, offsets[i] + (r + 1) * 56);
    poses[i] = rows;
  }
  const th = new Array(n);
  for (let i = 0; i < n; i++) th[i] = thumbs.subarray(i * 1200, (i + 1) * 1200);
  return { poses, thumbs: th, hits: Float64Array.from(hits), duration };
}

function pcmFromFloat32(audio) {
  const n = audio.length;
  const pcm = new Int16Array(n);
  for (let i = 0; i < n; i++) {
    let v = Math.round(audio[i] * 32767);
    if (v > 32767) v = 32767; else if (v < -32768) v = -32768;
    pcm[i] = v;
  }
  return pcm;
}

// ---------- 主流程 ----------
let busy = false;

async function handleAnalyze(msg) {
  if (busy) { post({ type: 'error', message: '已有分析任务在进行中' }); return; }
  busy = true;
  const tAll = performance.now();
  try {
    const { file, before, after, useCache, audioPcm16, audioPcm, debug } = msg;
    const timings = {};
    await initSession();
    post({ type: 'status', stage: 'pose', text: '准备姿态模型并分析视频（5 fps）…' });

    const key = `${file.name}|${file.size}|${file.lastModified}`;
    let feat = null;
    let cached = false;
    if (useCache) {
      const c = await cacheGet(key);
      if (c && c.version === 1 && c.duration > 0) {
        feat = deserializeFeatures(c);
        cached = true;
        log(`♻ 复用已缓存特征（${feat.poses.length} 帧，${new Date(c.savedAt).toLocaleString()}）`, 'accent');
      }
    }

    if (!feat) {
      const t0 = performance.now();
      const res = await analyzeVideo(file, {
        debug,
        onProgress: (cur, tot) => {
          post({ type: 'progress', stage: 'pose', cur, tot, elapsed: (performance.now() - t0) / 1000 });
        },
      });
      timings.pose = performance.now() - t0;
      const nFrames = res.poses.length;
      post({ type: 'status', stage: 'audio', text: '分析音频击球 onset…' });
      const ta = performance.now();
      let hits;
      let pcm = null;
      if (audioPcm16 && audioPcm16.length) {
        pcm = audioPcm16 instanceof Int16Array ? audioPcm16 : Int16Array.from(audioPcm16);
      } else if (audioPcm && audioPcm.length) {
        pcm = pcmFromFloat32(audioPcm);
      }
      if (pcm && pcm.length) {
        hits = K.audioOnsets(pcm, nFrames);
      } else {
        hits = new Float64Array(nFrames);
        log('无音频（或无法解码音频），仅使用姿态特征', 'dim');
      }
      timings.audio = performance.now() - ta;
      feat = { poses: res.poses, thumbs: res.thumbs, hits, duration: res.duration, times: res.times, decodedTimes: res.decodedTimes, srcFps: res.srcFps, half: res.half };
      if (useCache) {
        const saved = serializeFeatures(feat);
        await cachePut(key, saved);
      }
    } else {
      post({ type: 'progress', stage: 'pose', cur: feat.poses.length, tot: feat.poses.length, elapsed: 0 });
    }

    post({ type: 'status', stage: 'detect', text: '检测回合并精修边界…' });
    const td = performance.now();
    const clusters = cached && feat.clusters ? feat.clusters : K.cameraClusters(feat.thumbs);
    const spans = K.detect(feat.poses, feat.hits, feat.duration, before, after, { thumbnails: feat.thumbs, clusters });
    timings.detect = performance.now() - td;
    timings.total = performance.now() - tAll;

    let people = 0;
    for (const frame of feat.poses) people += frame.length;
    const kept = Math.round(spans.reduce((s, [a, b]) => s + (b - a), 0) * 1000) / 1000;
    const result = {
      type: 'result',
      payload: {
        spans, duration: feat.duration, kept_seconds: kept, frames: feat.poses.length, people,
        clusters: clusters.length, mode: clusters.length ? 'Multi-camera broadcast' : 'Fixed camera',
        cached, backend, timings,
        debug: debug ? {
          backend,
          spans,
          times: feat.times || null,
          decodedTimes: feat.decodedTimes || null,
          srcFps: feat.srcFps || null,
          half: feat.half ?? null,
          framePeople: feat.poses.map((f) => f.length),
          poses: feat.poses.map((f) => f.map((r) => Array.from(r))),
          hits: Array.from(feat.hits),
          clusters: clusters.map((c) => c.length),
          thumbs: feat.thumbs.map((t) => Array.from(t)),
        } : undefined,
      },
    };
    post(result);
  } catch (e) {
    console.error(e);
    post({ type: 'error', message: (e && e.message) ? e.message : String(e) });
  } finally {
    busy = false;
  }
}

self.onmessage = (ev) => {
  const msg = ev.data;
  if (!msg || !msg.type) return;
  if (msg.type === 'init') {
    preferBackend = msg.prefer || 'auto';
    initSession().catch((e) => post({ type: 'error', message: '推理初始化失败：' + (e && e.message ? e.message : e) }));
  } else if (msg.type === 'analyze') {
    handleAnalyze(msg);
  } else if (msg.type === 'clearCache') {
    indexedDB.deleteDatabase('rallycut-web');
    post({ type: 'cacheCleared' });
  }
};
