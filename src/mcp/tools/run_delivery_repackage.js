// src/mcp/tools/run_delivery_repackage.js
//
// TD-410（第 229 批）：run_delivery_repackage（model-free 重封装）的输入/输出 schema 与固定文案。从 src/mcp/server.js 原样拆出（纯搬迁，
// 行为不变）；server.js 经 import 使用，导出面不变。

import { z } from "zod";
import {
  REPACKAGE_ALLOWED_PATHS_LIMIT,
  REPACKAGE_ALLOWED_PATH_MAX_LEN,
  REPACKAGE_REJECTION_CODES,
  runDeliveryRepackage,
  classifyRepackageRejection,
} from "../../application/runDeliveryRepackage.js";
import {
  COMMIT_HASH_SCHEMA,
  RECOVERY_CANDIDATE_KIND_SCHEMA,
  DELIVERY_PENDING_GUIDANCE,
  proveCallWorkspaceRoot,
} from "./shared.js";
import { isValidRunId } from "../../delivery.js";
import { buildInterruptedRerunNextStep } from "../../application/runNextStep.js";
import { RECOVERY_CANDIDATE_KINDS } from "../../transcript.js";

// ===== run_delivery_repackage (model-free repackage) constants =====
// M12-1S2: when a delivery run terminally failed with packaging code
// disallowed_path, the Lead passes { runId, allowedPaths } and WAO re-packages by
// REUSING the original run's persisted worktree/base/verification config — no
// model, no worker resume, no path inference, no verification override, no auto
// accept/reject. The Lead's allowedPaths is the ONLY scope authority. Produces an
// auditable DeliveryRef with a recovery provenance; the original terminal failed
// is NOT rewritten. Workspace-bound + destructive (moves a branch, appends
// transcript events) but reentrant/crash-safe so idempotent in outcome.

export const DELIVERY_REPACKAGE_ERROR_TEXT = "run_delivery_repackage failed";

export const RUN_DELIVERY_REPACKAGE_INPUT = z.object({
  runId: z.string().min(1),
  // 条数与单条长度上限取应用层导出的常量——CLI `runs delivery repackage
  // --allowed-path` 用同一组（第 137a 批；数值不变）。
  allowedPaths: z.array(z.string().min(1).max(REPACKAGE_ALLOWED_PATH_MAX_LEN)).min(1).max(REPACKAGE_ALLOWED_PATHS_LIMIT),
  // per-call target (proved; the run must belong to it; the default binding
  // is not consulted). 第 135 批：wire 必填。
  expectedWorkspaceRoot: z.string().min(1).max(1024),
}).strict();

export const RUN_DELIVERY_REPACKAGE_OUTPUT = z.object({
  // TD-215：status 枚举——"ok"=同步完成（成功载荷，或 TD-226 闭集拒绝——此时仅
  // rejectionReason 非空，可选交付字段缺席）；"pending"=有界等待超窗（验证在服务
  // 进程继续，其余字段缺席，poll run_delivery）。
  status: z.enum(["ok", "pending"]),
  runId: z.string().min(1),
  deliveryCommit: COMMIT_HASH_SCHEMA.optional(),
  verificationStatus: z.enum(["passed", "failed", "unavailable"]).optional(),
  source: z.enum(["packaged", "recovered"]).optional(),
  recoveryKind: RECOVERY_CANDIDATE_KIND_SCHEMA.optional(),
  created: z.boolean().optional(),
  // TD-226：expected-policy 拒绝的闭集拒绝码（应用层 REPACKAGE_REJECTION_CODES
  // SSOT 的 zod 枚举镜像——数组即权威，绝不手抄第二份清单）；成功/pending 恒 null。
  rejectionReason: z.enum(REPACKAGE_REJECTION_CODES).nullable(),
  // C2b：pending 时在场（见 DELIVERY_PENDING_GUIDANCE）；settled 缺席。
  guidance: z.array(z.enum([...DELIVERY_PENDING_GUIDANCE])).optional(),
}).strict();

export const RUN_DELIVERY_REPACKAGE_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: true,
  openWorldHint: false,
};

export const RUN_DELIVERY_REPACKAGE_DESCRIPTION =
  // 必须保留：三种恢复资格 / 零模型零推断 / allowedPaths 唯一范围权威 /
  // recovery≠acceptance / decide 归属。
  "Re-package a retained delivery candidate after disallowed_path, verified-quiet backend " +
  "failure, or process_missing (runner provably gone; settles the run failed, " +
  "first-terminal-wins), reusing the original worktree/base/verification " +
  "config — no model, no resume, no path inference, no verification override. " +
  "expectedWorkspaceRoot (absolute Git worktree top-level); the run must " +
  "belong to it. allowedPaths " +
  "must cover the original scope and every actual changed path (sole scope authority); " +
  "recovery provenance is recorded, never semantic acceptance — run_delivery_decide owns " +
  "accept/reject. Reentrant and crash-safe: one terminal fact, one commit, one outcome.";

// ===== registerRunDeliveryRepackage(ctx)：第 230 批（TD-410）自 src/mcp/server.js 原样搬入的
// 注册块（纯搬迁，行为不变）；ctx 携带 createWaoMcpServer 的局部接线，server.js
// 按原注册顺序调用本函数。 =====
export function registerRunDeliveryRepackage(ctx) {
  const {
    register,
    runDir,
    withBoundedWait,
    DELIVERY_BOUNDED_WAIT_MS,
    getRunDeliveryRepackageFn,
  } = ctx;
  const deliveryRepackageService = getRunDeliveryRepackageFn ?? runDeliveryRepackage;
  // ===== run_delivery_repackage (model-free repackage, workspace-bound destructive) =====
  // M12-1S2: re-package a retained disallowed_path failure using the original
  // run's persisted worktree/base/verification config. The service output is
  // UNTRUSTED — the handler builds a NEW validated, bounded payload (no
  // worktreePath / commands / stderr / reason leak) and collapses any violation
  // to the fixed error with no structuredContent.

  register(
    "run_delivery_repackage",
    {
      description: RUN_DELIVERY_REPACKAGE_DESCRIPTION,
      inputSchema: RUN_DELIVERY_REPACKAGE_INPUT,
      outputSchema: RUN_DELIVERY_REPACKAGE_OUTPUT,
      annotations: RUN_DELIVERY_REPACKAGE_ANNOTATIONS,
    },
    async ({ runId, allowedPaths, expectedWorkspaceRoot }) => {
      try {
        // Pre-validate runId before workspace binding or any service call.
        if (!isValidRunId(runId)) {
          return { isError: true, content: [{ type: "text", text: DELIVERY_REPACKAGE_ERROR_TEXT }] };
        }
        // the repackage target comes ONLY from this call's
        // expectedWorkspaceRoot (proved canonical Git top-level). The service
        // proves ownership + reuses the persisted linked worktree against
        // that root — the default binding is not consulted.
        const target = proveCallWorkspaceRoot(expectedWorkspaceRoot);
        if (target.error) {
          return { isError: true, content: [{ type: "text", text: target.error }] };
        }
        const result = await withBoundedWait(deliveryRepackageService({
          runId,
          runDir,
          allowedPaths,
          authorizedWorkspaceRoot: target.proof.root,
        }), { runId, op: "run_delivery_repackage" });
        if (result?.__boundedWaitPending) {
          const pending = RUN_DELIVERY_REPACKAGE_OUTPUT.parse({
            status: "pending",
            runId,
            rejectionReason: null,
            guidance: [...DELIVERY_PENDING_GUIDANCE],
          });
          return {
            content: [{
              type: "text",
              text: `run_delivery_repackage pending: still packaging or verifying after the bounded wait `
                + `(${Math.round(DELIVERY_BOUNDED_WAIT_MS / 1000)}s). The verification runs in this MCP `
                + "server process; if that process is replaced, the verification stops. wao runs wait "
                + `${runId} --until-settled can then exit with reason verifier_gone once it proves the verifier `
                + "gone (the transcript must have been quiet for 15 minutes); calling run_delivery_repackage "
                + "again with the same input then runs the verification again without creating a second "
                + "commit. Poll run_delivery with "
                + `{ runId: "${runId}", waitMs } for the settled outcome (including a late failure). `
                + "Do NOT blind-retry while a run is in flight — reentry re-executes verification side effects. "
                // 第 137a 批：服务进程被换掉后的出路——先 MCP 写法，后 CLI 写法（宿主有
                // 后台命令行时用；CLI 进程不受单次调用时限、不随 MCP 服务重启中断）。
                // 只补这一句（它自带上限）；上面原有文字一字不动。输出 schema 不变。
                // 续修 1：带 --cwd <expectedWorkspaceRoot> 占位——Lead 从主检出照抄、
                // 交付属于另一棵工作树时，没有它会被归属门拒绝；不回显绝对路径。
                + buildInterruptedRerunNextStep(
                  "run_delivery_repackage",
                  `wao runs delivery repackage ${runId} --allowed-path <path>... --cwd <expectedWorkspaceRoot>`,
                ),
            }],
            structuredContent: pending,
          };
        }
        // TD-226: withBoundedWait RESOLVES a service rejection as a VALUE (the
        // raw error object — TD-215 late-rejection contract). Re-throw it
        // verbatim BEFORE the field validation below, so the typed
        // classification in the catch sees the ORIGINAL error — otherwise a
        // RepackageRejectionError would be masked by a plain "runId mismatch"
        // Error and collapse to the bare fixed text (the TD-226 incident shape).
        if (result instanceof Error) throw result;
        // Build a NEW payload from the service result — validate every field.
        // Any violation throws → fixed error with no structuredContent.
        if (result.runId !== runId) throw new Error("runId mismatch");
        const deliveryCommit = COMMIT_HASH_SCHEMA.parse(result.deliveryCommit);
        if (!["passed", "failed", "unavailable"].includes(result.verificationStatus)) {
          throw new Error("bad verificationStatus");
        }
        if (!["packaged", "recovered"].includes(result.source)) throw new Error("bad source");
        if (!RECOVERY_CANDIDATE_KINDS.includes(result.recoveryKind)) {
          throw new Error("bad recoveryKind");
        }
        if (typeof result.created !== "boolean") throw new Error("created not boolean");
        const payload = {
          runId,
          deliveryCommit,
          verificationStatus: result.verificationStatus,
          source: result.source,
          recoveryKind: result.recoveryKind,
          created: result.created,
          rejectionReason: null,
        };
        const parsed = RUN_DELIVERY_REPACKAGE_OUTPUT.parse({ ...payload, status: "ok" });
        return {
          content: [{ type: "text", text: JSON.stringify(parsed) }],
          structuredContent: parsed,
        };
      } catch (err) {
        // TD-226（镜像 run_delivery_decide 的 M12-9 纪律）：expected-policy 拒绝是
        // 正常结构化结果——typed 闭集码 → status:"ok" + rejectionReason，可选交付
        // 字段缺席；无原始 gate 文本、无 validator 消息、无 path/event 泄漏。服务层
        // 已为此追加一条有界 run.delivery_repackage_rejected 审计事件
        //（workspace_not_authorized 不落——不在别人的转录里写）。只有非 typed
        // 的意外异常保留 DELIVERY_REPACKAGE_ERROR_TEXT 塌缩。
        const rejectionReason = classifyRepackageRejection(err);
        if (rejectionReason) {
          const parsed = RUN_DELIVERY_REPACKAGE_OUTPUT.parse({
            status: "ok",
            runId,
            rejectionReason,
          });
          return {
            content: [{ type: "text", text: JSON.stringify(parsed) }],
            structuredContent: parsed,
          };
        }
        return {
          isError: true,
          content: [{ type: "text", text: DELIVERY_REPACKAGE_ERROR_TEXT }],
        };
      }
    },
  );
}
