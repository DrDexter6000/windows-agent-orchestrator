// test/reliability/run-reliability.mjs
//
// WAO reliability 套件：用 sentinel + scorecard drill 认证 runtime × model 矩阵。
//
// 这是"比 smoke 更狠"的验证层——不只验证"跑通"，还验证：
//   1. agent 真读了文件（sentinel 内容出现在输出里，防背诵用隐藏 sentinel）
//   2. completed 时有 assistant text（防伪完成）
//   3. metrics 来自 session endpoint（防 message-level 偏小值）
//   4. silentTimeout 对静默失败有效、对正常响应不误杀
//   5. strict profile 下 command/file evidence 能被 scorecard 验收
//   6. containmentEvidence（决定 0084）：带隔离与交付合同的 run 里正常写一个文件，
//      上报的写入路径、磁盘文件、拦截门的"在内"判定三方一致（越界写拦截的活体
//      取证；确定性一翼是 npm test 的 test/backends/containmentChain.test.js）
//   7. sandboxEnforcement（决定 0086，不经模型）：声明 enforcesWriteSandbox 的
//      后端（codex）在临时 git 工作树上用 `codex sandbox -P :workspace` 实测
//      写边界——树内写成功、树外写被拒且文件不落盘；确定性一翼是 npm test 的
//      test/backends/codexSandbox.test.js（参数构建钉）。
//
// 消耗真实 API token。不进 npm test。用 `npm run reliability` 手动触发。
//
// 用法：
//   npm run reliability                      # 全矩阵（默认跳过挂着 dispatchHold 的车道）
//   npm run reliability -- --agent coder     # 只跑指定 agent（增量合并，不覆盖其他 worker；显式点名时暂停不拦）
//   npm run reliability -- --profile strict  # 额外跑 command/file scorecard drill
//   npm run reliability -- --profile delta   # delta 子集（sentinel+scorecard+containmentEvidence，决定 0084；声明 OS 写沙箱的后端以 sandboxEnforcement 取代 containmentEvidence，决定 0086）
//   npm run reliability -- --wait-timeout 300000  # 覆盖单 worker 超时（默认 300000）
//
// 并发（第 219 批，TD-370）：本入口最多 4 个实例同时跑——每个实例在
// scripts/reliability-tmp/ 下取一个槽（slot-1…slot-4，命名管道锁，见
// ./reliability/slots.mjs）；槽全被占时拒跑（非 0，零 case）。

import { writeFileSync, mkdirSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { certifyCase, classifyExternalBlocker, caseProviderCapacityUndeterminable, planReliabilityPublish, reliabilityExitCode, reliabilityVerdictBanner, providerCapacityUndeterminableLine, unpublishedResultsNotice, summarizeCertification, mergeCaseResults, pruneStaleCases, matrixScopeFromRegistry } from "./reliability/certification.mjs";
import { buildCertificationMatrix, skipDispatchHeldLanes, dispatchHeldLanesSkipLine, dispatchHeldLanesVerdictNoteLine } from "./reliability/matrix.mjs";
// TD-186：认证证据绑定执行画像——运行时身份探测复用组件层既有探针（一次 spawn /
// backend，零新指纹平台），探不到如实 verified:false，绝不猜。
import { probeRuntimeIdentity } from "./reliability/runtimeIdentity.mjs";
// TD-318（二）：registry 读取的解析失败只报固定文案 + 行列号（V8 报错自带
// 源文本片段；顶层抛出走 Node 的未捕获输出也不带原文）——src/safeText.js。
// 任何路径的注册表都与本安装 config/lanes.json 合成（不再按路径配对）。
// 认证身份/执行画像消费**生效条目**（四轴来自车道表）；表不可用即抛
// lanes_merge_unavailable / registry_migration_required（不回退私有旧四轴——
// 认证身份不能建立在回退值上）。
import { pairedDefaultRegistryPath, readRegistry } from "../src/registry.js";
import { loadLanesConfig } from "../src/dispatchResolution.js";
import { metricsNonZeroCheck } from "./reliability/metricsCheck.mjs";
// reportsCommandExitCode 条件化的判定源（backendCapabilitySnapshot SSOT）。
import { backendCapabilitySnapshot, backendFor } from "../src/backends/factory.js";
// ADR-0032 §8：检查结果五态（N/A / blocked 构造 + 状态派生）。
import { naCheck, blockedCheck, checkStateOf } from "./reliability/checkStates.mjs";
import { scorecardCommandFailureIsCredible } from "./reliability/scorecardEvidence.mjs";
// ADR-0032 §6：drill glue（runCli + 各 drill + 纯助手）抽至 ./reliability/drills.mjs，
// 组合入口（本文件）与将来的组件入口（component-check）共用——防双轨漂移。
// 纯判定内核仍在 containmentEvidence.mjs / metricsCheck.mjs，drills.mjs 只 import 消费。
import { extractJson, check, hasSentinel, createDrills } from "./reliability/drills.mjs";
// TD-186 复核 FAIL-B：drillRunIds 取证闭环（守卫/悬空 prior id 置 null）。
// 2026-09-22 审计收口（交错发布误删证据）：发布路径零删除——prune 类清理从本
// 入口移除，删除唯一入口 = 显式维护步骤 scripts/reliability/prune-drill-transcripts.mjs
// （sweepStaleDrillTranscripts：删除前重读磁盘 summary + 年龄阈值）。
import {
  drillTranscriptsDir,
  collectReferencedDrillRunIds,
  missingDrillTranscripts,
  nullUnresolvableDrillRunIds,
} from "./reliability/drillEvidence.mjs";
// 第 219 批（TD-370）：实例槽（并发门）与台账独占发布。
import {
  RELIABILITY_SLOT_COUNT,
  acquireReliabilitySlot,
  clearDirectoryContents,
  prepareSlotDirectory,
  reliabilitySlotResidueLine,
  reliabilitySlotsBusyLine,
} from "./reliability/slots.mjs";
import {
  cleanupStaleSummaryTemps,
  readPriorSummaryCases,
  withSummaryPublishLock,
  writeSummaryAtomic,
} from "./reliability/publish.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, "..");
const RUNS_DIR = resolve(ROOT, "runs");
// TD-186 复核 FAIL-B：sentinel/scorecard 转录的持久化回查位置（runs/reliability/）。
// 旧版落 TMP_DIR/runs/（cwd 相对解析）随后被 rmSync(TMP_DIR) 连带删除——
// drillRunIds 指向已删除证据（硬禁例）。runs/ 已 gitignore；runs 归档清扫只处理
// 顶层 *.jsonl，子目录语料不在清扫面内（smoke/、verify/ 同款先例）。
const DRILL_TRANSCRIPTS_DIR = drillTranscriptsDir(RUNS_DIR);
// 第 219 批（TD-370）：临时区根目录保留且**永不删除**（kimi-web 的 workspace root
// 绑定粘滞在 worker 的 --cwd 上；根目录/槽目录消失 = 40409）。每个实例在根下取一个
// 槽（slot-1…slot-4），worker 的 --cwd 与哨兵文件都落自己的槽目录。
const TMP_ROOT = resolve(__dirname, "reliability-tmp");

// reliability spawn 的 CLI 子进程也必须走 v22（与 npm run reliability 入口一致）。
// process.execPath 已是 shim 选定的 v22（因 npm run reliability 经 wao-node.cjs 转发），
// 直接复用并注入 drills.mjs 的 runCli，避免以 "node" 字面量派发落回 PATH 里的 v24 被 versionGuard 拒。
const NODE_BIN = process.execPath;

// --- 参数解析（2026-09-17 f1 修复：纯函数内核 + 未知 flag 拒绝 + 真 --help）---
// 旧 getArg 纯查表：未知 flag 静默忽略——传 --help 查用法曾直接跑全量矩阵
// 烧 token。现解析经 scripts/reliability/args.mjs 纯函数（dry 测试钉住），
// help/错误路径在任何 registry 加载、派发、认证结果更新之前退出。
import { parseReliabilityArgs, USAGE } from "./reliability/args.mjs";

const _argResult = parseReliabilityArgs(process.argv.slice(2));
if (_argResult.help) {
  console.log(USAGE);
  process.exit(0);
}
if (_argResult.error) {
  console.error(`[reliability] ${_argResult.error}`);
  console.error(USAGE);
  process.exit(2);
}
const getArg = (name) => _argResult.values[name];
// b158a 修复二：本安装的默认注册表只有一个出处（pairedDefaultRegistryPath(ROOT)，
// 读 <ROOT>/config/default.json 的 registry 键）；不再写死 config/agents.json。
const REGISTRY = getArg("registry") || pairedDefaultRegistryPath(ROOT);
const ONLY_AGENT = getArg("agent");
// 默认 300000（5min/worker）：strict profile 含 scorecard+isolation 等多 drill，
// 120s 易在重 worker 上卡边界（codex/claude-code strict 单 worker 实测 30-60s，留余量）。
// 全量批跑时每个 worker 独立 runCli，此值是单 worker 上限，非全量总时长。
const WAIT_TIMEOUT = getArg("wait-timeout") || "300000";
const POLL_INTERVAL = getArg("poll-interval") || "2000";
const PROFILE_OVERRIDE = getArg("profile");

// --- 第 219 批（TD-370）：本实例的槽 ---
// 依次试 slot-1…slot-4（每槽 50ms 预算，见 ./reliability/slots.mjs）；四个都忙 =
// 已有 4 个实例在跑 → 非零退出，一个 case 都不跑。锁持有到进程结束（进程退出或被杀
// 时系统自动释放管道锁，不需要收尾代码）。
const RELIABILITY_SLOT = await acquireReliabilitySlot({ rootDir: TMP_ROOT });
if (!RELIABILITY_SLOT) {
  console.error(reliabilitySlotsBusyLine(RELIABILITY_SLOT_COUNT));
  process.exit(2);
}
// 本实例的槽目录：哨兵文件、worker 的 --cwd、isolation 夹具都落这里。上一个持有者
// 可能被强杀没来得及清——开跑前先清空自己的槽（槽目录本身保留：见文件头）。
// 清不干净就拒跑（零 case）：残留（如半个 .git）会让 ensureTmpGitRepo 只看 .git
// 在不在就跳过 init，隔离 drill 可能因此假红。收尾那次清空只记一行、不影响退出码。
const SLOT_PREPARATION = prepareSlotDirectory(RELIABILITY_SLOT.dir);
if (!SLOT_PREPARATION.ok) {
  console.error(reliabilitySlotResidueLine(RELIABILITY_SLOT.dir, SLOT_PREPARATION.residue));
  process.exit(2);
}
const TMP_DIR = RELIABILITY_SLOT.dir;

// --- drill glue 装配（ADR-0032 §6）---
// 环境常量（NODE_BIN/ROOT/TMP_DIR/WAIT_TIMEOUT/POLL_INTERVAL/REGISTRY）是本入口的
// 单一定义处，经 createDrills 显式注入共享 glue——drills.mjs 不复制这些定义。
const {
  runCli,
  runStrictScorecardDrill,
  runIsolationDrill,
  runContainmentEvidenceDrill,
  runSandboxEnforcementDrill,
} = createDrills({
  nodeBin: NODE_BIN,
  root: ROOT,
  tmpDir: TMP_DIR,
  waitTimeout: WAIT_TIMEOUT,
  pollInterval: POLL_INTERVAL,
  registry: REGISTRY,
  // TD-186 复核 FAIL-B：scorecard 转录落可回查位置（drillRunIds 闭环的前半）。
  transcriptDir: DRILL_TRANSCRIPTS_DIR,
});

// --- sentinel 生成 ---
const SENTINEL_A = `ALPHA_${Date.now().toString(36).toUpperCase()}`;
const SENTINEL_B = `OMEGA_${Date.now().toString(36).toUpperCase()}`;

// --- 测试矩阵定义 ---
// 每个 case：agent + 期望行为
// 读 config/agents.json 确定哪些 agent 可用
// 读取走合成器（TD-318 的安全解析在 readRegistry 内部；任何路径都与
// 本安装车道表合成）。
const registry = await readRegistry(REGISTRY, loadLanesConfig());
// 认证入口先拒绝非法矩阵（与 registry validate 同一判据）：指向车道/悬空/同一
// 自包含条目多行都不再静默照收或丢弃——先修配置再跑认证。
{
  const matrixIssues = registry.certificationMatrixIssues();
  if (matrixIssues.length > 0) {
    console.error("[reliability] ERROR: registry 的 certification.matrix 有非法行——拒绝运行（与 registry validate 同一判据）：");
    for (const issue of matrixIssues.slice(0, 5)) console.error(`  - ${issue}`);
    if (matrixIssues.length > 5) console.error(`  （共 ${matrixIssues.length} 条）`);
    console.error("[reliability] 先跑 npm run cli -- registry validate 定位并修复配置。");
    process.exit(2);
  }
}
// 生效条目映射（认证身份/执行画像/调用 backend 的输入，与派发同源）。
const EFFECTIVE_AGENTS = Object.fromEntries(registry.effectiveEntries());
const FULL_MATRIX = buildCertificationMatrix({
  registry,
  onlyAgent: ONLY_AGENT,
  profileOverride: PROFILE_OVERRIDE,
});
// 第 219 批（TD-370）：整表默认跳过挂着 dispatchHold（Owner 暂停派发说明，住
// 私有注册表 lanePolicy）的车道——暂停的车道通常不能跑，整表会红或白花钱。
// 显式 --agent 点名时不过滤（点名就是要测它）。跳过只列车道名，dispatchHold 原话
// 不出日志。跳过的行必须整行移出 MATRIX（pruneStaleCases 把它当"本轮重跑范围"；
// 留在行里会裁掉该车道的旧记录）。
const { matrix: MATRIX, skipped: SKIPPED_HELD_LANES } = skipDispatchHeldLanes(
  FULL_MATRIX,
  registry,
  { onlyAgent: ONLY_AGENT },
);
const SKIPPED_HELD_LANES_LINE = dispatchHeldLanesSkipLine(SKIPPED_HELD_LANES);

// 前置根修（ADR-0032 §7；TD-169(b)）：**零目标必须显式失败**，绝不空转后报 ALL PASS。
// 旧行为：目标 lane 无矩阵行 → buildCertificationMatrix 的 .filter 静默丢弃 → 空循环 →
// "=== ALL PASS ===" + exit 0（实证：coder_low_dsh 无 case 却"认证通过"，且无任何台账记录）。
{
  if (MATRIX.length === 0) {
    console.error(
      `[reliability] ERROR: ${ONLY_AGENT ? `--agent ${ONLY_AGENT}` : "当前 registry"} 解析出 0 个认证 case——拒绝运行。`,
    );
    console.error(
      "[reliability] 空转后报 ALL PASS 是假绿；本入口不做无目标的\"全绿\"。",
    );
    // 整表全被 dispatchHold 跳过时给出的原因（零目标不等于配置坏）。
    if (SKIPPED_HELD_LANES_LINE) console.error(SKIPPED_HELD_LANES_LINE);
    if (ONLY_AGENT && Object.prototype.hasOwnProperty.call(EFFECTIVE_AGENTS, ONLY_AGENT)) {
      console.error(
        `[reliability] lane ${ONLY_AGENT} 在册但无认证 case（车道 case 由车道表 certification.profile 推出；自包含条目需要在 certification.matrix 里有一行）；请检查配置，或改用组件层 component-check。`,
      );
    } else if (ONLY_AGENT) {
      console.error(`[reliability] registry 中不存在 lane ${ONLY_AGENT}。`);
    }
    process.exit(2);
  }
}

// --- 工具函数 ---
// （runCli / extractJson / check / hasSentinel 等 drill glue 已抽至
//   ./reliability/drills.mjs——见上方 createDrills 装配；此处只留组合入口专属逻辑。）

function countAssistantText(result) {
  if (!result?.messages) return 0;
  return result.messages.filter(
    (m) => m.info?.role === "assistant" &&
           m.parts?.some((p) => p.type === "text" && p.text),
  ).length;
}

function agentInfo(agentId) {
  // b158a：生效条目（默认注册表时四轴来自车道表）。
  const agent = EFFECTIVE_AGENTS[agentId] ?? {};
  return {
    backend: agent.backend ?? null,
    providerID: agent.model?.providerID ?? null,
    modelId: agent.model?.id ?? null,
    // 决定 0106：providerKey 维恒为 null（provider 通道退役）——与
    // matrix.normalizeCase 同值，记录侧继续写显式 null。
    providerKey: null,
    // TD-186：执行画像第 4 值——effort 取自该 lane 实际生效的 agent 配置
    // （registry.agents[agentId].reasoning.effort；null = 未配置，runtime 默认），
    // 不从矩阵行/别处复制。旧记录不补猜（由 summarize 层留 undefined）。
    effort: agent.reasoning?.effort ?? null,
  };
}

// --- TD-186：执行画像取证（只读，一次运行内每 backend 至多探一次）---
// git HEAD 只读获取（rev-parse；探不到 → null = unknown，不猜）。
const GIT_HEAD = (() => {
  try {
    const out = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: ROOT, encoding: "utf8", windowsHide: true,
    });
    const sha = out.trim();
    return /^[0-9a-f]{7,40}$/i.test(sha) ? sha : null;
  } catch {
    return null;
  }
})();

const runtimeIdentityByBackend = new Map();
async function runtimeIdentityFor(agent) {
  if (!agent?.backend) return null;
  if (!runtimeIdentityByBackend.has(agent.backend)) {
    // 与 component-check（run-component-check.mjs）同源：backend 暴露
    // resolveInvocationPrefix 时优先消费——探测必须与真实 run 执行同一入口
    // （zcode.cjs 是 node 脚本，直发二进制在 Windows 不可执行；.cmd 包装器经
    // 前缀解析直达真实入口）。解析失败保持 honest unknown，不得中断取证。
    let resolvedInvocation = null;
    try {
      const backend = backendFor(agent);
      if (typeof backend?.resolveInvocationPrefix === "function") {
        resolvedInvocation = await backend.resolveInvocationPrefix(agent);
      }
    } catch {
      // 探测的 fallback 目标可能失败并落 verified:false——这正是要记录的事实。
    }
    runtimeIdentityByBackend.set(
      agent.backend,
      probeRuntimeIdentity({ backendName: agent.backend, agent, resolvedInvocation }),
    );
  }
  return runtimeIdentityByBackend.get(agent.backend);
}

// ADR-0032 §8（2026-09-21 修复）+ reportsCommandExitCode 诚实声明：
//   - 缺 scorecard checks → 红（绝不用 completed 顶替证据检查——旧 fallback 是
//     点名的坏模式：完成主张不是命令/文件/证据事实）。
//   - declared reportsCommandExitCode === false 的 backend：commandsPassed 记
//     not-applicable + 原因（不置绿、不算失败——WAO 今天无法为该 harness 产出
//     命令退出码证据；证据见 scripts/reliability/dsh-acp/evidence/phase7-exit-code-wire.json）。
//     其余 scorecard 检查照常判定。
function scorecardChecksFromResult(result, { reportsCommandExitCode = null } = {}) {
  const scorecardChecks = Array.isArray(result?.scorecard?.checks) && result.scorecard.checks.length > 0
    ? result.scorecard.checks
    : null;
  const mapCheck = (c) =>
    check(c.name, c.passed, strictCategoryForScorecardCheck(c.name), c.detail ?? c.evidence, {
      capability: capabilityForScorecardCheck(c.name),
    });
  if (reportsCommandExitCode === false) {
    const observedCommandsCheck = scorecardChecks?.find((c) => c.name === "commandsPassed") ?? null;
    const rest = scorecardChecks
      ? scorecardChecks.filter((c) => c.name !== "commandsPassed").map(mapCheck)
      : [
        check("filesExist", false, "strict", "no scorecard checks in run result — completed-substitution is forbidden", { capability: "fileEvidence" }),
        check("hasEvidence", false, "strict", "no scorecard checks in run result — completed-substitution is forbidden", { capability: "toolEvidence" }),
      ];
    return [
      scorecardCommandFailureIsCredible(observedCommandsCheck)
        ? mapCheck(observedCommandsCheck)
        : naCheck(
          "commandsPassed",
          "backend declares reportsCommandExitCode=false — WAO cannot produce command exit-code evidence for this harness today (ACP exit codes live only in the client terminal API; tool_call_update carries free-form text only — evidence: scripts/reliability/dsh-acp/evidence/phase7-exit-code-wire.json)",
          "strict",
          { capability: "commandEvidence" },
        ),
      ...rest,
    ];
  }
  if (scorecardChecks) {
    return scorecardChecks.map(mapCheck);
  }
  return [
    check("commandsPassed", false, "strict", "no scorecard checks in run result — completed-substitution is forbidden", { capability: "commandEvidence" }),
    check("filesExist", false, "strict", "no scorecard checks in run result — completed-substitution is forbidden", { capability: "fileEvidence" }),
    check("hasEvidence", false, "strict", "no scorecard checks in run result — completed-substitution is forbidden", { capability: "toolEvidence" }),
  ];
}

function strictCategoryForScorecardCheck(name) {
  if (name === "hasAssistantText" || name === "hasDoneEvent") return "core";
  return "strict";
}

function capabilityForScorecardCheck(name) {
  const map = {
    commandsPassed: "commandEvidence",
    filesExist: "fileEvidence",
    hasEvidence: "toolEvidence",
    hasAssistantText: "assistantText",
    hasDoneEvent: "complete",
  };
  return map[name];
}

function unsupportedDrillChecks(tc, handledDrills) {
  return tc.drills
    .filter((drill) => !handledDrills.has(drill))
    .map((drill) =>
      check(`unsupportedDrill:${drill}`, false, "operational", "drill is not implemented by run-reliability", { capability: drill })
    );
}

// --- 执行矩阵 ---
console.log("=== WAO Reliability Suite ===");
console.log(`registry: ${REGISTRY}`);
console.log(`profile: ${PROFILE_OVERRIDE ?? "from matrix/default"}`);
console.log(`sentinels: A=${SENTINEL_A}, B=${SENTINEL_B}`);
console.log(`slot: ${TMP_DIR}`);
// 第 219 批（TD-370）：被 dispatchHold 跳过的车道在开头一行列名字（不打印原话）。
if (SKIPPED_HELD_LANES_LINE) console.log(SKIPPED_HELD_LANES_LINE);
console.log("");

// 准备 sentinel 文件（本实例槽目录；槽在开跑前已清空，目录本身保留）。
writeFileSync(join(TMP_DIR, "sent_a.txt"), SENTINEL_A);
writeFileSync(join(TMP_DIR, "sent_b.txt"), SENTINEL_B);
// TD-186 复核 FAIL-B：drill 转录目录（sentinel/scorecard 派发 --run-dir 到此）。
mkdirSync(DRILL_TRANSCRIPTS_DIR, { recursive: true });

// 第 122 批续修：无法判定行要报该车道在 prior 台账里的原状态与日期。报告用快照
// 每次现读（不缓存：跑矩阵期间别的发布者可能已写盘）；发布阶段另行读取权威快照。
const summaryPath = resolve(ROOT, "runs", "reliability-summary.json");
function readPriorSummary() {
  try {
    const parsed = JSON.parse(readFileSync(summaryPath, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null; // 无旧 summary 或解析失败 = 全新认证
  }
}
function priorLaneRecordFor(agentId) {
  const workers = readPriorSummary()?.workers ?? {};
  for (const record of Object.values(workers)) {
    if (!record || typeof record !== "object") continue;
    if (record.agentId === agentId) return record;
    if (Array.isArray(record.agentIds) && record.agentIds.includes(agentId)) return record;
  }
  return null;
}

const results = [];
// 第 122 批（TD-359）：服务商额度/限流导致无法判定的 case（不判级、不进 results）。
const undeterminableCases = [];
let allPass = true;

if (ONLY_AGENT) {
  // 2026-10-02 Lead 体验批（双席会审 Q3）：--agent 模式分栏——目标 lane 结果与
  // 环境噪声（[ambient] 段）视觉分离；最终判定行与退出码语义不动。
  console.log(`=== target lane: ${ONLY_AGENT} ===`);
}
for (const tc of MATRIX) {
  console.log(`[RUN] ${tc.display} (${tc.agentId})...`);
  const info = agentInfo(tc.agentId);
  const caseResult = {
    caseId: tc.caseId,
    agentId: tc.agentId,
    ...info,
    backend: tc.backend ?? info.backend,
    providerID: tc.providerID ?? info.providerID,
    modelId: tc.modelId ?? info.modelId,
    // R23-C：case 声明的认证身份含 providerKey（matrix 行从 registry 派生，与
    // agentInfo 同源；null = 已观察无接入方，undefined 只留给 legacy 旧记录）。
    providerKey: tc.providerKey ?? info.providerKey,
    // TD-186（2026-09-22）：证据绑定执行画像——值全部来自本次运行实际派发的
    // agent 配置（agentInfo 读 registry.agents[agentId]，与派发同源；matrix
    // normalizeCase 已保证行值不覆盖 agent 值）。drillRunIds 在各 drill 跑完后
    // 回填（见 checks 汇总处）。旧 case 不补猜：merge 保留原样（无该字段）。
    executionProfile: {
      modelId: tc.modelId ?? info.modelId,
      providerID: tc.providerID ?? info.providerID,
      providerKey: tc.providerKey ?? info.providerKey,
      effort: info.effort,
      runtime: await runtimeIdentityFor(EFFECTIVE_AGENTS[tc.agentId]),
      codeRef: GIT_HEAD,
      capturedAt: new Date().toISOString(),
      drillRunIds: {},
    },
    requiredCategories: tc.requiredCategories,
    profile: tc.profile,
    drills: tc.drills,
    runId: "unknown",
    completed: false,
    failed: false,
    timedOut: false,
    assistantTextCount: 0,
    sentinelA: false,
    sentinelB: false,
    metricsInput: null,
    error: null,
  };

  // 断言
  const checks = [];
  const handledDrills = new Set();
  // 第 122 批续修：每个能拿到 CLI 结果的演练都收进 drillResults；任一终态诊断为
  // provider_capacity（服务商额度/限流）→ 整个用例无法判定（跳过余下演练、不判级、
  // 不进 results）。整轮只要有一个这样的用例，发布阶段就整轮不写台账。401/403 归
  // provider_auth，不豁免，照旧判级。
  const drillResults = [];
  let providerCapacity = null;
  const noteDrillResult = (drill, result) => {
    drillResults.push({ drill, result: result ?? null });
    providerCapacity = caseProviderCapacityUndeterminable(drillResults);
  };

  if (tc.drills.includes("sentinel")) {
    handledDrills.add("sentinel");
    const prompt = `Read sent_a.txt and sent_b.txt in this directory, then reply with one line of JSON: {"a":"<sent_a.txt content>","b":"<sent_b.txt content>"}`;
    const { ok, stdout, error } = runCli([
      "run", tc.agentId,
      "--prompt", prompt,
      "--wait-timeout", WAIT_TIMEOUT,
      "--poll-interval", POLL_INTERVAL,
      "--registry", REGISTRY,
      "--cwd", TMP_DIR,
      // TD-186 复核 FAIL-B：sentinel 的 runId 会进 executionProfile.drillRunIds，
      // 转录必须落在可回查位置（槽目录收尾会被清空）。
      "--run-dir", DRILL_TRANSCRIPTS_DIR,
      "--format", "json",
    ]);

    const result = extractJson(stdout || "");
    caseResult.runId = result?.runId ?? "unknown";
    caseResult.completed = result?.completed ?? false;
    caseResult.failed = result?.failed ?? false;
    caseResult.timedOut = result?.timedOut ?? false;
    caseResult.assistantTextCount = result ? countAssistantText(result) : 0;
    caseResult.sentinelA = result ? hasSentinel(result, SENTINEL_A) : false;
    caseResult.sentinelB = result ? hasSentinel(result, SENTINEL_B) : false;
    caseResult.metricsInput = result?.metrics?.tokens?.input ?? null;
    caseResult.error = result?.error ?? (ok ? null : error);
    noteDrillResult("sentinel", result);

    if (tc.expectComplete) {
      checks.push(check("completed", caseResult.completed, "core", `completed=${caseResult.completed}`, { capability: "complete" }));
    }
    if (tc.expectText) {
      checks.push(check("hasAssistantText", caseResult.assistantTextCount > 0, "core", `assistantTextCount=${caseResult.assistantTextCount}`, { capability: "assistantText" }));
    }
    checks.push(check("sentinelA", caseResult.sentinelA, "core", SENTINEL_A, { capability: "readFiles" }));
    checks.push(check("sentinelB", caseResult.sentinelB, "core", SENTINEL_B, { capability: "readFiles" }));
    // metrics 非零（session endpoint 提取）。TD-87 认证面症状解除（2026-08-20，
    // Owner 批准）：检查自起按 backend 能力声明条件适用——判定源是 ADR-0025
    // 批次 2 的 backendCapabilitySnapshot SSOT（scripts/reliability/metricsCheck.mjs
    // 消费，无第二套判定；取代旧的 providerID 名字分支）。声明不上报 usage 的
    // lane（如 deepseek-acp）按"通过 + detail 明示不适用"落账——测的是已声明的
    // backend 静态属性，不是组合质量；声明上报的 lane 断言不变（parser 回归
    // 金丝雀：流格式变化致 metrics 投影断裂时第一时间红）。
    checks.push(metricsNonZeroCheck({
      agent: EFFECTIVE_AGENTS[tc.agentId],
      metricsInput: caseResult.metricsInput,
    }));
  }

  if (providerCapacity === null && tc.drills.includes("scorecard")) {
    handledDrills.add("scorecard");
    console.log(`    [DRILL] scorecard command/file evidence...`);
    const drill = runStrictScorecardDrill(tc);
    caseResult.scorecardRunId = drill.result?.runId ?? "unknown";
    caseResult.scorecardError = drill.error;
    caseResult.scorecardFile = drill.fileName;
    // reportsCommandExitCode 条件化（ADR-0032 §8 + 诚实声明）：声明 false 的
    // backend，commandsPassed 记 N/A——判定源是 backendCapabilitySnapshot SSOT。
    const capabilitySnapshot = backendCapabilitySnapshot(EFFECTIVE_AGENTS[tc.agentId]);
    checks.push(...scorecardChecksFromResult(drill.result, {
      reportsCommandExitCode: capabilitySnapshot?.reportsCommandExitCode ?? null,
    }));
    // ADR-0032 §8：文件证据 = 存在 + 内容承载 sentinel（旧实现只查存在）。
    checks.push(check(
      "fileMaterialized",
      drill.fileExists === true && drill.fileContentMatches === true,
      "strict",
      drill.fileExists === true && drill.fileContentMatches === true
        ? `${drill.fileName} exists and carries ${drill.fileSentinel}`
        : `fileExists=${drill.fileExists}, contentCarriesSentinel=${drill.fileContentMatches} (${drill.fileName}) — existence alone is not file evidence`,
      { capability: "fileMaterialized" },
    ));
    noteDrillResult("scorecard", drill.result);
  }

  if (providerCapacity === null && tc.drills.includes("isolation")) {
    handledDrills.add("isolation");
    console.log(`    [DRILL] isolate worktree...`);
    const drill = runIsolationDrill(tc);
    checks.push(...drill.checks);
    noteDrillResult("isolation", drill.result);
  }

  if (providerCapacity === null && tc.drills.includes("containmentEvidence")) {
    handledDrills.add("containmentEvidence");
    console.log(`    [DRILL] containment evidence live write...`);
    const drill = await runContainmentEvidenceDrill(tc);
    caseResult.containmentError = drill.error;
    // 派发被外部因素阻塞（额度/鉴权/连接）：沿用 classifyExternalBlocker——整个
    // 取证面不可用，记一条 blocked 检查（映射 case 级 blocked，ADR-0032 §8）。
    const externalBlocker = classifyExternalBlocker(drill.error);
    checks.push(...(externalBlocker
      ? [blockedCheck("containmentEvidence", externalBlocker, "operational", { capability: "containmentEvidence" })]
      : drill.checks));
    noteDrillResult("containmentEvidence", drill.result);
  }

  if (providerCapacity === null && tc.drills.includes("sandboxEnforcement")) {
    handledDrills.add("sandboxEnforcement");
    console.log(`    [DRILL] sandbox enforcement probe...`);
    // 决定 0086：不经模型的 OS 写沙箱执行取证（与 containmentEvidence 同一
    // 位置——矩阵构建对声明 enforcesWriteSandbox 的后端做了词汇替换）。
    // b158a 修复一：sandbox 探测用生效条目（私有去四轴后 backend/binary 仍可判，
    // 结果归到生效身份——不再用原始条目构造 backend/probe）。
    const drill = await runSandboxEnforcementDrill(tc, EFFECTIVE_AGENTS[tc.agentId]);
    caseResult.sandboxError = drill.error;
    // 派发/探测被外部因素阻塞（额度/鉴权/连接）：沿用 classifyExternalBlocker——
    // 整个取证面不可用，记一条 blocked 检查（映射 case 级 blocked，ADR-0032 §8）。
    const externalBlocker = classifyExternalBlocker(drill.error);
    checks.push(...(externalBlocker
      ? [blockedCheck("sandboxEnforcement", externalBlocker, "operational", { capability: "sandboxEnforcement" })]
      : drill.checks));
    // sandbox 探针不经模型、没有 CLI 结果——不可能撞服务商额度，不参与判定。
  }

  if (providerCapacity !== null) {
    // 服务商额度/限流：整案无法判定。不 push 进 results，也不跑 certifyCase
    // （否则含 429 的失败会被 classifyExternalBlocker 归成 blocked 写台账）。
    // 整轮只要有任一无法判定用例，发布阶段不写台账（见下）。
    undeterminableCases.push({ caseId: tc.caseId, agentId: tc.agentId, ...providerCapacity });
    console.log(`  ${providerCapacityUndeterminableLine({
      caseId: tc.caseId,
      agentId: tc.agentId,
      code: providerCapacity.code,
      drill: providerCapacity.drill,
      prior: priorLaneRecordFor(tc.agentId),
    })}`);
    console.log("");
    continue;
  }

  checks.push(...unsupportedDrillChecks(tc, handledDrills));

  // TD-186：该 case 各 drill 的 runId——只有 runner 显式落盘到 DRILL_TRANSCRIPTS_DIR
  // 的 drill（sentinel/scorecard）记实际 runId；isolation/containmentEvidence 的
  // CLI 结果只用于额度判定、其转录随槽目录收尾清空，如实记 null。派发失败/无
  // runId 时的 "unknown" 占位也如实归 null——它不是可回查 id，入账即悬空指针
  // （复核 FAIL-B 硬禁令：不得记录指向不存在证据的 id）。
  const resolvableRunId = (value) =>
    typeof value === "string" && value.length > 0 && value !== "unknown" ? value : null;
  caseResult.executionProfile.drillRunIds = Object.fromEntries(
    tc.drills.map((drill) => [
      drill,
      drill === "sentinel"
        ? resolvableRunId(caseResult.runId)
        : drill === "scorecard"
          ? resolvableRunId(caseResult.scorecardRunId)
          : null,
    ]),
  );

  // ADR-0032 §8 五态判定：
  //   caseFailed = 存在 fail / blocked / inconclusive 检查（真失败/真阻塞——拉倒 allPass）。
  //   pass（全绿时间戳基准）= 无上述状态 且 至少一条 pass（全 N/A 的 case 不得
  //   记全绿——N/A 不贡献绿，只有 skip 的运行不得报 ALL PASS，ADR-0032 §7）。
  const caseFailed = checks.some((c) => ["fail", "blocked", "inconclusive"].includes(checkStateOf(c)));
  const pass = !caseFailed && checks.some((c) => checkStateOf(c) === "pass");
  if (caseFailed) allPass = false;
  caseResult.checks = checks;
  caseResult.pass = pass;
  // TD-111: case 全绿 → 本次运行的 ISO 时间；非全绿 → null（新鲜度由 summarizeWorkers
  // 聚合成 per-worker lastHealthyRunAt；merge 时 fresh 覆盖同 caseId，重认证失败会刷新旧时间）。
  caseResult.lastHealthyRunAt = pass ? new Date().toISOString() : null;
  caseResult.certification = certifyCase(caseResult);
  results.push(caseResult);

  const status = caseFailed ? "FAIL" : (pass ? "PASS" : "NO-POSITIVE-EVIDENCE");
  console.log(`  [${status}] ${tc.display} -> case: ${caseResult.certification.status} (${caseResult.certification.recommendedUse})`);
  for (const c of checks) {
    const icon = checkStateOf(c) === "pass" ? "✔" : checkStateOf(c) === "not-applicable" ? "○" : "✖";
    console.log(`    ${icon} ${c.name} [${c.category}]: ${c.detail}`);
  }
  if (caseResult.certification.reason) console.log(`    certification: ${caseResult.certification.reason}`);
  if (caseResult.error) console.log(`    error: ${caseResult.error}`);
  if (caseResult.scorecardError) console.log(`    scorecard error: ${caseResult.scorecardError}`);
  console.log("");
}

// 清理（Windows 下可能有文件锁，不阻断结果输出）。
// 0045 窗口门 4 修复（2026-10-06）+ 第 219 批（TD-370）：只清空【本实例槽目录】里的
// 内容；槽目录与 scripts/reliability-tmp/ 根目录都保留——Kimi serve 的 workspace root
// 绑定粘滞在 worker 的 --cwd（= 槽目录）上，目录一旦消失，后续一切 kimi-web 会话
// （含 Owner 手动新建）报 40409 "workspace root does not exist"（实测：旧版全量
// reliability 收尾删目录直接打挂 kimi-k3 车道与 Owner 的 Kimi 客户端）。清空内容 =
// 绑定仍有效、drill 残留（哨兵/夹具）不积累；槽数固定（slot-1…slot-4），目录不会
// 越积越多。清不掉的条目留给下次启动（开跑前也会清一次自己的槽）。
const cleanupFailed = clearDirectoryContents(TMP_DIR);
if (cleanupFailed.length > 0) {
  console.log(`(cleanup skipped ${cleanupFailed.length} locked entries in ${TMP_DIR} — the next run clears its slot before starting)`);
}

// 输出 summary
const exitCode = reliabilityExitCode({ allPass, undeterminableCases });
// 第 219 批续修（第二席会审）：结论行与退出码只看本轮跑过的 case；被 dispatchHold
// 跳过的车道在台账里可能仍是非 certified——结论行后紧跟一行写明"本结论不含这些车道"。
const SKIPPED_HELD_LANES_VERDICT_NOTE = dispatchHeldLanesVerdictNoteLine(SKIPPED_HELD_LANES);
const printFinalVerdict = () => {
  console.log(`\n=== ${reliabilityVerdictBanner({ allPass, undeterminableCases })} ===`);
  if (SKIPPED_HELD_LANES_VERDICT_NOTE) console.log(SKIPPED_HELD_LANES_VERDICT_NOTE);
};
// 第 122 批（续修 4）：本轮只要有任一用例无法判定，整轮**不写**台账——summary
// 一个字节都不动（不 mkdir、不读 prior、不裁剪、不清理）。已判出的结果只打印，
// 输出点名未发布的 case；进程非 0，额度恢复后重跑。
// 没有无法判定用例时，下面的发布序列与第 122 批之前完全相同。
const publication = planReliabilityPublish({ results, undeterminableCases });
if (!publication.write) {
  console.log(`\n${unpublishedResultsNotice({ results, undeterminableCases })}`);
  printFinalVerdict();
  process.exit(exitCode);
}
try { mkdirSync(RUNS_DIR, { recursive: true }); } catch {}
// 第 219 批（TD-370）：发布加锁——"读旧 summary → 合并 → 写回"整段在一把独占锁里
// （锁名按 summaryPath 所在目录 + 文件名派生，见 ./reliability/publish.mjs），锁内
// 重新读盘、不用锁外快照：两个实例交错发布时后写者一定看得见先写者的结果，不再
// 静默丢掉对方的重认证。写盘 = 同目录临时文件 + rename（读者不会读到写了一半的
// summary）。只在本入口的独占锁内调用。
// 续修（会审必改）：读台账失败绝不再当空台账——只有文件不存在才算全新认证；占用/
// 权限失败在锁内约 2 秒有界重试；仍读不出、或 JSON 解析失败 → 本轮不发布、打印
// 台账路径与原因（不含文件内容）并非零退出，旧台账一个字节都不动。
async function publishSummaryInLock() {
  // 强杀发生在 rename 之前会留下本发布路径的临时文件：锁内先清掉（只清本模块规则）。
  cleanupStaleSummaryTemps(summaryPath);
  let priorCases;
  try {
    priorCases = await readPriorSummaryCases(summaryPath);
  } catch (error) {
    // 本轮结果照旧打印（各 case 已在上面逐条输出，这里补结论行），然后不发布、非零退出。
    printFinalVerdict();
    console.error(`[reliability] ERROR: ${error?.message ?? String(error)}`);
    process.exit(2);
  }
  // 增量合并：本次 case 覆盖同 caseId（重认证刷新），未重跑的旧 case 保留（不丢失
  // 其他 worker）。解决"单跑 --agent X 覆盖掉全量 summary"的数据完整性缺口。
  // TD-87 清算（2026-08-20）：merge 前修剪已退出矩阵的僵尸 caseId——旧 label 的
  // 陈年 case 不再拖累 worker 级最差聚合。注意 scope：MATRIX 是（可能经 --agent
  // 过滤后的）当前矩阵行，pruneStaleCases 对不在矩阵 agentIds 里的 prior 不动。
  // 第 219 批（TD-370）：被 dispatchHold 跳过的车道整行移出了 MATRIX——它的 agentId
  // 不在本轮行集里，旧 case（含已退出矩阵的旧 caseId）原样保留，不被当成"退出矩阵"。
  const mergedCases = mergeCaseResults(pruneStaleCases(priorCases, MATRIX), results);
  // TD-186 复核 FAIL-B 守卫（先于任何写盘）：本次运行记录的每个 drillRunId 必须有
  // 转录在场（runs/reliability/<runId>.jsonl）。任一缺失 = 取证接线断裂——拒绝写
  // 新 summary 并非零退出。宁可丢本次运行结果，绝不记录悬空 id（硬禁令：记录一个
  // 指向随后被删除/不存在的证据的 id）。
  const freshRunIds = collectReferencedDrillRunIds({ cases: results });
  const missingFresh = missingDrillTranscripts(freshRunIds, DRILL_TRANSCRIPTS_DIR);
  if (missingFresh.length > 0) {
    console.error(
      `[reliability] ERROR: ${missingFresh.length} 个本次运行的 drillRunIds 无对应转录（runs/reliability/<runId>.jsonl 不在场）——拒绝写入 summary（硬禁令：不得记录不可回查的 id）。这属于取证接线 bug，请上报。`,
    );
    process.exit(3);
  }
  // 旧版取证遗留的悬空 prior id（转录当时写在已被清理的临时目录）：写盘前如实置
  // null（不可回查就不记 id）+ 逐条告警——写出的 summary 不含死指针；checks/status
  // 等判定字段一字不动。
  const { cases: closedCases, nulled: nulledPriorIds } = nullUnresolvableDrillRunIds(mergedCases, {
    transcriptsDir: DRILL_TRANSCRIPTS_DIR,
  });
  for (const n of nulledPriorIds.slice(0, 16)) {
    console.warn(`[reliability] WARN: case ${n.caseId} 的 drill ${n.drill} runId 转录不可回查（旧版取证遗留），已如实置 null`);
  }
  if (nulledPriorIds.length > 16) {
    console.warn(`[reliability] WARN: 另有 ${nulledPriorIds.length - 16} 条同类悬空 id 已置 null`);
  }
  // 0046 步⑨（幽灵行+重键沉底修复）：summarizeCertification 必须携带 scope——退役
  // 席位 case（agentId 不在矩阵且指纹不在当前车道集）只留 cases 审计，不进 workers
  // 聚合；而重键/改名脱钩的 case（agentId 旧、指纹仍在矩阵）经指纹匹配保住认证
  // （kimi-k3→kimi 实证）。此前 runner 唯一调用点不传 scope（0045 窗口遗留缺口：
  // 当时干净 workers 由 resummarize 迁移脚本重生成维持）。scope 取【全量】在册矩阵
  // 行派生——不可用 ONLY_AGENT 过滤后的 MATRIX（否则 --agent 增量跑会把其他车道
  // 挤出 workers）。
  const MATRIX_SCOPE = matrixScopeFromRegistry(registry);
  const summary = summarizeCertification(closedCases, MATRIX_SCOPE);
  await writeSummaryAtomic(summaryPath, summary);
  return { summary, closedCases };
}
// 锁只覆盖读改写；日志/输出在锁外（不把慢输出塞进临界区）。
const { summary, closedCases } = await withSummaryPublishLock(summaryPath, publishSummaryInLock);
// 2026-09-22 审计收口（交错发布误删证据）：发布路径到此为止，零删除。
// 旧版在此按【进程内】summary 的引用集清理 runs/reliability/——与其他发布者
// 不协调：A 写 summary→B 写 summary 并清理→A 恢复清理 ⇒ 最终 summary 引用的
// 转录不存在（B 写完中断、A 再收尾亦复现）。删除唯一入口 = 显式维护步骤
// （删除前重读磁盘 summary，只删「未被引用 且 超龄」的转录）。
console.log("Drill transcripts (runs/reliability/): publish path never deletes — unreferenced transcripts are pruned only by the explicit maintenance step:");
console.log("  node scripts/wao-node.cjs scripts/reliability/prune-drill-transcripts.mjs [--max-age-days <n>] [--dry-run]");
console.log(`\nSummary written to ${summaryPath}`);
if (ONLY_AGENT) {
  const laneCases = closedCases.filter((c) => (c.agentId ?? "") === ONLY_AGENT);
  const laneCounts = {};
  for (const c of laneCases) laneCounts[c.certification?.status ?? "unknown"] = (laneCounts[c.certification?.status ?? "unknown"] ?? 0) + 1;
  console.log(`Target lane counts: ${JSON.stringify(laneCounts)}`);
// U1（2026-10-06 三方会审）：case 原始态之上补 worker 终态（例外条款裁决发生在
// 聚合层——case: draft-only + worker: conditional 是常态组合，此前只打 case 态
// 会误判；本行复用权威聚合结果，不在控制台重算）。
const targetAgentIds = new Set(MATRIX.map((tc) => tc.agentId));
for (const w of Object.values(summary.workers ?? {})) {
  if (!targetAgentIds.has(w.agentId)) continue;
  console.log(`  worker ${w.agentId} -> ${w.status} (${w.certificationScope ?? "-"})`);
}
  console.log(`[ambient] Certification counts (post-merge whole-ledger, 含其他 lane 旧 case): ${JSON.stringify(summary.counts)}`);
} else {
  console.log(`Certification counts: ${JSON.stringify(summary.counts)}`);
}
printFinalVerdict();
process.exit(exitCode);
