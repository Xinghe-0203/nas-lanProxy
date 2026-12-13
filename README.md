# nas-lanProxy · 局域网代理

飞牛 **fnOS** 第三方应用。把「在外面访问家里局域网」这件事收进一个页面：一套配置、一个二维码，手机在外面就能像在家一样访问 NAS 和整个内网。

[![Release](https://img.shields.io/badge/release-v2.2.0-black)](https://github.com/Xinghe-0203/nas-lanProxy/releases/tag/v2.2.0)

> 下载：**[lan-proxy-2.2.0.fpk](https://github.com/Xinghe-0203/nas-lanProxy/releases/download/v2.2.0/lan-proxy-2.2.0.fpk)**（未签名，见下方说明）

**自包含**：xray 与 frpc 内核随安装包分发（amd64 / arm64），全新安装的飞牛只需要应用中心里的 `nodejs_v24` 依赖。不会读取、不会改动 NAS 上已有的任何代理软件。

![总览](docs/screenshots/overview.png)

---

## 功能

### 双协议代理服务端

| 协议 | 默认端口 | 说明 |
| --- | --- | --- |
| **VLESS + REALITY**（xtls-rprx-vision） | 8443 | 主力。无需域名、无需证书，握手伪装成访问真实 HTTPS 站点，加密与抗封锁最强 |
| **Shadowsocks** | 18388 | 兼容通道。给不支持 REALITY 的客户端（Clash 原版、老插件、部分路由器固件）兜底 |

两种协议在**同一个 xray 进程**里同时监听，互不影响，只占一个 systemd 单元。身份（UUID / X25519 密钥对 / shortId）在第一次打开页面时自动生成，**不需要先跑内核**。

![代理服务](docs/screenshots/service.png)

### 代理专用出口网关

只让代理流量走指定网关（比如旁路由），用 `ip rule fwmark` + 独立路由表实现。**NAS 自身的默认网关和上网完全不受影响。**

若目标路由表已被其它程序占用，应用会**拒绝接管**并报错，而不是悄悄覆盖别人的规则。

![网络与路由](docs/screenshots/network.png)

### IPv6 入站白名单

家庭宽带的 IPv6 是公网可达的，SSH / SMB / NFS / 面板全都暴露在外面。白名单用独立的 nftables 表 `ip6 lanproxy_guard` 做「默认拒绝 + 端口放行」：

- 只影响 IPv6 入站，不动 IPv4，不影响出网；
- 已建立连接、回环、ICMPv6（邻居发现/路径 MTU 必需）、链路本地与内网段始终放行；
- 代理端口自动加入白名单，避免「开了防护就连不上」。

### FRP 中转

IPv6 入站不可用时，用一台自己控制的服务器把连接送回家里。可选择转发 VLESS 或 Shadowsocks 端口。

![FRP 中转](docs/screenshots/relay.png)

### 客户端分享

`vless://` / `ss://` 链接、二维码、Mihomo 节点片段、FlClash 覆写脚本，扫码即用。页面可在两种协议间切换，自动生成对应格式。

![客户端](docs/screenshots/client.png)

### 自检 · 诊断 · 自愈

- **端到端自检**：用随包内核作为客户端回连服务端（真实 TLS 1.3 + REALITY 握手），再经代理访问局域网与公网，逐项报告结果。两种协议各跑一遍。
- **连不上？逐项排查**：只读诊断，逐条检查内核、端口监听、IPv6 与 DDNS、飞牛防火墙、策略路由、服务状态、最近客户端连接、NAS 自身出网，每条都给出「哪里不对」和「怎么改」。
- **自愈看门狗**：systemd 定时器每分钟收敛一次运行状态；手动「停止」会写标记，看门狗不会强行拉起。

![诊断](docs/screenshots/diagnose.png)

### 界面

侧边导航 + 卡片式布局，深浅两套主题跟随系统，窄屏自动折叠为抽屉。

| 深色主题 | 移动端 |
| --- | --- |
| ![深色](docs/screenshots/overview-dark.png) | ![移动端](docs/screenshots/mobile.png) |

![日志](docs/screenshots/logs.png)

---

## 安装

```
飞牛应用中心 → 我的应用 → 手动安装 → 选择 lan-proxy-2.2.0.fpk
```

依赖 `nodejs_v24`（应用中心会自动安装）。安装需要 NAS root 权限 —— 应用要写 systemd 单元、nftables 规则和策略路由。

### 签名说明

仓库不附带构建产物。自行构建时需要 fnOS 开发者证书：

```bash
fnpack cert import -key ./developer.key -crt ./developer.crt
fnpack cert status          # 应显示 Developer certificate is ready
./build.sh                  # 产出已签名 .fpk
```

`./build.sh --nosign` 可以产出未签名包，但**部分 fnOS 版本的应用中心会拒绝安装未签名包**，只适合本机调试。

---

## 快速上手

1. 装好后打开桌面上的「局域网代理」。
2. **总览**：内核会在应用启动时自动装好，看到 `xray 26.11.9 / frpc 0.72.1` 即正常。
3. **代理服务**：确认端口与身份，点「保存并应用」。
4. **客户端**：填 DDNS 域名（或留空用本机 IPv6 字面地址），扫码导入。
5. 回到**总览**点「开始自检」，验证整条链路。

> 手机端务必打开客户端的 IPv6 开关，并且**开启 TUN / VPN**。没有 TUN 时，任何协议都无法接管流量。

---

## 安全边界

应用只创建并只操作这些东西：

| 类型 | 名称 |
| --- | --- |
| systemd 单元 | `lanproxy-xray` / `lanproxy-route` / `lanproxy-guard` / `lanproxy-frpc` / `lanproxy-watchdog.{service,timer}` |
| 策略路由 | `fwmark <mark> lookup <table> priority <prio>` 一条规则 + 该表内 2~3 条路由 |
| nftables | 独立表 `ip6 lanproxy_guard` |
| 文件 | `${TRIM_PKGVAR}`（配置/日志）、`${TRIM_PKGHOME}`（内核） |

所有特权命令都经过 `lib/privileged.js`：`systemctl` 只允许上述单元，其它单元直接拒绝；`ip rule` 只允许本应用那一条四元组；nft 只碰自己那张表。

**不会**：改默认路由、改网卡地址、动 OVS / libvirt / 虚拟机、碰其它应用的单元与端口。

双进程模型：`agent.js` 以 root 运行并只暴露受限 API，`server.js` 以应用用户运行，所有写操作先校验网关注入的 `X-Trim-Isadmin`。

---

## 文件位置

| 内容 | 路径 |
| --- | --- |
| 应用配置 | `${TRIM_PKGVAR}/settings.json` |
| xray 配置 | `${TRIM_PKGVAR}/xray/config.json` |
| frpc 配置 | `${TRIM_PKGVAR}/frp/frpc.toml` |
| 运行日志 | `${TRIM_PKGVAR}/info.log`（xray 单独写 `xray.log` / `xray-access.log`） |
| 内核 | `${TRIM_PKGHOME}/xray`、`${TRIM_PKGHOME}/frpc` |

---

## 开发

```bash
./tools/dev.sh                    # 本地预览（模拟模式）http://127.0.0.1:18086/app/lan-proxy/
./tools/smoke-test.sh             # 52 项冒烟测试（模拟安装布局，不需要 root）
node tools/verify-browser.mjs --url http://127.0.0.1:18086/app/lan-proxy/ --title 局域网代理
node tools/capture-tabs.mjs       # 逐页截图到 docs/screenshots/
./build.sh                        # 打包 -> dist/lan-proxy-<version>.fpk
python3 tools/appcenter-install.py dist/*.fpk --app lan-proxy   # 命令行安装/升级
```

开发与测试默认在 `/tmp` 下的模拟安装目录里运行，用 `LAN_PROXY_SIMULATE=1` 或 `LAN_PROXY_DISABLE_SYSTEMD=1` 确保不接触真实的 systemd / nftables / 路由。

### 结构

```
app/
  server/
    agent.js            特权进程（root）
    server.js           Web 进程（应用用户）
    watchdog.js         自愈看门狗
    lib/
      core.js           路径、配置模型、校验、指纹、日志
      privileged.js     特权命令白名单 + 模拟模式
      xray.js           VLESS+REALITY / Shadowsocks 配置生成
      reality.js        X25519 密钥对、分享链接、二维码内容
      route.js          策略路由脚本
      guard.js          IPv6 白名单
      runtime.js        运行态收敛
      cores.js          随包内核安装与校验
      diagnostics.js    只读网络诊断
      qr.js             纯 JS 二维码编码器
  cores/                随包内核（amd64 / arm64）+ sha256 清单
  ui/                   前端（原生 JS，无框架）
cmd/                    fnOS 生命周期脚本
config/ wizard/
manifest
build.sh
```

---

## 依赖与许可

- [Xray-core](https://github.com/XTLS/Xray-core) 26.11.9 — MPL 2.0
- [frp](https://github.com/fatedier/frp) 0.72.1 — Apache 2.0

内核许可全文见 `app/cores/LICENSE-xray.txt` 与 `app/cores/LICENSE-frpc.txt`。
