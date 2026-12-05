// src/mcp/tools/run_delivery_decide.js
//
// TD-410（第 229 批）：run_delivery_decide（持久 Lead 决策）的输入/输出 schema 与固定文案。从 src/mcp/server.js 原样拆出（纯搬迁，
// 行为不变）；server.js 经 import 使用，导出面不变。

import { z } from "zod";
import { WORKSPACE_MISMATCH_REASONS_TEXT } from "../../application/runWorkspaceOwnership.js";
import { DELIVERY_DECISION_REJECTION_CODES } from "../../application/runDelivery.js";
import { COMMIT_HASH_SCHEMA } from "./shared.js";

// ===== run_delivery_decide (durable decision) constants =====

export const DELIVERY_DECIDE_ERROR_TEXT = "run_delivery_decide failed";
// 归属拒绝专属固定文案（同 run_collect）：目标证明通过但 run 不属于它——核验在
// 锁内追加与会话释放之前 fail-closed（零写入、零释放）。固定文案，不回显绝对路径。
// TD-324（83 批 W2）：原因清单补全为 ownership SSOT 的六类（清单本体由
// WORKSPACE_MISMATCH_REASONS_TEXT 单一持有）；结尾"零决策、零释放、换根重试"
// 的说法不变。
export const DELIVERY_DECIDE_WORKSPACE_MISMATCH_TEXT =
  "run_delivery_decide refused: this run does not belong to the project given by "
  + `expectedWorkspaceRoot — ${WORKSPACE_MISMATCH_REASONS_TEXT}. `
  + "No decision and no session release happened; retry with the run's own project root.";

export const RUN_DELIVERY_DECIDE_INPUT = z.object({
  runId: z.string().min(1),
  decision: z.enum(["accepted", "rejected"]),
  reason: z.string().trim().min(1).max(2000),
  // per-call target (proved — the decision durably writes the transcript).
  // The run must belong to it; the session binding is not consulted.
  // 第 135 批：wire 必填。
  expectedWorkspaceRoot: z.string().min(1).max(1024),
}).strict();

// M12-6 Package 3B2a: EXPECTED policy rejections (verification not passed,
// terminal not eligible, malformed/unavailable delivery facts, already-decided
// first-wins) are normal structured outcomes with a CLOSED-SET rejectionReason
// (the shared application-level authority, DELIVERY_DECISION_REJECTION_CODES) —
// never MCP isError. deliveryCommit/acceptanceStatus are nullable because a
// rejected decision records nothing and may have no delivery artifact. The
// strict object means NO unknown keys (reason text, raw validator messages,
// paths) can ever be spliced into the payload.
export const RUN_DELIVERY_DECIDE_OUTPUT = z.object({
  runId: z.string().min(1),
  decisionAccepted: z.boolean(),
  deliveryCommit: COMMIT_HASH_SCHEMA.nullable(),
  acceptanceStatus: z.enum(["accepted", "rejected"]).nullable(),
  existingStatus: z.enum(["accepted", "rejected"]).nullable(),
  rejectionReason: z.enum(DELIVERY_DECISION_REJECTION_CODES).nullable(),
}).strict();

export const RUN_DELIVERY_DECIDE_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: true,
  openWorldHint: false,
};

export const RUN_DELIVERY_DECIDE_DESCRIPTION =
  // 必须保留：first decision wins（M12-10-G 钉 /first/）；expected-policy 拒绝
  // 走正常回执 + 闭集 rejectionReason；never decides（M9-6B-11 禁用词）。
  "Record a Lead decision on a delivery. " +
  "expectedWorkspaceRoot (absolute Git worktree top-level); the run must " +
  "belong to it. First durable decision wins. Expected-policy rejections return a " +
  "normal outcome with a closed-set rejectionReason; another project's run and " +
  "unexpected internal failures are errors. Never decides correctness automatically; " +
  "returns no decision reason or delivery details.";
