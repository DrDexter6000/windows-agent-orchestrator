// src/commands/lifecycle.js
//
// TD-98 阶段 2e-2：retry/resume 命令从 cli.js 拆出（行为不变，纯搬迁）。
//
// 命令族：retry <runId> / resume <runId>
// retry：读旧 run 的 prompt.sent 重新 spawn（新 runId）。
// resume：重放恢复（把原 prompt 重放进新进程或新会话）。
//   ADR-0030 实施批起：不带 --wait 的 resume fork detached runner 托管（TD-148
//   姊妹脸 (a) 根修）；带 --wait 前台等待（到期=通知不杀）。
//
// 依赖：
//   - 外部模块：../transcript.js（findLatestBound/findFirstBound——R13 起 retry
//     的 prompt.sent/run.started 读取走带 runId 绑定的共享读取器）
//   - 共享工具：./shared.js（parseOptions/loadRun/newRunManager/resolveIsolateFlag）
//   - 核心门：../run/dispatchInputs.js（R12 覆盖形状/闭集校验 SSOT——与 run/resume
//     同源；经 ../runManager.js 转出）
//   - 同层：./run.js（ADR-0030 到期通知行 printObservationDeadlineNotice 单一定义处）
//
// forkResumeRunner 是测试注入缝（spawnFn 可替换）；retry/resumeCommand 仍非测试面。

import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { findLatestBound, findFirstBound, findState, readTranscript, TERMINAL_STATES, inheritableOwnerTaskType } from "../transcript.js";
import { resolveTranscriptPath } from "../projectBuckets.js";
// TD-341（第 89 批续修 4）：resume 接管的 runner stderr 证据文件（adapters →
// application 下向）。
import { openRunnerStderrFd, runnerStderrPath } from "../application/runnerStderr.js";
// TD-347（第 93 批）：runner 的唯一启动口——Windows 缺省经 WMI 启动桥（adapters
// → application 下向）。
import { launchRunner, runnerLaunchFailureText } from "../application/runnerLaunch.js";
import { parseOptions, loadRun, newRunManager, resolveIsolateFlag, cliWaitOptions, lanesDocForCall } from "./shared.js";
// fork 前校验车道表可用性（与合成器 readRegistry 同一判据）——
// 表坏/缺失时在父进程即以 lanes_merge_unavailable 具名拒绝（零 fork），不再把
// "sha256:null" 这种无效规格交给 runner 去报 lanes_merge_spec_missing。
import { assertLanesMergeDocUsable, readRegistry, readRegistryAttempt } from "../registry.js";
// ADR-0030（TD-151）：前台等待的到期通知行（单一定义处，run/resume/retry 共用）。
import { printObservationDeadlineNotice } from "./run.js";
// R12: the per-dispatch override shape SSOT (hosted in src/run/dispatchInputs.js;
// re-exported through runManager.js). Same import discipline as run.js's validators — one source
// for the CLI/MCP/start faces, zero drift. Adapters(0)→core(2) is downward.
import { assertValidModelOverride, assertValidReasoningOverride, isValidModelOverride, isValidReasoningOverride, ResumeClaimConflictError } from "../runManager.js";

/**
 * R13-C (TD-127 rework): retry's task-text read — the LAST prompt.sent BOUND
 * to this runId, in PURE binding semantics. The legal TD-54 double-write
 * shape is preserved order-wise (runManager.start appends a bare {prompt}
 * BEFORE spawn and a second write AFTER; both carry the same .prompt, so
 * last-bound == the authoritative second write).
 *
 * Security posture, honestly scoped:
 *   - runId binding kills cross-run injection (a tail-appended prompt.sent
 *     carrying a FOREIGN runId is never picked) and cross-run misreads.
 *   - Binding CANNOT stop a forged SAME-runId tail append — on disk it is
 *     shape-identical to a legal append and the attacker already has runs/
 *     write power. R13 tried a "prefer the last event WITH a messageId"
 *     narrowing on top; R13-C REMOVED it: for the ProcessBackend family
 *     (claudeCode.js / codex.js all extend ProcessBackend)
 *     the spawn result carries messageId: undefined, which transcript
 *     serialization drops — BOTH legal writes land bare, so the narrowing
 *     was dead code for that family (a bare forged tail beat it via the
 *     fallback). A same-runId append forgery — bare or shape-complete —
 *     is a runs/-write-capability attack surface the READ side cannot
 *     solve; the real boundary is write-end integrity.
 *   - Behavior on envelope-era LEGAL shapes is byte-identical to the
 *     pre-R13 findLatest: single {prompt} → it; legal double → the second
 *     (last bound). Pre-envelope LEGACY transcripts (events with no runId
 *     field) yield no bound match → retry refuses (see the error below);
 *     the byte-identity claim is envelope-era only.
 *   - runStageProjection.js:53-58 deliberately keeps envelope-less legacy
 *     events IN scope; retry deliberately does NOT: that projection is a
 *     read-only display lane, while retry RE-DISPATCHES text — an
 *     envelope-less line staying in scope here would mean dispatching
 *     text the binding discipline cannot attribute to this run.
 */
function findRetryPromptEvent(events, runId) {
  return findLatestBound(events, "prompt.sent", runId);
}

export async function retryCommand(args, config) {
  const [runId, ...tail] = args;
  if (!runId) {
    throw new Error("retry requires <runId>");
  }
  const options = parseOptions(tail);
  // R12: CLI shape gates for the explicit replacement flags — the SAME SSOT
  // validators `run` uses, at the same pre-side-effect position (loadRun is
  // read-only, but fail-fast still wins: a malformed --model/--reasoning is
  // rejected before any file is touched). Fixed safe text, never echoes the
  // supplied value.
  if (options.model !== undefined) {
    assertValidModelOverride(options.model);
  }
  if (options.reasoning !== undefined) {
    assertValidReasoningOverride(options.reasoning);
  }
  const { events } = await loadRun(runId, options, config);
  const agentId = events[0]?.agentId;
  if (!agentId) {
    throw new Error(`Run ${runId} has no agentId`);
  }
  // R13-C (TD-127 rework): the task text is read through the runId-BOUND
  // reader (findRetryPromptEvent above) — a tail-appended forged prompt.sent
  // with a FOREIGN runId is never the re-dispatched prompt. A same-runId
  // forged append still lands (runs/ write power) — that residual is
  // write-end territory, not solvable at this read site; see the honest
  // scoping above.
  const promptEvent = findRetryPromptEvent(events, runId);
  if (!promptEvent?.prompt) {
    // R13-C honesty fix: this refusal fires for TWO shapes — a transcript
    // with no prompt.sent at all, and a pre-envelope legacy transcript whose
    // prompt.sent lines carry no runId (invisible to the bound reader). The
    // old "runs before v0.0.2 may not store prompts" text claimed only the
    // first; the wording below covers both and names the escape hatch.
    throw new Error(
      `Run ${runId}: no runId-bound prompt.sent found in this transcript — pre-envelope legacy `
      + "formats are not retryable through the bound reader; re-dispatch explicitly with `run`",
    );
  }
  // R12 (Owner 2026-08-18; hardened R12-C C-1): retry INHERITS the source
  // run's per-dispatch overrides from its run.started fact — the FIRST
  // run.started bound to this runId (the envelope-binding discipline this repo
  // already applies to run.started authority, e.g. transcript.js /
  // runDelivery.js / runScopeObservation.js) and the same first-match lookup
  // resume uses. R13: the read goes through the shared findFirstBound reader
  // (behavior-equivalent swap — the discipline now has a single definition in
  // transcript.js). A tail-appended forged run.started — even one with a
  // shape-legal modelOverride/reasoningOverride — is never picked up.
  // Scope honesty (R12-C C-3): retry re-dispatches the task text and the
  // per-dispatch overrides ONLY. delivery/readOnly/isolation shape are NOT
  // inherited (pre-R12 behavior) — a full-shape re-send is `run`'s job.
  // Explicit --model/--reasoning REPLACE the corresponding inherited value;
  // absent flags keep it; source-without-override + no flags = zero overrides
  // (byte-compatible with the pre-R12 face). A source transcript with NO
  // runId-bound run.started (pre-R10 old format) leniently retries with zero
  // overrides (`?.` chain) — resume instead refuses; each is correct for its
  // own lane (R12-C C-5).
  const runStarted = findFirstBound(events, "run.started", runId);
  const inheritedModel = runStarted?.modelOverride;
  const inheritedReasoning = runStarted?.reasoningOverride;
  // Fail-closed on a bad PERSISTED value (corrupt/tampered transcript): retry
  // refuses BEFORE manager.start — zero new transcript, never spawns a model
  // the transcript does not license, never silently degrades to the registry
  // policy. Fixed text pointing at the SOURCE run (the operator's fix is to
  // re-dispatch explicitly with `run`, not to hand-edit transcripts).
  if (inheritedModel !== null && inheritedModel !== undefined && !isValidModelOverride(inheritedModel)) {
    throw new Error(
      `Run ${runId}: retry refuses to inherit this run's model override — the persisted `
      + "run.started.modelOverride is not a valid model override id (corrupt or tampered transcript; "
      + "retry_inherit_model_invalid). Retry re-dispatches with the SAME override or none — it never "
      + "silently falls back to the registry model. Re-dispatch explicitly with `run --model <id>` instead.",
    );
  }
  if (inheritedReasoning !== null && inheritedReasoning !== undefined && !isValidReasoningOverride(inheritedReasoning)) {
    throw new Error(
      `Run ${runId}: retry refuses to inherit this run's reasoning override — the persisted `
      + "run.started.reasoningOverride is not in the closed effort set (corrupt or tampered transcript; "
      + "retry_inherit_reasoning_invalid). Retry re-dispatches with the SAME override or none — it never "
      + "silently falls back to the registry effort. Re-dispatch explicitly with `run --reasoning <effort>` instead.",
    );
  }
  const modelOverride = options.model !== undefined ? options.model : inheritedModel;
  const reasoningOverride = options.reasoning !== undefined ? options.reasoning : inheritedReasoning;
  // 决定 0131 §5：retry 的新运行继承原运行的任务类型（原转录 run.started：固化的
  // taskType，本批以前的生图运行只有 tags.type=image），并记下原 runId。类型只是分类
  // 标签：原值缺席或不在闭集内就不继承（retry 照常，不因标签拒发），绝不静默换成
  // 别的类型；retryOf 恒为本次的原 runId（loadRun 已校验形状）。
  const inheritedTaskType = inheritableOwnerTaskType(runStarted);
  const manager = newRunManager(config);
  // 重派的注册表句柄：retry 也是派发面——命令入口合成一次，RunManager 不再读盘
  //（读取失败原样带给 start，在它原来的读取点重放，同一失败面与文案）。
  const retryRegistryAttempt = await readRegistryAttempt(
    resolve(options.registry ?? config.registry),
    lanesDocForCall(options, config, config?.loadLanesConfigFn),
    {},
    config?.readRegistry ?? readRegistry,
  );
  const run = await manager.start(agentId, {
    prompt: promptEvent.prompt,
    registry: options.registry,
    // b158a 修复一：retry 是派发面——同一个注册表句柄（一次恰一个；表坏即
    // lanes_merge_unavailable，不回退私有旧四轴）。
    registryHandle: retryRegistryAttempt.registry,
    ...(retryRegistryAttempt.error ? { registryError: retryRegistryAttempt.error } : {}),
    runDir: options.runDir,
    tags: options.tag,
    cwd: options.cwd,
    isolate: resolveIsolateFlag(options),
    ...(inheritedTaskType !== null ? { taskType: inheritedTaskType } : {}),
    retryOf: runId,
    // R12: inherited (or flag-replaced) overrides ride start's EXISTING gates —
    // the closed-set/shape assert, the requireCertified mutex (retry has no
    // such flag, so that door stays closed by construction), and the
    // synthesis that persists the explicit run.started override facts on the
    // NEW run. Absent when neither source nor flag supplied one.
    // Reuse truth (R12-C C-2): retry is a FOREGROUND start call — it does not
    // resolve sessionReuse routing (only the background dispatch lane does),
    // so start's sessionReuse mutex (runManager.js: it fires only when the
    // CALLER supplies sessionReuse) cannot fire here. A source agent
    // reconfigured into a reuse shape between dispatches still retries,
    // dispatched with a FRESH provider session (same family as a foreground
    // `run`) — the correct semantics for a re-dispatch, not a refusal.
    ...(modelOverride !== null && modelOverride !== undefined ? { modelOverride } : {}),
    ...(reasoningOverride !== null && reasoningOverride !== undefined ? { reasoningOverride } : {}),
  });
  // R12: advisory inheritance echo — present ONLY when an override is actually
  // in play. Each member carries the value plus a closed-set source marker:
  //   "inherited" — threaded verbatim from the source run.started fact;
  //   "replaced"  — an explicit --model/--reasoning flag replaced it (or
  //                 supplied one the source never had).
  // Same wording discipline as the "effective model" echo: it shows what WAO
  // threaded, not that the provider accepts the value. Absent entirely for an
  // ordinary no-override retry (byte-compatible output).
  const overrideEcho = {};
  if (modelOverride !== null && modelOverride !== undefined) {
    overrideEcho.model = { value: modelOverride, source: options.model !== undefined ? "replaced" : "inherited" };
  }
  if (reasoningOverride !== null && reasoningOverride !== undefined) {
    overrideEcho.reasoning = { value: reasoningOverride, source: options.reasoning !== undefined ? "replaced" : "inherited" };
  }
  console.log(JSON.stringify({
    originalRunId: runId,
    newRunId: run.transcript.context.runId,
    transcript: run.transcript.filePath,
    ...run.result,
    ...(Object.keys(overrideEcho).length > 0 ? { inheritedOverrides: overrideEcho } : {}),
  }, null, 2));
  if (options.wait) {
    // ADR-0030（TD-151）：retry 前台等待同样"到期=通知不杀"——到期打印一行指引后
    // 继续等到自然终态。
    const newRunId = run.transcript.context.runId;
    const waitResult = await run.waitForCompletion({
      ...cliWaitOptions(options),
      onObservationDeadline: (info) => printObservationDeadlineNotice(newRunId, info),
    });
    console.log(JSON.stringify({ completed: waitResult.completed }, null, 2));
  }
}

/**
 * ADR-0030 实施批（TD-148 姊妹脸 (a) 根修）：`resume` 不带 --wait 的接管通道。
 *
 * 旧行为（挂起脸）：CLI 进程内 respawn/attach worker（进程式 backend 的子进程
 * stdout/stderr 是 ref'd 管道）→ CLI 打印 JSON 后既不退出也不监督，被管道吊住
 * 静默挂起；事件流无人消费、transcript 不再推进。姊妹脸 (b)（父进程退出时
 * Job Object 连坐杀 worker）是进程隔离的设计行为（docs/usage/install.md 的 Node 版本约束一节 / ADR 0013），
 * 不在本修复内——文案如实指引"要存活 → 后台托管"。
 *
 * 新行为：不带 --wait 时 fork 一个 detached background runner（--resume-run-id），
 * 对齐 dispatchRun 的 spawn 形状（detached + stdio ignore + unref）。CLI 立即返回，
 * 不持有任何 worker 管道；runner 拥有续跑 handle，驱动 waitForCompletion（token
 * 闸门 / ADR-0030 到期通知 / 自然终态）并写 ownership 心跳（settle/巡检判归属用）。
 *
 * 先做廉价的终态预检（bound findState 读 transcript）：已终态的 run 直接本地打印
 * 既有拒绝形状，不 fork。预检与 runner 内 resume 之间的竞态由 runner 兜底
 * （resumed:false 写入 runner stdout，transcript 零新增）。
 *
 * @param {string} runId
 * @param {object} options - CLI options（runDir/registry/waitTimeout/pollInterval）
 * @param {object} config - CLI config（runDir/registry/pollInterval 默认值来源）
 * @param {Function} [spawnFn] - 注入缝（测试用；注入即走本进程 spawn 路径，缺省
 *   由启动模块决定——Windows 生产缺省 WMI 启动桥，TD-347）
 * @param {Function} [openRunnerStderrFn] - stderr 打开器注入缝（测试用）
 * @param {Function} [launchRunnerFn] - 启动模块注入缝（测试用；缺省 launchRunner，
 *   第 93 批续修 1）
 */
export async function forkResumeRunner(
  runId, options, config, spawnFn, openRunnerStderrFn = openRunnerStderrFd, launchRunnerFn = launchRunner,
) {
  const runDir = resolve(options.runDir ?? config.runDir);
  const registryPath = resolve(options.registry ?? config.registry);
  // M10-pre closeout-3 同款边界校验：--wait-timeout 进入 runner argv 前过
  // validateBoundedWaitTimeout（fail-fast，零 fork）。
  const { validateBoundedWaitTimeout } = await import("../application/timeoutPolicy.js");
  if (options.waitTimeout !== undefined && options.waitTimeout !== null) {
    validateBoundedWaitTimeout(Number(options.waitTimeout));
  }
  // TD-98 同款路径推导：本模块在 src/commands/，backgroundRunner.js 在 src/。
  const runnerPath = join(dirname(fileURLToPath(import.meta.url)), "..", "backgroundRunner.js");
  // b158a 修复一：resume runner 的配对判定显式传递（off | sha256:<hex>；缺省
  // 会被 runner 拒绝）。resume 命令现读一次车道表——哈希与 runner 读到的不同即
  // lanes_changed_since_dispatch（持久失败记录，可见拒因）。
  const resumeLanesMergeDoc = lanesDocForCall(options, config, config?.loadLanesConfigFn);
  // 表不可用 → 具名拒绝（读坏即拒，零 fork）；可用时哈希原样交给 runner。
  if (resumeLanesMergeDoc !== null) assertLanesMergeDocUsable(resumeLanesMergeDoc);
  const runnerArgs = [
    runnerPath,
    "--resume-run-id", runId,
    "--run-dir", runDir,
    "--registry", registryPath,
    "--lanes-merge",
    resumeLanesMergeDoc === null ? "off" : `sha256:${resumeLanesMergeDoc.sha256}`,
    "--poll-interval", String(options.pollInterval ?? config.pollInterval ?? 1000),
  ];
  if (options.waitTimeout !== undefined && options.waitTimeout !== null) {
    runnerArgs.push("--wait-timeout", String(Number(options.waitTimeout)));
  }
  // detached: runner 在 CLI 退出后存活；stdin 原本就不用（resume 接管无提示词交接，
  //   prompt 为 null）；unref 让父进程不等待它——与 dispatchRun 的 fork 形状一致。
  // TD-347（第 93 批）：spawn 收进启动模块 runnerLaunch——Windows 生产缺省经 WMI
  //   启动桥（resume 接管的 runner 同样不随宿主/CLI 重启而死）；spawnFn 注入 /
  //   WAO_RUNNER_LAUNCH=spawn / 非 Windows 走本进程直起（形状不变）。
  // TD-341（第 89 批续修 4）：stderr 落每运行文件 .runner-<runId>.stderr（append，
  //   接在之前的证据后面）；打开失败退回 "ignore"，不阻止接管。runner 的退出钩子
  //   已认 --resume-run-id。
  const launch = await launchRunnerFn({
    execPath: process.execPath,
    args: runnerArgs,
    env: { ...process.env },
    cwd: process.cwd(),
    prompt: null,
    stderrPath: runnerStderrPath(runDir, runId),
    runId,
    spawnFn,
    openStderrFn: () => openRunnerStderrFn(runDir, runId),
  });
  if (launch.outcome !== "started") {
    if (launch.reason === "spawn_error" && launch.detail instanceof Error) {
      throw launch.detail;
    }
    if (launch.reason === "runner_kill_unconfirmed") {
      // resume 的目标运行通常已不在 pending（已有 session.created/run.started），
      // 不借用派发那句"运行保持 pending"。
      throw new Error(`后台 runner 可能已经启动，WAO 未能确认它已结束；运行 ${runId} 的状态未改动，用 wao runs settle 判定。`);
    }
    throw new Error(runnerLaunchFailureText(launch.reason));
  }
  return { runId, runnerPath };
}

export async function resumeCommand(args, config) {
  const [runId, ...tail] = args;
  if (!runId) {
    throw new Error("resume requires <runId>");
  }
  const options = parseOptions(tail);

  // ADR-0030（TD-151）：不带 --wait = detached runner 托管接管（不挂起脸）；
  // 带 --wait = 前台等待（到期=通知不杀，继续等到自然终态；CLI 进程持有 worker，
  // 进程退出会 Job Object 连坐——by design，见 docs/usage/dispatch.md 场景 1）。
  if (!options.wait) {
    const dir = resolve(options.runDir ?? config.runDir);
    let events = [];
    try {
      events = await readTranscript(resolveTranscriptPath(dir, runId));
    } catch {
      events = []; // 不可读 → 按 not found 拒绝（fail-closed，不 fork）
    }
    // 廉价预检（与 manager.resume 同款绑定纪律）：终态 / 空转录 / 缺权威事实
    // （绑定 session.created + run.started）→ 本地打印既有拒绝形状，零 fork。
    // 预检与 runner 内权威 resume 之间的竞态由 runner 兜底（resumed:false 只写
    // runner stdout，transcript 零新增）。
    const state = findState(events.filter((e) => e && e.runId === runId));
    const hasResumeAuthority = Boolean(
      findFirstBound(events, "session.created", runId)
        && findFirstBound(events, "run.started", runId)
        // 审计 P1（TD-151 收口轮）：进程重放必需 prompt——缺它时 fork 后 runner 的
        // resume() 返回 null，失败只进被忽略的 stdout（父进程曾误报 resumed:true）。
        && findFirstBound(events, "prompt.sent", runId),
    );
    if (events.length === 0 || TERMINAL_STATES.includes(state) || !hasResumeAuthority) {
      console.log(JSON.stringify({ runId, resumed: false, reason: "terminal or not found" }));
      return;
    }
    await forkResumeRunner(runId, options, config);
    console.log(JSON.stringify({
      runId,
      resumed: true,
      delegated: "background-runner",
      note: "detached runner owns the resumed lifecycle (token gate / observation-deadline notice / natural terminal); wait to settlement: `wao runs wait <runId> --until-settled` (exit 6 is a reminder — continue with its re-arm command)",
    }));
    return;
  }

  const manager = newRunManager(config);
  // 第 266 批：前台 resume 的注册表句柄在命令入口合成一次（resume 不再读盘；
  // 读取失败原样带着，resume 在原来的读取点重放——转录级拒绝仍先出现）。
  const resumeRegistryAttempt = await readRegistryAttempt(
    resolve(options.registry ?? config.registry),
    lanesDocForCall(options, config, config?.loadLanesConfigFn),
    {},
    config?.readRegistry ?? readRegistry,
  );
  let run;
  try {
    run = await manager.resume(runId, {
      runDir: options.runDir,
      registry: options.registry,
      registryHandle: resumeRegistryAttempt.registry,
      ...(resumeRegistryAttempt.error ? { registryError: resumeRegistryAttempt.error } : {}),
    });
  } catch (error) {
    // TD-377：认领冲突是具名竞争结果，不是失败——原样打印闭集 detail，不写
    // run.error（拒绝审计已在转录里）。其余抛错保持原样上抛。
    if (error instanceof ResumeClaimConflictError) {
      console.log(JSON.stringify({
        runId,
        resumed: false,
        reason: "resume_claim_conflict",
        detail: error.reason,
      }));
      return;
    }
    throw error;
  }
  if (!run) {
    console.log(JSON.stringify({ runId, resumed: false, reason: "terminal or not found" }));
    return;
  }
  console.log(JSON.stringify({ runId, resumed: true, state: run.state, sessionId: run.result?.backendSessionId }));
  const waitResult = await run.waitForCompletion({
    ...cliWaitOptions(options),
    onObservationDeadline: (info) => printObservationDeadlineNotice(runId, info),
  });
  console.log(JSON.stringify({ runId, completed: waitResult.completed }));
}
