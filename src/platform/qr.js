// src/platform/qr.js
//
// 二维码批（局域网第 2 批）：零依赖的 QR Code（ISO/IEC 18004）编码器，单源同时服务
// 两端——Node CLI 终端半高方块渲染与浏览器看板的 SVG 码点渲染都从这里出矩阵：
//   - src/commands/dashboard.js 在启动/重启时打印扫码直达链接的二维码；
//   - src/ownerDashboardServer.js 把本文件原样挂在 /v2/qr.js 给页面用。
//
// 因此本模块**禁止 import 任何东西**（没有 node:*、没有第三方包、没有同层模块），
// 只用标准 ES module + Uint8Array + TextEncoder，Node 与浏览器原样加载同一份字节。
//
// 实现口径（完全按 ISO/IEC 18004）：
//   - Byte 模式 UTF-8，纠错等级 M（medium），Version 1–10（21×21 … 57×57）；
//     Version 10-M 最多承载 213 字节，覆盖局域网扫码地址
//     （http 协议 + <ip>:<port> + /v2/ + #code=<32hex> 一次性票据）。
//   - GF(256)（0x11d）Reed-Solomon 纠错、V5 起的双组块结构（短块在前）与码字交织、
//     补齐字节 0xEC/0x11 交替、终止符最多 4 比特；V10 的字节计数指示符是 16 比特。
//   - 三个定位符 + 分隔符、V2–V10 校正符（对齐位置 6 / step 公式）、定时线、
//     固定暗模块 (8, size-8)、V7–V10 的 18 比特版本信息（BCH(18,6)）。
//   - 全部 8 种掩码按 ISO 惩罚分（N1 同色连续、N2 2×2 同色、N3 定位符形状、
//     N4 深浅比例）取最低者，写入 15 比特格式信息（BCH(15,5) ⊕ 0x5412）。
//
// RS 块结构与对齐坐标按 ISO 18004 表（short blocks 在前：块 i 的数据码字数 =
// base + (i < numShort ? 0 : 1)，与通行实现一致，解码器按版本表重排）。

const VERSION_MIN = 1;
const VERSION_MAX = 10;
// 纠错等级 M 在格式信息里的 2 比特值（L=1, M=0, Q=3, H=2）。
const FORMAT_BITS_M = 0;
// 终端半高方块渲染需要的最小列数（21×21 起码得画下 29 列，52 是经验下限）。
const MIN_QR_COLUMNS = 52;
// SVG / 终端渲染的缺省静区（模块数）。
const QUIET_ZONE_DEFAULT = 4;

// 纠错等级 M：每个 RS 块的纠错码字数与块数（index = version；0 号位空）。
const RS_BLOCKS_M = Object.freeze([
  null, // 0 unused
  [10, 1], [16, 1], [26, 1], [18, 2], [24, 2], [16, 4], [18, 4], [22, 4], [22, 5], [26, 5],
]);

// ===== GF(256)，多项式 0x11d =====

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i += 1) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if ((x & 0x100) !== 0) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i += 1) GF_EXP[i] = GF_EXP[i - 255];
})();

const gfMul = (a, b) => (a === 0 || b === 0 ? 0 : GF_EXP[GF_LOG[a] + GF_LOG[b]]);

// RS 生成多项式按度数缓存（1 = 最高次系数；gen[0] 恒为 1）。
const GENERATORS = new Map();
function generatorPoly(degree) {
  if (GENERATORS.has(degree)) return GENERATORS.get(degree);
  let poly = [1];
  for (let i = 0; i < degree; i += 1) {
    const next = new Array(poly.length + 1).fill(0);
    for (let j = 0; j < poly.length; j += 1) {
      next[j] ^= poly[j]; // × x
      next[j + 1] ^= gfMul(poly[j], GF_EXP[i]); // × (x + α^i) 的常数项
    }
    poly = next;
  }
  GENERATORS.set(degree, poly);
  return poly;
}

/** 一块数据码字的 RS 纠错码字（degree 个；多项式除法余数）。 */
function rsRemainder(data, degree) {
  const gen = generatorPoly(degree);
  const buf = new Uint8Array(data.length + degree);
  buf.set(data);
  for (let i = 0; i < data.length; i += 1) {
    const factor = buf[i];
    if (factor === 0) continue;
    for (let j = 1; j < gen.length; j += 1) buf[i + j] ^= gfMul(gen[j], factor);
  }
  return buf.slice(data.length);
}

// ===== 版本容量 =====

/** 一个版本的原始数据模块数（ISO 公式：总格 − 功能图形占用）。 */
function rawDataModules(version) {
  const size = version * 4 + 17;
  let result = size * size - 8 * 8 * 3 - (15 * 2 + 1) - (size - 16) * 2;
  if (version >= 2) {
    const numAlign = Math.floor(version / 7) + 2;
    result -= (numAlign - 1) * (numAlign - 1) * 25;
    result -= (numAlign - 2) * 2 * 20;
    if (version >= 7) result -= 6 * 3 * 2;
  }
  return result;
}

/** 一个版本在纠错等级 M 下的数据码字数。 */
function dataCodewords(version) {
  const [ecPerBlock, blocks] = RS_BLOCKS_M[version];
  return Math.floor(rawDataModules(version) / 8) - ecPerBlock * blocks;
}

// ===== 位流：数据 → 码字 =====

function buildCodewords(text, version) {
  const bytes = new TextEncoder().encode(text);
  const totalDataCw = dataCodewords(version);
  const capacityBits = totalDataCw * 8;
  const countBits = version >= 10 ? 16 : 8;
  if (4 + countBits + bytes.length * 8 > capacityBits) return null; // 放不下：换更大的版本

  const bits = [];
  const push = (value, width) => {
    for (let i = width - 1; i >= 0; i -= 1) bits.push((value >>> i) & 1);
  };
  push(0b0100, 4); // Byte 模式指示符
  push(bytes.length, countBits);
  for (const byte of bytes) push(byte, 8);
  push(0, Math.min(4, capacityBits - bits.length)); // 终止符（最多 4 比特，放不下就截断）
  while (bits.length % 8 !== 0) bits.push(0); // 补齐到字节边界
  // 补齐字节：0xEC / 0x11 交替（每字节 8 比特）
  for (let pad = 0; bits.length < capacityBits; pad ^= 1) push(pad === 0 ? 0xec : 0x11, 8);

  const data = new Uint8Array(totalDataCw);
  for (let i = 0; i < totalDataCw; i += 1) {
    let byte = 0;
    for (let b = 0; b < 8; b += 1) byte = (byte << 1) | bits[i * 8 + b];
    data[i] = byte;
  }
  return data;
}

/** RS 块拆分（短块在前）+ 纠错 + 码字交织，返回最终码字序列。 */
function interleave(data, version) {
  const [ecPerBlock, blocks] = RS_BLOCKS_M[version];
  if (blocks === 1) {
    return Uint8Array.from([...data, ...rsRemainder(data, ecPerBlock)]);
  }
  const base = Math.floor(data.length / blocks);
  const numShort = blocks - (data.length % blocks);
  const parts = [];
  let at = 0;
  for (let i = 0; i < blocks; i += 1) {
    const length = i < numShort ? base : base + 1;
    const block = data.slice(at, at + length);
    at += length;
    parts.push({ data: block, ec: rsRemainder(block, ecPerBlock) });
  }
  const out = [];
  const maxData = Math.max(...parts.map((p) => p.data.length));
  for (let i = 0; i < maxData; i += 1) {
    for (const part of parts) if (i < part.data.length) out.push(part.data[i]);
  }
  for (let i = 0; i < ecPerBlock; i += 1) {
    for (const part of parts) out.push(part.ec[i]);
  }
  return Uint8Array.from(out);
}

// ===== 矩阵：功能图形 =====

const bitAt = (bytes, index) => (bytes[index >>> 3] >>> (7 - (index & 7))) & 1;

function alignmentPositions(version, size) {
  if (version === 1) return [];
  const numAlign = Math.floor(version / 7) + 2;
  const step = Math.floor((version * 8 + numAlign * 3 + 5) / (numAlign * 4 - 4)) * 2;
  const positions = [];
  for (let pos = size - 7; positions.length === 0 || pos > 6; pos -= step) positions.push(pos);
  positions.reverse(); // 与通行实现一致：从 6 开始升序
  return positions;
}

function drawFunctionPatterns(version, size, modules, isFunction) {
  const set = (x, y, dark) => {
    modules[y * size + x] = dark ? 1 : 0;
    isFunction[y * size + x] = 1;
  };
  // 定位符 + 分隔符（8×8 区域一次画完；越界部分跳过）
  for (const [cx, cy] of [[0, 0], [size - 7, 0], [0, size - 7]]) {
    for (let dy = -1; dy <= 7; dy += 1) {
      for (let dx = -1; dx <= 7; dx += 1) {
        const x = cx + dx;
        const y = cy + dy;
        if (x < 0 || x >= size || y < 0 || y >= size) continue;
        const dark = (dx >= 0 && dx <= 6 && (dy === 0 || dy === 6))
          || (dy >= 0 && dy <= 6 && (dx === 0 || dx === 6))
          || (dx >= 2 && dx <= 4 && dy >= 2 && dy <= 4);
        set(x, y, dark);
      }
    }
  }
  // 定时线
  for (let i = 8; i < size - 8; i += 1) {
    if (isFunction[6 * size + i] === 0) set(i, 6, i % 2 === 0);
    if (isFunction[i * size + 6] === 0) set(6, i, i % 2 === 0);
  }
  // 校正符（跳过与定位符重叠的三个角）
  const coords = alignmentPositions(version, size);
  for (const cy of coords) {
    for (const cx of coords) {
      if (isFunction[cy * size + cx] === 1) continue;
      for (let dy = -2; dy <= 2; dy += 1) {
        for (let dx = -2; dx <= 2; dx += 1) {
          set(cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
        }
      }
    }
  }
  // 格式信息先按占位画一遍（功能标记落位；正式值等掩码定了再重画）
  drawFormatBits(size, modules, isFunction, 0);
  // V7–V10 的版本信息
  if (version >= 7) {
    let rem = version;
    for (let i = 0; i < 12; i += 1) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
    const bits = (version << 12) | rem;
    for (let i = 0; i < 18; i += 1) {
      const dark = ((bits >>> i) & 1) === 1;
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      set(a, b, dark); // 左下块
      set(b, a, dark); // 右上块
    }
  }
}

/** 15 比特格式信息（BCH(15,5)，纠错等级 M + 掩码号，异或 0x5412）。 */
function formatBitsOf(mask) {
  const data = (FORMAT_BITS_M << 3) | mask;
  let rem = data;
  for (let i = 0; i < 10; i += 1) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  return ((data << 10) | rem) ^ 0x5412;
}

function drawFormatBits(size, modules, isFunction, mask) {
  const set = (x, y, dark) => {
    modules[y * size + x] = dark ? 1 : 0;
    isFunction[y * size + x] = 1;
  };
  const bits = formatBitsOf(mask);
  const bit = (i) => ((bits >>> i) & 1) === 1;
  for (let i = 0; i < 6; i += 1) set(8, i, bit(i));
  set(8, 7, bit(6));
  set(8, 8, bit(7));
  set(7, 8, bit(8));
  for (let i = 9; i < 15; i += 1) set(14 - i, 8, bit(i));
  for (let i = 0; i < 8; i += 1) set(size - 1 - i, 8, bit(i));
  for (let i = 8; i < 15; i += 1) set(8, size - 15 + i, bit(i));
  set(8, size - 8, true); // 固定暗模块
}

// ===== 矩阵：数据放置与掩码 =====

function drawCodewords(size, modules, isFunction, codewords) {
  const totalBits = codewords.length * 8;
  let bitIndex = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert += 1) {
      for (let j = 0; j < 2; j += 1) {
        const x = right - j;
        const upward = ((right + 1) & 2) === 0;
        const y = upward ? size - 1 - vert : vert;
        if (isFunction[y * size + x] === 0 && bitIndex < totalBits) {
          modules[y * size + x] = bitAt(codewords, bitIndex);
          bitIndex += 1;
        }
      }
    }
  }
}

function maskBit(mask, x, y) {
  switch (mask) {
    case 0: return (x + y) % 2 === 0;
    case 1: return y % 2 === 0;
    case 2: return x % 3 === 0;
    case 3: return (x + y) % 3 === 0;
    case 4: return (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0;
    case 5: return ((x * y) % 2) + ((x * y) % 3) === 0;
    case 6: return (((x * y) % 2) + ((x * y) % 3)) % 2 === 0;
    default: return (((x + y) % 2) + ((x * y) % 3)) % 2 === 0;
  }
}

function applyMask(size, modules, isFunction, mask) {
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      if (isFunction[y * size + x] === 0 && maskBit(mask, x, y)) modules[y * size + x] ^= 1;
    }
  }
}

/** ISO 惩罚分（N1 连续 / N2 2×2 / N3 定位符形状 / N4 深浅比例）。 */
function penaltyScore(size, modules) {
  let score = 0;
  const at = (x, y) => modules[y * size + x];
  // N1：同行 / 同列 ≥ 5 的同色连续（3 + 超出 5 的每个模块）
  for (let y = 0; y < size; y += 1) {
    let run = 1;
    for (let x = 1; x < size; x += 1) {
      if (at(x, y) === at(x - 1, y)) {
        run += 1;
        if (x === size - 1 && run >= 5) score += 3 + (run - 5);
      } else {
        if (run >= 5) score += 3 + (run - 5);
        run = 1;
      }
    }
  }
  for (let x = 0; x < size; x += 1) {
    let run = 1;
    for (let y = 1; y < size; y += 1) {
      if (at(x, y) === at(x, y - 1)) {
        run += 1;
        if (y === size - 1 && run >= 5) score += 3 + (run - 5);
      } else {
        if (run >= 5) score += 3 + (run - 5);
        run = 1;
      }
    }
  }
  // N2：每个 2×2 同色块 +3
  for (let y = 0; y < size - 1; y += 1) {
    for (let x = 0; x < size - 1; x += 1) {
      const color = at(x, y);
      if (at(x + 1, y) === color && at(x, y + 1) === color && at(x + 1, y + 1) === color) score += 3;
    }
  }
  // N3：1:1:3:1:1 定位符形状（前后各 4 亮模块；出界按亮算），每处 +40
  const pattern = [1, 0, 1, 1, 1, 0, 1];
  const likeFinder = (get, i, limit) => {
    for (let k = 0; k < 7; k += 1) {
      if (get(i + k) !== pattern[k]) return false;
    }
    const left = i === 0 ? 0 : get(i - 1);
    const right = i + 7 >= limit ? 0 : get(i + 7);
    return left === 0 && right === 0;
  };
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x + 7 <= size; x += 1) {
      if (likeFinder((i) => at(i, y), x, size)) score += 40;
    }
  }
  for (let x = 0; x < size; x += 1) {
    for (let y = 0; y + 7 <= size; y += 1) {
      if (likeFinder((i) => at(x, i), y, size)) score += 40;
    }
  }
  // N4：深色比例偏离 50%（45%–55% 之外每 5% 一档 +10）
  let dark = 0;
  for (let i = 0; i < size * size; i += 1) dark += modules[i];
  const total = size * size;
  const k = Math.floor((Math.abs(dark * 20 - total * 10) + total - 1) / total) - 1;
  score += k * 10;
  return score;
}

// ===== 导出：编码 =====

/**
 * 把一段文本编码成二维码矩阵。返回 `{ version, size, modules }`：modules 是长度
 * size*size 的 Uint8Array（1 = 暗模块，0 = 亮模块），行优先。空串、非字符串、
 * 超出 Version 10-M 容量分别抛 TypeError / RangeError。
 */
export function encodeQrMatrix(text) {
  if (typeof text !== "string") throw new TypeError("qr: a string is required");
  if (text.length === 0) throw new RangeError("qr: an empty string cannot be encoded");
  let version = 0;
  for (let v = VERSION_MIN; v <= VERSION_MAX; v += 1) {
    if (buildCodewords(text, v) !== null) {
      version = v;
      break;
    }
  }
  if (version === 0) throw new RangeError("qr: input exceeds the version 10 medium capacity");
  const codewords = buildCodewords(text, version);
  const interleaved = interleave(codewords, version);
  const size = version * 4 + 17;
  const modules = new Uint8Array(size * size);
  const isFunction = new Uint8Array(size * size);
  drawFunctionPatterns(version, size, modules, isFunction);
  drawCodewords(size, modules, isFunction, interleaved);
  // 全部 8 种掩码：取惩罚分最低的（平手取掩码号小的，保证结果确定）。
  let best = -1;
  let bestScore = Infinity;
  const masked = new Uint8Array(size * size);
  for (let mask = 0; mask < 8; mask += 1) {
    masked.set(modules);
    applyMask(size, masked, isFunction, mask);
    drawFormatBits(size, masked, isFunction, mask);
    const score = penaltyScore(size, masked);
    if (score < bestScore) {
      bestScore = score;
      best = mask;
    }
  }
  masked.set(modules);
  applyMask(size, masked, isFunction, best);
  drawFormatBits(size, masked, isFunction, best);
  return { version, size, modules: masked };
}

// ===== 导出：终端半高方块渲染 =====

/**
 * 矩阵 → 终端行（Unicode 半高方块：每两行并成一行）。外围带 quietZone 圈静区，
 * ansi: true 时每行包 `\x1b[30;107m…\x1b[0m`（显式黑字白底，暗色终端也稳定可扫）。
 * 行数组长度 = ceil((size + 2*quietZone) / 2)。
 */
export function renderQrHalfBlock(matrix, { quietZone = QUIET_ZONE_DEFAULT, ansi = true } = {}) {
  if (matrix === null || typeof matrix !== "object" || !(matrix.modules instanceof Uint8Array) || !Number.isInteger(matrix.size)) {
    throw new TypeError("qr: a matrix from encodeQrMatrix is required");
  }
  const { size, modules } = matrix;
  const qz = Number.isInteger(quietZone) && quietZone >= 0 ? quietZone : QUIET_ZONE_DEFAULT;
  const dark = (x, y) => {
    const rx = x - qz;
    const ry = y - qz;
    if (rx < 0 || rx >= size || ry < 0 || ry >= size) return false; // 静区永远亮
    return modules[ry * size + rx] === 1;
  };
  const height = size + qz * 2;
  const lines = [];
  for (let y = 0; y < height; y += 2) {
    let line = "";
    for (let x = 0; x < height; x += 1) {
      const top = dark(x, y);
      const bottom = y + 1 < height ? dark(x, y + 1) : false;
      line += top && bottom ? "█" : top ? "▀" : bottom ? "▄" : " ";
    }
    lines.push(ansi ? `\x1b[30;107m${line}\x1b[0m` : line);
  }
  return lines;
}

// ===== 导出：SVG 码点路径 =====

/**
 * 矩阵 → 浏览器 SVG。返回 `{ viewBoxSize, pathData }`：viewBoxSize = size + 2*quietZone
 * （调用方画一个 `<rect width=height=viewBoxSize fill="#ffffff"/>` 白底，再画一个
 * `<path d=pathData fill="#000000"/>` 黑色码点，矢量零模糊）。
 */
export function qrToSvgPath(matrix, { quietZone = QUIET_ZONE_DEFAULT } = {}) {
  if (matrix === null || typeof matrix !== "object" || !(matrix.modules instanceof Uint8Array) || !Number.isInteger(matrix.size)) {
    throw new TypeError("qr: a matrix from encodeQrMatrix is required");
  }
  const { size, modules } = matrix;
  const qz = Number.isInteger(quietZone) && quietZone >= 0 ? quietZone : QUIET_ZONE_DEFAULT;
  const parts = [];
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      if (modules[y * size + x] === 1) parts.push(`M${x + qz} ${y + qz}h1v1h-1z`);
    }
  }
  return { viewBoxSize: size + qz * 2, pathData: parts.join("") };
}

// ===== 导出：终端能力判断 =====

/**
 * 当前终端是否适合打印半高方块二维码。需要：真 TTY、列数充足（≥ 52）、
 * Windows 上的现代终端（WT_SESSION / TERM_PROGRAM / ANSICON / ConEmuANSI——避开
 * 老 conhost 的字体撕裂）、非 Windows 上 TERM 不是 dumb。platform / env 缺省时
 * 读 process.platform / process.env（调用方也可以注入以便测试）。
 */
export function terminalSupportsQr({ isTTY, columns, env, platform } = {}) {
  if (isTTY !== true) return false;
  if (typeof columns !== "number" || !Number.isFinite(columns) || columns < MIN_QR_COLUMNS) return false;
  const system = platform ?? (typeof process === "object" && process !== null ? process.platform : undefined);
  const environ = env ?? (typeof process === "object" && process !== null && typeof process.env === "object" ? process.env : {});
  if (system === "win32") {
    return environ.WT_SESSION !== undefined || environ.TERM_PROGRAM !== undefined
      || environ.ANSICON !== undefined || environ.ConEmuANSI !== undefined;
  }
  return environ.TERM !== "dumb";
}
