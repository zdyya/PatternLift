# PatternLift 本地版打包指南

目标：把 前端 + 后端 + 提取 pipeline 打成内部可分发的本地 app，离线可用、不上 web、用户机无需装 Python。合规/安全考虑下的过渡形态，后续再由后端同学上云。

## 现在就能用（不打包，主机自跑）

主机已有 Python 和 pipeline 依赖时，一条命令即用：

```bash
python3 server/launch.py     # 起本地服务并自动打开浏览器
```

真实提取需已配置 Gemini API Key（与 pipeline 现用的一致）。仅联调界面不烧额度用假提取：

```bash
PL_FAKE_PIPELINE=1 python3 server/launch.py
```

这一步已可交给内部会用命令行的同事。要做成"双击即用、无需 Python"的分发包，继续下面。

## 方案 A：PyInstaller 冻结（推荐，最轻，无需 Node）

产物是一个自带 Python 运行时的可执行程序，双击启动服务并打开浏览器。打包命令已固化成脚本
`server/build_pkg.sh`（含全部 hidden-import / collect-all，产物按架构命名并自动压 zip），别再手敲。

### 打 M 芯片（arm64）包 —— 在 Apple Silicon 上原生跑

```bash
pip3 install pyinstaller
cd /Users/jimmy/VScode/Work/POD
bash server/build_pkg.sh
# 产物：dist/PatternLift-arm64/（onedir，内含可执行 PatternLift）+ dist/PatternLift-arm64.zip
```

### 打 Intel（x86_64）包 —— PyInstaller 不能交叉编译，须在 x86_64 解释器下打

Apple Silicon 上要借 Rosetta 跑一套 x86_64 的 Python 环境（依赖轮子也必须是 x86_64）：

```bash
# 1) 一次性装 Rosetta（需管理员）
softwareupdate --install-rosetta --agree-to-license

# 2) 建 x86_64 venv 并装齐 x86_64 依赖
arch -x86_64 /usr/bin/python3 -m venv /tmp/pl-x86
arch -x86_64 /tmp/pl-x86/bin/pip install --upgrade pip
arch -x86_64 /tmp/pl-x86/bin/pip install pyinstaller fastapi "uvicorn[standard]" \
  python-multipart pillow numpy scipy google-genai requests \
  "cryptography==42.0.8"   # 必须钉；默认新版(49) x86_64 wheel 在 Rosetta 下 dlopen 报 _BIO_ADDR_free 找不到

# 3) 整个打包必须在 arch -x86_64 下跑（否则 venv 的 python 仍以 arm64 启动，
#    会把 x86_64 的 .so 塞进 arm64 目标而报 IncompatibleBinaryArchError）
cd /Users/jimmy/VScode/Work/POD
arch -x86_64 env PY=/tmp/pl-x86/bin/python bash server/build_pkg.sh
# 产物：dist/PatternLift-x86_64/ + dist/PatternLift-x86_64.zip
```

Intel 包只能在装了 Rosetta 的机器上打；纯 arm64 机器（未装 Rosetta）`arch -x86_64` 会报 “Bad CPU type”。

打包必踩、需逐一处理的点（都是这类 Python 冻结的常规坑）：

1. **资源路径**：`app.py` 现在按 `__file__` 推 `WEB_DIR`/`PIPELINE_DIR`，冻结后要改为读 `sys._MEIPASS`（launch.py 已用该变量做 BASE，app.py 侧需同步：`BASE = Path(getattr(sys,'_MEIPASS', PROJECT_DIR))` 再拼 web/pipeline）。
2. **裸导入**：pipeline 内部 `import qc/transparency/...` 已通过 `--hidden-import` 显式带上；漏了会在提取时报 ModuleNotFoundError。
3. **prompt 与 Key**：`extract.py` 的 `load_prompt()` 读 prompt 文件、`load_api_key()` 读 Key。prompt 用 `--add-data` 打进去；**Key 不要打进包**（会分发给每台机器），改为首次运行让用户在「设置」里填、存到用户目录（如 `~/.patternlift/config.json`）。
4. **数据目录**：`server/data/`（任务/产物）冻结后要落到用户可写目录（`~/.patternlift/data`），不能写进只读的 app 包内。
5. **体积与首启**：onedir 数百 MB（numpy/PIL/genai 所致），首次启动稍慢，正常。
6. **签名/公证**：分发给他人要过 macOS Gatekeeper，需 Apple 开发者签名+公证（沿用 SkyArt 的签名流程）。

## 方案 B：Electron 套壳（要"独立窗口原生 app 感"时）

复用 SkyArt 的打包 muscle：Electron 主进程启动 PyInstaller 冻结的后端（方案 A 的产物），窗口指向 `http://127.0.0.1:<port>`。多一层壳、体积更大，但有独立图标/窗口/菜单。注意 SkyArt 踩过的坑：覆盖安装时旧后端进程占端口（退出前务必 kill 旧进程）。

选择建议：内部工具优先方案 A（浏览器里跑，导出用的 File System Access API 在 Chrome/Edge 原生支持）；只有明确要原生窗口体验再上方案 B。

## 待办（打包前需在代码里补的）

- [x] `app.py`：资源路径（`web`/`pipeline`）读 `sys._MEIPASS`；数据/配置落用户目录 `~/.patternlift/`（可用 `PL_HOME` 覆盖）。已 boot-test 通过。
- [x] 「设置」页支持填 Gemini Key，存 `~/.patternlift/config.json`（不进 settings.json、不随包分发）；`extract.load_api_key()` 优先级 = 环境变量 → 用户配置 → 开发态 `eval/.env`。已验证 masked 显示与 env 注入。
- [ ] 冻结后端一次（跑上面的 PyInstaller 命令），在干净机器上跑通「上传→提取→质检→修补→交付库导出」再分发
- [ ] macOS 分发需签名 + 公证（沿用 SkyArt 流程）

说明：以上代码改动仅影响冻结/分发路径，开发态 `python3 server/launch.py` 行为不变（找不到用户配置 Key 时仍回落 `eval/.env`）。
