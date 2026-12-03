import { mkdir } from "node:fs/promises";
import { lstatSync, existsSync, readFileSync, realpathSync, statSync, openSync, readSync, closeSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { homedir, tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { JsonlTranscript, TERMINAL_STATES, STATE_CHANGE_REASON, readTranscript, findState, findLatestBound, findFirstBound, findLastEventSeq, projectCorrections, transcriptPathFor, isPersistableOwnerTaskType, parseTags, persistedOwnerTaskType } from "./transcript.js";
import { projectFactFromCwd, identifyProjectFromCwd, productionProjectIo } from "./projectIdentity.js";
import { resolveRunDirForWrite, readFirstProjectFact, resolveTranscriptPath, claimRunIdForWrite, releaseRunIdClaim, claimAgeMs, projectFactForWrite, TranscriptResolutionError, listTranscriptsDeep } from "./projectBuckets.js";
import {
  createWorktree, createReadOnlyClone, removeWorktree, removeWorktreeNoForce, removeReadOnlyClone,
  recycleRunBranch, probeReadOnlyClone, terminalWorktreeVerdict, listWorktreePaths, ISOLATION_ROOT_LINK_CODE,
  LEAD_WORKSPACE_CLONE_NAME_RE, LEAD_WORKSPACE_STORE_DIR, leadWorkspaceCloneRootPath,
  proveCloneLeafIdentity, sameRealPathIdentity,
} from "./isolation.js";
import { checkScorecard } from "./scorecard.js";
import { raiseAlert } from "./alerts.js";
import { writeFrictionLog, frictionLogDirFromRunDir } from "./frictionLog.js";
import { assessRunEvidence } from "./runEvidenceAssessment.js";
import { createSecretRedactor, redactSecretShapes } from "./secretRedaction.js";
import { prepareDeliveryRequest, packageDelivery as defaultPackageDelivery, proveLinkedWorktree, isValidRunId, DeliveryError, gitChildEnv, isCanonicalCommitId } from "./delivery.js";
import { classifyDeliveryError } from "./deliveryErrorClass.js";
import { verifyDelivery as defaultVerifyDelivery, createCallerGate } from "./deliveryVerification.js";
import { loadRoleContract, composeRoleContractWithIdentity, composeDeliveryRoleContract, composeReadOnlyExecutionContract, composeTaskPromptWithDeliveryVerification, roleContractSha256, declaredScopeExpansion, WORKER_DECLARED_SCOPE_EXPANSION } from "./application/roleContract.js";
import { assertNotNestedDispatchContext } from "./nestedDispatchGuard.js";
// TD-377：resume 清理新进程时的保守本机 pid 存活探测（与 stop/settle 同一个
// liveness SSOT；shared 层，core 下向 import 合法）。
import { isPidAlive } from "./application/ownerLiveness.js";
// TD-377 续修：证停面静态接线——动态 import 失败会在核验前抛错、盖掉调用方的
// 原错误；两处探针模块都是 shared/backends 下向依赖，静态 import 合法。
import { verifyProcessExit } from "./application/processStopVerify.js";
import { verifyStopQuiet } from "./backends/serveStopVerify.js";
import { ID_RE, agentAxes } from "./dispatchResolution.js";
import { assessWorkerReadiness, createEnvResolver, readWindowsUserEnv } from "./application/credentialReadiness.js";
import { inheritedEnvNames } from "./envPolicy.js";
import { validateSessionReuseRouting, resolvePriorProviderSessionId, PROVIDER_SESSION_BOUND_EVENT } from "./application/sessionReuse.js";
import { WRITE_INTENT_CORRELATION_STATUS, DONE_MARKERS } from "./runEvent.js";
import { ISOLATION_VIOLATION_REASONS, ISOLATION_PHYSICAL_ERROR_CODES, ISOLATION_DESTINATIONS, ISOLATION_DISPLAY_PATH_MAX_CHARS, isolationDisplayPath } from "./diagnosis.js";
// One definition (diagnosis.js) with a compatibility re-export here; both
// consumers resolve the same binding.
export { ISOLATION_DISPLAY_PATH_MAX_CHARS };
// R11-1: the closed effort set SSOT lives in the registry (its historical
// home since M11-9); the per-dispatch override validators below are hosted
// HERE, with the synthesis site, mirroring the MODEL_OVERRIDE precedent.
// Re-exported so the downward channel (runDispatch.js) hands the CLI/MCP
// boundaries ONE import surface for the whole override SSOT — same hosting
// discipline as MODEL_OVERRIDE_MAX/_WIRE_PATTERN below.
import { REASONING_EFFORTS } from "./registry.js";
export { REASONING_EFFORTS };
import { holdAwake } from "./keepAwake.js";
import { normalizeUsageScope, normalizeFirstRequest } from "./metrics.js";

/**
 * RunManager 持有活跃 run 的生命周期。
 * 显式状态机：pending → submitted → running → {completed|failed|aborted}
 * （timed_out 自 ADR-0030/TD-151 起不再由 wait 路径产生——等待窗到期=通知不杀；
 * 该状态保留在 TERMINAL_STATES/findState/diagnosis 的 legacy 转录读取面。）
 *
 * M0 临时桥接：通过 backend.waitForCompletion 驱动状态转移（而非消费 events 流）。
 * M1 会把 waitForCompletion 替换为消费 AsyncIterable<RunEvent>。
 *
 * 状态转移是代码判定的，绝不依赖 LLM 理解（核心原则）。
 */

// 进程级单例 SIGINT handler：无论创建多少个 RunManager，全局只注册一个 listener。
const activeManagers = new Set();
let sigintHandlerInstalled = false;

export async function gracefulShutdown(reason = STATE_CHANGE_REASON.SIGINT) {
  await Promise.allSettled([...activeManagers].map((m) => m.abortAll(reason)));
}

function installSigintHandler() {
  if (sigintHandlerInstalled) return;
  sigintHandlerInstalled = true;
  process.on("SIGINT", async () => {
    await gracefulShutdown(STATE_CHANGE_REASON.SIGINT);
    process.exit(130);
  });
}

const MAX_PENDING_DELIVERY_WRITE_INTENTS = 256;

// R7-AB: SSOT for the working-directory existence early-refusal shared by the
// two dispatch/execution authorities — RunManager.start (foreground family:
// `run` without --background, `retry`)
// plus RunManager.resume's replay re-spawn branch (R7-C C-5), and dispatchRun
// (background family: `run --background` / MCP run_dispatch). One
// class definition; runDispatch.js imports it DOWNWARD (application→core,
// same direction as its existing ../transcript.js / ../delivery.js imports)
// and re-exports it so its established typed-error import surface stays
// stable. Hosting here is a precedent-conformance choice, not the only legal
// home — the frozen L4 layering SSOT (test/isolation-infra/layering.test.js)
// forbids core→application upward edges (the whitelist is exactly empty), so
// a sibling src/application/ module is not importable from core, but a NEW
// CORE_TOP module would be legal; this file follows the existing typed-error
// precedent (ReadOnlyWorktreeRequiredError below) rather than widening the
// top-level registry.
//
// Defect this closes (2026-08-16, 22 researcher spawn_error runs in runs/):
// Node spawn's classic trap — when the cwd option points at a missing
// directory, the ENOENT is blamed on the EXECUTABLE ("spawn <node.exe>
// ENOENT"). Dispatches without an explicit --cwd inherited the example
// registry's placeholder cwd ("D:/projects/your-project",
// config/agents.json — 本机注册表（模板已随退役）
// which set every template cwd to ".") and failed only at spawn time, with a
// misleading error, after the transcript was already written.
//
// Deliberate deviation from the closed-set no-payload errors: the message
// CARRIES the resolved absolute path and its source. cwd is the Lead's/
// registry's own input, already recorded durably in the transcript
// (run.background_submitted.cwd / run.started.cwd) — never a credential or
// provider payload. The MCP boundary still never echoes it: the run_dispatch
// handler collapses every unrecognized typed error to its fixed dispatch
// error text, so the dynamic message reaches only CLI/local surfaces (stderr),
// where the path is exactly what the operator needs.
export class DispatchCwdNotFoundError extends Error {
  constructor(resolvedPath, source) {
    const fromFlag = source === "flag";
    super(
      `dispatch working directory does not exist: ${resolvedPath} `
      + `(from ${fromFlag ? "the --cwd flag" : "the agent registry entry cwd"}) `
      + "— Node spawn would misreport this as ENOENT on the executable; "
      + `${fromFlag
        ? "point --cwd at an existing directory (or create it first)"
        : "fix the registry entry's cwd (or pass --cwd) to point at an existing directory"}. `
      + "Refused before any side effect (dispatch_cwd_not_found).",
    );
    this.name = "DispatchCwdNotFoundError";
    this.reasonCode = "dispatch_cwd_not_found";
    this.resolvedPath = resolvedPath;
    this.cwdSource = fromFlag ? "flag" : "registry";
  }
}

/**
 * R7-AB: a spawn cwd must be an EXISTING directory. statSync covers both bad
 * faces in one probe: a missing path (throws, → false) and a path that exists
 * but is a plain FILE (isDirectory() === false — spawn would fail on it the
 * same way). Equivalent to existsSync + statSync().isDirectory() without the
 * TOCTOU window between the two calls.
 * @param {string} p
 * @returns {boolean}
 */
function isExistingDirectory(p) {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Resolve the PREDICTED working directory the worker spawn will run in: the
 * explicit cwd argument when it is a non-empty string, else the registry
 * entry's agent.cwd (registry normalization requires that field non-empty, so
 * a null return is defensive only). Resolved via path.resolve — the same
 * semantics Node spawn applies to a relative cwd (resolved against the
 * dispatching process's cwd).
 * @param {object} input
 * @param {string|undefined} input.explicitCwd — the caller-supplied cwd option
 * @param {string|undefined} input.agentCwd — the registry entry's cwd
 * @returns {{path:string, source:"flag"|"registry"}|null}
 */
// TD-198: exported for dispatchRun's background ownership record + runner
// argv — the ONE cwd resolution authority (no second copy anywhere).
export function resolvePredictedDispatchCwd({ explicitCwd, agentCwd }) {
  if (typeof explicitCwd === "string" && explicitCwd.length > 0) {
    return { path: resolve(explicitCwd), source: "flag" };
  }
  if (typeof agentCwd === "string" && agentCwd.length > 0) {
    return { path: resolve(agentCwd), source: "registry" };
  }
  return null;
}

/**
 * R8-2: non-throwing advisory probe over the SAME prediction + existence
 * judgment assertExistingDispatchCwd refuses on. Doctor (src/commands/
 * doctor.js) imports this for its per-worker registry-cwd WARN so the
 * existence judgment stays single-source (assert itself routes through this
 * probe — one judgment path, no third copy of the resolve+statSync
 * semantics). Returns null when no predicted cwd can be formed (defensive —
 * registry normalization requires agent.cwd non-empty), else
 * { path, source, exists } with path/source mirroring the typed error's
 * payload fields.
 * @param {object} input — same shape as resolvePredictedDispatchCwd
 * @returns {{path:string, source:"flag"|"registry", exists:boolean}|null}
 */
export function probePredictedDispatchCwd(input) {
  const predicted = resolvePredictedDispatchCwd(input);
  if (predicted === null) return null;
  return { path: predicted.path, source: predicted.source, exists: isExistingDirectory(predicted.path) };
}

/**
 * R7-AB shared early-refusal: throw the typed DispatchCwdNotFoundError when
 * the predicted working directory is not an existing directory (missing, or
 * exists but is a file). Callers invoke this BEFORE any side effect — for
 * dispatchRun: before the credential preflight, any sessionReuse/lineage slot
 * claim, any transcript write, and the fork; for RunManager.start: before the
 * credential check, runDir/transcript creation, worktree creation, and spawn.
 * @param {object} input — same shape as resolvePredictedDispatchCwd
 * @returns {void}
 */
export function assertExistingDispatchCwd(input) {
  const probed = probePredictedDispatchCwd(input);
  if (probed === null || probed.exists) return;
  throw new DispatchCwdNotFoundError(probed.path, probed.source);
}

// R10-A: per-dispatch model override (--model <modelId> on the CLI, `model` on
// MCP run_dispatch) — the SHAPE SSOT every boundary validates through. A model
// id is deliberately NOT the canonicalAgentId alphabet (real ids are
// heterogeneous across providers: "glm-5.3", "gpt-5.6-sol-xhigh",
// "zhipuai/glm-5.2"), so the contract is the minimal structural set the
// transports require: a non-empty bounded string that does not START with "--"
// and contains no whitespace/control characters. The "--" rule is load-bearing
// for the background path exactly as canonicalAgentId discipline is for ids:
// backgroundRunner's parseSimpleFlags treats any "--"-prefixed argv token as
// the next FLAG, so a "--foo" value would silently split the pair and misparse
// the rest of the runner argv. Hosting here (with the synthesis site below)
// follows the DispatchCwdNotFoundError precedent: runDispatch.js imports this
// downward and re-exports it so the application service keeps one SSOT, and the
// CLI/MCP boundaries validate the same contract with zero drift. The exported
// WIRE pattern lets the MCP zod schema serialize the identical regex into
// tools/list (same re-use pattern as canonicalAgentId's exported pattern).
export const MODEL_OVERRIDE_MAX = 128;
export const MODEL_OVERRIDE_WIRE_PATTERN = "^(?!--)[^\\s\\x00-\\x1f\\x7f]+$";
const MODEL_OVERRIDE_INVALID_TEXT =
  "--model must be a non-empty string of at most " + MODEL_OVERRIDE_MAX + " characters, "
  + "must not start with \"--\", and must contain no whitespace or control characters "
  + "(the background runner treats a \"--\"-prefixed value as the next flag)";

/**
 * R10-A: closed-set structural check for a per-dispatch model override id.
 * @param {unknown} value
 * @returns {boolean}
 */
export function isValidModelOverride(value) {
  if (typeof value !== "string") return false;
  if (value.length === 0 || value.length > MODEL_OVERRIDE_MAX) return false;
  if (value.startsWith("--")) return false;
  if (/[\s\x00-\x1f\x7f]/.test(value)) return false;
  return true;
}

/**
 * R10-A: fail-fast form of isValidModelOverride — fixed safe text, never echoes
 * the supplied value (a malformed id could itself be an injection payload).
 * @param {unknown} value
 * @returns {void}
 */
export function assertValidModelOverride(value) {
  if (!isValidModelOverride(value)) {
    throw new Error("RunManager: invalid model override — " + MODEL_OVERRIDE_INVALID_TEXT);
  }
}

// R11-1: per-dispatch reasoning effort override (--reasoning <effort> on the
// CLI, `reasoning` on MCP run_dispatch) — the SHAPE SSOT every boundary
// validates through. Unlike a model id, an effort is a CLOSED SET (the M11-9
// REASONING_EFFORTS enum, exported by registry.js), so the contract is exact
// membership — no length/charset rules needed, and a non-member value is
// malformed regardless of shape. Hosting follows the MODEL_OVERRIDE precedent
// (with the synthesis site below); runDispatch.js imports this downward and
// re-exports it so the application service / CLI / MCP boundaries validate the
// same set with zero drift. The MCP wire schema serializes the enum from the
// same exported array (z.enum — closed-set on the wire, stricter than a regex).
const REASONING_OVERRIDE_INVALID_TEXT =
  "--reasoning must be one of the supported reasoning effort values "
  + "(minimal/low/medium/high/xhigh/max)";

/**
 * R11-1: closed-set membership check for a per-dispatch reasoning effort
 * override. Case-sensitive by design (the enum is lowercase; anything else is
 * malformed, never "normalized" into a member).
 * @param {unknown} value
 * @returns {boolean}
 */
export function isValidReasoningOverride(value) {
  return typeof value === "string" && REASONING_EFFORTS.includes(value);
}

/**
 * R11-1: fail-fast form of isValidReasoningOverride — fixed safe text, never
 * echoes the supplied value (a malformed effort could itself be an injection
 * payload).
 * @param {unknown} value
 * @returns {void}
 */
export function assertValidReasoningOverride(value) {
  if (!isValidReasoningOverride(value)) {
    throw new Error("RunManager: invalid reasoning override — " + REASONING_OVERRIDE_INVALID_TEXT);
  }
}

// TD-131: certification identity-match SSOT — the ONE rule deciding whether a
// reliability-summary worker record still belongs to the CURRENT registry
// agent (backend/modelId compare whenever the record declares the field —
// undefined = legacy record, dimension skipped; TD-131 adds providerID as a
// compared dimension, but ONLY when BOTH sides declare it, so claude-code-
// shaped agents without model.providerID stay guarded by backend+modelId).
// Agent-side identity is null-normalized (`agent.model?.id ?? null` — never
// undefined-vs-null false mismatches). No agent-registry schema field added.
//
// R23-C (ADR-0026 v2 方向, 2026-08-21): the compared set is now the identity
// QUADRUPLE backend + modelId + providerID (unchanged) + providerKey. Since
// decision 0106 retired the provider channel, the agent side is ALWAYS null;
// Record-side tri-state: undefined = legacy record, dimension skipped;
// explicit null = observed-no-provider — matches every current lane; a
// non-null record key (a pre-0106 certified provider wiring) matches nothing
// — re-certification is the only path across it (same lesson as TD-131's
// backend/model).
//
// Hosting: HERE (core), imported DOWNWARD by src/application/registryInventory.js
// (the display path's former private copy, same direction discipline as the
// R10-A/R11-1 override validators runDispatch.js consumes) — the P1-1 gate
// below and the inventory projection must share ONE judgment, not two. A
// separate src/application module would be an application-bucket file and
// core→application is an upward edge (frozen empty whitelist, TD-122), so the
// R7-AB hosting precedent applies: core hosts, application imports down.
/**
 * 0045 R5（W4a）：认证记录选择器——车道键台账（lane-v1，键=记录自带事实指纹）
 * 与席位键 legacy 台账双空间。席位键精确命中优先（manualOverride 等坐记录上）；
 * 未命中按 matchedCertRecord 事实匹配扫描（车道键记录的键是指纹字符串，席位名
 * 查不到——按事实找）。事实语义/tri-state 跳过规则与门完全一致（同一函数）。
 */
export function selectCertRecord(summary, agent, agentId) {
  const workers = summary?.workers ?? {};
  const seatKeyed = workers[agentId ?? agent?.id];
  if (seatKeyed !== undefined) return seatKeyed;
  // 事实扫描回退仅对车道键台账（lane-v1）生效：席位键台账的键缺席=真无记录
  // （不得向同轴兄弟席位借记录——ADR-0032 三态"undeterminable"塌缩回归）。
  if (summary?.ledgerKeySpace !== "lane-v1") return undefined;
  // 元数据槽（__ 前缀，如 __ledgerKeySpace）不进事实扫描——字符串会过全跳过
  // 检查被误"匹配"（窗口门 3 实测）。
  const byFacts = Object.entries(workers)
    .filter(([k]) => !k.startsWith("__"))
    .map(([, v]) => v)
    .find((cand) => matchedCertRecord(agent, cand) !== null);
  return byFacts ?? undefined;
}

export function matchedCertRecord(agent, record) {
  if (!record) return null;
  if (record.backend !== undefined && record.backend !== agent.backend) return null;
  const modelId = agent.model?.id ?? null;
  if (record.modelId !== undefined && record.modelId !== modelId) return null;
  const providerID = agent.model?.providerID ?? null;
  if (providerID !== null && record.providerID !== undefined && record.providerID !== providerID) return null;
  // 决定 0106：providerKey 维恒为 null（当前侧）。记录侧仍可是字符串或 null——
  // 带 non-null providerKey 的旧认证不再匹配任何车道（预期行为）。
  if (record.providerKey !== undefined && record.providerKey !== null) return null;
  return record;
}

// Round 4 Bundle B: thrown when a readOnly run's FORCED worktree isolation
// cannot be established (worktree creation failed). Read-only runs refuse the
// legacy degrade-to-source-cwd fallback (runManager.js :524-534) exactly like
// delivery runs (:525-531 precedent): the declaration promises forced
// isolation, and a fallback would silently void both the isolation and the
// observation authority. Fixed closed-set message — no path, argv, or
// operational detail is echoed. Carries the closed-set reason code
// `read_only_worktree_required` for callers/tests.
export class ReadOnlyWorktreeRequiredError extends Error {
  constructor() {
    super(
      "readOnly mode requires an isolated worktree, but worktree creation failed "
      + "(read_only_worktree_required); refusing the source-checkout fallback",
    );
    this.name = "ReadOnlyWorktreeRequiredError";
    this.reasonCode = "read_only_worktree_required";
  }
}

function isConfirmableToolCallId(value) {
  return typeof value === "string"
    && value.trim().length > 0
    && value !== "unknown";
}

// R10-C C-3: when a per-dispatch model override is active and the backend
// refuses the (synthesized) policy, the operator sees a registry-shape error
// for a dispatch they made with --model — the two facts never connect in the
// message (a backend's model-shape text or effort/model pairing both read as
// pure registry complaints). Append ONE bounded sentence naming
// the override whenever it is in play. The verdict itself is untouched: same
// throw, same backend decision, only the message gains the hint (fixed text —
// never echoes the supplied model id).
//
// R11-1: the wrapper now takes BOTH per-dispatch overrides
// ({modelOverride, reasoningOverride}) and names exactly the flag(s) in play —
// three fixed shapes (model-only / reasoning-only / both). When BOTH are
// active, one combined sentence names both flags; a backend that refuses the
// synthesized policy under either override must point the operator at the
// right flag(s), never at a phantom registry complaint. Values are never
// echoed (same :263-264 discipline as R10-C C-3).
const MODEL_OVERRIDE_POLICY_HINT =
  "（当前派发带 --model 覆盖；该 backend 的 model 声明形状与覆盖不兼容）";
const REASONING_OVERRIDE_POLICY_HINT =
  "（当前派发带 --reasoning 覆盖；该 backend 的 reasoning 声明形状与覆盖不兼容）";
const BOTH_OVERRIDES_POLICY_HINT =
  "（当前派发带 --model/--reasoning 覆盖；该 backend 的 model/reasoning 声明形状与覆盖不兼容）";
function validateAgentPolicyWithOverrideHint(backend, agent, { modelOverride, reasoningOverride } = {}) {
  const modelActive = modelOverride !== null && modelOverride !== undefined;
  const reasoningActive = reasoningOverride !== null && reasoningOverride !== undefined;
  try {
    backend.validateAgentPolicy(agent);
  } catch (error) {
    if (modelActive && reasoningActive) {
      error.message += BOTH_OVERRIDES_POLICY_HINT;
    } else if (modelActive) {
      error.message += MODEL_OVERRIDE_POLICY_HINT;
    } else if (reasoningActive) {
      error.message += REASONING_OVERRIDE_POLICY_HINT;
    }
    throw error;
  }
}

function isPathInside(base, target) {
  const rel = relative(base, target);
  return rel === ""
    || (
      rel !== ".."
      && !rel.startsWith(`..${sep}`)
      && !isAbsolute(rel)
    );
}

// M12-14: win32-only MSYS (Git-Bash) drive-path normalization. A Claude worker
// running under Git-Bash reports the in-worktree target in MSYS form
// ("/d/proj/.../src/a.js" for "D:\proj\...\src\a.js"). Without normalization,
// win32 resolve() treats that as a rooted path on the worktree's drive
// ("<drive>:\d\...") — always outside the worktree — falsely terminalizing an
// honest in-worktree write as workdir_escape. Normalize ONLY the anchored
// absolute drive pattern ("/d/..." or exactly "/d") to the equivalent
// drive-root path BEFORE lexical containment. Arbitrary slash paths ("/tmp",
// "//share", relative paths) are never rewritten, and off win32 the input
// passes through unchanged.
const MSYS_DRIVE_PATH_RE = /^\/([A-Za-z])(?:\/|$)/;

function normalizeMsysDrivePath(rawPath) {
  if (process.platform !== "win32" || typeof rawPath !== "string") return rawPath;
  const match = MSYS_DRIVE_PATH_RE.exec(rawPath);
  if (!match) return rawPath;
  return `${match[1].toUpperCase()}:/${rawPath.slice(match[0].length)}`;
}

// M12-14: containment verdicts — the reason suffixes of ISOLATION_VIOLATION_REASONS.
// "inside" passes; "lexical_outside" is a confirmed lexical escape (or an
// unusable/blank path, which cannot be contained); "physical_outside" is a
// confirmed physical escape (junction/link resolves outside); "physical_unresolved"
// means the physical location could not be proven (fail closed without
// claiming outside).
function resolveLexicallyContainedWrite(rawPath, effectiveCwd) {
  if (typeof rawPath !== "string" || rawPath.trim().length === 0) return false;
  if (typeof effectiveCwd !== "string" || effectiveCwd.trim().length === 0) return false;
  const candidate = normalizeMsysDrivePath(rawPath);
  const base = resolve(effectiveCwd);
  const target = resolve(base, candidate);
  return isPathInside(base, target) ? { base, target } : false;
}

// A physical_unresolved verdict is only reachable when the lexical check held,
// so the workspace-relative form of the reported target ("/"-separated) rides
// along on every unresolved verdict for the durable fact; the target BEING the
// worktree root carries no path. TD-336: without it an unresolved failure used
// to be persisted without any pointer to which reported write stayed unproven.
// TD-372 (review fix): `unresolvedAt` records WHICH step of the classification
// failed (base = the worktree root's realpath, target = the reported target,
// ancestor = an ancestor of a missing target). It is an INTERNAL field used by
// the file_written relaxation predicate only and is never persisted on the
// durable event.
const ISOLATION_UNRESOLVED_STAGES = Object.freeze(["base", "target", "ancestor"]);

function physicalUnresolved({ base, target }, errorCode, unresolvedAt) {
  const rel = relative(base, target);
  return {
    verdict: "physical_unresolved",
    errorCode,
    ...(ISOLATION_UNRESOLVED_STAGES.includes(unresolvedAt) ? { unresolvedAt } : {}),
    ...(rel !== "" ? { path: rel.split(sep).join("/") } : {}),
  };
}

// TD-399: a physical_outside observation carries the raw path its LAST realpath
// call actually resolved — the target itself, or (for a not-yet-created intent
// target) the nearest existing ancestor — plus the workspace-relative reported
// target. The landing is persisted on a confirmed violation so the next
// misjudgment is diagnosable; the relative path feeds the state-free recheck
// fact when a redo later lands inside.
function physicalContainmentOutcome(lexical, physicalBase, physicalTarget) {
  if (isPathInside(physicalBase, physicalTarget)) return { verdict: "inside" };
  const rel = relative(lexical.base, lexical.target);
  return {
    verdict: "physical_outside",
    physicalLanding: physicalTarget,
    ...(rel !== "" ? { path: rel.split(sep).join("/") } : {}),
  };
}

// file_written is post-write evidence, so inability to prove the target's
// physical location fails closed for delivery runs (physical_unresolved).
function classifyReportedWriteContainmentOnce(rawPath, effectiveCwd, { realpath }) {
  const lexical = resolveLexicallyContainedWrite(rawPath, effectiveCwd);
  if (!lexical) return { verdict: "lexical_outside" };
  let physicalBase;
  try {
    // A junction/symlink inside the worktree may resolve to an outside target.
    // Keep the root failure distinct from a target failure (TD-372 review fix):
    // only "root resolved, target ENOENT" can ever qualify for the relaxation.
    physicalBase = realpath(lexical.base);
  } catch (error) {
    return physicalUnresolved(lexical, error?.code, "base");
  }
  try {
    const physicalTarget = realpath(lexical.target);
    return physicalContainmentOutcome(lexical, physicalBase, physicalTarget);
  } catch (error) {
    return physicalUnresolved(lexical, error?.code, "target");
  }
}

function classifyReportedWriteIntentContainmentOnce(rawPath, effectiveCwd, { realpath, lstat }) {
  const lexical = resolveLexicallyContainedWrite(rawPath, effectiveCwd);
  if (!lexical) return { verdict: "lexical_outside" };
  let physicalBase;
  try {
    physicalBase = realpath(lexical.base);
  } catch (error) {
    return physicalUnresolved(lexical, error?.code, "base");
  }
  try {
    // lstat distinguishes a genuinely missing target from a dangling link.
    // Only a genuine ENOENT may use nearest-existing-ancestor validation.
    lstat(lexical.target);
  } catch (error) {
    if (error?.code !== "ENOENT") {
      return physicalUnresolved(lexical, error?.code, "target");
    }
    let ancestor = dirname(lexical.target);
    while (true) {
      try {
        const physicalAncestor = realpath(ancestor);
        return physicalContainmentOutcome(lexical, physicalBase, physicalAncestor);
      } catch (ancestorError) {
        // An ENOENT while climbing is the normal "not created yet" shape, not
        // a failed call: keep climbing. Any other code fails closed.
        if (ancestorError?.code !== "ENOENT") {
          return physicalUnresolved(lexical, ancestorError?.code, "ancestor");
        }
        const parent = dirname(ancestor);
        // Every ancestor reported ENOENT up to the filesystem root: still
        // unprovable. The last observed failure is the recorded code.
        if (parent === ancestor) return physicalUnresolved(lexical, "ENOENT", "ancestor");
        ancestor = parent;
      }
    }
  }
  try {
    const physicalTarget = realpath(lexical.target);
    return physicalContainmentOutcome(lexical, physicalBase, physicalTarget);
  } catch (error) {
    // Existing but unresolvable targets (for example dangling links) fail
    // closed; ancestor walking is reserved for lstat ENOENT above.
    return physicalUnresolved(lexical, error?.code, "target");
  }
}

// TD-336: a physical_unresolved verdict means the physical location could not
// be PROVEN, not that it is outside — and Windows has repeatedly produced
// transient failure shapes outside any code whitelist (run_20261105150050472aqb094:
// a just-written in-worktree target failed once with an unlisted code and the
// run died on it). So no code is classified as final from a single observation:
// every physical_unresolved — any code, or none at all — re-runs the WHOLE
// classification after the waits below (a redo sees the replacement window
// closed and uses the existing nearest-existing-ancestor branch).
//
// TD-399: a physical_outside verdict is rechecked the same way. In
// run_20261130132539999906dvi an in-worktree target was observed outside once
// while a later realpath resolved it normally; a genuine junction/symlink escape
// persists through every redo (at most ~0.4 s), so waiting does not weaken the
// gate. Any redo that lands inside passes; a persistent outside is confirmed
// with the landing its LAST outside observation resolved. Once any observation
// proved outside, a later ENOENT/unresolved redo never downgrades it (that
// shape would qualify for the TD-372 relaxation). lexical_outside is never
// retried: a lexical escape is not transient.
const PHYSICAL_RETRY_DELAYS_MS = Object.freeze([25, 100, 250]);
const RETRYABLE_PHYSICAL_VERDICTS = Object.freeze(["physical_unresolved", "physical_outside"]);

// The errorCode FIELD only ever carries a closed-set member; a missing or
// unexpected code is "other". The raw code itself can still surface on the
// durable fact as the shape-bounded observedErrorCode (below) — but only when
// it was normalized to "other".
function normalizeIsolationPhysicalErrorCode(code) {
  return typeof code === "string" && ISOLATION_PHYSICAL_ERROR_CODES.includes(code) ? code : "other";
}

// TD-336: the raw last-failure code rides on an unresolved verdict ONLY as a
// bounded wire-safe token (letters/digits/underscore, ≤32 chars) AND when the
// closed set reduced it to "other" — codes inside the closed set never repeat
// themselves as the observed value.
const OBSERVED_FS_ERROR_CODE_RE = /^[A-Z][A-Z0-9_]{0,31}$/;

function sleepMs(ms) {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

function physicalOutsideResult(outcome) {
  return {
    verdict: "physical_outside",
    ...(typeof outcome.physicalLanding === "string"
      ? { physicalLanding: outcome.physicalLanding }
      : {}),
  };
}

async function classifyWithPhysicalRetry(classifyOnce, sleep, onRecheckPassed) {
  let outcome = classifyOnce();
  let retries = 0;
  const first = RETRYABLE_PHYSICAL_VERDICTS.includes(outcome.verdict) ? outcome : null;
  // TD-399 review fix: once ANY observation proved the target physically outside,
  // a later ENOENT/physical_unresolved redo must never erase that proof — the
  // unresolved shape would qualify for the TD-372 "written then deleted"
  // relaxation and let a write that was observed outside through. Keep the LAST
  // outside observation so the confirmed verdict still names its landing.
  let lastOutside = outcome.verdict === "physical_outside" ? outcome : null;
  while (RETRYABLE_PHYSICAL_VERDICTS.includes(outcome.verdict)
    && retries < PHYSICAL_RETRY_DELAYS_MS.length) {
    await sleep(PHYSICAL_RETRY_DELAYS_MS[retries]);
    retries += 1;
    outcome = classifyOnce();
    if (outcome.verdict === "physical_outside") lastOutside = outcome;
  }
  if (outcome.verdict === "inside") {
    // TD-399: a redo that turned a transient outside/unresolved observation
    // into "inside" leaves a state-free fact (first verdict, reported relative
    // path, redo count). Advisory only: a failing observer never changes the
    // containment verdict.
    if (retries > 0 && first !== null && typeof onRecheckPassed === "function") {
      try {
        await onRecheckPassed({
          firstVerdict: first.verdict,
          retries,
          ...(typeof first.path === "string" ? { path: first.path } : {}),
        });
      } catch { /* advisory fact — never fail the containment decision */ }
    }
    return { verdict: "inside" };
  }
  if (outcome.verdict === "physical_outside") return physicalOutsideResult(outcome);
  if (outcome.verdict !== "physical_unresolved") return { verdict: outcome.verdict };
  // A redo may fail after an outside observation (target removed, transient
  // ENOENT); that failure cannot downgrade the observed escape.
  if (lastOutside !== null) return physicalOutsideResult(lastOutside);
  // Retries only bought time: once they are exhausted the verdict is unchanged
  // (fail closed) and the last observed failure is recorded — the closed-set
  // code, the workspace-relative path of the reported target (absent when the
  // target IS the worktree root) and, only when the code was reduced to
  // "other", the well-formed raw code.
  const errorCode = normalizeIsolationPhysicalErrorCode(outcome.errorCode);
  return {
    verdict: outcome.verdict,
    errorCode,
    ...(outcome.path !== undefined ? { path: outcome.path } : {}),
    ...(ISOLATION_UNRESOLVED_STAGES.includes(outcome.unresolvedAt)
      ? { unresolvedAt: outcome.unresolvedAt }
      : {}),
    ...(errorCode === "other"
      && typeof outcome.errorCode === "string"
      && OBSERVED_FS_ERROR_CODE_RE.test(outcome.errorCode)
      ? { observedErrorCode: outcome.errorCode }
      : {}),
  };
}

/**
 * Containment verdict for post-write evidence.
 * @param {string} rawPath reported write path
 * @param {string} effectiveCwd authorized workspace
 * @param {{realpath?: Function, lstat?: Function, sleep?: Function,
 *   onRecheckPassed?: Function}} [deps]
 *   lstat is accepted for signature parity with the intent classifier below;
 *   a post-write verdict resolves the reported target only. `onRecheckPassed`
 *   is the advisory observer for a redo-assisted inside verdict (TD-399).
 * @returns {Promise<{verdict: string, errorCode?: string, path?: string,
 *   observedErrorCode?: string, unresolvedAt?: string, physicalLanding?: string}>}
 *   verdict ∈ inside | lexical_outside | physical_outside | physical_unresolved.
 *   On physical_outside: physicalLanding — the raw path its LAST OUTSIDE
 *   observation resolved (the target, or the nearest existing ancestor for an
 *   intent target that does not exist yet); a later ENOENT redo cannot downgrade
 *   that verdict. On physical_unresolved: errorCode (a
 *   closed-set ISOLATION_PHYSICAL_ERROR_CODES member), path (the
 *   workspace-relative "/"-separated target; absent when the target IS the
 *   worktree root), — only when errorCode reduced to "other" — the well-formed
 *   raw last-failure code as observedErrorCode, and the INTERNAL unresolvedAt
 *   stage (base | target | ancestor; never persisted).
 */
export async function classifyReportedWriteContainment(
  rawPath,
  effectiveCwd,
  {
    realpath = realpathSync.native,
    lstat = lstatSync,
    sleep = sleepMs,
    onRecheckPassed = null,
  } = {},
) {
  return classifyWithPhysicalRetry(
    () => classifyReportedWriteContainmentOnce(rawPath, effectiveCwd, { realpath, lstat }),
    sleep,
    onRecheckPassed,
  );
}

/**
 * Containment verdict for a reported write intent, with the same retry contract
 * and physical_unresolved result shape as classifyReportedWriteContainment above.
 * @param {string} rawPath reported intent path
 * @param {string} effectiveCwd authorized workspace
 * @param {{realpath?: Function, lstat?: Function, sleep?: Function,
 *   onRecheckPassed?: Function}} [deps]
 * @returns {Promise<{verdict: string, errorCode?: string, path?: string,
 *   observedErrorCode?: string, physicalLanding?: string}>}
 */
export async function classifyReportedWriteIntentContainment(
  rawPath,
  effectiveCwd,
  {
    realpath = realpathSync.native,
    lstat = lstatSync,
    sleep = sleepMs,
    onRecheckPassed = null,
  } = {},
) {
  return classifyWithPhysicalRetry(
    () => classifyReportedWriteIntentContainmentOnce(rawPath, effectiveCwd, { realpath, lstat }),
    sleep,
    onRecheckPassed,
  );
}

// ===== TD-373: destination of a confirmed-outside write ==========================
//
// Owner-approved (2026-11-25) redacted path recording for *_lexical_outside /
// *_physical_outside isolation facts. The destination classification is purely
// advisory: it NEVER changes the containment verdict, and any failure (git
// unreadable, realpath failure, malformed root) collapses to "other" instead of
// throwing on the violation path.
//
// Roots: main checkout + other worktrees of the same repository (git worktree
// list --porcelain, first entry = main checkout; the run's own worktree is not
// a root), os.tmpdir(), os.homedir(). Matching is segment-boundary based and
// case-insensitive on win32; when several roots match, the deepest one wins
// (so <main>/.wao-worktrees/<id> is other_worktree, and a temp directory under
// the user profile is temp).

function _samePathFold(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const identity = (value) => {
    const lexical = resolve(value);
    try {
      return realpathSync.native(lexical);
    } catch {
      return lexical;
    }
  };
  const left = identity(a);
  const right = identity(b);
  return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function _isPathAtOrUnder(candidate, root) {
  if (typeof candidate !== "string" || typeof root !== "string") return false;
  const rel = relative(resolve(root), resolve(candidate));
  return rel === ""
    || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function _pathDepth(root) {
  const normalized = resolve(root);
  return process.platform === "win32" ? normalized.toLowerCase().length : normalized.length;
}

/**
 * Read the destination roots for one run worktree. Each root source is read
 * independently: an unreadable source is skipped (never fatal). The run's own
 * worktree is excluded. The classify-level `rootsFn` seam is authoritative and
 * its failure collapses the whole determination to "other"; a failing
 * `listWorktreesFn` here only skips the git root family.
 *
 * @param {string} effectiveCwd — the run's worktree
 * @param {{listWorktreesFn?: Function, tmpdirFn?: Function, homedirFn?: Function}} [deps]
 * @returns {{kind: string, path: string}[]}
 */
export function readIsolationDestinationRoots(effectiveCwd, deps = {}) {
  const listWorktreesFn = deps.listWorktreesFn ?? listWorktreePaths;
  const tmpdirFn = deps.tmpdirFn ?? tmpdir;
  const homedirFn = deps.homedirFn ?? homedir;
  const roots = [];
  const ownWorktree = typeof effectiveCwd === "string" && effectiveCwd.length > 0
    ? resolve(effectiveCwd) : null;

  // Main checkout + other worktrees. A git read failure skips this whole root
  // family; temp/home are still usable.
  try {
    const worktreePaths = listWorktreesFn(ownWorktree ?? effectiveCwd);
    if (Array.isArray(worktreePaths)) {
      worktreePaths.forEach((worktreePath, index) => {
        if (typeof worktreePath !== "string" || worktreePath.length === 0) return;
        if (ownWorktree !== null && _samePathFold(worktreePath, ownWorktree)) return;
        roots.push({ kind: index === 0 ? "main_checkout" : "other_worktree", path: worktreePath });
      });
    }
  } catch { /* git roots unreadable → skip */ }

  for (const [kind, reader] of [["temp", tmpdirFn], ["home", homedirFn]]) {
    try {
      const root = reader();
      if (typeof root === "string" && root.length > 0) roots.push({ kind, path: root });
    } catch { /* this root is unreadable → skip */ }
  }
  return roots;
}

/**
 * Classify the closed-set destination of an outside landing path.
 *
 * @param {object} input
 * @param {string} input.landingPath — lexical resolve() result (physical=false)
 *   or the physical landing (physical=true)
 * @param {boolean} [input.physical=false] — compare against realpath()'d roots
 * @param {string} input.effectiveCwd — the run's worktree
 * @param {object} [input.deps] — test seams (listWorktreesFn/tmpdirFn/homedirFn/
 *   realpathFn)
 * @returns {"main_checkout"|"other_worktree"|"temp"|"home"|"other"}
 */
export function classifyIsolationDestination({
  landingPath,
  physical = false,
  effectiveCwd,
  deps = {},
} = {}) {
  try {
    if (typeof landingPath !== "string" || landingPath.trim().length === 0) return "other";
    const realpathFn = deps.realpathFn ?? realpathSync.native;
    const landing = resolve(landingPath);
    // A directly injected roots reader is authoritative: if it throws, the
    // whole destination determination fails closed to "other". The production
    // reader (readIsolationDestinationRoots) already skips individual
    // unreadable root sources itself.
    const roots = typeof deps.rootsFn === "function"
      ? deps.rootsFn(effectiveCwd)
      : readIsolationDestinationRoots(effectiveCwd, deps);
    let best = null;
    for (const root of roots) {
      let rootPath;
      try {
        rootPath = physical ? realpathFn(root.path) : resolve(root.path);
      } catch {
        continue; // unreadable root → skipped
      }
      if (typeof rootPath !== "string" || rootPath.length === 0) continue;
      if (!_isPathAtOrUnder(landing, rootPath)) continue;
      const depth = _pathDepth(rootPath);
      if (best === null || depth > best.depth) best = { kind: root.kind, depth };
    }
    return best?.kind ?? "other";
  } catch {
    return "other";
  }
}

function _lexicalIsolationLanding(rawPath, effectiveCwd) {
  if (typeof rawPath !== "string" || rawPath.trim().length === 0) return null;
  if (typeof effectiveCwd !== "string" || effectiveCwd.trim().length === 0) return null;
  const base = resolve(effectiveCwd);
  return resolve(base, normalizeMsysDrivePath(rawPath));
}

// "Deepest existing prefix" realpath + the still-missing suffix (Owner's TD-373
// rule for a physical resolvedPath). Any failure returns null (field omitted).
function _physicalIsolationLanding(target, { realpath = realpathSync.native, lstat = lstatSync } = {}) {
  if (typeof target !== "string" || target.length === 0) return null;
  const resolvedTarget = resolve(target);
  let ancestor = resolvedTarget;
  while (true) {
    try {
      lstat(ancestor);
    } catch (error) {
      if (error?.code !== "ENOENT") return null;
      const parent = dirname(ancestor);
      if (parent === ancestor) return null;
      ancestor = parent;
      continue;
    }
    try {
      const physicalAncestor = realpath(ancestor);
      const suffix = relative(ancestor, resolvedTarget);
      return suffix === "" ? physicalAncestor : join(physicalAncestor, suffix);
    } catch {
      return null;
    }
  }
}

// TD-373 escapedAt: walk from the worktree root through the reported target;
// the first existing prefix whose realpath lands outside the worktree names the
// level, as a "/"-separated worktree-relative path. Best effort: null when it
// cannot be computed (missing prefix, dangling link, realpath failure).
function _physicalIsolationEscapedAt(target, effectiveCwd, {
  realpath = realpathSync.native,
  lstat = lstatSync,
} = {}) {
  try {
    const base = resolve(effectiveCwd);
    const physicalBase = realpath(base);
    const resolvedTarget = resolve(target);
    const rel = relative(base, resolvedTarget);
    if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
    const segments = rel.split(sep);
    let current = base;
    for (let index = 0; index < segments.length; index += 1) {
      current = join(current, segments[index]);
      try {
        lstat(current);
      } catch {
        return null;
      }
      let physical;
      try {
        physical = realpath(current);
      } catch {
        return null;
      }
      if (!isPathInside(physicalBase, physical)) {
        return segments.slice(0, index + 1).join("/");
      }
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Build the TD-373 additive fields for one confirmed-outside violation.
 * Never throws: any classification/redaction failure degrades to destination
 * "other" and omits the optional path fields. `reported`/`resolved` are NOT
 * persisted here — the caller re-redacts defensively before the append.
 *
 * @param {object} input
 * @param {string} input.rawPath — the worker-reported path (unredacted)
 * @param {string} input.verdict — lexical_outside | physical_outside
 * @param {string} input.effectiveCwd
 * @param {Function} input.redact — this._redact
 * @param {string} [input.physicalLanding] — TD-399: the raw path the classifier's
 *   LAST realpath call resolved (physical_outside only)
 * @param {Function} input.rootsFn — destination roots reader (Run seam)
 * @returns {{destination:string, reportedPath?:string, resolvedPath?:string,
 *   physicalLanding?:string, escapedAt?:string}}
 */
export function describeIsolationOutsideWrite({
  rawPath,
  verdict,
  effectiveCwd,
  redact,
  physicalLanding,
  rootsFn = readIsolationDestinationRoots,
} = {}) {
  try {
    if (typeof redact !== "function") return { destination: "other" };
    const homeDir = homedir();
    const lexicalLanding = _lexicalIsolationLanding(rawPath, effectiveCwd);
    const physical = verdict === "physical_outside";
    const resolvedLanding = physical
      ? _physicalIsolationLanding(lexicalLanding)
      : lexicalLanding;
    const firstRedacted = typeof rawPath === "string"
      ? redactSecretShapes(redact(rawPath))
      : null;
    // TD-336 layer 1: resolve()/normalization can stitch a secret literal back
    // together. If the raw report changed under the first redaction, do not
    // persist the normalized landing.
    const resolvedWithheld = typeof rawPath === "string" && firstRedacted !== rawPath;
    const destination = classifyIsolationDestination({
      landingPath: physical ? resolvedLanding : lexicalLanding,
      physical,
      effectiveCwd,
      deps: { rootsFn },
    });
    const reportedPath = isolationDisplayPath(rawPath, redact, homeDir);
    const resolvedPath = resolvedWithheld || resolvedLanding === null
      ? null
      : isolationDisplayPath(resolvedLanding, redact, homeDir);
    const escapedAt = physical && !resolvedWithheld && typeof lexicalLanding === "string"
      ? _physicalIsolationEscapedAt(lexicalLanding, effectiveCwd)
      : null;
    // TD-399: the classifier's final physical landing — never a fresh realpath
    // here, or a transient window that closed after the verdict would erase the
    // evidence. Same display/redaction pipeline as resolvedPath, same TD-336
    // layer-1 withholding rule.
    const physicalLandingDisplay = physical
      && !resolvedWithheld
      && typeof physicalLanding === "string"
      ? isolationDisplayPath(physicalLanding, redact, homeDir)
      : null;
    return {
      destination,
      ...(typeof reportedPath === "string" && reportedPath.length > 0 ? { reportedPath } : {}),
      ...(typeof resolvedPath === "string" && resolvedPath.length > 0 ? { resolvedPath } : {}),
      ...(typeof physicalLandingDisplay === "string" && physicalLandingDisplay.length > 0
        ? { physicalLanding: physicalLandingDisplay }
        : {}),
      ...(physical
        && typeof escapedAt === "string"
        && escapedAt.length > 0
        ? { escapedAt: isolationDisplayPath(escapedAt, redact, homeDir) }
        : {}),
    };
  } catch {
    return { destination: "other" };
  }
}

// ===== TD-372 review fix: qualification for the file_written relaxation =========
//
// The relaxation is only for ONE provable ordinary file write: the file_written
// report must be byte-identical to the intent's raw report, the ENOENT must come
// from the target (not the worktree root), and the path must not be a Win32
// device/ADS/trailing-dot/trailing-space shape. Prefixes and redaction markers
// disable it too (DeepSeek redacts the whole event before enqueueing it, so the
// classified path may no longer be the real one).
const WIN32_RESERVED_DEVICE_RE =
  /^(?:CON|PRN|AUX|NUL|COM[0-9\u00B9\u00B2\u00B3]|LPT[0-9\u00B9\u00B2\u00B3]|CONIN\$|CONOUT\$)$/i;

function _hasUnsupportedPrefix(rawPath) {
  return /^(?:[\\/]{2})/.test(rawPath);
}

// All platforms: `..` is resolved by the WRITER, and POSIX writers (Git Bash
// and friends) apply physical semantics — `j/../x` walks through the junction
// first and then `..`. The lexical containment check cannot see that, so any
// `..` segment disqualifies the TD-372 relaxation. `.` remains exempt.
function _hasParentTraversalSegment(rawPath) {
  return typeof rawPath === "string"
    && rawPath.split(/[\\/]+/).some((segment) => segment === "..");
}

/**
 * True when every reported segment is a canonical Win32 segment. Only called on
 * win32. A drive prefix (`X:`) is not a segment; `.`/`..` are the only allowed
 * special segments. Any other segment with a trailing dot/space, a colon (ADS),
 * or a reserved device base name disqualifies.
 * @param {string} rawPath
 * @returns {boolean}
 */
export function hasNonCanonicalWindowsSegment(rawPath) {
  if (typeof rawPath !== "string") return true;
  const withoutDrive = rawPath.replace(/^[A-Za-z]:/, "");
  for (const segment of withoutDrive.split(/[\\/]+/)) {
    if (segment.length === 0 || segment === "." || segment === "..") continue;
    if (segment.replace(/[ .]+$/, "") !== segment) return true;
    if (segment.includes(":")) return true;
    const baseName = segment.split(".")[0].replace(/[ .]+$/, "");
    if (WIN32_RESERVED_DEVICE_RE.test(baseName)) return true;
  }
  return false;
}

/**
 * The complete TD-372 relaxation predicate (pure; exported for tests). The
 * caller separately requires a confirmable toolCallId and the map entry (which
 * is consumed before this is called).
 * @param {object} input
 * @param {string} input.verdict
 * @param {string} input.errorCode
 * @param {string} [input.unresolvedAt]
 * @param {string} input.intentPath — the write_intent's raw reported path
 * @param {string} input.fileWrittenPath — the file_written's raw reported path
 * @returns {boolean}
 */
export function isTd372RelaxableConfirmation({
  verdict,
  errorCode,
  unresolvedAt,
  intentPath,
  fileWrittenPath,
} = {}) {
  if (verdict !== "physical_unresolved" || errorCode !== "ENOENT") return false;
  if (unresolvedAt !== "target") return false;
  if (typeof intentPath !== "string" || typeof fileWrittenPath !== "string") return false;
  if (intentPath !== fileWrittenPath) return false;
  if (_hasParentTraversalSegment(fileWrittenPath)) return false;
  if (fileWrittenPath.includes("[REDACTED")) return false;
  if (_hasUnsupportedPrefix(fileWrittenPath)) return false;
  if (process.platform === "win32" && hasNonCanonicalWindowsSegment(fileWrittenPath)) return false;
  return true;
}


// TD-377：resume 的原子认领在被拒时的具名冲突错误。reason 是冻结闭集：
//   - observed_seq_changed：读与认领之间转录长过（别的写入者先落事件）；
//   - terminal：认领时发现已有终态（first_terminal_wins）；
//   - rerun_rejected：spawn 成功、写 run.rerun 时发现终态已被别人认领
//     （典型是 stop 照旧 pid 认领了 aborted）。
// 三者都不是"resume 失败"：调用方据此区分"没起进程"与"起了又收掉"，且都不写
// run.error（拒绝审计由 transitionState 照常落盘）。
export const RESUME_CLAIM_CONFLICT_REASONS = Object.freeze([
  "observed_seq_changed",
  "terminal",
  "rerun_rejected",
]);

export class ResumeClaimConflictError extends Error {
  /**
   * @param {"observed_seq_changed"|"terminal"|"rerun_rejected"} reason
   * @param {{runId?: string}} [detail]
   */
  constructor(reason, detail = {}) {
    if (!RESUME_CLAIM_CONFLICT_REASONS.includes(reason)) {
      throw new Error(`ResumeClaimConflictError: unknown reason ${JSON.stringify(reason)}`);
    }
    super(`resume claim conflict (${reason})`);
    this.name = "ResumeClaimConflictError";
    this.reason = reason;
    if (typeof detail.runId === "string" && detail.runId.length > 0) this.runId = detail.runId;
  }
}

// TD-377: pid of a freshly spawned resume handle — proc_<pid> placeholder id
// first (process backends), then hostPid (provider-native id + local process).
// Anything else (serve session) has no local pid: abort can be sent but exit
// cannot be verified.
function _resumeSpawnPid(newResult) {
  const sessionId = newResult?.backendSessionId;
  if (typeof sessionId === "string") {
    const match = /^proc_(\d+)$/.exec(sessionId);
    if (match) {
      const pid = Number(match[1]);
      if (Number.isInteger(pid) && pid > 0) return pid;
    }
  }
  if (Number.isInteger(newResult?.hostPid) && newResult.hostPid > 0) return newResult.hostPid;
  return null;
}

/**
 * TD-377: abort + VERIFY a freshly spawned resume process that must not stay
 * alive (rerun CAS lost, or any error between spawn and Run construction).
 *
 * The process backend's abort is fire-and-forget taskkill — it does not prove
 * exit. This cleanup therefore reuses the existing bounded stop verification
 * (`application/processStopVerify.verifyProcessExit`, the same path Run's
 * `_runCleanup` uses; serve-shaped handles use that path's same
 * `backends/serveStopVerify.verifyStopQuiet` session-silence probe) and records
 * the durable outcome with the SAME vocabulary as `_runCleanup`:
 *   - proven exited/quiet → `run.stop_verified{outcome:"verified"}`;
 *   - alive / unobservable → `run.stop_unverified{outcome:"alive"|"probe_error"}`
 *     + `raiseAlert("stop_unverified")`;
 *   - no local pid AND no session-silence probe → abort only,
 *     `run.stop_unverified{outcome:"no_local_pid"}`, never claims it is stopped.
 * Both verification probes are statically imported and their failures are
 * caught as `probe_error`, so the caller's original error is never masked.
 * `detail` names why cleanup ran (the conflict reason, or post_spawn_error);
 * `abortFailed` appears when abort itself threw (alert text then says
 * "abort attempted, failed" and names what was/wasn't verified).
 * backend.dispose() always runs last; transcript/alert failures never mask the
 * caller's original error.
 *
 * Worktrees: the read-only/ephemeral tree is deliberately NOT released here —
 * that is `wao worktree reclaim`'s job (a claim-conflict cleanup must not delete
 * evidence or a tree another writer may still reference).
 *
 * @param {{transcript: JsonlTranscript, backend: object, newResult: object|null, detail: string}} input
 */
// TD-377 续修二：清理路径上 serve 核验的总期限。verifyStopQuiet 每轮串行发
// status/session/messages 三个请求，各请求可重试且各有 30s 超时——不设总期限时
// 清理事实/告警/dispose/原冲突最坏要等十几分钟。
const RESUME_CLEANUP_SERVE_PROBE_DEADLINE_MS = 30000;
const RESUME_CLEANUP_SERVE_PROBE_TIMED_OUT = Symbol("resume_cleanup_serve_probe_timed_out");

/**
 * Race a probe promise against a hard deadline. verifyStopQuiet 与 handle 的请求
 * 不接受取消信号/超时参数（形参只有 cwd/rounds/intervalMs），所以只能竞速：
 * 到期立即按"未核验"收口；悬空的请求会在各自的请求超时后自行结束，不再影响
 * 调用方（其拒绝被这个 race 丢掉）。
 */
async function _raceWithDeadline(promise, timeoutMs) {
  let timer = null;
  const deadline = new Promise((resolve) => {
    // 不 unref：这是清理路径自己的有界等待，必须活到竞速结束（resolved 时清掉）。
    timer = setTimeout(() => resolve(RESUME_CLEANUP_SERVE_PROBE_TIMED_OUT), timeoutMs);
  });
  try {
    return await Promise.race([promise, deadline]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

async function _abandonResumeSpawn({
  transcript,
  backend,
  newResult,
  detail,
  serveProbeDeadlineMs = RESUME_CLEANUP_SERVE_PROBE_DEADLINE_MS,
}) {
  const runId = transcript?.context?.runId ?? "unknown";
  const logPath = join(dirname(transcript.filePath), "ALERTS.log");
  const backendName = typeof newResult?.backend === "string" && newResult.backend.length > 0
    ? newResult.backend
    : "process";
  let abortFailed = false;
  try {
    if (typeof newResult?.abort === "function") await newResult.abort();
    else if (typeof backend?.abort === "function") await backend.abort(undefined, newResult?.backendSessionId);
  } catch {
    abortFailed = true; // abort 失败不跳过核验；事实与告警如实写"尝试失败"
  }
  const abortNote = abortFailed ? "abort attempted, failed" : "abort sent";
  const base = {
    ...(typeof newResult?.backendSessionId === "string" && newResult.backendSessionId.length > 0
      ? { backendSessionId: newResult.backendSessionId }
      : {}),
    // TD-377 续修二：新进程的本机 pid 有就带上（定位"还活着的是哪个进程"）。
    ...(Number.isInteger(newResult?.hostPid) && newResult.hostPid > 0 ? { hostPid: newResult.hostPid } : {}),
    backend: backendName,
    path: "resume_claim_cleanup",
    detail,
    ...(abortFailed ? { abortFailed: true } : {}),
  };
  const appendFact = async (type, payload) => {
    try {
      await transcript.append(type, payload);
    } catch {
      await raiseAlert("stop_unverified",
        `resume claim cleanup (run ${runId}): ${type} unrecordable`,
        { runId, logPath }).catch(() => {});
    }
  };
  try {
    const pid = _resumeSpawnPid(newResult);
    const serveProbe = pid === null && _hasServeSilenceProbe(newResult);

    // outcome 词汇与 Run._runCleanup 的证停面共用（verified / alive / probe_error），
    // 另加 no_local_pid（没有本机 pid、也没有会话静默探针）。见 transcriptEvents.js。
    let outcome = null;
    let meta = {};
    if (pid !== null) {
      let probe = null;
      try {
        probe = await verifyProcessExit({
          isAlive: typeof newResult?.isAlive === "function"
            ? () => newResult.isAlive()
            : () => isPidAlive(pid),
          rounds: 3,
          intervalMs: 1000,
        });
      } catch {
        probe = null; // 核验出错 = 未证明（绝不当作已停），且不掩盖调用方的原错误
      }
      if (probe?.quiet) outcome = "verified";
      else if (probe) outcome = "alive";
      else outcome = "probe_error";
      if (probe) meta = { roundsUsed: probe.roundsUsed };
    } else if (serveProbe) {
      meta = { method: "abort+verify" };
      let probe = null;
      try {
        // 总期限：到期按 probe_error 收口（清理事实/告警/dispose/原冲突不等满
        // 各请求的重试与超时）。悬空请求在各自超时后自行结束。
        probe = await _raceWithDeadline(
          verifyStopQuiet(newResult, newResult.serveUrl, newResult.backendSessionId, {
            cwd: newResult.cwd,
            rounds: 3,
            intervalMs: 2000,
          }),
          serveProbeDeadlineMs,
        );
        if (probe === RESUME_CLEANUP_SERVE_PROBE_TIMED_OUT) probe = null;
      } catch {
        probe = null;
      }
      if (probe?.quiet === true) outcome = "verified";
      else if (probe?.quiet === false) {
        outcome = "alive";
        if (typeof probe.metric === "string" && probe.metric.length > 0) meta.metric = probe.metric;
      } else outcome = "probe_error";
    }

    if (outcome === "verified") {
      await appendFact("run.stop_verified", { ...base, ...meta, outcome });
      return;
    }
    if (outcome === null) {
      // 服务端会话但没有静默探针：只能发 abort，不声称已停。
      await appendFact("run.stop_unverified", { ...base, outcome: "no_local_pid" });
      await raiseAlert("stop_unverified",
        `resume claim cleanup (run ${runId}): ${abortNote}; no local pid or session silence probe to verify (detail=${detail})`,
        { runId, logPath }).catch(() => {});
      return;
    }
    await appendFact("run.stop_unverified", { ...base, ...meta, outcome });
    const why = outcome === "alive"
      ? "process/session may still be running"
      : "exit/silence could not be verified";
    await raiseAlert("stop_unverified",
      `resume claim cleanup (run ${runId}): ${abortNote}; ${why} (detail=${detail}, outcome=${outcome})`,
      { runId, logPath }).catch(() => {});
  } finally {
    try { await backend?.dispose?.(); } catch { /* best-effort: never mask the cause */ }
  }
}

/**
 * TD-377 续修：serve 型 handle 的会话静默探针形状（与 Run._runCleanup 的 serve
 * 分支同一判据：handle 自带 session/messages；verifyStopQuiet 另需 sessionStatus）。
 */
function _hasServeSilenceProbe(newResult) {
  return typeof newResult?.serveUrl === "string" && newResult.serveUrl.length > 0
    && typeof newResult?.backendSessionId === "string" && newResult.backendSessionId.length > 0
    && typeof newResult?.sessionStatus === "function"
    && typeof newResult?.session === "function"
    && typeof newResult?.messages === "function";
}

export class RunManager {
  constructor({ config, readRegistry, transcriptDir, backendFor, packageDeliveryFn = defaultPackageDelivery, verifyDeliveryFn = defaultVerifyDelivery, userEnvReader, createWorktreeFn = createWorktree, createReadOnlyCloneFn = createReadOnlyClone, resumeCleanupProbeDeadlineMs = RESUME_CLEANUP_SERVE_PROBE_DEADLINE_MS }) {
    this.config = config;
    this.readRegistry = readRegistry;
    this.transcriptDir = transcriptDir;
    this.backendFor = backendFor;
    this.packageDeliveryFn = packageDeliveryFn;
    this.verifyDeliveryFn = verifyDeliveryFn;
    // M11-7: injectable Windows user-env reader for the credential bridge.
    // Default reads HKCU\Environment; tests inject a fake.
    this.userEnvReader = userEnvReader ?? readWindowsUserEnv;
    // M12-6 (P1-A): injectable worktree creator. Tests inject a seam that can
    // mutate the source HEAD between revalidation and `git worktree add` to
    // prove the frozen-base TOCTOU defense. Production uses the real createWorktree.
    this.createWorktreeFn = createWorktreeFn;
    // 决定 0102：ephemeral 只读轮的私有克隆建树缝（同 createWorktreeFn 的写法）。
    this.createReadOnlyCloneFn = createReadOnlyCloneFn;
    // TD-377 续修二：清理路径 serve 核验总期限（测试可缩短；生产默认 30s）。
    this.resumeCleanupProbeDeadlineMs = resumeCleanupProbeDeadlineMs;
    this.activeRuns = new Map();
  }

  _ensureSigintHandler() {
    activeManagers.add(this);
    installSigintHandler();
  }

  /**
   * TD-167a: registry 读取 ENOENT 的报错指路（仅文案，不改解析语义）。
   *
   * 已知运维成因：worker workdir_escape 死后遗留 .wao-worktrees/<runId>/ 死
   * 槽位；重派同 agent 时 registry 相对路径按进程 cwd=worktree 解析（下方
   * resolve(registry ?? this.config.registry)），而 worktree 不携带 gitignored
   * 的 config/agents.json → 裸 ENOENT 让人无从下手。此处在 start()/resume()
   * 两个读取点上补一句可操作指引。fixed-safe：只回显 registry 路径，无敏感值；
   * 保留 err.code 供下游按 code 分类；非 ENOENT 错误原样透传。不做自动清槽。
   */
  async _readRegistryWithGuidance(registryPath, lanesDoc) {
    try {
      // 合成器是唯一入口——车道表随请求传入（一次请求一份表；对象注入
      // 缝的 readRegistry 忽略第二个参数，行为不变）。
      return await this.readRegistry(registryPath, lanesDoc);
    } catch (err) {
      if (err && err.code === "ENOENT") {
        const guided = new Error(
          `registry not found at ${registryPath} — if this is a leftover dead worktree slot, ` +
          `remove it first (npm run cli -- worktree remove <worktreePath>) and re-dispatch; ` +
          `worktrees do not carry the gitignored config/agents.json`,
          { cause: err },
        );
        guided.code = "ENOENT";
        throw guided;
      }
      throw err;
    }
  }

  async abortAll(reason) {
    if (this.activeRuns.size === 0) return;
    const runs = [...this.activeRuns.values()];
    this.activeRuns.clear();
    await Promise.allSettled(runs.map((run) => run._abortInternal(reason)));
  }

  async start(agentId, options = {}) {
    // 0047 L1：防向下派发门（一切派发的单一咽喉——CLI run、MCP run_dispatch、
    // consult 扇出、resume 全经此）。worker 上下文（env 标记或 worktree cwd）即拒，
    // 先于任何转录/分叉副作用。判定 SSOT=nestedDispatchGuard（纯函数）。
    assertNotNestedDispatchContext();
    const {
      prompt,
      cwd,
      registry,
      runId,
      runDir,
      // D2-②b decide-once：显式已定桶目录（runDispatch 决定、runner 透传）。
      transcriptDir,
      // 旧父进程（无 --transcript-dir 的旧 runDispatch）+ 新 runner：按旧方式
      // 写平铺——旧父在平铺路径轮询，写桶=孤儿形态（规格 §6.11-1，opus 会审）。
      transcriptLegacyFlat,
      tags,
      isolate,
      scorecard,
      // 0045 §1.4 W2：派发目标解析结果（dispatchResolution.resolveDispatchTarget
      // 产出）。source="explicit" → 角色=角色库 config/roles/<roleId>.md（经 P1
      // 钉住机制生效，替代 registry 的 systemPrompt）；source="alias" → 仅身份
      // 注解（执行零变化，H1）；absent → 行为与 W2 前逐字节一致。四轴解析在
      // b158a 后以车道表为唯一出处（有效条目已在调用方合并），此处不重比私有残留。
      resolvedTarget = null,
      // M8-1：默认 scorecard 模式。warn=默认开启(不阻塞,只留痕) | hard=升级硬闸 | off=完全关闭。
      scorecardMode = "warn",
      // fire-and-forget 语义：调用方是否会在 backend 起来后立即返回（不进 waitForCompletion）。
      // 默认 false = 安全（run/resume 等都会 wait 或由调用方管理生命周期）。
      // 嵌入调用方显式传 true 时启用 P0-1 护栏。
      fireAndForget = false,
      // P1-1 认证新鲜度强制门（opt-in，06-18 事故教训"调度安全不能建立在模型行为假设上"）。
      // 启用时：目标 worker 必须在 runDir/reliability-summary.json 里、记录身份与当前
      // registry 配置一致（TD-131）、status=certified/conditional、且该 worker 自己的
      // lastHealthyRunAt 在 certFreshnessDays 内（TD-132 per-worker 新鲜度，缺失即拒），
      // 否则拒绝派发。默认关（向后兼容 + 不破坏测试）。
      requireCertified = false,
      certFreshnessDays = 30,
      // TD-103 Phase 3A：delivery mode。absent = 普通运行（无 delivery Git 调用/事件）。
      // present = mode 缺省 "git_commit_v1"（唯一模式，显式别的值照旧拒绝，
      // 决定 0130），要求 persistent worktree 隔离，worker 完成后控制面打包
      // delivery commit。
      delivery = null,
      // M11-11C: opaque provider-session reuse routing
      // {mode, opaqueUuid, turn[, priorRunId]}, resolved by dispatchRun from
      // the agent's sessionReuse policy. Absent for non-reusable runs. The
      // capability check below gates it provider-neutrally. ADR-0031 §3.6/R2:
      // a resume turn's priorRunId is the prior WAO run whose transcript holds
      // the provider session; start() recovers the id (resolvePriorProvider-
      // SessionId) and threads it to the backend in-process.
      sessionReuse = null,
      // M12-6 (P1-A): server-proven frozen HEAD threaded from the MCP boundary
      // (binding.gitHead). When present, start revalidates the source HEAD against
      // it AS LATE AS PRACTICAL — immediately before the worktree/spawn that
      // derives the delivery base — and pins the worktree to this exact commit.
      // Absent for CLI callers (behavior unchanged). Never model-supplied: the
      // model-owned counterpart is expectedGitHead, consumed at the MCP boundary.
      frozenGitHead = null,
      // 第 163 批：会审快照提交（只读非交付）。与 frozenGitHead 不同：执行树（新建的
      // 私有克隆或采用的谱系克隆）必须就在这个提交上，以实际树 HEAD 为准；不要求源仓
      // 此刻 HEAD 仍是它（会审期间源仓可以前进）。互斥于 frozenGitHead。
      snapshotGitHead = null,
      // M12-7: reuse a retained parent worktree for a Lead-authorized continuation.
      // {path, branch} of an already-transitioned linked worktree
      // (prepareContinuationWorktree re-pinned it to the persisted base on
      // wao/<childRunId>). start() adopts it as effectiveCwd instead of creating
      // a fresh worktree — no createWorktree, no cleanup (persistent). Mutually
      // exclusive with frozenGitHead; requires delivery mode.
      reuseWorktree = null,
    // M12-16: Lead opt-in marking this run correctable — the runner drains the
    // transcript-backed correction queue (appended cross-process by run_correct)
    // and delivers each queued turn to the live provider stdin in
    // waitForCompletion. Requires the backend to declare
    // supportsInFlightCorrection (gated below). Default false = byte-compatible.
    correctable = false,
    // Round 4 Bundle B: Lead read-only DECLARATION (advisory observation, never
    // a gate). readOnly forces worktree isolation (TD-251 W1a: non-reuse runs get
    // ephemeral + stop-confirmed deferred release; reuse runs stay persistent —
    // decision 0057). The declaration overrides the
    // isolate flag — the CLI rejects the contradictory --no-isolate up front),
    // fails closed when the worktree cannot be created (no source-cwd fallback,
    // typed ReadOnlyWorktreeRequiredError, zero transcript side effects), and
    // persists exactly one `run.read_only_declared` durable fact whose presence
    // is the observation projector's authority input. Non-delivery only
    // (defense-in-depth — the dispatch boundaries already refuse the combo).
    // Observed out-of-bounds writes NEVER stop/fail the run: the run reaches
    // its natural terminal state and the observation is pure presentation.
    readOnly = false,
    // R10-A: per-dispatch model override (--model <modelId> / run_dispatch
    // `model`) — ONE dispatch only, never persisted to the registry. When
    // present, the agent's model policy is synthesized as
    //   model: { ...(agent.model ?? {}), id: modelOverride }
    // AFTER registry resolution and BEFORE validateAgentPolicy / the
    // run.started append below — only `.id` is replaced; every sibling field
    // (canonical contextWindow, zcode ref siblings, deepseek-acp providerID) survives.
    // Deliberately NOT a getAgent override: registry.getAgent shallow-merges
    // top-level keys, so passing model there would replace the whole object
    // and silently drop the siblings. Mutually exclusive with requireCertified
    // (the certification matrix is recorded per provider+model — an override
    // voids the certified combination) and with sessionReuse (a resumed
    // provider conversation must run one model across turns); both refusals
    // run at the very top of start, before the registry read, with zero side
    // effects. resume() never accepts a CALLER-SUPPLIED override (the model
    // choice was made once, at dispatch); instead it REBUILDS this run's own
    // persisted run.started.modelOverride fact (R10-C C-1) so a resumed run
    // keeps the model it was dispatched with — see the
    // synthesis in resume().
    modelOverride = null,
    // R11-1: per-dispatch reasoning effort override (--reasoning <effort> /
    // run_dispatch `reasoning`) — symmetric to modelOverride: ONE dispatch
    // only, never persisted to the registry. When present, the agent's
    // reasoning policy is synthesized as
    //   reasoning: { ...(agent.reasoning ?? {}), effort: reasoningOverride }
    // (same getAgent shallow-merge caveat — never a getAgent override). The
    // value is gated by the CLOSED-SET SSOT (isValidReasoningOverride above,
    // REASONING_EFFORTS from registry.js). No capability boolean exists by
    // design: inexpressible policies and conditional subsets (e.g. deepseek-acp
    // accepting only its ACP-advertised efforts) refuse naturally through the
    // existing per-backend validateAgentPolicy gate over the synthesized
    // object. Mutually exclusive with requireCertified and sessionReuse by the
    // same reasoning as modelOverride (any override present voids the claim);
    // composable WITH modelOverride (the Owner scenario "gpt-5.6-sol +
    // xhigh"). resume rebuilds this run's own run.started.reasoningOverride
    // fact (R11-1 resume chain) exactly like R10-C C-1 does for the model.
    reasoningOverride = null,
    // 决定 0131 §5（任务类型在派发事实中固化）：已知时写进 run.started.taskType。
    // 来源于会审席（plan_review / delivery_review）、续修与 retry 的继承、MCP
    // run_dispatch 的 taskType:"image"；必须是闭集 OWNER_TASK_TYPES 的成员且不是
    // 读侧结论 "untyped"。CLI `--tag type=image` 是另一条来源，在落盘处由标签推导。
    // 缺席（null/undefined）= 不写这个键（载荷字节不变）。
    taskType = null,
    // CLI retry 的新运行记原 runId（run.started.retryOf）。只接受合法 runId。
    retryOf = null,
    // 本次请求的车道表（缺席=本安装 config/lanes.json；null 只留给
    // 对象注入缝的自包含语义）。合成在 readRegistry 内部完成——车道表不可用即以
    // lanes_merge_unavailable 具名拒绝；单次 --model/--reasoning 覆盖仍在合成
    // 之后生效。
    lanesMerge,
    } = options;

    // R10-A/R11-1 mutual exclusions (flag presence, value-insensitive — a
    // value-aware "compatible override" pass would let a dispatch claim a
    // certified provider+model combination it never proved). ANY override in
    // play refuses the combination: the certified-conflict / reuse-conflict
    // doors below fire for the model override, then again for the reasoning
    // override (the message names the flag(s) actually in play). Both checks
    // sit BEFORE the registry read: zero transcript, zero worktree, zero
    // spawn. start is the authoritative single point — it covers the
    // foreground family (run / retry) AND the
    // background family (the detached runner's --model/--reasoning/
    // --require-certified all land here); the CLI re-refuses earlier for the
    // operator's face, and dispatchRun re-refuses the reuse shape before the
    // fork (ModelOverrideConflictError / ReasoningOverrideConflictError).
    if (modelOverride !== null && modelOverride !== undefined) {
      assertValidModelOverride(modelOverride);
      if (requireCertified) {
        throw new Error(
          "RunManager.start: modelOverride is mutually exclusive with requireCertified "
          + "(model_override_certified_conflict) — the certification matrix is recorded per "
          + "provider+model, so a one-off override invalidates the certified combination. "
          + "Drop the model override, or drop requireCertified.",
        );
      }
      if (sessionReuse) {
        throw new Error(
          "RunManager.start: modelOverride is mutually exclusive with sessionReuse "
          + "(model_override_reuse_conflict) — a provider conversation resumed across turns "
          + "must run one model. Drop the model override, or dispatch a non-reusable agent.",
        );
      }
    }
    if (reasoningOverride !== null && reasoningOverride !== undefined) {
      assertValidReasoningOverride(reasoningOverride);
      if (requireCertified) {
        throw new Error(
          "RunManager.start: reasoningOverride is mutually exclusive with requireCertified "
          + "(reasoning_override_certified_conflict) — the certification matrix is recorded per "
          + "provider+model under the registry's reasoning policy, so a one-off effort override "
          + "changes the execution envelope the certified combination was measured under. "
          + "Drop the reasoning override, or drop requireCertified.",
        );
      }
      if (sessionReuse) {
        throw new Error(
          "RunManager.start: reasoningOverride is mutually exclusive with sessionReuse "
          + "(reasoning_override_reuse_conflict) — a provider conversation resumed across turns "
          + "must run one reasoning effort. Drop the reasoning override, or dispatch a non-reusable agent.",
        );
      }
    }
    // 决定 0131 §5：任务类型与 retryOf 的形状门——与上面两道互斥同位（注册表读取
    // 之前，零转录、零 worktree、零 spawn）。闭集外的值一律 fail-closed，固定文案不
    // 回显收到的值。
    if (taskType !== null && taskType !== undefined && !isPersistableOwnerTaskType(taskType)) {
      throw new Error(
        "RunManager.start: taskType must be a member of OWNER_TASK_TYPES other than \"untyped\" "
        + "(task_type_invalid) — the type is persisted on run.started, so an unknown value is never written. "
        + "Omit it, or dispatch with one of the closed-set values.",
      );
    }
    if (retryOf !== null && retryOf !== undefined && !isValidRunId(retryOf)) {
      throw new Error(
        "RunManager.start: retryOf must be a valid run id (retry_of_invalid) — letters, digits, "
        + "underscore and hyphen only. Omit it, or pass the original run's id.",
      );
    }

    const registryPath = resolve(registry ?? this.config.registry);
    const loaded = await this._readRegistryWithGuidance(registryPath, lanesMerge);
    let agent = loaded.getAgent(agentId, { cwd });
    // TD-198 (2026-10-03): the merged agent cwd may be RELATIVE (registry
    // entries commonly declare "."; an explicit --cwd may also be relative).
    // A relative cwd carries no workspace identity: the ownership verifier
    // rejects it ("unprovable ownership workspace") and deepseek-acp refuses
    // it at spawn. Normalize ONCE here, through the SAME
    // resolvePredictedDispatchCwd authority the existence assert uses, so
    // run.started.cwd, the spawn cwd, the worktree base, and the frozen-HEAD
    // revalidation all see ONE absolute path. resolve() is idempotent for an
    // already-absolute value, so explicit absolute --cwd is byte-identical.
    {
      const predictedCwd = resolvePredictedDispatchCwd({ explicitCwd: cwd, agentCwd: agent.cwd });
      if (predictedCwd !== null && predictedCwd.path && predictedCwd.path !== agent.cwd) {
        agent = { ...agent, cwd: predictedCwd.path };
      }
    }
    // R10-A: synthesize the override (see the option comment above). The
    // synthesized object flows through validateAgentPolicy below unchanged —
    // zero NEW validation surface; a backend that cannot express the resulting
    // policy refuses exactly as it would for the same registry-declared shape.
    // For a registry entry without any model this synthesizes a bare {id}.
    if (modelOverride !== null && modelOverride !== undefined) {
      agent = { ...agent, model: { ...(agent.model ?? {}), id: modelOverride } };
    }
    // R11-1: synthesize the reasoning effort override (see the option comment
    // above) — the same post-getAgent, pre-validation slot as the model
    // synthesis. The synthesized object flows through validateAgentPolicy
    // below unchanged: zero NEW validation surface; a backend that cannot
    // express the effort or only a conditional subset refuses exactly as it
    // would for the same registry-declared shape. For a registry entry without
    // any reasoning this synthesizes a bare {effort}.
    if (reasoningOverride !== null && reasoningOverride !== undefined) {
      agent = { ...agent, reasoning: { ...(agent.reasoning ?? {}), effort: reasoningOverride } };
    }

    // M11-5 Package A2: obtain the backend ONCE, up front, so the role-contract
    // decision can read its CAPABILITY (supportsRoleContract) instead of branching
    // on the runtime name. The backend instance is reused for spawn below; it does
    // not touch cwd/binary until spawn, so selecting it from `agent` (pre-worktree)
    // vs `effectiveAgent` (post-worktree) yields the same instance.
    const backend = this.backendFor(agent);

    // M12-16: correctable capability gate (defense-in-depth at the spawn
    // authority — dispatchRun already gates, but RunManager.start is the spawn
    // owner). Only a backend declaring supportsInFlightCorrection may accept a
    // correctable run; fail closed BEFORE any transcript write/spawn. Reads the
    // declared capability — never branches on the runtime name.
    if (correctable && backend?.supportsInFlightCorrection !== true) {
      throw new Error("RunManager.start: correctable requires a backend that declares supportsInFlightCorrection");
    }

    // M11-5（TD-89 修复）：角色合同加载。在 transcript 创建前 fail-closed
    // （零 transcript、零 spawn）。agent.systemPrompt 是 registry 声明的角色
    // 文件路径；由 loadRoleContract 内部的 resolveRoleContractPath 相对 WAO
    // 安装根解析（不依赖 process.cwd()），所以从任意目标项目 cwd 调用都能
    // 找到全局 registry 的角色文件。加载器验证后返回内容字符串，传给
    // backend.spawn（各 backend 用 runtime-native 方式恰好一次注入）。
    // 未配置 systemPrompt 的 agent 保持旧行为（roleContract 为 undefined）。
    //
    // Package A2/C2 决策边界：是否支持角色注入由 backend 能力声明
    // （supportsRoleContract）决定，RunManager 不认识 runtime 名称。若没有
    // 能力门，不支持注入的 backend 配了 systemPrompt 就可能被静默丢弃；
    // 现在严格要求 supportsRoleContract === true，否则在 transcript 创建和
    // spawn 前 fail closed（start）/ 读取既有 transcript 后、append/spawn 前
    // fail closed（resume）。错误是固定安全形状，不回显值/路径/角色内容。
    //
    // Package C2 严格性：只有 backend.supportsRoleContract === true 才允许
    // 带角色合同；字符串/数字/对象/null/undefined 等 truthy 非-true 值一律
    // fail closed（避免 "false"/1/{} 被当作支持）。
    //
    // 安全：transcript 不把角色合同保存为 prompt.sent/control-plane input
    // （只持久化原始 task prompt）。Lead/model 不能覆盖此处的 registry 选定
    // 角色。（注意：worker 输出可能在回答中引用或复述角色，这由模型决定，
    // 不是 WAO 持久化角色正文。）
    let roleContract = undefined;
    let rolePin = undefined;
    // 0045 W2：explicit 派发的角色来自角色库（config/roles/<roleId>.md），替代
    // registry 的 systemPrompt——"任意车道戴任意帽"的机制本体。同一加载器/校验/
    // P1 钉住通道（rolePin 记库路径与正文 sha），组装点不增（GRN-07 守卫）。
    // W4d：alias 与 explicit 同款——角色从解析结果的 roleId 取（别名=车道+角色执行，
    // R5 裁定反转 R3-H1）；无 resolvedTarget 时保持 registry systemPrompt（legacy 条目）。
    const explicitRolePath = resolvedTarget && typeof resolvedTarget.roleId === "string"
      ? `config/roles/${resolvedTarget.roleId}.md`
      : null;
    const roleSourcePath = explicitRolePath ?? (agent.systemPrompt || null);
    if (roleSourcePath) {
      if (backend.supportsRoleContract !== true) {
        throw new Error(
          `Agent ${agentId}: ${explicitRolePath ? "the requested role" : "systemPrompt"} is configured but the selected backend does not support role contract injection. ` +
          `Remove ${explicitRolePath ? "the --role for this lane" : "systemPrompt from this agent"}, or switch to a backend that declares supportsRoleContract.`
        );
      }
      const rawRoleContent = loadRoleContract(roleSourcePath);
      // 0045 §1.3 角色钉住：把 {registry 声明的相对路径, 正文 sha256} 作为派发
      // 时刻的事实钉进 run.started——resume 据此重建并校验（fail-closed），不再
      // 从当前注册表重读。无角色派发不产生钉（载荷字节不变）。
      rolePin = { systemPrompt: roleSourcePath, sha256: roleContractSha256(rawRoleContent) };
      // 0045 R4/W4d 身份头：explicit 与 alias 派发的头都用结构化 lane/role（消除
      // "戴帽自称接线席位"）；legacy（无 resolvedTarget）头字节保持原钉。
      const identityHeaderInput = resolvedTarget
        && typeof resolvedTarget.laneId === "string" && typeof resolvedTarget.roleId === "string"
        ? { laneId: resolvedTarget.laneId, roleId: resolvedTarget.roleId }
        : undefined;
      roleContract = composeRoleContractWithIdentity({
        roleContract: rawRoleContent,
        agentId,
        ...(identityHeaderInput ? { identity: identityHeaderInput } : {}),
      });
    }

    // Validate deterministic delivery inputs before composing the contract and
    // before consulting an external runtime capability. These checks are pure and
    // must retain precedence over network availability/version errors while still
    // happening before every run side effect.
    // Round 4 Bundle B: a read-only run is a non-delivery declaration — refuse
    // the contradictory combination at the spawn authority too (the MCP handler
    // and CLI runCommand already refuse it; this is the same defense-in-depth
    // discipline the correctable gate applies). Zero transcript, zero worktree,
    // zero spawn.
    if (readOnly && delivery) {
      throw new Error(
        "RunManager.start: readOnly is mutually exclusive with delivery "
        + "(read_only_delivery_conflict) — a read-only run is advisory observation, never a delivery",
      );
    }
    // Round 4 Bundle B: readOnly FORCES worktree isolation — the declaration
    // overrides the caller's isolate flag (the CLI rejects the contradictory
    // --no-isolate declaration up front; programmatic callers get the
    // forced-isolation semantics documented on the option).
    // TD-251 W1a（决定 0057，2026-10-11，会审 consult_202610110709306023ro7zi
    // opus+sol 双席修正案）：非复用 readOnly run 的强制隔离改 **ephemeral**——
    // 终态且停止验证确认后回收树（席位/只读 run 是 152 棵存量积累的主力生成源）。
    // 两道门（双席各一道反例）：①sessionReuse routing 在场（lead_workspace 复用
    // 轮/线系）→ 保持 persistent——kimi 会话的 server 侧 cwd 钉在首轮树，删了
    // 续接轮的工具调用会落到不存在的目录；②删除动作不在 start 组装 cleanupFn
    // （那里停止验证还没跑——WAO 终态≠worker 已停，sol 反例），改为 _runCleanup
    // 里停止验证之后的延迟释放（_deferredWorktreeRelease）。
    const isolationConfig = readOnly && !sessionReuse
      ? { type: "worktree", strategy: "ephemeral" }
      : resolveIsolation(
        readOnly ? true : isolate,
        agent.isolation,
        this.config.defaultIsolation,
      );
    let deliveryPrepared = null;
    if (delivery) {
      deliveryPrepared = prepareDeliveryRequest(delivery);
      if (isolationConfig.type !== "worktree" || isolationConfig.strategy !== "persistent") {
        throw new Error(
          `Delivery mode requires persistent worktree isolation, got: ${JSON.stringify(isolationConfig)}. `
          + `Use isolate:true or agent isolation {type:"worktree", strategy:"persistent"}.`,
        );
      }
    }

    // 第 157 批（TD-386）：本轮任务正文末尾带本轮生效的交付验证命令清单——唯一组装点
    // （与派发服务的命令行预算预判、resume 重放共用同一个函数）。输入是
    // prepareDeliveryRequest 规范化之后、WAO 之后真正要跑的那份（含 profile 解析出来的
    // 命令）。无验证命令 / 无交付 / 只读运行 → 原样返回，正文逐字节不变。
    // prompt.sent 仍只记 Lead 的原始任务正文（这一块能从 run.started 的交付事实重算）。
    const taskPrompt = composeTaskPromptWithDeliveryVerification(prompt, deliveryPrepared?.verification);

    // M11-8C Package A + M12-14 Package 1: delivery-mode runs ALWAYS inject the
    // control-plane-owned Delivery Execution Contract, even when the agent has no
    // systemPrompt. This forbids the worker from running git mutating commands,
    // moving HEAD, or reporting a final commit SHA — the control plane owns the
    // delivery commit. Production RED (run_20260724202209375032648): a delivery
    // task prompt asked for a "Final commit SHA", the worker committed on the
    // isolation branch, and the packager failed with base_commit_mismatch.
    //
    // The delivery contract is composed AHEAD of any role contract so it takes
    // precedence, and is carried via task.roleContract (each backend injects it
    // exactly once through its runtime-native channel). It is NOT persisted into
    // prompt.sent (only the original task prompt is). An unsupported backend
    // fails closed here — BEFORE worktree/transcript/spawn — because the
    // contract cannot be delivered otherwise. No runtime-name branch; this path
    // applies to every backend that declares supportsRoleContract === true.
    //
    // M12-14 Package 1 (Worker-visible Work Order SSOT): the contract is composed
    // FROM the prepared allowedPaths (deliveryPrepared.allowedPaths), so the
    // worker receives the EXACT authorized-paths list the control plane
    // persisted — eliminating the disallowed_path late-failure. prepare runs
    // BEFORE compose (single source of truth); the same allowedPaths is what the
    // packager enforces at closeout, so start and packager can never disagree.
    if (delivery) {
      if (backend.supportsRoleContract !== true) {
        throw new Error(
          `Agent ${agentId}: delivery mode requires role contract injection (to deliver the delivery execution contract), ` +
          `but the selected backend does not support it. ` +
          `Switch to a backend that declares supportsRoleContract.`
        );
      }
      // 决定 0133：拼法收进共享 composeDeliveryRoleContract（派发服务的启动预算
      // 预判用同一个函数，两处字节一致）。
      roleContract = composeDeliveryRoleContract({
        roleContract,
        allowedPaths: deliveryPrepared.allowedPaths,
        // TD-357: backend-declared supplement (codex image-generation cache
        // allowance). Absent on every other backend → byte-identical contract.
        backendSupplement: backend.deliveryContractSupplement,
      });
    }

    // 只读执行合同（控制面注入）：只读运行（含全部会审席位）不再要求 Lead 在
    // 每份任务书里手抄只读边界——控制面在同一 transport（task.roleContract）
    // 上前置同一份固定合同。组装位置与交付合同一致：角色合同组装之后、
    // preflightInvocation 之前（预检拿到的是最终 argv，预算门看真实正文）。
    // 后端不能承载角色注入 → 与交付合同同时机同形状 fail closed（零转录、
    // 零 worktree、零 spawn）。rolePin.sha256 在上方按原始角色正文计算，合同
    // 不进任何哈希。readOnly×delivery 已在上方互斥硬拒，两个注入块互不叠加。
    if (readOnly) {
      if (backend.supportsRoleContract !== true) {
        throw new Error(
          `Agent ${agentId}: read-only mode requires role contract injection (to deliver the read-only execution contract), ` +
          `but the selected backend does not support it. ` +
          `Switch to a backend that declares supportsRoleContract.`
        );
      }
      const readOnlyContract = composeReadOnlyExecutionContract();
      roleContract = roleContract
        ? `${readOnlyContract}\n\n---\n\n${roleContract}`
        : readOnlyContract;
    }

    // M11-9 CTO closeout: validate the backend can express the agent's canonical
    // policy BEFORE any side effect (transcript, runDir, worktree, spawn). This
    // runs AFTER the role-contract / delivery-contract checks (which are more
    // fundamental backend-capability gates). FAIL-CLOSED: when the agent has ANY
    // structured policy (model/reasoning), the backend MUST implement
    // validateAgentPolicy and confirm it can express it. A backend lacking the
    // method + a structured policy = reject. No structured policy → skip.
    const hasStructuredPolicy = agent.model || agent.reasoning;
    if (hasStructuredPolicy) {
      if (typeof backend.validateAgentPolicy !== "function") {
        throw new Error("backend does not implement validateAgentPolicy — cannot confirm it can express the configured policy");
      }
      // R10-C C-3 / R11-1: hint-appending wrapper (see its definition) — start
      // covers the foreground family AND the detached background runner's
      // --model/--reasoning.
      validateAgentPolicyWithOverrideHint(backend, agent, { modelOverride, reasoningOverride });
    }

    // M11-11C: provider-NEUTRAL session-reuse capability gate (contract 7).
    // A backend that cannot express the configured reuse policy (resuming a
    // provider-native conversation) MUST fail closed BEFORE transcript/spawn —
    // it must not silently start a fresh one-off conversation. The decision
    // reads backend.supportsSessionReuse (a boolean capability), never the
    // runtime name. Only claude-code declares it today; the ProcessBackend base
    // leaves it undefined → fail closed. Strict === true (truthy non-true like
    // "false"/1/{} is rejected), mirroring the supportsRoleContract discipline.
    if (sessionReuse) {
      validateSessionReuseRouting(sessionReuse);
      if (backend.supportsSessionReuse !== true) {
        throw new Error(
          `Agent ${agentId}: sessionReuse routing was supplied but the selected backend does not support provider session reuse. ` +
          `Switch to a backend that declares supportsSessionReuse, or remove sessionReuse from this agent.`,
        );
      }
    }

    // ADR-0031 §3.6 (association contract, R2): for a RESUME turn, recover the
    // prior run's provider session id from the transcript SSOT keyed by the
    // envelope's priorRunId — BEFORE the credential check, transcript write,
    // worktree, and spawn (the same zero-side-effect position the capability
    // gate above holds). The id never travels in argv; it crosses to the
    // backend in the in-process task object (priorProviderSessionId) and the
    // backend re-refuses when it is absent/unusable (double refusal point).
    // Fail-closed on every association failure mode (missing/unparseable prior
    // transcript, no bound session.created, unusable backendSessionId) — never
    // a silent fresh conversation. Layering note: the bound reader lives in
    // sessionReuse.js (core) because backends cannot import the transcript SSOT
    // (upward edge); the SPAWN AUTHORITY reads and threads it.
    //
    // TD188 (2026-09-27): the recovered value is additionally judged by the
    // backend-owned PURE availability hook (canResumeWithRecoveredSessionId on
    // the existing backend instance — no factory dispatch table, no
    // runtime-name branch, NOT a certification axis). Production incident
    // (run_20260926235905551efnojy): a Kimi delivery parent recorded only the
    // process placeholder (proc_43244) and the id was threaded straight into
    // `kimi -r` → upstream "Session not found", zero tool execution. Codex
    // (runtime-self-produced ids) inherits the base hook and refuses a
    // placeholder BEFORE it reaches the provider; claude-code overrides the
    // hook to true (its resume compiles routing.opaqueUuid and never consumes
    // this id — the legal opaque path must not be hurt by a global proc-prefix
    // rule); non-process backends (ACP) have no hook and keep their existing
    // native-id semantics (session.created IS the native id).
    let priorProviderSessionId = null;
    if (sessionReuse?.turn === "resume") {
      priorProviderSessionId = await resolvePriorProviderSessionId({
        runDir: resolve(runDir ?? this.config.runDir),
        priorRunId: sessionReuse.priorRunId,
      });
      if (typeof backend.canResumeWithRecoveredSessionId === "function"
        && backend.canResumeWithRecoveredSessionId(priorProviderSessionId) !== true) {
        throw new Error(
          `Agent ${agentId}: sessionReuse resume requires a provider-native session id this backend can resume, `
          + `but the prior run recorded only the process placeholder identity (proc_<pid>) — refusing instead of `
          + `resuming with an unusable id. Re-dispatch a fresh run, or continue a run whose transcript recorded a `
          + `native provider session id (${PROVIDER_SESSION_BOUND_EVENT}).`,
        );
      }
    }

    // R7-AB (layer 2): working-directory existence early-refusal, shared SSOT
    // with dispatchRun (defined in THIS module — DispatchCwdNotFoundError +
    // assertExistingDispatchCwd above; runDispatch imports them downward).
    // Covers the FOREGROUND family that never goes through dispatchRun: `run`
    // without --background (commands/run.js → start) and `retry`.
    //
    // Mechanism note: the runner's --cwd reaches start as the cwd option;
    // getAgent(agentId, { cwd }) above merges it over the registry entry, so
    // agent.cwd here IS the predicted spawn cwd (explicit non-empty cwd when
    // given, else the registry entry's). The explicit option is still passed
    // separately for the error's source label (--cwd flag vs registry entry).
    //
    // Capability-scoped, provider-neutral: keyed on the SAME declared
    // capability the M12-14 preflightInvocation gate below uses — a backend
    // that implements preflightInvocation composes a LOCAL OS invocation and
    // spawns with cwd: agent.cwd (processBackend.js spawn),
    // so a missing directory hits Node's classic ENOENT-blames-the-executable
    // trap there. HTTP 型 backend（无 preflightInvocation 能力）把 agent.cwd
    // 作为远端目录提示透传给 serve API——无本地 spawn、无本地 ENOENT 陷阱，
    // 不受影响（与 invocation 预算预检同一豁免面）。
    //
    // Position: BEFORE the credential check, mirroring layer 1's ordering —
    // the refusal stays deterministic across environments (machine env cannot
    // mask it) — and BEFORE runDir/transcript creation, worktree creation
    // (the checked path is the worktree SOURCE directory; the worktree itself
    // is WAO-created and always exists), and spawn: zero side effects.
    //
    // TOCTOU boundary (honest): this runs at start preflight. A directory
    // deleted between this check and backend.spawn still fails at spawn time;
    // the residual window is unchanged, but its failure face is now the typed
    // diagnosable one instead of the misleading executable-ENOENT.
    if (typeof backend.preflightInvocation === "function") {
      assertExistingDispatchCwd({ explicitCwd: cwd, agentCwd: agent.cwd });
    }

    // M11-7 (CTO closeout): credential availability check BEFORE transcript
    // creation or spawn (foreground/resume path). Same SSOT as dispatchRun and
    // lead_preflight workers. A missing REQUIRED credential throws here (zero transcript,
    // zero worktree, zero spawn). Resolved values (incl. Windows user-env bridge)
    // are passed to backend.spawn so the worker child inherits them and the
    // redactor scrubs them. Values never enter argv/transcript/MCP output.
    // Start resolves ALL inherited env names (required + optional) so optional
    // Codex config is bridged. One operation-scoped resolver per start.
    const credentialReadiness = await assessWorkerReadiness({
      agent, resolver: createEnvResolver(this.userEnvReader), names: inheritedEnvNames(agent),
    });
    if (credentialReadiness.credentialAvailability === "missing") {
      throw new Error(
        `Agent ${agentId}: missing required credential env: ${credentialReadiness.missingCredentialEnvNames.join(", ")}. ` +
        `Set it in the current process or Windows User environment.`,
      );
    }
    const resolvedCredentials = credentialReadiness.resolvedEnv;

    // M12-14 Package 1: preflight the process invocation BEFORE any side effect
    // (runDir, transcript, worktree, spawn). For process backends that declare
    // preflightInvocation, resolve the binary + build the argv + run the SAME
    // compileInvocation budget check spawn runs — fail fixed-safe here if the
    // composed role contract would exceed the Windows command-line budget.
    // cmd.exe over-limit behavior is not a safe transport contract (it can
    // reject/truncate/misparse by boundary); WAO refuses deterministically.
    // Failing here means zero transcript bytes, zero worktree, zero spawn.
    //
    // Provider-neutral: keyed on the capability (the method), never the runtime
    // name — HTTP 型 backend（无 preflightInvocation 能力）不受影响。
    // This is a best-effort EARLY gate, NOT a byte-identity guarantee:
    // it assumes buildArgs and binary resolution are deterministic and
    // cwd-independent for the configured process backends (preflight uses the
    // pre-worktree `agent`). spawn re-runs compileInvocation as the authoritative
    // defense-in-depth check, so a preflight pass can never let an overflowing
    // invocation reach the OS. By this point roleContract already carries the
    // merged delivery contract + scope block, so buildArgs produces the final
    // argv here.
    if (typeof backend.preflightInvocation === "function") {
      await backend.preflightInvocation(agent, {
        // 第 157 批：预检看到的正文与真实 spawn 逐字节相同（含验证清单块）。
        prompt: taskPrompt,
        roleContract,
        ...(sessionReuse ? { sessionReuse, priorProviderSessionId } : {}),
        // 决定 0133：预检的 argv 要与真实 spawn 一致——可纠偏运行的 spawn 会带上
        // correctable（claude-code 因此多出 --input-format stream-json），预检不
        // 带就会放行实际会超限的启动。
        ...(correctable ? { correctable: true } : {}),
      });
    }

    const finalRunId = runId ?? `run_${new Date().toISOString().replace(/[-:.TZ]/g, "")}${Math.random().toString(36).slice(2, 8)}`;

    // TD-103 Phase 3A security: validate runId before it enters any Git command.
    // Custom runIds reach worktree paths, branch names, and (in delivery mode)
    // commit-tree/update-ref. Reject early to prevent injection. Reuses the same
    // SSOT validator as delivery.js (isValidRunId).
    if (!isValidRunId(finalRunId)) {
      throw new Error(`Invalid runId (contains path separators, shell metacharacters, or traversal): ${JSON.stringify(finalRunId)}`);
    }
    const dir = resolve(runDir ?? this.config.runDir);
    await mkdir(dir, { recursive: true });

    // TD-190 D2-②b 桶目录 decide-once（写侧四点之二）：①显式 transcriptDir
    // （父进程已定）→ 用；②旧父进程标记（transcriptLegacyFlat）→ 旧平铺形状；
    // ③前台 CLI（无提示）→ 此处决定一次（identity 源=agent.cwd
    // 缺席时按空串=unattributed——桶与下方 run.started 事实**同一 identity**
    // 派生，永不分叉；验收批 M1）。
    // runId 跨层唯一性（与 runDispatch 同款合同）：已有转录（旧平铺/既有桶）
    // → 写原位；新建前先经中心 .claims 原子仲裁（并发首建竞态修复）。
    let resolvedTranscriptPath = null;
    let selfWrite = null; // 自决新桶的 {identity, write}——事实绑定用（M1）
    let claimedSelfRun = false; // 复验 F1：claim 生命周期标记
    let claimNonceSelf = null; // 三轮 sol①：释放校验持有者（claim 文件回读）
    if (typeof transcriptDir === "string" && transcriptDir.length > 0) {
      resolvedTranscriptPath = transcriptPathFor(resolve(transcriptDir), finalRunId);
    } else {
      try {
        resolvedTranscriptPath = resolveTranscriptPath(dir, finalRunId, { forAppend: true });
      } catch (e) {
        if (e?.code !== "transcript-not-found") throw e;
        if (transcriptLegacyFlat === true) {
          resolvedTranscriptPath = transcriptPathFor(dir, finalRunId);
        } else {
          // 四轮 opus 简化：直接用返回对象（claim 文件回读窗口废除）。
          const selfClaim = claimRunIdForWrite(dir, finalRunId);
          if (selfClaim.claimed) {
          claimedSelfRun = true; // 复验 F1：run.started 落盘即释放（见下方 finally）
          claimNonceSelf = selfClaim.nonce; // 三轮 sol①：持有者标识
          const startIdentity = identifyProjectFromCwd(typeof agent?.cwd === "string" ? agent.cwd : "", productionProjectIo());
          const startWrite = resolveRunDirForWrite(dir, startIdentity);
          selfWrite = { identity: startIdentity, write: startWrite };
          resolvedTranscriptPath = transcriptPathFor(startWrite.transcriptDir, finalRunId);
          } else {
          // 仲裁失败=并发写者正在建同 runId：按既有档重解析；仍找不到=如实冲突。
          try {
            resolvedTranscriptPath = resolveTranscriptPath(dir, finalRunId, { forAppend: true });
          } catch {
            let claimAgeNote = "";
            const ageMs = claimAgeMs(dir, finalRunId);
            if (ageMs !== null) claimAgeNote = ` (existing claim age ${Math.round(ageMs / 1000)}s; stale claims self-heal after 600s)`;
            throw new TranscriptResolutionError("transcript-resolution-conflict",
              `runId ${finalRunId} concurrently claimed by another writer (or claim I/O failure — permission/disk) and not resolvable after re-check${claimAgeNote}`);
          }
          }
        }
      }
    }
    const transcript = new JsonlTranscript(resolvedTranscriptPath, {
      runId: finalRunId,
      agentId,
    });

    // M12-7: validate continuation worktree-reuse inputs before any side effect.
    // A continuation always delivers, and the transition already pinned the base,
    // so reuseWorktree is mutually exclusive with frozenGitHead (which re-pins a
    // freshly-created worktree against the live source HEAD).
    // 第 163 批（TD-371）：会审席谱系克隆是**非交付**的保留工作树——它由会审服务在派发前
    // 建好并钉到本轮快照提交，run 直接采用、跑完不删（终态释放臂在 sessionReuse 路由下本就
    // 不碰树）。会审快照（snapshotGitHead）以**实际执行树**为准：采用的克隆在这里复核实际
    // HEAD，新建的私有克隆由 createReadOnlyClone 钉在它上面；都不要求源仓此刻 HEAD 还是它。
    const consultLineageWorktree = sessionReuse?.mode === "consult_lineage";
    // 第 204 批（TD-310）：lead_workspace 的**只读**复用轮也采用按代私有克隆（与复用槽
    // 同寿，同一代的每轮 cwd 不变）。描述符由派发服务（dispatchRun → prepareLeadWorkspaceClone）
    // 建好/对齐后经 runner 传进来；没有它就 fail closed——绝不退回"每轮一棵链接工作树"
    // （provider 会话续接时 cwd 会不匹配，正是本批要去掉的错位）。
    const leadWorkspaceWorktree = sessionReuse?.mode === "lead_workspace" && readOnly;
    if (leadWorkspaceWorktree && (!reuseWorktree || !snapshotGitHead)) {
      throw new Error("lead_workspace read-only reuse requires reuseWorktree and snapshotGitHead (the per-generation private clone is the execution tree)");
    }
    const adoptedCloneWorktree = consultLineageWorktree || leadWorkspaceWorktree;
    if (snapshotGitHead && (!isCanonicalCommitId(snapshotGitHead) || !readOnly || delivery || frozenGitHead)) {
      throw new Error("snapshotGitHead requires a canonical commit id on a read-only non-delivery run without frozenGitHead");
    }
    if (consultLineageWorktree && (!reuseWorktree || !snapshotGitHead)) {
      throw new Error("consult_lineage routing requires reuseWorktree and snapshotGitHead (the lineage clone is the execution tree)");
    }
    if (reuseWorktree) {
      if (!delivery && !adoptedCloneWorktree) {
        throw new Error("reuseWorktree requires delivery mode (continuation runs deliver a git_commit_v1)");
      }
      if (frozenGitHead) {
        throw new Error("reuseWorktree and frozenGitHead are mutually exclusive (the continuation transition already pinned the base)");
      }
      if (typeof reuseWorktree.path !== "string" || reuseWorktree.path.length === 0) {
        throw new Error("reuseWorktree.path must be a non-empty string");
      }
      if (typeof reuseWorktree.branch !== "string" || reuseWorktree.branch.length === 0) {
        throw new Error("reuseWorktree.branch must be a non-empty string");
      }
      if (adoptedCloneWorktree) {
        // 第 204 批（TD-310，sol #7）：lead_workspace 只读复用克隆除了 HEAD，还要核对身份——
        // 路径必须在 <runDir>/.lead-workspace/clones/ 下、目录名是 lw-<16hex>-e<n>、实际当前
        // 分支等于描述符的分支且等于 wao/<目录名>，叶目录本身与其 .git 都不是链接。
        // 不符 = 拒绝（零 spawn），绝不在一棵来路不明的树上跑。会审谱系克隆的检查与文案不变。
        if (leadWorkspaceWorktree) {
          const rawPath = resolve(reuseWorktree.path);
          const cloneName = basename(rawPath);
          const derivedRoot = leadWorkspaceCloneRootPath(runDir ?? this.config.runDir);
          const derivedPath = join(derivedRoot, cloneName);
          const expectedBranch = `wao/${cloneName}`;
          // sol 新 #6：叶目录身份复核——克隆目录与其 .git 都必须是真实目录（不是符号链接/
          // 联接点），realpath(克隆目录) 与推导路径同一处，git 顶层 realpath 也必须是它。判据
          // 的单一实现在 isolation.js（application/privateClone.js 的 provePrivateClone 用同一
          // 份；core 不能上向 import application，所以这里取 core 的那一份）。
          const leaf = LEAD_WORKSPACE_CLONE_NAME_RE.test(cloneName)
            ? proveCloneLeafIdentity({
              segmentDirs: [
                join(resolve(runDir ?? this.config.runDir), LEAD_WORKSPACE_STORE_DIR),
                derivedRoot,
                rawPath,
                join(rawPath, ".git"),
              ],
              clonePath: rawPath,
              derivedPath,
            })
            : { ok: false, why: "name" };
          let toplevel = null;
          if (leaf.ok) {
            try {
              toplevel = String(
                execFileSync("git", ["rev-parse", "--show-toplevel"], {
                  cwd: reuseWorktree.path,
                  encoding: "utf8",
                  env: gitChildEnv(),
                  stdio: ["pipe", "pipe", "ignore"],
                  windowsHide: true,
                }),
              ).trim();
            } catch {
              toplevel = null;
            }
          }
          const topOk = leaf.ok && toplevel !== null && sameRealPathIdentity(toplevel, derivedPath);
          let actualBranch = null;
          if (topOk) {
            try {
              actualBranch = String(
                execFileSync("git", ["symbolic-ref", "-q", "HEAD"], {
                  cwd: reuseWorktree.path,
                  encoding: "utf8",
                  env: gitChildEnv(),
                  stdio: ["pipe", "pipe", "ignore"],
                  windowsHide: true,
                }),
              ).trim();
            } catch {
              actualBranch = null;
            }
          }
          if (!topOk || reuseWorktree.branch !== expectedBranch || actualBranch !== `refs/heads/${expectedBranch}`) {
            throw new Error(
              "lead_workspace_clone_identity_mismatch: the adopted lead-workspace clone is not at the derived "
              + "per-generation path and branch; refusing to spawn from a wrong tree. Re-issue the dispatch.",
            );
          }
        }
        let adoptedHead = null;
        try {
          adoptedHead = String(
            execFileSync("git", ["rev-parse", "HEAD"], {
              cwd: reuseWorktree.path,
              encoding: "utf8",
              env: gitChildEnv(),
              stdio: ["pipe", "pipe", "ignore"],
              windowsHide: true,
            }),
          ).trim();
        } catch {
          adoptedHead = null;
        }
        if (adoptedHead !== snapshotGitHead) {
          throw new Error(consultLineageWorktree
            ? "consult_lineage_clone_head_mismatch: the adopted lineage clone is not at the consult snapshot commit; "
              + "refusing to spawn from a wrong base. Re-issue the consult round."
            : "lead_workspace_clone_head_mismatch: the adopted lead-workspace clone is not at the dispatch target commit; "
              + "refusing to spawn from a wrong base. Re-issue the dispatch.");
        }
      }
    }

    let worktreeInfo = null;
    let effectiveCwd = agent.cwd;
    let cleanupFn = null;
    // TD-251 W1a：readOnly ephemeral 树的延迟释放路径（停止验证之后处置）。
    let deferredWorktreeRelease = null;

    // M12-6 (P1-A): frozen-base TOCTOU revalidation. When a server-proven
    // frozenGitHead was threaded (MCP dispatch), re-prove the source HEAD equals
    // it AS LATE AS PRACTICAL — immediately before the worktree/spawn that
    // derives the delivery base. No durable run fact has been written yet (the
    // transcript object exists but run.started is appended only after worktree
    // creation), so a mismatch fails CLOSED: no worktree, no provider spawn, no
    // wrong-base DeliveryRef. The message carries no hash/path/argv — only the
    // closed-set label. (The structural pin below additionally defeats a micro-
    // race between this rev-parse and `git worktree add`.)
    if (frozenGitHead) {
      const sourceHead = String(
        execFileSync("git", ["rev-parse", "HEAD"], {
          cwd: agent.cwd,
          encoding: "utf8",
          // TD-236：base head 冻结读取禁用 replace objects（gitChildEnv SSOT）。
          env: gitChildEnv(),
          stdio: ["pipe", "pipe", "ignore"],
          windowsHide: true,
        }),
      ).trim();
      if (sourceHead !== frozenGitHead) {
        throw new Error(
          "frozen_base_mismatch: workspace HEAD moved between the dispatch proof and run start; refusing to spawn from a newer base. Re-prove the workspace (git, or lead_preflight with expectedWorkspaceRoot) and re-issue run_dispatch with the current expectedGitHead.",
        );
      }
    }

    if (reuseWorktree) {
      // M12-7: adopt the retained parent worktree (already transitioned to
      // wao/<childRunId> at the persisted base by prepareContinuationWorktree).
      // No worktree creation, no cleanup — persistent by design. The base-commit
      // capture below re-reads HEAD (which the transition re-pinned to base) so
      // deliveryContext.baseCommit is the persisted base, value-for-value.
      worktreeInfo = { path: reuseWorktree.path, branch: reuseWorktree.branch };
      effectiveCwd = reuseWorktree.path;
    } else if (isolationConfig.type === "worktree") {
      try {
        // 决定 0102：ephemeral 只读轮的树形态改私有克隆（席位写仓库的 git 命令
        // 全部落克隆，不再污染共享仓）；冻结基点照传。其余路径（交付、
        // persistent、sessionReuse、非只读）仍走 createWorktreeFn。
        worktreeInfo = readOnly && isolationConfig.strategy === "ephemeral"
          ? await this.createReadOnlyCloneFn(
            agent.cwd,
            finalRunId,
            snapshotGitHead
              ? { commitish: snapshotGitHead }
              : (frozenGitHead ? { commitish: frozenGitHead } : {}),
          )
          : await this.createWorktreeFn(
            agent.cwd,
            finalRunId,
            // Pin the worktree to the server-proven frozen commit (whenever one is
            // threaded) so a micro-race on the source HEAD cannot silently shift
            // the delivery base. Revalidation above already proved equality at the
            // start of this window; the pin closes the remaining rev-parse→add gap.
            frozenGitHead ? { commitish: frozenGitHead } : {},
          );
        effectiveCwd = worktreeInfo.path;
        if (isolationConfig.strategy === "ephemeral") {
          if (readOnly) {
            // TD-251 W1a：readOnly ephemeral 的删除**不在此组装**——此刻停止验证
            // 还没跑（sol 反例：WAO 终态≠worker 已停）。路径交给 Run 的
            // _deferredWorktreeRelease，在 _runCleanup 的停止验证之后处置。
            deferredWorktreeRelease = worktreeInfo.path;
          } else {
            cleanupFn = () => removeWorktree(worktreeInfo.path);
          }
        }
      } catch (error) {
        // TD-397 复核：下面三条拒绝都发生在中心 runId 占用（claimedSelfRun）之后、
        // 首条持久事实之前。按正常 run.started 路径的同一方式释放占用，否则同一
        // runId 立即重试会撞上未释放的 .g0（要等 600s 过期才自愈）。
        const releaseClaimOnRefusal = () => {
          if (!claimedSelfRun) return;
          releaseRunIdClaim(dir, finalRunId, { nonce: claimNonceSelf });
          claimedSelfRun = false; // 已释放：后续不再重复标记
        };
        if (delivery) {
          // TD-103: delivery mode is fail-closed on worktree creation failure.
          // Do NOT fall back to source checkout — delivery requires an isolated worktree.
          releaseClaimOnRefusal();
          throw new Error(
            `Delivery mode requires an isolated worktree, but worktree creation failed: ${error.message}`,
          );
        }
        if (readOnly) {
          // Round 4 Bundle B: a read-only run plugs the degrade below exactly
          // like delivery above. The declaration promises forced isolation; a
          // source-checkout fallback would silently void both the isolation
          // and the observation authority (worktreePath). Fail-closed typed
          // error at the dispatch preflight — run.started / the declaration /
          // the pending transition have NOT been written yet, so this is a
          // zero-side-effect refusal.
          releaseClaimOnRefusal();
          throw new ReadOnlyWorktreeRequiredError();
        }
        if (error?.code === ISOLATION_ROOT_LINK_CODE) {
          // TD-397: a link/junction at the isolation root is a REFUSAL, not a
          // worktree failure to degrade from. Falling through would spawn the
          // worker in the source checkout — the exact thing isolation exists
          // to prevent. Zero side effects: no run.isolation_failed, no
          // run.started, no spawn (nothing durable has been written yet).
          releaseClaimOnRefusal();
          throw error;
        }
        await transcript.append("run.isolation_failed", { error: error.message });
        // 降级：用原 cwd 继续
      }
    }

    // TD-223（2026-10-07）：backend 创建的临时文件工件（native OAuth 隔离目录）
    // 必须在 run 终态回收。在 spawn 前把 dispose 组合进 cleanupFn 后，下方全部
    // 提前终态路径（pending-rejected / certification-gate / fire-forget-guard /
    // spawn 失败 / submitted-rejected）与 Run 正常终态（this._cleanup）自动覆盖。
    // delivery 验证仍在 cleanup 之后对 delivery commit 进行（与 worktree 删除及
    // 本目录删除均无耦合），相对次序不变。
    cleanupFn = composeBackendDispose(cleanupFn, backend);

    // TD-103 Phase 3A: capture base commit AFTER worktree creation, BEFORE backend spawn.
    // The base commit is the full hash of the worktree's HEAD at creation time.
    let deliveryContext = null;
    if (delivery && worktreeInfo) {
      const baseCommit = String(
        execFileSync("git", ["rev-parse", "HEAD"], {
          cwd: worktreeInfo.path,
          encoding: "utf8",
          stdio: ["pipe", "pipe", "ignore"],
          windowsHide: true,
        }),
      ).trim();
      deliveryContext = {
        mode: "git_commit_v1",
        runId: finalRunId,
        worktreePath: worktreeInfo.path,
        baseCommit,
        allowedPaths: deliveryPrepared.allowedPaths,
        isolation: { type: "worktree", strategy: "persistent" },
        verificationCommands: deliveryPrepared.verification.commands.length > 0
          ? deliveryPrepared.verification.commands : undefined,
        verificationUnavailableReason: deliveryPrepared.verification.unavailableReason
          ?? undefined,
        // M12-6 (FR-05): Lead-authored environment setup commands (optional).
        verificationSetupCommands: deliveryPrepared.verification.setupCommands?.length > 0
          ? deliveryPrepared.verification.setupCommands : undefined,
        // M12-13: per-command execution timeout/budget (optional). Persisted
        // ONLY when declared — absence means "consumer default applies".
        ...(deliveryPrepared.verification.verificationTimeoutMs !== undefined
          ? { verificationTimeoutMs: deliveryPrepared.verification.verificationTimeoutMs }
          : {}),
      };
      // Clean undefined keys
      if (!deliveryContext.verificationCommands) delete deliveryContext.verificationCommands;
      if (!deliveryContext.verificationUnavailableReason) delete deliveryContext.verificationUnavailableReason;
      if (!deliveryContext.verificationSetupCommands) delete deliveryContext.verificationSetupCommands;
    }

    // worktree 路径（若有）作为 backend 的 cwd
    const effectiveAgent = { ...agent, cwd: effectiveCwd };

    const tagsPayload = tags ? parseTags(tags) : undefined;
    const scorecardRules = resolveScorecardRules(scorecard, agent.scorecard, scorecardMode);
    // 决定 0131 §5：任务类型只在已知时写。口径与 runner 的启动失败收口共用同一处
    // （persistedOwnerTaskType）：显式标签 `type=image` 是操作者对这一次运行的声明，
    // 优先于传进来的继承值（会审席、续修、retry 走 taskType 选项）。
    const persistedTaskType = persistedOwnerTaskType(tagsPayload, taskType);

    // 复验 F1：前台自决新 runId 的中心 claim 在首条持久事实（run.started）
    // 落盘即释放——此后同 runId 写者经既有档分支可见本档（窗口内抛错由
    // claimRunIdForWrite 的陈旧抢占兜底，不复验窗口中段逐一挂钩）。
    try {
      await transcript.append("run.started", {
      backend: agent.backend,
      cwd: agent.cwd,
      ...(worktreeInfo ? { worktreePath: worktreeInfo.path, worktreeBranch: worktreeInfo.branch } : {}),
      // 决定 0102：私有克隆形态的绑定事实——resume 的释放处置与回收普查都从
      // 这里读；没有 worktreeForm 的转录一律按链接树处理。
      ...(worktreeInfo?.form === "private_clone"
        ? { worktreeForm: worktreeInfo.form, worktreeBaseCommit: worktreeInfo.baseCommit }
        : {}),
      // TD-262（0063，opus 会审条款）：持久化隔离策略事实——resume 只认此字段
      // 恢复 deferredWorktreeRelease（旧转录缺席 → 不恢复，交普查）；"ephemeral"
      // 由构造保证 = readOnly && 非 sessionReuse（0057 W1a），复用轮/交付轮恒
      // "persistent"。非 worktree 隔离缺席（字节兼容）。
      ...(worktreeInfo && (isolationConfig.strategy === "ephemeral" || isolationConfig.strategy === "persistent")
        ? { worktreeStrategy: isolationConfig.strategy }
        : {}),
      serveUrl: agent.serveUrl,
      model: agent.model,
      // R11-1: the STATIC reasoning policy, recorded unconditionally like
      // `model` above (an audit gap fix — run.started never carried the
      // registry's reasoning before; when the agent has no reasoning the
      // undefined value is dropped by JSON serialization, so ordinary
      // dispatches stay byte-compatible).
      reasoning: agent.reasoning,
      // 决定 0106：providerKey 维恒为 null（provider 通道退役；providerFingerprint
      // 随通道删除）。Unconditional key: a lane serializes an EXPLICIT null
      // ("observed, no provider attached") — deliberately NOT undefined-dropped
      // like `model`/`reasoning` above, so run_continue's drift check can tell
      // a legacy parent (field absent → dimension skipped) from an
      // observed-bare parent (null — a record-side string must NOT be silently
      // adopted). Same tri-state discipline as matchedCertRecord.
      providerKey: null,
      // R10-A: the EXPLICIT override fact — the Lead's own input, never a
      // secret. `model` above already reflects the synthesized policy (the
      // synthesis precedes this append); modelOverride lets an auditor tell
      // "the registry was changed" apart from "one dispatch overrode it".
      // Absent for ordinary dispatches (byte-compatible run.started payload).
      ...(modelOverride !== null && modelOverride !== undefined
        ? { modelOverride }
        : {}),
      // R11-1: the explicit reasoning-override fact, symmetric to modelOverride
      // (and symmetric to `reasoning` above: the synthesized policy rides the
      // unconditional key, this field marks that THIS dispatch overrode it).
      // Absent for ordinary dispatches (byte-compatible run.started payload).
      ...(reasoningOverride !== null && reasoningOverride !== undefined
        ? { reasoningOverride }
        : {}),
      // 0045 §1.3 角色钉住：派发时刻的角色事实（registry 声明路径 + 正文
      // sha256）。resume 从此钉重建并校验——改注册表指向或改角色文件后续跑
      // fail-closed，不再静默换身份。无角色派发缺席（字节兼容）。
      ...(rolePin ? { rolePin } : {}),
      // TD-221 Owner 裁定 B+小修（2026-10-07）：注册表级 agent.args 是
      // --add-dir 逃生门的合法形态（配最窄目录纪律）；留痕小修把"这次派发
      // 带了哪些 args"记成 transcript 事实——count + 规范化数组 sha256 指纹
      // + addDirs 的目录路径（--add-dir 的暴露面是安全相关事实，路径本身进
      // 档案；args 可含其他任意旗标/敏感值，故只记指纹不记原值）。无 args
      // 派发缺席（字节兼容）。
      ...(Array.isArray(agent.args) && agent.args.length > 0
        ? { agentArgs: summarizeAgentArgs(agent.args) }
        : {}),
      // 0045 §1.4/W4d：派发目标解析注记（alias 与 explicit 同款执行——envelope
      // agentId=车道键即接线条目，无需再记过渡接线字段）。explicit 额外带
      // fresh 原因注记（R3 裁定⑥；前台 CLI 本就一次性进程天然 fresh）。
      ...(resolvedTarget && (resolvedTarget.source === "explicit" || resolvedTarget.source === "alias")
        ? {
          laneId: resolvedTarget.laneId ?? null,
          roleId: resolvedTarget.roleId ?? null,
          resolvedFrom: resolvedTarget.source,
          lanesSha256: resolvedTarget.lanesSha256 ?? null,
          // 决定 0114 修订：只有真正开新身份（first 轮）才记 fresh；续修子运行
          // （turn:resume）实际接回同一 provider 会话，不得记成换新身份。
          ...(resolvedTarget.source === "explicit" && !(sessionReuse && sessionReuse.turn === "resume")
            ? { sessionReuseDecision: "fresh_identity_transition" }
            : {}),
        }
        : {}),
      scorecardConfigured: Boolean(scorecardRules),
      ...(tagsPayload ? { tags: tagsPayload } : {}),
      ...(persistedTaskType !== null ? { taskType: persistedTaskType } : {}),
      ...(retryOf ? { retryOf } : {}),
      // TD-190 D2-②a：首事件落档有界桶归属事实（与 run.background_submitted
      // 同款；worktree 派发的 cwd 经 R4 回溯到所属仓根）。
      // D2-②b：后台 run 首事件（background_submitted）已带权威归属事实且与
      // 桶位置一致——沿用同一事实（不二次推导造成同转录两份事实分叉）；
      // 前台新建转录无首事件事实 → 按本进程视角推导（与上方桶决定同源）。
      // 验收批 M1：自决新桶时事实=同一 identity+最终写位（与桶永不分叉）；
      // 非自决（父进程已定/既有档）沿用首事件事实，缺档才按本进程视角推导。
      project: selfWrite
        ? projectFactForWrite(selfWrite.identity, selfWrite.write)
        : (readFirstProjectFact(transcript.filePath) ?? projectFactFromCwd(typeof agent?.cwd === "string" ? agent.cwd : "")),
      ...(deliveryContext ? {
        delivery: {
          mode: deliveryContext.mode,
          baseCommit: deliveryContext.baseCommit,
          allowedPaths: deliveryContext.allowedPaths,
          ...(deliveryContext.verificationCommands
            ? { verificationCommands: deliveryContext.verificationCommands }
            : { verificationUnavailableReason: deliveryContext.verificationUnavailableReason }),
          // M12-6 (FR-05): persist Lead-authored setup commands so resume and the
          // exact verifier restore the same environment contract. Absent when
          // none declared (event shape unchanged for ordinary deliveries).
          ...(deliveryContext.verificationSetupCommands
            ? { verificationSetupCommands: deliveryContext.verificationSetupCommands }
            : {}),
          // M12-13: persist the per-command execution timeout/budget so resume
          // and the exact verifier restore the same budget. Absent when not
          // declared (event shape unchanged for ordinary deliveries).
          ...(deliveryContext.verificationTimeoutMs !== undefined
            ? { verificationTimeoutMs: deliveryContext.verificationTimeoutMs }
            : {}),
          // TD-103 Phase 3A: persist resolved scorecardRules inside delivery
          // metadata so resume restores the exact same gate. Ordinary runs
          // (no delivery) keep their original event shape unchanged.
          ...(scorecardRules ? { scorecardRules } : {}),
        },
      } : {}),
    });
    } finally {
      if (claimedSelfRun) releaseRunIdClaim(dir, finalRunId, { nonce: claimNonceSelf });
    }
    // Round 4 Bundle B: the read-only DECLARATION durable fact — written at
    // start, exactly once (the append is an idempotent CAS, so the foreground
    // and runner paths share ONE single write point). Empty bounded payload:
    // the envelope IS the fact. Its presence in a snapshot is what mounts the
    // advisory readOnlyObservation in the activity projection; it never gates
    // anything.
    if (readOnly) {
      await transcript.appendReadOnlyDeclared();
    }
    // 决定 0102：Run 构造之前退出的路径（pending 被拒、认证门、fire-and-forget
    // 护栏、spawn 失败）没人认领 deferredWorktreeRelease，私有克隆在此走共用处置
    // 原语（先查后删）。前三条还没起 worker；spawn 失败没有可核验的句柄，照旧
    // 直接处置（TD-262 起如此）。best-effort：清理失败不改变退出事实。
    const disposeCloneOnEarlyExit = async () => {
      if (!deferredWorktreeRelease) return;
      try {
        await disposeReadOnlyClone({
          clonePath: deferredWorktreeRelease,
          branch: worktreeInfo.branch,
          baseCommit: worktreeInfo.baseCommit,
          sourceCwd: agent.cwd,
          transcript,
        });
      } catch { /* 清理失败如实留给普查 */ }
    };
    const pendingResult = await this._transition(transcript, null, "pending", STATE_CHANGE_REASON.created);
    // TD-99：若 pending rejected（runId 已有终态——如同 runId 复用旧终态 transcript），
    // 不得 spawn backend，立即报已有终态。
    if (!pendingResult.accepted) {
      if (cleanupFn) await safeCleanup(cleanupFn, transcript);
      await disposeCloneOnEarlyExit();
      throw new Error(`Cannot start run ${finalRunId}: transcript already in terminal state "${pendingResult.state}" (first-terminal-wins)`);
    }

    // backend 已在前面（role-contract capability 决策前）由 this.backendFor(agent)
    // 创建一次，这里复用——它只在 spawn 时才读 agent.cwd/binary，所以与 effectiveAgent
    // 选出的实例一致。

    // P1-1 认证新鲜度强制门（opt-in，06-18 事故教训"调度安全不能建立在模型行为假设上"）。
    // 启用时：读 runDir/reliability-summary.json，校验目标 worker。
    // 放行阈值（owner 决策 2026-06-24）：core 全过即放行 —— status ∈ {certified, conditional}。
    //   certified = core+strict+ops 全过；conditional = core 全过、strict/ops 部分。
    //   strict（command/file）是能力画像不是安全闸；core（completion/answer/sentinel）才是安全底线。
    //   draft-only（core 部分过）/rejected（core 失败）= 拒绝。
    // 身份（TD-131 → R23-C 四元组）：记录的 backend/modelId/providerKey
    //   （providerID 双侧声明时同比对；providerKey 记录侧 undefined = legacy 跳过、
    //   显式 null = 已观察无接入方）必须与当前 registry 该 agent 的配置一致
    //   （matchedCertRecord SSOT，与显示层投影共用）——改配置换 backend/model
    //   后不重跑 reliability，旧组合的认证不得放行。不匹配 → 按未认证拒绝，
    //   固定文案（不回显 summary/registry 值——磁盘数据可能被改）。
    // 新鲜度（TD-132 → R23-C §2）：按 per-worker 的 lastFullHealthyRunAt 判
    //   （仅 full-scope 且全绿的 case 才刷新，scripts/reliability/certification.mjs
    //   写入）；legacy 记录缺该字段 → 回落 lastHealthyRunAt。缺失/不可解析 →
    //   fail-closed 拒绝。旧判据读整份 summary 的 generatedAt——重考任一 worker 即
    //   刷新全本台账，其余 worker 的陈旧认证被"洗白"；且 generatedAt 缺失/不可解析
    //   时旧逻辑竟放行。
    // 例外：w.manualOverride === "cleared" 时强制放行（owner 手动背书，绕过
    //   status/身份/新鲜度——人判断优先；TD-131/132 前后语义不变）。
    // opt-in 默认关：不破坏现有测试/使用；CI 或监督派发场景显式启用。
    const DISPATCHABLE = new Set(["certified", "conditional"]);
    if (requireCertified) {
      const summaryPath = join(dir, "reliability-summary.json");
      let summary = null;
      try { summary = JSON.parse(readFileSync(summaryPath, "utf8")); } catch { /* 缺 summary = 未认证 */ }
      // 0045 R5（W4a）：双空间选择——席位键精确命中优先（manualOverride 坐记录上），
      // 未命中按事实匹配扫描（车道键台账的键=指纹，席位名查不到）。
      const w = selectCertRecord(summary, agent, agentId);
      const reasons = [];
      if (!summary) reasons.push("reliability-summary.json 不存在");
      else if (!w) reasons.push(`worker "${agentId}" 未在 reliability-summary 中`);
      else if (w.manualOverride === "cleared") {
        // owner 手动背书，放行（不检查 status / 身份 / 新鲜度——人判断优先）
      } else if (!matchedCertRecord(agent, w)) {
        reasons.push("认证身份不匹配（summary 记录与当前 registry 配置的 backend/modelId/providerID/providerKey 不一致，认证不可继承，需按当前配置重新认证）");
      } else if (!DISPATCHABLE.has(w.status)) {
        reasons.push(`status=${w.status}（需 core 全过：certified/conditional，或 manualOverride=cleared）`);
      } else {
        // R23-C §2：新鲜度读 lastFullHealthyRunAt（仅全量 scope 且全绿才刷新——
        // delta 全绿不得洗白全量口径的派发新鲜度）。半迁移兼容：legacy summary
        // 缺该字段（undefined）→ 回落旧判据 lastHealthyRunAt；显式 null（记录侧
        // 无条件写：从未全量绿）→ fail-closed。文案锚点（无新鲜认证/认证已过期）
        // 与既有断言保持一致；字段名如实标注实际读取的字段。过期 reason 只展示
        // 天数，绝不回显磁盘时间戳原文。
        const freshnessRaw = w.lastFullHealthyRunAt === undefined ? w.lastHealthyRunAt : w.lastFullHealthyRunAt;
        const freshnessField = w.lastFullHealthyRunAt === undefined ? "lastHealthyRunAt" : "lastFullHealthyRunAt";
        const healthyAtMs = typeof freshnessRaw === "string" ? new Date(freshnessRaw).getTime() : Number.NaN;
        if (!Number.isFinite(healthyAtMs)) {
          reasons.push(`无新鲜认证（该 worker 的 ${freshnessField} 缺失或不可解析，按未认证处理——请重跑 reliability 认证）`);
        } else {
          const ageDays = (Date.now() - healthyAtMs) / 86_400_000;
          if (ageDays > certFreshnessDays) {
            reasons.push(`认证已过期（${freshnessField} 距今 ${Math.round(ageDays)}天 > ${certFreshnessDays}天）`);
          }
        }
      }
      if (reasons.length > 0) {
        await transcript.append("run.error", { phase: "certification-gate", agentId, reasons });
        await this._transition(transcript, "pending", "failed", STATE_CHANGE_REASON.certification_gate);
        if (cleanupFn) await safeCleanup(cleanupFn, transcript);
        await disposeCloneOnEarlyExit();
        throw new Error(
          `Refused dispatch: worker "${agentId}" did not pass core certification — ${reasons.join("; ")}. `
          + `Run \`npm run reliability -- --agent ${agentId}\` to certify, or set manualOverride:"cleared" if owner-backed. `
          + `(06-18 lesson: dispatch safety must not rely on model-behavior assumptions). See docs/team-roles.md.`
        );
      }
    }

    // P0-1 护栏（审计 P0 / TD-39 / 2026-06-18 事故）：
    // fire-and-forget + sessionOutlivesProcess 的 backend = 孤儿 session（不经 waitForCompletion
    // 内的三层防线）= 06-18 事故路径。CLI 已在 P2 改为路由 --background runner 托管（不再裸 fire-and-forget），
    // 此处保留作**深度防御**：直接编程调 RunManager（绕过 CLI）仍不可造孤儿。按 backend 属性判定（runtime-agnostic）。
    if (fireAndForget && backend.sessionOutlivesProcess) {
      await transcript.append("run.error", {
        phase: "fire-and-forget-guard",
        backend: agent.backend,
      });
      await this._transition(transcript, "pending", "failed", STATE_CHANGE_REASON.fire_forget_guard);
      if (cleanupFn) await safeCleanup(cleanupFn, transcript);
      await disposeCloneOnEarlyExit();
      throw new Error(
        `Refused fire-and-forget spawn: backend "${agent.backend}" holds sessions outside the WAO process `
        + `(sessionOutlivesProcess=true). Without an owner driving waitForCompletion, this run would bypass `
        + `the token-budget gate, event polling, and cleanup abort — the exact path of the 2026-06-18 quota-drain `
        + `incident (7.4h runaway session). Either call waitForCompletion, or use the detached background runner `
        + `(\`run --background\`) which owns the lifecycle. See docs/incidents/2026-06-18-glm-quota-drain.md + TD-39.`
      );
    }

    // TD-54 修复（spawn-failure race）：prompt.sent 必须在 backend.spawn 之前持久化。
    // 原 bug：prompt.sent 写在 spawn 之后（下方 line ~206），spawn 失败时 RunManager.start
    // 先写 terminal failed（spawn_error）再 throw，prompt.sent 永远不会从这里写——
    // 靠 backgroundRunner 的 writeStartupFailureTranscript 兜底，但那时 failed 已落盘，
    // 测试（及任何轮询 transcript 的消费者）可能在 failed 之后、prompt.sent 之前快照，
    // 拿不到 prompt。修复：spawn 前先写 prompt.sent {prompt}（不含 messageId，spawn 前还没有），
    // spawn 成功后再写第二条含 messageId/admittedSeq 的 prompt.sent（ProcessBackend 家族该值
    // 为 undefined，序列化丢键——第二写与首写同样裸落盘）；resume/retry 自 R13-C 起用
    // findLatestBound 取最后一条绑定记录（resume 流取 messageId 的同一纪律）。
    await transcript.append("prompt.sent", { prompt });

    let result;
    try {
      result = await backend.spawn(effectiveAgent, {
        // 第 157 批：worker 收到的本轮用户消息末尾带交付验证清单（无验证命令时与
        // prompt 逐字节相同）；prompt.sent 上一条仍只记 Lead 的原始正文。
        prompt: taskPrompt,
        roleContract,
        resolvedCredentials,
        // M11-11C: opaque reuse routing → backend compiles --session-id/--resume.
        // Absent for non-reusable runs (backends ignore the field).
        // §3.6/R2: resume turns additionally carry the transcript-recovered
        // provider session id (in-process only — never argv); null on first turns.
        ...(sessionReuse ? { sessionReuse, priorProviderSessionId } : {}),
        ...(deliveryContext ? { deliveryMode: true } : {}),
        // M12-16: correctable → backend spawns with a piped stdin + stream-json
        // input and attaches sendCorrection to the handle. Absent = byte-compatible.
        ...(correctable ? { correctable: true } : {}),
      });
    } catch (error) {
      await transcript.append("run.error", { phase: "spawn", error: error.message });
      await this._transition(transcript, "pending", "failed", STATE_CHANGE_REASON.spawn_error);
      if (cleanupFn) await safeCleanup(cleanupFn, transcript);
      // TD-262（0062 审核轮，opus 实锤）：readOnly ephemeral 轮 spawn 失败时 Run
      // 未构造、deferredWorktreeRelease 无人认领——树永久泄漏（2026-10-11 kimi
      // serve 死亡两连失败实锤）。决定 0102 起这棵树是私有克隆，走共用处置；交付
      // 轮不动（spawn 失败的交付树按既有语义保留取证）。
      await disposeCloneOnEarlyExit();
      throw error;
    }
    await transcript.append("session.created", {
      backend: result.backend,
      backendSessionId: result.backendSessionId,
      serveUrl: agent.serveUrl,
      // TD-265：会话 id 是 provider 原生 id 的本机进程式后端另报承载会话的进程，
      // stop 据此找到要击杀的进程树（proc_<pid> 占位 id 的后端不需要）。
      ...(Number.isInteger(result.hostPid) && result.hostPid > 0 ? { hostPid: result.hostPid } : {}),
    });
    // spawn 成功后补写带 messageId/admittedSeq 的 prompt.sent（serve 型 resume 流需要 messageId）。
    // 此时已过 spawn 失败分支，不会产生"terminal 先于 prompt.sent"的 race。
    await transcript.append("prompt.sent", {
      messageId: result.messageId,
      admittedSeq: result.admittedSeq,
      prompt,
    });
    await transcript.append("run.submitted", {});
    const submittedResult = await this._transition(transcript, "pending", "submitted", STATE_CHANGE_REASON.spawned);
    // TD-99：若 submitted rejected（spawn 期间外部写了终态，如 stop/abort），best-effort
    // abort 新 handle、执行 cleanup、不注册 activeRuns、抛明确错误。
    if (!submittedResult.accepted) {
      try { await result.abort?.(); } catch { /* best-effort */ }
      if (cleanupFn) await safeCleanup(cleanupFn, transcript);
      throw new Error(`Run ${finalRunId} became terminal "${submittedResult.state}" during spawn (first-terminal-wins); new handle aborted`);
    }

    const run = new Run({
      runId: finalRunId,
      agentId,
      agent,
      backend,
      handle: result,
      transcript,
      result,
      config: this.config,
      onRemove: () => this.activeRuns.delete(finalRunId),
      cleanup: cleanupFn,
      effectiveCwd,
      scorecardRules,
      deliveryContext,
      packageDeliveryFn: this.packageDeliveryFn,
      verifyDeliveryFn: this.verifyDeliveryFn,
      correctable,
      acknowledgesCorrections: backend.acknowledgesCorrections === true,
      readOnlyDeclared: readOnly,
      // TD-251 W1a：readOnly ephemeral 树延迟释放（_runCleanup 停止验证之后）。
      deferredWorktreeRelease,
      // 决定 0102：私有克隆的形态与冻结基点随 deferredWorktreeRelease 一起传
      // （_releaseDeferredWorktree 的处置分支按形态分流）。
      ...(worktreeInfo?.form === "private_clone"
        ? { deferredWorktreeForm: "private_clone", deferredWorktreeBaseCommit: worktreeInfo.baseCommit }
        : {}),
      // provider 会话复用（2026-09-21）：复用 run 需要把 wire 上观察到的运行时
      // 第 165 批：运行中尽早绑定 provider 会话（run.provider_session_bound），
      // 流结束仍有兜底补记（见 Run 的 early/late-bind 段）。
      sessionReuse,
      // 终态自动回收"不在使用中"门的运行存储根（resume 与 start 同一解析）。
      runsRoot: dir,
    });
    this.activeRuns.set(finalRunId, run);
    this._ensureSigintHandler();
    return run;
  }

  async resume(runId, options = {}) {
    const { runDir } = options;
    // 同 start 的 lanesMerge 契约（缺席=本安装车道表；null 只留给
    // 对象注入缝的自包含语义）。
    const lanesMerge = options.lanesMerge;
    const dir = resolve(runDir ?? this.config.runDir);
    // D2-②b：读侧解析链（桶/平铺/全桶扫描）；未命中回落平铺形状（readTranscript
    // 空 → 上方既有 null 语义）。
    const transcript = new JsonlTranscript(resolveTranscriptPath(dir, runId), {
      runId,
      agentId: "unknown",
    });
    const events = await readTranscript(transcript.filePath);
    if (events.length === 0) {
      return null;
    }
    transcript.context.agentId = events[0]?.agentId ?? "unknown";
    // TD-377：续读点/认领守卫取整个快照的最大 seq（不取末条的 seq——转录允许
    // 乱序追加；认领的 expectedLastSeq 必须与锁内实读同一取法）。
    const seqAtRead = findLastEventSeq(events);
    transcript.seq = seqAtRead;

    // R18 (TD-128 W3)：resume 的终态门改绑定过滤（R15 范式——
    // `findState(events.filter(bound))`，runDelivery.js:364 / sessionReuse.js
    // R15 同款）。注册危害：外 run 伪 running 尾条可把 terminal run 的 resume
    // 拒绝翻成接续（findState 末条胜出）；反向的伪 terminal 尾条误拒合法续接。
    // 绑定后状态只由本 run 自身事件计算。
    // legacy 衔接（R15"不可归属按 busy/拒绝"语义）：全无信封的 pre-envelope
    // transcript 过滤为零事件 → findState([]) = "pending" → 过终态门后由下方
    // R13-C 绑定 session/run.started 读取落入既有 return null 拒绝——与修复前
    // 在终态门拒绝（null）同一外部结果（legacy resume 本就自 R13-C 起拒绝，
    // 见 resumeBoundRead.test.js R13C-RESUME-5），仅拒绝门位置不同。
    const state = findState(events.filter((e) => e && e.runId === runId));
    if (TERMINAL_STATES.includes(state)) {
      return null;
    }

    // R13-C (TD-127 family sweep, auditor P2-1): resume's session/run.started
    // reads are BOUND to this runId and keep their FIRST-match order — the
    // established resume discipline (the authoritative facts are the FIRST
    // appends; a tail append must never hijack attach/replay). The old unbound
    // events.find trusted ANY line of the right type: auditor probe showed a
    // tail-appended foreign prompt/session driving resume (a cross-runId
    // forged prompt.sent got re-spawned verbatim by the replay branch).
    // Legacy no-envelope transcripts (events without runId) no longer match →
    // resume returns null here — the lane's existing refusal shape
    // (Lead-accepted R13-C; same semantics as R12-C C-5).
    const session = findFirstBound(events, "session.created", runId);
    const runStarted = findFirstBound(events, "run.started", runId);
    if (!session?.backendSessionId || !runStarted) {
      return null;
    }
    // 第 165 批（TD-394）：correctable 是派发首事件里的稳定事实。resume 起新进程
    // 时必须把它恢复出来——否则 run_correct 会受理一个没人消费的请求。能力仍以
    // 当前已构造的后端声明为准（下方 backend 解析之后合并）。
    const submittedCorrectable = findFirstBound(events, "run.background_submitted", runId)?.correctable === true;

    // 第 163 批（TD-371）：会审谱系席（绑定的 run.session_reuse 记着 consult_lineage）的
    // 恢复身份无法从转录证明——不透明 UUID、谱系根与代数都不在转录里，重放只会把本席简报
    // 送进一个新的 provider 会话，kimi 的会话完成后也会落进普通删除分支。拒绝重放（零
    // respawn、转录字节不变）；Lead 用 fresh 重开这一席。
    if (events.some((e) => e && e.type === "run.session_reuse" && e.runId === runId && e.mode === "consult_lineage")) {
      throw new Error(
        "resume_refused (consult_lineage_not_replayable): this consult seat belongs to a provider-session lineage whose "
        + "identity cannot be proven from the transcript; replaying it would start a different session. "
        + "Re-run the consult round (fresh:true opens a new branch).",
      );
    }

    // 只读 resume 的唯一事实源：本 run 绑定的 run.read_only_declared（start 恰
    // 一次写入的 durable 事实，findFirstBound 同款 runId 绑定读法）。不从角色、
    // 注册表、prompt 或隔离策略推断。
    const resumeReadOnlyDeclared = findFirstBound(events, "run.read_only_declared", runId) !== undefined;

    const registryPath = resolve(options.registry ?? this.config.registry);
    const loaded = await this._readRegistryWithGuidance(registryPath, lanesMerge);

    // TD-103 Phase 3A audit: reconstruct delivery context from run.started for resume.
    // Must validate BEFORE spawn/attach: use SSOT prepareDeliveryRequest + prove worktree state.
    const deliveryContext = _reconstructDeliveryContext(runStarted, runId);
    if (runStarted.delivery && !deliveryContext) {
      // Transcript says delivery mode but context is malformed/missing — fail closed.
      return null;
    }
    let resumeDeliveryPrepared = null;
    if (deliveryContext) {
      // Full fail-closed validation: re-validate the delivery request through SSOT,
      // then prove the worktree is still a persistent linked worktree at the correct
      // branch and base commit. This prevents resume from spawning into a stale or
      // missing worktree, or using a corrupted delivery context.
      try {
        resumeDeliveryPrepared = prepareDeliveryRequest({
          mode: deliveryContext.mode,
          allowedPaths: deliveryContext.allowedPaths,
          ...(deliveryContext.verificationCommands
            ? { verificationCommands: deliveryContext.verificationCommands }
            : { verificationUnavailableReason: deliveryContext.verificationUnavailableReason }),
          ...(deliveryContext.verificationSetupCommands
            ? { verificationSetupCommands: deliveryContext.verificationSetupCommands }
            : {}),
          // M12-13: re-validate the persisted per-command execution budget
          // through the SAME SSOT. A malformed persisted value makes resume
          // refuse (null) BEFORE any transcript append / spawn / attach /
          // packaging — the persisted value is authoritative and must survive
          // resume exactly as declared.
          ...(deliveryContext.verificationTimeoutMs !== undefined
            ? { verificationTimeoutMs: deliveryContext.verificationTimeoutMs }
            : {}),
        }, { persisted: true });
        proveLinkedWorktree(deliveryContext);
      } catch {
        // Validation failed — do not spawn/attach
        return null;
      }
    }

    // TD-103 audit: for delivery runs, the agent cwd must be the worktree path,
    // NOT the source repo (runStarted.cwd is the source repo). Non-delivery runs
    // keep using runStarted.cwd as before.
    // TD-262（0063，opus/sol 会审合订）：ephemeral 只读轮的 resume 恢复——资格只认
    // run.started 持久化的 worktreeStrategy 事实（"ephemeral" 由构造保证=readOnly
    // && 非 sessionReuse；复用轮/交付轮恒 persistent——旧转录无此字段不恢复，交
    // 普查）。树缺失即拒绝 resume：只读隔离合同不可在源仓兑现（fail-closed，零
    // 转录写入）。执行位置=隔离树（修"resume 后 worker 跑在源仓"旧缺陷）；Run 的
    // agent 保持源仓解析（agent.cwd 供分支回收 git 操作）。
    const ephemeralWorktree = !deliveryContext && runStarted.worktreeStrategy === "ephemeral"
      && typeof runStarted.worktreePath === "string" && runStarted.worktreePath.length > 0
      ? runStarted.worktreePath : null;
    // 决定 0102：私有克隆的形态与冻结基点随 deferredWorktreeRelease 一起从
    // run.started 恢复；没有 worktreeForm 的旧转录 = 链接树，恒 null 走原路径
    //（含 0062 的分支回收）。
    const ephemeralCloneForm = ephemeralWorktree && runStarted.worktreeForm === "private_clone"
      ? "private_clone" : null;
    const ephemeralCloneBaseCommit = ephemeralCloneForm && typeof runStarted.worktreeBaseCommit === "string"
      ? runStarted.worktreeBaseCommit : null;
    if (ephemeralWorktree && !existsSync(ephemeralWorktree)) {
      throw new Error(
        `resume_refused: ephemeral worktree missing (${runStarted.worktreePath}) — `
          + `the read-only isolation contract cannot be honored in the source checkout; `
          + `collect late output then prune this run instead of resuming`,
      );
    }
    // 只读 resume 的执行位置补口：带会话复用的只读运行是 persistent 树，此前
    // resume 只回 ephemeral 树——persistent 只读轮的续跑会跑回源仓。改为：只读
    // run（绑定声明在场）只要 run.started 记了 worktreePath，就在那棵树里执行
    //（spawn 时覆写 cwd，Run 的 agent 仍按源仓解析，与 ephemeral 现有做法一致）；
    // 树不在拒绝 resume（报错形状照 ephemeral 那条）。非只读运行的行为不变。
    // ephemeral 树是本门的子集（同一 worktreePath，缺失已被上方具名拒绝先拦）。
    const readOnlyWorktree = resumeReadOnlyDeclared && !deliveryContext
      && typeof runStarted.worktreePath === "string" && runStarted.worktreePath.length > 0
      ? runStarted.worktreePath : null;
    if (readOnlyWorktree && !existsSync(readOnlyWorktree)) {
      throw new Error(
        `resume_refused: read-only worktree missing (${runStarted.worktreePath}) — `
          + `the read-only isolation contract cannot be honored in the source checkout; `
          + `collect late output then prune this run instead of resuming`,
      );
    }
    const resumeCwd = deliveryContext ? deliveryContext.worktreePath : runStarted.cwd;
    // 执行位置（replay spawn 的 agent.cwd 覆写）：ephemeral 轮 =隔离树；只读
    // persistent 轮 =run.started 记下的那棵树（上方 readOnlyWorktree）；其余沿
    // 既有语义。getAgent/Run.agent 仍按 resumeCwd（源仓）解析。
    // 0045 W4d（R5 §1.3）：重键前档案的 envelope agentId=席位名，注册表已无此键——
    // getAgent 的 Unknown 信号转固定文案具名拒绝（不裸抛、不静默换道）。mock 注册
    // 表可无 listAgents——以 getAgent 本身为准（诚实信号），不做前置键扫描。
    let agent;
    try {
      agent = loaded.getAgent(transcript.context.agentId, { cwd: resumeCwd });
    } catch (e) {
      if (String(e?.message ?? "").includes("Unknown agent")) {
        throw new Error(
          "legacy_dispatch_unsupported: this run's envelope agentId predates the lane-keyed registry "
          + `(recorded "${transcript.context.agentId}"); cross-era resume is refused by 0045 §1.3 — start a new dispatch instead`,
        );
      }
      throw e;
    }
    // TD-198 (2026-10-03): legacy transcripts may carry a RELATIVE run.started
    // cwd (recorded before start-side normalization). Normalize through the
    // SAME authority as start — resolve() here has exactly the semantics the
    // spawn below would apply to a relative cwd anyway (resolved against the
    // resuming process's cwd), so this changes no behavior while making the
    // resumed run's cwd an absolute, ownership-provable path. Delivery resumes
    // already carry an absolute worktreePath and are idempotent here.
    {
      const predictedResumeCwd = resolvePredictedDispatchCwd({ explicitCwd: resumeCwd, agentCwd: agent.cwd });
      if (predictedResumeCwd !== null && predictedResumeCwd.path && predictedResumeCwd.path !== agent.cwd) {
        agent = { ...agent, cwd: predictedResumeCwd.path };
      }
    }
    // R10-C C-1: rebuild the per-dispatch model override from run.started — the
    // SAME authoritative source the delivery context above is rebuilt from.
    // run.started.modelOverride is the durable fact that THIS dispatch carried
    // --model; resume re-reading the registry alone would run the back half of
    // the run on the registry model with no model-switch fact anywhere in the
    // transcript. Same
    // synthesis and shape gate as start: present-and-valid → only .id is
    // replaced (every sibling field survives); present-but-INVALID (a corrupt
    // or tampered persisted fact) → fail closed: return null exactly like a
    // malformed delivery context — never spawn a model the transcript does not
    // license. Absent → the registry model, byte-compatible with the old face.
    const resumeModelOverride = runStarted.modelOverride;
    if (resumeModelOverride !== null && resumeModelOverride !== undefined) {
      if (!isValidModelOverride(resumeModelOverride)) return null;
      agent = { ...agent, model: { ...(agent.model ?? {}), id: resumeModelOverride } };
    }
    // R11-1: rebuild the per-dispatch reasoning effort override from the SAME
    // run.started authority (the R10-C C-1 precedent, one fact later). Without
    // this, a resumed run dispatched with --reasoning would silently
    // run the back half on the registry effort with no override fact anywhere
    // in the transcript — the exact R10-C C-1 accident class. Same synthesis
    // and shape gate as start: present-and-in-the-closed-set → only `.effort`
    // is replaced; present-but-INVALID (a corrupt/tampered persisted fact) →
    // fail closed: return null, zero re-spawns. Absent → the registry
    // reasoning, byte-compatible with the old face.
    const resumeReasoningOverride = runStarted.reasoningOverride;
    if (resumeReasoningOverride !== null && resumeReasoningOverride !== undefined) {
      if (!isValidReasoningOverride(resumeReasoningOverride)) return null;
      agent = { ...agent, reasoning: { ...(agent.reasoning ?? {}), effort: resumeReasoningOverride } };
    }

    // b158a（续修与恢复条款；修复一文案收口）：恢复时当前**生效配置**的四轴
    // 必须与该运行 run.started 记下的一致——不一致按具名原因拒绝恢复，不用新
    // 配置跑后半程（恢复轮换模型/换 backend 的静默漂移面）。检查无条件
    // 执行：停用合并时比的是条目自带的四轴（自包含注册表同样不许漂移）；带
    // override 的运行，override 重建已把记录的轴盖回当前 agent，其余轴仍比对。
    // 两种拒因分开：①run.started 没有记录 reasoning（老转录无证据——缺证据
    // 不猜当时的 effort）；②四轴确实变了。只列轴名，不列值（值是配置来源的
    // 自由文本）；比对用 dispatchResolution 的 axesEqual（null 归一）。
    {
      const recordedAxes = agentAxes({
        backend: runStarted.backend,
        model: runStarted.model,
        reasoning: runStarted.reasoning,
      });
      const currentAxes = agentAxes(agent);
      const differingAxes = ["backend", "modelId", "providerID", "effort"]
        .filter((axis) => recordedAxes[axis] !== currentAxes[axis]);
      if (differingAxes.length > 0) {
        const reasoningNotRecorded = differingAxes.length === 1
          && differingAxes[0] === "effort"
          && (runStarted.reasoning === undefined || runStarted.reasoning === null)
          && currentAxes.effort !== null;
        throw new Error(
          reasoningNotRecorded
            ? "resume_refused (reasoning_not_recorded): run.started did not record this run's "
              + "reasoning.effort (pre-recording transcript) while the current effective "
              + "configuration declares one — WAO does not guess the recorded effort; "
              + "start a new run instead of resuming"
            : "resume_refused (worker_configuration_changed): the current effective "
              + "configuration's lane axes differ from what run.started recorded for this run "
              + "(differing axes: " + differingAxes.join("/") + ") — the back half must not run on a "
              + "new configuration; restore the recorded axes or start a new run instead",
        );
      }
    }

    // M11-5 Package A2：获取 backend 一次，前置到角色合同决策前——决策由
    // backend 能力（supportsRoleContract）驱动，不认识 runtime 名称。该 backend
    // 实例在下方 spawn/attach 复用。
    const backend = this.backendFor(agent);
    // 第 165 批（TD-394）：resume 恢复在途纠偏通道。首事件说这条运行有通道、
    // 当前后端却不再声明能力时 fail-closed——不起进程、不改转录，绝不让
    // run_correct 受理没人消费的请求。
    const resumeCorrectable = submittedCorrectable && backend.supportsInFlightCorrection === true;
    if (submittedCorrectable && !resumeCorrectable) {
      throw new Error(
        "resume_refused (correctable_channel_unavailable): this run was dispatched with an in-flight "
        + "correction channel, but the selected backend no longer declares supportsInFlightCorrection — "
        + "a resumed run could not consume run_correct requests. Start a new run.",
      );
    }

    // M11-9 CTO closeout: validate backend policy BEFORE any transcript append
    // or spawn on the resume path (same as start). FAIL-CLOSED only when a
    // structured policy is present. R10-C: the rebuilt override (C-1) rides the
    // same hint-appending wrapper as start, so a resumed run whose
    // inherited model cannot be expressed gets the --model-naming sentence too.
    // R11-1: the rebuilt reasoning override rides the same wrapper with its own
    // shape (a resumed --reasoning dispatch gets the --reasoning-naming one).
    const resumeHasPolicy = agent.model || agent.reasoning;
    if (resumeHasPolicy) {
      if (typeof backend.validateAgentPolicy !== "function") {
        throw new Error("backend does not implement validateAgentPolicy — cannot confirm it can express the configured policy");
      }
      validateAgentPolicyWithOverrideHint(backend, agent, {
        modelOverride: resumeModelOverride,
        reasoningOverride: resumeReasoningOverride,
      });
    }

    // M11-5（TD-89 修复）：resume 也必须重新经过同一角色合同加载器，不得静默
    // 漏掉。与 start 路径同一 SSOT（roleContract.js），同一 fail-closed 边界。
    // 路径解析同样由 loadRoleContract 内部相对 WAO 安装根处理（不依赖 cwd）。
    // Package A2：不支持角色注入的 backend 配了 systemPrompt 必须显式抛错
    // （不再静默 return null）——resume 不能假装成功然后丢掉角色。错误是固定
    // 安全形状。这里在 spawn/attach 前拒绝，spawn 计数为 0、transcript 字节不变。
    // Package C2 严格性：只有 supportsRoleContract === true 才允许（truthy 非-true 拒绝）。
    //
    // 0045 §1.3 角色钉住：**钉优先**——run.started 带 rolePin 的 run，从钉住
    // 路径加载并校验 sha256，**不看当前注册表**（防派发后改配置静默换身份；
    // 当前注册表 systemPrompt 已 unset 的钉住 run 也照常加载——防静默丢角色）。
    // 正文漂移（文件被改）→ 具名 fail-closed（role_contract_drift，零 respawn、
    // transcript 字节不变）。无钉（legacy 档案）→ 原行为逐字保留（从当前注册表
    // 读；切换批的遗留五态再收紧）。
    let resumeRoleSource = undefined;
    let resumeIdentityHeaderInput = undefined;
    const resumeRolePin = runStarted?.rolePin;
    if (resumeRolePin && typeof resumeRolePin === "object"
      && typeof resumeRolePin.systemPrompt === "string"
      && typeof resumeRolePin.sha256 === "string") {
      if (backend.supportsRoleContract !== true) {
        throw new Error(
          `Agent ${transcript.context.agentId}: the pinned role contract requires role contract injection, ` +
          `but the selected backend does not support it. ` +
          `Remove systemPrompt from this agent, or switch to a backend that declares supportsRoleContract.`
        );
      }
      const pinnedRaw = loadRoleContract(resumeRolePin.systemPrompt);
      if (roleContractSha256(pinnedRaw) !== resumeRolePin.sha256) {
        throw new Error(
          `role_contract_drift: the role contract pinned at dispatch (${resumeRolePin.systemPrompt}) has changed (sha256 mismatch); ` +
          `refusing to resume with a different role identity. Restore the pinned file content or start a new run.`
        );
      }
      resumeRoleSource = pinnedRaw;
      // 0045 R4/W4d（TD-328 修复）：explicit 与 alias run 的身份头都从钉住值重建
      //（不经当前 lanes.json 重解析——车道改名/删除后头仍按派发时刻事实生成）；
      // 片段缺失或不过字母表=具名拒绝零 respawn（不许静默回退 agentId 头——worker
      // 中途被换自称）。legacy 档案无 resolvedFrom 注记，保持 agentId 头。
      if (runStarted.resolvedFrom === "explicit" || runStarted.resolvedFrom === "alias") {
        const pinnedLaneId = runStarted.laneId;
        const pinnedRoleId = runStarted.roleId;
        if (typeof pinnedLaneId !== "string" || typeof pinnedRoleId !== "string"
          || !ID_RE.test(pinnedLaneId) || !ID_RE.test(pinnedRoleId)) {
          throw new Error(
            `identity_pin_invalid: the parent run was dispatched via a lane+role resolution (explicit or alias), ` +
            `but the pinned laneId/roleId facts on run.started are missing or malformed; ` +
            `refusing to resume with an unverifiable identity. Start a new run.`
          );
        }
        resumeIdentityHeaderInput = { laneId: pinnedLaneId, roleId: pinnedRoleId };
      }
    } else if (agent.systemPrompt) {
      if (backend.supportsRoleContract !== true) {
        throw new Error(
          `Agent ${transcript.context.agentId}: systemPrompt is configured but the selected backend does not support role contract injection. ` +
          `Remove systemPrompt from this agent, or switch to a backend that declares supportsRoleContract.`
        );
      }
      resumeRoleSource = loadRoleContract(agent.systemPrompt);
    }
    // 单点组装（WQ-GRN-07：composeRoleContractWithIdentity 全仓恰 start+resume
    // 两处调用——钉优先与 legacy 两分支只决定"源"，不复制组装点）。let：
    // 下方交付续跑块会把交付执行合同前置重组（M11-8C Gap A）。
    let resumeRoleContract = resumeRoleSource === undefined ? undefined
      : composeRoleContractWithIdentity({
        roleContract: resumeRoleSource,
        agentId: transcript.context.agentId,
        ...(resumeIdentityHeaderInput ? { identity: resumeIdentityHeaderInput } : {}),
      });

    // M11-8C closeout (Gap A): a DELIVERY run that resumes MUST re-inject the
    // control-plane-owned Delivery Execution Contract — the same contract the
    // start path injects. Production RED: the resume path previously omitted it,
    // so a resumed delivery worker could self-commit again and reproduce the
    // base_commit_mismatch incident. The contract is composed AHEAD of any role
    // contract and carried via task.roleContract (each backend injects once).
    // An unsupported backend fails closed here, BEFORE any append/spawn
    // (transcript bytes unchanged) — delivery resume cannot proceed without a
    // way to deliver the no-commit contract.
    //
    // M12-14 Package 1: the contract is composed FROM the persisted
    // deliveryContext.allowedPaths — the exact list the control plane froze at
    // start. start and resume therefore deliver the byte-identical work-order
    // SSOT; a resumed worker sees the same authorized scope it started with.
    if (deliveryContext) {
      if (backend.supportsRoleContract !== true) {
        throw new Error(
          `Agent ${transcript.context.agentId}: delivery resume requires role contract injection (to deliver the delivery execution contract), ` +
          `but the selected backend does not support it. ` +
          `Switch to a backend that declares supportsRoleContract.`
        );
      }
      resumeRoleContract = composeDeliveryRoleContract({
        roleContract: resumeRoleContract,
        allowedPaths: deliveryContext.allowedPaths,
        // TD-357: same backend-declared supplement as the start path, re-derived
        // from the selected backend so a resumed run sees the same contract.
        backendSupplement: backend.deliveryContractSupplement,
      });
    }

    // 只读 resume 重新前置控制面只读执行合同（M11-8C Gap A 的只读同款）：事实
    // 源=上方绑定的 run.read_only_declared；start 与 resume 交付同一份正文、
    // 同一拼法、恰一次。后端不能承载角色注入 → 与交付 resume 同形状 fail
    // closed——零 respawn、transcript 字节不变。
    if (resumeReadOnlyDeclared) {
      if (backend.supportsRoleContract !== true) {
        throw new Error(
          `Agent ${transcript.context.agentId}: read-only resume requires role contract injection (to deliver the read-only execution contract), ` +
          `but the selected backend does not support it. ` +
          `Switch to a backend that declares supportsRoleContract.`
        );
      }
      const readOnlyContract = composeReadOnlyExecutionContract();
      resumeRoleContract = resumeRoleContract
        ? `${readOnlyContract}\n\n---\n\n${resumeRoleContract}`
        : readOnlyContract;
    }

    // M11-7 (CTO closeout): credential availability check on resume too — same
    // SSOT as start/dispatchRun/preflight workers. Missing REQUIRED credential →
    // throw (spawn count 0, transcript bytes unchanged). Resolved values are
    // passed to the resume spawn for the worker child env + redactor.
    const resumeReadiness = await assessWorkerReadiness({
      agent, resolver: createEnvResolver(this.userEnvReader), names: inheritedEnvNames(agent),
    });
    if (resumeReadiness.credentialAvailability === "missing") {
      throw new Error(
        `Agent ${transcript.context.agentId}: missing required credential env: ${resumeReadiness.missingCredentialEnvNames.join(", ")}.`,
      );
    }
    const resumeResolvedCredentials = resumeReadiness.resolvedEnv;

    // TD-103 Phase 3A: restore scorecardRules ONLY for delivery runs, from the
    // exact snapshot persisted inside delivery metadata in run.started.
    // Non-delivery resume keeps the 9e25c5c baseline behavior: scorecardRules=null.
    // (A general resume-scorecard fix is a separate concern, not in Phase 3A scope.)
    let resumeScorecardRules = null;
    if (deliveryContext && runStarted.scorecardConfigured) {
      if (!runStarted.delivery?.scorecardRules || typeof runStarted.delivery.scorecardRules !== "object") {
        // Delivery run with scorecard configured but snapshot missing → fail closed.
        return null;
      }
      resumeScorecardRules = runStarted.delivery.scorecardRules;
    }

    // Resume replays the persisted prompt into a fresh process or session.
    // Production backends declare replayByRespawn explicitly; the capability
    // fallback keeps the contract for injected/test backends that can spawn but
    // expose no streamEvents. Provider-neutral: no runtime-name branch.
    if (backend.replayByRespawn === true || typeof backend.streamEvents !== "function") {
      // TD-54：prompt.sent 可能写两条，取最后一条（两条都有 .prompt，无差别）。
      // R13-C：读取带 runId 绑定——尾部追加的外 run 伪造 prompt.sent 不得被
      // 原样重放进新进程（auditor 探针实证修复前会被 RESPAWN）。
      const promptEvent = findLatestBound(events, "prompt.sent", runId);
      if (!promptEvent?.prompt) return null;
      const originalSessionId = session.backendSessionId;
      // 第 157 批（TD-386）：resume 重放同一份任务正文，验证清单按本 run 持久化的交付
      // 事实重新组装（同一个函数；无交付/无验证命令 → 正文逐字节不变）。prompt.sent
      // 里仍只有 Lead 的原始正文，这一块不落盘。
      const resumeTaskPrompt = composeTaskPromptWithDeliveryVerification(
        promptEvent.prompt,
        resumeDeliveryPrepared?.verification,
      );
      // R7-C (C-5): same capability-gated cwd existence assert as start (layer
      // 2) — the replay re-spawn is a LOCAL OS spawn with cwd: agent.cwd
      // (non-delivery runs: the run.started.cwd merged via getAgent; delivery
      // runs: the worktree path, which proveLinkedWorktree above already
      // proved exists). Without this, a non-delivery run whose cwd was deleted
      // between start and resume re-spawned into the misleading
      // executable-ENOENT face the R7-AB fix closed at start. Runs BEFORE any
      // append/spawn (transcript bytes unchanged on refusal); HTTP-shape
      // backends (no preflightInvocation) replay into a new serve session,
      // not a local process, and are unaffected.
      if (typeof backend.preflightInvocation === "function") {
        assertExistingDispatchCwd({ explicitCwd: undefined, agentCwd: agent.cwd });
      }
      // M12-14 Package 1: preflight the re-spawn BEFORE any append/spawn, mirroring
      // start. The persisted prompt + re-composed roleContract (carrying the
      // delivery contract + scope block) feed the SAME compileInvocation budget
      // check spawn runs; an overflow fails fixed-safe here — no run.rerun append,
      // no spawn. Same determinism assumption as start's preflight (best-effort
      // early gate, not a byte-identity guarantee); spawn rechecks authoritatively.
      if (typeof backend.preflightInvocation === "function") {
        await backend.preflightInvocation(agent, {
          prompt: resumeTaskPrompt,
          roleContract: resumeRoleContract,
          ...(deliveryContext ? { deliveryMode: true } : {}),
          // 第 165 批（TD-394）：与真实 spawn 同一形状（claude-code 因此多出
          // --input-format stream-json），预算预检才看到真实的命令行。
          ...(resumeCorrectable ? { correctable: true } : {}),
        });
      }
      // TD-377：起进程之前原子认领（expectedLastSeq = 读取快照的最后 seq）。
      // 认领被拒 = 具名冲突：读与认领之间转录长过（observed_seq_changed），或
      // 别人已认领终态（terminal）。两种都不起进程、只 dispose，抛
      // ResumeClaimConflictError；拒绝审计由 transitionState 照常落盘。旧实现把
      // 转移放在 spawn 之后且不检查结果——会出现"活着的新 worker + 已终态的运行"。
      const claim = await transcript.transitionState(state, "submitted", STATE_CHANGE_REASON.resume_claimed, {
        expectedLastSeq: seqAtRead,
        // 只把本 run 自己绑定的既有终态算作"已终态"：外 run 伪造的终态尾条不得
        // 把合法续接挡成冲突（TD-128 R18-RES-2 的绑定纪律；默认全局判定不变）。
        terminalScopeRunId: runId,
      });
      if (!claim.accepted) {
        try { await backend.dispose?.(); } catch { /* best-effort：不掩盖冲突 */ }
        // 拒绝原因归并到本错误的闭集：锁内已是终态（不论 rejection 是
        // first_terminal_wins，还是新落终态同时撞上 expectedLastSeq）→ terminal；
        // 否则是转录在证明之后长过（普通事件）→ observed_seq_changed。
        const conflictReason = claim.rejection?.reason === "observed_seq_changed"
          && !TERMINAL_STATES.includes(claim.state)
          ? "observed_seq_changed"
          : "terminal";
        throw new ResumeClaimConflictError(conflictReason, { runId });
      }
      // 重新 spawn 新进程
      // TD-223：spawn 失败（ENOENT 等）时 backend 已创建的临时文件工件（native
      // OAuth 隔离目录在 super.spawn 之前落盘）就地 dispose——resume 路径此时还没
      // 有 Run/cleanupFn 兜底，不回收即泄漏。
      // TD-262（0063）：ephemeral 轮的执行 cwd=隔离树——spawnAgent 只覆写 cwd，
      // Run 收到的 agent 保持源仓解析（分支回收的 git 操作落在源仓）。
      // 只读 persistent 树（复用轮）同款：执行 cwd=run.started 记下的那棵树。
      const resumeCwdOverride = ephemeralWorktree ?? readOnlyWorktree;
      const spawnAgent = resumeCwdOverride ? { ...agent, cwd: resumeCwdOverride } : agent;
      let newResult;
      try {
        newResult = await backend.spawn(spawnAgent, {
          prompt: resumeTaskPrompt,
          roleContract: resumeRoleContract,
          resolvedCredentials: resumeResolvedCredentials,
          ...(deliveryContext ? { deliveryMode: true } : {}),
          // 第 165 批（TD-394）：从首事件恢复的在途纠偏通道——spawn 带同一事实，
          // 重建的 Run 继续消费纠偏队列。
          ...(resumeCorrectable ? { correctable: true } : {}),
        });
      } catch (error) {
        try { await backend.dispose?.(); } catch { /* best-effort：不掩盖原错误 */ }
        throw error;
      }
      // TD-377：spawn 之后到 Run 建好之间没有可接受失败的分支。run.rerun 用
      // "未终态才写"的原子追加：认领之后、rerun 之前有人写了终态（典型是 stop
      // 照旧 pid 认领了 aborted）→ 被拒。被拒或任何后续抛错都先清理新进程
      // （abort + 核验 + dispose，见 _abandonResumeSpawn）再抛。
      // 只读树 / ephemeral 树不在这里释放——留给 `wao worktree reclaim`：清理
      // 冲突不得删掉另一写入者可能仍引用的树（证据与所有权都在那边）。
      try {
        // 第 165 批（TD-394）：重放拿到的 handle 必须真的有在途纠偏通道——首事件
        // 与能力声明都在，但 handle 没实现 sendCorrection 时不能在"没人消费"的
        // 状态下把这次 resume 当成功：抛错走 _abandonResumeSpawn 清理新进程。
        if (resumeCorrectable && typeof newResult?.sendCorrection !== "function") {
          throw new Error(
            "resume_refused (correctable_channel_unavailable): the resumed backend handle exposes no "
            + "in-flight correction channel; run_correct requests would have no consumer. Start a new run.",
          );
        }
        const rerunAppend = await transcript.appendUnlessTerminal("run.rerun", {
          originalSessionId,
          newSessionId: newResult.backendSessionId,
          reason: "replay",
          // 重放换了进程：stop 的击杀目标随之更新（TD-265；见 runStop 的目标解析）。
          ...(Number.isInteger(newResult.hostPid) && newResult.hostPid > 0 ? { hostPid: newResult.hostPid } : {}),
        });
        if (!rerunAppend.accepted) {
          throw new ResumeClaimConflictError("rerun_rejected", { runId });
        }
        const run = new Run({
          runId,
          agentId: transcript.context.agentId,
          agent,
          backend,
          handle: newResult,
          transcript,
          result: newResult,
          config: this.config,
          onRemove: () => this.activeRuns.delete(runId),
          initialState: "submitted",
          // TD-223：resume 重建的 Run 此前不带 cleanup（resume 不建 worktree）——
          // 组合 dispose 包装，让重放 run 终态同样回收 backend 临时文件工件。
          cleanup: composeBackendDispose(null, backend),
          ...(deliveryContext ? { effectiveCwd: deliveryContext.worktreePath } : {}),
          // TD-262（0063）：ephemeral 只读轮的延迟释放恢复（终态停止确认后放树+
          // 零独有分支回收——与 start 路径同款语义）；决定 0102：私有克隆的形态
          // 与基点一并恢复。
          ...(ephemeralWorktree ? {
            deferredWorktreeRelease: ephemeralWorktree,
            effectiveCwd: ephemeralWorktree,
            ...(ephemeralCloneForm
              ? { deferredWorktreeForm: ephemeralCloneForm, deferredWorktreeBaseCommit: ephemeralCloneBaseCommit }
              : {}),
          } : {}),
          // 只读 persistent 树（复用轮）的执行位置=那棵树（无 deferred 释放在场）。
          ...(readOnlyWorktree && !ephemeralWorktree ? { effectiveCwd: readOnlyWorktree } : {}),
          // 只读声明是本 run 自己的持久化事实——重建的 Run 照实透传（此前漏传，
          // TD-150 豁免与合成事件序列在 resume 轮看不到声明）。
          readOnlyDeclared: resumeReadOnlyDeclared,
          // 第 165 批（TD-394）：首事件恢复的在途纠偏通道，重建的 Run 继续
          // drain 纠偏队列；没有它 run_correct 的请求会搁浅。
          correctable: resumeCorrectable,
          acknowledgesCorrections: backend.acknowledgesCorrections === true,
          scorecardRules: resumeScorecardRules,
          deliveryContext,
          packageDeliveryFn: this.packageDeliveryFn,
          verifyDeliveryFn: this.verifyDeliveryFn,
          runsRoot: dir,
        });
        this.activeRuns.set(runId, run);
        this._ensureSigintHandler();
        return run;
      } catch (error) {
        const detail = error instanceof ResumeClaimConflictError ? error.reason : "post_spawn_error";
        await _abandonResumeSpawn({
          transcript,
          backend,
          newResult,
          detail,
          serveProbeDeadlineMs: this.resumeCleanupProbeDeadlineMs,
        });
        throw error;
      }
    }

    // WAO resumes by replay only. Every production backend gets there (kimi-web,
    // zcode and the process backends declare replayByRespawn; deepseek-acp has
    // no streamEvents), so only an injected backend that declares no replay but
    // exposes its own event stream reaches this line: refuse, never return silently.
    throw new Error(
      "resume: backend declares no replayByRespawn but exposes streamEvents; WAO resumes by replay only",
    );
  }

  async abort(runId, reason = STATE_CHANGE_REASON.user) {
    const run = this.activeRuns.get(runId);
    if (!run) return false;
    this.activeRuns.delete(runId);
    await run._abortInternal(reason);
    return true;
  }

  async _transition(transcript, from, to, reason) {
    // TD-99：走原子终态仲裁。accepted 才触发 friction hook；rejected 同步不触发。
    const result = await transcript.transitionState(from, to, reason);
    if (result.accepted) {
      // TD-92 debug mode：预生成失败（certification_gate/fire_forget_guard/spawn_error）也捕获 friction
      if (to === "failed" || to === "timed_out" || to === "aborted") {
        const ctx = transcript.context ?? {};
        _maybeWriteFrictionLogFromTranscript(transcript, ctx.runId, ctx.agentId, this.config).catch(() => {});
      }
    }
    return result;
  }
}

/**
 * TD-92：RunManager 层的 friction 捕获（预生成失败路径，无 Run 实例）。
 * 从 transcript 读 events + 调 writeFrictionLog。fire-and-forget，不阻塞。
 */
async function _maybeWriteFrictionLogFromTranscript(transcript, runId, agentId, config) {
  const events = await readTranscript(transcript.filePath);
  // TD-239 同族收口（opus 会审补充）：friction 目录跟随该 run 实际写转录的
  // 目录（与 _alertsLogPath 同锚），不再取 config.runDir——worker/override
  // 语境下 config.runDir 与转录目录可能分叉，friction 会写到 worktree 外。
  const frictionLogDir = frictionLogDirFromRunDir(dirname(transcript.filePath));
  await writeFrictionLog(runId ?? "unknown", agentId ?? "unknown", events, {
    frictionLogDir,
    debugMode: config.debugMode,
  });
}

/**
 * 解析隔离配置。优先级：isolate flag > agent.isolation > config default。
 * isolate flag: true=worktree(persistent), false=none
 * agent.isolation: "worktree" | "none" | { type, strategy }
 * 返回 { type: "worktree"|"none", strategy: "persistent"|"ephemeral" }
 */
function resolveIsolation(isolate, agentIsolation, defaultIsolation) {
  // flag 最高优先
  if (isolate === true) return { type: "worktree", strategy: "persistent" };
  if (isolate === false) return { type: "none", strategy: "persistent" };
  // agent 配置
  if (agentIsolation) {
    if (typeof agentIsolation === "string") {
      return { type: agentIsolation, strategy: "persistent" };
    }
    return {
      type: agentIsolation.type ?? "none",
      strategy: agentIsolation.strategy ?? "persistent",
    };
  }
  // config 默认
  return { type: defaultIsolation ?? "none", strategy: "persistent" };
}

/** 安全执行 cleanup，失败只记 transcript 不抛错 */
async function safeCleanup(cleanupFn, transcript) {
  try {
    await cleanupFn();
  } catch (error) {
    await transcript.append("run.cleanup_error", { phase: "spawn_fail", error: error.message });
  }
}

// TD-223（2026-10-07）：把 backend 自有文件工件回收（dispose——claude-code native
// OAuth 隔离目录，含凭据副本）组合进终态 cleanupFn。已有 cleanupFn（ephemeral
// worktree 删除）时包一层——worktree 清理抛错也必须 finally 执行 dispose；为 null
// （非 delivery run 恒 null，persistent by design）时直接以 dispose 包装设立——此前
// 这类 run 的临时目录在任何终态路径都不会被删除（TD-223 病灶：%TEMP% 堆积上千个）。
// dispose 由 ProcessBackend 基类声明（默认 no-op）；非进程式/测试假 backend 无此
// 方法时静默跳过（组合层永不因此抛错）。
// TD-221 Owner 裁定 B+小修（2026-10-07）：agent.args 的派发时刻留痕摘要。
// count + 规范化数组的 sha256 指纹 + --add-dir 的目录路径（暴露面事实，路径
// 本身进档案）；args 可含其他任意旗标/敏感值——只记指纹不记原值。两种
// --add-dir 形态（分离参数与 = 连写）都解析；指纹对两者是不同输入、各自如实。
export function summarizeAgentArgs(args) {
  const addDirs = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--add-dir" && typeof args[i + 1] === "string") addDirs.push(args[i + 1]);
    else if (typeof a === "string" && a.startsWith("--add-dir=")) addDirs.push(a.slice("--add-dir=".length));
  }
  return {
    count: args.length,
    sha256: createHash("sha256").update(JSON.stringify(args)).digest("hex"),
    ...(addDirs.length > 0 ? { addDirs } : {}),
  };
}

function composeBackendDispose(cleanupFn, backend) {
  const prev = cleanupFn ?? null;
  return async () => {
    try {
      if (prev) await prev();
    } finally {
      if (typeof backend?.dispose === "function") await backend.dispose();
    }
  };
}

/**
 * TD-103 Phase 3A: reconstruct delivery context from run.started transcript event.
 * Returns null if no delivery was configured, or if required fields are missing.
 * Full validation (mode/allowedPaths/verification) is done by prepareDeliveryRequest
 * after reconstruction. This function only checks structural presence.
 * @param {object} runStarted — run.started event
 * @param {string} runId
 * @returns {object|null} delivery context or null
 */
function _reconstructDeliveryContext(runStarted, runId) {
  if (!runStarted?.delivery) return null;
  const d = runStarted.delivery;
  if (!d.mode || !d.baseCommit || !Array.isArray(d.allowedPaths)) return null;
  if (!runStarted.worktreePath) return null;
  const hasCommands = Array.isArray(d.verificationCommands) && d.verificationCommands.length > 0;
  const hasReason = typeof d.verificationUnavailableReason === "string" && d.verificationUnavailableReason.length > 0;
  if (!hasCommands && !hasReason) return null;
  // M12-6 (FR-05): reconstruct optional setup commands if persisted.
  const hasSetup = Array.isArray(d.verificationSetupCommands) && d.verificationSetupCommands.length > 0;
  // M12-13: reconstruct the persisted per-command execution budget if present.
  // hasOwnProperty distinguishes ABSENT from PRESENT-BUT-MALFORMED: an invalid
  // persisted value IS forwarded, so prepareDeliveryRequest revalidation rejects
  // it and resume refuses (null) — never silently defaults a corrupt value.
  const hasTimeout = Object.prototype.hasOwnProperty.call(d, "verificationTimeoutMs");
  return {
    mode: d.mode,
    runId,
    worktreePath: runStarted.worktreePath,
    baseCommit: d.baseCommit,
    allowedPaths: [...d.allowedPaths],
    isolation: { type: "worktree", strategy: "persistent" },
    ...(hasCommands
      ? { verificationCommands: [...d.verificationCommands] }
      : { verificationUnavailableReason: d.verificationUnavailableReason }),
    ...(hasSetup ? { verificationSetupCommands: [...d.verificationSetupCommands] } : {}),
    ...(hasTimeout ? { verificationTimeoutMs: d.verificationTimeoutMs } : {}),
  };
}


/**
 * 解析 scorecard rules（M6-6 + M8-1 默认 warn）。优先级：
 *   显式 options.scorecard > agent.scorecard > scorecardMode 决定的默认 > null
 *
 * M8-1：未传显式 rules 时，按 scorecardMode 决定默认行为（把"防伪完成"从 opt-in 升级为默认）：
 *   - "warn"（默认）：返回 { requireEvidence:true, mode:"warn" } —— 不阻塞完成，只记留痕
 *   - "hard"：返回 { requireEvidence:true, mode:"hard" } —— 无证据 → failed（升级硬闸）
 *   - "off"：返回 null —— 完全关闭（恢复旧 opt-in 行为，向后兼容）
 * 显式 scorecard 不受默认影响（显式优先）。
 *
 * null 表示不开启 scorecard（无 rules = 当前行为不变）。
 * @returns {object|null} rules 对象，或 null（不门控）
 */
function resolveScorecardRules(optionsScorecard, agentScorecard, scorecardMode = "warn") {
  if (optionsScorecard) return optionsScorecard.rules ?? {};
  if (agentScorecard) return agentScorecard.rules ?? {};
  // M8-1：无显式 rules 时按 scorecardMode 决定默认。off = 完全关闭（向后兼容）。
  if (scorecardMode === "off") return null;
  const mode = scorecardMode === "hard" ? "hard" : "warn"; // 默认 + 未知值都降级为 warn
  return { requireEvidence: true, mode };
}

// ── 终态自动回收的"不在使用中"门：运行存储占用扫描 ─────────────────────────
//
// 派发允许指定 cwd、也允许不隔离——另一个尚未终态的 run B 可以把 A 的树当作
// 工作目录（不建嵌套树、不切 A 的分支）。A 收尾时只查自己，删除可能落在 B
// 脚下；Windows 上 git 还可能先删一部分文件、再在被占用的目录上失败。删除
// 前扫描运行存储：任一**其它尚未终态** run 的 run.started.cwd 或
// run.started.worktreePath 等于本树、或位于本树之内（真实路径比较，win32
// 大小写折叠；路径已不在盘上时按词法 resolve 比较，其余解析失败判断不了）→
// 保留（tree_in_use）。
//
// 扫描面与读放量（有界）：listTranscriptsDeep（strict）枚举 runsRoot 根层 +
// projects/* 全部桶的 run_*.jsonl（历史 wf_* 工作流转录与非 .jsonl 文件不在面内；
// run 的项目桶由它的 cwd 决定，cwd 在本树内的 run 可能落在任何桶里，所以必须
// 扫全部桶）。转录按 <runId>.jsonl 存放，属主就是文件名里的 runId，只认绑定
// 到它的事件（别的 run 混写进来的行不算）。
//
// 派发位置只认 run.started：每个 run 只有一条，由 runner 开跑时按它实际使用的
// cwd 写下（启动失败时补一条不带 cwd 的占位）。run.background_submitted 的 cwd
// 是提交时的取值，不显式传 --cwd 时 runner 开跑会重读注册表，两者可能不同——
// 它只能作"落在本树"的正面证据，不能证明一个 run 不在本树。
//
// 每个文件先做一次有界头读：绑定的 run.started 完整可读、cwd 与 worktreePath
// 都在树外 → 排除，不再打开。其余（命中本树，或头读下不了结论：run.started
// 没有、写坏、在窗外、不带 cwd）整读，坏行跳过（坏行只会让事件变少，造不出
// 终态；终态不可逆）：已终态 → 不占用；尚未终态 → 按 run.started 的位置判，
// 没有可用的 run.started 时提交时的 cwd 落在本树 → 占用，否则判断不了。
//
// 任一环节读不出、判断不了（存储根不在、桶目录 stat 失败、文件打开或读取出错、
// 路径解析出错而不是不在盘上、没有绑定事件、尚未终态且位置证不了）→ 保留，
// 原因记 occupancy_unprovable（fail-closed）。它与确有占用的 tree_in_use 分开
// 记：这类转录会让所有回收停下，Lead 要看得出这是存储的问题，而不是去找一个
// 不存在的占用者。

/** 占用扫描单文件头读的字节上限（窗内没有可用的 run.started → 整读）。 */
const WORKTREE_OCCUPANCY_HEAD_BYTES = 16384;

/** run.started 的派发位置；cwd 不是非空字符串 → null（位置证不了）。 */
function dispatchLocation(started) {
  if (typeof started?.cwd !== "string" || started.cwd.length === 0) return null;
  return {
    cwd: started.cwd,
    ...(typeof started.worktreePath === "string" && started.worktreePath.length > 0
      ? { worktreePath: started.worktreePath } : {}),
  };
}

/**
 * 有界头读：窗内绑定到 runId 的那条 run.started 的派发位置；没有完整可读、带
 * cwd 的这条事件 → null。解析不了的行（半写、被读窗截断、写坏）跳过：
 * run.started 每个 run 只有一条，跳过别的行不会让它被错认，它自己坏了就找不到。
 * 打开、读取出错直接抛出。
 */
function readDispatchLocationFromHead(filePath, runId) {
  const fd = openSync(filePath, "r");
  let text;
  try {
    const buf = Buffer.alloc(WORKTREE_OCCUPANCY_HEAD_BYTES);
    const n = readSync(fd, buf, 0, buf.length, 0);
    text = buf.toString("utf8", 0, n);
  } finally {
    closeSync(fd);
  }
  for (const line of text.split(/\r?\n/)) {
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }
    if (ev?.type === "run.started" && ev.runId === runId) return dispatchLocation(ev);
  }
  return null;
}

/** 整读转录里绑定到 runId 的事件，跳过解析不了的行。读取出错直接抛出。 */
function readBoundEventsSkippingBadLines(filePath, runId) {
  const out = [];
  for (const line of readFileSync(filePath, "utf8").split(/\r?\n/)) {
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }
    if (ev?.runId === runId) out.push(ev);
  }
  return out;
}

/** child 是否等于 ancestor 或位于其内（win32 大小写折叠，原生 sep 段边界）。 */
function pathCoversFold(ancestor, child) {
  const a = String(ancestor).replace(/\/+$/, "").toLowerCase();
  const c = String(child).replace(/\/+$/, "").toLowerCase();
  if (c === a) return true;
  return c.startsWith(a.endsWith(sep) ? a : a + sep);
}

/**
 * "不在使用中"门判定：除 selfRunId 外，有没有尚未终态的 run 把工作目录
 * （或派发树）落在本树上。确有占用 → inUse:true（带占用者 runId）；任何读
 * 不出/判不定（任一环节抛错也算）→ unprovable:true。两者调用方都保留树。
 * 本函数不抛错。
 *
 * @param {string} runsRoot 中心运行存储根（runs/）
 * @param {string} selfRunId 本 run（自身转录按文件名 runId 排除）
 * @param {string} treePath 本树路径（verdict 已证真实路径与它一致）
 * @returns {Promise<{inUse: boolean, byRunId?: string, unprovable?: boolean}>}
 */
export async function worktreeOccupiedByOtherRuns(runsRoot, selfRunId, treePath) {
  const unprovable = { inUse: false, unprovable: true };
  try {
    const treeRealPath = realpathSync(treePath);
    const covers = (p) => {
      let anchor;
      try {
        anchor = realpathSync(p);
      } catch (error) {
        // 只有路径不在盘上才按词法锚比较；其余解析失败（I/O、权限、非法路径）
        // 可能藏着指向本树的别名，抛出 → 判断不了
        if (error?.code !== "ENOENT" && error?.code !== "ENOTDIR") throw error;
        anchor = resolve(p);
      }
      return pathCoversFold(treeRealPath, anchor);
    };
    const locationCovers = (loc) => [loc.cwd, loc.worktreePath].some((p) => typeof p === "string" && covers(p));
    const files = listTranscriptsDeep(runsRoot, { strict: true }).filter((e) => e.name.startsWith("run_"));
    for (const entry of files) {
      const runId = entry.name.slice(0, -".jsonl".length); // 转录的属主：文件名即 runId
      if (runId === selfRunId) continue;
      const head = readDispatchLocationFromHead(entry.path, runId);
      if (head !== null && !locationCovers(head)) continue; // 头读确证在树外
      // 命中本树，或头读下不了结论：整读，按绑定事件判。拼接或混写进来的别的
      // run 的事件不能替它作证。
      const bound = readBoundEventsSkippingBadLines(entry.path, runId);
      if (bound.length === 0) return unprovable;
      if (TERMINAL_STATES.includes(findState(bound))) continue; // 终态 run 不占用
      const location = dispatchLocation(bound.find((e) => e.type === "run.started"));
      if (location !== null) {
        if (locationCovers(location)) return { inUse: true, byRunId: runId };
        continue;
      }
      // 尚未终态、没有可用的 run.started：提交时的 cwd 只作正面证据
      const submittedHere = bound.some((e) => e.type === "run.background_submitted"
        && typeof e.cwd === "string" && e.cwd.length > 0 && covers(e.cwd));
      if (submittedHere) return { inUse: true, byRunId: runId };
      return unprovable;
    }
    return { inUse: false };
  } catch {
    return unprovable; // 枚举、头读、整读任一环节读不出
  }
}

/**
 * 决定 0102：私有克隆的共用处置原语（spawn 失败清理与 _releaseDeferredWorktree
 * 共用）。先查后删，事件即事实，全程 best-effort：
 *   - 目录已不在 → run.worktree_already_gone；
 *   - probe keep（独有提交 / head_drift / nested_worktree / 读不出）→ 整个克隆
 *     保留，记 run.worktree_branch_kept（能数时带 uniqueCommits，否则带闭集
 *     reason）；
 *   - clean → removeReadOnlyClone（绝不调 git worktree remove——源仓里没有克隆
 *     的登记），按 existsSync 记 run.worktree_released 或
 *     run.worktree_release_failed（still_present）。
 * 停止未确认的门在调用方（_releaseDeferredWorktree 的 skipped 事件照旧由门
 * 产生）。probe/remove 不抛错；append 失败向上抛，由调用方的 best-effort
 * try/catch 收口——绝不改终态。
 */
async function disposeReadOnlyClone({ clonePath, branch, baseCommit, sourceCwd, transcript, probeFn = probeReadOnlyClone, removeFn = removeReadOnlyClone }) {
  if (!existsSync(clonePath)) {
    await transcript.append("run.worktree_already_gone", {});
    return;
  }
  const probe = probeFn(clonePath, { branch, baseCommit, sourceCwd });
  if (probe.outcome === "keep") {
    await transcript.append("run.worktree_branch_kept",
      probe.uniqueCommits != null ? { uniqueCommits: probe.uniqueCommits } : { reason: probe.reason });
    return;
  }
  removeFn(clonePath);
  if (existsSync(clonePath)) {
    await transcript.append("run.worktree_release_failed", { reason: "still_present" });
  } else {
    await transcript.append("run.worktree_released", {});
  }
}

/**
 * Run 是单个运行的句柄。M1 起通过消费 handle.events 流驱动状态机。
 */
export class Run {
  constructor({
    runId,
    agentId,
    agent,
    backend,
    handle,
    transcript,
    result,
    config,
    onRemove,
    initialState = "submitted",
    cleanup = null,
    effectiveCwd = null,
    scorecardRules = null,
    deliveryContext = null,
    packageDeliveryFn = defaultPackageDelivery,
    verifyDeliveryFn = defaultVerifyDelivery,
    correctable = false,
    // 第 165 批（TD-394）：后端会用回显确认每条 stdin user 消息（claude-code 的
    // --replay-user-messages）。只有它才改变 done 的收口判定；kimi-web 等后端在
    // 后端内部结算完才给 done，保持第一个 done 收口。
    acknowledgesCorrections = false,
    readOnlyDeclared = false,
    deferredWorktreeRelease = null,
    deferredWorktreeForm = null,
    deferredWorktreeBaseCommit = null,
    removeWorktreeForRelease = removeWorktree,
    removeWorktreeForTerminalRelease = removeWorktreeNoForce,
    recycleBranchForRelease = recycleRunBranch,
    removeReadOnlyCloneForRelease = removeReadOnlyClone,
    probeReadOnlyCloneForRelease = probeReadOnlyClone,
    sessionReuse = null,
    runsRoot = null,
    isolationRootsFn = readIsolationDestinationRoots,
    containmentDeps = null,
  }) {
    this.runId = runId;
    this.agentId = agentId;
    this.agent = agent;
    this.backend = backend;
    this.handle = handle;
    this.transcript = transcript;
    this._redact = typeof handle.redact === "function"
      ? (value) => handle.redact(value)
      : (typeof transcript.redact === "function"
        ? (value) => transcript.redact(value)
        : createSecretRedactor().redact);
    this.result = result;
    // provider 会话复用路由（null = 非复用 run，字节兼容）。
    this.sessionReuse = sessionReuse;
    // TD188（2026-09-27）：运行期 native id 绑定事实（第 165 批起运行中先写
    // run.provider_session_bound；流结束兜底沿用旧形状：delivery 写 bound，非
    // delivery 写 session.created）本 Run 至多写一次的防重标志（同 Run 的并发
    // waitForCompletion 等待者不会重复落盘）。
    this._providerSessionFactWritten = false;
    this.config = config;
    this.onRemove = onRemove;
    this.state = initialState;
    this._aborted = false;
    this._removed = false;
    // ADR-0030（TD-151）：等待窗到期事实的内存镜像。到期只置 true（供 CLI/runner
    // 结果投影），不改变终态语义——timed_out 不再由定时器产生，监督继续到自然终态。
    this.observationDeadlineReached = false;
    this._observationDeadlineWrite = null;
    this._cleanup = cleanup;
    this._cleaned = false;
    // 会话兜底 abort 标志（事故修复 2026-06-17）：HTTP 类 backend 的 serve session
    // 在 run 结束后可能继续生成。对无限多轮模型（DeepSeek-v4-flash）是 quota 黑洞。
    // _runCleanup 必须兜底调一次 handle.abort，此 flag 保证只调一次（user-abort 路径
    // 已通过 _abortInternal 调过，不重复）。注意：这只证明已发送 abort，不证明后台静默。
    this._sessionKilled = false;
    // TD-250（A1，决定 0056）：上游会话卫生的单发防重标志——_runCleanup 可能被
    // 多条终态路径重复进入，release 恰好评估一次（与 _sessionKilled 同款纪律）。
    this._upstreamSessionReleased = false;
    // TD-251 W1a（决定 0057）：readOnly ephemeral 树的延迟释放路径 + 单发防重
    // 标志 + 停止确认旗（_verifyStopQuietIfCapable 写 run.stop_verified 时置真）。
    this.deferredWorktreeRelease = typeof deferredWorktreeRelease === "string" && deferredWorktreeRelease.length > 0
      ? deferredWorktreeRelease : null;
    // 决定 0102：私有克隆形态与冻结基点（随 deferredWorktreeRelease 一起从
    // run.started 恢复；没有 worktreeForm 的旧转录 = 链接树，恒 null 走原路径）。
    this.deferredWorktreeForm = deferredWorktreeForm === "private_clone" ? "private_clone" : null;
    this.deferredWorktreeBaseCommit = typeof deferredWorktreeBaseCommit === "string" && deferredWorktreeBaseCommit.length > 0
      ? deferredWorktreeBaseCommit : null;
    this._deferredWorktreeHandled = false;
    this._stopQuietConfirmed = false;
    // 删除原语可注入（still_present 违约钉的测试缝）；默认真 isolation.removeWorktree。
    this.removeWorktreeForRelease = typeof removeWorktreeForRelease === "function"
      ? removeWorktreeForRelease : removeWorktree;
    // 终态零丢失自动回收臂的同款测试缝；默认真 isolation.removeWorktreeNoForce
    // （无 force、无 rmSync 兜底——与 W1a 的删除原语刻意不同）。
    this.removeWorktreeForTerminalRelease = typeof removeWorktreeForTerminalRelease === "function"
      ? removeWorktreeForTerminalRelease : removeWorktreeNoForce;
    // 终态自动回收的单发防重标志（_runCleanup 多路径进入同款纪律）。
    this._terminalWorktreeHandled = false;
    // TD-260（决定 0062 丙′）：分支回收原语同款测试缝；默认真 isolation.recycleRunBranch。
    this.recycleBranchForRelease = typeof recycleBranchForRelease === "function"
      ? recycleBranchForRelease : recycleRunBranch;
    // 决定 0102：私有克隆的处置原语同款测试缝（probe/remove 两个，缺省真实现）。
    this.removeReadOnlyCloneForRelease = typeof removeReadOnlyCloneForRelease === "function"
      ? removeReadOnlyCloneForRelease : removeReadOnlyClone;
    this.probeReadOnlyCloneForRelease = typeof probeReadOnlyCloneForRelease === "function"
      ? probeReadOnlyCloneForRelease : probeReadOnlyClone;
    // 终态自动回收"不在使用中"门的运行存储根（runs/）。RunManager 的三个构造
    // 点都传（start 前台/fire-forget 与 resume 同一 config.runDir 解析）；
    // 缺席（测试直接构造 Run 等）→ 占用扫描判不了 → 按占用保留（fail-closed）。
    this.runsRoot = typeof runsRoot === "string" && runsRoot.length > 0 ? runsRoot : null;
    this.effectiveCwd = effectiveCwd ?? agent.cwd;
    // TD-373: destination-roots reader seam. Production reads git worktree
    // list + os.tmpdir()/os.homedir(); tests can inject a throwing reader to
    // prove a destination-classification failure only degrades to "other".
    this.isolationRootsFn = typeof isolationRootsFn === "function"
      ? isolationRootsFn : readIsolationDestinationRoots;
    // TD-372 review fix: test seam for the containment classifiers' filesystem
    // readers (realpath/lstat/sleep). Production leaves this null.
    this.containmentDeps = containmentDeps && typeof containmentDeps === "object"
      ? containmentDeps : null;
    this.scorecardRules = scorecardRules;
    // TD-150 批A（T2）：--read-only 声明的活路径透传。声明此前只落 transcript
    // （run.read_only_declared），scorecard 的合成事件序列里没有该事实 → TD-145
    // 豁免在真实执行路径上永远不生效。resume 重建的 Run 从本 run 绑定的
    // run.read_only_declared 重建同一事实（readOnly 与 delivery 在 start() 互斥
    // 硬拒，resume 路径上 scorecardRules 恒 null，豁免无从谈起——事实照实透传，
    // 不影响任何门）。
    this.readOnlyDeclared = readOnlyDeclared === true;
    // TD-103 Phase 3A: delivery context for packaging after completion.
    this.deliveryContext = deliveryContext;
    this._packageDeliveryFn = packageDeliveryFn;
    this._verifyDeliveryFn = verifyDeliveryFn;
    // M12-16: correctable runs drain the transcript-backed correction queue in
    // waitForCompletion (onPollTick) and reject outstanding requests at cleanup.
    this.correctable = correctable === true;
    // 第 165 批（TD-394）：确认型后端才按"已送达但未确认的 uuid 集合"收口（见
    // done 分支）。非确认型后端在第一个 done 收口，不依赖它。
    this.acknowledgesCorrections = acknowledgesCorrections === true;
    this._correctionsClosed = false;
    // 第 165 批（TD-394）：本进程已送达、还没等到 provider 回显确认的纠偏。
    // Map<wao uuid, correctionId>——送达时加入，见到同 uuid 的 isReplay 回显时移除；
    // 不认识的回显（首条提示、运行时自己的后台通知）直接忽略。只算本次进程的
    // 送达：resume 之前送达的纠偏不会被新进程再执行，也不该拖住新进程的收口。
    this._pendingCorrectionAcks = new Map();
    // 第 165 批（review recheck）：因待确认纠偏越过某个 done 之后，只有再出现的
    // done 能收口。`_awaitingPostAckDone` 记录这个状态；`_crossedDoneCorrections`
    // 保存被越过那一轮的纠偏（即使后来收到回显，没等到下一 result 仍按未执行结算）。
    this._awaitingPostAckDone = false;
    this._crossedDoneCorrections = new Map();
    // 第 165 批（TD-394）：整读转录的限频时间戳——每个 pollInterval 最多一次
    // （done 分支的补送用 force 绕过）。
    this._lastCorrectionPollAt = 0;
    this._correctionPollInterval = null;
    // TD188（2026-09-27）：运行期 native id 绑定事实的早绑值（见 _bindProviderSession）。
    this._boundProviderSessionId = null;
    this._providerSessionBindPromise = null;
    this._deliveryPackaged = false; // guard: package at most once
    // TD-150 批A（T3）：no_effect 告警每 run 至多一次的防重标志（双失败出口共用）。
    this._noEffectAlertRaised = false;
    // TD-163（ADR-0030 收口）：本 Run 所有在飞 waitForCompletion 的 wait 控制器。
    // 定时器降级为纯通知器后，外部 abort（Run.abort / RunManager.abort）
    // 成为唯一能打断"消费循环 parked 在永不 yield 的静默事件流上"的臂——M10-pre3C
    // 只接了调用方 AbortSignal 这一臂（旧定时器 abort 兜着其余臂，从未暴露缺口）。
    // _abortInternal 现在 abort 这些控制器，使 Lead 的终止决定即时作用到等待循环。
    this._waitControllers = new Set();
    // TD-103 Phase 3B concurrency final closeout: transcript-atomic verification.
    //
    // Concurrency state machine for _verifyDeliveryResult:
    //   _verificationComputePromise — shared in-flight Promise for the verifier
    //     computation. Created once; all concurrent callers await the same
    //     Promise so the verifier runs exactly once.
    //   _pendingVerificationResult — immutable result once the compute Promise
    //     resolves. Survives across append retries.
    //   _verificationAppendPromise — shared in-flight Promise for the transcript
    //     append of the outcome event. Created per append attempt; cleared on
    //     failure so an explicit retry can re-attempt.
    //   _verificationRecorded — set true ONLY after the outcome event is on
    //     disk. Once true, _recordedVerificationResult is the idempotent answer.
    this._verificationComputePromise = null;
    this._pendingVerificationResult = null;
    this._verificationAppendPromise = null;
    this._verificationRecorded = false;
    this._recordedVerificationResult = null;
  }

  /**
   * 消费 handle.events 流驱动状态机（M1：events 驱动，替代 M0 桥接）。
   *
   * 职责分工（M1 决策；ADR-0030/TD-151 修订）：
   *   - done 事件由 backend emit（backend 知道何时完成）
   *   - 等待窗到期由 RunManager 记观察事实（run.observation_deadline_reached）
   *     并通知调用方（options.onObservationDeadline）——**通知不杀**：不 abort
   *     事件流、不产生 timed_out，监督继续到自然终态。终止只剩 Lead 显式 stop
   *     （外部 abort）与既有硬安全线（tokenBudget / workdir_escape）。
   *
   * 决定 0093：驱动期间保持唤醒——前台运行与后台 runner 都经这里驱动。
   */
  async waitForCompletion(options = {}) {
    const awake = holdAwake();
    try {
      return await this._waitForCompletion(options);
    } finally {
      awake.release();
    }
  }

  async _waitForCompletion(options = {}) {
    // M10-pre3: unified timeout precedence via SSOT — default is now disabled.
    const { resolveWaitTimeout } = await import("./application/timeoutPolicy.js");
    const { ms: waitTimeout, source: waitTimeoutSource, enabled: deadlineEnabled } = resolveWaitTimeout({
      explicit: options.waitTimeout,
      agentWaitTimeout: this.agent?.waitTimeout,
      globalWaitTimeout: this.config.waitTimeout,
    });
    const pollInterval = Number(options.pollInterval ?? this.config.pollInterval);
    // 第 165 批：纠偏整读限频与实际等待拍一致（不是只读 config 缺省）。
    this._correctionPollInterval = Number.isFinite(pollInterval) && pollInterval > 0 ? pollInterval : null;
    // silentTimeout：静默无响应早失败（Kimi 白名单 / 不存在的 model）。
    const silentTimeout = options.silentTimeout ?? this.agent?.silentTimeout ?? this.config.silentTimeout;

    // token 预算硬闸门（S1-1）：唯一不依赖 abort 是否生效的防线。
    const tokenBudget = options.tokenBudget ?? this.agent?.tokenBudget ?? this.config.tokenBudget;
    const tokenBudgetMultiplier = options.tokenBudgetMultiplier
      ?? this.agent?.tokenBudgetMultiplier ?? this.config.tokenBudgetMultiplier ?? 100;

    // M10-pre3: record actual wait policy as a safe durable fact.
    // Disabled deadline is honestly expressed as waitTimeoutMs: null.
    await this.transcript.append("run.wait_policy", {
      waitTimeoutMs: waitTimeout,
      source: waitTimeoutSource,
    });

    // TD-163（ADR-0030 收口）：abort-后-等待 的如实短路。旧语义下 3A2-08 形状
    // （Run.abort() 之后再 waitForCompletion）靠定时器到期 abort 控制器解开
    // parked 消费循环；定时器降级为通知器后没有任何臂能解开——此处必须在进入
    // 事件流之前短路：已 abort 的 run 直接返回 aborted loser 结果，已终态的 run
    // 返回其现有终态的 loser 结果（与循环内 break 语义一致，且不伪造
    // backend_stream_ended 的 run.error 事实）。
    // 行审修正（Lead）：此处原有一行 this._removeFromManager() 系误置——
    // 等待不是所有权终结，每次 wait 都摘除会破坏 stop/abortAll/并发监督；
    // _abortInternal 已自行摘除，短路路径无需重复。
    // 审计修正：终态检查先行——自然 completed 后 run.abort() 时仲裁保留 completed，
    // _aborted 单看会误报 aborted；已落盘终态是更高权威。
    if (TERMINAL_STATES.includes(this.state)) {
      await this._observationDeadlineWrite;
      await this._runCleanup();
      return _loserResult(this.state, { messages: [], evidence: [], metrics: null });
    }
    if (this._aborted) {
      await this._observationDeadlineWrite;
      await this._runCleanup();
      return _loserResult("aborted", { messages: [], evidence: [], metrics: null });
    }

    // M10-pre3: only create the observation-deadline timer when the deadline is
    // enabled. When disabled, there is no time-based arm at all — workers run
    // until they complete, fail, are externally aborted, or hit token/resource
    // budget.
    //
    // ADR-0030（TD-151）：到期 = 通知，不杀。定时器降级为通知器——到期只置
    // this.observationDeadlineReached、append 一条有界 advisory 事实
    // run.observation_deadline_reached（载荷只有 waitTimeoutMs + source，不回显
    // 路径/环境/提示词），并调用 options.onObservationDeadline（前台 CLI 打印
    // 一行指引）。**不再 controller.abort()**：事件流继续被消费到自然终态。
    // timed_out 不再由定时器产生（legacy timed_out 转录的读取兼容保留在
    // TERMINAL_STATES / findState / diagnosis）。历史注记：此臂在 M0–M12 期间
    // 曾以 controller.abort() 打断事件流并转 timed_out——TD-148 实证它在
    // --background 下同样杀 worker，是 06-18 事故族的根，ADR-0030 裁定废弃。
    const controller = new AbortController();
    // TD-163：登记在飞控制器，_abortInternal 据此打断静默流（见构造器注记）。
    this._waitControllers.add(controller);
    let timer = null;
    if (deadlineEnabled) {
      timer = setTimeout(() => {
        // 审计修正：多等待者各建定时器——run 级标志幂等去重，保证事实恰一条
        // （使用手册"每 run 至多一条"承诺）。
        if (this.observationDeadlineReached) return;
        this.observationDeadlineReached = true;
        // 事实落盘失败不改变监督语义（advisory）：自然终态路径仍写各自事实。
        // append 自带跨进程 append lock，与主循环的并发 append 安全交错。
        this._observationDeadlineWrite = this.transcript.append("run.observation_deadline_reached", {
          waitTimeoutMs: waitTimeout,
          source: waitTimeoutSource,
        }).catch(() => {});
        if (typeof options.onObservationDeadline === "function") {
          try {
            options.onObservationDeadline({ waitTimeoutMs: waitTimeout, source: waitTimeoutSource });
          } catch { /* 通知回调失败不影响监督 */ }
        }
      }, waitTimeout);
    }
    // M10-pre3C: track an EXTERNAL abort separately from the deadline timer.
    // Both abort the same controller (to unblock the events stream), but only
    // the deadline timer may produce timed_out. An external signal (Run.abort,
    // RunManager.abort, caller-supplied AbortSignal) is abort
    // semantics and must terminal as aborted — never timed_out. Previously the
    // external signal also set controller.signal.aborted, and the downstream
    // `(doneReason === null && controller.signal.aborted)` test conflated the
    // two, so an external stop could race into a false timed_out.
    let externalAborted = false;
    if (options.signal) {
      if (options.signal.aborted) {
        externalAborted = true;
        controller.abort();
      } else {
        options.signal.addEventListener("abort", () => {
          externalAborted = true;
          controller.abort();
        }, { once: true });
      }
    }

    const messages = [];
    const evidence = [];
    let doneReason = null;
    let doneError = null;
    // M12-21B gap #1: the closed-set completion marker ProcessBackend stamps on
    // a no-effect completion (only "completed_empty" today). Captured from the
    // accepted done event and persisted on run.completed so diagnoseFailure can
    // consume the durable truth even without a transport-activity event. Only a
    // DONE_MARKERS member is ever captured — raw/unknown values are dropped.
    let doneMarker = null;
    let metrics = null;
    let budgetExceeded = false;
    let budgetUsed = 0;
    let isolationViolationKind = null;
    let isolationViolationReason = null;
    let isolationViolationErrorCode = null;
    // TD-336: the workspace-relative reported path and the raw last-failure
    // code, present only for a physical_unresolved reason (see the payload
    // gates below).
    let isolationViolationPath = null;
    let isolationViolationObservedErrorCode = null;
    // TD-373: the additive redacted destination fields for a confirmed-outside
    // reason (lexical_outside / physical_outside).
    let isolationViolationDestination = null;
    let isolationViolationReportedPath = null;
    let isolationViolationResolvedPath = null;
    // TD-399: the classifier's last physical landing for a confirmed
    // physical_outside reason.
    let isolationViolationPhysicalLanding = null;
    let isolationViolationEscapedAt = null;
    const pendingDeliveryWriteToolCallIds = new Set();
    // TD-372: tool call ids whose write_intent was classified INSIDE at intent
    // time, mapped to the intent's EXACT raw path. Kept independently of
    // pendingDeliveryWriteToolCallIds (which is removed on confirmation);
    // bounded by the same cap, oldest evicted first (= no relaxation for the
    // evicted ids, fail closed). The path value is what makes the relaxation
    // one-shot and byte-bound to the reported intent.
    const insideDeliveryWriteIntentPathByToolCallId = new Map();
    const rememberInsideDeliveryWriteIntent = (toolCallId, intentPath) => {
      if (!isConfirmableToolCallId(toolCallId) || typeof intentPath !== "string") return;
      if (insideDeliveryWriteIntentPathByToolCallId.has(toolCallId)) {
        insideDeliveryWriteIntentPathByToolCallId.delete(toolCallId);
      }
      if (insideDeliveryWriteIntentPathByToolCallId.size >= MAX_PENDING_DELIVERY_WRITE_INTENTS) {
        const oldest = insideDeliveryWriteIntentPathByToolCallId.keys().next().value;
        insideDeliveryWriteIntentPathByToolCallId.delete(oldest);
      }
      // Re-inserting moves the id to the newest position (Map preserves order).
      insideDeliveryWriteIntentPathByToolCallId.set(toolCallId, intentPath);
    };
    const describeOutsideViolation = (rawPath, verdict, physicalLanding) => describeIsolationOutsideWrite({
      rawPath,
      verdict,
      effectiveCwd: this.effectiveCwd,
      redact: this._redact,
      physicalLanding,
      rootsFn: this.isolationRootsFn,
    });
    // M12-14: classify WHY a reported write fails the delivery containment
    // gate. Returns null when the event is not a violating write, otherwise
    // { reason } — a closed-set ISOLATION_VIOLATION_REASONS member — plus, for a
    // physical_unresolved verdict, the closed-set { errorCode } and the TD-336
    // { path, observedErrorCode } extras from the classifier result. Non-delivery
    // runs are never gated (unchanged). Correlation failures are checked BEFORE
    // the path checks, mirroring the prior boolean short-circuit exactly — the
    // gate itself (what fails closed) is unchanged; only the truthful reason is
    // new. Async because a containment verdict on a transient filesystem error
    // is retried (see classifyWithPhysicalRetry) before it is final.
    const classifyDeliveryWriteViolation = async (rawEvent) => {
      if (!this.deliveryContext) return null;
      // 会审修正（TD-336）第一层：落盘的相对 path 是 resolve() 规整后的产物——
      // 分隔符与 "." 段已被改写，密钥值里含 `\`、`//`、`/./` 时字面已对不上，
      // 脱敏的字面替换会失手。所以只在原始报告路径无可脱敏内容（redact 原样
      // 返回）时才把相对 path 往下传；其余情况宁可弃 path。errorCode /
      // observedErrorCode 不受影响（错误码不是路径文本）。
      const gatePersistedPath = (rawPath, path) => (
        path !== undefined && this._redact(rawPath) === rawPath ? { path } : {}
      );
      // TD-399: a redo-assisted inside verdict leaves a state-free run.event
      // fact (first verdict, redo count, reported relative path). It is
      // advisory: a failed append is swallowed and never changes the gate.
      // The relative path follows the same TD-336 layer-1 withholding as the
      // unresolved `path` field.
      const containmentDepsFor = (eventKind, rawPath) => ({
        ...(this.containmentDeps ?? {}),
        onRecheckPassed: async ({ firstVerdict, retries, path }) => {
          try {
            // The reported relative path is untrusted text like every other
            // isolation path: exact + credential-shape redaction, home folding,
            // control/bidi escaping and the shared 300-char bound, through the
            // SAME isolationDisplayPath used by resolvedPath. TD-336 layer 1
            // still withholds it when the raw report itself was redactable.
            const withheld = gatePersistedPath(rawPath, path).path;
            const displayPath = typeof withheld === "string"
              ? isolationDisplayPath(withheld, this._redact, homedir())
              : null;
            await this.transcript.append("run.event", {
              kind: "isolation_recheck_passed",
              eventKind,
              firstVerdict,
              retries,
              ...(typeof displayPath === "string" && displayPath.length > 0
                ? { path: displayPath }
                : {}),
            });
          } catch { /* advisory fact — never fail the containment decision */ }
        },
      });
      if (rawEvent?.kind === "write_intent") {
        if (rawEvent.correlationStatus !== WRITE_INTENT_CORRELATION_STATUS.TRACKED) {
          switch (rawEvent.correlationStatus) {
            case WRITE_INTENT_CORRELATION_STATUS.MISSING_TOOL_CALL_ID:
              return { reason: "write_intent_missing_tool_call_id" };
            case WRITE_INTENT_CORRELATION_STATUS.DUPLICATE_TOOL_CALL_ID:
              return { reason: "write_intent_duplicate_tool_call_id" };
            case WRITE_INTENT_CORRELATION_STATUS.PENDING_LIMIT:
              return { reason: "write_intent_pending_limit" };
            default:
              return { reason: "write_intent_correlation_unconfirmed" };
          }
        }
        if (!isConfirmableToolCallId(rawEvent.toolCallId)) {
          return { reason: "write_intent_missing_tool_call_id" };
        }
        if (pendingDeliveryWriteToolCallIds.has(rawEvent.toolCallId)) {
          return { reason: "write_intent_duplicate_tool_call_id" };
        }
        if (pendingDeliveryWriteToolCallIds.size >= MAX_PENDING_DELIVERY_WRITE_INTENTS) {
          return { reason: "write_intent_pending_limit" };
        }
        const { verdict, errorCode, path, observedErrorCode, physicalLanding } = await classifyReportedWriteIntentContainment(
          rawEvent.path,
          this.effectiveCwd,
          containmentDepsFor("write_intent", rawEvent.path),
        );
        if (verdict === "inside") {
          rememberInsideDeliveryWriteIntent(rawEvent.toolCallId, rawEvent.path);
          return null;
        }
        return {
          reason: `write_intent_${verdict}`,
          errorCode,
          observedErrorCode,
          ...gatePersistedPath(rawEvent.path, path),
          ...((verdict === "lexical_outside" || verdict === "physical_outside")
            ? describeOutsideViolation(rawEvent.path, verdict, physicalLanding)
            : {}),
        };
      }
      if (rawEvent?.kind === "file_written") {
        const { verdict, errorCode, path, observedErrorCode, unresolvedAt, physicalLanding } = await classifyReportedWriteContainment(
          rawEvent.path,
          this.effectiveCwd,
          containmentDepsFor("file_written", rawEvent.path),
        );
        // The qualification is consumed by the FIRST confirmation for this
        // tool call, even when that confirmation is not itself relaxed: a
        // second file_written can never enjoy the relaxation.
        const intentPath = isConfirmableToolCallId(rawEvent.toolCallId)
          ? insideDeliveryWriteIntentPathByToolCallId.get(rawEvent.toolCallId)
          : undefined;
        if (intentPath !== undefined) {
          insideDeliveryWriteIntentPathByToolCallId.delete(rawEvent.toolCallId);
        }
        if (verdict === "inside") return null;
        // TD-372 (review fix): the qualification is bound to the intent's EXACT
        // raw path and is one-shot. It only covers one provable ordinary file
        // write: ENOENT from the target itself (not a failed worktree-root
        // realpath), identical raw paths, no `\\?\`/`\\.\`/UNC prefix, a
        // canonical Win32 segment shape (no trailing dot/space, ADS colon, or
        // reserved device name such as NUL), and no redaction marker (DeepSeek
        // redacts the event before enqueueing it). Everything else keeps the
        // pre-batch fail-closed behavior: no toolCallId (a write first seen at
        // completion carries none, TD-361), no matching inside intent, a
        // non-ENOENT error, physical_outside, or a failed root realpath.
        // Known boundary (not defended): swapping the junction between the
        // intent check and the write is TOCTOU; the backend-reported intent is a
        // signal, and the control plane guarantees "fail and withhold delivery",
        // not the disk.
        const relaxedByInsideIntent = intentPath !== undefined
          && isTd372RelaxableConfirmation({
            verdict,
            errorCode,
            unresolvedAt,
            intentPath,
            fileWrittenPath: rawEvent.path,
          });
        if (relaxedByInsideIntent) return null;
        return {
          reason: `file_written_${verdict}`,
          errorCode,
          observedErrorCode,
          ...gatePersistedPath(rawEvent.path, path),
          ...((verdict === "lexical_outside" || verdict === "physical_outside")
            ? describeOutsideViolation(rawEvent.path, verdict, physicalLanding)
            : {}),
        };
      }
      return null;
    };
    const markRunningOnce = async (reason) => {
      if (this.state !== "running" && !TERMINAL_STATES.includes(this.state)) {
        await this._transition(this.state, "running", reason);
      }
    };

    try {
      for await (const rawEvent of this.handle.events(controller.signal, {
        pollInterval,
        silentTimeout,
        // M12-16: for a correctable run, drain the transcript-backed correction
        // queue on each wake of THIS control loop (the same loop that consumes
        // backend events — no second semantic owner). 第 165 批（TD-394）：复用
        // run（含不可插话的车道）也需要轮询拍来尽早绑定 provider 会话 id。
        ...(this.correctable || this.sessionReuse ? {
          onPollTick: async () => {
            if (this.correctable) await this._pollCorrections();
            await this._bindProviderSession();
          },
        } : {}),
      })) {
        const ev = this._redact(rawEvent);
        // 若已被 abort，停止处理后续事件（避免覆盖 aborted 状态）
        if (this._aborted) break;
        // TD-99：若 _transition 把内存 state 同步为终态（外部写了终态，仲裁 rejected），
        // 不再消费后续 backend events。
        if (TERMINAL_STATES.includes(this.state)) {
          doneReason = null;
          break;
        }
        // 第 165 批（TD-394）：每收到一个事件就读一次 provider 会话 id；第一次拿到
        // 可寻址的 native id 就落绑定事实（先停再续的预检不必等流结束）。
        await this._bindProviderSession();
        if (ev.kind === "message") {
          // 首个 message → 转 running
          await markRunningOnce(STATE_CHANGE_REASON.first_message);
          messages.push({ info: { role: ev.role }, parts: ev.parts });
          // N4 修复：message 事件落 transcript（run.event, kind=message）。
          // 原 bug：只 push 内存数组不落盘 → transcript（source of truth）重建不出
          // worker 文字产出（collect/事后审计拿不到 assistant text）。tool 证据早就在落，
          // 这里补齐文字产出，使 transcript 完整可重建。影响所有 backend。
          const { kind, ...msgRest } = ev;
          await this.transcript.append("run.event", { kind, ...msgRest });
        } else if (ev.kind === "metrics") {
          await markRunningOnce(STATE_CHANGE_REASON.first_event);
          // TD-333（决定 0114 §3）：把后端声明的用量计量范围与首个请求用量
          // 随 run.metrics 落盘。旧事件没有这两个字段时，读侧按 backend 类
          // 声明解释范围；首个请求只有后端看得到逐请求用量才写。
          const usageScope = normalizeUsageScope(this.backend?.usageScope);
          const firstRequest = normalizeFirstRequest(ev.firstRequest);
          metrics = { ...ev, usageScope, ...(firstRequest ? { firstRequest } : {}) };
          await this.transcript.append("run.metrics", {
            tokens: ev.tokens,
            usageScope,
            ...(typeof ev.costUsd === "number" ? { costUsd: ev.costUsd } : {}),
            ...(firstRequest ? { firstRequest } : {}),
          });
          // 预算闸门检查：累计 effective tokens，超限即标记并打断循环。
          // tokens 是 session 级累计值（非增量），直接比对即可。
          if (typeof tokenBudget === "number" && ev.tokens) {
            const t = ev.tokens;
            budgetUsed = (t.input ?? 0) + (t.output ?? 0) + (t.reasoning ?? 0);
            const effective = budgetUsed * tokenBudgetMultiplier;
            if (effective > tokenBudget) {
              budgetExceeded = true;
              break;
            }
          }
        } else if (ev.kind === "done") {
          if (
            this.deliveryContext
            && ev.reason === "completed"
            && pendingDeliveryWriteToolCallIds.size > 0
          ) {
            isolationViolationKind = "write_intent";
            isolationViolationReason = "write_intent_pending_at_completion";
            break;
          }
          doneReason = ev.reason;
          doneError = ev.error;
          // M12-21B gap #1: capture only the closed-set valid marker. The
          // DONE_MARKERS membership check is the gate that guarantees we never
          // persist an unknown/raw value onto the run.completed fact.
          // 第 165 批（TD-394）：确认型后端可能消费多个 result；后到的 completed
          // done 覆盖先前的 marker（没有 marker 就是 null，不让旧标记冒充本轮）。
          if (ev.reason === "completed") {
            doneMarker = typeof ev.marker === "string" && DONE_MARKERS.includes(ev.marker)
              ? ev.marker : null;
          }
          // 第 165 批（TD-394）：确认型后端在 done 时先补送待送纠偏；只要还有
          // "已送达但未确认"的 uuid 就继续等。claude 可能把纠偏并进当前轮（一个
          // result 覆盖原轮+纠偏），因此不能按"每条纠偏多一个 result"计数。
          // 非确认型后端（kimi-web 等在后端内部结算完才给 done）保持改动前的语义：
          // 第一个 done 立即收口，不在 done 里补送。
          if (this.acknowledgesCorrections) {
            await this._pollCorrections({ force: true });
            // 正在处理的这个 done 就是此前被越过纠偏的"下一个 result"——它们已执行。
            this._crossedDoneCorrections.clear();
            if (this._pendingCorrectionAcks.size > 0) {
              // 越过这个 done：只有之后再出现的 done 才能收口。记下这一轮新送达
              // 的纠偏；即使稍后收到回显，只要没等到下一个 result，仍按未执行结算。
              this._awaitingPostAckDone = true;
              for (const [uuid, correctionId] of this._pendingCorrectionAcks) {
                this._crossedDoneCorrections.set(uuid, correctionId);
              }
              continue;
            }
            // 越过之后（或从未越过）都已结算完，可以收口。
            this._awaitingPostAckDone = false;
          }
          break;
        } else if (ev.kind === "correction_acknowledged") {
          // 第 165 批（TD-394）：按 uuid 对账。认得的才移除；首条提示的回显、
          // 运行时自己的后台通知等 uuid 不认识的回显直接忽略，不参与计数。
          if (typeof ev.uuid === "string") this._pendingCorrectionAcks.delete(ev.uuid);
        } else if (ev.kind === "thinking" || ev.kind === "runtime_activity") {
          await markRunningOnce(STATE_CHANGE_REASON.first_event);
          // Provider activity is a payload-free supervision fact. Persist it
          // for the wait family/run_activity/dashboard visibility, but do not
          // count it as delivery evidence or expose the provider's raw stream
          // payload.
          const { kind, ...rest } = ev;
          await this.transcript.append("run.event", { kind, ...rest });
        } else if (
          ev.kind === "command" ||
          ev.kind === "file_written" ||
          ev.kind === "write_intent" ||
          ev.kind === "tool_use" ||
          ev.kind === "tool_result"
        ) {
          const writeViolation = await classifyDeliveryWriteViolation(rawEvent);
          if (writeViolation) {
            isolationViolationKind = rawEvent.kind;
            isolationViolationReason = writeViolation.reason;
            isolationViolationErrorCode = writeViolation.errorCode ?? null;
            isolationViolationPath = writeViolation.path ?? null;
            isolationViolationObservedErrorCode = writeViolation.observedErrorCode ?? null;
            isolationViolationDestination = writeViolation.destination ?? null;
            isolationViolationReportedPath = writeViolation.reportedPath ?? null;
            isolationViolationResolvedPath = writeViolation.resolvedPath ?? null;
            isolationViolationPhysicalLanding = writeViolation.physicalLanding ?? null;
            isolationViolationEscapedAt = writeViolation.escapedAt ?? null;
            break;
          }
          await markRunningOnce(STATE_CHANGE_REASON.first_event);
          // 证据链事件（M6-2）：落盘到 transcript run.event，收集供 scorecard 核验。
          // 不触发状态转移（和 metrics 一样是旁路信息）。
          const { kind, ...rest } = ev;
          await this.transcript.append("run.event", { kind, ...rest });
          if (this.deliveryContext) {
            if (rawEvent.kind === "write_intent") {
              pendingDeliveryWriteToolCallIds.add(rawEvent.toolCallId);
            } else if (rawEvent.kind === "tool_result" && rawEvent.isError === true) {
              pendingDeliveryWriteToolCallIds.delete(rawEvent.tool);
            } else if (rawEvent.kind === "file_written") {
              pendingDeliveryWriteToolCallIds.delete(rawEvent.toolCallId);
            }
          }
          if (ev.kind !== "write_intent") evidence.push(ev);
        }
      }
      // ADR-0030（TD-151）：等待窗到期不再产生 timed_out——到期事实已在定时器
      // 回调里落盘（run.observation_deadline_reached），此处无需任何终态动作。
      // 流结束的原因由下方 doneReason / externalAborted 分支如实分派。
    } finally {
      this._waitControllers.delete(controller);
      clearTimeout(timer);
      // A fired timer owns an asynchronous append. Join it before terminal
      // cleanup/return; another waiter may have started the same run-level write.
      await this._observationDeadlineWrite;
    }

    // provider 会话复用，运行时自产 id 的运行期补记（2026-09-21，ADR-0031 §3.6 形状；
    // TD188 2026-09-27 delivery 侧收口）：codex / kimi 的会话 id 由**运行时**产生且
    // 只在流里出现，晚于 spawn 时刻那条 session.created——而 §3.6 的续接关联读的
    // 正是绑定转录里的会话事实。按 run 形状分流两条写侧：
    //   - 非 delivery 复用 run（既有写侧，字节兼容）：补记第二条绑定
    //     session.created（读取侧取 LAST-bound，故后者胜出）。
    //   - delivery 复用 run（TD188）：绝不补第二条 session.created——M12-19
    //     process_missing 恢复要求恰好一条绑定 session.created 且 backendSessionId
    //     恰为 "proc_<pid>"（唯一进程身份）。改为追加一条独立有界绑定事实
    //     run.provider_session_bound {backend, backendSessionId(原 spawn 身份),
    //     providerSessionId(wire 观察到的 native id)}——共享读取器
    //     （resolvePriorProviderSessionId）优先采信并严格校验它（runId 信封 /
    //     唯一性 / native 非空且非占位 / 与原 spawn 身份一致），坏事实拒绝、绝不
    //     回落旧值遮蔽。不猜 id、不把 opaque UUID 当 native id。
    // 共同边界：①只对复用 run 生效（非复用 run 保持恰好一条 session.created）；
    // ②本 Run 至多写一次（_providerSessionFactWritten 防并发等待者重复）；
    // ③未观察到 id 或已终态则不记——静默不写胜过写一个不可归因的 id：下次
    // resume 会 fail-closed 拒绝（Codex 的 proc-only 缺证据由 backend 钩子/
    // continueRun 预检拒成 no_provider_session 或 start 侧固定拒绝）。
    // 第 165 批（TD-394）：流结束处的补记保留原样，作为运行期没能早绑时的兜底。
    // 早绑成功后 _providerSessionFactWritten 已置位，这里不会重复落事实。
    if (this.sessionReuse && !TERMINAL_STATES.includes(this.state)
      && !this._providerSessionFactWritten
      && typeof this.handle?.providerSessionId === "function") {
      const providerSessionId = this.handle.providerSessionId();
      if (typeof providerSessionId === "string" && providerSessionId.length > 0
        && providerSessionId !== this.result?.backendSessionId) {
        this._providerSessionFactWritten = true;
        if (this.deliveryContext) {
          await this.transcript.append(PROVIDER_SESSION_BOUND_EVENT, {
            backend: this.result?.backend,
            backendSessionId: this.result?.backendSessionId,
            providerSessionId,
          });
        } else {
          await this.transcript.append("session.created", {
            backend: this.result?.backend,
            backendSessionId: providerSessionId,
            serveUrl: this.agent?.serveUrl,
          });
        }
      }
    }

    this._removeFromManager();

    // TD-234 验收修（astra R1，2026-10-08）：终态化尾部（摘除后到返回/抛出）包
    // try/finally——终态写入抛读错误等意外时，_runCleanup 仍兜底执行（run 已摘
    // 除，不清理会遗留会话/资源；_cleaned 幂等使各分支既有调用不受影响；兜底
    // 自身失败吞掉，不遮蔽原始错误）。
    try {

    // M10-pre3C: if an external signal aborted the wait (and no other path has
    // already terminalized this run), route it through _abortInternal so the
    // terminal fact is exactly one aborted — not fabricated.
    // This wins over the stream-ended branches below.
    if (externalAborted && !TERMINAL_STATES.includes(this.state) && !this._aborted) {
      await this._abortInternal(STATE_CHANGE_REASON.external_signal);
    }

    if (this._aborted) {
      await this._runCleanup();
      return _loserResult("aborted", { messages, evidence, metrics });
    }

    const externalTerminalState = await this._externalTerminalState();
    if (externalTerminalState) {
      this.state = externalTerminalState;
      await this._runCleanup();
      return _loserResult(externalTerminalState, { messages, evidence, metrics });
    }

    if (isolationViolationKind) {
      // M12-14: persist the closed-set code/eventKind/reason. TD-336: a
      // physical_unresolved reason also carries the workspace-relative reported
      // path (redacted by the same this._redact the run.event stream goes
      // through) and the raw last-failure code as a bounded well-formed token.
      // The additive reason is persisted only when it is an exact closed-set
      // member; readers treat an absent reason as unknown. The same closed-set
      // rule governs the additive errorCode: it is persisted only for a
      // physical_unresolved reason and only as an ISOLATION_PHYSICAL_ERROR_CODES
      // member (an unexpected code was already normalized to "other" at
      // classification time).
      //
      // TD-373 (Owner approved 2026-11-25): a CONFIRMED-outside reason
      // (lexical_outside / physical_outside) now also records where the worker
      // tried to write — a closed-set `destination`, the redacted
      // `reportedPath`, the redacted `resolvedPath`, and (physical only, best
      // effort) the `escapedAt` level. TD-399 adds `physicalLanding` — the raw
      // path the classifier's LAST realpath call resolved (physical only), same
      // display/redaction pipeline — so a future misjudgment names the landing
      // it actually observed. Both path fields went through the one
      // redaction pipeline (exact + shape redaction, home → "~", control
      // escaping, 300-char bound, final redaction pass); they are still
      // UNTRUSTED worker text (JSON-escaped when written) and every display
      // surface must sanitize/bound again itself. The rejected call's body,
      // first line, hash and byte count are never recorded. Correlation and
      // physical_unresolved reasons keep their existing fields only; those
      // reasons never carry the new destination fields.
      const isolationReasonPayload = ISOLATION_VIOLATION_REASONS.includes(isolationViolationReason)
        ? { reason: isolationViolationReason }
        : {};
      const isolationErrorCodePayload = typeof isolationViolationReason === "string"
        && isolationViolationReason.endsWith("_physical_unresolved")
        && ISOLATION_PHYSICAL_ERROR_CODES.includes(isolationViolationErrorCode)
        ? { errorCode: isolationViolationErrorCode }
        : {};
      // 会审修正（TD-336）第二层：即使第一层放行，resolve() 的规整也可能把原本
      // 不匹配的文本拼成密钥字面（例如 mark//er → mark/er），所以落盘前仍要过
      // 同一个 this._redact——两层各挡一种绕法。
      const isolationPathPayload = typeof isolationViolationReason === "string"
        && isolationViolationReason.endsWith("_physical_unresolved")
        && typeof isolationViolationPath === "string"
        && isolationViolationPath.length > 0
        ? { path: this._redact(isolationViolationPath) }
        : {};
      const isolationObservedCodePayload = typeof isolationViolationReason === "string"
        && isolationViolationReason.endsWith("_physical_unresolved")
        && typeof isolationViolationObservedErrorCode === "string"
        && OBSERVED_FS_ERROR_CODE_RE.test(isolationViolationObservedErrorCode)
        ? { observedErrorCode: isolationViolationObservedErrorCode }
        : {};
      const isolationOutsideReason = typeof isolationViolationReason === "string"
        && (isolationViolationReason.endsWith("_lexical_outside")
          || isolationViolationReason.endsWith("_physical_outside"));
      const isolationOutsidePayload = isolationOutsideReason
        ? {
          destination: ISOLATION_DESTINATIONS.includes(isolationViolationDestination)
            ? isolationViolationDestination
            : "other",
          ...(typeof isolationViolationReportedPath === "string"
            && isolationViolationReportedPath.length > 0
            ? { reportedPath: this._redact(isolationViolationReportedPath) }
            : {}),
          ...(typeof isolationViolationResolvedPath === "string"
            && isolationViolationResolvedPath.length > 0
            ? { resolvedPath: this._redact(isolationViolationResolvedPath) }
            : {}),
          ...(isolationViolationReason.endsWith("_physical_outside")
            && typeof isolationViolationPhysicalLanding === "string"
            && isolationViolationPhysicalLanding.length > 0
            ? { physicalLanding: this._redact(isolationViolationPhysicalLanding) }
            : {}),
          ...(isolationViolationReason.endsWith("_physical_outside")
            && typeof isolationViolationEscapedAt === "string"
            && isolationViolationEscapedAt.length > 0
            ? { escapedAt: this._redact(isolationViolationEscapedAt) }
            : {}),
        }
        : {};
      const tResult = await this._transition(this.state, "failed", STATE_CHANGE_REASON.workdir_escape, {
        factEvents: [
          {
            type: "run.isolation_violation",
            payload: {
              code: "workdir_escape",
              eventKind: isolationViolationKind,
              ...isolationReasonPayload,
              ...isolationErrorCodePayload,
              ...isolationPathPayload,
              ...isolationObservedCodePayload,
              ...isolationOutsidePayload,
            },
          },
          {
            type: "run.error",
            payload: { phase: "isolation", code: "workdir_escape" },
          },
        ],
      });
      await this._runCleanup();
      return _loserResult(tResult.state, {
        messages,
        evidence,
        metrics,
        isolationViolation: true,
      });
    }

    // 预算硬闸门（S1-1）：超限即转 failed + 兜底 abort。独立于 done/timeout，
    // 优先级最高——即使 backend 想报 completed，超预算就是超预算。
    if (budgetExceeded) {
      await this.transcript.append("run.budget_exceeded", {
        budget: tokenBudget,
        used: budgetUsed,
        multiplier: tokenBudgetMultiplier,
        backendSessionId: this.result.backendSessionId,
      });
      // S1-3 告警：超预算是重大事件，立即弹窗 + 写 ALERTS.log（告警失败不阻塞终态）
      raiseAlert("budget",
        `token budget exceeded: used ${budgetUsed}×${tokenBudgetMultiplier} > ${tokenBudget}`,
        { runId: this.runId, logPath: this._alertsLogPath() },
      ).catch(() => { /* 告警失败不影响终态 */ });
      const tResult = await this._transition(this.state, "failed", STATE_CHANGE_REASON.budget_exceeded);
      await this._runCleanup();
      // TD-99：若输给先到的终态（如外部 abort），返回与现有终态一致的结果。
      if (!tResult.accepted) return _loserResult(tResult.state, { messages, evidence, metrics, budgetExceeded: true });
      return _loserResult("failed", { messages, evidence, metrics, budgetExceeded: true });
    }

    // ADR-0030（TD-151）：原 `if (timedOut)` 分支（定时器 → timed_out 终态 +
    // run.timed_out 事实 + 兜底杀 session）随定时器 abort 臂一并废弃——到期不再
    // 是终止语义。timed_out 仍保留在 TERMINAL_STATES / findState / diagnosis 的
    // 读取面（legacy 转录兼容）；STATE_CHANGE_REASON.timeout 保留在冻结闭集
    // （读侧容忍历史值），生产者不再使用。

    // 第 165 批（TD-394）：确认型后端还有"已送达未确认"的纠偏、或已经因为待确认
    // 纠偏越过了一个 done，而下一个 done 始终没来时流就结束了——不能把早先的成功
    // 结果当完成，也不能当作普通失败后把 delivered 留在账上。按失败收口，带退出码；
    // 未确认/未等到新 done 的纠偏都结算为未执行。
    if (this.acknowledgesCorrections
      && (this._pendingCorrectionAcks.size > 0 || this._awaitingPostAckDone)) {
      const exitCode = typeof this.handle?.exitCode === "function" ? this.handle.exitCode() : null;
      const exitText = Number.isInteger(exitCode) ? `exit code ${exitCode}` : "exit code unknown";
      const unconfirmed = new Set([
        ...this._pendingCorrectionAcks.values(),
        ...this._crossedDoneCorrections.values(),
      ]);
      this._pendingCorrectionAcks.clear();
      this._crossedDoneCorrections.clear();
      this._awaitingPostAckDone = false;
      for (const correctionId of unconfirmed) {
        try {
          await this.transcript.appendCorrectionRejected({ correctionId, reason: "terminal_race" });
        } catch { /* best-effort: cleanup still settles the request */ }
      }
      await this.transcript.append("run.error", {
        phase: "wait",
        error: `backend stream ended with unconfirmed corrections (${exitText})`,
      });
      const unconfirmedResult = await this._transition(this.state, "failed", STATE_CHANGE_REASON.backend_stream_ended);
      await this._runCleanup();
      if (!unconfirmedResult.accepted) {
        return _loserResult(unconfirmedResult.state, { messages, evidence, metrics });
      }
      throw new Error("backend stream ended with unconfirmed corrections");
    }

    if (doneReason === "completed") {
      // scorecard 门控（M6-6，opt-in）：有 rules 才检查。
      // agent 自报完成只是必要条件，scorecard 验过证据才是充分条件。
      // 不通过 → 转 failed（gate 默认）；P4 决策C：rules.mode==="warn" 时仅记 scorecard.warn
      // 不阻断，run 仍 completed（渐进引导而非硬拦；防伪完成的 requireEvidence 默认可走 warn）。
      if (this.scorecardRules) {
        // 证据事件转成 scorecard 需要的 transcript 事件格式
        const scorecardEvents = [
          ...evidence.map((e) => ({ type: "run.event", ...e })),
          // 附带 messages 供 requireAssistantText 检查（纵深防御：防 completed 但无 text 答案）
          ...messages.map((m) => ({ type: "run.message", role: m.info?.role, parts: m.parts })),
          // TD-150 批A（T2）：--read-only 声明的 run 在此注入合成事实，
          // checkScorecard 的 TD-145 豁免判定才能在活路径上吃到。
          ...(this.readOnlyDeclared ? [{ type: "run.read_only_declared" }] : []),
          // TD-150 批A（T2）：闭集 marker 挂到合成 run.completed 上——
          // hasEvidence 零证据失败的 detail 升级为区分性文案。签名与
          // "checkScorecard 不读 transcript 文件"契约不变。
          { type: "run.completed", ...(doneMarker ? { completionMarker: doneMarker } : {}) },
        ];
        const scResult = await checkScorecard({
          events: scorecardEvents,
          cwd: this.effectiveCwd,
          rules: this.scorecardRules,
          // 决定 0072：退出码推断只对声明"能产出命令退出码证据"的 backend 启用。
          inferCommandExitCode: this.backend?.reportsCommandExitCode === true,
        });
        await this.transcript.append("scorecard.checked", {
          passed: scResult.passed,
          checks: scResult.checks,
        });
        if (!scResult.passed) {
          const detail = scResult.checks
            .filter((c) => !c.passed)
            .map((c) => `${c.name}: ${c.detail ?? "failed"}`)
            .join("; ");
          // P4 决策C：warn-only。记 warn 事件但不转 failed，继续走 completed。
          if (this.scorecardRules.mode === "warn") {
            await this.transcript.append("scorecard.warn", { detail, checks: scResult.checks });
          } else {
            await this.transcript.append("run.error", { phase: "scorecard", detail });
            const tResult = await this._transition(this.state, "failed", STATE_CHANGE_REASON.scorecard_failed);
            await this._runCleanup();
            if (!tResult.accepted) return _loserResult(tResult.state, { messages, evidence, metrics, scorecard: scResult });
            // TD-150 批A（T3）：交付类 + completed_empty + scorecard 门拦下 →
            // no_effect 告警（fire-and-forget，防重；告警失败不影响终态）。
            this._raiseNoEffectAlert(doneMarker,
              "delivery run rejected by scorecard gate — backend produced no model work");
            return _loserResult("failed", { messages, evidence, metrics, scorecard: scResult });
          }
        }
      }
      // TD-99：run.completed 与 completed state_change 同批原子提交（factEvents）。
      // rejected 时不留 run.completed fact。
      // TD-103 Phase 3A: delivery packaging before terminal completion.
      if (this.deliveryContext && !this._deliveryPackaged) {
        this._deliveryPackaged = true;
        // Re-check external terminal before packaging
        const preTerminal = await this._externalTerminalState();
        if (preTerminal) {
          this.state = preTerminal;
          await this._runCleanup();
          return _loserResult(preTerminal, { messages, evidence, metrics });
        }

        const deliveryResult = await this._finalizeDelivery();
        if (deliveryResult.success) {
          // Packaging succeeded — delivery_created as attemptEvent (always written, even if
          // transition rejected), run.completed as factEvent (only on accepted).
          // This eliminates the orphan-delivery-commit window: no matter what happens to
          // the transition, the delivery fact is in the same atomic batch.
          const tResult = await this._transition(this.state, "completed", STATE_CHANGE_REASON.done, {
            attemptEvents: [
              { type: "run.delivery_created", payload: { delivery: deliveryResult.ref } },
            ],
            factEvents: [{
              type: "run.completed",
              payload: {
                backendSessionId: this.result.backendSessionId,
                messageCount: messages.length,
                ...(doneMarker ? { completionMarker: doneMarker } : {}),
              },
            }],
          });
          await this._runCleanup();
          if (!tResult.accepted) {
            // Race lost — delivery_created was written as attemptEvent (atomic with rejection).
            return _loserResult(tResult.state, { messages, evidence, metrics, delivery: deliveryResult.ref });
          }
          // TD-103 Phase 3B: verify the delivery AFTER completion + cleanup.
          // Run terminal stays completed regardless of verification outcome.
          const verifiedRef = await this._verifyDeliveryResult(deliveryResult.ref);
          const baseResult = _loserResult("completed", { messages, evidence, metrics, delivery: verifiedRef.delivery });
          if (verifiedRef.outcome === "failed") {
            return { ...baseResult, verificationFailed: true };
          }
          if (verifiedRef.outcome === "unavailable") {
            return { ...baseResult, verificationUnavailable: true };
          }
          return { ...baseResult, verificationFailed: false };
        } else {
          // Packaging failed — delivery_failed as attemptEvent (always written),
          // run.error as factEvent (only on accepted).
          const errCode = deliveryResult.error.code;
          const errMsg = deliveryResult.error.message;
          // TD-150 批A（T1）：doneMarker 存在时事件携带 completionMarker
          // （absent 非 null，仓库惯例），且 delivery_failed 的 message 升级为
          // 区分性文案——打包失败且 worker 未产生模型工作。PACKAGING_FAILURE_CODES
          // 与诊断码闭集零变更；result.deliveryError 仍透传 sanitized 原文。
          // 空 diff 且 worker 的最终回复按合同上报了越界停手：这是"明确拒绝并说明了
          // 原因"，不是"什么都没做"——事件携带闭集标记 workerDeclared（absent 非
          // null；不带路径/理由自由文本），诊断面据此区分。失败码闭集零变更。
          const workerDeclared = errCode === "empty_diff" && declaredScopeExpansion(messages)
            ? WORKER_DECLARED_SCOPE_EXPANSION
            : null;
          // 打包环境类别（闭集投影，absent 非 null）：只来自错误对象的结构化
          // 属性，不回显消息原文；deliveryCode 与各闭集零变更。
          const errorClass = deliveryResult.error.errorClass ?? null;
          const failedMessage = doneMarker
            ? `${errMsg} — packaging failed and the worker produced no model work`
            : workerDeclared
              ? `${errMsg} — the worker stopped on purpose and reported SCOPE_EXPANSION_REQUIRED (its final message states the path and reason)`
              : errMsg;
          const tResult = await this._transition(this.state, "failed", STATE_CHANGE_REASON.delivery_failed, {
            attemptEvents: [
              {
                type: "run.delivery_failed",
                payload: {
                  deliveryCode: errCode,
                  message: failedMessage,
                  ...(doneMarker ? { completionMarker: doneMarker } : {}),
                  ...(workerDeclared ? { workerDeclared } : {}),
                  ...(errorClass ? { errorClass } : {}),
                  // 第 135 批续修 4：打包中途发生过索引重置时，失败事件也带这份
                  // 有界事实（仓库相对路径；absent 非 null）。
                  ...(deliveryResult.error.stagedResetPaths
                    ? { stagedResetPaths: deliveryResult.error.stagedResetPaths,
                        ...(deliveryResult.error.stagedResetTruncated ? { stagedResetTruncated: true } : {}) }
                    : {}),
                },
              },
            ],
            factEvents: [{
              type: "run.error",
              payload: {
                phase: "delivery",
                deliveryCode: errCode,
                ...(doneMarker ? { completionMarker: doneMarker } : {}),
                ...(workerDeclared ? { workerDeclared } : {}),
                ...(errorClass ? { errorClass } : {}),
              },
            }],
          });
          await this._runCleanup();
          if (!tResult.accepted) {
            // Race lost — delivery_failed was written as attemptEvent (atomic with rejection).
            return _loserResult(tResult.state, {
              messages, evidence, metrics,
              deliveryError: { code: errCode, message: errMsg },
            });
          }
          // TD-150 批A（T3）：交付类 + completed_empty + 打包失败 → no_effect 告警。
          this._raiseNoEffectAlert(doneMarker,
            `delivery packaging failed (${errCode}) and worker produced no model work`);
          return _loserResult("failed", {
            messages, evidence, metrics,
            deliveryError: { code: errCode, message: errMsg },
          });
        }
      }

      // Non-delivery completed path (existing behavior, unchanged)
      const tResult = await this._transition(this.state, "completed", STATE_CHANGE_REASON.done, {
        factEvents: [{
          type: "run.completed",
          payload: {
            backendSessionId: this.result.backendSessionId,
            messageCount: messages.length,
            ...(doneMarker ? { completionMarker: doneMarker } : {}),
          },
        }],
      });
      await this._runCleanup();
      // TD-99：若输给先到的终态，返回与现有终态一致的结果。
      if (!tResult.accepted) return _loserResult(tResult.state, { messages, evidence, metrics });
      return _loserResult("completed", { messages, evidence, metrics });
    }
    if (doneReason === "failed") {
      // TD-95 #5 复盘：backend 崩了但证据可能已齐（worker 写了文件 + 跑了测试 exit0）。
      // 终态仍 failed（不撒谎——backend 确实崩了），但写 run.evidence_audit 让 Lead 知道
      // "证据其实通过了，任务可能做对了，需人工确认"。诊断靠 Lead，不自动改终态。
      const auditResult = _auditEvidenceOnFailure(evidence, messages);
      if (auditResult.passed) {
        await this.transcript.append("run.evidence_audit", {
          passed: true,
          note: "backend failed but evidence passed (file_written/command exit0 present) — task may be correct, verify manually",
          checks: auditResult.checks,
        });
      }
      await this.transcript.append("run.error", { phase: "wait", error: doneError ?? "unknown" });
      const tResult = await this._transition(this.state, "failed", STATE_CHANGE_REASON.backend_error);
      await this._runCleanup();
      // TD-99：failed claim 若输给先到的 aborted/completed/timed_out，不再 throw failed；
      // 返回与现有终态一致的结构化结果（loser 不改终态）。
      if (!tResult.accepted) return _loserResult(tResult.state, { messages, evidence, metrics });
      throw new Error(doneError ?? "backend reported failure");
    }
    // M10-pre3 closeout (P1-D / honesty discipline): the fallthrough below
    // previously ALWAYS wrote run.timed_out whenever doneReason was neither
    // "completed" nor "failed". That fabricated a timeout even when no deadline
    // timer existed and no abort happened — e.g. a backend whose event stream
    // simply ended without emitting a done event. That is dishonest: timed_out
    // must mean a wall-clock deadline fired.
    //
    // ADR-0030（TD-151）收紧：定时器不再 abort、不再产生 timed_out，此分支的
    // 前提（timedOut === true）已不存在——流结束且无 done 一律是诚实的
    // backend_stream_ended failed（复用既有 failed 终态仲裁，无第二终态）。
    //   - doneReason === null（流结束无 done，无 abort）→ failed，reason
    //     "backend_stream_ended"。
    if (doneReason === null) {
      await this.transcript.append("run.error", { phase: "wait", error: "backend stream ended without done" });
      const endedResult = await this._transition(this.state, "failed", STATE_CHANGE_REASON.backend_stream_ended);
      await this._runCleanup();
      if (!endedResult.accepted) return _loserResult(endedResult.state, { messages, evidence, metrics });
      throw new Error("backend stream ended without done");
    }
    // M12-11 RED FLAG B: an unknown non-null done reason is a backend failure,
    // NOT a timeout. The fallthrough previously ALWAYS wrote run.timed_out for
    // any truthy doneReason that was neither "completed" nor "failed" — so a
    // backend that emitted done("cancelled"/"stream_error"/…) with NO deadline
    // timer was mislabeled as a WAO execution deadline, and a Lead could infer
    // WAO stopped the worker when it did not.
    //
    // It now fails closed: transition to failed with a safe closed-set reason
    // (backend_unknown_reason), record a safe run.error, and throw — exactly
    // like the done(failed) / backend_stream_ended paths. The raw backend
    // reason (doneReason) is NEVER echoed on the wire or in the transition
    // reason; only the safe closed-set label is recorded. ADR-0030（TD-151）
    // 起 wait 路径的任何分支都不再产生 run.timed_out（定时器已是纯通知器）；
    // 该事件类型只存在于 legacy 转录读取。
    await this.transcript.append("run.error", {
      phase: "wait",
      error: "backend stream ended with unknown done reason",
    });
    const unknownResult = await this._transition(this.state, "failed", STATE_CHANGE_REASON.backend_unknown_reason);
    await this._runCleanup();
    if (!unknownResult.accepted) {
      return _loserResult(unknownResult.state, { messages, evidence, metrics });
    }
    throw new Error("backend stream ended with unknown done reason");
    } finally {
      try { await this._runCleanup(); } catch { /* TD-234 兜底：不遮蔽原始错误 */ }
    }
  }

  async abort(reason = STATE_CHANGE_REASON.user) {
    this._removeFromManager();
    await this._abortInternal(reason);
  }

  /**
   * 从 RunManager 的 activeRuns 移除自己。幂等：只执行一次。
   * 防止 waitForCompletion 错误路径与 abort 路径同时触发导致 onRemove 被调两次。
   */
  _removeFromManager() {
    if (this._removed) return;
    this._removed = true;
    if (this.onRemove) this.onRemove();
  }

  async _externalTerminalState() {
    try {
      const events = await readTranscript(this.transcript.filePath);
      // R20 (TD-128 M6，交付丢失向量)：外部终态采纳绑定到本 run runId
      // （this.transcript.context.runId——合法写入车道 stop/abort/backgroundRunner
      // 均经 JsonlTranscript 落盘、每行带 runId 信封，绑定对合法写入透明）。
      // 语义 = 不可归属（外 run 信封 / 无信封裸行 / 零绑定事件）→ 不采纳
      // （null），落回本 run 自身的终态化路径（done(failed)→failed、
      // done(completed)→交付打包等），fail-closed 方向（R18 W3 resume 终态门
      // 注释先例）。修复前 :2192 的无绑定采纳是交付丢失向量：append-only 尾部
      // 的外 run 伪终态行曾使 preTerminal 采纳 → 跳过 _finalizeDelivery → run
      // 以 completed-ish 收场而交付物从未打包；:2080 的流后采纳同受绑定保护
      // （外 run 伪 aborted 不再被采纳为外部终态）。
      const state = findState(events.filter((e) => e && e.runId === this.transcript.context.runId));
      return TERMINAL_STATES.includes(state) ? state : null;
    } catch {
      return null;
    }
  }

  /**
   * TD-239 残余收口（告警落点，同 runStop TD-233 修法）：本 Run 全部告警的
   * logPath 统一跟随实际写转录的目录 dirname(transcript.filePath)——覆盖
   * start/resume/runDir override 三形态（transcript 创建点均先 resolve 再
   * join，filePath 恒绝对路径），绝不回落 config.runDir 或进程 cwd。
   * transcript 在八处调用点理论上必在（都在有转录的 run 生命周期内，且各自
   * 上游已有 transcript 操作先行）；万一不可得，fail-safe 回落原 config.runDir
   * 路径，不引入新失败面。
   */
  _alertsLogPath() {
    const dir = this.transcript?.filePath
      ? dirname(this.transcript.filePath)
      : this.config.runDir;
    return join(dir, "ALERTS.log");
  }

  /**
   * TD-150 批A（T3）：交付类 run 的 completed_empty 失败出口告警（level=no_effect）。
   * 触发条件（双席定稿）：交付类 run + doneMarker==="completed_empty" + 失败出口
   * 终态 failed（scorecard 门拦或打包失败两种形态）。非交付 run 不警（咨询类已有
   * await_result 同步投影）；无 marker 不警；每 run 至多一次（防重）。
   * fire-and-forget：告警失败绝不影响终态（budget 先例、alerts.js 铁律）。
   */
  _raiseNoEffectAlert(marker, message) {
    if (!this.deliveryContext
      || marker !== "completed_empty"
      || this._noEffectAlertRaised) {
      return;
    }
    this._noEffectAlertRaised = true;
    raiseAlert("no_effect", message,
      { runId: this.runId, logPath: this._alertsLogPath() },
    ).catch(() => { /* 告警失败不影响终态 */ });
  }

  /**
   * TD-103 Phase 3A: finalize delivery by calling the packager.
   * Returns {success:true, ref} or {success:false, error:{code, message, errorClass?}}
   * (errorClass: optional closed-set environment class — SSOT src/deliveryErrorClass.js;
   * key absent, not null, when unclassifiable).
   * Never throws — packaging failures are structured results.
   * @returns {Promise<{success:true, ref:object}|{success:false, error:{code, message, errorClass?}}>}
   */
  async _finalizeDelivery() {
    try {
      const ref = await this._packageDeliveryFn(this.deliveryContext);
      return { success: true, ref };
    } catch (err) {
      // Preserve DeliveryError.deliveryCode when present; map unknown to delivery_error.
      const code = err?.deliveryCode ?? "delivery_error";
      // Sanitize message — no stack traces or stderr leakage
      const message = _sanitizeDeliveryMessage(err?.message ?? "unknown delivery error");
      // 结构化属性 → 闭集环境类别（index.lock/文件锁/权限/磁盘/spawn/超时/退出码；
      // 只读结构化属性，不读消息原文）。分不出时 errorClass 键缺席（absent 非 null）。
      const errorClass = classifyDeliveryError(err, {
        worktreePath: this.deliveryContext?.worktreePath,
      })?.errorClass ?? null;
      // 第 135 批续修 4（决定 0130 修订条）：重置发生在打包中途时，失败路径也
      // 要把这份有界事实带进 run.delivery_failed——随 delivery.js 以不可枚举
      // 属性挂在错误对象上（绝不经 JSON 序列化外漏），此处显式读出。
      const stagedResetPaths = Array.isArray(err?.stagedResetPaths)
        ? err.stagedResetPaths
        : null;
      const stagedResetTruncated = stagedResetPaths && err.stagedResetTruncated === true;
      return {
        success: false,
        error: {
          code,
          message,
          ...(errorClass ? { errorClass } : {}),
          ...(stagedResetPaths ? { stagedResetPaths, ...(stagedResetTruncated ? { stagedResetTruncated: true } : {}) } : {}),
        },
      };
    }
  }

  /**
   * TD-103 Phase 3B: verify a delivered DeliveryRef.
   * Runs after terminal completed + cleanup. Appends verification event to transcript.
   * Never changes run terminal state.
   * @param {object} deliveryRef — the committed DeliveryRef from packaging
   * @returns {Promise<{delivery: object, outcome: string}>}
   */
  async _verifyDeliveryResult(deliveryRef) {
    // TD-103 Phase 3B concurrency final closeout.
    //
    // Concurrency invariants (verified by RED→GREEN with real concurrent calls):
    //   1. The verifier computation runs exactly once regardless of caller
    //      count. All concurrent callers share _verificationComputePromise.
    //   2. The outcome append runs at most once successfully. Concurrent
    //      callers share _verificationAppendPromise. On failure, all waiters
    //      receive the same error; the promise is cleared so an explicit
    //      retry can re-attempt the append without re-running the verifier.
    //   3. The outcome event must be on disk before we report success.
    //   4. No "unrecorded pass" fallback — ever.
    //   5. DeliveryError(artifact_mismatch) from the verifier propagates as-is
    //      (it is a known proof failure, not an internal crash). Only truly
    //      unknown verifier exceptions map to execution_error.

    // Fast path: already recorded on disk.
    if (this._verificationRecorded) {
      return this._recordedVerificationResult;
    }

    // Phase 1: compute the verifier result exactly once across all callers.
    if (!this._verificationComputePromise) {
      this._verificationComputePromise = this._computeVerification(deliveryRef);
    }
    // _computeVerification always resolves to a result object:
    //   - normal result from verifyDeliveryFn
    //   - DeliveryError → failed result preserving failureCode (not re-thrown)
    //   - unknown error → execution_error result (not re-thrown)
    // Only transcript append failures (Phase 2) propagate to callers.
    const result = await this._verificationComputePromise;

    // Phase 2: append the outcome event — coalesce concurrent appends.
    if (!this._verificationAppendPromise) {
      this._verificationAppendPromise = this._appendVerificationOutcome(result);
    }
    try {
      await this._verificationAppendPromise;
    } catch (err) {
      // Append failed — clear the promise so an explicit retry can re-attempt.
      // All concurrent waiters received the same error via the shared promise.
      this._verificationAppendPromise = null;
      throw err;
    }

    // Phase 3: append succeeded — mark as recorded and return.
    // _verificationRecorded was set inside _appendVerificationOutcome before
    // the promise resolved, so this is a belt-and-suspenders check.
    if (this._verificationRecorded) {
      return this._recordedVerificationResult;
    }
    // Should not reach here — _appendVerificationOutcome sets _verificationRecorded.
    return result;
  }

  /**
   * Run the verifier exactly once. Always resolves to a result object:
   *   - normal result from verifyDeliveryFn
   *   - DeliveryError → failed result preserving the original failureCode
   *     (e.g. artifact_mismatch). Not re-thrown, not downgraded to execution_error.
   *   - unknown error → execution_error result (not re-thrown).
   *
   * Strict DeliveryError identification via instanceof — does not accept
   * forged objects with name/code fields.
   *
   * @param {object} deliveryRef
   * @returns {Promise<object>} resolved result object (never throws)
   */
  async _computeVerification(deliveryRef) {
    try {
      // M12-13: forward the persisted per-command execution budget to the
      // verifier. Absent → empty opts (the verifier's default applies); the
      // persisted value is authoritative — never widened, never retried.
      const verifyOpts = this.deliveryContext
        && Object.prototype.hasOwnProperty.call(this.deliveryContext, "verificationTimeoutMs")
        ? { timeoutMs: this.deliveryContext.verificationTimeoutMs }
        : {};
      // R23-F/B Round B (TD-130): production verification enters the machine
      // serialization gate — but ONLY when this manager relies on the DEFAULT
      // verifier. Injected verifyDeliveryFn (every existing test, internal
      // reuse) must never contend for the real machine lease during npm test.
      // createCallerGate also folds in the kill switch + anti-self-lock HELD
      // guard; null ⇒ byte-identical opts shape as before (zero drift).
      const gate = createCallerGate({
        usesDefaultVerifier: this._verifyDeliveryFn === defaultVerifyDelivery,
        // RunManager 无 lead session 概念（lineage 键属 runContinue 语义），诚实置空。
        identity: { owner: "RunManager._verifyDeliveryResult", runId: this.runId, agentId: this.agentId, sessionId: null },
      });
      const result = await this._verifyDeliveryFn(deliveryRef, {
        ...verifyOpts,
        ...(gate ? { gate } : {}),
      });
      this._pendingVerificationResult = result;
      return result;
    } catch (err) {
      // Known DeliveryError proof failure (artifact_mismatch, etc.) —
      // preserve the failureCode in a structured failed result.
      // Do NOT downgrade to execution_error, do NOT re-throw.
      if (err instanceof DeliveryError) {
        const failureCode = err.deliveryCode;
        const safeRef = {
          ...deliveryRef,
          verification: {
            ...deliveryRef.verification,
            status: "failed",
            failureCode,
            verifiedCommit: deliveryRef.deliveryCommit,
            results: [],
          },
        };
        const mapped = { delivery: safeRef, outcome: "failed", failureCode };
        this._pendingVerificationResult = mapped;
        return mapped;
      }
      // Unknown internal exception → map to safe execution_error result.
      // No stack/message/stderr leakage.
      const safeRef = {
        ...deliveryRef,
        verification: {
          ...deliveryRef.verification,
          status: "failed",
          failureCode: "execution_error",
          verifiedCommit: deliveryRef.deliveryCommit,
          results: [],
        },
      };
      const mapped = { delivery: safeRef, outcome: "failed", failureCode: "execution_error" };
      this._pendingVerificationResult = mapped;
      return mapped;
    }
  }

  /**
   * Append the verification outcome event to the transcript.
   * Sets _verificationRecorded + _recordedVerificationResult on success.
   * Throws on append failure (callers clear _verificationAppendPromise to
   * allow retry).
   * @param {object} result — the computed verifier result
   */
  async _appendVerificationOutcome(result) {
    const eventType = result.outcome === "passed"
      ? "run.delivery_verification_passed"
      : result.outcome === "failed"
        ? "run.delivery_verification_failed"
        : "run.delivery_verification_unavailable";

    await this.transcript.append(eventType, { delivery: result.delivery });

    // Successfully on disk — safe to mark as final.
    this._verificationRecorded = true;
    this._recordedVerificationResult = result;
  }

  /** 终态时清理 worktree（ephemeral 策略）。幂等，失败不阻塞。 */
  async _runCleanup() {
    // M12-16: a correctable run must leave NO correction request stranded. On
    // every terminal branch, atomically reject every still-outstanding
    // (pending/claimed) correction as terminal_race (the provider finished
    // before the queued turn could be delivered). This runs BEFORE the session
    // abort so the rejection is durable regardless of abort outcome. Best-effort
    // (never blocks terminal) and runs at most once.
    if (this.correctable && !this._correctionsClosed) {
      this._correctionsClosed = true;
      try {
        await this.transcript.rejectOutstandingCorrections({ reason: "terminal_race" });
      } catch { /* best-effort: never block terminal */ }
    }
    // 会话兜底 abort（事故修复 2026-06-17）：无论哪条终态路径（completed/failed/
    // timed_out/user-abort），清理时都必须向 serve 端 session 发送 abort。
    // HTTP 类 backend 的 session 不一定随 run 结束自行死——
    // 对无限多轮模型（DeepSeek-v4-flash）会持续烧 token 直到 quota 耗尽。
    // handle.abort 幂等：user-abort 路径已调过则 _sessionKilled 挡住重复调用；
    // 进程式 backend abort 是 no-op（进程已死），不报错。
    if (!this._sessionKilled) {
      this._sessionKilled = true;
      try {
        await this.handle?.abort?.();
      } catch {
        // 兜底 abort 失败不影响已定的终态（和 _abortInternal 一致：状态机以意图为准）
      }
      // C6（TD-38，审计 P0 收口）：serve 类 backend 的 abort 可能虚假成功（06-18 事故根因）。
      // _runCleanup 是 waitForCompletion 终态后的兜底路径（TD-35 修），此处的 abort 同样要验证。
      // 复用 verifyStopQuiet：abort 后轮询 session/message，未停则标记 + 告警（不阻断终态）。
      // 只对有 session/messages 方法的 backend（serve 类）验证；进程式（claude-code/codex）
      // abort 是 no-op 且进程已死，跳过验证。
      await this._verifyStopQuietIfCapable().catch(() => { /* 验证失败不影响终态 */ });
    }
    // TD-250（A1，决定 0056）：能力声明 backend 的终态上游会话卫生——best-effort、
    // 幂等（_upstreamSessionReleased 单发）、任何失败吞掉绝不影响已定终态。放在
    // 停止验证之后（先删会话会让 verifyStopQuiet 的探针 404，虚报
    // stop_unverified）、_cleanup 段之前（与进程/工件回收无耦合，次序无偏好）。
    await this._releaseUpstreamSession();
    // TD-251 W1a（决定 0057）：readOnly ephemeral 树的延迟释放——同样在停止验证
    // 之后、best-effort、幂等。停止未确认（stop_unverified/probe 缺席）→ 留树
    // （迟到收取窗口），周期普查兜底。
    await this._releaseDeferredWorktree();
    // 终态零丢失自动回收（只删树，分支一律保留）：同一位置（停止验证之后、
    // cleanup_done 之前），处理 W1a 之外的 persistent 隔离树。best-effort、幂等，
    // 事件追加失败不改写终态、不虚报释放。
    await this._releaseTerminalWorktree();
    if (this._cleaned || !this._cleanup) return;
    this._cleaned = true;
    try {
      await this._cleanup();
      await this.transcript.append("run.cleanup_done", {});
    } catch (error) {
      await this.transcript.append("run.cleanup_error", { error: error.message });
    }
  }

  /**
   * TD-250（A1，决定 0056）：终态上游会话卫生（kimi-web 首个声明者，能力位
   * supportsSessionRelease + backend.releaseSession；共享编排只读能力，不按
   * runtime 名分支——不变量 3）。门与事件合同（双席会审 consult_20261010220638436s4gchx）：
   *   - 门1（routing）：sessionReuse routing 在场（lead_workspace 复用轮 /
   *     continuable 线系根 / resume 轮）→ 跳过——线系可能续接，事件
   *     run.upstream_session_delete_skipped {reason:"routing"}。谓词与
   *     provider-session 绑定事实的写侧（上方 this.sessionReuse &&）同源。
   *   - 门2（completed-only）：this.state !== "completed" → 跳过
   *     {reason:"not_completed"}。this.state 是转录仲裁已接受的终态（非本地
   *     分支意见——被拒迁移回落 tResult.state）；failed/aborted 的上游轮可能
   *     仍在跑或已跑完未收，serve events 文件是迟到收取 SOP 的取证源，删了
   *     即毁证（Owner 亲自纠正过的场景：久等≠失败）。
   *   - busy 预探针在 backend 内部（releaseSession 闭集结果 skipped_busy）。
   *   - 事件族一果一名（库内惯用法 run.stop_verified/run.cleanup_done 同款，
   *     投影图是 type→label 盲载荷——outcome 字段上不了面）：deleted /
   *     already_gone / delete_skipped{reason} / delete_failed{reason[,code]}。
   *     恰好一条（能力在场且有 backendSessionId 的 run；pre-spawn 终态路径
   *     无会话，零事件——合同）。backendSessionId 是审计锚（回链 serve events
   *     文件与清扫器）；载荷绝无 token/上游回显。
   *   - 崩溃窗口（删完、事件未落盘）接受零条事实——清扫器遇 40401 记
   *     already_gone，合同内闭环。
   */
  async _releaseUpstreamSession() {
    if (this._upstreamSessionReleased) return;
    this._upstreamSessionReleased = true;
    try {
      if (this.backend?.supportsSessionRelease !== true
        || typeof this.backend?.releaseSession !== "function") {
        return;
      }
      const sessionId = this.result?.backendSessionId ?? this.handle?.backendSessionId;
      if (typeof sessionId !== "string" || sessionId.length === 0) return;
      let eventType;
      let payload;
      if (this.sessionReuse) {
        eventType = "run.upstream_session_delete_skipped";
        payload = { backendSessionId: sessionId, reason: "routing" };
      } else if (this.state !== "completed") {
        eventType = "run.upstream_session_delete_skipped";
        payload = { backendSessionId: sessionId, reason: "not_completed" };
      } else {
        const res = await this.backend.releaseSession(this.agent, sessionId);
        if (res?.outcome === "deleted") {
          eventType = "run.upstream_session_deleted";
          payload = { backendSessionId: sessionId };
        } else if (res?.outcome === "already_gone") {
          eventType = "run.upstream_session_already_gone";
          payload = { backendSessionId: sessionId };
        } else if (res?.outcome === "skipped_busy") {
          eventType = "run.upstream_session_delete_skipped";
          payload = { backendSessionId: sessionId, reason: "busy" };
        } else {
          const reason = ["bad_request", "timeout", "http_error", "upstream_rejected"]
            .includes(res?.reason) ? res.reason : "http_error";
          payload = { backendSessionId: sessionId, reason };
          if (Number.isInteger(res?.code)) payload.code = res.code;
          eventType = "run.upstream_session_delete_failed";
        }
      }
      await this.transcript.append(eventType, payload);
    } catch {
      // best-effort：卫生失败绝不影响终态、绝不阻断后续 _cleanup。
    }
  }

  /**
   * TD-251 W1a（决定 0057）：readOnly ephemeral 树的延迟释放。门（双席会审
   * consult_202610110709306023ro7zi 修正案）：
   *   - 停止确认（sol 反例：WAO 终态≠worker 已停）——_stopQuietConfirmed 由
   *     _verifyStopQuietIfCapable 的 stop_verified 腿置真；未确认（含 probe
   *     缺席/失败）→ 留树（迟到收取窗口），周期普查（.dev 脚本）兜底。
   *   - 单发防重（_deferredWorktreeHandled，_runCleanup 多路径进入同 A1 纪律）。
   *   - best-effort：removeWorktree 自吞错且恒 resolve——成功判定 = 事后
   *     existsSync 为假（opus Q2-3 同款"不抛错≠已删除"纪律）。
   *   - 事件族与 W1b（验收放树）共用 run.worktree_* 四件套（一果一名；读侧
   *     只读 run.started 的绑定事实，观察投影不依赖实体树——sol 核）。
   *   - 分支（TD-260 / 0062 丙′修订）：树释放成功后回收零独有分支——
   *     accepted/违规 commit 可达性靠"有独有提交则保留"维持（opus Q2-7 边界
   *     收窄；readOnly 只是声明不强制，独有提交=必须保留的证据）。删除判定
   *     在 isolation.recycleRunBranch（第四道门），交付分支不走此路径
   *     （deferredWorktreeRelease 只在 readOnly && !sessionReuse 赋值）。
   */
  async _releaseDeferredWorktree() {
    if (this._deferredWorktreeHandled) return;
    this._deferredWorktreeHandled = true;
    if (!this.deferredWorktreeRelease) return;
    if (this.deferredWorktreeForm === "private_clone") {
      // 决定 0102：私有克隆的延迟释放——停止未确认的门在前（照旧记 skipped）；
      // 其余交共用处置原语（先查后删）。0062 的链接树分支回收不适用：分支活在
      // 克隆里，源仓没有登记也没有分支。全程 best-effort，绝不改终态。
      try {
        if (!this._stopQuietConfirmed) {
          await this.transcript.append("run.worktree_release_skipped", { reason: "stop_unconfirmed" });
        } else {
          await disposeReadOnlyClone({
            clonePath: this.deferredWorktreeRelease,
            branch: `wao/${this.runId}`,
            baseCommit: this.deferredWorktreeBaseCommit,
            sourceCwd: this.agent?.cwd,
            transcript: this.transcript,
            probeFn: this.probeReadOnlyCloneForRelease,
            removeFn: this.removeReadOnlyCloneForRelease,
          });
        }
      } catch { /* 双重失败：吞掉，绝不影响终态 */ }
      return;
    }
    let released = false;
    try {
      let eventType = null;
      let payload = {};
      if (!this._stopQuietConfirmed) {
        eventType = "run.worktree_release_skipped";
        payload = { reason: "stop_unconfirmed" };
      } else if (!existsSync(this.deferredWorktreeRelease)) {
        eventType = "run.worktree_already_gone";
      } else {
        await this.removeWorktreeForRelease(this.deferredWorktreeRelease);
        if (existsSync(this.deferredWorktreeRelease)) {
          eventType = "run.worktree_release_failed";
          payload = { reason: "still_present" };
        } else {
          eventType = "run.worktree_released";
        }
      }
      if (eventType) {
        await this.transcript.append(eventType, payload);
        // sol 审核条款：released 事实以 append 成功为准（写盘失败被吞后不得
        // 进入分支删除——"released 事实后才回收"才真正成立）。already_gone 同为
        // 停止确认后的回收开放路径（opus 审核条款）。
        released = eventType === "run.worktree_released" || eventType === "run.worktree_already_gone";
      }
    } catch {
      // best-effort：意外抛错路径统一 existsSync 复检收口（席位评审附评 3——
      // "抛错≠完好如初"，可能已半删；与 still_present 同型上报，普查按可疑处理）。
      released = false;
      try {
        if (existsSync(this.deferredWorktreeRelease)) {
          await this.transcript.append("run.worktree_release_failed", { reason: "still_present" });
        }
      } catch { /* 双重失败：吞掉，绝不影响终态 */ }
    }
    if (released) {
      // TD-260（0062 丙′，审核修订）：停止确认后的释放路径（released/already_gone）
      // 之后追加分支回收。still_present 不在此列——树还在（分支多半仍被该 worktree
      // 检出，-d 自会拒绝），留待荚清扫/普查处置（TD-262）。分支回收的任何失败都
      // 不得反过来污染释放结果（独立 try，事件即事实）。
      try {
        const r = this.recycleBranchForRelease(this.agent.cwd, this.runId);
        if (r.outcome === "recycled") {
          await this.transcript.append("run.worktree_branch_recycled", {});
        } else if (r.outcome === "kept") {
          await this.transcript.append("run.worktree_branch_kept",
            r.uniqueCommits != null ? { uniqueCommits: r.uniqueCommits } : { reason: r.reason });
        }
        // absent → 无事件（分支本不存在，释放事实自足）。
      } catch { /* best-effort：吞掉，绝不影响终态 */ }
    }
  }

  /**
   * 终态零丢失自动回收（只删树，分支一律保留）。Run 终态收尾的第四条树回收
   * 路径，与 W1a（readOnly ephemeral）、验收放树（W1b）、lineage-close 并列。
   *
   * 适用对象（任一不满足 → 零事件，不是本臂的树）：
   *   - persistent 隔离树（run.started 绑定的 worktreeStrategy === "persistent"；
   *     只读 ephemeral 归 W1a，行为不变；无策略事实的 legacy 转录不碰）；
   *   - 派发时没有 sessionReuse 路由（内存路由对象与转录 run.session_reuse 事实
   *     双查——复用轮的 provider 会话 cwd 钉在树上，删了续接轮工具调用会落空）；
   *   - 不是任何 run_lineage 线系的成员（bound run.session_reuse 之外，再查
   *     bound run.background_submitted 的 rootRunId——线系成员的树由线系
   *     生命周期处置：验收放树 / lineage-close）；
   *   - 没有绑定的 run.delivery_created（打包成功的交付——undecided/
   *     rejected/accepted——一律不碰，交付树的处置权在 Lead 验收与重打包恢复；
   *     打包失败而树全净的在适用对象内，能重打包的形态树上一定有改动）。
   *
   * 删除条件（terminalWorktreeVerdict 的树侧闭集 + 此处的转录侧/运行存储侧
   * 门）全部成立才删；任一条读不出、有歧义或不成立就保留，记一条闭集原因。
   * 本方法对适用对象恰好记一条事件（事件族与 W1a/W1b 共用）：
   *   released / already_gone / skipped{reason: stop_unconfirmed|state_unproven|
   *   unproven_path|content_present|inventory_unreadable|not_tip|nested_tree_present|
   *   tree_in_use|occupancy_unprovable} / failed{reason: still_present}。
   *
   * 删除用 isolation.removeWorktreeNoForce（无 force、无 rmSync 兜底；失败或删
   * 后目录仍在 → still_present 保留）。分支一律保留——本臂绝不调用分支回收。
   * 与 W1a 的洁净标准不同：本臂要求内容全净（ignored 也算内容），W1a 释放只读
   * 树时不查脏。交付验证的时序由对象门结构保证：有 delivery_created 的 run 在
   * 验证还在跑/未裁决时本臂根本不评估；本臂评估的树上没有任何后续验证会跑。
   */
  async _releaseTerminalWorktree() {
    if (this._terminalWorktreeHandled) return;
    this._terminalWorktreeHandled = true;
    let wtPath = null;
    try {
      if (this.sessionReuse) return;
      const events = await readTranscript(this.transcript.filePath);
      const bound = (e) => e && e.runId === this.runId;
      const started = events.find((e) => e && e.type === "run.started" && e.runId === this.runId);
      if (typeof started?.worktreePath !== "string" || started.worktreePath.length === 0) return;
      if (started.worktreeStrategy !== "persistent") return;
      if (events.some((e) => e && e.type === "run.session_reuse" && e.runId === this.runId)) return;
      if (events.some((e) => e && e.type === "run.background_submitted" && e.runId === this.runId
        && typeof e.rootRunId === "string" && e.rootRunId !== this.runId)) return;
      if (events.some((e) => e && e.type === "run.delivery_created" && e.runId === this.runId)) return;
      wtPath = started.worktreePath;
      // 终态落盘门：本 run 绑定的持久终态已在转录上（cleanup 只在终态路径进入，
      // 此门挡住转录事实缺失/不可投影的异常形态）。
      const state = findState(events.filter(bound));
      if (!TERMINAL_STATES.includes(state)) {
        await this.transcript.append("run.worktree_release_skipped", { reason: "state_unproven" });
        return;
      }
      // W1a 同款停止确认门：停止未确认 → 留树（迟到收取窗口）。
      if (!this._stopQuietConfirmed) {
        await this.transcript.append("run.worktree_release_skipped", { reason: "stop_unconfirmed" });
        return;
      }
      const verdict = terminalWorktreeVerdict({
        worktreePath: wtPath,
        runId: this.runId,
        repoCwd: typeof started.cwd === "string" && started.cwd.length > 0
          ? started.cwd : this.agent?.cwd,
      });
      if (verdict === "gone") {
        await this.transcript.append("run.worktree_already_gone", {});
        return;
      }
      if (verdict !== "ready") {
        await this.transcript.append("run.worktree_release_skipped", { reason: verdict });
        return;
      }
      // "不在使用中"门：删除前查运行存储——别的尚未终态 run 的 cwd/worktreePath
      // 落在本树上（含恰好等于树根）→ 保留（tree_in_use，带占用者 runId）。存储
      // 根缺席或任一环节读不出、判不定 → 保留（occupancy_unprovable）。扫描面与
      // 代价见 worktreeOccupiedByOtherRuns。
      if (!this.runsRoot) {
        await this.transcript.append("run.worktree_release_skipped", { reason: "occupancy_unprovable" });
        return;
      }
      const occupancy = await worktreeOccupiedByOtherRuns(this.runsRoot, this.runId, wtPath);
      if (occupancy.unprovable) {
        await this.transcript.append("run.worktree_release_skipped", { reason: "occupancy_unprovable" });
        return;
      }
      if (occupancy.inUse) {
        await this.transcript.append("run.worktree_release_skipped", { reason: "tree_in_use", byRunId: occupancy.byRunId });
        return;
      }
      const removed = await this.removeWorktreeForTerminalRelease(wtPath);
      // removeWorktreeNoForce 返回 true | false | "tree_contains_junction"（树里有链接危险、
      // 没调 git）：只有恰好 true 才算删成功——字符串原因是真值，不能判真假。
      if (removed !== true || existsSync(wtPath)) {
        await this.transcript.append("run.worktree_release_failed", { reason: "still_present" });
      } else {
        await this.transcript.append("run.worktree_released", {});
      }
      // 分支一律保留：不调用 recycleRunBranch（与 W1a 的释放后分支回收刻意不同）。
    } catch {
      // best-effort：意外抛错路径统一 existsSync 复检收口（与 W1a 同纪律——
      // 抛错≠完好如初，可能已半删；树仍在时按 still_present 上报，普查按可疑
      // 处理）。适用对象都还没判定出来的抛错（转录读不出等）→ 零事件，交普查。
      try {
        if (wtPath && existsSync(wtPath)) {
          await this.transcript.append("run.worktree_release_failed", { reason: "still_present" });
        }
      } catch { /* 双重失败：吞掉，绝不影响终态 */ }
    }
  }

  /**
   * 第 165 批（TD-394）：尽早绑定 provider 原生会话 id。
   *
   * 运行中每次收到事件或轮询拍都读一次 handle.providerSessionId()；第一次拿到
   * 非空、且与 spawn 身份不同的 id 就立刻落一条 `run.provider_session_bound`
   * （delivery 与非 delivery 同一形状——续派/预检的共享读器只认这条），不用等流
   * 结束。这样未被重放的运行在"先停再续"预检里能证明当前会话可续（codex 在
   * thread.started 就拿到 id）。被崩溃重放（run.rerun）的运行不续派。
   *
   * 边界：只对复用 run（sessionReuse）生效；非复用 run 保持恰一条 session.created；
   * 早绑不再写第二条 session.created（旧做法会盖掉带 hostPid 的停止目标）；
   * 每个 Run 至多一条早绑事实；并发调用共用同一个在途 promise，避免落两条。
   * 流结束处的补记仍走原逻辑（见 waitForCompletion 尾部）。
   */
  _bindProviderSession() {
    if (this._providerSessionBindPromise) return this._providerSessionBindPromise;
    const inFlight = this._bindProviderSessionOnce().finally(() => {
      this._providerSessionBindPromise = null;
    });
    this._providerSessionBindPromise = inFlight;
    return inFlight;
  }

  async _bindProviderSessionOnce() {
    if (!this.sessionReuse || TERMINAL_STATES.includes(this.state)) return;
    if (this._providerSessionFactWritten) return;
    if (typeof this.handle?.providerSessionId !== "function") return;
    let providerSessionId;
    try {
      providerSessionId = this.handle.providerSessionId();
    } catch {
      return;
    }
    if (typeof providerSessionId !== "string" || providerSessionId.length === 0) return;
    if (providerSessionId === this.result?.backendSessionId) return;
    if (providerSessionId === this._boundProviderSessionId) return;
    try {
      await this.transcript.append(PROVIDER_SESSION_BOUND_EVENT, {
        backend: this.result?.backend,
        backendSessionId: this.result?.backendSessionId,
        providerSessionId,
      });
    } catch {
      return; // 下个事件/轮询拍重试
    }
    this._providerSessionFactWritten = true;
    this._boundProviderSessionId = providerSessionId;
  }

  /**
   * M12-16: drain the transcript-backed correction queue. Invoked as the
   * onPollTick of the waitForCompletion event loop (the single control loop that
   * also consumes backend events — no second semantic owner) and again when a
   * `done` frame arrives. For each OUTSTANDING correction (requested, never
   * claimed), atomically claim it IN LOCK, deliver it to the live provider stdin
   * via handle.sendCorrection, then record delivered / delivery_failed. A
   * claimed-but-undelivered correction (crash window) is never re-claimed — no
   * double turn; it is rejected at the terminal cleanup. "delivered" proves byte
   * delivery, NOT model execution.
   *
   * 第 165 批（TD-394）：返回本次真正送达的条数，并把本进程的累计送达数记在
   * _correctionsDeliveredCount——waitForCompletion 用它做确定性收口计数
   *（已送达纠偏数 + 1 = 应等到的 result 帧数）。
   *
   * Never changes run state, never stops/retries/re-scopes the run (purely
   * additive transport). Best-effort: any error is swallowed so it can never
   * kill the event stream.
   */
  async _pollCorrections({ force = false } = {}) {
    if (!this.correctable || this._correctionsClosed) return 0;
    // 第 165 批（TD-394）：限频——每个 pollInterval 最多整读一次转录。轮询拍
    // 本来就按这个节奏来；done 分支的补送 force 一次，避免漏掉刚入队的纠偏。
    const interval = Number(this._correctionPollInterval ?? this.config?.pollInterval ?? 0);
    if (!force && interval > 0 && Date.now() - this._lastCorrectionPollAt < interval) return 0;
    this._lastCorrectionPollAt = Date.now();
    let deliveredNow = 0;
    let events;
    try {
      events = await readTranscript(this.transcript.filePath);
    } catch {
      return 0;
    }
    const proj = projectCorrections(events, this.runId);
    for (const [correctionId, info] of proj) {
      if (info.status !== "pending") continue; // only claim un-claimed requests
      let claim;
      try {
        claim = await this.transcript.tryClaimCorrection({ correctionId });
      } catch {
        continue;
      }
      if (!claim.claimed) continue; // already handled or terminal race
      const handle = this.handle;
      if (!handle || typeof handle.sendCorrection !== "function") {
        try {
          await this.transcript.appendCorrectionDeliveryFailed({ correctionId, reason: "send_failed" });
        } catch { /* best-effort */ }
        continue;
      }
      let res;
      try {
        res = await handle.sendCorrection(info.prompt ?? claim.prompt ?? "");
      } catch {
        res = { ok: false, reason: "send_failed" };
      }
      try {
        if (res && res.ok) {
          await this.transcript.appendCorrectionDelivered({ correctionId });
          // 第 165 批（TD-394）：确认型后端的编码器会交回 WAO uuid——记入
          // "已送达但未确认"集合，等 provider 的 isReplay 回显按同 uuid 移除。
          if (typeof res.uuid === "string" && res.uuid.length > 0) {
            this._pendingCorrectionAcks.set(res.uuid, correctionId);
          }
          deliveredNow += 1;
        } else {
          const reason = res && (res.reason === "stdin_closed" || res.reason === "send_failed")
            ? res.reason : "send_failed";
          await this.transcript.appendCorrectionDeliveryFailed({ correctionId, reason });
        }
      } catch { /* best-effort: the claim is durable, cleanup will reject if needed */ }
    }
    return deliveredNow;
  }

  /**
   * C6（TD-38）：_runCleanup 的 abort 后静默验证（仅 serve 类 backend）。
   * 判断 handle 是否有 session/messages 方法（serve 类有，进程式无）。
   * 有则复用 verifyStopQuiet 验证后台是否真停；未停写 run.stop_unverified + 告警。
   * 失败/无能力 → 降级，不阻断终态。
   */
  async _verifyStopQuietIfCapable() {
    const h = this.handle;
    if (!h) return;

    // M10-pre Batch B: process-backed workers — verify process actually died.
    // M10-pre closeout-2: the try/catch ONLY wraps the probe (verifyProcessExit).
    // The transcript append is OUTSIDE the probe catch so a write failure is never
    // misclassified as a probe_error.
    if (typeof h.isAlive === "function") {
      let probeResult;
      let probeThrew = false;
      try {
        const { verifyProcessExit } = await import("./application/processStopVerify.js");
        probeResult = await verifyProcessExit({
          isAlive: () => h.isAlive(),
          rounds: 3,
          intervalMs: 1000,
        });
      } catch {
        // Probe threw — we do NOT know if the process died. Fail-closed.
        // Never record exception message/PID/command/path/stderr.
        probeThrew = true;
      }

      if (probeThrew) {
        // Probe error path: write stop_unverified with fixed safe outcome.
        // Transcript append failure triggers an evidence-write alert — it is NOT
        // reclassified as probe_error (the probe already succeeded or failed above).
        try {
          await this.transcript.append("run.stop_unverified", {
            backend: this.result?.backend ?? "process",
            path: "_runCleanup",
            outcome: "probe_error",
          });
        } catch {
          // Transcript write itself failed — cannot record the probe_error fact.
          // Do NOT silently swallow: fire a safe evidence-write alert.
          raiseAlert("stop_unverified",
            `_runCleanup evidence write failed (run ${this.runId}): probe error unrecordable`,
            { runId: this.runId, logPath: this._alertsLogPath() },
          ).catch(() => {});
        }
        raiseAlert("stop_unverified",
          `_runCleanup process stop unverified (run ${this.runId}): probe error`,
          { runId: this.runId, logPath: this._alertsLogPath() },
        ).catch(() => {});
      } else if (probeResult.quiet) {
        // Probe succeeded: process is quiet. Write stop_verified.
        // Write failure here is an evidence-write failure, NOT a probe error —
        // do not fall through to the probe_error branch.
        // TD-262（sol 会审实锤）：确认旗以 append 成功为准——0057 合同是"停止
        // 事实成功写盘后才确认"；写盘失败仍删树=违约。旧实现先置旗再 append。
        try {
          await this.transcript.append("run.stop_verified", {
            backend: this.result?.backend ?? "process",
            path: "_runCleanup",
            roundsUsed: probeResult.roundsUsed,
          });
          this._stopQuietConfirmed = true; // TD-251 W1a：延迟树释放的停止确认旗
        } catch {
          raiseAlert("stop_unverified",
            `_runCleanup evidence write failed (run ${this.runId}): stop_verified unrecordable`,
            { runId: this.runId, logPath: this._alertsLogPath() },
          ).catch(() => {});
        }
      } else {
        // Probe succeeded: process still alive. Write stop_unverified (alive).
        try {
          await this.transcript.append("run.stop_unverified", {
            backend: this.result?.backend ?? "process",
            path: "_runCleanup",
            roundsUsed: probeResult.roundsUsed,
          });
        } catch {
          raiseAlert("stop_unverified",
            `_runCleanup evidence write failed (run ${this.runId}): stop_unverified unrecordable`,
            { runId: this.runId, logPath: this._alertsLogPath() },
          ).catch(() => {});
        }
        raiseAlert("stop_unverified",
          `_runCleanup process stop not verified (run ${this.runId}): process may still be running`,
          { runId: this.runId, logPath: this._alertsLogPath() },
        ).catch(() => {});
      }
      return;
    }

    // serve 类 backend：取 serveUrl + sessionId 用于验证
    if (typeof h.session !== "function" || typeof h.messages !== "function") {
      return;
    }
    const serveUrl = this.result?.serveUrl;
    const sessionId = this.result?.backendSessionId;
    if (!serveUrl || !sessionId) return;
    const { verifyStopQuiet } = await import("./backends/serveStopVerify.js");
    const result = await verifyStopQuiet(h, serveUrl, sessionId, {
      cwd: this.result?.cwd, rounds: 3, intervalMs: 2000,
    });
    if (result.quiet) {
      // TD-262（sol 会审实锤）：确认旗以 append 成功为准（与 process 臂同律）。
      await this.transcript.append("run.stop_verified", { backendSessionId: sessionId, path: "_runCleanup" });
      this._stopQuietConfirmed = true; // TD-251 W1a：延迟树释放的停止确认旗
    } else {
      await this.transcript.append("run.stop_unverified", {
        backendSessionId: sessionId, path: "_runCleanup", delta: result.delta, metric: result.metric,
      });
      // 告警：_runCleanup 路径的 abort 未验证，后台可能仍在烧（TD-38 缺口）
      raiseAlert("stop_unverified",
        `_runCleanup stop not verified (run ${this.runId}): backend may still be running`,
        { runId: this.runId, logPath: this._alertsLogPath() },
      ).catch(() => { /* 告警失败不影响终态 */ });
    }
  }

  async _abortInternal(reason) {
    this._aborted = true;
    // TD-163（ADR-0030 收口）：打断所有在飞 waitForCompletion 的等待控制器。
    // 事件流生成器（serve 型轮询流的 while(!signal.aborted)、进程式
    // backend 的 signal 监听）靠 signal 退出；只调 handle.abort 不保证流终止
    // （HTTP session abort 后 /message 常态返回冻结快照，轮询永不 yield）。
    // 旧定时器的 controller.abort() 兜着这一臂——定时器降级为通知器后由本路径接管。
    for (const c of this._waitControllers) {
      c.abort();
    }
    // 标记会话已被显式 abort，_runCleanup 兜底时不再重复调（幂等）
    this._sessionKilled = true;
    let abortError;
    try {
      // 优先用 handle.abort（封装了 serveUrl/sessionId），fallback 到 backend.abort
      if (this.handle?.abort) {
        await this.handle.abort();
      } else {
        await this.backend.abort(this.agent.serveUrl, this.result.backendSessionId);
      }
    } catch (error) {
      abortError = error.message ?? "abort_failed";
    }
    // TD-99：run.aborted 与 aborted state_change 同批原子提交（factEvents）。
    // rejected 时不留 run.aborted fact（输给先到的终态）。
    // 无论 backend.abort 成功与否，run 都进入 aborted 状态（状态机以意图为准，不以后端成败为准）。
    await this._transition(this.state, "aborted", reason, {
      factEvents: [{
        type: "run.aborted",
        payload: {
          backendSessionId: this.result.backendSessionId,
          reason,
          ...(abortError ? { error: abortError } : {}),
        },
      }],
    });
    await this._runCleanup();
  }

  async _transition(from, to, reason, options = {}) {
    // TD-99：走原子终态仲裁（first-terminal-wins）。
    // accepted：this.state = to + 触发 friction hook。terminal fact（run.completed/
    //   run.timed_out/run.aborted）通过 options.factEvents 与 state_change 同批原子提交。
    // rejected：this.state 同步为现有终态（不复活），不写任何 terminal fact，返回结果
    //   让调用方据现有终态分支。
    const result = await this.transcript.transitionState(from, to, reason, options);
    if (result.accepted) {
      this.state = to;
      // TD-92 debug mode：失败终态自动捕获 friction（镜像 raiseAlert，fire-and-forget 不阻塞终态）
      if (to === "failed" || to === "timed_out" || to === "aborted") {
        _maybeWriteFrictionLog(this).catch(() => {});
      }
    } else {
      // 输给先到的终态——同步 this.state，不改终态。
      this.state = result.state;
    }
    return result;
  }
}

/**
 * TD-99：构造"loser 结果"——当 _transition rejected（输给先到的终态）时，
 * waitForCompletion 各终态路径返回与现有终态一致的结构化结果。
 * 不改终态，不 throw failed——loser 尊重 first-terminal-wins。
 */
function _loserResult(existingTerminal, base) {
  return {
    ...base,
    completed: existingTerminal === "completed",
    failed: existingTerminal === "failed",
    aborted: existingTerminal === "aborted",
    timedOut: existingTerminal === "timed_out",
  };
}

/**
 * TD-103 Phase 3A: sanitize delivery error messages for transcript/result.
 * Returns a concise, non-secret summary. Raw error messages may contain file
 * paths, stderr, or secrets — the structured deliveryCode carries the
 * machine-readable category; this message is a safe human-readable label only.
 */
function _sanitizeDeliveryMessage(msg) {
  if (typeof msg !== "string" || msg.length === 0) return "delivery packaging error";
  // For known DeliveryError codes, use a safe fixed description.
  // For unknown errors, do NOT echo the raw message — it may contain secrets.
  // The deliveryCode field carries the machine-readable category.
  const lower = msg.toLowerCase();
  if (lower.includes("empty_diff") || lower.includes("no changes")) return "empty diff — no changes to package";
  if (lower.includes("disallowed_path")) return "changes outside allowed paths";
  if (lower.includes("pre_staged")) return "pre-staged changes detected";
  if (lower.includes("not_a_git_repo")) return "worktree is not a git repository";
  if (lower.includes("primary_checkout")) return "worktree is primary checkout, not isolated";
  if (lower.includes("wrong_branch")) return "worktree on wrong branch";
  if (lower.includes("base_commit_mismatch")) return "worktree HEAD does not match base commit";
  if (lower.includes("detached_head")) return "worktree HEAD is detached";
  if (lower.includes("commit_integrity") || lower.includes("integrity")) return "delivery commit integrity check failed";
  if (lower.includes("staging_mismatch")) return "staged paths do not match inspected changes";
  if (lower.includes("commit_failed") || lower.includes("commit-tree")) return "git commit-tree failed";
  if (lower.includes("cleanup_failed")) return "delivery cleanup failed";
  // Unknown error — do not leak raw message
  return "delivery packaging error";
}

/**
 * TD-92：读 transcript + 调 writeFrictionLog。fire-and-forget，失败降级不阻塞终态。
 * 在 Run._transition 的失败终态路径调用。不抛——friction 捕获失败只是少一个 log 文件。
 */
async function _maybeWriteFrictionLog(run) {
  const events = await readTranscript(run.transcript.filePath);
  // TD-239 同族收口：同 _maybeWriteFrictionLogFromTranscript——friction 目录
  // 跟随转录实际目录，不取 config.runDir（防 worker/override 分叉写到 worktree 外）。
  const frictionLogDir = frictionLogDirFromRunDir(dirname(run.transcript.filePath));
  // metrics 从 transcript 提取（最后一条 run.metrics）
  const metricsEvent = [...events].reverse().find((e) => e.type === "run.metrics");
  const metrics = metricsEvent ? {
    costUsd: metricsEvent.costUsd,
    tokens: metricsEvent.tokens?.total,
    durationMs: metricsEvent.durationMs,
  } : {};
  await writeFrictionLog(run.runId, run.agentId, events, {
    frictionLogDir,
    debugMode: run.config.debugMode,
    metrics,
  });
}

/**
 * TD-153：run.evidence_audit 检查名闭集（本模块构造端 SSOT，冻结；不进 MCP wire
 * ——run_status 只投影 scorecard.checked）。与 scorecard.js 的
 * SCORECARD_CHECK_NAMES 并列的第二个检查名闭集：静态守卫
 * （test/isolation-infra/scorecard.test.js 防线②）扫描两个构造文件的
 * name 字符串字面量并断言 ∈ 两闭集之并——用法侧字面量与常量任一侧漂移都当场红。
 * 导出仅供该守卫测试对账，无生产消费方。
 */
export const EVIDENCE_AUDIT_CHECK_NAMES = Object.freeze([
  "evidence_file_written",
  "evidence_command_exit0",
  "evidence_assistant_text",
]);

/**
 * TD-95 #5 / TD-97：backend done(failed) 时审计已累积的证据。
 *
 * TD-97：复用 assessRunEvidence（SSOT），不再自己判 file_written/command/assistant text。
 * 不跑完整 scorecard（hasDoneEvent 会 fail——failed 路径无 run.completed 事件）。
 * 只查"正面证据信号"：有 file_written 或 command(exitCode===0) → passed:true。
 *
 * 目的：worker 可能写对了文件 + 跑对了测试，只是 backend 进程退出码非零。
 * 让 Lead 知道"证据其实通过了"，而非被迫从 raw transcript 手动翻找。
 *
 * @param {object[]} evidence — waitForCompletion 累积的 evidence 数组（RunEvent 形状 {kind,...}）
 * @param {object[]} messages — 累积的 messages（内存形状 {info:{role},parts}）
 * @returns {{passed: boolean, checks: object[]}}
 */
function _auditEvidenceOnFailure(evidence, messages) {
  // TD-97：合并 evidence + messages 后调统一评估（assessRunEvidence 兼容三种形状）
  const all = [...(evidence ?? []), ...(messages ?? [])];
  const a = assessRunEvidence(all);
  // TD-153：三名字面量必须 ∈ EVIDENCE_AUDIT_CHECK_NAMES（静态守卫双向绑定）。
  const checks = [
    { name: "evidence_file_written", passed: a.hasFileWritten },
    { name: "evidence_command_exit0", passed: a.hasCommandExit0 },
    { name: "evidence_assistant_text", passed: a.hasAssistantText },
  ];
  // passed = 有产出证据（文件写入 或 命令成功）——任一即说明 worker 做了实事
  const passed = a.hasFileWritten || a.hasCommandExit0;
  return { passed, checks };
}

