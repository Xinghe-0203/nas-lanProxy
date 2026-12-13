#!/usr/bin/env node
'use strict';

/**
 * 局域网代理 —— 运行时自愈看门狗。
 *
 * 由 systemd 定时器（lanproxy-watchdog.timer）每分钟以 root 运行一次。
 * 与 Web 进程完全解耦：即使页面进程挂了、单元被删了、机器重启过，
 * 也会按 settings.json 把「该跑的东西」重新拉起来。
 *
 * 所有异常都在这里被吞掉并记日志 —— 看门狗自己绝不能把系统搞坏。
 */

const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const { execFileSync } = require('node:child_process');

const core = require('./lib/core');
const runtime = require('./lib/runtime');

const { paths, log } = core;

/** 探测 agent socket 是否真的能响应（只看文件存在不够）。 */
function agentAlive(timeoutMs = 2000) {
    const socketPath = path.join(paths.var, 'agent.sock');
    if (!fs.existsSync(socketPath)) return Promise.resolve(false);
    return new Promise((resolve) => {
        const socket = net.createConnection(socketPath);
        let done = false;
        const finish = (value) => {
            if (done) return;
            done = true;
            socket.destroy();
            resolve(value);
        };
        const timer = setTimeout(() => finish(false), timeoutMs);
        socket.on('connect', () => socket.write('{"action":"ping"}\n'));
        socket.on('data', () => {
            clearTimeout(timer);
            finish(true);
        });
        socket.on('error', () => {
            clearTimeout(timer);
            finish(false);
        });
    });
}

/**
 * 找到真正的 cmd/main。
 *
 * paths.dest 是 ${TRIM_APPDEST}（/vol2/@appcenter/lan-proxy），它的上一级并没有
 * cmd/main；cmd 在应用根目录 /var/apps/lan-proxy/cmd/main。以前直接拼
 * path.join(dest,'..','cmd','main') 拿到的是 /vol2/@appcenter/cmd/main —— 不存在的
 * 路径，于是 agent 一旦挂掉，看门狗永远 skip，应用再也起不来。
 */
function cmdMainPath() {
    const candidates = [
        path.join('/var/apps', core.APP_NAME, 'cmd', 'main'),
        path.join(paths.dest, '..', 'cmd', 'main'),
        path.resolve(paths.var, '..', '..', 'cmd', 'main'),
    ];
    for (const candidate of candidates) {
        try {
            if (fs.existsSync(candidate)) return candidate;
        } catch {
            /* 继续 */
        }
    }
    return candidates[0];
}

/** 拉起 Web / agent 进程（幂等，cmd/main 自己会判断是否已在运行）。 */
function startApp() {
    const cmd = cmdMainPath();
    if (!fs.existsSync(cmd)) {
        log(`watchdog: ${cmd} not found, skip app restart`);
        return false;
    }
    try {
        execFileSync('bash', [cmd, 'start'], {
            timeout: 60000,
            stdio: 'ignore',
            env: {
                ...process.env,
                TRIM_APPDEST: paths.dest,
                TRIM_PKGVAR: paths.var,
                TRIM_PKGHOME: paths.home,
                TRIM_APPNAME: core.APP_NAME,
            },
        });
        log('watchdog: app processes restarted');
        return true;
    } catch (error) {
        log(`watchdog: restart app failed: ${error && error.message ? error.message : error}`);
        return false;
    }
}

/**
 * 应用是否被「主动停止」。
 *
 * watchdog 的职责是把掉线的 agent 拉回来，但如果用户/运维执行了
 * `cmd/main stop`（升级、换代码、排障），watchdog 会在 1 秒内把 agent 又拉起来
 * —— 于是 stop 永远无效、restart 永远判定 already running、代码更新不生效。
 * 解法：`stop` 写 intentional-stop 标记，`start` 清掉它；watchdog 看到标记
 * 就只做组件收敛，不去拉起应用进程。
 */
function intentionalStopMarker() {
    return path.join(paths.var, 'intentional-stop');
}

function isIntentionallyStopped() {
    try {
        return fs.existsSync(intentionalStopMarker());
    } catch {
        return false;
    }
}

function writeHealth(payload) {
    try {
        core.writeJson(paths.health, payload);
    } catch {
        /* 健康快照写失败不影响自愈 */
    }
}

/**
 * 看门狗单实例锁。agent 的周期巡检和 systemd 定时器都会调用 reconcile，
 * 两者并发时会重复 restart / 重复刷错误日志。拿不到锁就跳过这一轮。
 */
function takeLock() {
    const file = path.join(paths.var, 'watchdog.lock');
    try {
        fs.mkdirSync(paths.var, { recursive: true });
        const fd = fs.openSync(file, 'wx');
        fs.writeSync(fd, String(process.pid));
        fs.closeSync(fd);
        process.on('exit', () => {
            try { fs.unlinkSync(file); } catch { /* 忽略 */ }
        });
        return true;
    } catch (error) {
        if (error && error.code === 'EEXIST') {
            try {
                const stat = fs.statSync(file);
                if (Date.now() - stat.mtimeMs > 5 * 60 * 1000) {
                    fs.unlinkSync(file);
                    return takeLock();
                }
            } catch { /* 忽略 */ }
            return false;
        }
        return true;
    }
}

async function main() {
    const startedAt = new Date().toISOString();
    const actions = [];
    let ok = true;

    if (!takeLock()) return;

    try {
        if (core.rotateLog()) log('watchdog: rotated info.log');
    } catch {
        /* 忽略 */
    }

    let settings;
    try {
        settings = core.loadSettings();
    } catch (error) {
        log(`watchdog: loadSettings failed: ${error && error.message ? error.message : error}`);
        writeHealth({ at: startedAt, ok: false, fatal: 'settings', actions });
        return;
    }

    // 1) 页面/特权进程是否还活着
    const alive = await agentAlive();
    if (!alive) {
        if (isIntentionallyStopped()) {
            actions.push({ name: '应用已被主动停止', ok: true, detail: '检测到 intentional-stop 标记，跳过应用重启' });
        } else {
            actions.push({ name: '重启应用进程', ok: startApp(), detail: 'agent socket 无响应' });
            ok = ok && actions[actions.length - 1].ok;
        }
    }

    // 2) 组件收敛
    try {
        const result = await runtime.reconcileAll(settings, { reason: 'watchdog' });
        for (const action of result.actions) {
            actions.push({ name: action.name, ok: action.ok, detail: action.detail });
            ok = ok && action.ok;
        }
    } catch (error) {
        ok = false;
        actions.push({ name: '运行时收敛', ok: false, detail: String(error && error.message ? error.message : error) });
        log(`watchdog: reconcile crashed: ${error && error.stack ? error.stack : error}`);
    }

    // 3) 记录失败，供页面展示
    if (!ok) {
        core.recordError('watchdog', actions.filter((item) => !item.ok).map((item) => `${item.name}: ${item.detail}`).join('；'));
    }

    writeHealth({
        at: startedAt,
        ok,
        agentAlive: alive,
        actions,
        paused: core.loadPaused(),
    });

    if (actions.length > 0) {
        log(`watchdog: ${ok ? 'ok' : 'FAIL'} ${actions.map((item) => `${item.name}=${item.ok ? 'ok' : 'fail'}`).join(', ')}`);
    }
}

main()
    .catch((error) => {
        log(`watchdog: fatal ${error && error.stack ? error.stack : error}`);
        try {
            writeHealth({ at: new Date().toISOString(), ok: false, fatal: String(error && error.message ? error.message : error) });
        } catch {
            /* 忽略 */
        }
    })
    .finally(() => {
        process.exit(0);
    });
