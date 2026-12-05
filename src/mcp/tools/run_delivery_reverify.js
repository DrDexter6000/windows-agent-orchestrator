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
} from "../../application/runDeliveryReverify.js";
import { REVERIFY_FAILURE_CODES } from "../../transcript.js";
import {
  COMMIT_HASH_SCHEMA,
  DELIVERY_PENDING_GUIDANCE,
} from "./shared.js";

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
