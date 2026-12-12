// src/application/consultFailures.js
//
// 第 242a 批：会审失败席位的两件事——(a) 一次失败是否已经被跟进的一轮成功作答
// （redispatched）、被审交付已有结论（subject_settled）或谱系关闭（lineage_closed）
// 了结；(b) 未了结的失败会审在 lead_preflight 里的明细行（重发命令 + 逐席关闭命令）。
//
// 判定本体 (a) 只有一份 consultFailureVerdict：看板 deriveOwnerAttention 的 failed
// 事项解除顺序用它；"哪些席位算未了结"由 openFailures.js 的同一份清单决定（第 270 批）——
// 这里不再自己读转录推一遍，只给明细行。第 270a 批：只给 `next === "handle"` 的席位出明细
// （wait / decide 的事在汇总行里已说"先别关"，这里不能再给关闭命令）。
//
// 口径（全部来自组记录与转录事实，不猜）：
//   - 原因码 = diagnoseFailure 的闭集 code（没有 code 时退回 category；读不出 unknown）；
//   - 窗口：席位失败在最近 24 小时内的才给明细行（更老的交给清单一行为它说年龄）；
//     失败时刻读不出的照列（说不清年龄，但清单说它仍未收尾）。
//
// 架构契约：只读（零转录写入、零 spawn、零状态变更）；不 import src/commands/*、
// src/mcp/*、MCP SDK 或 zod；任何来源读不出都不抛——省略该行，绝不假装"没有失败"。

import { readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";

import { boundReportScope } from "../metrics.js";
import { resolveTranscriptPath } from "../projectBuckets.js";
import { findStateEvidence, readTranscript } from "../transcript.js";
import { diagnoseFailure } from "../diagnosis.js";
// 组记录文件名与会审编号的同一形状（与 consult 命令面共用）。
import { isValidConsultId } from "./consultService.js";
// 命令生成与 consult show/wait 共用一份（shell 安全引用）。
import { buildConsultResendCommand, buildLineageCloseCommand } from "./consultCommands.js";

/** 会审失败明细行的观察窗：席位失败在这么久以内的才逐场列出。 */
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
  // 每个 consult 至多一个 follows 父边，环只能是简单环——沿父边走到重复节点时，
  // 重复节点到当前节点这一段都在环上；环上的关系不用来了结旧失败。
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

/**
 * 一次失败是否已经了结——看板（ownerAttention）与别的消费者共用的**唯一判定**：
 *   1. 跟进成功（redispatched）：跟进轮里同名席位的运行 completed、给出了答复，并且是在
 *      这次失败**之后**才结束（terminalAt > failedAt）；多个取最早结束的那个。
 *   2. 被审交付已了结（subject_settled）：候选是调用方列出的、被审运行"已有结论"的时刻
 *      （自己的裁决 / 取代者的裁决 / 谱系根的 run.lineage_closed）。判定剔除时刻读不出的、
 *      不严格晚于失败的，再取最早；同一时刻按 runId 码元序取小。比失败更早的结论不算。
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
 * 一席失败的明细：闭集原因码（diagnoseFailure 的 code，没有就 category，读不出 unknown）
 * 与失败终态时刻（epoch ms；读不出 null）。
 */
function seatFailureOf(events, runId, diagnoseFn) {
  let code = "unknown";
  try {
    const diagnosis = diagnoseFn(events, runId);
    if (typeof diagnosis?.code === "string" && diagnosis.code.length > 0) code = diagnosis.code;
    else if (typeof diagnosis?.category === "string" && diagnosis.category.length > 0) code = diagnosis.category;
  } catch {
    // 诊断读不出：如实 unknown，不猜。
  }
  const scope = boundReportScope(events, runId) ?? events;
  const evidence = Array.isArray(scope) ? findStateEvidence(scope) : { index: -1 };
  const at = evidence.index < 0 ? null : scope[evidence.index]?.ts;
  return { code, atMs: typeof at === "string" && Number.isFinite(Date.parse(at)) ? Date.parse(at) : null };
}

/** 一行的长度上限（与 lead_preflight observations 的 wire 上限一致）。 */
const LINE_MAX = CONSULT_FAILURE_LINE_MAX_CHARS;
/**
 * 会审失败段整体占用的行数预算（observations 全表 64 行，和其他检查项共用）。
 * 超出预算的会审不再逐场列出，合并成一行"还有 N 场"，把名额留给 preflight 其他内容。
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
 * lead_preflight 的观察行：一场可能多行，但每行都 ≤512 字。写明两件出口——只重发失败
 * 席位（与 consult show/wait 的 nextStep 用同一个命令生成器）与关掉席位谱系
 * （`wao runs lineage-close`，每个失败席位一条），由 Lead 决定：
 *   - 头部行：consultId + 失败席位与原因码；席位多到一行放不下时按席分行（不写 "(+N more)"）；
 *   - 重发行：`--seats` 列出全部失败席位；整行放不下时按席各一条完整重发命令；
 *   - 关闭行：每个失败席位一条完整命令；
 *   - 任何一行仍然超过 512 字（结论字段多、候选值长）→ 该行不塞完整命令，只写
 *     `run wao consult show <consultId> for the full command`；同一场里多席退成这句
 *     一模一样的指路时只出一行。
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
  // 同一场会审里多席的回退行可能一模一样（都退成同一句 consult show 指路），只出一行；
  // 各席自己的完整命令行互不相同，不受影响。
  return [...new Set(lines)];
}

/**
 * 预算汇总行：被藏起来的会审编号（从新到旧）。编号太多、一行 >512 字时只列最新的几个，
 * 其余写成 "and N more"。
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
 * 读绑定工作区的会审记录，给出 lead_preflight 的观察行。哪些席位算未了结由未收尾清单
 * （openFailures.js）决定：`openFailures` 是那份清单，席位 runId 在其中才列明细。任何读
 * 失败都省略（advisory）——绝不把"读不出"说成"没有失败会审"。
 *
 * 记录目录与会审 CLI 的现行落点一致：`<authorizedWorkspaceRoot>/.wao/runs/consults`
 * （`wao consult` 在目标 cwd 的 .wao 状态目录下写；配置了自定义 stateDir 的安装
 * 不在本收集器的观察面内——注入 consultsDir 可覆盖）。
 *
 * @param {object} input
 * @param {string} [input.authorizedWorkspaceRoot]
 * @param {string} input.runDir
 * @param {string} [input.consultsDir]
 * @param {Array<{runIds: string[], next?: string}>} [input.openFailures] — 未收尾清单（没有/为空 → 无行）；
 *   只给 `next === "handle"` 的席位出明细（wait / decide 的席位不给关闭命令）
 * @param {number} [input.now] — 与清单汇总行同一个"现在"（调用方传入；缺省 Date.now）
 * @param {Function} [input.readDirFn] / [input.readFileFn] / [input.readTranscriptFn] / [input.diagnoseFn]
 * @returns {Promise<string[]>}
 */
export async function collectConsultFailureOpenItems({
  authorizedWorkspaceRoot,
  runDir,
  consultsDir = null,
  openFailures = null,
  now = Date.now(),
  windowMs = CONSULT_FAILURE_WINDOW_MS,
  readDirFn = readdir,
  readFileFn = readFile,
  readTranscriptFn = readTranscript,
  diagnoseFn = diagnoseFailure,
} = {}) {
  if (typeof runDir !== "string" || runDir.length === 0) return [];
  // 第 270a 批：只有 next === "handle" 的席位给明细——wait / decide 的事在汇总行里已经说
  // "先别关"，这里不能再给关闭命令。
  const handleable = new Set();
  for (const item of Array.isArray(openFailures) ? openFailures : []) {
    if (item?.next !== "handle") continue;
    for (const runId of Array.isArray(item.runIds) ? item.runIds : []) {
      if (typeof runId === "string" && runId.length > 0) handleable.add(runId);
    }
  }
  if (handleable.size === 0) return [];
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
  const resolvedRunDir = resolve(runDir);
  // 同一份席位转录在一次调用里只读一次（多场会审可能引用同一席）。
  const seatCache = new Map();
  const seatFailure = (runId) => {
    if (!seatCache.has(runId)) {
      seatCache.set(runId, (async () => {
        try {
          const events = await readTranscriptFn(resolveTranscriptPath(resolvedRunDir, runId));
          return Array.isArray(events) && events.length > 0 ? seatFailureOf(events, runId, diagnoseFn) : null;
        } catch {
          return null; // 这一席说不清：不冒充失败
        }
      })());
    }
    return seatCache.get(runId);
  };
  const failures = [];
  for (const name of Array.isArray(names) ? names : []) {
    if (typeof name !== "string" || !name.endsWith(".json")) continue;
    const consultId = name.slice(0, -".json".length);
    if (!isValidConsultId(consultId)) continue;
    let record;
    try {
      record = JSON.parse(await readFileFn(join(dir, name), "utf8"));
    } catch {
      continue; // 坏记录/读不出：跳过（这一场说不清，不冒充失败也不冒充干净）
    }
    if (record === null || typeof record !== "object" || Array.isArray(record) || record.consultId !== consultId) continue;
    const failedSeats = [];
    for (const seat of Array.isArray(record.seats) ? record.seats : []) {
      if (typeof seat?.runId !== "string" || !handleable.has(seat.runId)) continue;
      const failure = await seatFailure(seat.runId);
      if (failure === null) continue;
      // 更老的失败交给清单的汇总行（它说年龄）；失败时刻读不出的照列（说不清年龄）。
      if (failure.atMs !== null && Number.isFinite(now) && now - failure.atMs > windowMs) continue;
      const agentId = typeof seat.agentId === "string" && seat.agentId.length > 0 ? seat.agentId : "unknown";
      failedSeats.push({ agentId, runId: seat.runId, code: failure.code });
    }
    if (failedSeats.length > 0) failures.push({ consult: record, failedSeats });
  }
  // 这一段整体有行数预算，且只整场收、不半场收——一场会审的头部 / 重发 / 逐席关闭要么全出，
  // 要么缩进汇总行。按会审编号从新到旧排（编号里带时间），预算用完后藏掉的是最旧的几场。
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
