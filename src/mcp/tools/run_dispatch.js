// src/mcp/tools/run_dispatch.js
//
// TD-410（第 229 批）：run_dispatch 的固定拒绝文案、输入派生（strict/taskType）、输出 schema 与受理回执辅助。从 src/mcp/server.js 原样拆出（纯搬迁，
// 行为不变）；server.js 经 import 使用，导出面不变。

import { z } from "zod";
import {
  PROVIDER_SESSION_ROUTING,
  CONTINUABLE_OFF_REASONS,
  ROUTE_FACT_VERDICTS,
  ROUTE_FACT_PURPOSE_MAX,
  ROUTE_FACT_WHY_MAX,
  ROUTE_FACT_EXPECTED_MAX,
  ROUTE_FACT_LANE_MAX,
} from "../../application/runDispatch.js";
import { buildNextStep } from "../../application/runNextStep.js";
import { CONTRACT_CHECK_ADVISORY_CODES } from "../../application/runDispatchContract.js";
import { LEAD_ADVISORY_WIRE_MAX_LEN } from "../../application/runQuietAdvisory.js";
import { DISPATCH_LABEL_MAX_CHARS, appendLabelHint } from "../../application/dispatchLabel.js";
import { ALLOWED_PATHS_RULE_TEXT } from "../../delivery.js";
import {
  RUN_DISPATCH_INPUT,
  REAL_AGENT_ID_SCHEMA,
  appendLeadReminderLine,
  lanesMergeUnavailableTextOf,
  registryMigrationRequiredTextOf,
  proveCallWorkspaceRoot,
  dispatchLabelForReceipt,
} from "./shared.js";
import { randomUUID } from "node:crypto";
import { assertNotNestedDispatchContext } from "../../nestedDispatchGuard.js";
import { resolveDispatchTarget, listRoleLibrary } from "../../dispatchResolution.js";
import { isValidCanonicalAgentId } from "../../canonicalAgentId.js";
import { checkWorkspaceExpectation } from "../../application/workspaceExpectation.js";
import { resolveDeliveryVerification } from "../../application/executionProfiles.js";
import { commitDispatchResourceAdvisory } from "../../dispatchResourceAdvisory.js";
import { GENERATION_TASK_TYPES } from "../../transcript.js";
// 第 346 批：派发时路线核对（唯一门控模块 routeCheck；拒派 typed
// LaneOffRouteError；核对事实随派发进 run.started.route；受理后记轮换——失败吞掉）。
import {
  checkWorkerDispatchRoute,
  resolveDispatchPurpose,
  routeReceiptValue,
  recordRouteRotation,
  WORKER_ROUTE_PURPOSES,
  LANE_OFF_ROUTE_CODE,
  DEFAULTED_PURPOSE_NOTE_MCP,
  ROUTE_PRUNED_LINE,
} from "../../application/routeCheck.js";
// why 的边界脱敏链（与 CLI run / Owner 看板同一条精确脱敏）。
import { createSecretRedactor } from "../../secretRedaction.js";

// Fixed safe text returned when run dispatch fails. Never concatenate dynamic
// content (err.message, path, argv, env) — the model learns only that dispatch
// failed, never operational detail.
export const DISPATCH_ERROR_TEXT = "run_dispatch failed";

// M11-7: fixed, actionable error when a worker lacks a required credential at
// dispatch time. Actionable (names shown) but never echoes credential VALUES.
export const DISPATCH_CREDENTIAL_MISSING_TEXT =
  "run_dispatch refused: the worker is missing a required credential. " +
  "See lead_preflight workers (credentialAvailability / missingCredentialEnvNames) for the env var names, " +
  "then set them in the current process or Windows User environment and retry.";

// M11-11C: fixed, actionable error when a reusable expert already has an
// active run for the current Lead session + workspace (contract 6) AND the
// dispatch did not ask for a fresh provider session. The prior run must reach a
// terminal state before a follow-up can resume the provider conversation;
// 第 253 批: a dispatch that wants an independent conversation says so with
// fresh:true and is served (the busy slot is left untouched) — the text names
// that escape hatch, without narrowing it to read-only work (the code serves any
// non-delivery reusable dispatch). Actionable (tells the Lead how to proceed) but
// never echoes the active runId, the opaque session id, the Lead id, or the
// workspace path.
export const DISPATCH_REUSE_BUSY_TEXT =
  "run_dispatch refused: this expert still has an active run for the current Lead session and workspace. " +
  "A provider session cannot be driven concurrently. Wait for the prior run to reach a terminal state " +
  "(keep waiting with run_await_result; run_status is a point-in-time read), then re-dispatch the follow-up to resume the conversation. " +
  "To dispatch an independent run in parallel instead (its own new provider session), pass fresh: true.";

// 第 253 批续修：执行树还不能确认可复用（上一单停止没核验，或树仍被别的运行占着）——这时不能给上面那句
// 文案：带 fresh 在这一格走的是共享槽换代（把会话重置掉），不是并行开新会话。固定文案只
// 说出路（等它收口），不提 fresh；同样不回显 runId、会话 id、Lead id 或工作区路径。
export const DISPATCH_REUSE_CLONE_BUSY_TEXT =
  "run_dispatch refused: this expert's execution tree cannot be confirmed reusable yet " +
  "(the prior run may not be confirmed stopped, or the tree is still in use). " +
  "Check again in a moment with run_status, then re-dispatch.";

// M12-6 (FR-04 / P1-B): fixed, actionable text for an invalid_verification_path
// DeliveryError. Unlike the generic dispatch failure, this surfaces the closed-
// set code invalid_verification_path so the Lead can act on it (the verification
// command was rejected for portability). It echoes NO offending path, command,
// or internal error detail — only the closed-set label and fixed guidance.
export const DISPATCH_INVALID_VERIFICATION_PATH_TEXT =
  "run_dispatch refused: invalid_verification_path. A verification command contained a statically identifiable " +
  "absolute path literal, which is not workspace-portable. Re-issue the delivery with portable verification commands " +
  "(workspace-relative paths, URLs, or flags — no absolute paths).";

// b108: fixed, actionable text for invalid_allowed_paths (never echoes the entry).
export const DISPATCH_INVALID_ALLOWED_PATHS_TEXT = `run_dispatch refused: invalid_allowed_paths: ${ALLOWED_PATHS_RULE_TEXT}.`;

// Round 4 Bundle B: fixed, actionable error when a dispatch declares BOTH
// readOnly and a delivery block. A read-only run is advisory observation,
// never a delivery — the combination is contradictory. The literal closed-set
// reason code read_only_delivery_conflict lets a Lead (and the tests)
// recognize this category distinctly; the guidance is fixed. Never echoes the
// delivery block, prompt, paths, or any operational detail.
export const DISPATCH_READ_ONLY_DELIVERY_CONFLICT_TEXT =
  "run_dispatch refused: read_only_delivery_conflict. A read-only run is an advisory " +
  "observation declaration, never a delivery — remove the delivery block, or drop " +
  "readOnly to dispatch the delivery.";

// R10-A: fixed, actionable error when a per-dispatch model override is
// combined with a provider-session reuse dispatch (typed
// ModelOverrideConflictError from the shared service — a reusable expert or a
// consult lineage envelope; a delivery lineage root is no longer an opt-in, an
// override simply turns the auto lineage off). Two turns of one provider-native
// conversation must run one model; a turn-scoped override would break the
// provider session contract. Closed-set reason code + fixed guidance; never
// echoes the model id, agent id, or workspace.
export const DISPATCH_MODEL_OVERRIDE_CONFLICT_TEXT =
  "run_dispatch refused: model_override_reuse_conflict. A per-dispatch model override " +
  "cannot be combined with provider-session reuse (a reusable expert or a consult " +
  "lineage) — a conversation resumed across turns must run one model. Drop model, or " +
  "dispatch a non-reusable agent.";

// R11-1: fixed, actionable error when a per-dispatch reasoning effort
// override is combined with a provider-session reuse dispatch (typed
// ReasoningOverrideConflictError from the shared service — same shapes).
// Same closed-set discipline as the model conflict text above: literal
// reason code reasoning_override_reuse_conflict + fixed guidance; never
// echoes the effort value, agent id, or workspace.
export const DISPATCH_REASONING_OVERRIDE_CONFLICT_TEXT =
  "run_dispatch refused: reasoning_override_reuse_conflict. A per-dispatch reasoning " +
  "effort override cannot be combined with provider-session reuse (a reusable expert " +
  "or a consult lineage) — a conversation resumed across turns must run one " +
  "reasoning effort. Drop reasoning, or dispatch a non-reusable agent.";

// R7-C (C-4): fixed, actionable error when the dispatch's predicted working
// directory does not exist (typed DispatchCwdNotFoundError from the R7-AB
// layer-1 assert). This is the configuration mistake the R7-AB commit itself
// targets, so the Lead's primary dispatch surface must not collapse it to the
// opaque generic dispatch text. Same closed-set discipline as the four
// precedents above: the literal reason code dispatch_cwd_not_found lets a
// Lead (and the tests) recognize the category; the guidance is fixed. NEVER
// echoes the offending absolute path — the resolved path reaches CLI/local
// stderr only (the typed error's message carries it there), not the MCP wire.
export const DISPATCH_CWD_NOT_FOUND_TEXT =
  "run_dispatch refused: dispatch_cwd_not_found. The dispatch working directory does not " +
  "exist; pass an existing --cwd or fix the registry entry cwd (dispatch_cwd_not_found).";

// 第 346 批：路线核对的具名拒派文案。与 selector 文案同一先例（注册表派生的
// 事实可回显）：该派谁（expected）与路线理由（reason）都来自 Owner 的路线表，
// 绝不回显 why 入参原文。构造自 typed LaneOffRouteError 的闭集字段。
export function dispatchRouteOffText(error) {
  const expectedText = Array.isArray(error.expected) && error.expected.length > 0
    ? error.expected.join(", ")
    : "the route has no usable pick right now";
  // 与 CLI 同口径：escalate 车道不论 firm 都要理由。
  const escalateNote = error.inEscalate === true ? "（在路线的 escalate 里，同样要理由）" : "";
  const prunedNote = error.pruned === true ? `。${ROUTE_PRUNED_LINE}` : "";
  const defaultedNote = error.purposeDefaulted === true ? DEFAULTED_PURPOSE_NOTE_MCP : "";
  return `run_dispatch refused: ${LANE_OFF_ROUTE_CODE}. The ${error.purpose} route expects `
    + `${expectedText} right now (${error.reason ?? "route reason unavailable"}). `
    + `To insist on ${error.lane}, pass why: "<your reason>".${escalateNote}${prunedNote}${defaultedNote}`;
}

// M12-6 (FR-03): fixed, actionable error when a supplied workspace/head
// expectation mismatches the freshly-proven call target at dispatch time. The ONLY
// dynamic content is a closed-set category label (gitHead | dirty | workspaceRoot)
// — never the expected value, the target's absolute path, the head hash, or any
// arbitrary input. The literal token workspace_expectation_mismatch lets a Lead
// recognize this category distinctly from not-bound / credential / busy /
// generic dispatch failures, and the guidance is fixed.
export function dispatchExpectationMismatchText(field) {
  const label = field === "gitHead" ? "gitHead"
    : field === "dirty" ? "dirty"
    : "workspaceRoot";
  // F3 (2026-10-08): 每类 mismatch 各补一句静态修法提示（运行时文案，零 wire；
  // 闭集分支——只有 label 变化，无动态值）。gitHead 提示短形是弱化断言；dirty
  // 提示未跟踪文件计入 dirty，可复核后再冻结。
  const hint = field === "gitHead"
    ? "A short-form expectedGitHead matches by prefix (weakened assertion) — re-read the full head via lead_preflight (expectedWorkspaceRoot) or git before freezing it."
    : field === "dirty"
      ? "dirty counts untracked files too — re-check with git status --porcelain before freezing expectedDirty."
      : "";
  // expectedWorkspaceRoot is now the dispatch TARGET (required), so the
  // old "or omit the expectation" guidance is gone — omitting the target is a
  // refusal, and only the optional head/dirty assertions may be dropped.
  return "run_dispatch refused: workspace_expectation_mismatch (" + label + "). " +
    "The target's HEAD or dirty state differs from the frozen expectation, or the " +
    "expectation was not canonical. Re-read the target's current head and dirty state " +
    "(lead_preflight with expectedWorkspaceRoot, or git), then retry with current values." + (hint ? " " + hint : "");
}

/**
 * 0045 §1.4：派发选择器错误的固定文案（闭集码 + received 白名单回显 + 完整
 * 合法全集[≤32 项截断指向 lead_preflight workers] + 修正例）。M11-8B 纪律：isError 固定
 * 文本（不 structuredContent——SDK 对 isError 出参的 outputSchema 校验未验证，
 * R3 auditor_claude 裁定保守形态）。
 * TD-319：返回**行数组**（不再 join）——有意分行的错误文本；register 的包装层
 * 逐行转义后用 "\n" 连接，wire 字节与 join 时代对干净文本一致（导出供测试钉
 * 行数组与 join 结果逐字一致）。
 */
export function dispatchSelectorErrorText(resolution) {
  const cap = (list) => (list.length > 32
    ? `${list.slice(0, 32).join(", ")} …（截断，全 wao lanes 详见 lead_preflight workers）`
    : list.join(", "));
  const c = resolution.choices ?? {};
  const parts = [`dispatch refused: ${resolution.code}. ${resolution.message}`];
  if (Array.isArray(c.lanes) && c.lanes.length > 0) parts.push(`known lanes (${c.lanes.length}): ${cap(c.lanes)}`);
  if (Array.isArray(c.roles) && c.roles.length > 0) parts.push(`known roles (${c.roles.length}): ${cap(c.roles)}`);
  if (Array.isArray(c.aliases) && c.aliases.length > 0) parts.push(`known aliases (${c.aliases.length}): ${cap(c.aliases)}`);
  if (Array.isArray(c.forms)) parts.push(`accepted forms: ${c.forms.join(" | ")}`);
  const exLane = (c.lanes ?? [])[0] ?? "<lane>";
  const exRole = (c.roles ?? [])[0] ?? "<role>";
  parts.push(`fix: run_dispatch({ "lane": "${exLane}", "role": "${exRole}", "prompt": "任务文本" }) 或 run_dispatch({ "agentId": "<别名>", "prompt": "任务文本" })`);
  return parts;
}

// 第 135 批（决定 0130）：run_dispatch 的派发目标在 wire 上就是必填——schema
// 标 required（模型看 schema 即知，缺参不再要被拒一次才知道）。不复制整份：
// 从与 run_dispatch_contract_check 共享的 RUN_DISPATCH_INPUT 派生，只把这一个
// 字段改成必填；后者可用缺省绑定，保持 optional 不动。处理器里原有的缺参
// 固定文案拒绝保留（schema 校验在前，处理器兜底不删）。
// 第 141b 批（决定 0131 §5）：taskType 只加在这份派发 schema 上——预检工具的输入
// 面不扩大。闭集取 GENERATION_TASK_TYPES（目前只有 "image"；其余类型由会审与续修
// 路径在服务层固化，不经这个入口）；经 dispatchRun 变成 runner 的 --task-type，
// 由 RunManager.start 固化进 run.started.taskType。
export const RUN_DISPATCH_INPUT_STRICT = RUN_DISPATCH_INPUT.extend({
  expectedWorkspaceRoot: z.string().min(1).max(1024),
  taskType: z.enum([...GENERATION_TASK_TYPES]).optional(),
  // 参考文件：只读运行要带进私有克隆的仓库内文件（任意类型，上限与拒绝码见 src/run/dispatchInputs.js）。
  inputs: z.array(z.string()).max(16).optional(),
  // 第 346 批（派工路线核对）：派发用途——闭集 SSOT 在 routeCheck 的
  // WORKER_ROUTE_PURPOSES（wire enum 由它派生）；缺省按派发种类推导（带交付与
  // 普通派发=worker，readOnly=true 不核对）。偏离 firm 路线且无 why = 拒派
  // lane_off_route。why 是坚持理由（脱敏+限长后进 run.started.route.why）。
  purpose: z.enum([...WORKER_ROUTE_PURPOSES]).optional(),
  why: z.string().min(1).max(ROUTE_FACT_WHY_MAX).optional(),
});

// M12-6 (FR-03): bounded safe workspace proof returned on a successful dispatch.
// Exposes the binding source, canonical head, dirty flag, and nullable booleans
// proving which expectations were supplied and matched. NEVER exposes the
// absolute workspace path, prompt, argv, PID, credentials, or provider payload.
// Always present on the success path (the binding is resolved before the
// dispatcher runs); the match booleans are null for any omitted expectation.
// source gains the closed-set member "call_target" — the dispatch
// target proved from THIS call's expectedWorkspaceRoot argument. It is never
// reported as one of the binding sources (the dispatch path no longer reads
// the binding at all).
const WORKSPACE_PROOF = z.object({
  source: z.enum(["call_target", "server_config", "mcp_root"]),
  gitHead: z.string().regex(/^[0-9a-f]{40}$|^[0-9a-f]{64}$/),
  dirty: z.boolean(),
  expectedGitHeadMatch: z.boolean().nullable(),
  expectedDirtyMatch: z.boolean().nullable(),
  expectedWorkspaceRootMatch: z.boolean().nullable(),
}).strict();

// ===== 决定 0129：run_dispatch 受理回执的 contractAdvisories（预检的规矩
// 下沉；原 run_dispatch_contract_check 工具同时保留，两者并存） =====
//
// run_dispatch 在派发前就地跑同一份预检服务（runDispatchContractCheck，同一
// 函数不复制）。会让派发被拒的合同级问题照旧在任何副作用之前拒绝（权威仍是
// run_dispatch，映射到既有固定文案，语义不变）；只是提醒、不拦截的 advisory
// 码随受理回执给出——闭集码 + 服务侧同一句固定说明，没有问题就不带这个键。
// enum 与上限都从服务的 CONTRACT_CHECK_ADVISORY_CODES SSOT 派生（无第二份清单）。
const CONTRACT_ADVISORY_ENTRY = z.object({
  code: z.enum([...CONTRACT_CHECK_ADVISORY_CODES]),
  note: z.string().max(512),
}).strict();
// 决定 0129 修：提醒数组在派发**之前**用同一 schema 严格预校验（见 handler）。
// 畸形/超限 ⇒ 整组丢弃（不带该键），绝不在 run 已启动后让输出 parse 折成
// isError——那会让宿主以为派发失败而实际已启动。
export const CONTRACT_ADVISORIES_SCHEMA = z.array(CONTRACT_ADVISORY_ENTRY)
  .max(CONTRACT_CHECK_ADVISORY_CODES.length);

// run_dispatch output: runId + agentId + accepted + state + additive workspaceProof
// + additive providerSessionRouting. No paths, PID, prompt, argv, opaque session
// id, Lead id, or provider payload. M11-8B final closeout: strict root; agentId
// is REAL-only (the binding from the control plane — never the sentinel, never
// another worker's id). M12-25: providerSessionRouting is the ROUTING REQUEST
// truth dispatchRun selected (not provider success); closed set derived from the
// runDispatch SSOT so a malicious/injected value can never pass or leak.
export const RUN_DISPATCH_OUTPUT = z.object({
  runId: z.string(),
  agentId: REAL_AGENT_ID_SCHEMA,
  accepted: z.boolean(),
  state: z.string(),
  workspaceProof: WORKSPACE_PROOF,
  providerSessionRouting: z.enum(PROVIDER_SESSION_ROUTING),
  // 决定 0133：这次派发是不是续修谱系根（所有派发都带）；缺省（自动）下带交付的
  // 派发没开成时再带闭集原因（非交付派发、显式关闭不带）。闭集取自派发服务 SSOT。
  continuable: z.boolean(),
  continuableOff: z.enum(CONTINUABLE_OFF_REASONS).optional(),
  // 第 156 批（TD-384）：`[<车道>] <任务名>`——宿主后台任务的结构化名字；任务名
  // 取法与 Owner 看板同源（deriveOwnerTitle）。取不到（连 runId 也没有）缺省。
  // accepted:false 不给。
  label: z.string().min(1).max(DISPATCH_LABEL_MAX_CHARS).optional(),
  // 决定 0095：受理成功的后台运行给一句静态模板（结束回合前挂好等待）；
  // accepted:false 不给。
  nextStep: z.string().max(LEAD_ADVISORY_WIRE_MAX_LEN).optional(),
  // 决定 0129：就地预检（原 run_dispatch_contract_check 的承接）给出的 advisory
  // 码 + 固定说明——只是提醒、从不拦截；零提醒 = 键缺省。accepted:false 不给。
  contractAdvisories: z.array(CONTRACT_ADVISORY_ENTRY)
    .max(CONTRACT_CHECK_ADVISORY_CODES.length).optional(),
  // 第 346 批：路线核对结果——符合路线只给字符串 "ok"；其余给事实对象
  // {verdict, purpose, expected, why?}（形状 SSOT 在 runManager，enum 从转出
  // 的 ROUTE_FACT_VERDICTS 派生）。没写路线表/只读派发 = 键缺省。
  route: z.union([
    z.literal("ok"),
    z.object({
      verdict: z.enum([...ROUTE_FACT_VERDICTS]),
      purpose: z.string().min(1).max(ROUTE_FACT_PURPOSE_MAX),
      expected: z.array(z.string().min(1).max(ROUTE_FACT_LANE_MAX)).max(ROUTE_FACT_EXPECTED_MAX),
      why: z.string().min(1).max(ROUTE_FACT_WHY_MAX).optional(),
    }).strict(),
  ]).optional(),
}).strict();

// 第 147 批：受理回执的 nextStep 末尾承载资源计数提示（contract reminder 与
// 资源提示共用既有 suffix 通道）。修正一（opus 实测 27 字符 runId：整句被压到
// 480 以内时丢掉的是 CLI 等待半句）：**先按原样生成不带资源提示的 nextStep**
// （合同提醒 + CLI 半句该在都在），只有整句追加资源提示后仍 ≤ 480 才追加；否则
// 只丢资源提示。第 260 批：派发面的 requireCommands × backend 提示走同一条 suffix
// 通道（顺序：合同提醒 → 该提示 → 资源提示），放不下同样只丢提示。
// 返回 advisoryIncluded 让调用方只在资源提示真正带出时记账。
// TD-489：路线提示行里的额度提醒段（routeCheck 恰一行 "额度提醒：…"，可能经
// "；" 与路线提示拼成一行）在帽紧张时优先带出——整串路线行放不下时原实现连
// 额度提醒一起丢，Lead 看不见额度状态。帽不动、schema 不动、基础正文不截断。

/** 额度提醒段的闭集提取：恰 "额度提醒：…" 到下一个 "；"（或串尾）；无则两键 null。 */
const QUOTA_REMINDER_PREFIX = "额度提醒：";

function splitQuotaReminderOf(routeAdvisory) {
  if (typeof routeAdvisory !== "string" || routeAdvisory.length === 0) return { reminder: null, rest: null };
  const at = routeAdvisory.indexOf(QUOTA_REMINDER_PREFIX);
  if (at < 0) return { reminder: null, rest: null };
  const end = routeAdvisory.indexOf("；", at);
  const reminder = end < 0 ? routeAdvisory.slice(at) : routeAdvisory.slice(at, end);
  const rest = (routeAdvisory.slice(0, at) + (end < 0 ? "" : routeAdvisory.slice(end + 1)))
    .split("；").filter((seg) => seg.length > 0).join("；");
  return { reminder, rest: rest.length > 0 ? rest : null };
}

export function buildDispatchAcceptedNextStep({
  runId, contractAdvisories, capabilityAdvisory = null, routeAdvisory = null, resourceAdvisory,
}) {
  const contractSuffix = contractAdvisories != null
    ? " Review contractAdvisories in this receipt first; stop and re-dispatch if needed."
    : "";
  let current = buildNextStep({
    surface: "mcp",
    situation: "dispatch_accepted",
    runId,
    suffix: contractSuffix,
  });
  const capability = typeof capabilityAdvisory === "string" && capabilityAdvisory.length > 0
    ? `[wao] advisory: ${capabilityAdvisory}`
    : null;
  // 第 346 批：路线核对的提示行（unsure/unchecked/off_route_why 照派时的那句）
  // 经同一 suffix 通道带回；帽内放不下只丢提示，帽不动、绝不回显 why 原文。
  const routeLine = typeof routeAdvisory === "string" && routeAdvisory.length > 0
    ? `[wao] ${routeAdvisory}`
    : null;
  const { reminder, rest } = splitQuotaReminderOf(routeAdvisory);
  const reminderLine = reminder !== null ? `[wao] ${reminder}` : null;
  const restLine = rest !== null ? `[wao] ${rest}` : null;
  // 修正二（审查发现的真实超帽）：capability 与路线行**各自** ≤ 帽不代表叠加后
  // 仍 ≤ 帽——只查 current+routeLine 就先拼 capability 再无条件拼 routeLine，
  // 两者单独放得下、合起来超帽时回执会超出 output schema 的 .max(480) 直接
  // parse 报错。所以"整串放得下"分支必须按**两者一起**量帽；帽紧张分支每拼
  // 一段都重新量帽，任何组合下 current 恒 ≤ LEAD_ADVISORY_WIRE_MAX_LEN。
  const fitsCombined = routeLine !== null && (capability !== null
    ? `${current} ${capability} ${routeLine}`.length <= LEAD_ADVISORY_WIRE_MAX_LEN
    : `${current} ${routeLine}`.length <= LEAD_ADVISORY_WIRE_MAX_LEN);
  if (fitsCombined) {
    // 整串放得下：既有顺序（capability 在前）与原字符串不变。
    if (capability !== null) {
      current = `${current} ${capability}`;
    }
    current = `${current} ${routeLine}`;
  } else {
    // 帽紧张（TD-489）：额度提醒优先带出，再 capability、再其余路线提示。
    if (reminderLine !== null && `${current} ${reminderLine}`.length <= LEAD_ADVISORY_WIRE_MAX_LEN) {
      current = `${current} ${reminderLine}`;
    }
    if (capability !== null && `${current} ${capability}`.length <= LEAD_ADVISORY_WIRE_MAX_LEN) {
      current = `${current} ${capability}`;
    }
    if (restLine !== null && `${current} ${restLine}`.length <= LEAD_ADVISORY_WIRE_MAX_LEN) {
      current = `${current} ${restLine}`;
    }
    // 没有额度提醒段可提取时，路线行单独放得下就照旧带出（旧实现的形状：
    // capability 太长被丢、路线行单独 ≤ 帽 → 路线行在）。
    if (reminderLine === null && routeLine !== null && `${current} ${routeLine}`.length <= LEAD_ADVISORY_WIRE_MAX_LEN) {
      current = `${current} ${routeLine}`;
    }
  }
  if (resourceAdvisory == null) return { nextStep: current, advisoryIncluded: false };
  const withAdvisory = `${current} ${resourceAdvisory}`;
  return withAdvisory.length <= LEAD_ADVISORY_WIRE_MAX_LEN
    ? { nextStep: withAdvisory, advisoryIncluded: true }
    : { nextStep: current, advisoryIncluded: false };
}

// Dispatch spawns a worker that executes commands, modifies files, and may
// reach external systems — it is destructive (not append-only) per the SDK
// annotation contract. Not read-only, not idempotent, open world.
export const RUN_DISPATCH_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
};

export const RUN_DISPATCH_DESCRIPTION =
  // 必须保留：agentId（M12-10-G 钉）；自动续修/在途纠偏语义与 never-infers
  // 边界。参数表由 strict inputSchema 表达。
  "Dispatch a supervised background run by agentId (or lane + role) + prompt; WAO owns " +
  "runner/transcript and returns a runId. expectedWorkspaceRoot (absolute Git " +
  "worktree top-level) is this call's target — the default binding is " +
  "not consulted; expectedGitHead/expectedDirty are optional assertions. " +
  "Delivery/read-only runs are usually continuable (if backend & env allow; receipt reports " +
  "continuable / continuableOff). Backends with in-flight correction keep one live process " +
  "for run_correct. Generation taskType (now image): outputs via run_collect. inputs: repo files " +
  "(any type) for readOnly. WAO never infers continuation, correction delivery, scope, retry, or acceptance.";

// ===== registerRunDispatch(ctx)：第 230 批（TD-410）自 src/mcp/server.js 原样搬入的
// 注册块（纯搬迁，行为不变）；ctx 携带 createWaoMcpServer 的局部接线，server.js
// 按原注册顺序调用本函数。 =====
export function registerRunDispatch(ctx) {
  const {
    register,
    registryPath,
    runDir,
    globalWaitTimeout,
    resolveUserEnv,
    leadSession,
    dispatchResourceAdvisorySampleFn,
    dispatchResourceAdvisoryCommitFn,
    certGateFailingLanes,
    readRegistryOfRequest,
    dispatcher,
    readLanesDoc,
    contractCheckService,
    resolveBackendFor,
    leadReminder,
    // 第 346 批：路线核对缝（缺省真实核对）与路线状态文件路径（缺省生产路径；
    // 测试一律注入临时路径，绝不碰真实文件）。额度借读缝（缺省真实快照借读）。
    checkDispatchRouteFn,
    routeStatePath,
    laneQuotaPeekFn,
  } = ctx;
  // M11-11C: server-owned Lead session identity — stable for the lifetime of
  // this server (one Lead session), injectable for tests. Host restart yields
  // a new identity, which starts fresh provider conversations for reusable
  // experts (the opaque uuid is derived from this identity).
  const resolveLeadSession = (typeof leadSession === "string" && leadSession.length > 0)
    ? leadSession
    : randomUUID();
  register(
    "run_dispatch",
    {
      description: RUN_DISPATCH_DESCRIPTION,
      inputSchema: RUN_DISPATCH_INPUT_STRICT,
      outputSchema: RUN_DISPATCH_OUTPUT,
      annotations: RUN_DISPATCH_ANNOTATIONS,
    },
    async ({ agentId, prompt, lane, role, delivery, expectedGitHead, expectedDirty, expectedWorkspaceRoot, executionProfileId, readOnly, fresh, model, reasoning, taskType, inputs, purpose, why }) => {
      // 0047 L1：防向下派发门（worker 会话拉起的 MCP 服务实例在 side effect 前被拒；
      // 判定 SSOT=nestedDispatchGuard，与 RunManager.start 同一函数零分叉）。
      try {
        assertNotNestedDispatchContext();
      } catch (e) {
        return { isError: true, content: [{ type: "text", text: String(e.message) }] };
      }
      // 0045 §1.4 第 5 步：派发目标选择器（{agentId} 或 {lane, role} 二选一闭集，
      // dispatchResolution 单一真相）。lane/role 在场或 agentId 缺席→解析；错误=
      // 固定文案带闭集码+完整合法全集（≤32 项截断指向 lead_preflight workers），零派发。
      let effectiveAgentId = agentId;
      let resolvedLane;
      let resolvedRole;
      let resolvedRoleId;
      let resolvedFrom;
      // 路线核对用的目标车道键：explicit/alias 解析出 laneId；agentId 直派时席位键即车道键。
      let routeLaneId = agentId;
      // 一次请求恰读一次车道表——选车道/合同预检/认证门/派发共用同一个
      // 对象（任何路径都合成）。这份表的哈希经 --lanes-merge 交给 detached
      // runner（runDispatch 内部）。
      const requestLanesDoc = readLanesDoc();
      // 本次请求的注册表句柄：入口（本处理器）合成一次——解析、认证门、合同预检
      // 与派发共用同一个对象；那次读取失败也原样带着往下传（同一失败面）。
      const registryAttempt = await readRegistryOfRequest(requestLanesDoc);
      const requestRegistry = registryAttempt.registry;
      {
        // 决定 0114 修订：仅 {agentId} 的旧形态也要过解析器——别名必须解析成
        // 车道+别名角色执行（否则 runner 拿不到 --role，材料两侧不同源）。
        // 解析器不可用/不认的旧 agentId 回落既有 dispatchRun 语义；显式
        // {lane,role} 或解析器错误仍按既有固定选择器文案拒绝。
        let resolution = null;
        try {
          if (registryAttempt.error) throw registryAttempt.error;
          // b158a：解析输入用同一个句柄的生效条目（与随后 dispatchRun/runner 同一份配置）。
          resolution = resolveDispatchTarget({
            handle: requestRegistry,
            agentId, lane, role,
            roleLibrary: listRoleLibrary(),
          });
        } catch (error) {
          // b158a 修复一：车道表不可用是具名拒绝，纯 {agentId} 路径也不折成通用
          // 失败（否则认证门/派发前的同一条错误会被吞掉或改写）。
          const lanesText = lanesMergeUnavailableTextOf(error);
          if (lanesText !== null) {
            return { isError: true, content: [{ type: "text", text: lanesText }] };
          }
          if (lane !== undefined || role !== undefined || agentId === undefined) throw error;
        }
        if (resolution && resolution.kind === "error") {
          // 显式 {lane,role} / 无目标 / 非法字母表：保持既有固定选择器文案。
          if (lane !== undefined || role !== undefined || agentId === undefined) {
            return {
              isError: true,
              content: [{ type: "text", text: dispatchSelectorErrorText(resolution) }],
            };
          }
          // 仅 {agentId} 的旧调用：解析器不认时回到旧语义（registry/形状门裁决），
          // 但合法规范 id 仍保持字节兼容。
          if (!isValidCanonicalAgentId(agentId)) {
            return {
              isError: true,
              content: [{ type: "text", text: DISPATCH_ERROR_TEXT }],
            };
          }
          resolution = null;
        }
        if (resolution) {
          if (resolution.source === "explicit" || resolution.source === "alias") {
            effectiveAgentId = resolution.agentId; // 接线席位（过渡）；runner 侧重解析生效
            // 决定 0114 修订：别名与显式都按“车道 + 角色”执行——同一解析结果
            // 同时进 runner 的 --lane/--role 与冻结材料，别名再保留来源注记。
            resolvedLane = resolution.laneId;
            resolvedRole = resolution.roleId;
            resolvedFrom = resolution.source === "alias" ? "alias" : undefined;
          }
          // 0045 W4b：生效复用策略按执行角色取（别名/显式同一角色值）。
          resolvedRoleId = resolution.roleId ?? undefined;
          if (typeof resolution.laneId === "string") routeLaneId = resolution.laneId;
        }
      }
      const agentIdInput = effectiveAgentId;
      // 0046 §5 步⑨（D10 认证清单门禁——部署级开关，默认关）：
      // WAO_MCP_REQUIRE_CERTIFIED=1 时，MCP 边界的 run_dispatch 只放行认证清单
      // 成员（成员资格=selectCertRecord 双空间命中且 status ∈ {certified,
      // conditional}——例外条款族的 conditional 是常态；新鲜度不进门，保持展示）。
      // 语义边界（会审三席共识）：门禁只驻 MCP 边界（模型可达面）——CLI 保持
      // Owner/Lead 特权通道（认证 drill 本身经 CLI 自举，全局门=自举悖论）；
      // 台账缺失/不可读=门开着时 fail-closed；环境变量在宿主进程 spawn 时定格，
      // 模型不可经 tool args 翻转。翻转/回退：setx WAO_MCP_REQUIRE_CERTIFIED 1
      // （或删除该变量回退）+ 重启宿主。这是 ADR 0018"advisory 非门禁"的 0046 §1.4
      // 部署级修订（Owner 指令：派发只派认证清单中的），非全局翻默认。
      {
        // 0046 收口补丁（三席会审双洞之一，opus 席复现）：门开时拒绝 per-dispatch
        // model 覆盖——否则可借已认证车道跑未认证模型（P1-1 互斥先例的门禁继承）。
        // reasoning 覆盖是否同拒待 Owner 裁定（0046 把 effort 调整定为 delta 重取证，
        // 同族推理适用，但按纪律不擅自扩闭集）。failing !== null 即门开。
        let failing;
        try {
          failing = await certGateFailingLanes([agentIdInput], registryAttempt);
        } catch (error) {
          const migrationText = registryMigrationRequiredTextOf(error);
          if (migrationText !== null) {
            return { isError: true, content: [{ type: "text", text: migrationText }] };
          }
          throw error;
        }
        if (failing !== null && failing.length > 0) {
          return {
            isError: true,
            content: [{
              type: "text",
              text: `run_dispatch refused by the certification-list gate (WAO_MCP_REQUIRE_CERTIFIED=1): `
                + `lane ${failing.join(", ")} has no certified/conditional record in the certification ledger. `
                + "Dispatch only dispatches list members. "
                + "Certify via the CLI privileged channel (npm run reliability -- --agent <lane>), then retry. "
                + "The gate is deployment-level and MCP-boundary only; it cannot be changed from tool arguments.",
            }],
          };
        }
        if (failing !== null && model !== undefined) {
          return {
            isError: true,
            content: [{
              type: "text",
              text: "run_dispatch refused by the certification-list gate (WAO_MCP_REQUIRE_CERTIFIED=1): "
                + "per-dispatch model override is mutually exclusive with the gate (a certified lane id cannot "
                + "vouch for an unlisted model — P1-1 precedent). Remove the model override, or certify a dedicated lane.",
            }],
          };
        }
        // B1（Owner 2026-10-06 批）：reasoning(effort) 覆盖同拒——**政策取向而非指纹
        // 推论**（身份指纹=四元组，effort 有意不进指纹；b158a 起 effort 的配置来源
        // 是车道表，这里只做持久配置漂移的门禁比对）：
        // 已认证记录不能为未取证的执行参数背书（0046 §1.9 effort 调整=delta 重取证）。
        // 持久配置漂移的同族机制约束=门禁侧 effort 比对（见 certGateFailingLanes，
        // opus 补席审计盲区修，Owner B1 批复精神延伸）。
        if (failing !== null && reasoning !== undefined) {
          return {
            isError: true,
            content: [{
              type: "text",
              text: "run_dispatch refused by the certification-list gate (WAO_MCP_REQUIRE_CERTIFIED=1): "
                + "per-dispatch reasoning override is mutually exclusive with the gate — a certified record "
                + "cannot vouch for an uncertified effort (the identity "
                + "fingerprint deliberately excludes effort, and persistent effort drift is covered by the "
                + "gate's executionProfile comparison; effort changes require delta re-evidence). "
                + "Remove the reasoning override, or re-certify the lane at the new effort.",
            }],
          };
        }
      }
      // Round 4 Bundle B: readOnly × delivery is a contradictory declaration.
      // Handler-layer mutual exclusion (M9-2B-01: NOT a top-level schema
      // .refine() — that breaks tools/list JSON-schema serialization). The
      // fixed text carries the closed-set reason code read_only_delivery_conflict;
      // the dispatcher is never called (zero transcript, zero fork), and the
      // shared service re-refuses the same combination defensively
      // (ReadOnlyDeliveryConflictError, folded to this same text below).
      if (readOnly === true && delivery) {
        return {
          isError: true,
          content: [{ type: "text", text: DISPATCH_READ_ONLY_DELIVERY_CONFLICT_TEXT }],
        };
      }
      // the dispatch target comes ONLY from this call's
      // expectedWorkspaceRoot — proved via proveWorkspace (canonical Git
      // top-level). The MCP roots / server config are NOT
      // consulted (a shared server instance can no longer redirect another
      // session's dispatch), and no session state is ever touched. A
      // missing or unprovable target refuses with a fixed text BEFORE any
      // side effect (zero transcript, zero fork, zero worktree).
      let workspaceCwd;
      let workspaceProof = null;
      // M12-6 (P1-A): the server-proven frozen HEAD threaded internally to the
      // dispatcher. This is the call-target proof's gitHead — distinct from the
      // model-owned expectedGitHead (consumed for the expectation check and
      // never forwarded). RunManager.start revalidates/pins it to defeat a
      // frozen-base TOCTOU.
      let workspaceFrozenHead = null;
      // 决定 0129：就地预检消费的已证明绑定（与期望检查同一次证明，不二次解析）。
      let workspaceProofBinding = null;
      {
        const target = proveCallWorkspaceRoot(expectedWorkspaceRoot);
        if (target.error) {
          return {
            isError: true,
            content: [{ type: "text", text: target.error }],
          };
        }
        // M12-6 (FR-03): head/dirty expectation preflight. The target is
        // proven ONCE here at the dispatch boundary; the optional frozen
        // expectations are compared against this fresh proof BEFORE the
        // dispatcher is ever invoked. On mismatch the dispatch is refused
        // (fixed safe text naming only the closed-set mismatch category) —
        // zero provider process, transcript, worktree, or run.
        const binding = { bound: true, source: "call_target", ...target.proof };
        const expectation = checkWorkspaceExpectation({
          binding,
          expectedGitHead,
          expectedDirty,
        });
        if (!expectation.matched) {
          return {
            isError: true,
            content: [{ type: "text", text: dispatchExpectationMismatchText(expectation.mismatch) }],
          };
        }
        // The target IS the requested root, so the root expectation is
        // structurally satisfied — reported as matched (never null).
        workspaceProof = { ...expectation.proof, expectedWorkspaceRootMatch: true };
        workspaceCwd = target.proof.root;
        workspaceFrozenHead = target.proof.gitHead;
        workspaceProofBinding = binding;
      }

      // 决定 0129：派发前就地跑同一份预检服务（runDispatchContractCheck ——
      // 同一函数，不复制），与独立的 run_dispatch_contract_check 工具并存。
      // 合同级问题照旧在任何副作用之前拒绝（dispatcher 调用计数为 0），且映射
      // 到既有固定文案，拒绝语义不变：
      //   - invalid_verification_path      → 既有专属文案（与 dispatcher typed
      //     DeliveryError 同一条）；
      //   - delivery_invalid + typed 码
      //     invalid_allowed_paths          → 既有专属文案；
      //   - 其余合同级码（profile_unknown / profile_requires_delivery /
      //     profile_inline_conflict / delivery_invalid）→ 通用 DISPATCH_ERROR_TEXT
      //     （与下方 resolver !ok 分支同一文案）。
      // 只有**原本就会拒**的合同缺陷才产出合同级码：预检服务内部把
      // prepareDeliveryRequest 的 typed DeliveryError 当合同缺陷，其余意外异常
      // 不产出合同级码（contract 节 unknown；其它 advisory 照旧）——绝不误拦可
      // 派发的调用。
      // 只是提醒、不拦截的 advisory 码（CONTRACT_CHECK_ADVISORY_CODES 闭集，如
      // referenced_path_probe_miss / verification_dir_test_form /
      // verification_bare_node）随受理回执的 contractAdvisories 给出；预检服务
      // 自身意外抛错时同样按 advisory 缺席处理（权威是本 handler 自己的结构校验）。
      // 提醒数组在这里用 CONTRACT_ADVISORIES_SCHEMA 严格预校验：畸形/超限整组
      // 丢弃（回执不带该键），保证 host 绝不会在 run 已启动后才收到 isError。
      let contractAdvisories = null;
      {
        let precheck = null;
        try {
          precheck = await contractCheckService({
            agentId: agentIdInput,
            prompt,
            delivery,
            executionProfileId,
            // 派发上下文里工作区恒为已证明的调用目标（上方 proveCallWorkspaceRoot）。
            workspaceBinding: { bound: true, source: "call_target", ...workspaceProofBinding },
            // b158a：与派发同一个注册表句柄（presence 校验同源；读取失败也原样带上）。
            registry: requestRegistry,
            ...(registryAttempt.error ? { registryError: registryAttempt.error } : {}),
          });
        } catch {
          precheck = null; // advisory 缺席，不拦派发
        }
        if (precheck && Array.isArray(precheck.issueCodes)) {
          const blocking = precheck.issueCodes.filter((c) => !CONTRACT_CHECK_ADVISORY_CODES.includes(c));
          if (blocking.length > 0) {
            if (precheck.issueCodes.includes("invalid_verification_path")) {
              return {
                isError: true,
                content: [{ type: "text", text: DISPATCH_INVALID_VERIFICATION_PATH_TEXT }],
              };
            }
            if (precheck.deliveryErrorCode === "invalid_allowed_paths") {
              return {
                isError: true,
                content: [{ type: "text", text: DISPATCH_INVALID_ALLOWED_PATHS_TEXT }],
              };
            }
            return {
              isError: true,
              content: [{ type: "text", text: DISPATCH_ERROR_TEXT }],
            };
          }
          if (Array.isArray(precheck.advisories) && precheck.advisories.length > 0) {
            const checked = CONTRACT_ADVISORIES_SCHEMA.safeParse(precheck.advisories);
            contractAdvisories = checked.success ? checked.data : null;
          }
        }
      }

      // M12-9 Package B: resolve the delivery verification from the selected
      // profile OR the inline block via the SHARED resolver — the single
      // structural authority for what a valid profile/inline combination is.
      // run_dispatch never depends on the precheck above having succeeded —
      // this IS its own real structural validation. It runs BEFORE the
      // dispatcher is called, so any invalid contract collapses to the fixed
      // dispatch error with the dispatcher call count at 0:
      //   - unknown profile id             → resolver !ok (profile_unknown);
      //   - profile without a delivery     → resolver !ok (profile_requires_delivery);
      //   - profile + inline verification  → resolver !ok (profile_inline_conflict);
      //   - no profile, delivery without verification (no commands AND no
      //     reason) → rejected here (prepareDeliveryRequest would also reject it
      //     downstream, but we refuse at the boundary so nothing reaches the
      //     dispatcher).
      let effectiveDelivery = delivery;
      if (delivery || executionProfileId) {
        const resolved = resolveDeliveryVerification({ delivery, executionProfileId });
        if (!resolved.ok) {
          return {
            isError: true,
            content: [{ type: "text", text: DISPATCH_ERROR_TEXT }],
          };
        }
        if (
          resolved.source === "inline"
          && resolved.verification.commands.length === 0
          && !resolved.verification.unavailableReason
        ) {
          return {
            isError: true,
            content: [{ type: "text", text: DISPATCH_ERROR_TEXT }],
          };
        }
        // A profile supplies ONLY verification commands — mode/allowedPaths are
        // the Lead's inline delivery. Fold the profile's verification into the
        // effective delivery the dispatcher consumes. All OTHER Lead-declared
        // fields (M12-13: the per-command execution timeout) are preserved.
        if (resolved.profileId) {
          effectiveDelivery = {
            mode: delivery.mode,
            allowedPaths: delivery.allowedPaths,
            verificationCommands: resolved.verification.commands,
            ...(resolved.verification.setupCommands.length > 0
              ? { verificationSetupCommands: resolved.verification.setupCommands }
              : {}),
            ...(delivery.verificationTimeoutMs !== undefined
              ? { verificationTimeoutMs: delivery.verificationTimeoutMs }
              : {}),
          };
        }
      }

      // 第 346 批：派发时按路线核对（与 CLI run 同一个核对函数；在任何副作用
      // 之前）。用途缺省推导：带交付与普通派发=worker，readOnly=true 不核对；
      // 显式 purpose 优先。拒派（偏离 firm 路线且无 why）= 具名文案 + 闭集码
      // lane_off_route（该派谁/理由来自 Owner 路线表，可回显；why 入参原文不回显）。
      // 核对失败自降级（unchecked 照派带回执行）；注入缝 checkDispatchRouteFn。
      const routePurposeInfo = resolveDispatchPurpose({ purposeFlag: purpose, readOnly: readOnly === true });
      const routePurpose = routePurposeInfo?.purpose ?? null;
      let routeInfo = null;
      if (routePurpose !== null) {
        try {
          routeInfo = await (checkDispatchRouteFn ?? checkWorkerDispatchRoute)({
            purpose: routePurpose,
            ...(routePurposeInfo.defaulted ? { purposeDefaulted: true } : {}),
            lane: routeLaneId,
            ...(typeof why === "string" && why.trim().length > 0 ? { why: why.trim() } : {}),
            // why 在边界先过脱敏链（与 CLI 同一条 createSecretRedactor），再截断进事实。
            redactString: createSecretRedactor(process.env).redactString,
            laneHandle: requestRegistry,
            ...(requestLanesDoc !== undefined ? { lanesDoc: requestLanesDoc } : {}),
            ...(routeStatePath !== undefined ? { routeStatePath } : {}),
            ...(typeof laneQuotaPeekFn === "function" ? { peekFn: laneQuotaPeekFn } : {}),
          });
        } catch (e) {
          if (e && e.name === "LaneOffRouteError") {
            return {
              isError: true,
              content: [{ type: "text", text: dispatchRouteOffText(e) }],
            };
          }
          throw e;
        }
      }

      // 第 147 批：分支帽/资源计数提示——与 CLI 同一判定与静默规则（帽内且与上次
      // 一致返回 null）。采样放在派发之前（与 CLI 一样在派发启动时刻看资源存量）：
      // 派发后再跑 git 会推迟受理回执，让回执里的 pending 与实际状态脱节。
      // 修正一：采样只读、不写状态；只有受理回执真正带出这行时（下面的
      // advisoryIncluded）才 commit。派发被拒/提示放不下 → 不记账，下一次相同
      // 计数不会被静默吞掉。任何失败都只省略提示（fail-open）。
      let advisorySample = null;
      let resourceAdvisory = null;
      if (typeof dispatchResourceAdvisorySampleFn === "function") {
        try {
          advisorySample = dispatchResourceAdvisorySampleFn(workspaceCwd);
          const line = advisorySample?.line;
          if (typeof line === "string" && line.length > 0) resourceAdvisory = line;
        } catch {
          advisorySample = null;
          resourceAdvisory = null;
        }
      }
      // M11-7 (CTO closeout): the MCP adapter does NOT re-read the registry or
      // re-implement readiness. dispatchRun owns the background-preflight: it
      // reads the registry, assesses credential availability via the shared SSOT
      // (same one lead_preflight workers use), and throws CredentialMissingError before
      // any transcript/fork when a REQUIRED credential is absent. The adapter
      // only passes the userEnvReader and collapses the typed error to fixed
      // actionable text.
      let result;
      try {
        result = await dispatcher({
          agentId: agentIdInput,
          prompt,
          registryPath,
          // b158a：同一个注册表句柄（一次请求一个；车道表的哈希随 --lanes-merge
          // 交给 runner）。入口那次读取失败原样带给服务（同一失败面）。
          registry: requestRegistry,
          ...(registryAttempt.error ? { registryError: registryAttempt.error } : {}),
          runDir,
          ...(resolvedLane !== undefined ? { resolvedLane } : {}),
          ...(resolvedRole !== undefined ? { resolvedRole } : {}),
          ...(resolvedRoleId !== undefined ? { resolvedRoleId } : {}),
          ...(resolvedFrom !== undefined ? { resolvedFrom } : {}),
          // 0052 P0-3：fresh 逃生口透传（lead_workspace 复用会话重置）。
          ...(fresh === true ? { fresh: true } : {}),
          // M10-pre2/server-proven canonical workspace root as cwd.
          // The model supplies the target via expectedWorkspaceRoot, but the
          // cwd itself is the PROVEN canonical root (proveWorkspace) — arbitrary
          // or subdirectory paths never reach the dispatcher.
          cwd: workspaceCwd,
          // Certification advisory closeout: registry certification is recorded
          // reliability evidence, NOT a permission gate — the MCP control plane
          // must never force it, or a Fresh clone with no reliability-summary
          // fails at the gate before the provider even spawns. The Lead may
          // dispatch any configured worker. Explicit --require-certified (CLI)
          // and RunManager's opt-in gate remain fully intact. The field stays
          // server-owned — the model cannot inject or override it (strict input
          // schema rejects it before the service is called).
          requireCertified: false,
          // M10-pre closeout: thread server-owned global config.waitTimeout to the
          // detached runner. This is NOT --wait-timeout (never externally controllable).
          globalWaitTimeout,
          // M9-7A: optional delivery request — service validates via prepareDeliveryRequest.
          // M12-9: pass the profile-resolved EFFECTIVE delivery (inline block, or the
          // frozen profile's verification commands folded into the delivery). The
          // profile supplies ONLY verification commands; mode/allowedPaths are the
          // Lead's inline delivery.
          ...(effectiveDelivery ? { delivery: effectiveDelivery } : {}),
          // 第 165 批（TD-394）：continuable / correctable 不再是派发入参——
          // 在途纠偏能力由服务从已构造后端的能力推导；带交付的后台派发按决定
          // 0133 的自动规则建立谱系根（回执 continuable / continuableOff）。
          // Round 4 Bundle B: Lead read-only declaration, threaded verbatim
          // (default absent/false = ordinary dispatch, byte-compatible). The
          // service pushes --isolate --read-only to the runner so
          // RunManager.start forces isolation + persists the declaration.
          ...(readOnly ? { readOnly: true } : {}),
          // R10-A: per-dispatch model override, threaded verbatim (default
          // absent = ordinary dispatch, byte-compatible). The wire schema
          // already enforced the SSOT shape; the service re-refuses the reuse
          // shapes (typed ModelOverrideConflictError → fixed text below) and
          // pushes --model to the detached runner so RunManager.start
          // synthesizes model.id over the registry policy.
          ...(model !== undefined ? { modelOverride: model } : {}),
          // R11-1: per-dispatch reasoning effort override, threaded verbatim
          // (default absent = ordinary dispatch, byte-compatible). The wire
          // schema already enforced the closed set; the service re-refuses the
          // reuse shapes (typed ReasoningOverrideConflictError → fixed text
          // below) and pushes --reasoning to the detached runner so
          // RunManager.start synthesizes reasoning.effort over the registry
          // policy.
          ...(reasoning !== undefined ? { reasoningOverride: reasoning } : {}),
          // 第 141b 批（决定 0131 §5）：任务类型原样交给 dispatchRun（缺省 = 不放这个
          // 键，入参与 argv 逐字节不变）；wire 已卡死闭集 GENERATION_TASK_TYPES（目前为 "image"），服务层同一闭集再核一次。
          ...(taskType !== undefined ? { taskType } : {}),
          // 参考文件（仅只读运行）：原样交给 dispatchRun，由它在任何副作用之前校验。
          ...(inputs !== undefined ? { inputs } : {}),
          // 第 346 批：路线核对事实（入口构造+脱敏；服务层与 runner 侧还有形状门；
          // null = 没做核对，argv 与事实字节不变）。
          ...(routeInfo?.fact ? { routeFact: routeInfo.fact } : {}),
          // M12-6 (P1-A): server-proven frozen HEAD threaded internally (never
          // model-supplied). RunManager.start revalidates/pins it.
          frozenGitHead: workspaceFrozenHead,
          // M11-7: Windows user-env reader for the credential preflight + bridge.
          userEnvReader: resolveUserEnv,
          // M11-11C: server-owned Lead session identity (never model-supplied).
          // dispatchRun uses it ONLY to resolve reuse routing for agents that
          // declare sessionReuse; it is never echoed in the result.
          leadSession: resolveLeadSession,
          // M12-7: the auto lineage decision needs the selected backend's
          // declared session-reuse capability; M12-16 / 第 165 批: the in-flight
          // correction channel is derived from the same constructed backend.
          // 决定 0133：带交付的后台派发回归自动判定，故恒透传。
          backendFor: resolveBackendFor,
        });
      } catch (e) {
        // Credential-missing: fixed actionable text (names are safe to surface;
        // values are never in the error). All other failures: fixed dispatch text.
        if (e && e.name === "CredentialMissingError") {
          return {
            isError: true,
            content: [{ type: "text", text: DISPATCH_CREDENTIAL_MISSING_TEXT }],
          };
        }
        // b158a 修复一：车道表不可用（纯 {agentId} 路径的解析 catch 不再吞掉它，
        // dispatchRun 的读取也会抛它）——具名文案，不折成通用失败。
        {
          const lanesText = lanesMergeUnavailableTextOf(e);
          if (lanesText !== null) {
            return { isError: true, content: [{ type: "text", text: lanesText }] };
          }
        }
        // Round 4 Bundle B: readOnly × delivery refused by the shared service
        // (defense-in-depth — the handler already refused it up front). Same
        // fixed text + closed-set reason code as the handler-layer rejection.
        if (e && e.name === "ReadOnlyDeliveryConflictError") {
          return {
            isError: true,
            content: [{ type: "text", text: DISPATCH_READ_ONLY_DELIVERY_CONFLICT_TEXT }],
          };
        }
        // R10-A: model override × provider-session reuse refused by the shared
        // service (the registry-side reuse policy is only knowable there). The
        // handler cannot pre-refuse it — the registry is not read at this
        // boundary — so this collapse branch IS the model-facing face.
        if (e && e.name === "ModelOverrideConflictError") {
          return {
            isError: true,
            content: [{ type: "text", text: DISPATCH_MODEL_OVERRIDE_CONFLICT_TEXT }],
          };
        }
        // R11-1: reasoning effort override × provider-session reuse refused by
        // the shared service (same registry-side knowledge boundary as the
        // model conflict above — this collapse branch IS the model-facing face).
        if (e && e.name === "ReasoningOverrideConflictError") {
          return {
            isError: true,
            content: [{ type: "text", text: DISPATCH_REASONING_OVERRIDE_CONFLICT_TEXT }],
          };
        }
        // 2026-10-04: continuable/correctable eligibility — 第 165 批（TD-394）
        // 外部开关删除后这些具名拒绝不再存在（谱系做不到就静默关闭，在途纠偏
        // 按能力推导）；旧类型只可能来自过期的注入调用方，折成通用固定文案。
        // M11-11C: reusable-expert busy — fixed actionable text. The active
        // runId / opaque session id are NEVER surfaced (contract 8).
        // 第 253 批续修：clone 忙（上一单停止未核验）用另一句不含 fresh 提示的文案。
        if (e && e.name === "ReuseBusyError") {
          return {
            isError: true,
            content: [{ type: "text", text: e.hold === "clone" ? DISPATCH_REUSE_CLONE_BUSY_TEXT : DISPATCH_REUSE_BUSY_TEXT }],
          };
        }
        // M12-6 (FR-04 / P1-B): invalid_verification_path — surface the closed-set
        // code (actionable) WITHOUT echoing the offending path/command/error. This
        // is a typed DeliveryError from prepareDeliveryRequest, thrown before any
        // transcript/fork; it must not collapse to the opaque generic dispatch text.
        if (e && e.name === "DeliveryError" && e.deliveryCode === "invalid_verification_path") {
          return {
            isError: true,
            content: [{ type: "text", text: DISPATCH_INVALID_VERIFICATION_PATH_TEXT }],
          };
        }
        if (e && e.name === "DeliveryError" && e.deliveryCode === "invalid_allowed_paths") {
          return {
            isError: true,
            content: [{ type: "text", text: DISPATCH_INVALID_ALLOWED_PATHS_TEXT }],
          };
        }
        // R7-C (C-4): the R7-AB layer-1 cwd existence refusal — the exact
        // configuration mistake this commit targets — gets its own closed-set
        // text instead of the opaque generic dispatch text. The typed error's
        // MESSAGE carries the resolved path for CLI/local stderr; it is
        // deliberately dropped here (fixed text only, no path on the wire).
        if (e && e.name === "DispatchCwdNotFoundError") {
          return {
            isError: true,
            content: [{ type: "text", text: DISPATCH_CWD_NOT_FOUND_TEXT }],
          };
        }
        // 参考文件被拒：消息是固定句（具名拒绝码 + 一句出路），不回显任何路径。
        if (e && e.name === "DispatchInputsError") {
          return { isError: true, content: [{ type: "text", text: e.message }] };
        }
        // 旧格式注册表 → 具名拒绝 + 迁移命令（不折成通用失败）。
        {
          const migrationText = registryMigrationRequiredTextOf(e);
          if (migrationText !== null) {
            return { isError: true, content: [{ type: "text", text: migrationText }] };
          }
        }
        return {
          isError: true,
          content: [{ type: "text", text: DISPATCH_ERROR_TEXT }],
        };
      }
      // 第 346 批：新派受理（真的起了运行）后记一次轮换（quiet——失败吞掉、
      // 不回执、不影响已受理的派发）。
      if (result.accepted === true && routeInfo?.rotationEligible) {
        await recordRouteRotation({
          purpose: routeInfo.purpose,
          lane: routeInfo.lane,
          runId: result.runId,
          at: Date.now(),
          ...(routeStatePath !== undefined ? { routeStatePath } : {}),
        });
      }
      // Only runId/agentId/accepted/state — strip transcriptPath and any internal detail.
      // M11-8B final closeout: the returned agentId MUST be the exact id the
      // Lead requested. This is the dispatch identity binding: a service that
      // returns a different valid id, a missing/unknown/injected value, or any
      // non-canonical value collapses to the fixed dispatch error — it never
      // succeeds, never returns structuredContent, and never leaks the
      // mismatched value. The requested agentId is itself canonical-validated
      // (it came from the strict input schema, but we re-check defensively).
      // safeProjectAgentId is NOT used here: a dispatch may never return the
      // "unknown" sentinel — that would disguise a binding failure as success.
      try {
        // 0045 §1.4：绑定基准=解析后身份（explicit=接线席位——R3 auditor 裁定
        // "成功派发必须返回确定且匹配解析结果的身份"；读取损坏历史才可 unknown）。
        if (!isValidCanonicalAgentId(agentIdInput)) {
          throw new Error("dispatch requested agentId is not canonical");
        }
        // Identity binding: the service MUST return exactly the resolved id.
        if (result.agentId !== agentIdInput) {
          throw new Error("dispatch agentId binding mismatch");
        }
        // M12-6 (FR-03): attach the bounded workspace proof derived from the
        // single proven binding (resolved above). It exposes source, canonical
        // head, dirty flag, and nullable match booleans — never the absolute
        // workspace path, prompt, argv, PID, or credentials.
        // 第 147 批：先按原样生成不带资源提示的受理 nextStep；提示只在整句仍
        // ≤480 时追加（修正一：绝不为了塞提示挤掉 CLI 等待半句）。
        const acceptedNextStep = result.accepted === true
          ? buildDispatchAcceptedNextStep({
              runId: result.runId,
              contractAdvisories,
              // 决定 0072（第 260 批续修 1）：dispatchRun 按与 registry validate 同一判定
              // 算出的 requireCommands × backend 提示。回执用短版（同一事实，措辞更短）：
              // 全文在真实 runId + 合同提醒下放不进 480 的 nextStep。只提示、不新增字段。
              capabilityAdvisory: typeof result.scorecardAdvisoryShort === "string"
                ? result.scorecardAdvisoryShort
                : null,
              // 第 346 批：路线核对提示行（unsure/unchecked 照派的那句）走同一通道。
              routeAdvisory: typeof routeInfo?.line === "string" ? routeInfo.line : null,
              resourceAdvisory,
            })
          : null;
        // 第 156 批（TD-384）：受理回执带 label（车道段=解析后的绑定身份）；无法
        // 构造（连 runId 都没有）→ 键缺省，绝不影响受理。修正一：构造抛错与越界
        // 值同样只让字段缺省，命名提示随之不加。
        const dispatchLabelValue = result.accepted === true
          ? dispatchLabelForReceipt({ lane: result.agentId, prompt, fallbackId: result.runId })
          : null;
        const parsed = RUN_DISPATCH_OUTPUT.parse({
          runId: result.runId,
          agentId: result.agentId,
          accepted: result.accepted,
          state: result.state,
          workspaceProof,
          // M12-25: forward the routing REQUEST truth only (required truth, not a
          // compatibility default). dispatchRun returns an explicit closed-set
          // value on every accepted/rejected path; an injected/malformed
          // dispatcher that omits it makes the enum fail here → the surrounding
          // catch returns the fixed safe run_dispatch error (never fabricates
          // not_used). An out-of-set value fails the same way; the routing mode /
          // opaque uuid / Lead id / workspace the dispatcher might also return are
          // NEVER forwarded (the handler selects exactly these keys).
          providerSessionRouting: result.providerSessionRouting,
          // 决定 0133：续修回显。continuable 严格 === true 才算开（缺失/畸形读成
          // false，不虚报谱系）；continuableOff 只在服务给了闭集原因时带，域外值
          // 让 enum 失败 → 外层 catch 折成固定派发错误（同 providerSessionRouting）。
          continuable: result.continuable === true,
          ...(result.continuableOff !== undefined ? { continuableOff: result.continuableOff } : {}),
          // 决定 0095：受理成功的后台运行附 nextStep（MCP 面模板；第 136 批起
          // 末尾的 CLI 半句带本次受理的 runId）；accepted:false 不给。决定 0129：
          // 有 contractAdvisories 时 nextStep 追加半句（先看提醒，需要就停掉重派）。
          // 第 136 批续修：后缀交给 buildNextStep 与 CLI 半句一起算长度——合法的
          // 长 runId 下整句放不下时只是不加半句，不让已受理的派发变成报错。
          // 第 147 批：分支帽提示也挂在既有 nextStep 末尾（不放新字段/不改 schema）；
          // 放不下时只丢这行提示，合同提醒、CLI 半句与受理结果照旧。
          // 第 156 批：命名短提示（后台任务可命名 <label>）同款纪律挂最末——
          // 放不下只丢提示，label 本身已在回执字段里。
          ...(acceptedNextStep != null
            ? { nextStep: appendLabelHint(acceptedNextStep.nextStep, dispatchLabelValue, LEAD_ADVISORY_WIRE_MAX_LEN) }
            : {}),
          // 决定 0129：受理回执携带就地预检的 advisory 码（零提醒 = 键缺省；
          // accepted:false 不给）。数组已在派发前用同一 schema 严格预校验过：
          // 畸形/超限整组丢弃，绝不出现"run 已启动、宿主却收到 isError"。
          ...(result.accepted === true && contractAdvisories != null
            ? { contractAdvisories }
            : {}),
          // 第 156 批：受理回执带 label（规则摘要/所选车道事实行已退出回执）。
          // accepted:false 不给。
          ...(dispatchLabelValue != null ? { label: dispatchLabelValue } : {}),
          // 第 346 批：受理回执带路线核对结果（"ok" | 事实对象）；没做核对 =
          // 键缺省。fact 已按输出 schema 的形状构造（同源 SSOT），直接带出。
          ...(result.accepted === true && routeInfo?.fact ? { route: routeReceiptValue(routeInfo.fact) } : {}),
        });
        // 第 147 批修正一：只有这行提示真正进了受理回执（advisoryIncluded）才把
        // 采样计数记成"已展示"；派发被拒、提示放不下、输出校验失败都不记账。
        if (acceptedNextStep?.advisoryIncluded === true) {
          try {
            (dispatchResourceAdvisoryCommitFn ?? commitDispatchResourceAdvisory)(advisorySample);
          } catch {
            // 记账失败不影响已构造好的回执（下次按"变化"重弹，保守可见）。
          }
        }
        // 第 310 批：仅受理成功（accepted:true）在成功回执末尾附一次"等 Lead 收口"
        // 提醒；项目根=本条 handler 已证明的调用目标（不在这里再解析一次）。
        const content = [{ type: "text", text: JSON.stringify(parsed) }];
        if (result.accepted === true) appendLeadReminderLine(content, { leadReminder, root: workspaceCwd });
        return {
          content,
          structuredContent: parsed,
        };
      } catch {
        return {
          isError: true,
          content: [{ type: "text", text: DISPATCH_ERROR_TEXT }],
        };
      }
    },
  );
}
