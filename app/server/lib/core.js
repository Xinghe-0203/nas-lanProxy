'use strict';

/**
 * 公共基础库：路径、配置模型、日志、命令执行、JSON 读写。
 *
 * 设计变更（2.0）：
 *   - 协议从 Shadowsocks 换成 VLESS + REALITY（xtls-rprx-vision）；
 *   - 内核（xray / frpc）随安装包分发，不再依赖主机上已有的 3x-ui、mihomo；
 *   - 配置结构带 schema 版本，1.x 的 settings.json 会自动迁移。
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');

const { APP_VERSION, CORE_VERSIONS } = require('./version');

const APP_NAME = 'lan-proxy';

/**
 * 路径规范化的坑：
 *
 * 飞牛把 /var/apps/<app>/{target,var,home} 做成指向 /vol2/@appcenter|@appdata|@apphome
 * 的软链。agent 由 cmd/main 拉起时带 TRIM_*，拿到的是 /vol2/... 形式；而看门狗由
 * systemd 定时器直接执行，没有这些环境变量，回落到 /var/apps/... 形式。
 *
 * 两者指向同一处，但拼出来的「单元文件内容」字符串不同 —— 于是两边每分钟
 * 互相覆盖一次、每分钟 daemon-reload 一次。这里统一解析成真实路径，
 * 保证任何进程写出的生成物逐字节一致。
 */
function canonical(value) {
    try {
        return fs.realpathSync(value);
    } catch {
        return value;   // 目录还不存在（首次安装/开发环境）时保留原样
    }
}

const paths = {
    dest: canonical(process.env.TRIM_APPDEST || `/var/apps/${APP_NAME}/target`),
    var: canonical(process.env.TRIM_PKGVAR || `/var/apps/${APP_NAME}/var`),
    home: canonical(process.env.TRIM_PKGHOME || `/var/apps/${APP_NAME}/home`),
    etc: canonical(process.env.TRIM_PKGETC || `/var/apps/${APP_NAME}/etc`),
};

Object.assign(paths, {
    settings: path.join(paths.var, 'settings.json'),
    infoLog: path.join(paths.var, 'info.log'),
    xrayBin: path.join(paths.home, 'xray'),
    frpcBin: path.join(paths.home, 'frpc'),
    xrayConfig: path.join(paths.var, 'xray', 'config.json'),
    xrayLog: path.join(paths.var, 'xray.log'),
    // 访问日志：记录「有没有人连进来」，是排查「手机连不上」最直接的证据
    xrayAccess: path.join(paths.var, 'xray-access.log'),
    frpcConfig: path.join(paths.var, 'frp', 'frpc.toml'),
    runDir: path.join(paths.var, 'run'),
    routeScript: path.join(paths.var, 'run', 'apply-route.sh'),
    guardScript: path.join(paths.var, 'run', 'apply-guard.sh'),
    guardRules: path.join(paths.var, 'run', 'ipv6-guard.nft'),
    unitDir: '/etc/systemd/system',
    paused: path.join(paths.var, 'paused.json'),
    applied: path.join(paths.var, 'applied.json'),
    health: path.join(paths.var, 'health.json'),
    lastError: path.join(paths.var, 'last-error.json'),
    backupDir: path.join(paths.var, 'backup'),
    apiLog: path.join(paths.var, 'api-log.json'),
    // 内核安装记录：记录「哪一个内核、什么版本、什么哈希」被放进了 home
    coreState: path.join(paths.var, 'cores.json'),
});

/** 应用自己的 systemd 单元（只允许碰这些）。 */
const UNITS = {
    xray: 'lanproxy-xray.service',
    route: 'lanproxy-route.service',
    guard: 'lanproxy-guard.service',
    frp: 'lanproxy-frpc.service',
};

/** 手工部署时代留下的旧单元：只在「清理旧部署」时处理。 */
const LEGACY_UNITS = [
    'home-lan-proxy.service',
    'home-lan-policy-route.service',
    'home-lan-v6-fw.service',
    'home-lan-ipv6-firewall.service',
    'home-lan-frpc-vps.service',
    'home-lan-v6test.service',
];

const LEGACY_HOME = '/opt/home-lan-proxy';

const WATCHDOG = {
    service: 'lanproxy-watchdog.service',
    timer: 'lanproxy-watchdog.timer',
    script: 'watchdog.js',
};

/** REALITY 的伪装目标：必须支持 TLS 1.3 且有正常证书链。 */
const REALITY_DESTS = [
    { host: 'www.microsoft.com', port: 443 },
    { host: 'www.apple.com', port: 443 },
    { host: 'www.cloudflare.com', port: 443 },
    { host: 'dl.google.com', port: 443 },
    { host: 'addons.mozilla.org', port: 443 },
];

const FINGERPRINTS = ['chrome', 'firefox', 'safari', 'ios', 'android', 'edge', 'random'];

/**
 * Shadowsocks 兼容通道支持的加密方式。
 *
 * 只收「客户端普遍支持」的几种：FlClash / Mihomo / ClashX / v2rayN / sing-box
 * 都认识 classic 的 chacha20-ietf-poly1305 与 aes-256-gcm。
 * 2022 系列（blake3）虽然更强，但要求客户端显式支持、且密码必须是 base64 密钥，
 * 放进去会让「扫码即用」的兼容目标失效，所以默认不用。
 */
const SS_METHODS = ['chacha20-ietf-poly1305', 'aes-256-gcm', 'aes-128-gcm'];

/** REALITY 端口与 SS 端口必须不同，否则后启动的那个 Bind 失败。 */

const SETTINGS_SCHEMA = 3;

const DEFAULT_SETTINGS = {
    schema: SETTINGS_SCHEMA,
    vless: {
        enabled: true,
        port: 8443,
        ipv4Port: 8444,
        listenIPv4: false,
        uuid: '',
        flow: 'xtls-rprx-vision',
        udp: true,
        reality: {
            dest: 'www.microsoft.com:443',
            serverName: 'www.microsoft.com',
            privateKey: '',
            publicKey: '',
            shortId: '',
            fingerprint: 'chrome',
            spiderX: '/',
        },
    },
    // 兼容通道：Shadowsocks。给不支持 REALITY 的老客户端留一条路。
    ss: {
        enabled: true,
        port: 18388,
        ipv4Port: 18389,
        listenIPv4: false,
        method: 'chacha20-ietf-poly1305',
        password: '',
        udp: true,
    },
    route: {
        enabled: false,
        gateway: '',
        mark: 255,
        table: 1731,
        priority: 9000,
    },
    guard: {
        enabled: false,
        tcpPorts: [8443, 5666, 5667],
        udpPorts: [8443],
    },
    frp: {
        enabled: false,
        serverAddr: '',
        serverPort: 7000,
        token: '',
        user: '',
        // 转发哪一个协议：vless / ss。转发的是本机对应协议的监听端口。
        protocol: 'vless',
        remotePort: 8443,
        tls: true,
        encryption: true,
        compression: true,
    },
    ddns: {
        domain: '',
    },
    client: {
        nodeName: 'HomeLAN',
        host: '',
        includeIpLiteral: true,
    },
};

function clone(value) {
    return JSON.parse(JSON.stringify(value));
}

function ensureDirs() {
    for (const dir of [
        paths.var, paths.home, paths.runDir, paths.backupDir,
        path.dirname(paths.xrayConfig), path.dirname(paths.frpcConfig),
    ]) {
        try {
            fs.mkdirSync(dir, { recursive: true });
        } catch {
            /* 目录已存在或权限不足时由调用方兜底 */
        }
    }
}

/* ------------------------------------------------------------------ */
/* 日志                                                                */
/* ------------------------------------------------------------------ */

let stdoutIsLogFile = null;

function consoleWanted() {
    if (stdoutIsLogFile === null) {
        try {
            const out = fs.fstatSync(1);
            const file = fs.statSync(paths.infoLog);
            stdoutIsLogFile = out.dev === file.dev && out.ino === file.ino;
        } catch {
            stdoutIsLogFile = false;
        }
    }
    return !stdoutIsLogFile;
}

function log(message) {
    const line = `[${new Date().toISOString()}] ${message}`;
    if (consoleWanted()) console.log(line);
    try {
        fs.appendFileSync(paths.infoLog, `${line}\n`);
    } catch {
        /* 日志不可写时忽略 */
    }
}

/**
 * 日志轮转：超过 maxBytes 时保留一份 .1。
 * 用「复制后截断」而不是 rename：xray 一直持有原文件描述符，
 * rename 换掉 inode 会让它继续写进旧文件，日志看起来像丢了。
 */
function rotateLog(maxBytes = 8 * 1024 * 1024) {
    let rotated = false;
    for (const file of [paths.infoLog, paths.xrayLog, paths.xrayAccess]) {
        try {
            const stat = fs.statSync(file);
            if (stat.size < maxBytes) continue;
            const old = `${file}.1`;
            try { fs.unlinkSync(old); } catch { /* 不存在 */ }
            fs.copyFileSync(file, old);
            fs.truncateSync(file, 0);
            rotated = true;
        } catch {
            /* 文件不存在或不可写时忽略 */
        }
    }
    return rotated;
}

/* ------------------------------------------------------------------ */
/* 命令执行                                                            */
/* ------------------------------------------------------------------ */

/**
 * 执行命令（不经 shell）。
 * @returns {Promise<{code:number,stdout:string,stderr:string,error?:string}>}
 */
function run(command, args = [], options = {}) {
    const timeout = Number(options.timeout || 15000);
    return new Promise((resolve) => {
        execFile(command, args, { timeout, maxBuffer: 16 * 1024 * 1024, encoding: 'utf8' }, (error, stdout, stderr) => {
            if (error) {
                resolve({
                    code: typeof error.code === 'number' ? error.code : 1,
                    stdout: String(stdout || ''),
                    stderr: String(stderr || ''),
                    error: error.message,
                });
                return;
            }
            resolve({ code: 0, stdout: String(stdout || ''), stderr: String(stderr || '') });
        });
    });
}

function runSync(command, args = [], options = {}) {
    const result = require('node:child_process').spawnSync(command, args, {
        timeout: Number(options.timeout || 15000),
        encoding: 'utf8',
        maxBuffer: 16 * 1024 * 1024,
    });
    return {
        code: result.status === null ? 1 : result.status,
        stdout: String(result.stdout || ''),
        stderr: String(result.stderr || ''),
    };
}

/* ------------------------------------------------------------------ */
/* JSON                                                                */
/* ------------------------------------------------------------------ */

function readJson(file, fallback) {
    try {
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
        return parsed && typeof parsed === 'object' ? parsed : fallback;
    } catch {
        return fallback;
    }
}

/**
 * 严格读取 JSON，区分「文件不存在」与「文件损坏」。
 * @returns {{exists:boolean, ok:boolean, value:any, error:string}}
 */
function readJsonStrict(file) {
    let raw;
    try {
        raw = fs.readFileSync(file, 'utf8');
    } catch (error) {
        return { exists: false, ok: false, value: null, error: error && error.code ? error.code : String(error) };
    }
    try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            return { exists: true, ok: false, value: null, error: '内容不是 JSON 对象' };
        }
        return { exists: true, ok: true, value: parsed, error: '' };
    } catch (error) {
        return { exists: true, ok: false, value: null, error: String(error && error.message ? error.message : error) };
    }
}

function writeJson(file, value) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, file);
}

/* ------------------------------------------------------------------ */
/* 校验工具                                                            */
/* ------------------------------------------------------------------ */

function isPort(value) {
    const num = Number(value);
    return Number.isInteger(num) && num >= 1 && num <= 65535;
}

function isIpv4(value) {
    if (typeof value !== 'string') return false;
    const parts = value.split('.');
    if (parts.length !== 4) return false;
    return parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) >= 0 && Number(part) <= 255);
}

function isDomain(value) {
    return typeof value === 'string' && /^[a-z0-9.-]+\.[a-z]{2,}$/i.test(value.trim());
}

function isUuid(value) {
    return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

function randomPassword(length = 32) {
    const alphabet = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
    const bytes = crypto.randomBytes(length);
    let out = '';
    for (let i = 0; i < length; i += 1) out += alphabet[bytes[i] % alphabet.length];
    return out;
}

/* ------------------------------------------------------------------ */
/* 配置模型                                                            */
/* ------------------------------------------------------------------ */

function unionPorts(list, extra) {
    const out = [];
    for (const item of [...(list || []), ...(extra || [])]) {
        const num = Number(item);
        if (Number.isInteger(num) && num >= 1 && num <= 65535 && !out.includes(num)) out.push(num);
    }
    return out.sort((a, b) => a - b);
}

/** 归一化：补齐缺失字段、纠正类型。保证后续代码可以放心使用。 */
function normalize(input) {
    const raw = input && typeof input === 'object' ? input : {};
    const base = clone(DEFAULT_SETTINGS);

    const out = {
        schema: SETTINGS_SCHEMA,
        vless: { ...base.vless, ...(raw.vless || {}) },
        ss: { ...base.ss, ...(raw.ss || {}) },
        route: { ...base.route, ...(raw.route || {}) },
        guard: { ...base.guard, ...(raw.guard || {}) },
        frp: { ...base.frp, ...(raw.frp || {}) },
        ddns: { ...base.ddns, ...(raw.ddns || {}) },
        client: { ...base.client, ...(raw.client || {}) },
    };
    out.vless.reality = { ...base.vless.reality, ...((raw.vless && raw.vless.reality) || {}) };

    const v = out.vless;
    v.enabled = v.enabled !== false;
    v.udp = v.udp !== false;
    v.listenIPv4 = Boolean(v.listenIPv4);
    v.port = Number(v.port) || base.vless.port;
    v.ipv4Port = Number(v.ipv4Port) || base.vless.ipv4Port;
    v.uuid = isUuid(v.uuid) ? v.uuid.toLowerCase() : '';
    v.flow = v.flow === '' ? '' : 'xtls-rprx-vision';
    v.reality.dest = typeof v.reality.dest === 'string' ? v.reality.dest.trim() : base.vless.reality.dest;
    v.reality.serverName = typeof v.reality.serverName === 'string' ? v.reality.serverName.trim() : '';
    v.reality.privateKey = typeof v.reality.privateKey === 'string' ? v.reality.privateKey.trim() : '';
    v.reality.publicKey = typeof v.reality.publicKey === 'string' ? v.reality.publicKey.trim() : '';
    v.reality.shortId = typeof v.reality.shortId === 'string' ? v.reality.shortId.trim().toLowerCase() : '';
    v.reality.fingerprint = FINGERPRINTS.includes(v.reality.fingerprint) ? v.reality.fingerprint : 'chrome';
    v.reality.spiderX = typeof v.reality.spiderX === 'string' && v.reality.spiderX ? v.reality.spiderX : '/';

    const ss = out.ss;
    ss.enabled = ss.enabled !== false;
    ss.udp = ss.udp !== false;
    ss.listenIPv4 = Boolean(ss.listenIPv4);
    ss.port = Number(ss.port) || base.ss.port;
    ss.ipv4Port = Number(ss.ipv4Port) || base.ss.ipv4Port;
    ss.method = SS_METHODS.includes(ss.method) ? ss.method : base.ss.method;
    ss.password = typeof ss.password === 'string' ? ss.password : '';

    const r = out.route;
    r.enabled = Boolean(r.enabled);
    // 不写死任何一台机器的网关地址：留空时由页面提示用户自己填
    r.gateway = typeof r.gateway === 'string' ? r.gateway.trim() : base.route.gateway;
    r.mark = Number(r.mark) || base.route.mark;
    r.table = Number(r.table) || base.route.table;
    r.priority = Number(r.priority) || base.route.priority;

    const g = out.guard;
    g.enabled = Boolean(g.enabled);
    g.tcpPorts = Array.isArray(g.tcpPorts) ? g.tcpPorts.filter(isPort).map(Number) : base.guard.tcpPorts.slice();
    g.udpPorts = Array.isArray(g.udpPorts) ? g.udpPorts.filter(isPort).map(Number) : base.guard.udpPorts.slice();
    // 白名单一旦开启，代理端口必须放行，否则「开了防护就再也连不上」。
    if (g.enabled) {
        g.tcpPorts = unionPorts(g.tcpPorts, [v.port, ...(ss.enabled ? [ss.port] : [])]);
        if (v.udp) g.udpPorts = unionPorts(g.udpPorts, [v.port]);
        if (ss.enabled && ss.udp) g.udpPorts = unionPorts(g.udpPorts, [ss.port]);
    }

    const f = out.frp;
    f.enabled = Boolean(f.enabled);
    f.tls = f.tls !== false;
    f.encryption = f.encryption !== false;
    f.compression = f.compression !== false;
    f.serverAddr = typeof f.serverAddr === 'string' ? f.serverAddr.trim() : '';
    f.serverPort = Number(f.serverPort) || base.frp.serverPort;
    f.protocol = f.protocol === 'ss' ? 'ss' : 'vless';
    // 默认值与所选协议的本机端口保持一致（用户没填时才用）
    const frpLocalDefault = f.protocol === 'ss' ? ss.port : v.port;
    f.remotePort = Number(f.remotePort) || frpLocalDefault || base.frp.remotePort;
    f.token = typeof f.token === 'string' ? f.token : '';
    f.user = typeof f.user === 'string' ? f.user : '';

    out.ddns.domain = typeof out.ddns.domain === 'string'
        ? out.ddns.domain.trim().replace(/^https?:\/\//, '').replace(/\/.*$/, '')
        : '';
    out.client.nodeName = typeof out.client.nodeName === 'string' && out.client.nodeName.trim()
        ? out.client.nodeName.trim()
        : base.client.nodeName;
    out.client.host = typeof out.client.host === 'string'
        ? out.client.host.trim().replace(/^https?:\/\//, '').replace(/\/.*$/, '')
        : '';
    out.client.includeIpLiteral = out.client.includeIpLiteral !== false;

    return out;
}

/**
 * 校验配置。
 * @returns {{ok:boolean, errors:string[], settings:object}}
 */
function validate(input) {
    const settings = normalize(input);
    const errors = [];
    const v = settings.vless;

    if (!isPort(v.port)) errors.push('代理端口必须是 1-65535。');
    if (v.listenIPv4 && !isPort(v.ipv4Port)) errors.push('IPv4 监听端口必须是 1-65535。');
    if (v.listenIPv4 && v.ipv4Port === v.port) errors.push('IPv4 监听端口不能与代理端口相同。');
    if (v.enabled && !isUuid(v.uuid)) errors.push('节点 UUID 无效，请在「代理服务」页重新生成身份。');
    if (v.enabled && !v.reality.privateKey) errors.push('REALITY 私钥缺失，请在「代理服务」页重新生成身份。');
    if (v.enabled && !v.reality.publicKey) errors.push('REALITY 公钥缺失，请点「重新生成身份」。');
    if (v.enabled && !/^[0-9a-f]{2,16}$/.test(v.reality.shortId || '')) {
        errors.push('REALITY shortId 必须是 2~16 位十六进制字符。');
    }
    if (v.enabled && !v.reality.dest.includes(':')) {
        errors.push('REALITY 伪装目标格式应为「域名:端口」，例如 www.microsoft.com:443。');
    }

    const ss = settings.ss;
    if (ss.enabled) {
        if (!isPort(ss.port)) errors.push('Shadowsocks 端口必须是 1-65535。');
        if (!ss.password) errors.push('Shadowsocks 密码不能为空。');
        if (ss.listenIPv4 && !isPort(ss.ipv4Port)) errors.push('Shadowsocks 的 IPv4 端口必须是 1-65535。');
        if (ss.port === v.port) errors.push('Shadowsocks 端口不能与 VLESS 端口相同（同一个端口只能被一个协议监听）。');
        if (ss.listenIPv4 && ss.ipv4Port === ss.port) errors.push('Shadowsocks 的 IPv4 端口不能与它自己的主端口相同。');
    }

    if (settings.route.enabled) {
        if (!isIpv4(settings.route.gateway)) errors.push('代理出口网关必须是合法 IPv4 地址。');
        if (!Number.isInteger(settings.route.mark) || settings.route.mark < 1 || settings.route.mark > 4294967295) {
            errors.push('策略路由标记（mark）必须是 1-4294967295 的整数。');
        }
        if (!Number.isInteger(settings.route.table) || settings.route.table < 2 || settings.route.table > 2147483647) {
            errors.push('路由表 ID 必须是 2-2147483647 的整数（0/1/253/254/255 是系统保留表）。');
        }
        if (!Number.isInteger(settings.route.priority) || settings.route.priority < 1 || settings.route.priority > 32765) {
            errors.push('规则优先级必须是 1-32765，且建议避开 0 / 32766 / 32767。');
        }
    }

    if (settings.frp.enabled) {
        if (!settings.frp.serverAddr) errors.push('启用 FRP 中转时必须填写中转服务器地址。');
        if (!isPort(settings.frp.serverPort)) errors.push('FRP 服务器端口必须是 1-65535。');
        if (!isPort(settings.frp.remotePort)) errors.push('FRP 远程端口必须是 1-65535。');
        if (!settings.frp.token) errors.push('启用 FRP 中转时必须填写认证 token。');
    }

    if (settings.ddns.domain && !isDomain(settings.ddns.domain)) errors.push('DDNS 域名格式不正确。');

    return { ok: errors.length === 0, errors, settings };
}

/* ------------------------------------------------------------------ */
/* 指纹 / 已应用记录                                                    */
/* ------------------------------------------------------------------ */

/** 指纹算法版本：改动统计范围时递增，老记录自动失效。 */
const FINGERPRINT_VERSION = 4;

/** 只对「会影响运行结果」的字段算指纹（ddns / client 只影响分享文本）。 */
function settingsFingerprint(settings) {
    const n = normalize(settings);
    const payload = JSON.stringify({
        ss: {
            enabled: n.ss.enabled,
            port: n.ss.port,
            ipv4Port: n.ss.ipv4Port,
            listenIPv4: n.ss.listenIPv4,
            method: n.ss.method,
            password: n.ss.password,
            udp: n.ss.udp,
        },
        vless: {
            enabled: n.vless.enabled,
            port: n.vless.port,
            ipv4Port: n.vless.ipv4Port,
            listenIPv4: n.vless.listenIPv4,
            udp: n.vless.udp,
            uuid: n.vless.uuid,
            flow: n.vless.flow,
            reality: n.vless.reality,
        },
        route: n.route,
        guard: n.guard,
        frp: {
            enabled: n.frp.enabled,
            serverAddr: n.frp.serverAddr,
            serverPort: n.frp.serverPort,
            remotePort: n.frp.remotePort,
            tls: n.frp.tls,
            encryption: n.frp.encryption,
            compression: n.frp.compression,
            user: n.frp.user,
            token: n.frp.token,
        },
    });
    return crypto.createHash('sha256').update(payload).digest('hex').slice(0, 16);
}

function loadApplied() {
    const applied = readJson(paths.applied, null);
    if (!applied || typeof applied !== 'object') return null;
    if (applied.fingerprintVersion !== FINGERPRINT_VERSION) return null;
    return applied;
}

function saveApplied(settings, detail) {
    writeJson(paths.applied, {
        fingerprint: settingsFingerprint(settings),
        fingerprintVersion: FINGERPRINT_VERSION,
        at: new Date().toISOString(),
        detail: detail || {},
    });
}

/* ------------------------------------------------------------------ */
/* 暂停状态 / 错误记录                                                  */
/* ------------------------------------------------------------------ */

function loadPaused() {
    const stored = readJson(paths.paused, {}) || {};
    return {
        proxy: stored.proxy === true,
        route: stored.route === true,
        guard: stored.guard === true,
        frp: stored.frp === true,
    };
}

function setPaused(key, value) {
    const paused = loadPaused();
    if (key in paused) paused[key] = Boolean(value);
    try {
        writeJson(paths.paused, paused);
    } catch {
        /* 状态文件写失败不应阻塞主流程 */
    }
    return paused;
}

function recordError(scope, message, extra) {
    try {
        writeJson(paths.lastError, {
            scope,
            message: String(message || ''),
            at: new Date().toISOString(),
            extra: extra || {},
        });
    } catch {
        /* 忽略 */
    }
}

function clearError() {
    try {
        if (fs.existsSync(paths.lastError)) fs.unlinkSync(paths.lastError);
    } catch {
        /* 忽略 */
    }
}

/* ------------------------------------------------------------------ */
/* 备份 / 恢复                                                         */
/* ------------------------------------------------------------------ */

function backupFiles(files, label) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const dir = path.join(paths.backupDir, `${stamp}-${label || 'apply'}`);
    const saved = [];
    try {
        fs.mkdirSync(dir, { recursive: true });
        for (const file of files) {
            if (!file || !fs.existsSync(file)) continue;
            const target = path.join(dir, path.basename(file));
            fs.copyFileSync(file, target);
            saved.push({ from: file, to: target });
        }
    } catch {
        /* 备份失败时继续，不让主流程失败 */
    }
    return { dir, saved };
}

function restoreFiles(saved) {
    for (const item of saved || []) {
        try {
            fs.copyFileSync(item.to, item.from);
        } catch {
            /* 单个文件恢复失败不影响其它 */
        }
    }
}

/* ------------------------------------------------------------------ */
/* 读取配置（含 1.x → 2.0 迁移）                                        */
/* ------------------------------------------------------------------ */

function isDeepEqual(a, b) {
    return JSON.stringify(sortKeys(a)) === JSON.stringify(sortKeys(b));
}

function sortKeys(value) {
    if (Array.isArray(value)) return value.map(sortKeys);
    if (value && typeof value === 'object') {
        const out = {};
        for (const key of Object.keys(value).sort()) out[key] = sortKeys(value[key]);
        return out;
    }
    return value;
}

/**
 * 把 1.x 的 Shadowsocks 配置迁移成 VLESS+REALITY。
 *
 * 迁移不保留旧密码：VLESS 用的是 UUID + 密钥对，密码没有含义。
 * 端口、路由、白名单、FRP、DDNS 这些「用户已经调好的东西」全部保留。
 */
function migrateLegacySettings(raw) {
    const legacy = raw && typeof raw === 'object' ? raw : {};
    const ss = legacy.ss || {};
    const migrated = {
        vless: {
            enabled: ss.enabled !== false,
            port: Number(ss.ipv6Port) || DEFAULT_SETTINGS.vless.port,
            ipv4Port: Number(ss.ipv4Port) || DEFAULT_SETTINGS.vless.ipv4Port,
            listenIPv4: Boolean(ss.listenIPv4),
            udp: ss.udp !== false,
            // uuid / 密钥在 normalizeIdentity() 里补齐
        },
        ss: {
            enabled: ss.enabled !== false,
            port: Number(ss.ipv6Port) || DEFAULT_SETTINGS.ss.port,
            ipv4Port: Number(ss.ipv4Port) || DEFAULT_SETTINGS.ss.ipv4Port,
            listenIPv4: Boolean(ss.listenIPv4),
            method: SS_METHODS.includes(ss.method) ? ss.method : DEFAULT_SETTINGS.ss.method,
            password: typeof ss.password === 'string' ? ss.password : '',
            udp: ss.udp !== false,
        },
        route: legacy.route || {},
        guard: legacy.guard || {},
        frp: legacy.frp || {},
        ddns: legacy.ddns || {},
        client: legacy.client || {},
    };
    if (migrated.guard && Array.isArray(migrated.guard.tcpPorts)) {
        const oldPort = Number(ss.ipv6Port);
        migrated.guard.tcpPorts = migrated.guard.tcpPorts.map((port) => (Number(port) === oldPort ? migrated.vless.port : port));
        if (Array.isArray(migrated.guard.udpPorts)) {
            migrated.guard.udpPorts = migrated.guard.udpPorts.map((port) => (Number(port) === oldPort ? migrated.vless.port : port));
        }
    }
    return migrated;
}

let identityFactory = null;

/** 由 reality.js 注入，避免 core 依赖 crypto 细节。 */
function setIdentityFactory(factory) {
    identityFactory = factory;
}

/** 缺少身份信息时补齐（首次安装 / 迁移后都会走到这里）。 */
function normalizeIdentity(settings) {
    const v = settings.vless;
    let changed = false;
    if (settings.ss && !settings.ss.password) {
        settings.ss.password = identityFactory ? identityFactory.password(24) : crypto.randomBytes(18).toString('base64');
        changed = true;
    }
    if (!isUuid(v.uuid)) {
        v.uuid = identityFactory ? identityFactory.uuid() : crypto.randomUUID();
        changed = true;
    }
    if (!v.reality.privateKey || !v.reality.publicKey) {
        if (identityFactory) {
            const pair = identityFactory.keyPair();
            v.reality.privateKey = pair.privateKey;
            v.reality.publicKey = pair.publicKey;
            changed = true;
        }
    }
    if (!/^[0-9a-f]{2,16}$/.test(v.reality.shortId || '')) {
        v.reality.shortId = identityFactory ? identityFactory.shortId() : crypto.randomBytes(8).toString('hex');
        changed = true;
    }
    if (!v.reality.dest.includes(':')) {
        v.reality.dest = DEFAULT_SETTINGS.vless.reality.dest;
        changed = true;
    }
    if (!v.reality.serverName) {
        v.reality.serverName = v.reality.dest.split(':')[0];
        changed = true;
    }
    return changed;
}

/** 读取配置（不存在时返回默认值；损坏时备份并重建，绝不让进程崩掉）。 */
function loadSettings() {
    const strict = readJsonStrict(paths.settings);
    let stored = null;
    let migrated = false;

    if (strict.ok) {
        stored = strict.value;
    } else if (strict.exists) {
        const broken = `${paths.settings}.broken-${Date.now()}`;
        try { fs.copyFileSync(paths.settings, broken); } catch { /* 忽略 */ }
        recordError('settings', `配置文件损坏（${strict.error}），已备份为 ${broken} 并重建默认配置`);
        log(`settings.json is invalid (${strict.error}); backed up to ${broken}, rebuilding defaults`);
    }

    if (stored && stored.ss && !stored.vless) {
        stored = migrateLegacySettings(stored);
        migrated = true;
        log('settings.json migrated from v1 (Shadowsocks) to v2 (VLESS+REALITY)');
    }

    const settings = normalize(stored || DEFAULT_SETTINGS);
    const identityChanged = normalizeIdentity(settings);

    const needsPersist = stored !== null
        && strict.exists
        && (!isDeepEqual(stored, settings) || migrated || identityChanged);

    if (needsPersist) {
        try {
            writeJson(paths.settings, settings);
            if (migrated) log('settings.json rewritten with the new schema');
        } catch {
            /* 忽略 */
        }
    } else if (!strict.exists) {
        // 全新安装：立刻落盘，避免密码/密钥每次启动都重新生成
        try { writeJson(paths.settings, settings); } catch { /* 忽略 */ }
    }
    return settings;
}

function saveSettings(settings) {
    ensureDirs();
    writeJson(paths.settings, settings);
}

module.exports = {
    APP_NAME,
    APP_VERSION,
    CORE_VERSIONS,
    paths,
    UNITS,
    LEGACY_UNITS,
    LEGACY_HOME,
    WATCHDOG,
    REALITY_DESTS,
    FINGERPRINTS,
    SS_METHODS,
    SETTINGS_SCHEMA,
    DEFAULT_SETTINGS,
    ensureDirs,
    log,
    run,
    runSync,
    readJson,
    readJsonStrict,
    writeJson,
    randomPassword,
    normalize,
    validate,
    loadSettings,
    saveSettings,
    migrateLegacySettings,
    setIdentityFactory,
    normalizeIdentity,
    settingsFingerprint,
    loadApplied,
    saveApplied,
    loadPaused,
    setPaused,
    recordError,
    clearError,
    rotateLog,
    backupFiles,
    restoreFiles,
    isPort,
    isIpv4,
    isDomain,
    isUuid,
    isDeepEqual,
};
