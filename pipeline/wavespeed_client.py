"""WaveSpeed API 直连客户端（模型C：openai/gpt-image-2/edit）。

文档：https://wavespeed.ai/docs/
认证：Authorization: Bearer <key>
流程：上传本地图 -> 拿到 download_url -> 提交编辑任务 -> 轮询任务结果 -> 下载输出图。
"""
import time
from pathlib import Path

import requests

BASE_DIR = Path(__file__).resolve().parent
ENV_FILE = BASE_DIR.parent / "eval" / ".env"

BASE_URL = "https://api.wavespeed.ai/api/v3"
UPLOAD_URL = f"{BASE_URL}/media/upload/binary"
EDIT_URL = f"{BASE_URL}/openai/gpt-image-2/edit"


def load_wavespeed_key():
    for line in ENV_FILE.read_text().splitlines():
        if line.startswith("WAVESPEED_API_KEY="):
            return line.split("=", 1)[1].strip()
    raise RuntimeError("未在 .env 中找到 WAVESPEED_API_KEY")


def _headers(key):
    return {"Authorization": f"Bearer {key}"}


def upload_image(key: str, image_bytes: bytes, filename: str = "input.png") -> str:
    resp = requests.post(
        UPLOAD_URL,
        headers=_headers(key),
        files={"file": (filename, image_bytes, "image/png")},
        timeout=60,
    )
    resp.raise_for_status()
    data = resp.json()["data"]
    return data["download_url"]


def submit_edit(key: str, prompt: str, image_url: str) -> str:
    resp = requests.post(
        EDIT_URL,
        headers={**_headers(key), "Content-Type": "application/json"},
        json={"prompt": prompt, "images": [image_url]},
        timeout=60,
    )
    resp.raise_for_status()
    data = resp.json()["data"]
    return data["id"]


def poll_result(key: str, task_id: str, timeout_s: int = 120, interval_s: float = 2.0) -> str:
    url = f"{BASE_URL}/predictions/{task_id}/result"
    t0 = time.time()
    while time.time() - t0 < timeout_s:
        resp = requests.get(url, headers=_headers(key), timeout=30)
        resp.raise_for_status()
        data = resp.json()["data"]
        status = data["status"]
        if status == "completed":
            return data["outputs"][0]
        if status == "failed":
            raise RuntimeError(f"wavespeed 任务失败: {data}")
        time.sleep(interval_s)
    raise TimeoutError(f"wavespeed 任务 {task_id} 轮询超时")


def edit_image(key: str, prompt: str, image_bytes: bytes) -> bytes:
    """完整流程：上传 -> 提交编辑 -> 轮询 -> 下载最终图片 bytes。"""
    image_url = upload_image(key, image_bytes)
    task_id = submit_edit(key, prompt, image_url)
    output_url = poll_result(key, task_id)
    resp = requests.get(output_url, timeout=60)
    resp.raise_for_status()
    return resp.content
