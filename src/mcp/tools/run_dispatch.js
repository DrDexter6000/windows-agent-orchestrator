// src/mcp/tools/run_dispatch.js
//
// TD-410（第 229 批）：run_dispatch 的固定拒绝文案、输入派生（strict/taskType）、输出 schema 与受理回执辅助。从 src/mcp/server.js 原样拆出（纯搬迁，
// 行为不变）；server.js 经 import 使用，导出面不变。

import { z } from "zod";
import {
  PROVIDER_SESSION_ROUTING,
  CONTINUABLE_OFF_REASONS,
} from "../../application/runDispatch.js";
import { buildNextStep } from "../../application/runNextStep.js";
import { CONTRACT_CHECK_ADVISORY_CODES } from "../../application/runDispatchContract.js";
import { join } from "node:path";
import { LEAD_ADVISORY_WIRE_MAX_LEN } from "../../application/runQuietAdvisory.js";
import { LANE_FACTS_LINE_MAX_CHARS } from "../../application/laneFactsLine.js";
import { degradedLaneRules } from "../../application/laneRules.js";
import {
  buildDispatchLabel,
  isUsableLabel,
  DISPATCH_LABEL_MAX_CHARS,
} from "../../application/dispatchLabel.js";
import { ALLOWED_PATHS_RULE_TEXT } from "../../delivery.js";
import { createSecretRedactor } from "../../secretRedaction.js";
import {
  RUN_DISPATCH_INPUT,
  LANE_RULES_OUTPUT,
  REAL_AGENT_ID_SCHEMA,
} from "./shared.js";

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
// active run for the current Lead session + workspace (contract 6). The prior
// run must reach a terminal state before a follow-up can resume the provider
// conversation. Actionable (tells the Lead how to proceed) but never echoes the
// active runId, the opaque session id, the Lead id, or the workspace path.
export const DISPATCH_REUSE_BUSY_TEXT =
  "run_dispatch refused: this expert still has an active run for the current Lead session and workspace. " +
  "A provider session cannot be driven concurrently. Wait for the prior run to reach a terminal state " +
  "(keep waiting with run_await_result; run_status is a point-in-time read), then re-dispatch the follow-up to resume the conversation.";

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
// 面不扩大。闭集只开放 "image"（OWNER_TASK_TYPES 的成员；其余类型由会审与续修
// 路径在服务层固化，不经这个入口）；经 dispatchRun 变成 runner 的 --task-type，
// 由 RunManager.start 固化进 run.started.taskType。
export const RUN_DISPATCH_INPUT_STRICT = RUN_DISPATCH_INPUT.extend({
  expectedWorkspaceRoot: z.string().min(1).max(1024),
  taskType: z.enum(["image"]).optional(),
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

// 第 156 批修正一：laneRules 的出口纪律——先按本 schema 严格预校验。构造函数
// 正常实现产出的值必过；注入缝/未来改动返回越界值（车道 id 超长、规则条数超限、
// peakNow:null 等）时换成共享降级形。绝不出现"run/会审已受理、宿主却收到
// isError、结构化回执里没有 runId/consultId"（contractAdvisories 同一先例）。
export function laneRulesForReceipt(value) {
  const parsed = LANE_RULES_OUTPUT.safeParse(value);
  return parsed.success ? parsed.data : degradedLaneRules();
}

// 第 156 批修正一：label 的出口纪律——构造抛错、越界值一律按缺省（字段省略、
// 命名提示不加）。脱敏链与 Owner 看板同源（createSecretRedactor(process.env)）。
export function dispatchLabelForReceipt(input) {
  try {
    const value = buildDispatchLabel({
      ...input,
      redactString: createSecretRedactor(process.env).redactString,
    });
    return isUsableLabel(value) ? value : null;
  } catch {
    return null;
  }
}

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
  // 决定 0097 §4：受理成功时回显所选车道一行事实（同一行文字，只陈列非推荐；
  // 画像读失败或车道不在画像里时缺省——fail-open，绝不影响派发）。accepted:false
  // 不给；run_continue 不给。
  laneFacts: z.string().min(1).max(LANE_FACTS_LINE_MAX_CHARS).optional(),
  // 第 156 批：受理回执带规则条数 + 指针 + 此刻高峰快照（只陈列非推荐；构造
  // 失败只降级该字段——{ruleCount:null,rulesReason,now:null}，绝不把受理折成
  // 错误）。208 批起不再复制 Owner 规则全文（全文见 lead_preflight 的
  // lanes.ownerRules 或 wao lanes）。accepted:false 不给。
  laneRules: LANE_RULES_OUTPUT.optional(),
  // 决定 0129：就地预检（原 run_dispatch_contract_check 的承接）给出的 advisory
  // 码 + 固定说明——只是提醒、从不拦截；零提醒 = 键缺省。accepted:false 不给。
  contractAdvisories: z.array(CONTRACT_ADVISORY_ENTRY)
    .max(CONTRACT_CHECK_ADVISORY_CODES.length).optional(),
}).strict();

// 第 147 批：受理回执的 nextStep 末尾承载资源计数提示（contract reminder 与
// 资源提示共用既有 suffix 通道）。修正一（opus 实测 27 字符 runId：整句被压到
// 480 以内时丢掉的是 CLI 等待半句）：**先按原样生成不带资源提示的 nextStep**
// （合同提醒 + CLI 半句该在都在），只有整句追加资源提示后仍 ≤ 480 才追加；否则
// 只丢资源提示。返回 advisoryIncluded 让调用方只在提示真正带出时记账。
export function buildDispatchAcceptedNextStep({ runId, contractAdvisories, resourceAdvisory }) {
  const contractSuffix = contractAdvisories != null
    ? " Review contractAdvisories in this receipt first; stop and re-dispatch if needed."
    : "";
  const nextStep = buildNextStep({
    surface: "mcp",
    situation: "dispatch_accepted",
    runId,
    suffix: contractSuffix,
  });
  if (resourceAdvisory == null) return { nextStep, advisoryIncluded: false };
  const withAdvisory = `${nextStep} ${resourceAdvisory}`;
  return withAdvisory.length <= LEAD_ADVISORY_WIRE_MAX_LEN
    ? { nextStep: withAdvisory, advisoryIncluded: true }
    : { nextStep, advisoryIncluded: false };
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
  "A delivery run is continuable by default (backend and environment permitting; the " +
  "receipt reports continuable / continuableOff). Runs whose backend declares in-flight " +
  "correction keep one live process so run_correct can queue an in-flight turn. taskType:\"image\" " +
  "marks an image-generation task for the Owner dashboard's grouping; it does not affect " +
  "dispatch. WAO never infers continuation, correction delivery, scope, retry, or acceptance.";
