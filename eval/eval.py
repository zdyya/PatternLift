#!/usr/bin/env python3
"""POD 印花提取模型评测脚本（wavespeed.ai）

用法：
  python3 eval.py smoke          # 冒烟测试：1 张图 x 6 模型，验证全链路
  python3 eval.py full           # 正式评测：全部图 x 6 模型
  python3 eval.py single pod_2.jpg  # 单图评测：指定 1 张图 x 6 模型
"""
import base64
import json
import re
import sys
import time
from pathlib import Path

import requests

BASE_DIR = Path(__file__).resolve().parent
ENV_FILE = BASE_DIR / ".env"
PROMPT_FILE = BASE_DIR.parent / "docs" / "prompt-印花提取.md"
IMAGES_DIR = Path("/Users/jimmy/Documents/pod")
OUTPUT_DIR = BASE_DIR / "outputs"
RESULTS_FILE = BASE_DIR / "results.json"

API_BASE = "https://api.wavespeed.ai/api/v3"

MODELS = [
    {"vendor": "google", "name": "nano-banana-2", "model_id": "google/nano-banana-2/edit"},
    {"vendor": "google", "name": "nano-banana-pro", "model_id": "google/nano-banana-pro/edit"},
    {"vendor": "google", "name": "nano-banana-pro-ultra", "model_id": "google/nano-banana-pro/edit-ultra"},
    {"vendor": "openai", "name": "gpt-image-2", "model_id": "openai/gpt-image-2/edit"},
    {"vendor": "bytedance", "name": "seedream-v5.0-lite", "model_id": "bytedance/seedream-v5.0-lite/edit"},
    {"vendor": "alibaba", "name": "qwen-image-2.0-pro", "model_id": "wavespeed-ai/qwen-image-2.0-pro/edit"},
]


def load_api_key():
    for line in ENV_FILE.read_text().splitlines():
        if line.startswith("WAVESPEED_API_KEY="):
            return line.split("=", 1)[1].strip()
    raise RuntimeError("未在 .env 中找到 WAVESPEED_API_KEY")


def load_prompt():
    text = PROMPT_FILE.read_text(encoding="utf-8")
    m = re.search(r"当前版本.*?```text\n(.*?)\n```", text, re.S)
    if not m:
        raise RuntimeError("未能从 prompt 文件中解析出当前版本 prompt")
    return m.group(1).strip()


def upload_image(session, path: Path) -> str:
    with open(path, "rb") as f:
        resp = session.post(
            f"{API_BASE}/media/upload/binary",
            files={"file": (path.name, f)},
            timeout=60,
        )
    resp.raise_for_status()
    return resp.json()["data"]["download_url"]


def submit_task(session, model_id: str, prompt: str, image_url: str) -> dict:
    resp = session.post(
        f"{API_BASE}/{model_id}",
        json={"prompt": prompt, "images": [image_url]},
        timeout=60,
    )
    if not resp.ok:
        raise RuntimeError(f"提交任务失败 [{resp.status_code}]: {resp.text[:500]}")
    return resp.json()["data"]


def poll_result(session, get_url: str, timeout=240, interval=3) -> dict:
    start = time.time()
    while time.time() - start < timeout:
        resp = session.get(get_url, timeout=30)
        resp.raise_for_status()
        data = resp.json()["data"]
        if data["status"] in ("completed", "failed"):
            return data
        time.sleep(interval)
    raise TimeoutError("轮询超时（240s）")


def query_price(session, prediction_uuid: str):
    resp = session.post(
        f"{API_BASE}/billings/search",
        json={"prediction_uuids": [prediction_uuid]},
        timeout=30,
    )
    resp.raise_for_status()
    items = resp.json().get("data", {}).get("items", [])
    return sum(item["price"] for item in items) if items else None


def run_eval(image_paths, models, prompt):
    api_key = load_api_key()
    session = requests.Session()
    session.headers.update({"Authorization": f"Bearer {api_key}"})
    OUTPUT_DIR.mkdir(exist_ok=True)

    # 每张图只上传一次，复用 URL 给 6 个模型调用
    image_urls = {}
    for img_path in image_paths:
        print(f"上传 {img_path.name} ...")
        image_urls[img_path.name] = upload_image(session, img_path)

    results = []
    for img_path in image_paths:
        image_url = image_urls[img_path.name]
        for model in models:
            record = {
                "image": img_path.name,
                "vendor": model["vendor"],
                "model": model["name"],
                "model_id": model["model_id"],
            }
            print(f"\n>>> {img_path.name} x {model['model_id']}")
            try:
                t0 = time.time()
                submitted = submit_task(session, model["model_id"], prompt, image_url)
                get_url = submitted["urls"]["get"]
                result = poll_result(session, get_url)
                wall_time = round(time.time() - t0, 1)

                record["status"] = result["status"]
                record["response_time_ms"] = result.get("timings", {}).get("inference")
                record["wall_time_s"] = wall_time

                if result["status"] == "completed":
                    output_url = result["outputs"][0]
                    record["output_url"] = output_url
                    out_name = f"{img_path.stem}__{model['vendor']}_{model['name']}.png"
                    out_path = OUTPUT_DIR / out_name
                    img_resp = session.get(output_url, timeout=60)
                    out_path.write_bytes(img_resp.content)
                    record["local_output"] = str(out_path)

                    prediction_uuid = result.get("id")
                    try:
                        record["price_usd"] = query_price(session, prediction_uuid)
                    except Exception as e:
                        record["price_usd"] = None
                        record["price_query_error"] = str(e)
                else:
                    record["error"] = result.get("error")
                    print(f"    失败: {record['error']}")
            except Exception as e:
                record["status"] = "error"
                record["error"] = str(e)
                print(f"    异常: {e}")

            results.append(record)
            print(f"    -> status={record.get('status')} time={record.get('response_time_ms')}ms "
                  f"price=${record.get('price_usd')}")

    return results


def summarize(results):
    total_cost = sum(r["price_usd"] for r in results if r.get("price_usd"))
    ok = sum(1 for r in results if r.get("status") == "completed")
    print(f"\n{'=' * 50}")
    print(f"完成 {ok}/{len(results)} 条，实际总花费 ${total_cost:.4f}")
    print(f"{'=' * 50}")


if __name__ == "__main__":
    mode = sys.argv[1] if len(sys.argv) > 1 else "smoke"
    prompt = load_prompt()
    all_images = sorted(
        p for p in IMAGES_DIR.iterdir()
        if p.suffix.lower() in (".png", ".jpg", ".jpeg") and p.stem.startswith("pod_")
    )

    if mode == "smoke":
        images = all_images[:1]
    elif mode == "full":
        images = all_images
    elif mode == "single":
        if len(sys.argv) < 3:
            print("用法: python3 eval.py single <文件名，如 pod_2.jpg>")
            sys.exit(1)
        target_name = sys.argv[2]
        images = [p for p in all_images if p.name == target_name]
        if not images:
            print(f"未找到图片: {target_name}")
            sys.exit(1)
    else:
        print("用法: python3 eval.py [smoke|full|single <文件名>]")
        sys.exit(1)

    print(f"模式={mode} 图片数={len(images)} 模型数={len(MODELS)} "
          f"预计调用次数={len(images) * len(MODELS)}")

    results = run_eval(images, MODELS, prompt)
    RESULTS_FILE.write_text(json.dumps(results, ensure_ascii=False, indent=2))
    summarize(results)
    print(f"结果已写入 {RESULTS_FILE}")
