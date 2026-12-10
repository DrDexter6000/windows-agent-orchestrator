// src/projectBuckets.js
//
// TD-190 D2-②b（规格 v2.2，决定 0050/0051 批）：runs/ 转录**目录分桶**的写侧
// 权威与读侧解析链。落位说明（对规格 §2 的一处有意偏离）：规格写的是
// transcript.js，但 transcript.js 是形状/常数 SSOT——分桶解析是独立权威职责，
// 归入与 transcript.js 同层（layering core 桶）的本模块，不把读写权威混进
// 形状模块。
//
// 布局：新 run 转录写 `runs/projects/<slug>/<runId>.jsonl`；保留桶
// `_sandbox|_scratch|_unattributed`；旧平铺 `runs/<runId>.jsonl` 只读兼容
//（D3 实迁另窗）。`.owner-<runId>`、复用状态等跨项目资产常驻中心根；
// `.claims/<runId>.g<N>` 是新 runId 的中心原子仲裁代际文件（并发首建竞态修复，六轮终法）。
//
// 桶名权威链（§6.1/§6.11-5）：key→slug 由**中心索引**（runs/projects/
// .index.json，缓存）+ **桶内 `.project.json`**（权威、可重建索引）承载；
// 索引/记录给出的 slug 一律过安全形状校验（SAFE_BUCKET_SLUG_RE——拒绝
// 路径分隔符与 `..` 越权）。读侧 cwdHint 只准经索引找桶，**不按现行规则
// 重推桶名**；写侧才派生新桶。碰撞（不同 key 同 slug）→ 校验 full key
// 拒绝并**加长哈希**（8→10→12…hex，扩长形状恒过 FACT_BUCKET_RE 校验器）；
// 老桶永不改名（冻结意图）。
//
// 读侧解析链（§2，opus 顺序）：①cwdHint→桶（经索引）→②旧平铺→③全桶扫
// 描兜底（决定 0100：扫描不设上限，查重总是完整的）。重复检测统一规则（验
// 收批修复）：收集全部层命中（hint 桶+平铺+扫描桶），sha256 全同→单一返回
// （优先级 hint 桶>字典序桶>平铺）；任一哈希读失败或哈希不同→具名硬错（不
// 判同、不择一）。桶数增长只由 lead_preflight 的提示阈值观测（见
// PROJECT_BUCKET_HINT_THRESHOLD），解析链自身不因桶数截断或拒绝。
// 同步实现（对规格 async 的一处有意偏离）：本地 fs 全同步可用，48 个消费点
// 多在同步上下文，免控制流重写；行为边界不变。

import { createHash, randomUUID } from "node:crypto";
import { tmpdir as osTmpdir } from "node:os";
import * as fsDefault from "node:fs";
import { join } from "node:path";
import { transcriptPathFor } from "./transcript.js";
import {
  identifyProjectFromCwd,
  isReservedBucketSlug,
  productionProjectIo,
  readGitFileBounded,
  PROJECT_IDENTITY_RULES_VERSION,
} from "./projectIdentity.js";

export const PROJECTS_DIRNAME = "projects";
export const PROJECT_INDEX_NAME = ".index.json";
export const PROJECT_RECORD_NAME = ".project.json";
export const CLAIMS_DIRNAME = ".claims";
/**
 * 索引/记录给出的桶 slug 安全形状（验收批修复）：必须以字母数字开头、只含
 * [A-Za-z0-9._-]——`..`、`../../outside`、绝对/相对路径成分一律拒绝（索引是
 * 可手改的缓存文件，不得成为路径注入面）。FACT_BUCKET_RE 兼容（事实校验器
 * 可接受本形状的子集），比 projectIdentity 的记录形状校验更严（那侧管事实，
 * 这侧管路径安全）。
 */
export const SAFE_BUCKET_SLUG_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/;
/**
 * lead_preflight 桶数提示阈值（决定 0100）：runs/projects/ 一层桶目录数超过
 * 该值时 preflight 加一条 observation。它只是提示阈值——解析链扫描全部桶，
 * 不设扫描上限，也不据此拒绝任何操作。
 */
export const PROJECT_BUCKET_HINT_THRESHOLD = 64;
export const PROJECT_RECORD_RETRIES = 3;
/** 桶记录并发半写重读的同步退避间隔（ms）——紧循环重读对半写窗口无效。 */
export const PROJECT_RECORD_RETRY_BACKOFF_MS = 20;

/** 具名错误闭集（closed-set；消费者按 code 分支，不 parse 文案）。 */
export const TRANSCRIPT_RESOLUTION_ERROR_CODES = Object.freeze([
  "transcript-resolution-conflict",
  "transcript-not-found",
]);

export class TranscriptResolutionError extends Error {
  constructor(code, detail) {
    super(`${code}: ${detail}`);
    this.name = "TranscriptResolutionError";
    this.code = code;
    this.detail = detail;
  }
}

function defaultIo(io = {}) {
  return {
    mkdirSync: io.mkdirSync ?? fsDefault.mkdirSync,
    existsSync: io.existsSync ?? fsDefault.existsSync,
    readFileSync: io.readFileSync ?? fsDefault.readFileSync,
    writeFileSync: io.writeFileSync ?? fsDefault.writeFileSync,
    readdirSync: io.readdirSync ?? fsDefault.readdirSync,
    statSync: io.statSync ?? fsDefault.statSync,
    // 决定 0099 R8：realpath 与读文件的缺省都取写侧那份生产实现（win32 的
    // realpath 用 .native，返回盘上大小写）——R8 的 basename 比较区分大小写，两侧
    // realpath 实现不同时，同一个链接工作树 cwd 会推出不同的 key。
    realpath: io.realpath ?? productionProjectIo().realpath,
    tmpdir: io.tmpdir ?? osTmpdir(),
    readGitFile: io.readGitFile ?? readGitFileBounded,
    openSync: io.openSync ?? fsDefault.openSync,
    readSync: io.readSync ?? fsDefault.readSync,
    closeSync: io.closeSync ?? fsDefault.closeSync,
    rmSync: io.rmSync ?? fsDefault.rmSync,
    sha256: io.sha256 ?? ((p) => createHash("sha256").update(fsDefault.readFileSync(p, "utf8"), "utf8").digest("hex")),
    sleepSync: io.sleepSync ?? ((ms) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }),
  };
}

/** 索引/记录给出的 slug 是否安全可用（形状+非保留名；路径成分拒绝）。 */
function isSafeBucketSlug(slug) {
  return typeof slug === "string" && SAFE_BUCKET_SLUG_RE.test(slug) && !isReservedBucketSlug(slug);
}

export function projectsDirFor(runDir) {
  return join(runDir, PROJECTS_DIRNAME);
}

// ─────────────────────────────────────────────────────────────────────────────
// 中心索引（缓存；权威 = 各桶 .project.json；损坏→扫描重建，不吞成 missing）
// ─────────────────────────────────────────────────────────────────────────────

function readProjectRecord(bucketDir, io) {
  // §6.11-6：wx 创建成功 ≠ 内容完整可读（并发半写）——有界重读+同步退避
  //（紧循环对半写窗口无效）；持续失败 = 显式错误，不得认作碰撞另建桶。
  let lastErr = null;
  for (let attempt = 0; attempt < PROJECT_RECORD_RETRIES; attempt++) {
    if (attempt > 0) io.sleepSync(PROJECT_RECORD_RETRY_BACKOFF_MS);
    try {
      return JSON.parse(io.readFileSync(join(bucketDir, PROJECT_RECORD_NAME), "utf8"));
    } catch (e) {
      lastErr = e;
    }
  }
  throw new TranscriptResolutionError(
    "transcript-resolution-conflict",
    `project record unreadable after ${PROJECT_RECORD_RETRIES} reads: ${join(bucketDir, PROJECT_RECORD_NAME)} (${lastErr?.message ?? "unknown"})`,
  );
}

/** strict 枚举的存在判定：只有 ENOENT 算不存在，其余 stat 失败抛出（existsSync 会把它们吞成 false）。 */
function existsOrThrow(io, p) {
  try {
    io.statSync(p);
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
}

/**
 * 桶目录枚举（内部；两个读法共用的唯一实现）。除看到的桶外，还把**stat 读不出**
 * 的桶作为事实返回：ENOENT 是竞态删除（如实跳过），其余错误（如 EACCES）说明
 * 这个桶可能在、只是这次看不到——读侧解析链据此把"看不全"告诉调用方（内容不变，
 * 只是多一个事实），依赖"读全了"才动手的调用方（独立复用槽回收）据此保留。
 * strict 保持既有 fail-closed：非 ENOENT 的 stat 失败直接抛出。
 * @returns {{dirs: Array<{name: string, dir: string}>, unreadableBuckets: string[]}}
 */
function listBucketDirsDetailed(runDir, io, { strict = false } = {}) {
  const root = projectsDirFor(runDir);
  const dirs = [];
  const unreadableBuckets = [];
  if (!(strict ? existsOrThrow(io, root) : io.existsSync(root))) return { dirs, unreadableBuckets };
  for (const name of io.readdirSync(root)) {
    if (name === PROJECT_INDEX_NAME) continue;
    const p = join(root, name);
    try {
      if (io.statSync(p).isDirectory()) dirs.push({ name, dir: p });
    } catch (error) {
      if (error?.code === "ENOENT") continue; // 竞态删除：如实跳过
      if (strict) throw error; // fail-closed 的调用方不能把读不出的桶当作不存在
      unreadableBuckets.push(p);
    }
  }
  return { dirs, unreadableBuckets };
}

function listBucketDirs(runDir, io, options) {
  return listBucketDirsDetailed(runDir, io, options).dirs;
}

/**
 * 数 runs/projects/ 下的桶目录个数（决定 0100：lead_preflight 的桶数提示用；
 * 与解析链同款口径——.index.json 不算桶，projects/ 不存在算 0）。读不出
 * （如 readdirSync 失败）抛错，由调用方决定是否吞掉。
 */
export function countProjectBuckets(runDir, { io } = {}) {
  return listBucketDirs(runDir, defaultIo(io)).length;
}

/**
 * 每个桶一条项目记录（只读；Owner 读模型的项目列表与运行归属名字都用它）：
 *   - 带 `.project.json` 的桶：`{ slug, displayName, reserved: false }`——slug 取
 *     目录名（位置事实；目录名不是安全形状时退回记录里的 slug，再不行为 null），
 *     displayName 取记录里的值（记录里没有、或记录读不出 → null）；
 *   - 没有记录的桶：保留桶（`_sandbox` / `_scratch` / `_unattributed`）
 *     `reserved: true`、displayName 恒 null（它们不是项目，不编造名字）；其余
 *     无记录目录 `reserved: false`。
 * 不携带记录里的 key（那是绝对路径）。单条记录损坏不抛——那一条的 displayName
 * 如实为 null，别的桶照常返回。projects/ 不存在 → 空数组。按 slug 码元序排序。
 */
export function listProjectRecords(runDir, { io } = {}) {
  const i = defaultIo(io);
  const out = [];
  for (const { name, dir } of listBucketDirs(runDir, i)) {
    let record = null;
    try {
      // 只有 ENOENT 才是"没有记录"（保留桶）：先判存在，免得对它们走重读退避。
      if (existsOrThrow(i, join(dir, PROJECT_RECORD_NAME))) record = readProjectRecord(dir, i);
    } catch {
      record = null;
    }
    out.push({
      slug: SAFE_BUCKET_SLUG_RE.test(name)
        ? name
        : (record && isSafeBucketSlug(record.slug) ? record.slug : null),
      displayName: record && typeof record.displayName === "string" ? record.displayName : null,
      reserved: record === null && isReservedBucketSlug(name),
    });
  }
  return out.sort((a, b) => {
    const left = a.slug ?? "\uffff";
    const right = b.slug ?? "\uffff";
    return left < right ? -1 : left > right ? 1 : 0;
  });
}

/** key→slug 索引读取；损坏/缺失/forceRebuild → 扫描 .project.json 重建（权威重建缓存）。 */
export function loadBucketIndex(runDir, { io, forceRebuild = false } = {}) {
  const i = defaultIo(io);
  const idxPath = join(projectsDirFor(runDir), PROJECT_INDEX_NAME);
  if (!forceRebuild) {
    try {
      const parsed = JSON.parse(i.readFileSync(idxPath, "utf8"));
      if (parsed && typeof parsed === "object" && parsed.entries && typeof parsed.entries === "object") {
        return { entries: parsed.entries, rebuilt: false };
      }
    } catch { /* 损坏 → 重建 */ }
  }
  const entries = {};
  const unreadableBuckets = [];
  for (const { dir } of listBucketDirs(runDir, i)) {
    // 四轮 B：wx 创建与内容落盘之间的半写窗口（另一新 key 写者并发重建时
    // 可见空文件）≠损坏——非 ENOENT 读错误与解析失败都走**有界重读+退避**
    //（与 readProjectRecord 同纪律），重读仍失败才计不可读（三轮 sol②语义）。
    let rec = null;
    let unreadable = false;
    for (let retry = 0; retry < PROJECT_RECORD_RETRIES && rec === null && !unreadable; retry++) {
      if (retry > 0) i.sleepSync(PROJECT_RECORD_RETRY_BACKOFF_MS);
      try {
        const raw = i.readFileSync(join(dir, PROJECT_RECORD_NAME), "utf8");
        rec = JSON.parse(raw);
      } catch (e) {
        if (e?.code === "ENOENT") { rec = false; break; } // 无记录文件=保留桶，不入索引
        if (retry === PROJECT_RECORD_RETRIES - 1) unreadable = true;
      }
    }
    if (rec === false) continue;
    if (unreadable || rec === null) {
      unreadableBuckets.push(dir);
      continue;
    }
    // 验收批修复：记录给出的 slug 过安全形状（路径成分拒绝）；无效条目
    // 如实跳过（缓存重建），写侧命中路径仍会核验桶内权威。
    if (rec && typeof rec.key === "string" && isSafeBucketSlug(rec.slug)) entries[rec.key] = rec.slug;
  }
  return { entries, rebuilt: true, unreadableBuckets };
}

function saveBucketIndex(runDir, entries, io) {
  try {
    io.mkdirSync(projectsDirFor(runDir), { recursive: true });
    io.writeFileSync(join(projectsDirFor(runDir), PROJECT_INDEX_NAME),
      JSON.stringify({ version: 1, updatedAt: new Date().toISOString(), entries }, null, 2), "utf8");
  } catch { /* 索引写失败不阻断（缓存可重建） */ }
}

// ─────────────────────────────────────────────────────────────────────────────
// 写侧：resolveRunDirForWrite（桶只在这里决定/创建；调用方拿到目录后显式传递）
// ─────────────────────────────────────────────────────────────────────────────

/** 缓存/重建索引给出的 slug 是否可作为既有桶使用（安全形状+目录存在+权威核验）。 */
function confirmedBucketFor(runDir, key, slug, i, { onUnreadable = "null" } = {}) {
  if (!isSafeBucketSlug(slug)) return null; // `..`/分隔符/保留名——路径成分拒绝
  const dir = join(projectsDirFor(runDir), slug);
  if (!i.existsSync(dir)) return null;
  let rec;
  try {
    rec = readProjectRecord(dir, i);
  } catch (e) {
    // 复验 sol④：**写侧**（onUnreadable=throw）遇不可读权威记录=硬错——吞掉
    // 后落入新建分支会给同 key 建第二桶（sol 探针实证）。读侧 hint（null）维
    // 持降级（回落扫描层仍可定位转录——记录损坏不阻断读取）。
    if (onUnreadable === "throw") throw e;
    return null;
  }
  if (rec?.key !== key) return null; // 权威=.project.json
  return dir;
}

/**
 * 为一次新写入决定转录目录（写侧唯一入口）。
 *
 * @param {string} runDir 中心状态根（runs/）——.owner 心跳文件/索引所在。
 * @param {object} identity identifyProjectFromCwd 输出（kind=project 需 key+displayName）。
 * @returns {{transcriptDir: string, bucket: string, kind: string}}
 *   bucket=最终写入位置（碰撞加长哈希后的最终 slug；事实里的 bucket 必须记这个值——
 *   该形状恒过 identityOfFirstEvent 的 FACT_BUCKET_RE 校验器，验收批 M2）。
 */
export function resolveRunDirForWrite(runDir, identity, { io } = {}) {
  const i = defaultIo(io);
  if (!runDir || typeof runDir !== "string") throw new Error("resolveRunDirForWrite: runDir required");
  if (!identity || typeof identity !== "object" || typeof identity.kind !== "string") {
    throw new Error("resolveRunDirForWrite: identity object with kind required");
  }
  if (identity.kind === "sandbox" || identity.kind === "scratch" || identity.kind === "unattributed") {
    const bucket = identity.kind === "sandbox" ? "_sandbox" : identity.kind === "scratch" ? "_scratch" : "_unattributed";
    const dir = join(projectsDirFor(runDir), bucket);
    i.mkdirSync(dir, { recursive: true });
    return { transcriptDir: dir, bucket, kind: identity.kind };
  }
  if (identity.kind !== "project") throw new Error(`resolveRunDirForWrite: unknown identity kind ${JSON.stringify(identity.kind)}`);
  if (typeof identity.key !== "string" || identity.key.length === 0 || typeof identity.displayName !== "string") {
    throw new Error("resolveRunDirForWrite: project identity requires key + displayName");
  }

  // 先写者胜：缓存索引命中 → 安全形状+桶内权威核验后沿用旧桶（冻结；永不按
  // 新规则重推）。核验不过**或索引缺 key** → 权威重建一次再查（三轮 R1：索引
  // 是整读整写的缓存，并发写会丢条目——缺 key 不重建直接新建=同 key 双桶，
  // opus 探针实证；重建读全部 .project.json，代价=每新 key 首建多一遍扫描）。
  const { entries } = loadBucketIndex(runDir, { io: i });
  if (typeof entries[identity.key] === "string") {
    const hit = confirmedBucketFor(runDir, identity.key, entries[identity.key], i, { onUnreadable: "throw" });
    if (hit !== null) return { transcriptDir: hit, bucket: basename(hit), kind: "project" };
  }
  const rebuilt = loadBucketIndex(runDir, { io: i, forceRebuild: true });
  if (rebuilt.unreadableBuckets.length > 0) {
    // 三轮 sol②：写侧 fail-closed——重建遇不可读权威记录=硬错（吞掉会给同
    // key 另建桶）。读取/索引缓存不受影响（重建仅写路径触发）。
    throw new TranscriptResolutionError("transcript-resolution-conflict",
      `project record unreadable during index rebuild (write-side fail-closed): ${rebuilt.unreadableBuckets.join(" | ")}`);
  }
  if (typeof rebuilt.entries[identity.key] === "string") {
    const hit2 = confirmedBucketFor(runDir, identity.key, rebuilt.entries[identity.key], i, { onUnreadable: "throw" });
    if (hit2 !== null) {
      // 四轮 C：重建找回的条目**回写索引**——否则该 key 每次写都全量扫描
      // 且每次暴露在半写误读面下。
      saveBucketIndex(runDir, rebuilt.entries, i);
      return { transcriptDir: hit2, bucket: basename(hit2), kind: "project" };
    }
  }
  // 新桶候选链（M2）：`<displayName>-<sha256(key)[0:n]>`，n=8→10→12…64——
  // 加长的是哈希段，形状恒过 FACT_BUCKET_RE（`-[0-9a-f]{8,}$`）；displayName
  // 首段是 Windows 保留名时全链加 `0-` 前缀（破首段，同时过三校验器）。
  const root = projectsDirFor(runDir);
  const hash = createHash("sha256").update(identity.key, "utf8").digest("hex");
  const candidates = [];
  for (let n = 8; n <= hash.length; n += 2) candidates.push(`${identity.displayName}-${hash.slice(0, n)}`);
  if (candidates.some((c) => isReservedBucketSlug(c))) {
    // displayName 首段为 Windows 保留设备名（aux/con/nul/…）：加 "0-" 前缀破
    // 首段——同时通过 SAFE_BUCKET_SLUG_RE、FACT_BUCKET_RE 与保留名三校验。
    for (let k = 0; k < candidates.length; k++) candidates[k] = `0-${candidates[k]}`;
  }
  i.mkdirSync(root, { recursive: true });
  for (let ci = 0; ci < candidates.length; ci++) {
    const slug = candidates[ci];
    const dir = join(root, slug);
    if (!i.existsSync(dir)) i.mkdirSync(dir, { recursive: true });
    const recordPath = join(dir, PROJECT_RECORD_NAME);
    if (!i.existsSync(recordPath)) {
      try {
        // wx 独占创建（§6.2）：并发新建同桶只有一个成功；失败方走读取校验。
        const record = { key: identity.key, slug, displayName: identity.displayName, rulesVersion: PROJECT_IDENTITY_RULES_VERSION, createdAt: new Date().toISOString(), aliases: [] };
        i.writeFileSync(recordPath, JSON.stringify(record, null, 2), { encoding: "utf8", flag: "wx" });
      } catch (e) {
        if (e?.code !== "EEXIST") throw e;
      }
    }
    if (readProjectRecord(dir, i)?.key === identity.key) {
      rebuilt.entries[identity.key] = slug; // 四轮 C：保存重建后的权威集（含找回条目）
      saveBucketIndex(runDir, rebuilt.entries, i);
      return { transcriptDir: dir, bucket: slug, kind: "project" };
    }
    // 真·碰撞（不同 key 同 slug）→ 下一候选（更长哈希；永不覆盖既有记录）。
  }
  throw new TranscriptResolutionError("transcript-resolution-conflict",
    `bucket slug collision not resolvable after ${candidates.length} hash lengths for key ${identity.key}`);
}

/**
 * 新建转录桶目录路径长度的上界（零副作用，与 resolveRunDirForWrite 的命名规则同源）：
 * 沙箱/草稿/未归属桶名固定，项目桶取最坏情形——保留名 "0-" 前缀 + displayName +
 * "-" + 全长 64 位哈希。给派发前的命令行预算预判用（预判要在写任何东西之前给出
 * 保守结论，而真实桶要等 claim 之后才定）。
 *
 * @returns {number}
 */
export function maxNewTranscriptDirLength(runDir, identity) {
  const root = projectsDirFor(runDir);
  if (identity?.kind === "sandbox" || identity?.kind === "scratch" || identity?.kind === "unattributed") {
    const bucket = identity.kind === "sandbox" ? "_sandbox" : identity.kind === "scratch" ? "_scratch" : "_unattributed";
    return join(root, bucket).length;
  }
  const displayName = typeof identity?.displayName === "string" ? identity.displayName : "";
  return join(root, `0-${displayName}-${"0".repeat(64)}`).length;
}

/** basename 助手（避免再引 node:path 的第二个具名导入形状）。 */
function basename(p) {
  const parts = String(p).replace(/\\/g, "/").split("/");
  return parts[parts.length - 1] || p;
}

export const CLAIM_STALE_MS = 10 * 60_000;

function listClaimGenerations(i, claimsDir, runId) {
  const prefix = `${runId}.g`;
  const gens = [];
  try {
    for (const name of i.readdirSync(claimsDir)) {
      if (!name.startsWith(prefix)) continue;
      const tail = name.slice(prefix.length);
      const m = tail.match(/^(\d+)(\.released)?$/);
      if (m) gens.push({ gen: Number(m[1]), released: Boolean(m[2]), name });
    }
  } catch (e) {
    // 七轮 F7-2：目录读取失败≠无代际（吞错=首建=可能重建已删代号=双持有
    // 者）——除 ENOENT（目录确不存在）外一律向上抛（fail-closed）。
    if (e?.code !== "ENOENT") throw e;
  }
  return gens;
}

function tryClaimGeneration(i, claimsDir, runId, gen) {
  const nonce = randomUUID();
  try {
    const payload = JSON.stringify({
      pid: typeof process !== "undefined" ? process.pid : null,
      claimedAt: new Date().toISOString(),
      nonce,
    });
    i.writeFileSync(join(claimsDir, `${runId}.g${gen}`), payload, { encoding: "utf8", flag: "wx" });
    return { ok: true, nonce };
  } catch (e) {
    // 六轮 F1 延伸：Windows 删除挂起/权限态下 wx 可能得 EPERM/EACCES——
    // 全部按"忙"处理（claimed:false），绝不把原始错误抛给调用方；真实权限
    // 问题会被误报为并发冲突——文案已注明（TD-245 在册取舍）。
    if (e?.code === "EEXIST" || e?.code === "EPERM" || e?.code === "EACCES" || e?.code === "EBUSY") {
      return { ok: false, nonce: null };
    }
    throw e;
  }
}

export function claimRunIdForWrite(runDir, runId, { io, staleAfterMs = CLAIM_STALE_MS } = {}) {
  const i = defaultIo(io);
  if (!runDir || typeof runDir !== "string") throw new Error("claimRunIdForWrite: runDir required");
  if (!runId || typeof runId !== "string") throw new Error("claimRunIdForWrite: runId required");
  const claimsDir = join(runDir, CLAIMS_DIRNAME);
  i.mkdirSync(claimsDir, { recursive: true });

  const byGen = new Map();
  let maxGen = -1;
  let gens;
  try {
    gens = listClaimGenerations(i, claimsDir, runId);
  } catch {
    // 七轮 F7-2（终形）：枚举失败（非 ENOENT）=状态不可知——fail-closed 返回
    // 未获仲裁（不让原始 IO 错击穿 dispatch 的具名冲突路径）。
    return { claimed: false, nonce: null };
  }
  for (const g of gens) {
    if (!byGen.has(g.gen)) byGen.set(g.gen, { released: false });
    if (g.released) byGen.get(g.gen).released = true;
    maxGen = Math.max(maxGen, g.gen);
  }

  // 首建（无任何代际）。
  if (maxGen < 0) {
    const r = tryClaimGeneration(i, claimsDir, runId, 0);
    if (r.ok) return { claimed: true, nonce: r.nonce };
    // 首建 wx 失败=并发首建者已建 g0 → 按既有档路径由调用方重解析。
    return { claimed: false, nonce: null };
  }

  // 抢占评估：最大代已 released → 直接下一代；未 released → 按 mtime 陈旧
  // （一次性 TTL，不续期——与 .owner 心跳的持续刷新语义不同）才下一代。
  const maxPath = join(claimsDir, `${runId}.g${maxGen}`);
  const top = byGen.get(maxGen);
  let free = top.released;
  if (!free) {
    try {
      const age = Date.now() - i.statSync(maxPath).mtimeMs;
      if (Number.isFinite(age) && age > staleAfterMs) free = true;
    } catch { /* stat 失败按持有中（fail-closed） */ }
  }
  if (!free) return { claimed: false, nonce: null };

  const attempt = tryClaimGeneration(i, claimsDir, runId, maxGen + 1);
  if (attempt.ok) {
    // 七轮 F7-1/F7-2：**不做旧代清理**——删除会让代号可被迟到写者 wx 复用
    //（两席探针实锤：A 停在 readdir→wx 之间，B 建新代+清理+释放后 A 重建旧
    // 代成功=双持有者）。"创建即仲裁"只在名字从未被删过时成立；代文件永不
    // 删除（每 runId 每轮多两个小文件，增长可忽略——g0 本来就不删）。
    return { claimed: true, nonce: attempt.nonce };
  }
  // EEXIST=并发写者已建同代（wx 单胜者）→ fail-closed。
  return { claimed: false, nonce: null };
}

/** 只读：runId 当前最大代的年龄（ms；无代际/不可读=null）。七轮 F7-3——
 * dispatch/manager 的冲突文案年龄提示经此读取（旧 .claims/<runId> 路径已亡）。 */
export function claimAgeMs(runDir, runId, { io } = {}) {
  const i = defaultIo(io);
  try {
    const gens = listClaimGenerations(i, join(runDir, CLAIMS_DIRNAME), runId);
    let maxGen = -1;
    for (const g of gens) maxGen = Math.max(maxGen, g.gen);
    if (maxGen < 0) return null;
    const age = Date.now() - i.statSync(join(runDir, CLAIMS_DIRNAME, `${runId}.g${maxGen}`)).mtimeMs;
    return Number.isFinite(age) ? age : null;
  } catch {
    return null;
  }
}

/**
 * 释放（六轮终法）：持有者对**当前最大代**追加 `.released` 标记——绝不删除
 * 代文件（删除才是 ABA 之源）。nonce 匹配才标记（慢持有者不越权）；整体
 * best-effort（任何异常吞掉——首条事实落盘后的释放绝不中止派发）。
 */
export function releaseRunIdClaim(runDir, runId, { io, nonce = null } = {}) {
  try {
    const i = defaultIo(io);
    const claimsDir = join(runDir, CLAIMS_DIRNAME);
    const gens = listClaimGenerations(i, claimsDir, runId);
    if (gens.length === 0) return;
    let maxGen = -1;
    for (const g of gens) maxGen = Math.max(maxGen, g.gen);
    if (nonce !== null) {
      try {
        const parsed = JSON.parse(i.readFileSync(join(claimsDir, `${runId}.g${maxGen}`), "utf8"));
        if (parsed?.nonce !== nonce) return; // 不是自己的代（已被抢占）——不标记
      } catch { return; /* 不可读=不标记（TTL 自愈） */ }
    }
    try {
      i.writeFileSync(join(claimsDir, `${runId}.g${maxGen}.released`), new Date().toISOString(), { encoding: "utf8", flag: "wx" });
    } catch { /* 已标记/忙=已释放语义（幂等） */ }
  } catch { /* 整体 best-effort：残留 claim 只影响该 runId 的重试提示 */ }
}

// ─────────────────────────────────────────────────────────────────────────────
// 事实构造（§6.1：事实里的 bucket 记**最终写入位置**，不是派生建议值）
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 由写侧决定结果构造首事件归属事实（与 projectIdentity.projectFactFromCwd
 * 同形，但 project 桶名取 resolveRunDirForWrite 的最终值——碰撞扩长后不回写
 * 已落事实的顺序问题由此消除：先定目录，再落事实）。
 */
export function projectFactForWrite(identity, resolved) {
  const base = { kind: identity.kind, rulesVersion: PROJECT_IDENTITY_RULES_VERSION };
  if (identity.kind === "project") {
    return { ...base, key: identity.key, bucket: resolved.bucket };
  }
  if (identity.kind === "sandbox") {
    return { ...base, key: "_sandbox", harness: identity.harness, worktreeName: identity.worktreeName, ...(identity.repoHint !== undefined ? { repoHint: identity.repoHint } : {}) };
  }
  if (identity.kind === "scratch") return { ...base, key: "_scratch" };
  return { ...base, reason: identity.reason };
}

/** 读转录首行的归属事实（有界 8KB 头读；无/坏形状 → null，不猜）。 */
export function readFirstProjectFact(transcriptPath, { io } = {}) {
  const i = defaultIo(io);
  try {
    const fd = i.openSync(transcriptPath, "r");
    try {
      const buf = Buffer.alloc(8192);
      const n = i.readSync(fd, buf, 0, buf.length, 0);
      const line = buf.toString("utf8", 0, n).split("\n", 1)[0];
      if (!line) return null;
      const first = JSON.parse(line);
      return first && typeof first === "object" && first.project !== undefined ? first.project : null;
    } finally {
      i.closeSync(fd);
    }
  } catch {
    return null;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 读侧：resolveTranscriptPath（三级链 + fast-hit 重复检测）与深层枚举
// ─────────────────────────────────────────────────────────────────────────────

function shaOfIfExists(path, io) {
  try {
    return io.sha256(path);
  } catch {
    return null;
  }
}

function bucketCandidateFromCwdHint(runDir, cwdHint, io) {
  if (typeof cwdHint !== "string" || cwdHint.length === 0) return null;
  const identity = identifyProjectFromCwd(cwdHint, { realpath: io.realpath, tmpdir: io.tmpdir, readGitFile: io.readGitFile });
  if (identity.kind !== "project") {
    const bucket = identity.kind === "sandbox" ? "_sandbox" : identity.kind === "scratch" ? "_scratch" : "_unattributed";
    const dir = join(projectsDirFor(runDir), bucket);
    return io.existsSync(dir) ? dir : null;
  }
  // §6.11-5：经冻结 key→slug 索引找桶——不按现行规则重推桶名。索引条目过
  // 安全形状（路径成分拒绝——缓存文件是可手改面）；核验不过 → 权威重建一次；
  // 仍无 → 无 hint（落 ②③ 层，语义不变）。
  const { entries } = loadBucketIndex(runDir, { io });
  let dir = confirmedBucketFor(runDir, identity.key, entries[identity.key], io);
  if (dir === null) {
    const rebuilt = loadBucketIndex(runDir, { io, forceRebuild: true });
    dir = confirmedBucketFor(runDir, identity.key, rebuilt.entries[identity.key], io);
  }
  return dir;
}

/**
 * 解析链内核（同步；§2 opus 顺序）——resolveTranscriptPath（既有路径字符串
 * 合同，行为不变）与 resolveTranscriptPathDetailed（决定 0095：`runs wait
 * --until-settled` 等待器要的明确信号）共用的唯一链实现。返回详细对象：
 *   - path：命中的路径；未命中时为旧平铺路径（与 resolveTranscriptPath 的
 *     非 forAppend 兼容形状一致）或 null（unreadable/conflict 轮）；
 *   - found：解析到一个存在的转录（含多副本全同）；
 *   - conflict：多副本内容不同（持久冲突）；
 *   - unreadable：多副本里有一份哈希读失败——没有"内容不同"的证据，可能只是
 *     一次瞬时读失败（如 Windows 共享冲突），不算冲突；
 *   - 附加内部字段（hashFailedPath/conflictPaths）仅供 resolveTranscriptPath
 *     重放既有具名硬错文案，公共详细面不携带。
 */
function resolveTranscriptChain(runDir, runId, { cwdHint = null, io } = {}) {
  const i = defaultIo(io);
  const flat = transcriptPathFor(runDir, runId);
  const flatExists = i.existsSync(flat);

  // ① cwdHint → 桶（经冻结索引+权威核验）。
  const hintedDir = bucketCandidateFromCwdHint(runDir, cwdHint, i);
  const hintedPath = hintedDir !== null && i.existsSync(transcriptPathFor(hintedDir, runId))
    ? transcriptPathFor(hintedDir, runId)
    : null;

  // ②③ 扫描层（含平铺/hint 未命中时的兜底定位 + 全层孪生检测；决定 0100：
  // 扫描全部桶，不因桶数截断或拒绝——查重总是完整的）。有桶 stat 读不出时扫描
  // 面不完整：命中内容照旧返回，另带 bucketScanIncomplete 事实给详细面（依赖
  // "读全了"才动手的调用方自己决定保留）。
  const scan = scanBucketHits(runDir, runId, i);
  const bucketScanIncomplete = scan.unreadableBuckets.length > 0;
  const all = [...new Set([hintedPath, ...scan.hits, flatExists ? flat : null].filter((p) => p !== null))];
  if (all.length === 1) {
    return { path: all[0], found: true, conflict: false, bucketScanIncomplete };
  }
  if (all.length > 1) {
    const hashes = all.map((p) => shaOfIfExists(p, i));
    const badIdx = hashes.findIndex((h) => h === null);
    if (badIdx >= 0) {
      return {
        path: null,
        found: false,
        conflict: false,
        unreadable: true,
        hashFailedPath: all[badIdx],
        bucketScanIncomplete,
      };
    }
    if (new Set(hashes).size > 1) {
      return { path: null, found: false, conflict: true, conflictPaths: all, bucketScanIncomplete };
    }
    // 全同：hint 桶 > 字典序最小桶 > 平铺。
    let picked;
    if (hintedPath !== null) {
      picked = hintedPath;
    } else {
      // 复验 F4：码元比较（localeCompare 随 locale 漂移——确定性要求）。
      const bucketOnly = all.filter((p) => p !== flat).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      picked = bucketOnly[0] ?? flat;
    }
    return { path: picked, found: true, conflict: false, bucketScanIncomplete };
  }

  // 全未命中：非 forAppend 语义里返回旧平铺路径（调用方的 ENOENT 语义兼容）。
  return { path: flat, found: false, conflict: false, bucketScanIncomplete };
}

/**
 * 解析链（同步；§2 opus 顺序）。返回一个**路径字符串**：
 * 命中桶/平铺 → 该路径；全未命中 → 非 forAppend 时返回旧平铺路径（调用方
 * 的 ENOENT 语义与迁移前逐字节兼容），forAppend:true 时具名硬错
 * transcript-not-found（追加者不得误建旧平铺新文件——§6.9）。
 *
 * 重复检测统一规则（验收批修复：hint 与无 hint 同一套规则）——收集全部层
 * 命中（hint 桶 + 平铺 + 扫描桶去重）：
 *   - 仅一份 → 返回它；
 *   - 多份且 sha256 全同 → 单一返回，优先级 hint 桶 > 字典序最小桶 > 平铺
 *     （桶优先于平铺=§6.5；hint 是最强定位器）；
 *   - 任一哈希**读失败** → 具名硬错（null 不得与 null 判同——哈希失败=损坏，
 *     不猜）；哈希不同 → 具名硬错（列全路径，不择一）。
 */
export function resolveTranscriptPath(runDir, runId, { cwdHint = null, forAppend = false, io } = {}) {
  if (!runDir || typeof runDir !== "string") throw new Error("resolveTranscriptPath: runDir required");
  if (!runId || typeof runId !== "string") throw new Error("resolveTranscriptPath: runId required");

  const d = resolveTranscriptChain(runDir, runId, { cwdHint, io });
  if (d.unreadable) {
    throw new TranscriptResolutionError("transcript-resolution-conflict",
      `runId ${runId} has multiple copies and one is unreadable (hash failed): ${d.hashFailedPath} — refusing to pick without comparison`);
  }
  if (d.conflict) {
    throw multiBucketConflict(runId, d.conflictPaths);
  }
  if (!d.found) {
    if (forAppend) {
      throw new TranscriptResolutionError("transcript-not-found",
        `runId ${runId} not found in any layer (flat or bucket scan); appenders must not create a legacy flat file`);
    }
    return d.path;
  }
  return d.path;
}

/**
 * 决定 0095：详细解析面——给 `runs wait --until-settled` 等待器的明确信号。
 * 返回 `{ path, found, conflict, unreadable, incomplete }`（不抛具名硬错；解析层
 * 自身的意外 I/O 错误仍上抛，由调用方按不可信轮处理）：
 *   - found:false 且其余皆 false —— 未找到（path 为兼容形状的旧平铺路径，
 *     该文件不存在，读取会 ENOENT）；
 *   - unreadable:true —— 多副本里有一份哈希读失败（只当不可信轮，不当冲突）；
 *   - conflict:true —— 多副本内容不同（持久冲突，立即处理）；
 *   - incomplete:true —— 枚举时有桶 stat 读不出（ENOENT 之外的错误），看到的桶
 *     集合不完整：命中照旧返回，但"找到/没找到"都不能当作全集结论，依赖"读全了"
 *     才动手的调用方（独立复用槽回收）据此保留、不删。
 * 既有 resolveTranscriptPath 的行为与调用方不变。
 */
export function resolveTranscriptPathDetailed(runDir, runId, { cwdHint = null, io } = {}) {
  if (!runDir || typeof runDir !== "string") throw new Error("resolveTranscriptPathDetailed: runDir required");
  if (!runId || typeof runId !== "string") throw new Error("resolveTranscriptPathDetailed: runId required");
  const d = resolveTranscriptChain(runDir, runId, { cwdHint, io });
  return {
    path: d.path,
    found: d.found,
    conflict: d.conflict,
    unreadable: d.unreadable === true,
    incomplete: d.bucketScanIncomplete === true,
  };
}

function multiBucketConflict(runId, paths) {
  return new TranscriptResolutionError("transcript-resolution-conflict",
    `runId ${runId} has multiple distinct copies: ${paths.join(" | ")}`);
}

// 决定 0100：扫描看全部桶（无上限）——查重必须建立在完整可见的命中集上。
// 返回命中路径 + 这次 stat 读不出的桶（枚举不完整的事实，见 listBucketDirsDetailed）。
function scanBucketHits(runDir, runId, io) {
  const { dirs: buckets, unreadableBuckets } = listBucketDirsDetailed(runDir, io);
  const hits = [];
  for (const { dir } of buckets) {
    const p = transcriptPathFor(dir, runId);
    if (io.existsSync(p)) hits.push(p);
  }
  return { hits, unreadableBuckets };
}

/** 孪生观测（诊断/测试用；解析链自身已内建同规则）。 */
export function findTranscriptTwin(runDir, runId, { io } = {}) {
  const i = defaultIo(io);
  const flat = transcriptPathFor(runDir, runId);
  const bucketPaths = scanBucketHits(runDir, runId, i).hits;
  if (bucketPaths.length === 0) return null;
  const flatExists = i.existsSync(flat);
  return {
    bucketPaths,
    flatPath: flatExists ? flat : null,
    flatSha256: flatExists ? shaOfIfExists(flat, i) : null,
  };
}

/**
 * 深层枚举（listTranscriptFiles 的两层扩容）：根层 + projects/* 桶内全部
 * `.jsonl`。根层在前（readdir 原序保持），桶按字典序、桶内保持 readdir 原序；
 * 归档目录在 runs/ 树外（决定 0050），天然不在枚举面。strict 供 fail-closed
 * 的调用方使用：存储根不在或读不出时抛出（不在不等于空存储；根层读不出时桶里
 * 仍在枚举，看不全的结果不能当成全部）；projects/ 与桶目录只有 ENOENT 算不
 * 存在，其余 stat 失败（权限等）抛出。
 */
export function listTranscriptsDeep(runDir, { io, strict = false } = {}) {
  const i = defaultIo(io);
  const out = [];
  // strict：根层直接读目录，读不出就抛。不经 existsSync——它对任何错误（权限、
  // 短暂不可见）都返回 false，会把根层的平铺档静默跳过。默认模式如旧。
  if (strict || i.existsSync(runDir)) {
    for (const name of i.readdirSync(runDir)) {
      if (name.endsWith(".jsonl")) out.push({ path: join(runDir, name), name, bucket: null });
    }
  }
  for (const { name, dir } of [...listBucketDirs(runDir, i, { strict })].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    for (const f of i.readdirSync(dir)) {
      if (f.endsWith(".jsonl")) out.push({ path: join(dir, f), name: f, bucket: name });
    }
  }
  return out;
}
