'use strict';

/**
 * 系统与网络状态采集。
 *
 * 只读：ip / ss / nft 都是查询命令，不做任何变更。
 * 在模拟模式或非真实安装环境下返回空结构，避免开发机上的假数据误导页面。
 */

const core = require('./core');

const { run } = core;

/** 本机全局 IPv6 地址与默认网关。 */
async function collectIPv6() {
    const result = await run('ip', ['-6', 'addr', 'show', 'scope', 'global'], { timeout: 8000 });
    const addresses = [];
    for (const line of (result.stdout || '').split('\n')) {
        const match = line.match(/inet6\s+([0-9a-fA-F:]+)\/(\d+)/);
        // 只保留公网/全球单播地址；fd00::/8 与 fe80:: 排除
        if (match && !match[1].startsWith('fe80') && !/^f[cd]/i.test(match[1])) {
            addresses.push({ address: match[1], prefix: Number(match[2]) });
        }
    }
    const route = await run('ip', ['-6', 'route', 'show', 'default'], { timeout: 8000 });
    const gateway = (route.stdout || '').match(/via\s+([0-9a-fA-F:]+)/);
    const routes = await run('ip', ['-6', 'route', 'show'], { timeout: 8000 });
    return {
        addresses,
        gateway: gateway ? gateway[1] : '',
        routes: (routes.stdout || '').trim().split('\n').filter(Boolean),
    };
}

/** 本机 IPv4 地址（排除 docker/br- 网桥与回环）。 */
async function collectIPv4() {
    const result = await run('ip', ['-4', 'addr', 'show', 'scope', 'global'], { timeout: 8000 });
    const out = [];
    let iface = '';
    let ifaceUp = false;
    for (const line of (result.stdout || '').split('\n')) {
        // `ip addr` 的输出是「网卡一行 + 若干 inet 一行」，地址归属要看最近的网卡行。
        const link = line.match(/^\d+:\s+([^:@\s]+)[^<]*<([^>]*)>/);
        if (link) {
            iface = link[1];
            ifaceUp = /\bUP\b/.test(link[2]) && !/\bNO-CARRIER\b/.test(link[2]);
            continue;
        }
        const match = line.match(/inet\s+([0-9.]+)\/(\d+)/);
        if (!match) continue;
        const address = match[1];
        if (address.startsWith('127.')) continue;
        // docker / 网桥地址对「给手机用」毫无意义，排在最前面会把真正的 LAN 地址挤掉
        const isVirtual = /^(docker|br-|veth|virbr|ovs-)/.test(iface);
        out.push({ address, prefix: Number(match[2]), iface, up: ifaceUp, virtual: isVirtual });
    }
    // 物理/真实上行在前的排序：非虚拟 > 已 UP > 地址顺序
    out.sort((a, b) => Number(a.virtual) - Number(b.virtual) || Number(b.up) - Number(a.up));
    return out;
}

/**
 * 监听表。
 * 注意：非 root 运行时 ss 不显示进程名，这里只保证端口与地址准确。
 */
async function collectListeners(ports) {
    const wanted = new Set((ports || []).map(Number).filter((p) => Number.isInteger(p) && p > 0));
    if (!wanted.size) return [];
    const result = await run('ss', ['-tuln'], { timeout: 8000 });
    const found = [];
    const seen = new Set();
    for (const line of (result.stdout || '').split('\n')) {
        for (const token of line.trim().split(/\s+/)) {
            const match = token.match(/^(.*):(\d+)$/);
            if (!match) continue;
            const port = Number(match[2]);
            if (!wanted.has(port)) continue;
            const key = `${match[1]}:${port}`;
            if (seen.has(key)) continue;
            seen.add(key);
            found.push({ port, local: key });
            break;
        }
    }
    return found;
}

/** DDNS 域名解析结果 vs 本机 IPv6。 */
async function resolveDomain(domain, addresses) {
    const result = { domain, resolved: [], matches: false, error: '' };
    if (!domain) return result;
    try {
        const dns = require('node:dns').promises;
        const records = await dns.resolve6(domain);
        result.resolved = records;
        const local = new Set((addresses || []).map((item) => String(item.address).toLowerCase()));
        result.matches = records.some((record) => local.has(record.toLowerCase()));
    } catch (error) {
        result.error = error && error.code ? error.code : String(error && error.message);
    }
    return result;
}

/**
 * 路由与白名单现状（只读）。
 */
async function collectRouting(settings) {
    const [rules, table, defaultRoute, guardTable] = await Promise.all([
        run('ip', ['-4', 'rule', 'show'], { timeout: 8000 }),
        settings.route.enabled
            ? run('ip', ['-4', 'route', 'show', 'table', String(settings.route.table)], { timeout: 8000 })
            : Promise.resolve({ stdout: '' }),
        run('ip', ['-4', 'route', 'show', 'default'], { timeout: 8000 }),
        run('nft', ['list', 'table', 'ip6', 'lanproxy_guard'], { timeout: 8000 }),
    ]);
    return {
        rules: (rules.stdout || '').trim().split('\n').filter(Boolean),
        table: (table.stdout || '').trim().split('\n').filter(Boolean),
        defaultRoute: (defaultRoute.stdout || '').trim().split('\n').filter(Boolean),
        guardTable: guardTable.code === 0 ? (guardTable.stdout || '').trim() : '',
    };
}

/** 旧的手工部署是否还在跑（只提示，不动它）。 */
async function collectLegacy() {
    const active = [];
    for (const unit of core.LEGACY_UNITS) {
        const state = await require('./runtime').unitState(unit);
        if (state === 'active' || state === 'failed') active.push({ unit, state });
    }
    return { home: core.LEGACY_HOME, activeUnits: active };
}

module.exports = {
    collectIPv6,
    collectIPv4,
    collectListeners,
    resolveDomain,
    collectRouting,
    collectLegacy,
};
