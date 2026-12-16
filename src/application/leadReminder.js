// src/application/leadReminder.js
//
// 第 310 批：等 Lead 收口的一次性提醒行。给"同一项目里任何一个 Lead"在正常使用 WAO 时
// 看到还没收口的事（看板与 lead_preflight 之外的第二条路），每件事只提一次。
//
//   - buildLeadReminderLine({ candidates, now })：纯函数（工厂与测试共用）。把
//     openFailures.leadAttentionCandidates 给的候选落成一行中文（≤3 件、整行 ≤600 UTF-8
//     字节、不出现绝对路径）；没有候选 → null。排序与候选取数同一份（交付类在前、失败在后，
//     同类从老到新）；"最老 N 天"按全部候选里最老的那件算。
//   - createLeadReminder({ listFn })：进程内状态（不写任何文件）。按规范化根缓存取数结果 60 秒；
//     取的时候只读缓存——缺失或过期就在后台发起一次刷新（同一根同时只有一个在途）并返回
//     null，回执绝不等它。本进程提过的 id 记一份集合：一行只列还没提过的候选，真正附到回执上
//     之后（调用方 markShown）把这一行**统计到的全部候选**（列出的 + "另有 N 件"里的）记账；
//     集合保留到进程结束（一个进程能见到的事项数有限）。读不全（complete:false）的一轮直接
//     返回 null（不附、不记账），等读全的一轮再提。
//   - worker 上下文一律返回 null（与 leadPreflight 同一判定 nestedDispatchContext()）；判错也 null。
//
// 已知局限（不修）：同一路径的链接工作树在 60 秒缓存期内被换成另一个项目时，可能收到旧项目的一行。
//
// 架构契约：只读；不 import src/commands/*、src/mcp/*、MCP SDK 或 zod。

import { nestedDispatchContext } from "../nestedDispatchGuard.js";
import { OWNER_ATTENTION_DECIDE_AFTER_MS } from "./ownerAttention.js";
import { compareLeadAttentionCandidates, openFailureAgeDays } from "./openFailures.js";

/** 取数结果的缓存时长：缓存缺失或过期只发起后台刷新，这一次不提醒。 */
export const LEAD_REMINDER_CACHE_TTL_MS = 60_000;
/** 一行最多列几件（其余写成"另有 N 件"）。 */
export const LEAD_REMINDER_ITEM_MAX = 3;
/** 整行 UTF-8 字节上限。 */
export const LEAD_REMINDER_LINE_MAX_BYTES = 600;

/** 门槛（分钟）与 ownerAttention 同一条：看板的等裁决线与 Lead 提醒共用一个时钟。 */
const THRESHOLD_MINUTES = Math.round(OWNER_ATTENTION_DECIDE_AFTER_MS / 60_000);
const TAIL = "看全部：Owner 看板；处理后这条不再出现。";

/** 候选种类 → 一行里的说法。 */
const KIND_WORDS = Object.freeze({
  awaiting_decision: "交付未记裁决",
  verification_pending: "验证长期没结果",
  delivery_ambiguous: "交付收口判不清",
  failed: "失败未处理",
});

const text = (value) => (typeof value === "string" && value.length > 0 ? value : null);

/** ISO 时刻 → epoch ms；读不出 → null。 */
function msOf(value) {
  if (typeof value !== "string") return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : ms;
}

/** 行里只放安全形状的 runId（无路径分隔符、有界）；不安全的候选整条丢弃。 */
const displayableRunId = (runId) => (typeof runId === "string" && /^[A-Za-z0-9_.-]{1,64}$/.test(runId) ? runId : null);

/** 取数结果里的候选：只留形状对、种类有说法的（注入缝给坏形状时整条丢弃，绝不拼进一行）。 */
export function normalizeLeadReminderCandidates(candidates) {
  const out = [];
  const seen = new Set();
  for (const candidate of Array.isArray(candidates) ? candidates : []) {
    const id = text(candidate?.id);
    const runId = displayableRunId(candidate?.runId);
    const kind = text(candidate?.kind);
    if (id === null || runId === null || kind === null || KIND_WORDS[kind] === undefined) continue;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      runId,
      kind,
      since: typeof candidate?.since === "string" ? candidate.since : null,
    });
  }
  return out.sort(compareLeadAttentionCandidates);
}

/**
 * 一行提醒（给 CLI 与工厂共用）。只列前 LEAD_REMINDER_ITEM_MAX 件；整行超过
 * LEAD_REMINDER_LINE_MAX_BYTES 就少列一件、把剩下的算进"另有 N 件"；一件都放不下 → null。
 * 排序与候选取数同一份（交付类在前、失败在后，同类从老到新）；"最老 N 天"按全部候选里
 * 最老的那件算。
 *
 * @param {{candidates: object[], now?: number}} input
 * @returns {{text: string, ids: string[]} | null} ids 是这一行**统计到的全部候选** id
 *   （列出的 + "另有 N 件"里的）——调用方据此记账，一行附上后这一批不会再分多次冒出来。
 */
export function buildLeadReminderLine({ candidates, now = Date.now() } = {}) {
  const list = normalizeLeadReminderCandidates(candidates).filter((candidate) => {
    // 统一 60 分钟门槛（与 leadAttentionCandidates 同一条）：since 读不出或不满 60 分钟的
    // 这一轮不进提醒（看板照旧显示）。注入缝绕过取数时这里也兜住。
    const ms = msOf(candidate.since);
    return ms !== null && now - ms >= OWNER_ATTENTION_DECIDE_AFTER_MS;
  });
  if (list.length === 0) return null;
  let oldestMs = null;
  for (const candidate of list) {
    const ms = msOf(candidate.since);
    if (ms !== null && (oldestMs === null || ms < oldestMs)) oldestMs = ms;
  }
  const days = openFailureAgeDays(now, oldestMs);
  const head = `本项目有 ${list.length} 件事等 Lead 收口（超过 ${THRESHOLD_MINUTES} 分钟${days === null ? "" : `，最老 ${days} 天`}）：`;
  const maxShown = Math.min(list.length, LEAD_REMINDER_ITEM_MAX);
  const allIds = list.map((candidate) => candidate.id);
  for (let shownCount = maxShown; shownCount >= 0; shownCount -= 1) {
    const items = list.slice(0, shownCount).map((candidate) => `${candidate.runId} ${KIND_WORDS[candidate.kind]}`);
    const omitted = list.length - shownCount;
    const line = `${head}${items.length > 0 ? `${items.join("；")}。` : ""}`
      + `${omitted > 0 ? `另有 ${omitted} 件。` : ""}${TAIL}`;
    if (Buffer.byteLength(line, "utf8") <= LEAD_REMINDER_LINE_MAX_BYTES) {
      return { text: line, ids: allIds };
    }
  }
  return null;
}

/**
 * 常驻服务持有的一份提醒工厂（进程内状态，不写文件）。
 *
 * @param {object} input
 * @param {(root: string) => Promise<{attention?: object[], complete?: boolean}|null>} input.listFn —
 *   项目根 → 第 2 步的取数结果（createProjectOpenFailures().list(root) 或同一个注入缝）；异步。
 * @param {Function} [input.nowFn=Date.now] — 注入时钟（缓存时长与年龄共用）。
 * @param {Function} [input.workerContextFn] — worker 上下文判定注入缝（缺省 nestedDispatchContext）。
 * @returns {{
 *   take: (root: string) => {text: string, ids: string[]} | null,
 *   markShown: (ids: string[]) => void
 * }} take 只读缓存（缺失/过期发起后台刷新并返回 null；读不全的一轮也返回 null）；
 *   ids 是这一行统计到的全部候选（列出的 + "另有 N 件"里的）；markShown 在行真正附到
 *   回执之后调用（整批一次记账）。
 */
export function createLeadReminder({ listFn, nowFn = Date.now, workerContextFn } = {}) {
  if (typeof listFn !== "function") {
    throw new Error("createLeadReminder: listFn is required");
  }
  // 缓存按**规范化的根**存（不学 root → slug 映射：路径换成另一个项目的链接工作树时，
  // 学到的映射会把旧项目的事项附给新项目）。两个根指向同一项目时各刷一次也行——
  // "只提一次"由全局的事项 id 集合保证。
  const cache = new Map();
  /** 在途刷新（同一根同时只有一个）。 */
  const inFlight = new Set();
  /** 本进程已经提过的候选 id（保留到进程结束——一个进程能见到的事项数有限）。 */
  const shown = new Set();

  const rootKeyOf = (root) => root.replace(/\\/g, "/").replace(/\/+$/, "");

  function inWorkerContext() {
    try {
      const fn = typeof workerContextFn === "function" ? workerContextFn : nestedDispatchContext;
      return fn() != null;
    } catch {
      return true; // 判断出错：按 worker 处理（一律不提醒）
    }
  }

  function startRefresh(key, root) {
    if (inFlight.has(key)) return;
    inFlight.add(key);
    // 取数整个丢到下一轮事件循环：listFn 自己可能先做同步 I/O（项目身份、桶索引），
    // 那一段绝不能在回执路径上跑——take 必须同步返回 null。
    setImmediate(() => {
      let pending;
      try {
        pending = Promise.resolve(listFn(root));
      } catch {
        inFlight.delete(key); // 同步抛错：这一轮只当没有；下次取数再刷
        return;
      }
      pending.then((listed) => {
        cache.set(key, {
          fetchedAtMs: nowFn(),
          candidates: normalizeLeadReminderCandidates(listed?.attention),
          // 读不全的一轮：take 直接返回 null（不附、不记账），等读全的一轮再提。
          complete: listed?.complete !== false,
        });
      }, () => {
        // 读不出：不更新缓存（保持冷，下一次取数再刷）；这一轮照旧不提醒。
      }).catch(() => {
        // 记账/裁剪的意外错误同样只丢这一轮提醒。
      }).finally(() => inFlight.delete(key));
    });
  }

  function take(root) {
    try {
      if (inWorkerContext()) return null;
      if (typeof root !== "string" || root.length === 0) return null;
      const key = rootKeyOf(root);
      const now = nowFn();
      const entry = cache.get(key);
      if (entry === undefined || now - entry.fetchedAtMs >= LEAD_REMINDER_CACHE_TTL_MS) {
        startRefresh(key, root);
        return null; // 冷/过期缓存：后台刷新，这一次零额外延迟
      }
      const fresh = entry.candidates.filter((candidate) => !shown.has(candidate.id));
      if (fresh.length === 0) return null;
      if (entry.complete === false) return null; // 读不全：不附、不记账，下一轮读全再说
      return buildLeadReminderLine({ candidates: fresh, now });
    } catch {
      return null; // 提醒永不影响回执
    }
  }

  function markShown(ids) {
    for (const id of Array.isArray(ids) ? ids : []) {
      if (typeof id === "string" && id.length > 0) shown.add(id);
    }
  }

  return { take, markShown };
}
