#!/usr/bin/env bash
# PatternLift 本地版打包脚本（PyInstaller onedir）
# 用法：
#   bash server/build_pkg.sh              # 为当前 CPU 架构打包（M 芯片上得 arm64）
#   arch -x86_64 bash server/build_pkg.sh # 在 M 芯片上借 Rosetta 打 Intel(x86_64) 包
#                                         # 前提：已装 Rosetta，且当前 python 环境是 x86_64 且装齐依赖
# 产物：dist/PatternLift-<arch>/PatternLift（onedir），并压成 dist/PatternLift-<arch>.zip
set -euo pipefail

cd "$(dirname "$0")/.."               # 切到项目根
PY="${PY:-python3}"                   # 可用 PY=/path/to/x86_64/python 覆盖，打 Intel 包
# 目标架构以“实际用的解释器”为准（x86_64 python 打出 x86_64 包，arm64 python 打 arm64 包）
ARCH="$("${PY}" -c 'import platform;print(platform.machine())')"
case "$ARCH" in
  arm64)  LABEL="mac-m";;            # Apple Silicon（M 系列）
  x86_64) LABEL="mac-intel";;        # Intel
  *)      LABEL="$ARCH";;
esac
# 版本号单一来源：从 server/app.py 的 APP_VERSION 读，可用 VER 覆盖
VER="${VER:-$(grep -oE 'APP_VERSION *= *"[^"]+"' server/app.py | sed -E 's/.*"([^"]+)".*/\1/')}"
VER="${VER:-v0.0.0}"
NAME="PatternLift"
OUT="${NAME}-${VER}-${LABEL}"

echo "==> 用解释器 ${PY}（${ARCH} → ${LABEL}，版本 ${VER}）打包 ${NAME}"

rm -rf "build/${OUT}" "dist/${OUT}"

# pipeline/ 目录里混着 outputs/（运行时产物，开发过程中积累的真实测试图，.gitignore
# 排除但硬盘上仍有~150MB）和 sheet_assets/（另一批~95MB的开发期素材，同样gitignore
# 排除）——直接 --add-data "pipeline:pipeline" 会把整个目录树原样拷进包，不看
# .gitignore，这两个从没打算随包分发的目录就混进去了，实测占了包体积快一半。
# 改成只拷贝 pipeline/ 顶层的 .py 源码到一个干净的临时目录再打包，规避这个问题。
PIPELINE_STAGE="$(mktemp -d)/pipeline"
mkdir -p "${PIPELINE_STAGE}"
cp pipeline/*.py "${PIPELINE_STAGE}/"
trap 'rm -rf "$(dirname "${PIPELINE_STAGE}")"' EXIT

"${PY}" -m PyInstaller --noconfirm --clean \
  --name "${OUT}" \
  --distpath dist --workpath "build" \
  --add-data "web:web" \
  --add-data "${PIPELINE_STAGE}:pipeline" \
  --add-data "docs/prompt-印花提取.md:docs" \
  --hidden-import extract --hidden-import transparency --hidden-import qc \
  --hidden-import checkerboard_preview --hidden-import wavespeed_client \
  --hidden-import cost_ledger --hidden-import pricing --hidden-import rematte \
  --hidden-import multipart \
  --collect-all google.genai --collect-all PIL --collect-all numpy \
  --collect-all scipy.ndimage \
  server/launch.py

# onedir 产物目录名 = OUT；内部可执行文件重命名回 PatternLift，分发更直观
BIN_DIR="dist/${OUT}"
if [ -f "${BIN_DIR}/${OUT}" ]; then mv "${BIN_DIR}/${OUT}" "${BIN_DIR}/${NAME}"; fi

# Ad-hoc 签名：给包内所有 Mach-O(.so/.dylib/Python3 运行时)盖签名，主程序最后签。
# 目的是把 Gatekeeper 对未签名 dylib 的“逐个弹窗”降为整包一次放行（非公证，换机器仍需点一次“仍要打开”）。
echo "==> Ad-hoc 签名 ${BIN_DIR}"
find "${BIN_DIR}/_internal" -type f \( -name "*.so" -o -name "*.dylib" \) \
  -exec codesign --force --sign - --timestamp=none {} + 2>/dev/null || true
[ -f "${BIN_DIR}/_internal/Python3" ] && codesign --force --sign - --timestamp=none "${BIN_DIR}/_internal/Python3"
codesign --force --sign - --timestamp=none "${BIN_DIR}/${NAME}"   # 主程序最后签
codesign --verify --verbose=1 "${BIN_DIR}/${NAME}" && echo "   主程序签名校验通过"

echo "==> 压缩 dist/${OUT}.zip"
( cd dist && rm -f "${OUT}.zip" && zip -qr "${OUT}.zip" "${OUT}" )

echo "==> 完成：dist/${OUT}/  与  dist/${OUT}.zip"
file "${BIN_DIR}/${NAME}"
