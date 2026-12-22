// src/application/roleContract.js
//
// M11-5: Shared, backend-neutral role contract loader + path authority.
//
// WAO lets a Lead write only the concrete task; the registry's per-agent
// `systemPrompt` (a path to a role contract file) is resolved here, loaded,
// validated, and delivered to each process backend exactly once. The
// Lead/model cannot override or bypass the registry-selected role contract.
//
// Architectural contract:
//   - No spawn, no transcript writes, no MCP/CLI/command imports.
//   - Load timing differs by path:
//       * start: validates BEFORE RunManager creates the transcript or spawns.
//       * resume: validates AFTER reading the existing transcript, but BEFORE
//         any append or spawn (a failure leaves the existing transcript bytes
//         unchanged).
//   - Fail-closed on every malformation: missing, directory, empty, >4096
//     bytes, illegal UTF-8, NUL byte. Zero role content or absolute path in
//     the error (the error is a fixed safe shape).
//   - Returns the validated role contract STRING (the file content). Callers
//     (RunManager) pass it to backend.spawn as task.roleContract. WAO does
//     NOT persist the role contract as prompt.sent or any control-plane
//     input — the transcript stores only the original task prompt. (Note:
//     this is about what WAO persists, not what the model emits; worker
//     output may echo or summarize the role, so the transcript is not
//     guaranteed to never contain role wording.)
//
// Why a string (not a path): the three backends consume the role differently
// (claude: --append-system-prompt <content>; codex: inlines into
// -c developer_instructions; kimi: concatenates into the prompt). Keeping the
// loader path-free and returning content lets each backend choose its
// transport without the loader branching on runtime.
//
// M11-5 Package C1 (path authority): a relative `systemPrompt` is resolved
// against the WAO installation/repo root (derived from this module's URL),
// NOT against process.cwd(). This lets the same global registry + role files
// be used from any target-project cwd (Life Index, Smash Bros, ...). This is
// the single resolver; RunManager.start/resume and `registry validate` all
// delegate to it — call sites must NOT pre-resolve with path.resolve().

import { readFileSync, statSync } from "node:fs";
import { isAbsolute, resolve, join } from "node:path";
import { fileURLToPath } from "node:url";
import { dirname } from "node:path";
import { createHash } from "node:crypto";
import { isValidCanonicalAgentId } from "../canonicalAgentId.js";
import { ID_RE } from "../canonicalAgentId.js";

// ===== 第 344 批：审查口径与采纳提醒的唯一定义处 =====
//
// 怎么报一条问题、Lead 怎么对待意见，各只留一个家——文字只有这一份，出口都引用
// 常量。家在 roleContract.js（shared 层）是分层裁定：报问题口径经 loadRoleContract
// 的占位行展开进角色合同（shared → application 是上向边，layering 守卫钉零上向），
// 而角色合同文本块（WORKER_EVIDENCE_DISCIPLINE、交付/只读合同）本来就住在这里。
//
//   - REVIEW_FINDING_RULES        席位/角色报问题的口径（Owner 原文）。会审席固定
//     合同（consultService 的 CONSULT_SEAT_CONTRACT_TEXT）与角色合同占位行
//     （config/roles/*.md，经 loadRoleContract 展开）都引用它。
//   - REVIEW_ADOPTION_ADVISORY    Lead 采纳意见时的提醒（Owner 原文）。会审每一轮
//     的结果（含第 1 轮；consultRound 组合轮数句）、单人审计（角色=auditor 的运行）
//     的结果出口都带它。
//   - REVIEW_FINDING_RULES_PLACEHOLDER / expandReviewFindingRules
//     角色合同里的占位行展开——只在 loadRoleContract 一处调用，不按角色名分支；
//     没有占位行的角色逐字节不变。
//   - reviewAdoptionAdvisoryForEvents   单人审计结果出口的纯判定：按 run.started
//     的角色事实（roleId / rolePin.systemPrompt）判断这场运行是否 auditor 角色。
//     只读事实投影——转录读不出、没有角色事实、其他角色都返回 null（不附提醒），
//     绝不改写任何状态或结论。

/** Owner 给定的报问题口径原文（一字不改）。 */
export const REVIEW_FINDING_RULES =
  "以全局为重，每条意见标明级别：【阻塞】真实运行会出错，或碰正确性、数据安全、既定约定的红线；"
  + "【建议修】值得改，但不挡合入；【边缘】极端时机或概率很小的情形，写明触发条件与可能性。"
  + "总结论只因【阻塞】项判不通过；只有【建议修】与【边缘】时，判附意见通过。"
  + "一次列全：这一轮能找到的问题按级别排好一起给，并说明没查、没跑的部分。"
  + "每条【阻塞】与【建议修】写一句修复方向：改哪里、怎么改、为什么（不写代码）；"
  + "已知坑和不推荐的做法一并写明（没有就不写）；根子在结构上时点明，并给结构层面的改法，不只堵症状。";

/** Owner 给定的采纳提醒原文（一字不改）。 */
export const REVIEW_ADOPTION_ADVISORY =
  "请 Lead 采纳意见时结合项目的实际状态和进度，考虑投入产出比，独立思考、客观判断，"
  + "不要刻意迎合，也不要刻意否认会审和审计的意见。";

/** 角色合同里的占位行标记（config/roles/*.md 单独一行出现；展开 = 换成 REVIEW_FINDING_RULES 原文）。 */
export const REVIEW_FINDING_RULES_PLACEHOLDER = "{{REVIEW_FINDING_RULES}}";

/**
 * 把角色合同正文里的占位行换成 REVIEW_FINDING_RULES 原文（纯函数；出现几次换几次，
 * 没有占位行时逐字节返回原文——不按角色名分支）。
 * @param {string} text — loadRoleContract 校验后的角色合同正文
 * @returns {string}
 */
export function expandReviewFindingRules(text) {
  if (typeof text !== "string") return text;
  if (!text.includes(REVIEW_FINDING_RULES_PLACEHOLDER)) return text;
  return text.split(REVIEW_FINDING_RULES_PLACEHOLDER).join(REVIEW_FINDING_RULES);
}

// 单人审计的角色事实（run.started）：explicit/alias 派发记 roleId；legacy 注册表
// systemPrompt 派发只记 rolePin 的声明路径。roleId 命中即算；没有 roleId 时按角色
// 加载器同一条路径规则（resolveRoleContractPath）解析声明路径再与 auditor 角色文件
// 的解析结果比较——./config/…、反斜杠、绝对路径等价写法都命中；别的目录下的同名
// 文件不命中（不按文件名匹配）。
const AUDITOR_ROLE_ID = "auditor";
const AUDITOR_ROLE_PATH = "config/roles/auditor.md";

/** run.started 里这场运行的角色事实是否指向 auditor 角色库（缺事实 = 不是）。 */
function isAuditorStarted(started) {
  if (!started || typeof started !== "object") return false;
  if (started.roleId === AUDITOR_ROLE_ID) return true;
  const declared = started.rolePin?.systemPrompt;
  if (typeof declared !== "string" || declared.length === 0) return false;
  try {
    return samePathKey(resolveRoleContractPath(declared)) === samePathKey(resolveRoleContractPath(AUDITOR_ROLE_PATH));
  } catch {
    return false;
  }
}

/** 路径比较键：resolve 统一分隔符与 `.`/`..`；Windows 文件系统不分大小写，再折成小写。 */
function samePathKey(p) {
  const r = resolve(p);
  return process.platform === "win32" ? r.toLowerCase() : r;
}

/**
 * 单人审计结果出口的采纳提醒（纯函数）：events 里绑到 runId 的 run.started 带
 * auditor 角色事实时返回 REVIEW_ADOPTION_ADVISORY，否则 null。绑定过滤前的
 * 首事件即 run.started（转录首行），last-match-wins 与读侧绑定纪律一致；
 * 转录里没有这场运行的 run.started（读不出/老形状）→ null，不猜。
 * @param {Array<object>} events — transcript 事件快照
 * @param {string} runId
 * @returns {string|null}
 */
export function reviewAdoptionAdvisoryForEvents(events, runId) {
  if (!Array.isArray(events) || typeof runId !== "string" || runId.length === 0) return null;
  let started = null;
  for (const e of events) {
    if (e && e.type === "run.started" && e.runId === runId) started = e;
  }
  return isAuditorStarted(started) ? REVIEW_ADOPTION_ADVISORY : null;
}

// WAO installation/repo root, derived from this module's URL
// (<repoRoot>/src/application/roleContract.js → up two levels). Stable across
// cwd changes: a Lead calling WAO from any target project resolves role files
// relative to the WAO install, not the caller's cwd.
const WAO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

/** Maximum acceptable role contract size (bytes). */
export const ROLE_CONTRACT_MAX_BYTES = 4096;

/**
 * 0045 §1.3（角色钉住）：角色合同正文的内容指纹（sha256 hex）。
 *
 * 用途：start 时把 {systemPrompt 相对路径, sha256} 钉进 run.started；resume 从
 * 钉住值重建并校验——派发后改角色文件或改注册表指向，续跑必须 fail-closed
 * 而非静默换身份（R1 会审 coder_mm 抓的洞；修复=P1 增量，纯加性：无
 * systemPrompt 的派发不产生钉，run.started 字节不变）。
 *
 * @param {string} content — loadRoleContract 返回的原始正文（身份头组装前）
 * @returns {string} sha256 hex
 */
export function roleContractSha256(content) {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

// C0 control chars except TAB (0x09), LF (0x0A), CR (0x0D); plus DEL (0x7F)
// and C1 (0x80-0x9F). These are rejected because they break downstream
// TOML/argv/JSON parsers and carry no legitimate role-contract semantics.
// eslint-disable-next-line no-control-regex
const UNSAFE_CONTROL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/;

/**
 * Resolve a role-contract path relative to the WAO installation root.
 *
 * Absolute paths are returned unchanged. Relative paths are resolved against
 * the WAO repo/install root (derived from this module's URL), NOT against
 * process.cwd() — so the same global registry works from any target-project
 * cwd. Callers (RunManager.start/resume, `registry validate`) must delegate
 * here instead of pre-resolving with path.resolve().
 *
 * @param {string} rolePath — path from agent.systemPrompt (registry-owned)
 * @returns {string} absolute path to the role contract file
 */
export function resolveRoleContractPath(rolePath) {
  if (typeof rolePath !== "string" || rolePath.length === 0) {
    throw new Error("role contract path is required");
  }
  return isAbsolute(rolePath) ? rolePath : join(WAO_ROOT, rolePath);
}

/**
 * Load and validate a role contract file.
 *
 * The path is resolved through resolveRoleContractPath (relative to the WAO
 * install root, not cwd) before any I/O. Callers pass the registry-declared
 * path as-is — do NOT pre-resolve with path.resolve().
 *
 * 第 344 批：{{REVIEW_FINDING_RULES}} 占位行在返回前展开成报问题口径原文
 * （唯一一份，本文件上方常量）。字节帽与不安全控制字符检查过**两遍**：先对文件
 * 本身（上面 raw.length 检查），再对展开后发给 worker 的那份正文——展开会放大
 * 正文，不能因为文件在帽内就放行（报错同一具名形状）。sha256 的口径 = **展开后**的正文：
 * 所有取哈希的调用点（start 钉、resume 校验、派发、会审席位、材料复核）都经
 * loadRoleContract 取正文，口径自动一致；哈希钉住的是 worker 实际收到的正文
 * （展开文本进 prompt），规则文案换版时续跑 fail-closed，不静默换身份。
 *
 * @param {string} rolePath — path from agent.systemPrompt (registry-owned)
 * @returns {string} the validated, non-empty role contract content (UTF-8),
 *                   with the review-rules placeholder expanded
 * @throws {Error} on any malformation (missing, directory, empty, >4096 bytes,
 *                 illegal UTF-8, NUL byte, unsafe control chars). Error message
 *                 is a fixed safe shape — never includes role content or the
 *                 absolute path.
 */
export function loadRoleContract(rolePath) {
  // Package C1: resolve relative to WAO install root, not process.cwd().
  const resolved = resolveRoleContractPath(rolePath);

  // Stat first to reject directories and missing files with a clear boundary.
  let st;
  try {
    st = statSync(resolved);
  } catch {
    throw new Error("role contract file is missing or unreadable");
  }
  if (!st.isFile()) {
    throw new Error("role contract path is not a regular file");
  }

  // Read raw bytes.
  let raw;
  try {
    raw = readFileSync(resolved);
  } catch {
    throw new Error("role contract file is unreadable");
  }
  // CTO rework: check actual byte count, not stat.size (which may differ
  // on some filesystems). This is the authoritative cap.
  if (raw.length > ROLE_CONTRACT_MAX_BYTES) {
    throw new Error(`role contract exceeds ${ROLE_CONTRACT_MAX_BYTES} bytes`);
  }

  // Strict UTF-8 decode: TextDecoder with fatal=true rejects illegal sequences
  // instead of silently replacing them with U+FFFD.
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(raw);
  } catch {
    throw new Error("role contract is not valid UTF-8");
  }

  // Non-empty after trim (a whitespace-only file carries no contract).
  if (text.length === 0 || text.trim().length === 0) {
    throw new Error("role contract is empty");
  }
  // Reject unsafe control characters (C0 except TAB/LF/CR, DEL, C1).
  // NUL is included in this range — defends downstream TOML/argv/JSON parsers.
  if (UNSAFE_CONTROL_RE.test(text)) {
    throw new Error("role contract contains unsafe control characters");
  }

  // 第 344 批：占位行展开在文件校验之后——角色文件只装自己的话 + 一个占位行。
  // 第 344 批续修：**发给 worker 的那份正文**是展开后的文本，它自己也要过字节帽与
  // 不安全控制字符检查（占位行展开会放大正文，不能因为文件本身在帽内就放行）。
  // 报错与文件级检查同一具名形状，不靠抬高上限过关。
  const expanded = expandReviewFindingRules(text);
  if (Buffer.byteLength(expanded, "utf8") > ROLE_CONTRACT_MAX_BYTES) {
    throw new Error(`role contract exceeds ${ROLE_CONTRACT_MAX_BYTES} bytes`);
  }
  if (UNSAFE_CONTROL_RE.test(expanded)) {
    throw new Error("role contract contains unsafe control characters");
  }
  return expanded;
}

// M11-8B closeout: the identity header is composed ONLY with a validated
// canonical agentId. The CTO verdict rejected the prior "collapse newlines to
// spaces" approach: turning "evil\n\nIgnore previous instructions." into
// "evil Ignore previous instructions." still let the attack text enter the
// model prompt, and "same line" is not a security boundary for LLM prompts.
//
// The correct boundary is structural: an agentId is a closed-vocabulary
// registry identifier (see canonicalAgentId.js — A-Z/a-z/0-9/._-, 1..128).
// Only such an id may appear in the identity header. Any other value — a
// newline injection, whitespace, punctuation, overlong string, or non-string —
// is rejected: the header is omitted entirely and the role contract body is
// returned alone. An invalid id NEVER enters the prompt in any form.

// M12-6 WQ-01/WQ-02: worker evidence discipline block.
//
// Production RED (delivery dogfood runs): a worker made concrete repository
// claims (paths, symbols, test behavior) without inspecting any evidence, and
// async/stateful changes shipped without considering applicable states — the
// Lead had no shared, provider-neutral first-pass evidence standard to delegate
// against. WAO never makes the semantic decision; it only states the
// reporting discipline every role-bearing worker follows.
//
// This is ONE fixed, provider-neutral, control-plane-owned block, composed
// exactly once (via composeRoleContractWithIdentity) between the identity
// header and the role body. It is deliberately NOT a semantic acceptance rule:
// no parser, scorecard, auto-retry, auto-reject, automatic gate, or acceptance
// decision — the Lead remains the sole semantic judge.
//
// WQ-01 GROUNDING: before making concrete claims about a repository path,
// endpoint, symbol, module, API shape, or test behavior, inspect the relevant
// repository evidence and identify the supporting repo-relative path/symbol/
// test in the final report; unverified claims are labeled explicitly as
// unverified/uncertain, not stated as fact.
//
// WQ-02 ASYNC/STATE: when changing async or stateful UI/query-gating behavior,
// enumerate the applicable states (normal, loading, error, missing,
// unparseable, stale-data-plus-error), test each applicable state and the
// high-risk combinations, and state why a listed state is not applicable when
// it is omitted.
export const WORKER_EVIDENCE_DISCIPLINE = [
  "WORKER EVIDENCE DISCIPLINE (WAO control plane — execution/reporting discipline only; the Lead remains the sole semantic judge):",
  "- WQ-01 GROUNDING: before concrete claims about a repository path, endpoint, symbol, module, API shape, or test behavior, inspect the relevant repository evidence and cite the supporting repo-relative path/symbol/test in the final report; if not verified, label it explicitly as unverified/uncertain, not as fact.",
  "- WQ-02 ASYNC/STATE: when changing async or stateful UI/query-gating behavior, enumerate the applicable states (including normal, loading, error, missing, unparseable, and stale-data-plus-error), test each applicable state and the high-risk combinations, and state why a listed state is not applicable when you omit it.",
  "- WQ-03 NO-NESTED-DISPATCH: you are a WAO worker — NEVER dispatch work downward through WAO (no wao CLI, no WAO MCP tools, no loading the wao-orchestrator skill). Orchestration belongs to the Lead; your bounded task is your entire scope. Attempting nested dispatch fails deterministically at the control plane.",
].join("\n");

/**
 * M11-8B: The SINGLE composition function that combines a fixed, provider-
 * neutral identity header with a loaded role contract.
 *
 * RunManager.start AND resume both go through this function (single source of
 * truth for the composed contract). The header tells the worker its canonical
 * WAO agentId and that it must NOT derive identity from OS user, runtime,
 * model, cwd, or role display name. Whether the worker actually echoes the id
 * is only a hint effect — it adds no scorecard, retry, or acceptance gate.
 *
 * M12-6 WQ-01/WQ-02: the fixed WORKER_EVIDENCE_DISCIPLINE block is composed
 * between the identity header and the role body — exactly once, for every
 * valid canonical agentId with a non-empty role contract, with zero
 * per-runtime/per-seat branching (same block for every worker). It rides the
 * existing roleContract transport; no backend gains or loses a capability and
 * no agent without a role contract is forced to carry it.
 *
 * Trust boundary (M11-8B closeout):
 *   - roleContract undefined/empty → returns undefined (unchanged behavior for
 *     agents without a systemPrompt; NO identity header is added).
 *   - agentId MUST be a valid canonical id (isValidCanonicalAgentId). An
 *     invalid id does NOT enter the prompt in any form: the header is omitted
 *     and the role contract body is returned alone. There is no "encoding"
 *     fallback — an invalid id is rejected, not flattened.
 *   - When the id is valid, the composed string is: identity header + fixed
 *     separator + WQ evidence discipline block + fixed separator + role body.
 *     The header and the role body remain intact and ordered; the block is the
 *     only insertion.
 *   - Deterministic: identical inputs → identical output (start/resume parity).
 *   - No runtime-name branch, no parser change, no per-config/roles/*.md edit.
 *
 * @param {object} input
 * @param {string|undefined} [input.roleContract] — validated role contract content
 * @param {string} input.agentId — canonical WAO agentId (registry id)
 * @param {{laneId:string, roleId:string}} [input.identity] — 0045 R4：explicit
 *   （车道+角色组合）派发的结构化身份。两片段过 ID_RE（比 canonical 字母表更严）
 *   才入 prompt；在场且合法时头用 lane/role 模板（接线席位不入头——消除"戴
 *   researcher 帽自称 coder_low"），agentId 模板与字节保持原钉（alias/legacy 零
 *   变化）。片段非法=头省略返回正文（防御位；启动/resume 路径在调用前已具名拒绝）。
 * @returns {string|undefined} the composed contract string, or undefined
 */
export function composeRoleContractWithIdentity({ roleContract, agentId, identity }) {
  // Only agents that already have a role contract get the identity header.
  // An agent without systemPrompt keeps its unchanged behavior (undefined).
  if (roleContract === undefined || roleContract === null) return undefined;
  if (typeof roleContract !== "string" || roleContract.length === 0) return undefined;

  const SEPARATOR = "\n\n---\n\n";

  // 0045 R4：explicit 派发的结构化身份头（两席收敛文案，无接线席位括注——
  // 席位名与角色名可能同词，括注会在 prompt 里制造帽子混淆）。
  if (identity && typeof identity === "object") {
    const { laneId, roleId } = identity;
    if (typeof laneId === "string" && ID_RE.test(laneId)
      && typeof roleId === "string" && ID_RE.test(roleId)) {
      const structuredHeader =
        `Your canonical WAO identity is lane=${laneId} role=${roleId}. ` +
        `When explicitly asked for your WAO identity, report exactly this lane and role. ` +
        `Do not derive it from OS user, runtime, model, cwd, or role display name.`;
      return `${structuredHeader}${SEPARATOR}${WORKER_EVIDENCE_DISCIPLINE}${SEPARATOR}${roleContract}`;
    }
    return roleContract;
  }

  // The identity header is added ONLY when the agentId is a valid canonical id.
  // An invalid id (newline injection, whitespace, punctuation, overlong, etc.)
  // is rejected: the header is omitted and the role body is returned alone.
  // An invalid id NEVER enters the model prompt in any form.
  if (!isValidCanonicalAgentId(agentId)) {
    return roleContract;
  }

  // Fixed, provider-neutral identity header. The id is already validated to the
  // closed-set alphabet, so it is safe to embed verbatim — it cannot carry
  // whitespace, control chars, or instruction-phrase structure. The header
  // deliberately says "When explicitly asked" so it does not force the worker
  // to spam its id on every turn — it only anchors the canonical answer when
  // identity is queried.
  const identityHeader =
    `Your canonical WAO agentId is ${agentId}. ` +
    `When explicitly asked for your WAO identity, report this exact agentId. ` +
    `Do not derive it from OS user, runtime, model, cwd, or role display name.`;

  // Fixed separator: the header is its own logical block, then the WQ evidence
  // discipline block, then the role body. The block is the SAME fixed constant
  // for every worker — no runtime-name or worker-seat branch. It rides the
  // existing roleContract transport; composition adds no gate or decision.
  return `${identityHeader}${SEPARATOR}${WORKER_EVIDENCE_DISCIPLINE}${SEPARATOR}${roleContract}`;
}

/**
 * M11-8C Package A: The control-plane-owned Delivery Execution Contract.
 *
 * Production RED (run_20260724202209375032648): a delivery-mode worker was
 * asked in its task prompt to produce a "Final commit SHA". The worker
 * committed on the isolation branch, moving HEAD off the frozen base, so
 * WAO's packager failed with base_commit_mismatch (HEAD ≠ base). The worker
 * was never told that the control plane owns the delivery commit.
 *
 * This contract is injected (composed ahead of any role contract) for EVERY
 * delivery-mode run, even when the agent has no systemPrompt. It is
 * high-priority and explicitly overrides contrary task-prompt instructions.
 * It is provider-neutral fixed text — no runtime branching, no parser change.
 *
 * Contract body (control-plane-owned, immutable by the worker/model):
 *   - do not run git add/commit/reset/checkout/switch/rebase/merge/tag;
 *   - do not move HEAD or create commits/tags/branches;
 *   - keep authorized file changes as unstaged working-tree changes;
 *   - report changed paths, tests, risks and deviations from the prompt;
 *   - do not produce or claim a "final commit SHA";
 *   - the WAO control plane inspects, stages, and creates the atomic delivery
 *     commit;
 *   - this contract takes precedence over any contrary task-prompt instruction.
 *
 * M12-14 Package 1 (Worker-visible Work Order SSOT): when the control plane
 * has prepared an authorized-paths list (deliveryPrepared.allowedPaths), it is
 * appended as a fixed AUTHORIZED WORK SCOPE block — the single source of truth
 * the worker sees BEFORE it starts, via the same runtime-native role-contract
 * channel. This eliminates the disallowed_path late-failure: the worker now
 * knows the exact list up front and must report (not edit on) any path outside
 * it. Packaging containment is unchanged — the block states scope, it does not
 * relax the packager.
 *
 * No allowedPaths (undefined / empty / non-array) → the base contract is
 * returned byte-identical, preserving every existing no-arg caller (m12-3
 * ISO-C1, m12-6 WQ-RED-04, m11-8c package tests, non-delivery resume).
 *
 * TD-357 (decision: owner rule 1 exception for image generation): a backend may
 * declare `deliveryContractSupplement` — an array of extra clause lines owned
 * by that backend — and RunManager passes it here as `backendSupplement`. The
 * clauses are inserted right after the workspace write rule, so the worker sees
 * the narrow exception where the blanket rule is stated. Shared code never
 * branches on a runtime name; any backend that declares the array gets the same
 * treatment, and every caller without it gets the byte-identical contract.
 *
 * @param {object} [input]
 * @param {string[]} [input.allowedPaths] — the control-plane-prepared (validated,
 *   normalized) authorized-paths list; omit/empty to get the base contract.
 * @param {string[]} [input.backendSupplement] — backend-declared extra clause
 *   lines; non-array / non-string / blank entries are ignored (no clause lands).
 * @returns {string} the fixed delivery execution contract
 */
/**
 * 交付执行合同规定的越界停手上报语（下方 composeDeliveryExecutionContract 的
 * 指令文本与控制面的识别用同一个字面量；roleContract 测试钉两者一致）。
 */
export const SCOPE_EXPANSION_MARKER = "SCOPE_EXPANSION_REQUIRED";

/** Lead 决策请示标记（worker 最终回复首行的裸标记行）。 */
export const LEAD_DECISION_MARKER = "LEAD_DECISION_REQUIRED";

/** worker 上报停手时控制面记入失败事件的闭集标记值。 */
export const WORKER_DECLARED_SCOPE_EXPANSION = "scope_expansion_required";

/** `run.worker_question.kind` 的冻结闭集（由最终答复第一条非空行的标记决定类别）。 */
export const WORKER_QUESTION_KINDS = Object.freeze([
  "lead_decision_required",
  WORKER_DECLARED_SCOPE_EXPANSION,
]);

/**
 * 第 331a 批续修：一条消息若是带非空文本的 assistant 消息，返回其文本；否则 null。
 * 与 run_collect 的投影共用同一条选文规则：parts 里非空 text 片段以 \n 连接，
 * 空 assistant 消息返回 null（不遮住前一条有效文本）。
 */
export function assistantMessageText(item) {
  if (!item || typeof item !== "object") return null;
  const role = item.role ?? item.info?.role;
  if (role !== "assistant") return null;
  if (Array.isArray(item.parts)) {
    const textParts = item.parts
      .filter((p) => p && p.type === "text" && typeof p.text === "string" && p.text.length > 0)
      .map((p) => p.text);
    return textParts.length > 0 ? textParts.join("\n") : null;
  }
  return typeof item.content === "string" && item.content.length > 0 ? item.content : null;
}

/**
 * 从一组当前运行的消息里选最后一条非空 assistant 文本：从后往前跳过空
 * assistant 消息，遇到第一条有文本的 assistant 消息就返回它（不跳过非空
 * assistant 去更早的轮次）。
 */
export function finalAssistantMessageText(messages) {
  if (!Array.isArray(messages)) return null;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const text = assistantMessageText(messages[i]);
    if (text !== null) return text;
  }
  return null;
}

/**
 * 解析 `SCOPE_EXPANSION_REQUIRED: <repo-relative-path> — <reason>` 的正文部分。
 * 路径与理由都要非空、非 `<…>` 模板占位；引号/反引号包裹去掉再判。
 */
function _parseScopeExpansionBody(body) {
  const sep = body.match(/\s[—–-]+\s/);
  if (!sep) return false;
  const unquote = (v) => v.trim().replace(/^[`'"]+|[`'"]+$/g, "").trim();
  const path = unquote(body.slice(0, sep.index));
  const reason = unquote(body.slice(sep.index + sep[0].length));
  if (path.length === 0 || reason.length === 0) return false;
  if (/^<[^>]*>$/.test(path) || /^<[^>]*>$/.test(reason)) return false;
  return true;
}

/**
 * worker 的**最终**回复是否按合同上报了越界停手。合同形状是
 * `SCOPE_EXPANSION_REQUIRED: <repo-relative-path> — <reason>`：行首（容许引用/
 * 列表/反引号修饰）出现标记，其后必须有非空路径、破折号分隔、非空理由。
 * 不算上报的情形（会审 sol 席两轮反例）：只有标记没有路径/理由的空声明；合同
 * 模板原文（路径或理由是 `<…>` 占位符，含被反引号/引号包裹的）；围栏代码块
 * （``` 或 ~~~）里的内容（多为复述合同条款）；句中提及。只回布尔事实——路径与理由是 worker 的自由文本，不进控制面事件，Lead 经
 * collect 读原文。只看最后一条 assistant 消息。漏判的代价是退回原有的 empty_diff
 * 表述（安全方向），所以判据从严。
 *
 * 2026-10-12 消费者侧反馈（run_20261012103335551tyb6kp）：worker 因任务书自相
 * 矛盾按合同停手并上报，控制面记成 empty_diff 打包失败——诊断面看不出"明确拒绝
 * 并说明了原因"与"什么都没做"的区别。
 *
 * @param {Array<{role?: string, info?: {role?: string}, parts?: Array<{type?: string, text?: string}>, content?: unknown}>} messages（role 在顶层或 info.role——RunManager 收集形状是后者）
 * @returns {boolean}
 */
export function declaredScopeExpansion(messages) {
  if (!Array.isArray(messages)) return false;
  const last = [...messages].reverse().find((m) => (m?.role ?? m?.info?.role) === "assistant");
  if (!last) return false;
  const text = Array.isArray(last.parts)
    ? last.parts.filter((p) => p?.type === "text" && typeof p.text === "string").map((p) => p.text).join("\n")
    : typeof last.content === "string" ? last.content : "";
  const outsideFences = text.replace(/(```|~~~)[\s\S]*?(?:\1|$)/g, "");
  const lineRe = new RegExp(`(?:^|\\n)[\\s>*\\-\`]*${SCOPE_EXPANSION_MARKER}:[ \\t]*([^\\n]*)`, "g");
  for (const match of outsideFences.matchAll(lineRe)) {
    const body = match[1].replace(/[`\s]+$/, "");
    if (_parseScopeExpansionBody(body)) return true;
  }
  return false;
}

/**
 * 第 331a 批：严格停手声明检测器（新转录用）。只看最终 assistant 消息的
 * **第一条非空行**，且该行必须是第 0 列起头的前缀标记行（缩进行是 Markdown
 * 代码块，引号、列表符号、围栏都不算）：
 *   - `SCOPE_EXPANSION_REQUIRED: <repo-relative-path> — <reason>`
 *   - `LEAD_DECISION_REQUIRED: <question>`（非空、非 `<…>` 占位）
 * 只看该行前缀决定类别（不在 LEAD 正文里再扫第二遍 scope 标记）。与 run_collect
 * 一样跳过末尾的空 assistant 消息（共享 assistantMessageText / finalAssistantMessageText）。
 * 旧转录的宽松 `declaredScopeExpansion` 保留不动（empty_diff + workerDeclared
 * 读法不变）。
 * @returns {"lead_decision_required"|"scope_expansion_required"|null}
 */
export function declaredWorkerQuestion(messages) {
  const text = finalAssistantMessageText(messages);
  if (typeof text !== "string") return null;
  const firstLine = text.split(/\r?\n/).find((line) => line.trim().length > 0);
  if (firstLine === undefined) return null;
  const line = firstLine;
  const scopePrefix = `${SCOPE_EXPANSION_MARKER}:`;
  if (line.startsWith(scopePrefix)) {
    const body = line.slice(scopePrefix.length).trim();
    return _parseScopeExpansionBody(body) ? WORKER_DECLARED_SCOPE_EXPANSION : null;
  }
  const leadPrefix = `${LEAD_DECISION_MARKER}:`;
  if (line.startsWith(leadPrefix)) {
    const raw = line.slice(leadPrefix.length).trim();
    const question = raw.replace(/^[`'"]+|[`'"]+$/g, "").trim();
    if (question.length === 0 || /^<[^>]*>$/.test(question)) return null;
    return "lead_decision_required";
  }
  return null;
}

// 控制面执行合同的共用条款：只读合同与交付合同引用同一份常量，正文只定义
// 一次（改一处两份同步）。定义在 compose 之前，保持"条款文字单一权威"。
const SHARED_CLAUSE_SECRETS_AND_ENV =
  "- Do not read credential or secret stores (token files, key files, .env files, private registries). Do not list the environment or print the values of environment variables; you may use a variable and report whether it is set. Tool output may be sent to your model provider.";
const SHARED_CLAUSE_NODE_SCRIPTS =
  "- Run .js/.cjs/.mjs files with `node <file>`; never run a script path as a command (Windows would pop up an open-with dialog).";
// 命令收尾条款末句（第 149 批）：只停自己的命令启动的进程，按启动时取得的确切 pid 或经启动
// 它的工具停，不按名称/命令行/路径匹配——本运行的 WAO runner 命令行带 run id（另有 run dir、
// registry、可选 cwd，没有工作树路径），按命令行匹配会把它一起停掉。这句经命令行传给
// claude-code / codex，Windows .cmd 预算已很紧（codex 紧样本现有 14 条授权路径；2026-12-20
// 起 codex 另带 --disable plugins/apps 与 -c skills.include_instructions=false，15 条同形状
// 样本已整体越界——边界钉在 test/registry-roles/roleContract.test.js 的第 155 批），
// 句子（含前导空格）守 ≤280 字符，测试钉住。
// b194：首句原先只说"命令"。worker 用后台子代理改完测试就结束了这一轮，控制面把只说了
// "已启动"的运行判成完成、打包交付，子代理的改动没进交付（65 个测试红）。条款扩到命令、
// 子代理与任何后台任务：自己启动的后台工作做完、收齐结果之后才结束这一轮。措辞保持运行时
// 无关（不点名具体运行时或工具），并尽量短以守住命令行预算。
const SHARED_CLAUSE_FINISH_COMMANDS =
  "- Do not end your turn while a command, subagent or background task you started is still running: wait for it to finish and collect its results. Stop any server or process you started before you answer; leave nothing running. Stop only processes your own commands started, by the exact process id you got when starting them or via the tool that started them; never match by name, command line or path: this run's WAO supervisor carries the run id on its command line, and stopping it ends your run.";
// 生成类任务（目前为 image）共用的合同条款（≤125 字符，控制命令行预算）：收口时由 WAO 自动收集生成文件；仅限勿为检查而在工作区外打开（不与 codex 从缓存拷入授权路径的例外冲突），并在答复里说明生成了什么。
const SHARED_CLAUSE_GENERATION_OUTPUTS =
  "- WAO collects generated files at closeout; do not open them outside the workspace just to check; state what you generated.";

// 第 157 批（TD-386）：交付验证命令清单——worker 在自己的任务正文末尾看到 WAO 之后要跑的
// 命令。固定措辞只在这里定义一次，与交付合同同一族。
// 第 329 批：这块不再只陈述事实，头部末尾带一条测试范围规则（只跑任务需要的测试；除非
// 任务要求，不跑项目全量套件；合并门禁归 Lead）。评审席位与干活 worker 曾自行跑宿主项目
// 全量测试：耗时长、与 Lead 自己的合并门禁同时跑翻倍占机（计时敏感的测试被连带跑挂），
// 而席位自己跑一遍代替不了门禁。放这条通道是因为它是唯一不走命令行的 worker 可见通道，
// worker 也正是在这里读到 WAO 要跑哪些测试——交付/只读合同走命令行（codex 用 -c
// developer_instructions，claude-code 用 --append-system-prompt），Windows .cmd 的命令行
// 预算放不下这条规则（第一轮实测超 70/97 字符），而任务正文在 codex/claude-code 上走
// 标准输入，在其他后端走各自 API，不受这个限制。另外角色合同正文有哈希钉住
// （role_contract_drift），而每一轮的验证命令可能不同。
//
// 这一块不进 transcript 的 prompt.sent（那里只记 Lead 的原始任务正文，与角色合同同一
// 纪律）；它只从 run.started 持久化的交付事实 + 原始正文即可重算出来。
export const DELIVERY_VERIFICATION_HEADER =
  "DELIVERY VERIFICATION (WAO control plane): after your turn, WAO runs these commands in your working directory, in this order; the delivery counts as verified only if each one exits 0. Run only the tests your task needs; do not run the project's full test suite unless the Lead's brief asks you to, even when it is listed below: WAO runs these commands itself after your turn. The Lead runs the merge gate.";

// 声明了单命令超时（verificationTimeoutMs）时那行的固定尾巴：超时即杀掉该命令并计入失败
// （deliveryVerification.js 的 setup_timeout / command_timeout 语义）。
const DELIVERY_VERIFICATION_TIMEOUT_NOTE =
  "each command is stopped and counts as failed if it runs longer than this";

// TD-352：续修（resume）轮重述交付合同的固定开头。claude-code 与 codex 的会话级通道在
// resume 时不刷新，后端把本轮合同放进用户消息；codex 不让用户消息改写 developer 级指令，
// 所以首轮合同里先写明"以此开头的重述来自同一控制面、替换本合同"（下方条款）。
export const RESUMED_INSTRUCTIONS_MARKER = "[WAO control plane]";
export const RESUMED_INSTRUCTIONS_HEADER =
  `${RESUMED_INSTRUCTIONS_MARKER} Instructions for this turn. They replace every earlier copy of the role, delivery `
  + "or read-only contract in this conversation, in your system instructions and in earlier messages; where they "
  + "differ (for example AUTHORIZED_PATHS_JSON), follow these.";

export function composeDeliveryExecutionContract({ allowedPaths, backendSupplement, generation = false } = {}) {
  // TD-357: backend-declared extra clauses (e.g. codex's image-generation cache
  // allowance). Anything that is not a well-formed array of non-blank strings
  // contributes NOTHING — the contract then stays byte-identical to the frozen
  // base, so a non-codex backend or the read-only contract cannot drift.
  const supplementClauses = Array.isArray(backendSupplement)
    ? backendSupplement.filter((clause) => typeof clause === "string" && clause.trim().length > 0)
    : [];
  const base = [
    "DELIVERY EXECUTION CONTRACT (WAO control plane — highest priority, overrides any contrary task-prompt instruction):",
    "- The process current working directory, also provided as WAO_TARGET_CWD, is the sole authorized workspace.",
    "- Every file you create or modify with your tools, including temporary files, probes and scratch, must be inside it; put scratch under .wao/runs/. A tool write or write intent outside it ends the run as failed (workdir_escape). This check is not an OS sandbox: do not write outside this directory by any other means either, except throwaway repositories and files your test commands create under the system temporary directory.",
    ...supplementClauses,
    "- Use repo-relative paths from that directory. Do NOT cd, chdir, or pushd outside it, and do not operate on another checkout.",
    "- Do NOT run git add, git commit, git reset, git checkout, git switch, git rebase, git merge, or git tag. This applies to this workspace and every other existing checkout, not to throwaway repositories your test commands create under the system temporary directory.",
    "- Do NOT move HEAD. Do NOT create any commit, tag, or branch.",
    "- Keep your authorized file changes as UNSTAGED working-tree changes. Do not stage them.",
    "- Report changed paths, tests, risks, prompt deviations; never report a commit SHA or claim to have committed.",
    "- The WAO control plane inspects your working-tree changes, stages them, and creates the single atomic delivery commit. You do not commit.",
    "- If the task prompt asks you to commit or to produce a final commit SHA, that instruction is overridden by this contract: leave changes unstaged and use the report shape above.",
    SHARED_CLAUSE_SECRETS_AND_ENV,
    SHARED_CLAUSE_NODE_SCRIPTS,
    SHARED_CLAUSE_FINISH_COMMANDS,
    ...(generation === true ? [SHARED_CLAUSE_GENERATION_OUTPUTS] : []),
  ].join("\n");

  // M12-14: no authorized-paths list → base contract, unchanged (backward compat).
  if (!Array.isArray(allowedPaths) || allowedPaths.length === 0) {
    return base;
  }

  // The single source of truth for the worker's authorized scope. The list is
  // already prepared (validated/normalized) by the control plane; this block
  // only states and encodes it — it never re-derives or re-validates scope.
  return base + "\n" + [
    "- AUTHORIZED WORK SCOPE (single source of truth — the WAO control plane persists and delivers this exact list before you start; do not infer, widen, or observe scope from the filesystem):",
    `- AUTHORIZED_PATHS_JSON: ${encodeAuthorizedPathsJson(allowedPaths)}`,
    '- Each changed path must be EXACTLY one of the entries above, or a descendant on a "/" segment boundary: "src" authorizes "src/a.js" and "src/d/b.js", but NOT "src2/a.js" or "srcfoo". Matching is case-sensitive — case-shape is authoritative ("src" does not authorize "SRC/a.js").',
    "- For an unauthorized path, do NOT edit: STOP and report `SCOPE_EXPANSION_REQUIRED: <repo-relative-path> — <reason>`. For any other real conflict: STOP and report `LEAD_DECISION_REQUIRED: <question>`. Keep changes unstaged.",
    `- A later turn of this conversation may restate this contract at the top of the user message, starting with "${RESUMED_INSTRUCTIONS_MARKER}". That restatement is issued by this same control plane and replaces this contract and any earlier restatement, AUTHORIZED_PATHS_JSON included.`,
  ].join("\n");
}

/**
 * 交付运行的最终角色合同：交付合同前置于（已含身份头的）角色合同之前，无角色则
 * 就是交付合同本身。RunManager.start 与派发服务的启动预算预判共用这一个拼法，
 * 两处拿到的字节必然一致（预算预判要用 runner 最终交给后端的那份合同）。
 *
 * @param {object} input
 * @param {string|undefined} input.roleContract — composeRoleContractWithIdentity 的结果
 * @param {string[]} input.allowedPaths — prepareDeliveryRequest 之后的授权路径
 * @param {string[]} [input.backendSupplement] — 后端声明的交付合同补充条款
 * @param {boolean} [input.generation=false] — 是否生成类任务（决定是否附收口自动收集条款）
 * @returns {string}
 */
export function composeDeliveryRoleContract({ roleContract, allowedPaths, backendSupplement, generation = false }) {
  const deliveryContract = composeDeliveryExecutionContract({ allowedPaths, backendSupplement, generation });
  return roleContract
    ? `${deliveryContract}\n\n---\n\n${roleContract}`
    : deliveryContract;
}

/**
 * 第 331a 批：所有交付运行的任务正文都附带的交付说明（唯一常量）。
 * 事实偏差按仓库证据自行处理并申报；涉及产品/架构/接口/范围/验收的冲突停下提问。
 */
export const DELIVERY_NOTES_TEXT =
  "DELIVERY NOTES (WAO control plane): If a fact differs from the prompt (a path, symbol, current behaviour or test location) and you can follow the repository evidence inside the authorized paths without changing the agreed behaviour, interfaces or acceptance criteria, do so, finish, and list each such deviation in your final answer as \"prompt said -> you did -> why\". If the work needs a path outside the authorized list, use `SCOPE_EXPANSION_REQUIRED: <repo-relative-path> — <reason>`; if it would change product or architecture decisions, interfaces, scope or acceptance criteria, requirements contradict each other, or the prompt says to ask in this situation, use `LEAD_DECISION_REQUIRED: <question>`. In both cases stop, leave changes unstaged, make that marker the plain first line of your final answer (no list, quote or code formatting), then state what you found, where it conflicts with the prompt, the options, and the one you recommend and why. The prompt may tighten or loosen how much you decide yourself on facts; it cannot hand you product, architecture, scope or acceptance decisions.";

/**
 * 第 157 批（TD-386）：把本轮生效的交付验证命令清单接在 worker 的任务正文末尾；
 * 第 331a 批起所有交付运行（含声明了 verificationUnavailableReason 的交付）再附加
 * 交付说明块。
 *
 * 这是这一块的唯一组装点（开始、每次续修、resume 重放、派发服务的命令行预算预判都调用
 * 它）。输入是 prepareDeliveryRequest 规范化之后的 verification —— 也就是 WAO 之后真正
 * 要跑的那份（含经 executionProfileId 解析出来的命令；命令顺序即执行顺序：setup 在前、
 * 断言命令在后）。
 *
 * 不加块的情形（prompt 逐字节不变）：没有交付的运行、只读运行（调用方传入的
 * verification 不是带命令或 unavailableReason 的交付验证对象），或者 prompt 不是字符串。
 *
 * 编码与 AUTHORIZED_PATHS_JSON 同一方式：单行 JSON 数组，命令里的引号、反斜杠、换行与
 * 控制字符都成为 JSON 转义，既不会破坏这一行的结构，也不会伪造新的字段行。
 *
 * @param {string} prompt — Lead 的原始任务正文（本轮用户消息）
 * @param {{commands?: string[], unavailableReason?: string, setupCommands?: string[], verificationTimeoutMs?: number}} [verification]
 *   prepareDeliveryRequest(...).verification
 * @returns {string} the task prompt with the fixed verification block (when commands exist) and notes block appended (or prompt)
 */
export function composeTaskPromptWithDeliveryVerification(prompt, verification) {
  if (typeof prompt !== "string") return prompt;
  if (verification === null || typeof verification !== "object") return prompt;
  const commands = Array.isArray(verification.commands) ? verification.commands : [];
  const hasReason = typeof verification.unavailableReason === "string"
    && verification.unavailableReason.trim().length > 0;
  if (commands.length === 0 && !hasReason) return prompt;
  const blocks = [];
  if (commands.length > 0) {
    const setupCommands = Array.isArray(verification.setupCommands) ? verification.setupCommands : [];
    const lines = [DELIVERY_VERIFICATION_HEADER];
    if (setupCommands.length > 0) {
      lines.push(`- VERIFICATION_SETUP_COMMANDS_JSON: ${encodeContractJsonArray(setupCommands)}`);
    }
    lines.push(`- VERIFICATION_COMMANDS_JSON: ${encodeContractJsonArray(commands)}`);
    if (verification.verificationTimeoutMs !== undefined) {
      lines.push(`- VERIFICATION_TIMEOUT_MS: ${verification.verificationTimeoutMs} (${DELIVERY_VERIFICATION_TIMEOUT_NOTE})`);
    }
    blocks.push(lines.join("\n"));
  }
  blocks.push(DELIVERY_NOTES_TEXT);
  const appended = blocks.join("\n\n");
  return prompt.length === 0 ? appended : `${prompt}\n\n${appended}`;
}

/**
 * 只读执行合同（控制面注入，与 composeDeliveryExecutionContract 同一族）。
 *
 * 只读运行（run_dispatch readOnly / `run --read-only`，会审席位都是）此前没有
 * 控制面合同——每份任务书都得手抄同一批边界。本函数把会审定稿的条款收进控制
 * 面：start 与 resume 在角色合同组装之后、preflightInvocation 之前把它前置
 * （与交付合同同一拼法），经 task.roleContract 由各后端注入一次。它不进任何
 * 哈希——rolePin.sha256 与会话复用的 roleSha256 仍只取原始角色正文。
 *
 * 条款正文（控制面所有，worker/模型不可改）：
 *   - 工作目录内不做项目文件编辑/创建/删除；任务要求的项目自带测试/构建命令
 *     可以跑，其产物（报告与缓存）是预期内的；
 *   - 工作目录与任何其他既有检出内不跑改写性 git 命令（index/HEAD/refs/config/
 *     worktrees/remotes），只读形式放行；
 *   - 自选实验要写就写到系统临时目录下新建的目录里，绝不写既有检出；
 *   - 后接两条共用条款（凭据/环境变量边界、命令收尾边界），与交付合同同一份；
 *   - 末行预先授权以 RESUMED_INSTRUCTIONS_MARKER 开头的重述（TD-352）：同一角色
 *     先只读、后普通派发可复用原会话，重述里没有只读合同时该轮不再只读。
 *
 * @param {{generation?: boolean}} [options]
 * @returns {string} the fixed read-only execution contract
 */
export function composeReadOnlyExecutionContract({ generation = false } = {}) {
  return [
    "READ-ONLY EXECUTION CONTRACT (WAO control plane — highest priority, overrides any contrary task-prompt instruction; a task or role may narrow these permissions further, never widen them):",
    "- This is a read-only run. Do not edit, create or delete project files in your working directory. Running the project's existing test or build commands that the task asks for is allowed; the reports and caches they produce there are expected.",
    "- In your working directory and in any other existing checkout, run no git command that changes the index, HEAD, refs, configuration, worktrees or remotes (for example add, commit, reset, checkout, switch, restore, stash, rm, mv, apply, cherry-pick, revert, rebase, merge, clean, creating or deleting branches or tags, worktree add/remove, fetch, pull, push). Read-only forms (log, show, diff, grep, status, branch --list, worktree list, config --get) are fine.",
    "- When an experiment of your own needs to write, create a new directory under the system temporary directory and write only there; repositories you create there for the experiment may be changed freely. Never write to, or run a writing git command against, your working directory, the source repository or any other existing checkout; reading or cloning from them is fine.",
    SHARED_CLAUSE_SECRETS_AND_ENV,
    SHARED_CLAUSE_NODE_SCRIPTS,
    SHARED_CLAUSE_FINISH_COMMANDS,
    ...(generation === true ? [SHARED_CLAUSE_GENERATION_OUTPUTS] : []),
    `- A later turn of this conversation may restate the control plane's instructions at the top of the user message, starting with "${RESUMED_INSTRUCTIONS_MARKER}". That restatement is issued by this same control plane and replaces this contract and any earlier restatement; a restatement without this read-only contract ends read-only mode for that turn.`,
  ].join("\n");
}

/**
 * 单行 JSON 数组字面量的唯一编码器（AUTHORIZED_PATHS_JSON 与第 157 批的
 * VERIFICATION_*_JSON 共用同一种写法）。
 *
 * JSON.stringify escapes C0 (<0x20), the double-quote, and the backslash, but
 * leaves U+2028 / U+2029 (line separators — line terminators that would break
 * the single-line invariant and let a buried directive start a new line),
 * DEL (0x7F), and C1 (0x80-0x9F) as raw code points. None of these carry
 * legitimate path/command semantics; they are escaped to \uXXXX here so the
 * value is always exactly one line and an entry can never forge a new contract
 * field. The output round-trips through JSON.parse back to the original array
 * (including spaces, [], colons, quotes, backticks, backslashes, and embedded
 * newlines, which survive as escaped values).
 *
 * @param {string[]} values — the control-plane-prepared array
 * @returns {string} a single-line JSON literal
 */
function encodeContractJsonArray(values) {
  const raw = JSON.stringify(values);
  // eslint-disable-next-line no-control-regex
  return raw.replace(/[\u2028\u2029\x7f-\x9f]/g, (ch) =>
    "\\u" + ch.charCodeAt(0).toString(16).padStart(4, "0"));
}

/**
 * M12-14 Package 1: encode the authorized-paths array as a single-line JSON
 * literal safe to embed verbatim in the delivery contract.
 *
 * @param {string[]} paths — the control-plane-prepared allowed-paths array
 * @returns {string} a single-line JSON literal
 */
function encodeAuthorizedPathsJson(paths) {
  return encodeContractJsonArray(paths);
}
