import { mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join } from "node:path";
import { ProcessBackend, isProcessPlaceholderSessionId, SAFE_INHERITED_ENV } from "./processBackend.js";
import { QUOTA_SOURCE, httpQuotaContext, readHttpQuota } from "./httpQuota.js";
import { MinimaxCodeParser } from "./parsers/minimaxCode.js";
import { inheritedEnvNames } from "../envPolicy.js";
import { createEnvResolver } from "../application/credentialReadiness.js";
import { minimaxPurityAdvice } from "./minimaxPurity.js";

// MiniMax Code（MiniMax 官方 CLI，npm 包 `@minimax-ai/code`，bin `cli.js` / `mcode`）
// 的 backend。接线事实全部来自 2026-12-09 在本机 0.8.7 上的只读实测
// （`mcode exec --help`、probe1 一轮 `--output-format stream-json`、`--session` 续接、
// `--permission smart` 的越界写拒绝、probe6 工作树内写失败 status 3 + edit 成功）：
//
// 1. 启动：`<node> <包内 cli.js> exec --input - --cwd <工作树> --permission smart
//    --output-format stream-json`。提示词走 stdin；`--model minimax/<model.id>`；
//    有 reasoning.effort 才带 `--effort`；续接轮带 `--session <运行时会话 id>`。
//    Windows 上 `mcode.cmd` 只是 node 包装层，WAO 不用 `.cmd`。
// 2. node 版本（Lead 实测）：包里的原生模块（better-sqlite3）按**安装这个包的 node**
//    的 ABI 编译。所以起 cli.js 的 node 必须是那一个：
//      - 注册表条目写了 `binary` → 用它当 node 可执行文件（本机覆盖写装包时的 node 绝对路径）；
//      - 没写 → 用 PATH 上的 `node`；
//      - **绝不用 WAO 自己的 `process.execPath`**（WAO 由 npm script 选 Node 22，与安装
//        时的 v24 不同 → `NODE_MODULE_VERSION` 不匹配，运行起不来）。
// 3. 角色合同：`--append-system-prompt-file <本实例临时目录里的文件>`——**只在真正 spawn
//    时创建**（预检不建目录、不写文件；预检的 argv 因此不含该旗标，是命令行预算的下界，
//    由 spawn 侧的 compileInvocation 再权威检查一次）。文件在终态由 dispose 删除；
//    spawn 失败当场删除。
// 4. 权限：**永远 `--permission smart`**。`full` 放行工作目录外的写入（实测），`off` 更宽；
//    越界写的拦截语义与能力事实（含 smart 不是 OS 级写沙箱）登记在
//    `factory.js` CAPABILITY_NOTES 的 minimax-code enforcesWriteSandbox 项，本文件不复述。
// 5. 环境：私有数据目录 `MINIMAX_DATA_DIR`、区域 `MCODE_REGION` 都来自注册表里
//    本机覆盖的 env（代码不写死路径/区域）。API key 名由注册表的 credentialEnv 声明,
//    WAO 只查名字在不在（就绪面），**不把它的值传给子进程**——运行时从车道数据目录的
//    配置取 key，worker shell 不该读到它（否则可写进工作树、随交付提交出去）。
// 6. 失败：`turn.failed.error.message` 由解析器交给共享退出兜底（脱敏 + 首部截断），
//    与既有 provider 错误闭集同源归类（402 insufficient balance → provider_capacity/
//    quota_exhausted，401 → provider_auth）。404「模型不再可用」在闭集里没有专属类别：
//    run.error 带原话、诊断按"无明确信号"的失败归类（不伪造类别）。

// 运行时必需的 env 名（只名字，值不进代码/文档/转录）。
export const MINIMAX_DATA_DIR_ENV = "MINIMAX_DATA_DIR";
export const MINIMAX_REGION_ENV = "MCODE_REGION";

// 上游 provider 前缀：`--model <provider>/<model>`（实测 `--model minimax/MiniMax-M4`，
// exec 结果里 requestedModel.providerId = "minimax"）。registry 的 model.id 写裸 model id，
// 已带 `/` 时原样使用（允许显式 provider/model）。
export const MINIMAX_MODEL_PROVIDER = "minimax";
export const MINIMAX_PERMISSION_MODE = "smart";

// 起 cli.js 的 node：缺省用 PATH 上的 `node`（**不是** process.execPath——见文件头第 2 条）。
export const MINIMAX_DEFAULT_NODE_BINARY = "node";

// 角色合同临时文件：每 backend 实例一个独占目录（spawn 时创建），终态 dispose 删除。
// 目录在 os.tmpdir()（用户级），不写进工作树。
export const MINIMAX_CONTRACT_DIR_PREFIX = "wao-minimax-contract-";
const CONTRACT_FILE_NAME = "role-contract.md";

const PACKAGE_CLI_SEGMENTS = ["@minimax-ai", "code", "cli.js"];

export const MINIMAX_SESSION_REUSE_INVALID_ROUTING_ERROR =
  "minimax-code sessionReuse resume turn requires the prior provider session id "
  + "(a runtime-advertised native id: session.created.backendSessionId of the prior run — "
  + "a proc_<pid> process placeholder is not a MiniMax session id) — refusing instead of "
  + "silently starting a fresh MiniMax Code conversation";

export const MINIMAX_ENTRY_NOT_FOUND_ERROR =
  "minimax-code backend cannot locate the package entrypoint (`@minimax-ai/code/cli.js`) "
  + "under the npm global prefix; install the package (`npm i -g @minimax-ai/code`) with the "
  + "node that will run it, or set `prependArgs` to the package's cli.js path";

/**
 * 包内 cli.js 的候选位置：Windows 的 npm 全局前缀两种布局（与 codex 的 node + 脚本路径做法
 * 同款）；其余系统再从 PATH 上的 `mcode` 反查。
 */
export function minimaxCliCandidates(env = process.env, { platform = process.platform } = {}) {
  const roots = [];
  if (typeof env.APPDATA === "string" && env.APPDATA.length > 0) roots.push(join(env.APPDATA, "npm", "node_modules"));
  if (typeof env.LOCALAPPDATA === "string" && env.LOCALAPPDATA.length > 0) roots.push(join(env.LOCALAPPDATA, "npm", "node_modules"));
  const candidates = roots.map((root) => join(root, ...PACKAGE_CLI_SEGMENTS));
  if (platform !== "win32") candidates.push(...cliCandidatesFromPath(env));
  return candidates;
}

/**
 * npm 在 POSIX 上把全局 bin 建成指向包内脚本的软链接：`mcode` 展开真实路径后落在
 * `@minimax-ai/code/` 包里才认，入口取该包的 cli.js。
 */
function cliCandidatesFromPath(env) {
  const found = [];
  for (const binDir of String(env.PATH ?? "").split(delimiter)) {
    // 空项与相对项指的是当前目录，不从那里取入口。
    if (!isAbsolute(binDir)) continue;
    let target;
    try { target = realpathSync(join(binDir, "mcode")); } catch { continue; }
    for (let dir = dirname(target); dir !== dirname(dir); dir = dirname(dir)) {
      if (basename(dir) === "code" && basename(dirname(dir)) === "@minimax-ai") {
        found.push(join(dir, "cli.js"));
        break;
      }
    }
  }
  return found;
}

function isFileProbe(filePath) {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function isDirectoryProbe(dirPath) {
  try {
    return statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

/** 大小写不敏感的环境值读取（Windows env 名大小写不敏感）；空串按缺失处理。 */
function lookupEnv(envMap, name) {
  if (!envMap || typeof envMap !== "object") return null;
  const wanted = name.toUpperCase();
  for (const [key, value] of Object.entries(envMap)) {
    if (key.toUpperCase() !== wanted) continue;
    return typeof value === "string" && value.length > 0 ? value : null;
  }
  return null;
}

/** `--model` 的值：裸 model id 按上游 provider/model 语法拼接，已带 `/` 的原样用。 */
export function minimaxModelRef(modelId) {
  if (typeof modelId !== "string" || modelId.trim().length === 0) return null;
  const id = modelId.trim();
  return id.includes("/") ? id : `${MINIMAX_MODEL_PROVIDER}/${id}`;
}

/**
 * 子进程继承名单：envPolicy 的允许清单去掉注册表声明的凭据名。
 * API key 不传给 worker（运行时从车道数据目录的配置取 key）；就绪检查仍走
 * requiredCredentialNames（WAO 自己的进程环境），与本名单无关。
 */
export function minimaxChildEnvNames(agent) {
  const declared = typeof agent?.credentialEnv === "string" ? agent.credentialEnv.trim().toUpperCase() : "";
  return inheritedEnvNames(agent).filter((name) => name.toUpperCase() !== declared);
}

/**
 * 本机值探测（factory 通用能力）：共享层不按后端名分支，onboarding/doctor 都经它读。
 * 只看两件事里 WAO 能自己证明的那件——**数据目录在不在**：
 *   - 没声明/解析不到 `MINIMAX_DATA_DIR` → missingKeys（onboarding 拒写、点名该键）；
 *   - 相对路径 → invalidKeys（运行目录不同会指到不同落点）；
 *   - 绝对路径但目录不存在 → unreadyNames（doctor WARN、wao lanes 显示未就绪）。
 * 另一件（`MINIMAX_API_KEY` 在不在）走注册表 credentialEnv 声明的凭据面
 * （requiredCredentialNames / credentialReadiness），本探测不读凭据值。
 * 注册表 env 块里声明的其它承重变量名（如区域）按同一解析顺序核对，只报名字。
 */
export function probeMinimaxMachineWiring({
  agent,
  isFileFn = isFileProbe,
  processEnv = process.env,
  loadBearingEnvDecls = [],
  resolveLoadBearingEnvFull,
  userEnvValues = new Map(),
} = {}) {
  const values = {};
  const missingKeys = [];
  const invalidKeys = [];
  const unreadyNames = [];
  const agentEnv = agent?.env && typeof agent.env === "object" && !Array.isArray(agent.env) ? agent.env : {};
  // 按子进程**实际会收到的环境**判断（buildChildEnv 的继承集合 = SAFE_INHERITED_ENV + inheritedEnvNames）。
  const inherited = new Set(
    [...SAFE_INHERITED_ENV, ...inheritedEnvNames(agent ?? {})]
      .filter((name) => typeof name === "string" && name.length > 0)
      .map((name) => name.toUpperCase()),
  );
  const filteredProcessEnv = {};
  for (const [name, value] of Object.entries(processEnv ?? {})) {
    if (inherited.has(name.toUpperCase())) filteredProcessEnv[name] = value;
  }
  const userEnvReader = (name) => (userEnvValues instanceof Map && inherited.has(name.toUpperCase())
    ? userEnvValues.get(name)
    : undefined);

  for (const declared of loadBearingEnvDecls) {
    if (typeof declared?.name !== "string" || declared.name.length === 0) continue;
    const fromAgentEnv = lookupEnv(agentEnv, declared.name) !== null;
    if (!fromAgentEnv && !inherited.has(declared.name.toUpperCase())) {
      unreadyNames.push(declared.name);
      continue;
    }
    const result = typeof resolveLoadBearingEnvFull === "function"
      ? resolveLoadBearingEnvFull({
        declared,
        agentEnv,
        processEnv: filteredProcessEnv,
        userEnvReader,
        existsFn: (filePath) => { try { return isFileFn(filePath); } catch { return false; } },
      })
      : { status: "missing" };
    if (result?.status !== "ok") unreadyNames.push(declared.name);
  }

  const dataDir = lookupEnv(agentEnv, MINIMAX_DATA_DIR_ENV)
    ?? lookupEnv(filteredProcessEnv, MINIMAX_DATA_DIR_ENV)
    ?? (() => {
      const fromUserScope = userEnvReader(MINIMAX_DATA_DIR_ENV);
      return typeof fromUserScope === "string" && fromUserScope.length > 0 ? fromUserScope : null;
    })();
  if (dataDir === null) {
    missingKeys.push(MINIMAX_DATA_DIR_ENV);
  } else if (!isAbsolute(dataDir)) {
    invalidKeys.push(MINIMAX_DATA_DIR_ENV);
  } else if (!isDirectoryProbe(dataDir)) {
    unreadyNames.push(MINIMAX_DATA_DIR_ENV);
  }

  return { requiredKeys: [MINIMAX_DATA_DIR_ENV], values, missingKeys, invalidKeys, unreadyNames };
}

/**
 * MiniMax Code backend（进程式：一个 `exec` 进程 = 一轮运行）。
 *
 * 会话复用：运行时自产 `mvs_…` 会话 id（首轮由 wire 广告 → runner 运行期补记进
 * `session.created`）；resume 轮由 spawn 权威从转录取回后 in-process 送达
 * （`--session <id>`）。
 */
export class MinimaxCodeBackend extends ProcessBackend {
  supportsRoleContract = true;
  supportsSessionReuse = true;

  // 会话 id 由运行时自产（同 codex 形状）：proc_<pid> 占位不是可寻址会话 id，继承基类拒绝。
  // （续接语义的机械面由 supportsSessionReuse 承载；resume 轮 id 缺失在此 fail-closed。）

  // 一次执行一个进程：usage 是该次调用的合计（实测两轮各自 input/output/cacheRead
  // 独立计数，totalTokens = input + output + cacheRead）——本运行范围。
  usageScope = "run";
  // 上游形状：totalTokens 含 cacheRead，但 inputTokens 是**不含缓存**的输入
  // （fixture：18535 + 716 + 25384 = 44635）。缓存占比 = cacheRead ÷ (input + cacheRead)。
  inputIncludesCacheRead = false;
  // usage 只有 inputTokens/outputTokens/cacheReadTokens/cacheWriteTokens（仓库样张
  // 未见 reasoning 字段可核实 output 是否已含思考）——按 "unknown"（不猜）。
  outputIncludesReasoning = "unknown";

  reportsTokenUsage = true;
  // bash 子调用的 output.details.execution.exitCode（回退 processOutput.exitCode）是 wire
  // 原生数值退出码——命令退出码证据可产出。
  reportsCommandExitCode = true;

  // mcode 的 smart 权限策略不是 OS 级写沙箱（是运行时自己的权限门）——不声明
  // enforcesWriteSandbox；越界写取证走 containmentEvidence（上报写入 + 写入意图）。
  enforcesWriteSandbox = false;

  // 提示词走标准输入（`exec --input -`），不占 Windows 命令行预算。
  promptViaStdin = true;

  // 额度读取（契约见 factory 的 quotaReaderFor）：国内区与国际区是两个站点，缺省是国内区。
  quotaSource = QUOTA_SOURCE;

  // 看板的订阅品牌（闭集在 application/quotaBoard.js）。
  brandOf() {
    return "minimax";
  }

  async quotaContext(agent, opts = {}) {
    const region = lookupEnv(agent.env, MINIMAX_REGION_ENV)
      ?? (await (opts.resolver ?? createEnvResolver()).resolve(MINIMAX_REGION_ENV)).value ?? "cn";
    return httpQuotaContext(agent, region === "cn" ? "minimaxi.com" : "minimax.io", agent.credentialEnv, opts);
  }

  async readQuota(_agent, opts) {
    return readHttpQuota(opts);
  }

  /**
   * 表达力：`--model`（provider/model 语法）与 `--effort` 直接翻译；contextWindow 无
   * CLI 参数、providerID/variant 会进车道身份四元组——表达不了的一律硬拒，不静默丢弃。
   */
  validateAgentPolicy(agent) {
    if (agent?.model?.providerID !== undefined || agent?.model?.variant !== undefined) {
      throw new Error(
        "minimax-code backend cannot express model.providerID/model.variant "
        + "(only model.id is handed to the runtime, as `<provider>/<model>` via `--model` — rejected instead of silently dropping routing fields)",
      );
    }
    if (agent?.model?.contextWindow) {
      throw new Error("minimax-code backend cannot express model.contextWindow (no CLI flag for it)");
    }
    // model.id 与 reasoning.effort 可以直接表达。
  }

  constructor(opts = {}) {
    super({
      parserClass: MinimaxCodeParser,
      buildArgs: (agent, task) => {
        const args = ["exec", "--input", "-"];
        // 工作树显式交给 --cwd（与 spawn cwd 同值；smart 权限策略按它定工作区范围）。
        args.push("--cwd", String(agent.cwd ?? "."));
        args.push("--permission", MINIMAX_PERMISSION_MODE);
        args.push("--output-format", "stream-json");
        // 会话复用：resume 轮续接运行时的会话；id 缺失/占位在派发前拒绝（绝不静默开新会话）。
        if (task.sessionReuse?.turn === "resume") {
          const priorSessionId = task.priorProviderSessionId;
          if (typeof priorSessionId !== "string" || priorSessionId.length === 0
            || isProcessPlaceholderSessionId(priorSessionId)) {
            throw new Error(MINIMAX_SESSION_REUSE_INVALID_ROUTING_ERROR);
          }
          args.push("--session", priorSessionId);
        }
        const modelRef = minimaxModelRef(agent.model?.id);
        if (modelRef !== null) args.push("--model", modelRef);
        if (agent.reasoning?.effort) args.push("--effort", agent.reasoning.effort);
        // 角色合同走文件：路径只在真正的 spawn 时存在（见 spawn）；预检阶段不带该旗标
        // （预算下界，spawn 侧 compileInvocation 权威复检）。
        if (typeof task.roleContractFile === "string" && task.roleContractFile.length > 0) {
          args.push("--append-system-prompt-file", task.roleContractFile);
        }
        // 车道 args 透传放在最后（ad-hoc 旗标，如 --no-ptc；托管旗标由 registry 拒绝）。
        args.push(...(Array.isArray(agent.args) ? agent.args : []));
        return args;
      },
      // env 允许清单去掉注册表声明的凭据名：API key 不传给 worker（见文件头第 5 条）。
      credentialEnvNames: (agent) => minimaxChildEnvNames(agent),
      ...opts,
    });
    // 包内 cli.js 候选（生产 = npm 全局前缀；测试注入自建路径，绝不依赖本机安装）。
    this._cliCandidates = Array.isArray(opts.cliCandidates) ? [...opts.cliCandidates] : null;
    this._contractDir = null;
  }

  /**
   * 执行前缀：`<node> <cli.js>`。node = 注册表的 binary（装包时用的那个 node）或 PATH 上的
   * `node`——**绝不用 process.execPath**。cli.js 的查找见 minimaxCliCandidates；人工
   * `prependArgs` 可整段覆盖入口（那里找不到时用）。
   */
  async resolveInvocationPrefix(agent) {
    const configuredBinary = typeof agent?.binary === "string" ? agent.binary.trim() : "";
    const nodeBinary = configuredBinary.length > 0 ? agent.binary : MINIMAX_DEFAULT_NODE_BINARY;
    const configuredPrependArgs = Array.isArray(agent?.prependArgs) ? agent.prependArgs.map(String) : [];
    if (configuredPrependArgs.length > 0) return { binary: nodeBinary, args: configuredPrependArgs };
    const candidates = this._cliCandidates ?? minimaxCliCandidates();
    const cliJs = candidates.find((candidate) => isFileProbe(candidate));
    if (cliJs === undefined) throw new Error(MINIMAX_ENTRY_NOT_FOUND_ERROR);
    return { binary: nodeBinary, args: [cliJs] };
  }

  /**
   * 角色合同文件只在真正 spawn 时创建（预检不建目录、不写文件——`runDispatch` 的
   * 命令行预算探针会新建 backend 实例只调 `preflightInvocation`，预检建文件会在 %TEMP%
   * 留残留）。spawn 失败当场 dispose（run 尚未接管清理）。
   */
  async spawn(agent, task) {
    const enriched = task && typeof task === "object" ? { ...task } : task;
    if (enriched && typeof enriched.roleContract === "string" && enriched.roleContract.length > 0) {
      enriched.roleContractFile = this._writeRoleContractFile(enriched.roleContract);
    }
    try {
      return await super.spawn(agent, enriched);
    } catch (error) {
      await this.dispose();
      throw error;
    }
  }

  _writeRoleContractFile(roleContract) {
    if (this._contractDir === null) {
      this._contractDir = mkdtempSync(join(tmpdir(), MINIMAX_CONTRACT_DIR_PREFIX));
    }
    const filePath = join(this._contractDir, CONTRACT_FILE_NAME);
    writeFileSync(filePath, roleContract, "utf8");
    return filePath;
  }

  /** 本机值探测（factory 通用能力；implementation 见 probeMinimaxMachineWiring）。 */
  probeMachineWiring(input = {}) {
    return probeMinimaxMachineWiring(input);
  }

  /** 终态清理：删除角色合同临时目录（幂等；单次失败不抛出）。 */
  async dispose() {
    const dir = this._contractDir;
    this._contractDir = null;
    if (dir === null) return;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // 目录被占用等：留给 OS 临时清理，不因收尾失败让 run 终态处理崩掉。
    }
  }

  // worker 纯净建议（可选能力，factory 的 workerPurityAdviceFor 查询；判定本体在 minimaxPurity.js）。
  workerPurityAdvice(agent, opts) { return minimaxPurityAdvice(agent, opts); }
}
