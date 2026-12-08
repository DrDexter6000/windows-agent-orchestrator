// src/application/upstreamSessionRelease.js
//
// TD-250（A1b，决定 0056，2026-10-10）+ TD-251（W1b，决定 0057，2026-10-11）：
// delivery 验收后的线系卫生。第 242a 批第 2 轮（TD-422 核心）改了时机：
//   收下（accept）时**不再当场**回收工作树、也不再释放上游会话——两者统一推迟到
//   `wao worktree reclaim`（applyWorktreeReclaim 删树，并对真正回收的运行调
//   releaseUpstreamSessionForRun 释放会话）。这样"收下以后发现小问题可以直接续接
//   同一 worker"才成立；被 reclaim 过的运行再续接，照旧以 missing_worktree /
//   no_provider_session 拒绝。
//   Part A 上游会话（0056）：releaseUpstreamSessionForRun——能力位门控的 best-effort
//     :delete，结果按下面的事件族写进该运行自己的转录（回收期不再有 transcript 写入
//     冲突：运行早已终态）。
//   Part B 线系 worktree（0057）：由 reclaim 的删树阶段承担（其自身仍保留分支，accepted
//     提交可达性靠 wao/<runId> 分支维持）。makeAcceptedSessionRelease 保留为旧实现
//     （事件合同可复用），生产路径不再接线。
//
// 事件族（一果一名，两 Part 共用命名空间；信封只投影标签）：
//   会话：run.upstream_session_deleted / _already_gone / _delete_skipped{reason} /
//         _delete_failed{reason[,code]}（0056 合同不变）
//   树：  run.worktree_released / _already_gone / _release_skipped{reason:
//         not_tip|unproven_path} / _release_failed{reason: still_present}
//
// best-effort：外层吞错（decideRunDelivery 侧+本函数内），绝不逆转 accepted。
// 崩溃补偿：重复 decide 返回 already_decided 不重跑释放——accept 落盘后崩溃
// 留下的树由周期普查兜底（.dev 脚本，TD-251 附带）。
//
// 分层：application(1) → registry/transcript/delivery/isolation(core,2) 与
// backends/factory(3) 均为下向静态 import（layering.test.js 语义表）。

import { existsSync, lstatSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { readRegistry } from "../registry.js";
import { backendFor } from "../backends/factory.js";
import { gitChildEnv } from "../delivery.js";
import { removeWorktree } from "../isolation.js";

const RELEASE_FAILED_REASONS = Object.freeze([
  "bad_request", "timeout", "http_error", "upstream_rejected",
]);

/**
 * 从转录事件里取本 run 最后一条绑定的 session.created.backendSessionId。
 * 取 LAST-bound（与续接读取器的胜出规则同向）。
 * @param {Array<object>} events
 * @returns {string|null}
 */
export function sessionIdFromEvents(events) {
  if (!Array.isArray(events)) return null;
  let found = null;
  for (const e of events) {
    if (e && e.type === "session.created"
      && typeof e.backendSessionId === "string" && e.backendSessionId.length > 0) {
      found = e.backendSessionId;
    }
  }
  return found;
}

/**
 * 从转录事件取本 run 绑定的 run.started.worktreePath / cwd（删除目标与受信
 * 仓库锚——均来自绑定事实，不接受调用方传路径）。
 * @param {Array<object>} events
 * @returns {{worktreePath:string|null, repoCwd:string|null}}
 */
export function worktreeFactsFromEvents(events) {
  if (!Array.isArray(events)) return { worktreePath: null, repoCwd: null };
  let worktreePath = null;
  let repoCwd = null;
  for (const e of events) {
    if (e && e.type === "run.started") {
      if (typeof e.worktreePath === "string" && e.worktreePath.length > 0) worktreePath = e.worktreePath;
      if (typeof e.cwd === "string" && e.cwd.length > 0) repoCwd = e.cwd;
    }
  }
  return { worktreePath, repoCwd };
}

/**
 * 把 backend.releaseSession 的闭集结果映射为事件名+载荷（A1/A1b 共同语义）。
 * @param {string} sessionId
 * @param {{outcome:string, reason?:string, code?:number}|null} res
 * @returns {{type:string, payload:object}}
 */
export function releaseOutcomeEvent(sessionId, res) {
  if (res?.outcome === "deleted") {
    return { type: "run.upstream_session_deleted", payload: { backendSessionId: sessionId } };
  }
  if (res?.outcome === "already_gone") {
    return { type: "run.upstream_session_already_gone", payload: { backendSessionId: sessionId } };
  }
  if (res?.outcome === "skipped_busy") {
    return {
      type: "run.upstream_session_delete_skipped",
      payload: { backendSessionId: sessionId, reason: "busy" },
    };
  }
  const reason = RELEASE_FAILED_REASONS.includes(res?.reason) ? res.reason : "http_error";
  const payload = { backendSessionId: sessionId, reason };
  if (Number.isInteger(res?.code)) payload.code = res.code;
  return { type: "run.upstream_session_delete_failed", payload };
}

/**
 * 树释放的 tip 门（纯函数，测试钉）：路径证明 + git 归属证明的判定核心。
 * 返回闭集："no_worktree"（无绑定事实——零事件）| "gone"（已不在盘）|
 * "unproven_path" | "not_tip" | "ready"。
 * @param {object} p
 * @param {string|null} p.worktreePath
 * @param {string} p.runId
 * @param {string|null} p.deliveryCommit - 验收 deliveryCommit（全形哈希）
 * @param {Function} [p.gitRev] - 测试注入：(path, args) => stdout（默认真实 git）
 * @param {Function} [p.lstatFn] - 测试注入
 * @param {Function} [p.existsFn] - 测试注入
 */
export function worktreeReleaseVerdict({
  worktreePath, runId, deliveryCommit,
  gitRev = (path, args) => execFileSync("git", ["-C", path, ...args], {
    env: gitChildEnv(), stdio: ["ignore", "pipe", "pipe"], windowsHide: true, timeout: 10_000,
  }).toString().trim(),
  lstatFn = lstatSync,
  existsFn = existsSync,
}) {
  if (typeof worktreePath !== "string" || worktreePath.length === 0) return "no_worktree";
  if (!existsFn(worktreePath)) return "gone";
  // 路径证明①：父目录段名 = .wao-worktrees（大小写折叠、双分隔符）。
  const norm = worktreePath.replace(/\//g, "\\").replace(/\\+$/, "");
  const idx = norm.lastIndexOf("\\");
  const parent = idx > 0 ? norm.slice(0, idx) : "";
  const pidx = parent.lastIndexOf("\\");
  const parentName = pidx >= 0 ? parent.slice(pidx + 1) : parent;
  if (parentName.toLowerCase() !== ".wao-worktrees") return "unproven_path";
  // 路径证明②：非符号链接/junction（Node lstat 对 junction 报 isSymbolicLink——
  // 根是链接时证明不了归属，sol 反例）。
  let st;
  try {
    st = lstatFn(worktreePath);
  } catch {
    return "unproven_path";
  }
  if (!st?.isDirectory() || st.isSymbolicLink()) return "unproven_path";
  if (typeof runId !== "string" || runId.length === 0) return "unproven_path";
  // 归属证明（tip 门）：当前分支 === wao/<runId> 且 HEAD === deliveryCommit。
  if (typeof deliveryCommit !== "string" || deliveryCommit.length < 7) return "not_tip";
  let branch;
  let head;
  try {
    branch = gitRev(worktreePath, ["rev-parse", "--abbrev-ref", "HEAD"]);
    head = gitRev(worktreePath, ["rev-parse", "HEAD"]);
  } catch {
    return "not_tip"; // git 不可读=归属不可证，绝不删除
  }
  if (branch !== `wao/${runId}`) return "not_tip";
  if (head.toLowerCase() !== deliveryCommit.toLowerCase()) return "not_tip";
  return "ready";
}

/**
 * 一次上游会话释放（TD-250 A1b 的 Part A，第 242a 批第 2 轮起**只由回收调用**）：
 * 读注册表条目 → 后端能力门（supportsSessionRelease）→ releaseSession → 把闭集结果
 * 以恰一条事件写进该运行自己的转录。
 *
 * 收下（accept）路径不再调用它：收下时不放树、不删会话，统一推迟到
 * `wao worktree reclaim`（applyWorktreeReclaim 对每个真正回收的 runId 调本函数）。
 *
 * @param {object} input
 * @param {string} input.runId
 * @param {string|null} input.agentId — 转录信封里的 canonical agentId（unknown/空 → 零事件）
 * @param {Array<object>} input.events — 该运行的转录快照（取 session.created）
 * @param {{append: Function}} input.transcript — 该运行转录的写入器（JsonlTranscript）
 * @param {string} input.registryPath
 * @param {Function} [input.readRegistryFn]
 * @param {Function} [input.backendForFn]
 * @param {object|null} [input.lanesMergeDoc] — 生效车道表（覆盖里的 backend 身份）
 * @returns {Promise<{released: boolean, outcome: string|null}>}
 *   released=true 表示恰写了一条会话事件；outcome 是事件语义（deleted / already_gone /
 *   skipped_busy / failed）；没有会话 / 无能力 / 未配置注册表 → released:false, outcome:null。
 */
export async function releaseUpstreamSessionForRun({
  runId, agentId, events, transcript, registryPath,
  readRegistryFn = readRegistry, backendForFn = backendFor, lanesMergeDoc,
}) {
  const _readRegistry = readRegistryFn ?? readRegistry;
  const _backendFor = backendForFn ?? backendFor;
  const sessionId = sessionIdFromEvents(events);
  if (!sessionId || typeof agentId !== "string" || agentId.length === 0 || agentId === "unknown") {
    return { released: false, outcome: null };
  }
  if (typeof registryPath !== "string" || registryPath.length === 0) return { released: false, outcome: null };
  let registry = null;
  try {
    registry = await _readRegistry(registryPath, lanesMergeDoc);
  } catch {
    registry = null;
  }
  let agent = null;
  try {
    agent = registry?.getAgent?.(agentId) ?? null;
  } catch {
    agent = null;
  }
  const backend = agent ? _backendFor(agent) : null;
  if (backend?.supportsSessionRelease !== true || typeof backend?.releaseSession !== "function") {
    return { released: false, outcome: null };
  }
  const res = await backend.releaseSession(agent, sessionId);
  const { type, payload } = releaseOutcomeEvent(sessionId, res);
  await transcript.append(type, payload);
  const outcome = res?.outcome === "deleted" ? "deleted"
    : res?.outcome === "already_gone" ? "already_gone"
      : res?.outcome === "skipped_busy" ? "skipped_busy" : "failed";
  return { released: true, outcome };
}

/**
 * 旧的验收期释放工厂（Part A + Part B）。第 242a 批第 2 轮起**生产路径不再接线**：
 * accept 时不再当场放树/删会话（续接需要它们），释放统一推迟到 `wao worktree reclaim`；
 * reclaim 用上面的 releaseUpstreamSessionForRun 做会话释放、自己负责删树。本工厂保留
 * 为同一组事件合同的可复用实现（测试直接钉它），不要在新代码里接线。
 *
 * @param {object} p
 * @param {string} p.registryPath
 * @param {Function} [p.readRegistryFn]
 * @param {Function} [p.backendForFn]
 * @param {Function} [p.removeWorktreeFn] - 测试注入（默认 isolation.removeWorktree）
 * @param {Function} [p.gitRev] - 透传 worktreeReleaseVerdict
 * @param {object|null} [p.lanesMergeDoc] - 本次请求的车道表（会话释放的后端
 *   身份取生效条目——覆盖里没有 backend）
 */
export function makeAcceptedSessionRelease({
  registryPath, readRegistryFn, backendForFn, removeWorktreeFn = removeWorktree, gitRev,
  lanesMergeDoc,
}) {
  return async function acceptedSessionRelease({
    runId, agentId, events, transcript, deliveryCommit,
  }) {
    const out = { session: false, worktree: "none" };

    // ===== Part A：上游会话（0056 语义，独立 try）=====
    try {
      const released = await releaseUpstreamSessionForRun({
        runId, agentId, events, transcript, registryPath, readRegistryFn, backendForFn, lanesMergeDoc,
      });
      out.session = released.released;
    } catch {
      // Part A 失败不阻断 Part B（sol：独立释放）。
    }

    // ===== Part B：线系 worktree（0057 语义，独立 try）=====
    try {
      const { worktreePath } = worktreeFactsFromEvents(events);
      const verdict = worktreeReleaseVerdict({ worktreePath, runId, deliveryCommit, gitRev });
      if (verdict === "no_worktree") {
        // 无绑定事实（非隔离形态/legacy）：零事件（合同）。
      } else if (verdict === "gone") {
        await transcript.append("run.worktree_already_gone", {});
        out.worktree = "already_gone";
      } else if (verdict === "unproven_path") {
        await transcript.append("run.worktree_release_skipped", { reason: "unproven_path" });
        out.worktree = "skipped_unproven_path";
      } else if (verdict === "not_tip") {
        await transcript.append("run.worktree_release_skipped", { reason: "not_tip" });
        out.worktree = "skipped_not_tip";
      } else {
        await removeWorktreeFn(worktreePath);
        if (existsSync(worktreePath)) {
          await transcript.append("run.worktree_release_failed", { reason: "still_present" });
          out.worktree = "failed";
        } else {
          await transcript.append("run.worktree_released", {});
          out.worktree = "released";
        }
      }
    } catch {
      // Part B 意外抛错路径统一 existsSync 复检收口（席位评审附评——抛错≠完好，
      // 可能已半删；按 still_present 上报，普查按可疑处理）。绝不逆转 accepted。
      try {
        const { worktreePath: p } = worktreeFactsFromEvents(events);
        if (p && existsSync(p)) {
          await transcript.append("run.worktree_release_failed", { reason: "still_present" });
          out.worktree = "failed";
        }
      } catch { /* 双重失败：吞掉 */ }
    }
    return out;
  };
}
