# -*- coding: utf-8 -*-
"""生成回归夹具：用 Python 原版 rallycut 0.9.1 对一段视频导出
poses / thumbnails / hits / 中间特征 / spans，供 JS 内核逐项比对。

依赖：pip install rallycut==0.9.1（以及 ffmpeg / ffprobe 在 PATH 中，或通过 FFMPEG_DIR 指定其 bin 目录）。
model 默认使用 rallycut 的权重缓存，也可用 --model 指定 pose.onnx 路径。

用法: python tools/web_make_golden.py <video> <out_json> [--pcm out.pcm] [--before 1.0] [--after 0.7] [--model pose.onnx]
"""
import argparse
import json
import os
import shutil
import subprocess
import time
from pathlib import Path

import numpy as np

from rallycut import boundary as B
from rallycut import detect as D
from rallycut.audio import attacks
from rallycut.pose import extract
from rallycut.scenes import camera_clusters


def ffmpeg_bin(name):
    if os.environ.get("FFMPEG_DIR"):
        p = Path(os.environ["FFMPEG_DIR"]) / (name + (".exe" if os.name == "nt" else ""))
        if p.exists():
            return str(p)
    p = shutil.which(name)
    if not p:
        raise SystemExit(f"找不到 {name}：请将其加入 PATH，或设置 FFMPEG_DIR 指向 ffmpeg 的 bin 目录")
    return p


def rlist(a, nd=6):
    return [round(float(x), nd) for x in a]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("video")
    ap.add_argument("out")
    ap.add_argument("--pcm")
    ap.add_argument("--before", type=float, default=1.0)
    ap.add_argument("--after", type=float, default=0.7)
    ap.add_argument("--model", default=None, help="pose.onnx 路径；缺省使用 rallycut 缓存/自动下载")
    args = ap.parse_args()

    t0 = time.time()
    thumbnails = []
    model = Path(args.model) if args.model else None
    poses = extract(args.video, model=model, progress=None, thumbnails=thumbnails)
    t1 = time.time()
    hits = attacks(args.video, len(poses))
    t2 = time.time()
    dur = float(subprocess.check_output([
        ffmpeg_bin("ffprobe"), "-v", "error", "-show_entries", "format=duration",
        "-of", "default=nw=1:nk=1", args.video], text=True).strip())
    clusters = camera_clusters(thumbnails)
    spans = D.detect(poses, hits, dur, args.before, args.after, thumbnails=thumbnails, clusters=clusters)
    t3 = time.time()
    print(f"frames={len(poses)} hits={len(hits)} clusters={len(clusters)} spans={spans} "
          f"(pose {t1-t0:.1f}s audio {t2-t1:.1f}s detect {t3-t2:.1f}s)")

    # 中间量（用于定位差异）
    fixed = not clusters
    court = B.parse_court(poses, is_fixed_cam=fixed)
    raw, wrists, edge, n_core, far_boost = D._court_signals(court)
    diag = {"raw": rlist(raw, 5), "wrists": rlist(wrists, 5), "n_core": [int(x) for x in n_core]}
    if fixed:
        qm = B.quiet_windows(hits)
        ps, pe, af, aw, ma, pb, ast = B.analyze_boundaries(
            poses, hits, return_still=True, court=court, quiet_mask=qm)
        diag.update({
            "p_start": rlist(ps, 5), "p_end": rlist(pe, 5), "all_frozen": rlist(af, 3),
            "all_walk": rlist(aw, 3), "max_arms": rlist(ma, 5), "pickup_bow": rlist(pb, 3),
            "all_still": rlist(ast, 3), "med_h": float(court.median_height),
        })

    data = {
        "video": os.path.basename(args.video),
        "duration": dur,
        "fps": 5,
        "before": args.before,
        "after": args.after,
        "spans": [[float(a), float(b)] for a, b in spans],
        "kept_seconds": round(float(sum(b - a for a, b in spans)), 3),
        "hits": rlist(hits, 6),
        "clusters": [[[int(a), int(b)] for a, b in shot] for shot in clusters],
        "thumbnails": [np.asarray(th, dtype=int).reshape(20, 20, 3).tolist() for th in thumbnails[:5]],
        "thumbnail_count": len(thumbnails),
        "frames": [np.round(np.asarray(p, dtype=np.float32), 4).reshape(-1, 56).tolist() for p in poses],
        "diag": diag,
    }
    with open(args.out, "w", encoding="utf-8") as f:
        json.dump(data, f, separators=(",", ":"))

    if args.pcm:
        with open(args.pcm, "wb") as f:
            subprocess.run([
                ffmpeg_bin("ffmpeg"), "-nostdin", "-v", "error", "-i", args.video,
                "-map", "0:a:0", "-af", "aresample=16000:async=1:first_pts=0",
                "-ac", "1", "-f", "s16le", "-"], stdout=f, check=True)
    print("wrote", args.out, os.path.getsize(args.out), "bytes")


if __name__ == "__main__":
    main()
