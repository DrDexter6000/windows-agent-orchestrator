// src/run/runOutputs.js
//
// 生图任务的产出清单：运行收口时，按事实把本会话新生成的图拷进运行目录并写一条转录事件
// （run.outputs），主控与看板读这条事件，不再从最终答复里扒路径。
//
// 分工：
//   - 哪些目录是"本会话的生图目录"由 Backend 声明（generatedImageDirs，见 backends/codex.js、
//     backends/antigravityCli.js；agy 只收主会话目录，子代理另存的图不收）；本模块只读这个能力
//     声明，不按运行时名字分支。没有声明的后端没有产出清单，行为不变。
//   - 派发时记一次目录快照（相对路径、大小、修改时间），收口时再看一次，只收新增或变化的
//     普通文件（续接会话时旧轮的图不会混进来）。
//   - 每个候选先过校验：不是链接 / 重解析点、真实路径在声明目录内、单文件与总量上限、按文件头
//     判类型（只收 png / jpeg / webp）、读得出宽高。被拒的只记数量与原因码，不记路径内容。
//   - 通过的拷到 `<运行目录>/outputs/<runId>/`，文件名由 WAO 起（`NN-<sha256 前 8 位>.<扩展名>`），
//     原名只记在事件里。WAO 只写自己的运行目录；worker 的权限一点不放开。
//
// 已知局限：终态写入后、run.outputs 清单写入前崩溃时，恢复路径不补记清单（该轮无产出清单，看板退回读交付）。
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
  "unsafe_dir", "snapshot_uncertain", "baseline_missing", "already_exists",
  "not_regular_file", "outside_dir", "too_large", "not_image", "bad_dimensions",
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

function defaultFsOps(fsOps = {}) {
  return {
    lstatSync: fsOps?.lstatSync ?? lstatSync,
    readdirSync: fsOps?.readdirSync ?? readdirSync,
    readFileSync: fsOps?.readFileSync ?? readFileSync,
    realpathNative: fsOps?.realpathNative ?? realpathSync.native,
    mkdirSync: fsOps?.mkdirSync ?? mkdirSync,
    writeFileSync: fsOps?.writeFileSync ?? writeFileSync,
  };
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
  if (typeof backend?.generatedImageDirs !== "function") return null;
  let declared;
  try {
    declared = backend.generatedImageDirs(input);
  } catch {
    return { dirs: [], skipDirNames: [], uncertain: true };
  }
  const dirs = Array.isArray(declared?.dirs) ? declared.dirs.filter((d) => typeof d === "string" && d.length > 0) : [];
  const skipDirNames = Array.isArray(declared?.skipDirNames) ? declared.skipDirNames.filter((n) => typeof n === "string") : [];
  return { dirs, skipDirNames, uncertain: false };
}

/**
 * 派发时的目录快照。Backend 没有声明生图目录 → null（这个运行没有产出清单）。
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
 * 收口时收集本会话新生成的图、拷进运行目录、写 run.outputs 事件。从不抛出——收口是
 * best-effort 的事实记录，失败不改终态。
 *
 * @param {object} input
 * @param {object} input.backend — 需声明 generatedImageDirs，否则返回 null（不写事件）
 * @param {object} [input.agent]
 * @param {string|null} input.providerSessionId — 本运行的运行时会话 id（取不到传 null）
 * @param {object[]} [input.events] — 本运行转录事件（后端可选参考）
 * @param {{dirs: Map}|null} [input.baseline] — snapshotOutputDirs 的结果（缺省 = 空快照）
 * @param {string} input.runsRoot — 运行目录
 * @param {string} input.runId
 * @param {{append: Function}} input.transcript
 * @returns {Promise<{files: object[], rejected: object[]}|null>}
 */
export async function collectRunOutputs({
  backend, agent, resolvedCredentials = null, providerSessionId, events, baseline = null, runsRoot, runId, transcript, fsOps,
}) {
  try {
    const declared = declaredDirs(backend, { providerSessionId, events, agent, resolvedCredentials });
    if (declared === null || !isValidRunId(runId) || typeof runsRoot !== "string" || runsRoot.length === 0) return null;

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
        const realDir = fs.realpathNative(candidate.dir);
        const realFile = fs.realpathNative(candidate.abs);
        if (!isInside(realDir, realFile)) { reject("outside_dir"); continue; }
        bytes = fs.readFileSync(realFile);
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
      if (seenSha.has(sha256)) continue; // 多个声明目录或副本里内容相同的同一张图只收一次
      if (totalBytes + bytes.length > RUN_OUTPUT_MAX_TOTAL_BYTES) { reject("over_total_limit"); continue; }
      seenSha.add(sha256);
      totalBytes += bytes.length;
      accepted.push({ bytes, mime, sha256, width: size.width, height: size.height, originalName: cleanOriginalName(candidate.rel) });
    }

    // 3. 以独占创建方式落盘到 <运行目录>/outputs/<runId>/：目标已存在就跳过并记原因码，绝不覆盖。
    const files = [];
    if (accepted.length > 0) {
      const outDir = runOutputsDir(runsRoot, runId);
      fs.mkdirSync(outDir, { recursive: true });
      for (const [index, item] of accepted.entries()) {
        const name = `${String(index + 1).padStart(2, "0")}-${item.sha256.slice(0, 8)}.${EXTENSION_OF[item.mime]}`;
        try {
          fs.writeFileSync(join(outDir, name), item.bytes, { flag: "wx" });
        } catch (err) {
          reject(err?.code === "EEXIST" ? "already_exists" : "unreadable");
          continue;
        }
        files.push({
          name, originalName: item.originalName, bytes: item.bytes.length, mime: item.mime,
          width: item.width, height: item.height, sha256: item.sha256,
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
