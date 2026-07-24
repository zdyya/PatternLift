#!/usr/bin/env python3
"""印花提取生产脚本（Gemini API 直连，nano-banana-2 / nano-banana-pro）

用法：
  python3 extract.py <输入目录> [--model nano2|pro|both] [--limit N]
"""
import argparse
import base64
import io
import json
import mimetypes
import os
import re
import sys
import time
import urllib.request
from pathlib import Path

from google import genai
from google.genai import types
from PIL import Image

import cost_ledger
import pricing
import qc
from checkerboard_preview import make_preview_bytes
from transparency import (
    HOLLOW_TRUST_DENSITY_MAX,
    background_fraction,
    bg_to_alpha,
    classical_ambiguous_fraction,
    color_presence_fraction,
    ink_fragmentation_density,
    trust_hollow_detection,
)
from wavespeed_client import load_wavespeed_key, edit_image as wavespeed_edit

BASE_DIR = Path(__file__).resolve().parent
# 冻结(PyInstaller)后资源解包到 sys._MEIPASS;开发态用项目根
_RES_DIR = Path(getattr(sys, "_MEIPASS", str(BASE_DIR.parent)))
ENV_FILE = BASE_DIR.parent / "eval" / ".env"            # 仅开发态兜底
PROMPT_FILE = _RES_DIR / "docs" / "prompt-印花提取.md"
USER_CONFIG = Path(os.environ.get("PL_HOME") or (Path.home() / ".patternlift")) / "config.json"
OUTPUT_DIR = BASE_DIR / "outputs"

MODELS = {
    "nano2": "gemini-3.1-flash-image",
    "pro": "gemini-3-pro-image",
    "wsp": "openai/gpt-image-2(wavespeed)",
}
MODEL_ID_TO_KEY = {v: k for k, v in MODELS.items()}

BBOX_MODEL = "gemini-2.5-flash"
BBOX_PROMPT = """这是一张服装照片（可能是平铺图或模特试穿图）。请完成两件事：

1. box_2d：找出照片中衣服正面的印花/图案所在的矩形区域——
   - 只框住图案本身，尽量不包含衣领、袖子、下摆、肩缝等衣物边缘
   - 如果不确定，宁可框得比图案实际范围稍大一点（留边距），也不要切掉图案内容

2. elements：把印花内部拆成独立元素列表，每个元素给出：
   - box_2d：该元素自己的矩形区域（同样是相对整张照片的坐标）
   - type：这个元素是 "text"（文字）还是 "graphic"（图形/插画/图案，不含文字）
   - language：仅当 type=text 时判断文字语言，取值 "english"/"chinese"/"other"；
     type=graphic 时固定填 "none"

所有坐标按 0-1000 归一化（相对图片高宽的千分比），格式 [ymin, xmin, ymax, xmax]。
"""

IDENTIFY_SCHEMA = {
    "type": "object",
    "properties": {
        "box_2d": {"type": "array", "items": {"type": "integer"}, "minItems": 4, "maxItems": 4},
        "elements": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "box_2d": {"type": "array", "items": {"type": "integer"}, "minItems": 4, "maxItems": 4},
                    "type": {"type": "string", "enum": ["text", "graphic"]},
                    "language": {"type": "string", "enum": ["english", "chinese", "other", "none"]},
                },
                "required": ["box_2d", "type", "language"],
            },
        },
    },
    "required": ["box_2d", "elements"],
}

STYLE_PROMPT = """这是从服装照片裁剪出来的一小块印花设计区域。请判断：

1. style（印刷风格）：
   - spot：专色/矢量类设计——色块边缘清晰、颜色是均匀实色（1种或多种颜色都算），
     没有连续的灰度渐变、网点或排线纹理
   - continuous：连续调/写实类设计——包含网点、排线、渐变阴影、摄影质感，或
     雕版风格的连续灰度渲染（哪怕整体是黑白/棕黄色调，哪怕只是设计里的一部分
     插画元素是这种风格，只要不是纯色块矢量就算 continuous）

2. light_ink（印花本身的主体颜色是否为白色/极浅色）：true 或 false。
   判断依据是印花图案本身的油墨颜色（通常搭配深色衣物），不是衣物颜色本身。

3. pattern_description：用一句话（20字以内）描述这个图案的内容，供人工核对存档用。
"""

STYLE_SCHEMA = {
    "type": "object",
    "properties": {
        "style": {"type": "string", "enum": ["spot", "continuous"]},
        "light_ink": {"type": "boolean"},
        "pattern_description": {"type": "string"},
    },
    "required": ["style", "light_ink", "pattern_description"],
}

MAGENTA_TARGET_BLOCK = """目标画面：高饱和度荧光品红色（magenta，色值接近 #FF00FF）背景上，完整无
裁切的印花图案平整居中呈现，如同设计师绘制的原始设计文件——画面中没有
人物、衣物、面料纹理和阴影。背景必须是这一种纯色、均匀、不带渐变或纹理，
这个品红色只是后期抠图程序用来识别背景的标记色，不属于设计内容本身。"""

GRAY_TARGET_BLOCK = """目标画面：中性浅灰色（色值接近 #C8C8C8）背景上，完整无裁切的印花图案平整
居中呈现，如同设计师绘制的原始设计文件——画面中没有人物、衣物、面料纹理和
阴影。背景必须是这一种纯色、均匀、不带渐变或纹理，色值严格贴近 #C8C8C8，
不要自行调深或调浅。这张图案的主体油墨是白色/极浅色，浅灰色背景专门用来
让浅色图案清晰可见，背景本身不属于设计内容一部分。"""


def load_api_key():
    # 优先级:环境变量(本地后端启动时注入) → 用户配置 → 开发态 eval/.env
    k = (os.environ.get("GEMINI_API_KEY") or "").strip()
    if k:
        return k
    if USER_CONFIG.exists():
        try:
            k = (json.loads(USER_CONFIG.read_text("utf-8")).get("gemini_api_key") or "").strip()
            if k:
                return k
        except Exception:
            pass
    if ENV_FILE.exists():
        for line in ENV_FILE.read_text().splitlines():
            if line.startswith("GEMINI_API_KEY="):
                v = line.split("=", 1)[1].strip()
                if v:
                    return v
    raise RuntimeError("未配置 GEMINI_API_KEY:请在工具「设置」页填写后重试")


def load_prompt():
    """加载 continuous 分支（正文，与 v7 一致）的完整 prompt。"""
    text = PROMPT_FILE.read_text(encoding="utf-8")
    m = re.search(r"当前版本.*?```text\n(.*?)\n```", text, re.S)
    if not m:
        raise RuntimeError("未能从 prompt 文件中解析出当前版本 prompt")
    return m.group(1).strip()


def _strip_background_conditional(prompt: str) -> str:
    """去掉"背景色特殊情况"这条条件分支，以及"必须保持不变的"里对它的引用——
    分类阶段已经把背景色写死，不再需要生成模型自己判断条件句。"""
    prompt = prompt.replace(
        """背景色特殊情况：若印花本身以白色或极浅浅色为主（这类设计通常用于印在深色
衣物上，纯白背景会让图案难以辨认甚至不可见），改用中性浅灰色背景代替纯
白色，仅用于让浅色图案清晰可见；除此之外的所有情况仍使用纯白背景。

""",
        "",
    )
    prompt = prompt.replace(
        "为了在背景上更醒目而加深、反色或替换成其他颜色——背景色可以按上一条\n  规则调整，图案颜色本身永远不变；",
        "为了在背景上更醒目而加深、反色或替换成其他颜色，图案颜色本身永远不变；",
    )
    return prompt


WHITE_TARGET_BLOCK = """目标画面：纯白色背景上，完整无裁切的印花图案平整居中呈现，如同设计师绘制
的原始设计文件——画面中没有人物、衣物、面料纹理和阴影。"""


# spot 抠图键色候选（高饱和、真实矢量设计里罕见）。默认品红；若设计本身用了
# 接近品红的高饱和色（会被 punch_islands 当背景吃掉→漏），按图换成设计没用到的色。
SPOT_KEY_PALETTE = [
    ("品红", "#FF00FF", (255, 0, 255)),
    ("绿", "#00FF00", (0, 255, 0)),
    ("青", "#00FFFF", (0, 255, 255)),
]
SPOT_KEY_CONFLICT_MAX = 0.005  # 设计中接近某键色的像素占比超过此值即视为冲突


def _spot_target_block(key_name: str, key_hex: str) -> str:
    return (f"目标画面：高饱和度{key_name}色（色值接近 {key_hex}）背景上，完整无\n"
            "裁切的印花图案平整居中呈现，如同设计师绘制的原始设计文件——画面中没有\n"
            "人物、衣物、面料纹理和阴影。背景必须是这一种纯色、均匀、不带渐变或纹理，\n"
            f"这个{key_name}色只是后期抠图程序用来识别背景的标记色，不属于设计内容本身。")


def pick_spot_key(cropped_img_rgb):
    """选一个设计本身没用到的高饱和键色。默认品红；仅当设计里接近品红的像素
    占比超阈值才换成候选里冲突最小的那个。返回 (key_name, key_hex, conflict, all_fracs)。"""
    fracs = [(n, h, color_presence_fraction(cropped_img_rgb, rgb)) for n, h, rgb in SPOT_KEY_PALETTE]
    if fracs[0][2] <= SPOT_KEY_CONFLICT_MAX:            # 品红不冲突，保持默认
        return fracs[0][0], fracs[0][1], fracs[0][2], fracs
    best = min(fracs, key=lambda x: x[2])
    return best[0], best[1], best[2], fracs


def build_spot_prompt(continuous_prompt: str, key_name: str = "品红", key_hex: str = "#FF00FF") -> str:
    """spot 分支（专色矢量）：高饱和键色背景，不再需要判断浅色油墨分支。
    key_name/key_hex 由 pick_spot_key 按图选定，默认品红。"""
    block = MAGENTA_TARGET_BLOCK if key_name == "品红" else _spot_target_block(key_name, key_hex)
    return _strip_background_conditional(continuous_prompt.replace(WHITE_TARGET_BLOCK, block))


def build_continuous_prompt(continuous_prompt: str, light_ink: bool) -> str:
    """continuous 分支（连续调/写实）：背景色在分类阶段就已写死，不留条件句给生成模型判断。"""
    if light_ink:
        prompt = continuous_prompt.replace(WHITE_TARGET_BLOCK, GRAY_TARGET_BLOCK)
    else:
        prompt = continuous_prompt
    return _strip_background_conditional(prompt)


def classify_print(client, image_bytes: bytes) -> dict:
    """判断裁剪后印花的三个属性：style(spot/continuous)、light_ink(是否浅色油墨)、
    pattern_description(内容摘要)。用 response_json_schema 强制结构化输出，不再靠
    "只返回JSON"的口头约定+正则从自由文本里抠，解析更稳。"""
    response = client.models.generate_content(
        model=BBOX_MODEL,
        contents=[
            types.Part.from_bytes(data=image_bytes, mime_type="image/png"),
            STYLE_PROMPT,
        ],
        config=types.GenerateContentConfig(
            response_mime_type="application/json",
            response_json_schema=STYLE_SCHEMA,
        ),
    )
    result = json.loads(response.text)
    style = result.get("style") if result.get("style") in ("spot", "continuous") else "continuous"
    light_ink = bool(result.get("light_ink", False))
    pattern_description = result.get("pattern_description", "")
    with Image.open(io.BytesIO(image_bytes)) as _im:
        _w, _h = _im.size
    cost_ledger.log("classify_print", pricing.estimate_flash_call_cost_usd([(_w, _h)], STYLE_PROMPT))
    return {"style": style, "light_ink": light_ink, "pattern_description": pattern_description}


def detect_bbox(client, image_path: Path) -> dict:
    """调用轻量文字模型定位印花区域+拆解内部元素（文字/图形、语言），返回
    {"box_2d": [ymin,xmin,ymax,xmax], "elements": [{box_2d,type,language}, ...]}，
    坐标均为 0-1000 归一化。用 response_json_schema 强制结构化输出。"""
    mime = mimetypes.guess_type(str(image_path))[0] or "image/jpeg"
    response = client.models.generate_content(
        model=BBOX_MODEL,
        contents=[
            types.Part.from_bytes(data=image_path.read_bytes(), mime_type=mime),
            BBOX_PROMPT,
        ],
        config=types.GenerateContentConfig(
            response_mime_type="application/json",
            response_json_schema=IDENTIFY_SCHEMA,
        ),
    )
    result = json.loads(response.text)
    with Image.open(image_path) as _im:
        _w, _h = _im.size
    cost_ledger.log("detect_bbox", pricing.estimate_flash_call_cost_usd([(_w, _h)], BBOX_PROMPT))
    return {"box_2d": result["box_2d"], "elements": result.get("elements", [])}


TRANSCRIBE_PROMPT = """逐行列出这张图里能看清的成行文字，从上到下，每行作为数组里的一个字符串。
忽略零散的单个字符、花纹、水印。图里没有成行文字就返回空数组 []。"""
TRANSCRIBE_SCHEMA = {"type": "array", "items": {"type": "string"}}


def transcribe_lines(client, image_bytes: bytes, mime: str = "image/png") -> list:
    """数一张图里有几行文字（并给出内容）。仅用于裁切后校验"整行文字有没有被漏切"——
    不依赖 detect_bbox 那串可能被模型压扁的坐标，改用"裁剪图里数得出几行"这个内容信号。"""
    try:
        response = client.models.generate_content(
            model=BBOX_MODEL,
            contents=[types.Part.from_bytes(data=image_bytes, mime_type=mime), TRANSCRIBE_PROMPT],
            config=types.GenerateContentConfig(
                response_mime_type="application/json", response_json_schema=TRANSCRIBE_SCHEMA),
        )
        lines = json.loads(response.text)
    except Exception:
        return []
    lines = [s.strip() for s in lines if isinstance(s, str) and s.strip()]
    try:
        with Image.open(io.BytesIO(image_bytes)) as _im:
            _w, _h = _im.size
        cost_ledger.log("transcribe_lines", pricing.estimate_flash_call_cost_usd([(_w, _h)], TRANSCRIBE_PROMPT))
    except Exception:
        pass
    return lines


BG_HEX = {"品红": "#FF00FF", "绿": "#00FF00", "青": "#00FFFF", "灰": "#C8C8C8", "白": "#FFFFFF"}


# 元素边缘与整体框边缘的差值在 0-1000 归一化空间内小于这个值，就认为该元素
# "贴边"，需要在对应那一侧加大安全边距——原本固定 8% 的边距对贴边元素不够
# （141015 Custer 底部文字曾被这样漏切），按元素位置动态调整比全局调大更精准。
ELEMENT_EDGE_TOLERANCE = 15
EDGE_PAD_FRAC = 0.16  # 检测到贴边元素时，该侧启用的加大边距


def pad_box(box, w, h, pad_frac=0.08, elements=None):
    ymin, xmin, ymax, xmax = box
    pad_top, pad_bottom, pad_left, pad_right = pad_frac, pad_frac, pad_frac, pad_frac
    for el in elements or []:
        eb = el.get("box_2d")
        if not eb or len(eb) != 4:
            continue
        eymin, exmin, eymax, exmax = eb
        if eymin - ymin < ELEMENT_EDGE_TOLERANCE:
            pad_top = max(pad_top, EDGE_PAD_FRAC)
        if ymax - eymax < ELEMENT_EDGE_TOLERANCE:
            pad_bottom = max(pad_bottom, EDGE_PAD_FRAC)
        if exmin - xmin < ELEMENT_EDGE_TOLERANCE:
            pad_left = max(pad_left, EDGE_PAD_FRAC)
        if xmax - exmax < ELEMENT_EDGE_TOLERANCE:
            pad_right = max(pad_right, EDGE_PAD_FRAC)

    px0, py0 = xmin / 1000 * w, ymin / 1000 * h
    px1, py1 = xmax / 1000 * w, ymax / 1000 * h
    bw, bh = px1 - px0, py1 - py0
    px0 -= bw * pad_left
    px1 += bw * pad_right
    py0 -= bh * pad_top
    py1 += bh * pad_bottom
    return (max(0, px0), max(0, py0), min(w, px1), min(h, py1))


# 裁剪几何硬校验阈值：实测一批 13 张图里出过 70x440 空白布条（面积占原图 1%）
# 和只框到设计一角（6%）的失败框，模型不会自己报错，必须在代码层拦截。
# 正常印花框实测占原图 11%~59%，3% 以下基本可断定没框到设计。
MIN_CROP_AREA_FRAC = 0.03
MAX_CROP_ASPECT = 5.0


def _crop_box_invalid_reason(crop_box_px, w, h):
    x0, y0, x1, y1 = crop_box_px
    bw, bh = x1 - x0, y1 - y0
    if bw <= 0 or bh <= 0:
        return "框宽高非正"
    frac = (bw * bh) / (w * h)
    if frac < MIN_CROP_AREA_FRAC:
        return f"面积仅占原图{frac:.1%}（<{MIN_CROP_AREA_FRAC:.0%}）"
    aspect = max(bw / bh, bh / bw)
    if aspect > MAX_CROP_ASPECT:
        return f"长宽比{aspect:.1f}过于极端（>{MAX_CROP_ASPECT:.0f}）"
    return None


def _png_bytes(img: Image.Image) -> bytes:
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


# 内容校验兜底参数：detect_bbox 的坐标偶尔会被模型"压扁"（把靠下的文字行位置
# 算得偏上），导致整体框漏掉底部一两整行——这种错是坐标本身错，靠 pad_box 的
# 加边距救不回（模型以为那些行在框内）。改用"裁剪图里数得出几行文字"这个内容
# 信号来发现漏切：裁剪图行数 < 整张设计的文字行数，就判定漏裁并向下为主扩框重裁。
# 只向纵向扩，不动左右：漏裁只发生在纵向（模型压扁下部行位置），横向范围本来是对的；
# 一旦往两边扩，容易越过衣料边缘吃到影棚白背景，令 CV 背景参考色从"布料色"翻成
# "影棚白"，导致整件深色衣服被当前景全留下（实测扩框吃到白背景后整件衣服没抠掉）。
CROP_VERIFY_MAX_TRIES = 2
CROP_EXPAND_DOWN = 0.7   # 每次向下扩：裁剪框高的比例（漏裁多在底部，模型常把下部行位置压扁得厉害）
CROP_EXPAND_UP = 0.15    # 每次向上扩：兜住少数顶部漏裁
CROP_EXPAND_SIDE = 0.0   # 左右不扩
# 通过行数校验后仍强制留的纵向安全边距（占原图高比例）：行数达标只能保证"整行在框内"，
# 保不住"最后一行底边贴着裁剪边被切掉一点"——转写仍会把半切的行算作一行而放行。故上下
# 再各留一道余量。只纵向留（横向留会吃到袖子/影棚白），量小以免上边越过衣领。
CROP_TOP_SAFETY = 0.025
CROP_BOTTOM_SAFETY = 0.06


def _verify_and_expand_crop(client, orig: Image.Image, crop_box_px, elements):
    """按文字行数校验裁剪框是否漏切整行；漏了就向下为主扩框重裁，仍不齐则回退整图。
    返回最终裁剪像素框。无文字设计（文字元素为 0）直接跳过校验。"""
    expected = sum(1 for e in (elements or []) if e.get("type") == "text")
    if expected == 0:
        return crop_box_px
    W, H = orig.size

    def _with_safety(b):
        x0, y0, x1, y1 = b
        return (x0, max(0, y0 - H * CROP_TOP_SAFETY), x1, min(H, y1 + H * CROP_BOTTOM_SAFETY))

    box = list(crop_box_px)
    for i in range(CROP_VERIFY_MAX_TRIES + 1):
        got = len(transcribe_lines(client, _png_bytes(
            orig.crop(tuple(int(round(v)) for v in box)))))
        if got >= expected:
            if i:
                print(f"    漏裁已修正：扩框第{i}次后裁剪图 {got}/{expected} 行齐全")
            return _with_safety(box)
        if i == CROP_VERIFY_MAX_TRIES:
            print(f"    ⚠ 扩框{i}次后裁剪图仍只认出 {got}/{expected} 行，改用整图兜底")
            return (0, 0, W, H)
        x0, y0, x1, y1 = box
        bw, bh = x1 - x0, y1 - y0
        print(f"    文字完整性校验：裁剪图 {got} 行 < 设计 {expected} 行，判定漏裁 -> 第{i + 1}次扩框")
        box = [max(0, x0 - bw * CROP_EXPAND_SIDE),
               max(0, y0 - bh * CROP_EXPAND_UP),
               min(W, x1 + bw * CROP_EXPAND_SIDE),
               min(H, y1 + bh * CROP_EXPAND_DOWN)]
    return tuple(box)


def _union_box(box_2d, elements):
    """整体框与所有元素子框取并集，作为裁剪基准框。修"整体框偏紧但子元素框到了"
    ——detect_bbox 的 box_2d 偶尔框漏某个贴边元素（tech debt #5），而该元素自己的
    box_2d 往往是对的，并起来就补回来了。并集只会 ⊇ box_2d（更大更安全，绝不更小），
    后续几何校验仍会拦异常框。坐标均为 0-1000 归一化。"""
    ymin, xmin, ymax, xmax = box_2d
    for el in elements or []:
        eb = el.get("box_2d")
        if not eb or len(eb) != 4:
            continue
        ey0, ex0, ey1, ex1 = eb
        ymin, xmin = min(ymin, ey0), min(xmin, ex0)
        ymax, xmax = max(ymax, ey1), max(xmax, ex1)
    return [ymin, xmin, ymax, xmax]


def crop_to_print_region(client, image_path: Path, verify_text: bool = True) -> dict:
    """定位印花边界框（含8%安全边距）并裁剪，去掉衣领/袖口/下摆像素。

    定位异常或检测框未通过几何校验时回退为原图——宁可让生成模型面对整件
    衣服（prompt 本身就是按提取任务写的，全图可用只是效果打折），也不能把
    一条没框到设计的空白布条喂进去让它凭空编。
    裁剪基准框 = box_2d ∪ 元素框并集（补整体框漏元素的情况）；再 pad_box 加边距；
    verify_text=True 时最后按文字行数做内容校验兜底（见 _verify_and_expand_crop），
    防止模型坐标压扁漏切整行文字。
    返回 {"bytes": PNG bytes, "box_2d": 原始检测框或None, "crop_box_px": 实际裁剪像素框或None, "error": 错误信息或None}。
    """
    orig = Image.open(image_path).convert("RGB")
    W, H = orig.size
    box_2d, elements, crop_box_px, last_err = None, [], None, None
    for attempt in range(3):
        try:
            identify_result = detect_bbox(client, image_path)
            box_2d, elements = identify_result["box_2d"], identify_result["elements"]
            crop_box_px = pad_box(_union_box(box_2d, elements), W, H, elements=elements)
            reason = _crop_box_invalid_reason(crop_box_px, W, H)
            if reason is not None:
                last_err = RuntimeError(f"检测框未通过校验：{reason}，box_2d={box_2d}")
                box_2d, elements, crop_box_px = None, [], None
                continue
            last_err = None
            break
        except Exception as e:
            last_err = e

    if last_err is not None or crop_box_px is None:
        print(f"    边界框定位失败（重试后仍失败：{last_err}），改用原图")
        return {"bytes": _png_bytes(orig), "box_2d": box_2d, "elements": elements,
                "crop_box_px": None, "error": str(last_err) if last_err else None}

    if verify_text:
        try:
            crop_box_px = _verify_and_expand_crop(client, orig, crop_box_px, elements)
        except Exception as e:
            print(f"    文字完整性校验跳过（{e}）")

    img = orig.crop(tuple(int(round(v)) for v in crop_box_px))
    return {
        "bytes": _png_bytes(img),
        "box_2d": box_2d,
        "elements": elements,
        "crop_box_px": crop_box_px,
        "error": None,
    }


GEMINI_REST_BASE = "https://generativelanguage.googleapis.com/v1beta/models"
GENERATION_IMAGE_SIZE = "4K"  # 需求文档.md 定的分辨率下限，这里直接拉满模型原生上限（"希望直出"，暂不接超分）


def extract_one(api_key, model_id, image_bytes: bytes, mime: str, prompt: str,
                image_size: str = GENERATION_IMAGE_SIZE) -> bytes:
    """Gemini 图生图，直连 REST 接口而非 SDK。SDK(google-genai 1.47.0) 的
    types.ImageConfig 目前没有 image_size 字段，实测无论传 types.ImageConfig 对象
    还是原始 dict 都会被 pydantic 校验拦下（extra_forbidden）；绕开 SDK 直接打
    REST 接口带 generationConfig.imageConfig.imageSize，实测服务端确实认这个参数
    （1K/2K/4K 分别对应约 1024/2048/4096px 原生输出）。不传 aspectRatio，实测模型
    会按输入内容自然比例出图，不会被迫方形裁切。image_size 由调用方选择（默认拉满 4K）。"""
    url = f"{GEMINI_REST_BASE}/{model_id}:generateContent?key={api_key}"
    body = {
        "contents": [{
            "parts": [
                {"inline_data": {"mime_type": mime, "data": base64.b64encode(image_bytes).decode()}},
                {"text": prompt},
            ]
        }],
        "generationConfig": {"imageConfig": {"imageSize": image_size or GENERATION_IMAGE_SIZE}},
    }
    req = urllib.request.Request(
        url, data=json.dumps(body).encode(), headers={"Content-Type": "application/json"}, method="POST"
    )
    with urllib.request.urlopen(req, timeout=180) as resp:
        data = json.loads(resp.read())
    # 只要拿到200响应，模型端就已经真实生成过、Google那边已经计费——不管后面有没有
    # 图片part（被安全策略拦截时不含图片但计算已经发生），所以成本记账放在这里，
    # 不能放进下面"找到图片才记"的分支，否则拦截/异常场景的真实花费会被漏记。
    model_key = MODEL_ID_TO_KEY.get(model_id)
    cost_ledger.log("generate:" + (model_key or model_id),
                     pricing.generation_cost_usd(model_key, image_size or GENERATION_IMAGE_SIZE))
    for part in data["candidates"][0]["content"]["parts"]:
        if "inlineData" in part:
            return base64.b64decode(part["inlineData"]["data"])
    raise RuntimeError("响应中未包含图片，可能被安全策略拦截或模型未按预期输出")


SUSPECT_BG_FRACTION = 0.4


ALL_MODEL_KEYS = ["nano2", "pro", "wsp"]

# spot（专色矢量硬边）需要宽过渡带才能吃干净背景色和图案之间的抗锯齿色边；
# continuous（渐变/网点/写实）过渡带本身就宽，同样的宽度会把大片合法内容判成
# 半透明背景（实测 edge_band=120 时 Viking/Huckleberry 两张图大面积消失，
# Voltaire 一张整图花成噪点）。按分类阶段已经算出的 style 字段分流，而不是
# 用同一个全局默认值硬抠所有图。
STYLE_EDGE_BAND = {"spot": 120.0, "continuous": 20.0}

# spot 背景色是刻意挑选、几乎不会出现在真实设计里的高饱和品红键色，图案内部
# 同色的镂空孤岛（字母 O/I 中心、履带缝隙等负空间）可以放心一并判定为背景；
# continuous 的白/灰背景不开这个开关，避免误吞恰好接近背景色的浅色合法内容
# （雕版肖像脸部曾因此被啃出一个洞）。
STYLE_PUNCH_ISLANDS = {"spot": True, "continuous": False}

# spot 矢量硬边设计：中间 alpha 像素的反解公式本身有 gamma 非线性误差，只要
# 存在中间 alpha 就会显色边（实测 feather 调到 0.3 也只能压低残留数量，压不
# 到 0，放大看轮廓整圈有一条很淡的品红描边）——干脆把 alpha 二值化消灭中间
# 值。continuous 的连续调渐变边缘需要真实的中间透明度，不能二值化。
STYLE_HARD_EDGE = {"spot": True, "continuous": False}

# 生成结果质检不通过时的最多重试次数（不含首次生成）——ghosting/衣料残留/
# 违规风格化这类瑕疵多为采样随机性导致，换一次生成往往就消失，重试成本远
# 低于人工逐张截图排查。
MAX_QC_RETRIES = 2

# 分流阈值：裁剪区灰度直方图里，Otsu阈值附近±15灰阶的"模糊地带"像素占比低于
# 这个值，判定为纯两色、无渐变/褶皱阴影的干净图（摄影棚平铺拍摄的纯色实地
# 设计最典型），直接跳过生成模型，用跟 bg_to_alpha 相同的距离阈值算法对原图
# 本身抠图——零API调用、零生成模型采样噪声，实测 tank 款（黑T恤白色平涂图案）
# 验证有效。只在 style=spot（专色矢量，本来就该是纯色块）时做这个判断，
# continuous 设计允许并期待有渐变/网点，不适用这条路。
CLASSICAL_AMBIGUOUS_MAX = 0.03
CLASSICAL_THRESHOLD, CLASSICAL_EDGE_BAND, CLASSICAL_CHOKE = 30, 60.0, 8


def _classify_and_route(client, continuous_prompt, img_path, crop_result, cropped_bytes):
    """分类风格/背景色，并判断这张图是否够"干净"（纯两色、无渐变阴影）到可以
    跳过生成模型走纯算法通道。返回 (style, light_ink, bg_label, prompt, params)。"""
    try:
        info = classify_print(client, cropped_bytes)
        classify_error = None
    except Exception as e:
        print(f"    风格分类失败（{e}），默认按 continuous/非浅色 处理")
        info = {"style": "continuous", "light_ink": False, "pattern_description": ""}
        classify_error = str(e)
    style, light_ink = info["style"], info["light_ink"]
    pattern_description = info.get("pattern_description", "")

    cropped_img_rgb = Image.open(io.BytesIO(cropped_bytes)).convert("RGB")
    key_name, key_hex, key_conflict = None, None, None   # 仅 spot 有抠图键色;continuous 用白/灰底
    if style == "spot":
        key_name, key_hex, key_conflict, _ = pick_spot_key(cropped_img_rgb)
        prompt = build_spot_prompt(continuous_prompt, key_name, key_hex)
        bg_label = key_name
    else:
        prompt = build_continuous_prompt(continuous_prompt, light_ink)
        bg_label = "灰" if light_ink else "白"

    hollow_density = ink_fragmentation_density(cropped_img_rgb)
    hollow_trusted = trust_hollow_detection(cropped_img_rgb)

    classical_route, ambiguous_frac = False, None
    if style == "spot":
        ambiguous_frac = classical_ambiguous_fraction(cropped_img_rgb)
        classical_route = ambiguous_frac < CLASSICAL_AMBIGUOUS_MAX
    route_msg = f"-> 纯算法通道（歧义像素占比{ambiguous_frac:.1%}）" if classical_route else \
        (f"-> {bg_label}背景（已写死，不留条件句给生成模型）" if ambiguous_frac is None
         else f"-> {bg_label}背景（歧义像素占比{ambiguous_frac:.1%}，未达纯算法阈值，走生成模型）")
    hollow_msg = "可信，允许镂空孤岛" if hollow_trusted else "不可信（疑似做旧/磨损纹理字体），强制不镂空"
    print(f"    分类: style={style} light_ink={light_ink} {route_msg}")
    print(f"    油墨破碎度 density={hollow_density:.2f}（阈值{HOLLOW_TRUST_DENSITY_MAX}）-> {hollow_msg}")
    if style == "spot" and key_name != "品红":
        print(f"    ⚠ 设计与品红键色冲突（占比{key_conflict:.1%}>{SPOT_KEY_CONFLICT_MAX:.1%}），改用{key_name}键色 {key_hex} 防碰撞漏")

    params = {
        "文件名": img_path.name,
        "bbox_box_2d": crop_result["box_2d"],
        "bbox_error": crop_result["error"],
        "elements": crop_result.get("elements", []),
        "style": style,
        "light_ink": light_ink,
        "pattern_description": pattern_description,
        "背景色标签": bg_label,
        "背景色hex": BG_HEX[bg_label],
        "key_name": key_name,
        "key_hex": key_hex,
        "key_conflict_frac": key_conflict,
        "分类错误": classify_error,
        "classical_route": classical_route,
        "classical_ambiguous_frac": ambiguous_frac,
        "ink_fragmentation_density": hollow_density,
        "hollow_trusted": hollow_trusted,
    }
    return style, light_ink, bg_label, prompt, params


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("input_dir")
    ap.add_argument("--output-dir", default=None, help="输出目录，默认 pipeline/outputs")
    ap.add_argument("--model", choices=ALL_MODEL_KEYS + ["all", "both"], default="all")
    ap.add_argument("--limit", type=int, default=None)
    ap.add_argument("--no-qc", action="store_true", help="跳过生成后的自动质检网关，只生成一次不重试，结果直接落表人工看")
    ap.add_argument("--force", action="store_true", help="已存在的输出也重新生成，默认跳过已完成的图/模型组合")
    args = ap.parse_args()

    input_dir = Path(args.input_dir)
    output_dir = Path(args.output_dir) if args.output_dir else OUTPUT_DIR
    images = sorted(
        p for p in input_dir.iterdir()
        if p.suffix.lower() in (".png", ".jpg", ".jpeg")
    )
    if args.limit:
        images = images[: args.limit]

    if args.model == "all":
        model_keys = ALL_MODEL_KEYS
    elif args.model == "both":
        model_keys = ["nano2", "pro"]
    else:
        model_keys = [args.model]

    api_key = load_api_key()
    client = genai.Client(api_key=api_key)
    wavespeed_key = load_wavespeed_key() if "wsp" in model_keys else None
    continuous_prompt = load_prompt()
    output_dir.mkdir(parents=True, exist_ok=True)

    print(f"输入 {len(images)} 张图 x 模型 {model_keys} = {len(images) * len(model_keys)} 次调用")

    for img_path in images:
        crop_path = output_dir / f"{img_path.stem}__cropped.png"
        params_path = output_dir / f"{img_path.stem}__params.json"
        if not args.force and crop_path.exists() and params_path.exists():
            print(f"\n>>> {img_path.name} 裁剪+分类已存在，跳过（--force 强制重跑）")
            cropped_bytes = crop_path.read_bytes()
            params = json.loads(params_path.read_text(encoding="utf-8"))
            style, light_ink, bg_label = params["style"], params["light_ink"], params["背景色标签"]
            prompt = build_spot_prompt(continuous_prompt, params.get("key_name", "品红"), params.get("key_hex", "#FF00FF")) if style == "spot" \
                else build_continuous_prompt(continuous_prompt, light_ink)
            if params.get("classical_route"):
                print(f"    已走纯算法通道，跳过生成模型")
                continue
        else:
            print(f"\n>>> {img_path.name} 边界框定位+裁剪")
            crop_result = crop_to_print_region(client, img_path)
            cropped_bytes = crop_result["bytes"]
            crop_path.write_bytes(cropped_bytes)
            style, light_ink, bg_label, prompt, params = _classify_and_route(
                client, continuous_prompt, img_path, crop_result, cropped_bytes)
            params_path.write_text(json.dumps(params, ensure_ascii=False, indent=2), encoding="utf-8")
            if params.get("classical_route"):
                cropped_img = Image.open(io.BytesIO(cropped_bytes)).convert("RGB")
                classical_punch = params.get("hollow_trusted", True)
                transparent = bg_to_alpha(cropped_img, threshold=CLASSICAL_THRESHOLD,
                                           edge_band=CLASSICAL_EDGE_BAND, choke=CLASSICAL_CHOKE,
                                           punch_islands=classical_punch, hard_edge=True,
                                           punch_wide_islands=classical_punch)
                transparent.save(output_dir / f"{img_path.stem}__classical_transparent.png")
                print(f"    -> {img_path.stem}__classical_transparent.png（纯算法通道，跳过生成模型）")
                continue

        for key in model_keys:
            model_id = MODELS[key]
            out_path = output_dir / f"{img_path.stem}__{key}_transparent.png"
            if not args.force and out_path.exists():
                print(f"\n>>> {img_path.name} x {key} 已存在，跳过（--force 强制重跑）")
                continue
            print(f"\n>>> {img_path.name} x {key} ({model_id})")
            edge_band = STYLE_EDGE_BAND.get(style, 40.0)
            # 键色与设计无冲突时，封闭键色区域必然是背景，即使 hollow 不可信也可安全 punch
            _key_safe = (params.get("key_conflict_frac") or 0) < SPOT_KEY_CONFLICT_MAX
            punch_islands = STYLE_PUNCH_ISLANDS.get(style, False) and (params.get("hollow_trusted", True) or _key_safe)
            hard_edge = STYLE_HARD_EDGE.get(style, False)
            dark_preview = bg_label == "灰"
            max_retries = 0 if args.no_qc else MAX_QC_RETRIES

            try:
                qc_result, qc_error, transparent, raw_bytes = None, None, None, None
                for attempt in range(max_retries + 1):
                    t0 = time.time()
                    if key == "wsp":
                        raw_bytes = wavespeed_edit(wavespeed_key, prompt, cropped_bytes)
                    else:
                        raw_bytes = extract_one(api_key, model_id, cropped_bytes, "image/png", prompt)
                    dt = round(time.time() - t0, 1)

                    raw_img = Image.open(io.BytesIO(raw_bytes)).convert("RGB")
                    bg_frac = background_fraction(raw_img)
                    suspect = "" if bg_frac >= SUSPECT_BG_FRACTION else f"  [疑似失败：背景占比仅{bg_frac:.0%}，可能整件衣服被保留，建议人工复核/换模型重跑]"

                    transparent = bg_to_alpha(raw_img, edge_band=edge_band, punch_islands=punch_islands,
                                               hard_edge=hard_edge, punch_wide_islands=punch_islands)

                    if args.no_qc:
                        print(f"    生成 {dt}s，跳过质检网关（人工在表格里看）{suspect}")
                        break

                    tag = f"第{attempt + 1}次" if attempt > 0 else "首次"
                    try:
                        preview_bytes = make_preview_bytes(transparent, dark=dark_preview)
                        qc_result = qc.vlm_qc(api_key, cropped_bytes, preview_bytes)
                        qc_error = None
                    except Exception as e:
                        qc_result, qc_error = None, str(e)

                    if qc_error:
                        print(f"    {tag}生成 {dt}s，质检调用失败（{qc_error}），按通过处理{suspect}")
                        break
                    if not qc.has_defect(qc_result):
                        print(f"    {tag}生成 {dt}s，质检通过{suspect}")
                        break
                    more = "，重试中..." if attempt < max_retries else "，已达最大重试次数，保留此结果并标记"
                    print(f"    {tag}生成 {dt}s，质检不通过：{qc.defect_summary(qc_result)}{more}")

                raw_path = output_dir / f"{img_path.stem}__{key}_raw.png"
                raw_path.write_bytes(raw_bytes)
                out_path = output_dir / f"{img_path.stem}__{key}_transparent.png"
                transparent.save(out_path)
                qc_path = output_dir / f"{img_path.stem}__{key}_qc.json"
                qc_path.write_text(
                    json.dumps({"qc_error": qc_error, "result": qc_result}, ensure_ascii=False, indent=2),
                    encoding="utf-8",
                )
            except Exception as e:
                print(f"    失败: {e}")


def _boost_cv_resolution(img, target_long=2048, max_scale=4.0):
    """CV 母版分辨率补足(方案 C:纯 PIL 智能上采样,供 75 DPI 生产线)。

    CV 输出 = 原图 crop 像素,常偏小。此处在母版落盘前把长边补到 target_long
    (低于才放大、已够大不动;放大倍数封顶 max_scale 防过度注水)。
    LANCZOS 高质量放大 + alpha 边缘温和收紧(保留 1~2px 抗锯齿,不产生硬拉锯齿);
    RGB 平涂色块本就好放大,天然支持多色 spot。矢量化(potrace)留待更高 DPI 需求。
    """
    w, h = img.size
    long_side = max(w, h)
    if long_side >= target_long:
        return img
    scale = min(target_long / long_side, max_scale)
    up = img.convert("RGBA").resize((round(w * scale), round(h * scale)), Image.LANCZOS)
    r, g, b, a = up.split()
    lut = [max(0, min(255, round((v - 128) * 1.6 + 128))) for v in range(256)]  # 温和收紧
    return Image.merge("RGBA", (r, g, b, a.point(lut)))


def run_extract_one(image_path, output_dir, model_key="pro", image_size=None, qc_retries=None, route_override=None):
    """进程内单图提取入口（供本地后端/打包 app 调用，不经 subprocess）。

    裁剪分类路由 → 生成 →（可选）质检网关+重试 → 转透明母版。
    image_size 为模型输出分辨率(1K/2K/4K)，None 时用默认 4K。
    qc_retries：生成结果自动质检的重试次数——None=用默认 MAX_QC_RETRIES(2)，
    0=不质检只生成一次。检出「衣料残留/ghosting/违规风格化」等缺陷则换一次生成，
    这类瑕疵多为采样随机性导致，重生成往往就消失（与 CLI 批处理同一道网关）。
    返回透明母版 PNG 的绝对路径；失败抛异常由调用方处理。
    """
    image_path = Path(image_path)
    output_dir = Path(output_dir)
    output_dir.mkdir(parents=True, exist_ok=True)
    stem = image_path.stem

    cost_ledger.start()
    try:
        api_key = load_api_key()
        client = genai.Client(api_key=api_key)
        continuous_prompt = load_prompt()
        wavespeed_key = load_wavespeed_key() if model_key == "wsp" else None

        crop_result = crop_to_print_region(client, image_path)
        cropped_bytes = crop_result["bytes"]
        (output_dir / f"{stem}__cropped.png").write_bytes(cropped_bytes)
        style, light_ink, bg_label, prompt, params = _classify_and_route(
            client, continuous_prompt, image_path, crop_result, cropped_bytes)
        # 通道覆盖：用户在创建/重跑时显式选了通道就压过自动路由(route_override=None 时按算法分流)
        if route_override == "cv":
            params["classical_route"] = True
        elif route_override == "generation":
            params["classical_route"] = False
        (output_dir / f"{stem}__params.json").write_text(
            json.dumps(params, ensure_ascii=False, indent=2), encoding="utf-8")

        if params.get("classical_route"):
            cropped_img = Image.open(io.BytesIO(cropped_bytes)).convert("RGB")
            punch = params.get("hollow_trusted", True)
            transparent = bg_to_alpha(cropped_img, threshold=CLASSICAL_THRESHOLD,
                                      edge_band=CLASSICAL_EDGE_BAND, choke=CLASSICAL_CHOKE,
                                      punch_islands=punch, hard_edge=True, punch_wide_islands=punch)
            transparent = _boost_cv_resolution(transparent)   # CV 母版分辨率补足(75 DPI 生产线)
            out = output_dir / f"{stem}__classical_transparent.png"
            transparent.save(out)
            return str(out)

        edge_band = STYLE_EDGE_BAND.get(style, 40.0)
        # 键色与设计无冲突时，封闭键色区域必然是背景，即使 hollow 不可信也可安全 punch
        _key_safe = (params.get("key_conflict_frac") or 0) < SPOT_KEY_CONFLICT_MAX
        punch_islands = STYLE_PUNCH_ISLANDS.get(style, False) and (params.get("hollow_trusted", True) or _key_safe)
        hard_edge = STYLE_HARD_EDGE.get(style, False)
        dark_preview = bg_label == "灰"
        model_id = MODELS[model_key]
        max_retries = MAX_QC_RETRIES if qc_retries is None else max(0, int(qc_retries))

        raw_bytes, transparent = None, None
        for attempt in range(max_retries + 1):
            if model_key == "wsp":
                raw_bytes = wavespeed_edit(wavespeed_key, prompt, cropped_bytes)
            else:
                raw_bytes = extract_one(api_key, model_id, cropped_bytes, "image/png", prompt,
                                        image_size=image_size or GENERATION_IMAGE_SIZE)
            raw_img = Image.open(io.BytesIO(raw_bytes)).convert("RGB")
            transparent = bg_to_alpha(raw_img, edge_band=edge_band, punch_islands=punch_islands,
                                      hard_edge=hard_edge, punch_wide_islands=punch_islands)
            if max_retries == 0:
                break
            # 生成后自动质检：检出缺陷且还有重试机会则换一次生成；质检调用本身失败按通过处理，不阻断出图
            try:
                preview_bytes = make_preview_bytes(transparent, dark=dark_preview)
                qc_result = qc.vlm_qc(api_key, cropped_bytes, preview_bytes)
            except Exception:
                break
            if not qc.has_defect(qc_result):
                break

        (output_dir / f"{stem}__{model_key}_raw.png").write_bytes(raw_bytes)
        out = output_dir / f"{stem}__{model_key}_transparent.png"
        transparent.save(out)
        return str(out)
    finally:
        # 不管成功还是中途抛异常，之前已经真实发生的API调用花费都要落盘——
        # 这是"失败任务不扣用户额度"和"失败任务真实花了多少钱"两件事的关键区别。
        cost_ledger.persist(output_dir, stem)


if __name__ == "__main__":
    main()
