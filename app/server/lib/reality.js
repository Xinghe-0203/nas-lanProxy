'use strict';

/**
 * REALITY 身份：UUID、X25519 密钥对、shortId，以及客户端链接的生成。
 *
 * 不依赖 xray 命令行：Node 自带的 crypto 就能生成 x25519 密钥对，
 * 输出的 base64url（32 字节）与 `xray x25519` 完全一致（已实测对照）。
 * 这样「全新机器首次打开页面」不需要先跑内核才能生成身份。
 */

const crypto = require('node:crypto');

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

function b64url(buffer) {
    return Buffer.from(buffer).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromB64url(text) {
    return Buffer.from(String(text).replace(/-/g, '+').replace(/_/g, '/'), 'base64');
}

function uuid() {
    return crypto.randomUUID();
}

/**
 * 生成 X25519 密钥对（base64url，32 字节原始密钥）。
 * @returns {{privateKey:string, publicKey:string}}
 */
function keyPair() {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('x25519');
    const pubDer = publicKey.export({ type: 'spki', format: 'der' });
    const privDer = privateKey.export({ type: 'pkcs8', format: 'der' });
    return {
        privateKey: b64url(privDer.subarray(privDer.length - 32)),
        publicKey: b64url(pubDer.subarray(pubDer.length - 32)),
    };
}

/** 由私钥推导公钥（用于「只填了私钥」或校验二者和不一致的情况）。 */
function publicFromPrivate(privateKey) {
    const raw = fromB64url(privateKey);
    if (raw.length !== 32) throw new Error('X25519 私钥长度不正确');
    const der = Buffer.concat([Buffer.from('302e020100300506032b656e04220420', 'hex'), raw]);
    const key = crypto.createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
    const spki = crypto.createPublicKey(key).export({ type: 'der', format: 'spki' });
    return b64url(spki.subarray(spki.length - 32));
}

/** shortId：2~16 位十六进制（REALITY 允许空，但空值在部分客户端上不友好）。 */
function shortId(length = 16) {
    const bytes = crypto.randomBytes(Math.ceil(length / 2));
    return bytes.toString('hex').slice(0, Math.max(2, Math.min(16, length)));
}

/** IPv6 字面量需要用方括号包起来，否则 vless:// 链接无法解析。 */
function formatHost(host) {
    const value = String(host || '').trim().replace(/^\[|\]$/g, '');
    if (!value) return '';
    if (value.includes(':') && !/^\d+\.\d+\.\d+\.\d+$/.test(value)) return `[${value}]`;
    return value;
}

/** 是否 IPv6 字面量。 */
function isIpv6Literal(host) {
    const value = String(host || '').replace(/^\[|\]$/g, '');
    return value.includes(':') && /^[0-9a-f:]+$/i.test(value);
}

function isIpLiteral(host) {
    const value = String(host || '').replace(/^\[|\]$/g, '');
    return isIpv6Literal(value) || /^\d+\.\d+\.\d+\.\d+$/.test(value);
}

/**
 * vless:// 分享链接。
 * @param {object} settings
 * @param {string} host 连接地址（域名 / IPv4 / IPv6 字面量）
 */
function vlessLink(settings, host) {
    const v = settings.vless;
    const params = new URLSearchParams();
    params.set('encryption', 'none');
    params.set('flow', v.flow || 'xtls-rprx-vision');
    params.set('security', 'reality');
    params.set('sni', v.reality.serverName || v.reality.dest.split(':')[0]);
    params.set('fp', v.reality.fingerprint || 'chrome');
    params.set('pbk', v.reality.publicKey);
    params.set('sid', v.reality.shortId);
    if (v.reality.spiderX && v.reality.spiderX !== '/') params.set('spx', v.reality.spiderX);
    params.set('type', 'tcp');
    const tag = encodeURIComponent(settings.client.nodeName || 'HomeLAN');
    return `vless://${v.uuid}@${formatHost(host)}:${v.port}?${params.toString()}#${tag}`;
}

/** Shadowsocks 分享链接（SIP002，含 method:password 的 base64url）。 */
function ssLink(settings, host) {
    const ss = settings.ss;
    const userinfo = b64url(`${ss.method}:${ss.password}`);
    return `ss://${userinfo}@${formatHost(host)}:${ss.port}#${encodeURIComponent(`${settings.client.nodeName}-SS`)}`;
}

/** Shadowsocks 的传统 base64 形式（部分老客户端只认这种）。 */
function ssLinkLegacy(settings, host) {
    const ss = settings.ss;
    const payload = b64url(`${ss.method}:${ss.password}@${formatHost(host)}:${ss.port}`);
    return `ss://${payload}#${encodeURIComponent(`${settings.client.nodeName}-SS`)}`;
}

/** Clash / Mihomo 的 Shadowsocks 节点片段。 */
function ssClashSnippet(settings, host) {
    const ss = settings.ss;
    return [
        '# 「局域网代理」自动生成 —— Mihomo / Clash 兼容节点（Shadowsocks）',
        'proxies:',
        `  - name: "${settings.client.nodeName}-SS"`,
        '    type: ss',
        `    server: ${isIpLiteral(host) ? JSON.stringify(host) : host}`,
        `    port: ${ss.port}`,
        `    cipher: ${ss.method}`,
        `    password: "${ss.password}"`,
        `    udp: ${ss.udp ? 'true' : 'false'}`,
        '',
        '# 记得在配置顶部加 ipv6: true',
        '',
    ].join('\n');
}

/** Clash / Mihomo 节点片段（REALITY 需要 Mihomo 内核，Clash 原版不支持）。 */
function clashSnippet(settings, host) {
    const v = settings.vless;
    return [
        '# 「局域网代理」自动生成 —— Mihomo 节点片段（需要支持 REALITY 的内核）',
        'proxies:',
        `  - name: "${settings.client.nodeName}"`,
        '    type: vless',
        `    server: ${isIpLiteral(host) ? JSON.stringify(host) : host}`,
        `    port: ${v.port}`,
        `    uuid: ${v.uuid}`,
        '    network: tcp',
        '    udp: true',
        '    tls: true',
        '    flow: xtls-rprx-vision',
        '    servername: ' + (v.reality.serverName || v.reality.dest.split(':')[0]),
        '    reality-opts:',
        `      public-key: ${v.reality.publicKey}`,
        `      short-id: ${v.reality.shortId}`,
        `    client-fingerprint: ${v.reality.fingerprint || 'chrome'}`,
        '',
        '# 记得在配置顶部加 ipv6: true，并让内网网段走这个节点',
        'rules:',
        `  - IP-CIDR,192.168.0.0/16,${settings.client.nodeName},no-resolve`,
        '',
    ].join('\n');
}

/**
 * FlClash 覆写脚本（JS）：加节点 + 把家庭网段指到该节点。
 * FlClash 的覆写接口是 `function main(config) { ... return config }`。
 */
function flclashOverride(settings, host) {
    const v = settings.vless;
    const sni = v.reality.serverName || v.reality.dest.split(':')[0];
    return `// 「局域网代理」自动生成 —— FlClash 覆写脚本
// 用法：FlClash → 覆写 → 新建 JS 脚本 → 粘贴 → 在订阅里启用 → 重启
function main(config) {
  config.ipv6 = true;

  var name = ${JSON.stringify(settings.client.nodeName)};
  var node = {
    name: name,
    type: "vless",
    server: ${JSON.stringify(host)},
    port: ${v.port},
    uuid: ${JSON.stringify(v.uuid)},
    network: "tcp",
    udp: true,
    tls: true,
    flow: "xtls-rprx-vision",
    servername: ${JSON.stringify(sni)},
    "reality-opts": {
      "public-key": ${JSON.stringify(v.reality.publicKey)},
      "short-id": ${JSON.stringify(v.reality.shortId)}
    },
    "client-fingerprint": ${JSON.stringify(v.reality.fingerprint || 'chrome')}
  };

  config.proxies = config.proxies || [];
  config.proxies = config.proxies.filter(function (p) { return p.name !== name; });
  config.proxies.push(node);

  config.rules = config.rules || [];
  config.rules = config.rules.filter(function (r) {
    return r.indexOf("IP-CIDR,192.168.0.0/16,") !== 0 && r.indexOf("IP-CIDR,192.168.1.0/24,") !== 0;
  });
  config.rules.unshift("IP-CIDR,192.168.1.0/24," + name + ",no-resolve");
  config.rules.unshift("IP-CIDR,192.168.0.0/16," + name + ",no-resolve");

  return config;
}
`;
}

module.exports = {
    uuid,
    ssLink,
    ssLinkLegacy,
    ssClashSnippet,
    keyPair,
    publicFromPrivate,
    shortId,
    vlessLink,
    clashSnippet,
    flclashOverride,
    formatHost,
    isIpLiteral,
    isIpv6Literal,
    _internal: { b64url, fromB64url, ALPHABET },
};
