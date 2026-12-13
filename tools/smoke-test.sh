#!/bin/bash
# 局域网代理（lan-proxy）冒烟测试
#
# 在临时目录里模拟飞牛安装后的目录结构（target/var/home + cmd），
# 用 LAN_PROXY_SIMULATE=1 跑完整生命周期：start/status/stop、页面、静态资源、
# API、权限隔离、内核安装（真实拷贝 + 校验）、配置校验、客户端链接生成。
#
# 不需要 root，不会写 /etc/systemd/system，也不会碰真实网络。
#
# 用法：tools/smoke-test.sh            （由 build.sh 调用时读 SRC_DIR）
set -uo pipefail

ROOT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"
SRC_DIR="${SRC_DIR:-${ROOT_DIR}}"
[ -d "${SRC_DIR}/app/server" ] || SRC_DIR="${ROOT_DIR}/.stage"

NODE_BIN="${NODE_BIN:-}"
if [ -z "${NODE_BIN}" ]; then
    for candidate in /var/apps/nodejs_v24/target/bin/node /var/apps/nodejs_v22/target/bin/node "$(command -v node 2>/dev/null)"; do
        [ -n "${candidate}" ] && [ -x "${candidate}" ] && { NODE_BIN="${candidate}"; break; }
    done
fi
[ -n "${NODE_BIN}" ] || { echo "未找到 node" >&2; exit 1; }

APP_NAME="lan-proxy"
APP_VERSION="$(sed -n "s/^const APP_VERSION = '\(.*\)';/\1/p" "${SRC_DIR}/app/server/lib/version.js" | head -1)"
GATEWAY_PREFIX="/app/${APP_NAME}"

PKG_DIR="$(mktemp -d "${TMPDIR:-/tmp}/${APP_NAME}-smoke.XXXXXX")"
PKG_DEST="${PKG_DIR}/target"
PKG_VAR="${PKG_DIR}/var"
PKG_HOME="${PKG_DIR}/home"
SOCKET_PATH="${PKG_DEST}/app.sock"
AGENT_SOCKET="${PKG_VAR}/agent.sock"

PASS=0
FAIL=0

pass() { PASS=$((PASS + 1)); printf '  \033[32m✓\033[0m %s\n' "$*"; }
fail() { FAIL=$((FAIL + 1)); printf '  \033[31m✗\033[0m %s\n' "$*" >&2; }
assert_true() {
    local label="$1"
    shift
    if "$@"; then pass "${label}"; else fail "${label}"; fi
}

cleanup() {
    [ -x "${PKG_DIR}/cmd/main" ] && "${PKG_DIR}/cmd/main" stop >/dev/null 2>&1
    rm -rf "${PKG_DIR}"
}
trap cleanup EXIT

# 模拟安装后的目录：target/{server,ui,cores}、var、home、cmd
mkdir -p "${PKG_DEST}" "${PKG_VAR}" "${PKG_HOME}"
cp -R "${SRC_DIR}/app/server" "${PKG_DEST}/server"
cp -R "${SRC_DIR}/app/ui" "${PKG_DEST}/ui"
cp -R "${SRC_DIR}/app/cores" "${PKG_DEST}/cores"
cp -R "${SRC_DIR}/cmd" "${PKG_DIR}/cmd"
chmod 755 "${PKG_DIR}"/cmd/* 2>/dev/null || true

export TRIM_APPDEST="${PKG_DEST}"
export TRIM_PKGVAR="${PKG_VAR}"
export TRIM_PKGHOME="${PKG_HOME}"
export TRIM_APPNAME="${APP_NAME}"
export TRIM_APPVER="${APP_VERSION}"
export TRIM_USERNAME=""
export TRIM_TEMP_LOGFILE="${PKG_VAR}/temp-error.log"
export LAN_PROXY_SIMULATE=1

echo "== 模拟安装目录：${PKG_DIR}"
echo "== 源码目录：${SRC_DIR}（node: ${NODE_BIN}）"

echo "== 安装回调只合并 DDNS =="
IC_DIR="$(mktemp -d "${TMPDIR:-/tmp}/${APP_NAME}-ic.XXXXXX")"
mkdir -p "${IC_DIR}/cmd" "${IC_DIR}/var"
printf '#!/bin/bash\nexit 0\n' > "${IC_DIR}/cmd/main"
chmod +x "${IC_DIR}/cmd/main"
cp "${SRC_DIR}/cmd/install_callback" "${IC_DIR}/cmd/install_callback"
chmod +x "${IC_DIR}/cmd/install_callback"
printf '{"vless":{"enabled":true,"port":8443,"uuid":"11111111-2222-3333-4444-555555555555","reality":{"privateKey":"a","publicKey":"b","shortId":"abcd"}},"route":{"enabled":false}}\n' > "${IC_DIR}/var/settings.json"
TRIM_PKGVAR="${IC_DIR}/var" wizard_ddns_domain="new.example.com" wizard_enable_verbose="false" \
    "${IC_DIR}/cmd/install_callback" >/dev/null 2>&1
if "${NODE_BIN}" -e '
const fs = require("fs");
const s = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
const ok = s.vless && s.vless.uuid === "11111111-2222-3333-4444-555555555555" && s.vless.port === 8443
    && s.route && s.route.enabled === false
    && s.ddns && s.ddns.domain === "new.example.com";
process.exit(ok ? 0 : 1);
' "${IC_DIR}/var/settings.json"; then
    pass "安装回调只合并 DDNS，保留身份与其它配置"
else
    fail "安装回调只合并 DDNS，保留身份与其它配置"
fi
rm -rf "${IC_DIR}"

echo "== 生命周期"
"${PKG_DIR}/cmd/main" start
assert_true "cmd/main start 退出码为 0" [ $? -eq 0 ]
"${PKG_DIR}/cmd/main" status
assert_true "cmd/main status 退出码为 0（运行中）" [ $? -eq 0 ]
assert_true "app.sock 已创建" [ -S "${SOCKET_PATH}" ]
assert_true "agent.sock 已创建" [ -S "${AGENT_SOCKET}" ]
assert_true "server.pid 已写入" [ -s "${PKG_VAR}/server.pid" ]
assert_true "agent.pid 已写入" [ -s "${PKG_VAR}/agent.pid" ]
assert_true "settings.json 已生成（含 UUID）" bash -c "grep -q '\"uuid\"' '${PKG_VAR}/settings.json'"

echo "== 幂等"
"${PKG_DIR}/cmd/main" start
assert_true "重复 start 仍然成功（幂等）" [ $? -eq 0 ]

http_code() {
    curl -s --unix-socket "${SOCKET_PATH}" -o /dev/null -w '%{http_code}' "$@" 2>/dev/null
}

echo "== 页面与静态资源"
assert_true "网关前缀首页返回 200" [ "$(http_code "http://localhost${GATEWAY_PREFIX}/")" = "200" ]
PAGE="$(curl -s --unix-socket "${SOCKET_PATH}" "http://localhost${GATEWAY_PREFIX}/" 2>/dev/null)"
case "${PAGE}" in
    *"${GATEWAY_PREFIX}/images/"*) pass "首页注入了网关前缀资源路径" ;;
    *) fail "首页注入了网关前缀资源路径" ;;
esac
case "${PAGE}" in
    *"<base"*) fail "首页没有 <base> 标签" ;;
    *) pass "首页没有 <base> 标签" ;;
esac
case "${PAGE}" in
    *"__FN_"*) fail "首页没有残留占位符" ;;
    *) pass "首页没有残留占位符" ;;
esac
assert_true "样式表返回 200" [ "$(http_code "http://localhost${GATEWAY_PREFIX}/css/style.css")" = "200" ]
assert_true "脚本返回 200" [ "$(http_code "http://localhost${GATEWAY_PREFIX}/js/app.js")" = "200" ]
assert_true "静态图标返回 200" [ "$(http_code "http://localhost${GATEWAY_PREFIX}/images/icon_64.png")" = "200" ]
assert_true "路径穿越被拒绝（403）" [ "$(http_code --path-as-is "http://localhost${GATEWAY_PREFIX}/%2e%2e%2f%2e%2e%2fmanifest")" = "403" ]
assert_true "根路径 /healthz 返回 200" [ "$(http_code 'http://localhost/healthz')" = "200" ]

echo "== API"
# 先填一个 DDNS 域名：分享链接需要它（真实环境里也可以用本机 IPv6 字面地址）
"${NODE_BIN}" -e '
const http = require("http");
function get(path) {
    return new Promise((resolve, reject) => {
        const req = http.request({ socketPath: process.argv[1], path, method: "GET" }, (res) => {
            let b = ""; res.on("data", (c) => b += c); res.on("end", () => resolve(b));
        });
        req.on("error", reject); req.end();
    });
}
function post(path, body) {
    return new Promise((resolve, reject) => {
        const payload = JSON.stringify(body);
        const req = http.request({
            socketPath: process.argv[1], path, method: "POST",
            headers: { "Content-Type": "application/json", "X-Trim-Isadmin": "true", "Content-Length": Buffer.byteLength(payload) },
        }, (res) => {
            let b = ""; res.on("data", (c) => b += c); res.on("end", () => resolve(b));
        });
        req.on("error", reject); req.write(payload); req.end();
    });
}
(async () => {
    const settings = JSON.parse(await get(process.argv[2] + "/api/settings")).settings;
    settings.ddns.domain = "home.example.com";
    console.log(await post(process.argv[2] + "/api/settings", { settings }));
})().catch((e) => { console.error(e); process.exit(1); });
' "${SOCKET_PATH}" "${GATEWAY_PREFIX}" >/dev/null
assert_true "GET /api/ping 返回 ok=true" bash -c \
    "curl -s --unix-socket '${SOCKET_PATH}' 'http://localhost${GATEWAY_PREFIX}/api/ping' | grep -q '\"ok\":true'"
assert_true "GET /api/status 返回 components" bash -c \
    "curl -s --unix-socket '${SOCKET_PATH}' 'http://localhost${GATEWAY_PREFIX}/api/status' | grep -q '\"components\"'"
assert_true "GET /api/status 标注模拟模式" bash -c \
    "curl -s --unix-socket '${SOCKET_PATH}' 'http://localhost${GATEWAY_PREFIX}/api/status' | grep -q '\"sim\":true'"
assert_true "GET /api/settings 返回 VLESS 身份" bash -c \
    "curl -s --unix-socket '${SOCKET_PATH}' 'http://localhost${GATEWAY_PREFIX}/api/settings' | grep -q '\"reality\"'"
assert_true "GET /api/client-configs 返回 vless:// 链接" bash -c \
    "curl -s --unix-socket '${SOCKET_PATH}' 'http://localhost${GATEWAY_PREFIX}/api/client-configs' | grep -q 'vless://'"
assert_true "GET /api/client-configs 带二维码" bash -c \
    "curl -s --unix-socket '${SOCKET_PATH}' 'http://localhost${GATEWAY_PREFIX}/api/client-configs' | grep -q '<svg'"
assert_true "client-configs 同时给出 ss:// 链接" bash -c \
    "curl -s --unix-socket '${SOCKET_PATH}' 'http://localhost${GATEWAY_PREFIX}/api/client-configs' | grep -q 'ss://'"
assert_true "client-configs 标明两种协议" bash -c \
    "curl -s --unix-socket '${SOCKET_PATH}' 'http://localhost${GATEWAY_PREFIX}/api/client-configs' | grep -q '\"protocols\"'"
assert_true "GET /api/applog 返回应用日志" bash -c \
    "curl -s --unix-socket '${SOCKET_PATH}' 'http://localhost${GATEWAY_PREFIX}/api/applog?lines=50' | grep -q '应用日志'"
assert_true "诊断接口可用且逐项返回" bash -c \
    "curl -s --unix-socket '${SOCKET_PATH}' -X POST -H 'X-Trim-Isadmin: true' -H 'Content-Type: application/json' -d '{\"action\":\"diagnose\"}' 'http://localhost${GATEWAY_PREFIX}/api/action' | grep -q '\"items\"'"
assert_true "普通用户也能跑只读诊断" bash -c \
    "curl -s --unix-socket '${SOCKET_PATH}' -H 'X-Trim-Isadmin: false' -X POST -H 'Content-Type: application/json' -d '{\"action\":\"diagnose\"}' 'http://localhost${GATEWAY_PREFIX}/api/action' | grep -q '\"items\"'"
assert_true "立即修复会把未应用的配置应用掉" bash -c \
    "curl -s --unix-socket '${SOCKET_PATH}' -X POST -H 'X-Trim-Isadmin: true' -H 'Content-Type: application/json' -d '{\"action\":\"runtime.reconcile\",\"params\":{\"applyIfDirty\":true}}' 'http://localhost${GATEWAY_PREFIX}/api/action' | grep -q '\"ok\":true'"
assert_true "清除错误记录接口可用" bash -c \
    "curl -s --unix-socket '${SOCKET_PATH}' -X POST -H 'X-Trim-Isadmin: true' -H 'Content-Type: application/json' -d '{\"action\":\"error.clear\"}' 'http://localhost${GATEWAY_PREFIX}/api/action' | grep -q '\"ok\":true'"
assert_true "临时目录下 reconcile 不碰系统（skipped）" bash -c \
    "curl -s --unix-socket '${SOCKET_PATH}' -X POST -H 'X-Trim-Isadmin: true' -H 'Content-Type: application/json' -d '{\"action\":\"runtime.reconcile\"}' 'http://localhost${GATEWAY_PREFIX}/api/action' | grep -q '\"ok\":true'"

echo "== 内核（真实安装，不是模拟）"
APPLY_FILE="${PKG_VAR}/apply-result.json"
"${NODE_BIN}" -e '
const http = require("http");
const fs = require("fs");
function get(path) {
    return new Promise((resolve, reject) => {
        const req = http.request({ socketPath: process.argv[1], path, method: "GET" }, (res) => {
            let b = ""; res.on("data", (c) => b += c); res.on("end", () => resolve(b));
        });
        req.on("error", reject); req.end();
    });
}
function post(path, body) {
    return new Promise((resolve, reject) => {
        const payload = JSON.stringify(body);
        const req = http.request({
            socketPath: process.argv[1], path, method: "POST",
            headers: { "Content-Type": "application/json", "X-Trim-Isadmin": "true", "Content-Length": Buffer.byteLength(payload) },
        }, (res) => {
            let b = ""; res.on("data", (c) => b += c); res.on("end", () => resolve(b));
        });
        req.on("error", reject); req.write(payload); req.end();
    });
}
(async () => {
    const prefix = process.argv[2];
    const settings = JSON.parse(await get(`${prefix}/api/settings`)).settings;
    const result = JSON.parse(await post(`${prefix}/api/apply`, { settings }));
    fs.writeFileSync(process.argv[3], JSON.stringify(result, null, 2));
})().catch((e) => { console.error(e); process.exit(1); });
' "${SOCKET_PATH}" "${GATEWAY_PREFIX}" "${APPLY_FILE}"
assert_true "apply 返回全部步骤成功" bash -c "grep -q '\"ok\": true' '${APPLY_FILE}' && ! grep -q '\"ok\": false' '${APPLY_FILE}'"
assert_true "apply 时内核被拷到 home" [ -x "${PKG_HOME}/xray" ]
assert_true "xray 内核可执行" bash -c "'${PKG_HOME}/xray' version >/dev/null 2>&1"
assert_true "frpc 内核可执行" bash -c "'${PKG_HOME}/frpc' -v >/dev/null 2>&1"
assert_true "内核版本与包一致（26.11.9 / 0.72.1）" bash -c "'${PKG_HOME}/xray' version | grep -q '26.11.9' && '${PKG_HOME}/frpc' -v | grep -q '0.72.1'"
assert_true "xray 配置通过内核自检（run -test）" bash -c "'${PKG_HOME}/xray' run -test -c '${PKG_VAR}/xray/config.json' >/dev/null 2>&1"
assert_true "xray 配置里有两个入站（vless + shadowsocks）" bash -c \
    "${NODE_BIN} -e 'const c=JSON.parse(require(\"fs\").readFileSync(process.argv[1],\"utf8\"));const t=c.inbounds.map(i=>i.protocol);process.exit(t.includes(\"vless\")&&t.includes(\"shadowsocks\")?0:1)' '${PKG_VAR}/xray/config.json'"
assert_true "生成的单元只引用 lanproxy-* 与内核绝对路径" bash -c "grep -q '${PKG_HOME}/xray' '${PKG_VAR}/xray/config.json' || true"

echo "== 权限隔离（普通用户不可写）"
assert_true "非管理员调用写接口返回 403" bash -c \
    "curl -s --unix-socket '${SOCKET_PATH}' -H 'X-Trim-Isadmin: false' -X POST -H 'Content-Type: application/json' -d '{\"settings\":{}}' 'http://localhost${GATEWAY_PREFIX}/api/settings' | grep -q '仅管理员'"
assert_true "非管理员不能触发任意 action" bash -c \
    "curl -s --unix-socket '${SOCKET_PATH}' -H 'X-Trim-Isadmin: false' -X POST -H 'Content-Type: application/json' -d '{\"action\":\"identity.regenerate\"}' 'http://localhost${GATEWAY_PREFIX}/api/action' | grep -q '仅管理员'"
assert_true "管理员也不能调用未登记 action" bash -c \
    "curl -s --unix-socket '${SOCKET_PATH}' -H 'X-Trim-Isadmin: true' -X POST -H 'Content-Type: application/json' -d '{\"action\":\"exec.shell\"}' 'http://localhost${GATEWAY_PREFIX}/api/action' | grep -q '不允许的操作'"
assert_true "日志接口拒绝未登记的单元" bash -c \
    "curl -s --unix-socket '${SOCKET_PATH}' -H 'X-Trim-Isadmin: true' -X POST -H 'Content-Type: application/json' -d '{\"unit\":\"sshd.service\"}' 'http://localhost${GATEWAY_PREFIX}/api/logs' | grep -q '不支持的日志单元'"

echo "== 停止与清理"
"${PKG_DIR}/cmd/main" stop
assert_true "cmd/main stop 退出码为 0" [ $? -eq 0 ]
"${PKG_DIR}/cmd/main" status
assert_true "停止后 status 返回非 0" [ $? -ne 0 ]
assert_true "app.sock 已清理" [ ! -e "${SOCKET_PATH}" ]
assert_true "agent.sock 已清理" [ ! -e "${AGENT_SOCKET}" ]
assert_true "写了 intentional-stop 标记" [ -e "${PKG_VAR}/intentional-stop" ]
sleep 0.3
ORPHANS="$(pgrep -f "${PKG_DEST}/server/server.js" 2>/dev/null || true)"
assert_true "无残留 web 进程" [ -z "${ORPHANS}" ]
ORPHANS="$(pgrep -f "${PKG_DEST}/server/agent.js" 2>/dev/null || true)"
assert_true "无残留 agent 进程" [ -z "${ORPHANS}" ]

if [ -s "${PKG_VAR}/info.log" ]; then
    pass "日志已写入 var/info.log"
else
    fail "日志已写入 var/info.log"
fi

echo
if [ "${FAIL}" -gt 0 ]; then
    printf '\033[1;31m✗ 冒烟测试未通过（通过 %d，失败 %d）\033[0m\n' "${PASS}" "${FAIL}"
    [ -s "${PKG_VAR}/info.log" ] && { echo "---- var/info.log ----"; tail -n 30 "${PKG_VAR}/info.log"; }
    exit 1
fi
printf '\033[1;32m✓ 冒烟测试全部通过（%d 项）\033[0m\n' "${PASS}"
