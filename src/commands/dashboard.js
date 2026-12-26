// src/commands/dashboard.js
//
// 第 145b 批（决定 0131 第 2 条）：顶层 `wao dashboard` —— Owner 看板的常驻实例
// 启动器与运维出口。
//
// LAN 批（第 1A 批）：缺省双开——本机免密 http://127.0.0.1:<port>/v2/ 照常自动开
// 浏览器，局域网 http://<lan-ip>:<port>/v2/ 带口令锁；`--local-only`（公共 Wi-Fi 等
// 场景显式退回纯本机）与 `--lan-host <IPv4>`（多网卡手动指定）互斥、fail-closed。
// 启动/重启后经本机 http://127.0.0.1:<port>/api/lan 读连接信息（socket 级真本机核验
// 让这一步只能在本机成功），把局域网地址、访问口令与备选网卡打到终端。口令只进
// Owner 的终端——绝不进 instance.json、实例日志、serveArgs 或 URL。
//
//   wao dashboard [--cwd DIR] [--port N] [--run-dir DIR] [--no-open] [--local-only] [--lan-host IP]
//     找本运行目录已在跑的实例（协议/pid+创建时间/端口归属/监听口径/health+nonce/runDir 全对
//     才复用）；没有或确定已失效就拉起（dashboardControl 的状态机）；运行中实例的监听模式
//     与本次请求不一致时报 mode_mismatch（带 restart 提示），不静默杀进程。没给 --port 时
//     优先绑上次发布的端口；它监听失败就退回随机端口。无论复用还是拉起，都把
//     http://127.0.0.1:<port>/v2/ 交给浏览器；--no-open 或打开失败时把 URL 打印到终端一次
//     （只进 stdout，不进实例日志）。命令随即退出——实例常驻，属于这个运行目录。
//   wao dashboard serve …   内部入口：实例进程本身（dashboardServe.js）
//   wao dashboard status    pid/端口/启动时间/协议/build（相同|不同|无法确认）/健康/监听模式
//                           与局域网地址（绝不打印口令）
//   wao dashboard stop      写停机请求，等实例自己退出；超时如实报错，不强杀不删记录；活进程配
//                           形状不对的记录（写不出停机请求）如实报"pid N 的看板实例无响应，请先关掉它"
//   wao dashboard restart   先 stop，确认旧代退出才拉起；stop 失败就中止
//
// --cwd 不再决定打开哪一页：打开的网址不带项目筛选（第 236b 批），选项仍被接受、被忽略，
// 旧脚本照常能跑。常驻实例本身与 --cwd 无关。
//
// 已知局限（一句话一条）：
//   - 145b 之前的前台实例没有 instance.json，新代码发现不了也停不了它，要手动关闭。
//   - 同一台电脑上的其他账户与沙箱程序能读本机免密的看板（Owner 已接受）；局域网侧有
//     40-bit 易读口令锁，明文 HTTP 是局域网前提的一部分（Cookie 因此不加 Secure）。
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
// LAN 批：--lan-host 的 IPv4 形状唯一出处（adapter → shared 下向，合法）。
import { isValidLanIpv4 } from "../platform/lanAddress.js";
// 二维码批：零依赖编码器在 shared 平台层（adapter → shared 下向，合法）。
import { encodeQrMatrix, renderQrHalfBlock, terminalSupportsQr } from "../platform/qr.js";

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
  if (n !== 0 && (n < 1024 || n > 65535)) throw new Error("--port must be 0 or an integer in 1024..65535");
  return n;
}

/**
 * LAN 批：--local-only 与 --lan-host 的 CLI 强制转换。二者互斥（同时给 fail-closed
 * 报错）；--local-only 是无值旗标——带了值（--local-only true / 1）或 = 形态
 * （--local-only=false）一律 fail-closed 拒绝，绝不静默开局域网！--lan-host 的值必须
 * 是合法的局域网 IPv4（缺值/非字符串/形状不对都拒绝——parseOptions 把“旗标后面没有
 * 值”表达成 true，同样按缺值拒绝）。args 用于拦 = 形态（parseOptions 认不出它）。
 */
function coerceLanOptions(options, args) {
  if (options.localOnly !== undefined && options.localOnly !== true) {
    throw new Error("--local-only 不带值；要纯本机监听请只写 --local-only");
  }
  if (Array.isArray(args) && args.some((a) => typeof a === "string" && a.startsWith("--local-only="))) {
    throw new Error("--local-only 不带值；要纯本机监听请只写 --local-only");
  }
  if (Array.isArray(args) && args.some((a) => typeof a === "string" && a.startsWith("--lan-host="))) {
    throw new Error("--lan-host 请用空格传值（例如 --lan-host 192.168.1.10）");
  }
  const localOnly = options.localOnly === true;
  const raw = options.lanHost;
  if (raw === true) throw new Error("--lan-host 后面缺一个局域网 IPv4 地址");
  const given = raw !== undefined && raw !== null;
  if (localOnly && given) throw new Error("--local-only 与 --lan-host 不能同时使用");
  if (!given) return { localOnly, lanHost: undefined };
  if (typeof raw !== "string" || !isValidLanIpv4(raw)) {
    throw new Error("--lan-host 需要一个合法的局域网 IPv4 地址（例如 192.168.1.10）");
  }
  return { localOnly, lanHost: raw };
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

/** LAN 批固定提示（信任边界一句说清；口令已单独成行，不重复）。 */
const LAN_TRUST_NOTICE = "局域网内的任何人拿到地址与口令都能打开看板；请确认信任当前网络，必要时在防火墙里放行。";
const LAN_INFO_UNAVAILABLE_NOTICE = "⚠ 局域网连接信息暂时读不到；可稍后用 wao dashboard status 查看监听地址。";
const LOCAL_ONLY_NOTICE = "本机模式（--local-only）：看板只监听 127.0.0.1，局域网无法访问。";
/** 二维码批：扫码直达的提示与终端不支持时的降级提示（只对真 TTY 说，管道保持干净）。 */
const LAN_QR_NOTICE = "手机扫码直达看板；码里是一次性票据，10 分钟内有效。";
const LAN_QR_FALLBACK_NOTICE = "当前终端宽度/环境不支持二维码，可在桌面看板右上角 ⋯ 菜单扫码，或手动输入上方网址与口令。";

/**
 * 二维码批：把扫码二维码打到终端（每行一次 log）。一次性票据只编码进二维码，
 * 绝不进明文 URL 行。终端不支持（非 TTY / 老控制台 / 列数不够画下矩阵）时降级：
 * 只在 isTTY === true 时补一句固定提示，非 TTY 管道保持干净输出。
 */
function logLanQr(log, scanUrl, terminal) {
  const screen = typeof terminal === "object" && terminal !== null
    ? terminal
    : { isTTY: process.stdout?.isTTY === true, columns: process.stdout?.columns, env: process.env };
  const supported = terminalSupportsQr({
    isTTY: screen.isTTY === true,
    columns: screen.columns,
    env: screen.env,
    ...(screen.platform !== undefined ? { platform: screen.platform } : {}),
  });
  let matrix;
  try {
    matrix = encodeQrMatrix(scanUrl);
  } catch {
    matrix = null; // 编不出来（超容量）：走降级提示
  }
  const fits = matrix !== null && typeof screen.columns === "number" && screen.columns >= matrix.size + 8;
  if (supported && fits) {
    log(LAN_QR_NOTICE);
    for (const line of renderQrHalfBlock(matrix)) log(line);
    return;
  }
  if (screen.isTTY === true) log(LAN_QR_FALLBACK_NOTICE);
}

/**
 * LAN 批：经本机 /api/lan 打印局域网连接信息（地址、口令、备选网卡、扫码二维码与
 * 信任提示）。这个读取只能在本机成功（服务端做 socket 级真本机核验）；读不到就如实
 * 说一句固定提示。lanHost 为 null（双开但当前没检测到可用局域网 IPv4）时明确说明、
 * 口令照发。localOnly 模式不读也不打。
 * 二维码批：有一次性票据（info.ticket）时扫码链接是
 * http://<lanHost>:<port>/v2/#code=<ticket>（免输口令直达）；旧实例没有票据字段就
 * 退回不带 #code 的地址。票据只进二维码，明文 URL 行永远不带它。
 */
async function logLanInfo(log, io, port, injections = {}) {
  if (typeof io.lanInfo !== "function") return; // 注入世界没有这一缝（旧测试）：不打
  let info = null;
  try {
    info = await io.lanInfo(port);
  } catch {
    info = null;
  }
  if (info === null || typeof info !== "object" || info.enabled !== true) {
    log(LAN_INFO_UNAVAILABLE_NOTICE);
    return;
  }
  if (info.lanHost === null) {
    log("局域网监听已开启，但当前未检测到可用局域网 IPv4（连入局域网后可用）。");
    log(`局域网访问口令：${info.passcode}`);
    log(LAN_TRUST_NOTICE);
    return;
  }
  log(`局域网访问已开启：http://${info.lanHost}:${port}/v2/`);
  log(`局域网访问口令：${info.passcode}`);
  const alternatives = Array.isArray(info.candidates)
    ? info.candidates.map((entry) => entry?.address).filter((a) => typeof a === "string" && a !== info.lanHost)
    : [];
  if (alternatives.length > 0) log(`其他网卡地址（同名网络时可选）：${alternatives.join("  ")}`);
  const ticket = typeof info.ticket === "string" && info.ticket.length > 0 ? info.ticket : null;
  const scanUrl = `http://${info.lanHost}:${port}/v2/${ticket === null ? "" : `#code=${ticket}`}`;
  logLanQr(log, scanUrl, injections.terminal);
  log(LAN_TRUST_NOTICE);
}

/** `wao dashboard [--cwd DIR] [--port N] [--run-dir DIR] [--no-open] [--local-only] [--lan-host IP]`：复用或拉起。 */
async function launchCommand(args, config, injections = {}) {
  const options = parseOptions(args);
  const log = injections.log ?? ((s) => console.log(s));
  // 参数校验先于一切副作用：非法 --port/--lan-host/--local-only 绝不创建运行目录。
  const port = coercePort(options);
  const lan = coerceLanOptions(options, args);
  let targets;
  try {
    targets = resolveTargets(options, config, { create: true });
  } catch (error) {
    throw linesError([error.message]);
  }
  const io = injections.controlIo ?? defaultControlIo();

  let outcome;
  try {
    outcome = await launchDashboard({ runDir: targets.runDir, stateRoot: targets.stateRoot, port, ...lan, io });
  } catch (error) {
    rethrowControlError(error);
  }

  const url = dashboardUrl(outcome.port);

  log(outcome.outcome === "reused" ? "看板已在运行，复用本运行目录的实例。" : "看板实例已启动。");
  logPublishOutcome(log, outcome);
  if (lan.localOnly) {
    log(LOCAL_ONLY_NOTICE);
  } else {
    await logLanInfo(log, io, outcome.port, injections);
  }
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
  // LAN 批：监听模式与局域网地址（都是监听事实；绝不打印口令）。
  const modeText = s.bindHost === "0.0.0.0"
    ? "本机 + 局域网（口令锁）"
    : s.bindHost === "127.0.0.1" ? "仅本机" : "未知";
  const lanAddressText = s.bindHost === "0.0.0.0" && s.lanHost !== null && s.port !== null
    ? `；局域网地址 http://${s.lanHost}:${s.port}/v2/`
    : "";
  log(`监听：${modeText}${lanAddressText}。`);
  // 145b 修正一 #12：健康判定与复用检查同一口径，哪一项没对上如实说。
  // 活进程配形状不对的记录：restart 的 stop 阶段写不出停机请求，只会回到同一个错误——
  // 这种情形只提示先关掉进程，不提示 restart（修正二 #9）。
  const advice = closeFirst
    ? `请先关掉 pid ${s.pid} 的看板实例`
    : "建议 wao dashboard restart";
  const healthText = s.health === "ok"
    ? "正常"
    : s.health === "mismatch"
      ? `监听模式与请求不一致（${STATUS_CHECK_TEXTS.mode}）；${advice}`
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

/** `wao dashboard restart [--cwd DIR] [--port N] [--run-dir DIR] [--no-open] [--local-only] [--lan-host IP]`：先停后起。 */
async function restartCommand(args, config, injections = {}) {
  const options = parseOptions(args);
  const log = injections.log ?? ((s) => console.log(s));
  // 参数校验先于一切副作用：非法 --port/--lan-host/--local-only 绝不创建运行目录。
  const port = coercePort(options);
  const lan = coerceLanOptions(options, args);
  const { runDir, stateRoot } = resolveTargets(options, config, { create: true });
  const io = injections.controlIo ?? defaultControlIo();
  let outcome;
  try {
    outcome = await dashboardRestart({ runDir, stateRoot, port, ...lan, io });
  } catch (error) {
    rethrowControlError(error);
  }
  const url = dashboardUrl(outcome.port);
  log("看板实例已重启。");
  logPublishOutcome(log, outcome); // 包含 build 三态；restart 不再另打一遍
  if (lan.localOnly) {
    log(LOCAL_ONLY_NOTICE);
  } else {
    await logLanInfo(log, io, outcome.port, injections);
  }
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
