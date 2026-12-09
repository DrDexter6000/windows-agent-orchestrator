// src/application/registryInventory.js
//
// M9-0: Shared application service for registry inventory.
//
// This module is the single owner of the registry list data logic:
// reading agents.json, joining reliability-summary.json certification
// status, and resolving model display labels.
//
// It also owns the displayModel SSOT — the model label resolution logic
// lives here, and src/commands/shared.js re-exports it to preserve the
// existing public contract.
//
// This service performs read-only file I/O (registry + reliability summary).
// It does not import from src/commands/*, does not parse CLI args,
// does not write to console, does not set process.exit, does not depend
// on MCP, does not modify files. (M11-7: it probes whether registry-declared
// credential env NAMES are present — names only; it never surfaces values.)

import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { readRegistry, normalizeAgent } from "../registry.js";
import { isValidCanonicalAgentId } from "../canonicalAgentId.js";
import { assessWorkerReadiness, alignReadinessToKimiTokenFile, createEnvResolver } from "./credentialReadiness.js";
// TD-111: certification advisory context 闭集 SSOT——投影层用它做 fail-closed 校验：
// summary 里的越界码/非 ISO 日期绝不透出（否则 MCP outputSchema 的 enum parse 会把
// 整个 workers 节打成 error）。MCP schema 的 enum 也从同一常量派生（无第二份清单）。
import { CERTIFICATION_REASON_CODES } from "./certificationReasons.js";
// D2-②b 残留修复（2026-10-10）：drill 转录回查走 projectBuckets 解析链 SSOT
// （平铺→桶扫描），与写侧 scripts/reliability/drillEvidence.mjs 同一布局事实。
import { resolveTranscriptPath } from "../projectBuckets.js";
// TD-131: 认证身份匹配 SSOT 从 core 下向复用（../run/dispatchInputs.js 的
// matchedCertRecord，经 ../runManager.js 转出——与 runDispatch.js 消费 R10-A/R11-1 覆盖校验器同一
// application→core 下向纪律）。显示层投影与 P1-1 派发门共用同一判定，
// 不存在第二套 identity 匹配规则。
import { matchedCertRecord, selectCertRecord } from "../runManager.js";
// TD-283：车道表 dispatchHold（Owner 的暂停派发说明）按车道 id 从
// config/lanes.json 取——CLI `registry list` 与 MCP `lead_preflight.workers` 共用本
// 服务，同一处计算（无第二套 join）。只告知、不拦截。
import { loadLanesConfig, validDispatchHold } from "../dispatchResolution.js";

// ===== M12-6 FR-02: provider readiness truth SSOT =====
//
// Strict truth projection: these fields state ONLY what THIS inventory call
// actually observed — the registry entry was configured, and authentication /
// entitlement / live status were NOT probed (this package never makes provider
// network requests and never reads credential values). The MCP wire schemas
// derive their enums from these frozen arrays (z.enum(CONFIGURATION_STATUSES)
// etc.), so it is structurally impossible for any worker to be projected as
// authenticated/entitled/checked from this inventory path.
//
// The single-element arrays are deliberate: the closed set for each field is
// exactly one value today. Adding a second value requires changing this SSOT —
// there is no second hand-maintained enum to drift.

export const CONFIGURATION_STATUSES = Object.freeze(["configured"]);
export const AUTHENTICATION_STATUSES = Object.freeze(["unknown"]);
export const ENTITLEMENT_STATUSES = Object.freeze(["unknown"]);
export const LIVE_CHECK_STATUSES = Object.freeze(["not_checked"]);

// ===== M12-25 (Outcome 1): bounded safe registry-issue projection =====
//
// When the registry source is readable but one entry cannot be
// normalized/projected, the partial inventory path returns the VALID agents
// PLUS a bounded per-entry issue list instead of aborting the whole list. The
// issue shape is deliberately closed and safe:
//   - code: a CLOSED set. "invalid_id" = the agent id is not canonical; the raw
//     id is NEVER echoed (it could be sensitive or an injection payload).
//     "invalid_configuration" = canonical id but backend/cwd/model/provider/
//     sessionReuse/waitTimeout/systemPrompt validation failed.
//   - agentId: projected ONLY when the id is canonical; otherwise null.
//   - No raw error text, config, path, or credential value is ever carried.
// The MCP wire schemas derive their enums from this frozen array (single SSOT),
// so a malformed/injected issue code can never reach the model.
export const REGISTRY_ISSUE_CODES = Object.freeze(["invalid_id", "invalid_configuration"]);
// Cap on per-entry issues returned (defensive against a pathological registry).
// The true malformed count is unbounded; issuesTruncated reports when the cap
// was hit. Exported so the MCP output schema can enforce the SAME bound.
export const REGISTRY_ISSUES_CAP = 32;

/**
 * Build the strict providerReadiness object for one worker.
 * credentialAvailability (existing closed set) is embedded so the Lead sees
 * registry-config truth and credential-presence truth together.
 * @param {"available"|"missing"|"not_required"} credentialAvailability
 * @returns {{configurationStatus: string, authenticationStatus: string, entitlementStatus: string, liveCheckStatus: string, credentialAvailability: string}}
 */
export function buildProviderReadiness(credentialAvailability) {
  return {
    configurationStatus: "configured",
    authenticationStatus: "unknown",
    entitlementStatus: "unknown",
    liveCheckStatus: "not_checked",
    credentialAvailability,
  };
}

// ===== Private helpers (owned by this module) =====

/**
 * 注册表句柄的两种形状——readRegistry 合成句柄（effectiveEntries /
 * lanesDoc）与测试注入的瘦对象（只有 listAgents/getAgent）。注入缝不合成，
 * 逐条容错面退化成"整份 listAgents"（注入对象由测试自己保证形状）。
 * @private
 */
function effectiveEntriesOf(registry) {
  if (typeof registry?.effectiveEntries === "function") return registry.effectiveEntries();
  if (typeof registry?.listAgents === "function") {
    return registry.listAgents().map((agent) => [agent.id, agent]);
  }
  return [];
}

/** 本次请求的车道表（合成句柄自带；注入的瘦对象没有 → null，调用方按旧路径现读）。 */
function registryLanesDoc(registry) {
  return registry?.lanesDoc && typeof registry.lanesDoc === "object" ? registry.lanesDoc : null;
}


/**
 * Resolve the model display label for an agent.
 * M11-9: reads the structured `model.id` field (the canonical source after
 * normalization). The legacy args/prependArgs fallbacks are removed — the
 * normalizer already extracted them to structured fields, so there is no
 * second authority to search.
 * @param {object} agent — normalized agent from registry
 * @returns {string}
 */
export function displayModel(agent) {
  if (typeof agent.model === "string") return agent.model;
  // 轴向钉（2026-10-04 census）：此列表="model 为可选项的后端"（normalize 不强制
  // model.id 的恰为老进程族后端）；kimi-web/zcode 在 normalize 强制 model.id
  // （缺席即派发前拒绝），故永不落入本回退——列表值今日正确，轴向以本注释+census
  // 登记钉住（扩员时审视：新后端 model 可选则入列）。
  return agent.model?.id
    ?? (["claude-code", "codex", "deepseek-acp", "minimax-code", "antigravity-cli"].includes(agent.backend) ? "(default)" : "-");
}

/**
 * Build the laneId → dispatchHold map from a lanes config result (TD-283).
 * Pure: an unavailable table (ok:false — structurally invalid — or a missing
 * lanes array) yields an EMPTY map, so every agent projects dispatchHold:null
 * ("车道表不可用时为 null"，不猜)。Lanes whose dispatchHold fails the shape
 * check are skipped (same fail-to-null discipline as the read side).
 */
export function laneDispatchHoldIndex(lanesDoc) {
  const map = new Map();
  if (!lanesDoc || lanesDoc.ok !== true || !Array.isArray(lanesDoc.lanes)) return map;
  for (const lane of lanesDoc.lanes) {
    if (!lane || typeof lane.id !== "string") continue;
    const hold = validDispatchHold(lane.dispatchHold);
    if (hold !== null) map.set(lane.id, hold);
  }
  return map;
}

// ===== Service implementation =====

/**
 * Read reliability-summary.json and build a certification record map.
 * Returns {} on missing file or corrupted JSON (no throw).
 * @param {string} runDir
 * @param {Function} [customReadFile] — injectable for testing
 * @returns {Promise<Record<string, string>>}
 */
async function buildCertMap(runDir, customReadFile) {
  if (!runDir) return {};
  const _readFile = customReadFile ?? readFile;
  try {
    const raw = await _readFile(join(runDir, "reliability-summary.json"), "utf8");
    const summary = JSON.parse(raw);
    const certMap = {};
    // 0045 W4a：键空间标记随表（__ 前缀=元数据槽，非席位记录；消费见投影三态门）。
    certMap.__ledgerKeySpace = summary?.ledgerKeySpace ?? null;
    for (const [id, w] of Object.entries(summary?.workers ?? {})) {
      certMap[id] = {
        status: w.status ?? "-",
        backend: w.backend,
        modelId: w.modelId,
        // TD-131: providerID 透传（此前在此被丢弃——投影层想做该维度比对也拿不到）。
        // 匹配规则见 matchedCertRecord：仅记录与 agent 双侧声明时才比对。
        providerID: w.providerID,
        // R23-C：providerKey 透传（TD-131 同款坑——投影层共用 matchedCertRecord 做
        // 该维比对必须拿得到）。原样保真三态：undefined = legacy 记录（维度跳过），
        // null = 已观察无接入方——绝不能在此归一成 null 抹掉 undefined/null 差异。
        providerKey: w.providerKey,
        // TD-111: 旧 summary（缺字段）→ undefined → 投影层归一为 null，不伪造。
        reasonCode: w.reasonCode ?? null,
        lastHealthyRunAt: w.lastHealthyRunAt ?? null,
      };
    }
    return certMap;
  } catch {
    return {};
  }
}

/**
 * Get registry inventory — the structured data behind `registry list`.
 *
 * @param {object} input
 * @param {string} input.registryPath — path to agents.json
 * @param {string} [input.runDir] — path to runs/ dir (for reliability-summary.json)
 * @param {Function} [input.readRegistryFn] — injectable readRegistry for testing
 * @param {Function} [input.readFileFn] — injectable readFile for testing
 * @param {Function} [input.userEnvReader] — injectable Windows user-env reader (M11-7)
 * @param {Function} [input.lanesDocFn] — injectable lanes config loader (TD-283;
 *   default loadLanesConfig). The returned doc feeds laneDispatchHoldIndex.
 * @returns {Promise<Array<{id, backend, model, certification, cwd, credentialAvailability, missingCredentialEnvNames, providerReadiness}>>}
 *   providerReadiness — M12-6 FR-02 strict truth object (configurationStatus
 *   "configured"; authenticationStatus/entitlementStatus "unknown";
 *   liveCheckStatus "not_checked"). Never filled with probed values: this
 *   service performs no provider network request and never reads credential
 *   values, so it can never claim authenticated/entitled/checked.
 */
export async function getRegistryInventory({
  registryPath,
  runDir,
  readRegistryFn,
  readFileFn,
  userEnvReader,
  lanesDocFn,
  // 本次请求的车道表（null 仅对象注入缝的"无车道表"）。listAgents 走合并后的
  // 生效条目；表不可用即抛 lanes_merge_unavailable。
  lanesMergeDoc,
}) {
  const _readRegistry = readRegistryFn ?? readRegistry;
  const registry = await _readRegistry(registryPath, lanesMergeDoc);
  const certMap = await buildCertMap(runDir, readFileFn);
  // dispatchHold 用**本次请求那份**车道表（合成器句柄自带；注入的
  // 对象句柄没有它时才按旧路径现读——不再为同一请求另读第二遍真实表）。
  const dispatchHoldByLane = laneDispatchHoldIndex(
    registryLanesDoc(registry) ?? (lanesDocFn ?? loadLanesConfig)(),
  );

  // M11-7 (operation closeout): ONE operation-scoped resolver shared across all
  // workers, and resolve ONLY the required credential names (preflight workers show
  // credentialAvailability, which depends solely on required names). Optional
  // inherited env (OPENAI_BASE_URL, CODEX_HOME, ...) is NOT read
  // here — it is irrelevant to the availability status and would add unnecessary
  // cold-start cost. Two workers sharing a required name read it at most ONCE.
  const resolver = createEnvResolver(userEnvReader);
  const results = [];
  for (const agent of registry.listAgents()) {
    // 决定 0074：kimiHome 车道的 credentialAvailability 按 token 文件取值
    //（缺失/为空 → "missing"；missingCredentialEnvNames 保持空表）。
    const readiness = await alignReadinessToKimiTokenFile(
      agent,
      await assessWorkerReadiness({ agent, resolver }),
      readFileFn,
    );
    results.push(projectInventoryEntry(agent, certMap, readiness, dispatchHoldByLane.get(agent.id) ?? null));
  }
  return results;
}

/**
 * M12-25: the SINGLE deterministic safe projection for registry issues at every
 * public adapter boundary — used by getRegistryInventoryWithIssues (the partial
 * projector) and aggregateLeadPreflight (lead_preflight workers) — so the
 * closed-set / canonical-id / cap / truncation rules live in ONE place, not three.
 *
 * Bounds the result to REGISTRY_ISSUES_CAP and derives issuesTruncated = the
 * source's own truncation flag OR the supplied array exceeding the cap (a
 * malicious/injected resolver that passes >cap issues with
 * issuesTruncated:false still reports truncation). Each issue is reduced to the
 * safe {code, agentId} shape: code must be in the frozen closed set (else
 * collapses to "invalid_configuration"); agentId is projected ONLY when
 * canonical, else null. Never carries raw error text, config, path, credential,
 * or any other injected field. Every supplied array element is projected
 * (M12-25C): a malformed/non-object element becomes {invalid_configuration,
 * null} rather than being filtered away, so a bad element can never vanish into
 * a clean result — and it still counts toward the cap/truncation.
 *
 * @param {Array<{code?:string, agentId?:string}>|null|undefined} rawIssues
 * @param {boolean} [sourceTruncated] — truncation flag from the upstream source.
 * @returns {{issues: Array<{code:string, agentId:string|null}>, issuesTruncated: boolean}}
 */
export function projectRegistryIssues(rawIssues, sourceTruncated = false) {
  // M12-25C: project EVERY supplied array element into the safe closed shape —
  // a malformed element (null / primitive / object without a valid code) must
  // NOT disappear into a clean result; it becomes {invalid_configuration, null}.
  // Cap, truncation, closed-set code, canonical-id-or-null, and no-leak still
  // hold; truncation now counts every projected element (malformed included).
  const cleaned = (Array.isArray(rawIssues) ? rawIssues : []).map((i) => {
    const isObj = i && typeof i === "object";
    return {
      code: isObj && REGISTRY_ISSUE_CODES.includes(i.code) ? i.code : "invalid_configuration",
      agentId: isObj && typeof i.agentId === "string" && isValidCanonicalAgentId(i.agentId)
        ? i.agentId
        : null,
    };
  });
  return {
    issues: cleaned.slice(0, REGISTRY_ISSUES_CAP),
    issuesTruncated: Boolean(sourceTruncated) || cleaned.length > REGISTRY_ISSUES_CAP,
  };
}

/**
 * M12-25B: the SINGLE shared normalization of an inventory result at every
 * public adapter boundary — the lead_preflight aggregator (workers + snapshot)
 * and the CLI all consume the default
 * service (getRegistryInventoryWithIssues) or an injected resolver through THIS
 * one function. Accepts exactly the two VALID shapes and THROWS on anything
 * else, so every caller in a try/catch FAILS CLOSED to unknown/error: a
 * null/malformed injected resolver can never masquerade a read failure as an
 * observed-empty (zero-worker) registry. "Could not read" must stay distinct
 * from "read, and there are zero agents".
 *
 * Valid shapes:
 *   - legacy bare array (strict getRegistryInventory / documented direct-
 *     application input) → {agents: <array>, issues: [], issuesTruncated: false}
 *   - partial projection {agents: Array, issues?: Array, issuesTruncated?: boolean}
 *
 * Invalid (throws): null, undefined, a primitive, an object whose `agents`
 * is not an array, OR a present-but-wrong-typed facet (a non-array `issues` or
 * a non-boolean `issuesTruncated`; null counts as present-but-wrong). Only an
 * absent (undefined) optional facet defaults. A genuinely empty-but-readable
 * registry is a VALID empty array (or {agents: []}) — it normalizes to
 * agents:[] (observed-empty), NOT unknown; only a null/malformed result throws.
 * The issues facet is carried through ONLY as-is; callers apply
 * projectRegistryIssues to bound/sanitize it.
 *
 * Idempotent: a normalized {agents, issues, issuesTruncated} re-normalizes to
 * itself, so a caller may normalize eagerly (e.g. for knownAgentIds) and replay
 * the normalized snapshot to an aggregator that normalizes again.
 *
 * @param {*} result
 * @returns {{agents: Array, issues: Array, issuesTruncated: boolean}}
 */
export function normalizeInventoryResult(result) {
  if (Array.isArray(result)) {
    return { agents: result, issues: [], issuesTruncated: false };
  }
  if (result && typeof result === "object" && Array.isArray(result.agents)) {
    // M12-25C narrow truth boundary: a PRESENT-but-wrong-typed facet is
    // malformed (an injected resolver must not smuggle issues:"bad" /
    // issuesTruncated:"false" through as an apparently clean inventory). Only
    // an ABSENT (undefined) optional facet defaults; null counts as
    // present-but-wrong. A valid empty issues array ([]) stays observed-clean.
    if (result.issues !== undefined && !Array.isArray(result.issues)) {
      throw new Error("malformed inventory result");
    }
    if (result.issuesTruncated !== undefined && typeof result.issuesTruncated !== "boolean") {
      throw new Error("malformed inventory result");
    }
    return {
      agents: result.agents,
      issues: Array.isArray(result.issues) ? result.issues : [],
      issuesTruncated: typeof result.issuesTruncated === "boolean" ? result.issuesTruncated : false,
    };
  }
  throw new Error("malformed inventory result");
}

/**
 * M12-25: Partial registry inventory — the structured data behind MCP
 * `lead_preflight.workers` when the registry source is READABLE but
 * contains one or more malformed/unsupported entries.
 *
 * Distinct from the strict getRegistryInventory (CLI `registry list`/`validate`
 * stay strict — they throw on the first bad entry). This SEPARATE projection
 * reads/normalizes each entry individually: a valid entry is projected exactly
 * as getRegistryInventory would (parity via the shared projectInventoryEntry);
 * an entry that fails normalization produces ONE bounded safe issue instead of
 * aborting the list. A whole-file unreadable/invalid-JSON source is a DISTINCT
 * failure — it throws here (readRegistry reads+JSON.parses once), never faked as
 * a partial result. Zero valid entries WITH issues is NOT an observed-clean
 * empty registry (the issues array is non-empty).
 *
 * @param {object} input — same shape as getRegistryInventory
 * @returns {Promise<{agents: Array, issues: Array<{code:string, agentId:string|null}>, issuesTruncated: boolean}>}
 */
export async function getRegistryInventoryWithIssues({
  registryPath,
  runDir,
  readRegistryFn,
  readFileFn,
  userEnvReader,
  lanesDocFn,
  // 生效车道表（null 仅对象注入缝的"无车道表"）。逐条校验走合并后条目
  //（车道键条目缺私有四轴仍有效）。
  lanesMergeDoc,
}) {
  const _readRegistry = readRegistryFn ?? readRegistry;
  // Read/parse the registry source ONCE. readRegistry throws on a missing file
  // or invalid JSON — that is a whole-source failure, NOT a per-entry issue, so
  // it propagates (the caller surfaces a hard error; never a faked partial list).
  const registry = await _readRegistry(registryPath, lanesMergeDoc);
  const certMap = await buildCertMap(runDir, readFileFn);
  const resolver = createEnvResolver(userEnvReader);
  const dispatchHoldByLane = laneDispatchHoldIndex(
    registryLanesDoc(registry) ?? (lanesDocFn ?? loadLanesConfig)(),
  );

  const agents = [];
  const rawIssues = [];
  // 未规范化的生效条目（逐条容错——单条坏条目只产一条 issue）。
  for (const [id, raw] of effectiveEntriesOf(registry)) {
    try {
      const agent = normalizeAgent(id, raw);
      // 决定 0074：kimiHome 车道的 credentialAvailability 按 token 文件取值
      //（与严格路径 getRegistryInventory 同一口径——CLI/MCP 两面一致）。
      const readiness = await alignReadinessToKimiTokenFile(
        agent,
        await assessWorkerReadiness({ agent, resolver }),
        readFileFn,
      );
      agents.push(projectInventoryEntry(agent, certMap, readiness, dispatchHoldByLane.get(agent.id) ?? null));
    } catch {
      // One malformed/unsupported entry must NOT abort the list. Record a raw
      // safe issue; the shared projector (single SSOT) bounds + truncates +
      // sanitizes it — never the raw error text / config / path / credential.
      const canonical = isValidCanonicalAgentId(id);
      rawIssues.push({
        code: canonical ? "invalid_configuration" : "invalid_id",
        agentId: canonical ? id : null,
      });
    }
  }
  return { agents, ...projectRegistryIssues(rawIssues, false) };
}

/**
 * Project ONE normalized agent into the inventory entry shape. Shared by the
 * strict getRegistryInventory and the partial getRegistryInventoryWithIssues so
 * a valid entry is projected identically in both paths (M9-1-07 CLI/MCP parity
 * is preserved — the MCP agents array deep-equals the strict service output for
 * an all-valid registry).
 */
function projectInventoryEntry(agent, certMap, readiness, dispatchHold = null) {
  // TD-111: certification 与两新 advisory 字段共用同一 identity 匹配规则
  // （backend/modelId 不一致 → 认证不可继承，新字段同样不继承）。
  // 0045 R5（W4a）：车道键台账双空间——certMap 含两种键（指纹键记录 + legacy
  // 席位键记录）；席位键未命中时按事实匹配选记录（matchedCertRecord 三态语义不变）。
  // 事实扫描回退仅对车道键台账（certSummary.ledgerKeySpace 由 buildCertMap 携带；
  // 席位键台账键缺席=真无记录——防同轴兄弟席位借录，ADR-0032 三态保真）。
  const certRecord = certMap[agent.id] !== undefined
    ? matchedCertRecord(agent, certMap[agent.id])
    : (certMap.__ledgerKeySpace === "lane-v1"
        ? Object.entries(certMap)
          .filter(([k]) => !k.startsWith("__"))
          .map(([, v]) => v)
          .find((cand) => matchedCertRecord(agent, cand) !== null) ?? null
        : null);
  return {
    id: agent.id,
    backend: agent.backend,
    model: displayModel(agent),
    // M11-9: reasoningEffort from structured field. null when absent (runtime
    // default) — never fabricated, never reverse-parsed from args.
    reasoningEffort: agent.reasoning?.effort ?? null,
    certification: certRecord ? certRecord.status : null,
    // TD-111: certification advisory context（并列新增；certificationFor 返回类型不变）。
    // 闭集外的码 / 非 bounded ISO 形状的日期 fail-closed 为 null，绝不透出。
    certificationReasonCode: boundedReasonCode(certRecord?.reasonCode),
    certificationLastHealthyAt: boundedIsoOrNull(certRecord?.lastHealthyRunAt),
    cwd: agent.cwd,
    // M11-11C: project the configured reuse mode so the Lead sees which
    // experts retain a provider-native conversation across turns. Nullable —
    // most agents do not configure sessionReuse.
    sessionReuse: agent.sessionReuse ?? null,
    credentialAvailability: readiness.credentialAvailability,
    missingCredentialEnvNames: readiness.missingCredentialEnvNames,
    // M12-6 FR-02: strict truth — never claims authenticated/entitled/live.
    providerReadiness: buildProviderReadiness(readiness.credentialAvailability),
    // TD-283: the lane's Owner pause note, joined by agent id (= lane id for
    // lane-keyed entries). null when the lane has no hold or the lane table is
    // unavailable — advisory only, never a gate.
    dispatchHold: dispatchHold ?? null,
  };
}

// TD-111 → TD-131: 单一 identity 匹配规则（matchedCertRecord，TD-131 起自
// ../run/dispatchInputs.js（经 ../runManager.js 转出）下向复用，与 P1-1 派发门共用）——summary 记录的 backend/modelId
// （providerID 双侧声明时同比对）与 registry 当前 identity 不一致 → 认证不可继承
// （原 certificationFor 语义，certification 输出 = matched ? matched.status : null，
// 行为不变；两新 advisory 字段共用同一规则）。本模块不再持有私有副本。

// TD-111: 闭集校验——summary 是磁盘数据，可能陈旧/被改；越界码 fail-closed 为 null
// （透出会使 MCP enum parse 把整个工具打成 error）。
function boundedReasonCode(code) {
  return CERTIFICATION_REASON_CODES.includes(code) ? code : null;
}

// TD-111: bounded ISO-8601 UTC 日期字符串（new Date().toISOString() 形状，允许 0-3
// 位毫秒；长度上限防御）。非字符串/不匹配 → null，绝不透出任意文本。
const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
function boundedIsoOrNull(value) {
  return typeof value === "string" && value.length <= 32 && ISO_UTC_RE.test(value) ? value : null;
}

// =====================================================================
// TD-186（2026-09-22）：只读认证证据详情 + 适用性三态。
//
// 背景（实证）：auditor 席位 effort medium→high 后重取证，summary 里
// status=certified、时间戳刷新，但记录不表达执行画像（effort=null）且 caseId
// 仍带旧档位字样——旧档证据被读成"当前画像已认证"。
//
// 边界（本节全部承诺）：
//   - 只读：本节不写文件、不派生"总体可用=true"之类的任何布尔 verdict——
//     五列只陈述事实（声明/组件观测/组合结果/证据适用性/限制与来源）。
//   - 三态闭集：matched / mismatched / undeterminable。"undeterminable 绝不算绿"：
//     它只描述"证据是否适用于当前声明画像"，不描述席位质量；适用性列永远与
//     组合结果列并列呈现，不存在合并二者的单一绿。
//   - 来源状态保真：不复用有损的 buildCertMap（缺文件/坏 JSON/读取错误都被吞成
//     空映射）——详情读取器把 missing / unparseable / read-error 分别可辨。
//   - 派发门零改动：matchedCertRecord / --require-certified 语义一律不动
//     （effort 纳入派发身份是 Owner 级决定）。
//
// TD-186 复核收口（2026-09-22 第二包，独立复核 FAIL 两条）：
//   - FAIL-A：本节的 identity 判定【不再复用】matchedCertRecord。复核实证了
//     两条反例——(1) 记录身份全缺（{status:"certified",
//     executionProfile:{effort:"high"}}）仍 matched；(2) executionProfile.modelId
//     与记录顶层 modelId 矛盾仍 matched。根因是 matchedCertRecord 的"缺字段容忍"
//     （undefined = legacy，维度跳过）是【派发门】的取舍（旧记录不误杀派发），
//     被误用到了【取证】路径——"这份证据是否证明了当前画像"缺身份就是无法证明，
//     必须 fail-closed。两套语义自此刻意并存：门禁宽容（matchedCertRecord 一字
//     不动，简表 certification 列与 P1-1 门照旧），取证严格（本节四元组判据，
//     见 assessCertEvidenceApplicability）。
//   - FAIL-B：drillRunIds 的取证闭环。转录固定回查位置 = runDir 下的
//     CERT_DRILL_TRANSCRIPTS_SUBDIR 子目录（写入侧 scripts/run-reliability.mjs
//     经 scripts/reliability/drillEvidence.mjs 下向 import 本常量，无第二份名字）；
//     只读详情层逐 id 核对可回查性，不可回查浮出为限制项（不改三态）。
// =====================================================================

// 证据适用性三态闭集（frozen；MCP/CLI 展示共用，无第二份清单）。
export const CERT_EVIDENCE_APPLICABILITY = Object.freeze(["matched", "mismatched", "undeterminable"]);

// 详情读取的台账文件状态闭集（来源状态保真——绝不折叠成"空"）。
export const CERT_LEDGER_SOURCE_STATES = Object.freeze(["ok", "missing", "unparseable", "read-error"]);

// 组件层台账文件名（ADR-0032 §5：与 reliability-summary.json 分文件共证据）。
const COMPONENT_LEDGER_FILENAME = "component-checks.json";
// TD-186 复核 FAIL-B：drill 转录的固定回查位置（相对 runDir 的子目录名，SSOT）。
// 写入侧（scripts/run-reliability.mjs 把 sentinel/scorecard 转录写在
// <runs>/reliability/<runId>.jsonl）与只读详情层（本模块逐 id 核对）共用这一份
// 名字——scripts 侧下向 import，无第二份定义。runs 归档清扫（runs prune/archive）
// 只处理 runDir 顶层 *.jsonl，子目录语料不在清扫面内（smoke/、verify/ 同款先例），
// 由写入侧按引用集自行清理（pruneUnreferencedDrillTranscripts）。
export const CERT_DRILL_TRANSCRIPTS_SUBDIR = "reliability";
// 组件观测投影上限（防御病态台账；超出截断并在 state 注明）。
const COMPONENT_OBSERVATION_CAP = 8;
// 组件层结果闭集（ADR-0032 §1；磁盘数据可能被改，闭集外 → null 不透出）。
const COMPONENT_RESULT_CLOSED_SET = ["pass", "fail", "blocked"];
// 30 天审阅提醒窗（componentLedger.mjs DEFAULT_MAX_AGE_DAYS 同值；此处只是
// 只读提示的计算常数，不是门）。
const EVIDENCE_REVIEW_WINDOW_DAYS = 30;
const DAY_MS = 86_400_000;

// ===== audit11 缺口 1（2026-09-23）：组件/夹具自然时效——SSOT 的 src 侧镜像 =====
//
// 复核实证：组件记录自身时间已过期 45 天、详情仍显示"限制：无"；夹具资格自然
// 过期但未预标注 advisory.code 时两路均无提醒。根因：observeComponentLedgerForSeat
// 只复制磁盘上的 advisory.code，未计算时效。
//
// SSOT：scripts/reliability/componentLedger.mjs::classifyComponent（过期/夹具失效
// 语义与阈值常量）。layering 冻结 src/** 不得 import scripts/**，故此处以**同值
// 常量 + 同语义纯函数**镜像；等值钉在
// test/registry-roles/certificationEvidenceInventory.test.js（测试同时 import 两侧，
// 常量或边界漂移即红）。只镜像**时间维**（classifyComponent 的 stale 维 2/3 与
// fixture 自然过期判定）；codeRef 比对维需要当前 git HEAD，详情路径不持有，不镜像。
// 全部只是只读提醒（advisory），绝不进门禁（组件层本就不进门，ADR-0032）。

// 组件记录新鲜期（天）——SSOT: componentLedger.mjs DEFAULT_MAX_AGE_DAYS。
export const COMPONENT_RECORD_MAX_AGE_DAYS = 30;
// 夹具组合认证新鲜期（天）——SSOT: componentLedger.mjs DEFAULT_FIXTURE_MAX_AGE_DAYS。
export const COMPONENT_FIXTURE_MAX_AGE_DAYS = 30;

// fixtureQualificationState（componentLedger.mjs）"expired" 判定的同语义镜像：
// owner-declared 看 ownerValidUntil；composition-cert 看 qualifiedAt 超
// COMPONENT_FIXTURE_MAX_AGE_DAYS 天。缺基准/不可解析 → 不算过期（SSOT "unknown"：
// 诚实不猜），镜像返回 false。
function fixtureQualificationExpiredMirror(fixture, nowMs) {
  if (!fixture || typeof fixture !== "object" || Array.isArray(fixture)) return false;
  if (fixture.qualifiedBy === "owner-declared") {
    if (fixture.ownerValidUntil == null) return false;
    const untilMs = Date.parse(fixture.ownerValidUntil);
    if (!Number.isFinite(untilMs)) return false;
    return nowMs > untilMs;
  }
  if (fixture.qualifiedAt == null) return false;
  const atMs = Date.parse(fixture.qualifiedAt);
  if (!Number.isFinite(atMs)) return false;
  return (nowMs - atMs) > COMPONENT_FIXTURE_MAX_AGE_DAYS * DAY_MS;
}

/**
 * 单条组件记录的自然时效（audit11 缺口 1；classifyComponent 时间维的 src 侧镜像）。
 * 判定优先级与 SSOT 一致（先消费磁盘事实，再判自然时效）：
 *   - result=blocked / 预标注 advisory（fixture-decayed、runtime-drifted 闭集内两码）
 *     → null：磁盘已带的事实由既有 component-blocked / component-advisory 限制项
 *     透出，本函数不重复计（闭集外 advisory 码 SSOT 不识别，继续判自然时效）；
 *   - 夹具资格自然过期 → "fixture-decayed"（SSOT：fixture-decayed 优先于 stale）；
 *   - lastVerifiedAt 缺失/不可解析（fail-closed：无法证明新鲜即按过期）或超过
 *     COMPONENT_RECORD_MAX_AGE_DAYS 天 → "stale"（SSOT：stale 维 2/3）；
 *   - 其余 → null（无可提醒的自然过期）。
 * @returns {null|"stale"|"fixture-decayed"}
 */
export function componentNaturalExpiry(record, now = new Date().toISOString()) {
  const r = record && typeof record === "object" && !Array.isArray(record) ? record : {};
  if (r.result === "blocked") return null;
  if (r.advisory?.code === "fixture-decayed" || r.advisory?.code === "runtime-drifted") {
    return null;
  }
  const nowMs = Date.parse(now);
  if (!Number.isFinite(nowMs)) return null;
  if (fixtureQualificationExpiredMirror(r.fixture, nowMs)) return "fixture-decayed";
  const verifiedMs = typeof r.lastVerifiedAt === "string" ? Date.parse(r.lastVerifiedAt) : Number.NaN;
  if (!Number.isFinite(verifiedMs)) return "stale";
  if ((nowMs - verifiedMs) > COMPONENT_RECORD_MAX_AGE_DAYS * DAY_MS) return "stale";
  return null;
}

function boundedTextOrNull(value, max) {
  return typeof value === "string" && value.length <= max ? value : null;
}

/**
 * 读一个台账文件并保真来源状态（TD-186 详情路径专用；buildCertMap 的有损
 * 吞错行为保持不变——旧简表不受影响）。三态：missing（ENOENT）/
 * unparseable（JSON 坏或形状坏）/ read-error（其它读失败）。绝不回显原始
 * error 文本（磁盘/路径细节不入投影）；状态本身就是可辨信号。
 * @private
 */
async function readLedgerSourceState(filePath, readFileFn) {
  const _readFile = readFileFn ?? readFile;
  let raw;
  try {
    raw = await _readFile(filePath, "utf8");
  } catch (error) {
    return { state: error?.code === "ENOENT" ? "missing" : "read-error" };
  }
  try {
    return { state: "ok", data: JSON.parse(raw) };
  } catch {
    return { state: "unparseable" };
  }
}

/**
 * 组合层台账（reliability-summary.json）详情读取：workers 非 plain object →
 * unparseable（形状坏与"无记录"严格区分）。
 * @private
 */
async function readReliabilityLedgerDetail(runDir, readFileFn) {
  if (!runDir) return { state: "missing", workers: null };
  const source = await readLedgerSourceState(join(runDir, "reliability-summary.json"), readFileFn);
  if (source.state !== "ok") return { state: source.state, workers: null };
  const workers = source.data?.workers;
  if (!workers || typeof workers !== "object" || Array.isArray(workers)) {
    return { state: "unparseable", workers: null };
  }
  // 0045 W4a：键空间标记随读（lane-v1=车道键台账可事实扫描；缺席=legacy 席位键）。
  return { state: "ok", workers, ledgerKeySpace: source.data?.ledgerKeySpace ?? null };
}

/**
 * 组件层台账（component-checks.json）只读观测：按席位 backend 前缀
 * （backend:<name>@）与可派生的 llm 前缀（llm:<providerID>/<modelId>@）列出
 * 观测到的记录（有界投影，闭集校验）。这是观测不是判定：六态分类
 * （stale/blocked/…）的 SSOT 在 scripts/reliability/componentLedger.mjs
 * （src 不得上向 import），此处只投影磁盘事实 + 计算自然时效
 * （audit11 缺口 1：componentNaturalExpiry 镜像该 SSOT 的时间维，等值钉守恒）。
 * @private
 */
async function observeComponentLedgerForSeat({ runDir, readFileFn, agent, now }) {
  const empty = (llmKeyDerivable) => ({ state: "missing", llmKeyDerivable, backend: [], llm: [], truncated: false });
  const providerID = agent.model?.providerID ?? null;
  const modelId = agent.model?.id ?? null;
  const llmKeyDerivable = providerID !== null && modelId !== null;
  if (!runDir) return empty(llmKeyDerivable);
  const source = await readLedgerSourceState(join(runDir, COMPONENT_LEDGER_FILENAME), readFileFn);
  if (source.state !== "ok") {
    return { state: source.state, llmKeyDerivable, backend: [], llm: [], truncated: false };
  }
  const components = source.data?.components;
  if (!components || typeof components !== "object" || Array.isArray(components)) {
    return { state: "unparseable", llmKeyDerivable, backend: [], llm: [], truncated: false };
  }
  const backendPrefix = `backend:${agent.backend}@`;
  const llmPrefix = llmKeyDerivable ? `llm:${providerID}/${modelId}@` : null;
  const backend = [];
  const llm = [];
  let truncated = false;
  for (const [key, record] of Object.entries(components)) {
    const isBackend = typeof key === "string" && key.startsWith(backendPrefix);
    const isLlm = llmPrefix !== null && typeof key === "string" && key.startsWith(llmPrefix);
    if (!isBackend && !isLlm) continue;
    const bucket = isBackend ? backend : llm;
    if (bucket.length >= COMPONENT_OBSERVATION_CAP) { truncated = true; continue; }
    const r = record && typeof record === "object" ? record : {};
    bucket.push({
      key: boundedTextOrNull(key, 256),
      result: COMPONENT_RESULT_CLOSED_SET.includes(r.result) ? r.result : null,
      lastVerifiedAt: boundedIsoOrNull(r.lastVerifiedAt),
      codeRef: boundedTextOrNull(r.codeRef, 64),
      runtimeFingerprint: boundedTextOrNull(r.runtimeIdentity?.fingerprint, 128),
      runtimeVerified: r.runtimeIdentity
        ? r.runtimeIdentity.verified === true
        : null,
      advisoryCode: boundedTextOrNull(r.advisory?.code, 64),
      // audit11 缺口 1：自然时效（SSOT 时间维的镜像，见 componentNaturalExpiry）。
      // null = 无可提醒的自然过期；预标注 advisory / blocked 仍走既有限制项。
      naturalExpiry: componentNaturalExpiry(r, now),
    });
  }
  return { state: "ok", llmKeyDerivable, backend, llm, truncated };
}

/**
 * worker 记录的有界投影（组合结果列）。磁盘数据可能被改：闭集/形状外的值
 * 一律 null，绝不透出任意文本。executionProfile 缺失（legacy）→ undefined
 * 原样保留（"画像未知"的判据），绝不补猜。
 * @private
 */
function projectWorkerEvidenceRecord(record) {
  if (!record || typeof record !== "object" || Array.isArray(record)) return null;
  const profile = record.executionProfile;
  return {
    status: boundedTextOrNull(record.status, 32),
    backend: boundedTextOrNull(record.backend, 64),
    modelId: boundedTextOrNull(record.modelId, 128),
    providerID: boundedTextOrNull(record.providerID, 128),
    // R23-C 三态保真：undefined（legacy 记录）≠ null（已观察无接入方）。
    providerKey: record.providerKey === undefined ? undefined : boundedTextOrNull(record.providerKey, 256),
    certificationScope: boundedTextOrNull(record.certificationScope, 16),
    reasonCode: boundedReasonCode(record.reasonCode),
    lastHealthyRunAt: boundedIsoOrNull(record.lastHealthyRunAt),
    lastFullHealthyRunAt: boundedIsoOrNull(record.lastFullHealthyRunAt),
    executionProfile: profile && typeof profile === "object" && !Array.isArray(profile)
      ? {
        effort: boundedTextOrNull(profile.effort, 16),
        modelId: boundedTextOrNull(profile.modelId, 128),
        providerID: boundedTextOrNull(profile.providerID, 128),
        providerKey: boundedTextOrNull(profile.providerKey, 256),
        runtimeFingerprint: boundedTextOrNull(profile.runtime?.fingerprint, 128),
        runtimeVerified: profile.runtime ? profile.runtime.verified === true : null,
        codeRef: boundedTextOrNull(profile.codeRef, 64),
        capturedAt: boundedIsoOrNull(profile.capturedAt),
        drillRunIds: profile.drillRunIds && typeof profile.drillRunIds === "object"
          ? Object.fromEntries(
            Object.entries(profile.drillRunIds)
              .slice(0, 16)
              .map(([drill, runId]) => [boundedTextOrNull(drill, 64), boundedTextOrNull(runId, 128)]),
          )
          : undefined,
      }
      : undefined,
  };
}

/**
 * TD-186 复核 FAIL-A 收口：画像身份字段的完整性判据（fail-closed）。
 * 四元组 modelId / providerID / providerKey / effort：
 *   - modelId / effort 必须是非空字符串；
 *   - providerID / providerKey 的合法形状 = 非空字符串，或 null（= 已观察、确认
 *     无接入方——null 是【完整】的声明，不是缺失）。
 * 缺失（undefined）/ 其它类型 / 空串都判不完整——"身份全缺仍 matched"的复核
 * 反例由这里关死：缺身份 = 无法证明，绝不能 matched。
 * @private
 */
function invalidProfileIdentityFields(profile, { effortUnexpressed = false } = {}) {
  const isNonEmptyString = (v) => typeof v === "string" && v.length > 0;
  const invalid = [];
  if (!isNonEmptyString(profile.modelId)) invalid.push("modelId");
  // 0046 §6（TD-186 三态修订）："通道不可表达"≠"证据缺失"——画像 effort=null 在
  // 当前席位同样不表达 effort（kimi-web 形，行为面配了即拒）时是**声明态**而非
  // 缺失：完整性通过，比对层 null≡null 相等。effortUnexpressed 由调用方按当前
  // 配置派生（declaredEffort 为 null/缺席）；仅画像侧 null 而配置侧有声明的
  // 形状仍判缺（记录与配置对通道表达力的声明矛盾，走 mismatch 路径前的完整性
  // 拦截——不伪装成 matched）。
  if (!isNonEmptyString(profile.effort) && !(effortUnexpressed && profile.effort === null)) invalid.push("effort");
  if (profile.providerID !== null && !isNonEmptyString(profile.providerID)) invalid.push("providerID");
  if (profile.providerKey !== null && !isNonEmptyString(profile.providerKey)) invalid.push("providerKey");
  return invalid;
}

/**
 * TD-186 复核 FAIL-A 收口：记录顶层身份与 executionProfile 身份的内部矛盾维度。
 * 顶层字段 undefined（legacy 未声明）不参与；一旦在场（含 null），与画像侧对应
 * 字段不同即矛盾——同一记录两处声明打架，任何一侧都不能被采信为"已验证"。
 * @private
 */
function profileContradictionFields(record, profile) {
  const dims = [];
  if (record.modelId !== undefined && record.modelId !== profile.modelId) dims.push("modelId");
  if (record.providerID !== undefined && record.providerID !== profile.providerID) dims.push("providerID");
  if (record.providerKey !== undefined && record.providerKey !== profile.providerKey) dims.push("providerKey");
  return dims;
}

/**
 * TD-186 复核 FAIL-A 收口：executionProfile 四元组与当前席位有效配置的逐字段
 * 比对（不含 backend——backend 只活在记录顶层，由调用方单独比对；不含 effort——
 * effort 有专属限制项措辞）。providerKey：决定 0106 起当前侧恒为 null，记录侧
 * 非 null 字符串 ⇒ 不等（mismatched）；null ⇒ 相等。
 * @private
 */
function profileConfigMismatchFields(agent, profile) {
  const dims = [];
  if ((agent.model?.id ?? null) !== profile.modelId) dims.push("modelId");
  if ((agent.model?.providerID ?? null) !== profile.providerID) dims.push("providerID");
  // 决定 0106：当前侧恒为 null——记录侧带非空 providerKey 即 mismatch。
  if (profile.providerKey !== null && profile.providerKey !== undefined) dims.push("providerKey");
  return dims;
}

/**
 * 证据适用性三态判定（纯函数；TD-186 复核 FAIL-A 起 fail-closed，不再调用
 * matchedCertRecord——见本节头注释的两套语义并存说明）。
 *
 * 判据（优先级从高到低）：
 *   - 台账来源状态非 ok（missing/unparseable/read-error）→ undeterminable
 *     （来源不可用绝不折叠成"无证据即匹配"）；
 *   - 该席位无 worker 记录 → undeterminable（缺证据 ≠ 匹配）；
 *   - 记录无 executionProfile（legacy）→ undeterminable（旧画像不明时不得宣称
 *     当前已验证——TD-186 触发句）；
 *   - executionProfile 身份四元组不完整（modelId/effort 非非空字符串；
 *     providerID/providerKey 非「非空字符串或 null」）→ undeterminable
 *     （复核反例①：身份全缺绝不能 matched）；
 *   - 记录顶层身份与画像身份矛盾（modelId/providerID/providerKey 任一字段
 *     在场且不同）→ mismatched（复核反例②：内部矛盾不得判 matched）；
 *   - 四元组与当前声明不一致（含顶层 backend 声明不一致、provider 一侧 null
 *     一侧非 null、effort 不同）→ mismatched；
 *   - 四元组全等 → matched。
 *
 * 附加限制项（不改三态，只进 limitations）：30 天审阅窗提醒（组合记录时间戳
 * 超期/缺失）、组件台账来源状态、组件 blocked/advisory 观测、组件/夹具自然时效
 * （audit11 缺口 1：componentNaturalExpiry——SSOT componentLedger.mjs 时间维的
 * 等值镜像，未预标注的自然过期同样点名，绝不淡化成"无"）。
 *
 * audit12 F1（2026-09-23）：限制项汇总在【所有】返回路径执行。复核实证：本函数
 * 此前的早返回（ledger 非 ok / 无记录 / 画像缺失或不完整 / 矛盾 / mismatch）都
 * 提前 return，组件限制汇总只在 matched 尾部执行——"组件过期 + effort 不匹配"
 * 只剩 effort-mismatch、"夹具过期 + legacy 无画像"只剩画像未记录、"组件过期 +
 * 组合无记录/读取错误"只剩组合来源问题（observeComponentLedgerForSeat 已算出
 * naturalExpiry 却被早返回丢弃）。限制项是并列事实列，不是 matched 的装饰：
 * 组件限制（componentObservationLimitations）现在入口处一次算好，逐路径追加。
 *
 * @returns {{applicability: "matched"|"mismatched"|"undeterminable", limitations: string[]}}
 */
export function assessCertEvidenceApplicability({
  agent,
  ledgerState,
  workerRecord,
  componentObservation = null,
  now = new Date().toISOString(),
} = {}) {
  // audit12 F1：组件限制汇总与适用性判定正交——先算好，所有返回路径都带上。
  const componentLimits = componentObservationLimitations(componentObservation);
  const limitations = [];
  if (ledgerState !== "ok") {
    limitations.push(`reliability-ledger:${ledgerState}`);
    return { applicability: "undeterminable", limitations: [...limitations, ...componentLimits] };
  }
  if (!workerRecord || typeof workerRecord !== "object") {
    limitations.push("no-worker-record: 组合层台账无该席位记录（缺证据 ≠ 匹配）");
    return { applicability: "undeterminable", limitations: [...limitations, ...componentLimits] };
  }
  const profile = workerRecord.executionProfile;
  if (!profile || typeof profile !== "object" || Array.isArray(profile)) {
    limitations.push("execution-profile-not-recorded: legacy 证据不表达执行画像（effort 未知），不得当当前画像已验证");
    return { applicability: "undeterminable", limitations: [...limitations, ...componentLimits] };
  }
  // 复核反例①收口：四元组完整性 fail-closed——任一字段缺失/非字符串/空 ⇒
  // undeterminable（绝不能 matched）。
  const declaredEffortForShape = agent?.reasoning?.effort ?? null;
  const invalidFields = invalidProfileIdentityFields(profile, { effortUnexpressed: declaredEffortForShape === null });
  if (invalidFields.length > 0) {
    limitations.push(
      `execution-profile-incomplete:${invalidFields.join("+")}（画像身份四元组不完整：modelId/effort 须非空字符串，providerID/providerKey 须非空字符串或 null=无接入方；缺身份 = 无法证明，绝不能 matched）`,
    );
    return { applicability: "undeterminable", limitations: [...limitations, ...componentLimits] };
  }
  // 复核反例②收口：顶层身份与画像身份矛盾 ⇒ mismatched（内部矛盾不得判 matched）。
  const contradictionFields = profileContradictionFields(workerRecord, profile);
  if (contradictionFields.length > 0) {
    limitations.push(
      `identity-contradiction:${contradictionFields.join("+")}（executionProfile 与记录顶层身份矛盾——同一记录两处声明打架，不得判 matched）`,
    );
    return { applicability: "mismatched", limitations: [...limitations, ...componentLimits] };
  }
  // 四元组（+ 顶层 backend）与当前席位有效配置比对：任一字段不同 ⇒ mismatched。
  const mismatchDims = [];
  if (workerRecord.backend !== undefined && workerRecord.backend !== agent.backend) {
    mismatchDims.push("backend");
  }
  mismatchDims.push(...profileConfigMismatchFields(agent, profile));
  if (mismatchDims.length > 0) {
    limitations.push(
      `identity-mismatch:${mismatchDims.join("+")}（认证身份不可继承：fail-closed 四元组比对，任一字段不同即 mismatched）`,
    );
  }
  const declaredEffort = agent.reasoning?.effort ?? null;
  if (profile.effort !== declaredEffort) {
    limitations.push(
      `effort-mismatch: declared=${declaredEffort ?? "null"} evidence=${profile.effort}（席位 reasoning 已变，旧证据对新画像不适用——定向重验或记录暂缓）`,
    );
  }
  if (mismatchDims.length > 0 || profile.effort !== declaredEffort) {
    return { applicability: "mismatched", limitations: [...limitations, ...componentLimits] };
  }
  // 身份与 effort 均匹配 → matched。仍并列非门控限制项（matched ≠ 可用）：
  const basis = workerRecord.lastFullHealthyRunAt ?? workerRecord.lastHealthyRunAt ?? null;
  const basisMs = basis ? Date.parse(basis) : Number.NaN;
  if (!basis || !Number.isFinite(basisMs)) {
    limitations.push("no-all-green-timestamp-on-record: 记录无全绿时间戳（新鲜度不可证）");
  } else {
    const ageDays = Math.floor((Date.parse(now) - basisMs) / DAY_MS);
    if (ageDays > EVIDENCE_REVIEW_WINDOW_DAYS) {
      limitations.push(`evidence-age:${ageDays}d>${EVIDENCE_REVIEW_WINDOW_DAYS}d-review-window: 审阅提醒（窗是提醒不是门，也不能替代配置变更后的影响判断）`);
    }
  }
  limitations.push(...componentLimits);
  return { applicability: "matched", limitations };
}

/**
 * 组件观测限制项汇总（audit12 F1 从 matched 尾部抽出的独立纯函数）：
 * 组件台账来源状态（missing/unparseable/read-error 与组合证据分开可辨）、
 * blocked 观测、磁盘预标注 advisory、自然时效（audit11 缺口 1：
 * componentNaturalExpiry——SSOT componentLedger.mjs 时间维的等值镜像）。
 * 只提醒不改三态——全部是 advisory，绝不是门。assessCertEvidenceApplicability
 * 的所有返回路径都必须带上本汇总（限制项是并列事实列，不是 matched 的装饰）。
 * @private
 */
function componentObservationLimitations(componentObservation) {
  if (!componentObservation) return [];
  const limitations = [];
  if (componentObservation.state !== "ok") {
    limitations.push(`component-ledger:${componentObservation.state}（组件观测来源不可用，与组合证据分开可辨）`);
    return limitations;
  }
  const blocked = [...componentObservation.backend, ...componentObservation.llm]
    .filter((r) => r.result === "blocked").length;
  if (blocked > 0) limitations.push(`component-blocked:${blocked} 条组件记录 blocked（验证时夹具/基础设施不可用）`);
  const advised = [...componentObservation.backend, ...componentObservation.llm]
    .filter((r) => r.advisoryCode).map((r) => r.advisoryCode);
  for (const code of [...new Set(advised)].slice(0, 4)) {
    limitations.push(`component-advisory:${code}`);
  }
  // audit11 缺口 1：自然时效限制项（SSOT componentLedger.mjs 时间维的镜像，
  // 阈值常量 COMPONENT_RECORD_MAX_AGE_DAYS / COMPONENT_FIXTURE_MAX_AGE_DAYS 与
  // SSOT 等值钉守恒）。只提醒不改三态——过期是 advisory，绝不是门。
  const fixtureDecayed = [...componentObservation.backend, ...componentObservation.llm]
    .filter((r) => r.naturalExpiry === "fixture-decayed").length;
  if (fixtureDecayed > 0) {
    limitations.push(
      `component-fixture-decayed:${fixtureDecayed} 条组件记录夹具资格自然过期（qualifiedAt 超 ${COMPONENT_FIXTURE_MAX_AGE_DAYS} 天新鲜期或 ownerValidUntil 已过，且未预标注——SSOT componentLedger.mjs fixture-decayed；advisory 提醒非门）`,
    );
  }
  const recordExpired = [...componentObservation.backend, ...componentObservation.llm]
    .filter((r) => r.naturalExpiry === "stale").length;
  if (recordExpired > 0) {
    limitations.push(
      `component-expired:${recordExpired} 条组件记录自然过期（lastVerifiedAt 超 ${COMPONENT_RECORD_MAX_AGE_DAYS} 天新鲜期或缺时间戳不可证新鲜——SSOT componentLedger.mjs stale；advisory 提醒非门）`,
    );
  }
  return limitations;
}

// drillRunIds 值的合法形状（runManager 默认 runId：run_ + 时间戳 + base36 随机；
// 自定义 runId 也受同一字符集约束）。形状外的值（含占位 "unknown"）不进路径
// 拼接（磁盘数据可能被改——不做存在性探测的遍历原语），直接判不可回查。
const DRILL_RUN_ID_SHAPE_RE = /^[A-Za-z0-9_-]+$/;

/**
 * TD-186 复核 FAIL-B：drillRunIds 逐 id 回查性核对（只读观测，不改三态——
 * 不可回查浮出为限制项）。id 的转录按写入侧约定位于
 * `<runDir>/<CERT_DRILL_TRANSCRIPTS_SUBDIR>/`（D2-②b 起平铺与 projects/<slug>/
 * 桶两态——经 projectBuckets 解析链定位；写入侧 scripts/run-reliability.mjs
 * 落账 + 写盘守卫 + 引用集清理）。
 * 状态枚举（WQ-02）：
 *   - 无 runDir / 记录无画像 / 无 drillRunIds / 某 drill 的 id 为 null → 无限制项
 *     （null = 如实"未记录 id"，设计内状态，不是缺陷）；
 *   - id 非字符串/空/形状外（含 "unknown" 占位）、转录文件不在场、或解析抛错
 *     （多副本冲突）→ 该 drill 计入 drill-evidence-unresolvable
 *     限制项（取证链断裂的可见面）。
 * @private
 */
function drillEvidenceLimitations(runDir, workerRecord, existsFn) {
  if (!runDir) return [];
  const ids = workerRecord?.executionProfile?.drillRunIds;
  if (!ids || typeof ids !== "object" || Array.isArray(ids)) return [];
  const unresolvable = [];
  for (const [drill, runId] of Object.entries(ids)) {
    if (runId === null || runId === undefined) continue;
    let resolvable = false;
    if (typeof runId === "string" && DRILL_RUN_ID_SHAPE_RE.test(runId)) {
      try {
        resolvable = existsFn(resolveTranscriptPath(join(runDir, CERT_DRILL_TRANSCRIPTS_SUBDIR), runId, { cwdHint: null }));
      } catch { // 多副本哈希冲突 → fail-closed：不可回查
        resolvable = false;
      }
    }
    if (!resolvable) unresolvable.push(drill);
  }
  if (unresolvable.length === 0) return [];
  const shown = unresolvable.slice(0, 8).join("+");
  return [
    `drill-evidence-unresolvable:${shown}${unresolvable.length > 8 ? "+…" : ""}（drillRunIds 记录了 id 但转录在 runs/${CERT_DRILL_TRANSCRIPTS_SUBDIR}/ 不可解析（平铺或 projects/<slug>/ 桶两态）——取证链断裂；硬禁令状态：不得存在"摘要里有 id、磁盘上没有该转录"）`,
  ];
}

/**
 * TD-186 只读认证证据详情：每个在册席位一行五列（声明 / 组件观测 / 组合结果 /
 * 证据适用性 / 限制与来源）。既有查询路径（CLI `registry list --cert-evidence`；
 * MCP 侧共用本服务模块）消费；简表（getRegistryInventory /
 * getRegistryInventoryWithIssues）投影形状零改动。
 *
 * 绝不派生任何"总体可用=true"式布尔——适用性三态是"证据是否适用于当前声明
 * 画像"的事实列，与组合结果（质量）并列呈现，永不合并成单一绿。
 *
 * @param {object} input
 * @param {string} input.registryPath
 * @param {string} [input.runDir]
 * @param {Function} [input.readRegistryFn]
 * @param {Function} [input.readFileFn]
 * @param {Function} [input.existsFn] — 转录存在性探测（测试注入；默认 existsSync）
 * @param {string|Date} [input.now] — 新鲜度计算基准（测试注入）
 * @returns {Promise<Array<object>>}
 */
export async function getCertificationEvidenceInventory({
  registryPath,
  runDir,
  readRegistryFn,
  readFileFn,
  existsFn = existsSync,
  now = new Date().toISOString(),
  // 本次请求的车道表（null 仅对象注入缝的"无车道表"；声明列与派发同源）。
  lanesMergeDoc,
} = {}) {
  const _readRegistry = readRegistryFn ?? readRegistry;
  const registry = await _readRegistry(registryPath, lanesMergeDoc);
  const ledger = await readReliabilityLedgerDetail(runDir, readFileFn);
  const rows = [];
  for (const agent of registry.listAgents()) {
    const component = await observeComponentLedgerForSeat({ runDir, readFileFn, agent, now });
    // 0045 R5（W4a）：车道键台账双空间选择（席位键优先，事实匹配兜底）。
    // 同门：车道键台账才做事实扫描回退（席位键台账键缺席=真无记录）。
    const workerRecord = ledger.state === "ok"
      ? (ledger.workers[agent.id]
        ?? (ledger.ledgerKeySpace === "lane-v1"
          ? Object.entries(ledger.workers)
            .filter(([k]) => !k.startsWith("__"))
            .map(([, v]) => v)
            .find((cand) => matchedCertRecord(agent, cand) !== null)
          : undefined))
      : undefined;
    const verdict = assessCertEvidenceApplicability({
      agent,
      ledgerState: ledger.state,
      workerRecord,
      componentObservation: component,
      now,
    });
    // TD-186 复核 FAIL-B：drillRunIds 回查性只读观测（并列限制项，不改三态）。
    const drillLimits = drillEvidenceLimitations(runDir, workerRecord, existsFn);
    rows.push({
      id: agent.id,
      // 列 1：声明（当前 registry 生效画像——与派发同源）。
      declared: {
        backend: agent.backend,
        modelId: agent.model?.id ?? null,
        providerID: agent.model?.providerID ?? null,
        // 决定 0106：providerKey 维恒为 null（provider 通道退役）。
        providerKey: null,
        effort: agent.reasoning?.effort ?? null,
      },
      // 列 2：组件观测（component-checks.json 的只读事实，非判定）。
      componentObserved: component,
      // 列 3：组合结果（reliability-summary worker 记录有界投影；无记录 → null）。
      combined: {
        state: ledger.state,
        record: projectWorkerEvidenceRecord(workerRecord),
      },
      // 列 4：证据适用性（三态闭集；"无法判断"绝不算绿）。
      applicability: verdict.applicability,
      // 列 5：限制与来源（两本台账的来源状态分别可辨 + 非门控限制项）。
      limitationsAndSources: {
        limitations: [...verdict.limitations, ...drillLimits],
        sources: [
          { file: "runs/reliability-summary.json", state: ledger.state },
          { file: `runs/${COMPONENT_LEDGER_FILENAME}`, state: component.state },
        ],
      },
    });
  }
  return rows;
}
