#!/usr/bin/env python3
"""按前端同一套规则(工艺可印区上限、最小0.2cm、DPI 72-400、允许旋转)+ 尺码适配公式，
校验 POD 订单各设计的 300dpi 交付母版是否符合要求。
工艺(直喷/烫画)从 design_data.json 读取；缺失的按两种工艺都试。
用法: python3 check_print_compliance.py [订单根目录]"""
import json, glob, os, subprocess, sys

# ---- 规则与公式(对齐 web/js/app.js) ----
CM_MIN, DPI_MIN, DPI_MAX = 0.2, 72, 400
BASE_CHEST, K = 122, 0.35                       # XL 基准
CHEST = {'S': 92, 'M': 102, 'L': 112, 'XL': 122, '2XL': 132, '3XL': 142,
         '4XL': 152, '5XL': 162}
CRAFT = {                                        # envW/H = XL 基准框, maxW/H = 平台上限
    '直喷': dict(envW=40, envH=53, maxW=45, maxH=58),
    '烫画': dict(envW=38, envH=58, maxW=40, maxH=58),
}
ROOT = sys.argv[1] if len(sys.argv) > 1 else "/Users/jimmy/Desktop/POD_orders"
JSON = "/private/tmp/claude-501/-Users-jimmy-VScode-Work/88145ed7-fdd5-4c58-bed5-8c1afad7c333/scratchpad/design_data.json"


def dpi_cm(px, dpi=300):
    return px / dpi * 2.54


def fits(w, h, c):                               # 允许旋转:长短边分别比上限
    lo, hi = sorted([w, h])
    llo, lhi = sorted([c['maxW'], c['maxH']])
    if lo < CM_MIN or hi < CM_MIN:
        return False, '低于0.2cm'
    if lo > llo + 1e-6 or hi > lhi + 1e-6:
        return False, '超%dx%d' % (c['maxW'], c['maxH'])
    return True, ''


def grade(aw, ah, size, c):                      # 公式推算目标印花尺寸(cm)
    sL = min(c['envW'] / aw, c['envH'] / ah)     # L(其实XL)基准:设计比例套框
    w, h = aw * sL, ah * sL
    f = 1 + K * (CHEST[size] - BASE_CHEST) / BASE_CHEST
    w, h = w * f, h * f
    cs = min(1, c['maxW'] / w, c['maxH'] / h)    # 超上限按自身比例封顶
    return w * cs, h * cs, cs < 1


def px(p):
    o = subprocess.run(['sips', '-g', 'pixelWidth', '-g', 'pixelHeight', p],
                       capture_output=True, text=True).stdout
    w = h = 0
    for ln in o.splitlines():
        if 'pixelWidth' in ln:
            w = int(ln.split(':')[1])
        if 'pixelHeight' in ln:
            h = int(ln.split(':')[1])
    return w, h


def main():
    method = {d['name']: d.get('method') for d in json.load(open(JSON))}
    files = sorted(glob.glob(os.path.join(ROOT, '*/*300dpi*.png')))
    hdr = ('%-26s%-5s%-6s%-12s%-13s%-14s%-11s%-5s%-5s'
           % ('设计', '尺码', '工艺', 'px', '@300dpi', '公式目标cm', '公式@px', '平台', 'DPI'))
    print(hdr)
    print('-' * 100)
    bad = []
    for f in files:
        base = os.path.basename(f).replace('_300dpi.png', '')
        design, size = base.rsplit('_', 1)
        design = design.replace('_', ' ')
        w, h = px(f)
        m = method.get(design)
        crafts = [m] if m else ['直喷', '烫画']
        cmw, cmh = dpi_cm(w), dpi_cm(h)
        for cn in crafts:
            c = CRAFT[cn]
            gw, gh, capped = grade(w, h, size, c)
            eff = max(w, h) / (max(gw, gh) / 2.54)     # 按公式目标尺寸印，本文件的实际DPI
            ok_p, why = fits(cmw, cmh, c)              # 300dpi下物理尺寸是否超可印区
            ok_d = DPI_MIN <= eff <= DPI_MAX
            tag = cn + ('' if m else '?')
            gtxt = '%.1fx%.1f%s' % (gw, gh, '封' if capped else '')
            print('%-26s%-5s%-6s%-12s%-13s%-14s%-11.0f%-5s%-5s'
                  % (design, size, tag, '%dx%d' % (w, h), '%.1fx%.1f' % (cmw, cmh),
                     gtxt, eff, 'OK' if ok_p else 'X', 'OK' if ok_d else 'X'))
            if not ok_p or not ok_d:
                bad.append((design, size, cn, why, '%.0fdpi' % eff if not ok_d else ''))
    print('-' * 100)
    print('\n不符合要求:')
    if not bad:
        print('  (按各自 300dpi 出图) 无超可印区；但见下方 DPI 提示')
    for b in bad:
        reason = ' / '.join(x for x in (b[3], b[4]) if x)
        print('  %s %s(%s): %s' % (b[0], b[1], b[2], reason))


if __name__ == '__main__':
    main()
