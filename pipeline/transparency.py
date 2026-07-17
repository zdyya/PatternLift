#!/usr/bin/env python3
"""印花背景转透明底工具。

原理：先从画布四条边缘采样，取中位数作为背景参考色（默认场景是纯白，但
浅色/白色油墨印花会改用中性浅灰画布，见 prompt v6）；再从边缘做连通域填充，
仅把与边缘连通、且颜色接近参考色的区域判定为背景转为透明。图案内部被图形
包围的同色区域（镂空文字、白色描边等）不与边缘连通，保持不透明——比基于
语义分割的通用抠图工具（如 rembg）更适合"纯色背景 + 同色设计元素"这种印花
场景，不会把图案本身的浅色部分误删。

用法：
  python3 transparency.py input.png output.png [--threshold 22] [--feather 1.5]
也可作为模块导入：
  from transparency import bg_to_alpha
"""
import argparse

import numpy as np
from PIL import Image
from scipy import ndimage


def _reference_bg_color(arr: np.ndarray) -> np.ndarray:
    border = np.concatenate([arr[0, :], arr[-1, :], arr[:, 0], arr[:, -1]])
    return np.median(border, axis=0)


def _border_connected_bg_mask(arr: np.ndarray, threshold: int, open_iterations: int = 3,
                               punch_islands: bool = False) -> np.ndarray:
    """连通域判定背景，先做形态学"开运算"斩断细窄桥连（防止连续调图案里某块
    浅色调恰好接近背景色、又通过几像素宽的窄缝连到画布边缘，导致背景误判
    "吃穿"进图案内部——实测雕版肖像图的脸部曾被这样啃出一个洞）。

    punch_islands=False（默认）时只保留与画布边缘连通的背景区域为背景——图案
    内部被油墨包围、不连到边缘的同色"孤岛"（镂空文字中心、履带缝隙等）会被
    当成合法浅色内容保留不透明，这对白/灰背景是必要的保护（防止误吞雕版肖像
    这类图案里恰好接近背景色的浅色内容）。

    punch_islands=True 时不再要求连通边缘，任何同色孤岛也一并判定为背景——
    只应在背景色是刻意挑选、几乎不可能出现在真实设计里的高饱和键色（品红）
    时启用：实测发现镂空字母（O/I 等）中心、履带间隙这类真正的负空间，因为
    不连到画布边缘，会被默认逻辑误判成不透明内容保留下品红色块；品红键色
    不存在"孤岛恰好是合法内容"的风险，可以放心一并判定为背景。"""
    ref = _reference_bg_color(arr)
    dist = np.linalg.norm(arr - ref, axis=2)
    bg_like = dist <= threshold
    if open_iterations > 0:
        bg_like = ndimage.binary_opening(bg_like, structure=np.ones((3, 3)), iterations=open_iterations)
    if punch_islands:
        return bg_like
    labels, _ = ndimage.label(bg_like, structure=np.ones((3, 3)))
    border_labels = set(labels[0, :]) | set(labels[-1, :]) | set(labels[:, 0]) | set(labels[:, -1])
    border_labels.discard(0)
    return np.isin(labels, list(border_labels))


def _suppress_spill(arr: np.ndarray, alpha_frac: np.ndarray, ref: np.ndarray) -> np.ndarray:
    """边缘去溢色：设计与背景色之间抗锯齿产生的混合色像素（半透明过渡带），
    按标准抠图公式 observed = alpha*fg + (1-alpha)*bg 反解出 fg，去掉混进
    像素里的背景色分量（品红/灰底边缘常见的"色边"），而不只是调透明度。
    alpha=1（完全前景）时公式退化为恒等，不影响图案内部像素。

    alpha_frac 在 0 附近但非 0 时，(1-alpha)*ref 已经几乎等于 arr 本身，除以
    很小的 alpha_safe 会把两者的微小噪声差值放大上百倍，clip 前产生远超 255
    的溢出值，clip 后表现为彩色噪点（大 edge_band 制造的宽过渡带上曾批量出现）。
    这里对该区间像素直接返回参考色本身（等价于判定为纯背景），不做除法反解，
    从数值上掐断放大源头。"""
    beta = 1.0 - alpha_frac
    alpha_safe = np.clip(alpha_frac, 1e-3, 1.0)
    out = (arr - beta[..., None] * ref) / alpha_safe[..., None]
    out = np.where((alpha_frac < 0.05)[..., None], ref[None, None, :], out)
    return np.clip(out, 0, 255)


def _masked_dilate(mask: np.ndarray, allowed: np.ndarray, iterations: int) -> np.ndarray:
    """只允许在 allowed 为真的像素范围内逐步扩张的膨胀（geodesic dilation）。
    普通 binary_dilation 是"盲膨胀"，只看几何距离，choke/羽化用它扩张时可能
    直接跳过很细的油墨笔画，把笔画包围住的镂空区域（比如字母O内部，颜色和
    背景恰好一样）误判成背景挖穿——本函数强制膨胀每一步都不能越过明显是
    油墨色（远离参考色）的像素，从根上堵住这类"隔墙跳跃"。"""
    if iterations <= 0:
        return mask & allowed
    structure = np.ones((3, 3), dtype=bool)
    result = mask & allowed
    for _ in range(iterations):
        result = ndimage.binary_dilation(result, structure=structure) & allowed
    return result


def _soft_alpha(arr: np.ndarray, bg_region: np.ndarray, threshold: int, ref: np.ndarray,
                 edge_band: float, feather: float, choke: int,
                 punch_wide_islands: bool = False) -> np.ndarray:
    """按每个像素自身颜色到参考色的距离算连续透明度。抗锯齿混色边缘实测常见
    非线性/gamma渲染，无法单靠"observed=alpha*fg+(1-alpha)*bg"公式反解干净
    （解出来的颜色仍偏灰/偏染），所以先对背景连通区域做"choke"（收缩蒙版）：
    把边缘那一圈染色像素也直接划进背景强制全透明，而不是试图把它们的颜色
    算干净——牺牲一两像素的边缘精度，换取零色边。choke和羽化的膨胀都用
    _masked_dilate 限定在"颜色仍接近背景"的范围内传播，不会穿透实心油墨
    笔画去吞掉被笔画包围、恰好和背景同色的镂空区域。

    feather（高斯模糊）实测是色边残留的主因，不是 choke：feather=1.0 时会把
    本该非0即255的硬边界人为抹出一大片中间透明度，这片被抹出来的过渡区再经
    _suppress_spill 反解，因 alpha 估计值本身就不准确，解出的颜色仍带背景色
    残留——把 feather 调到 0.3 之后色边像素数量实测减少了 97%。choke 单独调大
    对色边残留影响很小（实测 3→15 只减少约 10%），feather 才是关键杠杆。

    punch_wide_islands=True 修复另一类独立问题：字母笔画间的窄缝/尖角收敛处，
    wide_allowed（宽阈值）连通域细长，会被 open_iterations 的形态学开运算整段
    擦掉——既进不了 bg_region，面积又不小（无法靠面积阈值跟合法浅色内容区分）。
    真正有区分度的信号是"是否与画布边缘连通"：spot 的品红键色本来就选来"几乎
    不可能出现在真实设计里"，wide_allowed 里任何不连边缘的孤立连通域，不管
    大小，都不会是设计师故意画的大块同色内容（那种情况早该在 punch_islands
    的严格阈值里处理掉），只会是笔画缝隙/尖角处的色渗漏，可以放心并入种子。"""
    dist = np.linalg.norm(arr - ref, axis=2)
    wide_allowed = dist <= (threshold + edge_band)
    seed = bg_region
    if punch_wide_islands:
        labels, n = ndimage.label(wide_allowed, structure=np.ones((3, 3)))
        if n > 0:
            border_labels = set(labels[0, :]) | set(labels[-1, :]) | set(labels[:, 0]) | set(labels[:, -1])
            border_labels.discard(0)
            interior_labels = [l for l in range(1, n + 1) if l not in border_labels]
            seed = bg_region | np.isin(labels, interior_labels)
    bg_core = _masked_dilate(seed, wide_allowed, choke)
    cont_alpha = np.clip((dist - threshold) / max(edge_band, 1e-6), 0.0, 1.0)
    dilate_iters = max(3, int(round(edge_band / 4)) + 1)
    neighborhood = _masked_dilate(bg_core, wide_allowed, dilate_iters)
    alpha_frac = np.where(neighborhood, cont_alpha, 1.0)
    alpha_frac = np.where(bg_core, 0.0, alpha_frac)
    if feather > 0:
        alpha_frac = ndimage.gaussian_filter(alpha_frac, sigma=feather)
        alpha_frac = np.where(bg_core, 0.0, alpha_frac)
    return np.clip(alpha_frac, 0.0, 1.0)


def bg_to_alpha(img: Image.Image, threshold: int = 22, feather: float = 0.3, open_iterations: int = 3,
                 despill: bool = True, edge_band: float = 40.0, choke: int = 6,
                 punch_islands: bool = False, hard_edge: bool = False,
                 punch_wide_islands: bool = False) -> Image.Image:
    arr = np.asarray(img.convert("RGB"), dtype=np.float32)
    ref = _reference_bg_color(arr)
    bg_region = _border_connected_bg_mask(arr, threshold, open_iterations, punch_islands=punch_islands)
    alpha_frac = _soft_alpha(arr, bg_region, threshold, ref, edge_band, feather, choke,
                              punch_wide_islands=punch_wide_islands)

    # 去溢色必须用二值化前的连续 alpha_frac 反解颜色——hard_edge 只二值化最终
    # 导出的 alpha 通道，边界像素在被钉死成"不透明"之前，颜色本身仍要按它当时
    # 的真实透明度去掉背景污染，否则二值化后这些像素会永久跳过去溢色，直接
    # 保留抗锯齿混色留下的浅品红色边（实测放大看文字轮廓一整圈都会显色）。
    rgb = _suppress_spill(arr, alpha_frac, ref) if despill else arr
    if hard_edge:
        alpha_frac = np.where(alpha_frac >= 0.5, 1.0, 0.0)
    alpha = np.clip(alpha_frac * 255.0, 0, 255).astype(np.uint8)
    rgba = np.dstack([rgb.astype(np.uint8), alpha])
    return Image.fromarray(rgba)


def background_fraction(img: Image.Image, threshold: int = 22, open_iterations: int = 3) -> float:
    """与画布边缘连通的背景像素占比。用于粗判：值明显偏低（如 <0.4）说明模型
    很可能没有把印花从服装上分离出来（背景边缘几乎被图案/衣服占满），仅供
    人工质检参考排序，不作为自动判定合格与否的依据。"""
    arr = np.asarray(img.convert("RGB"), dtype=np.float32)
    return float(_border_connected_bg_mask(arr, threshold, open_iterations).mean())


def classical_ambiguous_fraction(img: Image.Image, band: int = 15) -> float:
    """判断一张裁剪后的印花照片是否"干净"到可以完全不走生成模型、直接用本函数
    同款的距离阈值分割拿到抠图结果——典型例子是摄影棚平铺拍摄、打光均匀、无
    褶皱形变的纯色实地图案（如黑T恤配纯白平涂图案）：这类图不需要"把照片修复
    成设计师原始文件"这一步生成式操作，生成模型对着已经很干净的图空转反而会
    引入采样噪声（雾状污渍、尖角色斑）。

    用 Otsu 阈值把灰度直方图分成两簇，再看阈值附近 ±band 灰度级的像素占比——
    这个"模糊地带"占比越低，说明画面越接近纯两色、没有渐变/阴影过渡，越适合
    走纯算法通道；占比高说明是连续调/有褶皱阴影，仍需要生成模型先"拉平"。"""
    gray = np.asarray(img.convert("L"), dtype=np.uint8)
    hist = np.bincount(gray.ravel(), minlength=256).astype(np.float64)
    total = hist.sum()
    sum_all = float(np.dot(np.arange(256), hist))
    sum_bg, w_bg, best_thresh, best_var = 0.0, 0.0, 0, -1.0
    for t in range(256):
        w_bg += hist[t]
        w_fg = total - w_bg
        if w_bg == 0 or w_fg == 0:
            continue
        sum_bg += t * hist[t]
        mean_bg = sum_bg / w_bg
        mean_fg = (sum_all - sum_bg) / w_fg
        var_between = w_bg * w_fg * (mean_bg - mean_fg) ** 2
        if var_between > best_var:
            best_var, best_thresh = var_between, t
    lo, hi = max(0, best_thresh - band), min(256, best_thresh + band)
    return float(hist[lo:hi].sum() / total)


def color_presence_fraction(img: Image.Image, target_rgb, dist: float = 70.0) -> float:
    """图里有多大比例像素接近 target_rgb（RGB 欧氏距离 < dist）。用于生成前判断
    设计本身是否用了某个抠图键色——若用了，把该色当背景键出会连设计一起抠掉
    （spot 分支尤其危险，punch_islands 会吃掉内部同色岛）。据此可换一个设计没
    用到的键色，避免碰撞漏。"""
    arr = np.asarray(img.convert("RGB"), dtype=np.float32)
    t = np.asarray(target_rgb, dtype=np.float32)
    d = np.sqrt(((arr - t) ** 2).sum(axis=2))
    return float((d < dist).mean())


# 每千像素油墨面积对应的连通块数阈值。实测4个样本：This Is My Favorite Tank Top
# (干净黑白无衬线，0.15)、A Roman Walks Into a Bar(干净衬线体，纯色异色布料
# 纹理导致噪声略高，1.12)都应判可信；Pluto Never Forget(做旧字体，5.48)、
# If You Want Our Weapons(雕版插画+文字混合，6.73)都应判不可信——阈值定在两组
# 中间(2.0)。样本量仍偏小，遇到新样本落在阈值附近时应人工复核而非直接信任。
HOLLOW_TRUST_DENSITY_MAX = 2.0


def ink_fragmentation_density(cropped_img: Image.Image) -> float:
    """衡量裁剪后照片里油墨本身的破碎程度：做旧/磨损纹理字体（distressed font）
    会把每个字母的油墨打散成成百上千个互不相连的小碎块，正常干净字体的油墨
    每个字母基本是一整块连通区域。返回值是"油墨连通块数 / 油墨总面积(千像素)"，
    数值越高说明油墨越破碎。

    这个指标用来决定能不能信任"设计内部被油墨包围、不连边缘的同色孤岛 = 该
    镂空的字母洞"这个判断（对应 bg_to_alpha 的 punch_islands 参数）：实测两个
    真实样本——Pluto Never Forget（做旧字体）油墨被打散成 901 个碎块，
    density=7.73，找到的 523 个"孤岛"里最大的也只是星芒图案缝隙，没有一个是
    真正的字母洞；This Is My Favorite Tank Top（干净无衬线字体）油墨只有 24 个
    连通块，density=0.16，41 个孤岛精确对应每个字母的真实开口（F/A/O/R/T/O/P
    等）和坦克履带、炮管缝隙。两者density相差近50倍，是很干净的判别信号。

    在裁剪后的原始照片（尚未过生成模型）上跑，不是在生成结果上跑——用真实
    照片像素判断这批设计的字体类型，而不是猜测生成模型会画成什么样。

    只统计低饱和度（近乎白/黑/灰）像素为"文字油墨候选"：文字类油墨通常是
    无彩色，设计里的彩色图形元素（比如 Pluto 案例里日落配色的条纹图案）饱和度
    高，混进"油墨"统计会大幅稀释密度、抹掉判别信号——实测不排除饱和度时
    Pluto 密度只有 0.78，跟干净字体（0.15）差距被压缩到看不出区分度；排除
    高饱和度像素后密度回到 5.48，判别信号恢复。"""
    arr = np.asarray(cropped_img.convert("RGB"), dtype=np.float32)
    ref = _reference_bg_color(arr)
    dist = np.linalg.norm(arr - ref, axis=2)
    channel_max = arr.max(axis=2)
    channel_min = arr.min(axis=2)
    saturation = np.where(channel_max > 0, (channel_max - channel_min) / np.maximum(channel_max, 1e-6), 0.0)
    ink_mask = (dist > 60.0) & (saturation < 0.25)
    ink_pixels = int(ink_mask.sum())
    if ink_pixels == 0:
        return 0.0
    _, ink_components = ndimage.label(ink_mask, structure=np.ones((3, 3)))
    return ink_components / (ink_pixels / 1000)


def trust_hollow_detection(cropped_img: Image.Image) -> bool:
    """density 低于阈值才信任镂空孤岛检测；密度高（做旧/磨损纹理字体）时源照片
    里"该镂空的洞"和"纹理磨损噪点"在颜色特征上无法区分，一律判不可信——上层
    应因此关闭 punch_islands，保持整体实心，避免把纹理噪点当洞挖穿字母
    （Pluto Never Forget 的教训）。需要镂空效果时留给人工用选区工具处理。"""
    return ink_fragmentation_density(cropped_img) <= HOLLOW_TRUST_DENSITY_MAX


if __name__ == "__main__":
    ap = argparse.ArgumentParser(description="纯色背景 PNG 转透明底")
    ap.add_argument("input")
    ap.add_argument("output")
    ap.add_argument("--threshold", type=int, default=22)
    # feather 默认必须与 bg_to_alpha 签名一致（0.3）：feather 是色边残留的主因
    # （见 _soft_alpha 注释），CLI 曾默认 1.5 与模块默认脱节，单独用命令行跑会踩坑
    ap.add_argument("--feather", type=float, default=0.3)
    ap.add_argument("--edge-band", type=float, default=20.0,
                    help="背景过渡带宽度。白/灰背景用 20；品红键色背景（spot）用 120")
    ap.add_argument("--punch-islands", action="store_true",
                    help="同色孤岛一并判为背景。仅品红键色背景（spot）时启用")
    ap.add_argument("--no-despill", action="store_true", help="关闭边缘去溢色")
    args = ap.parse_args()

    result = bg_to_alpha(Image.open(args.input), threshold=args.threshold, feather=args.feather,
                         despill=not args.no_despill, edge_band=args.edge_band,
                         punch_islands=args.punch_islands)
    result.save(args.output)
    print(f"已保存: {args.output}")
