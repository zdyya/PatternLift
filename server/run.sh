#!/usr/bin/env bash
# PatternLift 本地后端启动脚本
# 用法：
#   bash server/run.sh              # 正常模式（真实调用提取 pipeline，需已配置模型 API Key）
#   PL_FAKE_PIPELINE=1 bash server/run.sh   # 假提取模式（不烧额度，仅联调前端）
# 内部同事访问：http://<本机内网IP>:8799
set -e
cd "$(dirname "$0")/.."
exec python3 -m uvicorn app:app --app-dir server --host 0.0.0.0 --port 8799 "$@"
