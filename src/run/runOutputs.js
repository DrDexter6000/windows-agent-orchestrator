// src/run/runOutputs.js
//
// 生成类任务的产出清单：运行收口时，按事实把本会话新生成的文件拷进运行目录并写一条转录事件
// （run.outputs），主控与看板读这条事件，不再从最终答复里扒路径。
//
// 分工：
//   - 哪些目录是"本会话的产出目录"由 Backend 声明（generatedOutputDirs，见 backends/codex.js、
//     backends/antigravityCli.js；agy 只收主会话目录，子代理另存的文件不收）；本模块只读这个能力
//     声明，不按运行时名字分支。没有声明的后端没有产出清单，行为不变。
//   - 派发时记一次目录快照（相对路径、大小、修改时间），收口时再看一次，只收新增或变化的
//     普通文件（续接会话时旧轮的文件不会混进来）。
//   - 每个候选先过校验：不是链接 / 重解析点、真实路径在声明目录内、按文件头在登记表
//     （mediaSniff.js）判类型、单文件与总量上限（图片还需读得出宽高；视频/音频不解析时长与分辨率）。
//     被拒的只记数量与原因码，不记路径内容。
//   - 通过的拷到 `<运行目录>/outputs/<runId>/`，文件名由 WAO 起（`NN-<sha256 前 8 位>.<扩展名>`），
//     原名只记在事件里。WAO 只写自己的运行目录；worker 的权限一点不放开。
//
// 已知局限：终态写入后、run.outputs 清单写入前崩溃时，恢复路径不补记清单（该轮无产出清单，看板退回读交付）。
//
// 零第三方依赖；只 import 同层（core）模块。

import { createHash } from "node:crypto";
import { createReadStream, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { open as openFile, unlink as unlinkFile } from "node:fs/promises";
import { join, sep } from "node:path";

import { isValidRunId } from "../delivery.js";
import { findLatestBound } from "../transcript.js";
import {
  id3v2AudioFallbackOffset,
  MEDIA_AUDIO_ID3_TAIL_BYTES,
  MEDIA_IMAGE_MAX_FILE_BYTES,
  MEDIA_MAX_FILE_BYTES,
  MEDIA_MAX_RUN_FILES,
  MEDIA_MAX_RUN_TOTAL_BYTES,
  MEDIA_SNIFF_HEADER_BYTES,
  MEDIA_TYPE_REGISTRY,
  mediaTypeForExtension,
  readImageDimensions,
  scanJpegDimensionsChunk,
  sniffImageContentType,
  sniffMedia,
  verifyMp3Id3Tail,
} from "./mediaSniff.js";

/** 转录事件名（登记表 src/transcriptEvents.js）。 */
export const RUN_OUTPUTS_EVENT = "run.outputs";
/** 运行目录下放产出的子目录名：`<runDir>/outputs/<runId>/`。 */
export const RUN_OUTPUTS_DIRNAME = "outputs";
/** 图片单文件的字节上限（与看板取图接口同值）。 */
export const RUN_OUTPUT_MAX_FILE_BYTES = MEDIA_IMAGE_MAX_FILE_BYTES;
/** 每个运行收几个产出文件。 */
export const RUN_OUTPUT_MAX_FILES = MEDIA_MAX_RUN_FILES;
/** 每个运行收的总字节。 */
export const RUN_OUTPUT_MAX_TOTAL_BYTES = MEDIA_MAX_RUN_TOTAL_BYTES;
// 流式算哈希与落盘写入的块大小。
const STREAM_CHUNK_BYTES = 64 * 1024;
/** 事件里被拒原因码的闭集。 */
export const RUN_OUTPUT_REJECT_REASONS = Object.freeze([
  "unsafe_dir", "snapshot_uncertain", "baseline_missing", "already_exists",
  "not_regular_file", "outside_dir", "too_large", "unsupported_type", "bad_dimensions",
  "unreadable", "over_file_limit", "over_total_limit",
]);
/** 读面兼容的旧转录历史原因码（永不写入）。 */
export const LEGACY_RUN_OUTPUT_REJECT_REASONS = Object.freeze(["not_image"]);

// 目录遍历的界：深度与条目数（目录不可信地大时不无限走）。
const WALK_MAX_DEPTH = 4;
const WALK_MAX_ENTRIES = 2000;
const ORIGINAL_NAME_MAX = 120;

const OUTPUT_EXTENSIONS_RE_PART = MEDIA_TYPE_REGISTRY.map((entry) => entry.ext).join("|");
const OUTPUT_NAME_RE = new RegExp(`^(\\d{2})-([0-9a-f]{8})\\.(${OUTPUT_EXTENSIONS_RE_PART})$`);
const SHA256_RE = /^[0-9a-f]{64}$/;

const foldCase = (path) => (process.platform === "win32" ? path.toLowerCase() : path);

function isInside(realDir, realFile) {
  const dir = foldCase(realDir.endsWith(sep) ? realDir : `${realDir}${sep}`);
  return foldCase(realFile).startsWith(dir);
}

function defaultFsOps(fsOps = {}) {
  return {
    lstatSync: fsOps?.lstatSync ?? lstatSync,
    readdirSync: fsOps?.readdirSync ?? readdirSync,
    realpathNative: fsOps?.realpathNative ?? realpathSync.native,
    mkdirSync: fsOps?.mkdirSync ?? mkdirSync,
    createReadStream: fsOps?.createReadStream ?? createReadStream,
    openExclusive: fsOps?.openExclusive ?? ((path) => openFile(path, "wx")),
    unlink: fsOps?.unlink ?? unlinkFile,
  };
}

// 从指定偏移读取有界窗口（至多 maxBytes），不把大文件整份读进内存。
async function readFileSlice(filePath, startOffset, maxBytes, fs) {
  if (maxBytes <= 0) return Buffer.alloc(0);
  const chunks = [];
  let total = 0;
  for await (const chunk of fs.createReadStream(filePath, {
    start: startOffset,
    end: startOffset + maxBytes - 1,
    highWaterMark: maxBytes,
  })) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    chunks.push(buf);
    total += buf.length;
    if (total >= maxBytes) break;
  }
  if (chunks.length === 0) return Buffer.alloc(0);
  return chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, total);
}

// 判型：先只看 64 KB 文件头；若为跨出头部窗口的 ID3v2，按标签结尾偏移补读尾部校验 MPEG 帧同步。
async function resolveMediaWithFallback(realFile, header, totalBytes, fs) {
  const direct = sniffMedia(header, totalBytes);
  if (direct !== null) return direct;
  const mp3TailOffset = id3v2AudioFallbackOffset(header, totalBytes);
  if (mp3TailOffset === null || totalBytes > MEDIA_MAX_FILE_BYTES) return null;
  const tail = await readFileSlice(realFile, mp3TailOffset, MEDIA_AUDIO_ID3_TAIL_BYTES, fs);
  if (!verifyMp3Id3Tail(tail, mp3TailOffset, totalBytes)) return null;
  const entry = mediaTypeForExtension("mp3");
  return { kind: entry.kind, mime: entry.mime, ext: entry.ext, maxBytes: entry.maxBytes };
}

// 读取图片宽高：常规图片直接从 64 KB 头部读出；大 EXIF/ICC 把 SOF 推到 64 KB 之后的 JPEG 在单类上限内分段向后找。
async function resolveImageDimensions(realFile, header, media, totalBytes, fs) {
  if (media.mime !== "image/jpeg") {
    return readImageDimensions(header, media.mime, totalBytes);
  }
  let chunk = header;
  let chunkStart = 0;
  const maxSteps = Math.ceil(media.maxBytes / MEDIA_SNIFF_HEADER_BYTES) + 64;
  for (let step = 0; step < maxSteps; step += 1) {
    const walked = scanJpegDimensionsChunk(chunk, totalBytes, chunkStart);
    if (walked.status === "found") return { width: walked.width, height: walked.height };
    if (walked.status === "invalid") return null;
    if (walked.nextOffset <= chunkStart || walked.nextOffset >= totalBytes || walked.nextOffset >= media.maxBytes) {
      return null;
    }
    chunkStart = walked.nextOffset;
    chunk = await readFileSlice(realFile, chunkStart, MEDIA_SNIFF_HEADER_BYTES, fs);
    if (chunk.length < 4) return null;
  }
  return null;
}

// 接续头部缓冲流式计算 sha256（大文件不整份驻留内存，只按块消费）。
async function hashRemainingStream(filePath, header, maxAllowedBytes, fs) {
  const hash = createHash("sha256").update(header);
  let total = header.length;
  if (total > maxAllowedBytes) return { ok: false, reason: "too_large", bytes: total };
  if (header.length >= MEDIA_SNIFF_HEADER_BYTES) {
    for await (const chunk of fs.createReadStream(filePath, {
      start: header.length,
      highWaterMark: STREAM_CHUNK_BYTES,
    })) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxAllowedBytes) return { ok: false, reason: "too_large", bytes: total };
      hash.update(buf);
    }
  }
  return { ok: true, sha256: hash.digest("hex"), bytes: total };
}

// 流式落盘（边读边算 sha256 边写，独占创建不覆盖；中途变化或失败删除残留半成品）。
async function streamToExclusiveFile(srcPath, destPath, expectedSha256, expectedBytes, fs) {
  let handle;
  try {
    handle = await fs.openExclusive(destPath);
  } catch (err) {
    return { ok: false, reason: err?.code === "EEXIST" ? "already_exists" : "unreadable" };
  }
  let committed = false;
  try {
    const hash = createHash("sha256");
    let written = 0;
    for await (const chunk of fs.createReadStream(srcPath, { highWaterMark: STREAM_CHUNK_BYTES })) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      written += buf.length;
      if (written > expectedBytes) return { ok: false, reason: "unreadable" };
      hash.update(buf);
      let offset = 0;
      while (offset < buf.length) {
        const res = await handle.write(buf, offset, buf.length - offset);
        if (!res || res.bytesWritten <= 0) return { ok: false, reason: "unreadable" };
        offset += res.bytesWritten;
      }
    }
    if (written !== expectedBytes || hash.digest("hex") !== expectedSha256) {
      return { ok: false, reason: "unreadable" };
    }
    committed = true;
    return { ok: true };
  } catch {
    return { ok: false, reason: "unreadable" };
  } finally {
    try { await handle.close(); } catch {}
    if (!committed) {
      try { await fs.unlink(destPath); } catch {}
    }
  }
}

// 一个声明目录下的普通文件清单：相对路径（正斜杠）→ lstat。不进链接目录、不进跳过名单里的目录；
// 目录确认不存在（ENOENT）记 ok+空，其它读失败、目录是链接或扫描被上限/深度截断都区分开。
function walkDir(root, skipDirNames, fs) {
  let rootStat;
  try {
    rootStat = fs.lstatSync(root);
  } catch (err) {
    if (err?.code === "ENOENT") {
      return { status: "ok", files: new Map() }; // 目录确认不存在：本会话没落图
    }
    return { status: "uncertain", files: new Map() }; // 权限 / I/O 等读失败：不确定
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return { status: "unsafe", files: new Map() };
  const files = new Map();
  let seen = 0;
  let uncertain = false;
  const visit = (abs, rel, depth) => {
    let entries;
    try {
      entries = fs.readdirSync(abs, { withFileTypes: true });
    } catch {
      uncertain = true;
      return;
    }
    for (const entry of entries) {
      if (seen >= WALK_MAX_ENTRIES) {
        uncertain = true;
        return;
      }
      seen += 1;
      const entryRel = rel === "" ? entry.name : `${rel}/${entry.name}`;
      const entryAbs = join(abs, entry.name);
      if (entry.isDirectory()) {
        if (skipDirNames.includes(entry.name)) continue;
        if (depth < WALK_MAX_DEPTH) {
          visit(entryAbs, entryRel, depth + 1);
          if (uncertain && seen >= WALK_MAX_ENTRIES) return;
        } else {
          // 被深度上限截断：深处是否有文件未知，记为不确定。
          uncertain = true;
        }
        continue;
      }
      try {
        files.set(entryRel, fs.lstatSync(entryAbs));
      } catch (err) {
        if (err?.code !== "ENOENT") uncertain = true;
      }
    }
  };
  visit(root, "", 1);
  return { status: uncertain ? "uncertain" : "ok", files };
}

function declaredDirs(backend, input) {
  if (typeof backend?.generatedOutputDirs !== "function") return null;
  let declared;
  try {
    declared = backend.generatedOutputDirs(input);
  } catch {
    return { dirs: [], skipDirNames: [], uncertain: true };
  }
  const dirs = Array.isArray(declared?.dirs) ? declared.dirs.filter((d) => typeof d === "string" && d.length > 0) : [];
  const skipDirNames = Array.isArray(declared?.skipDirNames) ? declared.skipDirNames.filter((n) => typeof n === "string") : [];
  return { dirs, skipDirNames, uncertain: false };
}

/**
 * 派发时的目录快照。Backend 没有声明产出目录 → null（这个运行没有产出清单）。
 * 确认不存在（ENOENT）记空基线；读失败或扫描截断记进 dirErrors/uncertainReason，收口时不从该目录收。
 *
 * @param {object} backend
 * @param {{providerSessionId?: string|null, events?: object[], agent?: object, resolvedCredentials?: object|null, fsOps?: object}} [input]
 * @returns {{dirs: Map<string, Map<string, {size: number, mtimeMs: number}>>, dirErrors: Map<string, string>, uncertainReason: string|null}|null}
 */
export function snapshotOutputDirs(backend, input = {}) {
  const declared = declaredDirs(backend, input);
  if (declared === null) return null;
  if (declared.uncertain) {
    return { dirs: new Map(), dirErrors: new Map(), uncertainReason: "snapshot_uncertain" };
  }
  const fs = defaultFsOps(input?.fsOps);
  const dirs = new Map();
  const dirErrors = new Map();
  for (const dir of declared.dirs) {
    const walked = walkDir(dir, declared.skipDirNames, fs);
    if (walked.status === "unsafe") {
      dirs.set(dir, new Map());
      dirErrors.set(dir, "unsafe_dir");
      continue;
    }
    if (walked.status === "uncertain") {
      dirs.set(dir, new Map());
      dirErrors.set(dir, "snapshot_uncertain");
      continue;
    }
    const entries = new Map();
    for (const [rel, stat] of walked.files) entries.set(rel, { size: stat.size, mtimeMs: stat.mtimeMs });
    dirs.set(dir, entries);
  }
  return { dirs, dirErrors, uncertainReason: null };
}

function cleanOriginalName(rel) {
  const base = rel.slice(rel.lastIndexOf("/") + 1);
  return base.replace(/[\u0000-\u001f\u007f-\u009f]/g, "?").slice(0, ORIGINAL_NAME_MAX);
}

/**
 * 收口时收集本会话新生成的产出文件、拷进运行目录、写 run.outputs 事件。从不抛出——收口是
 * best-effort 的事实记录，失败不改终态。
 *
 * @param {object} input
 * @param {object} input.backend — 需声明 generatedOutputDirs，否则返回 null（不写事件）
 * @param {object} [input.agent]
 * @param {string|null} input.providerSessionId — 本运行的运行时会话 id（取不到传 null）
 * @param {object[]} [input.events] — 本运行转录事件（后端可选参考）
 * @param {{dirs: Map}|null} [input.baseline] — snapshotOutputDirs 的结果（缺省 = 空快照）
 * @param {string} input.runsRoot — 运行目录
 * @param {string} input.runId
 * @param {{append: Function}} input.transcript
 * @param {number} [input.maxTotalBytes] — 测试覆写总量上限（缺省 RUN_OUTPUT_MAX_TOTAL_BYTES）
 * @returns {Promise<{files: object[], rejected: object[]}|null>}
 */
export async function collectRunOutputs({
  backend, agent, resolvedCredentials = null, providerSessionId, events, baseline = null, runsRoot, runId, transcript, fsOps, maxTotalBytes,
}) {
  try {
    const declared = declaredDirs(backend, { providerSessionId, events, agent, resolvedCredentials });
    if (declared === null || !isValidRunId(runId) || typeof runsRoot !== "string" || runsRoot.length === 0) return null;

    const totalLimit = Number.isSafeInteger(maxTotalBytes) && maxTotalBytes > 0
      ? maxTotalBytes
      : RUN_OUTPUT_MAX_TOTAL_BYTES;
    const fs = defaultFsOps(fsOps);
    const rejected = new Map();
    const reject = (reason) => rejected.set(reason, (rejected.get(reason) ?? 0) + 1);
    const finish = async (files) => {
      const payload = {
        files,
        rejected: [...rejected].map(([reason, count]) => ({ reason, count })),
      };
      await transcript.append(RUN_OUTPUTS_EVENT, payload);
      return payload;
    };

    // 没有基线的恢复路径（同一 run 重放、写完终态后崩溃恢复等）绝不推断新增文件：只记原因码，不动磁盘与终态。
    if (baseline === null || baseline === undefined || !(baseline.dirs instanceof Map)) {
      reject("baseline_missing");
      return await finish([]);
    }
    if (declared.uncertain) {
      reject("snapshot_uncertain");
      return await finish([]);
    }
    if (typeof baseline.uncertainReason === "string" && baseline.uncertainReason.length > 0) {
      reject(baseline.uncertainReason);
      return await finish([]);
    }

    // 1. 候选：声明目录里新增或变化的普通文件；快照或收口扫描任一不确定的目录不收。
    const candidates = [];
    for (const dir of declared.dirs) {
      const baselineError = baseline.dirErrors?.get?.(dir);
      if (typeof baselineError === "string" && baselineError.length > 0) {
        reject(baselineError);
        continue;
      }
      const walked = walkDir(dir, declared.skipDirNames, fs);
      if (walked.status === "unsafe") { reject("unsafe_dir"); continue; }
      if (walked.status === "uncertain") { reject("snapshot_uncertain"); continue; }
      const before = baseline.dirs.get(dir);
      for (const [rel, stat] of walked.files) {
        const old = before?.get(rel);
        if (old !== undefined && old.size === stat.size && old.mtimeMs === stat.mtimeMs) continue;
        candidates.push({ dir, rel, abs: join(dir, ...rel.split("/")), stat });
      }
    }
    candidates.sort((a, b) => a.stat.mtimeMs - b.stat.mtimeMs || (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));

    // 2. 原因码判定顺序（自上而下，命中即记原因码并跳过该候选）：
    //    (1) 普通文件/非链接 check → not_regular_file；
    //    (2) 已收个数达到 RUN_OUTPUT_MAX_FILES → over_file_limit；
    //    (3) 读前 stat.size 超过全局最大单类上限 MEDIA_MAX_FILE_BYTES → too_large（零读取）；
    //    (4) 读前 stat.size 预扣：totalBytes + stat.size 超过总量上限 totalLimit → over_total_limit（零读取；
    //        因此若某个候选既超单类上限（≤512 MB）又超剩余总量，会在这里先记 over_total_limit）；
    //    (5) realpath 边界检查 → outside_dir（解析失败 → unreadable）；
    //    (6) 读至多 64 KB 文件头（跨窗口 ID3v2 按偏移补读 MPEG 帧同步）判型 → unsupported_type；
    //    (7) stat.size 超过命中类型的 media.maxBytes → too_large（未读剩余文件体）；
    //    (8) 图片帧头宽高（大 EXIF/ICC JPEG 在单类上限内分段向后找 SOF）→ bad_dimensions；
    //    (9) 流式算 sha256（长度与 stat.size 不一致或读取失败 → unreadable；内容重复只收一次）；
    //    (10) 流式 `"wx"` 独占落盘（目标已存在 → already_exists；写失败或校验不符删残留后记 unreadable）。
    const accepted = [];
    const seenSha = new Set();
    let totalBytes = 0;
    for (const candidate of candidates) {
      if (!candidate.stat.isFile() || candidate.stat.isSymbolicLink()) { reject("not_regular_file"); continue; }
      if (accepted.length >= RUN_OUTPUT_MAX_FILES) { reject("over_file_limit"); continue; }
      if (candidate.stat.size > MEDIA_MAX_FILE_BYTES) { reject("too_large"); continue; }
      if (totalBytes + candidate.stat.size > totalLimit) { reject("over_total_limit"); continue; }
      let realFile;
      try {
        const realDir = fs.realpathNative(candidate.dir);
        realFile = fs.realpathNative(candidate.abs);
        if (!isInside(realDir, realFile)) { reject("outside_dir"); continue; }
      } catch {
        reject("unreadable");
        continue;
      }
      if (candidate.stat.size <= 0) { reject("unsupported_type"); continue; }
      let header;
      let media;
      try {
        header = await readFileSlice(realFile, 0, MEDIA_SNIFF_HEADER_BYTES, fs);
        media = await resolveMediaWithFallback(realFile, header, candidate.stat.size, fs);
      } catch {
        reject("unreadable");
        continue;
      }
      if (media === null) { reject("unsupported_type"); continue; }
      if (candidate.stat.size > media.maxBytes) { reject("too_large"); continue; }
      let dimensions = null;
      if (media.kind === "image") {
        try {
          dimensions = await resolveImageDimensions(realFile, header, media, candidate.stat.size, fs);
        } catch {
          reject("unreadable");
          continue;
        }
        if (dimensions === null) { reject("bad_dimensions"); continue; }
      }
      let hashed;
      try {
        hashed = await hashRemainingStream(realFile, header, Math.min(media.maxBytes, totalLimit - totalBytes), fs);
      } catch {
        reject("unreadable");
        continue;
      }
      if (!hashed.ok) { reject(hashed.reason); continue; }
      if (hashed.bytes !== candidate.stat.size) { reject("unreadable"); continue; }
      if (seenSha.has(hashed.sha256)) continue; // 多个声明目录或副本里内容相同的同一份产出只收一次
      seenSha.add(hashed.sha256);
      totalBytes += hashed.bytes;
      accepted.push({
        realFile,
        bytes: hashed.bytes,
        kind: media.kind,
        mime: media.mime,
        ext: media.ext,
        sha256: hashed.sha256,
        ...(dimensions !== null ? { width: dimensions.width, height: dimensions.height } : {}),
        originalName: cleanOriginalName(candidate.rel),
      });
    }

    // 3. 流式以独占创建方式落盘到 <运行目录>/outputs/<runId>/：目标已存在就跳过并记原因码，绝不覆盖。
    const files = [];
    if (accepted.length > 0) {
      const outDir = runOutputsDir(runsRoot, runId);
      fs.mkdirSync(outDir, { recursive: true });
      for (const [index, item] of accepted.entries()) {
        const name = `${String(index + 1).padStart(2, "0")}-${item.sha256.slice(0, 8)}.${item.ext}`;
        const written = await streamToExclusiveFile(item.realFile, join(outDir, name), item.sha256, item.bytes, fs);
        if (!written.ok) {
          reject(written.reason);
          continue;
        }
        files.push({
          name,
          kind: item.kind,
          originalName: item.originalName,
          bytes: item.bytes,
          mime: item.mime,
          ...(item.width !== undefined ? { width: item.width, height: item.height } : {}),
          sha256: item.sha256,
        });
      }
    }

    return await finish(files);
  } catch {
    return null;
  }
}

/**
 * 读面：本运行最新一条 run.outputs（绑定本 runId）→ 逐字段验过形状的清单；没有这条事件 → null。
 * 形状不合的文件项丢掉（读面只信格式严格的条目；兼容旧转录缺 kind 的图片项与历史原因码 not_image）。
 *
 * @param {object[]} events
 * @param {string} runId
 * @returns {{files: object[], rejected: object[]}|null}
 */
export function readRunOutputs(events, runId) {
  const event = findLatestBound(events, RUN_OUTPUTS_EVENT, runId);
  if (!event || typeof event !== "object") return null;
  const files = [];
  for (const file of Array.isArray(event.files) ? event.files : []) {
    const match = typeof file?.name === "string" ? OUTPUT_NAME_RE.exec(file.name) : null;
    const spec = match !== null ? mediaTypeForExtension(match[3]) : null;
    if (spec === null || file.mime !== spec.mime || !SHA256_RE.test(file.sha256 ?? "")) continue;
    if (file.kind !== undefined) {
      if (file.kind !== spec.kind) continue;
    } else if (spec.kind !== "image") {
      continue;
    }
    if (!Number.isSafeInteger(file.bytes) || file.bytes <= 0 || file.bytes > spec.maxBytes) continue;
    if (spec.kind === "image") {
      if (![file.width, file.height].every((n) => Number.isSafeInteger(n) && n > 0)) continue;
      files.push({
        name: file.name,
        kind: spec.kind,
        originalName: typeof file.originalName === "string" ? file.originalName.slice(0, ORIGINAL_NAME_MAX) : "",
        bytes: file.bytes, mime: file.mime, width: file.width, height: file.height, sha256: file.sha256,
      });
    } else {
      if (file.width !== undefined || file.height !== undefined) continue;
      files.push({
        name: file.name,
        kind: spec.kind,
        originalName: typeof file.originalName === "string" ? file.originalName.slice(0, ORIGINAL_NAME_MAX) : "",
        bytes: file.bytes, mime: file.mime, sha256: file.sha256,
      });
    }
  }
  const rejected = [];
  for (const item of Array.isArray(event.rejected) ? event.rejected : []) {
    const reasonOk = RUN_OUTPUT_REJECT_REASONS.includes(item?.reason)
      || LEGACY_RUN_OUTPUT_REJECT_REASONS.includes(item?.reason);
    if (reasonOk && Number.isSafeInteger(item.count) && item.count > 0) {
      rejected.push({ reason: item.reason, count: item.count });
    }
  }
  return { files, rejected };
}

/** 本运行的产出目录 `<runs>/outputs/<runId>/`；runsRoot 或 runId 形状不合法 → null。 */
export function runOutputsDir(runsRoot, runId) {
  if (typeof runsRoot !== "string" || runsRoot.length === 0 || !isValidRunId(runId)) return null;
  return join(runsRoot, RUN_OUTPUTS_DIRNAME, runId);
}

/** 产出文件的磁盘路径；名字形状不对或 runId 不合法 → null（调用方只给转录里验过的名字）。 */
export function runOutputFilePath(runsRoot, runId, name) {
  const dir = runOutputsDir(runsRoot, runId);
  if (dir === null || !OUTPUT_NAME_RE.test(name ?? "")) return null;
  return join(dir, name);
}

/** 名字是不是 WAO 起的产出文件名形状（看板查询参数用）。 */
export const isRunOutputName = (name) => typeof name === "string" && OUTPUT_NAME_RE.test(name);

/**
 * 看板取图：读一个转录里登记过的图片产出文件，校验照旧——仅限图片（非图片不经此接口取）、
 * 普通文件（不是链接）、大小不超 8 MB 上限且与登记一致、文件头判出的图片类型与登记一致、
 * sha256 与登记一致。失败只给闭集原因，不带路径。
 *
 * @param {string} runsRoot
 * @param {string} runId
 * @param {{name: string, kind?: string, bytes: number, mime: string, sha256: string}} entry — readRunOutputs 验过的清单项
 * @returns {{ok: true, contentType: string, bytes: Buffer}|{ok: false, reason: "unreadable"|"too_large"|"not_image"}}
 */
export function readRunOutputImage(runsRoot, runId, entry) {
  if (entry?.kind !== undefined && entry.kind !== "image") return { ok: false, reason: "not_image" };
  const path = runOutputFilePath(runsRoot, runId, entry?.name);
  if (path === null) return { ok: false, reason: "unreadable" };
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink()) return { ok: false, reason: "unreadable" };
    if (stat.size > MEDIA_IMAGE_MAX_FILE_BYTES) return { ok: false, reason: "too_large" };
    const bytes = readFileSync(path);
    const contentType = sniffImageContentType(bytes);
    if (contentType === null || contentType !== entry.mime) return { ok: false, reason: "not_image" };
    if (bytes.length !== entry.bytes || createHash("sha256").update(bytes).digest("hex") !== entry.sha256) {
      return { ok: false, reason: "unreadable" };
    }
    return { ok: true, contentType, bytes };
  } catch {
    return { ok: false, reason: "unreadable" };
  }
}
