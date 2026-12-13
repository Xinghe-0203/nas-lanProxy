'use strict';

/**
 * IPv6 入站白名单（nftables）。
 *
 * 家庭宽带的 IPv6 是公网可达的：SSH / SMB / NFS / 1Panel / 飞牛界面全都在外面。
 * 这张表做「默认拒绝 + 白名单放行」，只影响 IPv6 入站：
 *   - 不动 IPv4，也不影响 NAS 自身出网；
 *   - 用独立表名 ip6 lanproxy_guard，不碰飞牛自己的 nft 规则链；
 *   - 卸载/关闭时只删这一张表。
 *
 * 放行项：已建立连接、回环、ICMPv6（邻居发现/路径 MTU 必需）、链路本地与内网段、
 * 以及显式配置的端口。
 */

const fs = require('node:fs');

const TABLE_FAMILY = 'ip6';
const TABLE_NAME = 'lanproxy_guard';

function nftSet(ports) {
    const list = [...new Set((ports || []).filter((p) => Number.isInteger(p) && p > 0 && p < 65536))].sort((a, b) => a - b);
    if (!list.length) return '';
    return ` { ${list.join(', ')} }`;
}

function guardRules(settings) {
    const tcp = nftSet(settings.guard.tcpPorts);
    const udp = nftSet(settings.guard.udpPorts);
    const lines = [
        '# 由「局域网代理」应用生成，请勿手工编辑',
        `table ${TABLE_FAMILY} ${TABLE_NAME} {`,
        '    chain input {',
        '        type filter hook input priority -5; policy accept;',
        '        ct state established,related accept',
        '        iifname "lo" accept',
        '        meta l4proto ipv6-icmp accept',
        '        ip6 saddr fe80::/10 accept',
        '        ip6 saddr fc00::/7 accept',
    ];
    if (tcp) lines.push(`        tcp dport${tcp} accept`);
    if (udp) lines.push(`        udp dport${udp} accept`);
    lines.push('        counter drop');
    lines.push('    }');
    lines.push('}');
    return `${lines.join('\n')}\n`;
}

function shellQuote(value) {
    return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

/**
 * 生成执行脚本，把规则文件路径写死进去。
 * 路径在生成时就转义好，脚本里不再做拼接，避免路径里有空格/特殊字符时出错。
 */
function guardScript(rulesFile) {
    const quoted = shellQuote(rulesFile || '');
    return `#!/bin/bash
# 由「局域网代理」应用生成，请勿手工编辑
set -u

FAMILY=${TABLE_FAMILY}
TABLE=${TABLE_NAME}
RULES_FILE=${quoted}
NFT="\${NFT_BIN:-}"
if [ -z "$NFT" ]; then
    for candidate in /usr/sbin/nft /sbin/nft /usr/bin/nft /bin/nft; do
        [ -x "$candidate" ] && { NFT="$candidate"; break; }
    done
fi
if [ -z "$NFT" ]; then
    NFT="$(command -v nft 2>/dev/null || true)"
fi

case "\${1:-apply}" in
    apply)
        if [ -z "$NFT" ]; then
            echo "系统没有 nftables 命令，IPv6 白名单未生效" >&2
            exit 1
        fi
        "$NFT" delete table "$FAMILY" "$TABLE" 2>/dev/null || true
        "$NFT" -f "$RULES_FILE" || exit 1
        echo "IPv6 入站白名单已启用"
        ;;
    remove)
        if [ -n "$NFT" ]; then
            "$NFT" delete table "$FAMILY" "$TABLE" 2>/dev/null || true
        fi
        echo "IPv6 入站白名单已关闭"
        ;;
    *)
        echo "usage: $0 {apply|remove}" >&2
        exit 1
        ;;
esac
`;
}

function writeGuard(settings, paths) {
    fs.mkdirSync(paths.runDir, { recursive: true });
    fs.writeFileSync(paths.guardRules, guardRules(settings), { mode: 0o644 });
    fs.writeFileSync(paths.guardScript, guardScript(paths.guardRules), { mode: 0o755 });
    return { rules: paths.guardRules, script: paths.guardScript };
}

module.exports = { guardRules, guardScript, writeGuard, shellQuote, TABLE_FAMILY, TABLE_NAME };
