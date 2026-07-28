#!/usr/bin/env python3
"""生成后自动质检网关：把透明PNG合成的棋盘格预览喂给视觉模型，结构化返回四类
缺陷判定（本轮实测踩过的每一种缺陷各对应一类，不再是靠人眼截图逐张发现）：
背景残留污渍/噪点、衣料残留、禁止的渐变立体风格化、裁剪不完整。

只负责"看图打分"，不负责重试——是否重新生成、重试几次由 extract.py 的
调用方决定，质检网关本身调用失败（网络/解析异常）应直接抛出异常而不是
静默判成"有缺陷"或"无缺陷"，避免误导重试逻辑。
"""
import base64
import io
import json
import re
import urllib.request
import urllib.error

from PIL import Image

import cost_ledger
import pricing

QC_MODEL = "gemini-3.6-flash"  # 同 extract.BBOX_MODEL：2.5-flash 已下线，钉 GA 3.6-flash
GEMINI_REST_BASE = "https://generativelanguage.googleapis.com/v1beta/models"

QC_PROMPT = """第一张图是原始服装照片裁剪出的印花区域（参考"本来长什么样"，可能带衣物褶皱/
光影，这是拍摄条件造成的，不代表设计本身有问题）。第二张图是提取结果的预览图：
灰白或深灰相间的棋盘格代表已经抠成透明的区域，其余部分是提取出的印花设计本身。

请逐项判断第二张图是否存在以下问题，每一项各自独立判断，不要用后面几项的"不要
误判"提醒去放松前面几项的标准：

1. 背景残留污渍：只看第二张图本身，不需要对照第一张图——棋盘格区域应该是干净的
   两色格子，只要出现任何色斑、雾状污渍、扫描噪点、模糊条纹等非纯棋盘格像素，
   不管多淡多小，都算存在，如实描述位置
2. 衣料残留：只看第二张图本身——设计边界之外是否还能看到残留的衣物面料、褶皱
   阴影、非印花本身的色块（正常设计四周应该直接是棋盘格，没有过渡的布料纹理）
3. 禁止的风格化：需要对照第一张原图判断——第二张图是否给设计凭空增加了原图没有
   的浮雕、金属拉丝、立体投影、玻璃高光等效果。如果原图本身就是绘画/做旧插画
   风格（水彩、版画、老照片质感等），这种整体渲染感是设计本身自带的，不算违规；
   只有当同一处内容在第二张图里比第一张原图明显多出了额外的立体化/金属化处理
   时才算违规
4. 裁剪不完整：需要对照第一张原图判断——设计主体是否被画面边缘生硬切掉一部分，
   即原图中存在但第二张图被裁掉的内容

只返回一个JSON对象，不要有任何其他文字或markdown代码块标记，格式：
{"背景残留污渍": {"存在": false, "描述": ""}, "衣料残留": {"存在": false, "描述": ""}, "禁止的风格化": {"存在": false, "描述": ""}, "裁剪不完整": {"存在": false, "描述": ""}}
"""


QC_SAMPLES = 4  # 单次调用对同一张图的判断存在明显抽样波动（实测同一张缺陷图多次
# 单样本调用里命中率约50%~75%，3次投票仍有约1/3概率漏判），用"任一次命中即算
# 存在"的多次投票兜底，比加长prompt更可靠；4次在实测里没再漏判过。


def _vlm_qc_once(api_key: str, original_bytes: bytes, preview_bytes: bytes) -> dict:
    url = f"{GEMINI_REST_BASE}/{QC_MODEL}:generateContent?key={api_key}"
    body = {
        "contents": [{
            "parts": [
                {"inline_data": {"mime_type": "image/png", "data": base64.b64encode(original_bytes).decode()}},
                {"inline_data": {"mime_type": "image/png", "data": base64.b64encode(preview_bytes).decode()}},
                {"text": QC_PROMPT},
            ]
        }],
        # 故意不设 temperature（官方默认1.0）：2026-07-15 实测过 temperature=0 在已知有
        # "背景残留污渍"缺陷（淡雾状色斑）的图上，8次全部判"不存在"（0/8），而默认温度
        # 多次采样反而能有 2/8 概率抓到——温度=0会让模型每次都走同一条最大概率路径，
        # 对这种"证据薄弱但真实存在"的边缘缺陷会被稳定判错，不是稳定判对。压低温度换来
        # 的"一致性"其实是稳定漏检，QC是宁可错杀不可放过的质检闸门，不能用这个换成本。
        # 详见 QC_SAMPLES 注释和 pod_project_status 记忆里的A/B测试记录。
    }
    req = urllib.request.Request(
        url, data=json.dumps(body).encode(), headers={"Content-Type": "application/json"}, method="POST"
    )
    try:
        with urllib.request.urlopen(req, timeout=60) as resp:
            data = json.loads(resp.read())
    except urllib.error.HTTPError as e:
        # 同 extract_one：读出真实错误体再抛，别只剩状态码（质检失败按通过处理不阻断出图，
        # 但日志里要能看到到底是 key/额度/模型问题）。
        detail = e.read().decode("utf-8", "replace")[:500]
        raise RuntimeError(f"质检接口报错 HTTP {e.code}：{detail}") from None
    # 拿到响应就已经真实计费，不管后面JSON能不能解析成功，所以记账放在解析之前。
    with Image.open(io.BytesIO(original_bytes)) as _im1, Image.open(io.BytesIO(preview_bytes)) as _im2:
        _sizes = [_im1.size, _im2.size]
    cost_ledger.log("qc_sample", pricing.estimate_flash_call_cost_usd(_sizes, QC_PROMPT))
    text = data["candidates"][0]["content"]["parts"][0]["text"]
    m = re.search(r"\{.*\}", text, re.S)
    if not m:
        raise RuntimeError(f"质检模型未返回可解析的JSON：{text!r}")
    return json.loads(m.group(0))


def vlm_qc(api_key: str, original_bytes: bytes, preview_bytes: bytes, samples: int = QC_SAMPLES) -> dict:
    """调用视觉模型对照原图对提取结果做结构化质检，多次采样取"任一次命中即存在"，
    返回四类判定字典（合并后的描述用"|"拼接各次命中的原始描述）。"""
    runs = [_vlm_qc_once(api_key, original_bytes, preview_bytes) for _ in range(samples)]
    merged = {}
    for key in runs[0].keys():
        hits = [r[key]["描述"] for r in runs if r.get(key, {}).get("存在") and r[key].get("描述")]
        merged[key] = {"存在": any(r.get(key, {}).get("存在") for r in runs), "描述": " | ".join(dict.fromkeys(hits))}
    return merged


def has_defect(qc_result: dict) -> bool:
    return any(v.get("存在") for v in qc_result.values())


def defect_summary(qc_result: dict) -> str:
    parts = [f"{k}：{v['描述']}" for k, v in qc_result.items() if v.get("存在") and v.get("描述")]
    return "；".join(parts) if parts else "；".join(k for k, v in qc_result.items() if v.get("存在"))
