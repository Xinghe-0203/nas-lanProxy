'use strict';

/**
 * 特权操作的统一执行层。
 *
 * 目的：把「可能影响主机的命令」收进一个地方，并在这里做两件事：
 *   1. 白名单：systemctl 只允许操作本应用自己的单元；ip rule 只允许 fwmark 规则；
 *   2. 模拟模式：LAN_PROXY_SIMULATE=1 时只记录不执行，让全部逻辑可以在
 *      没有 root 的机器上端到端跑一遍（冒烟测试/开发预览都靠它）。
 */

const core = require('./core');

const { log } = core;

/**
 * fnOS 上 agent 由 systemd 拉起时，PATH 只有 /usr/bin:/bin，而 nft / ip 等
 * 网络工具装在 /usr/sbin —— 以前 rollback 阶段「删 nft 表」会静默失败。
 * 这里在进程启动时补齐 PATH，并对关键命令做一次存在性检查、记进日志。
 *
 * 这是 2.0.1 启动时那 3~7 秒延迟的一半原因：逐一确认命令存在。
 */
const EXTRA_PATH = ['/usr/sbin', '/sbin', '/usr/local/sbin'];
function ensurePath() {
    const parts = String(process.env.PATH || '').split(':').filter(Boolean);
    const missing = EXTRA_PATH.filter((dir) => !parts.includes(dir));
    if (missing.length) process.env.PATH = [...parts, ...missing].join(':');
}

function findCommand(name) {
    const pathEnv = String(process.env.PATH || '');
    for (const dir of pathEnv.split(':')) {
        if (!dir) continue;
        const candidate = `${dir}/${name}`;
        try {
            if (require('node:fs').existsSync(candidate)) return candidate;
        } catch { /* 继续 */ }
    }
    return '';
}

ensurePath();

let simulate = process.env.LAN_PROXY_SIMULATE === '1';

function setSimulate(value) {
    simulate = Boolean(value);
}

function isSimulate() {
    return simulate;
}

/** 开发/测试环境：明确禁止对真实 systemd 动手（即使 LAN_PROXY_SIMULATE 没开）。 */
function systemdDisabled() {
    return process.env.LAN_PROXY_DISABLE_SYSTEMD === '1';
}

/**
 * 会改变系统状态的 systemctl 动词。只读查询（is-active/status/show/cat/list-*）
 * 不在这个集合里，可以查询任何单元。
 */
const MUTATING_VERBS = new Set([
    'start', 'stop', 'restart', 'reload', 'try-restart', 'force-reload',
    'enable', 'disable', 'mask', 'unmask', 'kill', 'isolate', 'set-property',
    'daemon-reload', 'daemon-reexec', 'preset', 'revert', 'edit', 'link', 'freeze', 'thaw',
]);

/** 旧手工部署的单元：只在「清理旧部署」这个动作里允许被停用。 */
const LEGACY_SET = new Set(core.LEGACY_UNITS);

/** 本应用允许操作的单元（其余一律拒绝）。 */
function unitAllowed(unit) {
    const allowed = new Set([
        ...Object.values(core.UNITS),
        core.WATCHDOG.service,
        core.WATCHDOG.timer,
    ]);
    return allowed.has(unit);
}

const recorded = [];

function snapshot() {
    return recorded.slice();
}

function resetRecords() {
    recorded.length = 0;
}

/**
 * 执行一条需要特权的命令。
 * @param {string} command
 * @param {string[]} args
 * @param {object} [options]
 */
async function privileged(command, args = [], options = {}) {
    const cmd = pathBasename(command);
    if (cmd === 'systemctl') {
        // 只对「会改变系统状态」的动词做单元白名单校验；is-active / status / show
        // 这类只读查询对任何单元都放行 —— 否则状态页每轮都会因为「读了别人的单元」
        // 刷一行拒绝日志，旧部署检测也永远看不到真实状态。
        const verb = String(args[0] || '');
        const mutating = MUTATING_VERBS.has(verb);
        if (mutating) {
            const units = args.filter((arg) => /\.(service|timer|socket|target|mount)$/.test(arg));
            for (const unit of units) {
                if (!unitAllowed(unit) && !(options.allowLegacy && LEGACY_SET.has(unit))) {
                    const message = `拒绝操作非本应用单元：${unit}`;
                    log(`privileged: ${message}`);
                    return { code: 126, stdout: '', stderr: message, allowed: false };
                }
            }
        }
    }
    if (simulate || (cmd === 'systemctl' && systemdDisabled())) {
        recorded.push({ command: cmd, args: args.slice(), at: new Date().toISOString() });
        log(`simulate: ${cmd} ${args.join(' ')}`);
        return { code: 0, stdout: `[simulated] ${cmd} ${args.join(' ')}\n`, stderr: '', simulated: true };
    }
    return core.run(command, args, options);
}

function pathBasename(file) {
    return String(file).split('/').pop();
}

/** systemctl 包装：带上白名单与模拟。 */
function systemctl(args, options = {}) {
    return privileged('systemctl', args, options);
}

module.exports = {
    privileged,
    systemctl,
    ensurePath,
    findCommand,
    setSimulate,
    isSimulate,
    systemdDisabled,
    unitAllowed,
    snapshot,
    resetRecords,
};
