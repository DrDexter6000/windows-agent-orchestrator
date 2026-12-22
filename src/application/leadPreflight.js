// src/application/leadPreflight.js
//
// M11-8A: Lead single-call preflight aggregator (ADVISORY, not a gate).
//
// Aggregates the mechanical facts a Lead needs to start WAO orchestration —
// workspace binding, worker credential availability, and active runs — into ONE
// result. 决定 0129（第 134 批）：原 `registry_list` 与 `runs_list` 两个只读
// MCP 工具的能力并入本聚合器——workers[] 条目与原 registry_list 的
// AGENT_ENTRY 同形（cwd/sessionReuse/missingCredentialEnvNames/dispatchHold
// 随全量透传、不设比原工具更紧的上限），可选 recentRuns 返回最近运行清单
//（limit 1..100 且支持 activeOnly；与原 runs_list.runs[] 同形、同一 listRuns
// 服务，含截断与 unresolvedCount 事实）。
//
// This is an OPTIONAL ADVISORY aggregator, NOT an authorization gate:
//   - It never produces permit/token/approval/preflightPassed state.
//   - run_dispatch does NOT depend on it having succeeded.
//   - Each check is settled INDEPENDENTLY: a failure in one section
//     does NOT swallow the others (workspace/registry results are still returned).
//   - The output reports observations + warnings + manualChecks. It does NOT use
//     PASS/FAIL (which a Lead might misread as a global verdict). A check-level
//     status is `observed` | `warning` | `unknown`.
//   - Active runs, conditional workers, and a dirty workspace are reported as
//     FACTS only — never auto-interpreted as a dispatch prohibition. The Lead
//     decides.
//
// Architectural contract:
//   - Does NOT import src/mcp/*, src/commands/*, MCP SDK, or zod.
//   - Does NOT shell out or call the WAO CLI. The ONE git-subprocess fact
//     (server-build drift) comes from serverBuildFacts.js as an INJECTED
//     dependency — this module consumes only the structured result.
//   - Does NOT dispatch, stop, select a worker, write transcript/worktree/branch,
//     or persist anything. The verification-gate status line is a pure READ of
//     the machine lease (createVerificationGate().status() — the same read-only
//     API the `runs gate` CLI displays; no claim, no heartbeat, no writes).
//   - Composes existing application services (getRegistryInventory, listRuns,
//     verificationGate.status).

import {
  getRegistryInventory,
  buildProviderReadiness,
  projectRegistryIssues,
  normalizeInventoryResult,
} from "./registryInventory.js";
import { createVerificationGate, KNOWN_GATE_LEASE_OWNERS } from "../verificationGate.js";
import { projectBucketLabel } from "../projectIdentity.js";
// 决定 0100：runs/projects/ 桶数提示——解析链扫描全部桶（无上限），桶数增长
// 只在这里被观测成一条事实行（不改 checkStatus、不影响 complete）。
import { countProjectBuckets, PROJECT_BUCKET_HINT_THRESHOLD } from "../projectBuckets.js";
// 0087（0097 修订）：车道画像紧凑投影——结构化投影只在 lead_preflight.lanes
// 一处出 MCP；派发受理的 laneFacts 回显行由 laneFactsLine 从同一投影派生。
// 闭集常量 re-export 给 MCP 层派生 zod enum/上限（单一 SSOT，不复制清单）。
// 0097：投影新增 costTier/costTierScale/ownerRules/score 的上限同样经此转出。
import {
  projectLaneProfiles,
  compactLaneRow,
  COST_TIER_MAX,
  COST_TIER_SCALE_MAX_CHARS,
  LANE_DETAIL_POINTER,
  OWNER_RULES_CAP,
  OWNER_RULE_MAX_CHARS,
  PROJECTION_ROWS_CAP,
  QUOTA_POOL_MAX_CHARS,
  QUOTA_POOL_NOTE,
  RATING_BASES,
  RATING_DIMENSIONS,
  RATINGS_STATES,
  REVIEW_REASON_MAX_CHARS,
  REVIEW_REASONS_CAP,
  SCALE_MAX_CHARS,
  USE_MAX_CHARS,
} from "./laneProfile.js";
// 0087 §5：MCP 服务处在 worker 上下文时 lanes 置 null（WAO 不向 worker 投影
// 画像）。判定注入以便测试；缺省读真实 env/cwd。
import { nestedDispatchContext } from "../nestedDispatchGuard.js";
// 本次请求的注册表句柄是车道信息的唯一合成入口：调用面传入句柄（名册与画像共用
// 同一次合成）；直接应用层调用（测试/脚本）未传句柄时退回"只按本次请求的车道表
// 合成"的车道事实句柄——画像仍在句柄里读，本模块不自己读盘。
import { makeLaneFactsHandle, normalizeAgent } from "../registry.js";
// 344 批：派工路线（lanePlan）——与 wao lanes 共用同一个函数（application/lanePlan.js）；
// 路线状态文件的缺省路径也归它那层（routeState.js）。
import { preflightLanePlan } from "./lanePlan.js";
import { defaultRouteStatePath } from "./routeState.js";

// 决定 0113：待 Lead 收口事项（open item: 行）——wao/run_* 分支的收口/裁定
// 状态、.wao-worktrees/ 运行树、同项目时的收件箱未处理条数。只读收集器在
// leadOpenItems.js；这里只消费行（advisory，不动 checkStatus/complete）。
import { collectLeadOpenItems } from "./leadOpenItems.js";
// 第 242a 批：最近 24 小时里有失败席位、又没有成功跟进的会审——每场一行 open item
// （consultId、失败席位与原因码、重发/关掉两条命令）。哪些席位算未了结由未收尾清单
// 决定（第 270 批：不再自己读转录推一遍）。
import { collectConsultFailureOpenItems } from "./consultFailures.js";
// 第 270 批：未收尾失败清单——看板与这里同一份推导（openFailures.js）。这一段只把清单
// 落成一行；取数器由服务端持有（每项目一个读模型实例），测试可注入 openFailuresFn。
import { createProjectOpenFailures, isWorkerQuestionOpenItem, openFailuresOpenItemLine } from "./openFailures.js";
// TD-341（第 89 批 C2）：疑似死掉的运行的 runner 缺席证明——候选来自 listRuns
// 的同一次扫描（unresolved 候选），逐个串行做前置筛选 + 证明；成立的汇成一条
// `open item: ` 观察行（与决定 0113 同口径）。证明 deps 由调用面注入（非 null 即开）。
import { probeRunnerGoneCached, createRunnerGoneProofCache } from "./runnerGoneProof.js";
import { readTranscript } from "../transcript.js";
import { resolveTranscriptPath } from "../projectBuckets.js";

export {
  COST_TIER_MAX,
  COST_TIER_SCALE_MAX_CHARS,
  LANE_DETAIL_POINTER,
  OWNER_RULES_CAP,
  OWNER_RULE_MAX_CHARS,
  PROJECTION_ROWS_CAP,
  QUOTA_POOL_MAX_CHARS,
  QUOTA_POOL_NOTE,
  RATING_BASES,
  RATING_DIMENSIONS,
  RATINGS_STATES,
  REVIEW_REASON_MAX_CHARS,
  REVIEW_REASONS_CAP,
  SCALE_MAX_CHARS,
  USE_MAX_CHARS,
};

/**
 * @typedef {Object} PreflightWorkspace
 * @property {boolean} bound
 * @property {("call_target"|"server_config"|"mcp_root"|null)} source
 * @property {string|null} workspaceRoot
 *   批 119（A3）：规范化后的绝对根路径（原绑定状态查询工具的职责收编于此）。
 *   null when unbound.
 * @property {string|null} gitHead
 * @property {boolean|null} dirty
 * @property {("server_config_git_proof_failed"|"no_workspace_authority"|null)} unboundReason
 *   Recovery fact (M12-19): closed-set reason the workspace is not bound.
 *   null when bound, or when the caller supplied no reason (never fabricated).
 */
/**
 * @typedef {Object} PreflightWorker
 * @property {string} id
 * @property {string} backend
 * @property {string} model
 * @property {string|null} certification
 * @property {string|null} certificationReasonCode
 *   TD-111: closed-set machine code for why the worker is not certified (SSOT
 *   CERTIFICATION_REASON_CODES); null when certified / no summary / legacy
 *   summary without the field — never fabricated, never free text.
 * @property {string|null} certificationLastHealthyAt
 *   TD-111: bounded ISO-8601 UTC timestamp of the worker's most recent
 *   all-green case (freshness); null when never green / legacy data.
 * @property {("available"|"missing"|"not_required")} credentialAvailability
 */
/**
 * @typedef {Object} PreflightActiveRun
 * @property {string} runId
 * @property {string} agentId
 * @property {string} state
 * @property {boolean} terminal
 * @property {string|null} updatedAt
 */

// Cap on active runs returned in one preflight (bounded to keep the advisory
// result small even under runaway conditions). The TRUE count is reported
// separately as activeRunCount + activeRunsTruncated.
// Exported so the MCP output schema enforces the SAME bound (single SSOT).
export const ACTIVE_RUNS_CAP = 10;
// 决定 0129（第 134 批会审修正）：workers **不设上限**。原 `registry_list`
// 工具返回全部有效席位，registry 本身也没有条目数上限（readRegistry 逐条读
// agents）；preflight 的 workers 用同一边界，schema 也不设 max——不制造比原
// 工具更紧的上限。
// 决定 0129：recentRuns 的请求上限与原 runs_list 一致（该工具缺省 50、上限
// 100）；activeOnly 缺省 false。MCP schema 与这里同值，聚合器对越界值回落缺省。
export const RECENT_RUNS_LIMIT_DEFAULT = 50;
export const RECENT_RUNS_LIMIT_MAX = 100;
// TD-341（第 89 批 C2）：runner 缺席证明的 unresolved 候选上限（listRuns 同一
// 次扫描里有界保留，按 updatedAt 新到旧）。超出上限的照旧只计入
// unresolvedRunCount，不做证明、不进 open item 行。
export const UNRESOLVED_RUNNER_GONE_CANDIDATES_CAP = 5;
// TD-341（二轮续修 6）：Section 3b 串行证明的总时间预算。进程扫描单次超时 30s、
// 身份判定 10s，无预算时最坏会超过宿主的 MCP 请求超时（约 60s）。已用满预算就
// 不再发起新的证明；未证明的候选不列入 open item 行，也不另加任何行或字段。
export const RUNNER_GONE_PREFLIGHT_BUDGET_MS = 20000;
// TD-341：open item 行的字符上限（与 observations 的 wire 上限同值，这里在构造
// 侧强制截断 runId 清单，不依赖 wire 兜底）。
export const RUNNER_GONE_OPEN_ITEM_MAX_LEN = 512;
// Closed set of unbound workspace reasons (M12-19 recovery truth; 批 119 起两
// 成员——会话级选择档已随其工具真删除). The smallest truthful set
// distinguishing: (a) an explicit server_config whose proof fails, (b) no
// usable workspace authority. mcp_root failures collapse into (b) via the
// existing fall-through.
// A closed set — the MCP layer derives its zod enums from this SSOT; dynamic
// error text and paths are NEVER returned. Exported so the MCP output schemas
// enforce the SAME set (single SSOT).
export const WORKSPACE_UNBOUND_REASONS = Object.freeze([
  "server_config_git_proof_failed",
  "no_workspace_authority",
]);

// ===== Verification-gate status line (queue visibility) =====
//
// The lease file is machine-global and ANY local process can write it, so the
// holder identity is UNTRUSTED input. owner renders only against a known-label
// closed set — the code-known owner strings (the gate module's SSOT, shared
// with `runs delivery` / `runs wait`) plus the CURRENT registry seat ids
// (passed in); everything else collapses to the opaque label "other" and is
// never echoed verbatim (no paths, no free text). runId must pass a
// conservative shape gate before display; anything else is dropped.
const CODE_KNOWN_GATE_OWNERS = KNOWN_GATE_LEASE_OWNERS;

// Shape gate for a holder runId (same conservative allowlist family as
// delivery.js isValidRunId, plus the run_ prefix and a 64-char display cap).
// Returns the runId when displayable, null when it must be dropped.
function sanitizeGateRunId(v) {
  if (typeof v !== "string") return null;
  if (v.length === 0 || v.length > 64) return null;
  if (!v.startsWith("run_")) return null;
  if (!/^[A-Za-z0-9_-]+$/.test(v)) return null;
  return v;
}

// Render the sanitized holder label: known owner (closed set) + optional
// shape-valid runId. Never renders untrusted free text.
function renderGateHolder(holder, knownAgentIds) {
  const owner = typeof holder.owner === "string" ? holder.owner : "";
  const known = CODE_KNOWN_GATE_OWNERS.includes(owner)
    || (Array.isArray(knownAgentIds) && knownAgentIds.includes(owner));
  const label = known ? owner : "other";
  const runId = sanitizeGateRunId(holder.runId);
  return runId == null ? label : `${label} run=${runId}`;
}

// Default read-only gate status. Constructing the gate is inert; status()
// only READS the lease (no claim, no heartbeat, no writes). Constructed per
// call so machineGatePaths observes env overrides live (nothing cached).
function defaultGateStatus() {
  return createVerificationGate().status();
}

// TD-341（第 89 批 C2）：runner 已被证明不在的运行的 open item 行（固定英文模板
// + runId 清单 + 结算命令形状）。runId 清单超长时截断并标注剩余数（超上限的候选
// 本就不做证明——这里的截断只是字数兜底）；整行超 RUNNER_GONE_OPEN_ITEM_MAX_LEN
// 时逐步收缩清单，仍超则返回 null（构造侧失败不 push，不靠 wire 兜底）。
function buildRunnerGoneOpenItemLine(runIds) {
  const shown = runIds.slice();
  let omitted = 0;
  let line = null;
  for (;;) {
    const list = shown.join(", ");
    line = `open item: ${runIds.length} run(s) proven to have no WAO process that can still drive them `
      + "(owner heartbeat gone, no runner process on this machine): "
      + `${list}${omitted > 0 ? ` (+${omitted} more)` : ""}. `
      + "Settling is the Lead's decision - first dry-run wao runs settle --run-id <id> --reason-file <file>, then add --apply.";
    if (line.length <= RUNNER_GONE_OPEN_ITEM_MAX_LEN || shown.length === 0) break;
    omitted += 1;
    shown.pop();
  }
  return line !== null && line.length <= RUNNER_GONE_OPEN_ITEM_MAX_LEN ? line : null;
}

// 0087: default lane-profiles projection — projects the lane view carried by THIS
// request's lane-facts handle (from the entry's readRegistryAttempt result). A
// direct application-layer call without one synthesizes a lane-facts handle from
// the request's lanes table + registry path (same core synthesizer; the only
// read here is the entry's own lenient personal-settings read inside the handle).
// Read-only; never throws upward (the section catches).
// 本次请求已读到的车道表（lanesMergeDoc）优先——预检的车道画像与名册、认证
// 用同一份表；缺席（对象注入缝）时读本安装车道表。
function laneProfilesFromHandle(laneFactsHandle, lanesMergeDoc, nowMs, registryPath) {
  const handle = laneFactsHandle ?? makeLaneFactsHandle(lanesMergeDoc, { registryPath });
  return projectLaneProfiles({ handle, nowMs });
}

// One observation-time FACT line from a status snapshot. Durations derive
// from the snapshot's own numbers (no second clock read): heldMs =
// ageMs + (heartbeatAt - startedAt). No causal claim anywhere — the line
// says what the lease IS, never that any particular run is queued.
// Unreadable/corrupt shapes are judged BEFORE free (验收会审 astra 反例：
// 矛盾快照 {free:true, corrupt:true} 曾渲染成 free——生产 status() 当前
// 不产此组合，防御性判序仍收紧). Holder is labeled "(lease-declared)" —
// the lease file is machine-global untrusted input; a known-looking label
// is what the lease CLAIMS, not an authenticated identity.
function renderGateStatusLine(lease, knownAgentIds) {
  if (lease == null || typeof lease !== "object") {
    return "verification gate: state unreadable";
  }
  if (lease.corrupt === true || (lease.free !== true && (lease.holder == null || typeof lease.holder !== "object"))) {
    // corrupt OR held-without-parsable-holder: NEVER rendered as free.
    return "verification gate: state unreadable";
  }
  if (lease.free === true) return "verification gate: free";
  const h = lease.holder;
  const label = renderGateHolder(h, knownAgentIds);
  const parts = [];
  if (Number.isFinite(h.ageMs) && Number.isFinite(h.startedAt) && Number.isFinite(h.heartbeatAt)) {
    const heldMs = Math.max(0, h.ageMs + (h.heartbeatAt - h.startedAt));
    parts.push(`held ${Math.floor(heldMs / 1000)}s`);
    parts.push(`heartbeat ${Math.floor(Math.max(0, h.ageMs) / 1000)}s`);
  }
  return `verification gate: held by ${label} (lease-declared)${parts.length > 0 ? `, ${parts.join(", ")}` : ""}`;
}

/**
 * Aggregate the mechanical preflight facts. Each section is settled
 * independently — a throw in one section is captured and reported as a warning,
 * never swallowing the others.
 *
 * Truthfulness contract (M11-8A closeout):
 *   - "unknown" (could not read) is NEVER faked as a known-empty/known-false
 *     value. An unreadable section returns null (or unknown), NOT [] / false.
 *     This keeps "could not confirm" structurally distinct from "confirmed none".
 *   - complete is true ONLY when every requested check was reliably observed.
 *     批 119（A3）：会话选择结果闭集（选择状态机）已随共享
 *     会话选择一起删除——聚合器只接收已解析的绑定（调用目标或缺省绑定）。
 *
 * @param {object} input
 * @param {{bound:boolean, source?:string, root?:string, gitHead?:string, dirty?:boolean}|null} [input.workspaceBinding]
 *   The already-resolved workspace binding (the per-call proved target when the
 *   caller supplied expectedWorkspaceRoot, else the adapter's default binding:
 *   MCP roots → server config). null/undefined when the resolver itself threw
 *   (→ unknown, not faked unbound).
 * @param {string} input.registryPath
 * @param {string} input.runDir
 * @param {{registry:object|null, error:Error|null, laneFacts:object, lanesDoc:object}} [input.registryAttempt]
 *   入口（MCP 适配层）用 readRegistryAttempt 合成一次的**整个读取结果**——
 *   名册取 `registry`、车道画像取 `laneFacts`（读不出时它是带个人设定的降级句柄），
 *   聚合器不再自己补读注册表。缺席（直接应用层调用/测试）时按本次车道表现合成
 *   一份车道事实句柄。
 * @param {Function} [input.userEnvReader] — for credential readiness
 * @param {Function} [input.getRegistryInventoryFn] — injectable registry reader.
 *   The MCP handler MUST pass a function that replays its single snapshot
 *   outcome (success → returns the snapshot; failure → throws), so the
 *   aggregator never falls back to a second default read. If omitted (direct
 *   application-layer use / tests), the real getRegistryInventory is used — but
 *   the MCP path always passes an explicit resolver to guarantee one read.
 * @param {Function} [input.listRunsFn] — injectable; signature matches listRuns
 * @param {{limit?:number, activeOnly?:boolean}} [input.recentRuns] — 决定 0129：
 *   请求 recentRuns 节时传入（limit 1..100，缺省 50；activeOnly 先筛活动再
 *   截断，与原 runs_list 同一 listRuns 语义）。不传 = 不扫描、输出无 recentRuns
 *   键；传了（哪怕 {}）= 请求，读不出/未绑定输出 null。
 * @param {Function} [input.serverBuildFactsFn] — injectable server-build facts
 *   reader (serverBuildFacts.readServerBuildFacts; the MCP handler passes the
 *   real one). When provided, one advisory server-build line is derived from the
 *   structured facts (observation / warning / degraded observation — never a
 *   failure). When omitted (direct application-layer use / tests), NO
 *   server-build line is emitted — this module itself never shells out.
 * @param {Function} [input.gateStatusFn] — injectable read-only verification
 *   gate status (defaults to createVerificationGate().status()). Supplies the
 *   one queue-visibility observation line; any throw degrades to line
 *   omission, never a preflight failure.
 * @param {Function} [input.laneProfilesFn] — 0087: injectable lane-profiles
 *   projection (defaults to projecting the lane view of this request's registry
 *   handle — the lane-facts synthesis entry). Advisory-only section: a throw or
 *   null result settles lanes=null with an observation — never a warning, never
 *   checkStatus/complete.
 * @param {Function} [input.workerContextFn] — 0087: injectable worker-context
 *   detector (defaults to nestedDispatchContext()). A non-null result forces
 *   lanes=null with an observation (profiles are never projected to workers).
 * @param {Function} [input.countProjectBucketsFn] — 0100: injectable bucket
 *   counter (defaults to countProjectBuckets from projectBuckets.js; signature
 *   (runDir) → count). When the count exceeds PROJECT_BUCKET_HINT_THRESHOLD,
 *   ONE advisory observation is added — facts only, never checkStatus/complete.
 *   A throw or non-finite count omits the line entirely.

 *   Lead-only, same discipline as the lanes profiles section).
 * @param {Function} [input.openItemsFn] — 0113: injectable open-items collector
 *   (defaults to collectLeadOpenItems — enumerates the bound repo's wao/run_*
 *   branches, reads transcripts read-only, and counts the same-project feedback
 *   inbox). Called ONLY when the workspace is bound and NOT in a worker context
 *   (same discipline as the lanes profiles section); returned `open item: `
 *   lines are pushed into observations under the 64-line cap. Facts only —
 *   never checkStatus/warnings/complete; a throw omits the whole section.
 *   第 270a 批：另传 `openFailureRunIds`（5b 清单里的 runId 集合；清单读不出为 null）——
 *   分支归类据此只把**已收尾**的失败分支计入留待回收。
 * @param {Function} [input.openFailuresFn] — 第 270 批：injectable unresolved-failure
 *   fetcher (defaults to a per-call createProjectOpenFailures({ runDir }).list). The MCP
 *   server passes the one long-lived instance it holds, so the per-project read model stays
 *   warm; called ONLY when the workspace is bound and NOT in a worker context. Returns
 *   { items, complete } or null (project not resolvable). Facts only — never
 *   checkStatus/warnings/complete; a throw omits the line and says so in one observation.
 * @param {Function} [input.consultFailuresFn] — 第 242a 批：injectable failed-consult
 *   collector (defaults to collectConsultFailureOpenItems — reads the workspace's
 *   .wao/runs/consults records and seat transcripts read-only). Same discipline as
 *   openItemsFn: bound + non-worker context only; which seats count as unresolved comes
 *   from the open-failure list (input.openFailures) and only `next === "handle"` seats get
 *   the close commands; the clock is the same one as the list line (`now`). Facts only
 *   — never checkStatus/warnings/complete; a throw omits the whole section.
 * @param {object} [input.runnerGoneDeps] — TD-341: runner-absence proof deps
 *   (a non-null object opts the section IN — readers default to the settle
 *   implementations; the MCP adapter passes an object, tests inject stub
 *   readers through the same shape).
 *   Absent → the runner-gone open-item section is skipped entirely (advisory).
 * @param {object} [input.runnerGoneCache] — TD-341: optional proof cache
 *   instance shared with run_status (adapter-held; absent → a per-call instance
 *   with no cross-call caching).
 * @param {Function} [input.runnerGoneProbeFn] — TD-341: injectable per-candidate
 *   probe (defaults to read-transcript + prefilter + cached proof). Signature:
 *   ({ runId, runDir, cache, deps }) → Promise<{gone:boolean}>.
 * @param {Function} [input.runnerGoneNowFn] — TD-341（二轮续修 6）: injectable
 *   clock for the Section 3b time budget (defaults to Date.now).
 * @param {string[]} [input.knownAgentIds]
 * @returns {Promise<object>} advisory preflight result (see output shape below)
 */
export async function aggregateLeadPreflight({
  workspaceBinding,
  registryPath,
  runDir,
  userEnvReader,
  getRegistryInventoryFn,
  // 入口一次的注册表读取结果（readRegistryAttempt 的整个返回对象）：名册取
  // registry、车道画像取 laneFacts——聚合器不再自己补读注册表。缺席（直接应用层
  // 调用/测试）时按本次请求的车道表现合成一份车道事实句柄。
  registryAttempt = null,
  // 本次调用的车道表（调用方按请求读一次后传入；任何注册表都与它合成，
  // 一次请求恰一份）。缺席/null 仅对象注入缝——车道画像回退按本安装表合成句柄。
  lanesMergeDoc,
  listRunsFn,
  recentRuns,
  serverBuildFactsFn,
  gateStatusFn,
  laneProfilesFn,
  // "此刻"（车道高峰）的时钟缝：画像投影与 lanes 顶层 now 同一次读数。
  nowMsFn = Date.now,
  workerContextFn,
  // 344 批：lanePlan 段的注入缝。lanePlanFn 整段替换（测试桩）；laneQuotaPeekFn
  // 只换额度借读（peekLaneQuotaFromSnapshot 同形状）；routeStatePath/quotaSnapshotPath
  // 给路线状态文件与快照文件注入临时路径——测试绝不碰真实路径。
  lanePlanFn,
  laneQuotaPeekFn,
  routeStatePath,
  quotaSnapshotPath,
  countProjectBucketsFn,
  openItemsFn,
  // 第 270 批：未收尾失败清单的取数器注入缝（缺省每次调用建一个一次性实例；MCP 服务
  // 传它常驻的那个实例）。
  openFailuresFn,
  // 第 242a 批：会审失败项收集器注入缝（缺省 collectConsultFailureOpenItems）。
  // 与 open items 同一纪律：只在工作区已绑定且不在 worker 上下文时调用；
  // 读不出整段省略，绝不把"读不出"说成"没有失败会审"。
  consultFailuresFn,
  runnerGoneDeps,
  runnerGoneCache,
  runnerGoneProbeFn,
  runnerGoneNowFn,
  knownAgentIds = [],
}) {
  const warnings = [];
  const observations = [];
  const checkStatus = {};
  // worker 上下文判定一次（名单 Section 2 与画像 Section 6 共用）：undefined=判定读不出（画像按"读不出"降级，名单照常但不带车道个人设定）。
  const lanePersonalContext = (() => {
    try { return (typeof workerContextFn === "function" ? workerContextFn : nestedDispatchContext)(); }
    catch { return undefined; } // null=非 worker；非 null=worker
  })();
  // 本次请求的注册表句柄（名册）与车道事实句柄（画像/暂停）：入口的读取结果
  // 一次给出（laneFacts 在读取失败时是带个人设定的降级句柄）；都没有=直接
  // 应用层调用，Section 6 里现合成。
  const requestRegistry = registryAttempt?.registry ?? null;
  const requestLaneFacts = registryAttempt?.laneFacts ?? null;

  // --- Section 0: server-build facts (injected dependency; advisory only) ---
  // The git subprocess lives in serverBuildFacts.js; only the structured
  // facts are consumed here. Truthfulness rules (验收会审 astra/sol 修正：
  // "unchanged" 只在启动与当下两侧都证明干净时才可说；启动时已脏 → 当下
  // 仍脏是内容未证等价、不是匹配也不是漂移；警告永不断言旧代码"正在"运行)。
  // 比较权威 = src/ 树哈希（HEAD:src）+ src/ dirty 状态——只改 src/ 以外的
  // 提交（画像数据、文档、测试）不动树哈希，不构成服务代码漂移；HEAD 事实
  // 保留在观察行里仅作定位（fb_20261030T140948Z_ow2bgf）：
  //   same src tree + both sides provably clean → "src/ unchanged since start"
  //   src tree differs OR dirty flag flipped (clean↔dirty) → drift warning
  //   same src tree + dirty on BOTH sides → factual observation: content equality
  //                                        unverified (NOT a match, NOT drift)
  //   any dirty flag null (and not drift)  → observation: cannot confirm match
  //   not readable (git failed / non-Git)→ degraded observation (start time +
  //                                        package version), no warning
  // Any unexpected throw omits the lines entirely (never fails the preflight,
  // never flips complete — the server-build line is outside the three
  // complete-covered sections).
  if (typeof serverBuildFactsFn === "function") {
    try {
      const f = await serverBuildFactsFn();
      if (f != null && typeof f === "object") {
        const startedAt = typeof f.startedAt === "string" && f.startedAt.length > 0
          ? f.startedAt
          : null;
        const hashShape = (v) => typeof v === "string" && /^[0-9a-f]{40}$|^[0-9a-f]{64}$/.test(v);
        const headAtStart = hashShape(f.headAtStart) ? f.headAtStart : null;
        const headNow = hashShape(f.headNow) ? f.headNow : null;
        const treeAtStart = hashShape(f.srcTreeAtStart) ? f.srcTreeAtStart : null;
        const treeNow = hashShape(f.srcTreeNow) ? f.srcTreeNow : null;
        if (startedAt != null && treeAtStart != null && treeNow != null) {
          const treeSame = treeAtStart === treeNow;
          const dirtyBothKnown = f.srcDirtyAtStart != null && f.srcDirtyNow != null;
          // "at HEAD" 是启动时的提交；HEAD 后来动过（src/ 树没变）就另写现在的
          // 提交——不把当前 HEAD 说成启动 HEAD。
          const headFact = (headAtStart != null ? ` at HEAD ${headAtStart}` : "")
            + (headNow != null && headNow !== headAtStart ? ` (HEAD now ${headNow})` : "");
          if (treeSame && f.srcDirtyAtStart === false && f.srcDirtyNow === false) {
            observations.push(`server build: started ${startedAt}${headFact}, src/ unchanged since start`);
          } else if (!treeSame || (dirtyBothKnown && f.srcDirtyAtStart !== f.srcDirtyNow)) {
            warnings.push(
              "server src/ differs from server start (src tree or uncommitted src changes) — restart host before trusting MCP dogfood results",
            );
          } else if (f.srcDirtyAtStart === true && f.srcDirtyNow === true) {
            observations.push(`server build: started ${startedAt}${headFact}; src/ had uncommitted changes at start and still does (content equality unverified)`);
          } else {
            // 剩余形态：src 树相同但至少一侧 dirty 状态不可读——既不可宣称
            // 匹配，也不可宣称漂移，如实说"无法确认"。
            observations.push(`server build: started ${startedAt}${headFact}; src/ dirty status not fully readable — cannot confirm src/ matches start`);
          }
        } else if (startedAt != null) {
          const v = typeof f.packageVersion === "string" && f.packageVersion.length > 0
            ? f.packageVersion
            : "unknown";
          observations.push(`server build facts degraded: started ${startedAt}, package version ${v}, code checkout src tree hash unreadable`);
        }
      }
    } catch {
      // Facts unavailable → omit the line entirely; preflight never fails on it.
    }
  }

  // --- Section 1: workspace (already resolved by the adapter) ---
  // Distinguish three cases:
  //   (a) resolver threw → workspaceBinding is null → UNKNOWN (not faked unbound)
  //   (b) bound → observed
  //   (c) not bound (resolver returned bound:false) → observed (known unbound)
  let workspace = null;
  if (workspaceBinding == null) {
    // Resolver threw — cannot confirm binding state.
    checkStatus.workspace = "unknown";
    warnings.push("workspace binding could not be resolved — retry with expectedWorkspaceRoot, or check the server's --workspace-root / MCP roots");
  } else if (workspaceBinding.bound) {
    workspace = {
      bound: true,
      source: workspaceBinding.source ?? null,
      // 批 119（A3）：规范化后的绝对根路径随绑定事实投影（不是凭据——
      // 绑定根是 Lead/宿主给出并经证明的 Git 根）。
      workspaceRoot: workspaceBinding.root ?? null,
      gitHead: workspaceBinding.gitHead ?? null,
      dirty: workspaceBinding.dirty ?? null,
      unboundReason: null,
      // 非绝对、确定性的项目标签（与写侧桶 slug 同派生式，来自
      // projectIdentity SSOT）——让 Lead 看出绑定根所属项目的标签；
      // 链接工作树取主工作树的项目（决定 0099 R8）。根不可识别 → null（绝不编造）。
      projectBucket: projectBucketLabel(workspaceBinding.root),
    };
    checkStatus.workspace = "observed";
    if (workspace.dirty) {
      observations.push("workspace has uncommitted changes (reported only; not a dispatch blocker)");
    }
  } else {
    // M12-19: project the resolver's closed-set recovery fact. The application
    // boundary ENFORCES membership: a reason outside WORKSPACE_UNBOUND_REASONS
    // (dependency-injected or malformed) fails closed to null — the same
    // "unknown, never fabricated" semantics as an absent reason — and is never
    // returned verbatim and never rendered as dynamic text. The MCP wire schema
    // mirrors the same closed set as defense in depth.
    const unboundReason = WORKSPACE_UNBOUND_REASONS.includes(workspaceBinding.unboundReason)
      ? workspaceBinding.unboundReason
      : null;
    workspace = {
      bound: false,
      source: null,
      workspaceRoot: null,
      gitHead: null,
      dirty: null,
      unboundReason,
      // 未绑定无可标识项目——null（不编造标签）。
      projectBucket: null,
    };
    checkStatus.workspace = "observed";
    observations.push("workspace not bound — provide expectedWorkspaceRoot on the next call (or configure --workspace-root / exactly one MCP root)");
  }

  // --- Section 2: worker credential availability (independent) ---
  // unknown → null (NOT []), so "could not read" is distinct from "zero workers".
  let workers = null;
  // M12-25: bounded safe per-entry issues from the partial inventory projection.
  // Empty when the inventory was observed-clean (or the resolver returned the
  // legacy bare-array shape). Non-empty → checkStatus.workers="warning" and
  // complete=false, but the VALID workers are still returned (one malformed entry
  // never hides the healthy ones). Stays [] when the section is unknown.
  let registryIssues = [];
  let registryIssuesTruncated = false;
  // 344 批：lanePlan 段与名单共用同一次清单快照（同一 normal 形状；失败=null）——
  // 不再为路线视图补读清单。
  let inventoryNorm = null;
  try {
    const invFn = getRegistryInventoryFn
      ?? ((args) => getRegistryInventory({ ...args, ...(requestRegistry ? { registry: requestRegistry } : {}) }));
    // 清单也读本次请求那份车道表/句柄（缺省=本安装表；不再用 null 停用）。
    const invResult = await invFn({ registryPath, runDir, userEnvReader, lanesMergeDoc });
    // M12-25B: normalize through the SINGLE shared shape. Accepts the legacy
    // bare array AND the partial {agents, issues, issuesTruncated} projection;
    // THROWS on null/malformed → caught below → checkStatus.workers="unknown"
    // (never observed-empty: a read failure must stay distinct from zero agents).
    const norm = normalizeInventoryResult(invResult);
    inventoryNorm = norm;
    const agents = norm.agents;
    // M12-25: the shared SSOT projector bounds + truncates + sanitizes the
    // issues (closed-set code, canonical agentId-or-null, no injected field).
    // An injected resolver cannot smuggle dynamic text, and >cap input with
    // issuesTruncated:false still reports truncation. Same logic as the partial
    // projector and the partial inventory — one projection, not several.
    const projected = projectRegistryIssues(norm.issues, norm.issuesTruncated);
    registryIssues = projected.issues;
    registryIssuesTruncated = projected.issuesTruncated;
    // 决定 0129：workers 条目与原 registry_list 的 AGENT_ENTRY 同形——全量透传
    //（cwd/sessionReuse/missingCredentialEnvNames/dispatchHold 随行），legacy 注入
    // 缺字段时按各自 null/[] 兜底（同 reasoningEffort 惯例），绝不编造。会审修正：
    // **不截断**——原 registry_list 返回全部有效席位，registry 本身无条目数上限。
    // 208 批：预检不做实时探测——providerReadiness 三个状态都是规范值
    //（authenticationStatus/entitlementStatus=unknown、liveCheckStatus=not_checked）
    // 时省略该字段（credentialAvailability 在 worker 顶层已有；预检已有一条
    // observation 说明未做实时检查）。服务给了非常规/残缺形状时照旧原样带。
    const omitsProviderReadiness = (pr) => pr != null
      && pr.authenticationStatus === "unknown"
      && pr.entitlementStatus === "unknown"
      && pr.liveCheckStatus === "not_checked";
    // 瘦身：默认值不写（只在本投影面；CLI JSON 仍带全部字段含成本档/用途）。
    workers = agents.map((a) => {
      const providerReadiness = a.providerReadiness ?? buildProviderReadiness(a.credentialAvailability);
      return {
        id: a.id,
        backend: a.backend,
        model: a.model,
        reasoningEffort: a.reasoningEffort ?? null,
        certification: a.certification,
        // TD-111: certification advisory context（服务侧已闭集校验；常态 null 不带键）。
        ...(a.certificationReasonCode != null ? { certificationReasonCode: a.certificationReasonCode } : {}),
        certificationLastHealthyAt: a.certificationLastHealthyAt ?? null,
        ...(a.cwd !== "." ? { cwd: a.cwd } : {}),
        ...(a.sessionReuse != null ? { sessionReuse: a.sessionReuse } : {}),
        credentialAvailability: a.credentialAvailability,
        ...(Array.isArray(a.missingCredentialEnvNames) && a.missingCredentialEnvNames.length > 0
          ? { missingCredentialEnvNames: a.missingCredentialEnvNames }
          : {}),
        // M12-6 FR-02: strict provider readiness truth. The inventory service
        // provides it; the fallback keeps this aggregator truthful even when a
        // caller supplies a service-shaped inventory without the field (only
        // unknown/not_checked values can be derived here — no probe exists).
        ...(omitsProviderReadiness(providerReadiness) ? {} : { providerReadiness }),
        // TD-283: Owner 暂停说明，advisory only——告知、从不拦截；null 不带。
        ...(a.dispatchHold != null ? { dispatchHold: a.dispatchHold } : {}),
        ...(lanePersonalContext === null ? {
          costTier: a.costTier ?? null,
          ...(typeof a.use === "string" && a.use.length > 0 ? { use: a.use } : {}),
        } : {}),
      };
    });
    checkStatus.workers = "observed";
    // M12-25: partial inventory — valid workers are returned, but the workers
    // section is a WARNING (→ complete=false) when any entry was omitted. This
    // keeps "registry had a bad entry" distinct from an observed-clean list and
    // distinct from an unreadable registry (which is unknown, never faked []).
    if (registryIssues.length > 0) {
      checkStatus.workers = "warning";
      warnings.push(
        `worker inventory has ${registryIssues.length} malformed/unsupported entr${registryIssues.length === 1 ? "y" : "ies"} omitted; ` +
        `${workers.length} valid worker(s) returned — see registryIssues in this result`,
      );
    }
    const conditional = workers.filter((w) => w.certification === "conditional");
    const missing = workers.filter((w) => w.credentialAvailability === "missing");
    if (conditional.length > 0) {
      // Drilldown pointer appended in place — still ONE bounded observation line.
      observations.push(
        `${conditional.length} worker(s) have conditional certification (reported only); drilldown: lead_preflight detail=certificationEvidence`,
      );
    }
    if (missing.length > 0) {
      observations.push(`${missing.length} worker(s) are missing a required credential — see workers[].credentialAvailability in this result (env var names, when listed, in workers[].missingCredentialEnvNames)`);
    }
    observations.push(
      "live provider authentication, entitlement, quota, and rate limits were not checked; " +
      "complete means observation completeness, not provider execution readiness",
    );
  } catch {
    checkStatus.workers = "unknown";
    warnings.push("worker inventory could not be read — retry, or use the CLI (wao registry list)");
  }

  // --- Section 3: active runs (independent; bounded; only when bound & readable) ---
  let activeRuns = null;
  let activeRunCount = null;
  let activeRunsTruncated = false;
  // M12-15: unresolvedRunCount comes from the SAME listRuns scan/snapshot that
  // produced activeRuns — the Lead must NOT rescan. null = unknown (unreadable),
  // NEVER faked as 0, so "could not confirm" stays distinct from "confirmed none".
  let unresolvedRunCount = null;
  // TD-341（第 89 批 C2）：同一次扫描有界保留的 unresolved 候选（listRuns 内部
  // 收集；注入的 listRunsFn 不带该字段时为 null——本节 no-op）。只供下方 3b 的
  // runner 缺席证明用，不进任何输出字段。
  let unresolvedCandidates = null;
  if (workspace && workspace.bound && typeof listRunsFn === "function") {
    try {
      const result = await listRunsFn({
        runDir,
        activeOnly: true,
        latest: ACTIVE_RUNS_CAP,
        authorizedWorkspaceRoot: workspaceBinding.root,
        knownAgentIds,
        // TD-341：候选与 unresolvedCount 同一次扫描收集（上限见常量；调用面
        // 注入的 listRunsFn 不识别该选项时不返回该字段，本节自然 no-op）。
        unresolvedCandidatesCap: UNRESOLVED_RUNNER_GONE_CANDIDATES_CAP,
      });
      // 决定 0129（第 134 批会审修）：工作区权威复证失败 ≠ 零条活动运行。
      // 按"读不出"处理（catch 会把本节记 unknown / null），绝不伪造空清单。
      if (result.workspaceAuthorizationUnavailable === true) {
        throw new Error("workspace authorization could not be proven for the active-run query");
      }
      unresolvedCandidates = Array.isArray(result.unresolvedCandidates)
        ? result.unresolvedCandidates
        : null;
      const all = result.runs ?? [];
      activeRunCount = typeof result.matchedCount === "number" ? result.matchedCount : all.length;
      unresolvedRunCount = typeof result.unresolvedCount === "number" ? result.unresolvedCount : null;
      // Keep activeRuns entries minimal — no per-run activityStatus. The closed-set
      // activity projection lives on listRuns summaries (recentRuns below / CLI
      // runs list); here we only report the proven-active count + the bounded list.
      activeRuns = all.slice(0, ACTIVE_RUNS_CAP).map((r) => ({
        runId: r.runId,
        agentId: r.agentId,
        state: r.state,
        terminal: r.terminal,
        updatedAt: r.updatedAt ?? null,
      }));
      activeRunsTruncated = activeRunCount > activeRuns.length;
      checkStatus.activeRuns = "observed";
      if (activeRunCount > 0) {
        observations.push(`${activeRunCount} active run(s) in this workspace (reported only; not auto-stopped)`);
      }
      // Advisory: a non-terminal run without a fresh owner heartbeat was omitted
      // from activeRuns. It does NOT prove failure or stop — it may still be a
      // legitimately long-running/sleeping run. Surfaced so an empty activeRuns
      // list is never mistaken for a clean workspace.
      if (typeof unresolvedRunCount === "number" && unresolvedRunCount > 0) {
        observations.push(
          `${unresolvedRunCount} unresolved non-terminal run(s) were omitted from activeRuns — ` +
          "they lack a fresh owner heartbeat and do not prove failure or stop; inspect them via lead_preflight recentRuns or the CLI (wao runs list)",
        );
      }
    } catch {
      checkStatus.activeRuns = "unknown";
      warnings.push("active-run query could not be read — retry, or use the CLI (wao runs list)");
      // unresolvedRunCount stays null (unknown, NOT faked 0).
    }
  } else if (workspace && !workspace.bound) {
    checkStatus.activeRuns = "unknown";
    observations.push("active-run recovery check skipped (workspace not bound)");
  } else {
    // workspace unknown (resolver threw) → cannot determine; leave activeRuns null.
    checkStatus.activeRuns = "unknown";
  }

  // --- Section 3c: recent runs on demand (决定 0129；advisory, independent) ---
  // 原 runs_list 工具的承接点：仅在调用方显式传 recentRuns（哪怕 {}）时才扫描
  //（不请求 = 输出无该键、零额外扫描），复用同一个 listRuns 服务（含
  // activityStatus/activityBasis 的诚实语义与 unresolvedCount 的事实）。会审
  // 修正：补齐原工具的两种查询——limit 1..100（缺省 50）、activeOnly 先筛活动
  // 再截断（同一 listRuns 语义）。范围与 activeRuns 同一绑定（调用目标或缺省
  // 绑定）。与 lanes 同判法：不进 checkStatus、不影响 complete；读不出 → null +
  // warning（unknown，绝不伪造空清单）；未绑定时同样 null（无可扫描的范围）。
  const recentRunsRequested = recentRuns !== undefined;
  let recentRunsSection = null;
  if (recentRunsRequested) {
    const limit = Number.isInteger(recentRuns?.limit)
      && recentRuns.limit >= 1
      && recentRuns.limit <= RECENT_RUNS_LIMIT_MAX
      ? recentRuns.limit
      : RECENT_RUNS_LIMIT_DEFAULT;
    const activeOnly = recentRuns?.activeOnly === true;
    if (workspace && workspace.bound && typeof listRunsFn === "function") {
      try {
        const result = await listRunsFn({
          runDir,
          latest: limit,
          activeOnly,
          authorizedWorkspaceRoot: workspaceBinding.root,
          knownAgentIds,
        });
        // 决定 0129（第 134 批会审修）：复证失败 → 下面 catch 投影为
        // recentRuns:null + warning（绝不投影成零条空清单）。
        if (result.workspaceAuthorizationUnavailable === true) {
          throw new Error("workspace authorization could not be proven for the recent-run query");
        }
        const rows = Array.isArray(result.runs) ? result.runs : [];
        recentRunsSection = {
          runs: rows.map((r) => ({
            runId: r.runId,
            agentId: r.agentId,
            state: r.state,
            terminal: r.terminal,
            updatedAt: r.updatedAt ?? null,
            activityStatus: r.activityStatus,
            activityBasis: r.activityBasis,
          })),
          returnedCount: rows.length,
          truncated: (typeof result.matchedCount === "number" ? result.matchedCount : rows.length)
            > rows.length,
          unresolvedCount: typeof result.unresolvedCount === "number" ? result.unresolvedCount : 0,
        };
      } catch {
        recentRunsSection = null;
        warnings.push("recent-run query could not be read — retry, or use the CLI (wao runs list)");
      }
    } else if (workspace && !workspace.bound) {
      recentRunsSection = null;
      observations.push("recent-run listing skipped (workspace not bound)");
    }
    // workspace unknown（resolver 抛错）→ 保持 null（无可扫描范围）。
  }

  // --- Section 3b: proven runner-gone unresolved runs (TD-341; advisory, read-only) ---
  // 疑似死掉的运行不在 activeRuns 里（无新鲜心跳），此前只剩 unresolvedRunCount 一条
  // 计数。这里对 listRuns 同一次扫描保留的有界 unresolved 候选逐个**串行**做前置
  // 筛选 + 只读证明；成立的汇成一条 `open item: ` 观察行（决定 0113 同口径——等
  // Lead 处理的事，只告知事实与去向，不动手）。超出候选上限的照旧只计入
  // unresolvedRunCount。二轮续修 6：串行证明受 RUNNER_GONE_PREFLIGHT_BUDGET_MS
  // 总预算约束（时钟可注入），预算用尽即停——宿主的 MCP 请求超时（约 60s）不被
  // 最坏情形（5 × 30s 扫描 + 身份判定）击穿。facts only：不进 checkStatus、不影
  // 响 complete；读不出/证明失败/缺注入 → 整段静默省略（advisory 纪律）。worker
  // 上下文抑制（WAO 不向 worker 投影 Lead 收口事项，与 0113 open items 同判法）。
  try {
    const runnerGoneContextFn = typeof workerContextFn === "function" ? workerContextFn : nestedDispatchContext;
    if (workspace && workspace.bound && unresolvedCandidates !== null && unresolvedCandidates.length > 0
      && runnerGoneContextFn() == null
      && runnerGoneDeps && typeof runnerGoneDeps === "object") {
      const proofCache = runnerGoneCache ?? createRunnerGoneProofCache();
      // 二轮续修 6：本段的总时间预算——每个候选开始前检查，已用满就不再发起新的
      // 证明（未证明的候选不列入 open item 行，也不另加任何行或字段）。时钟可注入。
      const clockFn = typeof runnerGoneNowFn === "function" ? runnerGoneNowFn : Date.now;
      const sectionStartedAt = clockFn();
      const probe = typeof runnerGoneProbeFn === "function"
        ? runnerGoneProbeFn
        : async ({ runId: candidateRunId }) => {
          // 缺省探针：读该候选的转录快照 → 共享的前置筛选 + 缓存 + 证明。
          const events = await readTranscript(resolveTranscriptPath(runDir, candidateRunId));
          return probeRunnerGoneCached({
            runId: candidateRunId,
            runDir,
            events,
            cache: proofCache,
            deps: { nowFn: clockFn, ...runnerGoneDeps },
          });
        };
      const provenGone = [];
      for (const candidate of unresolvedCandidates) {
        if (typeof candidate?.runId !== "string" || candidate.runId.length === 0) continue;
        if (clockFn() - sectionStartedAt >= RUNNER_GONE_PREFLIGHT_BUDGET_MS) break; // 预算用尽
        try {
          const verdict = await probe({ runId: candidate.runId, runDir, cache: proofCache, deps: runnerGoneDeps });
          if (verdict?.gone === true) provenGone.push(candidate.runId);
        } catch {
          // 单个候选读不出/证明失败：跳过（不构成死亡证明，也不拖垮其余候选）。
        }
      }
      if (provenGone.length > 0 && observations.length < 64) {
        const line = buildRunnerGoneOpenItemLine(provenGone);
        if (line !== null) observations.push(line);
      }
    }
  } catch {
    // 整段意外失败 → 省略（advisory 纪律；绝不影响 preflight 其余部分）。
  }

  // --- Section 4: verification gate status (machine-local, read-only, independent) ---
  // One observation-time fact for queue visibility. The holder identity is
  // untrusted (machine-global file, writable by any local process): owner maps
  // to the known-label closed set (code-known owners + current registry seat
  // ids — workers observed above plus the caller's knownAgentIds), unknowns
  // collapse to "other"; runId displays only past the shape gate. corrupt /
  // read failure render "state unreadable" — NEVER as free. Any throw omits
  // the line; the preflight never fails on it and complete is untouched.
  try {
    const statusFn = typeof gateStatusFn === "function" ? gateStatusFn : defaultGateStatus;
    const lease = await statusFn();
    const gateKnownOwners = Array.from(new Set([
      ...(Array.isArray(knownAgentIds) ? knownAgentIds.filter((id) => typeof id === "string") : []),
      ...(workers ?? []).map((w) => w.id),
    ]));
    const line = renderGateStatusLine(lease, gateKnownOwners);
    if (typeof line === "string" && line.length > 0) {
      observations.push(line);
    }
  } catch {
    // Read threw unexpectedly → omit the line entirely (never fail, never fake free).
  }

  // --- Section 5: run bucket count hint (0100; advisory, read-only, independent) ---
  // Facts only: transcript resolution scans EVERY bucket under runs/projects/
  // (decision 0100 — no scan cap), so past the hint threshold each runId lookup
  // gets linearly more expensive. The line names the count and the threshold;
  // it never touches checkStatus/complete and never renders absolute paths. An
  // unreadable count omits the line — "could not confirm" is not "confirmed
  // few", but this hint is advisory enough that omission (not a warning) is the
  // honest settling. It runs before the lane section, which fills the remaining
  // observation slots up to the 64-line output cap.
  try {
    const countFn = typeof countProjectBucketsFn === "function" ? countProjectBucketsFn : countProjectBuckets;
    const count = await countFn(runDir);
    if (Number.isFinite(count) && count > PROJECT_BUCKET_HINT_THRESHOLD && observations.length < 64) {
      observations.push(
        `run buckets: ${count} under runs/projects/ (hint threshold ${PROJECT_BUCKET_HINT_THRESHOLD}); every runId lookup checks each bucket`,
      );
    }
  } catch {
    // 桶数读不出 → 不加这一条（不抛、不影响其余结果）。
  }

  // --- Section 5b（第 270 批，第 270a 批前移）：未收尾的失败（一份清单，advisory, read-only）---
  // 一条失败只有事实（后续成功、已重发、裁决、被取代、被审交付已了结、谱系关线）或主控
  // 带原因关线才能了结；时间不能。清单由 openFailures.js 的同一份推导给出（服务端持有
  // 按项目取数的实例；这里只落一行：总件数、最老几天、最老一件可处理的 runId 与命令）。
  // 排在最前：后面的分支账（5c）要用它的 runId 判断哪些失败分支仍未收尾。
  // 与 open items 同一纪律——只在工作区已绑定且不在 worker 上下文时调用；facts only：
  // 不进 checkStatus、不影响 complete。
  let openFailures = null;
  // 5c 的 open items 只跳过这一行**真正点名**的提问 id（openFailuresOpenItemLine 只写最老一件的
  // latestRunId）：第二条未答复提问（尤其清单读不全时）仍在自己那一行里点名。
  const listedQuestionRunIds = new Set();
  // 清单的一行与 5d 的会审明细用同一个时钟（同一个"现在"）。
  let failureNow = null;
  try {
    const failuresContextFn = typeof workerContextFn === "function" ? workerContextFn : nestedDispatchContext;
    if (workspace && workspace.bound && failuresContextFn() == null) {
      failureNow = nowMsFn();
      const fetchFailures = typeof openFailuresFn === "function"
        ? openFailuresFn
        : (args) => createProjectOpenFailures({ runDir }).list(args.root);
      openFailures = await fetchFailures({ runDir, root: workspaceBinding.root });
      if (openFailures !== null) {
        const items = Array.isArray(openFailures.items) ? openFailures.items : [];
        // 第 331a 批续修：未答复的 worker 提问单独一行（即使同一棵树还有未裁决交付，
        // 提问也照常显示，不被普通失败/待裁决那一行吞掉）。
        const questionItems = items.filter(isWorkerQuestionOpenItem);
        const otherItems = items.filter((item) => !isWorkerQuestionOpenItem(item));
        const lines = [];
        if (questionItems.length > 0) {
          const questionLine = openFailuresOpenItemLine({
            items: questionItems,
            complete: openFailures.complete,
            now: failureNow,
          });
          if (questionLine !== null) {
            lines.push(questionLine);
            // 这一行按 openFailuresOpenItemLine 的口径只点名 questionItems[0].latestRunId。
            const namedRunId = questionItems[0]?.latestRunId;
            if (typeof namedRunId === "string" && namedRunId.length > 0) listedQuestionRunIds.add(namedRunId);
          }
        }
        if (otherItems.length > 0) {
          const line = openFailuresOpenItemLine({
            items: otherItems,
            complete: openFailures.complete,
            now: failureNow,
          });
          if (line !== null) lines.push(line);
        } else if (items.length === 0) {
          const line = openFailuresOpenItemLine({
            items: [],
            complete: openFailures.complete,
            now: failureNow,
          });
          if (line !== null) lines.push(line);
        }
        for (const line of lines) {
          if (observations.length >= 64) break;
          observations.push(line);
        }
      }
    }
  } catch {
    // 取数失败 → 省略该行；明说清单可能不全（不把"读不出"说成"没有未收尾的失败"）。
    openFailures = null;
    failureNow = null;
    if (observations.length < 64) {
      observations.push("unresolved failures could not be read — the list may be incomplete; retry or open the dashboard's History");
    }
  }

  // --- Section 5c: Lead open items (0113; advisory, read-only, independent) ---
  // 待 Lead 收口事项的事实行（`open item: ` 开头）：等裁定的交付、终态未收口
  // 的运行、留待回收的分支与运行树、同项目时的收件箱未处理条数。facts only
  // ——不进 checkStatus、不影响 complete、不动手；只读收集在 leadOpenItems.js
  // （其内部按来源独立结算），这里的 catch 只兜意外。与车道画像同一判法：
  // 仅在工作区已绑定且不在 worker 上下文时调用（WAO 不向 worker 投影）。
  // 排在车道画像一节之前，让这些行先占 64 行预算的前排。
  // 第 270a 批：5b 的清单 runId 传给分支归类——仍未收尾的失败分支不计入"留待回收"，
  // 已由事实了结的照旧计入；清单读不出（null）时失败分支一律不计入。
  try {
    const openItemsContextFn = typeof workerContextFn === "function" ? workerContextFn : nestedDispatchContext;
    if (workspace && workspace.bound && openItemsContextFn() == null) {
      const fn = typeof openItemsFn === "function" ? openItemsFn : collectLeadOpenItems;
      const openItemLines = await fn({
        authorizedWorkspaceRoot: workspaceBinding.root,
        runDir,
        openFailureRunIds: openFailures === null || openFailures.complete === false
          ? null
          : new Set(openFailures.items.flatMap((item) => (Array.isArray(item.runIds) ? item.runIds : []))),
        // 清单读不全时上面是 null，但已经列出的提问仍不该再报一遍（只跳过上面那一行点名的那个 id）。
        listedQuestionRunIds,
      });
      for (const line of (Array.isArray(openItemLines) ? openItemLines : [])) {
        if (observations.length >= 64) break;
        if (typeof line === "string" && line.length > 0) observations.push(line);
      }
    }
  } catch {
    // 读不出 → 整段省略（advisory 纪律；绝不影响 preflight 其余部分）。
  }

  // --- Section 5d（第 242a 批）：failed-panel consults（advisory, read-only, independent）---
  // 未收尾的失败会审：每场给出失败席位与原因码、只重发失败席位 / 关掉席位谱系两条命令。
  // 哪些席位算未了结取自 5b 的同一份清单（清单读不出就不出明细），且只列 next === "handle"
  // 的席位（wait / decide 的席位不给关闭命令）；时钟与 5b 同一个。与 open items 同一
  // 纪律——只在工作区已绑定且不在 worker 上下文时调用；facts only：不进 checkStatus、
  // 不影响 complete。
  try {
    const consultContextFn = typeof workerContextFn === "function" ? workerContextFn : nestedDispatchContext;
    if (workspace && workspace.bound && consultContextFn() == null && openFailures !== null) {
      const fn = typeof consultFailuresFn === "function" ? consultFailuresFn : collectConsultFailureOpenItems;
      const lines = await fn({
        authorizedWorkspaceRoot: workspaceBinding.root,
        runDir,
        openFailures: openFailures.items,
        ...(failureNow === null ? {} : { now: failureNow }),
      });
      for (const line of (Array.isArray(lines) ? lines : [])) {
        if (observations.length >= 64) break;
        if (typeof line === "string" && line.length > 0) observations.push(line);
      }
    }
  } catch {
    // 读不出 → 整段省略（advisory 纪律；绝不影响 preflight 其余部分）。
  }

  // --- Section 6: lane profiles (0087; advisory, independent, read-only) ---
  // NOT part of checkStatus and NEVER flips complete: this is reference data
  // for the Lead's dispatch judgment, not an observed mechanical check. Settles
  // independently — worker context / unreadable file / malformed lane → lanes=null
  // plus ONE bounded observation each (never a warning, never a failure).
  // Profiles are NEVER projected to workers (0087 §5): a worker-context MCP
  // session gets lanes=null, full stop.
  let lanes = null;
  // 152 批：顶层 now（"此刻"，北京时间标签）与 lanes 同源（投影内同一时钟读数
  // ——行内 peakNow 与它同一次计算）；lanes 不可用（worker 上下文/画像读不出）
  // 时 now 同样 null——不单独再读一次时钟。
  let now = null;
  // 344 批：派工路线（与 wao lanes --json 的 lanePlan 同一个函数、同一份计算）。
  // 与 lanes 同一门：worker 上下文（判定读不出也算）不带；读不出/算不出降级为
  // null + 一条观察，绝不连累预检其余各节。额度只借快照（preflightLanePlan 内部
  // peekLaneQuotaFromSnapshot——快照里没有的新鲜读数按未知、不真读），路线状态
  // 文件只读不写（persist=false，readOnlyHint 的只读面）。
  let lanePlan = null;
  const observeLaneOmission = (line) => {
    if (observations.length < 64) observations.push(line);
  };
  // 与 lanes 行内 peakNow 同一次时钟读数（路线的高峰判定共用）。
  const laneNowMs = nowMsFn();
  try {
    if (lanePersonalContext !== null) {
      observeLaneOmission(lanePersonalContext === undefined ? "lane profiles could not be read — use wao lanes" : "lane profiles are not shown in a worker context");
    } else {
      const fn = laneProfilesFn
        ?? (() => laneProfilesFromHandle(requestLaneFacts, lanesMergeDoc, laneNowMs, registryPath));
      const projection = await fn();
      if (projection != null && typeof projection === "object") {
        // 0097：顶层新增 costTierScale/ownerRules 原样透传（null=缺失或降级），
        // notices（降级观察）各记一条 preflight 观察。152 批：now 提到 preflight
        // 顶层（lanes 子对象不带）。156 批修正一：投影里的 poolPeaks 留在投影内
        // 供 laneRules 用；预检的 rows 已带 quotaPool 与 peakNow，池级重复视图
        // 不在这里透传（工具面与每次输出都省一截）。208 批：rows 经 compactLaneRow
        // 瘦身（caveats/cost 原文与每格 n/note/score 移出预检），顶层 detail
        // 指针指向完整画像出口 wao lanes；ownerRules 全文仍只在这里给全。
        lanes = {
          ownerRules: projection.ownerRules ?? null,
          costTierScale: projection.costTierScale ?? null,
          rows: Array.isArray(projection.rows) ? projection.rows.map(compactLaneRow) : [],
          scale: projection.scale,
          dimensionLabels: projection.dimensionLabels,
          // 222 批：共用额度的固定说明（laneProfile SSOT 同一句，wao lanes 共用
          // 额度块也用它）；lanes 为 null（worker 上下文等）时本键随子对象一起缺席。
          quotaPoolNote: QUOTA_POOL_NOTE,
          detail: LANE_DETAIL_POINTER,
        };
        now = projection.now ?? null;
        for (const id of (projection.omittedLaneIds ?? [])) {
          observeLaneOmission(`lane ${id} profile is invalid — row omitted from lanes; see wao lanes`);
        }
        for (const notice of (projection.notices ?? [])) {
          observeLaneOmission(`lane profiles: ${notice}`);
        }
      } else {
        observeLaneOmission("lane profiles could not be read — use wao lanes");
      }
    }
  } catch {
    lanes = null;
    observeLaneOmission("lane profiles could not be read — use wao lanes");
  }

  // --- Section 6b: dispatch route plan (344 批; advisory, independent, read-only) ---
  // 与 lanes 同一门（worker 上下文不带）、同一次时钟读数；注入缝 lanePlanFn 整段
  // 替换（测试），laneQuotaPeekFn 只换额度借读。路线表没写 → preflightLanePlan 给
  // null → 输出 lanePlan=null（键在场、值 null——与 lanes 同一"unknown/缺席"口径：
  // 这里 null 不是失败，是"注册表没写路线表"）。
  if (lanePersonalContext === null) {
    try {
      lanePlan = typeof lanePlanFn === "function"
        ? await lanePlanFn()
        : await preflightLanePlan({
          laneHandle: requestLaneFacts ?? (lanesMergeDoc != null ? makeLaneFactsHandle(lanesMergeDoc, { registryPath }) : null),
          lanesDoc: lanesMergeDoc,
          inventory: inventoryNorm ?? { agents: [], issues: [], issuesTruncated: false },
          // 名册的生效条目（normalize 后）——注册表失败时 requestRegistry 为 null，
          // 车道全部未接线，与 wao lanes 的降级口径一致。
          registryAgents: (() => {
            if (!requestRegistry) return {};
            const normalized = {};
            for (const [id, raw] of requestRegistry.effectiveEntries()) {
              try { normalized[id] = normalizeAgent(id, raw); } catch { /* invalid —— 不接线 */ }
            }
            return normalized;
          })(),
          nowMs: laneNowMs,
          routeStatePath: typeof routeStatePath === "string" && routeStatePath.length > 0
            ? routeStatePath
            : defaultRouteStatePath(),
          ...(typeof laneQuotaPeekFn === "function" ? { peekFn: laneQuotaPeekFn } : {}),
          ...(quotaSnapshotPath !== undefined ? { snapshotPath: quotaSnapshotPath } : {}),
          ...(userEnvReader !== undefined ? { userEnvReader } : {}),
        });
    } catch {
      lanePlan = null;
      observeLaneOmission("lane plan could not be computed — use wao lanes");
    }
  }

  // complete = every section reliably observed. Any "unknown"/"warning" makes
  // it false.（批 119：选择失败分支已随会话选择删除，只剩分节观察口径。）
  const sections = ["workspace", "workers", "activeRuns"];
  const allObserved = sections.every((s) => checkStatus[s] === "observed");
  const complete = allObserved;

  const manualChecks = [
    "wao registry list — verify configured workers, recorded certification, and credential presence (not live provider quota)",
    "wao runs list — verify the workspace binding and recent runs independently",
  ];

  return {
    lanes,
    // 152 批：北京"此刻"标签（与 lanes 同一次时钟读数；lanes 不可用=null）。
    now,
    // 344 批：派工路线（与 wao lanes --json 的 lanePlan 同源同计算；worker 上下文、
    // 路线表没写或读不出=null——null 是闭集内的"不在场"，不是失败）。
    lanePlan,
    workspace,
    workers,
    // M12-25: bounded safe per-entry issues from the partial inventory (empty when
    // observed-clean or unknown). Non-empty ⇒ checkStatus.workers="warning".
    registryIssues,
    registryIssuesTruncated,
    activeRuns,
    activeRunCount,
    activeRunsTruncated,
    unresolvedRunCount,
    // 决定 0129：按需 recentRuns 节（原 runs_list 的承接点）。仅在调用方请求时
    // 存在；未请求时为 undefined（键缺省），读不出/未绑定为 null（unknown）。
    ...(recentRunsRequested ? { recentRuns: recentRunsSection } : {}),
    observations,
    warnings,
    manualChecks,
    checkStatus,
    complete,
  };
}
