import { mkdir } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { JsonlTranscript, TERMINAL_STATES, STATE_CHANGE_REASON, readTranscript, findState, findLatestBound, findFirstBound, findLastEventSeq, transcriptPathFor, inheritableOwnerTaskType, isGenerationTaskType, isPersistableOwnerTaskType, parseTags, persistedOwnerTaskType } from "./transcript.js";
import { projectFactFromCwd, identifyProjectFromCwd, productionProjectIo } from "./projectIdentity.js";
import { resolveRunDirForWrite, readFirstProjectFact, resolveTranscriptPath, claimRunIdForWrite, releaseRunIdClaim, claimAgeMs, projectFactForWrite, TranscriptResolutionError } from "./projectBuckets.js";
import {
  createWorktree, createReadOnlyClone, removeWorktree, removeReadOnlyClone,
  ISOLATION_ROOT_LINK_CODE,
  LEAD_WORKSPACE_CLONE_NAME_RE, LEAD_WORKSPACE_STORE_DIR, leadWorkspaceCloneRootPath,
  proveCloneLeafIdentity, sameRealPathIdentity, provePrivateClone,
} from "./isolation.js";
import { writeFrictionLog, frictionLogDirFromRunDir } from "./frictionLog.js";
import { prepareDeliveryRequest, packageDelivery as defaultPackageDelivery, proveLinkedWorktree, isValidRunId, gitChildEnv, isCanonicalCommitId } from "./delivery.js";
import { verifyDelivery as defaultVerifyDelivery } from "./deliveryVerification.js";
import { loadRoleContract, composeRoleContractWithIdentity, composeDeliveryRoleContract, composeReadOnlyExecutionContract, composeTaskPromptWithDeliveryVerification, roleContractSha256 } from "./application/roleContract.js";
import { assertNotNestedDispatchContext } from "./nestedDispatchGuard.js";
import { ID_RE, agentAxes } from "./dispatchResolution.js";
import { assessWorkerReadiness, createEnvResolver, readWindowsUserEnv } from "./application/credentialReadiness.js";
import { inheritedEnvNames } from "./envPolicy.js";
import { validateSessionReuseRouting, resolvePriorProviderSessionId, PROVIDER_SESSION_BOUND_EVENT } from "./application/sessionReuse.js";
// One definition (diagnosis.js) with a compatibility re-export here; both
// consumers resolve the same binding.
export { ISOLATION_DISPLAY_PATH_MAX_CHARS } from "./diagnosis.js";
// 第 254 批续修 1：只读隔离失败的固定报错整句与诊断侧共用一个常量——旧转录没有
// 结构化 reasonCode，诊断按这句逐字相等兜底识别；两处引用同一份，改文案不会分叉。
import { READ_ONLY_WORKTREE_REQUIRED_MESSAGE } from "./diagnosis.js";
// R11-1: the closed effort set SSOT lives in the registry (its historical
// home since M11-9); the per-dispatch override validators live in
// ./run/dispatchInputs.js, mirroring the MODEL_OVERRIDE precedent.
// Re-exported so the downward channel (runDispatch.js) hands the CLI/MCP
// boundaries ONE import surface for the whole override SSOT — same hosting
// discipline as MODEL_OVERRIDE_MAX/_WIRE_PATTERN.
export { REASONING_EFFORTS } from "./registry.js";
// 第 231 批（TD-410）：派发输入校验（cwd 存在性早拒、model/reasoning 覆盖校验、
// 认证记录选择）、隔离包含判定、resume 清理与运行存储占用扫描的顶层辅助已拆到
// ./run/（纯搬迁，行为不变）。本文件经 import 使用搬走的声明；原导出面经
// export … from 转出保持不变。
import {
  resolvePredictedDispatchCwd, assertExistingDispatchCwd, backendRequiresExistingDispatchCwd,
  isValidModelOverride, assertValidModelOverride,
  isValidReasoningOverride, assertValidReasoningOverride,
  selectCertRecord, matchedCertRecord, validateAgentPolicyWithOverrideHint,
  resolveDispatchInputs, copyDispatchInputsIntoClone, composeDispatchInputsNote,
  validatePersistedDispatchInputs,
} from "./run/dispatchInputs.js";
import { ResumeClaimConflictError, RESUME_CLEANUP_SERVE_PROBE_DEADLINE_MS, _abandonResumeSpawn } from "./run/resumeCleanup.js";
import { disposeReadOnlyClone } from "./run/worktreeOccupancy.js";
import { Run } from "./run/run.js";
import { snapshotOutputDirs } from "./run/runOutputs.js";

export { DispatchCwdNotFoundError, resolvePredictedDispatchCwd, probePredictedDispatchCwd, assertExistingDispatchCwd, backendRequiresExistingDispatchCwd, MODEL_OVERRIDE_MAX, MODEL_OVERRIDE_WIRE_PATTERN, isValidModelOverride, assertValidModelOverride, isValidReasoningOverride, assertValidReasoningOverride, selectCertRecord, matchedCertRecord } from "./run/dispatchInputs.js";
export { classifyReportedWriteContainment, classifyReportedWriteIntentContainment, readIsolationDestinationRoots, classifyIsolationDestination, describeIsolationOutsideWrite, hasNonCanonicalWindowsSegment, isTd372RelaxableConfirmation, isDirectParentContainedMissingWrite } from "./run/isolationContainment.js";
export { RESUME_CLAIM_CONFLICT_REASONS, ResumeClaimConflictError } from "./run/resumeCleanup.js";
export { worktreeOccupiedByOtherRuns } from "./run/worktreeOccupancy.js";
export { Run, EVIDENCE_AUDIT_CHECK_NAMES } from "./run/run.js";

// ===== 第 346 批（派工路线核对）：run.started.route 事实的形状 SSOT =====
//
// 派发入口（CLI run / MCP run_dispatch / 会审席位）在派发前按注册表路线表核对
// 所选车道，核对结果以 routeFact 随派发固化进 run.started.route。形状门住在
// core（本文件），application（routeCheck.js 构造、runDispatch.js 转出）与
// runner（backgroundRunner.js --route-fact）都经下向 import 使用——与
// MODEL_OVERRIDE 的 hosting 先例同款。形状不对**丢掉整个键、绝不失败运行**
// （Owner 裁决：核对面的降级纪律高于事实完整性）。
export const ROUTE_FACT_VERDICTS = Object.freeze(["ok", "off_route_why", "unsure", "unchecked"]);
export const ROUTE_FACT_PURPOSE_MAX = 64;
// why 的形状上限（宽松的防御界；入口边界另有更紧的既有脱敏帽——application 的
// routeCheck 用 DISPATCH_LABEL_MAX_CHARS 截断，这里只拦手搓的离谱值）。
export const ROUTE_FACT_WHY_MAX = 512;
export const ROUTE_FACT_EXPECTED_MAX = 16;
export const ROUTE_FACT_LANE_MAX = 128;

/**
 * 校验并归一 run.started.route 事实：{purpose, verdict, expected, why?}。
 * 返回 null = 形状不对（调用方丢弃该键，不失败运行）。why 缺席/null 都不写键。
 * @param {unknown} value
 * @returns {object|null}
 */
export function normalizeRouteFact(value) {
  if (value === null || value === undefined || typeof value !== "object" || Array.isArray(value)) return null;
  const { purpose, verdict, expected, why } = value;
  if (typeof purpose !== "string" || purpose.length === 0 || purpose.length > ROUTE_FACT_PURPOSE_MAX) return null;
  if (!ROUTE_FACT_VERDICTS.includes(verdict)) return null;
  if (!Array.isArray(expected) || expected.length > ROUTE_FACT_EXPECTED_MAX) return null;
  if (!expected.every((id) => typeof id === "string" && id.length > 0 && id.length <= ROUTE_FACT_LANE_MAX)) return null;
  const fact = { purpose, verdict, expected: [...expected] };
  if (why !== undefined && why !== null) {
    if (typeof why !== "string" || why.length === 0 || why.length > ROUTE_FACT_WHY_MAX) return null;
    fact.why = why;
  }
  return fact;
}

/**
 * RunManager 持有活跃 run 的生命周期。
 * 显式状态机：pending → submitted → running → {completed|failed|aborted}
 * （timed_out 自 ADR-0030/TD-151 起不再由 wait 路径产生——等待窗到期=通知不杀；
 * 该状态保留在 TERMINAL_STATES/findState/diagnosis 的 legacy 转录读取面。）
 *
 * M0 临时桥接：通过 backend.waitForCompletion 驱动状态转移（而非消费 events 流）。
 * M1 会把 waitForCompletion 替换为消费 AsyncIterable<RunEvent>。
 *
 * 状态转移是代码判定的，绝不依赖 LLM 理解（核心原则）。
 */

// 进程级单例 SIGINT handler：无论创建多少个 RunManager，全局只注册一个 listener。
const activeManagers = new Set();
let sigintHandlerInstalled = false;

export async function gracefulShutdown(reason = STATE_CHANGE_REASON.SIGINT) {
  await Promise.allSettled([...activeManagers].map((m) => m.abortAll(reason)));
}

function installSigintHandler() {
  if (sigintHandlerInstalled) return;
  sigintHandlerInstalled = true;
  process.on("SIGINT", async () => {
    await gracefulShutdown(STATE_CHANGE_REASON.SIGINT);
    process.exit(130);
  });
}

// Round 4 Bundle B: thrown when a readOnly run's FORCED worktree isolation
// cannot be established (worktree creation failed). Read-only runs refuse the
// legacy degrade-to-source-cwd fallback (runManager.js :524-534) exactly like
// delivery runs (:525-531 precedent): the declaration promises forced
// isolation, and a fallback would silently void both the isolation and the
// observation authority. Fixed closed-set message — no path, argv, or
// operational detail is echoed. Carries the closed-set reason code
// `read_only_worktree_required` for callers/tests.
export class ReadOnlyWorktreeRequiredError extends Error {
  constructor() {
    super(READ_ONLY_WORKTREE_REQUIRED_MESSAGE);
    this.name = "ReadOnlyWorktreeRequiredError";
    this.reasonCode = "read_only_worktree_required";
  }
}

export class RunManager {
  constructor({ config, transcriptDir, backendFor, packageDeliveryFn = defaultPackageDelivery, verifyDeliveryFn = defaultVerifyDelivery, userEnvReader, createWorktreeFn = createWorktree, createReadOnlyCloneFn = createReadOnlyClone, resumeCleanupProbeDeadlineMs = RESUME_CLEANUP_SERVE_PROBE_DEADLINE_MS }) {
    this.config = config;
    this.transcriptDir = transcriptDir;
    this.backendFor = backendFor;
    this.packageDeliveryFn = packageDeliveryFn;
    this.verifyDeliveryFn = verifyDeliveryFn;
    // M11-7: injectable Windows user-env reader for the credential bridge.
    // Default reads HKCU\Environment; tests inject a fake.
    this.userEnvReader = userEnvReader ?? readWindowsUserEnv;
    // M12-6 (P1-A): injectable worktree creator. Tests inject a seam that can
    // mutate the source HEAD between revalidation and `git worktree add` to
    // prove the frozen-base TOCTOU defense. Production uses the real createWorktree.
    this.createWorktreeFn = createWorktreeFn;
    // 决定 0102：ephemeral 只读轮的私有克隆建树缝（同 createWorktreeFn 的写法）。
    this.createReadOnlyCloneFn = createReadOnlyCloneFn;
    // TD-377 续修二：清理路径 serve 核验总期限（测试可缩短；生产默认 30s）。
    this.resumeCleanupProbeDeadlineMs = resumeCleanupProbeDeadlineMs;
    this.activeRuns = new Map();
  }

  _ensureSigintHandler() {
    activeManagers.add(this);
    installSigintHandler();
  }

  /** TD-167a 的文案层：ENOENT 补指路（fixed-safe），其余错误原样返回。 */
  _registryReadErrorWithGuidance(registryPath, err) {
    if (err && err.code === "ENOENT") {
      const guided = new Error(
        `registry not found at ${registryPath} — if this is a leftover dead worktree slot, ` +
        `remove it first (npm run cli -- worktree remove <worktreePath>) and re-dispatch; ` +
        `worktrees do not carry the gitignored config/agents.json`,
        { cause: err },
      );
      guided.code = "ENOENT";
      return guided;
    }
    return err;
  }


  async abortAll(reason) {
    if (this.activeRuns.size === 0) return;
    const runs = [...this.activeRuns.values()];
    this.activeRuns.clear();
    await Promise.allSettled(runs.map((run) => run._abortInternal(reason)));
  }

  async start(agentId, options = {}) {
    // 0047 L1：防向下派发门（一切派发的单一咽喉——CLI run、MCP run_dispatch、
    // consult 扇出、resume 全经此）。worker 上下文（env 标记或 worktree cwd）即拒，
    // 先于任何转录/分叉副作用。判定 SSOT=nestedDispatchGuard（纯函数）。
    assertNotNestedDispatchContext();
    const {
      prompt,
      cwd,
      registry,
      runId,
      runDir,
      // D2-②b decide-once：显式已定桶目录（runDispatch 决定、runner 透传）。
      transcriptDir,
      // 旧父进程（无 --transcript-dir 的旧 runDispatch）+ 新 runner：按旧方式
      // 写平铺——旧父在平铺路径轮询，写桶=孤儿形态（规格 §6.11-1，opus 会审）。
      transcriptLegacyFlat,
      tags,
      isolate,
      scorecard,
      // 0045 §1.4 W2：派发目标解析结果（dispatchResolution.resolveDispatchTarget
      // 产出）。source="explicit" → 角色=角色库 config/roles/<roleId>.md（经 P1
      // 钉住机制生效，替代 registry 的 systemPrompt）；source="alias" → 仅身份
      // 注解（执行零变化，H1）；absent → 行为与 W2 前逐字节一致。四轴解析在
      // b158a 后以车道表为唯一出处（有效条目已在调用方合并），此处不重比私有残留。
      resolvedTarget = null,
      // M8-1：默认 scorecard 模式。warn=默认开启(不阻塞,只留痕) | hard=升级硬闸 | off=完全关闭。
      scorecardMode = "warn",
      // fire-and-forget 语义：调用方是否会在 backend 起来后立即返回（不进 waitForCompletion）。
      // 默认 false = 安全（run/resume 等都会 wait 或由调用方管理生命周期）。
      // 嵌入调用方显式传 true 时启用 P0-1 护栏。
      fireAndForget = false,
      // P1-1 认证新鲜度强制门（opt-in，06-18 事故教训"调度安全不能建立在模型行为假设上"）。
      // 启用时：目标 worker 必须在 runDir/reliability-summary.json 里、记录身份与当前
      // registry 配置一致（TD-131）、status=certified/conditional、且该 worker 自己的
      // lastHealthyRunAt 在 certFreshnessDays 内（TD-132 per-worker 新鲜度，缺失即拒），
      // 否则拒绝派发。默认关（向后兼容 + 不破坏测试）。
      requireCertified = false,
      certFreshnessDays = 30,
      // TD-103 Phase 3A：delivery mode。absent = 普通运行（无 delivery Git 调用/事件）。
      // present = mode 缺省 "git_commit_v1"（唯一模式，显式别的值照旧拒绝，
      // 决定 0130），要求 persistent worktree 隔离，worker 完成后控制面打包
      // delivery commit。
      delivery = null,
      // M11-11C: opaque provider-session reuse routing
      // {mode, opaqueUuid, turn[, priorRunId]}, resolved by dispatchRun from
      // the agent's sessionReuse policy. Absent for non-reusable runs. The
      // capability check below gates it provider-neutrally. ADR-0031 §3.6/R2:
      // a resume turn's priorRunId is the prior WAO run whose transcript holds
      // the provider session; start() recovers the id (resolvePriorProvider-
      // SessionId) and threads it to the backend in-process.
      sessionReuse = null,
      // M12-6 (P1-A): server-proven frozen HEAD threaded from the MCP boundary
      // (binding.gitHead). When present, start revalidates the source HEAD against
      // it AS LATE AS PRACTICAL — immediately before the worktree/spawn that
      // derives the delivery base — and pins the worktree to this exact commit.
      // Absent for CLI callers (behavior unchanged). Never model-supplied: the
      // model-owned counterpart is expectedGitHead, consumed at the MCP boundary.
      frozenGitHead = null,
      // 第 163 批：会审快照提交（只读非交付）。与 frozenGitHead 不同：执行树（新建的
      // 私有克隆或采用的谱系克隆）必须就在这个提交上，以实际树 HEAD 为准；不要求源仓
      // 此刻 HEAD 仍是它（会审期间源仓可以前进）。互斥于 frozenGitHead。
      snapshotGitHead = null,
      // M12-7: reuse a retained parent worktree for a Lead-authorized continuation.
      // {path, branch} of an already-transitioned linked worktree
      // (prepareContinuationWorktree re-pinned it to the persisted base on
      // wao/<childRunId>). start() adopts it as effectiveCwd instead of creating
      // a fresh worktree — no createWorktree, no cleanup (persistent). Mutually
      // exclusive with frozenGitHead; requires delivery mode.
      reuseWorktree = null,
    // M12-16: Lead opt-in marking this run correctable — the runner drains the
    // transcript-backed correction queue (appended cross-process by run_correct)
    // and delivers each queued turn to the live provider stdin in
    // waitForCompletion. Requires the backend to declare
    // supportsInFlightCorrection (gated below). Default false = byte-compatible.
    correctable = false,
    // Round 4 Bundle B: Lead read-only DECLARATION (advisory observation, never
    // a gate). readOnly forces worktree isolation (TD-251 W1a: non-reuse runs and
    // read-only run_lineage roots get an ephemeral private clone + stop-confirmed
    // deferred release; lead_workspace reuse runs stay persistent — decision 0057).
    // The declaration overrides the
    // isolate flag — the CLI rejects the contradictory --no-isolate up front),
    // fails closed when the worktree cannot be created (no source-cwd fallback,
    // typed ReadOnlyWorktreeRequiredError, zero transcript side effects), and
    // persists exactly one `run.read_only_declared` durable fact whose presence
    // is the observation projector's authority input. Non-delivery only
    // (defense-in-depth — the dispatch boundaries already refuse the combo).
    // Observed out-of-bounds writes NEVER stop/fail the run: the run reaches
    // its natural terminal state and the observation is pure presentation.
    readOnly = false,
    // R10-A: per-dispatch model override (--model <modelId> / run_dispatch
    // `model`) — ONE dispatch only, never persisted to the registry. When
    // present, the agent's model policy is synthesized as
    //   model: { ...(agent.model ?? {}), id: modelOverride }
    // AFTER registry resolution and BEFORE validateAgentPolicy / the
    // run.started append below — only `.id` is replaced; every sibling field
    // (canonical contextWindow, zcode ref siblings, deepseek-acp providerID) survives.
    // Deliberately NOT a getAgent override: registry.getAgent shallow-merges
    // top-level keys, so passing model there would replace the whole object
    // and silently drop the siblings. Mutually exclusive with requireCertified
    // (the certification matrix is recorded per provider+model — an override
    // voids the certified combination) and with sessionReuse (a resumed
    // provider conversation must run one model across turns); both refusals
    // run at the very top of start, before the registry read, with zero side
    // effects. resume() never accepts a CALLER-SUPPLIED override (the model
    // choice was made once, at dispatch); instead it REBUILDS this run's own
    // persisted run.started.modelOverride fact (R10-C C-1) so a resumed run
    // keeps the model it was dispatched with — see the
    // synthesis in resume().
    modelOverride = null,
    // R11-1: per-dispatch reasoning effort override (--reasoning <effort> /
    // run_dispatch `reasoning`) — symmetric to modelOverride: ONE dispatch
    // only, never persisted to the registry. When present, the agent's
    // reasoning policy is synthesized as
    //   reasoning: { ...(agent.reasoning ?? {}), effort: reasoningOverride }
    // (same getAgent shallow-merge caveat — never a getAgent override). The
    // value is gated by the CLOSED-SET SSOT (isValidReasoningOverride above,
    // REASONING_EFFORTS from registry.js). No capability boolean exists by
    // design: inexpressible policies and conditional subsets (e.g. deepseek-acp
    // accepting only its ACP-advertised efforts) refuse naturally through the
    // existing per-backend validateAgentPolicy gate over the synthesized
    // object. Mutually exclusive with requireCertified and sessionReuse by the
    // same reasoning as modelOverride (any override present voids the claim);
    // composable WITH modelOverride (the Owner scenario "gpt-5.6-sol +
    // xhigh"). resume rebuilds this run's own run.started.reasoningOverride
    // fact (R11-1 resume chain) exactly like R10-C C-1 does for the model.
    reasoningOverride = null,
    // 决定 0131 §5（任务类型在派发事实中固化）：已知时写进 run.started.taskType。
    // 来源于会审席（plan_review / delivery_review）、续修与 retry 的继承、MCP
    // run_dispatch 的生成类 taskType（目前为 "image"）；必须是闭集 OWNER_TASK_TYPES 的成员且不是
    // 读侧结论 "untyped"。CLI `--tag type=image` 是另一条来源，在落盘处由标签推导。
    // 缺席（null/undefined）= 不写这个键（载荷字节不变）。
    taskType = null,
    // 第 346 批（派工路线核对）：派发入口核对路线后的结果事实——{purpose,
    // verdict, expected, why?}，固化进 run.started.route。只在做过核对的派发
    // 由入口带上（续修/纠偏沿用根车道不核对 → 不带，载荷字节不变）；why 在
    // 入口已过脱敏与既有长度帽，这里只做形状门（normalizeRouteFact——形状
    // 不对丢键，绝不失败运行）。resume 永不收调用方供给的 route 事实（与
    // modelOverride 同款：核对发生在一次派发，续修沿用根车道）。
    routeFact = null,
    // CLI retry 的新运行记原 runId（run.started.retryOf）。只接受合法 runId。
    retryOf = null,
    // 参考文件（派发输入）：只读运行要带进私有克隆的仓库内文件路径清单。校验规则与拒绝码见
    // run/dispatchInputs.js；缺席（null）= 没有输入，字节不变。
    inputs = null,
    // 本次请求的注册表句柄（入口合成一次往下传；start 只收它，不读盘）。必须有
    // 其一：registryHandle=入口合成成功的那一个；registryError=入口那次读取失败
    // 的原错误（在下面原来的读取点重放，同一个失败面与文案）。都没有 = 编程错误。
    registryHandle,
    registryError,
    } = options;

    // R10-A/R11-1 mutual exclusions (flag presence, value-insensitive — a
    // value-aware "compatible override" pass would let a dispatch claim a
    // certified provider+model combination it never proved). ANY override in
    // play refuses the combination: the certified-conflict / reuse-conflict
    // doors below fire for the model override, then again for the reasoning
    // override (the message names the flag(s) actually in play). Both checks
    // sit BEFORE the registry read: zero transcript, zero worktree, zero
    // spawn. start is the authoritative single point — it covers the
    // foreground family (run / retry) AND the
    // background family (the detached runner's --model/--reasoning/
    // --require-certified all land here); the CLI re-refuses earlier for the
    // operator's face, and dispatchRun re-refuses the reuse shape before the
    // fork (ModelOverrideConflictError / ReasoningOverrideConflictError).
    if (modelOverride !== null && modelOverride !== undefined) {
      assertValidModelOverride(modelOverride);
      if (requireCertified) {
        throw new Error(
          "RunManager.start: modelOverride is mutually exclusive with requireCertified "
          + "(model_override_certified_conflict) — the certification matrix is recorded per "
          + "provider+model, so a one-off override invalidates the certified combination. "
          + "Drop the model override, or drop requireCertified.",
        );
      }
      if (sessionReuse) {
        throw new Error(
          "RunManager.start: modelOverride is mutually exclusive with sessionReuse "
          + "(model_override_reuse_conflict) — a provider conversation resumed across turns "
          + "must run one model. Drop the model override, or dispatch a non-reusable agent.",
        );
      }
    }
    if (reasoningOverride !== null && reasoningOverride !== undefined) {
      assertValidReasoningOverride(reasoningOverride);
      if (requireCertified) {
        throw new Error(
          "RunManager.start: reasoningOverride is mutually exclusive with requireCertified "
          + "(reasoning_override_certified_conflict) — the certification matrix is recorded per "
          + "provider+model under the registry's reasoning policy, so a one-off effort override "
          + "changes the execution envelope the certified combination was measured under. "
          + "Drop the reasoning override, or drop requireCertified.",
        );
      }
      if (sessionReuse) {
        throw new Error(
          "RunManager.start: reasoningOverride is mutually exclusive with sessionReuse "
          + "(reasoning_override_reuse_conflict) — a provider conversation resumed across turns "
          + "must run one reasoning effort. Drop the reasoning override, or dispatch a non-reusable agent.",
        );
      }
    }
    // 决定 0131 §5：任务类型与 retryOf 的形状门——与上面两道互斥同位（注册表读取
    // 之前，零转录、零 worktree、零 spawn）。闭集外的值一律 fail-closed，固定文案不
    // 回显收到的值。
    if (taskType !== null && taskType !== undefined && !isPersistableOwnerTaskType(taskType)) {
      throw new Error(
        "RunManager.start: taskType must be a member of OWNER_TASK_TYPES other than \"untyped\" "
        + "(task_type_invalid) — the type is persisted on run.started, so an unknown value is never written. "
        + "Omit it, or dispatch with one of the closed-set values.",
      );
    }
    if (retryOf !== null && retryOf !== undefined && !isValidRunId(retryOf)) {
      throw new Error(
        "RunManager.start: retryOf must be a valid run id (retry_of_invalid) — letters, digits, "
        + "underscore and hyphen only. Omit it, or pass the original run's id.",
      );
    }

    // 入口已合成的句柄（一次请求一个）：start 不读盘、不重建。入口那次读取失败
    // 在同一个读取点重放（ENOENT 仍带死 worktree 槽位指路）。
    if (!registryHandle && !registryError) {
      throw new Error(
        "RunManager.start: registryHandle is required — synthesize it once at the entry and "
        + "pass it (or registryError) down (internal contract)",
      );
    }
    const loaded = registryHandle
      ?? (() => { throw this._registryReadErrorWithGuidance(resolve(registry ?? this.config.registry), registryError); })();
    let agent = loaded.getAgent(agentId, { cwd });
    // TD-198 (2026-10-03): the merged agent cwd may be RELATIVE (registry
    // entries commonly declare "."; an explicit --cwd may also be relative).
    // A relative cwd carries no workspace identity: the ownership verifier
    // rejects it ("unprovable ownership workspace") and deepseek-acp refuses
    // it at spawn. Normalize ONCE here, through the SAME
    // resolvePredictedDispatchCwd authority the existence assert uses, so
    // run.started.cwd, the spawn cwd, the worktree base, and the frozen-HEAD
    // revalidation all see ONE absolute path. resolve() is idempotent for an
    // already-absolute value, so explicit absolute --cwd is byte-identical.
    {
      const predictedCwd = resolvePredictedDispatchCwd({ explicitCwd: cwd, agentCwd: agent.cwd });
      if (predictedCwd !== null && predictedCwd.path && predictedCwd.path !== agent.cwd) {
        agent = { ...agent, cwd: predictedCwd.path };
      }
    }
    // R10-A: synthesize the override (see the option comment above). The
    // synthesized object flows through validateAgentPolicy below unchanged —
    // zero NEW validation surface; a backend that cannot express the resulting
    // policy refuses exactly as it would for the same registry-declared shape.
    // For a registry entry without any model this synthesizes a bare {id}.
    if (modelOverride !== null && modelOverride !== undefined) {
      agent = { ...agent, model: { ...(agent.model ?? {}), id: modelOverride } };
    }
    // R11-1: synthesize the reasoning effort override (see the option comment
    // above) — the same post-getAgent, pre-validation slot as the model
    // synthesis. The synthesized object flows through validateAgentPolicy
    // below unchanged: zero NEW validation surface; a backend that cannot
    // express the effort or only a conditional subset refuses exactly as it
    // would for the same registry-declared shape. For a registry entry without
    // any reasoning this synthesizes a bare {effort}.
    if (reasoningOverride !== null && reasoningOverride !== undefined) {
      agent = { ...agent, reasoning: { ...(agent.reasoning ?? {}), effort: reasoningOverride } };
    }

    // M11-5 Package A2: obtain the backend ONCE, up front, so the role-contract
    // decision can read its CAPABILITY (supportsRoleContract) instead of branching
    // on the runtime name. The backend instance is reused for spawn below; it does
    // not touch cwd/binary until spawn, so selecting it from `agent` (pre-worktree)
    // vs `effectiveAgent` (post-worktree) yields the same instance.
    const backend = this.backendFor(agent);

    // M12-16: correctable capability gate (defense-in-depth at the spawn
    // authority — dispatchRun already gates, but RunManager.start is the spawn
    // owner). Only a backend declaring supportsInFlightCorrection may accept a
    // correctable run; fail closed BEFORE any transcript write/spawn. Reads the
    // declared capability — never branches on the runtime name.
    if (correctable && backend?.supportsInFlightCorrection !== true) {
      throw new Error("RunManager.start: correctable requires a backend that declares supportsInFlightCorrection");
    }

    // M11-5（TD-89 修复）：角色合同加载。在 transcript 创建前 fail-closed
    // （零 transcript、零 spawn）。agent.systemPrompt 是 registry 声明的角色
    // 文件路径；由 loadRoleContract 内部的 resolveRoleContractPath 相对 WAO
    // 安装根解析（不依赖 process.cwd()），所以从任意目标项目 cwd 调用都能
    // 找到全局 registry 的角色文件。加载器验证后返回内容字符串，传给
    // backend.spawn（各 backend 用 runtime-native 方式恰好一次注入）。
    // 未配置 systemPrompt 的 agent 保持旧行为（roleContract 为 undefined）。
    //
    // Package A2/C2 决策边界：是否支持角色注入由 backend 能力声明
    // （supportsRoleContract）决定，RunManager 不认识 runtime 名称。若没有
    // 能力门，不支持注入的 backend 配了 systemPrompt 就可能被静默丢弃；
    // 现在严格要求 supportsRoleContract === true，否则在 transcript 创建和
    // spawn 前 fail closed（start）/ 读取既有 transcript 后、append/spawn 前
    // fail closed（resume）。错误是固定安全形状，不回显值/路径/角色内容。
    //
    // Package C2 严格性：只有 backend.supportsRoleContract === true 才允许
    // 带角色合同；字符串/数字/对象/null/undefined 等 truthy 非-true 值一律
    // fail closed（避免 "false"/1/{} 被当作支持）。
    //
    // 安全：transcript 不把角色合同保存为 prompt.sent/control-plane input
    // （只持久化原始 task prompt）。Lead/model 不能覆盖此处的 registry 选定
    // 角色。（注意：worker 输出可能在回答中引用或复述角色，这由模型决定，
    // 不是 WAO 持久化角色正文。）
    let roleContract = undefined;
    let rolePin = undefined;
    // 0045 W2：explicit 派发的角色来自角色库（config/roles/<roleId>.md），替代
    // registry 的 systemPrompt——"任意车道戴任意帽"的机制本体。同一加载器/校验/
    // P1 钉住通道（rolePin 记库路径与正文 sha），组装点不增（GRN-07 守卫）。
    // W4d：alias 与 explicit 同款——角色从解析结果的 roleId 取（别名=车道+角色执行，
    // R5 裁定反转 R3-H1）；无 resolvedTarget 时保持 registry systemPrompt（legacy 条目）。
    const explicitRolePath = resolvedTarget && typeof resolvedTarget.roleId === "string"
      ? `config/roles/${resolvedTarget.roleId}.md`
      : null;
    const roleSourcePath = explicitRolePath ?? (agent.systemPrompt || null);
    if (roleSourcePath) {
      if (backend.supportsRoleContract !== true) {
        throw new Error(
          `Agent ${agentId}: ${explicitRolePath ? "the requested role" : "systemPrompt"} is configured but the selected backend does not support role contract injection. ` +
          `Remove ${explicitRolePath ? "the --role for this lane" : "systemPrompt from this agent"}, or switch to a backend that declares supportsRoleContract.`
        );
      }
      const rawRoleContent = loadRoleContract(roleSourcePath);
      // 0045 §1.3 角色钉住：把 {registry 声明的相对路径, 正文 sha256} 作为派发
      // 时刻的事实钉进 run.started——resume 据此重建并校验（fail-closed），不再
      // 从当前注册表重读。无角色派发不产生钉（载荷字节不变）。
      rolePin = { systemPrompt: roleSourcePath, sha256: roleContractSha256(rawRoleContent) };
      // 0045 R4/W4d 身份头：explicit 与 alias 派发的头都用结构化 lane/role（消除
      // "戴帽自称接线席位"）；legacy（无 resolvedTarget）头字节保持原钉。
      const identityHeaderInput = resolvedTarget
        && typeof resolvedTarget.laneId === "string" && typeof resolvedTarget.roleId === "string"
        ? { laneId: resolvedTarget.laneId, roleId: resolvedTarget.roleId }
        : undefined;
      roleContract = composeRoleContractWithIdentity({
        roleContract: rawRoleContent,
        agentId,
        ...(identityHeaderInput ? { identity: identityHeaderInput } : {}),
      });
    }

    // Validate deterministic delivery inputs before composing the contract and
    // before consulting an external runtime capability. These checks are pure and
    // must retain precedence over network availability/version errors while still
    // happening before every run side effect.
    // Round 4 Bundle B: a read-only run is a non-delivery declaration — refuse
    // the contradictory combination at the spawn authority too (the MCP handler
    // and CLI runCommand already refuse it; this is the same defense-in-depth
    // discipline the correctable gate applies). Zero transcript, zero worktree,
    // zero spawn.
    if (readOnly && delivery) {
      throw new Error(
        "RunManager.start: readOnly is mutually exclusive with delivery "
        + "(read_only_delivery_conflict) — a read-only run is advisory observation, never a delivery",
      );
    }
    // 派发输入（参考文件）：与上面同一批“任何副作用之前”的拒绝（零转录、零工作树、零 spawn）。
    const dispatchInputsSourceRoot = Array.isArray(inputs) && inputs.length > 0 ? resolveSourceTopOrNull(agent.cwd) : null;
    const dispatchInputFiles = resolveDispatchInputs({
      sourceRoot: dispatchInputsSourceRoot, inputs, readOnly, delivery: Boolean(delivery),
    }).files.map((file) => file.rel);
    // Round 4 Bundle B: readOnly FORCES worktree isolation — the declaration
    // overrides the caller's isolate flag (the CLI rejects the contradictory
    // --no-isolate declaration up front; programmatic callers get the
    // forced-isolation semantics documented on the option).
    // TD-251 W1a（决定 0057，2026-10-11，会审 consult_202610110709306023ro7zi
    // opus+sol 双席修正案）：非复用 readOnly run 的强制隔离改 **ephemeral**——
    // 终态且停止验证确认后回收树（席位/只读 run 是 152 棵存量积累的主力生成源）。
    // 两道门（双席各一道反例）：①sessionReuse routing 在场（lead_workspace 复用
    // 轮/线系）→ 保持 persistent——kimi 会话的 server 侧 cwd 钉在首轮树，删了
    // 续接轮的工具调用会落到不存在的目录；②删除动作不在 start 组装 cleanupFn
    // （那里停止验证还没跑——WAO 终态≠worker 已停，sol 反例），改为 _runCleanup
    // 里停止验证之后的延迟释放（_deferredWorktreeRelease）。
    // 第 265 批：只读续谱根（run_lineage turn:first）是第三种形态——它是可续谱系
    // 根，但执行树仍走只读轮的 ephemeral 私有克隆（决定 0102）并按 TD-251 释放：
    // run_continue 续接时按根转录记下的基点把同一路径的克隆重建/对准，会话 cwd
    // 逐字不变，也不会让每一条只读派发都留下一棵永久克隆。续接轮（turn:resume）
    // 采用谱系记录的那棵树（reuseWorktree），不在 start 建树。
    const readOnlyLineageRoot = readOnly && !delivery && sessionReuse?.mode === "run_lineage"
      && sessionReuse?.turn === "first";
    const isolationConfig = readOnly && (!sessionReuse || readOnlyLineageRoot)
      ? { type: "worktree", strategy: "ephemeral" }
      : resolveIsolation(
        readOnly ? true : isolate,
        agent.isolation,
        this.config.defaultIsolation,
      );
    let deliveryPrepared = null;
    if (delivery) {
      deliveryPrepared = prepareDeliveryRequest(delivery);
      if (isolationConfig.type !== "worktree" || isolationConfig.strategy !== "persistent") {
        throw new Error(
          `Delivery mode requires persistent worktree isolation, got: ${JSON.stringify(isolationConfig)}. `
          + `Use isolate:true or agent isolation {type:"worktree", strategy:"persistent"}.`,
        );
      }
    }

    // 第 157 批（TD-386）：本轮任务正文末尾带本轮生效的交付验证命令清单——唯一组装点
    // （与派发服务的命令行预算预判、resume 重放共用同一个函数）。输入是
    // prepareDeliveryRequest 规范化之后、WAO 之后真正要跑的那份（含 profile 解析出来的
    // 命令）。无验证命令 / 无交付 / 只读运行 → 原样返回，正文逐字节不变。
    // prompt.sent 仍只记 Lead 的原始任务正文（这一块能从 run.started 的交付事实重算）。
    const taskPrompt = composeTaskPromptWithDeliveryVerification(prompt, deliveryPrepared?.verification);

    // 决定 0131 §5：任务类型只在已知时写，合同与产出基线共用同一个判定（生成类任务需提前进执行合同）。
    const tagsPayload = tags ? parseTags(tags) : undefined;
    const persistedTaskType = persistedOwnerTaskType(tagsPayload, taskType);
    const generationTask = isGenerationTaskType(persistedTaskType);

    // M11-8C Package A + M12-14 Package 1: delivery-mode runs ALWAYS inject the
    // control-plane-owned Delivery Execution Contract, even when the agent has no
    // systemPrompt. This forbids the worker from running git mutating commands,
    // moving HEAD, or reporting a final commit SHA — the control plane owns the
    // delivery commit. Production RED (run_20260724202209375032648): a delivery
    // task prompt asked for a "Final commit SHA", the worker committed on the
    // isolation branch, and the packager failed with base_commit_mismatch.
    //
    // The delivery contract is composed AHEAD of any role contract so it takes
    // precedence, and is carried via task.roleContract (each backend injects it
    // exactly once through its runtime-native channel). It is NOT persisted into
    // prompt.sent (only the original task prompt is). An unsupported backend
    // fails closed here — BEFORE worktree/transcript/spawn — because the
    // contract cannot be delivered otherwise. No runtime-name branch; this path
    // applies to every backend that declares supportsRoleContract === true.
    //
    // M12-14 Package 1 (Worker-visible Work Order SSOT): the contract is composed
    // FROM the prepared allowedPaths (deliveryPrepared.allowedPaths), so the
    // worker receives the EXACT authorized-paths list the control plane
    // persisted — eliminating the disallowed_path late-failure. prepare runs
    // BEFORE compose (single source of truth); the same allowedPaths is what the
    // packager enforces at closeout, so start and packager can never disagree.
    if (delivery) {
      if (backend.supportsRoleContract !== true) {
        throw new Error(
          `Agent ${agentId}: delivery mode requires role contract injection (to deliver the delivery execution contract), ` +
          `but the selected backend does not support it. ` +
          `Switch to a backend that declares supportsRoleContract.`
        );
      }
      // 决定 0133：拼法收进共享 composeDeliveryRoleContract（派发服务的启动预算
      // 预判用同一个函数，两处字节一致）。
      roleContract = composeDeliveryRoleContract({
        roleContract,
        allowedPaths: deliveryPrepared.allowedPaths,
        // TD-357: backend-declared supplement (codex image-generation cache
        // allowance). Absent on every other backend → byte-identical contract.
        backendSupplement: backend.deliveryContractSupplement,
        generation: generationTask,
      });
    }

    // 只读执行合同（控制面注入）：只读运行（含全部会审席位）不再要求 Lead 在
    // 每份任务书里手抄只读边界——控制面在同一 transport（task.roleContract）
    // 上前置同一份固定合同。组装位置与交付合同一致：角色合同组装之后、
    // preflightInvocation 之前（预检拿到的是最终 argv，预算门看真实正文）。
    // 后端不能承载角色注入 → 与交付合同同时机同形状 fail closed（零转录、
    // 零 worktree、零 spawn）。rolePin.sha256 在上方按原始角色正文计算，合同
    // 不进任何哈希。readOnly×delivery 已在上方互斥硬拒，两个注入块互不叠加。
    if (readOnly) {
      if (backend.supportsRoleContract !== true) {
        throw new Error(
          `Agent ${agentId}: read-only mode requires role contract injection (to deliver the read-only execution contract), ` +
          `but the selected backend does not support it. ` +
          `Switch to a backend that declares supportsRoleContract.`
        );
      }
      const readOnlyContract = composeReadOnlyExecutionContract({ generation: generationTask });
      roleContract = roleContract
        ? `${readOnlyContract}\n\n---\n\n${roleContract}`
        : readOnlyContract;
      // 参考文件在哪：同一通道再附一句说明。
      if (dispatchInputFiles.length > 0) {
        roleContract = `${roleContract}\n\n---\n\n${composeDispatchInputsNote(dispatchInputFiles)}`;
      }
    }

    // M11-9 CTO closeout: validate the backend can express the agent's canonical
    // policy BEFORE any side effect (transcript, runDir, worktree, spawn). This
    // runs AFTER the role-contract / delivery-contract checks (which are more
    // fundamental backend-capability gates). FAIL-CLOSED: when the agent has ANY
    // structured policy (model/reasoning), the backend MUST implement
    // validateAgentPolicy and confirm it can express it. A backend lacking the
    // method + a structured policy = reject. No structured policy → skip.
    const hasStructuredPolicy = agent.model || agent.reasoning;
    if (hasStructuredPolicy) {
      if (typeof backend.validateAgentPolicy !== "function") {
        throw new Error("backend does not implement validateAgentPolicy — cannot confirm it can express the configured policy");
      }
      // R10-C C-3 / R11-1: hint-appending wrapper (see its definition) — start
      // covers the foreground family AND the detached background runner's
      // --model/--reasoning.
      validateAgentPolicyWithOverrideHint(backend, agent, { modelOverride, reasoningOverride });
    }

    // M11-11C: provider-NEUTRAL session-reuse capability gate (contract 7).
    // A backend that cannot express the configured reuse policy (resuming a
    // provider-native conversation) MUST fail closed BEFORE transcript/spawn —
    // it must not silently start a fresh one-off conversation. The decision
    // reads backend.supportsSessionReuse (a boolean capability), never the
    // runtime name. Only claude-code declares it today; the ProcessBackend base
    // leaves it undefined → fail closed. Strict === true (truthy non-true like
    // "false"/1/{} is rejected), mirroring the supportsRoleContract discipline.
    if (sessionReuse) {
      validateSessionReuseRouting(sessionReuse);
      if (backend.supportsSessionReuse !== true) {
        throw new Error(
          `Agent ${agentId}: sessionReuse routing was supplied but the selected backend does not support provider session reuse. ` +
          `Switch to a backend that declares supportsSessionReuse, or remove sessionReuse from this agent.`,
        );
      }
    }

    // ADR-0031 §3.6 (association contract, R2): for a RESUME turn, recover the
    // prior run's provider session id from the transcript SSOT keyed by the
    // envelope's priorRunId — BEFORE the credential check, transcript write,
    // worktree, and spawn (the same zero-side-effect position the capability
    // gate above holds). The id never travels in argv; it crosses to the
    // backend in the in-process task object (priorProviderSessionId) and the
    // backend re-refuses when it is absent/unusable (double refusal point).
    // Fail-closed on every association failure mode (missing/unparseable prior
    // transcript, no bound session.created, unusable backendSessionId) — never
    // a silent fresh conversation. Layering note: the bound reader lives in
    // sessionReuse.js (core) because backends cannot import the transcript SSOT
    // (upward edge); the SPAWN AUTHORITY reads and threads it.
    //
    // TD188 (2026-09-27): the recovered value is additionally judged by the
    // backend-owned PURE availability hook (canResumeWithRecoveredSessionId on
    // the existing backend instance — no factory dispatch table, no
    // runtime-name branch, NOT a certification axis). Production incident
    // (run_20260926235905551efnojy): a Kimi delivery parent recorded only the
    // process placeholder (proc_43244) and the id was threaded straight into
    // `kimi -r` → upstream "Session not found", zero tool execution. Codex
    // (runtime-self-produced ids) inherits the base hook and refuses a
    // placeholder BEFORE it reaches the provider; claude-code overrides the
    // hook to true (its resume compiles routing.opaqueUuid and never consumes
    // this id — the legal opaque path must not be hurt by a global proc-prefix
    // rule); non-process backends (ACP) have no hook and keep their existing
    // native-id semantics (session.created IS the native id).
    let priorProviderSessionId = null;
    if (sessionReuse?.turn === "resume") {
      priorProviderSessionId = await resolvePriorProviderSessionId({
        runDir: resolve(runDir ?? this.config.runDir),
        priorRunId: sessionReuse.priorRunId,
      });
      if (typeof backend.canResumeWithRecoveredSessionId === "function"
        && backend.canResumeWithRecoveredSessionId(priorProviderSessionId) !== true) {
        throw new Error(
          `Agent ${agentId}: sessionReuse resume requires a provider-native session id this backend can resume, `
          + `but the prior run recorded only the process placeholder identity (proc_<pid>) — refusing instead of `
          + `resuming with an unusable id. Re-dispatch a fresh run, or continue a run whose transcript recorded a `
          + `native provider session id (${PROVIDER_SESSION_BOUND_EVENT}).`,
        );
      }
    }

    // R7-AB (layer 2): working-directory existence early-refusal, shared SSOT
    // with dispatchRun (DispatchCwdNotFoundError + assertExistingDispatchCwd in
    // ./run/dispatchInputs.js; runDispatch imports them downward via this module).
    // Covers the FOREGROUND family that never goes through dispatchRun: `run`
    // without --background (commands/run.js → start) and `retry`.
    //
    // Mechanism note: the runner's --cwd reaches start as the cwd option;
    // getAgent(agentId, { cwd }) above merges it over the registry entry, so
    // agent.cwd here IS the predicted spawn cwd (explicit non-empty cwd when
    // given, else the registry entry's). The explicit option is still passed
    // separately for the error's source label (--cwd flag vs registry entry).
    // Exception: an adopted reuseWorktree (delivery continuation, consult /
    // lead-workspace / read-only-lineage clone) IS this round's execution
    // directory — the source checkout may already be gone while the clone is
    // still there; the check and the backend call must both use that clone.
    const reuseExecutionCwd = reuseWorktree !== null && reuseWorktree !== undefined
      && typeof reuseWorktree === "object"
      && typeof reuseWorktree.path === "string" && reuseWorktree.path.length > 0
      ? reuseWorktree.path
      : null;
    //
    // Capability-scoped, provider-neutral: a backend that implements
    // preflightInvocation composes a LOCAL OS invocation and spawns with
    // cwd: agent.cwd (processBackend.js spawn), so a missing directory hits
    // Node's classic ENOENT-blames-the-executable trap there. kimi-web (HTTP
    // attach, no preflightInvocation) still threads agent.cwd to its local
    // serve as the session workspace directory and rejects a missing cwd only
    // after the run record exists — it declares requiresExistingDispatchCwd so
    // the SAME gate refuses it before any side effect too.
    //
    // Position: BEFORE the credential check, mirroring layer 1's ordering —
    // the refusal stays deterministic across environments (machine env cannot
    // mask it) — and BEFORE runDir/transcript creation, worktree creation
    // (the checked path is the worktree SOURCE directory; the worktree itself
    // is WAO-created and always exists), and spawn: zero side effects.
    //
    // TOCTOU boundary (honest): this runs at start preflight. A directory
    // deleted between this check and backend.spawn still fails at spawn time;
    // the residual window is unchanged, but its failure face is now the typed
    // diagnosable one instead of the misleading executable-ENOENT.
    if (backendRequiresExistingDispatchCwd(backend)) {
      assertExistingDispatchCwd(reuseExecutionCwd !== null
        ? { explicitCwd: undefined, agentCwd: reuseExecutionCwd }
        : { explicitCwd: cwd, agentCwd: agent.cwd });
    }

    // M11-7 (CTO closeout): credential availability check BEFORE transcript
    // creation or spawn (foreground/resume path). Same SSOT as dispatchRun and
    // lead_preflight workers. A missing REQUIRED credential throws here (zero transcript,
    // zero worktree, zero spawn). Resolved values (incl. Windows user-env bridge)
    // are passed to backend.spawn so the worker child inherits them and the
    // redactor scrubs them. Values never enter argv/transcript/MCP output.
    // Start resolves ALL inherited env names (required + optional) so optional
    // Codex config is bridged. One operation-scoped resolver per start.
    const credentialReadiness = await assessWorkerReadiness({
      agent, resolver: createEnvResolver(this.userEnvReader), names: inheritedEnvNames(agent),
    });
    if (credentialReadiness.credentialAvailability === "missing") {
      throw new Error(
        `Agent ${agentId}: missing required credential env: ${credentialReadiness.missingCredentialEnvNames.join(", ")}. ` +
        `Set it in the current process or Windows User environment.`,
      );
    }
    const resolvedCredentials = credentialReadiness.resolvedEnv;

    // M12-14 Package 1: preflight the process invocation BEFORE any side effect
    // (runDir, transcript, worktree, spawn). For process backends that declare
    // preflightInvocation, resolve the binary + build the argv + run the SAME
    // compileInvocation budget check spawn runs — fail fixed-safe here if the
    // composed role contract would exceed the Windows command-line budget.
    // cmd.exe over-limit behavior is not a safe transport contract (it can
    // reject/truncate/misparse by boundary); WAO refuses deterministically.
    // Failing here means zero transcript bytes, zero worktree, zero spawn.
    //
    // Provider-neutral: keyed on the capability (the method), never the runtime
    // name — HTTP 型 backend（无 preflightInvocation 能力）不受影响。
    // This is a best-effort EARLY gate, NOT a byte-identity guarantee:
    // it assumes buildArgs and binary resolution are deterministic and
    // cwd-independent for the configured process backends (preflight uses the
    // pre-worktree `agent`). spawn re-runs compileInvocation as the authoritative
    // defense-in-depth check, so a preflight pass can never let an overflowing
    // invocation reach the OS. By this point roleContract already carries the
    // merged delivery contract + scope block, so buildArgs produces the final
    // argv here.
    const preflightAgent = reuseExecutionCwd !== null ? { ...agent, cwd: reuseExecutionCwd } : agent;
    if (typeof backend.preflightInvocation === "function") {
      await backend.preflightInvocation(preflightAgent, {
        // 第 157 批：预检看到的正文与真实 spawn 逐字节相同（含验证清单块）。
        prompt: taskPrompt,
        roleContract,
        ...(sessionReuse ? {
          sessionReuse,
          priorProviderSessionId,
        } : {}),
        // 决定 0133：预检的 argv 要与真实 spawn 一致——可纠偏运行的 spawn 会带上
        // correctable（claude-code 因此多出 --input-format stream-json），预检不
        // 带就会放行实际会超限的启动。
        ...(correctable ? { correctable: true } : {}),
      });
    }

    const finalRunId = runId ?? `run_${new Date().toISOString().replace(/[-:.TZ]/g, "")}${Math.random().toString(36).slice(2, 8)}`;

    // TD-103 Phase 3A security: validate runId before it enters any Git command.
    // Custom runIds reach worktree paths, branch names, and (in delivery mode)
    // commit-tree/update-ref. Reject early to prevent injection. Reuses the same
    // SSOT validator as delivery.js (isValidRunId).
    if (!isValidRunId(finalRunId)) {
      throw new Error(`Invalid runId (contains path separators, shell metacharacters, or traversal): ${JSON.stringify(finalRunId)}`);
    }
    const dir = resolve(runDir ?? this.config.runDir);
    await mkdir(dir, { recursive: true });

    // TD-190 D2-②b 桶目录 decide-once（写侧四点之二）：①显式 transcriptDir
    // （父进程已定）→ 用；②旧父进程标记（transcriptLegacyFlat）→ 旧平铺形状；
    // ③前台 CLI（无提示）→ 此处决定一次（identity 源=agent.cwd
    // 缺席时按空串=unattributed——桶与下方 run.started 事实**同一 identity**
    // 派生，永不分叉；验收批 M1）。
    // runId 跨层唯一性（与 runDispatch 同款合同）：已有转录（旧平铺/既有桶）
    // → 写原位；新建前先经中心 .claims 原子仲裁（并发首建竞态修复）。
    let resolvedTranscriptPath = null;
    let selfWrite = null; // 自决新桶的 {identity, write}——事实绑定用（M1）
    let claimedSelfRun = false; // 复验 F1：claim 生命周期标记
    let claimNonceSelf = null; // 三轮 sol①：释放校验持有者（claim 文件回读）
    if (typeof transcriptDir === "string" && transcriptDir.length > 0) {
      resolvedTranscriptPath = transcriptPathFor(resolve(transcriptDir), finalRunId);
    } else {
      try {
        resolvedTranscriptPath = resolveTranscriptPath(dir, finalRunId, { forAppend: true });
      } catch (e) {
        if (e?.code !== "transcript-not-found") throw e;
        if (transcriptLegacyFlat === true) {
          resolvedTranscriptPath = transcriptPathFor(dir, finalRunId);
        } else {
          // 四轮 opus 简化：直接用返回对象（claim 文件回读窗口废除）。
          const selfClaim = claimRunIdForWrite(dir, finalRunId);
          if (selfClaim.claimed) {
          claimedSelfRun = true; // 复验 F1：run.started 落盘即释放（见下方 finally）
          claimNonceSelf = selfClaim.nonce; // 三轮 sol①：持有者标识
          const startIdentity = identifyProjectFromCwd(typeof agent?.cwd === "string" ? agent.cwd : "", productionProjectIo());
          const startWrite = resolveRunDirForWrite(dir, startIdentity);
          selfWrite = { identity: startIdentity, write: startWrite };
          resolvedTranscriptPath = transcriptPathFor(startWrite.transcriptDir, finalRunId);
          } else {
          // 仲裁失败=并发写者正在建同 runId：按既有档重解析；仍找不到=如实冲突。
          try {
            resolvedTranscriptPath = resolveTranscriptPath(dir, finalRunId, { forAppend: true });
          } catch {
            let claimAgeNote = "";
            const ageMs = claimAgeMs(dir, finalRunId);
            if (ageMs !== null) claimAgeNote = ` (existing claim age ${Math.round(ageMs / 1000)}s; stale claims self-heal after 600s)`;
            throw new TranscriptResolutionError("transcript-resolution-conflict",
              `runId ${finalRunId} concurrently claimed by another writer (or claim I/O failure — permission/disk) and not resolvable after re-check${claimAgeNote}`);
          }
          }
        }
      }
    }
    const transcript = new JsonlTranscript(resolvedTranscriptPath, {
      runId: finalRunId,
      agentId,
    });

    // M12-7: validate continuation worktree-reuse inputs before any side effect.
    // A continuation always delivers, and the transition already pinned the base,
    // so reuseWorktree is mutually exclusive with frozenGitHead (which re-pins a
    // freshly-created worktree against the live source HEAD).
    // 第 163 批（TD-371）：会审席谱系克隆是**非交付**的保留工作树——它由会审服务在派发前
    // 建好并钉到本轮快照提交，run 直接采用、跑完不删（终态释放臂在 sessionReuse 路由下本就
    // 不碰树）。会审快照（snapshotGitHead）以**实际执行树**为准：采用的克隆在这里复核实际
    // HEAD，新建的私有克隆由 createReadOnlyClone 钉在它上面；都不要求源仓此刻 HEAD 还是它。
    const consultLineageWorktree = sessionReuse?.mode === "consult_lineage";
    // 第 204 批（TD-310）：lead_workspace 的**只读**复用轮也采用按代私有克隆（与复用槽
    // 同寿，同一代的每轮 cwd 不变）。描述符由派发服务（dispatchRun → prepareLeadWorkspaceClone）
    // 建好/对齐后经 runner 传进来；没有它就 fail closed——绝不退回"每轮一棵链接工作树"
    // （provider 会话续接时 cwd 会不匹配，正是本批要去掉的错位）。
    const leadWorkspaceWorktree = sessionReuse?.mode === "lead_workspace" && readOnly;
    // 第 265 批：只读续谱线的续接轮（turn:resume）采用谱系根记录的那棵私有克隆。
    // run_continue 已在资格阶段证明/按记录基点重建它（会话 cwd 必须与上一轮逐字
    // 相同），这里只采用、不建树、不删树（与交付续接采用 retained worktree 同形）。
    const readOnlyLineageContinuation = sessionReuse?.mode === "run_lineage"
      && sessionReuse?.turn === "resume" && readOnly === true && !delivery;
    if (leadWorkspaceWorktree && (!reuseWorktree || !snapshotGitHead)) {
      throw new Error("lead_workspace read-only reuse requires reuseWorktree and snapshotGitHead (the per-generation private clone is the execution tree)");
    }
    // 第 265 批续修 1：只读续谱线的续接轮必须带记录树的 path/branch/sourceRoot 与
    // 根转录记录基点（snapshotGitHead），runner 侧据此复核实际执行树。
    if (readOnlyLineageContinuation && (!reuseWorktree || !snapshotGitHead
      || typeof reuseWorktree.sourceRoot !== "string" || reuseWorktree.sourceRoot.length === 0)) {
      throw new Error("read_only_lineage_continuation requires reuseWorktree (path/branch/sourceRoot) and snapshotGitHead (the recorded read-only clone and its base commit)");
    }
    const adoptedCloneWorktree = consultLineageWorktree || leadWorkspaceWorktree;
    if (snapshotGitHead && (!isCanonicalCommitId(snapshotGitHead) || !readOnly || delivery || frozenGitHead)) {
      throw new Error("snapshotGitHead requires a canonical commit id on a read-only non-delivery run without frozenGitHead");
    }
    if (consultLineageWorktree && (!reuseWorktree || !snapshotGitHead)) {
      throw new Error("consult_lineage routing requires reuseWorktree and snapshotGitHead (the lineage clone is the execution tree)");
    }
    if (reuseWorktree) {
      if (!delivery && !adoptedCloneWorktree && !readOnlyLineageContinuation) {
        throw new Error("reuseWorktree requires delivery mode (continuation runs deliver a git_commit_v1)");
      }
      if (frozenGitHead) {
        throw new Error("reuseWorktree and frozenGitHead are mutually exclusive (the continuation transition already pinned the base)");
      }
      if (typeof reuseWorktree.path !== "string" || reuseWorktree.path.length === 0) {
        throw new Error("reuseWorktree.path must be a non-empty string");
      }
      if (typeof reuseWorktree.branch !== "string" || reuseWorktree.branch.length === 0) {
        throw new Error("reuseWorktree.branch must be a non-empty string");
      }
      if (adoptedCloneWorktree) {
        // 第 204 批（TD-310，sol #7）：lead_workspace 只读复用克隆除了 HEAD，还要核对身份——
        // 路径必须在 <runDir>/.lead-workspace/clones/ 下、目录名是 lw-<16hex>-e<n>、实际当前
        // 分支等于描述符的分支且等于 wao/<目录名>，叶目录本身与其 .git 都不是链接。
        // 不符 = 拒绝（零 spawn），绝不在一棵来路不明的树上跑。会审谱系克隆的检查与文案不变。
        if (leadWorkspaceWorktree) {
          const rawPath = resolve(reuseWorktree.path);
          const cloneName = basename(rawPath);
          const derivedRoot = leadWorkspaceCloneRootPath(runDir ?? this.config.runDir);
          const derivedPath = join(derivedRoot, cloneName);
          const expectedBranch = `wao/${cloneName}`;
          // sol 新 #6：叶目录身份复核——克隆目录与其 .git 都必须是真实目录（不是符号链接/
          // 联接点），realpath(克隆目录) 与推导路径同一处，git 顶层 realpath 也必须是它。判据
          // 的单一实现在 isolation.js（application/privateClone.js 的 provePrivateClone 用同一
          // 份；core 不能上向 import application，所以这里取 core 的那一份）。
          const leaf = LEAD_WORKSPACE_CLONE_NAME_RE.test(cloneName)
            ? proveCloneLeafIdentity({
              segmentDirs: [
                join(resolve(runDir ?? this.config.runDir), LEAD_WORKSPACE_STORE_DIR),
                derivedRoot,
                rawPath,
                join(rawPath, ".git"),
              ],
              clonePath: rawPath,
              derivedPath,
            })
            : { ok: false, why: "name" };
          let toplevel = null;
          if (leaf.ok) {
            try {
              toplevel = String(
                execFileSync("git", ["rev-parse", "--show-toplevel"], {
                  cwd: reuseWorktree.path,
                  encoding: "utf8",
                  env: gitChildEnv(),
                  stdio: ["pipe", "pipe", "ignore"],
                  windowsHide: true,
                }),
              ).trim();
            } catch {
              toplevel = null;
            }
          }
          const topOk = leaf.ok && toplevel !== null && sameRealPathIdentity(toplevel, derivedPath);
          let actualBranch = null;
          if (topOk) {
            try {
              actualBranch = String(
                execFileSync("git", ["symbolic-ref", "-q", "HEAD"], {
                  cwd: reuseWorktree.path,
                  encoding: "utf8",
                  env: gitChildEnv(),
                  stdio: ["pipe", "pipe", "ignore"],
                  windowsHide: true,
                }),
              ).trim();
            } catch {
              actualBranch = null;
            }
          }
          if (!topOk || reuseWorktree.branch !== expectedBranch || actualBranch !== `refs/heads/${expectedBranch}`) {
            throw new Error(
              "lead_workspace_clone_identity_mismatch: the adopted lead-workspace clone is not at the derived "
              + "per-generation path and branch; refusing to spawn from a wrong tree. Re-issue the dispatch.",
            );
          }
        }
        let adoptedHead = null;
        try {
          adoptedHead = String(
            execFileSync("git", ["rev-parse", "HEAD"], {
              cwd: reuseWorktree.path,
              encoding: "utf8",
              env: gitChildEnv(),
              stdio: ["pipe", "pipe", "ignore"],
              windowsHide: true,
            }),
          ).trim();
        } catch {
          adoptedHead = null;
        }
        if (adoptedHead !== snapshotGitHead) {
          throw new Error(consultLineageWorktree
            ? "consult_lineage_clone_head_mismatch: the adopted lineage clone is not at the consult snapshot commit; "
              + "refusing to spawn from a wrong base. Re-issue the consult round."
            : "lead_workspace_clone_head_mismatch: the adopted lead-workspace clone is not at the dispatch target commit; "
              + "refusing to spawn from a wrong base. Re-issue the dispatch.");
        }
      }
    }
    if (readOnlyLineageContinuation) {
      // 第 265 批续修 2：runner 接手前的执行树复核直接复用 provePrivateClone（与
      // application 侧建树/对齐同一证明）：逐级祖先目录检查（克隆父目录被换成目录
      // 联接即 not_owned/link）、git 顶层=推导路径、分支、origin 恰一条且是源仓、
      // HEAD 严格等于根转录记录的提交。任何一项不符 → 零 spawn。
      const proven = await provePrivateClone({
        ancestorDirs: [reuseWorktree.sourceRoot],
        cloneRoot: dirname(resolve(reuseWorktree.path)),
        cloneName: basename(resolve(reuseWorktree.path)),
        branch: reuseWorktree.branch,
        expectedSource: reuseWorktree.sourceRoot,
        expectedHead: snapshotGitHead,
      });
      if (proven.ok !== true) {
        throw new Error(
          `read_only_lineage_clone_identity_mismatch: the adopted read-only execution tree is not the `
          + `recorded clone at the recorded base (${proven.reason}${proven.why ? `/${proven.why}` : ""}); `
          + `refusing to spawn from a wrong tree. Re-issue the continuation.`,
        );
      }
    }

    let worktreeInfo = null;
    let effectiveCwd = agent.cwd;
    let cleanupFn = null;
    // TD-251 W1a：readOnly ephemeral 树的延迟释放路径（停止验证之后处置）。
    let deferredWorktreeRelease = null;

    // M12-6 (P1-A): frozen-base TOCTOU revalidation. When a server-proven
    // frozenGitHead was threaded (MCP dispatch), re-prove the source HEAD equals
    // it AS LATE AS PRACTICAL — immediately before the worktree/spawn that
    // derives the delivery base. No durable run fact has been written yet (the
    // transcript object exists but run.started is appended only after worktree
    // creation), so a mismatch fails CLOSED: no worktree, no provider spawn, no
    // wrong-base DeliveryRef. The message carries no hash/path/argv — only the
    // closed-set label. (The structural pin below additionally defeats a micro-
    // race between this rev-parse and `git worktree add`.)
    if (frozenGitHead) {
      const sourceHead = String(
        execFileSync("git", ["rev-parse", "HEAD"], {
          cwd: agent.cwd,
          encoding: "utf8",
          // TD-236：base head 冻结读取禁用 replace objects（gitChildEnv SSOT）。
          env: gitChildEnv(),
          stdio: ["pipe", "pipe", "ignore"],
          windowsHide: true,
        }),
      ).trim();
      if (sourceHead !== frozenGitHead) {
        throw new Error(
          "frozen_base_mismatch: workspace HEAD moved between the dispatch proof and run start; refusing to spawn from a newer base. Re-prove the workspace (git, or lead_preflight with expectedWorkspaceRoot) and re-issue run_dispatch with the current expectedGitHead.",
        );
      }
    }

    if (reuseWorktree) {
      // M12-7: adopt the retained parent worktree (already transitioned to
      // wao/<childRunId> at the persisted base by prepareContinuationWorktree).
      // No worktree creation, no cleanup — persistent by design. The base-commit
      // capture below re-reads HEAD (which the transition re-pinned to base) so
      // deliveryContext.baseCommit is the persisted base, value-for-value.
      worktreeInfo = { path: reuseWorktree.path, branch: reuseWorktree.branch };
      effectiveCwd = reuseWorktree.path;
    } else if (isolationConfig.type === "worktree") {
      try {
        // 决定 0102：ephemeral 只读轮的树形态改私有克隆（席位写仓库的 git 命令
        // 全部落克隆，不再污染共享仓）；冻结基点照传。其余路径（交付、
        // persistent、sessionReuse、非只读）仍走 createWorktreeFn。
        worktreeInfo = readOnly && isolationConfig.strategy === "ephemeral"
          ? await this.createReadOnlyCloneFn(
            agent.cwd,
            finalRunId,
            snapshotGitHead
              ? { commitish: snapshotGitHead }
              : (frozenGitHead ? { commitish: frozenGitHead } : {}),
          )
          : await this.createWorktreeFn(
            agent.cwd,
            finalRunId,
            // Pin the worktree to the server-proven frozen commit (whenever one is
            // threaded) so a micro-race on the source HEAD cannot silently shift
            // the delivery base. Revalidation above already proved equality at the
            // start of this window; the pin closes the remaining rev-parse→add gap.
            frozenGitHead ? { commitish: frozenGitHead } : {},
          );
        effectiveCwd = worktreeInfo.path;
        if (isolationConfig.strategy === "ephemeral") {
          if (readOnly) {
            // TD-251 W1a：readOnly ephemeral 的删除**不在此组装**——此刻停止验证
            // 还没跑（sol 反例：WAO 终态≠worker 已停）。路径交给 Run 的
            // _deferredWorktreeRelease，在 _runCleanup 的停止验证之后处置。
            deferredWorktreeRelease = worktreeInfo.path;
          } else {
            cleanupFn = () => removeWorktree(worktreeInfo.path);
          }
        }
      } catch (error) {
        // TD-397 复核：下面三条拒绝都发生在中心 runId 占用（claimedSelfRun）之后、
        // 首条持久事实之前。按正常 run.started 路径的同一方式释放占用，否则同一
        // runId 立即重试会撞上未释放的 .g0（要等 600s 过期才自愈）。
        const releaseClaimOnRefusal = () => {
          if (!claimedSelfRun) return;
          releaseRunIdClaim(dir, finalRunId, { nonce: claimNonceSelf });
          claimedSelfRun = false; // 已释放：后续不再重复标记
        };
        if (delivery) {
          // TD-103: delivery mode is fail-closed on worktree creation failure.
          // Do NOT fall back to source checkout — delivery requires an isolated worktree.
          releaseClaimOnRefusal();
          throw new Error(
            `Delivery mode requires an isolated worktree, but worktree creation failed: ${error.message}`,
          );
        }
        if (readOnly) {
          // Round 4 Bundle B: a read-only run plugs the degrade below exactly
          // like delivery above. The declaration promises forced isolation; a
          // source-checkout fallback would silently void both the isolation
          // and the observation authority (worktreePath). Fail-closed typed
          // error at the dispatch preflight — run.started / the declaration /
          // the pending transition have NOT been written yet, so this is a
          // zero-side-effect refusal.
          releaseClaimOnRefusal();
          throw new ReadOnlyWorktreeRequiredError();
        }
        if (error?.code === ISOLATION_ROOT_LINK_CODE) {
          // TD-397: a link/junction at the isolation root is a REFUSAL, not a
          // worktree failure to degrade from. Falling through would spawn the
          // worker in the source checkout — the exact thing isolation exists
          // to prevent. Zero side effects: no run.isolation_failed, no
          // run.started, no spawn (nothing durable has been written yet).
          releaseClaimOnRefusal();
          throw error;
        }
        await transcript.append("run.isolation_failed", { error: error.message });
        // 降级：用原 cwd 继续
      }
    }

    // 派发输入：私有克隆建好（或采用）之后，把参考文件拷进克隆的 .wao-inputs/ 并写克隆自己的
    // exclude。失败（文件在派发到起跑之间变了、克隆里写不进）= 零转录的拒绝：新建的克隆
    // 当场删掉，中心 runId 占用释放，worker 不会在缺参考图的情况下起跑。
    if (dispatchInputFiles.length > 0 && worktreeInfo !== null) {
      try {
        copyDispatchInputsIntoClone({
          sourceRoot: dispatchInputsSourceRoot, clonePath: effectiveCwd, rels: dispatchInputFiles,
        });
      } catch (error) {
        if (claimedSelfRun) releaseRunIdClaim(dir, finalRunId, { nonce: claimNonceSelf });
        if (deferredWorktreeRelease) {
          try { await removeReadOnlyClone(deferredWorktreeRelease); } catch { /* 清理失败如实留给普查 */ }
        }
        throw error;
      }
    }

    // TD-223（2026-10-07）：backend 创建的临时文件工件（native OAuth 隔离目录）
    // 必须在 run 终态回收。在 spawn 前把 dispose 组合进 cleanupFn 后，下方全部
    // 提前终态路径（pending-rejected / certification-gate / fire-forget-guard /
    // spawn 失败 / submitted-rejected）与 Run 正常终态（this._cleanup）自动覆盖。
    // delivery 验证仍在 cleanup 之后对 delivery commit 进行（与 worktree 删除及
    // 本目录删除均无耦合），相对次序不变。
    cleanupFn = composeBackendDispose(cleanupFn, backend);

    // TD-103 Phase 3A: capture base commit AFTER worktree creation, BEFORE backend spawn.
    // The base commit is the full hash of the worktree's HEAD at creation time.
    let deliveryContext = null;
    if (delivery && worktreeInfo) {
      const baseCommit = String(
        execFileSync("git", ["rev-parse", "HEAD"], {
          cwd: worktreeInfo.path,
          encoding: "utf8",
          stdio: ["pipe", "pipe", "ignore"],
          windowsHide: true,
        }),
      ).trim();
      deliveryContext = {
        mode: "git_commit_v1",
        runId: finalRunId,
        worktreePath: worktreeInfo.path,
        baseCommit,
        allowedPaths: deliveryPrepared.allowedPaths,
        isolation: { type: "worktree", strategy: "persistent" },
        verificationCommands: deliveryPrepared.verification.commands.length > 0
          ? deliveryPrepared.verification.commands : undefined,
        verificationUnavailableReason: deliveryPrepared.verification.unavailableReason
          ?? undefined,
        // M12-6 (FR-05): Lead-authored environment setup commands (optional).
        verificationSetupCommands: deliveryPrepared.verification.setupCommands?.length > 0
          ? deliveryPrepared.verification.setupCommands : undefined,
        // M12-13: per-command execution timeout/budget (optional). Persisted
        // ONLY when declared — absence means "consumer default applies".
        ...(deliveryPrepared.verification.verificationTimeoutMs !== undefined
          ? { verificationTimeoutMs: deliveryPrepared.verification.verificationTimeoutMs }
          : {}),
      };
      // Clean undefined keys
      if (!deliveryContext.verificationCommands) delete deliveryContext.verificationCommands;
      if (!deliveryContext.verificationUnavailableReason) delete deliveryContext.verificationUnavailableReason;
      if (!deliveryContext.verificationSetupCommands) delete deliveryContext.verificationSetupCommands;
    }

    // worktree 路径（若有）作为 backend 的 cwd
    const effectiveAgent = { ...agent, cwd: effectiveCwd };
    // TD-441：只读运行的私有克隆（`git clone --shared`）借用源仓的对象库（克隆里
    // `.git/objects/info/alternates`），沙箱读不到那个目录，worker 的 git 一律
    // `bad object HEAD`。**源仓根只取建克隆时实际用的那个**（`createReadOnlyClone` 的返回值
    // / lead_workspace、会审谱系克隆描述符里的 `sourceRoot`，都是 Git 顶层）——绝不拿
    // `agent.cwd` 顶：派发 cwd 是仓库子目录时那不是仓库根，backend 的「源目录必须自己是
    // 仓库根」核对会拒掉。作为**不分运行时的中性字段** `cloneSourceRoot` 交给 backend
    //（由 backend 核对 alternates 指向的就是它 `.git/objects` 的真实路径，一致才授权）。
    // 只对采用/新建私有克隆的运行给；其余运行（含没带源仓根的旧调用方）不带这个键。
    const cloneSourceRoot = (adoptedCloneWorktree || readOnlyLineageContinuation)
      ? nonEmptyStringOrNull(reuseWorktree?.sourceRoot)
      : (worktreeInfo?.form === "private_clone" ? nonEmptyStringOrNull(worktreeInfo.sourceRoot) : null);

    const scorecardRules = resolveScorecardRules(scorecard, agent.scorecard, scorecardMode);

    // 第 346 批：run.started.route 事实只归一一次（形状不对 = null = 不写键）。
    const routeFactValue = normalizeRouteFact(routeFact);

    // 复验 F1：前台自决新 runId 的中心 claim 在首条持久事实（run.started）
    // 落盘即释放——此后同 runId 写者经既有档分支可见本档（窗口内抛错由
    // claimRunIdForWrite 的陈旧抢占兜底，不复验窗口中段逐一挂钩）。
    try {
      await transcript.append("run.started", {
      backend: agent.backend,
      cwd: agent.cwd,
      ...(worktreeInfo ? { worktreePath: worktreeInfo.path, worktreeBranch: worktreeInfo.branch } : {}),
      // 决定 0102：私有克隆形态的绑定事实——resume 的释放处置与回收普查都从
      // 这里读；没有 worktreeForm 的转录一律按链接树处理。
      ...(worktreeInfo?.form === "private_clone"
        ? { worktreeForm: worktreeInfo.form, worktreeBaseCommit: worktreeInfo.baseCommit }
        : {}),
      // TD-262（0063，opus 会审条款）：持久化隔离策略事实——resume 只认此字段
      // 恢复 deferredWorktreeRelease（旧转录缺席 → 不恢复，交普查）；"ephemeral"
      // 由构造保证 = readOnly 且（非 sessionReuse，或第 265 批的 run_lineage 续谱根），
      // 复用轮/交付轮恒 "persistent"。非 worktree 隔离缺席（字节兼容）。
      ...(worktreeInfo && (isolationConfig.strategy === "ephemeral" || isolationConfig.strategy === "persistent")
        ? { worktreeStrategy: isolationConfig.strategy }
        : {}),
      serveUrl: agent.serveUrl,
      model: agent.model,
      // R11-1: the STATIC reasoning policy, recorded unconditionally like
      // `model` above (an audit gap fix — run.started never carried the
      // registry's reasoning before; when the agent has no reasoning the
      // undefined value is dropped by JSON serialization, so ordinary
      // dispatches stay byte-compatible).
      reasoning: agent.reasoning,
      // 决定 0106：providerKey 维恒为 null（provider 通道退役；providerFingerprint
      // 随通道删除）。Unconditional key: a lane serializes an EXPLICIT null
      // ("observed, no provider attached") — deliberately NOT undefined-dropped
      // like `model`/`reasoning` above, so run_continue's drift check can tell
      // a legacy parent (field absent → dimension skipped) from an
      // observed-bare parent (null — a record-side string must NOT be silently
      // adopted). Same tri-state discipline as matchedCertRecord.
      providerKey: null,
      // R10-A: the EXPLICIT override fact — the Lead's own input, never a
      // secret. `model` above already reflects the synthesized policy (the
      // synthesis precedes this append); modelOverride lets an auditor tell
      // "the registry was changed" apart from "one dispatch overrode it".
      // Absent for ordinary dispatches (byte-compatible run.started payload).
      ...(modelOverride !== null && modelOverride !== undefined
        ? { modelOverride }
        : {}),
      // R11-1: the explicit reasoning-override fact, symmetric to modelOverride
      // (and symmetric to `reasoning` above: the synthesized policy rides the
      // unconditional key, this field marks that THIS dispatch overrode it).
      // Absent for ordinary dispatches (byte-compatible run.started payload).
      ...(reasoningOverride !== null && reasoningOverride !== undefined
        ? { reasoningOverride }
        : {}),
      // 0045 §1.3 角色钉住：派发时刻的角色事实（registry 声明路径 + 正文
      // sha256）。resume 从此钉重建并校验——改注册表指向或改角色文件后续跑
      // fail-closed，不再静默换身份。无角色派发缺席（字节兼容）。
      ...(rolePin ? { rolePin } : {}),
      // TD-221 Owner 裁定 B+小修（2026-10-07）：注册表级 agent.args 是
      // --add-dir 逃生门的合法形态（配最窄目录纪律）；留痕小修把"这次派发
      // 带了哪些 args"记成 transcript 事实——count + 规范化数组 sha256 指纹
      // + addDirs 的目录路径（--add-dir 的暴露面是安全相关事实，路径本身进
      // 档案；args 可含其他任意旗标/敏感值，故只记指纹不记原值）。无 args
      // 派发缺席（字节兼容）。
      ...(Array.isArray(agent.args) && agent.args.length > 0
        ? { agentArgs: summarizeAgentArgs(agent.args) }
        : {}),
      // 0045 §1.4/W4d：派发目标解析注记（alias 与 explicit 同款执行——envelope
      // agentId=车道键即接线条目，无需再记过渡接线字段）。explicit 额外带
      // fresh 原因注记（R3 裁定⑥；前台 CLI 本就一次性进程天然 fresh）。
      ...(resolvedTarget && (resolvedTarget.source === "explicit" || resolvedTarget.source === "alias")
        ? {
          laneId: resolvedTarget.laneId ?? null,
          roleId: resolvedTarget.roleId ?? null,
          resolvedFrom: resolvedTarget.source,
          lanesSha256: resolvedTarget.lanesSha256 ?? null,
          // 决定 0114 修订：只有真正开新身份（first 轮）才记 fresh；续修子运行
          // （turn:resume）实际接回同一 provider 会话，不得记成换新身份。
          ...(resolvedTarget.source === "explicit" && !(sessionReuse && sessionReuse.turn === "resume")
            ? { sessionReuseDecision: "fresh_identity_transition" }
            : {}),
        }
        : {}),
      scorecardConfigured: Boolean(scorecardRules),
      ...(tagsPayload ? { tags: tagsPayload } : {}),
      ...(persistedTaskType !== null ? { taskType: persistedTaskType } : {}),
      ...(dispatchInputFiles.length > 0 ? { inputs: dispatchInputFiles } : {}),
      ...(retryOf ? { retryOf } : {}),
      // 第 346 批（派工路线核对）：派发入口的路线核对结果（{purpose, verdict,
      // expected, why?}；why 入口侧已脱敏+限长）。只在做过核对的派发带——没写
      // 路线表、只读派发与续修/纠偏都不带（载荷字节不变）。形状门在本文件
      // normalizeRouteFact：形状不对丢整个键，绝不因核对事实让运行失败。
      ...(routeFactValue ? { route: routeFactValue } : {}),
      // TD-190 D2-②a：首事件落档有界桶归属事实（与 run.background_submitted
      // 同款；worktree 派发的 cwd 经 R4 回溯到所属仓根）。
      // D2-②b：后台 run 首事件（background_submitted）已带权威归属事实且与
      // 桶位置一致——沿用同一事实（不二次推导造成同转录两份事实分叉）；
      // 前台新建转录无首事件事实 → 按本进程视角推导（与上方桶决定同源）。
      // 验收批 M1：自决新桶时事实=同一 identity+最终写位（与桶永不分叉）；
      // 非自决（父进程已定/既有档）沿用首事件事实，缺档才按本进程视角推导。
      project: selfWrite
        ? projectFactForWrite(selfWrite.identity, selfWrite.write)
        : (readFirstProjectFact(transcript.filePath) ?? projectFactFromCwd(typeof agent?.cwd === "string" ? agent.cwd : "")),
      ...(deliveryContext ? {
        delivery: {
          mode: deliveryContext.mode,
          baseCommit: deliveryContext.baseCommit,
          allowedPaths: deliveryContext.allowedPaths,
          ...(deliveryContext.verificationCommands
            ? { verificationCommands: deliveryContext.verificationCommands }
            : { verificationUnavailableReason: deliveryContext.verificationUnavailableReason }),
          // M12-6 (FR-05): persist Lead-authored setup commands so resume and the
          // exact verifier restore the same environment contract. Absent when
          // none declared (event shape unchanged for ordinary deliveries).
          ...(deliveryContext.verificationSetupCommands
            ? { verificationSetupCommands: deliveryContext.verificationSetupCommands }
            : {}),
          // M12-13: persist the per-command execution timeout/budget so resume
          // and the exact verifier restore the same budget. Absent when not
          // declared (event shape unchanged for ordinary deliveries).
          ...(deliveryContext.verificationTimeoutMs !== undefined
            ? { verificationTimeoutMs: deliveryContext.verificationTimeoutMs }
            : {}),
          // TD-103 Phase 3A: persist resolved scorecardRules inside delivery
          // metadata so resume restores the exact same gate. Ordinary runs
          // (no delivery) keep their original event shape unchanged.
          ...(scorecardRules ? { scorecardRules } : {}),
        },
      } : {}),
    });
    } finally {
      if (claimedSelfRun) releaseRunIdClaim(dir, finalRunId, { nonce: claimNonceSelf });
    }
    // Round 4 Bundle B: the read-only DECLARATION durable fact — written at
    // start, exactly once (the append is an idempotent CAS, so the foreground
    // and runner paths share ONE single write point). Empty bounded payload:
    // the envelope IS the fact. Its presence in a snapshot is what mounts the
    // advisory readOnlyObservation in the activity projection; it never gates
    // anything.
    if (readOnly) {
      await transcript.appendReadOnlyDeclared();
    }
    // 决定 0102：Run 构造之前退出的路径（pending 被拒、认证门、fire-and-forget
    // 护栏、spawn 失败）没人认领 deferredWorktreeRelease，私有克隆在此走共用处置
    // 原语（先查后删）。前三条还没起 worker；spawn 失败没有可核验的句柄，照旧
    // 直接处置（TD-262 起如此）。best-effort：清理失败不改变退出事实。
    const disposeCloneOnEarlyExit = async () => {
      if (!deferredWorktreeRelease) return;
      try {
        await disposeReadOnlyClone({
          clonePath: deferredWorktreeRelease,
          branch: worktreeInfo.branch,
          baseCommit: worktreeInfo.baseCommit,
          sourceCwd: agent.cwd,
          transcript,
        });
      } catch { /* 清理失败如实留给普查 */ }
    };
    const pendingResult = await this._transition(transcript, null, "pending", STATE_CHANGE_REASON.created);
    // TD-99：若 pending rejected（runId 已有终态——如同 runId 复用旧终态 transcript），
    // 不得 spawn backend，立即报已有终态。
    if (!pendingResult.accepted) {
      if (cleanupFn) await safeCleanup(cleanupFn, transcript);
      await disposeCloneOnEarlyExit();
      throw new Error(`Cannot start run ${finalRunId}: transcript already in terminal state "${pendingResult.state}" (first-terminal-wins)`);
    }

    // backend 已在前面（role-contract capability 决策前）由 this.backendFor(agent)
    // 创建一次，这里复用——它只在 spawn 时才读 agent.cwd/binary，所以与 effectiveAgent
    // 选出的实例一致。

    // P1-1 认证新鲜度强制门（opt-in，06-18 事故教训"调度安全不能建立在模型行为假设上"）。
    // 启用时：读 runDir/reliability-summary.json，校验目标 worker。
    // 放行阈值（owner 决策 2026-06-24）：core 全过即放行 —— status ∈ {certified, conditional}。
    //   certified = core+strict+ops 全过；conditional = core 全过、strict/ops 部分。
    //   strict（command/file）是能力画像不是安全闸；core（completion/answer/sentinel）才是安全底线。
    //   draft-only（core 部分过）/rejected（core 失败）= 拒绝。
    // 身份（TD-131 → R23-C 四元组）：记录的 backend/modelId/providerKey
    //   （providerID 双侧声明时同比对；providerKey 记录侧 undefined = legacy 跳过、
    //   显式 null = 已观察无接入方）必须与当前 registry 该 agent 的配置一致
    //   （matchedCertRecord SSOT，与显示层投影共用）——改配置换 backend/model
    //   后不重跑 reliability，旧组合的认证不得放行。不匹配 → 按未认证拒绝，
    //   固定文案（不回显 summary/registry 值——磁盘数据可能被改）。
    // 新鲜度（TD-132 → R23-C §2）：按 per-worker 的 lastFullHealthyRunAt 判
    //   （仅 full-scope 且全绿的 case 才刷新，scripts/reliability/certification.mjs
    //   写入）；legacy 记录缺该字段 → 回落 lastHealthyRunAt。缺失/不可解析 →
    //   fail-closed 拒绝。旧判据读整份 summary 的 generatedAt——重考任一 worker 即
    //   刷新全本台账，其余 worker 的陈旧认证被"洗白"；且 generatedAt 缺失/不可解析
    //   时旧逻辑竟放行。
    // 例外：w.manualOverride === "cleared" 时强制放行（owner 手动背书，绕过
    //   status/身份/新鲜度——人判断优先；TD-131/132 前后语义不变）。
    // opt-in 默认关：不破坏现有测试/使用；CI 或监督派发场景显式启用。
    const DISPATCHABLE = new Set(["certified", "conditional"]);
    if (requireCertified) {
      const summaryPath = join(dir, "reliability-summary.json");
      let summary = null;
      try { summary = JSON.parse(readFileSync(summaryPath, "utf8")); } catch { /* 缺 summary = 未认证 */ }
      // 0045 R5（W4a）：双空间选择——席位键精确命中优先（manualOverride 坐记录上），
      // 未命中按事实匹配扫描（车道键台账的键=指纹，席位名查不到）。
      const w = selectCertRecord(summary, agent, agentId);
      const reasons = [];
      if (!summary) reasons.push("reliability-summary.json 不存在");
      else if (!w) reasons.push(`worker "${agentId}" 未在 reliability-summary 中`);
      else if (w.manualOverride === "cleared") {
        // owner 手动背书，放行（不检查 status / 身份 / 新鲜度——人判断优先）
      } else if (!matchedCertRecord(agent, w)) {
        reasons.push("认证身份不匹配（summary 记录与当前 registry 配置的 backend/modelId/providerID/providerKey 不一致，认证不可继承，需按当前配置重新认证）");
      } else if (!DISPATCHABLE.has(w.status)) {
        reasons.push(`status=${w.status}（需 core 全过：certified/conditional，或 manualOverride=cleared）`);
      } else {
        // R23-C §2：新鲜度读 lastFullHealthyRunAt（仅全量 scope 且全绿才刷新——
        // delta 全绿不得洗白全量口径的派发新鲜度）。半迁移兼容：legacy summary
        // 缺该字段（undefined）→ 回落旧判据 lastHealthyRunAt；显式 null（记录侧
        // 无条件写：从未全量绿）→ fail-closed。文案锚点（无新鲜认证/认证已过期）
        // 与既有断言保持一致；字段名如实标注实际读取的字段。过期 reason 只展示
        // 天数，绝不回显磁盘时间戳原文。
        const freshnessRaw = w.lastFullHealthyRunAt === undefined ? w.lastHealthyRunAt : w.lastFullHealthyRunAt;
        const freshnessField = w.lastFullHealthyRunAt === undefined ? "lastHealthyRunAt" : "lastFullHealthyRunAt";
        const healthyAtMs = typeof freshnessRaw === "string" ? new Date(freshnessRaw).getTime() : Number.NaN;
        if (!Number.isFinite(healthyAtMs)) {
          reasons.push(`无新鲜认证（该 worker 的 ${freshnessField} 缺失或不可解析，按未认证处理——请重跑 reliability 认证）`);
        } else {
          const ageDays = (Date.now() - healthyAtMs) / 86_400_000;
          if (ageDays > certFreshnessDays) {
            reasons.push(`认证已过期（${freshnessField} 距今 ${Math.round(ageDays)}天 > ${certFreshnessDays}天）`);
          }
        }
      }
      if (reasons.length > 0) {
        await transcript.append("run.error", { phase: "certification-gate", agentId, reasons });
        await this._transition(transcript, "pending", "failed", STATE_CHANGE_REASON.certification_gate);
        if (cleanupFn) await safeCleanup(cleanupFn, transcript);
        await disposeCloneOnEarlyExit();
        throw new Error(
          `Refused dispatch: worker "${agentId}" did not pass core certification — ${reasons.join("; ")}. `
          + `Run \`npm run reliability -- --agent ${agentId}\` to certify, or set manualOverride:"cleared" if owner-backed. `
          + `(06-18 lesson: dispatch safety must not rely on model-behavior assumptions). See docs/certification-runbook.md.`
        );
      }
    }

    // P0-1 护栏（审计 P0 / TD-39 / 2026-06-18 事故）：
    // fire-and-forget + sessionOutlivesProcess 的 backend = 孤儿 session（不经 waitForCompletion
    // 内的三层防线）= 06-18 事故路径。CLI 已在 P2 改为路由 --background runner 托管（不再裸 fire-and-forget），
    // 此处保留作**深度防御**：直接编程调 RunManager（绕过 CLI）仍不可造孤儿。按 backend 属性判定（runtime-agnostic）。
    if (fireAndForget && backend.sessionOutlivesProcess) {
      await transcript.append("run.error", {
        phase: "fire-and-forget-guard",
        backend: agent.backend,
      });
      await this._transition(transcript, "pending", "failed", STATE_CHANGE_REASON.fire_forget_guard);
      if (cleanupFn) await safeCleanup(cleanupFn, transcript);
      await disposeCloneOnEarlyExit();
      throw new Error(
        `Refused fire-and-forget spawn: backend "${agent.backend}" holds sessions outside the WAO process `
        + `(sessionOutlivesProcess=true). Such a session can outlive the WAO process: without continuous `
        + `supervision nothing enforces the token budget, polls events, or runs cleanup. `
        + `Either call waitForCompletion, or use the detached background runner `
        + `(\`run --background\`) which owns the lifecycle.`
      );
    }

    // TD-54 修复（spawn-failure race）：prompt.sent 必须在 backend.spawn 之前持久化。
    // 原 bug：prompt.sent 写在 spawn 之后（下方 line ~206），spawn 失败时 RunManager.start
    // 先写 terminal failed（spawn_error）再 throw，prompt.sent 永远不会从这里写——
    // 靠 backgroundRunner 的 writeStartupFailureTranscript 兜底，但那时 failed 已落盘，
    // 测试（及任何轮询 transcript 的消费者）可能在 failed 之后、prompt.sent 之前快照，
    // 拿不到 prompt。修复：spawn 前先写 prompt.sent {prompt}（不含 messageId，spawn 前还没有），
    // spawn 成功后再写第二条含 messageId/admittedSeq 的 prompt.sent（ProcessBackend 家族该值
    // 为 undefined，序列化丢键——第二写与首写同样裸落盘）；resume/retry 自 R13-C 起用
    // findLatestBound 取最后一条绑定记录（resume 流取 messageId 的同一纪律）。
    await transcript.append("prompt.sent", { prompt });

    // 生成类产出清单：派发时记一次产出目录快照（spawn 之前，之后 worker 才能往里写）；
    // 首轮会话 id 还没有，快照为空（各后端只收自身声明的主目录/会话目录）。
    const outputsBaseline = generationTask
      ? snapshotOutputDirs(backend, {
          providerSessionId: priorProviderSessionId ?? null,
          agent: effectiveAgent,
          resolvedCredentials,
        })
      : null;

    let result;
    try {
      result = await backend.spawn(effectiveAgent, {
        // 第 157 批：worker 收到的本轮用户消息末尾带交付验证清单（无验证命令时与
        // prompt 逐字节相同）；prompt.sent 上一条仍只记 Lead 的原始正文。
        prompt: taskPrompt,
        roleContract,
        resolvedCredentials,
        // M11-11C: opaque reuse routing → backend compiles --session-id/--resume.
        // Absent for non-reusable runs (backends ignore the field).
        // §3.6/R2: resume turns additionally carry the transcript-recovered
        // provider session id (in-process only — never argv); null on first turns.
        ...(sessionReuse ? {
          sessionReuse,
          priorProviderSessionId,
        } : {}),
        ...(deliveryContext ? { deliveryMode: true } : {}),
        // M12-16: correctable → backend spawns with a piped stdin + stream-json
        // input and attaches sendCorrection to the handle. Absent = byte-compatible.
        ...(correctable ? { correctable: true } : {}),
        // TD-441：私有克隆的源工作区（中性字段；见上方 cloneSourceRoot 的说明）。
        ...(cloneSourceRoot !== null ? { cloneSourceRoot } : {}),
      });
    } catch (error) {
      // 第 254 批续修 1：Node 的 spawn 失败自带机读事实（code/path）——一并落盘，
      // 诊断优先用它们（旧转录只有文本：`spawn <path> ENOENT`，路径里可能碰巧含
      // 关键词）。只认字符串、只在这条 catch 里写；其余启动失败载荷不变。
      await transcript.append("run.error", {
        phase: "spawn",
        error: error.message,
        ...(typeof error?.code === "string" && error.code.length > 0 ? { errorCode: error.code } : {}),
        ...(typeof error?.path === "string" && error.path.length > 0 ? { errorPath: error.path } : {}),
      });
      await this._transition(transcript, "pending", "failed", STATE_CHANGE_REASON.spawn_error);
      if (cleanupFn) await safeCleanup(cleanupFn, transcript);
      // TD-262（0062 审核轮，opus 实锤）：readOnly ephemeral 轮 spawn 失败时 Run
      // 未构造、deferredWorktreeRelease 无人认领——树永久泄漏（2026-10-11 kimi
      // serve 死亡两连失败实锤）。决定 0102 起这棵树是私有克隆，走共用处置；交付
      // 轮不动（spawn 失败的交付树按既有语义保留取证）。
      await disposeCloneOnEarlyExit();
      throw error;
    }
    await transcript.append("session.created", {
      backend: result.backend,
      backendSessionId: result.backendSessionId,
      serveUrl: agent.serveUrl,
      // TD-265：会话 id 是 provider 原生 id 的本机进程式后端另报承载会话的进程，
      // stop 据此找到要击杀的进程树（proc_<pid> 占位 id 的后端不需要）。
      ...(Number.isInteger(result.hostPid) && result.hostPid > 0 ? { hostPid: result.hostPid } : {}),
    });
    // spawn 成功后补写带 messageId/admittedSeq 的 prompt.sent（serve 型 resume 流需要 messageId）。
    // 此时已过 spawn 失败分支，不会产生"terminal 先于 prompt.sent"的 race。
    await transcript.append("prompt.sent", {
      messageId: result.messageId,
      admittedSeq: result.admittedSeq,
      prompt,
    });
    await transcript.append("run.submitted", {});
    const submittedResult = await this._transition(transcript, "pending", "submitted", STATE_CHANGE_REASON.spawned);
    // TD-99：若 submitted rejected（spawn 期间外部写了终态，如 stop/abort），best-effort
    // abort 新 handle、执行 cleanup、不注册 activeRuns、抛明确错误。
    if (!submittedResult.accepted) {
      try { await result.abort?.(); } catch { /* best-effort */ }
      if (cleanupFn) await safeCleanup(cleanupFn, transcript);
      throw new Error(`Run ${finalRunId} became terminal "${submittedResult.state}" during spawn (first-terminal-wins); new handle aborted`);
    }

    const run = new Run({
      runId: finalRunId,
      agentId,
      agent,
      backend,
      handle: result,
      transcript,
      result,
      config: this.config,
      onRemove: () => this.activeRuns.delete(finalRunId),
      cleanup: cleanupFn,
      effectiveCwd,
      scorecardRules,
      deliveryContext,
      packageDeliveryFn: this.packageDeliveryFn,
      verifyDeliveryFn: this.verifyDeliveryFn,
      correctable,
      acknowledgesCorrections: backend.acknowledgesCorrections === true,
      readOnlyDeclared: readOnly,
      // TD-251 W1a：readOnly ephemeral 树延迟释放（_runCleanup 停止验证之后）。
      deferredWorktreeRelease,
      // 决定 0102：私有克隆的形态与冻结基点随 deferredWorktreeRelease 一起传
      // （_releaseDeferredWorktree 的处置分支按形态分流）。
      ...(worktreeInfo?.form === "private_clone"
        ? { deferredWorktreeForm: "private_clone", deferredWorktreeBaseCommit: worktreeInfo.baseCommit }
        : {}),
      // provider 会话复用（2026-09-21）：复用 run 需要把 wire 上观察到的运行时
      // 第 165 批：运行中尽早绑定 provider 会话（run.provider_session_bound），
      // 流结束仍有兜底补记（见 Run 的 early/late-bind 段）。
      sessionReuse,
      // 终态自动回收"不在使用中"门的运行存储根（resume 与 start 同一解析）。
      runsRoot: dir,
      ...(persistedTaskType !== null ? { taskType: persistedTaskType } : {}),
      ...(outputsBaseline !== null ? { outputsBaseline } : {}),
      resolvedCredentials,
    });
    this.activeRuns.set(finalRunId, run);
    this._ensureSigintHandler();
    return run;
  }

  async resume(runId, options = {}) {
    const { runDir } = options;
    // 第 266 批：与 start 同一契约——入口合成一次句柄（或入口那次读取失败的原
    // 错误），resume 不读盘。两者都没有 = 编程错误。
    const registryHandle = options.registryHandle;
    const registryError = options.registryError;
    const dir = resolve(runDir ?? this.config.runDir);
    // D2-②b：读侧解析链（桶/平铺/全桶扫描）；未命中回落平铺形状（readTranscript
    // 空 → 上方既有 null 语义）。
    const transcript = new JsonlTranscript(resolveTranscriptPath(dir, runId), {
      runId,
      agentId: "unknown",
    });
    const events = await readTranscript(transcript.filePath);
    if (events.length === 0) {
      return null;
    }
    transcript.context.agentId = events[0]?.agentId ?? "unknown";
    // TD-377：续读点/认领守卫取整个快照的最大 seq（不取末条的 seq——转录允许
    // 乱序追加；认领的 expectedLastSeq 必须与锁内实读同一取法）。
    const seqAtRead = findLastEventSeq(events);
    transcript.seq = seqAtRead;

    // R18 (TD-128 W3)：resume 的终态门改绑定过滤（R15 范式——
    // `findState(events.filter(bound))`，runDelivery.js:364 / sessionReuse.js
    // R15 同款）。注册危害：外 run 伪 running 尾条可把 terminal run 的 resume
    // 拒绝翻成接续（findState 末条胜出）；反向的伪 terminal 尾条误拒合法续接。
    // 绑定后状态只由本 run 自身事件计算。
    // legacy 衔接（R15"不可归属按 busy/拒绝"语义）：全无信封的 pre-envelope
    // transcript 过滤为零事件 → findState([]) = "pending" → 过终态门后由下方
    // R13-C 绑定 session/run.started 读取落入既有 return null 拒绝——与修复前
    // 在终态门拒绝（null）同一外部结果（legacy resume 本就自 R13-C 起拒绝，
    // 见 resumeBoundRead.test.js R13C-RESUME-5），仅拒绝门位置不同。
    const state = findState(events.filter((e) => e && e.runId === runId));
    if (TERMINAL_STATES.includes(state)) {
      return null;
    }

    // R13-C (TD-127 family sweep, auditor P2-1): resume's session/run.started
    // reads are BOUND to this runId and keep their FIRST-match order — the
    // established resume discipline (the authoritative facts are the FIRST
    // appends; a tail append must never hijack attach/replay). The old unbound
    // events.find trusted ANY line of the right type: auditor probe showed a
    // tail-appended foreign prompt/session driving resume (a cross-runId
    // forged prompt.sent got re-spawned verbatim by the replay branch).
    // Legacy no-envelope transcripts (events without runId) no longer match →
    // resume returns null here — the lane's existing refusal shape
    // (Lead-accepted R13-C; same semantics as R12-C C-5).
    const session = findFirstBound(events, "session.created", runId);
    const runStarted = findFirstBound(events, "run.started", runId);
    if (!session?.backendSessionId || !runStarted) {
      return null;
    }
    // 第 165 批（TD-394）：correctable 是派发首事件里的稳定事实。resume 起新进程
    // 时必须把它恢复出来——否则 run_correct 会受理一个没人消费的请求。能力仍以
    // 当前已构造的后端声明为准（下方 backend 解析之后合并）。
    const submittedCorrectable = findFirstBound(events, "run.background_submitted", runId)?.correctable === true;

    // 第 163 批（TD-371）：会审谱系席（绑定的 run.session_reuse 记着 consult_lineage）的
    // 恢复身份无法从转录证明——不透明 UUID、谱系根与代数都不在转录里，重放只会把本席简报
    // 送进一个新的 provider 会话，kimi 的会话完成后也会落进普通删除分支。拒绝重放（零
    // respawn、转录字节不变）；Lead 用 fresh 重开这一席。
    if (events.some((e) => e && e.type === "run.session_reuse" && e.runId === runId && e.mode === "consult_lineage")) {
      throw new Error(
        "resume_refused (consult_lineage_not_replayable): this consult seat belongs to a provider-session lineage whose "
        + "identity cannot be proven from the transcript; replaying it would start a different session. "
        + "Re-run the consult round (fresh:true opens a new branch).",
      );
    }

    // 只读 resume 的唯一事实源：本 run 绑定的 run.read_only_declared（start 恰
    // 一次写入的 durable 事实，findFirstBound 同款 runId 绑定读法）。不从角色、
    // 注册表、prompt 或隔离策略推断。
    const resumeReadOnlyDeclared = findFirstBound(events, "run.read_only_declared", runId) !== undefined;

    if (!registryHandle && !registryError) {
      throw new Error(
        "RunManager.resume: registryHandle is required — synthesize it once at the entry and "
        + "pass it (or registryError) down (internal contract)",
      );
    }
    const loaded = registryHandle
      ?? (() => { throw this._registryReadErrorWithGuidance(resolve(options.registry ?? this.config.registry), registryError); })();

    // TD-103 Phase 3A audit: reconstruct delivery context from run.started for resume.
    // Must validate BEFORE spawn/attach: use SSOT prepareDeliveryRequest + prove worktree state.
    const deliveryContext = _reconstructDeliveryContext(runStarted, runId);
    if (runStarted.delivery && !deliveryContext) {
      // Transcript says delivery mode but context is malformed/missing — fail closed.
      return null;
    }
    let resumeDeliveryPrepared = null;
    if (deliveryContext) {
      // Full fail-closed validation: re-validate the delivery request through SSOT,
      // then prove the worktree is still a persistent linked worktree at the correct
      // branch and base commit. This prevents resume from spawning into a stale or
      // missing worktree, or using a corrupted delivery context.
      try {
        resumeDeliveryPrepared = prepareDeliveryRequest({
          mode: deliveryContext.mode,
          allowedPaths: deliveryContext.allowedPaths,
          ...(deliveryContext.verificationCommands
            ? { verificationCommands: deliveryContext.verificationCommands }
            : { verificationUnavailableReason: deliveryContext.verificationUnavailableReason }),
          ...(deliveryContext.verificationSetupCommands
            ? { verificationSetupCommands: deliveryContext.verificationSetupCommands }
            : {}),
          // M12-13: re-validate the persisted per-command execution budget
          // through the SAME SSOT. A malformed persisted value makes resume
          // refuse (null) BEFORE any transcript append / spawn / attach /
          // packaging — the persisted value is authoritative and must survive
          // resume exactly as declared.
          ...(deliveryContext.verificationTimeoutMs !== undefined
            ? { verificationTimeoutMs: deliveryContext.verificationTimeoutMs }
            : {}),
        }, { persisted: true });
        proveLinkedWorktree(deliveryContext);
      } catch {
        // Validation failed — do not spawn/attach
        return null;
      }
    }

    // TD-103 audit: for delivery runs, the agent cwd must be the worktree path,
    // NOT the source repo (runStarted.cwd is the source repo). Non-delivery runs
    // keep using runStarted.cwd as before.
    // TD-262（0063，opus/sol 会审合订）：ephemeral 只读轮的 resume 恢复——资格只认
    // run.started 持久化的 worktreeStrategy 事实（"ephemeral" 由构造保证=readOnly
    // && 非 sessionReuse；复用轮/交付轮恒 persistent——旧转录无此字段不恢复，交
    // 普查）。树缺失即拒绝 resume：只读隔离合同不可在源仓兑现（fail-closed，零
    // 转录写入）。执行位置=隔离树（修"resume 后 worker 跑在源仓"旧缺陷）；Run 的
    // agent 保持源仓解析（agent.cwd 供分支回收 git 操作）。
    const ephemeralWorktree = !deliveryContext && runStarted.worktreeStrategy === "ephemeral"
      && typeof runStarted.worktreePath === "string" && runStarted.worktreePath.length > 0
      ? runStarted.worktreePath : null;
    // 决定 0102：私有克隆的形态与冻结基点随 deferredWorktreeRelease 一起从
    // run.started 恢复；没有 worktreeForm 的旧转录 = 链接树，恒 null 走原路径
    //（含 0062 的分支回收）。
    const ephemeralCloneForm = ephemeralWorktree && runStarted.worktreeForm === "private_clone"
      ? "private_clone" : null;
    const ephemeralCloneBaseCommit = ephemeralCloneForm && typeof runStarted.worktreeBaseCommit === "string"
      ? runStarted.worktreeBaseCommit : null;
    if (ephemeralWorktree && !existsSync(ephemeralWorktree)) {
      throw new Error(
        `resume_refused: ephemeral worktree missing (${runStarted.worktreePath}) — `
          + `the read-only isolation contract cannot be honored in the source checkout; `
          + `collect late output then prune this run instead of resuming`,
      );
    }
    // 只读 resume 的执行位置补口：带会话复用的只读运行是 persistent 树，此前
    // resume 只回 ephemeral 树——persistent 只读轮的续跑会跑回源仓。改为：只读
    // run（绑定声明在场）只要 run.started 记了 worktreePath，就在那棵树里执行
    //（spawn 时覆写 cwd，Run 的 agent 仍按源仓解析，与 ephemeral 现有做法一致）；
    // 树不在拒绝 resume（报错形状照 ephemeral 那条）。非只读运行的行为不变。
    // ephemeral 树是本门的子集（同一 worktreePath，缺失已被上方具名拒绝先拦）。
    const readOnlyWorktree = resumeReadOnlyDeclared && !deliveryContext
      && typeof runStarted.worktreePath === "string" && runStarted.worktreePath.length > 0
      ? runStarted.worktreePath : null;
    if (readOnlyWorktree && !existsSync(readOnlyWorktree)) {
      throw new Error(
        `resume_refused: read-only worktree missing (${runStarted.worktreePath}) — `
          + `the read-only isolation contract cannot be honored in the source checkout; `
          + `collect late output then prune this run instead of resuming`,
      );
    }
    const resumeCwd = deliveryContext ? deliveryContext.worktreePath : runStarted.cwd;
    // 执行位置（replay spawn 的 agent.cwd 覆写）：ephemeral 轮 =隔离树；只读
    // persistent 轮 =run.started 记下的那棵树（上方 readOnlyWorktree）；其余沿
    // 既有语义。getAgent/Run.agent 仍按 resumeCwd（源仓）解析。
    // 0045 W4d（R5 §1.3）：重键前档案的 envelope agentId=席位名，注册表已无此键——
    // getAgent 的 Unknown 信号转固定文案具名拒绝（不裸抛、不静默换道）。mock 注册
    // 表可无 listAgents——以 getAgent 本身为准（诚实信号），不做前置键扫描。
    let agent;
    try {
      agent = loaded.getAgent(transcript.context.agentId, { cwd: resumeCwd });
    } catch (e) {
      if (String(e?.message ?? "").includes("Unknown agent")) {
        throw new Error(
          "legacy_dispatch_unsupported: this run's envelope agentId predates the lane-keyed registry "
          + `(recorded "${transcript.context.agentId}"); cross-era resume is refused — start a new dispatch instead`,
        );
      }
      throw e;
    }
    // TD-198 (2026-10-03): legacy transcripts may carry a RELATIVE run.started
    // cwd (recorded before start-side normalization). Normalize through the
    // SAME authority as start — resolve() here has exactly the semantics the
    // spawn below would apply to a relative cwd anyway (resolved against the
    // resuming process's cwd), so this changes no behavior while making the
    // resumed run's cwd an absolute, ownership-provable path. Delivery resumes
    // already carry an absolute worktreePath and are idempotent here.
    {
      const predictedResumeCwd = resolvePredictedDispatchCwd({ explicitCwd: resumeCwd, agentCwd: agent.cwd });
      if (predictedResumeCwd !== null && predictedResumeCwd.path && predictedResumeCwd.path !== agent.cwd) {
        agent = { ...agent, cwd: predictedResumeCwd.path };
      }
    }
    // 同一 run 重放时的参考文件：从 run.started.inputs 取回并按同一套规则重验（缺失 / 校验不过在认领前拒）。
    const resumeInputsSourceRoot = runStarted.inputs !== undefined ? resolveSourceTopOrNull(agent.cwd) : null;
    const resumeInputFiles = validatePersistedDispatchInputs(runStarted.inputs, {
      sourceRoot: resumeInputsSourceRoot,
      readOnly: resumeReadOnlyDeclared,
    });
    // R10-C C-1: rebuild the per-dispatch model override from run.started — the
    // SAME authoritative source the delivery context above is rebuilt from.
    // run.started.modelOverride is the durable fact that THIS dispatch carried
    // --model; resume re-reading the registry alone would run the back half of
    // the run on the registry model with no model-switch fact anywhere in the
    // transcript. Same
    // synthesis and shape gate as start: present-and-valid → only .id is
    // replaced (every sibling field survives); present-but-INVALID (a corrupt
    // or tampered persisted fact) → fail closed: return null exactly like a
    // malformed delivery context — never spawn a model the transcript does not
    // license. Absent → the registry model, byte-compatible with the old face.
    const resumeModelOverride = runStarted.modelOverride;
    if (resumeModelOverride !== null && resumeModelOverride !== undefined) {
      if (!isValidModelOverride(resumeModelOverride)) return null;
      agent = { ...agent, model: { ...(agent.model ?? {}), id: resumeModelOverride } };
    }
    // R11-1: rebuild the per-dispatch reasoning effort override from the SAME
    // run.started authority (the R10-C C-1 precedent, one fact later). Without
    // this, a resumed run dispatched with --reasoning would silently
    // run the back half on the registry effort with no override fact anywhere
    // in the transcript — the exact R10-C C-1 accident class. Same synthesis
    // and shape gate as start: present-and-in-the-closed-set → only `.effort`
    // is replaced; present-but-INVALID (a corrupt/tampered persisted fact) →
    // fail closed: return null, zero re-spawns. Absent → the registry
    // reasoning, byte-compatible with the old face.
    const resumeReasoningOverride = runStarted.reasoningOverride;
    if (resumeReasoningOverride !== null && resumeReasoningOverride !== undefined) {
      if (!isValidReasoningOverride(resumeReasoningOverride)) return null;
      agent = { ...agent, reasoning: { ...(agent.reasoning ?? {}), effort: resumeReasoningOverride } };
    }

    // b158a（续修与恢复条款；修复一文案收口）：恢复时当前**生效配置**的四轴
    // 必须与该运行 run.started 记下的一致——不一致按具名原因拒绝恢复，不用新
    // 配置跑后半程（恢复轮换模型/换 backend 的静默漂移面）。检查无条件
    // 执行：停用合并时比的是条目自带的四轴（自包含注册表同样不许漂移）；带
    // override 的运行，override 重建已把记录的轴盖回当前 agent，其余轴仍比对。
    // 两种拒因分开：①run.started 没有记录 reasoning（老转录无证据——缺证据
    // 不猜当时的 effort）；②四轴确实变了。只列轴名，不列值（值是配置来源的
    // 自由文本）；比对用 dispatchResolution 的 axesEqual（null 归一）。
    {
      const recordedAxes = agentAxes({
        backend: runStarted.backend,
        model: runStarted.model,
        reasoning: runStarted.reasoning,
      });
      const currentAxes = agentAxes(agent);
      const differingAxes = ["backend", "modelId", "providerID", "effort"]
        .filter((axis) => recordedAxes[axis] !== currentAxes[axis]);
      if (differingAxes.length > 0) {
        const reasoningNotRecorded = differingAxes.length === 1
          && differingAxes[0] === "effort"
          && (runStarted.reasoning === undefined || runStarted.reasoning === null)
          && currentAxes.effort !== null;
        throw new Error(
          reasoningNotRecorded
            ? "resume_refused (reasoning_not_recorded): run.started did not record this run's "
              + "reasoning.effort (pre-recording transcript) while the current effective "
              + "configuration declares one — WAO does not guess the recorded effort; "
              + "start a new run instead of resuming"
            : "resume_refused (worker_configuration_changed): the current effective "
              + "configuration's lane axes differ from what run.started recorded for this run "
              + "(differing axes: " + differingAxes.join("/") + ") — the back half must not run on a "
              + "new configuration; restore the recorded axes or start a new run instead",
        );
      }
    }

    // M11-5 Package A2：获取 backend 一次，前置到角色合同决策前——决策由
    // backend 能力（supportsRoleContract）驱动，不认识 runtime 名称。该 backend
    // 实例在下方 spawn/attach 复用。
    const backend = this.backendFor(agent);
    // 第 165 批（TD-394）：resume 恢复在途纠偏通道。首事件说这条运行有通道、
    // 当前后端却不再声明能力时 fail-closed——不起进程、不改转录，绝不让
    // run_correct 受理没人消费的请求。
    const resumeCorrectable = submittedCorrectable && backend.supportsInFlightCorrection === true;
    if (submittedCorrectable && !resumeCorrectable) {
      throw new Error(
        "resume_refused (correctable_channel_unavailable): this run was dispatched with an in-flight "
        + "correction channel, but the selected backend no longer declares supportsInFlightCorrection — "
        + "a resumed run could not consume run_correct requests. Start a new run.",
      );
    }

    // M11-9 CTO closeout: validate backend policy BEFORE any transcript append
    // or spawn on the resume path (same as start). FAIL-CLOSED only when a
    // structured policy is present. R10-C: the rebuilt override (C-1) rides the
    // same hint-appending wrapper as start, so a resumed run whose
    // inherited model cannot be expressed gets the --model-naming sentence too.
    // R11-1: the rebuilt reasoning override rides the same wrapper with its own
    // shape (a resumed --reasoning dispatch gets the --reasoning-naming one).
    const resumeHasPolicy = agent.model || agent.reasoning;
    if (resumeHasPolicy) {
      if (typeof backend.validateAgentPolicy !== "function") {
        throw new Error("backend does not implement validateAgentPolicy — cannot confirm it can express the configured policy");
      }
      validateAgentPolicyWithOverrideHint(backend, agent, {
        modelOverride: resumeModelOverride,
        reasoningOverride: resumeReasoningOverride,
      });
    }

    // M11-5（TD-89 修复）：resume 也必须重新经过同一角色合同加载器，不得静默
    // 漏掉。与 start 路径同一 SSOT（roleContract.js），同一 fail-closed 边界。
    // 路径解析同样由 loadRoleContract 内部相对 WAO 安装根处理（不依赖 cwd）。
    // Package A2：不支持角色注入的 backend 配了 systemPrompt 必须显式抛错
    // （不再静默 return null）——resume 不能假装成功然后丢掉角色。错误是固定
    // 安全形状。这里在 spawn/attach 前拒绝，spawn 计数为 0、transcript 字节不变。
    // Package C2 严格性：只有 supportsRoleContract === true 才允许（truthy 非-true 拒绝）。
    //
    // 0045 §1.3 角色钉住：**钉优先**——run.started 带 rolePin 的 run，从钉住
    // 路径加载并校验 sha256，**不看当前注册表**（防派发后改配置静默换身份；
    // 当前注册表 systemPrompt 已 unset 的钉住 run 也照常加载——防静默丢角色）。
    // 正文漂移（文件被改）→ 具名 fail-closed（role_contract_drift，零 respawn、
    // transcript 字节不变）。无钉（legacy 档案）→ 原行为逐字保留（从当前注册表
    // 读；切换批的遗留五态再收紧）。
    let resumeRoleSource = undefined;
    let resumeIdentityHeaderInput = undefined;
    const resumeRolePin = runStarted?.rolePin;
    if (resumeRolePin && typeof resumeRolePin === "object"
      && typeof resumeRolePin.systemPrompt === "string"
      && typeof resumeRolePin.sha256 === "string") {
      if (backend.supportsRoleContract !== true) {
        throw new Error(
          `Agent ${transcript.context.agentId}: the pinned role contract requires role contract injection, ` +
          `but the selected backend does not support it. ` +
          `Remove systemPrompt from this agent, or switch to a backend that declares supportsRoleContract.`
        );
      }
      const pinnedRaw = loadRoleContract(resumeRolePin.systemPrompt);
      if (roleContractSha256(pinnedRaw) !== resumeRolePin.sha256) {
        throw new Error(
          `role_contract_drift: the role contract pinned at dispatch (${resumeRolePin.systemPrompt}) has changed (sha256 mismatch); ` +
          `refusing to resume with a different role identity. Restore the pinned file content or start a new run.`
        );
      }
      resumeRoleSource = pinnedRaw;
      // 0045 R4/W4d（TD-328 修复）：explicit 与 alias run 的身份头都从钉住值重建
      //（不经当前 lanes.json 重解析——车道改名/删除后头仍按派发时刻事实生成）；
      // 片段缺失或不过字母表=具名拒绝零 respawn（不许静默回退 agentId 头——worker
      // 中途被换自称）。legacy 档案无 resolvedFrom 注记，保持 agentId 头。
      if (runStarted.resolvedFrom === "explicit" || runStarted.resolvedFrom === "alias") {
        const pinnedLaneId = runStarted.laneId;
        const pinnedRoleId = runStarted.roleId;
        if (typeof pinnedLaneId !== "string" || typeof pinnedRoleId !== "string"
          || !ID_RE.test(pinnedLaneId) || !ID_RE.test(pinnedRoleId)) {
          throw new Error(
            `identity_pin_invalid: the parent run was dispatched via a lane+role resolution (explicit or alias), ` +
            `but the pinned laneId/roleId facts on run.started are missing or malformed; ` +
            `refusing to resume with an unverifiable identity. Start a new run.`
          );
        }
        resumeIdentityHeaderInput = { laneId: pinnedLaneId, roleId: pinnedRoleId };
      }
    } else if (agent.systemPrompt) {
      if (backend.supportsRoleContract !== true) {
        throw new Error(
          `Agent ${transcript.context.agentId}: systemPrompt is configured but the selected backend does not support role contract injection. ` +
          `Remove systemPrompt from this agent, or switch to a backend that declares supportsRoleContract.`
        );
      }
      resumeRoleSource = loadRoleContract(agent.systemPrompt);
    }
    // 单点组装（WQ-GRN-07：composeRoleContractWithIdentity 全仓恰 start+resume
    // 两处调用——钉优先与 legacy 两分支只决定"源"，不复制组装点）。let：
    // 下方交付续跑块会把交付执行合同前置重组（M11-8C Gap A）。
    let resumeRoleContract = resumeRoleSource === undefined ? undefined
      : composeRoleContractWithIdentity({
        roleContract: resumeRoleSource,
        agentId: transcript.context.agentId,
        ...(resumeIdentityHeaderInput ? { identity: resumeIdentityHeaderInput } : {}),
      });

    // M11-8C closeout (Gap A): a DELIVERY run that resumes MUST re-inject the
    // control-plane-owned Delivery Execution Contract — the same contract the
    // start path injects. Production RED: the resume path previously omitted it,
    // so a resumed delivery worker could self-commit again and reproduce the
    // base_commit_mismatch incident. The contract is composed AHEAD of any role
    // contract and carried via task.roleContract (each backend injects once).
    // An unsupported backend fails closed here, BEFORE any append/spawn
    // (transcript bytes unchanged) — delivery resume cannot proceed without a
    // way to deliver the no-commit contract.
    //
    // M12-14 Package 1: the contract is composed FROM the persisted
    // deliveryContext.allowedPaths — the exact list the control plane froze at
    // start. start and resume therefore deliver the byte-identical work-order
    // SSOT; a resumed worker sees the same authorized scope it started with.
    const resumeGenerationTask = isGenerationTaskType(inheritableOwnerTaskType(runStarted));
    if (deliveryContext) {
      if (backend.supportsRoleContract !== true) {
        throw new Error(
          `Agent ${transcript.context.agentId}: delivery resume requires role contract injection (to deliver the delivery execution contract), ` +
          `but the selected backend does not support it. ` +
          `Switch to a backend that declares supportsRoleContract.`
        );
      }
      resumeRoleContract = composeDeliveryRoleContract({
        roleContract: resumeRoleContract,
        allowedPaths: deliveryContext.allowedPaths,
        // TD-357: same backend-declared supplement as the start path, re-derived
        // from the selected backend so a resumed run sees the same contract.
        backendSupplement: backend.deliveryContractSupplement,
        generation: resumeGenerationTask,
      });
    }

    // 只读 resume 重新前置控制面只读执行合同（M11-8C Gap A 的只读同款）：事实
    // 源=上方绑定的 run.read_only_declared；start 与 resume 交付同一份正文、
    // 同一拼法、恰一次。后端不能承载角色注入 → 与交付 resume 同形状 fail
    // closed——零 respawn、transcript 字节不变。
    if (resumeReadOnlyDeclared) {
      if (backend.supportsRoleContract !== true) {
        throw new Error(
          `Agent ${transcript.context.agentId}: read-only resume requires role contract injection (to deliver the read-only execution contract), ` +
          `but the selected backend does not support it. ` +
          `Switch to a backend that declares supportsRoleContract.`
        );
      }
      const readOnlyContract = composeReadOnlyExecutionContract({ generation: resumeGenerationTask });
      resumeRoleContract = resumeRoleContract
        ? `${readOnlyContract}\n\n---\n\n${resumeRoleContract}`
        : readOnlyContract;
      if (resumeInputFiles.length > 0) {
        resumeRoleContract = `${resumeRoleContract}\n\n---\n\n${composeDispatchInputsNote(resumeInputFiles)}`;
      }
    }

    // M11-7 (CTO closeout): credential availability check on resume too — same
    // SSOT as start/dispatchRun/preflight workers. Missing REQUIRED credential →
    // throw (spawn count 0, transcript bytes unchanged). Resolved values are
    // passed to the resume spawn for the worker child env + redactor.
    const resumeReadiness = await assessWorkerReadiness({
      agent, resolver: createEnvResolver(this.userEnvReader), names: inheritedEnvNames(agent),
    });
    if (resumeReadiness.credentialAvailability === "missing") {
      throw new Error(
        `Agent ${transcript.context.agentId}: missing required credential env: ${resumeReadiness.missingCredentialEnvNames.join(", ")}.`,
      );
    }
    const resumeResolvedCredentials = resumeReadiness.resolvedEnv;

    // TD-103 Phase 3A: restore scorecardRules ONLY for delivery runs, from the
    // exact snapshot persisted inside delivery metadata in run.started.
    // Non-delivery resume keeps the 9e25c5c baseline behavior: scorecardRules=null.
    // (A general resume-scorecard fix is a separate concern, not in Phase 3A scope.)
    let resumeScorecardRules = null;
    if (deliveryContext && runStarted.scorecardConfigured) {
      if (!runStarted.delivery?.scorecardRules || typeof runStarted.delivery.scorecardRules !== "object") {
        // Delivery run with scorecard configured but snapshot missing → fail closed.
        return null;
      }
      resumeScorecardRules = runStarted.delivery.scorecardRules;
    }

    // Resume replays the persisted prompt into a fresh process or session.
    // Production backends declare replayByRespawn explicitly; the capability
    // fallback keeps the contract for injected/test backends that can spawn but
    // expose no streamEvents. Provider-neutral: no runtime-name branch.
    if (backend.replayByRespawn === true || typeof backend.streamEvents !== "function") {
      // TD-54：prompt.sent 可能写两条，取最后一条（两条都有 .prompt，无差别）。
      // R13-C：读取带 runId 绑定——尾部追加的外 run 伪造 prompt.sent 不得被
      // 原样重放进新进程（auditor 探针实证修复前会被 RESPAWN）。
      const promptEvent = findLatestBound(events, "prompt.sent", runId);
      if (!promptEvent?.prompt) return null;
      const originalSessionId = session.backendSessionId;
      // 第 157 批（TD-386）：resume 重放同一份任务正文，验证清单按本 run 持久化的交付
      // 事实重新组装（同一个函数；无交付/无验证命令 → 正文逐字节不变）。prompt.sent
      // 里仍只有 Lead 的原始正文，这一块不落盘。
      const resumeTaskPrompt = composeTaskPromptWithDeliveryVerification(
        promptEvent.prompt,
        resumeDeliveryPrepared?.verification,
      );
      // 本轮实际执行目录：只读 ephemeral / 只读 persistent 轮 = run.started 记下的
      // 隔离克隆（replay spawn 的 agent.cwd 覆写）；其余沿 agent.cwd（交付轮已在
      // getAgent 时用 worktree path，普通轮 = run.started.cwd）。先算出它，存在性
      // 检查与 backend 调用（preflight/spawn）都用同一个 spawnAgent 的值。
      const resumeCwdOverride = ephemeralWorktree ?? readOnlyWorktree;
      const spawnAgent = resumeCwdOverride ? { ...agent, cwd: resumeCwdOverride } : agent;
      // R7-C (C-5): same capability-gated cwd existence assert as start (layer
      // 2) — the replay re-spawn is a LOCAL OS spawn with cwd: spawnAgent.cwd
      // (read-only runs: the run.started worktreePath clone even when the source
      // checkout is gone; ordinary runs: the run.started.cwd merged via getAgent;
      // delivery runs: the worktree path, which proveLinkedWorktree above already
      // proved exists). Without this, a non-delivery run whose cwd was deleted
      // between start and resume re-spawned into the misleading
      // executable-ENOENT face the R7-AB fix closed at start. Runs BEFORE any
      // append/spawn (transcript bytes unchanged on refusal); a backend that
      // declares it requires an existing cwd (kimi-web's serve workspace
      // directory) is covered by the same gate.
      if (backendRequiresExistingDispatchCwd(backend)) {
        assertExistingDispatchCwd({ explicitCwd: undefined, agentCwd: spawnAgent.cwd });
      }
      // M12-14 Package 1: preflight the re-spawn BEFORE any append/spawn, mirroring
      // start. The persisted prompt + re-composed roleContract (carrying the
      // delivery contract + scope block) feed the SAME compileInvocation budget
      // check spawn runs; an overflow fails fixed-safe here — no run.rerun append,
      // no spawn. Same determinism assumption as start's preflight (best-effort
      // early gate, not a byte-identity guarantee); spawn rechecks authoritatively.
      if (typeof backend.preflightInvocation === "function") {
        await backend.preflightInvocation(spawnAgent, {
          prompt: resumeTaskPrompt,
          roleContract: resumeRoleContract,
          ...(deliveryContext ? { deliveryMode: true } : {}),
          // 第 165 批（TD-394）：与真实 spawn 同一形状（claude-code 因此多出
          // --input-format stream-json），预算预检才看到真实的命令行。
          ...(resumeCorrectable ? { correctable: true } : {}),
        });
      }
      // TD-377：起进程之前原子认领（expectedLastSeq = 读取快照的最后 seq）。
      // 已知局限：同一 run 重放时，参考文件在认领之前就拷进了私有克隆；认领被拒时克隆里多了参考文件，不影响源仓库与权限。
      if (resumeInputFiles.length > 0 && resumeCwdOverride) {
        copyDispatchInputsIntoClone({
          sourceRoot: resumeInputsSourceRoot,
          clonePath: resumeCwdOverride,
          rels: resumeInputFiles,
        });
      }
      // 认领被拒 = 具名冲突：读与认领之间转录长过（observed_seq_changed），或
      // 本 run 已有终态（terminal）。两种都不起进程、只 dispose，抛
      // ResumeClaimConflictError；拒绝审计由 transitionState 照常落盘。旧实现把
      // 转移放在 spawn 之后且不检查结果——会出现"活着的新 worker + 已终态的运行"。
      // 终态判定恒绑定本 run（transcript.js 的 eventsBoundToRun 谓词，无选项）：
      // 外 run 伪造的终态尾条不得把合法续接挡成冲突（TD-128 R18-RES-2 的绑定纪律）。
      const claim = await transcript.transitionState(state, "submitted", STATE_CHANGE_REASON.resume_claimed, {
        expectedLastSeq: seqAtRead,
      });
      if (!claim.accepted) {
        try { await backend.dispose?.(); } catch { /* best-effort：不掩盖冲突 */ }
        // 拒绝原因归并到本错误的闭集：锁内已是终态（不论 rejection 是
        // first_terminal_wins，还是新落终态同时撞上 expectedLastSeq）→ terminal；
        // 否则是转录在证明之后长过（普通事件）→ observed_seq_changed。
        const conflictReason = claim.rejection?.reason === "observed_seq_changed"
          && !TERMINAL_STATES.includes(claim.state)
          ? "observed_seq_changed"
          : "terminal";
        throw new ResumeClaimConflictError(conflictReason, { runId });
      }
      // 重新 spawn 新进程
      // TD-223：spawn 失败（ENOENT 等）时 backend 已创建的临时文件工件（native
      // OAuth 隔离目录在 super.spawn 之前落盘）就地 dispose——resume 路径此时还没
      // 有 Run/cleanupFn 兜底，不回收即泄漏。
      // TD-262（0063）：ephemeral 轮的执行 cwd=隔离树——spawnAgent 只覆写 cwd，
      // Run 收到的 agent 保持源仓解析（分支回收的 git 操作落在源仓）。
      // 只读 persistent 树（复用轮）同款：执行 cwd=run.started 记下的那棵树。
      // TD-441：只读轮的执行树是隔离树时，源仓根按 run.started 记下的源工作区（agent.cwd
      // 已按 run.started 归一）重新解析成 Git 顶层——派发 cwd 是子目录时这里也得到根。
      // 链接工作树不带这个键也没有影响——backend 只在目录形 `.git`（私有克隆）上用它。
      const resumeCloneSourceRoot = resumeCwdOverride ? resolveSourceTopOrNull(agent.cwd) : null;
      let newResult;
      try {
        newResult = await backend.spawn(spawnAgent, {
          prompt: resumeTaskPrompt,
          roleContract: resumeRoleContract,
          resolvedCredentials: resumeResolvedCredentials,
          ...(deliveryContext ? { deliveryMode: true } : {}),
          // 第 165 批（TD-394）：从首事件恢复的在途纠偏通道——spawn 带同一事实，
          // 重建的 Run 继续消费纠偏队列。
          ...(resumeCorrectable ? { correctable: true } : {}),
          ...(resumeCloneSourceRoot !== null ? { cloneSourceRoot: resumeCloneSourceRoot } : {}),
        });
      } catch (error) {
        try { await backend.dispose?.(); } catch { /* best-effort：不掩盖原错误 */ }
        throw error;
      }
      // TD-377：spawn 之后到 Run 建好之间没有可接受失败的分支。run.rerun 用
      // "未终态才写"的原子追加：认领之后、rerun 之前有人写了终态（典型是 stop
      // 照旧 pid 认领了 aborted）→ 被拒。被拒或任何后续抛错都先清理新进程
      // （abort + 核验 + dispose，见 _abandonResumeSpawn）再抛。
      // 只读树 / ephemeral 树不在这里释放——留给 `wao worktree reclaim`：清理
      // 冲突不得删掉另一写入者可能仍引用的树（证据与所有权都在那边）。
      try {
        // 第 165 批（TD-394）：重放拿到的 handle 必须真的有在途纠偏通道——首事件
        // 与能力声明都在，但 handle 没实现 sendCorrection 时不能在"没人消费"的
        // 状态下把这次 resume 当成功：抛错走 _abandonResumeSpawn 清理新进程。
        if (resumeCorrectable && typeof newResult?.sendCorrection !== "function") {
          throw new Error(
            "resume_refused (correctable_channel_unavailable): the resumed backend handle exposes no "
            + "in-flight correction channel; run_correct requests would have no consumer. Start a new run.",
          );
        }
        const rerunAppend = await transcript.appendUnlessTerminal("run.rerun", {
          originalSessionId,
          newSessionId: newResult.backendSessionId,
          reason: "replay",
          // 重放换了进程：stop 的击杀目标随之更新（TD-265；见 runStop 的目标解析）。
          ...(Number.isInteger(newResult.hostPid) && newResult.hostPid > 0 ? { hostPid: newResult.hostPid } : {}),
        });
        if (!rerunAppend.accepted) {
          throw new ResumeClaimConflictError("rerun_rejected", { runId });
        }
        const run = new Run({
          runId,
          agentId: transcript.context.agentId,
          agent,
          backend,
          handle: newResult,
          transcript,
          result: newResult,
          config: this.config,
          onRemove: () => this.activeRuns.delete(runId),
          initialState: "submitted",
          // TD-223：resume 重建的 Run 此前不带 cleanup（resume 不建 worktree）——
          // 组合 dispose 包装，让重放 run 终态同样回收 backend 临时文件工件。
          cleanup: composeBackendDispose(null, backend),
          ...(deliveryContext ? { effectiveCwd: deliveryContext.worktreePath } : {}),
          // TD-262（0063）：ephemeral 只读轮的延迟释放恢复（终态停止确认后放树+
          // 零独有分支回收——与 start 路径同款语义）；决定 0102：私有克隆的形态
          // 与基点一并恢复。
          ...(ephemeralWorktree ? {
            deferredWorktreeRelease: ephemeralWorktree,
            effectiveCwd: ephemeralWorktree,
            ...(ephemeralCloneForm
              ? { deferredWorktreeForm: ephemeralCloneForm, deferredWorktreeBaseCommit: ephemeralCloneBaseCommit }
              : {}),
          } : {}),
          // 只读 persistent 树（复用轮）的执行位置=那棵树（无 deferred 释放在场）。
          ...(readOnlyWorktree && !ephemeralWorktree ? { effectiveCwd: readOnlyWorktree } : {}),
          // 只读声明是本 run 自己的持久化事实——重建的 Run 照实透传（此前漏传，
          // TD-150 豁免与合成事件序列在 resume 轮看不到声明）。
          readOnlyDeclared: resumeReadOnlyDeclared,
          // 第 165 批（TD-394）：首事件恢复的在途纠偏通道，重建的 Run 继续
          // drain 纠偏队列；没有它 run_correct 的请求会搁浅。
          correctable: resumeCorrectable,
          acknowledgesCorrections: backend.acknowledgesCorrections === true,
          scorecardRules: resumeScorecardRules,
          deliveryContext,
          packageDeliveryFn: this.packageDeliveryFn,
          verifyDeliveryFn: this.verifyDeliveryFn,
          runsRoot: dir,
          ...(isPersistableOwnerTaskType(runStarted.taskType) ? { taskType: runStarted.taskType } : {}),
          resolvedCredentials: resumeResolvedCredentials,
        });
        this.activeRuns.set(runId, run);
        this._ensureSigintHandler();
        return run;
      } catch (error) {
        const detail = error instanceof ResumeClaimConflictError ? error.reason : "post_spawn_error";
        await _abandonResumeSpawn({
          transcript,
          backend,
          newResult,
          detail,
          serveProbeDeadlineMs: this.resumeCleanupProbeDeadlineMs,
        });
        throw error;
      }
    }

    // WAO resumes by replay only. Every production backend gets there (kimi-web,
    // zcode and the process backends declare replayByRespawn; deepseek-acp has
    // no streamEvents), so only an injected backend that declares no replay but
    // exposes its own event stream reaches this line: refuse, never return silently.
    throw new Error(
      "resume: backend declares no replayByRespawn but exposes streamEvents; WAO resumes by replay only",
    );
  }

  async abort(runId, reason = STATE_CHANGE_REASON.user) {
    const run = this.activeRuns.get(runId);
    if (!run) return false;
    this.activeRuns.delete(runId);
    await run._abortInternal(reason);
    return true;
  }

  async _transition(transcript, from, to, reason) {
    // TD-99：走原子终态仲裁。accepted 才触发 friction hook；rejected 同步不触发。
    const result = await transcript.transitionState(from, to, reason);
    if (result.accepted) {
      // TD-92 debug mode：预生成失败（certification_gate/fire_forget_guard/spawn_error）也捕获 friction
      if (to === "failed" || to === "timed_out" || to === "aborted") {
        const ctx = transcript.context ?? {};
        _maybeWriteFrictionLogFromTranscript(transcript, ctx.runId, ctx.agentId, this.config).catch(() => {});
      }
    }
    return result;
  }
}

/**
 * TD-92：RunManager 层的 friction 捕获（预生成失败路径，无 Run 实例）。
 * 从 transcript 读 events + 调 writeFrictionLog。fire-and-forget，不阻塞。
 */
async function _maybeWriteFrictionLogFromTranscript(transcript, runId, agentId, config) {
  const events = await readTranscript(transcript.filePath);
  // TD-239 同族收口（opus 会审补充）：friction 目录跟随该 run 实际写转录的
  // 目录（与 _alertsLogPath 同锚），不再取 config.runDir——worker/override
  // 语境下 config.runDir 与转录目录可能分叉，friction 会写到 worktree 外。
  const frictionLogDir = frictionLogDirFromRunDir(dirname(transcript.filePath));
  await writeFrictionLog(runId ?? "unknown", agentId ?? "unknown", events, {
    frictionLogDir,
    debugMode: config.debugMode,
  });
}

/**
 * 解析隔离配置。优先级：isolate flag > agent.isolation > config default。
 * isolate flag: true=worktree(persistent), false=none
 * agent.isolation: "worktree" | "none" | { type, strategy }
 * 返回 { type: "worktree"|"none", strategy: "persistent"|"ephemeral" }
 */
function resolveIsolation(isolate, agentIsolation, defaultIsolation) {
  // flag 最高优先
  if (isolate === true) return { type: "worktree", strategy: "persistent" };
  if (isolate === false) return { type: "none", strategy: "persistent" };
  // agent 配置
  if (agentIsolation) {
    if (typeof agentIsolation === "string") {
      return { type: agentIsolation, strategy: "persistent" };
    }
    return {
      type: agentIsolation.type ?? "none",
      strategy: agentIsolation.strategy ?? "persistent",
    };
  }
  // config 默认
  return { type: defaultIsolation ?? "none", strategy: "persistent" };
}

/** 安全执行 cleanup，失败只记 transcript 不抛错 */
async function safeCleanup(cleanupFn, transcript) {
  try {
    await cleanupFn();
  } catch (error) {
    await transcript.append("run.cleanup_error", { phase: "spawn_fail", error: error.message });
  }
}

// TD-223（2026-10-07）：把 backend 自有文件工件回收（dispose——claude-code native
// OAuth 隔离目录，含凭据副本）组合进终态 cleanupFn。已有 cleanupFn（ephemeral
// worktree 删除）时包一层——worktree 清理抛错也必须 finally 执行 dispose；为 null
// （非 delivery run 恒 null，persistent by design）时直接以 dispose 包装设立——此前
// 这类 run 的临时目录在任何终态路径都不会被删除（TD-223 病灶：%TEMP% 堆积上千个）。
// dispose 由 ProcessBackend 基类声明（默认 no-op）；非进程式/测试假 backend 无此
// 方法时静默跳过（组合层永不因此抛错）。
// TD-221 Owner 裁定 B+小修（2026-10-07）：agent.args 的派发时刻留痕摘要。
// count + 规范化数组的 sha256 指纹 + --add-dir 的目录路径（暴露面事实，路径
// 本身进档案）；args 可含其他任意旗标/敏感值——只记指纹不记原值。两种
// --add-dir 形态（分离参数与 = 连写）都解析；指纹对两者是不同输入、各自如实。
export function summarizeAgentArgs(args) {
  const addDirs = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--add-dir" && typeof args[i + 1] === "string") addDirs.push(args[i + 1]);
    else if (typeof a === "string" && a.startsWith("--add-dir=")) addDirs.push(a.slice("--add-dir=".length));
  }
  return {
    count: args.length,
    sha256: createHash("sha256").update(JSON.stringify(args)).digest("hex"),
    ...(addDirs.length > 0 ? { addDirs } : {}),
  };
}

function composeBackendDispose(cleanupFn, backend) {
  const prev = cleanupFn ?? null;
  return async () => {
    try {
      if (prev) await prev();
    } finally {
      if (typeof backend?.dispose === "function") await backend.dispose();
    }
  };
}

/** TD-441：源仓根字段只在非空字符串时算数（其余一律当缺席）。 */
function nonEmptyStringOrNull(value) {
  return typeof value === "string" && value.length > 0 ? value : null;
}

/**
 * TD-441：源工作区 → 它的 Git 顶层（`rev-parse --show-toplevel`）。续接轮不落盘克隆的
 * 源仓根，这里按 run.started 记下的源工作区重新解析（派发 cwd 是仓库子目录时返回根）。
 * 解析不出（git 不可用 / 不是仓库）→ null：不带字段，backend 不授权、只记事实。
 */
function resolveSourceTopOrNull(cwd) {
  const dir = nonEmptyStringOrNull(cwd);
  if (dir === null) return null;
  try {
    const top = String(execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd: dir,
      encoding: "utf8",
      env: gitChildEnv(),
      stdio: ["pipe", "pipe", "ignore"],
      windowsHide: true,
    })).trim();
    return top.length > 0 ? resolve(top) : null;
  } catch {
    return null;
  }
}

/**
 * TD-103 Phase 3A: reconstruct delivery context from run.started transcript event.
 * Returns null if no delivery was configured, or if required fields are missing.
 * Full validation (mode/allowedPaths/verification) is done by prepareDeliveryRequest
 * after reconstruction. This function only checks structural presence.
 * @param {object} runStarted — run.started event
 * @param {string} runId
 * @returns {object|null} delivery context or null
 */
function _reconstructDeliveryContext(runStarted, runId) {
  if (!runStarted?.delivery) return null;
  const d = runStarted.delivery;
  if (!d.mode || !d.baseCommit || !Array.isArray(d.allowedPaths)) return null;
  if (!runStarted.worktreePath) return null;
  const hasCommands = Array.isArray(d.verificationCommands) && d.verificationCommands.length > 0;
  const hasReason = typeof d.verificationUnavailableReason === "string" && d.verificationUnavailableReason.length > 0;
  if (!hasCommands && !hasReason) return null;
  // M12-6 (FR-05): reconstruct optional setup commands if persisted.
  const hasSetup = Array.isArray(d.verificationSetupCommands) && d.verificationSetupCommands.length > 0;
  // M12-13: reconstruct the persisted per-command execution budget if present.
  // hasOwnProperty distinguishes ABSENT from PRESENT-BUT-MALFORMED: an invalid
  // persisted value IS forwarded, so prepareDeliveryRequest revalidation rejects
  // it and resume refuses (null) — never silently defaults a corrupt value.
  const hasTimeout = Object.prototype.hasOwnProperty.call(d, "verificationTimeoutMs");
  return {
    mode: d.mode,
    runId,
    worktreePath: runStarted.worktreePath,
    baseCommit: d.baseCommit,
    allowedPaths: [...d.allowedPaths],
    isolation: { type: "worktree", strategy: "persistent" },
    ...(hasCommands
      ? { verificationCommands: [...d.verificationCommands] }
      : { verificationUnavailableReason: d.verificationUnavailableReason }),
    ...(hasSetup ? { verificationSetupCommands: [...d.verificationSetupCommands] } : {}),
    ...(hasTimeout ? { verificationTimeoutMs: d.verificationTimeoutMs } : {}),
  };
}


/**
 * 解析 scorecard rules（M6-6 + M8-1 默认 warn）。优先级：
 *   显式 options.scorecard > agent.scorecard > scorecardMode 决定的默认 > null
 *
 * M8-1：未传显式 rules 时，按 scorecardMode 决定默认行为（把"防伪完成"从 opt-in 升级为默认）：
 *   - "warn"（默认）：返回 { requireEvidence:true, mode:"warn" } —— 不阻塞完成，只记留痕
 *   - "hard"：返回 { requireEvidence:true, mode:"hard" } —— 无证据 → failed（升级硬闸）
 *   - "off"：返回 null —— 完全关闭（恢复旧 opt-in 行为，向后兼容）
 * 显式 scorecard 不受默认影响（显式优先）。
 *
 * null 表示不开启 scorecard（无 rules = 当前行为不变）。
 * @returns {object|null} rules 对象，或 null（不门控）
 */
function resolveScorecardRules(optionsScorecard, agentScorecard, scorecardMode = "warn") {
  if (optionsScorecard) return optionsScorecard.rules ?? {};
  if (agentScorecard) return agentScorecard.rules ?? {};
  // M8-1：无显式 rules 时按 scorecardMode 决定默认。off = 完全关闭（向后兼容）。
  if (scorecardMode === "off") return null;
  const mode = scorecardMode === "hard" ? "hard" : "warn"; // 默认 + 未知值都降级为 warn
  return { requireEvidence: true, mode };
}
