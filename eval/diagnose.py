#!/usr/bin/env python3
"""一次性诊断脚本：
1. qwen-image-2.0-pro 用 v5 prompt（新增"严禁输出整件衣服"约束）重跑 pod_1.png，
   验证是否解决"输出平铺T恤而非独立图案"的问题。
2. google/nano-banana-pro/edit-ultra 用原 v4 prompt 对 pod_1.png 重跑一次，
   验证上次"输出无关森林插画"是偶发还是稳定复现。
"""
import json
import re
import time
from pathlib import Path

import eval as ev  # 复用 eval.py 里的 upload_image/submit_task/poll_result/query_price

BASE_DIR = Path(__file__).resolve().parent
PROMPT_FILE = BASE_DIR.parent / "docs" / "prompt-印花提取.md"
IMAGE_PATH = Path("/Users/jimmy/Documents/pod/pod_1.png")
OUTPUT_DIR = BASE_DIR / "outputs"


def load_prompt_by_version(version_label: str) -> str:
    text = PROMPT_FILE.read_text(encoding="utf-8")
    # 匹配 "## 评测版｜当前版本（v5...）" 或 "### v4" 后面的 ```text 代码块
    pattern = rf"###? .*[（(]{version_label}[，,)）].*?```text\n(.*?)\n```"
    m = re.search(pattern, text, re.S)
    if not m:
        # 兜底：按标题包含版本号匹配（适配 "### v4" 这种历史版本标题）
        pattern2 = rf"#{{2,3}} .*{version_label}.*?\n\n```text\n(.*?)\n```"
        m = re.search(pattern2, text, re.S)
    if not m:
        raise RuntimeError(f"未能解析出 {version_label} 的 prompt 文本")
    return m.group(1).strip()


def run_single(model_id: str, vendor: str, name: str, prompt: str, tag: str):
    api_key = ev.load_api_key()
    import requests
    session = requests.Session()
    session.headers.update({"Authorization": f"Bearer {api_key}"})

    print(f"上传 {IMAGE_PATH.name} ...")
    image_url = ev.upload_image(session, IMAGE_PATH)

    print(f">>> [{tag}] {IMAGE_PATH.name} x {model_id}")
    t0 = time.time()
    submitted = ev.submit_task(session, model_id, prompt, image_url)
    get_url = submitted["urls"]["get"]
    result = ev.poll_result(session, get_url)
    wall_time = round(time.time() - t0, 1)

    record = {
        "tag": tag,
        "image": IMAGE_PATH.name,
        "vendor": vendor,
        "model": name,
        "model_id": model_id,
        "status": result["status"],
        "response_time_ms": result.get("timings", {}).get("inference"),
        "wall_time_s": wall_time,
    }

    if result["status"] == "completed":
        output_url = result["outputs"][0]
        record["output_url"] = output_url
        out_path = OUTPUT_DIR / f"{IMAGE_PATH.stem}__{vendor}_{name}__{tag}.png"
        img_resp = session.get(output_url, timeout=60)
        out_path.write_bytes(img_resp.content)
        record["local_output"] = str(out_path)
        prediction_uuid = result.get("id")
        try:
            record["price_usd"] = ev.query_price(session, prediction_uuid)
        except Exception as e:
            record["price_usd"] = None
            record["price_query_error"] = str(e)
    else:
        record["error"] = result.get("error")

    print(json.dumps(record, ensure_ascii=False, indent=2))
    return record


if __name__ == "__main__":
    results = []

    # 测试 1：qwen 用 v5（新增负面约束）
    v5_prompt = load_prompt_by_version("v5")
    results.append(run_single(
        "wavespeed-ai/qwen-image-2.0-pro/edit", "alibaba", "qwen-image-2.0-pro",
        v5_prompt, "v5_retest"
    ))

    # 测试 2：nano-banana-pro-ultra 用原 v4，重跑验证是否偶发
    v4_prompt = load_prompt_by_version("v4")
    results.append(run_single(
        "google/nano-banana-pro/edit-ultra", "google", "nano-banana-pro-ultra",
        v4_prompt, "v4_rerun"
    ))

    total_cost = sum(r["price_usd"] for r in results if r.get("price_usd"))
    print(f"\n{'=' * 50}")
    print(f"诊断测试完成，共花费 ${total_cost:.4f}")
    print(f"{'=' * 50}")

    out_file = BASE_DIR / "diagnose_results.json"
    out_file.write_text(json.dumps(results, ensure_ascii=False, indent=2))
    print(f"结果写入 {out_file}")
