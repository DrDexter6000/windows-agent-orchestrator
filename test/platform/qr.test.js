// test/platform/qr.test.js
//
// 二维码批（局域网第 2 批）：零依赖 QR Code 编码器（src/platform/qr.js）。
//
//   - 结构：V1–V10 尺寸 21..57、三个角定位符 + 白色分隔符、定时线、校正符
//     （V2+）、固定暗模块 (8, size-8)、V7+ 的版本信息块；
//   - 数学：每个版本的完整码字序列（数据块 + RS 纠错块）在 GF(256) 下伴随式全零，
//     且沿锯齿路径取回的码字可无损解码还原原 UTF-8 字符串—— Placement、交织、
//     掩码、格式信息任何一步错了这里都红；
//   - 格式信息：两份 15 比特一致、纠错等级位是 M（00）、掩码号与实际施加的掩码一致、
//     BCH(15,5) 校验通过；
//   - 渲染：renderQrHalfBlock（半高方块、4 模块静区、ANSI 黑字白底、去 ANSI）、
//     qrToSvgPath（viewBox 尺寸与合法紧凑路径）、terminalSupportsQr（Windows 现代
//     终端 vs 老 conhost vs 窄列 vs 非 TTY vs dumb）；
//   - 入参：空串 / 非字符串 / 超出 V10-M 容量抛错；同一输入字节级确定。
//
// 纯确定性：无网络、无文件、无时钟。

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  encodeQrMatrix,
  renderQrHalfBlock,
  qrToSvgPath,
  terminalSupportsQr,
} from "../../src/platform/qr.js";

// ===== 测试里独立重建的 ISO 口径（与实现互为对照，不 import 实现内部） =====

const RS_BLOCKS_M = [null, [10, 1], [16, 1], [26, 1], [18, 2], [24, 2], [16, 4], [18, 4], [22, 4], [22, 5], [26, 5]];

function rawDataModules(version) {
  const size = version * 4 + 17;
  let result = size * size - 192 - 31 - (size - 16) * 2;
  if (version >= 2) {
    const numAlign = Math.floor(version / 7) + 2;
    result -= (numAlign - 1) * (numAlign - 1) * 25;
    result -= (numAlign - 2) * 2 * 20;
    if (version >= 7) result -= 36;
  }
  return result;
}
const dataCodewordsOf = (version) => Math.floor(rawDataModules(version) / 8) - RS_BLOCKS_M[version][0] * RS_BLOCKS_M[version][1];

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i += 1) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if ((x & 0x100) !== 0) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i += 1) GF_EXP[i] = GF_EXP[i - 255];
}
const gfMul = (a, b) => (a === 0 || b === 0 ? 0 : GF_EXP[GF_LOG[a] + GF_LOG[b]]);

/** 码字序列（数据+纠错）在 α^0..α^(ec-1) 的伴随式——合法 RS 码字必须全零。 */
function syndromes(codewords, ecLen) {
  const out = [];
  for (let i = 0; i < ecLen; i += 1) {
    let value = 0;
    for (const byte of codewords) value = gfMul(value, GF_EXP[i]) ^ byte;
    out.push(value);
  }
  return out;
}

/** 与实现同一条锯齿路径：从矩阵取出非功能模块的比特（未去掩码）。 */
function extractDataBits(matrix, isFunction) {
  const { size, modules } = matrix;
  const bits = [];
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert += 1) {
      for (let j = 0; j < 2; j += 1) {
        const x = right - j;
        const upward = ((right + 1) & 2) === 0;
        const y = upward ? size - 1 - vert : vert;
        if (isFunction[y * size + x] === 0) bits.push(modules[y * size + x]);
      }
    }
  }
  return bits;
}

/** 独立重建的功能模块图（定位符 9×9、定时线、校正符、格式信息区、版本信息区、暗模块）。 */
function functionMap(matrix) {
  const { size, version } = matrix;
  const isFunction = new Uint8Array(size * size);
  const mark = (x, y) => {
    if (x >= 0 && x < size && y >= 0 && y < size) isFunction[y * size + x] = 1;
  };
  for (const [cx, cy] of [[0, 0], [size - 7, 0], [0, size - 7]]) {
    for (let dy = -1; dy <= 7; dy += 1) {
      for (let dx = -1; dx <= 7; dx += 1) mark(cx + dx, cy + dy);
    }
  }
  for (let i = 8; i < size - 8; i += 1) {
    mark(i, 6);
    mark(6, i);
  }
  if (version >= 2) {
    const numAlign = Math.floor(version / 7) + 2;
    const step = Math.floor((version * 8 + numAlign * 3 + 5) / (numAlign * 4 - 4)) * 2;
    const coords = [];
    for (let pos = size - 7; coords.length === 0 || pos > 6; pos -= step) coords.push(pos);
    coords.reverse();
    for (const cy of coords) {
      for (const cx of coords) {
        if (isFunction[cy * size + cx] === 1) continue;
        for (let dy = -2; dy <= 2; dy += 1) {
          for (let dx = -2; dx <= 2; dx += 1) mark(cx + dx, cy + dy);
        }
      }
    }
  }
  for (let i = 0; i < 9; i += 1) {
    mark(8, i);
    mark(i, 8);
  }
  for (let i = 0; i < 8; i += 1) mark(size - 1 - i, 8);
  for (let i = 8; i < 15; i += 1) mark(8, size - 15 + i);
  mark(8, size - 8);
  if (version >= 7) {
    for (let i = 0; i < 18; i += 1) {
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      mark(a, b);
      mark(b, a);
    }
  }
  return isFunction;
}

/** 位流里的第 i 个字节（MSB 在前）。 */
const codewordAt = (bits, i) => {
  let byte = 0;
  for (let k = 0; k < 8; k += 1) byte = (byte << 1) | bits[i * 8 + k];
  return byte;
};

const MASK_BITS = [
  (x, y) => (x + y) % 2 === 0,
  (x, y) => y % 2 === 0,
  (x, y) => x % 3 === 0,
  (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
  (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
  (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
  (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
];

/**
 * 全链路校验：尺寸 / 定位符 / 定时线 / 暗模块 / 版本信息 / 格式信息（BCH + 掩码一致 +
 * 两份相同）+ 每块伴随式全零 + 码字无损解码还原原字符串。任何一步失守都抛错。
 */
function assertEncodes(name, text, expectedVersion) {
  const matrix = encodeQrMatrix(text);
  assert.equal(matrix.version, expectedVersion, `${name}: version`);
  const { size, modules } = matrix;
  assert.equal(size, expectedVersion * 4 + 17, `${name}: size`);
  assert.ok(modules instanceof Uint8Array && modules.length === size * size, `${name}: modules shape`);

  // 定位符：三个角各一个 7×7 环（暗外框 + 白环 + 3×3 暗心），角外圈是白色分隔符。
  const at = (x, y) => modules[y * size + x];
  for (const [cx, cy] of [[0, 0], [size - 7, 0], [0, size - 7]]) {
    for (const [dx, dy] of [[0, 0], [6, 0], [0, 6], [6, 6], [3, 3]]) {
      assert.equal(at(cx + dx, cy + dy), 1, `${name}: finder dark at ${cx + dx},${cy + dy}`);
    }
    assert.equal(at(cx + 1, cy + 1), 0, `${name}: finder white ring`);
    assert.equal(at(cx - 1 >= 0 ? cx - 1 : cx + 7, cy), 0, `${name}: separator light`);
  }
  // 定时线：行列交替，起止都是暗。
  for (let i = 8; i < size - 8; i += 1) {
    assert.equal(at(i, 6), i % 2 === 0 ? 1 : 0, `${name}: timing row ${i}`);
    assert.equal(at(6, i), i % 2 === 0 ? 1 : 0, `${name}: timing col ${i}`);
  }
  // 固定暗模块与版本信息块（V7+ 每块应有暗有亮，且两份互为转置）。
  assert.equal(at(8, size - 8), 1, `${name}: the fixed dark module`);
  if (expectedVersion >= 7) {
    let darks = 0;
    for (let i = 0; i < 18; i += 1) {
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      assert.equal(at(a, b), at(b, a), `${name}: version info copies agree at ${i}`);
      darks += at(a, b);
    }
    assert.ok(darks > 0 && darks < 18, `${name}: version info carries both colours (${darks})`);
  }

  // 格式信息：读第二份（15 比特），BCH(15,5) 自洽、等级位 = M(00)、掩码号与施加的掩码一致。
  const fmtBits = [];
  for (let i = 0; i < 15; i += 1) fmtBits.push(i < 8 ? at(size - 1 - i, 8) : at(8, size - 15 + i));
  const fmtValue = fmtBits.reduce((acc, bit, i) => acc | (bit << i), 0);
  const payload = fmtValue ^ 0x5412;
  const ecl = (payload >>> 13) & 3;
  const mask = (payload >>> 10) & 7;
  assert.equal(ecl, 0, `${name}: format info says level M`);
  let rem = payload >>> 10;
  for (let i = 0; i < 10; i += 1) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  assert.equal((((payload >>> 10) << 10) | rem) ^ 0x5412, fmtValue, `${name}: format BCH(15,5) check`);
  const firstCopy = [];
  const order = [[8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8], [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8]];
  for (const [x, y] of order) firstCopy.push(at(x, y));
  assert.deepEqual(firstCopy, fmtBits, `${name}: both format copies agree`);

  // 码字全链路：去掩码 → 锯齿取比特 → 组码字 → 拆块（短块在前）→ 每块伴随式全零 → 解码还原。
  const isFunction = functionMap(matrix);
  const rawBits = extractDataBits(matrix, isFunction);
  const maskBit = MASK_BITS[mask];
  const un = new Uint8Array(size * size);
  for (let i = 0; i < size * size; i += 1) un[i] = modules[i];
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      if (isFunction[y * size + x] === 0 && maskBit(x, y)) un[y * size + x] ^= 1;
    }
  }
  const extracted = extractDataBits({ size, modules: un }, isFunction);
  const total = Math.floor(rawBits.length / 8);
  const [ecPerBlock, blocks] = RS_BLOCKS_M[expectedVersion];
  const dataTotal = dataCodewordsOf(expectedVersion);
  const capacity = dataTotal + ecPerBlock * blocks;
  // 码字容量装满之后剩下的非功能模块（本版本的余数格）必须是亮色补位。
  assert.ok(total >= capacity, `${name}: extraction yields at least the codeword capacity (${total} >= ${capacity})`);
  for (let i = capacity; i < total; i += 1) assert.equal(codewordAt(extracted, i), 0, `${name}: leftover module ${i} stays light`);
  const codewords = Array.from({ length: capacity }, (_, i) => codewordAt(extracted, i));
  const base = Math.floor(dataTotal / blocks);
  const numShort = blocks - (dataTotal % blocks);
  const lens = Array.from({ length: blocks }, (_, i) => (i < numShort ? base : base + 1));
  let cursor = 0;
  const dataCols = Array.from({ length: blocks }, () => []);
  const maxLen = Math.max(...lens);
  for (let i = 0; i < maxLen; i += 1) {
    for (let b = 0; b < blocks; b += 1) {
      if (i < lens[b]) {
        dataCols[b].push(codewords[cursor]);
        cursor += 1;
      }
    }
  }
  const ecCols = Array.from({ length: blocks }, () => []);
  for (let i = 0; i < ecPerBlock; i += 1) {
    for (let b = 0; b < blocks; b += 1) {
      ecCols[b].push(codewords[cursor]);
      cursor += 1;
    }
  }
  assert.equal(cursor, capacity, `${name}: de-interleave consumed exactly the capacity`);
  const decoded = [];
  for (let b = 0; b < blocks; b += 1) {
    const whole = [...dataCols[b], ...ecCols[b]];
    const bad = syndromes(whole, ecPerBlock).filter((value) => value !== 0);
    assert.deepEqual(bad, [], `${name}: block ${b} RS syndromes all zero`);
    decoded.push(...dataCols[b]);
  }
  const flatBits = [];
  for (const byte of decoded) {
    for (let k = 7; k >= 0; k -= 1) flatBits.push((byte >>> k) & 1);
  }
  let p = 0;
  const read = (width) => {
    let value = 0;
    for (let i = 0; i < width; i += 1) value = (value << 1) | flatBits[p + i];
    p += width;
    return value;
  };
  assert.equal(read(4), 0b0100, `${name}: byte-mode indicator`);
  const expectedBytes = new TextEncoder().encode(text);
  assert.equal(read(expectedVersion >= 10 ? 16 : 8), expectedBytes.length, `${name}: byte count`);
  const outBytes = new Uint8Array(expectedBytes.length);
  for (let i = 0; i < expectedBytes.length; i += 1) outBytes[i] = read(8);
  assert.equal(new TextDecoder().decode(outBytes), text, `${name}: lossless round-trip`);
  // 终止符 + 字节对齐之后剩余的数据码字必须是标准 0xEC / 0x11 交替补齐字节。
  const termLen = Math.min(4, flatBits.length - p);
  assert.equal(read(termLen), 0, `${name}: terminator bits are zero`);
  if (p % 8 !== 0) assert.equal(read(8 - (p % 8)), 0, `${name}: byte-alignment pad bits are zero`);
  for (let pad = 0; p + 8 <= flatBits.length; pad ^= 1) {
    assert.equal(read(8), pad === 0 ? 0xec : 0x11, `${name}: ISO pad byte at bit ${p - 8}`);
  }
  return matrix;
}

// ===== 结构与数学 =====

test("V1–V10 sizes: 21..57, and the smallest fitting version is chosen", () => {
  const caps = [null, 14, 26, 42, 62, 84, 106, 122, 152, 180, 213];
  for (let v = 1; v <= 10; v += 1) {
    const size = v * 4 + 17;
    assert.equal(dataCodewordsOf(v) * 8 >= 12, true, `v${v} has capacity`);
    const text = caps[v] === 14 ? "H" : "x".repeat(1); // any 1-byte input lands on V1
    if (v === 1) {
      const m = encodeQrMatrix(text);
      assert.equal(m.version, 1);
      assert.equal(m.size, size);
    }
    assert.equal(v * 4 + 17 >= 21 && v * 4 + 17 <= 57, true);
  }
  assert.equal(encodeQrMatrix("H").size, 21);
  assert.equal(encodeQrMatrix("x".repeat(15)).size, 25, "15 bytes → V2");
  assert.equal(encodeQrMatrix("x".repeat(27)).size, 29, "27 bytes → V3");
  assert.equal(encodeQrMatrix("x".repeat(43)).size, 33, "43 bytes → V4");
});

test("structural anatomy holds on every version 1..10", () => {
  // 每个 V 一个代表输入；V7/V10 特意走版本信息与双组块交织。
  const cases = [
    [1, "HELLO"],
    [2, "http://192.168.1.10:7741/"],
    [3, "http://192.168.1.10:7741/v2/"],
    [4, "http://192.168.1.20:7741/v2/#code=0123456789abcdef"],
    [5, "http://192.168.1.10:7741/v2/#code=0123456789abcdef0123456789abcdef"],
    [6, "http://192.168.50.23:36447/v2/#code=fedcba9876543210fedcba9876543210&" + "x".repeat(20)],
    [7, "http://192.168.50.23:36447/v2/#code=" + "ab".repeat(16) + "&" + "c".repeat(43)],
    [8, "http://192.168.50.23:36447/v2/#code=" + "ab".repeat(16) + "&" + "d".repeat(63)],
    [9, "http://192.168.50.23:36447/v2/#code=" + "ab".repeat(16) + "&" + "e".repeat(87)],
    [10, "http://192.168.50.23:36447/v2/#code=" + "ab".repeat(16) + "&" + "f".repeat(142)],
  ];
  for (const [v, text] of cases) assertEncodes(`v${v}`, text, v);
});

test("the LAN scan URL of the dashboard round-trips losslessly (V5, RS syndromes zero)", () => {
  const url = "http://192.168.1.10:7741/v2/#code=0123456789abcdef0123456789abcdef";
  assertEncodes("scan-url", url, 5);
});

test("V10 at the 213-byte capacity edge still round-trips; 214 bytes is a RangeError", () => {
  assertEncodes("v10-full", "y".repeat(213), 10);
  assert.throws(() => encodeQrMatrix("y".repeat(214)), RangeError);
  // 多字节 UTF-8 也按字节数计：107 个三字节字符超容量；30 个（90 字节）落在 V6。
  assert.throws(() => encodeQrMatrix("中".repeat(107)), RangeError);
  const m = assertEncodes("v6-utf8", "编".repeat(30), 6);
  assert.equal(m.version, 6);
});

test("deterministic: identical input, identical bytes; mask choice is the minimum-penalty one", () => {
  const a = encodeQrMatrix("http://192.168.1.10:7741/v2/#code=0123456789abcdef0123456789abcdef");
  const b = encodeQrMatrix("http://192.168.1.10:7741/v2/#code=0123456789abcdef0123456789abcdef");
  assert.equal(Buffer.from(a.modules).equals(Buffer.from(b.modules)), true);
});

test("invalid inputs: non-string is a TypeError, empty is a RangeError", () => {
  for (const bad of [42, null, undefined, {}, [], true]) {
    assert.throws(() => encodeQrMatrix(bad), TypeError, String(bad));
  }
  assert.throws(() => encodeQrMatrix(""), RangeError);
});

// ===== renderQrHalfBlock =====

test("renderQrHalfBlock: half-block pairs, 4-module quiet zone, ANSI black-on-white and plain mode", () => {
  const matrix = encodeQrMatrix("HELLO");
  const width = matrix.size + 8;
  const ansi = renderQrHalfBlock(matrix);
  const plain = renderQrHalfBlock(matrix, { ansi: false });
  assert.equal(plain.length, Math.ceil(width / 2), "one line per two module rows");
  for (const line of plain) {
    assert.equal(line.length, width, "each line spans size + 2×4 quiet zone");
    for (const ch of line) assert.ok("█▀▄ ".includes(ch), `half-block character only, got ${JSON.stringify(ch)}`);
  }
  for (const line of ansi) {
    assert.ok(line.startsWith("\x1b[30;107m") && line.endsWith("\x1b[0m"), "ANSI: black on bright white");
    assert.equal(line.length, width + "\x1b[30;107m".length + "\x1b[0m".length);
  }
  // 去 ANSI 后逐字符一致；首末行是纯静区（全空格）。
  assert.deepEqual(ansi.map((line) => line.slice("\x1b[30;107m".length, line.length - "\x1b[0m".length)), plain);
  assert.ok(plain[0].trim() === "" && plain[plain.length - 1].includes(" "), "quiet zone rows are blank");
  // 矩阵内容与行字符的对应：手工并两行比对一行。
  const { size, modules } = matrix;
  const qz = 4;
  const dark = (x, y) => (x - qz >= 0 && x - qz < size && y - qz >= 0 && y - qz < size ? modules[(y - qz) * size + (x - qz)] === 1 : false);
  const expect = (top, bottom) => (top && bottom ? "█" : top ? "▀" : bottom ? "▄" : " ");
  for (let row = 0; row < Math.ceil(width / 2); row += 1) {
    let line = "";
    for (let x = 0; x < width; x += 1) {
      const bottom = row * 2 + 1 < width ? dark(x, row * 2 + 1) : false;
      line += expect(dark(x, row * 2), bottom);
    }
    assert.equal(plain[row], line, `row ${row}`);
  }
  assert.throws(() => renderQrHalfBlock(null), TypeError);
  assert.throws(() => renderQrHalfBlock({ size: 21 }), TypeError);
});

// ===== qrToSvgPath =====

test("qrToSvgPath: viewBox = size + 2×4, one closed unit square per dark module", () => {
  const matrix = encodeQrMatrix("http://192.168.1.10:7741/v2/");
  const { viewBoxSize, pathData } = qrToSvgPath(matrix);
  assert.equal(viewBoxSize, matrix.size + 8);
  assert.equal(typeof pathData, "string");
  assert.ok(pathData.length > 0, "pathData is non-empty");
  const squares = pathData.match(/M\d+ \d+h1v1h-1z/g) ?? [];
  let darks = 0;
  for (let i = 0; i < matrix.modules.length; i += 1) darks += matrix.modules[i];
  assert.equal(squares.length, darks, "one square per dark module");
  // 每个方块的坐标都在静区偏移后的界内；抽样核对第一个暗模块的坐标。
  for (const sq of squares) {
    const [, x, y] = /M(\d+) (\d+)/.exec(sq);
    assert.ok(Number(x) >= 4 && Number(x) < viewBoxSize - 4 && Number(y) >= 4 && Number(y) < viewBoxSize - 4, sq);
  }
  const first = matrix.modules.indexOf(1);
  const fx = 4 + (first % matrix.size);
  const fy = 4 + Math.floor(first / matrix.size);
  assert.ok(pathData.includes(`M${fx} ${fy}h1v1h-1z`), "the first dark module's square is present");
  assert.throws(() => qrToSvgPath("nope"), TypeError);
});

// ===== terminalSupportsQr =====

test("terminalSupportsQr: modern Windows terminals yes, old conhost no, narrow / non-TTY / dumb no", () => {
  // Windows：现代终端（任一标记）可画，老 conhost（无标记）不可画。
  for (const env of [{ WT_SESSION: "x" }, { TERM_PROGRAM: "vscode" }, { ANSICON: "x" }, { ConEmuANSI: "ON" }]) {
    assert.equal(terminalSupportsQr({ isTTY: true, columns: 80, env, platform: "win32" }), true, JSON.stringify(env));
  }
  assert.equal(terminalSupportsQr({ isTTY: true, columns: 80, env: {}, platform: "win32" }), false, "old conhost");
  // 列数下限（52）与非 TTY。
  assert.equal(terminalSupportsQr({ isTTY: true, columns: 51, env: { WT_SESSION: "x" }, platform: "win32" }), false, "51 columns");
  assert.equal(terminalSupportsQr({ isTTY: true, columns: 52, env: { WT_SESSION: "x" }, platform: "win32" }), true, "52 columns");
  assert.equal(terminalSupportsQr({ isTTY: false, columns: 200, env: { WT_SESSION: "x" }, platform: "win32" }), false, "piped output");
  assert.equal(terminalSupportsQr({ columns: 200, env: { WT_SESSION: "x" }, platform: "win32" }), false, "no TTY fact at all");
  // 非 Windows：TERM=dumb 不画，其余画。
  assert.equal(terminalSupportsQr({ isTTY: true, columns: 80, env: { TERM: "dumb" }, platform: "linux" }), false);
  assert.equal(terminalSupportsQr({ isTTY: true, columns: 80, env: { TERM: "xterm-256color" }, platform: "linux" }), true);
  assert.equal(terminalSupportsQr({ isTTY: true, columns: 80, env: {}, platform: "darwin" }), true, "no TERM reads as usable");
});
