// src/run/dispatchInputs.js
//
// TD-410（第 231 批）：派发输入校验顶层辅助——cwd 存在性早拒（R7-AB SSOT：
// DispatchCwdNotFoundError / resolvePredictedDispatchCwd / assertExistingDispatchCwd）、
// model/reasoning 覆盖形状校验（R10-A/R11-1）与认证记录选择
// （selectCertRecord / matchedCertRecord）。从 src/runManager.js 原样拆出（纯搬迁，
// 行为不变）；runManager.js 经 import 使用，导出面不变。

import { statSync } from "node:fs";
import { resolve } from "node:path";
import { REASONING_EFFORTS } from "../registry.js";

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
// precedent (ReadOnlyWorktreeRequiredError in runManager.js) rather than widening the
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
// the rest of the runner argv. Hosting here (synthesis site: RunManager.start)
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
// (synthesis site: RunManager.start); runDispatch.js imports this downward and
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
// Hosting: HERE (core), imported DOWNWARD (via runManager.js) by src/application/registryInventory.js
// (the display path's former private copy, same direction discipline as the
// R10-A/R11-1 override validators runDispatch.js consumes) — the P1-1 gate
// in RunManager.start and the inventory projection must share ONE judgment, not two. A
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
export function validateAgentPolicyWithOverrideHint(backend, agent, { modelOverride, reasoningOverride } = {}) {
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
