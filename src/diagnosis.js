// diagnosis.js
//
// M8-3：故障诊断（🔵 工具起草域——给证据，不给处方）。
//
// 设计铁律：diagnoseFailure 只输出【事实证据】，绝不输出【建议/处方】。
// 处方权（retry/换 worker/接管/放弃）全在 Lead。这是用户理念的核心：
//   "诊断可以工具辅助，但应对策略、下一步做什么由 Lead 实机判断，保留灵活性。"
//
// 实现上，返回结构只有 { category, code, evidence }，没有 recommendation 字段；
// 所有 fact 字符串只陈述发生了什么，不陈述"该做什么"。
// code 是少数诊断类别专属的可空闭集事实码；它永不给处方，也不回显原文。
//
// 完整分类（按优先级归类；信号不足归 unknown，不强归类）：
//   permission_denied           — 第 299 批：本运行最后一条 run.error 是控制面自己写的
//                                 antigravity-cli headless 拒绝句（harness 权限策略拒绝
//                                 了动作并收口整轮）。先于 provider/config/capacity 文本
//                                 规则判：被拒目标的原话是外来文本，路径里可能带
//                                 "error401" 或 quota 字样；
//   provider_auth               — 401/身份验证失败/unauthor/auth fail；
//                                 M12-6 FR-02 起含 entitlement 拒绝（subscription
//                                 access disabled / org policy denied / API key missing）
//   provider_capacity           — terminal provider rate limit / quota exhausted
//   provider_policy             — 上游内容策略拒绝（code=content_flagged）
//   config_conflict             — 配置层冲突（API key 与登录打架等）
//   timeout                     — run.timed_out 事件
//   budget                      — run.state_change reason:budget_exceeded
//   scorecard_fail              — run.error phase:scorecard / scorecard.checked passed:false（且未 completed）
//   evidence_passed_backend_failed — backend 崩了但证据通过（需人工确认）
//   provider_disconnect         — provider 侧流中断（非 runtime 真崩）。判据六条：
//                                 ① worker 活跃工作后静默≥120s 且 exit≠0；
//                                 ② zcode/kimi-web 静默收口文案——backend 在静默到点后
//                                   有界收口。kimi-web 逐门判定（见
//                                   KIMI_WEB_SILENT_CLOSEOUT_GATES）：serve 作证本轮
//                                   不活跃 / 输出到封顶 → provider_disconnect；
//                                   serve 不应答（状态未知）→ unknown。zcode 的文案
//                                   不带摘要 → 本类（收口本身不带上游原因）；带
//                                   session/messages 未应答段（决定 0117：收口时
//                                   快照请求仍在途，控制面没看到会话——不是流中断，
//                                   事实写已等秒数）→ unknown；带摘要
//                                   且链尾（本轮最后一个主轮请求）failed、状态码在
//                                   认证/限流闭集（429/401/403）→ 先升级 provider_
//                                   capacity/provider_auth（升级出的类别与通用规则
//                                   同款优先级——先于 evidence_passed_backend_
//                                   failed；转录里有通过的证据审计时补「有产出」
//                                   静态事实）；带摘要但不升级 → 本类的「带摘要
//                                   事实」变体（事实带链尾状态与次数）；
//                                 ③ zcode 以失败结束本轮的文案（step-finish
//                                   reason error）带摘要：链尾 failed/stream_stalled/
//                                   retry_scheduled → 本类；链尾 started/completed
//                                   （请求已完成、轮次却失败）→ 照原路径走
//                                   （evidence_passed_backend_failed/no_effect/
//                                   unknown 等），只附摘要事实；
//                                 ④ deepseek-acp 报出的上游传输失败——本运行最后
//                                   一条 run.error 是 backend 控制面前缀的 prompt
//                                   失败文案且报文带 transport failed 标记：harness
//                                   到上游的传输断了（只读席有活动、无产出，此前
//                                   被 no_effect 误读）；
//                                 ⑤ 本运行最后一条 run.error 含网络不可达信号
//                                   （DNS 解析失败/连接被拒/连接被断/连接超时/请求
//                                   未发出，闭集见 NETWORK_UNREACHABLE_SIGNAL）——
//                                   本机网络中断与上游不可达在本转录内无法区分
//                                 ⑥ kimi-web 报出的上游服务端失败——本运行最后
//                                   一条 run.error 是 phase:wait 的 backend turn
//                                   失败文案、错误码恰为 provider.api_error（唯一
//                                   有真实样本的码；其它码不猜），且整条文本就是
//                                   控制面那句话（码后接 ": "+报文直到收尾 ")"，
//                                   或只有码且紧跟 ")" 结束）：上游服务端处理本
//                                   轮请求时失败
//                                 ⑦ 本运行最后一条 run.error 含完整信号
//                                   "upstream error: terminated"：上游连接中途断开；
//                                   此信号与内容策略拒绝都先于通用证据通过分类
//   no_effect                   — worker 有活动但无产出（无 file_written + 无 command exit0）
//   crash                       — run.error phase:spawn/spawn_fail / 进程异常退出
//   aborted_manual              — run.aborted 事件
//   unknown                     — 有失败终态但无明确信号；runner 起跑前的具名拒绝
//                                 （dispatch-resolution 与只读运行建不出隔离工作树）
//                                 也归这里，靠闭集 code 说出原因
//   none                        — 成功 run（无失败终态，无需诊断）
//
// 只读：本函数不接收也不返回可变状态，不改 transcript。

import { homedir } from "node:os";
import { posix, resolve, sep, win32 } from "node:path";

import { findState, TERMINAL_STATES, STATE_CHANGE_REASON, PROCESS_MISSING_CONFIRMED_TYPE, isWorkerQuestionTerminal, projectWorkerQuestion } from "./transcript.js";
import { boundReportScope } from "./metrics.js";
import { assessRunEvidence } from "./runEvidenceAssessment.js";
import { isObservedVitalSign, isOwnerOnlyTelemetryEvent } from "./runEvent.js";
import { createSecretRedactor, redactSecretShapes } from "./secretRedaction.js";
import { escapeControlChars, safeSliceUtf16 } from "./safeText.js";
import { PROVIDER_SESSION_NOT_FOUND_ERROR } from "./backends/parsers/claudeCode.js";

/**
 * Frozen category enum SSOT — the complete set of diagnosis categories.
 * MCP output schema uses this to avoid a second hand-maintained list.
 */
export const DIAGNOSIS_CATEGORIES = Object.freeze([
  "provider_auth",
  "provider_capacity",
  "provider_policy",
  "config_conflict",
  "timeout",
  "budget",
  "scorecard_fail",
  "permission_denied",
  "evidence_passed_backend_failed",
  "provider_disconnect",
  "no_effect",
  "crash",
  "aborted_manual",
  "workdir_escape",
  "delivery_packaging_failed",
  "worker_question",
  "unknown",
  "none",
]);

// M12-6 FR-02: safe closed-set provider diagnosis codes (nullable on the wire).
// Derived from transcript-visible provider access denial FACTS only — a code
// labels the denial, it never echoes the raw error message/path/command/key.
// `unauthorized` is the fallback for plain 401/身份验证/unauthor matches that
// carry no more specific denial token.
export const PROVIDER_DIAGNOSIS_CODES = Object.freeze([
  "subscription_access_disabled",
  "organization_policy_denied",
  "api_key_missing",
  "unauthorized",
  "invalid_credential",
]);

// M12-24: terminal provider-capacity facts. Credentials and entitlement may be
// valid while the current provider account is rate-limited or out of quota.
// TD-329: `overloaded` labels a transient upstream model-capacity saturation
// ("model … at capacity") — re-dispatch later or switch lanes is the Lead's
// call, never an automatic retry. Informational runtime rate-limit events are
// not consumed here; only a failed run with a persisted run.error can carry one
// of these safe labels.
export const PROVIDER_CAPACITY_DIAGNOSIS_CODES = Object.freeze([
  "rate_limited",
  "quota_exhausted",
  "overloaded",
]);

// 第 355 批：上游内容策略拒绝的闭集事实码。
export const PROVIDER_POLICY_DIAGNOSIS_CODES = Object.freeze([
  "content_flagged",
]);

// M12-21: completed-empty truth — the closed-set machine fact that labels a
// backend COMPLETION which produced no usable model effect. Distinct from the
// failed no_effect path: this is a successful completion (state=completed,
// exit 0 / parser-done(completed)) that did no model work. Per the Lead M12-21
// correction the wire and the kernel share ONE truth: run_diagnose and
// run_await_result project (category=no_effect, code=completed_empty) through
// the unified DIAGNOSIS_CODES SSOT + isValidDiagnosisCode pair check below, so
// a Lead sees completed_empty directly — never as a raw provider payload.
export const NO_EFFECT_DIAGNOSIS_CODES = Object.freeze([
  "completed_empty",
]);

// ONE general diagnosis-code SSOT. It derives the provider-auth,
// provider-capacity, provider-policy, and completed-empty code sets without
// merging their category meanings. MCP wire schemas derive their enum from this set.
// b158a 修复二：dispatch-resolution 拒绝码（runner 起跑前的具名拒绝）——类别沿用
// 既有 unknown（不扩类别闭集）；这三个码让 Lead 在诊断面直接看到出路。
export const DISPATCH_RESOLUTION_DIAGNOSIS_CODES = Object.freeze([
  "lanes_merge_spec_missing",
  "lanes_changed_since_dispatch",
  "lanes_merge_unavailable",
]);

// 第 254 批：只读运行建不出隔离工作树（runner 启动阶段的具名拒绝）。错误对象上的
// 闭集 reasonCode 由 backgroundRunner 落进 run.error（phase:"start"）——阶段不是
// spawn（没有任何进程起过），所以此前落到空的 unknown。类别沿用既有 unknown。
// 同一码在仓库内建隔离树失败（克隆/链接树建不出来）时也会抛，所以文案说的是
// "隔离工作树建不出来"、先确认工作目录在 Git 仓库内，不直接断言 cwd 不在仓库里。
export const READ_ONLY_WORKTREE_DIAGNOSIS_CODES = Object.freeze([
  "read_only_worktree_required",
]);

// 这个拒绝的固定报错整句（WAO 自己写死、无动态内容）：RunManager 的
// ReadOnlyWorktreeRequiredError 直接用它，诊断侧按**整句逐字相等**兼容改版前的
// 旧转录（那时 run.error 还没有结构化 reasonCode）。两处共用这一个常量——
// 改文案必须同时改两侧，测试钉住它们不分叉。
export const READ_ONLY_WORKTREE_REQUIRED_MESSAGE =
  "readOnly mode requires an isolated worktree, but worktree creation failed "
  + "(read_only_worktree_required); refusing the source-checkout fallback";

export const DIAGNOSIS_CODES = Object.freeze([
  ...PROVIDER_DIAGNOSIS_CODES,
  ...PROVIDER_CAPACITY_DIAGNOSIS_CODES,
  ...PROVIDER_POLICY_DIAGNOSIS_CODES,
  ...NO_EFFECT_DIAGNOSIS_CODES,
  ...DISPATCH_RESOLUTION_DIAGNOSIS_CODES,
  ...READ_ONLY_WORKTREE_DIAGNOSIS_CODES,
]);

// Valid (category → code) pairs. Each coded category owns its exact code set;
// every other category has no code.
// This is the single authority for both the kernel projection and the wire
// projections, enforcing the pair discipline the Lead contract requires.
const CATEGORY_CODE_SETS = Object.freeze({
  provider_auth: PROVIDER_DIAGNOSIS_CODES,
  provider_capacity: PROVIDER_CAPACITY_DIAGNOSIS_CODES,
  provider_policy: PROVIDER_POLICY_DIAGNOSIS_CODES,
  no_effect: NO_EFFECT_DIAGNOSIS_CODES,
  unknown: Object.freeze([...DISPATCH_RESOLUTION_DIAGNOSIS_CODES, ...READ_ONLY_WORKTREE_DIAGNOSIS_CODES]),
});

// 打包环境类别 → 固定文案事实（runManager 从错误对象结构化属性分出闭集
// errorClass 后写入 run.delivery_failed；诊断面按值追加一条事实）。闭集成员
// 的 SSOT 是 src/deliveryErrorClass.js 的 DELIVERY_ERROR_CLASSES——本映射的键集
// 与之对账（test/delivery/deliveryErrorClass.test.js）。只认闭集值：未知/
// malformed 值查不到 → 不产出附加事实；文案固定，不回显路径或消息原文，
// 不自动重试、不替 Lead 决定。
export const DELIVERY_ERROR_CLASS_FACTS = Object.freeze({
  git_index_locked: "the worktree's git index lock file (index.lock) was present when packaging ran: a git process was still writing the index, or one that exited left the lock behind; this failure has no repackage candidate (docs/troubleshooting.md §4.6)",
  file_locked: "a worktree file was locked or unmodifiable (EBUSY/EPERM) while packaging ran",
  permission_denied: "packaging was denied filesystem access (EACCES)",
  disk_full: "packaging ran out of disk space (ENOSPC)",
  git_spawn_failed: "git could not be started (spawn failed, e.g. git missing from PATH)",
  git_timeout: "the git process was killed or timed out during packaging",
  git_command_failed: "a git command exited non-zero during packaging",
});

// b158a 修复二：runner 起跑前拒绝的固定文案。只认闭集原因码；文案给 Lead 一条
// 出路事实（对应铁律的既有例外：固定、无值、不猜）——不回显异常原文/路径/表值。
export const DISPATCH_RESOLUTION_DIAGNOSIS_FACTS = Object.freeze({
  lanes_merge_spec_missing:
    "runner 起跑前拒绝（lanes_merge_spec_missing）：派发它的 WAO 进程早于当前代码——"
    + "多半是宿主里没重启的 WAO MCP 服务；重启该宿主的 WAO MCP 服务后重新派发",
  lanes_changed_since_dispatch:
    "runner 起跑前拒绝（lanes_changed_since_dispatch）：派发后 config/lanes.json 改过，"
    + "runner 没有用派发方没看过的表起跑——直接重新派发",
  lanes_merge_unavailable:
    "runner 起跑前拒绝（lanes_merge_unavailable）：车道表 config/lanes.json 缺失、不可读或"
    + "不合法——修好 config/lanes.json 后重新派发",
});

/**
 * b158a 修复二：本 run 绑定的 dispatch-resolution 具名拒绝（状态 failed 时）。
 * @param {object[]} evs 绑定后的转录事件
 * @returns {{event: object, code: string}|null}
 */
function findBoundDispatchResolutionRefusal(evs) {
  for (const e of evs) {
    if (e?.type !== "run.error" || e.phase !== "dispatch_resolution") continue;
    if (DISPATCH_RESOLUTION_DIAGNOSIS_CODES.includes(e.error)) return { event: e, code: e.error };
  }
  return null;
}

// 第 254 批：runner 启动阶段的具名拒绝文案（闭集 code → 固定事实）。只认 run.error
// 上过闭集校验的 reasonCode（或改版前旧转录里 WAO 自己写死的整句报错）；文案给一句
// 说明与一条出路，不回显路径/argv/异常原文。这个码不止"cwd 不是 git 仓库"一种触发，
// 所以只说"隔离工作树建不出来"并请先确认工作目录在 Git 仓库内。
export const READ_ONLY_WORKTREE_DIAGNOSIS_FACTS = Object.freeze({
  read_only_worktree_required:
    "只读运行的隔离工作树建不出来，运行在启动阶段被拒绝（read_only_worktree_required），"
    + "没有任何进程起过；请先确认工作目录在 Git 仓库内，再把 --cwd 指到仓库内重派",
});

/**
 * 第 254 批：本 run 绑定的"只读运行建不出隔离工作树"具名拒绝（状态 failed 时）。
 * 只认相位 phase:"start"，且要么是闭集内的结构化 reasonCode，要么是改版前旧转录里
 * WAO 自己写死的整句报错（逐字相等——确定的，不算猜）。这不是 spawn 失败（没有
 * 进程起过），不能读成进程崩溃；前缀/后缀/别的报错文本一律不认。
 * @param {object[]} evs 绑定后的转录事件
 * @returns {{event: object, code: string}|null}
 */
function findBoundStartupRefusal(evs) {
  for (const e of evs) {
    if (e?.type !== "run.error" || e.phase !== "start") continue;
    if (READ_ONLY_WORKTREE_DIAGNOSIS_CODES.includes(e.reasonCode)) {
      return { event: e, code: e.reasonCode };
    }
    if (e.error === READ_ONLY_WORKTREE_REQUIRED_MESSAGE) {
      return { event: e, code: "read_only_worktree_required" };
    }
  }
  return null;
}


// 第 299 批：antigravity-cli headless 轮被 harness 权限策略拒绝动作时，控制面自己把
// 整句写进 run.error（src/backends/parsers/antigravityCli.js）。只认这句控制面前缀：
// 判断对象是"本运行最后一条 run.error"，worker 消息、工具输出、别的运行都不在面上。
const ANTIGRAVITY_PERMISSION_DENIED_PREFIX =
  "antigravity-cli: headless mode auto-denied the action and ended the turn";
const PERMISSION_DENIED_ACTIONS_MAX = 5;
const PERMISSION_DENIED_ACTION_RE = /([A-Za-z0-9_.-]{1,64})(?:\s*\([^()]*\))?/g;
// 只认文件动作的目标：命令被拒时引号里是整条命令行，显示清理只懂单条路径，拦不住夹在中间的主目录。
const PERMISSION_DENIED_TARGET_RE = /permission check failed for (?:read|write|edit)_file "([^"\r\n]*)"/;
// 与 4.4 槽同一句：有通过的证据审计时补的「有产出」事实。
const EVIDENCE_PASSED_AUDIT_FACT = "有产出（证据审计通过），需人工确认";

/**
 * 第 299 批：控制面那句里的被拒动作名（只取 denied_actions 段；生成器把每个动作写成
 * `<action> (<DisplayName>)`，动作缺失时写 "unknown"）。动作名限制在闭集形状内，最多
 * 5 个（与生成器上限一致）；形态不认识的动作不编造。
 * @param {string} text
 * @returns {string[]}
 */
function permissionDeniedActions(text) {
  const segment = /\(denied_actions: ([^\n]*?)(?:;|\) — this is a harness interception)/.exec(text)?.[1] ?? "";
  const out = [];
  for (const match of segment.matchAll(PERMISSION_DENIED_ACTION_RE)) {
    const action = match[1];
    if (!out.includes(action)) out.push(action);
    if (out.length >= PERMISSION_DENIED_ACTIONS_MAX) break;
  }
  return out;
}

/** 第 299 批：控制面那句可选带的被拒目标（工具错误原话里的引号内路径）。 */
function permissionDeniedTarget(text) {
  return PERMISSION_DENIED_TARGET_RE.exec(text)?.[1] ?? null;
}

/**
 * 第 299 批：permission_denied 的证据事实——写明被拒动作；目标是从工具错误原话里
 * 截的外来文本，过本文件已有的显示清理（isolationDisplayPath：精确/形状脱敏、主目录
 * 缩写、用户名段守卫、控制字符转义、限长），清理不出可信值就不写目标。整句原文不回显。
 * @param {string} text
 * @param {object} env
 * @returns {string}
 */
function permissionDeniedFact(text, env) {
  const actions = permissionDeniedActions(text);
  const target = permissionDeniedTarget(text);
  const { redactString } = createSecretRedactor(env);
  const shownTarget = target === null ? null : isolationDisplayPath(target, redactString, _safeHomedir());
  return "harness denied permission for action(s): " + (actions.length > 0 ? actions.join(", ") : "unknown")
    + (shownTarget === null ? "" : `; denied target: ${shownTarget}`)
    + " — this is a harness interception, not work the worker finished"
    + " (a write step's DONE does not mean the write landed)";
}

/**
 * Is (category, code) a valid diagnosis-code pair? An exact member of the
 * category's closed code set; anything else (wrong category, unknown/absent/
 * attacker-controlled code) is invalid → the caller fails closed to null.
 * @param {unknown} category
 * @param {unknown} code
 * @returns {boolean}
 */
export function isValidDiagnosisCode(category, code) {
  if (typeof category !== "string" || typeof code !== "string") return false;
  const set = CATEGORY_CODE_SETS[category];
  return Array.isArray(set) && set.includes(code);
}

// M12-14: the frozen closed-set SSOT of isolation-violation REASONS — WHY the
// delivery containment gate fired. The compat code stays "workdir_escape"; the
// additive reason distinguishes a confirmed outside path (lexical / physical)
// from a missing/duplicate/pending/unconfirmed write correlation and from an
// unresolvable physical path. Produced ONLY by runManager's delivery
// containment gate; consumed by the delivery/await projections and this
// module's fact wording. This module is the single home because it must stay
// import-pure (the observation projector's architectural contract) while both
// the write side (runManager) and the read side (runDelivery/runAwaitResult/
// MCP schema) need the one set — every consumer imports it from HERE.
export const ISOLATION_VIOLATION_REASONS = Object.freeze([
  // write_intent (pre-write telemetry)
  "write_intent_lexical_outside", // reported intent path is lexically not contained
  "write_intent_physical_outside", // intent resolves (junction/link) outside the worktree
  "write_intent_physical_unresolved", // physical location of the intent cannot be proven
  "write_intent_missing_tool_call_id", // no correlatable tool call id
  "write_intent_duplicate_tool_call_id", // tool call id already has an open write
  "write_intent_pending_limit", // pending write-intent cap reached
  "write_intent_pending_at_completion", // tracked write still unconfirmed at done
  "write_intent_correlation_unconfirmed", // unrecognized correlation state (fail closed)
  // file_written (post-write evidence)
  "file_written_lexical_outside", // reported write path is lexically not contained
  "file_written_physical_outside", // write resolves (junction/link) outside the worktree
  "file_written_physical_unresolved", // physical location of the write cannot be proven
]);

// TD-373: the frozen closed-set destination of an outside write. Persisted on
// run.isolation_violation ONLY for the confirmed-outside reasons, and admitted
// on the read/display side only as an exact member. Hosted beside the reason
// SSOT so the write side (runManager) and the diagnosis wording consume ONE set.
export const ISOLATION_DESTINATIONS = Object.freeze([
  "main_checkout", // the repository's main checkout
  "other_worktree", // another worktree of the same repository
  "temp", // os.tmpdir()
  "home", // os.homedir()
  "other", // no root matched, or the destination could not be determined
]);

// TD-373: ONE bound for the redacted outside-write path fields, shared by the
// write side (runManager) and the read/display side (this module).
export const ISOLATION_DISPLAY_PATH_MAX_CHARS = 300;

// The frozen closed-set SSOT of filesystem error codes an isolation violation may
// record when the physical location of a reported write stayed unprovable. Both
// the closed-set errorCode field and the diagnosis fact wording use ONLY these
// tokens (plus the catch-all "other"): an exception without a code, or with any
// code outside this set, is recorded as "other". Since TD-336 the raw code can
// ADDITIONALLY appear on the fact event itself as the shape-bounded
// observedErrorCode — but only when it normalized to "other". Hosted HERE for
// the same reason as
// ISOLATION_VIOLATION_REASONS above: this module must stay import-pure while the
// write side (runManager's containment gate) and the read side (this module's
// fact wording) both need the one set.
export const ISOLATION_PHYSICAL_ERROR_CODES = Object.freeze([
  "EBUSY", // the target is held by another handle (pending delete/replace)
  "EPERM", // the operation is refused while the file is being swapped
  "EACCES", // access is denied during the swap window
  "ENOENT", // the target is momentarily absent (temp-write + rename replace)
  "ELOOP", // too many links — a real path problem, not a transient one
  "ENOTDIR", // a path component is not a directory
  "EINVAL", // the filesystem rejected the argument
  "ENAMETOOLONG", // the path exceeds the platform limit
  "EIO", // device I/O error
  "other", // any other code, or none at all
]);

// Static fact wording per reason. Correlation and physical-unresolved facts
// must NEVER claim "outside" — they state a confirmation failure, not an
// escape. A historical (reason-absent) or malformed reason maps to the
// generic fact, which also never invents "outside". No dynamic content ever
// enters these strings.
const ISOLATION_VIOLATION_FACTS = Object.freeze({
  write_intent_lexical_outside: "worker reported an intended write path outside the authorized delivery worktree",
  write_intent_physical_outside: "worker reported an intended write path that physically resolves outside the authorized delivery worktree",
  write_intent_physical_unresolved: "the physical location of an intended write path could not be confirmed inside the authorized delivery worktree",
  write_intent_missing_tool_call_id: "a write intent had no correlatable tool call id, so the write could not be confirmed",
  write_intent_duplicate_tool_call_id: "a write intent reused a tool call id, so the write could not be confirmed",
  write_intent_pending_limit: "the pending write-intent cap was reached, so the write could not be confirmed",
  write_intent_pending_at_completion: "a write intent was still unconfirmed when the worker reported completion",
  write_intent_correlation_unconfirmed: "a write intent's correlation state was not confirmable, so the write could not be confirmed",
  file_written_lexical_outside: "worker reported a file write outside the authorized delivery worktree",
  file_written_physical_outside: "worker reported a file write that physically resolves outside the authorized delivery worktree",
  file_written_physical_unresolved: "the physical location of a reported file write could not be confirmed inside the authorized delivery worktree",
});
const ISOLATION_VIOLATION_FACT_UNKNOWN =
  "the delivery containment gate rejected a reported write (no trusted reason recorded)";

/**
 * Project the safe fact wording for an isolation violation's persisted reason.
 * Only an exact closed-set member selects its wording; anything else (absent,
 * non-string, unknown value) falls back to the generic no-"outside" fact.
 *
 * A physical_unresolved reason additionally states WHICH filesystem error kept
 * the location unprovable — appended only when the persisted errorCode is an
 * exact ISOLATION_PHYSICAL_ERROR_CODES member, so no value outside the closed
 * set can ever enter the fact text. An absent or non-member code leaves the
 * wording byte-identical to the reason-only fact (historical transcripts).
 *
 * TD-373: a confirmed-outside reason additionally quotes the redacted,
 * Owner-approved destination facts (destination ∈ ISOLATION_DESTINATIONS,
 * worker-reported path, resolved path, escaped-at level). Every field is
 * UNTRUSTED transcript text on this side: a non-string is ignored, control
 * characters are escaped again and the value is bounded again before it enters
 * the fact. Malformed values are never echoed.
 * @param {unknown} reason
 * @param {unknown} errorCode
 * @param {object} [event] — the durable run.isolation_violation event
 * @param {{worktreeRoot?: string|null}} [options] — TD-402：本 run 的工作树根
 *   （绑定 run.started.worktreePath），用来识别"先越界、后被删"回退到树内的
 *   resolvedPath；见 projectIsolationViolation。
 * @returns {string}
 */
function factForIsolationViolation(reason, errorCode, event = {}, options = {}) {
  const knownReason = typeof reason === "string" && Object.hasOwn(ISOLATION_VIOLATION_FACTS, reason);
  let fact = knownReason ? ISOLATION_VIOLATION_FACTS[reason] : ISOLATION_VIOLATION_FACT_UNKNOWN;
  if (knownReason
    && reason.endsWith("_physical_unresolved")
    && typeof errorCode === "string"
    && ISOLATION_PHYSICAL_ERROR_CODES.includes(errorCode)) {
    fact = `${fact} (filesystem error code: ${errorCode})`;
  }
  if (knownReason && (reason.endsWith("_lexical_outside") || reason.endsWith("_physical_outside"))) {
    const detail = isolationOutsideDetail(event, options);
    if (detail.length > 0) fact = `${fact} (${detail.join("; ")})`;
  }
  return fact;
}

// ===== TD-373: redacted display form for the outside-write fields ===============
//
// ONE function for reportedPath / resolvedPath / escapedAt, shared by the write
// side (runManager persists with it) and the read side (projectIsolationViolation
// re-runs it on whatever the transcript holds: persisted text is UNTRUSTED here),
// in this order:
//   1. redact (exact values) → redactSecretShapes (shapes)
//   2. user-home prefix → "~" after a comparison normalization: separators
//      unified, `\\?\` / `\\?\UNC\` stripped, `.` segments removed; native,
//      mixed-separator and MSYS drive forms all match. Only a LEADING home
//      prefix is replaced.
//   2b. Username leak guard: after normalization/home replacement, if the
//      home's last path segment (the user name) still appears as a complete
//      path segment anywhere (case-insensitive; Win32 trailing dots/spaces
//      folded), the WHOLE field is omitted — we cannot prove the redaction.
//   3. control characters escaped (the repository's shared escapeControlChars)
//      plus the Unicode bidirectional formatting controls (they reorder how a
//      path is DISPLAYED, so a spoofed path could read as another one)
//   4. UTF-16-safe slice to the shared limit (the repository's safeSliceUtf16)
//   5. redact + redactSecretShapes again on the final string
//   6. UTF-16-safe slice AGAIN after the final redaction (markers added in step
//      5 may lengthen the string past the limit).
// The function is idempotent: an already processed value passes through unchanged.
function _normalizeHomeCompareParts(text) {
  if (typeof text !== "string" || text.length === 0) return [];
  let normalized = text;
  if (process.platform === "win32") {
    // MSYS drive form (/c/Users/...) before unifying separators.
    normalized = normalized.replace(/^\/([A-Za-z])(?=\/|$)/, (match, drive) => `${drive.toUpperCase()}:`);
    normalized = normalized.replaceAll("/", "\\");
  }
  normalized = normalized.replace(/^\\\\\?\\UNC\\/i, "\\\\");
  normalized = normalized.replace(/^\\\\\?\\/i, "");
  return normalized
    .split(/[\\/]+/)
    .filter((part) => part.length > 0 && part !== ".");
}

function _homeCompareParts(homeDir) {
  return _normalizeHomeCompareParts(resolve(homeDir));
}

function _partsStartWith(parts, prefix) {
  if (!Array.isArray(parts) || !Array.isArray(prefix) || prefix.length === 0) return false;
  if (parts.length < prefix.length) return false;
  const insensitive = process.platform === "win32";
  for (let index = 0; index < prefix.length; index += 1) {
    const left = insensitive ? parts[index].toLowerCase() : parts[index];
    const right = insensitive ? prefix[index].toLowerCase() : prefix[index];
    if (left !== right) return false;
  }
  return true;
}

function _replaceHomePrefix(text, homeDir) {
  if (typeof text !== "string" || typeof homeDir !== "string") return text;
  const homeParts = _homeCompareParts(homeDir);
  const parts = _normalizeHomeCompareParts(text);
  if (!_partsStartWith(parts, homeParts)) return text;
  const rest = parts.slice(homeParts.length).join(sep);
  return rest.length > 0 ? `~${sep}${rest}` : "~";
}

// Win32 name identity for the user-name guard: an ADS/stream suffix starts at
// the first colon (`Alice::$INDEX_ALLOCATION` is the Alice directory), and
// trailing dots/spaces are ignored by the OS (`Alice.` is `Alice`).
function _segmentIdentity(segment) {
  const colon = segment.indexOf(":");
  const baseName = colon >= 0 ? segment.slice(0, colon) : segment;
  return baseName.replace(/[ .]+$/, "");
}

function _containsHomeUserNameSegment(text, homeDir) {
  if (typeof text !== "string" || typeof homeDir !== "string") return false;
  const homeParts = _homeCompareParts(homeDir);
  const userName = homeParts.at(-1);
  // A drive-root home (`C:\`) has no meaningful user segment; never let `C:`
  // cause every path on that drive to be omitted.
  if (typeof userName !== "string" || userName.length === 0 || /^[A-Za-z]:$/.test(userName)) return false;
  const wanted = userName.toLowerCase();
  return _normalizeHomeCompareParts(text).some((part) => {
    if (part === "." || part === "..") return false;
    return _segmentIdentity(part).toLowerCase() === wanted;
  });
}

// Unicode bidirectional formatting controls: U+202A–U+202E, U+2066–U+2069, U+200E, U+200F.
const BIDI_CONTROL_RE = /[\u202a-\u202e\u2066-\u2069\u200e\u200f]/g;

function _escapeDisplayControls(text) {
  return escapeControlChars(text).replace(
    BIDI_CONTROL_RE,
    (ch) => `\\u${ch.codePointAt(0).toString(16).padStart(4, "0")}`,
  );
}

function _finishIsolationDisplayPath(prepared, redact, homeDir) {
  const homeReplaced = _replaceHomePrefix(prepared, homeDir);
  // The user-name guard runs on the already normalized/replaced value: if an
  // equivalent spelling still exposes the user name as a whole segment, the
  // caller omits the field entirely.
  if (_containsHomeUserNameSegment(homeReplaced, homeDir)) return null;
  const controlsEscaped = _escapeDisplayControls(homeReplaced);
  const bounded = safeSliceUtf16(controlsEscaped, 0, ISOLATION_DISPLAY_PATH_MAX_CHARS);
  const redactedAgain = redactSecretShapes(redact(bounded));
  const finalText = safeSliceUtf16(redactedAgain, 0, ISOLATION_DISPLAY_PATH_MAX_CHARS);
  // Re-run the guard on the FINAL text: control-character escaping can turn a
  // raw `Alice<TAB>` segment into `Alice\t`, and the escape backslash then acts
  // as a path separator for the segment check, making the user name a complete
  // segment in the persisted text. Same for markers added by the final
  // redaction pass.
  if (_containsHomeUserNameSegment(finalText, homeDir)) return null;
  return finalText;
}

/**
 * The redacted display form of one outside-write path field (see the block
 * comment above). Returns null for a non-string, an empty string, or when the
 * user-name guard cannot prove the redaction (the caller omits the field).
 *
 * @param {unknown} rawText
 * @param {(text: string) => string} redact — exact-value redaction (a redactor's redactString)
 * @param {string|null} homeDir — the user home directory; null/unknown → null (fail closed)
 * @returns {string|null}
 */
export function isolationDisplayPath(rawText, redact, homeDir) {
  if (typeof rawText !== "string" || rawText.length === 0) return null;
  if (typeof redact !== "function" || typeof homeDir !== "string" || homeDir.length === 0) return null;
  const prepared = redactSecretShapes(redact(rawText));
  return _finishIsolationDisplayPath(prepared, redact, homeDir);
}

function _safeHomedir() {
  try {
    const home = homedir();
    return typeof home === "string" && home.length > 0 ? home : null;
  } catch {
    return null;
  }
}

/**
 * TD-402：本 run 的工作树根。绑定本 runId 的 run.started.worktreePath 是写入边界
 * 的权威（架构 §4.6）；没有/不是字符串 → null（不推导，其余输出照旧）。
 */
function findBoundWorktreeRoot(evs, expectedRunId) {
  if (!Array.isArray(evs) || typeof expectedRunId !== "string" || expectedRunId.length === 0) return null;
  const started = evs.find((e) => e
    && e.type === "run.started"
    && e.runId === expectedRunId
    && typeof e.worktreePath === "string"
    && e.worktreePath.length > 0);
  return started?.worktreePath ?? null;
}

// TD-402 续修：写入侧用 isolationDisplayPath 落盘的路径可能是"显示形式"——主目录下的
// 路径写成 `~\...`，`\\?\` 前缀也可能留在非主目录路径上。读侧做树内/树外比较前先把
// 它们还原成可比较的绝对路径。只认带盘符的 `X:\`/`X:/` 与 UNC `\\server\share`；
// 只有根没有盘符的 `\foo`、盘符相对的 `D:foo`、其他相对路径都证明不了（返回 null，
// 调用方照旧输出 resolvedPath）。隔离违规的树内/树外比较另认 POSIX 绝对路径 `/…`
// （posixPaths；`//` 开头的不认）。
const HOME_DISPLAY_PATH_RE = /^~([\\/]|$)/;
const DRIVE_ABSOLUTE_PATH_RE = /^[A-Za-z]:[\\/]/;
const POSIX_ABSOLUTE_PATH_RE = /^\/(?!\/)/;
const UNC_PATH_RE = /^\\\\[^\\/]/;
const UNC_DEVICE_PREFIX_RE = /^\\\\\?\\UNC\\/i;

function _comparisonAbsolutePath(value, homeDir, { posixPaths = false } = {}) {
  if (typeof value !== "string" || value.length === 0) return null;
  let text = value;
  if (HOME_DISPLAY_PATH_RE.test(text)) {
    if (typeof homeDir !== "string" || homeDir.length === 0) return null;
    text = `${homeDir}${text.slice(1)}`;
  }
  // `\\?\UNC\server\share\...` → `\\server\share\...`；`\\?\X:\...` → `X:\...`。
  if (UNC_DEVICE_PREFIX_RE.test(text)) text = `\\\\${text.slice(8)}`;
  else if (text.startsWith("\\\\?\\")) text = text.slice(4);
  if (DRIVE_ABSOLUTE_PATH_RE.test(text)) return text;
  if (posixPaths && POSIX_ABSOLUTE_PATH_RE.test(text)) return text;
  if (UNC_PATH_RE.test(text)) {
    // UNC 至少要 server + share 两段。
    const parts = text.slice(2).split(/[\\/]+/).filter((part) => part.length > 0);
    if (parts.length >= 2) return text;
  }
  return null;
}

/**
 * 两条已还原的绝对路径：target 是否等于 base 或落在 base 之下。`/` 开头的按 POSIX
 * 规则（区分大小写），其余按 Windows 规则；两边种类不同就不在其下。
 */
function _isPathAtOrUnder(base, target) {
  if (typeof base !== "string" || typeof target !== "string") return false;
  if (base.length === 0 || target.length === 0) return false;
  const rules = base.startsWith("/") ? posix : win32;
  if (target.startsWith("/") !== (rules === posix)) return false;
  try {
    const rel = rules.relative(rules.resolve(base), rules.resolve(target));
    return rel === "" || (rel !== ".." && !rel.startsWith(`..${rules.sep}`) && !rules.isAbsolute(rel));
  } catch {
    return false;
  }
}

/**
 * 第 141b 批：隔离违规的机读面（MCP run_diagnose 的 `isolationViolation`）。
 * 输入是一条 run.isolation_violation 事件，或服务层给出的同名对象——读侧
 * 一律当不可信文本，逐字段过同一道清理：
 *   - reason、destination 只认闭集成员（ISOLATION_VIOLATION_REASONS /
 *     ISOLATION_DESTINATIONS），闭集外与非字符串不回显；
 *   - destination 与路径字段只在（闭集内的）reason 以 `_lexical_outside` 或
 *     `_physical_outside` 结尾时给——写入侧也只在这两类原因下记录它们；缺失、未知、
 *     相关性失败、物理位置无法确认（`*_physical_unresolved`）的原因说不清"是否越界"，
 *     带着路径出去会被读成已确认越界；
 *   - escapedAt 与 physicalLanding 再收窄一级：只在 reason 以 `_physical_outside`
 *     结尾时给——词法越界没有"逃出的那一级"，也没有 realpath 落点；
 *   - TD-402：physical_outside 且带 physicalLanding 时，physicalLanding 是真实越界
 *     落点。混合序列（先越界、后被删）里 resolvedPath 只能退回工作树内的原路径
 *     （写入侧在越界复核结束后才补算，链接/文件已经没了），和 reason 并排读起来
 *     互相矛盾。给了 worktreeRoot（绑定本 runId 的 run.started.worktreePath）且能
 *     证明 resolvedPath 在树内、physicalLanding 在树外时，不输出 resolvedPath；
 *     比较前三个路径都还原成可比较的绝对路径（`~\...` 按同一个 homeDir 展开、
 *     `\\?\` 去前缀；认带盘符、UNC 或 `/` 开头的绝对路径，`\foo` 等证明不了；
 *     `/` 开头的按 POSIX 规则比较，与另一种路径互不包含）。其余情形
 *     （词法越界、两者都在树外、树根或路径无法还原）照旧输出。physicalLanding
 *     永远照常输出——被去掉的只是误导性的回退值；
 *   - reportedPath、resolvedPath、physicalLanding、escapedAt 读侧一律当不可信文本，过写入侧同一条显示
 *     脱敏（isolationDisplayPath）：精确值与形状脱敏、主目录换成 ~、用户名段守卫
 *     （证明不了就整字段不给）、控制字符与 Unicode 双向格式控制符转义、末次限长；
 *     非字符串与空串不回显。精确值取 options.env（缺省 process.env）。
 * 一个可信字段都没有 → null（调用方不带这个键）；其余键一律丢弃。清理幂等：
 * 已处理的值再过一遍不变，所以服务层与 MCP 边界各过一次无副作用。文字证据
 * （factForIsolationViolation）读同一份结果，两个面不会各清各的。
 *
 * @param {unknown} raw
 * @param {{env?: object, homeDir?: string|null, worktreeRoot?: string|null}} [options]
 * @returns {{reason?: string, destination?: string, reportedPath?: string,
 *   resolvedPath?: string, physicalLanding?: string, escapedAt?: string}|null}
 */
export function projectIsolationViolation(raw, {
  env = process.env,
  homeDir = _safeHomedir(),
  worktreeRoot = null,
} = {}) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const out = {};
  const reason = typeof raw.reason === "string" && ISOLATION_VIOLATION_REASONS.includes(raw.reason)
    ? raw.reason
    : null;
  if (reason !== null) out.reason = reason;
  const outside = reason !== null && (reason.endsWith("_lexical_outside") || reason.endsWith("_physical_outside"));
  if (!outside) return Object.keys(out).length > 0 ? out : null;
  if (typeof raw.destination === "string" && ISOLATION_DESTINATIONS.includes(raw.destination)) {
    out.destination = raw.destination;
  }
  const { redactString } = createSecretRedactor(env);
  const display = (value) => isolationDisplayPath(value, redactString, homeDir);
  const reportedPath = display(raw.reportedPath);
  if (reportedPath !== null) out.reportedPath = reportedPath;
  const physicalReasons = reason.endsWith("_physical_outside");
  const physicalLanding = physicalReasons ? display(raw.physicalLanding) : null;
  const resolvedPath = display(raw.resolvedPath);
  // TD-402：见上方注释——树内回退值不当作越界落点输出（只在能证明时）。三个路径
  // 都先还原成可比较的绝对路径（`~\...` 按同一个 homeDir 展开、`\\?\` 去前缀）。
  const comparable = (value) => _comparisonAbsolutePath(value, homeDir, { posixPaths: true });
  const rootComparison = comparable(worktreeRoot);
  const resolvedComparison = comparable(raw.resolvedPath);
  const landingComparison = comparable(raw.physicalLanding);
  const resolvedIsInsideWorktree = physicalLanding !== null
    && resolvedPath !== null
    && rootComparison !== null
    && resolvedComparison !== null
    && landingComparison !== null
    && _isPathAtOrUnder(rootComparison, resolvedComparison)
    && !_isPathAtOrUnder(rootComparison, landingComparison);
  if (resolvedPath !== null && !resolvedIsInsideWorktree) out.resolvedPath = resolvedPath;
  if (physicalLanding !== null) out.physicalLanding = physicalLanding;
  const escapedAt = physicalReasons ? display(raw.escapedAt) : null;
  if (escapedAt !== null) out.escapedAt = escapedAt;
  return out;
}

// 文字证据：同一份清理结果按固定顺序拼成 "key: value" 片段。TD-402：physical_outside
// 记了 physicalLanding 时它是主显示的越界位置，排在 resolved path 之前（混合序列里
// resolvedPath 已被 projectIsolationViolation 去掉，不会单独出现）。
function isolationOutsideDetail(event, options = {}) {
  const p = projectIsolationViolation(event, options) ?? {};
  const out = [];
  if (p.destination !== undefined) out.push(`destination: ${p.destination}`);
  if (p.reportedPath !== undefined) out.push(`worker-reported path: ${p.reportedPath}`);
  if (p.physicalLanding !== undefined) out.push(`physical landing: ${p.physicalLanding}`);
  if (p.resolvedPath !== undefined) out.push(`resolved path: ${p.resolvedPath}`);
  if (p.escapedAt !== undefined) out.push(`escaped at: ${p.escapedAt}`);
  return out;
}

// 内核判定"这条运行越界"的唯一谓词：事件类型、绑定本 runId、安全码 workdir_escape。
// diagnoseFailureInner 与 isolationViolationDetail 共用，两处永不各自判定。
function findBoundIsolationViolation(evs, expectedRunId) {
  return evs.find(
    (e) => e.type === "run.isolation_violation"
      && e.runId === expectedRunId
      && e.code === "workdir_escape",
  );
}

/**
 * 第 141b 批：与 diagnoseFailure 判为 workdir_escape 同一条绑定事件的机读事实
 * （同一 runId 绑定与 boundReportScope 读法，见 diagnoseFailureInner）。没有合法
 * expectedRunId、没有绑定本 runId 的 workdir_escape 事件、或事件上没有可信字段 → null。
 * 只供 MCP run_diagnose 的 `isolationViolation`；diagnoseFailure 的返回形状不变
 * （`wao run` 失败输出里嵌的 diagnosis 对象逐字节不变）。
 *
 * @param {Array} events
 * @param {string} [expectedRunId]
 * @param {{env?: object, homeDir?: string|null}} [options] — 同 projectIsolationViolation；
 *   工作树根由本函数从事件里取（绑定 run.started.worktreePath），调用方不用给。
 * @returns {ReturnType<typeof projectIsolationViolation>}
 */
export function isolationViolationDetail(events, expectedRunId, options) {
  if (typeof expectedRunId !== "string" || expectedRunId.length === 0) return null;
  const raw = Array.isArray(events) ? events : [];
  const evs = boundReportScope(raw, expectedRunId) ?? raw;
  const event = findBoundIsolationViolation(evs, expectedRunId);
  return event
    ? projectIsolationViolation(event, {
      ...(options ?? {}),
      worktreeRoot: findBoundWorktreeRoot(evs, expectedRunId),
    })
    : null;
}

// Provider access denial facts that classify as provider_auth even when they
// contain no AUTH_SIGNAL token. The production fact "Your organization has
// disabled Claude subscription access for Claude Code ..." contains neither
// AUTH_SIGNAL nor CONFIG_CONFLICT_SIGNAL tokens — without these signals it
// falls through to no_effect, which misreads a real entitlement denial as
// "worker did nothing". Ordered: the FIRST matching signal wins.
const PROVIDER_DENIAL_SIGNALS = Object.freeze([
  { code: "subscription_access_disabled", re: /organization has disabled.{0,80}subscription access|subscription access.{0,40}disabled/i },
  { code: "organization_policy_denied", re: /organization.{0,60}policy.{0,60}(denied|disabled|blocked|does not allow)|policy.{0,40}(denied|blocked|disabled)/i },
  { code: "api_key_missing", re: /missing.{0,60}api[_\s-]?key|api[_\s-]?key.{0,40}(missing|not (set|found|configured|present)|absent)|(no|without) (api[_\s-]?key|credential)/i },
  { code: "invalid_credential", re: /invalid.{0,24}(api[_\s-]?key|credential|key|token)|(api[_\s-]?key|credential|key|token).{0,24}(invalid|incorrect|wrong)/i },
]);

/**
 * Derive the closed-set code for a provider_auth error. Falls back to
 * "unauthorized" for plain 401/身份验证/unauthor matches without a more
 * specific denial token.
 * @param {string} error - run.error text (never echoed back raw).
 * @returns {string} code ∈ PROVIDER_DIAGNOSIS_CODES
 */
function classifyProviderAuthCode(error) {
  for (const s of PROVIDER_DENIAL_SIGNALS) {
    if (s.re.test(error)) return s.code;
  }
  return "unauthorized";
}

// 真正的认证失败：像状态码上下文的 401 / 身份验证失败 / unauthorized / 无效 key。
// C2 收紧：去掉宽泛的 "auth.*fail"/裸 "api_key"（会把配置冲突误判为 provider_auth）。
// TD-360：401 只在像状态码的上下文里算数——
//   - 前面紧挨 status / statusCode / status_code / errorCode / error_code / HTTP /
//     code / error（中间允许少量非字母数字分隔符，如 ": "、"="、引号、空格，最多 4 个）；
//   - 状态行写法 "HTTP/<版本> 401"（如 HTTP/1.1 401、HTTP/2 401）；
//   - kimi-web 自己拼的 "request failed 401"（见 src/backends/kimiWeb.js 的
//     `kimi web request failed ${response.status}: …`）；
//   - 中文前缀 "状态码" + 可选 ": / ：" + 401；
//   - 或后面紧跟（可带空白与连字符）Unauthorized / 未授权（如 "401 - 未授权"）。
// 报文里偶然出现的独立数字 401（行号、文件数、计数）不再判成认证失败；zcode 收口
// 文案里的毫秒读数（如 "silent stretch 401872ms"）与 kimi 信封码 40401 同理也不得
// 命中。整条报文只有孤立 401、没有任何上述上下文的，仍不判认证（本批设计）。
// 身份验证、unauthor、invalid … key 三个分支保持不变。
const AUTH_SIGNAL = /(?:\b(?:statusCode|status_code|errorCode|error_code|status|HTTP|code|error)[^A-Za-z0-9]{0,4}401\b|\bHTTP\/[0-9.]+[ \t]+401\b|\brequest[ \t]+failed[ \t]+401(?=[ \t]*(?::|$))|状态码[ \t]*[:：]?[ \t]*401\b|\b401\s*-?\s*(?:Unauthorized|未授权)|身份验证|unauthor|invalid.{0,12}(api[_\s-]?key|key))/i;

// 配置冲突（C2 新增）：API key 与 claude.ai 登录打架等配置层问题。
// 真实例："connectors are disabled because ANTHROPIC_API_KEY...takes precedence"。
// TD-360：precedence 只认锚定句式 "takes precedence"——报文里偶然出现的单个单词
// precedence（排序、优先级之类的叙述）不是配置冲突；connectors … disabled 与
// auth source 两个分支保持不变。这不是 401 认证失败，是配置层冲突——归类不同，
// Lead 处置方式不同。
const CONFIG_CONFLICT_SIGNAL = /takes precedence|connectors.{0,30}disabled|auth source/i;

// M12-24: capacity matching is intentionally narrow and terminal-only at the
// call site. Local filesystem/cgroup/memory limits are not provider capacity,
// and a bare 429 may be a source line/count rather than an HTTP status.
// MiniMax Code（`@minimax-ai/code`）余额不足的形状是 `upstream error: 402
// insufficient balance (1008)`——HTTP 402 的报文措辞，本机探针实测（2026-12-09）；
// 只认 "insufficient balance" 这个短语（付款/余额语义，不会命中磁盘/配额叙述）。
const QUOTA_EXHAUSTED_SIGNAL = /quota.{0,40}(exhausted|exceeded|depleted|reached)|(?:usage|spending).{0,40}(?:upper\s+)?limit.{0,30}(exceeded|reached|hit)|hit.{0,40}(?:\d+[- ]?hour|usage|message|token).{0,30}limit|(?:\d+[- ]?hour|usage|message|token).{0,40}limit.{0,30}(?:reached|resets?)|insufficient[ _-]?balance/i;
const LOCAL_RESOURCE_LIMIT_SIGNAL = /\b(?:disk|filesystem|file system|storage|cgroup|cpu|memory)\b.{0,40}\b(?:quota|usage|limit)\b|\b(?:quota|usage|limit)\b.{0,40}\b(?:disk|filesystem|file system|storage|cgroup|cpu|memory)\b/i;
// 2026-12-15 deepseek-acp 真实转录：`429 "Too many concurrent requests"`——限流句
// 中间多一个 concurrent，只放宽第一处 too many requests（第四分支已被第一分支覆盖）。
const RATE_LIMIT_SIGNAL = /too many (?:concurrent )?requests|rate[\s_-]*limit(?:ed|ing)?|\b(?:provider|http|status|response|api|request)\b[^\r\n]{0,32}\b429\b|\b429\b[^\r\n]{0,32}too many requests/i;
// TD-329: 上游模型满载（2026-11-02 真实转录："Selected model is at capacity."）。
// 窄匹配：只认这几类服务端过载说法——"model cache: disk at capacity"、"model
// context window at capacity" 这类本地或上下文容量措辞落不进来；没见过的措辞不扩。
// 第 242a 批：Anthropic 的过载报文（claude-code 真实形状 `API Error: 529
// {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}`）
// 也是上游过载，不是"答了"——三种写法都认：状态码 + 标签、`529 Overloaded`、
// 报文里的 overloaded_error。
const OVERLOADED_SIGNAL =
  /\bmodel is (?:currently )?at capacity\b|\bAPI Error:\s*529\b|\b529[ \t]+Overloaded\b|\boverloaded_error\b/i;
/**
 * 一段错误 / 消息文本里的上游容量码（闭集：quota_exhausted | rate_limited |
 * overloaded）；不是容量类文本 → null。与 diagnoseFailure 的终态容量判定共用
 * 同一份信号表（不复制第二份）；席位侧"最后一条消息是不是服务端报错"走
 * src/application/consultService.js 的 isProviderErrorMessageShape，只看形状、
 * 不读这张表。本地资源额度措辞（磁盘/cgroup/内存）一律不算 provider 容量。
 *
 * @param {unknown} value
 * @returns {"quota_exhausted"|"rate_limited"|"overloaded"|null}
 */
export function providerCapacityCodeOfText(value) {
  if (typeof value !== "string" || value.length === 0) return null;
  if (LOCAL_RESOURCE_LIMIT_SIGNAL.test(value)) return null;
  if (QUOTA_EXHAUSTED_SIGNAL.test(value)) return "quota_exhausted";
  if (RATE_LIMIT_SIGNAL.test(value)) return "rate_limited";
  if (OVERLOADED_SIGNAL.test(value)) return "overloaded";
  return null;
}

function classifyProviderCapacityCode(error) {
  return providerCapacityCodeOfText(error);
}

function findTerminalProviderError(events, expectedRunId) {
  if (typeof expectedRunId !== "string" || expectedRunId.length === 0) return null;
  const terminalIndex = events.findLastIndex(
    (event) => event.type === "run.state_change"
      && event.runId === expectedRunId
      && TERMINAL_STATES.includes(event.to),
  );
  if (terminalIndex < 0 || events[terminalIndex].to !== "failed") return null;
  for (let index = terminalIndex - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event.runId !== expectedRunId || event.type !== "run.error") continue;
    return event.phase === "wait" && typeof event.error === "string" ? event : null;
  }
  return null;
}

// 进程被信号杀死 / 异常退出（C1 新增）："process exited with code N"，N≠0。
// 143=SIGTERM(被杀)，137=SIGKILL(OOM/强杀)，1=通用失败，130=SIGINT。
const CRASH_EXIT_SIGNAL = /exited with code\s+(\d+)/i;
const SIGNAL_NAMES = { 143: "SIGTERM", 137: "SIGKILL", 130: "SIGINT" };

// 第 254 批续修 1：进程型 backend 的 spawn ENOENT。优先用启动错误的结构化事实
// （RunManager 落盘的 errorCode/errorPath）；旧转录只有文本时，只认**整条** Node
// spawn 报文 `spawn <path> ENOENT`（锚定首尾）——路径里碰巧含 ENOENT 的其它失败
// （如 `... helper ENOENT.exe EACCES`）或带前后缀的文本都不算。路径比较用操作系统
// 给的 LOCALAPPDATA（Windows 路径语义、大小写不敏感；取不到就不判）。
const SPAWN_ENOENT_TEXT_RE = /^(?:spawn|spawnSync)[ \t]+([^\r\n]+?)[ \t]+ENOENT$/;
// 两种原因都要说，且谁都不能被断言排除：
//   - MSIX 重定向：WAO 自己的实测环境，只是"可能原因之一"；
//   - cwd 缺失：Node 把 cwd 缺失也报成可执行文件 ENOENT（排障手册 §3.2 判读一）。
const MSIX_LOCALAPPDATA_REDIRECT_FACT =
  "可能原因之一：在 MSIX 打包的宿主（如 Claude 桌面应用）里安装到 %LOCALAPPDATA% 的程序会被"
  + "重定向进应用包——派发进程看得见它，后台 runner（在应用进程树之外启动）看不见；"
  + "用普通安装器装、宿主不是 MSIX 打包应用时可以忽略。把它放到普通目录（如 ~\\.local\\bin），"
  + "并在注册表 binary 写绝对路径。另一种常见原因见排障手册 §3.2 判读一：工作目录已不在"
  + "（旧转录或派发后被删）时，Node 也会把 cwd 缺失报成可执行文件 ENOENT——先核对 cwd 是否还在";
const OWN_NODE_ENOENT_FACT =
  "可执行文件就是 WAO 自己用的那个 node：后台 runner 自己跑在它上面，不会看不见它——"
  + "这类 ENOENT 的常见原因是工作目录已不在（旧转录，或派发后被删）；"
  + "先按排障手册 §3.2 判读一核对 cwd 是否还在";

/**
 * 一条 run.error 上的 spawn 失败机读事实：优先取结构化 errorCode/errorPath（本次起
 * RunManager 落盘），旧转录退到**完整** `spawn <path> ENOENT` 文本。判不出来 → null。
 * @param {unknown} event
 * @returns {{code: string, execPath: string|null}|null}
 */
function spawnFailureFacts(event) {
  if (!event || event.type !== "run.error") return null;
  if (typeof event.errorCode === "string" && event.errorCode.length > 0) {
    const execPath = typeof event.errorPath === "string" && event.errorPath.length > 0
      ? event.errorPath
      : null;
    return { code: event.errorCode, execPath };
  }
  if (typeof event.error !== "string") return null;
  const match = SPAWN_ENOENT_TEXT_RE.exec(event.error);
  return match ? { code: "ENOENT", execPath: match[1].trim() } : null;
}

/**
 * 供上游文本判读（认证/配置冲突）用的报错文本：spawn 失败的报文不是 provider 报文，
 * 里面的路径可能碰巧含 `Unauthorized`、`invalid key` 一类字样——一律不当上游信号。
 * 其余 run.error 原样返回（provider 上游错误照旧判）。
 * @param {unknown} event
 * @returns {string}
 */
function providerSignalTextOf(event) {
  if (spawnFailureFacts(event) !== null) return "";
  return typeof event?.error === "string" ? event.error : "";
}

/**
 * 两个可执行文件路径是否同一个。`/` 开头的按 POSIX 规则（区分大小写），其余按
 * Windows 规则（大小写不敏感）；两边种类不同就不是同一个。
 * @param {unknown} candidatePath
 * @param {unknown} ownExecPath
 * @returns {boolean}
 */
function isSameExecutable(candidatePath, ownExecPath) {
  if (typeof candidatePath !== "string" || candidatePath.trim().length === 0) return false;
  if (typeof ownExecPath !== "string" || ownExecPath.trim().length === 0) return false;
  const a = _comparisonAbsolutePath(candidatePath.trim(), null, { posixPaths: true });
  const b = _comparisonAbsolutePath(ownExecPath.trim(), null, { posixPaths: true });
  if (a === null || b === null || a.startsWith("/") !== b.startsWith("/")) return false;
  try {
    return a.startsWith("/")
      ? posix.resolve(a) === posix.resolve(b)
      : win32.resolve(a).toLowerCase() === win32.resolve(b).toLowerCase();
  } catch {
    return false;
  }
}

/**
 * 路径是否落在环境给的 %LOCALAPPDATA% 之下（Windows 路径语义、大小写不敏感）。
 * 拿不到值、空值、或任一侧不是可比较的绝对路径（裸名字、相对路径、不带盘符的根路径）
 * → false（证明不了就不判）。spawn ENOENT 的判读与 `wao doctor` 的 INFO 共用这一份
 * （不写第二份路径比较）。
 *
 * @param {unknown} candidatePath
 * @param {object} [env] — 默认 process.env
 * @returns {boolean}
 */
export function isPathUnderLocalAppData(candidatePath, env = process.env) {
  if (typeof candidatePath !== "string" || candidatePath.trim().length === 0) return false;
  const rawLocalAppData = env?.LOCALAPPDATA;
  if (typeof rawLocalAppData !== "string" || rawLocalAppData.trim().length === 0) return false;
  const localAppDataPath = _comparisonAbsolutePath(rawLocalAppData.trim(), null);
  const candidate = _comparisonAbsolutePath(candidatePath.trim(), null);
  if (localAppDataPath === null || candidate === null) return false;
  return _isPathAtOrUnder(localAppDataPath, candidate);
}

/**
 * spawn ENOENT 可能原因的可选事实（0 或 1 条）：可执行文件是 WAO 自己的 node →
 * 只给 cwd 判读（后台 runner 自己就跑在它上面，不可能看不见它）；在
 * %LOCALAPPDATA% 下 → MSIX 重定向作"可能原因之一"（两种原因一起说）；其余不加。
 * @param {{code: string, execPath: string|null}|null} facts — spawnFailureFacts 的结果
 * @param {{env?: object, ownExecPath?: string}} options
 * @returns {string|null}
 */
function spawnEnoentPossibleCauseFact(facts, { env = process.env, ownExecPath = process.execPath } = {}) {
  if (facts === null || facts.code !== "ENOENT" || facts.execPath === null) return null;
  if (isSameExecutable(facts.execPath, ownExecPath)) return OWN_NODE_ENOENT_FACT;
  return isPathUnderLocalAppData(facts.execPath, env) ? MSIX_LOCALAPPDATA_REDIRECT_FACT : null;
}

// TD-74 provider 流式中断判据（Lead 定的保守阈值）。
// 死前≥3 条 run.event（排除启动即崩）+ 末段静默≥120s（排除活动密集的真崩）。
const PROVIDER_DISCONNECT_MIN_EVENTS = 3;
const PROVIDER_DISCONNECT_SILENCE_MS = 120_000;

// zcode 静默收口文案 → provider_disconnect。zcode 车道上游额度窗口用尽时模型流停下来，
// 收口本身不带上游原因；backend 自 2026-10-15 起消费 `v4/telemetry/event` 通知里的
// model.request.status，链尾已知时在文案末尾追加有界上游摘要（见 parseUpstreamSummary
// ——摘要的升级/归类规则见 diagnoseFailureInner 的 4.4/4.6 槽注释）。backend 在静默
// 到点后有界收口，run.error(phase:wait) 的文案由控制面自己写、以三道门之一开头
//（src/backends/zcode.js closeGate 文案）。锚定前缀 = 只匹配这三道门的原文案，
// 不匹配恰好引用这些句子的其它错误；gate 名沿用 backend 的 closeGate 闭集。
const SILENT_CLOSEOUT_GATES = Object.freeze([
  { gate: "silent_timeout", re: /^silent timeout: no turn parts observed within / },
  { gate: "zero_part", re: /^zcode thinking budget exceeded \(no turn parts observed for / },
  { gate: "stalled", re: /^zcode turn stalled \(/ },
]);
// 静态门名事实（闭集映射，无原文回显）。
const SILENT_CLOSEOUT_GATE_FACTS = Object.freeze({
  silent_timeout: "silent_timeout 门：silentTimeout 到点仍零 turn part",
  zero_part: "zero_part 门：零 part 阶段思考预算拍数用尽（silentTimeout 缺席）",
  stalled: "stalled 门：已有产出后的停滞预算到点",
});

// 决定 0117：三道门收口文案里「快照请求在途未应答」段（backend 生成，置于上游
// 摘要之前）。诊断只取段里的整数秒数，不回显原文。
const ZCODE_POLL_UNANSWERED_RE = /; session\/messages unanswered for (\d+)s/;
// 同段固定句式事实（unknown 归类与 evidence_passed_backend_failed 的补充事实共用）。
const zcodePollUnansweredFact = (seconds) => ({
  eventType: "run.error",
  fact: `收口时 app-server 已 ${seconds} 秒没有应答 session/messages（会话快照请求），会话的真实状态未知`,
});

// kimi-web 静默收口文案 → 逐门判定（src/backends/kimiWeb.js 的收口门文案）。kimi-web
// 车道的 turn 迟迟没有进展时 backend 有界收口，run.error(phase:wait) 的文案由控制面
// 自己写、以门表前缀开头。收口本身不带上游原因；收口时 serve 有没有被问到、当时怎么
// 答，决定能写哪些事实、归哪一类：
//   - turn 一直没出现（silentTimeout 到点 / silentTimeout 缺席时的拍数兜底）：收口时
//     没有向 serve 取证——上游拒绝、serve 未受理与网络中断在转录内无法区分；
//   - 停滞到点且 serve 作证本轮不活跃 → provider_disconnect（serve 的状态已知）；
//   - 停滞到点且 serve 不应答 → unknown（真挂死与探针失败在转录内无法区分，不冒充
//     已知的 provider 侧中断）；
//   - serve 一直作证本轮在跑、输出不增长到封顶 → provider_disconnect；
//   - 两道历史门（8 拍无增长 / 不带证词子句的自适应停滞）：收口时不问 serve。
// 锚定前缀 = 只匹配这些收口文案的开头，不匹配恰好引用这些句子的其它错误；带
// attestation 子句的两道停滞门必须排在历史兜底门之前（它们同以 silent stretch 开头）。
// 静态事实句是闭集映射，无原文回显（毫秒读数与拍数不进证据）。
const KIMI_WEB_SILENT_CLOSEOUT_NO_CAUSE = "收口本身不带上游原因";
const KIMI_WEB_SILENT_CLOSEOUT_TURN_ABSENT_NO_CAUSE =
  "收口本身不带上游原因——上游拒绝、serve 未受理与网络中断在本转录内无法区分";
const KIMI_WEB_SILENT_CLOSEOUT_GATES = Object.freeze([
  {
    gate: "silent_timeout",
    category: "provider_disconnect",
    re: /^silent timeout: turn for this prompt not observed within /,
    fact: "silentTimeout 到点仍未见本轮 turn（turn 一直没有出现）",
    causeFact: KIMI_WEB_SILENT_CLOSEOUT_TURN_ABSENT_NO_CAUSE,
  },
  {
    gate: "turn_absent",
    category: "provider_disconnect",
    re: /^turn stalled \(no progress\): turn not observed for /,
    fact: "silentTimeout 缺席时无进展拍数兜底到点仍未见本轮 turn",
    causeFact: KIMI_WEB_SILENT_CLOSEOUT_TURN_ABSENT_NO_CAUSE,
  },
  {
    gate: "stalled_attestation_inactive",
    category: "provider_disconnect",
    re: /^turn stalled \(no progress\): silent stretch [^\r\n]*attestation: inactive\b/,
    fact: "停滞到点时 serve 作证本轮已不活跃",
    causeFact: KIMI_WEB_SILENT_CLOSEOUT_NO_CAUSE,
  },
  {
    gate: "stalled_attestation_unavailable",
    category: "unknown",
    re: /^turn stalled \(no progress\): silent stretch [^\r\n]*attestation: unavailable\b/,
    fact: "停滞到点时 serve 不应答，serve 的状态未知",
    causeFact: KIMI_WEB_SILENT_CLOSEOUT_NO_CAUSE,
  },
  {
    gate: "serve_attested_cap",
    category: "provider_disconnect",
    re: /^turn stalled: serve-attested silence since the last output growth exceeded the /,
    fact: "serve 一直作证本轮在跑，但输出一直不增长，直到封顶",
    causeFact: KIMI_WEB_SILENT_CLOSEOUT_NO_CAUSE,
  },
  {
    gate: "legacy_poll_no_growth",
    category: "provider_disconnect",
    re: /^turn stalled \(no progress\): turn state unchanged and no steps\/frames growth for /,
    fact: "8 拍无增长的停滞到点（历史门，收口时没有向 serve 取证）",
    causeFact: KIMI_WEB_SILENT_CLOSEOUT_NO_CAUSE,
  },
  {
    gate: "legacy_adaptive_budget",
    category: "provider_disconnect",
    re: /^turn stalled \(no progress\): silent stretch /,
    fact: "自适应预算的停滞到点（历史门，文案不带证词子句，收口时没有向 serve 取证）",
    causeFact: KIMI_WEB_SILENT_CLOSEOUT_NO_CAUSE,
  },
]);

// TD-354（第 124 批）：kimi-web 上游服务端失败 → provider_disconnect。真实样本
// （kimi-web 车道 11-19、11-20 两次撞上 Kimi 服务端故障）：turn 以 outcome=failed
// 收口时，backend 的 turnFailureText 把轮 error 的 code/message 拼成
// run.error(phase:wait)：
//   "kimi turn failed (turn <turnId>, error: provider.api_error: <上游报文>)"
// 这类 run 此前落 no_effect/unknown，读不出这是服务商故障。识别边界刻意收紧：
//   - 只认 phase === "wait"（真实样本都在 wait；spawn 等阶段不认）；
//   - 整条字符串必须就是控制面自己写的这句话：前缀锚定在开头，码恰为
//     provider.api_error，码后只能是 ": " + 报文直到收尾 ")"，或紧跟 ")" 且
//     字符串到此结束；报文部分允许换行（kimi 的 message 被原样拼入，JSONL 也
//     原样保留）。截断（少了收尾 ")"）、")" 后还有附文、带外层前缀的改写都不认
//     （宁漏贴勿误贴）。
// 诚实上限：kimiWeb 的 turnErrorText 会把「只有 message、没有 code」的错误拼成
// 与 code+message 相同的文本，因此本规则无法区分二者——这种文本若恰好以
// "provider.api_error: " 开头会被当作真实错误码；同理，报文自身含 ")" 且整串仍以
// ")" 结尾时，无法与 formatter 的收尾 ")" 区分。本批只收紧可判读的形状，不改
// 格式器，也不为此新增信号。
// 其它码（限流、鉴权等）没有样本，不猜、保持既有归类（例如带 429 正文的文案照旧
// 归 provider_capacity）。绑定本运行最后一条 run.error（与 zcode/deepseek-acp
// 上游识别同一口径）。证据只写固定事实，不回显上游报文原文。
const KIMI_WEB_PROVIDER_API_ERROR_SIGNAL =
  /^kimi turn failed \(turn [^()\r\n]*, error: provider\.api_error(?:\)|: [\s\S]*\))$/;
const KIMI_WEB_PROVIDER_API_ERROR_FACT = "kimi 上游返回 provider.api_error（服务端错误）";

// zcode 本轮失败的固定文案（backend 自己写的收口句）：
//   - step-finish reason error（3.18 路径，part 不带错误明细）；
//   - 本轮主轮请求 failed 且上游不会重试（第 122 批 TD-359：retryable:false 或
//     attempt 已到 maxAttempts 时几秒内收口，见 src/backends/zcode.js）。
// 两者都可能带尾部上游摘要；摘要的升级/归类见 4.4/4.6 槽。
const ZCODE_TURN_FAILED_SIGNAL = /^zcode turn failed \(step-finish reason error/;
const ZCODE_UPSTREAM_FAILURE_SIGNAL =
  /^zcode turn failed \(upstream main-turn request failed and will not be retried\)/;

// deepseek-acp 报出的上游传输失败 → provider_disconnect。prompt 轮在 harness 内部
// 失败、其到 DeepSeek 上游的传输断掉时，dsh 以 JSON-RPC 错误回绝 session/prompt；
// 文案前两段由控制面自己拼（src/backends/deepSeekAcp.js：promptPromise 收口写
// "deepseek-acp session/prompt failed: "，processFrame 的 reject 写 "deepseek-acp
// JSON-RPC error -32603: "），其后才是上游报文。锚定 = 这两个控制面段 + 实测内部
// 错误码 -32603，报文侧只认同一行内的 "transport failed" 标记（真实样本
// run_20261030122044630xal92g："Internal error: turn failed: DeepSeek Messages
// transport failed"）。同前缀的 "stream: duplicate message_start" 等其它 -32603
// 报文不匹配——那是流协议异常，不是传输失败，照原路径走（宁漏贴勿误贴）。
// 证据只写 DEEPSEEK_ACP_TRANSPORT_FAILED_FACTS 的固定短语，不回显上游报文原文。
const DEEPSEEK_ACP_TRANSPORT_FAILED_SIGNAL = /^deepseek-acp session\/prompt failed: deepseek-acp JSON-RPC error -32603: [^\r\n]*transport failed/;
const DEEPSEEK_ACP_TRANSPORT_FAILED_FACTS = Object.freeze([
  "deepseek-acp 本轮 prompt 请求以 JSON-RPC 内部错误（-32603）失败，harness 报文带 transport failed 标记——其到上游的传输断了，run 以 failed 终态",
  "上游（provider 侧）传输失败由 harness 明确报告；网络中断与 provider 侧断流等更细原因在本转录内无法区分（provider 流中断）",
]);

// 连不上上游的网络不可达信号 → provider_disconnect。真实转录 9 例（2026-11-07
// 批）全部被误读成 crash / no_effect，原话形如：claude-code "API Error: Can't
// reach the API server — check your internet or DNS (ENOTFOUND)"；kimi-web
// "fetch failed"、"kimi turn failed (turn state=failed, error: OAuth request
// to https://auth.kimi.com/api/oauth/token failed: fetch failed: Connect
// Timeout Error …)。2026-12-15 deepseek-acp 转录只有 `Request timed out.:
// Connect Timeout Error`、前面没有 fetch failed——同一条信号也认 connect
// timeout error（不认单独 timed out，本地命令超时也会这么说）。信号闭集
// （大小写不敏感、按词边界）：DNS 解析失败（ENOTFOUND / EAI_AGAIN /
// getaddrinfo）、连接被拒或被断（ECONNREFUSED / ECONNRESET）、连接超时
// （ETIMEDOUT / Connect Timeout Error）、请求未发出（fetch failed / Can't
// reach the API server）。只绑定本运行最后一条 run.error（与其它 4.6 槽规则
// 同一绑定）；事实为固定句式，不回显错误原文。
const NETWORK_UNREACHABLE_SIGNAL =
  /\b(?:enotfound|eai_again|getaddrinfo|econnrefused|econnreset|etimedout|connect\s+timeout\s+error|fetch\s+failed|can't\s+reach\s+the\s+api\s+server)\b/i;
const NETWORK_UNREACHABLE_FACT =
  "运行时报告连不上上游（DNS 解析失败、连接被拒、连接超时或请求未发出）——本机网络中断与上游不可达在本转录内无法区分（provider 流中断）";

// 上游内容策略拒绝（真实 OpenAI 文案："This content was flagged for possible
// cybersecurity risk"）→ provider_policy/content_flagged。只认本运行最后一条
// run.error；固定事实不回显原文，已有产出也不能再把它吞成通用后端失败。
const PROVIDER_CONTENT_FLAGGED_SIGNAL = /\bcontent was flagged\b|\bflagged for possible cybersecurity risk\b/i;
const PROVIDER_CONTENT_FLAGGED_FACT = "provider content policy flagged the request (content_flagged)";

// MiniMax Code 上游断开（真实 run.error：`BYOK provider minimax_api upstream error:
// terminated`）→ provider_disconnect；只认这个完整形状，不泛匹配 terminated。
const MINIMAX_UPSTREAM_TERMINATED_SIGNAL = /\bupstream error: terminated\b/i;
const MINIMAX_UPSTREAM_TERMINATED_FACT =
  "上游连接在传输中被断开（upstream error: terminated）——本转录内无法再细分网络中断与 provider 侧断流（provider 流中断）";

// zcode 收口/失败文案末尾的上游主轮请求摘要（backend summarySuffix 生成，格式
// 锚定在句尾）：`; upstream: last main-turn request <status> (statusCode N,
// attempt A/M)`——statusCode 段与 attempt 段按已知性取舍。解析只读这一段，只
// 取闭集 status 与整数；解析不出 = 当作没有摘要，走既有路径。
const UPSTREAM_SUMMARY_STATUS_SET = new Set([
  "model_request_started",
  "model_request_completed",
  "model_request_failed",
  "model_retry_scheduled",
  "model_stream_stalled",
]);
const UPSTREAM_SUMMARY_RE = /; upstream: last main-turn request ([a-z_]+?)(?: \(([^()]*)\))?$/;

/**
 * 解析 zcode 收口文案末尾的上游摘要。只接受 backend 生成过的三种形状（带
 * statusCode+attempt / 仅 attempt / 仅 status）；闭集外的 status、越界的
 * statusCode、认不出的括号内容一律返回 null（fail-closed，不当摘要消费）。
 * @param {string} error - run.error 文本
 * @returns {{status: string, statusCode: number|null, attempt: number|null, maxAttempts: number|null}|null}
 */
function parseUpstreamSummary(error) {
  if (typeof error !== "string") return null;
  const m = error.match(UPSTREAM_SUMMARY_RE);
  if (!m || !UPSTREAM_SUMMARY_STATUS_SET.has(m[1])) return null;
  const summary = { status: m[1], statusCode: null, attempt: null, maxAttempts: null };
  if (m[2] === undefined) return summary;
  const codeMatch = m[2].match(/^statusCode (\d+)(?:, attempt (\d+)\/(\d+))?$/);
  const attemptMatch = m[2].match(/^attempt (\d+)\/(\d+)$/);
  if (codeMatch) {
    const statusCode = Number(codeMatch[1]);
    if (statusCode < 100 || statusCode > 599) return null;
    summary.statusCode = statusCode;
    if (codeMatch[2] !== undefined) {
      summary.attempt = Number(codeMatch[2]);
      summary.maxAttempts = Number(codeMatch[3]);
    }
    return summary;
  }
  if (attemptMatch) {
    summary.attempt = Number(attemptMatch[1]);
    summary.maxAttempts = Number(attemptMatch[2]);
    return summary;
  }
  return null;
}

/**
 * 剥掉 zcode 收口/失败文案末尾的上游摘要段。只剥 parseUpstreamSummary 认得出、
 * 锚定在句尾的那一段（backend summarySuffix 生成）；标记子串之后不是合法摘要
 * 时原文不动。通用文本规则（PROVIDER_DENIAL_SIGNALS / AUTH_SIGNAL / 终态额度
 * 匹配）一律对剥离结果匹配——摘要里的 "statusCode 401" 是控制面自己的投影，
 * 不是上游发来的错误文本；不是摘要的文本照常参与匹配。
 * @param {string} text
 * @returns {string}
 */
function stripUpstreamSummary(text) {
  if (parseUpstreamSummary(text) === null) return text;
  return text.slice(0, text.match(UPSTREAM_SUMMARY_RE).index);
}

// 摘要事实句（闭集字段拼接，无原文回显）。两副面孔：
//   - disconnect 版：归 provider_disconnect 时用——剩余原因不可区分的收尾成立；
//   - 中性版：链尾 started/completed、照原路径走时附加——只陈述链尾，不断言
//     流中断（请求已完成、轮次却失败不是"流中断"）。
function upstreamDetailText(u) {
  return u.statusCode !== null
    ? `（statusCode ${u.statusCode}${u.attempt !== null ? `，attempt ${u.attempt}/${u.maxAttempts}` : ""}）`
    : u.attempt !== null ? `（attempt ${u.attempt}/${u.maxAttempts}）` : "";
}
function upstreamRecoveredNote(u) {
  return u.status === "model_request_started" || u.status === "model_request_completed"
    ? "（链尾已见 started/completed——此前的失败若有过即已恢复，不当根因）"
    : "";
}
function upstreamDisconnectFact(u) {
  return `上游主轮请求摘要：最后状态 ${u.status}${upstreamDetailText(u)}${upstreamRecoveredNote(u)}；剩余原因在本转录内无法进一步区分（provider 流中断）`;
}
function upstreamNeutralFact(u) {
  return `上游主轮请求摘要：最后状态 ${u.status}${upstreamDetailText(u)}${upstreamRecoveredNote(u)}`;
}

/**
 * 诊断一个 run transcript 的失败原因。只给证据，不给处方。
 *
 * The return carries `code` — a nullable closed-set diagnosis code, admitted
 * only for an exact category/code pair in CATEGORY_CODE_SETS. The caller never
 * receives a raw provider-message echo.
 *
 * @param {Array} events - run transcript 事件数组（按时间序）。
 * @param {string} [expectedRunId] - the runId the caller requested. Binds
 *   control-plane failure classifications so cross-run events cannot pollute
 *   this run's diagnosis.
 * @param {{env?: object}} [options] - 第 254 批：环境事实来源（不传 = process.env）。
 *   只读用来判 spawn ENOENT 的可执行文件是否在 %LOCALAPPDATA% 下；不回显任何值。
 * @returns {{category: string, code: string|null, evidence: Array<{eventType: string, fact: string}>}}
 *   category 必属 DIAGNOSIS_CATEGORIES 闭集。
 *   code 仅 coded category 非 null，且必须通过 category-code pair 校验。
 *   evidence 是事实证据（eventType 指向源事件，fact 陈述具体事实）。
 */
export function diagnoseFailure(events, expectedRunId, options) {
  const { basisEvent, ...diagnosis } = diagnoseFailureDetailed(events, expectedRunId, options);
  return diagnosis;
}

/**
 * 与 diagnoseFailure 同一次判定，但只带 `category`、过了成对校验的 `code` 与
 * `basisEvent`（不带 evidence）：判为 provider_capacity 时，basisEvent 是判定所依据的
 * 那条绑定本 runId 的 run.error——终局 provider 错误（终态 failed 转移之前最近的一条），
 * 或 zcode 上游摘要升级所绑定的本运行最后一条 run.error；其余结论为 null。额度结论
 * 有这两条来路，只认前一条会把依据事件认错，所以由判定本身记下是哪一条。只供只读
 * 消费方取这条事件的时刻（Owner 读模型的额度证据）；事件文本不得对外透出。
 *
 * @param {Array} events
 * @param {string} [expectedRunId]
 * @param {{env?: object}} [options] — 同 diagnoseFailure
 * @returns {{category: string, code: string|null, basisEvent: object|null}}
 */
export function diagnoseFailureWithBasis(events, expectedRunId, options) {
  const { category, code, basisEvent } = diagnoseFailureDetailed(events, expectedRunId, options);
  return { category, code, basisEvent };
}

/**
 * 判定的唯一来源：diagnoseFailureInner 的结果，加上过了成对校验的 code 与依据事件。
 * 两个导出各自从它取，永不各自判定。
 *
 * Fail closed: a closed-set code is surfaced ONLY for a valid (category, code)
 * pair — provider_auth carries a PROVIDER_DIAGNOSIS_CODES member, and no_effect
 * carries the M12-21 completed_empty machine fact. Anything else (a branch that
 * forgot its code, a wrong-category pairing, an attacker-controlled value)
 * collapses to null. The wire projections (run_diagnose / run_await_result) use
 * the SAME isValidDiagnosisCode pair check, so completed_empty reaches a Lead as
 * code=no_effect/completed_empty on the wire (category=no_effect), derived from
 * the single DIAGNOSIS_CODES SSOT — never a raw provider payload echo.
 *
 * @returns {{category: string, code: string|null, evidence: object[], basisEvent: object|null}}
 */
function diagnoseFailureDetailed(events, expectedRunId, options) {
  const { basisEvent = null, ...raw } = diagnoseFailureInner(events, expectedRunId, options);
  return { ...raw, code: kernelDiagnosisCode(raw.category, raw.code), basisEvent };
}

/**
 * Kernel-safe closed-set code projection via the (category, code) pair check.
 * Allows the provider code for provider_auth and completed_empty for no_effect;
 * null otherwise. The wire projections share this exact pair discipline.
 * @param {string} category
 * @param {string|null|undefined} code
 * @returns {string|null}
 */
function kernelDiagnosisCode(category, code) {
  return isValidDiagnosisCode(category, code) ? code : null;
}

function diagnoseFailureInner(events, expectedRunId, options = {}) {
  const env = options?.env ?? process.env;
  const raw = Array.isArray(events) ? events : [];
  const hasValidExpectedRunId = typeof expectedRunId === "string" && expectedRunId.length > 0;
  // R20 (TD-128 M4)：提供了合法 expectedRunId 时，全部失败分类事实（state/
  // stop·aborted·timeout·budget·scorecard·evidence_audit·run.event 活动，以及
  // auth/config/capacity/crash 的 run.error 匹配）只从该 runId 的信封绑定事件
  // 读取——尾部追加的外 run 伪终态/伪 401/伪 scorecard 行不再抢分类或翻转
  // 状态。既有绑定事实（isolation_violation/delivery_failed/completed_marker/
  // findTerminalProviderError）的逐事件 runId 检查在过滤后恒等保留（fail-closed
  // 门语义不变）。legacy 行为选择（锚点复核既有语义后取 boundReportScope 语义，
  // metrics.js 单一定义处）：全无信封的 pre-envelope transcript 保持历史分类
  // 读法（frictionLog TD-92 契约钉住——debug 模式对无信封失败 transcript 仍要
  // 分类写档）；任一事件带信封即严格绑定，零绑定事件（信封存在但全不可归属）
  // → 复用既有空输入降级 { category:"unknown" }，不 throw（诊断只给证据，宁
  // 缺勿错归）。expectedRunId 缺省/无效：保持历史无绑定读法（既有调用方契约
  // 不变）。
  const evs = hasValidExpectedRunId
    ? (boundReportScope(raw, expectedRunId) ?? raw)
    : raw;
  // 空输入：无法判断发生了什么 → unknown。
  if (evs.length === 0) return { category: "unknown", evidence: [] };
  const state = findState(evs);

  // M12-13: consume an isolation violation ONLY when it carries the safe
  // structured code "workdir_escape" (string, top-level durable fact — the
  // transcript spreads event payloads flat). A malformed/missing code or an
  // unknown value is NOT this diagnosis — the safe-code check keeps the signal
  // type-bound, matching the readiness projection's safe closed set.
  const isolationViolation = hasValidExpectedRunId
    ? findBoundIsolationViolation(evs, expectedRunId)
    : undefined;
  if (isolationViolation) {
    // M12-14: the fact wording is reason-aware. Only an exact closed-set
    // reason selects its wording (confirmed-outside reasons may say
    // "outside"; correlation/physical-unresolved reasons state a confirmation
    // failure instead). A historical reason-absent or malformed reason falls
    // back to the generic fact — it never invents "outside" and the raw
    // malformed value is never echoed. A physical_unresolved reason also names
    // the filesystem error code, and only when it is a closed-set member.
    return {
      category: "workdir_escape",
      evidence: [{
        eventType: "run.isolation_violation",
        fact: factForIsolationViolation(
          isolationViolation.reason,
          isolationViolation.errorCode,
          isolationViolation,
          { worktreeRoot: findBoundWorktreeRoot(evs, expectedRunId) },
        ),
      }],
    };
  }

  // 第 331a 批：worker 按交付合同停手并等待 Lead 决定——具名诊断（control_plane），
  // 不与 unknown / delivery_packaging_failed 混淆。只认有效 expectedRunId 绑定的终态。
  if (hasValidExpectedRunId && isWorkerQuestionTerminal(evs, expectedRunId)) {
    const question = projectWorkerQuestion(evs, expectedRunId);
    const kindFact = question === null ? "" : ` (kind=${question.kind})`;
    return {
      category: "worker_question",
      evidence: [{
        eventType: "run.worker_question",
        fact: `worker stopped and asked the Lead for a decision${kindFact} — read its final message for the question`,
      }],
    };
  }

  // M11-8C closeout (Gap B + final gate): a durable run.delivery_failed means
  // the WAO control plane could not package the delivery. This is checked
  // BEFORE the completed-state short circuit (a delivery run may
  // terminal=completed then fail packaging). 第 243 批（续修）：empty_diff（这一轮
  // 没有改动可交付）不是"提交建不出来"——事实文案跟着闭集码分开说（见下）。
  // FAIL-CLOSED BINDING: a delivery
  // failure is consumed ONLY when a valid expectedRunId is provided AND the
  // event's runId matches it. When expectedRunId is missing/invalid, NO
  // run.delivery_failed is consumed — an unbound caller must never attribute a
  // delivery failure (defends against cross-run pollution in concatenated/
  // corrupt transcripts). The signal uses only the safe event TYPE (no
  // message/path/code echo). No prescription/retry.
  const deliveryFailed = hasValidExpectedRunId
    ? evs.find((e) => e.type === "run.delivery_failed" && e.runId === expectedRunId)
    : undefined;
  if (deliveryFailed) {
    // 闭集标记 workerDeclared（runManager 在空 diff + worker 按角色合同上报越界
    // 停手时写入）：追加一条静态事实——"明确拒绝并说明了原因"≠"什么都没做"。
    // 只认闭集值、只出固定文案（路径与理由仍不回显，Lead 经 collect 读原文）。
    const declaredStop = deliveryFailed.workerDeclared === "scope_expansion_required";
    // 第 243 批（续修）：事实文案跟着**打包失败的码**说。empty_diff（空 diff，这一轮没有改动
    // 可交付）不是"控制面建不出提交"，两者分开说；其他码（含缺失/未知）照旧那一句。码只与
    // 闭集成员比较，不回显原始值。
    const packagingFact = deliveryFailed.deliveryCode === "empty_diff"
      ? "delivery packaging failed (empty_diff): this round had no changes to deliver"
      : "delivery packaging failed (control-plane-owned commit could not be created)";
    // 打包环境类别同理：闭集 errorClass → 固定文案事实（键集与
    // src/deliveryErrorClass.js 对账）；未知/缺失值不出附加事实。只认自有键：
    // transcript 里的 "constructor"、"__proto__" 之类不得取到继承属性。
    const errorClassFact = typeof deliveryFailed.errorClass === "string"
      && Object.hasOwn(DELIVERY_ERROR_CLASS_FACTS, deliveryFailed.errorClass)
      && typeof DELIVERY_ERROR_CLASS_FACTS[deliveryFailed.errorClass] === "string"
      ? DELIVERY_ERROR_CLASS_FACTS[deliveryFailed.errorClass]
      : undefined;
    return {
      category: "delivery_packaging_failed",
      evidence: [
        { eventType: "run.delivery_failed", fact: packagingFact },
        ...(declaredStop
          ? [{ eventType: "run.delivery_failed", fact: "worker stopped on purpose and reported SCOPE_EXPANSION_REQUIRED (role-contract stop, not an idle run) — read its final message for the path and reason" }]
          : []),
        ...(errorClassFact
          ? [{ eventType: "run.delivery_failed", fact: errorClassFact }]
          : []),
      ],
    };
  }

  // M12-21: completed-empty truth (provider-neutral). A backend COMPLETION
  // that produced NO usable model effect must not read as an ordinary
  // completed run — a Lead must never mistake "runtime exited 0 after doing
  // no model work" for a valid completed review or delivery. Usable effect =
  // non-blank assistant text, command activity, file-written evidence, or
  // tool use/result. Runtime init / thinking / (zero- or non-zero) usage
  // metrics are TRANSPORT activity (the runtime initialized/streamed) but NOT
  // usable effect. A minimal synthetic stub with no transport activity is NOT
  // completed-empty (no evidence the backend even ran) — it stays "none",
  // preserving the m12-9 completed contract. Both reach state=completed here:
  // the parser-done(completed) path and the process exit-code-0 fallback.
  // Closed-set code "completed_empty"; no provider text/argv/path/prompt is
  // exposed.
  //
  // M12-21B gap #1 / M12-21C trust boundary: consume the durable marker FIRST,
  // but ONLY under a fail-closed run binding. RunManager persists
  // completionMarker on the accepted run.completed fact — the closed-set
  // completed_empty value ProcessBackend stamps when a completion did no
  // usable model work. It is a control-plane fact, so it is consumed ONLY when
  // a valid expectedRunId is provided AND the run.completed event's runId
  // matches it — same fail-closed shape as run.delivery_failed /
  // run.isolation_violation above. No expectedRunId, a cross-run marker
  // (runId !== expectedRunId), a missing runId, or an unknown marker value
  // must NOT drive no_effect/completed_empty: an unbound caller must never
  // attribute completed-empty, defending against cross-run pollution in
  // concatenated/corrupt transcripts. The evidence-based retrofit below is
  // retained exactly as before for historical transcripts without a bound
  // marker (it does not consult completionMarker).
  if (state === "completed") {
    const completedMarkerFact = hasValidExpectedRunId
      ? evs.find(
        (e) => e.type === "run.completed"
          && e.runId === expectedRunId
          && e.completionMarker === "completed_empty",
      )
      : undefined;
    if (completedMarkerFact) {
      return {
        category: "no_effect",
        code: "completed_empty",
        evidence: [{
          eventType: "run.completed",
          fact: "worker completed with no usable effect (durable completionMarker=completed_empty)",
        }],
      };
    }
    const a = assessRunEvidence(evs);
    const hasUsableEffect = a.hasAssistantText || a.hasAnyEvidence;
    if (!hasUsableEffect && a.hasTransportActivity) {
      return {
        category: "no_effect",
        code: "completed_empty",
        evidence: [{
          eventType: "run.state_change",
          fact: `worker completed with no usable effect: transport activity observed (${a.activityEventCount} activity event(s)) but no assistant text, command activity, file write, or tool use`,
        }],
      };
    }
    return { category: "none", evidence: [] };
  }

  const evidence = [];

  // 0.4) permission_denied（第 299 批）：antigravity-cli headless 轮被 harness 权限策略
  //      拒绝动作后整轮收口——控制面自己写的整句落在本运行最后一条 run.error。排在
  //      config/auth/capacity 文本规则之前：被拒目标的原话是外来文本，路径里可能带
  //      "error401" 或 quota 字样，不能让更宽的文本规则把这句抢成 provider_auth /
  //      provider_capacity。证据写被拒动作（有原话时写清理过的目标），不回显整句原文；
  //      与 4.4 同一做法，有通过的证据审计时补「有产出」事实。
  //      TD-360：终局错误 = 本运行最后一条 run.error（选择时不按 error 类型过滤——不
  //      跳过其后只有结构化字段的 run.error；它不是字符串时后续文本规则按无文本处理）。
  let lastErrorEvent = null;
  for (let i = evs.length - 1; i >= 0; i -= 1) {
    const e = evs[i];
    if (e.type === "run.error") { lastErrorEvent = e; break; }
  }
  const lastErrorText = typeof lastErrorEvent?.error === "string" ? lastErrorEvent.error : "";
  if (state === "failed" && lastErrorText.startsWith(ANTIGRAVITY_PERMISSION_DENIED_PREFIX)) {
    evidence.push({ eventType: "run.error", fact: permissionDeniedFact(lastErrorText, env) });
    if (evs.some((e) => e.type === "run.evidence_audit" && e.passed === true)) {
      evidence.push({ eventType: "run.evidence_audit", fact: EVIDENCE_PASSED_AUDIT_FACT });
    }
    return { category: "permission_denied", evidence };
  }

  // 0) TD-99 legacy 兼容：旧双终态 transcript（aborted 先 claim 成功，failed 被 race 写入覆盖）。
  //    新世界不会产生双终态（first-terminal-wins），这只出现在历史 transcript。
  //    窄兼容规则（全部满足才按 legacy aborted_manual 解释）：
  //      - 有明确 stop_requested 或 run.aborted 证据
  //      - terminal state_change 至少两条（双终态特征）
  //      - 第一条 terminal state_change.to === "aborted"（aborted 是真正意图，先到达）
  //      - 不存在 run.state_change_rejected（新世界 rejected 的不归此路径）
  //    findState 仍返回 last-wins（不改），但诊断按 legacy 给 aborted_manual。
  const stopRequestedLegacy = evs.find((e) => e.type === "run.stop_requested");
  const abortedLegacy = evs.find((e) => e.type === "run.aborted");
  if (stopRequestedLegacy || abortedLegacy) {
    const terminalChanges = evs.filter((e) => e.type === "run.state_change" && TERMINAL_STATES.includes(e.to));
    const hasRejected = evs.some((e) => e.type === "run.state_change_rejected");
    if (terminalChanges.length >= 2 && terminalChanges[0].to === "aborted" && !hasRejected) {
      const source = stopRequestedLegacy ?? abortedLegacy ?? terminalChanges[0];
      evidence.push({
        eventType: source.type,
        fact: `被显式中止（reason=${source.reason ?? "unknown"}）[legacy 双终态兼容]`,
      });
      return { category: "aborted_manual", evidence };
    }
  }

  // 1) aborted_manual：显式 stop/abort，且当前终态确实是 aborted。
  //    TD-99：failed/completed/timed_out 已赢时，迟到的 run.stop_requested 不得抢分类——
  //    只有 findState==="aborted" 才归 aborted_manual。无 state_change 的旧 transcript
  //    若 legacy fallback 推出 aborted（run.aborted/run.stop_requested 兜底），也保留。
  const stopRequested = evs.find((e) => e.type === "run.stop_requested");
  const aborted = evs.find((e) => e.type === "run.aborted");
  const abortedChange = evs.find((e) => e.type === "run.state_change" && e.to === "aborted");
  if (state === "aborted" && (stopRequested || aborted || abortedChange)) {
    const source = stopRequested ?? aborted ?? abortedChange;
    evidence.push({
      eventType: source.type,
      fact: `被显式中止（reason=${source.reason ?? "unknown"}）`,
    });
    return { category: "aborted_manual", evidence };
  }

  // 1) config_conflict（C2）：配置层冲突（API key 与登录打架等）。
  //    必须在 provider_auth 之前判——配置冲突的 error 也常含 "auth"/"API_KEY" 字样，
  //    但本质是配置问题不是认证失败。真实例：ANTHROPIC_API_KEY takes precedence。
  //    第 254 批续修 1：spawn 失败的报文不参与这里与下面两条上游文本判读——
  //    报文里的路径可能碰巧含关键词（如目录名 Unauthorized），那不是 provider 报文。
  const configError = evs.find(
    (e) => e.type === "run.error" && CONFIG_CONFLICT_SIGNAL.test(providerSignalTextOf(e)),
  );
  if (configError) {
    evidence.push({ eventType: "run.error", fact: `配置冲突：${configError.error}` });
    return { category: "config_conflict", evidence };
  }

  // 1.5) zcode 摘要的事实准备（只绑定真正终局的那条错误）：摘要只在**本运行
  //      最后一条** run.error 是带摘要的 zcode 收口/失败文案时才算数——较早的
  //      带摘要收口不抢其后真终局错误（认证/额度文本、进程退出等）的分类。升级
  //      动作在 4.4 槽执行（后于通用文本规则与既有终局原因、先于
  //      evidence_passed_backend_failed）；不升级的归类在 4.6 槽，4.6 的收口
  //      门表规则（zcode、kimi-web）同样只认 lastErrorEvent。
  //      通用文本规则（denial/auth/终态额度）一律对 stripUpstreamSummary 之后
  //      的文本匹配——不靠排序防止摘要里的 401 被误抢。
  //      终局错误（lastErrorEvent / lastErrorText 已在 0.4 槽取好）的 error 不是
  //      字符串或缺失时，后续文本规则一律按「没有可匹配的文本」处理——不读对象
  //      字段、不抛错、不匹配，也不得跳回更早一条错误。
  const lastUpstream = lastErrorEvent !== null
    && (SILENT_CLOSEOUT_GATES.some((g) => g.re.test(lastErrorText))
      || ZCODE_TURN_FAILED_SIGNAL.test(lastErrorText)
      || ZCODE_UPSTREAM_FAILURE_SIGNAL.test(lastErrorText))
    ? parseUpstreamSummary(lastErrorText)
    : null;
  // 未被升级/流中断消费的中性摘要事实：链尾 started/completed（请求已完成、轮次
  // 却失败）时收口走原路径，结论只附这条事实——只陈述链尾，不断言流中断。
  const pendingUpstreamFact = lastUpstream !== null
    && (lastUpstream.status === "model_request_started" || lastUpstream.status === "model_request_completed")
    ? { eventType: "run.error", fact: upstreamNeutralFact(lastUpstream) }
    : null;

  // 2) provider_auth：真正的 401/身份验证/unauthorized/无效 key（最优先，常见且确定）。
  // M12-6 FR-02: subscription/org-policy/API-key denial FACTS also classify as
  // provider_auth even when they carry no 401/unauthorized token (production
  // fact: "Your organization has disabled Claude subscription access ...").
  // The code is a closed-set label from PROVIDER_DENIAL_SIGNALS — the evidence
  // fact carries the code, never the raw error message.
  // 文本匹配对 stripUpstreamSummary 之后的文本做（zcode 收口文案末尾的上游摘要
  // 不是上游错误文本——摘要里的 "statusCode 401" 不得触发认证规则）。
  const denialError = evs.find(
    (e) => e.type === "run.error"
      && PROVIDER_DENIAL_SIGNALS.some((s) => s.re.test(stripUpstreamSummary(providerSignalTextOf(e)))),
  );
  if (denialError) {
    const code = classifyProviderAuthCode(stripUpstreamSummary(providerSignalTextOf(denialError)));
    evidence.push({ eventType: "run.error", fact: `provider access denied（${code}）` });
    return { category: "provider_auth", code, evidence };
  }

  const authError = evs.find(
    (e) => e.type === "run.error"
      && AUTH_SIGNAL.test(stripUpstreamSummary(providerSignalTextOf(e))),
  );
  if (authError) {
    evidence.push({ eventType: "run.error", fact: `认证/身份验证类错误：${authError.error}` });
    return { category: "provider_auth", code: classifyProviderAuthCode(stripUpstreamSummary(providerSignalTextOf(authError))), evidence };
  }

  // A capacity limit is a bound terminal execution fact, not static registry
  // readiness. Use only the last run.error immediately preceding an explicit,
  // same-run failed transition. This prevents findState's legacy run.error
  // fallback, an earlier transient 429, or cross-run text from preempting the
  // actual terminal cause. Process backends report provider exits in phase=wait.
  const terminalError = findTerminalProviderError(evs, expectedRunId);
  const capacityError = terminalError
    && classifyProviderCapacityCode(stripUpstreamSummary(terminalError.error)) !== null
    ? terminalError
    : null;
  if (capacityError) {
    const code = classifyProviderCapacityCode(stripUpstreamSummary(capacityError.error));
    evidence.push({ eventType: "run.error", fact: `provider capacity unavailable（${code}）` });
    // basisEvent：判定所依据的那条 run.error（diagnoseFailureWithBasis 透出，diagnoseFailure 剥掉）。
    return { category: "provider_capacity", code, evidence, basisEvent: capacityError };
  }

  // 3) timeout：run.timed_out 事件。
  const timedOut = evs.find((e) => e.type === "run.timed_out");
  if (timedOut) {
    evidence.push({ eventType: "run.timed_out", fact: "等待超时，控制器 abort 打断事件流" });
    return { category: "timeout", evidence };
  }

  // 3) budget：超 token 预算硬闸。
  const budgetChange = evs.find(
    (e) => e.type === "run.state_change" && e.reason === STATE_CHANGE_REASON.budget_exceeded,
  );
  if (budgetChange) {
    evidence.push({ eventType: "run.state_change", fact: "token 预算超限，触发硬闸转 failed" });
    return { category: "budget", evidence };
  }

  // 4) scorecard_fail：scorecard 证据门未过。
  const scError = evs.find((e) => e.type === "run.error" && e.phase === "scorecard");
  const scChecked = evs.find((e) => e.type === "scorecard.checked" && e.passed === false);
  if (scError || scChecked) {
    const failedChecks = (scChecked?.checks ?? [])
      .filter((c) => !c.passed)
      .map((c) => c.name);
    if (failedChecks.length > 0) {
      evidence.push({
        eventType: "scorecard.checked",
        fact: `scorecard 证据门未过，失败检查项：${failedChecks.join(", ")}`,
      });
    } else if (scError) {
      evidence.push({ eventType: "run.error", fact: `scorecard 门失败：${scError.detail ?? "未提供详情"}` });
    }
    return { category: "scorecard_fail", evidence };
  }

  // 4.4) zcode 上游摘要升级：本运行最后一条 run.error 是带摘要的 zcode 收口/
  //      失败文案，且链尾（本轮最后一个主轮请求）model_request_failed、状态码
  //      在限流/认证闭集（429/401/403）→ 按状态码升级根因。排序：后于通用
  //      auth/config/capacity 文本规则与 timeout/budget/scorecard（真错误文本与
  //      既有终局原因先判——结论不被摘要覆盖），先于
  //      evidence_passed_backend_failed（升级出的 provider_capacity/
  //      provider_auth 与通用规则同款优先级：上游终态失败是更具体的根因）。
  //      升级时转录里有通过的证据审计（run.evidence_audit passed:true）→ 补一条
  //      静态事实「有产出」，Lead 不因升级漏看产出事实。
  if (state === "failed" && lastUpstream !== null
    && lastUpstream.status === "model_request_failed"
    && (lastUpstream.statusCode === 429 || lastUpstream.statusCode === 401
      || lastUpstream.statusCode === 403)) {
    const detail = upstreamDetailText(lastUpstream);
    const evidenceAudit = evs.find((e) => e.type === "run.evidence_audit" && e.passed === true);
    if (lastUpstream.statusCode === 429) {
      evidence.push({
        eventType: "run.error",
        fact: `zcode 上游摘要：本轮最后一个主轮请求以 model_request_failed 结束${detail}——限流类信号（rate_limited）；单凭 429 不能断言额度耗尽`,
      });
      if (evidenceAudit) {
        evidence.push({ eventType: "run.evidence_audit", fact: EVIDENCE_PASSED_AUDIT_FACT });
      }
      return { category: "provider_capacity", code: "rate_limited", evidence, basisEvent: lastErrorEvent };
    }
    evidence.push({
      eventType: "run.error",
      fact: `zcode 上游摘要：本轮最后一个主轮请求以 model_request_failed 结束${detail}——认证/授权类失败（unauthorized）`,
    });
    if (evidenceAudit) {
      evidence.push({ eventType: "run.evidence_audit", fact: EVIDENCE_PASSED_AUDIT_FACT });
    }
    return { category: "provider_auth", code: "unauthorized", evidence };
  }

  // 4.45) 两类上游终局原因必须先于通用 evidence_passed_backend_failed：
  //      内容策略拒绝不是"任务可能做对了"，上游断连也有明确的续接处置；
  //      已有产出的事实仍可从转录读取，不再用它覆盖更具体的根因。
  if (state === "failed" && lastErrorEvent !== null
    && PROVIDER_CONTENT_FLAGGED_SIGNAL.test(providerSignalTextOf(lastErrorEvent))) {
    return {
      category: "provider_policy",
      code: "content_flagged",
      evidence: [{ eventType: "run.error", fact: PROVIDER_CONTENT_FLAGGED_FACT }],
    };
  }
  if (state === "failed" && lastErrorEvent !== null
    && MINIMAX_UPSTREAM_TERMINATED_SIGNAL.test(providerSignalTextOf(lastErrorEvent))) {
    return {
      category: "provider_disconnect",
      evidence: [{ eventType: "run.error", fact: MINIMAX_UPSTREAM_TERMINATED_FACT }],
    };
  }

  // 4.5) TD-95 #5 + TD-80 evidence_passed_backend_failed：backend 崩了但证据通过了。
  //   Run（src/run/run.js）的 _auditEvidenceOnFailure 在 failed 路径写 run.evidence_audit {passed:true}。
  //   除 4.45 的两种具名上游原因外，必须在 crash/provider_disconnect/no_effect
  //   之前判——否则会被 exit code 抢归 crash。
  //   让 Lead 知道"任务可能做对了，需人工确认"，而非被 'crash' 误导。
  //   TD-80：TD-95 之前的历史 transcript 没有 run.evidence_audit，这类 legacy run
  //   原本被 crash 抢归（如 run_20260702142549160dfqmrt：命令轮询有产出但 backend 非零退出）。
  //   Fail-closed 规则（不削弱终态 truthfulness）：
  //     - 只要存在任意 run.evidence_audit 事件，audit 就是唯一权威——仅 passed===true
  //       提升；显式 passed:false 或畸形值绝不被重建的原始证据推翻。
  //     - 无任何 audit（legacy）时，用同一 assessRunEvidence SSOT 重建证据，仅当
  //       hasFileWritten || hasCommandExit0 才提升——assistant text / tool_use 只是
  //       活动，不是"证据通过"，不得提升。
  //     - 优先级槽位不变：仍先于 provider_disconnect/no_effect/crash，后于
  //       auth/config/timeout/budget/scorecard。
  const hasEvidenceAudit = evs.some((e) => e.type === "run.evidence_audit");
  if (state === "failed") {
    // TD-97：复用统一证据评估获取 file/command 计数
    const a = assessRunEvidence(evs);
    const evidenceAudit = hasEvidenceAudit
      ? evs.find((e) => e.type === "run.evidence_audit" && e.passed === true)
      : undefined;
    if (evidenceAudit || (!hasEvidenceAudit && (a.hasFileWritten || a.hasCommandExit0))) {
      evidence.push({
        eventType: hasEvidenceAudit ? "run.evidence_audit" : "run.event",
        fact: `backend 进程失败但证据通过：${a.fileWrittenCount} 个文件写入 + ${a.commandExit0Count} 个命令 exit0。任务可能做对了，需人工确认`,
      });
      // 收口带 started/completed 链尾的摘要时（不升级、不归流中断）附中性摘要
      // 事实——只陈述链尾，结论仍是「有产出需人工确认」。
      if (pendingUpstreamFact !== null) evidence.push(pendingUpstreamFact);
      // 决定 0117：终位收口文案带 unanswered 段时附同款事实——归类仍是本类（有
      // 产出的运行归它），收口时没看到会话只是补充事实。
      if (lastErrorEvent !== null) {
        const unansweredSeconds = lastErrorText.match(ZCODE_POLL_UNANSWERED_RE)?.[1];
        if (unansweredSeconds !== undefined) evidence.push(zcodePollUnansweredFact(unansweredSeconds));
      }
      return { category: "evidence_passed_backend_failed", evidence };
    }
  }

  // 4.55) runs settle 结算的 process_missing 运行：终态 failed、理由
  //      process_missing、带确认事实（与 classifyRecoveryCandidate 同一判据族，
  //      与载荷字段无关）。排在 evidence_passed_backend_failed 之后——M12-19
  //      交付恢复运行若带通过的证据审计仍归后者，不因本规则翻成 unknown；
  //      排在 provider_disconnect/no_effect/crash 之前——结算运行没有终态
  //      run.error 事实，不应被活动类规则抢归类。只在转录里没有 run.error
  //      时适用：runner 写完 run.error、没来得及写终态就死了的运行，结算后
  //      原因仍在转录里，交给下面按 run.error 归类的规则。
  if (state === "failed" && !evs.some((e) => e.type === "run.error")) {
    const settledChange = evs.find(
      (e) => e.type === "run.state_change"
        && e.to === "failed"
        && e.reason === STATE_CHANGE_REASON.process_missing,
    );
    if (settledChange && evs.some((e) => e.type === PROCESS_MISSING_CONFIRMED_TYPE)) {
      return {
        category: "unknown",
        evidence: [
          {
            eventType: PROCESS_MISSING_CONFIRMED_TYPE,
            fact: "runner 与会话进程都已不在，转录里没有终态记录，由 Lead 事后结算",
          },
          {
            eventType: PROCESS_MISSING_CONFIRMED_TYPE,
            fact: "原因不在转录内",
          },
        ],
      };
    }
  }

  // 4.6) provider_disconnect：provider 侧流中断（非 runtime 真崩）。判据：
  //      ① 本运行最后一条 run.error 是 zcode 静默收口文案——上游额度窗口用尽时
  //      模型流停下来，backend 有界收口（三道门之一）。无上游摘要的文案（历史
  //      转录，或本轮主轮请求链状态
  //      未知）：收口本身不带上游原因。带摘要但不升级的文案走本条的「带摘要
  //      事实」变体——事实带链尾状态与次数，不再写「收口本身不带上游原因」。
  //      这类 run 此前落 no_effect/crash，且文案里的毫秒读数曾把 AUTH_SIGNAL 的
  //      裸 401 误触发成 provider_auth（已改：401 只认状态码上下文）。排序：真认证/
  //      配置冲突/额度规则之后（上游真给了错误文本的仍按那些规则判），
  //      evidence_passed_backend_failed 之后（有产出的运行仍归后者），
  //      no_effect/crash 之前。证据只给事实；不给处方、不回显原文。
  if (state === "failed") {
    const gate = lastErrorEvent !== null
      ? SILENT_CLOSEOUT_GATES.find((g) => g.re.test(lastErrorText))
      : undefined;
    if (gate) {
      // "无生命体征"只在收口文案自己带着取样结论时才写：进程活动取样不可用时，零 part 两道
      // 门的文案不带这一句。
      const silence = /no vital signs/.test(lastErrorText) ? "无生命体征的静默后" : "静默到点后";
      // 决定 0117：收口时 session/messages 仍在途未应答 → unknown——控制面没看到
      // 会话，真实状态未知，不虚构「上游流中断」。4.4 的上游摘要升级先于本槽、
      // 照旧生效；事实只取段里的整数秒数，不回显原文。
      const unansweredSeconds = lastErrorText.match(ZCODE_POLL_UNANSWERED_RE)?.[1];
      if (unansweredSeconds !== undefined) {
        evidence.push({
          eventType: "run.error",
          fact: `zcode 有界收口（${SILENT_CLOSEOUT_GATE_FACTS[gate.gate]}）：${silence}由控制面收口，run 以 failed 终态`,
        });
        evidence.push(zcodePollUnansweredFact(unansweredSeconds));
        // 带未升级的摘要（4.4 先于本槽，能到这里的链尾都不是 429/401/403 failed）
        // 时附中性链尾事实——只陈述链尾，结论仍是「真实状态未知」。
        if (lastUpstream !== null) {
          evidence.push({ eventType: "run.error", fact: upstreamNeutralFact(lastUpstream) });
        }
        return { category: "unknown", evidence };
      }
      evidence.push({
        eventType: "run.error",
        fact: `zcode 有界收口（${SILENT_CLOSEOUT_GATE_FACTS[gate.gate]}）：${silence}由控制面收口，run 以 failed 终态`,
      });
      evidence.push({
        eventType: "run.error",
        fact: lastUpstream !== null
          ? upstreamDisconnectFact(lastUpstream)
          : "静默收口本身不带上游原因——额度窗口用尽、限流与网络中断在本转录内无法区分（provider 流中断）",
      });
      return { category: "provider_disconnect", evidence };
    }
    // ①'' 第 122 批：本轮主轮请求 failed 且上游不会重试的快速收口文案。4.4 已先
    //     把 429/401/403 升级为 provider_capacity/provider_auth；剩余按状态码分账：
    //     - 无状态码（连接层失败，未拿到 HTTP 应答）或 5xx（上游服务端失败）→
    //       provider_disconnect（请求失败且不会重试，流中断一类归因）；
    //     - 确属 4xx（400 请求本身不合法、404、422…）→ **不冒充流中断**：请求
    //       被上游按请求本身拒绝，不是断流；类别 unknown（run 终态理由仍是
    //       backend_error），证据给固定事实 + 中性链尾摘要。
    //     - 其它（2xx/3xx 等异常状态码）→ 同样不归类，证据只给中性链尾摘要
    //       （状态码不是 4xx，不得声称"4xx 请求级失败"）。
    //     事实只陈述链尾，不虚构 step-finish（这条文案不是 step-finish 路径）。
    if (lastUpstream !== null && lastUpstream.status === "model_request_failed"
      && ZCODE_UPSTREAM_FAILURE_SIGNAL.test(lastErrorText)) {
      const statusCode = lastUpstream.statusCode;
      if (statusCode === null || statusCode >= 500) {
        evidence.push({
          eventType: "run.error",
          fact: "zcode 本轮主轮请求失败且上游不会重试（backend 有界收口）",
        });
        evidence.push({
          eventType: "run.error",
          fact: upstreamDisconnectFact(lastUpstream),
        });
        return { category: "provider_disconnect", evidence };
      }
      if (statusCode >= 400 && statusCode < 500) {
        evidence.push({
          eventType: "run.error",
          fact: "zcode 本轮主轮请求被上游按请求本身拒绝且不会重试（4xx 请求级失败，不是流中断）",
        });
      }
      evidence.push({ eventType: "run.error", fact: upstreamNeutralFact(lastUpstream) });
      return { category: "unknown", evidence };
    }
    // ①' zcode 以失败结束本轮（step-finish reason error）的文案带摘要（绑定本
    //    运行最后一条 run.error）：链尾 failed/stream_stalled/retry_scheduled →
    //    provider_disconnect（轮次失败且请求没有成功完成——流中断仍是最诚实的
    //    归因）；链尾 started/completed → 不归本类（请求已完成、轮次却失败，
    //    不虚构「流中断」），照原路径走、只附 pendingUpstreamFact。
    if (lastUpstream !== null && ZCODE_TURN_FAILED_SIGNAL.test(lastErrorText)
      && (lastUpstream.status === "model_request_failed"
        || lastUpstream.status === "model_stream_stalled"
        || lastUpstream.status === "model_retry_scheduled")) {
      evidence.push({
        eventType: "run.error",
        fact: "zcode 以失败结束本轮（step-finish reason error）",
      });
      evidence.push({
        eventType: "run.error",
        fact: upstreamDisconnectFact(lastUpstream),
      });
      return { category: "provider_disconnect", evidence };
    }
  }

  // 4.6) 本运行最后一条 run.error 是 kimi-web 静默收口文案 → 逐门判定（与 zcode
  //      同一槽位、同一绑定；门表见
  //      KIMI_WEB_SILENT_CLOSEOUT_GATES）。kimi-web 车道的 turn 迟迟没有进展时
  //      backend 有界收口，文案由控制面自己写。证据只写门表里的静态事实——哪道门
  //      收的口、serve 当时怎么说（turn 未出现两道门与两道历史门没有问 serve；停滞门
  //      记 serve 的作证状态），以及收口本身不带上游原因；毫秒读数与拍数不回显、不给
  //      处方。排序与 zcode 相同：auth/config/capacity 之后（上游真给了错误文本的仍
  //      按那些规则判，如 "kimi turn failed (… 429 …)" 归 provider_capacity），
  //      no_effect/crash 之前；空答复收口（"kimi turn completed without assistant
  //      text …"）不在门表内，照既有优先级走。
  if (state === "failed") {
    const gate = lastErrorEvent !== null
      ? KIMI_WEB_SILENT_CLOSEOUT_GATES.find((g) => g.re.test(lastErrorText))
      : undefined;
    if (gate) {
      evidence.push({
        eventType: "run.error",
        fact: `kimi-web 有界收口（${gate.gate} 门）：${gate.fact}；run 以 failed 终态`,
      });
      evidence.push({ eventType: "run.error", fact: gate.causeFact });
      return { category: gate.category, evidence };
    }
  }

  //      ③' deepseek-acp 报出的上游传输失败（绑定本运行最后一条 run.error）：prompt
  //      轮因 harness 到上游的传输断裂而失败时，backend 的失败文案以控制面前缀
  //      开头、报文带 transport failed（信号定义与文案出处见
  //      DEEPSEEK_ACP_TRANSPORT_FAILED_SIGNAL）。只读会审席有活动、无 file_written /
  //      无 command exit0，此前被 no_effect 误读——上游传输失败才是根因。排序与
  //      zcode/kimi-web 收口门同槽：auth/config/capacity 文本规则之后（上游真给了
  //      401/额度文本的仍按那些规则判）、evidence_passed_backend_failed 之后（有
  //      产出的运行仍归后者）、no_effect/crash 之前。证据只写固定短语，不回显
  //      报文原文、不给处方。
  if (state === "failed" && lastErrorEvent !== null
    && DEEPSEEK_ACP_TRANSPORT_FAILED_SIGNAL.test(lastErrorText)) {
    for (const fact of DEEPSEEK_ACP_TRANSPORT_FAILED_FACTS) {
      evidence.push({ eventType: "run.error", fact });
    }
    return { category: "provider_disconnect", evidence };
  }

  //      ⑤ 本运行最后一条 run.error 含网络不可达信号（NETWORK_UNREACHABLE_SIGNAL，
  //      与 deepseek-acp 传输失败规则同槽相邻、同一 lastErrorEvent 绑定；文本先剥
  //      上游摘要再匹配——摘要不是上游错误文本）：运行时自己报告连不上上游（DNS
  //      解析失败、连接被拒、连接超时或请求未发出），此前这类 run 落 crash /
  //      no_effect。排序：认证/额度/配置冲突等更具体的规则先判（同一条文本里同时
  //      有 401/429 等信号时按原有规则走）、evidence_passed_backend_failed 仍先于
  //      本条（有产出的运行归它，与其它 provider_disconnect 规则同序）、
  //      no_effect/crash 在本条之后。证据只写固定句式事实，不回显原文。
  if (state === "failed" && lastErrorEvent !== null
    && NETWORK_UNREACHABLE_SIGNAL.test(stripUpstreamSummary(lastErrorText))) {
    evidence.push({ eventType: "run.error", fact: NETWORK_UNREACHABLE_FACT });
    return { category: "provider_disconnect", evidence };
  }

  //      ③''' TD-354（第 124 批）：kimi-web 的上游服务端失败——本运行最后一条
  //      run.error 是 backend 的 turn 失败文案（phase:wait）、错误码恰为
  //      provider.api_error（唯一有真实样本的码；其它码没有样本，不猜，照原路径
  //      走）。上游在处理本轮请求时失败，与 zcode 5xx 快速收口同类归因（provider
  //      侧中断）。排序：auth/config/capacity 文本规则之后（同文本带真实 401/429
  //      文本的仍按那些规则判）、evidence_passed_backend_failed 之后（有产出的运行
  //      仍归后者）、网络不可达规则之后（报文里带 ECONNREFUSED/ETIMEDOUT 等更具体
  //      的网络证据时保留那条事实——类别本来就是 provider_disconnect）、
  //      no_effect/crash 之前。证据只写固定事实，不回显上游报文、不给处方。
  if (state === "failed" && lastErrorEvent !== null
    && lastErrorEvent.phase === "wait"
    && KIMI_WEB_PROVIDER_API_ERROR_SIGNAL.test(lastErrorText)) {
    evidence.push({ eventType: "run.error", fact: KIMI_WEB_PROVIDER_API_ERROR_FACT });
    return { category: "provider_disconnect", evidence };
  }

  //      ② TD-74 严格签名：worker 活跃工作后，末段静默 ≥阈值 才 exit≠0。
  //      判据保守（Lead 定：静默阈值 120s、死前≥3 run.event、宁漏贴勿误贴）。
  //      M9-5P 修复：此严格签名必须优先于通用 no_effect——否则一个同时满足
  //      "有活动无产出"（no_effect）和 "≥3 events + ≥120s 静默 + exit crash"
  //      （provider_disconnect）的 run 会被 no_effect 抢先误判。真实样本
  //      run_202607082124125368q0r9t（14 events, 266s 静默, exit 1）即此 case。
  //      排在 crash 之前：否则会被 CRASH_EXIT_SIGNAL 抢归 crash。
  const exitCrashForPd = evs.find(
    (e) => e.type === "run.error" && typeof e.error === "string" && CRASH_EXIT_SIGNAL.test(e.error),
  );
  if (state === "failed" && exitCrashForPd && !evs.some((e) => e.type === "run.completed")) {
    // 控制面自己观察到的体征（进程在干活 / 文件有变化 / 服务端自述）不是 provider
    // 流里出来的事件——不计入"曾在出流"的条数，也不当作最后活动。
    const activityEvents = evs.filter((e) => e.type === "run.event" && !isOwnerOnlyTelemetryEvent(e)
      && !isObservedVitalSign(e));
    const lastActivity = activityEvents.at(-1);
    if (lastActivity && activityEvents.length >= PROVIDER_DISCONNECT_MIN_EVENTS) {
      const silenceMs = new Date(exitCrashForPd.ts).getTime() - new Date(lastActivity.ts).getTime();
      if (silenceMs >= PROVIDER_DISCONNECT_SILENCE_MS) {
        evidence.push({
          eventType: "run.event",
          fact: `死前最后活动 ${lastActivity.ts}（${activityEvents.length} 条 run.event），末段静默 ${Math.round(silenceMs / 1000)}s`,
        });
        evidence.push({
          eventType: exitCrashForPd.type,
          fact: `${silenceMs >= PROVIDER_DISCONNECT_SILENCE_MS ? "静默 ≥阈值" : ""}后进程 ${exitCrashForPd.error}（provider 流式中断特征：worker 正常产出后静默断流，非启动即崩）`,
        });
        return { category: "provider_disconnect", evidence };
      }
    }
  }

  // 4.65) 决定 0114：claude-code 续修目标会话在 provider 侧不存在。解析器已把
  //      provider 原文（含 opaque uuid）收口成固定句；这里绑定本运行最后一条
  //      run.error，给具名原因（category 用既有 crash：backend 执行失败，且不新增
  //      category/code——MCP 工具体面与诊断语义表保持字节兼容）。事实只写固定
  //      短语，绝不回显 uuid 或 provider 原文。
  if (state === "failed" && lastErrorEvent !== null
    && lastErrorText.startsWith(PROVIDER_SESSION_NOT_FOUND_ERROR)) {
    return {
      category: "crash",
      evidence: [{
        eventType: "run.error",
        fact: "provider 会话不存在（provider session not found）：续修目标会话在 provider 侧没有记录——claude-code result errors 报 No conversation found with session ID（opaque uuid 不回显）",
      }],
    };
  }

  // 4.7) TD-95 #4 no_effect：worker 读了上下文但没产出（无 file_written + 无 command exit0）。
  //   必须在 crash 之前判——但要求有 tool_use/assistant text 活动（worker 确实干了事但没产出），
  //   否则纯进程崩溃（无活动）仍是 crash，不是 no_effect。
  //   M9-5P：排在 provider_disconnect 之后——不满足严格断流签名（<120s 静默或 <3 events）
  //   的"有活动无产出" run 仍归 no_effect。
  //   TD-97：复用统一证据评估，不再自己判 file/command/tool_use/assistant text。
  if (state === "failed") {
    const a = assessRunEvidence(evs);
    // 只有"有活动但无产出"才是 no_effect。无活动的纯崩溃仍是 crash。
    if (!a.hasFileWritten && !a.hasCommandExit0 && (a.hasToolUse || a.hasAssistantText)) {
      evidence.push({
        eventType: "run.event",
        fact: `worker 有 ${a.activityEventCount} 条活动事件但无 file_written / 无 command exit0（读完上下文没产出）`,
      });
      if (pendingUpstreamFact !== null) evidence.push(pendingUpstreamFact);
      return { category: "no_effect", evidence };
    }
  }

  // 6) crash：进程崩溃/被杀。
  //    两条路径：① spawn/spawn_fail 阶段错误（backend 起不来）；
  //    ② wait 阶段的 "process exited with code N"（N≠0，含 143=SIGTERM 被 kill、
  //    137=SIGKILL/OOM、130=SIGINT、1=通用失败）。后者是 C1 新增——真实 transcript
  //    里 run.error phase:wait error:"process exited with code 143" 此前漏到 unknown。
  //    排在 auth/config 之后：若 stderr 里含 401 等，前面 provider_auth 已抢先归类。
  const spawnCrash = evs.find(
    (e) => e.type === "run.error" && (e.phase === "spawn" || e.phase === "spawn_fail"),
  );
  const exitCrash = evs.find(
    (e) => e.type === "run.error" && typeof e.error === "string" && CRASH_EXIT_SIGNAL.test(e.error),
  );
  if (spawnCrash) {
    // TD-360：error 只按自由文本回显；非字符串（结构化对象/缺失）既不做模板
    // 字符串的强制转换（toString 异常的形状会抛 TypeError），也不回显对象内容。
    const spawnDetail = typeof spawnCrash.error === "string" ? spawnCrash.error : "未提供详情";
    evidence.push({
      eventType: "run.error",
      fact: `启动阶段失败（phase=${spawnCrash.phase}）：${spawnDetail}`,
    });
    // 第 254 批续修 1：spawn ENOENT 的可能原因——结构化 errorCode/errorPath 优先，
    // 旧转录按完整 `spawn <path> ENOENT` 文本；可执行文件是 WAO 自己的 node 时只给
    // cwd 判读（不反过来说成 MSIX），在 %LOCALAPPDATA% 下时把 MSIX 作为可能原因之一
    // 并同时让人核对 cwd。两种原因都不排除对方；判不出来就不加。
    const enoentFact = spawnEnoentPossibleCauseFact(spawnFailureFacts(spawnCrash), {
      env,
      ownExecPath: options?.ownExecPath ?? process.execPath,
    });
    if (enoentFact !== null) evidence.push({ eventType: "run.error", fact: enoentFact });
    return { category: "crash", evidence };
  }
  if (exitCrash) {
    const m = exitCrash.error.match(CRASH_EXIT_SIGNAL);
    const code = m ? Number(m[1]) : null;
    const sigName = code !== null ? SIGNAL_NAMES[code] : null;
    const detail = sigName
      ? `进程退出码 ${code}（${sigName}，可能被外部信号杀死）`
      : `进程异常退出，退出码 ${code}`;
    evidence.push({ eventType: "run.error", fact: `${detail}：${exitCrash.error}` });
    // TD-180（Owner 2026-10-12 裁定：不自动重试，把事实和已知经验交给 Lead）：
    // 进程退出前一条 worker 事件都没有时，把这一点单列出来。本模块只给事实
    // （铁律：不给处方）——看不到事件不等于没有副作用；"同形故障此前怎么处置"
    // 属于知识，放在 docs/troubleshooting.md，这里只留指针。
    if (!evs.slice(0, evs.indexOf(exitCrash)).some((e) => e.type === "run.event" && !isOwnerOnlyTelemetryEvent(e)
      && !isObservedVitalSign(e))) {
      const sessionAt = Date.parse(evs.find((e) => e.type === "session.created")?.ts);
      const exitAt = Date.parse(exitCrash.ts);
      const life = Number.isFinite(sessionAt) && Number.isFinite(exitAt)
        ? `（会话建立后 ${Math.max(0, Math.round((exitAt - sessionAt) / 1000))}s 退出）`
        : "";
      evidence.push({
        eventType: "run.error",
        fact: `进程退出前未观察到任何 worker 事件${life}；未观察到事件不等于没有副作用（零 worker 事件退出的既往案例见 docs/troubleshooting.md §7.14）`,
      });
    }
    return { category: "crash", evidence };
  }

  // 6.5) b158a 修复二：runner 起跑前的具名拒绝（dispatch-resolution）。
  //    失败终态 + 绑定本 run 的 phase:"dispatch_resolution" run.error + error 在
  //    DISPATCH_RESOLUTION_DIAGNOSIS_CODES 闭集里 → 沿用既有 unknown 类别，给出
  //    闭集 code 与固定出路文案（不扩类别闭集、不回显原文）。这条排在兜底
  //    unknown 之前：否则旧 MCP 服务派发的 run 只剩 failed + unknown。
  if (state === "failed") {
    const refusal = findBoundDispatchResolutionRefusal(evs);
    if (refusal !== null) {
      return {
        category: "unknown",
        code: refusal.code,
        evidence: [{ eventType: "run.error", fact: DISPATCH_RESOLUTION_DIAGNOSIS_FACTS[refusal.code] }],
      };
    }
  }

  // 6.6) 第 254 批：runner 启动阶段的具名拒绝（只读运行建不出隔离工作树）。
  //    失败终态 + 绑定本 run 的 phase:"start" run.error + reasonCode 在
  //    READ_ONLY_WORKTREE_DIAGNOSIS_CODES 闭集里 → 沿用既有 unknown 类别（不扩类别
  //    闭集），给出闭集 code 与固定说明+出路（不猜别的原因、不回显原文/路径）。
  //    与 6.5 同槽：排在兜底 unknown 之前，否则只剩 failed + 空的 unknown。
  if (state === "failed") {
    const startupRefusal = findBoundStartupRefusal(evs);
    if (startupRefusal !== null) {
      return {
        category: "unknown",
        code: startupRefusal.code,
        evidence: [{ eventType: "run.error", fact: READ_ONLY_WORKTREE_DIAGNOSIS_FACTS[startupRefusal.code] }],
      };
    }
  }

  // 7) 有失败终态但无明确信号 → unknown（不强归类）。zcode 收口带 started/
  //    completed 链尾的摘要时仍附中性摘要事实（只陈述链尾）。
  if (state === "failed" || state === "aborted" || state === "timed_out") {
    return { category: "unknown", evidence: pendingUpstreamFact !== null ? [pendingUpstreamFact] : [] };
  }

  // 空输入 / 无状态（无法判断）→ unknown。仍在运行（非终态）→ none（无失败可诊断）。
  if (!state) return { category: "unknown", evidence: [] };
  return { category: "none", evidence: [] };
}
