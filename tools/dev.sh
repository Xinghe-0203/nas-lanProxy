#!/bin/bash
# 局域网代理 2.0 — 本地开发模式
#
# 不安装 .fpk，直接在本机跑 Web + agent，便于改前端/后端时即时预览。
# 默认使用模拟模式：不接触 systemd / nftables / 策略路由，只把特权命令记录到日志。
#
# 用法：
#   ./tools/dev.sh                 # 默认 127.0.0.1:18086
#   PORT=9000 ./tools/dev.sh
#   HOST=0.0.0.0 ./tools/dev.sh    # 允许局域网访问（仅开发用）
#   DATA_DIR=/tmp/lan-proxy-dev ./tools/dev.sh
#   LAN_PROXY_SIMULATE=0 ./tools/dev.sh   # 真实模式（需要 root，谨慎）
set -euo pipefail

ROOT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"
SRC_DIR="${SRC_DIR:-${ROOT_DIR}}"
[ -d "${SRC_DIR}/app/server" ] || SRC_DIR="${ROOT_DIR}/.stage"

PORT="${PORT:-18086}"
HOST="${HOST:-127.0.0.1}"
DATA_DIR="${DATA_DIR:-/tmp/lan-proxy-dev}"
APP_NAME="lan-proxy"
APP_VERSION="$(sed -n "s/^const APP_VERSION = '\(.*\)';/\1/p" "${SRC_DIR}/app/server/lib/version.js" | head -1)"
AGENT_SOCKET="${DATA_DIR}/agent.sock"

find_node() {
    local candidate
    if [ -n "${NODE_BIN:-}" ] && [ -x "${NODE_BIN}" ]; then printf '%s' "${NODE_BIN}"; return 0; fi
    if candidate="$(command -v node 2>/dev/null)" && [ -n "${candidate}" ]; then printf '%s' "${candidate}"; return 0; fi
    for candidate in \
        /var/apps/nodejs_v24/target/bin/node \
        /var/apps/nodejs_v22/target/bin/node \
        /usr/local/bin/node \
        /usr/bin/node; do
        [ -x "${candidate}" ] && { printf '%s' "${candidate}"; return 0; }
    done
    echo "未找到 node，请先安装 Node.js" >&2
    exit 1
}

NODE_BIN="$(find_node)"
mkdir -p "${DATA_DIR}"
rm -f "${AGENT_SOCKET}"

cleanup() {
    [ -n "${AGENT_PID:-}" ] && kill -TERM "${AGENT_PID}" 2>/dev/null || true
}
trap cleanup EXIT INT TERM

echo "局域网代理 开发模式"
echo "  node:  ${NODE_BIN}"
echo "  源码:  ${SRC_DIR}"
echo "  地址:  http://${HOST}:${PORT}/"
echo "  调试:  http://${HOST}:${PORT}/?theme=dark"
echo "  数据:  ${DATA_DIR}"
echo "  模式:  ${LAN_PROXY_SIMULATE:-1}（1=模拟，不接触系统）"
echo

TRIM_APPDEST="${SRC_DIR}/app" \
TRIM_PKGVAR="${DATA_DIR}" \
TRIM_PKGHOME="${DATA_DIR}/home" \
LAN_PROXY_AGENT_SOCKET="${AGENT_SOCKET}" \
LAN_PROXY_SIMULATE="${LAN_PROXY_SIMULATE:-1}" \
    "${NODE_BIN}" "${SRC_DIR}/app/server/agent.js" --agent-socket "${AGENT_SOCKET}" \
    >> "${DATA_DIR}/agent.log" 2>&1 &
AGENT_PID=$!

for _ in $(seq 1 50); do
    [ -S "${AGENT_SOCKET}" ] && break
    sleep 0.2
done

LAN_PROXY_DEV_ADMIN="${LAN_PROXY_DEV_ADMIN:-1}" \
exec "${NODE_BIN}" "${SRC_DIR}/app/server/server.js" \
    --port "${PORT}" \
    --host "${HOST}" \
    --ui-dir "${SRC_DIR}/app/ui" \
    --data-dir "${DATA_DIR}" \
    --agent-socket "${AGENT_SOCKET}" \
    --gateway-prefix "/app/${APP_NAME}" \
    --app-name "${APP_NAME}" \
    --version "${APP_VERSION}" \
    --verbose
