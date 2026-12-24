// src/commands/dashboard.js
//
// 第 145b 批（决定 0131 第 2 条）：顶层 `wao dashboard` —— Owner 看板的常驻实例
// 启动器与运维出口。
//
// 第 272 批（Owner 12-12 决定）：看板**没有口令**。链接是 http://127.0.0.1:<port>/v2/：
// 本机任何浏览器（从没打开过、没有任何存储）直接打开就看到数据；可以存书签。
// 端口优先沿用上次的（书签才稳定）；端口真的变了就提示一句"端口变了，请用新地址"。
//
//   wao dashboard [--cwd DIR] [--port N] [--run-dir DIR] [--no-open]
//     找本运行目录已在跑的实例（协议/pid+创建时间/端口归属/health+nonce/runDir 全对
//     才复用）；没有或确定已失效就拉起（dashboardControl 的状态机）。没给 --port 时
//     优先绑上次发布的端口；它监听失败就退回随机端口。无论复用还是拉起，都把
//     http://127.0.0.1:<port>/v2/ 交给浏览器；--no-open 或打开失败时把 URL 打印到终端一次
//     （只进 stdout，不进实例日志）。命令随即退出——实例常驻，属于这个运行目录。
//   wao dashboard serve …   内部入口：实例进程本身（dashboardServe.js）
//   wao dashboard status    pid/端口/启动时间/协议/build（相同|不同|无法确认）/健康
//   wao dashboard stop      写停机请求，等实例自己退出；超时如实报错，不强杀不删记录；活进程配
//                           形状不对的记录（写不出停机请求）如实报"pid N 的看板实例无响应，请先关掉它"
//   wao dashboard restart   先 stop，确认旧代退出才拉起；stop 失败就中止
//
// --cwd 不再决定打开哪一页：打开的网址不带项目筛选（第 236b 批），选项仍被接受、被忽略，
// 旧脚本照常能跑。常驻实例本身与 --cwd 无关。
//
// 已知局限（一句话一条）：
//   - 145b 之前的前台实例没有 instance.json，新代码发现不了也停不了它，要手动关闭。
//   - 同一台电脑上的其他账户与沙箱程序能读看板（Owner 已接受）。
//
// The opener is shell-free by construction: the URL is passed as ONE structured argv
// element to a real executable (Windows: rundll32 url.dll,FileProtocolHandler; macOS:
// open; elsewhere: xdg-open) — no shell builtin, no shell string, no URL interpolation.

import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { spawn } from "node:child_process";

import { parseOptions } from "./shared.js";
import { linesError } from "../safeText.js";
import { dashboardServeCommand } from "./dashboardServe.js";
import {
  launchDashboard,
  dashboardStatus,
  dashboardStop,
  dashboardRestart,
  defaultControlIo,
  dashboardControlErrorText,
  STATUS_CHECK_TEXTS,
} from "../application/dashboardControl.js";
import {
  normalizeRunDir,
  defaultDashboardStateRoot,
} from "../application/dashboardPaths.js";

/**
 * Production default-browser opener: `rundll32 url.dll,FileProtocolHandler` on
 * Windows, `open` on macOS, `xdg-open` elsewhere, always with structured argv —
 * NO shell, NO cmd.exe, and the URL is never interpolated into a shell string (it
 * travels as a single argv element).
 *
 * Lifecycle (M12-8F risk correction): the child is spawned detached with ignored
 * stdio and a hidden console; on Windows the promise resolves on the child's SPAWN
 * event, NOT on exit. xdg-open / open report "no browser here" by exiting non-zero
 * after they start, so elsewhere the child gets up to `settleMs` to do that. A
 * lingering default-handler process never holds the launcher open — after spawn the
 * child is unref()ed. A failure (ENOENT/EACCES/invalid argv, that early non-zero
 * exit) rejects so the advisory print-URL path runs.
 *
 * @param {string} url — the printed dashboard URL
 * @param {{spawnFn?: Function, platform?: string, settleMs?: number}} [opts] — injection seams (tests)
 * @returns {Promise<void>} rejects when the browser could not be opened
 */
export function openInDefaultBrowser(url, { spawnFn, platform = process.platform, settleMs = 2000 } = {}) {
  const [command, args] = platform === "win32"
    ? ["rundll32", ["url.dll,FileProtocolHandler", url]]
    : [platform === "darwin" ? "open" : "xdg-open", [url]];
  return new Promise((resolveOpen, rejectOpen) => {
    const spawnChild = spawnFn ?? spawn;
    let child;
    try {
      child = spawnChild(command, args, {
        detached: true,    // run outside the launcher's process group
        stdio: "ignore",   // no pipes — nothing to feed or read
        windowsHide: true, // no console flash
      });
    } catch (error) {
      rejectOpen(error); // synchronous spawn failure (e.g. invalid argv)
      return;
    }
    child.once("spawn", () => {
      child.unref(); // after spawn the child cannot hold the launcher open
      if (platform === "win32") {
        resolveOpen();
        return;
      }
      const timer = setTimeout(resolveOpen, settleMs);
      child.once("exit", (code) => {
        clearTimeout(timer);
        if (code === 0) resolveOpen();
        else rejectOpen(new Error(`${command} exited with ${code}`));
      });
    });
    // Pre-spawn failures (e.g. ENOENT) reject → the advisory print path runs.
    // Errors after the promise settled are ignored.
    child.once("error", (error) => rejectOpen(error));
  });
}

/** 命令族的公共输入：规范化运行目录身份与状态根。 */
function resolveTargets(options, config, { create = false } = {}) {
  const runDirRaw = resolve(options.runDir ?? config.runDir);
  // 新装还没派发过：要拉起看板时建缺省运行目录；显式给的 --run-dir 不存在照旧报错。
  if (create && options.runDir === undefined) mkdirSync(runDirRaw, { recursive: true });
  const runDir = normalizeRunDir(runDirRaw);
  const stateRoot = typeof options.stateRoot === "string" && options.stateRoot.length > 0
    ? resolve(options.stateRoot)
    : defaultDashboardStateRoot();
  return { runDir, stateRoot };
}

/**
 * --port 的 CLI 强制转换：没给 = undefined（优先上次端口，占用才退回随机）；
 * 显式 0 = 这次用随机端口。服务端再验全范围。
 */
function coercePort(options) {
  if (options.port === undefined || options.port === null || options.port === true) return undefined;
  const n = Number(options.port);
  if (!Number.isInteger(n)) throw new Error("--port must be an integer");
  return n;
}

/** 控制面错误的 CLI 呈现：固定文案（含 restart 提示），不回显动态值。 */
function rethrowControlError(error) {
  if (error && typeof error.code === "string" && dashboardControlErrorText(error.code) !== undefined) {
    throw linesError([error.message]);
  }
  throw error;
}

/**
 * Top-level `wao dashboard …` 分发：serve/status/stop/restart 之外是启动器。
 *
 * @param {string[]} args — CLI args after `dashboard`
 * @param {object} config — process config (runDir/stateDir)
 * @param {object} [injections]
 * @param {Function} [injections.openUrlFn] — browser opener (tests)
 * @param {Function} [injections.spawnFn] — spawn factory for the production opener (tests)
 * @param {object} [injections.controlIo] — dashboardControl io seam (tests)
 * @param {Function} [injections.log] — stdout sink
 */
export async function dashboardCommand(args, config, injections = {}) {
  const [first] = args;
  if (first === "serve") return dashboardServeCommand(args.slice(1), config, injections);
  if (first === "status") return statusCommand(args, config, injections);
  if (first === "stop") return stopCommand(args, config, injections);
  if (first === "restart") return restartCommand(args, config, injections);
  return launchCommand(args, config, injections);
}

/** 看板地址的纯拼装：本机回环 + 端口，落在 /v2/（不带任何凭据与页面筛选）。 */
const dashboardUrl = (port) => `http://127.0.0.1:${port}/v2/`;

/** 发布链接之后要说出来的一句：端口真的变了（旧书签不再指向看板）。 */
const PORT_CHANGED_NOTICE = "端口变了，请用新地址。";

/** 打印发布结果里需要说出来的那几行（提示 + 端口记录 + build 三态）。 */
function logPublishOutcome(log, outcome) {
  if (outcome.portChanged === true) log(PORT_CHANGED_NOTICE);
  if (outcome.portRecorded === false) log("端口记录没写进去；下次启动可能换一个端口。");
  if (outcome.buildNote === "different") log("实例运行的是旧版本代码，请运行 wao dashboard restart。");
  if (outcome.buildNote === "unknown") log("无法确认实例版本，建议 restart。");
}

/** `wao dashboard [--cwd DIR] [--port N] [--run-dir DIR] [--no-open]`：复用或拉起。 */
async function launchCommand(args, config, injections = {}) {
  const options = parseOptions(args);
  const log = injections.log ?? ((s) => console.log(s));
  let targets;
  try {
    targets = resolveTargets(options, config, { create: true });
  } catch (error) {
    throw linesError([error.message]);
  }
  const port = coercePort(options);
  const io = injections.controlIo ?? defaultControlIo();

  let outcome;
  try {
    outcome = await launchDashboard({ runDir: targets.runDir, stateRoot: targets.stateRoot, port, io });
  } catch (error) {
    rethrowControlError(error);
  }

  const url = dashboardUrl(outcome.port);

  log(outcome.outcome === "reused" ? "看板已在运行，复用本运行目录的实例。" : "看板实例已启动。");
  logPublishOutcome(log, outcome);
  if (options.noOpen) {
    log(url);
    return { ...outcome, url };
  }
  const openUrl = injections.openUrlFn
    ?? ((u) => openInDefaultBrowser(u, { spawnFn: injections.spawnFn }));
  try {
    await openUrl(url);
  } catch {
    // 打开失败：把 URL 打印到终端一次（只进 stdout；绝不进实例日志）。
    log(`⚠ 无法自动打开浏览器——请手动打开：${url}`);
  }
  return { ...outcome, url };
}

/** `wao dashboard status [--run-dir DIR]`：如实打印实例事实。 */
async function statusCommand(args, config, injections = {}) {
  const options = parseOptions(args);
  const log = injections.log ?? ((s) => console.log(s));
  const { runDir, stateRoot } = resolveTargets(options, config);
  const io = injections.controlIo ?? defaultControlIo();
  const s = await dashboardStatus({ runDir, stateRoot, io });
  if (s.present !== true) {
    log("没有正在运行的看板实例。");
    return s;
  }
  const startedAt = new Date(s.startedAt);
  const closeFirst = s.failedCheck === "record-shape" && s.pid !== null; // 见下：这种情形不提示 restart
  const buildText = s.build === "same"
    ? "与当前代码相同"
    : s.build === "different" ? "与当前代码不同（建议 restart）" : closeFirst ? "无法确认" : "无法确认（建议 restart）";
  log(`看板实例：pid ${s.pid}，端口 ${s.port}，启动于 ${Number.isFinite(startedAt.valueOf()) ? startedAt.toISOString() : "unknown"}，协议版本 ${s.protocol}。`);
  // 145b 修正一 #12：健康判定与复用检查同一口径，哪一项没对上如实说。
  // 活进程配形状不对的记录：restart 的 stop 阶段写不出停机请求，只会回到同一个错误——
  // 这种情形只提示先关掉进程，不提示 restart（修正二 #9）。
  const advice = closeFirst
    ? `请先关掉 pid ${s.pid} 的看板实例`
    : "建议 wao dashboard restart";
  const healthText = s.health === "ok"
    ? "正常"
    : `${s.health === "incompatible" ? "协议不兼容" : "无响应"}${s.failedCheck !== null && STATUS_CHECK_TEXTS[s.failedCheck] !== undefined ? `（${STATUS_CHECK_TEXTS[s.failedCheck]}）` : ""}；${advice}`;
  log(`健康：${healthText}；build：${buildText}。`);
  return s;
}

/** `wao dashboard stop [--run-dir DIR]`：优雅停机；超时不强杀、不删记录。 */
async function stopCommand(args, config, injections = {}) {
  const options = parseOptions(args);
  const log = injections.log ?? ((s) => console.log(s));
  const { runDir, stateRoot } = resolveTargets(options, config);
  const io = injections.controlIo ?? defaultControlIo();
  let out;
  try {
    out = await dashboardStop({ runDir, stateRoot, io });
  } catch (error) {
    rethrowControlError(error); // 固定文案（含"pid N 的看板实例无响应，请先关掉它"）
  }
  if (out.outcome === "no_instance") {
    log("没有正在运行的看板实例。");
    return out;
  }
  if (out.outcome === "stopped") {
    log("看板实例已退出。");
    return out;
  }
  throw linesError([
    "实例没有按时退出；现场已保留（没有强杀、没有删记录）。",
    "可再试 wao dashboard stop，或用 wao dashboard status 查看后处理。",
  ]);
}

/** `wao dashboard restart [--cwd DIR] [--port N] [--run-dir DIR] [--no-open]`：先停后起。 */
async function restartCommand(args, config, injections = {}) {
  const options = parseOptions(args);
  const log = injections.log ?? ((s) => console.log(s));
  const { runDir, stateRoot } = resolveTargets(options, config, { create: true });
  const port = coercePort(options);
  const io = injections.controlIo ?? defaultControlIo();
  let outcome;
  try {
    outcome = await dashboardRestart({ runDir, stateRoot, port, io });
  } catch (error) {
    rethrowControlError(error);
  }
  const url = dashboardUrl(outcome.port);
  log("看板实例已重启。");
  logPublishOutcome(log, outcome); // 包含 build 三态；restart 不再另打一遍
  if (options.noOpen) {
    log(url);
    return { ...outcome, url };
  }
  const openUrl = injections.openUrlFn
    ?? ((u) => openInDefaultBrowser(u, { spawnFn: injections.spawnFn }));
  try {
    await openUrl(url);
  } catch {
    log(`⚠ 无法自动打开浏览器——请手动打开：${url}`);
  }
  return { ...outcome, url };
}
