# browser_rallycut

浏览器版 **RallyCut · 剪球**：在浏览器本地完成羽毛球视频的 **回合检测 + 回合切片导出**。
视频和音频全程不离开本机，推理用 ONNX Runtime Web（WebGPU 优先，WASM SIMD 多线程回退），
检测算法为纯 JS 内核，导出用 WebCodecs + `mp4-muxer` 在浏览器内完成。

![界面截图](docs/screenshot.png)

## 快速开始

无需 `npm install`（运行时依赖已随仓库放在 `vendor/`，模型在 `models/`）：

```bash
node server.mjs          # 需要 Node.js 18+，打开 http://127.0.0.1:8765/
```

> 必须通过 `server.mjs`（或任意带 `COOP: same-origin` / `COEP: require-corp` 响应头的静态服务器）访问：
> `SharedArrayBuffer` 需要跨源隔离，否则 ORT WASM 退化为单线程；直接双击 `index.html`（`file://`）无法加载模块/Worker。

浏览器要求：桌面版 Chrome / Edge（支持 WebCodecs `VideoDecoder`/`VideoEncoder`/`AudioEncoder`，WebGPU 可选）。
视频以 MP4/MOV（H.264 最佳，HEVC/AV1 取决于浏览器解码支持）为主，分析走 `mp4box.js` 解封装 + WebCodecs 解码。

## 功能

- 拖入或选择视频 → 5 fps 抽帧 → YOLOv8n-pose 推理 → 音频 onset → 相机分镜 / 场地 / 边界模型 → 回合区间
- 参数：回合前/后留白（默认 1.0s / 0.7s）、推理后端（自动 / WASM / 仅 WebGPU）
- 输出：合并回合 MP4（`<stem>.rallies.mp4`）、单回合切片（`rally_001.mp4` …）、两者都要，或仅分析下载 JSON
- 导出：浏览器内 WebCodecs 重新编码 H.264 + AAC（回退 Opus，再回退无音频）+ `mp4-muxer` 封装 MP4，
  并生成 `{duration, kept_seconds, intervals}` 的 `<stem>.rallies.json`
- 结果页：回合列表、时间轴画布、逐回合预览播放（源视频 seek 播放）、JSON 下载/复制、导出文件列表
- IndexedDB 缓存姿态/音频特征：同一视频调留白重跑跳过解码与推理（秒级出结果）；「清除缓存」可清空
- 取消任务：终止并重建 Worker（解码/推理无法中途打断）

## 目录结构

```
  index.html / styles.css        UI
  server.mjs                     本地静态服务器（COOP/COEP、Range）
  src/
    app.js                       主线程 UI 与任务调度
    worker.js                    Worker：解封装 → WebCodecs 抽帧 → ORT 推理 → 内核检测 → 缓存
    kernel/                      纯 JS 检测内核
      num.js audio.js pose.js boundary.js scenes.js detect.js
    media/audio.js sinc.js       音频解码 48k → 65 抽头 Kaiser sinc 重采样 → 16k Int16 PCM
    media/exporter.js            WebCodecs 编码 + mp4-muxer 导出（合并/切片）
  vendor/                        ort.all.min.mjs + wasm、mp4box、mp4-muxer
  models/pose.onnx               YOLOv8n-pose
  tests/
    golden.test.mjs              内核回归（Node，PCM + JSON 夹具）
    e2e.mjs                      真实 Chrome headless 端到端（分析→导出→ffprobe 校验）
    fixtures/                    sample60.mp4 + Python 原版导出的黄金夹具
  tools/web_make_golden.py       用 Python 原版 rallycut 重新生成夹具（可选）
```

## 测试

```bash
node tests/golden.test.mjs                                   # 内核 vs Python 夹具（逐阶段，约 1s）
node tests/e2e.mjs --analyze-only                            # 浏览器分析与黄金对比（约 25s）
node tests/e2e.mjs --mode both                               # 完整分析 + 合并/切片导出 + ffprobe（约 40s）
RALLYCUT_DEBUG=1 RALLYCUT_TWICE=1 node tests/e2e.mjs --analyze-only   # 导出调试姿态 + 二次运行验证缓存
RALLYCUT_CANCEL=1 RALLYCUT_SHOT=shot.png node tests/e2e.mjs --mode both  # 取消重建 + 截图
```

`npm test` 等价于 `golden.test.mjs` + `e2e.mjs --analyze-only`。e2e 需要本机 Chrome/Edge（可用 `CHROME` 环境变量指定）
和 `ffprobe`（PATH 中，或 `FFPROBE` 环境变量指定）。可用 `--sample=...`、`--golden=...` 换测试视频与黄金夹具。

重新生成夹具（需要 Python 3.11+、`pip install rallycut==0.9.1`、ffmpeg）：

```bash
python tools/web_make_golden.py <video> <out.json> --pcm <out.pcm>
```

## 实测结果（sample60.mp4：960×544@30，60s，单声道 AAC；headless Chrome）

| 项目 | 结果 |
|---|---|
| 推理后端 | WebGPU（不可用时自动回退 WASM SIMD 多线程；两者在本样本上输出一致） |
| 抽帧 | 300 帧（含 `elst` 编辑列表时间轴偏移修正） |
| 音频 hits | 与 Python 原版 `max\|Δ\| = 0.0037`（sinc 重采样后；浏览器 AAC 解码与 ffmpeg 的微小取整差） |
| 回合 | 5/5 个，边界最大偏差 0.80s（区间见下） |
| 分析耗时 | 约 18s（300 帧 @ ~17 帧/秒，含模型初始化） |
| 导出 | 合并 27.03s + 5 个切片 + JSON；H.264 High 960×544 + AAC 48k 单声道；ffprobe 校验通过 |
| 缓存重跑 | ~2s（跳过解码/推理） |

Web 回合区间：`[2.25,6.9] [19.05,21.62] [27.25,42.4] [44.5,47.2] [58.05,60]`
Python 原版：`[2.25,7.02] [18.25,21.62] [27.05,42.4] [44.5,47.2] [58.05,60]`

差异来源与移动端移植同源：浏览器视频解码 + 画布缩放与 ffmpeg `fast_bilinear` + swscale 的像素差
（首帧均值差约 2–3/255）以及 AAC 解码取整，导致极少数帧人员数在 0.28 置信度阈值附近 ±1 翻转，
进而让个别回合起止偏移 0.1–0.8s；回合数一致，其余回合边界逐帧一致。

## 已知限制

- 仅支持 MP4/MOV 等 ISO-BMFF 容器（WebM/MKV 未接解封装）；H.264 最稳
- 视频旋转矩阵（手机竖拍）暂未处理；导出不保留源旋转元数据
- 多文件自动下载可能触发浏览器“允许下载多个文件”提示；页面「导出文件」列表可逐个手动下载
- 导出在内存中封装（`fastStart: in-memory`），超长视频合并输出占用内存较大；超长视频建议用「单回合切片」
- 取消会重建 Worker 并重新加载模型（约 2–3 秒）

## 关于使用独立显卡（Windows 双显卡笔记本）

Windows 上的 Chrome 目前**不支持同时使用多块 GPU**：所有 WebGPU 调用都固定在 Chrome GPU 进程选中的那块适配器上，
`requestAdapter({ powerPreference: 'high-performance' })` 在 Windows 上会被忽略（控制台会提示
`The powerPreference option is currently ignored ... crbug.com/369219127`）。默认通常是省电的集显。
代码里已经显式请求高性能适配器并交给 ORT（macOS 等平台可生效），页脚/日志也会显示实际适配器；Windows 上要让推理走独显需在浏览器/系统层指定：

1. Chrome 地址栏打开 `chrome://flags/#force-high-performance-gpu`，设为 Enabled 后重启 Chrome（最直接）；
2. 或 Windows「设置 → 系统 → 屏幕 → 显示卡」把 `chrome.exe`（或 Edge 的 `msedge.exe`）的 GPU 偏好设为「高性能」；
3. 或 NVIDIA 控制面板 →「管理 3D 设置 → 程序设置」给 `chrome.exe` 指定「高性能 NVIDIA 处理器」。

重启后看页面底部日志：`推理后端：WebGPU〔nvidia / …〕`，以及悬停在右上角后端标签上的提示，确认已切到独显
（也可在 `chrome://gpu` 查看 WebGPU/WebGL 的渲染器）。若仍为 Intel/AMD 集显，检查笔记本是否开启了集显模式、未接电源或 BIOS 处于混合输出模式。

## 致谢与许可

本项目是 [nematatu/rallycut](https://github.com/nematatu/rallycut)（MIT）的浏览器移植，检测内核与参数沿用其 0.9.1 版本。
第三方组件与模型许可见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
本仓库代码以 [MIT License](LICENSE) 发布。
