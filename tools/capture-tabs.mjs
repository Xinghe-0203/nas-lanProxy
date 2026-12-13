#!/usr/bin/env node
/**
 * 逐个页面截图，便于人工复核 UI（深浅两套 + 移动端）。
 *
 * 用法：
 *   node tools/capture-tabs.mjs [baseUrl] [outDir]
 *   node tools/capture-tabs.mjs http://127.0.0.1:18086/app/lan-proxy/ docs/screenshots
 *
 * 前置：应用已在开发模式启动（tools/dev.sh），本机有 chromium（或设置 CHROME_BIN）。
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const BASE = process.argv[2] || 'http://127.0.0.1:18086/app/lan-proxy/';
const OUT = process.argv[3] || 'docs/screenshots';
const CHROME = process.env.CHROME_BIN || 'chromium';

const VIEWS = [
    ['overview', '总览'],
    ['service', '代理服务'],
    ['network', '网络与路由'],
    ['relay', 'FRP 中转'],
    ['client', '客户端'],
    ['logs', '日志'],
];

fs.mkdirSync(OUT, { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const port = 9300 + Math.floor(Math.random() * 300);
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'lan-proxy-chrome-'));
const chrome = spawn(CHROME, [
    '--headless=new', '--disable-gpu', '--no-sandbox', '--disable-dev-shm-usage',
    `--user-data-dir=${profile}`, `--remote-debugging-port=${port}`,
    '--window-size=1440,1100', 'about:blank',
], { stdio: 'ignore' });

const kill = () => {
    try { chrome.kill('SIGKILL'); } catch { /* noop */ }
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch { /* noop */ }
};

try {
    let list = null;
    for (let i = 0; i < 60 && !list; i += 1) {
        try {
            const response = await fetch(`http://127.0.0.1:${port}/json/list`);
            if (response.ok) list = await response.json();
        } catch { /* 继续等 */ }
        if (!list) await sleep(200);
    }
    if (!list) throw new Error('Chromium 未就绪');

    const page = list.find((item) => item.type === 'page');
    const ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });

    let seq = 0;
    const pending = new Map();
    const events = [];
    ws.onmessage = (event) => {
        const message = JSON.parse(event.data);
        if (message.id && pending.has(message.id)) {
            pending.get(message.id)(message);
            pending.delete(message.id);
        } else if (message.method) {
            events.push(message);
        }
    };
    const send = (method, params = {}) => new Promise((resolve) => {
        const id = (seq += 1);
        pending.set(id, resolve);
        ws.send(JSON.stringify({ id, method, params }));
    });
    const shoot = async (file) => {
        const shot = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
        fs.writeFileSync(path.join(OUT, file), Buffer.from(shot.result.data, 'base64'));
        console.log(`wrote ${path.join(OUT, file)}`);
    };

    await send('Page.enable');
    await send('Runtime.enable');
    await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
    await send('Page.navigate', { url: BASE });
    await sleep(4500);

    for (const [view, label] of VIEWS) {
        await send('Runtime.evaluate', { expression: `document.querySelector('.nav-item[data-view="${view}"]').click()` });
        await sleep(900);
        await shoot(`v2-${view}.png`);
        console.log(`  ${label}`);
    }

    // 深色主题
    await send('Page.navigate', { url: `${BASE}?theme=dark` });
    await sleep(3500);
    await shoot('v2-overview-dark.png');

    // 移动端
    await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
    await send('Runtime.evaluate', { expression: `document.querySelector('.nav-item[data-view="overview"]').click()` });
    await sleep(900);
    await shoot('v2-mobile-overview.png');

    const exceptions = events.filter((event) => event.method === 'Runtime.exceptionThrown');
    if (exceptions.length) {
        console.error(`✗ 页面有 ${exceptions.length} 个未捕获异常`);
        process.exitCode = 1;
    } else {
        console.log('无未捕获异常');
    }
    ws.close();
} finally {
    kill();
}
