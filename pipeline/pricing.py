#!/usr/bin/env python3
"""Gemini API 官方计费口径的成本估算——供 cost_ledger 记账用，不是精确账单。

价格来源：ai.google.dev/gemini-api/docs/pricing（2026-07 查证）。
- gemini-3.1-flash-image（nano2）/ gemini-3-pro-image（pro）：生成端按分辨率档位
  固定单价（每张图），不是按token算，官方公开就是这个口径。
- gemini-3.6-flash（bbox定位/风格分类/QC质检三处都用这个模型）：按输入/输出
  token 计费。图片输入token数官方按768px正方形tile切块估算(每tile约258token)，
  这里用这个公开近似公式估算，不是Google内部精确值——同一张图实际token数可能
  因内部tile切法有±20%左右误差，这里的成本是"数量级正确"的估算，不是可对账的
  精确账单。
  注：原用 gemini-2.5-flash（$0.30/$2.50），2026-07 因其对新项目下线改钉 3.6-flash
  （$1.50/$7.50），单价随之上调——flash 三处每张图成本约从 0.6 分升到 3 分。
"""
import math

IMAGE_GEN_PRICE_USD = {
    "nano2": {"0.5K": 0.045, "1K": 0.067, "2K": 0.101, "4K": 0.151},
    "pro": {"1K": 0.134, "2K": 0.134, "4K": 0.24},  # pro 的 1K 与 2K 同价（官方口径）
}

# gemini-3.6-flash 官方价（ai.google.dev/gemini-api/docs/pricing，2026-07 查证）
FLASH_INPUT_PER_TOKEN_USD = 1.50 / 1_000_000
FLASH_OUTPUT_PER_TOKEN_USD = 7.50 / 1_000_000

IMAGE_TILE_PX = 768
TOKENS_PER_TILE = 258
CHARS_PER_TOKEN_ESTIMATE = 4  # 中英文混合prompt的粗略token估算，非精确分词


def estimate_image_tokens(width: int, height: int) -> int:
    tiles = math.ceil(width / IMAGE_TILE_PX) * math.ceil(height / IMAGE_TILE_PX)
    return max(tiles, 1) * TOKENS_PER_TILE


def estimate_flash_call_cost_usd(image_sizes, prompt_text: str, output_chars_estimate: int = 200) -> float:
    """image_sizes: [(w,h), ...]，QC是2张图，bbox/classify是1张图。"""
    input_tokens = sum(estimate_image_tokens(w, h) for w, h in image_sizes)
    input_tokens += len(prompt_text) // CHARS_PER_TOKEN_ESTIMATE
    output_tokens = output_chars_estimate // CHARS_PER_TOKEN_ESTIMATE
    return input_tokens * FLASH_INPUT_PER_TOKEN_USD + output_tokens * FLASH_OUTPUT_PER_TOKEN_USD


def generation_cost_usd(model_key: str, image_size: str) -> float:
    """model_key: MODELS里的key（nano2/pro）。wsp（wavespeed第三方聚合）不在这里定价——
    该路线按用户要求已暂停使用，且其真实计费应走聚合平台自己的query_price，不是这套
    Gemini官方口径，故意不在此估算，避免把两套不同来源的数字混在一起造成误解。"""
    tiers = IMAGE_GEN_PRICE_USD.get(model_key)
    if not tiers:
        return 0.0
    return tiers.get(image_size) or tiers.get("4K") or next(iter(tiers.values()))
