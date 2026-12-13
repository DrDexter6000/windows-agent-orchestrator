import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  copyFileSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { ProcessBackend, compileInvocation } from "./processBackend.js";
import { quotaProcessEnv } from "./codexQuota.js";
import { CLAUDE_QUOTA_SOURCE, envValueIgnoreCase, readCliQuota } from "./cliQuota.js";
import { quotaReadingFailed } from "./quotaRead.js";
import { ClaudeStreamParser } from "./parsers/claudeCode.js";
import { inheritedEnvNames, CLAUDE_OAUTH_TOKEN_ENV } from "../envPolicy.js";

// M12-14 worker 上下文隔离：provider auto-memory 让 supervised worker 在 WAO 检测
// workdir_escape 之前编辑了 worktree 之外的全局 memory 文件。对【每一个】claude 子
// 进程（native OAuth / start / resume）强制关闭 auto-memory。
// 经 backend 自己的 runtimeEnv 注入——runtimeEnv 在每次 spawn 都跑，无需 RunManager
// 或 runtime-name 分支；buildChildEnv 合并序保证它压过同名 agent.env。
const DISABLE_AUTO_MEMORY_ENV = "CLAUDE_CODE_DISABLE_AUTO_MEMORY";

// worker 唯一可用的子代理：工具只给读和搜，由 CLI 强制（实测 2.1.337 写文件、再派一层都做不到）。
// 内置类型（含带命令行的 Explore）与 fork 由 runtimeEnv 关掉。何时用写在 description，角色合同不提。
const SUBAGENTS_JSON = JSON.stringify({
  investigator: {
    description: "Read-only search in a fresh context. Use it when one question means reading many files you will not need afterwards; verify what it reports.",
    prompt: "Answer from the code, briefly, with file:line evidence and what stays unknown. Do not read credentials.",
    tools: ["Read", "Grep", "Glob"],
  },
});

// 2026-10-05（auditor_claude 席位设立批）：native OAuth 通道的纯净模式实现切换。
// CLI 官方语义（2.1.289 --help）：--bare 下 "OAuth and keychain are never read"
// ——OAuth 订阅凭据与 bare 纯净在架构上互斥（三连差分实测：bare+凭据文件在场仍
// 认证失败；凭据目录+无 bare 通过；空目录+无 bare 失败）。替代纯净法：把
// CLAUDE_CONFIG_DIR 指向仅含 .credentials.json 拷贝的隔离目录——hooks/settings/
// CLAUDE.md/插件/技能从空目录解析即全空（实测比 bare 更纯：bare 下用户插件仍
// 载入 3 个，隔离目录下仅剩 CLI 内置插件）。
// TD-229（2026-10-07）：凭据【拷贝】模式与 OAuth 续期令牌单次轮换互斥——副本内
// CLI 续期后，新 refresh token 只写进临时副本并随目录销毁；~/.claude/
// .credentials.json 留下已作废的旧令牌，下一次从原件拷贝后续期失败，CLI 清空
// 登录（物证 %TEMP% 副本时间线：2026-10-06 15:47:12Z 副本内续期 → 15:48:39Z
// 另一副本被清空 → 16:32:23Z 原件被清空）。修复：CLAUDE_CODE_OAUTH_TOKEN
// （claude setup-token 长期令牌；envPolicy 声明为 native 通道继承名，随
// resolvedCredentials/进程 env 流入子进程并进脱敏器）可解析时，隔离目录保持
// 空、不再拷贝凭据——目录职责收敛为"纯净配置面"，认证走 env。令牌缺席时回退
// 旧拷贝路径（未迁移机器不断腿）。
// 目录在 os.tmpdir()（用户级），run 期间存活、终态由 backend.dispose() 删除
// （TD-223，2026-10-07——此前"交由 OS 临时清理"实测永不发生，%TEMP% 堆积上千
// 个含凭据副本的目录；进程崩溃等残留由 wao sweep-claude-config 清扫）；token
// 值永不进 argv/转录/env 展示（env 只带目录路径；token 名经 inheritedNames 进
// 脱敏器，且其名字本身匹配 secret 名正则——双保险）。
const CLAUDE_CONFIG_DIR_ENV = "CLAUDE_CONFIG_DIR";
const OAUTH_CREDENTIALS_RELATIVE = join(".claude", ".credentials.json");
// 目录内的 owner 标记文件——普通 OAuth 目录内容仅 {pid, createdAt}，会话复用
// 目录另带 {usedAt}（每次 spawn 刷新，供 sweep 判定最近使用时间）；不是凭据，
// 不含任何 secret。名字与 sweep 模块的 OWNER_MARKER_FILE 同一约定（值同步靠测试钉）。
const OAUTH_OWNER_MARKER_FILE = ".wao-owner.json";

// 决定 0114：复用/续修（task.sessionReuse）的隔离配置目录必须跨轮稳定——CLI 把
// 会话记录存在 CLAUDE_CONFIG_DIR 里，每次 mkdtemp 会让续修轮找不到会话。目录名
// 只放 opaque uuid 的 sha256 摘要（不放 uuid 本身，保持 opaque 纪律）；首轮建、
// 后续轮复用，终态不删（久不使用由 wao sweep-claude-config 按 14 天清扫）。
// 该目录只在长期令牌模式（CLAUDE_CODE_OAUTH_TOKEN 可解析）下建立：拷贝凭据模式
// 的长期副本会与令牌轮换冲突（TD-229），故带 sessionReuse 的 spawn 在启动 CLI
// 前具名失败，绝不静默退回每次新建目录（那样仍接不回，只是更晚失败）。
export const SESSION_CONFIG_DIR_PREFIX = "wao-claude-session-";
export const SESSION_REUSE_REQUIRES_TOKEN_ERROR =
  "claude-code session reuse requires a long-term OAuth token: set CLAUDE_CODE_OAUTH_TOKEN "
  + "(credential-copy mode cannot keep a durable provider session config directory)";
export const SESSION_REUSE_INVALID_ROUTING_ERROR =
  "claude-code session reuse requires a validated opaque uuid";

function writeOwnerMarker(dir, options) {
  // 会话复用目录要先读旧标记再写新标记；路径由调用方给出。
  const now = new Date().toISOString();
  if (!options?.session) {
    writeFileSync(
      join(dir, OAUTH_OWNER_MARKER_FILE),
      JSON.stringify({ pid: process.pid, createdAt: now }),
      "utf8",
    );
    return;
  }
  let createdAt = now;
  try {
    const previous = JSON.parse(readFileSync(join(dir, OAUTH_OWNER_MARKER_FILE), "utf8"));
    if (previous && typeof previous.createdAt === "string"
      && Number.isFinite(Date.parse(previous.createdAt))) {
      createdAt = previous.createdAt;
    }
  } catch {
    // 首次建立（或标记不可读）：createdAt 就是本次时间。
  }
  writeFileSync(
    join(dir, OAUTH_OWNER_MARKER_FILE),
    JSON.stringify({ pid: process.pid, createdAt, usedAt: now }),
    "utf8",
  );
}

function sessionConfigDirFor(opaqueUuid, root = tmpdir()) {
  const digest = createHash("sha256").update(opaqueUuid, "utf8").digest("hex");
  return join(root, SESSION_CONFIG_DIR_PREFIX + digest);
}

function prepareClaudeSessionConfigDir({ opaqueUuid, root } = {}) {
  const dir = sessionConfigDirFor(opaqueUuid, root);
  // 目录名由 uuid 摘要决定，首轮建、后续轮复用（mkdir recursive 幂等）。目录里
  // 只放本次标记与 CLI 自己的会话状态——不拷贝凭据、不放 settings/hooks/插件/
  // CLAUDE.md（纯净模式不变）。
  mkdirSync(dir, { recursive: true });
  writeOwnerMarker(dir, { session: true });
  return dir;
}

function prepareClaudeOauthConfigDir(
  { credentialsSource = join(homedir(), OAUTH_CREDENTIALS_RELATIVE), oauthToken = null, onDirCreated } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "wao-claude-oauth-"));
  // TD-223 验收修（2026-10-07 sol 会审 Q1）：目录落地【立即】回调登记——标记写入或
  // 凭据拷贝中途抛错时目录已存在，晚于此刻的登记会漏回收（登记必须先于任何可能
  // 抛错的后续步骤）。
  if (typeof onDirCreated === "function") onDirCreated(dir);
  // TD-223：标记先于一切后续步骤写入——即使后续失败，目录也带 owner 标记，
  // sweep 不会把它误判成"无标记遗留目录"。
  writeOwnerMarker(dir);
  // TD-229：令牌可解析（非空字符串）= token 模式——目录保持空，不拷贝凭据
  // （拷贝与续期轮换互斥，见头注释）。令牌缺席 = 回退旧拷贝路径；凭据源缺席
  // （未登录）照常返回空目录，spawn 后由 CLI 如实报认证失败。
  if (!oauthToken && existsSync(credentialsSource)) {
    copyFileSync(credentialsSource, join(dir, ".credentials.json"));
  }
  return dir;
}

// TD-229：判定本次 spawn 的认证模式用哪个令牌值。语义 =【镜像 buildChildEnv 的
// 合并结果】：resolvedCredentials（runManager 经 assessWorkerReadiness 预解析：
// process.env → Windows User 桥接）里出现该名字（任意大小写、string 值——含空串）
// 即压过 process.env 同名值（credEnv 段后铺）；两处都没有非空值 = null（回退
// 拷贝路径）。sol 验收 P2-2（2026-10-07）：不镜像会出现构造性脱节——空串覆盖
// （判定拷贝/子进程带令牌）或小写键（判定空目录/子进程无令牌）。值本身不进
// 任何展示面（与 resolvedCredentials 同纪律）。
function activeOauthTokenValue(task) {
  const resolved = task?.resolvedCredentials;
  if (resolved && typeof resolved === "object" && !Array.isArray(resolved)) {
    for (const [name, value] of Object.entries(resolved)) {
      if (name.toUpperCase() === CLAUDE_OAUTH_TOKEN_ENV && typeof value === "string") {
        return value.length > 0 ? value : null;
      }
    }
  }
  const fromProcess = process.env[CLAUDE_OAUTH_TOKEN_ENV];
  if (typeof fromProcess === "string" && fromProcess.length > 0) return fromProcess;
  return null;
}

// ── 额度读取（`wao lanes --quota`；命令行来源，读法在 ./cliQuota.js）──────────

// 一次性额度读取的配置目录：建在 os.tmpdir()，读完立即删（spawn 的纯净配置目录
// 同款语义，但不拷贝凭据——见 TD-229，拷贝路径与令牌轮换互斥；这里的登录只走
// 长期令牌，没有令牌就没有数据源，绝不回退拷贝路径）。
const QUOTA_CONFIG_DIR_PREFIX = "wao-claude-quota-";

// 额度读取的最小调用：长期令牌查不了用量接口，一次调用的 rate_limit_event 是唯一
// 来源——所以发一次极小的 haiku 回答（会花一次极小的调用）。工具全关、固定系统
// 提示、无会话持久化。
export const QUOTA_PROMPT_ARGS = Object.freeze([
  "-p", "--model", "haiku", "--tools", "", "--system-prompt", "Reply ok.",
  "--output-format", "stream-json", "--verbose",
]);

// 来自网络的键名（unifiedWindows 里基本两个窗口之外的键）有长度上界。
const LABEL_MAX_CHARS = 120;

// unifiedWindows 的基本窗口键 → 窗口长度（分钟）；seven_day 开头的都是每周窗。
const QUOTA_WINDOW_MINS = (key) => {
  if (key === "five_hour") return 300;
  if (key.startsWith("seven_day")) return 10080;
  return null;
};

/** 窗口键 → 投影；utilization（0–1）→ 已用百分比，resetsAt 已是 Unix 秒。 */
function quotaWindow(key, raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("unexpected rate limit shape");
  if (typeof raw.utilization !== "number" || !Number.isFinite(raw.utilization)) {
    throw new Error("unexpected rate limit shape");
  }
  let resetsAt = null;
  if (raw.resetsAt !== undefined && raw.resetsAt !== null) {
    if (!Number.isInteger(raw.resetsAt)) throw new Error("unexpected rate limit shape");
    resetsAt = raw.resetsAt;
  }
  return { windowMins: QUOTA_WINDOW_MINS(key), usedPercent: raw.utilization * 100, resetsAt, nextRegen: null };
}

/** stream-json 的 stdout → ok 读数：取第一条 rate_limit_event。五小时窗与每周窗
 *  合成一个额度项；unifiedWindows 里其余的键各单列一个额度项（limitName = 键名）。
 *  status 为 rejected 时可正常用量 = false，allowed = true，其它如实为 null。 */
export function projectClaudeRateLimitEvent(text, observedAt) {
  let info = null;
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    let frame;
    try { frame = JSON.parse(trimmed); } catch { continue; } // 事件流里的其它行不是给我们的
    if (frame && typeof frame === "object" && frame.type === "rate_limit_event"
      && frame.rate_limit_info && typeof frame.rate_limit_info === "object" && !Array.isArray(frame.rate_limit_info)) {
      info = frame.rate_limit_info;
      break;
    }
  }
  if (!info) throw new Error("unexpected rate limit shape");
  const unified = info.unifiedWindows;
  if (!unified || typeof unified !== "object" || Array.isArray(unified)) {
    throw new Error("unexpected rate limit shape");
  }
  const basic = [];
  const extras = [];
  for (const [key, raw] of Object.entries(unified)) {
    const window = quotaWindow(key, raw);
    if (key === "five_hour" || key.startsWith("seven_day")) basic.push(window);
    else extras.push({ limitId: null, limitName: key.slice(0, LABEL_MAX_CHARS), windows: [window] });
  }
  if (basic.length === 0) throw new Error("unexpected rate limit shape");
  const status = info.status;
  const ordinaryUsageAllowed = status === "rejected" ? false : status === "allowed" ? true : null;
  return {
    status: "ok", reasonCode: null,
    limits: [{ limitId: null, limitName: null, windows: basic }, ...extras],
    resetCredits: null, ordinaryUsageAllowed, balances: [],
    observedAt, source: CLAUDE_QUOTA_SOURCE,
  };
}

/**
 * Claude Code backend（M2-6）。
 * 薄封装：ProcessBackend + ClaudeStreamParser + 参数构造。
 *
 * 调用：claude -p --output-format stream-json --verbose（裸 -p，不带位置参数——本后端声明
 * promptViaStdin，非纠偏运行的提示词在子进程起来后写进它的标准输入；纠偏运行以
 * stream-json 用户消息经同一 stdin 投递。提示词不进命令行，决定 0093。）
 *
 * agent.args：仅作真正 ad-hoc 的 CLI flag 透传（如 ["--dangerously-skip-permissions"]）。
 *
 * M11-5 角色合同（TD-89 修复）：role contract 由 RunManager 经共享加载器
 * （roleContract.js）验证后，以 task.roleContract（已验证的字符串内容）传入。
 * 这里用 `--append-system-prompt <content>` 恰好一次注入——直接传内容，不传
 * 文件路径，消除 TOCTOU 竞态（加载验证 ROLE_A 后文件被替换为 ROLE_B 的窗口）。
 */
export class ClaudeCodeBackend extends ProcessBackend {
  // M11-5 Package A2: explicit role-contract capability declaration.
  // RunManager reads this boolean to decide whether a configured
  // agent.systemPrompt may be injected — it must NOT branch on the runtime
  // name. claude-code injects via --append-system-prompt (content, once).
  supportsRoleContract = true;

  // M11-11C: explicit provider-session-reuse capability declaration.
  // RunManager reads this boolean to gate sessionReuse routing provider-
  // neutrally (no runtime-name branch). claude-code expresses reuse natively:
  // first turn `--session-id <uuid>`, later turn `--resume <same uuid>`. The
  // opaque uuid is the only identifier handed to the provider; it derives from
  // (Lead session + bound workspace + agentId) deterministically, so the raw
  // Lead id / workspace / agentId never reach the provider.
  supportsSessionReuse = true;

  // 决定 0133：会话复用只在长期令牌模式下能建立（spawn 对 SESSION_REUSE_REQUIRES_
  // TOKEN_ERROR 的同一判定——共用 activeOauthTokenValue，不复制逻辑）。task 形如
  // spawn 的入参，只读 resolvedCredentials；令牌解析不到 = "token_required"。
  sessionReuseUnavailableReason(task) {
    return activeOauthTokenValue(task) ? null : "token_required";
  }

  // TD188（2026-09-27）：覆写基类的取回 id 可用性判定为恒 true。claude-code 的
  // 续接 lane 编译的是路由信封里的 opaqueUuid（--resume <uuid>），从不消费
  // 转录取回的 session id——转录里记录的 proc_<pid> spawn 身份因此不是本
  // backend 的续接阻断（真实形状如此：ClaudeStreamParser 不广告 native id，
  // session.created 就是 proc 身份）。若按全局 proc 前缀规则拒绝，会误伤这条
  // 合法 opaque 续接路径（m11-11c CHAIN-2 钉的就是它）。
  canResumeWithRecoveredSessionId(_sessionId) {
    return true;
  }

  // M12-16: explicit in-flight-correction capability declaration. claude-code
  // drives ONE stream-json process whose prompt is fed over stdin
  // (`-p --input-format stream-json`), so a follow-up user turn can be queued to
  // the SAME live process. RunManager + dispatchRun read this boolean to gate
  // correctable runs provider-neutrally (no runtime-name branch). "delivered"
  // proves the bytes were accepted by the runtime stdin — NOT that the model
  // executed the turn.
  supportsInFlightCorrection = true;

  // 第 165 批（TD-394）：`--replay-user-messages` 会让 CLI 对每条从 stdin 收下的
  // user 消息回显一次（isReplay:true）。控制面据此确认纠偏已被吸收，而不是按
  // "每条纠偏多一个 result" 猜收口（claude 会把纠偏并进当前轮，只出一个 result）。
  acknowledgesCorrections = true;

  // 用量计量范围（TD-333，决定 0114 §3）：解析器只报本运行的量（见其
  // _resultMetrics）。input_tokens 与 cache_read_input_tokens /
  // cache_creation_input_tokens 是分开的计数（Anthropic 形状），input 不
  // 含缓存，因此缓存占比直接用 cacheRead ÷ (input + cacheRead)。
  usageScope = "run";
  // Anthropic 形状的 input_tokens 不含 cache_read_input_tokens /
  // cache_creation_input_tokens（三者在 usage 里分开计数）。
  inputIncludesCacheRead = false;

  // 非纠偏运行的提示词也走标准输入（`-p` 不带位置参数），不占 Windows 命令行预算；
  // 角色合同仍在命令行上（--append-system-prompt）。
  promptViaStdin = true;

  // TD-352（2026-11-18 实测，CLI 2.1.326）：`--resume` 沿用建会话时的系统提示，新的
  // `--append-system-prompt` 不生效。resume 轮由 ProcessBackend 把本轮合同重述进提示词。
  resumeKeepsSessionInstructions = true;

  // 续接轮的用量口径与首轮不同（解析器 _resultMetrics）。
  parserOptions(agent, task) {
    return { ...super.parserOptions(agent, task), isResumeTurn: task?.sessionReuse?.turn === "resume" };
  }

  // ADR-0025 批次 2（TD-87）：claude stream-json 的 result 帧携带 usage
  // （ClaudeStreamParser 产出 metrics token 事实）——tokenBudget 闸门对该
  // backend 有效。registry validate 静态读取本声明做 tokenBudget 交叉校验。
  reportsTokenUsage = true;

  // ADR-0032 §8 批次（2026-09-21）：命令退出码证据可产出——claude stream-json 的
  // command 事件本身不带数值退出码（parser 投影 commandEvent(command, undefined)），
  // 但 tool_result 以 toolCallId 为关联键（parser toolResultEvent(toolCallId, ...)），
  // scorecard 的 withInferredCommandExitCode 据此可靠推断 0/1（reliability 记录
  // coder_hq commandEvidence 绿即此通道）。语义 = "WAO 今天能否产出命令退出码
  // 证据"——含该可靠推断通道，非仅 wire 原生数值。
  reportsCommandExitCode = true;

  /**
   * M11-9 capability: declare exactly what this backend can express.
   *
   * Native OAuth path: model + reasoning — translated by buildArgs directly.
   * contextWindow cannot be expressed natively (no CLI flag to set it).
   */
  validateAgentPolicy(agent) {
    // 仓库纪律（kimi-web/zcode 同款）：配了本 backend 表达不了的 model 子字段必须
    // 硬拒，不静默丢弃——model.providerID 会进车道身份四元组（identityProjection），
    // 静默接受会让认证台账记下运行时根本不存在的 provider 区分。
    if (agent?.model?.providerID !== undefined || agent?.model?.variant !== undefined) {
      throw new Error(
        "claude-code backend cannot express model.providerID/model.variant "
        + "(only model.id is handed to the runtime via `--model` — rejected instead of silently dropping routing fields)",
      );
    }
    if (agent?.model?.contextWindow) {
      throw new Error("claude-code backend cannot express model.contextWindow (no CLI flag for it)");
    }
    // model.id and reasoning.effort are fine.
  }

  constructor(opts = {}) {
    super({
      parserClass: ClaudeStreamParser,
      // M12-16: claude stream-json user-message wire format. ONE whole line per
      // turn, fed to the child stdin. Used for BOTH the initial prompt and
      // every queued correction on a correctable run (the SAME live process).
      // 第 165 批（TD-394）：每条帧带 WAO 生成的 uuid；claude 在
      // --replay-user-messages 回显里原样带回它，控制面按 uuid 对账纠偏确认。
      // 返回 {line, uuid}，由 ProcessBackend 统一拆装（初始提示与纠偏同一条编码器）。
      encodeUserMessage: (text) => {
        const uuid = randomUUID();
        return {
          uuid,
          line: JSON.stringify({
            type: "user",
            uuid,
            message: { role: "user", content: [{ type: "text", text: text }] },
          }),
        };
      },
      buildArgs: (agent, task) => {
        const args = [];
        // M12-16: a correctable run feeds its prompt (and later corrections) to
        // the SAME process over stdin as stream-json user messages, so it uses
        // `-p` (print mode, boolean) + `--input-format stream-json`. A normal run
        // writes its prompt to stdin as plain text (promptViaStdin). Neither puts
        // the prompt on the command line.
        if (task.correctable) {
          args.push("-p", "--input-format", "stream-json");
          // 第 165 批（TD-394）：让 CLI 回显每条 stdin user 消息（isReplay:true），
          // 控制面用回显确认纠偏被吸收后再收口。
          args.push("--replay-user-messages");
        } else {
          args.push("-p");
        }
        args.push(
          "--output-format", "stream-json",
          "--verbose",
          "--include-partial-messages",
          "--exclude-dynamic-system-prompt-sections",
        );
        // M11-11C: provider-native conversation reuse. First turn starts a named
        // session (--session-id); later turns resume it (--resume). Exactly one
        // flag, never both. The opaque uuid is supplied by the control plane
        // (derived from the reuse identity) — never the raw Lead/workspace id.
        if (task.sessionReuse && task.sessionReuse.turn === "first") {
          args.push("--session-id", task.sessionReuse.opaqueUuid);
        } else if (task.sessionReuse && task.sessionReuse.turn === "resume") {
          args.push("--resume", task.sessionReuse.opaqueUuid);
        } else {
          args.push("--no-session-persistence");
        }
        // M11-5：角色合同注入（config/roles/*.md，loader 已验证内容）。
        // --append-system-prompt <content> 恰好一次；用内容而非路径，消除 TOCTOU。
        if (task.roleContract) {
          args.push("--append-system-prompt", task.roleContract);
        }
        // 2026-09-19 Owner 裁定：所有 claude-code worker 会话强制纯净模式。
        // bare 与 OAuth 互斥（见 prepareClaudeOauthConfigDir 注释）——纯净由
        // CLAUDE_CONFIG_DIR 隔离目录承载（spawn 覆写预备、runtimeEnv 注入）；
        // --strict-mcp-config 跳过一切配置来源的 MCP（MCP 面与配置目录正交，
        // 双保险）。角色合同经上方显式注入不受影响。
        args.push("--strict-mcp-config");
        args.push("--agents", SUBAGENTS_JSON);
        // model/reasoning 直接翻译成 CLI flags。
        if (agent.model?.id) args.push("--model", agent.model.id);
        if (agent.reasoning?.effort) args.push("--effort", agent.reasoning.effort);
        // ad-hoc CLI flag 透传（如 --dangerously-skip-permissions）
        args.push(...(Array.isArray(agent.args) ? agent.args : []));
        return args;
      },
      // M11-7: delegate to the runtime-neutral env-policy SSOT (no mirrored
      // algorithm). inheritedEnvNames returns the declared credential/env
      // names for claude-code (the native-OAuth long-term token name).
      credentialEnvNames: (agent) => inheritedEnvNames(agent),
      runtimeEnv: (_agent, task) => ({
        CLAUDE_AGENT_SDK_DISABLE_BUILTIN_AGENTS: "1",
        CLAUDE_CODE_FORK_SUBAGENT: "0",
        // M12-14: auto-memory 必须对每个 supervised claude 子进程关闭（见顶部常量注释）。
        [DISABLE_AUTO_MEMORY_ENV]: "1",
        ...(task.deliveryMode ? { CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS: "1" } : {}),
        // 2026-10-05：native OAuth 通道的隔离配置目录（spawn 覆写预备在 task 上；
        // 只带目录路径，凭据值永不进 env 展示面之外的任何位置）。
        ...(task.claudeOauthConfigDir ? { [CLAUDE_CONFIG_DIR_ENV]: task.claudeOauthConfigDir } : {}),
      }),
      ...opts,
    });
    // TD-223（2026-10-07）：本实例创建的普通 native OAuth 隔离目录登记表 + 可注入
    // 的凭据源路径（默认 ~/.claude/.credentials.json；测试注入 fixture 路径——
    // 测试绝不复制真实凭据）。多 turn 会多次 spawn 累积多个普通目录，全记，终态
    // dispose() 一次清空。决定 0114：sessionReuse 的稳定会话目录不在本表（终态不删）。
    this._oauthCredentialsSource = opts.oauthCredentialsSource ?? null;
    // 决定 0114：会话目录的父目录。生产为 os.tmpdir()；测试注入自建临时根（像
    // oauthCredentialsSource 一样），测试用后整体清理，绝不在真实 %TEMP% 留目录。
    this._sessionConfigDirRoot = typeof opts.sessionConfigDirRoot === "string"
      && opts.sessionConfigDirRoot.length > 0
      ? opts.sessionConfigDirRoot
      : tmpdir();
    this._oauthConfigDirs = [];
  }

  /**
   * M12-14：backend 安全 env 必须扛住 agent.env 的反设企图。
   *
   * buildChildEnv 让 runtimeEnv（waoEnv 段）压过【同名】agent.env，但 Windows
   * env 大小写不敏感：agent.env 里的小写/混合大小写变体会与权威值并存进子进程
   * env block，解析结果不确定。spawn 前把 agent.env 中该名字的任意大小写变体
   * 剥离，让 runtimeEnv 成为唯一权威来源（backend-owned env
   * 模式）。不改变凭据优先级，不读取、不暴露任何 env 值。
   */
  async spawn(agent, task) {
    const agentEnv = agent?.env ?? {};
    const stripped = {};
    let removed = false;
    for (const [name, value] of Object.entries(agentEnv)) {
      // CLAUDE_CONFIG_DIR 与 auto-memory 同款权威化：runtimeEnv 是唯一来源
      //（2026-10-05 native OAuth 通道由 backend 预备隔离目录，agent.env 反设剥离）。
      if (name.toUpperCase() === DISABLE_AUTO_MEMORY_ENV || name.toUpperCase() === CLAUDE_CONFIG_DIR_ENV) {
        removed = true;
        continue;
      }
      stripped[name] = value;
    }
    // native OAuth 通道：预备隔离配置目录（见 prepareClaudeOauthConfigDir）。
    // task 上挂字段穿线到 runtimeEnv（buildArgs 的旗标决策与本字段无耦合——
    // preflight/spawn 两次 buildArgs 调用天然一致）。
    // TD-223：普通目录创建即登记（super.spawn 在其后才跑——ENOENT 等失败时目录已
    // 落盘，靠登记表让 dispose 在 spawn 失败路径也能回收）。
    // TD-229：令牌可解析时目录保持空（token 模式，不拷贝凭据）。
    // 决定 0114：sessionReuse 运行改用一个按 opaque uuid 派生的稳定目录（首轮建、
    // 后续轮复用，终态不删）；它只在长期令牌模式下建立——拷贝凭据模式的长期副本
    // 会与令牌轮换冲突，因此在 spawn 启动 CLI 前具名失败（不静默退回新目录）。
    const taskExtras = {};
    if (task && typeof task === "object") {
      const oauthToken = activeOauthTokenValue(task);
      if (task.sessionReuse) {
        if (!oauthToken) throw new Error(SESSION_REUSE_REQUIRES_TOKEN_ERROR);
        const opaqueUuid = task.sessionReuse.opaqueUuid;
        if (typeof opaqueUuid !== "string" || opaqueUuid.length === 0) {
          throw new Error(SESSION_REUSE_INVALID_ROUTING_ERROR);
        }
        taskExtras.claudeOauthConfigDir = prepareClaudeSessionConfigDir({
          opaqueUuid,
          root: this._sessionConfigDirRoot,
        });
      } else {
        taskExtras.claudeOauthConfigDir = this._prepareAndTrackOauthConfigDir(oauthToken);
      }
    }
    const enrichedTask = task && typeof task === "object" ? { ...task, ...taskExtras } : task;
    return super.spawn(removed ? { ...agent, env: stripped } : agent, enrichedTask);
  }

  /**
   * TD-223（2026-10-07）：创建 native OAuth 隔离目录并登记进实例表。
   * 凭据源可注入（构造参数 oauthCredentialsSource；默认真实 ~/.claude 路径）。
   * TD-229：oauthToken 非空（spawn 时的活跃令牌值，见 activeOauthTokenValue）
   * = token 模式——目录保持空，不拷贝凭据。
   */
  _prepareAndTrackOauthConfigDir(oauthToken = null) {
    // TD-223 验收修：登记经 onDirCreated 在 mkdtemp 后立即发生（早于标记写入/
    // 凭据拷贝等任何可能抛错的步骤），杜绝"目录已建但未登记"的回收漏洞。
    return prepareClaudeOauthConfigDir({
      credentialsSource: this._oauthCredentialsSource ?? undefined,
      oauthToken,
      onDirCreated: (dir) => this._oauthConfigDirs.push(dir),
    });
  }

  /**
   * TD-223（2026-10-07）：删除本实例创建的普通 OAuth 隔离目录（含凭据副本）。
   * 生命周期：RunManager 把它组合进 run 终态 cleanupFn（start/resume 两站点），
   * spawn 失败/终态路径都会触发。设计注：dispose 只在 run 终态触发；同 run 中间
   * turn 的目录活到终态一起删——run 进行中目录必须存活（子进程正在读），这是
   * 可接受的泄漏窗口（run 崩溃不终态的残留由 wao sweep-claude-config 清扫）。
   * 决定 0114：sessionReuse 的稳定会话目录【不在】删除表里——跨轮续修要靠它，
   * 终态不删；久不使用的由清扫按最近使用时间删除。
   * 幂等：重复调用无害（表已清空即 no-op）；单目录删除失败继续其余，永不抛出。
   */
  async dispose() {
    const dirs = this._oauthConfigDirs;
    this._oauthConfigDirs = [];
    for (const dir of dirs) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // 单目录失败继续其余（TD-223）：一个目录卡死不得阻塞整批清理。
      }
    }
  }

  defaultBinary() {
    return "claude";
  }

  // 额度读取（可选能力，非认证轴；契约见 factory 的 quotaReaderFor）。长期令牌查
  // 不了用量接口：唯一来源是一次调用返回的 rate_limit_event——这一家会花一次极小的
  // haiku 调用（QUOTA_PROMPT_ARGS；工具全关、无会话持久化）。只在车道用
  // CLAUDE_CODE_OAUTH_TOKEN 时有数据源；没有这个令牌归 credential_missing，绝不
  // 复制登录凭据（拷贝路径与令牌轮换互斥，见 TD-229）。读法在 ./cliQuota.js。
  quotaSource = CLAUDE_QUOTA_SOURCE;

  async quotaContext(agent, opts = {}) {
    // CLAUDE_CONFIG_DIR / auto-memory 是 backend 自持名：与 spawn 同款剥离，
    // runtimeEnv（这里是我们自己的临时目录）是唯一权威。
    const env = agent?.env;
    const stripped = {};
    if (env !== null && typeof env === "object") {
      for (const [name, value] of Object.entries(env)) {
        if (name.toUpperCase() === CLAUDE_CONFIG_DIR_ENV || name.toUpperCase() === DISABLE_AUTO_MEMORY_ENV) continue;
        stripped[name] = value;
      }
    }
    const base = await quotaProcessEnv(this, { ...agent, env: stripped }, opts);
    if (!base.ok) return base;
    // 作用域 = 登录（长期令牌）：同一份令牌的车道共用一次读取；令牌摘要进键，原文不进。
    // 没有令牌 = 没有数据源（credential_missing）。
    const token = envValueIgnoreCase(base.childEnv, CLAUDE_OAUTH_TOKEN_ENV);
    if (typeof token !== "string" || token.length === 0) return { ok: false, reasonCode: "credential_missing" };
    return { ...base, scopeKey: `claude-oauth:${createHash("sha256").update(token).digest("hex")}` };
  }

  /**
   * 读本车道的额度剩余与重置时间：起一次最小 haiku 调用（真实派发的同一套入口与
   * 环境），有界收 stdout 后交给 projectClaudeRateLimitEvent。一次性的
   * CLAUDE_CONFIG_DIR 建在 os.tmpdir()、读完立即删（finally，失败路径也删）。
   * 从不抛出：一切失败都是闭集原因码的 read_failed 读数，不带子进程原文。
   */
  async readQuota(agent, opts = {}) {
    const now = typeof opts.now === "function" ? opts.now : Date.now;
    const provided = opts.context;
    const context = provided?.ok === true && provided.childEnv && typeof provided.cwd === "string"
      ? provided
      : await this.quotaContext(agent, opts);
    if (!context || context.ok !== true) {
      const reasonCode = context?.reasonCode === "credential_rejected" || context?.reasonCode === "credential_missing"
        ? context.reasonCode : "spawn_failed";
      return quotaReadingFailed(reasonCode, new Date(now()).toISOString(), CLAUDE_QUOTA_SOURCE);
    }
    let compiled;
    try {
      const prefix = await this.resolveInvocationPrefix(agent ?? {});
      compiled = compileInvocation({
        binary: prefix.binary,
        builtArgs: [...prefix.args, ...QUOTA_PROMPT_ARGS],
        platform: process.platform,
      });
    } catch {
      return quotaReadingFailed("spawn_failed", new Date(now()).toISOString(), CLAUDE_QUOTA_SOURCE);
    }
    let configDir;
    try {
      configDir = mkdtempSync(join(tmpdir(), QUOTA_CONFIG_DIR_PREFIX));
    } catch {
      // 临时目录建不出来：读取进程起不来（与 spawn 失败同类，如实归因）。
      return quotaReadingFailed("spawn_failed", new Date(now()).toISOString(), CLAUDE_QUOTA_SOURCE);
    }
    try {
      return await readCliQuota({
        compiled,
        childEnv: { ...context.childEnv, [CLAUDE_CONFIG_DIR_ENV]: configDir },
        cwd: context.cwd,
        source: CLAUDE_QUOTA_SOURCE,
        project: projectClaudeRateLimitEvent,
        stdinText: "ok",
        timeoutMs: opts.timeoutMs,
        spawnFn: this._spawnFn,
        killFn: (child) => this._kill(child),
        now,
      });
    } finally {
      try { rmSync(configDir, { recursive: true, force: true }); } catch { /* 读完即删，尽力而为 */ }
    }
  }
}
