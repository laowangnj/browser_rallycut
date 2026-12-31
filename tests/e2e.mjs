// 浏览器端到端测试：真实 Chrome（headless=new）+ 本地服务器，
// 走完整用户流程（选文件 → 分析 → 导出 → 下载），并与 Python 0.9.1 黄金夹具对比回合区间，
// 再用 ffprobe 校验导出的 MP4。
//
// 用法： node tests/e2e.mjs [--sample=路径] [--golden=路径] [--mode=both|merged|clips]
//                          [--analyze-only] [--keep] [--port=8765]
// 环境变量：CHROME（Chrome/Edge 可执行文件）、FFPROBE（ffprobe 路径，默认 PATH 或 ../tools/ffmpeg）、RALLYCUT_HEADFUL=1 显示窗口

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB = path.resolve(__dirname, '..');
const FIXTURES = path.join(WEB, 'tests/fixtures');

const args = process.argv.slice(2);
const argVal = (name) => {
  const hit = args.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : null;
};
const hasFlag = (name) => args.includes(`--${name}`);

const PORT = Number(argVal('port') || process.env.RALLYCUT_PORT || 8765);
const SAMPLE = path.resolve(argVal('sample') || path.join(FIXTURES, 'sample60.mp4'));
const GOLDEN = path.resolve(argVal('golden') || path.join(FIXTURES, 'py_sample60.json'));
const MODE = argVal('mode') || 'both';
const ANALYZE_ONLY = hasFlag('analyze-only') || MODE === 'analyze-only';
const KEEP = hasFlag('keep');
const HEADFUL = process.env.RALLYCUT_HEADFUL === '1';

const CHROME_CANDIDATES = [
  process.env.CHROME,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/google-chrome', '/usr/bin/chromium', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].filter(Boolean);
const CHROME = CHROME_CANDIDATES.find((p) => fs.existsSync(p));
if (!CHROME) { console.error('找不到 Chrome/Edge，可通过 CHROME 环境变量指定'); process.exit(2); }

const FFPROBE = process.env.FFPROBE
  || [path.join(WEB, '../tools/ffmpeg/bin/ffprobe.exe'), 'ffprobe'].find((p) => p === 'ffprobe' || fs.existsSync(p));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class CDP {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.nextId = 0;
    this.pending = new Map();
    this.handlers = new Map();
    this.closed = false;
    this.ws.onmessage = (ev) => {
      let m;
      try { m = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data)); } catch (_) { return; }
      if (m.id) {
        const p = this.pending.get(m.id);
        if (!p) return;
        this.pending.delete(m.id);
        if (m.error) p.reject(new Error(`${m.error.message || JSON.stringify(m.error)}`));
        else p.resolve(m.result);
      } else if (m.method) {
        const fn = this.handlers.get(m.method);
        if (fn) fn(m.params, m.sessionId);
      }
    };
    this.ws.onclose = () => { this.closed = true; };
    this.opened = new Promise((res, rej) => {
      this.ws.onopen = () => res();
      this.ws.onerror = (e) => rej(new Error('CDP WebSocket 连接失败: ' + (e.message || e)));
    });
  }
  send(method, params = {}, sessionId) {
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      const payload = { id, method, params };
      if (sessionId) payload.sessionId = sessionId;
      try { this.ws.send(JSON.stringify(payload)); } catch (e) { this.pending.delete(id); reject(e); }
    });
  }
  on(method, fn) { this.handlers.set(method, fn); }
  close() { try { this.ws.close(); } catch (_) { /* ignore */ } }
}

async function waitFor(fn, timeoutMs, label, intervalMs = 300) {
  const t0 = Date.now();
  for (;;) {
    let v;
    try { v = await fn(); } catch (_) { v = null; }
    if (v) return v;
    if (Date.now() - t0 > timeoutMs) throw new Error(`等待超时：${label}`);
    await sleep(intervalMs);
  }
}

async function fetchJson(url, tries = 40) {
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url);
      if (r.ok) return await r.json();
    } catch (_) { /* retry */ }
    await sleep(250);
  }
  throw new Error('无法连接 ' + url);
}

function ffprobe(file) {
  const r = spawnSync(FFPROBE, [
    '-v', 'error', '-show_entries',
    'format=duration,size,format_name:stream=codec_type,codec_name,width,height,nb_frames,duration,sample_rate,channels',
    '-of', 'json', file,
  ], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`ffprobe 失败 ${file}: ${r.stderr}`);
  return JSON.parse(r.stdout);
}

async function main() {
  if (!fs.existsSync(SAMPLE)) throw new Error('样本不存在: ' + SAMPLE);
  const golden = JSON.parse(fs.readFileSync(GOLDEN, 'utf8'));
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rallycut-e2e-'));
  const profileDir = path.join(tmpDir, 'profile');
  const downloadDir = path.join(tmpDir, 'downloads');
  fs.mkdirSync(profileDir, { recursive: true });
  fs.mkdirSync(downloadDir, { recursive: true });

  // 服务器是否已启动；否则自己拉起
  let serverProc = null;
  let serverUp = false;
  try {
    const r = await fetch(`http://127.0.0.1:${PORT}/index.html`);
    serverUp = r.ok;
  } catch (_) { serverUp = false; }
  if (!serverUp) {
    serverProc = spawn(process.execPath, [path.join(WEB, 'server.mjs'), String(PORT)], {
      cwd: WEB, stdio: 'ignore', windowsHide: true,
    });
    await waitFor(async () => (await fetch(`http://127.0.0.1:${PORT}/index.html`)).ok, 10000, '本地服务器启动');
  }

  const dbgPort = 9300 + Math.floor(Math.random() * 400);
  const chromeArgs = [
    ...(HEADFUL ? [] : ['--headless=new']),
    `--remote-debugging-port=${dbgPort}`,
    `--user-data-dir=${profileDir}`,
    '--no-first-run', '--no-default-browser-check',
    '--autoplay-policy=no-user-gesture-required',
    '--disable-background-timer-throttling', '--disable-renderer-backgrounding',
    '--disable-popup-blocking',
    '--enable-features=SharedArrayBuffer',
    '--window-size=1360,980',
    'about:blank',
  ];
  const chrome = spawn(CHROME, chromeArgs, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
  let chromeStderr = '';
  chrome.stderr.on('data', (d) => { chromeStderr += d.toString(); });
  let browser0 = null;
  const cleanup = () => {
    try { if (browser0) browser0.close(); } catch (_) { /* ignore */ }
    try { chrome.kill(); } catch (_) { /* ignore */ }
    if (serverProc) { try { serverProc.kill(); } catch (_) { /* ignore */ } }
    if (!KEEP) { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) { /* ignore */ } }
  };
  process.on('exit', cleanup);
  if (!process.env.RALLYCUT_E2E_NOCATCH) {
    process.on('uncaughtException', (e) => { console.error(e); cleanup(); process.exit(1); });
    process.on('unhandledRejection', (e) => { console.error('unhandledRejection:', e); cleanup(); process.exit(1); });
  }

  let version;
  try {
    version = await fetchJson(`http://127.0.0.1:${dbgPort}/json/version`, 60);
  } catch (e) {
    throw new Error(`Chrome 启动失败：${e.message}\n${chromeStderr.slice(0, 1200)}`);
  }
  const browser = new CDP(version.webSocketDebuggerUrl);
  browser0 = browser;
  await browser.opened;

  const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await browser.send('Target.attachToTarget', { targetId, flatten: true });
  const send = (method, params) => browser.send(method, params, sessionId);
  const evaluate = async (expression, awaitPromise = false) => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise, returnByValue: true });
    if (r.exceptionDetails) {
      throw new Error('页面执行异常: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
    }
    return r.result.value;
  };

  const pageErrors = [];
  const consoleLines = [];
  browser.on('Runtime.exceptionThrown', (p) => {
    const d = p.exceptionDetails;
    pageErrors.push(d.exception?.description || d.text || JSON.stringify(d));
  });
  browser.on('Runtime.consoleAPICalled', (p) => {
    const text = (p.args || []).map((a) => a.value ?? a.description ?? '').join(' ');
    consoleLines.push(`[${p.type}] ${text}`);
  });
  browser.on('Log.entryAdded', (p) => {
    if (p.entry.level === 'error' || p.entry.level === 'warning') {
      consoleLines.push(`[log:${p.entry.level}] ${p.entry.text} ${p.entry.url || ''}`);
    }
  });

  await send('Runtime.enable');
  await send('Log.enable');
  await send('Page.enable');
  await send('DOM.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: 1360, height: 1120, deviceScaleFactor: 1, mobile: false });
  await browser.send('Browser.setDownloadBehavior', {
    behavior: 'allow', downloadPath: downloadDir, eventsEnabled: true,
  });

  const dbgQuery = [
    process.env.RALLYCUT_DEBUG === '1' ? 'debug=1' : null,
    process.env.RALLYCUT_BACKEND ? `backend=${encodeURIComponent(process.env.RALLYCUT_BACKEND)}` : null,
  ].filter(Boolean).join('&');
  await send('Page.navigate', { url: `http://127.0.0.1:${PORT}/index.html${dbgQuery ? '?' + dbgQuery : ''}` });
  await waitFor(async () => (await evaluate('document.readyState')) === 'complete', 15000, '页面加载');

  console.log('页面已加载，等待推理引擎初始化…');
  let pill;
  try {
    pill = await waitFor(async () => {
      const t = await evaluate(`document.getElementById('envPill').textContent`);
      const cls = await evaluate(`document.getElementById('envPill').className`);
      const gpu = await evaluate(`document.getElementById('envPill').title || ''`);
      if (/pill-ok/.test(cls)) return { text: t, gpu, ok: true };
      if (/pill-err/.test(cls)) return { text: t, gpu, ok: false };
      return null;
    }, 60000, '推理引擎初始化');
  } catch (e) {
    console.log('--- 初始化超时诊断 ---');
    console.log('pill:', await evaluate(`document.getElementById('envPill').className + ' | ' + document.getElementById('envPill').textContent`));
    console.log('stage:', await evaluate(`document.getElementById('stageText').textContent`));
    console.log('detail:', await evaluate(`document.getElementById('detailText').textContent`));
    console.log('log:\n' + await evaluate(`document.getElementById('log').textContent`));
    console.log('console:\n' + consoleLines.join('\n'));
    console.log('pageErrors:\n' + pageErrors.join('\n'));
    throw e;
  }
  console.log('  环境：', pill.text + (pill.gpu ? '（' + pill.gpu + '）' : ''));
  if (!pill.ok) {
    const detail = await evaluate(`document.getElementById('detailText').textContent`);
    throw new Error(`推理引擎初始化失败：${pill.text} · ${detail}`);
  }

  // 调试：打印 WebGPU 适配器与 WebGL 渲染器，确认用的是哪块 GPU
  if (process.env.RALLYCUT_PROBE === '1') {
    const info = await evaluate(`(async () => {
      const desc = async (a) => {
        if (!a) return null;
        let i = a.info || null;
        if (!i && typeof a.requestAdapterInfo === 'function') { try { i = await a.requestAdapterInfo(); } catch (_) {} }
        return i ? { vendor: i.vendor, architecture: i.architecture, device: i.device, description: i.description } : null;
      };
      const res = { hasGpu: !!navigator.gpu };
      if (navigator.gpu) {
        res.default = await desc(await navigator.gpu.requestAdapter());
        res.highPerf = await desc(await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' }));
        res.lowPower = await desc(await navigator.gpu.requestAdapter({ powerPreference: 'low-power' }));
      }
      try {
        const c = document.createElement('canvas');
        const gl = c.getContext('webgl2') || c.getContext('webgl');
        const ext = gl && gl.getExtension('WEBGL_debug_renderer_info');
        res.webglRenderer = gl ? gl.getParameter(ext ? ext.UNMASKED_RENDERER_WEBGL : gl.RENDERER) : null;
      } catch (e) { res.webglRenderer = 'err ' + e.message; }
      return res;
    })()`, true);
    console.log('  GPU 探测：', JSON.stringify(info));
    cleanup();
    process.exit(0);
  }

  // 选择文件
  const doc = await send('DOM.getDocument', { depth: -1 });
  const node = await send('DOM.querySelector', { nodeId: doc.root.nodeId, selector: '#fileInput' });
  await send('DOM.setFileInputFiles', { nodeId: node.nodeId, files: [SAMPLE] });
  await sleep(300);
  const fileMeta = await evaluate(`document.getElementById('fileMeta').textContent`);
  console.log('  已选择：', fileMeta);

  if (ANALYZE_ONLY) {
    await evaluate(`document.getElementById('analyzeOnly').click()`);
  } else {
    const radios = await evaluate(`document.querySelectorAll('input[name="mode"]').length`);
    await evaluate(`(() => {
      const r = [...document.querySelectorAll('input[name="mode"]')].find(x => x.value === ${JSON.stringify(MODE)});
      if (r) { r.checked = true; }
      return true;
    })()`);
  }

  const failures = [];
  if (process.env.RALLYCUT_CANCEL === '1') {
    console.log('▶ 取消测试：开始后 2.5s 点击取消，等待 Worker 重建…');
    await evaluate(`document.getElementById('startBtn').click()`);
    await sleep(2500);
    await evaluate(`document.getElementById('cancelBtn').click()`);
    const st = await evaluate(`document.getElementById('stageText').textContent`);
    const startDisabled = await evaluate(`document.getElementById('startBtn').disabled`);
    const cancelDisabled = await evaluate(`document.getElementById('cancelBtn').disabled`);
    console.log(`  取消后：stage=${st} · startDisabled=${startDisabled} · cancelDisabled=${cancelDisabled}`);
    if (st !== '已取消' || startDisabled || !cancelDisabled) failures.push('取消失败：UI 未恢复到可重新开始状态');
    try {
      await waitFor(async () => /pill-ok/.test(await evaluate(`document.getElementById('envPill').className`)), 60000, '取消后 Worker 重建');
      console.log('  取消后 Worker 重建就绪 ✓');
    } catch (e) { failures.push('取消后 Worker 重建失败'); }
    await sleep(300);
  }

  const t0 = Date.now();
  console.log(`▶ 开始分析（${ANALYZE_ONLY ? '仅分析' : MODE}）…`);
  await evaluate(`document.getElementById('startBtn').click()`);

  let lastPrint = '';
  const doneStage = await waitFor(async () => {
    const stage = await evaluate(`document.getElementById('stageText').textContent`);
    const pct = await evaluate(`document.getElementById('pctText').textContent`);
    const detail = await evaluate(`document.getElementById('detailText').textContent`);
    const line = `${stage} ${pct} ${detail}`;
    if (line !== lastPrint) { lastPrint = line; console.log('   ', line); }
    const logTxt = await evaluate(`document.getElementById('log').textContent`);
    if (stage === '完成') return 'ok';
    if (stage === '已取消') return 'cancelled';
    if (stage.startsWith('任务结束') || stage === '未检测到回合') return 'error';
    if (/导出失败|失败：/.test(logTxt) && !/导出视频/.test(stage)) return 'error';
    return null;
  }, 300000, '分析+导出完成');
  const elapsedAll = ((Date.now() - t0) / 1000).toFixed(1);
  console.log(`  流程结束：${doneStage}（${elapsedAll}s）`);

  const logText = await evaluate(`document.getElementById('log').textContent`);
  const summary = await evaluate(`document.getElementById('summary').textContent`);
  console.log('  摘要：', summary);
  if (doneStage !== 'ok') {
    console.log('--- 日志 ---');
    console.log(logText);
    throw new Error('流程未成功完成：' + doneStage);
  }

  // 读取页面精确回合区间
  const resultJson = await evaluate('JSON.stringify(window.__rallycutResult ? { spans: window.__rallycutResult.spans, duration: window.__rallycutResult.duration, kept_seconds: window.__rallycutResult.kept_seconds, cached: window.__rallycutResult.cached } : null)');
  const result = JSON.parse(resultJson || 'null');
  if (!result) throw new Error('页面未提供 window.__rallycutResult');
  const webSpans = result.spans;
  const webKept = result.kept_seconds;

  const rows = await evaluate(`JSON.stringify([...document.querySelectorAll('#rallyBody tr[data-idx]')].map(tr => {
    const td = tr.querySelectorAll('td');
    return { idx: Number(td[0].textContent), start: td[1].textContent, end: td[2].textContent, dur: td[3].textContent };
  }))`);
  const uiRows = JSON.parse(rows);
  const spanCount = webSpans.length;
  const expected = golden.spans || [];
  const tol = Number(process.env.RALLYCUT_SPAN_TOL || 1.0);
  let spansOk = spanCount === expected.length && uiRows.length === expected.length;
  let maxDev = 0;
  const devParts = [];
  if (spansOk) {
    for (let i = 0; i < expected.length; i++) {
      const [a, b] = expected[i];
      const da = Math.abs(webSpans[i][0] - a);
      const db = Math.abs(webSpans[i][1] - b);
      maxDev = Math.max(maxDev, da, db);
      devParts.push(`#${i + 1} Δ起${da.toFixed(2)}s/Δ止${db.toFixed(2)}s`);
      if (da > tol || db > tol) spansOk = false;
    }
  }
  console.log(`  回合数：${spanCount}（Python ${expected.length}）· 边界最大偏差 ${maxDev.toFixed(2)}s（容差 ${tol.toFixed(2)}s）· ${spansOk ? '一致 ✓' : '不一致 ✗'}`);
  if (devParts.length) console.log('    逐回合偏差：' + devParts.join('  '));
  console.log('    Web 区间：' + JSON.stringify(webSpans.map(([a, b]) => [+a.toFixed(2), +b.toFixed(2)])));

  // 导出输出文件
  let outputNames = [];
  const outputsJson = await evaluate(`JSON.stringify([...document.querySelectorAll('#outputs a.out-link')].map(a => a.textContent))`);
  outputNames = JSON.parse(outputsJson);

  // 等待下载落盘
  const jsonName = `${path.basename(SAMPLE).replace(/\.[^.]+$/, '')}.rallies.json`;
  const expectedDownloads = [...(ANALYZE_ONLY ? [] : outputNames), (ANALYZE_ONLY || outputNames.length) ? jsonName : null].filter(Boolean);
  if (expectedDownloads.length) {
    await waitFor(() => {
      const files = fs.readdirSync(downloadDir).filter((f) => !f.endsWith('.crdownload'));
      return expectedDownloads.every((n) => files.includes(n));
    }, 30000, '下载文件落盘').catch((e) => console.log('  ⚠ 下载等待：' + e.message));
  }
  const downloaded = fs.readdirSync(downloadDir).filter((f) => !f.endsWith('.crdownload'));
  console.log('  下载文件：', downloaded.join(', ') || '(无)');

  // 预览播放检查
  if (spanCount > 0 && process.env.RALLYCUT_NOPREVIEW !== '1') {
    try {
      await evaluate(`document.querySelector('#rallyBody button[data-play]').click()`);
      await sleep(1200);
      const pv = JSON.parse(await evaluate(`JSON.stringify({
        hidden: document.getElementById('previewCard').classList.contains('hidden'),
        title: document.getElementById('previewTitle').textContent,
        ready: document.getElementById('video').readyState,
        time: document.getElementById('video').currentTime,
        paused: document.getElementById('video').paused,
        err: document.getElementById('video').error ? document.getElementById('video').error.code : null,
      })`));
      console.log(`  预览：${pv.hidden ? '未打开 ✗' : '已打开 ✓'} · ${pv.title} · readyState=${pv.ready} · t=${pv.time.toFixed(2)}s · ${pv.paused ? '暂停' : '播放中'}${pv.err ? ' · error=' + pv.err : ''}`);
      if (pv.hidden || pv.ready < 1 || pv.err) failures.push('回合预览未能正常加载/播放');
      if (pv.title && spanCount > 0) {
        const a = webSpans[0][0];
        if (pv.ready >= 1 && Math.abs(pv.time - a) > 1.5 && pv.paused) {
          failures.push(`预览未定位到回合起点 ${a}s（当前 ${pv.time.toFixed(2)}s）`);
        }
      }
      await evaluate(`document.getElementById('closePreview').click()`);
    } catch (e) {
      failures.push('预览测试异常: ' + e.message);
    }
  }

  if (!spansOk) failures.push(`回合区间与 Python 黄金夹具不一致（最大偏差 ${maxDev.toFixed(2)}s，容差 ${tol}s）`);

  // ffprobe 校验 MP4
  for (const f of downloaded) {
    const full = path.join(downloadDir, f);
    if (f.endsWith('.json')) {
      try {
        const j = JSON.parse(fs.readFileSync(full, 'utf8'));
        const sameAsWeb = JSON.stringify(j.intervals) === JSON.stringify(webSpans);
        const keptSum = Math.round(webSpans.reduce((s, [a, b]) => s + (b - a), 0) * 1000) / 1000;
        console.log(`  JSON ${f}: duration=${j.duration} kept=${j.kept_seconds} intervals=${j.intervals.length} · 与页面结果一致${sameAsWeb ? ' ✓' : ' ✗'}`);
        if (!sameAsWeb) failures.push('JSON intervals 与页面结果不一致');
        if (Math.abs(j.kept_seconds - keptSum) > 0.002) failures.push(`JSON kept_seconds=${j.kept_seconds} 与区间和 ${keptSum} 不一致`);
      } catch (e) { failures.push('JSON 解析失败: ' + e.message); }
      continue;
    }
    try {
      const p = ffprobe(full);
      const v = p.streams.find((s) => s.codec_type === 'video');
      const a = p.streams.find((s) => s.codec_type === 'audio');
      const dur = Number(p.format.duration);
      console.log(`  MP4 ${f}: ${v ? v.codec_name + ' ' + v.width + 'x' + v.height + ' ' + (v.nb_frames || '?') + '帧' : '无视频'}` +
        `${a ? ' + ' + a.codec_name + ' ' + a.sample_rate + 'Hz ' + a.channels + 'ch' : ' + 无音频'} · ${dur.toFixed(2)}s · ${(Number(p.format.size) / 1048576).toFixed(2)}MB`);
      if (!v || v.codec_name !== 'h264') failures.push(`${f}: 视频编码不是 h264`);
      if (!a) failures.push(`${f}: 缺少音频轨`);
      if (f.endsWith('.rallies.mp4')) {
        const expDur = webSpans.reduce((s, [x, y]) => s + (y - x), 0);
        if (Math.abs(dur - expDur) > 0.35) failures.push(`${f}: 合并时长 ${dur.toFixed(2)} 与页面区间和 ${expDur.toFixed(2)} 相差过大`);
      } else if (f.startsWith('rally_')) {
        const idx = Number(f.replace(/^rally_(\d+)\.mp4$/, '$1')) - 1;
        if (webSpans[idx]) {
          const span = webSpans[idx][1] - webSpans[idx][0];
          if (Math.abs(dur - span) > 0.25) failures.push(`${f}: 切片时长 ${dur.toFixed(2)} 与区间 ${span.toFixed(2)} 相差过大`);
        } else {
          failures.push(`${f}: 没有对应的区间 #${idx + 1}`);
        }
      }
    } catch (e) {
      failures.push(`ffprobe ${f}: ${e.message}`);
    }
  }
  if (!ANALYZE_ONLY) {
    const wantOutputs = MODE === 'merged' ? 1 : MODE === 'clips' ? spanCount : spanCount + 1;
    if (outputNames.length !== wantOutputs) failures.push(`导出文件数 ${outputNames.length}，期望 ${wantOutputs}（${outputNames.join(',')}）`);
    const missing = expectedDownloads.filter((n) => !downloaded.includes(n));
    if (missing.length) failures.push('以下下载文件未落盘：' + missing.join(', '));
  }

  // 二次运行：验证 IndexedDB 特征缓存与参数重跑（RALLYCUT_TWICE=1）
  if (process.env.RALLYCUT_TWICE === '1') {
    console.log('▶ 第二次运行（调整后留白 0.9s，应命中特征缓存）…');
    await evaluate(`(() => { document.getElementById('afterInput').value = '0.9'; return true; })()`);
    const t1 = Date.now();
    await evaluate(`(() => { window.__rallycutResult = null; document.getElementById('startBtn').click(); return true; })()`);
    const done2 = await waitFor(async () => {
      const stage = await evaluate(`document.getElementById('stageText').textContent`);
      const hasRes = await evaluate('!!window.__rallycutResult');
      if (stage === '完成' && hasRes) return 'ok';
      if (stage === '已取消' || stage.startsWith('任务结束')) return 'err';
      return null;
    }, 120000, '二次运行完成');
    const res2 = JSON.parse(await evaluate('JSON.stringify(window.__rallycutResult)'));
    const log2 = await evaluate(`document.getElementById('log').textContent`);
    const usedCache = res2 && res2.cached === true && /复用已缓存特征/.test(log2);
    const sec = ((Date.now() - t1) / 1000).toFixed(1);
    console.log(`  二次运行：${done2}（${sec}s）· cached=${res2 && res2.cached} · ${usedCache ? '命中缓存 ✓' : '未命中缓存 ✗'} · spans=${JSON.stringify(res2.spans.map(([a, b]) => [+a.toFixed(2), +b.toFixed(2)]))}`);
    if (done2 !== 'ok') failures.push('二次运行未完成');
    if (!usedCache) failures.push('二次运行未命中 IndexedDB 特征缓存');
  }

  if (process.env.RALLYCUT_DEBUG === '1') {
    try {
      const dbg = await evaluate('window.__rallycutDebug ? JSON.stringify(window.__rallycutDebug) : "null"');
      const dbgPath = path.join(WEB, 'e2e-debug.json');
      fs.writeFileSync(dbgPath, dbg);
      console.log('  调试姿态已保存：', dbgPath, `(${(dbg.length / 1048576).toFixed(1)} MB)`);
    } catch (e) {
      console.log('  ⚠ 调试姿态导出失败：' + e.message);
    }
  }

  if (pageErrors.length) {
    console.log('--- 页面异常 ---');
    for (const e of pageErrors.slice(0, 5)) console.log(e.split('\n').slice(0, 4).join('\n'));
  }
  if (process.env.RALLYCUT_SHOT) {
    try {
      const shot = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
      const shotPath = path.resolve(process.env.RALLYCUT_SHOT);
      fs.writeFileSync(shotPath, Buffer.from(shot.data, 'base64'));
      console.log('  截图已保存：', shotPath);
    } catch (e) {
      console.log('  ⚠ 截图失败：' + e.message);
    }
  }
  if (process.env.RALLYCUT_DUMP_LOG === '1') {
    console.log('--- 页面日志 ---');
    console.log(logText);
    console.log('--- 控制台 ---');
    console.log(consoleLines.slice(-40).join('\n'));
  }

  console.log(failures.length ? `\n✗ e2e 失败（${failures.length} 项）` : '\n✔ e2e 通过');
  for (const f of failures) console.log('  - ' + f);

  if (KEEP) console.log('临时目录：', tmpDir);
  browser.close();
  if (failures.length) process.exitCode = 1;
  cleanup();
  process.exit(process.exitCode || 0);
}

main().catch((e) => {
  console.error('e2e 异常：', e && e.stack ? e.stack : e);
  process.exit(1);
});
