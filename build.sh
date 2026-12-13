#!/bin/bash
# 局域网代理（lan-proxy）构建脚本
#
# 流程：清理 → 语法检查 → manifest / 内核清单校验 → 冒烟测试 → fnpack 打包 → 产物校验
#
# 用法：
#   ./build.sh                 完整构建（含冒烟测试）
#   ./build.sh --no-test       跳过冒烟测试
#   ./build.sh --skip-fnpack   只检查，不打包
#   ./build.sh --nosign        打包但不签名（仅本地调试；分发请用开发者证书签名）
#
# 依赖：
#   node     —— PATH 里，或 NAS 上的 /var/apps/nodejs_v24/target/bin/node；可用 NODE_BIN 指定
#   fnpack   —— PATH / tools/fnpack / FNPACK_BIN；也可以在 NAS 上直接用 /usr/trim/bin/fnpack
set -euo pipefail

ROOT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
# 源码在 .stage/（工作区根目录属于 root，只有这里是可写的），也支持把 .stage 内容
# 直接放在仓库根目录的传统布局。
if [ -d "${ROOT_DIR}/.stage/app/server" ]; then
    SRC_DIR="${ROOT_DIR}/.stage"
else
    SRC_DIR="${ROOT_DIR}"
fi
DIST_DIR="${ROOT_DIR}/dist"

RUN_TEST=1
RUN_FNPACK=1
SIGN_FLAG=""

for arg in "$@"; do
    case "${arg}" in
        --no-test) RUN_TEST=0 ;;
        --skip-fnpack) RUN_FNPACK=0 ;;
        --nosign) SIGN_FLAG="--nosign" ;;
        -h | --help) sed -n '2,16p' "$0"; exit 0 ;;
        *) echo "未知参数：${arg}" >&2; exit 2 ;;
    esac
done

log() { printf '\033[1;36m==> %s\033[0m\n' "$*"; }
ok() { printf '\033[1;32m✓ %s\033[0m\n' "$*"; }
warn() { printf '\033[1;33m! %s\033[0m\n' "$*"; }
fail() { printf '\033[1;31m✗ %s\033[0m\n' "$*" >&2; exit 1; }

md5_file() {
    if command -v md5sum >/dev/null 2>&1; then md5sum "$1" | awk '{print $1}'
    elif command -v md5 >/dev/null 2>&1; then md5 -q "$1"
    elif command -v openssl >/dev/null 2>&1; then openssl dgst -md5 -r "$1" | awk '{print $1}'
    else return 1; fi
}

sha256_file() {
    if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | awk '{print $1}'
    elif command -v shasum >/dev/null 2>&1; then shasum -a 256 "$1" | awk '{print $1}'
    elif command -v openssl >/dev/null 2>&1; then openssl dgst -sha256 -r "$1" | awk '{print $1}'
    else return 1; fi
}

find_node() {
    local candidate
    if [ -n "${NODE_BIN:-}" ]; then
        [ -x "${NODE_BIN}" ] || fail "NODE_BIN 指向的文件不存在或不可执行：${NODE_BIN}"
        printf '%s' "${NODE_BIN}"; return 0
    fi
    if candidate="$(command -v node 2>/dev/null)" && [ -n "${candidate}" ]; then
        printf '%s' "${candidate}"; return 0
    fi
    for candidate in \
        /var/apps/nodejs_v24/target/bin/node \
        /var/apps/nodejs_v22/target/bin/node \
        /usr/local/bin/node \
        /usr/bin/node; do
        [ -x "${candidate}" ] && { printf '%s' "${candidate}"; return 0; }
    done
    return 1
}

find_fnpack() {
    local candidate
    if [ -n "${FNPACK_BIN:-}" ] && [ -x "${FNPACK_BIN}" ]; then printf '%s' "${FNPACK_BIN}"; return 0; fi
    for candidate in /usr/trim/bin/fnpack "${ROOT_DIR}/tools/fnpack" "${ROOT_DIR}/fnpack"; do
        [ -x "${candidate}" ] && { printf '%s' "${candidate}"; return 0; }
    done
    command -v fnpack 2>/dev/null || return 1
}

manifest_value() {
    sed -n "s/^[[:space:]]*$1[[:space:]]*=[[:space:]]*//p" "${SRC_DIR}/manifest" | head -n 1
}

json_value() {
    # json_value <file> <js 表达式，r 为解析后的对象>
    "${NODE_BIN}" -e 'const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));console.log(eval(process.argv[2]))' "$1" "$2"
}

# ---------- 0. manifest ----------
[ -f "${SRC_DIR}/manifest" ] || fail "缺少 manifest：${SRC_DIR}/manifest"
APP_NAME="$(manifest_value appname)"
APP_VERSION="$(manifest_value version)"
[ -n "${APP_NAME}" ] || fail "manifest 缺少 appname"
[ -n "${APP_VERSION}" ] || fail "manifest 缺少 version"
echo "源码目录：${SRC_DIR}"
ok "manifest：${APP_NAME} v${APP_VERSION}"

# ---------- 1. 清理 ----------
log "1/7 清理残留"
find "${SRC_DIR}" -name '.DS_Store' -delete 2>/dev/null || true
rm -f "${SRC_DIR}"/app.tgz "${SRC_DIR}"/*.fpk "${SRC_DIR}"/*.fpk.tmp 2>/dev/null || true
ok "清理完成"

# ---------- 2. 语法 ----------
log "2/7 语法检查"
NODE_BIN="$(find_node)" || fail "未找到 node（可用 NODE_BIN=/path/to/node 指定）"
echo "node：${NODE_BIN}"

while IFS= read -r -d '' js_file; do
    "${NODE_BIN}" --check "${js_file}" || fail "JS 语法错误：${js_file}"
done < <(find "${SRC_DIR}/app/server" "${SRC_DIR}/app/ui" -name '*.js' -print0 2>/dev/null)

for sh_file in "${SRC_DIR}"/cmd/*; do
    [ -f "${sh_file}" ] || continue
    bash -n "${sh_file}" || fail "Shell 语法错误：${sh_file}"
done

if [ -d "${SRC_DIR}/wizard" ] && compgen -G "${SRC_DIR}/wizard/*.json" >/dev/null; then
    fail "wizard/ 下的文件不能带 .json 扩展名（fnpack 会跳过校验、向导静默失效）：改成 wizard/{install,upgrade,uninstall}"
fi

for json_file in "${SRC_DIR}"/wizard/* "${SRC_DIR}/config/privilege" "${SRC_DIR}/config/resource" "${SRC_DIR}/app/ui/config" "${SRC_DIR}/app/cores/cores.json"; do
    [ -f "${json_file}" ] || continue
    "${NODE_BIN}" -e 'JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"))' "${json_file}" \
        || fail "JSON 格式错误：${json_file}"
done
ok "语法检查通过（JS / Shell / JSON / 向导文件名）"

# ---------- 3. manifest 与内核清单 ----------
log "3/7 manifest 与内核清单"
[ "${#APP_NAME}" -le 20 ] || fail "appname 不能超过 20 个字符"
printf '%s' "${APP_NAME}" | grep -Eq '^[a-z0-9]+(-[a-z0-9]+)*$' || fail "appname 必须是 kebab-case"
printf '%s' "${APP_VERSION}" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+(-[0-9]+)?$' || fail "version 必须是 x.y.z"

SRC_VERSION="$(sed -n "s/^const APP_VERSION = '\(.*\)';/\1/p" "${SRC_DIR}/app/server/lib/version.js" | head -1)"
[ "${SRC_VERSION}" = "${APP_VERSION}" ] \
    || fail "版本不一致：manifest=${APP_VERSION}，app/server/lib/version.js=${SRC_VERSION}"

DESKTOP_NAME="$(manifest_value desktop_applaunchname)"
[ "${DESKTOP_NAME}" = "${APP_NAME}.Application" ] \
    || fail "desktop_applaunchname（${DESKTOP_NAME}）必须等于 ${APP_NAME}.Application"

for icon in ICON.PNG ICON_256.PNG app/ui/images/icon_64.png app/ui/images/icon_256.png; do
    [ -f "${SRC_DIR}/${icon}" ] || fail "缺少图标：${icon}"
done

if [ -f "${SRC_DIR}/app/ui/index.html" ]; then
    grep -q '<base[[:space:]]' "${SRC_DIR}/app/ui/index.html" && fail "index.html 里有 <base> 标签，会破坏网关前缀"
    grep -q '__FN_BASE_RAW__' "${SRC_DIR}/app/ui/index.html" || fail "index.html 缺少 __FN_BASE_RAW__ 占位符"
fi

# 内核清单：文件必须在、哈希必须匹配（不相同就绝不能把包发出去）
CORES_JSON="${SRC_DIR}/app/cores/cores.json"
[ -f "${CORES_JSON}" ] || fail "缺少 app/cores/cores.json"
for kind in xray frpc; do
    for arch in linux-amd64 linux-arm64; do
        rel="$("${NODE_BIN}" -e 'const m=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));const f=m[process.argv[2]];console.log(f&&f.files&&f.files[process.argv[3]]?f.files[process.argv[3]].path:"")' "${CORES_JSON}" "${kind}" "${arch}")"
        [ -n "${rel}" ] || fail "cores.json 缺少 ${kind}/${arch}"
        file="${SRC_DIR}/app/cores/${rel}"
        [ -f "${file}" ] || fail "内核文件缺失：${file}"
        [ -x "${file}" ] || chmod 755 "${file}"
        want="$("${NODE_BIN}" -e 'const m=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));console.log(m[process.argv[2]].files[process.argv[3]].sha256)' "${CORES_JSON}" "${kind}" "${arch}")"
        got="$(sha256_file "${file}")"
        [ "${want}" = "${got}" ] || fail "内核哈希不匹配：${file}（清单 ${want}，实际 ${got}）"
    done
done
# 本机架构的内核必须真的能跑（防止拿错架构的包发出去）
HOST_ARCH="$(uname -m)"
case "${HOST_ARCH}" in
    x86_64 | amd64) HOST_CORE_ARCH="linux-amd64" ;;
    aarch64 | arm64) HOST_CORE_ARCH="linux-arm64" ;;
    *) HOST_CORE_ARCH="" ;;
esac
if [ -n "${HOST_CORE_ARCH}" ]; then
    "${SRC_DIR}/app/cores/${HOST_CORE_ARCH}/xray" version >/dev/null 2>&1 \
        || fail "本机架构内核无法执行：app/cores/${HOST_CORE_ARCH}/xray"
    "${SRC_DIR}/app/cores/${HOST_CORE_ARCH}/frpc" -v >/dev/null 2>&1 \
        || fail "本机架构内核无法执行：app/cores/${HOST_CORE_ARCH}/frpc"
fi
ok "manifest / 版本 / 图标 / 内核清单校验通过"

# ---------- 4. 权限 ----------
log "4/7 归一化权限"
find "${SRC_DIR}/app" "${SRC_DIR}/cmd" "${SRC_DIR}/config" "${SRC_DIR}/wizard" -type d -exec chmod 755 {} + 2>/dev/null || true
find "${SRC_DIR}/app/ui" "${SRC_DIR}/config" "${SRC_DIR}/wizard" -type f -exec chmod 644 {} + 2>/dev/null || true
find "${SRC_DIR}/app/server" -type f -name '*.js' -exec chmod 644 {} + 2>/dev/null || true
chmod 755 "${SRC_DIR}"/cmd/* 2>/dev/null || true
chmod 755 "${SRC_DIR}"/app/cores/*/* 2>/dev/null || true
chmod 644 "${SRC_DIR}"/app/cores/*.txt "${SRC_DIR}"/app/cores/cores.json 2>/dev/null || true
for item in manifest ICON.PNG ICON_256.PNG; do
    [ -f "${SRC_DIR}/${item}" ] && chmod 644 "${SRC_DIR}/${item}"
done
find "${SRC_DIR}/app/ui/images" -type f -exec chmod 644 {} + 2>/dev/null || true
ok "权限归一化完成"

# ---------- 5. 冒烟测试 ----------
if [ "${RUN_TEST}" -eq 1 ] && [ -x "${ROOT_DIR}/tools/smoke-test.sh" ]; then
    log "5/7 冒烟测试"
    SRC_DIR="${SRC_DIR}" NODE_BIN="${NODE_BIN}" "${ROOT_DIR}/tools/smoke-test.sh" || fail "冒烟测试未通过"
else
    log "5/7 跳过冒烟测试"
fi

# ---------- 6. 打包 ----------
if [ "${RUN_FNPACK}" -eq 0 ]; then
    log "6/7 跳过打包"
    ok "构建完成（未打包）"
    exit 0
fi

log "6/7 打包 .fpk"
FNPACK_BIN="$(find_fnpack || true)"
[ -n "${FNPACK_BIN}" ] || fail "未找到 fnpack（FNPACK_BIN=/usr/trim/bin/fnpack 可指定）"
echo "fnpack：${FNPACK_BIN}"
mkdir -p "${DIST_DIR}"

# fnpack 从「当前目录」读 manifest；把源码目录当作工作目录，产物也落在那里再挪走。
(
    cd "${SRC_DIR}"
    # fnpack 需要用户配置目录放证书；NAS 的 systemd 环境里 HOME 常常没设置
    if [ -z "${XDG_CONFIG_HOME:-}" ] && [ -z "${HOME:-}" ]; then
        export XDG_CONFIG_HOME="${ROOT_DIR}/.fnpack-config"
        export HOME="${ROOT_DIR}/.fnpack-home"
        mkdir -p "${XDG_CONFIG_HOME}" "${HOME}"
    fi
    # shellcheck disable=SC2086
    "${FNPACK_BIN}" build ${SIGN_FLAG}
) || fail "fnpack 打包失败"
[ -f "${SRC_DIR}/${APP_NAME}.fpk" ] || fail "未生成 ${APP_NAME}.fpk"
mv -f "${SRC_DIR}/${APP_NAME}.fpk" "${DIST_DIR}/${APP_NAME}-${APP_VERSION}.fpk"

# ---------- 7. 产物校验 ----------
log "7/7 校验产物"
PKG_PATH="${DIST_DIR}/${APP_NAME}-${APP_VERSION}.fpk"
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "${TMP_DIR}"' EXIT
tar -xzf "${PKG_PATH}" -C "${TMP_DIR}"

CHECKSUM_IN_MANIFEST="$(sed -n 's/^checksum[[:space:]]*=[[:space:]]*//p' "${TMP_DIR}/manifest" | head -n 1)"
if [ -n "${CHECKSUM_IN_MANIFEST}" ]; then
    CHECKSUM_ACTUAL="$(md5_file "${TMP_DIR}/app.tgz")" || fail "本机没有 md5 工具，无法校验 checksum"
    [ "${CHECKSUM_IN_MANIFEST}" = "${CHECKSUM_ACTUAL}" ] \
        || fail "checksum 不匹配：manifest=${CHECKSUM_IN_MANIFEST} actual=${CHECKSUM_ACTUAL}"
    ok "app.tgz 校验：${CHECKSUM_ACTUAL}"
else
    warn "这是未签名包（没有 checksum），只适合本地调试"
fi

tar -tzf "${TMP_DIR}/app.tgz" | grep -qE '\.DS_Store|\.git/' && fail "app.tgz 混入了 .DS_Store 或 .git"
for w in install upgrade uninstall; do
    [ -f "${TMP_DIR}/wizard/${w}" ] || fail "包内缺少 wizard/${w}"
done

# 内核真的进了包、并且可执行位还在
tar -xzf "${TMP_DIR}/app.tgz" -C "${TMP_DIR}/unpacked" 2>/dev/null || {
    mkdir -p "${TMP_DIR}/unpacked"; tar -xzf "${TMP_DIR}/app.tgz" -C "${TMP_DIR}/unpacked"; }
for arch in linux-amd64 linux-arm64; do
    for kind in xray frpc; do
        packed="${TMP_DIR}/unpacked/cores/${arch}/${kind}"
        [ -f "${packed}" ] || fail "包内缺少内核：cores/${arch}/${kind}"
        [ -x "${packed}" ] || fail "包内内核丢了可执行位：cores/${arch}/${kind}"
        got="$(sha256_file "${packed}")"
        [ "${got}" = "$(sha256_file "${SRC_DIR}/app/cores/${arch}/${kind}")" ] \
            || fail "包内内核与源码不一致：cores/${arch}/${kind}"
    done
done
ok "包内内核完整（xray / frpc × amd64 / arm64）"

SIZE="$(du -h "${PKG_PATH}" | cut -f1)"
SHA256="$(sha256_file "${PKG_PATH}" || true)"
printf '\033[1;32m✓ 构建完成：%s（%s）\033[0m\n' "${PKG_PATH}" "${SIZE}"
[ -n "${SHA256}" ] && printf 'sha256：%s\n' "${SHA256}"
printf '安装：飞牛应用中心 → 我的应用 → 手动安装 → 选择该 .fpk\n'
