'use strict';

/**
 * 网络诊断：把「连不上」拆成一条条可以立刻验证的事实。
 *
 * 只读：不启动服务、不改规则、不动防火墙。目的只有一个——让用户（和远程排查的人）
 * 一眼看出是内核没装、端口没听、DDNS 不一致、防火墙没放行，还是策略路由把流量带偏了。
 */

const fs = require('node:fs');
const core = require('./core');
const status = require('./status');
const runtime = require('./runtime');
const privileged = require('./privileged');
const cores = require('./cores');

/**
 * 读实际生效的内核防火墙规则，检查代理端口有没有被显式拒绝。
 *
 * fnOS 的防火墙可能是 XDP/eBPF 实现（fw.conf 里 workmode=auto），这种情况下
 * nft/iptables 看不到它的规则 —— 那就只能依赖 fw.conf 的判断，并在结论里说明。
 *
 * @returns {Promise<{checked:boolean, verdict:'allow'|'deny'|'unknown', detail:string}>}
 */
async function inspectKernelRules(port) {
    const sources = [];
    const nft = await core.run('nft', ['list', 'ruleset'], { timeout: 8000 });
    if (nft.code === 0) sources.push({ name: 'nftables', text: nft.stdout || '' });
    const ipt = await core.run('iptables', ['-S'], { timeout: 8000 });
    if (ipt.code === 0) sources.push({ name: 'iptables', text: ipt.stdout || '' });
    const ip6t = await core.run('ip6tables', ['-S'], { timeout: 8000 });
    if (ip6t.code === 0) sources.push({ name: 'ip6tables', text: ip6t.stdout || '' });

    if (!sources.length) {
        return {
            checked: false,
            verdict: 'unknown',
            detail: '读不到 nftables / iptables 规则（fnOS 防火墙可能使用 XDP/eBPF 实现）',
        };
    }

    const portPattern = new RegExp(`(^|[^0-9])${port}([^0-9]|$)`);
    const denyPattern = /(drop|reject|blackhole)/i;
    const hits = [];
    for (const source of sources) {
        for (const line of source.text.split('\n')) {
            if (!portPattern.test(line)) continue;
            hits.push({ source: source.name, line: line.trim() });
        }
    }

    const denies = hits.filter((hit) => denyPattern.test(hit.line));
    if (denies.length) {
        return {
            checked: true,
            verdict: 'deny',
            detail: `${denies[0].source}: ${denies[0].line.slice(0, 160)}`,
        };
    }
    if (hits.length) {
        return {
            checked: true,
            verdict: 'allow',
            detail: `${hits[0].source}: ${hits[0].line.slice(0, 160)}`,
        };
    }
    return {
        checked: true,
        verdict: 'unknown',
        detail: `nftables / iptables 里没有针对 ${port} 的显式规则（防火墙可能就是 XDP 实现，规则不可见）`,
    };
}

/** 读取飞牛自带防火墙（/usr/trim/etc/fw.conf）。读不到就标记「无法确认」。 */
function readFirewall(port) {
    const file = '/usr/trim/etc/fw.conf';
    let raw;
    try {
        raw = fs.readFileSync(file, 'utf8');
    } catch {
        return { readable: false, enabled: null, inbound: null, outbound: null };
    }
    let parsed;
    try {
        parsed = JSON.parse(raw);
    } catch {
        return { readable: false, enabled: null, inbound: null, outbound: null };
    }
    const profile = (Array.isArray(parsed) ? parsed : [parsed]).find((item) => item && item.profile === 'default') || parsed[0] || {};
    const enabled = profile.enable === true;
    // flowdir：0 与 1 各有一组默认放行端口（5666/5667 两边都有）。
    // 这里保守地记录「该端口出现在哪一组」，由结论里说明不确定性。
    const dirs = {};
    for (const rule of profile.rules || []) {
        if (!rule || rule.allow !== true) continue;
        const list = (rule.ports && rule.ports.ranges && rule.ports.ranges.ports) || [];
        if (list.includes(Number(port))) {
            dirs[String(rule.flowdir)] = true;
        }
    }
    return { readable: true, enabled, inbound: Boolean(dirs['0']), outbound: Boolean(dirs['1']), dirs };
}

/**
 * 跑一遍诊断。
 * @returns {Promise<{ok:boolean, port:number, items:Array<{name:string,ok:boolean,detail:string,hint:string}>}>}
 */
async function diagnose(settings) {
    const items = [];
    const add = (name, ok, detail, hint) => {
        items.push({ name, ok: Boolean(ok), detail: detail || '', hint: hint || '' });
    };
    const port = Number(settings.vless.port);
    const ssPort = settings.ss && settings.ss.enabled ? Number(settings.ss.port) : 0;

    // 1) 内核
    const xray = await cores.verifyCore('xray');
    add('xray 内核', xray.ok, xray.ok ? `v${xray.version}` : (xray.detail || '未安装'),
        xray.ok ? '' : '点「检查/修复」重新安装内核，或重新安装应用。');

    // 2) 端口监听（两种协议分别检查）
    const listen = await status.collectListeners([port, settings.vless.ipv4Port, ssPort].filter(Boolean));
    if (settings.vless.enabled) {
        const hit = listen.find((item) => item.port === port);
        add(`VLESS 端口 ${port}`, Boolean(hit), hit ? `正在监听 ${hit.local}` : '没有进程监听该端口',
            hit ? '' : '到「代理服务」页点「保存并应用」；仍不行就看日志里 xray 的报错。');
    }
    if (ssPort) {
        const hitSs = listen.find((item) => item.port === ssPort);
        add(`Shadowsocks 端口 ${ssPort}`, Boolean(hitSs), hitSs ? `正在监听 ${hitSs.local}` : '没有进程监听该端口',
            hitSs ? '' : '到「代理服务」页确认 Shadowsocks 已启用并点「保存并应用」。');
    }

    // 3) IPv6 / DDNS
    const ipv6 = await status.collectIPv6();
    const localV6 = (ipv6.addresses || []).map((item) => item.address);
    add('本机 IPv6', localV6.length > 0, localV6.join(' , ') || '没有全局 IPv6 地址',
        localV6.length ? '' : '确认光猫/路由器下发了 IPv6 前缀，NAS 已获取到公网 IPv6。');

    if (settings.ddns.domain) {
        const resolved = await status.resolveDomain(settings.ddns.domain, ipv6.addresses);
        const match = resolved.resolved.some((addr) => localV6.includes(addr));
        add('DDNS 解析', match || resolved.resolved.length === 0 ? match : false,
            resolved.resolved.length ? `${settings.ddns.domain} → ${resolved.resolved.join(' , ')}` : `解析失败：${resolved.error || '无记录'}`,
            match ? '' : '手机按域名连，但域名指向的不是本机当前 IPv6。去飞牛 DDNS 里更新记录，或临时用字面 IPv6 链接测试。');
    } else if (settings.client.host) {
        add('连接地址', true, settings.client.host, '');
    } else {
        add('连接地址', localV6.length > 0, localV6[0] || '未配置 DDNS，也没有 IPv6',
            '建议填一个 DDNS 域名：运营商重拨后 IPv6 会变。');
    }

    // 3.5) 手机有没有 IPv6？没有就只能靠 IPv4 备用入口
    if (!settings.vless.listenIPv4) {
        add('IPv4 备用入口', true, '未开启（只接受 IPv6 连接）',
            '如果手机用的是没有 IPv6 的移动网络，扫码后会一直连不上。可以先在「代理服务 → 额外监听 IPv4」打开并填一个端口（例如 8444），再在路由器上把该端口映射/放行，用 IPv4 地址测试。');
    } else {
        add('IPv4 备用入口', true, `已开启，监听 ${settings.vless.ipv4Port}`, '');
    }

    // 4) 防火墙（两个协议端口都要放行）
    const fw = readFirewall(port);
    if (!fw.readable) {
        add('飞牛防火墙', true, '无法读取 /usr/trim/etc/fw.conf（可能不是 root）', '');
    } else if (!fw.enabled) {
        add('飞牛防火墙', true, '未启用', '');
    } else {
        const dirs = Object.keys(fw.dirs || {});
        const both = fw.inbound && fw.outbound;
        // fw.conf 里 flowdir 的 0/1 没有公开文档，只能确定「这个端口只出现在某一组」，
        // 不能确定是不是入站。措辞上不臆断方向，只提示「确认入站也放行」。
        add('飞牛防火墙', both,
            `已启用；TCP ${port} ${dirs.length ? `只出现在 ${dirs.map((k) => `flowdir=${k}`).join('、')} 这一组规则里` : '不在任何放行规则里'}`,
            both
                ? ''
                : `防火墙开着，而 TCP ${port} 只在其中一个方向放行。手机是「从外网连进来」，必须在**入站规则**里也允许 TCP ${port}：到「设置 → 安全 → 防火墙 → 入站规则」新增一条（协议 TCP，端口 ${port}，来源全部，允许）。改完还连不上，可以临时关掉防火墙做一次对照测试。`);
    }

    // 4.5) 内核实际规则
    const kernel = await inspectKernelRules(port);
    if (kernel.verdict === 'deny') {
        add('内核防火墙规则', false, kernel.detail,
            `有一条规则会丢弃 ${port} 的连接。到「设置 → 安全 → 防火墙」把 TCP ${port} 从入站拒绝规则里移除，或临时关闭防火墙对照测试。`);
    } else if (kernel.verdict === 'allow') {
        add('内核防火墙规则', true, kernel.detail, '');
    } else {
        add('内核防火墙规则', true, kernel.detail,
            '看不到显式拒绝规则；如果手机仍然连不上，优先检查手机侧是否拿到了 IPv6。');
    }

    // 5) 策略路由
    if (settings.route.enabled) {
        const conflict = await runtime.routeTableConflict(settings);
        if (!conflict.ok) {
            add('策略路由', false, `路由表 ${settings.route.table} 被其它程序占用：${conflict.foreign.slice(0, 2).join('；')}`,
                '换一个没用过的路由表 ID（比如 1732）再保存并应用。');
        } else {
            const health = await runtime.routeHealthy(settings);
            add('策略路由', health.ok,
                health.ok
                    ? `fwmark ${settings.route.mark} → table ${settings.route.table} → ${settings.route.gateway}`
                    : health.reason,
                health.ok ? '' : '确认网关地址正确、网关在线；点「立即修复」重建规则。');
            // 网关在线
            const gw = await core.run('ip', ['-4', 'route', 'get', String(settings.route.gateway)], { timeout: 6000 });
            const gwOk = gw.code === 0;
            add('出口网关可达', gwOk, gwOk ? (gw.stdout || '').trim().split('\n')[0] : `没有到 ${settings.route.gateway} 的路由`,
                gwOk ? '' : '网关写错了？旁路由关机了？');
        }
    } else {
        add('策略路由', true, '未启用（代理流量走 NAS 默认网关）', '');
    }

    // 6) 服务状态
    const xrayUnit = await runtime.unitState(core.UNITS.xray);
    add('代理服务', xrayUnit === 'active' || privileged.isSimulate(), `lanproxy-xray.service = ${xrayUnit}`,
        xrayUnit === 'active' ? '' : '到「日志」页看 lanproxy-xray.service 的输出。');

    // 7) 访问日志：最近有没有客户端连进来
    let accessTail = [];
    try {
        const raw = fs.readFileSync(core.paths.xrayAccess, 'utf8');
        accessTail = raw.trim().split('\n').filter(Boolean).slice(-5);
    } catch {
        accessTail = [];
    }
    add('最近的客户端连接', accessTail.length > 0,
        accessTail.length ? accessTail[accessTail.length - 1].slice(0, 160) : '访问日志里还没有来自客户端的连接记录',
        accessTail.length
            ? ''   // 有连接，问题不在入站，看下面「代理出口」
            : `如果手机已经点了连接还是看不到记录，说明请求根本没到 NAS：检查手机是否开了 IPv6、是否连的是正确域名/地址、以及路由器/运营商是否放行了 ${port} 的入站。`);

    // 7.5) 两个端口若都在，说明双协议已同时可用
    if (settings.vless.enabled && ssPort) {
        const both = listen.filter((item) => item.port === port || item.port === ssPort);
        add('双协议', both.length >= 2,
            both.length >= 2 ? `VLESS ${port} 与 Shadowsocks ${ssPort} 同时在监听` : '只有一个协议在监听',
            both.length >= 2 ? '' : '若你只用其中一个协议，可以忽略；要用兼容客户端，请确认 Shadowsocks 已启用。');
    }

    // 8) 出站：代理能不能把流量送出去（不依赖策略路由）
    const egress = await core.run('curl', ['-s', '--max-time', '6', '-o', '/dev/null', '-w', '%{http_code}', 'https://api64.ipify.org'], { timeout: 9000 });
    add('NAS 自身出网', egress.code === 0 && /^[23]/.test((egress.stdout || '').trim()),
        `HTTP ${(egress.stdout || '').trim() || '无响应'}`,
        egress.code === 0 ? '' : 'NAS 自己都上不了网时，代理必然不能用；先解决主机出网（DNS / 默认网关）。');

    const ok = items.every((item) => item.ok);
    return { ok, port, items };
}

module.exports = { diagnose, readFirewall };
