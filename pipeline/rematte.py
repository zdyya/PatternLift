#!/usr/bin/env python3
"""按 raw 图实际背景色重抠透明底（不重新生成，零 API 成本）。

背景：2026-07-14 11:40 的批量重抠把 spot 专用参数（edge_band=120、
punch_islands）打到了所有图上，灰底白墨图整片被啃成半透明、品红图满是
色边。根因是抠图参数与生成时的背景决策脱节——分类参数没落盘，重跑脚本
无参数可读，静默用了全局默认值。

本脚本不依赖任何旁路参数文件：raw 图的背景色是生成阶段留下的既成事实，
直接从画布边缘颜色识别（品红/灰/白），据此选抠图参数，物理上杜绝"参数
文件丢了就抠错"这条事故路径。边缘颜色与三种预设都对不上的 raw（比如
生成阶段就失败、输出整片布料纹理的图）判为背景异常，跳过并报告，
不产出垃圾透明图。

用法：
  python3 rematte.py [输出目录]           # 默认 pipeline/outputs
  python3 rematte.py --only 20260713-141029  # 只重抠指定 stem
"""
import argparse
import re
from pathlib import Path

import numpy as np
from PIL import Image

from transparency import bg_to_alpha, _reference_bg_color

BASE_DIR = Path(__file__).resolve().parent
OUTPUT_DIR = BASE_DIR / "outputs"

# 与 extract.py 的 STYLE_EDGE_BAND / STYLE_PUNCH_ISLANDS 保持一致：
# 品红键色允许宽过渡带+吃掉同色孤岛；白/灰背景必须窄过渡带、保留孤岛
BG_PRESETS = {
    "品红": {"color": (255, 0, 255), "edge_band": 120.0, "punch_islands": True},
    "灰":   {"color": (200, 200, 200), "edge_band": 20.0, "punch_islands": False},
    "白":   {"color": (255, 255, 255), "edge_band": 20.0, "punch_islands": False},
}
# 边缘中位色到最近预设色的距离超过此值即判背景异常（正常纯色背景实测个位数偏差，
# 阈值放宽到 60 容忍轻微染色；整片布料/衣物照片会远超此值）
MAX_BG_COLOR_DIST = 60.0

RAW_PATTERN = re.compile(r"^(?P<stem>.+)__(?P<key>nano2|pro|wsp)_raw\.png$")


def detect_bg(img: Image.Image):
    ref = _reference_bg_color(np.asarray(img.convert("RGB"), dtype=np.float32))
    name, preset = min(
        BG_PRESETS.items(),
        key=lambda kv: np.linalg.norm(ref - np.array(kv[1]["color"], dtype=np.float32)),
    )
    dist = float(np.linalg.norm(ref - np.array(preset["color"], dtype=np.float32)))
    return name, preset, ref, dist


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("output_dir", nargs="?", default=str(OUTPUT_DIR))
    ap.add_argument("--only", default=None, help="只处理文件名以此开头的 raw")
    args = ap.parse_args()
    output_dir = Path(args.output_dir)

    raws = sorted(p for p in output_dir.iterdir() if RAW_PATTERN.match(p.name))
    if args.only:
        raws = [p for p in raws if p.name.startswith(args.only)]
    print(f"待重抠 raw：{len(raws)} 张")

    skipped = []
    for raw_path in raws:
        img = Image.open(raw_path).convert("RGB")
        bg_name, preset, ref, dist = detect_bg(img)
        if dist > MAX_BG_COLOR_DIST:
            skipped.append((raw_path.name, ref))
            print(f"  跳过 {raw_path.name}：边缘色 {tuple(int(v) for v in ref)} "
                  f"与任何预设背景都不符（最近为{bg_name}，距离{dist:.0f}），疑似生成失败")
            continue
        transparent = bg_to_alpha(img, edge_band=preset["edge_band"],
                                  punch_islands=preset["punch_islands"])
        out_path = raw_path.with_name(raw_path.name.replace("_raw.png", "_transparent.png"))
        transparent.save(out_path)
        print(f"  {raw_path.name} -> {out_path.name}  [背景={bg_name} "
              f"edge_band={preset['edge_band']:.0f} punch_islands={preset['punch_islands']}]")

    print(f"\n完成：{len(raws) - len(skipped)} 张重抠，{len(skipped)} 张跳过")
    if skipped:
        print("跳过清单（需回到生成阶段重跑）：")
        for name, ref in skipped:
            print(f"  - {name}")


if __name__ == "__main__":
    main()
