// src/commands/runsQuery.js
//
// TD-410（第 228 批）：runs 只读查询族从 src/commands/runs.js 原样拆出（纯搬迁，
// 行为不变）：gate/list/summary/prune/grep/scorecard/diagnose/dashboard；
// buildDashboard/parseDuration/runsDashboardCommand/runsGateCommand 由 runs.js
// re-export 保持原导出面。

import { spawn } from "node:child_process";
import { mkdir, readdir, rename, rm, stat, unlink } from "node:fs/promises";
import { existsSync } from "node:fs";
import { basename, delimiter, dirname, extname, join, resolve } from "node:path";
import { readTranscript, findState, findFirstBound, findLatest, listTranscriptFiles } from "../transcript.js";
import { resolveTranscriptPath, listTranscriptsDeep } from "../projectBuckets.js";
import {
  formatDuration,
  boundReportScope,
} from "../metrics.js";
// R18 (TD-128c 同类)：runs metrics/scorecard 的 runId join 前校验复用 delivery.js
// isValidRunId SSOT（与 commands/shared.js loadRun 同款接线；delivery.js 是底层
// 模块——commands → core 下向边，无环）。
import { isValidRunId } from "../delivery.js";
// M9-5A: diagnosis delegated to shared application service.
import { getRunDiagnosis } from "../application/runDiagnosis.js";
import { getWaoStateDir } from "../waoDir.js";
import { summarizeStages } from "../waoStage.js";
import { runnerStderrPath } from "../application/runnerStderr.js";
// R23-F/B Round B (TD-130): `runs gate` 出口——同机验证串行化闸的只读查询、
// 人工破锁与宿主命令执行。commands → core 下向边（与 runs delivery → runDeliveryReverify 同向）。
import {
  VERIFICATION_GATE_HELD_ENV,
  VERIFICATION_GATE_OFF_ENV,
  createVerificationGate,
  gateDisabled,
  gateEngaged,
} from "../verificationGate.js";
import { verificationLeasePath } from "../machineGatePaths.js";
import { compileInvocation, hasExecutableExtension, resolveBinaryOnPath } from "../backends/processBackend.js";
import { killProcessTree } from "../application/runStop.js";
// 第 145a 批：`runs dashboard --web` 的退役文案（与 `wao ask` 同一个墓碑写法）。
import { RUNS_DASHBOARD_WEB_RETIRED_MESSAGE } from "../cliHelp.js";
import { parseOptions, resolveTargetCwd } from "./shared.js";
import { isOwnerOnlyTelemetryEvent } from "../runEvent.js";
import { loadRunFiles, loadRunOnlyFiles } from "./runsFiles.js";
import { RUN_OUTPUTS_DIRNAME, runOutputsDir } from "../run/runOutputs.js";
// 第 270b 批：prune 的"不能清"挡板——与看板 / lead_preflight 同一份推导（读模型 → 事项 → 清单）。
import { pruneBlockedRunIdsForRunDir } from "../application/openFailures.js";

// R23-F/B Round B (TD-130): strict flag set for `runs gate`（runs wait 同纪律：
// 未知 flag 拒绝，typo 不能静默产生错误输出）。
const RUNS_GATE_KNOWN_FLAGS = new Set(["--format", "--release", "--run"]);
const RUNS_GATE_RUN_USAGE = "runs gate --run requires -- <command> [args...] (always write: runs gate --run -- <command> [args...]; put -- only after --run. PowerShell eats that first -- and keeps the command's own --; other shells pass both and WAO drops the one right after --run)";

function hostCommandIdentity(command) {
  const commandName = basename(command.replace(/\\/g, "/"))
    .replace(/[^A-Za-z0-9._-]/g, "_")
    .slice(0, 128) || "unknown";
  return { owner: "host-command", agentId: commandName };
}

async function prepareHostCommand(command, deps) {
  let binary = command[0];
  if (process.platform === "win32" && !/[\\/]/.test(binary) && !hasExecutableExtension(binary)) {
    binary = await resolveBinaryOnPath(binary);
    if (binary === command[0]) throw new Error(`host command not found: ${command[0]}`);
  }
  if (process.platform !== "win32" && !binary.includes("/")
    && !(process.env.PATH ?? "").split(delimiter).some((dir) => existsSync(join(dir, binary)))) {
    throw new Error(`host command not found: ${binary}`);
  }
  if (process.platform === "win32" && [".cmd", ".bat"].includes(extname(binary).toLowerCase())) {
    const unsafe = command.slice(1).some((arg) => /["%^&|<>!\r\n]/.test(arg) || arg.endsWith("\\"));
    if (unsafe) {
      const error = new Error("runs gate --run: 这些字符经 cmd.exe 无法原样传递；把命令写进脚本文件，或直接调用 node/python 等 .exe");
      error.code = "WAO_RUNS_GATE_USAGE";
      throw error;
    }
  }
  const compile = deps.compileInvocation ?? compileInvocation;
  return compile({ binary, builtArgs: command.slice(1), platform: process.platform });
}

async function runHostCommand(compiled, handle, deps) {
  let child;
  let childFinished = false;
  let interruptedSignal = null;
  const terminate = (signal) => {
    interruptedSignal ??= signal;
    if (childFinished || !child) return;
    // 各系统都结束整棵树，不转发原信号（它只决定退出码 130 / 143）：只转给直接子
    // 进程的话，孙进程会在租约释放后继续跑。终端 Ctrl+C 本来就发给整个前台进程组。
    try {
      (deps.killProcessTree ?? killProcessTree)(child.pid, { ownChild: true });
    } catch { /* child already exited */ }
  };
  const onSigint = () => terminate("SIGINT");
  const onSigterm = () => terminate("SIGTERM");
  process.on("SIGINT", onSigint);
  process.on("SIGTERM", onSigterm);
  try {
    const spawnFn = deps.spawn ?? spawn;
    child = spawnFn(compiled.binary, compiled.args, {
      cwd: process.cwd(),
      env: { ...process.env, ...(handle ? { [VERIFICATION_GATE_HELD_ENV]: "1" } : {}) },
      stdio: "inherit",
      windowsHide: true,
      windowsVerbatimArguments: compiled.windowsVerbatimArguments,
    });
    const result = await new Promise((resolve) => {
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        childFinished = true;
        resolve(value);
      };
      child.once("error", (error) => finish({ error }));
      child.once("close", (code, signal) => finish({ code, signal }));
    });
    if (result.error) {
      console.error(`runs gate --run: failed to start host command: ${result.error.message}`);
      process.exitCode = 1;
      return;
    }
    if (interruptedSignal) process.exitCode = interruptedSignal === "SIGINT" ? 130 : 143;
    else if (typeof result.code === "number") process.exitCode = result.code;
    else if (result.signal === "SIGINT") process.exitCode = 130;
    else if (result.signal === "SIGTERM") process.exitCode = 143;
    else process.exitCode = 1;
  } catch (error) {
    console.error(`runs gate --run: failed to start host command: ${error?.message ?? String(error)}`);
    process.exitCode = 1;
  } finally {
    try {
      if (handle) await handle.release();
    } finally {
      process.off("SIGINT", onSigint);
      process.off("SIGTERM", onSigterm);
    }
  }
}

/**
 * R23-F/B Round B (TD-130): `runs gate [--format json|text] [--release] | --run [--] <命令> [参数…]`
 *
 * 同机验证串行化闸（verification lease）的运维出口：
 *   - 默认只读查询：free / held（持有者身份齐备）/ corrupt 三态 + kill switch
 *     是否激活。绝不认领、绝不释放——查询不改变闸状态。
 *   - `--release`：人工玻璃破断（breakLock）。文档化的手动场景是"确认没有验证
 *     在跑但租约残留"（如进程被强杀后 STALE_MS 内的等待窗口想立刻清掉）。
 *     破除失败 fail-closed 非零退出；本就无锁是正常结果、如实告知。
 *   - `--run -- <命令> [参数…]`：持同一租约运行宿主命令，结束后释放并透传退出码。
 *     推荐总写 `--run -- <命令>`：`--run` 之后全算命令、只去掉紧跟 `--run` 的那一个
 *     `--`；PowerShell 吃掉外层第一个 `--`、保留命令自己的 `--`，其他 shell 传进两个
 *     时由 WAO 去掉紧跟的那个。`--` 出现在 `--run` 之前按用法错误拒绝。
 *
 * 闸本体是机器级的（verificationLeasePath()），与 --run-dir 无关。
 *
 * @param {string[]} args — everything after `runs gate`
 * @param {object} config — unused here (machine-global scope); kept for signature parity
 * @param {object} [deps] — { createGate, spawn, compileInvocation, killProcessTree } injection for testing
 */
export async function runsGateCommand(args, config, deps = {}) {
  const runIndex = args.indexOf("--run");
  const separatorIndex = args.indexOf("--");
  if (separatorIndex !== -1 && runIndex !== -1 && separatorIndex < runIndex) {
    throw new Error(RUNS_GATE_RUN_USAGE);
  }
  const hasRunFlag = runIndex !== -1 && (separatorIndex === -1 || runIndex < separatorIndex);
  const gateArgs = hasRunFlag
    ? args.slice(0, runIndex)
    : (separatorIndex === -1 ? args : args.slice(0, separatorIndex));
  const command = hasRunFlag
    ? (args[runIndex + 1] === "--" ? args.slice(runIndex + 2) : args.slice(runIndex + 1))
    : (separatorIndex === -1 ? [] : args.slice(separatorIndex + 1));
  const flags = {};
  const positionals = [];
  let release = false;
  let run = hasRunFlag;
  for (let i = 0; i < gateArgs.length; i += 1) {
    const a = gateArgs[i];
    if (a.startsWith("--")) {
      if (!RUNS_GATE_KNOWN_FLAGS.has(a)) throw new Error(`unknown flag for runs gate: ${a}`);
      if (a === "--release" || a === "--run") {
        if (a === "--release" ? release : run) throw new Error(`${a} specified multiple times`);
        if (a === "--release") release = true;
        else run = true;
        continue;
      }
      if (flags[a] !== undefined) throw new Error(`${a} specified multiple times`);
      const v = gateArgs[i + 1];
      if (v === undefined || v.startsWith("--")) throw new Error(`${a} requires a value`);
      if (v.trim().length === 0) throw new Error(`${a} must be non-empty`);
      flags[a] = v;
      i += 1;
    } else {
      positionals.push(a);
    }
  }
  if (run && release) throw new Error("--run and --release are mutually exclusive");
  if (run && command.length === 0) throw new Error(RUNS_GATE_RUN_USAGE);
  if (positionals.length > 0 || (!run && separatorIndex !== -1)) {
    throw new Error("runs gate takes no positional arguments");
  }
  if (flags["--format"] !== undefined && flags["--format"] !== "json" && flags["--format"] !== "text") {
    throw new Error("--format only supports json|text");
  }
  const asJson = flags["--format"] === "json";

  // 入闸判定对用户可见：engaged=false 说明本进程即使跑验证也不会排队
  // （kill switch 关闭或处于 HELD 继承环境）。
  const engaged = gateEngaged();
  const createGate = deps.createGate
    ?? ((identity = { owner: "cli/runs-gate" }) => createVerificationGate({ identity }));

  if (run) {
    if (flags["--format"] !== undefined) throw new Error("--run and --format are mutually exclusive");
    let compiled;
    try {
      compiled = await prepareHostCommand(command, deps);
    } catch (error) {
      if (error?.code === "WAO_RUNS_GATE_USAGE") throw error;
      console.error(`runs gate --run: failed to start host command: ${error?.message ?? String(error)}`);
      process.exitCode = 1;
      return;
    }
    if (!engaged) {
      await runHostCommand(compiled, null, deps);
      return;
    }
    const gate = createGate(hostCommandIdentity(command[0]));
    const handle = await gate.acquire();
    await runHostCommand(compiled, handle, deps);
    return;
  }

  const gate = createGate();
  if (release) {
    const result = await gate.breakLock();
    if (result.hadLock && !result.released) {
      throw new Error(
        `runs gate --release: failed to remove the verification lease at ${verificationLeasePath()} `
        + "(file may be locked/permission-denied); resolve manually and retry",
      );
    }
    if (asJson) {
      console.log(JSON.stringify({ engaged, release: result }, null, 2));
      return;
    }
    console.log(result.hadLock
      ? "Verification lease released (manual break-lock)."
      : "No verification lease present; nothing to release.");
    const gateOff = gateDisabled(process.env);
    console.log(engaged ? "gate: engaged" : gateOff ? `kill switch: active (${VERIFICATION_GATE_OFF_ENV}=off)` : "gate: disengaged (verification subprocess inherits HELD — this lane does not contend)");
    return;
  }

  const lease = await gate.status();
  if (asJson) {
    console.log(JSON.stringify({ engaged, lease }, null, 2));
    return;
  }
  if (lease.free) {
    console.log("Verification gate: free (no lease)");
  } else if (lease.corrupt) {
    console.log(`Verification gate: LEASE CORRUPT (unparseable record at ${verificationLeasePath()})`);
  } else if (lease.unreadable) {
    console.log("Verification gate: LEASE UNREADABLE (the lease file could not be read; see: runs gate --release)");
  } else {
    console.log("Verification gate: held");
    const h = lease.holder ?? {};
    const who = ["owner", "runId", "sessionId", "agentId"]
      .map((k) => (typeof h[k] === "string" && h[k].length > 0 ? h[k] : null))
      .filter(Boolean)
      .join(" / ");
    console.log(`Holder: ${who || "(unidentified)"}`);
    console.log(`Holder pid: ${h.pid ?? "unknown"} | startedAt: ${h.startedAt ?? "unknown"} | heartbeat age: ${h.ageMs ?? "?"} ms`);
  }
  const gateOff = gateDisabled(process.env);
  console.log(engaged ? "gate: engaged" : gateOff ? `kill switch: active (${VERIFICATION_GATE_OFF_ENV}=off)` : "gate: disengaged (verification subprocess inherits HELD — this lane does not contend)");
}

/**
 * M8-2 实时仪表盘聚合（🟢 工具域：纯只读聚合，绝不 retry/stop/改状态）。
 *
 * 把散落在多个 run transcript 里的状态/token/费用/证据聚合成单一视图，省 Lead
 * 在 status/tail/collect/metrics 四个命令间轮询的精力与 token。
 *
 * @param {Array<{runId, events}>} runs - 每个 run 的 runId + 已解析的事件数组。
 * @returns {{rows, summary}} rows 每行含 runId/agentId/state/tokens/costUsd/flagged/ageMs；
 *   summary 含 total/byState/totalCost/running/flagged。
 *
 * flagged（异常标红，提示 Lead 关注，不替 Lead 行动）：
 *   - failed / timed_out
 *   - completed 但 scorecard.warn 无证据（与 M8-1 默认 warn 联动）
 */
export function buildDashboard(runs, stageProgress = null) {
  const rows = runs.map(({ runId, events }) => {
    const agentId = events[0]?.agentId ?? "(unknown)";
    // R20 (TD-128 M3)：dashboard 行的 state/tokens/cost/evidence 读取经
    // boundReportScope 收窄到行 runId 的信封绑定事件——外 run 伪终态/伪
    // metrics/伪 scorecard 尾条不再标红或污染仪表盘行（flagged 由绑定后的
    // state 派生，同受保护）。legacy 全无信封 transcript 保持历史读法
    // （cli.test.js M8-2 系列既有契约）。agentId/ageMs 不在本轮锚点。
    const scope = boundReportScope(events, runId) ?? events;
    const state = findState(scope);
    const metricsEv = findLatest(scope, "run.metrics");
    const tokens = metricsEv?.tokens ?? {};
    const costUsd = typeof metricsEv?.costUsd === "number" ? metricsEv.costUsd : undefined;

    // 证据：scorecard.checked.passed === true → 有证据；否则看 warn 事件判定。
    const scChecked = scope.find((e) => e.type === "scorecard.checked");
    const hasWarn = scope.some((e) => e.type === "scorecard.warn");
    const evidence = scChecked ? (scChecked.passed ? "✓" : (hasWarn ? "⚠" : "✗")) : "-";

    // age：从首个事件 ts 到最后一个可见事件 ts 的时长（ms）；只给 Owner 汇总的遥测排除；无 ts → undefined。
    const visible = scope.filter((event) => !isOwnerOnlyTelemetryEvent(event));
    const firstTs = visible[0]?.ts;
    const lastTs = visible.at(-1)?.ts;
    let ageMs;
    if (firstTs && lastTs) {
      const a = new Date(firstTs).getTime();
      const b = new Date(lastTs).getTime();
      if (!Number.isNaN(a) && !Number.isNaN(b)) ageMs = b - a;
    }

    // flagged：终态异常 / completed 但 scorecard warn 无证据（M8-1 联动）。
    let flagged = false;
    if (state === "failed" || state === "timed_out") flagged = true;
    if (state === "completed" && hasWarn) flagged = true;

    return { runId, agentId, state, tokens, costUsd, evidence, ageMs, flagged };
  });

  const byState = {};
  let totalCost = 0;
  let running = 0;
  let flagged = 0;
  for (const row of rows) {
    byState[row.state] = (byState[row.state] ?? 0) + 1;
    if (row.state === "running") running += 1;
    if (typeof row.costUsd === "number") totalCost += row.costUsd;
    if (row.flagged) flagged += 1;
  }

  return {
    rows,
    summary: {
      total: rows.length,
      byState,
      totalCost,
      running,
      flagged,
      // TD-83：Lead 阶段声明（pipeline 进度曝光——让"跳过 spec/plan/汇总/总结"对用户可见）。
      // stageProgress 来自 .wao/pipeline/ 的 STAGE- 文件（runsDashboardCommand 注入）。
      // declared 是已声明阶段号的 Set，count 是已声明阶段数。
      stageProgress: stageProgress ?? { declared: [], count: 0 },
    },
  };
}

export async function runsListCommand(args, config) {
  const options = parseOptions(args);
  const runDir = resolve(options.runDir ?? config.runDir);
  const { listRuns } = await import("../application/runList.js");

  const latestN = options.latest ? Number(options.latest) : null;

  // TD-153: --state <v> / --since <duration> map 1:1 onto listRuns service
  // inputs (stateFilter / sinceMs). The SERVICE is the boundary validator for
  // the state closed set and the --active × --state conflict, so its exact
  // error text reaches the user unmodified (same convention as runs wait
  // --wait-ms). The CLI owns only the parseOptions shapes the service cannot
  // express: a value-less flag parses to literal `true` — reject it here
  // rather than letting a bare flag silently list everything.
  if (options.state === true) {
    throw new Error("--state requires a value (e.g. --state failed)");
  }
  if (options.since === true) {
    throw new Error("--since requires a duration value (e.g. 7d, 24h, 30m)");
  }
  // Same duration parser as prune --older-than (the ONE parser, promoted to a
  // named export for exactly this reuse). The direction inversion is by
  // construction: prune selects runs OLDER than the window, --since keeps
  // runs FRESH within it.
  const sinceMs = options.since !== undefined ? parseDuration(options.since) : undefined;

  // TD-190 D3：--project 只读过滤（@sandbox/@scratch/@unattributed 选择器或
  // 项目路径/裸名——语义权威在 listRuns 服务侧）。裸旗拒绝同 --state 惯例。
  if (options.project === true) {
    throw new Error("--project requires a value (a project path/name, or @sandbox/@scratch/@unattributed)");
  }
  // 终审 opus C + Round-2 非阻断：相对路径形参数统一 resolve（./sub、../x
  // 曾在服务侧判 unattributed 后静默空集）；@选择器与裸名不动。
  if (typeof options.project === "string" && !options.project.startsWith("@")
    && (options.project === "." || options.project === "./"
      || options.project.startsWith("./") || options.project.startsWith("../")
      || /^\.\.[\/]/.test(options.project))) {
    options.project = resolve(options.project);
  }

  // CLI is human/ops — no workspace authorization.
  // knownAgentIds = [] so raw agentId is preserved (CLI doesn't validate).
  const result = await listRuns({
    runDir,
    agentId: options.agent,
    latest: latestN,
    knownAgentIds: [],
    validateAgentIds: false, // CLI preserves raw agentId
    // TD-153(c): --active passthrough to the service-side activeOnly filter
    // (proven-active ONLY: fresh owner heartbeat required; terminal/unknown/
    // unresolved runs are excluded — it is not a "non-terminal" filter).
    // parseOptions shapes: bare `--active` → true; `--active <value>` →
    // string. Only an explicit true/"true" engages the filter — silently
    // narrowing the listing is worse than silently ignoring a value, so
    // "false"/other values do NOT engage it.
    activeOnly: options.active === true || options.active === "true",
    // TD-153: closed-set state filter + freshness window (service-validated;
    // see above). Orthogonal to --agent/--latest and to each other.
    stateFilter: options.state,
    sinceMs,
    projectFilter: options.project,
  });

  // TD-137①：裸 `runs list` 不再恢复文件名升序——直接沿用 listRuns 的默认
  // updatedAt desc（最新优先，null 最后、runId 升序决胜）。--latest N 的截取
  // 语义不变；MCP lead_preflight recentRuns 走同一服务投影，不受 CLI 本层影响。

  // TD-86（D2 A1）：--format json 直接序列化 listRuns 结果（服务默认排序），
  // 零新计算；空结果也输出 {runs:[], matchedCount:0} 而非 "No runs found." 文本。
  if (options.format === "json") {
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (result.runs.length === 0) {
    const jsonlFiles = await loadRunOnlyFiles(runDir);
    if (jsonlFiles.length === 0) {
      console.log("No runs found.");
      return;
    }
    console.log(options.agent ? `No runs found for agent "${options.agent}".` : "No runs found.");
    return;
  }

  for (const s of result.runs) {
    console.log(`${s.runId}\t${s.state}`);
  }
}

export async function runsSummaryCommand(args, config) {
  // TD-200②（2026-10-02 前置盘点收口）：位置参数 fail-closed——`runs summary
  // <runId>` 曾静默无视 runId 输出全局统计（子命令名暗示单 run 查询，误导
  // 监督判断）。合法形状 = 仅 flags。
  const knownValueFlags = new Set(["--format", "--run-dir"]);
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a.startsWith("--")) {
      if (knownValueFlags.has(a)) i += 1;
      continue;
    }
    throw new Error(
      `runs summary is a global-tally command and takes no <runId> (got: ${a}) `
      + "— single-run queries: runs diagnose <runId> / runs wait <runId> / runs metrics <runId>",
    );
  }
  const options = parseOptions(args);
  const runDir = resolve(options.runDir ?? config.runDir);
  const jsonlFiles = await loadRunOnlyFiles(runDir);
  if (jsonlFiles.length === 0) {
    // TD-86（D2 A1）：空目录在 JSON 模式输出结构化零结果，text 路径不变。
    if (options.format === "json") {
      console.log(JSON.stringify({ total: 0, byState: {}, latest: null }, null, 2));
      return;
    }
    console.log("No runs found.");
    return;
  }
  const counts = {};
  let latestTs = null;
  for (const file of jsonlFiles) {
    const events = await readTranscript(file);
    // R20 (TD-128 M3)：byState/latest 的每文件读取经 boundReportScope 收窄到
    // 【文件名 stem 即权威 runId】的信封绑定事件（与 runs metrics --summary
    // R19 同款）——外 run 伪终态/远期 ts 尾条不再污染 summary 计数与 latest。
    // legacy 全无信封文件保持历史读法照常计入（runs.test.js 既有契约）。
    const runId = basename(file, ".jsonl");
    const scope = boundReportScope(events, runId) ?? events;
    const state = findState(scope);
    counts[state] = (counts[state] ?? 0) + 1;
    const last = scope.filter((event) => !isOwnerOnlyTelemetryEvent(event)).at(-1);
    if (last?.ts && (!latestTs || last.ts > latestTs)) {
      latestTs = last.ts;
    }
  }
  // TD-86（D2 A1）：--format json 输出 {total, byState, latest}（latest 无事件 ts 时为 null）。
  if (options.format === "json") {
    console.log(JSON.stringify({ total: jsonlFiles.length, byState: counts, latest: latestTs }, null, 2));
    return;
  }
  console.log(`Total runs: ${jsonlFiles.length}`);
  for (const [state, count] of Object.entries(counts).sort()) {
    console.log(`${state}: ${count}`);
  }
  if (latestTs) {
    console.log(`Latest: ${latestTs}`);
  }
}

// runs prune --older-than 与 runs list --since 共用的唯一 duration 解析器
// （TD-153 提为导出——不复制第二份解析器）：把 "7d"/"24h"/"30m" 解析为毫秒。
export function parseDuration(input) {
  const match = input.match(/^(\d+)(d|h|m|s)$/);
  if (!match) {
    throw new Error(`Invalid duration: ${input}. Use <number><d|h|m|s> (e.g. 7d, 24h, 30m)`);
  }
  const value = Number(match[1]);
  const unit = match[2];
  const multipliers = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1000 };
  return value * multipliers[unit];
}

// R23-B1（2026-08-20，Owner 已批 Option B）：runs prune --archive 的月份分层——
// 返回判龄所用 ts 的 UTC 年月（yyyy-mm，toISOString 前缀，跨机确定性）。ts 无效
// /为 0（含"末事件无 ts 按最老处理"的 ts 0 档）返回 null，调用方按文件 mtime
// 月份兜底。
function archiveMonthFromTs(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return null;
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString().slice(0, 7);
}

// R23-B1：文件 mtime 的 UTC 年月（判龄 ts 无效/为 0 时的月份兜底）。
async function mtimeMonth(filePath) {
  const st = await stat(filePath);
  return new Date(st.mtimeMs).toISOString().slice(0, 7);
}

// 归档根目录里找某个 runId 已归档转录所在的月份目录（runs-archive/<yyyy-mm>/<runId>.jsonl）。
async function findArchivedMonthForRun(archiveRoot, runId) {
  let entries;
  try {
    entries = await readdir(archiveRoot, { withFileTypes: true });
  } catch (err) {
    if (err?.code === "ENOENT") return null;
    throw err;
  }
  const monthDirs = entries
    .filter((entry) => entry.isDirectory() && /^\d{4}-\d{2}$/.test(entry.name))
    .map((entry) => entry.name)
    .sort();
  for (const month of monthDirs) {
    try {
      const files = listTranscriptFiles(join(archiveRoot, month));
      if (files.some((name) => basename(name, ".jsonl") === runId)) return month;
    } catch (err) {
      if (err?.code !== "ENOENT") throw err;
    }
  }
  return null;
}

// 列出 <runDir>/outputs/ 下全部合法 <runId> 目录（跳过符号链接与非 runId 条目）。
async function listOutputDirRunIds(runDir) {
  const outputsRoot = join(runDir, RUN_OUTPUTS_DIRNAME);
  let entries;
  try {
    entries = await readdir(outputsRoot, { withFileTypes: true });
  } catch (err) {
    if (err?.code === "ENOENT") return [];
    throw err;
  }
  return entries
    .filter((entry) => entry.isDirectory() && isValidRunId(entry.name))
    .map((entry) => entry.name)
    .sort();
}

// 严格原始枚举（根层 + 全部 projects/* 桶，不按文件名去重；non-ENOENT stat/readdir 一律失败）：
// 口径与"读不出不当作没有"一致，孤儿清理与 twins 保护以此为准。
function scanStrictTranscriptRunIds(runDir, hostDeps) {
  try {
    const listDeepFn = hostDeps.listTranscriptsDeepFn
      ?? ((dir) => listTranscriptsDeep(dir, { strict: true, io: hostDeps.bucketIo }));
    const entries = listDeepFn(runDir);
    return { ok: true, runIds: new Set(entries.map((entry) => basename(entry.name, ".jsonl"))) };
  } catch (error) {
    return { ok: false, error: error?.message ?? error?.code ?? "unknown error" };
  }
}

async function disposeRunOutputsIfNoTranscriptLeft({
  runDir, hostDeps, pruneRunId, outputsPath, archiveMode, archiveRoot, month, rmFn, renameFn,
}) {
  const scan = scanStrictTranscriptRunIds(runDir, hostDeps);
  if (!scan.ok) {
    console.log(`Skipped ${RUN_OUTPUTS_DIRNAME}/${pruneRunId} (incomplete transcript scan: ${scan.error})`);
    return;
  }
  if (scan.runIds.has(pruneRunId)) {
    console.log(`Skipped ${RUN_OUTPUTS_DIRNAME}/${pruneRunId} (another transcript copy still exists on disk)`);
    return;
  }
  await disposeRunOutputsDir({
    outputsPath, archiveMode, archiveRoot, month, runId: pruneRunId, rmFn, renameFn,
  });
}

async function disposeRunOutputsDir({ outputsPath, archiveMode, archiveRoot, month, runId, rmFn, renameFn }) {
  if (!archiveMode) {
    try {
      await rmFn(outputsPath, { recursive: true });
      console.log(`Pruned ${RUN_OUTPUTS_DIRNAME}/${runId}`);
    } catch (err) {
      if (err?.code !== "ENOENT") {
        console.log(`Failed to remove ${RUN_OUTPUTS_DIRNAME}/${runId}: ${err?.code ?? "error"}`);
      }
    }
    return;
  }
  if (!month) {
    console.log(`Skipped ${RUN_OUTPUTS_DIRNAME}/${runId} (archived transcript not found in runs-archive)`);
    return;
  }
  const outputsTargetDir = join(archiveRoot, month, RUN_OUTPUTS_DIRNAME);
  const outputsTarget = join(outputsTargetDir, runId);
  if (existsSync(outputsTarget)) {
    console.log(`Skipped ${RUN_OUTPUTS_DIRNAME}/${runId} (conflict: runs-archive/${month}/${RUN_OUTPUTS_DIRNAME}/${runId} already exists)`);
    return;
  }
  try {
    await mkdir(outputsTargetDir, { recursive: true });
    await renameFn(outputsPath, outputsTarget);
    console.log(`Archived ${RUN_OUTPUTS_DIRNAME}/${runId} -> runs-archive/${month}/${RUN_OUTPUTS_DIRNAME}/${runId}`);
  } catch (err) {
    if (err?.code !== "ENOENT") {
      console.log(`Failed to archive ${RUN_OUTPUTS_DIRNAME}/${runId}: ${err?.code ?? "error"}`);
    }
  }
}

export async function runsPruneCommand(args, config, hostDeps = {}) {
  const options = parseOptions(args);
  if (!options.olderThan) {
    throw new Error("runs prune requires --older-than <duration> (e.g. 7d, 24h, 30m)");
  }
  const cutoff = Date.now() - parseDuration(options.olderThan);
  const runDir = resolve(options.runDir ?? config.runDir);
  // R23-B1：--archive 归档模式——判龄、扫描面、legacy 语义与删除路径完全一致
  // （下方同一段 R20-C 判龄代码，本函数内分支，无第二份判龄分叉）；差别只在
  // 超龄后的处置：移动到归档目录而非 unlink。
  // truthy 判定（非严格 === true）：parseOptions 对 `--archive 值` 形状会给
  // options.archive 赋字符串值——若严格比对会静默落回删除路径（与用户意图相
  // 反）。--archive 是布尔 flag，只要出现即归档（fail-safe 方向：宁可归档，
  // 不可误删）。
  const archiveMode = Boolean(options.archive);
  const jsonlFiles = await loadRunFiles(runDir, hostDeps.bucketIo ? { io: hostDeps.bucketIo } : undefined);
  const liveRunIds = new Set(jsonlFiles.map((file) => basename(file, ".jsonl")));
  const attemptedOutputsThisRun = new Set();
  if (jsonlFiles.length === 0) {
    const initialOutputs = await listOutputDirRunIds(runDir);
    if (initialOutputs.length === 0) {
      console.log("No runs found.");
      return;
    }
  }
  const archiveRoot = join(dirname(runDir), "runs-archive");
  const rmFn = hostDeps.rmFn ?? rm;
  const renameFn = hostDeps.renameFn ?? rename;
  // 第 270b 批：未收尾失败所在的整件事（同一 taskKey 的全部运行）与读不出/孪生冲突的运行不清走。
  // 只在真遇到第一份超龄转录时取一次集合（没有超龄运行就不花这次冷读）；取不出来就拒绝清理，
  // 此时还没动过任何文件。
  let blockedRunIds = null;
  const blocked = async () => {
    if (blockedRunIds !== null) return blockedRunIds;
    try {
      blockedRunIds = await (hostDeps.pruneBlockedRunIdsForRunDirFn ?? pruneBlockedRunIdsForRunDir)({ runDir });
      return blockedRunIds;
    } catch (error) {
      throw new Error(`runs prune refused: the unresolved-failure list could not be read (${error?.message ?? "unknown error"}), so nothing was deleted or archived. Retry, or inspect this run directory's transcripts.`);
    }
  };
  let pruned = 0;
  let archived = 0;
  let skipped = 0;
  let kept = 0;
  let left = 0;
  for (const file of jsonlFiles) {
    const events = await readTranscript(file);
    // R20-C（TD-128，双席终审会聚 P2）：cutoff 删除决策的年龄读取绑定到
    // 【文件名 stem 即权威 runId】的信封绑定事件（与上方 runs summary 的
    // boundReportScope 收窄同款）——只有本 run 自身事件喂年龄：外 run 旧 ts
    // 尾条不再把在役 run 翻成可修剪（unlink 是证据灭失面，重于观测面）。
    // legacy 全无信封文件保持历史读法照常按末事件 ts 判龄（grep/prune 扫全部
    // .jsonl，是最可能碰到 legacy 文件的清理面）。零绑定事件（整份只有外 run
    // 信封行）→ 无可归属年龄 → 沿既有"末事件无 ts 按最老处理"（ts 0）——与
    // 修复前无 ts 事件文件的行为一致。
    const pruneRunId = basename(file, ".jsonl");
    const scope = boundReportScope(events, pruneRunId) ?? events;
    // 判龄口径按文档：最后一条绑定记录的时间（含 Owner 专用遥测 model_request）；
    // 只有 Lead 查询/显示面（grep/统计）才过滤它。删除/归档不能被过滤提前。
    const last = scope.at(-1);
    const ts = last?.ts ? new Date(last.ts).getTime() : 0;
    // 先处置转录（删除或归档），成功后再处置该运行的 stderr 与 outputs/<runId>/；
    // 附属清理/归档失败或目标冲突时不回滚转录，只在输出里报告；outputs/<runId>/ 下
    // 失去对应转录的孤儿目录在下方（及下次 runs prune）按同一模式补处置。计数行只数转录。
    const stderrPath = runnerStderrPath(runDir, pruneRunId);
    const stderrName = basename(stderrPath);
    const hasStderr = existsSync(stderrPath);
    const outputsPath = isValidRunId(pruneRunId) ? runOutputsDir(runDir, pruneRunId) : null;
    const hasOutputs = outputsPath !== null && existsSync(outputsPath);
    if (ts < cutoff) {
      // 命中的留下并单独计数（转录与它的 `.runner-<runId>.stderr`、产出目录都不动）；未超龄的照旧计入 kept。
      if ((await blocked()).has(pruneRunId)) {
        left += 1;
        continue;
      }
      if (!archiveMode) {
        await unlink(file);
        console.log(`Pruned ${basename(file)}`);
        pruned += 1;
        liveRunIds.delete(pruneRunId);
        if (hasStderr) {
          try {
            await unlink(stderrPath);
            console.log(`Pruned ${stderrName}`);
          } catch (err) {
            if (err?.code !== "ENOENT") {
              console.log(`Failed to remove ${stderrName}: ${err?.code ?? "error"}`);
            }
          }
        }
        if (hasOutputs) {
          attemptedOutputsThisRun.add(pruneRunId);
          await disposeRunOutputsIfNoTranscriptLeft({
            runDir, hostDeps, pruneRunId, outputsPath, archiveMode: false, archiveRoot, month: null, rmFn, renameFn,
          });
        }
      } else {
        // R23-B1 归档：<dirname(runDir)>/runs-archive/<yyyy-mm>/<原文件名>。
        // 文件名原样保留（法医锚：大量 TD/friction 以 runId 文件名为证据锚，
        // 改名=锚灭失）。转录目标冲突 fail-safe：目标同名文件已存在 → 不移动、不覆盖，
        // 输出一行冲突报告并计入 skipped；附属 stderr/outputs 不动。
        const month = archiveMonthFromTs(ts) ?? await mtimeMonth(file);
        // 决定 0050：归档根从基础 runDir 推导（file 现为绝对路径——目标名取 basename，原文件名锚不变）。
        const targetDir = join(archiveRoot, month);
        const target = join(targetDir, basename(file));
        const stderrTarget = join(targetDir, stderrName);
        if (existsSync(target)) {
          console.log(`Skipped ${basename(file)} (conflict: runs-archive/${month}/${basename(file)} already exists)`);
          skipped += 1;
        } else {
          await mkdir(targetDir, { recursive: true });
          await renameFn(file, target);
          console.log(`Archived ${basename(file)} -> runs-archive/${month}/${basename(file)}`);
          archived += 1;
          liveRunIds.delete(pruneRunId);
          if (hasStderr) {
            if (existsSync(stderrTarget)) {
              console.log(`Skipped ${stderrName} (conflict: runs-archive/${month}/${stderrName} already exists)`);
            } else {
              try {
                await renameFn(stderrPath, stderrTarget);
                console.log(`Archived ${stderrName} -> runs-archive/${month}/${stderrName}`);
              } catch (err) {
                if (err?.code !== "ENOENT") {
                  console.log(`Failed to archive ${stderrName}: ${err?.code ?? "error"}`);
                }
              }
            }
          }
          if (hasOutputs) {
            attemptedOutputsThisRun.add(pruneRunId);
            await disposeRunOutputsIfNoTranscriptLeft({
              runDir, hostDeps, pruneRunId, outputsPath, archiveMode: true, archiveRoot, month, rmFn, renameFn,
            });
          }
        }
      }
    } else {
      kept += 1;
    }
  }
  // 孤儿 outputs/<runId>/ 补处置：按原始严格枚举（根层 + 全部桶，不按文件名去重）确认盘面上
  // 已没有任何该 runId 的 .jsonl 转录（含未超龄、被挡住、孪生副本、冲突跳过）；任一桶读不出则
  // 整轮跳过孤儿补处置并报告原因（读不出不当作没有）。
  const orphanCandidates = (await listOutputDirRunIds(runDir))
    .filter((id) => !attemptedOutputsThisRun.has(id));
  if (orphanCandidates.length > 0) {
    const strictScan = scanStrictTranscriptRunIds(runDir, hostDeps);
    if (!strictScan.ok) {
      console.log(`Skipped orphan outputs cleanup (incomplete transcript scan: ${strictScan.error})`);
    } else {
      const protectedRunIds = new Set([...liveRunIds, ...strictScan.runIds, ...(blockedRunIds ?? [])]);
      const orphanRunIds = orphanCandidates.filter((id) => !protectedRunIds.has(id));
      for (const orphanId of orphanRunIds) {
        const outputsPath = runOutputsDir(runDir, orphanId);
        if (!outputsPath) continue;
        const month = archiveMode ? await findArchivedMonthForRun(archiveRoot, orphanId) : null;
        await disposeRunOutputsDir({
          outputsPath, archiveMode, archiveRoot, month, runId: orphanId, rmFn, renameFn,
        });
      }
    }
  }
  // 第 270b 批：留下件数与收尾办法（没有留下时汇总行与原来逐字相同）。
  const leftSuffix = left === 0
    ? ""
    : `, ${left} left: unresolved failures or unreadable records; close a failure you will not pursue with \`wao runs lineage-close --run-id <runId> --reason-file <reason file>\` (dry run first, then --apply)`;
  if (archiveMode) {
    console.log(`Archived ${archived}, skipped ${skipped} (conflict), kept ${kept}${leftSuffix}`);
    return;
  }
  console.log(`Pruned ${pruned}, kept ${kept}${leftSuffix}`);
}

export async function runsGrepCommand(args, config) {
  const [pattern, ...tail] = args;
  if (!pattern) {
    throw new Error("runs grep requires <pattern>");
  }
  const options = parseOptions(tail);
  const runDir = resolve(options.runDir ?? config.runDir);
  const jsonlFiles = await loadRunFiles(runDir);
  if (jsonlFiles.length === 0) {
    // TD-86（D2 A1）：空目录在 JSON 模式输出结构化零结果，text 路径不变。
    if (options.format === "json") {
      console.log(JSON.stringify({ pattern, matched: 0, matches: [] }, null, 2));
      return;
    }
    console.log("No runs found.");
    return;
  }
  const re = new RegExp(pattern, "i");
  let matches = 0;
  // TD-86（D2 A1）：每 run 只记首个命中（与 text 路径的 break 语义一致——schema 不暗示全量）。
  const matchRows = [];
  for (const file of jsonlFiles) {
    const runId = basename(file, ".jsonl");
    const events = await readTranscript(file);
    for (const event of events) {
      // 第 312 批修订：Owner 专用遥测事件先排除，不参与 Lead 的 runs grep 匹配。
      if (isOwnerOnlyTelemetryEvent(event)) continue;
      if (re.test(JSON.stringify(event))) {
        matchRows.push({ runId, type: event.type, ts: event.ts ?? null });
        matches += 1;
        break;
      }
    }
  }
  // TD-86（D2 A1）：--format json 输出 {pattern, matched, matches}。
  if (options.format === "json") {
    console.log(JSON.stringify({ pattern, matched: matches, matches: matchRows }, null, 2));
    return;
  }
  for (const m of matchRows) {
    console.log(`${m.runId}\t${m.type}\t${m.ts ?? ""}`);
  }
  console.log(`Matched ${matches} run(s)`);
}

export async function runsScorecardCommand(args, config) {
  const options = parseOptions(args);
  const runDir = resolve(options.runDir ?? config.runDir);
  const [runId] = args.filter((a) => !a.startsWith("--"));
  if (!runId) {
    throw new Error("runs scorecard requires <runId>");
  }
  // R18 (TD-128 W1)：runId join 前过 isValidRunId（与上方 runs metrics 同款接线，
  // loadRun 同款 fixed-safe 文案）。
  if (!isValidRunId(runId)) {
    throw new Error("runId is malformed (expected a run id: letters, digits, underscore, hyphen)");
  }
  const filePath = resolveTranscriptPath(runDir, runId);
  const events = await readTranscript(filePath);
  // R18 (TD-128 W1)：scorecard 事实读取经 boundReportScope 收窄到本 run 信封
  // （首条纪律——与修复前 events.find 的首条序语义一致）：本 run 无自身
  // scorecard.checked 时，外 run 尾条不再伪造出一份 scorecard 报告；reason 推
  // 断的 run.started 读取同款绑定。全无信封 legacy transcript 保持既有读法
  // （boundReportScope 单一定义处的降级选择）。
  const scope = boundReportScope(events, runId);
  const scEvent = scope
    ? findFirstBound(scope, "scorecard.checked", runId)
    : events.find((e) => e.type === "scorecard.checked");
  if (!scEvent) {
    const started = scope
      ? findFirstBound(scope, "run.started", runId)
      : events.find((e) => e.type === "run.started");
    const reason = started?.scorecardConfigured ? "failed_before_scorecard" : "no_rules";
    if (options.format === "json") {
      console.log(JSON.stringify({ runId, scorecard: null, reason }, null, 2));
      return;
    }
    console.log(`runId:      ${runId}`);
    console.log(`scorecard:  (none — ${reason === "failed_before_scorecard" ? "run failed before scorecard gate" : "run had no scorecard rules"})`);
    return;
  }
  if (options.format === "json") {
    console.log(JSON.stringify({ runId, ...scEvent }, null, 2));
    return;
  }
  console.log(`runId:      ${runId}`);
  console.log(`passed:     ${scEvent.passed ? "yes" : "no"}`);
  for (const c of scEvent.checks ?? []) {
    const mark = c.passed ? "✔" : "✖";
    console.log(`  ${mark} ${c.name}: ${c.evidence}${c.detail ? ` — ${c.detail}` : ""}`);
  }
}

/**
 * M8-3 故障诊断：runs diagnose <runId>。诊断证据只给事实；nextStep 是固定提示，
 * 重试、换 worker、接管或放弃由 Lead 决定。详见 src/diagnosis.js 铁律。
 */
export async function runsDiagnoseCommand(args, config) {
  const options = parseOptions(args);
  const runDir = resolve(options.runDir ?? config.runDir);
  const [runId] = args.filter((a) => !a.startsWith("--"));
  if (!runId) {
    throw new Error("runs diagnose requires <runId>");
  }
  // M9-5A: diagnosis delegated to shared application service. CLI prints the
  // existing JSON/text output (raw factual evidence for human/ops/debug).
  // code 只接受类别配对的闭集事实码，绝不回显原始错误；nextStep 按 CLI 面渲染。
  const d = await getRunDiagnosis({ runId, runDir, surface: "cli" });
  if (options.format === "json") {
    // CLI JSON shape: {runId, state, terminal, category, code, evidence, nextStep?} —
    // state/terminal 自 2026-10-02 起补入（脚本消费者读 category:"none" 时原先
    // 分不清非终态与已完成——F-A 实证；additive，MCP 面独立不受影响）。
    console.log(JSON.stringify({
      runId: d.runId, state: d.state, terminal: d.terminal, category: d.category, code: d.code ?? null, evidence: d.evidence,
      ...(typeof d.nextStep === "string" ? { nextStep: d.nextStep } : {}),
    }, null, 2));
    return;
  }
  console.log(`runId:    ${d.runId}`);
  console.log(`category: ${d.category}`);
  if (d.code) {
    console.log(`code:     ${d.code}`);
  }
  if (d.evidence.length > 0) {
    console.log(`evidence:`);
    for (const e of d.evidence) {
      console.log(`  [${e.eventType}] ${e.fact}`);
    }
  } else if (d.category === "none") {
    // TD-200①（2026-10-02 前置盘点收口）：服务本就返回 terminal/state——非终态
    // run 曾被误称 "run completed successfully"（category none 只说明无失败事实，
    // 不说明已完成）。
    if (d.terminal) {
      console.log(`(no failure to diagnose — run completed successfully)`);
    } else {
      // 会审措辞（auditor）：不带"等终态再诊"尾巴——运行中出现新失败事实同样值得复诊。
      console.log(`(no failure to diagnose yet — run not terminal (state: ${d.state}))`);
    }
  } else {
    console.log(`(no concrete evidence signal; review transcript manually)`);
  }
  if (typeof d.nextStep === "string") {
    console.log(`nextStep: ${d.nextStep}`);
  }
}

/**
 * M8-2 实时仪表盘：单一视图聚合所有 run 的状态/token/费用/证据，异常标红。
 * 🟢 工具域：只读聚合，绝不 retry/stop/改状态。省 Lead 在多命令间轮询的精力。
 * 支持：--watch N（N 秒重刷）/ --format json / --agent <id> 过滤 / --latest N 取最近 N 个。
 */
export async function runsDashboardCommand(args, config) {
  // 第 145a 批：`runs dashboard --web` 退役——固定文案、非零退出（`wao ask` 同款）。
  // 在 parseOptions 之前按原始参数判定：`--web` 不再是一个"已实现"的旗标，帮助行也删了。
  if (args.includes("--web")) throw new Error(RUNS_DASHBOARD_WEB_RETIRED_MESSAGE);
  const options = parseOptions(args);

  // 不带 --web 的文本仪表盘一字不动（--watch / --format json / --agent / --latest）。

  const runDir = resolve(options.runDir ?? config.runDir);
  const agentFilter = options.agent;
  const latestN = options.latest ? Number(options.latest) : null;
  const watchSec = options.watch ? Number(options.watch) : null;
  const asJson = options.format === "json";

  const renderOnce = async () => {
    const jsonlFiles = await loadRunOnlyFiles(runDir);
    let runs = await Promise.all(
      jsonlFiles.map(async (f) => ({
        runId: basename(f, ".jsonl"),
        events: await readTranscript(f),
      })),
    );
    if (agentFilter) runs = runs.filter((r) => r.events[0]?.agentId === agentFilter);
    if (latestN && latestN > 0) {
      // R20-C（TD-128 M3 残余，双席终审清点）：--latest 排序键 = 各 run 自身
      // 【绑定】事件的末条 ts（文件名 stem 即权威 runId，与上方 buildDashboard/
      // summary 的 boundReportScope 收窄同款）——外 run 远期尾条不再顶掉行序。
      // legacy 全无信封文件保持历史末事件 ts 排序；零绑定事件 → "" 排尾（无
      // 可归属年龄，不顶序）。
      runs = runs
        .map((r) => {
          const scope = boundReportScope(r.events, r.runId) ?? r.events;
          const visible = scope.filter((event) => !isOwnerOnlyTelemetryEvent(event));
          return { r, ts: visible.at(-1)?.ts ?? "" };
        })
        .sort((a, b) => b.ts.localeCompare(a.ts))
        .slice(0, latestN)
        .map((x) => x.r);
    }
    // TD-83：读 .wao/pipeline/ 下的阶段声明，注入 dashboard（pipeline 进度曝光）。
    // .wao/ 未 init 时静默跳过（count:0），不阻塞 dashboard。
    // 决定 0111：pipeline/ 是状态槽位——经 getWaoStateDir 读（链接工作树里=主工作树）。
    let stageProgress = null;
    const cwd = resolveTargetCwd(options);
    const waoDir = getWaoStateDir(cwd, { explicit: options.stateDir, configured: config.stateDir });
    try {
      const stageSummary = await summarizeStages(waoDir);
      stageProgress = {
        declared: [...stageSummary.declared].sort((a, b) => a - b),
        count: stageSummary.count,
      };
    } catch { /* .wao/ 未 init——pipeline 进度留空 */ }
    const dash = buildDashboard(runs, stageProgress);
    if (asJson) {
      console.log(JSON.stringify(dash, null, 2));
      return;
    }
    if (dash.rows.length === 0) {
      console.log("No runs found.");
      return;
    }
    const tableRows = dash.rows.map((row) => {
      const ti = row.tokens?.input ?? 0;
      const to = row.tokens?.output ?? 0;
      return {
        runId: row.runId,
        agentId: row.agentId,
        state: row.state,
        tokens: `${ti}/${to}`,
        cost: row.costUsd !== undefined ? `$${row.costUsd.toFixed(4)}` : "-",
        evidence: row.evidence,
        age: row.ageMs !== undefined ? formatDuration(row.ageMs) : "-",
        flag: row.flagged ? "  ⚠" : "",
      };
    });
    const widths = {
      runId: Math.max("RUN_ID".length, ...tableRows.map((r) => r.runId.length)),
      agentId: Math.max("AGENT".length, ...tableRows.map((r) => r.agentId.length)),
      state: Math.max("STATE".length, ...tableRows.map((r) => r.state.length)),
      tokens: Math.max("TOKENS(i/o)".length, ...tableRows.map((r) => r.tokens.length)),
      cost: Math.max("COST".length, ...tableRows.map((r) => r.cost.length)),
      evidence: Math.max("EVIDENCE".length, ...tableRows.map((r) => r.evidence.length)),
    };
    console.log(`${"RUN_ID".padEnd(widths.runId)} ${"AGENT".padEnd(widths.agentId)} ${"STATE".padEnd(widths.state)} ${"TOKENS(i/o)".padEnd(widths.tokens)} ${"COST".padEnd(widths.cost)} ${"EVIDENCE".padEnd(widths.evidence)} AGE`);
    for (const row of tableRows) {
      console.log(`${row.runId.padEnd(widths.runId)} ${row.agentId.padEnd(widths.agentId)} ${row.state.padEnd(widths.state)} ${row.tokens.padEnd(widths.tokens)} ${row.cost.padEnd(widths.cost)} ${row.evidence.padEnd(widths.evidence)} ${row.age}${row.flag}`);
    }
    const s = dash.summary;
    console.log(`[summary] total=${s.total} running=${s.running} flagged=${s.flagged} cost=$${s.totalCost.toFixed(4)}`);
    // TD-83：pipeline 阶段进度行——让"跳过 spec/plan/汇总/总结"对用户可见（曝光机制）。
    if (s.stageProgress.count > 0 || s.stageProgress.declared.length === 0) {
      const stageNames = ["", "spec", "plan", "派发", "验收", "汇总", "总结"];
      const line = [1, 2, 3, 4, 5, 6]
        .map((n) => `[${n}]${stageNames[n]}${s.stageProgress.declared.includes(n) ? "✓" : "—"}`)
        .join(" ");
      console.log(`[pipeline] ${line}`);
    }
  };

  await renderOnce();
  // --watch N：定时重刷（Lead 用 Ctrl-C 退出）。不做 top 式常驻进程（用户已否决）。
  if (watchSec && watchSec > 0) {
    // 定时器保持进程存活（不 unref）；下面的 never-resolving Promise 是双保险，
    // 确保 setInterval 的回调持续触发直到 SIGINT。Ctrl-C 退出。
    const timer = setInterval(renderOnce, watchSec * 1000);
    await new Promise(() => {});
    clearInterval(timer);
  }
}
