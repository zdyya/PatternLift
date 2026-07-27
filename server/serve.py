"""PatternLift 服务端启动入口：容器/K8s 环境用，对外监听。

与 launch.py 的区别：不开浏览器、绑 0.0.0.0、端口取自 PORT、默认信任反代头
（K8s ingress 会剥掉客户端自带的 X-Forwarded-For，限速取到的是真实 IP）。

本机调试仍用 `python3 server/launch.py`。
"""
import os
import sys
from pathlib import Path

# 容器基础镜像的 CA 路径有时和 requests/urllib 的默认不一致，统一指到 certifi
try:
    import certifi
    os.environ.setdefault("SSL_CERT_FILE", certifi.where())
    os.environ.setdefault("REQUESTS_CA_BUNDLE", certifi.where())
except Exception:
    pass

HERE = Path(__file__).resolve().parent
BASE = HERE.parent
for p in (str(BASE), str(BASE / "pipeline"), str(HERE)):
    if p not in sys.path:
        sys.path.insert(0, p)


# 本机版在 app.py 里给了默认账密方便双击即用；服务端不能沿用，否则一旦忘了
# 在 K8s 注入 Secret，就会带着人人皆知的默认密码暴露在公网上。启动即拦。
LOCAL_DEFAULT_PASS = "Power_0"


def _check_secrets():
    missing = [k for k in ("PL_LOGIN_USER", "PL_LOGIN_PASS", "GEMINI_API_KEY")
               if not (os.environ.get(k) or "").strip()]
    if missing:
        sys.exit(f"[FATAL] 缺少必需环境变量：{', '.join(missing)}；请在 K8s Secret 中注入后再启动")
    if os.environ["PL_LOGIN_PASS"] == LOCAL_DEFAULT_PASS:
        sys.exit("[FATAL] PL_LOGIN_PASS 仍是本机版默认密码，服务端必须改掉")


def main():
    import uvicorn
    from app import app, APP_VERSION  # noqa: 延迟导入，确保 sys.path 已就绪

    _check_secrets()
    port = int(os.environ.get("PORT", "8799"))
    print(f"PatternLift {APP_VERSION} 服务端启动：0.0.0.0:{port}", flush=True)
    # 部署在 ingress 后面，默认信任转发头；如需收紧用 PL_FORWARDED_IPS 限定代理网段
    kw = {
        "proxy_headers": True,
        "forwarded_allow_ips": os.environ.get("PL_FORWARDED_IPS", "*"),
    }
    uvicorn.run(app, host="0.0.0.0", port=port, log_level="info", **kw)


if __name__ == "__main__":
    main()
