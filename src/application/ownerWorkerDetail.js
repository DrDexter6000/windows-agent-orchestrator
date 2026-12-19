// src/application/ownerWorkerDetail.js
//
// 第 141a 批（决定 0131 §3）：Owner 看板单个 worker 的详情 DTO（GET /api/worker）——侧栏
// 的身份、健康、Run 轴、交付轴、会审轴、交付物与任务书。只读：不追加转录、不写盘、不改
// 状态；也不做语义判断（"这份交付好不好"是 Lead 的事）。
//
// 数据来源（都是既有事实，不另写第二份判定）：
//   - 读模型快照里该运行的行（run）与整份快照（会审组）：身份、活性、阶段、交付摘要、
//     失败、谱系、被取代。时间相关的结论（已运行时长、阶段年龄）用发布快照时的同一个 now。
//   - 这一刻读到的转录事件（events）：交付物细节（validateDeliveryFacts 校验过的提交、
//     changedFiles、验证命令与结果）、任务书（第 239 批：这件事谱系里每一轮的最后一条绑定
//     prompt.sent 加上每一轮的在途纠偏，按时间排，见 briefBlock）、调研答复
//     （最后一条助手消息，与会审席取 Q1 同一个 extractFinalAssistantText）、失败诊断
//     （diagnoseFailure）与隔离违规事件。
//   - 交付对象的证明与逐文件增删行：调用方注入的 proveDelivery（createDeliveryProver：提交类型、
//     父提交 = 基线、实际变更清单 = changedFiles，通过后给 git diff --numstat 的增删行；只读
//     Git 对象）。
//   - 一次响应只用一代事实：交付轴（提交、验证、收口、裁决）、交付物与产物接口都从请求当刻读到
//     的同一份转录算（liveDeliveryFacts / currentDelivery）；快照只供转录之外的事实（活性、
//     阶段、谱系、被取代、分支是否还在、会审组）。
//
// 边界：
//   - DTO 走白名单：逐个字段挑出来组装，不整包透传任何应用层对象。gatherDeliveryView 的
//     deliveryRef（带工作树路径）与快照里的项目 key 一律不出去；项目只给 slug 与名字。
//   - 所有自由文本（任务书、调研答复、诊断证据、验证命令、不可验证原因）走同一条出口链
//     （safeBody）：exact + 形状脱敏 → 绝对路径折成 `…/末段`（读模型标题已在用的
//     foldAbsolutePaths）→ 清控制字符 → 限长，复用 runActivityProjection 的 headOfRedactedText；
//     脱敏与折路径都在截断之前。标题、副标题、项目名在读模型里同样先 exact 脱敏再截断。
//     文件清单只给通过仓库相对路径判定（isValidRepoRelativePath：非绝对、无 ..、无空段）的
//     路径，其余给 [path_withheld]。唯一的例外是隔离违规事件自己的路径（reportedPath、
//     resolvedPath、escapedAt）：它们本来就是"越界去了哪里"，只放行 diagnosis.js 共用投影
//     处理过的字段（只有越界类原因才有；先脱敏、主目录换成 ~、用户名段守卫、清控制字符与
//     双向格式控制符、最后才限长），这里不再二次加工。TD-402：物理越界带 physicalLanding
//     时它是主显示的越界落点；混合序列里退回工作树内的 resolvedPath 由同一投影按绑定
//     run.started.worktreePath 去掉（`~\...`/`\\?\` 等显示形式先还原成绝对路径），
//     不会和 physical_outside 并排出现。
//   - 每项事实标明出处：source = system_observed（控制面自己观测到的：交付提交、文件清单、
//     增删行、验证命令与结果）或 worker_reported（worker 自己写的：调研答复、会审席的
//     结论）。没有交付物就如实写 none，不按助手的自述补。
//
// 交付物的三种状态（state）：bound（有绑定的 Git 产物，对象读得到且与转录声明对得上；调研
// 答复与会审组有内容也算 bound）、none（尚未观测到交付物）、unavailable（有绑定但对象已不
// 可用：交付事实自相矛盾——含转录声明的提交 / 基线 / 清单与仓库里的实际对象对不上、项目仓库
// 不明、Git 读取失败或对象已被清掉——reason 给闭集原因；转录里的事实仍照给，读不到的只有
// 增删行）。kind 的顺序：会审席 → 生成类（wire kind 仍作 "image"）→ 有绑定的交付事实（写代码）→ 调研角色 → none；
// deliveryRequested 只表示意图（没有交付事实的普通运行是 none）。
//
// 架构契约：不 import src/commands/*、src/mcp/*、MCP SDK 或 zod；只读。

import { createSecretRedactor } from "../secretRedaction.js";
import {
  DIAGNOSIS_CATEGORIES,
  diagnoseFailure,
  isValidDiagnosisCode,
  isolationViolationDetail,
} from "../diagnosis.js";
import { extractCanonicalAgentId, findLatestBound, isGenerationTaskType, projectCorrections, validateDeliveryFacts } from "../transcript.js";
import { boundReportScope } from "../metrics.js";
import { MODEL_REQUEST_BASES, isOwnerOnlyTelemetryEvent } from "../runEvent.js";
import { isCanonicalCommitId, isValidRepoRelativePath, isValidRunId } from "../delivery.js";
import { extractFinalAssistantText, stripConsultSeatContract } from "./consultService.js";
import {
  OWNER_CONSULT_Q1_VALUES,
  OWNER_LIVENESS_VALUES,
  OWNER_STAGE_VALUES,
  OWNER_WORKER_SPEED_WINDOW_MS,
  foldAbsolutePaths,
  liveDeliveryFacts,
  modelRequestsFromScope,
  projectDelivery,
  ratesFromSpeedGroups,
  recentTokensPerSecFromEvents,
} from "./ownerReadModel.js";
import { consultBySeatRun, consultSeatsArrived, isLineageClosed, ownerLaneKey, ownerRunTitles, ownerTaskKey } from "./ownerAttention.js";
import { DELIVERY_VERIFICATION_FAILURE_CODES, DELIVERY_VERIFICATION_STATUSES } from "./runDelivery.js";
import { headOfRedactedText } from "./runActivityProjection.js";
// 生成类运行的产出清单（run.outputs）：生成交付物先读它，没有再退回交付提交的 changedFiles。
import { readRunOutputs } from "../run/runOutputs.js";

/** 调研答复正文的字符上限（UTF-16 码元；截断时给出截在哪里）。 */
export const OWNER_ANSWER_MAX_CHARS = 64 * 1024;
/** 任务书正文的字符上限（同上）。 */
export const OWNER_BRIEF_MAX_CHARS = 64 * 1024;
/** 任务书谱系至多列多少条提示（超出时整条略去最老的几条，`omitted` 照实给数）。 */
export const OWNER_BRIEF_MAX_ENTRIES = 20;
/** 任务书谱系全部正文的字符总上限（超出时整条略去最老的几条，`omittedReason: "bytes"`）。 */
export const OWNER_BRIEF_TOTAL_MAX_CHARS = 256 * 1024;
/** 一次详情请求至多回溯多少轮亲属转录（有界读取；更早的轮次不再读，`complete: false`）。 */
export const OWNER_BRIEF_MAX_ROUNDS = 20;
/** 每条提示的来源闭集（原任务书 / 续修 / 先停再续 / 在途纠偏）。 */
export const OWNER_BRIEF_SOURCES = Object.freeze(["original", "continuation", "stop_then_continue", "correction"]);
/** 文件清单至多列多少项（total 照实给全量）。 */
export const OWNER_FILES_MAX = 500;
/** 生成产出文件（images 与 media）各自至多列多少项。 */
export const OWNER_IMAGES_MAX = 100;
/** 单条路径的字符上限。 */
export const OWNER_PATH_MAX_CHARS = 256;
/** 验证命令的字符上限。 */
export const OWNER_COMMAND_MAX_CHARS = 400;
/** 验证命令至多列多少条（setup 与断言各自）。 */
export const OWNER_COMMANDS_MAX = 50;
/** 诊断证据的条数上限与单条字符上限。 */
export const OWNER_DIAGNOSIS_EVIDENCE_MAX = 10;
export const OWNER_DIAGNOSIS_FACT_MAX_CHARS = 400;
/** 具名不可验证的原因文本的字符上限。 */
export const OWNER_UNAVAILABLE_REASON_MAX_CHARS = 400;
/** 关联会审至多列多少场。 */
export const OWNER_REVIEWS_MAX = 10;
/** 一场会审至多列多少个席位行（总数照实给）。 */
export const OWNER_CONSULT_SEATS_MAX = 20;
/** 席位行里 runId 的长度上限（合法字符之外再限长）。 */
export const OWNER_RUN_ID_MAX_CHARS = 128;
/** 产物接口能取的图片扩展名（与它放行的魔数类型对应：png / jpeg / webp）。 */
export const OWNER_IMAGE_EXTENSIONS = Object.freeze([".png", ".jpg", ".jpeg", ".webp"]);
/** 路径判不清或不在仓库内时的占位。 */
export const OWNER_PATH_WITHHELD = "[path_withheld]";

export const OWNER_DELIVERABLE_KINDS = Object.freeze(["code", "image", "consult", "research", "none"]);
export const OWNER_DELIVERABLE_STATES = Object.freeze(["bound", "none", "unavailable"]);
export const OWNER_DELIVERABLE_UNAVAILABLE_REASONS = Object.freeze([
  "delivery_facts_conflict", "repository_unknown", "git_read_failed",
]);

// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f-\x9f]/;

const text = (value) => (typeof value === "string" ? value : null);
const memberOf = (set, value) => (typeof value === "string" && set.includes(value) ? value : null);
const nonNegativeInt = (value) => (Number.isInteger(value) && value >= 0 ? value : null);
export { OWNER_WORKER_SPEED_WINDOW_MS };

/** 整轮全量 model_request 按 basis 的平均速度；转录事件无样本时回退快照里的 modelRequests。 */
function overallTokensPerSec(scope, run) {
  const fromEvents = ratesFromSpeedGroups(modelRequestsFromScope(scope));
  if (MODEL_REQUEST_BASES.some((basis) => fromEvents[basis] !== null)) return fromEvents;
  return ratesFromSpeedGroups(run.modelRequests);
}

function msOf(value) {
  if (typeof value !== "string") return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : ms;
}

// ===== 当前交付（详情与产物接口共用） =====

/**
 * 这个运行当前绑定的交付：validateDeliveryFacts（运行绑定模式）校验过的 delivery_created
 * 引用。详情的交付物与产物接口都从这里取"当前交付提交"与 changedFiles，所以候选提交换了
 * 以后，旧的提交号 / 序号一律对不上。
 *   - state "none"：没有绑定的交付；
 *   - state "conflict"：交付事实自相矛盾（或校验抛错）——"是哪个提交"没有唯一答案；
 *   - state "bound"：commit / baseCommit 是规范提交号，changedFiles 是引用里的数组原样
 *     （元素是否合法由使用方逐项验）。
 * createdAt 是这份交付的 delivery_created 事件的时间（读不到为 null）——会审是不是在这份交付之后
 * 做的要拿它比。
 *
 * @param {object[]} events
 * @param {string} runId
 * @returns {{state: string, commit: string|null, baseCommit: string|null, changedFiles: unknown[], createdAt: string|null, facts: object|null}}
 */
export function currentDelivery(events, runId) {
  const none = { state: "none", commit: null, baseCommit: null, changedFiles: [], createdAt: null, facts: null };
  let facts;
  try {
    facts = validateDeliveryFacts(events, { expectedRunId: runId, allowVerificationPending: true });
  } catch {
    return { ...none, state: "conflict" };
  }
  if (facts.code === "delivery_malformed") return { ...none, state: "conflict" };
  const ref = facts.createdRef;
  if (ref === null || ref === undefined || typeof ref !== "object") return none;
  if (!isCanonicalCommitId(ref.deliveryCommit) || !isCanonicalCommitId(ref.baseCommit)) return { ...none, state: "conflict" };
  // 校验选中的 created 事件：它的 delivery 就是 createdRef 这个对象。
  const createdEvent = events.find((e) => e !== null && typeof e === "object" && e.type === "run.delivery_created" && e.delivery === ref);
  return {
    state: "bound",
    commit: ref.deliveryCommit,
    baseCommit: ref.baseCommit,
    changedFiles: Array.isArray(ref.changedFiles) ? ref.changedFiles : [],
    createdAt: typeof createdEvent?.ts === "string" ? createdEvent.ts : null,
    facts,
  };
}

// ===== 文本与路径 =====

/**
 * 自由文本的唯一出口链（决定 0131 §3）：精确值 + 形状脱敏 → 绝对路径折成 `…/末段`（读模型标题
 * 已在用的 foldAbsolutePaths）→ 清控制字符 → 限长（取头）。脱敏与折路径都在截断之前作用在
 * 完整文本上。隔离违规的路径字段是已批准的例外，走 diagnosis.js 的共用投影，不经这里。
 *
 * 第 141c 批起导出，给 Owner 活动投影（ownerWorkerActivity.js）复用同一条链；可选的 foldPaths
 * 缺省就是 foldAbsolutePaths——活动投影在它之上再把 CRLF 归一成 LF（同样发生在脱敏之后、
 * 清控制字符之前），其余环节一概不变。
 */
export function safeBody(raw, redactor, maxChars, foldPaths = foldAbsolutePaths) {
  return headOfRedactedText(raw, redactor, maxChars, foldPaths);
}

const safeText = (raw, redactor, maxChars) => safeBody(raw, redactor, maxChars).text;

/** 合法字符且不超长的 runId，否则 null（记录是磁盘上可手改的，runId 不能原样回显）。 */
const safeRunId = (value) => (typeof value === "string" && value.length <= OWNER_RUN_ID_MAX_CHARS && isValidRunId(value) ? value : null);

/** 文件清单里的路径：只给仓库相对路径（无控制字符），其余 [path_withheld]。 */
export function displayPath(raw, redactor) {
  if (typeof raw !== "string" || !isValidRepoRelativePath(raw) || CONTROL_CHAR_RE.test(raw)) return OWNER_PATH_WITHHELD;
  return safeText(raw, redactor, OWNER_PATH_MAX_CHARS);
}

const isImagePath = (raw) => typeof raw === "string"
  && OWNER_IMAGE_EXTENSIONS.some((extension) => raw.toLowerCase().endsWith(extension));

// ===== 谱系轮次与交付轴 =====

/**
 * 续修轮次：沿已证实的父边（parentRunId）往上数；断在快照之外或成环时 complete: false。
 * 第 143a 批起导出：Workers 列表行的轮次标记与侧栏交付轴用同一份口径。
 */
export function continuationRound(run, runsById) {
  let number = 1;
  let complete = true;
  const seen = new Set([run.runId]);
  let cursor = run;
  while (typeof cursor.parentRunId === "string") {
    number += 1; // 声明了父边：至少还有上一轮
    const parent = runsById.get(cursor.parentRunId);
    if (parent === undefined || seen.has(parent.runId)) {
      complete = false;
      break;
    }
    seen.add(parent.runId);
    cursor = parent;
  }
  return { number, complete };
}

/** 一个运行的裁决结果：已裁决给 accepted / rejected；没裁决但被取代给 superseded；其余 null。 */
function decisionResult(row) {
  const status = row?.delivery?.acceptance?.status;
  if (status === "accepted" || status === "rejected") return status;
  return typeof row?.supersededByRunId === "string" ? "superseded" : null;
}

/**
 * 上一轮（父运行）怎么说：已裁决 / 被取代照旧；还没裁决时读交付轴自己（awaitingDecision），
 * 只有它答 true 才是"等主控处理"。谱系关线后交付轴答 false，子运行的轮次链不再说
 * "主控还没处理"；没有交付轴（没请求交付）就什么都说不出来（null）。
 */
function parentDecisionOf(parent) {
  const decided = decisionResult(parent);
  if (decided !== null) return decided;
  if (parent.delivery === null || parent.delivery === undefined) return null;
  return awaitingDecision(parent) === true ? "pending" : null;
}

/**
 * 是否在等 Lead 裁决：交付已收口（delivery_settled）、裁决仍 pending、没被取代 → true；
 * 已裁决或已被取代 → false；裁决状态读不到、"是否被取代"没能判定、收口判不出（undeterminable）
 * → null（不替它们下结论）；还没收口 → false。
 *
 * 第 262 批：运行所在谱系已关线 → false，不再等裁决。这条结论排在交付的各道"判不出"之前：收口判不出、是否被取代
 * 判不出，都不影响"这条线已经结束"。判定与 ownerAttention 的事项是同一份（isLineageClosed）。
 */
export function awaitingDecision(run) {
  const delivery = run.delivery;
  if (isLineageClosed(run)) return false;
  const settlement = delivery.settlement;
  if (settlement?.status === "undeterminable") return null;
  if (settlement?.status !== "settled" || settlement?.reason !== "delivery_settled") return false;
  const status = delivery.acceptance?.status ?? null;
  if (status === "accepted" || status === "rejected") return false;
  if (typeof run.supersededByRunId === "string") return false;
  if (status !== "pending" || run.supersessionUndeterminable === true) return null;
  return true;
}

function deliveryAxis(run, runsById) {
  const delivery = run.delivery;
  if (delivery === null || delivery === undefined) return null;
  const round = continuationRound(run, runsById);
  const parent = typeof run.parentRunId === "string" ? runsById.get(run.parentRunId) : undefined;
  const parentDecision = parent === undefined ? null : parentDecisionOf(parent);
  return {
    commit: text(delivery.commit),
    verification: delivery.verification === null || delivery.verification === undefined
      ? null
      : {
        status: text(delivery.verification.status),
        reverify: { status: text(delivery.verification.reverify?.status), reason: text(delivery.verification.reverify?.reason) },
      },
    settlement: { status: text(delivery.settlement?.status), reason: text(delivery.settlement?.reason) },
    settledAt: text(delivery.settledAt),
    awaitingDecision: awaitingDecision(run),
    // 第 255 批：看板要的两件事——"是否被后续轮取代"判不出（awaitingDecision 的 null 混了
    // 好几种原因，这里给单独的布尔），以及交付验证是不是正卡在同机测试闸后面。
    // 续修 2：再加一个纯转录事实"验证/复验还没有结果、也没裁决"（看板说"验证待结果"）。
    supersessionUndeterminable: run.supersessionUndeterminable === true,
    verificationQueued: delivery.verificationQueued === true,
    verificationPending: delivery.verificationPending === true,
    decision: {
      result: decisionResult(run),
      decidedAt: text(delivery.acceptance?.decidedAt),
      supersededByRunId: text(run.supersededByRunId),
    },
    ambiguous: delivery.ambiguous === true,
    packagingFailure: text(delivery.packagingFailure),
    isolationFailure: delivery.isolationFailure === null || delivery.isolationFailure === undefined
      ? null
      : { code: text(delivery.isolationFailure.code), reason: text(delivery.isolationFailure.reason) },
    branchPresent: typeof delivery.branchPresent === "boolean" ? delivery.branchPresent : null,
    round: {
      number: round.number,
      complete: round.complete,
      rootRunId: text(run.lineageRootRunId),
      continuesRunId: text(run.parentRunId),
      continuesDecision: parentDecision,
    },
  };
}

// ===== 会审 =====

const hasSeat = (consult, runId) => Array.isArray(consult?.seats) && consult.seats.some((seat) => seat?.runId === runId);

const repliedOf = (seat) => (typeof seat?.replied === "boolean" ? seat.replied : null);

function seatRow(seat, runsById) {
  const runId = safeRunId(seat?.runId);
  const seatRun = runId === null ? undefined : runsById.get(runId);
  return {
    laneKey: (seatRun === undefined ? null : ownerLaneKey(seatRun)) ?? text(seat?.agentId),
    agentId: text(seat?.agentId),
    runId,
    runState: text(seat?.runState),
    q1: memberOf(OWNER_CONSULT_Q1_VALUES, seat?.q1),
    replied: repliedOf(seat),
    source: "worker_reported",
  };
}

/**
 * 一场会审的席位行与结论口径：
 *   - verdictsDiffer：给了有效 Q1 的席位里有两个以上**不同**的值；
 *   - anyFixFirst：任一席是 FIX_FIRST。
 *   两项分开给：Attention 的 consult_split 是"不同 或 任一 FIX_FIRST"，全员 FIX_FIRST 时前者为
 *   否、后者为是，详情不能只给一个"分裂"而与它互相矛盾。没声明 Q1 → 两项都是 null。
 *   结论口径按**全部**席位算；席位行至多 OWNER_CONSULT_SEATS_MAX 行（rowsTruncated 如实标明）。
 */
function consultRows(consult, runsById) {
  const seats = Array.isArray(consult.seats) ? consult.seats : [];
  const q1Declared = consult.q1Declared === true;
  const verdicts = new Set(seats.map((seat) => memberOf(OWNER_CONSULT_Q1_VALUES, seat?.q1)).filter((q1) => q1 !== null));
  return {
    q1Declared,
    verdictsDiffer: q1Declared ? verdicts.size >= 2 : null,
    anyFixFirst: q1Declared ? verdicts.has("FIX_FIRST") : null,
    rowsTruncated: seats.length > OWNER_CONSULT_SEATS_MAX,
    rows: seats.slice(0, OWNER_CONSULT_SEATS_MAX).map((seat) => seatRow(seat, runsById)),
  };
}

/**
 * 会审轴。几席"已到" = 已到终态**且**收到了答复；席位的运行状态、答复、Q1 各自单列（行里），
 * 不用其中一项代替另一项：完成但没有答复不算已到，失败但有答复算已到。收齐 = 至少一席且全部已到。
 */
function consultAxis(consult, runId) {
  const seats = Array.isArray(consult.seats) ? consult.seats : [];
  const thisSeat = seats.find((seat) => seat?.runId === runId);
  const arrived = consultSeatsArrived(seats);
  return {
    consultId: text(consult.consultId),
    createdAt: text(consult.createdAt),
    reviewedRunId: safeRunId(consult.reviewedRunId),
    thisSeat: { agentId: text(thisSeat?.agentId), runState: text(thisSeat?.runState), replied: repliedOf(thisSeat) },
    seatsTotal: seats.length,
    seatsArrived: arrived,
    complete: seats.length > 0 && arrived === seats.length,
  };
}

// ===== 验证 =====

function resultRow(result) {
  if (result === null || typeof result !== "object") return null;
  return {
    exitCode: Number.isInteger(result.exitCode) ? result.exitCode : null,
    timedOut: result.timedOut === true,
    durationMs: Number.isFinite(result.durationMs) && result.durationMs >= 0 ? Math.round(result.durationMs) : null,
  };
}

function commandRows(commands, results, redactor) {
  if (!Array.isArray(commands)) return [];
  const resultList = Array.isArray(results) ? results : [];
  return commands.slice(0, OWNER_COMMANDS_MAX).map((command, index) => ({
    index,
    command: typeof command === "string" ? safeText(command, redactor, OWNER_COMMAND_MAX_CHARS) : null,
    result: resultRow(resultList.find((result) => result?.index === index)),
  }));
}

const verificationOf = (ref) => (ref !== null && typeof ref === "object" && ref.verification !== null && typeof ref.verification === "object"
  ? ref.verification
  : null);

/**
 * 当前提交的有效验证：状态取校验过的事实。**执行结果与失败信息只取绑定的验证结果事件**（有复验
 * 链就取复验结果）——还在待验证的 created 引用里带的 results 不是结果，没有结果事件时命令只列
 * 声明、结果为 null。具名不可验证（status unavailable）另给脱敏、折路径后的原因文本。
 */
function verificationBlock(delivery, redactor) {
  const facts = delivery.facts;
  const outcome = verificationOf(facts.effectiveRef ?? facts.verificationOutcomeEvent?.delivery ?? null);
  const declared = outcome ?? verificationOf(facts.createdRef) ?? {};
  const status = memberOf(DELIVERY_VERIFICATION_STATUSES, facts.effectiveVerificationStatus);
  const reason = declared.unavailableReason;
  return {
    source: "system_observed",
    boundCommit: delivery.commit,
    status,
    unavailableReason: status === "unavailable" && typeof reason === "string" && reason.length > 0
      ? safeText(reason, redactor, OWNER_UNAVAILABLE_REASON_MAX_CHARS)
      : null,
    commands: commandRows(declared.commands, outcome?.results, redactor),
    setupCommands: commandRows(declared.setupCommands, outcome?.setupResults, redactor),
    failure: status !== "failed" || outcome === null
      ? null
      : {
        code: memberOf(DELIVERY_VERIFICATION_FAILURE_CODES, outcome.failureCode) ?? "unknown",
        phase: outcome.failedPhase === "setup" || outcome.failedPhase === "assertion" ? outcome.failedPhase : null,
        commandIndex: nonNegativeInt(outcome.failedCommandIndex),
      },
  };
}

// ===== 交付物 =====

function filesBlock(delivery, stats, redactor) {
  const files = delivery.changedFiles;
  const items = files.slice(0, OWNER_FILES_MAX).map((raw, index) => {
    const stat = stats !== null && typeof raw === "string" ? stats.get(raw) : undefined;
    return {
      index,
      path: displayPath(raw, redactor),
      added: stat === undefined ? null : stat.added,
      deleted: stat === undefined ? null : stat.deleted,
      binary: stat?.binary === true,
    };
  });
  return { source: "system_observed", total: files.length, truncated: files.length > OWNER_FILES_MAX, items };
}

function imageItems(delivery, redactor) {
  const out = [];
  for (let index = 0; index < delivery.changedFiles.length && out.length < OWNER_IMAGES_MAX; index += 1) {
    const raw = delivery.changedFiles[index];
    if (!isImagePath(raw)) continue;
    const path = displayPath(raw, redactor);
    if (path !== OWNER_PATH_WITHHELD) out.push({ index, path });
  }
  return out;
}

/**
 * 写代码 / 生成类运行的交付物：转录里绑定的交付事实（delivery，请求当刻现算的那一份）+ 仓库证明过之后
 * 的增删行。证明（proveDelivery）每次请求都做：转录只是声明，提交类型、父提交 = 基线、实际变更
 * 清单 = changedFiles 对不上，或对象已被清掉，如实标 unavailable（转录里的事实仍照给，读不到的
 * 只有增删行）。
 */
async function gitDeliverable({ kind, runId, delivery, redactor, repoRoot, proveDelivery, reviews }) {
  const base = { kind, state: "none", reason: null, commit: null, files: null, verification: null };
  if (delivery.state === "none") return { ...base, ...(kind === "image" ? { images: [] } : { reviews }) };
  if (delivery.state === "conflict") {
    return { ...base, state: "unavailable", reason: "delivery_facts_conflict", ...(kind === "image" ? { images: [] } : { reviews }) };
  }
  let state = "bound";
  let reason = null;
  let stats = null;
  if (repoRoot === null || typeof proveDelivery !== "function") {
    state = "unavailable";
    reason = "repository_unknown";
  } else {
    try {
      const proof = await proveDelivery({
        runId, repoRoot, baseCommit: delivery.baseCommit, commit: delivery.commit, changedFiles: delivery.changedFiles,
      });
      if (proof.ok === true) {
        stats = proof.stats;
      } else {
        state = "unavailable";
        reason = proof.reason === "mismatch" ? "delivery_facts_conflict" : "git_read_failed";
      }
    } catch {
      state = "unavailable";
      reason = "git_read_failed";
    }
  }
  return {
    kind,
    state,
    reason,
    commit: { hash: delivery.commit, source: "system_observed" },
    files: filesBlock(delivery, stats, redactor),
    verification: verificationBlock(delivery, redactor),
    ...(kind === "image" ? { images: imageItems(delivery, redactor) } : { reviews }),
  };
}

function outputImageItems(outputs, redactor) {
  return outputs.files
    .filter((file) => file.kind === "image")
    .slice(0, OWNER_IMAGES_MAX)
    .map((file, index) => ({
      index,
      path: safeText(file.originalName.length > 0 ? file.originalName : file.name, redactor, OWNER_PATH_MAX_CHARS),
      output: file.name,
    }));
}

function outputMediaItems(outputs, redactor) {
  return outputs.files
    .filter((file) => file.kind !== "image")
    .slice(0, OWNER_IMAGES_MAX)
    .map((file) => ({
      name: safeText(file.originalName.length > 0 ? file.originalName : file.name, redactor, OWNER_PATH_MAX_CHARS),
      kind: file.kind,
      mime: file.mime,
      bytes: file.bytes,
    }));
}

/**
 * 生成类运行的产出清单交付物（转录里的 run.outputs）：没有提交、没有验证；每张图带 WAO 起的文件名 `output`，
 * 取图接口用它（`/api/artifact?runId=&output=`）；视频/音频只列文件名、类型、大小，不经取图接口取。
 */
function outputsDeliverable(outputs, redactor) {
  const media = outputMediaItems(outputs, redactor);
  return {
    kind: "image",
    state: "bound",
    reason: null,
    commit: null,
    files: null,
    verification: null,
    images: outputImageItems(outputs, redactor),
    ...(media.length > 0 ? { media } : {}),
  };
}

function researchDeliverable(events, run, redactor, env) {
  const full = extractFinalAssistantText(events, { runId: run.runId, env });
  if (full.trim().length === 0) return { kind: "research", state: "none", answer: null };
  const head = safeBody(full, redactor, OWNER_ANSWER_MAX_CHARS);
  return {
    kind: "research",
    state: "bound",
    answer: {
      source: "worker_reported",
      text: head.text,
      truncated: head.truncated,
      keptChars: head.text.length,
      totalChars: head.totalChars,
    },
  };
}

// ===== 任务书 =====

/**
 * 读一个祖先运行的转录：只走调用方注入的读取入口（服务端 = 读模型的 readRunEvents，与当前运行的
 * 转录同一个授权与副本复核），再按 runContinue 读父运行时的同一道信封核对
 * （extractCanonicalAgentId(events, runId)：每条事件都带同一个合法 agentId 且 runId 精确相等）。
 * 读不到、不是数组、信封对不上一律 null——不猜、不从文件名推断内容。
 */
async function readBoundRunEvents(readRunEvents, runId) {
  if (typeof readRunEvents !== "function") return null;
  let events;
  try {
    events = await readRunEvents(runId);
  } catch {
    return null;
  }
  if (!Array.isArray(events) || events.length === 0) return null;
  return extractCanonicalAgentId(events, runId) === "unknown" ? null : events;
}

/**
 * 谱系：先沿已声明的父边（parentRunId）走到根，再从快照里的父子关系（parentRunId）与谱系根
 * 声明（lineageRootRunId）展开**整条谱系**——包括当前打开这一轮之后的子轮次。快照里找不到父行、
 * 成环、某一轮的父链不完整、或超过 OWNER_BRIEF_MAX_ROUNDS 时 `complete: false`；父转录读不出来时
 * 仍列出那一轮（轮次号照给），只是那一轮没有可列出的提示。不扫目录，只用快照。
 *
 * 返回的 rounds 按轮次号（父链深度）从早到晚，每项带 `current`（是不是打开的这一轮）。
 */
async function lineageRounds({ run, runsById, events, readRunEvents }) {
  const runs = runsById instanceof Map ? runsById : new Map();
  let complete = true;
  // ① 根：沿父边往上走（断在快照外 / 成环 → complete: false）。
  const seenUp = new Set();
  let root = run;
  for (;;) {
    seenUp.add(root.runId);
    const parentRunId = typeof root.parentRunId === "string" ? root.parentRunId : null;
    if (parentRunId === null) break;
    const parent = runs.get(parentRunId);
    if (parent === undefined || seenUp.has(parent.runId)) {
      complete = false;
      break;
    }
    root = parent;
  }
  // ② 整条谱系：根 + 父边可达的后代 + 声明同一谱系根（lineageRootRunId = 根）的运行。一次建好
  //    父子表与声明表，再从这里展开；不在快照里的行不认识，不猜。
  const children = new Map();
  const declared = new Map();
  for (const other of runs.values()) {
    if (typeof other.parentRunId === "string") {
      if (!children.has(other.parentRunId)) children.set(other.parentRunId, []);
      children.get(other.parentRunId).push(other);
    }
    const rootId = text(other.lineageRootRunId);
    if (rootId !== null && rootId !== other.runId) {
      if (!declared.has(rootId)) declared.set(rootId, []);
      declared.get(rootId).push(other);
    }
  }
  const members = new Map([[root.runId, root]]);
  const queue = [root];
  while (queue.length > 0) {
    const node = queue.shift();
    for (const child of [...(children.get(node.runId) ?? []), ...(declared.get(node.runId) ?? [])]) {
      if (members.has(child.runId)) continue;
      members.set(child.runId, child);
      queue.push(child);
    }
  }
  // 打开的这一轮一定在（父边断在快照外时，往上走过的行也留着）。
  for (const runId of seenUp) if (runs.has(runId)) members.set(runId, runs.get(runId));
  members.set(run.runId, run);
  let ordered = [...members.values()].map((member) => {
    const info = continuationRound(member, runs);
    if (info.complete === false) complete = false;
    return { member, info };
  });
  // ③ 轮次号从早到晚；同号（断链、兄弟）按开始时刻、runId，保证确定性。
  ordered.sort((a, b) => a.info.number - b.info.number
    || (msOf(a.member.startedAt) ?? Infinity) - (msOf(b.member.startedAt) ?? Infinity)
    || (a.member.runId < b.member.runId ? -1 : a.member.runId > b.member.runId ? 1 : 0));
  if (ordered.length > OWNER_BRIEF_MAX_ROUNDS) {
    // 上限：只读最近这么多轮（最老的略去，与条数上限同向），complete 如实说还有轮次没读到。
    // 第 240f 批：当前打开的这一轮始终留一个位置，其余位置仍给较新的轮次——从最老的那轮打开时，
    // 它不会因为上限而整轮消失（页面至少能标出 current）。
    complete = false;
    const keep = new Set();
    for (const item of ordered) if (item.member.runId === run.runId) keep.add(item);
    for (let index = ordered.length - 1; index >= 0 && keep.size < OWNER_BRIEF_MAX_ROUNDS; index -= 1) keep.add(ordered[index]);
    ordered = ordered.filter((item) => keep.has(item));
  }
  const rounds = [];
  for (const { member } of ordered) {
    const memberEvents = member.runId === run.runId ? events : await readBoundRunEvents(readRunEvents, member.runId);
    if (memberEvents === null) complete = false;
    rounds.push({ run: member, events: memberEvents, current: member.runId === run.runId });
  }
  return { rounds, complete };
}

/** 这一轮是原任务书、续修、还是先停再续：父转录里以该子运行名为键的 run.correction_continued 才算先停再续。 */
function briefSourceOf(roundRun, eventsByRun) {
  const parentRunId = typeof roundRun.parentRunId === "string" ? roundRun.parentRunId : null;
  if (parentRunId === null) return "original";
  const parentEvents = eventsByRun.get(parentRunId);
  const continued = Array.isArray(parentEvents) && parentEvents.some((event) => event !== null && typeof event === "object"
    && event.type === "run.correction_continued" && event.runId === parentRunId && event.childRunId === roundRun.runId);
  return continued ? "stop_then_continue" : "continuation";
}

/** 一条提示的正文出口：与旧 briefBlock 同一条链（safeBody），totalChars/truncated 照实给。 */
function briefTextOf(raw, redactor) {
  if (raw.trim().length === 0) {
    return { present: false, text: "", truncated: false, keptChars: 0, totalChars: 0 };
  }
  const head = safeBody(raw, redactor, OWNER_BRIEF_MAX_CHARS);
  return { present: true, text: head.text, truncated: head.truncated, keptChars: head.text.length, totalChars: head.totalChars };
}

/**
 * 一轮里的在途纠偏：正文落在同一条转录的 run.correction_requested.prompt（runCorrection 排队时写入、
 * 落盘前已脱敏）。projectCorrections 是这条纠偏链的唯一形状校验；只有在它认得的 correctionId 才
 * 进谱系。有正文就给正文；只有 claimed / delivered 等事件、没有 request 正文时如实给一个没有正文的
 * 条目（时间 + correctionId），绝不猜。
 */
function briefCorrectionsOf(roundRun, roundEvents, roundInfo, redactor) {
  const records = projectCorrections(roundEvents, roundRun.runId);
  if (records.size === 0) return [];
  const facts = new Map();
  for (const event of roundEvents) {
    if (event === null || typeof event !== "object" || event.runId !== roundRun.runId) continue;
    const correctionId = event.correctionId;
    if (typeof correctionId !== "string" || !records.has(correctionId)) continue;
    let fact = facts.get(correctionId);
    if (fact === undefined) {
      fact = { at: text(event.ts), seq: Number.isInteger(event.seq) ? event.seq : null, prompt: null };
      facts.set(correctionId, fact);
    }
    if (event.type === "run.correction_requested" && typeof event.prompt === "string") fact.prompt = event.prompt;
  }
  return [...facts.entries()].map(([correctionId, fact]) => ({
    source: "correction",
    round: roundInfo.number,
    roundComplete: roundInfo.complete,
    at: fact.at,
    correctionId,
    // The durable state straight from projectCorrections (the chain's one shape authority):
    // pending | claimed | delivered | delivery_failed | rejected. The UI words it; the DTO never guesses.
    correctionStatus: records.get(correctionId)?.status ?? null,
    ...briefTextOf(fact.prompt ?? "", redactor),
    __ms: msOf(fact.at),
    __seq: fact.seq,
    __order: null,
  }));
}

/**
 * 这件事谱系里的全部提示，按时间从早到晚：
 *   - 每一轮的最后一条绑定 prompt.sent（TD-54 的两条取后一条，与旧 briefBlock 同一读法）；
 *     会审席的固定合同后缀按该轮所在会审记录声明的 fields 精确剥离（stripConsultSeatContract）；
 *   - 每一轮的在途纠偏（见 briefCorrectionsOf）。
 * 来源 / 轮次 / 时间随每条给出；纠偏另带它在纠偏链里的送达状态（correctionStatus：pending |
 * claimed | delivered | delivery_failed | rejected），让看板能说"还没送达 / 没送达"，不让人误以为
 * worker 收到了。条数与总字节有上限：超出时整条略去最老的几条，omitted 与
 * omittedReason 说清楚略掉了几条、按哪条上限；单条正文仍在 OWNER_BRIEF_MAX_CHARS 处截断
 * （truncated / keptChars / totalChars 照旧）。
 */
async function briefBlock({ run, runsById, events, redactor, consults, readRunEvents }) {
  const { rounds, complete } = await lineageRounds({ run, runsById, events, readRunEvents });
  const eventsByRun = new Map(rounds.map((round) => [round.run.runId, round.events]));
  const entries = [];
  let order = 0;
  for (const round of rounds) {
    const roundInfo = continuationRound(round.run, runsById);
    const source = briefSourceOf(round.run, eventsByRun);
    const roundEvents = Array.isArray(round.events) ? round.events : [];
    const seatConsult = consults.find((consult) => hasSeat(consult, round.run.runId)) ?? null;
    const promptEvent = findLatestBound(roundEvents, "prompt.sent", round.run.runId);
    let body = typeof promptEvent?.prompt === "string" ? promptEvent.prompt : "";
    if (seatConsult !== null) body = stripConsultSeatContract(body, seatConsult.declaredFields);
    if (body.trim().length > 0) {
      entries.push({
        source,
        round: roundInfo.number,
        roundComplete: roundInfo.complete,
        // 打开的是哪一轮：整条谱系都列出，当前这一轮单独标出来（第 240b 批）。
        current: round.current === true,
        at: text(promptEvent?.ts),
        correctionId: null,
        correctionStatus: null,
        ...briefTextOf(body, redactor),
        __ms: msOf(promptEvent?.ts),
        __seq: Number.isInteger(promptEvent?.seq) ? promptEvent.seq : null,
        __order: order,
      });
      order += 1;
    }
    for (const correction of briefCorrectionsOf(round.run, roundEvents, roundInfo, redactor)) {
      correction.current = round.current === true;
      correction.__order = order;
      entries.push(correction);
      order += 1;
    }
  }
  // 时间升序；同一时刻按轮次、事件号、谱系顺序（确定性，不靠数组顺序碰巧对）。
  entries.sort((a, b) => (a.__ms ?? Infinity) - (b.__ms ?? Infinity)
    || a.round - b.round
    || (a.__seq ?? Infinity) - (b.__seq ?? Infinity)
    || a.__order - b.__order);
  const total = entries.length;
  // 上限：从最新往回收整条；放不下的最老条目整条略去（不切半条），原因如实给。
  // 第 240f 批：当前打开的这一轮先占位（条数与正文总量都先算它），其余位置仍优先给较新的条目。
  const chosen = new Set();
  let used = 0;
  let omittedReason = null;
  const take = (entry) => {
    if (chosen.size >= OWNER_BRIEF_MAX_ENTRIES) {
      omittedReason ??= "count";
      return false;
    }
    if (used + entry.keptChars > OWNER_BRIEF_TOTAL_MAX_CHARS) {
      omittedReason ??= "bytes";
      return false;
    }
    chosen.add(entry);
    used += entry.keptChars;
    return true;
  };
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    if (entries[index].current !== true) continue;
    if (!take(entries[index])) break;
  }
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    if (entries[index].current === true) continue;
    if (!take(entries[index])) break;
  }
  const kept = entries.filter((entry) => chosen.has(entry));
  const omitted = total - kept.length;
  return {
    state: kept.length > 0 ? "present" : "missing",
    entries: kept.map(({ __ms, __seq, __order, ...entry }) => entry),
    total,
    omitted,
    omittedReason: omitted > 0 ? (omittedReason ?? "count") : null,
    complete,
  };
}

// ===== 失败诊断 =====

/**
 * 隔离违规事件的展示字段：已批准的例外（它们本来就是"越界去了哪里"，不折成末段）。字段来自
 * isolationViolationDetail（src/diagnosis.js，看板与 MCP run_diagnose 共用的唯一读侧投影）：
 * 只有越界类原因才有 destination 与路径，路径已按写入侧同一条显示规则先脱敏（服务端的 env 精确值与
 * 形状）、主目录换成 ~、用户名段守卫、清控制字符与双向格式控制符、最后才限长。这里只把缺席的键补成
 * null，DTO 形状固定；不再二次加工。
 */
export function isolationBlock(fields) {
  if (fields === null || fields === undefined) return null;
  return {
    reason: fields.reason ?? null,
    destination: fields.destination ?? null,
    reportedPath: fields.reportedPath ?? null,
    resolvedPath: fields.resolvedPath ?? null,
    physicalLanding: fields.physicalLanding ?? null,
    escapedAt: fields.escapedAt ?? null,
  };
}

/** 失败时的诊断：类别与码取闭集，证据文本先脱敏、折路径再限长；workdir_escape 另附隔离违规事件的展示字段。 */
function failureBlock(run, events, redactor, env) {
  if (run.failure === null || run.failure === undefined) return null;
  let diagnosis;
  try {
    diagnosis = diagnoseFailure(events, run.runId);
  } catch {
    diagnosis = { category: run.failure.category, code: run.failure.code, evidence: [] };
  }
  const category = memberOf(DIAGNOSIS_CATEGORIES, diagnosis.category);
  const evidence = (Array.isArray(diagnosis.evidence) ? diagnosis.evidence : [])
    .slice(0, OWNER_DIAGNOSIS_EVIDENCE_MAX)
    .map((entry) => ({
      eventType: safeText(text(entry?.eventType) ?? "", redactor, 64),
      fact: safeText(text(entry?.fact) ?? "", redactor, OWNER_DIAGNOSIS_FACT_MAX_CHARS),
    }));
  return {
    category,
    code: category !== null && isValidDiagnosisCode(category, diagnosis.code) ? diagnosis.code : null,
    evidence,
    isolation: category === "workdir_escape" ? isolationBlock(isolationViolationDetail(events, run.runId, { env })) : null,
  };
}

// ===== 最近动静（第 240e 批） =====

/** 转录里最后一条带可读 ts 的事件的时刻（epoch ms；第 312 批跳过 model_request；读不到就是 null）。 */
function lastEventMs(events) {
  if (!Array.isArray(events)) return null;
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event?.type === "run.event" && isOwnerOnlyTelemetryEvent(event)) continue;
    const ms = msOf(event?.ts);
    if (ms !== null) return ms;
  }
  return null;
}

/**
 * "最近动静"的时刻（epoch ms）：只认事件时刻——读取时刻、文件 mtime 与"现在"都不是依据。
 *   - 活着的运行：最后一次实质动作（run.lastEffectAt；从没有过就是 null，页面不写这一项）；
 *   - 已结束的运行：它最后一条事件的时间（转录里最后一条可读 ts 的事件；转录里读不到就用它的
 *     终态时刻——那也是终态事件自己的时间），且绝不晚于终态时刻。
 * 都读不到 → null。与 lastEffectAt 分开：后者仍是"实质动作"的老口径（列表的 ran 判定读它）。
 */
function lastActiveMs(run, events) {
  const terminalMs = msOf(run?.terminalAt);
  if (run?.terminal !== true) return msOf(run?.lastEffectAt);
  const base = lastEventMs(events) ?? msOf(run?.lastEffectAt) ?? terminalMs;
  if (base === null) return null;
  return terminalMs === null ? base : Math.min(base, terminalMs);
}

const isoOf = (ms) => (ms === null ? null : new Date(ms).toISOString());

// ===== 装配 =====

/**
 * 这个运行在快照里"绑定了事件号"的事实（第 143b 批修正二），作为 Copy ref 的 runId#seq。
 * 这些都是快照里已有的绑定事实，所以事项移出 Attention 的 24 小时窗口以后仍能给出同一个引用。
 *
 * 取与 Attention 证据同样的落点，而不是简单取最大：失败 / 超时取终态事件（有额度观测时取较晚的观测，
 * 与事项的"同一运行多条证据取最大"一致）；其余按当前事实的落点——Lead 裁决 → 交付收口 → 额度观测 →
 * 最后实质进展 → 终态。一个都没有（旧档没有事件号 / 没有这类事实）就是 null，前端回退到裸 run 号，
 * 不编造。
 */
function boundRefSeq(run) {
  const valid = (value) => Number.isInteger(value) && value >= 1;
  if (run?.state === "failed" || run?.state === "timed_out") {
    // A failed run has a failed item (its terminal event) and possibly a capacity item (the observation);
    // the attention evidence of the same run takes the greater of the two.
    const values = [run?.terminalSeq, run?.capacity?.observedSeq].filter(valid);
    return values.length === 0 ? null : Math.max(...values);
  }
  // Otherwise the anchor of the fact in force, in the same order the attention items use it.
  const candidates = [
    run?.delivery?.acceptance?.decidedSeq,
    run?.delivery?.settledSeq,
    run?.capacity?.observedSeq,
    run?.quietSinceSeq,
    run?.terminalSeq,
  ];
  for (const value of candidates) if (valid(value)) return value;
  return null;
}

/** 第 331b 批：快照行上的 worker 提问事实按白名单投影到详情 DTO（没有就是 null）。 */
function workerQuestionBlock(question) {
  if (question === null || question === undefined || typeof question !== "object") return null;
  return {
    kind: text(question.kind),
    answeredByRunId: text(question.answeredByRunId),
    answeredAt: text(question.answeredAt),
  };
}

/**
 * 单个 worker 的详情 DTO。
 *
 * @param {object} input
 * @param {object} input.run — 快照里该运行的行（availability 必须是 ok）
 * @param {object} input.snapshot — 同一份发布的快照（会审组）
 * @param {Map<string, object>} input.runsById — 快照里的运行（按 runId）
 * @param {object[]} input.events — 这一刻读到的该运行的转录事件
 * @param {number} input.now — 发布快照时的 now（epoch ms）
 * @param {object} [input.env] — 脱敏用的环境（缺省 process.env）
 * @param {string|null} [input.repoRoot] — 项目仓库根（服务端持有，不进 DTO）
 * @param {Function|null} [input.proveDelivery] — ({ runId, repoRoot, baseCommit, commit, changedFiles }) →
 *   Promise<{ok: true, stats: Map}|{ok: false, reason}>（createDeliveryProver 的结果）
 * @param {Function|null} [input.readRunEvents] — (runId) => Promise<object[]|null>：读祖先运行转录的
 *   唯一入口（服务端注入读模型的 readRunEvents）；缺省时只给当前运行的提示，谱系标 complete:false
 * @returns {Promise<object>}
 */
export async function projectWorkerDetail({
  run, snapshot, runsById, events, now, env, repoRoot = null, proveDelivery = null, readRunEvents = null,
}) {
  const redactor = createSecretRedactor(env ?? process.env);
  const consults = Array.isArray(snapshot?.consults) ? snapshot.consults : [];
  const seatOf = consults.find((consult) => hasSeat(consult, run.runId)) ?? null;
  // 第 335 批：会审席位表与 Workers 行同一份派生——续接席借首轮标题（ownerRunTitles）两边同解。
  const seatByRun = consultBySeatRun(snapshot);
  // 一次响应只用一代事实：当前交付只在请求当刻的转录上算这一次，交付物、交付轴与"会审是不是在
  // 这份交付之后"都从它出（产物接口也用同一个 currentDelivery）。
  const delivery = currentDelivery(events, run.runId);
  const createdMs = msOf(delivery.createdAt);
  const reviews = consults
    .filter((consult) => consult.reviewedRunId === run.runId)
    .slice(0, OWNER_REVIEWS_MAX)
    .map((consult) => {
      const consultMs = msOf(consult.createdAt);
      return {
        consultId: text(consult.consultId),
        createdAt: text(consult.createdAt),
        // 这场会审的 createdAt 不早于当前交付的 created 事件时：意见针对的是这份交付；
        // 否则针对的是更早的候选。两个时刻读不出就不下结论（null）。
        afterCurrentDelivery: createdMs === null || consultMs === null ? null : consultMs >= createdMs,
        ...consultRows(consult, runsById),
      };
    });

  // kind 的顺序：会审席 → 生成类（wire kind 仍作 "image"）→ 有绑定的交付事实（写代码）→ 调研角色 → none。deliveryRequested
  // 只表示意图：不能盖过调研类型，也不是历史交付（没有请求标记、但转录里有绑定交付事实）成为
  // 写代码交付物的前提；只有意图、没有交付事实的普通运行是 none（不按意图补一个写代码交付物）。
  let deliverable;
  if (seatOf !== null) {
    deliverable = { kind: "consult", state: "bound", consultId: text(seatOf.consultId), reviewedRunId: safeRunId(seatOf.reviewedRunId), ...consultRows(seatOf, runsById) };
  } else if (isGenerationTaskType(run.taskType)) {
    // 生成类运行：读收口时记下的产出清单（run.outputs）。同时有 Git 交付时保留提交、文件与验证信息，
    // 只有清单里确有图片项时才用它覆盖 images（仅有音视频时保留提交里的图片）；没有交付才单独用产出清单；
    // 没有产出清单才退回交付提交路径。
    const outputs = readRunOutputs(events, run.runId);
    const hasOutputs = outputs !== null && outputs.files.length > 0;
    if (delivery.state !== "none") {
      deliverable = await gitDeliverable({ kind: "image", runId: run.runId, delivery, redactor, repoRoot, proveDelivery, reviews });
      if (hasOutputs) {
        const images = outputImageItems(outputs, redactor);
        const media = outputMediaItems(outputs, redactor);
        deliverable = {
          ...deliverable,
          ...(images.length > 0 ? { images } : {}),
          ...(media.length > 0 ? { media } : {}),
        };
      }
    } else {
      deliverable = hasOutputs
        ? outputsDeliverable(outputs, redactor)
        : await gitDeliverable({ kind: "image", runId: run.runId, delivery, redactor, repoRoot, proveDelivery, reviews });
    }
  } else if (delivery.state !== "none") {
    deliverable = await gitDeliverable({ kind: "code", runId: run.runId, delivery, redactor, repoRoot, proveDelivery, reviews });
  } else if (run.taskType === "research") {
    deliverable = researchDeliverable(events, run, redactor, env);
  } else {
    deliverable = { kind: "none", state: "none" };
  }

  // 交付轴与交付物同一代：交付事实在请求当刻读到的转录上现算（与快照同一个提取），快照里只有
  // 转录之外的事实（分支是否还在）才沿用。这一次读到的转录里没有请求标记、或读不出交付事实 →
  // 交付轴清空（null），**不回退**快照里的旧一代：否则同一响应里交付物是新提交、交付轴还是旧提交。
  const liveFacts = liveDeliveryFacts(events, run.runId);
  // 第 255 批：闸事实（验证在测试闸后排队）是读模型那一轮的机器观测，不在转录里——
  // 现算的交付轴沿用快照里的那一项，但只在**现读的同一份交付仍待验证且没被裁决**时沿用：
  // 验证结果刚写进转录、快照还没刷新时，详情不能拿上一代的排队标记说"验证排队中"。
  const liveAcceptance = liveFacts?.acceptance?.status;
  const liveAwaitingVerification = liveFacts !== null
    && liveAcceptance !== "accepted" && liveAcceptance !== "rejected"
    && (liveFacts.verification?.status === "pending" || liveFacts.verification?.reverify?.status === "pending");
  const snapshotQueued = liveAwaitingVerification ? run.delivery?.verificationQueued : false;
  const axisRun = {
    ...run,
    delivery: liveFacts === null
      ? null
      : {
        ...projectDelivery(run.runId, liveFacts, undefined, null, snapshotQueued),
        branchPresent: run.delivery?.branchPresent ?? null,
      },
  };

  const startedMs = msOf(run.startedAt);
  const terminalMs = msOf(run.terminalAt);
  const stageMs = msOf(run.stageSince);
  let elapsedMs = null;
  if (startedMs !== null) {
    if (run.terminal === true) elapsedMs = terminalMs === null ? null : Math.max(0, terminalMs - startedMs);
    else elapsedMs = Math.max(0, now - startedMs);
  }
  const titles = ownerRunTitles(run, runsById, seatByRun);
  const brief = await briefBlock({ run, runsById, events, redactor, consults, readRunEvents });
  const speedScope = boundReportScope(events, run.runId) ?? (Array.isArray(events) ? events : []);

  return {
    runId: run.runId,
    // The Copy ref's event number: the greatest bound snapshot fact of THIS run (see boundRefSeq). It is
    // independent of the attention item, which may have left the 24-hour window already.
    refSeq: boundRefSeq(run),
    // 第 312 批修订：最近 5 分钟内结束的请求按 basis 分开给生成速度（tokens/s）；没有为 null。
    tokensPerSec: recentTokensPerSecFromEvents(speedScope, now),
    // 第 313 批：整轮全量 model_request 的平均速度（供已结束任务详情切换全程口径）。
    overallTokensPerSec: overallTokensPerSec(speedScope, run),
    identity: {
      title: titles.title,
      subtitle: titles.subtitle,
      taskType: text(run.taskType),
      laneKey: ownerLaneKey(run),
      roleId: text(run.roleId),
      project: run.project === null || run.project === undefined ? null : { slug: text(run.project.slug), name: text(run.project.name) },
      startedAt: text(run.startedAt),
      elapsedMs,
      // 这个运行属于哪件事（与 Workers 行同一个派生）：详情据它列出同一件事的各轮。不透明串，只做相等比较。
      taskKey: ownerTaskKey(run, runsById, snapshot),
    },
    health: {
      liveness: memberOf(OWNER_LIVENESS_VALUES, run.liveness) ?? "unknown",
      // 最近动静（第 240e 批）：事件的时刻（口径见 lastActiveMs）。已结束的运行不晚于终态；读不到是
      // null——页面不写这一项，不拿读取时刻 / 文件 mtime / 现在兜底。
      lastActiveAt: isoOf(lastActiveMs(run, events)),
      lastEffectAt: text(run.lastEffectAt),
      lastVitalAt: text(run.lastVitalAt),
      lastHeartbeatAt: text(run.lastHeartbeatAt),
      lastProcessActiveAt: text(run.lastProcessActiveAt),
      failure: failureBlock(run, events, redactor, env),
    },
    run: {
      state: text(run.state),
      stage: memberOf(OWNER_STAGE_VALUES, run.stage) ?? "stage_unknown",
      stageSince: text(run.stageSince),
      stageAgeMs: run.stage === "starting" && stageMs !== null ? Math.max(0, now - stageMs) : null,
      terminalAt: text(run.terminalAt),
      // 第 331b 批：worker 提问事实（只有终态 worker_question 的运行有；其余 null）。
      workerQuestion: workerQuestionBlock(run.workerQuestion),
    },
    delivery: deliveryAxis(axisRun, runsById),
    consult: seatOf === null ? null : consultAxis(seatOf, run.runId),
    deliverable,
    brief,
  };
}
