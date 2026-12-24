// 查进程，各系统一个入口。shared 层：只依赖 node 内建模块。
//
// Linux 直接读 /proc（不起子进程），macOS 用 ps（固定 LC_ALL=C），Windows 用
// 命令行工具。读 /proc 时进程随时会消失：单个进程读不到就跳过。
import { execFile } from "node:child_process";
import { readFileSync, readdirSync, readlinkSync } from "node:fs";
import { basename } from "node:path";

const NODE_IO = { readFile: readFileSync, readdir: readdirSync, readlink: readlinkSync };
// Linux 的启动节拍与 CPU 节拍按每秒 100 算。
const LINUX_TICKS_PER_SECOND = 100;
const QUERY_TIMEOUT_MS = 10_000;

/**
 * /proc/<pid>/stat → 要用的几项；坏行 → null。进程名里可以有空格和括号，字段从
 * 最后一个 ")" 之后数。
 */
export function parseProcStat(text) {
  const raw = String(text ?? "");
  const open = raw.indexOf("(");
  const close = raw.lastIndexOf(")");
  if (open < 0 || close < open) return null;
  const rest = raw.slice(close + 1).trim().split(/\s+/);
  const [ppid, pgrp, utime, stime, startTicks] = [1, 2, 11, 12, 19].map((index) => Number(rest[index]));
  if (![ppid, pgrp, utime, stime, startTicks].every(Number.isFinite)) return null;
  return { name: raw.slice(open + 1, close), state: rest[0], ppid, pgrp, cpuTicks: utime + stime, startTicks };
}

/** ps 的 etime / time（`[[dd-]hh:]mm:ss[.cc]`）→ 秒；认不出 → null。 */
export function parsePsSeconds(text) {
  const match = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)$/.exec(String(text ?? "").trim());
  if (!match) return null;
  const [, days = 0, hours = 0, minutes, seconds] = match;
  return ((Number(days) * 24 + Number(hours)) * 60 + Number(minutes)) * 60 + Number(seconds);
}

/** `ps -axo pid=,ppid=,time=` → 行表；macOS 没有 I/O 读数，记 0。 */
export function parsePsTimeTable(text) {
  const table = new Map();
  for (const line of String(text ?? "").split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s*$/.exec(line);
    const seconds = match ? parsePsSeconds(match[3]) : null;
    if (seconds === null) continue;
    table.set(Number(match[1]), { ppid: Number(match[2]), cpu100ns: Math.round(seconds * 10_000_000), ioBytes: 0 });
  }
  return table;
}

/** `ps -axo pid=,ucomm=` 与 `ps -axwwo pid=,ppid=,etime=,stat=,command=` → 进程清单。 */
export function parsePsCommandList(nameText, commandText, now) {
  const names = new Map();
  for (const line of String(nameText).split("\n")) {
    const match = /^\s*(\d+)\s+(.*?)\s*$/.exec(line);
    if (match) names.set(Number(match[1]), match[2]);
  }
  const rows = [];
  for (const line of String(commandText).split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\S+)(?:\s+(.*?))?\s*$/.exec(line);
    if (!match) continue;
    const [, pid, ppid, etime, stat, command = ""] = match;
    if (stat.startsWith("Z")) continue; // 已退出、等回收
    const seconds = parsePsSeconds(etime);
    rows.push({
      pid: Number(pid),
      ppid: Number(ppid),
      name: names.get(Number(pid)) || basename(command.split(" ")[0]),
      // ps 读不到参数时只给 "(名字)"。
      commandLine: command === "" || /^\(.*\)$/.test(command) ? null : command,
      startedAtMs: seconds === null ? null : now - seconds * 1000,
    });
  }
  return rows;
}

function readOrNull(read) {
  try { return read(); } catch { return null; }
}

/**
 * Linux 全部进程的 stat（同步读 /proc）；已退出、等回收的不算（Windows 的进程表
 * 里也没有它们）。processTree.js 取进程组也用这一份。/proc 读不到则抛。
 */
export function linuxProcesses(io = NODE_IO) {
  const found = [];
  for (const entry of io.readdir("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    const stat = parseProcStat(readOrNull(() => io.readFile(`/proc/${entry}/stat`, "utf8")));
    if (stat && stat.state !== "Z") found.push({ pid: Number(entry), ...stat });
  }
  return found;
}

function linuxBootSeconds(io) {
  const match = /^btime (\d+)$/m.exec(io.readFile("/proc/stat", "utf8"));
  return match ? Number(match[1]) : null;
}

const linuxStartMs = (bootSeconds, startTicks) => (bootSeconds + startTicks / LINUX_TICKS_PER_SECOND) * 1000;

// /proc/<pid>/io 的 rchar+wchar；读不到记 0。
function linuxIoBytes(io, pid) {
  const text = readOrNull(() => io.readFile(`/proc/${pid}/io`, "utf8")) ?? "";
  let total = 0;
  for (const match of String(text).matchAll(/^(?:rchar|wchar): (\d+)$/gm)) total += Number(match[1]);
  return total;
}

function linuxCommandList(io) {
  const boot = linuxBootSeconds(io);
  const rows = [];
  for (const { pid, ppid, name, startTicks } of linuxProcesses(io)) {
    let text = null; // 读取被拒绝时保持 null
    try {
      text = io.readFile(`/proc/${pid}/cmdline`, "utf8");
    } catch (error) {
      if (error?.code === "ENOENT" || error?.code === "ESRCH") continue; // 刚退出
    }
    const argv = String(text ?? "").split("\0").filter(Boolean);
    const exe = readOrNull(() => io.readlink(`/proc/${pid}/exe`));
    const path = exe?.replace(/ \(deleted\)$/, "") ?? argv[0];
    rows.push({
      pid,
      ppid,
      // stat 里的名字进程自己能改（新版 Node 会写成 "MainThread"），先认可执行文件；
      // 两个路径都没有时：命令行读到空串的是内核线程，用 stat 名；被拒绝的不可信。
      name: path !== undefined ? basename(path) : text === null ? null : name,
      commandLine: argv.length > 0 ? argv.join(" ") : null,
      startedAtMs: boot === null ? null : linuxStartMs(boot, startTicks),
    });
  }
  return rows;
}

function runPs(args, execFileFn, timeoutMs = QUERY_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    (execFileFn ?? execFile)(
      "ps", args,
      { env: { ...process.env, LC_ALL: "C" }, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 },
      (error, stdout) => (error ? reject(error) : resolve(String(stdout ?? ""))),
    );
  });
}

function windowsStartTimeMs(pid, execFileFn) {
  return new Promise((resolve) => {
    try {
      execFileFn(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime().ToString('o')`,
        ],
        { timeout: QUERY_TIMEOUT_MS, windowsHide: true },
        (err, stdout) => {
          if (err) {
            resolve(null);
            return;
          }
          const parsed = Date.parse(String(stdout ?? "").trim());
          resolve(Number.isFinite(parsed) ? parsed : null);
        },
      );
    } catch {
      resolve(null);
    }
  });
}

/**
 * 进程启动时间（epoch ms）；任何一步读不到 → null。
 * @param {number} pid
 */
export async function readProcessStartTimeMs(pid, { platform = process.platform, execFileFn, io = NODE_IO } = {}) {
  try {
    if (platform === "win32") return await windowsStartTimeMs(pid, execFileFn ?? execFile);
    if (platform === "linux") {
      const stat = parseProcStat(io.readFile(`/proc/${pid}/stat`, "utf8"));
      const boot = linuxBootSeconds(io);
      return stat && boot !== null ? linuxStartMs(boot, stat.startTicks) : null;
    }
    if (platform === "darwin") {
      const seconds = parsePsSeconds(await runPs(["-o", "etime=", "-p", String(pid)], execFileFn));
      return seconds === null ? null : Date.now() - seconds * 1000;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Linux / macOS 的全部进程读数 Map<pid, {ppid, cpu100ns, ioBytes}>。其它系统
 * → null（Windows 的进程表由 processActivity 自己查）；整张表读不到则抛。
 */
export async function readProcessTable({ platform = process.platform, execFileFn, timeoutMs, io = NODE_IO } = {}) {
  if (platform === "darwin") {
    return parsePsTimeTable(await runPs(["-axo", "pid=,ppid=,time="], execFileFn, timeoutMs));
  }
  if (platform !== "linux") return null;
  const table = new Map();
  for (const { pid, ppid, cpuTicks } of linuxProcesses(io)) {
    const cpu100ns = cpuTicks * (10_000_000 / LINUX_TICKS_PER_SECOND);
    table.set(pid, { ppid, cpu100ns, ioBytes: linuxIoBytes(io, pid) });
  }
  return table;
}

/**
 * 带命令行的进程清单 [{pid, ppid, name, commandLine, startedAtMs}]，读不到命令行
 * 的为 null，名字也不可信的（只在 Linux）name 为 null；整张表读不到则抛。
 * Windows → null（不是 Promise）：那边的扫描在 PowerShell 内匹配（runSettle），
 * 命令行原文不出那个进程。
 */
export function listProcessCommandLines({ platform = process.platform, execFileFn, io = NODE_IO } = {}) {
  if (platform === "win32") return null;
  return (async () => {
    if (platform === "linux") return linuxCommandList(io);
    if (platform !== "darwin") throw new Error(`no process listing for ${platform}`);
    // 先查命令行、再查名字：两次之间新生的进程就不会缺名字。
    const commands = await runPs(["-axwwo", "pid=,ppid=,etime=,stat=,command="], execFileFn);
    const names = await runPs(["-axo", "pid=,ucomm="], execFileFn);
    return parsePsCommandList(names, commands, Date.now());
  })();
}

/** pid 的程序名（小写）；查不到 → null。Windows 上不存在的 pid 得到 tasklist 的提示行。 */
export async function readProcessName(pid, { platform = process.platform, execFileFn, io = NODE_IO } = {}) {
  if (platform === "win32") {
    return new Promise((resolve) => {
      (execFileFn ?? execFile)(
        "tasklist", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"],
        { timeout: QUERY_TIMEOUT_MS, windowsHide: true },
        (err, stdout) => resolve(err ? null : String(stdout ?? "").split(",")[0].replace(/"/g, "").toLowerCase()),
      );
    });
  }
  try {
    if (platform === "linux") return io.readFile(`/proc/${pid}/comm`, "utf8").trim().toLowerCase() || null;
    if (platform !== "darwin") return null;
    return (await runPs(["-o", "ucomm=", "-p", String(pid)], execFileFn)).trim().toLowerCase() || null;
  } catch {
    return null;
  }
}

/** pid 的直接子进程数；查不到 → -1。 */
export async function countChildProcesses(pid, {
  platform = process.platform, execFileFn, timeoutMs = QUERY_TIMEOUT_MS, io = NODE_IO,
} = {}) {
  if (platform === "win32") {
    return new Promise((resolve) => {
      (execFileFn ?? execFile)(
        "powershell",
        ["-NoProfile", "-Command", `@(Get-CimInstance Win32_Process -Filter 'ParentProcessId=${Number(pid)}').Count`],
        { timeout: timeoutMs, windowsHide: true },
        (error, stdout) => {
          if (error) resolve(-1);
          else {
            const n = Number.parseInt(String(stdout).trim(), 10);
            resolve(Number.isFinite(n) ? n : -1);
          }
        },
      );
    });
  }
  const isChild = (row) => row.ppid === Number(pid);
  try {
    // Linux 直接数 stat：不必为每个进程读 io。
    if (platform === "linux") return linuxProcesses(io).filter(isChild).length;
    const table = await readProcessTable({ platform, execFileFn, timeoutMs, io });
    return table === null ? -1 : [...table.values()].filter(isChild).length;
  } catch {
    return -1;
  }
}
