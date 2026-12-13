#!/usr/bin/env node
/**
 * 生成局域网代理的应用图标（纯黑白，极简「路由器 + 链路」图形）。
 *
 * 用法：node tools/make-icons.mjs
 * 产出：ICON.PNG(64) / ICON_256.PNG(256) / app/ui/images/icon_{64,256}.png
 *
 * 不依赖任何三方库：直接手写 PNG（zlib 由 node 内置提供）。
 */

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/* ---------- 极简 PNG 编码 ---------- */

function crc32(buf) {
    let c;
    const table = [];
    for (let n = 0; n < 256; n += 1) {
        c = n;
        for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        table[n] = c >>> 0;
    }
    let crc = 0xffffffff;
    for (let i = 0; i < buf.length; i += 1) crc = table[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
    return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const typeBuf = Buffer.from(type, 'ascii');
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
    return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function encodePng(width, height, rgba) {
    const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(width, 0);
    ihdr.writeUInt32BE(height, 4);
    ihdr[8] = 8;   // bit depth
    ihdr[9] = 6;   // color type RGBA
    ihdr[10] = 0;  // compression
    ihdr[11] = 0;  // filter
    ihdr[12] = 0;  // interlace
    const raw = Buffer.alloc((width * 4 + 1) * height);
    for (let y = 0; y < height; y += 1) {
        raw[y * (width * 4 + 1)] = 0; // filter: none
        rgba.copy(raw, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4);
    }
    return Buffer.concat([
        signature,
        chunk('IHDR', ihdr),
        chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
        chunk('IEND', Buffer.alloc(0)),
    ]);
}

/* ---------- 绘制 ---------- */

const WHITE = [255, 255, 255, 255];
const BLACK = [17, 17, 17, 255];
const CLEAR = [0, 0, 0, 0];

function drawIcon(size) {
    const rgba = Buffer.alloc(size * size * 4);
    const px = (x, y, color) => {
        if (x < 0 || y < 0 || x >= size || y >= size) return;
        const offset = (y * size + x) * 4;
        rgba[offset] = color[0];
        rgba[offset + 1] = color[1];
        rgba[offset + 2] = color[2];
        rgba[offset + 3] = color[3];
    };
    const rect = (x0, y0, w, h, color) => {
        for (let y = y0; y < y0 + h; y += 1) for (let x = x0; x < x0 + w; x += 1) px(x, y, color);
    };
    const ring = (cx, cy, r, thickness, color) => {
        const outer = r * r;
        const inner = (r - thickness) * (r - thickness);
        for (let y = 0; y < size; y += 1) {
            for (let x = 0; x < size; x += 1) {
                const dx = x + 0.5 - cx;
                const dy = y + 0.5 - cy;
                const d = dx * dx + dy * dy;
                if (d <= outer && d >= inner) px(x, y, color);
            }
        }
    };

    const s = size / 64; // 以 64px 为设计基准
    const u = (v) => Math.round(v * s);

    // 圆角底板
    const radius = u(14);
    for (let y = 0; y < size; y += 1) {
        for (let x = 0; x < size; x += 1) {
            const dx = Math.min(x, size - 1 - x);
            const dy = Math.min(y, size - 1 - y);
            if (dx < radius && dy < radius) {
                const ox = radius - dx;
                const oy = radius - dy;
                if (ox * ox + oy * oy > radius * radius) px(x, y, CLEAR);
            }
        }
    }
    rect(u(2), u(2), size - u(4), size - u(4), WHITE);

    // 外框
    const border = Math.max(1, u(3));
    rect(u(5), u(5), size - u(10), border, BLACK);
    rect(u(5), size - u(5) - border, size - u(10), border, BLACK);
    rect(u(5), u(5), border, size - u(10), BLACK);
    rect(size - u(5) - border, u(5), border, size - u(10), BLACK);

    // 链路：左上一个节点 + 右上一个节点 + 中间连线（表示远程 ↔ 家庭）
    ring(u(20), u(20), u(6), Math.max(1, u(3)), BLACK);
    ring(u(44), u(20), u(6), Math.max(1, u(3)), BLACK);
    const lineWidth = Math.max(1, u(3));
    for (let x = u(26); x <= u(38); x += 1) {
        for (let t = 0; t < lineWidth; t += 1) px(x, u(20) - Math.floor(lineWidth / 2) + t, BLACK);
    }
    // 箭头
    for (let i = 0; i < u(6); i += 1) {
        rect(u(33) + i, u(20) - u(5) + i, Math.max(1, u(1)), Math.max(1, u(1)), BLACK);
        rect(u(33) + i, u(20) + u(5) - i, Math.max(1, u(1)), Math.max(1, u(1)), BLACK);
    }

    // 底部「路由器」：一个圆角矩形 + 两条天线
    const routerY = u(38);
    const routerH = u(11);
    const routerW = u(30);
    const routerX = u(17);
    for (let y = routerY; y < routerY + routerH; y += 1) {
        for (let x = routerX; x < routerX + routerW; x += 1) {
            const inCorner = (x - routerX < u(3) && y - routerY < u(3) && (routerX + u(3) - x) + (routerY + u(3) - y) > u(4))
                || (routerX + routerW - 1 - x < u(3) && y - routerY < u(3) && (x - (routerX + routerW - u(3))) + (routerY + u(3) - y) > u(4));
            if (!inCorner) px(x, y, BLACK);
        }
    }
    // 指示灯
    rect(routerX + u(5), routerY + u(4), u(3), u(3), WHITE);
    rect(routerX + u(11), routerY + u(4), u(3), u(3), WHITE);
    // 天线
    for (let i = 0; i < u(8); i += 1) {
        rect(routerX + u(4) + i, routerY - u(8) + i, Math.max(1, u(1)), Math.max(1, u(1)), BLACK);
        rect(routerX + routerW - u(12) + i, routerY - u(8) + i, Math.max(1, u(1)), Math.max(1, u(1)), BLACK);
    }

    return encodePng(size, size, rgba);
}

const targets = [
    [64, ['ICON.PNG', 'app/ui/images/icon_64.png']],
    [256, ['ICON_256.PNG', 'app/ui/images/icon_256.png']],
];

for (const [size, files] of targets) {
    const png = drawIcon(size);
    for (const file of files) {
        const target = path.join(ROOT, file);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, png);
        console.log(`wrote ${file} (${size}x${size}, ${png.length} bytes)`);
    }
}
