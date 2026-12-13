'use strict';

/**
 * FRP 中转客户端配置生成。
 *
 * 用途：当 IPv6 直连不可用（运营商拦入站 / 家里没有公网 IPv6）时，
 * 用一台自己控制的服务器把连接送回家里。
 *
 * 2.2 起支持选择转发哪个协议：settings.frp.protocol 为 vless 或 ss，
 * 本地目标端口取对应协议的监听端口。
 */

const fs = require('node:fs');
const path = require('node:path');

function tomlString(value) {
    return JSON.stringify(String(value ?? ''));
}

function frpcConfig(settings) {
    // 转发哪个协议：vless（默认）或 ss
    const protocol = settings.frp.protocol === 'ss' ? 'ss' : 'vless';
    const localPort = protocol === 'ss' ? settings.ss.port : settings.vless.port;
    const proxyName = protocol === 'ss' ? 'lan-proxy-ss' : 'lan-proxy';
    const lines = [
        '# 由「局域网代理」应用生成，请勿手工编辑',
        `serverAddr = ${tomlString(settings.frp.serverAddr)}`,
        `serverPort = ${Number(settings.frp.serverPort) || 7000}`,
        `auth.token = ${tomlString(settings.frp.token)}`,
    ];
    if (settings.frp.user) lines.push(`user = ${tomlString(settings.frp.user)}`);
    if (settings.frp.tls) lines.push('transport.tls.enable = true');
    lines.push('', '[[proxies]]');
    lines.push(`name = "${proxyName}"`);
    lines.push('type = "tcp"');
    lines.push('localIP = "127.0.0.1"');
    lines.push(`localPort = ${localPort}`);
    lines.push(`remotePort = ${Number(settings.frp.remotePort) || localPort}`);
    if (settings.frp.encryption) lines.push('transport.useEncryption = true');
    if (settings.frp.compression) lines.push('transport.useCompression = true');
    lines.push('');
    return `${lines.join('\n')}\n`;
}

function writeFrpcConfig(settings, paths) {
    fs.mkdirSync(path.dirname(paths.frpcConfig), { recursive: true });
    fs.writeFileSync(paths.frpcConfig, frpcConfig(settings), { mode: 0o600 });
    return paths.frpcConfig;
}

module.exports = { frpcConfig, writeFrpcConfig, tomlString };
