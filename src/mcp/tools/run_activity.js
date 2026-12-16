// src/mcp/tools/run_activity.js
//
// TD-410（第 229 批）：run_activity（只读活动时间线）的输入/输出 schema、逐类条目投影与文案。从 src/mcp/server.js 原样拆出（纯搬迁，
// 行为不变）；server.js 经 import 使用，导出面不变。

import { z } from "zod";
import { RUNTIME_ACTIVITY_STATUSES } from "../../runEvent.js";
import {
  ACTIVITY_CATEGORIES,
  CORRECTION_ACTIVITY_STATUSES,
  ENVELOPE_ACTIVITY_LABELS,
  LEAD_PAGE_DEFAULT,
  LEAD_PAGE_HARD_CAP,
  LEAD_TEXT_EXCERPT_CAP,
  ACTIVITY_ROLE_CAP,
  ACTIVITY_LABEL_CAP,
  ACTIVITY_TOOL_NAME_CAP,
  ACTIVITY_PATH_CAP,
  ACTIVITY_COMMAND_CAP,
  ACTIVITY_TOOL_DETAIL_CAP,
  ACTIVITY_OUTPUT_TAIL_CAP,
  ACTIVITY_THINKING_TEXT_CAP,
  ACTIVITY_TS_CAP,
  ACTIVITY_CURSOR_MAX_CHARS,
  ACTIVITY_CURSOR_RECOVERY_STATUSES,
  ACTIVITY_CURSOR_RECOVERY_CHOICES,
  projectRunActivity,
  CursorRejectedError,
  buildCursorRecovery,
} from "../../application/runActivityProjection.js";
import {
  SCOPE_OBSERVATION_STATUSES,
  SCOPE_OBSERVATION_SOURCE,
  SCOPE_OBSERVATION_OUTSIDE_PATHS_CAP,
  SCOPE_OBSERVATION_PATH_CAP,
} from "../../application/runScopeObservation.js";
import {
  READ_ONLY_OBSERVATION_STATUSES,
  READ_ONLY_OBSERVATION_SOURCE,
  READ_ONLY_WRITTEN_PATHS_CAP,
  READ_ONLY_OBSERVATION_PATH_CAP,
} from "../../application/runReadOnlyObservation.js";
import {
  boundWorkspaceMismatchText,
  READ_AGENT_ID_SCHEMA,
  AVAILABLE_DRILLDOWNS,
  WORKSPACE_NOT_BOUND_TEXT,
} from "./shared.js";
import { readRunActivity } from "../../application/runActivity.js";
import { isValidRunId } from "../../delivery.js";
import { selectDrilldowns } from "../../application/runDrilldowns.js";

// ===== run_activity (M12-8 read-only activity timeline) constants =====
//
// The bounded Lead-view MCP tool over the shared read-only activity projector.
// Reads ONE transcript snapshot (zero append), classifies every event into a
// closed set of safe activity categories (shape-driven, no backend/runtime
// branching), redacts secrets BEFORE sanitization/excerpt/pagination, and
// exposes closed-set safe facts plus the redacted, bounded command text of command
// entries (decision 0069) and of tool input summaries / output tails (decision 0070).
// Those free-text fields can carry an absolute path or an error's text as the
// worker wrote it. NEVER the full tool input/output, the run.error text,
// credentials, PID/session id, an absolute path in the file_written path field,
// or unknown payload;
// NO semantic summary/recommendation/progress estimate. Workspace-bound and
// idempotent. Cursor continuity binds runId + frozen snapshot + view + position.

export const RUN_ACTIVITY_ERROR_TEXT = "run_activity failed";
// 0097 五′：归属拒绝专属固定文案（调用目标或缺省会话绑定语义，见 boundWorkspaceMismatchText）。
export const RUN_ACTIVITY_WORKSPACE_MISMATCH_TEXT = boundWorkspaceMismatchText("run_activity");

// Cursor wire contract: opaque base64url, ≤ ACTIVITY_CURSOR_MAX_CHARS — the
// exact bounds enforced by the projector codec (parity, no drift).
const RUN_ACTIVITY_CURSOR_RE = /^[A-Za-z0-9_-]+$/;

export const RUN_ACTIVITY_INPUT = z.object({
  runId: z.string().min(1),
  // Closed set, at most one entry per category (duplicates are schema-rejected;
  // the projector additionally canonicalizes to a unique sorted set).
  categories: z.array(z.enum([...ACTIVITY_CATEGORIES])).min(1).max(ACTIVITY_CATEGORIES.length)
    .refine((c) => new Set(c).size === c.length, "duplicate category in filter").optional(),
  afterSeq: z.number().int().nonnegative().optional(),
  cursor: z.string().regex(RUN_ACTIVITY_CURSOR_RE).max(ACTIVITY_CURSOR_MAX_CHARS).optional(),
  pageSize: z.number().int().min(1).max(LEAD_PAGE_HARD_CAP).optional(),
  // 决定 0069：缺省最新在前（Lead 要看的是 worker 现在在做什么）；asc = 按时间顺读。
  order: z.enum(["desc", "asc"]).optional(),
  expectedWorkspaceRoot: z.string().min(1).max(1024).optional(),
}).strict();

// Entry variants — a discriminated union on `category`. Each variant carries
// ONLY closed-set safe fields (the command variant also carries the redacted,
// bounded command text — decision 0069). No variant exposes tool
// input/output, error text, exit code, callId, or absolute path. Every dynamic
// string bound matches the projector's exported *_CAP constant (parity, no
// drift): the projector caps AFTER redaction, so these maxima are exact.
const RUN_ACTIVITY_ENTRY_MESSAGE = z.object({
  category: z.literal("message"),
  ts: z.string().max(ACTIVITY_TS_CAP),
  seq: z.number().int(),
  role: z.string().max(ACTIVITY_ROLE_CAP),
  text: z.string().max(LEAD_TEXT_EXCERPT_CAP),
  truncated: z.boolean(),
}).strict();

// 决定 0069：command 条目带命令原文（脱敏、有界；truncated = 被截断过）。
const RUN_ACTIVITY_ENTRY_COMMAND = z.object({
  category: z.literal("command"),
  ts: z.string().max(ACTIVITY_TS_CAP),
  seq: z.number().int(),
  text: z.string().max(ACTIVITY_COMMAND_CAP),
  truncated: z.boolean(),
  exitStatus: z.enum(["ok", "failed", "unknown"]),
  exitStatusSource: z.enum(["wire", "inferred"]).optional(),
}).strict();

const RUN_ACTIVITY_ENTRY_TOOL_USE = z.object({
  category: z.literal("tool_use"),
  ts: z.string().max(ACTIVITY_TS_CAP),
  seq: z.number().int(),
  tool: z.string().max(ACTIVITY_TOOL_NAME_CAP),
  // 决定 0070：输入里最能说明"在对什么动手"的那个字段（脱敏、有界）；没有则缺席。
  detail: z.string().max(ACTIVITY_TOOL_DETAIL_CAP).optional(),
}).strict();

const RUN_ACTIVITY_ENTRY_TOOL_RESULT = z.object({
  category: z.literal("tool_result"),
  ts: z.string().max(ACTIVITY_TS_CAP),
  seq: z.number().int(),
  isError: z.boolean(),
  // 决定 0070：输出的尾部（脱敏、有界；truncated = 前面还有）。
  tail: z.string().max(ACTIVITY_OUTPUT_TAIL_CAP),
  truncated: z.boolean(),
}).strict();

const RUN_ACTIVITY_ENTRY_FILE_WRITTEN = z.object({
  category: z.literal("file_written"),
  ts: z.string().max(ACTIVITY_TS_CAP),
  seq: z.number().int(),
  path: z.string().max(ACTIVITY_PATH_CAP),
}).strict();

const RUN_ACTIVITY_ENTRY_RUNTIME_STATUS = z.object({
  category: z.literal("runtime_status"),
  ts: z.string().max(ACTIVITY_TS_CAP),
  seq: z.number().int(),
  status: z.enum([...RUNTIME_ACTIVITY_STATUSES, "unknown"]),
}).strict();

const RUN_ACTIVITY_ENTRY_STATE = z.object({
  category: z.literal("state"),
  ts: z.string().max(ACTIVITY_TS_CAP),
  seq: z.number().int(),
  to: z.string().max(ACTIVITY_LABEL_CAP),
  terminal: z.boolean(),
}).strict();

const RUN_ACTIVITY_ENTRY_OTHER = z.object({
  category: z.literal("other"),
  ts: z.string().max(ACTIVITY_TS_CAP),
  seq: z.number().int(),
  label: z.string().max(ACTIVITY_LABEL_CAP),
}).strict();

// M12-16: correction lifecycle entry. status is the closed set derived from the
// event TYPE (never the payload); correctionId is the bounded Lead-authored id
// for correlation. The prompt/body/reason are NEVER emitted (no field for them).
const RUN_ACTIVITY_ENTRY_CORRECTION = z.object({
  category: z.literal("correction"),
  ts: z.string().max(ACTIVITY_TS_CAP),
  seq: z.number().int(),
  status: z.enum([...CORRECTION_ACTIVITY_STATUSES]),
  correctionId: z.string().max(ACTIVITY_LABEL_CAP),
}).strict();

const RUN_ACTIVITY_ENTRY_THINKING = z.object({
  category: z.literal("thinking"),
  ts: z.string().max(ACTIVITY_TS_CAP),
  seq: z.number().int(),
  // 第 311 批：思考正文预览（两层脱敏后截到 500，取开头）；旧转录/无正文时缺席。
  text: z.string().max(ACTIVITY_THINKING_TEXT_CAP).optional(),
  truncated: z.boolean().optional(),
}).strict();

const RUN_ACTIVITY_ENTRY_ENVELOPE = z.object({
  category: z.literal("envelope"),
  ts: z.string().max(ACTIVITY_TS_CAP),
  seq: z.number().int(),
  kind: z.enum([...ENVELOPE_ACTIVITY_LABELS]),
}).strict();

const RUN_ACTIVITY_ENTRY = z.union([
  RUN_ACTIVITY_ENTRY_MESSAGE,
  RUN_ACTIVITY_ENTRY_COMMAND,
  RUN_ACTIVITY_ENTRY_TOOL_USE,
  RUN_ACTIVITY_ENTRY_TOOL_RESULT,
  RUN_ACTIVITY_ENTRY_FILE_WRITTEN,
  RUN_ACTIVITY_ENTRY_RUNTIME_STATUS,
  RUN_ACTIVITY_ENTRY_STATE,
  RUN_ACTIVITY_ENTRY_CORRECTION,
  RUN_ACTIVITY_ENTRY_THINKING,
  RUN_ACTIVITY_ENTRY_ENVELOPE,
  RUN_ACTIVITY_ENTRY_OTHER,
]);

const RUN_ACTIVITY_COUNTS = z.object({
  message: z.number().int().nonnegative(),
  command: z.number().int().nonnegative(),
  tool_use: z.number().int().nonnegative(),
  tool_result: z.number().int().nonnegative(),
  file_written: z.number().int().nonnegative(),
  runtime_status: z.number().int().nonnegative(),
  state: z.number().int().nonnegative(),
  correction: z.number().int().nonnegative(),
  thinking: z.number().int().nonnegative(),
  envelope: z.number().int().nonnegative(),
  other: z.number().int().nonnegative(),
}).strict();

// M12-14: advisory scope observation — the additive top-level field the
// projector derives from the frozen snapshot prefix. Bounds are the SSOT
// constants from runScopeObservation.js (statuses, source, outsidePaths
// array cap, per-path cap) — no hand-maintained second copy.
const RUN_ACTIVITY_SCOPE_OBSERVATION = z.object({
  status: z.enum([...SCOPE_OBSERVATION_STATUSES]),
  source: z.literal(SCOPE_OBSERVATION_SOURCE),
  complete: z.boolean(),
  observedFileCount: z.number().int().nonnegative(),
  outsidePaths: z.array(z.string().max(SCOPE_OBSERVATION_PATH_CAP))
    .max(SCOPE_OBSERVATION_OUTSIDE_PATHS_CAP),
  outsidePathCount: z.number().int().nonnegative(),
  outsidePathsTruncated: z.boolean(),
}).strict();

// Round 4 Bundle B: advisory read-only observation — the OPTIONAL additive
// top-level field the projector derives ONLY when the frozen snapshot prefix
// contains a bound run.read_only_declared fact (a run that never declared
// read-only keeps the field absent, byte-compatible). Bounds are the SSOT
// constants from runReadOnlyObservation.js (statuses, source, writtenPaths
// array cap, per-path cap) — no hand-maintained second copy. Advisory only:
// observed writes never stop/fail the run; final judgment stays with the Lead.
const RUN_ACTIVITY_READ_ONLY_OBSERVATION = z.object({
  status: z.enum([...READ_ONLY_OBSERVATION_STATUSES]),
  source: z.literal(READ_ONLY_OBSERVATION_SOURCE),
  complete: z.boolean(),
  observedFileCount: z.number().int().nonnegative(),
  writtenPaths: z.array(z.string().max(READ_ONLY_OBSERVATION_PATH_CAP))
    .max(READ_ONLY_WRITTEN_PATHS_CAP),
  writtenPathCount: z.number().int().nonnegative(),
  writtenPathsTruncated: z.boolean(),
}).strict();

export const RUN_ACTIVITY_OUTPUT = z.object({
  runId: z.string(),
  agentId: READ_AGENT_ID_SCHEMA,
  // backend/state are sanitized+bounded to ACTIVITY_LABEL_CAP by the projector.
  backend: z.string().max(ACTIVITY_LABEL_CAP),
  state: z.string().max(ACTIVITY_LABEL_CAP),
  terminal: z.boolean(),
  scopeObservation: RUN_ACTIVITY_SCOPE_OBSERVATION,
  // Round 4 Bundle B: present ONLY on runs that declared read-only at dispatch
  // (the projector mounts it from the frozen prefix's run.read_only_declared
  // fact); absent for every ordinary run.
  readOnlyObservation: RUN_ACTIVITY_READ_ONLY_OBSERVATION.optional(),
  counts: RUN_ACTIVITY_COUNTS,
  total: z.number().int().nonnegative(),
  // At most LEAD_PAGE_HARD_CAP entries per page — the projector's page cap.
  entries: z.array(RUN_ACTIVITY_ENTRY).max(LEAD_PAGE_HARD_CAP),
  pageSize: z.number().int().min(1).max(LEAD_PAGE_HARD_CAP),
  truncated: z.boolean(),
  nextCursor: z.string().regex(RUN_ACTIVITY_CURSOR_RE).max(ACTIVITY_CURSOR_MAX_CHARS).nullable(),
  // M12-8B: REQUIRED bounded progressive-disclosure metadata (see
  // AVAILABLE_DRILLDOWNS). Only the standalone observation outputs expose it;
  // the delivery BASE shape deliberately does not carry the field.
  availableDrilldowns: AVAILABLE_DRILLDOWNS,
}).strict();

// M12-19: structured cursor-recovery emitted shape. A rejected cursor is NOT a
// page result — it carries ONLY the closed-set recovery fact + the static
// choices (built from the SAME exported constants via buildCursorRecovery). This
// is the STRICT emitted-shape parser the handler parses the recovery payload
// through before returning it. It rides on isError:true so the SDK SKIPS
// output-schema validation (the declared outputSchema is the SUCCESS shape and
// cannot be a top-level union — the MCP SDK drops a z.union outputSchema in
// tools/list and would reject the recovery structuredContent). The recovery
// itself is bounded/closed-set/strict, so it is safe to emit outside the success
// schema: it reveals no raw cursor, no mismatch subtype, no path, no dynamic text.
export const RUN_ACTIVITY_RECOVERY = z.object({
  status: z.enum([...ACTIVITY_CURSOR_RECOVERY_STATUSES]),
  choices: z.array(z.enum([...ACTIVITY_CURSOR_RECOVERY_CHOICES])),
}).strict();

// TD-241 C2（kimi+opus 裁定会审 consult_20261009081329035swaqvc；探针层2证据：
// claude-code 模型在 isError 面只见 text 通道——恢复信息只放 structuredContent
// 对 claude 实测失明）：cursor_rejected 的错误 text 必须自含恢复要点，且从与
// 结构化载荷同一 SSOT 常量生成，两通道不得漂移。保留 RUN_ACTIVITY_ERROR_TEXT
// 前缀（既有消费者按前缀 includes 匹配）。全量=一行：闭集状态+两条静态选择，
// 无路径/无原始 cursor/无动态文本——与结构化面同等披露纪律。
export const RUN_ACTIVITY_CURSOR_REJECTED_TEXT = `${RUN_ACTIVITY_ERROR_TEXT}: ${ACTIVITY_CURSOR_RECOVERY_STATUSES[0]}`
  + ` — choices: ${ACTIVITY_CURSOR_RECOVERY_CHOICES.join(" | ")}`;

export const RUN_ACTIVITY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  // Accurate: single transcript snapshot, no network I/O.
  openWorldHint: false,
};

export const RUN_ACTIVITY_DESCRIPTION =
  // 必须保留（MAA-22、M12-10-G 钉 + 决定 0069/0070）：闭集安全事实、facts-only
  // 边界、cursor_rejected 恢复路径、pageSize 默认、"Read before any stop decision"。
  "Read-only run activity timeline from one transcript snapshot (zero append), newest first " +
  "(order asc = chronological): redacted, bounded message excerpts, command text, tool input " +
  "summaries and output tails, non-absolute file_written paths, runtime vital signs. No " +
  "semantic summary or progress estimate; scopeObservation is facts only (file_written " +
  "within delivery.allowedPaths?), never a stop/retry/repackage decision. Read before any " +
  "stop decision. cursor_rejected (stale, cross-run, cross-view, or out-of-range) → " +
  "re-request page 1 without a cursor or use afterSeq — no auto-retry; other failures stay " +
  `the fixed generic error. pageSize default ${LEAD_PAGE_DEFAULT}. Idempotent; workspace-bound.`;

// ===== registerRunActivity(ctx)：第 230 批（TD-410）自 src/mcp/server.js 原样搬入的
// 注册块（纯搬迁，行为不变）；ctx 携带 createWaoMcpServer 的局部接线，server.js
// 按原注册顺序调用本函数。 =====
export function registerRunActivity(ctx) {
  const { register, runDir, resolveReadWorkspaceBinding, readRunActivityFn } = ctx;
  const runActivityReader = readRunActivityFn ?? readRunActivity;
  // ===== run_activity (M12-8 read-only activity timeline) =====

  register(
    "run_activity",
    {
      description: RUN_ACTIVITY_DESCRIPTION,
      inputSchema: RUN_ACTIVITY_INPUT,
      outputSchema: RUN_ACTIVITY_OUTPUT,
      annotations: RUN_ACTIVITY_ANNOTATIONS,
    },
    async (input) => {
      try {
        const runId = input?.runId;
        if (!isValidRunId(runId)) {
          return { isError: true, content: [{ type: "text", text: RUN_ACTIVITY_ERROR_TEXT }] };
        }
        const resolvedBinding = await resolveReadWorkspaceBinding(input?.expectedWorkspaceRoot);
        if (resolvedBinding.error) {
          return { isError: true, content: [{ type: "text", text: resolvedBinding.error }] };
        }
        const binding = resolvedBinding.binding;
        if (!binding.bound) {
          return { isError: true, content: [{ type: "text", text: WORKSPACE_NOT_BOUND_TEXT }] };
        }

        // Single read-only snapshot (zero append). The reader verifies workspace
        // ownership fail-closed; the returned snapshot is UNTRUSTED and handed
        // to the pure projector for all classification/redaction/cursor shaping.
        const snapshot = await runActivityReader({
          runId,
          runDir,
          authorizedWorkspaceRoot: binding.root,
        });

        const page = projectRunActivity(snapshot, {
          runId,
          order: input?.order ?? "desc",
          ...(input?.categories ? { categories: input.categories } : {}),
          ...(input?.afterSeq !== undefined ? { afterSeq: input.afterSeq } : {}),
          ...(input?.cursor ? { cursor: input.cursor } : {}),
          ...(input?.pageSize !== undefined ? { pageSize: input.pageSize } : {}),
        });

        // M12-8B: bounded progressive-disclosure metadata — a pure function of
        // the projected page facts (zero extra reads, zero append).
        page.availableDrilldowns = selectDrilldowns("run_activity", {
          terminal: page.terminal,
          nextCursor: page.nextCursor,
        });

        const parsed = RUN_ACTIVITY_OUTPUT.parse(page);
        return {
          content: [{ type: "text", text: JSON.stringify(parsed) }],
          structuredContent: parsed,
        };
      } catch (e) {
        // M12-19: a rejected cursor (stale / cross-run / cross-view / snapshot-
        // changed / out-of-range / malformed token) is classified by TYPE
        // (instanceof CursorRejectedError) — never by matching error strings —
        // and folded into the BOUNDED structured recovery: cursor_rejected + the
        // static choices. isError:true so the SDK SKIPS success-output-schema
        // validation (the declared outputSchema is the success shape; the SDK
        // drops a top-level union outputSchema) and passes the recovery
        // structuredContent through unchanged. The payload is the SSOT constants
        // only (validated by the strict recovery parser), so it reveals no raw
        // cursor, no mismatch subtype, no path, and no dynamic error text. WAO
        // presents facts + choices only — it never auto-retries or auto-restarts
        // pagination (the recovery carries no page-1 result). Every other
        // failure (workspace, envelope, malformed service result, output
        // validation, unexpected internal error) falls through to the fixed
        // generic error with NO structuredContent.
        if (e instanceof CursorRejectedError) {
          return {
            isError: true,
            // C2：text 自含恢复要点（同一 SSOT 常量生成），claude 类只读 text 的
            // 宿主不再失明；前缀不变。
            content: [{ type: "text", text: RUN_ACTIVITY_CURSOR_REJECTED_TEXT }],
            structuredContent: RUN_ACTIVITY_RECOVERY.parse(buildCursorRecovery()),
          };
        }
        // 0097 五′：归属拒绝专属固定文案——Lead 分得清"属于另一项目"与一般失败
        //（run_collect 同款纪律；固定文案，不回显路径或 runId）。
        if (e?.code === "workspace_not_authorized") {
          return {
            isError: true,
            content: [{ type: "text", text: RUN_ACTIVITY_WORKSPACE_MISMATCH_TEXT }],
          };
        }
        return {
          isError: true,
          content: [{ type: "text", text: RUN_ACTIVITY_ERROR_TEXT }],
        };
      }
    },
  );
}
