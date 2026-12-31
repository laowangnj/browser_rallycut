// RallyCut Web 主线程：文件选择 / 参数 / Worker 调度 / 结果渲染 / 预览 / 导出下载。

import { decodeAudioMono16k } from './media/audio.js';
import { exportRallies } from './media/exporter.js';

const $ = (id) => document.getElementById(id);
const el = {
  envPill: $('envPill'),
  backendSel: $('backendSel'),
  clearCacheBtn: $('clearCacheBtn'),
  dropZone: $('dropZone'),
  fileInput: $('fileInput'),
  fileMeta: $('fileMeta'),
  analyzeOnly: $('analyzeOnly'),
  beforeInput: $('beforeInput'),
  afterInput: $('afterInput'),
  useCache: $('useCache'),
  startBtn: $('startBtn'),
  cancelBtn: $('cancelBtn'),
  stageText: $('stageText'),
  pctText: $('pctText'),
  barFill: $('barFill'),
  detailText: $('detailText'),
  tabs: document.querySelectorAll('.tab'),
  tabRallies: $('tab-rallies'),
  tabLog: $('tab-log'),
  downloadJsonBtn: $('downloadJsonBtn'),
  copyJsonBtn: $('copyJsonBtn'),
  summary: $('summary'),
  outputs: $('outputs'),
  timeline: $('timeline'),
  rallyBody: $('rallyBody'),
  log: $('log'),
  previewCard: $('previewCard'),
  previewTitle: $('previewTitle'),
  closePreview: $('closePreview'),
  video: $('video'),
  footStatus: $('footStatus'),
};

const state = {
  worker: null,
  backend: 'auto',
  busy: false,
  file: null,
  result: null,
  job: null,
  token: 0,
  previewUrl: null,
  previewSpan: null,
  previewIdx: -1,
  outputUrls: [],
  toastTimer: 0,
};

// ---------- 小工具 ----------
const fmtTime = (sec) => {
  if (!isFinite(sec) || sec < 0) sec = 0;
  const m = Math.floor(sec / 60);
  const s = sec - m * 60;
  return `${String(m).padStart(2, '0')}:${s.toFixed(1).padStart(4, '0')}`;
};
const fmtSize = (bytes) => {
  if (bytes >= 1073741824) return (bytes / 1073741824).toFixed(2) + ' GB';
  if (bytes >= 1048576) return (bytes / 1048576).toFixed(1) + ' MB';
  if (bytes >= 1024) return (bytes / 1024).toFixed(0) + ' KB';
  return bytes + ' B';
};
const clampNum = (v, lo, hi, dflt) => {
  const n = parseFloat(v);
  if (!isFinite(n)) return dflt;
  return Math.min(hi, Math.max(lo, n));
};
const stemOf = (name) => (name || 'video').replace(/\.[^.]+$/, '') || 'video';
const modeValue = () => {
  const r = document.querySelector('input[name="mode"]:checked');
  return r ? r.value : 'merged';
};
const modeLabel = (m) => (m === 'merged' ? '合并回合 MP4' : m === 'clips' ? '单回合切片' : '合并 + 单回合切片');
const DEBUG = new URLSearchParams(location.search).has('debug');

let toastEl = null;
function toast(text) {
  if (!toastEl) {
    toastEl = document.createElement('div');
    toastEl.className = 'toast';
    document.body.appendChild(toastEl);
  }
  toastEl.textContent = text;
  toastEl.classList.add('show');
  clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => toastEl.classList.remove('show'), 2200);
}

function appendLog(text, kind = 'info') {
  const line = document.createElement('div');
  if (kind && kind !== 'info') line.className = kind;
  const t = new Date();
  const stamp = `${String(t.getHours()).padStart(2, '0')}:${String(t.getMinutes()).padStart(2, '0')}:${String(t.getSeconds()).padStart(2, '0')}`;
  line.textContent = `[${stamp}] ${text}`;
  el.log.appendChild(line);
  el.log.scrollTop = el.log.scrollHeight;
  // 防止日志无限增长
  while (el.log.childNodes.length > 800) el.log.removeChild(el.log.firstChild);
}

function setEnvPill(kind, text) {
  el.envPill.className = 'pill ' + (kind === 'ok' ? 'pill-ok' : kind === 'err' ? 'pill-err' : 'pill-wait');
  el.envPill.textContent = text;
}

function setStage(text) { el.stageText.textContent = text; }
function setDetail(text) { el.detailText.textContent = text; }
function setProgress(frac) {
  const f = Math.min(1, Math.max(0, isFinite(frac) ? frac : 0));
  el.barFill.style.width = (f * 100).toFixed(1) + '%';
  el.pctText.textContent = Math.round(f * 100) + '%';
}

// ---------- Worker ----------
function spawnWorker() {
  if (state.worker) {
    try { state.worker.terminate(); } catch (_) { /* ignore */ }
    state.worker = null;
  }
  setEnvPill('wait', '● 初始化推理引擎…');
  const w = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
  state.worker = w;
  w.onmessage = (ev) => onWorkerMessage(ev.data || {});
  w.onerror = (e) => {
    appendLog(`Worker 运行错误：${e.message || e}`, 'error');
    setEnvPill('err', '● 引擎错误');
  };
  w.postMessage({ type: 'init', prefer: state.backend });
}

function onWorkerMessage(msg) {
  switch (msg.type) {
    case 'ready': {
      const gpu = msg.backend === 'webgpu' && msg.gpu ? `（${msg.gpu}）` : '';
      const label = msg.backend === 'webgpu' ? `WebGPU${gpu}` : `WASM${msg.threads > 1 ? ` ×${msg.threads}线程` : ''}`;
      const pillLabel = msg.backend === 'webgpu' ? 'WebGPU' : `WASM${msg.threads > 1 ? ` ×${msg.threads}线程` : ''}`;
      setEnvPill('ok', `● ${pillLabel}`);
      el.envPill.title = label;
      el.footStatus.textContent = `推理引擎就绪 · ${label}`;
      appendLog(`推理引擎就绪：${label}${msg.inputName ? ` · 输入 ${msg.inputName}` : ''}`, 'accent');
      break;
    }
    case 'log':
      appendLog(msg.text, msg.kind || 'info');
      break;
    case 'status':
      if (state.job && state.job.active) {
        setStage(msg.text || '处理中…');
        if (msg.stage === 'demux') setProgress(0.02);
        else if (msg.stage === 'pose') setProgress(Math.max(readProgress(), state.job.analysisBase || 0.04));
      }
      break;
    case 'progress': {
      const job = state.job;
      if (!job || !job.active) break;
      const frac = msg.tot > 0 ? msg.cur / msg.tot : 0;
      const base = job.analysisBase || 0.04;
      const end = job.analysisEnd || 1;
      setProgress(base + (end - base) * Math.min(1, frac));
      const spd = msg.elapsed > 0.05 ? (msg.cur / msg.elapsed).toFixed(1) : '—';
      setStage('姿态推理（5 fps 抽帧）');
      setDetail(`已处理 ${msg.cur}/${msg.tot} 帧 · 已用 ${msg.elapsed.toFixed(1)}s · ${spd} 帧/秒`);
      break;
    }
    case 'result':
      handleResult(msg.payload);
      break;
    case 'error':
      handleWorkerError(msg.message || '未知错误');
      break;
    case 'cacheCleared':
      appendLog('已清除本地姿态特征缓存（IndexedDB）', 'dim');
      setDetail('已清除本地缓存');
      toast('缓存已清除');
      break;
    default:
      break;
  }
}

function readProgress() {
  const txt = el.pctText.textContent.replace('%', '');
  return (parseFloat(txt) || 0) / 100;
}

function handleWorkerError(message) {
  const job = state.job;
  appendLog(`错误：${message}`, 'error');
  if (job && job.active) {
    finishJob(false, `失败：${message}`);
  } else {
    setEnvPill('err', '● 引擎初始化失败');
    setStage('推理引擎不可用');
    setDetail(message);
  }
  toast(message);
}

// ---------- 文件选择 ----------
function resetForNewFile() {
  state.result = null;
  state.previewSpan = null;
  state.previewIdx = -1;
  el.previewCard.classList.add('hidden');
  try { el.video.pause(); } catch (_) { /* ignore */ }
  el.video.removeAttribute('src');
  el.video.load();
  if (state.previewUrl) { URL.revokeObjectURL(state.previewUrl); state.previewUrl = null; }
  clearOutputs();
  el.rallyBody.innerHTML = '<tr class="empty"><td colspan="5">还没有回合数据 —— 选择视频并开始分析</td></tr>';
  el.summary.textContent = '尚无检测结果';
  el.downloadJsonBtn.disabled = true;
  el.copyJsonBtn.disabled = true;
  drawTimeline([], 0);
}

function setFile(file) {
  if (!file) return;
  if (state.busy) { toast('任务进行中，请先取消或等待完成'); return; }
  const okType = (file.type && file.type.startsWith('video/')) || /\.(mp4|m4v|mov|mkv|webm)$/i.test(file.name);
  if (!okType) {
    toast('请选择视频文件（推荐 H.264 编码的 MP4/MOV）');
    return;
  }
  state.file = file;
  resetForNewFile();
  el.fileMeta.classList.remove('hidden');
  el.fileMeta.innerHTML = `<b>${escapeHtml(file.name)}</b><br>${fmtSize(file.size)} · ${escapeHtml(file.type || '未知类型')}`;
  setStage('已选择视频，点击「开始分析」');
  setDetail(`${file.name} · ${fmtSize(file.size)}`);
  setProgress(0);
  el.footStatus.textContent = '视频已就绪（本地）';
  appendLog(`已选择文件：${file.name}（${fmtSize(file.size)}）`, 'dim');
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// ---------- 任务控制 ----------
function setBusy(b) {
  state.busy = b;
  el.startBtn.disabled = b;
  el.cancelBtn.disabled = !b;
  el.backendSel.disabled = b;
  el.clearCacheBtn.disabled = b;
  el.dropZone.style.pointerEvents = b ? 'none' : '';
  el.dropZone.style.opacity = b ? '0.65' : '';
  el.startBtn.textContent = b ? '分析中…' : '▶ 开始分析';
}

function finishJob(ok, detail) {
  const job = state.job;
  if (job) job.active = false;
  setBusy(false);
  el.footStatus.textContent = detail || (ok ? '完成' : '已结束');
  if (ok) {
    setStage('完成');
    setProgress(1);
  } else if (/取消/.test(detail || '')) {
    setStage('已取消');
  } else {
    setStage('任务结束（有错误）');
  }
  if (detail) setDetail(detail);
}

async function startJob() {
  if (state.busy) return;
  if (!state.file) { toast('请先选择或拖入视频文件'); return; }
  if (typeof VideoDecoder === 'undefined') {
    toast('当前浏览器不支持 WebCodecs，无法解析视频');
    return;
  }
  const before = clampNum(el.beforeInput.value, 0, 3599, 1.0);
  const after = clampNum(el.afterInput.value, 0, 3599, 0.7);
  el.beforeInput.value = before;
  el.afterInput.value = after;
  const mode = modeValue();
  const analyzeOnly = el.analyzeOnly.checked;
  const useCache = el.useCache.checked;
  const exportPlanned = !analyzeOnly;
  if (exportPlanned && typeof VideoEncoder === 'undefined') {
    toast('当前浏览器不支持 WebCodecs 视频编码，请勾选「仅分析」');
    return;
  }

  const token = ++state.token;
  state.job = {
    token, active: true, exportPlanned, exportMode: mode,
    analysisBase: 0.04, analysisEnd: exportPlanned ? 0.72 : 1.0,
    startedAt: performance.now(), exportAbort: null, outputs: null,
  };

  setBusy(true);
  el.log.innerHTML = '';
  el.downloadJsonBtn.disabled = true;
  el.copyJsonBtn.disabled = true;
  clearOutputs();
  el.rallyBody.innerHTML = '<tr class="empty"><td colspan="5">分析中，请稍候…</td></tr>';
  el.summary.textContent = '分析中…';
  drawTimeline([], 0);
  setProgress(0.01);
  setStage('解码音频…');
  setDetail('提取 16 kHz 单声道音频用于击球 onset');
  appendLog(`▶ 开始分析：${state.file.name} · 留白 前 ${before}s / 后 ${after}s · ${analyzeOnly ? '仅分析 JSON' : modeLabel(mode)}`, 'accent');

  try {
    const tA = performance.now();
    let audio = null;
    try { audio = await decodeAudioMono16k(state.file); } catch (_) { audio = null; }
    if (state.token !== token) return;
    if (audio) {
      appendLog(`音频已解码：${(audio.length / 16000).toFixed(1)}s @16 kHz（${Math.round(performance.now() - tA)} ms）`, 'dim');
    } else {
      appendLog('未能解码音轨，将仅使用姿态特征检测', 'warn');
    }
    if (state.job && state.job.analysisBase !== undefined) state.job.analysisBase = 0.04;
    setProgress(0.04);
    setStage('等待推理引擎…');
    const w = state.worker;
    if (!w) throw new Error('Worker 未初始化');
    const transfer = audio && audio.buffer ? [audio.buffer] : [];
    w.postMessage({
      type: 'analyze', file: state.file, before, after, useCache, audioPcm16: audio,
      debug: DEBUG,
    }, transfer);
  } catch (e) {
    appendLog(`启动失败：${e && e.message ? e.message : e}`, 'error');
    finishJob(false, '启动失败');
  }
}

function cancelJob() {
  if (!state.busy) return;
  state.token++;
  const job = state.job;
  if (job) {
    job.active = false;
    if (job.exportAbort) {
      try { job.exportAbort.abort(); } catch (_) { /* ignore */ }
    }
  }
  // 解析 / 推理 / 检测在 Worker 中同步推进，直接终止并重建 Worker
  spawnWorker();
  finishJob(false, '已取消');
  appendLog('已取消当前任务', 'warn');
  toast('已取消');
}

// ---------- 结果 ----------
function handleResult(payload) {
  const job = state.job;
  if (!job || !job.active || job.token !== state.token) return;
  state.result = payload;
  window.__rallycutResult = payload;
  if (DEBUG && payload.debug) window.__rallycutDebug = payload.debug;
  renderResult(payload);
  setProgress(job.analysisEnd);
  const t = payload.timings || {};
  const parts = [];
  if (t.pose) parts.push(`姿态 ${(t.pose / 1000).toFixed(1)}s`);
  if (t.audio) parts.push(`音频 ${(t.audio / 1000).toFixed(1)}s`);
  if (t.detect) parts.push(`检测 ${(t.detect / 1000).toFixed(1)}s`);
  if (t.total) parts.push(`合计 ${(t.total / 1000).toFixed(1)}s`);
  appendLog(
    `分析完成：${payload.frames} 帧 · ${payload.people} 人 · ${payload.mode} ×${payload.clusters} · ${payload.spans.length} 个回合` +
    (payload.cached ? ' · 命中缓存' : '') + (parts.length ? ` · ${parts.join(' / ')}` : ''),
    'accent',
  );
  setStage('分析完成');
  if (!payload.spans.length) {
    finishJob(true, '未检测到回合');
    appendLog('未检测到回合区间（可尝试调整留白或检查视频内容）', 'warn');
    return;
  }
  if (!job.exportPlanned) {
    downloadJson();
    finishJob(true, `分析完成：${payload.spans.length} 个回合（未导出视频）`);
    return;
  }
  runExport();
}

function renderResult(payload) {
  const spans = payload.spans || [];
  const dur = payload.duration || 0;
  const kept = payload.kept_seconds || 0;
  const pct = dur > 0 ? (kept / dur) * 100 : 0;
  el.summary.textContent = spans.length
    ? `共 ${spans.length} 个回合 · 保留 ${fmtTime(kept)} / ${fmtTime(dur)}（${pct.toFixed(1)}%）`
    : `未检测到回合（视频时长 ${fmtTime(dur)}）`;

  if (!spans.length) {
    el.rallyBody.innerHTML = '<tr class="empty"><td colspan="5">未检测到回合</td></tr>';
  } else {
    el.rallyBody.innerHTML = spans.map(([a, b], i) => `
      <tr data-idx="${i}">
        <td>${i + 1}</td>
        <td>${fmtTime(a)}</td>
        <td>${fmtTime(b)}</td>
        <td><span class="dur-badge">${(b - a).toFixed(1)}s</span></td>
        <td><button class="play-link" data-play="${i}" type="button">▶ 预览</button></td>
      </tr>`).join('');
  }
  el.downloadJsonBtn.disabled = !spans.length;
  el.copyJsonBtn.disabled = !spans.length;
  drawTimeline(spans, dur);
}

function reportObject() {
  const p = state.result;
  if (!p) return null;
  return {
    duration: Math.round((p.duration || 0) * 1000) / 1000,
    kept_seconds: p.kept_seconds,
    intervals: p.spans,
  };
}

function drawTimeline(spans, duration) {
  const canvas = el.timeline;
  const cssW = canvas.clientWidth || 600;
  const cssH = 46;
  const dpr = window.devicePixelRatio || 1;
  if (canvas.width !== Math.round(cssW * dpr) || canvas.height !== Math.round(cssH * dpr)) {
    canvas.width = Math.round(cssW * dpr);
    canvas.height = Math.round(cssH * dpr);
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, cssW, cssH);
  // 背景
  ctx.fillStyle = '#FAFCFC';
  ctx.fillRect(0, 0, cssW, cssH);
  if (!duration || duration <= 0) {
    ctx.fillStyle = '#9AA9AD';
    ctx.font = '12px "Microsoft YaHei UI", sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('回合时间轴', cssW / 2, cssH / 2);
    return;
  }
  const pad = 10;
  const w = cssW - pad * 2;
  const x = (t) => pad + (Math.max(0, Math.min(duration, t)) / duration) * w;
  // 刻度
  ctx.strokeStyle = '#E1E9E7';
  ctx.lineWidth = 1;
  const ticks = Math.min(12, Math.max(2, Math.floor(cssW / 90)));
  ctx.fillStyle = '#8A9CA1';
  ctx.font = '10px "Consolas", monospace';
  ctx.textBaseline = 'bottom';
  for (let i = 0; i <= ticks; i++) {
    const t = (duration * i) / ticks;
    const px = x(t);
    ctx.beginPath();
    ctx.moveTo(px, 14);
    ctx.lineTo(px, cssH - 12);
    ctx.stroke();
    ctx.textAlign = i === 0 ? 'left' : i === ticks ? 'right' : 'center';
    ctx.fillText(fmtTime(t), px, 12);
  }
  // 回合区间
  const baseY = 18;
  const barH = cssH - 12 - baseY;
  spans.forEach(([a, b], i) => {
    const x0 = x(a), x1 = Math.max(x0 + 2, x(b));
    const r = Math.min(4, (x1 - x0) / 2);
    ctx.beginPath();
    ctx.fillStyle = i === state.previewIdx ? '#FFB84D' : '#0F6B5F';
    if (ctx.roundRect) ctx.roundRect(x0, baseY, x1 - x0, barH, r);
    else ctx.rect(x0, baseY, x1 - x0, barH);
    ctx.fill();
  });
  // 当前预览位置
  if (state.result && state.previewSpan && !el.previewCard.classList.contains('hidden')) {
    const t = el.video.currentTime;
    if (isFinite(t)) {
      ctx.strokeStyle = '#FF8A00';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(x(t), baseY - 2);
      ctx.lineTo(x(t), baseY + barH + 2);
      ctx.stroke();
    }
  }
}

// ---------- 预览 ----------
function openPreview(idx) {
  const res = state.result;
  if (!res || !res.spans || !res.spans[idx]) return;
  const [a, b] = res.spans[idx];
  if (!state.previewUrl) state.previewUrl = URL.createObjectURL(state.file);
  const video = el.video;
  const needLoad = video.src !== state.previewUrl;
  if (needLoad) video.src = state.previewUrl;
  el.previewCard.classList.remove('hidden');
  el.previewTitle.textContent = `回合 #${idx + 1} · ${fmtTime(a)} – ${fmtTime(b)}（${(b - a).toFixed(1)}s）`;
  state.previewSpan = [a, b];
  state.previewIdx = idx;
  markPlayingRow(idx);
  drawTimeline(res.spans, res.duration);
  el.previewCard.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  const seekPlay = () => {
    try { video.currentTime = a; } catch (_) { /* ignore */ }
    video.play().catch((e) => {
      appendLog(`预览播放被浏览器拦截：${e && e.message ? e.message : e}`, 'warn');
    });
  };
  if (needLoad) {
    video.addEventListener('loadedmetadata', seekPlay, { once: true });
  } else {
    seekPlay();
  }
}

function closePreview() {
  el.previewCard.classList.add('hidden');
  state.previewSpan = null;
  state.previewIdx = -1;
  try { el.video.pause(); } catch (_) { /* ignore */ }
  markPlayingRow(-1);
  if (state.result) drawTimeline(state.result.spans, state.result.duration);
}

function markPlayingRow(idx) {
  for (const tr of el.rallyBody.querySelectorAll('tr[data-idx]')) {
    tr.classList.toggle('playing', Number(tr.dataset.idx) === idx);
  }
}

el.video.addEventListener('timeupdate', () => {
  const span = state.previewSpan;
  if (!span) return;
  if (el.video.currentTime >= span[1] - 0.01) {
    el.video.pause();
  }
  if (state.result) drawTimeline(state.result.spans, state.result.duration);
});
el.video.addEventListener('play', () => {
  if (state.result) drawTimeline(state.result.spans, state.result.duration);
});
el.video.addEventListener('pause', () => {
  if (state.result) drawTimeline(state.result.spans, state.result.duration);
});
el.closePreview.addEventListener('click', closePreview);

// ---------- 导出 ----------
async function runExport() {
  const job = state.job;
  if (!job || !state.result) return;
  const mode = job.exportMode;
  job.exportAbort = new AbortController();
  setStage('导出视频…');
  setDetail('准备编码器…');
  appendLog(`▶ 开始导出视频（${modeLabel(mode)}）…`, 'accent');
  try {
    const res = await exportRallies(state.file, state.result.spans, {
      mode,
      signal: job.exportAbort.signal,
      onLog: (text, kind) => appendLog(text, kind || 'info'),
      onProgress: (frac, stage, detail) => {
        if (!job.active || job.token !== state.token) return;
        setStage(stage || '导出视频…');
        setProgress(job.analysisEnd + (1 - job.analysisEnd) * frac);
        if (detail) setDetail(detail);
      },
    });
    if (!job.active || job.token !== state.token) return;
    job.outputs = res.outputs;
    renderOutputs(res.outputs);
    const totalMB = res.outputs.reduce((s, o) => s + o.size, 0) / 1048576;
    finishJob(true, `完成：导出 ${res.outputs.length} 个文件（${totalMB.toFixed(1)} MB）+ JSON`);
    appendLog(`✔ 导出完成：${res.outputs.length} 个 MP4（${res.videoCodec}${res.audioCodec ? ' + ' + res.audioCodec.toUpperCase() : '，无音频'}），共 ${totalMB.toFixed(2)} MB`, 'accent');
    toast(`导出完成：${res.outputs.length} 个 MP4`);
    triggerDownloads(res.outputs);
    const jobToken = job.token;
    setTimeout(() => {
      if (state.job && state.job.token === jobToken && state.result) downloadJson();
    }, 180 * res.outputs.length + 220);
  } catch (e) {
    if (e && (e.name === 'AbortError' || !job.active)) {
      appendLog('导出已取消', 'warn');
      return;
    }
    const msg = e && e.message ? e.message : String(e);
    appendLog(`导出失败：${msg}`, 'error');
    if (job.active) finishJob(false, `导出失败：${msg}`);
    toast('导出失败：' + msg);
  }
}

function clearOutputs() {
  for (const u of state.outputUrls) {
    try { URL.revokeObjectURL(u); } catch (_) { /* ignore */ }
  }
  state.outputUrls = [];
  el.outputs.innerHTML = '';
  el.outputs.classList.add('hidden');
}

function renderOutputs(outputs) {
  clearOutputs();
  if (!outputs || !outputs.length) return;
  el.outputs.classList.remove('hidden');
  const rows = outputs.map((o) => {
    const url = URL.createObjectURL(o.blob);
    state.outputUrls.push(url);
    const label = o.kind === 'merged'
      ? '合并回合 MP4'
      : `单回合切片 #${o.index}（${fmtTime(o.start)} – ${fmtTime(o.end)}）`;
    return `<div class="out-row"><a class="out-link" href="${url}" download="${escapeHtml(o.name)}">${escapeHtml(o.name)}</a>` +
      `<span class="out-meta">${label} · ${(o.size / 1048576).toFixed(2)} MB</span>` +
      `<button class="btn ghost small out-dl" data-out="${escapeHtml(o.name)}" type="button">下载</button></div>`;
  }).join('');
  el.outputs.innerHTML = `<div class="out-head">导出文件（点击文件名或下载按钮；如未自动弹出请点此下载）</div>${rows}`;
}

function triggerDownloads(outputs) {
  outputs.forEach((o, i) => {
    setTimeout(() => downloadBlob(o.blob, o.name), 180 * i + 60);
  });
}

function downloadBlob(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

// ---------- JSON 下载 / 复制 ----------
function downloadJson() {
  const rep = reportObject();
  if (!rep) { toast('尚无分析结果'); return; }
  const text = JSON.stringify(rep, null, 2) + '\n';
  const blob = new Blob([text], { type: 'application/json' });
  downloadBlob(blob, `${stemOf(state.file ? state.file.name : 'video')}.rallies.json`);
  appendLog(`已下载区间 JSON：${rep.intervals.length} 个回合`, 'dim');
  toast('已下载区间 JSON');
}

async function copyJson() {
  const rep = reportObject();
  if (!rep) { toast('尚无分析结果'); return; }
  const text = JSON.stringify(rep, null, 2);
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
    } else {
      throw new Error('clipboard unavailable');
    }
    toast('已复制回合区间 JSON');
    appendLog('已复制区间 JSON 到剪贴板', 'dim');
  } catch (_) {
    // 回退：临时 textarea + execCommand
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      toast(ok ? '已复制回合区间 JSON' : '复制失败，请手动下载 JSON');
    } catch (e) {
      toast('复制失败，请手动下载 JSON');
    }
  }
}

// ---------- 事件绑定 ----------
el.dropZone.addEventListener('click', () => { if (!state.busy) el.fileInput.click(); });
el.dropZone.addEventListener('keydown', (e) => {
  if ((e.key === 'Enter' || e.key === ' ') && !state.busy) { e.preventDefault(); el.fileInput.click(); }
});
el.fileInput.addEventListener('change', () => {
  const f = el.fileInput.files && el.fileInput.files[0];
  if (f) setFile(f);
  el.fileInput.value = '';
});
['dragenter', 'dragover'].forEach((evt) => {
  el.dropZone.addEventListener(evt, (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (!state.busy) el.dropZone.classList.add('dragover');
  });
});
['dragleave', 'dragend'].forEach((evt) => {
  el.dropZone.addEventListener(evt, (e) => {
    e.preventDefault();
    el.dropZone.classList.remove('dragover');
  });
});
el.dropZone.addEventListener('drop', (e) => {
  e.preventDefault();
  e.stopPropagation();
  el.dropZone.classList.remove('dragover');
  const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
  if (f) setFile(f);
});
// 阻止整页拖入文件导致浏览器跳转
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => e.preventDefault());

el.startBtn.addEventListener('click', startJob);
el.cancelBtn.addEventListener('click', cancelJob);

el.backendSel.addEventListener('change', () => {
  if (state.busy) {
    el.backendSel.value = state.backend;
    toast('任务进行中，无法切换后端');
    return;
  }
  state.backend = el.backendSel.value;
  appendLog(`切换推理后端偏好：${el.backendSel.options[el.backendSel.selectedIndex].textContent}`, 'dim');
  spawnWorker();
});

el.clearCacheBtn.addEventListener('click', () => {
  if (state.busy) { toast('任务进行中，无法清除缓存'); return; }
  if (state.worker) state.worker.postMessage({ type: 'clearCache' });
});

el.tabs.forEach((tab) => {
  tab.addEventListener('click', () => {
    const name = tab.dataset.tab;
    el.tabs.forEach((t) => t.classList.toggle('active', t === tab));
    el.tabRallies.classList.toggle('active', name === 'rallies');
    el.tabLog.classList.toggle('active', name === 'log');
  });
});

el.rallyBody.addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-play]');
  if (!btn) return;
  openPreview(Number(btn.dataset.play));
});

el.outputs.addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-out]');
  if (!btn) return;
  const name = btn.dataset.out;
  const job = state.job;
  const o = job && job.outputs ? job.outputs.find((x) => x.name === name) : null;
  if (o) downloadBlob(o.blob, o.name);
});

el.downloadJsonBtn.addEventListener('click', downloadJson);
el.copyJsonBtn.addEventListener('click', copyJson);

el.analyzeOnly.addEventListener('change', () => {
  const dis = el.analyzeOnly.checked;
  document.querySelectorAll('input[name="mode"]').forEach((r) => { r.disabled = dis; });
});

window.addEventListener('resize', () => {
  if (state.result) drawTimeline(state.result.spans, state.result.duration);
  else drawTimeline([], 0);
});

// ---------- 启动 ----------
(function boot() {
  const qs = new URLSearchParams(location.search);
  const qb = qs.get('backend');
  if (qb && ['auto', 'wasm', 'webgpu'].includes(qb)) {
    state.backend = qb;
    el.backendSel.value = qb;
  }
  if (typeof VideoDecoder === 'undefined' || typeof VideoEncoder === 'undefined') {
    const noDec = typeof VideoDecoder === 'undefined';
    setEnvPill('err', noDec ? '● 浏览器不支持 WebCodecs 解码' : '● 不支持 WebCodecs 编码');
    setStage('当前浏览器不支持 WebCodecs');
    setDetail(noDec
      ? '请使用新版 Chrome / Edge（推荐桌面版 116+），并通过 http://127.0.0.1 本地服务器打开本页面'
      : '无法导出视频；可勾选「仅分析」只计算回合区间');
    el.startBtn.disabled = noDec;
    el.footStatus.textContent = '环境不满足';
    appendLog('环境检查失败：WebCodecs 不可用（需 Chrome/Edge 最新版 + 安全上下文 localhost/127.0.0.1）', 'error');
    drawTimeline([], 0);
    if (noDec) return;
  }
  drawTimeline([], 0);
  appendLog('RallyCut Web 启动：全流程本地执行，视频与音频不会离开本机', 'dim');
  if (typeof SharedArrayBuffer === 'undefined') {
    appendLog('未启用跨源隔离（SharedArrayBuffer 不可用），WASM 将使用单线程；请确认通过 web/server.mjs 打开页面', 'warn');
  }
  spawnWorker();
})();
