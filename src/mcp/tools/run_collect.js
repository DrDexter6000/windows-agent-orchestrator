// src/mcp/tools/run_collect.js
//
// TD-410（第 229 批）：run_collect 的输入/输出 schema、固定文案与分页一致性守卫。从 src/mcp/server.js 原样拆出（纯搬迁，
// 行为不变）；server.js 经 import 使用，导出面不变。

import { z } from "zod";
import { WORKSPACE_MISMATCH_REASONS_TEXT } from "../../application/runWorkspaceOwnership.js";
import {
  CURSOR_REJECTED_GUIDANCE,
  READ_AGENT_ID_SCHEMA,
  AVAILABLE_DRILLDOWNS,
  proveCallWorkspaceRoot,
  COLLECT_COMPACT_TOO_LARGE_GUIDANCE,
} from "./shared.js";
import { collectRunMessages } from "../../application/runCollect.js";
import { projectCollectResult } from "../../application/runCollectProjection.js";
import { safeProjectAgentId } from "../../canonicalAgentId.js";
import { selectDrilldowns } from "../../application/runDrilldowns.js";
import { CursorRejectedError } from "../../application/runActivityProjection.js";

// ===== run_collect bounded projection constants =====
//
// M11-4: the projection algorithm + cursor codec live in the shared
// application module src/application/runCollectProjection.js. Both MCP and
// CLI delegate to it — there is no second projection algorithm here. The
// schema constants below are the MCP output contract only.

// 2026-10-02 Lead 体验批（会审 Q2 双通道）：MCP 固定错误文本追加静态诊断指路
// （静态后缀不破坏"绝不泄漏原始异常"契约；collect 取回失败 ≠ 运行失败——
// run_diagnose 给的是已记录的运行状态与失败证据，不承诺解释取回故障本身）。
export const COLLECT_ERROR_TEXT = "run_collect failed — call run_diagnose for the recorded run state and failure evidence";
// 归属拒绝专属固定文案：目标证明通过，但转录记录的归属不属于它。核验在读之后、
// serve 取回与审计追加之前 fail-closed（零写入）。固定文案，不回显绝对路径或任何
// 动态值。TD-324（83 批 W2）：原因清单补全为 ownership SSOT 的六类（此前只列了
// 另一项目/子目录或非 Git/legacy 三类，漏了相对或已消失、重复、缺 cwd、冲突），
// 清单本体由 WORKSPACE_MISMATCH_REASONS_TEXT 单一持有；结尾"零写入、换根重试"
// 的说法不变。
export const COLLECT_WORKSPACE_MISMATCH_TEXT =
  "run_collect refused: this run does not belong to the project given by "
  + `expectedWorkspaceRoot — ${WORKSPACE_MISMATCH_REASONS_TEXT}. `
  + "Nothing was written; retry with the run's own project root.";
export const COLLECT_CURSOR_REJECTED_TEXT = `run_collect failed — ${CURSOR_REJECTED_GUIDANCE}`;
export const COLLECT_LIMIT = 50;
// Cursor alphabet: base64url (RFC 4648 §5), no padding. ≤192 chars.
const COLLECT_CURSOR_RE = /^[A-Za-z0-9_-]+$/;
const COLLECT_CURSOR_MAX = 192;

export const RUN_COLLECT_INPUT = z.object({
  runId: z.string().min(1),
  // cursor format is validated INSIDE the handler (via the projection layer)
  // so that malformed cursors collapse to the fixed `run_collect failed`
  // text rather than leaking an SDK input-validation error to the caller.
  // The schema here only accepts an optional string; the trust boundary is
  // the handler's try/catch.
  cursor: z.string().optional(),
  // M12-2A: optional projection mode (closed set). omitted ≡ "full". compact
  // returns the last assistant verbatim text + full evidence counts in one
  // call; compact does NOT accept a cursor (rejected in the handler before the
  // service call). compact is NOT a semantic summary and does NOT decide
  // whether full output is needed.
  mode: z.enum(["full", "compact"]).optional(),
  // per-call target (proved — run_collect appends an audit event to the
  // run's transcript, so it is an A-class call). The run must belong to it;
  // the default binding is not consulted. 第 135 批：wire 必填。
  expectedWorkspaceRoot: z.string().min(1).max(1024),
}).strict();

const COLLECTED_MESSAGE = z.object({
  role: z.string(),
  text: z.string(),
  truncated: z.boolean(),
  // TD-224 (2026-10-08): mechanical continuation marker. Present (const true)
  // ONLY on slices that begin mid-message — a later in-page slice of the same
  // message, or the first slice after a mid-message cursor resume. Message-
  // start slices OMIT the key (absent ≡ message start); the projection never
  // emits false, which keeps compact entries (run_await_result's compact
  // consumer included) byte-shape-compatible. Reassembly: glue a
  // continuation:true entry onto the previous entry; an entry without the key
  // starts a new message. z.literal mirrors the existing optional-marker
  // pattern (`view: z.literal("compact").optional()` below) — SDK-proven shape.
  continuation: z.literal(true).optional(),
});

export const RUN_COLLECT_OUTPUT = z.object({
  runId: z.string(),
  agentId: READ_AGENT_ID_SCHEMA,
  backend: z.string(),
  reconstructed: z.boolean(),
  itemCount: z.number(),
  messages: z.array(COLLECTED_MESSAGE),
  evidenceCounts: z.object({
    message: z.number(),
    command: z.number(),
    toolUse: z.number(),
    toolResult: z.number(),
    fileWritten: z.number(),
    other: z.number(),
  }),
  truncated: z.boolean(),
  nextCursor: z.string().regex(COLLECT_CURSOR_RE).max(COLLECT_CURSOR_MAX).nullable(),
  // 生成类运行收口后的产出清单（run.outputs）：文件在 `<runs>/outputs/<runId>/<name>`；没有这条事实就缺席。
  // files 每项：name/kind/originalName/bytes/mime/(图片另含 width/height)/sha256；rejected 每项：reason/count。
  outputs: z.object({
    files: z.array(z.record(z.string(), z.unknown())),
    rejected: z.array(z.record(z.string(), z.unknown())),
  }).optional(),
  // M12-2A compact-only fields. Optional so full output (the default and the
  // existing machine-projection contract) carries NONE of them. compact always
  // sets all three; a strict-schema violation collapses to `run_collect failed`.
  // No discriminatedUnion / superRefine (SDK-compat risk): the handler/projection
  // causal tests lock which fields appear in which variant.
  view: z.literal("compact").optional(),
  compactStatus: z.enum(["available", "empty", "too_large"]).optional(),
  assistantMessageCount: z.number().int().nonnegative().optional(),
  // TD-224: compact-only too_large degradation guidance. Static text set by
  // the handler exactly when compactStatus === "too_large" (see
  // COLLECT_COMPACT_TOO_LARGE_GUIDANCE); absent in every other variant. The
  // text block is JSON.stringify(parsed), so the guidance reaches BOTH the
  // text content and structuredContent from this one field.
  compactFallback: z.string().optional(),
  // M12-8B: REQUIRED bounded progressive-disclosure metadata (see
  // AVAILABLE_DRILLDOWNS). Only the standalone observation outputs expose it;
  // the delivery BASE shape deliberately does not carry the field.
  availableDrilldowns: AVAILABLE_DRILLDOWNS,
}).strict();

export const RUN_COLLECT_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: true,
};

export const RUN_COLLECT_DESCRIPTION =
  // 必须保留：not idempotent（M12-10-G 钉，审计追加副作用）；compact 语义。
  "Collect a run's worker output: bounded, redacted assistant text + evidence counts (+ outputs for generation runs). " +
  "expectedWorkspaceRoot (absolute Git worktree top-level); the run must " +
  "belong to it. Each call appends one messages.collected audit event (not idempotent); " +
  "cursor = prior nextCursor. mode=compact returns the last assistant text verbatim " +
  "(<=4000 chars) + full evidence counts; no cursor, no semantic summary.";

// TD-121: page-level truncation must exactly mirror cursor presence (TD-119
// withheld-only semantics: truncated === hasMore, and hasMore <=> nextCursor).
// Checked at the MCP boundary so a regression BELOW the projection layer
// collapses to the fixed error instead of leaking an inconsistent page.
// Strict boolean comparison on purpose: a wrong-typed value is a violation
// (fail-closed), and entry-level messages[].truncated (slice marker) is
// intentionally NOT consulted. Pure; exported for direct unit teeth.
export function collectPageConsistencyViolation(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return true;
  const { truncated, nextCursor } = payload;
  if (typeof truncated !== "boolean") return true;
  if (nextCursor !== null && typeof nextCursor !== "string") return true;
  // An empty string is a wrong-VALUED cursor (COLLECT_CURSOR_RE is "+"), so it
  // is a violation in BOTH pairings: counting "" as present would pass
  // truncated:true + "", counting it as absent would pass truncated:false + "".
  if (nextCursor === "") return true;
  return truncated !== (nextCursor != null);
}

// ===== registerRunCollect(ctx)：第 230 批（TD-410）自 src/mcp/server.js 原样搬入的
// 注册块（纯搬迁，行为不变）；ctx 携带 createWaoMcpServer 的局部接线，server.js
// 按原注册顺序调用本函数。 =====
export function registerRunCollect(ctx) {
  const { register, runDir, collectRunMessagesFn, projectCollectResultFn } = ctx;
  const collectService = collectRunMessagesFn ?? collectRunMessages;
  register(
    "run_collect",
    {
      description: RUN_COLLECT_DESCRIPTION,
      inputSchema: RUN_COLLECT_INPUT,
      outputSchema: RUN_COLLECT_OUTPUT,
      annotations: RUN_COLLECT_ANNOTATIONS,
    },
    async ({ runId, cursor, mode, expectedWorkspaceRoot }) => {
      // Entire service call + projection + redaction + output validation in ONE
      // try/catch. Any failure collapses to the fixed safe text — never leak
      // SDK output-validation error, raw exception, path, or secret.
      //
      // M11-4 CTO rework (Fix D): MCP is ALWAYS in projection mode, so the
      // audit append is ALWAYS deferred until projection + output validation
      // succeed. The OLD code only deferred when a cursor was present, so a
      // cursor-less page 1 whose service succeeded but projection failed
      // still appended an audit event (RED-3). Now page 1 also commits zero
      // on any failure.
      //
      // M12-2A: compact+cursor is rejected BEFORE the service call / read /
      // append. compact reads the same snapshot but never paginates, so a
      // cursor is meaningless and must not reach the service. Only the fixed
      // safe text is returned.
      //
      // run_collect appends one audit event to the run's transcript,
      // so it is an A-class call — the target comes ONLY from this call's
      // expectedWorkspaceRoot. collectRunMessages verifies the run's
      // ownership against that root (fail closed before any read-side fetch
      // or append); the default binding is not consulted.
      try {
        if ((mode ?? "full") === "compact" && cursor != null) {
          return {
            isError: true,
            content: [{ type: "text", text: COLLECT_ERROR_TEXT }],
          };
        }
        const target = proveCallWorkspaceRoot(expectedWorkspaceRoot);
        if (target.error) {
          return {
            isError: true,
            content: [{ type: "text", text: target.error }],
          };
        }
        const raw = await collectService({
          runId, runDir, limit: COLLECT_LIMIT, cursor,
          deferAppend: true,
          authorizedWorkspaceRoot: target.proof.root,
        });
        const payload = (projectCollectResultFn ?? projectCollectResult)(raw, { runId, cursor, mode });
        // TD-121: fail closed on a page whose page-level truncated/nextCursor
        // pair is inconsistent (see collectPageConsistencyViolation). This runs
        // BEFORE agentId projection, drilldown selection, the schema parse, and
        // the deferred audit commit — a violating page appends nothing and
        // collapses to the fixed safe text via the catch below.
        if (collectPageConsistencyViolation(payload)) {
          throw new Error("collect page consistency violation");
        }
        // M11-8B closeout: project agentId through the SSOT and return the
        // PARSED safe object. The strict schema is the trust boundary.
        payload.agentId = safeProjectAgentId(payload.agentId);
        // TD-224: compact too_large gets an actionable in-band fallback —
        // static guidance text attached BEFORE the schema parse (fail-closed:
        // a bad attach collapses to the fixed error with zero audit append).
        if (payload.compactStatus === "too_large") {
          payload.compactFallback = COLLECT_COMPACT_TOO_LARGE_GUIDANCE;
        }
        // M12-8B: bounded progressive-disclosure metadata — computed BEFORE the
        // schema parse so the deferred-audit semantics hold unchanged: any
        // drilldown failure would collapse to the fixed error with zero append
        // (commitAppend still runs only after parse succeeds).
        payload.availableDrilldowns = selectDrilldowns("run_collect", {
          view: payload.view ?? "full",
          nextCursor: payload.nextCursor,
          compactStatus: payload.compactStatus ?? null,
        });
        const parsed = RUN_COLLECT_OUTPUT.parse(payload);
        // Projection + schema validation succeeded → safe to commit the audit.
        if (typeof raw.commitAppend === "function") {
          await raw.commitAppend();
        }
        const content = [{ type: "text", text: JSON.stringify(parsed) }];
        // 第 344 批：单人审计（角色=auditor 的运行）结果的采纳提醒——附在文本通道
        // 末尾（run_await_result 同款：只提醒，不进 strict wire 形状、不碰审计事件）。
        if (typeof raw.roleAdvisory === "string" && raw.roleAdvisory.length > 0) {
          content.push({ type: "text", text: raw.roleAdvisory });
        }
        return {
          content,
          structuredContent: parsed,
        };
      } catch (e) {
        // F5: a rejected cursor (malformed / stale / cross-run / snapshot-
        // changed / out-of-range — classified by TYPE, never by message) gets
        // the dedicated recovery copy instead of the generic diagnose pointer
        // (a rejected cursor is not a run failure). Zero-audit ordering is
        // preserved by structure: CursorRejectedError can only leave the
        // projection, which runs BEFORE the deferred commitAppend — a rejected
        // cursor appends no messages.collected event.
        if (e instanceof CursorRejectedError) {
          return {
            isError: true,
            content: [{ type: "text", text: COLLECT_CURSOR_REJECTED_TEXT }],
          };
        }
        // Ownership refusal gets its own fixed text: the Lead must be able to
        // tell "this run belongs to another project" from a generic collect
        // failure. Zero writes (the verifier runs before the audit commit).
        if (e?.code === "workspace_not_authorized") {
          return {
            isError: true,
            content: [{ type: "text", text: COLLECT_WORKSPACE_MISMATCH_TEXT }],
          };
        }
        return {
          isError: true,
          content: [{ type: "text", text: COLLECT_ERROR_TEXT }],
        };
      }
    },
  );
}
