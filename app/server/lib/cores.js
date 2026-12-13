'use strict';

/**
 * 内核管理：从安装包里把 xray / frpc 安装到 ${TRIM_PKGHOME}。
 *
 * 关键点（2.0 的变化）：
 *   - 内核随包分发（app/cores/<arch>/），不再去主机上找 xray；
 *   - 只认「本应用安装包里的内核」，不会被 3x-ui / mihomo / 手工部署的同名文件污染；
 *   - 按 sha256 判断是否需要重装：升级包换内核后能落盘，没换则一次都不重复拷。
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const { paths, log, readJson, writeJson } = require('./core');

/** 安装包里的内核目录：<app>/cores/<arch>。 */
function bundledDir() {
    return path.join(__dirname, '..', '..', 'cores');
}

/** 随包内核清单（build.sh 会校验它和实际文件一致）。 */
function readManifest() {
    return readJson(path.join(bundledDir(), 'cores.json'), null);
}

function archName() {
    switch (process.arch) {
        case 'x64': return 'linux-amd64';
        case 'arm64': return 'linux-arm64';
        default: return `linux-${process.arch}`;
    }
}

/**
 * 找到随包分发的可执行文件。
 * @returns {{file:string, arch:string}|null}
 */
function bundledBinary(kind) {
    const arch = archName();
    const file = path.join(bundledDir(), arch, kind);
    try {
        fs.accessSync(file, fs.constants.R_OK);
        return { file, arch };
    } catch {
        return null;
    }
}

function sha256File(file) {
    return new Promise((resolve, reject) => {
        const hash = crypto.createHash('sha256');
        const stream = fs.createReadStream(file);
        stream.on('error', reject);
        stream.on('data', (chunk) => hash.update(chunk));
        stream.on('end', () => resolve(hash.digest('hex')));
    });
}

function sha256Sync(file) {
    return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

/**
 * 确保某个内核已就位且内容正确。
 * @param {'xray'|'frpc'} kind
 * @param {{force?:boolean}} [options]
 * @returns {Promise<{ok:boolean, file:string, arch:string, changed:boolean, error?:string, version?:string}>}
 */
async function ensureCore(kind, options = {}) {
    const target = kind === 'xray' ? paths.xrayBin : paths.frpcBin;
    const bundled = bundledBinary(kind);
    if (!bundled) {
        return {
            ok: false,
            file: target,
            arch: archName(),
            changed: false,
            error: `安装包不包含 ${kind} 内核（当前架构 ${archName()}）。请在支持该架构的包中安装。`,
        };
    }

    let bundledHash = '';
    try {
        bundledHash = await sha256File(bundled.file);
    } catch (error) {
        return { ok: false, file: target, arch: bundled.arch, changed: false, error: `读取安装包内核失败：${error && error.message}` };
    }

    // 清单校验：安装包在传输/解包过程中损坏时，绝不把坏二进制装到 home 里。
    const manifest = readManifest();
    const expected = manifest && manifest[kind] && manifest[kind].files
        && manifest[kind].files[bundled.arch] && manifest[kind].files[bundled.arch].sha256;
    if (expected && expected !== bundledHash) {
        return {
            ok: false, file: target, arch: bundled.arch, changed: false,
            error: `安装包里的 ${kind} 校验失败（清单 ${expected.slice(0, 12)}…，实际 ${bundledHash.slice(0, 12)}…），请重新安装应用。`,
        };
    }

    let currentHash = '';
    if (fs.existsSync(target)) {
        try {
            currentHash = await sha256File(target);
        } catch {
            currentHash = '';
        }
    }

    let changed = false;
    if (options.force || currentHash !== bundledHash) {
        try {
            fs.mkdirSync(path.dirname(target), { recursive: true });
            const tmp = `${target}.tmp-${process.pid}`;
            fs.copyFileSync(bundled.file, tmp);
            fs.chmodSync(tmp, 0o755);
            fs.renameSync(tmp, target);
            changed = true;
            log(`core ${kind}: installed from bundle (${bundled.arch}, sha256=${bundledHash.slice(0, 12)}…)`);
        } catch (error) {
            return { ok: false, file: target, arch: bundled.arch, changed: false, error: `安装内核失败：${error && error.message}` };
        }
    }

    const state = readJson(paths.coreState, {}) || {};
    state[kind] = {
        arch: bundled.arch,
        sha256: bundledHash,
        installedAt: state[kind] && state[kind].sha256 === bundledHash ? state[kind].installedAt : new Date().toISOString(),
    };
    try { writeJson(paths.coreState, state); } catch { /* 忽略 */ }

    return { ok: true, file: target, arch: bundled.arch, changed, sha256: bundledHash };
}

/** 两个内核一起装。 */
async function ensureCores(options = {}) {
    const xray = await ensureCore('xray', options);
    const frpc = await ensureCore('frpc', options);
    return { xray, frpc, ok: xray.ok && frpc.ok };
}

/**
 * 内核自检：能不能执行、版本对不对。
 * @returns {Promise<{ok:boolean, version:string, detail:string}>}
 */
async function verifyCore(kind) {
    const bin = kind === 'xray' ? paths.xrayBin : paths.frpcBin;
    if (!fs.existsSync(bin)) return { ok: false, version: '', detail: '内核尚未安装' };
    const { run } = require('./core');
    const args = kind === 'xray' ? ['version'] : ['-v'];
    const result = await run(bin, args, { timeout: 8000 });
    const output = `${result.stdout || ''}${result.stderr || ''}`.trim();
    const version = (output.match(/(\d+\.\d+\.\d+)/) || [])[1] || '';
    return { ok: result.code === 0, version, detail: output.split('\n')[0] || '' };
}

/** 安装包是否覆盖当前架构（用于安装期提示）。 */
function bundleSupportsHost() {
    return fs.existsSync(path.join(bundledDir(), archName()));
}

module.exports = {
    archName,
    bundledDir,
    bundledBinary,
    bundleSupportsHost,
    ensureCore,
    ensureCores,
    verifyCore,
    sha256File,
    sha256Sync,
};
