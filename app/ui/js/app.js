'use strict';

/* 局域网代理 2.0 —— 前端逻辑（原生 JS，无框架、无外部依赖） */

const $ = (sel, root) => (root || document).querySelector(sel);
const $$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));

const REALITY_DESTS = [
    'www.microsoft.com:443',
    'www.apple.com:443',
    'www.cloudflare.com:443',
    'dl.google.com:443',
    'addons.mozilla.org:443',
];

const state = {
    settings: null,
    status: null,
    view: 'overview',
    busy: false,
    client: null,
    // 客户端页当前展示哪个协议（vless / ss）
    proto: 'vless',
    bannerSignature: '',
};

/* ---------------- 基础 ---------------- */

function api(path, options = {}) {
    return fetch(BASE + path.replace(/^\//, ''), {
        method: options.method || 'GET',
        headers: { 'Content-Type': 'application/json' },
        body: options.body ? JSON.stringify(options.body) : undefined,
        cache: 'no-store',
    }).then((res) => res.json()).catch((error) => ({
        ok: false,
        error: String(error && error.message ? error.message : error),
    }));
}

let toastTimer = null;
function toast(message, isError) {
    const box = $('#toast');
    box.textContent = message;
    box.classList.toggle('err', Boolean(isError));
    box.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { box.hidden = true; }, isError ? 5200 : 2600);
}

async function copyText(text, label) {
    if (!text) {
        toast('没有可复制的内容', true);
        return;
    }
    try {
        await navigator.clipboard.writeText(text);
        toast(`${label || '内容'}已复制`);
    } catch {
        const area = document.createElement('textarea');
        area.value = text;
        area.style.position = 'fixed';
        area.style.opacity = '0';
        document.body.appendChild(area);
        area.select();
        try {
            document.execCommand('copy');
            toast(`${label || '内容'}已复制`);
        } catch {
            toast('复制失败，请手动选择文本', true);
        }
        document.body.removeChild(area);
    }
}

function escapeHtml(text) {
    return String(text).replace(/[&<>"']/g, (ch) => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[ch]));
}

/* ---------------- 主题 ---------------- */

function applyTheme(theme) {
    if (theme === 'dark' || theme === 'light') {
        document.documentElement.dataset.theme = theme;
    }
}

window.addEventListener('message', (event) => {
    const data = event && event.data;
    if (!data || typeof data !== 'object') return;
    if (data.type === 'theme' || data.type === 'themeChange') {
        applyTheme(data.theme || data.value || '');
    }
});

(() => {
    const q = new URLSearchParams(location.search).get('theme');
    if (q) applyTheme(q);
})();

/* ---------------- 导航 ---------------- */

const PAGE_META = {
    overview: ['总览', '服务状态与接入方式'],
    service: ['代理服务', 'VLESS + REALITY 身份与监听'],
    network: ['网络与路由', '出口网关与 IPv6 入站白名单'],
    relay: ['FRP 中转', 'IPv6 不可用时的备用通道'],
    client: ['客户端', '扫码 / 链接 / 配置片段'],
    logs: ['日志', '服务日志与维护'],
};

function showView(view) {
    state.view = view;
    $$('.nav-item').forEach((item) => item.classList.toggle('is-active', item.dataset.view === view));
    $$('.view').forEach((section) => section.classList.toggle('is-active', section.id === `view-${view}`));
    const meta = PAGE_META[view] || ['', ''];
    $('#page-title').textContent = meta[0];
    $('#page-sub').textContent = meta[1];
    closeDrawer();
    if (view === 'logs' && !$('#log-box').dataset.loaded) readLogs();
    if (view === 'client' && !$('#accesslog-box').dataset.loaded) {
        $('#accesslog-box').dataset.loaded = '1';
        readAccessLog();
    }
}

function openDrawer() {
    $('#side').classList.add('is-open');
    $('#scrim').hidden = false;
}
function closeDrawer() {
    $('#side').classList.remove('is-open');
    $('#scrim').hidden = true;
}

/* ---------------- 状态渲染 ---------------- */

const STATE_TEXT = {
    active: '运行中', failed: '异常', inactive: '已停止', unknown: '未知',
};

function setState(el, kind, text) {
    el.textContent = text;
    el.classList.remove('ok', 'warn', 'err');
    if (kind) el.classList.add(kind);
}

function renderStatus(status) {
    state.status = status;

    const components = status.components || {};
    const paused = (c) => c && c.paused;
    const sim = status.sim === true;

    const proxy = components.proxy || {};
    const proxyState = $('#tile-proxy [data-field="proxy-state"]');
    if (sim) setState(proxyState, '', '模拟模式');
    else if (paused(proxy)) setState(proxyState, 'warn', '手动停止');
    else if (proxy.state === 'active') setState(proxyState, 'ok', '运行中');
    else if (proxy.state === 'failed') setState(proxyState, 'err', '异常');
    else setState(proxyState, '', STATE_TEXT[proxy.state] || '未知');
    {
        const st = state.settings || {};
        const parts = [];
        if (st.vless && st.vless.enabled) parts.push(`V :${st.vless.port}`);
        if (st.ss && st.ss.enabled) parts.push(`SS :${st.ss.port}`);
        $('#tile-proxy [data-field="proxy-port"]').textContent = parts.join('  ') || '—';
        $('#tile-proxy [data-field="proxy-port"]').classList.toggle('small', parts.length > 1);
    }
    const xray = (status.cores && status.cores.xray) || {};
    $('#tile-proxy [data-field="proxy-core"]').textContent = xray.version ? `xray ${xray.version}` : '内核缺失';
    $('#tile-proxy').classList.toggle('is-off', proxy.state !== 'active' && !paused(proxy));

    const route = components.route || {};
    const routeState = $('#tile-route [data-field="route-state"]');
    if (sim) setState(routeState, '', '模拟模式');
    else if (paused(route)) setState(routeState, 'warn', '手动停止');
    else if (route.state === 'active') setState(routeState, 'ok', '运行中');
    else if (route.state === 'failed') setState(routeState, 'err', '异常');
    else setState(routeState, '', STATE_TEXT[route.state] || '未知');
    const r = (state.settings && state.settings.route) || {};
    $('#tile-route [data-field="route-gateway"]').textContent = r.enabled ? (r.gateway || '—') : '未启用';
    $('#tile-route [data-field="route-gateway"]').classList.toggle('small', !r.enabled);
    $('#tile-route [data-field="route-table"]').textContent = r.enabled ? `table ${r.table}` : '';

    const guard = components.guard || {};
    const guardState = $('#tile-guard [data-field="guard-state"]');
    if (sim) setState(guardState, '', '模拟模式');
    else if (paused(guard)) setState(guardState, 'warn', '手动停止');
    else if (guard.tableLoaded) setState(guardState, 'ok', '已启用');
    else if (guard.state === 'active') setState(guardState, 'warn', '表未加载');
    else setState(guardState, '', '未启用');
    const g = (state.settings && state.settings.guard) || {};
    $('#tile-guard [data-field="guard-ports"]').textContent = g.enabled && g.tcpPorts
        ? g.tcpPorts.slice(0, 4).join(', ') + (g.tcpPorts.length > 4 ? '…' : '')
        : '未启用';
    $('#tile-guard [data-field="guard-ports"]').classList.toggle('small', !g.enabled);
    $('#tile-guard [data-field="guard-meta"]').textContent = g.enabled ? `${g.tcpPorts.length} TCP` : '';

    const frp = components.frp || {};
    const frpState = $('#tile-frp [data-field="frp-state"]');
    if (sim) setState(frpState, '', '模拟模式');
    else if (paused(frp)) setState(frpState, 'warn', '手动停止');
    else if (frp.state === 'active') setState(frpState, 'ok', '运行中');
    else if (frp.state === 'failed') setState(frpState, 'err', '异常');
    else setState(frpState, '', STATE_TEXT[frp.state] || '未配置');
    const f = (state.settings && state.settings.frp) || {};
    $('#tile-frp [data-field="frp-addr"]').textContent = f.enabled ? (f.serverAddr || '—') : '未启用';
    $('#tile-frp [data-field="frp-addr"]').classList.toggle('small', !f.enabled);
    if (f.enabled && f.serverAddr) $('#tile-frp [data-field="frp-addr"]').classList.remove('small');
    $('#tile-frp [data-field="frp-meta"]').textContent = f.enabled ? `:${f.remotePort}` : '';

    // 接入信息
    const ipv6 = status.ipv6 || {};
    const ddns = status.ddns || {};
    const listenerPorts = (status.listen || []).map((item) => item.local);
    const rows = [
        ['本机 IPv6', (ipv6.addresses || []).map((a) => a.address).join(' , ') || '未获取到'],
        ['DDNS 域名', ddns.domain || '未配置'],
        ['域名解析', ddns.resolved && ddns.resolved.length
            ? `${ddns.resolved.join(' , ')}${ddns.matches ? '（与本机一致）' : '（与本机不一致）'}`
            : (ddns.error ? `解析失败：${ddns.error}` : '—')],
        ['监听端口', listenerPorts.join(' , ') || '未监听'],
        ['模拟模式', status.sim ? '是（不接触系统服务）' : '否'],
    ];
    $('#access-info').innerHTML = rows
        .map(([k, v]) => `<dt>${escapeHtml(k)}</dt><dd>${escapeHtml(String(v))}</dd>`)
        .join('');
    $('#sim-badge').hidden = !status.sim;

    // 内核
    const cores = status.cores || {};
    const coreRows = [
        ['架构', cores.arch || '—'],
        ['xray', cores.xray && cores.xray.installed
            ? `${cores.xray.version || '—'}${cores.xray.ok ? '' : '（不可执行）'}`
            : '未安装'],
        ['frpc', cores.frpc && cores.frpc.installed
            ? `${cores.frpc.version || '—'}${cores.frpc.ok ? '' : '（不可执行）'}`
            : '未安装'],
        ['包内核', cores.bundled ? '包含当前架构' : '不含当前架构'],
    ];
    $('#core-info').innerHTML = coreRows
        .map(([k, v]) => `<dt>${escapeHtml(k)}</dt><dd>${escapeHtml(String(v))}</dd>`)
        .join('');

    // 提示条
    const health = status.health || {};
    const issues = health.issues || [];
    const banner = $('#banner');
    const fix = $('#banner-fix');
    fix.hidden = !IS_ADMIN;

    // 用户点过「忽略」的问题：按 issue.key + 文案做签名，只有内容真的变了才重新出现
    const signature = issues.map((item) => `${item.key}:${item.text}`).join('|');
    const ignored = localStorage.getItem('lanproxy.ignoredBanner') || '';
    const hasError = issues.some((item) => item.level === 'error');
    const showBanner = issues.length > 0 && (hasError || signature !== ignored);

    if (showBanner) {
        banner.hidden = false;
        banner.classList.toggle('is-error', hasError);
        $('#banner-title').textContent = hasError ? '运行状态异常' : '需要注意';
        $('#banner-list').innerHTML = issues
            .map((item) => `<li>${escapeHtml(item.text)}</li>`)
            .concat(health.lastError && health.lastError.message
                ? [`<li>最近一次错误：${escapeHtml(health.lastError.message)}</li>`]
                : [])
            .join('');
        $('#banner-close').hidden = hasError;   // 有硬错误时不鼓励直接关掉
    } else {
        banner.hidden = true;
        banner.classList.remove('is-error');
        $('#banner-list').innerHTML = '';
    }
    state.bannerSignature = signature;

    // 实时路由
    const routing = status.routing || {};
    const dump = [];
    if (routing.rules && routing.rules.length) dump.push('# ip -4 rule', ...routing.rules);
    if (routing.table && routing.table.length) dump.push('', `# table ${r.table ? r.table : ''}`, ...routing.table);
    if (routing.defaultRoute && routing.defaultRoute.length) dump.push('', '# 默认路由（保持不变）', ...routing.defaultRoute);
    if (routing.guardTable) dump.push('', '# IPv6 入站白名单', routing.guardTable);
    $('#route-dump').textContent = dump.length ? dump.join('\n') : '（无）';

    // 旧部署
    const legacy = status.legacy || {};
    const active = legacy.activeUnits || [];
    if (active.length) {
        $('#legacy-card').hidden = false;
        $('#legacy-body').innerHTML =
            `<p class="note">检测到仍在运行的手工部署服务：</p><pre class="code">${escapeHtml(active.map((x) => `${x.unit} (${x.state})`).join('\n'))}</pre>`
            + (IS_ADMIN ? '<div class="actions"><button class="btn" id="btn-legacy-top">停用旧服务</button></div>' : '');
        const btn = $('#btn-legacy-top');
        if (btn) btn.addEventListener('click', cleanupLegacy);
    } else {
        $('#legacy-card').hidden = true;
    }
}

async function refreshStatus() {
    const conn = $('#conn');
    try {
        const result = await api('api/status');
        if (result && result.ok !== false) {
            conn.classList.add('ok');
            conn.classList.remove('err');
            $('#conn-text').textContent = '已连接';
            renderStatus(result);
            if (!state.settings) await loadSettings();
        } else {
            throw new Error(result && result.error ? result.error : '状态获取失败');
        }
    } catch (error) {
        conn.classList.remove('ok');
        conn.classList.add('err');
        $('#conn-text').textContent = '连接失败';
        $('#access-info').innerHTML = `<dt>错误</dt><dd>${escapeHtml(error.message || String(error))}</dd>`
            + '<dt>建议</dt><dd>确认应用已启动；若刚升级，可在应用中心停止再启动一次</dd>';
    }
}

/* ---------------- 表单 ---------------- */

function fillForm(settings) {
    state.settings = settings;
    const v = settings.vless || {};
    const reality = v.reality || {};
    const route = settings.route || {};
    const guard = settings.guard || {};
    const frp = settings.frp || {};
    const client = settings.client || {};

    $('#vless-uuid').value = v.uuid || '';
    $('#reality-public').value = reality.publicKey || '';
    $('#reality-shortid').value = reality.shortId || '';
    $('#reality-fp').value = reality.fingerprint || 'chrome';
    const destSelect = $('#reality-dest');
    const dests = REALITY_DESTS.slice();
    if (reality.dest && !dests.includes(reality.dest)) dests.unshift(reality.dest);
    destSelect.innerHTML = dests.map((d) => `<option value="${escapeHtml(d)}">${escapeHtml(d)}</option>`).join('');
    destSelect.value = reality.dest || dests[0];

    $('#vless-enabled').checked = v.enabled !== false;
    $('#vless-port').value = v.port || 8443;
    $('#vless-ipv4').checked = Boolean(v.listenIPv4);
    $('#vless-ipv4-port').value = v.ipv4Port || 8444;
    $('#vless-udp').checked = v.udp !== false;
    $('#row-ipv4-port').style.display = v.listenIPv4 ? '' : 'none';

    const ss = settings.ss || {};
    $('#ss-enabled').checked = ss.enabled !== false;
    $('#ss-port').value = ss.port || 18388;
    $('#ss-method').value = ss.method || 'chacha20-ietf-poly1305';
    $('#ss-password').value = ss.password || '';
    $('#ss-ipv4').checked = Boolean(ss.listenIPv4);
    $('#ss-ipv4-port').value = ss.ipv4Port || 18389;
    $('#ss-udp').checked = ss.udp !== false;
    $('#row-ss-ipv4-port').style.display = ss.listenIPv4 ? '' : 'none';

    $('#route-enabled').checked = Boolean(route.enabled);
    $('#route-gateway').value = route.gateway || '';
    $('#route-mark').value = route.mark === undefined ? 255 : route.mark;
    $('#route-table').value = route.table || 1731;
    $('#route-priority').value = route.priority || 9000;

    $('#guard-enabled').checked = Boolean(guard.enabled);
    $('#guard-tcp').value = (guard.tcpPorts || []).join(', ');
    $('#guard-udp').value = (guard.udpPorts || []).join(', ');

    $('#frp-enabled').checked = Boolean(frp.enabled);
    $('#frp-addr').value = frp.serverAddr || '';
    $('#frp-server-port').value = frp.serverPort || 7000;
    $('#frp-remote-port').value = frp.remotePort || v.port || 8443;
    $('#frp-protocol').value = frp.protocol === 'ss' ? 'ss' : 'vless';
    $('#frp-token').value = frp.token || '';
    $('#frp-user').value = frp.user || '';
    $('#frp-tls').checked = frp.tls !== false;
    $('#frp-encryption').checked = frp.encryption !== false;
    $('#frp-compression').checked = frp.compression !== false;

    $('#client-name').value = client.nodeName || 'HomeLAN';
    $('#client-literal').checked = client.includeIpLiteral !== false;
    $('#ddns-domain').value = (settings.ddns && settings.ddns.domain) || '';
    if (client.host) $('#client-host').value = client.host;
}

function parsePorts(text) {
    return String(text || '')
        .split(/[,，\s]+/)
        .map((item) => item.trim())
        .filter(Boolean)
        .map(Number)
        .filter((n) => Number.isInteger(n) && n >= 1 && n <= 65535);
}

/** 从表单收集完整配置（以当前 settings 为底，只覆盖页面上的字段）。 */
function collectForm() {
    const current = state.settings || {};
    const v = current.vless || {};
    const reality = v.reality || {};
    const dest = $('#reality-dest').value;
    return {
        ...current,
        vless: {
            ...v,
            enabled: $('#vless-enabled').checked,
            port: Number($('#vless-port').value),
            listenIPv4: $('#vless-ipv4').checked,
            ipv4Port: Number($('#vless-ipv4-port').value),
            udp: $('#vless-udp').checked,
            uuid: $('#vless-uuid').value.trim(),
            reality: {
                ...reality,
                dest,
                serverName: dest.split(':')[0],
                shortId: $('#reality-shortid').value.trim(),
                fingerprint: $('#reality-fp').value,
            },
        },
        ss: {
            ...(current.ss || {}),
            enabled: $('#ss-enabled').checked,
            port: Number($('#ss-port').value),
            method: $('#ss-method').value,
            password: $('#ss-password').value,
            listenIPv4: $('#ss-ipv4').checked,
            ipv4Port: Number($('#ss-ipv4-port').value),
            udp: $('#ss-udp').checked,
        },
        route: {
            ...(current.route || {}),
            enabled: $('#route-enabled').checked,
            gateway: $('#route-gateway').value.trim(),
            mark: Number($('#route-mark').value),
            table: Number($('#route-table').value),
            priority: Number($('#route-priority').value),
        },
        guard: {
            ...(current.guard || {}),
            enabled: $('#guard-enabled').checked,
            tcpPorts: parsePorts($('#guard-tcp').value),
            udpPorts: parsePorts($('#guard-udp').value),
        },
        frp: {
            ...(current.frp || {}),
            enabled: $('#frp-enabled').checked,
            serverAddr: $('#frp-addr').value.trim(),
            serverPort: Number($('#frp-server-port').value),
            remotePort: Number($('#frp-remote-port').value),
            protocol: $('#frp-protocol').value,
            token: $('#frp-token').value.trim(),
            user: $('#frp-user').value.trim(),
            tls: $('#frp-tls').checked,
            encryption: $('#frp-encryption').checked,
            compression: $('#frp-compression').checked,
        },
        client: {
            ...(current.client || {}),
            nodeName: $('#client-name').value.trim() || 'HomeLAN',
            includeIpLiteral: $('#client-literal').checked,
        },
        ddns: { ...(current.ddns || {}), domain: $('#ddns-domain').value.trim() },
    };
}

function renderSteps(steps) {
    const box = $('#apply-log');
    if (!box) return;
    box.innerHTML = (steps || []).map((step) => `
        <div class="step ${step.ok ? 'ok' : 'bad'}">
            <span class="mark">${step.ok ? '✓' : '✗'}</span>
            <span class="name">${escapeHtml(step.name)}</span>
            <span class="detail">${escapeHtml(step.detail || '')}</span>
        </div>`).join('') || '<p class="note">还没有执行过应用。</p>';
}

async function applySettings(label) {
    if (state.busy) return;
    state.busy = true;
    const buttons = $$('[data-save]');
    buttons.forEach((btn) => { btn.disabled = true; });
    try {
        const settings = collectForm();
        const result = await api('api/apply', { method: 'POST', body: { settings } });
        renderSteps(result.steps);
        if (result.ok === false) {
            const errors = (result.errors || []).join('；');
            const failed = (result.steps || []).filter((s) => !s.ok).map((s) => `${s.name}：${s.detail}`).join('；');
            toast(`应用失败：${errors || failed || '未知错误'}`, true);
        } else {
            toast(`${label || '配置'}已应用`);
        }
        // apply 不返回 settings：重新拉一遍，否则页面上的开关会停留在应用前的旧状态
        // （用户看到的就是「我明明打开了策略路由，界面又变回未启用」）
        await loadSettings();
        await refreshStatus();
        await refreshClient();
    } finally {
        state.busy = false;
        buttons.forEach((btn) => { btn.disabled = false; });
    }
}

async function saveClientPreferences() {
    const merged = collectForm();
    const result = await api('api/settings', { method: 'POST', body: { settings: merged } });
    if (result.ok) {
        state.settings = result.settings;
        fillForm(result.settings);
        toast('客户端偏好已保存');
        await refreshStatus();
        await refreshClient();
    } else {
        toast(`保存失败：${(result.errors || []).join('；')}`, true);
    }
}

/* ---------------- 客户端配置 ---------------- */

async function refreshClient() {
    const host = $('#client-host') ? $('#client-host').value.trim() : '';
    const query = host ? `?host=${encodeURIComponent(host)}` : '';
    const result = await api(`api/client-configs${query}`);
    if (!result.ok) {
        toast('获取客户端配置失败', true);
        return;
    }
    const data = result.data || {};
    state.client = data;
    const vless = (data.protocols && data.protocols.vless) || {};
    const ss = (data.protocols && data.protocols.ss) || {};

    $('#vless-link').value = vless.link || '';
    $('#vless-literal').value = vless.literalLink || '';
    $('#clash-yaml').value = vless.clashSnippet || '';
    $('#flclash-js').value = vless.flclashOverride || '';

    $('#ss-link').value = ss.link || '';
    $('#ss-literal').value = ss.literalLink || '';
    $('#ss-legacy').value = ss.legacyLink || '';
    $('#ss-yaml').value = ss.clashSnippet || '';

    // DDNS 指向旧地址时必须说清楚，否则用户会一直用域名去连一个不存在的地址
    const warn = $('#client-warning');
    if (warn) {
        if (data.ddnsStale && data.vlessWarning) {
            warn.hidden = false;
            warn.textContent = data.vlessWarning;
            warn.style.color = 'var(--warn)';
        } else {
            warn.hidden = true;
        }
    }

    // 两个协议都可以用；只启用了一个时自动切到那个
    const hasVless = vless.enabled !== false && Boolean(vless.link);
    const hasSs = ss.enabled !== false && Boolean(ss.link);
    if (!hasVless && hasSs) state.proto = 'ss';
    renderProto();

    if (!$('#client-host').dataset.touched && data.host) {
        $('#client-host').value = data.host;
    }
}

/** 按当前选中的协议刷新二维码与说明。 */
function renderProto() {
    const data = state.client || {};
    const protocols = data.protocols || {};
    const vless = protocols.vless || {};
    const ss = protocols.ss || {};
    $('#qr-box').innerHTML = (state.proto === 'ss' ? ss.qrSvg : vless.qrSvg) || '';
    $$('#qr-switch .seg-item').forEach((btn) => btn.classList.toggle('is-active', btn.dataset.proto === state.proto));
    $('#proto-vless').hidden = state.proto !== 'vless';
    $('#proto-ss').hidden = state.proto !== 'ss';
    $('#qr-hint').textContent = state.proto === 'ss'
        ? '用支持 Shadowsocks 的客户端扫码（Clash 原版、老版 v2rayN、部分路由器固件）。'
        : '用 FlClash / v2rayN / sing-box 等支持 REALITY 的客户端扫码。';
}

/* ---------------- 自检 ---------------- */

async function runDiagnose() {
    const box = $('#diagnose-result');
    const button = $('#btn-diagnose');
    if (!box) return;
    button.disabled = true;
    box.innerHTML = '<p class="note">正在检查…</p>';
    try {
        const result = await api('api/action', {
            method: 'POST',
            body: { action: 'diagnose', params: { settings: collectForm() } },
        });
        const items = result.items || [];
        if (!items.length) {
            box.innerHTML = `<p class="note">诊断无法执行：${escapeHtml(result.error || '未知原因')}</p>`;
            return;
        }
        box.innerHTML = items.map((item) => `
            <div class="step ${item.ok ? 'ok' : 'bad'}">
                <span class="mark">${item.ok ? '✓' : '✗'}</span>
                <span class="name">${escapeHtml(item.name)}</span>
                <span class="detail">${escapeHtml(item.detail || '')}${item.hint ? `<br><span class="hint-text">→ ${escapeHtml(item.hint)}</span>` : ''}</span>
            </div>`).join('')
            + `<p class="note">${result.ok ? '全部检查通过。' : '上面标 ✗ 的就是需要处理的地方。'}</p>`;
        toast(result.ok ? '诊断通过' : '诊断发现问题', !result.ok);
    } finally {
        button.disabled = false;
    }
}

async function runSelfTest() {
    if (state.busy) return;
    state.busy = true;
    const box = $('#selftest');
    const button = $('#btn-selftest');
    button.disabled = true;
    box.innerHTML = '<p class="note">正在运行自检…（最多约 30 秒）</p>';
    try {
        const result = await api('api/action', {
            method: 'POST',
            body: { action: 'selftest', params: { settings: collectForm() } },
        });
        const checks = result.checks || [];
        if (!checks.length) {
            box.innerHTML = `<p class="note">自检无法执行：${escapeHtml(result.error || '未知原因')}</p>`;
            return;
        }
        const failed = checks.filter((c) => !c.ok);
        const groups = result.groups || [];
        const renderGroup = (group) => `
            <div class="check-group">
                <div class="check-group-head">
                    <strong>${escapeHtml(group.label)}</strong>
                    <span class="state ${group.ok ? 'ok' : 'err'}">${group.ok ? '通过' : '失败'}</span>
                </div>
                ${(group.checks || []).map((check) => `
            <div class="step ${check.ok ? 'ok' : 'bad'}">
                <span class="mark">${check.ok ? '✓' : '✗'}</span>
                <span class="name">${escapeHtml(check.name)}</span>
                <span class="detail">${escapeHtml(check.detail || '')}</span>
            </div>`).join('')}
            </div>`;
        box.innerHTML = (groups.length
            ? groups.map(renderGroup).join('')
                + `<div class="check-group">${checks.filter((c) => !groups.some((g) => (g.checks || []).includes(c))).map((check) => `
            <div class="step ${check.ok ? 'ok' : 'bad'}">
                <span class="mark">${check.ok ? '✓' : '✗'}</span>
                <span class="name">${escapeHtml(check.name)}</span>
                <span class="detail">${escapeHtml(check.detail || '')}</span>
            </div>`).join('')}</div>`
            : checks.map((check) => `
            <div class="step ${check.ok ? 'ok' : 'bad'}">
                <span class="mark">${check.ok ? '✓' : '✗'}</span>
                <span class="name">${escapeHtml(check.name)}</span>
                <span class="detail">${escapeHtml(check.detail || '')}</span>
            </div>`).join(''))
            + `<p class="note">共 ${checks.length} 项，失败 ${failed.length} 项${result.elapsedMs ? `，耗时 ${(result.elapsedMs / 1000).toFixed(1)} 秒` : ''}</p>`;
        toast(result.ok ? '自检全部通过' : `自检发现 ${failed.length} 项问题`, !result.ok);
    } finally {
        state.busy = false;
        button.disabled = false;
    }
}

/* ---------------- 日志 ---------------- */

async function readAccessLog() {
    const box = $('#accesslog-box');
    if (!box) return;
    const result = await api('api/accesslog');
    box.textContent = result.log || '（暂无）';
}

async function readLogs() {
    const unit = $('#log-unit').value;
    const lines = Number($('#log-lines').value) || 150;
    const box = $('#log-box');
    if (unit === '__app__') {
        const result = await api(`api/applog?lines=${lines}`);
        box.textContent = result.log || '（无输出）';
        box.dataset.loaded = '1';
        return;
    }
    const result = await api('api/logs', { method: 'POST', body: { unit, lines } });
    box.textContent = result.log || '（无输出）';
    box.dataset.loaded = '1';
}

/* ---------------- 动作 ---------------- */

async function runAction(action, params, okMessage) {
    const result = await api('api/action', { method: 'POST', body: { action, params: params || {} } });
    const failed = (result.steps || []).filter((s) => !s.ok);
    if (result.ok === false) {
        const detail = failed.map((s) => `${s.name}：${s.detail}`).join('；');
        toast(`${okMessage}失败：${result.error || detail || '未知原因'}`, true);
    } else if (failed.length) {
        toast(`${okMessage}部分失败：${failed.map((s) => s.name).join('、')}`, true);
    } else {
        toast(`${okMessage}成功`);
    }
    renderSteps(result.steps);
    await refreshStatus();
    return result;
}

async function cleanupLegacy() {
    if (!window.confirm('确认停用旧的手工部署服务（home-lan-*）？其它应用不受影响。')) return;
    const result = await runAction('legacy.cleanup', {}, '清理旧部署');
    const detail = (result.steps || []).map((s) => s.detail).filter(Boolean).join('；');
    if (detail) toast(detail);
}

/* ---------------- 权限 ---------------- */

function lockForNonAdmin() {
    $$('.form input, .form select, .switch-row input, .actions .btn, #btn-cores, #btn-regen-identity')
        .forEach((node) => {
            if (node.id === 'btn-refresh' || node.id === 'btn-read-logs' || node.id === 'btn-selftest'
                || node.id === 'btn-refresh-client' || node.hasAttribute('data-copy')) return;
            node.disabled = true;
        });
}

/* ---------------- 事件 ---------------- */

function bindEvents() {
    $('#nav').addEventListener('click', (event) => {
        const item = event.target.closest('.nav-item');
        if (item) showView(item.dataset.view);
    });
    $('#btn-menu').addEventListener('click', openDrawer);
    $('#scrim').addEventListener('click', closeDrawer);

    $('#btn-refresh').addEventListener('click', async () => {
        await refreshStatus();
        await refreshClient();
        toast('已刷新');
    });
    $('#btn-refresh-route').addEventListener('click', refreshStatus);
    $('#btn-refresh-client').addEventListener('click', refreshClient);
    $('#btn-selftest').addEventListener('click', runSelfTest);
    const diagBtn = $('#btn-diagnose');
    if (diagBtn) diagBtn.addEventListener('click', runDiagnose);

    $$('[data-save]').forEach((btn) => {
        btn.addEventListener('click', () => applySettings({
            service: '代理服务',
            route: '策略路由',
            guard: 'IPv6 白名单',
            frp: 'FRP 中转',
        }[btn.dataset.save]));
    });

    $('#btn-save-client').addEventListener('click', saveClientPreferences);
    $('#client-name').addEventListener('change', saveClientPreferences);
    $('#client-literal').addEventListener('change', saveClientPreferences);
    $('#ddns-domain').addEventListener('change', saveClientPreferences);
    $('#client-host').addEventListener('input', () => { $('#client-host').dataset.touched = '1'; });

    $('#qr-switch').addEventListener('click', (event) => {
        const btn = event.target.closest('.seg-item');
        if (!btn) return;
        state.proto = btn.dataset.proto;
        renderProto();
    });

    $('#ss-ipv4').addEventListener('change', (event) => {
        $('#row-ss-ipv4-port').style.display = event.target.checked ? '' : 'none';
    });

    $('#btn-regen-ss').addEventListener('click', () => {
        const alphabet = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
        const buf = new Uint8Array(24);
        (window.crypto || window.msCrypto).getRandomValues(buf);
        let out = '';
        for (let i = 0; i < buf.length; i += 1) out += alphabet[buf[i] % alphabet.length];
        $('#ss-password').value = out;
        toast('已生成新密码，记得点「保存并应用」');
    });

    $('#vless-ipv4').addEventListener('change', (event) => {
        $('#row-ipv4-port').style.display = event.target.checked ? '' : 'none';
    });

    $('#btn-regen-identity').addEventListener('click', async () => {
        if (!window.confirm('重新生成后，手机上现有的节点会立即失效（需要「保存并应用」才生效）。继续？')) return;
        const result = await api('api/action', { method: 'POST', body: { action: 'identity.regenerate' } });
        if (result.ok && result.settings) {
            fillForm(result.settings);
            toast('已生成新身份，点「保存并应用」后生效', false);
        } else {
            toast(`生成失败：${result.error || '未知原因'}`, true);
        }
    });

    $('#btn-cores').addEventListener('click', async () => {
        const result = await api('api/action', { method: 'POST', body: { action: 'cores.ensure' } });
        renderSteps(result.steps);
        toast(result.ok ? '内核已就绪' : '内核修复失败', !result.ok);
        await refreshStatus();
    });

    $('#btn-restart-proxy').addEventListener('click', () => runAction('service.restart', { unit: 'lanproxy-xray.service' }, '重启代理'));
    $('#btn-stop-proxy').addEventListener('click', () => runAction('service.stop', { unit: 'lanproxy-xray.service' }, '停止代理'));
    $('#btn-restart-frp').addEventListener('click', () => runAction('service.restart', { unit: 'lanproxy-frpc.service' }, '重启中转'));
    $('#btn-cleanup').addEventListener('click', cleanupLegacy);
    $('#btn-read-logs').addEventListener('click', readLogs);
    const accessBtn = $('#btn-accesslog');
    if (accessBtn) accessBtn.addEventListener('click', readAccessLog);

    document.addEventListener('click', (event) => {
        const copyBtn = event.target.closest('[data-copy]');
        if (copyBtn) {
            const target = $(copyBtn.dataset.copy);
            copyText(target ? target.value : '', '内容');
            return;
        }
        const fix = event.target.closest('[data-action="reconcile"]');
        if (fix && !fix.disabled) {
            fix.disabled = true;
            const label = fix.textContent;
            fix.textContent = '修复中…';
            api('api/action', { method: 'POST', body: { action: 'runtime.reconcile', params: { applyIfDirty: true } } })
                .then(async (result) => {
                    const failed = (result.steps || []).filter((s) => !s.ok);
                    if (result.ok) {
                        localStorage.removeItem('lanproxy.ignoredBanner');
                        toast(result.appliedNow ? '已修复并应用配置' : '已修复，服务状态已恢复');
                    } else if (result.dirty) {
                        toast('运行态已收敛，但配置仍未应用；可到对应页面点「保存并应用」', true);
                    } else if (failed.length) {
                        toast(`仍有问题：${failed.map((s) => s.name).join('、')}`, true);
                    } else {
                        toast(`修复未完成：${result.error || '后端无响应'}`, true);
                    }
                    renderSteps(result.steps);
                    if (result.ok) await loadSettings();
                    await refreshStatus();
                })
                .catch((error) => toast(`修复请求失败：${error && error.message ? error.message : error}`, true))
                .finally(() => {
                    fix.disabled = false;
                    fix.textContent = label;
                });
        }

        // 关掉提示条：记住这次的问题签名，等下次内容变化再出现
        const closeBtn = event.target.closest('#banner-close');
        if (closeBtn) {
            if (state.bannerSignature) localStorage.setItem('lanproxy.ignoredBanner', state.bannerSignature);
            $('#banner').hidden = true;
            toast('已忽略，问题有变化时会再次提醒');
            return;
        }
    });
}

/* ---------------- 启动 ---------------- */

async function loadSettings() {
    const result = await api('api/settings');
    if (result && result.settings) fillForm(result.settings);
}

async function boot() {
    $('#ver').textContent = APP_VERSION;
    $('#who').textContent = USERNAME ? `用户 ${USERNAME}` : '';
    bindEvents();
    if (!IS_ADMIN) lockForNonAdmin();
    await loadSettings();
    await refreshStatus();
    await refreshClient();
    showView('overview');
}

boot();
