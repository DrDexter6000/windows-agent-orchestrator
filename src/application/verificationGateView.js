// 交付验证停在 pending 时并入的验证闸租约快照。CLI `runs delivery`、MCP
// `run_delivery`、CLI `runs wait --until-settled` 的排队事实与 Owner 看板的
// "验证排队中"共用这一份（TD-267；第 255 批）。
import { readFile } from "node:fs/promises";
import { createVerificationGate, DELIVERY_VERIFICATION_WAIT_OWNERS, KNOWN_GATE_LEASE_OWNERS, STALE_MS, isLiveLeaseHolder } from "../verificationGate.js";
import { isValidRunId } from "../delivery.js";
import { verificationWaiterMarkerPath } from "../machineGatePaths.js";
import { gatherDeliveryView } from "./runDelivery.js";

/**
 * 租约可被任何本机进程写：持有者身份是不可信输入。owner 只保留闸模块登记的闭集原串，
 * 其余折成 "other"；runId 只保留合法运行 id；agentId 是自填值，只有它本身是合法运行 id
 * 形状时才带（形状合法但自填的串同样省略）；host-command 例外允许安全可执行文件名。
 * 可选字符串超过 MCP 字段上限（200）时省略该值——不能让一个超长自填值
 * 把整段 verificationGate 顶掉；其余持闸事实照常保留。
 * 绝不回显任意串（路径、命令行、注入文本）。
 */
const GATE_HOLDER_OPTIONAL_STRING_MAX = 200;
function holderOwnerKind(owner) {
  return typeof owner === "string" && KNOWN_GATE_LEASE_OWNERS.includes(owner) ? owner : "other";
}
const boundedOptionalString = (value) => (typeof value === "string" && value.length <= GATE_HOLDER_OPTIONAL_STRING_MAX ? value : null);
const HOST_COMMAND_AGENT_ID = /^[A-Za-z0-9._-]{1,128}$/;

/**
 * 2026-10-12 消费者侧反馈：交付验证停在 pending 时，runs delivery 只显示 pending——
 * Lead 要另跑 runs gate 才知道闸被谁占着（当日一条运行等了约 11 分钟）。pending
 * 且尚未裁决时并入验证闸**租约事实**的只读快照：与 runs gate 同一个 status()
 * 查询，绝不认领、绝不释放；查询失败则整段省略（显示面附加信息，fail-open）。
 *
 * 只报租约事实，不推断执行状态（会审 sol 席）：租约可能陈旧（附心跳年龄让 Lead
 * 自己判断）；"别人持有"不能证明本 run 正在排队（验证也可能已中断，或 fail-open
 * 无闸运行）；"无租约"不能证明验证尚未开始。措辞因此只说持有情况。
 *
 * 第 255 批续修：持有者字段只给已知类别或合法运行 id（异常串折成 "other"，
 * 与 CLI 一致）；过期/挂死租约**仍按持有事实报告**（心跳年龄如实暴露），是否算
 * "有效持有"由 `isLiveLeaseHolder` 另判（排队事实与看板用）。
 *
 * @param {object} view — getRunDelivery / getRunDeliveryReadiness 的结果
 * @param {string} runId
 * @param {{createGate?: () => {status: () => Promise<object>}}} [deps] — 测试注入缝
 * @returns {Promise<{lease: "held_by_this_run"|"held_by_other"|"free"|"corrupt", holder?: object}|null>}
 */
export async function describePendingVerificationGate(view, runId, {
  createGate = () => createVerificationGate({ identity: { owner: "delivery-view" } }),
} = {}) {
  if (!isPendingVerificationDelivery(view)) return null;
  const read = await readVerificationLease(createGate);
  if (read.kind === "unreadable") return null; // 读文件失败：整段省略（原 catch 口径）
  if (read.kind === "corrupt") return { lease: "corrupt" };
  const lease = read.lease;
  if (lease.free) return { lease: "free" };
  const h = lease.holder ?? {};
  const holder = { owner: holderOwnerKind(h.owner) };
  const holderRunId = boundedOptionalString(h.runId);
  if (holderRunId !== null && isValidRunId(holderRunId)) holder.runId = holderRunId;
  const agentId = boundedOptionalString(h.agentId);
  const displayableAgentId = h.owner === "host-command" ? HOST_COMMAND_AGENT_ID.test(agentId ?? "") : isValidRunId(agentId);
  if (agentId !== null && displayableAgentId) holder.agentId = agentId;
  if (Number.isFinite(h.startedAt)) holder.startedAt = h.startedAt;
  if (Number.isFinite(h.ageMs)) holder.heartbeatAgeMs = h.ageMs;
  return { lease: h.runId === runId ? "held_by_this_run" : "held_by_other", holder };
}

/** 交付已创建、原始验证还没有结果、尚未裁决——runs delivery 的租约报告面认的形状。 */
function isPendingVerificationDelivery(view) {
  if (view?.deliveryAvailable !== true || view.verification?.status !== "pending") return false;
  return view.acceptance?.status !== "accepted" && view.acceptance?.status !== "rejected";
}

/**
 * 等验证的形态（第 255 批续修）：验证还没有结果，或最新复验链还没有结果；已收下 /
 * 已退回的都不算。返回哪个阶段（给调用方的判断用），不等返回 null。
 */
function awaitingVerificationKind(view) {
  if (view?.deliveryAvailable !== true) return null;
  const acceptance = view.acceptance?.status;
  if (acceptance === "accepted" || acceptance === "rejected") return null;
  if (view.verification?.status === "pending") return "verification";
  if (view.reverify?.status === "pending") return "reverify";
  return null;
}

/**
 * 读一次闸租约（只读）并分类：
 *   - `{ kind: "lease", lease }` — 读到了（free / held 形状）；
 *   - `{ kind: "corrupt" }` — 读到了内容，但内容不是合法租约；
 *   - `{ kind: "unreadable" }` — 这一轮没读到（读者抛错 / 畸形状态 / 闸自己报 unreadable）。
 * 排队提示把 corrupt 与 unreadable 都当"这一轮没读到"（与闸对损坏租约的 15 秒宽限口径一致）。
 */
async function readVerificationLease(createGate) {
  const makeGate = typeof createGate === "function"
    ? createGate
    : () => createVerificationGate({ identity: { owner: "delivery-view" } });
  try {
    const lease = await makeGate().status();
    if (lease === null || typeof lease !== "object") return { kind: "unreadable" };
    if (lease.unreadable === true) return { kind: "unreadable" };
    if (lease.corrupt === true) return { kind: "corrupt" };
    return { kind: "lease", lease };
  } catch {
    return { kind: "unreadable" };
  }
}

/**
 * 第 255 批续修 2：本运行"确实在等这把闸"的证据——闸在等待期间按 runId 落的等待者标记。
 * 文件不存在、读不出、内容坏、runId 对不上、owner 不是交付验证/复验、或心跳已过期
 * （等待进程已死）都算"没有证据"；绝不因为一次读取失败就当成"确认排队结束"（调用方保留限频）。
 *
 * 只按心跳年龄（STALE_MS，与租约的陈旧判定同一个值）判活：单次持闸的 MAX_HOLD_MS 上限
 * 管的是**持有者**，等待者等多久都可能合法，不能拿它当等待者的死线。
 *
 * @param {string} runId
 * @param {{now?: number, markerPath?: string|null}} [deps] — markerPath 仅供测试指向临时文件
 * @returns {Promise<boolean>}
 */
export async function readVerificationWaiterFact(runId, { now = Date.now(), markerPath } = {}) {
  const path = markerPath === undefined ? verificationWaiterMarkerPath(runId) : markerPath;
  if (path === null || path === undefined) return false;
  try {
    const marker = JSON.parse(await readFile(path, "utf8"));
    if (marker === null || typeof marker !== "object") return false;
    if (marker.schemaVersion !== 1 || marker.runId !== runId) return false;
    // 分不清是哪项检查在等闸时（缺 owner / 非交付验证 owner）不采信。
    if (typeof marker.owner !== "string" || !DELIVERY_VERIFICATION_WAIT_OWNERS.includes(marker.owner)) return false;
    if (!Number.isFinite(marker.heartbeatAt) || !Number.isFinite(now)) return false;
    // 等待者每 ≤WAIT_LOG_INTERVAL_MS 续一次心跳；心跳陈旧 = 等待进程已不在。
    return now - marker.heartbeatAt < STALE_MS;
  } catch {
    return false;
  }
}

/**
 * 第 255 批：Owner 看板用的闸快照——`{ held, holderRunId }`，查不了时 null。只读，与
 * `runs delivery` 同一个 status() 查询；看板只用它说"验证排队中"，不展示持有者身份。
 * `held` 只在**有效持有**（心跳未陈旧、未到单次持闸上限，闸自己的判定）时为 true；
 * 空闸、损坏租约、过期/挂死租约都折成"没有有效持有"。返回 null 只在读不到时（没观测）——
 * 损坏内容也算没观测（第 255 批续修 2：读失败与损坏都不是可判定的"没排队"）。
 *
 * @param {{createGate?: () => {status: () => Promise<object>}, now?: number}} [deps]
 * @returns {Promise<{held: boolean, holderRunId: string|null}|null>}
 */
export async function readVerificationGateFact({
  createGate,
  now = Date.now(),
} = {}) {
  const read = await readVerificationLease(createGate);
  if (read.kind !== "lease") return null;
  const { lease } = read;
  if (lease.free === true) return { held: false, holderRunId: null };
  const holder = lease.holder ?? null;
  if (holder === null || !isLiveLeaseHolder(holder, now)) return { held: false, holderRunId: null };
  return {
    held: true,
    holderRunId: typeof holder.runId === "string" && holder.runId.length > 0 ? holder.runId : null,
  };
}

// ===== 第 255 批：验证因同机测试闸排队 =====
//
// 消费者侧反馈：别的运行（或 Lead 自己的全量测试）占着全机测试闸时，交付验证静静排队，
// 挂着 `wao runs wait --until-settled` 的主控一个字都收不到。这里只加"排队事实"：
// 读一次闸的租约快照，把持有者折成闭集说法（运行 id、已知进程种类的固定说法——绝不给
// 路径、命令行、pid），排满阈值后说一行；状态不变时节流重发。不推断执行状态，不认领
// 不释放。证据不足（租约过期/挂死、本运行自己占着、已收下/退回、验证已有结果、
// 或没有"本轮在等闸"的等待者标记）时**不说在排队**。

/** 排满多久才值得说一句（2 分钟：短于它的排队不值得打断等待线的安静）。 */
export const VERIFICATION_QUEUE_FIRST_MS = 2 * 60 * 1000;
/** 状态不变时同一句话的重发间隔（10 分钟：够 Lead 知道还在等，又不刷屏）。 */
export const VERIFICATION_QUEUE_REPEAT_MS = 10 * 60 * 1000;

/**
 * 已知持有者种类的固定说法（CLI 排队行用）。只认闸模块登记的 owner 原串；未知身份说
 * "another WAO process"。绝不回显任意 owner 串。
 */
const HOLDER_OWNER_LABELS = Object.freeze({
  "scripts/canonical-test.mjs": "a full test run on this machine",
  "scripts/canonical-test.mjs#observation": "a full test run on this machine",
  "RunManager._verifyDeliveryResult": "another run's delivery verification",
  runVerifyCommit: "another run's delivery verification",
  runDeliveryReverify: "a delivery re-verification",
  runDeliveryRepackage: "a delivery repackage",
  "cli/runs-gate": "another WAO process",
  "host-command": "a host command",
  other: "another WAO process",
});

/**
 * 租约里的持有者 → 一句话（只给运行 id 或已知种类的固定说法）。
 * @param {{runId?: unknown, owner?: unknown}} [holder]
 * @returns {string}
 */
export function verificationHolderLabel(holder) {
  const runId = boundedOptionalString(holder?.runId);
  if (runId !== null && isValidRunId(runId)) return `run ${runId}`;
  const owner = holderOwnerKind(holder?.owner);
  return HOLDER_OWNER_LABELS[owner] ?? HOLDER_OWNER_LABELS.other;
}

/**
 * 一次排队判定（第 255 批续修 2 的四态）：
 *   - `{ kind: "queued", label, heldMs, key }` — 验证（或复验）还没有结果、没有收下/退回，
 *     闸被**别的**持有者**有效**持有，且**有本运行在等闸的证据**（等待者标记）；
 *   - `{ kind: "gate_held", label, heldMs, key }` — 同上，但没有"本轮在等闸"的证据：
 *     只陈述观察到的持闸事实，绝不声称在排队（验证器可能按开关绕过了闸）；
 *   - `{ kind: "not_queued" }` — 确认不在排队（验证已有结果 / 已收下退回 / 闸空着 /
 *     本运行自己占着 / 租约过期或挂死）；
 *   - `{ kind: "unreadable" }` — 这一轮没读到闸（读失败或内容损坏）：没观测，不是"没排队"。
 *
 * @param {object[]|null} events — 等待器手上的那份快照事件
 * @param {string|null} state — 同一份快照上的运行状态
 * @param {string} runId
 * @param {{createGate?: Function, now?: number, readWaiter?: (runId: string, now: number) => Promise<boolean>}} [deps]
 * @returns {Promise<{kind: "queued"|"gate_held", label: string, heldMs: number|null, key: string}|{kind: "not_queued"}|{kind: "unreadable"}>}
 */
export async function describeQueuedVerification(events, state, runId, {
  createGate,
  now = Date.now(),
  readWaiter,
} = {}) {
  const view = gatherDeliveryView(Array.isArray(events) ? events : [], runId, state ?? null);
  if (awaitingVerificationKind(view) === null) return { kind: "not_queued" };
  const read = await readVerificationLease(createGate);
  // 第 255 批续修 2：读文件失败与损坏内容都是"这一轮没读到"（不清限频、不声称任何结论）。
  if (read.kind !== "lease") return { kind: "unreadable" };
  const { lease } = read;
  if (lease.free === true) return { kind: "not_queued" };
  const holder = lease.holder ?? null;
  if (holder === null || holder.runId === runId) return { kind: "not_queued" };
  // 过期 / 挂死的租约不能证明有人在持闸。
  if (!isLiveLeaseHolder(holder, now)) return { kind: "not_queued" };
  const label = verificationHolderLabel(holder);
  const startedAt = holder.startedAt;
  const heldMs = Number.isFinite(startedAt) ? Math.max(0, now - startedAt) : null;
  // 状态键：换了持有者（种类或开始时刻变了）就是新状态——该立刻说一句。
  const key = `${label}|${Number.isFinite(startedAt) ? startedAt : ""}`;
  let evidence = false;
  try {
    evidence = typeof readWaiter === "function"
      ? (await readWaiter(runId, now)) === true
      : await readVerificationWaiterFact(runId, { now });
  } catch {
    evidence = false;
  }
  return { kind: evidence ? "queued" : "gate_held", label, heldMs, key };
}

/**
 * 等待线的闸事实出口：自带 2 分钟首报 / 10 分钟重发节流，持有者状态变化立刻再说一次；
 * 这一轮没读到（读失败/损坏）保留同一租约的上次输出时间（不重复提示），确认排队结束
 * 后计时清零（再次进入从 2 分钟重新算）。有"本轮在等闸"的证据说"排队中"，否则只陈述
 * 持闸事实（两句话共用同一条节流）。一次等待一份实例（每个等待目标各自记账）。
 * 返回的函数给等待器逐轮调用，返回要打印的那一行（不打印时 null）——打印由调用面决定
 * （与既有进度行同一条流）。
 *
 * @param {{runId: string, label?: string, nowFn?: Function, createGate?: Function,
 *   readWaiter?: (runId: string, now: number) => Promise<boolean>,
 *   firstMs?: number, repeatMs?: number}} input
 * @returns {(input: {events: object[]|null, state: string|null}) => Promise<string|null>}
 */
export function createVerificationQueueNote({
  runId,
  label = "runs wait",
  nowFn = Date.now,
  createGate,
  readWaiter,
  firstMs = VERIFICATION_QUEUE_FIRST_MS,
  repeatMs = VERIFICATION_QUEUE_REPEAT_MS,
}) {
  // 排队起点 = 本等待第一次亲眼看到"验证 pending + 闸被别人有效持有"的时刻。不看租约的
  // startedAt 反推（那证明不了本运行排了多久）。
  let queuedSince = null;
  let lastKey = null;
  let lastAt = null;
  return async ({ events, state }) => {
    // 始终把调用面的时钟交给判定（不是只在注入 createGate 时才传）：与等待器同一个钟，
    // 过期租约的判决与测试注入才一致。
    const at = nowFn();
    let fact;
    try {
      fact = await describeQueuedVerification(events, state, runId, {
        ...(createGate === undefined ? {} : { createGate }),
        ...(readWaiter === undefined ? {} : { readWaiter }),
        now: at,
      });
    } catch {
      fact = { kind: "unreadable" }; // 判定自身出错：这一轮按没读到，等待照常
    }
    if (fact.kind === "unreadable") {
      // 这一轮没读到：保留计时与"同一持有者上次输出"的时间，不重复提示。
      return null;
    }
    if (fact.kind === "not_queued") {
      // 确认不在排队（验证出结果 / 闸空 / 过期租约…）：下次进入从头计时。
      queuedSince = null;
      lastKey = null;
      lastAt = null;
      return null;
    }
    if (queuedSince === null) queuedSince = at;
    if (at - queuedSince < firstMs) return null;
    if (fact.key === lastKey && lastAt !== null && at - lastAt < repeatMs) return null;
    lastKey = fact.key;
    lastAt = at;
    const held = fact.heldMs === null ? "" : ` for ${Math.floor(fact.heldMs / 60000)} min`;
    if (fact.kind === "queued") {
      return `[${label}] verification queued: ${runId} verification is waiting behind the machine verification gate, held by ${fact.label}${held}`;
    }
    // 证据不足：只说观察到的持闸事实（不出现排队/等待字样）。
    return `[${label}] verification gate held: ${runId} verification has no result yet; the machine verification gate is held by ${fact.label}${held}`;
  };
}
