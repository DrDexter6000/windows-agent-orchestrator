// src/commands/runsWait.js
//
// TD-410（第 228 批）：runs 等待命令族从 src/commands/runs.js 原样拆出（纯搬迁，
// 行为不变）：runs wait / --until-settled / 多目标等待及其渲染与 attention 辅助；
// runsWaitCommand 由 runs.js 分派 import。

import { resolve } from "node:path";
import { readTranscript, findState, TERMINAL_STATES, validateDeliveryFacts } from "../transcript.js";
import { resolveTranscriptPath } from "../projectBuckets.js";
// TD-319：`runs wait` 的"报错 + 用法"两行有意分行——linesError 构造（.message
// 与改前逐字一致），CLI 输出口按行转义。
import { escapeControlChars, linesError } from "../safeText.js";
// 第 136 批：收口终行的交付要点——路径经 MCP run_delivery 同一个有界安全投影。
import { projectDeliveryChangedPaths } from "../application/deliveryReview.js";
// 第 136 批续修：收口终行 Land 的谱系事实与 --since-parent 用同一份读取。
import { resolveContinuationParentEdge } from "../application/continuationParentEdge.js";
import { createSecretRedactor } from "../secretRedaction.js";
// TD-109: `runs wait` delegates to the liveness-aware wait service and
// attaches notes via the shared semanticNotes selector (source key run_wait,
// kept for the CLI) — no copied algorithm, no copied catalog.
import { runWait, RUN_WAIT_DEFAULT_MS } from "../application/runWait.js";
import { selectSemanticNotes } from "../application/runSemanticsNotes.js";
// TD-341（第 89 批 C3）：runner 被证明不在时附 runner stderr 尾部（展示处理后的
// 文本；无文件/空文件分固定文案——格式化收拢在 runnerStderrTailText 单一出口）。
import { runnerStderrTailText } from "../application/runnerStderr.js";
// 决定 0095/0096：`runs wait --until-settled` 与 `consult wait
// --until-settled` 共用的收口等待器（轮询循环 + 验证者缺席证明），家在
// runSettlementWait.js；收口判定与 proveVerifierGone 的家分别在
// runSettlement.js / runSettle.js，由等待器消费——命令面不复制算法。
// 第 118 批 B：多目标 `runs wait` 停表后对其余目标的"只判一次"入口同家
//（judgeRunSettlementOnce——同一 determineRunSettlement，无轮询无证明）。
// 续修 2：两道缺席证明的缺省入口与等待器同一份（runSettle.js /
// runnerGoneProof.js）——多目标命令要在注入缝外再包一层共享串行队列，必须
// 显式拿到缺省函数本体；commands → application 下向边，与既有 import 同向。
import { proveVerifierGone } from "../application/runSettle.js";
import { proveRunnerGone } from "../application/runnerGoneProof.js";
import {
  waitRunSettlement,
  judgeRunSettlementOnce,
  SETTLEMENT_MAX_UNTRUSTED_ROUNDS as RUNS_WAIT_SETTLED_MAX_UNTRUSTED_ROUNDS,
} from "../application/runSettlementWait.js";
import { runWaitNextStep, buildNextStep, runnerUnprovenReport, quoteRunDirFlag, diagnosisNextStep } from "../application/runNextStep.js";
// 第 164 批（TD-395）：等待器的可数苗头与摘要；CLI 只负责提前返回后的渲染、
// --ack 校验与重挂命令拼装。
import {
  projectRunAttention,
  makeCheckInAttentionId,
  ATTENTION_ID_PATTERN,
  MAX_ACKNOWLEDGED_ATTENTION_IDS,
} from "../application/runAttention.js";
import { readRunIgnoredPaths } from "../application/runIgnoredPaths.js";
// 第 255 批：验证被同机测试闸挡住时的排队事实（与 runs delivery / 看板同一份闸读者）；
// 节流（2 分钟首报、状态不变每 10 分钟至多一行）就在那份实现里。
import { createVerificationQueueNote } from "../application/verificationGateView.js";
// 决定 0112：收口终行的可续提示判定（与 run_continue 资格检查共用谱系事实函数）。
import { deliveryContinuableHint } from "../application/runContinue.js";
// 第 120 批：谱系派生"被取代"（与 lead_preflight / 交付读面 / 回收同一份实现）。
import { createLineageSupersession, declaredLineageRoot, supersessionCandidateGate } from "../application/lineageSupersession.js";
// b243：打包失败码的闭集投影（与交付读面/MCP 同一份 allowlist——终行不回显原始码）。
import { safeProjectPackagingCode } from "../deliveryFailureCodes.js";
// 第 344 批：单人审计（角色=auditor 的运行）收口输出的采纳提醒——判定与原文的
// 家在 application/roleContract.js（shared 层）；命令面只读一次 run.started 事实并附一行（只提醒）。
import { reviewAdoptionAdvisoryForEvents } from "../application/roleContract.js";
import { deriveSupersededByRunId } from "./runsShared.js";

/**
 * 第 344 批：一场运行的采纳提醒（runs wait 的终态出口用）。角色事实在 run.started，
 * 等待器/服务不回传它——这里读一次转录只为这一事实；转录读不出就没有提醒
 * （advisory 不制造失败）。
 */
async function auditorAdvisoryFor({ runId, runDir, readTranscriptFn }) {
  try {
    const events = await (readTranscriptFn ?? readTranscript)(resolveTranscriptPath(runDir, runId));
    return reviewAdoptionAdvisoryForEvents(events, runId);
  } catch {
    return null;
  }
}

// TD-109: strict flag set for `runs wait`. Unknown flags are rejected so a
// typo'd flag cannot silently produce wrong output (same discipline as
// runs delivery review / reverify). 决定 0095：`--until-settled` 是布尔旗标
//（不带值），与 `--wait-ms` 互斥。
const RUNS_WAIT_KNOWN_FLAGS = new Set([
  "--wait-ms", "--format", "--run-dir", "--until-settled", "--ack", "--check-in-minutes",
]);
// 第 164 批续修：--until-settled 的定时叫醒默认 30 分钟；--check-in-minutes 改间隔。
const RUNS_WAIT_DEFAULT_CHECK_IN_MINUTES = 30;
const RUNS_WAIT_CHECK_IN_MIN_MINUTES = 10;
const RUNS_WAIT_CHECK_IN_MAX_MINUTES = 240;
// 第 118 批 B：多目标收口等待的目标数上限（去重后 2–16 个；16 个 = 一个 worker
// 加最多 15 个会审席位的常见并发规模，再多的清单只会让先到先返回的输出失控）。
const RUNS_WAIT_MAX_TARGETS = 16;
// F-④（2026-10-10 摩擦处置批）：`runs wait --run-id X` 连续两报错且都不含正确
// 用法（runId 是位置参数、没有 --run-id 旗标）。所有 argv 解析错误附本行——
// 报错即教学，用户不需要去翻 help。第 118 批 B：用法行改多目标形式（多个
// runId 去重后 2–16 个、只能与 --until-settled 同用、先到先返回）。
const RUNS_WAIT_USAGE = "用法：wao runs wait <runId> [<runId>...] [--wait-ms <ms> | --until-settled] [--format json|text] [--run-dir <dir>] [--ack <att_id>[,<att_id>...]] [--check-in-minutes <10-240>]（runId 为位置参数，无 --run-id 旗标；--until-settled 不带值，不能与 --wait-ms 同用；多个 runId 去重后 2–16 个，只能与 --until-settled 同用，先到先返回；--ack/--check-in-minutes 只与 --until-settled 同用；--check-in-minutes 省略时默认 30 分钟；看到可数苗头或 check-in 到点 exit 6）";

// 第 164 批：--ack 的格式/上限是 CLI 边界；接受逗号分隔，去重保序。格式与上限
// 来自应用投影的同一份闭集，不另抄正则。
function parseRunsWaitAck(raw) {
  const ids = raw.split(",").map((id) => id.trim());
  if (ids.some((id) => id.length === 0)) {
    throw linesError([`--ack must be a comma-separated list of attentionIds`, RUNS_WAIT_USAGE]);
  }
  if (ids.length > MAX_ACKNOWLEDGED_ATTENTION_IDS) {
    throw linesError([`--ack accepts at most ${MAX_ACKNOWLEDGED_ATTENTION_IDS} attentionIds`, RUNS_WAIT_USAGE]);
  }
  for (const id of ids) {
    if (!ATTENTION_ID_PATTERN.test(id)) {
      throw linesError([`--ack has an invalid attentionId: ${id}`, RUNS_WAIT_USAGE]);
    }
  }
  return [...new Set(ids)];
}

function parseRunsWaitCheckInMinutes(raw) {
  if (!/^\d+$/.test(raw)) {
    throw linesError([`--check-in-minutes must be an integer in ${RUNS_WAIT_CHECK_IN_MIN_MINUTES}-${RUNS_WAIT_CHECK_IN_MAX_MINUTES}`, RUNS_WAIT_USAGE]);
  }
  const n = Number(raw);
  if (!Number.isInteger(n) || n < RUNS_WAIT_CHECK_IN_MIN_MINUTES || n > RUNS_WAIT_CHECK_IN_MAX_MINUTES) {
    throw linesError([`--check-in-minutes must be an integer in ${RUNS_WAIT_CHECK_IN_MIN_MINUTES}-${RUNS_WAIT_CHECK_IN_MAX_MINUTES}`, RUNS_WAIT_USAGE]);
  }
  return n;
}

/**
 * TD-109: `runs wait <runId> [<runId>...] [--wait-ms N] [--format json|text] [--run-dir DIR]`
 *         （第 118 批 B：多个 runId 去重后 2–16 个，只与 --until-settled 同用，
 *          先到先返回——多目标收口等待见 runsWaitMultiUntilSettledCommand）
 *
 * Read-only bounded long-poll. Delegates to the runWait application service
 * — the CLI never re-implements the wait/liveness/observation algorithm and
 * never copies boundary constants.
 * The CLI owns only:
 *   - strict argv parsing (flag-aware positional walk)
 *   - --wait-ms Number() coercion — the SERVICE stays the boundary validator,
 *     so its exact error text reaches the user unmodified. The ONE exception
 *     (D1-D3 closeout, Bug-2): a non-numeric value (NaN after coercion) is
 *     rejected at the CLI with the fixed "--wait-ms must be a number" — NaN
 *     would reach the service as "got: null", hiding the real problem.
 *   - text/JSON rendering (JSON = full service result + semanticNotes via the
 *     shared selector, source key run_wait)
 *   - SIGINT: print the last known point-in-time snapshot, exit non-zero
 *
 * No authorizedWorkspaceRoot is passed (CLI is human/ops — it does not bind a
 * workspace; same convention as runs list / stop).
 *
 * Window expiry (terminal:false) is a NORMAL outcome: print, exit 0.
 *
 * @param {string[]} args — everything after `runs wait`
 * @param {object} config
 * @param {object} [deps] — { runWaitFn } service injection for testing
 */
export async function runsWaitCommand(args, config, deps = {}) {
  const seenFlags = new Set();
  const flags = {};
  const positionals = [];
  let untilSettled = false;
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a.startsWith("--")) {
      if (!RUNS_WAIT_KNOWN_FLAGS.has(a)) throw linesError([`unknown flag for runs wait: ${a}`, RUNS_WAIT_USAGE]);
      if (seenFlags.has(a)) throw linesError([`${a} specified multiple times`, RUNS_WAIT_USAGE]);
      seenFlags.add(a);
      // 决定 0095：布尔旗标——不带值；跟在后面的 token 一律按位置参数处理。
      if (a === "--until-settled") {
        untilSettled = true;
        continue;
      }
      const v = args[i + 1];
      if (v === undefined || v.startsWith("--")) throw linesError([`${a} requires a value`, RUNS_WAIT_USAGE]);
      if (v.trim().length === 0) throw linesError([`${a} must be non-empty`, RUNS_WAIT_USAGE]);
      const key = a.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      flags[key] = v;
      i += 1;
    } else {
      positionals.push(a);
    }
  }
  if (positionals.length === 0) {
    throw linesError([`runs wait requires exactly one <runId>, or 2–16 with --until-settled`, RUNS_WAIT_USAGE]);
  }
  // 第 118 批 B：位置参数是 1–16 个 runId——重复的去掉、保留首次出现顺序
  //（`a a` 去重后按单目标走；`a b a` 按 `a b` 走）。
  const runIds = [...new Set(positionals)];
  if (runIds.length > RUNS_WAIT_MAX_TARGETS) {
    throw linesError([`runs wait accepts at most ${RUNS_WAIT_MAX_TARGETS} runIds (got ${runIds.length} after dedup)`, RUNS_WAIT_USAGE]);
  }
  if (flags.format !== undefined && flags.format !== "json" && flags.format !== "text") {
    throw linesError([`--format only supports json|text`, RUNS_WAIT_USAGE]);
  }
  const asJson = flags.format === "json";
  if (untilSettled && flags.waitMs !== undefined) {
    throw linesError([`--until-settled and --wait-ms are mutually exclusive`, RUNS_WAIT_USAGE]);
  }
  // 第 164 批：--ack / --check-in-minutes 只与 --until-settled 同用。
  if (flags.ack !== undefined && !untilSettled) {
    throw linesError([`--ack requires --until-settled`, RUNS_WAIT_USAGE]);
  }
  if (flags.checkInMinutes !== undefined && !untilSettled) {
    throw linesError([`--check-in-minutes requires --until-settled`, RUNS_WAIT_USAGE]);
  }
  const acknowledgedAttentionIds = flags.ack !== undefined ? parseRunsWaitAck(flags.ack) : [];
  const checkInMinutes = !untilSettled
    ? undefined
    : (flags.checkInMinutes !== undefined
      ? parseRunsWaitCheckInMinutes(flags.checkInMinutes)
      : RUNS_WAIT_DEFAULT_CHECK_IN_MINUTES);
  // 多目标只能与 --until-settled 同用：与 --wait-ms 同用、或两个旗标都不给，
  // 都在这里报错（上面先拒掉 --until-settled + --wait-ms 的任意组合）。
  if (runIds.length > 1 && !untilSettled) {
    throw linesError([`multiple runIds require --until-settled`, RUNS_WAIT_USAGE]);
  }
  const runDir = resolve(flags.runDir ?? config.runDir);

  // 决定 0095：`--until-settled` 走收口等待器（无界轮询直到收口/不可信/冲突/
  // SIGINT），不经有界 runWait 服务。第 118 批 B：去重后一个目标照旧单目标面
  //（行为逐字节不变）；多个目标走多目标收口等待（先到先返回）。
  if (untilSettled) {
    if (runIds.length === 1) {
      await runsWaitUntilSettledCommand({
        runId: runIds[0],
        asJson,
        runDir,
        runDirFlag: flags.runDir,
        acknowledgedAttentionIds,
        checkInMinutes,
      }, deps);
    } else {
      // 续修 4：重挂行照抄原命令的 --run-dir（用户输入的旗标值原样回显）。
      await runsWaitMultiUntilSettledCommand({
        runIds,
        asJson,
        runDir,
        runDirFlag: flags.runDir,
        acknowledgedAttentionIds,
        checkInMinutes,
      }, deps);
    }
    return;
  }
  const runId = runIds[0];

  // CLI only coerces; the service is the shared business boundary and throws
  // its own exact error for out-of-range / non-integer values (not reworded).
  // D1-D3 终审收口（Bug-2）: a NON-NUMERIC value (Number() → NaN) is rejected
  // HERE with a fixed safe message — passing NaN through would make the service
  // report "got: null" (JSON.stringify(NaN)), losing the fact that the user's
  // input was not a number at all. Out-of-range / non-integer numbers still go
  // to the service so its exact boundary text reaches the user unmodified.
  let waitMs = RUN_WAIT_DEFAULT_MS;
  if (flags.waitMs !== undefined) {
    waitMs = Number(flags.waitMs);
    if (Number.isNaN(waitMs)) throw linesError([`--wait-ms must be a number`, RUNS_WAIT_USAGE]);
  }

  const service = deps.runWaitFn ?? runWait;

  // SIGINT (Ctrl-C during the blocking window): print the last known
  // point-in-time observation, then exit non-zero (tail --follow precedent,
  // observe.js). The snapshot reuses the SAME readTranscript/findState SSOT
  // AND the same runId-bound filter the service polls with (R19 bound the
  // service's state projection; R20-C closed the gap where this snapshot was
  // still unbound — the "same SSOT" claim above is true again) — no second
  // parser; a read failure degrades to state "unknown" rather than crashing
  // the interrupt path.
  const transcriptPath = resolveTranscriptPath(runDir, runId);
  const onSigint = () => {
    void (async () => {
      let state = "unknown";
      let terminal = false;
      try {
        const events = await readTranscript(transcriptPath);
        // R20-C（TD-128 W2 同族）：中断快照的状态投影绑定到请求 runId（与
        // service R19 初始读/poll 同一过滤形状）——外 run 伪终态尾条不再把
        // 中断快照翻成终态。legacy 全无信封 → findState([])="pending"（与
        // service 同一降级，不可归属永不投影为终态）。
        state = findState(events.filter((e) => e && e.runId === runId));
        terminal = TERMINAL_STATES.includes(state);
      } catch { /* keep the fail-soft unknown snapshot */ }
      if (asJson) {
        console.log(JSON.stringify({ runId, state, terminal, interrupted: true }, null, 2));
      } else {
        console.log(`Run: ${runId} (${state})`);
        console.log(`Terminal: ${terminal ? "yes" : "no"}`);
        console.log("(interrupted before the observation window completed)");
      }
      process.exit(1);
    })();
  };
  process.on("SIGINT", onSigint);
  let result;
  try {
    result = await service({ runId, runDir, waitMs });
  } finally {
    process.off("SIGINT", onSigint);
  }

  if (asJson) {
    // Shared selector (source key run_wait, kept for the CLI) — no copied
    // catalog, no adapted semantics. 决定 0095：附 nextStep（CLI 面，带 runId）。
    const semanticNotes = selectSemanticNotes("run_wait", {
      observationOutcome: result.observationOutcome,
      outcome: result.observation?.outcome,
      terminal: result.terminal,
      terminationSource: result.termination?.source ?? null,
      transcriptQuiet: result.transcriptQuiet === true,
    });
    const nextStep = result.diagnosisNextStep ?? runWaitNextStep({
      surface: "cli",
      terminal: result.terminal === true,
      vitalSignAgeMs: Number.isFinite(result.vitalSignAgeMs) ? result.vitalSignAgeMs : null,
      runId: result.runId,
      workerQuestion: result.workerQuestion === true,
    });
    // 第 344 批：auditor 角色运行的终态出口带采纳提醒（其他运行键缺席）。
    const roleAdvisory = result.terminal === true
      ? await auditorAdvisoryFor({ runId, runDir, readTranscriptFn: deps.readTranscriptFn })
      : null;
    const { diagnosisNextStep: _internalNextStep, ...publicResult } = result;
    console.log(JSON.stringify({ ...publicResult, semanticNotes, nextStep, ...(roleAdvisory ? { roleAdvisory } : {}) }, null, 2));
    return;
  }
  console.log(`Run: ${result.runId} (${result.state})`);
  console.log(`Terminal: ${result.terminal ? "yes" : "no"}`);
  console.log(`Waited: ${result.observation?.waitedMs ?? 0} ms (window ${result.observation?.windowMs ?? waitMs} ms)`);
  console.log(`Liveness: ${result.liveness}`);
  console.log(`Observation: ${result.observationOutcome}${result.observation ? ` (${result.observation.outcome})` : ""}`);
  // TD-137②：窗口到期（非终态）时服务附带同族上限交叉提示——追加一行，不
  // 改动既有五行结构（runsWait.test.js 的行序锚点保持稳定）。
  if (result.waitWindowHint) {
    console.log(`Hint: ${result.waitWindowHint}`);
  }
  // 决定 0095：有界等待的出口一句话（终态与到期都给；不终断言 worker 状态）。
  console.log(`Next step: ${result.diagnosisNextStep ?? runWaitNextStep({
    surface: "cli",
    terminal: result.terminal === true,
    vitalSignAgeMs: Number.isFinite(result.vitalSignAgeMs) ? result.vitalSignAgeMs : null,
    runId: result.runId,
    workerQuestion: result.workerQuestion === true,
  })}`);
  // 第 344 批：auditor 角色运行的终态出口在末尾附一行采纳提醒（非终态不加）。
  if (result.terminal === true) {
    const roleAdvisory = await auditorAdvisoryFor({ runId, runDir, readTranscriptFn: deps.readTranscriptFn });
    if (roleAdvisory) console.log(roleAdvisory);
  }
}

// 决定 0095/0096：`runs wait --until-settled` 的轮询参数（间隔 15 秒、不可信轮
// 连续 4 次、进度行 5 分钟节流、验证者证明 5 分钟节流）与轮询循环本体已上移到
// src/application/runSettlementWait.js（consult wait --until-settled 逐席共用
// 同一算法，不复制）；本模块按退出码语义消费它的闭集 outcome（不可信轮上限经
// 上方 import 别名进入"Untrusted: N consecutive rounds"文案，字节不变）。

/**
 * 决定 0095：`wao runs wait <runId> --until-settled`——收口等待器的 CLI 面。
 * 轮询循环（解析 → 读新快照 → 收口判定 + 生命体征 → 节流进度行，含决定 0096
 * 的验证者缺席证明与第 83 批 B 的 runner 缺席证明）原样上移到
 * src/application/runSettlementWait.js——`consult wait <consultId>
 * --until-settled` 逐席调用同一算法，不复制。本命令只保留两面的事：SIGINT 注册
 *（application 层不碰进程信号）与按闭集 outcome 渲染终行 + 退出码（0 收口；
 * 3 不可信轮连续 4 次、verifier_gone 或 runner_gone；4 持久冲突；5 runner_
 * unproven——静默满 30 分钟但 runner 缺席证明被"未知类"闭集理由拒绝，报警交
 * Lead 决定（第 107 批）；130 SIGINT——单一出口：置位后即便已判收口也只输出
 * 一份中断结果）。runner 缺席证明两个
 * 共用面同开（TD-340 前半起 consult wait 也传 runnerGoneProof: true 并注入
 * runnerProofDeps，其渲染面接同一个 runner_gone 出口）。
 *
 * deps 注入缝（测试确定性，原样透传给等待器）：resolveDetailedFn /
 * readTranscriptFn / nowFn / sleepFn / pollIntervalMs / verifierGoneFn /
 * verifierProofDeps / runnerGoneFn / runnerProofDeps / bootTimeFn（只喂
 * runner_unproven 的重启关系读数）。
 *
 * 第 118 批 B：终行渲染抽到 renderInterruptedSettlementOutcome /
 * renderSettledOutcome（与多目标命令 runsWaitMultiUntilSettledCommand 共用同一
 * 份）；本命令的输出字节与抽提前逐字节一致（现有单目标用例守着）。
 */
async function runsWaitUntilSettledCommand({
  runId, asJson, runDir, runDirFlag, acknowledgedAttentionIds = [], checkInMinutes,
}, deps = {}) {
  // 决定 0096：验证者已不在的证明。读器与 settle 同一套（默认实现），测试
  // 可经 verifierProofDeps 覆写。第 83 批 B：runner 缺席证明同款注入。
  const nowFn = deps.nowFn ?? Date.now;
  const verifierProofDeps = {
    nowFn,
    ...(deps.verifierProofDeps ?? {}),
  };
  const runnerProofDeps = {
    nowFn,
    ...(deps.runnerProofDeps ?? {}),
  };
  // 第 255 批：排队事实的逐目标记账（首报阈值与重发节流互不串）。
  // 续修 2：`deps.readWaiter` 是"本轮确实在等闸"的证据读者（测试注入缝；缺省读闸的等待者标记）。
  const verificationQueueNote = (targetRunId) => createVerificationQueueNote({
    runId: targetRunId,
    label: "runs wait",
    nowFn,
    ...(typeof deps.createGate === "function" ? { createGate: deps.createGate } : {}),
    ...(typeof deps.readWaiter === "function" ? { readWaiter: deps.readWaiter } : {}),
  });
  // SIGINT 单一出口：只置位；等待器循环顶部感知后经统一的最终输出点退出（130）。
  let interrupted = false;
  const judgeOnceFn = deps.judgeOnceFn ?? judgeRunSettlementOnce;
  // 第 164 批：命令层 check-in 计时。截止前让等待器照常轮询；截止时只置停表位，
  // 等待器在下一轮顶部以 interrupted 收口，命令再统一输出一次 check_in_due。
  const waitStartedAt = nowFn();
  const dueAtMs = checkInMinutes === undefined
    ? null
    : waitStartedAt + checkInMinutes * 60_000;
  const dueAtIso = dueAtMs === null ? null : new Date(dueAtMs).toISOString();
  let checkInDue = false;
  let stopped = false;
  const baseSleep = deps.sleepFn ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const sleepFn = async (ms) => {
    if (dueAtMs === null) {
      await baseSleep(ms);
      return;
    }
    const at = nowFn();
    if (at >= dueAtMs) {
      checkInDue = true;
      stopped = true;
      return;
    }
    const untilDue = dueAtMs - at;
    if (untilDue <= ms) {
      await baseSleep(untilDue);
      checkInDue = true;
      stopped = true;
      return;
    }
    await baseSleep(ms);
  };
  const onSigint = () => { interrupted = true; stopped = true; };
  process.on("SIGINT", onSigint);

  let outcome;
  try {
    outcome = await waitRunSettlement({
      runId,
      runDir,
      runnerGoneProof: true,
      attention: true,
      acknowledgedAttentionIds,
      progress: (line) => {
        // 文本模式进度写 stdout；JSON 模式进度写 stderr，stdout 只留最终 JSON。
        if (asJson) console.error(line);
        else console.log(line);
      },
      // 第 255 批：验证排队事实与进度行走同一条流（JSON 模式仍在 stderr）。
      verificationQueue: verificationQueueNote(runId),
      isInterrupted: () => interrupted || stopped,
      deps: {
        pollIntervalMs: deps.pollIntervalMs,
        resolveDetailedFn: deps.resolveDetailedFn,
        readTranscriptFn: deps.readTranscriptFn,
        nowFn,
        sleepFn,
        verifierGoneFn: deps.verifierGoneFn,
        verifierProofDeps,
        runnerGoneFn: deps.runnerGoneFn,
        runnerProofDeps,
        bootTimeFn: deps.bootTimeFn,
      },
    });
  } finally {
    process.off("SIGINT", onSigint);
  }

  // —— 单一最终输出点（每条路径恰好一份；SIGINT 与正常完成的竞争只有一个出口：
  //    置位后即便本轮已判收口，也只输出中断结果并退出 130，绝不出第二份）。
  //    第 118 批 B：终行渲染抽到 renderInterruptedSettlementOutcome /
  //    renderSettledOutcome（单目标与多目标共用同一份），本命令只打印与设
  //    退出码——各分支输出字节与抽提前逐字节一致。
  if (interrupted) {
    // interrupted：退出码 130，唯一一份最终结果，标注快照读取时间。
    process.exitCode = 130;
    const rendered = renderInterruptedSettlementOutcome({ outcome, runId });
    if (asJson) console.log(JSON.stringify(rendered.json, null, 2));
    else for (const line of rendered.lines) console.log(line);
    return;
  }
  if (checkInDue && outcome.kind !== "settled") {
    // 到点先按最新快照判一次：已收口/冲突/attention 都按真实结局渲染；只有
    // 仍判不出结局的才返回 check_in_due。
    const judged = await judgeOnceFn({
      runId,
      runDir,
      deps: {
        resolveDetailedFn: deps.resolveDetailedFn,
        readTranscriptFn: deps.readTranscriptFn,
        nowFn,
        attention: true,
        acknowledgedAttentionIds,
        returnSnapshot: true,
      },
    });
    if (judged === null || judged.kind === "waiting") {
    // 第 164 批：到点只返回一次 check_in_due；退出码 6；给未收口目标的 summary
    // 与重挂命令（照抄原来的分钟数，计时重新开始）。摘要只取这次判定读到的
    // 同一份 events，不再读第二次。
    const snapshot = await checkInSnapshotFromEvents({
      events: judged?.kind === "waiting" ? judged.events : null,
      runId,
      nowMs: nowFn(),
    });
    const summary = snapshot.summary;
    const ackIds = summary !== null
      ? collectAttentionAckIds([summary])
      : acknowledgedAttentionIds;
    const rearmCommand = renderRearmCommand([runId], {
      runDirFlag, asJson, acknowledgedAttentionIds: ackIds, checkInMinutes,
    });
    const attentionId = makeCheckInAttentionId(dueAtIso);
    process.exitCode = 6;
    if (asJson) {
      console.log(JSON.stringify({
        settled: false,
        runId,
        state: snapshot.state,
        reason: "check_in_due",
        attentionId,
        dueAt: dueAtIso,
        summary,
        rearmCommand,
      }, null, 2));
      return;
    }
    console.log(`Run: ${runId} (${snapshot.state})`);
    console.log(`Check-in due: ${dueAtIso} (attentionId ${attentionId}); this target has not settled; WAO only reports facts, whether to correct course is the Lead's decision.`);
    if (summary === null) {
      console.log("Summary: unavailable");
    } else {
      console.log(attentionCountsLine(summary));
      for (const line of attentionRecentLines(summary)) console.log(line);
    }
    console.log(`Re-arm: ${rearmCommand}`);
    return;
    }
    outcome = judged;
  }
  // 第 120 批续修（审查 B3）：本命令共享一个派生读器（单目标与多目标各一次
  // 预筛）；按根缓存由服务侧负责。
  const supersessionReader = createLineageSupersession({
    runDir,
    ...(typeof deps.readTranscriptFn === "function" ? { readTranscriptFn: deps.readTranscriptFn } : {}),
  });
  const rendered = await renderSettledOutcome({
    outcome, runId, runDir, deps: { ...deps, supersessionReader },
  });
  if (outcome.kind === "attention") {
    const ackIds = collectAttentionAckIds([outcome.summary]);
    const rearmCommand = renderRearmCommand([runId], {
      runDirFlag, asJson, acknowledgedAttentionIds: ackIds, checkInMinutes,
    });
    rendered.lines.push(`Re-arm: ${rearmCommand}`);
    rendered.json.rearmCommand = rearmCommand;
  }
  // 第 344 批续修：采纳提醒在 renderSettledOutcome 共用出口逐支附加（含收口/冲突/
  // 验证者不在/runner 不在/不可信），此处不再重复。
  if (asJson) console.log(JSON.stringify(rendered.json, null, 2));
  else for (const line of rendered.lines) console.log(line);
  if (rendered.exitCode !== 0) process.exitCode = rendered.exitCode;
}

// 第 118 批 B 抽提：收口等待 outcome 的终行渲染器——单目标命令与多目标命令
// 共用同一份（每分支的文本行、JSON 对象与退出码一次算好返回，调用面只负责
// 打印与 process.exitCode）；各分支字符串与键序原样保留（单目标现有用例守着
// 逐字节一致）。

/** 中断快照（SIGINT）：单目标与多目标（逐目标）同一份三行文本 / JSON。
 * TD-400 续修：多目标的停表路径可能给出没有 snapshotReadAt 的合成 interrupted
 * outcome（到点判定后仍无结局的目标），或 outcome 整项缺失——快照时间不是有限
 * 数字就按 null（"never"）处理，outcome 缺失按"未判定"出行，绝不抛 RangeError。 */
function renderInterruptedSettlementOutcome({ outcome, runId }) {
  const snapshotReadMs = Number.isFinite(outcome?.snapshotReadAt) ? outcome.snapshotReadAt : null;
  const snapshotReadIso = snapshotReadMs === null ? null : new Date(snapshotReadMs).toISOString();
  const settlement = outcome?.settlement ?? null;
  const state = settlement?.facts?.state ?? "unknown";
  return {
    lines: [
      `Run: ${runId} (${state})`,
      `Settlement: ${settlement ? `${settlement.status} (${settlement.reason})` : "not yet judged"}`,
      `(interrupted; snapshot read at ${snapshotReadIso ?? "never"})`,
    ],
    json: {
      settled: false,
      runId,
      interrupted: true,
      state,
      settlement: settlement
        ? { status: settlement.status, reason: settlement.reason, facts: settlement.facts }
        : null,
      snapshotReadAt: snapshotReadIso,
    },
  };
}


// b197：空完成（worker 没产出任何模型输出）的收口事实行。权威是绑定本 run 的
// run.completed 上的闭集 completionMarker（控制面事实；诊断面同一 fail-closed
// 绑定读法见 src/diagnosis.js）。收口输出把这件事放在第一屏——b197 现场里 Lead
// 是 17 分钟后才发现这一轮模型根本没干活。只陈述事实，不解释、不裁决；没有这个
// marker 的运行输出逐字不变。
const COMPLETED_EMPTY_TEXT_LINE =
  "Completion: completed_empty — the worker produced no model output; any delivery from this run carries no new work.";

/**
 * @param {object[]|null} events — 等待器读到的同一份快照事件
 * @param {string} runId
 * @returns {boolean} 该 run 的 run.completed 是否带 completed_empty 标记
 */
function runCompletedEmpty(events, runId) {
  return Array.isArray(events) && events.some(
    (e) => e && e.type === "run.completed"
      && e.runId === runId
      && e.completionMarker === "completed_empty",
  );
}

// 第 136 批：收口终行的交付要点里列出的改动路径条数（文本行与 JSON 对象用同
// 一个小常量——两面给同一批事实）。
const SETTLED_DELIVERY_FILES_SHOWN = 3;

function shortCommit(commit) {
  return commit.slice(0, 12);
}

/**
 * 第 136 批：delivery_settled 的交付投影——只读等待器已读到的那份快照
 *（events），不另读。事实权威是 validateDeliveryFacts（runId-bound，与收口判定
 * 同一模式；delivery_settled 只在它判 valid 时成立）。
 *   - ref：交付身份（提交号与基线）。事实有效就有；Land 只依赖它与谱系事实。
 *   - delivery：交付要点（ref 加路径）。路径经 projectDeliveryChangedPaths（与
 *     MCP run_delivery 同一个有界、安全、相对路径投影）再过同一个环境密钥值
 *     脱敏。续修：路径投影不成立时为 null——不能连 Land 一起丢。
 * 没有有效交付返回 null：收口判定与退出码不受影响，终行只是不带这两项。
 * @param {object} events — 等待器读到的快照事件
 * @param {string} runId
 * @returns {{ref: {deliveryCommit: string, baseCommit: string}, delivery: {deliveryCommit: string, baseCommit: string, changedFileCount: number, changedPaths: string[]}|null}|null}
 */
function projectSettledDelivery(events, runId) {
  if (!Array.isArray(events)) return null;
  const facts = validateDeliveryFacts(events, { expectedRunId: runId, allowVerificationPending: true });
  if (!facts.valid || !facts.createdRef) return null;
  const ref = {
    deliveryCommit: facts.createdRef.deliveryCommit,
    baseCommit: facts.createdRef.baseCommit,
  };
  try {
    const { changedFileCount, changedPaths } = projectDeliveryChangedPaths({
      changedFiles: facts.createdRef.changedFiles,
      limit: SETTLED_DELIVERY_FILES_SHOWN,
    });
    // 与 MCP run_delivery 同一脱敏：路径被环境密钥值改写就整条折成固定标记。
    const redactor = createSecretRedactor();
    return {
      ref,
      delivery: {
        ...ref,
        changedFileCount,
        // 键名与 MCP run_delivery 同名（续修：changedFiles 改 changedPaths）。
        changedPaths: changedPaths.map((p) => {
          const redacted = redactor.redactString(p);
          return redacted === p ? p : "[REDACTED]";
        }),
      },
    };
  } catch {
    return { ref, delivery: null };
  }
}

/**
 * 第 136 批：交付要点的文本行（提交号与基线各前 12 位、文件总数、前几个路径）。
 * 路径经 escapeControlChars：U+2028/U+2029 这类合法文件名字符在文本行里写成
 * 可见转义、不断行；JSON 与 run_delivery、审查面保留原路径（复核续修）。
 */
function deliveryTextLine(delivery) {
  const paths = delivery.changedPaths.length > 0
    ? `: ${delivery.changedPaths.map((p) => escapeControlChars(p)).join(", ")}${delivery.changedFileCount > delivery.changedPaths.length ? "…" : ""}`
    : "";
  return `Delivery: ${shortCommit(delivery.deliveryCommit)} on ${shortCommit(delivery.baseCommit)}, ${delivery.changedFileCount} file(s)${paths}`;
}

/**
 * 第 136 批：续修子交付的落地方式。子交付的提交建在谱系基线上、带累积树，不在
 * 父交付之上——从父交付 fast-forward 会失败，所以写明从基线落地。
 * 续修：谱系事实取 --since-parent（决定 0116）用的同一份读取
 *（resolveContinuationParentEdge——只认转录第一条续修事实，尾补的声明不算），
 * 不另写规则；它要读父转录，读不到与 --since-parent 同样当"没有父运行"。
 * 只依赖谱系事实与交付基线（ref），不依赖路径投影。已拒收、或已有被采纳的
 * 后代（谱系只落地最终候选）的交付不会被落地，也不给。
 */
async function continuationLandNote(ref, { events, runId, runDir, readTranscriptFn, acceptanceStatus, supersededByRunId }) {
  if (ref === null || supersededByRunId || acceptanceStatus === "rejected") return null;
  try {
    await resolveContinuationParentEdge({ runId, events, runDir, readTranscriptFn });
  } catch {
    return null;
  }
  return `cumulative tree on the lineage base ${shortCommit(ref.baseCommit)}; fast-forward or merge from the base, not from the parent delivery.`;
}

/**
 * b243：收口终行的两个打包事实——失败码与谱系根，都从等待器手上的同一份快照事件读，
 * 不另读转录（调用方传进 buildNextStep 的 extras，渲染面不重新读）。
 *   - deliveryCode：唯一一条绑定本 runId 的 run.delivery_failed 的 deliveryCode，经
 *     deliveryFailureCodes 的闭集投影（未知/畸形折成 "unknown"，不把原始值带进文案）；
 *   - lineageRootRunId：declaredLineageRoot 的纯判定（与 lead_preflight 同一函数）；声明
 *     冲突时留 null——终行退回本运行自己的 id（lineage-close 自己沿声明根解析）。
 */
function packagingFactsOf(events, runId) {
  const list = Array.isArray(events) ? events : [];
  const failed = list.find((e) => e && e.type === "run.delivery_failed" && e.runId === runId);
  const declared = declaredLineageRoot(list, runId);
  return {
    deliveryCode: failed === undefined ? null : safeProjectPackagingCode(failed.deliveryCode),
    lineageRootRunId: declared.conflict ? null : declared.rootRunId,
  };
}

/**
 * 闭集 outcome（非 interrupted）的终行渲染：settled / verifier_gone /
 * runner_gone / runner_unproven / conflict / untrusted 每支的文本行、JSON
 * 对象与退出码（0 = 调用面不设 process.exitCode）。settled 支的可续提示判定
 *（决定 0112）照旧用等待器读到的同一份快照事件，不另读新快照；第 136 批起
 * delivery_settled 另给交付要点（Delivery 行 / JSON delivery 对象），同样只取
 * 这份快照；续修子交付的落地方式（Land 行 / JSON land）的谱系事实用
 * --since-parent 的读取，会读一次父转录。
 * b197：本 run 的 run.completed 带 completionMarker=completed_empty 时，Settlement
 * 行后多一行 Completion 事实（worker 零产出、交付不携带新工作）；同一次收口里
 * delivery_continuable 的 nextStep 改说空完成事实，不再建议续接同一会话。
 */
async function renderSettledOutcomeForKind({ outcome, runId, runDir, deps = {} }) {
  if (outcome.kind === "settled") {
    const s = outcome.settlement;
    // 决定 0112：delivery_settled、未采纳、且同一份快照判定为可续谱系成员时，
    // 收口终行改用 delivery_continuable 提示（窄缺陷可用 run_continue 续修——
    // CLI 面写 `wao runs continue`）；其余照旧 settled_line。判定用等待器读到的
    // 同一份快照事件，不另读新快照。
    // 第 120 批：未裁定的收口交付若已有被采纳的后代（派生事实），终行改用
    // delivery_superseded——不再说"等裁决"，也不给 run_continue 提示。
    let situation = "settled_line";
    let acceptanceStatus = s.facts.acceptanceStatus;
    let supersededByRunId = null;
    if (s.reason === "delivery_settled" && s.facts.acceptanceStatus !== "accepted"
      && s.facts.acceptanceStatus !== "rejected") {
      supersededByRunId = await deriveSupersededByRunId({
        runId,
        events: outcome.events,
        runDir,
        readTranscriptFn: deps.readTranscriptFn ?? readTranscript,
        // 第 120 批续修（审查 B3）：多目标等待共享同一个派生读器（一次预筛）。
        supersessionReader: deps.supersessionReader,
      });
    }
    if (supersededByRunId) {
      situation = "delivery_superseded";
    } else if (s.reason === "delivery_settled"
      && Array.isArray(outcome.events)
      && outcome.events.some((e) => e && e.type === "run.rerun" && e.runId === runId)) {
      // 第 165 批（final）：重放过的运行不能续派——终行不再建议 runs continue。
      situation = "parent_resumed";
    } else if (s.reason === "delivery_settled" && s.facts.acceptanceStatus !== "accepted"
      && await deliveryContinuableHint({
        events: outcome.events, runId, runDir,
        // 与 service 侧一致：根是别的 run 时经可注入读器读根转录。
        readTranscriptFn: deps.readTranscriptFn ?? readTranscript,
      })) {
      situation = "delivery_continuable";
      // 服务/收口事实里表示未决定的 "pending" 转成 null（buildNextStep 的合同）。
      acceptanceStatus = s.facts.acceptanceStatus === "rejected" ? "rejected" : null;
    }
    // b197：空完成事实（绑定本 run 的 run.completed.completionMarker=completed_empty）。
    // 收口输出多一行事实；可续提示也不再建议续接同一会话（buildNextStep 的
    // completedEmpty 入参），其余情形逐字不变。
    const completedEmpty = runCompletedEmpty(outcome.events, runId);
    // b243：打包失败（尤其 empty_diff）的收口终行要两个事实——失败码与谱系根，
    // 从同一份快照读（见 packagingFactsOf），不另读转录。
    // b246 续修：no_delivery_requested 的终行要按终态分流（failed 说明失败并补诊断/
    // 关线出口，completed 不变）——终态也来自同一份收口事实。
    const packaging = s.reason === "packaging_failed" ? packagingFactsOf(outcome.events, runId) : null;
    // 第 338 批：没请求交付、正常完成且有产出的可续运行，终行带上续接命令（同一判定函数）。
    const continuable = s.reason === "no_delivery_requested" && s.facts.state === "completed" && !completedEmpty
      && await deliveryContinuableHint({
        events: outcome.events, runId, runDir,
        readTranscriptFn: deps.readTranscriptFn ?? readTranscript,
      });
    const diagnosisStep = situation === "settled_line" && s.reason !== "delivery_settled" && s.facts.state === "failed"
      ? diagnosisNextStep({ surface: "cli", events: outcome.events, runId })
      : null;
    const nextStep = diagnosisStep ?? buildNextStep({
      surface: "cli",
      situation,
      runId,
      settlementReason: s.reason,
      ...(continuable ? { continuable } : {}),
      acceptanceStatus,
      terminalState: s.facts.state,
      ...(completedEmpty ? { completedEmpty } : {}),
      ...(supersededByRunId ? { supersededByRunId } : {}),
      ...(packaging !== null ? packaging : {}),
    });
    const reverify = s.facts.reverifyStatus === "complete" ? `; reverify ${s.facts.effectiveVerificationStatus}` : "";
    const verification = s.facts.verificationStatus ? `; verification ${s.facts.verificationStatus}${reverify}` : "";
    // 第 136 批：交付要点取自等待器读到的同一份快照；没有交付（或投影不成立）时
    // 不带这一行 / 这个键。续修：Land 只依赖交付身份与谱系事实（--since-parent
    // 的读取，见 continuationLandNote），路径投影不成立时照样给。
    const projected = s.reason === "delivery_settled" ? projectSettledDelivery(outcome.events, runId) : null;
    const delivery = projected?.delivery ?? null;
    const land = await continuationLandNote(projected?.ref ?? null, {
      events: outcome.events, runId, runDir, readTranscriptFn: deps.readTranscriptFn ?? readTranscript,
      acceptanceStatus: s.facts.acceptanceStatus, supersededByRunId,
    });
    return {
      exitCode: 0,
      lines: [
        `Run: ${runId} (${s.facts.state})`,
        `Settlement: settled (${s.reason}${verification})`,
        ...(completedEmpty ? [COMPLETED_EMPTY_TEXT_LINE] : []),
        ...(delivery ? [deliveryTextLine(delivery)] : []),
        ...(land ? [`Land: ${land}`] : []),
        `Next step: ${nextStep}`,
      ],
      json: {
        settled: true,
        runId,
        state: s.facts.state,
        settlement: { status: s.status, reason: s.reason, facts: s.facts },
        ...(delivery ? { delivery } : {}),
        ...(land ? { land } : {}),
        nextStep,
      },
    };
  }
  if (outcome.kind === "verifier_gone") {
    // 决定 0096：证明成立且重读仍是终态等验证。退出码 3。completed 形状不可
    // 重试（验证者死了就是死了）；终态 failed 的形状——只有重新打包的交付会
    // 走到这里——可再按相同范围重跑验证（nextStep 给 CLI 命令
    // `wao runs delivery repackage`；MCP 的 run_delivery_repackage 同义），nextStep
    // 按收口事实里的终态分支（B91）。
    // JSON 以 reason 与本轮的不可信面区分；只给闭集 basis，不回显 pid/路径。
    const s = outcome.settlement;
    const nextStep = buildNextStep({
      surface: "cli",
      situation: "verifier_gone",
      runId,
      acceptanceStatus: s.facts.acceptanceStatus,
      terminalState: s.facts.state,
    });
    return {
      exitCode: 3,
      lines: [
        `Run: ${runId} (${s.facts.state})`,
        `Stuck: the verification of ${runId} has no outcome and no WAO process that could finish it remains (${outcome.basis}); waiting will not change this.`,
        `Next step: ${nextStep}`,
      ],
      json: {
        settled: false,
        runId,
        state: s.facts.state,
        reason: "verifier_gone",
        basis: outcome.basis,
        nextStep,
      },
    };
  }
  if (outcome.kind === "runner_gone") {
    // 第 83 批 B：runner 缺席证明成立且重读仍非终态。退出码 3（不可重试）；
    // 证据是 settle 五道门的只读干跑，无单一 basis 可回显——事实句说清"无活
    // owner 心跳、无可能仍在驱动它的进程"，不回显 pid/路径/命令行。
    // TD-341（第 89 批 C3）：附 runner stderr 尾部（展示处理后的文本，限长）；
    // 无文件/空文件分固定文案（第 89 批之前派发、未经 resume 接管的运行没有文件）。
    const s = outcome.settlement;
    const nextStep = buildNextStep({ surface: "cli", situation: "runner_gone", runId });
    const stderrText = runnerStderrTailText(runDir, runId);
    return {
      exitCode: 3,
      lines: [
        `Run: ${runId} (${s.facts.state})`,
        `Stuck: the runner of ${runId} is gone (no live owner heartbeat, no process that could still drive it); waiting will not change this.`,
        `Runner stderr tail: ${stderrText}`,
        `Next step: ${nextStep}`,
      ],
      json: {
        settled: false,
        runId,
        state: s.facts.state,
        reason: "runner_gone",
        runnerStderrTail: stderrText,
        nextStep,
      },
    };
  }
  if (outcome.kind === "runner_unproven") {
    // 第 107 批：静默满 30 分钟、owner 心跳不新鲜、但本轮 runner 缺席证明被
    // "未知类"理由拒绝（RUNNER_UNPROVEN_REFUSALS）——证明不了 runner 已不在，
    // 也证明不了它还在。退出码 5 报警，由 Lead 决定；WAO 不改运行状态。措辞
    // 纪律：不说 "waiting will not change this"、不断言 runner 已死；重启关系
    // 成立时照实陈述（开机晚于最后活动——重启前的 runner 活不过重启，但开机后
    // 有人续跑不能排除）。
    const s = outcome.settlement;
    const report = runnerUnprovenReport({
      state: s.facts.state, refusal: outcome.refusal, quietMs: outcome.quietMs, rebooted: outcome.rebooted,
    });
    const nextStep = buildNextStep({ surface: "cli", situation: "runner_unproven", runId });
    return {
      exitCode: 5,
      lines: [
        `Run: ${runId} (${s.facts.state})`,
        ...report.lines,
        `Next step: ${nextStep}`,
      ],
      json: {
        settled: false,
        runId,
        state: s.facts.state,
        reason: "runner_unproven",
        ...report.fields,
        nextStep,
      },
    };
  }
  if (outcome.kind === "attention") {
    // 第 164 批（TD-395）：看到可数苗头就提前返回。退出码 6；目标非终态，
    // 多目标命令会把它留在重挂目标里。
    return renderAttentionOutcome({ outcome, runId });
  }
  if (outcome.kind === "conflict") {
    return {
      exitCode: 4,
      lines: [
        `Conflict: ${runId} has multiple distinct transcript copies — refusing to pick one.`,
        `Diagnostics: wao runs diagnose ${runId}`,
      ],
      // TD-400：顶层 reason 跟着结局走——冲突写冲突，不能写成 check_in_due。
      json: { settled: false, runId, conflict: true, reason: "conflict", diagnostics: `wao runs diagnose ${runId}` },
    };
  }
  if (outcome.kind === "untrusted") {
    // 最后一轮读到了快照、只是交付事实不能收口（如终态前没打包的失败运行）时，
    // 照实说"无法判定"并给出运行状态；读取/解析层的失败才说"不可信"。
    const undeterminable = outcome.reason.startsWith("undeterminable:");
    const state = undeterminable ? outcome.settlement.facts.state : null;
    return {
      exitCode: 3,
      lines: undeterminable ? [
        `Run: ${runId} (${state})`,
        `Undeterminable: the delivery facts cannot settle (${outcome.reason.slice("undeterminable:".length)}); waiting will not change them.`,
        `Diagnostics: wao runs diagnose ${runId}; delivery facts: wao runs delivery ${runId}`,
      ] : [
        `Untrusted: ${RUNS_WAIT_SETTLED_MAX_UNTRUSTED_ROUNDS} consecutive rounds could not be trusted (last: ${outcome.reason}).`,
        `Diagnostics: wao runs diagnose ${runId}`,
      ],
      json: {
        settled: false,
        runId,
        ...(state ? { state } : {}),
        untrustedRounds: outcome.rounds,
        reason: outcome.reason,
        diagnostics: `wao runs diagnose ${runId}`,
      },
    };
  }
  // 闭集之外的 kind 是接线错误：响亮失败，不静默无输出。
  throw new Error(`renderSettledOutcome: unknown outcome kind: ${JSON.stringify(outcome.kind)}`);
}

/**
 * 第 344 批续修：单目标与多目标共用的终态渲染出口——每一支终态终行（收口/冲突/
 * 验证者不在/runner 不在/不可信）末尾附采纳提醒；非终态出口（attention 保持等待、
 * SIGINT 中断）不附。判定用等待器已经拿到的同一份 outcome.events（纯事实投影，
 * 不再读转录）；非 auditor 不加。JSON 逐项带自己的 roleAdvisory 键，文本逐行附加。
 */
async function renderSettledOutcome({ outcome, runId, runDir, deps = {} }) {
  const rendered = await renderSettledOutcomeForKind({ outcome, runId, runDir, deps });
  const roleAdvisory = outcome.kind !== "attention"
    ? reviewAdoptionAdvisoryForEvents(outcome.events, runId)
    : null;
  if (roleAdvisory) {
    rendered.lines.push(roleAdvisory);
    rendered.json.roleAdvisory = roleAdvisory;
  }
  return rendered;
}

// 第 118 批 B：多目标收口等待的退出码聚合——本轮各结局按单目标规则各得一个
// 码，进程退出码取最需要处置的那个（4 持久冲突 > 5 runner_unproven > 3 卡死/
// 不可信 > 6 看到苗头/check-in 到期 > 0 收口）；SIGINT 是独立出口（130），
// 不进该聚合。
const MULTI_WAIT_EXIT_RANK = { 0: 0, 6: 1, 3: 2, 5: 3, 4: 4 };

/**
 * 第 118 批 B：`wao runs wait <runId> [<runId>...] --until-settled`——一条
 * 命令等多个运行（去重后 2–16 个，解析层已保证；只与 --until-settled 同用）。
 * 每个目标并发跑一个既有的收口等待器 waitRunSettlement（同一算法、同一注入
 * 缝，不复制收口判定）；第一个目标出本轮第一个真实结局（单目标模式下会让
 * 命令退出的任何结局）后立即停表（续修 1：唤醒在睡的等待器、等待器不再开始
 * 新的缺席证明；在途证明跑完），对其余每个目标用 judgeRunSettlementOnce 做
 * 一次即时判定（不额外等待），同轮已出结局的等待器结果一并算进本轮——然后
 * 只做一次最终输出：
 *   - 本轮每个有结局的目标各打印与单目标完全同款的终行（同一 renderSettledOutcome）；
 *   - 仍有目标在等时补 `Still waiting: …` 与重挂行（续修 4：照抄原命令的
 *     --run-dir〔含空白或 PowerShell 特殊字符时加单引号，见 quoteRunDirFlag〕与
 *     JSON 模式的 --format json，可直接照抄执行；全部有结局则两行都不出现）；
 *     JSON 是 { multi, results, remaining, rearmCommand }（results 每项与单目标
 *     JSON 同形）。
 * 退出码聚合见 MULTI_WAIT_EXIT_RANK；SIGINT（130，续修 3：处理器保持到最终
 * 输出完成，即时判定期间按 Ctrl+C 也走同一出口）压过聚合：已有结局的目标照
 * 常打印结局行，其余目标打印单目标同款的中断快照行，remaining 与重挂行只列
 * 没有结局的目标。
 * 续修 2：两道缺席证明经共享串行队列注入各等待器（同一时刻至多一个证明在
 * 跑，算法与各等待器自己的 5 分钟节流不动）——16 个目标同时各起一次进程扫描
 * 会自己制造负载、把已静默满 30 分钟的目标误报成 runner_unproven。
 * 进度行由各等待器自带 runId（不改）；JSON 模式照旧走 stderr、stdout 只留最
 * 终 JSON。
 */
async function runsWaitMultiUntilSettledCommand({
  runIds, asJson, runDir, runDirFlag, acknowledgedAttentionIds = [], checkInMinutes,
}, deps = {}) {
  // 决定 0096 / 第 83 批 B 同款注入：读器与 settle 同一套（默认实现），测试可经
  // proof deps 覆写。多目标共用同一份注入；各等待器与即时判定各自独立记账
  //（节流与不可信计数互不串）。
  const nowFn = deps.nowFn ?? Date.now;
  const verifierProofDeps = {
    nowFn,
    ...(deps.verifierProofDeps ?? {}),
  };
  const runnerProofDeps = {
    nowFn,
    ...(deps.runnerProofDeps ?? {}),
  };
  // 第 164 批：命令层 check-in 计时（多目标也只有一个截止时刻/一次输出）。
  const waitStartedAt = nowFn();
  const dueAtMs = checkInMinutes === undefined
    ? null
    : waitStartedAt + checkInMinutes * 60_000;
  const dueAtIso = dueAtMs === null ? null : new Date(dueAtMs).toISOString();
  let checkInDue = false;
  // 第 164 批：重挂命令需要的"本次所有目标最新摘要"——等待器每轮回传同一份
  // 投影（含没有未确认信号时），这样 --ack 能带上已确认但仍在 signals 里的 id。
  const latestSummaries = new Map();
  // 停表双源，都只置位：SIGINT（真中断，压过一切）与"已有目标出真实结局"。
  // 续修 1：置位的同时唤醒所有在睡的等待器（停表是"立即停"，不是"睡满这一轮
  // 再说"）；停表后才开始的睡眠直接返回（电平触发，不靠唤醒竞速）。
  let sigint = false;
  let stopWaiters = false;
  const sleepWakeups = new Set();
  const wakeAllSleepers = () => {
    for (const wake of [...sleepWakeups]) wake();
  };
  const stopNow = () => {
    stopWaiters = true;
    wakeAllSleepers();
  };
  const onSigint = () => { sigint = true; stopNow(); };
  process.on("SIGINT", onSigint);
  // 续修 1：各等待器的睡眠可被停表唤醒。注入缝（deps.sleepFn）包一层竞速；
  // 缺省分支自己起定时器并在唤醒时 clearTimeout——被放弃的睡眠不留悬挂定时
  // 器，命令输出后进程立即退出（不拖一个 15 秒的尾巴）。
  const baseSleepFn = deps.sleepFn !== undefined
    ? async (ms) => {
      if (stopWaiters) return;
      let wake;
      const woken = new Promise((resolve) => { wake = resolve; });
      sleepWakeups.add(wake);
      try {
        await Promise.race([deps.sleepFn(ms), woken]);
      } finally {
        sleepWakeups.delete(wake);
      }
    }
    : (ms) => new Promise((resolve) => {
      if (stopWaiters) {
        resolve();
        return;
      }
      let timer = null;
      const finish = () => {
        sleepWakeups.delete(finish);
        if (timer !== null) clearTimeout(timer);
        resolve();
      };
      sleepWakeups.add(finish);
      timer = setTimeout(finish, ms);
    });
  const sleepFn = async (ms) => {
    if (stopWaiters) return;
    if (dueAtMs === null) {
      await baseSleepFn(ms);
      return;
    }
    const at = nowFn();
    if (at >= dueAtMs) {
      checkInDue = true;
      stopNow();
      return;
    }
    const untilDue = dueAtMs - at;
    if (untilDue <= ms) {
      await baseSleepFn(untilDue);
      // Another target's real outcome may have stopped the table while we slept.
      if (stopWaiters) return;
      if (nowFn() >= dueAtMs) {
        checkInDue = true;
        stopNow();
      }
      return;
    }
    await baseSleepFn(ms);
  };
  // 续修 2：缺席证明共享串行队列——同一时刻至多一个证明在跑（等待器的注入缝
  // 之外再包一层；缺省函数与等待器同一份本体）。队列只延迟开始时机：证明算
  // 法、结果语义与各等待器自己的节流记账都不动。停表后才轮到的排队证明不再
  // 开始，以 null（= 无证明结果）了结——等待器对 null 的既有折法是"不构成死亡
  // 证明，继续等"，该轮随后在循环顶部以 interrupted 收口，不会拿 null 去触发
  // runner_unproven 的闭集判定。
  let proofQueueTail = Promise.resolve();
  const serializeProofFn = (fn) => async (input) => {
    const run = proofQueueTail.then(() => (stopWaiters ? null : fn(input)));
    proofQueueTail = run.then(() => {}, () => {});
    return run;
  };
  const waiterDeps = {
    pollIntervalMs: deps.pollIntervalMs,
    resolveDetailedFn: deps.resolveDetailedFn,
    readTranscriptFn: deps.readTranscriptFn,
    nowFn,
    sleepFn,
    attention: true,
    acknowledgedAttentionIds,
    verifierGoneFn: serializeProofFn(deps.verifierGoneFn ?? proveVerifierGone),
    verifierProofDeps,
    runnerGoneFn: serializeProofFn(deps.runnerGoneFn ?? proveRunnerGone),
    runnerProofDeps,
    bootTimeFn: deps.bootTimeFn,
  };
  // 即时判定的注入缝（续修：测试可显式断言/控制即时判定这一步）。
  const judgeOnceFn = deps.judgeOnceFn ?? judgeRunSettlementOnce;

  const progress = (line) => {
    // 文本模式进度写 stdout；JSON 模式进度写 stderr，stdout 只留最终 JSON。
    if (asJson) console.error(line);
    else console.log(line);
  };
  const waiters = runIds.map((runId) => waitRunSettlement({
    runId,
    runDir,
    runnerGoneProof: true,
    attention: true,
    acknowledgedAttentionIds,
    onAttentionSummary: (summary) => { latestSummaries.set(runId, summary); },
    progress,
    // 第 255 批：每个目标自己的排队事实记账（同一份闸、各自的 2 分钟 / 10 分钟节流）。
    verificationQueue: createVerificationQueueNote({
      runId,
      label: "runs wait",
      nowFn,
      ...(typeof deps.createGate === "function" ? { createGate: deps.createGate } : {}),
      ...(typeof deps.readWaiter === "function" ? { readWaiter: deps.readWaiter } : {}),
    }),
    isInterrupted: () => stopWaiters,
    deps: waiterDeps,
  }).then(
    (outcome) => {
      // 第一个真实结局立即停表（唤醒在睡的、挡住还没开始的证明）；同轮已出
      // 结局的照常完整返回（一并算进本轮）。
      if (outcome.kind !== "interrupted") stopNow();
      return { runId, outcome };
    },
    (error) => {
      // 等待器意外抛错（判定链闭集之外的异常）：也停表再向上抛——与单目标同一
      // 失败面（命令终止，不出最终输出），其余等待器不悬挂。
      stopNow();
      throw error;
    },
  ));

  // 续修 3：SIGINT 处理器保持到最终输出完成——即时判定与渲染期间按 Ctrl+C 仍
  // 有中断输出（try/finally 全程罩住，输出完才注销）。
  let waited;
  let deadlineCheckIn = null;
  let deadlineOutcomes = null;
  try {
    waited = await Promise.all(waiters);
    if (checkInDue && !sigint
      && waited.every(({ outcome }) => outcome.kind === "interrupted")) {
      // 到点后每个目标只读一次快照：judge 返回真实结局或 waiting+events；摘要只用
      // 这份 events，不再二次读取。
      let anyReal = false;
      const waitingByRun = new Map();
      deadlineOutcomes = new Map();
      for (const runId of runIds) {
        const judged = await judgeOnceFn({
          runId, runDir, deps: { ...waiterDeps, returnSnapshot: true },
        });
        if (judged !== null && judged.kind !== "waiting") {
          anyReal = true;
          deadlineOutcomes.set(runId, judged);
        } else {
          deadlineOutcomes.set(runId, null);
          waitingByRun.set(runId, judged);
        }
      }
      if (anyReal) {
        const checkInSummaries = [];
        for (const [runId, judged] of waitingByRun) {
          const snapshot = await checkInSnapshotFromEvents({
            events: judged?.events ?? null,
            runId,
            nowMs: nowFn(),
          });
          checkInSummaries.push({ runId, state: snapshot.state, summary: snapshot.summary });
        }
        if (checkInSummaries.length > 0) {
          deadlineCheckIn = {
            attentionId: makeCheckInAttentionId(dueAtIso),
            dueAt: dueAtIso,
            summaries: checkInSummaries,
          };
        }
        waited = runIds.map((runId) => ({
          runId,
          outcome: deadlineOutcomes.get(runId) ?? { kind: "interrupted" },
        }));
      } else {
      // 第 164 批：到点整条命令只返回一次 check_in_due；每个未收口目标各给一份
      // 同一份快照算出的 summary。attentionId 由本次截止时刻派生，不带证据 seq。
      const unclosed = runIds;
      const results = [];
      for (const runId of unclosed) {
        const judged = waitingByRun.get(runId);
        const snapshot = await checkInSnapshotFromEvents({
          events: judged?.events ?? null,
          runId,
          nowMs: nowFn(),
        });
        results.push({ runId, state: snapshot.state, summary: snapshot.summary });
      }
      const ackIds = collectAttentionAckIds(results.map((row) => row.summary));
      const rearmCommand = renderRearmCommand(unclosed, {
        runDirFlag, asJson, acknowledgedAttentionIds: ackIds, checkInMinutes,
      });
      const attentionId = makeCheckInAttentionId(dueAtIso);
      process.exitCode = 6;
      if (asJson) {
        console.log(JSON.stringify({
          multi: true,
          settled: false,
          reason: "check_in_due",
          attentionId,
          dueAt: dueAtIso,
          results,
          remaining: unclosed,
          rearmCommand,
        }, null, 2));
        return;
      }
      console.log(`Check-in due: ${dueAtIso} (attentionId ${attentionId}); ${unclosed.length} target(s) not settled; WAO only reports facts, whether to correct course is the Lead's decision.`);
      for (const row of results) {
        console.log(`Run: ${row.runId} (${row.state})`);
        if (row.summary === null) {
          console.log("Summary: unavailable");
        } else {
          console.log(attentionCountsLine(row.summary));
          for (const line of attentionRecentLines(row.summary)) console.log(line);
        }
      }
      if (unclosed.length > 0) {
        console.log(`Still waiting: ${unclosed.join(" ")}`);
        console.log(`Re-arm: ${rearmCommand}`);
      }
      return;
      }
    }
    // 每目标定结局：等待器的真实结局照用；被停掉的做一次即时判定（不额外等待），
    // 判不出结局（未收口/无法判定/读不到/确认解析变化——含确认阶段冲突）的按
    // "仍在等"交回。
    const outcomeByRun = new Map();
    for (const { runId, outcome } of waited) {
      outcomeByRun.set(
        runId,
        deadlineOutcomes?.has(runId)
          ? deadlineOutcomes.get(runId)
          : (outcome.kind === "interrupted"
            ? await judgeOnceFn({ runId, runDir, deps: waiterDeps })
            : outcome),
      );
    }
    // —— 单一最终输出点（每条路径恰好一份；SIGINT 与正常完成的竞争只有一个
    //    出口：sigint 置位后以 130 退出，仍只输出这一份）——
    const interruptOutcomeByRun = new Map(waited.map(({ runId, outcome }) => [runId, outcome]));
    // 第 120 批续修（B3/E2）：多目标共享一个派生读器；收根与渲染用**同一个集合**
    // （`outcomeByRun`——停表后才即时判定的目标也在这里），并且只收真会走到
    // forRoot 的根（`supersessionCandidateGate` 与 forRun 共用同一判定，普通目标
    // 不再触发全库扫描）。
    const supersessionReader = createLineageSupersession({
      runDir,
      ...(typeof deps.readTranscriptFn === "function" ? { readTranscriptFn: deps.readTranscriptFn } : {}),
      ...(typeof deps.supersessionReadBytesFn === "function" ? { readBytesFn: deps.supersessionReadBytesFn } : {}),
    });
    const renderDeps = { ...deps, supersessionReader };
    try {
      const roots = new Set();
      for (const [runId, outcome] of outcomeByRun) {
        if (outcome?.kind !== "settled" || !Array.isArray(outcome.events)) continue;
        if (!supersessionCandidateGate(outcome.events, runId).candidate) continue;
        const declared = declaredLineageRoot(outcome.events, runId);
        if (!declared.conflict && typeof declared.rootRunId === "string") roots.add(declared.rootRunId);
      }
      if (roots.size > 0) await supersessionReader.prepare([...roots]);
    } catch { /* 预筛失败：各目标派生各自兜底为"不推导" */ }
    const rendered = [];
    const remaining = [];
    for (const runId of runIds) {
      const outcome = outcomeByRun.get(runId) ?? null;
      if (outcome !== null && outcome.kind !== "attention") {
        rendered.push(await renderSettledOutcome({ outcome, runId, runDir, deps: renderDeps }));
        continue;
      }
      if (outcome?.kind === "attention") {
        // 第 164 批：attention 是提前返回的结局，但不是终态——目标仍留在重挂
        // 目标里（不像 settled 那样移除）。
        rendered.push(await renderSettledOutcome({ outcome, runId, runDir, deps: renderDeps }));
        remaining.push(runId);
        continue;
      }
      remaining.push(runId);
      // 续修 3：中断时没有结局的目标补单目标同款的中断快照行（数据取该等待器
      // 的 interrupted outcome——最后一次判定与快照读取时刻）；正常完成时这些
      // 目标不出终行，只进 Still waiting/重挂行。
      if (sigint) {
        rendered.push(renderInterruptedSettlementOutcome({ outcome: interruptOutcomeByRun.get(runId), runId }));
      }
    }
    if (sigint) {
      process.exitCode = 130;
    } else {
      // 退出码：本轮各结局里最需要处置的那个（4 > 5 > 3 > 6 > 0；全收口 = 不设
      // 退出码。本分支的 rendered 只含结局渲染，不含中断快照）。
      let exitCode = rendered.reduce(
        (worst, r) => (MULTI_WAIT_EXIT_RANK[r.exitCode] > MULTI_WAIT_EXIT_RANK[worst] ? r.exitCode : worst),
        0,
      );
      if (deadlineCheckIn && remaining.length > 0
        && MULTI_WAIT_EXIT_RANK[6] > MULTI_WAIT_EXIT_RANK[exitCode]) {
        exitCode = 6;
      }
      if (exitCode !== 0) process.exitCode = exitCode;
    }
    const ackIds = collectAttentionAckIds([
      ...remaining.map((runId) => latestSummaries.get(runId)),
      ...remaining.map((runId) => outcomeByRun.get(runId)?.summary),
      ...(deadlineCheckIn?.summaries ?? []).map((row) => row.summary),
    ]);
    emitMultiWaitFinal({
      asJson,
      rendered,
      remaining,
      runDirFlag,
      acknowledgedAttentionIds: ackIds,
      checkInMinutes,
      checkInDue: deadlineCheckIn,
    });
  } finally {
    process.off("SIGINT", onSigint);
  }
}

// 第 164 批：重挂命令的 --ack 取值——本次所有目标快照里仍在 signals 中的
// attentionId（已确认的和这次新叫醒的都带），超过 32 个只留锚点最新的 32 个。
function collectAttentionAckIds(summaries) {
  const byId = new Map();
  for (const summary of summaries) {
    if (!summary || !Array.isArray(summary.signals)) continue;
    for (const signal of summary.signals) {
      if (typeof signal?.attentionId !== "string") continue;
      byId.set(signal.attentionId, signal);
    }
  }
  return [...byId.values()]
    .sort((a, b) => (b.anchorSeq - a.anchorSeq) || a.attentionId.localeCompare(b.attentionId))
    .slice(0, MAX_ACKNOWLEDGED_ATTENTION_IDS)
    .map((s) => s.attentionId);
}

// 续修 4：重挂命令要能照抄执行——原命令带了 --run-dir 就带上同一个（含空白或
// PowerShell 特殊字符时加单引号）；第 164 批另照抄本次仍有效的 --ack 与原来的
// --check-in-minutes（旧截止时刻不抄，计时重新开始）；JSON 模式再带
// --format json。没有剩余目标时为 null。
function renderRearmCommand(remaining, {
  runDirFlag, asJson, acknowledgedAttentionIds = [], checkInMinutes,
}) {
  if (remaining.length === 0) return null;
  const parts = ["wao", "runs", "wait", ...remaining, "--until-settled"];
  if (runDirFlag !== undefined) {
    // 引号规则与续修受理回执的等待命令同一份（quoteRunDirFlag）。
    parts.push("--run-dir", quoteRunDirFlag(runDirFlag));
  }
  if (acknowledgedAttentionIds.length > 0) {
    parts.push("--ack", acknowledgedAttentionIds.join(","));
  }
  if (checkInMinutes !== undefined) {
    parts.push("--check-in-minutes", String(checkInMinutes));
  }
  if (asJson) parts.push("--format", "json");
  return parts.join(" ");
}

function attentionReasonLine(signal) {
  switch (signal.reason) {
    case "read_only_write_observed":
      return `read-only run wrote ${signal.count} file(s)`;
    case "outside_declared_paths":
      return `${signal.count} file(s) outside the declared paths`;
    default:
      return "an early-warning fact was observed";
  }
}

function attentionCountsLine(summary) {
  const minutes = (seconds) => (seconds === null || seconds === undefined
    ? "unknown"
    : String(Math.floor(seconds / 60)));
  return `Elapsed: ${minutes(summary.elapsedSeconds)} min, quiet: ${minutes(summary.quietSeconds)} min;`
    + ` Counts: commands=${summary.counts.commands} toolErrors=${summary.counts.toolErrorResults}`
    + ` providerRetries=${summary.counts.providerRetries} filesWritten=${summary.counts.filesWritten}`;
}

function attentionRecentLines(summary) {
  return summary.recent.map((row) => `Recent: ${row.kind}${row.exit ? ` [${row.exit}]` : ""} ${row.text}`);
}

function renderAttentionOutcome({ outcome, runId }) {
  const s = outcome.settlement;
  const signal = outcome.attention;
  const summary = outcome.summary;
  return {
    exitCode: 6,
    lines: [
      `Run: ${runId} (${s.facts.state})`,
      `Attention: ${attentionReasonLine(signal)} (attentionId ${signal.attentionId}, anchor seq ${signal.anchorSeq}, last seq ${signal.lastSeq}); WAO only reports facts, whether to correct course is the Lead's decision.`,
      attentionCountsLine(summary),
      ...attentionRecentLines(summary),
    ],
    json: {
      settled: false,
      runId,
      state: s.facts.state,
      settlement: { status: s.status, reason: s.reason, facts: s.facts },
      attention: signal,
      summary,
    },
  };
}

// 第 164 批复核：到点判定与摘要必须来自同一份快照。judgeRunSettlementOnce 在
// deps.returnSnapshot 时把读到的 events 交回；这里只做纯投影，不再读第二次。
async function checkInSnapshotFromEvents({ events, runId, nowMs }) {
  try {
    if (!Array.isArray(events)) return { state: "unknown", summary: null };
    const bound = events.filter((e) => e && e.runId === runId);
    const state = findState(bound);
    const ignoredPaths = await readRunIgnoredPaths({ events, runId });
    const projected = projectRunAttention(events, { runId, nowMs, ignoredPaths });
    return { state, summary: projected.summary };
  } catch {
    return { state: "unknown", summary: null };
  }
}

/**
 * TD-400：多目标定时叫醒的 JSON 顶层 `reason` 跟着本轮聚合结局走。有真实结局
 *（冲突 4 / runner_unproven 5 / 卡死或不可信 3）时写那个最需要处置的结局自己的
 * reason；只有聚合结局仍是"到点还在等"（退出码 6）时才写 check_in_due。定时叫醒
 * 事实本身仍完整地留在 checkInDue 对象里（带自己的 reason/attentionId/dueAt）。
 */
function aggregateWaitReason(rendered) {
  const worst = rendered.reduce(
    (acc, entry) => (MULTI_WAIT_EXIT_RANK[entry.exitCode] > MULTI_WAIT_EXIT_RANK[acc.exitCode] ? entry : acc),
    { exitCode: 0, json: null },
  );
  if (MULTI_WAIT_EXIT_RANK[worst.exitCode] <= MULTI_WAIT_EXIT_RANK[6]) return "check_in_due";
  const reason = worst.json?.reason;
  return typeof reason === "string" && reason.length > 0 ? reason : "conflict";
}

/** 多目标的唯一最终输出口：逐目标终行（单目标同款）+ 仍在等两行 / 多目标 JSON。 */
function emitMultiWaitFinal({
  asJson, rendered, remaining, runDirFlag, acknowledgedAttentionIds = [], checkInMinutes,
  checkInDue = null,
}) {
  const rearmCommand = renderRearmCommand(remaining, {
    runDirFlag, asJson, acknowledgedAttentionIds, checkInMinutes,
  });
  if (asJson) {
    const payload = {
      multi: true,
      results: rendered.map((r) => r.json),
      remaining,
      rearmCommand,
    };
    if (checkInDue !== null) {
      payload.reason = aggregateWaitReason(rendered);
      payload.attentionId = checkInDue.attentionId;
      payload.dueAt = checkInDue.dueAt;
      payload.checkInDue = {
        attention: {
          reason: "check_in_due",
          attentionId: checkInDue.attentionId,
          dueAt: checkInDue.dueAt,
        },
        summaries: checkInDue.summaries,
      };
    }
    console.log(JSON.stringify(payload, null, 2));
    return;
  }
  for (const r of rendered) {
    for (const line of r.lines) console.log(line);
  }
  if (checkInDue !== null) {
    console.log(`Check-in due: ${checkInDue.dueAt} (attentionId ${checkInDue.attentionId}); ${checkInDue.summaries.length} target(s) not settled; WAO only reports facts, whether to correct course is the Lead's decision.`);
    for (const row of checkInDue.summaries) {
      console.log(`Run: ${row.runId} (${row.state})`);
      if (row.summary === null) {
        console.log("Summary: unavailable");
      } else {
        console.log(attentionCountsLine(row.summary));
        for (const line of attentionRecentLines(row.summary)) console.log(line);
      }
    }
  }
  if (remaining.length > 0) {
    console.log(`Still waiting: ${remaining.join(" ")}`);
    console.log(`Re-arm: ${rearmCommand}`);
  }
}
