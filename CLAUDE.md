# PatternLift 印花提取工作台

内部 POD 上新工具:从服装照片提取可直接印刷的透明底印花母版。当前版本 v0.0.1alpha,本地 app 形态(双击启动、数据留本机),后续由后端同学上云——上云是替换实现,不改前后端契约与交互。

本文件是新会话的接续入口,只放"地图 + 现状 + 坑",细节一律看 docs/,不在这里重述。

## 目录地图

- **web/** 前端,纯静态、零构建、零依赖。
  - `index.html` + `js/` + `css/` 是**源码,改这里**。
  - `patternlift.html` 是 `web/build.py` 把 css/js 内联后产出的**单文件,勿手改**;改完源码要跑 `python3 web/build.py` 重新生成。
  - `js/api.js` 是前后端契约(顶部 `USE_MOCK` 开关切 mock / 真实后端)。
- **server/** 本地后端(FastAPI 单进程,进程内直接调 pipeline)。
  - `app.py` 主服务,`APP_VERSION` 是版本号的唯一来源。
  - `launch.py` 桌面入口(起服务并自动开浏览器);`build_pkg.sh` 双架构打包脚本。
- **pipeline/** Gemini 提取管线,`run_extract_one` 是进程内入口。
- **docs/** 权威文档,见下节。
- **eval/** 早期模型评测脚本与结果(0708 那批),非生产路径。
- 产物目录 `build/`、`dist/`、`dist_local/` 及 `*.zip` 均已 gitignore,可随时重建,不进仓库。

## 权威文档(细节看这里)

五份文档各对应一份飞书文档(链接见需求文档.md 附录):

- `docs/需求文档.md` —— 产品需求(PRD)。
- `docs/技术文档.md` —— 管线逐环节原理、参数速查、成本口径。
- `docs/评测文档.md` —— 模型选型与 SBS 评测。
- `docs/prompt-印花提取.md` —— 提取提示词全文。
- `docs/尺码适配公式.md` —— 分码换算的权威档。
- `docs/印花提取流程图.excalidraw` + `docs/流程图.png` —— 业务流程图。

## 管线速览

上传 → 裁剪(detect_bbox) → 分类(classify_print) → 分流 → 抠图 → 自动质检(vlm_qc) → 运营复核 → 导出。

- 裁剪、分类、质检都由 gemini-2.5-flash 承担(看图返回结构化 JSON)。
- 生成用图生图模型:nano2 = gemini-3.1-flash-image、pro = gemini-3-pro-image,默认 pro 走 4K、nano2 走 2K。
- 分流:spot 专色且色块足够干净的走 CV 纯算法通道(纯算法抠图,跳过生成模型和自动质检,零额度、无生成噪声),其余走生成通道。
- 自动质检 QC_SAMPLES=4,任一次命中即判不合格(取并集,不是多数投票);不过就自动重生成,最多 2 次。
- CV 通道不跑自动质检,但它和生成结果一样,最终都要过**运营复核**(所有图都要人工过一遍)。

## 运行与构建

- 桌面本机用:`python3 server/launch.py`(自动开浏览器)。
- 内网联调:`bash server/run.sh`(监听 0.0.0.0:8799;加 `PL_FAKE_PIPELINE=1` 走假提取,不烧额度)。
- 只调前端:`cd web && python3 -m http.server`,并把 `api.js` 的 `USE_MOCK` 设为 true。
- 打包(本地):`bash server/build_pkg.sh` 打当前架构;M 芯片上打 Intel 包要 `arch -x86_64 env PY=<x86_64 的 python> bash server/build_pkg.sh`。完整步骤与坑见 `server/PACKAGING.md`。
- 打包(推荐,CI):推一个 `v` 开头的 tag,`.github/workflows/build.yml` 会用 macOS runner 原生打两个架构的包并挂到同名 GitHub Release;免掉本地交叉编译。仍是 ad-hoc 签名,下载后需 `xattr -dr com.apple.quarantine` 放行。

## 当前状态

- 已完成:模型评测、交互方案定稿、首批 13 图生产调试、本地 app 打包与真机验收。
- 待排:质检算法全量入库、前后端联调、上云上线。
- 待决策:登录方案、分码公式 k 值(暂取 0.35,需拿实物确认)、本地 app 是否走 Apple 签名与公证。

## 已知技术债与坑

- 用户定的"先出图、后统一修"待办:冲孔入库、白墨镂空歧义、品红残留、OCR 闸门。
- 改前端务必分清 `index.html`(源) 与 `patternlift.html`(构建产物),别改错文件。

## 协作约定

- 中文一律用全角标点,不写电报体,动词写完整。
- git 提交信息不加 `Co-Authored-By` 尾注、不用"快照"这类 AI 腔,写平实的项目描述。
- push、打 tag、发版、删文件这类对外或不可逆的操作,先列出改动点等确认后再执行。
- 源码托管在私有仓 github.com/zdyya/PatternLift。
