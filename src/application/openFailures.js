// src/application/openFailures.js
//
// 第 270a 批：未收尾失败清单——看板（/api/attention、/api/overview 与历史页筛选）和
// lead_preflight 共用这一份推导。一条失败只有**事实**能了结（后续成功、已重发、裁决、
// 被取代、被审交付已了结、谱系关线，判定都在 deriveOwnerAttention 里）；时间不能。
//
//   - openFailuresOf(snapshot, attention)：纯函数。取未了结的 failed 事项（anomalies 里的
//     failed 加 expired），按"一件事"归并——键是看板"一件事一行"的 taskKey（同一谱系、同一
//     条 retryOf 链、同一场会审都算一件）。每件给出下一步：wait（这件事里还有东西在动或在
//     等验证）→ decide（有交付还在主控手上）→ handle（其余）。
//   - createProjectOpenFailures({ runDir })：常驻服务用的取数器。每个项目桶一个单项目范围的
//     读模型实例（createOwnerReadModel 的 scope），同一项目的并发调用串行。项目身份用仓库
//     现有的判定（identifyProjectFromCwd：链接工作树归主仓），桶名从仓库索引取。
//
// 架构契约：只读；不 import src/commands/*、src/mcp/*、MCP SDK 或 zod。

import { SAFE_BUCKET_SLUG_RE, loadBucketIndex } from "../projectBuckets.js";
import { identifyProjectFromCwd, productionProjectIo } from "../projectIdentity.js";
import { consultFollowsDescendants } from "./consultFailures.js";
import { deliveryStillWithLead, deriveOwnerAttention, ownerTaskKeyByRun } from "./ownerAttention.js";
import { createOwnerReadModel } from "./ownerReadModel.js";

/** 一件失败现在该做什么：wait / decide / handle。 */
export const OPEN_FAILURE_NEXT = Object.freeze(["wait", "decide", "handle"]);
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

/** 时刻从早到晚，读不出的排最后；同一时刻用 tie。 */
function byTime(a, b, tie) {
  if (a.sinceMs !== b.sinceMs) return a.sinceMs === null ? 1 : b.sinceMs === null ? -1 : a.sinceMs - b.sinceMs;
  return byText(tie(a), tie(b));
}

/** 失败时刻从早到晚（读不出的排最后），同一时刻按 runId。 */
const byFailureTime = (a, b) => byTime(a, b, (entry) => entry.runId);
/** 一件事从老到新（年龄未知的排最后），同一时刻按 taskKey。 */
const byAge = (a, b) => byTime(a, b, (item) => item.taskKey);

/** 交付的验证（有效结果或复验）还没有结果。 */
const verificationPending = (run) => run?.delivery?.verification?.status === "pending"
  || run?.delivery?.verification?.reverify?.status === "pending";

/**
 * 失败席位所在会审有没有"正在跑"的跟进轮：沿 follows 链（传递闭包）找后续会审里同名 agentId
 * 的席位，席位运行在快照里且还没结束就是。没有席位身份 / 没有后续 / 席位运行不在快照里 → 不算
 * （说不清不等于在跑）。
 */
function followUpRunning(runId, { seatOfRun, consultById, descendants, runsById }) {
  const origin = seatOfRun.get(runId);
  if (origin === undefined) return false;
  const originId = text(origin.consult?.consultId);
  const agentId = text(origin.seat?.agentId);
  const later = originId === null ? undefined : descendants.get(originId);
  if (agentId === null || later === undefined) return false;
  for (const laterId of later) {
    const consult = consultById.get(laterId);
    if (consult === undefined) continue;
    for (const seat of Array.isArray(consult.seats) ? consult.seats : []) {
      if (text(seat?.agentId) !== agentId) continue;
      const seatRun = runsById.get(text(seat?.runId));
      if (seatRun !== undefined && seatRun.terminal === false) return true;
    }
  }
  return false;
}

/**
 * 同一件事里的运行现在在干什么，按 wait → decide → handle：
 *   - wait：还有运行没结束；有交付的验证还没出结果；失败席位所在的会审有跟进轮的同名席位在跑；
 *   - decide：有交付还在主控手上（deliveryStillWithLead 的同一份口径）；
 *   - 其余 handle。
 * wait / decide 都不提示关线。
 */
function nextOf(failedRunIds, members, context) {
  if (members.some((run) => run.terminal === false)) return "wait";
  if (members.some((run) => verificationPending(run))) return "wait";
  if (failedRunIds.some((runId) => followUpRunning(runId, context))) return "wait";
  if (members.some((run) => deliveryStillWithLead(run) === true)) return "decide";
  return "handle";
}

/** 会审席位与 follows 链的索引（同一份快照；单次推导只建一次）。 */
function consultContextOf(snapshot) {
  const consults = Array.isArray(snapshot?.consults) ? snapshot.consults : [];
  const consultById = new Map();
  const seatOfRun = new Map();
  for (const consult of consults) {
    const consultId = text(consult?.consultId);
    if (consultId !== null && !consultById.has(consultId)) consultById.set(consultId, consult);
    for (const seat of Array.isArray(consult?.seats) ? consult.seats : []) {
      if (typeof seat?.runId === "string" && !seatOfRun.has(seat.runId)) seatOfRun.set(seat.runId, { consult, seat });
    }
  }
  return { seatOfRun, consultById, descendants: consultFollowsDescendants(consults) };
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
 *   null：年龄未知）；next 见 OPEN_FAILURE_NEXT。
 *   清单按 sinceMs 从早到晚（年龄未知的排最后），同一时刻按 taskKey。
 */
export function openFailuresOf(snapshot, attention) {
  const runs = Array.isArray(snapshot?.runs) ? snapshot.runs : [];
  const runsById = new Map(runs.map((run) => [run.runId, run]));
  const taskKeyByRun = ownerTaskKeyByRun(snapshot);
  const runsByTask = new Map();
  for (const run of runs) {
    const taskKey = taskKeyByRun.get(run.runId);
    if (!runsByTask.has(taskKey)) runsByTask.set(taskKey, []);
    runsByTask.get(taskKey).push(run);
  }
  const byTask = new Map();
  for (const failure of unresolvedFailures(attention)) {
    const taskKey = taskKeyByRun.get(failure.runId) ?? `run:${failure.runId}`;
    let group = byTask.get(taskKey);
    if (group === undefined) {
      group = { projectSlug: null, taskKey, entries: [] };
      byTask.set(taskKey, group);
    }
    if (group.projectSlug === null) group.projectSlug = failure.projectSlug;
    group.entries.push(failure);
  }
  const context = { ...consultContextOf(snapshot), runsById };
  const out = [];
  for (const group of byTask.values()) {
    const entries = group.entries.slice().sort(byFailureTime);
    const timed = entries.filter((entry) => entry.sinceMs !== null);
    const members = runsByTask.get(group.taskKey) ?? [];
    out.push({
      projectSlug: group.projectSlug,
      taskKey: group.taskKey,
      runIds: entries.map((entry) => entry.runId),
      latestRunId: (timed.length > 0 ? timed[timed.length - 1] : entries[entries.length - 1]).runId,
      sinceMs: timed.length === 0 ? null : timed[0].sinceMs,
      next: nextOf(entries.map((entry) => entry.runId), members, context),
    });
  }
  return out.sort(byAge);
}

/** 向下取整的天数（不为负）；年龄读不出 → null。 */
function ageDays(now, sinceMs) {
  if (!Number.isFinite(now) || sinceMs === null || sinceMs === undefined) return null;
  return Math.max(0, Math.floor((now - sinceMs) / DAY_MS));
}

/** next 的说明：handle 给诊断与关线两条路，wait / decide 给对应说法（都不提示关线）。 */
function nextWords(next, runId) {
  if (next === "wait") return "next: a run or verification of this task is still going; nothing to close yet";
  if (next === "decide") return "next: a delivery of this task is still with the Lead — decide it first (run_delivery / run_delivery_review); nothing to close yet";
  return `next: diagnose with \`wao runs diagnose ${runId}\`, then dispatch again or continue the fix; `
    + `if you will not pursue this line, close it: \`wao runs lineage-close --run-id ${runId} `
    + "--reason-file <reason file>` (dry run first, then --apply)";
}

/**
 * 未收尾清单在 lead_preflight 里的一行（`open item: ` 开头、≤512 字符）：总件数、最老几天、
 * 最老一件**可处理**的 latestRunId 与该用的命令。没有可处理的（全部在等运行 / 等裁决）时
 * 只写对应说法，不给关线命令。清单读不全（`complete === false`）时写明可能不全——**空清单也
 * 出这一行**：读不出不等于没有。
 *
 * @param {{items: object[], complete?: boolean, now?: number}} input
 * @returns {string|null} 清单为空且读全了 → null
 */
export function openFailuresOpenItemLine({ items, complete = true, now = Date.now() } = {}) {
  const list = Array.isArray(items) ? items : [];
  if (list.length === 0) {
    return complete === false
      ? "open item: unresolved failures could not be fully read — some transcripts could not be read, so the list may be incomplete"
      : null;
  }
  const oldest = list[0];
  const handleable = list.find((item) => item.next === "handle") ?? null;
  const days = ageDays(now, oldest.sinceMs);
  const age = days === null ? "oldest age unknown" : `oldest ${days} day(s) old`;
  const subject = handleable === null ? oldest : handleable;
  const line = `open item: ${list.length} unresolved failed task(s); ${age}; ${nextWords(subject.next, subject.latestRunId)}`
    + (complete === false ? "; this list may be incomplete (some transcripts could not be read)" : "");
  return line.length <= OPEN_FAILURE_LINE_MAX_CHARS ? line : `${line.slice(0, OPEN_FAILURE_LINE_MAX_CHARS - 1)}…`;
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
 * @returns {{list: (root: string) => Promise<{projectSlug: string, items: object[], complete: boolean}|null>}}
 *   root 判不出项目（非项目、索引里没有这个桶）→ null；索引读不出则抛出（由调用方说明，不伪装成
 *   "没有这个项目"）。complete = 这次读没有读不出的转录。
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

  async function list(root) {
    const slug = slugOf(root);
    if (slug === null) return null;
    const state = stateOf(slug);
    const call = state.tail.then(async () => {
      const refreshed = await state.model.refresh();
      const now = nowFn();
      const snapshot = state.model.snapshot({ now });
      const attention = deriveOwnerAttention(snapshot, { now });
      return {
        projectSlug: slug,
        items: openFailuresOf(snapshot, attention).filter((item) => item.projectSlug === null || item.projectSlug === slug),
        complete: (refreshed?.unreadable ?? 0) === 0 && snapshot.runs.every((run) => run.availability === "ok"),
      };
    });
    state.tail = call.then(() => {}, () => {});
    return call;
  }

  return { list };
}
