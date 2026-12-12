// src/application/consultFailures.js
//
// 第 242a 批：会审失败席位的两件事实——(a) 哪些会审还有"没了结的失败"，(b) 哪场
// 失败已经被**跟进的一轮成功作答**、**被审交付已经有了结论**或**谱系关闭**了结。
// 两处共用这一份派生：
//   - deriveOwnerAttention（看板）：failed 事项的解除顺序是后续成功 → 已重发 →
//     自己的裁决 → 被审交付已了结 → 谱系关闭；
//   - lead_preflight：最近 24 小时里有失败席位、又没有成功跟进的会审，每场给出可照抄的
//     重发命令与逐席的关闭命令（多行，见 consultFailureOpenItemLines）。
//
// 口径（全部来自组记录与转录事实，不猜）：
//   - 失败席位 = 席位 runId 的绑定转录最后状态是 failed（runState 来自转录真值，
//     不采信记录里的历史观察值）；
//   - 原因码 = diagnoseFailure 的闭集 code（没有 code 时退回 category）；
//   - "成功跟进" = 一场通过 follows 链（传递闭包）链到它的后续会审，其中有同名
//     agentId 的席位，其绑定运行完成、给出了答复、且结束在旧席位失败**之后**——
//     判定本体是 consultFailureVerdict，与看板同一份；follows 链成环时环上的关系
//     一律不采信（旧失败保留）。
//   - "被审交付已了结"（subject_settled）：只有交付审查会审（组记录的 reviewedRunId
//     非空）的席位适用。调用方列出被审运行"已有结论"的候选时刻——自己的合法裁决、
//     取代者的裁决、所在谱系根转录里的 run.lineage_closed——时间比较与取舍由
//     consultFailureVerdict 做：剔除读不出的、不严格晚于失败终态时刻的，取最早。
//   - 窗口：会审 createdAt 在最近 24 小时内才列（更老的交给看板历史页的"过期未处理"）。
//
// 架构契约：只读（零转录写入、零 spawn、零状态变更）；不 import src/commands/*、
// src/mcp/*、MCP SDK 或 zod；任何来源读不出都不抛——省略该行，绝不假装"没有失败"。

import { readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";

import { findLatestBound, findState, findStateEvidence, readTranscript, validateDeliveryFacts } from "../transcript.js";
import { resolveTranscriptPath } from "../projectBuckets.js";
import { boundReportScope } from "../metrics.js";
import { diagnoseFailure } from "../diagnosis.js";
import { extractFinalAssistantText, isProviderErrorMessageShape, isValidConsultId } from "./consultService.js";
// 第 242a 批第 2 轮：命令生成与 consult show/wait 共用一份（shell 安全引用）。
import { buildConsultResendCommand, buildLineageCloseCommand } from "./consultCommands.js";
// 失败席位的谱系根（lineage-close 写在根转录里）与看板同一判定；被审运行的
// "被取代 / 谱系已关闭"走同一个派生实例（一次预筛、按根缓存）。
import { createLineageSupersession, declaredLineageRoot, supersessionCandidateGate } from "./lineageSupersession.js";

/** 会审失败事项的观察窗（与看板"等主控处理"一致）。 */
export const CONSULT_FAILURE_WINDOW_MS = 24 * 60 * 60 * 1000;
/** 单行的字符上限（与 lead_preflight observations 的 wire 上限一致）。 */
const CONSULT_FAILURE_LINE_MAX_CHARS = 512;

/** 观察行前缀（与 leadOpenItems 同一前缀，SKILL 的批次收尾按它找）。 */
const OPEN_ITEM_PREFIX = "open item: ";

const oneLine = (value) => String(value ?? "").replace(/[\r\n]+/g, " ").trim();

/**
 * follows 链的传递闭包：consultId → 它（直接或间接）跟进的所有后续 consultId。
 * 防环；读不出 follows 的会审不连任何边（不猜）。
 * @param {Array<{consultId: string, follows?: string|null}>} consults
 * @returns {Map<string, Set<string>>}
 */
export function consultFollowsDescendants(consults) {
  const parentOf = new Map();
  const childrenOf = new Map();
  for (const consult of Array.isArray(consults) ? consults : []) {
    const consultId = typeof consult?.consultId === "string" ? consult.consultId : null;
    const follows = typeof consult?.follows === "string" && consult.follows.length > 0 ? consult.follows : null;
    if (consultId === null || follows === null || follows === consultId) continue;
    parentOf.set(consultId, follows);
    if (!childrenOf.has(follows)) childrenOf.set(follows, new Set());
    childrenOf.get(follows).add(consultId);
  }
  // 第 242a 批第 2 轮（sol 可选 1）：环上的关系不用来了结旧失败。每个 consult 至多一个
  // follows 父边，环只能是简单环——沿父边走到重复节点时，重复节点到当前节点这一段都在环上。
  const inCycle = new Set();
  for (const start of parentOf.keys()) {
    const path = [];
    const indexOf = new Map();
    let current = start;
    while (typeof current === "string" && parentOf.has(current) && !indexOf.has(current)) {
      indexOf.set(current, path.length);
      path.push(current);
      current = parentOf.get(current);
    }
    if (typeof current === "string" && indexOf.has(current)) {
      for (let i = indexOf.get(current); i < path.length; i += 1) inCycle.add(path[i]);
    }
  }
  const out = new Map();
  for (const consult of Array.isArray(consults) ? consults : []) {
    const consultId = typeof consult?.consultId === "string" ? consult.consultId : null;
    if (consultId === null) continue;
    const seen = new Set();
    // 自己就在环上：环上的"跟进"关系一律不采信（旧失败保留）。
    if (inCycle.has(consultId)) {
      out.set(consultId, seen);
      continue;
    }
    const stack = [...(childrenOf.get(consultId) ?? [])];
    while (stack.length > 0) {
      const next = stack.pop();
      if (next === consultId || seen.has(next) || inCycle.has(next)) continue;
      seen.add(next);
      for (const child of childrenOf.get(next) ?? []) stack.push(child);
    }
    out.set(consultId, seen);
  }
  return out;
}

/** 席位 runId → { consult, seat }（同一 run 出现在几场里取最先枚举到的那一场）。 */
export function consultSeatIndex(consults) {
  const out = new Map();
  for (const consult of Array.isArray(consults) ? consults : []) {
    for (const seat of Array.isArray(consult?.seats) ? consult.seats : []) {
      if (typeof seat?.runId !== "string" || seat.runId.length === 0) continue;
      if (!out.has(seat.runId)) out.set(seat.runId, { consult, seat });
    }
  }
  return out;
}

/**
 * 一次失败是否已经了结——看板（ownerAttention）与 lead_preflight（本模块）共用的
 * **唯一判定**：
 *   1. 跟进成功（redispatched）：跟进轮里同名席位的运行 completed、给出了答复，并且是在
 *      这次失败**之后**才结束（terminalAt > failedAt）；多个取最早结束的那个。
 *   2. 被审交付已了结（subject_settled）：候选是调用方列出的、被审运行"已有结论"的时刻
 *      （自己的裁决 / 取代者的裁决 / 谱系根的 run.lineage_closed）。判定剔除时刻读不出的、
 *      不严格晚于失败的，再取最早；同一时刻按 runId 码元序取小。比失败更早的结论不算
 *      （交付收下之后再开的审查，席位失败是真事）。
 *   3. 谱系已关闭（lineage_closed）：失败席位所在的谱系根转录里有绑定根 runId 的
 *      `run.lineage_closed`（`wao runs lineage-close`）。
 * 三者按 1 → 2 → 3 的先后取第一种；都没有 → null（旧失败仍未了结）。环上的 follows
 * 关系在 consultFollowsDescendants 里已经排除，不会拿环里的答复了结旧失败。
 *
 * @param {object} input
 * @param {number|null} input.failedAtMs — 失败的终态时刻（读不出 → null：时间先后不可判，
 *   第 2 条不成立，只可能靠谱系关闭了结）
 * @param {Array<{runId: string, completed: boolean, answered: boolean,
 *   terminalAtMs: number|null, terminalAt?: string|null, terminalSeq?: number|null}>} input.followUps
 * @param {Array<{at: string|null, runId?: string|null, seq?: number|null}>} [input.subjectConclusions] —
 *   被审运行"已有结论"的候选时刻（方案会审没有；调用方只列成立的那些，不比较不取舍）
 * @param {string|null} [input.lineageClosedAt] — 谱系根上 run.lineage_closed 的时间
 * @returns {{resolution: "redispatched"|"subject_settled"|"lineage_closed", resolvedAt: string|null,
 *   runId: string|null, seq: number|null}|null}
 */
export function consultFailureVerdict({ failedAtMs, followUps, subjectConclusions = [], lineageClosedAt = null }) {
  if (Number.isFinite(failedAtMs)) {
    let best = null;
    for (const candidate of Array.isArray(followUps) ? followUps : []) {
      if (candidate?.completed !== true || candidate?.answered !== true) continue;
      const atMs = candidate.terminalAtMs;
      if (!Number.isFinite(atMs) || atMs <= failedAtMs) continue;
      if (best === null || atMs < best.atMs
        || (atMs === best.atMs && String(candidate.runId) < String(best.runId))) {
        best = { ...candidate, atMs };
      }
    }
    if (best !== null) {
      return {
        resolution: "redispatched",
        resolvedAt: typeof best.terminalAt === "string" ? best.terminalAt : null,
        runId: typeof best.runId === "string" ? best.runId : null,
        seq: Number.isInteger(best.terminalSeq) && best.terminalSeq > 0 ? best.terminalSeq : null,
      };
    }
    let bestConclusion = null;
    for (const conclusion of Array.isArray(subjectConclusions) ? subjectConclusions : []) {
      const at = typeof conclusion?.at === "string" ? conclusion.at : null;
      const atMs = at === null ? NaN : Date.parse(at);
      if (!Number.isFinite(atMs) || atMs <= failedAtMs) continue;
      const runId = typeof conclusion.runId === "string" ? conclusion.runId : null;
      if (bestConclusion === null || atMs < bestConclusion.atMs
        || (atMs === bestConclusion.atMs && String(runId) < String(bestConclusion.runId))) {
        bestConclusion = {
          at,
          atMs,
          runId,
          seq: Number.isInteger(conclusion.seq) && conclusion.seq > 0 ? conclusion.seq : null,
        };
      }
    }
    if (bestConclusion !== null) {
      return {
        resolution: "subject_settled",
        resolvedAt: bestConclusion.at,
        runId: bestConclusion.runId,
        seq: bestConclusion.seq,
      };
    }
  }
  if (typeof lineageClosedAt === "string" && lineageClosedAt.length > 0) {
    return { resolution: "lineage_closed", resolvedAt: lineageClosedAt, runId: null, seq: null };
  }
  return null;
}

/**
 * 席位失败那一刻的绑定终态证据（时间、事件号）；读不出 → null。
 * @returns {{atMs: number|null, at: string|null, seq: number|null}}
 */
function terminalFactOf(events, runId) {
  const scope = boundReportScope(events, runId) ?? events;
  const evidence = findStateEvidence(scope);
  if (!Array.isArray(scope) || evidence.index < 0) return { atMs: null, at: null, seq: null };
  const event = scope[evidence.index];
  const at = typeof event?.ts === "string" ? event.ts : null;
  const atMs = at === null ? NaN : Date.parse(at);
  return {
    atMs: Number.isFinite(atMs) ? atMs : null,
    at,
    seq: Number.isInteger(event?.seq) && event.seq > 0 ? event.seq : null,
  };
}

/**
 * 一份转录里绑定该 runId 的合法裁决事件；交付事实不是 valid（坏转录 / 没有裁决）→ null。
 * 与看板同一口径：validateDeliveryFacts 的 runId 绑定、pending-aware 模式，只认 valid 的事实。
 */
function decisionEventOf(events, runId) {
  if (!Array.isArray(events)) return null;
  try {
    const facts = validateDeliveryFacts(events, { expectedRunId: runId, allowVerificationPending: true });
    return facts.valid === true && facts.decisionEvent ? facts.decisionEvent : null;
  } catch {
    return null;
  }
}

/** 一个候选时刻（被审交付已有结论的证据）：时刻读不出也照样列出，由判定剔除。 */
function conclusionOf(event, runId) {
  return {
    at: typeof event?.ts === "string" ? event.ts : null,
    runId,
    seq: Number.isInteger(event?.seq) && event.seq > 0 ? event.seq : null,
  };
}

/**
 * 失败席位的谱系根上 `run.lineage_closed` 的时间（读不出 / 谱系根声明冲突 → null）。
 * 根就是席位自己时直接看这一份转录；否则读根转录（lineage-close 把事件写在根上）。
 */
async function lineageClosedAtOf(events, runId, readRun) {
  const declared = declaredLineageRoot(events, runId);
  if (declared.conflict === true || typeof declared.rootRunId !== "string") return null;
  const rootId = declared.rootRunId;
  const rootEvents = rootId === runId ? events : await readRun(rootId);
  if (!Array.isArray(rootEvents) || rootEvents.length === 0) return null;
  const closed = findLatestBound(rootEvents, "run.lineage_closed", rootId);
  return typeof closed?.ts === "string" ? closed.ts : null;
}
/** 一段转录的绑定终态（读不出/空 → null）。 */
function terminalStateOf(events, runId) {
  if (!Array.isArray(events) || events.length === 0) return null;
  const scope = boundReportScope(events, runId) ?? events;
  const state = findState(scope);
  return typeof state === "string" ? state : null;
}

/** 闭集失败原因码：diagnoseFailure 的 code（没有就 category）；诊断失败 → "unknown"。 */
function failureCodeOf(events, runId, diagnoseFn) {
  try {
    const diagnosis = diagnoseFn(events, runId);
    if (diagnosis && typeof diagnosis.code === "string" && diagnosis.code.length > 0) return diagnosis.code;
    if (diagnosis && typeof diagnosis.category === "string" && diagnosis.category.length > 0) return diagnosis.category;
  } catch {
    // 诊断读不出：如实 unknown，不猜。
  }
  return "unknown";
}

/**
 * 一个席位 run 是否"成功作答"：转录最后状态 completed 且最终消息是答复
 * （第 242a 批第 2 轮：正文引用报错字样照旧算答复；整条就是短 API Error / {type:error}
 * JSON 的才算"没答"——与看板/consult 面同一个 isProviderErrorMessageShape）。
 * @returns {Promise<"answered"|"not_answered"|"unreadable">}
 */
async function seatAnswered(events, runId, { env = {} } = {}) {
  if (!Array.isArray(events) || events.length === 0) return "unreadable";
  const state = terminalStateOf(events, runId);
  if (state === null) return "unreadable";
  if (state !== "completed") return "not_answered";
  const text = extractFinalAssistantText(events, { runId, env });
  return text.trim().length > 0 && !isProviderErrorMessageShape(text) ? "answered" : "not_answered";
}

/**
 * 最近窗口里"有失败席位、又没有成功跟进"的会审事实。
 *
 * @param {object} input
 * @param {Array<object>} input.consults — 组记录（consultId / createdAt / follows / seats）
 * @param {string} input.runDir — runs/ 目录（按 runId 解析转录）
 * @param {number} input.now — epoch ms
 * @param {Function} [input.readTranscriptFn]
 * @param {Function} [input.readBytesFn] — 谱系派生字节预筛的读缝（缺省 node:fs 的 readFile）
 * @param {Function} [input.diagnoseFn]
 * @param {object} [input.env] — 脱敏 env
 * @param {number} [input.windowMs]
 * @returns {Promise<Array<{consult: object, failedSeats: Array<{agentId: string, runId: string, code: string}>}>>}
 */
export async function deriveConsultFailures({
  consults,
  runDir,
  now,
  readTranscriptFn = readTranscript,
  readBytesFn = null,
  diagnoseFn = diagnoseFailure,
  env = {},
  windowMs = CONSULT_FAILURE_WINDOW_MS,
}) {
  const list = Array.isArray(consults) ? consults : [];
  if (typeof runDir !== "string" || runDir.length === 0 || !Number.isFinite(now)) return [];
  const resolvedRunDir = resolve(runDir);
  const descendants = consultFollowsDescendants(list);
  const byId = new Map();
  for (const consult of list) {
    if (typeof consult?.consultId === "string" && !byId.has(consult.consultId)) byId.set(consult.consultId, consult);
  }
  /** 同一份转录在一次调用里只读一次。 */
  const readCache = new Map();
  const readRun = (runId) => {
    if (!readCache.has(runId)) {
      readCache.set(runId, (async () => {
        try {
          const events = await readTranscriptFn(resolveTranscriptPath(resolvedRunDir, runId));
          return Array.isArray(events) && events.length > 0 ? events : null;
        } catch {
          return null;
        }
      })());
    }
    return readCache.get(runId);
  };
  // 被审运行的"被取代 / 谱系已关闭"：每次调用只建一个派生实例，一次预筛、按根缓存。
  const supersession = createLineageSupersession({
    runDir: resolvedRunDir,
    readTranscriptFn,
    ...(typeof readBytesFn === "function" ? { readBytesFn } : {}),
  });
  /** follows 链后续会审里同名席位的运行事实（喂给 consultFailureVerdict；时间先后由它判）。 */
  const followUpsOf = async (consult, agentId) => {
    const later = descendants.get(consult.consultId);
    if (later === undefined) return [];
    const followUps = [];
    for (const laterId of later) {
      const next = byId.get(laterId);
      if (next === undefined) continue;
      for (const seat of Array.isArray(next.seats) ? next.seats : []) {
        if (seat?.agentId !== agentId || typeof seat?.runId !== "string" || seat.runId.length === 0) continue;
        const events = await readRun(seat.runId);
        if (events === null) continue;
        const answered = (await seatAnswered(events, seat.runId, { env })) === "answered";
        const terminal = terminalFactOf(events, seat.runId);
        followUps.push({
          runId: seat.runId,
          completed: terminalStateOf(events, seat.runId) === "completed",
          answered,
          terminalAtMs: terminal.atMs,
          terminalAt: terminal.at,
          terminalSeq: terminal.seq,
        });
      }
    }
    return followUps;
  };

  // —— 第一遍：窗口内每场会审的失败席位，以及还需不需要看被审交付 ——
  // 已由重发了结的席位不再查被审运行；需要查的被审运行先收根，一次 prepare 预筛之后
  // 才逐个 forRun（不为每场会审各扫一遍 runs 目录）。
  const windowed = [];
  for (const consult of list) {
    const createdAtMs = Date.parse(typeof consult?.createdAt === "string" ? consult.createdAt : "");
    if (!Number.isFinite(createdAtMs)) continue;
    if (now - createdAtMs > windowMs || now - createdAtMs < -windowMs) continue;
    windowed.push(consult);
  }
  const subjectRunIds = new Set();
  const failedByConsult = new Map();
  for (const consult of windowed) {
    const reviewedRunId = typeof consult?.reviewedRunId === "string" && consult.reviewedRunId.length > 0
      ? consult.reviewedRunId
      : null;
    const entries = [];
    for (const seat of Array.isArray(consult.seats) ? consult.seats : []) {
      if (typeof seat?.runId !== "string" || seat.runId.length === 0) continue;
      const events = await readRun(seat.runId);
      if (events === null) continue; // 读不出：这一席说不清，不冒充失败
      if (terminalStateOf(events, seat.runId) !== "failed") continue;
      const agentId = typeof seat.agentId === "string" && seat.agentId.length > 0 ? seat.agentId : "unknown";
      const failedAt = terminalFactOf(events, seat.runId);
      const followUps = typeof seat.agentId === "string" && seat.agentId.length > 0
        ? await followUpsOf(consult, seat.agentId)
        : [];
      // 只按"成功跟进"筛：这一条成立就不必再看被审交付。
      const redispatched = consultFailureVerdict({ failedAtMs: failedAt.atMs, followUps }) !== null;
      const needsSubject = !redispatched && reviewedRunId !== null;
      if (needsSubject) subjectRunIds.add(reviewedRunId);
      entries.push({ seat, agentId, events, failedAt, followUps, reviewedRunId, redispatched, needsSubject });
    }
    failedByConsult.set(consult, entries);
  }
  // 收根：只有会真走到谱系派生的被审运行（supersessionCandidateGate）才占预筛。
  const roots = new Set();
  for (const runId of subjectRunIds) {
    const events = await readRun(runId);
    if (events === null) continue;
    if (!supersessionCandidateGate(events, runId).candidate) continue;
    const declared = declaredLineageRoot(events, runId);
    if (declared.conflict || typeof declared.rootRunId !== "string") continue;
    roots.add(declared.rootRunId);
  }
  if (roots.size > 0) {
    try {
      await supersession.prepare([...roots]);
    } catch {
      // 预筛失败：各运行的派生各自兜底为"不推导"（被审交付不冒充已有结论）。
    }
  }

  /**
   * 被审运行"已有结论"的候选时刻（调用方只列成立的那些，不比较不取舍）：
   *   1. 自己被 validateDeliveryFacts 认下的裁决事件（与看板同一口径）；
   *   2. 已被后代取代时，取代者自己的合法裁决事件；
   *   3. 所在谱系已关闭时，根转录里 run.lineage_closed 的时间（证据是根 runId）。
   * 某一条读不出就不列那一条，不影响其它来源。
   */
  const subjectConclusionsCache = new Map();
  const subjectConclusionsOf = (reviewedRunId) => {
    if (!subjectConclusionsCache.has(reviewedRunId)) {
      subjectConclusionsCache.set(reviewedRunId, (async () => {
        try {
          const events = await readRun(reviewedRunId);
          if (events === null) return [];
          const facts = await supersession.forRun({ runId: reviewedRunId, events });
          const conclusions = [];
          const own = decisionEventOf(events, reviewedRunId);
          if (own !== null) conclusions.push(conclusionOf(own, reviewedRunId));
          const successorRunId = typeof facts?.supersededByRunId === "string" && facts.supersededByRunId.length > 0
            ? facts.supersededByRunId
            : null;
          if (successorRunId !== null) {
            const successor = decisionEventOf(await readRun(successorRunId), successorRunId);
            if (successor !== null) conclusions.push(conclusionOf(successor, successorRunId));
          }
          if (facts?.lineageClosed === true) {
            const rootRunId = typeof facts.rootRunId === "string" && facts.rootRunId.length > 0 ? facts.rootRunId : reviewedRunId;
            const rootEvents = await readRun(rootRunId);
            const closed = Array.isArray(rootEvents) ? findLatestBound(rootEvents, "run.lineage_closed", rootRunId) : undefined;
            if (closed !== undefined) {
              conclusions.push({ at: typeof closed.ts === "string" ? closed.ts : null, runId: rootRunId, seq: null });
            }
          }
          return conclusions;
        } catch {
          return []; // 读不出就是不说话：按未了结处理，本模块从不抛
        }
      })());
    }
    return subjectConclusionsCache.get(reviewedRunId);
  };

  // —— 第二遍：同一条判定定去留 ——
  const out = [];
  for (const consult of windowed) {
    const failedSeats = [];
    for (const entry of failedByConsult.get(consult) ?? []) {
      if (entry.redispatched) continue; // 已由重发了结
      const verdict = consultFailureVerdict({
        failedAtMs: entry.failedAt.atMs,
        followUps: entry.followUps,
        subjectConclusions: entry.needsSubject ? await subjectConclusionsOf(entry.reviewedRunId) : [],
        lineageClosedAt: await lineageClosedAtOf(entry.events, entry.seat.runId, readRun),
      });
      if (verdict !== null) continue; // 已经了结：旧失败不再列
      failedSeats.push({
        agentId: entry.agentId,
        runId: entry.seat.runId,
        code: failureCodeOf(entry.events, entry.seat.runId, diagnoseFn),
        failedAt: entry.failedAt.at,
        failedAtMs: entry.failedAt.atMs,
      });
    }
    if (failedSeats.length > 0) out.push({ consult, failedSeats });
  }
  return out;
}

/** 一行的长度上限（与 lead_preflight observations 的 wire 上限一致）。 */
const LINE_MAX = CONSULT_FAILURE_LINE_MAX_CHARS;
/**
 * 会审失败段整体占用的行数预算（observations 全表 64 行，和其他检查项共用）。
 * 超出预算的会审不再逐场列出，合并成一行"还有 N 场"，把名额留给 preflight 其他内容。
 * 第 242a 批第 3 轮（opus 必改 2 连同可选 3）。
 */
export const CONSULT_FAILURE_SECTION_MAX_LINES = 40;

/** 超长行的统一退路：指向 `wao consult show`（它本来就会给出完整、可照抄的命令）。 */
const pointerLine = (consultId, label) =>
  `${OPEN_ITEM_PREFIX}${label}: run wao consult show ${oneLine(consultId)} for the full command`;

/** 放得下就完整给出；放不下（> 512 字）退成一行指向 consult show 的指路句。 */
function fitLine(text, consultId, label) {
  return text.length <= LINE_MAX ? text : pointerLine(consultId, label);
}

/**
 * lead_preflight 的观察行（第 242a 批第 2/3 轮：一场可能多行，但每行都 ≤512 字）。
 * 写明两件出口——只重发失败席位（与 consult show/wait 的 nextStep 用同一个命令生成器）
 * 与关掉席位谱系（`wao runs lineage-close`，每个失败席位一条），由 Lead 决定：
 *   - 头部行：consultId + 失败席位与原因码；席位多到一行放不下时按席分行（不写 "(+N more)"）；
 *   - 重发行：`--seats` 列出全部失败席位；整行放不下时按席各一条完整重发命令；
 *   - 关闭行：每个失败席位一条完整命令；
 *   - 任何一行仍然超过 512 字（结论字段多、候选值长）→ 该行不塞完整命令，只写
 *     `run wao consult show <consultId> for the full command`（opus 必改 2）；同一场里
 *     多席退成这句一模一样的指路时只出一行（第 6 轮 / opus 可选 2）。
 * 任务书路径沿用 `<brief file>` 占位（preflight 有意不出绝对路径），不加引号。
 * @param {{consult: {consultId: string, reviewedRunId?: string|null, declaredFields?: object|null}, failedSeats: Array<{agentId: string, runId: string, code: string}>}} facts
 * @returns {string[]}
 */
export function consultFailureOpenItemLines({ consult, failedSeats }) {
  const consultId = oneLine(consult?.consultId);
  const seatFacts = failedSeats.map((seat) => `${oneLine(seat.agentId)}=${oneLine(seat.runId)}(${oneLine(seat.code)})`);
  const headBase = `${OPEN_ITEM_PREFIX}consult ${consultId} had ${failedSeats.length} failed seat(s) with no successful follow-up round: `;
  const lines = [];
  const head = `${headBase}${seatFacts.join(", ")}`;
  if (head.length <= LINE_MAX) {
    lines.push(head);
  } else {
    // 席位清单一行放不下：不截断，按席分行（每行都带 consultId，单独可读）。
    lines.push(fitLine(headBase.trimEnd(), consultId, "failed seats"));
    for (const fact of seatFacts) {
      lines.push(`${OPEN_ITEM_PREFIX}consult ${consultId} failed seat ${fitLine(fact, consultId, "failed seat")}`);
    }
  }
  const commandInput = {
    consultId,
    briefPath: null, // preflight 有意不出绝对路径
    reviewedRunId: consult?.reviewedRunId ?? null,
    declaredFields: consult?.declaredFields ?? null,
  };
  const resendAll = buildConsultResendCommand({ ...commandInput, seats: failedSeats });
  const resendLine = resendAll === null ? null : `${OPEN_ITEM_PREFIX}resend only them: ${resendAll}`;
  if (resendLine !== null && resendLine.length <= LINE_MAX) {
    lines.push(resendLine);
  } else if (resendAll !== null) {
    // 全席命令一行放不下：按席给出完整的重发命令（不裁席位、不写 "(+N more)"）。
    // 单席命令自己也超过 512 字（字段 / 候选值过长）→ 退成一行指路。
    for (const seat of failedSeats) {
      const perSeat = `${OPEN_ITEM_PREFIX}resend this failed seat: ${buildConsultResendCommand({ ...commandInput, seats: [seat] })}`;
      lines.push(fitLine(perSeat, consultId, "resend"));
    }
  }
  for (const seat of failedSeats) {
    const closeLine = `${OPEN_ITEM_PREFIX}close the seat lineage: ${buildLineageCloseCommand(seat.runId)} (dry run shows the plan; add --apply)`;
    lines.push(fitLine(closeLine, consultId, "close the seat lineage"));
  }
  // 第 242a 批第 6 轮（opus 可选 2）：同一场会审里多席的回退行可能一模一样（都退成同一句
  // consult show 指路），只出一行；各席自己的完整命令行互不相同，不受影响。
  return [...new Set(lines)];
}

/**
 * 预算汇总行：被藏起来的会审编号（从新到旧）。编号太多、一行 >512 字时只列最新的几个，
 * 其余写成 "and N more"（第 242a 批第 6 轮 / opus 可选 3）。
 * @param {string[]} hiddenConsultIds 被预算藏掉的会审编号（新→旧）
 * @returns {string}
 */
function hiddenConsultsSummaryLine(hiddenConsultIds) {
  const ids = hiddenConsultIds.map((id) => oneLine(id)).filter((id) => id.length > 0);
  const count = ids.length;
  const head = `${OPEN_ITEM_PREFIX}${count} more failed review(s) hidden by the line budget`;
  const tail = "; run wao consult show <consultId> for each";
  const withIds = (shownCount) => {
    const shown = ids.slice(0, shownCount);
    const rest = count - shown.length;
    const listed = shown.length > 0
      ? `: ${shown.join(", ")}${rest > 0 ? `, and ${rest} more` : ""}`
      : "";
    return `${head}${listed}${tail}`;
  };
  let shown = count;
  while (shown > 0 && withIds(shown).length > LINE_MAX) shown -= 1;
  const line = withIds(shown);
  return line.length <= LINE_MAX ? line : `${head}${tail}`;
}

/**
 * 读绑定工作区的会审记录并给出 lead_preflight 的观察行。任何读失败都省略（advisory）
 * ——绝不把"读不出"说成"没有失败会审"。
 *
 * 记录目录与会审 CLI 的现行落点一致：`<authorizedWorkspaceRoot>/.wao/runs/consults`
 * （`wao consult` 在目标 cwd 的 `.wao` 状态目录下写；配置了自定义 stateDir 的安装
 * 不在本收集器的观察面内——注入 consultsDir 可覆盖）。
 *
 * @param {object} input
 * @param {string} [input.authorizedWorkspaceRoot]
 * @param {string} input.runDir
 * @param {string} [input.consultsDir]
 * @param {number} [input.now]
 * @param {Function} [input.readDirFn] / [input.readFileFn] / [input.readTranscriptFn] / [input.diagnoseFn]
 * @returns {Promise<string[]>}
 */
export async function collectConsultFailureOpenItems({
  authorizedWorkspaceRoot,
  runDir,
  consultsDir = null,
  now,
  readDirFn = readdir,
  readFileFn = readFile,
  readTranscriptFn = readTranscript,
  diagnoseFn = diagnoseFailure,
} = {}) {
  if (typeof runDir !== "string" || runDir.length === 0) return [];
  const dir = typeof consultsDir === "string" && consultsDir.length > 0
    ? resolve(consultsDir)
    : (typeof authorizedWorkspaceRoot === "string" && authorizedWorkspaceRoot.length > 0
      ? join(resolve(authorizedWorkspaceRoot), ".wao", "runs", "consults")
      : null);
  if (dir === null) return [];
  let names;
  try {
    names = await readDirFn(dir);
  } catch {
    return []; // 目录不存在 / 读不出：省略（不是"没有失败会审"）
  }
  const consults = [];
  for (const name of Array.isArray(names) ? names : []) {
    if (typeof name !== "string" || !name.endsWith(".json")) continue;
    const consultId = name.slice(0, -".json".length);
    if (!isValidConsultId(consultId)) continue;
    try {
      const record = JSON.parse(await readFileFn(join(dir, name), "utf8"));
      if (record && typeof record === "object" && !Array.isArray(record) && record.consultId === consultId) {
        consults.push(record);
      }
    } catch {
      // 坏记录/读不出：跳过（这一场说不清，不冒充失败也不冒充干净）
    }
  }
  const clock = Number.isFinite(now) ? now : Date.now();
  const failures = await deriveConsultFailures({
    consults, runDir, now: clock, readTranscriptFn, diagnoseFn,
  });
  // 第 242a 批第 3 轮（opus 必改 2 连同可选 3）：这一段整体有行数预算，且只整场收、
  // 不半场收——一场会审的头部 / 重发 / 逐席关闭要么全出，要么缩进汇总行。
  // 第 242a 批第 6 轮（opus 可选 3）：按会审编号从新到旧排（编号里带时间），预算用完后
  // 藏掉的是最旧的几场；汇总行列出被藏的编号（太多就只列最新的几个 + "and N more"），
  // 不挤掉 preflight 其他检查项的内容。
  const ordered = failures.slice().sort((a, b) => oneLine(b.consult?.consultId).localeCompare(oneLine(a.consult?.consultId)));
  const lines = [];
  let used = 0;
  let hiddenConsultIds = [];
  for (let i = 0; i < ordered.length; i += 1) {
    const group = consultFailureOpenItemLines(ordered[i]);
    if (used + group.length > CONSULT_FAILURE_SECTION_MAX_LINES) {
      hiddenConsultIds = ordered.slice(i).map((entry) => oneLine(entry.consult?.consultId));
      break;
    }
    lines.push(...group);
    used += group.length;
  }
  if (hiddenConsultIds.length > 0) {
    lines.push(hiddenConsultsSummaryLine(hiddenConsultIds));
  }
  return lines;
}
