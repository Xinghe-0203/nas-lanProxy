#!/bin/bash
# 局域网代理：清理安装残留（以 root 执行）
#
# 背景：2.0 卸载后 @appcenter（target）被删了，但 @apphome / @appmeta / @appconf /
# @appdata 还在，其中 @apphome 里还留着 39MB 的内核。这些残留会让应用中心在
# 某些版本上把「安装」误判成「升级」或直接拒绝。
#
# 这个脚本只删 lan-proxy 的目录，不动其它应用。执行前会把 @appdata 备份到 /tmp。
set -u

APP=lan-proxy
[ "$(id -u)" -eq 0 ] || { echo "请用 root 执行：sudo bash $0" >&2; exit 1; }

echo "== 清理 $APP 的卸载残留 =="

# 1) 先停掉可能还在跑的进程
if command -v pgrep >/dev/null 2>&1; then
    for pid in $(pgrep -f "/var/apps/${APP}/target/server|/vol2/@appcenter/${APP}/server" 2>/dev/null); do
        kill -TERM "$pid" 2>/dev/null && echo "  stopped pid $pid"
    done
fi

# 2) 删单元（如果有残留）
for unit in lanproxy-xray.service lanproxy-route.service lanproxy-guard.service lanproxy-frpc.service lanproxy-watchdog.timer lanproxy-watchdog.service; do
    if [ -e "/etc/systemd/system/$unit" ]; then
        systemctl disable --now "$unit" >/dev/null 2>&1
        rm -f "/etc/systemd/system/$unit"
        echo "  removed unit $unit"
    fi
done
systemctl daemon-reload 2>/dev/null

# 3) 备份数据目录（含节点身份，万一还要用）
STAMP=$(date +%Y%m%d-%H%M%S)
if [ -d "/vol2/@appdata/$APP" ]; then
    mkdir -p "/tmp/${APP}-backup-$STAMP"
    cp -a "/vol2/@appdata/$APP/." "/tmp/${APP}-backup-$STAMP/" 2>/dev/null \
        && echo "  已备份数据到 /tmp/${APP}-backup-$STAMP" \
        || echo "  [!] 数据备份失败，继续清理"
fi

# 4) 删残留目录
for dir in "/vol2/@appcenter/$APP" "/vol2/@apphome/$APP" "/vol2/@appmeta/$APP" "/vol2/@appconf/$APP" "/vol2/@appdata/$APP" "/vol2/@apptemp/$APP" "/var/apps/$APP"; do
    if [ -e "$dir" ] || [ -L "$dir" ]; then
        rm -rf "$dir" && echo "  removed $dir"
    fi
done

# 5) 可选：删应用用户/组（不删也行，重装时会复用）
# userdel lan-proxy 2>/dev/null && groupdel lan-proxy 2>/dev/null && echo "  removed user/group lan-proxy"

echo
echo "完成。现在回应用中心重新安装。"
echo "数据备份在 /tmp/${APP}-backup-$STAMP（要恢复就把内容拷回 /vol2/@appdata/$APP）。"
