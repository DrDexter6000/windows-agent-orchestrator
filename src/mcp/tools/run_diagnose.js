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
  isValidDiagnosisCode,
  projectIsolationViolation,
} from "../../diagnosis.js";
import {
  boundWorkspaceMismatchText,
  AVAILABLE_DRILLDOWNS,
  SEMANTIC_NOTES,
  proveCallWorkspaceRoot,
} from "./shared.js";
import { getRunDiagnosis } from "../../application/runDiagnosis.js";
import { selectDrilldowns } from "../../application/runDrilldowns.js";
import { selectSemanticNotes } from "../../application/runSemanticsNotes.js";
import { NEXT_STEP_MAX_LEN } from "../../application/runNextStep.js";
import { RUN_STATES } from "../../transcript.js";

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
  "run.worker_question",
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
  // SSOT (provider-auth, provider-capacity, provider-policy, and completed-empty facts). A
  // non-null code is allowed only for a valid category/code pair; any other
  // pairing or an
  // attacker-controlled value projects to null (fail closed, no raw echo),
  // enforced by the handler via isValidDiagnosisCode before this schema parses.
  code: z.enum(DIAGNOSIS_CODES).nullable(),
  signalEventTypes: z.array(z.string().min(1).max(DIAGNOSE_MAX_TYPE_CHARS)).max(DIAGNOSE_MAX_SIGNALS),
  signalCount: z.number().int().nonnegative(),
  signalsTruncated: z.boolean(),
  nextStep: z.string().min(1).max(NEXT_STEP_MAX_LEN).optional(),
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
  "machine fields only. Optional expectedWorkspaceRoot (Git root): require run ownership when " +
  "given; otherwise read directly by runId. The Lead decides; evidence is factual, nextStep " +
  "separate. Self-explaining semanticNotes; wao://semantics/{id}.";

// ===== registerRunDiagnose(ctx)：第 230 批（TD-410）自 src/mcp/server.js 原样搬入的
// 注册块（纯搬迁，行为不变）；ctx 携带 createWaoMcpServer 的局部接线，server.js
// 按原注册顺序调用本函数。 =====
export function registerRunDiagnose(ctx) {
  const { register, runDir, getRunDiagnosisFn } = ctx;
  const diagnosisService = getRunDiagnosisFn ?? getRunDiagnosis;
  register(
    "run_diagnose",
    {
      description: RUN_DIAGNOSE_DESCRIPTION,
      inputSchema: RUN_DIAGNOSE_INPUT,
      outputSchema: RUN_DIAGNOSE_OUTPUT,
      annotations: RUN_DIAGNOSE_ANNOTATIONS,
    },
    async ({ runId, expectedWorkspaceRoot }) => {
      // Entire service call + safe projection + output validation in ONE try/catch.
      try {
        // 批 119（A4）：带 expectedWorkspaceRoot 时先证明，服务在读转录后
        // fail-closed 核验归属；不带时按 runId 直读，逐字节不变。
        let authorizedWorkspaceRoot;
        if (expectedWorkspaceRoot !== undefined) {
          const target = proveCallWorkspaceRoot(expectedWorkspaceRoot);
          if (target.error) {
            return { isError: true, content: [{ type: "text", text: target.error }] };
          }
          authorizedWorkspaceRoot = target.proof.root;
        }
        const diag = await diagnosisService({
          runId,
          runDir,
          surface: "mcp",
          ...(authorizedWorkspaceRoot !== undefined ? { authorizedWorkspaceRoot } : {}),
        });
        // Safe projection: only event TYPES from evidence (no raw fact/error/path).
        // Exact-set filter: only the 8 types diagnoseFailure can legitimately produce
        // pass through. Everything else — paths, commands, control chars, and
        // pure-ASCII secret-shaped strings — maps to "unknown".
        const allTypes = (Array.isArray(diag.evidence) ? diag.evidence : [])
          .map((e) => {
            const t = e?.eventType;
            if (typeof t !== "string" || t.length === 0 || t.length > DIAGNOSE_MAX_TYPE_CHARS) return "unknown";
            return SAFE_DIAGNOSIS_EVENT_TYPES.has(t) ? t : "unknown";
          });
        const signalEventTypes = allTypes.slice(0, DIAGNOSE_MAX_SIGNALS);
        // M12-6 FR-02 / M12-21: closed-set code projection via the (category,
        // code) pair check. provider_auth/provider_capacity/provider_policy carry
        // their codes; no_effect carries completed_empty; uncoded categories are null. An invalid
        // pairing or attacker-controlled value fails closed to null, never raw.
        const code = isValidDiagnosisCode(diag.category, diag.code)
          ? diag.code
          : null;
        const payload = {
          runId: diag.runId,
          // TD-381：state 来自转录里不可信的 run.state_change.to，绝不原样回显。
          // 只认 RUN_STATES 闭集，其余（畸形字符串/对象/控制字符长串）一律
          // "unknown"；其余字段的投影语义不变。
          state: RUN_STATES.includes(diag.state) ? diag.state : "unknown",
          terminal: diag.terminal,
          category: diag.category,
          code,
          signalEventTypes,
          signalCount: allTypes.length,
          signalsTruncated: allTypes.length > DIAGNOSE_MAX_SIGNALS,
          ...(typeof diag.nextStep === "string" && diag.nextStep.length > 0 ? { nextStep: diag.nextStep } : {}),
        };
        // 第 141b 批：越界类别的机读事实。服务给出的 isolationViolation 在这里当
        // 不可信输入再过一遍同一个清理（闭集成员、控制字符转义、统一限长、
        // physicalLanding/escapedAt 只给 *_physical_outside、多余键丢弃）；不是
        // workdir_escape 一律不带。
        if (payload.category === "workdir_escape") {
          const isolationViolation = projectIsolationViolation(diag.isolationViolation);
          if (isolationViolation !== null) payload.isolationViolation = isolationViolation;
        }
        // M12-8B: bounded progressive-disclosure metadata — a pure function of
        // the already-projected safe fields.
        payload.availableDrilldowns = selectDrilldowns("run_diagnose", {
          state: payload.state,
          terminal: payload.terminal,
          category: payload.category,
        });
        // M12-12: self-describing notes — a pure function of the already-projected
        // safe fields. Attached immediately before the strict parse so any
        // out-of-set value collapses to the fixed safe error with no partial
        // structuredContent (same trust boundary as availableDrilldowns).
        payload.semanticNotes = selectSemanticNotes("run_diagnose", {
          category: payload.category,
        });
        // M12-8B closeout: the strict output schema is the trust boundary —
        // return the PARSED safe object. Any unknown field or out-of-set value
        // collapses to the fixed safe error with no partial structuredContent,
        // never a raw echo of the pre-parse payload.
        const parsed = RUN_DIAGNOSE_OUTPUT.parse(payload);
        return {
          content: [{ type: "text", text: JSON.stringify(parsed) }],
          structuredContent: parsed,
        };
      } catch (e) {
        // 批 119（A4）：带 expectedWorkspaceRoot 时的归属拒绝专属固定文案
        //（服务 fail-closed 核验；不回显路径或 runId）。
        if (e?.code === "workspace_not_authorized") {
          return {
            isError: true,
            content: [{ type: "text", text: DIAGNOSE_WORKSPACE_MISMATCH_TEXT }],
          };
        }
        return {
          isError: true,
          content: [{ type: "text", text: DIAGNOSE_ERROR_TEXT }],
        };
      }
    },
  );
}
