// src/mcp/server.js
//
// WAO MCP server factory — agent-facing control plane over stdio.
//
// This is the agent-facing MCP adapter. It exposes WAO application services as
// MCP tools so an MCP host can preflight the workspace/worker inventory
// (lead_preflight) and dispatch supervised background runs (run_dispatch) over
// the MCP protocol. 决定 0129（第 134 批，会审修正）：registry_list 与 runs_list
// 的能力并入 lead_preflight（workers 全量条目 + detail/recentRuns 可选项），
// run_delivery_review_bundle 由 run_delivery + run_delivery_review 两次调用
// 替代——而 run_dispatch_contract_check **保留**：它独有的"只预检不派发"在 MCP
// 面没有等价物。run_dispatch 派发前另就地跑同一份预检（提醒进受理回执的
// contractAdvisories，规矩下沉，与独立预检不冲突）——工具面 20 → 17。
//
// Architectural contract (see docs/02-architecture.md):
//   - This module imports the MCP SDK + zod (the ONLY place allowed besides tests).
//   - It depends on src/application/registryInventory.js and runDispatch.js — it
//     does NOT import src/commands/*, does NOT shell out to the CLI, does NOT
//     read credentials, does NOT write transcripts directly.
//   - lead_preflight is read-only. run_dispatch spawns a supervised worker via the
//     dispatchRun service (which forks a detached runner); it is destructive.
//
// The factory is dependency-injectable for testing: production wires the real
// services, tests may pass fakes to assert exactly-once invocation,
// path-non-override, and error containment without touching the filesystem.
//
// M9-1 audit closeout: this module uses the SDK high-level McpServer so that
// input validation, unknown-tool rejection, and output-schema validation are
// owned by the SDK's protocol layer (not hand-rolled). On service failure it
// returns a FIXED safe text and never concatenates err.message, stack, paths,
// env, or stderr into the result.

// 第 229 批（TD-410）：createWaoMcpServer 之前的工具常量、zod schema 与纯投影函数已
// 按工具拆到 ./tools/<tool>.js（跨工具共用项在 ./tools/shared.js）；本文件只承载
// imports（含从 tools/ 的 import 与导出转出）与 createWaoMcpServer（各工具注册与
// 处理函数，未动）。SERVER_NAME/SERVER_VERSION 留在本文件：SERVER_VERSION 经
// import.meta.url 相对解析 package.json，搬迁会改变解析路径。
import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";

import {
  getRegistryInventoryWithIssues,
  getCertificationEvidenceInventory,
  normalizeInventoryResult,
} from "../application/registryInventory.js";
import { dispatchRun } from "../application/runDispatch.js";
// M12-7: Lead-authorized correction continuation. The service spawns a NEW child
// run/transcript that resumes the parent's provider-native conversation IN the
// parent's retained worktree. The MCP boundary resolves the workspace + Lead
// session (same authority as run_dispatch) and collapses every closed-set
// eligibility refusal to a structured rejectionReason.
import {
  continueRun,
  // 第 137a 批：回执投影下沉到应用层——MCP 与 CLI `runs continue` 共用同一份
  // （字段挑选、继承合同那半句、累计范围路径的安全投影都在那里）。
  projectContinueOutcome,
  CONTINUE_INHERITED_DELIVERY_NOTE,
} from "../application/runContinue.js";
// M12-16 / 第 165 批（TD-394）: the ONE correction entry. With an in-flight
// channel (derived from the backend capability at dispatch and persisted on the
// run's first event) it atomically appends a run.correction_requested durable
// fact under workspace ownership + runId + non-terminal; without one the Lead
// may explicitly stop-then-continue (read-only preflight before the stop). The
// closed-set outcome NEVER echoes the prompt; WAO never auto-stops/retries/
// re-scopes/accepts.
import {
  correctRun,
  correctNextStep,
} from "../application/runCorrection.js";
// M12-7: the continuation service gates on backend.supportsSessionReuse (a
// capability boolean) before any mutation. The backend objects are constructed
// here at the control-plane boundary — the same tier backgroundRunner.js
// constructs them at — so the application service stays backend-free. Never
// branch on the runtime name; read the declared capability.
// 2026-10-04 drift fix: backend construction for the capability resolver now
// delegates to the shared factory (the previous five hand-mirrored direct
// imports missed kimi-web / zcode / deepseek-acp — the mirror silently refused
// continuable/correctable on seats whose backends DO declare the capability).
import { backendFor as factoryBackendFor } from "../backends/factory.js";
// 后端闭集 SSOT——resolver 的未知值 fail-closed 闸门用（工厂对未知值 throw，
// 本边界契约是 null；不复制名单）。
import { KNOWN_BACKENDS } from "../registry.js";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { getRunStatus } from "../application/runStatus.js";
import { EXECUTION_STAGES } from "../application/runStageProjection.js";
import { collectRunMessages } from "../application/runCollect.js";
import { getRunDiagnosis } from "../application/runDiagnosis.js";
// TD-250（A1b，决定 0056）：验收后的线系上游会话卫生（kimi-web 能力位门控）。
import { makeAcceptedSessionRelease } from "../application/upstreamSessionRelease.js";
import {
  getRunDelivery,
  decideRunDelivery,
  getRunDeliveryReadiness,
  classifyDeliveryDecisionRejection,
  // B92：accept 被 verification_failed 拒时追加的第二个 text 项（固定提示，
  // 指向验证失败采纳协议）——CLI 与 MCP 同一句。
  ACCEPT_VERIFICATION_FAILED_HINT,
} from "../application/runDelivery.js";
import { describePendingVerificationGate } from "../application/verificationGateView.js";
import {
  runDeliveryReverify,
  REVERIFY_REASONS,
} from "../application/runDeliveryReverify.js";
import { computeCandidateInventory } from "../application/candidateInventory.js";
import {
  stopRun,
} from "../application/runStop.js";
import { listRuns } from "../application/runList.js";
import { createRunSummaryCache } from "../application/runSummaryCache.js";
// 批 119（A5）：MCP 长轮询等待工具真删除——runWait 服务与它的等待域常量只剩
// CLI 面在用，server.js 不再 import。长等待指引改为重复 run_await_result。
// 决定 0095：nextStep——等待族工具没等到收口时的一句固定英文模板（MCP 面只写
// 工具名；第 136 批起派发/续修与会审回执末尾的 CLI 半句带受理的 runId /
// consultId）。第 164 批：run_await_result 只在 attention 返回时带 nextStep
//（看摘要 / 读 run_activity / 继续等时把 attentionId 加进
// acknowledgedAttentionIds）；其余结果仍不带。
import { buildNextStep, buildInterruptedRerunNextStep } from "../application/runNextStep.js";
// 第 147 批：分支帽提示——与 CLI 派发同一个 dispatchResourceAdvisory 判定。
// 修正一：采样（只读）与记账（commit）拆开——派发被拒/提示没带出时不得把计数
// 记成"已展示"，否则下一次相同计数被静默吞掉。只挂在受理回执既有的 nextStep
// 末尾承载：不加输出字段、不改 output schema（那会动工具面字节帽，需 Owner
// 另批）。任何失败/放不下都只省略这行提示（fail-open）。
import {
  commitDispatchResourceAdvisory,
} from "../dispatchResourceAdvisory.js";
import {
  runAwaitResult,
  RUN_AWAIT_RESULT_DEFAULT_MS,
  // M12-6 FR-08: the schema enum for readFailureReason is built from this ONE
  // closed set — the service and the MCP schema cannot drift (same pattern as
  // DELIVERY_READINESS_STATES / PACKAGING_FAILURE_CODES).
  READ_FAILURE_REASONS,
} from "../application/runAwaitResult.js";
// M12-9 Package B: the shared execution-profile resolver + the advisory
// dispatch-contract precheck. The resolver is the SINGLE authority used by
// run_dispatch and run_dispatch_contract_check (profile vs inline mutual
// exclusivity, known/unknown/conflict/non-delivery). 决定 0129（会审修正）：
// 预检工具**保留**（"只预检不派发"没有 MCP 等价物）；run_dispatch 派发前也
// 就地调用同一服务，advisory 码进受理回执的 contractAdvisories。
import {
  resolveDeliveryVerification,
} from "../application/executionProfiles.js";
import {
  runDispatchContractCheck,
  CONTRACT_CHECK_ADVISORY_CODES,
} from "../application/runDispatchContract.js";
// M13-r2 (decision 0039): multi-seat read-only council consult (Agent Union) on
// the MCP face. The service layer owns fan-out/collect/snapshot semantics; this
// adapter owns the dual-mode input contract (inline brief — never a file path),
// per-seat registry existence, the 0..600000 bounded wait window, and the
// ZERO-DISPATCH read mode. Same DI pattern as the other application services.
import {
  runConsult,
  loadConsultRecordWithFallback,
  rerenderConsultFromRecord,
  CONSULT_PAGE_CAP_BYTES,
  consultTextSha256,
  paginateConsultText,
  projectConsultReceipt,
  // 决定 0128 续修：候选值不合格的创建拒绝——识别后原样回固定文案（点名 Qn，
  // 不回显候选值），其余 pre-dispatch 失败照旧回通用"零派发"文案。
  DeclaredFieldRefusalError,
  // 第 155 批：follows 指向读不出的会审——识别后原样回具名拒绝文案（零派发）。
  ConsultFollowsRefusalError,
} from "../application/consultService.js";
import { readRegistry, assertLanesMergeDocUsable } from "../registry.js";
import { loadLanesConfig, resolveDispatchTarget, listRoleLibrary } from "../dispatchResolution.js";
import { readFile } from "node:fs/promises";
import { getWaoStateDir } from "../waoDir.js";
import { join } from "node:path";
import { selectCertRecord } from "../runManager.js";
import { assertNotNestedDispatchContext } from "../nestedDispatchGuard.js";
import { getRunDeliveryReview } from "../application/runDeliveryReview.js";
import {
  runDeliveryRepackage,
  classifyRepackageRejection,
} from "../application/runDeliveryRepackage.js";
import { projectReviewResult } from "../application/deliveryReviewProjection.js";
import { projectCollectResult } from "../application/runCollectProjection.js";
import { LEAD_ADVISORY_WIRE_MAX_LEN } from "../application/runQuietAdvisory.js";
// TD-341（第 89 批 B/C）：run_status / lead_preflight 的 runner 缺席证明与
// 进程内节流缓存。缓存每 server 实例一份（闭包持有，跨工具共享）。
import { createRunnerGoneProofCache } from "../application/runnerGoneProof.js";
import {
  projectRunActivity,
  // M12-19: typed cursor-rejection signal + bounded recovery SSOT. The handler
  // classifies a rejected cursor by TYPE (instanceof CursorRejectedError) — never
  // by matching error strings — and folds it into the closed-set recovery payload
  // built from the SAME exported constants as the wire schema (no drift).
  CursorRejectedError,
  buildCursorRecovery,
} from "../application/runActivityProjection.js";
import { readRunActivity } from "../application/runActivity.js";
// M12-8B: bounded Lead progressive-disclosure metadata. The closed-set catalog,
// selection rules, and hard bounds (entry count + serialized-size cap) live in
// the ONE shared application module; the schema constants below are built from
// its exported caps so the MCP schema and the application enforcement cannot
// drift (same SSOT pattern as DELIVERY_READINESS_STATES / PACKAGING_FAILURE_CODES).
import {
  selectDrilldowns,
} from "../application/runDrilldowns.js";
// M12-12: Self-Describing Results. The frozen semantic-note catalog, pure
// selectors, and hard bounds (entry count + serialized-size cap) live in the
// ONE shared application module; the schema constants below are built from its
// exported caps + closed set so the MCP schema and the application enforcement
// cannot drift (same SSOT pattern as availableDrilldowns). The note text is
// static — never transcript/provider/path/prompt/command/session content.
import {
  selectSemanticNotes,
  getSemanticSummary,
  getSemanticNoteById,
} from "../application/runSemanticsNotes.js";
import { proveWorkspace } from "../application/workspaceBinding.js";
import { checkWorkspaceExpectation } from "../application/workspaceExpectation.js";
// 非绝对项目标签（只读范围显示——lead_preflight workspace.projectBucket
// 与 lead_preflight 的 projectBucket 投影共用同一派生式，不复制算法）。标签是绑定根
// 所属项目的；链接工作树取主工作树的项目（决定 0099 R8）。
import { projectBucketLabel } from "../projectIdentity.js";
import { readWindowsUserEnv } from "../application/credentialReadiness.js";
import {
  aggregateLeadPreflight,
} from "../application/leadPreflight.js";
// 0097 §4：派发受理回显所选车道一行事实（只陈列，不推荐；fail-open——画像读
// 失败或车道不在画像里时 laneFactsLine 返回 null，派发照常）。守卫边
//（laneFactsLine ← mcp/server.js）由 test/registry-roles/laneTraits.test.js 钉。
import { laneFactsLine } from "../application/laneFactsLine.js";
// 第 156 批：Owner 规则入口 + 此刻高峰快照（laneRules 单一构造；上限常量随
// 构造模块转出自 laneProfile SSOT）与派发 label（[车道] 任务名，标题取法与
// Owner 看板同源）。守卫边（laneRules ← mcp/server.js）同样由
// test/registry-roles/laneTraits.test.js 钉。
import {
  buildLaneRules,
  degradedLaneRules,
} from "../application/laneRules.js";
import {
  appendLabelHint,
} from "../application/dispatchLabel.js";
import { readServerBuildFacts } from "../application/serverBuildFacts.js";
import {
  listLeadPlaybooks,
  getLeadPlaybook,
  validatePlaybookSummaryList,
  validatePlaybookV1,
  PLAYBOOK_IDS,
} from "../application/playbookCatalog.js";
import {
  isValidRunId,
} from "../delivery.js";
import {
  isValidDiagnosisCode,
  ISOLATION_VIOLATION_REASONS,
  projectIsolationViolation,
} from "../diagnosis.js";
import { RUN_STATES, RECOVERY_CANDIDATE_KINDS, REVERIFY_FAILURE_CODES, TERMINAL_STATES } from "../transcript.js";
import {
  isValidCanonicalAgentId,
  safeProjectAgentId,
} from "../canonicalAgentId.js";
// M12-10 progressive-disclosure correction: the FROZEN tool surface. WAO exposes
// an always-registered tool surface (no profile, no flag, no restart); the
// exact tool count lives only in the SSOT. The single frozen definition lives
// in toolSurface.js; the tool-surface tests assert the live tools/list order
// is byte-equal to that SSOT, so this module and the SSOT cannot drift. No
// Host/runtime-name branching lives here.
import { TOOLS as FROZEN_TOOL_SURFACE } from "./toolSurface.js";


// 第 229 批（TD-410）：从 ./tools/ 导入本文件处理函数仍引用的声明（export … from
// 只转出、不建本地绑定——处理函数引用的名字必须同时 import）。
import {
  COLLECT_COMPACT_TOO_LARGE_GUIDANCE,
  COMMIT_HASH_SCHEMA,
  DELIVERY_PENDING_GUIDANCE,
  LANES_MERGE_UNAVAILABLE_TEXT,
  RUN_DISPATCH_INPUT,
  WORKSPACE_NOT_BOUND_TEXT,
  lanesMergeUnavailableTextOf,
  proveCallWorkspaceRoot,
  registryMigrationRequiredTextOf,
  withToolErrorTextEscape,
} from "./tools/shared.js";
import {
  CONTRACT_ADVISORIES_SCHEMA,
  DISPATCH_CREDENTIAL_MISSING_TEXT,
  DISPATCH_CWD_NOT_FOUND_TEXT,
  DISPATCH_ERROR_TEXT,
  DISPATCH_INVALID_ALLOWED_PATHS_TEXT,
  DISPATCH_INVALID_VERIFICATION_PATH_TEXT,
  DISPATCH_MODEL_OVERRIDE_CONFLICT_TEXT,
  DISPATCH_READ_ONLY_DELIVERY_CONFLICT_TEXT,
  DISPATCH_REASONING_OVERRIDE_CONFLICT_TEXT,
  DISPATCH_REUSE_BUSY_TEXT,
  RUN_DISPATCH_ANNOTATIONS,
  RUN_DISPATCH_DESCRIPTION,
  RUN_DISPATCH_INPUT_STRICT,
  RUN_DISPATCH_OUTPUT,
  buildDispatchAcceptedNextStep,
  dispatchExpectationMismatchText,
  dispatchLabelForReceipt,
  dispatchSelectorErrorText,
  laneRulesForReceipt,
} from "./tools/run_dispatch.js";
import {
  CONTRACT_CHECK_ERROR_TEXT,
  RUN_DISPATCH_CONTRACT_CHECK_ANNOTATIONS,
  RUN_DISPATCH_CONTRACT_CHECK_DESCRIPTION,
  RUN_DISPATCH_CONTRACT_CHECK_OUTPUT,
} from "./tools/run_dispatch_contract_check.js";
import {
  RUN_CONSULT_ANNOTATIONS,
  RUN_CONSULT_DESCRIPTION,
  RUN_CONSULT_ERROR_AFTER_DISPATCH_TEXT,
  RUN_CONSULT_ERROR_TEXT,
  RUN_CONSULT_INPUT,
  RUN_CONSULT_MODE_TEXT,
  RUN_CONSULT_OUTPUT,
  RUN_CONSULT_PAGE_WITHOUT_SEAT_TEXT,
  RUN_CONSULT_PAGING_IN_CREATE_TEXT,
  RUN_CONSULT_READ_ERROR_TEXT,
  RUN_CONSULT_RENDER_ERROR_TEXT,
  RUN_CONSULT_WAIT_MIN_MS,
  buildConsultSeatPageView,
  consultSeatPageMeasure,
} from "./tools/run_consult.js";
import {
  CONTINUE_CREDENTIAL_MISSING_TEXT,
  CONTINUE_ERROR_TEXT,
  CONTINUE_VERIFICATION_REQUIRED_TEXT,
  RUN_CONTINUE_ANNOTATIONS,
  RUN_CONTINUE_DESCRIPTION,
  RUN_CONTINUE_INPUT,
  RUN_CONTINUE_OUTPUT,
} from "./tools/run_continue.js";
import {
  CORRECT_ERROR_TEXT,
  RUN_CORRECT_ANNOTATIONS,
  RUN_CORRECT_DESCRIPTION,
  RUN_CORRECT_INPUT,
  RUN_CORRECT_OUTPUT,
} from "./tools/run_correct.js";
import {
  RUN_STATUS_ANNOTATIONS,
  RUN_STATUS_DESCRIPTION,
  RUN_STATUS_INPUT,
  RUN_STATUS_OUTPUT,
  STATUS_ERROR_TEXT,
  STATUS_WORKSPACE_MISMATCH_TEXT,
  isStringField,
} from "./tools/run_status.js";
import {
  COLLECT_CURSOR_REJECTED_TEXT,
  COLLECT_ERROR_TEXT,
  COLLECT_LIMIT,
  COLLECT_WORKSPACE_MISMATCH_TEXT,
  RUN_COLLECT_ANNOTATIONS,
  RUN_COLLECT_DESCRIPTION,
  RUN_COLLECT_INPUT,
  RUN_COLLECT_OUTPUT,
  collectPageConsistencyViolation,
} from "./tools/run_collect.js";
import {
  DIAGNOSE_ERROR_TEXT,
  DIAGNOSE_MAX_SIGNALS,
  DIAGNOSE_MAX_TYPE_CHARS,
  DIAGNOSE_WORKSPACE_MISMATCH_TEXT,
  RUN_DIAGNOSE_ANNOTATIONS,
  RUN_DIAGNOSE_DESCRIPTION,
  RUN_DIAGNOSE_INPUT,
  RUN_DIAGNOSE_OUTPUT,
  SAFE_DIAGNOSIS_EVENT_TYPES,
} from "./tools/run_diagnose.js";
import {
  DELIVERY_BOUNDED_WAIT_DEFAULT_MS,
  DELIVERY_QUERY_ERROR_TEXT,
  DELIVERY_QUERY_WORKSPACE_MISMATCH_TEXT,
  READINESS_ENUM,
  RUN_DELIVERY_ANNOTATIONS,
  RUN_DELIVERY_DESCRIPTION,
  RUN_DELIVERY_INPUT,
  RUN_DELIVERY_OUTPUT,
  VERIFICATION_GATE_VIEW_SCHEMA,
  buildRunDeliveryPayload,
  safeProjectAdoption,
  safeProjectIsolationFailure,
  selectDeliveryDrilldowns,
  selectDeliverySemanticNotes,
} from "./tools/run_delivery.js";
import {
  DELIVERY_DECIDE_ERROR_TEXT,
  DELIVERY_DECIDE_WORKSPACE_MISMATCH_TEXT,
  RUN_DELIVERY_DECIDE_ANNOTATIONS,
  RUN_DELIVERY_DECIDE_DESCRIPTION,
  RUN_DELIVERY_DECIDE_INPUT,
  RUN_DELIVERY_DECIDE_OUTPUT,
} from "./tools/run_delivery_decide.js";
import {
  DELIVERY_REVERIFY_ERROR_TEXT,
  DELIVERY_REVERIFY_WORKSPACE_MISMATCH_TEXT,
  RUN_DELIVERY_REVERIFY_ANNOTATIONS,
  RUN_DELIVERY_REVERIFY_DESCRIPTION,
  RUN_DELIVERY_REVERIFY_INPUT,
  RUN_DELIVERY_REVERIFY_OUTPUT,
} from "./tools/run_delivery_reverify.js";
import {
  DELIVERY_REPACKAGE_ERROR_TEXT,
  RUN_DELIVERY_REPACKAGE_ANNOTATIONS,
  RUN_DELIVERY_REPACKAGE_DESCRIPTION,
  RUN_DELIVERY_REPACKAGE_INPUT,
  RUN_DELIVERY_REPACKAGE_OUTPUT,
} from "./tools/run_delivery_repackage.js";
import {
  LANES_PROJECTION_OUTPUT,
  LEAD_PREFLIGHT_ANNOTATIONS,
  LEAD_PREFLIGHT_DESCRIPTION,
  LEAD_PREFLIGHT_INPUT,
  LEAD_PREFLIGHT_OUTPUT,
  SERVICE_ERROR_TEXT,
  projectCertEvidenceRows,
} from "./tools/lead_preflight.js";
import {
  RUN_STOP_ANNOTATIONS,
  RUN_STOP_DESCRIPTION,
  RUN_STOP_ERROR_TEXT,
  RUN_STOP_INPUT,
  RUN_STOP_OUTPUT,
  RUN_STOP_PRECONDITION_TEXT,
  RUN_STOP_TARGET_CHANGED_UNDER_LOCK_TEXT,
  RUN_STOP_WORKSPACE_MISMATCH_TEXT,
} from "./tools/run_stop.js";
import {
  RUN_AWAIT_RESULT_ANNOTATIONS,
  RUN_AWAIT_RESULT_DESCRIPTION,
  RUN_AWAIT_RESULT_ERROR_TEXT,
  RUN_AWAIT_RESULT_INPUT,
  RUN_AWAIT_RESULT_OUTPUT,
  RUN_AWAIT_RESULT_WORKSPACE_MISMATCH_TEXT,
} from "./tools/run_await_result.js";
import {
  RUN_ACTIVITY_ANNOTATIONS,
  RUN_ACTIVITY_CURSOR_REJECTED_TEXT,
  RUN_ACTIVITY_DESCRIPTION,
  RUN_ACTIVITY_ERROR_TEXT,
  RUN_ACTIVITY_INPUT,
  RUN_ACTIVITY_OUTPUT,
  RUN_ACTIVITY_RECOVERY,
  RUN_ACTIVITY_WORKSPACE_MISMATCH_TEXT,
} from "./tools/run_activity.js";
import {
  DELIVERY_REVIEW_ANNOTATIONS,
  DELIVERY_REVIEW_CURSOR_REJECTED_TEXT,
  DELIVERY_REVIEW_DESCRIPTION,
  DELIVERY_REVIEW_ERROR_TEXT,
  DELIVERY_REVIEW_INPUT,
  DELIVERY_REVIEW_OUTPUT,
  DELIVERY_REVIEW_WORKSPACE_MISMATCH_TEXT,
} from "./tools/run_delivery_review.js";
import {
  PLAYBOOK_DETAIL_ERROR_TEXT,
  PLAYBOOK_DETAIL_TEMPLATE,
  PLAYBOOK_MIME,
  PLAYBOOK_SUMMARY_ERROR_TEXT,
  PLAYBOOK_SUMMARY_URI,
  SEMANTICS_DETAIL_ERROR_TEXT,
  SEMANTICS_DETAIL_TEMPLATE,
  SEMANTICS_MIME,
  SEMANTICS_SUMMARY_ERROR_TEXT,
  SEMANTICS_SUMMARY_URI,
} from "./tools/resources.js";

export { withToolErrorTextEscape } from "./tools/shared.js";
export { dispatchSelectorErrorText } from "./tools/run_dispatch.js";
export { collectPageConsistencyViolation } from "./tools/run_collect.js";
export { DELIVERY_BOUNDED_WAIT_DEFAULT_MS, projectVerificationFailureSummary } from "./tools/run_delivery.js";

// Stable server identity advertised at initialize.
// R6-C3（席位 B）：version 不再手写（曾钉 "0.0.1"，与已发布 v0.1.0 不一致）——
// 从 package.json 动态读取（单一来源），发版自动同步。serverInfo 在 initialize
// 响应里，不在 m12-10 冻结的工具 wire 面（tools/list 逐字节 SSOT）内。
const SERVER_NAME = "wao-mcp";
const SERVER_VERSION = createRequire(import.meta.url)("../../package.json").version;

export function createWaoMcpServer({
  registryPath,
  runDir,
  globalWaitTimeout,
  workspaceRoot,
  // M11-7: injectable Windows user-env reader (default reads HKCU\Environment).
  // Used by lead_preflight worker readiness + run_dispatch pre-check. Injectable for tests.
  userEnvReader,
  // M11-11C: server-owned Lead session identity. Generated once per server
  // (stable across calls in one server = one Lead session) and threaded to
  // dispatchRun so reusable experts can resume the provider-native
  // conversation. Injectable for tests. A host restart starts a new identity
  // (fresh provider conversations) — never supplied by the model, never
  // returned via MCP.
  leadSession,
  getRegistryInventoryFn,
  // 0087：可注入的车道画像投影与 worker 上下文判定（测试缝，同
  // getRegistryInventoryFn 模式；缺省=聚合器默认读真实文件与真实 env/cwd）。
  laneProfilesFn,
  workerContextFn,
  // 0097 §4：可注入的派发回显行（测试缝，同 laneFactsLineFn 模式；缺省=真实
  // laneFactsLine——fail-open，返回 null 时受理回执不带 laneFacts）。
  laneFactsLineFn,
  // 第 156 批：可注入的 laneRules 构造（测试缝，同 laneFactsLineFn 模式；缺省=
  // buildLaneRules——单一构造，任何失败自降级 {rules:null,...}，受理回执照常）。
  laneRulesFn,
  // 第 147 批修正一：分支帽提示的只读采样 + 展示后记账（拆开，派发被拒不吞提示）。
  // 工厂缺省不采样（测试直接构造时绝不写真实 %LOCALAPPDATA%）；生产入口
  // src/mcp/stdio.js 注入真实 sampleDispatchResourceAdvisory。
  dispatchResourceAdvisorySampleFn = null,
  dispatchResourceAdvisoryCommitFn = commitDispatchResourceAdvisory,
  // 0045 §1.4：车道表读取缝（测试注入别名夹具；缺省 loadLanesConfig——生产恒读
  // 仓库 config/lanes.json）。派发目标解析与 consult 共用。
  loadLanesConfigFn,
  // pairedDefaultRegistryPathFn 注入缝删除——"默认注册表在哪里"由
  // registry.js 的 pairedDefaultRegistryPath() 单一回答；是否合并车道表不再看路径。
  // ADR-0032 修订（2026-09-22）：可注入的认证证据详情服务（默认真实
  // getCertificationEvidenceInventory；测试注伪用，同 getRegistryInventoryFn 模式）。
  getCertificationEvidenceFn,
  dispatchRunFn,
  // 0046 D10：认证门禁开关的测试注入缝（同 dispatchRunFn 模式——server-owned，
  // 模型不可经 tool args 触达）。缺省回落宿主 env（部署开关）。
  certGateOverride,
  getRunStatusFn,
  collectRunMessagesFn,
  // TD-121: injectable collect projection (test seam, same pattern as
  // dispatchRunFn). Defaults to the module-direct projectCollectResult;
  // lets causal tests inject an inconsistent page at the handler boundary to
  // prove the boundary consistency check fails closed.
  projectCollectResultFn,
  getRunDiagnosisFn,
  getRunDeliveryFn,
  getRunDeliveryReadinessFn,
  // TD-267: injectable verification-gate factory for run_delivery's pending
  // lease snapshot (defaults to the real machine gate; status() only).
  createVerificationGateFn,
  // M12-1S1: injectable candidate-inventory reader (defaults to the real
  // read-only kernel reader; threaded to the delivery services only when a
  // workspace binding authorizes the read).
  computeCandidateInventoryFn,
  decideRunDeliveryFn,
  stopRunFn,
  listRunsFn,
  // M12-3: injectable read-only composite (bounded wait + observation + terminal
  // compact). Defaults to the real service; threaded for transport tests.
  // （批 119：MCP 等待只剩 run_await_result，原 runWaitFn 注入缝随工具删除。）
  runAwaitResultFn,
  // M12-8: injectable shared read-only activity reader. Defaults to the real
  // service; workspace-bound — threaded only when a workspace binding authorizes
  // the read.
  readRunActivityFn,
  listLeadPlaybooksFn,
  getLeadPlaybookFn,
  getRunDeliveryReviewFn,
  // M12-1S2: injectable model-free delivery repackage service. Defaults to the
  // real service; threaded only when a workspace binding authorizes the read.
  getRunDeliveryRepackageFn,
  // M12-6 Package 3B2a: injectable audited unchanged-artifact re-verification
  // service. Defaults to the real service; workspace-bound — threaded only
  // when a workspace binding authorizes the read.
  runDeliveryReverifyFn,
  // M12-7: injectable Lead-authorized correction continuation service. Defaults
  // to the real service; workspace-bound + backend-capability-gated. Threaded
  // for transport tests.
  continueRunFn,
  // M12-16 / 第 165 批: injectable correction service. Defaults to the real
  // service; workspace-bound, channel fact from the run's first event. The
  // stop-then-continue path reuses the run_continue gates. Threaded for tests.
  correctRunFn,
  // M12-9: injectable advisory dispatch-contract precheck service. Defaults to
  // the real read-only service; threaded for transport tests.
  runDispatchContractCheckFn,
  // M13-r2: injectable council-consult service (create mode; read mode re-renders
  // from the group record with ZERO dispatch). consultsDir is a test seam: when it
  // is not given, records live in `runs/consults` under the state directory
  // (getWaoStateDir, decision 0111: a linked worktree's main worktree .wao) of the
  // call's expectedWorkspaceRoot (create mode always; read mode when supplied) or
  // the resolved default binding (read mode) — the same place the CLI uses with
  // --cwd <workspace>; a read with neither target nor binding refuses.
  runConsultFn,
  consultsDir,
  // M12-18: injectable bounded in-memory run-transcript cache. Defaults to a
  // fresh cache owned by THIS server instance. The SAME cache is shared by the
  // long-lived read-only query paths (lead_preflight's runs scans) — never
  // by decision/append/status/wait/collect/stop/reverify/correction paths. The
  // cache stores the smallest exact static run facts (extractRunFacts)
  // keyed/validated by file metadata; every query still re-applies the current
  // workspace binding, knownAgentIds, owner heartbeat, activeOnly, sorting and
  // limit against those facts.
  runSummaryCache,
  // TD-341（第 89 批 C2）：lead_preflight 的 runner 缺席证明探针注入缝（测试桩；
  // 缺省走共享证明入口 + 本实例节流缓存）。
  leadPreflightRunnerGoneProbe,
  // TD-341（续修 5）：runner 缺席证明 deps 注入缝（run_status 与 lead_preflight
  // 共用）。缺省空对象 = 生产接线（读器用 settle 的默认实现）；测试注入桩
  //（runnerScanFn/identifyFn 等），不起任何真实进程扫描。不影响工具面
  // schema/描述。
  runnerGoneDeps: injectedRunnerGoneDeps,
}) {
  // M12-18: one cache instance per server. Handlers receive a facts reader
  // that serves the metadata-validated run facts; listRuns re-applies the
  // current binding, registry, knownAgentIds, heartbeat and filters against them per query.
  const summaryCache = runSummaryCache ?? createRunSummaryCache();
  const cachedRunFactsReader = (filePath) => summaryCache.read(filePath);
  // TD-341：runner 缺席证明的进程内节流缓存（run_status 与 lead_preflight 共享；
  // 键含转录最后 seq，TTL 见 runnerGoneProof.js）。
  const runnerGoneProofCache = createRunnerGoneProofCache();
  // 证明 deps（只在这里接线）。缺省空对象 = 生产接线（读器用 settle 的默认
  // 实现）；测试经 runnerGoneDeps 注入桩（续修 5）。
  const runnerGoneDeps = injectedRunnerGoneDeps ?? {};
  // 0046 §5 步⑨（D10 认证清单门禁——部署级开关，默认关）公共判定（三席会审双洞
  // 修补：run_dispatch 与 run_consult 共用；成员资格=selectCertRecord 双空间命中
  // 且 status ∈ {certified, conditional}——例外条款族的 conditional 是常态；新鲜度
  // 不进门，保持展示）。台账缺失/不可读/键空间不对=门开着时 fail-closed。
  // WAO_MCP_REQUIRE_CERTIFIED 在宿主进程 spawn 时定格，模型不可经 tool args 翻转。
  // CLI 保持 Owner/Lead 特权通道（认证 drill 经 CLI 自举——全局门=自举悖子）。
  // 返回 null=门关；[]=全过；非空=不在清单的 lane 名单（调用方零派发拒绝）。
  const certGateFailingLanes = async (laneIds, lanesMergeDoc) => {
    // 0064 注入缝补（并发测试雷）：测试经 certGateOverride 定门（进程级 env 会被
    // 并行测试文件互相踩——实测 model-override 用例被隔壁文件的门误伤）。部署面
    // 语义不变：env 宿主定格、tool args 不可达。
    const gateOn = certGateOverride !== undefined
      ? certGateOverride === true
      : process.env.WAO_MCP_REQUIRE_CERTIFIED === "1";
    if (!gateOn) return null;
    let summary = null;
    let ledgerState = "ok";
    try {
      summary = JSON.parse(await readFile(join(runDir, "reliability-summary.json"), "utf8"));
      if (summary?.ledgerKeySpace !== "lane-v1") ledgerState = "keyspace";
    } catch {
      ledgerState = "unreadable";
    }
    if (ledgerState !== "ok") return [...laneIds]; // fail-closed：全部按不在清单拒
    let registryForGate = null;
    try {
      registryForGate = await readRegistry(registryPath, lanesMergeDoc);
    } catch (error) {
      // 旧格式注册表不是"没有认证记录"——交给调用方给具名拒绝 + 迁移命令。
      if (String(error?.message ?? "").includes("registry_migration_required")) throw error;
      registryForGate = null;
    }
    const failing = [];
    for (const id of laneIds) {
      let record = null;
      let agent = null;
      try {
        agent = registryForGate?.getAgent(id) ?? null;
        record = agent ? selectCertRecord(summary, agent, id) ?? null : null;
      } catch {
        record = null;
      }
      // opus 补席审计盲区修（Owner 2026-10-06 追认，0046 附录 B）：持久 effort 漂移
      // 的机制约束——记录 executionProfile.effort（已知时）与车道当前 reasoning.effort
      // 不一致=不在清单（一次性 reasoning 覆盖已拒，配置漂移不能成为旁路）。
      // 三态纪律同 TD-186：null≡null（通道不可表达）；画像未记录 effort（legacy）
      // =不可判定，不按 mismatch 猜（比对跳过，status 语义不变）。
      let effortDrifted = false;
      const profileEffort = record?.executionProfile?.effort;
      if (record !== null && typeof profileEffort === "string") {
        const laneEffort = agent?.reasoning?.effort ?? null;
        effortDrifted = laneEffort !== profileEffort;
      } else if (record !== null && profileEffort === null) {
        const laneEffort = agent?.reasoning?.effort ?? null;
        effortDrifted = laneEffort !== null;
      }
      const inList = record !== null
        && (record.status === "certified" || record.status === "conditional")
        && !effortDrifted;
      if (!inList) failing.push(id);
    }
    return failing;
  };
  // M12-25: the default inventory service is the PARTIAL projection — it returns
  // valid agents + bounded safe per-entry issues, so one malformed entry never
  // hides the healthy workers. (An injected getRegistryInventoryFn may return
  // either the legacy bare array or the {agents, issues, issuesTruncated} shape;
  // lead_preflight normalizes accordingly.) The strict
  // getRegistryInventory is still exported for CLI `registry list`/`validate`.
  const service = getRegistryInventoryFn ?? getRegistryInventoryWithIssues;
  // ADR-0032 修订（2026-09-22）：按需认证证据详情服务（与 CLI 共用同一判断）。
  const certEvidenceService = getCertificationEvidenceFn ?? getCertificationEvidenceInventory;
  // M11-7: the Windows user-env reader for credential readiness. Defaults to
  // the real reader (PowerShell HKCU\Environment); tests inject a fake.
  const resolveUserEnv = userEnvReader ?? readWindowsUserEnv;
  // M11-11C: server-owned Lead session identity — stable for the lifetime of
  // this server (one Lead session), injectable for tests. Host restart yields
  // a new identity, which starts fresh provider conversations for reusable
  // experts (the opaque uuid is derived from this identity).
  const resolveLeadSession = (typeof leadSession === "string" && leadSession.length > 0)
    ? leadSession
    : randomUUID();
  const dispatcher = dispatchRunFn ?? dispatchRun;
  const readLanesDoc = typeof loadLanesConfigFn === "function" ? loadLanesConfigFn : loadLanesConfig;
  // 任何 --registry 都与本安装 config/lanes.json 合成（不再有默认/
  // 外来配对判定）。各工具处理器**一次请求恰读一次**车道表（requestLanesDoc）；
  // 本函数只服务无请求上下文的零散读取面（各读一次即止）。
  const serverLanesDoc = () => readLanesDoc();
  const statusService = getRunStatusFn ?? getRunStatus;
  const collectService = collectRunMessagesFn ?? collectRunMessages;
  const diagnosisService = getRunDiagnosisFn ?? getRunDiagnosis;
  const deliveryQueryService = getRunDeliveryFn ?? getRunDelivery;
  const deliveryReadinessService = getRunDeliveryReadinessFn ?? getRunDeliveryReadiness;
  const candidateInventoryReader = computeCandidateInventoryFn ?? computeCandidateInventory;
  const deliveryDecideService = decideRunDeliveryFn ?? decideRunDelivery;
  const stopService = stopRunFn ?? stopRun;
  const listRunsService = listRunsFn ?? listRuns;
  const runAwaitResultService = runAwaitResultFn ?? runAwaitResult;
  const runActivityReader = readRunActivityFn ?? readRunActivity;
  const playbookListService = listLeadPlaybooksFn ?? listLeadPlaybooks;
  const playbookGetService = getLeadPlaybookFn ?? getLeadPlaybook;
  const deliveryReviewService = getRunDeliveryReviewFn ?? getRunDeliveryReview;
  const deliveryRepackageService = getRunDeliveryRepackageFn ?? runDeliveryRepackage;
  const deliveryReverifyService = runDeliveryReverifyFn ?? runDeliveryReverify;
  // TD-215（2026-10-06 三方会审收敛：「限时等待，超时返回 pending」，非受理即回执）：
  // 长验证（全套 ~13min）必然超过宿主传输上限（zcode 插件 660s）——占住传输层只会
  // 产生 TransportError+人工轮询舞（当日两案）。有界等待内完成=同步返回既有契约；
  // 超时=status:"pending" 回执（output schema 增 status 枚举——会审批准的契约最小
  // 扩展；窗内完成=status:"ok" 同步契约原样）。可调：WAO_DELIVERY_WAIT_MS。
  const DELIVERY_BOUNDED_WAIT_MS = (() => {
    const raw = Number.parseInt(String(process.env.WAO_DELIVERY_WAIT_MS ?? ""), 10);
    return Number.isFinite(raw) && raw > 0 ? raw : DELIVERY_BOUNDED_WAIT_DEFAULT_MS;
  })();
  // 补席审计修正：窗内完成即清 timer（否则拖住进程到窗口尽头——实测每个走默认
  // 窗的测试文件多挂 ~5min）；超窗后服务侧若 reject，吞掉并记录（pending 文案不再
  // 无条件声称"验证继续"——迟失败经 run_delivery 可见）。
  const withBoundedWait = (servicePromise, { runId, op }) => new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve({ __boundedWaitPending: true, runId, op });
    }, DELIVERY_BOUNDED_WAIT_MS);
    servicePromise.then(
      (v) => { if (!settled) { settled = true; clearTimeout(timer); resolve(v); } },
      (e) => {
        if (!settled) { settled = true; clearTimeout(timer); resolve(e); }
        // 已 pending：迟 reject 吞掉（服务侧失败事实经 run_delivery 落定，Lead 轮询可见）
      },
    );
  });
  const continueService = continueRunFn ?? continueRun;
  const correctService = correctRunFn ?? correctRun;
  const contractCheckService = runDispatchContractCheckFn ?? runDispatchContractCheck;
  // M13-r2: council consult wiring. The service receives the server's dispatcher
  // (the SAME injectable dispatchRunFn seam every dispatch-bearing tool uses);
  // the READ mode below never threads it — zero dispatch is structural there.
  const consultService = runConsultFn ?? runConsult;
  // TD-341：lead_preflight 的 runner 缺席证明探针注入缝（测试桩；缺省走共享
  // 证明入口，见 leadPreflight.js Section 3b）。
  const leadPreflightRunnerGoneProbeFn = leadPreflightRunnerGoneProbe;

  // M12-7: backend capability resolver for the continuation service's
  // supportsSessionReuse gate (and M12-16 correctable). 2026-10-04 drift fix:
  // construction DELEGATES to the shared factory — the previous hand-mirrored
  // five-backend list (a "mirror" of the factory predating kimi-web/zcode/
  // deepseek-acp) returned null for those backends and refused continuable/
  // correctable dispatches on seats whose backends DO declare the capability
  // (consult_20261004192559512mefa3k; parity pin in mcpRunDispatch.test.js).
  // The wrapper owns ONE contract the factory deliberately does not: unknown
  // backend ids collapse to null (fail-closed for capability gating) instead
  // of the factory's throw. Reads declared capability booleans only; backend
  // construction is side-effect-free. Never branches on the runtime name.
  function resolveBackendFor(agent) {
    if (!KNOWN_BACKENDS.includes(agent?.backend)) return null;
    return factoryBackendFor(agent);
  }

  /**
   * Build the SDK-native readiness keepalive hook used by run_delivery's
   * bounded wait. No progress token means no notifications.
   * Notification transport failure is owned by the application wait service,
   * which treats the side channel as best-effort and preserves observation.
   */
  function makeDeliveryProgressPoll(extra) {
    const progressToken = extra?._meta?.progressToken;
    const hasKeepalive = progressToken !== undefined && progressToken !== null
      && typeof extra?.sendNotification === "function";
    if (!hasKeepalive) return undefined;
    return async ({ fraction }) => {
      const progress = Math.max(1, Math.floor(fraction * 100));
      await extra.sendNotification({
        method: "notifications/progress",
        params: { progressToken, progress, total: 100 },
      });
    };
  }

  // TD-267：验证 pending 时并入验证闸租约快照（与 CLI runs delivery 同一份推导）；
  // 查不到或形状不合就省略，不让附加信息拖垮查询。
  async function attachVerificationGate(payload, view, runId) {
    const gate = await describePendingVerificationGate(view, runId, { createGate: createVerificationGateFn });
    const parsed = gate ? VERIFICATION_GATE_VIEW_SCHEMA.safeParse(gate) : null;
    if (parsed?.success) payload.verificationGate = parsed.data;
  }

  const mcp = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    { version: SERVER_VERSION },
  );

  // M12-10: every tool is ALWAYS registered (no profile gate, no flag, no
  // restart). This uses only the SDK's public registerTool API (no private
  // fields). Each registered name is recorded so a construction-time self-check
  // ties the live surface to the frozen toolSurface.js SSOT (count + set +
  // registration order) — if the two drift, server construction fails loudly
  // rather than emitting a tool list that disagrees with the SSOT.
  const registered = [];
  // TD-319：所有 handler 经 withToolErrorTextEscape 包装——isError 文本与抛错
  // message 统一转义后再上 wire（有意分行的错误文本以行数组给出，逐行转义）。
  const register = (name, metadata, handler) => {
    registered.push(name);
    mcp.registerTool(name, metadata, (args, extra) => withToolErrorTextEscape(handler, args, extra));
  };

  /**
   * Resolve the workspace binding using the authority precedence:
   *   1. MCP client roots/list — exactly one valid file:// root
   *   2. Explicit workspaceRoot (server startup --workspace-root, legacy default)
   *   3. Otherwise: not bound (fail closed)
   *
   * Every resolution re-proves via proveWorkspace (no cached identity).
   * 批 119：会话级选择档（原 lead-session 来源）已随其工具真删除——服务实例
   * 不再持有任何共享的项目选择状态；按调用的目标根（expectedWorkspaceRoot）
   * 由 proveCallWorkspaceRoot 单独证明，不经此函数。
   *
   * Returns { bound, source, root, gitHead, dirty } or { bound: false }.
   */
  async function resolveWorkspaceBinding() {
    // Priority 1: MCP client roots
    try {
      // Guard: only query roots if the client declared a roots capability at
      // initialize. A raw JSON-RPC client (or one without roots support) never
      // responds to roots/list, which would hang indefinitely — so we skip the
      // round-trip entirely when the capability is absent and fall through.
      const remoteCaps = mcp.server?.getClientCapabilities?.() ?? {};
      if (!remoteCaps || !remoteCaps.roots) {
        throw new Error("client did not declare roots capability");
      }
      // Use the MCP SDK's native request timeout/cancellation (timeout +
      // maxTotalTimeout). The SDK owns the timer and cleanup — no hand-rolled
      // Promise.race + setTimeout that would leak a dangling timer or leave the
      // underlying roots/list request hanging on timeout.
      const result = await mcp.server.listRoots(undefined, {
        timeout: 5000,
        maxTotalTimeout: 5000,
      });
      const roots = Array.isArray(result.roots) ? result.roots : [];
      if (roots.length === 1) {
        const root = roots[0];
        const uri = root?.uri;
        if (typeof uri === "string" && uri.startsWith("file:///")) {
          // Convert file:// URI to filesystem path
          const { fileURLToPath } = await import("node:url");
          let pathStr;
          try {
            pathStr = fileURLToPath(uri);
          } catch {
            pathStr = null;
          }
          if (pathStr) {
            const proof = proveWorkspace(pathStr);
            return { bound: true, source: "mcp_root", ...proof };
          }
        }
      }
      // 0 roots, >1 roots (multi-workspace deferred), or invalid root: fall
      // through to server_config rather than returning unbound, so a startup
      // --workspace-root still binds when the client advertises no/empty roots.
    } catch {
      // Client does not support roots, or roots/list failed/timed out — fall through.
    }

    // Priority 2: explicit server config (startup --workspace-root, legacy default)
    if (workspaceRoot) {
      try {
        const proof = proveWorkspace(workspaceRoot);
        return { bound: true, source: "server_config", ...proof };
      } catch {
        return { bound: false, unboundReason: "server_config_git_proof_failed" };
      }
    }

    // No usable authority (mcp_root failures collapse here via fall-through).
    return { bound: false, unboundReason: "no_workspace_authority" };
  }

  async function resolveReadWorkspaceBinding(expectedWorkspaceRoot) {
    if (expectedWorkspaceRoot !== undefined) {
      const target = proveCallWorkspaceRoot(expectedWorkspaceRoot);
      if (target.error) return { error: target.error };
      return { binding: { bound: true, source: "call_target", ...target.proof } };
    }
    return { binding: await resolveWorkspaceBinding() };
  }

  // 决定 0129：registry_list 工具已删（Owner 批准的真删除式减面，20→17）。
  // 能力并入下方 lead_preflight：workers[] 条目与原 AGENT_ENTRY 同一 schema
  //（不设比原工具更紧的上限）、可选 detail=certificationEvidence 返回证据行、
  // CLI `wao registry list` 照旧。

  // 批 119：MCP 绑定状态查询与会话级项目选择两个工具已真删除（Owner 批准的
  // 减面，23→20）。绑定事实改由 lead_preflight.workspace 投影；每实例共享的
  // 会话选择不复存在——读类工具按调用带 expectedWorkspaceRoot。

  register(
    "lead_preflight",
    {
      description: LEAD_PREFLIGHT_DESCRIPTION,
      inputSchema: LEAD_PREFLIGHT_INPUT,
      outputSchema: LEAD_PREFLIGHT_OUTPUT,
      annotations: LEAD_PREFLIGHT_ANNOTATIONS,
    },
    async ({ expectedWorkspaceRoot, detail, recentRuns }) => {
      // M11-8A: advisory single-call preflight. 批 119（A3）：可选
      // expectedWorkspaceRoot 用 proveCallWorkspaceRoot 当场证明、只作用于这一
      // 次调用（source "call_target"）、不写任何共享状态（服务实例已无会话选择
      // 可写）。证明失败返回其固定文案，isError 且无 structuredContent——绝不
      // 回落到 roots/启动配置展示别的项目的运行、待办等内容。省略时按
      // MCP roots → 启动配置解析缺省绑定；解析器本身抛错时传 null，聚合器报
      // workspace=unknown（不伪造 known-unbound）。
      let workspaceBinding = null;
      if (expectedWorkspaceRoot !== undefined) {
        const target = proveCallWorkspaceRoot(expectedWorkspaceRoot);
        if (target.error) {
          return { isError: true, content: [{ type: "text", text: target.error }] };
        }
        workspaceBinding = { bound: true, source: "call_target", ...target.proof };
      } else {
        try {
          workspaceBinding = await resolveWorkspaceBinding();
        } catch {
          workspaceBinding = null;
        }
      }
      // 决定 0129：原 registry_list detail 的承接——仅在显式请求时读证据，且
      // 先于聚合器（证据服务抛错/形状违约 ⇒ 整次调用 fail-closed 到固定错误
      // 文本：请求了详情却静默省略，会被读成"查过了、没有证据行"（伪事实）；
      // 即便聚合器随后也失败，这一失败也如实上抛，不吞）。默认调用零额外读。
      // b158a 修复一：一次 preflight 恰读一次车道表（名册/认证证据/残留事实行共用）。
      const preflightLanesDoc = serverLanesDoc();
      let certEvidence = null;
      if (detail === "certificationEvidence") {
        try {
          certEvidence = projectCertEvidenceRows(
            await certEvidenceService({ registryPath, runDir, lanesMergeDoc: preflightLanesDoc }),
          );
        } catch {
          return {
            isError: true,
            content: [{ type: "text", text: SERVICE_ERROR_TEXT }],
          };
        }
      }
      // M11-8A closeout (P3/truth): read the registry EXACTLY ONCE. Capture the
      // outcome (snapshot or failure) and pass a resolver that replays THAT
      // outcome — never lets the aggregator fall back to a second default read.
      // This prevents first-fail/second-success skew between workers and
      // knownAgentIds. b158a 修复一：一次 preflight 恰读一次车道表——名册/认证
      // 证据/残留事实行共用同一份（停用时事实行不给出）。
      let inventorySnapshot = null;
      let inventoryFailed = false;
      try {
        const rawSnapshot = await service({ registryPath, runDir, userEnvReader: resolveUserEnv, lanesMergeDoc: preflightLanesDoc });
        // M12-25B: normalize through the SINGLE shared shape. Accepts the legacy
        // bare-array AND the partial {agents, issues, issuesTruncated} shapes;
        // THROWS on null/malformed → inventoryFailed (the aggregator then reports
        // workers=unknown, NEVER observed-empty). Idempotent, so the replayed
        // normalized snapshot is accepted as-is by the aggregator's normalize.
        inventorySnapshot = normalizeInventoryResult(rawSnapshot);
      } catch {
        inventoryFailed = true;
      }
      // M12-25: knownAgentIds derive from the VALID agents only (malformed
      // entries are not known agents). On failure knownAgentIds is [] (degraded
      // validation — run agentIds show as 'unknown'), which is NOT a workers
      // "observed" claim. The inventoryResolver replays the SAME normalized
      // snapshot — including its issues — so the aggregator threads them through
      // without a second read.
      const knownAgentIds = inventoryFailed ? [] : inventorySnapshot.agents.map((a) => a.id);
      // Replay the single outcome: success → return the normalized snapshot;
      // failure → throw (so the aggregator marks workers=unknown). Never
      // undefined (which would trigger a fallback re-read).
      const inventoryResolver = inventoryFailed
        ? async () => { throw new Error("registry snapshot failed"); }
        : async () => inventorySnapshot;
      let payload;
      try {
        payload = await aggregateLeadPreflight({
          workspaceBinding,
          registryPath,
          runDir,
          userEnvReader: resolveUserEnv,
          lanesMergeDoc: preflightLanesDoc,
          getRegistryInventoryFn: inventoryResolver,
          // Server-build drift facts (the git subprocess lives in
          // serverBuildFacts.js; the aggregator only consumes the result).
          serverBuildFactsFn: readServerBuildFacts,
          // 0087: lane-profile injection seams (same pattern as
          // getRegistryInventoryFn — production defaults live in the
          // aggregator; tests replay synthetic projections/contexts).
          ...(typeof laneProfilesFn === "function" ? { laneProfilesFn } : {}),
          ...(typeof workerContextFn === "function" ? { workerContextFn } : {}),
          listRunsFn: (workspaceBinding && workspaceBinding.bound)
            ? (args) => listRunsService({ ...args, knownAgentIds, readSummaryFn: cachedRunFactsReader })
            : undefined,
          // 决定 0129：按需 recentRuns 节（原 runs_list 的承接）——不传 = 聚合器
          // 不扫描、输出无该键；传了（哪怕 {}）= 请求，聚合器按 limit/activeOnly
          // 解析（limit 缺省 50、上限 100；activeOnly 先筛活动再截断）。
          ...(recentRuns !== undefined ? { recentRuns } : {}),
          // TD-341：runner 缺席证明（unresolved 候选 → open item 行）的读器、
          // 缓存与测试注入缝（preflight 级 probe 桩；缺省走共享证明入口）。
          runnerGoneDeps,
          runnerGoneCache: runnerGoneProofCache,
          ...(typeof leadPreflightRunnerGoneProbeFn === "function"
            ? { runnerGoneProbeFn: leadPreflightRunnerGoneProbeFn }
            : {}),
        });
        // 0087: settle the lanes section INDEPENDENTLY before the full output
        // validation — a projection that fails the sub-schema is nulled with
        // one bounded observation and must NEVER degrade the whole preflight
        // (the other sections are untouched; complete is not a lanes input).
        if (payload && payload.lanes != null) {
          const lanesCheck = LANES_PROJECTION_OUTPUT.safeParse(payload.lanes);
          if (!lanesCheck.success) {
            payload.lanes = null;
            if (Array.isArray(payload.observations) && payload.observations.length < 64) {
              payload.observations.push("lane profiles projection failed output validation — use wao lanes");
            }
          }
        }
        // 决定 0129：请求了详情 ⇒ 证据行必在（读已成功；parse 的闭集校验兜底）。
        if (certEvidence != null) {
          payload.certificationEvidence = certEvidence;
        }
        // Validate AND return the parsed safe object — not the raw payload.
        // parse() with strict schemas strips any internal-only / unknown fields
        // so the Lead never sees fields that bypassed the output contract.
        payload = LEAD_PREFLIGHT_OUTPUT.parse(payload);
      } catch {
        // Even aggregate failure must NOT block independent tools, and must NOT
        // fake unknown as known-empty/false. Return null for unreadable sections.
        const fallback = {
          workspace: null,
          workers: null,
          // M12-25: no partial-inventory issues derivable on aggregate failure.
          registryIssues: [],
          registryIssuesTruncated: false,
          activeRuns: null,
          activeRunCount: null,
          activeRunsTruncated: false,
          unresolvedRunCount: null,
          // 0087: no lane profiles derivable on aggregate failure.
          lanes: null,
          // 152 批：now 与 lanes 同源——聚合失败同样 null（不单独读时钟）。
          now: null,
          observations: [],
          warnings: ["lead_preflight could not aggregate — retry this call; sections settle independently"],
          manualChecks: [
            "wao registry list — verify worker certification + credential availability",
            "wao runs list — verify the workspace binding and active runs independently",
          ],
          checkStatus: { workspace: "unknown", workers: "unknown", activeRuns: "unknown" },
          complete: false,
          // 决定 0129（会审修正）：请求了 recentRuns 就如实给 null（读不出），
          // 让 Lead 能区分"没请求"（键缺席）与"请求了但读不出"（null）。
          ...(recentRuns !== undefined ? { recentRuns: null } : {}),
        };
        // 请求了详情且证据已成功读出 ⇒ fallback 也如实带上（伪省略同样不可接受）。
        if (certEvidence != null) {
          fallback.certificationEvidence = certEvidence;
        }
        return {
          content: [{ type: "text", text: JSON.stringify(fallback) }],
          structuredContent: fallback,
        };
      }
      return {
        content: [{ type: "text", text: JSON.stringify(payload) }],
        structuredContent: payload,
      };
    },
  );

  register(
    "run_dispatch",
    {
      description: RUN_DISPATCH_DESCRIPTION,
      inputSchema: RUN_DISPATCH_INPUT_STRICT,
      outputSchema: RUN_DISPATCH_OUTPUT,
      annotations: RUN_DISPATCH_ANNOTATIONS,
    },
    async ({ agentId, prompt, lane, role, delivery, expectedGitHead, expectedDirty, expectedWorkspaceRoot, executionProfileId, readOnly, fresh, model, reasoning, taskType }) => {
      // 0047 L1：防向下派发门（worker 会话拉起的 MCP 服务实例在 side effect 前被拒；
      // 判定 SSOT=nestedDispatchGuard，与 RunManager.start 同一函数零分叉）。
      try {
        assertNotNestedDispatchContext();
      } catch (e) {
        return { isError: true, content: [{ type: "text", text: String(e.message) }] };
      }
      // 0045 §1.4 第 5 步：派发目标选择器（{agentId} 或 {lane, role} 二选一闭集，
      // dispatchResolution 单一真相）。lane/role 在场或 agentId 缺席→解析；错误=
      // 固定文案带闭集码+完整合法全集（≤32 项截断指向 lead_preflight workers），零派发。
      let effectiveAgentId = agentId;
      let resolvedLane;
      let resolvedRole;
      let resolvedRoleId;
      let resolvedFrom;
      // 0097 §4：回显行用解析所得车道键（explicit/alias 都有 laneId；agentId 直派
      // 时席位键即车道键）。laneFactsLine 只陈列事实，fail-open。
      let factsLaneId = agentId;
      // 一次请求恰读一次车道表——选车道/合同预检/认证门/派发共用同一
      // 个对象（任何路径都合成）。这份表的哈希经 --lanes-merge 交给 detached
      // runner（runDispatch 内部）。
      const requestLanesDoc = readLanesDoc();
      const requestLanesMergeDoc = requestLanesDoc;
      {
        // 决定 0114 修订：仅 {agentId} 的旧形态也要过解析器——别名必须解析成
        // 车道+别名角色执行（否则 runner 拿不到 --role，材料两侧不同源）。
        // 解析器不可用/不认的旧 agentId 回落既有 dispatchRun 语义；显式
        // {lane,role} 或解析器错误仍按既有固定选择器文案拒绝。
        let resolution = null;
        try {
          const lanesDoc = requestLanesDoc;
          // b158a：解析输入用生效条目（与随后 dispatchRun/runner 同一份配置）。
          const registry = await readRegistry(registryPath, requestLanesMergeDoc);
          const registryAgents = Object.fromEntries(registry.listAgents().map((a) => [a.id, a]));
          resolution = resolveDispatchTarget({
            agentId, lane, role,
            lanesDoc, registryAgents, roleLibrary: listRoleLibrary(),
          });
        } catch (error) {
          // b158a 修复一：车道表不可用是具名拒绝，纯 {agentId} 路径也不折成通用
          // 失败（否则认证门/派发前的同一条错误会被吞掉或改写）。
          const lanesText = lanesMergeUnavailableTextOf(error);
          if (lanesText !== null) {
            return { isError: true, content: [{ type: "text", text: lanesText }] };
          }
          if (lane !== undefined || role !== undefined || agentId === undefined) throw error;
        }
        if (resolution && resolution.kind === "error") {
          // 显式 {lane,role} / 无目标 / 非法字母表：保持既有固定选择器文案。
          if (lane !== undefined || role !== undefined || agentId === undefined) {
            return {
              isError: true,
              content: [{ type: "text", text: dispatchSelectorErrorText(resolution) }],
            };
          }
          // 仅 {agentId} 的旧调用：解析器不认时回到旧语义（registry/形状门裁决），
          // 但合法规范 id 仍保持字节兼容。
          if (!isValidCanonicalAgentId(agentId)) {
            return {
              isError: true,
              content: [{ type: "text", text: DISPATCH_ERROR_TEXT }],
            };
          }
          resolution = null;
        }
        if (resolution) {
          if (resolution.source === "explicit" || resolution.source === "alias") {
            effectiveAgentId = resolution.agentId; // 接线席位（过渡）；runner 侧重解析生效
            // 决定 0114 修订：别名与显式都按“车道 + 角色”执行——同一解析结果
            // 同时进 runner 的 --lane/--role 与冻结材料，别名再保留来源注记。
            resolvedLane = resolution.laneId;
            resolvedRole = resolution.roleId;
            resolvedFrom = resolution.source === "alias" ? "alias" : undefined;
          }
          // 0045 W4b：生效复用策略按执行角色取（别名/显式同一角色值）。
          resolvedRoleId = resolution.roleId ?? undefined;
          if (typeof resolution.laneId === "string") factsLaneId = resolution.laneId;
        }
      }
      const agentIdInput = effectiveAgentId;
      // 0046 §5 步⑨（D10 认证清单门禁——部署级开关，默认关）：
      // WAO_MCP_REQUIRE_CERTIFIED=1 时，MCP 边界的 run_dispatch 只放行认证清单
      // 成员（成员资格=selectCertRecord 双空间命中且 status ∈ {certified,
      // conditional}——例外条款族的 conditional 是常态；新鲜度不进门，保持展示）。
      // 语义边界（会审三席共识）：门禁只驻 MCP 边界（模型可达面）——CLI 保持
      // Owner/Lead 特权通道（认证 drill 本身经 CLI 自举，全局门=自举悖论）；
      // 台账缺失/不可读=门开着时 fail-closed；环境变量在宿主进程 spawn 时定格，
      // 模型不可经 tool args 翻转。翻转/回退：setx WAO_MCP_REQUIRE_CERTIFIED 1
      // （或删除该变量回退）+ 重启宿主。这是 ADR 0018"advisory 非门禁"的 0046 §1.4
      // 部署级修订（Owner 指令：派发只派认证清单中的），非全局翻默认。
      {
        // 0046 收口补丁（三席会审双洞之一，opus 席复现）：门开时拒绝 per-dispatch
        // model 覆盖——否则可借已认证车道跑未认证模型（P1-1 互斥先例的门禁继承）。
        // reasoning 覆盖是否同拒待 Owner 裁定（0046 把 effort 调整定为 delta 重取证，
        // 同族推理适用，但按纪律不擅自扩闭集）。failing !== null 即门开。
        let failing;
        try {
          failing = await certGateFailingLanes([agentIdInput], requestLanesMergeDoc);
        } catch (error) {
          const migrationText = registryMigrationRequiredTextOf(error);
          if (migrationText !== null) {
            return { isError: true, content: [{ type: "text", text: migrationText }] };
          }
          throw error;
        }
        if (failing !== null && failing.length > 0) {
          return {
            isError: true,
            content: [{
              type: "text",
              text: `run_dispatch refused by the certification-list gate (WAO_MCP_REQUIRE_CERTIFIED=1): `
                + `lane ${failing.join(", ")} has no certified/conditional record in the certification ledger. `
                + "Dispatch only dispatches list members. "
                + "Certify via the CLI privileged channel (npm run reliability -- --agent <lane>), then retry. "
                + "The gate is deployment-level and MCP-boundary only; it cannot be changed from tool arguments.",
            }],
          };
        }
        if (failing !== null && model !== undefined) {
          return {
            isError: true,
            content: [{
              type: "text",
              text: "run_dispatch refused by the certification-list gate (WAO_MCP_REQUIRE_CERTIFIED=1): "
                + "per-dispatch model override is mutually exclusive with the gate (a certified lane id cannot "
                + "vouch for an unlisted model — P1-1 precedent). Remove the model override, or certify a dedicated lane.",
            }],
          };
        }
        // B1（Owner 2026-10-06 批）：reasoning(effort) 覆盖同拒——**政策取向而非指纹
        // 推论**（身份指纹=四元组，effort 有意不进指纹；b158a 起 effort 的配置来源
        // 是车道表，这里只做持久配置漂移的门禁比对）：
        // 已认证记录不能为未取证的执行参数背书（0046 §1.9 effort 调整=delta 重取证）。
        // 持久配置漂移的同族机制约束=门禁侧 effort 比对（见 certGateFailingLanes，
        // opus 补席审计盲区修，Owner B1 批复精神延伸）。
        if (failing !== null && reasoning !== undefined) {
          return {
            isError: true,
            content: [{
              type: "text",
              text: "run_dispatch refused by the certification-list gate (WAO_MCP_REQUIRE_CERTIFIED=1): "
                + "per-dispatch reasoning override is mutually exclusive with the gate — a certified record "
                + "cannot vouch for an uncertified effort (the identity "
                + "fingerprint deliberately excludes effort, and persistent effort drift is covered by the "
                + "gate's executionProfile comparison; effort changes require delta re-evidence). "
                + "Remove the reasoning override, or re-certify the lane at the new effort.",
            }],
          };
        }
      }
      // Round 4 Bundle B: readOnly × delivery is a contradictory declaration.
      // Handler-layer mutual exclusion (M9-2B-01: NOT a top-level schema
      // .refine() — that breaks tools/list JSON-schema serialization). The
      // fixed text carries the closed-set reason code read_only_delivery_conflict;
      // the dispatcher is never called (zero transcript, zero fork), and the
      // shared service re-refuses the same combination defensively
      // (ReadOnlyDeliveryConflictError, folded to this same text below).
      if (readOnly === true && delivery) {
        return {
          isError: true,
          content: [{ type: "text", text: DISPATCH_READ_ONLY_DELIVERY_CONFLICT_TEXT }],
        };
      }
      // the dispatch target comes ONLY from this call's
      // expectedWorkspaceRoot — proved via proveWorkspace (canonical Git
      // top-level). The MCP roots / server config are NOT
      // consulted (a shared server instance can no longer redirect another
      // session's dispatch), and no session state is ever touched. A
      // missing or unprovable target refuses with a fixed text BEFORE any
      // side effect (zero transcript, zero fork, zero worktree).
      let workspaceCwd;
      let workspaceProof = null;
      // M12-6 (P1-A): the server-proven frozen HEAD threaded internally to the
      // dispatcher. This is the call-target proof's gitHead — distinct from the
      // model-owned expectedGitHead (consumed for the expectation check and
      // never forwarded). RunManager.start revalidates/pins it to defeat a
      // frozen-base TOCTOU.
      let workspaceFrozenHead = null;
      // 决定 0129：就地预检消费的已证明绑定（与期望检查同一次证明，不二次解析）。
      let workspaceProofBinding = null;
      {
        const target = proveCallWorkspaceRoot(expectedWorkspaceRoot);
        if (target.error) {
          return {
            isError: true,
            content: [{ type: "text", text: target.error }],
          };
        }
        // M12-6 (FR-03): head/dirty expectation preflight. The target is
        // proven ONCE here at the dispatch boundary; the optional frozen
        // expectations are compared against this fresh proof BEFORE the
        // dispatcher is ever invoked. On mismatch the dispatch is refused
        // (fixed safe text naming only the closed-set mismatch category) —
        // zero provider process, transcript, worktree, or run.
        const binding = { bound: true, source: "call_target", ...target.proof };
        const expectation = checkWorkspaceExpectation({
          binding,
          expectedGitHead,
          expectedDirty,
        });
        if (!expectation.matched) {
          return {
            isError: true,
            content: [{ type: "text", text: dispatchExpectationMismatchText(expectation.mismatch) }],
          };
        }
        // The target IS the requested root, so the root expectation is
        // structurally satisfied — reported as matched (never null).
        workspaceProof = { ...expectation.proof, expectedWorkspaceRootMatch: true };
        workspaceCwd = target.proof.root;
        workspaceFrozenHead = target.proof.gitHead;
        workspaceProofBinding = binding;
      }

      // 决定 0129：派发前就地跑同一份预检服务（runDispatchContractCheck ——
      // 同一函数，不复制），与独立的 run_dispatch_contract_check 工具并存。
      // 合同级问题照旧在任何副作用之前拒绝（dispatcher 调用计数为 0），且映射
      // 到既有固定文案，拒绝语义不变：
      //   - invalid_verification_path      → 既有专属文案（与 dispatcher typed
      //     DeliveryError 同一条）；
      //   - delivery_invalid + typed 码
      //     invalid_allowed_paths          → 既有专属文案；
      //   - 其余合同级码（profile_unknown / profile_requires_delivery /
      //     profile_inline_conflict / delivery_invalid）→ 通用 DISPATCH_ERROR_TEXT
      //     （与下方 resolver !ok 分支同一文案）。
      // 只有**原本就会拒**的合同缺陷才产出合同级码：预检服务内部把
      // prepareDeliveryRequest 的 typed DeliveryError 当合同缺陷，其余意外异常
      // 不产出合同级码（contract 节 unknown；其它 advisory 照旧）——绝不误拦可
      // 派发的调用。
      // 只是提醒、不拦截的 advisory 码（CONTRACT_CHECK_ADVISORY_CODES 闭集，如
      // referenced_path_probe_miss / verification_dir_test_form /
      // verification_bare_node）随受理回执的 contractAdvisories 给出；预检服务
      // 自身意外抛错时同样按 advisory 缺席处理（权威是本 handler 自己的结构校验）。
      // 提醒数组在这里用 CONTRACT_ADVISORIES_SCHEMA 严格预校验：畸形/超限整组
      // 丢弃（回执不带该键），保证 host 绝不会在 run 已启动后才收到 isError。
      let contractAdvisories = null;
      {
        let precheck = null;
        try {
          precheck = await contractCheckService({
            agentId: agentIdInput,
            prompt,
            delivery,
            executionProfileId,
            // 派发上下文里工作区恒为已证明的调用目标（上方 proveCallWorkspaceRoot）。
            workspaceBinding: { bound: true, source: "call_target", ...workspaceProofBinding },
            registryPath,
            // b158a：与派发同一份生效注册表（presence 校验同源）。
            lanesMergeDoc: requestLanesMergeDoc,
          });
        } catch {
          precheck = null; // advisory 缺席，不拦派发
        }
        if (precheck && Array.isArray(precheck.issueCodes)) {
          const blocking = precheck.issueCodes.filter((c) => !CONTRACT_CHECK_ADVISORY_CODES.includes(c));
          if (blocking.length > 0) {
            if (precheck.issueCodes.includes("invalid_verification_path")) {
              return {
                isError: true,
                content: [{ type: "text", text: DISPATCH_INVALID_VERIFICATION_PATH_TEXT }],
              };
            }
            if (precheck.deliveryErrorCode === "invalid_allowed_paths") {
              return {
                isError: true,
                content: [{ type: "text", text: DISPATCH_INVALID_ALLOWED_PATHS_TEXT }],
              };
            }
            return {
              isError: true,
              content: [{ type: "text", text: DISPATCH_ERROR_TEXT }],
            };
          }
          if (Array.isArray(precheck.advisories) && precheck.advisories.length > 0) {
            const checked = CONTRACT_ADVISORIES_SCHEMA.safeParse(precheck.advisories);
            contractAdvisories = checked.success ? checked.data : null;
          }
        }
      }

      // M12-9 Package B: resolve the delivery verification from the selected
      // profile OR the inline block via the SHARED resolver — the single
      // structural authority for what a valid profile/inline combination is.
      // run_dispatch never depends on the precheck above having succeeded —
      // this IS its own real structural validation. It runs BEFORE the
      // dispatcher is called, so any invalid contract collapses to the fixed
      // dispatch error with the dispatcher call count at 0:
      //   - unknown profile id             → resolver !ok (profile_unknown);
      //   - profile without a delivery     → resolver !ok (profile_requires_delivery);
      //   - profile + inline verification  → resolver !ok (profile_inline_conflict);
      //   - no profile, delivery without verification (no commands AND no
      //     reason) → rejected here (prepareDeliveryRequest would also reject it
      //     downstream, but we refuse at the boundary so nothing reaches the
      //     dispatcher).
      let effectiveDelivery = delivery;
      if (delivery || executionProfileId) {
        const resolved = resolveDeliveryVerification({ delivery, executionProfileId });
        if (!resolved.ok) {
          return {
            isError: true,
            content: [{ type: "text", text: DISPATCH_ERROR_TEXT }],
          };
        }
        if (
          resolved.source === "inline"
          && resolved.verification.commands.length === 0
          && !resolved.verification.unavailableReason
        ) {
          return {
            isError: true,
            content: [{ type: "text", text: DISPATCH_ERROR_TEXT }],
          };
        }
        // A profile supplies ONLY verification commands — mode/allowedPaths are
        // the Lead's inline delivery. Fold the profile's verification into the
        // effective delivery the dispatcher consumes. All OTHER Lead-declared
        // fields (M12-13: the per-command execution timeout) are preserved.
        if (resolved.profileId) {
          effectiveDelivery = {
            mode: delivery.mode,
            allowedPaths: delivery.allowedPaths,
            verificationCommands: resolved.verification.commands,
            ...(resolved.verification.setupCommands.length > 0
              ? { verificationSetupCommands: resolved.verification.setupCommands }
              : {}),
            ...(delivery.verificationTimeoutMs !== undefined
              ? { verificationTimeoutMs: delivery.verificationTimeoutMs }
              : {}),
          };
        }
      }

      // 第 147 批：分支帽/资源计数提示——与 CLI 同一判定与静默规则（帽内且与上次
      // 一致返回 null）。采样放在派发之前（与 CLI 一样在派发启动时刻看资源存量）：
      // 派发后再跑 git 会推迟受理回执，让回执里的 pending 与实际状态脱节。
      // 修正一：采样只读、不写状态；只有受理回执真正带出这行时（下面的
      // advisoryIncluded）才 commit。派发被拒/提示放不下 → 不记账，下一次相同
      // 计数不会被静默吞掉。任何失败都只省略提示（fail-open）。
      let advisorySample = null;
      let resourceAdvisory = null;
      if (typeof dispatchResourceAdvisorySampleFn === "function") {
        try {
          advisorySample = dispatchResourceAdvisorySampleFn(workspaceCwd);
          const line = advisorySample?.line;
          if (typeof line === "string" && line.length > 0) resourceAdvisory = line;
        } catch {
          advisorySample = null;
          resourceAdvisory = null;
        }
      }
      // M11-7 (CTO closeout): the MCP adapter does NOT re-read the registry or
      // re-implement readiness. dispatchRun owns the background-preflight: it
      // reads the registry, assesses credential availability via the shared SSOT
      // (same one lead_preflight workers use), and throws CredentialMissingError before
      // any transcript/fork when a REQUIRED credential is absent. The adapter
      // only passes the userEnvReader and collapses the typed error to fixed
      // actionable text.
      let result;
      try {
        result = await dispatcher({
          agentId: agentIdInput,
          prompt,
          registryPath,
          // b158a：生效车道表（一次请求同一份；哈希随 --lanes-merge 交给 runner）。
          lanesMerge: requestLanesMergeDoc,
          runDir,
          ...(resolvedLane !== undefined ? { resolvedLane } : {}),
          ...(resolvedRole !== undefined ? { resolvedRole } : {}),
          ...(resolvedRoleId !== undefined ? { resolvedRoleId } : {}),
          ...(resolvedFrom !== undefined ? { resolvedFrom } : {}),
          // 0052 P0-3：fresh 逃生口透传（lead_workspace 复用会话重置）。
          ...(fresh === true ? { fresh: true } : {}),
          // M10-pre2/server-proven canonical workspace root as cwd.
          // The model supplies the target via expectedWorkspaceRoot, but the
          // cwd itself is the PROVEN canonical root (proveWorkspace) — arbitrary
          // or subdirectory paths never reach the dispatcher.
          cwd: workspaceCwd,
          // Certification advisory closeout: registry certification is recorded
          // reliability evidence, NOT a permission gate — the MCP control plane
          // must never force it, or a Fresh clone with no reliability-summary
          // fails at the gate before the provider even spawns. The Lead may
          // dispatch any configured worker. Explicit --require-certified (CLI)
          // and RunManager's opt-in gate remain fully intact. The field stays
          // server-owned — the model cannot inject or override it (strict input
          // schema rejects it before the service is called).
          requireCertified: false,
          // M10-pre closeout: thread server-owned global config.waitTimeout to the
          // detached runner. This is NOT --wait-timeout (never externally controllable).
          globalWaitTimeout,
          // M9-7A: optional delivery request — service validates via prepareDeliveryRequest.
          // M12-9: pass the profile-resolved EFFECTIVE delivery (inline block, or the
          // frozen profile's verification commands folded into the delivery). The
          // profile supplies ONLY verification commands; mode/allowedPaths are the
          // Lead's inline delivery.
          ...(effectiveDelivery ? { delivery: effectiveDelivery } : {}),
          // 第 165 批（TD-394）：continuable / correctable 不再是派发入参——
          // 在途纠偏能力由服务从已构造后端的能力推导；带交付的后台派发按决定
          // 0133 的自动规则建立谱系根（回执 continuable / continuableOff）。
          // Round 4 Bundle B: Lead read-only declaration, threaded verbatim
          // (default absent/false = ordinary dispatch, byte-compatible). The
          // service pushes --isolate --read-only to the runner so
          // RunManager.start forces isolation + persists the declaration.
          ...(readOnly ? { readOnly: true } : {}),
          // R10-A: per-dispatch model override, threaded verbatim (default
          // absent = ordinary dispatch, byte-compatible). The wire schema
          // already enforced the SSOT shape; the service re-refuses the reuse
          // shapes (typed ModelOverrideConflictError → fixed text below) and
          // pushes --model to the detached runner so RunManager.start
          // synthesizes model.id over the registry policy.
          ...(model !== undefined ? { modelOverride: model } : {}),
          // R11-1: per-dispatch reasoning effort override, threaded verbatim
          // (default absent = ordinary dispatch, byte-compatible). The wire
          // schema already enforced the closed set; the service re-refuses the
          // reuse shapes (typed ReasoningOverrideConflictError → fixed text
          // below) and pushes --reasoning to the detached runner so
          // RunManager.start synthesizes reasoning.effort over the registry
          // policy.
          ...(reasoning !== undefined ? { reasoningOverride: reasoning } : {}),
          // 第 141b 批（决定 0131 §5）：任务类型原样交给 dispatchRun（缺省 = 不放这个
          // 键，入参与 argv 逐字节不变）；wire 已卡死闭集 "image"，服务层同一闭集再核一次。
          ...(taskType !== undefined ? { taskType } : {}),
          // M12-6 (P1-A): server-proven frozen HEAD threaded internally (never
          // model-supplied). RunManager.start revalidates/pins it.
          frozenGitHead: workspaceFrozenHead,
          // M11-7: Windows user-env reader for the credential preflight + bridge.
          userEnvReader: resolveUserEnv,
          // M11-11C: server-owned Lead session identity (never model-supplied).
          // dispatchRun uses it ONLY to resolve reuse routing for agents that
          // declare sessionReuse; it is never echoed in the result.
          leadSession: resolveLeadSession,
          // M12-7: the auto lineage decision needs the selected backend's
          // declared session-reuse capability; M12-16 / 第 165 批: the in-flight
          // correction channel is derived from the same constructed backend.
          // 决定 0133：带交付的后台派发回归自动判定，故恒透传。
          backendFor: resolveBackendFor,
        });
      } catch (e) {
        // Credential-missing: fixed actionable text (names are safe to surface;
        // values are never in the error). All other failures: fixed dispatch text.
        if (e && e.name === "CredentialMissingError") {
          return {
            isError: true,
            content: [{ type: "text", text: DISPATCH_CREDENTIAL_MISSING_TEXT }],
          };
        }
        // b158a 修复一：车道表不可用（纯 {agentId} 路径的解析 catch 不再吞掉它，
        // dispatchRun 的读取也会抛它）——具名文案，不折成通用失败。
        {
          const lanesText = lanesMergeUnavailableTextOf(e);
          if (lanesText !== null) {
            return { isError: true, content: [{ type: "text", text: lanesText }] };
          }
        }
        // Round 4 Bundle B: readOnly × delivery refused by the shared service
        // (defense-in-depth — the handler already refused it up front). Same
        // fixed text + closed-set reason code as the handler-layer rejection.
        if (e && e.name === "ReadOnlyDeliveryConflictError") {
          return {
            isError: true,
            content: [{ type: "text", text: DISPATCH_READ_ONLY_DELIVERY_CONFLICT_TEXT }],
          };
        }
        // R10-A: model override × provider-session reuse refused by the shared
        // service (the registry-side reuse policy is only knowable there). The
        // handler cannot pre-refuse it — the registry is not read at this
        // boundary — so this collapse branch IS the model-facing face.
        if (e && e.name === "ModelOverrideConflictError") {
          return {
            isError: true,
            content: [{ type: "text", text: DISPATCH_MODEL_OVERRIDE_CONFLICT_TEXT }],
          };
        }
        // R11-1: reasoning effort override × provider-session reuse refused by
        // the shared service (same registry-side knowledge boundary as the
        // model conflict above — this collapse branch IS the model-facing face).
        if (e && e.name === "ReasoningOverrideConflictError") {
          return {
            isError: true,
            content: [{ type: "text", text: DISPATCH_REASONING_OVERRIDE_CONFLICT_TEXT }],
          };
        }
        // 2026-10-04: continuable/correctable eligibility — 第 165 批（TD-394）
        // 外部开关删除后这些具名拒绝不再存在（谱系做不到就静默关闭，在途纠偏
        // 按能力推导）；旧类型只可能来自过期的注入调用方，折成通用固定文案。
        // M11-11C: reusable-expert busy — fixed actionable text. The active
        // runId / opaque session id are NEVER surfaced (contract 8).
        if (e && e.name === "ReuseBusyError") {
          return {
            isError: true,
            content: [{ type: "text", text: DISPATCH_REUSE_BUSY_TEXT }],
          };
        }
        // M12-6 (FR-04 / P1-B): invalid_verification_path — surface the closed-set
        // code (actionable) WITHOUT echoing the offending path/command/error. This
        // is a typed DeliveryError from prepareDeliveryRequest, thrown before any
        // transcript/fork; it must not collapse to the opaque generic dispatch text.
        if (e && e.name === "DeliveryError" && e.deliveryCode === "invalid_verification_path") {
          return {
            isError: true,
            content: [{ type: "text", text: DISPATCH_INVALID_VERIFICATION_PATH_TEXT }],
          };
        }
        if (e && e.name === "DeliveryError" && e.deliveryCode === "invalid_allowed_paths") {
          return {
            isError: true,
            content: [{ type: "text", text: DISPATCH_INVALID_ALLOWED_PATHS_TEXT }],
          };
        }
        // R7-C (C-4): the R7-AB layer-1 cwd existence refusal — the exact
        // configuration mistake this commit targets — gets its own closed-set
        // text instead of the opaque generic dispatch text. The typed error's
        // MESSAGE carries the resolved path for CLI/local stderr; it is
        // deliberately dropped here (fixed text only, no path on the wire).
        if (e && e.name === "DispatchCwdNotFoundError") {
          return {
            isError: true,
            content: [{ type: "text", text: DISPATCH_CWD_NOT_FOUND_TEXT }],
          };
        }
        // 旧格式注册表 → 具名拒绝 + 迁移命令（不折成通用失败）。
        {
          const migrationText = registryMigrationRequiredTextOf(e);
          if (migrationText !== null) {
            return { isError: true, content: [{ type: "text", text: migrationText }] };
          }
        }
        return {
          isError: true,
          content: [{ type: "text", text: DISPATCH_ERROR_TEXT }],
        };
      }
      // Only runId/agentId/accepted/state — strip transcriptPath and any internal detail.
      // M11-8B final closeout: the returned agentId MUST be the exact id the
      // Lead requested. This is the dispatch identity binding: a service that
      // returns a different valid id, a missing/unknown/injected value, or any
      // non-canonical value collapses to the fixed dispatch error — it never
      // succeeds, never returns structuredContent, and never leaks the
      // mismatched value. The requested agentId is itself canonical-validated
      // (it came from the strict input schema, but we re-check defensively).
      // safeProjectAgentId is NOT used here: a dispatch may never return the
      // "unknown" sentinel — that would disguise a binding failure as success.
      try {
        // 0045 §1.4：绑定基准=解析后身份（explicit=接线席位——R3 auditor 裁定
        // "成功派发必须返回确定且匹配解析结果的身份"；读取损坏历史才可 unknown）。
        if (!isValidCanonicalAgentId(agentIdInput)) {
          throw new Error("dispatch requested agentId is not canonical");
        }
        // Identity binding: the service MUST return exactly the resolved id.
        if (result.agentId !== agentIdInput) {
          throw new Error("dispatch agentId binding mismatch");
        }
        // M12-6 (FR-03): attach the bounded workspace proof derived from the
        // single proven binding (resolved above). It exposes source, canonical
        // head, dirty flag, and nullable match booleans — never the absolute
        // workspace path, prompt, argv, PID, or credentials.
        // 第 147 批：先按原样生成不带资源提示的受理 nextStep；提示只在整句仍
        // ≤480 时追加（修正一：绝不为了塞提示挤掉 CLI 等待半句）。
        const acceptedNextStep = result.accepted === true
          ? buildDispatchAcceptedNextStep({
              runId: result.runId,
              contractAdvisories,
              resourceAdvisory,
            })
          : null;
        // 第 156 批（TD-384）：受理回执带 label（车道段=解析后的绑定身份）；无法
        // 构造（连 runId 都没有）→ 键缺省，绝不影响受理。修正一：构造抛错与越界
        // 值同样只让字段缺省（与 laneRules 同一降级纪律），命名提示随之不加。
        const dispatchLabelValue = result.accepted === true
          ? dispatchLabelForReceipt({ lane: result.agentId, prompt, fallbackId: result.runId })
          : null;
        const parsed = RUN_DISPATCH_OUTPUT.parse({
          runId: result.runId,
          agentId: result.agentId,
          accepted: result.accepted,
          state: result.state,
          workspaceProof,
          // M12-25: forward the routing REQUEST truth only (required truth, not a
          // compatibility default). dispatchRun returns an explicit closed-set
          // value on every accepted/rejected path; an injected/malformed
          // dispatcher that omits it makes the enum fail here → the surrounding
          // catch returns the fixed safe run_dispatch error (never fabricates
          // not_used). An out-of-set value fails the same way; the routing mode /
          // opaque uuid / Lead id / workspace the dispatcher might also return are
          // NEVER forwarded (the handler selects exactly these keys).
          providerSessionRouting: result.providerSessionRouting,
          // 决定 0133：续修回显。continuable 严格 === true 才算开（缺失/畸形读成
          // false，不虚报谱系）；continuableOff 只在服务给了闭集原因时带，域外值
          // 让 enum 失败 → 外层 catch 折成固定派发错误（同 providerSessionRouting）。
          continuable: result.continuable === true,
          ...(result.continuableOff !== undefined ? { continuableOff: result.continuableOff } : {}),
          // 决定 0095：受理成功的后台运行附 nextStep（MCP 面模板；第 136 批起
          // 末尾的 CLI 半句带本次受理的 runId）；accepted:false 不给。决定 0129：
          // 有 contractAdvisories 时 nextStep 追加半句（先看提醒，需要就停掉重派）。
          // 第 136 批续修：后缀交给 buildNextStep 与 CLI 半句一起算长度——合法的
          // 长 runId 下整句放不下时只是不加半句，不让已受理的派发变成报错。
          // 第 147 批：分支帽提示也挂在既有 nextStep 末尾（不放新字段/不改 schema）；
          // 放不下时只丢这行提示，合同提醒、CLI 半句与受理结果照旧。
          // 第 156 批：命名短提示（后台任务可命名 <label>）同款纪律挂最末——
          // 放不下只丢提示，label 本身已在回执字段里。
          ...(acceptedNextStep != null
            ? { nextStep: appendLabelHint(acceptedNextStep.nextStep, dispatchLabelValue, LEAD_ADVISORY_WIRE_MAX_LEN) }
            : {}),
          // 决定 0129：受理回执携带就地预检的 advisory 码（零提醒 = 键缺省；
          // accepted:false 不给）。数组已在派发前用同一 schema 严格预校验过：
          // 畸形/超限整组丢弃，绝不出现"run 已启动、宿主却收到 isError"。
          ...(result.accepted === true && contractAdvisories != null
            ? { contractAdvisories }
            : {}),
          // 决定 0097 §4：受理成功附所选车道一行事实（无 [wao] 前缀）。回显失败
          // =laneFactsLine 返回 null → 键缺省，绝不把受理折成错误。b158a 修复二：
          // 复用本次请求读到的车道表（不再另读一版）。
          ...(() => {
            if (result.accepted !== true) return {};
            const facts = (laneFactsLineFn ?? laneFactsLine)(factsLaneId, { lanesDoc: requestLanesDoc });
            return facts == null ? {} : { laneFacts: facts };
          })(),
          // 第 156 批：受理回执带 label 与 laneRules（规则条数 + 指针 + 此刻高峰
          // 快照；单一构造，任何失败只降级该字段）。accepted:false 都不给。
          // 修正一：laneRules 在整份回执校验前先按 LANE_RULES_OUTPUT 严格预校验——
          // 畸形换共享降级形，绝不让已受理的派发回成 isError。
          ...(dispatchLabelValue != null ? { label: dispatchLabelValue } : {}),
          ...(() => {
            if (result.accepted !== true) return {};
            // 构造那一跳的意外抛错（含注入缝）也只降级本字段——受理绝不折成错误。
            let value;
            try {
              // b158a 修复二：同 run_dispatch 请求的那份表（laneRules/ownerRules 与
              // 派发用表同源，不再另读）。
              value = (laneRulesFn ?? buildLaneRules)({ lanesDoc: requestLanesDoc });
            } catch {
              value = degradedLaneRules();
            }
            return { laneRules: laneRulesForReceipt(value) };
          })(),
        });
        // 第 147 批修正一：只有这行提示真正进了受理回执（advisoryIncluded）才把
        // 采样计数记成"已展示"；派发被拒、提示放不下、输出校验失败都不记账。
        if (acceptedNextStep?.advisoryIncluded === true) {
          try {
            (dispatchResourceAdvisoryCommitFn ?? commitDispatchResourceAdvisory)(advisorySample);
          } catch {
            // 记账失败不影响已构造好的回执（下次按"变化"重弹，保守可见）。
          }
        }
        return {
          content: [{ type: "text", text: JSON.stringify(parsed) }],
          structuredContent: parsed,
        };
      } catch {
        return {
          isError: true,
          content: [{ type: "text", text: DISPATCH_ERROR_TEXT }],
        };
      }
    },
  );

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
        const result = await contractCheckService({
          agentId,
          prompt,
          delivery,
          executionProfileId,
          workspaceBinding,
          registryPath,
          // b158a：与派发同一份生效注册表（presence 校验同源）。
          lanesMergeDoc: serverLanesDoc(),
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

  register(
    "run_consult",
    {
      description: RUN_CONSULT_DESCRIPTION,
      inputSchema: RUN_CONSULT_INPUT,
      outputSchema: RUN_CONSULT_OUTPUT,
      annotations: RUN_CONSULT_ANNOTATIONS,
    },
    async (input) => {
      // 0047 L1：防向下派发门（worker 会话拉起的 MCP 服务实例在 side effect 前被拒；
      // 判定 SSOT=nestedDispatchGuard，与 RunManager.start 同一函数零分叉）。
      try {
        assertNotNestedDispatchContext();
      } catch (e) {
        return { isError: true, content: [{ type: "text", text: String(e.message) }] };
      }
      // M13-r2 (0039): dual-mode contract. Mode discrimination lives HERE in the
      // handler — a top-level .refine() on the inputSchema would break its
      // tools/list JSON-schema property serialization (M9-2B-01, same root cause
      // as RUN_DISPATCH_INPUT). Wrong-mode input is refused with a fixed text
      // BEFORE any service/dispatch call (counts stay 0).
      const readMode = input.consultId !== undefined;
      const hasCreateField = input.brief !== undefined || input.seats !== undefined
        || input.perspectives !== undefined || input.fields !== undefined
        || input.reviewedRunId !== undefined || input.follows !== undefined
        || input.fresh !== undefined;
      if (readMode && hasCreateField) {
        return { isError: true, content: [{ type: "text", text: RUN_CONSULT_MODE_TEXT }] };
      }
      if (!readMode && (input.brief === undefined || input.seats === undefined)) {
        return { isError: true, content: [{ type: "text", text: RUN_CONSULT_MODE_TEXT }] };
      }
      // 0051 分页参数守门（全部在 service/dispatch 调用之前——拒绝时派发计数
      // 恒为 0）：create 模式禁带 seat/page；page 只与 seat 同现。
      if (!readMode && (input.seat !== undefined || input.page !== undefined)) {
        return { isError: true, content: [{ type: "text", text: RUN_CONSULT_PAGING_IN_CREATE_TEXT }] };
      }
      if (readMode && input.page !== undefined && input.seat === undefined) {
        return { isError: true, content: [{ type: "text", text: RUN_CONSULT_PAGE_WITHOUT_SEAT_TEXT }] };
      }

      // — two scope authorities, by mode:
      //   read mode (B-class): the default binding remains the DEFAULT scope
      //     (records + paging follow it; no dispatch happens on this path) —
      //     but a call may pass expectedWorkspaceRoot to prove and use that
      //     root for this read instead, so a consult created under Y stays
      //     readable without rebinding the instance-wide selection;
      //   create mode (A-class): EVERY seat's cwd, the consult record, and the
      //     transcript attribution come ONLY from this call's
      //     expectedWorkspaceRoot — proved canonical Git top-level, never the
      //     default binding / MCP roots / server config, and no session state
      //     is ever written. The binding is not resolved on this path at
      //     all (no roots/list round-trip, no 5s wait).
      let consultTarget = null;
      let effectiveRoot = null;
      if (readMode) {
        if (input.expectedWorkspaceRoot !== undefined) {
          const target = proveCallWorkspaceRoot(input.expectedWorkspaceRoot);
          if (target.error) {
            return { isError: true, content: [{ type: "text", text: target.error }] };
          }
          effectiveRoot = target.proof.root;
        } else {
          let consultBinding = { bound: false };
          try {
            consultBinding = await resolveWorkspaceBinding();
          } catch {
            consultBinding = { bound: false };
          }
          effectiveRoot = consultBinding.bound ? consultBinding.root : null;
        }
      } else {
        const target = proveCallWorkspaceRoot(input.expectedWorkspaceRoot);
        if (target.error) {
          return { isError: true, content: [{ type: "text", text: target.error }] };
        }
        consultTarget = target.proof;
        effectiveRoot = target.proof.root;
      }
      // 没有可用项目根（读模式未绑定）、也没有显式给定记录目录：拒绝，不退回
      // 进程当前目录。
      if (effectiveRoot === null && consultsDir === undefined) {
        return { isError: true, content: [{ type: "text", text: WORKSPACE_NOT_BOUND_TEXT }] };
      }
      // 决定 0111：组记录是 .wao 本地状态——effectiveRoot 是链接工作树时取其
      // 主工作树的 .wao（getWaoStateDir 重定向；读不出照旧按根自身）。
      // legacyRecordsDir = 改动前的落点（<root>/.wao/runs/consults，不重定向），
      // 只在读模式作 ENOENT 回退。
      const recordsDir = consultsDir ?? join(getWaoStateDir(effectiveRoot), "runs", "consults");
      const legacyRecordsDir = effectiveRoot === null
        ? undefined
        : join(effectiveRoot, ".wao", "runs", "consults");

      if (readMode) {
        // 找不到 / 读不了记录，与记录读到了但重渲染或投影失败，是两回事，分开报。
        let record;
        let recordDir;
        try {
          ({ record, consultsDir: recordDir } = await loadConsultRecordWithFallback({
            consultId: input.consultId,
            consultsDir: recordsDir,
            fallbackConsultsDir: legacyRecordsDir,
          }));
        } catch {
          return { isError: true, content: [{ type: "text", text: RUN_CONSULT_READ_ERROR_TEXT }] };
        }
        try {
          const result = await rerenderConsultFromRecord({
            record,
            runDir,
            consultsDir: recordDir,
            lineageDirs: [recordsDir, legacyRecordsDir],
            env: process.env,
          });
          if (input.seat !== undefined) {
            const seatResult = (result.seats ?? []).find((s) => s.agentId === input.seat);
            if (!seatResult) {
              return {
                isError: true,
                content: [{
                  type: "text",
                  text: `run_consult refused: seat not in this consult record: ${input.seat}`,
                }],
              };
            }
            const text = typeof seatResult.finalText === "string" ? seatResult.finalText : "";
            if (text.length === 0) {
              return {
                isError: true,
                content: [{
                  type: "text",
                  text: `run_consult refused: seat ${seatResult.agentId} has no final text to page ` +
                    `(runState: ${seatResult.runState}, formatState: ${seatResult.formatState})`,
                }],
              };
            }
            const sha = consultTextSha256(text);
            const textFinal = TERMINAL_STATES.includes(seatResult.runState);
            const measureForSeat = consultSeatPageMeasure(result.consultId);
            const measure = (candidate) => measureForSeat(seatResult, candidate);
            const { pages, totalChars } = paginateConsultText(text, {
              capBytes: CONSULT_PAGE_CAP_BYTES,
              measure,
            });
            const page = input.page ?? 1;
            if (page > pages.length) {
              return {
                isError: true,
                content: [{
                  type: "text",
                  text: `run_consult refused: page ${page} out of range (totalPages: ${pages.length}) — ` +
                    "re-read the receipt for the current page count",
                }],
              };
            }
            const parsed = RUN_CONSULT_OUTPUT.parse(buildConsultSeatPageView({
              consultId: result.consultId,
              seat: seatResult,
              textFinal,
              textSha256: sha,
              page,
              totalPages: pages.length,
              pageText: pages[page - 1],
            }));
            return {
              content: [{ type: "text", text: JSON.stringify(parsed) }],
              structuredContent: parsed,
            };
          }
          // 0051 回执重渲染（与 create 成功同一投影函数——同形，不造第三种形状）。
          const parsed = RUN_CONSULT_OUTPUT.parse(projectConsultReceipt(result, {
            pageMeasure: consultSeatPageMeasure(result.consultId),
          }));
          return {
            content: [{ type: "text", text: JSON.stringify(parsed) }],
            structuredContent: parsed,
          };
        } catch {
          return {
            isError: true,
            content: [{ type: "text", text: RUN_CONSULT_RENDER_ERROR_TEXT }],
          };
        }
      }

      // ---- Create mode: closed-set input checks BEFORE any dispatch. Seat ids
      // are model-supplied bounded strings (safe to name back — they are not
      // secrets); every refusal below leaves the dispatch count at 0. The
      // target (consultTarget) was already proved above — every seat's cwd and
      // the record live under THAT root, regardless of the default binding.
      const seatIds = input.seats;
      const duplicates = [...new Set(seatIds.filter((id, i) => seatIds.indexOf(id) !== i))];
      if (duplicates.length > 0) {
        return {
          isError: true,
          content: [{
            type: "text",
            text: `run_consult refused: seats must be unique (duplicates: ${duplicates.join(", ")})`,
          }],
        };
      }
      if (input.perspectives !== undefined) {
        const stray = [...new Set(
          input.perspectives.map((p) => p.agentId).filter((id) => !seatIds.includes(id)),
        )];
        if (stray.length > 0) {
          return {
            isError: true,
            content: [{
              type: "text",
              text: `run_consult refused: perspectives mention seat(s) not in seats: ${stray.join(", ")}`,
            }],
          };
        }
      }
      // Per-seat registry existence (closed-set refusal naming the missing seats).
      // An unreadable registry fails closed here — existence cannot be proven,
      // so nothing is dispatched. b158a 修复二：一次请求恰读一次车道表——入口
      // 席位检查、认证门与扇出服务的 lanesDocFn 共用同一份；合并停用时也把
      // 这份表交给服务（与 run_dispatch 的选择器用表一致，入口与服务不会各判一套）。
      const consultRequestLanesDoc = readLanesDoc();
      const consultLanesMergeDoc = consultRequestLanesDoc;
      let registry;
      try {
        registry = await readRegistry(registryPath, consultLanesMergeDoc);
      } catch (e) {
        const lanesText = lanesMergeUnavailableTextOf(e);
        if (lanesText !== null) {
          return { isError: true, content: [{ type: "text", text: lanesText }] };
        }
        return { isError: true, content: [{ type: "text", text: RUN_CONSULT_ERROR_TEXT }] };
      }
      // 0046 ⑨：席位门走与 CLI 同款解析——席位名可能是车道别名（本会话首腿实测
      // 踩中：MCP 门裸 getAgent 拒掉别名席位，CLI 路径在 dogfood 时已修同款）。
      // 别名表当前为空（0046 步⑥），此修复为机制一致性——未来别名回用时不再漏。
      const consultSeatLaneId = (id) => {
        try {
          registry.getAgent(id);
          return id;
        } catch {
          // fallthrough 到别名解析
        }
        try {
          const registryAgents = Object.fromEntries(registry.listAgents().map((a) => [a.id, a]));
          const resolution = resolveDispatchTarget({
            agentId: id, lanesDoc: consultRequestLanesDoc,
            registryAgents, roleLibrary: listRoleLibrary(),
          });
          return resolution.kind === "resolved" ? resolution.agentId : null;
        } catch {
          return null;
        }
      };
      const missing = seatIds.filter((id) => consultSeatLaneId(id) === null);
      if (missing.length > 0) {
        return {
          isError: true,
          content: [{
            type: "text",
            text: `run_consult refused: seat(s) not in registry: ${missing.join(", ")}`,
          }],
        };
      }
      // 0046 收口补丁（三席会审双洞之二，opus+sol 双席独立复现）：consult 扇出不
      // 经 run_dispatch 处理器——门禁必须在此逐席生效，任一席位不在清单=整体拒绝
      // 零派发（点名缺席者）。
      let gateFailingSeats;
      try {
        gateFailingSeats = await certGateFailingLanes(seatIds, consultLanesMergeDoc);
      } catch (error) {
        const migrationText = registryMigrationRequiredTextOf(error);
        if (migrationText !== null) {
          return { isError: true, content: [{ type: "text", text: migrationText }] };
        }
        throw error;
      }
      if (gateFailingSeats !== null && gateFailingSeats.length > 0) {
        return {
          isError: true,
          content: [{
            type: "text",
            text: `run_consult refused by the certification-list gate (WAO_MCP_REQUIRE_CERTIFIED=1): `
              + `seat(s) ${gateFailingSeats.join(", ")} have no certified/conditional record in the certification `
              + "ledger. Consult only fans out to list members. Certify via the CLI privileged "
              + "channel (npm run reliability -- --agent <lane>), then retry.",
          }],
        };
      }

      const perspectivesBySeat = new Map(
        (input.perspectives ?? []).map((p) => [p.agentId, p.text]),
      );
      // 失败时要能说清席位派出去了没有：数派发通道真正交回 runId 的次数（调用了但
      // 抛错、或没交回 runId 的不算）。
      let seatsDispatched = 0;
      const countingDispatcher = async (request) => {
        const dispatched = await dispatcher(request);
        if (typeof dispatched?.runId === "string" && dispatched.runId.length > 0) seatsDispatched += 1;
        return dispatched;
      };
      try {
        const result = await consultService({
          briefText: input.brief,
          seats: seatIds.map((agentId) => ({
            agentId,
            ...(perspectivesBySeat.has(agentId)
              ? { perspectiveText: perspectivesBySeat.get(agentId) }
              : {}),
          })),
          ...(input.fields !== undefined ? { declaredFields: input.fields } : {}),
          ...(input.reviewedRunId !== undefined ? { reviewedRunId: input.reviewedRunId } : {}),
          ...(input.follows !== undefined ? { follows: input.follows } : {}),
          // 第 163 批：显式 fresh（开新支）与会审目标根（冻结本轮目标 SHA + 谱系
          // 私有克隆的源仓）；两者都只在本调用内生效。
          ...(input.fresh === true ? { fresh: true } : {}),
          workspaceRoot: consultTarget.root,
          // 入口已证明过一次：根和此刻的 HEAD 原样交给服务层，不再证明第二遍。
          provenWorkspace: { root: consultTarget.root, gitHead: consultTarget.gitHead },
          // 决定 0111 的旧落点：读 follows 记录、数同谱系会审记录都与状态目录合并。
          ...(legacyRecordsDir !== undefined ? { fallbackConsultsDir: legacyRecordsDir } : {}),
          budgetMs: input.waitMs,
          // MCP face domain: 0..600000 (0 = fan out + immediate point-in-time
          // snapshot). The service's own default floor (CONSULT_WAIT_MIN_MS,
          // 180000 — the consult CLI domain since 决定 0095, decoupled from the
          // wait family) is the CLI/r1 policy — injected down to this face's
          // floor here.
          budgetFloorMs: RUN_CONSULT_WAIT_MIN_MS,
          registryPath,
          // b158a 修复一/二：席位身份事实/别名解析/暂停提示/派发共用同一份表
          //（一次请求恰读一次；合并启用与停用两种状态都经 lanesDocFn 交给服务）。
          lanesMergeDoc: consultLanesMergeDoc,
          lanesDocFn: () => consultRequestLanesDoc,
          runDir,
          consultsDir: recordsDir,
          cwd: consultTarget.root,
          env: process.env,
          dispatchFn: countingDispatcher,
        });
        // 0051：create 成功 → 机械回执（正文零携带；分页经读模式按席取）。
        // 第 156 批修正一：laneRules 在回执组装前先按 LANE_RULES_OUTPUT 严格预
        // 校验——注入缝/未来改动返回越界值时换共享降级形；会审已扇出，绝不让它
        // 回成 isError（结构化回执里 consultId 必须在）。
        const receiptSource = result.laneRules != null
          ? { ...result, laneRules: laneRulesForReceipt(result.laneRules) }
          : result;
        const parsed = RUN_CONSULT_OUTPUT.parse(projectConsultReceipt(receiptSource, {
          pageMeasure: consultSeatPageMeasure(result.consultId),
        }));
        return {
          content: [{ type: "text", text: JSON.stringify(parsed) }],
          structuredContent: parsed,
        };
      } catch (error) {
        // 决定 0128 续修：候选值不合格的创建拒绝原样回自己的固定文案（点名
        // Qn、说明约束；不含候选值原文——service 层已保证）。
        if (error instanceof DeclaredFieldRefusalError || error instanceof ConsultFollowsRefusalError) {
          return { isError: true, content: [{ type: "text", text: error.message }] };
        }
        // 旧格式注册表 → 具名拒绝 + 迁移命令（零派发，不折成通用失败）。
        {
          const migrationText = registryMigrationRequiredTextOf(error);
          if (migrationText !== null) {
            return { isError: true, content: [{ type: "text", text: migrationText }] };
          }
        }
        // Any service/output failure (including an oversized or malformed
        // result object) collapses to one of two fixed safe texts — never an
        // unstructured error, never dynamic content. Which one says whether
        // seat runs may already exist.
        return {
          isError: true,
          content: [{ type: "text", text: seatsDispatched === 0 ? RUN_CONSULT_ERROR_TEXT : RUN_CONSULT_ERROR_AFTER_DISPATCH_TEXT }],
        };
      }
    },
  );

  /**
   * 第 165 批（TD-394）：run_continue 的边界门——防向下派发门、本次调用的目标
   * 证明、显式交付的 inline verification 门、车道表可用性、认证清单门。run_continue
   * 与本工具的"先停再续"共用这一份（不复制第二套接线）；返回规范工作区根与本次
   * 请求的车道表，拒绝一律是固定安全文案。
   */
  async function prepareContinueCall({ parentRunId, delivery, expectedWorkspaceRoot }) {
    // 0047 L1：防向下派发门（worker 会话拉起的 MCP 服务实例在 side effect 前被拒；
    // 判定 SSOT=nestedDispatchGuard，与 RunManager.start 同一函数零分叉）。
    try {
      assertNotNestedDispatchContext();
    } catch (e) {
      return { ok: false, text: String(e.message) };
    }
    // the continuation target comes ONLY from this call's expectedWorkspaceRoot
    // (proved canonical Git top-level). The shared service verifies the parent
    // run belongs to this target via verifyRunWorkspaceOwnership — the default
    // binding is not consulted. A missing or unprovable target refuses before
    // any mutation/fork.
    const target = proveCallWorkspaceRoot(expectedWorkspaceRoot);
    if (target.error) return { ok: false, text: target.error };
    const workspaceCwd = target.proof.root;
    // M12-9 Package B: run_continue does NOT support execution profiles, so an
    // EXPLICIT delivery must declare inline verification. 第 135 批：delivery
    // 可省——省略时子运行继承父运行已生效的合同（其 inline verification 随
    // 合同继承），所以这条门只对显式 delivery 生效。
    if (delivery !== undefined
      && !delivery?.verificationCommands
      && !delivery?.verificationUnavailableReason) {
      return { ok: false, text: CONTINUE_VERIFICATION_REQUIRED_TEXT };
    }
    // b158a 修复二：先读本次请求的车道表（恰一次）并校验可用性，再跑认证门——
    // 门按**生效条目**（车道表四轴）裁决；表不可用时在门前就返回固定文案。同一
    // 对象随后交给 continueService / run_correct 的续派。
    const lanesDoc = serverLanesDoc();
    if (lanesDoc !== null) {
      try {
        assertLanesMergeDocUsable(lanesDoc);
      } catch (e) {
        const lanesText = lanesMergeUnavailableTextOf(e);
        if (lanesText !== null) return { ok: false, text: lanesText };
        throw e;
      }
    }
    // B4（Owner 2026-10-06 批）：认证门禁覆盖续接——"父 run 创建时已过门"只在门
    // 恒开时成立，台账可能在中间把车道刷掉；继续启动的是新执行，按父 run 的装配
    // （其 agentId）过同一个共享判定，不在清单即拒（零派发零 fork）。判定用本次
    // 请求的车道表（生效条目），与 continueService / 续派同一份。
    const parentAgentId = await (async () => {
      try {
        const status = await getRunStatus({ runId: parentRunId, runDir });
        return status?.agentId ?? null;
      } catch {
        return null;
      }
    })();
    if (parentAgentId) {
      let failingParent;
      try {
        failingParent = await certGateFailingLanes([parentAgentId], lanesDoc);
      } catch (error) {
        const migrationText = registryMigrationRequiredTextOf(error);
        if (migrationText !== null) return { ok: false, text: migrationText };
        throw error;
      }
      if (failingParent !== null && failingParent.length > 0) {
        return {
          ok: false,
          text: `run_continue refused by the certification-list gate (WAO_MCP_REQUIRE_CERTIFIED=1): `
            + `parent lane ${failingParent.join(", ")} has no certified/conditional record in the certification `
            + "ledger. Continuation launches new execution and re-checks the parent assembly. Certify via the CLI privileged channel, then retry.",
        };
      }
    }
    // parentAgentId 解析失败（如转录不可读）：不在门上猜——continueService 自己
    // 的父校验会处理无效父，这里不重复 fail（门只对可证明的缺席拒）。
    return { ok: true, workspaceCwd, lanesDoc };
  }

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
          lanesMergeDoc: prepared.lanesDoc,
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
        const parsed = RUN_CONTINUE_OUTPUT.parse({
          ...projectContinueOutcome(result, delivery),
          ...(continueLabel != null ? { label: continueLabel } : {}),
          // 决定 0095：受理成功的后台续跑附 nextStep（MCP 面模板；第 136 批起末尾
          // 的 CLI 半句带子运行自己的 runId）；拒收不给。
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
                  suffix: delivery === undefined ? CONTINUE_INHERITED_DELIVERY_NOTE : "",
                }), continueLabel, LEAD_ADVISORY_WIRE_MAX_LEN),
              }
            : result.rejectionReason === "parent_resumed"
              ? { nextStep: buildNextStep({ surface: "mcp", situation: "parent_resumed" }) }
              : {}),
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

  register(
    "run_correct",
    {
      description: RUN_CORRECT_DESCRIPTION,
      inputSchema: RUN_CORRECT_INPUT,
      outputSchema: RUN_CORRECT_OUTPUT,
      annotations: RUN_CORRECT_ANNOTATIONS,
    },
    async ({ runId, correctionId, prompt, expectedWorkspaceRoot, stopThenContinue, observedSeq }) => {
      // 第 165 批（TD-394）：跨字段校验写在处理器里（不给顶层 Zod 对象加
      // .refine()——那会破坏 tools/list 的 JSON Schema）。stopThenContinue:true
      // 时 observedSeq 必填；单独的 observedSeq 必须是合法位置形状。
      if (stopThenContinue !== undefined && typeof stopThenContinue !== "boolean") {
        return { isError: true, content: [{ type: "text", text: CORRECT_ERROR_TEXT }] };
      }
      if (observedSeq !== undefined && (!Number.isInteger(observedSeq) || observedSeq < 0)) {
        return { isError: true, content: [{ type: "text", text: CORRECT_ERROR_TEXT }] };
      }
      if (stopThenContinue === true && !Number.isInteger(observedSeq)) {
        return { isError: true, content: [{ type: "text", text: CORRECT_ERROR_TEXT }] };
      }
      // the correction target comes ONLY from this call's
      // expectedWorkspaceRoot (proved canonical Git top-level). The shared
      // service verifies the run belongs to this target via
      // verifyRunWorkspaceOwnership — the default binding is not consulted.
      // A missing or unprovable target refuses before any append.
      let workspaceCwd;
      {
        const target = proveCallWorkspaceRoot(expectedWorkspaceRoot);
        if (target.error) {
          return {
            isError: true,
            content: [{ type: "text", text: target.error }],
          };
        }
        workspaceCwd = target.proof.root;
      }

      let result;
      try {
        // 第 165 批：只有明确请求先停再续时才接上续派侧的车道表/后端/凭据接线
        //（有在途通道时这份接线不被使用，也不该改变排队语义）。
        const stopPath = stopThenContinue === true;
        result = await correctService({
          runId,
          correctionId,
          prompt,
          runDir,
          authorizedWorkspaceRoot: workspaceCwd,
          stopThenContinue: stopPath,
          observedSeq,
          ...(stopPath ? {
            registryPath,
            lanesMergeDoc: serverLanesDoc(),
            userEnvReader: resolveUserEnv,
            globalWaitTimeout,
            requireCertified: false,
            backendFor: resolveBackendFor,
            // 与 run_continue 同一份防向下派发/目标证明/车道表/认证清单接线。
            continueOptions: {
              prepareCall: () => prepareContinueCall({
                parentRunId: runId,
                delivery: undefined,
                expectedWorkspaceRoot,
              }),
            },
          } : {}),
        });
      } catch {
        // Any environmental failure (transcript I/O, lock contention, spawn):
        // fixed safe text. Never concatenate dynamic content; the prompt is
        // never echoed.
        return {
          isError: true,
          content: [{ type: "text", text: CORRECT_ERROR_TEXT }],
        };
      }
      // 边界门拒绝带固定文案原样返回（先于输出 schema，按 isError 面呈现）。
      if (typeof result?.boundaryText === "string" && result.boundaryText.length > 0) {
        return { isError: true, content: [{ type: "text", text: result.boundaryText }] };
      }

      // Project the closed-set outcome through the output schema in ONE try/catch.
      // Success spans queued (just appended), pending (idempotent re-queue),
      // delivered, rejected (closed-set reason), and the 第 165 批
      // continued / stopped_not_continued variants. The prompt, session id,
      // workspace path, PID, provider name, and argv NEVER appear in the result.
      try {
        let nextStepSituation = null;
        let nextStepDetail = null;
        if (result.outcome === "rejected") {
          if (result.reason === "terminal_run") {
            nextStepSituation = "terminal_run";
          } else if (result.stopThenContinue === "refused_before_stop") {
            nextStepSituation = "refused_before_stop";
            nextStepDetail = result.continueRejectionReason ?? null;
          } else if (result.reason === "not_correctable" && result.stop?.refusal) {
            nextStepSituation = "stop_refused";
            nextStepDetail = result.stop.refusal;
          } else if (result.reason === "not_correctable") {
            nextStepSituation = "not_correctable";
          }
        }
        const parsed = RUN_CORRECT_OUTPUT.parse({
          runId: result.runId,
          correctionId: result.correctionId,
          outcome: result.outcome,
          reason: result.outcome === "rejected" ? result.reason : null,
          stop: result.stop ?? null,
          childRunId: result.childRunId ?? null,
          continueRejectionReason: result.continueRejectionReason ?? null,
          stopThenContinue: result.stopThenContinue ?? null,
          ...(nextStepSituation !== null
            ? { nextStep: correctNextStep("mcp", nextStepSituation, nextStepDetail) }
            : {}),
        });
        return {
          content: [{ type: "text", text: JSON.stringify(parsed) }],
          structuredContent: parsed,
        };
      } catch {
        return {
          isError: true,
          content: [{ type: "text", text: CORRECT_ERROR_TEXT }],
        };
      }
    },
  );

  register(
    "run_status",
    {
      description: RUN_STATUS_DESCRIPTION,
      inputSchema: RUN_STATUS_INPUT,
      outputSchema: RUN_STATUS_OUTPUT,
      annotations: RUN_STATUS_ANNOTATIONS,
    },
    async ({ runId, expectedWorkspaceRoot }) => {
      // The entire service call + safe-payload construction + output-schema
      // validation are inside ONE try/catch. Any malformed service result or
      // schema mismatch must collapse to the fixed safe text — never leak the
      // SDK's detailed Output validation error (which can include field names,
      // expected types, or internal structure).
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
        // TD-341：runner 缺席证明 deps + 节流缓存注入（适配层接线）。前置筛选
        // 不过的运行零证明、字节不变。
        const status = await statusService({
          runId,
          runDir,
          ...(authorizedWorkspaceRoot !== undefined ? { authorizedWorkspaceRoot } : {}),
          runnerGoneDeps,
          runnerGoneCache: runnerGoneProofCache,
        });
        // Normalize timestamps defensively: a legacy/malformed transcript event
        // may have lastEventType present but lastEventTs null/NaN/non-string.
        // Incomplete pairs collapse to null rather than producing a payload that
        // would fail output-schema validation downstream.
        const lastEvent = isStringField(status.lastEventType) && isStringField(status.lastEventTs)
          ? {
              type: status.lastEventType,
              ts: status.lastEventTs,
              meaning: status.lastEventMeaning ?? null,
            }
          : null;
        const lastActivity = isStringField(status.lastActivityTs) && isStringField(status.lastActivityEventKind)
          ? {
              kind: status.lastActivityEventKind,
              ts: status.lastActivityTs,
              secondsSince: typeof status.secondsSinceActivity === "number" && Number.isFinite(status.secondsSinceActivity)
                ? status.secondsSinceActivity
                : null,
            }
          : null;
        // M12-17: normalize the stage defensively — a service value whose phase
        // is outside the closed set (or a missing/malformed stage object)
        // degrades to "unknown" with null age; it can never leak an unvalidated
        // string onto the wire or crash the strict output schema.
        const rawStage = status.executionStage;
        const executionStage =
          rawStage && typeof rawStage === "object" && EXECUTION_STAGES.includes(rawStage.phase)
            ? {
                phase: rawStage.phase,
                sinceTs: isStringField(rawStage.sinceTs) ? rawStage.sinceTs : null,
                secondsSince: typeof rawStage.secondsSince === "number" && Number.isFinite(rawStage.secondsSince)
                  ? rawStage.secondsSince
                  : null,
              }
            : { phase: "unknown", sinceTs: null, secondsSince: null };
        // TD-150 批B: normalize the scorecard summary defensively — a malformed
        // service value degrades to ABSENT (never null, never partial). The name
        // list keeps only usable strings; evidence/detail free text can never
        // ride along because no other field of the check is read.
        // TD-153 (2026-09-18) semantic tightening: bad SHAPES (non-array
        // failedChecks / non-string entries) still normalize per M4 above; a
        // WELL-FORMED string that is NOT a closed-set member (and a list
        // exceeding the catalog size) is NO LONGER silently passed through —
        // the strict output schema's enum + derived max below reject the parse
        // and the whole call collapses to STATUS_ERROR_TEXT. Drift defense
        // (TD-161 lesion family): no filtering-then-"complete", no truncation.
        const rawScorecard = status.scorecardSummary;
        const scorecardSummary =
          rawScorecard && typeof rawScorecard === "object" && !Array.isArray(rawScorecard)
            ? {
                passed: rawScorecard.passed === true,
                failedChecks: Array.isArray(rawScorecard.failedChecks)
                  ? rawScorecard.failedChecks.filter((n) => isStringField(n))
                  : [],
              }
            : undefined;
        const payload = {
          runId: status.runId,
          // M11-8B closeout: project agentId through the SSOT (closed-set).
          // A service value that is not a valid canonical id → "unknown".
          agentId: safeProjectAgentId(status.agentId),
          state: status.state,
          terminal: status.terminal,
          executionStage,
          lastEvent,
          lastActivity,
          ...(scorecardSummary ? { scorecardSummary } : {}),
          ...(isStringField(status.leadAdvisoryWire) ? { leadAdvisory: status.leadAdvisoryWire } : {}),
          ...(status.activitySummary ? { activitySummary: status.activitySummary } : {}),
        };
        // M12-8B: bounded progressive-disclosure metadata — a pure function of
        // the already-projected machine facts (no extra reads, no semantics).
        // TD-150 批B: the scorecard fact joins the fact matrix — a visible
        // scorecard failure (warn-gate completed run) steers the drilldowns.
        payload.availableDrilldowns = selectDrilldowns("run_status", {
          state: payload.state,
          terminal: payload.terminal,
          scorecardFailed: payload.scorecardSummary?.passed === false,
        });
        // M11-8B closeout: return the PARSED safe object. The strict output
        // schema is the trust boundary; a malformed service result (extra keys,
        // invalid agentId, bad types) collapses to the fixed safe text.
        const parsed = RUN_STATUS_OUTPUT.parse(payload);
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
            content: [{ type: "text", text: STATUS_WORKSPACE_MISMATCH_TEXT }],
          };
        }
        // Redaction: fixed safe text. Covers service throw, malformed result,
        // and any payload/schema mismatch. Never surface err.message/path/secret
        // or SDK validation detail.
        return {
          isError: true,
          content: [{ type: "text", text: STATUS_ERROR_TEXT }],
        };
      }
    },
  );

  register(
    "run_collect",
    {
      description: RUN_COLLECT_DESCRIPTION,
      inputSchema: RUN_COLLECT_INPUT,
      outputSchema: RUN_COLLECT_OUTPUT,
      annotations: RUN_COLLECT_ANNOTATIONS,
    },
    async ({ runId, cursor, mode, expectedWorkspaceRoot }) => {
      // Entire service call + projection + redaction + output validation in ONE
      // try/catch. Any failure collapses to the fixed safe text — never leak
      // SDK output-validation error, raw exception, path, or secret.
      //
      // M11-4 CTO rework (Fix D): MCP is ALWAYS in projection mode, so the
      // audit append is ALWAYS deferred until projection + output validation
      // succeed. The OLD code only deferred when a cursor was present, so a
      // cursor-less page 1 whose service succeeded but projection failed
      // still appended an audit event (RED-3). Now page 1 also commits zero
      // on any failure.
      //
      // M12-2A: compact+cursor is rejected BEFORE the service call / read /
      // append. compact reads the same snapshot but never paginates, so a
      // cursor is meaningless and must not reach the service. Only the fixed
      // safe text is returned.
      //
      // run_collect appends one audit event to the run's transcript,
      // so it is an A-class call — the target comes ONLY from this call's
      // expectedWorkspaceRoot. collectRunMessages verifies the run's
      // ownership against that root (fail closed before any read-side fetch
      // or append); the default binding is not consulted.
      try {
        if ((mode ?? "full") === "compact" && cursor != null) {
          return {
            isError: true,
            content: [{ type: "text", text: COLLECT_ERROR_TEXT }],
          };
        }
        const target = proveCallWorkspaceRoot(expectedWorkspaceRoot);
        if (target.error) {
          return {
            isError: true,
            content: [{ type: "text", text: target.error }],
          };
        }
        const raw = await collectService({
          runId, runDir, limit: COLLECT_LIMIT, cursor,
          deferAppend: true,
          authorizedWorkspaceRoot: target.proof.root,
        });
        const payload = (projectCollectResultFn ?? projectCollectResult)(raw, { runId, cursor, mode });
        // TD-121: fail closed on a page whose page-level truncated/nextCursor
        // pair is inconsistent (see collectPageConsistencyViolation). This runs
        // BEFORE agentId projection, drilldown selection, the schema parse, and
        // the deferred audit commit — a violating page appends nothing and
        // collapses to the fixed safe text via the catch below.
        if (collectPageConsistencyViolation(payload)) {
          throw new Error("collect page consistency violation");
        }
        // M11-8B closeout: project agentId through the SSOT and return the
        // PARSED safe object. The strict schema is the trust boundary.
        payload.agentId = safeProjectAgentId(payload.agentId);
        // TD-224: compact too_large gets an actionable in-band fallback —
        // static guidance text attached BEFORE the schema parse (fail-closed:
        // a bad attach collapses to the fixed error with zero audit append).
        if (payload.compactStatus === "too_large") {
          payload.compactFallback = COLLECT_COMPACT_TOO_LARGE_GUIDANCE;
        }
        // M12-8B: bounded progressive-disclosure metadata — computed BEFORE the
        // schema parse so the deferred-audit semantics hold unchanged: any
        // drilldown failure would collapse to the fixed error with zero append
        // (commitAppend still runs only after parse succeeds).
        payload.availableDrilldowns = selectDrilldowns("run_collect", {
          view: payload.view ?? "full",
          nextCursor: payload.nextCursor,
          compactStatus: payload.compactStatus ?? null,
        });
        const parsed = RUN_COLLECT_OUTPUT.parse(payload);
        // Projection + schema validation succeeded → safe to commit the audit.
        if (typeof raw.commitAppend === "function") {
          await raw.commitAppend();
        }
        return {
          content: [{ type: "text", text: JSON.stringify(parsed) }],
          structuredContent: parsed,
        };
      } catch (e) {
        // F5: a rejected cursor (malformed / stale / cross-run / snapshot-
        // changed / out-of-range — classified by TYPE, never by message) gets
        // the dedicated recovery copy instead of the generic diagnose pointer
        // (a rejected cursor is not a run failure). Zero-audit ordering is
        // preserved by structure: CursorRejectedError can only leave the
        // projection, which runs BEFORE the deferred commitAppend — a rejected
        // cursor appends no messages.collected event.
        if (e instanceof CursorRejectedError) {
          return {
            isError: true,
            content: [{ type: "text", text: COLLECT_CURSOR_REJECTED_TEXT }],
          };
        }
        // Ownership refusal gets its own fixed text: the Lead must be able to
        // tell "this run belongs to another project" from a generic collect
        // failure. Zero writes (the verifier runs before the audit commit).
        if (e?.code === "workspace_not_authorized") {
          return {
            isError: true,
            content: [{ type: "text", text: COLLECT_WORKSPACE_MISMATCH_TEXT }],
          };
        }
        return {
          isError: true,
          content: [{ type: "text", text: COLLECT_ERROR_TEXT }],
        };
      }
    },
  );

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
        // code) pair check. provider_auth carries a provider code; no_effect
        // carries completed_empty; every other category is null. An invalid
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

  register(
    "run_delivery",
    {
      description: RUN_DELIVERY_DESCRIPTION,
      inputSchema: RUN_DELIVERY_INPUT,
      outputSchema: RUN_DELIVERY_OUTPUT,
      annotations: RUN_DELIVERY_ANNOTATIONS,
    },
    async (input, extra) => {
      try {
        const runId = input?.runId;
        const waitMs = input?.waitMs;

        // M11-10: bounded read-only readiness handshake. The long poll re-reads
        // the transcript repeatedly, so it is workspace-bound (same proof as
        // run_await_result) and reuses the SDK-native notifications/progress
        // keepalive so a resetTimeoutOnProgress client spans the wait across the
        // MCP 60s default request timeout. The service never writes, never
        // stop/retry/accept/rejects; a pending-at-deadline outcome is a truthful
        // fact returned in the structured payload, never an error.
        if (waitMs !== undefined) {
          const resolvedBinding = await resolveReadWorkspaceBinding(input?.expectedWorkspaceRoot);
          if (resolvedBinding.error) {
            return { isError: true, content: [{ type: "text", text: resolvedBinding.error }] };
          }
          const binding = resolvedBinding.binding;
          if (!binding.bound) {
            return { isError: true, content: [{ type: "text", text: WORKSPACE_NOT_BOUND_TEXT }] };
          }
          const onPoll = makeDeliveryProgressPoll(extra);

          const result = await deliveryReadinessService({
            runId,
            runDir,
            waitMs,
            authorizedWorkspaceRoot: binding.root,
            // 第 120 批续修（审查 A5）：派生"被取代"时后代 D 必须通过同一个
            // 会话绑定根的归属核验。
            descendantWorkspaceRoot: binding.root,
            // M12-1S1: the wait path is already workspace-bound; thread the
            // inventory reader so a settled disallowed_path failure carries
            // the same additive nullable candidateInventory.
            computeInventoryFn: candidateInventoryReader,
            ...(onPoll ? { onPoll } : {}),
          });
          // Validate the readiness label through the closed-set enum — a value
          // outside the SSOT collapses to the fixed error.
          READINESS_ENUM.parse(result.readiness);
          if (typeof result.waitReturnedEarly !== "boolean") throw new Error("bad waitReturnedEarly");
          const payload = {
            ...buildRunDeliveryPayload(runId, result),
            readiness: result.readiness,
            waitReturnedEarly: result.waitReturnedEarly,
          };
          // M12-13: isolation-failure evidence is projected AFTER the shared
          // builder (the review bundle strict-parses the builder output against
          // the BASE and must stay byte-identical) — standalone only.
          payload.isolationFailure = safeProjectIsolationFailure(result.isolationFailure);
          // 决定 0098：adoption 由共享 service 附带（等待路径 git 只在返回前查
          // 一次，不进轮询）；安全投影后进独立出参。
          payload.adoption = safeProjectAdoption(result.adoption);
          // M12-8B: bounded progressive-disclosure metadata (wait path — same
          // projection as the point-in-time path via selectDeliveryDrilldowns).
          payload.availableDrilldowns = selectDeliveryDrilldowns(payload);
          // M12-12: self-describing notes (same shared projection as the
          // point-in-time path via selectDeliverySemanticNotes).
          payload.semanticNotes = selectDeliverySemanticNotes(payload);
          await attachVerificationGate(payload, result, runId);
          // 决定 0095：带 waitMs 的等待到期仍未收口（waitReturnedEarly:false 是
          // 唯一的"还在等"返回形状——settled/undeterminable 都提前返回）时给
          // nextStep；不带 waitMs 的即时查询不给。
          if (result.waitReturnedEarly === false) {
            payload.nextStep = buildNextStep({ surface: "mcp", situation: "delivery_unsettled" });
          } else if (result.supersededByRunId && isValidRunId(result.supersededByRunId)) {
            // 第 120 批：收口的交付已有被采纳的后代（派生事实）——无需再裁决，
            // 也不再给 run_continue 提示（谱系只裁决最终候选）。第 120 批续修
            // （审查 A5）：渲染前对后代 runId 再做一次合法性校验。
            payload.nextStep = buildNextStep({
              surface: "mcp",
              situation: "delivery_superseded",
              supersededByRunId: result.supersededByRunId,
            });
          } else if (result.resumedHint === true) {
            // 第 165 批（final）：被崩溃重放过的运行不能续派——不给
            // delivery_continuable（那会建议 run_continue），改说重放事实。
            payload.nextStep = buildNextStep({
              surface: "mcp",
              situation: "parent_resumed",
            });
          } else if (result.continuableHint === true) {
            // 决定 0112：因收口提前返回、且服务在同一份快照上判定了"带
            // continuable 派发的谱系成员、未采纳、线系未闭合"时给可续提示
            //（服务侧内部布尔，不进 BASE 出参）。acceptanceStatus 的"pending"
            //（未决定）转成 null 再传；已采纳时判定恒 false，走不进这里。
            payload.nextStep = buildNextStep({
              surface: "mcp",
              situation: "delivery_continuable",
              acceptanceStatus: payload.acceptanceStatus === "rejected" ? "rejected" : null,
            });
          }
          const parsed = RUN_DELIVERY_OUTPUT.parse(payload);
          return {
            content: [{ type: "text", text: JSON.stringify(parsed) }],
            structuredContent: parsed,
          };
        }

        // Point-in-time query (unchanged shape — no readiness/waitReturnedEarly).
        // The payload is built from the SAME projection as the wait path.
        //
        // M12-1S1: the candidate inventory reads the candidate worktree, so it
        // is authority-gated by the workspace binding. An unbound/failed
        // binding does NOT error the query — the service simply returns
        // candidateInventory null (never an unbound worktree/Git read).
        const resolvedBinding = await resolveReadWorkspaceBinding(input?.expectedWorkspaceRoot);
        if (resolvedBinding.error) {
          return { isError: true, content: [{ type: "text", text: resolvedBinding.error }] };
        }
        const binding = resolvedBinding.binding;
        const inventoryAuthority = binding.bound
          ? { authorizedWorkspaceRoot: binding.root, computeInventoryFn: candidateInventoryReader }
          : {};
        // 第 120 批续修（审查 A5/B1）：后代 runId 只在会话绑定根核验过被查询
        // 运行的读面上带出——绑定根同时作为 D 的归属核验根；未绑定（无归属
        // 授权）时不做派生，零全库预筛。
        const supersessionScope = binding.bound
          ? { descendantWorkspaceRoot: binding.root }
          : { skipSupersession: true };
        const delivery = await deliveryQueryService({ runId, runDir, ...inventoryAuthority, ...supersessionScope });
        const payload = buildRunDeliveryPayload(runId, delivery);
        // M12-13: isolation-failure evidence is projected AFTER the shared
        // builder (the review bundle strict-parses the builder output against
        // the BASE and must stay byte-identical) — standalone only.
        payload.isolationFailure = safeProjectIsolationFailure(delivery.isolationFailure);
        // 决定 0098：adoption 由共享 service 附带（仓库根=调用目标或会话绑定根；
        // 未绑定 → service 报 unchecked/unbound，不跑 git）；安全投影后进独立出参。
        payload.adoption = safeProjectAdoption(delivery.adoption);
        // M12-8B: bounded progressive-disclosure metadata (point-in-time path).
        payload.availableDrilldowns = selectDeliveryDrilldowns(payload);
        // M12-12: self-describing notes (point-in-time path).
        payload.semanticNotes = selectDeliverySemanticNotes(payload);
        await attachVerificationGate(payload, delivery, runId);
        // 第 120 批：即时查询也给出"已有被采纳的后代，无需再裁决"（派生事实，
        // 复用已有的可选 nextStep 字段——不改输出 schema）。等待路径在收口
        // 提前返回时给同一句。第 120 批续修（审查 A5）：渲染前校验后代 runId。
        if (delivery.supersededByRunId && isValidRunId(delivery.supersededByRunId)) {
          payload.nextStep = buildNextStep({
            surface: "mcp",
            situation: "delivery_superseded",
            supersededByRunId: delivery.supersededByRunId,
          });
        }
        const parsed = RUN_DELIVERY_OUTPUT.parse(payload);
        return {
          content: [{ type: "text", text: JSON.stringify(parsed) }],
          structuredContent: parsed,
        };
      } catch (e) {
        // 0097 五′：归属拒绝专属固定文案（wait 路径在初始读与每次轮询读前
        // fail-closed 核验归属；固定文案，不回显路径或 runId）。
        if (e?.code === "workspace_not_authorized") {
          return {
            isError: true,
            content: [{ type: "text", text: DELIVERY_QUERY_WORKSPACE_MISMATCH_TEXT }],
          };
        }
        return {
          isError: true,
          content: [{ type: "text", text: DELIVERY_QUERY_ERROR_TEXT }],
        };
      }
    },
  );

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
        // registryPath：服务端中止需要鉴权的后端取派发该运行的 agent（启动配置的
        // 同一份 registry）。停止目标解析不出来时服务不认领终态，下面的 payload
        // 如实回显 terminalAccepted:false / sideEffectAttempted:false。
        const result = await stopService({
          runId,
          runDir,
          registryPath,
          // b158a：停止目标的后端身份取生效条目（私有去四轴后 raw 无 backend）。
          lanesMergeDoc: serverLanesDoc(),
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

  // 决定 0129：runs_list 工具已删（Owner 批准的真删除式减面，20→17）。能力并入
  // lead_preflight 的可选 recentRuns 输入（同一 listRuns 服务、条目同形、limit
  // 1..100 与 activeOnly 都保留、含截断与 unresolvedCount 事实）；CLI
  // `wao runs list` 照旧。

  // ===== run_await_result (M12-3 read-only composite; 批 119 起是 MCP 面唯一的
  // 等待工具——重复调用（单次 waitMs 用缺省值，TD-364）直到终态；长等待走 CLI
  // `wao runs wait <runId> --until-settled`） =====

  register(
    "run_await_result",
    {
      description: RUN_AWAIT_RESULT_DESCRIPTION,
      inputSchema: RUN_AWAIT_RESULT_INPUT,
      outputSchema: RUN_AWAIT_RESULT_OUTPUT,
      annotations: RUN_AWAIT_RESULT_ANNOTATIONS,
    },
    async (input, extra) => {
      try {
        const runId = input?.runId;
        if (!isValidRunId(runId)) {
          return { isError: true, content: [{ type: "text", text: RUN_AWAIT_RESULT_ERROR_TEXT }] };
        }
        const resolvedBinding = await resolveReadWorkspaceBinding(input?.expectedWorkspaceRoot);
        if (resolvedBinding.error) {
          return { isError: true, content: [{ type: "text", text: resolvedBinding.error }] };
        }
        const binding = resolvedBinding.binding;
        if (!binding.bound) {
          return { isError: true, content: [{ type: "text", text: WORKSPACE_NOT_BOUND_TEXT }] };
        }

        // Standard notifications/progress keepalive (opt-in via onprogress),
        // same mechanism as run_delivery's wait. The service throttles to a
        // 30000 ms default INDEPENDENT of its internal poll interval, so
        // notifications stay bounded even with a tiny poll interval.
        const progressToken = extra?._meta?.progressToken;
        const hasKeepalive = progressToken !== undefined && progressToken !== null
          && typeof extra?.sendNotification === "function";
        const onProgress = hasKeepalive
          ? async ({ fraction }) => {
              const progress = Math.max(1, Math.floor(fraction * 100));
              await extra.sendNotification({
                method: "notifications/progress",
                params: {
                  progressToken,
                  progress,
                  total: 100,
                },
              });
            }
          : undefined;

        const result = await runAwaitResultService({
          runId,
          runDir,
          ...(input?.afterSeq !== undefined ? { afterSeq: input.afterSeq } : {}),
          waitMs: input?.waitMs ?? RUN_AWAIT_RESULT_DEFAULT_MS,
          authorizedWorkspaceRoot: binding.root,
          ...(input?.acknowledgedAttentionIds !== undefined
            ? { acknowledgedAttentionIds: input.acknowledgedAttentionIds }
            : {}),
          ...(onProgress ? { onProgress } : {}),
        });

        // M12-6 FR-08: cross-field truth boundary BEFORE any structured content
        // is published. The service contract is
        //   observationOutcome==="observed"    ⇔ readFailureReason===null
        //   observationOutcome==="read_failure" ⇔ readFailureReason∈READ_FAILURE_REASONS
        // A malformed/injected service result violating either direction must
        // NEVER be silently coerced into a valid-looking outcome (e.g. a
        // read_failure with a null reason, or an observed outcome carrying a
        // reason) — it collapses to the fixed opaque error below with no
        // structuredContent and no dynamic detail. This is an explicit adapter
        // check, NOT a zod superRefine: the SDK's serialization of custom
        // refinements into the JSON output schema is not reliable, and the
        // check must run before the schema parse regardless.
        const outcome = result?.observationOutcome;
        const reason = result?.readFailureReason;
        const invariantHolds = (outcome === "observed" && reason === null)
          || (outcome === "read_failure" && READ_FAILURE_REASONS.includes(reason));
        if (!invariantHolds) {
          // Fixed opaque error — the catch below must not see any dynamic text.
          throw new Error("run_await_result service contract violation");
        }

        const payload = {
          runId,
          agentId: safeProjectAgentId(result.agentId),
          state: result.state,
          terminal: result.terminal,
          cursor: result.cursor,
          returnedEarly: result.returnedEarly,
          waitedMs: result.waitedMs,
          observationOutcome: outcome,
          readFailureReason: reason,
          liveness: result.liveness,
          activityEventCount: result.activityEventCount,
          lastActivityKind: result.lastActivityKind,
          ownerHeartbeat: result.ownerHeartbeat,
          result: result.result,
          outcome: result.outcome ?? null,
          // M12-14: additive closed-set isolation reason. Gated on the ALREADY
          // safe-projected outcome code so the reason can never appear without
          // a workdir_escape settlement, and admitted only as an exact SSOT
          // member — an absent/malformed/unknown value collapses to null.
          isolationFailureReason: result.outcome?.delivery?.isolationFailureCode === "workdir_escape"
            && ISOLATION_VIOLATION_REASONS.includes(result.isolationFailureReason)
            ? result.isolationFailureReason
            : null,
          // M12-11: additive observation/termination facts (the shared
          // observation/termination schema). No fabricated fields — termination
          // is null unless a terminal state was cleanly observed.
          observation: result.observation,
          termination: result.termination ?? null,
          ...(result.attention && result.summary
            ? { attention: result.attention, summary: result.summary }
            : {}),
        };

        // M12-8B: bounded progressive-disclosure metadata — a pure function of
        // the already-projected machine facts (state/outcome/result status).
        payload.availableDrilldowns = selectDrilldowns("run_await_result", {
          state: payload.state,
          terminal: payload.terminal,
          observationOutcome: payload.observationOutcome,
          readFailureReason: payload.readFailureReason ?? null,
          liveness: payload.liveness,
          resultStatus: payload.result?.status ?? "unavailable",
          // M12-9 Package C: outcome-derived read facts pick the most relevant
          // read-only drilldown (delivery review / diagnose) on a terminal run.
          outcomeReadiness: payload.outcome?.delivery?.readiness ?? null,
          outcomeVerificationStatus: payload.outcome?.delivery?.verificationStatus ?? null,
          outcomeDeliveryFailureCode: payload.outcome?.delivery?.failureCode ?? null,
          // 批 119：终态而交付仍未收口（收口判定 SSOT）——下钻指向 run_delivery 等收口。
          deliverySettlementPending: payload.terminal === true && result.deliverySettlementPending === true,
        });
        // M12-12: self-describing notes — a pure function of the M12-11
        // observation outcome + termination source, plus (on a terminal run) the
        // M12-9 outcome diagnosis category + delivery facts. Attached immediately
        // before the strict parse (same trust boundary as availableDrilldowns).
        // TD-232：compact too_large 带内降级指引（run_collect 同款静态文本，
        // 由 server.js 单一常量承载——两工具零漂移）。
        if (payload.result && payload.result.status === "too_large") {
          payload.result.compactFallback = COLLECT_COMPACT_TOO_LARGE_GUIDANCE;
        }
        // 第 164 批：只有 attention 返回带 nextStep（看摘要 / 读 run_activity /
        // 继续等时把 attentionId 加进下一轮的 acknowledgedAttentionIds）。
        if (payload.attention) {
          payload.nextStep = buildNextStep({ surface: "mcp", situation: "attention" });
        }
        payload.semanticNotes = selectSemanticNotes("run_await_result", {
          observationOutcome: payload.observationOutcome,
          outcome: payload.observation?.outcome,
          terminal: payload.terminal,
          terminationSource: payload.termination?.source ?? null,
          diagnosisCategory: payload.outcome?.diagnosis?.category ?? null,
          deliveryReadiness: payload.outcome?.delivery?.readiness ?? null,
          deliveryVerificationStatus: payload.outcome?.delivery?.verificationStatus ?? null,
          deliveryFailureCode: payload.outcome?.delivery?.failureCode ?? null,
          deliveryRequested: payload.outcome?.delivery?.requested ?? null,
          transcriptQuiet: result.transcriptQuiet === true,
        });

        const parsed = RUN_AWAIT_RESULT_OUTPUT.parse(payload);
        return {
          content: [{ type: "text", text: JSON.stringify(parsed) }],
          structuredContent: parsed,
        };
      } catch (e) {
        // 0097 五′：归属拒绝专属固定文案（服务在初始读与每次轮询读前 fail-closed
        // 核验归属；固定文案，不回显路径或 runId）。
        if (e?.code === "workspace_not_authorized") {
          return {
            isError: true,
            content: [{ type: "text", text: RUN_AWAIT_RESULT_WORKSPACE_MISMATCH_TEXT }],
          };
        }
        return {
          isError: true,
          content: [{ type: "text", text: RUN_AWAIT_RESULT_ERROR_TEXT }],
        };
      }
    },
  );

  // ===== run_activity (M12-8 read-only activity timeline) =====

  register(
    "run_activity",
    {
      description: RUN_ACTIVITY_DESCRIPTION,
      inputSchema: RUN_ACTIVITY_INPUT,
      outputSchema: RUN_ACTIVITY_OUTPUT,
      annotations: RUN_ACTIVITY_ANNOTATIONS,
    },
    async (input) => {
      try {
        const runId = input?.runId;
        if (!isValidRunId(runId)) {
          return { isError: true, content: [{ type: "text", text: RUN_ACTIVITY_ERROR_TEXT }] };
        }
        const resolvedBinding = await resolveReadWorkspaceBinding(input?.expectedWorkspaceRoot);
        if (resolvedBinding.error) {
          return { isError: true, content: [{ type: "text", text: resolvedBinding.error }] };
        }
        const binding = resolvedBinding.binding;
        if (!binding.bound) {
          return { isError: true, content: [{ type: "text", text: WORKSPACE_NOT_BOUND_TEXT }] };
        }

        // Single read-only snapshot (zero append). The reader verifies workspace
        // ownership fail-closed; the returned snapshot is UNTRUSTED and handed
        // to the pure projector for all classification/redaction/cursor shaping.
        const snapshot = await runActivityReader({
          runId,
          runDir,
          authorizedWorkspaceRoot: binding.root,
        });

        const page = projectRunActivity(snapshot, {
          runId,
          order: input?.order ?? "desc",
          ...(input?.categories ? { categories: input.categories } : {}),
          ...(input?.afterSeq !== undefined ? { afterSeq: input.afterSeq } : {}),
          ...(input?.cursor ? { cursor: input.cursor } : {}),
          ...(input?.pageSize !== undefined ? { pageSize: input.pageSize } : {}),
        });

        // M12-8B: bounded progressive-disclosure metadata — a pure function of
        // the projected page facts (zero extra reads, zero append).
        page.availableDrilldowns = selectDrilldowns("run_activity", {
          terminal: page.terminal,
          nextCursor: page.nextCursor,
        });

        const parsed = RUN_ACTIVITY_OUTPUT.parse(page);
        return {
          content: [{ type: "text", text: JSON.stringify(parsed) }],
          structuredContent: parsed,
        };
      } catch (e) {
        // M12-19: a rejected cursor (stale / cross-run / cross-view / snapshot-
        // changed / out-of-range / malformed token) is classified by TYPE
        // (instanceof CursorRejectedError) — never by matching error strings —
        // and folded into the BOUNDED structured recovery: cursor_rejected + the
        // static choices. isError:true so the SDK SKIPS success-output-schema
        // validation (the declared outputSchema is the success shape; the SDK
        // drops a top-level union outputSchema) and passes the recovery
        // structuredContent through unchanged. The payload is the SSOT constants
        // only (validated by the strict recovery parser), so it reveals no raw
        // cursor, no mismatch subtype, no path, and no dynamic error text. WAO
        // presents facts + choices only — it never auto-retries or auto-restarts
        // pagination (the recovery carries no page-1 result). Every other
        // failure (workspace, envelope, malformed service result, output
        // validation, unexpected internal error) falls through to the fixed
        // generic error with NO structuredContent.
        if (e instanceof CursorRejectedError) {
          return {
            isError: true,
            // C2：text 自含恢复要点（同一 SSOT 常量生成），claude 类只读 text 的
            // 宿主不再失明；前缀不变。
            content: [{ type: "text", text: RUN_ACTIVITY_CURSOR_REJECTED_TEXT }],
            structuredContent: RUN_ACTIVITY_RECOVERY.parse(buildCursorRecovery()),
          };
        }
        // 0097 五′：归属拒绝专属固定文案——Lead 分得清"属于另一项目"与一般失败
        //（run_collect 同款纪律；固定文案，不回显路径或 runId）。
        if (e?.code === "workspace_not_authorized") {
          return {
            isError: true,
            content: [{ type: "text", text: RUN_ACTIVITY_WORKSPACE_MISMATCH_TEXT }],
          };
        }
        return {
          isError: true,
          content: [{ type: "text", text: RUN_ACTIVITY_ERROR_TEXT }],
        };
      }
    },
  );

  // ===== playbook catalog MCP resources (M12-10: the catalog moved OFF the
  //       tool surface to progressive-disclosure resources) =====
  //
  // A Lead discovers and reads the catalog via resources/list + resources/read:
  //   wao://playbooks            — static summary (the four built-in ids).
  //   wao://playbooks/{id}       — per-id detail, registered as a STATIC
  //                                resource for each known id (so resources/list
  //                                advertises them deterministically) PLUS a
  //                                ResourceTemplate that handles arbitrary ids
  //                                with the same fixed safe-not-found behavior.
  // No workspace binding, no registry/runDir read, no transcript mutation. Every
  // read validates through the catalog SSOT and collapses any malformed/injected
  // service output (or an unknown id) to a fixed safe text inside one try/catch —
  // no err.message, id, path, or catalog content is echoed.

  // --- summary resource: the four built-in ids as compact summaries. ---
  mcp.registerResource(
    "playbooks-summary",
    PLAYBOOK_SUMMARY_URI,
    {
      description: "Built-in Lead playbooks as compact summaries (id, version, title, summary, lanePattern). Read-only; a decision scaffold the Lead adapts.",
      mimeType: PLAYBOOK_MIME,
    },
    async (uri) => {
      // The service output is UNTRUSTED. validatePlaybookSummaryList enforces
      // exactly-four-approved-ids, stable order, strict five-key entries, and the
      // closed lanePattern enum; the text is built from the VALIDATED return.
      try {
        const playbooks = validatePlaybookSummaryList(playbookListService());
        return { contents: [{ uri: uri.href, mimeType: PLAYBOOK_MIME, text: JSON.stringify({ playbooks }) }] };
      } catch {
        return { contents: [{ uri: uri.href, mimeType: "text/plain", text: PLAYBOOK_SUMMARY_ERROR_TEXT }] };
      }
    },
  );

  // --- per-id detail: a static resource per known id + the {id} template. ---
  // The static resources make resources/list deterministic (advertise all four
  // known ids without depending on a Host honoring a template list callback).
  // The template handles arbitrary ids: an unknown id reaches the template,
  // validatePlaybookV1 binds it to the catalog closed set and fails closed, and
  // the fixed safe text is returned (static resources take precedence for known
  // ids, so a known id never routes here).
  const readPlaybookDetail = async (uri, id) => {
    // validatePlaybookV1 binds the returned object to the REQUESTED id and runs
    // the full contract (min<=max, Advisor/Auditor-not-core, strict keys,
    // per-field bounds, 12 KiB). A valid-shaped-but-unknown id, an id mismatch,
    // and any semantic violation all collapse to the fixed error here.
    try {
      const playbook = validatePlaybookV1(playbookGetService({ id }), id);
      return { contents: [{ uri: uri.href, mimeType: PLAYBOOK_MIME, text: JSON.stringify({ playbook }) }] };
    } catch {
      return { contents: [{ uri: uri.href, mimeType: "text/plain", text: PLAYBOOK_DETAIL_ERROR_TEXT }] };
    }
  };

  for (const id of PLAYBOOK_IDS) {
    mcp.registerResource(
      `playbook-detail-${id}`,
      `wao://playbooks/${id}`,
      {
        description: `The built-in Lead playbook '${id}' (full detail: roles, phases, evidence gates, completion evidence, escalation). Read-only; the Lead adapts it.`,
        mimeType: PLAYBOOK_MIME,
      },
      async (uri) => readPlaybookDetail(uri, id),
    );
  }

  mcp.registerResource(
    "playbook-detail",
    new ResourceTemplate(PLAYBOOK_DETAIL_TEMPLATE, { list: undefined }),
    {
      description: "A built-in Lead playbook by id (full detail). Unknown ids return a fixed safe error.",
      mimeType: PLAYBOOK_MIME,
    },
    async (uri, variables) => readPlaybookDetail(uri, variables.id),
  );

  // ===== M12-12 semantic-notes catalog resources (read-only) =====
  //
  // A Lead discovers the self-describing note catalog via resources/list +
  // resources/read. The summary lists every note id + meaning; the {id} template
  // serves the full three-key note for any id. There is NO per-id static resource
  // (the template handles all ids). Every read validates through the catalog SSOT
  // and collapses any unknown/malformed id to a fixed safe text inside one
  // try/catch — no err.message, id, path, or catalog content is echoed.

  // --- summary resource: every note id + meaning, in SSOT order. ---
  mcp.registerResource(
    "semantics-summary",
    SEMANTICS_SUMMARY_URI,
    {
      description: "Self-describing result note catalog: every semanticNote id with its meaning. Read-only; full detail per note at wao://semantics/{id}.",
      mimeType: SEMANTICS_MIME,
    },
    async (uri) => {
      try {
        const semantics = getSemanticSummary();
        return { contents: [{ uri: uri.href, mimeType: SEMANTICS_MIME, text: JSON.stringify({ semantics }) }] };
      } catch {
        return { contents: [{ uri: uri.href, mimeType: "text/plain", text: SEMANTICS_SUMMARY_ERROR_TEXT }] };
      }
    },
  );

  // --- per-id detail: a ResourceTemplate only (NO static resource per id). ---
  // A known id resolves to the full validated three-key note; an unknown/malformed
  // id reaches the template, getSemanticNoteById returns null, and the fixed safe
  // text is returned — the requested id is never echoed.
  mcp.registerResource(
    "semantics-detail",
    new ResourceTemplate(SEMANTICS_DETAIL_TEMPLATE, { list: undefined }),
    {
      description: "A self-describing result note by id (full detail: meaning + doesNotMean). Unknown ids return a fixed safe error.",
      mimeType: SEMANTICS_MIME,
    },
    async (uri, variables) => {
      try {
        const note = getSemanticNoteById(variables?.id);
        if (!note) {
          return { contents: [{ uri: uri.href, mimeType: "text/plain", text: SEMANTICS_DETAIL_ERROR_TEXT }] };
        }
        return { contents: [{ uri: uri.href, mimeType: SEMANTICS_MIME, text: JSON.stringify({ note }) }] };
      } catch {
        return { contents: [{ uri: uri.href, mimeType: "text/plain", text: SEMANTICS_DETAIL_ERROR_TEXT }] };
      }
    },
  );

  // ===== run_delivery_review (M11-3C workspace-bound read-only diff projection) =====

  register(
    "run_delivery_review",
    {
      description: DELIVERY_REVIEW_DESCRIPTION,
      inputSchema: DELIVERY_REVIEW_INPUT,
      outputSchema: DELIVERY_REVIEW_OUTPUT,
      annotations: DELIVERY_REVIEW_ANNOTATIONS,
    },
    async (input) => {
      // The service output is UNTRUSTED. The handler must build a NEW validated
      // payload from the service result — it must NOT return the raw service
      // object or parse-then-return. The entire service call + projection +
      // cross-field validation + outputSchema.parse is inside ONE try/catch so
      // any violation collapses to the fixed error with no structuredContent.
      try {
        // M11-3C closeout: pre-validate model input BEFORE workspace binding or
        // any service call. Invalid runId/cursor → fixed error, serviceCalls=0.
        const runId = input?.runId;
        if (!isValidRunId(runId)) {
          return { isError: true, content: [{ type: "text", text: DELIVERY_REVIEW_ERROR_TEXT }] };
        }
        const cursor = input?.cursor;
        if (cursor !== undefined) {
          if (typeof cursor !== "string" || cursor.length === 0 || cursor.length > 192
              || !/^[A-Za-z0-9_-]+$/.test(cursor)) {
            return { isError: true, content: [{ type: "text", text: DELIVERY_REVIEW_ERROR_TEXT }] };
          }
        }
        const fileIndex = input?.fileIndex;

        // Workspace binding — review is workspace-bound (the service needs the
        // authorized source repo to prove the exact commit). No binding → the
        // service is NEVER called.
        const resolvedBinding = await resolveReadWorkspaceBinding(input?.expectedWorkspaceRoot);
        if (resolvedBinding.error) {
          return { isError: true, content: [{ type: "text", text: resolvedBinding.error }] };
        }
        const binding = resolvedBinding.binding;
        if (!binding.bound) {
          return { isError: true, content: [{ type: "text", text: WORKSPACE_NOT_BOUND_TEXT }] };
        }

        const result = await deliveryReviewService({
          runId,
          runDir,
          authorizedWorkspaceRoot: binding.root,
          fileIndex,
          ...(cursor !== undefined ? { cursor } : {}),
        });

        // Build a NEW payload from the service result — validate every field and
        // cross-check consistency. Any violation throws → fixed error.
        const payload = projectReviewResult(result, { runId });
        DELIVERY_REVIEW_OUTPUT.parse(payload);
        return {
          content: [{ type: "text", text: JSON.stringify(payload) }],
          structuredContent: payload,
        };
      } catch (e) {
        // F5: a rejected cursor (typed CursorRejectedError from the decode/
        // validation path — including the not-yet-paginated artifact gates)
        // gets the dedicated recovery copy; every other failure keeps the
        // fixed generic error with no structuredContent.
        if (e instanceof CursorRejectedError) {
          return {
            isError: true,
            content: [{ type: "text", text: DELIVERY_REVIEW_CURSOR_REJECTED_TEXT }],
          };
        }
        // TD-324（83 批 W2）：归属拒绝专属固定文案（run_activity 同款纪律；服务层
        // typed code，先于任何 Git 证明与内容读取）——不再折叠成笼统 failed。
        if (e?.code === "workspace_not_authorized") {
          return {
            isError: true,
            content: [{ type: "text", text: DELIVERY_REVIEW_WORKSPACE_MISMATCH_TEXT }],
          };
        }
        return {
          isError: true,
          content: [{ type: "text", text: DELIVERY_REVIEW_ERROR_TEXT }],
        };
      }
    },
  );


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

  // ===== run_delivery_reverify (audited unchanged-artifact re-verification) =====

  register(
    "run_delivery_reverify",
    {
      description: RUN_DELIVERY_REVERIFY_DESCRIPTION,
      inputSchema: RUN_DELIVERY_REVERIFY_INPUT,
      outputSchema: RUN_DELIVERY_REVERIFY_OUTPUT,
      annotations: RUN_DELIVERY_REVERIFY_ANNOTATIONS,
    },
    async ({ runId, reason, attempt, setupCommands, timeoutMs, expectedWorkspaceRoot }) => {
      try {
        // Pre-validate runId before workspace binding or any service call.
        if (!isValidRunId(runId)) {
          return { isError: true, content: [{ type: "text", text: DELIVERY_REVERIFY_ERROR_TEXT }] };
        }
        // the reverify target comes ONLY from this call's
        // expectedWorkspaceRoot (proved canonical Git top-level). The service
        // proves ownership + verifies the unchanged artifact against that
        // root — the default binding is not consulted.
        const target = proveCallWorkspaceRoot(expectedWorkspaceRoot);
        if (target.error) {
          return { isError: true, content: [{ type: "text", text: target.error }] };
        }
        const result = await withBoundedWait(deliveryReverifyService({
          runId,
          runDir,
          reason,
          ...(attempt !== undefined ? { attempt } : {}),
          ...(setupCommands !== undefined ? { setupCommands } : {}),
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
          authorizedWorkspaceRoot: target.proof.root,
        }), { runId, op: "run_delivery_reverify" });
        if (result?.__boundedWaitPending) {
          const pending = RUN_DELIVERY_REVERIFY_OUTPUT.parse({
            status: "pending",
            runId,
            guidance: [...DELIVERY_PENDING_GUIDANCE],
          });
          return {
            content: [{
              type: "text",
              text: `run_delivery_reverify pending: re-verification still running after the bounded wait `
                + `(${Math.round(DELIVERY_BOUNDED_WAIT_MS / 1000)}s). The re-verification continues in this MCP `
                + `server process; if that process is replaced, it stops. Poll `
                + `run_delivery with { runId: "${runId}", waitMs } for the settled outcome (including a late failure). `
                + "Avoid concurrent re-calls while the first is in flight — reentry re-executes verification. "
                // 第 137a 批：同 run_delivery_repackage 的 pending 回执——出路先 MCP 后 CLI。
                // 续修 1（会审 kimi、sol）：CLI 写法要能重跑**同一次尝试**——按本次调用的
                // 实际输入补齐。只给 --reason 时，原调用 attempt: 2 的照抄会按缺省
                // attempt 1 读回第一条链的旧结果。attempt 2 才写（1 是缺省）；显式给了
                // timeoutMs 写那个数；非空 setupCommands 写文件占位（内容就是同一组
                // 命令——命令正文不进回执）；--cwd 只给占位，不回显绝对路径。三个值
                // 都过输入 schema（闭集 / 有界整数），runId 已过 isValidRunId。
                + buildInterruptedRerunNextStep(
                  "run_delivery_reverify",
                  [
                    `wao runs delivery reverify ${runId}`,
                    `--reason ${reason}`,
                    ...(attempt === 2 ? ["--attempt 2"] : []),
                    ...(Array.isArray(setupCommands) && setupCommands.length > 0
                      ? ["--setup-commands-file <FILE>"]
                      : []),
                    ...(timeoutMs !== undefined ? [`--timeout-ms ${timeoutMs}`] : []),
                    "--cwd <expectedWorkspaceRoot>",
                  ].join(" "),
                ),
            }],
            structuredContent: pending,
          };
        }
        // TD-324：withBoundedWait 把服务拒绝按值返回（TD-215 迟拒合同；TD-226 在
        // repackage 面的同款补丁）——先把原始错误原样重抛，让下方 typed 分类看见
        // 本来的 code（归属拒绝），而不是被 "runId mismatch" 掩盖成笼统文案。
        if (result instanceof Error) throw result;
        // Build a NEW payload from the service result — validate every field
        // through closed sets. Any violation throws → fixed safe error with no
        // structuredContent; no command/path/stderr/event/credential is echoed.
        if (result.runId !== runId) throw new Error("runId mismatch");
        const deliveryCommit = COMMIT_HASH_SCHEMA.parse(result.deliveryCommit);
        if (!Number.isInteger(result.attempt) || result.attempt < 1 || result.attempt > 2) {
          throw new Error("bad reverify attempt");
        }
        if (!["created", "resumed", "idempotent"].includes(result.state)) {
          throw new Error("bad reverify state");
        }
        if (!REVERIFY_REASONS.includes(result.reason)) throw new Error("bad reverify reason");
        if (!["passed", "failed", "unavailable"].includes(result.verificationStatus)) {
          throw new Error("bad verificationStatus");
        }
        if (result.failureCode !== null && result.failureCode !== undefined
            && !REVERIFY_FAILURE_CODES.includes(result.failureCode)) {
          throw new Error("bad failureCode");
        }
        const failureCode = result.failureCode ?? null;
        if (typeof result.requested !== "boolean") throw new Error("requested not boolean");
        if (typeof result.outcomeRecorded !== "boolean") throw new Error("outcomeRecorded not boolean");
        const payload = {
          runId,
          deliveryCommit,
          attempt: result.attempt,
          state: result.state,
          reason: result.reason,
          verificationStatus: result.verificationStatus,
          failureCode,
          requested: result.requested,
          outcomeRecorded: result.outcomeRecorded,
        };
        const parsed = RUN_DELIVERY_REVERIFY_OUTPUT.parse({ ...payload, status: "ok" });
        return {
          content: [{ type: "text", text: JSON.stringify(parsed) }],
          structuredContent: parsed,
        };
      } catch (e) {
        // TD-324（83 批 W2）：归属拒绝专属固定文案——服务层 Phase 0 的 typed code
        // （先于任何转录追加与验证执行，零副作用），不再折叠成笼统 failed。
        if (e?.code === "workspace_not_authorized") {
          return {
            isError: true,
            content: [{ type: "text", text: DELIVERY_REVERIFY_WORKSPACE_MISMATCH_TEXT }],
          };
        }
        return {
          isError: true,
          content: [{ type: "text", text: DELIVERY_REVERIFY_ERROR_TEXT }],
        };
      }
    },
  );

  // M12-10: construction-time SSOT self-check. The names registered above (in
  // push order) must be byte-equal to the frozen toolSurface.js SSOT — same
  // count, same set, same registration order. If a tool is added/removed/
  // reordered without updating the SSOT (or vice versa), server construction
  // fails loudly here instead of emitting a tools/list that disagrees with the
  // single source of truth. Uses only the recorded names + the public SSOT.
  if (registered.length !== FROZEN_TOOL_SURFACE.length
      || !registered.every((name, i) => name === FROZEN_TOOL_SURFACE[i])) {
    throw new Error(
      "tool surface drift: registered tools do not match the frozen toolSurface.js SSOT",
    );
  }

  return mcp;
}

export { SERVER_NAME, SERVER_VERSION };
