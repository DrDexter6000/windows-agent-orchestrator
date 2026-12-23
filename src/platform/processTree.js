// 结束进程树，各系统一个入口。shared 层：只依赖 node 内建模块和同层文件。
//
// 调用方写进转录的 taskkillCalled / taskkillExitCode / taskkill_error 在各系统上
// 都表示"结束进程树的动作"，不改名（已有记录和读者）。
import { execFile, spawn, spawnSync } from "node:child_process";
import { linuxProcesses } from "./processInfo.js";

// taskkill 对"没有这个进程"给的退出码。
const TARGET_GONE_EXIT_CODE = 128;
const MAX_KILL_ROUNDS = 3;

// The pids to SIGKILL for rootPid's tree, leaves first, from `pid ppid pgid`
// lines (readProcessGroupTable; the pgid column is optional). selfPid, its
// ancestors and pid 1 are never listed, nor reached through. A root that leads
// its process group (its pgid is its pid, or it has already left the table)
// also takes the group's members, which is how children adopted after their
// parent exited are still found — unless selfPid or one of its ancestors is in
// that group. knownPids are walked from as well.
export function processTreeTargets(psOutput, rootPid, selfPid, knownPids = []) {
  const parents = new Map();
  const groups = new Map();
  const children = new Map();
  for (const line of String(psOutput).split("\n")) {
    const [pid, ppid, pgid, ...rest] = line.trim().split(/\s+/).map(Number);
    if (!Number.isInteger(pid) || !Number.isInteger(ppid) || rest.length > 0) continue;
    parents.set(pid, ppid);
    if (Number.isInteger(pgid)) groups.set(pid, pgid);
    children.set(ppid, [...(children.get(ppid) ?? []), pid]);
  }
  const spared = new Set([0, 1]);
  for (let pid = selfPid; pid !== undefined && !spared.has(pid); pid = parents.get(pid)) spared.add(pid);
  if (spared.has(rootPid)) return [];
  const tree = new Set([rootPid, ...knownPids.filter((pid) => !spared.has(pid))]);
  // Never by a group this process or an ancestor is in, nor by one the root does not lead.
  const shared = [...spared].some((pid) => pid > 1 && groups.get(pid) === rootPid);
  const leads = !shared && (!parents.has(rootPid) || groups.get(rootPid) === rootPid);
  if (leads) {
    const members = new Set([...groups].filter(([pid, pgid]) => pgid === rootPid && !spared.has(pid)).map(([pid]) => pid));
    // Members whose parent is outside the group start the walk; the rest follow
    // their parents, so that children still come before parents below.
    for (const pid of members) if (!members.has(parents.get(pid))) tree.add(pid);
  }
  for (const pid of tree) { // a Set iterates what is added meanwhile: breadth first
    for (const child of children.get(pid) ?? []) if (!spared.has(child)) tree.add(child);
  }
  return [...tree].reverse();
}

/**
 * 进程表，每行 `pid ppid pgid`。Linux 读 /proc（精简镜像里没有 ps），其它系统用
 * ps。读不到（一行也没有也算：本进程自己总该在表里）→ null。
 */
export function readProcessGroupTable({ platform = process.platform, io, spawnSyncFn = spawnSync } = {}) {
  try {
    if (platform === "linux") {
      return linuxProcesses(io).map(({ pid, ppid, pgrp }) => `${pid} ${ppid} ${pgrp}\n`).join("") || null;
    }
    const result = spawnSyncFn("ps", ["-axo", "pid=,ppid=,pgid="], {
      encoding: "utf8", timeout: 5000, maxBuffer: 16 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"],
    });
    return (result.status === 0 && String(result.stdout)) || null;
  } catch {
    return null;
  }
}

// SIGKILL the tree, then look again for descendants that appeared meanwhile.
// ownChild: the root must be a child of selfPid — a table naming another parent
// means the pid is not (or no longer) the process to end. An unreadable table
// tells neither the descendants (exitCode null) nor which pids are ancestors of
// selfPid, so only an ownChild root is still signalled then.
function killPosixTree(rootPid, {
  platform, io, spawnSyncFn, listTable = () => readProcessGroupTable({ platform, io, spawnSyncFn }),
  kill = process.kill.bind(process), selfPid = process.pid, ownChild = false,
} = {}) {
  const signalled = new Set();
  let rootGone = false;
  let failed = false;
  const signal = (pid) => {
    signalled.add(pid);
    try {
      kill(pid, "SIGKILL");
    } catch (error) {
      if (error?.code !== "ESRCH") failed = true;
      else if (pid === rootPid) rootGone = true;
    }
  };
  for (let round = 0; round < MAX_KILL_ROUNDS; round += 1) {
    let table = null;
    try { table = listTable(); } catch { /* as an unreadable table */ }
    if (table === null) {
      failed = true;
      if (ownChild && round === 0) processTreeTargets("", rootPid, selfPid).forEach(signal);
      break;
    }
    if (ownChild && round === 0) {
      const parent = new RegExp(`^\\s*${rootPid}\\s+(\\d+)`, "m").exec(table)?.[1];
      if (parent !== undefined && Number(parent) !== selfPid) break;
    }
    const fresh = processTreeTargets(table, rootPid, selfPid, [...signalled]).filter((pid) => !signalled.has(pid));
    if (fresh.length === 0) break;
    fresh.forEach(signal);
  }
  if (signalled.size === 0 && !failed) return { called: false, exitCode: null };
  return { called: true, exitCode: failed ? null : rootGone ? TARGET_GONE_EXIT_CODE : 0 };
}

/**
 * 同步结束进程树。目标是本进程起的直接子进程时传 ownChild: true（非 Windows 上
 * 进程表读不到时仍结束它；Windows 不看这一项）。
 * @returns {{called:boolean, exitCode:number|null}} exitCode：0 = 已结束；非零 =
 *   目标已不在；null = 动作本身出错，或进程表读不到、整棵树结束没结束不知道。
 */
export function killProcessTree(pid, {
  platform = process.platform, spawnOptions = { windowsHide: true, stdio: "pipe" }, pidFlag = "/pid", ...posix
} = {}) {
  if (!Number.isInteger(pid) || pid <= 0) return { called: false, exitCode: null };
  if (platform !== "win32") return killPosixTree(pid, { ...posix, platform });
  try {
    const result = spawnSync("taskkill", [pidFlag, String(pid), "/T", "/F"], spawnOptions);
    return { called: true, exitCode: result.status };
  } catch {
    return { called: true, exitCode: null };
  }
}

/**
 * 等结果的异步版。Windows 跑一遍 taskkill；其它系统当场发完信号。注入的
 * execFileFn 在任何系统上都代替 taskkill。
 * @returns {Promise<{ok:boolean}>}
 */
export function killProcessTreeAndWait(pid, {
  execFileFn = null, platform = process.platform, timeoutMs = 15_000, ...posix
} = {}) {
  if (execFileFn === null && platform !== "win32") {
    return Promise.resolve({ ok: killPosixTree(pid, { ...posix, platform }).exitCode === 0 });
  }
  return new Promise((resolve) => {
    (execFileFn ?? execFile)(
      "taskkill", ["/PID", String(pid), "/T", "/F"],
      { timeout: timeoutMs, windowsHide: true },
      (error) => resolve(error ? { ok: false } : { ok: true }),
    );
  });
}

/**
 * 发出去就不等，只用于结束自己起的直接子进程。Windows：起 taskkill 并交回它的
 * 子进程对象，起不起得来由调用方处理；其它系统当场发完信号，返回 null。注入的
 * spawnFn 在任何系统上都代替 taskkill。
 */
export function startKillProcessTree(pid, {
  spawnFn = null, platform = process.platform, spawnOptions = { windowsHide: true, stdio: "ignore" }, ...posix
} = {}) {
  if (spawnFn === null && platform !== "win32") {
    if (Number.isInteger(pid) && pid > 0) killPosixTree(pid, { ...posix, platform, ownChild: true });
    return null;
  }
  return (spawnFn ?? spawn)("taskkill", ["/pid", String(pid), "/T", "/F"], spawnOptions);
}
