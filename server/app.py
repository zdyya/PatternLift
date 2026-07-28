"""PatternLift 本地胶水后端

把已做好的静态前端（web/）与现有提取 pipeline（pipeline/）接起来，实现 web/js/api.js
定义的接口契约，供内部在一台机器上跑起来即用。团队用浏览器访问本机或内网 IP 即可。

设计取向：
- 这是「过渡期本地后端」，不是最终生产后端。它把 api.js 契约做成参考实现，
  后续后端同学照同一份契约用生产栈重写（鉴权 / 多用户 / 云存储 / 部署）。
- v1 只做手动流：上传 → 提取 → 质检 → 修补 → 交付库 → 导出。
  预售 webhook / 多用户隔离 / credits 计费 / 登录 均缓做（见 README）。
- 提取进程内调用 pipeline（extract.run_extract_one），可被 PyInstaller 冻结，不依赖 subprocess/python。

运行：见 server/README.md（uvicorn app:app）。
环境变量 PL_FAKE_PIPELINE=1 时用假提取（复制原图+alpha），不烧模型额度，便于验收前端联调。
"""
from __future__ import annotations

import io
import json
import os
import secrets
import shutil
import subprocess
import sys
import threading
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from pathlib import Path
from typing import Optional

from fastapi import FastAPI, UploadFile, File, Form, HTTPException, Body, Request
from fastapi.responses import HTMLResponse, FileResponse, JSONResponse, RedirectResponse
from fastapi.staticfiles import StaticFiles

# ---------- 路径 ----------
SERVER_DIR = Path(__file__).resolve().parent
PROJECT_DIR = SERVER_DIR.parent
# 只读资源(前端/pipeline/prompt):冻结(PyInstaller)后解包到 sys._MEIPASS,开发态用项目根
RES_DIR = Path(getattr(sys, "_MEIPASS", str(PROJECT_DIR)))
WEB_DIR = RES_DIR / "web"
PIPELINE_DIR = RES_DIR / "pipeline"
# 可写数据(任务/产物/配置):必须落用户目录,不能写进只读 app 包
USER_DIR = Path(os.environ.get("PL_HOME") or (Path.home() / ".patternlift"))
DATA_DIR = USER_DIR / "data"
CONFIG_JSON = USER_DIR / "config.json"
UPLOAD_DIR = DATA_DIR / "uploads"
OUTPUT_DIR = DATA_DIR / "outputs"
TASKS_JSON = DATA_DIR / "tasks.json"
SETTINGS_JSON = DATA_DIR / "settings.json"
for d in (UPLOAD_DIR, OUTPUT_DIR):
    d.mkdir(parents=True, exist_ok=True)

# pipeline 是脚本式模块（内部用裸导入 import qc/transparency/...），
# 需把 pipeline/ 目录本身放上 sys.path，按裸模块名导入；打包后同样成立。
for p in (str(RES_DIR), str(PIPELINE_DIR)):
    if p not in sys.path:
        sys.path.insert(0, p)


def _load_config() -> dict:
    if CONFIG_JSON.exists():
        try:
            return json.loads(CONFIG_JSON.read_text("utf-8"))
        except Exception:
            pass
    return {}


def _save_config(cfg: dict):
    CONFIG_JSON.parent.mkdir(parents=True, exist_ok=True)
    CONFIG_JSON.write_text(json.dumps(cfg, ensure_ascii=False, indent=2), "utf-8")


# 启动时把用户配置里的 Key 注入环境,供 pipeline 的 load_api_key() 读取
_cfg_key = (_load_config().get("gemini_api_key") or "").strip()
if _cfg_key and not os.environ.get("GEMINI_API_KEY"):
    os.environ["GEMINI_API_KEY"] = _cfg_key

FAKE = os.environ.get("PL_FAKE_PIPELINE") == "1"

# ---------- 输出分辨率（模型生成端原生像素，走 REST imageConfig.imageSize）----------
# 这是「模型出多少像素」，与导出阶段的「目标精度 DPI」是两回事：前者定源像素上限，
# 后者把母版缩放到印刷尺寸。默认 4K（直出拉满，不接超分）。
RESOLUTIONS = [
    {"id": "1K", "name": "1K", "px": 1024, "desc": "~1024px · 最省，仅小图/预览"},
    {"id": "2K", "name": "2K", "px": 2048, "desc": "~2048px · 均衡"},
    {"id": "4K", "name": "4K", "px": 4096, "desc": "~4096px · 最大，大幅印花首选"},
]
RES_IDS = [r["id"] for r in RESOLUTIONS]
DEFAULT_RES = "4K"

# ---------- 模型清单（只暴露 pipeline 真支持、当前在用的）----------
# model_id 供前端展示与回传；key 映射到 extract.py --model 的取值。
# 两个 Gemini 模型都支持 1K/2K/4K，故 resolutions 挂同一套；将来模型档位不同只改这里。
MODELS = [
    {"id": "google/nano-banana-pro/edit", "key": "pro", "name": "Nano Banana Pro",
     "desc": "精度均衡，多数场景首选", "eta_s": 40, "cost_usd": 0.126, "credits": 2, "recommended": True,
     "resolutions": RES_IDS, "default_res": "4K"},
    {"id": "google/nano-banana-2/edit", "key": "nano2", "name": "Nano Banana 2",
     "desc": "速度更快，图形类印花优先", "eta_s": 32, "cost_usd": 0.06, "credits": 1, "recommended": False,
     "resolutions": RES_IDS, "default_res": "2K"},
]
MODEL_BY_ID = {m["id"]: m for m in MODELS}


def _gen_price_usd(key, res):
    """按官方分辨率单价取生成成本(USD),口径与 pricing.IMAGE_GEN_PRICE_USD 一致。
    惰性引 pricing(pipeline 已在 sys.path);缺档兜底 4K,再兜底 0。"""
    try:
        from pricing import IMAGE_GEN_PRICE_USD
        tiers = IMAGE_GEN_PRICE_USD.get(key, {})
        return round(tiers.get(res) or tiers.get("4K") or 0.0, 4)
    except Exception:
        return 0.0

# ---------- 内存任务表 + 落盘 ----------
_lock = threading.Lock()
TASKS: dict[str, dict] = {}
_executor = ThreadPoolExecutor(max_workers=2)


def _now() -> str:
    return datetime.now().strftime("%m-%d %H:%M")


def _load():
    global TASKS
    if TASKS_JSON.exists():
        try:
            TASKS = {t["id"]: t for t in json.loads(TASKS_JSON.read_text("utf-8"))}
        except Exception:
            TASKS = {}


def _save():
    tmp = TASKS_JSON.with_suffix(".tmp")
    tmp.write_text(json.dumps(list(TASKS.values()), ensure_ascii=False, indent=2), "utf-8")
    tmp.replace(TASKS_JSON)


def _public(t: dict) -> dict:
    """剔除内部字段（下划线开头）后返回给前端。"""
    return {k: v for k, v in t.items() if not k.startswith("_")}


def _log_extraction(entry: dict):
    """把每次提取的分类/结果关键字段追加到用户目录 extractions.jsonl，方便事后排查。"""
    try:
        with (DATA_DIR / "extractions.jsonl").open("a", encoding="utf-8") as f:
            f.write(json.dumps({"at": _now(), **entry}, ensure_ascii=False) + "\n")
    except Exception:
        pass


_load()

DEFAULT_SETTINGS = {"default_model_id": MODELS[0]["id"], "notify": True,
                    "auto_retry": True, "default_bg": "transparent"}


def _settings() -> dict:
    if SETTINGS_JSON.exists():
        try:
            return {**DEFAULT_SETTINGS, **json.loads(SETTINGS_JSON.read_text("utf-8"))}
        except Exception:
            pass
    return dict(DEFAULT_SETTINGS)


def _real_cost_usd(out_dir: Path, stem: str) -> float:
    """读 pipeline 落盘的 {stem}__cost.json（cost_ledger.persist 写的），拿真实花费。
    FAKE 模式或还没跑到任何真实API调用就失败时文件不存在，返回0（跟"不烧模型额度"
    的假提取语义一致）。"""
    try:
        from cost_ledger import read_persisted
        return read_persisted(out_dir, stem)
    except Exception:
        return 0.0


# ---------- 提取执行 ----------
def _run_pipeline(task_id: str):
    with _lock:
        t = TASKS.get(task_id)
        if not t or t["status"] == "canceled":
            return
        t.update(status="processing", progress=0.15, stage="边界定位 · 裁剪")
        _save()
        model_key = t["_model_key"]
        route = t.get("_route", "auto")
        image_size = t.get("_image_size") or DEFAULT_RES
        # 生成结果自动质检重试(检出衣料残留/ghosting/违规风格化则换一次生成，最多默认次数)；
        # 设置里「自动质检重试」关掉则只生成一次。
        qc_retries = None if _settings().get("auto_retry", True) else 0
        src = Path(t["_src_path"])

    out_dir = OUTPUT_DIR / task_id
    out_dir.mkdir(parents=True, exist_ok=True)
    in_dir = out_dir / "in"
    in_dir.mkdir(exist_ok=True)
    staged = in_dir / f"{task_id}{src.suffix.lower()}"
    if not staged.exists():
        shutil.copy(src, staged)
    stem = staged.stem

    t0 = datetime.now()
    try:
        if FAKE:
            _fake_extract(staged, out_dir, stem, model_key)
        else:
            with _lock:
                TASKS[task_id].update(progress=0.4, stage="模型生成中")
                _save()
            from extract import run_extract_one
            run_extract_one(str(staged), out_dir, model_key, image_size=image_size, qc_retries=qc_retries,
                            route_override=(None if route == "auto" else route))

        # 收集产物：优先透明母版，其次纯算法通道产物
        result = out_dir / f"{stem}__{model_key}_transparent.png"
        if not result.exists():
            classical = out_dir / f"{stem}__classical_transparent.png"
            if classical.exists():
                result = classical
        if not result.exists():
            raise RuntimeError("pipeline 未产出透明母版（可能裁剪失败或生成异常，见日志）")

        # 棋盘格预览（进程内）
        preview = out_dir / f"{stem}__preview.png"
        try:
            from checkerboard_preview import make_preview
            make_preview(str(result), str(preview))
        except Exception:
            preview = result

        from PIL import Image
        with Image.open(result) as im:
            w, h = im.size

        # 分类产物(供人工核对):内容描述 / 风格 / 通道 / 抠图键色。FAKE 模式无此文件。
        meta = {"pattern_description": "", "style": None, "route": None, "key_name": None}
        pjson = {}
        try:
            pj = out_dir / f"{stem}__params.json"
            if pj.exists():
                pjson = json.loads(pj.read_text("utf-8"))
                meta = {"pattern_description": pjson.get("pattern_description") or "",
                        "style": pjson.get("style"),
                        "route": "cv" if pjson.get("classical_route") else "vlm",
                        "key_name": pjson.get("key_name")}
        except Exception:
            pass

        # 透传"静默降级"原因到 UI：定位/分类失败时 pipeline 不硬失败（仍出图兜底），
        # 但把原因（params.json 里的 bbox_error / 分类错误）显式挂到任务上，避免出现
        # "结果是整件衣服却不知道为什么"。用户明确要求报错可见、能直接看到问题所在。
        warns = []
        if pjson.get("bbox_error"):
            warns.append(f"定位失败，已用整图提取(效果可能打折)：{pjson['bbox_error']}")
        if pjson.get("分类错误"):
            warns.append(f"风格分类失败，按默认(continuous/非浅色)处理：{pjson['分类错误']}")
        warning = "；".join(warns)

        dur = round((datetime.now() - t0).total_seconds(), 1)
        real_cost = _real_cost_usd(out_dir, stem)
        with _lock:
            t = TASKS.get(task_id)
            if not t or t["status"] == "canceled":
                return
            t.update(status="done", qc="pending", progress=1.0, stage="完成",
                     completed_at=_now(), duration_s=dur,
                     width=w, height=h, warning=warning,
                     result_url=f"/files/{task_id}/{result.name}",
                     thumb_url=f"/files/{task_id}/{(preview if preview.exists() else result).name}",
                     # cost_usd 原来是建任务时按模型挂的固定估价（不分辨率、不算QC/重试），
                     # 这里改成 pipeline 实际调用累计出来的真实花费，两者口径统一。
                     cost_usd=real_cost, real_cost_usd=real_cost,
                     **meta)
            _save()
        _log_extraction({"id": task_id, "file": t.get("file_name"), "status": "done",
                         "model": t.get("model_name"), "resolution": t.get("resolution"),
                         "style": meta["style"], "route": meta["route"], "key": meta["key_name"],
                         "light_ink": pjson.get("light_ink"), "bg": pjson.get("背景色标签"),
                         "key_conflict": pjson.get("key_conflict_frac"),
                         "size": f"{w}x{h}", "dur_s": dur, "cost_usd": real_cost,
                         "desc": meta["pattern_description"]})
    except Exception as e:
        # cost_usd 维持产品约定的"失败不扣额度"=0；real_cost_usd 单独记录本次失败前
        # （含内部重试）已经真实发生、Google那边已经计费的花费，两个字段故意不是同一个值。
        real_cost = _real_cost_usd(out_dir, stem)
        with _lock:
            t = TASKS.get(task_id)
            if t:
                t.update(status="failed", error=f"{e}", cost_usd=0, real_cost_usd=real_cost)
                _save()
        _log_extraction({"id": task_id, "status": "failed", "error": f"{e}", "real_cost_usd": real_cost})


def _fake_extract(staged: Path, out_dir: Path, stem: str, model_key: str):
    """假提取：给原图套一个居中透明边，产出与真 pipeline 同名的母版，便于联调。"""
    from PIL import Image
    im = Image.open(staged).convert("RGBA")
    px = im.load()
    w, h = im.size
    for y in range(h):
        for x in range(w):
            if x < w * 0.06 or x > w * 0.94 or y < h * 0.06 or y > h * 0.94:
                r, g, b, _ = px[x, y]
                px[x, y] = (r, g, b, 0)
    im.save(out_dir / f"{stem}__{model_key}_transparent.png")


# ---------- FastAPI ----------
APP_VERSION = "v0.0.6alpha"
app = FastAPI(title=f"PatternLift 本地后端 {APP_VERSION}")
API = "/api/v1"


# ---------- 登录鉴权（固定账密 + 会话 Cookie）----------
# 账密默认 admin / Power_0，可用环境变量 PL_LOGIN_USER / PL_LOGIN_PASS 覆盖；
# 会话存内存，服务重启后需重新登录（本地/单机场景够用）。
LOGIN_USER = os.environ.get("PL_LOGIN_USER", "admin")
LOGIN_PASS = os.environ.get("PL_LOGIN_PASS", "Power_0")
SESSION_COOKIE = "pl_session"
SESSION_TTL = 7 * 86400            # 会话有效期（秒）
SESSIONS: dict[str, float] = {}    # token -> 过期时间戳
_AUTH_PUBLIC = {"/login", API + "/login", "/favicon.ico", "/healthz"}

# 登录限速（按来源 IP，防暴力破解）：窗口内失败达上限即锁定一段时间。
# 按 IP 而非按账号——账号只有一个共享的，按账号锁会被人恶意锁死、把自己也关外面。
LOGIN_WINDOW = 300        # 统计窗口（秒）
LOGIN_MAX_FAILS = 8       # 窗口内允许的失败次数
LOGIN_LOCK = 300          # 触顶后锁定（秒）
_login_fails: dict[str, dict] = {}   # ip -> {"ts":[失败时间...], "until":锁定到}


def _client_ip(request: Request) -> str:
    # 取最终来源 IP 用于限速。是否根据 X-Forwarded-For 改写 client 交给启动层的 uvicorn
    # proxy_headers 决定：本地/直连默认关闭（不信任 XFF，防伪造绕过限速）；部署在可信反代后
    # 由 PL_TRUST_XFF=1 打开并限定可信代理 IP。这里只取 uvicorn 定好的最终 client。
    return request.client.host if request.client else "?"


def _login_locked(ip: str) -> float:
    """返回该 IP 剩余锁定秒数，0 表示未锁。"""
    rec = _login_fails.get(ip)
    if not rec:
        return 0
    left = rec.get("until", 0) - time.time()
    return left if left > 0 else 0


def _login_fail(ip: str):
    now = time.time()
    rec = _login_fails.setdefault(ip, {"ts": [], "until": 0})
    rec["ts"] = [t for t in rec["ts"] if now - t < LOGIN_WINDOW]
    rec["ts"].append(now)
    if len(rec["ts"]) >= LOGIN_MAX_FAILS:
        rec["until"] = now + LOGIN_LOCK
        rec["ts"] = []


def _prune_sessions():
    now = time.time()
    for t in [t for t, e in SESSIONS.items() if e < now]:
        SESSIONS.pop(t, None)


def _authed(request: Request) -> bool:
    tok = request.cookies.get(SESSION_COOKIE)
    if not tok:
        return False
    exp = SESSIONS.get(tok)
    if not exp:
        return False
    if exp < time.time():
        SESSIONS.pop(tok, None)   # 过期即清
        return False
    return True


@app.middleware("http")
async def _auth_gate(request: Request, call_next):
    path = request.url.path
    if path in _AUTH_PUBLIC or _authed(request):
        return await call_next(request)
    # 接口/产物：返回 401 让前端跳登录；页面：直接 302 到登录页
    if path.startswith(API) or path.startswith("/files"):
        return JSONResponse({"message": "未登录或登录已过期"}, status_code=401)
    return RedirectResponse("/login", status_code=302)


@app.post(API + "/login")
async def login(request: Request, body: dict = Body(default={})):
    if not LOGIN_USER or not LOGIN_PASS:   # 空账密防呆：未配置则一律拒绝
        return JSONResponse({"message": "服务未配置登录账密，请联系管理员"}, status_code=503)
    ip = _client_ip(request)
    wait = _login_locked(ip)
    if wait > 0:
        return JSONResponse({"message": f"尝试过于频繁，请 {int(wait) + 1} 秒后再试"}, status_code=429)
    acct = (body.get("account") or "").strip()
    pw = body.get("password") or ""
    # 常数时间比较，避免时间侧信道；两项都算完再与，不短路泄露"账号是否命中"
    a_ok = secrets.compare_digest(acct.encode("utf-8"), LOGIN_USER.encode("utf-8"))
    p_ok = secrets.compare_digest(pw.encode("utf-8"), LOGIN_PASS.encode("utf-8"))
    if a_ok and p_ok:
        _login_fails.pop(ip, None)   # 成功即清该 IP 失败记录
        tok = secrets.token_urlsafe(24)
        SESSIONS[tok] = time.time() + SESSION_TTL
        _prune_sessions()
        resp = JSONResponse({"ok": True})
        resp.set_cookie(SESSION_COOKIE, tok, httponly=True, samesite="lax",
                        max_age=SESSION_TTL, path="/")
        return resp
    _login_fail(ip)
    return JSONResponse({"message": "账号或密码错误"}, status_code=401)


@app.get(API + "/me")
def me():
    return {"name": LOGIN_USER, "email": "", "initials": LOGIN_USER[:2].upper(),
            "plan": "内部版", "version": APP_VERSION}


@app.post(API + "/logout")
def logout(request: Request):
    tok = request.cookies.get(SESSION_COOKIE)
    if tok:
        SESSIONS.pop(tok, None)
    resp = JSONResponse({"ok": True})
    resp.delete_cookie(SESSION_COOKIE, path="/")
    return resp


@app.get("/login", response_class=HTMLResponse)
def login_page():
    return HTMLResponse((WEB_DIR / "login.html").read_text("utf-8"),
                        headers={"Cache-Control": "no-store"})


@app.get(API + "/models")
def list_models():
    out = []
    for m in MODELS:
        prices = {r: _gen_price_usd(m["key"], r) for r in m["resolutions"]}  # 每分辨率官方价
        d = {k: m[k] for k in ("id", "name", "desc", "eta_s", "credits",
                               "recommended", "resolutions", "default_res")}
        d["prices"] = prices
        d["cost_usd"] = prices.get(m["default_res"]) or m.get("cost_usd")   # 卡片默认档价
        out.append(d)
    return out


@app.get(API + "/resolutions")
def list_resolutions():
    return RESOLUTIONS


@app.get(API + "/stats")
def stats():
    with _lock:
        done = [t for t in TASKS.values() if t["status"] == "done"]
    return {"credits_left": None, "credits_total": None, "members": 1,
            "gateway": "本地 pipeline（Gemini 直连）", "done_total": len(done)}


@app.get(API + "/usage")
def usage(period: str = "month"):
    with _lock:
        all_tasks = list(TASKS.values())
        done = [t for t in all_tasks if t["status"] == "done"]
        failed = [t for t in all_tasks if t["status"] == "failed"]
    output = [t for t in done if t.get("qc") == "approved"]
    cost = sum(t.get("cost_usd", 0) or 0 for t in done)
    dur = [t.get("duration_s", 0) or 0 for t in done]
    # real_total_cost_usd：done+failed 两边 real_cost_usd 都算上——失败任务不扣用户
    # 额度（cost_usd=0），但重试期间已经真实发生的模型调用费用不会凭空消失，这个数字
    # 才是给团队自己看的"这个月Gemini账单大概多少"，不是用户侧展示的额度消耗。
    real_cost = sum(t.get("real_cost_usd", t.get("cost_usd", 0)) or 0 for t in done)
    real_cost += sum(t.get("real_cost_usd", 0) or 0 for t in failed)
    return {
        "output_count": len(output),
        "total_cost_usd": round(cost, 2),
        "real_total_cost_usd": round(real_cost, 2),
        "avg_price_usd": round(cost / len(output), 3) if output else 0,
        "avg_duration_s": round(sum(dur) / len(dur), 1) if dur else 0,
        "qc_pass_rate": round(len(output) / len(done), 3) if done else 0,
        "by_model": [], "series": [],
    }


def _settings_public() -> dict:
    s = _settings()
    k = (_load_config().get("gemini_api_key") or "").strip()
    s["has_api_key"] = bool(k)
    s["api_key_masked"] = ("•" * 12) if k else ""   # 纯密文,不露头尾/长度
    return s


@app.get(API + "/settings")
def get_settings():
    return _settings_public()


@app.patch(API + "/settings")
def patch_settings(patch: dict = Body(...)):
    # Key 单独存用户目录 config.json（不进 settings.json，也不随程序分发）
    if "gemini_api_key" in patch:
        key = (patch.pop("gemini_api_key") or "").strip()
        cfg = _load_config()
        if key:
            cfg["gemini_api_key"] = key
            os.environ["GEMINI_API_KEY"] = key
        else:
            cfg.pop("gemini_api_key", None)
            os.environ.pop("GEMINI_API_KEY", None)
        _save_config(cfg)
    if patch:
        s = {**_settings(), **patch}
        SETTINGS_JSON.write_text(json.dumps(s, ensure_ascii=False, indent=2), "utf-8")
    return _settings_public()


@app.get(API + "/integration")
def integration():
    # v1 不做 webhook，返回占位，前端页面照常渲染
    return {"endpoint": "（本地版未启用预售 webhook，上云阶段接入）", "secret": "",
            "secret_masked": "", "auto_extract": False, "events": []}


@app.get(API + "/tasks")
def list_tasks():
    with _lock:
        return [_public(t) for t in sorted(TASKS.values(),
                key=lambda x: x.get("_created", 0), reverse=True)]


@app.post(API + "/tasks")
async def create_task(image: Optional[UploadFile] = File(default=None),
                      source: str = Form(default="manual"),
                      model_id: str = Form(default=MODELS[0]["id"]),
                      resolution: str = Form(default=DEFAULT_RES),
                      dpi: str = Form(default="300"), bg: str = Form(default="transparent"),
                      route: str = Form(default="auto")):
    if image is None:
        raise HTTPException(400, "本地版仅支持文件上传创建任务")
    model = MODEL_BY_ID.get(model_id) or MODELS[0]
    res = resolution if resolution in (model.get("resolutions") or RES_IDS) else model.get("default_res", DEFAULT_RES)
    tid = "T-" + uuid.uuid4().hex[:8]
    suffix = Path(image.filename or "upload.png").suffix.lower() or ".png"
    src_path = UPLOAD_DIR / f"{tid}{suffix}"
    src_path.write_bytes(await image.read())

    task = {
        "id": tid, "file_name": image.filename or f"{tid}{suffix}", "source": source,
        "model_id": model["id"], "model_name": model["name"], "resolution": res,
        "status": "queued", "progress": 0.0, "stage": "排队中", "eta_s": model["eta_s"],
        "submitted_at": _now(), "cost_usd": (0.0 if route == "cv" else _gen_price_usd(model["key"], res)), "rerun_of": None,
        "original_url": f"/files/upload/{src_path.name}",
        "result_url": None, "thumb_url": None,
        "_src_path": str(src_path), "_model_key": model["key"], "_image_size": res, "_route": route,
        "_created": datetime.now().timestamp(),
    }
    with _lock:
        TASKS[tid] = task
        _save()
    _executor.submit(_run_pipeline, tid)
    return _public(task)


@app.delete(API + "/tasks/{tid}")
def cancel_task(tid: str):
    with _lock:
        t = TASKS.get(tid)
        if not t:
            raise HTTPException(404, "任务不存在")
        if t["status"] in ("queued", "processing"):
            t["status"] = "canceled"
            _save()
        return _public(t)


@app.post(API + "/tasks/{tid}/rerun")
def rerun_task(tid: str, body: dict = Body(default={})):
    with _lock:
        old = TASKS.get(tid)
        if not old:
            raise HTTPException(404, "任务不存在")
        model = MODEL_BY_ID.get(body.get("model_id")) or MODEL_BY_ID.get(old["model_id"]) or MODELS[0]
        req_res = body.get("resolution")
        res = req_res if req_res in (model.get("resolutions") or RES_IDS) \
            else (old.get("resolution") if old.get("resolution") in (model.get("resolutions") or RES_IDS)
                  else model.get("default_res", DEFAULT_RES))
        ntid = "T-" + uuid.uuid4().hex[:8]
        task = {**old, "id": ntid, "model_id": model["id"], "model_name": model["name"],
                "resolution": res, "key": None, "status": "queued", "progress": 0.0, "stage": "排队中",
                "eta_s": model["eta_s"], "cost_usd": (0.0 if body.get("route", "auto") == "cv" else _gen_price_usd(model["key"], res)), "submitted_at": _now(),
                "completed_at": None, "duration_s": None, "result_url": None, "thumb_url": None,
                "qc": None, "error": None, "rerun_of": tid, "_model_key": model["key"],
                "_image_size": res, "_route": body.get("route", "auto"), "retried_by": None, "retried_at": None,
                "_created": datetime.now().timestamp()}
        # 标记原任务已被重试:失败任务重试后应移出「失败」列表（新任务接棒），保留历史但不再占位
        old["retried_by"] = ntid
        old["retried_at"] = _now()
        TASKS[ntid] = task
        _save()
    _executor.submit(_run_pipeline, ntid)
    return _public(task)


@app.post(API + "/tasks/{tid}/review")
def review_task(tid: str, body: dict = Body(...)):
    verdict = body.get("verdict")
    if verdict not in ("approved", "rejected", "pending"):
        raise HTTPException(400, "verdict 取值非法")
    with _lock:
        t = TASKS.get(tid)
        if not t:
            raise HTTPException(404, "任务不存在")
        t["qc"] = verdict
        t["approved_at"] = _now() if verdict == "approved" else None
        _save()
        return _public(t)


@app.post(API + "/tasks/review-batch")
def review_batch(body: dict = Body(...)):
    ids, verdict = body.get("ids", []), body.get("verdict")
    if verdict not in ("approved", "rejected", "pending"):
        raise HTTPException(400, "verdict 取值非法")
    with _lock:
        for tid in ids:
            t = TASKS.get(tid)
            if t:
                t["qc"] = verdict
                t["approved_at"] = _now() if verdict == "approved" else None
        _save()
    return {"ok": True, "count": len(ids)}


@app.post(API + "/tasks/{tid}/patch")
async def patch_task(tid: str, image: UploadFile = File(...)):
    with _lock:
        t = TASKS.get(tid)
        if not t:
            raise HTTPException(404, "任务不存在")
    out_dir = OUTPUT_DIR / tid
    out_dir.mkdir(parents=True, exist_ok=True)
    ver = out_dir / f"patched_{uuid.uuid4().hex[:6]}.png"
    ver.write_bytes(await image.read())
    preview = out_dir / (ver.stem + "__preview.png")
    try:
        from checkerboard_preview import make_preview
        make_preview(str(ver), str(preview))
    except Exception:
        preview = ver
    from PIL import Image
    with Image.open(ver) as im:
        w, h = im.size
    with _lock:
        t = TASKS.get(tid)
        t.update(result_url=f"/files/{tid}/{ver.name}",
                 thumb_url=f"/files/{tid}/{(preview if preview.exists() else ver).name}",
                 width=w, height=h, qc="pending")
        _save()
        return _public(t)


@app.get(API + "/notifications")
def notifications():
    return []


@app.post(API + "/notifications/read-all")
def read_all():
    return {"ok": True}


# ---------- 文件服务 ----------
@app.get("/files/upload/{name}")
def serve_upload(name: str):
    p = UPLOAD_DIR / name
    if not p.exists():
        raise HTTPException(404)
    return FileResponse(p)


@app.get("/files/{tid}/{name}")
def serve_output(tid: str, name: str):
    p = OUTPUT_DIR / tid / name
    if not p.exists():
        raise HTTPException(404)
    return FileResponse(p)


# ---------- 存活探针（免鉴权，见 _AUTH_PUBLIC）----------
@app.get("/healthz")
def healthz():
    return {"status": "ok", "version": APP_VERSION}


# ---------- 前端静态托管（注入 PL_USE_MOCK=false 切到真接口）----------
@app.get("/", response_class=HTMLResponse)
def index():
    html = (WEB_DIR / "index.html").read_text("utf-8")
    inject = "<script>window.PL_USE_MOCK=false;</script>"
    html = html.replace("<head>", "<head>\n" + inject, 1) if "<head>" in html else inject + html
    # 防缓存:本地 css/js 追加 ?v=<文件mtime>,改动后浏览器自动取最新(免手动硬刷新)
    import os
    import re

    def _bust(m):
        attr, path = m.group(1), m.group(2)
        try:
            return f'{attr}="{path}?v={int(os.path.getmtime(WEB_DIR / path))}"'
        except OSError:
            return m.group(0)

    html = re.sub(r'(src|href)="((?:js|css)/[^"?]+)"', _bust, html)
    return HTMLResponse(html, headers={"Cache-Control": "no-store"})


app.mount("/", StaticFiles(directory=str(WEB_DIR)), name="web")
