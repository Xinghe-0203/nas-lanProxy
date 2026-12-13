#!/usr/bin/env python3
"""
fnOS 应用中心命令行安装器 —— 用官方后端流程安装 / 升级本地 .fpk。

原理：走应用中心服务自己监听的内部 socket（/var/run/com.trim.app.center.sock），
用的是和「应用中心 → 手动安装」完全相同的后端接口：

    1) POST /rpc/v1/download/task          用 NAS 上的本地 .fpk 建立下载任务
                                            （顺带把包解到 /vol*/appcenter-downloads/<app>-<ver>-tpk）
    2) POST /rpc/v1/sysconfig/manual-install 把下载任务交给安装器
    3) POST /rpc/v1/install/task            首次安装
       POST /rpc/v1/update/task             已安装过 → 走升级
    4) 轮询 appcenter.app 表里的版本号，确认落地

用法：
    python3 tools/appcenter-install.py <fpk 路径> [--app lan-proxy] [--wizard key=value ...]

示例：
    python3 tools/appcenter-install.py ../lan-proxy-2.0.0.fpk \
        --app lan-proxy \
        --wizard wizard_ddns_domain=home.example.com \
        --wizard wizard_enable_verbose=false
"""

import json
import os
import re
import socket
import subprocess
import sys
import tarfile
import time

SOCK = '/var/run/com.trim.app.center.web.sock'   # 实际用的是内部 socket，见下方 RPC_SOCK
RPC_SOCK = '/var/run/com.trim.app.center.sock'
DB = 'appcenter'


def rpc(path, payload=None, timeout=30):
    """在应用中心内部 socket 上发一个 JSON RPC 请求，返回解析后的 JSON。"""
    body = json.dumps(payload or {}, ensure_ascii=False).encode('utf-8')
    request = (
        f'POST {path} HTTP/1.1\r\n'
        'Host: 127.0.0.1\r\n'
        'Accept: application/json\r\n'
        'Content-Type: application/json\r\n'
        f'Content-Length: {len(body)}\r\n'
        'Connection: close\r\n\r\n'
    ).encode('utf-8') + body

    sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    sock.settimeout(timeout)
    sock.connect(RPC_SOCK)
    sock.sendall(request)
    chunks = []
    try:
        while True:
            data = sock.recv(65536)
            if not data:
                break
            chunks.append(data)
    finally:
        sock.close()

    raw = b''.join(chunks).decode('utf-8', 'replace')
    head, _, payload_text = raw.partition('\r\n\r\n')
    if 'transfer-encoding: chunked' in head.lower():
        cleaned, size = [], 0
        while size < len(payload_text):
            line_end = payload_text.find('\r\n', size)
            if line_end < 0:
                break
            try:
                length = int(payload_text[size:line_end].split(';')[0], 16)
            except ValueError:
                break
            if length == 0:
                break
            cleaned.append(payload_text[line_end + 2:line_end + 2 + length])
            size = line_end + 2 + length + 2
        payload_text = ''.join(cleaned)
    try:
        return head.split('\r\n')[0], json.loads(payload_text)
    except Exception:
        return head.split('\r\n')[0], payload_text


def sql(query):
    """读一下应用中心的数据库（只读）。"""
    try:
        out = subprocess.run(
            ['su', 'postgres', '-c', f'psql -d {DB} -tAc "{query}"'],
            capture_output=True, text=True, timeout=20)
        return out.stdout.strip()
    except Exception:
        return ''


def read_manifest(fpk):
    """直接从 .fpk 里读出 appname / version，省得依赖接口返回。"""
    try:
        with tarfile.open(fpk) as tar:
            for member in tar.getmembers():
                if member.name == 'manifest':
                    text = tar.extractfile(member).read().decode('utf-8', 'replace')
                    name = re.search(r'^appname\s*=\s*(\S+)', text, re.M)
                    version = re.search(r'^version\s*=\s*(\S+)', text, re.M)
                    return (name.group(1) if name else ''), (version.group(1) if version else '')
    except Exception:
        pass
    return '', ''


def installed_version(app_name):
    return sql(f"select version from app where app_name='{app_name}'")


def main():
    args = sys.argv[1:]
    if not args:
        print(__doc__)
        return 1
    fpk = os.path.abspath(args[0])
    app_name = None
    wizard = []
    i = 1
    while i < len(args):
        if args[i] == '--app':
            app_name = args[i + 1]
            i += 2
        elif args[i] == '--wizard':
            wizard.append(args[i + 1])
            i += 2
        else:
            i += 1

    if not os.path.isfile(fpk):
        print(f'找不到包文件：{fpk}')
        return 1
    manifest_app, manifest_version = read_manifest(fpk)
    app_name = app_name or manifest_app
    if not app_name:
        print('无法确定应用名，请用 --app 指定')
        return 1

    print(f'==> 包文件   : {fpk}')
    print(f'==> 应用     : {app_name} {manifest_version}')
    current = installed_version(app_name)
    print(f'==> 当前版本 : {current or "（未安装）"}')

    print('==> 1/4 建立下载任务')
    status, result = rpc('/rpc/v1/download/task', {
        'packageSourceType': 'file',
        'path': fpk,
        'language': 'zh-CN',
    })
    if not isinstance(result, dict) or result.get('code') != 0:
        print(f'    失败：{status} {result}')
        return 2
    task_id = (result.get('data') or {}).get('downloadTaskId')
    print(f'    downloadTaskId = {task_id}')

    print('==> 2/4 提交手动安装')
    status, result = rpc('/rpc/v1/sysconfig/manual-install', {
        'downloadTaskId': task_id,
        'language': 'zh-CN',
    })
    if not isinstance(result, dict) or result.get('code') != 0:
        print(f'    失败：{status} {result}')
        return 3
    print('    已接受')

    custom = [{'key': k, 'value': v} for k, v in (item.split('=', 1) for item in wizard if '=' in item)]

    print('==> 3/4 启动安装 / 升级任务')
    if current:
        path = '/rpc/v1/update/task'
        payload = {
            'appName': app_name,
            'updateVersion': manifest_version,
            'packageType': 'path',
            'language': 'zh-CN',
            'systemParameters': {'immediateStart': True},
            'customParameters': custom,
        }
    else:
        path = '/rpc/v1/install/task'
        payload = {
            'appName': app_name,
            'version': manifest_version,
            'packageType': 'path',
            'language': 'zh-CN',
            'systemParameters': {'immediateStart': True},
            'customParameters': custom,
        }
    status, result = rpc(path, payload)
    if not isinstance(result, dict) or result.get('code') != 0:
        print(f'    失败：{status} {result}')
        return 4
    print(f"    taskId = {(result.get('data') or {}).get('taskId')}")

    print('==> 4/4 等待落地')
    target = manifest_version
    for _ in range(90):
        time.sleep(2)
        now = installed_version(app_name)
        if now == target:
            print(f'    ✓ 已升级到 {now}')
            print('==> 完成')
            return 0
    print(f'    ✗ 超时，当前版本：{installed_version(app_name)}')
    return 5


if __name__ == '__main__':
    sys.exit(main())
