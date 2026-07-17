#!/usr/bin/env python3
"""单张图提取全流程（定位裁剪→分类→生成→质检，含各步骤重试）的真实成本记账。

用 contextvar 而不是显式参数穿透每个函数——detect_bbox/classify_print/extract_one/
qc._vlm_qc_once 调用点分散在 extract.py 好几个函数里，逐个加 cost 参数改动面太大。
每次 run_extract_one()/CLI main() 单图处理开始时 start() 开一个新账本，处理结束
或抛异常都在 finally 里 persist()——这样即使中途失败，已经真实发生的调用也不会丢。
"""
import json
import threading
from contextvars import ContextVar
from pathlib import Path

_ledger: ContextVar = ContextVar("cost_ledger", default=None)
_file_lock = threading.Lock()


def start():
    _ledger.set([])


def log(call_type: str, cost_usd: float, detail: str = ""):
    entries = _ledger.get()
    if entries is None:
        return  # 没有 start() 过（比如独立脚本调试），不记账也不报错
    entries.append({"call_type": call_type, "cost_usd": round(cost_usd, 6), "detail": detail})


def total_usd() -> float:
    entries = _ledger.get()
    return round(sum(e["cost_usd"] for e in entries), 6) if entries else 0.0


def entries() -> list:
    entries = _ledger.get()
    return list(entries) if entries else []


def persist(output_dir: Path, stem: str):
    """写入 {stem}__cost.json，供 server/app.py 在成功或失败后读取真实花费。"""
    path = Path(output_dir) / f"{stem}__cost.json"
    payload = {"total_usd": total_usd(), "calls": entries()}
    with _file_lock:
        path.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")


def read_persisted(output_dir: Path, stem: str) -> float:
    """调用方（server/app.py）读取某个task的真实花费，文件不存在（如FAKE模式未生成）返回0。"""
    path = Path(output_dir) / f"{stem}__cost.json"
    if not path.exists():
        return 0.0
    try:
        return json.loads(path.read_text("utf-8")).get("total_usd", 0.0)
    except Exception:
        return 0.0
