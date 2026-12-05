// src/mcp/tools/run_diagnose.js
//
// TD-410（第 229 批）：run_diagnose（只读安全诊断）的输入/输出 schema 与固定文案。从 src/mcp/server.js 原样拆出（纯搬迁，
// 行为不变）；server.js 经 import 使用，导出面不变。

import { z } from "zod";
import {
  DIAGNOSIS_CATEGORIES,
  DIAGNOSIS_CODES,
  ISOLATION_DESTINATIONS,
  ISOLATION_DISPLAY_PATH_MAX_CHARS,
  ISOLATION_VIOLATION_REASONS,
} from "../../diagnosis.js";
import {
  boundWorkspaceMismatchText,
  AVAILABLE_DRILLDOWNS,
  SEMANTIC_NOTES,
} from "./shared.js";

export const DIAGNOSE_WORKSPACE_MISMATCH_TEXT = boundWorkspaceMismatchText("run_diagnose");
// ===== run_diagnose safe projection constants =====

export const DIAGNOSE_ERROR_TEXT = "run_diagnose failed";
export const DIAGNOSE_MAX_SIGNALS = 8;
export const DIAGNOSE_MAX_TYPE_CHARS = 64;

// Exact set of event types that diagnoseFailure evidence can legitimately
// produce. Only these pass through the MCP projection verbatim; everything
// else — including paths, commands, control chars, and pure-ASCII
// secret-shaped strings — maps to "unknown". This is a closed set, not a
// character-class filter, so no attacker-controlled string can sneak through
// by being purely alphanumeric.
export const SAFE_DIAGNOSIS_EVENT_TYPES = new Set([
  "run.stop_requested",
  "run.aborted",
  "run.state_change",
  "run.error",
  "run.timed_out",
  "scorecard.checked",
  "run.evidence_audit",
  "run.isolation_violation",
  "run.event",
]);

export const RUN_DIAGNOSE_INPUT = z.object({
  runId: z.string().min(1),
  // 批 119（A4）：可选调用目标——给了就证明并核验归属；不给保持按 runId 直读。
  expectedWorkspaceRoot: z.string().min(1).max(1024).optional(),
}).strict();

// Category enum from the diagnosis SSOT — no second hand-maintained list.
const DIAGNOSIS_CATEGORY_ENUM = z.enum(DIAGNOSIS_CATEGORIES);

// 第 141b 批：隔离违规的机读事实（TD-373 的 MCP 面）。每个字段都是读侧不可信文本
// 的清理结果（projectIsolationViolation 是唯一的清理处，边界与服务各过一次）：
// reason / destination 是 diagnosis.js 闭集的 enum，四个路径字段以共用的
// ISOLATION_DISPLAY_PATH_MAX_CHARS 为上界。对象与每个字段都可选——历史转录没有这些
// 字段，写入侧也只在对应原因下记录。四个路径字段各自内联：复用同一个 zod 实例会让
// SDK 把后三个写成 $ref，既更长、也不是每个宿主都解析。
const RUN_DIAGNOSE_ISOLATION_VIOLATION = z.object({
  reason: z.enum([...ISOLATION_VIOLATION_REASONS]).optional(),
  destination: z.enum([...ISOLATION_DESTINATIONS]).optional(),
  reportedPath: z.string().max(ISOLATION_DISPLAY_PATH_MAX_CHARS).optional(),
  resolvedPath: z.string().max(ISOLATION_DISPLAY_PATH_MAX_CHARS).optional(),
  physicalLanding: z.string().max(ISOLATION_DISPLAY_PATH_MAX_CHARS).optional(),
  escapedAt: z.string().max(ISOLATION_DISPLAY_PATH_MAX_CHARS).optional(),
}).strict();

export const RUN_DIAGNOSE_OUTPUT = z.object({
  runId: z.string(),
  state: z.string(),
  terminal: z.boolean(),
  category: DIAGNOSIS_CATEGORY_ENUM,
  // Nullable closed-set diagnosis code derived from the single DIAGNOSIS_CODES
  // SSOT (provider-auth, provider-capacity, and completed-empty facts). A
  // non-null code is allowed only for a valid category/code pair; any other
  // pairing or an
  // attacker-controlled value projects to null (fail closed, no raw echo),
  // enforced by the handler via isValidDiagnosisCode before this schema parses.
  code: z.enum(DIAGNOSIS_CODES).nullable(),
  signalEventTypes: z.array(z.string().min(1).max(DIAGNOSE_MAX_TYPE_CHARS)).max(DIAGNOSE_MAX_SIGNALS),
  signalCount: z.number().int().nonnegative(),
  signalsTruncated: z.boolean(),
  // 第 141b 批：仅 category === "workdir_escape" 且有可信字段时带。
  isolationViolation: RUN_DIAGNOSE_ISOLATION_VIOLATION.optional(),
  // M12-8B: REQUIRED bounded progressive-disclosure metadata (see
  // AVAILABLE_DRILLDOWNS). Only the standalone observation outputs expose it;
  // the delivery BASE shape deliberately does not carry the field.
  availableDrilldowns: AVAILABLE_DRILLDOWNS,
  // M12-12: REQUIRED self-describing notes (see SEMANTIC_NOTES). Only the four
  // standalone tools that own a current outcome/delivery/diagnosis carry them;
  // the review bundle's nested delivery BASE deliberately does not.
  semanticNotes: SEMANTIC_NOTES,
}).strict();

export const RUN_DIAGNOSE_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

export const RUN_DIAGNOSE_DESCRIPTION =
  // 必须保留：Lead decides（M12-10-G/X-02 钉）；semanticNotes + 详情 URI；
  // 禁用词见 M9-5B-08（recommendation/advice/suggest/retry 等）。
  "Diagnose a run's failure category and signal event types. Read-only, idempotent; safe " +
  "machine fields only. Optional expectedWorkspaceRoot (absolute Git worktree top-level): " +
  "when given, the run must belong to it or the call is refused; when omitted the read is " +
  "direct by runId. The Lead decides; facts only. Self-explaining semanticNotes; " +
  "wao://semantics/{id}.";
