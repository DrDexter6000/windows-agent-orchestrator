// src/mcp/tools/run_continue.js
//
// TD-410（第 229 批）：run_continue（Lead 授权修正回合）的输入/输出 schema 与固定文案。从 src/mcp/server.js 原样拆出（纯搬迁，
// 行为不变）；server.js 经 import 使用，导出面不变。

import { z } from "zod";
import {
  CONTINUE_REJECTION_REASONS,
  continueRun,
  projectContinueOutcome,
  CONTINUE_INHERITED_DELIVERY_NOTE,
} from "../../application/runContinue.js";
import { INVENTORY_PATHS_LIMIT } from "../../application/candidateInventory.js";
import { LEAD_ADVISORY_WIRE_MAX_LEN } from "../../application/runQuietAdvisory.js";
import { DISPATCH_LABEL_MAX_CHARS } from "../../application/dispatchLabel.js";
import {
  DELIVERY_INPUT,
  REAL_AGENT_ID_SCHEMA,
  lanesMergeUnavailableTextOf,
  dispatchLabelForReceipt,
} from "./shared.js";
import { appendLabelHint } from "../../application/dispatchLabel.js";
import { buildNextStep, buildContinuationRefusedNextStep } from "../../application/runNextStep.js";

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
  // 闭集 rejectionReason、never-infers 边界。第 265 批：只读父运行也可以续接
  // （仍只读，不带 delivery 块）。
  "Continue a terminal continuable delivery or read-only run with ONE Lead-authorized " +
  "follow-up turn: a new run resumes the parent's provider conversation in the retained " +
  "execution tree (no fresh worktree/session); a delivery parent ships a child delivery, " +
  "a read-only parent stays read-only. expectedWorkspaceRoot (absolute Git " +
  "worktree top-level); the parent must belong to it. Omit delivery to inherit the " +
  "parent's effective contract (a read-only parent must omit it). Eligibility: read-only, " +
  "closed-set, before any mutation. WAO never infers correction, scope, " +
  "verification, retry, or acceptance — the Lead reviews and decides.";

// ===== registerRunContinue(ctx)：第 230 批（TD-410）自 src/mcp/server.js 原样搬入的
// 注册块（纯搬迁，行为不变）；ctx 携带 createWaoMcpServer 的局部接线，server.js
// 按原注册顺序调用本函数。 =====
export function registerRunContinue(ctx) {
  const {
    register,
    registryPath,
    runDir,
    globalWaitTimeout,
    resolveUserEnv,
    resolveBackendFor,
    prepareContinueCall,
    continueRunFn,
  } = ctx;
  const continueService = continueRunFn ?? continueRun;
  register(
    "run_continue",
    {
      description: RUN_CONTINUE_DESCRIPTION,
      inputSchema: RUN_CONTINUE_INPUT,
      outputSchema: RUN_CONTINUE_OUTPUT,
      annotations: RUN_CONTINUE_ANNOTATIONS,
    },
    async ({ parentRunId, prompt, delivery, expectedWorkspaceRoot }) => {
      const prepared = await prepareContinueCall({ parentRunId, delivery, expectedWorkspaceRoot });
      if (!prepared.ok) {
        return { isError: true, content: [{ type: "text", text: prepared.text }] };
      }

      let result;
      try {
        result = await continueService({
          parentRunId,
          prompt,
          delivery,
          runDir,
          registryPath,
          // 本次请求的注册表句柄（边界门合成一次；那次读取失败原样带给服务，
          // 在同一位置重放）。服务不读注册表、不重建句柄。
          registry: prepared.registry,
          ...(prepared.registryError ? { registryError: prepared.registryError } : {}),
          authorizedWorkspaceRoot: prepared.workspaceCwd,
          userEnvReader: resolveUserEnv,
          // Certification advisory (same contract as run_dispatch): registry
          // certification is evidence, never a permission gate. Server-owned —
          // the model cannot inject or override the field.
          requireCertified: false,
          globalWaitTimeout,
          backendFor: resolveBackendFor,
        });
      } catch (e) {
        // Credential-missing: fixed actionable text (names safe; values never).
        if (e && e.name === "CredentialMissingError") {
          return {
            isError: true,
            content: [{ type: "text", text: CONTINUE_CREDENTIAL_MISSING_TEXT }],
          };
        }
        // b158a 修复一：车道表不可用 → 具名文案（不折成通用失败）。
        {
          const lanesText = lanesMergeUnavailableTextOf(e);
          if (lanesText !== null) {
            return { isError: true, content: [{ type: "text", text: lanesText }] };
          }
        }
        // All other environmental failures (registry read, spawn, lineage store
        // I/O, argv length): fixed safe text. Never concatenate dynamic content.
        return {
          isError: true,
          content: [{ type: "text", text: CONTINUE_ERROR_TEXT }],
        };
      }

      // Project the structured outcome through the output schema in ONE try/catch.
      // Success → child dispatch identity + lineage facts. Refusal → closed-set
      // rejectionReason. agentId is the canonical registry id the parent carried
      // (validated by the service); on a refusal it is null. The opaque provider
      // uuid, Lead id, workspace path, and any active lineage runId never appear.
      //
      // 第 137a 批：字段挑选与两个可选键（guidance、累计范围事实及其安全投影）在
      // 应用层 projectContinueOutcome——CLI `runs continue` 与这里同一份；本层只
      // 加按面渲染的 nextStep，再用输出 schema 校验一遍。M12-22 的
      // continuation_scope_incomplete 路径事实投影 fail closed（null）时整组省略，
      // 闭集原因照旧带给 Lead。
      try {
        // 第 156 批（TD-384）：受理回执带 label（车道=谱系固定的父装配身份）；
        // nextStep 末尾挂命名短提示（放不下只丢提示——第 147 批同款纪律）。
        // 修正一：label 走同一脱敏链，构造抛错/越界值按缺省（提示也随之不加）。
        const continueLabel = result.accepted === true && typeof result.agentId === "string"
          ? dispatchLabelForReceipt({ lane: result.agentId, prompt, fallbackId: result.runId })
          : null;
        // 第 265 批：拒绝的下一步统一由应用层选择（与 CLI `runs continue` 同一份文案
        // 来源）：parent_resumed 与会审席位走各自既有情形，其余闭集拒绝由
        // buildContinuationRefusedNextStep 说清"哪类运行、为什么、怎么做"。
        const refusalNextStep = result.accepted === true
          ? null
          : result.rejectionReason === "parent_resumed"
            ? buildNextStep({ surface: "mcp", situation: "parent_resumed" })
            // 第 254 批：会审席位父运行（拒绝原因仍是 not_continuable）——下一步是
            // 重开这一席走 consult 的 follows，不是续修。
            : result.consultSeat === true
              ? buildNextStep({ surface: "mcp", situation: "consult_seat" })
              : buildContinuationRefusedNextStep({
                surface: "mcp",
                rejectionReason: result.rejectionReason,
                parentRunKind: result.parentRunKind ?? null,
                // 第 265 批续修 1：具体原因/复用路由（内部事实，不投影进 wire）。
                notContinuableReason: result.notContinuableReason ?? null,
                lineageReuseRoute: result.lineageReuseRoute ?? null,
              });
        const parsed = RUN_CONTINUE_OUTPUT.parse({
          ...projectContinueOutcome(result, delivery),
          ...(continueLabel != null ? { label: continueLabel } : {}),
          // 决定 0095：受理成功的后台续跑附 nextStep（MCP 面模板；第 136 批起末尾
          // 的 CLI 半句带子运行自己的 runId）；拒绝按上面的统一来源给。
          // 第 135 批（决定 0130）：delivery 省略的受理回执在 nextStep 末尾补
          // 半句固定文案，写明这次用的是继承来的父运行合同（不新增 wire 字段）。
          ...(result.accepted === true
            ? {
                // 第 136 批续修：继承合同那半句作为后缀交给 buildNextStep，与 CLI
                // 半句一起算长度（放不下就只是不加半句，已受理的续修不变成报错）。
                nextStep: appendLabelHint(buildNextStep({
                  surface: "mcp",
                  situation: "dispatch_accepted",
                  runId: result.runId,
                  // 第 265 批续修 1：只读谱系续接没有交付合同可继承——不写继承半句。
                  suffix: delivery === undefined && result.readOnlyContinuation !== true
                    ? CONTINUE_INHERITED_DELIVERY_NOTE
                    : "",
                }), continueLabel, LEAD_ADVISORY_WIRE_MAX_LEN),
              }
            : refusalNextStep !== null ? { nextStep: refusalNextStep } : {}),
        });
        return {
          content: [{ type: "text", text: JSON.stringify(parsed) }],
          structuredContent: parsed,
        };
      } catch {
        return {
          isError: true,
          content: [{ type: "text", text: CONTINUE_ERROR_TEXT }],
        };
      }
    },
  );
}
