// 查进程，各系统一个入口。shared 层：只依赖 node 内建模块。
//
// Linux 直接读 /proc（不起子进程），macOS 用 ps（固定 LC_ALL=C）和 lsof，Windows 用
// 命令行工具。读 /proc 时进程随时会消失：单个进程读不到就跳过。
import { execFile } from "node:child_process";
import { readFileSync, readdirSync, readlinkSync } from "node:fs";
import { basename } from "node:path";

const NODE_IO = { readFile: readFileSync, readdir: readdirSync, readlink: readlinkSync };
// Linux 的启动节拍与 CPU 节拍按每秒 100 算。
const LINUX_TICKS_PER_SECOND = 100;
const QUERY_TIMEOUT_MS = 10_000;

/**
 * 用到 cmdlet 的 Windows PowerShell 命令，最前面放这句：只从系统自带的模块里找。不写，
 * 环境变量不全时（MCP 宿主常只传十来个）PowerShell 会把机器上装的模块全扫一遍：
 * 264 个模块的机器上，一次查询从 0.5 秒变成 22 秒，超过这里的时限。
 */
export const PS_SYSTEM_MODULES = "$env:PSModulePath=$PSHOME+'\\Modules';";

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

function runPs(args, execFileFn, timeoutMs = QUERY_TIMEOUT_MS, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    (execFileFn ?? execFile)(
      "ps", args,
      { env: { ...process.env, LC_ALL: "C", ...extraEnv }, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 },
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
          `${PS_SYSTEM_MODULES}(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime().ToString('o')`,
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
 * 认"是不是同一个进程"用的值：同一进程一生不变，可用严格相等比对；读不到 → null。
 * Linux 给开机以来的启动节拍（换成时刻要加 btime，而 btime 会随系统对时跳动），
 * macOS 给 ps lstart 的时刻（epoch ms）。Windows 那份在 dashboardWinFacts.js。
 */
export async function readProcessStartMarker(pid, { platform = process.platform, execFileFn, io = NODE_IO } = {}) {
  try {
    if (platform === "linux") return parseProcStat(io.readFile(`/proc/${pid}/stat`, "utf8"))?.startTicks ?? null;
    if (platform !== "darwin") return null;
    // lstart 按本地时区打印：固定成 UTC，解析出来才不随调用方的环境变。
    const text = await runPs(["-o", "lstart=", "-p", String(pid)], execFileFn, QUERY_TIMEOUT_MS, { TZ: "UTC" });
    const parsed = Date.parse(`${text.trim()} GMT`);
    return Number.isFinite(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** readProcessStartMarker 的值 → 启动时刻（epoch ms），只供显示；Linux 读不到 btime → NaN。 */
export function startMarkerToMs(marker, { platform = process.platform, io = NODE_IO } = {}) {
  if (platform !== "linux") return marker;
  const boot = readOrNull(() => linuxBootSeconds(io));
  return boot === null ? Number.NaN : linuxStartMs(boot, marker);
}

// /proc/net/tcp：本地地址是 "<IP>:<端口>" 的十六进制（127.0.0.1 写作 0100007F，
// 0.0.0.0 写作 00000000），状态 0A = 监听，第 10 列是 socket 的 inode。
const LINUX_LISTEN_HEX = Object.freeze({ "127.0.0.1": "0100007F", "0.0.0.0": "00000000" });
// 监听探针只认这两个绑定地址；别的值一律 null（查不出，fail-closed）。
export const LISTENER_BIND_HOSTS = Object.freeze(["127.0.0.1", "0.0.0.0"]);

function linuxListenerPids(port, io, bindHost = "127.0.0.1") {
  const local = `${LINUX_LISTEN_HEX[bindHost]}:${port.toString(16).toUpperCase().padStart(4, "0")}`;
  const sockets = new Set();
  for (const line of String(io.readFile("/proc/net/tcp", "utf8")).split("\n")) {
    const fields = line.trim().split(/\s+/);
    if (fields[1] === local && fields[3] === "0A") sockets.add(`socket:[${fields[9]}]`);
  }
  if (sockets.size === 0) return [];
  const owners = [];
  for (const entry of io.readdir("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    const fds = readOrNull(() => io.readdir(`/proc/${entry}/fd`)) ?? []; // 别人的进程读不了
    if (fds.some((fd) => sockets.has(readOrNull(() => io.readlink(`/proc/${entry}/fd/${fd}`))))) {
      owners.push(Number(entry));
    }
  }
  return owners.length > 0 ? owners : null;
}

// lsof 查无结果：退出码 1、两路输出都空。其它失败读作"查不出"。
// -Fpn 字段输出：p<pid> 起一段，随后每个 socket 一行 n<地址>:<端口>。-i4TCP 严格限定
// IPv4 TCP——纯 IPv6 通配监听（[::]:port）不会混进来被误报成 IPv4 的 0.0.0.0。
// 地址命中绑定口径（0.0.0.0 → "*:<port>" 或 "0.0.0.0:<port>"；127.0.0.1 → "127.0.0.1:<port>"）
// 才收这个 pid。正常退出且解析到了有效的 p/n 行、但没有任何行命中目标 bindHost →
// []（确定无人在此口径监听）；只在报错或输出完全为空/无法解析时返回 null（查不出）。
function lsofListenerPids(port, execFileFn, bindHost = "127.0.0.1") {
  return new Promise((resolve) => {
    execFileFn(
      "/usr/sbin/lsof", ["-nP", `-i4TCP:${port}`, "-sTCP:LISTEN", "-Fpn"],
      { timeout: QUERY_TIMEOUT_MS },
      (error, stdout, stderr) => {
        if (error) {
          const nothing = error.code === 1 && !String(stdout ?? "").trim() && !String(stderr ?? "").trim();
          resolve(nothing ? [] : null);
          return;
        }
        const matched = [];
        let sawAddress = false;
        let current = null;
        for (const line of String(stdout ?? "").split("\n")) {
          if (/^p\d+$/.test(line)) {
            current = Number(line.slice(1));
            continue;
          }
          if (current === null || !line.startsWith("n")) continue;
          const addr = line.slice(1);
          if (addr.length > 0) sawAddress = true;
          const name = /(?:^|:)(?:\*|0\.0\.0\.0|127\.0\.0\.1):(\d+)$/.exec(addr);
          if (name === null || Number(name[1]) !== port) continue;
          const host = name[0].slice(0, -name[1].length - 1);
          const hit = bindHost === "0.0.0.0" ? host === "*" || host === "0.0.0.0" : host === "127.0.0.1";
          if (hit && !matched.includes(current)) matched.push(current);
        }
        resolve(sawAddress ? matched : null); // 至少解析出一条地址记录才允许报零匹配（[]）；不完整输出保留 null
      },
    );
  });
}

/**
 * Linux / macOS 上监听 <bindHost>:<port> 的 pid（Linux 只认 127.0.0.1 与 0.0.0.0 两个
 * 绑定口径）：没人监听 → []；有人监听但找不到持有者，读不了，或 bindHost 不是
 * 127.0.0.1 / 0.0.0.0、或端口不在 1..65535 → null。Windows 那份在 dashboardWinFacts.js。
 *
 * @param {number} port
 * @param {{platform?: string, bindHost?: "127.0.0.1"|"0.0.0.0", execFileFn?: Function, io?: object}} [opts]
 */
export async function readListenerPids(port, { platform = process.platform, bindHost = "127.0.0.1", execFileFn, io = NODE_IO } = {}) {
  try {
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null; // 平台层也校验端口（调用方各有各的入口）
    if (bindHost !== "127.0.0.1" && bindHost !== "0.0.0.0") return null;
    if (platform === "linux") return linuxListenerPids(port, io, bindHost);
    if (platform === "darwin") return await lsofListenerPids(port, execFileFn ?? execFile, bindHost);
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
    if (platform === "linux") {
      let name = io.readFile(`/proc/${pid}/comm`, "utf8").trim();
      // 新版 Node 给主线程起的占位名，不是程序名：改认可执行文件（同 linuxCommandList）。
      if (name === "MainThread") {
        const exe = readOrNull(() => io.readlink(`/proc/${pid}/exe`));
        if (exe) name = basename(exe.replace(/ \(deleted\)$/, ""));
      }
      return name.toLowerCase() || null;
    }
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
        ["-NoProfile", "-Command", `${PS_SYSTEM_MODULES}@(Get-CimInstance Win32_Process -Filter 'ParentProcessId=${Number(pid)}').Count`],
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
