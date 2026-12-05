// src/mcp/tools/run_continue.js
//
// TD-410（第 229 批）：run_continue（Lead 授权修正回合）的输入/输出 schema 与固定文案。从 src/mcp/server.js 原样拆出（纯搬迁，
// 行为不变）；server.js 经 import 使用，导出面不变。

import { z } from "zod";
import { CONTINUE_REJECTION_REASONS } from "../../application/runContinue.js";
import { INVENTORY_PATHS_LIMIT } from "../../application/candidateInventory.js";
import { LEAD_ADVISORY_WIRE_MAX_LEN } from "../../application/runQuietAdvisory.js";
import { DISPATCH_LABEL_MAX_CHARS } from "../../application/dispatchLabel.js";
import {
  DELIVERY_INPUT,
  REAL_AGENT_ID_SCHEMA,
} from "./shared.js";

// ===== run_continue (M12-7 Lead-authorized correction continuation) constants =====
//
// A Lead reviews a terminal worker delivery, finds a narrow defect, and explicitly
// authorizes ONE correction turn against that parent run. run_continue spawns a NEW
// WAO run/transcript that RESUMES the parent's provider-native conversation IN the
// parent's retained worktree — no fresh worktree, no fresh session, no scope inference,
// no automatic retry/fallback/accept/reject. Eligibility is decided read-only with a
// closed-set rejectionReason BEFORE any mutation; review/accept/reject of the child
// delivery stays with the Lead (run_delivery_review / run_delivery_decide). Continuable
// lineage scope = (workspace + agent + ROOT runId + the lane fingerprint and role
// contract sha pinned by root dispatch), reused across one lineage only — NOT
// project-wide coder reuse and not keyed by the Lead session.

export const CONTINUE_ERROR_TEXT = "run_continue failed";
// M12-9: run_continue does not support execution profiles, so its delivery must
// declare inline verification (commands OR unavailable reason). Fixed safe text
// (no dynamic content); enforced in the handler before the service is called.
export const CONTINUE_VERIFICATION_REQUIRED_TEXT =
  "run_continue refused: the delivery must declare inline verification " +
  "(verificationCommands or verificationUnavailableReason); execution profiles are not supported here.";
export const CONTINUE_CREDENTIAL_MISSING_TEXT =
  "run_continue refused: the worker is missing a required credential. " +
  "See lead_preflight workers (credentialAvailability / missingCredentialEnvNames) for the env var names, " +
  "then set them in the current process or Windows User environment and retry.";

// run_continue input: the terminal parent run to continue + the Lead's correction
// prompt + the OPTIONAL child delivery contract (第 135 批决定 0130：省略时继承
// 父运行已生效的合同——父转录 run.started 已落盘的合同事实；继承的是 Lead 先前
// 已批准的范围，不扩大 scope；显式给出时行为不变). Same DELIVERY_INPUT SSOT as
// run_dispatch. runDir/registry/cert/workspace/Lead-session are server-owned
// (never model-supplied).
// M12-9 Package B: DELIVERY_INPUT no longer enforces inline verification itself
// (a profile can supply it for run_dispatch). run_continue does NOT support
// profiles, so an EXPLICIT delivery must still declare inline verification —
// an omitted (inherited) contract skips this handler check, because the
// inherited contract carries its own verification declaration. That rule is
// enforced in the run_continue HANDLER (below), NOT as a top-level .refine()
// here — a top-level .refine() on an inputSchema breaks its JSON-schema property
// serialization in tools/list (the same root cause fixed for RUN_DISPATCH_INPUT;
// see M9-2B-01). The handler rejects an explicit profile-less delivery carrying
// no inline verification before the service is called, so the service call
// count stays 0.
export const RUN_CONTINUE_INPUT = z.object({
  parentRunId: z.string().min(1),
  // 第 165 批（TD-394）：prompt 只写这一轮要纠正或补充的内容——会话保留原任务
  // 与上下文，交付省略即沿用上一轮。
  prompt: z.string().min(1).describe(
    "Only write what this turn should correct or add; the session keeps the original task "
    + "and context; omit delivery to inherit the previous turn's contract.",
  ),
  // 第 135 批（决定 0130）：可省——省略时子运行继承父运行已生效的交付合同
  // （父转录 run.started 已落盘的合同事实，不从别处推断；继承的是 Lead 先前
  // 已批准的范围，不扩大 scope）。显式给出时行为完全不变。
  delivery: DELIVERY_INPUT.optional(),
  // the continuation target comes from THIS call (proved via
  // proveWorkspace). The parent run must belong to this target
  // (verifyRunWorkspaceOwnership inside the shared service) — the default
  // binding is not consulted. 第 135 批：wire 必填（schema 标 required）。
  expectedWorkspaceRoot: z.string().min(1).max(1024),
}).strict();

// run_continue output: one strict object spanning the accepted and refused variants.
// acceptance carries the new child dispatch identity + lineage facts (parentRunId +
// continuation:true + rootRunId). refusal carries the closed-set rejectionReason. The
// opaque provider uuid, Lead id, workspace path, active lineage runId, prompt, argv,
// and PID are NEVER surfaced (the busy reason is surfaced as a label only — the active
// runId stays internal, matching run_dispatch reuse-busy redaction).
//
// M12-22: the continuation_scope_incomplete refusal additionally carries bounded
// cumulative-scope facts (inherited/uncovered repo-relative paths + counts +
// truncation flags) so a Lead can explicitly approve a cumulative scope and retry.
// They are OPTIONAL: success and every other refusal omit them, so the established
// success/refusal key set is byte-identical (zero drift). Each path list is bounded
// by the repository's existing INVENTORY_PATHS_LIMIT cap; the application-layer
// safe projection re-validates every path and redacts exact-secret-shaped entries
// before parse.
export const RUN_CONTINUE_OUTPUT = z.object({
  accepted: z.boolean(),
  parentRunId: z.string(),
  continuation: z.literal(true),
  // Success-only (non-null iff accepted === true).
  runId: z.string().nullable(),
  agentId: REAL_AGENT_ID_SCHEMA.nullable(),
  rootRunId: z.string().nullable(),
  state: z.string().nullable(),
  // Refusal-only (non-null iff accepted === false).
  rejectionReason: z.enum(CONTINUE_REJECTION_REASONS).nullable(),
  // 第 156 批（TD-384）：`[<车道>] <任务名>`（车道=谱系固定的父装配身份）。
  // accepted:false 不给。laneRules 不带（车道随谱系固定，规则快照归新派发面）。
  label: z.string().min(1).max(DISPATCH_LABEL_MAX_CHARS).optional(),
  // 决定 0095：受理成功的后台运行给一句静态模板（结束回合前挂好等待）；
  // accepted:false 不给。
  nextStep: z.string().max(LEAD_ADVISORY_WIRE_MAX_LEN).optional(),
  // M12-22: cumulative-scope facts — surfaced ONLY on a continuation_scope_incomplete
  // refusal (absent on success and every other refusal). Safe repo-relative paths
  // only; never absolute paths, prompt, command, provider/session data, or Git errors.
  inheritedChangedPaths: z.array(z.string().min(1).max(512)).max(INVENTORY_PATHS_LIMIT).nullable().optional(),
  inheritedChangedCount: z.number().int().nonnegative().nullable().optional(),
  inheritedChangedTruncated: z.boolean().nullable().optional(),
  uncoveredInheritedPaths: z.array(z.string().min(1).max(512)).max(INVENTORY_PATHS_LIMIT).nullable().optional(),
  uncoveredInheritedCount: z.number().int().nonnegative().nullable().optional(),
  uncoveredInheritedTruncated: z.boolean().nullable().optional(),
  // 第 135 批续修 5：拒绝文案通道——仅 invalid_delivery 且 delivery 省略（继承
  // 合同复验失败）时携带的固定安全文案，指路 Lead 显式传 delivery。其余拒绝与
  // 成功一律键缺席（absent 非 null；静态文本，不带任何动态内容）。
  guidance: z.string().max(160).optional(),
}).strict();

// M12-22: the cumulative-scope refusal's path facts are validated and redacted by
// the application-layer safeProjectContinuationScope (runContinue.js) — reached
// through projectContinueOutcome below. ANY malformed/unsafe value collapses the
// WHOLE projection to null (never an error, never partial truth), so the refusal
// still carries its closed-set reason and the untrustworthy facts are dropped.
// 第 137a 批：投影下沉到应用层，CLI `runs continue` 与这里同一份。

// run_continue spawns a worker that resumes a provider conversation and modifies the
// retained worktree — destructive (not append-only). Target-scoped (the parent must
// belong to this call's expectedWorkspaceRoot). Not idempotent (a continuation claims a
// lineage slot and transitions the worktree), open world.
export const RUN_CONTINUE_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
};

export const RUN_CONTINUE_DESCRIPTION =
  // 必须保留：ONE 修正轮、retained worktree（无新 worktree/session）、变更前
  // 闭集 rejectionReason、never-infers 边界。
  "Continue a terminal continuable delivery with ONE Lead-authorized correction turn: a " +
  "new run resumes the parent's provider conversation in the retained worktree (no fresh " +
  "worktree/session), shipping a child delivery. expectedWorkspaceRoot (absolute Git " +
  "worktree top-level); the parent must belong to it. Omit delivery to inherit the " +
  "parent's effective contract. Eligibility: read-only, " +
  "closed-set, before any mutation. WAO never infers correction, scope, " +
  "verification, retry, or acceptance — the Lead reviews and decides.";
