// src/backends/processActivity.js
//
// 停滞门取证用的两项本机读数（决定 0067，Owner 2026-10-12："没有任何生命体征才由
// 控制面收口；输出交付物、进程活跃度/变化都算生命体征"）：
//
//   1. 进程树活跃度：某个宿主进程的**后代进程**在一段时间窗内有没有在干活——
//      CPU 时间有没有涨、I/O 字节有没有涨、有没有进程新生或退出。
//   2. 工作树变化：运行的工作目录里，已改动/未跟踪文件的集合与其 mtime、大小
//      在窗内有没有变。
//
// 真实转录普查：109 次经 app-server 驱动的运行里 12 次被停滞门收掉，其中 7 次死时
// 有工具调用在途（`npm test`、等后台任务输出等）——那段时间模型不出 token、快照
// 不长 part，还在动的只有工具的子进程和它写出的文件。
//
// 进程项只看后代、不看宿主进程自身：控制面每拍都在经 stdio 向宿主进程要快照，
// 宿主进程自己的 I/O 计数因此恒涨，不能作证。长时间在跑的东西（shell 命令、测试、
// 构建、后台任务）都是它的子孙。
//
// 诚实边界：
//   - Linux / macOS 的读数来自 platform/processInfo.js（macOS 没有 I/O，记 0）；
//     父进程退出后子进程被系统收养，断链的后代同样看不到。下面几条说 Windows。
//   - 父子关系取自 Win32_Process.ParentProcessId。父进程退出后子进程仍带着旧父
//     pid：祖先链断了的活跃后代看不到；旧父 pid 被系统复用时树的归属可能错判
//     ——未做创建时间校验。两次取样之间出生又退出的短命进程也看不到。
//     （2026-11-09 实测，第 94 批：zcode 跑 `#!/usr/bin/env bash` 脚本——npm/npx
//     皆此形状——时，bash fork 的子进程 exec env、env 再 exec bash 后自己退出
//     （几毫秒），新 bash 的父 pid 指向已退出进程，整条链挂不上树；MSYS 的 ps
//     表也补不上这一跳。第 90 批的 `npm run test:one` 复现：约 4 分钟里每个
//     30s 窗都被判"无体征"，测试子进程其实一直在耗 CPU。zcode 停滞门自此另有
//     作业证词补这一跳——决定 0121，attach 见 src/backends/processJob.js、取样
//     见本文件 snapshotRunProcesses；其余消费方（进程式后端的静默期取样器）仍
//     只有走树。）
//   - 后代读数是全体求和：与任务无关的插件进程持续耗 CPU / I/O、反复崩溃重启
//     的 helper，都会被读成"有活动"。
//   - 取不到分两种：不适用（不认识的系统、pid 非法）返回 null——调用方当作
//     "没有这项证词"，不当作"有活动"；快照命令失败、超时或结果里找不到宿主进程（它
//     明明在跑）则抛错——那是瞬时故障，调用方应重取，不该据此下结论。
//   - 工作树项只看 git 认得的已改动/未跟踪文件（被 .gitignore 排除的写入看不
//     到）；非 git 目录或 git 不可用时返回 null。
//   - 阈值来自 2026-10-12 的一次真机探针（读数见决定 0067），不是长期统计。
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { PS_SYSTEM_MODULES, readProcessTable } from "../platform/processInfo.js";

// 降频满载的机器上 PowerShell 起进程本身可超 10s。
const SNAPSHOT_TIMEOUT_MS = 30_000;

// 每行：pid,ppid,CPU 时间(100ns),I/O 字节(读+写+其他)
const SNAPSHOT_COMMAND = "Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,KernelModeTime,UserModeTime,ReadTransferCount,WriteTransferCount,OtherTransferCount | "
  + "ForEach-Object { '{0},{1},{2},{3}' -f $_.ProcessId,$_.ParentProcessId,($_.KernelModeTime+$_.UserModeTime),($_.ReadTransferCount+$_.WriteTransferCount+$_.OtherTransferCount) }";

/** 解析快照文本 → Map<pid, {ppid, cpu100ns, ioBytes}>（纯函数；坏行跳过）。 */
export function parseProcessTable(text) {
  const table = new Map();
  for (const line of String(text ?? "").split(/\r?\n/)) {
    const cells = line.trim().split(",");
    if (cells.length !== 4) continue;
    const [pid, ppid, cpu100ns, ioBytes] = cells.map(Number);
    if (![pid, ppid, cpu100ns, ioBytes].every((n) => Number.isFinite(n) && n >= 0)) continue;
    table.set(pid, { ppid, cpu100ns, ioBytes });
  }
  return table;
}

/**
 * 某宿主进程的全部后代（不含宿主自身）的逐进程读数。
 * @returns {Map<number, {cpu100ns: number, ioBytes: number}>|null} 宿主不在表里 → null
 */
export function descendantsOf(table, rootPid) {
  if (!table.has(rootPid)) return null;
  const children = new Map();
  for (const [pid, row] of table) {
    if (pid === row.ppid) continue;
    if (!children.has(row.ppid)) children.set(row.ppid, []);
    children.get(row.ppid).push(pid);
  }
  const found = new Map();
  const queue = [...(children.get(rootPid) ?? [])];
  while (queue.length > 0) {
    const pid = queue.shift();
    if (pid === rootPid || found.has(pid)) continue;
    const row = table.get(pid);
    found.set(pid, { cpu100ns: row.cpu100ns, ioBytes: row.ioBytes });
    queue.push(...(children.get(pid) ?? []));
  }
  return found;
}

function runFile(file, args) {
  return new Promise((resolve, reject) => {
    execFile(file, args, {
      windowsHide: true,
      timeout: SNAPSHOT_TIMEOUT_MS,
      maxBuffer: 16 * 1024 * 1024,
    }, (error, stdout) => (error ? reject(error) : resolve(stdout)));
  });
}

function defaultRun(command) {
  const shell = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  return runFile(shell, ["-NoProfile", "-NonInteractive", "-Command", PS_SYSTEM_MODULES + command]);
}

/**
 * 取一次某宿主进程后代的快照。Windows 走 PowerShell（run），Linux / macOS 走
 * platform/processInfo.js。
 * @returns {Promise<Map<number, {cpu100ns: number, ioBytes: number}>|null>} 不适用 → null
 * @throws 快照命令失败/超时，或结果里找不到宿主进程（瞬时故障，可重取）
 */
export async function snapshotDescendants(rootPid, { run = defaultRun, platform = process.platform, io } = {}) {
  if (!Number.isInteger(rootPid) || rootPid <= 0) return null;
  const table = platform === "win32"
    ? parseProcessTable(await run(SNAPSHOT_COMMAND))
    : await readProcessTable({ platform, io });
  if (table === null) return null;
  const found = descendantsOf(table, rootPid);
  if (found === null) throw new Error("host process not found in the process table");
  return found;
}

// ── 作业取样（决定 0121，只观测；MSYS env 式断链的补证通道） ─────────────────
//
// snapshotRunProcesses 在**同一次** PowerShell 里先输出现有的进程表行，再在有
// jobName 时按名打开作业（attach 见 src/backends/processJob.js）并
// QueryInformationJobObject 查累计读数，多输出一行
// `job,<cpu100ns>,<ioBytes>,<totalProcesses>,<activeProcesses>`；打不开或查询
// 失败输出 `job,unavailable,<Win32 错误号>`。
//
// 结构体偏移 = JOBOBJECT_BASIC_AND_IO_ACCOUNTING_INFORMATION 的 x64 布局
// （2026-11-09 本机实测探针：该类缓冲区恰收 96 字节；BasicInfo 48 字节——含
// ThisPeriodTotalUserTime/ThisPeriodTotalKernelTime 两个 8 字节字段——其中
// TotalUserTime@0、TotalKernelTime@8、TotalProcesses@36、ActiveProcesses@40；
// IoInfo 自 48 起，三项 TransferCount（读/写/其他）在 72/80/88。探测时作业
// 查询类的枚举值在本机内核上为 8——9 号类是另一个 144 字节、几乎全零的结构，
// 不要按记忆改回 9）。

// OpenJobObjectW 只要 JOB_OBJECT_QUERY(0x4)；查询类 8、缓冲 96 字节（见上）。
// 作业段（Add-Type 与查询）整体包 try/catch——编译或查询硬失败时输出固定码
// （13 = ERROR_INVALID_DATA，作为"作业段自身意外失败"的固定哨兵），进程表行
// 照常输出、命令照常成功退出：两段互不拖累（第 94 批续修，会审结论）。
function buildJobQueryCommand(jobName) {
  const source = "using System; using System.Runtime.InteropServices; "
    + "public static class WaoRunJob { "
    + "[DllImport(\"kernel32.dll\", SetLastError=true, CharSet=CharSet.Unicode)] public static extern IntPtr OpenJobObjectW(uint dwDesiredAccess, bool bInheritHandle, string lpName); "
    + "[DllImport(\"kernel32.dll\", SetLastError=true)] public static extern bool QueryInformationJobObject(IntPtr hJob, int JobObjectInformationClass, byte[] lpJobObjectInformation, int cbJobObjectInformationLength, IntPtr lpReturnLength); }";
  return "try {\n"
    + "Add-Type -TypeDefinition '" + source + "'\n"
    + `$name = '${jobName}'\n`
    + "$job = [WaoRunJob]::OpenJobObjectW(4, $false, $name)\n"
    + "if ($job -eq [IntPtr]::Zero) {\n"
    + "  'job,unavailable,' + [Runtime.InteropServices.Marshal]::GetLastWin32Error()\n"
    + "} else {\n"
    + "  $buf = New-Object byte[] 96\n"
    + "  if (-not [WaoRunJob]::QueryInformationJobObject($job, 8, $buf, 96, [IntPtr]::Zero)) {\n"
    + "    'job,unavailable,' + [Runtime.InteropServices.Marshal]::GetLastWin32Error()\n"
    + "  } else {\n"
    + "    'job,' + ([BitConverter]::ToUInt64($buf, 0) + [BitConverter]::ToUInt64($buf, 8)) + ',' "
    + "+ ([BitConverter]::ToUInt64($buf, 72) + [BitConverter]::ToUInt64($buf, 80) + [BitConverter]::ToUInt64($buf, 88)) + ',' "
    + "+ [BitConverter]::ToUInt32($buf, 36) + ',' + [BitConverter]::ToUInt32($buf, 40)\n"
    + "  }\n"
    + "}\n"
    + "} catch {\n"
    + "  'job,unavailable,13'\n"
    + "}";
}

/**
 * 解析输出里的 `job,` 行（纯函数；进程表行由 parseProcessTable 自行跳过——
 * job 行的列数不是 4）。正常 → { job, jobNote: null }；unavailable → 带原因；
 * 坏行 / 缺行同理（job: null，绝不虚构读数）。数值上限 2^64：> 2^53 后损失
 * 低位精度，对阈值比对（增量级）无影响。
 */
export function parseJobSnapshotLine(text) {
  for (const line of String(text ?? "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("job,")) continue;
    const cells = trimmed.split(",");
    if (cells.length === 5 && cells.slice(1).every((n) => /^\d+$/.test(n))) {
      return {
        job: { cpu100ns: Number(cells[1]), ioBytes: Number(cells[2]), totalProcesses: Number(cells[3]), activeProcesses: Number(cells[4]) },
        jobNote: null,
      };
    }
    if (cells.length === 3 && cells[1] === "unavailable" && /^\d+$/.test(cells[2])) {
      return { job: null, jobNote: `job query unavailable (win32 error ${Number(cells[2])})` };
    }
    return { job: null, jobNote: "malformed job line" };
  }
  return { job: null, jobNote: "job line missing" };
}

/**
 * 进程表 + 作业读数的合并快照（zcode 停滞门在有作业名时用它替代
 * snapshotDescendants 的单调用；snapshotDescendants 本身签名与返回不变——
 * 进程式后端的静默期取样器还在用）。
 * @param {number} rootPid — 宿主进程（走树根 + 作业 CPU/I/O 的扣除基准）
 * @param {object} [opts]
 * @param {string} [opts.jobName] — 缺席 = 没这项证词（job: null, jobNote: null）；
 *   在场但不符合生成格式（^Local\wao-job-…）= 不查作业、按不可用处理
 *   （jobNote: "invalid job name"），进程表照常
 * @returns {Promise<{tree: Map<number,{cpu100ns:number,ioBytes:number}>, host:{cpu100ns:number,ioBytes:number}|null, job:{cpu100ns:number,ioBytes:number,totalProcesses:number,activeProcesses:number}|null, jobNote:string|null}|null>}
 *   不适用（不认识的系统 / pid 非法）→ null；作业读数只有 Windows 有
 * @throws 快照命令失败/超时，或结果里找不到宿主进程（瞬时故障，可重取）
 */
// 作业名先按生成格式校验（attachProcessJob 产出的形状）；不符不查作业、按不可
// 用处理——这也是把名字嵌进 PowerShell 单引号串前的注入防线。
const JOB_NAME_PATTERN = /^Local\\wao-job-\d+-[0-9a-f]{32}$/;

export async function snapshotRunProcesses(rootPid, { jobName, run = defaultRun, platform = process.platform, io } = {}) {
  if (!Number.isInteger(rootPid) || rootPid <= 0) return null;
  // 作业对象只有 Windows 有；其它系统照"没有这项证词"处理。
  const windows = platform === "win32";
  const useJob = windows && typeof jobName === "string" && jobName.length > 0;
  const validName = useJob && JOB_NAME_PATTERN.test(jobName);
  const text = windows
    ? await run(validName ? `${SNAPSHOT_COMMAND}; ${buildJobQueryCommand(jobName)}` : SNAPSHOT_COMMAND)
    : "";
  const table = windows ? parseProcessTable(text) : await readProcessTable({ platform, io });
  if (table === null) return null;
  // 缺席 = 没这项证词（jobNote: null）；在场但格式不符 = 不查作业、按不可用处理。
  const { job, jobNote } = !useJob
    ? { job: null, jobNote: null }
    : (validName ? parseJobSnapshotLine(text) : { job: null, jobNote: "invalid job name" });
  const tree = descendantsOf(table, rootPid);
  if (tree === null) throw new Error("host process not found in the process table");
  const hostRow = table.get(rootPid);
  return { tree, host: { cpu100ns: hostRow.cpu100ns, ioBytes: hostRow.ioBytes }, job, jobNote };
}

// 活跃判据（任一成立即算有活动）。探针里空闲后代 CPU 0-2.5 ms/s、I/O 4.2-8.7 KB/s，
// 忙循环 CPU ≈990 ms/s——阈值取在空闲读数的数倍之上。
export const PROCESS_ACTIVE_CPU_MS_PER_S = 20;
export const PROCESS_ACTIVE_IO_BYTES_PER_S = 65536;

/**
 * 两次快照之间后代进程的活动量。同一 pid 的累计读数回退 = 该 pid 已换了进程
 * （原进程退出、pid 被复用）——计一次退出加一次新生。
 * @returns {{active: boolean, cpuMs: number, ioBytes: number, born: number, exited: number, windowMs: number}}
 */
export function describeProcessActivity(before, after, windowMs) {
  let cpu100ns = 0;
  let ioBytes = 0;
  let born = 0;
  let exited = 0;
  for (const [pid, row] of after) {
    const prior = before.get(pid);
    const replaced = prior !== undefined && (row.cpu100ns < prior.cpu100ns || row.ioBytes < prior.ioBytes);
    if (prior === undefined || replaced) born += 1;
    if (replaced) exited += 1;
    const base = prior === undefined || replaced ? { cpu100ns: 0, ioBytes: 0 } : prior;
    cpu100ns += row.cpu100ns - base.cpu100ns;
    ioBytes += row.ioBytes - base.ioBytes;
  }
  for (const pid of before.keys()) if (!after.has(pid)) exited += 1;
  const cpuMs = cpu100ns / 10_000;
  const seconds = Math.max(windowMs, 1) / 1000;
  const active = born + exited > 0
    || cpuMs / seconds >= PROCESS_ACTIVE_CPU_MS_PER_S
    || ioBytes / seconds >= PROCESS_ACTIVE_IO_BYTES_PER_S;
  return { active, cpuMs: Math.round(cpuMs), ioBytes, born, exited, windowMs: Math.round(windowMs) };
}

/**
 * 两次快照之间作业证词的活动量（决定 0121）。before/after 各取
 * snapshotRunProcesses 的 { host, job, jobNote }。宿主自身的 CPU/I/O 从作业累计
 * 里扣除（控制面每拍经 stdio 轮询宿主，其自身计数恒涨，不能作证）；差值为负
 * 钳为 0。任一累计计数（CPU/I/O/TotalProcesses）回退 = 作业被重建或读数不可信
 * ——证词**不可用**（不当"无活动"）。判据与走树同阈值：cpu/窗秒 ≥
 * PROCESS_ACTIVE_CPU_MS_PER_S、io/窗秒 ≥ PROCESS_ACTIVE_IO_BYTES_PER_S、
 * born > 0（TotalProcesses 是累计值，只活几毫秒的进程也计入）或
 * ActiveProcesses 变化（两个方向都是活动）。
 * @returns {{available:true, active:boolean, cpuMs:number, ioBytes:number, born:number, windowMs:number, activeChanged:boolean, totalProcesses:[number,number]}
 *   | {available:false, note:string}}
 */
export function describeProcessJobActivity(before, after, windowMs) {
  if (before?.job == null || after?.job == null) {
    return { available: false, note: after?.jobNote ?? before?.jobNote ?? "job query unavailable" };
  }
  if (before.host == null || after.host == null) {
    return { available: false, note: "host row missing" };
  }
  const base = before.job;
  const now = after.job;
  if (now.cpu100ns < base.cpu100ns || now.ioBytes < base.ioBytes || now.totalProcesses < base.totalProcesses) {
    return { available: false, note: "counters regressed" };
  }
  const hostCpu = Math.max(0, after.host.cpu100ns - before.host.cpu100ns);
  const hostIo = Math.max(0, after.host.ioBytes - before.host.ioBytes);
  const cpu100ns = Math.max(0, (now.cpu100ns - base.cpu100ns) - hostCpu);
  const ioBytes = Math.max(0, (now.ioBytes - base.ioBytes) - hostIo);
  const born = now.totalProcesses - base.totalProcesses;
  const activeChanged = now.activeProcesses !== base.activeProcesses;
  const cpuMs = cpu100ns / 10_000;
  const seconds = Math.max(windowMs, 1) / 1000;
  const active = born > 0 || activeChanged
    || cpuMs / seconds >= PROCESS_ACTIVE_CPU_MS_PER_S
    || ioBytes / seconds >= PROCESS_ACTIVE_IO_BYTES_PER_S;
  return {
    available: true,
    active,
    cpuMs: Math.round(cpuMs),
    ioBytes,
    born,
    windowMs: Math.round(windowMs),
    activeChanged,
    totalProcesses: [base.totalProcesses, now.totalProcesses],
  };
}

// 逐文件取 mtime/大小的上限：超出部分只以文件名清单参与指纹。
const WORKING_TREE_STAT_LIMIT = 5000;

function defaultListChanged(cwd) {
  return runFile("git", ["-C", cwd, "ls-files", "-m", "-o", "--exclude-standard", "-z"]);
}

/**
 * 工作树变化指纹：已改动 + 未跟踪（未被忽略）文件的清单，连同各自的 mtime 与
 * 大小。两次指纹不同 = 窗内有文件被写、新建或删除。
 * @returns {Promise<string|null>} 非 git 目录 / git 不可用 → null（没有这项证词）
 */
export async function fingerprintWorkingTree(cwd, { listChanged = defaultListChanged, statFile = stat } = {}) {
  if (typeof cwd !== "string" || cwd.length === 0) return null;
  let listing;
  try {
    listing = String(await listChanged(cwd));
  } catch {
    return null;
  }
  const hash = createHash("sha256").update(listing);
  for (const rel of listing.split("\0").filter(Boolean).slice(0, WORKING_TREE_STAT_LIMIT)) {
    try {
      const info = await statFile(join(cwd, rel));
      hash.update(`${rel}\0${info.mtimeMs}\0${info.size}\0`);
    } catch {
      hash.update(`${rel}\0gone\0`);
    }
  }
  return hash.digest("hex");
}

// ── 静默期取样器（决定 0070）────────────────────────────────────────────────
//
// 只供观察：进程式后端没有"等不到进展"的收口门，但长工具调用 / 长思考期间转录
// 是空的，Lead 下钻看不到"进程在干活"。转录静默满 quietMs 之后取一次基线（后代
// 进程快照 + 工作树指纹），windowMs 后再取一次比对，读到体征就返回对应的
// runtime status；然后从头再等 quietMs。任何一步取不到都只是这一轮不出事实——
// 取样器绝不影响运行的去留。
export const QUIET_SAMPLE_AFTER_MS = 5 * 60_000;
export const QUIET_SAMPLE_WINDOW_MS = 30_000;

/**
 * @param {object} opts
 * @param {number} opts.rootPid — worker 运行时进程（只看它的后代）
 * @param {string} opts.cwd — worker 的工作目录
 * @param {(pid: number) => Promise<Map|null>} opts.processProbe — 不适用返回 null，失败可抛
 * @param {(cwd: string) => Promise<string|null>} opts.deliverableProbe — 不适用返回 null
 * @param {() => number} opts.now — 单调钟（ms）
 * @returns {{ noteEvent(): void, nextWakeMs(): number, poll(): Promise<string[]> }}
 */
export function createQuietSampler({
  rootPid, cwd, processProbe, deliverableProbe, now,
  quietMs = QUIET_SAMPLE_AFTER_MS, windowMs = QUIET_SAMPLE_WINDOW_MS,
}) {
  let quietSince = now();
  let baseline = null;
  const probe = async (fn, arg) => {
    try { return await fn(arg); } catch { return null; }
  };
  return {
    // worker 落了事件：静默重新起算，丢掉取到一半的基线。
    noteEvent() {
      quietSince = now();
      baseline = null;
    },
    // 距下一次需要醒来还有多久。
    nextWakeMs() {
      const due = baseline === null ? quietSince + quietMs : baseline.at + windowMs;
      return Math.max(0, due - now());
    },
    // 到点才取样；返回这次读到的体征（闭集 runtime status，常为空数组）。
    async poll() {
      if (baseline === null) {
        if (now() - quietSince < quietMs) return [];
        const tree = await probe(processProbe, rootPid);
        const files = await probe(deliverableProbe, cwd);
        if (tree === null && files === null) {
          quietSince = now();
          return [];
        }
        baseline = { at: now(), tree, files };
        return [];
      }
      if (now() - baseline.at < windowMs) return [];
      const signs = [];
      if (baseline.tree !== null) {
        const tree = await probe(processProbe, rootPid);
        if (tree !== null && describeProcessActivity(baseline.tree, tree, now() - baseline.at).active) {
          signs.push("process_active");
        }
      }
      if (baseline.files !== null) {
        const files = await probe(deliverableProbe, cwd);
        if (files !== null && files !== baseline.files) signs.push("files_changed");
      }
      baseline = null;
      quietSince = now();
      return signs;
    },
  };
}
