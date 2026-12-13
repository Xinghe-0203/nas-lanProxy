'use strict';

/**
 * 极简 QR 编码器（字节模式 + 版本自动选择 + Reed-Solomon 纠错）。
 *
 * 只用于把分享链接画成二维码，不依赖任何第三方库：
 * NAS 上装第三方 npm 包意味着联网与供应链风险，而二维码算法是固定的。
 * 算法参照 ISO/IEC 18004，掩码与格式信息均按规范实现。
 */

const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
(() => {
    let x = 1;
    for (let i = 0; i < 255; i += 1) {
        EXP[i] = x;
        LOG[x] = i;
        x <<= 1;
        if (x & 0x100) x ^= 0x11d;
    }
    for (let i = 255; i < 512; i += 1) EXP[i] = EXP[i - 255];
})();

function gfMul(a, b) {
    if (a === 0 || b === 0) return 0;
    return EXP[(LOG[a] + LOG[b]) % 255];
}

function rsGenerator(degree) {
    let poly = [1];
    for (let i = 0; i < degree; i += 1) {
        const next = new Array(poly.length + 1).fill(0);
        for (let j = 0; j < poly.length; j += 1) {
            next[j] ^= poly[j];
            next[j + 1] ^= gfMul(poly[j], EXP[i]);
        }
        poly = next;
    }
    return poly;
}

/**
 * Reed-Solomon 纠错码字计算（多项式长除法）。
 * 生成多项式 g(x) = ∏(x - α^i)，i = 0..eccLen-1，长度 eccLen+1，g[0] 为最高次项系数。
 * @param {number[]} data 数据码字
 * @param {number} eccLen 纠错码字数
 * @returns {number[]} 纠错码字
 */
function rsEncode(data, eccLen) {
    const gen = rsGenerator(eccLen);
    const res = new Array(data.length + eccLen).fill(0);
    for (let i = 0; i < data.length; i += 1) res[i] = data[i];
    for (let i = 0; i < data.length; i += 1) {
        const factor = res[i];
        if (factor === 0) continue;
        // 合成乘法：res[i] 被 gen[0]（最高次项系数 = 1）消去，其余项右移累加。
        for (let j = 0; j < gen.length; j += 1) {
            res[i + j] ^= gfMul(gen[j], factor);
        }
    }
    return res.slice(data.length);
}

/** 纠错等级 -> 格式信息里的 2 bit 指示位（L=01, M=00, Q=11, H=10）。 */
const ECC_INDICATOR = { L: 1, M: 0, Q: 3, H: 2 };
const ECC_ORDER = ['L', 'M', 'Q', 'H'];

/** 各版本（1..40）字节模式最大容量，按 L/M/Q/H 顺序。 */
const BYTE_CAPACITY = [
    null,
    [17, 14, 11, 7], [32, 26, 20, 14], [53, 42, 32, 24], [78, 62, 46, 34],
    [106, 84, 60, 44], [134, 106, 74, 58], [154, 122, 86, 64], [192, 152, 108, 84],
    [230, 180, 130, 98], [271, 213, 151, 119], [321, 251, 177, 137], [367, 287, 203, 155],
    [425, 331, 241, 177], [458, 362, 258, 194], [520, 412, 292, 220], [586, 450, 322, 250],
    [644, 504, 364, 280], [718, 560, 394, 310], [792, 624, 442, 338], [858, 666, 482, 382],
    [929, 711, 509, 403], [1003, 779, 565, 439], [1091, 857, 611, 461], [1171, 911, 661, 511],
    [1273, 997, 715, 535], [1367, 1059, 751, 593], [1465, 1125, 805, 625], [1528, 1190, 868, 658],
    [1628, 1262, 908, 698], [1732, 1370, 982, 742], [1840, 1452, 1030, 790], [1952, 1538, 1112, 842],
    [2068, 1624, 1168, 898], [2188, 1722, 1228, 958], [2303, 1809, 1283, 983], [2431, 1911, 1351, 1051],
    [2563, 1989, 1423, 1093], [2699, 2099, 1499, 1139], [2809, 2213, 1579, 1219], [2953, 2331, 1663, 1281],
];

/** 每个版本 + 纠错等级的纠错块数（与 ISO/IEC 18004 表 13-22 一致）。 */
const EC_BLOCKS_TABLE = [
    1, 1, 1, 1,
    1, 1, 1, 1,
    1, 1, 2, 2,
    1, 2, 2, 4,
    1, 2, 4, 4,
    2, 4, 4, 4,
    2, 4, 6, 5,
    2, 4, 6, 6,
    2, 5, 8, 8,
    4, 5, 8, 8,
    4, 5, 8, 11,
    4, 8, 10, 11,
    4, 9, 12, 16,
    4, 9, 16, 16,
    6, 10, 12, 18,
    6, 10, 17, 16,
    6, 11, 16, 19,
    6, 13, 18, 21,
    7, 14, 21, 25,
    8, 16, 20, 25,
    8, 17, 23, 25,
    9, 17, 23, 34,
    9, 18, 25, 30,
    10, 20, 27, 32,
    12, 21, 29, 35,
    12, 23, 34, 37,
    12, 25, 34, 40,
    13, 26, 35, 42,
    14, 28, 38, 45,
    15, 29, 40, 48,
    16, 31, 43, 51,
    17, 33, 45, 54,
    18, 35, 48, 57,
    19, 37, 51, 60,
    19, 38, 53, 63,
    20, 40, 56, 66,
    21, 43, 59, 70,
    22, 45, 62, 74,
    24, 47, 65, 77,
    25, 49, 68, 81,
];

const EC_CODEWORDS_TABLE = [
    7, 10, 13, 17,
    10, 16, 22, 28,
    15, 26, 36, 44,
    20, 36, 52, 64,
    26, 48, 72, 88,
    36, 64, 96, 112,
    40, 72, 108, 130,
    48, 88, 132, 156,
    60, 110, 160, 192,
    72, 130, 192, 224,
    80, 150, 224, 264,
    96, 176, 260, 308,
    104, 198, 288, 352,
    120, 216, 320, 384,
    132, 240, 360, 432,
    144, 280, 408, 480,
    168, 308, 448, 532,
    180, 338, 504, 588,
    196, 364, 546, 650,
    224, 416, 600, 700,
    224, 442, 644, 750,
    252, 476, 690, 816,
    270, 504, 750, 900,
    300, 560, 810, 960,
    312, 588, 870, 1050,
    336, 644, 952, 1110,
    360, 700, 1020, 1200,
    390, 728, 1050, 1260,
    420, 784, 1140, 1350,
    450, 812, 1200, 1440,
    480, 868, 1290, 1530,
    510, 924, 1350, 1620,
    540, 980, 1440, 1710,
    570, 1036, 1530, 1800,
    570, 1064, 1590, 1890,
    600, 1120, 1680, 1980,
    630, 1204, 1770, 2100,
    660, 1260, 1860, 2220,
    720, 1316, 1950, 2310,
    750, 1372, 2040, 2430,
];


/**
 * 计算某版本 + 纠错等级的分组结构。
 * 规则（ISO/IEC 18004 §8.5.1）：
 *   纠错块数 nb；总码字 tc；数据码字 dc = tc - ec；
 *   余数 r = tc % nb；组 1 有 nb - r 块（每块数据码字少 1），组 2 有 r 块；
 *   短块先放、长块后放，交织时按块轮转。
 * @returns {{blockCount:number, ecPerBlock:number, shortBlocks:number,
 *            shortData:number, longData:number, totalData:number, totalCodewords:number}}
 */
function blockStructure(version, eccLevel) {
    const idx = ECC_ORDER.indexOf(eccLevel);
    const base = (version - 1) * 4 + idx;
    const blockCount = EC_BLOCKS_TABLE[base];
    const ecTotal = EC_CODEWORDS_TABLE[base];
    const totalCodewords = TOTAL_CODEWORDS[version];
    const totalData = totalCodewords - ecTotal;

    const longBlockCount = totalCodewords % blockCount;
    const shortBlockCount = blockCount - longBlockCount;
    const shortData = Math.floor(totalData / blockCount);
    const longData = shortData + 1;
    const ecPerBlock = Math.floor(totalCodewords / blockCount) - shortData;

    return { blockCount, ecPerBlock, shortBlockCount, shortData, longData, totalData, totalCodewords, longBlockCount };
}

/** 版本 1..40 的总码字数（数据 + 纠错）。 */
const TOTAL_CODEWORDS = [
    null,
    26, 44, 70, 100, 134, 172, 196, 242, 292, 346,
    404, 466, 532, 581, 655, 733, 815, 901, 991, 1085,
    1156, 1258, 1364, 1474, 1588, 1706, 1828, 1921, 2051, 2185,
    2323, 2465, 2611, 2761, 2876, 3034, 3196, 3362, 3532, 3706,
];

function eccBlockInfo(version, eccLevel) {
    if (version < 1 || version > 40) throw new Error(`不支持的版本：${version}`);
    return blockStructure(version, eccLevel);
}

function pickVersion(byteLength, eccLevel) {
    const index = ECC_ORDER.indexOf(eccLevel);
    for (let version = 1; version < BYTE_CAPACITY.length; version += 1) {
        if (byteLength <= BYTE_CAPACITY[version][index]) return version;
    }
    throw new Error('内容过长，无法生成二维码');
}

function alignmentPositions(version) {
    if (version === 1) return [];
    const numAlign = Math.floor(version / 7) + 2;
    const size = version * 4 + 17;
    const step = version === 32 ? 26 : Math.ceil((version * 4 + 4) / (numAlign * 2 - 2)) * 2;
    const result = [6];
    for (let pos = size - 7; result.length < numAlign; pos -= step) result.splice(1, 0, pos);
    return result;
}

/** 8 种掩码的判定函数（参数为行 y、列 x）。 */
const MASK_FUNCS = [
    (y, x) => (y + x) % 2 === 0,
    (y) => y % 2 === 0,
    (y, x) => x % 3 === 0,
    (y, x) => (y + x) % 3 === 0,
    (y, x) => (Math.floor(y / 2) + Math.floor(x / 3)) % 2 === 0,
    (y, x) => ((y * x) % 2) + ((y * x) % 3) === 0,
    (y, x) => (((y * x) % 2) + ((y * x) % 3)) % 2 === 0,
    (y, x) => (((y + x) % 2) + ((y * x) % 3)) % 2 === 0,
];

/**
 * 格式信息（15 位）：纠错等级 2 bit + 掩码编号 3 bit + BCH(15,5) + 掩码 0x5412。
 * 注意：这里编码的是「掩码编号」，版本号在 version >= 7 时走独立的版本信息块。
 */
function formatInformationBits(eccIndicator, maskIndex) {
    const data = (eccIndicator << 3) | (maskIndex & 0x07);
    let rem = data;
    for (let i = 0; i < 10; i += 1) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
    const bits = (((data << 10) | rem) ^ 0x5412) & 0x7fff;
    return bits;
}

/** 版本信息（18 位）：版本 6 位 + BCH(18,6)。 */
function versionInformationBits(version) {
    let rem = version;
    for (let i = 0; i < 12; i += 1) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
    return ((version << 12) | rem) & 0x3ffff;
}

/** 掩码后的惩罚分（用于挑选最合适的掩码）。 */
function maskPenalty(modules, size) {
    let penalty = 0;

    // 规则 1：同色连续 5 个以上
    for (let y = 0; y < size; y += 1) {
        let runColor = modules[y][0];
        let runLength = 1;
        for (let x = 1; x < size; x += 1) {
            if (modules[y][x] === runColor) {
                runLength += 1;
            } else {
                if (runLength >= 5) penalty += 3 + (runLength - 5);
                runColor = modules[y][x];
                runLength = 1;
            }
        }
        if (runLength >= 5) penalty += 3 + (runLength - 5);
    }
    for (let x = 0; x < size; x += 1) {
        let runColor = modules[0][x];
        let runLength = 1;
        for (let y = 1; y < size; y += 1) {
            if (modules[y][x] === runColor) {
                runLength += 1;
            } else {
                if (runLength >= 5) penalty += 3 + (runLength - 5);
                runColor = modules[y][x];
                runLength = 1;
            }
        }
        if (runLength >= 5) penalty += 3 + (runLength - 5);
    }

    // 规则 2：2x2 同色块
    for (let y = 0; y < size - 1; y += 1) {
        for (let x = 0; x < size - 1; x += 1) {
            const c = modules[y][x];
            if (c === modules[y][x + 1] && c === modules[y + 1][x] && c === modules[y + 1][x + 1]) penalty += 3;
        }
    }

    // 规则 3：类定位图形 1011101 + 4 空白
    const pattern = [true, false, true, true, true, false, true];
    const matches = (get) => {
        for (let i = 0; i + 7 <= size; i += 1) {
            let hit = true;
            for (let k = 0; k < 7; k += 1) {
                if (get(i + k) !== pattern[k]) { hit = false; break; }
            }
            if (!hit) continue;
            // 前面 4 个空白
            let before = true;
            for (let k = 1; k <= 4; k += 1) {
                const idx = i - k;
                if (idx < 0 || get(idx) !== false) { before = false; break; }
            }
            // 后面 4 个空白
            let after = true;
            for (let k = 0; k < 4; k += 1) {
                const idx = i + 7 + k;
                if (idx >= size || get(idx) !== false) { after = false; break; }
            }
            if (before || after) penalty += 40;
        }
    };
    for (let y = 0; y < size; y += 1) matches((x) => modules[y][x]);
    for (let x = 0; x < size; x += 1) matches((y) => modules[y][x]);

    // 规则 4：黑白比例偏离 50%
    let dark = 0;
    for (let y = 0; y < size; y += 1) for (let x = 0; x < size; x += 1) if (modules[y][x]) dark += 1;
    const percent = (dark * 100) / (size * size);
    penalty += Math.floor(Math.abs(percent - 50) / 5) * 10;

    return penalty;
}

/**
 * 生成 QR 码矩阵（true 表示黑点）。
 * @returns {{size:number, modules:boolean[][], version:number}}
 */
function qrMatrix(text, eccLevel = 'M') {
    if (!ECC_ORDER.includes(eccLevel)) throw new Error(`未知的纠错等级：${eccLevel}`);
    const eccIndicator = ECC_INDICATOR[eccLevel];
    const bytes = Buffer.from(text, 'utf8');
    const version = pickVersion(bytes.length, eccLevel);
    const structure = eccBlockInfo(version, eccLevel);
    const {
        blockCount,
        ecPerBlock,
        shortBlockCount,
        shortData,
        longBlockCount,
        longData,
        totalData,
    } = structure;

    // ---- 1) 数据码字 ----
    const bits = [];
    const pushBits = (value, len) => {
        for (let i = len - 1; i >= 0; i -= 1) bits.push((value >>> i) & 1);
    };
    pushBits(0b0100, 4);          // 字节模式指示符
    // 字符计数指示符：版本 1-9 为 8 位，版本 10-40 为 16 位（ISO/IEC 18004 表 3）
    pushBits(bytes.length, version >= 10 ? 16 : 8);
    for (const b of bytes) pushBits(b, 8);

    const totalDataBits = totalData * 8;
    if (bits.length > totalDataBits - 4) throw new Error('内容过长，无法生成二维码');
    for (let i = 0; i < 4 && bits.length < totalDataBits; i += 1) bits.push(0);
    while (bits.length % 8 !== 0) bits.push(0);

    const dataCodewords = [];
    for (let i = 0; i < bits.length; i += 8) {
        let byte = 0;
        for (let j = 0; j < 8; j += 1) byte = (byte << 1) | bits[i + j];
        dataCodewords.push(byte);
    }
    const padBytes = [0xec, 0x11];
    let padIndex = 0;
    while (dataCodewords.length < totalData) {
        dataCodewords.push(padBytes[padIndex % 2]);
        padIndex += 1;
    }

    // ---- 2) 分块 + 纠错 + 交织 ----
    // ISO/IEC 18004 §8.6：短块在前、长块在后；交织时按块轮转取码字。
    const dataBlocks = [];
    const eccBlocks = [];
    let offset = 0;
    for (let b = 0; b < blockCount; b += 1) {
        const size = b < shortBlockCount ? shortData : longData;
        const block = dataCodewords.slice(offset, offset + size);
        offset += size;
        dataBlocks.push(block);
        eccBlocks.push(rsEncode(block, ecPerBlock));
    }

    const finalCodewords = [];
    const maxDataSize = Math.max(shortData, longData);
    for (let i = 0; i < maxDataSize; i += 1) {
        for (const block of dataBlocks) if (i < block.length) finalCodewords.push(block[i]);
    }
    for (let i = 0; i < ecPerBlock; i += 1) {
        for (const block of eccBlocks) if (i < block.length) finalCodewords.push(block[i]);
    }

    // ---- 3) 画功能图形 + 数据布点（对 8 种掩码各试一次，取惩罚分最低）----
    const size = version * 4 + 17;
    let best = null;

    for (let maskIndex = 0; maskIndex < 8; maskIndex += 1) {
        const modules = Array.from({ length: size }, () => new Array(size).fill(false));
        const reserved = Array.from({ length: size }, () => new Array(size).fill(false));

        const setFunction = (x, y, dark) => {
            if (x < 0 || y < 0 || x >= size || y >= size) return;
            modules[y][x] = dark;
            reserved[y][x] = true;
        };

        // 定位图形（3 个）
        for (const [ox, oy] of [[0, 0], [size - 7, 0], [0, size - 7]]) {
            for (let dy = -1; dy <= 7; dy += 1) {
                for (let dx = -1; dx <= 7; dx += 1) {
                    const inRing = (dx >= 0 && dx <= 6 && (dy === 0 || dy === 6)) || (dy >= 0 && dy <= 6 && (dx === 0 || dx === 6));
                    const inCore = dx >= 2 && dx <= 4 && dy >= 2 && dy <= 4;
                    const dark = (dx >= 0 && dx <= 6 && dy >= 0 && dy <= 6) ? (inRing || inCore) : false;
                    if (dx >= -1 && dx <= 7 && dy >= -1 && dy <= 7) setFunction(ox + dx, oy + dy, dark);
                }
            }
        }
        // 定位图形分隔符
        for (let i = 0; i < 8; i += 1) {
            if (i !== 6) {
                setFunction(i, 7, false);
                setFunction(7, i, false);
            }
            setFunction(size - 1 - i, 7, false);
            setFunction(7, size - 1 - i, false);
        }
        // 校正图形
        const alignPositions = alignmentPositions(version);
        for (let i = 0; i < alignPositions.length; i += 1) {
            for (let j = 0; j < alignPositions.length; j += 1) {
                const last = alignPositions.length - 1;
                if ((i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0)) continue;
                const ox = alignPositions[j];
                const oy = alignPositions[i];
                for (let dy = -2; dy <= 2; dy += 1) {
                    for (let dx = -2; dx <= 2; dx += 1) {
                        const dark = Math.max(Math.abs(dx), Math.abs(dy)) !== 1;
                        setFunction(ox + dx, oy + dy, dark);
                    }
                }
            }
        }
        // 定时图形
        for (let i = 8; i < size - 8; i += 1) {
            setFunction(i, 6, i % 2 === 0);
            setFunction(6, i, i % 2 === 0);
        }
        // 格式信息位预留
        for (let i = 0; i < 9; i += 1) {
            if (!reserved[8][i]) reserved[8][i] = true;
            if (!reserved[i][8]) reserved[i][8] = true;
        }
        for (let i = 0; i < 8; i += 1) {
            if (!reserved[8][size - 1 - i]) reserved[8][size - 1 - i] = true;
            if (!reserved[size - 1 - i][8]) reserved[size - 1 - i][8] = true;
        }
        // 版本信息位预留（版本 >= 7）
        if (version >= 7) {
            for (let i = 0; i < 18; i += 1) {
                const a = size - 11 + (i % 3);
                const b = Math.floor(i / 3);
                reserved[b][a] = true;
                reserved[a][b] = true;
            }
        }

        // 数据布点（之字形，从右下角开始）
        const maskFn = MASK_FUNCS[maskIndex];
        let bitIndex = 0;
        let upward = true;
        for (let right = size - 1; right >= 1; right -= 2) {
            if (right === 6) right -= 1;
            for (let vert = 0; vert < size; vert += 1) {
                for (let j = 0; j < 2; j += 1) {
                    const x = right - j;
                    const y = upward ? size - 1 - vert : vert;
                    if (reserved[y][x]) continue;
                    let dark = false;
                    if (bitIndex < finalCodewords.length * 8) {
                        const byte = finalCodewords[bitIndex >>> 3];
                        dark = ((byte >>> (7 - (bitIndex & 7))) & 1) === 1;
                    }
                    if (maskFn(y, x)) dark = !dark;
                    modules[y][x] = dark;
                    bitIndex += 1;
                }
            }
            upward = !upward;
        }

        // 格式信息（坐标一律按 x=列、y=行 书写，避免行列混用）
        const formatBits = formatInformationBits(eccIndicator, maskIndex);
        const setFormat = (x, y, bit) => {
            if (x < 0 || y < 0 || x >= size || y >= size) return;
            modules[y][x] = bit;
        };
        for (let i = 0; i <= 5; i += 1) setFormat(8, i, ((formatBits >>> i) & 1) === 1);
        setFormat(8, 7, ((formatBits >>> 6) & 1) === 1);
        setFormat(8, 8, ((formatBits >>> 7) & 1) === 1);
        setFormat(7, 8, ((formatBits >>> 8) & 1) === 1);
        for (let i = 9; i < 15; i += 1) setFormat(14 - i, 8, ((formatBits >>> i) & 1) === 1);
        for (let i = 0; i < 8; i += 1) setFormat(size - 1 - i, 8, ((formatBits >>> i) & 1) === 1);
        for (let i = 8; i < 15; i += 1) setFormat(8, size - 15 + i, ((formatBits >>> i) & 1) === 1);
        setFormat(8, size - 8, true); // 固定黑点

        // 版本信息
        if (version >= 7) {
            const versionBits = versionInformationBits(version);
            for (let i = 0; i < 18; i += 1) {
                const dark = ((versionBits >>> i) & 1) === 1;
                const a = size - 11 + (i % 3);
                const b = Math.floor(i / 3);
                setFormat(a, b, dark);
                setFormat(b, a, dark);
            }
        }

        const penalty = maskPenalty(modules, size);
        if (!best || penalty < best.penalty) best = { penalty, modules, maskIndex };
    }

    return { size, modules: best.modules, version, maskIndex: best.maskIndex };
}

/** QR 矩阵转成 SVG（黑白主题，纯矩形）。 */
function qrSvg(text, options = {}) {
    const scale = options.scale || 6;
    const margin = options.margin === undefined ? 4 : options.margin;
    const { size, modules } = qrMatrix(text, options.eccLevel || 'M');
    const dimension = (size + margin * 2) * scale;
    const parts = [];
    for (let y = 0; y < size; y += 1) {
        for (let x = 0; x < size; x += 1) {
            if (modules[y][x]) {
                parts.push(`<rect x="${(x + margin) * scale}" y="${(y + margin) * scale}" width="${scale}" height="${scale}"/>`);
            }
        }
    }
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${dimension}" height="${dimension}" viewBox="0 0 ${dimension} ${dimension}" shape-rendering="crispEdges"><rect width="100%" height="100%" fill="#fff"/><g fill="#000">${parts.join('')}</g></svg>`;
}


module.exports = {
    qrMatrix,
    qrSvg,
    _internal: { rsEncode, blockStructure, formatInformationBits, versionInformationBits, maskPenalty, alignmentPositions },
};
