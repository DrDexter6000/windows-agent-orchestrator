#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { isEntryModule } from "./entryPoint.js";
// M12-8F: trusted installation-root resolver. Only the global `wao` bin opts in
// (via WAO_INSTALL_ROOT); the legacy `npm run cli` path keeps cwd resolution.
import { readInstallRoot, resolveConfigPath, rebaseConfigPaths } from "./installRoot.js";
import { checkNodeVersion } from "./nodeVersionGuard.js";
// TD-98 阶段 1：registry 命令族拆到 src/commands/（行为不变，纯搬迁）。
import { registryCommand } from "./commands/registry.js";
// TD-98 阶段 2b：runs 命令族拆到 src/commands/runs.js（行为不变，纯搬迁）。
import { runsCommand, buildDashboard, runsDashboardCommand } from "./commands/runs.js";
// M12-8F: top-level `dashboard` 命令族（人类 Owner 启动器，wao dashboard）。
import { dashboardCommand } from "./commands/dashboard.js";
// TD-98 阶段 2c：worktree 命令族拆到 src/commands/（行为不变，纯搬迁）。
import { worktreeCommand } from "./commands/worktree.js";
// TD-98 阶段 2d：wao + doctor 命令族拆到 src/commands/（行为不变，纯搬迁）。
import { waoCommand, resolveArtifactPath, WAO_SUBCOMMANDS } from "./commands/wao.js";
// TD-98 阶段 2e-1a：只读 observe 命令族（status/tail/collect）拆到 src/commands/observe.js。
import { statusCommand, tailCommand, collectCommand } from "./commands/observe.js";
// TD-98 阶段 2e-1b：stop 命令拆到 src/commands/stop.js（杀进程 + verification + alert，非只读）。
import { stopCommand } from "./commands/stop.js";
// TD-98 阶段 2e-2：retry/resume 命令拆到 src/commands/lifecycle.js。
import { retryCommand, resumeCommand } from "./commands/lifecycle.js";
// TD-98 阶段 2e-3：run 命令族（runCommand/runAndWait + scorecard helper
// + spawnBackgroundRunner）拆到 src/commands/run.js。
import { runCommand, runAndWait } from "./commands/run.js";
// M10 P0-1: mcp bind/status/unbind 命令族（项目级 workspace activation）。
import { mcpCommand } from "./commands/mcp.js";
// 决定 0107：skill link/unlink 命令族（技能槽位 junction 的唯一改动口子）。
import { skillCommand } from "./commands/skill.js";
// M11-2B: playbook list/show 命令族（Lead Playbook Catalog 只读 CLI 适配）。
// 纯 CLI 适配：argv/format/console，数据逻辑委托 ../application/playbookCatalog.js。
import { playbookCommand } from "./commands/playbook.js";
// M13-r1（决定 0039）：consult run/show 命令族（多席只读会审 CLI 适配）。
// 纯 CLI 适配：数据逻辑委托 ../application/consultService.js。
import { consultCommand } from "./commands/consult.js";
// TD-250（决定 0056）：serve status/sweep/recycle 命令族（kimi-web worker serve
// 维护；数据逻辑委托 application/serveMaintenance.js + backends/kimiServeOps.js）。
import { serveCommand } from "./commands/serve.js";
// 本机反馈收件箱（宿主项目 Lead 报 WAO 缺陷，本机处理）：纯 CLI 适配，
// 数据逻辑委托 application/feedbackInbox.js（收件箱根从代码位置解析，不看 cwd）。
import { feedbackCommand } from "./commands/feedback.js";
// 决定 0115：wao manual 命令族（在任何目录按页/按节读使用手册）：纯 CLI 适配，
// 数据逻辑委托 application/manual.js（手册根从代码位置解析，不看 cwd）。
import { manualCommand } from "./commands/manual.js";
// P4-乙 Phase 1a：help 文本抽到 src/cliHelp.js（命名导出 HELP_TEXT，字节不变）。
// 生成器（scripts/gen-surface.mjs）只 import 这个小模块，不必加载整个 CLI；
// CLI 打印的仍是同一份 SSOT。
// TD-494：+RUN_USAGE_TEXT / hasHelpFlag / formatScopedHelp——子命令带 --help/-h
// 的统一拦截（scoped help），副作用命令查帮助不再落盘。
import {
  HELP_TEXT, SPAWN_RETIRED_MESSAGE, WAO_ASK_RETIRED_MESSAGE,
  RUN_USAGE_TEXT, hasHelpFlag, formatScopedHelp,
} from "./cliHelp.js";
// v0.2.0（决定 0038）：CLI 版本常量，单一来源 package.json（同 MCP SERVER_VERSION）。
import { WAO_VERSION } from "./version.js";
// TD-319：CLI 报错输出口统一渲染——配置值里混进的控制字符显示为转义写法，
// 不能在报错里伪造一行（有意分行的报错由 linesError 的 lines 逐行转义）。
import { renderErrorText } from "./safeText.js";
// TD-98 阶段 2a/2b/2c/2e：parseOptions/loadPrompt/displayModel/resolveTargetCwd
// 抽到 commands/shared.js，消除 commands/*.js 对 cli.js 的反向依赖。
// cli.js re-export 以保持 test/cli.test.js 的 `from "../src/cli.js"` 导入行不变。
// M9-0: extractFlag removed (dead import); displayModel SSOT is in application/registryInventory.js.
import { parseOptions, loadPrompt, displayModel, resolveTargetCwd } from "./commands/shared.js";
// Re-export：保持外部 import 路径（test/cli.test.js）不变。
export { parseOptions, loadPrompt, displayModel, resolveTargetCwd };
// buildDashboard / runsDashboardCommand 从 runs.js re-export（test/cli.test.js 依赖）。
export { buildDashboard, runsDashboardCommand };
// resolveArtifactPath 从 wao.js re-export（原 cli.js export，保持符号可见）。
export { resolveArtifactPath };
// statusCommand / collectCommand 从 observe.js re-export（test/isolation-infra/cli.test.js 与 cli-runs.test.js 依赖）。
export { statusCommand, collectCommand };
// runCommand / runAndWait 从 run.js re-export（test/isolation-infra/cli.test.js 与 cli-runs.test.js 依赖）。
export { runCommand, runAndWait };

const hardcodedDefaults = {
  registry: "config/agents.json",
  runDir: "runs",
  pollInterval: 5000,
  waitTimeout: null,
  timeout: 30000,
  defaultIsolation: "none",
  stateDir: ".wao",
};

async function loadConfig() {
  // M12-8F: when the global `wao` bin opts in via WAO_INSTALL_ROOT, config/
  // default.json and the WAO-owned relative state paths (runDir/registry) anchor
  // at the trusted install root — never the caller cwd. Legacy `npm run cli`
  // (no env) keeps process.cwd() resolution byte-for-byte (installRoot === null).
  const installRoot = readInstallRoot();
  const configPath = resolveConfigPath("config/default.json", installRoot);
  if (!existsSync(configPath)) return rebaseConfigPaths({ ...hardcodedDefaults }, installRoot);
  try {
    const raw = await readFile(configPath, "utf8");
    return rebaseConfigPaths({ ...hardcodedDefaults, ...JSON.parse(raw) }, installRoot);
  } catch {
    return rebaseConfigPaths({ ...hardcodedDefaults }, installRoot);
  }
}

let configCache = null;
async function getConfig() {
  if (!configCache) configCache = await loadConfig();
  return configCache;
}

// _doctorParseSmoke / whichCli 已移至 src/commands/doctor.js（TD-98 阶段 2d，
// 随 doctor 族搬迁）。

// TD-98 阶段 2c：newRunManager / resolveIsolateFlag / backendFor 已移至 commands/shared.js。
// cli.js 不再直接用 newRunManager/resolveIsolateFlag（run 已迁出）；
// commands/run.js 等从 shared.js import 使用。

async function main(argv) {
  // TD-40：启动校验 Node 版本——受支持区间只在 src/nodeVersionGuard.js 判定，此处不复制规则。
  // help 例外（用户始终能查帮助），其余命令在不受支持的版本上拒绝并给出支持区间。
  // WAO_SKIP_VERSION_GUARD=1 绕过（仅测试用：测试在任意 Node 上跑，不依赖真实进程隔离）。
  const [firstArg] = argv;
  // TD-494：裸 help/--help/-h 保持原语义（完整帮助页）；子命令带 --help/-h
  // （hasHelpFlag）同属帮助请求——version guard 豁免一致，用户始终能查帮助。
  const bareHelp = !firstArg || firstArg === "help" || firstArg === "--help" || firstArg === "-h";
  const isHelp = bareHelp || hasHelpFlag(argv);
  // v0.2.0（决定 0038）：version 与 help 同类例外——用户始终能查版本，
  // 不被 Node 版本 guard 拦（guard 拦的是会真跑 worker 的命令）。
  const isVersion = firstArg === "version" || firstArg === "--version";
  if (!isHelp && !isVersion && process.env.WAO_SKIP_VERSION_GUARD !== "1") {
    const guard = checkNodeVersion(process.version);
    if (!guard.ok) {
      console.error(`WAO 拒绝启动：${guard.reason}`);
      console.error("（进程隔离依赖 Node 内置的 Windows Job Object；详见 docs/02-architecture.md §4.3）");
      process.exitCode = 1;
      return;
    }
  }
  const config = await getConfig();
  const [command, ...rest] = argv;
  if (!command || command === "help" || command === "--help" || command === "-h") {
    printHelp();
    return;
  }
  // TD-494：子命令带 --help/-h（-- 之前、非文本值旗标的值）→ 打印帮助 exit 0，
  // 零副作用（写文件/派进程都不发生）。已有专门用法页的命令按原样交给其处理面
  // （run 用法页 / consult 用法页 / wao key 用法页），输出逐字不变；其余命令从
  // HELP_TEXT 按最长前缀取 scoped 帮助，未知命令回退完整帮助页。
  if (hasHelpFlag(argv)) {
    if (command === "run") {
      // run --help 与 run <agentId> --help 都安全打印用法页，不派发（--help 在
      // run 之后非首位时原本会被 parseOptions 吞掉进而尝试派发）。
      console.log(RUN_USAGE_TEXT);
      return;
    }
    if (command === "consult"
      && (rest[0] === undefined || rest[0] === "--help" || rest[0] === "-h" || rest[0] === "help")) {
      // consultCommand 原有用法页（逐字不变）；更深的形态（consult run --help）走 scoped。
      await consultCommand(rest, config);
      return;
    }
    const keyTail = command === "wao" && rest[0] === "key" ? rest.slice(1) : command === "key" ? rest : null;
    if (keyTail !== null
      && (keyTail[0] === "--help" || keyTail[0] === "-h"
        || (keyTail[0] === "set" && keyTail.length === 2 && (keyTail[1] === "--help" || keyTail[1] === "-h")))) {
      // waoKeyCommand 原有用法页（逐字不变）；key set <名> --help 等其余形态走 scoped。
      await waoCommand(command === "key" ? ["key", ...rest] : rest, config);
      return;
    }
    console.log(formatScopedHelp(argv, WAO_SUBCOMMANDS));
    return;
  }
  if (isVersion) {
    // v0.2.0（决定 0038）：版本号单一来源 package.json（src/version.js），
    // 与 MCP serverInfo 同源；输出裸 semver 便于脚本消费。
    console.log(WAO_VERSION);
    return;
  }
  if (command === "registry") {
    await registryCommand(rest, config);
    return;
  }
  if (command === "spawn") {
    throw new Error(SPAWN_RETIRED_MESSAGE);
  }
  if (command === "retry") {
    await retryCommand(rest, config);
    return;
  }
  if (command === "resume") {
    await resumeCommand(rest, config);
    return;
  }
  if (command === "run") {
    await runCommand(rest, config);
    return;
  }
  if (command === "status") {
    await statusCommand(rest, config);
    return;
  }
  if (command === "tail") {
    await tailCommand(rest, config);
    return;
  }
  if (command === "collect") {
    await collectCommand(rest, config);
    return;
  }
  if (command === "stop") {
    await stopCommand(rest, config);
    return;
  }
  if (command === "runs") {
    await runsCommand(rest, config);
    return;
  }
  if (command === "dashboard") {
    await dashboardCommand(rest, config);
    return;
  }
  if (command === "worktree") {
    await worktreeCommand(rest, config);
    return;
  }
  if (command === "ask") {
    throw new Error(WAO_ASK_RETIRED_MESSAGE);
  }
  if (command === "wao") {
    await waoCommand(rest, config);
    return;
  }
  if (command === "mcp") {
    await mcpCommand(rest, config);
    return;
  }
  if (command === "skill") {
    await skillCommand(rest, config);
    return;
  }
  if (command === "playbook") {
    await playbookCommand(rest, config);
    return;
  }
  if (command === "feedback") {
    await feedbackCommand(rest, config);
    return;
  }
  if (command === "manual") {
    await manualCommand(rest, config);
    return;
  }
  if (command === "consult") {
    await consultCommand(rest, config);
    return;
  }
  // TD-250（决定 0056）：kimi-web worker serve 维护命令族（手动；详见
  // src/commands/serve.js 头注释与 docs/usage/lanes.md「kimi 车道的 worker serve」）。
  if (command === "serve") {
    await serveCommand(rest, config);
    return;
  }
  // 顶层命令名命中 wao 命名空间子命令时按 `wao <sub>` 执行。顶层命令的分支在前，
  // 两侧名字不相交由测试钉住。
  if (WAO_SUBCOMMANDS.includes(command)) {
    await waoCommand([command, ...rest], config);
    return;
  }
  throw new Error(
    `Unknown command: ${command}. See --help for available commands; ` +
      `wao-namespace subcommands (doctor/onboarding/…) run as "wao <sub>".`
  );
}

// TD-98 阶段 1：registry 命令族已拆到 src/commands/registry.js（行为不变）。

// TD-98 阶段 2e-2：retry/resume 命令已移至 src/commands/lifecycle.js（上方 import）。


// TD-98 阶段 1：registryCheck/Validate 已拆到 src/commands/registry.js（行为不变）。

// TD-98 阶段 2e-3：run 命令族（spawnBackgroundRunner/loadScorecardFromTranscript/
// runCommand）已移至 src/commands/run.js（上方 import + re-export）。


// TD-98 阶段 2e-1a：只读 observe 命令族（statusCommand/tailCommand/collectCommand +
// describeActivity/summarizeToolInput/truncate/reconstructProcessEvent）已移至
// src/commands/observe.js（上方 import + re-export statusCommand/collectCommand）。
// stop/retry/resume/run 也已分别拆到 stop.js/lifecycle.js/run.js（TD-98 全部完成）。


// TD-98 阶段 2a：extractFlag/displayModel 已移至 commands/shared.js（上方 import）。

// TD-98 阶段 2e-1b：stop 命令（stopCommand + killProcessTree）已移至 src/commands/stop.js
//（上方 import）。stop 非只读——杀进程 + stop verification + alert，单独成族。


// TD-98 阶段 2b：runs 命令族（runsCommand + buildDashboard + runsDashboardCommand +
// list/summary/prune/grep/metrics/scorecard/diagnose + loadRunFiles + parseDuration）
// 已移至 src/commands/runs.js（上方 import + re-export；第 227 批起 loadRunFiles 在
// runsFiles.js、metrics 在 runsMetrics.js）。


// TD-98 阶段 2d：wao 命令族（waoCommand 派遣器 + waoDoctorCommand + waoInit/Handoff/Decision/
// Declare/Stage 子命令 + doctor 专用 helper）已移至 src/commands/wao.js + doctor.js。

// parseDuration 已移至 src/commands/runs.js（runs prune 专用 helper，随 runs 族搬迁）。

// loadRun 已移至 commands/shared.js（TD-98 阶段 2e-1a：status/tail/collect 迁出后，
// stop/retry 仍暂留 cli.js 继续共用 loadRun；上方 import）。

// backendFor 已移至 commands/shared.js（TD-98 阶段 2c：newRunManager 的后端选择器，随
// newRunManager 一起搬走；cli.js 不再直接调用）。

// loadScorecardRules / parseScorecardRules / runAndWait 已移至
// src/commands/run.js（TD-98 阶段 2e-3，随 run 族搬迁；上方 import + re-export runAndWait）。


// worktreeCommand 已移至 src/commands/worktree.js（TD-98 阶段 2c，随 worktree 族搬迁；上方 import）。


function printHelp() {
  console.log(HELP_TEXT);
}

// 只在本文件被当作入口运行时执行 main（`node src/cli.js`、`npm run cli`、全局 `wao`
// 都是）；被测试或别的模块 import 时不执行。判断不出来时照旧执行，CLI 不会静默失效。
if (isEntryModule(import.meta.url, { ifUnknown: true })) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(renderErrorText(error));
    process.exitCode = 1;
  });
}
