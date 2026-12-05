// src/mcp/tools/run_delivery_repackage.js
//
// TD-410（第 229 批）：run_delivery_repackage（model-free 重封装）的输入/输出 schema 与固定文案。从 src/mcp/server.js 原样拆出（纯搬迁，
// 行为不变）；server.js 经 import 使用，导出面不变。

import { z } from "zod";
import {
  REPACKAGE_ALLOWED_PATHS_LIMIT,
  REPACKAGE_ALLOWED_PATH_MAX_LEN,
  REPACKAGE_REJECTION_CODES,
} from "../../application/runDeliveryRepackage.js";
import {
  COMMIT_HASH_SCHEMA,
  RECOVERY_CANDIDATE_KIND_SCHEMA,
  DELIVERY_PENDING_GUIDANCE,
} from "./shared.js";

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
