// src/application/dashboardControl.js
//
// 第 145b 批（决定 0131 第 2 条；修正一、修正二改定）：`wao dashboard` 的拉起/复用/停机状态机。
//
// 第 272 批（Owner 12-12 决定）：看板**没有口令**——本机任何浏览器打开
// http://127.0.0.1:<port>/ 都直接看到数据（只绑 127.0.0.1、核对 Host，见 ownerDashboardServer）。
//   - last-port.json 只记最近一次成功发布的端口（不再有口令指纹）；下次启动优先绑同一端口，
//     书签才稳定；
//   - 端口真的变了（上次端口被占，退回随机端口）时，发布后提示"端口变了，请用新地址"；
//   - 旧版本留下的 link.key 由实例进程启动时删掉；启动器不删——还在跑的旧实例靠它认人，提前删会先弄坏旧看板。
//
// LAN 批（第 1A 批）：缺省双开——本机免密 + 局域网 0.0.0.0 带口令锁；`--local-only`
// 显式退回纯本机，`--lan-host <IPv4>` 多网卡手动指定。监听口径是复用检查的一部分：
// 运行中实例的 bindHost/显式 lanHost 与本次请求不一致 → mode_mismatch（带 restart
// 提示），不静默杀进程。serveArgs 只穿线监听事实（端口/口径/局域网地址），严禁带秘密
// ——口令/票据/会话由 serve 子进程自己起出来、只活在那边内存里。
//
// 流程（先读决策 0131 第 2 条与本批任务书）：
//   1. 复用检查（不取锁）：instance.json 三态读取（不存在/读不出/在），在的话先取
//      pid+创建时间判活性，再查协议/形状/runDir/端口归属/health+nonce——全对才复用。
//      死记录（pid 不在或创建时间对不上）按失效处理、可以拉起覆盖；活而协议不同
//      提示 restart；活而形状不对或读不出按"实例无响应"；读不出不拉起。
//      活进程配形状不对的记录：报"pid N 的看板实例无响应，请先关掉它"，不提示 restart
//      （stop 写不出停机请求，restart 只会回到同一个错误）。
//   2. 拉起：原子建锁（临时文件 + linkSync）；他人持锁有界等待（反复复用检查，等到了
//      就复用，绝不等待结束直接拉起）；等待中发现锁换了代就回到竞争起点，**不拿旧
//      代际去接管**；锁过期（期限已到，或期限晚于"现在 + 一代拉起期限 + 1 秒容差"——时钟回拨前签下的）
//      由"内容核对的移除原语"的唯一赢家接管；任何不符合闭集形状的锁都是坏锁、都可接管；
//      拿到锁后第二次复用检查，再清理状态目录里不属于当前实例也不属于自己这一代的残余文件。
//   3. 起 `dashboard serve`：Windows 经 WMI 创建层（命令行由 buildServeCommandLine
//      纯函数拼装，路径值加引号、含 `"` 拒绝拉起），其它系统直接起独立的后台进程
//      （结构化参数、不经 shell）；一个截止时间贯穿等候选、核对与发布；**发布前
//      复核**：先读锁（仍是自己这一代）、再看钟，离截止至少还剩"子进程一个轮询周期 + 1 秒"，
//      不满足就不发布、回到起点（子进程在截止时再读一次记录、没看到发布才退出）；回到起点后先等
//      旧子进程必然已退出（旧截止 + 一个实例轮询周期 + 停机预算），期间照常复用检查、计入总预算。
//      发布后删掉消费过的候选。**锁用完就删**：发布成功、失败或放弃之后都按自己的代际删掉
//      自己的锁（别人换上的锁不动）。
//   4. 端口：拿到端口之后把端口记为"上次端口"；它和上次记录不同就提示端口变了。
//   5. stop：先核对状态目录（不过不写停机请求）；只有旧 pid 确实不在或创建时间对不上
//      才算"没有实例/已退出"；记录消失、pid 还活着就继续等到超时。restart 在 stop
//      失败时中止。
//   6. status：与复用检查同一口径，逐项报告哪一项没对上。
//
// 已知局限（一句话一条）：
//   - 145b 之前的前台实例没有 instance.json，这里发现不了也停不了它，要手动关闭。
//   - 拉起中、尚未发布时运行 stop，会报"没有实例"（实例还没记录可停）。
//   - 同一台电脑上的其他账户与沙箱程序能读看板（Owner 已接受）。
//   - 发布失败后锁立即释放，未发布的候选还活着时，用户立刻带 --port 重试会报 port_in_use，最多持续
//     约一个拉起期限（推迟发布这种启动器自己触发的情形已先等旧子进程退出再重试）。
//   - "上次端口"只是偏好：端口被别的程序占住时退回随机端口（记不住是"谁占的"）。
//
// 架构契约：不 import src/commands/*、src/mcp/*、MCP SDK 或 zod；不 console、不
// process.exit。所有外部事实经 io 注入（缺省件在本文件底部组装）。

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";

import {
  DASHBOARD_PROTOCOL_VERSION,
  DASHBOARD_LAUNCH_DEADLINE_MS,
  DASHBOARD_STOP_WAIT_MS,
  DASHBOARD_LOCK_POLL_MS,
  DASHBOARD_CHILD_POLL_MS,
  DASHBOARD_HEALTH_TIMEOUT_MS,
  DASHBOARD_PUBLISH_MARGIN_MS,
  DASHBOARD_LOCK_FUTURE_TOLERANCE_MS,
  DASHBOARD_INSTANCE_POLL_MS,
  DASHBOARD_STOP_BUDGET_MS,
  stateDirFor,
} from "./dashboardPaths.js";
import {
  readInstanceRecordEx,
  publishInstanceRecord,
  readCandidateRecord,
  readResultRecord,
  removeResultRecord,
  removeCandidateRecord,
  createLaunchLock,
  readLaunchLock,
  takeOverStaleLock,
  removeLaunchLockIfGeneration,
  sweepStateDirLeftovers,
  writeStopRequest,
  readLastPortRecord,
  writeLastPortRecord,
  stateDirPresent,
  isValidLegacyV3Instance,
} from "./dashboardFiles.js";
import { ensureDashboardStateDir, verifyDashboardStateDir } from "../application/dashboardAcl.js";
import { probeProcessIdentity, listenerPidsOfPort } from "./dashboardWinFacts.js";
import { buildSnapshotFromFacts, compareDashboardBuild } from "./dashboardBuild.js";
import { readServerBuildFacts } from "./serverBuildFacts.js";
import { defaultWmiSpawnBroker, resolveLaunchMode } from "./runnerLaunch.js";
import { startMarkerToMs } from "../platform/processInfo.js";
// LAN 批：显式 --lan-host 的 IPv4 形状唯一出处（application → shared 下向，合法）。
import { isValidLanIpv4 } from "../platform/lanAddress.js";
import { CLAUDE_OAUTH_TOKEN_ENV } from "../envPolicy.js";

/**
 * LAN 批：本次监听口径的共用纯校验（launchDashboard 与 dashboardRestart 共用——
 * restart 必须在 dashboardStop **之前**先过这一关，非法参数绝不误停运行中实例）。
 * localOnly 只许 true / false / undefined；lanHost 与 localOnly 互斥，形状必须是
 * 合法的局域网 IPv4。
 *
 * @returns {{expectedBindHost: "127.0.0.1"|"0.0.0.0", expectedLanHost: string|undefined,
 *   expected: {bindHost: string, lanHost?: string}}}
 */
function resolveListenMode({ localOnly, lanHost } = {}) {
  if (localOnly !== undefined && typeof localOnly !== "boolean") {
    throw new TypeError("launchDashboard: localOnly 必须是布尔（--local-only 不带值）");
  }
  const wantLocalOnly = localOnly === true;
  const expectedLanHost = lanHost === undefined || lanHost === null ? undefined : lanHost;
  if (wantLocalOnly && expectedLanHost !== undefined) {
    throw new TypeError("launchDashboard: --local-only 与 --lan-host 不能同时使用");
  }
  if (expectedLanHost !== undefined && (typeof expectedLanHost !== "string" || !isValidLanIpv4(expectedLanHost))) {
    throw new TypeError("launchDashboard: lanHost 必须是合法的局域网 IPv4");
  }
  const expectedBindHost = wantLocalOnly ? "127.0.0.1" : "0.0.0.0";
  return { expectedBindHost, expectedLanHost, expected: { bindHost: expectedBindHost, ...(expectedLanHost !== undefined ? { lanHost: expectedLanHost } : {}) } };
}

/** 控制面失败闭集（错误对象的 code；固定文案见 dashboardControlErrorText）。 */
export const DASHBOARD_CONTROL_ERRORS = Object.freeze([
  "state_dir_rejected",       // 状态目录 ACL/重解析点核对不过
  "protocol_incompatible",    // 活实例协议不一致：不打开，提示 restart
  "port_conflict",            // 显式 --port 与实例端口不同
  "mode_mismatch",            // 活实例监听模式（本机/局域网）或显式 --lan-host 与请求不一致：不杀进程，提示 restart
  "instance_unresponsive",    // 活实例核对不过（读不出/身份/端口查询/健康/nonce/形状/运行目录）
  "lock_wait_failed",         // 有界等待结束仍无实例可用 / 拿不到启动锁
  "wmi_create_failed",        // serve 子进程没建起来（码名沿用 Windows 的 WMI）
  "port_in_use",              // serve 子进程报固定端口被占（EADDRINUSE）
  "listen_failed",            // 显式端口无法监听（EACCES/保留端口范围等）：提示用 --port 0 重试
  "assets_missing",           // serve 子进程报静态资源缺失
  "serve_state_dir_rejected", // serve 子进程报状态目录核对不过
  "candidate_mismatch",       // 候选核对不过（pid/创建时间/端口/nonce）
  "launch_failed",            // 其余 serve 失败结果 / 总预算耗尽
  "launch_timeout",           // 期限内没有候选也没有失败结果
  "stop_failed",              // restart 的 stop 阶段没有按时退出：中止，不另起
  "path_quote",               // 路径含无法安全引用的字符（"），拒绝拉起
]);

/** 各失败码的固定中文文案（不回显任何动态值）。 */
export function dashboardControlErrorText(code) {
  const texts = {
    state_dir_rejected: "看板状态目录核对不过（属主/继承/权限或重解析点），拒绝使用；请检查后重试，或换 --state-root。",
    protocol_incompatible: "正在运行的看板实例用的是不兼容的启动协议；请运行 wao dashboard restart。",
    port_conflict: "正在运行的看板实例不在指定的端口上；请用实例自己的端口，或运行 wao dashboard restart。",
    mode_mismatch: "正在运行的看板实例的监听模式（本机/局域网）或局域网地址与本次请求不一致；请运行 wao dashboard restart 切换。",
    instance_unresponsive: "看板实例无响应（健康检查超时或身份对不上）；请运行 wao dashboard restart。",
    lock_wait_failed: "另一个看板启动正在进行的等待没有结果；请稍后重试，或运行 wao dashboard status 查看。",
    wmi_create_failed: "起不了看板实例进程；请检查本机能否新建进程（Windows 上经 PowerShell/WMI）后重试。",
    port_in_use: "指定端口已被占用，看板实例没有启动（WAO 不会动占用端口的进程）；也可以加 --port 0 用随机端口重试。",
    listen_failed: "看板实例无法在指定端口监听（可能已被占用或被系统保留）；可以加 --port 0 用随机端口重试。",
    assets_missing: "看板静态资源缺失，实例没有启动。",
    serve_state_dir_rejected: "看板实例核对状态目录不过，没有启动。",
    candidate_mismatch: "看板实例启动了，但候选核对（pid/创建时间/端口/nonce）没有通过；请重试。",
    launch_failed: "看板实例启动失败。",
    launch_timeout: "看板实例在期限内没有报告监听结果；请运行 wao dashboard status 查看后再试。",
    stop_failed: "旧看板实例没有按时退出，restart 已中止（没有另起实例，现场已保留）；请先处理它（wao dashboard stop / status）。",
    path_quote: "运行目录或状态根的路径包含无法安全引用的字符（英文双引号），已拒绝拉起；请修正路径后重试。",
  };
  return texts[code];
}

function controlError(code) {
  const error = new Error(dashboardControlErrorText(code) ?? code);
  error.code = code;
  return error;
}

/** 子进程 result 原因 → 控制面错误码。 */
const RESULT_TO_ERROR = Object.freeze({
  port_in_use: "port_in_use",
  assets_missing: "assets_missing",
  state_dir_rejected: "serve_state_dir_rejected",
  listen_failed: "launch_failed",
  serve_error: "launch_failed",
});

/** 等待锁的总预算：两代启动截止时间（防锁代际活锁）。 */
const LOCK_WAIT_TOTAL_MS = 2 * DASHBOARD_LAUNCH_DEADLINE_MS;
/** 整次 launchDashboard 的总预算（等待 + 拉起 + 发布复核重试）。 */
const OVERALL_LAUNCH_BUDGET_MS = 3 * DASHBOARD_LAUNCH_DEADLINE_MS;

/**
 * `dashboard serve` 的实参表；路径值经 quote（WMI 的命令行要加引号，直接起进程不用）。
 * LAN 批：监听口径随请求走（缺省双开：0.0.0.0 + 口令锁；--local-only 退回纯本机），
 * 显式 --lan-host 原样穿线。serveArgs 只带端口/模式/目录这类监听事实，严禁带任何
 * 秘密（口令、票据、会话都由 serve 子进程自己起出来、只活在那边内存里）。
 */
function serveArgs({ cliJsPath, runDir, stateRoot, generation, port, deadline, localOnly, lanHost }, quote = (value) => value) {
  const args = [
    quote(cliJsPath),
    "dashboard", "serve",
    "--run-dir", quote(runDir),
    "--state-root", quote(stateRoot),
    "--generation", generation,
    "--deadline", String(Math.trunc(deadline)),
  ];
  if (Number.isInteger(port) && port > 0) args.push("--port", String(port));
  if (localOnly === true) args.push("--local-only");
  if (typeof lanHost === "string" && lanHost.length > 0) args.push("--lan-host", quote(lanHost));
  return args;
}

/**
 * serve 子进程命令行的纯拼装（修正一 #2）：
 *   `"<node>" "<cli>" dashboard serve --run-dir "<abs>" --state-root "<abs>"
 *    --generation <16hex> --deadline <ms> [--port <n>] [--local-only] [--lan-host <ipv4>]`
 * 路径值一律加引号；任何一个路径含 `"` 都拒绝（path_quote）——不靠转义。工作目录由
 * 调用方给安装根（src/ 的上一级）。
 *
 * @returns {{ok: true, commandLine: string}|{ok: false, reason: "path_quote"}}
 */
export function buildServeCommandLine({ nodePath, cliJsPath, runDir, stateRoot, generation, port, deadline, localOnly, lanHost }) {
  const paths = [nodePath, cliJsPath, runDir, stateRoot];
  if (paths.some((value) => typeof value !== "string" || value.length === 0 || value.includes("\""))) {
    return { ok: false, reason: "path_quote" };
  }
  if (typeof generation !== "string" || !/^[0-9a-f]{16}$/.test(generation)) {
    throw new TypeError("buildServeCommandLine: invalid generation");
  }
  const quote = (value) => `"${value}"`;
  const args = serveArgs({ cliJsPath, runDir, stateRoot, generation, port, deadline, localOnly, lanHost }, quote);
  return { ok: true, commandLine: [quote(nodePath), ...args].join(" ") };
}

/**
 * 复用检查（每处共用）。instance.json 三态 + 先判活（修正一 #6）：
 *   absent / 坏文件 / pid 不在 / 创建时间对不上 / 端口归属不是它 → none（可拉起覆盖）；
 *   读不出 → instance_unresponsive(record-unreadable)（不拉起）；
 *   活 + 协议不同 → protocol_incompatible；活 + 协议同 + 形状不对 → unresponsive(record-shape)；
 *   活 + 协议同 + 形状好 → 运行目录/监听模式/端口参数/端口归属/health+nonce 全查。
 * expected：{ bindHost }（本次要的监听口径）与 { lanHost }（显式 --lan-host，缺省不比）。
 * 活实例模式或显式 lanHost 对不上 → mode_mismatch（带 restart 提示，不静默杀进程）。
 * reason 记录哪一项没对上（status 打印用；闭集字符串）。
 */
async function probeReusable(io, stateDir, runDir, explicitPort, expected = {}) {
  const read = await io.readInstanceEx(stateDir);
  if (read.status === "absent") return { kind: "none", reason: "absent", recordGeneration: null };
  if (read.status === "error") return { kind: "instance_unresponsive", reason: "record-unreadable" };
  const raw = read.raw;
  const pid = raw !== null && Number.isInteger(raw.pid) && raw.pid > 0 ? raw.pid : null;
  const createdAt = raw !== null && typeof raw.processCreatedAt === "number" && Number.isFinite(raw.processCreatedAt)
    ? raw.processCreatedAt
    : null;
  // 记录里的代际（残余清理不动"当前实例"的文件；读不出就是 null）。
  const recordGeneration = typeof raw?.generation === "string" && /^[0-9a-f]{16}$/.test(raw.generation) ? raw.generation : null;
  if (pid === null || createdAt === null) return { kind: "none", reason: "malformed-record", recordGeneration }; // 坏文件按失效（原子发布下只能是坏文件）
  const identity = await io.probeIdentity(pid, createdAt);
  if (identity === "gone") return { kind: "none", reason: "stale-process", recordGeneration }; // 死记录：可拉起覆盖
  if (identity !== "same") return { kind: "instance_unresponsive", reason: "identity" };
  const protocol = raw.protocol;
  if (protocol !== DASHBOARD_PROTOCOL_VERSION) return { kind: "protocol_incompatible", reason: "protocol" };
  // 活进程配形状不对的记录：stop 写不出停机请求（没有 nonce/代际），restart 也帮不上——
  // 如实报出 pid，让人先关掉它（pid 一并带出，供固定文案使用）。
  if (read.record === null) return { kind: "instance_unresponsive", reason: "record-shape", pid };
  const inst = read.record;
  if (inst.runDir !== runDir) return { kind: "instance_unresponsive", reason: "run-dir" }; // 活实例换了身份：保守拒绝（stop 有出口）
  // LAN 批：监听模式不一致 → mode_mismatch（带 restart 提示；绝不静默杀掉在跑的实例）。
  if (typeof expected.bindHost === "string" && inst.bindHost !== expected.bindHost) {
    return { kind: "mode_mismatch", reason: "mode" };
  }
  if (typeof expected.lanHost === "string" && inst.lanHost !== expected.lanHost) {
    return { kind: "mode_mismatch", reason: "mode" };
  }
  if (explicitPort !== undefined && explicitPort !== 0 && inst.port !== explicitPort) {
    return { kind: "port_conflict", reason: "explicit-port" };
  }
  // 端口归属按实例自己的绑定口径查（0.0.0.0 的实例查通配监听表，127.0.0.1 查回环表）。
  const owners = await io.listenerPids(inst.port, { bindHost: inst.bindHost });
  if (owners === null) return { kind: "instance_unresponsive", reason: "port-probe" };
  if (!owners.includes(inst.pid)) return { kind: "none", reason: "port-owner", recordGeneration }; // 端口归属对不上：确定失效
  const health = await io.health(inst.port);
  if (health === null || health.ok !== true) return { kind: "instance_unresponsive", reason: "health" };
  if (health.nonce !== inst.nonce) return { kind: "instance_unresponsive", reason: "nonce" };
  return { kind: "ok", instance: inst };
}

/**
 * "活进程配形状不对的记录"的错误：固定文案里只带这个已校验过的整数 pid，并且不提示
 * restart（restart 的 stop 阶段同样没有 nonce 可写，只会回到同一个错误）。
 */
function unresponsiveWithPid(pid) {
  const error = new Error(`pid ${pid} 的看板实例无响应，请先关掉它（WAO 不会强杀，也没有可用的停机请求）。`);
  error.code = "instance_unresponsive";
  error.pid = pid;
  return error;
}

/** 复用/报错的公共收口：ok → 返回复用结果；坏结局照实抛；none → null（调用方继续）。 */
async function settleReusable(io, stateDir, probe) {
  if (probe.kind === "none") return null;
  if (probe.reason === "record-shape") throw unresponsiveWithPid(probe.pid);
  if (probe.kind !== "ok") throw controlError(probe.kind);
  const buildNote = compareDashboardBuild(probe.instance.build, await io.buildSnapshot());
  return { outcome: "reused", port: probe.instance.port, bindHost: probe.instance.bindHost, lanHost: probe.instance.lanHost, buildNote };
}

/**
 * 发布收尾：把这次端口写成新的"上次端口"记录，返回命令层要用的结果。
 * portChanged 就一条规则：发布前读到过记录、而端口不同 → 说端口变了；其余不提示。
 * 记录写失败照旧说出来（下次启动只是不再优先这个端口）。
 */
async function finishLaunch(dep, stateDir, port, { recordBefore }) {
  const portChanged = recordBefore !== null && recordBefore.port !== port;
  let portRecorded = true;
  try {
    await dep.writeLastPortRecord(stateDir, { port });
  } catch {
    portRecorded = false;
  }
  return { portChanged, portRecorded };
}

/**
 * 锁已过期：期限已到，或期限晚于"现在 + 一代拉起的期限 + 容差"（时钟回拨前签下的锁，不可信）。
 * 容差：别人刚建的锁期限 = 它的 now + 一代拉起期限，我们的钟若比它的早了不到容差（时钟往回
 * 跳了一点），那把活锁不能被误判成远期锁而被接管。
 */
const lockExpired = (lock, at) => at >= lock.deadline
  || lock.deadline > at + DASHBOARD_LAUNCH_DEADLINE_MS + DASHBOARD_LOCK_FUTURE_TOLERANCE_MS;

/**
 * 拉起或复用一个常驻看板实例。
 *
 * @param {object} input
 * @param {string} input.runDir — normalizeRunDir 的身份串
 * @param {string} input.stateRoot — 状态根（绝对路径）
 * @param {number} [input.port] — 显式端口（0 = 随机；不给 = 优先上次端口，监听失败才退回随机）
 * @param {boolean} [input.localOnly=false] — true = 只绑 127.0.0.1（公共 Wi-Fi 等场景显式退回
 *   纯本机）；缺省/false = 双开：0.0.0.0 + 局域网口令锁
 * @param {string} [input.lanHost] — 显式局域网地址（多网卡手动指定；合法的非回环 IPv4）；
 *   与 localOnly 互斥（同时给 fail-closed 拒绝）
 * @param {object} [input.io] — 注入件（缺省见 defaultControlIo）
 * @returns {Promise<{outcome: "reused"|"launched", port: number, bindHost: "127.0.0.1"|"0.0.0.0",
 *   lanHost: string|null, portChanged: boolean, portRecorded: boolean, buildNote: string}>}
 *   portChanged — 这次换了端口（和上次记录不同，命令层要说出来）；portRecorded — 上次端口
 *   写成功了吗（false 时下次启动只是不再优先这个端口）。
 */
export async function launchDashboard({ runDir, stateRoot, port, localOnly, lanHost, io }) {
  const dep = { ...defaultControlIo(), ...io };
  const stateDir = stateDirFor(runDir, stateRoot);
  const explicitPort = port === undefined || port === 0 ? undefined : port;
  // LAN 批：本次要的监听口径（共用纯校验；非法参数在碰状态目录之前就拒绝）。
  const { expectedBindHost, expectedLanHost, expected } = resolveListenMode({ localOnly, lanHost });

  const dir = await dep.ensureStateDir(stateRoot, stateDir);
  if (dir.ok !== true) throw controlError("state_dir_rejected");

  const overallStart = dep.now();
  // 推迟发布之后，旧子进程（没被发布）要到"旧截止 + 一个实例轮询周期"才发现自己没被发布、再用至多
  // 一个停机预算关服务退出——在这之前不另起，免得带 --port 的新子进程撞上 WAO 自己的旧子进程
  // （报 port_in_use，而端口其实被自己人占着）。等待发生在回到起点之后：期间照常复用检查，
  // 并且受总预算约束。
  let retryNotBefore = 0;
  // 这次要绑哪个端口：undefined = 每轮在锁内读发布记录（没有就随机）；0 = 这次随机
  // （--port 0，或记住的端口监听失败后的重试）；N = 显式 --port。
  let spawnPortOverride = port;
  // 复用分支的收口：端口就是实例的端口，照常记下，不提示。
  const reuse = async (found) => ({ ...found, ...(await finishLaunch(dep, stateDir, found.port, { recordBefore: null })) });
  for (;;) {
    // 1. 复用检查（不取锁）。
    const found = await settleReusable(dep, stateDir, await probeReusable(dep, stateDir, runDir, explicitPort, expected));
    if (found !== null) return reuse(found);
    // 总预算在复用检查之后再判：一次被推迟的发布仍有机会先复用别人的成功实例。
    if (dep.now() - overallStart > OVERALL_LAUNCH_BUDGET_MS) throw controlError("launch_failed");
    if (dep.now() < retryNotBefore) {
      await dep.sleep(DASHBOARD_LOCK_POLL_MS);
      continue; // 回到起点：再做一次复用检查 + 总预算检查，直到旧子进程必然已退出
    }

    // 2. 启动锁（原子建锁；等待；内容核对的过期接管）。
    const generation = randomBytes(8).toString("hex");
    // 修正一 #5：锁的期限要覆盖等候选、核对、发布的全程。每次成功建锁都记下这一代的
    // 截止，拉起与发布复核都用它——不再在 spawn 时另起一个更晚的期限。
    let lockDeadline = 0;
    const acquireLock = async () => {
      const until = dep.now() + DASHBOARD_LAUNCH_DEADLINE_MS;
      const result = await dep.createLock(stateDir, generation, until);
      if (result.ok === true) lockDeadline = until;
      return result;
    };
    let acquired = await acquireLock();
    let lockRotated = false;
    while (!acquired.ok) {
      if (dep.now() - overallStart > OVERALL_LAUNCH_BUDGET_MS) throw controlError("launch_failed");
      const existing = acquired.lock; // {generation, deadline} | null（消失/任何不符合闭集形状的坏锁）
      if (existing === null) {
        // 坏锁（含 `{}`、`[1]`、多一个键……）：只接管坏锁——expectedGeneration 传 null，
        // 形状合法的锁（哪怕刚被别人换上）一个字节都不动。再重新竞争。
        await dep.takeOverStale(stateDir, null);
        await dep.sleep(DASHBOARD_LOCK_POLL_MS);
        acquired = await acquireLock();
        continue;
      }
      // 有界等待：至多到持有者的截止时间；其间反复复用检查（等到了就复用）。期限晚于
      // "现在 + 一代拉起的期限"的锁（时钟回拨前签下的）按已过期处理，不等。
      while (!lockExpired(existing, dep.now()) && dep.now() - overallStart <= LOCK_WAIT_TOTAL_MS) {
        await dep.sleep(DASHBOARD_LOCK_POLL_MS);
        const probe = await probeReusable(dep, stateDir, runDir, explicitPort, expected);
        const found = await settleReusable(dep, stateDir, probe);
        if (found !== null) return reuse(found);
        const current = await dep.readLock(stateDir);
        if (current === null || current.generation !== existing.generation) {
          lockRotated = true; // 锁被接管/消失：回到竞争起点，绝不拿旧代际去接管
          break;
        }
      }
      if (lockRotated) {
        lockRotated = false;
        acquired = await acquireLock();
        continue;
      }
      if (dep.now() - overallStart > LOCK_WAIT_TOTAL_MS) throw controlError("lock_wait_failed");
      // 锁已过期：过期接管——内容核对的移除原语，成功的那一个接管，失败者回等待。
      await dep.takeOverStale(stateDir, existing.generation);
      await dep.sleep(DASHBOARD_LOCK_POLL_MS);
      acquired = await acquireLock();
    }

    // 拿到锁之后到离开这一轮（发布成功、失败、放弃）之前都在 try 里：不管怎么离开，
    // 都按自己的代际删掉自己的锁（别人换上的锁不动）——锁不常驻，系统时间回拨也就不会
    // 留下一个落在"未来"的死锁。
    try {
      // 3. 锁内第二次复用检查（拿到锁之前别人可能已发布）。
      const lockProbe = await probeReusable(dep, stateDir, runDir, explicitPort, expected);
      const inLock = await settleReusable(dep, stateDir, lockProbe);
      if (inLock !== null) return reuse(inLock);

      // 3b. 清理不属于当前实例、也不属于自己这一代的残余文件（启动器已离开时失败路径留下的
      //     result-<g>.json、原子写失败留下的 *.tmp-*/*.rm-*/launch.lock.new-*）。尽力而为、
      //     有条数上限；不递归、不碰 instance.log、last-port.json 与旧的 codes\。
      try {
        await dep.sweepLeftovers(stateDir, { keepGenerations: [generation, lockProbe.recordGeneration ?? null] });
      } catch {
        // 清不了不影响拉起
      }

      // 4. 端口：在**锁内**读发布记录（显式 --port 也读）；没给端口就优先上次端口。
      const recordBefore = await dep.readLastPortRecord(stateDir);
      let spawnPort = spawnPortOverride;
      if (spawnPort === undefined) spawnPort = recordBefore !== null ? recordBefore.port : 0;

      // 5. 一个截止时间贯穿等候选、核对与发布：就是这一代锁的截止（修正一 #5）。
      // spawn 前复核：仍在期限之内、并且锁仍是自己这一代；任一不满足就不拉起——
      // 回到等待与复用检查（这个启动器会按锁的期限自然退出，绝不在过期后还起进程）。
      const deadline = lockDeadline;
      const lockNow = await dep.readLock(stateDir);
      if (dep.now() >= deadline || lockNow === null || lockNow.generation !== generation) {
        await dep.sleep(DASHBOARD_LOCK_POLL_MS);
        continue;
      }
      const spawned = await dep.spawnServe({ runDir, stateRoot, generation, port: spawnPort, deadline, localOnly: expectedBindHost === "127.0.0.1", lanHost: expectedLanHost });
      if (spawned.ok !== true) {
        // 路径含 `"` 是配置错误（固定失败码），不是建进程故障。
        if (spawned.reason === "path_quote") throw controlError("path_quote");
        throw controlError("wmi_create_failed");
      }

      let deferred = false;
      let retryPort = false; // 241：优先端口 EADDRINUSE → 这一代收工，回到起点用随机端口再试
      while (dep.now() < deadline) {
        const candidate = await dep.readCandidate(stateDir, generation);
        if (candidate !== null) {
          const identity = await dep.probeIdentity(candidate.pid, candidate.processCreatedAt);
          const owners = await dep.listenerPids(candidate.port, { bindHost: expectedBindHost });
          const health = await dep.health(candidate.port);
          if (identity !== "same" || owners === null || !owners.includes(candidate.pid)
            || health === null || health.ok !== true || health.nonce !== candidate.nonce) {
            throw controlError("candidate_mismatch");
          }
          // 发布前复核（修正一 #5、修正二 #5）：先读锁（仍是自己这一代），再看时间——
          // 读锁之后才看钟，离这一代的截止至少还要剩"子进程一个轮询周期 + 1 秒"：子进程
          // 在截止时再读一次记录、没看到发布就退出，余量不够就把一个正在退出的实例发布出去了。
          const lock = await dep.readLock(stateDir);
          const stillMine = lock !== null && lock.generation === generation;
          const remainingMs = deadline - dep.now();
          if (!stillMine || remainingMs < DASHBOARD_PUBLISH_MARGIN_MS) {
            deferred = true; // 不发布：这个子进程没被发布，会在截止后自己退出
            break;
          }
          // LAN 批：发布前交叉核对候选的监听口径——候选必须是这次请求的模式（显式
          // --lan-host 也要逐字节一致），不一致拒不发布（走失败收口，绝不混拼两套事实）。
          if (candidate.bindHost !== expectedBindHost
            || (expectedLanHost !== undefined && candidate.lanHost !== expectedLanHost)) {
            throw controlError("candidate_mismatch");
          }
          await dep.publishInstance(stateDir, {
            protocol: DASHBOARD_PROTOCOL_VERSION,
            runDir,
            pid: candidate.pid,
            processCreatedAt: candidate.processCreatedAt,
            port: candidate.port,
            nonce: candidate.nonce,
            generation,
            build: candidate.build, // 修正一 #11：记录实际服务的子进程报告的 build
            bindHost: candidate.bindHost, // 候选实测的监听事实（已与请求口径核对一致）
            lanHost: candidate.lanHost, // serve 子进程报的局域网地址（显式 --lan-host 或自动选址）
          });
          // 候选已经消费完：删掉它（只动这一代的精确名字；删不掉无害，实例退出时也会清）。
          try {
            await dep.removeCandidate(stateDir, generation);
          } catch {
            // 同上
          }
          const buildNote = compareDashboardBuild(candidate.build, await dep.buildSnapshot());
          return {
            outcome: "launched",
            port: candidate.port,
            bindHost: candidate.bindHost,
            lanHost: candidate.lanHost,
            ...(await finishLaunch(dep, stateDir, candidate.port, { recordBefore })),
            buildNote,
          };
        }
        const result = await dep.readResult(stateDir, generation);
        if (result !== null) {
          await dep.removeResult(stateDir, generation); // 修正一 #5：读到 result，读后即清
          // 8：没给 --port 时，记住的端口（一个具体端口）监听失败——EADDRINUSE、EACCES/系统保留
          // 端口范围、别的 listen 错误——都退回随机端口重试。其他失败（资源缺失、读不出身份……）
          // 不换端口。
          if ((result.reason === "port_in_use" || result.reason === "listen_failed")
            && port === undefined && Number.isInteger(spawnPort) && spawnPort > 0) {
            spawnPortOverride = 0;
            retryNotBefore = 0;
            retryPort = true;
            break; // 离开这一代的轮询；finally 释放这一代的锁，再回到起点重试
          }
          // 显式 --port（或本来就随机仍监听失败）：照旧报错，但固定文案里给出 --port 0 的出口。
          if (port !== undefined && port !== 0 && (result.reason === "port_in_use" || result.reason === "listen_failed")) {
            throw controlError(result.reason === "port_in_use" ? "port_in_use" : "listen_failed");
          }
          // 4：其他失败一律按原因如实上报（首次启动 / --port 0 的随机端口也不例外），
          // 不能吞成笼统的"启动失败"。
          throw controlError(RESULT_TO_ERROR[result.reason] ?? "launch_failed");
        }
        await dep.sleep(DASHBOARD_CHILD_POLL_MS);
      }
      if (retryPort) continue;
      if (deferred) {
        retryNotBefore = deadline + DASHBOARD_INSTANCE_POLL_MS + DASHBOARD_STOP_BUDGET_MS;
        continue; // 回到起点（先等旧子进程退出，期间照常复用检查）
      }
      throw controlError("launch_timeout");
    } finally {
      try {
        await dep.releaseLock(stateDir, generation);
      } catch {
        // 删不掉：到期后按过期接管；这里不改变本次结局
      }
    }
  }
}
/** 复用检查 reason → status 的中文短语（闭集）。 */
export const STATUS_CHECK_TEXTS = Object.freeze({
  "record-unreadable": "实例记录读不出",
  identity: "进程创建时间对不上",
  protocol: "协议版本不兼容",
  "record-shape": "实例记录形状不对",
  "run-dir": "运行目录对不上",
  mode: "监听模式与请求不一致",
  "port-probe": "端口监听查询失败",
  health: "健康检查无响应",
  nonce: "健康口令（nonce）对不上",
});

/**
 * 看板实例状态（只读；与复用检查同一口径，逐项报告——修正一 #12）。
 *
 * @returns {Promise<{present: false}|{present: true, pid: number|null, port: number|null,
 *   startedAt: number|null, protocol: number|null, bindHost: string|null, lanHost: string|null,
 *   build: "same"|"different"|"unknown", health: "ok"|"unresponsive"|"incompatible"|"mismatch",
 *   failedCheck: string|null, runDir: string|null}>}
 */
export async function dashboardStatus({ runDir, stateRoot, io }) {
  const dep = { ...defaultControlIo(), ...io };
  const stateDir = stateDirFor(runDir, stateRoot);
  // 状态目录从未建立过：没有实例，也没什么可核对/可读的（如实说“没有”）。
  if (await dep.stateDirPresent(stateDir) !== true) return { present: false };
  const verified = await dep.verifyStateDir(stateRoot, stateDir);
  if (verified.ok !== true) throw controlError("state_dir_rejected");
  // status 不带监听口径去比（它如实报告现状）；mode_mismatch 只在 launch/restart 里发生。
  const probe = await probeReusable(dep, stateDir, runDir, undefined);
  if (probe.kind === "none") return { present: false };
  const read = await dep.readInstanceEx(stateDir);
  const raw = read.status === "present" ? read.raw : null;
  const base = {
    present: true,
    pid: Number.isInteger(raw?.pid) && raw.pid > 0 ? raw.pid : null,
    port: Number.isInteger(raw?.port) && raw.port > 0 ? raw.port : null,
    // 记录里的是身份值（Linux 上是启动节拍），显示前换成时刻。
    startedAt: typeof raw?.processCreatedAt === "number" ? dep.startedAtMs(raw.processCreatedAt) : null,
    protocol: Number.isInteger(raw?.protocol) ? raw.protocol : null,
    runDir: typeof raw?.runDir === "string" ? raw.runDir : null,
    // LAN 批：监听事实（不是凭据；status 绝不打印口令）。
    bindHost: raw !== null && (raw.bindHost === "127.0.0.1" || raw.bindHost === "0.0.0.0") ? raw.bindHost : null,
    lanHost: raw !== null && typeof raw.lanHost === "string" && isValidLanIpv4(raw.lanHost) ? raw.lanHost : null,
    failedCheck: probe.reason ?? null,
    health: probe.kind === "ok"
      ? "ok"
      : probe.kind === "protocol_incompatible"
        ? "incompatible"
        : probe.kind === "mode_mismatch" ? "mismatch" : "unresponsive",
    build: probe.kind === "ok"
      ? compareDashboardBuild(probe.instance.build, await dep.buildSnapshot())
      : "unknown",
  };
  return base;
}

/**
 * 停掉本运行目录的看板实例。先核对状态目录（不过不写停机请求）；只有旧 pid 确实
 * 不在或创建时间对不上才算没有实例/已退出；记录消失、pid 还活着就继续等到超时
 * （修正一 #9）。超时如实报告；不强杀、不删记录——清理一律由实例按代际自己做。
 *
 * @returns {Promise<{outcome: "stopped"|"no_instance"|"timeout"}>}
 */
export async function dashboardStop({ runDir, stateRoot, io }) {
  const dep = { ...defaultControlIo(), ...io };
  const stateDir = stateDirFor(runDir, stateRoot);
  // 状态目录从未建立过：没有实例可停，也不该往不存在的目录写停机请求。
  if (await dep.stateDirPresent(stateDir) !== true) return { outcome: "no_instance" };
  const verified = await dep.verifyStateDir(stateRoot, stateDir);
  if (verified.ok !== true) throw controlError("state_dir_rejected");
  const read = await dep.readInstanceEx(stateDir);
  if (read.status === "error") throw controlError("instance_unresponsive");
  if (read.status === "absent") return { outcome: "no_instance" };
  const raw = read.raw;
  const pid = raw !== null && Number.isInteger(raw.pid) && raw.pid > 0 ? raw.pid : null;
  const createdAt = raw !== null && typeof raw.processCreatedAt === "number" && Number.isFinite(raw.processCreatedAt)
    ? raw.processCreatedAt
    : null;
  if (pid === null || createdAt === null) return { outcome: "no_instance" }; // 坏文件：没有可停的实例
  // 先判活：死记录（pid 不在或创建时间对不上）= 没有可停的实例，不论记录形状好坏。
  const before = await dep.probeIdentity(pid, createdAt);
  if (before === "gone") return { outcome: "no_instance" };
  if (before !== "same") throw controlError("instance_unresponsive");
  // 活进程但记录形状不对：停机请求要 nonce/代际，写不出——如实报"实例无响应"并带出 pid，
  // 不写停机请求、不强杀，也不把它说成"没有实例"（那样 restart 会绕回同一个错误）。
  // LAN 批修正：协议 v3（8 键、无 bindHost/lanHost）的**活**旧实例是合法的升级迁移
  // 出口——`wao dashboard` 已提示 restart，restart 的 stop 阶段必须停得掉它。记录
  // 是严格 v3 形状且运行目录一致时，按旧记录自己的代际/nonce 照常写停机请求；
  // 其余形状不对的记录照旧拒绝。
  let inst = read.record !== null && read.record.runDir === runDir ? read.record : null;
  if (inst === null && isValidLegacyV3Instance(raw) && raw.runDir === runDir) {
    inst = { generation: raw.generation, nonce: raw.nonce };
  }
  if (inst === null || typeof inst.generation !== "string" || typeof inst.nonce !== "string") {
    throw unresponsiveWithPid(pid);
  }
  await dep.writeStopRequest(stateDir, inst.generation, inst.nonce);
  const deadline = dep.now() + DASHBOARD_STOP_WAIT_MS;
  for (;;) {
    const identity = await dep.probeIdentity(pid, createdAt);
    if (identity === "gone") return { outcome: "stopped" }; // 只有进程确实不在才 stopped
    if (dep.now() >= deadline) return { outcome: "timeout" };
    await dep.sleep(DASHBOARD_LOCK_POLL_MS);
  }
}

/**
 * restart：先 stop，确认旧代退出才拉起；stop 失败就中止，不另起。
 *
 * @returns {Promise<{outcome: "reused"|"launched", port: number, bindHost: "127.0.0.1"|"0.0.0.0",
 *   lanHost: string|null, portChanged: boolean, buildNote: string}>}
 */
export async function dashboardRestart({ runDir, stateRoot, port, localOnly, lanHost, io }) {
  // LAN 批：监听口径与端口范围先过校验，再去 stop——矛盾/越界参数绝不误停运行中实例。
  if (port !== undefined && (!Number.isInteger(port) || port < 0 || port > 65535 || (port !== 0 && port < 1024))) {
    throw new RangeError("--port must be 0 or an integer in 1024..65535");
  }
  const mode = resolveListenMode({ localOnly, lanHost });
  const stopped = await dashboardStop({ runDir, stateRoot, io });
  if (stopped.outcome === "timeout") {
    throw controlError("stop_failed");
  }
  return launchDashboard({
    runDir, stateRoot, port, io,
    localOnly: mode.expectedBindHost === "127.0.0.1",
    ...(mode.expectedLanHost !== undefined ? { lanHost: mode.expectedLanHost } : {}),
  });
}

// ── 缺省 io：真实文件/进程与端口查询/进程创建/fetch ─────────────────────────

/** src/cli.js 的绝对路径（serve 子进程的入口；从本模块位置推导，两种安装形态都对）。 */
function defaultCliJsPath() {
  return join(dirname(fileURLToPath(import.meta.url)), "..", "cli.js");
}

// 看板实例沿用启动者的环境，但去掉宿主会话变量（CLAUDE* / ANTHROPIC*）：实例常驻，不该
// 一直带着某一次会话的身份和端点。只留 Claude Code 的长期 OAuth token——看板读 claude
// 车道额度只认它，而非 Windows 上没有"用户级环境变量"可以回落。
function serveEnv(env) {
  return Object.fromEntries(Object.entries(env).filter(
    ([name]) => name === CLAUDE_OAUTH_TOKEN_ENV || !/^(?:CLAUDE|ANTHROPIC)/i.test(name),
  ));
}

// 非 Windows：独立的后台进程，结构化参数、不经 shell；见到 spawn 事件才算起来了。
function spawnDetached(spawnFn, args, cwd) {
  return new Promise((done) => {
    const failed = (error) => done({ ok: false, detail: error?.code ?? "spawn_failed" });
    try {
      const child = spawnFn(process.execPath, args, {
        cwd, env: serveEnv(process.env), detached: true, stdio: "ignore",
      });
      child.once("error", failed);
      child.once("spawn", () => {
        child.unref();
        done({ ok: true, pid: child.pid });
      });
    } catch (error) {
      failed(error);
    }
  });
}

/**
 * 真实的缺省依赖件。node/CLI/runDir/stateRoot/generation/deadline 全部作为实参显式
 * 传给 serve 子进程，工作目录为安装根（src/ 的上一级）。Windows 经 WMI 创建：子进程
 * 不继承调用方环境（就是用户默认环境），路径值加引号，含 `"` 由 buildServeCommandLine
 * 拒绝；其它系统直接起进程，环境见 serveEnv。
 */
export function defaultControlIo(overrides = {}) {
  const cliJs = defaultCliJsPath();
  // 安装根 = src/ 的上一级（从 cli.js 的位置推）；serve 子进程的工作目录就是它。
  const installRoot = resolve(dirname(cliJs), "..");
  const useWmi = resolveLaunchMode({ platform: overrides.platform, envValue: null }) === "wmi";
  // 测试缝：进程创建层可注入（验证命令行与工作目录，不真起进程）。
  const wmiBroker = typeof overrides.wmiBroker === "function" ? overrides.wmiBroker : defaultWmiSpawnBroker;
  const spawnFn = typeof overrides.spawnFn === "function" ? overrides.spawnFn : spawn;
  return {
    now: Date.now,
    // 这里的定时器必须保持引用：启动器等锁/等候选时事件循环里只剩这一个等待，
    // unref 会让进程带着未完成的等待直接退出（静默"成功"——E2E 实测抓到过）。
    sleep: (ms) => new Promise((r) => { setTimeout(r, ms); }),
    ensureStateDir: ensureDashboardStateDir,
    verifyStateDir: verifyDashboardStateDir,
    readInstanceEx: readInstanceRecordEx,
    publishInstance: publishInstanceRecord,
    readCandidate: readCandidateRecord,
    readResult: readResultRecord,
    removeResult: removeResultRecord,
    createLock: createLaunchLock,
    readLock: readLaunchLock,
    takeOverStale: takeOverStaleLock,
    releaseLock: removeLaunchLockIfGeneration,
    sweepLeftovers: sweepStateDirLeftovers,
    removeCandidate: removeCandidateRecord,
    writeStopRequest,
    stateDirPresent,
    probeIdentity: probeProcessIdentity,
    listenerPids: listenerPidsOfPort,
    startedAtMs: (marker) => startMarkerToMs(marker, { platform: overrides.platform }),
    async health(port) {
      try {
        const response = await fetch(`http://127.0.0.1:${port}/health`, {
          signal: AbortSignal.timeout(DASHBOARD_HEALTH_TIMEOUT_MS),
          headers: { accept: "application/json" },
        });
        if (!response.ok) return null;
        const body = await response.json();
        if (body === null || typeof body !== "object" || body.status !== "ok" || typeof body.nonce !== "string") return null;
        return { ok: true, nonce: body.nonce };
      } catch {
        return null;
      }
    },
    async spawnServe({ runDir, stateRoot, generation, port, deadline, localOnly, lanHost }) {
      const input = { cliJsPath: cliJs, runDir, stateRoot, generation, port, deadline, localOnly, lanHost };
      if (!useWmi) return spawnDetached(spawnFn, serveArgs(input), installRoot);
      const built = buildServeCommandLine({ nodePath: process.execPath, ...input });
      if (built.ok !== true) return { ok: false, reason: built.reason }; // path_quote：配置错误，固定失败码
      const created = await wmiBroker({
        commandLine: built.commandLine,
        cwd: installRoot,
        timeoutMs: Math.max(1, deadline - Date.now()),
      });
      return created.ok === true ? { ok: true, pid: created.pid } : { ok: false, detail: created.detail };
    },
    /**
     * LAN 批：本机免密读实例的连接信息（局域网地址/备选网卡/口令）。只打 127.0.0.1
     * （socket 级真本机核验会拒绝别的路径）；读不到（没在跑/旧实例）给 null。lanHost
     * 允许 null（双开但当前机器没有可用的局域网 IPv4——命令层据此给"未检测到"提示，
     * 口令照发）。返回带 enabled: true（命令层按它判定"读到了"）。二维码批：把
     * /api/lan 顺带签发的一次性票据（10 分钟 TTL）与到期时刻透传给命令层——它只
     * 编码进终端二维码，绝不进明文 URL；旧实例没有这两个字段时如实给 null。
     */
    async lanInfo(port) {
      if (!Number.isInteger(port) || port <= 0) return null;
      try {
        const response = await fetch(`http://127.0.0.1:${port}/api/lan`, {
          signal: AbortSignal.timeout(DASHBOARD_HEALTH_TIMEOUT_MS),
          headers: { accept: "application/json" },
        });
        if (!response.ok) return null;
        const body = await response.json();
        if (body === null || typeof body !== "object") return null;
        if (body.enabled !== true) return null;
        if (typeof body.passcode !== "string" || (body.lanHost !== null && typeof body.lanHost !== "string") || !Array.isArray(body.candidates)) return null;
        const candidates = body.candidates
          .filter((entry) => entry !== null && typeof entry === "object" && typeof entry.address === "string")
          .map((entry) => ({ address: entry.address, ...(typeof entry.iface === "string" ? { iface: entry.iface } : {}), ...(typeof entry.kind === "string" ? { kind: entry.kind } : {}) }));
        return {
          enabled: true,
          lanHost: body.lanHost,
          passcode: body.passcode,
          candidates,
          ticket: typeof body.ticket === "string" ? body.ticket : null,
          expiresAt: typeof body.expiresAt === "number" ? body.expiresAt : null,
        };
      } catch {
        return null;
      }
    },
    async readLastPortRecord(stateDir) {
      return readLastPortRecord(stateDir);
    },
    async writeLastPortRecord(stateDir, record) {
      return writeLastPortRecord(stateDir, record);
    },
    async buildSnapshot() {
      return buildSnapshotFromFacts(readServerBuildFacts());
    },
    ...overrides,
  };
}
