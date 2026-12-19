// src/application/openFailures.js
//
// 第 270 批：未收尾失败清单——看板（/api/attention、/api/overview 与历史页筛选）和
// lead_preflight 共用这一份推导。一条失败只有**事实**能了结（后续成功、已重发、裁决、
// 被取代、被审交付已了结、谱系关线，判定都在 deriveOwnerAttention 里）；时间不能。
//
//   - openFailuresOf(snapshot, attention)：纯同步函数。取未了结的 failed 事项（anomalies 里的
//     failed 加 expired）与未答复 / 未关线的 worker 提问（快照行上的 workerQuestion 事实），
//     按"一件事"归并——键是看板"一件事一行"的 taskKey（同一谱系、同一场会审各算一件）。
//     每件给出下一步 next，见 nextOf；提问件带 kind:"question" / next:"question"。
//   - openFailuresOpenItemLine / openFailuresReminderLine：同一份清单落成的两行短句（preflight
//     的 `open item: ` 观察行；裁决回执的提醒），共用件数与年龄的写法。
//   - pruneBlockedRunIdsForRunDir：`runs prune` 不能清的运行集（整件事 + 读不出/孪生冲突）。
//   - createProjectOpenFailures({ runDir })：常驻服务用的取数器。每个项目桶一个单项目范围的
//     读模型实例（createOwnerReadModel 的 scope），同一项目的并发调用串行。项目身份用仓库
//     现有的判定（identifyProjectFromCwd：链接工作树归主仓），桶名从仓库索引取。
//   - leadAttentionCandidates(attention, items, { now, projectSlug })：第 310 批——本项目"等 Lead
//     收口"的候选（交付类 decide 事项 + 满 60 分钟、还没在处理的失败），MCP 回执的一行提醒
//     （leadReminder）用这一份取数；判法全部复用 deriveOwnerAttention / openFailuresOf，不另写。
//
// 架构契约：只读；不 import src/commands/*、src/mcp/*、MCP SDK 或 zod。

import { SAFE_BUCKET_SLUG_RE, loadBucketIndex } from "../projectBuckets.js";
import { identifyProjectFromCwd, productionProjectIo } from "../projectIdentity.js";
import {
  OWNER_ATTENTION_DECIDE_AFTER_MS,
  deliveryStillWithLead,
  deriveOwnerAttention,
  ownerTaskKeyByRun,
  workerQuestionOf,
} from "./ownerAttention.js";
import { createOwnerReadModel } from "./ownerReadModel.js";

/** lead_preflight 观察行的上限（observations 的 wire 上限）。 */
export const OPEN_FAILURE_LINE_MAX_CHARS = 512;

const DAY_MS = 24 * 60 * 60 * 1000;
const text = (value) => (typeof value === "string" && value.length > 0 ? value : null);
const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** ISO 时刻 → epoch ms；读不出 → null。 */
function msOf(value) {
  if (typeof value !== "string") return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : ms;
}

/** 未了结的失败，每个运行一条：anomalies 的 failed 与 expired 两栏，同一运行只取一次。 */
function unresolvedFailures(attention) {
  const out = [];
  const seen = new Set();
  for (const list of [attention?.anomalies, attention?.expired]) {
    for (const item of Array.isArray(list) ? list : []) {
      if (item?.kind !== "failed" || item.state === "resolved") continue;
      for (const runId of Array.isArray(item.runIds) ? item.runIds : []) {
        if (typeof runId !== "string" || seen.has(runId)) continue;
        seen.add(runId);
        out.push({ runId, sinceMs: msOf(item.since), projectSlug: text(item.projectSlugs?.[0]) });
      }
    }
  }
  return out;
}

/** 提问事项判定（openFailuresOf 输出的提问行带 kind:"question" / next:"question"）。 */
export function isWorkerQuestionOpenItem(item) {
  return item?.kind === "question" || item?.next === "question";
}

/** 时刻从早到晚，读不出的排最后；同一时刻用 tie。 */
function byTime(a, b, tie) {
  if (a.sinceMs !== b.sinceMs) return a.sinceMs === null ? 1 : b.sinceMs === null ? -1 : a.sinceMs - b.sinceMs;
  return byText(tie(a), tie(b));
}

/** 失败时刻从早到晚（读不出的排最后），同一时刻按 runId。 */
const byFailureTime = (a, b) => byTime(a, b, (entry) => entry.runId);
/** 一件事从老到新（年龄未知的排最后），同一时刻按 taskKey。 */
const byAge = (a, b) => byTime(a, b, (item) => item.taskKey);

/**
 * 一件失败现在该做什么：wait 同一件事里还有运行没结束；decide 有交付还在主控手上（含验证还没出
 * 结果的，见 deliveryStillWithLead）；其余 handle。wait / decide 都不提示关线。
 */
function nextOf(members) {
  if (members.some((run) => run.terminal === false)) return "wait";
  if (members.some((run) => deliveryStillWithLead(run))) return "decide";
  return "handle";
}

/**
 * 未收尾的失败，按"一件事"（taskKey）分组。纯函数，零 I/O。
 *
 * @param {object} snapshot — ownerReadModel.snapshot({ now }) 的返回值
 * @param {object} attention — 同一份快照、同一个 now 的 deriveOwnerAttention 结果
 * @returns {Array<{projectSlug: string|null, taskKey: string, runIds: string[],
 *   latestRunId: string, sinceMs: number|null, next: string}>}
 *   runIds 按失败时刻从早到晚（读不出的排最后）；latestRunId 是失败时刻读得出的里面最晚的一个
 *   （全都读不出才按 runIds 的次序取最后一个）；sinceMs 是这件事最早那次失败的时刻（读不出为
 *   null：年龄未知）；next 见 nextOf。
 *   清单按 sinceMs 从早到晚（年龄未知的排最后），同一时刻按 taskKey。
 */
export function openFailuresOf(snapshot, attention) {
  const runs = Array.isArray(snapshot?.runs) ? snapshot.runs : [];
  const taskKeyByRun = ownerTaskKeyByRun(snapshot);
  const runsByTask = new Map();
  for (const run of runs) {
    const taskKey = taskKeyByRun.get(run.runId);
    if (!runsByTask.has(taskKey)) runsByTask.set(taskKey, []);
    runsByTask.get(taskKey).push(run);
  }
  const byTask = new Map();
  const questionsByTask = new Map();
  const failures = unresolvedFailures(attention);
  // 提问单独成类（不从普通失败组里被 decide/wait 吞掉），只由答复或关线了结：直接读快照行上
  // 的 workerQuestion 事实（答复与否在快照组装时已按整份转录算出），不经 attention——普通
  // 失败的"后续成功"规则会把没人答复的提问也算了结（`wao retry` 重跑原提示成功，没有答复提问）。
  const questionRuns = new Map();
  for (const run of runs) {
    if (workerQuestionOf(run) !== null) questionRuns.set(run.runId, run);
  }
  const questions = [...questionRuns.values()]
    .filter((run) => {
      const question = workerQuestionOf(run);
      const answered = question !== null && question.answeredByRunId !== null;
      const closed = run.lineageClosedAt !== null && run.lineageClosedAt !== undefined;
      return !answered && !closed;
    })
    .map((run) => ({ runId: run.runId, sinceMs: msOf(run.terminalAt), projectSlug: text(run.project?.slug) }));
  for (const question of questions) {
    const taskKey = taskKeyByRun.get(question.runId) ?? `run:${question.runId}`;
    let group = questionsByTask.get(taskKey);
    if (group === undefined) {
      group = { projectSlug: null, taskKey, entries: [] };
      questionsByTask.set(taskKey, group);
    }
    if (group.projectSlug === null) group.projectSlug = question.projectSlug;
    group.entries.push(question);
  }
  for (const failure of failures) {
    if (questionRuns.has(failure.runId)) continue;
    const taskKey = taskKeyByRun.get(failure.runId) ?? `run:${failure.runId}`;
    let group = byTask.get(taskKey);
    if (group === undefined) {
      group = { projectSlug: null, taskKey, entries: [] };
      byTask.set(taskKey, group);
    }
    if (group.projectSlug === null) group.projectSlug = failure.projectSlug;
    group.entries.push(failure);
  }
  const out = [];
  for (const group of questionsByTask.values()) {
    const entries = group.entries.slice().sort(byFailureTime);
    const timed = entries.filter((entry) => entry.sinceMs !== null);
    out.push({
      projectSlug: group.projectSlug,
      taskKey: group.taskKey,
      runIds: entries.map((entry) => entry.runId),
      latestRunId: (timed.length > 0 ? timed[timed.length - 1] : entries[entries.length - 1]).runId,
      sinceMs: timed.length === 0 ? null : timed[0].sinceMs,
      kind: "question",
      next: "question",
    });
  }
  for (const group of byTask.values()) {
    const entries = group.entries.slice().sort(byFailureTime);
    const timed = entries.filter((entry) => entry.sinceMs !== null);
    out.push({
      projectSlug: group.projectSlug,
      taskKey: group.taskKey,
      runIds: entries.map((entry) => entry.runId),
      latestRunId: (timed.length > 0 ? timed[timed.length - 1] : entries[entries.length - 1]).runId,
      sinceMs: timed.length === 0 ? null : timed[0].sinceMs,
      next: nextOf(runsByTask.get(group.taskKey) ?? []),
    });
  }
  return out.sort(byAge);
}

/** 向下取整的天数（不为负）；年龄读不出 → null。 */
export function openFailureAgeDays(now, sinceMs) {
  if (!Number.isFinite(now) || sinceMs === null || sinceMs === undefined) return null;
  return Math.max(0, Math.floor((now - sinceMs) / DAY_MS));
}

/** 件数与最老几天——preflight 那一行与裁决回执的提醒共用这一种写法（清单已按年龄排序）。 */
function countAndAge(list, now, label = "unresolved failed task(s)") {
  const days = openFailureAgeDays(now, list[0].sinceMs);
  return `${list.length} ${label}; ${days === null ? "oldest age unknown" : `oldest ${days} day(s) old`}`;
}

/** next 的说明：handle 给诊断与关线两条路，wait / decide 给对应说法；提问给读问题与答复。 */
function nextWords(next, runId, surface = "mcp") {
  if (next === "wait") return "next: a run of this task is still going; nothing to close yet";
  if (next === "decide") return "next: a delivery of this task is not decided yet — check it with run_delivery and decide it first; nothing to close yet";
  if (next === "question") {
    return `next: ${questionWords(surface)} (${runId})`;
  }
  return `next: diagnose with \`wao runs diagnose ${runId}\`, then dispatch again or continue the fix; `
    + `if you will not pursue this line, close it: \`wao runs lineage-close --run-id ${runId} `
    + "--reason-file <reason file>` (dry run first, then --apply)";
}

/** worker 提问那一行/提醒的固定措辞（MCP 用工具名；CLI 面用 CLI 命令）。 */
function questionWords(surface = "mcp") {
  return surface === "cli"
    ? "the worker asked; read it with wao collect, answer with wao runs continue"
    : "the worker asked; read it with run_collect, answer with run_continue";
}

/**
 * 未收尾清单在 lead_preflight 里的一行（`open item: ` 开头、≤512 字符）：总件数、最老几天、
 * 最老一件**可处理**的 latestRunId 与该用的命令。没有可处理的（全部在等运行 / 等裁决）时
 * 只写对应说法，不给关线命令。提问事项单独一种：只说 worker 问了，读问题用 collect、答复用
 * continue，不提示诊断/重发/关线。清单读不全（`complete === false`）时写明可能不全——**空清单也
 * 出这一行**：读不出不等于没有。
 *
 * @param {{items: object[], complete?: boolean, now?: number, surface?: "mcp"|"cli"}} input
 * @returns {string|null} 清单为空且读全了 → null
 */
export function openFailuresOpenItemLine({ items, complete = true, now = Date.now(), surface = "mcp" } = {}) {
  const list = Array.isArray(items) ? items : [];
  if (list.length === 0) {
    return complete === false
      ? "open item: unresolved failures could not be fully read — some transcripts could not be read, so the list may be incomplete"
      : null;
  }
  const allQuestions = list.every(isWorkerQuestionOpenItem);
  const question = list.find(isWorkerQuestionOpenItem) ?? null;
  const handleable = list.find((item) => item?.next === "handle") ?? null;
  const subject = question ?? handleable ?? list[0];
  const label = allQuestions ? "unanswered worker question(s)" : "unresolved failed task(s)";
  const next = isWorkerQuestionOpenItem(subject) ? "question" : subject.next;
  const line = `open item: ${countAndAge(list, now, label)}; ${nextWords(next, subject.latestRunId, surface)}`
    + (complete === false ? "; this list may be incomplete (some transcripts could not be read)" : "");
  return line.length <= OPEN_FAILURE_LINE_MAX_CHARS ? line : `${line.slice(0, OPEN_FAILURE_LINE_MAX_CHARS - 1)}…`;
}

/**
 * 裁决回执里的未收尾提醒：一行短句——件数、最老几天、下一件可处理的诊断命令；提问则给读问题
 * 与答复的出口；没有可处理件时只到年龄为止；清单读不全照 preflight 的写法补半句。清单为空 → null。
 *
 * @param {{items: object[], complete?: boolean, now?: number, surface?: "mcp"|"cli"}} input
 * @returns {string|null}
 */
export function openFailuresReminderLine({ items, complete = true, now = Date.now(), surface = "mcp" } = {}) {
  const list = Array.isArray(items) ? items : [];
  if (list.length === 0) return null;
  const question = list.find(isWorkerQuestionOpenItem) ?? null;
  const handleable = list.find((item) => item?.next === "handle") ?? null;
  const allQuestions = list.every(isWorkerQuestionOpenItem);
  const label = allQuestions ? "unanswered worker question(s)" : "unresolved failed task(s)";
  const line = `open item: ${countAndAge(list, now, label)}`
    + (question !== null
      ? `; next: ${questionWords(surface)} (${question.latestRunId})`
      : handleable === null ? "" : `; next: \`wao runs diagnose ${handleable.latestRunId}\``)
    + (complete === false ? "; this list may be incomplete (some transcripts could not be read)" : "");
  return line.length <= OPEN_FAILURE_LINE_MAX_CHARS ? line : `${line.slice(0, OPEN_FAILURE_LINE_MAX_CHARS - 1)}…`;
}

// ===== 第 310 批：本项目"等 Lead 收口"的候选 =====

/** 交付类 decide 事项里会提醒 Lead 回来看的三类（其余 decide 事项——会审分裂、验证失败、额度——不在这里）。 */
const LEAD_ATTENTION_DECIDE_KINDS = new Set(["awaiting_decision", "verification_pending", "delivery_ambiguous"]);

/**
 * 同一件失败（一组里可能有多轮连败）现在有没有**组外**证据表明有人在处理：
 *   - 某个未了结失败事项的 handling 来自组外：`newer_run` 的证据 runId 不在这一组里
 *     （组内已结束的失败轮次不能屏蔽自己这一组）；`merged_elsewhere`（交付已合到别的
 *     本地分支）也是组外证据；
 *   - 组内运行自己带 handling（证据落在组内、或另一件失败自己的 merged 证据）不算。
 * 判法完全复用 deriveOwnerAttention 已经标好的 handling，不另算"后续运行"。
 */
function failureGroupHandled(attention, runIds) {
  const inGroup = new Set(runIds);
  for (const list of [attention?.anomalies, attention?.expired]) {
    for (const item of Array.isArray(list) ? list : []) {
      if (item?.kind !== "failed" || item.state === "resolved") continue;
      if (!Array.isArray(item.runIds) || !item.runIds.some((runId) => inGroup.has(runId))) continue;
      const handling = item.handling;
      if (handling === null || handling === undefined) continue;
      if (handling.kind === "merged_elsewhere") return true;
      if (handling.kind === "newer_run" && typeof handling.evidence === "string" && !inGroup.has(handling.evidence)) return true;
    }
  }
  return false;
}

/**
 * 候选排序（leadReminder 的归一化也吃这一份，保证两处一致）：交付类（awaiting_decision /
 * verification_pending / delivery_ambiguous）排在失败（failed）前面；同类之内按开始时刻从
 * 老到新（读不出的排最后），同一时刻按 id。
 */
export function compareLeadAttentionCandidates(a, b) {
  const rankDiff = (LEAD_ATTENTION_DECIDE_KINDS.has(a.kind) ? 0 : 1) - (LEAD_ATTENTION_DECIDE_KINDS.has(b.kind) ? 0 : 1);
  if (rankDiff !== 0) return rankDiff;
  const left = msOf(a.since);
  const right = msOf(b.since);
  if (left !== right) return left === null ? 1 : right === null ? -1 : left - right;
  return byText(a.id, b.id);
}

/**
 * 本项目"等 Lead 收口"的候选（第 310 批）：lead_preflight / 看板同一份推导，不另写判法。
 *   - attention.decide 里 kind 为 awaiting_decision / verification_pending / delivery_ambiguous、
 *     未了结、主控没在处理（handling 为空）、且**可证明**的等待时长满 60 分钟（since 读不出
 *     或不满 60 分钟的不列——看板照旧显示）的项——id 按运行给 `delivery:<runId>`：同一交付
 *     从"验证长期没结果"变成"待裁决"不会换 id，进程内只提一次；
 *   - 未收尾失败（items，openFailuresOf 的结果）里 next 为 handle / decide、同一件事没有
 *     组外的"在处理"证据、且失败时刻距今满 OWNER_ATTENTION_DECIDE_AFTER_MS（60 分钟）的项
 *     ——id 用它的 taskKey。
 * 项目归属沿用读模型给的 projectSlugs / projectSlug（单项目模式只枚举项目桶，旧平铺转录
 * 不在这一路径里）。
 * 排序：交付类在前、失败在后；同类从老到新（读不出的最后）。
 *
 * @param {object} attention — 同一份快照的 deriveOwnerAttention 结果
 * @param {object[]} items — 同一份快照的 openFailuresOf 结果（可按项目先筛）
 * @param {{now: number, projectSlug?: string|null}} options — 与 attention 同一个 now；给了项目就只列该项目
 * @returns {Array<{id: string, runId: string, kind: string, since: string|null}>} 交付类在前、失败在后，同类从老到新
 */
export function leadAttentionCandidates(attention, items, { now, projectSlug = null } = {}) {
  if (!Number.isFinite(now)) {
    throw new TypeError("leadAttentionCandidates: now must be a finite epoch ms");
  }
  const out = [];
  for (const item of Array.isArray(attention?.decide) ? attention.decide : []) {
    if (item?.state === "resolved" || item?.resolution !== undefined) continue; // 尚未了结（没有 resolution）
    if (!LEAD_ATTENTION_DECIDE_KINDS.has(item.kind)) continue;
    if (item.handling !== null && item.handling !== undefined) continue; // 主控已在处理
    if (projectSlug !== null && !(Array.isArray(item.projectSlugs) && item.projectSlugs.includes(projectSlug))) continue;
    const runId = (Array.isArray(item.runIds) ? item.runIds : []).find((id) => typeof id === "string");
    if (runId === undefined) continue;
    // 统一 60 分钟门槛：交付类事项在看板上可能立刻出现（收口不明、收口时刻读不出），
    // 提醒只收"可证明已经等了至少 60 分钟"的。
    const sinceMs = msOf(item.since);
    if (sinceMs === null || now - sinceMs < OWNER_ATTENTION_DECIDE_AFTER_MS) continue;
    out.push({ id: `delivery:${runId}`, runId, kind: item.kind, since: text(item.since) });
  }
  for (const item of Array.isArray(items) ? items : []) {
    if (item?.next !== "handle" && item?.next !== "decide") continue;
    const runIds = Array.isArray(item.runIds) ? item.runIds : [];
    // 处理证据在**归组之后**判：组内多轮连败、组内某一轮被标成"由组内后一轮跟进"，
    // 不能把整件遮掉；只有组外仍在跑 / 已有交付的后续运行才算在处理。
    if (failureGroupHandled(attention, runIds)) continue;
    if (item.sinceMs === null || item.sinceMs === undefined) continue; // 说不清年龄，不能说"满 60 分钟"
    if (now - item.sinceMs < OWNER_ATTENTION_DECIDE_AFTER_MS) continue;
    if (projectSlug !== null && item.projectSlug !== null && item.projectSlug !== undefined && item.projectSlug !== projectSlug) continue;
    if (typeof item.latestRunId !== "string") continue;
    out.push({
      id: `failed:${item.taskKey}`,
      runId: item.latestRunId,
      kind: "failed",
      since: new Date(item.sinceMs).toISOString(),
    });
  }
  return out.sort(compareLeadAttentionCandidates);
}

/**
 * `runs prune` 不能清的 runId 集合（整个运行目录、所有项目）：未收尾失败所在 taskKey 下的**全部**
 * 运行（只留失败那个，根被清走就再也关不了线），加上读不出 / 孪生冲突的运行（说不清就不清）。
 * 读模型取不出来时抛出（调用方拒绝清理，绝不当成"没有"）。后台祖先判定在收尾时关停。
 *
 * @param {{runDir: string, nowFn?: Function, createReadModelFn?: Function}} input
 * @returns {Promise<Set<string>>}
 */
export async function pruneBlockedRunIdsForRunDir({ runDir, nowFn = Date.now, createReadModelFn = createOwnerReadModel } = {}) {
  const model = createReadModelFn({ runDir, nowFn });
  try {
    await model.refresh();
    const now = nowFn();
    const snapshot = model.snapshot({ now });
    const attention = deriveOwnerAttention(snapshot, { now });
    const taskKeyByRun = ownerTaskKeyByRun(snapshot);
    // 第 331b 批：同一份快照上的提问事实已带答复/关线结论（read model 组装时算好）。
    // 未答复提问作为清单里的独立一件，其 taskKey 下全部运行被留下；已答复或谱系
    // 已关闭的提问不出现在清单里，因此不再挡住 prune。
    const openTaskKeys = new Set(openFailuresOf(snapshot, attention).map((item) => item.taskKey));
    const blocked = new Set();
    for (const run of snapshot.runs) {
      if (run.availability !== "ok") { blocked.add(run.runId); continue; }
      if (openTaskKeys.has(taskKeyByRun.get(run.runId))) blocked.add(run.runId);
    }
    return blocked;
  } finally {
    model.close?.();
  }
}

/**
 * 常驻服务用的未收尾取数器：每个项目桶一个**单项目范围**的读模型实例（转录、项目键、会审记录、
 * 分支观测都只取这个项目），同一项目的调用串行（上一份快照发完才刷新下一份）。
 *
 * @param {object} input
 * @param {string} input.runDir — 运行目录（runs/）
 * @param {Function} [input.nowFn=Date.now] — 注入时钟（读模型与事项推导同一个）
 * @param {object} [input.projectIo] — 项目身份的生产 io（缺省 productionProjectIo()）
 * @param {Function} [input.identifyProjectFn] — (root, io) => identity 注入缝
 * @param {Function} [input.createReadModelFn] — createOwnerReadModel 注入缝
 * @returns {{list: (root: string) => Promise<{projectSlug: string, items: object[], attention: object[], complete: boolean}|null>, close: () => void}}
 *   root 判不出项目（非项目、索引里没有这个桶）→ null；索引读不出则抛出（由调用方说明，不伪装成
 *   "没有这个项目"）。complete = 这次读没有读不出的转录；attention = 本项目"等 Lead 收口"的候选
 *   （第 310 批，leadAttentionCandidates 的结果，交付类在前、同类从老到新）。
 */
export function createProjectOpenFailures({
  runDir,
  nowFn = Date.now,
  projectIo = productionProjectIo(),
  identifyProjectFn = identifyProjectFromCwd,
  createReadModelFn = createOwnerReadModel,
} = {}) {
  if (typeof runDir !== "string" || runDir.length === 0) {
    throw new Error("createProjectOpenFailures: runDir is required");
  }
  // slug → { model, tail }：tail 是该项目上一次调用的结算（永不带拒绝）。
  const states = new Map();

  /** 绑定根的项目桶名：缓存索引里没有这个 key 时重建一次索引；索引本身读不出就抛出。 */
  function slugOf(root) {
    if (typeof root !== "string" || root.length === 0) return null;
    let identity;
    try {
      identity = identifyProjectFn(root, projectIo);
    } catch {
      return null;
    }
    if (identity?.kind !== "project") return null;
    let slug = loadBucketIndex(runDir).entries[identity.key];
    if (typeof slug !== "string") slug = loadBucketIndex(runDir, { forceRebuild: true }).entries[identity.key];
    return typeof slug === "string" && SAFE_BUCKET_SLUG_RE.test(slug) ? slug : null;
  }

  function stateOf(slug) {
    let state = states.get(slug);
    if (state === undefined) {
      const model = createReadModelFn({ runDir, nowFn, scope: { projectSlug: slug } });
      state = { model, tail: Promise.resolve() };
      states.set(slug, state);
    }
    return state;
  }

  /** 同一项目的调用串行（上一份快照发完才刷新下一份）。 */
  function serialized(slug, task) {
    const state = stateOf(slug);
    const call = state.tail.then(() => task(state));
    state.tail = call.then(() => {}, () => {});
    return call;
  }

  /** 刷新并发布同一份快照；now 与事项推导共用。 */
  async function readProject(state) {
    const refreshed = await state.model.refresh();
    const now = nowFn();
    const snapshot = state.model.snapshot({ now });
    return {
      refreshed,
      now,
      snapshot,
      complete: (refreshed?.unreadable ?? 0) === 0 && snapshot.runs.every((run) => run.availability === "ok"),
    };
  }

  async function list(root) {
    const slug = slugOf(root);
    if (slug === null) return null;
    return serialized(slug, async (state) => {
      const { now, snapshot, complete } = await readProject(state);
      const attention = deriveOwnerAttention(snapshot, { now });
      const items = openFailuresOf(snapshot, attention)
        .filter((item) => item.projectSlug === null || item.projectSlug === slug);
      return {
        projectSlug: slug,
        items,
        // 第 310 批：同一份快照上再给一份本项目"等 Lead 收口"的候选（与 lead_preflight 同一路径）。
        attention: leadAttentionCandidates(attention, items, { now, projectSlug: slug }),
        complete,
      };
    });
  }

  /** 一次性调用方（CLI）用完即关：不让后台的分支判定拖住进程退出。 */
  function close() {
    for (const { model } of states.values()) model.close?.();
  }

  return { list, close };
}
