// src/run/run.js
//
// TD-410（第 232 批）：单个运行的句柄类 Run——事件消费与状态转移（_waitForCompletion/
// _transition）、交付打包与验证（_finalizeDelivery/_verifyDeliveryResult）、终态清理
// 与只服务它的顶层辅助（MAX_PENDING_DELIVERY_WRITE_INTENTS、isConfirmableToolCallId、
// _loserResult、_sanitizeDeliveryMessage、_maybeWriteFrictionLog、
// EVIDENCE_AUDIT_CHECK_NAMES、_auditEvidenceOnFailure）。从 src/runManager.js 原样拆出
// （纯搬迁，行为不变；类体内仅三处相对动态 import 路径随目录调整）；runManager.js 经
// import 使用 Run 并经 export … from 转出，导出面不变。

import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { TERMINAL_STATES, STATE_CHANGE_REASON, readTranscript, findState, projectCorrections, isGenerationTaskType, isWorkerQuestionTerminal } from "../transcript.js";
import {
  removeWorktree, removeWorktreeNoForce, removeReadOnlyClone,
  recycleRunBranch, probeReadOnlyClone, terminalWorktreeVerdict,
} from "../isolation.js";
import {
  OBSERVED_FS_ERROR_CODE_RE, classifyReportedWriteContainment,
  classifyReportedWriteIntentContainment, readIsolationDestinationRoots,
  describeIsolationOutsideWrite, isTd372RelaxableConfirmation,
  isDirectParentContainedMissingWrite,
} from "./isolationContainment.js";
import { checkScorecard } from "../scorecard.js";
import { raiseAlert } from "../alerts.js";
import { writeFrictionLog, frictionLogDirFromRunDir } from "../frictionLog.js";
import { assessRunEvidence } from "../runEvidenceAssessment.js";
import { createSecretRedactor } from "../secretRedaction.js";
import { DeliveryError, inspectDelivery, packageDelivery as defaultPackageDelivery } from "../delivery.js";
import { classifyDeliveryError } from "../deliveryErrorClass.js";
import { verifyDelivery as defaultVerifyDelivery, createCallerGate } from "../deliveryVerification.js";
import { declaredScopeExpansion, declaredWorkerQuestion, WORKER_DECLARED_SCOPE_EXPANSION } from "../application/roleContract.js";
import { PROVIDER_SESSION_BOUND_EVENT } from "../application/sessionReuse.js";
import { WRITE_INTENT_CORRELATION_STATUS, DONE_MARKERS, modelRequestEvent } from "../runEvent.js";
import { ISOLATION_VIOLATION_REASONS, ISOLATION_PHYSICAL_ERROR_CODES, ISOLATION_DESTINATIONS, isolationDisplayPath } from "../diagnosis.js";
import { holdAwake } from "../keepAwake.js";
import {
  normalizeUsageScope,
  normalizeFirstRequest,
  normalizeOutputIncludesReasoning,
} from "../metrics.js";
import { worktreeOccupiedByOtherRuns, disposeReadOnlyClone } from "./worktreeOccupancy.js";
import { collectRunOutputs, readRunOutputs } from "./runOutputs.js";

const MAX_PENDING_DELIVERY_WRITE_INTENTS = 256;

function isConfirmableToolCallId(value) {
  return typeof value === "string"
    && value.trim().length > 0
    && value !== "unknown";
}

/**
 * 第 312 批：预算闸门的逻辑用量（未乘 multiplier）。outputIncludesReasoning=true 时
 * 上游 output 已含思考，不再加 reasoning；false 加；"unknown"（宁多算）加。
 */
export function budgetTokensUsed(tokens, outputIncludesReasoning = "unknown") {
  const t = tokens && typeof tokens === "object" ? tokens : {};
  const outputIncludes = normalizeOutputIncludesReasoning(outputIncludesReasoning);
  return (t.input ?? 0) + (t.output ?? 0)
    + (outputIncludes === true ? 0 : (t.reasoning ?? 0));
}

/**
 * Run 是单个运行的句柄。M1 起通过消费 handle.events 流驱动状态机。
 */
export class Run {
  constructor({
    runId,
    agentId,
    agent,
    backend,
    handle,
    transcript,
    result,
    config,
    onRemove,
    initialState = "submitted",
    cleanup = null,
    effectiveCwd = null,
    scorecardRules = null,
    deliveryContext = null,
    packageDeliveryFn = defaultPackageDelivery,
    verifyDeliveryFn = defaultVerifyDelivery,
    correctable = false,
    // 第 165 批（TD-394）：后端会用回显确认每条 stdin user 消息（claude-code 的
    // --replay-user-messages）。只有它才改变 done 的收口判定；kimi-web 等后端在
    // 后端内部结算完才给 done，保持第一个 done 收口。
    acknowledgesCorrections = false,
    readOnlyDeclared = false,
    deferredWorktreeRelease = null,
    deferredWorktreeForm = null,
    deferredWorktreeBaseCommit = null,
    removeWorktreeForRelease = removeWorktree,
    removeWorktreeForTerminalRelease = removeWorktreeNoForce,
    recycleBranchForRelease = recycleRunBranch,
    removeReadOnlyCloneForRelease = removeReadOnlyClone,
    probeReadOnlyCloneForRelease = probeReadOnlyClone,
    sessionReuse = null,
    runsRoot = null,
    isolationRootsFn = readIsolationDestinationRoots,
    containmentDeps = null,
    taskType = null,
    outputsBaseline = null,
    resolvedCredentials = null,
  }) {
    this.runId = runId;
    this.agentId = agentId;
    this.agent = agent;
    this.backend = backend;
    this.handle = handle;
    this.transcript = transcript;
    this._redact = typeof handle.redact === "function"
      ? (value) => handle.redact(value)
      : (typeof transcript.redact === "function"
        ? (value) => transcript.redact(value)
        : createSecretRedactor().redact);
    this.result = result;
    // provider 会话复用路由（null = 非复用 run，字节兼容）。
    this.sessionReuse = sessionReuse;
    // TD188（2026-09-27）：运行期 native id 绑定事实（第 165 批起运行中先写
    // run.provider_session_bound；流结束兜底沿用旧形状：delivery 写 bound，非
    // delivery 写 session.created）本 Run 至多写一次的防重标志（同 Run 的并发
    // waitForCompletion 等待者不会重复落盘）。
    this._providerSessionFactWritten = false;
    this.config = config;
    this.onRemove = onRemove;
    this.state = initialState;
    this._aborted = false;
    this._removed = false;
    // ADR-0030（TD-151）：等待窗到期事实的内存镜像。到期只置 true（供 CLI/runner
    // 结果投影），不改变终态语义——timed_out 不再由定时器产生，监督继续到自然终态。
    this.observationDeadlineReached = false;
    this._observationDeadlineWrite = null;
    this._cleanup = cleanup;
    this._cleaned = false;
    // 会话兜底 abort 标志（事故修复 2026-06-17）：HTTP 类 backend 的 serve session
    // 在 run 结束后可能继续生成。对无限多轮模型（DeepSeek-v4-flash）是 quota 黑洞。
    // _runCleanup 必须兜底调一次 handle.abort，此 flag 保证只调一次（user-abort 路径
    // 已通过 _abortInternal 调过，不重复）。注意：这只证明已发送 abort，不证明后台静默。
    this._sessionKilled = false;
    // TD-250（A1，决定 0056）：上游会话卫生的单发防重标志——_runCleanup 可能被
    // 多条终态路径重复进入，release 恰好评估一次（与 _sessionKilled 同款纪律）。
    this._upstreamSessionReleased = false;
    // TD-251 W1a（决定 0057）：readOnly ephemeral 树的延迟释放路径 + 单发防重
    // 标志 + 停止确认旗（_verifyStopQuietIfCapable 写 run.stop_verified 时置真）。
    this.deferredWorktreeRelease = typeof deferredWorktreeRelease === "string" && deferredWorktreeRelease.length > 0
      ? deferredWorktreeRelease : null;
    // 决定 0102：私有克隆形态与冻结基点（随 deferredWorktreeRelease 一起从
    // run.started 恢复；没有 worktreeForm 的旧转录 = 链接树，恒 null 走原路径）。
    this.deferredWorktreeForm = deferredWorktreeForm === "private_clone" ? "private_clone" : null;
    this.deferredWorktreeBaseCommit = typeof deferredWorktreeBaseCommit === "string" && deferredWorktreeBaseCommit.length > 0
      ? deferredWorktreeBaseCommit : null;
    this._deferredWorktreeHandled = false;
    this._stopQuietConfirmed = false;
    // 删除原语可注入（still_present 违约钉的测试缝）；默认真 isolation.removeWorktree。
    this.removeWorktreeForRelease = typeof removeWorktreeForRelease === "function"
      ? removeWorktreeForRelease : removeWorktree;
    // 终态零丢失自动回收臂的同款测试缝；默认真 isolation.removeWorktreeNoForce
    // （无 force、无 rmSync 兜底——与 W1a 的删除原语刻意不同）。
    this.removeWorktreeForTerminalRelease = typeof removeWorktreeForTerminalRelease === "function"
      ? removeWorktreeForTerminalRelease : removeWorktreeNoForce;
    // 终态自动回收的单发防重标志（_runCleanup 多路径进入同款纪律）。
    this._terminalWorktreeHandled = false;
    // TD-260（决定 0062 丙′）：分支回收原语同款测试缝；默认真 isolation.recycleRunBranch。
    this.recycleBranchForRelease = typeof recycleBranchForRelease === "function"
      ? recycleBranchForRelease : recycleRunBranch;
    // 决定 0102：私有克隆的处置原语同款测试缝（probe/remove 两个，缺省真实现）。
    this.removeReadOnlyCloneForRelease = typeof removeReadOnlyCloneForRelease === "function"
      ? removeReadOnlyCloneForRelease : removeReadOnlyClone;
    this.probeReadOnlyCloneForRelease = typeof probeReadOnlyCloneForRelease === "function"
      ? probeReadOnlyCloneForRelease : probeReadOnlyClone;
    // 终态自动回收"不在使用中"门的运行存储根（runs/）。RunManager 的三个构造
    // 点都传（start 前台/fire-forget 与 resume 同一 config.runDir 解析）；
    // 缺席（测试直接构造 Run 等）→ 占用扫描判不了 → 按占用保留（fail-closed）。
    this.runsRoot = typeof runsRoot === "string" && runsRoot.length > 0 ? runsRoot : null;
    this.effectiveCwd = effectiveCwd ?? agent.cwd;
    // TD-373: destination-roots reader seam. Production reads git worktree
    // list + os.tmpdir()/os.homedir(); tests can inject a throwing reader to
    // prove a destination-classification failure only degrades to "other".
    this.isolationRootsFn = typeof isolationRootsFn === "function"
      ? isolationRootsFn : readIsolationDestinationRoots;
    // TD-372 review fix: test seam for the containment classifiers' filesystem
    // readers (realpath/lstat/sleep). Production leaves this null.
    this.containmentDeps = containmentDeps && typeof containmentDeps === "object"
      ? containmentDeps : null;
    this.scorecardRules = scorecardRules;
    // TD-150 批A（T2）：--read-only 声明的活路径透传。声明此前只落 transcript
    // （run.read_only_declared），scorecard 的合成事件序列里没有该事实 → TD-145
    // 豁免在真实执行路径上永远不生效。resume 重建的 Run 从本 run 绑定的
    // run.read_only_declared 重建同一事实（readOnly 与 delivery 在 start() 互斥
    // 硬拒，resume 路径上 scorecardRules 恒 null，豁免无从谈起——事实照实透传，
    // 不影响任何门）。
    this.readOnlyDeclared = readOnlyDeclared === true;
    // TD-103 Phase 3A: delivery context for packaging after completion.
    this.deliveryContext = deliveryContext;
    this._packageDeliveryFn = packageDeliveryFn;
    this._verifyDeliveryFn = verifyDeliveryFn;
    // M12-16: correctable runs drain the transcript-backed correction queue in
    // waitForCompletion (onPollTick) and reject outstanding requests at cleanup.
    this.correctable = correctable === true;
    // 第 165 批（TD-394）：确认型后端才按"已送达但未确认的 uuid 集合"收口（见
    // done 分支）。非确认型后端在第一个 done 收口，不依赖它。
    this.acknowledgesCorrections = acknowledgesCorrections === true;
    this._correctionsClosed = false;
    // 第 165 批（TD-394）：本进程已送达、还没等到 provider 回显确认的纠偏。
    // Map<wao uuid, correctionId>——送达时加入，见到同 uuid 的 isReplay 回显时移除；
    // 不认识的回显（首条提示、运行时自己的后台通知）直接忽略。只算本次进程的
    // 送达：resume 之前送达的纠偏不会被新进程再执行，也不该拖住新进程的收口。
    this._pendingCorrectionAcks = new Map();
    // 第 165 批（review recheck）：因待确认纠偏越过某个 done 之后，只有再出现的
    // done 能收口。`_awaitingPostAckDone` 记录这个状态；`_crossedDoneCorrections`
    // 保存被越过那一轮的纠偏（即使后来收到回显，没等到下一 result 仍按未执行结算）。
    this._awaitingPostAckDone = false;
    this._crossedDoneCorrections = new Map();
    // 第 165 批（TD-394）：整读转录的限频时间戳——每个 pollInterval 最多一次
    // （done 分支的补送用 force 绕过）。
    this._lastCorrectionPollAt = 0;
    this._correctionPollInterval = null;
    // TD188（2026-09-27）：运行期 native id 绑定事实的早绑值（见 _bindProviderSession）。
    this._boundProviderSessionId = null;
    this._providerSessionBindPromise = null;
    this._deliveryPackaged = false; // guard: package at most once
    // 生成产出清单（run/runOutputs.js）：只对生成类任务的运行、收口时跑一次；baseline 是
    // 派发时的产出目录快照（backend 没声明产出目录 = null）。
    this.taskType = typeof taskType === "string" ? taskType : null;
    this._outputsBaseline = outputsBaseline;
    this._outputsCollected = false;
    this._resolvedCredentials = resolvedCredentials && typeof resolvedCredentials === "object" ? resolvedCredentials : null;
    // TD-150 批A（T3）：no_effect 告警每 run 至多一次的防重标志（双失败出口共用）。
    this._noEffectAlertRaised = false;
    // TD-163（ADR-0030 收口）：本 Run 所有在飞 waitForCompletion 的 wait 控制器。
    // 定时器降级为纯通知器后，外部 abort（Run.abort / RunManager.abort）
    // 成为唯一能打断"消费循环 parked 在永不 yield 的静默事件流上"的臂——M10-pre3C
    // 只接了调用方 AbortSignal 这一臂（旧定时器 abort 兜着其余臂，从未暴露缺口）。
    // _abortInternal 现在 abort 这些控制器，使 Lead 的终止决定即时作用到等待循环。
    this._waitControllers = new Set();
    // TD-103 Phase 3B concurrency final closeout: transcript-atomic verification.
    //
    // Concurrency state machine for _verifyDeliveryResult:
    //   _verificationComputePromise — shared in-flight Promise for the verifier
    //     computation. Created once; all concurrent callers await the same
    //     Promise so the verifier runs exactly once.
    //   _pendingVerificationResult — immutable result once the compute Promise
    //     resolves. Survives across append retries.
    //   _verificationAppendPromise — shared in-flight Promise for the transcript
    //     append of the outcome event. Created per append attempt; cleared on
    //     failure so an explicit retry can re-attempt.
    //   _verificationRecorded — set true ONLY after the outcome event is on
    //     disk. Once true, _recordedVerificationResult is the idempotent answer.
    this._verificationComputePromise = null;
    this._pendingVerificationResult = null;
    this._verificationAppendPromise = null;
    this._verificationRecorded = false;
    this._recordedVerificationResult = null;
  }

  /**
   * 消费 handle.events 流驱动状态机（M1：events 驱动，替代 M0 桥接）。
   *
   * 职责分工（M1 决策；ADR-0030/TD-151 修订）：
   *   - done 事件由 backend emit（backend 知道何时完成）
   *   - 等待窗到期由 RunManager 记观察事实（run.observation_deadline_reached）
   *     并通知调用方（options.onObservationDeadline）——**通知不杀**：不 abort
   *     事件流、不产生 timed_out，监督继续到自然终态。终止只剩 Lead 显式 stop
   *     （外部 abort）与既有硬安全线（tokenBudget / workdir_escape）。
   *
   * 决定 0093：驱动期间保持唤醒——前台运行与后台 runner 都经这里驱动。
   */
  async waitForCompletion(options = {}) {
    const awake = holdAwake();
    try {
      return await this._waitForCompletion(options);
    } finally {
      awake.release();
    }
  }

  async _waitForCompletion(options = {}) {
    // M10-pre3: unified timeout precedence via SSOT — default is now disabled.
    const { resolveWaitTimeout } = await import("../application/timeoutPolicy.js");
    const { ms: waitTimeout, source: waitTimeoutSource, enabled: deadlineEnabled } = resolveWaitTimeout({
      explicit: options.waitTimeout,
      agentWaitTimeout: this.agent?.waitTimeout,
      globalWaitTimeout: this.config.waitTimeout,
    });
    const pollInterval = Number(options.pollInterval ?? this.config.pollInterval);
    // 第 165 批：纠偏整读限频与实际等待拍一致（不是只读 config 缺省）。
    this._correctionPollInterval = Number.isFinite(pollInterval) && pollInterval > 0 ? pollInterval : null;
    // silentTimeout：静默无响应早失败（Kimi 白名单 / 不存在的 model）。
    const silentTimeout = options.silentTimeout ?? this.agent?.silentTimeout ?? this.config.silentTimeout;

    // token 预算硬闸门（S1-1）：唯一不依赖 abort 是否生效的防线。
    const tokenBudget = options.tokenBudget ?? this.agent?.tokenBudget ?? this.config.tokenBudget;
    const tokenBudgetMultiplier = options.tokenBudgetMultiplier
      ?? this.agent?.tokenBudgetMultiplier ?? this.config.tokenBudgetMultiplier ?? 100;

    // M10-pre3: record actual wait policy as a safe durable fact.
    // Disabled deadline is honestly expressed as waitTimeoutMs: null.
    await this.transcript.append("run.wait_policy", {
      waitTimeoutMs: waitTimeout,
      source: waitTimeoutSource,
    });

    // TD-163（ADR-0030 收口）：abort-后-等待 的如实短路。旧语义下 3A2-08 形状
    // （Run.abort() 之后再 waitForCompletion）靠定时器到期 abort 控制器解开
    // parked 消费循环；定时器降级为通知器后没有任何臂能解开——此处必须在进入
    // 事件流之前短路：已 abort 的 run 直接返回 aborted loser 结果，已终态的 run
    // 返回其现有终态的 loser 结果（与循环内 break 语义一致，且不伪造
    // backend_stream_ended 的 run.error 事实）。
    // 行审修正（Lead）：此处原有一行 this._removeFromManager() 系误置——
    // 等待不是所有权终结，每次 wait 都摘除会破坏 stop/abortAll/并发监督；
    // _abortInternal 已自行摘除，短路路径无需重复。
    // 审计修正：终态检查先行——自然 completed 后 run.abort() 时仲裁保留 completed，
    // _aborted 单看会误报 aborted；已落盘终态是更高权威。
    if (TERMINAL_STATES.includes(this.state)) {
      await this._observationDeadlineWrite;
      await this._runCleanup();
      return _loserResult(this.state, { messages: [], evidence: [], metrics: null });
    }
    if (this._aborted) {
      await this._observationDeadlineWrite;
      await this._runCleanup();
      return _loserResult("aborted", { messages: [], evidence: [], metrics: null });
    }

    // M10-pre3: only create the observation-deadline timer when the deadline is
    // enabled. When disabled, there is no time-based arm at all — workers run
    // until they complete, fail, are externally aborted, or hit token/resource
    // budget.
    //
    // ADR-0030（TD-151）：到期 = 通知，不杀。定时器降级为通知器——到期只置
    // this.observationDeadlineReached、append 一条有界 advisory 事实
    // run.observation_deadline_reached（载荷只有 waitTimeoutMs + source，不回显
    // 路径/环境/提示词），并调用 options.onObservationDeadline（前台 CLI 打印
    // 一行指引）。**不再 controller.abort()**：事件流继续被消费到自然终态。
    // timed_out 不再由定时器产生（legacy timed_out 转录的读取兼容保留在
    // TERMINAL_STATES / findState / diagnosis）。历史注记：此臂在 M0–M12 期间
    // 曾以 controller.abort() 打断事件流并转 timed_out——TD-148 实证它在
    // --background 下同样杀 worker，是 06-18 事故族的根，ADR-0030 裁定废弃。
    const controller = new AbortController();
    // TD-163：登记在飞控制器，_abortInternal 据此打断静默流（见构造器注记）。
    this._waitControllers.add(controller);
    let timer = null;
    if (deadlineEnabled) {
      timer = setTimeout(() => {
        // 审计修正：多等待者各建定时器——run 级标志幂等去重，保证事实恰一条
        // （使用手册"每 run 至多一条"承诺）。
        if (this.observationDeadlineReached) return;
        this.observationDeadlineReached = true;
        // 事实落盘失败不改变监督语义（advisory）：自然终态路径仍写各自事实。
        // append 自带跨进程 append lock，与主循环的并发 append 安全交错。
        this._observationDeadlineWrite = this.transcript.append("run.observation_deadline_reached", {
          waitTimeoutMs: waitTimeout,
          source: waitTimeoutSource,
        }).catch(() => {});
        if (typeof options.onObservationDeadline === "function") {
          try {
            options.onObservationDeadline({ waitTimeoutMs: waitTimeout, source: waitTimeoutSource });
          } catch { /* 通知回调失败不影响监督 */ }
        }
      }, waitTimeout);
    }
    // M10-pre3C: track an EXTERNAL abort separately from the deadline timer.
    // Both abort the same controller (to unblock the events stream), but only
    // the deadline timer may produce timed_out. An external signal (Run.abort,
    // RunManager.abort, caller-supplied AbortSignal) is abort
    // semantics and must terminal as aborted — never timed_out. Previously the
    // external signal also set controller.signal.aborted, and the downstream
    // `(doneReason === null && controller.signal.aborted)` test conflated the
    // two, so an external stop could race into a false timed_out.
    let externalAborted = false;
    if (options.signal) {
      if (options.signal.aborted) {
        externalAborted = true;
        controller.abort();
      } else {
        options.signal.addEventListener("abort", () => {
          externalAborted = true;
          controller.abort();
        }, { once: true });
      }
    }

    const messages = [];
    const evidence = [];
    let doneReason = null;
    let doneError = null;
    // M12-21B gap #1: the closed-set completion marker ProcessBackend stamps on
    // a no-effect completion (only "completed_empty" today). Captured from the
    // accepted done event and persisted on run.completed so diagnoseFailure can
    // consume the durable truth even without a transport-activity event. Only a
    // DONE_MARKERS member is ever captured — raw/unknown values are dropped.
    let doneMarker = null;
    let metrics = null;
    let budgetExceeded = false;
    let budgetUsed = 0;
    let isolationViolationKind = null;
    let isolationViolationReason = null;
    let isolationViolationErrorCode = null;
    // TD-336: the workspace-relative reported path and the raw last-failure
    // code, present only for a physical_unresolved reason (see the payload
    // gates below).
    let isolationViolationPath = null;
    let isolationViolationObservedErrorCode = null;
    // TD-373: the additive redacted destination fields for a confirmed-outside
    // reason (lexical_outside / physical_outside).
    let isolationViolationDestination = null;
    let isolationViolationReportedPath = null;
    let isolationViolationResolvedPath = null;
    // TD-399: the classifier's last physical landing for a confirmed
    // physical_outside reason.
    let isolationViolationPhysicalLanding = null;
    let isolationViolationEscapedAt = null;
    const pendingDeliveryWriteToolCallIds = new Set();
    // TD-372: tool call ids whose write_intent was classified INSIDE at intent
    // time, mapped to the intent's EXACT raw path. Kept independently of
    // pendingDeliveryWriteToolCallIds (which is removed on confirmation);
    // bounded by the same cap, oldest evicted first (= no relaxation for the
    // evicted ids, fail closed). The path value is what makes the relaxation
    // one-shot and byte-bound to the reported intent.
    const insideDeliveryWriteIntentPathByToolCallId = new Map();
    const rememberInsideDeliveryWriteIntent = (toolCallId, intentPath) => {
      if (!isConfirmableToolCallId(toolCallId) || typeof intentPath !== "string") return;
      if (insideDeliveryWriteIntentPathByToolCallId.has(toolCallId)) {
        insideDeliveryWriteIntentPathByToolCallId.delete(toolCallId);
      }
      if (insideDeliveryWriteIntentPathByToolCallId.size >= MAX_PENDING_DELIVERY_WRITE_INTENTS) {
        const oldest = insideDeliveryWriteIntentPathByToolCallId.keys().next().value;
        insideDeliveryWriteIntentPathByToolCallId.delete(oldest);
      }
      // Re-inserting moves the id to the newest position (Map preserves order).
      insideDeliveryWriteIntentPathByToolCallId.set(toolCallId, intentPath);
    };
    const describeOutsideViolation = (rawPath, verdict, physicalLanding) => describeIsolationOutsideWrite({
      rawPath,
      verdict,
      effectiveCwd: this.effectiveCwd,
      redact: this._redact,
      physicalLanding,
      rootsFn: this.isolationRootsFn,
    });
    // M12-14: classify WHY a reported write fails the delivery containment
    // gate. Returns null when the event is not a violating write, otherwise
    // { reason } — a closed-set ISOLATION_VIOLATION_REASONS member — plus, for a
    // physical_unresolved verdict, the closed-set { errorCode } and the TD-336
    // { path, observedErrorCode } extras from the classifier result. Non-delivery
    // runs are never gated (unchanged). Correlation failures are checked BEFORE
    // the path checks, mirroring the prior boolean short-circuit exactly — the
    // gate itself (what fails closed) is unchanged; only the truthful reason is
    // new. Async because a containment verdict on a transient filesystem error
    // is retried (see classifyWithPhysicalRetry) before it is final.
    const classifyDeliveryWriteViolation = async (rawEvent) => {
      if (!this.deliveryContext) return null;
      // 会审修正（TD-336）第一层：落盘的相对 path 是 resolve() 规整后的产物——
      // 分隔符与 "." 段已被改写，密钥值里含 `\`、`//`、`/./` 时字面已对不上，
      // 脱敏的字面替换会失手。所以只在原始报告路径无可脱敏内容（redact 原样
      // 返回）时才把相对 path 往下传；其余情况宁可弃 path。errorCode /
      // observedErrorCode 不受影响（错误码不是路径文本）。
      const gatePersistedPath = (rawPath, path) => (
        path !== undefined && this._redact(rawPath) === rawPath ? { path } : {}
      );
      // TD-399: a redo-assisted inside verdict leaves a state-free run.event
      // fact (first verdict, redo count, reported relative path). It is
      // advisory: a failed append is swallowed and never changes the gate.
      // The relative path follows the same TD-336 layer-1 withholding as the
      // unresolved `path` field.
      const containmentDepsFor = (eventKind, rawPath) => ({
        ...(this.containmentDeps ?? {}),
        onRecheckPassed: async ({ firstVerdict, retries, path }) => {
          try {
            // The reported relative path is untrusted text like every other
            // isolation path: exact + credential-shape redaction, home folding,
            // control/bidi escaping and the shared 300-char bound, through the
            // SAME isolationDisplayPath used by resolvedPath. TD-336 layer 1
            // still withholds it when the raw report itself was redactable.
            const withheld = gatePersistedPath(rawPath, path).path;
            const displayPath = typeof withheld === "string"
              ? isolationDisplayPath(withheld, this._redact, homedir())
              : null;
            await this.transcript.append("run.event", {
              kind: "isolation_recheck_passed",
              eventKind,
              firstVerdict,
              retries,
              ...(typeof displayPath === "string" && displayPath.length > 0
                ? { path: displayPath }
                : {}),
            });
          } catch { /* advisory fact — never fail the containment decision */ }
        },
      });
      if (rawEvent?.kind === "write_intent") {
        if (rawEvent.correlationStatus !== WRITE_INTENT_CORRELATION_STATUS.TRACKED) {
          switch (rawEvent.correlationStatus) {
            case WRITE_INTENT_CORRELATION_STATUS.MISSING_TOOL_CALL_ID:
              return { reason: "write_intent_missing_tool_call_id" };
            case WRITE_INTENT_CORRELATION_STATUS.DUPLICATE_TOOL_CALL_ID:
              return { reason: "write_intent_duplicate_tool_call_id" };
            case WRITE_INTENT_CORRELATION_STATUS.PENDING_LIMIT:
              return { reason: "write_intent_pending_limit" };
            default:
              return { reason: "write_intent_correlation_unconfirmed" };
          }
        }
        if (!isConfirmableToolCallId(rawEvent.toolCallId)) {
          return { reason: "write_intent_missing_tool_call_id" };
        }
        if (pendingDeliveryWriteToolCallIds.has(rawEvent.toolCallId)) {
          return { reason: "write_intent_duplicate_tool_call_id" };
        }
        if (pendingDeliveryWriteToolCallIds.size >= MAX_PENDING_DELIVERY_WRITE_INTENTS) {
          return { reason: "write_intent_pending_limit" };
        }
        const { verdict, errorCode, path, observedErrorCode, physicalLanding } = await classifyReportedWriteIntentContainment(
          rawEvent.path,
          this.effectiveCwd,
          containmentDepsFor("write_intent", rawEvent.path),
        );
        if (verdict === "inside") {
          rememberInsideDeliveryWriteIntent(rawEvent.toolCallId, rawEvent.path);
          return null;
        }
        return {
          reason: `write_intent_${verdict}`,
          errorCode,
          observedErrorCode,
          ...gatePersistedPath(rawEvent.path, path),
          ...((verdict === "lexical_outside" || verdict === "physical_outside")
            ? describeOutsideViolation(rawEvent.path, verdict, physicalLanding)
            : {}),
        };
      }
      if (rawEvent?.kind === "file_written") {
        const { verdict, errorCode, path, observedErrorCode, unresolvedAt, physicalLanding } = await classifyReportedWriteContainment(
          rawEvent.path,
          this.effectiveCwd,
          containmentDepsFor("file_written", rawEvent.path),
        );
        // The qualification is consumed by the FIRST confirmation for this
        // tool call, even when that confirmation is not itself relaxed: a
        // second file_written can never enjoy the relaxation.
        const intentPath = isConfirmableToolCallId(rawEvent.toolCallId)
          ? insideDeliveryWriteIntentPathByToolCallId.get(rawEvent.toolCallId)
          : undefined;
        if (intentPath !== undefined) {
          insideDeliveryWriteIntentPathByToolCallId.delete(rawEvent.toolCallId);
        }
        if (verdict === "inside") return null;
        // TD-372 (review fix): the qualification is bound to the intent's EXACT
        // raw path and is one-shot. It only covers one provable ordinary file
        // write: ENOENT from the target itself (not a failed worktree-root
        // realpath), identical raw paths (apart from the workspace root's held
        // vs link-expanded spelling), no `\\?\`/`\\.\`/UNC prefix,
        // and a canonical Win32 segment shape (no trailing dot/space, ADS colon, or
        // reserved device name such as NUL). TD-497 (Plan A) separately covers an
        // id-less file_written whose direct parent directory is physically inside
        // and whose target is lstat-ENOENT. Known boundary (not defended):
        // junction/link TOCTOU or swap-then-delete without an intent; malicious
        // writes are the OS sandbox's job, delivery only fails and withholds.
        const relaxedByInsideIntent = intentPath !== undefined
          && isTd372RelaxableConfirmation({
            verdict,
            errorCode,
            unresolvedAt,
            intentPath,
            fileWrittenPath: rawEvent.path,
            effectiveCwd: this.effectiveCwd,
            realpath: this.containmentDeps?.realpath,
          });
        if (relaxedByInsideIntent) return null;
        if (!isConfirmableToolCallId(rawEvent.toolCallId)
          && isDirectParentContainedMissingWrite({
            verdict,
            errorCode,
            unresolvedAt,
            fileWrittenPath: rawEvent.path,
            effectiveCwd: this.effectiveCwd,
            realpath: this.containmentDeps?.realpath,
            lstat: this.containmentDeps?.lstat,
            stat: this.containmentDeps?.stat,
          })) {
          return null;
        }
        return {
          reason: `file_written_${verdict}`,
          errorCode,
          observedErrorCode,
          ...gatePersistedPath(rawEvent.path, path),
          ...((verdict === "lexical_outside" || verdict === "physical_outside")
            ? describeOutsideViolation(rawEvent.path, verdict, physicalLanding)
            : {}),
        };
      }
      return null;
    };
    const markRunningOnce = async (reason) => {
      if (this.state !== "running" && !TERMINAL_STATES.includes(this.state)) {
        await this._transition(this.state, "running", reason);
      }
    };

    try {
      for await (const rawEvent of this.handle.events(controller.signal, {
        pollInterval,
        silentTimeout,
        // M12-16: for a correctable run, drain the transcript-backed correction
        // queue on each wake of THIS control loop (the same loop that consumes
        // backend events — no second semantic owner). 第 165 批（TD-394）：复用
        // run（含不可插话的车道）也需要轮询拍来尽早绑定 provider 会话 id。
        ...(this.correctable || this.sessionReuse ? {
          onPollTick: async () => {
            if (this.correctable) await this._pollCorrections();
            await this._bindProviderSession();
          },
        } : {}),
      })) {
        const ev = this._redact(rawEvent);
        // 若已被 abort，停止处理后续事件（避免覆盖 aborted 状态）
        if (this._aborted) break;
        // TD-99：若 _transition 把内存 state 同步为终态（外部写了终态，仲裁 rejected），
        // 不再消费后续 backend events。
        if (TERMINAL_STATES.includes(this.state)) {
          doneReason = null;
          break;
        }
        // 第 165 批（TD-394）：每收到一个事件就读一次 provider 会话 id；第一次拿到
        // 可寻址的 native id 就落绑定事实（先停再续的预检不必等流结束）。
        await this._bindProviderSession();
        if (ev.kind === "message") {
          // 首个 message → 转 running
          await markRunningOnce(STATE_CHANGE_REASON.first_message);
          messages.push({ info: { role: ev.role }, parts: ev.parts });
          // N4 修复：message 事件落 transcript（run.event, kind=message）。
          // 原 bug：只 push 内存数组不落盘 → transcript（source of truth）重建不出
          // worker 文字产出（collect/事后审计拿不到 assistant text）。tool 证据早就在落，
          // 这里补齐文字产出，使 transcript 完整可重建。影响所有 backend。
          const { kind, ...msgRest } = ev;
          await this.transcript.append("run.event", { kind, ...msgRest });
        } else if (ev.kind === "metrics") {
          await markRunningOnce(STATE_CHANGE_REASON.first_event);
          // TD-333（决定 0114 §3）：把后端声明的用量计量范围与首个请求用量
          // 随 run.metrics 落盘。旧事件没有这两个字段时，读侧按 backend 类
          // 声明解释范围；首个请求只有后端看得到逐请求用量才写。
          const usageScope = normalizeUsageScope(this.backend?.usageScope);
          const firstRequest = normalizeFirstRequest(ev.firstRequest);
          metrics = { ...ev, usageScope, ...(firstRequest ? { firstRequest } : {}) };
          await this.transcript.append("run.metrics", {
            tokens: ev.tokens,
            usageScope,
            ...(typeof ev.costUsd === "number" ? { costUsd: ev.costUsd } : {}),
            ...(firstRequest ? { firstRequest } : {}),
          });
          // 预算闸门检查：累计 effective tokens，超限即标记并打断循环。
          // outputIncludesReasoning=true 时上游 output 已含思考，不再另加 reasoning；
          // false 与 "unknown"（宁多算）保持加上 reasoning。
          if (typeof tokenBudget === "number" && ev.tokens) {
            budgetUsed = budgetTokensUsed(ev.tokens, this.backend?.outputIncludesReasoning);
            const effective = budgetUsed * tokenBudgetMultiplier;
            if (effective > tokenBudget) {
              budgetExceeded = true;
              break;
            }
          }
        } else if (ev.kind === "model_request") {
          // 第 312 批：模型请求计时/用量事实。落 run.event 供 Owner 看板读；
          // 不是可用产出、不是活性体征：不转移状态、不进 evidence/messages。
          const requestEvent = modelRequestEvent(ev);
          if (requestEvent !== null) {
            await this.transcript.append("run.event", requestEvent);
          }
        } else if (ev.kind === "done") {
          if (
            this.deliveryContext
            && ev.reason === "completed"
            && pendingDeliveryWriteToolCallIds.size > 0
          ) {
            isolationViolationKind = "write_intent";
            isolationViolationReason = "write_intent_pending_at_completion";
            break;
          }
          doneReason = ev.reason;
          doneError = ev.error;
          // M12-21B gap #1: capture only the closed-set valid marker. The
          // DONE_MARKERS membership check is the gate that guarantees we never
          // persist an unknown/raw value onto the run.completed fact.
          // 第 165 批（TD-394）：确认型后端可能消费多个 result；后到的 completed
          // done 覆盖先前的 marker（没有 marker 就是 null，不让旧标记冒充本轮）。
          if (ev.reason === "completed") {
            doneMarker = typeof ev.marker === "string" && DONE_MARKERS.includes(ev.marker)
              ? ev.marker : null;
          }
          // 第 165 批（TD-394）：确认型后端在 done 时先补送待送纠偏；只要还有
          // "已送达但未确认"的 uuid 就继续等。claude 可能把纠偏并进当前轮（一个
          // result 覆盖原轮+纠偏），因此不能按"每条纠偏多一个 result"计数。
          // 非确认型后端（kimi-web 等在后端内部结算完才给 done）保持改动前的语义：
          // 第一个 done 立即收口，不在 done 里补送。
          if (this.acknowledgesCorrections) {
            await this._pollCorrections({ force: true });
            // 正在处理的这个 done 就是此前被越过纠偏的"下一个 result"——它们已执行。
            this._crossedDoneCorrections.clear();
            if (this._pendingCorrectionAcks.size > 0) {
              // 越过这个 done：只有之后再出现的 done 才能收口。记下这一轮新送达
              // 的纠偏；即使稍后收到回显，只要没等到下一个 result，仍按未执行结算。
              this._awaitingPostAckDone = true;
              for (const [uuid, correctionId] of this._pendingCorrectionAcks) {
                this._crossedDoneCorrections.set(uuid, correctionId);
              }
              continue;
            }
            // 越过之后（或从未越过）都已结算完，可以收口。
            this._awaitingPostAckDone = false;
          }
          break;
        } else if (ev.kind === "correction_acknowledged") {
          // 第 165 批（TD-394）：按 uuid 对账。认得的才移除；首条提示的回显、
          // 运行时自己的后台通知等 uuid 不认识的回显直接忽略，不参与计数。
          if (typeof ev.uuid === "string") this._pendingCorrectionAcks.delete(ev.uuid);
        } else if (ev.kind === "thinking" || ev.kind === "runtime_activity") {
          await markRunningOnce(STATE_CHANGE_REASON.first_event);
          // Provider activity is a payload-free supervision fact. Persist it
          // for the wait family/run_activity/dashboard visibility, but do not
          // count it as delivery evidence or expose the provider's raw stream
          // payload.
          const { kind, ...rest } = ev;
          await this.transcript.append("run.event", { kind, ...rest });
        } else if (
          ev.kind === "command" ||
          ev.kind === "file_written" ||
          ev.kind === "write_intent" ||
          ev.kind === "tool_use" ||
          ev.kind === "tool_result"
        ) {
          const writeViolation = await classifyDeliveryWriteViolation(rawEvent);
          if (writeViolation) {
            isolationViolationKind = rawEvent.kind;
            isolationViolationReason = writeViolation.reason;
            isolationViolationErrorCode = writeViolation.errorCode ?? null;
            isolationViolationPath = writeViolation.path ?? null;
            isolationViolationObservedErrorCode = writeViolation.observedErrorCode ?? null;
            isolationViolationDestination = writeViolation.destination ?? null;
            isolationViolationReportedPath = writeViolation.reportedPath ?? null;
            isolationViolationResolvedPath = writeViolation.resolvedPath ?? null;
            isolationViolationPhysicalLanding = writeViolation.physicalLanding ?? null;
            isolationViolationEscapedAt = writeViolation.escapedAt ?? null;
            break;
          }
          await markRunningOnce(STATE_CHANGE_REASON.first_event);
          // 证据链事件（M6-2）：落盘到 transcript run.event，收集供 scorecard 核验。
          // 不触发状态转移（和 metrics 一样是旁路信息）。
          const { kind, ...rest } = ev;
          await this.transcript.append("run.event", { kind, ...rest });
          if (this.deliveryContext) {
            if (rawEvent.kind === "write_intent") {
              pendingDeliveryWriteToolCallIds.add(rawEvent.toolCallId);
            } else if (rawEvent.kind === "tool_result" && rawEvent.isError === true) {
              pendingDeliveryWriteToolCallIds.delete(rawEvent.tool);
            } else if (rawEvent.kind === "file_written") {
              pendingDeliveryWriteToolCallIds.delete(rawEvent.toolCallId);
            }
          }
          if (ev.kind !== "write_intent") evidence.push(ev);
        }
      }
      // ADR-0030（TD-151）：等待窗到期不再产生 timed_out——到期事实已在定时器
      // 回调里落盘（run.observation_deadline_reached），此处无需任何终态动作。
      // 流结束的原因由下方 doneReason / externalAborted 分支如实分派。
    } finally {
      this._waitControllers.delete(controller);
      clearTimeout(timer);
      // A fired timer owns an asynchronous append. Join it before terminal
      // cleanup/return; another waiter may have started the same run-level write.
      await this._observationDeadlineWrite;
    }

    // provider 会话复用，运行时自产 id 的运行期补记（2026-09-21，ADR-0031 §3.6 形状；
    // TD188 2026-09-27 delivery 侧收口）：codex / kimi 的会话 id 由**运行时**产生且
    // 只在流里出现，晚于 spawn 时刻那条 session.created——而 §3.6 的续接关联读的
    // 正是绑定转录里的会话事实。按 run 形状分流两条写侧：
    //   - 非 delivery 复用 run（既有写侧，字节兼容）：补记第二条绑定
    //     session.created（读取侧取 LAST-bound，故后者胜出）。
    //   - delivery 复用 run（TD188）：绝不补第二条 session.created——M12-19
    //     process_missing 恢复要求恰好一条绑定 session.created 且 backendSessionId
    //     恰为 "proc_<pid>"（唯一进程身份）。改为追加一条独立有界绑定事实
    //     run.provider_session_bound {backend, backendSessionId(原 spawn 身份),
    //     providerSessionId(wire 观察到的 native id)}——共享读取器
    //     （resolvePriorProviderSessionId）优先采信并严格校验它（runId 信封 /
    //     唯一性 / native 非空且非占位 / 与原 spawn 身份一致），坏事实拒绝、绝不
    //     回落旧值遮蔽。不猜 id、不把 opaque UUID 当 native id。
    // 共同边界：①只对复用 run 生效（非复用 run 保持恰好一条 session.created）；
    // ②本 Run 至多写一次（_providerSessionFactWritten 防并发等待者重复）；
    // ③未观察到 id 或已终态则不记——静默不写胜过写一个不可归因的 id：下次
    // resume 会 fail-closed 拒绝（Codex 的 proc-only 缺证据由 backend 钩子/
    // continueRun 预检拒成 no_provider_session 或 start 侧固定拒绝）。
    // 第 165 批（TD-394）：流结束处的补记保留原样，作为运行期没能早绑时的兜底。
    // 早绑成功后 _providerSessionFactWritten 已置位，这里不会重复落事实。
    if (this.sessionReuse && !TERMINAL_STATES.includes(this.state)
      && !this._providerSessionFactWritten
      && typeof this.handle?.providerSessionId === "function") {
      const providerSessionId = this.handle.providerSessionId();
      if (typeof providerSessionId === "string" && providerSessionId.length > 0
        && providerSessionId !== this.result?.backendSessionId) {
        this._providerSessionFactWritten = true;
        if (this.deliveryContext) {
          await this.transcript.append(PROVIDER_SESSION_BOUND_EVENT, {
            backend: this.result?.backend,
            backendSessionId: this.result?.backendSessionId,
            providerSessionId,
          });
        } else {
          await this.transcript.append("session.created", {
            backend: this.result?.backend,
            backendSessionId: providerSessionId,
            serveUrl: this.agent?.serveUrl,
          });
        }
      }
    }

    this._removeFromManager();

    // TD-234 验收修（astra R1，2026-10-08）：终态化尾部（摘除后到返回/抛出）包
    // try/finally——终态写入抛读错误等意外时，_runCleanup 仍兜底执行（run 已摘
    // 除，不清理会遗留会话/资源；_cleaned 幂等使各分支既有调用不受影响；兜底
    // 自身失败吞掉，不遮蔽原始错误）。
    try {

    // M10-pre3C: if an external signal aborted the wait (and no other path has
    // already terminalized this run), route it through _abortInternal so the
    // terminal fact is exactly one aborted — not fabricated.
    // This wins over the stream-ended branches below.
    if (externalAborted && !TERMINAL_STATES.includes(this.state) && !this._aborted) {
      await this._abortInternal(STATE_CHANGE_REASON.external_signal);
    }

    if (this._aborted) {
      await this._runCleanup();
      return _loserResult("aborted", { messages, evidence, metrics });
    }

    const externalTerminalState = await this._externalTerminalState();
    if (externalTerminalState) {
      this.state = externalTerminalState;
      await this._runCleanup();
      return _loserResult(externalTerminalState, { messages, evidence, metrics });
    }

    if (isolationViolationKind) {
      // M12-14: persist the closed-set code/eventKind/reason. TD-336: a
      // physical_unresolved reason also carries the workspace-relative reported
      // path (redacted by the same this._redact the run.event stream goes
      // through) and the raw last-failure code as a bounded well-formed token.
      // The additive reason is persisted only when it is an exact closed-set
      // member; readers treat an absent reason as unknown. The same closed-set
      // rule governs the additive errorCode: it is persisted only for a
      // physical_unresolved reason and only as an ISOLATION_PHYSICAL_ERROR_CODES
      // member (an unexpected code was already normalized to "other" at
      // classification time).
      //
      // TD-373 (Owner approved 2026-11-25): a CONFIRMED-outside reason
      // (lexical_outside / physical_outside) now also records where the worker
      // tried to write — a closed-set `destination`, the redacted
      // `reportedPath`, the redacted `resolvedPath`, and (physical only, best
      // effort) the `escapedAt` level. TD-399 adds `physicalLanding` — the raw
      // path the classifier's LAST realpath call resolved (physical only), same
      // display/redaction pipeline — so a future misjudgment names the landing
      // it actually observed. Both path fields went through the one
      // redaction pipeline (exact + shape redaction, home → "~", control
      // escaping, 300-char bound, final redaction pass); they are still
      // UNTRUSTED worker text (JSON-escaped when written) and every display
      // surface must sanitize/bound again itself. The rejected call's body,
      // first line, hash and byte count are never recorded. Correlation and
      // physical_unresolved reasons keep their existing fields only; those
      // reasons never carry the new destination fields.
      const isolationReasonPayload = ISOLATION_VIOLATION_REASONS.includes(isolationViolationReason)
        ? { reason: isolationViolationReason }
        : {};
      const isolationErrorCodePayload = typeof isolationViolationReason === "string"
        && isolationViolationReason.endsWith("_physical_unresolved")
        && ISOLATION_PHYSICAL_ERROR_CODES.includes(isolationViolationErrorCode)
        ? { errorCode: isolationViolationErrorCode }
        : {};
      // 会审修正（TD-336）第二层：即使第一层放行，resolve() 的规整也可能把原本
      // 不匹配的文本拼成密钥字面（例如 mark//er → mark/er），所以落盘前仍要过
      // 同一个 this._redact——两层各挡一种绕法。
      const isolationPathPayload = typeof isolationViolationReason === "string"
        && isolationViolationReason.endsWith("_physical_unresolved")
        && typeof isolationViolationPath === "string"
        && isolationViolationPath.length > 0
        ? { path: this._redact(isolationViolationPath) }
        : {};
      const isolationObservedCodePayload = typeof isolationViolationReason === "string"
        && isolationViolationReason.endsWith("_physical_unresolved")
        && typeof isolationViolationObservedErrorCode === "string"
        && OBSERVED_FS_ERROR_CODE_RE.test(isolationViolationObservedErrorCode)
        ? { observedErrorCode: isolationViolationObservedErrorCode }
        : {};
      const isolationOutsideReason = typeof isolationViolationReason === "string"
        && (isolationViolationReason.endsWith("_lexical_outside")
          || isolationViolationReason.endsWith("_physical_outside"));
      const isolationOutsidePayload = isolationOutsideReason
        ? {
          destination: ISOLATION_DESTINATIONS.includes(isolationViolationDestination)
            ? isolationViolationDestination
            : "other",
          ...(typeof isolationViolationReportedPath === "string"
            && isolationViolationReportedPath.length > 0
            ? { reportedPath: this._redact(isolationViolationReportedPath) }
            : {}),
          ...(typeof isolationViolationResolvedPath === "string"
            && isolationViolationResolvedPath.length > 0
            ? { resolvedPath: this._redact(isolationViolationResolvedPath) }
            : {}),
          ...(isolationViolationReason.endsWith("_physical_outside")
            && typeof isolationViolationPhysicalLanding === "string"
            && isolationViolationPhysicalLanding.length > 0
            ? { physicalLanding: this._redact(isolationViolationPhysicalLanding) }
            : {}),
          ...(isolationViolationReason.endsWith("_physical_outside")
            && typeof isolationViolationEscapedAt === "string"
            && isolationViolationEscapedAt.length > 0
            ? { escapedAt: this._redact(isolationViolationEscapedAt) }
            : {}),
        }
        : {};
      const tResult = await this._transition(this.state, "failed", STATE_CHANGE_REASON.workdir_escape, {
        factEvents: [
          {
            type: "run.isolation_violation",
            payload: {
              code: "workdir_escape",
              eventKind: isolationViolationKind,
              ...isolationReasonPayload,
              ...isolationErrorCodePayload,
              ...isolationPathPayload,
              ...isolationObservedCodePayload,
              ...isolationOutsidePayload,
            },
          },
          {
            type: "run.error",
            payload: { phase: "isolation", code: "workdir_escape" },
          },
        ],
      });
      await this._runCleanup();
      return _loserResult(tResult.state, {
        messages,
        evidence,
        metrics,
        isolationViolation: true,
      });
    }

    // 预算硬闸门（S1-1）：超限即转 failed + 兜底 abort。独立于 done/timeout，
    // 优先级最高——即使 backend 想报 completed，超预算就是超预算。
    if (budgetExceeded) {
      await this.transcript.append("run.budget_exceeded", {
        budget: tokenBudget,
        used: budgetUsed,
        multiplier: tokenBudgetMultiplier,
        backendSessionId: this.result.backendSessionId,
      });
      // S1-3 告警：超预算是重大事件，立即弹窗 + 写 ALERTS.log（告警失败不阻塞终态）
      raiseAlert("budget",
        `token budget exceeded: used ${budgetUsed}×${tokenBudgetMultiplier} > ${tokenBudget}`,
        { runId: this.runId, logPath: this._alertsLogPath() },
      ).catch(() => { /* 告警失败不影响终态 */ });
      const tResult = await this._transition(this.state, "failed", STATE_CHANGE_REASON.budget_exceeded);
      await this._runCleanup();
      // TD-99：若输给先到的终态（如外部 abort），返回与现有终态一致的结果。
      if (!tResult.accepted) return _loserResult(tResult.state, { messages, evidence, metrics, budgetExceeded: true });
      return _loserResult("failed", { messages, evidence, metrics, budgetExceeded: true });
    }

    // ADR-0030（TD-151）：原 `if (timedOut)` 分支（定时器 → timed_out 终态 +
    // run.timed_out 事实 + 兜底杀 session）随定时器 abort 臂一并废弃——到期不再
    // 是终止语义。timed_out 仍保留在 TERMINAL_STATES / findState / diagnosis 的
    // 读取面（legacy 转录兼容）；STATE_CHANGE_REASON.timeout 保留在冻结闭集
    // （读侧容忍历史值），生产者不再使用。

    // 第 165 批（TD-394）：确认型后端还有"已送达未确认"的纠偏、或已经因为待确认
    // 纠偏越过了一个 done，而下一个 done 始终没来时流就结束了——不能把早先的成功
    // 结果当完成，也不能当作普通失败后把 delivered 留在账上。按失败收口，带退出码；
    // 未确认/未等到新 done 的纠偏都结算为未执行。
    if (this.acknowledgesCorrections
      && (this._pendingCorrectionAcks.size > 0 || this._awaitingPostAckDone)) {
      const exitCode = typeof this.handle?.exitCode === "function" ? this.handle.exitCode() : null;
      const exitText = Number.isInteger(exitCode) ? `exit code ${exitCode}` : "exit code unknown";
      const unconfirmed = new Set([
        ...this._pendingCorrectionAcks.values(),
        ...this._crossedDoneCorrections.values(),
      ]);
      this._pendingCorrectionAcks.clear();
      this._crossedDoneCorrections.clear();
      this._awaitingPostAckDone = false;
      for (const correctionId of unconfirmed) {
        try {
          await this.transcript.appendCorrectionRejected({ correctionId, reason: "terminal_race" });
        } catch { /* best-effort: cleanup still settles the request */ }
      }
      await this.transcript.append("run.error", {
        phase: "wait",
        error: `backend stream ended with unconfirmed corrections (${exitText})`,
      });
      const unconfirmedResult = await this._transition(this.state, "failed", STATE_CHANGE_REASON.backend_stream_ended);
      await this._runCleanup();
      if (!unconfirmedResult.accepted) {
        return _loserResult(unconfirmedResult.state, { messages, evidence, metrics });
      }
      throw new Error("backend stream ended with unconfirmed corrections");
    }

    if (doneReason === "completed") {
      // 第 331a 批：worker 按交付合同停手，最终回复首行是裸标记行（交付运行）。
      // 在 scorecard 与 `_finalizeDelivery` 之前判定：只读检查候选（不打包/不验证/
      // 不 stage/不 reset），树保持原样；同批原子的终态转移写 run.worker_question。
      // 候选越界 / HEAD 漂移 / 读不出 → 按既有打包失败形状诚实记录，不冒充提问。
      if (this.deliveryContext && !this._deliveryPackaged) {
        const questionKind = declaredWorkerQuestion(messages);
        if (questionKind !== null) {
          this._deliveryPackaged = true;
          const preTerminal = await this._externalTerminalState();
          if (preTerminal) {
            this.state = preTerminal;
            await this._runCleanup();
            return _loserResult(preTerminal, { messages, evidence, metrics });
          }
          let candidate = { success: true };
          try {
            inspectDelivery(this.deliveryContext);
          } catch (err) {
            if (!(err instanceof DeliveryError && err.deliveryCode === "empty_diff")) {
              candidate = { success: false, error: this._deliveryErrorFields(err) };
            }
          }
          if (!candidate.success) {
            return await this._finalizeDeliveryFailure(candidate, messages, evidence, metrics, doneMarker);
          }
          const qResult = await this._transition(this.state, "failed", STATE_CHANGE_REASON.worker_question, {
            factEvents: [{
              type: "run.worker_question",
              payload: { kind: questionKind },
            }],
          });
          await this._runCleanup();
          if (!qResult.accepted) return _loserResult(qResult.state, { messages, evidence, metrics });
          return _loserResult("failed", { messages, evidence, metrics });
        }
      }
      // scorecard 门控（M6-6，opt-in）：有 rules 才检查。
      // agent 自报完成只是必要条件，scorecard 验过证据才是充分条件。
      // 不通过 → 转 failed（gate 默认）；P4 决策C：rules.mode==="warn" 时仅记 scorecard.warn
      // 不阻断，run 仍 completed（渐进引导而非硬拦；防伪完成的 requireEvidence 默认可走 warn）。
      if (this.scorecardRules) {
        // 证据事件转成 scorecard 需要的 transcript 事件格式
        const scorecardEvents = [
          ...evidence.map((e) => ({ type: "run.event", ...e })),
          // 附带 messages 供 requireAssistantText 检查（纵深防御：防 completed 但无 text 答案）
          ...messages.map((m) => ({ type: "run.message", role: m.info?.role, parts: m.parts })),
          // TD-150 批A（T2）：--read-only 声明的 run 在此注入合成事实，
          // checkScorecard 的 TD-145 豁免判定才能在活路径上吃到。
          ...(this.readOnlyDeclared ? [{ type: "run.read_only_declared" }] : []),
          // TD-150 批A（T2）：闭集 marker 挂到合成 run.completed 上——
          // hasEvidence 零证据失败的 detail 升级为区分性文案。签名与
          // "checkScorecard 不读 transcript 文件"契约不变。
          { type: "run.completed", ...(doneMarker ? { completionMarker: doneMarker } : {}) },
        ];
        const scResult = await checkScorecard({
          events: scorecardEvents,
          cwd: this.effectiveCwd,
          rules: this.scorecardRules,
          // 决定 0072：退出码推断只对声明"能产出命令退出码证据"的 backend 启用。
          inferCommandExitCode: this.backend?.reportsCommandExitCode === true,
        });
        await this.transcript.append("scorecard.checked", {
          passed: scResult.passed,
          checks: scResult.checks,
        });
        if (!scResult.passed) {
          const detail = scResult.checks
            .filter((c) => !c.passed)
            .map((c) => `${c.name}: ${c.detail ?? "failed"}`)
            .join("; ");
          // P4 决策C：warn-only。记 warn 事件但不转 failed，继续走 completed。
          if (this.scorecardRules.mode === "warn") {
            await this.transcript.append("scorecard.warn", { detail, checks: scResult.checks });
          } else {
            await this.transcript.append("run.error", { phase: "scorecard", detail });
            const tResult = await this._transition(this.state, "failed", STATE_CHANGE_REASON.scorecard_failed);
            await this._runCleanup();
            if (!tResult.accepted) return _loserResult(tResult.state, { messages, evidence, metrics, scorecard: scResult });
            // TD-150 批A（T3）：交付类 + completed_empty + scorecard 门拦下 →
            // no_effect 告警（fire-and-forget，防重；告警失败不影响终态）。
            this._raiseNoEffectAlert(doneMarker,
              "delivery run rejected by scorecard gate — backend produced no model work");
            return _loserResult("failed", { messages, evidence, metrics, scorecard: scResult });
          }
        }
      }
      // TD-99：run.completed 与 completed state_change 同批原子提交（factEvents）。
      // rejected 时不留 run.completed fact。
      // TD-103 Phase 3A: delivery packaging before terminal completion.
      if (this.deliveryContext && !this._deliveryPackaged) {
        this._deliveryPackaged = true;
        // Re-check external terminal before packaging
        const preTerminal = await this._externalTerminalState();
        if (preTerminal) {
          this.state = preTerminal;
          await this._runCleanup();
          return _loserResult(preTerminal, { messages, evidence, metrics });
        }

        const deliveryResult = await this._finalizeDelivery();
        if (deliveryResult.success) {
          // Packaging succeeded — delivery_created as attemptEvent (always written, even if
          // transition rejected), run.completed as factEvent (only on accepted).
          // This eliminates the orphan-delivery-commit window: no matter what happens to
          // the transition, the delivery fact is in the same atomic batch.
          const tResult = await this._transition(this.state, "completed", STATE_CHANGE_REASON.done, {
            attemptEvents: [
              { type: "run.delivery_created", payload: { delivery: deliveryResult.ref } },
            ],
            factEvents: [{
              type: "run.completed",
              payload: {
                backendSessionId: this.result.backendSessionId,
                messageCount: messages.length,
                ...(doneMarker ? { completionMarker: doneMarker } : {}),
              },
            }],
          });
          await this._runCleanup();
          if (!tResult.accepted) {
            // Race lost — delivery_created was written as attemptEvent (atomic with rejection).
            return _loserResult(tResult.state, { messages, evidence, metrics, delivery: deliveryResult.ref });
          }
          // TD-103 Phase 3B: verify the delivery AFTER completion + cleanup.
          // Run terminal stays completed regardless of verification outcome.
          const verifiedRef = await this._verifyDeliveryResult(deliveryResult.ref);
          const baseResult = _loserResult("completed", { messages, evidence, metrics, delivery: verifiedRef.delivery });
          if (verifiedRef.outcome === "failed") {
            return { ...baseResult, verificationFailed: true };
          }
          if (verifiedRef.outcome === "unavailable") {
            return { ...baseResult, verificationUnavailable: true };
          }
          return { ...baseResult, verificationFailed: false };
        } else {
          // Packaging failed — delivery_failed as attemptEvent (always written),
          // run.error as factEvent (only on accepted).
          return await this._finalizeDeliveryFailure(deliveryResult, messages, evidence, metrics, doneMarker);
        }
      }

      // Non-delivery completed path (existing behavior, unchanged)
      const tResult = await this._transition(this.state, "completed", STATE_CHANGE_REASON.done, {
        factEvents: [{
          type: "run.completed",
          payload: {
            backendSessionId: this.result.backendSessionId,
            messageCount: messages.length,
            ...(doneMarker ? { completionMarker: doneMarker } : {}),
          },
        }],
      });
      await this._runCleanup();
      // TD-99：若输给先到的终态，返回与现有终态一致的结果。
      if (!tResult.accepted) return _loserResult(tResult.state, { messages, evidence, metrics });
      return _loserResult("completed", { messages, evidence, metrics });
    }
    if (doneReason === "failed") {
      // TD-95 #5 复盘：backend 崩了但证据可能已齐（worker 写了文件 + 跑了测试 exit0）。
      // 终态仍 failed（不撒谎——backend 确实崩了），但写 run.evidence_audit 让 Lead 知道
      // "证据其实通过了，任务可能做对了，需人工确认"。诊断靠 Lead，不自动改终态。
      const auditResult = _auditEvidenceOnFailure(evidence, messages);
      if (auditResult.passed) {
        await this.transcript.append("run.evidence_audit", {
          passed: true,
          note: "backend failed but evidence passed (file_written/command exit0 present) — task may be correct, verify manually",
          checks: auditResult.checks,
        });
      }
      await this.transcript.append("run.error", { phase: "wait", error: doneError ?? "unknown" });
      const tResult = await this._transition(this.state, "failed", STATE_CHANGE_REASON.backend_error);
      await this._runCleanup();
      // TD-99：failed claim 若输给先到的 aborted/completed/timed_out，不再 throw failed；
      // 返回与现有终态一致的结构化结果（loser 不改终态）。
      if (!tResult.accepted) return _loserResult(tResult.state, { messages, evidence, metrics });
      throw new Error(doneError ?? "backend reported failure");
    }
    // M10-pre3 closeout (P1-D / honesty discipline): the fallthrough below
    // previously ALWAYS wrote run.timed_out whenever doneReason was neither
    // "completed" nor "failed". That fabricated a timeout even when no deadline
    // timer existed and no abort happened — e.g. a backend whose event stream
    // simply ended without emitting a done event. That is dishonest: timed_out
    // must mean a wall-clock deadline fired.
    //
    // ADR-0030（TD-151）收紧：定时器不再 abort、不再产生 timed_out，此分支的
    // 前提（timedOut === true）已不存在——流结束且无 done 一律是诚实的
    // backend_stream_ended failed（复用既有 failed 终态仲裁，无第二终态）。
    //   - doneReason === null（流结束无 done，无 abort）→ failed，reason
    //     "backend_stream_ended"。
    if (doneReason === null) {
      await this.transcript.append("run.error", { phase: "wait", error: "backend stream ended without done" });
      const endedResult = await this._transition(this.state, "failed", STATE_CHANGE_REASON.backend_stream_ended);
      await this._runCleanup();
      if (!endedResult.accepted) return _loserResult(endedResult.state, { messages, evidence, metrics });
      throw new Error("backend stream ended without done");
    }
    // M12-11 RED FLAG B: an unknown non-null done reason is a backend failure,
    // NOT a timeout. The fallthrough previously ALWAYS wrote run.timed_out for
    // any truthy doneReason that was neither "completed" nor "failed" — so a
    // backend that emitted done("cancelled"/"stream_error"/…) with NO deadline
    // timer was mislabeled as a WAO execution deadline, and a Lead could infer
    // WAO stopped the worker when it did not.
    //
    // It now fails closed: transition to failed with a safe closed-set reason
    // (backend_unknown_reason), record a safe run.error, and throw — exactly
    // like the done(failed) / backend_stream_ended paths. The raw backend
    // reason (doneReason) is NEVER echoed on the wire or in the transition
    // reason; only the safe closed-set label is recorded. ADR-0030（TD-151）
    // 起 wait 路径的任何分支都不再产生 run.timed_out（定时器已是纯通知器）；
    // 该事件类型只存在于 legacy 转录读取。
    await this.transcript.append("run.error", {
      phase: "wait",
      error: "backend stream ended with unknown done reason",
    });
    const unknownResult = await this._transition(this.state, "failed", STATE_CHANGE_REASON.backend_unknown_reason);
    await this._runCleanup();
    if (!unknownResult.accepted) {
      return _loserResult(unknownResult.state, { messages, evidence, metrics });
    }
    throw new Error("backend stream ended with unknown done reason");
    } finally {
      try { await this._runCleanup(); } catch { /* TD-234 兜底：不遮蔽原始错误 */ }
    }
  }

  async abort(reason = STATE_CHANGE_REASON.user) {
    this._removeFromManager();
    await this._abortInternal(reason);
  }

  /**
   * 从 RunManager 的 activeRuns 移除自己。幂等：只执行一次。
   * 防止 waitForCompletion 错误路径与 abort 路径同时触发导致 onRemove 被调两次。
   */
  _removeFromManager() {
    if (this._removed) return;
    this._removed = true;
    if (this.onRemove) this.onRemove();
  }

  async _externalTerminalState() {
    try {
      const events = await readTranscript(this.transcript.filePath);
      // R20 (TD-128 M6，交付丢失向量)：外部终态采纳绑定到本 run runId
      // （this.transcript.context.runId——合法写入车道 stop/abort/backgroundRunner
      // 均经 JsonlTranscript 落盘、每行带 runId 信封，绑定对合法写入透明）。
      // 语义 = 不可归属（外 run 信封 / 无信封裸行 / 零绑定事件）→ 不采纳
      // （null），落回本 run 自身的终态化路径（done(failed)→failed、
      // done(completed)→交付打包等），fail-closed 方向（R18 W3 resume 终态门
      // 注释先例）。修复前 :2192 的无绑定采纳是交付丢失向量：append-only 尾部
      // 的外 run 伪终态行曾使 preTerminal 采纳 → 跳过 _finalizeDelivery → run
      // 以 completed-ish 收场而交付物从未打包；:2080 的流后采纳同受绑定保护
      // （外 run 伪 aborted 不再被采纳为外部终态）。
      const state = findState(events.filter((e) => e && e.runId === this.transcript.context.runId));
      return TERMINAL_STATES.includes(state) ? state : null;
    } catch {
      return null;
    }
  }

  /**
   * TD-239 残余收口（告警落点，同 runStop TD-233 修法）：本 Run 全部告警的
   * logPath 统一跟随实际写转录的目录 dirname(transcript.filePath)——覆盖
   * start/resume/runDir override 三形态（transcript 创建点均先 resolve 再
   * join，filePath 恒绝对路径），绝不回落 config.runDir 或进程 cwd。
   * transcript 在八处调用点理论上必在（都在有转录的 run 生命周期内，且各自
   * 上游已有 transcript 操作先行）；万一不可得，fail-safe 回落原 config.runDir
   * 路径，不引入新失败面。
   */
  _alertsLogPath() {
    const dir = this.transcript?.filePath
      ? dirname(this.transcript.filePath)
      : this.config.runDir;
    return join(dir, "ALERTS.log");
  }

  /**
   * TD-150 批A（T3）：交付类 run 的 completed_empty 失败出口告警（level=no_effect）。
   * 触发条件（双席定稿）：交付类 run + doneMarker==="completed_empty" + 失败出口
   * 终态 failed（scorecard 门拦或打包失败两种形态）。非交付 run 不警（咨询类已有
   * await_result 同步投影）；无 marker 不警；每 run 至多一次（防重）。
   * fire-and-forget：告警失败绝不影响终态（budget 先例、alerts.js 铁律）。
   */
  _raiseNoEffectAlert(marker, message) {
    if (!this.deliveryContext
      || marker !== "completed_empty"
      || this._noEffectAlertRaised) {
      return;
    }
    this._noEffectAlertRaised = true;
    raiseAlert("no_effect", message,
      { runId: this.runId, logPath: this._alertsLogPath() },
    ).catch(() => { /* 告警失败不影响终态 */ });
  }

  /**
   * TD-103 Phase 3A: finalize delivery by calling the packager.
   * Returns {success:true, ref} or {success:false, error:{code, message, errorClass?}}
   * (errorClass: optional closed-set environment class — SSOT src/deliveryErrorClass.js;
   * key absent, not null, when unclassifiable).
   * Never throws — packaging failures are structured results.
   * @returns {Promise<{success:true, ref:object}|{success:false, error:{code, message, errorClass?}}>}
   */
  async _finalizeDelivery() {
    try {
      const ref = await this._packageDeliveryFn(this.deliveryContext);
      return { success: true, ref };
    } catch (err) {
      return { success: false, error: this._deliveryErrorFields(err) };
    }
  }

  /**
   * 打包（或只读候选检查）错误 → run.delivery_failed 的 error 字段（既有形状）。
   * @private
   */
  _deliveryErrorFields(err) {
    // Preserve DeliveryError.deliveryCode when present; map unknown to delivery_error.
    const code = err?.deliveryCode ?? "delivery_error";
    // Sanitize message — no stack traces or stderr leakage
    const message = _sanitizeDeliveryMessage(err?.message ?? "unknown delivery error");
    // 结构化属性 → 闭集环境类别（index.lock/文件锁/权限/磁盘/spawn/超时/退出码；
    // 只读结构化属性，不读消息原文）。分不出时 errorClass 键缺席（absent 非 null）。
    const errorClass = classifyDeliveryError(err, {
      worktreePath: this.deliveryContext?.worktreePath,
    })?.errorClass ?? null;
    // 第 135 批续修 4（决定 0130 修订条）：重置发生在打包中途时，失败路径也
    // 要把这份有界事实带进 run.delivery_failed——随 delivery.js 以不可枚举
    // 属性挂在错误对象上（绝不经 JSON 序列化外漏），此处显式读出。
    const stagedResetPaths = Array.isArray(err?.stagedResetPaths)
      ? err.stagedResetPaths
      : null;
    const stagedResetTruncated = stagedResetPaths && err.stagedResetTruncated === true;
    return {
      code,
      message,
      ...(errorClass ? { errorClass } : {}),
      ...(stagedResetPaths ? { stagedResetPaths, ...(stagedResetTruncated ? { stagedResetTruncated: true } : {}) } : {}),
    };
  }

  /**
   * 交付失败终态（既有形状）：run.delivery_failed 作为 attemptEvent 恒写，
   * run.error 作为 factEvent 仅在转移 accepted 时写。打包失败与 worker 提问的
   * 只读候选检查失败（越界/漂移/读不出）共用这一处。
   * @private
   */
  async _finalizeDeliveryFailure(deliveryResult, messages, evidence, metrics, doneMarker) {
    const errCode = deliveryResult.error.code;
    const errMsg = deliveryResult.error.message;
    // TD-150 批A（T1）：doneMarker 存在时事件携带 completionMarker
    // （absent 非 null，仓库惯例），且 delivery_failed 的 message 升级为
    // 区分性文案——打包失败且 worker 未产生模型工作。PACKAGING_FAILURE_CODES
    // 与诊断码闭集零变更；result.deliveryError 仍透传 sanitized 原文。
    // 空 diff 且 worker 的最终回复按合同上报了越界停手：这是"明确拒绝并说明了
    // 原因"，不是"什么都没做"——事件携带闭集标记 workerDeclared（absent 非
    // null；不带路径/理由自由文本），诊断面据此区分。失败码闭集零变更。
    const workerDeclared = errCode === "empty_diff" && declaredScopeExpansion(messages)
      ? WORKER_DECLARED_SCOPE_EXPANSION
      : null;
    // 打包环境类别（闭集投影，absent 非 null）：只来自错误对象的结构化
    // 属性，不回显消息原文；deliveryCode 与各闭集零变更。
    const errorClass = deliveryResult.error.errorClass ?? null;
    const failedMessage = doneMarker
      ? `${errMsg} — packaging failed and the worker produced no model work`
      : workerDeclared
        ? `${errMsg} — the worker stopped on purpose and reported SCOPE_EXPANSION_REQUIRED (its final message states the path and reason)`
        : errMsg;
    const tResult = await this._transition(this.state, "failed", STATE_CHANGE_REASON.delivery_failed, {
      attemptEvents: [
        {
          type: "run.delivery_failed",
          payload: {
            deliveryCode: errCode,
            message: failedMessage,
            ...(doneMarker ? { completionMarker: doneMarker } : {}),
            ...(workerDeclared ? { workerDeclared } : {}),
            ...(errorClass ? { errorClass } : {}),
            // 第 135 批续修 4：打包中途发生过索引重置时，失败事件也带这份
            // 有界事实（仓库相对路径；absent 非 null）。
            ...(deliveryResult.error.stagedResetPaths
              ? { stagedResetPaths: deliveryResult.error.stagedResetPaths,
                  ...(deliveryResult.error.stagedResetTruncated ? { stagedResetTruncated: true } : {}) }
              : {}),
          },
        },
      ],
      factEvents: [{
        type: "run.error",
        payload: {
          phase: "delivery",
          deliveryCode: errCode,
          ...(doneMarker ? { completionMarker: doneMarker } : {}),
          ...(workerDeclared ? { workerDeclared } : {}),
          ...(errorClass ? { errorClass } : {}),
        },
      }],
    });
    await this._runCleanup();
    if (!tResult.accepted) {
      // Race lost — delivery_failed was written as attemptEvent (atomic with rejection).
      return _loserResult(tResult.state, {
        messages, evidence, metrics,
        deliveryError: { code: errCode, message: errMsg },
      });
    }
    // TD-150 批A（T3）：交付类 + completed_empty + 打包失败 → no_effect 告警。
    this._raiseNoEffectAlert(doneMarker,
      `delivery packaging failed (${errCode}) and worker produced no model work`);
    return _loserResult("failed", {
      messages, evidence, metrics,
      deliveryError: { code: errCode, message: errMsg },
    });
  }

  /**
   * TD-103 Phase 3B: verify a delivered DeliveryRef.
   * Runs after terminal completed + cleanup. Appends verification event to transcript.
   * Never changes run terminal state.
   * @param {object} deliveryRef — the committed DeliveryRef from packaging
   * @returns {Promise<{delivery: object, outcome: string}>}
   */
  async _verifyDeliveryResult(deliveryRef) {
    // TD-103 Phase 3B concurrency final closeout.
    //
    // Concurrency invariants (verified by RED→GREEN with real concurrent calls):
    //   1. The verifier computation runs exactly once regardless of caller
    //      count. All concurrent callers share _verificationComputePromise.
    //   2. The outcome append runs at most once successfully. Concurrent
    //      callers share _verificationAppendPromise. On failure, all waiters
    //      receive the same error; the promise is cleared so an explicit
    //      retry can re-attempt the append without re-running the verifier.
    //   3. The outcome event must be on disk before we report success.
    //   4. No "unrecorded pass" fallback — ever.
    //   5. DeliveryError(artifact_mismatch) from the verifier propagates as-is
    //      (it is a known proof failure, not an internal crash). Only truly
    //      unknown verifier exceptions map to execution_error.

    // Fast path: already recorded on disk.
    if (this._verificationRecorded) {
      return this._recordedVerificationResult;
    }

    // Phase 1: compute the verifier result exactly once across all callers.
    if (!this._verificationComputePromise) {
      this._verificationComputePromise = this._computeVerification(deliveryRef);
    }
    // _computeVerification always resolves to a result object:
    //   - normal result from verifyDeliveryFn
    //   - DeliveryError → failed result preserving failureCode (not re-thrown)
    //   - unknown error → execution_error result (not re-thrown)
    // Only transcript append failures (Phase 2) propagate to callers.
    const result = await this._verificationComputePromise;

    // Phase 2: append the outcome event — coalesce concurrent appends.
    if (!this._verificationAppendPromise) {
      this._verificationAppendPromise = this._appendVerificationOutcome(result);
    }
    try {
      await this._verificationAppendPromise;
    } catch (err) {
      // Append failed — clear the promise so an explicit retry can re-attempt.
      // All concurrent waiters received the same error via the shared promise.
      this._verificationAppendPromise = null;
      throw err;
    }

    // Phase 3: append succeeded — mark as recorded and return.
    // _verificationRecorded was set inside _appendVerificationOutcome before
    // the promise resolved, so this is a belt-and-suspenders check.
    if (this._verificationRecorded) {
      return this._recordedVerificationResult;
    }
    // Should not reach here — _appendVerificationOutcome sets _verificationRecorded.
    return result;
  }

  /**
   * Run the verifier exactly once. Always resolves to a result object:
   *   - normal result from verifyDeliveryFn
   *   - DeliveryError → failed result preserving the original failureCode
   *     (e.g. artifact_mismatch). Not re-thrown, not downgraded to execution_error.
   *   - unknown error → execution_error result (not re-thrown).
   *
   * Strict DeliveryError identification via instanceof — does not accept
   * forged objects with name/code fields.
   *
   * @param {object} deliveryRef
   * @returns {Promise<object>} resolved result object (never throws)
   */
  async _computeVerification(deliveryRef) {
    try {
      // M12-13: forward the persisted per-command execution budget to the
      // verifier. Absent → empty opts (the verifier's default applies); the
      // persisted value is authoritative — never widened, never retried.
      const verifyOpts = this.deliveryContext
        && Object.prototype.hasOwnProperty.call(this.deliveryContext, "verificationTimeoutMs")
        ? { timeoutMs: this.deliveryContext.verificationTimeoutMs }
        : {};
      // R23-F/B Round B (TD-130): production verification enters the machine
      // serialization gate — but ONLY when this manager relies on the DEFAULT
      // verifier. Injected verifyDeliveryFn (every existing test, internal
      // reuse) must never contend for the real machine lease during npm test.
      // createCallerGate also folds in the kill switch + anti-self-lock HELD
      // guard; null ⇒ byte-identical opts shape as before (zero drift).
      const gate = createCallerGate({
        usesDefaultVerifier: this._verifyDeliveryFn === defaultVerifyDelivery,
        // RunManager 无 lead session 概念（lineage 键属 runContinue 语义），诚实置空。
        identity: { owner: "RunManager._verifyDeliveryResult", runId: this.runId, agentId: this.agentId, sessionId: null },
      });
      const result = await this._verifyDeliveryFn(deliveryRef, {
        ...verifyOpts,
        ...(gate ? { gate } : {}),
      });
      this._pendingVerificationResult = result;
      return result;
    } catch (err) {
      // Known DeliveryError proof failure (artifact_mismatch, etc.) —
      // preserve the failureCode in a structured failed result.
      // Do NOT downgrade to execution_error, do NOT re-throw.
      if (err instanceof DeliveryError) {
        const failureCode = err.deliveryCode;
        const safeRef = {
          ...deliveryRef,
          verification: {
            ...deliveryRef.verification,
            status: "failed",
            failureCode,
            verifiedCommit: deliveryRef.deliveryCommit,
            results: [],
          },
        };
        const mapped = { delivery: safeRef, outcome: "failed", failureCode };
        this._pendingVerificationResult = mapped;
        return mapped;
      }
      // Unknown internal exception → map to safe execution_error result.
      // No stack/message/stderr leakage.
      const safeRef = {
        ...deliveryRef,
        verification: {
          ...deliveryRef.verification,
          status: "failed",
          failureCode: "execution_error",
          verifiedCommit: deliveryRef.deliveryCommit,
          results: [],
        },
      };
      const mapped = { delivery: safeRef, outcome: "failed", failureCode: "execution_error" };
      this._pendingVerificationResult = mapped;
      return mapped;
    }
  }

  /**
   * Append the verification outcome event to the transcript.
   * Sets _verificationRecorded + _recordedVerificationResult on success.
   * Throws on append failure (callers clear _verificationAppendPromise to
   * allow retry).
   * @param {object} result — the computed verifier result
   */
  async _appendVerificationOutcome(result) {
    const eventType = result.outcome === "passed"
      ? "run.delivery_verification_passed"
      : result.outcome === "failed"
        ? "run.delivery_verification_failed"
        : "run.delivery_verification_unavailable";

    await this.transcript.append(eventType, { delivery: result.delivery });

    // Successfully on disk — safe to mark as final.
    this._verificationRecorded = true;
    this._recordedVerificationResult = result;
  }

  /** 终态时清理 worktree（ephemeral 策略）。幂等，失败不阻塞。 */
  async _runCleanup() {
    // M12-16: a correctable run must leave NO correction request stranded. On
    // every terminal branch, atomically reject every still-outstanding
    // (pending/claimed) correction as terminal_race (the provider finished
    // before the queued turn could be delivered). This runs BEFORE the session
    // abort so the rejection is durable regardless of abort outcome. Best-effort
    // (never blocks terminal) and runs at most once.
    if (this.correctable && !this._correctionsClosed) {
      this._correctionsClosed = true;
      try {
        await this.transcript.rejectOutstandingCorrections({ reason: "terminal_race" });
      } catch { /* best-effort: never block terminal */ }
    }
    // 会话兜底 abort（事故修复 2026-06-17）：无论哪条终态路径（completed/failed/
    // timed_out/user-abort），清理时都必须向 serve 端 session 发送 abort。
    // HTTP 类 backend 的 session 不一定随 run 结束自行死——
    // 对无限多轮模型（DeepSeek-v4-flash）会持续烧 token 直到 quota 耗尽。
    // handle.abort 幂等：user-abort 路径已调过则 _sessionKilled 挡住重复调用；
    // 进程式 backend abort 是 no-op（进程已死），不报错。
    if (!this._sessionKilled) {
      this._sessionKilled = true;
      try {
        await this.handle?.abort?.();
      } catch {
        // 兜底 abort 失败不影响已定的终态（和 _abortInternal 一致：状态机以意图为准）
      }
      // C6（TD-38，审计 P0 收口）：serve 类 backend 的 abort 可能虚假成功（06-18 事故根因）。
      // _runCleanup 是 waitForCompletion 终态后的兜底路径（TD-35 修），此处的 abort 同样要验证。
      // 复用 verifyStopQuiet：abort 后轮询 session/message，未停则标记 + 告警（不阻断终态）。
      // 只对有 session/messages 方法的 backend（serve 类）验证；进程式（claude-code/codex）
      // abort 是 no-op 且进程已死，跳过验证。
      await this._verifyStopQuietIfCapable().catch(() => { /* 验证失败不影响终态 */ });
    }
    // 生图产出清单：停止验证之后（worker 不再写目录）、工作树释放之前。best-effort、幂等。
    await this._collectRunOutputs();
    // TD-250（A1，决定 0056）：能力声明 backend 的终态上游会话卫生——best-effort、
    // 幂等（_upstreamSessionReleased 单发）、任何失败吞掉绝不影响已定终态。放在
    // 停止验证之后（先删会话会让 verifyStopQuiet 的探针 404，虚报
    // stop_unverified）、_cleanup 段之前（与进程/工件回收无耦合，次序无偏好）。
    await this._releaseUpstreamSession();
    // TD-251 W1a（决定 0057）：readOnly ephemeral 树的延迟释放——同样在停止验证
    // 之后、best-effort、幂等。停止未确认（stop_unverified/probe 缺席）→ 留树
    // （迟到收取窗口），周期普查兜底。
    await this._releaseDeferredWorktree();
    // 终态零丢失自动回收（只删树，分支一律保留）：同一位置（停止验证之后、
    // cleanup_done 之前），处理 W1a 之外的 persistent 隔离树。best-effort、幂等，
    // 事件追加失败不改写终态、不虚报释放。
    await this._releaseTerminalWorktree();
    if (this._cleaned || !this._cleanup) return;
    this._cleaned = true;
    try {
      await this._cleanup();
      await this.transcript.append("run.cleanup_done", {});
    } catch (error) {
      await this.transcript.append("run.cleanup_error", { error: error.message });
    }
  }

  /**
   * 生成产出清单的收口调用（规则见 run/runOutputs.js）。非生成类任务、backend 没声明产出目录
   * 时什么都不做；单发防重；任何失败吞掉，绝不影响已定的终态。
   * 已知局限：终态写入后、清单写入前崩溃，恢复时不补记清单（这一轮无产出清单，看板退回读交付）。
   */
  async _collectRunOutputs() {
    if (this._outputsCollected) return;
    this._outputsCollected = true;
    if (!isGenerationTaskType(this.taskType) || !this.runsRoot) return;
    try {
      let events = [];
      try {
        events = (await readTranscript(this.transcript.filePath)).filter((e) => e && e.runId === this.runId);
      } catch { /* 读不到转录：按尚无已落盘清单与绑定会话处理 */ }
      // 已落盘过 run.outputs 的运行不再覆盖写第二条（例如终态后崩溃恢复再进清理）。
      if (readRunOutputs(events, this.runId) !== null) return;
      let providerSessionId = null;
      for (const reader of [this.handle?.observedSessionId, this.handle?.providerSessionId]) {
        try {
          const value = reader?.call(this.handle);
          if (typeof value === "string" && value.length > 0) { providerSessionId = value; break; }
        } catch { /* 下一个来源 */ }
      }
      if (providerSessionId === null) {
        const bound = events.filter((e) => e.type === PROVIDER_SESSION_BOUND_EVENT).at(-1);
        if (typeof bound?.providerSessionId === "string") providerSessionId = bound.providerSessionId;
      }
      const effectiveAgent = this.agent && typeof this.agent === "object"
        ? { ...this.agent, ...(this.effectiveCwd ? { cwd: this.effectiveCwd } : {}) }
        : (this.effectiveCwd ? { cwd: this.effectiveCwd } : undefined);
      await collectRunOutputs({
        backend: this.backend,
        agent: effectiveAgent,
        resolvedCredentials: this._resolvedCredentials,
        providerSessionId,
        events,
        baseline: this._outputsBaseline,
        runsRoot: this.runsRoot,
        runId: this.runId,
        transcript: this.transcript,
      });
    } catch { /* best-effort */ }
  }

  /**
   * TD-250（A1，决定 0056）：终态上游会话卫生（kimi-web 首个声明者，能力位
   * supportsSessionRelease + backend.releaseSession；共享编排只读能力，不按
   * runtime 名分支——不变量 3）。门与事件合同（双席会审 consult_20261010220638436s4gchx）：
   *   - 门1（routing）：sessionReuse routing 在场（lead_workspace 复用轮 /
   *     continuable 线系根 / resume 轮）→ 跳过——线系可能续接，事件
   *     run.upstream_session_delete_skipped {reason:"routing"}。谓词与
   *     provider-session 绑定事实的写侧（上方 this.sessionReuse &&）同源。
   *   - 门2（completed-only）：this.state !== "completed" → 跳过
   *     {reason:"not_completed"}。this.state 是转录仲裁已接受的终态（非本地
   *     分支意见——被拒迁移回落 tResult.state）；failed/aborted 的上游轮可能
   *     仍在跑或已跑完未收，serve events 文件是迟到收取 SOP 的取证源，删了
   *     即毁证（Owner 亲自纠正过的场景：久等≠失败）。
   *   - busy 预探针在 backend 内部（releaseSession 闭集结果 skipped_busy）。
   *   - 事件族一果一名（库内惯用法 run.stop_verified/run.cleanup_done 同款，
   *     投影图是 type→label 盲载荷——outcome 字段上不了面）：deleted /
   *     already_gone / delete_skipped{reason} / delete_failed{reason[,code]}。
   *     恰好一条（能力在场且有 backendSessionId 的 run；pre-spawn 终态路径
   *     无会话，零事件——合同）。backendSessionId 是审计锚（回链 serve events
   *     文件与清扫器）；载荷绝无 token/上游回显。
   *   - 崩溃窗口（删完、事件未落盘）接受零条事实——清扫器遇 40401 记
   *     already_gone，合同内闭环。
   */
  async _releaseUpstreamSession() {
    if (this._upstreamSessionReleased) return;
    this._upstreamSessionReleased = true;
    try {
      if (this.backend?.supportsSessionRelease !== true
        || typeof this.backend?.releaseSession !== "function") {
        return;
      }
      const sessionId = this.result?.backendSessionId ?? this.handle?.backendSessionId;
      if (typeof sessionId !== "string" || sessionId.length === 0) return;
      let eventType;
      let payload;
      if (this.sessionReuse) {
        eventType = "run.upstream_session_delete_skipped";
        payload = { backendSessionId: sessionId, reason: "routing" };
      } else if (this.state !== "completed") {
        eventType = "run.upstream_session_delete_skipped";
        payload = { backendSessionId: sessionId, reason: "not_completed" };
      } else {
        const res = await this.backend.releaseSession(this.agent, sessionId);
        if (res?.outcome === "deleted") {
          eventType = "run.upstream_session_deleted";
          payload = { backendSessionId: sessionId };
        } else if (res?.outcome === "already_gone") {
          eventType = "run.upstream_session_already_gone";
          payload = { backendSessionId: sessionId };
        } else if (res?.outcome === "skipped_busy") {
          eventType = "run.upstream_session_delete_skipped";
          payload = { backendSessionId: sessionId, reason: "busy" };
        } else {
          const reason = ["bad_request", "timeout", "http_error", "upstream_rejected"]
            .includes(res?.reason) ? res.reason : "http_error";
          payload = { backendSessionId: sessionId, reason };
          if (Number.isInteger(res?.code)) payload.code = res.code;
          eventType = "run.upstream_session_delete_failed";
        }
      }
      await this.transcript.append(eventType, payload);
    } catch {
      // best-effort：卫生失败绝不影响终态、绝不阻断后续 _cleanup。
    }
  }

  /**
   * TD-251 W1a（决定 0057）：readOnly ephemeral 树的延迟释放。门（双席会审
   * consult_202610110709306023ro7zi 修正案）：
   *   - 停止确认（sol 反例：WAO 终态≠worker 已停）——_stopQuietConfirmed 由
   *     _verifyStopQuietIfCapable 的 stop_verified 腿置真；未确认（含 probe
   *     缺席/失败）→ 留树（迟到收取窗口），周期普查（.dev 脚本）兜底。
   *   - 单发防重（_deferredWorktreeHandled，_runCleanup 多路径进入同 A1 纪律）。
   *   - best-effort：removeWorktree 自吞错且恒 resolve——成功判定 = 事后
   *     existsSync 为假（opus Q2-3 同款"不抛错≠已删除"纪律）。
   *   - 事件族与 W1b（验收放树）共用 run.worktree_* 四件套（一果一名；读侧
   *     只读 run.started 的绑定事实，观察投影不依赖实体树——sol 核）。
   *   - 分支（TD-260 / 0062 丙′修订）：树释放成功后回收零独有分支——
   *     accepted/违规 commit 可达性靠"有独有提交则保留"维持（opus Q2-7 边界
   *     收窄；readOnly 只是声明不强制，独有提交=必须保留的证据）。删除判定
   *     在 isolation.recycleRunBranch（第四道门），交付分支不走此路径
   *     （deferredWorktreeRelease 只在 readOnly ephemeral 轮赋值：非复用只读轮与
   *     第 265 批起的只读续谱根——后者的克隆由 run_continue 按记录基点重建）。
   */
  async _releaseDeferredWorktree() {
    if (this._deferredWorktreeHandled) return;
    this._deferredWorktreeHandled = true;
    if (!this.deferredWorktreeRelease) return;
    if (this.deferredWorktreeForm === "private_clone") {
      // 决定 0102：私有克隆的延迟释放——停止未确认的门在前（照旧记 skipped）；
      // 其余交共用处置原语（先查后删）。0062 的链接树分支回收不适用：分支活在
      // 克隆里，源仓没有登记也没有分支。全程 best-effort，绝不改终态。
      try {
        if (!this._stopQuietConfirmed) {
          await this.transcript.append("run.worktree_release_skipped", { reason: "stop_unconfirmed" });
        } else {
          await disposeReadOnlyClone({
            clonePath: this.deferredWorktreeRelease,
            branch: `wao/${this.runId}`,
            baseCommit: this.deferredWorktreeBaseCommit,
            sourceCwd: this.agent?.cwd,
            transcript: this.transcript,
            probeFn: this.probeReadOnlyCloneForRelease,
            removeFn: this.removeReadOnlyCloneForRelease,
          });
        }
      } catch { /* 双重失败：吞掉，绝不影响终态 */ }
      return;
    }
    let released = false;
    try {
      let eventType = null;
      let payload = {};
      if (!this._stopQuietConfirmed) {
        eventType = "run.worktree_release_skipped";
        payload = { reason: "stop_unconfirmed" };
      } else if (!existsSync(this.deferredWorktreeRelease)) {
        eventType = "run.worktree_already_gone";
      } else {
        await this.removeWorktreeForRelease(this.deferredWorktreeRelease);
        if (existsSync(this.deferredWorktreeRelease)) {
          eventType = "run.worktree_release_failed";
          payload = { reason: "still_present" };
        } else {
          eventType = "run.worktree_released";
        }
      }
      if (eventType) {
        await this.transcript.append(eventType, payload);
        // sol 审核条款：released 事实以 append 成功为准（写盘失败被吞后不得
        // 进入分支删除——"released 事实后才回收"才真正成立）。already_gone 同为
        // 停止确认后的回收开放路径（opus 审核条款）。
        released = eventType === "run.worktree_released" || eventType === "run.worktree_already_gone";
      }
    } catch {
      // best-effort：意外抛错路径统一 existsSync 复检收口（席位评审附评 3——
      // "抛错≠完好如初"，可能已半删；与 still_present 同型上报，普查按可疑处理）。
      released = false;
      try {
        if (existsSync(this.deferredWorktreeRelease)) {
          await this.transcript.append("run.worktree_release_failed", { reason: "still_present" });
        }
      } catch { /* 双重失败：吞掉，绝不影响终态 */ }
    }
    if (released) {
      // TD-260（0062 丙′，审核修订）：停止确认后的释放路径（released/already_gone）
      // 之后追加分支回收。still_present 不在此列——树还在（分支多半仍被该 worktree
      // 检出，-d 自会拒绝），留待荚清扫/普查处置（TD-262）。分支回收的任何失败都
      // 不得反过来污染释放结果（独立 try，事件即事实）。
      try {
        const r = this.recycleBranchForRelease(this.agent.cwd, this.runId);
        if (r.outcome === "recycled") {
          await this.transcript.append("run.worktree_branch_recycled", {});
        } else if (r.outcome === "kept") {
          await this.transcript.append("run.worktree_branch_kept",
            r.uniqueCommits != null ? { uniqueCommits: r.uniqueCommits } : { reason: r.reason });
        }
        // absent → 无事件（分支本不存在，释放事实自足）。
      } catch { /* best-effort：吞掉，绝不影响终态 */ }
    }
  }

  /**
   * 终态零丢失自动回收（只删树，分支一律保留）。Run 终态收尾的第四条树回收
   * 路径，与 W1a（readOnly ephemeral）、验收放树（W1b）、lineage-close 并列。
   *
   * 适用对象（任一不满足 → 零事件，不是本臂的树）：
   *   - persistent 隔离树（run.started 绑定的 worktreeStrategy === "persistent"；
   *     只读 ephemeral 归 W1a，行为不变；无策略事实的 legacy 转录不碰）；
   *   - 派发时没有 sessionReuse 路由（内存路由对象与转录 run.session_reuse 事实
   *     双查——复用轮的 provider 会话 cwd 钉在树上，删了续接轮工具调用会落空）；
   *   - 不是任何 run_lineage 线系的成员（bound run.session_reuse 之外，再查
   *     bound run.background_submitted 的 rootRunId——线系成员的树由线系
   *     生命周期处置：验收放树 / lineage-close）；
   *   - 没有绑定的 run.delivery_created（打包成功的交付——undecided/
   *     rejected/accepted——一律不碰，交付树的处置权在 Lead 验收与重打包恢复；
   *     打包失败而树全净的在适用对象内，能重打包的形态树上一定有改动）。
   *
   * 删除条件（terminalWorktreeVerdict 的树侧闭集 + 此处的转录侧/运行存储侧
   * 门）全部成立才删；任一条读不出、有歧义或不成立就保留，记一条闭集原因。
   * 本方法对适用对象恰好记一条事件（事件族与 W1a/W1b 共用）：
   *   released / already_gone / skipped{reason: stop_unconfirmed|state_unproven|
   *   unproven_path|content_present|inventory_unreadable|not_tip|nested_tree_present|
   *   tree_in_use|occupancy_unprovable|worker_question_unanswered} / failed{reason: still_present}。
   *
   * 删除用 isolation.removeWorktreeNoForce（无 force、无 rmSync 兜底；失败或删
   * 后目录仍在 → still_present 保留）。分支一律保留——本臂绝不调用分支回收。
   * 与 W1a 的洁净标准不同：本臂要求内容全净（ignored 也算内容），W1a 释放只读
   * 树时不查脏。交付验证的时序由对象门结构保证：有 delivery_created 的 run 在
   * 验证还在跑/未裁决时本臂根本不评估；本臂评估的树上没有任何后续验证会跑。
   */
  async _releaseTerminalWorktree() {
    if (this._terminalWorktreeHandled) return;
    this._terminalWorktreeHandled = true;
    let wtPath = null;
    try {
      if (this.sessionReuse) return;
      const events = await readTranscript(this.transcript.filePath);
      const bound = (e) => e && e.runId === this.runId;
      const started = events.find((e) => e && e.type === "run.started" && e.runId === this.runId);
      if (typeof started?.worktreePath !== "string" || started.worktreePath.length === 0) return;
      if (started.worktreeStrategy !== "persistent") return;
      if (events.some((e) => e && e.type === "run.session_reuse" && e.runId === this.runId)) return;
      if (events.some((e) => e && e.type === "run.background_submitted" && e.runId === this.runId
        && typeof e.rootRunId === "string" && e.rootRunId !== this.runId)) return;
      if (events.some((e) => e && e.type === "run.delivery_created" && e.runId === this.runId)) return;
      wtPath = started.worktreePath;
      // 终态落盘门：本 run 绑定的持久终态已在转录上（cleanup 只在终态路径进入，
      // 此门挡住转录事实缺失/不可投影的异常形态）。
      const state = findState(events.filter(bound));
      if (!TERMINAL_STATES.includes(state)) {
        await this.transcript.append("run.worktree_release_skipped", { reason: "state_unproven" });
        return;
      }
      // 第 331a 批续修：worker 停手提问的终态一出现就留树——终态自动回收发生的这一刻
      // 不可能已有答复，不读别的转录；后续由 reclaim/prune 按答复事实回收。
      if (isWorkerQuestionTerminal(events, this.runId)) {
        await this.transcript.append("run.worktree_release_skipped", { reason: "worker_question_unanswered" });
        return;
      }
      // W1a 同款停止确认门：停止未确认 → 留树（迟到收取窗口）。
      if (!this._stopQuietConfirmed) {
        await this.transcript.append("run.worktree_release_skipped", { reason: "stop_unconfirmed" });
        return;
      }
      const verdict = terminalWorktreeVerdict({
        worktreePath: wtPath,
        runId: this.runId,
        repoCwd: typeof started.cwd === "string" && started.cwd.length > 0
          ? started.cwd : this.agent?.cwd,
      });
      if (verdict === "gone") {
        await this.transcript.append("run.worktree_already_gone", {});
        return;
      }
      if (verdict !== "ready") {
        await this.transcript.append("run.worktree_release_skipped", { reason: verdict });
        return;
      }
      // "不在使用中"门：删除前查运行存储——别的尚未终态 run 的 cwd/worktreePath
      // 落在本树上（含恰好等于树根）→ 保留（tree_in_use，带占用者 runId）。存储
      // 根缺席或任一环节读不出、判不定 → 保留（occupancy_unprovable）。扫描面与
      // 代价见 worktreeOccupiedByOtherRuns。
      if (!this.runsRoot) {
        await this.transcript.append("run.worktree_release_skipped", { reason: "occupancy_unprovable" });
        return;
      }
      const occupancy = await worktreeOccupiedByOtherRuns(this.runsRoot, this.runId, wtPath);
      if (occupancy.unprovable) {
        await this.transcript.append("run.worktree_release_skipped", { reason: "occupancy_unprovable" });
        return;
      }
      if (occupancy.inUse) {
        await this.transcript.append("run.worktree_release_skipped", { reason: "tree_in_use", byRunId: occupancy.byRunId });
        return;
      }
      const removed = await this.removeWorktreeForTerminalRelease(wtPath);
      // removeWorktreeNoForce 返回 true | false | "tree_contains_junction"（树里有链接危险、
      // 没调 git）：只有恰好 true 才算删成功——字符串原因是真值，不能判真假。
      if (removed !== true || existsSync(wtPath)) {
        await this.transcript.append("run.worktree_release_failed", { reason: "still_present" });
      } else {
        await this.transcript.append("run.worktree_released", {});
      }
      // 分支一律保留：不调用 recycleRunBranch（与 W1a 的释放后分支回收刻意不同）。
    } catch {
      // best-effort：意外抛错路径统一 existsSync 复检收口（与 W1a 同纪律——
      // 抛错≠完好如初，可能已半删；树仍在时按 still_present 上报，普查按可疑
      // 处理）。适用对象都还没判定出来的抛错（转录读不出等）→ 零事件，交普查。
      try {
        if (wtPath && existsSync(wtPath)) {
          await this.transcript.append("run.worktree_release_failed", { reason: "still_present" });
        }
      } catch { /* 双重失败：吞掉，绝不影响终态 */ }
    }
  }

  /**
   * 第 165 批（TD-394）：尽早绑定 provider 原生会话 id。
   *
   * 运行中每次收到事件或轮询拍都读一次 handle.providerSessionId()；第一次拿到
   * 非空、且与 spawn 身份不同的 id 就立刻落一条 `run.provider_session_bound`
   * （delivery 与非 delivery 同一形状——续派/预检的共享读器只认这条），不用等流
   * 结束。这样未被重放的运行在"先停再续"预检里能证明当前会话可续（codex 在
   * thread.started 就拿到 id）。被崩溃重放（run.rerun）的运行不续派。
   *
   * 边界：只对复用 run（sessionReuse）生效；非复用 run 保持恰一条 session.created；
   * 早绑不再写第二条 session.created（旧做法会盖掉带 hostPid 的停止目标）；
   * 每个 Run 至多一条早绑事实；并发调用共用同一个在途 promise，避免落两条。
   * 流结束处的补记仍走原逻辑（见 waitForCompletion 尾部）。
   */
  _bindProviderSession() {
    if (this._providerSessionBindPromise) return this._providerSessionBindPromise;
    const inFlight = this._bindProviderSessionOnce().finally(() => {
      this._providerSessionBindPromise = null;
    });
    this._providerSessionBindPromise = inFlight;
    return inFlight;
  }

  async _bindProviderSessionOnce() {
    if (!this.sessionReuse || TERMINAL_STATES.includes(this.state)) return;
    if (this._providerSessionFactWritten) return;
    if (typeof this.handle?.providerSessionId !== "function") return;
    let providerSessionId;
    try {
      providerSessionId = this.handle.providerSessionId();
    } catch {
      return;
    }
    if (typeof providerSessionId !== "string" || providerSessionId.length === 0) return;
    if (providerSessionId === this.result?.backendSessionId) return;
    if (providerSessionId === this._boundProviderSessionId) return;
    try {
      await this.transcript.append(PROVIDER_SESSION_BOUND_EVENT, {
        backend: this.result?.backend,
        backendSessionId: this.result?.backendSessionId,
        providerSessionId,
      });
    } catch {
      return; // 下个事件/轮询拍重试
    }
    this._providerSessionFactWritten = true;
    this._boundProviderSessionId = providerSessionId;
  }

  /**
   * M12-16: drain the transcript-backed correction queue. Invoked as the
   * onPollTick of the waitForCompletion event loop (the single control loop that
   * also consumes backend events — no second semantic owner) and again when a
   * `done` frame arrives. For each OUTSTANDING correction (requested, never
   * claimed), atomically claim it IN LOCK, deliver it to the live provider stdin
   * via handle.sendCorrection, then record delivered / delivery_failed. A
   * claimed-but-undelivered correction (crash window) is never re-claimed — no
   * double turn; it is rejected at the terminal cleanup. "delivered" proves byte
   * delivery, NOT model execution.
   *
   * 第 165 批（TD-394）：返回本次真正送达的条数，并把本进程的累计送达数记在
   * _correctionsDeliveredCount——waitForCompletion 用它做确定性收口计数
   *（已送达纠偏数 + 1 = 应等到的 result 帧数）。
   *
   * Never changes run state, never stops/retries/re-scopes the run (purely
   * additive transport). Best-effort: any error is swallowed so it can never
   * kill the event stream.
   */
  async _pollCorrections({ force = false } = {}) {
    if (!this.correctable || this._correctionsClosed) return 0;
    // 第 165 批（TD-394）：限频——每个 pollInterval 最多整读一次转录。轮询拍
    // 本来就按这个节奏来；done 分支的补送 force 一次，避免漏掉刚入队的纠偏。
    const interval = Number(this._correctionPollInterval ?? this.config?.pollInterval ?? 0);
    if (!force && interval > 0 && Date.now() - this._lastCorrectionPollAt < interval) return 0;
    this._lastCorrectionPollAt = Date.now();
    let deliveredNow = 0;
    let events;
    try {
      events = await readTranscript(this.transcript.filePath);
    } catch {
      return 0;
    }
    const proj = projectCorrections(events, this.runId);
    for (const [correctionId, info] of proj) {
      if (info.status !== "pending") continue; // only claim un-claimed requests
      let claim;
      try {
        claim = await this.transcript.tryClaimCorrection({ correctionId });
      } catch {
        continue;
      }
      if (!claim.claimed) continue; // already handled or terminal race
      const handle = this.handle;
      if (!handle || typeof handle.sendCorrection !== "function") {
        try {
          await this.transcript.appendCorrectionDeliveryFailed({ correctionId, reason: "send_failed" });
        } catch { /* best-effort */ }
        continue;
      }
      let res;
      try {
        res = await handle.sendCorrection(info.prompt ?? claim.prompt ?? "");
      } catch {
        res = { ok: false, reason: "send_failed" };
      }
      try {
        if (res && res.ok) {
          await this.transcript.appendCorrectionDelivered({ correctionId });
          // 第 165 批（TD-394）：确认型后端的编码器会交回 WAO uuid——记入
          // "已送达但未确认"集合，等 provider 的 isReplay 回显按同 uuid 移除。
          if (typeof res.uuid === "string" && res.uuid.length > 0) {
            this._pendingCorrectionAcks.set(res.uuid, correctionId);
          }
          deliveredNow += 1;
        } else {
          const reason = res && (res.reason === "stdin_closed" || res.reason === "send_failed")
            ? res.reason : "send_failed";
          await this.transcript.appendCorrectionDeliveryFailed({ correctionId, reason });
        }
      } catch { /* best-effort: the claim is durable, cleanup will reject if needed */ }
    }
    return deliveredNow;
  }

  /**
   * C6（TD-38）：_runCleanup 的 abort 后静默验证（仅 serve 类 backend）。
   * 判断 handle 是否有 session/messages 方法（serve 类有，进程式无）。
   * 有则复用 verifyStopQuiet 验证后台是否真停；未停写 run.stop_unverified + 告警。
   * 失败/无能力 → 降级，不阻断终态。
   */
  async _verifyStopQuietIfCapable() {
    const h = this.handle;
    if (!h) return;

    // M10-pre Batch B: process-backed workers — verify process actually died.
    // M10-pre closeout-2: the try/catch ONLY wraps the probe (verifyProcessExit).
    // The transcript append is OUTSIDE the probe catch so a write failure is never
    // misclassified as a probe_error.
    if (typeof h.isAlive === "function") {
      let probeResult;
      let probeThrew = false;
      try {
        const { verifyProcessExit } = await import("../application/processStopVerify.js");
        probeResult = await verifyProcessExit({
          isAlive: () => h.isAlive(),
          rounds: 3,
          intervalMs: 1000,
        });
      } catch {
        // Probe threw — we do NOT know if the process died. Fail-closed.
        // Never record exception message/PID/command/path/stderr.
        probeThrew = true;
      }

      if (probeThrew) {
        // Probe error path: write stop_unverified with fixed safe outcome.
        // Transcript append failure triggers an evidence-write alert — it is NOT
        // reclassified as probe_error (the probe already succeeded or failed above).
        try {
          await this.transcript.append("run.stop_unverified", {
            backend: this.result?.backend ?? "process",
            path: "_runCleanup",
            outcome: "probe_error",
          });
        } catch {
          // Transcript write itself failed — cannot record the probe_error fact.
          // Do NOT silently swallow: fire a safe evidence-write alert.
          raiseAlert("stop_unverified",
            `_runCleanup evidence write failed (run ${this.runId}): probe error unrecordable`,
            { runId: this.runId, logPath: this._alertsLogPath() },
          ).catch(() => {});
        }
        raiseAlert("stop_unverified",
          `_runCleanup process stop unverified (run ${this.runId}): probe error`,
          { runId: this.runId, logPath: this._alertsLogPath() },
        ).catch(() => {});
      } else if (probeResult.quiet) {
        // Probe succeeded: process is quiet. Write stop_verified.
        // Write failure here is an evidence-write failure, NOT a probe error —
        // do not fall through to the probe_error branch.
        // TD-262（sol 会审实锤）：确认旗以 append 成功为准——0057 合同是"停止
        // 事实成功写盘后才确认"；写盘失败仍删树=违约。旧实现先置旗再 append。
        try {
          await this.transcript.append("run.stop_verified", {
            backend: this.result?.backend ?? "process",
            path: "_runCleanup",
            roundsUsed: probeResult.roundsUsed,
          });
          this._stopQuietConfirmed = true; // TD-251 W1a：延迟树释放的停止确认旗
        } catch {
          raiseAlert("stop_unverified",
            `_runCleanup evidence write failed (run ${this.runId}): stop_verified unrecordable`,
            { runId: this.runId, logPath: this._alertsLogPath() },
          ).catch(() => {});
        }
      } else {
        // Probe succeeded: process still alive. Write stop_unverified (alive).
        try {
          await this.transcript.append("run.stop_unverified", {
            backend: this.result?.backend ?? "process",
            path: "_runCleanup",
            roundsUsed: probeResult.roundsUsed,
          });
        } catch {
          raiseAlert("stop_unverified",
            `_runCleanup evidence write failed (run ${this.runId}): stop_unverified unrecordable`,
            { runId: this.runId, logPath: this._alertsLogPath() },
          ).catch(() => {});
        }
        raiseAlert("stop_unverified",
          `_runCleanup process stop not verified (run ${this.runId}): process may still be running`,
          { runId: this.runId, logPath: this._alertsLogPath() },
        ).catch(() => {});
      }
      return;
    }

    // serve 类 backend：取 serveUrl + sessionId 用于验证
    if (typeof h.session !== "function" || typeof h.messages !== "function") {
      return;
    }
    const serveUrl = this.result?.serveUrl;
    const sessionId = this.result?.backendSessionId;
    if (!serveUrl || !sessionId) return;
    const { verifyStopQuiet } = await import("../backends/serveStopVerify.js");
    const result = await verifyStopQuiet(h, serveUrl, sessionId, {
      cwd: this.result?.cwd, rounds: 3, intervalMs: 2000,
    });
    if (result.quiet) {
      // TD-262（sol 会审实锤）：确认旗以 append 成功为准（与 process 臂同律）。
      await this.transcript.append("run.stop_verified", { backendSessionId: sessionId, path: "_runCleanup" });
      this._stopQuietConfirmed = true; // TD-251 W1a：延迟树释放的停止确认旗
    } else {
      await this.transcript.append("run.stop_unverified", {
        backendSessionId: sessionId, path: "_runCleanup", delta: result.delta, metric: result.metric,
      });
      // 告警：_runCleanup 路径的 abort 未验证，后台可能仍在烧（TD-38 缺口）
      raiseAlert("stop_unverified",
        `_runCleanup stop not verified (run ${this.runId}): backend may still be running`,
        { runId: this.runId, logPath: this._alertsLogPath() },
      ).catch(() => { /* 告警失败不影响终态 */ });
    }
  }

  async _abortInternal(reason) {
    this._aborted = true;
    // TD-163（ADR-0030 收口）：打断所有在飞 waitForCompletion 的等待控制器。
    // 事件流生成器（serve 型轮询流的 while(!signal.aborted)、进程式
    // backend 的 signal 监听）靠 signal 退出；只调 handle.abort 不保证流终止
    // （HTTP session abort 后 /message 常态返回冻结快照，轮询永不 yield）。
    // 旧定时器的 controller.abort() 兜着这一臂——定时器降级为通知器后由本路径接管。
    for (const c of this._waitControllers) {
      c.abort();
    }
    // 标记会话已被显式 abort，_runCleanup 兜底时不再重复调（幂等）
    this._sessionKilled = true;
    let abortError;
    try {
      // 优先用 handle.abort（封装了 serveUrl/sessionId），fallback 到 backend.abort
      if (this.handle?.abort) {
        await this.handle.abort();
      } else {
        await this.backend.abort(this.agent.serveUrl, this.result.backendSessionId);
      }
    } catch (error) {
      abortError = error.message ?? "abort_failed";
    }
    // TD-99：run.aborted 与 aborted state_change 同批原子提交（factEvents）。
    // rejected 时不留 run.aborted fact（输给先到的终态）。
    // 无论 backend.abort 成功与否，run 都进入 aborted 状态（状态机以意图为准，不以后端成败为准）。
    await this._transition(this.state, "aborted", reason, {
      factEvents: [{
        type: "run.aborted",
        payload: {
          backendSessionId: this.result.backendSessionId,
          reason,
          ...(abortError ? { error: abortError } : {}),
        },
      }],
    });
    await this._runCleanup();
  }

  async _transition(from, to, reason, options = {}) {
    // TD-99：走原子终态仲裁（first-terminal-wins）。
    // accepted：this.state = to + 触发 friction hook。terminal fact（run.completed/
    //   run.timed_out/run.aborted）通过 options.factEvents 与 state_change 同批原子提交。
    // rejected：this.state 同步为现有终态（不复活），不写任何 terminal fact，返回结果
    //   让调用方据现有终态分支。
    const result = await this.transcript.transitionState(from, to, reason, options);
    if (result.accepted) {
      this.state = to;
      // TD-92 debug mode：失败终态自动捕获 friction（镜像 raiseAlert，fire-and-forget 不阻塞终态）
      if (to === "failed" || to === "timed_out" || to === "aborted") {
        _maybeWriteFrictionLog(this).catch(() => {});
      }
    } else {
      // 输给先到的终态——同步 this.state，不改终态。
      this.state = result.state;
    }
    return result;
  }
}

/**
 * TD-99：构造"loser 结果"——当 _transition rejected（输给先到的终态）时，
 * waitForCompletion 各终态路径返回与现有终态一致的结构化结果。
 * 不改终态，不 throw failed——loser 尊重 first-terminal-wins。
 */
function _loserResult(existingTerminal, base) {
  return {
    ...base,
    completed: existingTerminal === "completed",
    failed: existingTerminal === "failed",
    aborted: existingTerminal === "aborted",
    timedOut: existingTerminal === "timed_out",
  };
}

/**
 * TD-103 Phase 3A: sanitize delivery error messages for transcript/result.
 * Returns a concise, non-secret summary. Raw error messages may contain file
 * paths, stderr, or secrets — the structured deliveryCode carries the
 * machine-readable category; this message is a safe human-readable label only.
 */
function _sanitizeDeliveryMessage(msg) {
  if (typeof msg !== "string" || msg.length === 0) return "delivery packaging error";
  // For known DeliveryError codes, use a safe fixed description.
  // For unknown errors, do NOT echo the raw message — it may contain secrets.
  // The deliveryCode field carries the machine-readable category.
  const lower = msg.toLowerCase();
  if (lower.includes("empty_diff") || lower.includes("no changes")) return "empty diff — no changes to package";
  if (lower.includes("disallowed_path")) return "changes outside allowed paths";
  if (lower.includes("pre_staged")) return "pre-staged changes detected";
  if (lower.includes("not_a_git_repo")) return "worktree is not a git repository";
  if (lower.includes("primary_checkout")) return "worktree is primary checkout, not isolated";
  if (lower.includes("wrong_branch")) return "worktree on wrong branch";
  if (lower.includes("base_commit_mismatch")) return "worktree HEAD does not match base commit";
  if (lower.includes("detached_head")) return "worktree HEAD is detached";
  if (lower.includes("commit_integrity") || lower.includes("integrity")) return "delivery commit integrity check failed";
  if (lower.includes("staging_mismatch")) return "staged paths do not match inspected changes";
  if (lower.includes("commit_failed") || lower.includes("commit-tree")) return "git commit-tree failed";
  if (lower.includes("cleanup_failed")) return "delivery cleanup failed";
  // Unknown error — do not leak raw message
  return "delivery packaging error";
}

/**
 * TD-92：读 transcript + 调 writeFrictionLog。fire-and-forget，失败降级不阻塞终态。
 * 在 Run._transition 的失败终态路径调用。不抛——friction 捕获失败只是少一个 log 文件。
 */
async function _maybeWriteFrictionLog(run) {
  const events = await readTranscript(run.transcript.filePath);
  // TD-239 同族收口：同 _maybeWriteFrictionLogFromTranscript——friction 目录
  // 跟随转录实际目录，不取 config.runDir（防 worker/override 分叉写到 worktree 外）。
  const frictionLogDir = frictionLogDirFromRunDir(dirname(run.transcript.filePath));
  // metrics 从 transcript 提取（最后一条 run.metrics）
  const metricsEvent = [...events].reverse().find((e) => e.type === "run.metrics");
  const metrics = metricsEvent ? {
    costUsd: metricsEvent.costUsd,
    tokens: metricsEvent.tokens?.total,
    durationMs: metricsEvent.durationMs,
  } : {};
  await writeFrictionLog(run.runId, run.agentId, events, {
    frictionLogDir,
    debugMode: run.config.debugMode,
    metrics,
  });
}

/**
 * TD-153：run.evidence_audit 检查名闭集（本模块构造端 SSOT，冻结；不进 MCP wire
 * ——run_status 只投影 scorecard.checked）。与 scorecard.js 的
 * SCORECARD_CHECK_NAMES 并列的第二个检查名闭集：静态守卫
 * （test/isolation-infra/scorecard.test.js 防线②）扫描两个构造文件的
 * name 字符串字面量并断言 ∈ 两闭集之并——用法侧字面量与常量任一侧漂移都当场红。
 * 导出仅供该守卫测试对账，无生产消费方。
 */
export const EVIDENCE_AUDIT_CHECK_NAMES = Object.freeze([
  "evidence_file_written",
  "evidence_command_exit0",
  "evidence_assistant_text",
]);

/**
 * TD-95 #5 / TD-97：backend done(failed) 时审计已累积的证据。
 *
 * TD-97：复用 assessRunEvidence（SSOT），不再自己判 file_written/command/assistant text。
 * 不跑完整 scorecard（hasDoneEvent 会 fail——failed 路径无 run.completed 事件）。
 * 只查"正面证据信号"：有 file_written 或 command(exitCode===0) → passed:true。
 *
 * 目的：worker 可能写对了文件 + 跑对了测试，只是 backend 进程退出码非零。
 * 让 Lead 知道"证据其实通过了"，而非被迫从 raw transcript 手动翻找。
 *
 * @param {object[]} evidence — waitForCompletion 累积的 evidence 数组（RunEvent 形状 {kind,...}）
 * @param {object[]} messages — 累积的 messages（内存形状 {info:{role},parts}）
 * @returns {{passed: boolean, checks: object[]}}
 */
function _auditEvidenceOnFailure(evidence, messages) {
  // TD-97：合并 evidence + messages 后调统一评估（assessRunEvidence 兼容三种形状）
  const all = [...(evidence ?? []), ...(messages ?? [])];
  const a = assessRunEvidence(all);
  // TD-153：三名字面量必须 ∈ EVIDENCE_AUDIT_CHECK_NAMES（静态守卫双向绑定）。
  const checks = [
    { name: "evidence_file_written", passed: a.hasFileWritten },
    { name: "evidence_command_exit0", passed: a.hasCommandExit0 },
    { name: "evidence_assistant_text", passed: a.hasAssistantText },
  ];
  // passed = 有产出证据（文件写入 或 命令成功）——任一即说明 worker 做了实事
  const passed = a.hasFileWritten || a.hasCommandExit0;
  return { passed, checks };
}
