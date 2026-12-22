// src/mcp/tools/run_await_result.js
//
// TD-410（第 229 批）：run_await_result（只读 composite 等待）的输入/输出 schema、observation/termination 投影与文案。从 src/mcp/server.js 原样拆出（纯搬迁，
// 行为不变）；server.js 经 import 使用，导出面不变。

import { z } from "zod";
import {
  DELIVERY_READINESS_STATES,
  DELIVERY_VERIFICATION_STATUSES,
  DELIVERY_VERIFICATION_FAILURE_CODES,
  DELIVERY_ACCEPTANCE_STATUSES,
  DELIVERY_DECISION_TYPES,
  SAFE_ISOLATION_VIOLATION_CODES,
} from "../../application/runDelivery.js";
import { NEXT_STEP_MAX_LEN } from "../../application/runNextStep.js";
import {
  RUN_AWAIT_RESULT_MIN_MS,
  RUN_AWAIT_RESULT_DEFAULT_MS,
  RUN_AWAIT_RESULT_MAX_MS,
  READ_FAILURE_REASONS,
  runAwaitResult,
} from "../../application/runAwaitResult.js";
import {
  OBSERVATION_OUTCOMES,
  TERMINATION_SOURCES,
  WAIT_POLICY_SOURCES,
} from "../../application/runObservationProjection.js";
import {
  ATTENTION_ID_PATTERN,
  MAX_ACKNOWLEDGED_ATTENTION_IDS,
} from "../../application/runAttention.js";
import { PACKAGING_FAILURE_CODES } from "../../deliveryFailureCodes.js";
import {
  DIAGNOSIS_CATEGORIES,
  DIAGNOSIS_CODES,
  ISOLATION_VIOLATION_REASONS,
} from "../../diagnosis.js";
import {
  RUN_STATES,
  TERMINAL_STATES,
} from "../../transcript.js";
import {
  boundWorkspaceMismatchText,
  READ_AGENT_ID_SCHEMA,
  ISOLATION_FAILURE_REASON_SCHEMA,
  RUN_ATTENTION_SIGNAL,
  RUN_ATTENTION_SUMMARY,
  AVAILABLE_DRILLDOWNS,
  SEMANTIC_NOTES,
  WORKSPACE_NOT_BOUND_TEXT,
  COLLECT_COMPACT_TOO_LARGE_GUIDANCE,
  appendLeadReminderLine,
} from "./shared.js";
import { isValidRunId } from "../../delivery.js";
import { safeProjectAgentId } from "../../canonicalAgentId.js";
import { selectDrilldowns } from "../../application/runDrilldowns.js";
import { selectSemanticNotes } from "../../application/runSemanticsNotes.js";
import { buildNextStep } from "../../application/runNextStep.js";

// ===== observation/termination facts（等待族共享投影）constants =====
// 批 119（A5）：MCP 长轮询等待工具已真删除——长等待用重复 run_await_result
//（单次 waitMs 用缺省值；在按手册配好请求超时的宿主里缺省值不会超时——zcode
// 未配 timeoutMs 时单次调用只有 30s，见 docs/usage/host.md，TD-364）直到终态，
// 交付运行再用 run_delivery 带 waitMs 收口；
// 更长等待走 CLI `wao runs wait <runId> --until-settled`。共享等待服务
// src/application/runWait.js 保留（CLI 面照用）。

// M12-11: the additive observation + termination facts, shared verbatim by
// run_await_result (the deleted long-poll tool's copy went with it, batch 119).
// Closed-set enums are built from the pure
// application SSOT (runObservationProjection) so the wire schema and the service
// cannot drift. observation is always present; termination is null unless a
// terminal state was cleanly observed (an expired window / transport loss /
// read failure NEVER produces a termination fact — it cannot be collapsed into
// a worker-stop claim).
const OBSERVATION_FACT = z.object({
  outcome: z.enum([...OBSERVATION_OUTCOMES]),
  waitedMs: z.number().int().nonnegative(),
  windowMs: z.number().int().nonnegative(),
}).strict();

const TERMINATION_FACT = z.object({
  state: z.enum([...TERMINAL_STATES]),
  source: z.enum([...TERMINATION_SOURCES]),
  configuredMs: z.number().int().positive().nullable(),
  policySource: z.enum([...WAIT_POLICY_SOURCES]),
}).strict();

// ===== run_await_result (M12-3 read-only composite) constants =====
//
// Advisory convenience that folds ONE bounded wait + a truthful run/liveness
// observation + a safe terminal-then-compact collection into a single call.
// It is strictly read-only and advisory: it never stops/retries/decides/
// accepts/rejects/repackages, never appends transcript events, and performs NO
// serve HTTP fetch (snapshot-only local projection). All atomic tools remain
// available for arbitrary re-polling.

export const RUN_AWAIT_RESULT_ERROR_TEXT = "run_await_result failed";
// 0097 五′：归属拒绝专属固定文案（调用目标或缺省会话绑定语义，见 boundWorkspaceMismatchText）。
export const RUN_AWAIT_RESULT_WORKSPACE_MISMATCH_TEXT = boundWorkspaceMismatchText("run_await_result");

export const RUN_AWAIT_RESULT_INPUT = z.object({
  runId: z.string().min(1),
  afterSeq: z.number().int().nonnegative().optional(),
  // One shared composition budget. 0 = point-in-time (read once, return).
  waitMs: z.number().int().min(RUN_AWAIT_RESULT_MIN_MS).max(RUN_AWAIT_RESULT_MAX_MS)
    .default(RUN_AWAIT_RESULT_DEFAULT_MS),
  expectedWorkspaceRoot: z.string().min(1).max(1024).optional(),
  // 第 164 批（TD-395）：已看过的 attentionId；对应段的后续轮次不再提前返回。
  acknowledgedAttentionIds: z.array(z.string().regex(ATTENTION_ID_PATTERN))
    .max(MAX_ACKNOWLEDGED_ATTENTION_IDS).optional(),
}).strict();

// Numeric fields are int/nonnegative everywhere they are observed; unobserved
// fields (status not_terminal/unavailable) are null, never fabricated zeros.
const RUN_AWAIT_RESULT_EVIDENCE_COUNTS = z.object({
  message: z.number().int().nonnegative(),
  command: z.number().int().nonnegative(),
  toolUse: z.number().int().nonnegative(),
  toolResult: z.number().int().nonnegative(),
  fileWritten: z.number().int().nonnegative(),
  other: z.number().int().nonnegative(),
}).strict();

const RUN_AWAIT_RESULT_MESSAGE = z.object({
  role: z.literal("assistant"),
  text: z.string(),
  truncated: z.boolean(),
}).strict();

const RUN_AWAIT_RESULT_RESULT = z.object({
  status: z.enum(["available", "empty", "not_terminal", "too_large", "unavailable"]),
  messages: z.array(RUN_AWAIT_RESULT_MESSAGE),
  // TD-232（2026-10-08）：compact too_large 的降级指引（与 run_collect 的
  // COLLECT_COMPACT_TOO_LARGE_GUIDANCE 同句静态文本；仅在 result.status ===
  // "too_large" 时由 handler 附加，其余变体缺席）。
  compactFallback: z.string().optional(),
  // Truthful null when nothing was collected (not_terminal / unavailable).
  evidenceCounts: RUN_AWAIT_RESULT_EVIDENCE_COUNTS.nullable(),
  itemCount: z.number().int().nonnegative().nullable(),
  assistantMessageCount: z.number().int().nonnegative().nullable(),
  reconstructed: z.boolean().nullable(),
  backend: z.string().nullable(),
}).strict();

// M12-9 Package C: the bounded terminal OUTCOME, projected ONLY when the run is
// terminal AND the snapshot was cleanly observed (outcome is null otherwise).
// Reuses the diagnosis + delivery SSOTs' closed sets (the SAME enums the
// run_delivery projection uses, so the two cannot drift). Closed-set safe facts
// ONLY — terminalState, diagnosis (category/code/signalCount), and delivery
// (requested/readiness/available/failureCode/verificationStatus/
// verificationFailureCode/acceptanceStatus/decisionType). It NEVER carries a
// commit id, changed paths, candidateInventory, diff, command text, message,
// stderr, absolute path, or recommendation.
const RUN_AWAIT_RESULT_OUTCOME_DIAGNOSIS = z.object({
  category: z.enum([...DIAGNOSIS_CATEGORIES]),
  // M12-21: code enum derives from the single DIAGNOSIS_CODES SSOT (provider
  // codes + completed_empty). A non-null code appears only for a valid pair:
  // provider_auth → a provider code; no_effect → completed_empty.
  code: z.enum([...DIAGNOSIS_CODES]).nullable(),
  signalCount: z.number().int().nonnegative(),
}).strict();

const RUN_AWAIT_RESULT_OUTCOME_DELIVERY = z.object({
  requested: z.boolean(),
  readiness: z.enum([...DELIVERY_READINESS_STATES]),
  available: z.boolean(),
  failureCode: z.enum([...PACKAGING_FAILURE_CODES]).nullable(),
  // M12-13: closed-set isolation-failure code — a SEPARATE settlement from a
  // packaging failure; null for every other delivery state. Built from the
  // shared SAFE_ISOLATION_VIOLATION_CODES closed set.
  isolationFailureCode: z.enum([...SAFE_ISOLATION_VIOLATION_CODES]).nullable(),
  verificationStatus: z.enum([...DELIVERY_VERIFICATION_STATUSES]).nullable(),
  verificationFailureCode: z.enum([...DELIVERY_VERIFICATION_FAILURE_CODES]).nullable(),
  acceptanceStatus: z.enum([...DELIVERY_ACCEPTANCE_STATUSES]).nullable(),
  decisionType: z.enum([...DELIVERY_DECISION_TYPES]).nullable(),
}).strict();

const RUN_AWAIT_RESULT_OUTCOME = z.object({
  terminalState: z.enum([...TERMINAL_STATES]),
  diagnosis: RUN_AWAIT_RESULT_OUTCOME_DIAGNOSIS,
  delivery: RUN_AWAIT_RESULT_OUTCOME_DELIVERY,
}).strict();

export const RUN_AWAIT_RESULT_OUTPUT = z.object({
  runId: z.string(),
  agentId: READ_AGENT_ID_SCHEMA,
  state: z.enum([...RUN_STATES, "unknown"]),
  terminal: z.boolean(),
  cursor: z.number().int().nullable(),
  returnedEarly: z.boolean(),
  waitedMs: z.number().int().nonnegative(),
  // Mandatory closed-set field: clean read vs transcript read failure.
  observationOutcome: z.enum(["observed", "read_failure"]),
  // M12-6 FR-08: mandatory nullable closed-set machine code classifying WHY a
  // read_failure happened — transcript_parse_failed (transcript read/JSON parse
  // exception) / legacy_event_shape (structurally incompatible legacy
  // event/snapshot shape) / snapshot_unavailable (other safe non-parse reason).
  // null on every observed outcome; never an error message/path/command.
  readFailureReason: z.enum([...READ_FAILURE_REASONS]).nullable(),
  // "unknown" only on a read failure (liveness must NOT be derived from stale
  // events combined with a fresh heartbeat).
  liveness: z.enum(["terminal", "progress", "process_only", "silent", "unknown"]),
  activityEventCount: z.number().int().nonnegative().nullable(),
  lastActivityKind: z.string().nullable(),
  ownerHeartbeat: z.enum(["fresh", "stale", "n/a", "unknown"]),
  result: RUN_AWAIT_RESULT_RESULT,
  // M12-9 Package C: bounded terminal outcome — projected ONLY when terminal
  // AND cleanly observed; null on non-terminal or read_failure. Closed-set safe
  // facts only (diagnosis + delivery); the Lead retains all semantic judgment.
  outcome: RUN_AWAIT_RESULT_OUTCOME.nullable(),
  // M12-14: additive nullable closed-set isolation-failure REASON — a top-level
  // sibling of `outcome` because the outcome.delivery key set is a frozen M12-9
  // contract. Non-null ONLY when the outcome carries a workdir_escape isolation
  // settlement AND the persisted reason is an exact SSOT member; a historical
  // reason-absent or malformed reason is null — never upgraded, never echoed.
  // Bounded pattern shape (not a serialized enum): same wire discipline as the
  // M12-12 note-id shape; ISOLATION_VIOLATION_REASONS is the exact authority.
  isolationFailureReason: ISOLATION_FAILURE_REASON_SCHEMA.nullable(),
  // M12-11: additive observation/termination facts (the shared
  // observation/termination schema).
  observation: OBSERVATION_FACT,
  termination: TERMINATION_FACT.nullable(),
  // 第 164 批（TD-395）：observation.outcome=attention 时带第一条未确认信号与
  // 同一份活动摘要；其余返回缺席（不是 null 占位）。
  attention: RUN_ATTENTION_SIGNAL.optional(),
  summary: RUN_ATTENTION_SUMMARY.optional(),
  // 只在 attention 返回时在场：看摘要 / 读 run_activity / 继续等时把 attentionId
  // 加进 acknowledgedAttentionIds（其余情况仍无 nextStep）。
  nextStep: z.string().min(1).max(NEXT_STEP_MAX_LEN).optional(),
  // M12-8B: REQUIRED bounded progressive-disclosure metadata (see
  // AVAILABLE_DRILLDOWNS). Only the standalone observation outputs expose it;
  // the delivery BASE shape deliberately does not carry the field.
  availableDrilldowns: AVAILABLE_DRILLDOWNS,
  // M12-12: REQUIRED self-describing notes (see SEMANTIC_NOTES).
  semanticNotes: SEMANTIC_NOTES,
}).strict();

export const RUN_AWAIT_RESULT_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  // Accurate: snapshot-only, no network I/O.
  openWorldHint: false,
};

export const RUN_AWAIT_RESULT_DESCRIPTION =
  // 必须保留（M7、X-02 钉）：advisory 边界 / 读失败闭集 / 传输不杀 run 的
  // 恢复指引 / semanticNotes + 详情 URI。
  "One read-only call: bounded waitMs wait for terminal (early on terminal), then the safe " +
  "compact final assistant result + truthful liveness observation. Advisory — never " +
  "stop/retry/decide/accept/reject/repackage or append events; read failures yield a " +
  "closed-set readFailureReason. Host transport loss/cancellation does not stop the detached " +
  "run: observation unknown; no control-plane mutation — re-read point-in-time (waitMs:0 / " +
  "run_status); never infer a stop. On a trusted non-terminal snapshot, counted attention " +
  "facts (read-only writes, non-git-ignored outside paths) can return early as " +
  "observation.outcome=attention with summary and an attention-only nextStep. Idempotent, " +
  "snapshot-only. Self-explaining semanticNotes; wao://semantics/{id}.";

// ===== registerRunAwaitResult(ctx)：第 230 批（TD-410）自 src/mcp/server.js 原样搬入的
// 注册块（纯搬迁，行为不变）；ctx 携带 createWaoMcpServer 的局部接线，server.js
// 按原注册顺序调用本函数。 =====
export function registerRunAwaitResult(ctx) {
  const { register, runDir, resolveReadWorkspaceBinding, runAwaitResultFn, leadReminder } = ctx;
  const runAwaitResultService = runAwaitResultFn ?? runAwaitResult;
  // ===== run_await_result (M12-3 read-only composite; 批 119 起是 MCP 面唯一的
  // 等待工具——重复调用（单次 waitMs 用缺省值，TD-364）直到终态；长等待走 CLI
  // `wao runs wait <runId> --until-settled`） =====

  register(
    "run_await_result",
    {
      description: RUN_AWAIT_RESULT_DESCRIPTION,
      inputSchema: RUN_AWAIT_RESULT_INPUT,
      outputSchema: RUN_AWAIT_RESULT_OUTPUT,
      annotations: RUN_AWAIT_RESULT_ANNOTATIONS,
    },
    async (input, extra) => {
      try {
        const runId = input?.runId;
        if (!isValidRunId(runId)) {
          return { isError: true, content: [{ type: "text", text: RUN_AWAIT_RESULT_ERROR_TEXT }] };
        }
        const resolvedBinding = await resolveReadWorkspaceBinding(input?.expectedWorkspaceRoot);
        if (resolvedBinding.error) {
          return { isError: true, content: [{ type: "text", text: resolvedBinding.error }] };
        }
        const binding = resolvedBinding.binding;
        if (!binding.bound) {
          return { isError: true, content: [{ type: "text", text: WORKSPACE_NOT_BOUND_TEXT }] };
        }

        // Standard notifications/progress keepalive (opt-in via onprogress),
        // same mechanism as run_delivery's wait. The service throttles to a
        // 30000 ms default INDEPENDENT of its internal poll interval, so
        // notifications stay bounded even with a tiny poll interval.
        const progressToken = extra?._meta?.progressToken;
        const hasKeepalive = progressToken !== undefined && progressToken !== null
          && typeof extra?.sendNotification === "function";
        const onProgress = hasKeepalive
          ? async ({ fraction }) => {
              const progress = Math.max(1, Math.floor(fraction * 100));
              await extra.sendNotification({
                method: "notifications/progress",
                params: {
                  progressToken,
                  progress,
                  total: 100,
                },
              });
            }
          : undefined;

        const result = await runAwaitResultService({
          runId,
          runDir,
          ...(input?.afterSeq !== undefined ? { afterSeq: input.afterSeq } : {}),
          waitMs: input?.waitMs ?? RUN_AWAIT_RESULT_DEFAULT_MS,
          authorizedWorkspaceRoot: binding.root,
          ...(input?.acknowledgedAttentionIds !== undefined
            ? { acknowledgedAttentionIds: input.acknowledgedAttentionIds }
            : {}),
          ...(onProgress ? { onProgress } : {}),
        });

        // M12-6 FR-08: cross-field truth boundary BEFORE any structured content
        // is published. The service contract is
        //   observationOutcome==="observed"    ⇔ readFailureReason===null
        //   observationOutcome==="read_failure" ⇔ readFailureReason∈READ_FAILURE_REASONS
        // A malformed/injected service result violating either direction must
        // NEVER be silently coerced into a valid-looking outcome (e.g. a
        // read_failure with a null reason, or an observed outcome carrying a
        // reason) — it collapses to the fixed opaque error below with no
        // structuredContent and no dynamic detail. This is an explicit adapter
        // check, NOT a zod superRefine: the SDK's serialization of custom
        // refinements into the JSON output schema is not reliable, and the
        // check must run before the schema parse regardless.
        const outcome = result?.observationOutcome;
        const reason = result?.readFailureReason;
        const invariantHolds = (outcome === "observed" && reason === null)
          || (outcome === "read_failure" && READ_FAILURE_REASONS.includes(reason));
        if (!invariantHolds) {
          // Fixed opaque error — the catch below must not see any dynamic text.
          throw new Error("run_await_result service contract violation");
        }

        const payload = {
          runId,
          agentId: safeProjectAgentId(result.agentId),
          state: result.state,
          terminal: result.terminal,
          cursor: result.cursor,
          returnedEarly: result.returnedEarly,
          waitedMs: result.waitedMs,
          observationOutcome: outcome,
          readFailureReason: reason,
          liveness: result.liveness,
          activityEventCount: result.activityEventCount,
          lastActivityKind: result.lastActivityKind,
          ownerHeartbeat: result.ownerHeartbeat,
          result: result.result,
          outcome: result.outcome ?? null,
          // M12-14: additive closed-set isolation reason. Gated on the ALREADY
          // safe-projected outcome code so the reason can never appear without
          // a workdir_escape settlement, and admitted only as an exact SSOT
          // member — an absent/malformed/unknown value collapses to null.
          isolationFailureReason: result.outcome?.delivery?.isolationFailureCode === "workdir_escape"
            && ISOLATION_VIOLATION_REASONS.includes(result.isolationFailureReason)
            ? result.isolationFailureReason
            : null,
          // M12-11: additive observation/termination facts (the shared
          // observation/termination schema). No fabricated fields — termination
          // is null unless a terminal state was cleanly observed.
          observation: result.observation,
          termination: result.termination ?? null,
          ...(result.attention && result.summary
            ? { attention: result.attention, summary: result.summary }
            : {}),
        };

        // M12-8B: bounded progressive-disclosure metadata — a pure function of
        // the already-projected machine facts (state/outcome/result status).
        payload.availableDrilldowns = selectDrilldowns("run_await_result", {
          state: payload.state,
          terminal: payload.terminal,
          observationOutcome: payload.observationOutcome,
          readFailureReason: payload.readFailureReason ?? null,
          liveness: payload.liveness,
          resultStatus: payload.result?.status ?? "unavailable",
          // M12-9 Package C: outcome-derived read facts pick the most relevant
          // read-only drilldown (delivery review / diagnose) on a terminal run.
          outcomeReadiness: payload.outcome?.delivery?.readiness ?? null,
          outcomeVerificationStatus: payload.outcome?.delivery?.verificationStatus ?? null,
          outcomeDeliveryFailureCode: payload.outcome?.delivery?.failureCode ?? null,
          // 批 119：终态而交付仍未收口（收口判定 SSOT）——下钻指向 run_delivery 等收口。
          deliverySettlementPending: payload.terminal === true && result.deliverySettlementPending === true,
          // 第 331a 批续修：worker 提问的类别——下钻要先指向 run_collect。
          outcomeDiagnosisCategory: payload.outcome?.diagnosis?.category ?? null,
        });
        // M12-12: self-describing notes — a pure function of the M12-11
        // observation outcome + termination source, plus (on a terminal run) the
        // M12-9 outcome diagnosis category + delivery facts. Attached immediately
        // before the strict parse (same trust boundary as availableDrilldowns).
        // TD-232：compact too_large 带内降级指引（run_collect 同款静态文本，
        // 由 server.js 单一常量承载——两工具零漂移）。
        if (payload.result && payload.result.status === "too_large") {
          payload.result.compactFallback = COLLECT_COMPACT_TOO_LARGE_GUIDANCE;
        }
        // 第 164 批：只有 attention 返回带 nextStep（看摘要 / 读 run_activity /
        // 继续等时把 attentionId 加进下一轮的 acknowledgedAttentionIds）。
        if (payload.attention) {
          payload.nextStep = buildNextStep({ surface: "mcp", situation: "attention" });
        } else if (payload.terminal === true && payload.outcome?.diagnosis?.category === "worker_question") {
          // 第 331a 批：worker 停手提问的终态——给一句读问题并续接答复的下一步。
          payload.nextStep = buildNextStep({ surface: "mcp", situation: "worker_question" });
        }
        payload.semanticNotes = selectSemanticNotes("run_await_result", {
          observationOutcome: payload.observationOutcome,
          outcome: payload.observation?.outcome,
          terminal: payload.terminal,
          terminationSource: payload.termination?.source ?? null,
          diagnosisCategory: payload.outcome?.diagnosis?.category ?? null,
          deliveryReadiness: payload.outcome?.delivery?.readiness ?? null,
          deliveryVerificationStatus: payload.outcome?.delivery?.verificationStatus ?? null,
          deliveryFailureCode: payload.outcome?.delivery?.failureCode ?? null,
          deliveryRequested: payload.outcome?.delivery?.requested ?? null,
          transcriptQuiet: result.transcriptQuiet === true,
        });

        const parsed = RUN_AWAIT_RESULT_OUTPUT.parse(payload);
        // 第 310 批：成功回执末尾附一次"等 Lead 收口"提醒；根=本次调用已证明的绑定根。
        // 只有干净观测到快照（observationOutcome === "observed"）才附：读失败（read_failure）
        // 的语义失败不附、也不消耗提醒。
        const content = [{ type: "text", text: JSON.stringify(parsed) }];
        if (parsed.observationOutcome === "observed") appendLeadReminderLine(content, { leadReminder, root: binding.root });
        // 第 344 批：单人审计（角色=auditor 的运行）终态结果的采纳提醒——附在
        // 文本通道末尾（appendLeadReminderLine 同款：只提醒，不进 strict wire 形状、
        // 不消耗提醒面）。服务只在干净观测的终态快照上给出该字段。
        if (parsed.observationOutcome === "observed" && parsed.terminal === true
          && typeof result.roleAdvisory === "string" && result.roleAdvisory.length > 0) {
          content.push({ type: "text", text: result.roleAdvisory });
        }
        return {
          content,
          structuredContent: parsed,
        };
      } catch (e) {
        // 0097 五′：归属拒绝专属固定文案（服务在初始读与每次轮询读前 fail-closed
        // 核验归属；固定文案，不回显路径或 runId）。
        if (e?.code === "workspace_not_authorized") {
          return {
            isError: true,
            content: [{ type: "text", text: RUN_AWAIT_RESULT_WORKSPACE_MISMATCH_TEXT }],
          };
        }
        return {
          isError: true,
          content: [{ type: "text", text: RUN_AWAIT_RESULT_ERROR_TEXT }],
        };
      }
    },
  );
}
