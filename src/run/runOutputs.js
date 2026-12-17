// src/run/runOutputs.js
//
// 生图任务的产出清单：运行收口时，按事实把本会话新生成的图拷进运行目录并写一条转录事件
// （run.outputs），主控与看板读这条事件，不再从最终答复里扒路径。
//
// 分工：
//   - 哪些目录是"本会话的生图目录"由 Backend 声明（generatedImageDirs，见 backends/codex.js、
//     backends/antigravityCli.js）；本模块只读这个能力声明，不按运行时名字分支。没有声明的
//     后端没有产出清单，行为不变。
//   - 派发时记一次目录快照（相对路径、大小、修改时间），收口时再看一次，只收新增或变化的
//     普通文件（续接会话时旧轮的图不会混进来）。
//   - 每个候选先过校验：不是链接 / 重解析点、真实路径在声明目录内、单文件与总量上限、按文件头
//     判类型（只收 png / jpeg / webp）、读得出宽高。被拒的只记数量与原因码，不记路径内容。
//   - 通过的拷到 `<运行目录>/outputs/<runId>/`，文件名由 WAO 起（`NN-<sha256 前 8 位>.<扩展名>`），
//     原名只记在事件里。WAO 只写自己的运行目录；worker 的权限一点不放开。
//
// 零第三方依赖；只 import 同层（core）模块。

import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { join, sep } from "node:path";

import { isValidRunId } from "../delivery.js";
import { findLatestBound } from "../transcript.js";
import { readImageDimensions, sniffImageContentType } from "./imageSniff.js";

/** 转录事件名（登记表 src/transcriptEvents.js）。 */
export const RUN_OUTPUTS_EVENT = "run.outputs";
/** 运行目录下放产出的子目录名：`<runDir>/outputs/<runId>/`。 */
export const RUN_OUTPUTS_DIRNAME = "outputs";
/** 单个文件的字节上限（与看板取图接口同值）。 */
export const RUN_OUTPUT_MAX_FILE_BYTES = 8 * 1024 * 1024;
/** 每个运行收几张图。 */
export const RUN_OUTPUT_MAX_FILES = 16;
/** 每个运行收的总字节。 */
export const RUN_OUTPUT_MAX_TOTAL_BYTES = 32 * 1024 * 1024;
/** 事件里被拒原因码的闭集。 */
export const RUN_OUTPUT_REJECT_REASONS = Object.freeze([
  "unsafe_dir", "not_regular_file", "outside_dir", "too_large", "not_image", "bad_dimensions",
  "unreadable", "over_file_limit", "over_total_limit",
]);

// 目录遍历的界：深度与条目数（目录不可信地大时不无限走）。
const WALK_MAX_DEPTH = 4;
const WALK_MAX_ENTRIES = 2000;
const ORIGINAL_NAME_MAX = 120;

const EXTENSION_OF = Object.freeze({ "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" });
const MIME_OF_EXTENSION = Object.freeze({ png: "image/png", jpg: "image/jpeg", webp: "image/webp" });
const OUTPUT_NAME_RE = /^(\d{2})-([0-9a-f]{8})\.(png|jpg|webp)$/;
const SHA256_RE = /^[0-9a-f]{64}$/;

const foldCase = (path) => (process.platform === "win32" ? path.toLowerCase() : path);

function isInside(realDir, realFile) {
  const dir = foldCase(realDir.endsWith(sep) ? realDir : `${realDir}${sep}`);
  return foldCase(realFile).startsWith(dir);
}

// 一个声明目录下的普通文件清单：相对路径（正斜杠）→ lstat。不进链接目录、不进跳过名单里的目录；
// 目录本身是链接或不是目录就不遍历（返回 unsafe）。
function walkDir(root, skipDirNames) {
  let rootStat;
  try {
    rootStat = lstatSync(root);
  } catch {
    return { files: new Map(), unsafe: false }; // 目录不存在：本会话没落图
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return { files: new Map(), unsafe: true };
  const files = new Map();
  let seen = 0;
  const visit = (abs, rel, depth) => {
    let entries;
    try {
      entries = readdirSync(abs, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (seen >= WALK_MAX_ENTRIES) return;
      seen += 1;
      const entryRel = rel === "" ? entry.name : `${rel}/${entry.name}`;
      const entryAbs = join(abs, entry.name);
      if (entry.isDirectory()) {
        if (depth < WALK_MAX_DEPTH && !skipDirNames.includes(entry.name)) visit(entryAbs, entryRel, depth + 1);
        continue;
      }
      try {
        files.set(entryRel, lstatSync(entryAbs));
      } catch { /* 读不到的条目当不存在 */ }
    }
  };
  visit(root, "", 1);
  return { files, unsafe: false };
}

function declaredDirs(backend, input) {
  if (typeof backend?.generatedImageDirs !== "function") return null;
  let declared;
  try {
    declared = backend.generatedImageDirs(input);
  } catch {
    return { dirs: [], skipDirNames: [] };
  }
  const dirs = Array.isArray(declared?.dirs) ? declared.dirs.filter((d) => typeof d === "string" && d.length > 0) : [];
  const skipDirNames = Array.isArray(declared?.skipDirNames) ? declared.skipDirNames.filter((n) => typeof n === "string") : [];
  return { dirs, skipDirNames };
}

/**
 * 派发时的目录快照。Backend 没有声明生图目录 → null（这个运行没有产出清单）。
 * 快照只认声明目录里此刻已有的普通文件；会话 id 还没产生的首轮，目录都还不存在，快照为空。
 *
 * @param {object} backend
 * @param {{providerSessionId?: string|null, events?: object[], agent?: object}} [input]
 * @returns {{dirs: Map<string, Map<string, {size: number, mtimeMs: number}>>}|null}
 */
export function snapshotOutputDirs(backend, input = {}) {
  const declared = declaredDirs(backend, input);
  if (declared === null) return null;
  const dirs = new Map();
  for (const dir of declared.dirs) {
    const { files } = walkDir(dir, declared.skipDirNames);
    const entries = new Map();
    for (const [rel, stat] of files) entries.set(rel, { size: stat.size, mtimeMs: stat.mtimeMs });
    dirs.set(dir, entries);
  }
  return { dirs };
}

function cleanOriginalName(rel) {
  const base = rel.slice(rel.lastIndexOf("/") + 1);
  return base.replace(/[\u0000-\u001f\u007f-\u009f]/g, "?").slice(0, ORIGINAL_NAME_MAX);
}

/**
 * 收口时收集本会话新生成的图、拷进运行目录、写 run.outputs 事件。从不抛出——收口是
 * best-effort 的事实记录，失败不改终态。
 *
 * @param {object} input
 * @param {object} input.backend — 需声明 generatedImageDirs，否则返回 null（不写事件）
 * @param {object} [input.agent]
 * @param {string|null} input.providerSessionId — 本运行的运行时会话 id（取不到传 null）
 * @param {object[]} input.events — 本运行转录事件（后端据此找子会话）
 * @param {{dirs: Map}|null} [input.baseline] — snapshotOutputDirs 的结果（缺省 = 空快照）
 * @param {string} input.runsRoot — 运行目录
 * @param {string} input.runId
 * @param {{append: Function}} input.transcript
 * @returns {Promise<{files: object[], rejected: object[]}|null>}
 */
export async function collectRunOutputs({
  backend, agent, providerSessionId, events, baseline = null, runsRoot, runId, transcript,
}) {
  try {
    const declared = declaredDirs(backend, { providerSessionId, events, agent });
    if (declared === null || !isValidRunId(runId) || typeof runsRoot !== "string" || runsRoot.length === 0) return null;

    const rejected = new Map();
    const reject = (reason) => rejected.set(reason, (rejected.get(reason) ?? 0) + 1);

    // 1. 候选：声明目录里新增或变化的普通文件。
    const candidates = [];
    for (const dir of declared.dirs) {
      const { files, unsafe } = walkDir(dir, declared.skipDirNames);
      if (unsafe) { reject("unsafe_dir"); continue; }
      const before = baseline?.dirs?.get(dir);
      for (const [rel, stat] of files) {
        const old = before?.get(rel);
        if (old !== undefined && old.size === stat.size && old.mtimeMs === stat.mtimeMs) continue;
        candidates.push({ dir, rel, abs: join(dir, ...rel.split("/")), stat });
      }
    }
    candidates.sort((a, b) => a.stat.mtimeMs - b.stat.mtimeMs || (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));

    // 2. 逐个校验、读取、判型。
    const accepted = [];
    const seenSha = new Set();
    let totalBytes = 0;
    for (const candidate of candidates) {
      if (!candidate.stat.isFile() || candidate.stat.isSymbolicLink()) { reject("not_regular_file"); continue; }
      if (accepted.length >= RUN_OUTPUT_MAX_FILES) { reject("over_file_limit"); continue; }
      if (candidate.stat.size > RUN_OUTPUT_MAX_FILE_BYTES) { reject("too_large"); continue; }
      let bytes;
      try {
        const realDir = realpathSync.native(candidate.dir);
        const realFile = realpathSync.native(candidate.abs);
        if (!isInside(realDir, realFile)) { reject("outside_dir"); continue; }
        bytes = readFileSync(realFile);
      } catch {
        reject("unreadable");
        continue;
      }
      if (bytes.length > RUN_OUTPUT_MAX_FILE_BYTES) { reject("too_large"); continue; }
      const mime = sniffImageContentType(bytes);
      if (mime === null) { reject("not_image"); continue; }
      const size = readImageDimensions(bytes, mime);
      if (size === null) { reject("bad_dimensions"); continue; }
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      if (seenSha.has(sha256)) continue; // 主会话与子会话目录里的同一张图只收一次
      if (totalBytes + bytes.length > RUN_OUTPUT_MAX_TOTAL_BYTES) { reject("over_total_limit"); continue; }
      seenSha.add(sha256);
      totalBytes += bytes.length;
      accepted.push({ bytes, mime, sha256, width: size.width, height: size.height, originalName: cleanOriginalName(candidate.rel) });
    }

    // 3. 落盘到 <运行目录>/outputs/<runId>/。
    const files = [];
    if (accepted.length > 0) {
      const outDir = join(runsRoot, RUN_OUTPUTS_DIRNAME, runId);
      mkdirSync(outDir, { recursive: true });
      for (const [index, item] of accepted.entries()) {
        const name = `${String(index + 1).padStart(2, "0")}-${item.sha256.slice(0, 8)}.${EXTENSION_OF[item.mime]}`;
        try {
          writeFileSync(join(outDir, name), item.bytes);
        } catch {
          reject("unreadable");
          continue;
        }
        files.push({
          name, originalName: item.originalName, bytes: item.bytes.length, mime: item.mime,
          width: item.width, height: item.height, sha256: item.sha256,
        });
      }
    }

    const payload = {
      files,
      rejected: [...rejected].map(([reason, count]) => ({ reason, count })),
    };
    await transcript.append(RUN_OUTPUTS_EVENT, payload);
    return payload;
  } catch {
    return null;
  }
}

/**
 * 读面：本运行最新一条 run.outputs（绑定本 runId）→ 逐字段验过形状的清单；没有这条事件 → null。
 * 形状不合的文件项丢掉（读面只信格式严格的条目）。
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
    if (match === null || file.mime !== MIME_OF_EXTENSION[match[3]] || !SHA256_RE.test(file.sha256 ?? "")
      || ![file.bytes, file.width, file.height].every((n) => Number.isSafeInteger(n) && n > 0)) continue;
    files.push({
      name: file.name,
      originalName: typeof file.originalName === "string" ? file.originalName.slice(0, ORIGINAL_NAME_MAX) : "",
      bytes: file.bytes, mime: file.mime, width: file.width, height: file.height, sha256: file.sha256,
    });
  }
  const rejected = [];
  for (const item of Array.isArray(event.rejected) ? event.rejected : []) {
    if (RUN_OUTPUT_REJECT_REASONS.includes(item?.reason) && Number.isSafeInteger(item.count) && item.count > 0) {
      rejected.push({ reason: item.reason, count: item.count });
    }
  }
  return { files, rejected };
}

/** 产出文件的磁盘路径；名字形状不对或 runId 不合法 → null（调用方只给转录里验过的名字）。 */
export function runOutputFilePath(runsRoot, runId, name) {
  if (typeof runsRoot !== "string" || runsRoot.length === 0 || !isValidRunId(runId) || !OUTPUT_NAME_RE.test(name ?? "")) return null;
  return join(runsRoot, RUN_OUTPUTS_DIRNAME, runId, name);
}

/** 名字是不是 WAO 起的产出文件名形状（看板查询参数用）。 */
export const isRunOutputName = (name) => typeof name === "string" && OUTPUT_NAME_RE.test(name);

/**
 * 看板取图：读一个转录里登记过的产出文件，校验照旧——普通文件（不是链接）、大小不超上限且与登记一致、文件头判出的
 * 类型与登记一致、sha256 与登记一致。失败只给闭集原因，不带路径。
 *
 * @param {string} runsRoot
 * @param {string} runId
 * @param {{name: string, bytes: number, mime: string, sha256: string}} entry — readRunOutputs 验过的清单项
 * @returns {{ok: true, contentType: string, bytes: Buffer}|{ok: false, reason: "unreadable"|"too_large"|"not_image"}}
 */
export function readRunOutputImage(runsRoot, runId, entry) {
  const path = runOutputFilePath(runsRoot, runId, entry?.name);
  if (path === null) return { ok: false, reason: "unreadable" };
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink()) return { ok: false, reason: "unreadable" };
    if (stat.size > RUN_OUTPUT_MAX_FILE_BYTES) return { ok: false, reason: "too_large" };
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
