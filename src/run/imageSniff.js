// src/run/imageSniff.js
//
// 图片字节的类型与宽高判定：看板取图接口（application/ownerArtifact.js）与生图产出清单
// （run/runOutputs.js）共用这一份。类型按文件结构判，不看扩展名、也不只看前缀：只许 png
// （签名后紧跟长度 13 的 IHDR）、jpeg（FF D8 之后是合法标记段）、webp（RIFF 长度 = 文件长度
// − 8，首块 VP8 / VP8L / VP8X），其余（含 SVG、只有签名前缀的伪装文本）一律不认。
// 不解码像素——这是"字节确实长得像这种图片"的门，不是图片校验器。零相对出边。

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/** PNG 最短形状：签名 8 + IHDR 块（长度 4 + 类型 4 + 数据 13 + CRC 4）。 */
const PNG_MIN_BYTES = PNG_MAGIC.length + 4 + 4 + 13 + 4;
const PNG_IHDR_DATA_BYTES = 13;
const WEBP_FIRST_CHUNKS = Object.freeze(["VP8 ", "VP8L", "VP8X"]);

// PNG：签名之后必须紧跟长度为 13 的 IHDR 块。
function isPng(buf) {
  return buf.length >= PNG_MIN_BYTES
    && buf.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC)
    && buf.readUInt32BE(8) === PNG_IHDR_DATA_BYTES
    && buf.toString("latin1", 12, 16) === "IHDR";
}

// JPEG：FF D8 之后必须是合法的标记段——FF + 带段的标记码（C0–FE，去掉 C8 与无段的 RSTn / SOI /
// EOI）+ 不越过文件末尾的段长（段长含它自己的 2 字节）。
function isJpeg(buf) {
  if (buf.length < 6 || buf[0] !== 0xff || buf[1] !== 0xd8 || buf[2] !== 0xff) return false;
  const marker = buf[3];
  if (marker < 0xc0 || marker > 0xfe || marker === 0xc8 || (marker >= 0xd0 && marker <= 0xd9)) return false;
  const length = buf.readUInt16BE(4);
  return length >= 2 && 4 + length <= buf.length;
}

// WebP：RIFF 声明的长度 = 文件长度 − 8；偏移 12 处的首块是 VP8 / VP8L / VP8X 且块长不越界。
function isWebp(buf) {
  if (buf.length < 20 || buf.toString("latin1", 0, 4) !== "RIFF" || buf.toString("latin1", 8, 12) !== "WEBP") return false;
  if (buf.readUInt32LE(4) !== buf.length - 8) return false;
  return WEBP_FIRST_CHUNKS.includes(buf.toString("latin1", 12, 16)) && 20 + buf.readUInt32LE(16) <= buf.length;
}

function asBuffer(bytes) {
  return bytes instanceof Uint8Array ? Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength) : null;
}

/**
 * 文件结构 → 放行的内容类型；不认识 → null。
 *
 * @param {Buffer|Uint8Array} bytes
 * @returns {string|null}
 */
export function sniffImageContentType(bytes) {
  const buf = asBuffer(bytes);
  if (buf === null) return null;
  if (isPng(buf)) return "image/png";
  if (isJpeg(buf)) return "image/jpeg";
  if (isWebp(buf)) return "image/webp";
  return null;
}

// JPEG 的 SOF 标记（带宽高的帧头）：C0–CF 去掉 C4（DHT）、C8（JPG）、CC（DAC）。
function isJpegSof(marker) {
  return marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
}

// 沿标记段走到第一个 SOF：精度 1 字节 + 高 2 + 宽 2（均大端）。段长越界或标记不合法就读不到。
function jpegSize(buf) {
  let pos = 2;
  while (pos + 4 <= buf.length) {
    if (buf[pos] !== 0xff) return null;
    const marker = buf[pos + 1];
    if (marker === 0xff) { pos += 1; continue; } // 填充字节
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { pos += 2; continue; } // 无段
    if (marker === 0xd9 || marker === 0xda) return null; // EOI / SOS：此前没有帧头
    const length = buf.readUInt16BE(pos + 2);
    if (length < 2 || pos + 2 + length > buf.length) return null;
    if (isJpegSof(marker)) {
      if (length < 7) return null;
      return { width: buf.readUInt16BE(pos + 7), height: buf.readUInt16BE(pos + 5) };
    }
    pos += 2 + length;
  }
  return null;
}

// WebP：VP8（有损，14 位宽高）、VP8L（无损，14 位减一）、VP8X（扩展，24 位减一）。
function webpSize(buf) {
  const chunk = buf.toString("latin1", 12, 16);
  if (chunk === "VP8 ") {
    if (buf.length < 30 || buf[23] !== 0x9d || buf[24] !== 0x01 || buf[25] !== 0x2a) return null;
    return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
  }
  if (chunk === "VP8L") {
    if (buf.length < 25 || buf[20] !== 0x2f) return null;
    const bits = buf.readUInt32LE(21);
    return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
  }
  if (chunk === "VP8X") {
    if (buf.length < 30) return null;
    return { width: buf.readUIntLE(24, 3) + 1, height: buf.readUIntLE(27, 3) + 1 };
  }
  return null;
}

/**
 * 已通过 sniffImageContentType 的图片字节 → { width, height }（像素，正整数）；读不到 → null。
 * 只读文件头里的帧头字段，不解码像素。
 *
 * @param {Buffer|Uint8Array} bytes
 * @param {string} contentType — sniffImageContentType 的结果
 * @returns {{width: number, height: number}|null}
 */
export function readImageDimensions(bytes, contentType) {
  const buf = asBuffer(bytes);
  if (buf === null) return null;
  let size = null;
  if (contentType === "image/png" && isPng(buf)) size = { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  else if (contentType === "image/jpeg" && isJpeg(buf)) size = jpegSize(buf);
  else if (contentType === "image/webp" && isWebp(buf)) size = webpSize(buf);
  return size !== null && size.width > 0 && size.height > 0 ? size : null;
}
