// src/mcp/tools/run_delivery_decide.js
//
// TD-410（第 229 批）：run_delivery_decide（持久 Lead 决策）的输入/输出 schema 与固定文案。从 src/mcp/server.js 原样拆出（纯搬迁，
// 行为不变）；server.js 经 import 使用，导出面不变。

import { z } from "zod";
import { WORKSPACE_MISMATCH_REASONS_TEXT } from "../../application/runWorkspaceOwnership.js";
import {
  DELIVERY_DECISION_REJECTION_CODES,
  classifyDeliveryDecisionRejection,
  ACCEPT_VERIFICATION_FAILED_HINT,
  decideRunDelivery,
} from "../../application/runDelivery.js";
import { COMMIT_HASH_SCHEMA, proveCallWorkspaceRoot } from "./shared.js";
import { makeAcceptedSessionRelease } from "../../application/upstreamSessionRelease.js";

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

// ===== registerRunDeliveryDecide(ctx)：第 230 批（TD-410）自 src/mcp/server.js 原样搬入的
// 注册块（纯搬迁，行为不变）；ctx 携带 createWaoMcpServer 的局部接线，server.js
// 按原注册顺序调用本函数。 =====
export function registerRunDeliveryDecide(ctx) {
  const {
    register,
    registryPath,
    runDir,
    serverLanesDoc,
    decideRunDeliveryFn,
  } = ctx;
  const deliveryDecideService = decideRunDeliveryFn ?? decideRunDelivery;
  register(
    "run_delivery_decide",
    {
      description: RUN_DELIVERY_DECIDE_DESCRIPTION,
      inputSchema: RUN_DELIVERY_DECIDE_INPUT,
      outputSchema: RUN_DELIVERY_DECIDE_OUTPUT,
      annotations: RUN_DELIVERY_DECIDE_ANNOTATIONS,
    },
    async ({ runId, decision, reason, expectedWorkspaceRoot }) => {
      // the decision durably writes the run's transcript, so the
      // target comes ONLY from this call's expectedWorkspaceRoot. The service
      // verifies run ownership against that root (fail closed before the
      // locked append); the default binding is not consulted. A missing or
      // unprovable target refuses before any service call.
      const target = proveCallWorkspaceRoot(expectedWorkspaceRoot);
      if (target.error) {
        return { isError: true, content: [{ type: "text", text: target.error }] };
      }
      try {
        // TD-250（A1b，决定 0056）：accepted 落盘后 best-effort 释放线系上游会话
        //（kimi-web 首个能力声明者；能力门/事件合同在 makeAcceptedSessionRelease）。
        const result = await deliveryDecideService({
          runId,
          runDir,
          decision,
          reason,
          authorizedWorkspaceRoot: target.proof.root,
          sessionRelease: makeAcceptedSessionRelease({ registryPath, lanesMergeDoc: serverLanesDoc() }),
        });
        // Strict validation: every scalar must pass closed-set checks.
        // Malformed service result → throw → fixed safe error.
        if (typeof result.accepted !== "boolean") throw new Error("accepted not boolean");
        let payload;
        if (result.accepted) {
          const deliveryCommit = COMMIT_HASH_SCHEMA.parse(result.event?.deliveryCommit);
          payload = {
            runId,
            decisionAccepted: true,
            deliveryCommit,
            acceptanceStatus: decision,
            existingStatus: null,
            rejectionReason: null,
          };
        } else {
          const existingStatus = result.existing?.status;
          if (existingStatus !== "accepted" && existingStatus !== "rejected") throw new Error("bad existing status");
          const deliveryCommit = COMMIT_HASH_SCHEMA.parse(result.existing?.deliveryCommit);
          // First durable decision wins: the loser is a normal outcome with the
          // closed-set already_decided reason — never an error.
          payload = {
            runId,
            decisionAccepted: false,
            deliveryCommit,
            acceptanceStatus: existingStatus,
            existingStatus,
            rejectionReason: "already_decided",
          };
        }
        RUN_DELIVERY_DECIDE_OUTPUT.parse(payload);
        return {
          content: [{ type: "text", text: JSON.stringify(payload) }],
          structuredContent: payload,
        };
      } catch (err) {
        // Ownership refusal: the target is proved, but the run belongs to a
        // different project. Fixed text naming the cause — nothing was written
        // and no session was released (the verifier runs before both).
        if (err?.code === "workspace_not_authorized") {
          return {
            isError: true,
            content: [{ type: "text", text: DELIVERY_DECIDE_WORKSPACE_MISMATCH_TEXT }],
          };
        }
        // M12-6 Package 3B2a: EXPECTED policy rejections are structured outcomes
        // with the closed-set rejectionReason (single application authority) —
        // no raw gate text, no validator message, no path/event leak. Only
        // unexpected/internal exceptions stay the fixed safe MCP error.
        const rejectionReason = classifyDeliveryDecisionRejection(err);
        if (rejectionReason) {
          const payload = {
            runId,
            decisionAccepted: false,
            deliveryCommit: null,
            acceptanceStatus: null,
            existingStatus: null,
            rejectionReason,
          };
          RUN_DELIVERY_DECIDE_OUTPUT.parse(payload);
          // B92：accept 被 verification_failed 拒时追加第二个 text 项放固定提示
          //（指向验证失败采纳协议——已带自己的修正合入内容的登记出口）。续修 3：
          // 只在**有效**验证状态实际是 failed 时附提示（错误对象携带 transcript
          // 判定门附上的 effectiveVerificationStatus）——pending（验证还在跑，该
          // 等）与 unavailable 不把 Lead 引去手工采纳。第一个 text 项与
          // structuredContent 逐字不变；别的拒因与 reject 决策不带。
          const hint = rejectionReason === "verification_failed"
            && decision === "accepted"
            && err?.effectiveVerificationStatus === "failed"
            ? ACCEPT_VERIFICATION_FAILED_HINT
            : null;
          return {
            content: [
              { type: "text", text: JSON.stringify(payload) },
              ...(hint !== null ? [{ type: "text", text: hint }] : []),
            ],
            structuredContent: payload,
          };
        }
        return {
          isError: true,
          content: [{ type: "text", text: DELIVERY_DECIDE_ERROR_TEXT }],
        };
      }
    },
  );
}
