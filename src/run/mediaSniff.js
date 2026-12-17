// src/run/mediaSniff.js
//
// 生成产出的媒体文件类型登记表与按文件头识别（图片额外读宽高）：产出清单
// （run/runOutputs.js）与看板取图接口（application/ownerArtifact.js）共用这一份。
//
// 登记表每项：{ kind, mime, ext, sniff, maxBytes }
//   - 图片（8 MB）：png / jpeg / webp（结构校验与宽高读法不变，只读帧头，不解码像素）
//   - 视频（512 MB）：mp4 / mov（ftyp 盒子按品牌区分 MIME）/ webm（EBML DocType=webm）
//   - 音频（64 MB）：mp3（ID3v2 或 MPEG 帧同步）/ wav / ogg / flac / m4a
//
// 判别局限（按文件头字节 + 文件总长 stat.size 判型，不解码音视频轨、零第三方依赖）：
//   - 纯音频的 mp4/webm 容器与 3gp（ftyp 含 mp4/iso 品牌时）会按容器头判成视频；
//   - ftyp 兼容品牌兜底可能收进同样基于 ISO BMFF 且声明 isom/iso2 等兼容品牌的 CR3 / AVIF 序列；
//   - `ftyp` 盒子或 `wav` 中前置非 `fmt ` 块跨出 64 KB 文件头窗口时按 fail-closed 拒收（不继续续扫），`wav` 在 `fmt ` 之后跨窗口的块头不再检查；
//   - 只有合法 ID3v2 标签而标签后无字节的文件（tagSize > 0 且紧邻 EOF）会判成 audio/mpeg（mp3）；若标签后仍有字节则必须在标签后校验 MPEG 帧同步（跨窗口由调用方按偏移补读）；
//   - 流式写出且 RIFF 头总长未填（或与 stat.size - 8 不一致）的 wav 会被拒收。
//
// 零第三方依赖、零相对出边（纯 Buffer 判定）。

/** 判型与读取图片宽高时最多读取的文件头字节数（64 KB：覆盖所有登记格式首部与 max 65 KB Ogg 首页）。 */
export const MEDIA_SNIFF_HEADER_BYTES = 64 * 1024;
/** 跨窗口 ID3v2 标签之后补读校验 MPEG 帧同步的字节窗（覆盖 16 B 填充 + 两帧最大 MPEG 帧）。 */
export const MEDIA_AUDIO_ID3_TAIL_BYTES = 4096;

/** 各类单文件字节上限（图片 8 MB 与看板取图接口一致，音频 64 MB，视频 512 MB）。 */
export const MEDIA_IMAGE_MAX_FILE_BYTES = 8 * 1024 * 1024;
export const MEDIA_AUDIO_MAX_FILE_BYTES = 64 * 1024 * 1024;
export const MEDIA_VIDEO_MAX_FILE_BYTES = 512 * 1024 * 1024;

/** 每运行收集的产出个数与总字节上限。 */
export const MEDIA_MAX_RUN_FILES = 16;
export const MEDIA_MAX_RUN_TOTAL_BYTES = 1024 * 1024 * 1024;

// ===== 图片识别与宽高读取 =====

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/** PNG 最短形状：签名 8 + IHDR 块（长度 4 + 类型 4 + 数据 13 + CRC 4）。 */
const PNG_MIN_BYTES = PNG_MAGIC.length + 4 + 4 + 13 + 4;
const PNG_IHDR_DATA_BYTES = 13;
const WEBP_FIRST_CHUNKS = Object.freeze(["VP8 ", "VP8L", "VP8X"]);

// PNG：签名之后必须紧跟长度为 13 的 IHDR 块。
function isPng(buf, totalBytes = buf.length) {
  return totalBytes >= PNG_MIN_BYTES
    && buf.length >= PNG_MIN_BYTES
    && buf.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC)
    && buf.readUInt32BE(8) === PNG_IHDR_DATA_BYTES
    && buf.toString("latin1", 12, 16) === "IHDR";
}

// JPEG：FF D8 之后必须是合法的标记段——FF + 带段的标记码（C0–FE，去掉 C8 与无段的 RSTn / SOI /
// EOI）+ 不越过文件末尾的段长（段长含它自己的 2 字节）。
function isJpeg(buf, totalBytes = buf.length) {
  if (totalBytes < 6 || buf.length < 6 || buf[0] !== 0xff || buf[1] !== 0xd8 || buf[2] !== 0xff) return false;
  const marker = buf[3];
  if (marker < 0xc0 || marker > 0xfe || marker === 0xc8 || (marker >= 0xd0 && marker <= 0xd9)) return false;
  const length = buf.readUInt16BE(4);
  return length >= 2 && 4 + length <= totalBytes;
}

// WebP：RIFF 声明的长度 = 文件总长（stat.size）− 8；偏移 12 处的首块是 VP8 / VP8L / VP8X 且块长不越界。
function isWebp(buf, totalBytes = buf.length) {
  if (totalBytes < 20 || buf.length < 20 || buf.toString("latin1", 0, 4) !== "RIFF" || buf.toString("latin1", 8, 12) !== "WEBP") return false;
  if (buf.readUInt32LE(4) !== totalBytes - 8) return false;
  return WEBP_FIRST_CHUNKS.includes(buf.toString("latin1", 12, 16)) && 20 + buf.readUInt32LE(16) <= totalBytes;
}

// ===== ISO BMFF ftyp 家族（mp4 / mov / m4a）=====

const FTYP_PRINTABLE_RE = /^[\x20-\x7e]{4}$/;
const MOV_BRANDS = new Set(["qt  "]);
const M4A_BRANDS = new Set(["M4A ", "M4B "]);
const MP4_BRANDS = new Set([
  "isom", "iso2", "iso3", "iso4", "iso5", "iso6",
  "mp41", "mp42", "avc1", "M4V ", "mp71", "dash", "f4v ", "msnv",
]);

function isValidBoxType(str) {
  return FTYP_PRINTABLE_RE.test(str);
}

// 解析首块 ftyp 盒子：大小 ≥16 且不越过文件、兼容品牌按 4 字节对齐；若后面还有盒子，校验紧邻盒子头形状。
function classifyFtyp(buf, totalBytes = buf.length) {
  if (totalBytes < 16 || buf.length < 16 || buf.toString("latin1", 4, 8) !== "ftyp") return null;
  const boxSize = buf.readUInt32BE(0);
  if (boxSize < 16 || boxSize > totalBytes || boxSize > buf.length || (boxSize - 16) % 4 !== 0) return null;
  const major = buf.toString("latin1", 8, 12);
  if (!isValidBoxType(major)) return null;
  const compatible = [];
  for (let off = 16; off < boxSize; off += 4) {
    const brand = buf.toString("latin1", off, off + 4);
    if (brand !== "\0\0\0\0" && !isValidBoxType(brand)) return null;
    compatible.push(brand);
  }
  if (totalBytes > boxSize) {
    if (totalBytes < boxSize + 8 || buf.length < boxSize + 8) return null;
    const nextSize = buf.readUInt32BE(boxSize);
    const nextType = buf.toString("latin1", boxSize + 4, boxSize + 8);
    if ((nextSize !== 0 && nextSize !== 1 && nextSize < 8) || !isValidBoxType(nextType)) return null;
  }
  if (MOV_BRANDS.has(major)) return "video/quicktime";
  if (M4A_BRANDS.has(major)) return "audio/mp4";
  if (MP4_BRANDS.has(major)) return "video/mp4";
  if (compatible.some((b) => MOV_BRANDS.has(b))) return "video/quicktime";
  if (compatible.some((b) => M4A_BRANDS.has(b))) return "audio/mp4";
  if (compatible.some((b) => MP4_BRANDS.has(b))) return "video/mp4";
  return null;
}

const isMp4 = (buf, totalBytes) => classifyFtyp(buf, totalBytes) === "video/mp4";
const isMov = (buf, totalBytes) => classifyFtyp(buf, totalBytes) === "video/quicktime";
const isM4a = (buf, totalBytes) => classifyFtyp(buf, totalBytes) === "audio/mp4";

// ===== WebM（EBML 头 + DocType === "webm"）=====

function readEbmlVint(buf, pos, maskMarker) {
  if (pos >= buf.length) return null;
  const first = buf[pos];
  if (first === 0) return null;
  let len = 1;
  let mask = 0x80;
  while ((first & mask) === 0) {
    len += 1;
    mask >>>= 1;
  }
  if (pos + len > buf.length) return null;
  let value = maskMarker ? (first & (mask - 1)) : first;
  let allOnes = maskMarker ? value === mask - 1 : false;
  for (let i = 1; i < len; i += 1) {
    const byte = buf[pos + i];
    value = value * 256 + byte;
    if (byte !== 0xff) allOnes = false;
  }
  if (maskMarker && allOnes) return null; // 未知长度不放行
  return { value, length: len };
}

function isWebm(buf, totalBytes = buf.length) {
  if (totalBytes < 12 || buf.length < 12 || buf[0] !== 0x1a || buf[1] !== 0x45 || buf[2] !== 0xdf || buf[3] !== 0xa3) return false;
  const hdr = readEbmlVint(buf, 4, true);
  if (hdr === null || hdr.value <= 0 || hdr.value > 4096) return false;
  const headerStart = 4 + hdr.length;
  const headerEnd = headerStart + hdr.value;
  if (headerEnd > totalBytes || headerEnd > buf.length) return false;
  let pos = headerStart;
  while (pos < headerEnd) {
    const id = readEbmlVint(buf, pos, false);
    if (id === null || id.length > 4) return false;
    const size = readEbmlVint(buf, pos + id.length, true);
    if (size === null) return false;
    const dataStart = pos + id.length + size.length;
    const dataEnd = dataStart + size.value;
    if (dataEnd > headerEnd) return false;
    if (id.value === 0x4282) {
      const docType = buf.toString("latin1", dataStart, dataEnd).replace(/\0+$/, "");
      return docType === "webm";
    }
    pos = dataEnd;
  }
  return false;
}

// ===== MP3（ID3v2 或 MPEG 音频帧同步）=====

const MPEG_SAMPLE_RATES = Object.freeze({
  3: [44100, 48000, 32000], // MPEG 1
  2: [22050, 24000, 16000], // MPEG 2
  0: [11025, 12000, 8000],  // MPEG 2.5
});
const MPEG_BITRATES_KBPS = Object.freeze({
  "3:1": [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],
  "3:2": [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384],
  "3:3": [0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448],
  "low:1": [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
  "low:2": [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
  "low:3": [0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256],
});

function parseMpegFrameHeader(buf, offset, chunkStart = 0, totalBytes = buf.length) {
  if (offset + 4 > buf.length) return null;
  if (buf[offset] !== 0xff || (buf[offset + 1] & 0xe0) !== 0xe0) return null;
  const version = (buf[offset + 1] >>> 3) & 0x03;
  const layer = (buf[offset + 1] >>> 1) & 0x03;
  const bitrateIdx = (buf[offset + 2] >>> 4) & 0x0f;
  const sampleRateIdx = (buf[offset + 2] >>> 2) & 0x03;
  const padding = (buf[offset + 2] >>> 1) & 0x01;
  // version=1 与 layer=0 为保留/非 MPEG 音频（如 AAC ADTS 的 layer=0）；bitrate=0/15 或 sampleRate=3 非法。
  if (version === 1 || layer === 0 || bitrateIdx === 0 || bitrateIdx === 15 || sampleRateIdx === 3) return null;
  const sampleRate = MPEG_SAMPLE_RATES[version]?.[sampleRateIdx];
  const bitrateKbps = MPEG_BITRATES_KBPS[`${version === 3 ? "3" : "low"}:${layer}`]?.[bitrateIdx];
  if (!sampleRate || !bitrateKbps) return null;
  const frameLen = layer === 3
    ? (Math.floor((12 * bitrateKbps * 1000) / sampleRate) + padding) * 4
    : Math.floor(((layer === 1 && version !== 3 ? 72 : 144) * bitrateKbps * 1000) / sampleRate) + padding;
  if (frameLen < 4 || chunkStart + offset + frameLen > totalBytes) return null;
  return { frameLen, version, layer };
}

function hasMpegFrameAt(buf, offset, chunkStart = 0, totalBytes = buf.length) {
  const first = parseMpegFrameHeader(buf, offset, chunkStart, totalBytes);
  if (first === null) return false;
  const next = offset + first.frameLen;
  const absNext = chunkStart + next;
  if (absNext === totalBytes) return true; // 恰好一帧
  if (totalBytes - absNext === 128 && next + 3 <= buf.length && buf.toString("latin1", next, next + 3) === "TAG") return true; // 一帧 + ID3v1
  if (next + 4 > buf.length) return false;
  const second = parseMpegFrameHeader(buf, next, chunkStart, totalBytes);
  return second !== null && second.version === first.version && second.layer === first.layer;
}

function parseId3v2Header(buf, totalBytes) {
  if (totalBytes < 10 || buf.length < 10 || buf[0] !== 0x49 || buf[1] !== 0x44 || buf[2] !== 0x33) return null;
  // ID3v2：主版本 2..4、修订 != 0xFF、四字节 synchsafe 长度（最高位恒 0）
  if (buf[3] < 2 || buf[3] > 4 || buf[4] === 0xff) return null;
  if ((buf[6] & 0x80) || (buf[7] & 0x80) || (buf[8] & 0x80) || (buf[9] & 0x80)) return null;
  const tagSize = (buf[6] << 21) | (buf[7] << 14) | (buf[8] << 7) | buf[9];
  const footer = buf[3] === 4 && (buf[5] & 0x10) !== 0 ? 10 : 0;
  const afterTag = 10 + tagSize + footer;
  if (afterTag > totalBytes) return null;
  return { tagSize, afterTag };
}

function hasMpegAudioAfterTag(buf, relOffset, chunkStart, totalBytes) {
  let framePos = relOffset;
  while (framePos < buf.length && framePos - relOffset < 16 && buf[framePos] === 0x00) framePos += 1;
  return hasMpegFrameAt(buf, framePos, chunkStart, totalBytes);
}

function isMp3(buf, totalBytes = buf.length) {
  if (totalBytes >= 10 && buf.length >= 10 && buf[0] === 0x49 && buf[1] === 0x44 && buf[2] === 0x33) {
    const id3 = parseId3v2Header(buf, totalBytes);
    if (id3 === null) return false;
    if (id3.afterTag === totalBytes) return id3.tagSize > 0;
    if (id3.afterTag >= buf.length) return false;
    return hasMpegAudioAfterTag(buf, id3.afterTag, 0, totalBytes);
  }
  return hasMpegFrameAt(buf, 0, 0, totalBytes);
}

/**
 * 若文件头以合法 ID3v2 开始且标签之后的内容未完整落入当前头部窗口，返回需要按偏移补读的起始字节（afterTag）；否则 null。
 *
 * @param {Buffer|Uint8Array} bytes
 * @param {number} [totalBytes]
 * @returns {number|null}
 */
export function id3v2AudioFallbackOffset(bytes, totalBytes) {
  const buf = asBuffer(bytes);
  if (buf === null) return null;
  const resolvedTotal = Number.isSafeInteger(totalBytes) && totalBytes >= 0 ? totalBytes : buf.length;
  const id3 = parseId3v2Header(buf, resolvedTotal);
  if (id3 === null || id3.afterTag >= resolvedTotal) return null;
  if (id3.afterTag >= buf.length || buf.length - id3.afterTag < MEDIA_AUDIO_ID3_TAIL_BYTES) {
    return id3.afterTag;
  }
  return null;
}

/**
 * 校验从 ID3v2 标签结尾（tailStart）起读取的尾部字节是否以合法 MPEG 音频帧同步开头。
 *
 * @param {Buffer|Uint8Array} tailBytes
 * @param {number} tailStart
 * @param {number} totalBytes
 * @returns {boolean}
 */
export function verifyMp3Id3Tail(tailBytes, tailStart, totalBytes) {
  const buf = asBuffer(tailBytes);
  if (buf === null || !Number.isSafeInteger(tailStart) || tailStart < 0 || !Number.isSafeInteger(totalBytes)) return false;
  return hasMpegAudioAfterTag(buf, 0, tailStart, totalBytes);
}

// ===== WAV（RIFF WAVE + 块头链 + fmt 块；总长用 stat.size 校验）=====

function isWav(buf, totalBytes = buf.length) {
  if (totalBytes < 36 || buf.length < 36 || buf.toString("latin1", 0, 4) !== "RIFF" || buf.toString("latin1", 8, 12) !== "WAVE") {
    return false;
  }
  if (buf.readUInt32LE(4) !== totalBytes - 8) return false;
  let pos = 12;
  let hasFmt = false;
  while (pos < buf.length && pos < totalBytes) {
    if (pos + 8 > buf.length || pos + 8 > totalBytes) return false;
    const id = buf.toString("latin1", pos, pos + 4);
    if (!isValidBoxType(id)) return false;
    const chunkSize = buf.readUInt32LE(pos + 4);
    const dataEnd = pos + 8 + chunkSize;
    if (dataEnd > totalBytes) return false;
    if (id === "fmt " && chunkSize >= 16) hasFmt = true;
    const pad = chunkSize % 2 === 1 && dataEnd < totalBytes ? 1 : 0;
    const nextPos = dataEnd + pad;
    if (nextPos > buf.length) return hasFmt;
    pos = nextPos;
  }
  return hasFmt;
}

// ===== OGG（OggS 首页 + 音频编解码标识）=====

const OGG_AUDIO_CODECS = Object.freeze([
  Buffer.from([0x01, 0x76, 0x6f, 0x72, 0x62, 0x69, 0x73]), // \x01vorbis
  Buffer.from("OpusHead", "latin1"),
  Buffer.from([0x7f, 0x46, 0x4c, 0x41, 0x43]),             // \x7fFLAC
  Buffer.from("Speex   ", "latin1"),
]);

function isOgg(buf, totalBytes = buf.length) {
  if (totalBytes < 28 || buf.length < 28 || buf.toString("latin1", 0, 4) !== "OggS") return false;
  if (buf[4] !== 0 || (buf[5] & 0x02) === 0 || (buf[5] & ~0x07) !== 0) return false;
  const segCount = buf[26];
  if (segCount === 0 || 27 + segCount > buf.length) return false;
  let bodySize = 0;
  for (let i = 0; i < segCount; i += 1) bodySize += buf[27 + i];
  const bodyStart = 27 + segCount;
  if (bodySize === 0 || bodyStart + bodySize > totalBytes || bodyStart + bodySize > buf.length) return false;
  return OGG_AUDIO_CODECS.some(
    (sig) => bodySize >= sig.length && buf.subarray(bodyStart, bodyStart + sig.length).equals(sig),
  );
}

// ===== FLAC（fLaC + 34 字节 STREAMINFO 元数据块）=====

function isFlac(buf, totalBytes = buf.length) {
  if (totalBytes < 42 || buf.length < 42 || buf.toString("latin1", 0, 4) !== "fLaC") return false;
  if ((buf[4] & 0x7f) !== 0) return false; // 首块必须是 STREAMINFO (0)
  const blockLen = (buf[5] << 16) | (buf[6] << 8) | buf[7];
  if (blockLen !== 34) return false;
  const minBlock = buf.readUInt16BE(8);
  const maxBlock = buf.readUInt16BE(10);
  if (minBlock < 16 || maxBlock < minBlock) return false;
  return (buf.readUInt32BE(18) >>> 12) > 0; // 20 位采样率必须 > 0
}

// ===== 媒体类型登记表（唯一权威）=====

export const MEDIA_TYPE_REGISTRY = Object.freeze([
  Object.freeze({ kind: "image", mime: "image/png", ext: "png", sniff: isPng, maxBytes: MEDIA_IMAGE_MAX_FILE_BYTES }),
  Object.freeze({ kind: "image", mime: "image/jpeg", ext: "jpg", sniff: isJpeg, maxBytes: MEDIA_IMAGE_MAX_FILE_BYTES }),
  Object.freeze({ kind: "image", mime: "image/webp", ext: "webp", sniff: isWebp, maxBytes: MEDIA_IMAGE_MAX_FILE_BYTES }),
  Object.freeze({ kind: "video", mime: "video/mp4", ext: "mp4", sniff: isMp4, maxBytes: MEDIA_VIDEO_MAX_FILE_BYTES }),
  Object.freeze({ kind: "video", mime: "video/quicktime", ext: "mov", sniff: isMov, maxBytes: MEDIA_VIDEO_MAX_FILE_BYTES }),
  Object.freeze({ kind: "video", mime: "video/webm", ext: "webm", sniff: isWebm, maxBytes: MEDIA_VIDEO_MAX_FILE_BYTES }),
  Object.freeze({ kind: "audio", mime: "audio/mpeg", ext: "mp3", sniff: isMp3, maxBytes: MEDIA_AUDIO_MAX_FILE_BYTES }),
  Object.freeze({ kind: "audio", mime: "audio/wav", ext: "wav", sniff: isWav, maxBytes: MEDIA_AUDIO_MAX_FILE_BYTES }),
  Object.freeze({ kind: "audio", mime: "audio/ogg", ext: "ogg", sniff: isOgg, maxBytes: MEDIA_AUDIO_MAX_FILE_BYTES }),
  Object.freeze({ kind: "audio", mime: "audio/flac", ext: "flac", sniff: isFlac, maxBytes: MEDIA_AUDIO_MAX_FILE_BYTES }),
  Object.freeze({ kind: "audio", mime: "audio/mp4", ext: "m4a", sniff: isM4a, maxBytes: MEDIA_AUDIO_MAX_FILE_BYTES }),
]);

export const MEDIA_MAX_FILE_BYTES = Math.max(...MEDIA_TYPE_REGISTRY.map((entry) => entry.maxBytes));

const BY_EXT = new Map(MEDIA_TYPE_REGISTRY.map((entry) => [entry.ext, entry]));

export const mediaTypeForExtension = (ext) => (typeof ext === "string" ? (BY_EXT.get(ext) ?? null) : null);

function asBuffer(bytes) {
  return bytes instanceof Uint8Array ? Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength) : null;
}

/**
 * 按登记表识别文件头字节 → 命中登记项（不含函数字段）；不认识 → null。
 *
 * @param {Buffer|Uint8Array} bytes
 * @param {number} [totalBytes] — 文件总字节（读文件头窗时传 stat.size；缺省取 bytes.length）
 * @returns {{kind: "image"|"video"|"audio", mime: string, ext: string, maxBytes: number}|null}
 */
export function sniffMedia(bytes, totalBytes) {
  const buf = asBuffer(bytes);
  if (buf === null) return null;
  const resolvedTotal = Number.isSafeInteger(totalBytes) && totalBytes >= 0 ? totalBytes : buf.length;
  for (const entry of MEDIA_TYPE_REGISTRY) {
    if (entry.sniff(buf, resolvedTotal)) {
      return { kind: entry.kind, mime: entry.mime, ext: entry.ext, maxBytes: entry.maxBytes };
    }
  }
  return null;
}

/**
 * 文件结构 → 放行的图片 MIME；非图片或不认识 → null。
 *
 * @param {Buffer|Uint8Array} bytes
 * @param {number} [totalBytes]
 * @returns {string|null}
 */
export function sniffImageContentType(bytes, totalBytes) {
  const hit = sniffMedia(bytes, totalBytes);
  return hit !== null && hit.kind === "image" ? hit.mime : null;
}

// ===== 图片宽高读取（仅图片，非图片不解析分辨率或时长）=====

// JPEG 的 SOF 标记（带宽高的帧头）：C0–CF 去掉 C4（DHT）、C8（JPG）、CC（DAC）。
function isJpegSof(marker) {
  return marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
}

/**
 * 从当前缓冲窗口（文件偏移 chunkStart）扫描 JPEG 标记，支持大 EXIF/ICC 把 SOF 推到头部窗口之后时的分段向后查找：
 *   - 命中 SOF 返回 { status: "found", width, height }
 *   - 遇 EOI/SOS 或损坏标记返回 { status: "invalid" }
 *   - 下一个待读标记落在本窗口之后返回 { status: "need_more", nextOffset }
 *
 * @param {Buffer|Uint8Array} bytes
 * @param {number} totalBytes
 * @param {number} [chunkStart=0]
 * @returns {{status: "found", width: number, height: number}|{status: "invalid"}|{status: "need_more", nextOffset: number}}
 */
export function scanJpegDimensionsChunk(bytes, totalBytes, chunkStart = 0) {
  const buf = asBuffer(bytes);
  if (buf === null || !Number.isSafeInteger(totalBytes) || totalBytes < 6 || !Number.isSafeInteger(chunkStart) || chunkStart < 0) {
    return { status: "invalid" };
  }
  if (chunkStart === 0 && !isJpeg(buf, totalBytes)) return { status: "invalid" };
  let pos = chunkStart === 0 ? 2 : 0;
  while (pos + 4 <= buf.length) {
    if (buf[pos] !== 0xff) return { status: "invalid" };
    const marker = buf[pos + 1];
    if (marker === 0xff) { pos += 1; continue; } // 填充字节
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { pos += 2; continue; } // 无段
    if (marker === 0xd9 || marker === 0xda) return { status: "invalid" }; // EOI / SOS：此前没有帧头
    const length = buf.readUInt16BE(pos + 2);
    const absPos = chunkStart + pos;
    if (length < 2 || absPos + 2 + length > totalBytes) return { status: "invalid" };
    if (isJpegSof(marker)) {
      if (length < 7) return { status: "invalid" };
      if (pos + 9 > buf.length) {
        return absPos + 9 <= totalBytes ? { status: "need_more", nextOffset: absPos } : { status: "invalid" };
      }
      const height = buf.readUInt16BE(pos + 5);
      const width = buf.readUInt16BE(pos + 7);
      return width > 0 && height > 0 ? { status: "found", width, height } : { status: "invalid" };
    }
    pos += 2 + length;
  }
  const nextOffset = chunkStart + pos;
  return nextOffset < totalBytes ? { status: "need_more", nextOffset } : { status: "invalid" };
}

function jpegSize(buf, totalBytes = buf.length) {
  const res = scanJpegDimensionsChunk(buf, totalBytes, 0);
  return res.status === "found" ? { width: res.width, height: res.height } : null;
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
 * 已通过图片识别的图片字节 → { width, height }（像素，正整数）；读不到或非图片 → null。
 * 只读文件头里的帧头字段，不解码像素。
 *
 * @param {Buffer|Uint8Array} bytes
 * @param {string} contentType — sniffImageContentType / sniffMedia 的结果
 * @param {number} [totalBytes] — 文件总字节（读文件头窗时传 stat.size；缺省取 bytes.length）
 * @returns {{width: number, height: number}|null}
 */
export function readImageDimensions(bytes, contentType, totalBytes) {
  const buf = asBuffer(bytes);
  if (buf === null) return null;
  const resolvedTotal = Number.isSafeInteger(totalBytes) && totalBytes >= 0 ? totalBytes : buf.length;
  let size = null;
  if (contentType === "image/png" && isPng(buf, resolvedTotal)) size = { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  else if (contentType === "image/jpeg" && isJpeg(buf, resolvedTotal)) size = jpegSize(buf, resolvedTotal);
  else if (contentType === "image/webp" && isWebp(buf, resolvedTotal)) size = webpSize(buf);
  return size !== null && size.width > 0 && size.height > 0 ? size : null;
}
