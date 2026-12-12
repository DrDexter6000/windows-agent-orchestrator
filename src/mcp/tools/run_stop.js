// src/mcp/tools/run_stop.js
//
// TD-410（第 229 批）：run_stop（workspace-bound 破坏性停止）的输入/输出 schema 与固定文案。从 src/mcp/server.js 原样拆出（纯搬迁，
// 行为不变）；server.js 经 import 使用，导出面不变。

import { z } from "zod";
import { WORKSPACE_MISMATCH_REASONS_TEXT } from "../../application/runWorkspaceOwnership.js";
import {
  STOP_REASON_MIN_LEN,
  STOP_REASON_MAX_LEN,
  STOP_OBSERVATION_MAX_AGE_SECONDS,
  stopRun,
} from "../../application/runStop.js";
import { RUN_STATES } from "../../transcript.js";
import { isValidRunId } from "../../delivery.js";
import { proveCallWorkspaceRoot, LANES_MERGE_UNAVAILABLE_TEXT } from "./shared.js";

// ===== run_stop (workspace-bound destructive) constants =====

export const RUN_STOP_ERROR_TEXT = "run_stop failed";
// TD-324（83 批 W2）：写面归属拒绝专属固定文案——服务层以 authorized:false 结果
// 形态回报（唯一成因就是归属核验，先于任何终态认领/事件追加/击杀），适配层据此
// 给专属文案。同一原因清单（WORKSPACE_MISMATCH_REASONS_TEXT），结尾写明零副作
// 用并换该运行自己的项目根重试（run_collect 文案的结尾写法）。固定文案，不回显
// 路径或任何动态值。
export const RUN_STOP_WORKSPACE_MISMATCH_TEXT =
  "run_stop refused: this run cannot be shown to belong to the workspace given by "
  + `expectedWorkspaceRoot — ${WORKSPACE_MISMATCH_REASONS_TEXT}. `
  + "Nothing was stopped and no stop event was appended; retry with the run's own project root.";

// 决定 0069（Owner 2026-10-13）：中止前必须先探明 worker 的最新状态并说明理由。
// reason = 为什么要停；observedSeq = run_activity 最新一条的 seq（没有条目填 0）。
export const RUN_STOP_INPUT = z.object({
  runId: z.string().min(1),
  // 第 165 批：续派时这句理由会进入 worker 的提示（事实前缀）。
  reason: z.string().min(STOP_REASON_MIN_LEN).max(STOP_REASON_MAX_LEN).describe(
    "Why to stop (recorded in run.stop_requested). When this stop is followed by a continuation, this sentence appears in the worker's prompt.",
  ),
  observedSeq: z.number().int().nonnegative(),
  // per-call target (proved; the run must belong to it; the default binding
  // is not consulted). 第 135 批：wire 必填。
  expectedWorkspaceRoot: z.string().min(1).max(1024),
}).strict();

export const RUN_STOP_OUTPUT = z.object({
  runId: z.string(),
  terminalAccepted: z.boolean(),
  terminalState: z.enum(RUN_STATES),
  sideEffectAttempted: z.boolean(),
  stopVerified: z.boolean().nullable(),
});

// 固定文案（不含转录内容、不含理由原文）。reason_required / observation_required
// 由入参 schema 先行拦下，这里的两条是 schema 判不了的。
export const RUN_STOP_PRECONDITION_TEXT = Object.freeze({
  observation_unknown:
    "run_stop rejected, no side effect: observedSeq is not a position in this run's transcript. "
    + "Read run_activity and pass the seq of its newest entry (0 if it lists none).",
  observation_stale:
    "run_stop rejected, no side effect: the worker produced events after your observation more than "
    + `${STOP_OBSERVATION_MAX_AGE_SECONDS / 60} minutes ago. Re-read run_activity, decide again, and pass the seq of its newest entry.`,
  target_changed:
    "run_stop rejected, no side effect: after the position you observed, this run gained a resume claim or a "
    + "replay, so the stop target may already be a process you have not looked at. Re-read run_activity, "
    + "decide again, and pass the seq of its newest entry.",
  reason_required: "run_stop rejected, no side effect: reason is required.",
  observation_required: "run_stop rejected, no side effect: observedSeq is required.",
});

// TD-377：锁内目标校验拒绝（服务层 targetChangedUnderLock）的固定文案。与上面的
// 前置拒绝分开——快照读取时还新鲜，是认领前锁内读到了并发写入；拒绝审计已落盘，
// 但仍没有认领终态、没有击杀。不回显 runId/路径/转录内容。
export const RUN_STOP_TARGET_CHANGED_UNDER_LOCK_TEXT =
  "run_stop not executed: after the position you observed, this run gained a resume claim or a replay, so the "
  + "stop target may have changed. A rejection audit (run.state_change_rejected) was appended to the run's "
  + "transcript; no terminal state was claimed and nothing was killed. Re-read run_activity, decide again, and "
  + "pass the seq of its newest entry.";

export const RUN_STOP_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: false,
};

export const RUN_STOP_DESCRIPTION =
  // 必须保留（决定 0069 + M12-10-G 钉）：先读 run_activity、observedSeq/reason
  // 协议、观察过时即拒、"10 分钟内有生命体征不建议中止"、destructive、
  // first-terminal-wins。
  "Stop a run owned by this call's project (Lead-triggered). expectedWorkspaceRoot " +
  "(absolute Git worktree top-level); the run must belong to it, not to the " +
  "default binding. " +
  "Read run_activity first; pass observedSeq (its newest entry's seq; 0 if none) and " +
  "reason (why stop) — both " +
  `recorded; worker events after observedSeq older than ${STOP_OBSERVATION_MAX_AGE_SECONDS / 60} min ` +
  "reject the call, no side effect. Advice: do not stop within 10 min of a vital sign " +
  "(any worker event) without a specific reason. first-terminal-wins: the first caller " +
  "claims terminal 'aborted' and runs the destructive side effect (kill/abort); " +
  "concurrent/late callers rejected, zero side effects. Not idempotent; " +
  "after terminal a passing call writes only a rejection audit fact.";

// ===== registerRunStop(ctx)：第 230 批（TD-410）自 src/mcp/server.js 原样搬入的
// 注册块（纯搬迁，行为不变）；ctx 携带 createWaoMcpServer 的局部接线，server.js
// 按原注册顺序调用本函数。 =====
export function registerRunStop(ctx) {
  const {
    register,
    runDir,
    resolveUserEnv,
    serverLanesDoc,
    readRegistryOfRequest,
    stopRunFn,
  } = ctx;
  const stopService = stopRunFn ?? stopRun;
  // ===== run_stop (workspace-bound destructive) =====

  register(
    "run_stop",
    {
      description: RUN_STOP_DESCRIPTION,
      inputSchema: RUN_STOP_INPUT,
      outputSchema: RUN_STOP_OUTPUT,
      annotations: RUN_STOP_ANNOTATIONS,
    },
    async ({ runId, reason, observedSeq, expectedWorkspaceRoot }) => {
      try {
        // FIX-A: validate runId before calling service — prevents path escape
        // at the MCP layer so the service is never invoked for malicious runIds.
        if (!isValidRunId(runId)) {
          return {
            isError: true,
            content: [{ type: "text", text: RUN_STOP_ERROR_TEXT }],
          };
        }
        // the stop target comes ONLY from this call's
        // expectedWorkspaceRoot (proved canonical Git top-level). stopRun
        // verifies the run's ownership against this root — the default binding
        // is not consulted.
        const target = proveCallWorkspaceRoot(expectedWorkspaceRoot);
        if (target.error) {
          return {
            isError: true,
            content: [{ type: "text", text: target.error }],
          };
        }
        // 本次请求的注册表句柄：入口合成一次——服务端中止需要鉴权的后端取派发该
        // 运行的 agent（生效条目）。停止目标解析不出来时服务不认领终态，下面的
        // payload 如实回显 terminalAccepted:false / sideEffectAttempted:false。
        const registryAttempt = await readRegistryOfRequest(serverLanesDoc());
        const result = await stopService({
          runId,
          runDir,
          // b158a：停止目标的后端身份取生效条目（私有去四轴后 raw 无 backend）。
          registry: registryAttempt.registry,
          authorizedWorkspaceRoot: target.proof.root,
          justification: { reason, observedSeq },
          // 停止目标的 token 与派发走同一个 user-env 读取器。
          deps: { userEnvReader: resolveUserEnv },
        });
        // Build safe output payload — use the request runId, not service return.
        // TD-324（83 批 W2）：authorized:false 的唯一成因是归属核验（服务在任何
        // 终态认领/事件追加/击杀之前 fail-closed）——归属拒绝专属固定文案，不再
        // 折叠成笼统 failed；固定文案，不回显归属细节。
        if (result.authorized === false) {
          return {
            isError: true,
            content: [{ type: "text", text: RUN_STOP_WORKSPACE_MISMATCH_TEXT }],
          };
        }
        // 决定 0069：理由 / 观察位置不满足——固定文案的拒绝，零副作用。
        if (result.preconditionFailed) {
          return {
            isError: true,
            content: [{
              type: "text",
              text: RUN_STOP_PRECONDITION_TEXT[result.preconditionFailed] ?? RUN_STOP_PRECONDITION_TEXT.observation_unknown,
            }],
          };
        }
        // TD-377：锁内目标校验拒绝——零终态认领、零击杀，但拒绝审计已落盘；
        // 与上面的前置拒绝分开给固定文案。
        if (result.targetChangedUnderLock) {
          return {
            isError: true,
            content: [{ type: "text", text: RUN_STOP_TARGET_CHANGED_UNDER_LOCK_TEXT }],
          };
        }
        // b158a 修复一：车道表不可用导致停止目标解析不出——固定文案写原因码并
        // 指向 config/lanes.json（不回显表里的值），不折成通用 JSON 回执。
        if (result.outcome === "stop_route_unavailable"
          && typeof result.routeError === "string"
          && result.routeError.includes("lanes_merge_unavailable")) {
          return {
            isError: true,
            content: [{ type: "text", text: LANES_MERGE_UNAVAILABLE_TEXT }],
          };
        }
        const payload = {
          runId,
          terminalAccepted: result.terminalAccepted,
          terminalState: result.terminalState,
          sideEffectAttempted: result.sideEffectAttempted,
          stopVerified: result.stopVerified ?? null,
        };
        RUN_STOP_OUTPUT.parse(payload);
        return {
          content: [{ type: "text", text: JSON.stringify(payload) }],
          structuredContent: payload,
        };
      } catch {
        return {
          isError: true,
          content: [{ type: "text", text: RUN_STOP_ERROR_TEXT }],
        };
      }
    },
  );
}
