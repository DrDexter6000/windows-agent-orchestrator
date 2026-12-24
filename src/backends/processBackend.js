import { spawn } from "node:child_process";
import { appendFileSync, statSync } from "node:fs";
import path from "node:path";
import { doneEvent, DONE_MARKERS, runEventIsUsableEffect, runtimeActivityEvent } from "../runEvent.js";
import {
  createQuietSampler, snapshotDescendants, fingerprintWorkingTree, QUIET_SAMPLE_AFTER_MS, QUIET_SAMPLE_WINDOW_MS,
} from "./processActivity.js";
import { createSecretRedactor, isSecretEnvName } from "../secretRedaction.js";
import { startKillProcessTree } from "../platform/processTree.js";
import { platformChildEnvNames } from "../platform/childEnvNames.js";
import { NESTED_DISPATCH_BYPASS_ENV } from "../envPolicy.js";
import { RESUMED_INSTRUCTIONS_HEADER } from "../application/roleContract.js";

export const SAFE_INHERITED_ENV = new Set([
  "ALL_PROXY", "APPDATA", "COLORTERM", "COMSPEC", "HOMEDRIVE", "HOMEPATH",
  "HTTP_PROXY", "HTTPS_PROXY", "LANG", "LC_ALL", "LOCALAPPDATA", "NODE_EXTRA_CA_CERTS",
  "NO_PROXY", "NUMBER_OF_PROCESSORS", "OS", "PATH", "PATHEXT", "PROCESSOR_ARCHITECTURE",
  "PROGRAMDATA", "PROGRAMFILES", "PROGRAMFILES(X86)", "PROGRAMW6432", "SSL_CERT_DIR",
  "SSL_CERT_FILE", "SYSTEMDRIVE", "SYSTEMROOT", "TEMP", "TERM", "TMP", "USERDOMAIN",
  "USERNAME", "USERPROFILE", "WINDIR",
  ...platformChildEnvNames(),
]);

// TD188（2026-09-27）：本类 spawn 时刻写出的 backendSessionId 占位形状。纯粹的
// WAO 传输事实（本地子进程身份），绝不是 provider 原生会话 id。同一冻结形状由
// src/application/processRecovery.js（_parseProcPid——M12-19 process_missing 恢复
// 依赖）与 src/application/sessionReuse.js（绑定事实读取器的占位校验）各自解析；
// 三处保持同步，形状由 M12-19 恢复测试冻结。
export function isProcessPlaceholderSessionId(value) {
  return typeof value === "string" && /^proc_\d+$/.test(value);
}

// 第 165 批（TD-394）：encodeUserMessage 的两种返回形状归一。字符串 = 无 uuid 的
// 旧编码器；{line, uuid} = 确认型编码器（claude-code），uuid 随帧写给 provider，
// 供 --replay-user-messages 回显对账。非法形状按编码失败处理（调用方回 send_failed）。
function normalizeUserMessage(encoded) {
  if (typeof encoded === "string") return { line: encoded, uuid: null };
  if (encoded && typeof encoded.line === "string") {
    return {
      line: encoded.line,
      uuid: typeof encoded.uuid === "string" && encoded.uuid.length > 0 ? encoded.uuid : null,
    };
  }
  throw new Error("encodeUserMessage must return a string or {line, uuid}");
}

/**
 * 事件队列：把 parser 产出的事件和进程 close 信号汇成一条流。
 * 每个 handle 独立一个实例（不跨 run 共享）。
 */
class EventQueue {
  constructor() {
    this.items = [];
    this.resolveWait = null;
    this.closed = false;
    this.sawDone = false;
  }
  push(events) {
    for (const ev of events) {
      if (ev.kind === "done") this.sawDone = true;
      this.items.push(ev);
    }
    this._kick();
  }
  _kick() {
    if (this.resolveWait) {
      const r = this.resolveWait;
      this.resolveWait = null;
      r();
    }
  }
  markClosed() {
    this.closed = true;
    this._kick();
  }
  drain() {
    return this.items.splice(0);
  }
  hasItems() {
    return this.items.length > 0;
  }
}

/**
 * 通用进程式 Backend（M2-5）。
 *
 * 驱动子进程，把 stdout 喂给 parser，产出 RunEvent 流。
 * 不知道格式细节——格式逻辑全在注入的 parserClass 里。
 *
 * 职责：
 *   - spawn: 启动子进程，建 parser，返回 handle
 *   - events(signal): AsyncGenerator，从 parser 拿事件 yield；进程退出 + flush 后若无 done 则按 exit code 兜底
 *   - abort: 杀进程树（Windows: taskkill /pid /T /F）—— 主动 abort 路径
 *
 * 进程式 session = 子进程；进程死了 provider session 也随之结束——WAO 的 resume
 * 不是接回这条 session，而是按 replayByRespawn 把持久化的提示词重放进一个新进程
 *（见下方 replayByRespawn 与 RunManager.resume）。
 *
 * TD-40 进程隔离（"进程死即会话死"）的双重保证，互补非二选一：
 *   (a) Node 内置 Job Object（被动，OS 级）：自 v18+ libuv 把 spawn 子进程绑进 Job Object
 *       （JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE），父进程退出 → OS 自动杀全部子进程树。
 *       受支持的 Node 版本由 nodeVersionGuard + engines 限定（见 src/nodeVersionGuard.js）。
 *   (b) taskkill /pid /T /F（主动）：abort 时主动杀进程树（行业最佳实践，tree-kill/execa 底层同此）。
 * 不实现自定义 Job Object：违反零依赖（需 N-API/FFI 原生模块）且业界无人这样做（内置已够用，见 ADR 0013）。
 */
/**
 * 本轮写进标准输入的提示词。声明 resumeKeepsSessionInstructions 的后端在 resume 轮把
 * task.roleContract（交付合同 + 角色合同，与首轮同一拼法）重述在前面；其余情形原样返回。
 * 转录的 prompt.sent 只记 Lead 的提示词，不受影响。
 */
export { RESUMED_INSTRUCTIONS_HEADER };

export function turnPrompt(backend, task) {
  const restate = backend?.resumeKeepsSessionInstructions === true
    && task?.sessionReuse?.turn === "resume"
    && typeof task.roleContract === "string"
    && task.roleContract.length > 0;
  if (!restate) return task?.prompt;
  return `${RESUMED_INSTRUCTIONS_HEADER}\n\n${task.roleContract}\n\n---\n\n${task.prompt ?? ""}`;
}

export class ProcessBackend {
  // A dead process-backed run can only be recovered by replaying its durable
  // prompt into a fresh process. RunManager consumes this provider-neutral
  // capability instead of maintaining a runtime-name allowlist.
  replayByRespawn = true;
  constructor({
    parserClass,
    buildArgs,
    timeout = 30_000,
    waoCliPath = null,
    rawCapturePath = null,
    credentialEnvNames = () => [],
    runtimeEnv = () => ({}),
    spawnFn = null,
    // M12-16: optional provider wire encoder for in-flight corrections. When a
    // backend declares supportsInFlightCorrection it supplies a function
    // (text) => string that produces ONE whole stream-json user-message line
    // for that provider. The base ProcessBackend has no provider wire format,
    // so this defaults to null (non-correctable byte-compatible behavior).
    encodeUserMessage = null,
    // 决定 0070：静默期取样的两个探针与时钟（测试注入缝）。真 spawn 下缺省为真探针；
    // 注入了假 spawn 而没给探针 → 不取样。
    processProbe = null,
    deliverableProbe = null,
    quietClock = null,
    quietSampleAfterMs = QUIET_SAMPLE_AFTER_MS,
    quietSampleWindowMs = QUIET_SAMPLE_WINDOW_MS,
    killSpawnFn = null,
    // 第 312 批：解析器侧逐请求计时用的可注入时钟（测试注入缝；缺省 Date.now）。
    clock = null,
  } = {}) {
    if (!parserClass) throw new Error("parserClass is required");
    if (!buildArgs) throw new Error("buildArgs is required");
    this.parserClass = parserClass;
    this.buildArgs = buildArgs;
    this.timeout = timeout;
    // WAO CLI 路径（注入 worker env，让 worker 能调 wao decision/handoff 记录状态）。
    // 由 cli.js 的 backendFor 构造时传入。
    this.waoCliPath = waoCliPath;
    // M11-7: injectable spawn (default: node child_process.spawn) for tests that
    // need to inspect the child env / redaction without launching a real process.
    this._spawnFn = spawnFn ?? spawn;
    // TD-76 raw-capture：可开关旁路日志，捕获 parser 输入前的原始 stdout（每 chunk 追加写）。
    // 默认 null（关）。注入优先级：构造参数 > WAO_RAW_CAPTURE env（env 便于一次性调研，
    // 无需改代码/签名）。用途：抓 thinking/schema 等 raw 形态做调研（不臆测，守 decision 0009
    // 纪律）。不影响 transcript。注意：env 形态多 run 会追加写同一文件——单次调研用，正式
    // 按 run 隔离走构造参数（未来 backendFor 传 runId）。
    this.rawCapturePath = rawCapturePath ?? (process.env.WAO_RAW_CAPTURE || null);
    this.credentialEnvNames = credentialEnvNames;
    this.runtimeEnv = runtimeEnv;
    // M12-16: in-flight correction wire encoder (provider-specific). null on the
    // base class → correctable tasks are rejected by capability, never by name.
    this.encodeUserMessage = typeof encodeUserMessage === "function" ? encodeUserMessage : null;
    const realSpawn = this._spawnFn === spawn;
    this._processProbe = processProbe ?? (realSpawn ? (pid) => snapshotDescendants(pid) : null);
    this._deliverableProbe = deliverableProbe ?? (realSpawn ? (dir) => fingerprintWorkingTree(dir) : null);
    this._quietClock = typeof quietClock === "function" ? quietClock : () => performance.now();
    this._quietSampleAfterMs = quietSampleAfterMs;
    this._quietSampleWindowMs = quietSampleWindowMs;
    // 树杀用的 spawn（测试注入缝：taskkill 起不来时不该让承载命令崩掉）。缺省
    // null = 按本机系统结束进程树。
    this._killSpawnFn = killSpawnFn;
    this._clock = typeof clock === "function" ? clock : null;
  }

  // M12-16: provider-neutral in-flight correction capability. The base
  // ProcessBackend does NOT support queuing a follow-up turn to a running child
  // (no provider wire encoder, stdin is "ignore"). A backend opts in by
  // overriding this to true AND supplying an encodeUserMessage constructor opt.
  // Shared orchestration reads this boolean — never the runtime name.
  supportsInFlightCorrection = false;

  // TD-352：resume 轮是否仍沿用建会话时的会话级指令（角色合同所走的通道）。实测
  // （2026-11-18）claude `--resume` 不采用新的 `--append-system-prompt`，codex
  // `exec resume` 不采用新的 `-c developer_instructions`：续修轮放宽的交付合同到不了
  // worker。声明为 true 的后端在 resume 轮把本轮的角色合同重述在提示词前面（见
  // turnPrompt）。缺省 false；共享层只读这个 boolean，不认运行时名。它是传输细节，
  // 不是认证能力轴（不进 BACKEND_CAPABILITY_AXES）；只在提示词走标准输入时生效
  // （promptViaStdin 或 correctable），提示词放命令行的后端声明它也不会重述。
  resumeKeepsSessionInstructions = false;

  // ADR-0031 §3.6 形状的 provider 会话复用（2026-09-21）：进程式后端的会话 id 由
  // **运行时自产**（claude-code 那种控制面自选 `--session-id` 的路子不适用），故
  // 默认 false；子类按 wire 事实 opt-in。strict === true 读取，未声明绝不读成支持。
  supportsSessionReuse = false;

  // 决定 0133：声明了 supportsSessionReuse 的后端在【当前环境】里是否真的能建立会话
  // 复用——null = 可以；否则返回闭集原因串（共享层只读它，不认运行时名）。它与
  // supportsSessionReuse 是两件事：前者是类的静态声明，这里是环境条件（如令牌）。
  // 基类缺省 null；只有存在环境前置条件的子类覆写。不是认证能力轴（不进
  // BACKEND_CAPABILITY_AXES）。调用方：dispatchRun 的缺省（自动）续修判定。
  sessionReuseUnavailableReason(_task) {
    return null;
  }

  // TD188（2026-09-27）：backend-owned 的**纯**可用性判定——"这个从转录取回的
  // provider 会话 id，本 backend 能否用它续接"。由 spawn 权威（RunManager.start）
  // 与续接预检（continueRun）经现有 backend 实例调用：不加 factory 分发表、共享
  // 调度层不按 backend 名分支、也不升成认证能力轴。基类答案：ProcessBackend 的
  // spawn 身份就是子进程本身，"proc_<pid>" 占位（或非字符串/空值）不是 provider
  // 可寻址的会话 id → fail-closed 拒绝，且必须发生在该 id 被线程给 provider 之前。
  // 子类分工：运行时自产 native id 的 runtime（codex exec resume）继承
  // 本判定；resume lane 从不消费该 id 的 backend（claude-code 编译 routing
  // .opaqueUuid）覆写为恒 true；非进程式 backend（ACP）不继承本类——无此方法即
  // 意味着调用方保持其既有 native id 语义（session.created 本身就是 nativeID）。
  canResumeWithRecoveredSessionId(sessionId) {
    return typeof sessionId === "string" && sessionId.length > 0
      && !isProcessPlaceholderSessionId(sessionId);
  }

  // ADR-0025 批次 2（TD-87）：usage/token 上报保真维度的闭集声明（仿
  // supportsSessionReuse / supportsInFlightCorrection 模式）。true = 该 backend
  // 的事件流携带 metrics token 事实——RunManager 的 tokenBudget 硬闸门只在
  // ev.tokens 存在时累计预算（src/run/run.js），无 token 事实 = 闸门静默无效。
  // FAIL-CLOSED 默认 false：子类未显式 opt-in 时"未声明"绝不读成"支持"
  // （02-architecture 既有约定）。
  // 消费者：registry validate 静态交叉校验 tokenBudget 配置 × 本声明（不 spawn）。
  reportsTokenUsage = false;

  // 用量计量范围（TD-333，决定 0114 §3）：本运行 / 会话累计 / 未知。基类
  // fail-closed 默认 unknown；子类按自己实际消费的上游用量通道声明。读侧
  // （src/metrics.js）只在旧转录缺 usageScope 时回退到本声明，不按后端名分支。
  usageScope = "unknown";

  // 上游 usage 的 input 是否已包含缓存读取（TD-333 会审必改项）：true 时缓存
  // 占比 = cacheRead ÷ input；false 时 = cacheRead ÷ (input + cacheRead)。
  // 基类 fail-closed 默认 unknown（声明未知 → 缓存占比未知，不猜口径）。
  inputIncludesCacheRead = "unknown";

  // 上游 usage 的 output 是否已包含思考 token（与 inputIncludesCacheRead 同款三态
  // 声明）：true = output 已含思考，false = 另加 reasoning，"unknown" = 核实不了。
  // 预算/读侧在 true 时不再另加 reasoning，false/unknown 照加（宁多算）。基类 fail-closed
  // 默认 unknown；子类按自己的 wire 形状声明。
  outputIncludesReasoning = "unknown";

  // 决定 0086：backend 在每次调用时显式强制 OS 写沙箱（workspace-write）的
  // 声明轴。基类 fail-closed 默认 false——进程族默认没有 OS 沙箱，越界写拦截
  // 仍按 0084（上报侦测，非阻止）。子类按实现 opt-in（codex）。reliability 的
  // sandboxEnforcement 检查按本声明选检查，共享代码不按运行时分支。
  enforcesWriteSandbox = false;

  /**
   * M11-9: provider-neutral backend policy validation. Called by RunManager
   * BEFORE any transcript append, runDir creation, worktree, or spawn.
   *
   * FAIL-CLOSED default: if the agent has ANY structured policy (model,
   * reasoning) and this base class hasn't been overridden, the
   * backend cannot express it → reject. Each backend MUST override this to
   * declare exactly which fields it can translate; anything it cannot express
   * must throw. This prevents "config looks set, runtime never received it."
   *
   * @param {object} agent — normalized agent (canonical model/reasoning)
   * @throws {Error} if the backend cannot express a configured policy
   */
  validateAgentPolicy(agent) {
    const hasPolicy = agent?.model || agent?.reasoning;
    if (hasPolicy) {
      throw new Error(
        "this backend does not declare validateAgentPolicy — cannot confirm it can express the configured model/reasoning policy",
      );
    }
  }

  /**
   * M12-14 Package 1: resolve the binary + build the full argv and run the SAME
   * compileInvocation budget check spawn runs, WITHOUT any side effect.
   * resolveBinary runs a read-only `where` query (no transcript, no worktree, no
   * spawn); buildArgs is assumed deterministic. This lets RunManager fail
   * fixed-safe BEFORE it creates a transcript, worktree, or process — when the
   * composed role contract would exceed the Windows command-line budget. cmd.exe
   * over-limit behavior is not a safe transport contract (reject/truncate/
   * misparse by boundary); WAO refuses deterministically.
   *
   * This is a best-effort EARLY gate, NOT a byte-identity guarantee: it assumes
   * buildArgs and binary resolution are deterministic and cwd-independent for the
   * configured process backends (preflight runs with the pre-worktree agent).
   * spawn re-runs compileInvocation as the authoritative defense-in-depth check,
   * so a preflight pass can never let an overflowing invocation reach the OS.
   *
   * Provider-neutral: the budget is a function of the resolved binary's
   * capability (.cmd/.bat vs .exe), never of the backend name. An HTTP backend
   * (an HTTP backend) has no preflightInvocation and is unaffected.
   */
  async preflightInvocation(agent, task) {
    const built = await this._resolveAndBuildArgs(agent, task);
    return compileInvocation({ binary: built.binary, builtArgs: built.args, platform: process.platform });
  }

  /**
   * 构造本次启动子进程实际使用的环境变量表（继承、已解析配置/凭据、agent.env 与运行时段）。
   * spawn 与生图目录声明共用这同一套合并结果（CODEX_HOME 等不另读其它来源）。
   */
  buildSpawnEnv(agent = {}, task = {}) {
    const agentObj = agent && typeof agent === "object" ? agent : {};
    const taskObj = task && typeof task === "object" ? task : {};
    const agentEnv = agentObj.env ?? {};
    const forbiddenAgentEnv = forbiddenAgentEnvKey(agentEnv);
    if (forbiddenAgentEnv !== null) {
      throw new Error(`secret-like agent.env key is not allowed: ${forbiddenAgentEnv}`);
    }
    const inheritedNames = this.credentialEnvNames(agentObj);
    const resolvedCredentials = taskObj.resolvedCredentials ?? {};
    const backendRuntimeEnv = this.runtimeEnv(agentObj, taskObj) ?? {};
    assertRuntimeEnv(backendRuntimeEnv);
    return buildChildEnv(inheritedNames, agentEnv, {
      ...backendRuntimeEnv,
      ...(this.waoCliPath ? { WAO_CLI: this.waoCliPath } : {}),
      ...(agentObj.cwd !== undefined ? { WAO_TARGET_CWD: agentObj.cwd } : {}),
      // 0047 L1：worker 血统标记——WAO 派生的 harness 子进程携带，其 shell/
      // 子进程/会话拉起的 MCP 服务实例全链继承；派发入口据此拒绝向下派发。
      WAO_IN_WORKER: "1",
    }, resolvedCredentials);
  }

  /**
   * Shared binary+argv resolution for spawn and preflightInvocation. For the
   * configured process backends, buildArgs and binary resolution are
   * deterministic and cwd-independent, so preflight (pre-worktree) and spawn
   * (post-worktree) resolve the same { binary, args }; this is an assumption
   * about the current backends, NOT a guarantee for arbitrary injectable
   * buildArgs. spawn's own compileInvocation remains the authoritative check.
   */
  async _resolveAndBuildArgs(agent, task) {
    const prefix = await this.resolveInvocationPrefix(agent);
    const args = [...prefix.args, ...this.buildArgs(agent, task)];
    return { binary: prefix.binary, args };
  }

  /**
   * Resolve the exact executable + argv prefix shared by preflight and spawn.
   * Runtime identity probes consume this method so custom binary, configured
   * prependArgs, and backend-resolved wrapper entrypoints cannot drift from the
   * artifact that a real run executes.
   */
  async resolveInvocationPrefix(agent) {
    // resolveBinary 可返回字符串或 { binary, prependArgs }
    // （后者用于绕过 .cmd 包装器，直接 node 跑 .js 入口）
    let binary = agent.binary;
    let prependArgs = [];
    if (!binary) {
      const resolved = await this.resolveBinary(agent);
      if (typeof resolved === "string") {
        binary = resolved;
      } else {
        binary = resolved.binary;
        prependArgs = resolved.prependArgs ?? [];
      }
    }
    const configuredPrependArgs = Array.isArray(agent.prependArgs) ? agent.prependArgs : [];
    const args = [...prependArgs, ...configuredPrependArgs];
    return { binary, args };
  }

  /**
   * 解析器构造选项（可选钩子）。缺省语义 = 只有会审谱系续接（consult_lineage）把
   * 派发给 CLI 的 UUID 交给解析器核对后端确认，其余路由/非复用 run 传 undefined
   * （解析器行为逐字节不变）。后端可覆写本方法，注入自己需要在解析阶段 fail-closed
   * 核对的期望值（例如运行时 init 帧回显的工作树与模型身份）；共享层只调用、不认识
   * 任何运行时（不变量 3）。
   */
  parserOptions(_agent, task) {
    return task?.sessionReuse?.mode === "consult_lineage"
      ? { expectedSessionId: task.sessionReuse.opaqueUuid }
      : undefined;
  }

  async spawn(agent, task) {
    const built = await this._resolveAndBuildArgs(agent, task);
    // compileInvocation 是纯 kernel：保守检查 Windows 命令行预算（.cmd/.bat 含
    // /d /s /c 外包装、.exe 含引号膨胀上界），超限即固定失败。WAO 不依赖 cmd.exe
    // 超限行为（按边界可能拒绝/截断/误解析，不是安全传输契约），而是确定性拒绝。
    // 非溢出情形与旧逻辑字节级一致（binary/args/windowsVerbatimArguments 不变）。
    //
    // defense-in-depth：保留 spawn 侧复检，不复用 preflight 的预编译结果。preflight
    // 用 pre-worktree 的 agent 在副作用前先查一次；这里用 spawn 实际使用的 argv 再
    // 查一次，两次各自独立地 _resolveAndBuildArgs + compile。这【假定】当前已配置的
    // 进程式 backend 的 buildArgs 与 binary 解析是确定性的、且不依赖 cwd（preflight
    // 用源 cwd、spawn 用 worktree cwd）——这是对现有 backend 实现的假设，不是对任意
    // 可注入 buildArgs 的字节级同一性保证。保留 spawn 侧重查：即使某个 buildArgs 在
    // preflight 与 spawn 之间因 agent 状态变化而产出不同 argv，spawn 这次的
    // compileInvocation 仍是权威检查；且任何直接调用 spawn、绕过 preflight 的路径也
    // 不会漏检。
    const compiled = compileInvocation({
      binary: built.binary,
      builtArgs: built.args,
      platform: process.platform,
    });
    const binary = compiled.binary;
    const args = compiled.args;
    const windowsVerbatimArguments = compiled.windowsVerbatimArguments;
    const inheritedNames = this.credentialEnvNames(agent);
    // M11-7: resolvedCredentials carries credential VALUES resolved from the
    // Windows user env (when not present in process.env). Passed in by the
    // caller (backgroundRunner / RunManager) so the child env AND the redactor
    // both cover them — preventing both "credential missing" crashes and
    // stdout/stderr secret leaks of the fallback values.
    const resolvedCredentials = task.resolvedCredentials ?? {};
    const childEnv = this.buildSpawnEnv(agent, task);
    // Build the redactor over process.env MERGED with the resolved fallback
    // credentials, so fallback values are scrubbed from worker output too.
    const redactorEnv = { ...process.env, ...resolvedCredentials };
    const redactor = createSecretRedactor(redactorEnv, inheritedNames);
    const rawRedactor = redactor.createStream();
    // M12-16: a correctable task needs a stdin pipe so the runner can queue
    // follow-up user turns to the SAME live provider process. Only when this
    // backend declared the capability (supportsInFlightCorrection + an
    // encodeUserMessage wire encoder), OR the backend declared promptViaStdin
    // (the prompt is written to the child's stdin after spawn — decision 0093),
    // does the child get a piped stdin; every other run is byte-compatible
    // (stdin "ignore").
    const correctable = task.correctable === true && this.supportsInFlightCorrection === true
      && typeof this.encodeUserMessage === "function";
    // 声明 promptViaStdin 的后端不把提示词放进命令行（Windows 命令行有长度上限，长任务
    // 书会被上面的预算检查拒掉），提示词在子进程起来后写进它的标准输入。
    const promptOnStdin = !correctable && this.promptViaStdin === true;
    const child = this._spawnFn(binary, args, {
      cwd: agent.cwd,
      stdio: correctable || promptOnStdin ? ["pipe", "pipe", "pipe"] : ["ignore", "pipe", "pipe"],
      windowsHide: true,
      windowsVerbatimArguments,
      // 注入 WAO env：让 worker 能调 wao 命令记录状态（角色 prompt 教 worker 用 $WAO_CLI）。
      // WAO_CLI = WAO 的 cli.js 路径；WAO_TARGET_CWD = worker 当前干活的目标项目（用于 wao 命令的 --cwd）。
      // TD-79：agent.env（registry 声明）注入子进程——如 PIP_REQUIRE_VIRTUALENV 让 pip 拒绝
      // 安装，防 read-only worker（researcher）跑 pip install 污染全局 Python env。
      env: childEnv,
    });

    // spawn 失败（ENOENT 等）会 emit 'error' 事件而非抛错。
    // 包成 Promise 让调用方能 await 捕获；成功时 resolve，失败时 reject。
    const spawned = new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("spawn", resolve);
    });

    // 会审谱系续接（consult_lineage）把派发给 CLI 的 UUID 交给解析器核对后端确认；
    // 其余路由与非复用 run 不传（解析器行为逐字节不变）。
    // 解析器构造选项经 parserOptions 取得：缺省语义逐字节同上；后端可覆写它注入自己
    // 需要在解析阶段 fail-closed 核对的期望值（如运行时回显的工作树/模型身份）。
    // 共享层只调用这个钩子，不认识任何运行时（不变量 3）。
    // 第 311 批：解析器也拿同一份精确值脱敏器（思考正文在解析器侧就要先过精确值 →
    // 形状 → 截断；少了它截断会把跨截断点的密钥切碎，落盘前的精确脱敏就匹配不上了）。
    const parser = new this.parserClass({
      ...(this.parserOptions(agent, task) ?? {}),
      redactor,
      ...(this._clock ? { clock: this._clock } : {}),
    });
    const pid = child.pid;
    const sessionId = `proc_${pid}`;
    const queue = new EventQueue();
    let exitCode = null;
    let stderrTail = "";
    // TD-77 子项 B：stdout 也留尾部摘要。进程崩时往往没写 stderr（物理缺失），
    // 旧 detail 退化为 "process exited with code N"，Lead 看不到 worker 崩前 stdout 吐了什么。
    // 现无 stderr 时回落到 stdout 尾，让诊断不再黑盒化。
    // 注意：与 TD-76 rawCapture 并存——rawCapture 是旁路全量文件（调研用），
    // stdoutTail 是内存尾部摘要（供诊断 detail），两者独立。
    let stdoutTail = "";

    child.stdout.on("data", (chunk) => {
      // TD-76 raw-capture：parser 输入前留一份原始 stdout（旁路文件，不影响 transcript）。
      // 同步写防乱序；失败静默（调研工具，不应影响 run）。
      if (this.rawCapturePath) {
        try { appendFileSync(this.rawCapturePath, rawRedactor.write(chunk), "utf8"); } catch { /* 调研工具，失败不阻塞 */ }
      }
      // TD-77B：累积 stdout 尾部摘要（parser 仍吃全量 chunk，这里只是镜像截取尾部供诊断）。
      stdoutTail = trimTail(redactor.redactString(stdoutTail + chunk.toString("utf8")));
      queue.push(parser.feed(chunk));
    });
    child.stderr.on("data", (chunk) => {
      // stderr 不作为正常事件流解析（codex 的非 JSON 日志有些走 stderr）。
      // 但失败兜底时保留尾部摘要，避免 provider/CLI 错误黑盒化。
      stderrTail = trimTail(redactor.redactString(stderrTail + chunk.toString("utf8")));
    });
    child.on("close", (code) => {
      if (this.rawCapturePath) {
        try { appendFileSync(this.rawCapturePath, rawRedactor.end(), "utf8"); } catch { /* 调研工具，失败不阻塞 */ }
      }
      exitCode = code;
      queue.push(parser.flush());
      queue.markClosed();
    });

    // 若 spawn 本身失败（ENOENT），这里 reject，调用方 catch
    await spawned;

    const prompt = turnPrompt(this, task);

    // M12-16: deliver the initial prompt as the FIRST stream-json user message
    // on stdin (the correctable wire). The process reads its prompt from stdin
    // (claude -p --input-format stream-json), so this is byte-equivalent to the
    // positional prompt on the wire — just routed through stdin so later turns
    // can be queued to the SAME process. A write failure here is a startup
    // failure: the child cannot receive its task, so we kill it and reject.
    if (correctable) {
      const stdin = child.stdin;
      // 子进程先退出时，初始写入与后续 _sendCorrection 写入的回调收到 EPIPE 的
      // 同时，管道还会发出 'error' 事件——没有常驻监听就是未捕获异常，整个
      // runner 无声退出（2026-11-07 现场同族：EPIPE 先于 close 到达）。写失败
      // 本身已由各自的回调收口（初始写入走 kill+throw，纠正写入返回
      // send_failed），这个监听只负责让本进程不崩（与下面 promptOnStdin 分支、
      // zcode/deepSeek 两线同款）。
      stdin?.on("error", () => {});
      try {
        const { line } = normalizeUserMessage(this.encodeUserMessage(prompt));
        await new Promise((resolve, reject) => {
          const ok = stdin.write(`${line}\n`, (err) => (err ? reject(err) : resolve()));
          // backpressure: drain before resolving so the full line is queued
          if (!ok) stdin.once("drain", resolve);
        });
      } catch (error) {
        this._kill(child);
        throw new Error(`correctable spawn failed to write initial prompt to stdin: ${error.message}`);
      }
    } else if (promptOnStdin) {
      // 子进程先退出时写入会报 EPIPE：那次退出照常由事件流收口，这里不另报。
      // （真实 spawn 的管道必有 stdin；测试注入的假子进程可以没有。）
      child.stdin?.on("error", () => {});
      child.stdin?.end(prompt ?? "");
    }

    return {
      backend: "process",
      backendSessionId: sessionId,
      // provider 会话复用（2026-09-21）：运行时自产的会话 id 只在**流结束后**才是
      // 终值，故暴露读取器而非 spawn 时刻的快照；runner 在终态前把它补记成绑定的
      // session.created（§3.6 读取取 LAST-bound）。非复用 run 不暴露（字节兼容）。
      ...(task.sessionReuse ? { providerSessionId: () => parser.sessionId() } : {}),
      // 只读观察口：解析器看到的运行时会话 id（生图产出清单按它找本会话的目录）。与上面的
      // 复用读取器不同，所有运行都有，不参与会话复用与绑定事实。
      observedSessionId: () => parser.sessionId(),
      messageId: undefined,
      admittedSeq: undefined,
      redact: (value) => redactor.redact(value),
      events: (signal, opts = {}) => this._streamEvents({
        queue,
        child,
        cwd: agent.cwd,
        signal,
        silentTimeout: opts.silentTimeout,
        onPollTick: opts.onPollTick,
        pollIntervalMs: opts.pollInterval,
        getExitCode: () => exitCode,
        getStderrTail: () => stderrTail,
        getStdoutTail: () => stdoutTail,
        // 解析器的可选失败原话接口（如 codex 的 error/turn.failed 帧）：运行时专有的
        // 识别在解析器里，共享层只读取、归一、脱敏、限长（先脱敏、后截断，保留开头）。
        // 不实现/返回 null 时，退出报错文案与此前逐字相同。
        getFailureReason: () => readFailureReason(parser, redactor),
        // 解析器的可选退出兜底文案接口（如 claude-code 的会话查找失败）：CLI 没发
        // result 帧、只在 stderr/stdout 留原文时由解析器给固定句，共享层不搬运原文。
        getExitFailureText: (tails) => readExitFailureText(parser, tails),
      }),
      // 第 165 批（TD-394）注释更正：abort 发出一次进程树击杀（Windows
      // taskkill /T /F，fire-and-forget）——它**不等待**进程退出，也不自己结束
      // 事件流；流在子进程 close 时由 _streamEvents 的退出码分支收口。只有子进程
      // 已经退出（exitCode/signalCode 已置）时它才是 no-op。
      abort: async () => this._kill(child),
      isAlive: () => child.exitCode === null && child.signalCode === null,
      // 第 165 批（TD-394）：子进程退出码读取器。Run 在"等纠偏确认期间流结束"时
      // 用它把退出信息写进失败事实，不靠猜。
      exitCode: () => exitCode,
      // M12-16: in-flight correction delivery. Present ONLY on correctable runs
      // (capability-declaring backend + piped stdin). Returns {ok:true} when the
      // whole stream-json line was accepted by the runtime stdin (queued for the
      // model) — this proves byte delivery, NOT model execution. {ok:false,reason}
      // is a closed-set refusal (stdin_closed | send_failed).
      ...(correctable
        ? {
            supportsSendCorrection: true,
            sendCorrection: (text) => this._sendCorrection(child.stdin, this.encodeUserMessage, text),
          }
        : {}),
    };
  }

  /**
   * M12-16: write one correction turn to the provider child's stdin as a whole
   * stream-json user-message line. Bounded, whole-line, backpressure- and
   * closed-stdin-aware. "ok" proves the bytes were accepted by the runtime stdin
   * — NOT that the model executed the turn (queued ≠ delivered ≠ executed).
   * 第 165 批（TD-394）：确认型编码器还会返回 WAO uuid；成功送达时一并交回，
   * Run 用它与 --replay-user-messages 的回显对账。
   * @returns {Promise<{ok:true, uuid?:string}|{ok:false, reason:"stdin_closed"|"send_failed"}>}
   */
  async _sendCorrection(stdin, encodeUserMessage, text) {
    if (typeof text !== "string" || text.length === 0) return { ok: false, reason: "send_failed" };
    // Pre-check: ONLY a genuinely closed stdin is stdin_closed. Any later
    // encode/write/error is a bounded send failure (handled below).
    if (!stdin || stdin.destroyed || stdin.writableEnded
      || (typeof stdin.writable === "boolean" && !stdin.writable)) {
      return { ok: false, reason: "stdin_closed" };
    }
    try {
      const { line, uuid } = normalizeUserMessage(encodeUserMessage(text));
      await new Promise((resolve, reject) => {
        let settled = false;
        // Single settle point: detach BOTH per-correction listeners (error +
        // drain) so they never accumulate across corrections, regardless of
        // whether the promise settles via the write callback, drain, an async
        // stream error, or a synchronous write throw (routed through settle
        // below).
        const settle = (err) => {
          if (settled) return;
          settled = true;
          stdin.removeListener("error", onErr);
          stdin.removeListener("drain", onDrain);
          if (err) reject(err); else resolve();
        };
        const onErr = (err) => settle(err);
        const onDrain = () => settle(null);
        stdin.once("error", onErr);
        try {
          const ok = stdin.write(`${line}\n`, (err) => settle(err));
          if (!ok) stdin.once("drain", onDrain);
        } catch (syncErr) {
          settle(syncErr);
        }
      });
      return { ok: true, ...(uuid ? { uuid } : {}) };
    } catch {
      // Closed stdin was ruled out by the pre-check; anything else (encode
      // failure, write error, a stream error mid-write) is a bounded send_failed.
      return { ok: false, reason: "send_failed" };
    }
  }

  async *_streamEvents({ queue, child, cwd = null, signal, silentTimeout, onPollTick = null, pollIntervalMs = null, getExitCode, getStderrTail = () => "", getStdoutTail = () => "", getFailureReason = () => null, getExitFailureText = () => null }) {
    let emittedDone = false;
    let anyEventSeen = false;
    // M12-21: track whether the stream produced any USABLE model effect before
    // completion. A completion (parser done(completed) or the exit-code-0
    // fallback) with no usable effect is NOT ordinary success — it carries the
    // closed-set completed_empty marker. Usable effect = non-empty assistant
    // text, command, file_written, tool_use, or tool_result; runtime_activity /
    // thinking / metrics are transport activity only and do NOT count.
    let hasUsableEffect = false;
    const completedEmptyMarker = DONE_MARKERS[0];
    const startTime = Date.now();
    // 决定 0070：只供观察的静默期取样——转录静默满 5 分钟后，看这个 worker 的后代
    // 进程是否在干活、工作目录是否有文件变化，读到就落一条 runtime_activity。它不
    // 是收口门：进程式后端不因静默被控制面收掉，取样读到什么都不改变这一点。落下的
    // 事实仍是 run.event：下游照常把它当活动（first_event、等待器的 liveness、
    // advisory 的最近活动、stop 的新鲜度校验）；只是不参与本后端的 silentTimeout
    // 与 completed_empty 判据，诊断里也不当作 provider 在出流的证据。两个
    // 探针都不在场（测试注入的假 spawn）时不建取样器，等待节奏与此前相同。
    const sampler = (this._processProbe || this._deliverableProbe) && Number.isInteger(child?.pid) && child.pid > 0
      ? createQuietSampler({
          rootPid: child.pid,
          cwd,
          processProbe: this._processProbe ?? (async () => null),
          deliverableProbe: this._deliverableProbe ?? (async () => null),
          now: this._quietClock,
          quietMs: this._quietSampleAfterMs,
          windowMs: this._quietSampleWindowMs,
        })
      : null;
    const onAbort = () => this._kill(child);
    if (signal) signal.addEventListener("abort", onAbort);

    try {
      while (true) {
        // 排空队列
        for (const ev of queue.drain()) {
          sampler?.noteEvent();
          if (ev.kind === "done") {
            emittedDone = true;
            // M12-21: a successful completion that did no model work carries the
            // completed_empty marker (a failed done never does). diagnoseFailure
            // independently retrofits this from transcript evidence, so this live
            // marker is defense-in-depth — it never echoes provider text/argv/path.
            if (ev.reason === "completed" && !hasUsableEffect) {
              ev.marker = completedEmptyMarker;
            }
          } else if (runEventIsUsableEffect(ev)) {
            hasUsableEffect = true;
          }
          if (!anyEventSeen) anyEventSeen = true;
          yield ev;
        }
        if (queue.closed && queue.hasItems()) continue;
        if (queue.closed) {
          // 进程已退出。若无 done，按 exit code 兜底
          if (!emittedDone && !queue.sawDone) {
            const code = getExitCode();
            if (code === 0) {
              // M12-21: exit-0 is transport completion only. With no usable
              // effect it carries completed_empty; otherwise ordinary completed.
              yield doneEvent("completed", undefined, hasUsableEffect ? undefined : completedEmptyMarker);
            } else {
              // TD-77 子项 B：stderr 优先；无 stderr 时回落到 stdout 尾部摘要。
              // 进程崩时往往没写 stderr（物理缺失），旧实现只给 exit code 让诊断黑盒化。
              // 现无 stderr 时用 stdout 尾，让 Lead 至少看到 worker 崩前吐了什么。
              //
              // 解析器自报的失败原话（可选接口）优先于两个尾部摘要：它才是运行时给出的
              // 原因本身（如 codex 的额度原话），stderr 往往只是常规提示。原话先脱敏再截到
              // 共享上限（保留开头）后成 "process exited with code N; <runtime>: <原话>"，
              // stderr 尾附在其后；没有原话时文案逐字不变。
              // 运行时解析器的可选退出兜底文案：CLI 没发 result 帧、只把已知的
              // provider 原文写进 stderr/stdout 后非零退出时，由解析器给出固定
              // 文案（不回显尾部原文，例如含 opaque uuid 的会话查找失败）。共享层
              // 只读这个可选接口，不认识任何运行时。
              const stderrTailNow = getStderrTail();
              const stdoutTailNow = getStdoutTail();
              const exitFailureText = getExitFailureText({
                stderr: stderrTailNow,
                stdout: stdoutTailNow,
              });
              yield doneEvent("failed", exitFailureText ?? formatExitDetail({
                code,
                reason: getFailureReason(),
                stderr: stderrTailNow,
                stdout: stdoutTailNow,
              }));
            }
          }
          return;
        }
        // TD-A 静默早失败：silentTimeout 内若无任何 parser 事件，说明 provider 静默拒绝
        // （重试死循环 / 白名单 / 不存在的 model，进程活着但不产出）。
        // 不等 waitTimeout，直接 done(failed)。
        if (silentTimeout && !anyEventSeen && (Date.now() - startTime) > silentTimeout) {
          yield doneEvent(
            "failed",
            `silent timeout: no events within ${silentTimeout}ms (process still running; provider may have silently rejected)`,
          );
          this._kill(child);
          return;
        }
        // M12-16: in-flight correction polling. For a correctable run the runner
        // passes onPollTick; it runs in THIS loop (the single control loop that
        // also consumes backend events — no second semantic owner). A bounded
        // pollIntervalMs wait guarantees the tick fires periodically even when
        // the provider is silent, so a queued correction is claimed + delivered
        // promptly. Non-correctable runs pass no onPollTick and keep the exact
        // legacy wait cadence (byte-compatible).
        if (typeof onPollTick === "function") {
          try { await onPollTick(); } catch { /* best-effort: never kill the event stream */ }
        }
        // 取样读到的体征落成事实。它们不是 worker 事件：不动 anyEventSeen（silentTimeout
        // 的"启动后零事件"语义不变），也不算可用产出。
        if (sampler && !emittedDone) {
          const signs = await sampler.poll();
          // 取样期间 worker 落了事件：这一轮的读数作废（事件自己就是体征，也免得把
          // 取样事实排到先到的 worker 事件前面）。
          if (!queue.hasItems() && !queue.closed) {
            for (const status of signs) yield runtimeActivityEvent(status);
          }
        }
        const silentRemain = silentTimeout && !anyEventSeen
          ? Math.max(0, silentTimeout - (Date.now() - startTime))
          : Infinity;
        // When polling, bound the wait by pollIntervalMs (min with silentRemain)
        // so we wake to poll even without a backend event. Otherwise the legacy
        // indefinite/ silent-bounded wait is unchanged.
        const baseWaitMs = (typeof onPollTick === "function" && Number.isFinite(pollIntervalMs) && pollIntervalMs > 0)
          ? Math.min(silentRemain, pollIntervalMs)
          : silentRemain;
        // 上面的 await（onPollTick、取样探针）期间到达的事件或进程退出，是在没有等待
        // 器的时候发生的——那次唤醒已经丢了。不查这一下，就要等定时器到点（取样器在
        // 场时最长可达数分钟）才交付它们。
        if (queue.hasItems() || queue.closed) continue;
        // 取样器在场时，等待另以它下一次到点为界（至少 250ms，防空转）。
        const waitMs = sampler ? Math.min(baseWaitMs, Math.max(250, sampler.nextWakeMs())) : baseWaitMs;
        await new Promise((r) => {
          // 被事件唤醒时清掉定时器：取样间隔以分钟计，留着会让承载运行的进程在流结束
          // 之后迟迟不退。
          let timer = null;
          const wake = () => {
            if (timer !== null) clearTimeout(timer);
            r();
          };
          queue.resolveWait = wake;
          if (Number.isFinite(waitMs)) timer = setTimeout(wake, waitMs);
        });
      }
    } finally {
      if (signal) signal.removeEventListener("abort", onAbort);
    }
  }

  _kill(child) {
    if (!child || child.exitCode !== null || child.signalCode) return;
    try {
      const killer = startKillProcessTree(child.pid, {
        spawnFn: this._killSpawnFn, spawnOptions: { windowsHide: true },
      });
      // taskkill 起不来（ENOENT 等）是子进程对象上的异步 'error'，不抛出；没有监听
      // 就是未捕获异常，会把承载本次读取/派发的进程整个带崩。吞掉错误——只当这次
      // 没杀成，结束流程里还有直接 SIGKILL 的兜底（codexQuota 的 endChild 等）。
      // 非 Windows 当场发完信号，没有子进程对象可听。
      killer?.on("error", () => {});
    } catch {
      try { child.kill("SIGKILL"); } catch { /* 已退出 */ }
    }
  }

  defaultBinary(agent) {
    throw new Error(`agent ${agent.id} missing binary for process backend`);
  }

  // TD-223（2026-10-07）：spawn 期文件工件的生命周期钩子。基类默认无工件 → no-op；
  // 子类按需覆写（claude-code 的 native OAuth 隔离目录覆写为删除自建目录表）。
  // RunManager 在 run 终态（含 spawn 失败路径）调用；幂等，重复调用无害。
  // 共享编排层只认这个方法，不按 backend 名分支。
  async dispose() {}

  async resolveBinary(agent) {
    return resolveBinaryOnPath(this.defaultBinary(agent));
  }
}

const DIRECT_EXECUTABLE_EXTENSIONS = new Set([".exe", ".com", ".cmd", ".bat"]);

function executableExtensions(env) {
  const extensions = [];
  const seen = new Set();
  for (const raw of String(env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";")) {
    const extension = raw.trim().toLowerCase();
    if (!DIRECT_EXECUTABLE_EXTENSIONS.has(extension) || seen.has(extension)) continue;
    seen.add(extension);
    extensions.push(extension);
  }
  return extensions;
}

export function hasExecutableExtension(name, env = process.env) {
  const lower = String(name).toLowerCase();
  return executableExtensions(env).some((extension) => lower.endsWith(extension));
}

/**
 * 按 PATH 目录顺序、目录内 PATHEXT 顺序找第一个可直接启动的实际文件。
 * 非 Windows 直接返回 name（spawn 自己走 PATH）；找不到也原样返回，由调用方决定失败形状。
 */
export async function resolveBinaryOnPath(name, { env = process.env, platform = process.platform, cwd = process.cwd() } = {}) {
  if (platform !== "win32" || typeof name !== "string" || name.length === 0 || /[\\/]/.test(name)) return name;
  const extensions = executableExtensions(env);
  const candidateNames = hasExecutableExtension(name, env) ? [name] : extensions.map((extension) => `${name}${extension}`);
  for (const rawDir of String(env.PATH ?? "").split(path.delimiter)) {
    const dir = rawDir.length >= 2 && rawDir.startsWith('"') && rawDir.endsWith('"') ? rawDir.slice(1, -1) : rawDir;
    for (const candidateName of candidateNames) {
      const candidate = path.resolve(dir || cwd, candidateName);
      try {
        if (statSync(candidate).isFile()) return candidate;
      } catch { /* try the next PATHEXT/PATH candidate */ }
    }
  }
  return name;
}

/**
 * agent.env 的凭据面检查（TD-104 派发拒收的同一判据；第 220 批起额度读取也走它，
 * 不另抄一份）：凭据只能经注册表声明的凭据名从用户环境桥解析，不得写进车道
 * agent.env——那里的值会原样进子进程环境。
 * @param {object|null|undefined} agentEnv
 * @returns {string|null} 第一个凭据形状的键名（只回键名，绝不回值）；没有则 null
 */
export function forbiddenAgentEnvKey(agentEnv) {
  return Object.keys(agentEnv ?? {}).find(isSecretEnvName) ?? null;
}

export function buildChildEnv(inheritedNames, agentEnv, waoEnv, resolvedCredentials = {}) {
  // TD-246（2026-10-10 摩擦处置批，opus P1 会审意见）：嵌套派发豁免标记注入拒收。
  // WAO_ALLOW_NESTED_DISPATCH 是 Lead 命令级授权（0047 语义，经审计协议的命令行
  // env 进入），不属于任何 worker 可携带的配置面：
  //   · agentEnv（车道配置）携带 → 拒绝（镜像 secret-like 拒收，具名报错）；
  //   · 继承/凭据解析路径若混入（含注册表把凭据名配成它的情形）→ 大小写不敏感
  //     剔除（Windows env 名大小写不敏感，小写变体在子进程同样生效）；
  //   · waoEnv 段是控制面自持段（WAO_IN_WORKER 等），不在拒收范围。
  // 常量单一来源：nestedDispatchGuard.js（守卫判定与拒收用同一个名字）。
  const bypassUpper = NESTED_DISPATCH_BYPASS_ENV.toUpperCase();
  const forbiddenBypassKey = Object.keys(agentEnv ?? {}).find((k) => k.toUpperCase() === bypassUpper);
  if (forbiddenBypassKey) {
    throw new Error(
      `nested-dispatch bypass marker in agent.env is not allowed: ${forbiddenBypassKey}` +
      "（豁免仅 Lead 命令级授权，见 wao manual consult \"场景 4e\"）",
    );
  }
  const requested = new Set(
    [...SAFE_INHERITED_ENV, ...(inheritedNames ?? [])]
      .filter((name) => typeof name === "string" && name.length > 0)
      .map((name) => name.toUpperCase()),
  );
  const inherited = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (name.toUpperCase() === bypassUpper) continue; // 豁免标记不走继承（TD-246）
    if (requested.has(name.toUpperCase())) inherited[name] = value;
  }
  // M11-7: merge registry-declared credentials resolved from the Windows user
  // env (when absent from process.env). These take precedence over any stale
  // process.env value but below agent.env/waoEnv. They are also fed to the
  // redactor below so they are scrubbed from worker stdout/stderr/transcript.
  const credEnv = {};
  for (const [name, value] of Object.entries(resolvedCredentials ?? {})) {
    if (name.toUpperCase() === bypassUpper) continue; // 豁免标记不解析为凭据（TD-246）
    if (requested.has(name.toUpperCase()) && typeof value === "string") {
      credEnv[name] = value;
    }
  }
  return { ...inherited, ...credEnv, ...agentEnv, ...waoEnv };
}

function assertRuntimeEnv(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("backend runtimeEnv must return an object");
  }
  for (const [name, entry] of Object.entries(value)) {
    if (!name || typeof entry !== "string") {
      throw new Error("backend runtimeEnv entries must be non-empty string pairs");
    }
  }
}

function isWindowsCommandScript(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  return ext === ".cmd" || ext === ".bat";
}

function buildCmdLine(binary, args) {
  return ["call", quoteCmdArg(binary), ...args.map(quoteCmdArg)].join(" ");
}

function quoteCmdArg(value) {
  const text = String(value);
  if (text.length === 0) return "\"\"";
  return `"${text.replace(/%/g, "%%").replace(/"/g, "\\\"")}"`;
}

// M12-14 Package 1: Windows process command-line budgets. Provider-neutral —
// the limit is a function of the resolved binary's capability, not the backend.
//   - WIN_CMDLINE_MAX_CMD (8191): the NOMINAL cmd.exe command-line ceiling. The
//     ACTUAL over-limit behavior is NOT a safe transport contract: depending on
//     the boundary and the Windows/build version, cmd.exe may reject, truncate,
//     or misparse the command. WAO never relies on it — it refuses deterministically
//     below the nominal ceiling (see WIN_CMDLINE_SAFETY_MARGIN).
//   - WIN_CMDLINE_MAX_EXE (32767): the CreateProcess lpCommandLine ceiling. An
//     .exe invocation that exceeds it fails loudly (CreateProcess returns an
//     error); WAO rejects conservatively before that point.
export const WIN_CMDLINE_MAX_CMD = 8191;
export const WIN_CMDLINE_MAX_EXE = 32767;
// Documented safety margin below the nominal cmd.exe ceiling. The exact .cmd/.bat
// command-line boundary is environment-dependent, so WAO rejects deterministically
// at (8191 − margin) rather than at the fuzzy nominal edge. Applied to the .cmd
// path only (the .exe 32767 ceiling is a hard CreateProcess limit).
export const WIN_CMDLINE_SAFETY_MARGIN = 64;

/**
 * Provable upper bound on the Windows-QUOTED form of a single argv element.
 *
 * libuv/CreateProcess quoting (MSDN "Parsing C Command-Line Arguments") can
 * EXPAND a source string: a run of backslashes immediately before a quote is
 * doubled, the quote is escaped as \", and the whole element is wrapped in outer
 * quotes when it contains whitespace/quotes. Every source character therefore
 * maps to at most two command-line characters, and the outer quotes add two — so
 * `2 * len + 2` is a provable upper bound on the quoted length. Used as a
 * conservative estimator so WAO never false-accepts a string whose QUOTED form
 * overflows even though its raw form fits (e.g. a long run of backslashes).
 *
 * @param {string} s — a single argv element (raw, pre-quoting)
 * @returns {number} an upper bound on its length after Windows quoting
 */
export function quotedLengthBound(s) {
  return 2 * String(s).length + 2;
}

/**
 * Conservative upper bound on the FULL lpCommandLine libuv/CreateProcess builds
 * for an invocation of `binary` with `args`: each element bounded by
 * quotedLengthBound, joined by single-space separators. Always ≥ the actual
 * command-line length, so a rejection here can never be a false success.
 *
 * @param {string} binary — resolved binary path
 * @param {string[]} args — full argv
 * @returns {number} conservative upper bound on the final command-line length
 */
export function cmdLineLengthBound(binary, args) {
  let len = quotedLengthBound(binary);
  for (const a of args) len += 1 + quotedLengthBound(a);
  return len;
}

/**
 * M12-14 Package 1: pure compile kernel shared by spawn and preflightInvocation.
 *
 * Takes an already-resolved binary and the already-built full argv and returns
 * the final { binary, args, windowsVerbatimArguments }, applying the Windows
 * .cmd/.bat wrapping AND enforcing the command-line budget as a fixed failure.
 * On non-Windows there is no process-argv budget (POSIX ARG_MAX is far larger
 * and not a truncation risk) → passed through unchanged.
 *
 * Budget model (correctness over false success):
 *   - .cmd/.bat: the FINAL command line is `<ComSpec> /d /s /c <cmdLine>` with
 *     windowsVerbatimArguments:true, so libuv passes the already-quoted cmdLine
 *     VERBATIM (no re-quoting). The bound is therefore measured over the FULL
 *     line — ComSpec (conservatively quoted-bounded) + the literal " /d /s /c "
 *     wrapper + the EXACT cmdLine length — and compared to (8191 − SAFETY_MARGIN),
 *     never to the inner cmdLine alone. cmd.exe's over-limit behavior is not a
 *     safe transport contract (reject/truncate/misparse by boundary); WAO refuses
 *     deterministically.
 *   - .exe/other: libuv applies Windows quoting (windowsVerbatimArguments:false),
 *     so the bound uses cmdLineLengthBound (a conservative quoting-aware
 *     estimator) vs 32767 — a string whose RAW join fits but whose QUOTED form
 *     overflows (e.g. a long backslash run) is rejected.
 *
 * Non-overflow behavior is BYTE-IDENTICAL to the historical spawn logic:
 *   - .cmd/.bat on win32 → wrapped via cmd.exe /d /s /c, verbatim args.
 *   - .exe / unknown on win32 → plain, no wrapping.
 *   - non-win32 → plain, no wrapping.
 * The ONLY behavioral addition is a deterministic throw when the budget would be
 * exceeded. Error messages are a fixed safe shape — they never echo argv, prompt,
 * path, or contract content.
 *
 * @param {object} input
 * @param {string} input.binary — resolved binary path
 * @param {string[]} input.builtArgs — full argv (prepend + configured + buildArgs)
 * @param {string} input.platform — process.platform (so the kernel is testable)
 * @returns {{ binary: string, args: string[], windowsVerbatimArguments: boolean }}
 * @throws {Error} on win32 when the compiled command line exceeds the budget.
 */
export function compileInvocation({ binary, builtArgs, platform }) {
  if (platform !== "win32") {
    return { binary, args: builtArgs, windowsVerbatimArguments: false };
  }
  if (isWindowsCommandScript(binary)) {
    const comspec = process.env.ComSpec || "cmd.exe";
    const cmdLine = buildCmdLine(binary, builtArgs);
    // Bound the FULL cmd.exe command line. cmdLine is passed VERBATIM
    // (windowsVerbatimArguments:true → libuv does not re-quote it), so its length
    // is exact; only ComSpec is given a conservative quoting bound. The literal
    // " /d /s /c " is the wrapper between ComSpec and the verbatim command.
    const fullLineLen = quotedLengthBound(comspec) + " /d /s /c ".length + cmdLine.length;
    if (fullLineLen > WIN_CMDLINE_MAX_CMD - WIN_CMDLINE_SAFETY_MARGIN) {
      throw new Error(
        "Windows command-script invocation exceeds the conservative command-line budget; refusing to spawn (cmd.exe over-limit behavior is not a safe transport contract)",
      );
    }
    return {
      binary: comspec,
      args: ["/d", "/s", "/c", cmdLine],
      windowsVerbatimArguments: true,
    };
  }
  // .exe / other: libuv applies Windows quoting → use the conservative quoting-
  // aware bound so a raw-join that fits but a quoted form that overflows is rejected.
  if (cmdLineLengthBound(binary, builtArgs) > WIN_CMDLINE_MAX_EXE) {
    throw new Error(
      "Windows invocation exceeds the conservative process command-line budget; refusing to spawn",
    );
  }
  return { binary, args: builtArgs, windowsVerbatimArguments: false };
}

// TD-77B：原 trimStderrTail 通用化为 trimTail（stderr/stdout 共用尾部截取）。
function trimTail(text, maxChars = 4000) {
  const normalized = text.replace(/\r\n/g, "\n").trim();
  if (normalized.length <= maxChars) return normalized;
  return normalized.slice(normalized.length - maxChars);
}

// 解析器自报失败原话的共享长度上限。截断在**脱敏之后**做，且保留开头——失败原因在
// 开头（"You've hit your usage limit…"），而替换标记通常比原值长，按尾部截会把开头砍掉、
// 诊断随之落回 crash。stderr/stdout 尾巴语义相反（最新的一行在结尾），仍走 trimTail。
const FAILURE_REASON_MAX_CHARS = 500;

/** 保留开头的截断：超限时以 "…" 收尾，总长不超过 maxChars。 */
function truncateHead(text, maxChars = FAILURE_REASON_MAX_CHARS) {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars - 1)}…`;
}

/**
 * 读取解析器的可选失败原话接口（LineStreamParser#failureReason），归一成
 * { runtime, message } 或 null。共享层只做形状归一、脱敏与长度上限——不认识任何
 * 运行时：runtime 标签由解析器自报，仅用于拼接文案，不参与任何判断。解析器不
 * 实现该接口、返回 null、或原话为空时都是 null（退出文案逐字不变）。
 */
function readFailureReason(parser, redactor) {
  const raw = typeof parser.failureReason === "function" ? parser.failureReason() : null;
  if (!raw || typeof raw !== "object" || typeof raw.message !== "string") return null;
  if (raw.message.trim().length === 0) return null;
  // 先整段脱敏、再截断：脱敏器按完整密钥值匹配，先截会把跨在边界上的值切碎、整段
  // 替换随之失效，前缀原样漏出（stderr/stdout 尾巴也是先脱敏后截）。解析器不截断原话，
  // 这里之前的任何一步都不截短。
  const redacted = redactor.redactString(raw.message.replace(/\r\n/g, "\n")).trim();
  const message = truncateHead(redacted);
  if (message.length === 0) return null;
  return {
    runtime: typeof raw.runtime === "string" ? raw.runtime.trim() : "",
    message,
  };
}

/**
 * 读取解析器的可选退出兜底文案接口（LineStreamParser 子类可覆写 exitFailureText）。
 * 返回非空字符串时整条 run.error 用它（固定句，不回显 stderr/stdout 尾部原文）；
 * 未覆写/返回空 → null，退出文案保持既有 formatExitDetail 逐字不变。
 */
function readExitFailureText(parser, tails) {
  if (typeof parser.exitFailureText !== "function") return null;
  const raw = parser.exitFailureText(tails);
  return typeof raw === "string" && raw.length > 0 ? raw : null;
}

/**
 * 非零退出的兜底报错文案。有解析器自报的失败原话时以它为主——原话才是运行时给出的
 * 原因本身（如 codex 的额度原话），stderr 往往只是常规提示，故附在其后。没有原话时
 * 与旧文案逐字相同：stderr 优先，无 stderr 回落 stdout 尾，都无则只有退出码。
 * reason 由 readFailureReason 归一（可以为 null）。
 */
function formatExitDetail({ code, reason, stderr, stdout }) {
  const parts = [`process exited with code ${code}`];
  if (reason) {
    parts.push(reason.runtime ? `${reason.runtime}: ${reason.message}` : reason.message);
    if (stderr) parts.push(`stderr: ${stderr}`);
  } else if (stderr) {
    parts.push(`stderr: ${stderr}`);
  } else if (stdout) {
    parts.push(`stdout: ${stdout}`);
  }
  return parts.join("; ");
}
