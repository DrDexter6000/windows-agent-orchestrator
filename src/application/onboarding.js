// src/application/onboarding.js
//
// Third-party onboarding helper — pure deterministic service logic.
//
// Goal: a fresh third-party clone can enable a lane from the lane table
// (config/lanes.json) by writing the per-machine diff (laneOverrides) into
// config/agents.json, and can write the manual-endorsement clearance. The
// helper also emits a host-neutral MCP stdio snippet.
//
// Architectural contract (see task brief, items 5/8/9):
//   - Pure deterministic logic only. No subprocess launching, no network,
//     no env reads, no console, no process.exit. This module must not import
//     from src/commands/*, src/mcp/*, or the MCP SDK.
//   - Filesystem effects are INJECTABLE + ATOMIC. The only files this service
//     ever reads/writes are: config/lanes.json (via the caller's lane doc), the
//     gitignored config/agents.json (--apply write), and
//     runs/reliability-summary.json (--endorse-worker), plus the sidecar lock /
//     backup / temp names owned by registryFileWrite. It never touches .wao/,
//     global Host config, runs/*.jsonl transcripts, or any runtime.
//   - It REUSES the existing registry normalization/validation authority
//     (registry.js normalizeAgent) — there is no second validator. It reuses the
//     install-root path concept (installRoot.js) — there is no second resolver.
//
// Safety: it never inspects credential VALUES (only the credential env NAME
// from the template), never fabricates certification status (certified/conditional/etc.),
// and never echoes untrusted/malicious input in fixed safe error messages.
//
// R6-C: advisory lane-matrix recommendations (buildRecommendations) are derived
//   purely from the tracked template rows; environment probing is INJECTED
//   (probeEnv) so this module stays pure — it performs no env reads, no PATH
//   lookups, and no subprocess work of its own. Probing never selects or writes
//   anything: the recommendation is advisory and the user keeps the choice.

import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { existsSync as existsSyncReal, readFileSync, statSync } from "node:fs";
import { readFile, writeFile, rename, unlink, mkdir } from "node:fs/promises";
import { makeLaneFactsHandle, normalizeAgent, pairedDefaultRegistryPath, registryFromDoc, registryMigrationRequiredError } from "../registry.js";
import { probeMachineWiring } from "../backends/factory.js";
import { LOAD_BEARING_ENV_BY_BACKEND, resolveLoadBearingEnvFull } from "./loadBearingEnv.js";
import {
  acquireRegistryWriteLock,
  atomicReplaceRegistryFileSync,
  releaseRegistryWriteLock,
  sidecarIgnoreVerdicts,
  rewritesLosslessly,
  sha256OfRaw,
  writeBackupExclusive,
} from "../registryFileWrite.js";
import { validateRegistryBlocks } from "../registry.js";
import { validateEntryWithRole } from "./registryEntryValidate.js";
import { migrationStatus } from "./laneOverridesStatus.js";
import { laneEnableHint } from "../dispatchResolution.js";
import { escapeControlChars } from "../safeText.js";
// R6-C3（P2-4）：backend→CLI 探测映射收敛到 backendCliMap.js 单一来源——doctor
// 的 scoped 检查与本模块的推荐矩阵共用同一份表（此前两处逐字重复且各自漂移）。
import { BACKEND_CLI } from "./backendCliMap.js";
// 决策 0023：三席会审就绪分级（panelReadiness 单一实现）——本模块算车道矩阵
// 与已配置面的 rows，分级推导与六态映射都在 panelReadiness（doctor 共用，禁止
// 两处各算）。computeReadyState 探测归一后委托 deriveReadyState（单一实现）。
import { assessPanelReadiness, deriveReadyState } from "./panelReadiness.js";
// TD-258：凭据名权威=requiredCredentialNames（doctor 同源），多名聚合走共享函数。
import { requiredCredentialNames, aggregateCredentialSources } from "./credentialReadiness.js";
// 决定 0074：kimiHome 车道的凭据面=token 文件（路径权威在 envPolicy SSOT）。
import { kimiServerTokenFile } from "../envPolicy.js";
// TD-191① / 决定 0043：宿主示例行从 hostDescriptors 唯一权威派生（消灭此前
// 硬编码 claude-code/codex 两条的第二份宿主清单——会审指认的既有漂移点）。
import { HOST_DESCRIPTORS } from "../hostAdapters/hostDescriptors.js";

/**
 * Fixed safe error for the onboarding service. The `message` is always a fixed
 * safe shape (never echoes malicious input/credential values). `code` is a
 * closed-set machine string the command layer may map to exit semantics.
 */
export class OnboardingError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "OnboardingError";
    this.code = code;
  }
}

// ── Pure helpers ─────────────────────────────────────────────────────────────

// Hard cap on candidate enumeration. Defends against a malformed or unexpectedly
// large tracked template (e.g. a mis-merged agents object): the candidate list /
// preview output is ALWAYS bounded, never unbounded. Exported so tests pin the
// exact bound as part of the contract.
export const MAX_CANDIDATES = 64;

/** True only for a plain object (not null, not an array). Guards against a
 *  malformed template whose `agents` is an array/string/number. */
function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}



/**
 * Build the bounded candidate list (identifying info only) from a template.
 * Each entry: { id, backend, model }. No comment keys, no credential values.
 *
 * Defensive against a malformed or unexpectedly large template:
 *   - if `agents` is not a plain object (array/string/number/null), returns []
 *     instead of enumerating garbage or throwing;
 *   - enumeration is hard-capped at MAX_CANDIDATES, so a huge/mis-merged object
 *     can never produce an unbounded list/output.
 * @param {{agents?: Record<string, any>}} template
 * @returns {{id: string, backend: string, model: string|null}[]}
 */
export function buildCandidateList(template) {
  const agents = isPlainObject(template?.agents) ? template.agents : {};
  const out = [];
  for (const [id, agent] of Object.entries(agents)) {
    // Hard-bounded enumeration: a malformed/huge template cannot grow the list.
    if (out.length >= MAX_CANDIDATES) break;
    const entry = isPlainObject(agent) ? agent : {};
    out.push({
      id: String(id),
      backend: entry.backend ?? null,
      model: entry.model?.id ?? null,
    });
  }
  return out;
}

// ── Lane-matrix recommendations (R6-C) ───────────────────────────────────────
//
// Advisory recommendations for a bare `wao onboarding` (no --agent): one row per
// template worker, derived PURELY from the tracked template rows (backend,
// credential env, model.id, _comment_auth) plus the INJECTED
// environment probe. There is no second hand-written lane table and no
// auto-selection/auto-write — the choice stays with the user, matching the
// existing "mutation requires explicit selection" contract.
//
// Probe contract (injected; this module stays pure — no env reads, no PATH
// lookups, no subprocess work of its own):
//   - probeEnv.hasCli(name) → true | false | "unknown". false = checked and
//     absent; "unknown" = probe failure/timeout (reported truthfully, never
//     mislabeled as missing).
//   - probeEnv.hasKeyEnv(name) → "process_env" | "user_env" | "missing" |
//     "unknown" (null is accepted as "missing").
//   - A THROWING probe method degrades that dimension to "unknown" — the
//     engine never throws on probe failure.
//   - Probes are memoized per unique name within one build call, so an
//     onboarding invocation is bounded at ≤4 CLI probes + ≤N key probes by
//     construction.
//
// readyState domain:
//   ready         CLI present + key present (process_env or user_env)
//   missing_cli   key present + CLI absent
//   missing_key   CLI present + key absent
//   missing_both  CLI absent + key absent
//   login_based   worker declares no required credential env (official OAuth /
//                 CLI login state — auditor/tester/kimi style): only the CLI is
//                 probed; the login state itself cannot be verified remotely
//   unknown       a probe failed, or the backend maps to no CLI (cannot verify)

// backend → CLI 探测映射的唯一权威表见 ./backendCliMap.js（doctor 的 scoped
// 检查与本模块共用同一份）。re-export
// 供既有导入点（测试钉映射形状）继续从本模块取。
export { BACKEND_CLI };

/** 顶部 advisory 句（JSON + 人类输出共用）：矩阵按当前环境探测结果给出，最终选择权在用户。 */
export const RECOMMENDATIONS_ADVISORY =
  "推荐按你当前环境探测结果给出，最终选择权在你（不自动选择、不写配置）";

const AUTH_NOTE_MAX = 60; // _comment_auth 截断上限（≈60 显示格）

// R6-C3（P1-2）：东亚宽字符码点区间表（Hangul Jamo / CJK 部首·符号·表意·
// 假名·注音 / 谚文 / CJK 兼容 / 全角形式等常用区；0x2E80-0xA4CF 已含 CJK
// Unified 表意与全角标点）。用码点区间而非源码内嵌字面字符——纯 ASCII 源码，
// 不可见/未赋码位不会混进源文件。
const WIDE_CHAR_RANGES = [
  [0x1100, 0x115f], // Hangul Jamo（合成基）
  [0x2e80, 0xa4cf], // CJK 部首/符号/表意（含 U+4E00-U+9FFF）/注音/假名补偿
  [0xac00, 0xd7a3], // 谚文音节
  [0xf900, 0xfaff], // CJK 兼容表意
  [0xfe30, 0xfe4f], // CJK 兼容形式
  [0xff00, 0xff60], // 全角形式（含全角标点（），：等）
  [0xffe0, 0xffe6], // 全角符号（￠￦ 等）
];

/** 该码点是否东亚宽字符（显示占 2 格）。 */
function isWideChar(ch) {
  const cp = ch.codePointAt(0);
  return WIDE_CHAR_RANGES.some(([lo, hi]) => cp >= lo && cp <= hi);
}

/**
 * Terminal display width of a string: East Asian wide chars count 2, all others
 * count 1（wcwidth 近似，零依赖；不做字素分解）。纯字符串工具，无 env/IO。
 * 导出供命令层渲染共用（分层方向 commands → application 合法），避免第二份
 * 宽度表漂移。
 * @param {unknown} value
 * @returns {number}
 */
export function displayWidth(value) {
  let w = 0;
  for (const ch of String(value ?? "")) w += isWideChar(ch) ? 2 : 1;
  return w;
}

/** 按显示宽折行（不截断，原文保留；CJK 宽字符计 2）。wao lanes 与 onboarding 共用。 */
export function wrapDisplay(text, width) {
  if (displayWidth(text) <= width) return [text];
  const out = [];
  let line = "";
  for (const ch of text) {
    if (displayWidth(line + ch) > width) {
      out.push(line);
      line = ch;
    } else {
      line += ch;
    }
  }
  if (line.length > 0) out.push(line);
  return out;
}

const READY_RANK = {
  ready: 0,
  login_based: 1,
  key_only_present: 2, // TD-258：无 CLI 探测面的 key 名已解析（非就绪声称）
  missing_cli: 3,
  missing_key: 4,
  missing_both: 5,
  key_only_missing: 6,
  unknown: 7,
};

/**
 * Truncate a note line so its TERMINAL DISPLAY width is ≤ max (East Asian
 * wide chars count 2)。non-strings/empty → null。JSON 字段语义不变：仍是
 * 一条有界的注释字符串。
 */
function truncateNote(value, max) {
  if (typeof value !== "string" || value.length === 0) return null;
  if (displayWidth(value) <= max) return value;
  let out = "";
  let w = 0;
  for (const ch of value) {
    const cw = isWideChar(ch) ? 2 : 1;
    if (w + cw > max - 1) break; // 留 1 显示格给省略号
    out += ch;
    w += cw;
  }
  return `${out}…`;
}

/** Normalize a hasCli probe result to true | false | "unknown". */
function normalizeCli(v) {
  if (v === true) return true;
  if (v === false) return false;
  return "unknown";
}

/** Normalize a hasKeyEnv probe result to "process_env" | "user_env" | "missing" | "unknown". */
function normalizeKey(v) {
  if (v === "process_env" || v === "user_env") return v;
  if (v === "missing" || v === null || v === undefined) return "missing";
  return "unknown";
}

/**
 * Compute one row's readyState from the injected probes.
 * @param {object} input
 * @param {string|null} input.requiresCli
 * @param {string[]|null} input.requiresKeyEnvNames — 全部必需凭据名（TD-258：消费全部
 *   名而非只取首个；display 字段 requiresKeyEnv 仍为首名）
 * @param {string|null} input.requiresTokenFile — 决定 0074：kimiHome 车道的 token
 *   文件路径（非 null 时凭据面=该文件，tokenEnv 不探）
 * @param {(name: string) => Promise<true|false|"unknown">} input.probeCli
 * @param {(name: string) => Promise<"process_env"|"user_env"|"missing"|"unknown">} input.probeKey
 * @param {(p: string) => Promise<"present"|"missing"|"unknown">} [input.probeTokenFile]
 * @returns {Promise<"ready"|"missing_cli"|"missing_key"|"missing_both"|"login_based"|"key_only_present"|"key_only_missing"|"unknown">}
 */
async function computeReadyState({ requiresCli, requiresKeyEnvNames, requiresTokenFile, probeCli, probeKey, probeTokenFile }) {
  // 八态映射的单一实现在 panelReadiness.deriveReadyState（R9：doctor 共用）；
  // 这里只做探测 + 归一，不重复映射逻辑。
  // 决定 0074：kimiHome 车道凭据=token 文件（无 env 参与）。文件态走 key 轴的
  // "token_file" 值进现有闭集：在且非空=key_only_present（key_only_* 命名纪律——
  // 只声称文件可读非空，不验证令牌有效性/serve 可达性）；缺失/空=key_only_missing；
  // 探测失败/缺席=unknown。tokenEnv 不探（派发不读它）。
  if (requiresTokenFile) {
    const raw = await probeTokenFile(requiresTokenFile);
    const key = raw === "present" ? "token_file" : raw === "missing" ? "missing" : "unknown";
    const cli = requiresCli ? normalizeCli(await probeCli(requiresCli)) : undefined;
    return deriveReadyState({ requiresCli, requiresKeyEnv: requiresTokenFile, cli, key });
  }
  const names = Array.isArray(requiresKeyEnvNames) && requiresKeyEnvNames.length > 0
    ? requiresKeyEnvNames
    : null;
  // 无 CLI 探测面但有凭据声明：只探 key（key_only_* 语义见 deriveReadyState）。
  // 每名先 normalizeKey（原始 null/undefined=missing）再聚合，防聚合层吞原始形状。
  if (!requiresCli && names) {
    const key = aggregateCredentialSources(await Promise.all(
      names.map(async (n) => normalizeKey(await probeKey(n))),
    ));
    return deriveReadyState({ requiresCli, requiresKeyEnv: names[0], key });
  }
  if (!requiresCli) return "unknown"; // backend maps to no CLI: cannot verify
  const cli = normalizeCli(await probeCli(requiresCli));
  if (!names) {
    // 无 key 依赖项（官方 OAuth / CLI 登录态类）：仅探 CLI。
    return deriveReadyState({ requiresCli, requiresKeyEnv: null, cli });
  }
  const key = aggregateCredentialSources(await Promise.all(
    names.map(async (n) => normalizeKey(await probeKey(n))),
  ));
  return deriveReadyState({ requiresCli, requiresKeyEnv: names[0], cli, key });
}

/**
 * Build the advisory lane-matrix recommendations for the bounded candidate list.
 * Rows are sorted ready-first (login_based next; stable sort keeps the template
 * order inside each rank). Probe results are memoized per unique name within the
 * call (cost bound); probe failures degrade to "unknown" and never throw.
 *
 * @param {{id: string, backend: string|null, model: string|null}[]} candidates
 * @param {{agents?: Record<string, any>}} template — 已合成条目的 {agents} 映射
 * @param {{hasCli: (name: string) => Promise<true|false|"unknown">, hasKeyEnv: (name: string) => Promise<"process_env"|"user_env"|"missing"|"unknown">, hasKimiTokenFile?: (p: string) => Promise<"present"|"missing"|"unknown">}} [probeEnv]
 *   injected environment probe. Omitted ⇒ every probe reads as "unknown" (no
 *   probing of any kind — the module stays pure). 决定 0074：hasKimiTokenFile
 *   可选——声明 kimiHome 的 kimi-web 车道就绪按 token 文件推导（tokenEnv 不探）；
 *   缺席或抛错按 unknown（探测未知），不猜。
 * @param {{sortReadyFirst?: boolean, source?: "lane"|"configured"}} [opts]
 *   sortReadyFirst 默认 true（ready-first 排序）；要求输入顺序稳定的调用面
 *   → 传 false。source 默认 "lane"——每行携带结构化来源字段（renderHuman 与
 *   --json 同源单对象，展示尾标只是它的投影）。
 * @returns {Promise<{advisory: string, rows: {
 *   id: string, backend: string|null, model: string|null,
 *   requiresCli: string|null, requiresKeyEnv: string|null,
 *   authNote: string|null,
 *   readyState: "ready"|"missing_cli"|"missing_key"|"missing_both"|"login_based"|"unknown",
 *   source: "lane"|"configured"
 * }[]>}>
 *   0065：行不再携带 seatRole（0045 §1.2 终局——席位角色退役，会审对抗性改
 *   派生事实，见 application/panelDerivation.js）。
 */
export async function buildRecommendations(candidates, template, probeEnv, opts = {}) {
  const agents = isPlainObject(template?.agents) ? template.agents : {};
  const list = Array.isArray(candidates) ? candidates : [];
  // R11-2（决策 0024）：行级来源 + 排序开关（已配置面 = registry 顺序稳定）。
  const sortReadyFirst = opts.sortReadyFirst !== false;
  const source = opts.source === "configured" ? "configured" : "lane";
  // Per-call memo of probe results (one probe per unique name) — bounds the
  // onboarding invocation at ≤4 CLI probes + ≤N key probes by construction.
  const cliMemo = new Map();
  const keyMemo = new Map();
  const tokenFileMemo = new Map();
  const probeOnce = async (memo, name, call) => {
    if (!memo.has(name)) {
      let value = "unknown";
      try {
        value = probeEnv ? await call() : "unknown";
      } catch {
        value = "unknown"; // probe failure degrades to unknown; never throws
      }
      memo.set(name, value);
    }
    return memo.get(name);
  };
  const probeCli = (name) => probeOnce(cliMemo, name, () => probeEnv.hasCli(name));
  const probeKey = (name) => probeOnce(keyMemo, name, () => probeEnv.hasKeyEnv(name));
  // 决定 0074：kimiHome 车道 token 文件探测（probeEnv 未提供该方法时探针抛
  // TypeError → probeOnce 归一为 unknown——缺席面如实"探测未知"，不猜）。
  const probeTokenFile = (p) => probeOnce(tokenFileMemo, p, () => probeEnv.hasKimiTokenFile(p));

  const rows = [];
  for (const c of list.slice(0, MAX_CANDIDATES)) {
    const agent = isPlainObject(agents[c.id]) ? agents[c.id] : {};
    const requiresCli = BACKEND_CLI[c.backend] ?? null;
    // 已配置面的 agent 可能缺 backend 字段，用候选行车道值兜底（TD-258 同款）。
    const agentMerged = { ...agent, backend: agent.backend ?? c.backend };
    // TD-258：凭据名从 requiredCredentialNames 派生（doctor 同一权威——覆盖
    // tokenEnv / credentialEnv 两类），消费全部名；display
    // 字段 requiresKeyEnv 保持首名（形状不变）。
    const credNames = requiredCredentialNames(agentMerged);
    const requiresKeyEnv = credNames.length > 0 ? credNames[0] : null;
    // 决定 0074：声明 kimiHome 的 kimi-web 车道，凭据=token 文件（这种车道
    // requiredCredentialNames 返回空表——tokenEnv 不进探测面）。行携带路径供
    // 展示层点名（wao lanes 人读面），不进 MCP wire。
    const requiresTokenFile = kimiServerTokenFile(agentMerged);
    rows.push({
      id: c.id,
      backend: c.backend ?? null,
      model: c.model ?? null,
      requiresCli,
      requiresKeyEnv,
      ...(requiresTokenFile ? { requiresTokenFile } : {}),
      authNote: truncateNote(agent._comment_auth, AUTH_NOTE_MAX),
      readyState: await computeReadyState({ requiresCli, requiresKeyEnvNames: credNames.length > 0 ? credNames : null, requiresTokenFile, probeCli, probeKey, probeTokenFile }),
      // R11-2（决策 0024）：结构化来源字段（两态闭集）——JSON 消费者拿得到双源事实。
      source,
    });
  }
  // ready 在前（login_based 次之）；稳定排序保持候选输入顺序。要求顺序稳定的
  // 调用面由 sortReadyFirst: false 跳过重排。
  if (sortReadyFirst) {
    rows.sort((a, b) => READY_RANK[a.readyState] - READY_RANK[b.readyState]);
  }
  return { advisory: RECOMMENDATIONS_ADVISORY, rows };
}

/** Empty recommendations (no candidates / unavailable input — zero probes).
 *  事实字段形状恒定（计数字段 null/0）——JSON 消费者拿到的形状恒定，展示层
 *  据 configuredCount 是否 number 判定是否渲染矩阵表头句。 */
export function emptyRecommendations() {
  return {
    advisory: RECOMMENDATIONS_ADVISORY,
    rows: [],
    configuredCount: null,
    templateCandidateCount: null,
    templateOmitted: 0,
    privateOmitted: 0,
  };
}

/**
 * 选择一条车道时的写入计划（新格式）：laneOverrides 只加/保留这一条，agents 保留
 * 已有自包含条目。
 *
 * 本函数**不按运行时名字分支**——本机值探测统一交给
 * `src/backends/factory.js` 的 probeMachineWiring（各 backend 自带实现）。
 * 只写核实过的值；缺键/不可信值拒绝写盘；承重环境变量只报名字，绝不写占位。
 *
 * @param {object} input
 * @param {object} input.lanesDoc 车道表（loadLanesConfig 产物）
 * @param {string} input.agentId 车道 id
 * @param {object|null} [input.existingDoc] 已有新格式注册表文档（保留原样）
 * @param {{values?:object, missingKeys?:string[], invalidKeys?:string[], unreadyNames?:string[]}} [input.machineProbe]
 *   factory.probeMachineWiring 的结果（调用方按合成后的生效条目探测）
 * @returns {{ok:true, doc:object, override:object, added:boolean, machine:{values:object, unreadyNames:string[]}}
 *          |{ok:false, reason:string, missingKeys:string[], invalidKeys:string[]}}
 */
export function planLaneOnboarding({ lanesDoc, agentId, existingDoc = null, machineProbe = null } = {}) {
  const lanes = Array.isArray(lanesDoc?.lanes) ? lanesDoc.lanes : [];
  const lane = lanes.find((l) => isPlainObject(l) && l.id === agentId);
  if (!lane) {
    // 固定安全文案：不回显用户输入（非法 id 可能是注入载荷）。
    return { ok: false, reason: "selected id is not a lane in config/lanes.json (run with no --agent to list lanes)", missingKeys: [], invalidKeys: [] };
  }
  const base = isPlainObject(existingDoc) ? existingDoc : {};
  const laneOverrides = { ...(isPlainObject(base.laneOverrides) ? base.laneOverrides : {}) };
  const agents = { ...(isPlainObject(base.agents) ? base.agents : {}) };
  const added = !Object.prototype.hasOwnProperty.call(laneOverrides, agentId);
  const override = { ...(isPlainObject(laneOverrides[agentId]) ? laneOverrides[agentId] : {}) };
  const probe = isPlainObject(machineProbe) ? machineProbe : { values: {}, missingKeys: [], invalidKeys: [], unreadyNames: [] };
  const missingKeys = Array.isArray(probe.missingKeys) ? probe.missingKeys : [];
  const invalidKeys = Array.isArray(probe.invalidKeys) ? probe.invalidKeys : [];
  const unreadyNames = Array.isArray(probe.unreadyNames) ? probe.unreadyNames : [];
  if (missingKeys.length > 0 || invalidKeys.length > 0) {
    const parts = [];
    if (missingKeys.length > 0) parts.push("missing: " + missingKeys.join(", "));
    if (invalidKeys.length > 0) parts.push("invalid: " + invalidKeys.join(", "));
    return {
      ok: false,
      reason: "lane " + agentId + " needs machine-specific value(s) that onboarding will not fabricate (" + parts.join("; ") + ") — set them under laneOverrides in config/agents.json (see docs/usage/lanes.md)",
      missingKeys,
      invalidKeys,
    };
  }
  const values = isPlainObject(probe.values) ? probe.values : {};
  for (const [key, value] of Object.entries(values)) {
    if (!Object.prototype.hasOwnProperty.call(override, key)) override[key] = value;
  }
  if (added) laneOverrides[agentId] = override;
  const doc = { ...base, laneOverrides, agents };
  return { ok: true, doc, override, added, laneId: agentId, machine: { values, unreadyNames } };
}
/**
 * Build a host-neutral MCP stdio JSON fragment. Generic `mcpServers.wao` shape
 * (no host-specific `type`/`enabled`) with the trusted Node-22 shim launcher and
 * absolute registry/run-dir paths anchored at the WAO installation root.
 *
 * Paths are normalized to forward slashes for host portability (works on Windows
 * Node and all known MCP hosts; avoids backslash escaping that is brittle
 * with paths containing spaces).
 *
 * @param {object} input
 * @param {string} input.installRoot — absolute WAO installation root
 * @returns {{mcpServers: {wao: {command: string, args: string[]}}}}
 */
export function buildMcpSnippet({ installRoot }) {
  const root = normalizeRoot(installRoot);
  const abs = (rel) => toForwardSlash(join(root, rel));
  // b158a 修复二：MCP 缺省注册表只有一个出处——pairedDefaultRegistryPath(root)
  // （读 <root>/config/default.json 的 registry 键；缺席回落 config/agents.json）。
  // 不再写死 config/agents.json：Owner 改默认 registry 时绑定片段跟着走。
  const defaultRegistry = toForwardSlash(pairedDefaultRegistryPath(root));
  return {
    mcpServers: {
      wao: {
        command: "node",
        args: [
          abs("scripts/wao-node.cjs"),
          abs("src/mcp/stdio.js"),
          "--registry", defaultRegistry,
          "--run-dir", abs("runs"),
        ],
      },
    },
  };
}

/**
 * Authority note carried with every host example (R5-D). The one-liners are
 * conveniences; this sentence states where the truth lives.
 */
export const HOST_EXAMPLES_AUTHORITY =
  "示例命令的 host flag 随 host 版本演进；权威形状 = wao manual host，上方 host-neutral 片段永远是兜底";

function quoteIfSpaced(s) {
  return /\s/.test(s) ? `"${s}"` : s;
}

/**
 * Bounded per-host one-line registration EXAMPLES (R5-D), derived purely from
 * the host-neutral mcpSnippet — one derivation, no second shape source. Pure
 * string mapping: no fs, no env, no host introspection. Codex's mcp command
 * family is [experimental]; stability travels with the example so consumers
 * can weight it honestly.
 *
 * @param {object} snippet — the buildMcpSnippet result
 * @returns {Array<{host: string, stability: string, command: string}>}
 */
export function buildHostExamples(snippet) {
  const entry = snippet?.mcpServers?.wao;
  if (!entry || typeof entry.command !== "string" || !Array.isArray(entry.args)) {
    return [];
  }
  const argv = [entry.command, ...entry.args].map(quoteIfSpaced).join(" ");
  // TD-191①：host 清单、stability 与一行注册命令全部派生自 hostDescriptors
  // 冻结表（唯一权威）；本函数只做片段→argv 的纯映射。
  return HOST_DESCRIPTORS
    .filter((d) => d.snippet)
    .map((d) => ({ host: d.id, stability: d.stability, command: d.example(argv) }));
}

/**
 * Build the bounded Host-neutral acceptance projection. Pure, deterministic,
 * advisory guidance shared by --json and human output. It names exactly the
 * three MCP steps, the PASS facts, and the four closed recovery branches so a
 * Fresh Lead can learn the acceptance chain without loading the full Skill.
 *
 * Truth contract (Fresh Lead-facing authority: AGENT_ONBOARDING.md §9):
 *   - chain: lead_preflight → run_dispatch (read-only, no-delivery canary)
 *     → run_await_result. run_dispatch returning a runId means accepted, not PASS.
 *   - PASS requires ALL of: clean observed terminal + terminal state completed
 *     + non-empty assistant text.
 *   - A returned runId binds all later observation (diagnosis, retry decisions).
 *   - Four closed recovery branches:
 *       host-not-invoked   — a Host cancellation proven before tool invocation is
 *                            not a WAO run (WAO never received the dispatch).
 *       transport-unknown  — a missing tool result / transport loss after
 *                            invocation is unknown, not proof that no worker
 *                            started; inspect recent runs (lead_preflight
 *                            recentRuns) / point-in-time facts
 *                            before any retry; NO automatic retry.
 *       workspace/preflight — a workspace binding or preflight problem prevents a
 *                             dispatch-ready chain.
 *       provider/runtime   — provider / worker-runtime failure is a POST-RUN
 *                            branch, diagnosed only after a runId-bound run exists.
 *
 * Boundary: this projection is informational + advisory only. It never names a
 * Host, never carries an absolute path / credential value / prompt body / command
 * argv / PID / session id, and never describes an automatic mutation (no
 * auto-dispatch / auto-retry / decide-continue). It adds no MCP tool, no Host
 * profile, no config mutation, no permission bypass, and no new persistent state.
 *
 * @returns {{
 *   advisory: true, hostNeutral: true,
 *   chain: {step: string, advisory: string}[],
 *   canary: {readOnly: true, noDelivery: true},
 *   pass: {facts: string[], acceptedIsNotPass: true},
 *   runIdBindsObservation: true,
 *   branches: {key: string, advisory: string}[],
 * }}
 */
export function buildAcceptance() {
  return {
    advisory: true,
    hostNeutral: true,
    chain: [
      { step: "lead_preflight", advisory: "confirm registry and environment are dispatch-ready (advisory, not a hard gate)" },
      { step: "run_dispatch", advisory: "issue a read-only, no-delivery canary; a returned runId means accepted, not passed" },
      { step: "run_await_result", advisory: "await the terminal state and the assistant text" },
    ],
    canary: { readOnly: true, noDelivery: true },
    pass: {
      facts: ["clean terminal", "completed", "non-empty assistant text"],
      acceptedIsNotPass: true,
    },
    runIdBindsObservation: true,
    branches: [
      { key: "host-not-invoked", advisory: "a Host cancellation proven before tool invocation means WAO did not receive the dispatch — this is not a WAO run" },
      { key: "transport-unknown", advisory: "a missing tool result or transport loss after invocation is unknown, not proof that no worker started — inspect recent runs (lead_preflight recentRuns) / point-in-time facts before any retry; no automatic retry" },
      { key: "workspace/preflight", advisory: "a workspace target or preflight problem prevents a dispatch-ready chain — pass expectedWorkspaceRoot with the project's absolute Git top-level (rebinding does not supply a dispatch target) and retry the chain" },
      { key: "provider/runtime", advisory: "provider or worker-runtime failure is a post-run branch — diagnosed only after a runId-bound WAO run exists" },
    ],
  };
}

// ── Default trusted install root ─────────────────────────────────────────────
// Derived from THIS module's location (src/application/onboarding.js → repo root
// is two levels up), matching the installRoot.js philosophy: the trusted root is
// where the code lives, independent of the caller cwd. Injectable for tests.
const DEFAULT_INSTALL_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

function normalizeRoot(installRoot) {
  const root = installRoot ?? DEFAULT_INSTALL_ROOT;
  if (typeof root !== "string" || root.length === 0) {
    throw new OnboardingError("invalid_install_root", "install root must be a non-empty path");
  }
  return root;
}

function toForwardSlash(p) {
  return String(p).replace(/\\/g, "/");
}

// ── Certification guidance ───────────────────────────────────────────────────
function certificationGuidance(agentId, endorsed) {
  return {
    // The strict path is INSTRUCTED only (the helper never runs reliability).
    strictCommand: `npm run reliability -- --agent ${agentId}`,
    // The manual endorsement path is the existing manualOverride:"cleared" signal.
    endorseAvailable: true,
    // True only when this run actually wrote the clearance.
    endorsed: Boolean(endorsed),
  };
}

// ── Atomic JSON write ────────────────────────────────────────────────────────
// Write to a sibling temp file then rename, so a write/rename failure can never
// leave a corrupt final file at `path`. The temp file is removed on failure.
async function atomicWriteJson(path, value, fs) {
  const tmp = `${path}.wao-tmp`;
  const payload = `${JSON.stringify(value, null, 2)}\n`;
  try {
    // Create ONLY the necessary parent directory chain for the target file
    // (e.g. runs/ when --endorse-worker runs before any reliability run has
    // happened). recursive ⇒ a no-op when the parent already exists (config/),
    // and never creates siblings or unrelated directories. This is the one
    // place the helper ever creates a directory, and only for its own target.
    await fs.mkdir(dirname(path), { recursive: true });
    await fs.writeFile(tmp, payload, "utf8");
    await fs.rename(tmp, path);
  } catch (err) {
    try { await fs.unlink(tmp); } catch { /* best-effort cleanup */ }
    throw err;
  }
}

// ── Endorsement write ────────────────────────────────────────────────────────
// Amend runs/reliability-summary.json: manualOverride:"cleared" 记在
// caseId = 车道 id 的 case 记录上，同时保留席位键 workers[laneId] 记录
//（认证门的 seat-key 通道）。
// Preserve every prior fact; set only the clearance. Do not add a status.
function applyEndorsement(existingSummary, agentId) {
  const base = existingSummary && typeof existingSummary === "object" ? existingSummary : {};
  const cases = Array.isArray(base.cases)
    ? base.cases.map((c) => (
      isPlainObject(c) && c.agentId === agentId && (c.caseId === agentId || c.caseId === undefined)
        ? { ...c, caseId: agentId, manualOverride: "cleared" }
        : c
    ))
    : base.cases;
  const workers = { ...(base.workers ?? {}) };
  const prior = isPlainObject(workers[agentId]) ? workers[agentId] : {};
  workers[agentId] = { ...prior, agentId, manualOverride: "cleared" };
  return { ...base, ...(cases === undefined ? {} : { cases }), workers };
}
/** 读私有注册表原文（只读；缺失/不可读各自如实返回，绝不 throw）。 */
async function loadPrivateRegistryDoc(privateRegistryPath, fs) {
  if (typeof privateRegistryPath !== "string" || privateRegistryPath.length === 0) return { status: "absent" };
  if (!fs.existsSync(privateRegistryPath)) return { status: "absent" };
  try {
    const raw = await fs.readFile(privateRegistryPath, "utf8");
    const parsed = JSON.parse(raw);
    if (!isPlainObject(parsed)) return { status: "unreadable" };
    // raw 原文随行：写盘要逐字节备份 + 无损复核。
    return { status: "readable", doc: parsed, raw };
  } catch {
    return { status: "unreadable" };
  }
}

/**
 * 已配置面（本机注册表 × 车道表合成后的生效条目）——候选行与探测输入与派发同源。
 * 表不可用（旧格式待迁移/形状坏）时如实返回 uncomposable，不降级成另一套语义。
 * @returns {Promise<{rows:object[], count:number, validCount:number, invalidCount:number,
 *   effectiveAgents:object, composeError:string|null, legacyFormat:boolean,
 *   handle:object|null}>} handle=本次请求的注册表句柄（合成失败=null；调用方退回
 *   只按车道表合成的车道事实句柄）。
 */
async function buildConfiguredFace(doc, probeEnv, lanesDoc) {
  if (!isPlainObject(doc)) {
    return { rows: [], count: 0, validCount: 0, invalidCount: 0, effectiveAgents: {}, composeError: "registry not an object", legacyFormat: false, handle: null };
  }
  let handle;
  try {
    handle = registryFromDoc(doc, lanesDoc);
  } catch (error) {
    return {
      rows: [], count: 0, validCount: 0, invalidCount: 0, effectiveAgents: {},
      composeError: String(error?.message ?? error),
      legacyFormat: String(error?.message ?? "").includes("registry_migration_required"),
      handle: null,
    };
  }
  const effectiveAgents = {};
  let invalidCount = 0;
  for (const [id, agent] of handle.effectiveEntries()) {
    try {
      normalizeAgent(id, agent);
      effectiveAgents[id] = agent;
    } catch {
      invalidCount += 1;
    }
  }
  const { rows } = await buildRecommendations(
    buildCandidateList({ agents: effectiveAgents }), { agents: effectiveAgents }, probeEnv,
    { sortReadyFirst: false, source: "configured" },
  );
  return {
    rows, count: handle.effectiveEntries().length, validCount: Object.keys(effectiveAgents).length,
    invalidCount, effectiveAgents, composeError: null, legacyFormat: false,
    handle,
  };
}
/** 本机"真实文件"探测（同名目录不算；注入缝优先）。 */
function isFileProbe(fsSeam) {
  if (typeof fsSeam?.isFile === "function") {
    return (p) => {
      try { return fsSeam.isFile(p) === true; } catch { return false; }
    };
  }
  const statFn = typeof fsSeam?.statSync === "function" ? fsSeam.statSync : statSync;
  return (p) => {
    try {
      const value = statFn(p);
      return typeof value?.isFile === "function" ? value.isFile() : false;
    } catch {
      return false;
    }
  };
}

/**
 * 车道行探测（矩阵与选中后**同一套**）：生效条目由本次请求的句柄合成（启用=已有
 * 覆盖；未启用=车道 wiring；句柄合成失败时退回只按车道表合成的车道事实句柄，同一
 * 合成器）→ factory 通用本机值探测（binary/承重 env/回环端点）→ 原有 CLI/凭据探测。
 * 共享层不按后端名分支。
 */
async function probeLaneForOnboarding(lane, composed, { probeEnv, isFileFn, userEnvValues }) {
  const decls = LOAD_BEARING_ENV_BY_BACKEND.get(lane.backend) ?? [];
  const userEnvValuesLocal = userEnvValues instanceof Map ? userEnvValues : new Map();
  const machineProbe = probeMachineWiring(composed, {
    isFileFn,
    processEnv: process.env,
    loadBearingEnvDecls: decls,
    resolveLoadBearingEnvFull,
    userEnvValues: userEnvValuesLocal,
  });
  const { rows } = await buildRecommendations(
    [{ id: lane.id, backend: lane.backend ?? null, model: lane.model?.id ?? null }],
    { agents: { [lane.id]: composed } },
    probeEnv,
    { sortReadyFirst: false, source: "configured" },
  );
  const row = rows[0] ?? { id: lane.id, backend: lane.backend ?? null, model: lane.model?.id ?? null, readyState: "unknown" };
  // 本机必需键缺失/不可信/承重 env 未就绪 = 未就绪（如实显示，不写占位）。
  const machineUnready = (machineProbe?.missingKeys ?? []).length > 0
    || (machineProbe?.invalidKeys ?? []).length > 0
    || (machineProbe?.unreadyNames ?? []).length > 0;
  return {
    row: {
      ...row,
      readyState: machineUnready ? "missing_key" : row.readyState,
      machineUnready,
      requiredKeys: [...(machineProbe?.requiredKeys ?? [])],
      missingKeys: [...(machineProbe?.missingKeys ?? [])],
      invalidKeys: [...(machineProbe?.invalidKeys ?? [])],
      unreadyNames: [...(machineProbe?.unreadyNames ?? [])],
    },
    machineProbe,
    composed,
  };
}

/**
 * 单一矩阵：车道表每条车道一行（本机已启用的在前、车道表声明序稳定），就绪探测
 * 用生效条目（启用=合成后的接线；未启用=车道 wiring）。只有"车道表 × 本机注册表"
 * 一个面；生效条目一律经本次请求的句柄（laneWiring）合成，不另调合成零件。
 * @returns {Promise<{advisory:string, rows:object[], configuredCount:number,
 *   templateCandidateCount:null, templateOmitted:0, privateOmitted:number}>}
 */
async function buildLaneMatrix({ lanesDoc, cfg, handle, probeEnv, isFileFn, userEnvValues }) {
  const lanes = Array.isArray(lanesDoc?.lanes) ? lanesDoc.lanes : [];
  const enabledIds = new Set(
    (cfg?.effectiveAgents ? Object.keys(cfg.effectiveAgents) : []).filter((id) => lanes.some((l) => l?.id === id)),
  );
  const ordered = [...lanes].sort((a, b) => {
    const ae = enabledIds.has(a.id) ? 0 : 1;
    const be = enabledIds.has(b.id) ? 0 : 1;
    return ae - be;
  });
  const rows = [];
  for (const lane of ordered) {
    if (!isPlainObject(lane) || typeof lane.id !== "string") continue;
    if (rows.length >= MAX_CANDIDATES) break;
    const enabled = enabledIds.has(lane.id);
    // 生效条目=句柄合成（启用取覆盖；未启用取车道 wiring）。
    const composed = handle.laneWiring(lane.id) ?? {};
    const probed = await probeLaneForOnboarding(lane, composed, { probeEnv, isFileFn, userEnvValues });
    rows.push({
      ...probed.row,
      // S2：认证说明只用车道表声明的凭据变量名（私有 _comment_auth 等文本不进输出）。
      authNote: (() => {
        const wiring = isPlainObject(lane.wiring) ? lane.wiring : {};
        if (typeof wiring.credentialEnv === "string" && wiring.credentialEnv.length > 0) return wiring.credentialEnv;
        if (typeof wiring.tokenEnv === "string" && wiring.tokenEnv.length > 0) return wiring.tokenEnv;
        return null;
      })(),
      // S2：kimi token 文件只报在不在（不输出由私有 kimiHome 派生的路径）。
      readyTokenFile: null,
      // 已启用行必须标成已启用（渲染层据此不再一律标 ·未启用）。
      enabled,
      source: enabled ? "configured" : "lane",
      enableHint: enabled ? null : laneEnableHint(lane.id, probed.row.requiredKeys),
    });
  }
  return {
    advisory: RECOMMENDATIONS_ADVISORY,
    rows,
    configuredCount: enabledIds.size,
    templateCandidateCount: null,
    templateOmitted: 0,
    privateOmitted: 0,
  };
}
/**
 * Run the onboarding action and return ONE bounded structured result (the single
 * source for both --json and human output).
 *
 * 候选来自车道表；--apply 写新格式 laneOverrides。
 *
 * @param {object} input
 * @param {string} [input.agentId] — 车道 id（undefined ⇒ needs-selection）
 * @param {boolean} [input.apply] — 写 config/agents.json（新格式）
 * @param {string} [input.endorseWorker] — 给该车道写 manualOverride:cleared
 * @param {string} [input.installRoot] — trusted WAO install root (snippet paths)
 * @param {object} input.lanesDoc — 车道表（loadLanesConfig 产物；一次请求一份）
 * @param {string} input.targetRegistryPath — config/agents.json 路径
 * @param {string} input.reliabilitySummaryPath — runs/reliability-summary.json
 * @param {{hasCli: Function, hasKeyEnv: Function}} [input.probeEnv]
 * @param {Object<string, string>} [input.dispatchHolds]
 * @param {object} [input.fs] — 读面与文件探测注入（readFile/existsSync/isFile/statSync），写盘经 writer
 * @param {object} [input.writer] — 写盘器注入（缺省 registryFileWrite 的同账号实现）
 * @param {Object<string, string>} [input.dispatchHolds] — 仅测试/嵌入缝：显式暂停映射
 *   （覆盖句柄的暂停映射；生产不传——一律从本次请求的车道事实句柄取）
 * @param {{nowFn?: Function, userEnvReader?: Function}} [input.writeOptions]
 * @returns {Promise<object>} bounded structured result
 */
export async function runOnboarding({
  agentId,
  apply = false,
  endorseWorker,
  installRoot,
  lanesDoc,
  targetRegistryPath,
  reliabilitySummaryPath,
  probeEnv,
  dispatchHolds = null,
  fs: injectedFs,
  writer: injectedWriter,
  writeOptions = {},
} = {}) {
  const _fs = injectedFs ?? { readFile, existsSync: existsSyncReal, writeFile, rename, unlink, mkdir };
  // 本次请求的车道事实句柄（**只建一个**）：私有注册表可读时用它的注册表句柄
  // （名册/候选/暂停/预览同一份合成）；只有它合成失败时才退回只按车道表 + 画像
  // 合成的车道事实句柄（同一合成器）。私有层读到之前不预建空私有层句柄——那会把
  // 目标车道的本机接线丢掉（旧版预览误报缺 binary 的回归点）。
  let laneHandle = null;
  const holdsOfRequest = () => dispatchHolds ?? laneHandle?.dispatchHolds() ?? {};
  // 合成失败时的兜底只在这里发生一次（之后 laneHandle 不再替换为空私有层句柄）。
  // registryPath 让兜底句柄也带上私有层个人设定（ownerRules/lanePolicy）。
  const fallbackLaneFacts = () => makeLaneFactsHandle(lanesDoc ?? null, { registryPath: targetRegistryPath });
  // 本机值探测统一用「真实文件」语义（同名目录不算）。
  const isFileFn = isFileProbe(_fs);
  // 承重变量的 User 作用域预读（异步）：与矩阵、选中后的探测共用同一份。
  const userEnvReader = writeOptions.userEnvReader ?? null;
  const userEnvValues = new Map();
  for (const declared of [...(LOAD_BEARING_ENV_BY_BACKEND.values())].flat()) {
    if (!userEnvValues.has(declared.name)) {
      try { userEnvValues.set(declared.name, typeof userEnvReader === "function" ? await userEnvReader(declared.name) : undefined); }
      catch { userEnvValues.set(declared.name, undefined); }
    }
  }
  const snippet = buildMcpSnippet({ installRoot });
  let recommendations = emptyRecommendations();
  let panelState = { face: "lane", rows: [], configuredCount: null, invalidCount: 0, sourceUnreadable: false };
  const finalize = (partial) => baseResult({ ...partial, recommendations, panelState, dispatchHolds: holdsOfRequest() });

  const lanesUsable = lanesDoc?.ok === true && lanesDoc.sha256 !== null;
  if (!lanesUsable) {
    return finalize({
      outcome: "error",
      selected: false,
      needsSelection: false,
      candidates: [],
      registry: null,
      mcpSnippet: snippet,
      certification: { strictCommand: null, endorseAvailable: false, endorsed: false },
      writes: { registry: false, endorsement: false },
      reason: "config/lanes.json is missing or invalid — fix the lane table first",
    });
  }
  const laneEntries = (Array.isArray(lanesDoc.lanes) ? lanesDoc.lanes : [])
    .filter((l) => isPlainObject(l) && typeof l.id === "string");
  const candidates = buildCandidateList({ agents: Object.fromEntries(laneEntries.map((l) => [l.id, l])) });

  // 写方串行化从**读之前**开始（锁内读）；旁路忽略检查也在建锁之前（与迁移一致）。
  let lockPath = null;
  try {
    if (apply) {
      const earlyStamp = (writeOptions.nowFn ?? (() => new Date()))().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
      const earlyIgnore = sidecarIgnoreVerdicts(targetRegistryPath, earlyStamp);
      if (!earlyIgnore.ok) {
        return finalize({
          outcome: "error", selected: false, needsSelection: false, candidates: [], registry: null,
          mcpSnippet: snippet,
          certification: { strictCommand: null, endorseAvailable: false, endorsed: false },
          writes: { registry: false, endorsement: false },
          reason: "旁路文件（锁/临时名/备份）在工作树内不被 .gitignore 覆盖——拒绝写盘",
        });
      }
      try {
        lockPath = acquireRegistryWriteLock(targetRegistryPath);
      } catch (error) {
        return finalize({
          outcome: "refused", selected: false, needsSelection: false, candidates: [], registry: null,
          mcpSnippet: snippet,
          certification: { strictCommand: null, endorseAvailable: false, endorsed: false },
          writes: { registry: false, endorsement: false },
          reason: String(error?.code === "ELOCKED"
            ? "another onboarding/migration writer holds the registry lock — retry after it finishes"
            : "could not acquire the registry write lock"),
        });
      }
    }
  const privateLoad = await loadPrivateRegistryDoc(targetRegistryPath, _fs);
  // L4：本次请求实际用的车道表原文只读一次——解析与起点 SHA 用同一份字节。
  const lanesRawStart = (() => {
    try { return typeof lanesDoc?.path === "string" ? readFileSync(lanesDoc.path, "utf8") : null; } catch { return null; }
  })();
  const lanesShaStart = lanesRawStart === null ? null : sha256OfRaw(lanesRawStart);
  const initiallyAbsent = privateLoad.status === "absent";
  let cfg = { rows: [], count: 0, validCount: 0, invalidCount: 0, effectiveAgents: {}, composeError: null, legacyFormat: false, handle: null };
  if (privateLoad.status === "readable") {
    cfg = await buildConfiguredFace(privateLoad.doc, probeEnv, lanesDoc);
    // 只建一个真实句柄：合成成功就用它；失败才退回只按车道表合成的句柄。
    laneHandle = cfg.handle ?? fallbackLaneFacts();
    panelState = {
      face: "configured", rows: cfg.rows, configuredCount: cfg.count,
      invalidCount: cfg.invalidCount, sourceUnreadable: false,
    };
  } else {
    laneHandle = fallbackLaneFacts();
  }
  recommendations = await buildLaneMatrix({ lanesDoc, cfg, handle: laneHandle, probeEnv, isFileFn, userEnvValues });
  if (privateLoad.status !== "readable") {
    // 车道表面：面板行=车道表全部车道（本机未启用也列出；就绪按车道 wiring 探测）。
    panelState = {
      face: "lane", rows: recommendations.rows, configuredCount: null,
      invalidCount: 0, sourceUnreadable: privateLoad.status === "unreadable",
    };
  }

  // 旧格式注册表：拒绝并给迁移命令（不猜测、不重建、不写入）。
  if (privateLoad.status === "readable" && cfg.legacyFormat) {
    const status = migrationStatus(privateLoad.doc, lanesDoc);
    return finalize({
      outcome: "refused",
      selected: false,
      needsSelection: true,
      candidates,
      registry: null,
      mcpSnippet: snippet,
      certification: { strictCommand: null, endorseAvailable: false, endorsed: false },
      writes: { registry: false, endorsement: false },
      reason: migrationGuidance({ status, doc: privateLoad.doc, registryPath: targetRegistryPath }),
    });
  }

  const wantEndorse = endorseWorker !== undefined;
  if (wantEndorse) {
    if (!agentId) {
      return finalize({
        outcome: "refused", selected: false, needsSelection: false, candidates, registry: null,
        mcpSnippet: snippet,
        certification: { strictCommand: null, endorseAvailable: false, endorsed: false },
        writes: { registry: false, endorsement: false },
        reason: "endorsement requires an explicit --agent selection (mutation cannot be implicit)",
      });
    }
    if (endorseWorker !== agentId) {
      return finalize({
        outcome: "refused", selected: false, needsSelection: false, candidates, registry: null,
        mcpSnippet: snippet, certification: certificationGuidance(agentId, false),
        writes: { registry: false, endorsement: false },
        reason: "endorse worker id must exactly match the selected agent id",
      });
    }
  }

  if (!agentId) {
    return finalize({
      outcome: "needs-selection", selected: false, needsSelection: true, candidates, registry: null,
      mcpSnippet: snippet,
      certification: { strictCommand: null, endorseAvailable: false, endorsed: false },
      writes: { registry: false, endorsement: false },
      reason: "no --agent <lane> given: mutation requires an explicit selection (preview shows lane candidates)",
    });
  }

  // 选择校验 + 本机值核实（只写核实过的值；缺就拒绝并点名键）。
  // 本机值探测统一走 factory 的通用能力：生效条目由本次请求的句柄合成（车道
  // wiring + 已有覆盖；与矩阵同一份），共享层不按后端名字分支。合成失败退回的
  // 车道事实句柄不带私有覆盖——此时按旧版预览取私有层原文里该车道的覆盖。
  const laneEntry = (Array.isArray(lanesDoc.lanes) ? lanesDoc.lanes : []).find((l) => isPlainObject(l) && l.id === agentId) ?? null;
  const privateOverride = isPlainObject(privateLoad.doc?.laneOverrides?.[agentId])
    ? privateLoad.doc.laneOverrides[agentId]
    : undefined;
  const composedEntry = laneEntry
    ? (laneHandle.laneWiring(agentId, cfg.handle ? undefined : privateOverride) ?? {})
    : {};
  // 承重环境变量声明表在 application 层（工厂不向上 import 应用层）：这里按车道
  // backend 取声明，预先异步读一次 User 作用域，再把同步解析器注入通用探测能力。
  const loadBearingEnvDecls = LOAD_BEARING_ENV_BY_BACKEND.get(laneEntry?.backend) ?? [];

  const machineProbe = laneEntry
    ? probeMachineWiring(composedEntry, {
      isFileFn,
      processEnv: process.env,
      loadBearingEnvDecls,
      resolveLoadBearingEnvFull,
      userEnvValues,
    })
    : null;
  const plan = planLaneOnboarding({
    lanesDoc,
    agentId,
    existingDoc: privateLoad.status === "readable" ? privateLoad.doc : null,
    machineProbe,
  });
  const machineWiring = {
    unreadyNames: Array.isArray(machineProbe?.unreadyNames) ? [...machineProbe.unreadyNames] : [],
  };
  if (!plan.ok) {
    return finalize({
      outcome: "refused", selected: false, needsSelection: false, candidates, registry: null,
      mcpSnippet: snippet, certification: certificationGuidance(agentId, false),
      writes: { registry: false, endorsement: false },
      reason: plan.reason,
    });
  }
  // 结果对象只给车道 id / 写入键名 / 路径 / 计数——绝不带 plan.doc
  // 或任何条目值（JSON 与人读同源）。
  const planSummary = buildPlanSummary(plan);

  if (!apply && !wantEndorse) {
    return finalize({
      outcome: "previewed", selected: true, needsSelection: false, candidates, registry: null,
      plan: planSummary,
      mcpSnippet: snippet, certification: certificationGuidance(agentId, false),
      writes: { registry: false, endorsement: false }, reason: null, machineWiring,
    });
  }

  const writes = { registry: false, endorsement: false };
  if (apply) {
    if (privateLoad.status === "unreadable") {
      return finalize({
        outcome: "error", selected: true, needsSelection: false, candidates, registry: null,
        plan: planSummary,
        mcpSnippet: snippet, certification: certificationGuidance(agentId, false),
        writes, reason: "existing config/agents.json is unreadable — left unchanged",
      });
    }
    // 已启用：跳过注册表写入；若同时请求背书，背书照常进行（见下方 wantEndorse）。
    // 写前判定（与一次性迁移同一个函数）：已迁完才允许 onboarding 追加。
    if (plan.added && privateLoad.status === "readable") {
      const status = migrationStatus(privateLoad.doc, lanesDoc);
      if (!status.migrated) {
        return finalize({
          outcome: "refused", selected: true, needsSelection: false, candidates, registry: null,
          plan: planSummary,
          mcpSnippet: snippet, certification: certificationGuidance(agentId, false),
          writes,
          reason: migrationGuidance({
            status,
            doc: privateLoad.doc,
            registryPath: targetRegistryPath,
          }),
        });
      }
      // 形状：agents / laneOverrides 不是对象就拒绝，绝不改写成对象。
      for (const key of ["laneOverrides", "agents"]) {
        if (Object.prototype.hasOwnProperty.call(privateLoad.doc, key) && !isPlainObject(privateLoad.doc[key])) {
          return finalize({
            outcome: "refused", selected: true, needsSelection: false, candidates, registry: null,
            plan: planSummary,
            mcpSnippet: snippet, certification: certificationGuidance(agentId, false),
            writes, reason: `config/agents.json 的 ${key} 不是对象——拒绝改写（先修配置或跑 registry validate）`,
          });
        }
      }
      if (!rewritesLosslessly(privateLoad.raw, privateLoad.doc)) {
        return finalize({
          outcome: "refused", selected: true, needsSelection: false, candidates, registry: null,
          plan: planSummary,
          mcpSnippet: snippet, certification: certificationGuidance(agentId, false),
          writes,
          reason: "config/agents.json 里有整份重写会改变写法的值（重复键/数字写法/转义写法）——拒绝改写（先手工修）",
        });
      }
    }
    if (plan.added) {
      // 改后校验与 registry validate 同一套（块级 + 逐条硬校验 + 角色合同文件）。
      // 拒绝原因只给出问题的条目 id，具体原因指向 registry validate（不接错误原文/值）。
      const validationProblems = validatePlannedRegistry(plan.doc, lanesDoc);
      if (validationProblems.length > 0) {
        const shown = validationProblems.slice(0, 3).join("；")
          + (validationProblems.length > 3 ? ` 等 ${validationProblems.length} 项` : "");
        return finalize({
          outcome: "refused", selected: true, needsSelection: false, candidates, registry: null,
          plan: planSummary,
          mcpSnippet: snippet, certification: certificationGuidance(agentId, false),
          writes,
          reason: `registry validate 同口径校验未过：${shown}；详细原因用 npm run cli -- registry validate --registry "${escapeControlChars(targetRegistryPath)}" 查看`,
        });
      }
      const nextContent = JSON.stringify(plan.doc, null, 2) + "\n";
      const stamp = (writeOptions.nowFn ?? (() => new Date()))().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
      // 所有写盘都经过注入的写方（缺省 = 与迁移同一套护栏的实现）。测试据此模拟
      // 写失败；不再保留"接收但不用"的注入参数。
      const writer = injectedWriter ?? defaultOnboardingWriter;
      let backupPath = null;
      try {
        const outcome = writer({
          registryPath: targetRegistryPath,
          rawBefore: privateLoad.status === "readable" ? privateLoad.raw : null,
          nextContent,
          stamp,
          lanesRawStart,
          lanesPath: typeof lanesDoc?.path === "string" ? lanesDoc.path : null,
          initiallyAbsent,
        });
        backupPath = outcome?.backupPath ?? null;
        writes.registry = true;
      } catch (error) {
        return finalize({
          outcome: "error", selected: true, needsSelection: false, candidates, registry: null,
          plan: planSummary,
          mcpSnippet: snippet, certification: certificationGuidance(agentId, false),
          writes: { registry: false, endorsement: false },
          backupPath: error?.backupPath ?? backupPath,
          reason: backupPath
            ? `could not write the private registry (previous file untouched; backup: ${backupPath}; retry: npm run cli -- wao onboarding --agent ${agentId} --apply)`
            : "could not write the private registry (safe write refused or failed; the previous file is untouched)",
        });
      }
    }
    const cfg = await buildConfiguredFace(plan.doc, probeEnv, lanesDoc);
    // 写盘后重新合成：成功即换成真实句柄（名册/预览与写入后的私有层一致）；
    // 失败保留写前的句柄（不退回空私有层）。
    laneHandle = cfg.handle ?? laneHandle;
    panelState = {
      face: "configured", rows: cfg.rows, configuredCount: cfg.count,
      invalidCount: cfg.invalidCount, sourceUnreadable: false,
    };
    recommendations = await buildLaneMatrix({ lanesDoc, cfg, handle: laneHandle, probeEnv, isFileFn, userEnvValues });
  }

  if (wantEndorse) {
    let existingSummary = null;
    if (_fs.existsSync(reliabilitySummaryPath)) {
      try {
        existingSummary = JSON.parse(await _fs.readFile(reliabilitySummaryPath, "utf8"));
      } catch {
        return finalize({
          outcome: "error", selected: true, needsSelection: false, candidates, registry: null, plan: planSummary,
          mcpSnippet: snippet, certification: certificationGuidance(agentId, false),
          writes, reason: "existing reliability summary is unreadable; left unchanged",
        });
      }
      if (!isPlainObject(existingSummary)) {
        return finalize({
          outcome: "error", selected: true, needsSelection: false, candidates, registry: null, plan: planSummary,
          mcpSnippet: snippet, certification: certificationGuidance(agentId, false),
          writes, reason: "existing reliability summary is not a valid summary object; left unchanged",
        });
      }
    }
    const amended = applyEndorsement(existingSummary, agentId);
    try {
      await atomicWriteJson(reliabilitySummaryPath, amended, _fs);
      writes.endorsement = true;
    } catch {
      return finalize({
        outcome: "error", selected: true, needsSelection: false, candidates, registry: null, plan: planSummary,
        mcpSnippet: snippet, certification: certificationGuidance(agentId, false),
        writes, reason: "could not write the reliability summary",
      });
    }
  }

  return finalize({
    outcome: writes.registry || writes.endorsement ? "applied" : "already-enabled",
    selected: true, needsSelection: false, candidates, registry: null,
    plan: planSummary,
    mcpSnippet: snippet, certification: certificationGuidance(agentId, wantEndorse),
    writes, reason: null, machineWiring,
  });
  } finally {
    releaseRegistryWriteLock(lockPath);
  }
}

/** 结果里的写入计划摘要（只有 id/键名/路径/计数，不含任何配置值）。 */
function buildPlanSummary(plan) {
  if (!plan?.ok) return null;
  const overrides = isPlainObject(plan.doc?.laneOverrides) ? plan.doc.laneOverrides : {};
  return {
    laneIds: [plan.laneId],
    added: plan.added === true,
    writtenKeys: isPlainObject(plan.override) ? Object.keys(plan.override).sort() : [],
    laneOverrideKeys: isPlainObject(overrides[plan.laneId]) ? Object.keys(overrides[plan.laneId]).sort() : [],
    laneOverrideCount: Object.keys(overrides).length,
    agentsCount: isPlainObject(plan.doc?.agents) ? Object.keys(plan.doc.agents).length : 0,
  };
}

/** 改后校验：registry validate 同一套（块级 + 逐条 + 角色合同文件）。
 * 失败只回问题所在（块级、合成、或转义后的条目 id），不接错误原文/配置值；
 * 具体原因由调用方指向 registry validate（诊断命令允许显示原因）。 */
function validatePlannedRegistry(doc, lanesDoc) {
  const out = [];
  if (validateRegistryBlocks(doc, lanesDoc).issues.length > 0) out.push("注册表块级配置错误");
  let handle = null;
  try { handle = registryFromDoc(doc, lanesDoc); } catch {
    return [...out, "注册表合成失败"];
  }
  for (const [id, entry] of handle.effectiveEntries()) {
    if (validateEntryWithRole(id, entry).issues.length > 0) out.push(escapeControlChars(id));
  }
  return out;
}

/**
 * 迁移指引：按 migrationStatus 的具体原因给对应文案——旧格式给带实际
 * `--registry "<路径>"` 的迁移命令；新格式自包含条目撞名给改名；只剩残留矩阵行
 * 给"跑迁移清理"（不出现改名 <agents> 这类提示）。
 */
function migrationGuidance({ status, doc, registryPath }) {
  const hasOverrides = Object.prototype.hasOwnProperty.call(doc, "laneOverrides");
  if (hasOverrides && status.laneKeysInAgents.length > 0) {
    return registryMigrationRequiredError(status.laneKeysInAgents, false, registryPath).message;
  }
  if (!hasOverrides) {
    return registryMigrationRequiredError(status.laneKeysInAgents, true, registryPath).message;
  }
  const script = `node scripts/wao-node.cjs scripts/migration/registry-lane-overrides.mjs --registry "${escapeControlChars(registryPath)}" --apply`;
  const reasons = [];
  if (status.laneRows.length > 0) reasons.push("车道矩阵行");
  if (status.danglingRows.length > 0) reasons.push("悬空矩阵行");
  if (status.labeledRows.length > 0) reasons.push("带旧 label 的矩阵行");
  if (status.multiRowAgents.length > 0) reasons.push("同一自包含条目的多行矩阵行");
  return `registry_config_invalid: 认证矩阵里还有需要清理的行（${reasons.join("、") || "形状问题"}）——运行迁移清理：${script}`;
}

/** 默认写盘器：与一次性迁移共用同一套护栏（锁/备份/复核/原子替换）。 */
export function defaultOnboardingWriter({ registryPath, rawBefore, nextContent, stamp, lanesRawStart, lanesPath, initiallyAbsent }) {
  const backupPath = rawBefore === null || rawBefore === undefined
    ? null
    : writeBackupExclusive(registryPath, stamp, Buffer.from(rawBefore, "utf8"), {
      onCandidate: (candidate, index) => {
        const check = sidecarIgnoreVerdicts(registryPath, stamp, index);
        const name = candidate.split(/[\\/]/).pop();
        const verdict = check.verdicts.find((v) => v.name === name);
        if (verdict && verdict.verdict !== "ignored") throw new Error("backup name not git-ignored");
      },
    });
  try {
    atomicReplaceRegistryFileSync(registryPath, nextContent, {
      beforeRename: () => {
        if (initiallyAbsent === true) {
          // S1：读入时不存在、替换前已出现 → 放弃写入，新文件原样保留。
          if (existsSyncReal(registryPath)) throw new Error("registry appeared during onboarding");
        } else if (typeof rawBefore === "string") {
          const nowRaw = readFileSync(registryPath, "utf8");
          if (sha256OfRaw(nowRaw) !== sha256OfRaw(rawBefore)) throw new Error("registry changed during onboarding");
        }
        if (lanesRawStart !== null && typeof lanesPath === "string") {
          let nowLanes = null;
          try { nowLanes = readFileSync(lanesPath, "utf8"); } catch { nowLanes = null; }
          if (nowLanes === null || sha256OfRaw(nowLanes) !== sha256OfRaw(lanesRawStart)) {
            throw new Error("lane table changed during onboarding");
          }
        }
      },
    });
  } catch (error) {
    error.backupPath = backupPath;
    throw error;
  }
  return { backupPath };
}

// Assemble the bounded result object (single source for --json + human output).
/**
 * R9（决策 0023；R9-C C-1/C-5/C-6）：把 panelReadiness 分级投影成有界的加性
 * 结果字段（与人类输出同源）。族系经 modelFamily 推断，是展示标签不是契约。
 *
 * 入参是 rows 数组（车道表面/已配置面共用同一条投影——单一来源）。加性字段：
 * rowCount（渲染层行数守卫）。
 * 0065（0045 §1.2 终局）：adversarialIds/implementationIds/missingAdversarial
 * 随席位角色维退役删除；新增 keyOnly 透传与 duplicateModelKeys（同 backend+
 * modelId 多键点名——tier 按行计数时的虚高提示）。
 */
function projectPanelReadiness(rows, dispatchHolds = {}) {
  const list = Array.isArray(rows) ? rows : [];
  const a = assessPanelReadiness(list, { dispatchHolds });
  return {
    tier: a.tier,
    available: a.available.map((e) => ({ id: e.id, family: e.family })),
    seats: a.seats ? a.seats.map((e) => ({ id: e.id, family: e.family })) : null,
    loginUnverified: a.loginUnverified,
    probeUnknown: a.probeUnknown,
    keyOnly: a.keyOnly,
    insufficientFamilyDiversity: a.insufficientFamilyDiversity,
    duplicateModelKeys: a.duplicateModelKeys,
    singleWorkerVacuous: a.singleWorkerVacuous,
    held: a.held,
    rowCount: list.length,
  };
}

function baseResult(partial) {
  return {
    mode: partial.outcome === "needs-selection" || partial.outcome === "previewed" ? "preview" : "apply",
    outcome: partial.outcome,
    selected: partial.selected,
    needsSelection: partial.needsSelection,
    candidates: partial.candidates,
    // JSON 只给安全摘要（没有 plan.doc、没有别的条目值）。
    registry: null,
    plan: partial.plan ?? null,
    backupPath: partial.backupPath ?? null,
    mcpSnippet: partial.mcpSnippet,
    // R5-D: bounded per-host one-line registration EXAMPLES, derived purely
    // from mcpSnippet (single source). Examples, not authority — host flags
    // drift with host versions; the host-neutral snippet above and
    // wao manual host remain the authority and the fallback.
    hostExamples: buildHostExamples(partial.mcpSnippet),
    // Bounded Host-neutral advisory acceptance projection (see buildAcceptance).
    // Carried by EVERY outcome — including refused/error — so a Fresh Lead always
    // sees the acceptance chain, PASS facts, and closed recovery branches.
    acceptance: buildAcceptance(),
    // R6-C: advisory lane-matrix recommendations (single source shared by --json
    // and human output, like acceptance). Defaults to the empty matrix so a call
    // site can never drop the field.
    recommendations: partial.recommendations ?? emptyRecommendations(),
    // 决策 0023：三席会审就绪分级（advisory 加性字段）。从 panelState.rows
    // 单次推导（panelReadiness 单一实现）——车道表面/已配置面共用同一条
    // 投影；rows 空时 tier 如实为 "none"，人类输出整块不打印。
    panelReadiness: projectPanelReadiness(partial.panelState?.rows ?? partial.recommendations?.rows ?? [], partial.dispatchHolds),
    // readiness 块的面元数据（与人类输出同源的加性字段，单点投影）——
    // panelFace: 输入行来源（"lane" 车道表面 / "configured" 已配置面）；
    // panelConfiguredCount: 已配置面时私有 registry 的 worker 数（车道表面 null）；
    // panelSourceUnreadable: 私有 registry 存在但不可读 → 按车道表面展示并标注。
    // panelInvalidEntryCount = 已配置面被 normalizeAgent 剔除的条目数
    // （车道表面恒 0；行渲染只含通过共享校验权威的条目）。
    panelFace: partial.panelState?.face ?? "lane",
    panelConfiguredCount: partial.panelState?.configuredCount ?? null,
    panelInvalidEntryCount: partial.panelState?.invalidCount ?? 0,
    panelSourceUnreadable: partial.panelState?.sourceUnreadable ?? false,
    certification: partial.certification,
    writes: partial.writes,
    // 本机值就绪事实（只报变量名，不打印值）。空表=无未就绪承重变量。
    machineWiring: partial.machineWiring ?? { unreadyNames: [] },
    reason: partial.reason ?? null,
  };
}
