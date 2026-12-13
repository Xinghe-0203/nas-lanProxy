'use strict';

/**
 * 运行时收敛与自愈。
 *
 * systemd 单元不是安装包自带的，而是「保存并应用」时生成的。升级、重装、
 * 用户手工删了单元之后，必须有东西把服务按配置拉回来 —— 否则页面能打开、
 * 代理却已经死了。这里提供幂等的收敛逻辑：
 *
 *   reconcileAll(settings)
 *     1. 内核/配置/单元缺失就补；
 *     2. 该跑的组件没跑就重启；
 *     3. 策略路由规则、IPv6 白名单表丢了就重建；
 *     4. 用户主动「停止」过的组件（paused）不碰。
 *
 * 所有 systemctl / nft 调用都经过 privileged.js：
 * 单元白名单 + 模拟模式，保证测试与开发环境不会碰到真实服务。
 */

const fs = require('node:fs');
const path = require('node:path');

const core = require('./core');
const xray = require('./xray');
const frpc = require('./frpc');
const route = require('./route');
const guard = require('./guard');
const systemd = require('./systemd');
const privileged = require('./privileged');

const { paths, UNITS, log, run, loadPaused } = core;

/** systemd 单元 → 暂停状态里的键。 */
const UNIT_KEYS = {
    [UNITS.xray]: 'proxy',
    [UNITS.route]: 'route',
    [UNITS.guard]: 'guard',
    [UNITS.frp]: 'frp',
};

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

async function unitState(unit) {
    if (privileged.isSimulate()) return 'inactive';
    const result = await privileged.systemctl(['is-active', unit]);
    const active = (result.stdout || '').trim();
    if (result.code === 0 && active === 'active') return 'active';
    if (active === 'failed') return 'failed';
    if (active === 'inactive' || active === 'dead') return 'inactive';
    return 'unknown';
}

async function unitEnabled(unit) {
    if (privileged.isSimulate()) return false;
    const result = await privileged.systemctl(['is-enabled', unit]);
    const state = (result.stdout || '').trim();
    return state === 'enabled' || state === 'enabled-runtime' || state === 'static';
}

async function unitMainPid(unit) {
    const result = await privileged.systemctl(['show', unit, '-p', 'MainPID', '--value']);
    const pid = Number((result.stdout || '').trim());
    return Number.isInteger(pid) && pid > 0 ? pid : 0;
}

/** 列出监听指定 TCP 端口的进程 PID（模拟模式下返回空）。 */
async function portOwners(port) {
    if (!Number.isInteger(port) || port <= 0) return [];
    if (privileged.isSimulate()) return [];
    const result = await run('ss', ['-tlnpH'], { timeout: 8000 });
    const pids = new Set();
    for (const line of (result.stdout || '').split('\n')) {
        if (!new RegExp(`:${port}\\s`).test(line)) continue;
        for (const match of line.matchAll(/pid=(\d+)/g)) pids.add(Number(match[1]));
    }
    return [...pids];
}

async function pidNames(pids) {
    if (!pids.length) return [];
    const result = await run('ps', ['-o', 'pid=,comm=', '-p', pids.join(',')], { timeout: 8000 });
    const map = new Map();
    for (const line of (result.stdout || '').trim().split('\n')) {
        const match = line.trim().match(/^(\d+)\s+(.+)$/);
        if (match) map.set(Number(match[1]), match[2]);
    }
    return pids.map((pid) => map.get(pid) || '');
}

async function waitForPort(port, timeoutMs = 12000) {
    if (privileged.isSimulate()) return [1];
    const deadline = Date.now() + timeoutMs;
    let owners = [];
    while (Date.now() < deadline) {
        owners = await portOwners(port);
        if (owners.length > 0) return owners;
        await sleep(200);
    }
    return owners;
}

/**
 * 重启单元并确认真的进入 active；端口类单元还要求端口真的在监听、
 * 且没有别的进程同时监听（SO_REUSEPORT 会让连接随机失败）。
 */
async function restartAndVerify(unit, port, options = {}) {
    const quick = options.quick === true;
    if (privileged.isSimulate()) {
        await privileged.systemctl(['restart', unit]);
        return { ok: true, detail: '（模拟模式，未真正重启）' };
    }
    const restart = await privileged.systemctl(['restart', unit]);
    if (restart.code !== 0) {
        return { ok: false, detail: (restart.stderr || restart.stdout || 'systemctl restart 失败').trim().slice(0, 300) };
    }

    let state = 'unknown';
    const stateDeadline = Date.now() + (quick ? 4000 : 8000);
    while (Date.now() < stateDeadline) {
        state = await unitState(unit);
        if (state === 'active' || state === 'failed') break;
        await sleep(200);
    }

    if (state !== 'active') {
        const journal = await run('journalctl', ['-u', unit, '--no-pager', '-n', '8'], { timeout: 8000 });
        const tail = (journal.stdout || '').trim().split('\n').slice(-3).join(' | ');
        const owners = port ? await portOwners(port) : [];
        let hint = '';
        if (port && owners.length > 0) {
            const names = await pidNames(owners);
            hint = `端口 ${port} 已被其它进程占用（${owners
                .map((pid, i) => `${pid}${names[i] ? ` ${names[i]}` : ''}`)
                .join(', ')}），请先停用占用者后重试。`;
        } else if (/No such file or directory|203\/EXEC/.test(tail)) {
            hint = '找不到内核可执行文件，请到「总览」页重新安装内核。';
        } else if (/Address already in use|bind/i.test(tail)) {
            hint = `端口 ${port || ''} 被占用，服务无法监听。`;
        }
        return { ok: false, detail: hint || `服务未能启动：${tail || '未知原因'}` };
    }

    if (!port) return { ok: true, detail: '' };

    const owners = await waitForPort(port, quick ? 5000 : 12000);
    if (owners.length === 0) {
        return { ok: false, detail: `服务已启动，但端口 ${port} 在 12 秒内没有监听，请检查日志。` };
    }
    const mainPid = await unitMainPid(unit);
    const foreign = mainPid ? owners.filter((pid) => pid !== mainPid) : owners;
    if (foreign.length > 0 || (mainPid && !owners.includes(mainPid))) {
        const names = await pidNames(foreign);
        return {
            ok: false,
            detail: `端口 ${port} 同时被多个进程监听：本服务 PID ${mainPid || '未知'}，其它 ${foreign
                .map((pid, i) => `${pid}${names[i] ? ` ${names[i]}` : ''}`)
                .join(', ')}。多个进程抢同一端口会让连接随机失败，请先停用占用者。`,
        };
    }
    return { ok: true, detail: '' };
}

function unitFileExists(unit) {
    return fs.existsSync(path.join(paths.unitDir, unit));
}

/**
 * 是否是真的安装环境（而不是 dev.sh / smoke-test 的临时目录）。
 * 临时环境里绝不能写 /etc/systemd/system、也不能碰真实服务。
 */
function isRealInstall() {
    if (process.env.LAN_PROXY_DISABLE_SYSTEMD === '1') return false;
    if (privileged.isSimulate()) return false;
    if (!fs.existsSync('/etc/systemd/system')) return false;
    const varDir = path.resolve(paths.var);
    if (varDir === '/tmp' || varDir.startsWith('/tmp/') || varDir.startsWith('/var/tmp/')) return false;
    return true;
}

/** 安装/修复自愈定时器（用当前 node 的绝对路径）。 */
async function ensureWatchdog(force = false) {
    if (!isRealInstall()) return { changed: false, skipped: true, node: process.execPath, script: '' };
    // node 与脚本都用真实路径：agent 从 /var/apps 软链启动、看门狗从 systemd
    // 直接执行，两边若拿到不同写法，单元内容就会每分钟互相覆盖。
    let node = process.execPath;
    try { node = fs.realpathSync(node); } catch { /* 保留原样 */ }
    // 用真实路径：agent 与看门狗拿到的目录写法不同（/var/apps vs /vol2/@app*），
    // 不统一的话两边每分钟互相覆盖一次、每分钟 daemon-reload 一次。
    let script = path.join(__dirname, '..', core.WATCHDOG.script);
    try { script = fs.realpathSync(script); } catch { /* 文件不存在时保留原样 */ }
    const units = [
        [core.WATCHDOG.service, systemd.watchdogUnit(node, script)],
        [core.WATCHDOG.timer, systemd.watchdogTimer()],
    ];
    let changed = false;
    for (const [unit, content] of units) {
        const file = path.join(paths.unitDir, unit);
        try {
            const current = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
            if (force || current !== content) {
                fs.writeFileSync(file, content, { mode: 0o644 });
                changed = true;
            }
        } catch (error) {
            log(`watchdog: write ${unit} failed: ${error && error.message ? error.message : error}`);
        }
    }
    if (changed) {
        await privileged.systemctl(['daemon-reload']);
    }
    // 定时器也在 privileged 白名单里（只允许 lanproxy-watchdog.timer）
    await privileged.systemctl(['enable', '--now', core.WATCHDOG.timer]);
    return { changed, node, script };
}

/**
 * 写入单元与配置文件。
 *
 * 按内容比对而不是「文件存在就不写」：单元与脚本是应用生成物，内容随版本
 * 变化；升级后保留旧文件，修好的 bug 永远不落地。
 * @returns {{changed:boolean, written:string[]}}
 */
function ensureArtifacts(settings) {
    const written = [];
    core.ensureDirs();

    const writeIfChanged = (file, content, mode) => {
        try {
            const current = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
            if (current === content) return false;
            fs.mkdirSync(path.dirname(file), { recursive: true });
            fs.writeFileSync(file, content, { mode: mode || (file.endsWith('.sh') ? 0o755 : 0o644) });
            written.push(file);
            return true;
        } catch (error) {
            log(`ensure: write ${file} failed: ${error && error.message ? error.message : error}`);
            return false;
        }
    };

    if (settings.vless.enabled) {
        try {
            const config = xray.serverConfig({ ...settings, __xrayLogPath: paths.xrayLog, __xrayAccessLog: paths.xrayAccess });
            writeIfChanged(paths.xrayConfig, `${JSON.stringify(config, null, 2)}\n`, 0o600);
        } catch (error) {
            log(`ensure: write xray config failed: ${error && error.message ? error.message : error}`);
        }
        writeIfChanged(path.join(paths.unitDir, UNITS.xray), systemd.xrayUnit(settings));
    }

    // 策略路由/白名单脚本即使停用也要写：停用时清理残留需要它们
    try {
        writeIfChanged(paths.routeScript, route.routeScript(settings, paths));
    } catch (error) {
        log(`ensure: write route script failed: ${error && error.message ? error.message : error}`);
    }
    if (settings.route.enabled) {
        writeIfChanged(path.join(paths.unitDir, UNITS.route), systemd.routeUnit(settings));
    }

    try {
        writeIfChanged(paths.guardRules, guard.guardRules(settings));
        writeIfChanged(paths.guardScript, guard.guardScript(paths.guardRules));
    } catch (error) {
        log(`ensure: write guard rules failed: ${error && error.message ? error.message : error}`);
    }
    if (settings.guard.enabled) {
        writeIfChanged(path.join(paths.unitDir, UNITS.guard), systemd.guardUnit());
    }

    if (settings.frp.enabled) {
        try {
            writeIfChanged(paths.frpcConfig, frpc.frpcConfig(settings), 0o600);
        } catch (error) {
            log(`ensure: write frpc config failed: ${error && error.message ? error.message : error}`);
        }
        writeIfChanged(path.join(paths.unitDir, UNITS.frp), systemd.frpcUnit(settings));
    }

    // daemon-reload 由调用方（privileged 层）统一做，这里不直接调 systemctl
    return { changed: written.length > 0, written };
}

/**
 * 策略路由是否真的生效。
 *
 * 只看「规则在 + 表里有 default」不够：设备选错时路由显示正常但一个包也发不出去。
 * 这里额外核对：规则四元组、表内 default、网关实际所在设备与 ARP 状态。
 */
async function routeHealthy(settings) {
    if (privileged.isSimulate()) return { ok: true, reason: '' };
    const mark = Number(settings.route.mark);
    const table = String(settings.route.table);
    const priority = Number(settings.route.priority);
    const rules = await run('ip', ['-4', 'rule', 'show'], { timeout: 8000 });
    const ruleText = rules.stdout || '';
    const markHex = `0x${mark.toString(16)}`;
    const hasRule = new RegExp(`fwmark\\s+(${mark}|${markHex})\\b.*lookup\\s+${table}\\b`).test(ruleText);
    if (!hasRule) return { ok: false, reason: 'fwmark 规则不存在' };

    const routes = await run('ip', ['-4', 'route', 'show', 'table', table], { timeout: 8000 });
    const defaultLine = (routes.stdout || '').split('\n').find((line) => line.trim().startsWith('default'));
    if (!defaultLine) return { ok: false, reason: `路由表 ${table} 里没有 default` };
    if (!defaultLine.includes(settings.route.gateway)) {
        return { ok: false, reason: `路由表 ${table} 的 default 不指向 ${settings.route.gateway}` };
    }

    const reach = await run('ip', ['-4', 'route', 'get', String(settings.route.gateway)], { timeout: 8000 });
    if (reach.code !== 0) return { ok: false, reason: `网关 ${settings.route.gateway} 没有可用路由` };

    const reachDev = (reach.stdout || '').match(/\bdev\s+(\S+)/);
    const defaultDev = defaultLine.match(/\bdev\s+(\S+)/);
    if (reachDev && defaultDev && reachDev[1] !== defaultDev[1]) {
        return {
            ok: false,
            reason: `表内 default 走 ${defaultDev[1]}，但网关 ${settings.route.gateway} 实际在 ${reachDev[1]} 上`,
        };
    }

    const dev = (reachDev && reachDev[1]) || (defaultDev && defaultDev[1]) || '';
    if (dev) {
        const neigh = await run('ip', ['-4', 'neigh', 'show', String(settings.route.gateway), 'dev', dev], { timeout: 8000 });
        if (/INCOMPLETE|FAILED/.test(neigh.stdout || '')) {
            return { ok: false, reason: `网关 ${settings.route.gateway} 的 ARP 解析失败（${dev} 上 INCOMPLETE/FAILED）` };
        }
    }
    return { ok: true, reason: '' };
}

/** 路由表是否已经被别的程序占用（本应用不能接管）。 */
async function routeTableConflict(settings) {
    if (privileged.isSimulate()) return { ok: true, foreign: [] };
    const table = String(settings.route.table);
    const result = await run('ip', ['-4', 'route', 'show', 'table', table], { timeout: 8000 });
    if (result.code !== 0) return { ok: true, foreign: [] };
    const gateway = String(settings.route.gateway);
    const allowed = [
        `default via ${gateway} `,
        `${gateway} dev `,
        '192.168.0.0/16 dev ',
    ];
    const foreign = (result.stdout || '')
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean)
        .filter((line) => !allowed.some((prefix) => line.startsWith(prefix)));
    return { ok: foreign.length === 0, foreign };
}

/** IPv6 白名单表是否已加载。 */
async function guardHealthy() {
    if (privileged.isSimulate()) return true;
    const result = await run('nft', ['list', 'table', guard.TABLE_FAMILY, guard.TABLE_NAME], { timeout: 8000 });
    return result.code === 0;
}

/**
 * 收敛到「配置描述的状态」。幂等，可随时调用。
 * @returns {Promise<{ok:boolean, actions:Array<{name:string,ok:boolean,detail:string,changed:boolean}>, skipped?:boolean}>}
 */
async function reconcileAll(settings, options = {}) {
    const reason = options.reason || 'reconcile';
    const paused = loadPaused();
    const actions = [];
    if (!isRealInstall()) {
        return { ok: true, actions: [], skipped: true };
    }
    const push = (name, ok, detail, changed) => {
        actions.push({ name, ok, detail: detail || '', changed: Boolean(changed) });
        return ok;
    };

    const artifact = ensureArtifacts(settings);
    if (artifact.changed) {
        // 单元内容变了必须让 systemd 重新读一遍，否则「刷新了文件但跑的还是旧内容」
        await privileged.systemctl(['daemon-reload']);
        push('刷新服务单元/配置', true,
            `已更新：${artifact.written.map((file) => path.basename(file)).join('、')}`, true);
    }

    try {
        const watchdog = await ensureWatchdog();
        if (watchdog.changed) push('修复自愈定时器', true, core.WATCHDOG.timer, true);
    } catch (error) {
        push('修复自愈定时器', false, String(error && error.message ? error.message : error), false);
    }

    const want = (unit, key, enabled) => enabled && !paused[key];

    if (want(UNITS.xray, 'proxy', settings.vless.enabled)) {
        const state = await unitState(UNITS.xray);
        if (state !== 'active') {
            await privileged.systemctl(['enable', UNITS.xray]);
            const owners = await portOwners(settings.vless.port);
            if (owners.length > 0) {
                const names = await pidNames(owners);
                const detail = `端口 ${settings.vless.port} 已被 ${owners
                    .map((pid, i) => `${pid}${names[i] ? ` ${names[i]}` : ''}`)
                    .join(', ')} 占用，已跳过自动启动。请先停用占用者。`;
                push('启动代理服务', false, detail, false);
                core.recordError('reconcile', detail);
            } else {
                const result = await restartAndVerify(UNITS.xray, settings.vless.port);
                push('启动代理服务', result.ok, result.detail, true);
                if (!result.ok) core.recordError(reason, result.detail);
            }
        } else {
            const owners = await portOwners(settings.vless.port);
            const mainPid = await unitMainPid(UNITS.xray);
            const foreign = mainPid ? owners.filter((pid) => pid !== mainPid) : [];
            if (foreign.length) {
                const names = await pidNames(foreign);
                push('代理端口冲突', false,
                    `端口 ${settings.vless.port} 还被 ${foreign.map((p, i) => `${p}${names[i] ? ` ${names[i]}` : ''}`).join(', ')} 监听`, false);
            }
        }
    }

    if (want(UNITS.route, 'route', settings.route.enabled)) {
        const healthy = await routeHealthy(settings);
        if (!healthy.ok) {
            const conflict = await routeTableConflict(settings);
            if (!conflict.ok) {
                push('重建策略路由', false,
                    `路由表 ${settings.route.table} 已被其它程序使用（${conflict.foreign.slice(0, 2).join('；')}），拒绝接管`, false);
                core.recordError(reason, `路由表 ${settings.route.table} 冲突`);
            } else {
                await privileged.systemctl(['enable', UNITS.route]);
                const result = await restartAndVerify(UNITS.route);
                const detail = result.ok
                    ? `mark ${settings.route.mark} → table ${settings.route.table} → ${settings.route.gateway}`
                    : `${result.detail}${healthy.reason ? `（检测到：${healthy.reason}）` : ''}`;
                push('重建策略路由', result.ok, detail, true);
                if (!result.ok) core.recordError(reason, detail);
            }
        }
    }

    if (want(UNITS.guard, 'guard', settings.guard.enabled)) {
        const healthy = await guardHealthy();
        if (!healthy) {
            await privileged.systemctl(['enable', UNITS.guard]);
            const result = await restartAndVerify(UNITS.guard);
            push('重建 IPv6 白名单', result.ok, result.detail, true);
        }
    }

    if (want(UNITS.frp, 'frp', settings.frp.enabled)) {
        const state = await unitState(UNITS.frp);
        if (state !== 'active') {
            await privileged.systemctl(['enable', UNITS.frp]);
            const result = await restartAndVerify(UNITS.frp);
            push('启动 FRP 中转', result.ok, result.detail, true);
            if (!result.ok) core.recordError(reason, result.detail);
        }
    }

    const ok = actions.every((item) => item.ok);
    if (actions.length > 0) {
        log(`reconcile(${reason}): ${actions.map((item) => `${item.name}=${item.ok ? 'ok' : 'FAIL'}`).join(', ')}`);
    }
    return { ok, actions };
}

module.exports = {
    UNIT_KEYS,
    unitState,
    unitEnabled,
    unitMainPid,
    portOwners,
    waitForPort,
    pidNames,
    restartAndVerify,
    unitFileExists,
    isRealInstall,
    ensureArtifacts,
    ensureWatchdog,
    routeHealthy,
    routeTableConflict,
    guardHealthy,
    reconcileAll,
    sleep,
};
