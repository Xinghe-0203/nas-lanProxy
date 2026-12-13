'use strict';

/**
 * 局域网代理（lan-proxy）Web 服务进程。
 *
 * 以应用用户（TRIM_USERNAME）运行：
 *   - 在 ${TRIM_APPDEST}/app.sock 上监听，接入飞牛统一网关（/app/lan-proxy）；
 *   - 提供页面与静态资源；
 *   - /api/* 转发给 root 代理进程（agent.sock），Web 进程本身不碰特权数据。
 *
 * 写操作统一在这里校验 X-Trim-Isadmin：非管理员一律 403，
 * 即使前端被绕过也改不了配置。
 */

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const zlib = require('node:zlib');
const { parseArgs } = require('node:util');

const { APP_NAME, APP_VERSION } = require('./lib/version');

const MIME_TYPES = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.webmanifest': 'application/manifest+json; charset=utf-8',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.svg': 'image/svg+xml',
    '.ico': 'image/x-icon',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
    '.txt': 'text/plain; charset=utf-8',
};

const HTML_SECURITY_HEADERS = {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-cache, max-age=0',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'SAMEORIGIN',
    'Referrer-Policy': 'no-referrer',
    // 页面内联了一小段启动脚本（BASE / IS_ADMIN），其余资源全部同源。
    'Content-Security-Policy':
        "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'; font-src 'self'; frame-ancestors 'self'; base-uri 'self'",
};

const STATIC_SECURITY_HEADERS = {
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'public, max-age=60',
};

/** 允许的写操作（白名单）：其余 action 一律 403，避免页面被当成通用后门。 */
const WRITE_ACTIONS = new Set([
    'apply',
    'settings.save',
    'identity.regenerate',
    'reality.pick',
    'cores.ensure',
    'service.start',
    'service.stop',
    'service.restart',
    'runtime.reconcile',
    'selftest',
    'legacy.cleanup',
    'error.clear',
]);

/** 允许转发的单元名（与 agent 的白名单呼应，双保险）。 */
const UNIT_ALLOW = new Set([
    'lanproxy-xray.service',
    'lanproxy-route.service',
    'lanproxy-guard.service',
    'lanproxy-frpc.service',
]);

let verbose = false;

/**
 * 开发模式下的身份模拟：dev.sh 会设置 LAN_PROXY_DEV_ADMIN=1，
 * 让本地预览按管理员渲染（否则所有写上界面的按钮都是禁用态）。
 * 生产环境不会设置这个变量，身份始终以网关注入的 X-Trim-Isadmin 为准。
 */
const DEV_ADMIN = process.env.LAN_PROXY_DEV_ADMIN === '1';

function isAdminRequest(request) {
    if (DEV_ADMIN) return true;
    return String(request.headers['x-trim-isadmin'] || '').toLowerCase() === 'true';
}

function log(message) {
    console.log(`[${new Date().toISOString()}] [server] ${message}`);
}

function debug(message) {
    if (verbose) log(message);
}

function parseCli() {
    const { values } = parseArgs({
        options: {
            socket: { type: 'string' },
            port: { type: 'string' },
            host: { type: 'string' },
            'socket-gid': { type: 'string' },
            'ui-dir': { type: 'string' },
            'data-dir': { type: 'string' },
            'agent-socket': { type: 'string' },
            'gateway-prefix': { type: 'string' },
            'app-name': { type: 'string' },
            appname: { type: 'string' },
            version: { type: 'string' },
            verbose: { type: 'boolean' },
        },
        strict: false,
        allowPositionals: true,
    });
    return values;
}

function splitUrl(rawUrl) {
    const raw = String(rawUrl || '/');
    const queryIndex = raw.indexOf('?');
    const rawPath = queryIndex >= 0 ? raw.slice(0, queryIndex) : raw;
    let pathname = rawPath;
    try {
        pathname = decodeURIComponent(rawPath);
    } catch {
        /* 保留原值 */
    }
    if (!pathname.startsWith('/')) pathname = `/${pathname}`;
    return { pathname, rawPath };
}

function stripGatewayPrefix(pathname, gatewayPrefix) {
    if (!gatewayPrefix) return pathname;
    const prefix = String(gatewayPrefix).replace(/\/+$/, '');
    if (!prefix) return pathname;
    if (pathname === prefix) return '/';
    if (pathname.startsWith(`${prefix}/`)) return pathname.slice(prefix.length) || '/';
    return pathname;
}

function computeBasePath(rawPathname, gatewayPrefix) {
    if (!gatewayPrefix) return '/';
    const prefix = String(gatewayPrefix).replace(/\/+$/, '');
    if (!prefix) return '/';
    if (rawPathname === prefix || rawPathname.startsWith(`${prefix}/`)) return `${prefix}/`;
    return '/';
}

function acceptsGzip(request) {
    return /\bgzip\b/i.test(String(request.headers['accept-encoding'] || ''));
}

function sendJson(request, response, statusCode, payload) {
    const body = Buffer.from(JSON.stringify(payload), 'utf8');
    const headers = {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store, max-age=0',
        'X-Content-Type-Options': 'nosniff',
    };
    if (String(request.method).toUpperCase() === 'HEAD') {
        response.writeHead(statusCode, { ...headers, 'Content-Length': body.length });
        response.end();
        return;
    }
    if (body.length > 1024 && acceptsGzip(request)) {
        const gzip = zlib.gzipSync(body, { level: 6 });
        response.writeHead(statusCode, {
            ...headers,
            'Content-Encoding': 'gzip',
            'Content-Length': gzip.length,
            Vary: 'Accept-Encoding',
        });
        response.end(gzip);
        return;
    }
    response.writeHead(statusCode, { ...headers, 'Content-Length': body.length });
    response.end(body);
}

function mimeTypeFor(filePath) {
    return MIME_TYPES[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
}

/* ------------------------------------------------------------------ */
/* 与 root 代理进程通信                                                */
/* ------------------------------------------------------------------ */

function callAgent(agentSocket, request, timeoutMs = 45000) {
    return new Promise((resolve, reject) => {
        const socket = net.createConnection(agentSocket);
        let buffer = '';
        const timer = setTimeout(() => {
            socket.destroy();
            reject(new Error('代理进程响应超时'));
        }, timeoutMs);
        socket.on('connect', () => socket.write(`${JSON.stringify(request)}\n`));
        socket.on('data', (chunk) => {
            buffer += chunk.toString('utf8');
            const index = buffer.indexOf('\n');
            if (index < 0) return;
            clearTimeout(timer);
            socket.end();
            try {
                resolve(JSON.parse(buffer.slice(0, index)));
            } catch (error) {
                reject(error);
            }
        });
        socket.on('error', (error) => {
            clearTimeout(timer);
            reject(error);
        });
    });
}

/* ------------------------------------------------------------------ */
/* API                                                                 */
/* ------------------------------------------------------------------ */

function parseQuery(rawUrl) {
    const out = {};
    const text = String(rawUrl || '');
    const index = text.indexOf('?');
    if (index < 0) return out;
    for (const pair of text.slice(index + 1).split('&')) {
        if (!pair) continue;
        const [key, value] = pair.split('=');
        try {
            out[decodeURIComponent(key)] = decodeURIComponent(value || '');
        } catch {
            out[key] = value || '';
        }
    }
    return out;
}

function readBody(request) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let size = 0;
        request.on('data', (chunk) => {
            size += chunk.length;
            if (size > 4 * 1024 * 1024) {
                reject(new Error('请求体过大'));
                request.destroy();
                return;
            }
            chunks.push(chunk);
        });
        request.on('end', () => {
            const raw = Buffer.concat(chunks).toString('utf8');
            if (!raw.trim()) {
                resolve({});
                return;
            }
            try {
                resolve(JSON.parse(raw));
            } catch {
                reject(new Error('请求体不是合法 JSON'));
            }
        });
        request.on('error', reject);
    });
}

function sanitizeParams(action, params) {
    const clean = params && typeof params === 'object' ? { ...params } : {};
    if (clean.unit !== undefined) {
        if (!UNIT_ALLOW.has(clean.unit)) return null;
    }
    if (action === 'logs.read' && clean.unit && !UNIT_ALLOW.has(clean.unit)) return null;
    return clean;
}

function createApi(agentSocket) {
    return async function api(request, response, requestPath, method, body) {
        const username = String(request.headers['x-trim-username'] || '');
        const isAdmin = isAdminRequest(request);

        if (requestPath === '/api/ping') {
            sendJson(request, response, 200, { ok: true, app: APP_NAME, version: APP_VERSION, time: Date.now() });
            return;
        }

        // 读取类接口：任何登录用户都可以查看
        if (requestPath === '/api/status' && method === 'GET') {
            const result = await callAgent(agentSocket, { action: 'status' });
            sendJson(request, response, 200, { ...result, viewer: { username, isAdmin } });
            return;
        }

        if (requestPath === '/api/settings' && method === 'GET') {
            const result = await callAgent(agentSocket, { action: 'settings.get' });
            sendJson(request, response, 200, result);
            return;
        }

        if (requestPath === '/api/client-configs' && method === 'GET') {
            const params = parseQuery(request.url);
            const result = await callAgent(agentSocket, { action: 'client.configs', params });
            sendJson(request, response, 200, result);
            return;
        }

        if (requestPath === '/api/accesslog' && method === 'GET') {
            const result = await callAgent(agentSocket, { action: 'accesslog.read', params: { lines: 30 } });
            sendJson(request, response, 200, result);
            return;
        }

        if (requestPath === '/api/applog' && method === 'GET') {
            const result = await callAgent(agentSocket, { action: 'applog.read', params: { lines: 300 } });
            sendJson(request, response, 200, result);
            return;
        }

        // 只读诊断对普通用户开放：连不上的是他们自己的手机，排查不应该卡在权限上。
        // 必须在「写操作仅管理员」这一关之前处理。
        if (requestPath === '/api/action' && method === 'POST' && body && body.action === 'diagnose') {
            const result = await callAgent(agentSocket, { action: 'diagnose', params: {} }, 60000);
            sendJson(request, response, 200, result);
            return;
        }

        // 写操作：仅管理员
        if (!isAdmin) {
            sendJson(request, response, 403, { ok: false, error: '仅管理员可以修改配置' });
            return;
        }

        if (requestPath === '/api/logs' && (method === 'GET' || method === 'POST')) {
            const params = method === 'POST' ? body : parseQuery(request.url);
            if (!UNIT_ALLOW.has(String(params.unit || ''))) {
                sendJson(request, response, 400, { ok: false, error: '不支持的日志单元' });
                return;
            }
            const result = await callAgent(agentSocket, { action: 'logs.read', params });
            sendJson(request, response, 200, result);
            return;
        }


        if (requestPath === '/api/settings' && method === 'POST') {
            if (!body || typeof body.settings !== 'object' || body.settings === null || Array.isArray(body.settings)) {
                sendJson(request, response, 400, { ok: false, error: '缺少 settings 对象' });
                return;
            }
            const result = await callAgent(agentSocket, { action: 'settings.save', params: { settings: body.settings } });
            sendJson(request, response, result.ok === false ? 400 : 200, result);
            return;
        }

        if (requestPath === '/api/apply' && method === 'POST') {
            if (!body || typeof body.settings !== 'object' || body.settings === null || Array.isArray(body.settings)) {
                sendJson(request, response, 400, { ok: false, error: '缺少 settings 对象' });
                return;
            }
            const result = await callAgent(agentSocket, { action: 'apply', params: { settings: body.settings } }, 180000);
            sendJson(request, response, 200, result);
            return;
        }

        if (requestPath === '/api/action' && method === 'POST') {
            const action = String(body.action || '');
            if (!WRITE_ACTIONS.has(action)) {
                sendJson(request, response, 403, { ok: false, error: '不允许的操作' });
                return;
            }
            const params = sanitizeParams(action, body.params);
            if (params === null) {
                sendJson(request, response, 400, { ok: false, error: '不支持的单元' });
                return;
            }
            // 只把这些布尔开关透传给后端，其余参数一律不带（防止绕过配置校验）
            if (action === 'runtime.reconcile' && typeof body.params?.applyIfDirty === 'boolean') {
                params.applyIfDirty = body.params.applyIfDirty;
            }
            const result = await callAgent(agentSocket, { action, params }, 120000);
            sendJson(request, response, 200, result);
            return;
        }

        sendJson(request, response, 404, { ok: false, error: 'not_found' });
    };
}

/* ------------------------------------------------------------------ */
/* 静态资源与页面                                                      */
/* ------------------------------------------------------------------ */

async function serveFile(request, response, filePath) {
    let stat = null;
    try {
        stat = await fsp.stat(filePath);
    } catch {
        stat = null;
    }
    if (!stat || !stat.isFile()) return false;
    const headers = {
        ...STATIC_SECURITY_HEADERS,
        'Content-Type': mimeTypeFor(filePath),
        'Content-Length': stat.size,
    };
    response.writeHead(200, headers);
    if (String(request.method).toUpperCase() === 'HEAD') {
        response.end();
        return true;
    }
    await new Promise((resolve) => {
        const stream = fs.createReadStream(filePath);
        stream.on('error', () => {
            response.destroy();
            resolve();
        });
        stream.on('end', resolve);
        stream.pipe(response);
    });
    return true;
}

function escapeJsonForScript(value) {
    return JSON.stringify(value).replace(/</g, '\\u003c').replace(/>/g, '\\u003e');
}

async function main() {
    const args = parseCli();
    verbose = args.verbose === true;

    const uiDir = path.resolve(args['ui-dir'] || path.join(__dirname, '../ui'));
    const dataDir = path.resolve(args['data-dir'] || process.env.TRIM_PKGVAR || `/tmp/${APP_NAME}`);
    const gatewayPrefix = args['gateway-prefix'] || `/app/${APP_NAME}`;
    const appName = args['app-name'] || args.appname || APP_NAME;
    const version = args.version || APP_VERSION;
    const socketPath = args.socket ? path.resolve(args.socket) : null;
    const port = args.port ? Number.parseInt(args.port, 10) : null;
    const host = args.host || '127.0.0.1';
    const socketGid = Number.parseInt(args['socket-gid'] || '', 10);
    const agentSocket = path.resolve(args['agent-socket'] || path.join(dataDir, 'agent.sock'));

    fs.mkdirSync(dataDir, { recursive: true });
    let indexTemplate = await fsp.readFile(path.join(uiDir, 'index.html'), 'utf8');
    const api = createApi(agentSocket);

    const requestHandler = async (request, response) => {
        try {
            const method = String(request.method).toUpperCase();
            const { pathname, rawPath } = splitUrl(request.url);
            const base = computeBasePath(rawPath, gatewayPrefix);
            const requestPath = stripGatewayPrefix(pathname, gatewayPrefix);
            debug(`${method} ${request.url} -> ${requestPath}`);

            if (requestPath === '/healthz') {
                sendJson(request, response, 200, { ok: true, app: appName, version });
                return;
            }

            if (requestPath.startsWith('/api/')) {
                if (method !== 'GET' && method !== 'POST' && method !== 'HEAD') {
                    sendJson(request, response, 405, { ok: false, error: 'method_not_allowed' });
                    return;
                }
                let body = {};
                if (method === 'POST') {
                    try {
                        body = await readBody(request);
                    } catch (error) {
                        sendJson(request, response, 400, { ok: false, error: String(error.message) });
                        return;
                    }
                }
                try {
                    await api(request, response, requestPath, method, body);
                } catch (error) {
                    sendJson(request, response, 500, { ok: false, error: String(error && error.message ? error.message : error) });
                }
                return;
            }

            const renderPage = () => {
                const html = indexTemplate
                    .replaceAll('__FN_BASE_RAW__', base)
                    .replaceAll('__FN_BASE__', escapeJsonForScript(base))
                    .replaceAll('__FN_VERSION__', escapeJsonForScript(version))
                    .replaceAll('__FN_APPNAME__', escapeJsonForScript(appName))
                    .replaceAll('__FN_DISPLAY_NAME__', escapeJsonForScript('局域网代理'))
                    .replaceAll('__FN_USERNAME__', escapeJsonForScript(String(request.headers['x-trim-username'] || '')))
                    .replaceAll('__FN_ISADMIN__', isAdminRequest(request) ? 'true' : 'false');
                const page = Buffer.from(html, 'utf8');
                response.writeHead(200, { ...HTML_SECURITY_HEADERS, 'Content-Length': page.length });
                response.end(page);
            };

            if (requestPath === '/' || requestPath === '/index.html') {
                renderPage();
                return;
            }

            const uiRoot = path.resolve(uiDir);
            const resolved = path.resolve(uiRoot, `.${requestPath}`);
            if (resolved !== uiRoot && !resolved.startsWith(`${uiRoot}${path.sep}`)) {
                sendJson(request, response, 403, { ok: false, error: 'forbidden' });
                return;
            }
            if (await serveFile(request, response, resolved)) return;

            if (!path.extname(requestPath)) {
                renderPage();
                return;
            }

            sendJson(request, response, 404, { ok: false, error: 'not_found' });
        } catch (error) {
            log(`request failed: ${error && error.message ? error.message : String(error)}`);
            if (!response.headersSent) {
                sendJson(request, response, 500, { ok: false, error: 'internal_error' });
            } else {
                response.destroy();
            }
        }
    };

    const server = http.createServer((request, response) => {
        requestHandler(request, response);
    });
    server.keepAliveTimeout = 65000;

    let shutdownCalled = false;
    const shutdown = () => {
        if (shutdownCalled) return;
        shutdownCalled = true;
        log('shutting down');
        const done = () => process.exit(0);
        server.close(done);
        setTimeout(done, 3000).unref();
    };
    process.on('SIGTERM', shutdown);
    process.on('SIGINT', shutdown);
    process.on('uncaughtException', (error) => log(`uncaughtException: ${error && error.stack ? error.stack : error}`));
    process.on('unhandledRejection', (error) => log(`unhandledRejection: ${error && error.stack ? error.stack : error}`));

    // index.html 热更新：改前端时不用重启进程
    if (socketPath) {
        try {
            fs.watchFile(path.join(uiDir, 'index.html'), { interval: 2000 }, async () => {
                try {
                    indexTemplate = await fsp.readFile(path.join(uiDir, 'index.html'), 'utf8');
                    log('index.html reloaded');
                } catch { /* 忽略 */ }
            });
        } catch { /* 忽略 */ }

        try {
            fs.unlinkSync(socketPath);
        } catch {
            /* 不存在则忽略 */
        }
        server.listen(socketPath, () => {
            try {
                fs.chmodSync(socketPath, 0o660);
                if (process.getuid && process.getuid() === 0 && Number.isInteger(socketGid) && socketGid > 0) {
                    fs.chownSync(socketPath, 0, socketGid);
                }
            } catch {
                /* 权限设置失败不阻塞启动 */
            }
            log(`ready on unix:${socketPath} (prefix=${gatewayPrefix}, pid=${process.pid})`);
        });
    } else {
        const listenPort = Number.isFinite(port) && port > 0 ? port : 18086;
        server.listen(listenPort, host, () => {
            log(`ready on http://${host}:${listenPort}/ (prefix=${gatewayPrefix}, pid=${process.pid})`);
        });
    }
}

main().catch((error) => {
    log(`fatal: ${error && error.stack ? error.stack : error}`);
    process.exit(1);
});
