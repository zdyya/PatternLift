#!/usr/bin/env python3
"""透明PNG合成棋盘格预览：Feishu单元格图片不支持真透明，且质检模型需要能看清
哪里是"已抠干净"哪里是"设计本身"，所以统一在这里把透明底压平成棋盘格再分发
给两个下游——人工质检表格上传、qc.py 的自动质检模型调用。

用法：
  python3 checkerboard_preview.py input_transparent.png output_preview.png [--dark]
也可作为模块导入：
  from checkerboard_preview import make_preview, make_preview_bytes
"""
import argparse
import io
from pathlib import Path

import numpy as np
from PIL import Image

LIGHT_C1, LIGHT_C2 = (255, 255, 255), (205, 205, 205)
# 浅色/白色油墨设计（light_ink=True 的灰底图）跟默认浅灰/白棋盘格色调太接近，
# 分不清哪里是透明区、哪里是设计本身，改用深灰双色棋盘格制造足够对比。
DARK_C1, DARK_C2 = (120, 120, 120), (70, 70, 70)


def checkerboard(size, cell=20, c1=LIGHT_C1, c2=LIGHT_C2):
    w, h = size
    yy, xx = np.indices((h, w))
    mask = ((xx // cell) + (yy // cell)) % 2 == 0
    arr = np.empty((h, w, 3), dtype=np.uint8)
    arr[mask] = c1
    arr[~mask] = c2
    return Image.fromarray(arr).convert("RGBA")


def make_preview_bytes(transparent_img: Image.Image, cell: int = 20, dark: bool = False) -> bytes:
    """合成棋盘格预览，直接返回PNG bytes（供qc.py传给视觉模型，不落盘）。"""
    fg = transparent_img.convert("RGBA")
    c1, c2 = (DARK_C1, DARK_C2) if dark else (LIGHT_C1, LIGHT_C2)
    bg = checkerboard(fg.size, cell=cell, c1=c1, c2=c2)
    out = Image.alpha_composite(bg, fg).convert("RGB")
    buf = io.BytesIO()
    out.save(buf, format="PNG")
    return buf.getvalue()


def make_preview(src_path, dst_path, cell=20, dark=False):
    fg = Image.open(src_path).convert("RGBA")
    dst_path = Path(dst_path)
    dst_path.write_bytes(make_preview_bytes(fg, cell=cell, dark=dark))


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("src")
    ap.add_argument("dst")
    ap.add_argument("--dark", action="store_true")
    args = ap.parse_args()
    make_preview(args.src, args.dst, dark=args.dark)
    print(f"saved: {args.dst}")
