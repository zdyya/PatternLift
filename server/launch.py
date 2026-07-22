"""PatternLift 本地版启动入口：起本地服务 + 自动打开浏览器。

两种用法：
- 现在就用（主机已装 Python 与 pipeline 依赖）：`python3 server/launch.py`，浏览器自动打开工具页。
- 打包后（PyInstaller 冻结，见 PACKAGING.md）：双击可执行程序即运行，用户机无需装 Python。

关闭终端窗口（或退出 app）即停止服务。全程本机，不对外暴露。
"""
import os
import socket
import sys
import threading
import webbrowser
from pathlib import Path

# 打包后 urllib/requests 用系统默认 CA 路径，冻结环境里找不到 → 调 Gemini 报
# CERTIFICATE_VERIFY_FAILED。这里把 SSL 证书指到随包带的 certifi，两个库都认。
try:
    import certifi
    os.environ.setdefault("SSL_CERT_FILE", certifi.where())
    os.environ.setdefault("REQUESTS_CA_BUNDLE", certifi.where())
except Exception:
    pass

HERE = Path(__file__).resolve().parent
# 冻结后资源根为 PyInstaller 解包目录 sys._MEIPASS；开发态为项目根
BASE = Path(getattr(sys, "_MEIPASS", str(HERE.parent)))
for p in (str(BASE), str(BASE / "pipeline"), str(HERE)):
    if p not in sys.path:
        sys.path.insert(0, p)


def pick_port(preferred: int = 8799) -> int:
    for port in (preferred, 8800, 8801, 0):
        try:
            s = socket.socket()
            s.bind(("127.0.0.1", port))
            got = s.getsockname()[1]
            s.close()
            return got
        except OSError:
            continue
    return preferred


def main():
    import uvicorn
    from app import app, APP_VERSION  # noqa: 延迟导入，确保 sys.path 已就绪

    port = pick_port()
    url = f"http://127.0.0.1:{port}"
    threading.Timer(1.5, lambda: webbrowser.open(url)).start()
    print(f"PatternLift {APP_VERSION} 本地版已启动：{url}\n关闭此窗口即退出。")
    # 默认不信任 X-Forwarded-For（防伪造该头绕过登录限速）；部署在可信反代后再置
    # PL_TRUST_XFF=1，并用 PL_FORWARDED_IPS 限定可信代理 IP（默认 * 表示全信任，仅当
    # 反代会剥离客户端自带 XFF 时才可用 *）。
    if os.environ.get("PL_TRUST_XFF") == "1":
        kw = {"proxy_headers": True, "forwarded_allow_ips": os.environ.get("PL_FORWARDED_IPS", "*")}
    else:
        kw = {"proxy_headers": False}
    uvicorn.run(app, host="127.0.0.1", port=port, log_level="warning", **kw)


if __name__ == "__main__":
    main()
