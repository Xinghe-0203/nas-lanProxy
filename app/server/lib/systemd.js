'use strict';

/**
 * systemd 单元模板。
 *
 * 单元由应用在「保存并应用」时生成，命名统一 lanproxy-*：
 *   lanproxy-xray.service    VLESS+REALITY 服务端（常驻）
 *   lanproxy-route.service   代理专用策略路由（oneshot + RemainAfterExit）
 *   lanproxy-guard.service   IPv6 入站白名单（oneshot + RemainAfterExit）
 *   lanproxy-frpc.service    FRP 中转客户端（常驻，可选）
 *
 * 所有 ExecStart 都用绝对路径：systemd 的 PATH 很干净，不能指望它找到 node。
 */

const { paths, UNITS } = require('./core');

function xrayUnit(settings) {
    const port = settings.vless.port;
    return `# 由「局域网代理」应用生成，请勿手工编辑（改配置请在应用页面里改）
[Unit]
Description=LAN Proxy - VLESS+REALITY (:${port})
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=${paths.xrayBin} run -c ${paths.xrayConfig}
Restart=always
RestartSec=5
LimitNOFILE=65535
NoNewPrivileges=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
`;
}

function frpcUnit(settings) {
    return `# 由「局域网代理」应用生成，请勿手工编辑（改配置请在应用页面里改）
[Unit]
Description=LAN Proxy - FRP 中转客户端 -> ${settings.frp.serverAddr}
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=${paths.frpcBin} -c ${paths.frpcConfig}
Restart=always
RestartSec=5
LimitNOFILE=65535
NoNewPrivileges=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
`;
}

function routeUnit(settings) {
    return `# 由「局域网代理」应用生成，请勿手工编辑
[Unit]
Description=LAN Proxy - 代理专用策略路由 (网关 ${settings.route.gateway})
After=network-online.target
Wants=network-online.target
Before=${UNITS.xray}

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=${paths.routeScript} apply
ExecStop=${paths.routeScript} remove
TimeoutStartSec=60

[Install]
WantedBy=multi-user.target
`;
}

function guardUnit() {
    return `# 由「局域网代理」应用生成，请勿手工编辑
[Unit]
Description=LAN Proxy - IPv6 入站白名单
After=network-online.target
Wants=network-online.target
Before=${UNITS.xray}

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=${paths.guardScript} apply
ExecStop=${paths.guardScript} remove
TimeoutStartSec=15

[Install]
WantedBy=multi-user.target
`;
}

function watchdogUnit(nodePath, scriptPath) {
    return `# 由「局域网代理」应用生成，请勿手工编辑
[Unit]
Description=LAN Proxy - 运行时自愈检查
After=network-online.target

[Service]
Type=oneshot
ExecStart=${nodePath} ${scriptPath}
Nice=10
IOSchedulingClass=idle
TimeoutStartSec=120
`;
}

function watchdogTimer() {
    return `# 由「局域网代理」应用生成，请勿手工编辑
[Unit]
Description=LAN Proxy - 每分钟自愈检查

[Timer]
OnBootSec=60s
OnUnitActiveSec=60s
AccuracySec=15s
Unit=lanproxy-watchdog.service

[Install]
WantedBy=timers.target
`;
}

module.exports = { xrayUnit, frpcUnit, routeUnit, guardUnit, watchdogUnit, watchdogTimer };
