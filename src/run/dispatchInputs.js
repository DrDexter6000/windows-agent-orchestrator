// src/run/dispatchInputs.js
//
// TD-410（第 231 批）：派发输入校验顶层辅助——cwd 存在性早拒（R7-AB SSOT：
// DispatchCwdNotFoundError / resolvePredictedDispatchCwd / assertExistingDispatchCwd）、
// model/reasoning 覆盖形状校验（R10-A/R11-1）与认证记录选择
// （selectCertRecord / matchedCertRecord）。从 src/runManager.js 原样拆出（纯搬迁，
// 行为不变）；runManager.js 经 import 使用，导出面不变。

import { copyFileSync, lstatSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileNameKey } from "../platform/sameDirectory.js";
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

/**
 * 该后端派发前是否要求预测的 cwd 在本地存在：进程式后端声明
 * preflightInvocation（本地 OS spawn 的 cwd 就是它）；HTTP attach 后端没有本地
 * spawn，但若它的 serve 仍把 agent.cwd 当本地工作区目录用（kimi-web：serve 建
 * 会话时用 metadata.cwd，不存在会等运行记录建好后由 serve 报错），可显式声明
 * `requiresExistingDispatchCwd = true` 让控制面同样在派发前拒派。严格 === true，
 * 未声明不猜。
 * @param {object} backend
 * @returns {boolean}
 */
export function backendRequiresExistingDispatchCwd(backend) {
  return typeof backend?.preflightInvocation === "function"
    || backend?.requiresExistingDispatchCwd === true;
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

// ===== 派发输入文件（参考图）：只读运行带进私有克隆的仓库内文件 =====
//
// 只读运行在私有克隆里跑，克隆里只有已提交的文件；任务书点名的、被 gitignore 的参考图 worker
// 看不到。派发时给一份仓库内文件路径清单（CLI `--input` / MCP `inputs`）：
//   - 校验在任何副作用之前：只许源仓库根内的普通文件（被 gitignore 的也行），设数量与总字节
//     上限；不存在、越界、超限、带交付、非只读都以具名拒绝码拒绝，并给一句出路；
//   - WAO 建好私有克隆后把这些文件拷进克隆里的 `.wao-inputs/`（保留仓库相对路径），并写进该克隆
//     自己的 `.git/info/exclude`（克隆里它们是未跟踪文件，不能被当成 worker 的改动）；
//   - 控制面在只读执行合同后附一句说明告诉 worker 参考文件在哪。
// 带交付的运行带这个输入就拒绝：交付会把未跟踪文件算作改动。

/** 一次派发最多带几个输入文件。 */
export const DISPATCH_INPUT_MAX_FILES = 16;
/** 输入文件的总字节上限。 */
export const DISPATCH_INPUT_MAX_TOTAL_BYTES = 32 * 1024 * 1024;
/** 克隆里放输入文件的目录名。 */
export const DISPATCH_INPUTS_DIRNAME = ".wao-inputs";

/** 具名拒绝码 → 一句出路（拒绝文案只取这里的固定句，不回显路径内容）。 */
const DISPATCH_INPUT_REFUSALS = Object.freeze({
  dispatch_inputs_delivery_conflict:
    "inputs cannot ride a delivery run (delivery counts untracked files as changes); dispatch a read-only run, or commit the files into the repo and drop inputs",
  dispatch_inputs_read_only_required:
    "inputs are only supported on read-only runs (the files are copied into the read-only private clone); add readOnly, or drop inputs",
  dispatch_input_invalid:
    "every input must be a non-empty path string (no control characters); pass repo-relative file paths",
  dispatch_input_not_found:
    "an input does not exist or is not a regular file (links are refused); pass existing plain files inside the source repository",
  dispatch_input_outside_repo:
    "an input lies outside the source repository root (or inside .git); only files inside the repository root can be handed over",
  dispatch_inputs_too_many:
    `at most ${DISPATCH_INPUT_MAX_FILES} input files per dispatch; hand over fewer files (or bundle them into one image sheet)`,
  dispatch_inputs_too_large:
    `the input files exceed ${DISPATCH_INPUT_MAX_TOTAL_BYTES / (1024 * 1024)} MB in total; hand over fewer or smaller files`,
});
export const DISPATCH_INPUT_REFUSAL_CODES = Object.freeze(Object.keys(DISPATCH_INPUT_REFUSALS));

/** 派发输入被拒：reasonCode 是具名拒绝码，message 是固定句（先于任何副作用抛出）。 */
export class DispatchInputsError extends Error {
  constructor(reasonCode) {
    super(`dispatch inputs refused (${reasonCode}): ${DISPATCH_INPUT_REFUSALS[reasonCode]}. Refused before any side effect.`);
    this.name = "DispatchInputsError";
    this.reasonCode = reasonCode;
  }
}

// 路径里不许有 C0 / DEL / C1 控制字符。
const hasControlChar = (text) => /[\u0000-\u001f\u007f-\u009f]/.test(text);

/**
 * 校验并规范化派发输入。全部通过返回 { files: [{ rel, size }], totalBytes }（rel = 相对源仓库根的
 * 正斜杠路径，去重、保持给定顺序）；否则抛 DispatchInputsError。空清单 = 没有输入。
 *
 * @param {object} input
 * @param {string|null} input.sourceRoot — 源仓库根（Git 顶层）；null = 不是仓库，按越界拒绝
 * @param {unknown} input.inputs — 路径清单（仓库相对路径，或仓库内的绝对路径）
 * @param {boolean} input.readOnly
 * @param {boolean} input.delivery — 本次派发是否带交付
 * @returns {{files: {rel: string, size: number}[], totalBytes: number}}
 */
export function resolveDispatchInputs({ sourceRoot, inputs, readOnly, delivery }) {
  if (inputs === undefined || inputs === null) return { files: [], totalBytes: 0 };
  if (!Array.isArray(inputs)) throw new DispatchInputsError("dispatch_input_invalid");
  if (inputs.length === 0) return { files: [], totalBytes: 0 };
  if (delivery) throw new DispatchInputsError("dispatch_inputs_delivery_conflict");
  if (!readOnly) throw new DispatchInputsError("dispatch_inputs_read_only_required");
  if (inputs.some((raw) => typeof raw !== "string" || raw.length === 0 || raw.length > 1024 || hasControlChar(raw))) {
    throw new DispatchInputsError("dispatch_input_invalid");
  }
  if (inputs.length > DISPATCH_INPUT_MAX_FILES) throw new DispatchInputsError("dispatch_inputs_too_many");
  if (typeof sourceRoot !== "string" || sourceRoot.length === 0) throw new DispatchInputsError("dispatch_input_outside_repo");
  let realRoot;
  try {
    realRoot = realpathSync.native(sourceRoot);
  } catch {
    throw new DispatchInputsError("dispatch_input_outside_repo");
  }
  const files = [];
  const seen = new Set();
  let totalBytes = 0;
  for (const raw of inputs) {
    let abs = resolve(realRoot, raw);
    let lexical = relative(realRoot, abs);
    // 词法上在根之外的绝对路径，可能是经链接写的仓库内文件：把所在目录展开后再判。
    // 文件名本身不展开——链接本身照旧不收。带 `..` 的不走这条：链接后跟 `..` 折叠后不是原来那处。
    if (isAbsolute(raw) && !raw.split(/[\\/]/).includes("..") && (lexical.startsWith("..") || isAbsolute(lexical))) {
      try {
        abs = join(realpathSync.native(dirname(abs)), basename(abs));
        lexical = relative(realRoot, abs);
      } catch {
        // 目录读不出：按原写法判越界。
      }
    }
    if (lexical === "" || lexical.startsWith("..") || isAbsolute(lexical)
      || lexical.split(sep)[0].toLowerCase() === ".git") {
      throw new DispatchInputsError("dispatch_input_outside_repo");
    }
    let stat;
    try {
      stat = lstatSync(abs);
    } catch {
      throw new DispatchInputsError("dispatch_input_not_found");
    }
    if (!stat.isFile() || stat.isSymbolicLink()) throw new DispatchInputsError("dispatch_input_not_found");
    // 祖先目录是链接/联接点时，真实路径会落到仓库外——按真实路径再核一遍。
    let real;
    try {
      real = realpathSync.native(abs);
    } catch {
      throw new DispatchInputsError("dispatch_input_not_found");
    }
    const realRel = relative(realRoot, real);
    if (realRel === "" || realRel.startsWith("..") || isAbsolute(realRel)) throw new DispatchInputsError("dispatch_input_outside_repo");
    const rel = realRel.split(sep).join("/");
    if (seen.has(fileNameKey(rel))) continue;
    seen.add(fileNameKey(rel));
    totalBytes += stat.size;
    if (totalBytes > DISPATCH_INPUT_MAX_TOTAL_BYTES) throw new DispatchInputsError("dispatch_inputs_too_large");
    files.push({ rel, size: stat.size });
  }
  return { files, totalBytes };
}

/**
 * 把已校验过的输入文件拷进私有克隆的 `.wao-inputs/`（保留仓库相对路径），并把这个目录写进克隆
 * 自己的 `.git/info/exclude`。源文件每个再核一遍（派发到起跑之间文件可能变了）：复用
 * resolveDispatchInputs 的同一套规则，失败照样抛 DispatchInputsError。
 * 已知局限：同一 run 重放时，参考文件在认领之前就拷进了私有克隆；认领被拒时克隆里多了参考文件，不影响源仓库与权限。
 *
 * @param {object} input
 * @param {string} input.sourceRoot
 * @param {string} input.clonePath — 私有克隆的工作目录（.git 是目录）
 * @param {string[]} input.rels — resolveDispatchInputs 给出的相对路径
 * @returns {string[]} 拷入的相对路径（克隆内位于 `.wao-inputs/<rel>`）
 */
export function copyDispatchInputsIntoClone({ sourceRoot, clonePath, rels }) {
  const { files } = resolveDispatchInputs({ sourceRoot, inputs: rels, readOnly: true, delivery: false });
  if (files.length === 0) return [];
  const inputsRoot = join(clonePath, DISPATCH_INPUTS_DIRNAME);
  try {
    const existing = lstatSync(inputsRoot);
    if (!existing.isDirectory() || existing.isSymbolicLink()) throw new Error("inputs root is not a plain directory");
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  const realRoot = realpathSync.native(sourceRoot);
  for (const { rel } of files) {
    const target = join(inputsRoot, ...rel.split("/"));
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(join(realRoot, ...rel.split("/")), target);
  }
  // 克隆自己的 exclude：这些文件对克隆里的 git 是未跟踪的，不能显示成 worker 的改动。
  const excludePath = join(clonePath, ".git", "info", "exclude");
  const rule = `/${DISPATCH_INPUTS_DIRNAME}/`;
  let current = "";
  try {
    current = readFileSync(excludePath, "utf8");
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  if (!current.split(/\r?\n/).includes(rule)) {
    mkdirSync(dirname(excludePath), { recursive: true });
    writeFileSync(excludePath, `${current}${current === "" || current.endsWith("\n") ? "" : "\n"}${rule}\n`);
  }
  return files.map((file) => file.rel);
}

/**
 * 控制面附给 worker 的一句话：参考文件在哪。接在只读执行合同之后（合同通道，不进任务正文）。
 * @param {string[]} rels
 * @returns {string}
 */
export function composeDispatchInputsNote(rels) {
  return "Reference files (WAO control plane): the files below were copied for you from the source repository "
    + `into \`${DISPATCH_INPUTS_DIRNAME}/\` in your working folder (same relative paths). They are read-only context, `
    + "not part of the repository's tracked files; read them from there and do not modify or commit them: "
    + rels.map((rel) => `${DISPATCH_INPUTS_DIRNAME}/${rel}`).join(", ");
}

/**
 * 续接与重放时复验转录（run.started.inputs）记下的参考文件清单：
 *   - 缺席（undefined）→ 空数组（旧运行/无参考文件）
 *   - 存在 → 必须是只读运行且为非空字符串数组，按同一套 resolveDispatchInputs 规则重验源仓文件。
 *
 * @param {unknown} rawInputs
 * @param {{sourceRoot: string|null, readOnly: boolean}} opts
 * @returns {string[]} 归一化后的仓库相对路径（正斜杠）
 */
export function validatePersistedDispatchInputs(rawInputs, { sourceRoot, readOnly }) {
  if (rawInputs === undefined) return [];
  if (!readOnly) throw new DispatchInputsError("dispatch_inputs_read_only_required");
  if (!Array.isArray(rawInputs) || rawInputs.length === 0) {
    throw new DispatchInputsError("dispatch_input_invalid");
  }
  return resolveDispatchInputs({ sourceRoot, inputs: rawInputs, readOnly: true, delivery: false })
    .files.map((file) => file.rel);
}
