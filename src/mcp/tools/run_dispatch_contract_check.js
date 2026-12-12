// src/mcp/tools/run_dispatch_contract_check.js
//
// TD-410（第 229 批）：run_dispatch_contract_check（只读 advisory 预检）的输出 schema、分节与文案。从 src/mcp/server.js 原样拆出（纯搬迁，
// 行为不变）；server.js 经 import 使用，导出面不变。

import { z } from "zod";
import { EXECUTION_PROFILE_IDS } from "../../application/executionProfiles.js";
import {
  CONTRACT_CHECK_ISSUE_CODES,
  CONTRACT_CHECK_SECTIONS,
} from "../../application/runDispatchContract.js";
import { DELIVERY_VERIFICATION_COMMANDS_MAX, RUN_DISPATCH_INPUT, proveCallWorkspaceRoot } from "./shared.js";
import { projectBucketLabel } from "../../projectIdentity.js";

// ===== run_dispatch_contract_check (M12-9 advisory precheck) constants =====
//
// An OPTIONAL read-only / ADVISORY precheck that folds the mechanical facts a
// Lead might want BEFORE run_dispatch — workspace binding, worker registry
// presence, and the delivery contract (inline verification OR a frozen execution
// profile) — into ONE bounded result. 决定 0129（第 134 批会审修正）：这个工具
// **保留**，因为"只预检不派发"（在 worker 启动前看 contractValid/issueCodes/
// 节状态/路径提醒并据此改请求）与"省略 executionProfileId 时列出
// availableProfiles"在 MCP 面没有等价物。run_dispatch 派发前另就地跑同一份
// 预检（提醒进受理回执的 contractAdvisories）——规矩下沉，与独立预检不冲突。
//
// It is NOT a gate: warning/unknown/contractValid=false do NOT auto-block an
// independent run_dispatch (the Lead decides; run_dispatch keeps its own real
// structural validation).
//
// It shares run_dispatch's INPUT schema (RUN_DISPATCH_INPUT) and the SAME
// application validators (the shared resolveDeliveryVerification resolver +
// prepareDeliveryRequest). Output is bounded/strict/closed-set/safe; the
// service's internal precheck extras (advisories/deliveryErrorCode) are NOT
// forwarded here — issueCodes already carries every code, contract-level or
// advisory.
export const CONTRACT_CHECK_ERROR_TEXT = "run_dispatch_contract_check failed";

// Closed-set section status (each section settles independently; read failure
// is "unknown", never faked observed).
const CONTRACT_SECTION_STATUS = z.enum(["observed", "unknown"]);

// Selected profile projection: id + COUNTS only — never command text. Counts are
// bounded by the same delivery command cap (DELIVERY_VERIFICATION_COMMANDS_MAX).
const CONTRACT_SELECTED_PROFILE = z.object({
  id: z.enum([...EXECUTION_PROFILE_IDS]),
  setupCommandCount: z.number().int().nonnegative().max(DELIVERY_VERIFICATION_COMMANDS_MAX),
  assertionCommandCount: z.number().int().nonnegative().max(DELIVERY_VERIFICATION_COMMANDS_MAX),
}).strict();

// Bounded catalog summary, surfaced ONLY when no profile is selected. id +
// counts + a short FIXED summary — never command text.
const CONTRACT_AVAILABLE_PROFILE = z.object({
  id: z.enum([...EXECUTION_PROFILE_IDS]),
  setupCommandCount: z.number().int().nonnegative().max(DELIVERY_VERIFICATION_COMMANDS_MAX),
  assertionCommandCount: z.number().int().nonnegative().max(DELIVERY_VERIFICATION_COMMANDS_MAX),
  summary: z.string().min(1).max(160),
}).strict();

export const RUN_DISPATCH_CONTRACT_CHECK_OUTPUT = z.object({
  advisory: z.literal(true),
  contractValid: z.boolean(),
  sections: z.object({
    workspace: CONTRACT_SECTION_STATUS,
    registry: CONTRACT_SECTION_STATUS,
    contract: CONTRACT_SECTION_STATUS,
  }).strict(),
  // Explicit maxima derived from the frozen closed set / catalog / section SSOT
  // — no second hand-maintained allowlist: issueCodes can never exceed the code
  // set; observations never exceed one-per-section (CONTRACT_CHECK_SECTIONS);
  // availableProfiles never exceeds the catalog. A malformed/oversized service
  // object is rejected by the .parse() in the handler and collapses to
  // CONTRACT_CHECK_ERROR_TEXT.
  issueCodes: z.array(z.enum([...CONTRACT_CHECK_ISSUE_CODES])).max(CONTRACT_CHECK_ISSUE_CODES.length),
  observations: z.array(z.string()).max(CONTRACT_CHECK_SECTIONS.length),
  profile: CONTRACT_SELECTED_PROFILE.nullable(),
  availableProfiles: z.array(CONTRACT_AVAILABLE_PROFILE).max(EXECUTION_PROFILE_IDS.length).optional(),
  // Which scope this check ran against: call_target when the call supplied
  // expectedWorkspaceRoot (proved and used for the path probes), otherwise the
  // resolved default binding. source + non-absolute project label only — never
  // an absolute path (same contract as the preflight workspace projection).
  workspaceScope: z.object({
    source: z.enum(["call_target", "server_config", "mcp_root"]).nullable(),
    projectBucket: z.string().nullable(),
  }).strict(),
}).strict();

export const RUN_DISPATCH_CONTRACT_CHECK_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

export const RUN_DISPATCH_CONTRACT_CHECK_DESCRIPTION =
  // 必须保留：ADVISORY、NOT a gate、check-only（决定 0129 保留理由）——
  // contractValid 从不自动拦截；省略 executionProfileId 时列出可选画像。
  "Optional read-only ADVISORY precheck of a run_dispatch — check-only, it never " +
  "dispatches: resolves the delivery contract (inline verification or a frozen execution " +
  "profile) and observes the workspace scope + worker presence into one bounded closed-set " +
  "result; omitting executionProfileId also lists the available profiles (id + command " +
  "counts). The optional expectedWorkspaceRoot (absolute Git worktree top-level) checks " +
  "against that proved project instead of the default binding; workspaceScope in the result " +
  "names the scope actually used. NOT a gate — contractValid never auto-blocks; run_dispatch " +
  "stays authoritative.";

// ===== registerRunDispatchContractCheck(ctx)：第 230 批（TD-410）自 src/mcp/server.js 原样搬入的
// 注册块（纯搬迁，行为不变）；ctx 携带 createWaoMcpServer 的局部接线，server.js
// 按原注册顺序调用本函数。 =====
export function registerRunDispatchContractCheck(ctx) {
  const {
    register,
    serverLanesDoc,
    readRegistryOfRequest,
    contractCheckService,
    resolveWorkspaceBinding,
  } = ctx;

  // 决定 0129（第 134 批会审修正）：run_dispatch_contract_check **保留**——它
  // 独有的"只预检不派发"（worker 启动前看 contractValid/issueCodes/节状态/路径
  // 提醒并据此改请求）在 MCP 面没有等价物；省略 executionProfileId 时列出
  // availableProfiles 也只在它这里。run_dispatch 派发前的就地预检是"规矩下沉"，
  // 与独立预检并存、不互相依赖。

  register(
    "run_dispatch_contract_check",
    {
      description: RUN_DISPATCH_CONTRACT_CHECK_DESCRIPTION,
      // Shares run_dispatch's INPUT schema — the same agentId/prompt/delivery/
      // executionProfileId surface, validated identically. Known/unknown/
      // conflict for the profile is decided downstream by the shared resolver.
      inputSchema: RUN_DISPATCH_INPUT,
      outputSchema: RUN_DISPATCH_CONTRACT_CHECK_OUTPUT,
      annotations: RUN_DISPATCH_CONTRACT_CHECK_ANNOTATIONS,
    },
    async ({ agentId, prompt, delivery, executionProfileId, expectedWorkspaceRoot }) => {
      // Read-only advisory precheck. Resolve the workspace scope so the result
      // can report it, but — unlike run_dispatch — a binding failure is NOT a
      // hard refusal: it surfaces as the closed-set "unknown" workspace section
      // (never faked observed/unbound). The service never dispatches, forks, or
      // writes a transcript; it only reads the registry and consumes the
      // resolved scope. A call that supplies expectedWorkspaceRoot is checked
      // against THAT proved project (call_target) instead of the default
      // binding; an unprovable target is refused with the fixed target text
      // before any registry read.
      let workspaceBinding = null;
      let workspaceScope = { source: null, projectBucket: null };
      if (expectedWorkspaceRoot !== undefined) {
        const target = proveCallWorkspaceRoot(expectedWorkspaceRoot);
        if (target.error) {
          return { isError: true, content: [{ type: "text", text: target.error }] };
        }
        workspaceBinding = { bound: true, source: "call_target", ...target.proof };
        workspaceScope = {
          source: "call_target",
          projectBucket: projectBucketLabel(target.proof.root),
        };
      } else {
        try {
          workspaceBinding = await resolveWorkspaceBinding();
        } catch {
          workspaceBinding = null;
        }
        workspaceScope = workspaceBinding?.bound
          ? {
              source: workspaceBinding.source ?? null,
              projectBucket: projectBucketLabel(workspaceBinding.root),
            }
          : { source: null, projectBucket: null };
      }
      try {
        // 本次请求的注册表句柄：入口合成一次（预检服务不读注册表）；读取失败随
        // 句柄一起交给服务（registry_unreadable 那条既有提醒）。
        const lanesDoc = serverLanesDoc();
        const registryAttempt = await readRegistryOfRequest(lanesDoc);
        const result = await contractCheckService({
          agentId,
          prompt,
          delivery,
          executionProfileId,
          workspaceBinding,
          // b158a：与派发同一个注册表句柄（presence 校验同源）。
          registry: registryAttempt.registry,
          ...(registryAttempt.error ? { registryError: registryAttempt.error } : {}),
        });
        // Output boundary: project EXACTLY the published fields and parse them
        // through RUN_DISPATCH_CONTRACT_CHECK_OUTPUT, so the service's internal
        // precheck extras (advisories/deliveryErrorCode) never cross the wire
        // and an oversized or malformed service object collapses to the fixed
        // error text below. issueCodes already carries every code (contract
        // level or advisory). workspaceScope states which project this check
        // actually used.
        const parsed = RUN_DISPATCH_CONTRACT_CHECK_OUTPUT.parse({
          advisory: result.advisory,
          contractValid: result.contractValid,
          sections: result.sections,
          issueCodes: result.issueCodes,
          observations: result.observations,
          profile: result.profile,
          ...(result.availableProfiles !== undefined ? { availableProfiles: result.availableProfiles } : {}),
          workspaceScope,
        });
        return {
          content: [{ type: "text", text: JSON.stringify(parsed) }],
          structuredContent: parsed,
        };
      } catch {
        // The service is fail-closed internally and should never throw, but a
        // defensive collapse keeps the tool contract (bounded result or fixed
        // safe text — never an unstructured error). This also catches any
        // output-schema parse failure (unknown or oversized fields).
        return {
          isError: true,
          content: [{ type: "text", text: CONTRACT_CHECK_ERROR_TEXT }],
        };
      }
    },
  );
}
