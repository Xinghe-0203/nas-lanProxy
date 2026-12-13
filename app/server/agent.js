'use strict';

/**
 * 局域网代理（lan-proxy）特权代理进程。
 *
 * 以 root 运行，监听 ${TRIM_PKGVAR}/agent.sock，提供需要特权的操作：
 *   - 读取系统状态（IPv6 地址、监听端口、路由表、DDNS 解析结果）
 *   - 安装/校验随包内核（xray / frpc）
 *   - 写入配置、生成 systemd 单元、应用策略路由与 IPv6 白名单
 *   - 启停组件、端到端自检（真实 TLS1.3 握手，不依赖主机上的其它 xray）
 *
 * Web 进程（server.js）以普通用户运行，通过本 socket 代理请求；
 * 非管理员不能调用写操作（由 server.js 校验 X-Trim-Isadmin）。
 */

const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');

const core = require('./lib/core');
const reality = require('./lib/reality');
const xray = require('./lib/xray');
const frpc = require('./lib/frpc');
const route = require('./lib/route');
const guard = require('./lib/guard');
const systemd = require('./lib/systemd');
const runtime = require('./lib/runtime');
const privileged = require('./lib/privileged');
const cores = require('./lib/cores');
const statusLib = require('./lib/status');
const diagnostics = require('./lib/diagnostics');
const qr = require('./lib/qr');

const {
    paths, UNITS, LEGACY_UNITS, log, run,
    loadSettings, saveSettings, validate, normalize,
    settingsFingerprint, saveApplied, loadPaused, setPaused, recordError, clearError,
    backupFiles, restoreFiles,
} = core;

// core 需要「生成身份」的能力；reality 是纯函数库，不反向依赖 core。
core.setIdentityFactory({
    uuid: reality.uuid,
    keyPair: reality.keyPair,
    shortId: () => reality.shortId(16),
    password: (length) => core.randomPassword(length || 24),
});

const SOCKET_PATH = process.env.LAN_PROXY_AGENT_SOCKET || path.join(paths.var, 'agent.sock');

const { unitState, unitEnabled, restartAndVerify, sleep } = runtime;

/**
 * 内核校验要 spawn 一次 35MB 的二进制（约 30ms），而状态接口会被前端反复轮询。
 * 缓存 60 秒：既不会卡页面，也不会让「内核坏了」这类问题被永久藏起来。
 */
const coreVerifyCache = new Map();
async function verifyCoreCached(kind) {
    const cached = coreVerifyCache.get(kind);
    if (cached && Date.now() - cached.at < 60 * 1000) return cached.value;
    const value = await cores.verifyCore(kind);
    coreVerifyCache.set(kind, { at: Date.now(), value });
    return value;
}

/* ------------------------------------------------------------------ */
/* 状态采集                                                            */
/* ------------------------------------------------------------------ */

async function collectStatus(settings) {
    const [proxyState, routeState, guardState, frpState] = await Promise.all([
        unitState(UNITS.xray),
        unitState(UNITS.route),
        unitState(UNITS.guard),
        unitState(UNITS.frp),
    ]);

    const ipv6 = await statusLib.collectIPv6();
    const ipv4 = await statusLib.collectIPv4();
    const vlessPorts = [settings.vless.port, settings.vless.ipv4Port].filter((p) => Number.isInteger(p) && p > 0);
    const ssPorts = settings.ss && settings.ss.enabled
        ? [settings.ss.port, settings.ss.ipv4Port].filter((p) => Number.isInteger(p) && p > 0)
        : [];
    const listenerPorts = [...new Set([...(settings.vless.enabled ? vlessPorts : []), ...ssPorts])];
    const listen = await statusLib.collectListeners(listenerPorts);
    const routing = await statusLib.collectRouting(settings);
    const legacy = await statusLib.collectLegacy();

    let ddns = null;
    if (settings.ddns.domain) ddns = await statusLib.resolveDomain(settings.ddns.domain, ipv6.addresses);

    const applied = core.loadApplied();
    const paused = core.loadPaused();
    const fingerprint = settingsFingerprint(settings);
    const dirty = !applied || applied.fingerprint !== fingerprint;

    const vlessListening = listen.some((item) => vlessPorts.includes(item.port));
    const ssListening = ssPorts.length > 0 && listen.some((item) => ssPorts.includes(item.port));
    const proxyListening = vlessListening || ssListening;
    // 最近一次错误只在 24 小时内有效：更早的错误没有参考价值，还会让提示条永久挂在页面上
    let lastError = core.readJson(paths.lastError, null);
    if (lastError && lastError.at) {
        const age = Date.now() - Date.parse(lastError.at);
        if (!Number.isFinite(age) || age > 24 * 60 * 60 * 1000) lastError = null;
    }
    const coreState = core.readJson(paths.coreState, {}) || {};
    const [xrayInfo, frpcInfo] = await Promise.all([verifyCoreCached('xray'), verifyCoreCached('frpc')]);

    const issues = [];
    if (settings.vless.enabled && !paused.proxy) {
        if (proxyState !== 'active' && !privileged.isSimulate()) {
            issues.push({ level: 'error', key: 'proxy-down', text: `代理服务未运行（${proxyState}），手机将无法连接。` });
        } else if (!privileged.isSimulate()) {
            if (settings.vless.enabled && !vlessListening) {
                issues.push({
                    level: 'error',
                    key: 'proxy-port',
                    text: `VLESS 端口 ${settings.vless.port} 没有监听，REALITY 客户端无法连接。`,
                });
            }
            if (settings.ss && settings.ss.enabled && !ssListening) {
                issues.push({
                    level: 'error',
                    key: 'ss-port',
                    text: `Shadowsocks 端口 ${settings.ss.port} 没有监听，兼容客户端无法连接。`,
                });
            }
        }
    }
    if (settings.vless.enabled && !xrayInfo.ok) {
        issues.push({
            level: 'error',
            key: 'core-missing',
            text: `xray 内核不可用（${xrayInfo.detail || '未安装'}）。点「安装内核」或重新安装应用。`,
        });
    }
    if (settings.route.enabled && paused.route === false && !privileged.isSimulate()) {
        const health = await runtime.routeHealthy(settings);
        if (!health.ok) {
            issues.push({
                level: 'warn',
                key: 'route-missing',
                text: `策略路由未生效（${health.reason}）：代理流量目前走默认网关，出口网关不一定是你要的那台。`,
            });
        }
        const conflict = await runtime.routeTableConflict(settings);
        if (!conflict.ok) {
            issues.push({
                level: 'error',
                key: 'route-conflict',
                text: `路由表 ${settings.route.table} 已被其它程序占用（${conflict.foreign.slice(0, 2).join('；')}），为保护主机网络，本应用不会接管。请换一个路由表 ID。`,
            });
        }
    }
    if (settings.guard.enabled && paused.guard === false && !(await runtime.guardHealthy())) {
        issues.push({ level: 'warn', key: 'guard-missing', text: 'IPv6 白名单未生效，公网 IPv6 入站处于放行状态。' });
    }
    if (dirty) {
        issues.push({
            level: 'warn',
            key: 'dirty',
            text: '页面里的配置还没应用：当前运行的是上一次保存时生效的配置。到「代理服务 / 网络与路由 / 中转」页点「保存并应用」即可生效。',
        });
    }
    if (ddns && settings.ddns.domain && !ddns.matches && ddns.resolved.length) {
        issues.push({
            level: 'warn',
            key: 'ddns-mismatch',
            text: `DDNS 域名解析结果与本机 IPv6 不一致：手机可能连到旧地址。检查飞牛内置 DDNS 是否在更新。`,
        });
    }

    return {
        components: {
            proxy: {
                unit: UNITS.xray, state: proxyState, enabled: await unitEnabled(UNITS.xray),
                listening: proxyListening, paused: paused.proxy,
                vlessListening, ssListening,
            },
            route: { unit: UNITS.route, state: routeState, enabled: await unitEnabled(UNITS.route), paused: paused.route },
            guard: {
                unit: UNITS.guard, state: guardState, enabled: await unitEnabled(UNITS.guard),
                tableLoaded: Boolean(routing.guardTable), paused: paused.guard,
            },
            frp: { unit: UNITS.frp, state: frpState, enabled: await unitEnabled(UNITS.frp), paused: paused.frp },
        },
        health: { ok: issues.length === 0, dirty, fingerprint, appliedAt: applied ? applied.at : '', lastError, issues },
        ipv6,
        ipv4,
        listen,
        ddns,
        routing,
        legacy,
        cores: {
            arch: cores.archName(),
            bundled: cores.bundleSupportsHost(),
            xray: { ok: xrayInfo.ok, version: xrayInfo.version, installed: fs.existsSync(paths.xrayBin), ...(coreState.xray || {}) },
            frpc: { ok: frpcInfo.ok, version: frpcInfo.version, installed: fs.existsSync(paths.frpcBin), ...(coreState.frpc || {}) },
        },
        sim: privileged.isSimulate(),
        paths: {
            settings: paths.settings,
            xrayConfig: paths.xrayConfig,
            frpcConfig: paths.frpcConfig,
            log: paths.infoLog,
            home: paths.home,
        },
    };
}

/* ------------------------------------------------------------------ */
/* 应用配置                                                            */
/* ------------------------------------------------------------------ */

async function applyAll(settings) {
    const steps = [];
    const record = (name, ok, detail) => {
        steps.push({ name, ok, detail: detail || '' });
        log(`apply ${name}: ${ok ? 'ok' : 'FAILED'} ${detail || ''}`);
        return ok;
    };

    // 0) 内核：随包分发，内容不符就覆盖（升级后能落地）
    const installed = await cores.ensureCores();
    record('安装内核', installed.ok, installed.ok
        ? `xray ${installed.xray.arch}${installed.xray.changed ? '（已更新）' : ''}，frpc ${installed.frpc.arch}${installed.frpc.changed ? '（已更新）' : ''}`
        : (installed.xray.error || installed.frpc.error || '内核安装失败'));
    if (!installed.ok) return { ok: false, steps };

    // 1) 生成配置（先备份，失败时才能回滚到上一份可用配置）
    const unitFiles = [UNITS.xray, UNITS.route, UNITS.guard, UNITS.frp].map((unit) => path.join(paths.unitDir, unit));
    const backup = backupFiles([paths.xrayConfig, paths.frpcConfig, ...unitFiles], 'pre-apply');

    let configChecked = true;
    try {
        xray.writeServerConfig(settings, paths);
        // 先让 xray 自己校验一遍配置：语法/密钥/端口任何一项不对，都不要重启服务
        const test = await run(paths.xrayBin, ['run', '-test', '-c', paths.xrayConfig], { timeout: 15000 });
        configChecked = test.code === 0;
        record('生成 xray 配置', configChecked, configChecked ? paths.xrayConfig : (test.stderr || test.stdout || '').trim().slice(0, 300));
    } catch (error) {
        record('生成 xray 配置', false, String(error && error.message));
        return { ok: false, steps };
    }
    if (!configChecked) {
        if (backup.saved.length) restoreFiles(backup.saved);
        return { ok: false, steps, backupDir: backup.dir, rolledBack: true };
    }

    if (settings.frp.enabled) {
        try {
            frpc.writeFrpcConfig(settings, paths);
            // frpc verify：配置语法错时不要启动一个反复重启的服务
            const test = await run(paths.frpcBin, ['verify', '-c', paths.frpcConfig], { timeout: 15000 });
            record('生成 frpc 配置', test.code === 0, test.code === 0 ? paths.frpcConfig : (test.stderr || test.stdout || '').trim().slice(0, 300));
            if (test.code !== 0) return { ok: false, steps, backupDir: backup.dir };
        } catch (error) {
            record('生成 frpc 配置', false, String(error && error.message));
            return { ok: false, steps };
        }
    }

    // 2) 单元文件：只写「启用」的；停用的留到停服务之后再删，
    //    否则 ExecStop 不再执行，nft 表 / ip rule 会残留。
    try {
        writeUnit(UNITS.xray, systemd.xrayUnit(settings));
        if (settings.route.enabled) {
            route.writeRouteScript(settings, paths);
            writeUnit(UNITS.route, systemd.routeUnit(settings));
        }
        if (settings.guard.enabled) {
            guard.writeGuard(settings, paths);
            writeUnit(UNITS.guard, systemd.guardUnit());
        }
        if (settings.frp.enabled) {
            writeUnit(UNITS.frp, systemd.frpcUnit(settings));
        }
        await privileged.systemctl(['daemon-reload']);
        record('写入 systemd 单元', true, 'lanproxy-*');
    } catch (error) {
        record('写入 systemd 单元', false, String(error && error.message));
        return { ok: false, steps };
    }

    // 3) 自愈定时器
    try {
        const watchdog = await runtime.ensureWatchdog(true);
        record('安装自愈定时器', true, `${core.WATCHDOG.timer}${watchdog.skipped ? '（模拟环境跳过）' : ''}`);
    } catch (error) {
        record('安装自愈定时器', false, String(error && error.message ? error.message : error));
    }

    // 4) 启用/停用并重启（重启后核对单元真的起来了）
    let proxyStart = { ok: true, detail: '' };
    if (settings.vless.enabled) {
        await privileged.systemctl(['enable', UNITS.xray]);
        proxyStart = await restartAndVerify(UNITS.xray, settings.vless.port);
        record('重启代理服务', proxyStart.ok, proxyStart.detail);
    } else {
        const stopped = await stopComponent(UNITS.xray);
        record('停止代理服务', stopped.ok, stopped.ok ? '已按配置停用' : '停止失败');
    }

    if (settings.route.enabled) {
        await privileged.systemctl(['enable', UNITS.route]);
        const routeStart = await restartAndVerify(UNITS.route);
        record('应用策略路由', routeStart.ok, routeStart.ok ? `mark ${settings.route.mark} → table ${settings.route.table} → ${settings.route.gateway}` : routeStart.detail);
    } else {
        const stopped = await stopComponent(UNITS.route, { script: paths.routeScript });
        removeUnit(UNITS.route);
        record('撤销策略路由', stopped.ok, stopped.detail);
    }

    if (settings.guard.enabled) {
        await privileged.systemctl(['enable', UNITS.guard]);
        const guardStart = await restartAndVerify(UNITS.guard);
        record('启用 IPv6 白名单', guardStart.ok, guardStart.detail);
    } else {
        const stopped = await stopComponent(UNITS.guard, { script: paths.guardScript, nftTable: 'lanproxy_guard' });
        removeUnit(UNITS.guard);
        record('关闭 IPv6 白名单', stopped.ok && !/still-present/.test(stopped.detail), stopped.detail);
    }

    if (settings.frp.enabled) {
        await privileged.systemctl(['enable', UNITS.frp]);
        const frpStart = await restartAndVerify(UNITS.frp);
        record('启动 FRP 中转', frpStart.ok, frpStart.ok ? settings.frp.serverAddr : frpStart.detail);
    } else {
        const stopped = await stopComponent(UNITS.frp);
        removeUnit(UNITS.frp);
        record('停止 FRP 中转', stopped.ok, stopped.detail);
    }

    await privileged.systemctl(['daemon-reload']);

    const ok = steps.every((step) => step.ok);

    // 5) 代理没起来：回滚到上一份可用配置，而不是把用户留在半启动状态
    if (!proxyStart.ok && backup.saved.length) {
        restoreFiles(backup.saved);
        await privileged.systemctl(['daemon-reload']);
        const recovered = await restartAndVerify(UNITS.xray, settings.vless.port, { quick: true });
        steps.push({
            name: '回滚到上一份配置',
            ok: recovered.ok,
            detail: recovered.ok
                ? `已恢复到 ${backup.dir} 中的上一份配置并重新启动`
                : `已尝试恢复上一份配置，但服务仍未启动：${recovered.detail}`,
        });
        recordError('apply', proxyStart.detail, { rollback: backup.dir, recovered: recovered.ok });
        log(`apply failed, rolled back to ${backup.dir} (recovered=${recovered.ok})`);
    } else if (!ok) {
        recordError('apply', steps.filter((step) => !step.ok).map((step) => `${step.name}: ${step.detail}`).join('；'), { backup: backup.dir });
    }

    if (steps.every((step) => step.ok)) {
        saveApplied(settings, { steps: steps.length, xray: paths.xrayConfig, frpc: paths.frpcConfig });
        for (const key of ['proxy', 'route', 'guard', 'frp']) setPaused(key, false);
        clearError();
    }

    return { ok: steps.every((step) => step.ok), steps, backupDir: backup.dir, rolledBack: !proxyStart.ok && backup.saved.length > 0 };
}

function writeUnit(unit, content) {
    if (privileged.isSimulate() || privileged.systemdDisabled() || !runtime.isRealInstall()) {
        log(`skip unit write (dev/simulate): ${unit}`);
        return;
    }
    fs.writeFileSync(path.join(paths.unitDir, unit), content, { mode: 0o644 });
}

function removeUnit(unit) {
    if (privileged.isSimulate() || privileged.systemdDisabled() || !runtime.isRealInstall()) return;
    try {
        fs.unlinkSync(path.join(paths.unitDir, unit));
    } catch {
        /* 不存在则忽略 */
    }
}

/** 绝对路径列表：agent 的 PATH 可能不含 /usr/sbin。 */
const NFT_BINS = ['/usr/sbin/nft', '/sbin/nft', '/usr/bin/nft', '/bin/nft', 'nft'];

/** 删除 nft 表。逐个尝试绝对路径，避免 PATH 不含 /usr/sbin 时静默失败。 */
async function nftDeleteTable(family, name) {
    if (privileged.isSimulate()) return true;
    const list = await run('nft', ['list', 'table', family, name], { timeout: 8000 });
    if (list.code !== 0) return true;
    for (const bin of NFT_BINS) {
        const result = await run(bin, ['delete', 'table', family, name], { timeout: 8000 });
        if (result.code === 0) return true;
    }
    const again = await run('nft', ['list', 'table', family, name], { timeout: 8000 });
    return again.code !== 0;
}

/**
 * 停用一个组件：先 stop（触发 ExecStop），再 disable，最后跑清理脚本兜底。
 * 不能只依赖 `disable --now`：单元文件被删后 daemon-reload 会卸掉单元，
 * ExecStop 不执行，nft 表 / ip rule 就会残留。
 */
async function stopComponent(unit, cleanup = {}) {
    const before = await unitState(unit);
    const stop = await privileged.systemctl(['stop', unit], { allowLegacy: cleanup.allowLegacy === true });
    await privileged.systemctl(['disable', unit]).catch(() => {});
    const after = await unitState(unit);
    const ok = stop.code === 0 || after === 'inactive' || after === 'unknown';
    const notes = before === after && stop.code !== 0 ? ['already-stopped'] : [];
    if (cleanup.script && fs.existsSync(cleanup.script)) {
        if (privileged.isSimulate()) {
            notes.push('script=simulated');
        } else {
            const removed = await run('bash', [cleanup.script, 'remove'], { timeout: 20000 });
            notes.push(`script rc=${removed.code}`);
        }
    }
    if (cleanup.nftTable) {
        const gone = await nftDeleteTable('ip6', cleanup.nftTable);
        notes.push(`nft=${gone ? 'cleaned' : 'still-present'}`);
    }
    return { ok, detail: notes.join(', ') };
}

/* ------------------------------------------------------------------ */
/* 自检                                                                */
/* ------------------------------------------------------------------ */

/**
 * 端到端自检：用随包 xray 作为客户端，经 VLESS+REALITY 回连本机服务端，
 * 再访问本机 Web 与公网，验证「客户端 → 服务端 → 出网」整条链路。
 *
 * 不写死任何 IP：LAN 探测用本机自己的 LAN 地址 + 实际在监听的端口；
 * 挑不出可确认的端口就跳过，不制造假故障。
 */
/** 找一个空闲的本机端口（自检客户端用；避免固定端口被别的程序占用）。 */
async function freePort(preferred = 19080) {
    const net = require('node:net');
    const isFree = (port) => new Promise((resolve) => {
        const probe = net.createServer();
        probe.once('error', () => resolve(false));
        probe.once('listening', () => probe.close(() => resolve(true)));
        probe.listen(port, '127.0.0.1');
    });
    if (await isFree(preferred)) return preferred;
    for (let i = 0; i < 20; i += 1) {
        const port = 0;   // 让内核挑
        const picked = await new Promise((resolve) => {
            const probe = net.createServer();
            probe.once('error', () => resolve(0));
            probe.listen(port, '127.0.0.1', () => {
                const value = probe.address().port;
                probe.close(() => resolve(value));
            });
        });
        if (picked) return picked;
    }
    return preferred;
}

/**
 * 跑一次「回环 → 服务端 → 出口」验证，返回该协议的检查项。
 * @param {object} settings
 * @param {{label:string, port:number, config:(socksPort:number)=>object, tag:string}} spec
 */
async function tunnelCheck(settings, spec) {
    const checks = [];
    const push = (name, ok, detail) => {
        checks.push({ name, ok, detail: detail || '' });
        return ok;
    };
    const socksPort = await freePort(spec.preferredSocksPort || 19080);
    const configFile = path.join(paths.runDir, `selftest-${spec.tag}.json`);

    const listen = await statusLib.collectListeners([spec.port, settings.vless.ipv4Port]);
    const hit = listen.find((item) => item.port === spec.port);
    push(`${spec.label} 端口监听`, Boolean(hit), hit ? `端口 ${hit.port}` : `未发现 ${spec.port}`);
    if (!hit) return { checks, socksPort, ok: false };

    push(`${spec.label} 链路`, true, `回环 127.0.0.1:${spec.port}（${spec.handshake || '真实握手'}）`);

    fs.mkdirSync(paths.runDir, { recursive: true });
    fs.writeFileSync(configFile, JSON.stringify(spec.config(socksPort), null, 2), { mode: 0o600 });

    const { spawn } = require('node:child_process');
    const child = spawn(paths.xrayBin, ['run', '-c', configFile], { stdio: 'ignore' });
    try {
        let ready = false;
        for (let i = 0; i < 40; i += 1) {
            const probe = await run('bash', ['-c', `ss -tln | grep -q ":${socksPort} "`], { timeout: 4000 });
            if (probe.code === 0) { ready = true; break; }
            await sleep(150);
        }
        if (!ready) {
            push(`${spec.label} 自检客户端`, false, `未就绪（端口 ${socksPort} 或配置有误）`);
            return { checks, socksPort, ok: false };
        }

        // 经该协议访问局域网（不要求 200，能建立 TCP 就说明链路通）
        const ipv4 = (await statusLib.collectIPv4()).filter((item) => !item.virtual);
        const lanHost = ipv4[0] ? ipv4[0].address : '';
        if (lanHost) {
            let lanOk = false;
            let lanDetail = '';
            for (const port of [5666, 80, 443]) {
                const result = await run('curl', ['-s', '-o', '/dev/null', '-w', '%{http_code}', '--max-time', '5',
                    '--connect-timeout', '4', '-x', `socks5h://127.0.0.1:${socksPort}`, `http://${lanHost}:${port}/`], { timeout: 8000 });
                const connected = (result.code === 0 || result.code === 22) && result.stdout.trim() !== '000';
                if (connected) {
                    lanOk = true;
                    lanDetail = `http://${lanHost}:${port}/ → HTTP ${result.stdout.trim()}`;
                    break;
                }
                if (!lanDetail) lanDetail = `http://${lanHost}:${port}/ 无响应`;
            }
            push(`${spec.label} 经代理访问局域网`, lanOk, lanOk ? lanDetail : lanDetail);
        }

        // 经该协议出网
        let egressIp = '';
        for (const url of ['https://api64.ipify.org', 'http://ifconfig.me/ip', 'http://icanhazip.com']) {
            const egress = await run('curl', ['-s', '--max-time', '6', '--connect-timeout', '5',
                '-x', `socks5h://127.0.0.1:${socksPort}`, url], { timeout: 9000 });
            const value = (egress.stdout || '').trim();
            if (egress.code === 0 && /^[0-9a-fA-F.:]+$/.test(value) && value.length >= 5) {
                egressIp = value;
                break;
            }
        }
        push(`${spec.label} 经代理出网`, Boolean(egressIp),
            egressIp ? `出口 IP ${egressIp}` : '取不到出口 IP（见下方「出口诊断」）');
        return { checks, socksPort, ok: checks.every((c) => c.ok), egressIp, lanHost };
    } finally {
        child.kill('SIGTERM');
    }
}



/**
 * 端到端自检：每个启用的协议各跑一遍，最后再量一次 NAS 自身出网。
 * 结果按「协议」分组，页面可以分两栏展示。
 */
async function selfTest(settings) {
    const started = Date.now();
    const checks = [];
    const groups = [];

    const push = (name, ok, detail) => {
        checks.push({ name, ok, detail: detail || '' });
        return ok;
    };

    if (!fs.existsSync(paths.xrayBin)) {
        push('xray 内核存在', false, paths.xrayBin);
        return { ok: false, checks, groups, elapsedMs: Date.now() - started };
    }
    push('xray 内核存在', true, paths.xrayBin);

    if (privileged.isSimulate()) {
        push('模拟模式', false, '当前为模拟环境，不执行真实回连自检');
        return { ok: false, checks, groups, elapsedMs: Date.now() - started };
    }

    const host = settings.client.host || settings.ddns.domain || '127.0.0.1';
    const target = '127.0.0.1';   // 回环：不依赖 IPv6 入站是否放行，但握手与转发都是真跑的

    if (settings.vless.enabled) {
        const run1 = await tunnelCheck(settings, {
            tag: 'vless',
            label: 'VLESS',
            port: settings.vless.port,
            handshake: '真实 TLS1.3 + REALITY 握手',
            config: (socksPort) => xray.clientConfig(settings, target, settings.vless.port, socksPort),
        });
        groups.push({ protocol: 'vless', label: 'VLESS + REALITY', ok: run1.ok, checks: run1.checks });
        checks.push(...run1.checks);
    }

    if (settings.ss && settings.ss.enabled) {
        const run2 = await tunnelCheck(settings, {
            tag: 'ss',
            label: 'Shadowsocks',
            port: settings.ss.port,
            preferredSocksPort: 19090,
            handshake: `${settings.ss.method} 加密`,
            config: (socksPort) => xray.ssClientConfig(settings, target, settings.ss.port, socksPort),
        });
        groups.push({ protocol: 'ss', label: 'Shadowsocks', ok: run2.ok, checks: run2.checks });
        checks.push(...run2.checks);
    }

    // NAS 自身出网（作为对照：它不通，代理一定不通）
    const direct = await run('curl', ['-s', '--max-time', '6', '--connect-timeout', '5',
        'https://api64.ipify.org'], { timeout: 9000 });
    const directIp = (direct.stdout || '').trim();
    const directOk = direct.code === 0 && /^[0-9a-fA-F.:]+$/.test(directIp) && directIp.length >= 5;
    push('NAS 自身出网', directOk, directOk ? `直连出口 IP ${directIp}` : 'NAS 自己上不了网（先查默认网关 / DNS）');

    return {
        ok: checks.every((check) => check.ok),
        checks,
        groups,
        host,
        elapsedMs: Date.now() - started,
    };
}

/* ------------------------------------------------------------------ */
/* 对外动作                                                            */
/* ------------------------------------------------------------------ */

/** 读取文件末尾若干行（不把整个日志读进内存）。 */
function tailFile(file, lines) {
    try {
        const stat = fs.statSync(file);
        const maxBytes = 256 * 1024;
        const start = Math.max(0, stat.size - maxBytes);
        const fd = fs.openSync(file, 'r');
        const buffer = Buffer.alloc(stat.size - start);
        fs.readSync(fd, buffer, 0, buffer.length, start);
        fs.closeSync(fd);
        return buffer.toString('utf8').split('\n').slice(-lines).join('\n');
    } catch {
        return '';
    }
}

/** 客户端分享数据（链接 / 二维码 / 覆写脚本）。 */
function buildClientData(settings, params, ipv6, ipv4) {
    const host = params.host || settings.client.host || settings.ddns.domain;
    const literal = params.literal || (settings.client.includeIpLiteral ? (ipv6.addresses[0] ? ipv6.addresses[0].address : '') : '');
    // 既没填域名、也没有 IPv6（例如家里没有公网 IPv6）时，退到本机 LAN IPv4：
    // 至少能生成一条可用的内网测试链接，而不是让页面空着。
    const realV4 = (ipv4 || []).filter((item) => !item.virtual);
    const lanFallback = realV4[0] ? realV4[0].address : ((ipv4 && ipv4[0]) ? ipv4[0].address : '');
    const primary = host || literal || lanFallback;
    const ss = settings.ss || {};
    const v = settings.vless || {};

    // DDNS 与本机 IPv6 是否一致：不一致时优先给字面地址，否则手机连到旧地址必然超时
    const localV6 = (ipv6.addresses || []).map((item) => item.address);
    const ddnsStale = Boolean(
        settings.ddns.domain
        && localV6.length > 0
        && !localV6.some((addr) => String(addr).toLowerCase() === String(host || '').toLowerCase())
        && host
        && !/^[0-9a-f:]+$/i.test(host) && !/^\d+\.\d+\.\d+\.\d+$/.test(host),
    );
    // 域名指向旧地址时，默认改用字面 IPv6：这是唯一「现在就一定能连上」的写法
    const preferred = ddnsStale && literal ? literal : primary;

    const vlessWarning = ddnsStale
        ? `DDNS 域名 ${settings.ddns.domain} 解析到的地址与本机当前 IPv6 不一致，已改用字面地址 ${literal}。请到「设置 → 网络 → DDNS」触发一次更新。`
        : '';

    return {
        nodeName: settings.client.nodeName,
        host: preferred,
        domainHost: host,
        literal,
        ddnsStale,
        vlessWarning,
        protocols: {
            vless: {
                enabled: v.enabled !== false,
                port: v.port,
                link: v.enabled !== false && preferred ? reality.vlessLink(settings, preferred) : '',
                literalLink: v.enabled !== false && literal ? reality.vlessLink(settings, literal) : '',
                clashSnippet: v.enabled !== false ? reality.clashSnippet(settings, preferred) : '',
                flclashOverride: v.enabled !== false ? reality.flclashOverride(settings, preferred) : '',
                qrSvg: v.enabled !== false && preferred ? qr.qrSvg(reality.vlessLink(settings, preferred), { scale: 5 }) : '',
            },
            ss: {
                enabled: ss.enabled !== false,
                port: ss.port,
                link: ss.enabled !== false && preferred ? reality.ssLink(settings, preferred) : '',
                literalLink: ss.enabled !== false && literal ? reality.ssLink(settings, literal) : '',
                legacyLink: ss.enabled !== false && preferred ? reality.ssLinkLegacy(settings, preferred) : '',
                clashSnippet: ss.enabled !== false ? reality.ssClashSnippet(settings, preferred) : '',
                qrSvg: ss.enabled !== false && preferred ? qr.qrSvg(reality.ssLink(settings, preferred), { scale: 5 }) : '',
                method: ss.method || '',
                udp: ss.udp !== false,
            },
        },
    };
}


const actions = {
    async apply({ settings }) {
        const check = validate(settings);
        if (!check.ok) return { ok: false, errors: check.errors, steps: [] };
        saveSettings(check.settings);
        return applyAll(check.settings);
    },

    async 'settings.get'() {
        return { ok: true, settings: loadSettings() };
    },

    async 'settings.save'({ settings }) {
        const check = validate(settings);
        if (!check.ok) return { ok: false, errors: check.errors };
        saveSettings(check.settings);
        return { ok: true, settings: check.settings, errors: [] };
    },

    /** 重新生成身份：UUID + REALITY 密钥对 + shortId（需「保存并应用」后生效）。 */
    async 'identity.regenerate'({ settings }) {
        const pair = reality.keyPair();
        const next = normalize({
            ...settings,
            vless: {
                ...settings.vless,
                uuid: reality.uuid(),
                reality: { ...settings.vless.reality, privateKey: pair.privateKey, publicKey: pair.publicKey, shortId: reality.shortId(16) },
            },
        });
        saveSettings(next);
        log('identity.regenerate: 已生成新的 UUID / REALITY 密钥（需保存并应用后生效）');
        return { ok: true, settings: next, steps: [{ name: '更换身份', ok: true, detail: '保存并应用后生效，旧节点会失效' }] };
    },

    /** 换一个 REALITY 伪装站点（dest / serverName）。 */
    async 'reality.pick'({ settings, params }) {
        const pick = params && params.dest ? String(params.dest) : '';
        const next = normalize({
            ...settings,
            vless: {
                ...settings.vless,
                reality: { ...settings.vless.reality, dest: pick, serverName: pick.split(':')[0] },
            },
        });
        saveSettings(next);
        return { ok: true, settings: next, steps: [{ name: '伪装站点', ok: true, detail: pick }] };
    },

    /** 安装/校验随包内核。 */
    async 'cores.ensure'() {
        coreVerifyCache.clear();
        const result = await cores.ensureCores({ force: true });
        return {
            ok: result.ok,
            steps: [
                { name: 'xray 内核', ok: result.xray.ok, detail: result.xray.ok ? `${result.xray.arch}${result.xray.changed ? '（已更新）' : '（已是最新）'}` : result.xray.error },
                { name: 'frpc 内核', ok: result.frpc.ok, detail: result.frpc.ok ? `${result.frpc.arch}${result.frpc.changed ? '（已更新）' : '（已是最新）'}` : result.frpc.error },
            ],
        };
    },

    async 'service.start'({ unit, settings }) {
        const key = runtime.UNIT_KEYS[unit];
        if (key) setPaused(key, false);
        await privileged.systemctl(['enable', unit]);
        const port = unit === UNITS.xray && settings.vless.enabled ? settings.vless.port : null;
        const result = await restartAndVerify(unit, port);
        if (!result.ok && key) setPaused(key, true);
        return { ok: result.ok, steps: [{ name: `启动 ${unit}`, ok: result.ok, detail: result.detail }] };
    },

    async 'service.stop'({ unit }) {
        const key = runtime.UNIT_KEYS[unit];
        if (key) setPaused(key, true);
        const result = await privileged.systemctl(['disable', '--now', unit]);
        return {
            ok: result.code === 0,
            steps: [{
                name: `停止 ${unit}`,
                ok: result.code === 0,
                detail: result.code === 0 ? '已手动停止，看门狗不会自动拉起；重新「保存并应用」可恢复。' : (result.stderr || '').trim(),
            }],
        };
    },

    async 'service.restart'({ unit, settings }) {
        const key = runtime.UNIT_KEYS[unit];
        if (key) setPaused(key, false);
        const port = unit === UNITS.xray && settings.vless.enabled ? settings.vless.port : null;
        const result = await restartAndVerify(unit, port);
        return { ok: result.ok, steps: [{ name: `重启 ${unit}`, ok: result.ok, detail: result.detail }] };
    },

    /**
     * 自愈：把运行状态收敛回配置描述的样子（页面「立即修复」）。
     * 返回里必须同时说明「运行态是否收敛」和「配置是否仍未应用」。
     */
    /**
     * 自愈：把运行状态收敛回配置描述的样子（页面「立即修复」）。
     *
     * 关键修复：以前「配置未应用」会让这个动作永远返回 ok=false，于是提示条上的
     * 「立即修复」点了没反应、也关不掉。现在若只是「配置未应用」，就直接把配置应用掉
     * —— 用户点「修复」的意图就是「让它好起来」，不需要再点第二次「保存并应用」。
     */
    async 'runtime.reconcile'({ settings, applyIfDirty }) {
        const result = await runtime.reconcileAll(settings, { reason: 'manual' });
        const appliedBefore = core.loadApplied();
        const dirtyBefore = !appliedBefore || appliedBefore.fingerprint !== settingsFingerprint(settings);
        const steps = result.actions.length
            ? result.actions.map((item) => ({ name: item.name, ok: item.ok, detail: item.detail }))
            : [{ name: '检查运行状态', ok: true, detail: result.skipped ? '模拟环境，未接触系统服务' : '运行态一切正常，无需修复' }];

        let appliedNow = false;
        if (dirtyBefore && applyIfDirty !== false) {
            const applied = await applyAll(settings);
            appliedNow = applied.ok;
            steps.push({
                name: '应用未生效的配置',
                ok: applied.ok,
                detail: applied.ok
                    ? '已把页面上的配置应用并写入运行态'
                    : (applied.steps || []).filter((x) => !x.ok).map((x) => `${x.name}：${x.detail}`).join('；'),
            });
            if (applied.ok) core.clearError();
        }

        const appliedAfter = core.loadApplied();
        const dirty = !appliedAfter || appliedAfter.fingerprint !== settingsFingerprint(settings);

        if (result.ok && dirty) {
            steps.push({
                name: '配置尚未应用',
                ok: false,
                detail: '运行态已收敛，但配置仍未应用。到对应页面点「保存并应用」。',
            });
        }
        return { ok: result.ok && !dirty, reconciled: result.ok, dirty, appliedNow, steps };
    },

    /** 清掉「最近一次错误」——它只该是提示，不该永远挂在提示条上。 */
    async 'error.clear'() {
        core.clearError();
        return { ok: true, steps: [{ name: '清除错误记录', ok: true, detail: '' }] };
    },

    async 'selftest'(params, ctx) {
        return selfTest(params.settings || ctx.settings);
    },

    /** 网络诊断：只读，逐项给出事实与建议。 */
    async 'diagnose'(params, ctx) {
        return diagnostics.diagnose(params.settings || ctx.settings);
    },

    async 'client.configs'({ settings, params }) {
        const ipv6 = await statusLib.collectIPv6();
        const ipv4 = await statusLib.collectIPv4();
        const data = buildClientData(settings, params || {}, ipv6, ipv4);
        return {
            ok: true,
            data: { ...data, hasPublicAddress: Boolean(data.host && (settings.ddns.domain || settings.client.host || data.literal)) },
        };
    },

    async 'ipv6.refresh'() {
        return { ok: true, ipv6: await statusLib.collectIPv6() };
    },

    async 'legacy.cleanup'() {
        const stopped = [];
        for (const unit of LEGACY_UNITS) {
            const state = await unitState(unit);
            if (state === 'active' || state === 'failed') {
                // 这个动作的目的就是停用旧部署，显式放行 legacy 单元
                await privileged.systemctl(['disable', '--now', unit], { allowLegacy: true }).catch(() => {});
                removeUnit(unit);
                stopped.push(unit);
            }
        }
        await privileged.systemctl(['daemon-reload']);
        return {
            ok: true,
            steps: [{ name: '清理旧手工部署', ok: true, detail: stopped.length ? `已停用：${stopped.join(', ')}` : '没有发现运行中的旧服务' }],
        };
    },

    /** 最近的访问日志（谁连进来了）。只读，普通用户可见。 */
    async 'accesslog.read'({ lines }) {
        const count = Math.min(Number(lines) || 20, 200);
        const text = tailFile(paths.xrayAccess, count);
        return { ok: true, log: text || '（还没有访问记录：说明没有任何客户端连进来过）' };
    },

    async 'logs.read'({ unit, lines }) {
        const count = Math.min(Number(lines) || 100, 1000);
        const result = await privileged.systemctl(['status', unit, '--no-pager', '-n', String(count)]);
        const output = [result.stdout, result.stderr].filter(Boolean).join('\n');
        return { ok: true, log: output };
    },

    /** 应用自身的日志 + 健康快照 + 最近错误，一站式排查。 */
    async 'applog.read'({ lines }) {
        const count = Math.min(Number(lines) || 300, 3000);
        const health = core.readJson(paths.health, null);
        const paused = loadPaused();
        const applied = core.loadApplied();
        const parts = [];
        parts.push('===== 运行状态 =====');
        parts.push(`版本        : ${core.APP_VERSION}`);
        parts.push(`时间        : ${new Date().toISOString()}`);
        parts.push(`配置指纹    : ${settingsFingerprint(core.loadSettings())}`);
        parts.push(`已应用指纹  : ${applied ? applied.fingerprint : '（从未成功应用）'}`);
        parts.push(`手动暂停    : ${Object.entries(paused).filter(([, value]) => value).map(([key]) => key).join(', ') || '无'}`);
        parts.push(`模拟模式    : ${privileged.isSimulate() ? '是' : '否'}`);
        if (health) parts.push(`看门狗      : ${health.ok ? 'ok' : 'FAIL'} @ ${health.at}${health.actions && health.actions.length ? `（${health.actions.map((item) => `${item.name}:${item.ok ? 'ok' : 'fail'}`).join(', ')}）` : ''}`);
        // 最近一次错误只在 24 小时内有效：更早的错误没有参考价值，还会让提示条永久挂在页面上
    let lastError = core.readJson(paths.lastError, null);
    if (lastError && lastError.at) {
        const age = Date.now() - Date.parse(lastError.at);
        if (!Number.isFinite(age) || age > 24 * 60 * 60 * 1000) lastError = null;
    }
        if (lastError) parts.push(`最近错误    : [${lastError.scope}] ${lastError.message} @ ${lastError.at}`);
        parts.push('');
        parts.push(`===== 最近 API 调用（最多 ${API_LOG_LIMIT} 条） =====`);
        const apiLog = core.readJson(paths.apiLog, []) || [];
        if (apiLog.length === 0) parts.push('（暂无记录）');
        for (const item of apiLog.slice(-30)) {
            parts.push(`${item.at}  ${item.action}  ${item.ms}ms${item.error ? `  错误: ${item.error}` : ''}`);
        }
        parts.push('');
        parts.push(`===== 应用日志（末 ${count} 行） =====`);
        parts.push(tailFile(paths.infoLog, count) || '（暂无日志）');
        return { ok: true, log: parts.join('\n'), health, lastError, paused };
    },
};

/* ------------------------------------------------------------------ */
/* socket 服务                                                         */
/* ------------------------------------------------------------------ */

const API_LOG_LIMIT = 100;

/** 心跳类请求不写审计也不写 info.log（否则会把真正的记录冲掉）。 */
const API_LOG_SKIP = new Set(['ping']);

function recordAction(action, took, error) {
    if (API_LOG_SKIP.has(action)) return;
    try {
        const list = core.readJson(paths.apiLog, []) || [];
        list.push({ at: new Date().toISOString(), action, ms: took, error: error || '' });
        while (list.length > API_LOG_LIMIT) list.shift();
        core.writeJson(paths.apiLog, list);
    } catch {
        /* 记录失败不影响主流程 */
    }
}

async function handleRequest(request, settings) {
    const { action, params = {} } = request;
    if (action === 'ping') return { ok: true, pong: Date.now() };
    if (action === 'status') return collectStatus(settings);
    if (action === 'settings.get') return { settings };
    if (action === 'settings.save') return actions['settings.save']({ settings: params.settings });
    if (action === 'client.configs') return actions['client.configs']({ settings, params });
    if (action === 'ipv6.refresh') return actions['ipv6.refresh']();
    if (action === 'cores.ensure') return actions['cores.ensure']();
    if (action === 'selftest') return actions.selftest({ settings });
    if (action === 'diagnose') return actions.diagnose({ settings });

    const handler = actions[action];
    if (!handler) return { ok: false, error: `未知操作：${action}` };
    const payload = { ...params, settings: params.settings || settings };
    return handler(payload, { settings });
}

function serve() {
    core.ensureDirs();
    // 启动时就把配置（含首次生成的 UUID / REALITY 密钥）落盘：
    // 否则「socket 已出现、settings 还没写」的窗口里，页面与冒烟测试都可能读到空配置。
    try {
        core.loadSettings();
    } catch (error) {
        log(`settings init failed: ${error && error.message ? error.message : error}`);
    }
    try {
        fs.unlinkSync(SOCKET_PATH);
    } catch {
        /* 不存在则忽略 */
    }
    const server = net.createServer((socket) => {
        let buffer = '';
        socket.on('data', async (chunk) => {
            buffer += chunk.toString('utf8');
            let index = buffer.indexOf('\n');
            if (index < 0) return;
            const line = buffer.slice(0, index);
            buffer = buffer.slice(index + 1);
            let response;
            const started = Date.now();
            let actionName = 'unknown';
            try {
                const request = JSON.parse(line);
                actionName = String(request.action || 'unknown');
                const settings = loadSettings();
                const result = await handleRequest(request, settings);
                response = { ok: true, ...result };
            } catch (error) {
                response = { ok: false, error: String(error && error.message ? error.message : error) };
                log(`api !! ${actionName}: ${response.error}`);
            }
            const took = Date.now() - started;
            if (actionName !== 'ping') {
                log(`api <- ${actionName} (${took}ms)${response && response.ok === false ? ' FAILED' : ''}`);
            }
            recordAction(actionName, took, response && response.ok === false ? response.error : '');
            socket.write(`${JSON.stringify(response)}\n`);
        });
        socket.on('error', () => {});
    });

    server.listen(SOCKET_PATH, () => {
        try {
            fs.chmodSync(SOCKET_PATH, 0o660);
        } catch {
            /* chmod 失败不阻塞 */
        }
        const gid = Number(process.env.LAN_PROXY_SOCKET_GID || process.env.TRIM_GID || 0);
        if (Number.isInteger(gid) && gid > 0) {
            try {
                fs.chownSync(SOCKET_PATH, 0, gid);
            } catch (error) {
                log(`chown agent socket failed (gid=${gid}): ${error && error.message ? error.message : error}`);
            }
        } else {
            log('no socket gid provided; agent socket stays root:root (web process may be unable to connect)');
        }
        log(`agent ready on unix:${SOCKET_PATH} (simulate=${privileged.isSimulate()})`);

        // 开箱即用：随包内核在启动时就装好，页面一打开就能生成可用的分享链接。
        // 幂等：按 sha256 比对，没换内核时一次都不重复拷贝。
        cores.ensureCores().then((result) => {
            if (!result.ok) log(`core install failed: ${result.xray.error || result.frpc.error}`);
            else if (result.xray.changed || result.frpc.changed) log('cores installed from bundle');
        }).catch((error) => log(`core install crashed: ${error && error.message}`));

        // 启动即收敛：升级/重装/重启后，单元可能已被清掉，这里按配置重建。
        setTimeout(() => {
            runStartupReconcile();
        }, 300);
    });

    // 兜底巡检：与 systemd 定时器同频，两边都有单实例锁，不会互相重启服务。
    let lastReconcileAt = 0;
    const monitor = setInterval(() => {
        if (Date.now() - lastReconcileAt < 45 * 1000) return;
        lastReconcileAt = Date.now();
        runStartupReconcile('monitor').catch(() => {});
    }, 60 * 1000);
    monitor.unref();

    const shutdown = () => {
        clearInterval(monitor);
        server.close(() => process.exit(0));
        setTimeout(() => process.exit(0), 2000).unref();
    };
    process.on('SIGTERM', shutdown);
    process.on('SIGINT', shutdown);
}

/** 启动 / 周期收敛，任何异常都只记录日志，绝不拖垮 agent。 */
async function runStartupReconcile(reason = 'agent-start') {
    try {
        const settings = loadSettings();
        core.rotateLog();
        // 上次失败后 5 分钟内不重复刷日志，避免每 3 分钟刷一遍同样的错误
        const last = core.readJson(paths.lastError, null);
        const recentFailure = last && last.scope === 'reconcile'
            && Date.now() - Date.parse(last.at || 0) < 5 * 60 * 1000;
        const result = await runtime.reconcileAll(settings, { reason });
        if (!result.ok && !recentFailure) {
            core.recordError('reconcile', result.actions.filter((item) => !item.ok).map((item) => `${item.name}: ${item.detail}`).join('；'));
        }
    } catch (error) {
        log(`reconcile failed: ${error && error.stack ? error.stack : error}`);
    }
}

// 进程级兜底：未捕获异常必须留下日志，而不是静默退出
process.on('uncaughtException', (error) => {
    log(`uncaughtException: ${error && error.stack ? error.stack : error}`);
});
process.on('unhandledRejection', (error) => {
    log(`unhandledRejection: ${error && error.stack ? error.stack : error}`);
});

serve();
