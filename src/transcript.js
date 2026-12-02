import { appendFile, mkdir, open, readFile, stat, unlink } from "node:fs/promises";
import { readdirSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { createSecretRedactor } from "./secretRedaction.js";
import { isValidCanonicalAgentId } from "./canonicalAgentId.js";
import { isPidAlive } from "./application/ownerLiveness.js";
import { ExclusiveLockTimeoutError, acquireExclusiveLock, exclusiveLockName } from "./exclusiveLock.js";
import {
  isRegisteredTranscriptEventType,
  reportUnregisteredTranscriptEventType,
} from "./transcriptEvents.js";
import {
  isCanonicalCommitId,
  isPathAllowed,
  isValidRepoRelativePath,
  VERIFICATION_TIMEOUT_MS_MIN,
  VERIFICATION_TIMEOUT_MS_MAX,
  VERIFICATION_TIMEOUT_MS_DEFAULT,
} from "./delivery.js";

const APPEND_LOCK_TIMEOUT_MS = 5000;
// TD-398（第 186 批）：这个年龄规则现在只用于【没有 pid 可判】的锁文件——持有者在
// `open(wx)` 建出文件后、写完元数据前被杀，留下一个空文件/读不出 JSON 的锁文件。有 pid
// 的锁文件一律不按年龄接管（只看 pid 是否被 ESRCH 确证不存在），否则持有者只是慢一点
// （机器休眠、进程暂停、慢 I/O）时第二个进程就会删掉它的锁并接管。
const APPEND_LOCK_STALE_MS = 30000;
// TD-71: the append-lock poll interval. Reused by BOTH the EEXIST wait path and
// the transient EPERM/EBUSY retry path so there is one timeout/poll policy — no
// second timeout source is introduced by the Windows retry fix.
const APPEND_LOCK_POLL_MS = 5;
// TD-398（第 186 批）：命名管道独占锁的用途前缀（锁名 = 用途 + 转录目录真实路径 +
// 转录文件名 的摘要，见 exclusiveLockName）。改这个字符串等于换一把锁——同一份转录
// 的跨进程互斥会失效，不要改。
const APPEND_LOCK_PURPOSE = "transcript-append";

export const RUN_STATES = [
  "pending",
  "submitted",
  "running",
  "completed",
  "failed",
  "aborted",
  "timed_out",
];

export const TERMINAL_STATES = ["completed", "failed", "aborted", "timed_out"];

// 决定 0131 §5：任务类型的闭集 SSOT——`run.started.taskType` 写入侧的冻结闭集，
// 也是 Owner 读模型（src/application/ownerReadModel.js）判定顺序的读侧闭集，
// 两处同一份。`"untyped"` 只在读侧出现（推不出时的结论）：派发侧只在已知时写，
// 绝不把它落盘（isPersistableOwnerTaskType）。
export const OWNER_TASK_TYPES = Object.freeze([
  "research",
  "code",
  "test",
  "plan_review",
  "delivery_review",
  "image",
  "untyped",
]);

/**
 * 派发侧可以固化进 `run.started.taskType` 的值：闭集成员，且不是读侧结论
 * `"untyped"`。
 * @param {unknown} value
 * @returns {boolean}
 */
export function isPersistableOwnerTaskType(value) {
  return typeof value === "string" && value !== "untyped" && OWNER_TASK_TYPES.includes(value);
}

/**
 * 决定 0131 §5：子运行可以继承的任务类型——只看一条 run.started 自己的事实：
 *   - 固化的 taskType 合法 → 用它；
 *   - 否则 tags.type === "image" → "image"（本批以前的生图运行只有 CLI
 *     `--tag type=image` 这一个来源，没有固化值）；
 *   - 其余 → null（没有可继承的类型）。
 * 续修（runContinue）与 CLI retry 共用这一处判定。纯函数。
 *
 * @param {object|null|undefined} started — 父/原 run 绑定的 run.started 事件
 * @returns {string|null}
 */
export function inheritableOwnerTaskType(started) {
  if (isPersistableOwnerTaskType(started?.taskType)) return started.taskType;
  const tags = started?.tags;
  if (tags !== null && typeof tags === "object" && !Array.isArray(tags) && tags.type === "image") return "image";
  return null;
}

/**
 * `--tag key=value`（可重复；string | string[]）→ 键值对象。RunManager.start 与
 * runner 的启动失败收口共用这一处拆法：按第一个 "=" 切，值里的 "=" 原样保留。
 *
 * @param {string|string[]} tags
 * @returns {Record<string, string>}
 */
export function parseTags(tags) {
  const arr = Array.isArray(tags) ? tags : [tags];
  return arr.reduce((acc, t) => {
    const [key, ...rest] = t.split("=");
    acc[key] = rest.join("=");
    return acc;
  }, {});
}

/**
 * 决定 0131 §5：派发时固化进 `run.started.taskType` 的值。显式标签 `type=image` 是
 * 操作者对这一次运行的声明，优先于传进来的 taskType（会审席、续修、retry 的继承值）；
 * 其余只用闭集内的 taskType；都不成立 → null（不写这个键）。
 * RunManager.start 与 runner 的启动失败收口（它合成的 run.started）共用这一处判定，
 * 两边写出的类型不会分叉。纯函数。
 *
 * @param {object|undefined|null} tags — parseTags 的结果（没有标签则 undefined）
 * @param {unknown} taskType
 * @returns {string|null}
 */
export function persistedOwnerTaskType(tags, taskType) {
  if (tags !== null && typeof tags === "object" && !Array.isArray(tags) && tags.type === "image") return "image";
  return isPersistableOwnerTaskType(taskType) ? taskType : null;
}

/**
 * TD-190 D0：转录路径的唯一构造入口（读侧/写侧共用）。所有按 runId 定位
 * `<runDir>/<runId>.jsonl` 的消费者必须经此函数——项目分桶布局（Owner
 * 2026-09-30 裁定形态）落地时只改这里，不再散改全仓。行为与既有惯用法字节
 * 兼容：join(runDir, `${runId}.jsonl`)；调用方原有 resolve 语义保持在外侧
 * （不在此收口，避免 D0 行为漂移——待 D2 全消费面迁移后再评估统一 resolve）。
 */
export function transcriptPathFor(runDir, runId) {
  return join(runDir, `${runId}.jsonl`);
}

/**
 * TD-190 D0：转录文件枚举的唯一入口，返回文件名（保持 readdir 原序）。
 * 仅过滤 .jsonl 后缀；run_ 前缀等更窄条件与排序保持在调用方，行为不收窄。
 */
export function listTranscriptFiles(runDir) {
  return readdirSync(runDir).filter((name) => name.endsWith(".jsonl"));
}

// Round 4 Bundle A（2026-08-16，Owner 批准的冻结契约——TD-120 豁免款）：
// `run.state_change` 事件 `reason` 字段的**写入侧冻结闭集** SSOT。
//
// 诊断（diagnosis.js）、恢复分类（classifyRecoveryCandidate）、失败来源投影
// （runObservationProjection.js）逐字消费这些字符串——拼写漂移会让诊断**静默**
// 失真。此前值散落在生产者代码里、没有单一权威清单；本数组是穷尽清点后的
// 唯一权威（成员变更 = 契约变更，须同步守卫 test/isolation-infra/
// stateChangeReasons.test.js 的 deepEqual 清单）。
//
// 边界（与 REVERIFY_REASONS / CORRECTION_REJECTION_REASONS 同款治理，但语义不同）：
//   - 冻结约束作用于**写入侧生产者**：生产者一律引用 STATE_CHANGE_REASON 成员，
//     不再自带字面量。读侧不校验——历史 transcript 的遗产值（如 start/init）与
//     测试合成值合法存续，不入集。
//   - 同名但属其它事件 payload 的字面量不入集：`replay`（run.rerun payload）、
//     `first_terminal_wins`（run.state_change_rejected payload）、run.aborted 的
//     payload.reason（与同批 state_change reason 同值，经转移调用点枚举）。
//   - 非终态转移（→pending/submitted/running）与终态转移（→completed/failed/
//     aborted/timed_out）共用本闭集：诊断按 to + reason 组合消费。
export const STATE_CHANGE_REASONS = Object.freeze([
  // ── 非终态生命周期 ──
  "created", // RunManager.start / backgroundRunner 启动兜底：初始 pending
  "background_spawned", // runDispatch / runContinue：后台派发初始 pending
  "spawned", // RunManager.start：backend spawn 成功 → submitted
  "resume_claimed", // RunManager.resume：起进程之前原子认领 → submitted（TD-377）
  "first_event", // Run.waitForCompletion markRunningOnce：首个非 message 事件 → running
  "first_message", // Run.waitForCompletion markRunningOnce：首个 message → running
  // ── 终态 completed ──
  "done", // Run.waitForCompletion：backend 报 completed（含 delivery 打包成功路径）
  // ── 终态 timed_out ──
  "timeout", // Run.waitForCompletion：wall-clock deadline timer 触发（唯一 timed_out 来源）
  // ── 终态 aborted（abort 家族；同值随 run.aborted payload.reason 一并落盘）──
  "stop_requested", // runStop processStop/serverStop：Lead stop 命令 claim aborted
  "external_signal", // Run.waitForCompletion：外部 AbortSignal 打断等待
  "user", // RunManager.abort / Run.abort 的默认 reason
  "SIGINT", // gracefulShutdown 默认 reason（进程级 SIGINT handler）
  // ── 终态 failed ──
  "spawn_error", // RunManager.start：backend.spawn 抛错
  "startup_error", // backgroundRunner 启动兜底：runner 启动失败
  "delivery_parse_error", // backgroundRunner runMain：--delivery-json 解析失败 fail-closed
  "reuse_worktree_parse_error", // backgroundRunner runMain：--reuse-worktree-json 解析失败 fail-closed
  "dispatch_resolution_failed", // backgroundRunner runBackground：0045 W2b 显式派发 runner 侧重解析失败 fail-closed
  "certification_gate", // RunManager.start：认证新鲜度门拒绝派发
  "fire_forget_guard", // RunManager.start：fire-and-forget 孤儿 session 护栏拒绝
  "workdir_escape", // Run.waitForCompletion：写越界（isolation violation）
  "budget_exceeded", // Run.waitForCompletion：token 预算硬闸
  "scorecard_failed", // Run.waitForCompletion：scorecard 证据门未过
  "delivery_failed", // Run.waitForCompletion：delivery 打包失败
  "backend_error", // Run.waitForCompletion：backend 报 failed
  "backend_stream_ended", // Run.waitForCompletion：事件流无 done 结束
  "backend_unknown_reason", // Run.waitForCompletion：未知非空 done reason fail-closed
  "process_missing", // runDeliveryRepackage：Lead 授权孤儿进程结算（见 PROCESS_MISSING_RECOVERY_REASON）
]);

// 写入侧成员引用视图：生产者/消费者一律经 `STATE_CHANGE_REASON.<member>` 引用
// 成员（值 === 成员名），使词汇表只存在于上方数组一处。注意：对不存在成员的
// 属性访问得到 undefined——这正是守卫测试钉死成员清单（deepEqual）要暴露给
// 评审的漂移面；从数组移除成员而不更新全部引用会被守卫与关系断言一并打红。
export const STATE_CHANGE_REASON = Object.freeze(
  Object.fromEntries(STATE_CHANGE_REASONS.map((reason) => [reason, reason])),
);

// TD-377 续修（读侧兼容）：曾进入写侧闭集、现已移出的历史 reason——**永不写入**。
// 读侧白名单 = STATE_CHANGE_REASONS ∪ 本集合（旧转录照读、不投影成 null）：
//   - replay_respawned：第 162b 批由 resume_claimed 取代；
//   - daemon_stop / ipc_stop：第 162a 批移出（停止词表收口）。
// 本集合只供投影/诊断等读侧消费；任何生产写入点引用它都是契约违规。
export const LEGACY_STATE_CHANGE_REASONS = Object.freeze([
  "replay_respawned",
  "daemon_stop",
  "ipc_stop",
]);

// M12-1S2: the closed set of final delivery verification outcome event types.
// Shared by validateDeliveryFacts, tryAppendRepackageVerification, and the
// repackage idempotency scans so there is one outcome-type set in this module.
// Read-only consumers get the bound original outcome event itself through
// validateDeliveryFacts's `verificationOutcomeEvent` fact (never a second copy
// of this set / filter rule).
const DELIVERY_VERIFICATION_OUTCOME_TYPES = new Set([
  "run.delivery_verification_passed",
  "run.delivery_verification_failed",
  "run.delivery_verification_unavailable",
]);
const DELIVERY_VERIFICATION_OUTCOMES = new Set(["passed", "failed", "unavailable"]);

// M12-6 Package 3B: the reverify audit chain. A Lead may request an audited
// re-verification of the SAME immutable DeliveryRef after an environment/
// tooling-invalid verification failure — at most TWO chains (an explicit
// attempt:2 may open only after a complete first chain failed with an
// eligible code). The reverify chain is a SEPARATE audit dimension from the
// original verification outcome: its event types are
// `run.delivery_reverification_*` (distinct from `run.delivery_verification_*`),
// so validateDeliveryFacts's "exactly one verification outcome" counting is
// unaffected (zero drift for every existing caller). The effective verification
// truth is the LATEST chain's reverify outcome when that chain is complete;
// otherwise the original verification status stands, and a malformed chain is
// surfaced (reverifyStatus) — never hidden.
const DELIVERY_REVERIFICATION_OUTCOME_TYPES = new Set([
  "run.delivery_reverification_passed",
  "run.delivery_reverification_failed",
  "run.delivery_reverification_unavailable",
]);
const DELIVERY_REVERIFICATION_OUTCOMES = new Set(["passed", "failed", "unavailable"]);

// M12-6 Package 3B1: the frozen closed set of verification failure codes a
// durable reverify OUTCOME ref may carry — the verification contract's setup/
// assertion phase codes plus artifact_mutated (priority content-integrity
// code). The SINGLE allowlist, shared by the transcript CAS projection + append
// gate and the application service's safe-result echo — there is no second
// allowlist. Defined + frozen here (not the application service) so the
// transcript CAS primitive can validate without an import cycle, same as
// REVERIFY_REASONS.
export const REVERIFY_FAILURE_CODES = Object.freeze([
  "command_failed",
  "command_timeout",
  "execution_error",
  "setup_failed",
  "setup_timeout",
  "setup_environment_error",
  "artifact_mutated",
]);

// The closed subset of REVERIFY_FAILURE_CODES that qualifies a FAILED reverify
// chain outcome for a SECOND reverify attempt: the environment/tooling-invalid
// codes. Content-integrity failures (artifact_mutated) and non-failed outcomes
// (passed/unavailable) never qualify — re-running the SAME immutable artifact
// cannot fix either. Defined + frozen here so the chain projector, the CAS
// append gate, and the application service share ONE authority (no second
// allowlist; the original-verification eligibility set is the same six codes).
export const REVERIFY_SECOND_ATTEMPT_ELIGIBLE_CODES = Object.freeze([
  "command_failed",
  "command_timeout",
  "execution_error",
  "setup_failed",
  "setup_timeout",
  "setup_environment_error",
]);

// The closed set of Lead-facing reverify-ATTEMPT rejection reasons. Currently
// one member: the two-chain cap — a third reverify application is refused with
// it (WAO never auto-retries; the second attempt is the last explicit chance).
export const REVERIFY_ATTEMPT_REJECTION_REASONS = Object.freeze([
  "reverify_attempts_exhausted",
]);

// M12-6 Package 3B: the frozen closed set of Lead-declared reverify reasons. A
// reverify is an EXCEPTIONAL Lead-declared recovery — never a retry, never
// command replacement, never automatic acceptance. The reason records WHY the
// original verification failure is treated as environment/tooling-invalid.
// Defined + frozen here (not the application service) so the transcript CAS
// primitive can validate it without an import cycle; the application service
// and the MCP schema consume this same SSOT.
export const REVERIFY_REASONS = Object.freeze([
  "tooling_invalid",
  "environment_contaminated",
  "dependency_setup_missing",
]);

// M12-16: the in-flight correction queue. A Lead may queue a bounded follow-up
// user turn to a RUNNING run whose backend declared in-flight correction — the
// channel fact is derived from the backend capability at dispatch and persisted
// on the first run.background_submitted event (第 165 批 TD-394; old runs without
// that fact have no channel). The detached runner reads + claims + delivers the
// queue over the live provider stdin. WAO never interrupts/preempts, never
// auto-stops/retries, and never judges semantics — "delivered" proves only that
// the bytes were accepted by the runtime stdin, NOT that the model executed the
// turn.
//
// The durable correction lifecycle is a chain of events on the SAME run
// transcript, bound to the runId envelope like every other fact:
//   run.correction_requested { correctionId, prompt }   — MCP appends (queue)
//   run.correction_claimed   { correctionId }            — runner atomically claims
//   run.correction_delivered { correctionId }            — runner wrote to provider stdin
//   run.correction_delivery_failed { correctionId, reason } — stdin write refused
//   run.correction_rejected  { correctionId, reason }    — terminal race / no delivery
//   run.correction_continued { correctionId, childRunId } — stop-then-continue success key
//
// correctionId is a Lead-supplied stable id (closed alphabet, ≤64 chars): the
// exactly-once key. prompt is bounded (≤15000 chars) and redacted on store like
// prompt.sent. The prompt is re-read by the runner for delivery; safe query
// surfaces (run_activity) project these events as status only — never the body.
//
// Defined + frozen here so the transcript CAS primitives, the application
// service, and the MCP schema consume ONE closed set (no drift, no import cycle).
const CORRECTION_ID_RE = /^[A-Za-z0-9_-]+$/;
const CORRECTION_ID_MAX_LEN = 64;
const CORRECTION_PROMPT_MAX_LEN = 15000;

// M12-16: the closed set of Lead-facing correction OUTCOMES returned by
// run_correct (queued = just appended this call; pending = already queued, not
// yet delivered; delivered = the runner wrote it to provider stdin; rejected =
// refused or never deliverable). 第 165 批（TD-394）adds the stop-then-continue
// outcomes: continued = the Lead's stop was executed AND the continuation child
// started; stopped_not_continued = the stop was executed but the continuation
// was refused afterwards. queued≠delivered≠executed.
export const CORRECTION_OUTCOMES = Object.freeze([
  "queued", "pending", "delivered", "rejected", "continued", "stopped_not_continued",
]);

// M12-16: the closed set of correction rejection / non-delivery reasons. Every
// refusal (at queue time or at delivery time) records one of these — it is a
// normal closed-set outcome, NEVER a generic tool error. The runner's delivery
// failures use stdin_closed / send_failed; terminal race (provider finished
// before the queued turn could be delivered) uses terminal_race; queue-time
// refusals use the rest.
export const CORRECTION_REJECTION_REASONS = Object.freeze([
  "malformed_input", // correctionId / prompt shape failed validation
  "unknown_run", // no transcript / no envelope for the runId
  "workspace_mismatch", // run ownership != authorized workspace
  "not_correctable", // this lane or this run has no in-flight correction channel
  "not_ready", // run not yet at a correction-eligible state
  "terminal_run", // run already terminal at queue time (queue-time race)
  "duplicate", // correctionId already queued with a DIFFERENT prompt body
  "already_delivered", // correctionId already delivered; re-queue refused
  "terminal_race", // queued but provider terminated before delivery
  "stdin_closed", // provider stdin was closed when delivery was attempted
  "send_failed", // bounded stdin write failed for another reason
]);

// M12-16: the reasons a runner-side delivery may fail (closed subset of
// CORRECTION_REJECTION_REASONS). The sendCorrection handle contract returns one
// of these; the runner records run.correction_delivery_failed with it.
const CORRECTION_DELIVERY_FAIL_REASONS = Object.freeze(["stdin_closed", "send_failed"]);

// M12-16: internal (richer) per-correction status derived by projectCorrections.
// Excludes "queued" (that is a per-call outcome the service derives, not a
// stored status): a stored requested-but-unclaimed correction is "pending".
const CORRECTION_STATUSES = Object.freeze([
  "pending", // requested, not yet claimed
  "claimed", // runner claimed, delivery not yet recorded
  "delivered", // runner wrote the turn to provider stdin
  "delivery_failed", // delivery attempted, stdin write refused (terminal for it)
  "rejected", // terminal race / never deliverable (terminal for it)
]);

// M12-6 Package 3B: shared input bounds for the reverify setup contract. Bound
// here for the same cycle-free reason as REVERIFY_REASONS — the transcript CAS
// primitive, the application service, and the MCP schema all consume one SSOT.
// setupCommands is OPTIONAL (a reverify may re-run the original assertions with
// no new setup); each declared command is a non-empty bounded string.
export const REVERIFY_SETUP_COMMANDS_LIMIT = 32;
export const REVERIFY_SETUP_COMMAND_MAX_LENGTH = 512;
// M12-13: the reverify timeout IS the per-command execution timeout. The
// REVERIFY_* constants are ALIASES of the shared bounds in delivery.js — one
// range, no second authority — so the reverify CLI/MCP wire bounds cannot drift
// from start/resume verification. The DEFAULT applies only when the field is
// absent; a malformed PRESENT value fails closed.
export const REVERIFY_TIMEOUT_MS_MIN = VERIFICATION_TIMEOUT_MS_MIN;
export const REVERIFY_TIMEOUT_MS_MAX = VERIFICATION_TIMEOUT_MS_MAX;
export const REVERIFY_TIMEOUT_MS_DEFAULT = VERIFICATION_TIMEOUT_MS_DEFAULT;

// M12-9: the frozen closed set of delivery-decision POLICY codes. Defined at
// the transcript decision-facts authority (validateDeliveryFacts +
// tryAppendDecision) so the thrower and the machine protocol share ONE SSOT.
// The application layer re-exports these (appending the non-error
// already_decided outcome); the MCP schema enum is built from that derivation.
// A code is thrown ONLY via DeliveryDecisionPolicyError — never parsed from a
// human message.
export const DELIVERY_DECISION_POLICY_CODES = Object.freeze([
  "verification_failed",
  "delivery_malformed",
  "terminal_not_eligible",
  "delivery_unavailable",
]);

/**
 * M12-9: the dedicated error type for delivery-decision policy rejections.
 *
 * `code` is the machine protocol (a member of DELIVERY_DECISION_POLICY_CODES);
 * `message` is human diagnostics ONLY and is never parsed by consumers — the
 * application classifier accepts nothing but this type + its closed-set code.
 */
export class DeliveryDecisionPolicyError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "DeliveryDecisionPolicyError";
    this.code = code;
  }
}

// TD-231: CAS policy subset of the application repackage rejection contract.
// Consumers must check both the dedicated type and this closed set.
// TD-234 验收修（opus C5，2026-10-08）：correction CAS 的形状拒绝专用类型——
// 调用方（runCorrection）只把这一类归为 malformed_input，其余（锁超时、
// SyntaxError、I/O 故障——共同点是无系统码的 plain Error）一律意外上抛。
export class CorrectionShapeError extends Error {
  constructor(message) {
    super(message);
    this.name = "CorrectionShapeError";
  }
}

export const REPACKAGE_CAS_POLICY_CODES = Object.freeze([
  "durable_chain_inconsistent",
  "scope_violation",
  "candidate_ineligible",
  "candidate_contract_malformed",
]);

export class RepackageCasPolicyError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "RepackageCasPolicyError";
    this.code = code;
  }
}

export const RECOVERY_CANDIDATE_KINDS = Object.freeze([
  "disallowed_scope",
  "backend_failed",
  "process_missing",
]);
// Round 4 Bundle A: members are referenced from the STATE_CHANGE_REASONS SSOT
// (never retyped literals) and exported so the guard test can assert the
// subset relation BACKEND_RECOVERY_REASONS ⊆ STATE_CHANGE_REASONS.
export const BACKEND_RECOVERY_REASONS = new Set([
  STATE_CHANGE_REASON.backend_error,
  STATE_CHANGE_REASON.backend_stream_ended,
]);

// M12-19: the closed-set terminal reason + safe confirmation fact type that mark
// a Lead-authorized, zero-model settlement of an orphaned process-backed run
// whose detached runner/provider process is provably gone. Defined here (next
// to classifyRecoveryCandidate, the durable authority on the reason) so the
// application liveness SSOT (processRecovery.js) and run_delivery_repackage can
// import them without a circular dependency.
// Round 4 Bundle A: the value derives from the STATE_CHANGE_REASONS SSOT
// (guarded as a member), never a second literal.
export const PROCESS_MISSING_RECOVERY_REASON = STATE_CHANGE_REASON.process_missing;
export const PROCESS_MISSING_CONFIRMED_TYPE = "run.process_missing_confirmed";
const BACKEND_RECOVERY_CONFLICT_TYPES = new Set([
  "run.isolation_violation",
  "run.budget_exceeded",
  "run.timed_out",
  "run.aborted",
]);

function _sameDeliveryIdentity(left, right, runId) {
  return Boolean(
    left
      && right
      && typeof left === "object"
      && typeof right === "object"
      && left.runId === runId
      && right.runId === runId
      && isCanonicalCommitId(left.baseCommit)
      && isCanonicalCommitId(left.deliveryCommit)
      && left.baseCommit === right.baseCommit
      && left.deliveryCommit === right.deliveryCommit,
  );
}

function _normalizeApprovedPaths(paths) {
  if (!Array.isArray(paths) || paths.length === 0) return null;
  if (!paths.every((p) => isValidRepoRelativePath(p))) return null;
  const normalized = [...new Set(paths)].sort();
  if (normalized.length !== paths.length) return null;
  if (normalized.some((p, index) => p !== paths[index])) return null;
  return normalized;
}

// M12-6 Package 3B: normalize + bound the optional reverify setupCommands. Each
// command is a non-empty bounded string (trimmed); the list length is capped.
// setupCommands is the ONLY thing a Lead may add on a reverify (original
// assertion commands are immutable) — so it is validated defensively at the
// transcript CAS layer as well as in the application service.
function _normalizeReverifySetup(setupCommands) {
  if (setupCommands === undefined || setupCommands === null) return [];
  if (!Array.isArray(setupCommands)) {
    throw new Error("setupCommands must be an array");
  }
  if (setupCommands.length > REVERIFY_SETUP_COMMANDS_LIMIT) {
    throw new Error(`setupCommands exceeds ${REVERIFY_SETUP_COMMANDS_LIMIT} entries`);
  }
  const out = [];
  for (const cmd of setupCommands) {
    if (typeof cmd !== "string") {
      throw new Error("setupCommands must be strings");
    }
    const trimmed = cmd.trim();
    if (trimmed.length === 0) {
      throw new Error("setupCommands must be non-empty");
    }
    if (trimmed.length > REVERIFY_SETUP_COMMAND_MAX_LENGTH) {
      throw new Error(`setupCommand exceeds ${REVERIFY_SETUP_COMMAND_MAX_LENGTH} characters`);
    }
    out.push(trimmed);
  }
  return out;
}

function _originalAllowedPaths(events, runId) {
  const started = events.filter(
    (e) => e && e.type === "run.started" && e.runId === runId,
  );
  if (started.length !== 1) return null;
  return _normalizeApprovedPaths(started[0].delivery?.allowedPaths);
}

function _verificationOutcomeFromType(type) {
  if (type === "run.delivery_verification_passed") return "passed";
  if (type === "run.delivery_verification_failed") return "failed";
  if (type === "run.delivery_verification_unavailable") return "unavailable";
  return null;
}

/**
 * Classify the durable origin of a model-free recovery.
 *
 * Pure transcript projection only: it never reads Git or decides whether a
 * candidate is semantically acceptable. The application layer adds workspace,
 * exact-base, and complete-inventory proof before exposing or packaging a
 * backend-failed candidate.
 *
 * For process_missing, the durable proof is a Lead-confirmed settlement: one
 * terminal transition to failed carrying PROCESS_MISSING_RECOVERY_REASON AND
 * exactly one PROCESS_MISSING_CONFIRMED_TYPE confirmation fact, written
 * atomically with the transition by run_delivery_repackage. The conservative
 * liveness proof (owner lease + dead child PID) that justified the settlement is
 * a runtime fact owned by processRecovery.js — this pure projection only
 * recognizes the durable record it left behind. A lone terminal transition
 * carrying the reason WITHOUT the paired confirmation fact does NOT classify
 * (defensive: never recover on an incomplete durable record).
 *
 * @param {object[]} events
 * @param {string} runId
 * @returns {"disallowed_scope"|"backend_failed"|"process_missing"|null}
 */
export function classifyRecoveryCandidate(events, runId) {
  if (!Array.isArray(events) || typeof runId !== "string" || runId.length === 0) return null;
  const bound = events.filter((event) => event && event.runId === runId);
  const failures = bound.filter((event) => event.type === "run.delivery_failed");
  if (failures.length === 1 && failures[0].deliveryCode === "disallowed_path") {
    return "disallowed_scope";
  }
  if (failures.length !== 0) return null;

  const terminalTransitions = bound.filter(
    (event) => event.type === "run.state_change" && TERMINAL_STATES.includes(event.to),
  );
  if (terminalTransitions.length !== 1) return null;
  const terminalTransition = terminalTransitions[0];
  if (terminalTransition.to !== "failed") return null;

  // process_missing: a Lead-confirmed orphan settlement. The closed-set terminal
  // reason + exactly one safe confirmation fact (written atomically with the
  // transition) is the durable record; same conflict / scorecard gates as the
  // other recovery kinds. No stop_verified requirement — the orphaned process
  // died without a clean stop; the confirmation fact is the safe substitute.
  if (terminalTransition.reason === PROCESS_MISSING_RECOVERY_REASON) {
    const confirmations = bound.filter(
      (event) => event.type === PROCESS_MISSING_CONFIRMED_TYPE,
    );
    if (confirmations.length !== 1) return null;
    if (bound.some((event) => BACKEND_RECOVERY_CONFLICT_TYPES.has(event.type))) return null;
    if (bound.some((event) => event.type === "scorecard.checked" && event.passed === false)) return null;
    return "process_missing";
  }

  if (!BACKEND_RECOVERY_REASONS.has(terminalTransition.reason)) return null;
  if (!bound.some((event) => event.type === "run.stop_verified")) return null;
  if (bound.some((event) => event.type === "run.stop_unverified")) return null;
  if (bound.some((event) => BACKEND_RECOVERY_CONFLICT_TYPES.has(event.type))) return null;
  if (bound.some((event) => event.type === "scorecard.checked" && event.passed === false)) return null;
  return "backend_failed";
}

/**
 * Return the one valid recovery provenance for a created DeliveryRef, or null.
 * This is the shared durable-chain authority for readiness and Lead acceptance.
 */
export function findValidRepackageProvenance(events, runId, createdRef) {
  if (!Array.isArray(events) || !_sameDeliveryIdentity(createdRef, createdRef, runId)) return null;
  if (!Array.isArray(createdRef.changedFiles) || createdRef.changedFiles.length === 0) return null;
  if (!createdRef.changedFiles.every((p) => isValidRepoRelativePath(p))) return null;

  const recoveryKind = classifyRecoveryCandidate(events, runId);
  if (!recoveryKind) return null;

  const provenance = events.filter(
    (e) => e && e.type === "run.delivery_repackaged" && e.runId === runId,
  );
  if (provenance.length !== 1) return null;
  const event = provenance[0];
  if (!_sameDeliveryIdentity(event.delivery, createdRef, runId)) return null;
  if (event.source !== "packaged" && event.source !== "recovered") return null;
  // Older disallowed_path recovery events predate recoveryKind. Preserve those
  // durable chains, while requiring every backend-failed provenance to carry
  // the explicit closed-set kind.
  const eventKind = event.recoveryKind
    ?? (recoveryKind === "disallowed_scope" ? "disallowed_scope" : null);
  if (eventKind !== recoveryKind) return null;
  const approved = _normalizeApprovedPaths(event.approvedAllowedPaths);
  if (!approved) return null;
  const original = _originalAllowedPaths(events, runId);
  if (!original || original.some((p) => !isPathAllowed(p, approved))) return null;
  if (createdRef.changedFiles.some((p) => !isPathAllowed(p, approved))) return null;
  return event;
}

function _reverificationOutcomeFromType(type) {
  if (type === "run.delivery_reverification_passed") return "passed";
  if (type === "run.delivery_reverification_failed") return "failed";
  if (type === "run.delivery_reverification_unavailable") return "unavailable";
  return null;
}

// =====================================================================
// TD-179: the shared pure delivery-facts authority helpers.
//
// validateDeliveryFacts(events, { expectedRunId, allowVerificationPending })
// is the ONE facts authority reused by the read surfaces (gatherDeliveryView /
// projectDeliveryReadiness / the await terminal outcome) and the in-lock
// decision writer (tryAppendDecision). The helpers below are its private
// clauses — there is no second decision validator anywhere else.
// =====================================================================

// The closed set of verification statuses a DeliveryRef may declare.
const DELIVERY_REF_VERIFICATION_STATUSES = new Set([
  "pending",
  ...DELIVERY_VERIFICATION_OUTCOMES,
]);

/**
 * TD-179: the `to` of the LAST run.state_change bound to runId at an index
 * strictly below `beforeIndex`, or null when the prefix has none. Append
 * order (array order) is the ordering authority — seq absence is allowed.
 * @private
 */
function _lastBoundStateChangeBefore(events, runId, beforeIndex) {
  for (let index = Math.min(beforeIndex, events.length) - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event && event.type === "run.state_change" && event.runId === runId) {
      return event.to;
    }
  }
  return null;
}

/**
 * TD-179 (batch-87 relaxation): the durable terminal settlement a bounded
 * pending reject requires, judged on the events STRICTLY BEFORE `beforeIndex`.
 * The decision writer (tryAppendDecision) passes events.length + 1 (the whole
 * current transcript); the read-side decision validator
 * (_validateBoundDecisionEvent) passes the decision's own index (its
 * append-order prefix) — both therefore settle the same prefix and share ONE
 * predicate, so a pending reject the writer admitted can never be judged
 * malformed on the next read. Exactly two shapes qualify:
 *   - the LAST bound run.state_change is a transition to `completed`; OR
 *   - it is a transition to `failed` AND that prefix carries a valid
 *     repackage provenance for the created ref (findValidRepackageProvenance)
 *     — the repackaged delivery whose verification never settled.
 * A transcript with NO bound state_change, or a nonterminal last one, never
 * qualifies — legacy last-event inference stays insufficient (appending a
 * decision event would itself become the last event and regress a
 * legacy-inferred terminal state).
 * @private
 */
function _pendingRejectSettlementEligible(events, runId, beforeIndex, createdRef) {
  const to = _lastBoundStateChangeBefore(events, runId, beforeIndex);
  if (to === "completed") return true;
  if (to !== "failed") return false;
  const prefix = events.slice(0, Math.min(beforeIndex, events.length));
  return findValidRepackageProvenance(prefix, runId, createdRef) !== null;
}

// 决定 0101：任何信封里的 reverify 事实（`run.delivery_reverification_*` 是
// reverify 链的事件命名空间，含畸形与孤立的）。原 runSettlement.js 的定义原样
// 搬入；runSettlement.js 从这里导入并照旧导出，既有消费者不改。
export function hasReverifyFact(events) {
  return events.some(
    (e) => e && typeof e.type === "string" && e.type.startsWith("run.delivery_reverification_"),
  );
}

/**
 * 决定 0101 第 1 条：这个交付是否"派发时声明了无可跑验证"。写门
 * （tryAppendDecision）、恢复资格（validateDeliveryFacts 的 recoveryAcceptable）
 * 与已有决定的读面校验（_validateBoundDecisionEvent）共用这一个纯谓词。三条
 * 同时成立才为真：
 *   - created ref 自己声明：verification.commands 是空数组（缺失/非数组都为假），
 *     unavailableReason 是 trim 后非空的字符串——只看 created ref，结果事件或
 *     决定快照上补出的理由不算；
 *   - 恰有一条绑定该 runId 的原始结果事件，类型是
 *     run.delivery_verification_unavailable（只认原始事件族
 *     run.delivery_verification_*，不认 reverify 链）；
 *   - 转录里没有任何 reverify 事实（hasReverifyFact 为假）。
 * 纯函数：不读盘、不抛错；拿不准的输入一律返回假。
 */
export function isDeclaredUnverifiableDelivery(events, runId, createdRef) {
  const verification = createdRef?.verification;
  if (!verification || typeof verification !== "object") return false;
  if (!Array.isArray(verification.commands) || verification.commands.length !== 0) return false;
  if (typeof verification.unavailableReason !== "string"
    || verification.unavailableReason.trim().length === 0) return false;
  if (!Array.isArray(events) || typeof runId !== "string" || runId.length === 0) return false;
  const outcomes = events.filter(
    (e) => e && DELIVERY_VERIFICATION_OUTCOME_TYPES.has(e.type) && e.runId === runId,
  );
  if (outcomes.length !== 1 || outcomes[0].type !== "run.delivery_verification_unavailable") {
    return false;
  }
  return !hasReverifyFact(events);
}

/**
 * TD-179: validate the single bound decision event against the created ref,
 * the (optional) original outcome event, and the reverify chain projection.
 *
 * Normative rules (docs/02-architecture.md delivery-decision section):
 *   - identity: the decision's DeliveryRef must be a usable object with the
 *     SAME canonical (runId, baseCommit, deliveryCommit) as the created ref;
 *   - any PRESENT top-level deliveryCommit / embedded verifiedCommit must
 *     agree with the created commit (missing historical optionals allowed —
 *     never invented, never conflicting);
 *   - the decision's verification status must be present and known — missing
 *     or unknown is always invalid;
 *   - a PENDING decision can only be a reject: explicitly stamped rejected,
 *     created explicitly declared pending, a durable terminal settlement
 *     EARLIER in append order — the last bound state_change is completed, or
 *     failed with a valid repackage provenance for the created ref (the
 *     shared _pendingRejectSettlementEligible predicate) — and no original
 *     outcome before the decision (a later real outcome stays a legal
 *     display fact). A pending accepted can never be legalized — not even by
 *     a later pass;
 *   - a NONPENDING decision needs an earlier matching original outcome or a
 *     valid (complete) reverify backing in its transcript prefix — the
 *     NEAREST complete reverify chain before the decision is the backing
 *     result (with at most two chains, a later pending chain never supports
 *     an earlier decision and an earlier chain is superseded); an accepted
 *     must be passed, EXCEPT a delivery the 决定 0101 predicate declares
 *     unverifiable, whose accepted snapshot may claim "unavailable" backed by
 *     the earlier bound original unavailable outcome (never a reverify chain).
 *     Legacy tolerance ONLY: a missing or "pending"
 *     acceptance stamp on such a backed nonpending snapshot.
 *
 * @param {object} decision — the bound run.delivery_accepted/rejected event
 * @param {object} ctx — { events, runId, createdRef, createdCommit,
 *   outcomeEvent, reverifyChain }
 * @returns {string|null} a human diagnostics message, or null when valid
 * @private
 */
function _validateBoundDecisionEvent(decision, {
  events, runId, createdRef, createdCommit, outcomeEvent, reverifyChain,
}) {
  const ref = decision?.delivery;
  if (!ref || typeof ref !== "object") {
    return "decision event is missing a usable DeliveryRef";
  }
  if (!_sameDeliveryIdentity(ref, createdRef, runId)) {
    return "decision event DeliveryRef identity does not match the delivery_created ref (runId binding + canonical base/delivery commit required)";
  }
  if (decision.deliveryCommit !== undefined && decision.deliveryCommit !== createdCommit) {
    return "decision event top-level deliveryCommit does not match the delivery_created commit";
  }
  const decisionVerified = ref.verification?.verifiedCommit;
  if (decisionVerified !== undefined && decisionVerified !== createdCommit) {
    return "decision event verifiedCommit does not match the delivery commit";
  }
  const claimed = ref.verification?.status;
  if (!DELIVERY_REF_VERIFICATION_STATUSES.has(claimed)) {
    return "decision event verification status is missing or unknown";
  }
  const decisionIndex = events.indexOf(decision);
  const prefix = events.slice(0, decisionIndex);
  if (!prefix.some((event) => event?.type === "run.delivery_created"
    && event.runId === runId && event.delivery === createdRef)) {
    return "decision event has no earlier delivery_created backing";
  }
  const expectedStamp = decision.type === "run.delivery_accepted" ? "accepted" : "rejected";
  const stamp = ref.acceptance?.status;

  if (claimed === "pending") {
    if (decision.type !== "run.delivery_rejected") {
      return "a pending-verification decision can only be a reject; an accepted whose ref still declares verification pending is a durable conflict";
    }
    if (stamp !== "rejected") {
      return "a pending-verification reject must be explicitly stamped acceptance \"rejected\"";
    }
    if (createdRef.verification?.status !== "pending") {
      return "a pending-verification decision requires delivery_created to explicitly declare verification.status \"pending\"";
    }
    if (!_pendingRejectSettlementEligible(events, runId, decisionIndex, createdRef)) {
      return "a pending-verification decision requires an earlier bound completed run.state_change, or a failed one with a valid repackage provenance";
    }
    for (let index = 0; index < decisionIndex; index += 1) {
      const event = events[index];
      if (event && DELIVERY_VERIFICATION_OUTCOME_TYPES.has(event.type) && event.runId === runId) {
        return "a pending-verification decision conflicts with an earlier original verification outcome";
      }
    }
    if (reverifyChain.status !== "none") {
      return "a pending-verification decision conflicts with a reverify chain";
    }
    return null;
  }

  // Nonpending snapshot: it must be BACKED by an earlier matching original
  // outcome or a valid (complete) reverify chain outcome in the prefix.
  let backed = false;
  let backedByOriginalOutcome = false;
  if (outcomeEvent) {
    const outcomeIndex = events.indexOf(outcomeEvent);
    if (outcomeIndex >= 0 && outcomeIndex < decisionIndex
      && _verificationOutcomeFromType(outcomeEvent.type) === claimed) {
      backed = true;
      backedByOriginalOutcome = true;
    }
  }
  // A request appended later cannot retroactively authorize this snapshot.
  // With at most two chains, the backing reverify result is the NEAREST
  // COMPLETE chain in the decision's prefix — a later (possibly still-pending)
  // chain never supports an earlier decision, and an earlier chain's result is
  // superseded by the nearest complete one.
  const priorReverify = projectReverifyChain(prefix, runId, createdRef);
  if (!backed) {
    const nearestComplete = [...priorReverify.links]
      .reverse()
      .find((link) => link.status === "complete");
    if (nearestComplete && nearestComplete.effectiveStatus === claimed) backed = true;
  }
  if (!backed) {
    return "decision event verification status has no earlier matching original outcome or valid reverify backing";
  }
  if (decision.type === "run.delivery_accepted" && claimed !== "passed") {
    // 决定 0101 第 3 条：accepted 快照声明 unavailable 时，仅当交付满足"声明
    // 无可跑验证"谓词，且背书来自决定之前那条绑定的原始 unavailable 结果事件
    // （不是 reverify 链——hasReverifyFact 为假时 reverify 链本就不存在）才
    // 有效；其余组合照旧报原来的错误。
    const declaredUnverifiable = claimed === "unavailable"
      && backedByOriginalOutcome
      && isDeclaredUnverifiableDelivery(events, runId, createdRef);
    if (!declaredUnverifiable) {
      return "an accepted decision must be backed by a passed verification";
    }
  }
  if (stamp !== undefined && stamp !== expectedStamp && stamp !== "pending") {
    return "decision event acceptance status disagrees with the event type";
  }
  return null;
}

// M12-6 Package 3B1: is this durable reverify REQUEST event envelope-bound to
// runId, identity-bound to createdRef, top-level-commit-bound, and shape-valid
// (closed-set reason, bounded setupCommands)? Any failure — a foreign envelope
// runId, a mismatched embedded identity (runId/commit/base/artifact), a
// missing/noncanonical/different top-level deliveryCommit, an unknown reason,
// or blank/non-string/too-many/too-long setup commands — marks the event as a
// durable CONFLICT: the chain must project "malformed" and the CAS primitives
// must refuse to reuse or extend it.
function _isValidReverifyRequestedEvent(event, runId, createdRef) {
  if (!event || typeof event !== "object") return false;
  if (event.runId !== runId) return false;
  if (!_sameDeliveryIdentity(event.delivery, createdRef, runId)) return false;
  // M12-6 Package 3B1: the event's top-level deliveryCommit must be canonical
  // AND equal to the embedded immutable deliveryCommit (hence the created
  // commit). A missing/noncanonical/different value is a durable conflict —
  // the CAS must never reuse the request for verification.
  if (!isCanonicalCommitId(event.deliveryCommit)) return false;
  if (event.deliveryCommit !== event.delivery.deliveryCommit) return false;
  if (!REVERIFY_REASONS.includes(event.reason)) return false;
  // `attempt` is optional and defaults to 1 (a legacy request carries no
  // attempt field). When PRESENT it must be exactly the integer 1 or 2 — any
  // other value (3+, 0, fractional, non-number) is a durable conflict.
  if (event.attempt !== undefined
    && (!Number.isInteger(event.attempt) || event.attempt < 1 || event.attempt > 2)) {
    return false;
  }
  // setupCommands is optional (a reverify may re-run the original assertions
  // with no new setup); when present it must be a bounded list of non-empty
  // bounded strings — the same contract the appender enforces.
  if (event.setupCommands === undefined) return true;
  if (!Array.isArray(event.setupCommands)) return false;
  if (event.setupCommands.length > REVERIFY_SETUP_COMMANDS_LIMIT) return false;
  return event.setupCommands.every(
    (cmd) => typeof cmd === "string"
      && cmd.trim().length > 0
      && cmd.length <= REVERIFY_SETUP_COMMAND_MAX_LENGTH,
  );
}

// M12-6 Package 3B1: is this durable reverify OUTCOME event envelope-bound to
// runId, identity-bound to createdRef, AND top-level-commit-bound (canonical
// top-level deliveryCommit equal to the embedded immutable commit)?
// Verification-contract validation is a separate step
// (_isValidReverifyOutcomeEvent); this helper is the envelope/identity/binding
// half of the conflict test.
function _isBoundReverifyOutcomeEvent(event, runId, createdRef) {
  return Boolean(
    event
      && typeof event === "object"
      && event.runId === runId
      && _sameDeliveryIdentity(event.delivery, createdRef, runId)
      && isCanonicalCommitId(event.deliveryCommit)
      && event.deliveryCommit === event.delivery.deliveryCommit,
  );
}

// M12-6 Package 3B1: does this bound reverify OUTCOME event satisfy the
// verification event contract — the same contract the original verification
// outcome events must satisfy (canonical commit equality + status derived from
// the closed-set type), plus the durable reverify shape:
//   - the event type agrees EXACTLY with the embedded delivery.verification.status;
//   - verifiedCommit is canonical AND equal to the immutable deliveryCommit
//     (the embedded commit — already bound to the created commit above);
//   - a failed ref carries a CLOSED-SET failureCode (REVERIFY_FAILURE_CODES —
//     the single shared allowlist, never duplicated);
//   - an unavailable ref carries a non-empty unavailableReason.
// Any violation is a durable CONFLICT: the chain projects "malformed", the CAS
// never reuses it and never appends onto it, and the decision path never sees
// an effective pass from it.
function _isValidReverifyOutcomeEvent(event, runId, createdRef) {
  if (!_isBoundReverifyOutcomeEvent(event, runId, createdRef)) return false;
  const status = _reverificationOutcomeFromType(event.type);
  const verification = event.delivery?.verification;
  if (!status || !verification || typeof verification !== "object") return false;
  if (verification.status !== status) return false;
  if (!isCanonicalCommitId(verification.verifiedCommit)) return false;
  if (verification.verifiedCommit !== event.delivery.deliveryCommit) return false;
  if (status === "failed") {
    if (!REVERIFY_FAILURE_CODES.includes(verification.failureCode)) return false;
  } else if (status === "unavailable") {
    if (
      typeof verification.unavailableReason !== "string"
      || verification.unavailableReason.trim().length === 0
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Pair the BOUND reverify events, in transcript order, into per-attempt links.
 *
 * Each requested event opens one link (its `attempt`, defaulting to 1); the
 * NEXT bound outcome event closes it. The pairing rules are the durable chain
 * shape — any violation returns `{ok:false}` (malformed, fail-closed):
 *   - an outcome with no open request (orphan, or outcome before its request);
 *   - a second request while the previous link is still open;
 *   - a second attempt-1 request;
 *   - an attempt-2 request without EXACTLY one prior COMPLETE link that FAILED
 *     with a code in REVERIFY_SECOND_ATTEMPT_ELIGIBLE_CODES;
 *   - more than two links.
 *
 * Returns `{ok:true, links}` where each link is
 * `{attempt, requestedEvent, outcomeEvent|null, reason, status, effectiveStatus}`
 * (status "pending" while the link's outcome is not yet durable, "complete"
 * once it is). `{ok:false}` otherwise. Pure; never reads Git.
 *
 * @param {object[]} events
 * @param {string} runId
 * @param {object} createdRef
 * @returns {{ok:true, links: object[]}|{ok:false, reqBound: object[], outBound: object[]}}
 */
export function pairReverifyLinks(events, runId, createdRef) {
  const requested = events.filter((e) => e && e.type === "run.delivery_reverification_requested");
  const outcomes = events.filter((e) => e && DELIVERY_REVERIFICATION_OUTCOME_TYPES.has(e.type));
  const reqBound = requested.filter((e) => _isValidReverifyRequestedEvent(e, runId, createdRef));
  const outBound = outcomes.filter((e) => _isValidReverifyOutcomeEvent(e, runId, createdRef));
  // Any reverify event that is not fully bound + shape-valid is a durable
  // conflict → malformed. The conflict is VISIBLE through the status, never
  // filtered away by an envelope pre-filter.
  if (requested.length !== reqBound.length || outcomes.length !== outBound.length) {
    return { ok: false, reqBound, outBound };
  }
  const reqSet = new Set(reqBound);
  const outSet = new Set(outBound);
  const links = [];
  let open = null;
  for (const event of events) {
    if (reqSet.has(event)) {
      const attempt = event.attempt ?? 1;
      if (open !== null) return { ok: false, reqBound, outBound };
      if (attempt === 1) {
        // A second attempt-1 request (after any prior link) is a conflict.
        if (links.length !== 0) return { ok: false, reqBound, outBound };
      } else {
        // attempt === 2: requires exactly one prior COMPLETE link that FAILED
        // with an eligible code — anything else is an unqualified second try.
        if (links.length !== 1
          || links[0].status !== "complete"
          || links[0].effectiveStatus !== "failed"
          || !REVERIFY_SECOND_ATTEMPT_ELIGIBLE_CODES.includes(
            links[0].outcomeEvent?.delivery?.verification?.failureCode,
          )) {
          return { ok: false, reqBound, outBound };
        }
      }
      open = {
        attempt,
        requestedEvent: event,
        outcomeEvent: null,
        reason: event.reason ?? null,
        status: "pending",
        effectiveStatus: null,
      };
    } else if (outSet.has(event)) {
      if (open === null) return { ok: false, reqBound, outBound };
      open.outcomeEvent = event;
      open.status = "complete";
      open.effectiveStatus = _reverificationOutcomeFromType(event.type);
      links.push(open);
      open = null;
    }
  }
  if (links.length > 2) return { ok: false, reqBound, outBound };
  return { ok: true, links: open ? [...links, open] : links };
}

/**
 * M12-6 Package 3B (3B1 fail-closed): project the reverify audit chain for a
 * run/delivery.
 *
 * Strict closed set: "none" | "pending" | "complete" | "malformed". The
 * projection describes the LATEST chain (consumers take the latest link as the
 * current reverify truth); `links` lists every chain in order as
 * `{attempt, status, reason, effectiveStatus}` and `attempt` is the latest
 * chain's attempt number. A delivery carries AT MOST two chains: the first
 * request defaults to attempt 1 (a legacy request has no attempt field and
 * projects identically), and an attempt-2 chain may open only after a complete
 * first chain that failed with an eligible code. EVERY durable reverify event
 * counts — never pre-filtered by envelope runId first. An event is part of the
 * chain only when it is envelope-bound (runId === runId) AND identity-bound
 * (embedded DeliveryRef matches createdRef: runId/baseCommit/deliveryCommit)
 * AND top-level-commit-bound (canonical top-level deliveryCommit equal to the
 * embedded immutable commit) AND — for a requested event — shape-valid
 * (closed-set reason, attempt ∈ {1,2} when present, bounded setupCommands),
 * and — for an outcome event — verification-contract-valid (type agrees
 * EXACTLY with the embedded delivery.verification.status; verifiedCommit
 * canonical + equal to the immutable deliveryCommit; closed-set failure/
 * unavailable shape). A reverify event in a FOREIGN envelope, or bound but
 * identity/shape/contract-mismatched, is a durable conflict → "malformed"
 * (visible, never filtered away, never echoed as a clean chain).
 *
 *   none      — no valid requested, no valid outcome.
 *   pending   — the latest chain has a valid request and no outcome yet.
 *   complete  — the latest chain has exactly one valid request + one outcome.
 *   malformed — any other shape (duplicate requested/outcome, orphan outcome,
 *               order violation, an attempt-2 request without a qualifying
 *               failed first chain, more than two chains, a foreign-envelope
 *               event, or an identity/shape/contract-mismatched event).
 *               effectiveStatus is null → the decision gate and the
 *               effective-pass projection stay at the ORIGINAL status.
 *
 * Pure transcript projection: never reads Git, never verifies, never decides.
 * The application layer adds workspace + eligibility proof before exposing a
 * reverify; this projector only describes the auditable chain shape.
 *
 * @param {object[]} events
 * @param {string} runId
 * @param {object} createdRef
 * @returns {{status, requestedEvent, outcomeEvent, reason, effectiveStatus,
 *   attempt, links}}
 */
export function projectReverifyChain(events, runId, createdRef) {
  const empty = {
    status: "none",
    requestedEvent: null,
    outcomeEvent: null,
    reason: null,
    effectiveStatus: null,
    attempt: null,
    links: [],
  };
  if (!Array.isArray(events) || !_sameDeliveryIdentity(createdRef, createdRef, runId)) {
    return empty;
  }
  const pairing = pairReverifyLinks(events, runId, createdRef);
  if (!pairing.ok) {
    return {
      status: "malformed",
      requestedEvent: pairing.reqBound[0] ?? null,
      outcomeEvent: pairing.outBound[0] ?? null,
      reason: pairing.reqBound[0]?.reason ?? null,
      effectiveStatus: null,
      attempt: null,
      links: [],
    };
  }
  if (pairing.links.length === 0) {
    // No conflict and no bound events at all → a clean "none" chain.
    return empty;
  }
  const latest = pairing.links[pairing.links.length - 1];
  return {
    status: latest.status,
    requestedEvent: latest.requestedEvent,
    outcomeEvent: latest.outcomeEvent,
    reason: latest.reason,
    effectiveStatus: latest.effectiveStatus,
    attempt: latest.attempt,
    links: pairing.links.map((link) => ({
      attempt: link.attempt,
      status: link.status,
      reason: link.reason,
      effectiveStatus: link.effectiveStatus,
    })),
  };
}

export class JsonlTranscript {
  constructor(filePath, context) {
    this.filePath = filePath;
    this.context = context;
    this.seq = Number.isInteger(context?.initialSeq) ? context.initialSeq : 0;
    this.redactor = createSecretRedactor();
    // 登记守卫的夹具豁免：测试【点名】的合成事件类型（仅此实例放行）。
    // 不是目录级/实例级宽松开关——真实业务写出不在豁免面内；生产构造不传。
    const synthetic = Array.isArray(context?.syntheticEventTypes)
      ? context.syntheticEventTypes
      : [];
    for (const t of synthetic) {
      if (typeof t !== "string" || t.length === 0) {
        throw new Error("JsonlTranscript: syntheticEventTypes entries must be non-empty strings");
      }
    }
    this.syntheticEventTypes = new Set(synthetic);
  }

  redact(value) {
    return this.redactor.redact(value);
  }

  /**
   * 所有写出口共用的事件序列化入口：序列化前查登记表
   * （src/transcriptEvents.js——事件名与说明的唯一真值源）。
   * 未登记的类型经 reportUnregisteredTranscriptEventType 处理：
   * strict（WAO_TRANSCRIPT_EVENT_STRICT=1，测试基建）记账+抛错，事件不落盘；
   * 非 strict（生产默认）至多警告一次后照常序列化——绝不丢事件。
   * 本实例 syntheticEventTypes 点名的合成类型放行（测试夹具专属）。
   * 不取锁、不改字节——批量写出口逐条走这里，全部成功后仍一次追加。
   */
  _serializeEvent(event) {
    const type = event && typeof event === "object" ? event.type : undefined;
    if (!isRegisteredTranscriptEventType(type) && !this.syntheticEventTypes.has(type)) {
      reportUnregisteredTranscriptEventType(type);
    }
    return JSON.stringify(event);
  }

  async append(type, payload = {}) {
    await mkdir(dirname(this.filePath), { recursive: true });
    const releaseLock = await acquireAppendLock(this.filePath);
    try {
      // TD-235 残余（TD-234 同款）：锁内读失败不再吞成 0——ENOENT 仅在
      // 【证明确为首写】（this.seq===0：实例既无 initialSeq、未写过事件、也未
      // 读到过非空账本）时视为合法空账本；既有账本丢失（seq>0 的 ENOENT）、
      // 其余 I/O 故障、撕裂行 JSON.parse 失败一律上抛。
      let maxSeq;
      try {
        maxSeq = await readMaxSeq(this.filePath);
      } catch (err) {
        if (err && err.code === "ENOENT" && this.seq === 0) maxSeq = 0;
        else throw err;
      }
      this.seq = Math.max(this.seq, maxSeq) + 1;
      const event = {
        ...this.redact(payload),
        ts: new Date().toISOString(),
        seq: this.seq,
        runId: this.context.runId,
        agentId: this.context.agentId,
        type,
      };
      await appendFile(this.filePath, `${this._serializeEvent(event)}\n`, "utf8");
      return event;
    } finally {
      await releaseLock();
    }
  }

  /**
   * Round 4 Bundle B: append the `run.read_only_declared` durable fact —
   * EXACTLY ONCE per run.
   *
   * A read-only run is a DECLARATION (advisory observation, never a gate):
   * the control plane records that the Lead dispatched this run read-only so
   * the observation projector (runReadOnlyObservation.js) can bind its
   * authority to it. The payload is empty and bounded by construction — the
   * envelope (ts/seq/runId/agentId/type) IS the fact; no prompt, path, argv,
   * credential, or provider payload is carried.
   *
   * Idempotent under the same cross-process append lock as every other CAS
   * primitive: if a bound declaration already exists, this is a no-op — a
   * retrying caller (or a raced foreground/runner path) can never write a
   * duplicate declaration that would turn the projection ambiguous.
   *
   * @returns {Promise<{recorded: boolean}>}
   */
  async appendReadOnlyDeclared() {
    await mkdir(dirname(this.filePath), { recursive: true });
    const releaseLock = await acquireAppendLock(this.filePath);
    try {
      // TD-234（2026-10-08）+ 验收修（astra R2/P2-2）：锁内读失败不再吞——
      // ENOENT 仅在【证明确为首写】时视为合法空账本（this.seq === 0：实例既无
      // initialSeq、未写过事件、也未读过非空账本）；既有账本（restart/resume 传
      // initialSeq>0、本实例已 append、或本实例曾成功读到非空账本——含去重提前
      // 返回路径，读取成功即同步 findLastEventSeq）的 ENOENT = 账本丢失 = 异常
      // 上抛。其余 I/O/解析故障一律上抛。
      let events;
      try {
        events = await readTranscript(this.filePath);
      } catch (err) {
        if (err && err.code === "ENOENT" && this.seq === 0) events = [];
        else throw err;
      }
      if (events.length > 0) this.seq = Math.max(this.seq, findLastEventSeq(events));
      const already = events.some((e) => e && typeof e === "object"
        && e.type === "run.read_only_declared" && e.runId === this.context.runId);
      if (already) {
        // 会审验收修（astra P2-2，2026-10-08）：成功读到既有账本这一事实必须
        // 反映进 this.seq——否则同文件的后续新实例（seq=0）仍可借 ENOENT 豁免
        // 绕过 EXACTLY-ONCE 追加重复声明。
        this.seq = Math.max(this.seq, findLastEventSeq(events));
        return { recorded: false };
      }
      // In-lock direct write (same CAS discipline as tryClaimCorrection) — the
      // public append() re-acquires this lock, so it must NOT be called here.
      const seq = Math.max(this.seq, findLastEventSeq(events)) + 1;
      const event = {
        ts: new Date().toISOString(),
        seq,
        runId: this.context.runId,
        agentId: this.context.agentId,
        type: "run.read_only_declared",
      };
      await appendFile(this.filePath, `${this._serializeEvent(event)}\n`, "utf8");
      this.seq = seq;
      return { recorded: true };
    } finally {
      await releaseLock();
    }
  }

  /**
   * TD-377: append a NON-TERMINAL fact only while the run has no claimed
   * terminal state — one cross-process CAS step (read → judge → append) under
   * the same append lock as transitionState.
   *
   * Used by RunManager.resume for `run.rerun`: the claim above it may already
   * have lost to a stop/settle that landed a terminal while the new process
   * was spawning. The judge is `_detectExistingTerminal` (→
   * `claimedTerminalState`) — the SAME terminal claim rule transitionState
   * uses, never a second copy.
   *
   * Terminal already claimed → nothing is written and `{accepted:false, state}`
   * is returned (caller cleans up its own side effects). Otherwise the event
   * is appended in-lock (same direct-write discipline as
   * appendReadOnlyDeclared — public append() would re-acquire the lock) and
   * `{accepted:true, event}` is returned.
   *
   * @param {string} type
   * @param {object} [payload]
   * @returns {Promise<{accepted:true, event:object}|{accepted:false, state:string}>}
   */
  async appendUnlessTerminal(type, payload = {}) {
    await mkdir(dirname(this.filePath), { recursive: true });
    const releaseLock = await acquireAppendLock(this.filePath);
    try {
      // Same lock-read discipline as every other CAS primitive: ENOENT is a
      // legal empty ledger only when this instance proves it is the first
      // writer; every other read failure propagates.
      let events;
      try {
        events = await readTranscript(this.filePath);
      } catch (err) {
        if (err && err.code === "ENOENT" && this.seq === 0) events = [];
        else throw err;
      }
      if (events.length > 0) this.seq = Math.max(this.seq, findLastEventSeq(events));
      // Bound scope: only THIS run's claimed terminal blocks the fact (a foreign
      // forged terminal tail must not suppress the legitimate replay record —
      // same binding discipline as resume's terminal gate, R18-RES-2).
      const boundTerminal = _detectExistingTerminal(
        events.filter((event) => event && event.runId === this.context.runId),
      );
      if (boundTerminal) {
        this.seq = Math.max(this.seq, findLastEventSeq(events));
        return { accepted: false, state: boundTerminal };
      }
      const seq = Math.max(this.seq, findLastEventSeq(events)) + 1;
      const event = {
        ...this.redact(payload),
        ts: new Date().toISOString(),
        seq,
        runId: this.context.runId,
        agentId: this.context.agentId,
        type,
      };
      await appendFile(this.filePath, `${this._serializeEvent(event)}\n`, "utf8");
      this.seq = seq;
      return { accepted: true, event };
    } finally {
      await releaseLock();
    }
  }

  /**
   * TD-99：跨进程原子终态仲裁。
   *
   * 在已有 append lock 内一次完成：读事件 → 检查既有终态 → 分配 seq → 批量 append。
   * 不在持锁期间调公开 append()（避免嵌套锁死锁）——直接在锁内 readFile/appendFile。
   *
   * 仲裁规则（first terminal wins）：
   *   - 历史已有 terminal run.state_change → 拒绝任何新转移（含 running/submitted 复活）。
   *   - 有 state_change 但均非终态 → 不把 run.error/run.completed 等前置事实当终态。
   *   - 完全无 state_change → 用 findState 的 legacy fallback 判断是否有 legacy terminal
   *     fact（旧 transcript 兼容）。
   *
   * TD-100 收尾：options.attemptEvents——意图事件（如 run.stop_requested），无论
   * accepted/rejected 都同批写入。这样 stop 命令不再 claim 前单独 append stop_requested
   * （旧实现会被同一 transcript 的 _detectExistingTerminal 读到导致自拒绝），而是通过
   * attemptEvents 把 stop_requested 作为 claim 批次的一部分提交。持锁读取的旧 events
   * 不含本次 attemptEvents，不自拒绝。
   *
   * terminal 成功时，可将 terminal fact event（如 run.aborted/run.completed）与 state_change
   * 同批写入（options.factEvents），保证终态事实与状态转移原子落盘。
   * rejected 时写 run.state_change_rejected 审计事件（不静默消失），不写 factEvents。
   *
   * @param {string} from - 期望的源状态（信息性，不做严格校验）
   * @param {string} to - 目标状态
   * @param {string} reason
   * @param {{ factEvents?: Array<{type: string, payload?: object}>,
   *           attemptEvents?: Array<{type: string, payload?: object}>,
   *           expectedLastSeq?: number,
   *           targetSinceSeq?: number }} [options]
   *   factEvents: terminal 成功时同批写入（如 [{type:"run.aborted", payload:{...}}]）。
   *   attemptEvents: 无论 accepted/rejected 都同批写入（如 stop_requested）。
   *   expectedLastSeq: 证明时记下的最后 seq；锁内实读不一致即拒（observed_seq_changed）。
   *   targetSinceSeq: 调用方选停止目标时那份快照的最后 seq（TD-377）。锁内若出现
   *     绑定本 runId、seq 大于它、且是 run.rerun 或 reason=resume_claimed 的
   *     run.state_change，说明停止目标可能已被续跑换掉 → 拒绝（target_changed），
   *     不写终态。
   *   terminalScopeRunId: 只把绑定该 runId 的既有终态算作已认领终态（TD-377 的
   *     resume 认领用：外 run 伪造的终态尾条不得把合法续接挡成冲突——R18-RES-2
   *     的绑定纪律）。缺省不传 = 既有全局 first-terminal-wins，行为逐字节不变。
   * @returns {Promise<{accepted:true, state, transition, facts, attempts}|{accepted:false, state, rejection, attempts}>}
   */
  async transitionState(from, to, reason, options = {}) {
    await mkdir(dirname(this.filePath), { recursive: true });
    const releaseLock = await acquireAppendLock(this.filePath);
    try {
      // TD-234（2026-10-08）+ 验收修（astra R2/P2-2）：锁内读失败不再吞——
      // ENOENT 仅在【证明确为首写】时视为合法空账本（this.seq === 0：实例既无
      // initialSeq、未写过事件、也未读过非空账本）；既有账本（restart/resume 传
      // initialSeq>0、本实例已 append、或本实例曾成功读到非空账本——含去重提前
      // 返回路径，读取成功即同步 findLastEventSeq）的 ENOENT = 账本丢失 = 异常
      // 上抛。其余 I/O/解析故障一律上抛。
      let events;
      try {
        events = await readTranscript(this.filePath);
      } catch (err) {
        if (err && err.code === "ENOENT" && this.seq === 0) events = [];
        else throw err;
      }
      if (events.length > 0) this.seq = Math.max(this.seq, findLastEventSeq(events));
      // TD-377：可选的绑定作用域——只认本 run 自己的既有终态（resume 认领用；
      // 外 run 伪造的终态行不挡合法续接）。缺省仍是既有全局判定。
      const terminalScope = typeof options.terminalScopeRunId === "string"
        && options.terminalScopeRunId.length > 0
        ? events.filter((event) => event && event.runId === options.terminalScopeRunId)
        : events;
      const existing = _detectExistingTerminal(terminalScope);
      const baseSeq = Math.max(this.seq, findLastEventSeq(events));
      const attemptEvents = Array.isArray(options.attemptEvents) ? options.attemptEvents : [];
      const ts = new Date().toISOString();
      const ctx = { runId: this.context.runId, agentId: this.context.agentId };
      const safeReason = this.redactor.redactString(String(reason));

      // 先分配 attemptEvents 的 seq（无论 accepted/rejected 都写）。
      let seq = baseSeq;
      const lines = [];
      const writtenAttempts = [];
      for (const ae of attemptEvents) {
        seq += 1;
        const ev = { ...this.redact(ae.payload ?? {}), ts, seq, ...ctx, type: ae.type };
        lines.push(this._serializeEvent(ev));
        writtenAttempts.push(ev);
      }

      // 证明之后的新事件守卫：调用方在开始证明前记下的最后 seq 与锁内实读不一致
      // ——证明与写入之间转录长过（例如别的写入者在此期间追加了事件）。拒绝且不写
      // 终态（attemptEvents 与审计事件照 first_terminal_wins 拒绝路径同批落盘），
      // 调用方重新读、重新证明。先于既有终态检查：终态若也是新落的，陈旧的是
      // 调用方的证明本身。不传该选项时本分支不可达——行为逐字节不变。
      if (Number.isInteger(options.expectedLastSeq)) {
        const observedLastSeq = findLastEventSeq(events);
        if (observedLastSeq !== options.expectedLastSeq) {
          const rejectionPayload = {
            attemptedTo: to,
            attemptedReason: safeReason,
            expectedLastSeq: options.expectedLastSeq,
            observedLastSeq,
            reason: "observed_seq_changed",
          };
          seq += 1;
          const rejectionEvent = { ts, seq, ...ctx, type: "run.state_change_rejected", ...rejectionPayload };
          lines.push(this._serializeEvent(rejectionEvent));
          await appendFile(this.filePath, `${lines.join("\n")}\n`, "utf8");
          this.seq = seq;
          return {
            accepted: false,
            // TD-377 续修：带绑定作用域时返回状态也按作用域算——未过滤的
            // findState 会让外 run 的伪造终态把"seq 变了"错标成"已终态"。
            state: existing ?? findState(terminalScope),
            rejection: rejectionPayload,
            attempts: writtenAttempts,
          };
        }
      }

      // TD-377：停止目标校验。调用方的停止目标来自它选目标时那份快照（第
      // targetSinceSeq 个 seq）；锁内看到快照之后又落了续跑认领或重放，目标进程
      // 可能已经换了。与 observed_seq_changed 同一写法：attemptEvents 与拒绝审计
      // 同批落盘，不写终态。只认绑定本 runId 的事件。
      if (Number.isInteger(options.targetSinceSeq)) {
        const movedTarget = events.find((event) => event && event.runId === this.context.runId
          && Number.isInteger(event.seq) && event.seq > options.targetSinceSeq
          && (event.type === "run.rerun"
            || (event.type === "run.state_change" && event.reason === STATE_CHANGE_REASON.resume_claimed)));
        if (movedTarget) {
          const rejectionPayload = {
            attemptedTo: to,
            attemptedReason: safeReason,
            targetSinceSeq: options.targetSinceSeq,
            observedLastSeq: findLastEventSeq(events),
            targetChangedSeq: movedTarget.seq,
            reason: "target_changed",
          };
          seq += 1;
          const rejectionEvent = { ts, seq, ...ctx, type: "run.state_change_rejected", ...rejectionPayload };
          lines.push(this._serializeEvent(rejectionEvent));
          await appendFile(this.filePath, `${lines.join("\n")}\n`, "utf8");
          this.seq = seq;
          return {
            accepted: false,
            state: existing ?? findState(events),
            rejection: rejectionPayload,
            attempts: writtenAttempts,
          };
        }
      }

      if (existing) {
        // 被拒：写审计事件（锁内，与判定原子）。rejected 不写任何 terminal fact。
        const rejectionPayload = {
          attemptedTo: to,
          attemptedReason: safeReason,
          existingTerminal: existing,
          reason: "first_terminal_wins",
        };
        seq += 1;
        const rejectionEvent = { ts, seq, ...ctx, type: "run.state_change_rejected", ...rejectionPayload };
        lines.push(this._serializeEvent(rejectionEvent));
        await appendFile(this.filePath, `${lines.join("\n")}\n`, "utf8");
        this.seq = seq;
        return { accepted: false, state: existing, rejection: rejectionPayload, attempts: writtenAttempts };
      }
      // 接受：构造完整 JSONL 字符串（attemptEvents + factEvents + state_change），一次 appendFile 原子落盘。
      const factEvents = Array.isArray(options.factEvents) ? options.factEvents : [];
      const written = [];
      for (const fe of factEvents) {
        seq += 1;
        const ev = { ...this.redact(fe.payload ?? {}), ts, seq, ...ctx, type: fe.type };
        lines.push(this._serializeEvent(ev));
        written.push(ev);
      }
      seq += 1;
      const stateEv = { ts, seq, ...ctx, type: "run.state_change", from, to, reason: safeReason };
      lines.push(this._serializeEvent(stateEv));
      await appendFile(this.filePath, `${lines.join("\n")}\n`, "utf8");
      this.seq = seq;
      return { accepted: true, state: to, transition: stateEv, facts: written, attempts: writtenAttempts };
    } finally {
      await releaseLock();
    }
  }

  /**
   * TD-103 Phase 3C-2: Atomic first-decision-wins for Lead acceptance.
   *
   * Under the existing cross-process append lock:
   *   1. read current events (in-lock, no TOCTOU);
   *   2. validate durable preconditions from in-lock events;
   *   3. check for an existing accepted/rejected event for the same deliveryCommit;
   *   4. append at most one decision event with the next seq;
   *   5. return {accepted:true, event} to the winner or
   *      {accepted:false, existing} to losers.
   *
   * Durable preconditions (checked in-lock, not in the CLI) — fact consistency
   * is owned by the shared authority validateDeliveryFacts (TD-179), invoked
   * here in its runId-bound pending-aware mode:
   *   - exactly one BOUND run.delivery_created event (foreign envelopes are
   *     ignored; duplicates/orphans/malformed bound facts are malformed);
   *   - at most one bound verification outcome event; when present it must
   *     carry the full fixed identity and type/status agreement;
   *   - at most one BOUND decision event, fully validated (identity, stamps,
   *     snapshot backing in append order) — a VALIDATED existing decision is
   *     returned as the already_decided loser BEFORE any new-action gate;
   *   - reject allowed when verification status ∈ {passed, failed, unavailable};
   *   - accept requires terminal state completed + effective verification
   *     passed, OR a delivery the 决定 0101 pure predicate declares
   *     unverifiable (created declared empty commands + a non-empty
   *     unavailableReason, exactly one bound original unavailable outcome, no
   *     reverify facts) — the same rule on the normal completed and the
   *     recovery paths;
   *   - TD-179: reject is ALSO allowed for a pending verification — the bounded
   *     pending rejection — but ONLY with no outcome and no decision, on a
   *     created ref that EXPLICITLY declares verification.status "pending", and
   *     with a durable terminal settlement: the last bound run.state_change is
   *     a transition to completed, or a transition to failed backed by a valid
   *     repackage provenance for that created ref (a repackaged delivery whose
   *     verification never settled). It does not interrupt or infer anything
   *     about the verifier; a late real outcome stays visible while the
   *     acceptance remains rejected.
   *
   * The event contains a new DeliveryRef value equal to the latest verified
   * DeliveryRef except acceptance.status becomes "accepted" or "rejected",
   * plus deliveryCommit, reviewerType:"lead_agent", and the trimmed+redacted reason.
   *
   * Narrow primitive — not a workflow engine, database, or state machine.
   * Reuses the current redactor. Append failure propagates; never reports
   * acceptance before durable transcript write.
   *
   * @param {{decision: "accepted"|"rejected", reason: string}} input
   * @returns {Promise<{accepted:true, event:object}|{accepted:false, existing:object}>}
   * @throws {DeliveryDecisionPolicyError} with the closed-set code if durable
   *   preconditions are not met (message is human diagnostics only)
   */
  async tryAppendDecision({ decision, reason }) {
    await mkdir(dirname(this.filePath), { recursive: true });
    const releaseLock = await acquireAppendLock(this.filePath);
    try {
      // TD-234（2026-10-08）：锁内读失败不再吞成空数组——I/O/解析故障如实上抛
      // （意外错误）：在未读到既有事实时追加新事实=重复登记风险（EXACTLY-ONCE
      // 声明、终态判定、reverify/corrections 幂等全部依赖锁内重读）。
      const events = await readTranscript(this.filePath);

      // In-lock fact validation — single owner of delivery facts.
      // TD-179: the SAME shared authority the read surfaces use, in its
      // runId-bound pending-aware mode. Core facts (created / original outcome /
      // decision) bind to THIS transcript's runId — foreign-envelope events are
      // ignored, all bound events are counted before payload checks, and a
      // single bound decision must fully validate (identity, stamps, snapshot
      // backing in append order). Fact consistency is separated from the
      // new-decision PERMISSION gates below.
      const facts = validateDeliveryFacts(events, {
        expectedRunId: this.context.runId,
        allowVerificationPending: true,
      });
      if (facts.error) {
        // M12-9: throw the DEDICATED policy type carrying the structured fact
        // category (facts.code). The human `facts.error` message is retained
        // ONLY for internal diagnostics — it is never the machine protocol.
        throw new DeliveryDecisionPolicyError(facts.code, facts.error);
      }

      // TD-179: FIRST-DECISION-WINS BEFORE the new-action gates. The facts
      // authority has already VALIDATED the existing decision (a malformed or
      // impossible one failed closed above and can never masquerade as this
      // run's decision), so a durable decision is returned as the
      // already_decided loser before any verification/terminal gate runs.
      if (facts.decisionEvent) {
        return {
          accepted: false,
          existing: {
            type: facts.decisionEvent.type,
            status: facts.decisionEvent.type === "run.delivery_accepted" ? "accepted" : "rejected",
            deliveryCommit: facts.deliveryCommit,
          },
        };
      }

      // Decision-specific gate (also in-lock). PERMISSION only — every fact
      // consistency question was settled by the authority above.
      const terminalState = findState(events.filter((event) => event?.runId === this.context.runId));
      // M12-6 Package 3B: the accept/reject gate consults the EFFECTIVE
      // verification status. With no reverify chain this equals the original
      // status (zero drift). With a complete valid reverify chain it equals the
      // reverify outcome — so a Lead may ACCEPT after a reverify that passed,
      // even though the original verification failed. A malformed reverify chain
      // leaves the effective status at the (still-failed) original, so acceptance
      // fails closed; it is never auto-accepted and never silently hidden.
      const verificationStatus = facts.effectiveVerificationStatus;
      if (decision === "accepted") {
        // 决定 0101：accept 在 effective passed 之外，也接受"派发时声明无可跑
        // 验证"的交付（同一纯谓词：created 声明空命令 + 非空理由、恰一条绑定
        // 的原始 unavailable、无任何 reverify 事实——正常 completed 路径与恢复
        // 路径同一规则）。failed 仍须一条完整 reverify 链 passed 才能 accept；
        // pending 永不接受（TD-179 保留）。谓词为真时不可能有 reverify 链，
        // effective 即原始 unavailable，快照按原样声明 unavailable。
        const declaredUnverifiable = isDeclaredUnverifiableDelivery(
          events, this.context.runId, facts.createdRef,
        );
        if (verificationStatus !== "passed" && !declaredUnverifiable) {
          // M12-9: typed policy rejection; message kept for diagnostics only.
          // B92 续修 3：附带**有效**验证状态（reverify 之后的那份）——CLI/MCP 的
          // 采纳协议提示据此只在实际 failed 时出现；pending（验证还在跑）与
          // unavailable 不该把 Lead 引去手工采纳。拒因码与消息不变。
          const rejection = new DeliveryDecisionPolicyError(
            "verification_failed",
            `Cannot accept: delivery verification is ${verificationStatus}, must be passed`,
          );
          rejection.effectiveVerificationStatus = verificationStatus;
          throw rejection;
        }
        // M12-1S2: widen the terminal gate to admit an explicit recovery accept.
        // A terminally-failed run whose durable failure is exactly disallowed_path
        // AND has been superseded by a provenance-bound model-free repackage
        // (facts.recoveryAcceptable) may be Lead-accepted. The terminal failed is
        // NOT rewritten to completed; this gate merely admits the accept. Any
        // other failed/terminal state still rejects. Normal completed runs are
        // untouched (zero drift).
        const recoveryEligible = terminalState === "failed" && facts.recoveryAcceptable === true;
        if (terminalState !== "completed" && !recoveryEligible) {
          throw new DeliveryDecisionPolicyError(
            "terminal_not_eligible",
            `Cannot accept: run terminal state is ${terminalState}, must be completed (or a recovery-eligible failed run)`,
          );
        }
      } else if (facts.verificationStatus === "pending") {
        // TD-179: the BOUNDED PENDING REJECTION — the only new settlement
        // path. The authority already proved the shape (exactly one bound
        // usable created that EXPLICITLY declares verification "pending",
        // zero outcomes, no decision, no conflicting chain). Permission still
        // requires a DURABLE terminal settlement via the shared predicate
        // (_pendingRejectSettlementEligible — the same one the read-side
        // decision validation uses): the LAST bound run.state_change is a
        // transition to completed, OR — batch-87 relaxation — a transition to
        // failed backed by a valid repackage provenance for the created ref
        // (the repackaged delivery whose verification never settled; without
        // that provenance such a run could never be decided). Legacy
        // last-event inference is never sufficient — appending this decision
        // would itself become the last event and regress a legacy-inferred
        // terminal state. No verifier liveness is inferred and nothing is
        // interrupted: a late real outcome still lands and stays visible
        // while acceptance remains rejected.
        if (!_pendingRejectSettlementEligible(
          events, this.context.runId, events.length + 1, facts.createdRef,
        )) {
          throw new DeliveryDecisionPolicyError(
            "terminal_not_eligible",
            "Cannot reject: delivery verification is pending and the run has no durable settlement (a pending-verification reject requires a bound completed run.state_change, or a failed one with a valid repackage provenance)",
          );
        }
      } else {
        // reject: only allowed when verification has a final outcome
        if (!["passed", "failed", "unavailable"].includes(verificationStatus)) {
          throw new DeliveryDecisionPolicyError("verification_failed", `Cannot reject: delivery verification is ${verificationStatus}, must be passed/failed/unavailable`);
        }
      }

      const deliveryCommit = facts.deliveryCommit;
      // M12-6 Package 3B: stamp acceptance onto the EFFECTIVE DeliveryRef when a
      // complete reverify chain exists (its outcome ref carries the effective
      // verification status); otherwise the original latest verification ref.
      // TD-179 pending rejection: latestRef is the created ref, so the decision
      // snapshot explicitly retains verification "pending" while acceptance
      // becomes "rejected" — exactly the legal pending-reject shape the
      // authority validates on every later read.
      const deliveryRef = facts.effectiveRef ?? facts.latestRef;
      const decisionType = decision === "accepted"
        ? "run.delivery_accepted"
        : "run.delivery_rejected";

      // Build the new DeliveryRef with updated acceptance status.
      const newRef = {
        ...deliveryRef,
        // Legacy outcome refs may lack a status or still say pending. Only
        // the NEW snapshot is stamped from the validated outcome authority.
        verification: { ...deliveryRef.verification, status: verificationStatus },
        acceptance: {
          status: decision,
          reviewerType: "lead_agent",
        },
      };
      const trimmedReason = String(reason).trim();
      const baseSeq = Math.max(this.seq, findLastEventSeq(events));
      const seq = baseSeq + 1;
      const ts = new Date().toISOString();
      const ctx = { runId: this.context.runId, agentId: this.context.agentId };
      const event = {
        ...this.redact({ delivery: newRef, deliveryCommit, reason: trimmedReason }),
        ts, seq, ...ctx, type: decisionType,
      };
      const appendedFacts = validateDeliveryFacts([...events, event], {
        expectedRunId: this.context.runId,
        allowVerificationPending: true,
      });
      if (!appendedFacts.valid) {
        throw new DeliveryDecisionPolicyError(appendedFacts.code, appendedFacts.error);
      }
      await appendFile(this.filePath, `${this._serializeEvent(event)}\n`, "utf8");
      this.seq = seq;
      return { accepted: true, event };
    } finally {
      await releaseLock();
    }
  }

  /**
   * M12-1S2: lock-scoped idempotent append of the repackage delivery_created +
   * recovery provenance (run.delivery_repackaged).
   *
   * Under the cross-process append lock: re-read events; if a bound
   * run.delivery_created already exists, yield {created:false, ref}; otherwise
   * validate the candidate DeliveryRef (canonical commits, runId-bound) and
   * append BOTH run.delivery_created and run.delivery_repackaged atomically in a
   * single appendFile (same lock, same batch) — so the provenance can never
   * exist without its created event, and a concurrent/retry caller observes
   * either both or neither.
   *
   * Narrow primitive: it does NOT package, verify, decide, or infer scope. The
   * candidate DeliveryRef + approvedAllowedPaths + source are supplied by the
   * caller (the model-free repackage service), which has already proved them
   * against Git exact objects. Packaging/verification happen OUTSIDE this lock
   * (contract #5); only the short read/validate/CAS-append is lock-scoped.
   *
   * @param {{delivery: object, approvedAllowedPaths: string[],
   *   source: "packaged"|"recovered",
   *   recoveryKind?: "disallowed_scope"|"backend_failed"}} input
   * @returns {Promise<{created:true, ref:object}|{created:false, ref:object}>}
   * @throws {Error} if the candidate DeliveryRef is malformed/non-canonical
   */
  async tryAppendRepackageCreated({
    delivery,
    approvedAllowedPaths,
    source,
    recoveryKind,
  } = {}) {
    await mkdir(dirname(this.filePath), { recursive: true });
    const releaseLock = await acquireAppendLock(this.filePath);
    try {
      const events = await readTranscript(this.filePath);

      const existingEvents = events.filter(
        (e) => e && e.type === "run.delivery_created" && e.runId === this.context.runId,
      );
      if (existingEvents.length > 1) {
        throw new RepackageCasPolicyError("durable_chain_inconsistent", "tryAppendRepackageCreated: multiple delivery_created events");
      }
      if (existingEvents.length === 1) {
        const existing = existingEvents[0];
        const provenance = findValidRepackageProvenance(
          events,
          this.context.runId,
          existing.delivery,
        );
        if (!provenance) {
          throw new RepackageCasPolicyError("durable_chain_inconsistent", "tryAppendRepackageCreated: existing recovery chain is invalid");
        }
        const approved = _normalizeApprovedPaths(approvedAllowedPaths);
        if (!approved || existing.delivery.changedFiles.some((p) => !isPathAllowed(p, approved))) {
          throw new RepackageCasPolicyError("scope_violation", "tryAppendRepackageCreated: requested scope does not cover existing delivery");
        }
        return { created: false, ref: existing.delivery, provenance };
      }

      // Validate the candidate ref (fail closed before any append).
      if (!delivery || typeof delivery !== "object") {
        throw new Error("tryAppendRepackageCreated: delivery must be an object");
      }
      if (delivery.runId !== this.context.runId) {
        throw new Error("tryAppendRepackageCreated: delivery.runId must match the transcript runId");
      }
      if (!isCanonicalCommitId(delivery.baseCommit) || !isCanonicalCommitId(delivery.deliveryCommit)) {
        throw new Error("tryAppendRepackageCreated: baseCommit/deliveryCommit must be canonical commit ids");
      }
      if (source !== "packaged" && source !== "recovered") {
        throw new Error("tryAppendRepackageCreated: source must be \"packaged\" or \"recovered\"");
      }
      const durableRecoveryKind = classifyRecoveryCandidate(events, this.context.runId);
      const effectiveRecoveryKind = recoveryKind
        ?? (durableRecoveryKind === "disallowed_scope" ? "disallowed_scope" : null);
      if (!durableRecoveryKind || effectiveRecoveryKind !== durableRecoveryKind) {
        throw new RepackageCasPolicyError("candidate_ineligible", "tryAppendRepackageCreated: recoveryKind does not match durable recovery facts");
      }
      const approved = _normalizeApprovedPaths(approvedAllowedPaths);
      if (!approved) {
        throw new Error("tryAppendRepackageCreated: approvedAllowedPaths must be canonical, sorted, and unique");
      }
      const original = _originalAllowedPaths(events, this.context.runId);
      if (!original || original.some((p) => !isPathAllowed(p, approved))) {
        throw new RepackageCasPolicyError("candidate_contract_malformed", "tryAppendRepackageCreated: approvedAllowedPaths must cover the original scope");
      }
      if (!Array.isArray(delivery.changedFiles) || delivery.changedFiles.length === 0) {
        throw new Error("tryAppendRepackageCreated: delivery.changedFiles must be non-empty");
      }
      if (delivery.changedFiles.some((p) => !isValidRepoRelativePath(p) || !isPathAllowed(p, approved))) {
        throw new Error("tryAppendRepackageCreated: delivery.changedFiles exceed approvedAllowedPaths");
      }

      // Atomic batch: created + provenance in ONE appendFile.
      const baseSeq = Math.max(this.seq, findLastEventSeq(events));
      const ts = new Date().toISOString();
      const ctx = { runId: this.context.runId, agentId: this.context.agentId };
      const createdEvent = {
        ...this.redact({ delivery }), ts, seq: baseSeq + 1, ...ctx, type: "run.delivery_created",
      };
      const provenanceEvent = {
        ...this.redact({
          delivery,
          approvedAllowedPaths: approved,
          source,
          recoveryKind: effectiveRecoveryKind,
        }),
        ts, seq: baseSeq + 2, ...ctx, type: "run.delivery_repackaged",
      };
      await appendFile(
        this.filePath,
        `${this._serializeEvent(createdEvent)}\n${this._serializeEvent(provenanceEvent)}\n`,
        "utf8",
      );
      this.seq = baseSeq + 2;
      return { created: true, ref: delivery, provenance: provenanceEvent };
    } finally {
      await releaseLock();
    }
  }

  /**
   * M12-1S2: lock-scoped idempotent append of the repackage verification outcome.
   *
   * Re-reads events under the lock and requires exactly one identity-matching
   * delivery_created event. It yields {recorded:false} if a bound final outcome
   * already exists (so a retry continues from the created stage WITHOUT creating
   * a second outcome). Otherwise it appends exactly one outcome event. The
   * verification itself runs OUTSIDE this lock (contract #5); only this
   * CAS-append is lock-scoped.
   *
   * @param {{delivery: object, outcome: "passed"|"failed"|"unavailable"}} input
   * @returns {Promise<{recorded:true, ref:object}|{recorded:false, ref:object}>}
   * @throws {Error} if delivery/outcome are malformed
   */
  async tryAppendRepackageVerification({ delivery, outcome } = {}) {
    await mkdir(dirname(this.filePath), { recursive: true });
    const releaseLock = await acquireAppendLock(this.filePath);
    try {
      const events = await readTranscript(this.filePath);

      if (!delivery || typeof delivery !== "object") {
        throw new Error("tryAppendRepackageVerification: delivery must be an object");
      }
      if (!_sameDeliveryIdentity(delivery, delivery, this.context.runId)) {
        throw new Error("tryAppendRepackageVerification: delivery identity is invalid");
      }
      if (!DELIVERY_VERIFICATION_OUTCOMES.has(outcome)) {
        throw new Error("tryAppendRepackageVerification: outcome must be passed|failed|unavailable");
      }

      const createdEvents = events.filter(
        (e) => e && e.type === "run.delivery_created" && e.runId === this.context.runId,
      );
      if (createdEvents.length > 1) {
        // 会审验收修（2026-10-08，opus R3/glm-pro P2-3）：多条 created 与 created
        // 侧 :1225 及预读孪生门同归 durable_chain_inconsistent——同一事实跨阶段
        // 同码；0 条才是 candidate_ineligible（竞态输给并发定型）。
        throw new RepackageCasPolicyError("durable_chain_inconsistent", "tryAppendRepackageVerification: multiple delivery_created events");
      }
      if (createdEvents.length === 0) {
        throw new RepackageCasPolicyError("candidate_ineligible", "tryAppendRepackageVerification: no delivery_created event");
      }
      if (!_sameDeliveryIdentity(createdEvents[0].delivery, delivery, this.context.runId)) {
        throw new Error("tryAppendRepackageVerification: delivery does not match delivery_created");
      }

      // Idempotency: an existing bound final outcome wins.
      const existingEvents = events.filter(
        (e) => e && DELIVERY_VERIFICATION_OUTCOME_TYPES.has(e.type) && e.runId === this.context.runId,
      );
      if (existingEvents.length > 1) {
        throw new RepackageCasPolicyError("durable_chain_inconsistent", "tryAppendRepackageVerification: multiple verification outcomes");
      }
      if (existingEvents.length === 1) {
        const existing = existingEvents[0];
        if (!_sameDeliveryIdentity(existing.delivery, delivery, this.context.runId)) {
          throw new RepackageCasPolicyError("durable_chain_inconsistent", "tryAppendRepackageVerification: existing outcome belongs to another delivery");
        }
        return {
          recorded: false,
          ref: existing.delivery,
          outcome: _verificationOutcomeFromType(existing.type),
        };
      }

      const type = outcome === "passed"
        ? "run.delivery_verification_passed"
        : outcome === "failed"
          ? "run.delivery_verification_failed"
          : "run.delivery_verification_unavailable";

      const baseSeq = Math.max(this.seq, findLastEventSeq(events));
      const ts = new Date().toISOString();
      const ctx = { runId: this.context.runId, agentId: this.context.agentId };
      const event = { ...this.redact({ delivery }), ts, seq: baseSeq + 1, ...ctx, type };
      await appendFile(this.filePath, `${this._serializeEvent(event)}\n`, "utf8");
      this.seq = baseSeq + 1;
      return { recorded: true, ref: delivery, outcome };
    } finally {
      await releaseLock();
    }
  }

  /**
   * M12-6 Package 3B (3B1 fail-closed): lock-scoped idempotent append of the
   * reverify REQUEST.
   *
   * Under the cross-process append lock: re-read events and project the FULL
   * durable reverify chain (all envelopes, identity- and shape-validated,
   * paired into per-attempt links). If a valid requested event already exists
   * for THIS call's attempt, yield {requested:false} with that link's RECORDED
   * reason + setupCommands — so a retry / concurrent competitor converges on
   * the FIRST caller's declared setup (deterministic verification; an
   * attempt-1 call never touches an attempt-2 chain and vice versa). An
   * attempt-2 request may be appended ONLY when exactly one prior COMPLETE
   * link failed with a code in REVERIFY_SECOND_ATTEMPT_ELIGIBLE_CODES — the
   * in-lock re-check of the chain shape the projector enforces, so the CAS can
   * never append a request that would immediately project malformed. Any other
   * durable conflict — a foreign-envelope reverify event, an identity or shape
   * mismatch, an existing outcome without its request, or duplicate events —
   * is a malformed chain → throw (never append a second request, never
   * coalesce, never reuse garbage). Otherwise validate the inputs (canonical
   * delivery identity, closed-set reason, bounded setup commands) and append
   * exactly one event (the attempt field is written ONLY for the value 2; a
   * first request stays byte-identical to the legacy shape).
   *
   * Narrow primitive: it does NOT verify, decide, or check eligibility beyond
   * delivery identity + input shape + chain shape. Eligibility (eligible
   * original failure code, no existing decision) is proved by the application
   * service BEFORE this call; verification runs OUTSIDE this lock (contract
   * #5). Never echoes the recorded command text back in a way that leaks — the
   * returned setupCommands are consumed by the in-process service only (the
   * safe result / MCP output never surfaces them).
   *
   * @param {{delivery: object, reason: string, setupCommands?: string[],
   *   attempt?: 1|2}} input — attempt omitted/null → 1
   * @returns {Promise<{requested:true, ref:object, reason:string, setupCommands:string[]}
   *           |{requested:false, ref:object, reason:string, setupCommands:string[]}>}
   * @throws {Error} if delivery identity is invalid, reason is not closed-set,
   *   setupCommands is malformed, attempt is not 1|2, the chain is already
   *   malformed, or an attempt-2 append lacks a qualifying failed first chain.
   */
  async tryAppendReverifyRequested({ delivery, reason, setupCommands = [], attempt } = {}) {
    await mkdir(dirname(this.filePath), { recursive: true });
    const releaseLock = await acquireAppendLock(this.filePath);
    try {
      // TD-234（2026-10-08）：锁内读失败不再吞成空数组——I/O/解析故障如实上抛
      // （意外错误）：在未读到既有事实时追加新事实=重复登记风险（EXACTLY-ONCE
      // 声明、终态判定、reverify/corrections 幂等全部依赖锁内重读）。
      const events = await readTranscript(this.filePath);

      // Validate inputs (fail closed before any append).
      if (!delivery || typeof delivery !== "object") {
        throw new Error("tryAppendReverifyRequested: delivery must be an object");
      }
      if (!_sameDeliveryIdentity(delivery, delivery, this.context.runId)) {
        throw new Error("tryAppendReverifyRequested: delivery identity is invalid");
      }
      if (!REVERIFY_REASONS.includes(reason)) {
        throw new Error("tryAppendReverifyRequested: reason must be a closed-set reverify reason");
      }
      const normalizedAttempt = attempt === undefined || attempt === null ? 1 : attempt;
      if (!Number.isInteger(normalizedAttempt) || normalizedAttempt < 1 || normalizedAttempt > 2) {
        throw new Error("tryAppendReverifyRequested: attempt must be the integer 1 or 2");
      }
      const setup = _normalizeReverifySetup(setupCommands);

      // The durable chain — every reverify event in the file, validated for
      // envelope/identity/shape and paired into per-attempt links — is the
      // single authority. A malformed chain can never be extended; a valid
      // link for this attempt yields the RECORDED request (deterministic
      // convergence), never the caller's.
      const pairing = pairReverifyLinks(events, this.context.runId, delivery);
      if (!pairing.ok) {
        throw new Error("tryAppendReverifyRequested: reverify chain is malformed (foreign envelope, identity, or shape conflict)");
      }
      const target = pairing.links.find((link) => link.attempt === normalizedAttempt) ?? null;
      if (target) {
        const rec = target.requestedEvent;
        return {
          requested: false,
          ref: rec.delivery,
          reason: rec.reason,
          setupCommands: Array.isArray(rec.setupCommands) ? [...rec.setupCommands] : [],
        };
      }
      // Once the Lead decided, no new reverify chain may open. The service checks
      // this before verifying; this lock-scoped recheck closes the window between
      // that check and the append.
      const decided = events.some((e) => e
        && (e.type === "run.delivery_accepted" || e.type === "run.delivery_rejected")
        && e.runId === this.context.runId);
      if (decided) {
        throw new Error("tryAppendReverifyRequested: a Lead decision is already recorded; no new reverify chain may open");
      }
      // No link for this attempt yet. Attempt 1 may always open the FIRST
      // chain (links empty); attempt 2 may open ONLY on a qualifying failed
      // first chain — the projector would judge any other shape malformed, so
      // the CAS must refuse to write it.
      if (normalizedAttempt === 2) {
        const first = pairing.links[0] ?? null;
        if (!first
          || first.status !== "complete"
          || first.effectiveStatus !== "failed"
          || !REVERIFY_SECOND_ATTEMPT_ELIGIBLE_CODES.includes(
            first.outcomeEvent?.delivery?.verification?.failureCode,
          )) {
          throw new Error("tryAppendReverifyRequested: a second attempt requires a complete first reverify chain that failed with an eligible environment/tooling code");
        }
      } else if (pairing.links.length !== 0) {
        throw new Error("tryAppendReverifyRequested: an attempt-1 request already has its chain");
      }

      const baseSeq = Math.max(this.seq, findLastEventSeq(events));
      const ts = new Date().toISOString();
      const ctx = { runId: this.context.runId, agentId: this.context.agentId };
      const payload = { delivery, deliveryCommit: delivery.deliveryCommit, reason };
      if (normalizedAttempt === 2) payload.attempt = 2;
      if (setup.length > 0) payload.setupCommands = setup;
      const event = {
        ...this.redact(payload),
        ts,
        seq: baseSeq + 1,
        ...ctx,
        type: "run.delivery_reverification_requested",
      };
      await appendFile(this.filePath, `${this._serializeEvent(event)}\n`, "utf8");
      this.seq = baseSeq + 1;
      return { requested: true, ref: delivery, reason, setupCommands: setup };
    } finally {
      await releaseLock();
    }
  }

  /**
   * M12-6 Package 3B (3B1 fail-closed): lock-scoped idempotent append of the
   * reverify OUTCOME.
   *
   * Under the lock: project the FULL durable reverify chain (all envelopes,
   * identity- and shape-validated, paired into per-attempt links). The outcome
   * closes the LATEST link still awaiting one — with at most two chains, an
   * attempt-2 outcome can only follow the attempt-2 request. Idempotent: an
   * existing outcome for that link wins — a retry resumes after a crash
   * between request and outcome without recording a second outcome. Any
   * durable conflict — a foreign-envelope reverify event, an identity/shape
   * mismatch, an orphan outcome, or duplicates — is a malformed chain → throw
   * (never append onto a conflict, never extend a garbage request).
   *
   * Narrow primitive: the outcome is supplied by the caller (the reverify
   * service), which ran verifyDelivery OUTSIDE this lock against the exact same
   * immutable delivery commit. This method never verifies and never decides.
   *
   * @param {{delivery: object, outcome: "passed"|"failed"|"unavailable"}} input
   * @returns {Promise<{recorded:true, ref:object, outcome:string}
   *           |{recorded:false, ref:object, outcome:string}>}
   * @throws {Error} if delivery identity is invalid, outcome is not closed-set,
   *   there is no exactly-one valid request, or the chain is malformed.
   */
  async tryAppendReverifyOutcome({ delivery, outcome, attempt } = {}) {
    await mkdir(dirname(this.filePath), { recursive: true });
    const releaseLock = await acquireAppendLock(this.filePath);
    try {
      // TD-234（2026-10-08）：锁内读失败不再吞成空数组——I/O/解析故障如实上抛
      // （意外错误）：在未读到既有事实时追加新事实=重复登记风险（EXACTLY-ONCE
      // 声明、终态判定、reverify/corrections 幂等全部依赖锁内重读）。
      const events = await readTranscript(this.filePath);

      if (!delivery || typeof delivery !== "object") {
        throw new Error("tryAppendReverifyOutcome: delivery must be an object");
      }
      if (!_sameDeliveryIdentity(delivery, delivery, this.context.runId)) {
        throw new Error("tryAppendReverifyOutcome: delivery identity is invalid");
      }
      if (!DELIVERY_REVERIFICATION_OUTCOMES.has(outcome)) {
        throw new Error("tryAppendReverifyOutcome: outcome must be passed|failed|unavailable");
      }
      const normalizedAttempt = attempt === undefined || attempt === null ? 1 : attempt;
      if (!Number.isInteger(normalizedAttempt) || normalizedAttempt < 1 || normalizedAttempt > 2) {
        throw new Error("tryAppendReverifyOutcome: attempt must be the integer 1 or 2");
      }

      // The durable chain — every reverify event in the file, validated for
      // envelope/identity/shape and paired — is the single authority. The
      // outcome closes the link of the attempt that ran this verification, never
      // another attempt's: a late attempt-1 verification whose chain is already
      // complete yields the durable winner and can never close the second chain.
      // Target pending (and latest) → append exactly one outcome; target complete
      // → yield; no request for this attempt / malformed → throw.
      const pairing = pairReverifyLinks(events, this.context.runId, delivery);
      if (!pairing.ok) {
        throw new Error("tryAppendReverifyOutcome: reverify chain is malformed (foreign envelope, identity, top-level commit, or shape conflict)");
      }
      const target = pairing.links.find((link) => link.attempt === normalizedAttempt) ?? null;
      if (!target) {
        throw new Error("tryAppendReverifyOutcome: expected exactly one delivery_reverification_requested event for this attempt");
      }
      if (target.status === "complete") {
        return {
          recorded: false,
          ref: target.outcomeEvent.delivery,
          outcome: target.effectiveStatus,
        };
      }
      if (pairing.links[pairing.links.length - 1] !== target) {
        throw new Error("tryAppendReverifyOutcome: this attempt's open chain is not the latest chain");
      }

      const type = outcome === "passed"
        ? "run.delivery_reverification_passed"
        : outcome === "failed"
          ? "run.delivery_reverification_failed"
          : "run.delivery_reverification_unavailable";

      // M12-6 Package 3B1: the CAS must never write a self-poisoning outcome.
      // The caller-supplied ref must satisfy the SAME verification event
      // contract the projection enforces (status agrees exactly with the
      // declared outcome; verifiedCommit canonical + equal to the immutable
      // deliveryCommit; closed-set failure/unavailable shape) — otherwise the
      // appended event would make the durable chain malformed on the next read.
      if (!_isValidReverifyOutcomeEvent(
        { type, runId: this.context.runId, delivery, deliveryCommit: delivery.deliveryCommit },
        this.context.runId,
        delivery,
      )) {
        throw new Error("tryAppendReverifyOutcome: outcome ref violates the verification event contract (status must agree with the outcome; verifiedCommit canonical + equal to the deliveryCommit; closed-set failure/unavailable shape)");
      }

      const baseSeq = Math.max(this.seq, findLastEventSeq(events));
      const ts = new Date().toISOString();
      const ctx = { runId: this.context.runId, agentId: this.context.agentId };
      const event = {
        ...this.redact({ delivery, deliveryCommit: delivery.deliveryCommit }),
        ts,
        seq: baseSeq + 1,
        ...ctx,
        type,
      };
      await appendFile(this.filePath, `${this._serializeEvent(event)}\n`, "utf8");
      this.seq = baseSeq + 1;
      return { recorded: true, ref: delivery, outcome };
    } finally {
      await releaseLock();
    }
  }

  // =====================================================================
  // M12-16: in-flight correction queue primitives.
  //
  // The transcript is the cross-process durable queue: the MCP process appends
  // run.correction_requested; the detached runner (a different process holding
  // the provider handle) reads + claims + delivers. Every primitive below runs
  // under the SAME cross-process append lock (acquireAppendLock) so the queue is
  // race-free across processes. They mirror the tryAppendReverify* CAS pattern:
  // read events IN LOCK → re-validate IN LOCK → append IN LOCK.
  // =====================================================================

  /**
   * Atomically append a correction request (the queue enqueue).
   *
   * Under the lock: re-validate correctionId/prompt shape, refuse a duplicate
   * correctionId (return the recorded status), and refuse if the run is already
   * terminal (queue-time terminal race). Only a non-duplicate, non-terminal run
   * gets exactly one run.correction_requested appended. The prompt is redacted
   * on store (consistent with prompt.sent).
   *
   * The broader eligibility checks (workspace ownership, the derived correction
   * channel fact) are STABLE facts that do not change after dispatch, so the
   * application service performs them on its own read and calls this primitive
   * for the atomic no-duplicate / non-terminal append that closes the terminal
   * TOCTOU window.
   *
   * @returns {Promise<{queued:true, correctionId}|{queued:false, reason:"duplicate"|"terminal_run", existing?:object}>}
   * @throws {Error} on invalid correctionId/prompt shape (the service validates
   *   first; this is defense-in-depth at the CAS boundary).
   */
  async tryAppendCorrectionRequested({ correctionId, prompt } = {}) {
    if (typeof correctionId !== "string" || !correctionId
      || correctionId.length > CORRECTION_ID_MAX_LEN || !CORRECTION_ID_RE.test(correctionId)) {
      throw new CorrectionShapeError("tryAppendCorrectionRequested: correctionId must be 1..64 [A-Za-z0-9_-] chars");
    }
    if (typeof prompt !== "string" || prompt.length === 0
      || prompt.length > CORRECTION_PROMPT_MAX_LEN) {
      throw new CorrectionShapeError("tryAppendCorrectionRequested: prompt must be 1..15000 chars");
    }
    await mkdir(dirname(this.filePath), { recursive: true });
    const releaseLock = await acquireAppendLock(this.filePath);
    try {
      // TD-234（2026-10-08）：锁内读失败不再吞成空数组——I/O/解析故障如实上抛
      // （意外错误）：在未读到既有事实时追加新事实=重复登记风险（EXACTLY-ONCE
      // 声明、终态判定、reverify/corrections 幂等全部依赖锁内重读）。
      const events = await readTranscript(this.filePath);
      const proj = projectCorrections(events, this.context.runId);
      if (proj.has(correctionId)) {
        return { queued: false, reason: "duplicate", existing: proj.get(correctionId) };
      }
      // Re-check terminal IN LOCK: closes the TOCTOU between the service's read
      // and this append (the run could have terminated in that window).
      const state = findState(events);
      if (TERMINAL_STATES.includes(state)) {
        return { queued: false, reason: "terminal_run" };
      }
      const baseSeq = Math.max(this.seq, findLastEventSeq(events));
      const ts = new Date().toISOString();
      const ctx = { runId: this.context.runId, agentId: this.context.agentId };
      const event = {
        ...this.redact({ correctionId, prompt }),
        ts,
        seq: baseSeq + 1,
        ...ctx,
        type: "run.correction_requested",
      };
      await appendFile(this.filePath, `${this._serializeEvent(event)}\n`, "utf8");
      this.seq = baseSeq + 1;
      return { queued: true, correctionId };
    } finally {
      await releaseLock();
    }
  }

  /**
   * Atomically claim an outstanding correction for delivery (runner-side).
   *
   * Under the lock: the claim is the durable marker that this correction will
   * be delivered by THIS runner. A correction already claimed/delivered/rejected/
   * delivery_failed is NOT re-claimable (no double turn). A terminal run refuses
   * (the caller then records a terminal_race rejection). Crash-safety: the claim
   * is durable, so a crash after claim but before delivery leaves the correction
   * "claimed" — it is never re-delivered (no double turn); it is rejected at the
   * terminal cleanup.
   *
   * @returns {Promise<{claimed:true, correctionId, prompt}|{claimed:false, reason:"not_found"|"already_handled"|"terminal_run"}>}
   */
  async tryClaimCorrection({ correctionId } = {}) {
    if (typeof correctionId !== "string" || !correctionId || !CORRECTION_ID_RE.test(correctionId)) {
      return { claimed: false, reason: "not_found" };
    }
    const releaseLock = await acquireAppendLock(this.filePath);
    try {
      // TD-234（2026-10-08）：锁内读失败不再吞成空数组——I/O/解析故障如实上抛
      // （意外错误）：在未读到既有事实时追加新事实=重复登记风险（EXACTLY-ONCE
      // 声明、终态判定、reverify/corrections 幂等全部依赖锁内重读）。
      const events = await readTranscript(this.filePath);
      const proj = projectCorrections(events, this.context.runId);
      if (!proj.has(correctionId)) return { claimed: false, reason: "not_found" };
      const info = proj.get(correctionId);
      // Only a pending (requested, never claimed) correction is claimable.
      if (info.status !== "pending") return { claimed: false, reason: "already_handled" };
      const state = findState(events);
      if (TERMINAL_STATES.includes(state)) return { claimed: false, reason: "terminal_run" };
      const baseSeq = Math.max(this.seq, findLastEventSeq(events));
      const ts = new Date().toISOString();
      const ctx = { runId: this.context.runId, agentId: this.context.agentId };
      const event = { ts, seq: baseSeq + 1, ...ctx, correctionId, type: "run.correction_claimed" };
      await appendFile(this.filePath, `${this._serializeEvent(event)}\n`, "utf8");
      this.seq = baseSeq + 1;
      return { claimed: true, correctionId, prompt: info.prompt ?? "" };
    } finally {
      await releaseLock();
    }
  }

  /**
   * Record that a claimed correction was delivered to the provider stdin.
   * Idempotent: if already delivered, no-op. Bounded closed-set, no body echoed.
   * @returns {Promise<{recorded:boolean, correctionId}>}
   */
  async appendCorrectionDelivered({ correctionId } = {}) {
    if (typeof correctionId !== "string" || !correctionId || !CORRECTION_ID_RE.test(correctionId)) {
      throw new Error("appendCorrectionDelivered: invalid correctionId");
    }
    const releaseLock = await acquireAppendLock(this.filePath);
    try {
      // TD-234（2026-10-08）：锁内读失败不再吞成空数组——I/O/解析故障如实上抛
      // （意外错误）：在未读到既有事实时追加新事实=重复登记风险（EXACTLY-ONCE
      // 声明、终态判定、reverify/corrections 幂等全部依赖锁内重读）。
      const events = await readTranscript(this.filePath);
      const proj = projectCorrections(events, this.context.runId);
      const info = proj.get(correctionId);
      if (info && info.status === "delivered") return { recorded: false, correctionId };
      const baseSeq = Math.max(this.seq, findLastEventSeq(events));
      const ts = new Date().toISOString();
      const ctx = { runId: this.context.runId, agentId: this.context.agentId };
      const event = { ts, seq: baseSeq + 1, ...ctx, correctionId, type: "run.correction_delivered" };
      await appendFile(this.filePath, `${this._serializeEvent(event)}\n`, "utf8");
      this.seq = baseSeq + 1;
      return { recorded: true, correctionId };
    } finally {
      await releaseLock();
    }
  }

  /**
   * Record that a delivery attempt was refused by the provider stdin
   * (closed/failed). Closed-set reason only. Terminal for that correction.
   * @returns {Promise<{recorded:boolean, correctionId, reason}>}
   */
  async appendCorrectionDeliveryFailed({ correctionId, reason } = {}) {
    if (typeof correctionId !== "string" || !correctionId || !CORRECTION_ID_RE.test(correctionId)) {
      throw new Error("appendCorrectionDeliveryFailed: invalid correctionId");
    }
    const safeReason = CORRECTION_DELIVERY_FAIL_REASONS.includes(reason) ? reason : "send_failed";
    const releaseLock = await acquireAppendLock(this.filePath);
    try {
      // TD-234（2026-10-08）：锁内读失败不再吞成空数组——I/O/解析故障如实上抛
      // （意外错误）：在未读到既有事实时追加新事实=重复登记风险（EXACTLY-ONCE
      // 声明、终态判定、reverify/corrections 幂等全部依赖锁内重读）。
      const events = await readTranscript(this.filePath);
      const proj = projectCorrections(events, this.context.runId);
      const info = proj.get(correctionId);
      // Already terminal for this correction → no-op (no duplicate fact).
      if (info && (info.status === "delivered" || info.status === "delivery_failed"
        || info.status === "rejected")) {
        return { recorded: false, correctionId, reason: safeReason };
      }
      const baseSeq = Math.max(this.seq, findLastEventSeq(events));
      const ts = new Date().toISOString();
      const ctx = { runId: this.context.runId, agentId: this.context.agentId };
      const event = {
        ts, seq: baseSeq + 1, ...ctx, correctionId, reason: safeReason,
        type: "run.correction_delivery_failed",
      };
      await appendFile(this.filePath, `${this._serializeEvent(event)}\n`, "utf8");
      this.seq = baseSeq + 1;
      return { recorded: true, correctionId, reason: safeReason };
    } finally {
      await releaseLock();
    }
  }

  /**
   * 第 165 批（TD-394）：把一条已送达、但等不到 provider 确认的纠偏结算成
   * "未执行"（terminal_race）。只在当前状态仍未终态时追加；已终态幂等 no-op。
   * 原因走 run.correction_rejected 的既有闭集，不额外造词。
   * @param {{correctionId:string, reason?:string}} opts
   * @returns {Promise<{recorded:boolean, correctionId:string, reason:string}>}
   */
  async appendCorrectionRejected({ correctionId, reason = "terminal_race" } = {}) {
    if (typeof correctionId !== "string" || !correctionId || !CORRECTION_ID_RE.test(correctionId)) {
      throw new Error("appendCorrectionRejected: invalid correctionId");
    }
    const safeReason = reason === "stdin_closed" ? "stdin_closed" : "terminal_race";
    const releaseLock = await acquireAppendLock(this.filePath);
    try {
      const events = await readTranscript(this.filePath);
      const proj = projectCorrections(events, this.context.runId);
      const info = proj.get(correctionId);
      if (!info || info.status === "rejected" || info.status === "delivery_failed") {
        return { recorded: false, correctionId, reason: safeReason };
      }
      const baseSeq = Math.max(this.seq, findLastEventSeq(events));
      const ts = new Date().toISOString();
      const ctx = { runId: this.context.runId, agentId: this.context.agentId };
      await appendFile(this.filePath, `${this._serializeEvent({
        ts, seq: baseSeq + 1, ...ctx, correctionId, reason: safeReason, type: "run.correction_rejected",
      })}\n`, "utf8");
      this.seq = baseSeq + 1;
      return { recorded: true, correctionId, reason: safeReason };
    } finally {
      await releaseLock();
    }
  }

  /**
   * Atomically reject EVERY outstanding (pending/claimed, not yet terminal)
   * correction as terminal_race. Called from Run._runCleanup on every terminal
   * branch so no correction request is ever stranded after the provider done.
   * Closed-set reason only; no body echoed.
   * @param {object} [opts]
   * @param {string} [opts.reason="terminal_race"]
   * @returns {Promise<{rejected:string[], reason:string}>} the correctionIds rejected
   */
  async rejectOutstandingCorrections({ reason = "terminal_race" } = {}) {
    const safeReason = reason === "stdin_closed" ? "stdin_closed" : "terminal_race";
    const releaseLock = await acquireAppendLock(this.filePath);
    try {
      // TD-234（2026-10-08）：锁内读失败不再吞成空数组——I/O/解析故障如实上抛
      // （意外错误）：在未读到既有事实时追加新事实=重复登记风险（EXACTLY-ONCE
      // 声明、终态判定、reverify/corrections 幂等全部依赖锁内重读）。
      const events = await readTranscript(this.filePath);
      const proj = projectCorrections(events, this.context.runId);
      const outstanding = [];
      for (const [cid, info] of proj) {
        if (info.status === "pending" || info.status === "claimed") outstanding.push(cid);
      }
      if (outstanding.length === 0) return { rejected: [], reason: safeReason };
      const baseSeq = Math.max(this.seq, findLastEventSeq(events));
      const ts = new Date().toISOString();
      const ctx = { runId: this.context.runId, agentId: this.context.agentId };
      const lines = [];
      let seq = baseSeq;
      const ordered = outstanding.sort(); // deterministic order (independent of Map order)
      for (const cid of ordered) {
        seq += 1;
        lines.push(this._serializeEvent({ ts, seq, ...ctx, correctionId: cid, reason: safeReason, type: "run.correction_rejected" }));
      }
      await appendFile(this.filePath, `${lines.join("\n")}\n`, "utf8");
      this.seq = seq;
      return { rejected: ordered, reason: safeReason };
    } finally {
      await releaseLock();
    }
  }
}

/**
 * M12-16: project the durable correction chain for one run into a Map keyed by
 * correctionId → { status, reason, prompt }. Pure function over an event array
 * (no I/O). status ∈ CORRECTION_STATUSES. Events whose envelope runId !== runId
 * or whose correctionId is malformed are skipped (defensive; the snapshot is
 * already run-bound by readers). Map insertion order = first-requested order, so
 * the runner delivers in queue order.
 *
 * @param {object[]} events
 * @param {string} runId
 * @returns {Map<string, {status:string, reason:string|null, prompt:string}>}
 */
export function projectCorrections(events, runId) {
  const map = new Map();
  if (!Array.isArray(events)) return map;
  for (const ev of events) {
    if (!ev || typeof ev !== "object") continue;
    if (typeof runId === "string" && runId.length > 0 && ev.runId !== runId) continue;
    const cid = ev.correctionId;
    if (typeof cid !== "string" || !cid || !CORRECTION_ID_RE.test(cid)) continue;
    let entry = map.get(cid);
    if (!entry) {
      entry = { status: null, reason: null, prompt: "" };
      map.set(cid, entry);
    }
    if (ev.type === "run.correction_requested") {
      // A fresh request resets the chain (defensive: should only happen once).
      entry.status = "pending";
      entry.reason = null;
      if (typeof ev.prompt === "string") entry.prompt = ev.prompt;
    } else if (ev.type === "run.correction_claimed") {
      if (entry.status === "pending") entry.status = "claimed";
    } else if (ev.type === "run.correction_delivered") {
      entry.status = "delivered";
      entry.reason = null;
    } else if (ev.type === "run.correction_delivery_failed") {
      if (entry.status !== "delivered" && entry.status !== "rejected") {
        entry.status = "delivery_failed";
        entry.reason = CORRECTION_DELIVERY_FAIL_REASONS.includes(ev.reason) ? ev.reason : "send_failed";
      }
    } else if (ev.type === "run.correction_rejected") {
      // 第 165 批（TD-394）：last terminal event wins——"已送达但等不到 provider
      // 确认"的纠偏由 appendCorrectionRejected 补一条 rejected，投影必须如实
      // 显示"未执行"，不能停留在 delivered。
      entry.status = "rejected";
      entry.reason = CORRECTION_REJECTION_REASONS.includes(ev.reason) ? ev.reason : "terminal_race";
    }
  }
  // Any correctionId that appeared only via a non-request event (orphan) with no
  // resolved status defaults to pending defensively; an entry with status null
  // (should not happen for a bound request) is dropped.
  for (const [cid, entry] of map) {
    if (entry.status === null) map.delete(cid);
  }
  return map;
}

/**
 * M12-16: project the status of ONE correctionId, or {found:false}. The status
 * object never echoes the prompt body (the Lead-facing outcome derives status +
 * reason only; prompt is internal-to-runner delivery data).
 *
 * @returns {{found:true, status:string, reason:string|null}|{found:false}}
 */
export function projectCorrectionStatus(events, runId, correctionId) {
  const map = projectCorrections(events, runId);
  if (!map.has(correctionId)) return { found: false };
  const info = map.get(correctionId);
  return { found: true, status: info.status, reason: info.reason };
}

/**
 * TD-103 Phase 3C-2: Single owner of delivery fact validation.
 *
 * Validates durable preconditions from a transcript event array:
 *   - exactly one run.delivery_created event;
 *   - exactly one verification outcome event (passed/failed/unavailable);
 *   - verification event's deliveryCommit must match delivery_created's;
 *   - identifies any existing decision event.
 *
 * M11-3A: exported as validateDeliveryFacts so the read-only review service can
 * reuse the SAME durable-facts validator as tryAppendDecision, without altering
 * tryAppendDecision or introducing a second reconstruction algorithm.
 *
 * TD-179: OPTIONAL narrow modes — the SAME single validator, never a second
 * reconstruction algorithm:
 *   - `{ expectedRunId }` (runId-bound mode): the CORE categories (created /
 *     original outcome / decision) are bound to the requested runId. A
 *     foreign-envelope event in a core category is IGNORED (it belongs to
 *     another run), but ALL bound events are counted BEFORE payload checks —
 *     an orphan bound outcome/decision, a duplicate, or a malformed bound
 *     fact is delivery_malformed. Every consumed ref must carry the canonical
 *     identical (runId, baseCommit, deliveryCommit); any PRESENT top-level
 *     deliveryCommit / verifiedCommit must agree (missing historical optional
 *     values are not invented); the outcome event's type must agree with its
 *     embedded verification status (Lead-approved narrow exception: an outcome
 *     ref whose embedded status is missing or still the default "pending"
 *     defers to the closed-set event TYPE — the baseline already derived the
 *     status from the type; an opposite FINAL or UNKNOWN embedded value is a
 *     conflict, and the exception never extends to decision snapshots); and a
 *     single bound decision is validated by _validateBoundDecisionEvent
 *     (identity, stamps, snapshot backing in append order, pending ⇒
 *     rejected-only). Reused by the read surfaces and the in-lock decision
 *     writer so they cannot drift.
 *   - `{ allowVerificationPending: true }` (pending-aware mode): additionally
 *     admits "exactly one bound usable created + zero outcomes" as
 *     valid-with-pending — but ONLY when the created ref EXPLICITLY declares
 *     verification.status "pending". A legacy absent status (or a claimed
 *     final status with no backing outcome) never gains pending validity.
 *
 * The default single-argument behavior is byte-identical for every legacy
 * caller; reverify / repackage keep their own expectations, while the direct
 * review resolver (resolveRunDeliveryReviewTarget) now explicitly opts into
 * bound mode via { expectedRunId }.
 *
 * @param {object[]} events
 * @param {{expectedRunId?: string, allowVerificationPending?: boolean}} [options]
 * @returns {{valid:boolean, latestRef:object|null, createdRef:object|null, deliveryCommit:string|null, verificationStatus:string, effectiveVerificationStatus:string, effectiveRef:object|null, decisionEvent:object|null, recoveryAcceptable:boolean, reverifyStatus:string, reverifyReason:string|null, reverifyRequestedEvent:object|null, reverifyOutcomeEvent:object|null, verificationOutcomeEvent:object|null, createdEventRunId:string|null, verificationEventRunId:string|null, code:string|null, error:string|null}}
 */
export function validateDeliveryFacts(events, options = {}) {
  const expectedRunId = typeof options?.expectedRunId === "string" && options.expectedRunId.length > 0
    ? options.expectedRunId
    : null;
  const boundMode = expectedRunId !== null;
  const allowPendingVerification = options?.allowVerificationPending === true;

  // TD-179: in bound mode created events are counted WITHOUT the payload
  // filter — a bound created event missing its DeliveryRef is a durable
  // conflict, never silently filtered away. Default mode keeps the historical
  // payload-filtered counting byte-identical for every existing caller.
  const createdEvents = boundMode
    ? events.filter((e) => e && e.type === "run.delivery_created" && e.runId === expectedRunId)
    : events.filter((e) => e.type === "run.delivery_created" && e.delivery);
  const verificationEvents = events.filter((e) =>
    e && DELIVERY_VERIFICATION_OUTCOME_TYPES.has(e.type)
    && (!boundMode || e.runId === expectedRunId));
  const boundDecisionEvents = boundMode
    ? events.filter((e) =>
      e && (e.type === "run.delivery_accepted" || e.type === "run.delivery_rejected")
      && e.runId === expectedRunId)
    : [];

  const unavailable = (latestRef, commit) => ({
    valid: false, latestRef, createdRef: latestRef ?? null, deliveryCommit: commit ?? null,
    verificationStatus: "pending", effectiveVerificationStatus: "pending", effectiveRef: null,
    decisionEvent: null, recoveryAcceptable: false, reverifyStatus: "none", reverifyReason: null,
    reverifyRequestedEvent: null, reverifyOutcomeEvent: null, verificationOutcomeEvent: null,
    createdEventRunId: boundMode ? expectedRunId : (createdEvents[0]?.runId ?? null),
    verificationEventRunId: null,
    code: "delivery_unavailable",
    error: "No verification outcome event found (missing run.delivery_verification_*)",
  });
  const malformed = (message, latestRef = null, commit = null) => ({
    valid: false, latestRef, createdRef: latestRef ?? null, deliveryCommit: commit ?? null,
    verificationStatus: "pending", effectiveVerificationStatus: "pending", effectiveRef: null,
    decisionEvent: null, recoveryAcceptable: false, reverifyStatus: "none", reverifyReason: null,
    reverifyRequestedEvent: null, reverifyOutcomeEvent: null, verificationOutcomeEvent: null,
    createdEventRunId: boundMode ? expectedRunId : (createdEvents[0]?.runId ?? null),
    verificationEventRunId: null,
    code: "delivery_malformed",
    error: message,
  });

  if (createdEvents.length === 0) {
    if (boundMode) {
      // TD-179: an orphan bound outcome/decision is a broken durable chain —
      // malformed, never "no delivery".
      if (verificationEvents.length > 0) {
        return malformed("Orphan verification outcome event found (bound to this runId without a delivery_created)");
      }
      if (boundDecisionEvents.length > 0) {
        return malformed("Orphan decision event found (bound to this runId without a delivery_created)");
      }
    }
    // M12-9: structured fact category — no committed delivery → delivery_unavailable.
    return {
      valid: false, latestRef: null, createdRef: null, deliveryCommit: null,
      verificationStatus: "pending", effectiveVerificationStatus: "pending", effectiveRef: null,
      decisionEvent: null, recoveryAcceptable: false, reverifyStatus: "none", reverifyReason: null,
      reverifyRequestedEvent: null, reverifyOutcomeEvent: null, verificationOutcomeEvent: null,
      createdEventRunId: null, verificationEventRunId: null,
      code: "delivery_unavailable",
      error: "No committed delivery found (missing run.delivery_created)",
    };
  }
  if (createdEvents.length > 1) {
    // M12-9: conflicting durable facts → delivery_malformed.
    return malformed(`Multiple delivery_created events found (${createdEvents.length}); exactly one required`);
  }

  const createdRef = createdEvents[0].delivery;
  const createdCommit = createdRef?.deliveryCommit;

  // TD-179 bound mode: the single created event must be fully usable — a
  // non-null object DeliveryRef carrying the fixed delivery identity (runId
  // binding + canonical base/delivery commits) via the SAME _sameDeliveryIdentity
  // SSOT the reverify/repackage chains use.
  if (boundMode && !_sameDeliveryIdentity(createdRef, createdRef, expectedRunId)) {
    return malformed("delivery_created DeliveryRef identity is invalid (runId binding + canonical base/delivery commit required)");
  }

  if (boundMode) {
    const topCommit = createdEvents[0].deliveryCommit;
    const verifiedCommit = createdRef.verification?.verifiedCommit;
    if ((topCommit !== undefined && topCommit !== createdCommit)
      || (verifiedCommit !== undefined && verifiedCommit !== createdCommit)) {
      return malformed("delivery_created optional commit fields conflict with its delivery commit");
    }
    const failures = events.filter((event) => event?.type === "run.delivery_failed"
      && event.runId === expectedRunId);
    if (failures.length > 0
      && findValidRepackageProvenance(events, expectedRunId, createdRef) === null) {
      return malformed("delivery_created conflicts with an unsuperseded bound run.delivery_failed");
    }
  }

  if (verificationEvents.length === 0) {
    if (boundMode) {
      // TD-179: validate the (at most one) bound decision shape FIRST — an
      // impossible decision (e.g. a pending accepted, an unbacked claimed
      // status) is a durable conflict even when no outcome exists.
      const reverifyChainNone = projectReverifyChain(events, expectedRunId, createdRef);
      if (boundDecisionEvents.length > 1) {
        return malformed(`Multiple decision events found (${boundDecisionEvents.length}); at most one decision may exist (first-decision-wins)`);
      }
      let decisionEvent = null;
      if (boundDecisionEvents.length === 1) {
        const decisionError = _validateBoundDecisionEvent(boundDecisionEvents[0], {
          events, runId: expectedRunId, createdRef, createdCommit,
          outcomeEvent: null, reverifyChain: reverifyChainNone,
        });
        if (decisionError) return malformed(decisionError);
        decisionEvent = boundDecisionEvents[0];
      }
      // Pending-aware admission: ONLY a created ref that EXPLICITLY declares
      // verification "pending" is valid waiting. Legacy absent status (or a
      // claimed final status with no backing outcome) keeps the legacy
      // delivery_unavailable refusal — it never gains rejection eligibility.
      if (allowPendingVerification && createdRef.verification?.status === "pending") {
        if (reverifyChainNone.status !== "none") {
          return malformed("a reverify chain exists without an original verification outcome");
        }
        return {
          valid: true,
          latestRef: createdRef,
          createdRef,
          deliveryCommit: createdCommit,
          verificationStatus: "pending",
          effectiveVerificationStatus: "pending",
          effectiveRef: null,
          decisionEvent,
          recoveryAcceptable: false,
          reverifyStatus: "none",
          reverifyReason: null,
          reverifyRequestedEvent: null,
          reverifyOutcomeEvent: null,
          verificationOutcomeEvent: null,
          createdEventRunId: createdEvents[0].runId ?? null,
          verificationEventRunId: null,
          code: null,
          error: null,
        };
      }
      return unavailable(createdRef, createdCommit);
    }
    // M12-9: no verification outcome → delivery_unavailable.
    return unavailable(createdRef, createdCommit);
  }
  if (verificationEvents.length > 1) {
    // M12-9: conflicting durable facts → delivery_malformed.
    return malformed(`Multiple verification outcome events found (${verificationEvents.length}); exactly one required`, createdRef, createdCommit);
  }

  const verificationEvent = verificationEvents[0];
  const verificationRef = verificationEvent.delivery;
  const verificationCommit = verificationRef?.deliveryCommit;

  // M11-10 closeout (auditor blocker 1): both commits must be CANONICAL commit
  // ids AND equal. Reuses isCanonicalCommitId (the single commit validator from
  // delivery.js) — no second regex here. Previously this block only compared
  // `verificationCommit !== createdCommit`, so two undefined/null/empty/non-
  // canonical values compared equal (`undefined !== undefined` is false) and
  // falsely validated the delivery as reviewable. Now any non-canonical commit
  // on either side fails closed.
  if (!isCanonicalCommitId(createdCommit) || !isCanonicalCommitId(verificationCommit)) {
    // M12-9: non-canonical commit → delivery_malformed.
    return malformed("delivery_created and verification deliveryCommit must both be canonical 40/64-hex commit ids", createdRef, createdCommit);
  }

  // Verification commit must match delivery_created commit
  if (verificationCommit !== createdCommit) {
    // M12-9: commit mismatch → delivery_malformed.
    return malformed(`Verification deliveryCommit (${verificationCommit}) does not match delivery_created commit (${createdCommit})`, createdRef, createdCommit);
  }

  // TD-179 bound mode: the outcome event must carry the FULL fixed identity
  // (canonical runId + base + delivery commit equal to the created ref) and
  // type/status agreement, and any PRESENT top-level deliveryCommit /
  // verifiedCommit must agree. Missing historical optional values are allowed —
  // never invented, never conflicting.
  //
  // NARROWLY PRESERVED COMPATIBILITY EXCEPTION (Lead-approved 2026-09-27): the
  // closed-set event TYPE is the outcome status authority — the baseline
  // implementation already derived the verification status from the event
  // type, so an outcome ref whose embedded verification metadata is MISSING or
  // still the default "pending" defers to the type instead of failing. This is
  // a read-compatibility tolerance only; no historical real transcript record
  // of this shape has been observed (the production appenders always stamp the
  // matching final status on the outcome ref). It does NOT soften the rule: an
  // embedded status claiming a DIFFERENT final outcome than the type, or an
  // UNKNOWN value, is a durable conflict. The exception NEVER extends to the
  // decision verification snapshot — a decision's embedded status must be
  // present and known, backed, and a pending accepted stays invalid.
  if (boundMode) {
    if (!_sameDeliveryIdentity(verificationRef, createdRef, expectedRunId)) {
      return malformed("verification outcome DeliveryRef identity does not match delivery_created (runId binding + canonical base/delivery commit required)", createdRef, createdCommit);
    }
    const expectedStatus = _verificationOutcomeFromType(verificationEvent.type);
    const embeddedStatus = verificationRef.verification?.status;
    if (embeddedStatus !== undefined && embeddedStatus !== "pending" && embeddedStatus !== expectedStatus) {
      return malformed("verification outcome event type disagrees with its embedded verification status", createdRef, createdCommit);
    }
    if (verificationEvent.deliveryCommit !== undefined
      && verificationEvent.deliveryCommit !== createdCommit) {
      return malformed("verification outcome top-level deliveryCommit does not match the delivery_created commit", createdRef, createdCommit);
    }
    const verified = verificationRef.verification?.verifiedCommit;
    if (verified !== undefined && verified !== createdCommit) {
      return malformed("verification outcome verifiedCommit does not match the delivery commit", createdRef, createdCommit);
    }
  }

  // Extract verification status
  const verificationStatus = verificationEvent.type === "run.delivery_verification_passed"
    ? "passed"
    : verificationEvent.type === "run.delivery_verification_failed"
      ? "failed"
      : "unavailable";

  // The latest DeliveryRef is the one from the verification event (has updated verification status)
  const latestRef = verificationRef;

  // Check for existing decision event
  let decisionEvent;
  if (boundMode) {
    // TD-179: only the BOUND decision may settle this run — a foreign-envelope
    // decision is ignored (the default-mode loose find below is legacy-only).
    // A duplicate is a conflict; the single bound decision must fully validate.
    if (boundDecisionEvents.length > 1) {
      return malformed(`Multiple decision events found (${boundDecisionEvents.length}); at most one decision may exist (first-decision-wins)`, createdRef, createdCommit);
    }
    decisionEvent = null;
    if (boundDecisionEvents.length === 1) {
      const decisionError = _validateBoundDecisionEvent(boundDecisionEvents[0], {
        events,
        runId: expectedRunId,
        createdRef,
        createdCommit,
        outcomeEvent: verificationEvent,
        reverifyChain: projectReverifyChain(events, expectedRunId, createdRef),
      });
      if (decisionError) {
        return malformed(decisionError, createdRef, createdCommit);
      }
      decisionEvent = boundDecisionEvents[0];
    }
  } else {
    decisionEvent = events.find((e) =>
      e.type === "run.delivery_accepted" || e.type === "run.delivery_rejected") ?? null;
  }

  // M12-1S2: recoveryAcceptable — the strict recovery chain that lets a
  // terminally-failed disallowed_path run be Lead-ACCEPTED after a model-free
  // repackage. Additive flag only — it does NOT alter valid/latestRef/decision
  // semantics, so the normal completed-run accept path is untouched. Requires:
  //   - exactly one bound run.delivery_failed with code "disallowed_path";
  //   - a run.delivery_repackaged provenance bound to the created commit; AND
  //   - original verification status "passed", OR (决定 0101) the delivery
  //     declared itself unverifiable at dispatch — original status only, never
  //     effective, so a "reverify passed after failed" recovery delivery is NOT
  //     admitted here (决定 0101 keeps reverify out of the recovery path).
  // The terminal failed is never rewritten to completed here — the decide gate
  // consults this flag to admit an explicit Lead accept on the failed run.
  const createdRunId = createdEvents[0].runId ?? null;
  const recoveryProvenance = findValidRepackageProvenance(events, createdRunId, createdRef);
  const recoveryAcceptable = recoveryProvenance !== null
    && (verificationStatus === "passed"
      || isDeclaredUnverifiableDelivery(events, createdRunId, createdRef));

  // M12-6 Package 3B: project the reverify audit chain (ADDITIVE). The
  // effective verification status used for the Lead accept/reject decision
  // becomes the reverify outcome ONLY when exactly one bound requested + one
  // bound outcome exist (status "complete"). A malformed chain is NEVER hidden:
  // it leaves effectiveVerificationStatus at the original status (so acceptance
  // fails closed against a still-failed original) and surfaces reverifyStatus
  // "malformed" for the Lead to see. Original verificationStatus + latestRef are
  // unchanged, so every existing caller (no reverify chain) sees zero drift.
  const reverifyChain = projectReverifyChain(events, createdRunId, createdRef);
  const effectiveVerificationStatus =
    reverifyChain.status === "complete" && reverifyChain.effectiveStatus
      ? reverifyChain.effectiveStatus
      : verificationStatus;
  // The effective DeliveryRef is the reverify outcome's ref (with the effective
  // verification status baked in) ONLY for a complete chain; otherwise the
  // original verification ref stands. tryAppendDecision stamps acceptance onto
  // this ref.
  const effectiveRef =
    reverifyChain.status === "complete" && reverifyChain.outcomeEvent?.delivery
      ? reverifyChain.outcomeEvent.delivery
      : null;

  // M11-3A closeout: also surface the created ref and both envelope runIds so a
  // read-only consumer (runDeliveryReview) can bind the full durable identity
  // chain (created event/ref + verification event/ref) to the requested runId
  // before any Git proof. tryAppendDecision ignores these extra fields.
  return {
    valid: true,
    latestRef,
    createdRef,
    deliveryCommit: createdCommit,
    verificationStatus,
    effectiveVerificationStatus,
    effectiveRef,
    decisionEvent,
    recoveryAcceptable,
    reverifyStatus: reverifyChain.status,
    reverifyReason: reverifyChain.reason,
    reverifyRequestedEvent: reverifyChain.requestedEvent,
    reverifyOutcomeEvent: reverifyChain.outcomeEvent,
    // The original (bound) verification outcome event this validation selected —
    // symmetric with reverifyOutcomeEvent. The read model's settled-at evidence
    // uses this event instead of re-filtering events by a second rule.
    verificationOutcomeEvent: verificationEvent,
    createdEventRunId: createdEvents[0].runId ?? null,
    verificationEventRunId: verificationEvent.runId ?? null,
    code: null,
    error: null,
  };
}

/**
 * TD-99 内部：检测事件序列中是否已有"已 claim 的终态"。
 * - 从后向前扫所有 run.state_change，只要历史中出现过 terminal state_change → 返回
 *   最后一个 terminal（旧双终态 transcript 兼容：last-terminal-wins）。
 *   这堵住"终态后被错误地写了非终态 running"导致复活的后门。
 * - 有 state_change 但均非终态 → 返回 null（前置事实不算已 claim）。
 * - 完全无 state_change → 用 findState 的 legacy fallback（旧 transcript 兼容）。
 *
 * TD-100 收尾：SSOT 统一——完全无 state_change 时的 legacy fallback 与 findState 同源
 * （run.stop_requested 也读成 aborted）；有 state_change 时只认终态 state_change，而 findState
 * 另会从其后的终态事实推断（不含 run.stop_requested）——两者此时可能不同，要预判认领
 * 结果请用 claimedTerminalState。stop 命令的 stop_requested 不再 claim 前单独写入，而是通过
 * transitionState 的 attemptEvents 同批提交——因此持锁读取的旧 events 中不会包含本次的
 * stop_requested，不会自拒绝。
 */
function _detectExistingTerminal(events) {
  return claimedTerminalState(events);
}

/**
 * 认领仲裁的判据（transitionState 持锁时据此拒绝）：已认领的终态，没有则 null。调用方
 * 可据此预判一次 claim 会不会被拒——findState 读出的终态不等于已认领（见上）。
 */
export function claimedTerminalState(events) {
  let lastTerminal = null;
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const ev = events[index];
    if (ev.type === "run.state_change") {
      if (TERMINAL_STATES.includes(ev.to)) {
        // 从后向前找到的第一个 terminal state_change = 最近的 terminal。
        // 对旧双终态 transcript（如 aborted 后又 failed）返回最后写入的 terminal（last-wins 兼容）。
        lastTerminal = ev.to;
        break;
      }
      // 这条非终态——继续往前找是否有更早的 terminal（防"终态后错误 running"复活）。
    }
  }
  if (lastTerminal) return lastTerminal;
  // 有 state_change 但扫完全部均非终态。
  if (events.some((e) => e.type === "run.state_change")) {
    return null;
  }
  // 完全无 state_change：legacy fallback——与 findState 同源（inferStateFromLegacyEvent）。
  const inferred = findState(events);
  return TERMINAL_STATES.includes(inferred) ? inferred : null;
}

// TD-71: minimal filesystem/clock seam for the append-lock subsystem ONLY
// (acquireAppendLock + removeStaleLock). Production resolves to the real
// node:fs/promises primitives + Date.now()/setTimeout; tests override it via
// __setAppendLockFsForTest to deterministically simulate a transient Windows
// EPERM/EBUSY on lock creation and advance the clock, WITHOUT depending on the
// OS to reproduce a lock race. The rest of this module's I/O (appendFile, mkdir,
// readTranscript, readMaxSeq, ...) is untouched and always uses the real
// primitives — the seam never widens past the lock subsystem.
// TD-398: `isAlive`（pid 判活）与 `stat`（无 pid 的空锁文件按 mtime 判陈旧）随过渡锁
// 文件加入 seam——陈旧判定要用它们，测试也可以钉住。
const _realAppendLockFs = {
  open,
  readFile,
  unlink,
  stat,
  isAlive: (pid) => isPidAlive(pid),
  now: () => Date.now(),
  sleep,
};
let _appendLockFs = _realAppendLockFs;

/**
 * TD-71 test-only seam: override one or more append-lock filesystem/clock
 * primitives for deterministic retry tests. Pass a PARTIAL object; unspecified
 * primitives keep their real defaults. Always pair with
 * __resetAppendLockFsForTest() in a finally block so the seam cannot leak.
 */
export function __setAppendLockFsForTest(seam) {
  _appendLockFs = { ..._realAppendLockFs, ...seam };
}

/** TD-71 test-only seam: restore the real append-lock filesystem/clock primitives. */
export function __resetAppendLockFsForTest() {
  _appendLockFs = _realAppendLockFs;
}

/**
 * TD-398（第 186 批）：追加锁的管道锁名——按（用途, 转录所在目录真实路径, 转录文件名）
 * 派生，同一份转录在任何进程里都算同一把锁。调用前目录必须已存在（exclusiveLockName
 * 要对基目录做 realpath）；acquireAppendLock 在目录缺失时补一次 mkdir。测试与诊断也走
 * 它，不另抄公式。
 *
 * Windows 文件名大小写不敏感：`run.jsonl` 与 `RUN.JSONL` 是同一份转录，所以文件名也要
 * 和基目录一样折叠成小写后再参与哈希——否则同一份文件会算出两把管道锁，两个新进程各自
 * 进临界区（都分配 seq=1）。其它平台文件名大小写敏感，原样参与。只影响追加锁的锁名，
 * 不改 exclusiveLockName 对其它用途的行为。
 *
 * @param {string} filePath 转录文件路径
 * @returns {string} 命名管道锁名
 */
export function appendLockName(filePath) {
  const name = basename(filePath);
  return exclusiveLockName(
    APPEND_LOCK_PURPOSE,
    dirname(filePath),
    process.platform === "win32" ? name.toLowerCase() : name,
  );
}

/**
 * TD-398（第 186 批，台账 TD-398 第一步 / 决定 0140）：追加锁 = 命名管道独占锁 +
 * 过渡锁文件，按这个顺序取，释放顺序相反。
 *
 * 为什么多一把锁：旧实现只拿 `<转录>.seq.lock`，过期判定只看 ts（30 秒）——持有者
 * 活着但只是慢，第二个进程到点就会删掉它的锁并接管，两边同时在临界区里分配 seq /
 * 认领终态 / 写交付。命名管道锁没有这个问题：同一管道名只有一个监听者能成功，持有
 * 进程退出或被系统杀掉时由系统自动释放，也没有"按年龄接管"。
 *
 * 为什么还留锁文件：【过渡兼容，后续版本可删】升级窗口里还有跑旧代码的进程（例如
 * 没重启的 MCP 服务）——它们只认锁文件。新代码同时持有锁文件，旧进程就会照旧等待；
 * 等所有进程都换到本版之后，可以删掉这一段（连带 removeStaleLock /
 * APPEND_LOCK_STALE_MS 与对应测试）。锁文件部分保留 TD-71 的重试语义：EEXIST 才进陈旧
 * 处理，EPERM/EBUSY 在同一预算内重试、不删别人的锁，测试接缝不变；但陈旧判定本身已经
 * 改过（见 removeStaleLock）：
 *   - 带 nonce 的新格式锁文件只会在持有管道锁时写出，所以已经持有管道锁的进程看到的新格式
 *     锁文件必然是残锁（释放时读错/删失败留下的）→ 直接清，不看 pid、不看年龄；
 *   - 旧格式（没有 nonce）有 pid 的锁文件**不按年龄接管**，只有 pid 被 ESRCH 确证不存在才清；
 *   - 读到空文件/读不出 JSON（持有者建完文件、写元数据前被杀）才按 mtime 超 30 秒清；
 *   - 读本身失败时这一次不判断，交给预算内的重试（不能把"读不到"当成没有 pid 的空文件）。
 * 释放时只删自己写下的锁文件（pid + ts + nonce 三项都对上），读回核对与 unlink 撞上瞬态
 * EPERM/EBUSY 时有很短的有界重试；仍失败就放弃，残锁由下一个新版持有者按上面的规则清。
 *
 * 【过渡期已知局限】下面两条只在"旧版进程与新版进程同时写同一份转录"时出现，都是旧代码
 * 本身的行为（旧代码之间原本就会按年龄互相接管，正是 TD-398 要修的问题），新版不比原来差；
 * 新版进程之间由管道锁互斥，不受影响；所有进程升级、旧进程消失后两条都消失：
 *   - 旧进程仍可能按年龄（ts 超过 30 秒）删掉活着的新版持有者的锁文件并进入；
 *   - 释放的"核对锁文件 → unlink"之间有个窗口，旧进程可能在这个窗口换上自己的锁文件，
 *     随后被我们删掉（旧进程的互斥本来就不成立：它只看锁文件在不在，不看内容）。
 *
 * 预算：两段共用同一个 APPEND_LOCK_TIMEOUT_MS——管道那段花掉多少，锁文件那段只剩剩余
 * 时间（连续两段争用不会等成约两倍预算）。超时文案两段一致。
 *
 * 顺序：先管道锁（跨进程互斥的权威），再锁文件。失败回滚：管道锁拿到后任何一步抛错，
 * 必须先放开管道锁再抛。
 *
 * @param {string} filePath 转录文件路径
 * @returns {Promise<() => Promise<void>>} 释放函数（先删锁文件、再关管道）
 */
export async function acquireAppendLock(filePath) {
  const lockPath = `${filePath}.seq.lock`;
  const startedAt = Date.now();
  // 管道锁名要对基目录做 realpath；少数调用点（correction 队列原语）不自建目录，
  // 只有目录真的不在时才补一次 mkdir——追加是热路径，别为已存在的目录再付一次
  // syscall（写出口自己已经 mkdir 过）。
  let pipeName;
  try {
    pipeName = appendLockName(filePath);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
    await mkdir(dirname(filePath), { recursive: true });
    pipeName = appendLockName(filePath);
  }
  let releasePipeLock;
  try {
    releasePipeLock = await acquireExclusiveLock(pipeName, {
      timeoutMs: APPEND_LOCK_TIMEOUT_MS,
    });
  } catch (error) {
    // 等待预算与报错文案保持不变（调用方与测试按 "Timed out waiting for transcript
    // append lock: " 判断）；管道超时的原始错误作为 .cause 保留。
    if (error instanceof ExclusiveLockTimeoutError) {
      throw new Error(
        `Timed out waiting for transcript append lock: ${lockPath}`,
        { cause: error },
      );
    }
    throw error;
  }
  try {
    // 共用预算：管道那段已经花掉的时间从锁文件这段扣掉。
    const remainingMs = APPEND_LOCK_TIMEOUT_MS - (Date.now() - startedAt);
    const releaseLockFile = await acquireTransitionalLockFile(lockPath, _appendLockFs, remainingMs);
    return async () => {
      // 释放顺序与取得相反：先删锁文件（旧进程据此等待），再关管道。
      await releaseLockFile();
      await releasePipeLock();
    };
  } catch (error) {
    await releasePipeLock().catch(() => {});
    throw error;
  }
}

/**
 * 过渡锁文件（TD-398）：既有 acquireAppendLock 的锁文件部分。TD-71 的 EPERM/EBUSY 有界
 * 重试、EEXIST 才进陈旧处理、非瞬态错误立即上抛并保留 cause，都逐条不变；两处新增：
 *   - `remainingMs` 与管道锁共用总预算（剩余时间 ≤ 0 时第一次可重试失败就报超时）；
 *   - 释放只删自己写下的锁文件：读回内容，pid/ts/nonce 三项都对上才 unlink。
 * 返回只释放【这把锁文件】的函数；管道锁由 acquireAppendLock 在外层最后关。
 * 过渡兼容期结束后连同 removeStaleLock 一起删。
 */
async function acquireTransitionalLockFile(lockPath, fs, remainingMs) {
  const start = fs.now();
  // TD-71: the most recent RETRIABLE error, preserved as the timeout's `.cause`
  // so a bound-exhaustion failure stays truthful about WHY (e.g. repeated Windows
  // EPERM, or sustained lock contention) instead of masking a real
  // permission/configuration problem. Non-retriable errors throw before this is
  // ever read, so it only ever holds EEXIST/EPERM/EBUSY.
  let lastRetriedError = null;
  while (true) {
    // ── Lock CREATION: the only step whose EPERM/EBUSY is a Windows-transient
    // retryable failure. EEXIST is the ONLY code routed to stale-lock recovery
    // (it is the only code that means "another process holds the lock"); EPERM/
    // EBUSY retry within the SAME timeout/poll budget and NEVER delete a lock
    // (none was created). Any other code throws immediately, cause preserved.
    let handle;
    try {
      handle = await fs.open(lockPath, "wx");
    } catch (error) {
      const code = error?.code;
      if (code === "EEXIST") {
        await removeStaleLock(lockPath);
      } else if (code === "EPERM" || code === "EBUSY") {
        // TD-71: Windows-transient filesystem errors (antivirus / indexer /
        // filter briefly blocking the new lock path). Retried below; no lock was
        // created, so stale-lock deletion must NOT run.
      } else {
        // Non-transient (ENOSPC, EACCES, EMFILE, ...): throw immediately and
        // preserve the causal code verbatim. The retry set is intentionally the
        // closed {EEXIST, EPERM, EBUSY} — never widened to swallow real errors.
        throw error;
      }
      lastRetriedError = error;
      // Single bound shared with the pipe phase: no second timeout source.
      if (remainingMs <= 0 || fs.now() - start > remainingMs) {
        throw new Error(
          `Timed out waiting for transcript append lock: ${lockPath}`,
          { cause: lastRetriedError },
        );
      }
      await fs.sleep(APPEND_LOCK_POLL_MS);
      continue;
    }
    // ── Lock OWNED: fs.open succeeded, so THIS invocation created the lock.
    // The metadata write is NOT a retryable open failure. If it fails for ANY
    // code, close the owned handle and unlink ONLY this lock path, then throw
    // the original causal error unchanged — no second open, no retry, no stale
    // logic. (Otherwise the owned handle + lock leak, and the next open EEXISTs
    // on our own just-created lock.)
    const ts = fs.now();
    const nonce = randomUUID();
    const written = { pid: process.pid, ts, nonce };
    try {
      await handle.writeFile(JSON.stringify(written), "utf8");
    } catch (error) {
      await handle.close().catch(() => {});
      await fs.unlink(lockPath).catch(() => {});
      throw error;
    }
    return async () => {
      await handle.close().catch(() => {});
      await releaseOwnLockFile(lockPath, fs, written);
    };
  }
}

// TD-398（第 186 批，续修三）：释放时的读回核对/删除可能撞上 Windows 瞬态 EPERM/EBUSY
// （与 TD-71 同一类）。在很短的有界次数内重试（3 次、间隔同 poll 间隔）；仍失败就放弃——
// 留在地上的新格式锁文件会被下一个拿到管道锁的新版进程按"新格式即残锁"直接清掉
// （见 removeStaleLock），不会一直挡住新版。
const RELEASE_IO_RETRIES = 3;

const isTransientFsError = (error) => error?.code === "EPERM" || error?.code === "EBUSY";

/**
 * 只删自己写下的锁文件：读回内容，pid/ts/nonce 三项都对得上才 unlink。瞬态 EPERM/EBUSY
 * 有界重试；读不出（ENOENT/坏内容）或对不上就退出，不猜也不删别人的锁。
 */
async function releaseOwnLockFile(lockPath, fs, written) {
  for (let attempt = 0; attempt < RELEASE_IO_RETRIES; attempt += 1) {
    let data;
    try {
      data = JSON.parse(await fs.readFile(lockPath, "utf8"));
    } catch (error) {
      if (!isTransientFsError(error)) return; // 已经不在/读不出有效内容：没有可删的
      await fs.sleep(APPEND_LOCK_POLL_MS);
      continue;
    }
    if (data?.pid !== written.pid || data?.ts !== written.ts || data?.nonce !== written.nonce) {
      return; // 路径上已经不是本次写下的锁文件（后继者的锁）：不删
    }
    try {
      await fs.unlink(lockPath);
      return;
    } catch (error) {
      if (!isTransientFsError(error)) return;
      await fs.sleep(APPEND_LOCK_POLL_MS);
    }
  }
}

/**
 * 过渡锁文件的陈旧判定（TD-398，第 186 批）——只在已经持有管道锁之后调用，所以盘上的
 * 新格式锁文件不可能是活着的持有者写的（新格式只在持有管道锁时写出）。四种形状：
 *   1. 读成功、内容带 nonce（新格式）：必然是之前持有者没删掉的残锁（释放时读错/删失败），
 *      直接清——不看 pid、不看年龄。不这样处理的话，一次瞬态读错留下的残锁会让所有新版
 *      进程在 5 秒预算上空转。
 *   2. 读成功、没有 nonce 但有合法 pid（旧格式）：只在 ESRCH 确证 pid 不存在时清。
 *      **绝不按年龄接管**——持有者可能只是慢（机器休眠、进程暂停、慢 I/O），按 ts 年龄删
 *      锁会让两边同时进临界区，正是旧实现的问题。
 *   3. 读成功但内容为空/不是 JSON（没有 pid 可判：持有者在 `open(wx)` 建出文件后、写完
 *      元数据前被杀的形状）：唯一的年龄规则——文件 mtime 超过 APPEND_LOCK_STALE_MS 才清。
 *   4. **读本身失败**（EPERM/EBUSY 等，不是"读到了但解析不了"）：这一次不做任何判断、
 *      不清，交给预算内的重试。把"读不到"当成没有 pid 会误删过龄但有效的旧格式锁文件。
 */
async function removeStaleLock(lockPath) {
  let raw;
  try {
    raw = await _appendLockFs.readFile(lockPath, "utf8");
  } catch {
    return; // 读本身失败：这一次不清（见规则 4）
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = undefined; // 读到了但不是 JSON：空文件/半截文件（规则 3）
  }
  if (parsed && typeof parsed === "object" && typeof parsed.nonce === "string" && parsed.nonce.length > 0) {
    await _appendLockFs.unlink(lockPath).catch(() => {}); // 规则 1：新格式残锁
    return;
  }
  const pid = parsed && Number.isInteger(parsed.pid) && parsed.pid > 0 ? parsed.pid : null;
  if (pid !== null) {
    if (!_appendLockFs.isAlive(pid)) {
      await _appendLockFs.unlink(lockPath).catch(() => {}); // 规则 2：旧格式 + pid 已死
    }
    return;
  }
  try {
    const info = await _appendLockFs.stat(lockPath);
    if (_appendLockFs.now() - Number(info.mtimeMs) > APPEND_LOCK_STALE_MS) {
      await _appendLockFs.unlink(lockPath).catch(() => {}); // 规则 3：没有 pid 的年龄规则
    }
  } catch {
    // 文件已经不在/读不出 stat：交给正常超时路径。
  }
}

// TD-235 残余（会审，2026-10-08）：锁内读失败不再吞成 0。除【证明确为首写】的
// ENOENT（豁免在调用方 append 内按 this.seq===0 判定，TD-234 同款）外一律
// 重抛——撕裂行 JSON.parse 失败也重抛：此后转录无法再追加，这是有意的
// 失败安全（钉测试见 test/transcript/transcript.test.js 的 readMaxSeq 三态）。
async function readMaxSeq(filePath) {
  return findLastEventSeq(await readTranscript(filePath));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function readTranscript(filePath) {
  return parseTranscriptText(await readFile(filePath, "utf8"));
}

/**
 * JSONL 文本 → 事件数组的唯一解析点：readTranscript 自己走它；需要先拿到原文
 * （比对多副本内容）的读侧也走它，不另写第二份逐行解析。任何一行不是合法 JSON
 * 就整份抛出。调用方若要容忍还没写完的尾行（追加到一半被读到），先把文本截到
 * 最后一个换行再交进来——Owner 读模型如此；readTranscript 的行为不变。
 * @param {string} raw
 * @returns {object[]}
 */
export function parseTranscriptText(raw) {
  return raw
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

export function findLatest(events, type) {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    if (events[index].type === type) {
      return events[index];
    }
  }
  return undefined;
}

/**
 * R13 (TD-127): runId-BOUND event readers — the single shared definition of
 * "read an event of `type` that belongs to THIS run".
 *
 * Why bound readers exist alongside findLatest: an append-only transcript
 * file can carry events whose envelope runId does not match the file's run
 * (tail-appended forgeries, cross-run concatenation). An unbound findLatest
 * trusts the LAST such line regardless of ownership — the TD-127 side channel
 * (a forged tail prompt.sent got re-dispatched by retry). Binding to the
 * caller-requested runId kills cross-run injection and cross-run misreads;
 * it cannot distinguish a FORGED same-runId append from a legal one (that
 * attacker already has runs/ write power) — a same-runId append forgery is
 * a write-capability attack surface the READ side cannot solve (R13-C: the
 * messageId lane-narrowing attempt was removed — dead code for the
 * ProcessBackend family, whose legal writes land bare); the real boundary
 * is write-end integrity.
 *
 * Order semantics mirror the two established bound disciplines:
 *   - findLatestBound: LAST bound match. Required where the legal writer
 *     appends the authoritative fact LAST (TD-54 double prompt.sent — the
 *     second event carries messageId/admittedSeq on the HTTP family ONLY;
 *     the ProcessBackend family's legal
 *     double write lands BARE on both legs — its spawn result carries
 *     messageId/admittedSeq === undefined and JSON serialization drops the
 *     keys, pinned by the R14-W3 real contract sentinel in
 *     test/backends/processBackend.test.js).
 *   - findFirstBound: FIRST bound match. Required where the authoritative
 *     fact is the FIRST append and tail appends must never win (R12-C
 *     run.started: retry inherits overrides from the first bound fact).
 *
 * Lane read semantics (R14 single definition point — first-vs-last is a
 * per-lane decision, so seeing them diverge across lanes is by design, not a
 * bug; each lane reads where ITS legal writer puts the authority):
 *   - resume: FIRST-bound (session.created / run.started) — it rebuilds the
 *     authoritative dispatch facts of the same conversation; the first
 *     append is the authority, later appends must not rewrite it.
 *   - retry: task text LAST-bound prompt.sent (the TD-54 double write ends
 *     with the authoritative leg), overrides FIRST-bound run.started (same
 *     first-append discipline as resume).
 *   - stop: LAST-bound (session.created / run.started) — the kill lane
 *     targets the run's LATEST session (pre-binding latest-wins order kept).
 *   - collect (runCollect.js, R16): session.created LAST-bound + run.started
 *     FIRST-bound — the serve redirect faces (serveUrl/sessionId, directory)
 *     must come from the run's own facts; legacy pre-envelope transcripts fall
 *     into the existing "no session metadata" refusal (Owner decision, R16:
 *     no legacy compatibility).
 *   - activity: LAST-bound session.created (latest session wins, report
 *     face).
 *   - reuse routing (sessionReuse.js, R14): LAST-bound session.created
 *     bound to the PRIOR run (existence check feeding the busy/resume/first
 *     decision). correction (runCorrection.js, R14): FIRST-bound
 *     run.background_submitted (dispatch-time stable fact — the run.started
 *     first-append discipline). continuation (runContinue.js, R14):
 *     LAST-bound run.session_reuse.
 *
 * Legacy pre-envelope transcripts (events with no runId field) yield no
 * bound match — undefined. There is NO blanket lenient handling: each lane
 * declares its own explicit behavior (R14) — retry HARD-REFUSES with fixed
 * text; resume returns null (its existing refusal); stop falls into its
 * "no session metadata" refusal; collect likewise refuses via that same
 * "no session metadata" face (R16); correction and continuation are already
 * refused upstream by the extractCanonicalAgentId identity gate
 * (unknown_run / parent_not_found); activity already throws upstream at
 * assertEventsBoundToRunId; reuse routing DEGRADES to a fresh first turn
 * (never resumes a session it cannot attribute to the prior run). No lane
 * silently reads a legacy event as though it were bound.
 */
export function findLatestBound(events, type, runId) {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event?.type === type && event.runId === runId) {
      return event;
    }
  }
  return undefined;
}

export function findFirstBound(events, type, runId) {
  for (let index = 0; index < events.length; index += 1) {
    const event = events[index];
    if (event?.type === type && event.runId === runId) {
      return event;
    }
  }
  return undefined;
}

/**
 * 从事件序列推算当前 RunState。
 * 优先取最后一条 run.state_change 的 to；
 * 若无 state_change（旧 transcript），用旧逻辑——最后事件 type 兜底推断，
 * 保持与重构前 runs list 行为一致。
 */
export function findState(events) {
  return findStateEvidence(events).state;
}

/**
 * 状态判定与它依据的那条事件（findState 的判定正文；行为不变）。
 *
 * `index` 是"这个状态是从哪一条事件读出来的"在 events 里的下标：
 *   - 有 run.state_change：那条事件自己（to 为终态时），或其后被末位优先选中的
 *     终态事实（run.completed / run.aborted / run.timed_out / run.error）；
 *   - 没有 run.state_change：末事件；
 *   - 空序列：state 为 "pending"，没有依据事件，index 为 -1。
 *
 * 需要把状态与"终态发生的时刻"对上的读侧（如 Owner 读模型的 terminalAt）用它，
 * 不要另写一份终态事件的挑选规则——那会让 state 与 terminalAt 各说各话。
 *
 * @param {object[]} events
 * @returns {{state: string, index: number}}
 */
export function findStateEvidence(events) {
  const stateChangeIndex = findLatestIndex(events, "run.state_change");
  const stateChange = stateChangeIndex >= 0 ? events[stateChangeIndex] : undefined;
  if (stateChange) {
    if (!TERMINAL_STATES.includes(stateChange.to)) {
      for (let index = events.length - 1; index > stateChangeIndex; index -= 1) {
        // run.stop_requested 是停止意图，不是终态事实：stop 没认领到终态时也会写它
        // （invalid_pid、停止路由不可用），worker 仍在跑。有 state_change 的转录里只认
        // 终态事实；它映射成 aborted 只在没有 state_change 的旧转录里成立（见下方兜底）。
        if (events[index].type === "run.stop_requested") continue;
        const inferred = inferStateFromLegacyEvent(events[index].type);
        if (TERMINAL_STATES.includes(inferred)) {
          return { state: inferred, index };
        }
      }
    }
    return { state: stateChange.to, index: stateChangeIndex };
  }
  const last = events.at(-1);
  if (!last) {
    return { state: "pending", index: -1 };
  }
  // TD-102: workflow.completed {completed:false} is a failed workflow, not completed.
  // 读取归档的旧 workflow 转录（决定 0094 退役了 workflow 层，写入方不复存在）：
  // 读取 workflow.completed 事件的 payload——type 映射只看类型名，不看 completed 字段。
  if (last.type === "workflow.completed" && last.completed === false) {
    return { state: "failed", index: events.length - 1 };
  }
  return { state: inferStateFromLegacyEvent(last.type), index: events.length - 1 };
}

function findLatestIndex(events, type) {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    if (events[index].type === type) {
      return index;
    }
  }
  return -1;
}

/**
 * 旧 transcript 兜底：把最后事件的 type 映射到状态。
 * 严格复刻重构前 runs list / runs summary 的行为（用最后事件 type 作为状态）。
 * workflow.completed 一条读取归档的旧 workflow 转录（决定 0094 退役，写入方不复存在）。
 */
function inferStateFromLegacyEvent(type) {
  const legacyMap = {
    "run.completed": "completed",
    "workflow.completed": "completed",
    "run.timed_out": "timed_out",
    "run.aborted": "aborted",
    "run.error": "failed",
    "run.stop_requested": "aborted",
  };
  if (legacyMap[type]) {
    return legacyMap[type];
  }
  // 非终态事件：run 已创建并在跑，归为 running（旧 transcript 无 pending/submitted 概念）
  return "running";
}

/**
 * 返回事件序列里的最大 seq。用于 resume 时定位续读点。
 * 旧 transcript 无 seq 字段时返回 0。
 */
export function findLastEventSeq(events) {
  let max = 0;
  for (const event of events) {
    if (typeof event.seq === "number" && event.seq > max) {
      max = event.seq;
    }
  }
  return max;
}

/**
 * M11-8B: Derive the canonical WAO agentId from a transcript event sequence.
 *
 * This is the SSOT for structured worker identity. The agentId is the value
 * stamped on the WAO transcript envelope by the control plane (see
 * JsonlTranscript.append / transitionState / tryAppendDecision — every event
 * carries `agentId: this.context.agentId`). It is NEVER inferred from:
 *   - assistant message text (a worker may self-report "/root", "Coder-HQ",
 *     or nothing at all — none of that changes the durable agentId);
 *   - OS user, cwd, model name, backend output, or role title.
 *
 * Trust-boundary derivation (M11-8B closeout):
 *   - The id is returned ONLY when EVERY event in the sequence carries:
 *       (a) a `runId` equal to `expectedRunId`, AND
 *       (b) the SAME `agentId`, AND
 *       (c) that agentId is a valid canonical id (closed-set alphabet).
 *   - Any deviation — a missing agentId on any event, a runId that does not
 *     match the request, a conflicting agentId, an invalid/non-canonical id,
 *     or an empty/missing sequence — returns "unknown".
 *   - "unknown" is NEVER a throw and NEVER a gate: the tool stays usable and
 *     the Lead keeps human judgment. A corrupt or stale transcript degrades
 *     honestly rather than fabricating a trusted identity.
 *
 * `expectedRunId` binds the read to the request: events from a different run
 * (e.g. a transcript concatenated across runs, or a stale cursor replay) are
 * rejected. Callers (status/wait/collect) pass the runId they were asked about.
 *
 * This function reads ONLY the already-loaded event array. It performs no
 * extra transcript, registry, or filesystem read — callers pass the snapshot
 * they already have (status/wait/collect all read the transcript once).
 *
 * @param {object[]} events — transcript event array (already read)
 * @param {string} [expectedRunId] — the runId the caller requested
 * @returns {string} the canonical agentId, or "unknown"
 */
export function extractCanonicalAgentId(events, expectedRunId) {
  if (!Array.isArray(events) || events.length === 0) return "unknown";
  const first = events[0];
  const candidate = first?.agentId;
  // The candidate must be a valid canonical id (closed-set alphabet). An
  // invalid/non-canonical id on the very first event → unknown, no throw.
  if (!isValidCanonicalAgentId(candidate)) return "unknown";
  // Every event must carry the SAME valid agentId AND the expected runId.
  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i];
    if (ev?.agentId !== candidate) return "unknown";
    if (expectedRunId !== undefined && ev?.runId !== expectedRunId) return "unknown";
  }
  return candidate;
}

/**
 * Fail-closed runId envelope binding (M12-8 activity path SSOT).
 *
 * Strictly stronger than extractCanonicalAgentId's degrade-to-"unknown"
 * behavior: EVERY object event in the snapshot must carry a `runId` string
 * field EXACTLY equal to the requested runId. Missing (undefined/null/empty/
 * non-string), mismatched, or conflicting (mixed runIds within one snapshot)
 * envelope facts THROW — the caller must fail closed BEFORE deriving any
 * structured output (backend/state/terminal/agentId/activity) from the
 * snapshot. Never returns a degraded value.
 *
 * Non-object lines (corrupt primitives such as null/numbers/raw strings)
 * cannot influence state/backend/terminal/activity output — classification
 * skips them — so they are skipped here; they remain inside the raw-snapshot
 * cursor digest, so they are still bound to the frozen-prefix cursor.
 *
 * @param {object[]} events — transcript event array (untrusted)
 * @param {string} runId — the caller-requested runId
 * @throws {Error} when any object event carries a missing or mismatched runId
 */
export function assertEventsBoundToRunId(events, runId) {
  if (!Array.isArray(events)) throw new Error("invalid activity snapshot: events must be an array");
  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i];
    if (ev === null || typeof ev !== "object") continue; // corrupt primitive line — cannot influence output
    if (typeof ev.runId !== "string" || ev.runId.length === 0) {
      throw new Error("runId binding failed: event envelope missing runId");
    }
    if (ev.runId !== runId) {
      throw new Error("runId binding failed: event envelope runId mismatch");
    }
  }
}
