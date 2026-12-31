# Third-Party Notices

This repository bundles the following third-party components. Their licenses apply to those files:

| Component | Location | License |
|---|---|---|
| RallyCut (original Python project by nematatu) | detection algorithm ported to `src/kernel/` | MIT |
| ONNX Runtime Web 1.31.1 | `vendor/ort/` | MIT |
| mp4box.js | `vendor/mp4box.all.mjs`, `vendor/rolldown-runtime-*.mjs`, `vendor/styp-*.mjs` | BSD-3-Clause (© 2012 Telecom ParisTech/TSI/MM/GPAC, Cyril Concolato) |
| mp4-muxer | `vendor/mp4-muxer.mjs` | MIT (© 2023 Vanilagy) |
| YOLOv8n-pose ONNX weights (`Xenova/yolov8n-pose`) | `models/pose.onnx` | Ultralytics YOLOv8 — AGPL-3.0 (review terms before redistribution / commercial use) |

Notes:

- `models/pose.onnx` is the ONNX export distributed by [Xenova/yolov8n-pose](https://huggingface.co/Xenova/yolov8n-pose),
  derived from Ultralytics YOLOv8. If you redistribute this repository or build a commercial product on it,
  check Ultralytics' AGPL-3.0 licensing terms (or obtain a commercial license / swap in a compatible model).
- `tests/fixtures/sample60.mp4` is a 60-second badminton clip used for regression testing only;
  `py_sample60.json` and `ref16k.pcm` are features extracted from that clip with Python rallycut 0.9.1.
- Full license texts are available in the upstream packages:
  onnxruntime (MIT), mp4box.js (BSD-3-Clause), mp4-muxer (MIT), rallycut (MIT).
