// src/application/runStatus.js
//
// M9-3A: Shared application service for read-only run status aggregation.
//
// This module is the single owner of the "what is this run doing right now"
// aggregation: state derivation, terminal detection, and activity heartbeat
// (last run.event → kind/summary/age). CLI `status` and MCP `run_status` both
// call it so the algorithm exists exactly once (no second copy).
//
// Architectural contract:
//   - Read-only: never writes transcript, owner files, or any persistent state.
//   - No argv parsing, no console.log, no process.exit.
//   - Does not import src/commands/*, src/mcp/*, MCP SDK, or zod.
//   - Depends on transcript.js (readTranscript/findState/TERMINAL_STATES),
//     delivery.js (isValidRunId), and metrics.js (boundReportScope — the R18/R20
//     observation-report binding SSOT, reused so the "何时绑定" rule lives once).
//   - M12-17: executionStage via projectExecutionStage (pure closed-set
//     projection over the SAME read-only snapshot; never writes, never probes
//     liveness, never makes a semantic judgment).
//   - TD-153: scorecard.js (SCORECARD_CHECK_NAMES — the check-name closed set
//     for projectScorecardSummary's membership validation; a leaf cross-cutting
//     module, no reverse dependency).

import { join } from "node:path";

import { readTranscript, findState, TERMINAL_STATES, extractCanonicalAgentId, isWorkerQuestionTerminal } from "../transcript.js";
import { resolveTranscriptPath } from "../projectBuckets.js";
import { isValidRunId } from "../delivery.js";
import { readRunOutputs } from "../run/runOutputs.js";
import { boundReportScope } from "../metrics.js";
import { RUN_EVENT_KINDS, RUNTIME_ACTIVITY_STATUSES, isOwnerOnlyTelemetryEvent } from "../runEvent.js";
// 批 119（A4）：带调用目标根时的归属核验（与 readRunActivity 同一 SSOT 入口）。
import { verifyRunWorkspaceOwnershipTyped as verifyRunWorkspaceOwnership } from "./runWorkspaceOwnership.js";
import { projectExecutionStage } from "./runStageProjection.js";
// TD-153: scorecard 检查名闭集 SSOT —— 投影端成员校验的唯一登记处（与构造端
// 不变式、MCP wire enum 同源，三层不可能漂移）。scorecard.js 是横切层叶模块，
// 无反向依赖，不破坏本模块的 application 分层契约。
import { SCORECARD_CHECK_NAMES } from "../scorecard.js";
// 第 164 批（TD-139）：同一份可信快照上的少量事实摘要——run_status（MCP 与
// CLI status）与等待器提前返回共用这一个投影。
import { projectRunAttention } from "./runAttention.js";
import { readRunIgnoredPaths } from "./runIgnoredPaths.js";
import {
  LEAD_ADVISORY_QUIET_SECONDS, VITAL_SIGN_RECENT_SECONDS, secondsSinceLastEffect, leadAdvisoryWireText,
  runnerGoneAdvisoryText, runnerGoneAdvisoryWireText,
  leadAdvisoryRebootWireText, rebootRelationAdvisoryText,
  ownerHeartbeatStoppedAdvisoryText, ownerHeartbeatStoppedWireText, quietHeadText,
  vitalSignAgeMs,
} from "./runQuietAdvisory.js";
// TD-341（第 89 批 C）：runner 已不在的证明入口 + 读面节流（前置筛选 + 缓存 +
// 在飞共用）。证明 deps 由调用面（MCP/CLI 适配层）注入——传非 null 对象即开证明。
import { probeRunnerGoneCached } from "./runnerGoneProof.js";
// B92 续修 1：静默分钟数与证明门 4 同一取法（被拒的重打包审计不算活动）。
import { lastQuietWindowBoundMs } from "./runSettle.js";
// 第 107 批：重启关系陈述（开机时刻 + 纯函数判定 + 租约心跳读法，全在共享层）。
import { machineBootTimeMs, rebootedSinceLastActivity, readOwnerLease, isFreshHeartbeat } from "./ownerLiveness.js";

// ===== Activity description (migrated from observe.js, TD-75 semantics) =====

/**
 * Summarize tool input by extracting the most identifying field.
 * @param {string} tool
 * @param {object} [input]
 * @returns {string}
 */
function summarizeToolInput(tool, input) {
  if (!input || typeof input !== "object") return "";
  const key = input.file_path ?? input.path ?? input.command ?? input.pattern ?? input.query;
  return key ? truncate(String(key), 80) : "";
}

/**
 * Truncate + collapse whitespace for human-readable summaries.
 * @param {string} s
 * @param {number} n
 * @returns {string}
 */
function truncate(s, n) {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > n ? t.slice(0, n) + "…" : t;
}

// TD-113（2026-08-20）: backward-scan ceiling for the repeat write counter,
// counted in EXAMINED events (interleaved ones included) — the counter is
// purely positional, no time window. Real interleaved shapes (same-path
// file_written typically 7 events apart, P90 25 — 2026-08-20 corpus scan)
// saturate the effective write count around 20-30; that still separates
// "在推进" from "卡死" without scanning an unbounded transcript.
const WRITE_REPEAT_SCAN_LIMIT = 200;

/**
 * TD-113: count the trailing run of same-path file_written events.
 * file_written events are rarely adjacent in real transcripts (every parser
 * pushes a tool_result immediately before file_written; corpus-wide only 17
 * adjacent pairs in ~6683 writes), so the count is taken on the
 * file_written SUBSEQUENCE: walk `priorEvents` backwards, skip any
 * interleaved event (tool_use/tool_result/message/thinking/...), stop at the
 * first file_written with a DIFFERENT path. Path compare is full-path, not
 * basename — two same-named files in different directories are different
 * writes (only the display stays basename, as TD-75 always rendered).
 * The scan examines at most WRITE_REPEAT_SCAN_LIMIT events, so with real
 * interleaving the effective count ceiling is far below 200 writes.
 *
 * Contract: `priorEvents` is the caller's bound scope and contains the event
 * being described as its last file_written, so the loop always counts it.
 * A mismatched caller shape degrades to "just this write" (N=1), never ×0.
 *
 * @param {Array} priorEvents 调用点传入的绑定作用域（含末条 file_written 自身）
 * @param {string} path 末条 file_written 的 path（全文比较）
 * @returns {number} N ≥ 1
 */
function countRecentSamePathWrites(priorEvents, path) {
  let n = 0;
  let scanned = 0;
  for (let i = priorEvents.length - 1; i >= 0 && scanned < WRITE_REPEAT_SCAN_LIMIT; i -= 1) {
    scanned += 1;
    const e = priorEvents[i];
    if (!e || e.kind !== "file_written") continue; // 跳过交错的任何事件
    if (e.path !== path) break; // 不同 path 的 file_written 即断
    n += 1;
  }
  return Math.max(n, 1);
}

/**
 * TD-75: Map a run.event to a Lead-readable activity kind + summary.
 * Human labels (Chinese) are the existing CLI contract — preserved exactly.
 *
 * TD-113: optional second argument carries the call-site scope context.
 * `priorEvents` is the caller's bound scope array (the same array `ev` was
 * found in — the counter's ONLY data source; the raw `events` read must never
 * feed it, see R23-B in test/run-lifecycle/boundReadSweep.test.js). The
 * counter is purely positional — it takes NO clock; the time dimension of
 * "还在动吗" stays with secondsSinceActivity (getRunStatus's single
 * injectable `_now`). Without the argument the output is byte-identical to
 * the legacy single-event form (TD-113-DEFAULT pins it); with it, a trailing
 * file_written also reports the repeat count of same-path writes as
 * `写 <file> ×N（最近）`.
 *
 * @param {object|null} ev
 * @param {object} [ctx]
 * @param {Array} [ctx.priorEvents] — 调用点绑定作用域（计数需要调用点传入 scope 上下文）
 * @returns {{lastActivityKind: string|null, lastActivitySummary: string|null}}
 */
function describeActivity(ev, { priorEvents } = {}) {
  if (!ev) return { lastActivityKind: null, lastActivitySummary: null };
  switch (ev.kind) {
    case "message":
      return { lastActivityKind: "在说话", lastActivitySummary: `worker 发言（${ev.role ?? "?"}）` };
    case "thinking":
      return { lastActivityKind: "在思考", lastActivitySummary: "worker 正在 reasoning" };
    case "command":
      return { lastActivityKind: "跑命令", lastActivitySummary: truncate(ev.command ?? "", 80) };
    case "tool_use":
      return { lastActivityKind: `用工具 ${ev.tool ?? "?"}`, lastActivitySummary: summarizeToolInput(ev.tool, ev.input) };
    case "tool_result":
      return { lastActivityKind: "收工具结果", lastActivitySummary: `${ev.tool ?? "?"} 返回${ev.isError ? "（错误）" : ""}` };
    case "file_written": {
      const name = basenameSafe(ev.path ?? "");
      // TD-113: without scope context the summary stays the legacy
      // byte-identical basename-only form; with it, append the repeat count.
      if (!Array.isArray(priorEvents)) {
        return { lastActivityKind: "在写文件", lastActivitySummary: name };
      }
      const n = countRecentSamePathWrites(priorEvents, ev.path);
      return { lastActivityKind: "在写文件", lastActivitySummary: `写 ${name} ×${n}（最近）` };
    }
    case "runtime_activity": {
      const summaries = {
        initialized: "provider 已初始化",
        streaming: "provider 正在输出",
        provider_retry: "provider 正在重试",
        process_active: "工具子进程在干活",
        files_changed: "工作目录有文件变化",
        serve_active: "serve 报告本轮仍在跑",
      };
      // TD-380：transcript 里的 status 是不可信值，先做严格成员判断再取文案。
      // 直接下标会读到原型链上的 constructor / __proto__ / toString（JavaScript
      // 内建值）；这里用闭集 includes + Object.hasOwn 双重判断（比较值、只认自有
      // 键），与心跳已停分支同一纪律，未命中一律固定文案。
      const hasSummary = RUNTIME_ACTIVITY_STATUSES.includes(ev.status)
        && Object.hasOwn(summaries, ev.status);
      return {
        lastActivityKind: "运行时状态",
        lastActivitySummary: hasSummary ? summaries[ev.status] : "provider 状态未知",
      };
    }
    default:
      return { lastActivityKind: ev.kind ?? "未知", lastActivitySummary: "" };
  }
}

function basenameSafe(p) {
  const parts = String(p).replace(/\\/g, "/").split("/");
  return parts[parts.length - 1] || "";
}

function describeLastEventMeaning(type, scope) {
  if (type === "run.stop_verified") {
    // TD-377 续修二：续跑清理的新进程可能证明不了已停，而旧目标的核验可能最后
    // 才落盘。只要绑定作用域里有一条"清理未证明"（path=resume_claim_cleanup 的
    // run.stop_unverified），且之后没有同一 backendSessionId 的清理
    // run.stop_verified 抵消它，状态面就取保守值——不把还活着的新进程报成已静默。
    if (Array.isArray(scope) && hasUnresolvedCleanupUnverified(scope)) {
      return "runtime_quiet_unverified";
    }
    return "runtime_quiet_verified";
  }
  if (type === "run.stop_unverified") return "runtime_quiet_unverified";
  return null;
}

/** 清理未证明且未被同一会话的后续清理核验抵消（TD-377 续修二，纯读）。 */
function hasUnresolvedCleanupUnverified(scope) {
  for (let i = 0; i < scope.length; i += 1) {
    const facts = scope[i];
    if (facts?.type !== "run.stop_unverified" || facts.path !== "resume_claim_cleanup") continue;
    const sessionId = facts.backendSessionId;
    let resolved = false;
    for (let j = i + 1; j < scope.length; j += 1) {
      const later = scope[j];
      if (later?.type === "run.stop_verified"
        && later.path === "resume_claim_cleanup"
        && later.backendSessionId === sessionId) {
        resolved = true;
        break;
      }
    }
    if (!resolved) return true;
  }
  return false;
}

/**
 * TD-150 批B: scorecard 可见面 — 把绑定作用域内最近一条 scorecard.checked 投影为
 * { passed, failedChecks }。failedChecks 只含未过检查的 name（WAO 代码写入的检查
 * 标签），绝不透传 evidence/detail 自由文本——run_status 的非泄漏红线由"只读
 * name 字段"这一形状保证，不靠调用方自律。无 scorecard.checked 的 run 返回
 * null（调用方据此让字段 absent——仓库惯例：缺事实 ≠ null 事实）。
 *
 * 绑定纪律：与 state/last/lastActivity 同一 R20 绑定作用域（boundReportScope 收窄），
 * 外 run 尾条伪造的 scorecard.checked 不再供给本字段。取最近一条（reverse 线性扫）：
 * correction/续跑等多次门控时末次结果胜出，与 findState 的末条语义一致。
 *
 * TD-153（2026-09-18）语义收紧：坏形状（checks 非数组/条目非对象/name 非字符串）
 * 仍按 M4 归一化丢弃；但**合法字符串且非闭集成员**的 name 从"静默透传"改为
 * throw——防历史/腐坏/伪造 transcript 绕过 checkScorecard 构造端不变式。throw
 * 沿 getRunStatus 冒出：MCP 面崩为 fixed safe text（run_status failed），CLI 面
 * 显式报错。非成员名绝不静默透传，也不截断/过滤后伪装完整摘要。
 *
 * @param {Array} scopeEvents 绑定作用域事件数组
 * @returns {{passed: boolean, failedChecks: string[]}|null}
 * @throws {Error} 未过检查携带非闭集成员的合法字符串 name 时（TD-153 fail-closed）
 */
function projectScorecardSummary(scopeEvents) {
  let checked = null;
  for (let i = scopeEvents.length - 1; i >= 0; i -= 1) {
    const e = scopeEvents[i];
    if (e?.type === "scorecard.checked") {
      checked = e;
      break;
    }
  }
  if (!checked) return null;
  const failedChecks = Array.isArray(checked.checks)
    ? checked.checks
        .filter((c) => c && typeof c === "object" && c.passed !== true && typeof c.name === "string")
        .map((c) => c.name)
    : [];
  // TD-153 投影端闭集校验：成员逐一核对（≤ 闭集规模，常数开销）。数组级上界
  // （重复成员可超编）不在此截断——留给 wire schema 的派生 .max 崩掉，双层
  // fail-closed 且都不返回"被修剪过的完整摘要"。
  for (const name of failedChecks) {
    if (!SCORECARD_CHECK_NAMES.includes(name)) {
      throw new Error(`scorecardSummary: check name outside closed set: ${name}`);
    }
  }
  // Fail-closed on a malformed/missing flag: only an explicit true reads as passed.
  return { passed: checked.passed === true, failedChecks };
}

// ===== Service =====

/**
 * Get the read-only status of a run.
 *
 * @param {object} input
 * @param {string} input.runId — must pass isValidRunId
 * @param {string} input.runDir — runs/ directory (server/CLI-owned)
 * @param {Function} [input.readTranscriptFn] — injectable for testing
 * @param {Function} [input.nowFn] — injectable clock for deterministic age
 * @param {object} [input.runnerGoneDeps] — TD-341: runner-absence proof deps
 *   (a non-null object opts the proof IN — readers default to the settle
 *   implementations; the MCP/CLI adapters pass an object, tests inject stub
 *   readers through the same shape). Absent → the proof never runs; the
 *   reboot sentence still reads the real boot time and lease.
 *   第 107 批追加两个可选读器（供重启关系陈述，测试确定性）：bootTimeFn（缺省
 *   machineBootTimeMs）与 ownerLeaseReader（缺省 readOwnerLease）——不注入时真读。
 * @param {object} [input.runnerGoneCache] — TD-341: optional per-process proof
 *   cache instance (createRunnerGoneProofCache(); held by the adapter, not here).
 * @param {string} [input.authorizedWorkspaceRoot] — 批 119（A4）：可选调用目标
 *   根（canonical Git root）。给了就在读完转录后 fail-closed 核验该运行的归属
 *   （verifyRunWorkspaceOwnershipTyped 同款语义，归属比较抛
 *   code="workspace_not_authorized"）；不给则按 runId 直读，行为不变。
 * @returns {Promise<object>} structured status (CLI prints a subset; MCP a safe subset)
 */
export async function getRunStatus({
  runId,
  runDir,
  readTranscriptFn,
  nowFn,
  runnerGoneDeps,
  runnerGoneCache,
  authorizedWorkspaceRoot,
}) {
  if (!runId || typeof runId !== "string") {
    throw new Error("getRunStatus: runId is required");
  }
  if (!runDir || typeof runDir !== "string") {
    throw new Error("getRunStatus: runDir is required");
  }
  // Validate runId BEFORE constructing any path or reading a file. Custom runIds
  // reach transcript paths; reject early to prevent path traversal / injection.
  if (!isValidRunId(runId)) {
    throw new Error(`Invalid runId: ${JSON.stringify(runId)}`);
  }

  const _readTranscript = readTranscriptFn ?? readTranscript;
  const _now = nowFn ?? Date.now;
  const filePath = resolveTranscriptPath(runDir, runId);

  // Read-only: readTranscript throws if the file does not exist (fail-closed).
  // The service must NOT create the file.（TD-341：证明成立且重读仍非终态时，
  // 下方以重读快照替换 events——所以是 let。）
  let events = await _readTranscript(filePath);

  // 批 119（A4）：带 authorizedWorkspaceRoot 时在读后、任何推导前核验归属
  //（与 readRunActivity 同一纪律：fail-closed，绝不降级成部分结果）。
  if (authorizedWorkspaceRoot !== undefined && authorizedWorkspaceRoot !== null) {
    verifyRunWorkspaceOwnership(events, authorizedWorkspaceRoot, runId);
  }

  // TD-341（第 89 批 C）：runner 已不在的证明（只读；读面说出"runner 已不在"）。
  // 仅当适配层注入了证明 deps 才跑；前置筛选（非终态、owner 心跳不新鲜、满结算
  // 静默窗——与 runnerGoneProof.js 同口径，不筛后台派发）不过就不碰证明。证明成
  // 立后**重新解析、重读一次转录**（照等待器
  // runSettlementWait 的纪律——绝不把旧快照当成仍非终态）：重读仍非终态才作数，
  // 且后续投影改用这份更新的快照；重读已终态或读失败 → 退回普通投影（下面的
  // events 保持首读快照）。
  let runnerGone = false;
  let runnerGoneQuietMinutes = null;
  if (runnerGoneDeps && typeof runnerGoneDeps === "object") {
    const probeDeps = { nowFn: _now, ...runnerGoneDeps };
    const probe = await probeRunnerGoneCached({
      runId,
      runDir,
      events,
      cache: runnerGoneCache ?? null,
      deps: probeDeps,
      nowFn: _now,
    });
    if (probe.gone === true) {
      let reEvents = null;
      try {
        const reFilePath = resolveTranscriptPath(runDir, runId);
        reEvents = await _readTranscript(reFilePath);
      } catch {
        reEvents = null; // 重读失败：证明不算数，退回首读快照
      }
      if (reEvents !== null) {
        // 第 119 批续修 1（会审必改）：重读快照与首读过同一个归属核验——不通过
        // 即抛 workspace_not_authorized，绝不用另一项目的快照做判断或输出
        //（也不退回首读快照：转录在读间被换成外项目内容本身就是归属拒绝）。
        if (authorizedWorkspaceRoot !== undefined && authorizedWorkspaceRoot !== null) {
          verifyRunWorkspaceOwnership(reEvents, authorizedWorkspaceRoot, runId);
        }
        const reScope = boundReportScope(reEvents, runId) ?? reEvents;
        const reState = findState(reScope);
        if (!TERMINAL_STATES.includes(reState)) {
          runnerGone = true;
          // N = 静默整数分钟，取最后一条计入静默窗的绑定事件（与证明门 4 同一
          // 取法 lastQuietWindowBoundMs——被拒的重打包审计不算活动，不把静默
          // 分钟数压到窗下），投影用重读快照。
          const reBound = reEvents.filter((e) => e && e.runId === runId);
          const lastBoundTs = lastQuietWindowBoundMs(reBound);
          if (Number.isFinite(lastBoundTs)) {
            runnerGoneQuietMinutes = Math.max(0, Math.floor((_now() - lastBoundTs) / 60000));
          }
          events = reEvents;
        }
      }
    }
  }

  // R20 (TD-128 M1，末簇观测投影)：state/terminal/last/lastActivity 补齐本函数
  // 既有绑定纪律（agentId/executionStage 自 M11-8B/M12-17 起已绑定）。经
  // metrics.js 的 boundReportScope 单一定义处收窄到请求 runId 的信封绑定事件
  // ——findState 的 state_change 末条胜出语义下，尾部追加的外 run 伪终态/
  // 伪活动行不再翻转 state/terminal、不再供给 last/lastActivity。legacy 行为
  // 选择（boundReportScope 自身规则，对齐 TD-75 既有 JSON 契约）：全无信封的
  // pre-envelope transcript 保持历史读法（cli.test.js TD-75 系列钉住）；任一
  // 事件带信封（含伪造尾行）即严格绑定——外 run/无信封行不可见，混信封下
  // 状态不可归属时降级 pending（findState([])），不 throw。
  const scope = boundReportScope(events, runId) ?? events;
  const state = findState(scope);
  const terminal = TERMINAL_STATES.includes(state);

  // M11-8B closeout: canonical agentId from the transcript envelope (the same
  // snapshot already read above — no extra read). Bound to the requested runId:
  // events from a different run, a missing/conflicting agentId, or an invalid
  // id all degrade to "unknown" (no throw, no gate). Never inferred from worker text.
  const agentId = extractCanonicalAgentId(events, runId);

  // Last event overall (any type) — R20 起取绑定作用域内末条。第 312 批跳过 model_request
  //（只给 Owner 看板汇总，不是活动/产出，不计入 status 的最近事件）。
  const last = [...scope].reverse().find((e) => !(e?.type === "run.event" && isOwnerOnlyTelemetryEvent(e))) ?? null;

  // Last run.event (activity heartbeat) — reverse search, TD-75 semantics.
  // R20：同在绑定作用域内反查（外 run/无信封 run.event 不再供给心跳）。
  // 第 312 批：model_request 只供 Owner 看板汇总，不计活动、不显示。
  const lastActivity = [...scope].reverse().find((e) => e.type === "run.event" && !isOwnerOnlyTelemetryEvent(e)) ?? null;
  const lastActivityTs = lastActivity?.ts ?? null;
  // 决定 0095：年龄算法走 runQuietAdvisory.vitalSignAgeMs 单一定义处（非有限
  // → null；未来钳 0；毫秒不预取整），这里只做既有契约的秒换算。
  const lastActivityAgeMs = vitalSignAgeMs(scope, _now());
  const secondsSinceActivity = lastActivityAgeMs === null ? null : Math.round(lastActivityAgeMs / 1000);
  // TD-113: the repeat-write counter reads the SAME bound scope (`scope`, not
  // the raw `events` array) — unscoped counting stays out (foreign-run tail
  // lines included). It is positional and takes no clock; the time dimension
  // lives in secondsSinceActivity above (single injectable `_now`).
  const { lastActivityKind, lastActivitySummary } = describeActivity(lastActivity, {
    priorEvents: scope,
  });

  // M12-17: submitted-stage execution semantics — pure closed-set projection
  // over the SAME read-only snapshot, bound to the requested runId. Same
  // injectable clock as secondsSinceActivity, so all ages are deterministic
  // together. Purely additive; state/terminal/activity stay untouched.
  const stage = projectExecutionStage({ events }, { runId, nowFn: _now });

  // TD-150 批B: scorecard 可见面 — same bound scope, purely additive. A run
  // without any scorecard.checked event carries the field ABSENT (never null):
  // conditional spread keeps every existing consumer's shape byte-identical.
  const scorecardSummary = projectScorecardSummary(scope);
  const outputs = terminal ? readRunOutputs(events, runId) : null;

  // 第 164 批（TD-139）：非终态且快照可读时才投影活动摘要。没有信封的旧快照由
  // 投影器返回 null（字段缺席，既有形状不变）。这是 advisory 事实，任何投影意
  // 外都折叠为缺席，绝不让 status 因此失败。
  let activitySummary = null;
  if (!terminal) {
    try {
      const ignoredPaths = await readRunIgnoredPaths({ events, runId });
      activitySummary = projectRunAttention(events, { runId, nowMs: _now(), ignoredPaths }).summary;
    } catch {
      activitySummary = null;
    }
  }

  // 决定 0067：控制面不替 Lead 放弃一个还在跑的运行，只把事实摆出来——未到终态
  // 且转录里已很久没有新的动作或正文时附一句 advisory（闭集模板 + 数值；纯读时
  // 推导，转录零写入；口径与边界见 runQuietAdvisory.js）。最近活动是运行时状态
  // 时写出是哪一种（闭集文案）：那正是"还活着的凭据是什么"。
  const secondsSinceEffect = secondsSinceLastEffect(scope, _now());
  // 决定 0069：这次读取看到的转录位置（stop 的 --observed-seq / observedSeq 取它）。
  const observedSeq = Number.isInteger(last?.seq) ? last.seq : 0;
  const quiet = !terminal && secondsSinceEffect !== null && secondsSinceEffect >= LEAD_ADVISORY_QUIET_SECONDS;
  const lastActivityLabel = lastActivity?.kind === "runtime_activity" ? lastActivitySummary : lastActivityKind;
  // 第 149 批修正一/二：心跳已停的新 CLI 提示只用闭集活动类别——describeActivity 的标签里
  // tool_use 带转录里的工具名、闭集外的 kind 原样回显，都是自由文本，这里换成固定类别。
  // kind 与运行时状态都先做严格成员判断（includes 比较值，不读对象下标：下标会读到原型链
  // 上的 constructor / __proto__，并把数组键转成字符串），命中闭集才取固定文案，其余固定
  // 落"未知" / "provider 状态未知"。旧回退模板仍用上面的原标签，字节不变。
  const closedActivityLabel = lastActivity === null
    ? null
    : !RUN_EVENT_KINDS.includes(lastActivity.kind)
      ? "未知"
      : lastActivity.kind === "tool_use"
        ? "用工具"
        : lastActivity.kind === "runtime_activity" && !RUNTIME_ACTIVITY_STATUSES.includes(lastActivity.status)
          ? "provider 状态未知"
          : lastActivityLabel;
  // 第 107 批：重启关系陈述——非终态、普通静默 advisory 已在场、runner 未被
  // 证明不在、且 rebootedSinceLastActivity 成立时附加（中文一句，放在"是否继续等待"
  // 之前并替下生命体征建议；wire 换变体模板，见 runQuietAdvisory.js）。最后活动与 B92 同一取法
  //（lastQuietWindowBoundMs——被拒的重打包审计不算活动），另取 owner 租约心跳
  // 的较晚者；开机时刻经 runnerGoneDeps.bootTimeFn 注入缝可测（缺省真读
  // machineBootTimeMs）；任一读取失败 → 不陈述（rebooted 为 null，输出字节不
  // 变）。它只陈述"本机开机晚于该运行最后可见活动"，不证明此刻没有新 runner。
  // 第 149 批：同一处读到的 owner 租约存在、格式正确但心跳不新鲜（isFreshHeartbeat，
  // 门限同口径）时，监督进程多半已不在——此时静默 advisory 改用"心跳已停"模板
  //（指向 settle 干跑，不再建议 stop），不叠加重启句；租约缺失/损坏/心跳新鲜 → 不变。
  let rebootMinutes = null;
  let heartbeatStoppedMinutes = null;
  if (quiet && !runnerGone) {
    try {
      const at = _now();
      const leaseReader = typeof runnerGoneDeps?.ownerLeaseReader === "function"
        ? runnerGoneDeps.ownerLeaseReader
        : readOwnerLease;
      const lease = leaseReader(runDir, runId, at);
      const heartbeatAt = lease?.present === true && lease?.wellFormed === true && Number.isFinite(lease.heartbeatAt)
        ? lease.heartbeatAt
        : undefined;
      if (heartbeatAt !== undefined && !isFreshHeartbeat(heartbeatAt, at)) {
        // 原始差值（不钳 0）：负数 = 心跳在未来、非安全整数 = 年龄不可信，由模板改写
        // 固定的时间异常句，绝不把它们报成"N 分钟前"。
        heartbeatStoppedMinutes = Math.floor((at - heartbeatAt) / 60000);
      } else {
        const bootTimeFn = typeof runnerGoneDeps?.bootTimeFn === "function"
          ? runnerGoneDeps.bootTimeFn
          : machineBootTimeMs;
        const rebooted = rebootedSinceLastActivity({
          bootAt: bootTimeFn(),
          lastEventAt: lastQuietWindowBoundMs(events.filter((e) => e && e.runId === runId)),
          heartbeatAt,
          now: at,
        });
        if (rebooted !== null) {
          rebootMinutes = {
            bootMinutesAgo: Math.max(0, Math.floor((at - rebooted.bootAt) / 60000)),
            activityMinutesAgo: Math.max(0, Math.floor((at - rebooted.lastActivityAt) / 60000)),
          };
        }
      }
    } catch {
      rebootMinutes = null;
      heartbeatStoppedMinutes = null;
    }
  }
  // TD-341（第 89 批 C）：advisory 在场条件改为 quiet || runnerGone——证明只要求
  // 结算静默窗（15 分钟），普通 advisory 门槛是 30 分钟；不改的话第 15–30 分钟
  // 证明成立也不返回。runner 已被证明不在时用新的固定模板（双语，模板在
  // runQuietAdvisory.js），不说"转录永不再前进"（settle/resume 都能合法追加），
  // 也不叠加第 107 批的重启关系句（已证明不在时它不再增加信息）。
  const advisoryPresent = quiet || runnerGone;
  const leadAdvisory = !advisoryPresent
    ? null
    : runnerGone
      ? runnerGoneAdvisoryText({ runId, quietMinutes: runnerGoneQuietMinutes ?? 0 })
      : heartbeatStoppedMinutes !== null
        ? ownerHeartbeatStoppedAdvisoryText({
            runId, secondsSinceEffect, lastActivityLabel: closedActivityLabel, secondsSinceActivity, heartbeatMinutes: heartbeatStoppedMinutes,
          })
        : `${quietHeadText({ secondsSinceEffect, lastActivityLabel, secondsSinceActivity })}${rebootMinutes !== null ? rebootRelationAdvisoryText(rebootMinutes) : secondsSinceActivity !== null && secondsSinceActivity < VITAL_SIGN_RECENT_SECONDS ? `最近 ${VITAL_SIGN_RECENT_SECONDS / 60} 分钟内有生命体征，建议不要随意中止。` : ""}是否继续等待由 Lead 决定；要中止，先看最新状态，再带理由执行：wao stop ${runId} --observed-seq ${observedSeq} --reason "<理由>"`;
  // 同一条 advisory 的 MCP 面文本：固定英文模板 + 整数 + 闭集标签（决定 0068）；
  // 重启关系成立时换用第 107 批的变体模板（同一批事实，长度守 480）；owner 心跳
  // 已停时换用第 149 批的模板（同样守 480）。
  const leadAdvisoryWire = !advisoryPresent
    ? null
    : runnerGone
      ? runnerGoneAdvisoryWireText({ quietMinutes: runnerGoneQuietMinutes ?? 0 })
      : heartbeatStoppedMinutes !== null
        ? ownerHeartbeatStoppedWireText({
            secondsSinceEffect,
            lastActivityEventKind: lastActivity?.kind ?? null,
            lastRuntimeStatus: lastActivity?.status ?? null,
            secondsSinceActivity,
            heartbeatMinutes: heartbeatStoppedMinutes,
          })
        : quiet && rebootMinutes !== null
          ? leadAdvisoryRebootWireText({
              secondsSinceEffect,
              lastActivityEventKind: lastActivity?.kind ?? null,
              lastRuntimeStatus: lastActivity?.status ?? null,
              secondsSinceActivity,
              ...rebootMinutes,
            })
          : leadAdvisoryWireText({
              secondsSinceEffect,
              lastActivityEventKind: lastActivity?.kind ?? null,
              lastRuntimeStatus: lastActivity?.status ?? null,
              secondsSinceActivity,
            });

  return {
    runId,
    agentId,
    state,
    terminal,
    executionStage: {
      phase: stage.phase,
      sinceTs: stage.sinceTs,
      secondsSince: stage.secondsSince,
    },
    // CLI-compatible fields (TD-75 contract, byte-compatible output).
    last,
    lastActivityTs,
    secondsSinceActivity,
    lastActivityKind,
    lastActivitySummary,
    // Extra machine fields for MCP (safe subset), not printed by CLI adapter.
    lastEventType: last?.type ?? null,
    lastEventTs: last?.ts ?? null,
    // `run.stop_verified` may come from routine terminal cleanup or an explicit
    // Lead stop. The stable meaning is only that the worker runtime is quiet.
    // TD-377 续修二：绑定作用域一起传——续跑清理未证明时保守报 unverified。
    lastEventMeaning: describeLastEventMeaning(last?.type, scope),
    lastActivityEventKind: lastActivity?.kind ?? null,
    observedSeq,
    ...(scorecardSummary ? { scorecardSummary } : {}),
    // 条件展开：没有 advisory 的 run 字段 absent，既有消费者的形状逐字节不变。
    ...(leadAdvisory ? { secondsSinceEffect, leadAdvisory, leadAdvisoryWire } : {}),
    // 第 164 批（TD-139）：非终态且快照可信时的可选活动摘要；其余缺席。
    ...(activitySummary ? { activitySummary } : {}),
    // TD-341：runner 已被证明不在的机器事实（CLI 面据此附 stderr 尾部；MCP 面
    // 不新增输出字段——工具面字节冻结，适配层只消费不透传）。absent = 未证明。
    ...(runnerGone ? { runnerGone: true } : {}),
    // 第 331a 批：worker 停下提问的终态（MCP 面据此把下钻指向 run_collect，不新增输出字段）。
    ...(isWorkerQuestionTerminal(events, runId) ? { workerQuestion: true } : {}),
    // 生成类运行收口后的产出文件数（run.outputs）；没有这条事实就缺席。
    ...(outputs !== null ? { outputCount: outputs.files.length } : {}),
  };
}

// Exported for test reuse only (the CLI adapter goes through getRunStatus;
// no production caller imports these directly anymore). TD-113: the repeat
// write counter needs the call site to pass scope context — `priorEvents`
// (the bound scope the event was found in) — via the optional second
// argument; without it the output stays the legacy single-event form.
export { describeActivity, describeLastEventMeaning };
