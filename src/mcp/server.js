// src/mcp/server.js
//
// WAO MCP server factory — agent-facing control plane over stdio.
//
// This is the agent-facing MCP adapter. It exposes WAO application services as
// MCP tools so an MCP host can preflight the workspace/worker inventory
// (lead_preflight) and dispatch supervised background runs (run_dispatch) over
// the MCP protocol. 决定 0129（第 134 批，会审修正）：registry_list 与 runs_list
// 的能力并入 lead_preflight（workers 全量条目 + detail/recentRuns 可选项），
// run_delivery_review_bundle 由 run_delivery + run_delivery_review 两次调用
// 替代——而 run_dispatch_contract_check **保留**：它独有的"只预检不派发"在 MCP
// 面没有等价物。run_dispatch 派发前另就地跑同一份预检（提醒进受理回执的
// contractAdvisories，规矩下沉，与独立预检不冲突）——工具面 20 → 17。
//
// Architectural contract (see docs/02-architecture.md):
//   - This module imports the MCP SDK + zod (the ONLY place allowed besides tests).
//   - It depends on src/application/registryInventory.js and runDispatch.js — it
//     does NOT import src/commands/*, does NOT shell out to the CLI, does NOT
//     read credentials, does NOT write transcripts directly.
//   - lead_preflight is read-only. run_dispatch spawns a supervised worker via the
//     dispatchRun service (which forks a detached runner); it is destructive.
//
// The factory is dependency-injectable for testing: production wires the real
// services, tests may pass fakes to assert exactly-once invocation,
// path-non-override, and error containment without touching the filesystem.
//
// M9-1 audit closeout: this module uses the SDK high-level McpServer so that
// input validation, unknown-tool rejection, and output-schema validation are
// owned by the SDK's protocol layer (not hand-rolled). On service failure it
// returns a FIXED safe text and never concatenates err.message, stack, paths,
// env, or stderr into the result.

// 第 229 批（TD-410）：createWaoMcpServer 之前的工具常量、zod schema 与纯投影函数已
// 按工具拆到 ./tools/<tool>.js（跨工具共用项在 ./tools/shared.js）。
// 第 230 批（TD-410）：各工具/资源的 register(...) / mcp.registerResource(...) 注册
// 块（连同只服务单个工具的局部接线）也搬进 ./tools/<tool>.js 的 register<Tool>(ctx)；
// 本文件只承载 imports（含从 tools/ 的 import 与导出转出）、createWaoMcpServer 的
// 局部接线组装、一次 const ctx 组装与按冻结顺序的 register<Tool>(ctx) 调用。
// SERVER_NAME/SERVER_VERSION 留在本文件：SERVER_VERSION 经 import.meta.url 相对
// 解析 package.json，搬迁会改变解析路径。
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import { dispatchRun } from "../application/runDispatch.js";
// M12-7: the continuation service gates on backend.supportsSessionReuse (a
// capability boolean) before any mutation. The backend objects are constructed
// here at the control-plane boundary — the same tier backgroundRunner.js
// constructs them at — so the application service stays backend-free. Never
// branch on the runtime name; read the declared capability.
// 2026-10-04 drift fix: backend construction for the capability resolver now
// delegates to the shared factory (the previous five hand-mirrored direct
// imports missed kimi-web / zcode / deepseek-acp — the mirror silently refused
// continuable/correctable on seats whose backends DO declare the capability).
import { backendFor as factoryBackendFor } from "../backends/factory.js";
// 后端闭集 SSOT——resolver 的未知值 fail-closed 闸门用（工厂对未知值 throw，
// 本边界契约是 null；不复制名单）。
import { KNOWN_BACKENDS } from "../registry.js";
import { createRequire } from "node:module";
import { getRunStatus } from "../application/runStatus.js";
// 第 147 批：分支帽提示——与 CLI 派发同一个 dispatchResourceAdvisory 判定。
// 修正一：采样（只读）与记账（commit）拆开——派发被拒/提示没带出时不得把计数
// 记成"已展示"，否则下一次相同计数被静默吞掉。只挂在受理回执既有的 nextStep
// 末尾承载：不加输出字段、不改 output schema（那会动工具面字节帽，需 Owner
// 另批）。任何失败/放不下都只省略这行提示（fail-open）。
import {
  commitDispatchResourceAdvisory,
} from "../dispatchResourceAdvisory.js";
import { runDispatchContractCheck } from "../application/runDispatchContract.js";
import { readRegistry, readRegistryAttempt, assertLanesMergeDocUsable, requestLanesDoc } from "../registry.js";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { selectCertRecord } from "../runManager.js";
import { assertNotNestedDispatchContext } from "../nestedDispatchGuard.js";
// TD-341（第 89 批 B/C）：run_status / lead_preflight 的 runner 缺席证明与
// 进程内节流缓存。缓存每 server 实例一份（闭包持有，跨工具共享）。
import { createRunnerGoneProofCache } from "../application/runnerGoneProof.js";
// 第 270 批：未收尾失败清单的常驻取数器（每个项目桶一个读模型实例；lead_preflight 用）。
import { createProjectOpenFailures } from "../application/openFailures.js";
// 第 310 批：等 Lead 收口的一次性提醒行（进程内缓存/已提集合；不写文件）。
import { createLeadReminder } from "../application/leadReminder.js";
import { proveWorkspace } from "../application/workspaceBinding.js";
import { readWindowsUserEnv } from "../application/credentialReadiness.js";
// M12-10 progressive-disclosure correction: the FROZEN tool surface. WAO exposes
// an always-registered tool surface (no profile, no flag, no restart); the
// exact tool count lives only in the SSOT. The single frozen definition lives
// in toolSurface.js; the tool-surface tests assert the live tools/list order
// is byte-equal to that SSOT, so this module and the SSOT cannot drift. No
// Host/runtime-name branching lives here.
import { TOOLS as FROZEN_TOOL_SURFACE } from "./toolSurface.js";


// 第 229 批（TD-410）：从 ./tools/ 导入本文件处理函数仍引用的声明（export … from
// 只转出、不建本地绑定——处理函数引用的名字必须同时 import）。
import {
  lanesMergeUnavailableTextOf,
  proveCallWorkspaceRoot,
  registryMigrationRequiredTextOf,
  withToolErrorTextEscape,
} from "./tools/shared.js";
import { DELIVERY_BOUNDED_WAIT_DEFAULT_MS } from "./tools/run_delivery.js";
import { CONTINUE_VERIFICATION_REQUIRED_TEXT } from "./tools/run_continue.js";
// 第 230 批（TD-410）：各工具/资源注册块已搬进 ./tools/<tool>.js 的
// register<Tool>(ctx)；这里按原注册顺序 import 并在下方组装 ctx 后调用。
import { registerLeadPreflight } from "./tools/lead_preflight.js";
import { registerRunDispatch } from "./tools/run_dispatch.js";
import { registerRunDispatchContractCheck } from "./tools/run_dispatch_contract_check.js";
import { registerRunConsult } from "./tools/run_consult.js";
import { registerRunContinue } from "./tools/run_continue.js";
import { registerRunCorrect } from "./tools/run_correct.js";
import { registerRunStatus } from "./tools/run_status.js";
import { registerRunCollect } from "./tools/run_collect.js";
import { registerRunDiagnose } from "./tools/run_diagnose.js";
import { registerRunDelivery } from "./tools/run_delivery.js";
import { registerRunDeliveryDecide } from "./tools/run_delivery_decide.js";
import { registerRunStop } from "./tools/run_stop.js";
import { registerRunAwaitResult } from "./tools/run_await_result.js";
import { registerRunActivity } from "./tools/run_activity.js";
import { registerResources } from "./tools/resources.js";
import { registerRunDeliveryReview } from "./tools/run_delivery_review.js";
import { registerRunDeliveryRepackage } from "./tools/run_delivery_repackage.js";
import { registerRunDeliveryReverify } from "./tools/run_delivery_reverify.js";

export { withToolErrorTextEscape } from "./tools/shared.js";
export { dispatchSelectorErrorText } from "./tools/run_dispatch.js";
export { collectPageConsistencyViolation } from "./tools/run_collect.js";
export { DELIVERY_BOUNDED_WAIT_DEFAULT_MS, projectVerificationFailureSummary } from "./tools/run_delivery.js";

// Stable server identity advertised at initialize.
// R6-C3（席位 B）：version 不再手写（曾钉 "0.0.1"，与已发布 v0.1.0 不一致）——
// 从 package.json 动态读取（单一来源），发版自动同步。serverInfo 在 initialize
// 响应里，不在 m12-10 冻结的工具 wire 面（tools/list 逐字节 SSOT）内。
const SERVER_NAME = "wao-mcp";
const SERVER_VERSION = createRequire(import.meta.url)("../../package.json").version;

/**
 * Create a WAO MCP server with lead_preflight, run_dispatch, run_status, run_collect, run_diagnose, run_delivery, run_delivery_decide (16 tools; 决定 0129).
 *
 * @param {object} input
 * @param {string} input.registryPath — path to agents.json (startup config)
 * @param {string} input.runDir — path to runs/ dir
 * @param {number} [input.globalWaitTimeout] — server-owned global config.waitTimeout (M10-pre closeout)
 * @param {string} [input.workspaceRoot] — server-owned explicit workspace root (M10-pre2)
 * @param {Function} [input.getRegistryInventoryFn] — injectable for testing
 * @param {Function} [input.getCertificationEvidenceFn] — injectable certification-evidence detail service for testing (ADR-0032 revision; defaults to the real read-only service shared with the CLI)
 * @param {Function} [input.dispatchRunFn] — injectable dispatcher for testing
 * @param {Function} [input.getRunStatusFn] — injectable status service for testing
 * @param {Function} [input.collectRunMessagesFn] — injectable collect service for testing
 * @param {Function} [input.projectCollectResultFn] — injectable collect projection for testing (TD-121 boundary seam)
 * @param {Function} [input.getRunDiagnosisFn] — injectable diagnosis service for testing
 * @param {Function} [input.getRunDeliveryFn] — injectable delivery query service for testing
 * @param {Function} [input.getRunDeliveryReadinessFn] — injectable readiness-wait service for testing (M11-10)
 * @param {Function} [input.createVerificationGateFn] — injectable verification-gate factory for testing (TD-267)
 * @param {Function} [input.computeCandidateInventoryFn] — injectable candidate-inventory reader for testing (M12-1S1)
 * @param {Function} [input.decideRunDeliveryFn] — injectable delivery decision service for testing
 * @param {Function} [input.listLeadPlaybooksFn] — injectable playbook list service for testing
 * @param {Function} [input.getLeadPlaybookFn] — injectable playbook get service for testing
 * @param {Function} [input.getRunDeliveryReviewFn] — injectable delivery review service for testing
 * @param {Function} [input.continueRunFn] — injectable Lead-authorized continuation service for testing (M12-7)
 * @param {Function} [input.laneFactsLineFn] — injectable lane facts line for the dispatch receipt (fail-open)
 * @param {Function} [input.dispatchResourceAdvisorySampleFn] — 分支帽提示的只读采样
 *   （第 147 批修正一）。缺省 null = 本工厂不采样；部署入口 src/mcp/stdio.js 注入真实
 *   sampleDispatchResourceAdvisory（测试直接构造时不碰真实状态目录）。返回
 *   {line, state}|null；抛错按 null 处理。
 * @param {Function} [input.dispatchResourceAdvisoryCommitFn] — 提示真正带出后写入
 *   采样计数（缺省 commitDispatchResourceAdvisory；无状态样本时 no-op）。
 * @returns {import("@modelcontextprotocol/sdk/server/mcp.js").McpServer}
 */

export function createWaoMcpServer({
  registryPath,
  runDir,
  globalWaitTimeout,
  workspaceRoot,
  // M11-7: injectable Windows user-env reader (default reads HKCU\Environment).
  // Used by lead_preflight worker readiness + run_dispatch pre-check. Injectable for tests.
  userEnvReader,
  // M11-11C: server-owned Lead session identity. Generated once per server
  // (stable across calls in one server = one Lead session) and threaded to
  // dispatchRun so reusable experts can resume the provider-native
  // conversation. Injectable for tests. A host restart starts a new identity
  // (fresh provider conversations) — never supplied by the model, never
  // returned via MCP.
  leadSession,
  getRegistryInventoryFn,
  // 0087：可注入的车道画像投影与 worker 上下文判定（测试缝，同
  // getRegistryInventoryFn 模式；缺省=聚合器默认读真实文件与真实 env/cwd）。
  laneProfilesFn,
  workerContextFn,
  // 0097 §4：可注入的派发回显行（测试缝，同 laneFactsLineFn 模式；缺省=真实
  // laneFactsLine——fail-open，返回 null 时受理回执不带 laneFacts）。
  laneFactsLineFn,
  // 第 156 批：可注入的 laneRules 构造（测试缝，同 laneFactsLineFn 模式；缺省=
  // buildLaneRules——单一构造，任何失败自降级 {rules:null,...}，受理回执照常）。
  laneRulesFn,
  // 第 346 批：派工路线核对缝（缺省=routeCheck 真实核对）与路线状态文件路径
  // （缺省生产路径；测试一律注入临时路径，绝不碰真实文件）。额度借读缝同
  // leadPreflight 的 laneQuotaPeekFn（缺省=真实快照借读）。
  checkDispatchRouteFn,
  routeStatePath,
  laneQuotaPeekFn,
  // 第 147 批修正一：分支帽提示的只读采样 + 展示后记账（拆开，派发被拒不吞提示）。
  // 工厂缺省不采样（测试直接构造时绝不写真实 %LOCALAPPDATA%）；生产入口
  // src/mcp/stdio.js 注入真实 sampleDispatchResourceAdvisory。
  dispatchResourceAdvisorySampleFn = null,
  dispatchResourceAdvisoryCommitFn = commitDispatchResourceAdvisory,
  // 0045 §1.4：车道表读取缝（测试注入别名夹具；缺省 loadLanesConfig——生产恒读
  // 仓库 config/lanes.json）。派发目标解析与 consult 共用。
  loadLanesConfigFn,
  // pairedDefaultRegistryPathFn 注入缝删除——"默认注册表在哪里"由
  // registry.js 的 pairedDefaultRegistryPath() 单一回答；是否合并车道表不再看路径。
  // ADR-0032 修订（2026-09-22）：可注入的认证证据详情服务（默认真实
  // getCertificationEvidenceInventory；测试注伪用，同 getRegistryInventoryFn 模式）。
  getCertificationEvidenceFn,
  // 本次请求注册表句柄的读取缝（测试注入计数/桩；缺省=真实 readRegistry）。
  readRegistryFn,
  dispatchRunFn,
  // 0046 D10：认证门禁开关的测试注入缝（同 dispatchRunFn 模式——server-owned，
  // 模型不可经 tool args 触达）。缺省回落宿主 env（部署开关）。
  certGateOverride,
  getRunStatusFn,
  collectRunMessagesFn,
  // TD-121: injectable collect projection (test seam, same pattern as
  // dispatchRunFn). Defaults to the module-direct projectCollectResult;
  // lets causal tests inject an inconsistent page at the handler boundary to
  // prove the boundary consistency check fails closed.
  projectCollectResultFn,
  getRunDiagnosisFn,
  getRunDeliveryFn,
  getRunDeliveryReadinessFn,
  // TD-267: injectable verification-gate factory for run_delivery's pending
  // lease snapshot (defaults to the real machine gate; status() only).
  createVerificationGateFn,
  // M12-1S1: injectable candidate-inventory reader (defaults to the real
  // read-only kernel reader; threaded to the delivery services only when a
  // workspace binding authorizes the read).
  computeCandidateInventoryFn,
  decideRunDeliveryFn,
  stopRunFn,
  listRunsFn,
  // M12-3: injectable read-only composite (bounded wait + observation + terminal
  // compact). Defaults to the real service; threaded for transport tests.
  // （批 119：MCP 等待只剩 run_await_result，原 runWaitFn 注入缝随工具删除。）
  runAwaitResultFn,
  // M12-8: injectable shared read-only activity reader. Defaults to the real
  // service; workspace-bound — threaded only when a workspace binding authorizes
  // the read.
  readRunActivityFn,
  listLeadPlaybooksFn,
  getLeadPlaybookFn,
  getRunDeliveryReviewFn,
  // M12-1S2: injectable model-free delivery repackage service. Defaults to the
  // real service; threaded only when a workspace binding authorizes the read.
  getRunDeliveryRepackageFn,
  // M12-6 Package 3B2a: injectable audited unchanged-artifact re-verification
  // service. Defaults to the real service; workspace-bound — threaded only
  // when a workspace binding authorizes the read.
  runDeliveryReverifyFn,
  // M12-7: injectable Lead-authorized correction continuation service. Defaults
  // to the real service; workspace-bound + backend-capability-gated. Threaded
  // for transport tests.
  continueRunFn,
  // M12-16 / 第 165 批: injectable correction service. Defaults to the real
  // service; workspace-bound, channel fact from the run's first event. The
  // stop-then-continue path reuses the run_continue gates. Threaded for tests.
  correctRunFn,
  // M12-9: injectable advisory dispatch-contract precheck service. Defaults to
  // the real read-only service; threaded for transport tests.
  runDispatchContractCheckFn,
  // M13-r2: injectable council-consult service (create mode; read mode re-renders
  // from the group record with ZERO dispatch). consultsDir is a test seam: when it
  // is not given, records live in `runs/consults` under the state directory
  // (getWaoStateDir, decision 0111: a linked worktree's main worktree .wao) of the
  // call's expectedWorkspaceRoot (create mode always; read mode when supplied) or
  // the resolved default binding (read mode) — the same place the CLI uses with
  // --cwd <workspace>; a read with neither target nor binding refuses.
  runConsultFn,
  consultsDir,
  // M12-18: injectable bounded in-memory run-transcript cache. Defaults to a
  // fresh cache owned by THIS server instance. The SAME cache is shared by the
  // long-lived read-only query paths (lead_preflight's runs scans) — never
  // by decision/append/status/wait/collect/stop/reverify/correction paths. The
  // cache stores the smallest exact static run facts (extractRunFacts)
  // keyed/validated by file metadata; every query still re-applies the current
  // workspace binding, knownAgentIds, owner heartbeat, activeOnly, sorting and
  // limit against those facts.
  runSummaryCache,
  // TD-341（第 89 批 C2）：lead_preflight 的 runner 缺席证明探针注入缝（测试桩；
  // 缺省走共享证明入口 + 本实例节流缓存）。
  leadPreflightRunnerGoneProbe,
  // TD-341（续修 5）：runner 缺席证明 deps 注入缝（run_status 与 lead_preflight
  // 共用）。缺省空对象 = 生产接线（读器用 settle 的默认实现）；测试注入桩
  //（runnerScanFn/identifyFn 等），不起任何真实进程扫描。不影响工具面
  // schema/描述。
  runnerGoneDeps: injectedRunnerGoneDeps,
  // 第 270 批：lead_preflight 的未收尾失败取数器注入缝（测试桩；缺省本实例持有一个
  // createProjectOpenFailures，读模型按项目桶常驻）。
  openFailuresFn: injectedOpenFailuresFn,
  // 第 270b 批：裁决回执的未收尾提醒最多等多久（测试注入缝；缺省 3000ms，见
  // run_delivery_decide.js 的 OPEN_FAILURES_REMINDER_WAIT_MS）。
  openFailuresReminderWaitMs,
  // 第 310 批：等 Lead 收口提醒的注入缝（测试用固定候选/固定行；缺省建一份真实工厂）。
  leadReminder: injectedLeadReminder,
}) {
  // TD-341：runner 缺席证明的进程内节流缓存（run_status 与 lead_preflight 共享；
  // 键含转录最后 seq，TTL 见 runnerGoneProof.js）。
  const runnerGoneProofCache = createRunnerGoneProofCache();
  // 第 270 批：未收尾失败清单——一个实例（每个项目桶一个读模型实例，跨调用常驻；第一次取数时才建）。
  let projectOpenFailures = null;
  const openFailuresFn = typeof injectedOpenFailuresFn === "function"
    ? injectedOpenFailuresFn
    : (args) => {
      projectOpenFailures ??= createProjectOpenFailures({ runDir });
      return projectOpenFailures.list(args.root);
    };
  // 第 310 批：等 Lead 收口的一次性提醒——一个实例（缓存与"已提过"集合都在进程内），
  // 取数复用上面同一个按项目常驻的未收尾失败实例（与 lead_preflight 同一条 list() 路径）。
  const leadReminder = injectedLeadReminder ?? createLeadReminder({
    listFn: (root) => openFailuresFn({ runDir, root }),
    workerContextFn,
  });
  // 证明 deps（只在这里接线）。缺省空对象 = 生产接线（读器用 settle 的默认
  // 实现）；测试经 runnerGoneDeps 注入桩（续修 5）。
  const runnerGoneDeps = injectedRunnerGoneDeps ?? {};
  // 0046 §5 步⑨（D10 认证清单门禁——部署级开关，默认关）公共判定（三席会审双洞
  // 修补：run_dispatch 与 run_consult 共用；成员资格=selectCertRecord 双空间命中
  // 且 status ∈ {certified, conditional}——例外条款族的 conditional 是常态；新鲜度
  // 不进门，保持展示）。台账缺失/不可读/键空间不对=门开着时 fail-closed。
  // WAO_MCP_REQUIRE_CERTIFIED 在宿主进程 spawn 时定格，模型不可经 tool args 翻转。
  // CLI 保持 Owner/Lead 特权通道（认证 drill 经 CLI 自举——全局门=自举悖子）。
  // 返回 null=门关；[]=全过；非空=不在清单的 lane 名单（调用方零派发拒绝）。
  const certGateFailingLanes = async (laneIds, registryAttempt = {}) => {
    // 0064 注入缝补（并发测试雷）：测试经 certGateOverride 定门（进程级 env 会被
    // 并行测试文件互相踩——实测 model-override 用例被隔壁文件的门误伤）。部署面
    // 语义不变：env 宿主定格、tool args 不可达。
    const gateOn = certGateOverride !== undefined
      ? certGateOverride === true
      : process.env.WAO_MCP_REQUIRE_CERTIFIED === "1";
    if (!gateOn) return null;
    let summary = null;
    let ledgerState = "ok";
    try {
      summary = JSON.parse(await readFile(join(runDir, "reliability-summary.json"), "utf8"));
      if (summary?.ledgerKeySpace !== "lane-v1") ledgerState = "keyspace";
    } catch {
      ledgerState = "unreadable";
    }
    if (ledgerState !== "ok") return [...laneIds]; // fail-closed：全部按不在清单拒
    // 注册表句柄由调用面（工具处理器 / 续接边界门）合成一次：门只读它的生效条目，
    // 不重读文件。入口那次读取失败：迁移错误原样上抛（具名拒绝 + 迁移命令），
    // 其余按"读不出"处理（与改前同一个 fail-closed 面）。
    let registryForGate = null;
    if (registryAttempt?.error) {
      if (String(registryAttempt.error?.message ?? "").includes("registry_migration_required")) {
        throw registryAttempt.error;
      }
      registryForGate = null;
    } else {
      registryForGate = registryAttempt?.registry ?? null;
    }
    const failing = [];
    for (const id of laneIds) {
      let record = null;
      let agent = null;
      try {
        agent = registryForGate?.getAgent(id) ?? null;
        record = agent ? selectCertRecord(summary, agent, id) ?? null : null;
      } catch {
        record = null;
      }
      // opus 补席审计盲区修（Owner 2026-10-06 追认，0046 附录 B）：持久 effort 漂移
      // 的机制约束——记录 executionProfile.effort（已知时）与车道当前 reasoning.effort
      // 不一致=不在清单（一次性 reasoning 覆盖已拒，配置漂移不能成为旁路）。
      // 三态纪律同 TD-186：null≡null（通道不可表达）；画像未记录 effort（legacy）
      // =不可判定，不按 mismatch 猜（比对跳过，status 语义不变）。
      let effortDrifted = false;
      const profileEffort = record?.executionProfile?.effort;
      if (record !== null && typeof profileEffort === "string") {
        const laneEffort = agent?.reasoning?.effort ?? null;
        effortDrifted = laneEffort !== profileEffort;
      } else if (record !== null && profileEffort === null) {
        const laneEffort = agent?.reasoning?.effort ?? null;
        effortDrifted = laneEffort !== null;
      }
      const inList = record !== null
        && (record.status === "certified" || record.status === "conditional")
        && !effortDrifted;
      if (!inList) failing.push(id);
    }
    return failing;
  };
  // M11-7: the Windows user-env reader for credential readiness. Defaults to
  // the real reader (PowerShell HKCU\Environment); tests inject a fake.
  const resolveUserEnv = userEnvReader ?? readWindowsUserEnv;
  const dispatcher = dispatchRunFn ?? dispatchRun;
  const readLanesDoc = () => requestLanesDoc(loadLanesConfigFn);
  // 本次请求的注册表句柄合成面（入口一次）：处理器与边界门把它往下传，服务
  // 不再读盘。readRegistryFn 是测试注入缝（计数/桩；缺省真实 readRegistry）。
  const readRegistryOfRequest = (lanesDoc) => readRegistryAttempt(
    registryPath,
    lanesDoc,
    {},
    typeof readRegistryFn === "function" ? readRegistryFn : readRegistry,
  );
  // 任何 --registry 都与本安装 config/lanes.json 合成（不再有默认/
  // 外来配对判定）。各工具处理器**一次请求恰读一次**车道表（requestLanesDoc）；
  // 本函数只服务无请求上下文的零散读取面（各读一次即止）。
  const serverLanesDoc = () => readLanesDoc();
  // TD-215（2026-10-06 三方会审收敛：「限时等待，超时返回 pending」，非受理即回执）：
  // 长验证（全套 ~13min）必然超过宿主传输上限（zcode 插件 660s）——占住传输层只会
  // 产生 TransportError+人工轮询舞（当日两案）。有界等待内完成=同步返回既有契约；
  // 超时=status:"pending" 回执（output schema 增 status 枚举——会审批准的契约最小
  // 扩展；窗内完成=status:"ok" 同步契约原样）。可调：WAO_DELIVERY_WAIT_MS。
  const DELIVERY_BOUNDED_WAIT_MS = (() => {
    const raw = Number.parseInt(String(process.env.WAO_DELIVERY_WAIT_MS ?? ""), 10);
    return Number.isFinite(raw) && raw > 0 ? raw : DELIVERY_BOUNDED_WAIT_DEFAULT_MS;
  })();
  // 补席审计修正：窗内完成即清 timer（否则拖住进程到窗口尽头——实测每个走默认
  // 窗的测试文件多挂 ~5min）；超窗后服务侧若 reject，吞掉并记录（pending 文案不再
  // 无条件声称"验证继续"——迟失败经 run_delivery 可见）。
  const withBoundedWait = (servicePromise, { runId, op }) => new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve({ __boundedWaitPending: true, runId, op });
    }, DELIVERY_BOUNDED_WAIT_MS);
    servicePromise.then(
      (v) => { if (!settled) { settled = true; clearTimeout(timer); resolve(v); } },
      (e) => {
        if (!settled) { settled = true; clearTimeout(timer); resolve(e); }
        // 已 pending：迟 reject 吞掉（服务侧失败事实经 run_delivery 落定，Lead 轮询可见）
      },
    );
  });
  const contractCheckService = runDispatchContractCheckFn ?? runDispatchContractCheck;

  // M12-7: backend capability resolver for the continuation service's
  // supportsSessionReuse gate (and M12-16 correctable). 2026-10-04 drift fix:
  // construction DELEGATES to the shared factory — the previous hand-mirrored
  // five-backend list (a "mirror" of the factory predating kimi-web/zcode/
  // deepseek-acp) returned null for those backends and refused continuable/
  // correctable dispatches on seats whose backends DO declare the capability
  // (consult_20261004192559512mefa3k; parity pin in mcpRunDispatch.test.js).
  // The wrapper owns ONE contract the factory deliberately does not: unknown
  // backend ids collapse to null (fail-closed for capability gating) instead
  // of the factory's throw. Reads declared capability booleans only; backend
  // construction is side-effect-free. Never branches on the runtime name.
  function resolveBackendFor(agent) {
    if (!KNOWN_BACKENDS.includes(agent?.backend)) return null;
    return factoryBackendFor(agent);
  }


  const mcp = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    { version: SERVER_VERSION },
  );

  // M12-10: every tool is ALWAYS registered (no profile gate, no flag, no
  // restart). This uses only the SDK's public registerTool API (no private
  // fields). Each registered name is recorded so a construction-time self-check
  // ties the live surface to the frozen toolSurface.js SSOT (count + set +
  // registration order) — if the two drift, server construction fails loudly
  // rather than emitting a tool list that disagrees with the SSOT.
  const registered = [];
  // TD-319：所有 handler 经 withToolErrorTextEscape 包装——isError 文本与抛错
  // message 统一转义后再上 wire（有意分行的错误文本以行数组给出，逐行转义）。
  const register = (name, metadata, handler) => {
    registered.push(name);
    mcp.registerTool(name, metadata, (args, extra) => withToolErrorTextEscape(handler, args, extra));
  };

  /**
   * Resolve the workspace binding using the authority precedence:
   *   1. MCP client roots/list — exactly one valid file:// root
   *   2. Explicit workspaceRoot (server startup --workspace-root, legacy default)
   *   3. Otherwise: not bound (fail closed)
   *
   * Every resolution re-proves via proveWorkspace (no cached identity).
   * 批 119：会话级选择档（原 lead-session 来源）已随其工具真删除——服务实例
   * 不再持有任何共享的项目选择状态；按调用的目标根（expectedWorkspaceRoot）
   * 由 proveCallWorkspaceRoot 单独证明，不经此函数。
   *
   * Returns { bound, source, root, gitHead, dirty } or { bound: false }.
   */
  async function resolveWorkspaceBinding() {
    // Priority 1: MCP client roots
    try {
      // Guard: only query roots if the client declared a roots capability at
      // initialize. A raw JSON-RPC client (or one without roots support) never
      // responds to roots/list, which would hang indefinitely — so we skip the
      // round-trip entirely when the capability is absent and fall through.
      const remoteCaps = mcp.server?.getClientCapabilities?.() ?? {};
      if (!remoteCaps || !remoteCaps.roots) {
        throw new Error("client did not declare roots capability");
      }
      // Use the MCP SDK's native request timeout/cancellation (timeout +
      // maxTotalTimeout). The SDK owns the timer and cleanup — no hand-rolled
      // Promise.race + setTimeout that would leak a dangling timer or leave the
      // underlying roots/list request hanging on timeout.
      const result = await mcp.server.listRoots(undefined, {
        timeout: 5000,
        maxTotalTimeout: 5000,
      });
      const roots = Array.isArray(result.roots) ? result.roots : [];
      if (roots.length === 1) {
        const root = roots[0];
        const uri = root?.uri;
        if (typeof uri === "string" && uri.startsWith("file:///")) {
          // Convert file:// URI to filesystem path
          const { fileURLToPath } = await import("node:url");
          let pathStr;
          try {
            pathStr = fileURLToPath(uri);
          } catch {
            pathStr = null;
          }
          if (pathStr) {
            const proof = proveWorkspace(pathStr);
            return { bound: true, source: "mcp_root", ...proof };
          }
        }
      }
      // 0 roots, >1 roots (multi-workspace deferred), or invalid root: fall
      // through to server_config rather than returning unbound, so a startup
      // --workspace-root still binds when the client advertises no/empty roots.
    } catch {
      // Client does not support roots, or roots/list failed/timed out — fall through.
    }

    // Priority 2: explicit server config (startup --workspace-root, legacy default)
    if (workspaceRoot) {
      try {
        const proof = proveWorkspace(workspaceRoot);
        return { bound: true, source: "server_config", ...proof };
      } catch {
        return { bound: false, unboundReason: "server_config_git_proof_failed" };
      }
    }

    // No usable authority (mcp_root failures collapse here via fall-through).
    return { bound: false, unboundReason: "no_workspace_authority" };
  }

  async function resolveReadWorkspaceBinding(expectedWorkspaceRoot) {
    if (expectedWorkspaceRoot !== undefined) {
      const target = proveCallWorkspaceRoot(expectedWorkspaceRoot);
      if (target.error) return { error: target.error };
      return { binding: { bound: true, source: "call_target", ...target.proof } };
    }
    return { binding: await resolveWorkspaceBinding() };
  }

  // 决定 0129：registry_list 工具已删（Owner 批准的真删除式减面，20→17）。
  // 能力并入下方 lead_preflight：workers[] 条目与原 AGENT_ENTRY 同一 schema
  //（不设比原工具更紧的上限）、可选 detail=certificationEvidence 返回证据行、
  // CLI `wao registry list` 照旧。

  // 批 119：MCP 绑定状态查询与会话级项目选择两个工具已真删除（Owner 批准的
  // 减面，23→20）。绑定事实改由 lead_preflight.workspace 投影；每实例共享的
  // 会话选择不复存在——读类工具按调用带 expectedWorkspaceRoot。

  const ctx = {
    register,
    mcp,
    registryPath,
    runDir,
    globalWaitTimeout,
    runnerGoneProofCache,
    runnerGoneDeps,
    resolveUserEnv,
    dispatcher,
    readLanesDoc,
    serverLanesDoc,
    readRegistryOfRequest,
    certGateFailingLanes,
    resolveBackendFor,
    DELIVERY_BOUNDED_WAIT_MS,
    withBoundedWait,
    contractCheckService,
    resolveWorkspaceBinding,
    resolveReadWorkspaceBinding,
    prepareContinueCall,
    laneProfilesFn,
    workerContextFn,
    getRegistryInventoryFn,
    getCertificationEvidenceFn,
    // 本次请求注册表句柄的读取缝（测试注入计数/桩；缺省=真实 readRegistry）。
    // lead_preflight 入口用它合成一次，失败结果原样往下传（不重读）。
    readRegistryFn,
    listRunsFn,
    runSummaryCache,
    leadPreflightRunnerGoneProbe,
    openFailuresFn,
    openFailuresReminderWaitMs,
    leadReminder,
    leadSession,
    consultsDir,
    runConsultFn,
    laneFactsLineFn,
    laneRulesFn,
    checkDispatchRouteFn,
    routeStatePath,
    laneQuotaPeekFn,
    dispatchResourceAdvisorySampleFn,
    dispatchResourceAdvisoryCommitFn,
    continueRunFn,
    correctRunFn,
    getRunStatusFn,
    collectRunMessagesFn,
    projectCollectResultFn,
    getRunDiagnosisFn,
    getRunDeliveryFn,
    getRunDeliveryReadinessFn,
    createVerificationGateFn,
    computeCandidateInventoryFn,
    decideRunDeliveryFn,
    stopRunFn,
    runAwaitResultFn,
    readRunActivityFn,
    listLeadPlaybooksFn,
    getLeadPlaybookFn,
    getRunDeliveryReviewFn,
    getRunDeliveryRepackageFn,
    runDeliveryReverifyFn,
  };
  registerLeadPreflight(ctx);
  registerRunDispatch(ctx);
  registerRunDispatchContractCheck(ctx);
  registerRunConsult(ctx);
  registerRunContinue(ctx);
  registerRunCorrect(ctx);
  registerRunStatus(ctx);
  registerRunCollect(ctx);
  registerRunDiagnose(ctx);
  registerRunDelivery(ctx);
  registerRunDeliveryDecide(ctx);
  registerRunStop(ctx);
  registerRunAwaitResult(ctx);
  registerRunActivity(ctx);
  registerResources(ctx);
  registerRunDeliveryReview(ctx);
  registerRunDeliveryRepackage(ctx);
  registerRunDeliveryReverify(ctx);


  /**
   * 第 165 批（TD-394）：run_continue 的边界门——防向下派发门、本次调用的目标
   * 证明、显式交付的 inline verification 门、车道表可用性、认证清单门。run_continue
   * 与本工具的"先停再续"共用这一份（不复制第二套接线）；返回规范工作区根与本次
   * 请求的车道表，拒绝一律是固定安全文案。
   */
  async function prepareContinueCall({ parentRunId, delivery, expectedWorkspaceRoot, registryAttempt: givenAttempt = null }) {
    // 0047 L1：防向下派发门（worker 会话拉起的 MCP 服务实例在 side effect 前被拒；
    // 判定 SSOT=nestedDispatchGuard，与 RunManager.start 同一函数零分叉）。
    try {
      assertNotNestedDispatchContext();
    } catch (e) {
      return { ok: false, text: String(e.message) };
    }
    // the continuation target comes ONLY from this call's expectedWorkspaceRoot
    // (proved canonical Git top-level). The shared service verifies the parent
    // run belongs to this target via verifyRunWorkspaceOwnership — the default
    // binding is not consulted. A missing or unprovable target refuses before
    // any mutation/fork.
    const target = proveCallWorkspaceRoot(expectedWorkspaceRoot);
    if (target.error) return { ok: false, text: target.error };
    const workspaceCwd = target.proof.root;
    // M12-9 Package B: run_continue does NOT support execution profiles, so an
    // EXPLICIT delivery must declare inline verification. 第 135 批：delivery
    // 可省——省略时子运行继承父运行已生效的合同（其 inline verification 随
    // 合同继承），所以这条门只对显式 delivery 生效。
    if (delivery !== undefined
      && !delivery?.verificationCommands
      && !delivery?.verificationUnavailableReason) {
      return { ok: false, text: CONTINUE_VERIFICATION_REQUIRED_TEXT };
    }
    // 本次续接的注册表读取结果：**唯一一条取法**——边界门合成一次（run_correct 的
    // 调用方可以把已经合成的那一份传进来：先停再续三步共用一个）；车道表也从这
    // 个对象取（`lanesDoc`），不再单收一份表、也不存在"没给就自己读"的第二条路。
    // 读取失败也原样带下去——服务在它原来的读取点重放（同一个失败文案），门按
    // "读不出"处理。
    const registryAttempt = givenAttempt ?? await readRegistryOfRequest(serverLanesDoc());
    // 车道表可用性（门按**生效条目**（车道表四轴）裁决；表不可用时在门前就返回
    // 固定文案）。
    const lanesDoc = registryAttempt.lanesDoc ?? null;
    if (lanesDoc !== null) {
      try {
        assertLanesMergeDocUsable(lanesDoc);
      } catch (e) {
        const lanesText = lanesMergeUnavailableTextOf(e);
        if (lanesText !== null) return { ok: false, text: lanesText };
        throw e;
      }
    }
    // B4（Owner 2026-10-06 批）：认证门禁覆盖续接——"父 run 创建时已过门"只在门
    // 恒开时成立，台账可能在中间把车道刷掉；继续启动的是新执行，按父 run 的装配
    // （其 agentId）过同一个共享判定，不在清单即拒（零派发零 fork）。判定用本次
    // 请求的注册表句柄（生效条目），与 continueService / 续派同一份。
    const parentAgentId = await (async () => {
      try {
        const status = await getRunStatus({ runId: parentRunId, runDir });
        return status?.agentId ?? null;
      } catch {
        return null;
      }
    })();
    if (parentAgentId) {
      let failingParent;
      try {
        failingParent = await certGateFailingLanes([parentAgentId], registryAttempt);
      } catch (error) {
        const migrationText = registryMigrationRequiredTextOf(error);
        if (migrationText !== null) return { ok: false, text: migrationText };
        throw error;
      }
      if (failingParent !== null && failingParent.length > 0) {
        return {
          ok: false,
          text: `run_continue refused by the certification-list gate (WAO_MCP_REQUIRE_CERTIFIED=1): `
            + `parent lane ${failingParent.join(", ")} has no certified/conditional record in the certification `
            + "ledger. Continuation launches new execution and re-checks the parent assembly. Certify via the CLI privileged channel, then retry.",
        };
      }
    }
    // parentAgentId 解析失败（如转录不可读）：不在门上猜——continueService 自己
    // 的父校验会处理无效父，这里不重复 fail（门只对可证明的缺席拒）。
    return {
      ok: true,
      workspaceCwd,
      registry: registryAttempt.registry,
      ...(registryAttempt.error ? { registryError: registryAttempt.error } : {}),
    };
  }


  // 决定 0129：runs_list 工具已删（Owner 批准的真删除式减面，20→17）。能力并入
  // lead_preflight 的可选 recentRuns 输入（同一 listRuns 服务、条目同形、limit
  // 1..100 与 activeOnly 都保留、含截断与 unresolvedCount 事实）；CLI
  // `wao runs list` 照旧。


  // M12-10: construction-time SSOT self-check. The names registered above (in
  // push order) must be byte-equal to the frozen toolSurface.js SSOT — same
  // count, same set, same registration order. If a tool is added/removed/
  // reordered without updating the SSOT (or vice versa), server construction
  // fails loudly here instead of emitting a tools/list that disagrees with the
  // single source of truth. Uses only the recorded names + the public SSOT.
  if (registered.length !== FROZEN_TOOL_SURFACE.length
      || !registered.every((name, i) => name === FROZEN_TOOL_SURFACE[i])) {
    throw new Error(
      "tool surface drift: registered tools do not match the frozen toolSurface.js SSOT",
    );
  }

  return mcp;
}

export { SERVER_NAME, SERVER_VERSION };
