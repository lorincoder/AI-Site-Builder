#!/usr/bin/env bash
# 一键恢复公网访问：前端生产构建由后端 8000 单端口提供，cpolar 只透传 8000。
# 用法： bash /Users/lorin/Downloads/app_v6/start_public.sh
set -uo pipefail

ROOT="/Users/lorin/Downloads/app_v6"
PY="/Users/lorin/Library/Application Support/app_v6/venv/bin/python"
CPOLAR="/Users/lorin/Documents/内网穿透/cpolar"
PUBLIC="https://lorin.cpolar.cn"

# 0) 已经在跑就直接结束
code=$(curl -s -m 8 -o /dev/null -w "%{http_code}" "$PUBLIC/" || true)
if [ "$code" = "200" ]; then
  echo "公网已可用：$PUBLIC ($code)"
  exit 0
fi

# 1) 没有生产构建就先打包
if [ ! -f "$ROOT/frontend/dist/index.html" ]; then
  echo "dist 缺失，开始打包前端…"
  (cd "$ROOT/frontend" && npm run build) || { echo "打包失败"; exit 1; }
fi

# 2) 后端 8000：同时提供 /api 与 dist 静态资源
if ! lsof -nP -iTCP:8000 -sTCP:LISTEN >/dev/null 2>&1; then
  echo "启动后端 8000…"
  (cd "$ROOT" && nohup "$PY" -m uvicorn main:app --host 0.0.0.0 --port 8000 \
    --app-dir "$ROOT/backend" --env-file "$ROOT/.env" > /tmp/app_v6_backend.log 2>&1 &)
  sleep 8
fi

# 3) cpolar 隧道 8000 -> lorin.cpolar.cn
if ! pgrep -x cpolar >/dev/null 2>&1; then
  echo "启动 cpolar 隧道…"
  (cd "$(dirname "$CPOLAR")" && nohup "$CPOLAR" http 8000 -region=cn -subdomain=lorin > /tmp/cpolar_app_v6.log 2>&1 &)
  sleep 10
fi

code=$(curl -s -m 10 -o /dev/null -w "%{http_code}" "$PUBLIC/" || true)
echo "公网状态：$PUBLIC -> $code"
echo "后端日志：/tmp/app_v6_backend.log ；隧道日志：/tmp/cpolar_app_v6.log"
