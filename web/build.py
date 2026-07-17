#!/usr/bin/env python3
"""把 css/*.css + js/*.js 内联进 index.html，产出单文件 patternlift.html（可直接分享/演示）。
用法：python3 build.py  （在 web/ 目录下运行）"""
import pathlib
import sys

ROOT = pathlib.Path(__file__).parent

# 顺序即加载顺序：api → patch → fitpreview → app
JS = ['js/api.js', 'js/patch.js', 'js/fitpreview.js', 'js/app.js']
CSS = 'css/app.css'
OUT = 'patternlift.html'

html = (ROOT / 'index.html').read_text(encoding='utf-8')
css = (ROOT / CSS).read_text(encoding='utf-8')

html = html.replace(f'<link rel="stylesheet" href="{CSS}">', f'<style>\n{css}\n</style>')

src_block = '\n'.join(f'<script src="{p}"></script>' for p in JS)
inline_block = '\n'.join(f'<script>\n{(ROOT / p).read_text(encoding="utf-8")}\n</script>' for p in JS)
html = html.replace(src_block, inline_block)

if 'href="css/' in html or 'src="js/' in html:
    sys.exit('构建失败：仍有未内联的外部引用')

(ROOT / OUT).write_text(html, encoding='utf-8')
print(f'built {OUT} · {len(html)} bytes')
