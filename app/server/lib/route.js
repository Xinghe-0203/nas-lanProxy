'use strict';

/**
 * 策略路由脚本（由 systemd 调用，apply / remove）。
 *
 * 目标：只让「代理流量」走指定网关，NAS 自身流量与默认网关完全不变。
 *
 * 2.0 的安全约束（比 1.x 更严）：
 *   - 只操作一条规则：fwmark <mark> lookup <table> priority <prio>；
 *     remove 时四元组必须完全匹配，绝不按优先级批量删（会误删别人的规则）；
 *   - 只写自己的路由表；表里若已有非本应用的记录，拒绝接管并报错；
 *   - 出口网卡交给内核判定（ip route get <gateway>），不盲猜默认路由的网卡；
 *   - 默认路由缺失时最多等约 20 秒，仍然缺失就安静退出 0，交给状态页提示。
 */

const fs = require('node:fs');

function shellQuote(value) {
    return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function routeScript(settings, paths) {
    const { gateway, mark, table, priority } = settings.route;
    return `#!/bin/bash
# 由「局域网代理」应用生成，请勿手工编辑
set -u

GATEWAY=${shellQuote(gateway)}
MARK=${mark}
TABLE=${table}
PRIORITY=${priority}
LAN_PREFIX=${shellQuote('192.168.0.0/16')}
WAIT_STEPS=\${LAN_PROXY_ROUTE_WAIT_STEPS:-40}
WAIT_INTERVAL=0.5

log() { printf '%s\\n' "$*"; }
err() { printf '%s\\n' "$*" >&2; }

default_route_line() {
    ip -4 route show default 2>/dev/null | grep -m1 '^default'
}

default_iface() {
    default_route_line | awk '{for (i = 1; i <= NF; i++) if ($i == "dev") {print $(i + 1); exit}}'
}

default_src() {
    default_route_line | awk '{for (i = 1; i <= NF; i++) if ($i == "src") {print $(i + 1); exit}}'
}

gateway_iface() {
    local dev
    dev="$(ip -4 route get "$GATEWAY" 2>/dev/null | awk '{for (i = 1; i <= NF; i++) if ($i == "dev") {print $(i + 1); exit}}')"
    if [ -n "$dev" ]; then
        printf '%s' "$dev"
        return 0
    fi
    default_iface
}

wait_default_route() {
    local i
    for ((i = 0; i < WAIT_STEPS; i++)); do
        [ -n "$(default_iface)" ] && return 0
        sleep "$WAIT_INTERVAL"
    done
    return 1
}

# 表里是否有「不是本应用写的」记录：有就说明有人在用同一个表号，必须拒绝。
foreign_table_entries() {
    ip -4 route show table "$TABLE" 2>/dev/null | grep -v -E "^(default via $GATEWAY dev |$LAN_PREFIX dev |$GATEWAY dev )" || true
}

remove_rule() {
    local i
    for ((i = 0; i < 4; i++)); do
        ip -4 rule del fwmark "$MARK" lookup "$TABLE" priority "$PRIORITY" 2>/dev/null || break
    done
    ip -4 route flush table "$TABLE" 2>/dev/null || true
}

case "\${1:-apply}" in
    apply)
        IFACE="$(default_iface)"
        if [ -z "$IFACE" ]; then
            if wait_default_route; then
                IFACE="$(default_iface)"
            else
                log "网络尚未就绪（没有默认路由），策略路由暂不生效；网络恢复后会自动重试"
                exit 0
            fi
        fi

        GW_DEV="$(gateway_iface)"
        [ -n "$GW_DEV" ] || GW_DEV="$IFACE"
        SRC="$(default_src)"

        FOREIGN="$(foreign_table_entries)"
        if [ -n "$FOREIGN" ]; then
            err "路由表 $TABLE 里已有其它来源的记录，为避免影响主机网络，拒绝接管："
            err "$FOREIGN"
            exit 1
        fi

        remove_rule

        if [ "$GW_DEV" != "$IFACE" ]; then
            ip -4 route replace "$GATEWAY" dev "$GW_DEV" scope link table "$TABLE" || exit 1
        fi

        ip -4 route replace "$LAN_PREFIX" dev "$IFACE" scope link table "$TABLE" || exit 1
        if [ -n "$SRC" ] && [ "$GW_DEV" = "$IFACE" ]; then
            ip -4 route replace default via "$GATEWAY" dev "$IFACE" src "$SRC" table "$TABLE" || exit 1
        else
            ip -4 route replace default via "$GATEWAY" dev "$GW_DEV" table "$TABLE" || exit 1
        fi

        ip -4 rule add fwmark "$MARK" lookup "$TABLE" priority "$PRIORITY" || exit 1
        ip -4 route flush cache 2>/dev/null || true

        log "策略路由已生效：mark $MARK -> table $TABLE -> $GATEWAY (dev $GW_DEV, priority $PRIORITY)"
        ;;
    remove)
        remove_rule
        log "策略路由已撤销"
        ;;
    *)
        err "usage: $0 {apply|remove}"
        exit 1
        ;;
esac
`;
}

function writeRouteScript(settings, paths) {
    fs.mkdirSync(paths.runDir, { recursive: true });
    fs.writeFileSync(paths.routeScript, routeScript(settings, paths), { mode: 0o755 });
    return paths.routeScript;
}

module.exports = { routeScript, writeRouteScript };
