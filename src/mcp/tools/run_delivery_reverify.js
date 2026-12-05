// src/mcp/tools/run_delivery_reverify.js
//
// TD-410（第 229 批）：run_delivery_reverify（审计式重验证）的输入/输出 schema 与固定文案。从 src/mcp/server.js 原样拆出（纯搬迁，
// 行为不变）；server.js 经 import 使用，导出面不变。

import { z } from "zod";
import { WORKSPACE_MISMATCH_REASONS_TEXT } from "../../application/runWorkspaceOwnership.js";
import {
  REVERIFY_REASONS,
  REVERIFY_SETUP_COMMANDS_LIMIT,
  REVERIFY_SETUP_COMMAND_MAX_LENGTH,
  REVERIFY_TIMEOUT_MS_MIN,
  REVERIFY_TIMEOUT_MS_MAX,
  runDeliveryReverify,
} from "../../application/runDeliveryReverify.js";
import { REVERIFY_FAILURE_CODES } from "../../transcript.js";
import {
  COMMIT_HASH_SCHEMA,
  DELIVERY_PENDING_GUIDANCE,
  proveCallWorkspaceRoot,
} from "./shared.js";
import { isValidRunId } from "../../delivery.js";
import { buildInterruptedRerunNextStep } from "../../application/runNextStep.js";

// ===== run_delivery_reverify (audited unchanged-artifact re-verification) constants =====
// M12-6 Package 3B2a: the Lead invokes ONE audited re-verification of the SAME
// committed artifact when the original verification outcome is not trustworthy
// (tooling invalid / environment contaminated / dependency setup missing).
// Delegates to the existing application service (runDeliveryReverify) which
// re-runs verification commands against the persisted artifact, records a
// durable reverify chain (run.delivery_reverification_requested/outcome), and
// only then can the effective verification status be passed. Workspace-bound +
// destructive (appends durable events, runs commands) but reentrant/crash-safe
// so a retry converges in outcome. NEVER auto-accepts — run_delivery_decide
// still owns the decision.

export const DELIVERY_REVERIFY_ERROR_TEXT = "run_delivery_reverify failed";
// TD-324（83 批 W2）：写面归属拒绝专属固定文案——服务层 Phase 0 以 typed code
// workspace_not_authorized 抛出（先于任何转录追加与验证执行），适配层按 code 折
// 叠。同一原因清单（WORKSPACE_MISMATCH_REASONS_TEXT），结尾写明零副作用并换该
// 运行自己的项目根重试（run_collect 文案的结尾写法）。固定文案，不回显路径或任
// 何动态值。
export const DELIVERY_REVERIFY_WORKSPACE_MISMATCH_TEXT =
  "run_delivery_reverify refused: this run cannot be shown to belong to the workspace given by "
  + `expectedWorkspaceRoot — ${WORKSPACE_MISMATCH_REASONS_TEXT}. `
  + "No verification was run and nothing was appended; retry with the run's own project root.";

export const RUN_DELIVERY_REVERIFY_INPUT = z.object({
  runId: z.string().min(1),
  // Closed-set reverify reason — the exact REVERIFY_REASONS SSOT the
  // application service validates against. Never an arbitrary text field.
  reason: z.enum(REVERIFY_REASONS),
  // Optional explicit attempt: 1 = the first chain (default), 2 = the second
  // and final chance (requires a complete first chain failed with an eligible
  // environment/tooling code; the service refuses anything else).
  attempt: z.number().int().min(1).max(2).optional(),
  // Bounded optional setup commands (bound by the exported SSOT constants).
  setupCommands: z.array(
    z.string().min(1).max(REVERIFY_SETUP_COMMAND_MAX_LENGTH),
  ).max(REVERIFY_SETUP_COMMANDS_LIMIT).optional(),
  // Bounded optional timeout (bound by the exported SSOT constants).
  timeoutMs: z.number().int().min(REVERIFY_TIMEOUT_MS_MIN).max(REVERIFY_TIMEOUT_MS_MAX).optional(),
  // per-call target (proved; the run must belong to it; the default binding
  // is not consulted). 第 135 批：wire 必填。
  expectedWorkspaceRoot: z.string().min(1).max(1024),
}).strict();

export const RUN_DELIVERY_REVERIFY_OUTPUT = z.object({
  // TD-215：status 枚举（同 REPACKAGE——"pending"=超窗续跑，poll run_delivery）。
  status: z.enum(["ok", "pending"]),
  runId: z.string().min(1),
  deliveryCommit: COMMIT_HASH_SCHEMA.optional(),
  // The attempt this call converged on (1 or 2; absent on the pending envelope).
  attempt: z.number().int().min(1).max(2).optional(),
  state: z.enum(["created", "resumed", "idempotent"]).optional(),
  reason: z.enum(REVERIFY_REASONS).optional(),
  verificationStatus: z.enum(["passed", "failed", "unavailable"]).optional(),
  failureCode: z.enum(REVERIFY_FAILURE_CODES).nullable().optional(),
  requested: z.boolean().optional(),
  outcomeRecorded: z.boolean().optional(),
  // C2b：pending 时在场（见 DELIVERY_PENDING_GUIDANCE）；settled 缺席。
  guidance: z.array(z.enum([...DELIVERY_PENDING_GUIDANCE])).optional(),
}).strict();

export const RUN_DELIVERY_REVERIFY_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: true,
  openWorldHint: false,
};

export const RUN_DELIVERY_REVERIFY_DESCRIPTION =
  // 必须保留：SAME committed artifact、一次性 audited 链、reentrant 收敛、
  // decision 归 run_delivery_decide（3B2a-RV-09 禁用词：auto-accept/merge/
  // push/worktree path/stderr）。
  "Re-verify the committed delivery artifact after the original verification outcome was " +
  "invalidated: re-runs the persisted verification commands against " +
  "the SAME committed artifact, records one audited reverify chain, returns the closed-set " +
  "outcome. attempt:2 is the final re-verification after an eligible failed first chain. " +
  "expectedWorkspaceRoot (absolute Git worktree top-level); the " +
  "run must belong to it. Reentrant — retries converge on the same commit. " +
  "The decision stays the Lead's (run_delivery_decide).";

// ===== registerRunDeliveryReverify(ctx)：第 230 批（TD-410）自 src/mcp/server.js 原样搬入的
// 注册块（纯搬迁，行为不变）；ctx 携带 createWaoMcpServer 的局部接线，server.js
// 按原注册顺序调用本函数。 =====
export function registerRunDeliveryReverify(ctx) {
  const {
    register,
    runDir,
    withBoundedWait,
    DELIVERY_BOUNDED_WAIT_MS,
    runDeliveryReverifyFn,
  } = ctx;
  const deliveryReverifyService = runDeliveryReverifyFn ?? runDeliveryReverify;
  // ===== run_delivery_reverify (audited unchanged-artifact re-verification) =====

  register(
    "run_delivery_reverify",
    {
      description: RUN_DELIVERY_REVERIFY_DESCRIPTION,
      inputSchema: RUN_DELIVERY_REVERIFY_INPUT,
      outputSchema: RUN_DELIVERY_REVERIFY_OUTPUT,
      annotations: RUN_DELIVERY_REVERIFY_ANNOTATIONS,
    },
    async ({ runId, reason, attempt, setupCommands, timeoutMs, expectedWorkspaceRoot }) => {
      try {
        // Pre-validate runId before workspace binding or any service call.
        if (!isValidRunId(runId)) {
          return { isError: true, content: [{ type: "text", text: DELIVERY_REVERIFY_ERROR_TEXT }] };
        }
        // the reverify target comes ONLY from this call's
        // expectedWorkspaceRoot (proved canonical Git top-level). The service
        // proves ownership + verifies the unchanged artifact against that
        // root — the default binding is not consulted.
        const target = proveCallWorkspaceRoot(expectedWorkspaceRoot);
        if (target.error) {
          return { isError: true, content: [{ type: "text", text: target.error }] };
        }
        const result = await withBoundedWait(deliveryReverifyService({
          runId,
          runDir,
          reason,
          ...(attempt !== undefined ? { attempt } : {}),
          ...(setupCommands !== undefined ? { setupCommands } : {}),
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
          authorizedWorkspaceRoot: target.proof.root,
        }), { runId, op: "run_delivery_reverify" });
        if (result?.__boundedWaitPending) {
          const pending = RUN_DELIVERY_REVERIFY_OUTPUT.parse({
            status: "pending",
            runId,
            guidance: [...DELIVERY_PENDING_GUIDANCE],
          });
          return {
            content: [{
              type: "text",
              text: `run_delivery_reverify pending: re-verification still running after the bounded wait `
                + `(${Math.round(DELIVERY_BOUNDED_WAIT_MS / 1000)}s). The re-verification continues in this MCP `
                + `server process; if that process is replaced, it stops. Poll `
                + `run_delivery with { runId: "${runId}", waitMs } for the settled outcome (including a late failure). `
                + "Avoid concurrent re-calls while the first is in flight — reentry re-executes verification. "
                // 第 137a 批：同 run_delivery_repackage 的 pending 回执——出路先 MCP 后 CLI。
                // 续修 1（会审 kimi、sol）：CLI 写法要能重跑**同一次尝试**——按本次调用的
                // 实际输入补齐。只给 --reason 时，原调用 attempt: 2 的照抄会按缺省
                // attempt 1 读回第一条链的旧结果。attempt 2 才写（1 是缺省）；显式给了
                // timeoutMs 写那个数；非空 setupCommands 写文件占位（内容就是同一组
                // 命令——命令正文不进回执）；--cwd 只给占位，不回显绝对路径。三个值
                // 都过输入 schema（闭集 / 有界整数），runId 已过 isValidRunId。
                + buildInterruptedRerunNextStep(
                  "run_delivery_reverify",
                  [
                    `wao runs delivery reverify ${runId}`,
                    `--reason ${reason}`,
                    ...(attempt === 2 ? ["--attempt 2"] : []),
                    ...(Array.isArray(setupCommands) && setupCommands.length > 0
                      ? ["--setup-commands-file <FILE>"]
                      : []),
                    ...(timeoutMs !== undefined ? [`--timeout-ms ${timeoutMs}`] : []),
                    "--cwd <expectedWorkspaceRoot>",
                  ].join(" "),
                ),
            }],
            structuredContent: pending,
          };
        }
        // TD-324：withBoundedWait 把服务拒绝按值返回（TD-215 迟拒合同；TD-226 在
        // repackage 面的同款补丁）——先把原始错误原样重抛，让下方 typed 分类看见
        // 本来的 code（归属拒绝），而不是被 "runId mismatch" 掩盖成笼统文案。
        if (result instanceof Error) throw result;
        // Build a NEW payload from the service result — validate every field
        // through closed sets. Any violation throws → fixed safe error with no
        // structuredContent; no command/path/stderr/event/credential is echoed.
        if (result.runId !== runId) throw new Error("runId mismatch");
        const deliveryCommit = COMMIT_HASH_SCHEMA.parse(result.deliveryCommit);
        if (!Number.isInteger(result.attempt) || result.attempt < 1 || result.attempt > 2) {
          throw new Error("bad reverify attempt");
        }
        if (!["created", "resumed", "idempotent"].includes(result.state)) {
          throw new Error("bad reverify state");
        }
        if (!REVERIFY_REASONS.includes(result.reason)) throw new Error("bad reverify reason");
        if (!["passed", "failed", "unavailable"].includes(result.verificationStatus)) {
          throw new Error("bad verificationStatus");
        }
        if (result.failureCode !== null && result.failureCode !== undefined
            && !REVERIFY_FAILURE_CODES.includes(result.failureCode)) {
          throw new Error("bad failureCode");
        }
        const failureCode = result.failureCode ?? null;
        if (typeof result.requested !== "boolean") throw new Error("requested not boolean");
        if (typeof result.outcomeRecorded !== "boolean") throw new Error("outcomeRecorded not boolean");
        const payload = {
          runId,
          deliveryCommit,
          attempt: result.attempt,
          state: result.state,
          reason: result.reason,
          verificationStatus: result.verificationStatus,
          failureCode,
          requested: result.requested,
          outcomeRecorded: result.outcomeRecorded,
        };
        const parsed = RUN_DELIVERY_REVERIFY_OUTPUT.parse({ ...payload, status: "ok" });
        return {
          content: [{ type: "text", text: JSON.stringify(parsed) }],
          structuredContent: parsed,
        };
      } catch (e) {
        // TD-324（83 批 W2）：归属拒绝专属固定文案——服务层 Phase 0 的 typed code
        // （先于任何转录追加与验证执行，零副作用），不再折叠成笼统 failed。
        if (e?.code === "workspace_not_authorized") {
          return {
            isError: true,
            content: [{ type: "text", text: DELIVERY_REVERIFY_WORKSPACE_MISMATCH_TEXT }],
          };
        }
        return {
          isError: true,
          content: [{ type: "text", text: DELIVERY_REVERIFY_ERROR_TEXT }],
        };
      }
    },
  );
}
