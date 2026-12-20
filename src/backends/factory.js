// src/backends/factory.js
//
// SSOT：按 agent.backend 构造 backend 实例的唯一共享工厂。
//
// 历史：同款构造曾散在 cli.js / shared.js / backgroundRunner.js 多处，
// 分支语义一致但各自漂移风险高。收敛后全部构造点（backgroundRunner.js、
// commands/shared.js）共用本模块。
//
// 注入点：
//   - fetchImpl：HTTP 家族（kimi-web）使用（测试注入；不注入走默认 fetch）。
//   - waoCliPath：进程式 backend（claude-code / codex / zcode）使用。
//     显式注入优先；未注入时内部调 getWaoCliPath() 解析。
//     backgroundRunner.js 在启动时算好传入（每次进程一次）；
//     commands/shared.js 走薄委托不传参，每次调用由工厂内部解析——两种现状行为均不变。
//
// 刻意不在本工厂的构造点（禁止并入）：
//   - src/smoke.js：独立小分支、不传 waoCliPath，是刻意的最小探测面。
//
// （2026-10-04 修订：src/mcp/server.js 的 resolveBackendFor 曾在此列为独立构造点
//  ——那份五后端手抄名单漂移漏掉 kimi-web/zcode/deepseek-acp，误拒其 continuable/
//  correctable 派发。现改为薄包装：构造委托本工厂，仅"未知 backend → null"的
//  fail-closed 闸门留在包装层。parity 钉：mcpRunDispatch.test.js。）

import { ClaudeCodeBackend } from "./claudeCode.js";
import { CodexBackend } from "./codex.js";
import { DeepSeekAcpBackend } from "./deepSeekAcp.js";
import { KimiWebBackend } from "./kimiWeb.js";
import { MinimaxCodeBackend } from "./minimaxCode.js";
import { AntigravityCliBackend } from "./antigravityCli.js";
import { ZcodeBackend } from "./zcode.js";
import { getWaoCliPath } from "../waoCliPath.js";
// 承重运行时 env 的声明与解析（application 是 core 的下层：本工厂向下 import 合法）。
// 工厂把“该后端需要的承重变量”注入后端模块，后端模块只实现自己的探测，
// 共享层不出现后端身份串。

/**
 * 按 agent.backend 选对应后端实例。
 *
 * @param {object} agent - 规范化后的 agent（含 backend 字段）
 * @param {object} [opts]
 * @param {Function} [opts.fetchImpl] - HTTP 家族 backend（kimi-web）
 *   的 fetch 注入（测试；不注入走默认 fetch）。
 * @param {string} [opts.waoCliPath] - worker 注入用的 WAO CLI 入口路径；
 *   未注入时内部调 getWaoCliPath() 解析（TD-90）。
 */
export function backendFor(agent, { fetchImpl, waoCliPath } = {}) {
  // kimi-web（HTTP attach，`kimi web` 本地服务器的官方 REST API）。构造零副作用；fetchImpl 注入
  // 是 HTTP 家族的测试缝（HTTP 家族不需要 waoCliPath）。
  if (agent.backend === "kimi-web") {
    return new KimiWebBackend(fetchImpl ? { fetchImpl } : {});
  }
  const cliPath = waoCliPath ?? getWaoCliPath();
  if (agent.backend === "claude-code") return new ClaudeCodeBackend({ waoCliPath: cliPath });
  if (agent.backend === "codex") return new CodexBackend({ waoCliPath: cliPath });
  // minimax-code：MiniMax 官方 CLI（`@minimax-ai/code`，npm bin `mcode`）。与 codex
  // 同款进程族接线：node 起包内 cli.js、提示词走 stdin、角色合同走临时文件；构造零副作用。
  if (agent.backend === "minimax-code") return new MinimaxCodeBackend({ waoCliPath: cliPath });
  // antigravity-cli：Google Antigravity 官方 CLI（`agy`，单个 exe）。进程族接线：提示词走
  // stdin 的 stream-json 一行、沙箱 + 每轮内联 settings、`--conversation` 续接；构造零副作用。
  if (agent.backend === "antigravity-cli") return new AntigravityCliBackend({ waoCliPath: cliPath });
  // ADR-0031（B-2）：DSH ACP 集成面（dsh --profile acp）。构造零副作用——
  // containment 资产 detect / resume fail-closed / argv 预算都在
  // preflightInvocation（spawn 前、transcript 前）执行。
  if (agent.backend === "deepseek-acp") return new DeepSeekAcpBackend();
  // zcode（进程式 stdio app-server，驱动智谱 ZCode 桌面版捆绑 CLI 的 ZCode
  // Protocol v1）。进程式
  // 家族：与 claude-code/codex 同款注入 waoCliPath（构造零副作用）。
  if (agent.backend === "zcode") return new ZcodeBackend({ waoCliPath: cliPath });
  throw new Error(`Unsupported backend: ${agent.backend}`);
}

/**
 * 通用“本机值探测”能力（会审）：按 agent.backend 构造后端，调用它的
 * probeMachineWiring（缺省 = 该后端没有本机值面）。共享层（onboarding、
 * laneTempRegistry 等）只调本函数——不出现后端身份串，也不自己按运行时名分支。
 *
 * 承重环境变量的声明与解析由**调用方**注入（application 层持有声明表，工厂不
 * 上向 import 应用层）；这里只把声明、解析器与文件探测原样传给后端模块。
 *
 * 返回 `{requiredKeys, values, missingKeys, invalidKeys, unreadyNames}`：
 *   - values：本机核实到、应当写进 laneOverrides 的值（只写核实过的）；
 *   - missingKeys/invalidKeys：缺失/不可信的必需键（调用方据此拒绝写盘）；
 *   - unreadyNames：承重环境变量名（只报名字，不打印值）。
 *
 * @param {object} agent 合成后的生效条目
 * @param {object} [options]
 * @param {Function} [options.existsFn] 文件存在性探测（注入）
 * @param {Object<string,string>} [options.processEnv] 进程环境
 * @param {Array<{name:string, kind:string}>} [options.loadBearingEnvDecls] 承重变量声明（调用方按后端查表注入）
 * @param {(declared:object)=>{status:string}} [options.resolveCandidate] 承重变量解析（调用方注入）
 * @returns {{requiredKeys:string[], values:object, missingKeys:string[], invalidKeys:string[], unreadyNames:string[]}}
 */
export function probeMachineWiring(agent, { isFileFn, processEnv = process.env, loadBearingEnvDecls = [], resolveLoadBearingEnvFull, userEnvValues } = {}) {
  const empty = { requiredKeys: [], values: {}, missingKeys: [], invalidKeys: [], unreadyNames: [] };
  let backend;
  try {
    backend = backendFor(agent);
  } catch {
    return empty;
  }
  if (typeof backend.probeMachineWiring !== "function") return empty;
  return backend.probeMachineWiring({ agent, isFileFn, processEnv, loadBearingEnvDecls, resolveLoadBearingEnvFull, userEnvValues });
}

/**
 * 额度读取能力查询（第 220 批，TD-408 第一刀）：按 agent.backend 构造后端，它
 * 实现了 quotaContext / readQuota 就交出读取器，否则 null——共享层只调本函数，
 * 不出现后端身份串，也不自己按运行时名分支（仓库不变量 3）。null 即"该车道没有
 * 额度数据源"。这是可选能力，不是认证能力轴：不进 BACKEND_CAPABILITY_AXES。
 *
 * 返回的读取器：
 *   source          数据源标签（进读数的 source 字段）
 *   contextOf(agent, { resolver }) → Promise<null（没有数据源）| {ok:true, scopeKey, …后端自用，可含凭据，不得输出}
 *     | {ok:false, reasonCode}>  一次调用算出读取进程的全部输入（环境、cwd 与作用域键）
 *   read(agent, { resolver, timeoutMs, now, context }) → Promise<object>
 *     quotaRead.js 闭集形状的读数；context 是 contextOf 的结果，缓存键与 spawn 环境同源
 *
 * @param {object} agent - 规范化后的 agent（读 backend 与车道入口/环境）
 * @param {object} [opts] - 透传 backendFor
 * @returns {{ source: string|null, contextOf: Function, read: Function }|null}
 */
export function quotaReaderFor(agent, opts = {}) {
  let backend;
  try {
    backend = backendFor(agent, opts);
  } catch {
    return null; // 未知后端：能力面不猜
  }
  if (typeof backend.readQuota !== "function" || typeof backend.quotaContext !== "function") return null;
  return {
    source: typeof backend.quotaSource === "string" ? backend.quotaSource : null,
    contextOf: (a, o) => backend.quotaContext(a, o),
    read: (a, o) => backend.readQuota(a, o),
  };
}

/**
 * 额度看板的品牌能力查询（quotaReaderFor 同类的可选能力）：按 agent.backend 构造
 * 后端，它实现了 brandOf 就交出品牌字符串，否则 null——没有额度读取能力、读失败
 * （没有 key 等）的车道同样给得出品牌。品牌闭集与订阅排序在 application/quotaBoard.js；
 * 共享层不出现后端身份串，也不自己按运行时名分支（仓库不变量 3）。
 *
 * @param {object} agent - 规范化后的 agent（读 backend 与车道 model/env）
 * @param {object} [opts] - 透传 backendFor
 * @returns {string|null}
 */
export function quotaBrandFor(agent, opts = {}) {
  let backend;
  try {
    backend = backendFor(agent, opts);
  } catch {
    return null; // 未知后端：品牌不猜
  }
  let brand = null;
  try {
    brand = typeof backend.brandOf === "function" ? backend.brandOf(agent) : null;
  } catch {
    brand = null;
  }
  return typeof brand === "string" && brand.length > 0 ? brand : null;
}

/**
 * worker 纯净体检的可选能力查询（quotaReaderFor / quotaBrandFor 同类）：按
 * agent.backend 构造后端，它实现了 workerPurityAdvice 就返回其建议——
 * null（纯净）或 { detail, fix }（给 doctor 的 INFO 文案，不含任何文件内容）；
 * 没实现该能力的后端返回 null，构造或调用抛错一律 null。哪些车道的纯净取决于
 * 使用者自己的设置，判定本体在各后端的能力实现体（kimiWebPurity.js /
 * minimaxPurity.js）——共享层不出现后端身份串、不按运行时名分支（仓库不变量 3）。
 *
 * @param {object} agent - 规范化后的 agent
 * @param {object} [opts] - 透传 backendFor 与能力实现（homeDir/readFileFn/agentId）
 * @returns {null|{detail: string, fix: string}}
 */
export function workerPurityAdviceFor(agent, opts = {}) {
  let backend;
  try {
    backend = backendFor(agent, opts);
  } catch {
    return null; // 未知后端：纯净面不猜
  }
  if (typeof backend.workerPurityAdvice !== "function") return null;
  try {
    return backend.workerPurityAdvice(agent, opts) ?? null;
  } catch {
    return null;
  }
}

// ── 服务端中止实现的选择（wao stop / run_stop 的服务端路由，唯一选择处） ─────────
//
// 会话记录（session.created）带 serveUrl 的运行，停止时由这里按会话记录的 backend
// 选中止实现——runStop 只调本函数，自身不按后端名分支（仓库不变量 3）。返回值的调用
// 形状 = serveStopVerify.executeStopWithVerification 消费的 {abort, session,
// messages, sessionStatus}。
//   - backend 缺省：不猜——不发任何请求，抛 SERVER_STOP_ROUTE_TEXT.unresolved，
//     调用方据此不认领终态。
//   - kimi-web：鉴权要 token，token 不在转录里——取派发该运行的 registry agent
//     （loadAgent 回调，由调用方按 run.started.agentId 绑定读取）；agent 须同为该
//     backend、serveUrl 去尾斜杠后与会话记录相同，否则不发任何请求。token 在这里
//     就解析（resolveCredentials 回调给出派发时同一条 user-env 桥的值）：取不到同样
//     算解析失败。
//   - 其余 backend：没有服务端中止。
// 解析失败一律抛固定文案（不回显 token、URL 或 registry 内容）；调用方据此不认领终态。

export const SERVER_STOP_ROUTE_TEXT = Object.freeze({
  agentUnavailable:
    "stop route unavailable: the registry entry of the agent that dispatched this run could not be read "
    + "(no registry path, unreadable registry, or the agent is no longer registered); no stop request was sent "
    + "and the worker may still be running",
  agentMismatch:
    "stop route unavailable: the registry agent that dispatched this run no longer matches the session record "
    + "(different backend or serveUrl); no stop request was sent and the worker may still be running",
  credentialUnavailable:
    "stop route unavailable: the bearer token of the agent that dispatched this run could not be resolved "
    + "(token file or environment variable); no stop request was sent and the worker may still be running",
  unsupported:
    "stop route unavailable: this session's backend has no server-side abort; no stop request was sent "
    + "and the worker may still be running",
  unresolved:
    "stop route unavailable: the stop target could not be resolved; no stop request was sent "
    + "and the worker may still be running",
});

/** 会话记录里的 backend——写进停止事实的 backend 字段；缺省如实记 null（不猜）。 */
export function serverStopBackendOf(session) {
  return typeof session?.backend === "string" && session.backend.length > 0
    ? session.backend
    : null;
}

/** 停止未核实告警里的会话称谓（直接用 backend 名，缺时 "unknown"）。 */
export function serverStopSessionLabel(session) {
  return serverStopBackendOf(session) ?? "unknown";
}

/**
 * @param {object} session — 会话记录（backend / serveUrl / backendSessionId）
 * @param {object} [opts]
 * @param {Function} [opts.fetchImpl] — HTTP 注入（kimi-web 分支原样传入构造）
 * @param {() => Promise<object>} [opts.loadAgent] — 取派发该运行的 registry agent；
 *   只在需要鉴权的 backend 上调用
 * @param {(agent: object) => Promise<Record<string, string>>} [opts.resolveCredentials] —
 *   该 agent 的凭据环境值（派发时的同一条 user-env 桥）；只在 agent 校验通过后调用
 * @returns {Promise<{abort: Function, session: Function, messages: Function, sessionStatus: Function}>}
 */
export async function serverStopTargetFor(session, { fetchImpl, loadAgent, resolveCredentials } = {}) {
  const backend = serverStopBackendOf(session);
  if (backend === null) {
    throw new Error(SERVER_STOP_ROUTE_TEXT.unresolved);
  }
  if (backend === "kimi-web") {
    let agent = null;
    try {
      agent = typeof loadAgent === "function" ? await loadAgent() : null;
    } catch {
      agent = null;
    }
    if (!agent || typeof agent !== "object") throw new Error(SERVER_STOP_ROUTE_TEXT.agentUnavailable);
    if (agent.backend !== backend
      || typeof agent.serveUrl !== "string" || typeof session.serveUrl !== "string"
      || trimTrailingSlash(agent.serveUrl) !== trimTrailingSlash(session.serveUrl)) {
      throw new Error(SERVER_STOP_ROUTE_TEXT.agentMismatch);
    }
    let resolvedCredentials = {};
    try {
      resolvedCredentials = typeof resolveCredentials === "function" ? (await resolveCredentials(agent)) ?? {} : {};
    } catch {
      resolvedCredentials = {};
    }
    try {
      return new KimiWebBackend(fetchImpl ? { fetchImpl } : {})
        .stopTarget(agent, session.backendSessionId, { resolvedCredentials });
    } catch {
      throw new Error(SERVER_STOP_ROUTE_TEXT.credentialUnavailable);
    }
  }
  throw new Error(SERVER_STOP_ROUTE_TEXT.unsupported);
}

function trimTrailingSlash(value) {
  return value.replace(/\/+$/, "");
}

/**
 * backend 类声明的能力轴闭集（ADR-0032 §2 声明闭集全量——组件层
 * backendCapabilityConsistencyChecks 的逐轴对账基准）。增补成员要同时改
 * （a）各 backend 类的诚实声明、（b）本闭集、（c）组件层双向对账判据、
 * （d）docs/certification-runbook.md 认证节的能力轴分层骨架；谁来定见 ADR-0032 §2。
 */
export const BACKEND_CAPABILITY_AXES = Object.freeze([
  "supportsRoleContract",
  "supportsSessionReuse",
  "supportsInFlightCorrection",
  "replayByRespawn",
  "reportsTokenUsage",
  "reportsCommandExitCode",
  "enforcesWriteSandbox",
]);

/**
 * 每 backend 的条件与限制说明——单一出处（TD-162 生成层批次，2026-09-22 从
 * docs/usage.md 手写能力对照表各格条件文字迁移并压缩：保留可判定语义，删叙述）。
 *
 * 消费者：scripts/gen-certification.mjs（渲染进 docs/surface/certification.md，
 * 字节钉由 test/isolation-infra/docsSurface.test.js + docs-consistency.test.js 守卫）。
 * 纪律：
 *   - 这里只写**派生不出**的条件/限制语义（fail-closed 分叉、通道形状、绑定事实）；
 *     判定词（支持/不支持/条件；model 栏为必填/可选＋写法）与档位集合由生成器对 validateAgentPolicy 的行为
 *     探针派生，不在此复述——静态文本复述探针可派生的集合会制造第二份会漂的值。
 *   - 键集：三个 policy 面（model / reasoning / contextWindow）＋
 *     BACKEND_CAPABILITY_AXES 成员（仅承载额外条件者）。缺席 = 该轴无额外条件
 *     （判定词即全部语义）。
 *   - 成员增补属 Owner 决策：新 backend 必须在此登记条件说明（无则显式空对象）。
 *   - `vitalSigns` 是每个 backend 的必填项（决定 0069，Owner 2026-10-13："WAO 抽象
 *     原则统一，适配层 case by case"）：写明控制面在这条后端上读得到哪些生命体征、
 *     哪些会落成转录事实、有哪些"等不到进展"的收口门以及它们与体征的关系。口径
 *     只有一条——没有生命体征才由控制面收口，有生命体征去留归 Lead；做不到的
 *     地方在这里如实登记为例外。生成器缺项即红。
 */
export const CAPABILITY_NOTES = Object.freeze({
  "claude-code": Object.freeze({
    contextWindow: "无 CLI 参数可表达，配了即拒",
    supportsSessionReuse: "`--session-id` / `--resume`（opaque uuid 由控制平面派生）",
    supportsRoleContract: "`--append-system-prompt`（内容直传，恰好一次）；`--resume` 不采用新值，resume 轮另把本轮合同重述在提示词前面",
    supportsInFlightCorrection: "stdin stream-json 排队（同一活进程；delivered 证明字节被接受，不证明模型执行了该轮）",
    reportsTokenUsage: "result 帧 usage",
    enforcesWriteSandbox: "无 OS 写沙箱——CLI 未接线沙箱参数，WAO 不做 OS 级写入拦截；交付运行中 WAO 检查后端上报的写入与写入意图，判定越界时运行以 `workdir_escape` 失败",
    vitalSigns: "可读体征：stdout 事件；转录静默满 5 分钟起取样——后代进程在干活落 `process_active`、工作目录文件变化落 `files_changed`（只供观察）。没有轮内\"等不到进展\"的收口门（可选 `silentTimeout` 只管启动后零事件，默认关）：取样读到什么都不收口；长思考期间读不到体征",
  }),
  codex: Object.freeze({
    contextWindow: "无 CLI flag 可表达，配了即拒",
    supportsSessionReuse: "`codex exec resume <thread_id>`；id 由 codex 自产（thread.started.thread_id）、runner 运行期补记入 `session.created`；resume 轮 id 缺失即派发前拒绝",
    supportsRoleContract: "`-c developer_instructions` 追加（TOML 安全转义；不替换 base instructions）；`exec resume` 不采用新值，resume 轮另把本轮合同重述在提示词前面",
    reportsTokenUsage: "turn.completed 帧 usage",
    enforcesWriteSandbox: "每次 `exec` / `exec resume` 显式传 `-c sandbox_mode=\"workspace-write\"` 等三项（压过用户 config.toml）；可写面 = 运行的工作目录 + 系统临时目录（`%TEMP%` 可写是已知边界），关联工作树的 git 元数据在树外不可写；活体证据 = reliability `sandboxEnforcement`（`codex sandbox -P :workspace` 探测，不经模型）",
    vitalSigns: "可读体征：stdout 事件；转录静默满 5 分钟起取样——后代进程在干活落 `process_active`、工作目录文件变化落 `files_changed`（只供观察）。没有轮内\"等不到进展\"的收口门（可选 `silentTimeout` 只管启动后零事件，默认关）：取样读到什么都不收口；长思考期间读不到体征",
  }),
  // minimax-code。上游事实 = 2026-12-09 对本机 MiniMax Code 0.8.7 的只读实测
  // （详见 src/backends/minimaxCode.js 文件头与 docs/certification-runbook.md 原语表）。
  "minimax-code": Object.freeze({
    model: "裸 model id 按上游 `<provider>/<model>` 语法下发 `--model`（`minimax/<model.id>`；已带 `/` 的原样用，允许显式 provider 前缀，如网关模型）；`model.providerID`/`model.variant` 配了即拒（路由在 model 语法里，静默丢弃会让认证台账记下不存在的 provider 区分）；`model.contextWindow` 无 CLI 参数可表达，配了即拒；不配 model 时用运行时自带模型。已知缺口：运行时把显式 model 换掉时 stream-json 发 `model.replaced`，WAO 未投影（现有事件类型没有模型身份事实——不发明形状），转录里的模型身份因此可能与实际执行的模型不一致",
    reasoning: "`--effort` 直传（值闭集由 registry 校验，档位是否受支持由上游按模型广告的档位在开轮前校验——不支持的档位以非零退出失败，不静默降级）；本车道固定 `max`（Owner 12-09 定；mcode 0.8.7 自带模型配置的 effortOptions 是 low/medium/high/xhigh/max/default，最高档 max）。`--effort` 只作用于本次运行，不写回会话（`--session` 续接恢复会话自己的档位）",
    supportsRoleContract: "`--append-system-prompt-file <路径>`（本次运行实例的临时目录里的文件，内容直传；合同可能很长，不占 Windows 命令行预算；启动时读一次，终态删除）",
    supportsSessionReuse: "`exec --session <id>`；id 由运行时自产（`mvs_…`，session.started / exec.completed 的 sessionId 字段）、runner 运行期补记入 `session.created`；resume 轮 id 缺失或为 `proc_<pid>` 占位即派发前拒绝（绝不静默开新会话）",
    reportsTokenUsage: "turn.completed 帧 usage（inputTokens/outputTokens/cacheReadTokens；totalTokens = input + output + cacheRead，input 不含缓存）",
    reportsCommandExitCode: "bash 子调用的 `output.details.execution.exitCode`（回退 `output.details.processOutput.exitCode`）是 wire 原生数值退出码",
    enforcesWriteSandbox: "无 OS 写沙箱——`--permission smart` 是 mcode 自己的权限策略（实测工作目录外写入被运行时权限门拒绝），不是 OS 级沙箱；WAO 不做 OS 级写入拦截，交付运行中检查后端上报的写入与写入意图，判定越界时运行以 `workdir_escape` 失败；越界写取证走 reliability `containmentEvidence`（不能用 `sandboxEnforcement` 免模型取证）。已知缺口（如实登记）：模型自报的文件改动工具里，`save_run_code_script`（写 `.minimax/ptc/` 脚本）与 deferred `space_*`（`space_download` 等，需 space skill）的写入路径在事件流里拿不到——不映射成写入意图，隔离门看不到；`task`/`task_append` 子 agent 的工具调用是否进本 run 事件流未证实",
    vitalSigns: "可读体征：stdout stream-json 事件（`item.started` / `item.updated` 的 reasoning 与 tool_call 增量——落 `streaming` 采样、reasoning 完成落 `thinking`；写入/命令证据落 `command`/`file_written`，其余只读工具步落 `tool_use`/`tool_result`；正常完成时只读过也不判 `completed_empty`，失败且只读过按 `no_effect` 诊断（同 claude-code、kimi、deepseek））；转录静默满 5 分钟起取样——后代进程在干活落 `process_active`、工作目录文件变化落 `files_changed`（只供观察）。没有轮内\"等不到进展\"的收口门（可选 `silentTimeout` 只管启动后零事件，默认关）：取样读到什么都不收口",
  }),
  // antigravity-cli。上游事实 = 2026-12-09 对本机 `agy` 1.5.27 的只读探针（详见
  // src/backends/antigravityCli.js 文件头与 docs/certification-runbook.md 原语表）。
  "antigravity-cli": Object.freeze({
    model: "`--model` 原样直传裸 model id（`model.providerID`/`model.variant` 配了即拒——CLI 只认一个 model 值，静默丢弃会让认证台账记下不存在的路由）；`model.contextWindow` 无 CLI 参数可表达，配了即拒；不配 model 时用运行时自带模型。首轮 `init.model` 必须回显该值，不符即 fail-closed 停轮（不让运行时静默换模型）",
    reasoning: "`--effort` 直传（值闭集由 registry 校验；档位是否受支持由上游按模型广告的档位在开轮前校验——不支持的组合以 `result.status=ERROR` + `invalid model selection …` 失败、退 1，不静默降级；这是配置错误不是运行时故障）。`--effort` 每次派发都传，续接轮同样带",
    supportsRoleContract: "上游没有系统提示词参数——角色合同拼进提示词正文前缀（首轮 `roleContract + \\n\\n---\\n\\n + prompt`，与 kimi-web/zcode 同一分隔形状；prompt 级引导，非系统级隔离）；续接轮把本轮合同重述在提示词前面（RESUMED_INSTRUCTIONS_HEADER，同 claude/codex 的续修纪律）",
    supportsSessionReuse: "`--conversation <id>` 跨进程续接（2026-12-09 实测会话记得上一轮暗号）；id 由运行时自产（init/result 的 `conversation_id`）、runner 运行期补记入 `session.created`；续接轮的 init 不带 model（模型核对只在首轮）；resume 轮 id 缺失或为 `proc_<pid>` 占位即派发前拒绝（绝不静默开新会话）",
    reportsTokenUsage: "result 帧 usage（input_tokens/output_tokens/thinking_tokens/cache_read_tokens；total_tokens = input + output，input 不含缓存）",
    enforcesWriteSandbox: "不声明（保守口径）：命令跑在 Windows AppContainer 里、文件工具受 harness 权限策略约束，但 WAO 没有免模型的取证面（没有类似 `codex sandbox` 的子命令）——越界写取证走 reliability `containmentEvidence`（上报写入意图 + 写入事实），不能用 `sandboxEnforcement`。固定 `--sandbox` + 每轮内联 settings（agentMode=accept-edits、toolPermission=proceed-in-sandbox；agentMode 空串时工作区内无法新建文件——内联 `permissions.allow` 也不起作用，auto 模式会把沙箱内失败的命令静默挪到沙箱外重跑，两者都禁用；accept-edits 下工作区外写入仍被拒、命令仍在沙箱里跑、「沙箱内失败后重试」不会被挪出去）；被拒的动作以 `denied_actions` 让整轮失败。派发前自动给主仓库的 git 公共目录授 AppContainer 读权限（只读私有克隆另行核对，只授它借用的对象库）；链接工作树的核对：**不跑 git、比较前取真实路径**（`realpathSync.native`，`\\\\?\\`/8.3 短路径/junction 都归一到真实路径），只读工作树的 `.git` 指针并在 worker 写不到的位置反向核对（工作树 gitdir 的 `gitdir` 回指本工作树、`commondir` 解析出的公共目录 C 满足 `X == C\\worktrees\\<名>`、C 在真实路径上不在工作树内）——全部通过才 `icacls '<C 的真实路径>' /grant '*S-1-15-2-1:(OI)(CI)RX'`；取不到真实路径或核对不符不授权，失败只记一条 system 事实、不阻止派发（核对不符不给手动命令：可能被篡改，不要手动补授）；cwd 是仓库子目录（自身没有 `.git`、上层有）时也记一条事实、不授权。无 `result` 的零退出在事件流包装里改判失败；非零退出保留共享兜底的退出码与 stderr 尾（诊断据此认额度/登录失败）。`.agents` 的钩子在沙箱外运行（只认工作树 cwd 这一层；上层目录的同名文件不生效）。威胁模型：要防的是 worker 在本轮里改动工作区 `.agents`，由下一次 agy 启动（续接轮，或之后任何人在这棵树里启动 agy）拿到沙箱外执行——手段不限（写文件工具、沙箱命令、其他工具，各种路径写法）；不防主仓库里本来就有的 `.agents`（Owner 自己的内容，照记事实）与 Owner 自己在树外启动 agy。权威判定是「工作区 `.agents` 与主仓库 `.agents` 逐文件比对」：每轮启动前比一次，不一致就拒绝启动；每轮结束后再比一次（**必须等 agy 进程真正退出之后再做**——完成事件先于进程退出，超时按现有进程树停止路径停掉、再等一轮，仍不结束就判失败），不一致把本轮判失败（交付里不得带上）；`.agents` 本身是链接（junction/符号链接）一律拒绝；拿不到经过核对的主仓库根目录时，`.agents` 里有任何文件就拒绝。运行中按路径拦截（写类工具目标落在 `<cwd>\\.agents` 下立即失败）只为尽早停下，不承担兜底，写法覆盖不全属已知局限。已知局限：脱离进程树的后代进程（中间一层或 agy 本身先退出后留下的）不会被停掉，它在比对之后、交付打包之前写进 `.agents`，仍可能进入交付——不做兜底的理由：主仓库没有 `.agents` 时沙箱里新建它会被拒；交付本来就要经 Lead 审查，交付 diff 里出现 `.agents` 应当拒收。写类工具（`write_file`/`edit_file`/`write_to_file`/`replace_file_content`/`multi_replace_file_content`/`sed_file`/`notebook_edit`）按参数里的 `Path`/`TargetFile`/`AbsolutePath` 兜底映射写入意图（后五个只有工具清单元数据、参数形状未经实测）；被拒轮的写入步骤 `state` 仍可能是 `DONE`，所以写入事实等 `result` 才结算，`denied_actions` 非空的轮一律不记 `file_written`（改发 isError 的 tool_result 并在失败原因里写明 DONE 不代表写成）；`run_command` 的退出码只出现在输出文本（`Command exited with code N.`），不是 wire 原生数值字段，故 `reportsCommandExitCode=false`",
    vitalSigns: "可读体征：stdout stream-json 事件（`init` 核对通过落 `initialized`；`step_update` 的模型增量与工具步落有界 `streaming` 采样；写入/命令证据落 `write_intent`/`file_written`/`command`，其余只读工具步落 `tool_use`/`tool_result`；正常完成时只读过也不判 `completed_empty`，失败且只读过按 `no_effect` 诊断（同 claude-code、kimi、deepseek））；转录静默满 5 分钟起取样——后代进程在干活落 `process_active`、工作目录文件变化落 `files_changed`（只供观察）。没有轮内\"等不到进展\"的收口门（可选 `silentTimeout` 只管启动后零事件，默认关）：取样读到什么都不收口",
  }),
  "deepseek-acp": Object.freeze({
    model: "只接受 `{ id, providerID }`（ACP 的模型选项值是 provider/model 二元组 JSON，裸 id 表达不了，配了即拒）；经 `session/set_config_option` 下发，值不在 session/new 广告的选项里或响应未确认即 fail-closed 拒绝派发；resume 轮不发 set，改用 session/resume 响应 configOptions 只读核对，不符即拒；不配时新会话用 profile 缺省、resume 沿用恢复会话的模型",
    reasoning: "经 `session/set_config_option` 下发（六值闭集 ∩ ACP 广告 off/low/high/max 的交集，不发明映射）；响应未确认即 fail-closed 拒绝派发；resume 轮不发 set，改用 session/resume 响应 configOptions 只读核对，不符即拒",
    contextWindow: "无可验证设置通道，配了即拒（model 块只接受 id 与 providerID）",
    supportsSessionReuse: "关联面：resume 信封只携带前任 WAO runId，sessionId 由 spawn 权威按 runId 从转录取回、in-process 送达（不进 argv）；关联缺失/损坏/上游拒绝一律 fail-closed 拒绝，绝不静默新会话；仅 stable-workspace lane 的非 delivery 派发，delivery 一律 fresh",
    supportsRoleContract: "per-dispatch `--patch` personaPrefix（结构化序列化）",
    reportsTokenUsage: "ACP 面没有用量（`PromptResponse` 只带 `stopReason`，`usage_update` 是上下文占用）；轮次结束时读 dsh 自己的会话文件里每次请求的 usage，按本轮求和（0.2.2-rc.5 实测，2026-12-13）。文件找不到或格式变了，本轮就没有用量事实，不影响运行结果",
    enforcesWriteSandbox: "无 OS 写沙箱（进程级）——containment 走操作员安装的 ACP 补丁面，WAO 不在调用层强制 OS 沙箱，WAO 不做 OS 级写入拦截；交付运行中 WAO 检查后端上报的写入与写入意图，判定越界时运行以 `workdir_escape` 失败",
    vitalSigns: "可读体征：协议帧（握手落 `initialized`）。没有轮内\"等不到进展\"的收口门——握手等非 prompt 请求有 60s 超时，prompt 请求本身不设时限；轮内不落体征事实",
  }),
  // kimi-web。上游事实：只支持 kimi 2.6+——完成判定读 `GET …/agents/main/turns`（2.6.3
  // 实测，原始响应在 test/fixtures/kimi-2.6.3/）；中止与 thinking 取 2.4.0 的实测（详见
  // src/backends/kimiWeb.js 文件头）。
  "kimi-web": Object.freeze({
    model: "空白/纯空白 `model.id` 同样被拒；id 原样直传 prompts body——上游缺 model 时接口返 success 但轮次静默秒败，所以派发前硬拒；`model.providerID` / `model.variant` 配了即拒（prompts body 只认裸 model id，防迁移配置的路由字段被静默丢弃）；serveUrl/tokenEnv 亦必填",
    reasoning: "effort 直传 prompts body 的 `thinking`（车道声明与 `--reasoning` 覆盖同一通道，resume 轮同样带）；档位见判定表（探针派生），关闭思考不可配；型号与力度的搭配交给服务端校验（不支持的组合上游报 50001，派发失败），WAO 不做型号绑定；effort 缺省不发该字段",
    supportsRoleContract: "拼进 prompt 正文前缀，role/task 以 `\\n\\n---\\n\\n` 分隔（非系统级通道，prompt 级引导）",
    supportsSessionReuse: "resume 轮不 POST /sessions，直接向前任 session id POST prompts；id 取 `session.created.backendSessionId`（服务器自产 session_ id）、runner 运行期补记；resume 轮 id 缺失即派发前拒绝；完成判定同一段逻辑天然工作（turns 端点的轮按 `user_message.prompt_ids` 归属本运行的提示，历史轮不含这些 id，永不重放/误归属；提交前记下最大 ordinal 作翻页边界，往回翻到它为止）",
    supportsInFlightCorrection: "`prompts` 排队 + `prompts:steer` 转入（`steered:true` 即 delivered）；2.6.3 实测：转入后当前轮被打断、无回答结束，纠偏作为下一轮的开场消息开轮做完工作——运行在纠偏那一轮收口（答案取它，用量与工具证据跨两轮累计）；每条被接纳的纠偏都要结算：已转入的在归属轮还 running 时按住（2.7.2 实测：等原轮的在途工具调用结束才开轮，期间 prompts 列表与轮里都看不到它）、最长 30 分钟；此后从最后一次按住起等、上界同 silentTimeout，到界没有轮执行它即运行失败；steer 失败（如 40402 无活动轮）的那条上游可能仍会在后续轮执行——send_failed ≠ 一定未执行，Lead 重发前须知此不对称；它出现在某轮里照常归属，到界既不在轮里也不在队列里则按未执行结算并留一条 system 说明",
    reportsTokenUsage: "turns 端点的轮级 `usage`（input_other/output/input_cache_read/input_cache_creation）实测非零（2.6.3）；通道 = 完成时本运行各归属轮 usage 求和 → metrics 事件（首个请求取第一个归属轮 index 最小的那一步，它没有 usage 就不写），tokenBudget 闸门生效；abort 中止会话正在跑和排队的 prompt（`GET prompts`，先对 queued 逐条、再对 active `POST …/prompts/{promptId}:abort`——只停活动的，排队那条会立刻接着跑），之后稍等再读 prompts 与会话详情：2.6 中止不清已转入、还没开轮的纠偏，它会自己开一轮——又见活动的 prompt，或 `busy` 与 `main_turn_active` 不都是 false，就再中止（这几次读不重试），最多 3 轮，仍停不下抛固定文案；会话已不存在视为已停；上游拒绝/传输失败抛固定文案；绝不调服务器级 `/api/v1/shutdown`；幂等，二次调用复用首次结果），停止验证经停止探针观测会话 busy 状态（中止后会话不忙）；`wao stop` / `run_stop` 同走这条中止与验证，鉴权取 registry 里派发该运行的 agent（`run.started.agentId`，须同为 kimi-web 且 serveUrl 与会话记录一致），agent 或它的 token 取不到（token 按派发时的同一条路解析）、或对不上时不发请求、不认领终态（`run.stop_unverified` 的 outcome 为 `stop_route_unavailable`）——已知边界：中止只停模型这一轮，这一轮已经启动的命令进程跑到自己结束，会话按原规则保留（failed/aborted 的会话留作取证源）；事件流有界终止 = 每条提示的结算上界（silentTimeout，提交滞后不入轮即 silent fail）+ 无进展出口（60–240s 自适应预算 + serve 证词，见本后端的 `vitalSigns`），两出口独立并存；waitTimeout 到期只通知不终止，不构成兜底）",
    enforcesWriteSandbox: "无 OS 写沙箱——HTTP attach 远端 serve，写发生在服务器侧进程，本机调用层无沙箱面，WAO 不做 OS 级写入拦截；交付运行中 WAO 检查后端上报的写入与写入意图，判定越界时运行以 `workdir_escape` 失败",
    vitalSigns: "可读体征：最终轮结构变化（落 `streaming`）、serve 证词（落 `serve_active`）。提示提交后迟迟不入轮：`silentTimeout`，未配置时 8 拍。有最终轮无变化满 60–240s 自适应预算问 serve：不活跃或问不到即收口；活跃则续命，自上次产出增长起续命静默满 30min 仍收口（换了最终轮按新轮重计）——证词是服务端自述、无法交叉印证，口径的已登记例外",
  }),
  // zcode。上游事实 = 2026-10-01 对本机
  // zcode 0.16.9 捆绑 CLI app-server（ZCode Protocol v1）的 live 实测（详见
  // src/backends/zcode.js 文件头）；0.17.0 的复核见 docs/certification-runbook.md 原语表。
  "zcode": Object.freeze({
    model: "ref 须恰好一个 `/`、两段非空（该形状已 live 验证——backend 拆分后经 `session/setModel` 下发）；per-dispatch `--model` 覆盖同样须是 ref（裸 id 无法路由）；`model.providerID`/`model.variant` 配了即拒（路由在 ref 里）；binary 亦必填（桌面捆绑 zcode.cjs 绝对路径，桌面更新会漂移）",
    reasoning: "effort 直传 `session/setModel` 的 `options.reasoningLevel`（不发明映射）；值闭集由上游 zod 校验——域外值上游报错如实透传固定形状（`Reasoning level is required` 形缺省坑只对部分模型成立，配了才发）；effort 缺省不传 options",
    supportsRoleContract: "拼进 `session/send` content 前缀，role/task 以 `\\n\\n---\\n\\n` 分隔（对齐 kimi-web 的 ROLE_TASK_SEPARATOR 先例；协议未证实系统级通道——prompt 级引导，非 system 级隔离）",
    supportsSessionReuse: "resume 轮不 `session/create`，次序固定 `session/resume {sessionId}` → `session/setModel` → `session/setMode {sessionId, mode:\"yolo\"}` → `session/send`（setMode 每次派发都发、失败 fail-closed 拒绝——app-server create 默认 build，scorecard 实测写被权限层拦）——resume 是上游持久化恢复 + 注册进**本进程**会话表的唯一途径（bundle 核证：sessions 表每进程一张、setModel 走 requireSession、查表 miss 抛 `Session is not active`、resume 装载注册；跳过 resume 直接 setModel 必失败；依据链与各版本复核见 certification-runbook 原语表 zcode 行）；resume 帧失败/未知形状 fail-closed 拒绝派发；id 取 `session.created.backendSessionId`（zcode 的该值即上游自产 sess_ id——spawn 时刻已知，无 proc_<pid> 占位中间态）；resume 轮 id 缺失/占位即派发前拒绝（live 未逐测——bundle 源码核证形状，见 zcode.js 文件头依据链）；完成判据为【身份切片】（锚点=本轮新 user 消息，完成=parent 指向它的新 assistant 末位 step-finish；历史变异=基线 id 序列不再前缀→具名失败；resume 历史缺消息身份→发送前拒绝零 token）——上游消息 info.id/role/parentID 与 part id/messageID 已 live 探针实证在场且跨快照稳定（ZCode 3.18 起拼写为 info.messageId/parentMessageId 与 partId，两种都认，不一致按缺身份处理）（glm-flash 三轮 fresh/同进程/跨进程 resume；验收反例组在旧位置判据上实证红）",
    supportsInFlightCorrection: "app-server 协议不开放在途注入：活动轮里再发 `session/send` 返回 -32010 \"A prompt is already running for this session\"（live 实测；bundle 运行时虽有 steer 队列，协议方法表里没有注入活动轮的方法）——如实声明 false；翻转条件 = 协议出现注入活动轮的方法并有 live 证据",
    reportsTokenUsage: "本轮各 step-finish 的 tokens 求和（一步 = 一次模型请求），input 减去其中的缓存命中；4.2.0 实测与 ZCode 自己的逐请求账相等（2026-12-13）。不用 `session/usage`：它的 inputTokens 只是最近一次请求的上下文长度，cacheReadTokens 长期为 0",
    enforcesWriteSandbox: "无 OS 写沙箱——app-server 协议无沙箱参数面，WAO 不做 OS 级写入拦截；交付运行中 WAO 检查后端上报的写入与写入意图，判定越界时运行以 `workdir_escape` 失败",
    vitalSigns: "可读体征：新 part / 工具证据、模型流分片（落 `streaming`）、app-server 后代进程的 CPU / I/O / 生灭（落 `process_active`）、工作目录文件变化（落 `files_changed`）、本轮主轮请求的上游重试等待（`v4/telemetry/event` 的 `model.request.status`：仅本会话、本轮 turnId、`querySource=main_turn` 的 `model_retry_scheduled`，有效到到达时刻+delayMs+30s 余量，落 `provider_retry`；同一安排的重复通知不延长，链上其后出现 started/completed（换 requestId 也算）、turn 结束或换轮即作废且粘住——作废前首见的安排连同其重复通知不再复活续命；failed/stream_stalled 本身不续命；上游上报 maxAttempts=0（重试预算无界）时每个新安排都会重新立窗、没有自动上限，且服务端 retry-after 可把单次退避拉长到远超 300s——有体征运行的去留归 Lead）。三道收口门到点先看体征，全无才收口（约 5–10 分钟）；上游宣布本轮主轮请求不再重试（failed 且 retryable:false 或已到 maxAttempts）时不等三道门，5 秒宽限后 failed 收口；有体征没有自动上限（重试等待不重置停滞预算时钟——退避窗一过仍无进展即收口）",
  }),
});

/**
 * 每 backend 的配置表达力探针**底稿**——该 backend `validateAgentPolicy` 能接受的
 * 最小配置。消费者**只有** `scripts/gen-certification.mjs`：校验与用法见那里的
 * `checkProbeBase` / `probeExpressivity`；键集须等于 KNOWN_BACKENDS，新 backend
 * 必须在此登记底稿，缺了生成器即报错。占位值一律用一眼能看出是假的值（假 model
 * id / 回环丢弃端口 9 / 假 env 名）——不得出现真实路径、主机或凭据名。
 */
export const POLICY_PROBE_BASES = Object.freeze({
  "claude-code": Object.freeze({}),
  "codex": Object.freeze({}),
  "deepseek-acp": Object.freeze({}),
  "kimi-web": Object.freeze({
    model: Object.freeze({ id: "gen-certification-probe-model" }),
    serveUrl: "http://127.0.0.1:9",
    tokenEnv: "GEN_CERTIFICATION_PROBE_TOKEN",
  }),
  // minimax-code：model/reasoning 都可选，validateAgentPolicy 对空底稿全通过（底稿必须
  // 最小——credentialEnv 是 registry normalize 的必填面，不在这里的必填面里）。
  "minimax-code": Object.freeze({}),
  // antigravity-cli：model/reasoning 都可选（不配时用运行时自带模型与默认档位），
  // validateAgentPolicy 对空底稿全通过。
  "antigravity-cli": Object.freeze({}),
  "zcode": Object.freeze({
    model: Object.freeze({ id: "gen-certification-probe/gen-certification-probe-model" }),
  }),
});

/**
 * ADR-0025 批次 2（2026-09-21 扩到声明闭集全量，ADR-0032 §2）：backend 实例
 * 闭集能力声明的静态读取 SSOT（单一定义处）。
 *
 * 严格 `=== true`：未声明（undefined）与 truthy 非 true（"false"/1/{}）一律读为
 * false——fail-closed，"未声明"绝不读成"支持"（与 runManager 消费
 * supportsSessionReuse/supportsRoleContract 的 strict === true 纪律同款）。
 * registry validate 用这层读取做配置 × 能力交叉校验；不猜、不补默认 true。
 *
 * @param {object} backend — 任意 backend 实例（含测试注入的伪造形状）
 * @returns {Record<string, boolean>} 声明闭集全量成员 → 布尔（键集恒等于
 *   BACKEND_CAPABILITY_AXES）
 */
export function readBackendCapabilities(backend) {
  return Object.fromEntries(
    BACKEND_CAPABILITY_AXES.map((axis) => [axis, backend?.[axis] === true]),
  );
}

/**
 * ADR-0025 批次 2：按 agent.backend 构造 backend 并读取其闭集能力声明。
 *
 * 纯静态：全部 backend 类的构造函数都无副作用（不 spawn 进程、不发网络
 * 请求——spawn/fetch 只在运行时方法里被调用），`registry validate` 的加载
 * 路径因此可以零副作用地读到类声明。未知 backend → null（validate 的
 * "unknown backend" hard issue 由调用方另行报告；能力面不猜）。
 *
 * @param {object} agent — 只读 agent.backend（registry 原始条目即可）
 * @param {object} [opts] — 透传 backendFor（fetchImpl / waoCliPath 注入）
 * @returns {Record<string, boolean>|null} 声明闭集全量快照（键集 =
 *   BACKEND_CAPABILITY_AXES）；未知 backend → null
 */
export function backendCapabilitySnapshot(agent, opts = {}) {
  try {
    return readBackendCapabilities(backendFor(agent, opts));
  } catch {
    return null;
  }
}
