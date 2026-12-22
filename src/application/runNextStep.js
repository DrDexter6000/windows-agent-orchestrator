// src/application/runNextStep.js
//
// 决定 0095：`nextStep`——等待族工具没等到收口时的一句固定英文模板，按面渲染
//（MCP 只写 MCP 工具名；CLI 写 CLI 命令、带 runId）。它是新字段，不复用
// run_status 的 leadAdvisory（那是"静默 30 分钟"的含义），也不进只陈述事实的
// semanticNotes。
// 第 136 批唯一的例外：MCP 面的 dispatch_accepted 与 consult_seats_running 在
// 模板末尾补一句 CLI 写法（宿主有后台命令行时一条命令等到收口）——MCP 服务
// 不知道宿主有没有命令行，所以两种写法都给，先 MCP 后 CLI；那句 CLI 命令因此
// 带本次受理的 runId / consultId，是 MCP 面唯一落 id 的地方。
//
// 措辞纪律：只说"signs of life were last observed N min ago" / "no new signs of
// life in the transcript for N min"，不断言 worker 在推进或已停；不出现宿主名；
// 不建议 accept/reject。长度上限引用 LEAD_ADVISORY_WIRE_MAX_LEN（同值 480）。
// b223（TD-366）：模板是静态的，但 CLI 面模板插了调用方自定义的 id（--run-id、
// consultId 入参）——合法的长 id 曾让渲染抛错，已受理/已收口的结果跟着变成报错
//（runs wait <id> --until-settled 收口时退出 1、丢收口结果）。超长且由插入的 id
// 造成时改为降级重渲染（见 LONG_ID_NOTICE）；降不掉（过长 suffix、实现错误）照旧
// 抛错（测试钉住）。
//
// Architectural contract: pure, no I/O, no clock (age 由调用方传入毫秒), no
// src/commands/*, src/mcp/*, MCP SDK, or zod.

import { diagnoseFailure } from "../diagnosis.js";
import {
  VITAL_SIGN_RECENT_SECONDS,
  LEAD_ADVISORY_QUIET_SECONDS,
  LEAD_ADVISORY_WIRE_MAX_LEN,
} from "./runQuietAdvisory.js";

export const NEXT_STEP_MAX_LEN = LEAD_ADVISORY_WIRE_MAX_LEN;

export const NEXT_STEP_SURFACES = Object.freeze(["mcp", "cli"]);

// 情形闭集。等待类五支（wait_*）由 runWaitNextStep 按终态与体征年龄自动选；
// delivery_unsettled 是 run_delivery 带 waitMs 到期未收口；dispatch_accepted
// 是派发/续跑受理了后台运行；settled_line 是 CLI --until-settled 的收口终行
//（按 settlementReason 再分四支；b243：packaging_failed 的失败码是 empty_diff 时
// 那一支给两条路——不需要改就关谱系，本该改却没改就诊断后重派/续修；b246：其余
// 失败收口（isolation_failed、非 empty_diff 的 packaging_failed）在"先诊断"后面
// 同样补上关谱系的出口——不再追这条线就关掉它；b246 续修：no_delivery_requested
// 的终态是 failed 时也说明失败并补同一出口；第 338 批：可续时带上续接命令）；
// verifier_gone 是等待器证明终态等验证的运行
// 已无验证进程（只有 CLI 面）；runner_gone（第 83 批 B）是等待器证明非终态
// 运行已无 runner 进程——出口是 settle/stop、只在 Lead 决定时用（只有 CLI 面）；
// runner_unproven（第 107 批）是等待器证明不了 runner 已不在、以退出码 5 报警
//（静默满 30 分钟 + 未知类拒绝；只有 CLI 面）——先看状态、再干跑 settle 看
// 门事实，停/结算/重挂都归 Lead；consult_seats_running 是 consult 回执还有未
// 到终态的席位（MCP 面与 CLI 面各自渲染）；delivery_continuable（决定 0112）
// 是收口且未采纳的可续交付——MCP run_delivery 带 waitMs 因收口提前返回，与
// CLI --until-settled 的收口终行各自渲染，提示窄缺陷可用 run_continue 续修；
// 该情形在运行以 completed_empty 收口（completedEmpty 入参，b197）时不提示
// 续接同一会话，改说空完成事实与另起派发；
// delivery_superseded（第 120 批）是收口的交付已有被采纳的后代——谱系只裁决
// 最终候选，这里无需再裁决（不再提示 run_delivery review / run_continue）；
// consult_seat（第 254 批）是会审席位父运行被 run_continue 拒绝（not_continuable）
// 时的出口——重开这一席走 consult 的 follows，不是续修。
// continuation_refused（第 265 批）是 run_continue 其它闭集拒绝的统一出口：每句都
// 说清"这是哪类运行（只读 / 交付 / 普通）、为什么续不了、该怎么做"；CLI 与 MCP
// 两个适配面都经 buildContinuationRefusedNextStep 取同一份文案（唯一来源）。
// 第 355 批：diagnosisNextStep 另给内容策略拒绝、上游断连，以及续跑限流且无新
// 提交这三种具名诊断的固定提示；诊断服务与 CLI/MCP 等待面共用（断连与续跑
// 限流的提示按谱系/会审/父交付事实分流）。
export const NEXT_STEP_SITUATIONS = Object.freeze([
  "wait_vital_recent",
  "wait_vital_ageing",
  "wait_vital_quiet",
  "wait_vital_unobservable",
  "wait_terminal",
  "delivery_unsettled",
  "worker_question",
  "dispatch_accepted",
  "settled_line",
  "verifier_gone",
  "runner_gone",
  "runner_unproven",
  "attention",
  "consult_seats_running",
  "delivery_continuable",
  "delivery_superseded",
  "parent_resumed",
  "consult_seat",
  "continuation_refused",
]);

// 第 265 批：run_continue 闭集拒绝里"能给出下一步"的那些（其余是输入/合同问题或
// 已另带具体事实，不加下一步）。这张表就是两个适配面（CLI `runs continue` 与 MCP
// `run_continue`）选择下一步的唯一判据——不各写一份。parent_resumed 与会审席位
// 的 not_continuable 仍走各自既有情形（先于本表判定）。
export const CONTINUATION_REFUSAL_NEXT_STEP_REASONS = Object.freeze([
  "not_continuable",
  "no_provider_session",
  "unsupported_backend",
  "busy",
  "lineage_closed",
  "worker_configuration_changed",
  "role_contract_drift",
  "inputs_unavailable",
  "parent_not_terminal",
  "parent_stop_unverified",
  "read_only_delivery_conflict",
  "worktree_drift",
  "workspace_mismatch",
  "no_delivery",
  "legacy_dispatch_continuable_unsupported",
]);

// 续接父运行的种类（内部事实，不透出 wire）：只读 / 交付 / 普通。文案用它说清
// "这是哪类运行"；未知时用中性说法，不猜。
const CONTINUATION_PARENT_KINDS = Object.freeze(["read_only", "delivery", "ordinary"]);

export const PROVIDER_POLICY_NEXT_STEP = Object.freeze({
  mcp: "上游拒绝了这段内容，换说法不保证能过；可改派别的车道，中途消息可在 `run_activity` 里读。",
  cli: "上游拒绝了这段内容，换说法不保证能过；可改派别的车道，中途消息可在 `wao tail <runId>` 里读。",
});
export const PROVIDER_DISCONNECT_NEXT_STEP = Object.freeze({
  mcp: "上游中途断开，可 `run_continue` 续上同一会话；连续发生就换路线下一格。",
  cli: "上游中途断开，可 `wao runs continue` 续上同一会话；连续发生就换路线下一格。",
});
export const PROVIDER_DISCONNECT_CONSULT_NEXT_STEP = Object.freeze({
  mcp: "上游中途断开，会审席位不能续接同一会话；下一轮会审带 follows 重开这一席（run_consult 的 follows 填原会审 consultId）。",
  cli: "上游中途断开，会审席位不能续接同一会话；下一轮会审带 follows 重开这一席（wao consult run <briefFile> --seats <lane> --follows <consultId>）。",
});
export const PROVIDER_DISCONNECT_NEW_RUN_NEXT_STEP = Object.freeze({
  mcp: "上游中途断开，本运行没有可续接的会话；另派一个新运行，连续发生就换路线下一格。",
  cli: "上游中途断开，本运行没有可续接的会话；用 `wao run` 另派一个新运行，连续发生就换路线下一格。",
});
export const RESUMED_CAPACITY_NEXT_STEP =
  "续跑不能换车道；等额度恢复后再续，或从上一次交付的提交新开一个运行派到别的车道，并在任务书里写明那个提交。";
export const RESUMED_CAPACITY_NO_PARENT_NEXT_STEP =
  "续跑不能换车道；等额度恢复后再续，或新开一个运行派到别的车道。";

// 会审席判据与 runContinue.js 的 consultSeatFact 同口径（本席自己转录里的事实）：
// consult_lineage 复用路由，或 plan_review/delivery_review taskType 且非 retryOf、非续修子轮。
const CONSULT_SEAT_TASK_TYPES_FOR_NEXT_STEP = new Set(["plan_review", "delivery_review"]);

function latestBoundReuseForNextStep(events, runId) {
  let reuse = null;
  for (const event of events) {
    if (event && event.type === "run.session_reuse" && event.runId === runId) reuse = event;
  }
  return reuse;
}

function isConsultSeatForNextStep(events, runId) {
  if (!Array.isArray(events) || typeof runId !== "string") return false;
  const reuse = latestBoundReuseForNextStep(events, runId);
  if (reuse?.mode === "consult_lineage") return true;
  const started = events.find((e) => e && e.type === "run.started" && e.runId === runId);
  if (!started || !CONSULT_SEAT_TASK_TYPES_FOR_NEXT_STEP.has(started.taskType)) return false;
  if (typeof started.retryOf === "string" && started.retryOf.length > 0) return false;
  const submitted = events.find((e) => e && e.type === "run.background_submitted" && e.runId === runId);
  return submitted?.continuation !== true;
}

// 有 run_lineage 续接谱系、未写 continuableOff、未被崩溃重放、谱系未在快照里关闭。
function hasContinuableLineageForNextStep(events, runId) {
  if (!Array.isArray(events) || typeof runId !== "string" || runId.length === 0) return false;
  if (events.some((e) => e && e.type === "run.rerun" && e.runId === runId)) return false;
  if (events.some((e) => e && e.type === "run.background_submitted" && e.runId === runId
    && typeof e.continuableOff === "string" && e.continuableOff.length > 0)) return false;
  const reuse = latestBoundReuseForNextStep(events, runId);
  if (!reuse || reuse.mode !== "run_lineage"
    || (reuse.turn !== "first" && reuse.turn !== "resume")
    || typeof reuse.rootRunId !== "string" || reuse.rootRunId.length === 0
    || (reuse.turn === "first" && reuse.rootRunId !== runId)) {
    return false;
  }
  return !events.some((e) => e && e.type === "run.lineage_closed" && e.runId === reuse.rootRunId);
}

function hasParentDeliveryForNextStep(events, runId) {
  if (!Array.isArray(events)) return false;
  const parentIds = new Set();
  for (const event of events) {
    if (!event || event.runId !== runId) continue;
    if (event.type === "run.background_submitted" && event.continuation === true
      && typeof event.parentRunId === "string" && event.parentRunId.length > 0 && event.parentRunId !== runId) {
      parentIds.add(event.parentRunId);
    }
    if (event.type === "run.session_reuse" && event.mode === "run_lineage" && event.turn === "resume") {
      if (typeof event.priorRunId === "string" && event.priorRunId.length > 0 && event.priorRunId !== runId) {
        parentIds.add(event.priorRunId);
      }
      if (typeof event.rootRunId === "string" && event.rootRunId.length > 0 && event.rootRunId !== runId) {
        parentIds.add(event.rootRunId);
      }
    }
  }
  return events.some((e) => e && e.type === "run.delivery_created"
    && typeof e.runId === "string" && e.runId !== runId
    && (parentIds.size === 0 || parentIds.has(e.runId)));
}

/**
 * 诊断类别的固定下一步。上游断连按事实选：会审席走下一轮会审 follows，有 run_lineage
 * 续接谱系才给续接，其余提示新派。续跑限流只认 run_lineage 的 resume 子运行，且本运行
 * 还没有自己的 delivery_created；首派与已经产生新提交的续跑都不套这句话，且只有
 * 快照里存在父交付时才提"上一次交付的提交"。
 */
export function diagnosisNextStep({ surface, events, runId, category = null } = {}) {
  if (!NEXT_STEP_SURFACES.includes(surface)) {
    throw new Error(`diagnosisNextStep: surface must be "mcp" or "cli", got: ${JSON.stringify(surface)}`);
  }
  const resolved = category ?? diagnoseFailure(events, runId).category;
  if (resolved === "provider_policy") return PROVIDER_POLICY_NEXT_STEP[surface];
  if (resolved === "provider_disconnect") {
    if (isConsultSeatForNextStep(events, runId)) return PROVIDER_DISCONNECT_CONSULT_NEXT_STEP[surface];
    if (hasContinuableLineageForNextStep(events, runId)) return PROVIDER_DISCONNECT_NEXT_STEP[surface];
    return PROVIDER_DISCONNECT_NEW_RUN_NEXT_STEP[surface];
  }
  if (resolved !== "provider_capacity" || !Array.isArray(events)) return null;
  const bound = events.filter((event) => event?.runId === runId);
  const resumed = bound.some((event) => event.type === "run.session_reuse"
    && event.mode === "run_lineage" && event.turn === "resume");
  const hasNewCommit = bound.some((event) => event.type === "run.delivery_created");
  if (!resumed || hasNewCommit) return null;
  return hasParentDeliveryForNextStep(events, runId)
    ? RESUMED_CAPACITY_NEXT_STEP
    : RESUMED_CAPACITY_NO_PARENT_NEXT_STEP;
}

// 第 265 批续修 2：派发时落盘的"没建谱系的原因"（CONTINUABLE_OFF_REASONS 全集，
// 由续接调用方从 run.background_submitted 读出）；不在集合内按未知处理。
const NOT_CONTINUABLE_REASONS = new Set([
  "no_workspace",
  "override",
  "backend_unsupported",
  "session_reuse_unavailable",
  "argv_budget",
  "lineage_slot_unavailable",
]);

function continuationParentKindLabel(kind) {
  if (kind === "read_only") return "read-only run";
  if (kind === "delivery") return "delivery run";
  if (kind === "ordinary") return "non-delivery run";
  return "run";
}

/**
 * 第 265 批：run_continue 拒绝的下一步文案（CLI 与 MCP 共用这一份）。
 * 只陈述"哪类运行、为什么续不了、该怎么做"，不裁决语义、不替 Lead 决定。
 * @param {object} input
 * @param {"mcp"|"cli"} input.surface
 * @param {string} [input.runId] — CLI 面必给（命令里带父 runId）
 * @param {string} input.rejectionReason — CONTINUE_REJECTION_REASONS 成员
 * @param {string|null} [input.parentRunKind] — "read_only"|"delivery"|"ordinary"|null
 * @param {string|null} [input.notContinuableReason] — 只读拒绝的具体原因
 *   （"backend_unsupported"；其余按未知处理）
 * @param {string|null} [input.lineageReuseRoute] — 父运行的会话复用路由
 *   （"lead_workspace"：不是 run 谱系，出路是同一 Lead 会话再派）
 * @returns {string|null} 不属于本表 / 未知原因时 null（调用方不加 nextStep）
 */
export function buildContinuationRefusedNextStep({
  surface, runId = null, rejectionReason, parentRunKind = null,
  notContinuableReason = null, lineageReuseRoute = null,
}) {
  if (!CONTINUATION_REFUSAL_NEXT_STEP_REASONS.includes(rejectionReason)) return null;
  return buildNextStep({
    surface,
    situation: "continuation_refused",
    ...(surface === "cli" ? { runId } : {}),
    rejectionReason,
    parentRunKind,
    notContinuableReason,
    lineageReuseRoute,
  });
}

// 119 续修 3：等待族五支（wait_*）只有 CLI 面渲染——原 MCP run_wait 工具删除后，
// 生产代码没有任何 MCP 调用方（第 164 批起 run_await_result 只在 attention
// 返回时带一条 nextStep；MCP 面从终态到交付收口的一跳仍由 availableDrilldowns
// 承载，见 runDrilldowns.js 的 deliveryWait 条目）。等待器证明三支照旧只有 CLI 面。
const CLI_ONLY_SITUATIONS = Object.freeze([
  "wait_vital_recent",
  "wait_vital_ageing",
  "wait_vital_quiet",
  "wait_vital_unobservable",
  "wait_terminal",
  "verifier_gone",
  "runner_gone",
  "runner_unproven",
]);

/** CLI consult 的 nextStep 在列出 runId 会超限时改用的说法。 */
const CONSULT_RUNNING_FALLBACK = Object.freeze({
  text: "(listed above)",
  json: "(see seats[].runId)",
});

// b223（TD-366）：超长 id 降级——正常长度 id 的输出逐字节不变；超长且由插入的
// id 造成时，把 id 参数换成占位符**结构化重渲染**（重新调一次渲染，不对最终
// 文本做字符串替换——不同 id 可能互为前缀），并在句首加这句固定说明（去哪取
// 真实 id）。说明的长度预算由最长的降级句定：runner_unproven 占位 id 后固定
// 414 字符，480−414=66——说明到 66 字符仍装得下（414+66=480 恰好触顶），67 起
// 才降不掉；本句 63 字符，总长 477。这句的措辞变更必须同步
// test/run-lifecycle/runNextStep.test.js 与 runsWaitUntilSettled.test.js 里的钉死副本。
const LONG_ID_NOTICE = "Long ids appear as <runId>/<consultId>: use this result's ids. ";

// delivery_superseded 单独处理：后代 id（supersededByRunId）在 CLI 收口 JSON 与
// MCP 输出里都没有对应字段，占位 <runId> 又会被误认成当前运行——超长时省略
// 后代 id、改说太长已省略，不给可照抄的命令；句子里没有占位符，不加句首说明。
const SUPERSEDED_LONG_ID_TEXT =
  "Settled. A descendant of this run was already accepted (its runId was too long to show here); no Lead decision is needed here.";

function minutesFromMs(ageMs) {
  return Math.floor(ageMs / 60000);
}

// 提问轮续接被拒的兜底：先看续接回执的具体原因 rejectionReason 与它的 nextStep（busy
// 要等清理/在跑子轮落定后重试，不立刻新派）；只有确认原会话不可续（非 busy）才另派。
const QUESTION_REFUSAL_NEXT_STEP_TAIL =
  "On continuation refusal, follow the refusal's rejectionReason and nextStep; new run with the answer only if not resumable (not busy).";

/** 第 136 批：MCP 面模板末尾的 CLI 写法半句（派发/续修与会审回执共用同一句式）。 */
function backgroundShellClause(command, effect) {
  return ` If your host has a background shell, you can instead run ${command} there; one command ${effect}.`;
}

/**
 * b246：失败收口的第二条路——不再追这条线就关线。命令写法与 b243 的 empty_diff
 * 那一句同款（先空跑看计划，再加 --apply）；谱系根由调用方从同一份快照带来（不在这里
 * 读转录），取不到时退回本运行自己的 id——lineage-close 接受成员 id，自己沿声明根
 * 解析（TD-338）。
 */
function closeLineageClause(lineageRootRunId, runId) {
  return `If you will not pursue this line, close it: wao runs lineage-close --run-id ${lineageRootRunId ?? runId} --reason-file <reason file> (the dry run shows the plan first; add --apply).`;
}

/**
 * 第 136 批续修：MCP 面带 CLI 半句的模板——CLI 半句只在**最终上线的整句**（含
 * 调用方追加在后的一切后缀）不超上限时才加，放不下就不加，MCP 写法与后缀照旧。
 * 合法的长 id 不能让已经受理的结果变成报错（派发已调用、续修已受理、会审记录
 * 已读到）；不改上限、不截断 id。后缀与半句一起在这里算，调用方不再自行拼接。
 * b223：maxLen 由渲染入口传入（超长 id 降级重渲染时按扣掉句首说明后的预算算，
 * 保证"说明 + 降级句"整体不超上限）。
 */
function withCliClauseIfFits(base, clause, suffix, maxLen) {
  const withClause = base + clause + suffix;
  return withClause.length <= maxLen ? withClause : base + suffix;
}

// PowerShell 会解释的字符：空白与 $、反引号、引号（含被 PowerShell 认作引号的弯引号）、
// ; & | ( ) { } @ # , < > 等。值里出现任何一个都不能裸写进可照抄的命令行。
const RUN_DIR_POWERSHELL_SPECIAL_RE =
  /[\s$`'"();&|{}@#,<>\u2018\u2019\u201a\u201b\u201c\u201d\u201e]/;
// PowerShell 单引号串里，ASCII ' 与弯单引号 ‘ ’ ‚ ‛ 都会被当成单引号——每个都写成两个。
const POWERSHELL_SINGLE_QUOTE_RE = /['\u2018\u2019\u201a\u201b]/g;

/**
 * 重挂/等待命令里回显调用方给的 --run-dir 值：值里含空白或任何 PowerShell 特殊
 * 字符（至少 $、反引号、'、"、;、&、|、(、)、{、}、@、#、,、<、> 与弯引号
 * ‘ ’ ‚ ‛ “ ” „）时用单引号括起来——单引号串在 PowerShell 里不展开 $ 与反引号；
 * 字符串里的 ' 与弯单引号各自写成两个。不含这些字符的值保持原样，不加引号（runs
 * wait 多目标的重挂行与续修受理回执的等待命令共用这一条规则）。
 * @param {string} value
 * @returns {string}
 */
export function quoteRunDirFlag(value) {
  if (!RUN_DIR_POWERSHELL_SPECIAL_RE.test(value)) return value;
  return `'${value.replace(POWERSHELL_SINGLE_QUOTE_RE, (ch) => `${ch}${ch}`)}'`;
}

// 回显 --run-dir 时不接受控制字符（C0、DEL、C1）——带进回执会破坏行结构。
const RUN_DIR_CONTROL_CHARS_RE = /[\x00-\x1f\x7f-\x9f]/;

/**
 * 第 137a 批续修 1：CLI 面的等待命令带上调用方给的 --run-dir（照抄才找得到不在
 * 缺省目录里的运行）。实际值含控制字符、或带上它整句就超上限时写占位
 * `--run-dir <DIR>`——受理已经发生，不能因为一个路径太长让回执变成报错。
 * 占位那句仍超限（只剩 runId 本身长到离谱这一种可能）时由 render 的超长降级
 * 接手（b223）：先按占位 id 重渲染，仍降不掉才抛错。
 */
function withRunDirIfFits(command, runDirFlag, suffix, maxLen) {
  // 复核（sol）：--run-dir 放在 --until-settled 之前——句末的句号不粘在路径上
  // （放在最后时照抄会把 "." 收进路径）。整句长度与放在最后时相同。
  const tail = ` --until-settled.${suffix}`;
  if (runDirFlag === null) return `${command}${tail}`;
  const actual = `${command} --run-dir ${quoteRunDirFlag(runDirFlag)}${tail}`;
  if (!RUN_DIR_CONTROL_CHARS_RE.test(runDirFlag) && actual.length <= maxLen) return actual;
  return `${command} --run-dir <DIR>${tail}`;
}

/**
 * 第 137a 批：MCP 有界等待超窗（run_delivery_repackage / run_delivery_reverify
 * 的 pending 回执）末尾补的一句。那两个回执没有 nextStep 字段、原有文字也不设
 * 长度上限；这里只构造**新增的这一句**——自足的下一步：先 MCP 写法（服务进程被
 * 换掉后以相同输入再调一次），后 CLI 写法（宿主有后台命令行时改用那条 CLI 命令：
 * 不受单次调用时限，也不随 MCP 服务重启中断），与 dispatch_accepted 同一句式。
 * 整句连同 CLI 半句超过上限时只留 MCP 写法（runId 很长时就是这样）。
 *
 * @param {string} mcpTool — 再调一次的 MCP 工具名（如 run_delivery_repackage）
 * @param {string} cliCommand — 等价的 CLI 命令（带 runId 与占位参数）
 * @returns {string}
 */
export function buildInterruptedRerunNextStep(mcpTool, cliCommand) {
  return withCliClauseIfFits(
    `If this MCP server is replaced before the outcome lands, the attempt stops: call ${mcpTool} again with the same input to re-run it.`,
    backgroundShellClause(
      cliCommand,
      "re-runs it, free of the per-call timeout and of an MCP server restart",
    ),
    "",
    NEXT_STEP_MAX_LEN,
  );
}

/**
 * 按面渲染一次（b223：maxLen 是内部"放不下就回退"判断用的预算——正常路径传
 * 上限本身；超长 id 降级重渲染时传扣掉句首说明后的预算，保证"说明 + 降级句"
 * 整体不超上限）。只渲染、不设长度守卫——守卫在 render。
 */
function renderOnce(surface, situation, runId, extras, maxLen) {
  const m = minutesFromMs(extras.vitalSignAgeMs ?? 0);
  let text;
  switch (situation) {
    case "parent_resumed":
      text = surface === "cli"
        ? "This run was replayed after a crash, so its session ownership cannot be determined. Dispatch a new run with wao run instead."
        : "This run was replayed after a crash, so its session ownership cannot be determined. Dispatch a new run instead.";
      break;
    case "consult_seat":
      // 第 254 批：会审席位（consult 谱系，或本席任务类型证明的会审归属）的父运行——
      // run_continue 不适用（它不是 run 谱系；拒绝原因仍是 not_continuable）。下一步
      // 只有一个出口：以同一场会审的 follows 重开这一席。会审 id 不在席转录里 →
      // 占位，并说明从那场会审的回执里取（consult show 自己就要 consultId，不能当
      // 反查手段）；不给绝对路径、提示词或会话 id。
      text = surface === "mcp"
        ? "This run is a consult seat, not a delivery lineage, so run_continue cannot resume it. To reopen this seat, call run_consult with follows set to that consult's id (take consultId from that consult's receipt; the <consultId> here is a placeholder). The CLI form is wao consult run <briefFile> --seats <lane> --follows <consultId>."
        : "This run is a consult seat, not a delivery lineage, so runs continue cannot resume it. To reopen this seat: wao consult run <briefFile> --seats <lane> --follows <consultId> (the MCP form is run_consult with follows; take consultId from that consult's receipt).";
      break;
    case "continuation_refused": {
      // 第 265 批：逐原因说清"哪类运行、为什么续不了、该怎么做"。只陈述机械事实，
      // 不裁决语义；CLI 面写 CLI 命令，MCP 面写工具名（必要时给 CLI 写法）。
      const kind = CONTINUATION_PARENT_KINDS.includes(extras.parentRunKind) ? extras.parentRunKind : null;
      const label = continuationParentKindLabel(kind);
      const cliRetry = `wao runs continue ${runId} --prompt-file <FILE>`;
      switch (extras.rejectionReason) {
        case "not_continuable":
          if (extras.lineageReuseRoute === "lead_workspace" && kind === "read_only") {
            // 第 265 批续修 1：MCP 只读派发走 lead_workspace 跨派发复用时，出路是
            // "同一 Lead 会话再派一次自动接上"，不是"新派一单"。
            text = surface === "cli"
              ? "This is a read-only run whose provider session is owned by the Lead-session expert-reuse route (lead_workspace), not a run lineage, so runs continue cannot resume it. In the same MCP Lead session, dispatch this lane/role again with read-only and WAO reconnects the same conversation automatically; from the CLI, dispatch a new run."
              : "This read-only run used the Lead-session expert-reuse route (lead_workspace), not a run lineage, so run_continue cannot resume it. In the same Lead session, dispatch this lane/role again with readOnly:true and WAO reconnects the same conversation automatically (a restarted host starts a new one).";
          } else if (extras.notContinuableReason === "backend_unsupported") {
            // 第 265 批续修 1/2：因后端能力没建谱系的，说这个具体原因，不给通用说法。
            text = kind === "read_only"
              ? (surface === "cli"
                ? `This is a ${label} with no continuable lineage: the lane's backend does not declare provider-session reuse, so WAO could not build one and cannot resume the conversation. Dispatch a new run on a backend that declares supportsSessionReuse: wao run <lane> --read-only --background --prompt-file <FILE>.`
                : "This read-only run has no continuable lineage: the lane's backend does not declare provider-session reuse, so WAO could not build one and cannot resume the conversation. Dispatch a new run on a backend that declares supportsSessionReuse (CLI: wao run <lane> --read-only --background --prompt-file <FILE>).")
              : `This ${label} has no continuable lineage: the lane's backend does not declare provider-session reuse, so WAO could not build one and cannot resume the conversation. Dispatch a new run on a backend that declares supportsSessionReuse.`;
          } else if (extras.notContinuableReason === "session_reuse_unavailable") {
            // 第 265 批续修 2：后端声明可复用、但派发当时建立不了会话（如令牌不可用）。
            text = kind === "read_only"
              ? (surface === "cli"
                ? `This is a ${label} with no continuable lineage: the backend declares provider-session reuse, but this dispatch could not establish a session (for example the lane's token/credential was unavailable), so WAO has no conversation to resume. Fix the lane's credential/environment and dispatch a new run: wao run <lane> --read-only --background --prompt-file <FILE>.`
                : "This read-only run has no continuable lineage: the backend declares provider-session reuse, but this dispatch could not establish a session (for example the lane's token/credential was unavailable), so WAO has no conversation to resume. Fix the lane's credential/environment and dispatch a new run (CLI: wao run <lane> --read-only --background --prompt-file <FILE>).")
              : `This ${label} has no continuable lineage: this dispatch could not establish provider-session reuse (for example the lane's token/credential was unavailable), so WAO has no conversation to resume. Fix the lane's credential/environment and dispatch a new run.`;
          } else if (extras.notContinuableReason === "no_workspace") {
            text = `This ${label} has no continuable lineage: it was dispatched without a bound workspace (Git top-level) cwd, so WAO could not build one and cannot resume. Dispatch a new run bound to the project workspace${kind === "read_only" ? ": wao run <lane> --read-only --background --cwd <project> --prompt-file <FILE>" : "."}`;
          } else if (extras.notContinuableReason === "override") {
            text = `This ${label} has no continuable lineage: it was dispatched with model/reasoning overrides, which turn provider-session reuse off, so WAO could not build one and cannot resume. Dispatch a new run without overrides${kind === "read_only" ? ": wao run <lane> --read-only --background --prompt-file <FILE>" : "."}`;
          } else if (extras.notContinuableReason === "argv_budget") {
            text = `This ${label} has no continuable lineage: the provider-session reuse material did not fit the runner command-line budget at dispatch time, so WAO dispatched without one and cannot resume. Dispatch a new run${kind === "read_only" ? ": wao run <lane> --read-only --background --prompt-file <FILE>" : "."}`;
          } else if (extras.notContinuableReason === "lineage_slot_unavailable") {
            text = `This ${label} has no continuable lineage: the lineage slot was unavailable when it was dispatched, so WAO could not record one and cannot resume. Dispatch a new run${kind === "read_only" ? ": wao run <lane> --read-only --background --prompt-file <FILE>" : "."}`;
          } else if (kind === "read_only") {
            text = surface === "cli"
              ? `This is a ${label} dispatched without a continuable lineage, so WAO has no provider session to resume. Dispatch a new run: wao run <lane> --read-only --background --prompt-file <FILE>.`
              : "This is a read-only run dispatched without a continuable lineage, so WAO has no provider session to resume. Dispatch a new read-only run (CLI: wao run <lane> --read-only --background --prompt-file <FILE>).";
          } else if (kind === "delivery") {
            text = `This ${label} has no provable continuable lineage (its root facts are missing or damaged), so WAO cannot resume its conversation. Dispatch a new run instead.`;
          } else {
            text = `This ${label} is neither a read-only lineage nor a delivery lineage, so WAO has no provider session to resume. Dispatch a new run instead.`;
          }
          break;
        case "no_provider_session":
          text = `This ${label}'s lineage holds no provider session WAO can resume (the session id was never bound, or it is not addressable). Dispatch a new run instead.`;
          break;
        case "unsupported_backend":
          text = "The lane's backend does not declare provider-session reuse, so WAO cannot resume this conversation. Dispatch a new run instead.";
          break;
        case "busy":
          text = "The lineage is not available: another turn may still be running, or the previous turn is still finishing its cleanup. Wait for it to settle, then call again.";
          break;
        case "lineage_closed":
          text = "This lineage was explicitly closed, so it cannot be continued. Dispatch a new run if more work is needed.";
          break;
        case "worker_configuration_changed":
          text = `The lane's current backend/model differs from the one this ${label} ran under; a continuation would silently switch configuration. Dispatch a new run instead.`;
          break;
        case "role_contract_drift":
          text = `The role contract changed since this ${label} started; a continuation would run the same conversation under a different role. Dispatch a new run instead.`;
          break;
        case "inputs_unavailable":
          text = `The reference input files pinned for this ${label} are missing or failed validation in the repository, so it cannot be continued. Dispatch a new run with valid inputs instead.`;
          break;
        case "parent_not_terminal":
          text = "The parent is still running; one provider session must not be driven by two turns. Wait for it to reach terminal, then call again.";
          break;
        case "parent_stop_unverified":
          text = "The parent is terminal but its stop is not verified yet; continuing could drive the same worktree while the old process may still be alive. Check status and retry once the stop is verified.";
          break;
        case "read_only_delivery_conflict":
          text = surface === "cli"
            ? `This parent is a ${label}; a continuation stays read-only and cannot carry a delivery block. Omit --delivery-spec-file and retry (${cliRetry}), or dispatch a new delivery run instead.`
            : "This parent is a read-only run; a continuation stays read-only and cannot carry a delivery block. Omit delivery from run_continue, or dispatch a new delivery run instead.";
          break;
        case "worktree_drift":
          text = `The ${label}'s recorded execution tree can no longer be proven (its form, base or branch drifted), so it cannot be reused. Dispatch a new run instead.`;
          break;
        case "workspace_mismatch":
          text = surface === "cli"
            ? `This ${label} belongs to another workspace. Pass --cwd <that project's Git top-level> and retry (${cliRetry}).`
            : "This run belongs to another workspace. Call again with expectedWorkspaceRoot naming that project's Git top-level.";
          break;
        case "no_delivery":
          text = `This ${label}'s recorded delivery facts are missing or invalid, so WAO cannot rebuild the continuation. Dispatch a new run instead.`;
          break;
        case "legacy_dispatch_continuable_unsupported":
          text = `This ${label} predates the lane-keyed registry; cross-era continuation is refused. Dispatch a new run instead.`;
          break;
        default:
          throw new Error(`buildNextStep: continuation_refused needs a closed-set rejectionReason, got: ${JSON.stringify(extras.rejectionReason)}`);
      }
      break;
    }
    case "wait_vital_recent":
      text = `Signs of life were last observed ${m} min ago. Before ending the turn, attach: wao runs wait ${runId} --until-settled (in the background if your host notifies you when background commands finish, otherwise in the foreground).`;
      break;
    case "wait_vital_ageing":
      text = `Signs of life were last observed ${m} min ago. The worker may be inside a long-running command. Run: wao runs wait ${runId} --until-settled; use wao status ${runId} if you need detail.`;
      break;
    case "wait_vital_quiet":
      text = `No new signs of life in the transcript for ${m} min. Check wao status ${runId} and wao runs diagnose ${runId} first; the run has not been stopped. The exits are wao runs settle and wao stop — only on an explicit Lead decision.`;
      break;
    case "wait_vital_unobservable":
      text = `Vital-sign age is not observable on this snapshot. Re-read with wao status ${runId} before deciding anything.`;
      break;
    case "wait_terminal":
      text = extras.workerQuestion === true
        ? `Terminal state reached: the worker stopped to ask the Lead. Read the question with wao collect ${runId}; answer with wao runs continue ${runId} --prompt-file <FILE>. ${QUESTION_REFUSAL_NEXT_STEP_TAIL}`
        : `Terminal state reached. Wait to settlement with wao runs wait ${runId} --until-settled, or inspect the delivery with wao runs delivery ${runId}.`;
      break;
    case "delivery_unsettled":
      text = surface === "mcp"
        ? "Delivery is not settled yet: the run, its packaging, verification or a reverify chain still has no result. Call run_delivery again with waitMs to keep waiting. Verification passed is not acceptance."
        : `Delivery is not settled yet: the run, its packaging, verification or a reverify chain still has no result. Wait with wao runs wait ${runId} --until-settled. Verification passed is not acceptance.`;
      break;
    case "worker_question":
      text = surface === "mcp"
        ? `The worker stopped to ask the Lead. Read with run_collect; answer with run_continue (child delivery must cover any changes the worker already left: inherit the parent contract or pass an explicit replacement). Review full candidate, not --since-parent (--since-parent is refused). ${QUESTION_REFUSAL_NEXT_STEP_TAIL}`
        : `Worker stopped to ask the Lead. Read with wao collect ${runId}; answer with wao runs continue ${runId} --prompt-file <FILE> (delivery must cover existing changes: inherit/replace contract). Review full candidate, not --since-parent. ${QUESTION_REFUSAL_NEXT_STEP_TAIL}`;
      break;
    case "dispatch_accepted":
      // 第 136 批：MCP 面在 MCP 写法后补一句 CLI 写法（带受理的 runId）。
      // CLI 面也接调用方的后缀（续修受理时写明继承合同的那半句，决定 0130）。
      text = surface === "mcp"
        ? withCliClauseIfFits(
          "Background run accepted. Before ending the turn, keep a wait attached: call run_await_result repeatedly with its default waitMs on this run until it settles.",
          backgroundShellClause(`wao runs wait ${runId} --until-settled`, "waits until settlement"),
          extras.suffix,
          maxLen,
        )
        : withRunDirIfFits(
          `Background run accepted. Before ending the turn, keep a wait attached: wao runs wait ${runId}`,
          // 续修 1：调用方给了 --run-dir 就带上（放不下实际值写占位）。
          extras.runDirFlag,
          extras.suffix,
          maxLen,
        );
      break;
    case "settled_line": {
      // CLI 等待器的收口终行（按收口判定的 reason 闭集分支）。
      switch (extras.settlementReason) {
        case "delivery_settled":
          // 第 136 批：审查命令直接给能一次读完的那条（决定 0116），不再先指向
          // wao runs delivery 查询。
          text = extras.acceptanceStatus === "accepted" || extras.acceptanceStatus === "rejected"
            ? `Settled. The Lead decision is recorded: ${extras.acceptanceStatus}. Verification passed is not acceptance.`
            : `Settled. Delivery awaits the Lead's review: wao runs delivery review ${runId} --all. Verification passed is not acceptance.`;
          break;
        case "packaging_failed":
          // b243：打包失败的码是 empty_diff（这一轮没有改动可交付）时给两条路——本来就不需要
          // 改：关掉谱系（lineage-close，先空跑看计划再加 --apply）；本该改却没改：诊断后
          // 重派或续修。两个事实（deliveryCode、谱系根 runId）都由调用方从手上同一份快照传
          // 进来，这里不读转录；拿不到谱系根时退回本运行自己的 id（lineage-close 自己沿声明
          // 根解析，TD-338）。
          // b246：其他失败码同样是"失败了、只给诊断"——在诊断后面补上同一条关线出口
          //（不再追这条线就关掉它）。empty_diff 那句逐字不变。
          text = extras.deliveryCode === "empty_diff"
            ? `Settled: packaging failed (empty_diff): nothing to deliver. If this round needed no change, close the lineage: wao runs lineage-close --run-id ${extras.lineageRootRunId ?? runId} --reason-file <reason file> (the dry run shows the plan first; add --apply). If it should have changed something, find the cause with wao runs diagnose ${runId}, then dispatch again or continue the fix. Verification passed is not acceptance.`
            : `Settled: packaging failed. Diagnose with wao runs diagnose ${runId}. ${closeLineageClause(extras.lineageRootRunId, runId)} Verification passed is not acceptance.`;
          break;
        case "isolation_failed":
          // b246：隔离失败也是"失败了、只给诊断"的收口——在诊断后面补关线出口。
          // 本文件只在调用方给得出谱系根时用它；生产侧 runsWait 只为 packaging_failed
          // 派生谱系根，隔离失败按约定退回本运行自己的 id（lineage-close 接受成员 id，
          // 自己沿声明根解析）。
          text = `Settled: isolation failed (workdir_escape). Diagnose with wao runs diagnose ${runId}. ${closeLineageClause(extras.lineageRootRunId, runId)} Verification passed is not acceptance.`;
          break;
        case "worker_question":
          text = `Settled: worker stopped to ask the Lead. Read: wao collect ${runId}; answer: wao runs continue ${runId} --prompt-file <FILE> (delivery must cover existing changes: inherit/replace contract). Review full candidate, not --since-parent. ${QUESTION_REFUSAL_NEXT_STEP_TAIL} Verification passed is not acceptance.`;
          break;
        case "no_delivery_requested":
          // b246 续修（opus 审查）：没请求交付但终态是 failed 的运行，preflight 已把它列进
          // 失败行——终行不能只说"Settled. No delivery was requested…"，要说明失败并补上
          // 同样的诊断与关线出口。completed（或拿不到终态）时一字不改（terminalState 由
          // 调用方从收口事实的终态传入；未知按原样）。
          text = extras.terminalState === "failed"
            ? `Settled: no delivery was requested and the run failed. Diagnose with wao runs diagnose ${runId}. ${closeLineageClause(extras.lineageRootRunId, runId)} Collect the result with wao collect ${runId}. Verification passed is not acceptance.`
            // 第 338 批：可续的只读/普通运行也说能接着用（判定由调用方给）。
            : `Settled. No delivery was requested; collect the result with wao collect ${runId}.${extras.continuable ? ` For a recheck or follow-up on the same material, wao runs continue ${runId} --prompt-file <FILE> can resume the same worker conversation; it checks eligibility first.` : ""} Verification passed is not acceptance.`;
          break;
        default:
          throw new Error(`buildNextStep: settled_line needs a settled settlementReason, got: ${JSON.stringify(extras.settlementReason)}`);
      }
      break;
    }
    case "delivery_continuable":
      // 决定 0112：收口且未采纳的可续交付（MCP 面；CLI --until-settled 收口终
      // 行同款）。只陈述谱系事实，不断言 run_continue 一定受理（资格检查在那
      // 边，拒绝零副作用、闭集）；不建议采纳或拒收。acceptanceStatus 只有
      // null（未决定）与 "rejected" 两支（第 242a 批起已收下的交付也能续接，但收下的那一轮不再需要这句提示）。
      // 第 137a 批：CLI 面写 CLI 命令（wao runs continue），不再点名 MCP 工具；
      // 未决定那句的 runId 触顶长度不短于改前（77 字符）。
      // b197：运行以 completed_empty 收口（worker 没产出任何模型输出）时不建议
      // 续接同一会话——交付本身没有新工作，续接只会把同一棵空树再打包一遍；
      // 改为陈述事实并指出可另起一次派发（从父交付提交起步）。只给建议，不替
      // Lead 决定；两面各自成句，与其它情形同一对写法。
      if (extras.completedEmpty) {
        text = surface === "mcp"
          ? "Delivery settled. The run's completion was empty (completed_empty): the worker produced no model output, so any delivery from this run carries no new work. If more work is needed, dispatch a new run from the parent delivery commit. Verification passed is not acceptance."
          : `Settled. Delivery awaits the Lead's review: wao runs delivery review ${runId} --all. The run's completion was empty (completed_empty): the worker produced no model output, so any delivery from this run carries no new work. If more work is needed, dispatch a new run from the parent delivery commit. Verification passed is not acceptance.`;
        break;
      }
      text = surface === "mcp"
        ? (extras.acceptanceStatus === "rejected"
          ? "Delivery settled; the Lead decision is recorded: rejected. Its lineage was dispatched continuable: for a narrow fix, run_continue can resume the same worker conversation with its context loaded; it checks eligibility before changing anything. Verification passed is not acceptance."
          : "Delivery settled. Its lineage was dispatched continuable and it is not accepted: for a narrow fix, run_continue can resume the same worker conversation with its context loaded; it checks eligibility before changing anything. Verification passed is not acceptance.")
        : (extras.acceptanceStatus === "rejected"
          ? `Settled. The Lead decision is recorded: rejected. Its lineage was dispatched continuable: for a narrow fix, wao runs continue ${runId} --prompt-file <FILE> can resume the same worker conversation; it checks eligibility before changing anything. Verification passed is not acceptance.`
          // 第 136 批续修：审查命令让这一句长了 13 字符——别处改短 28 字符，runId
          // 触顶长度从 70 提到 78，同一长度的 runId 不比改动前更早触顶。
          : `Settled. Delivery awaits the Lead's review: wao runs delivery review ${runId} --all. Its lineage was dispatched continuable: for a narrow fix, wao runs continue ${runId} --prompt-file <FILE> can resume the same worker conversation; it checks eligibility first. Verification passed is not acceptance.`);
      break;
    case "delivery_superseded":
      // 第 120 批：收口的交付已有被采纳的后代（派生事实）。只说这一件事——
      // 不说祖先已被采纳、已合入或已回收，也不提示再审查或续修。
      text = `Settled. A descendant of this run was already accepted (${extras.supersededByRunId}); no Lead decision is needed here.`;
      break;
    case "verifier_gone":
      // 终态等验证、验证者已证明不在。出口仍是既有的：未决定时有界拒收，
      // 已拒收则没有可等的；要用内容都走采纳协议手工采纳。
      // B91：completed 形状不可重试（验证者死了就是死了）；终态 failed——只有
      // 重新打包的交付会走到这里——且未决定时按相同范围重跑验证（第 137a 批：
      // CLI 面写 CLI 命令 wao runs delivery repackage，不产生
      // 第二个提交）；已拒收后 repackage 会拒绝，两条形状同用现有 rejected 文案。
      // 续修 1（会审 kimi、sol）：带 --cwd <workspace root> 占位——Lead 从主检出
      // 照抄、交付属于另一棵工作树时，没有它会被归属门拒绝。真实 runId 只出现在
      // 拒收命令里（照抄即用），重新打包命令用 <runId> 占位：两句都带真实 id 时
      // runId 到 99 字符整句就超限抛错，收口结果丢失；现在触顶长度不短于改前
      // 的 182（实测 183）。b223：真实 runId 更长时降级（见 render）。
      text = extras.acceptanceStatus === "rejected"
        ? "Its verification will not finish and the delivery is already rejected; nothing is left to wait for. To use its content, adopt the delivery commit by hand under the adoption protocol (wao manual delivery \"验证失败采纳协议\")."
        : extras.terminalState === "failed"
          ? `Its verification is no longer running. Call wao runs delivery repackage <runId> --allowed-path <path>... --cwd <workspace root> (the same allowed paths) to re-run the verification without creating a second commit. Or reject it while it is pending: wao runs delivery ${runId} --reject --reason-file <FILE>.`
          : `Its verification will not finish. Reject it while it is pending: wao runs delivery ${runId} --reject --reason-file <FILE>. To use its content, adopt the delivery commit by hand under the adoption protocol (wao manual delivery \"验证失败采纳协议\"); wao runs delivery ${runId} shows the commit.`;
      break;
    case "runner_gone":
      // 非终态、runner 已证明不在（第 83 批 B）。等待不会改变事实；结算或停止都
      // 是 Lead 的决定（settle 记 failed / process_missing；先 dry-run 看门、
      // --apply 才写）。交付请求过的运行，工作树里未提交的改动仍在，先看再定。
      // 只陈述事实与出口，不断言内容好坏、不建议验收。
      text = `Nothing on this machine can still drive this run. The exits are wao runs settle --run-id ${runId} --reason-file <FILE> (the dry run lists the gate facts first; --apply writes them, recording failed / process_missing) or wao stop — only on an explicit Lead decision. If a delivery was requested, uncommitted changes may still be in the worktree: inspect them before deciding.`;
      break;
    case "attention":
      // 第 164 批（TD-395）：可信、非终态快照上看到可数苗头。只报事实与两个
      // 出口（读更多 / 确认后继续等），不做纠偏建议。只有 MCP run_await_result
      // 调用这一支；CLI 由 runs wait 自己渲染，没有第二个调用方。
      text = "WAO observed an early-warning fact in this run and returned early. Read summary first; call run_activity if you need the recent commands or paths. If you keep waiting, add this attentionId to acknowledgedAttentionIds so the same segment does not wake you again. WAO only reports facts; whether to correct course is the Lead's decision.";
      break;
    case "runner_unproven":
      // 第 107 批：证明不了 runner 已不在（静默满 30 分钟 + 未知类拒绝，退出码
      // 5）。运行可能仍在变化——不说"等待不会改变事实"。先看状态、再干跑
      // settle 看门事实（不写任何东西）；停掉（停掉后可续谱系才能续修——续修只
      // 接终态的父运行）、结算还是重新挂等待，都归 Lead。
      // 第 137a 批：续修写 CLI 命令 wao runs continue；命令比原先的工具名长，同句
      // 别处改短——runId 触顶长度不短于改前（39 字符）。
      text = `The runner's absence cannot be proven, so the run may still change. First check wao status ${runId}, then dry-run wao runs settle --run-id ${runId} --reason-file <FILE> for the gate facts (writes nothing). The Lead decides: stop it (wao stop with the --observed-seq from status and a reason; then a continuable lineage can resume via wao runs continue <runId> --prompt-file <FILE>), settle it, or re-attach the wait.`;
      break;
    case "consult_seats_running": {
      if (surface === "mcp") {
        // 第 136 批：MCP 写法后补一句 CLI 写法（带这场会审的 consultId）。
        text = withCliClauseIfFits(
          `${extras.nonTerminalSeatCount} of ${extras.seatCount} seats are not terminal yet. Before ending the turn, keep a wait attached: call run_await_result repeatedly with its default waitMs on each such seat's runId (seats[].runId) until it is terminal, then re-read this consult with run_consult and its consultId.`,
          backgroundShellClause(`wao consult wait ${extras.consultId} --until-settled`, "waits for all seats"),
          extras.suffix,
          maxLen,
        );
      } else {
        // CLI 面：一条 `consult wait <consultId> --until-settled` 等全部席位收口
        //（逐席 runs wait 是旧用法，命令已提供整场等待）。runId 清单仍是事实陈列
        //（哪几席还没到），等待动作本身只需 consultId。
        const tail = "Before ending the turn, attach: wao consult wait " + extras.consultId + " --until-settled "
          + "(in the background if your host notifies you when background commands finish; otherwise "
          + `in the foreground), then re-read with wao consult show ${extras.consultId}.`;
        const listed = `Seats not terminal yet: ${extras.seatRunIds.join(", ")}. ${tail}`;
        text = listed.length <= maxLen
          ? listed
          : `Seats not terminal yet ${extras.cliJson ? CONSULT_RUNNING_FALLBACK.json : CONSULT_RUNNING_FALLBACK.text}. ${tail}`;
      }
      break;
    }
    default:
      throw new Error(`buildNextStep: unknown situation: ${JSON.stringify(situation)}`);
  }
  return text;
}

/**
 * b223（TD-366）：先照常渲染，不超上限原样返回（正常长度 id 的输出逐字节不变）。
 * 超长时降级：delivery_superseded 换用省略后代 id 的固定句（见
 * SUPERSEDED_LONG_ID_TEXT）；其余情形把 id 参数换成占位符结构化重渲染（重新调
 * renderOnce，不对最终文本做字符串替换——不同 id 可能互为前缀），并在句首加
 * LONG_ID_NOTICE。超长并非 id 造成（如过长的 suffix、模板错误）、或降级后仍装
 * 不下说明与整句时，照旧抛错——降级只会缩短 id 部分，id 换成占位符仍装不下就
 * 说明超长另有原因。
 */
function render(surface, situation, runId, extras) {
  const text = renderOnce(surface, situation, runId, extras, NEXT_STEP_MAX_LEN);
  if (text.length <= NEXT_STEP_MAX_LEN) return text;
  if (situation === "delivery_superseded") {
    if (SUPERSEDED_LONG_ID_TEXT.length <= NEXT_STEP_MAX_LEN) return SUPERSEDED_LONG_ID_TEXT;
  } else {
    const degraded = renderOnce(
      surface,
      situation,
      typeof runId === "string" ? "<runId>" : runId,
      {
        ...extras,
        consultId: typeof extras.consultId === "string" ? "<consultId>" : extras.consultId,
        // b243/b246：失败收口（empty_diff 与其他失败码、隔离失败）的关谱系命令——降级时
        // 退回占位 runId（lineage-close 接受成员 id，命令照抄得动；不再多一个没解释过的
        // <rootRunId> 占位）。
        lineageRootRunId: null,
      },
      // 降级句前面还要装下句首说明：内部"放不下就回退"的判断按扣掉说明后的
      // 预算算，"说明 + 降级句"整体才保证不超上限。
      NEXT_STEP_MAX_LEN - LONG_ID_NOTICE.length,
    );
    const withNotice = LONG_ID_NOTICE + degraded;
    if (withNotice.length <= NEXT_STEP_MAX_LEN) return withNotice;
  }
  throw new Error(`buildNextStep: nextStep exceeds ${NEXT_STEP_MAX_LEN} chars (${text.length}): ${situation}/${surface}`);
}

/**
 * 第 107 批：runner_unproven 出口的固定事实文本与 JSON 字段——runs wait 与
 * consult wait 共用这一份（只陈述：证明不了 runner 已不在、运行仍可能变化；
 * 重启关系成立时说明开机晚于最后活动，不排除开机后的续跑）。
 *
 * @param {object} input
 * @param {string} input.state — 重读快照的运行状态
 * @param {string} input.refusal — 本轮证明的拒绝理由（RUNNER_UNPROVEN_REFUSALS）
 * @param {number} input.quietMs — 重读快照计入静默窗的最后绑定事件距今毫秒
 * @param {{bootAt:number, lastActivityAt:number}|null} input.rebooted
 * @returns {{lines:string[], fields:{refusal:string, quietMinutes:number, rebootedSinceLastActivity:object|null}}}
 */
export function runnerUnprovenReport({ state, refusal, quietMs, rebooted }) {
  const quietMinutes = Math.max(0, Math.floor(quietMs / 60000));
  const iso = rebooted === null
    ? null
    : { bootAt: new Date(rebooted.bootAt).toISOString(), lastActivityAt: new Date(rebooted.lastActivityAt).toISOString() };
  const lines = [
    `Unproven: the owner heartbeat is missing or not fresh and the run has been silent for ${quietMinutes} min, but the runner's absence cannot be proven (${refusal}); the run is still ${state}, and waiting longer may still see it change.`,
  ];
  if (iso !== null) {
    lines.push(`Reboot: this machine booted at ${iso.bootAt}, after the run's last activity (${iso.lastActivityAt}); a runner from before the reboot cannot have survived it, but a runner started after the boot cannot be ruled out.`);
  }
  return { lines, fields: { refusal, quietMinutes, rebootedSinceLastActivity: iso } };
}

/**
 * 构造一句 nextStep。surface "cli" 必须给 runId（模板带 runId）；"mcp" 的模板
 * 除第 136 批的两处 CLI 半句外不含 runId（传了也不会渲染）——所以 MCP 面的
 * dispatch_accepted 需要 runId、consult_seats_running 需要 consultId。
 * settled_line 需要 settlementReason（收口判定的 settled 类 reason）与可选
 * acceptanceStatus；delivery_continuable 的 acceptanceStatus 只接受 null（未
 * 决定）或 "rejected"，其余抛错（调用方把服务里表示未决定的值如 "pending"
 * 转成 null 再传）；delivery_superseded（第 120 批）需要非空的
 * supersededByRunId——文案点名那个被采纳的后代，只说"无需再裁决"；
 * verifier_gone、runner_gone 与 runner_unproven 只有 CLI 面（verifier_gone 可
 * 另给 terminalState——运行终态：failed 且未决定时渲染重新打包交付的续验
 * 文案，其余值渲染 completed 形状的既有文案）；
 * consult_seats_running 在 MCP 面用 seatCount/nonTerminalSeatCount/consultId，
 * 在 CLI 面用 seatRunIds/consultId（可再给 cliJson 选不列 runId 的回退说法）。
 * 长度超上限时先降级（b223，TD-366）：调用方自定义的合法长 id（--run-id、
 * consultId 入参）造成的超长不再抛错——渲染一次不超上限就原样返回（逐字节
 * 不变）；超长则把 id 参数换成 `<runId>` / `<consultId>` 占位结构化重渲染，
 * 并在句首加一句固定说明（见 LONG_ID_NOTICE）；delivery_superseded 单独换用
 * 省略后代 id 的固定句（见 SUPERSEDED_LONG_ID_TEXT）。consult_seats_running 的
 * CLI 面保留文档化的不列 runId 回退、MCP 面的 CLI 半句放不下就不加
 *（见 withCliClauseIfFits）；降不掉的超长（过长 suffix、实现错误）照旧抛错。
 *
 * @param {object} input
 * @param {"mcp"|"cli"} input.surface
 * @param {string} input.situation — NEXT_STEP_SITUATIONS 成员
 * @param {string} [input.runId] — CLI 面必给；MCP 面只有 dispatch_accepted 用
 *   （末尾 CLI 命令带本次受理的 runId）
 * @param {string} [input.suffix] — MCP 面 dispatch_accepted / consult_seats_running
 *   与 CLI 面 dispatch_accepted 用：调用方要追加在末尾的后缀（如合同提醒、继承
 *   合同那半句）。MCP 面它和 CLI 半句一起算长度，由这里拼好返回——调用方不要
 *   再自行追加。其余情形不用。
 * @param {string|null} [input.runDirFlag] — 只有 CLI 面 dispatch_accepted 用（第
 *   137a 批续修 1）：调用方显式给的 --run-dir 值，等待命令原样带上（含空白或
 *   PowerShell 特殊字符时加单引号，见 quoteRunDirFlag）；放不下实际值或含控制
 *   字符时写占位 `--run-dir <DIR>`，不抛错。没给（null）时等待命令不带 --run-dir。
 *   别的面/情形传了即抛错（输入合同）。
 * @param {number|null} [input.vitalSignAgeMs] — 毫秒（vitalSignAgeMs 共享函数的输出）
 * @param {string|null} [input.settlementReason]
 * @param {string|null} [input.acceptanceStatus]
 * @param {string|null} [input.terminalState] — verifier_gone 与 settled_line 的
 *   no_delivery_requested 用：收口事实里的运行终态（verifier_gone："failed" →
 *   重新打包形状的续验文案，其余/completed → 既有文案；settled_line："failed" →
 *   说明失败并补诊断与关线出口，其余/completed/未给 → 既有文案）
 * @param {boolean} [input.continuable] — settled_line 的 no_delivery_requested 用：可续时带续接命令
 * @param {boolean} [input.completedEmpty] — delivery_continuable 用（b197）：运行
 *   的绑定 run.completed 带闭集 completionMarker=completed_empty（worker 零产出）
 *   时置 true——那一支不说"续接同一会话"，改为陈述空完成事实并指出可另起派发。
 *   传 true 之外的值一律按未设置处理（其余情形/面不读它）。
 * @param {string|null} [input.supersededByRunId] — delivery_superseded 用：那个
 *   已被采纳的后代 runId（第 120 批的派生事实）
 * @param {string[]} [input.seatRunIds] — CLI consult：未终态席位的 runId 清单
 * @param {string} [input.consultId] — consult：重读或整场等待用的 consultId（MCP
 *   面与 CLI 面都要）
 * @param {boolean} [input.cliJson] — CLI consult 回退说法用 JSON 面措辞
 * @param {number} [input.seatCount] — MCP consult：席位总数
 * @param {number} [input.nonTerminalSeatCount] — MCP consult：未终态席位数
 * @param {string|null} [input.deliveryCode] — b243：settled_line 的 packaging_failed 用。
 *   调用方从同一份快照读到的打包失败码（经闭集投影）；"empty_diff" 那一支给
 *   出关谱系与诊断后重派两条路；b246 起其余失败码在诊断后面补上关线出口（不再追就
 *   关掉这条线）。非字符串一律按未给处理。
 * @param {string|null} [input.lineageRootRunId] — b243/b246：settled_line 的失败收口
 *  （empty_diff 与其他打包失败码、隔离失败）用。调用方从同一份快照派生的谱系根
 *   runId（declaredLineageRoot；不另读转录）——关谱系的命令用它；读不出（含声明
 *   冲突）时留空，文案退回本运行自己的 id（lineage-close 自己沿声明根解析）。非空
 *   字符串之外的值一律按未给处理。
 * @param {string|null} [input.rejectionReason] — 第 265 批：continuation_refused 用，
 *   必须是 CONTINUATION_REFUSAL_NEXT_STEP_REASONS 成员（run_continue 闭集拒绝码）。
 * @param {string|null} [input.parentRunKind] — 第 265 批：continuation_refused 用，
 *   续接父运行的种类（read_only / delivery / ordinary；缺失或域外值按未知处理）。
 * @param {string|null} [input.notContinuableReason] — 第 265 批续修 1/2：派发时落盘的
 *   具体原因（CONTINUABLE_OFF_REASONS 成员；backend_unsupported/session_reuse_unavailable
 *   文案最具体，其余也给原因特定的句子；集合外按未知处理）。
 * @param {string|null} [input.lineageReuseRoute] — 第 265 批续修 1：父运行的会话
 *   复用路由（lead_workspace = 不是 run 谱系，出路是同一 Lead 会话再派）。
 * @returns {string}
 */
export function buildNextStep({
  surface,
  situation,
  runId = null,
  suffix = "",
  runDirFlag = null,
  vitalSignAgeMs = null,
  settlementReason = null,
  acceptanceStatus = null,
  terminalState = null,
  completedEmpty = false,
  continuable = false,
  workerQuestion = false,
  supersededByRunId = null,
  seatRunIds = null,
  consultId = null,
  cliJson = false,
  seatCount = null,
  nonTerminalSeatCount = null,
  deliveryCode = null,
  lineageRootRunId = null,
  rejectionReason = null,
  parentRunKind = null,
  notContinuableReason = null,
  lineageReuseRoute = null,
}) {
  if (!NEXT_STEP_SURFACES.includes(surface)) {
    throw new Error(`buildNextStep: surface must be "mcp" or "cli", got: ${JSON.stringify(surface)}`);
  }
  if (!NEXT_STEP_SITUATIONS.includes(situation)) {
    throw new Error(`buildNextStep: unknown situation: ${JSON.stringify(situation)}`);
  }
  if (CLI_ONLY_SITUATIONS.includes(situation) && surface !== "cli") {
    throw new Error(`buildNextStep: situation "${situation}" is CLI-only, got surface ${JSON.stringify(surface)}`);
  }
  // 决定 0112：可续提示的 acceptanceStatus 只接受 null（未决定）或 "rejected"；
  // 服务侧表示未决定的值（如收口事实里的 "pending"）由调用方转成 null 再传。
  if (situation === "delivery_continuable" && acceptanceStatus !== null && acceptanceStatus !== "rejected") {
    throw new Error(`buildNextStep: delivery_continuable needs acceptanceStatus null or "rejected", got: ${JSON.stringify(acceptanceStatus)}`);
  }
  // 第 120 批：被取代的文案要点名那个被采纳的后代（runId 字符串，非空）。
  if (situation === "delivery_superseded"
    && (typeof supersededByRunId !== "string" || supersededByRunId.length === 0)) {
    throw new Error(`buildNextStep: delivery_superseded needs a non-empty supersededByRunId, got: ${JSON.stringify(supersededByRunId)}`);
  }
  if (situation === "consult_seats_running") {
    if (surface === "cli") {
      if (!Array.isArray(seatRunIds) || seatRunIds.length === 0
        || seatRunIds.some((id) => typeof id !== "string" || id.length === 0)) {
        throw new Error(`buildNextStep: consult_seats_running on CLI needs a non-empty seatRunIds array, got: ${JSON.stringify(seatRunIds)}`);
      }
      if (typeof consultId !== "string" || consultId.length === 0) {
        throw new Error(`buildNextStep: consult_seats_running on CLI needs a consultId, got: ${JSON.stringify(consultId)}`);
      }
    } else if (!Number.isInteger(seatCount) || seatCount <= 0
      || !Number.isInteger(nonTerminalSeatCount) || nonTerminalSeatCount <= 0) {
      throw new Error("buildNextStep: consult_seats_running on MCP needs positive seatCount and nonTerminalSeatCount");
    } else if (typeof consultId !== "string" || consultId.length === 0) {
      // 第 136 批：MCP 面末尾的 CLI 命令带这场会审的 consultId。
      throw new Error(`buildNextStep: consult_seats_running on MCP needs a consultId, got: ${JSON.stringify(consultId)}`);
    }
  } else if (surface === "cli" && (typeof runId !== "string" || runId.length === 0)) {
    throw new Error(`buildNextStep: surface "cli" renders commands with a runId, got: ${JSON.stringify(runId)}`);
  } else if (surface === "mcp" && situation === "dispatch_accepted"
    && (typeof runId !== "string" || runId.length === 0)) {
    // 第 136 批：MCP 面末尾的 CLI 命令带本次受理的 runId。
    throw new Error(`buildNextStep: dispatch_accepted on MCP needs the accepted runId, got: ${JSON.stringify(runId)}`);
  }
  // 第 265 批：续接拒绝的下一步必须点名一个闭集原因；父运行种类是可选中性事实。
  if (situation === "continuation_refused"
    && !CONTINUATION_REFUSAL_NEXT_STEP_REASONS.includes(rejectionReason)) {
    throw new Error(`buildNextStep: continuation_refused needs a closed-set rejectionReason, got: ${JSON.stringify(rejectionReason)}`);
  }
  if (parentRunKind !== null && !CONTINUATION_PARENT_KINDS.includes(parentRunKind)) parentRunKind = null;
  // 第 265 批续修 1：只读拒绝的两个可选具体事实（内部事实；域外值一律按未知处理，
  // 文案退回通用说法，不猜）。
  if (!NOT_CONTINUABLE_REASONS.has(notContinuableReason)) {
    notContinuableReason = null;
  }
  if (lineageReuseRoute !== "lead_workspace") lineageReuseRoute = null;
  // 第 136 批续修：后缀由这里拼（与 CLI 半句一起算长度），只接受字符串。
  if (typeof suffix !== "string") {
    throw new Error(`buildNextStep: suffix must be a string, got: ${JSON.stringify(suffix)}`);
  }
  // 第 137a 批续修 1：--run-dir 回显只有 CLI 面 dispatch_accepted 渲染，且必须是非空
  // 字符串——传给别的面/情形是调用方接错线，响亮失败而不是静默忽略。
  if (runDirFlag !== null) {
    if (surface !== "cli" || situation !== "dispatch_accepted"
      || typeof runDirFlag !== "string" || runDirFlag.length === 0) {
      throw new Error(`buildNextStep: runDirFlag needs a non-empty string on CLI dispatch_accepted only, got it for ${situation}/${surface}`);
    }
  }
  if (vitalSignAgeMs !== null && !Number.isFinite(vitalSignAgeMs)) {
    vitalSignAgeMs = null;
  }
  // b243：两个都是调用方从同一份快照带来的事实（不在这里读转录）；形状不对按未给处理，
  // 不抛错——收口结果不能因为一个附加事实而丢失（同 b223 的理由）。
  if (typeof deliveryCode !== "string") deliveryCode = null;
  if (typeof lineageRootRunId !== "string" || lineageRootRunId.length === 0) lineageRootRunId = null;
  return render(surface, situation, runId, {
    runDirFlag,
    suffix,
    vitalSignAgeMs,
    settlementReason,
    acceptanceStatus,
    terminalState,
    completedEmpty: completedEmpty === true,
    continuable: continuable === true,
    workerQuestion: workerQuestion === true,
    supersededByRunId,
    seatRunIds: Array.isArray(seatRunIds) ? seatRunIds : [],
    consultId,
    cliJson: cliJson === true,
    seatCount,
    nonTerminalSeatCount,
    deliveryCode,
    lineageRootRunId,
    rejectionReason,
    parentRunKind,
    notContinuableReason,
    lineageReuseRoute,
  });
}

/**
 * 等待族（CLI runs wait；MCP 面的等待由 run_await_result 承担，有意不带本
 * nextStep——等待族五支因此只有 CLI 渲染，见 CLI_ONLY_SITUATIONS）的
 * nextStep：按终态与体征年龄自动选支。
 * 阈值直接引用 runQuietAdvisory 的两个常量（10 分钟 / 30 分钟），毫秒直比，
 * 不预取整——恰好 10 分钟不算 recent（同 runStatus 的 < 口径），恰好 30 分钟
 * 已算 quiet（同 advisory 的 >= 口径）。
 *
 * @param {object} input
 * @param {"cli"} input.surface — 等待族只有 CLI 面（MCP 面无调用方；传 "mcp" 会被 CLI_ONLY_SITUATIONS 拒绝）
 * @param {boolean} input.terminal
 * @param {number|null} input.vitalSignAgeMs
 * @param {string} [input.runId]
 * @returns {string}
 */
export function runWaitNextStep({ surface, terminal, vitalSignAgeMs, runId, workerQuestion = false }) {
  if (terminal) {
    return buildNextStep({ surface, situation: "wait_terminal", runId, workerQuestion: workerQuestion === true });
  }
  if (vitalSignAgeMs === null || !Number.isFinite(vitalSignAgeMs)) {
    return buildNextStep({ surface, situation: "wait_vital_unobservable", runId });
  }
  if (vitalSignAgeMs < VITAL_SIGN_RECENT_SECONDS * 1000) {
    return buildNextStep({ surface, situation: "wait_vital_recent", runId, vitalSignAgeMs });
  }
  if (vitalSignAgeMs < LEAD_ADVISORY_QUIET_SECONDS * 1000) {
    return buildNextStep({ surface, situation: "wait_vital_ageing", runId, vitalSignAgeMs });
  }
  return buildNextStep({ surface, situation: "wait_vital_quiet", runId, vitalSignAgeMs });
}
