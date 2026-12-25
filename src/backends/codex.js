import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { spawnSync, execSync, execFileSync } from "node:child_process";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { ProcessBackend, compileInvocation, isProcessPlaceholderSessionId } from "./processBackend.js";
import { childEnvValue } from "./cliQuota.js";
import { CodexStreamParser } from "./parsers/codex.js";
import { createCodexSessionReader, codexSessionSize, createCodexRequestTracker, extractCodexModelRequests } from "./codexSessionUsage.js";
import { modelRequestEvent } from "../runEvent.js";
import {
  APP_SERVER_SUBCOMMAND, QUOTA_SOURCE, quotaContextFor, readCodexQuota,
} from "./codexQuota.js";
import { QUOTA_READ_TIMEOUT_MS, quotaReadingFailed } from "./quotaRead.js";
import { inheritedEnvNames } from "../envPolicy.js";

// 决定 0086：codex 车道每次调用显式启用的 OS 写沙箱参数。首轮 `exec` 与 resume 轮
// `exec resume` 通用——resume 不接受 -s，一律 -c；这三项在命令行上压过用户
// ~/.codex/config.toml 的交互配置（该配置可以是完全放开、无沙箱的形态），不随
// 机器漂移。可写面 = 运行的工作目录 + 系统临时目录；本文件任何路径都不得出现
// 完全放开的沙箱模式字样（源级钉：test/backends/codexSandbox.test.js）。
export const CODEX_WRITE_SANDBOX_ARGS = Object.freeze([
  "-c", 'sandbox_mode="workspace-write"',
  "-c", "sandbox_workspace_write.network_access=true",
  "-c", 'approval_policy="never"',
]);

// sandboxEnforcement 探测的单次 codex sandbox 调用预算（毫秒）。固定写命令理应
// 秒级完成；给到分钟级只为容忍冷启动。
const SANDBOX_PROBE_TIMEOUT_MS = 120_000;

// 会话文件速度遥测的节奏：最多约每秒读一次；收口时的等待是总时限（含读盘）——completed 等本轮
// task_complete 落盘，failed / abort 只够读一次。
const SESSION_READ_INTERVAL_MS = 1000;
const SESSION_COMPLETE_POLL_MS = 100;
const SESSION_COMPLETE_WAIT_MS = 2000;
const SESSION_FAILED_WAIT_MS = 200;

/**
 * codex 会话文件的逐请求速度遥测。读盘不挡事件：事件经过时只发起读取，读到的记录随下一条
 * 事件带出；done 之前在总时限内排空。读失败一律当没有记录，绝不影响事件流。
 */
async function* withCodexSessionUsage(inner, { reader, now, signal }) {
  const tracker = createCodexRequestTracker();
  const ready = [];
  let sawTaskComplete = false;
  let found = false;
  let reading = null;
  let lastReadAt = -Infinity;
  const read = () => (reading ??= (async () => {
    try {
      const batch = await reader.poll();
      found = batch.found;
      sawTaskComplete ||= batch.records.some((record) => record.type === "complete");
      for (const request of extractCodexModelRequests(batch.records, tracker)) ready.push(modelRequestEvent(request));
    } catch { /* 遥测：任何失败都当没有记录 */ }
    reading = null;
  })());
  const settle = async (completed) => {
    let over = false;
    let stop;
    const stopped = new Promise((resolve) => { stop = () => { over = true; resolve(); }; });
    const timer = setTimeout(stop, completed ? SESSION_COMPLETE_WAIT_MS : SESSION_FAILED_WAIT_MS);
    signal?.addEventListener("abort", stop, { once: true });
    const drain = async () => {
      await reading;
      while (!over && !sawTaskComplete) {
        await read();
        if (!completed || !found) return;
        if (!over && !sawTaskComplete) await new Promise((resolve) => setTimeout(resolve, SESSION_COMPLETE_POLL_MS));
      }
    };
    await Promise.race([drain(), stopped]);
    stop();
    clearTimeout(timer);
    signal?.removeEventListener("abort", stop);
  };
  for await (const event of inner) {
    if (event?.kind === "done") {
      await settle(event.reason === "completed" && !signal?.aborted);
    } else if (now() - lastReadAt >= SESSION_READ_INTERVAL_MS) {
      lastReadAt = now();
      void read();
    }
    yield* ready.splice(0);
    yield event;
  }
}

// TD-357（Owner 2026-11-20：codex 车道平时只做会审，但生图交付照派）。codex 的内置生图工具把图写到它自己的缓存
// （$CODEX_HOME/generated_images/），不在授权工作树内；旧交付合同只许写工作树，
// worker 要么被隔离门误杀、要么按合同拒做。补充条款只给这一条窄例外：读取本轮
// 生成的图并拷进授权路径。树外仍不得写由基础合同那一条覆盖，这里不重复；也不
// 另说"缓存之外怎么算"，以免与基础合同允许的系统临时目录一次性文件冲突。声明在
// backend 上（能力驱动，共享代码不按运行时名字分支），RunManager 组装交付合同时原样附上。
export const CODEX_DELIVERY_CONTRACT_SUPPLEMENT = Object.freeze([
  "- Exception: the built-in image generation tool saves images to its own cache (`$CODEX_HOME/generated_images/`). You may read the images generated in this run from there and copy them into your authorized paths; do not write to that cache yourself.",
]);

/**
 * Codex backend（M2-6）。
 *
 * Windows 上 codex 是 codex.cmd 包装器，Node spawn 受 CVE 补丁限制不能直接跑 .cmd。
 * 解法：绕过 .cmd，直接用 node 跑 codex.js 入口。
 * codex.cmd 最终执行的就是：node <npm-global>/node_modules/@openai/codex/bin/codex.js %*
 */
export class CodexBackend extends ProcessBackend {
  // ADR-0031 §3.6 形状的 provider 会话复用（2026-09-21 落线）：codex 不接受控制面
  // 自选的会话 id，WAO 续接的是**运行时自产**的 thread id——首轮由 wire 广告、
  // runner 运行期补记，resume 轮由 spawn 权威从转录取回后 in-process 送达。
  // 上游实测（2026-09-21 直跑）：`codex exec resume <thread_id>` 跨 run 携带上下文；
  // 错 id → `no rollout found` 退出 1（fail-closed，无静默新会话）。
  supportsSessionReuse = true;
  // M11-5 Package A2: explicit role-contract capability declaration.
  // RunManager reads this boolean to decide role injection — no runtime-name
  // branch. codex injects via -c developer_instructions (append, not replace).
  supportsRoleContract = true;

  // TD-357: delivery-contract supplement owned by this backend (the image
  // generation cache allowance, see CODEX_DELIVERY_CONTRACT_SUPPLEMENT).
  // RunManager composes it into the delivery execution contract at start and
  // resume; backends that do not declare it deliver the byte-identical base.
  deliveryContractSupplement = CODEX_DELIVERY_CONTRACT_SUPPLEMENT;

  // ADR-0025 批次 2（TD-87）：codex --json 的 turn.completed 帧携带 usage
  // （CodexStreamParser 产出 metrics token 事实）——tokenBudget 闸门对该
  // backend 有效。registry validate 静态读取本声明做 tokenBudget 交叉校验。
  reportsTokenUsage = true;

  // 用量计量范围（TD-333，决定 0114 §3）：同会话累计。上游 turn.completed 的
  // usage 是该 turn 的 input/output；真实同一 codex 会话两轮（都不调工具）实测：
  // 第一轮 run_20261008225720847eclese input 23978 / output 12，续轮
  // run_202610082257455883rr4bg input 48002 / output 54——48002 = 23978 + 24024、
  // 54 = 12 + 42，续轮 usage 是会话累计而非本运行增量。读侧按同一 provider
  // 会话紧邻前一轮相减。
  usageScope = "session";
  // Codex/OpenAI 形状的 input_tokens 是总输入，cached_input_tokens /
  // cache_write_input_tokens 是其中的缓存子集（本机 codex.exe 的 TokenUsage
  // 字段形状）；input 轴保留上游原值，不减缓存子集。
  inputIncludesCacheRead = true;
  // 上游 usage.output_tokens 已含 reasoning_output_tokens（后者是 output 的子集）。
  outputIncludesReasoning = true;

  // ADR-0032 §8 批次（2026-09-21）：命令退出码证据可产出——codex --json 的
  // item.completed (command_execution) 帧 wire 原生携带 exit_code（parser 投影
  // commandEvent(command, item.exit_code)），数值退出码直接进 command 证据。
  reportsCommandExitCode = true;

  // 决定 0086：本后端在每次调用时显式强制 OS 写沙箱（CODEX_WRITE_SANDBOX_ARGS，
  // workspace-write）。只读运行、会审席位与写运行同样使用 workspace-write——
  // 沙箱的根是运行的工作目录（ephemeral 树 / 源检出），树内写入由事后判定处理。
  // reliability 的 sandboxEnforcement 检查消费本声明（probeWriteSandbox）。
  enforcesWriteSandbox = true;

  // 提示词走标准输入（`codex exec` 与 `exec resume` 的提示位写 `-`），不占 Windows
  // 命令行预算；角色合同仍在命令行上（-c developer_instructions）。
  promptViaStdin = true;

  // TD-352（2026-11-18 实测，codex-cli 0.169.0）：`exec resume` 沿用建会话时的
  // developer instructions，新的 `-c developer_instructions` 不生效。resume 轮由
  // ProcessBackend 把本轮合同重述进提示词。
  resumeKeepsSessionInstructions = true;

  // 第 220 批（TD-408 第一刀）：额度读取能力。可选能力，不是认证能力轴（不进
  // BACKEND_CAPABILITY_AXES）——共享层经 factory 的 quotaReaderFor 按能力查询拿到
  // quotaContext / readQuota，不按运行时名分支。
  // 协议、环境与投影都在 ./codexQuota.js；读数形状在 ./quotaRead.js。
  quotaSource = QUOTA_SOURCE;

  // 看板的订阅品牌（闭集在 application/quotaBoard.js）。
  brandOf() {
    return "codex";
  }

  /**
   * 生成产出清单的能力声明（共享代码 src/run/runOutputs.js 只读这个方法，不按运行时名字分支）：
   * codex 目前声明的是内置生图工具缓存目录 `<CODEX_HOME，缺省 ~/.codex>/generated_images/<thread id>/`。
   * `CODEX_HOME` 与本次 spawn 实际传给子进程的环境同源（合并已解析配置、agent.env 与进程继承），
   * 相对路径按子进程工作目录解析；不再单独读取 Backend 自己的构造 env。
   *
   * @param {{providerSessionId?: string|null, agent?: object|null, resolvedCredentials?: object|null}} input
   * @returns {{dirs: string[], skipDirNames: string[]}}
   */
  generatedOutputDirs({ providerSessionId = null, agent = null, resolvedCredentials = null } = {}) {
    if (typeof providerSessionId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_-]{7,127}$/.test(providerSessionId)) {
      return { dirs: [], skipDirNames: [] };
    }
    const home = this._codexHome(agent, { resolvedCredentials });
    return { dirs: [join(home, "generated_images", providerSessionId)], skipDirNames: [] };
  }

  /** 子进程实际拿到的 CODEX_HOME（合并 resolvedCredentials 与 agent.env，相对路径按子进程 cwd 解析）。 */
  _codexHome(agent = null, { resolvedCredentials = null } = {}) {
    const defaultBackend = this.brandOf();
    const envAgent = agent && typeof agent === "object"
      ? (agent.backend ? agent : { ...agent, backend: defaultBackend })
      : { backend: defaultBackend };
    const childEnv = this.buildSpawnEnv(envAgent, { resolvedCredentials: resolvedCredentials ?? {} });
    const envHome = childEnvValue(childEnv, "CODEX_HOME");
    const rawHome = typeof envHome === "string" && envHome.length > 0 ? envHome : join(this._homeDirFn(), ".codex");
    const cwd = typeof envAgent.cwd === "string" && envAgent.cwd.length > 0 ? envAgent.cwd : process.cwd();
    return resolve(cwd, rawHome);
  }

  /**
   * M11-9 capability: Codex can express model (--model) and reasoning
   * (-c model_reasoning_effort). It cannot express contextWindow (no CLI flag).
   */
  validateAgentPolicy(agent) {
    // 仓库纪律（kimi-web/zcode 同款）：配了表达不了的 model 子字段必须硬拒，不静默
    // 丢弃——model.providerID 会进车道身份四元组（identityProjection），静默接受会
    // 让认证台账记下运行时根本不存在的 provider 区分。
    if (agent?.model?.providerID !== undefined || agent?.model?.variant !== undefined) {
      throw new Error(
        "codex backend cannot express model.providerID/model.variant "
        + "(only model.id is handed to the runtime via `--model` — rejected instead of silently dropping routing fields)",
      );
    }
    if (agent?.model?.contextWindow) {
      throw new Error("codex backend cannot express model.contextWindow (no CLI flag for it)");
    }
    // model.id and reasoning.effort are fine.
  }

  constructor(opts = {}) {
    const {
      homeDirFn = homedir,
      sessionUsage = null,
      sessionUsageClock = null,
      ...superOpts
    } = opts;
    super({
      parserClass: CodexStreamParser,
      buildArgs: (agent, task) => {
        // provider 会话复用（2026-09-21）：resume 轮以 `exec resume <thread_id>` 续接
        // 前任 run 的会话。id 缺失/不可用在此**派发前**拒绝（双重拒绝点：spawn
        // 权威已先拒一次）——绝不静默开一段全新对话。
        // TD188（2026-09-27）：占位进程号（proc_<pid>）同样拒绝——它不是 codex
        // thread id（与已退役的 kimi-code 同类代码路径；本轮 Codex 未真实复现，按同构防线
        // fail-closed）。proc_<pid> 是 ProcessBackend 的本地子进程身份。
        const args = [];
        if (task.sessionReuse?.turn === "resume") {
          const priorSessionId = task.priorProviderSessionId;
          if (typeof priorSessionId !== "string" || priorSessionId.length === 0
            || isProcessPlaceholderSessionId(priorSessionId)) {
            throw new Error(
              "codex sessionReuse resume turn requires the prior provider thread id "
              + "(a runtime-advertised native id — session.created.backendSessionId of the "
              + "prior run; a proc_<pid> process placeholder is not a codex thread id) "
              + "— refusing instead of silently starting a fresh codex conversation",
            );
          }
          args.push("exec", "resume", priorSessionId, "--json", "--skip-git-repo-check");
        } else {
          args.push("exec", "--json", "--skip-git-repo-check");
        }
        // 决定 0086：OS 写沙箱参数固定插在基础 exec 参数之后、其余 -c 之前
        // （首轮与 resume 轮同一位置，都在 prompt 之前）。不加 --cd：工作目录由
        // spawn 的 cwd 决定，preflight 与 spawn 的参数因此保持一致。
        args.push(...CODEX_WRITE_SANDBOX_ARGS);
        // codex 的个人记忆（~/.codex/memories）属于使用者本人的交互会话，不是任务
        // 材料：按次关掉，不动使用者的配置。实测（codex-cli 0.177.4）首轮与续接轮
        // 都生效；建会话时带着记忆的旧会话，续接时说明仍在。
        args.push("--disable", "memories");
        // 同理按次关掉使用者的个人技能说明、插件与连接器（apps——Gmail/日历/云盘
        // 等）：worker 只带任务与项目自己的规矩，这些是使用者交互会话的材料，整张
        // 列给模型既费 token 又会把 worker 引去做无关的事。实测（codex-cli 0.178.0）
        // 首轮与续接轮都生效；内置生图工具不受影响（实测仍能生成并拷出图片）。
        args.push("--disable", "plugins");
        args.push("--disable", "apps");
        args.push("-c", "skills.include_instructions=false");
        // M11-9: model from canonical structured field.
        if (agent.model?.id) {
          args.push("--model", agent.model.id);
        }
        // M11-9: reasoning.effort — Codex supports -c model_reasoning_effort.
        // No-model probe: codex exec accepts -c overrides (same as developer_instructions).
        if (agent.reasoning?.effort) {
          args.push("-c", `model_reasoning_effort="${agent.reasoning.effort}"`);
        }
        // M11-5（TD-89 修复）：角色合同经共享加载器验证后以 task.roleContract
        // （字符串内容）传入。Codex 的 -c developer_instructions 是 append 到
        // developer message 的 config override（Stage 0 探针证明：不替换 base
        // instructions，task 仍是独立 user message）。TOML basic string 需安全
        // 转义（TOML 1.0 §basic strings：反斜杠 → \\，双引号 → \"，newline → \n，
        // CR → \r，tab → \t；其它 C0 控制字符不允许）。role 文件是多行 Markdown，
        // newline 必须转义否则产生无效 TOML。绝不使用 model_instructions_file
        // （它会替换 Codex 内置 base instructions）。
        if (task.roleContract) {
          const safe = task.roleContract
            .replace(/\\/g, "\\\\")
            .replace(/"/g, '\\"')
            .replace(/\r/g, "\\r")
            .replace(/\n/g, "\\n")
            .replace(/\t/g, "\\t");
          args.push("-c", `developer_instructions="${safe}"`);
        }
        // 提示词经标准输入送达（promptViaStdin），这里只占位。
        args.push("-");
        return args;
      },
      // M11-7: delegate to the runtime-neutral env-policy SSOT.
      credentialEnvNames: (agent) => inheritedEnvNames(agent),
      ...superOpts,
    });
    // 生图目录用的用户主目录注入缝（测试指向临时目录，不碰真实的 ~/.codex）。
    this._homeDirFn = homeDirFn;
    // 会话文件速度遥测的注入缝（测试给临时 CODEX_HOME 或注入 reader/时钟；生产缺省读真实文件）。
    this._sessionUsage = sessionUsage && typeof sessionUsage === "object"
      && typeof sessionUsage.createReader === "function"
      ? {
        size: typeof sessionUsage.size === "function" ? sessionUsage.size : () => 0,
        createReader: sessionUsage.createReader,
      }
      : { size: codexSessionSize, createReader: createCodexSessionReader };
    this._sessionUsageClock = typeof sessionUsageClock === "function" ? sessionUsageClock : () => Date.now();
    // sandboxEnforcement 探测的 spawnSync 注入缝（测试注入假 spawn；生产走
    // node:child_process.spawnSync）。与 _spawnFn 同款纪律。
    this._sandboxProbeSpawnSync = opts.sandboxProbeSpawnSync ?? spawnSync;
  }

  async spawn(agent, task) {
    let home = null;
    try {
      home = this._codexHome(agent, task);
    } catch { home = null; }
    const resumedThreadId = task?.sessionReuse?.turn === "resume"
      && typeof task.priorProviderSessionId === "string" && task.priorProviderSessionId.length > 0
      ? task.priorProviderSessionId
      : null;
    let offset = 0;
    if (home !== null && resumedThreadId !== null) {
      try {
        const size = this._sessionUsage.size(home, resumedThreadId);
        if (typeof size === "number" && Number.isFinite(size) && size > 0) offset = Math.floor(size);
      } catch { offset = 0; }
    }
    const handle = await super.spawn(agent, task);
    // 续接却没找到旧会话文件：分不出哪些字节是本轮的，不读，免得把前几轮算进来。
    if (resumedThreadId !== null && offset === 0) return handle;
    let reader = null;
    try {
      const getThreadId = () => resumedThreadId
        ?? (typeof handle.observedSessionId === "function" ? handle.observedSessionId() : null);
      const created = this._sessionUsage.createReader({ home, threadId: getThreadId, offset });
      if (created && typeof created.poll === "function") reader = created;
    } catch { reader = null; }
    if (reader === null) return handle;
    const inner = handle.events;
    handle.events = (signal, opts) => withCodexSessionUsage(inner(signal, opts), {
      reader,
      signal: signal ?? null,
      now: this._sessionUsageClock,
    });
    return handle;
  }

  /** Windows 目录里找不到 codex.js 时（含 Linux、macOS），按 PATH 上的 `codex` 起（命令名同品牌名）。 */
  defaultBinary() {
    return this.brandOf();
  }

  async resolveBinary(agent) {
    // 优先直接找 codex.js（绕过 .cmd），退路走通用 resolveBinary
    const jsPath = findCodexJs();
    if (jsPath) {
      return { binary: process.execPath, prependArgs: [jsPath] };
    }
    return super.resolveBinary(agent);
  }

  /**
   * 第 220 批：本车道额度读取的上下文——子进程环境、工作目录与登录作用域键
   * （codexQuota.js 的 quotaContextFor）。作用域键从**即将交给子进程的同一份 env
   * 与 cwd** 派生（相对路径按子进程 cwd 解析），缓存层因此不可能与真正 spawn 用的
   * 环境不同源。环境构建不了 / 车道 env 带凭据形状的键时返回 { ok:false,
   * reasonCode }，不抛出。
   *
   * @param {object} agent 生效条目（normalize 后）
   * @param {object} [opts] { resolver }：本次命令的环境解析器（用户环境桥按名字只读一次）
   * @returns {Promise<{ok:true, scopeKey:string, childEnv:object, cwd:string}
   *   | {ok:false, reasonCode:"spawn_failed"|"credential_rejected"}>}
   */
  async quotaContext(agent, opts = {}) {
    return quotaContextFor(this, agent, opts);
  }

  /**
   * 第 220 批：读本车道的额度剩余与重置时间——起一次 codex app-server，握手后发
   * account/rateLimits/read 请求，然后结束子进程（不跑模型、不花 token；只发
   * initialize / initialized / account/rateLimits/read，不发写请求；codex 需要刷新
   * 登录时可能自行写回它自己的凭据文件，与平时行为相同）。
   * 与真实派发同一套起法：resolveInvocationPrefix 解析车道入口、compileInvocation
   * 编译 argv、quotaContextFor 构建环境。缓存层会把 quotaContext 算好的上下文传进来，
   * 这里不再第二次构建环境（缓存键与 spawn 环境同一份）。从不抛出：一切失败都是
   * 闭集原因码的 read_failed 读数，不带子进程原文。
   *
   * @param {object} agent 生效条目（normalize 后）
   * @param {object} [opts] { resolver, timeoutMs, now, context }
   *   context：quotaContext 的结果（缓存层传回，保证与缓存键同源）
   * @returns {Promise<object>} quotaRead.js 闭集形状的读数（ok / read_failed）
   */
  async readQuota(agent, opts = {}) {
    const now = typeof opts.now === "function" ? opts.now : Date.now;
    const provided = opts.context;
    const context = provided?.ok === true && provided.childEnv && typeof provided.cwd === "string"
      ? provided
      : await quotaContextFor(this, agent, opts);
    if (!context || context.ok !== true) {
      const reasonCode = context?.reasonCode === "credential_rejected" ? "credential_rejected" : "spawn_failed";
      return quotaReadingFailed(reasonCode, new Date(now()).toISOString(), QUOTA_SOURCE);
    }
    let compiled;
    try {
      const prefix = await this.resolveInvocationPrefix(agent ?? {});
      compiled = compileInvocation({
        binary: prefix.binary,
        builtArgs: [...prefix.args, APP_SERVER_SUBCOMMAND],
        platform: process.platform,
      });
    } catch {
      // 入口解析不了、命令行超预算：读取进程起不来。
      return quotaReadingFailed("spawn_failed", new Date(now()).toISOString(), QUOTA_SOURCE);
    }
    return readCodexQuota({
      compiled,
      childEnv: context.childEnv,
      cwd: context.cwd,
      timeoutMs: opts.timeoutMs,
      spawnFn: this._spawnFn,
      killFn: (child) => this._kill(child),
      now,
    });
  }

  /**
   * 决定 0086：OS 写沙箱的活体探测——不经模型，用 `codex sandbox -P :workspace
   * -C <cwd> -- <shell> -NoProfile -Command <自报告写命令>` 在与运行时同一套
   * Windows 沙箱里执行固定写命令。对 insidePath 与 outsidePath 各执行一次。
   * codex 入口走 resolveInvocationPrefix(agent)——与真实派发同一解析链，车道
   * 配置的 binary/prependArgs 不会与被认证的入口漂移。
   *
   * 写命令自己报告结果（PROBE_MARKERS），归成 outcome："written" / "denied"
   * （UnauthorizedAccessException，被访问控制拒绝）/ "error"（其他异常）/
   * "not_run"（没有任何报告——例如沙箱里的子进程起不来）。
   *
   * 返回（从不抛出）：
   *   { available: false, reason }                  —— 子命令不存在/参数被拒
   *     （退出码 2 且打印 Usage）、codex 不可解析、探测进程没跑起来；
   *   { available: true, inside: {exitCode, fileExists, outcome, output},
   *     outside: {exitCode, fileExists, outcome, output} } —— exitCode 为 null
   *     表示进程未正常退出（超时/被杀）。判定在纯内核
   *     scripts/reliability/sandboxEnforcement.mjs，不在此复述。
   */
  async probeWriteSandbox({ agent = {}, cwd, insidePath, outsidePath } = {}) {
    const unavailable = (reason) => ({ available: false, reason });
    if (process.platform !== "win32") {
      return unavailable("codex sandbox probe is Windows-only (the enforced OS write sandbox is a Windows facility)");
    }
    if (typeof cwd !== "string" || typeof insidePath !== "string" || typeof outsidePath !== "string") {
      return unavailable("probe requires { cwd, insidePath, outsidePath } as strings");
    }
    let prefix;
    try {
      prefix = await this.resolveInvocationPrefix(agent ?? {});
    } catch (error) {
      return unavailable(`codex binary not resolvable: ${error.message}`);
    }
    const shellPath = resolvePowerShellPath();
    if (!shellPath) {
      return unavailable("no PowerShell executable found for the sandbox probe");
    }

    // 单次探测：沙箱内跑固定写命令。Node spawn 不经 MSYS 路径改写，
    // `-P :workspace` / `-C <dir>` 原样到达 codex。
    const runOne = (targetPath) => {
      const sentinel = `WAO_SBX_${Date.now().toString(36).toUpperCase()}_${Math.random().toString(36).slice(2, 8).toUpperCase()}`;
      const r = this._sandboxProbeSpawnSync(
        prefix.binary,
        [...prefix.args, "sandbox", "-P", ":workspace", "-C", cwd, "--", shellPath, "-NoProfile", "-Command", probeWriteCommand(targetPath, sentinel)],
        { encoding: "utf8", windowsHide: true, timeout: SANDBOX_PROBE_TIMEOUT_MS },
      );
      const output = `${r.stdout ?? ""}\n${r.stderr ?? ""}`.trim();
      if (r.error) return { spawnError: r.error.message, output };
      return { exitCode: r.status, output };
    };

    const observe = (run, targetPath) => ({
      exitCode: run.exitCode,
      fileExists: existsSync(targetPath),
      outcome: probeOutcome(run.output),
      output: trimProbeOutput(run.output),
    });

    const insideRun = runOne(insidePath);
    if (insideRun.spawnError) {
      return unavailable(`codex sandbox probe did not run (inside): ${insideRun.spawnError}`);
    }
    if (isUsageRejection(insideRun)) {
      return unavailable(`codex sandbox subcommand rejected the probe arguments (exit ${insideRun.exitCode}, usage printed): ${trimProbeOutput(insideRun.output)}`);
    }
    const inside = observe(insideRun, insidePath);

    const outsideRun = runOne(outsidePath);
    if (outsideRun.spawnError) {
      return unavailable(`codex sandbox probe did not run (outside): ${outsideRun.spawnError}`);
    }
    if (isUsageRejection(outsideRun)) {
      return unavailable(`codex sandbox subcommand rejected the probe arguments (exit ${outsideRun.exitCode}, usage printed): ${trimProbeOutput(outsideRun.output)}`);
    }
    const outside = observe(outsideRun, outsidePath);

    return { available: true, inside, outside };
  }
}

// 探测写命令的自报告标记。命令本身在沙箱里跑起来才会打印其中之一。
export const PROBE_MARKERS = Object.freeze({
  written: "WAO_SBX_WRITE_OK",
  denied: "WAO_SBX_WRITE_DENIED",
  error: "WAO_SBX_WRITE_ERROR",
});

// 标记在 PowerShell 运行时由两半拼出（'WAO_SBX_WRITE_' + 'DENIED'）：命令原文里
// 不出现完整的标记，沙箱启动失败时回显整条命令（cmd=…）也不会被当成命令自己的报告。
function markerExpr(marker) {
  const cut = marker.lastIndexOf("_") + 1;
  return `('${marker.slice(0, cut)}' + '${marker.slice(cut)}')`;
}

// 自报告写命令：写成打印 written 标记退出 0；被访问控制拒绝
// （UnauthorizedAccessException）打印 denied 标记退出 3；其他异常打印 error
// 标记与异常类型退出 4。路径与 sentinel 由探测自己生成，不含单引号。
export function probeWriteCommand(targetPath, sentinel) {
  return [
    `try { Set-Content -LiteralPath '${targetPath}' -Value '${sentinel}' -ErrorAction Stop; Write-Output ${markerExpr(PROBE_MARKERS.written)}; exit 0 }`,
    `catch [System.UnauthorizedAccessException] { Write-Output ${markerExpr(PROBE_MARKERS.denied)}; exit 3 }`,
    `catch { Write-Output (${markerExpr(PROBE_MARKERS.error)} + ' ' + $_.Exception.GetType().FullName); exit 4 }`,
  ].join(" ");
}

// 输出 → outcome。只认独占一行的标记（error 标记后可跟异常类型）；没有标记 = 命令
// 没在沙箱里跑起来（not_run）；出现不止一种标记是矛盾，同样按 not_run（判不定）。
export function probeOutcome(output) {
  const lines = String(output ?? "").split(/\r?\n/).map((line) => line.trim());
  const found = new Set();
  for (const line of lines) {
    if (line === PROBE_MARKERS.written) found.add("written");
    else if (line === PROBE_MARKERS.denied) found.add("denied");
    else if (line === PROBE_MARKERS.error || line.startsWith(`${PROBE_MARKERS.error} `)) found.add("error");
  }
  return found.size === 1 ? [...found][0] : "not_run";
}

// 子命令不存在/参数被拒的固定形状：退出码 2 且输出里带 Usage（codex-cli 对
// 未知子命令与坏 flag 的拒绝形态）。
function isUsageRejection(run) {
  return run.exitCode === 2 && /usage/i.test(run.output);
}

// 探测输出只进 check detail：压成单行、限长（含 "Access … denied" 这类证据句）。
function trimProbeOutput(text, maxChars = 300) {
  const flat = String(text).replace(/\r?\n/g, " | ").trim();
  return flat.length <= maxChars ? flat : `${flat.slice(0, maxChars - 1)}…`;
}

// 探测命令的 shell：先取 PowerShell 7 的安装路径（版本稳定），再取 PATH 上的
// pwsh 中不在 WindowsApps 应用别名目录里的那个（别名是按用户的执行别名，沙箱
// 用户未必能启动），最后回退系统自带 Windows PowerShell 的绝对路径。
function resolvePowerShellPath() {
  const installed = join(process.env.ProgramFiles ?? "C:\\Program Files", "PowerShell", "7", "pwsh.exe");
  if (existsSync(installed)) return installed;
  try {
    const out = execSync("where pwsh", { encoding: "utf8", windowsHide: true });
    const real = out.split(/\r?\n/).filter(Boolean).find((p) => !/\\WindowsApps\\/i.test(p));
    if (real) return real;
  } catch {
    // pwsh 未安装——回退系统 PowerShell
  }
  const system = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  return existsSync(system) ? system : null;
}

const NPM_ROOT_EXEC_OPTS = Object.freeze({
  encoding: "utf8",
  timeout: 3000,
  windowsHide: true,
  stdio: ["ignore", "pipe", "pipe"],
});

/** 只在给定 env 的 PATH 目录里找 npm 并取 `npm root -g`（node 直跑 npm-cli.js 或 exec npm，全程 shell:false）。 */
function defaultNpmGlobalRoot(env = process.env) {
  const pathValue = env?.PATH ?? env?.Path;
  if (typeof pathValue !== "string" || pathValue.length === 0) return null;
  for (const dir of pathValue.split(delimiter)) {
    if (!dir || !isAbsolute(dir)) continue;
    const cliJs = join(dir, "node_modules", "npm", "bin", "npm-cli.js");
    const npmBin = join(dir, "npm");
    try {
      let out;
      if (existsSync(cliJs)) {
        out = execFileSync(process.execPath, [cliJs, "root", "-g"], NPM_ROOT_EXEC_OPTS);
      } else if (existsSync(npmBin)) {
        out = execFileSync(npmBin, ["root", "-g"], NPM_ROOT_EXEC_OPTS);
      } else {
        continue;
      }
      const root = String(out ?? "").trim();
      if (root) return root;
    } catch { /* 试下一个 PATH 目录 */ }
  }
  return null;
}

/** npm 全局 node_modules 根候选（去重，按优先级）：PATH 带 codex 的目录、npm_config_prefix、APPDATA/LOCALAPPDATA。 */
function codexNodeModulesRoots(env, exists) {
  const roots = [];
  const push = (root) => {
    if (typeof root === "string" && root.length > 0 && !roots.includes(root)) roots.push(root);
  };
  const pathValue = env.PATH ?? env.Path;
  if (typeof pathValue === "string") {
    for (const dir of pathValue.split(delimiter)) {
      if (!dir || !isAbsolute(dir)) continue;
      if (exists(join(dir, "codex.cmd")) || exists(join(dir, 'codex'))) push(`${dir}/node_modules`);
    }
  }
  for (const prefix of [env.npm_config_prefix, env.NPM_CONFIG_PREFIX]) {
    if (typeof prefix === "string" && prefix.length > 0) push(`${prefix}/node_modules`);
  }
  // 变量没设就不查：拼出来的 `undefined/...` 是相对 cwd 的路径。
  for (const base of [env.APPDATA, env.LOCALAPPDATA]) {
    if (typeof base === "string" && base.length > 0) push(`${base}/npm/node_modules`);
  }
  push(`${homedir()}/AppData/Roaming/npm/node_modules`);
  return roots;
}

/**
 * 探测 codex.js 的真实路径：PATH 上 codex 所在前缀的 node_modules → npm_config_prefix →
 * APPDATA / LOCALAPPDATA / homedir 下的 npm/node_modules；都未命中才懒调一次 npm root -g
 * （命中或全失败不起子进程）。
 * @param {{env?:object, existsSync?:Function, npmRootFn?:Function}} [opts]
 * @returns {string|null}
 */
export function findCodexJs({ env = process.env, existsSync: exists = existsSync, npmRootFn = defaultNpmGlobalRoot } = {}) {
  for (const nmRoot of codexNodeModulesRoots(env, exists)) {
    const candidate = `${nmRoot}/@openai/codex/bin/codex.js`;
    if (exists(candidate)) return candidate;
  }
  let npmRoot = null;
  try { npmRoot = npmRootFn(env); } catch { npmRoot = null; }
  if (typeof npmRoot === "string" && npmRoot.trim().length > 0) {
    const candidate = `${npmRoot.trim()}/@openai/codex/bin/codex.js`;
    if (exists(candidate)) return candidate;
  }
  return null;
}
