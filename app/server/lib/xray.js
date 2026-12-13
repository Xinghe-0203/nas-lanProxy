'use strict';

/**
 * Xray 配置生成：同一进程同时开 VLESS + REALITY 与 Shadowsocks 两个入站，
 * 以及自检用客户端（两种协议各一套）。
 *
 * 为什么要在同一个 xray 进程里开两个入站：
 *   - 只占一个 systemd 单元、一份日志、一次重启；
 *   - REALITY 给现代客户端（FlClash / Mihomo / sing-box），
 *     Shadowsocks 给不支持 REALITY 的老客户端兜底；
 *   - 两个入站端口必须不同，配置阶段已校验。
 *
 * 服务端要点：
 *   - 监听 `::`（双栈；fnOS 的 bindv6only=0，IPv4 客户端也能连同一个端口）；
 *   - REALITY 的 dest 必须是真实支持 TLS1.3 的站点，握手时由 xray 转发；
 *   - 出站 freedom 打 fwmark，交给策略路由决定走哪个网关（默认关闭）。
 *
 * 自检客户端要点：
 *   - socks 入站 + vless reality 出站，跑完即退；
 *   - 走真实 TLS 1.3 握手，所以能真实反映「手机能不能连上」。
 */

const fs = require('node:fs');
const path = require('node:path');

function splitDest(dest) {
    const text = String(dest || '').trim();
    const index = text.lastIndexOf(':');
    if (index <= 0) return { host: text, port: 443 };
    return { host: text.slice(0, index), port: Number(text.slice(index + 1)) || 443 };
}

/** 服务端配置对象。 */
function serverConfig(settings) {
    const v = settings.vless;
    const dest = splitDest(v.reality.dest);
    const serverName = v.reality.serverName || dest.host;

    const inbounds = [];
    const clients = [{ id: v.uuid, flow: v.flow === '' ? '' : 'xtls-rprx-vision' }];
    const stream = {
        network: 'tcp',
        security: 'reality',
        realitySettings: {
            show: false,
            dest: `${dest.host}:${dest.port}`,
            xver: 0,
            serverNames: [serverName],
            privateKey: v.reality.privateKey,
            shortIds: [v.reality.shortId],
        },
    };

    inbounds.push({
        tag: 'vless-v6',
        listen: '::',
        port: v.port,
        protocol: 'vless',
        settings: { clients, decryption: 'none' },
        streamSettings: stream,
        sniffing: { enabled: true, destOverride: ['http', 'tls', 'quic'] },
    });

    // Shadowsocks 兼容入站：与 VLESS 共用同一个 xray 进程
    const ss = settings.ss;
    if (ss && ss.enabled) {
        const ssSettings = {
            method: ss.method,
            password: ss.password,
            network: ss.udp ? 'tcp,udp' : 'tcp',
        };
        inbounds.push({
            tag: 'ss-v6',
            listen: '::',
            port: ss.port,
            protocol: 'shadowsocks',
            settings: ssSettings,
            sniffing: { enabled: false },
        });
        if (ss.listenIPv4) {
            inbounds.push({
                tag: 'ss-v4',
                listen: '0.0.0.0',
                port: ss.ipv4Port,
                protocol: 'shadowsocks',
                settings: ssSettings,
                sniffing: { enabled: false },
            });
        }
    }

    if (v.listenIPv4) {
        inbounds.push({
            tag: 'vless-v4',
            listen: '0.0.0.0',
            port: v.ipv4Port,
            protocol: 'vless',
            settings: { clients, decryption: 'none' },
            streamSettings: stream,
            sniffing: { enabled: true, destOverride: ['http', 'tls', 'quic'] },
        });
    }

    return {
        log: {
            loglevel: 'warning',
            // 访问日志开着：手机每一次连进来都会有一行，排查「连不上」时能立刻判断
            // 是「请求根本没到 NAS」还是「到了但认证/出站有问题」。
            access: settings.__xrayAccessLog || 'none',
            ...(settings.__xrayLogPath ? { error: settings.__xrayLogPath } : {}),
        },
        inbounds,
        outbounds: [
            {
                tag: 'direct',
                protocol: 'freedom',
                // Xray 26 起 freedom 默认带「拒绝私网/回环目标」的 finalrule，
                // 不显式放行的话，经代理访问 192.168.x / 127.0.0.1 会被黑洞掉。
                // 本应用的用途正是「经代理访问家里局域网」，所以必须 allow。
                settings: { finalRules: [{ action: 'allow' }] },
                streamSettings: { sockopt: { mark: settings.route.enabled ? settings.route.mark : 0 } },
            },
            { tag: 'block', protocol: 'blackhole' },
        ],
        // 不引入 geoip/geosite 规则：那会让内核依赖 geoip.dat，
        // 而「随包分发」的只有可执行文件。代理流量只需要 freedom 出站。
        routing: { domainStrategy: 'AsIs', rules: [] },
        policy: {
            levels: { '0': { handshake: 4, connIdle: 300, uplinkOnly: 2, downlinkOnly: 5 } },
            system: { statsOutboundDownlink: true, statsOutboundUplink: true },
        },
    };
}

/** 写服务端配置。 */
function writeServerConfig(settings, paths) {
    const config = serverConfig({
        ...settings,
        __xrayLogPath: paths.xrayLog,
        __xrayAccessLog: paths.xrayAccess,
    });
    fs.mkdirSync(path.dirname(paths.xrayConfig), { recursive: true });
    fs.writeFileSync(paths.xrayConfig, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
    return config;
}

/**
 * 自检客户端配置：socks5 入站 -> vless reality 出站。
 * @param {object} settings
 * @param {string} target 服务器地址（IPv6 字面量 / 域名 / 127.0.0.1）
 * @param {number} port 服务器端口
 * @param {number} socksPort 本地 socks 端口
 */
function clientConfig(settings, target, port, socksPort) {
    const v = settings.vless;
    const sni = v.reality.serverName || splitDest(v.reality.dest).host;
    return {
        log: { loglevel: 'error' },
        inbounds: [
            {
                tag: 'socks-in',
                listen: '127.0.0.1',
                port: socksPort,
                protocol: 'socks',
                settings: { udp: false, auth: 'noauth' },
            },
        ],
        outbounds: [
            {
                tag: 'proxy',
                protocol: 'vless',
                settings: {
                    vnext: [{
                        address: target,
                        port,
                        users: [{ id: v.uuid, encryption: 'none', flow: v.flow === '' ? '' : 'xtls-rprx-vision' }],
                    }],
                },
                streamSettings: {
                    network: 'tcp',
                    security: 'reality',
                    realitySettings: {
                        serverName: sni,
                        fingerprint: v.reality.fingerprint || 'chrome',
                        publicKey: v.reality.publicKey,
                        shortId: v.reality.shortId,
                        spiderX: v.reality.spiderX || '/',
                    },
                },
            },
        ],
    };
}

/** Shadowsocks 自检客户端：socks 入站 -> shadowsocks 出站。 */
function ssClientConfig(settings, target, port, socksPort) {
    const ss = settings.ss;
    return {
        log: { loglevel: 'error' },
        inbounds: [
            {
                tag: 'socks-in',
                listen: '127.0.0.1',
                port: socksPort,
                protocol: 'socks',
                settings: { udp: false, auth: 'noauth' },
            },
        ],
        outbounds: [
            {
                tag: 'proxy',
                protocol: 'shadowsocks',
                settings: {
                    servers: [{
                        address: target,
                        port,
                        method: ss.method,
                        password: ss.password,
                    }],
                },
            },
        ],
    };
}

module.exports = { serverConfig, writeServerConfig, clientConfig, ssClientConfig, splitDest };
