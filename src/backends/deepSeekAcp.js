// src/backends/deepSeekAcp.js
//
// ADR-0031（B-2）：DSH ACP 集成面 backend。
//
// 驱动 DSH runtime 的上游 shipped `--profile acp`（ACP = Agent Client Protocol，
// JSON-RPC 2.0 经 stdio、换行分隔）。本文件纪律：
//   - WAO 只 detect / invoke / report：不改 DSH 安装、不生成/升级 containment 资产；
//     操作员安装的 `~/.wao/runtimes/dsh-acp/wao-contain.patch.yml` 缺失或与声明
//     不匹配 → 派发前拒绝（fail-closed，不静默降级）。
//   - 角色合同经 per-dispatch 临时目录里的 `--patch` 覆盖 `system-prompt.personaPrefix`
//     （结构化序列化，禁止字符串拼接）；backend 实例 finally/stop 路径负责清理，
//     启动时 best-effort 清扫孤儿目录（只删本 backend 专属前缀的目录）。
//   - 事件投影 fail-closed：未绑定 sessionId 的 session/update 丢弃（绝不投影）；
//     未知 sessionUpdate 类型 / 未知 tool_call_update status → 终态 failed，
//     不投影、不吞掉；`pending`/`in_progress` 绝不当作工具成功。
//   - 同一 toolCallId 的重复/乱序终态以首个为准，后续忽略并留痕（handle.anomalies）。
//   - toolCallId 缺失/空 → 关联不可靠（docs/02-architecture.md §2.2 不可靠关联态）：
//     绝不发 write_intent / file_written，anomalies 留痕；重复 toolCallId 的
//     tool_call → 拒绝覆盖待确认路径（pendingWrites/pendingCommands 保持首个），留痕。
//   - `usage_update` 是上下文占用观察，绝不折算成 metrics 的 input；用量读自 dsh 的会话文件。
//   - 二次校验 = 越界 tripwire（检测，非阻止）：wire 上 `tool_call.title` 即工具真名
//     （ADR-0031 F8），出现 subagent / subagent_fork / spawn_teammate 即终态 failed。
//   - `session/request_permission`（服务端→客户端请求）必须应答且受会话与终态约束：
//     非本次绑定 sessionId、或终态已排队 → 绝不 allow，按 cancelled 应答并留痕；
//     其余按 allow_once/allow_always → 选中；仅 reject 类/未知 kind → 选中 reject
//     （找不到 reject 选项时 cancelled，绝不授予）；无可选项 → cancelled。应答以
//     system message 事件进 transcript（system 消息不是 usable effect，不污染证据链）。
//
// 能力声明（ADR-0031 §3.3；supportsSessionReuse 已按 §3.6 关联面落地 + 真实恢复
// drill 证据翻转 true，2026-09-21）：
//   supportsRoleContract      = true   personaPrefix 注入已实测
//   supportsSessionReuse      = true   §3.6 五项（关联持久化/原子/互斥/身份绑定/缺失
//                                      损坏拒绝恢复）已落地：关联挂 transcript SSOT
//                                      （opaqueUuid→路由条目 runId→前任何 run 的
//                                      session.created.backendSessionId），resume 信封
//                                      只携带前任 WAO runId，provider session id 由
//                                      spawn 权威经绑定读取器取回、in-process 送达；
//                                      真实跨进程恢复证据见
//                                      scripts/reliability/dsh-acp/evidence/phase6-*.json
//   supportsInFlightCorrection= false  ACP 无在途消息改写（F7）——如实声明，不静默
//   replayByRespawn           = false  跨 run 上下文续接走 session/resume，本层不承担重放
//   reportsTokenUsage         = true   ACP 面没有用量，读 dsh 会话文件（dshSessionUsage.js）
//   reportsCommandExitCode    = false  tool_call_update 不填 rawOutput、退出码只在自由文本
//                                      非零标记里（evidence/phase7-exit-code-wire.json）
//
// 零新增生产依赖：只用 node: 内置模块（探针 scripts/reliability/dsh-acp 已证可行）。

import { execFileSync, spawn } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

import {
  commandEvent,
  doneEvent,
  DONE_MARKERS,
  fileWrittenEvent,
  messageEvent,
  metricsEvent,
  modelRequestEvent,
  runEventIsUsableEffect,
  runtimeActivityEvent,
  thinkingEvent,
  toolResultEvent,
  toolUseEvent,
  writeIntentEvent,
  WRITE_INTENT_CORRELATION_STATUS,
} from "../runEvent.js";
import { inheritedEnvNames } from "../envPolicy.js";
import {
  boundThinkingText,
  createSecretRedactor,
  isSecretEnvName,
  redactSecretShapes,
  THINKING_TEXT_HEAD_CHARS,
  THINKING_TEXT_TAIL_CHARS,
  THINKING_TRUNCATION_MARKER,
} from "../secretRedaction.js";
import { buildChildEnv, compileInvocation } from "./processBackend.js";
import { startKillProcessTree } from "../platform/processTree.js";
import {
  accumulateDshUsage,
  createDshRequestTracker,
  createDshSessionReader,
  createDshUsageAccumulator,
  dshSessionSize,
  extractDshModelRequests,
  finalizeDshUsage,
} from "./dshSessionUsage.js";
import { QUOTA_SOURCE, httpQuotaContext, quotaBrandOfSource, readHttpQuota } from "./httpQuota.js";

const BACKEND_NAME = "deepseek-acp";

// initialize 响应里的 agentInfo.name（scripts/reliability/dsh-acp/evidence/*.json）。
// 身份不符 → fail-closed。
const ACP_RUNTIME_NAME = "deepseek-harness-acp";
const ACP_PROTOCOL_VERSION = 1;
const DEFAULT_BINARY = "dsh";

// ACP 面 reasoning_effort wire 事实（两阶段演进）：
//   F5（evidence/phase4-contained-safe.json）：configOptions 随 session/new **暴露**
//     off/low/high/max 四档——只是暴露面。
//   Phase 5（evidence/phase5-config-option-set.json / phase5-config-option-set-low.json，
//     2026-09-20 真实 dsh 0.1.5-rc.2 实测）：`session/set_config_option`
//     { sessionId, configId: "reasoning_effort", value } **可设置**——high→off、
//     →low、→max 三次 set 的响应 configOptions currentValue 均确认生效；
//     负对照 medium（WAO 闭集成员但 ACP 不广告）被 -32602
//     "unknown reasoning effort" 拒绝。据此 validateAgentPolicy 从"一律硬拒"
//     收窄为"只放行证据覆盖的可设置值"（SETTABLE_REASONING_EFFORTS），spawn 在
//     session/new 后下发并对响应做 fail-closed 确认（未确认请求值即拒绝派发）。
// 值域诚实性：WAO REASONING_EFFORTS（registry.js）= minimal/low/medium/high/xhigh/max，
// ACP 广告 = off/low/high/max。两者不同且**无证据支持任何映射**（medium 被拒是直接
// 反证）——只接受交集 low/high/max，其余固定文案拒绝，绝不发明映射。
// 直接 set 证据覆盖 off/low/max；high 是 session/new 的缺省 currentValue（广告闭集
// 成员，与 low/max 走同一 wire 通道），未单独 set 验证——如实声明。
//
// 0046 §3/§5 第④步：model 块接线（同一证据文件 steps.setModel 的三条 wire 事实）：
//   1. model 选项经 `session/set_config_option { configId: "model", value }` 可设置，
//      value 形状 = JSON.stringify([providerSegment, modelId])，provider 段实测
//      "deepseek-official"（原样透传，绝不缩写/映射转换；无任何 id 白名单——
//      值域完全由广告选项决定）。WAO 侧表达 = model: { id, providerID } 双字段
//      （ACP 需要完整二元组，裸 model.id 拒绝）。
//   2. **设 model 会把 reasoning_effort 重置回 high**（setModel 响应里 effort
//      currentValue 回到 "high"，即使前序已设 max）——顺序纪律：先 model、
//      后 effort，且 effort 设置后从最后一次响应同时读回确认两者。
//   3. 广告选项漂移：切走后原值会从选项列表消失——model 值域校验只对
//      session/new 时刻的广告快照做精确字符串成员比对，绝不对"设置后再查"
//      的列表做（漂移列表不是值域权威）。resume 轮不发 set：与 effort 同款，
//      改用 session/resume 响应 configOptions 只读核对原 model，不符即拒
//      （不静默切换模型）。拒绝文案固定、不回显请求值（坏值可能带注入载荷）。

// 越界 tripwire deny-list（ADR-0031 §3.5）：检测，不是阻止——副作用可能已发生。
// wire 上 title 即工具真名（F8），故直接按名字断言。
export const DENIED_ORCHESTRATION_TOOLS = Object.freeze(["subagent", "subagent_fork", "spawn_teammate"]);

// reasoning.effort 的**已验证可设置值域**（Phase 5 实测，evidence/phase5-*.json）：
// WAO 六值闭集 ∩ ACP 广告四档（off/low/high/max）= low/high/max。off 不在 WAO
// registry 闭集（registry 层已拒）；minimal/medium/xhigh 不被 ACP 广告（medium 有
// -32602 负对照直接证据）。只放行交集——无证据支持映射，不发明映射。
export const SETTABLE_REASONING_EFFORTS = Object.freeze(["low", "high", "max"]);

// dsh 的权限模式（决定 0074）：harness 启动时读环境变量 DSH_PERMISSION_MODE 定沙箱
// 与审批策略（acp profile 的 sandbox-policy / approval / permission 三项；缺省
// workspace-write）。车道在 registry 的 env 里声明它；这里只校验键名与取值，并在车道
// 声明了它时把本次启动用的值写进转录——WAO 不替车道选模式。danger-full-access = 命令不进 harness 沙箱、不再请求
// 审批；workspace-write 的沙箱要求当前用户对工作目录有完全控制（见下方
// SANDBOX_GRANT_DENIED_RE）。
export const DSH_PERMISSION_MODE_ENV = "DSH_PERMISSION_MODE";
export const DSH_PERMISSION_MODES = Object.freeze(["read-only", "workspace-write", "danger-full-access"]);

// env 里的 DSH_PERMISSION_MODE：键名必须是规范写法（Windows 的环境变量名不分大小写——
// 别的大小写写法同样会被 harness 读到，却绕过取值校验；会审 sol），取值只接受三个预设名
// （拼错的值会被 harness 当成未知模式，不做静默放行）。
function assertPermissionModeEnv(agent) {
  const miscased = Object.keys(agent?.env ?? {}).find(
    (name) => name !== DSH_PERMISSION_MODE_ENV && name.toUpperCase() === DSH_PERMISSION_MODE_ENV,
  );
  if (miscased !== undefined) {
    throw new Error(`deepseek-acp env key ${miscased} must be spelled exactly ${DSH_PERMISSION_MODE_ENV}`);
  }
  const permissionMode = agent?.env?.[DSH_PERMISSION_MODE_ENV];
  if (permissionMode !== undefined && !DSH_PERMISSION_MODES.includes(permissionMode)) {
    throw new Error(
      `deepseek-acp env.${DSH_PERMISSION_MODE_ENV} must be one of: ${DSH_PERMISSION_MODES.join(", ")}`,
    );
  }
}

// shell 类工具：终态时投影为 command 证据；调用到达
// 时先落一条 tool_use，让在途的命令看得见（决定 0072）。
const SHELL_TOOL_NAMES = Object.freeze(["pwsh", "powershell", "bash", "shell"]);
// 文件写类工具：tool_use + write_intent（关联成功才 file_written）。
const WRITE_TOOL_NAMES = Object.freeze(["str_replace_editor", "write", "edit", "multiedit"]);

// containment 覆盖层声明（内容与版本依据 = 仓库内
// scripts/reliability/dsh-acp/wao-contain-safe.patch.yml；操作员安装到
// ~/.wao/runtimes/dsh-acp/wao-contain.patch.yml，WAO 只校验不生成）。
// 预期形状：恰好这些 id 全部 disabled: true。
export const EXPECTED_CONTAINMENT_OVERLAY = Object.freeze(new Map([
  ["tool-subagent", true],
  ["tool-subagent-fork", true],
  ["tool-subagent-control", true],
  ["tool-workflow", true],
  ["tool-ralph", true],
  ["tool-goal", true],
  ["tool-todo", true],
  ["plan-mode", true],
  ["tool-jobs", true],
  ["jobs", true],
  ["tool-skill", true],
  ["skill", true],
  ["skill-filesystem", true],
  ["tool-web", true],
]));

// 机器本地 containment 资产落位（ADR-0031 §3.2）。
const CONTAINMENT_HOME_RELATIVE = path.join(".wao", "runtimes", "dsh-acp", "wao-contain.patch.yml");
// per-dispatch 角色合同 patch：OS temp 下本 backend 专属前缀的独占目录
// （mkdtemp 追加 6 个随机字符）。孤儿清扫只认这个前缀。
const PATCH_DIR_PREFIX = "wao-dsh-acp-";
const ROLE_PATCH_FILE = "role.patch.yml";
// 孤儿目录清扫的陈旧阈值：只清创建超过 1 小时的残留，绝不碰并发中的新派发。
const PATCH_SWEEP_STALE_MS = 60 * 60 * 1000;

const SHUTDOWN_TIMEOUT_MS = 1000;
// 第 311 批：思考分段内的无载荷活性采样节拍（与 minimax-code 的 streaming 采样同款）。
const THOUGHT_ACTIVITY_SAMPLE_INTERVAL = 32;
// 思考分段缓冲上限（256 KiB 字符量级）：超限后改为「开头 + 滚动尾窗」——保留
// 前段供取头 1000，尾窗比落盘尾 3000 多留 512 字符余量，收口时对开头与尾窗分别
// 先做精确值 + 形状脱敏、再取头 1000 / 尾 3000 并标 truncated（跨 256 KiB 边界
// 的密钥仍在尾窗里整段命中，不会被切碎漏出）。
const THOUGHT_SEGMENT_MAX_CHARS = 256 * 1024;
const THOUGHT_SEGMENT_TAIL_CHARS = THINKING_TEXT_TAIL_CHARS + 512;
const THOUGHT_SEGMENT_HEAD_CHARS = THOUGHT_SEGMENT_MAX_CHARS - THOUGHT_SEGMENT_TAIL_CHARS;

function thoughtHeadSlice(text, max) {
  if (text.length <= max) return text;
  let end = max;
  const cc = text.charCodeAt(end - 1);
  if (cc >= 0xd800 && cc <= 0xdbff) end -= 1;
  return text.slice(0, end);
}

function thoughtTailSlice(text, max) {
  if (text.length <= max) return text;
  let start = text.length - max;
  const cc = text.charCodeAt(start);
  if (cc >= 0xdc00 && cc <= 0xdfff) start += 1;
  return text.slice(start);
}
// 非 prompt 请求（initialize、建会话、恢复、设配置）的时限。dsh 空闲时约 5.5 秒应答
// initialize，几个 worker 同时跑测试时要 16–18 秒；时限要留出这段余量。
const HANDSHAKE_TIMEOUT_MS = 60000;
const STDERR_TAIL_LIMIT = 4000;
const ANOMALY_LIMIT = 64;
const BOUNDED_TEXT_LIMIT = 120;
const ERROR_TEXT_LIMIT = 500;

class EventQueue {
  constructor() {
    this.items = [];
    this.closed = false;
    this.resolveWait = null;
  }

  push(...events) {
    this.items.push(...events);
    this._wake();
  }

  close() {
    this.closed = true;
    this._wake();
  }

  drain() {
    return this.items.splice(0);
  }

  hasItems() {
    return this.items.length > 0;
  }

  _wake() {
    if (!this.resolveWait) return;
    const resolve = this.resolveWait;
    this.resolveWait = null;
    resolve();
  }
}

export { EventQueue as DeepSeekAcpEventQueue };

/**
 * 解析 containment 覆盖层文本（受控 YAML 子集：`- id: <x>` + `disabled: true` 列表）。
 * 任何超出该形状的行 → null（不可解析 → 上层拒绝派发，fail-closed）。
 * @param {string} text
 * @returns {Map<string, boolean>|null}
 */
export function parseContainmentOverlay(text) {
  const entries = new Map();
  let currentId = null;
  for (const rawLine of String(text ?? "").split(/\r?\n/)) {
    // 仅剥「行首注释」与「空白后 # 注释」；id 词内 # 不受影响（id 不匹配预期即拒绝）。
    const line = rawLine.replace(/^\s*#.*$/, "").replace(/\s#.*$/, "");
    if (!line.trim()) continue;
    const item = line.match(/^-\s*id:\s*(\S+)\s*$/);
    if (item) {
      if (currentId !== null) return null;
      currentId = item[1];
      continue;
    }
    const flag = line.match(/^\s+disabled:\s*(\S+)\s*$/);
    if (flag && currentId !== null) {
      if (flag[1] !== "true") return null;
      entries.set(currentId, true);
      currentId = null;
      continue;
    }
    return null;
  }
  if (currentId !== null) return null;
  return entries;
}

/**
 * 角色合同 patch 的结构化序列化（受控两行 YAML；标量一律经 JSON.stringify 转义，
 * 禁止把合同文本拼进结构）。JSON 双引号标量是合法 YAML。
 * @param {string} roleContract
 * @returns {string}
 */
export function serializeRoleContractPatch(roleContract) {
  // dsh 的 patch-list 合同要求**顶层 YAML 数组**（dsh-app-boot parsePatchList：
  // "must be a top-level YAML array of loader patch entries"）。早期实现输出的是
  // 顶层映射，dsh 解析即抛错 → ACP 服务端退出 → spawn 阶段 transport closed。
  return "- id: system-prompt\n  config:\n    personaPrefix: "
    + JSON.stringify(String(roleContract)) + "\n";
}

/** 从 configOptions 数组里按 id 找选项（session/new、set_config_option 响应、resume 响应同构）。 */
function findConfigOption(configOptions, id) {
  return Array.isArray(configOptions)
    ? configOptions.find((option) => option?.id === id)
    : undefined;
}

/**
 * 收集一个 select 型选项的广告 value 闭集（0046 model 值域权威）。
 * 形状依据 evidence/phase5-config-option-set.json：model 选项是分组嵌套
 * `options: [{ group, name, options: [{ value, name }] }]`，effort 选项是平面
 * `options: [{ value, name }]`——两种都收，只取 string value，绝不解析/归一：
 * 成员资格按精确字符串比对（wire 值本身就是 JSON 字符串）。
 * @param {object|undefined} option
 * @returns {Set<string>}
 */
function advertisedSelectValues(option) {
  const values = new Set();
  if (!option || !Array.isArray(option.options)) return values;
  for (const entry of option.options) {
    if (typeof entry?.value === "string") values.add(entry.value);
    if (Array.isArray(entry?.options)) {
      for (const leaf of entry.options) {
        if (typeof leaf?.value === "string") values.add(leaf.value);
      }
    }
  }
  return values;
}

// dsh 的 Windows 沙箱在工作目录上建不起来时的固定报错（决定 0073）。dsh 的
// dsh-sandbox-windows-acl 要求调用者对工作目录有完全控制（标签在 SACL，需要
// WRITE_OWNER）；目录只给了"修改"权限时，沙箱内的命令在执行之前就以这一句失败。
// 本机 19 次真实运行里 10 次出现过，此前没有任何提示。命中这句报错只说明症状
// （沙箱授权被拒），目录的所有者 / 权限是 harness 文档给出的常见原因，WAO 没有核实。
const SANDBOX_GRANT_DENIED_RE = /SetNamedSecurityInfoW failed \(Win32 5\): grantWrite\(/;
const SANDBOX_GRANT_DENIED_NOTE = "deepseek-acp: a command failed while the harness was setting up its sandbox in this workspace "
  + "(grantWrite denied), before the command could run. The harness documents the usual cause: the signed-in user "
  + "does not own the workspace directory or lacks full control of it; other sandboxed commands here are likely "
  + "to fail the same way. Lane-level fix, set once for all projects: declare the harness permission mode in the "
  + "registry entry (env DSH_PERMISSION_MODE=danger-full-access; commands then run outside the harness sandbox). "
  + "See wao manual lanes \"deepseek 车道的目录权限前提\" for this and for keeping the sandbox instead.";

// 工具结果里的全部文本：ACP 线上的真实形状是嵌套块
// （{type:"content", content:{type:"text", text}}），平铺的 {type:"text", text} 也认。
// 只供上面的报错识别用——不从工具结果文本提取退出码：从命令的标准输出里读"退出码"
// 不是证据（命令可以打印任何文字）。
function toolResultText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    if (block.type === "text" && typeof block.text === "string") parts.push(block.text);
    else if (block.type === "content" && block.content && typeof block.content === "object"
      && block.content.type === "text" && typeof block.content.text === "string") parts.push(block.content.text);
  }
  return parts.join("\n");
}

function parseRawInput(value) {
  if (value && typeof value === "object" && !Array.isArray(value)) return value;
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  return {};
}

function bounded(value) {
  return String(value ?? "missing").slice(0, BOUNDED_TEXT_LIMIT);
}

function trimTail(value) {
  const text = String(value);
  return text.length <= STDERR_TAIL_LIMIT ? text : text.slice(-STDERR_TAIL_LIMIT);
}

/**
 * DeepSeek ACP backend（`dsh --profile acp --patch <containment> --patch <role-contract>`）。
 *
 * 一个 WAO run 拥有一个 DSH 进程与一个 ACP session。DSH 拥单次模型/tool loop；
 * WAO 继续独占编排、transcript、worktree、stop、verification 与 delivery。
 * `session/prompt` 的响应只在整轮结束时到达——spawn 在握手（initialize →
 * session/new → 写出 prompt 请求）后即返回 handle，过程中事实经
 * `session/update` 通知流式投影。
 */
export class DeepSeekAcpBackend {
  supportsRoleContract = true;
  // ADR-0031 §3.6 关联面已落地（2026-09-21，真实恢复证据 phase6-*.json）：true。
  // resume 轮 = session/resume（绝不回退 session/new）；关联/寻址失败一律 fail-closed
  // 拒绝（preflight 与 spawn 双拒绝点）。翻转条件与证据边界见 ADR-0031 §3.6/§7.3。
  supportsSessionReuse = true;
  supportsInFlightCorrection = false;
  replayByRespawn = false;
  // ACP 面没有用量（PromptResponse 不带、usage_update 只是上下文占用）；本轮用量读自 dsh
  // 自己的会话文件（dshSessionUsage.js），读不到就没有 metrics 事实。
  reportsTokenUsage = true;
  usageScope = "run";
  inputIncludesCacheRead = false;
  // dsh 会话文件的 usage 只有 input/output/cacheRead/cacheWrite 计数，没有可核实的
  // reasoning 字段——output 是否已含思考按 "unknown"（不猜）。
  outputIncludesReasoning = "unknown";
  // ADR-0032 §8 批次（2026-09-21）：WAO 今天无法经本 backend 产出命令退出码证据——
  // 语义 = "WAO 能否产出证据"，非"上游协议有无该信息"。静态核查（零 token，
  // evidence/phase7-exit-code-wire.json）：dsh-acp 0.1.5-rc.2 的 tool_call_update
  // 只携带 {toolCallId, status, content}（不填协议自带的 rawOutput 自由字段）；
  // 退出码只以自由文本标记 `[exit code: N]` 出现且仅在非零退出时（干净退出 0 无痕）；
  // 本文件 handleToolCallUpdate 现不从 update.content 文本解析退出码（TD-272 删除
  // extractExitCode：线上工具结果是嵌套块，平铺文本解析从不生效；命令 stdout 里的
  // "退出码"也不是证据）。
  // 翻转条件 = 上游在 tool_call_update 提供可结构化解析的退出码字段（或 WAO 接线
  // 该通道并有实测证据）。声明 false ⇒ strict/scorecard 的 commandsPassed 类检查
  // 记 not-applicable + 原因（不置绿、不算失败）——是否允许缺该轴的 harness 拿
  // conditional 属 Owner 决策，不在声明语义内。
  reportsCommandExitCode = false;

  // 决定 0086：显式声明无 OS 写沙箱（本类不继承 ProcessBackend 基类的默认
  // false）——无沙箱参数面，越界写拦截按 0084（上报侦测，非阻止）。
  enforcesWriteSandbox = false;

  // 额度读取（可选能力，非认证轴；契约见 factory 的 quotaReaderFor）。
  quotaSource = QUOTA_SOURCE;

  // 看板的订阅品牌（闭集在 application/quotaBoard.js）。
  brandOf(agent) {
    return quotaBrandOfSource(agent?.model?.providerID);
  }

  constructor({ spawnFn = spawn, containmentPatchPath, platform, requestPollIntervalMs = 30_000, dshOpenFn = null } = {}) {
    this._spawnFn = spawnFn;
    this._containmentPatchPathOverride = containmentPatchPath;
    // platform 注入缝（测试用）：缺省 process.platform。compileInvocation 的
    // win32 .cmd/.bat 包裹行为因此可在任意宿主上被确定性钉住。
    this._platform = platform ?? process.platform;
    // 第 312 批：回合进行中增量读 dsh 会话文件的节拍（默认 30s；测试可注入短间隔）。
    this._requestPollIntervalMs = Number.isFinite(requestPollIntervalMs) && requestPollIntervalMs > 0
      ? requestPollIntervalMs
      : 0;
    // 测试注入缝：dsh 会话文件读取器的 open（缺省 node:fs/promises.open）。
    this._dshOpenFn = typeof dshOpenFn === "function" ? dshOpenFn : null;
  }

  _containmentPatchPath() {
    return this._containmentPatchPathOverride
      ?? path.join(os.homedir(), CONTAINMENT_HOME_RELATIVE);
  }

  validateAgentPolicy(agent) {
    assertPermissionModeEnv(agent);
    // model 块（0046 §3/§5 第④步起接线）：ACP 的 model 选项 value 是
    // provider/model 二元组（JSON.stringify([providerID, id])，provider 段实测
    // "deepseek-official"——原样透传，不做任何缩写/映射转换）——只接受
    // { id, providerID } 双字段形状（两者都必填非空字符串；裸 id 无法表达，
    // 固定文案拒绝，不猜 provider）。其他子字段（variant/contextWindow 等）
    // wire 上不可表达——拒绝，不静默忽略（repo 纪律：配了不能表达的值必须硬拒）。
    // 值域不在这层校验：合法性对每会话 session/new 时刻的广告快照做（见 spawn）。
    // 空值（null/undefined）视同未配置，不拒。
    if (agent?.model !== undefined && agent?.model !== null) {
      const model = agent.model;
      const isObject = typeof model === "object" && model !== null && !Array.isArray(model);
      const hasId = isObject && typeof model.id === "string" && model.id.length > 0;
      const hasProviderID = isObject
        && typeof model.providerID === "string" && model.providerID.length > 0;
      if (!hasId || !hasProviderID) {
        throw new Error(
          "deepseek-acp model policy requires both model.id and model.providerID as non-empty strings — the ACP model config option takes a provider/model pair (JSON-stringified [provider, model]), so a bare model.id cannot be expressed; refusing instead of silently ignoring",
        );
      }
      const hasExtraSubfield = Object.keys(model)
        .some((key) => key !== "id" && key !== "providerID");
      if (hasExtraSubfield) {
        throw new Error(
          "deepseek-acp model policy only accepts { id, providerID } — other model subfields cannot be expressed on the ACP wire; refusing instead of silently ignoring",
        );
      }
    }
    // reasoning.effort（Phase 5 后语义）：session/set_config_option 已被实测证明
    // 可设置（evidence/phase5-*.json）——只放行已验证可设置的值域交集
    // （SETTABLE_REASONING_EFFORTS = low/high/max），其余固定文案拒绝（不回显
    // 请求值——坏值可能带注入载荷）。空值（null/undefined）视同未配置，不拒。
    const effort = agent?.reasoning?.effort;
    if (effort !== undefined && effort !== null && !SETTABLE_REASONING_EFFORTS.includes(effort)) {
      throw new Error(
        "deepseek-acp reasoning.effort must be one of the accepted intersection values ("
        + SETTABLE_REASONING_EFFORTS.join(", ")
        + "; low/max are set-confirmed on the real ACP wire by Phase 5, high is the advertised session/new default and is enforced by the spawn-time response check)"
        + " — the ACP session advertises off/low/high/max and WAO's registry enum is minimal/low/medium/high/xhigh/max, so only the intersection is accepted; no value mapping is invented",
      );
    }
  }

  async quotaContext(agent, opts = {}) {
    return httpQuotaContext(agent, agent.model?.providerID, agent.credentialEnv, opts);
  }

  async readQuota(_agent, opts) {
    return readHttpQuota(opts);
  }

  /**
   * 派发前校验（containment 资产 detect + resume fail-closed + argv 预算）。
   * runManager 在 transcript/worktree/spawn 之前调用；spawn 内部再跑一遍做权威防线。
   */
  async preflightInvocation(agent, task = {}) {
    const containmentPath = this._containmentPatchPath();
    let text;
    try {
      text = await readFile(containmentPath, "utf8");
    } catch {
      throw new Error(
        "deepseek-acp containment overlay is not readable: " + containmentPath
        + " — install it per docs/certification-runbook.md (operator-installed; WAO detects but never generates or upgrades it)",
      );
    }
    const parsed = parseContainmentOverlay(text);
    const matches = parsed !== null
      && parsed.size === EXPECTED_CONTAINMENT_OVERLAY.size
      && [...EXPECTED_CONTAINMENT_OVERLAY.keys()].every((id) => parsed.get(id) === true);
    if (!matches) {
      throw new Error(
        "deepseek-acp containment overlay at " + containmentPath
        + " does not match the declared overlay (expected " + EXPECTED_CONTAINMENT_OVERLAY.size
        + " disabled plugin ids per scripts/reliability/dsh-acp/wao-contain-safe.patch.yml)",
      );
    }
    // resume 轮 fail-closed（ADR-0031 §3.6，双拒绝点之一）：关联面 = resume 信封携带
    // 前任 WAO runId，spawn 权威（runManager.start）经 transcript SSOT 绑定读取器
    // （sessionReuse.resolvePriorProviderSessionId）取回 provider session id，以
    // in-process task 字段 priorProviderSessionId 送达本 backend（绝不进 argv——
    // argv 只见 runId）。此处要求 resume 轮必须携带非空字符串 provider session id，
    // 否则固定文案拒绝——绝不静默开新会话（否则静默丢上下文）。
    if (task?.sessionReuse?.turn === "resume"
      && (typeof task?.priorProviderSessionId !== "string" || task.priorProviderSessionId.length === 0)) {
      throw new Error(
        "deepseek-acp cannot resume the provider session: no transcript-recovered prior provider session id reached the backend — refusing instead of silently starting a fresh session",
      );
    }
    return this._compileInvocation(agent, this._representativeRolePatchPath(Boolean(task.roleContract)));
  }

  async spawn(agent, task) {
    // 会审（kimi）：runManager 只在车道带结构化策略（model / reasoning）时才调
    // validateAgentPolicy——没有这些块的车道会带着拼错的模式直达 harness。启动前无条件再查一次。
    assertPermissionModeEnv(agent);
    // preflight：containment detect + resume fail-closed + argv 预算预检
    // （representative role patch 路径，transcript/worktree 之前）。
    await this.preflightInvocation(agent, task);
    const agentEnv = agent.env ?? {};
    const forbiddenAgentEnv = Object.keys(agentEnv).find(isSecretEnvName);
    if (forbiddenAgentEnv) {
      throw new Error("secret-like agent.env key is not allowed: " + forbiddenAgentEnv);
    }

    const resolvedCredentials = task.resolvedCredentials ?? {};
    const inheritedNames = inheritedEnvNames(agent);
    const childEnv = buildChildEnv(inheritedNames, agentEnv, {
      WAO_TARGET_CWD: agent.cwd,
      // 0047 L1：worker 血统标记（同 processBackend——语义见彼处注释）。
      WAO_IN_WORKER: "1",
    }, resolvedCredentials);
    const redactor = createSecretRedactor(
      { ...process.env, ...resolvedCredentials },
      inheritedNames,
    );

    // 上游报错原文：先脱敏再截断（反过来会把跨截断点的密钥切成认不出来的前半截）。
    const errorText = (value) => redactSecretShapes(redactor.redactString(String(value ?? "missing"))).slice(0, ERROR_TEXT_LIMIT);

    // per-dispatch 角色合同 patch：OS temp 下独占目录；启动时 best-effort 清扫孤儿。
    await this._sweepOrphanPatchDirs();
    const anomalies = [];
    const recordAnomaly = (note) => {
      if (anomalies.length >= ANOMALY_LIMIT) return;
      anomalies.push({ note });
    };
    let patchDir = null;
    let rolePatchPath = null;
    if (typeof task.roleContract === "string" && task.roleContract.length > 0) {
      patchDir = await mkdtemp(path.join(os.tmpdir(), PATCH_DIR_PREFIX));
      rolePatchPath = path.join(patchDir, ROLE_PATCH_FILE);
      await writeFile(rolePatchPath, serializeRoleContractPatch(task.roleContract), "utf8");
    }

    // 附加参数（--profile acp / --patch …）必须在 compile 之前进入 builtArgs，
    // spawn 使用 compileInvocation 的**产物**（compiled.args）——win32 + .cmd/.bat
    // 时产物是 `ComSpec /d /s /c <cmdLine>`（verbatim）。绕过产物直接喂 builtArgs
    // 会得到 `cmd.exe --profile acp …` 死链（审计阻塞项 1，上一轮假绿根因）；
    // 同款 `compiled.args` 纪律。
    const compiled = await this._compileInvocation(agent, rolePatchPath);
    const child = this._spawnFn(compiled.binary, compiled.args, {
      cwd: agent.cwd,
      env: childEnv,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      windowsVerbatimArguments: compiled.windowsVerbatimArguments,
    });
    const spawned = new Promise((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", reject);
    });

    // 子进程先退出后，后续 stdin 写的回调收到 EPIPE 的同时，管道还会发出 'error'
    // 事件——没有监听就是未捕获异常，整个 runner 无声退出（2026-11-07 现场同族：
    // EPIPE 先于 close 到达）。写失败本身已由各写点的回调拒掉在途请求/记异常
    //（session/close 由 _shutdown 的 catch 收口），这个监听只负责让本进程不崩，
    // 不另造失败路径（processBackend promptOnStdin 分支同款）。
    child.stdin?.on("error", () => {});

    const queue = new EventQueue();
    const pending = new Map();
    const toolCalls = new Map();
    const pendingWrites = new Map();
    const pendingCommands = new Map();
    const terminalToolCalls = new Set();
    let sandboxGrantDeniedNoted = false;
    let acpSessionId = null;
    let nextRequestId = 1;
    let terminalQueued = false;
    let turnEnded = false;
    let stderrTail = "";
    let cleanupStarted = false;
    // 第 312 批：回合进行中的会话文件增量轮询清理函数（绑定后赋值）。
    let stopUsageRequestPolling = () => {};

    const cleanup = async () => {
      if (cleanupStarted) return;
      cleanupStarted = true;
      if (patchDir) await rm(patchDir, { recursive: true, force: true }).catch(() => {});
    };

    // 发言分段缓冲（docs/02-architecture.md §2.2）：agent_message_chunk 是传输层的
    // 流式分片，连续分片累积成一段逻辑发言，整段发一个 assistant message 事件——
    // 落盘前的脱敏（Run 调 handle.redact）因此能整段命中切在两片之间的密钥。事件本身
    // 不在这里脱敏：隔离判定要用原始路径与 toolCallId。
    // 分段边界 = 工具调用（tool_call / tool_call_update）或回合结束（flushSegment
    // 在 metrics / done 之前调用）；agent_thought_chunk 与 usage_update 不切断发言
    // （思考与计量不是发言边界）。纯空白段丢弃（trim 后非空才发——与 kimi/zcode
    // 同一 N1 口径：最后一条非空 assistant message 才是回答，纯空白尾段绝不能成为
    // "回答"）。活性核查（第 130 批）：本 backend 无停滞/活性门（无 stallTracker、
    // 轮生命周期由 waitTimeout/abort 治理），控制面按事件新鲜度只产 advisory
    // （runQuietAdvisory，决定 0067/0068/0069）。发言缓冲期本身不补流式活性事件；
    // 第 311 批起思考段内有自己的有界 streaming 采样（见下）。
    let segmentText = "";
    const flushSegment = () => {
      if (segmentText.trim().length === 0) {
        segmentText = "";
        return;
      }
      const text = segmentText;
      segmentText = "";
      queue.push(messageEvent("assistant", [{ type: "text", text }]));
    };
    // 第 311 批：思考分段缓冲（与发言分段同一纪律）。agent_thought_chunk 是流式分片，
    // 连续分片累积成一段，在工具调用、助手正文开始、回合结束处整段落一条带正文的
    // thinking 事件（精确值 → 形状脱敏 → 截断；分段脱敏让跨片密钥整段命中）。段内
    // 保留有界无载荷活性采样（第一条与每 32 条一条 streaming），思考期不会被当成没有
    // 体征。纯空白段丢弃（不伪造"思考过"）。
    let thoughtHead = "";
    let thoughtTail = "";
    let thoughtSegmentLength = 0;
    let thoughtSegmentOverflow = false;
    let thoughtChunkCount = 0;
    const appendThoughtText = (text) => {
      if (typeof text !== "string" || text.length === 0) return;
      if (!thoughtSegmentOverflow) {
        if (thoughtSegmentLength + text.length <= THOUGHT_SEGMENT_MAX_CHARS) {
          thoughtHead += text;
          thoughtSegmentLength += text.length;
          return;
        }
        thoughtSegmentOverflow = true;
        const combined = thoughtHead + text;
        thoughtHead = combined.slice(0, THOUGHT_SEGMENT_HEAD_CHARS);
        thoughtTail = combined.slice(-THOUGHT_SEGMENT_TAIL_CHARS);
        thoughtSegmentLength = combined.length;
        return;
      }
      thoughtSegmentLength += text.length;
      const nextTail = thoughtTail + text;
      thoughtTail = nextTail.length <= THOUGHT_SEGMENT_TAIL_CHARS
        ? nextTail
        : nextTail.slice(-THOUGHT_SEGMENT_TAIL_CHARS);
    };
    const flushThought = () => {
      const overflow = thoughtSegmentOverflow;
      const headText = thoughtHead;
      const tailText = thoughtTail;
      thoughtHead = "";
      thoughtTail = "";
      thoughtSegmentLength = 0;
      thoughtSegmentOverflow = false;
      thoughtChunkCount = 0;
      if (!overflow) {
        if (headText.trim().length === 0) return;
        const bounded = boundThinkingText(headText, redactor);
        queue.push(thinkingEvent(bounded ?? {}, redactor));
        return;
      }
      if ((headText + tailText).trim().length === 0) return;
      if (!redactor || typeof redactor.redactString !== "function") {
        // 缺精确值脱敏器：fail-closed，只发无正文心跳。
        queue.push(thinkingEvent({}, null));
        return;
      }
      const redact = (text) => redactSecretShapes(redactor.redactString(text));
      const safeHead = redact(headText);
      const safeTail = redact(tailText);
      const head = thoughtHeadSlice(safeHead, THINKING_TEXT_HEAD_CHARS);
      const tail = thoughtTailSlice(safeTail, THINKING_TEXT_TAIL_CHARS);
      queue.push(thinkingEvent(
        { text: `${head}${THINKING_TRUNCATION_MARKER}${tail}`, truncated: true },
        redactor,
      ));
    };
    const sampleThoughtActivity = () => {
      thoughtChunkCount += 1;
      if (thoughtChunkCount === 1 || thoughtChunkCount % THOUGHT_ACTIVITY_SAMPLE_INTERVAL === 0) {
        queue.push(runtimeActivityEvent("streaming"));
      }
    };

    const request = (method, params, timeoutMs = HANDSHAKE_TIMEOUT_MS) => new Promise((resolve, reject) => {
      const id = nextRequestId++;
      let timer = null;
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error("deepseek-acp " + method + " timed out"));
        }, timeoutMs);
      }
      pending.set(id, {
        resolve: (value) => {
          if (timer) clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          if (timer) clearTimeout(timer);
          reject(error);
        },
      });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n", (error) => {
        if (!error) return;
        const waiter = pending.get(id);
        pending.delete(id);
        waiter?.reject(error);
      });
    });

    const queueTerminal = (event) => {
      if (terminalQueued) return;
      terminalQueued = true;
      stopUsageRequestPolling();
      // 回合结束（含失败/未知形状的提前终态）：缓冲里的尾段思考与发言先于终态事件发出。
      flushThought();
      flushSegment();
      queue.push(event);
      void this._shutdown(child, request, acpSessionId).finally(cleanup);
    };

    const doneFromStopReason = (stopReason) => {
      if (stopReason === "end_turn") return doneEvent("completed");
      if (stopReason === "cancelled") {
        return doneEvent("failed", "deepseek-acp turn was cancelled before completion");
      }
      if (stopReason === "refusal" || stopReason === "max_tokens" || stopReason === "max_turn_requests") {
        return doneEvent("failed", "deepseek-acp turn failed: " + stopReason);
      }
      return doneEvent("failed", "deepseek-acp returned an unrecognized stopReason: " + bounded(stopReason));
    };

    const handleSessionUpdate = (update) => {
      if (terminalQueued) return;
      const type = update?.sessionUpdate;
      if (type === "user_message_chunk") return; // 我方 prompt 回显：已知，不投影
      if (type === "agent_message_chunk") {
        const text = update?.content?.text;
        if (typeof text === "string" && text.length > 0) {
          // 助手正文开始：先收口当前思考段。
          flushThought();
          segmentText += text;
        }
        return;
      }
      if (type === "agent_thought_chunk") {
        appendThoughtText(update?.content?.text);
        sampleThoughtActivity();
        return;
      }
      if (type === "tool_call") {
        flushThought();
        flushSegment();
        handleToolCall(update);
        return;
      }
      if (type === "tool_call_update") {
        flushThought();
        flushSegment();
        handleToolCallUpdate(update);
        return;
      }
      if (type === "usage_update") {
        // 上下文占用量（used/size）观察：绝不折算成 metrics 的 input（§3.4 去重规则）。
        return;
      }
      // 未知 sessionUpdate 类型 → fail-closed：不投影、不吞掉。
      queueTerminal(doneEvent("failed", "deepseek-acp emitted an unknown session update type: " + bounded(type)));
    };

    const handleToolCall = (update) => {
      if (terminalQueued) return;
      const toolCallId = typeof update.toolCallId === "string" && update.toolCallId.length > 0
        ? update.toolCallId
        : null;
      const tool = typeof update.title === "string" && update.title.length > 0
        ? update.title
        : "unknown";
      // 越界 tripwire（检测，非阻止）：deny-list 工具名即终态失败。
      if (DENIED_ORCHESTRATION_TOOLS.includes(tool)) {
        queueTerminal(doneEvent("failed", "deepseek-acp attempted a denied orchestration tool: " + bounded(tool)));
        return;
      }
      const input = parseRawInput(update.rawInput);
      // 缺失/空 toolCallId → 关联不可靠（docs/02-architecture.md §2.2 不可靠关联态）：
      // 绝不 write_intent / file_written（旧实现降级为字面量 "unknown" 再以 TRACKED
      // 关联，是可伪造 file_written 的面——审计阻塞项 2）；证据降级为 tool_use，
      // anomalies 留痕。不注册任何 pending 关联表。
      if (toolCallId === null) {
        recordAnomaly("tool_call without toolCallId; write correlation unreliable — no write_intent/file_written, tool_use evidence only (tool=" + bounded(tool) + ")");
        queue.push(toolUseEvent(tool, input));
        return;
      }
      // 重复 toolCallId → 拒绝覆盖待确认路径（toolCalls/pendingCommands/pendingWrites
      // 均保持首个，绝不静默改写关联面——否则后到的 file_path 可借同一 id 伪造
      // file_written）；留痕；证据仍投影 tool_use（wire 事实）。
      if (toolCalls.has(toolCallId)) {
        recordAnomaly("duplicate tool_call toolCallId refused overwrite; first correlation kept (toolCallId=" + toolCallId + ", tool=" + bounded(tool) + ")");
        queue.push(toolUseEvent(tool, input));
        return;
      }
      toolCalls.set(toolCallId, { tool });
      const key = tool.toLowerCase();
      if (SHELL_TOOL_NAMES.includes(key) && typeof input.command === "string" && input.command.length > 0) {
        // shell 类 → command 证据；退出码一律不带（TD-272：工具结果文本不是退出码证据）。
        pendingCommands.set(toolCallId, input.command);
        // 决定 0072：调用到达即落一条 tool_use——命令还在跑时 Lead 就看得到它跑的是
        // 什么（此前要等终态更新才落 command，长命令期间转录里没有它）。command
        // 证据仍在终态落，命令条数不变。
        queue.push(toolUseEvent(tool, input));
        return;
      }
      const events = [toolUseEvent(tool, input)];
      if (WRITE_TOOL_NAMES.includes(key)) {
        const filePath = input.file_path ?? input.path ?? input.filePath;
        if (typeof filePath === "string" && filePath.length > 0) {
          pendingWrites.set(toolCallId, filePath);
          // write_intent 先于 tool_use：拦截门判出越界即停止消费，被拒的路径不会
          // 经这条 tool_use 证据落进 transcript（与其余后端一致）。
          events.unshift(writeIntentEvent(filePath, toolCallId, WRITE_INTENT_CORRELATION_STATUS.TRACKED));
        }
      }
      queue.push(...events);
    };

    const handleToolCallUpdate = (update) => {
      if (terminalQueued) return;
      const toolCallId = typeof update.toolCallId === "string" && update.toolCallId.length > 0
        ? update.toolCallId
        : null;
      const status = update?.status;
      if (status === "pending" || status === "in_progress") return; // 绝不当作成功
      if (status !== "completed" && status !== "failed") {
        queueTerminal(doneEvent("failed", "deepseek-acp tool_call_update carried an unknown status: " + bounded(status)));
        return;
      }
      // 缺失/空 toolCallId：无法关联到任何 tool_call —— 绝不投影 tool_result /
      // file_written（不可靠关联态，审计阻塞项 2），留痕。
      if (toolCallId === null) {
        recordAnomaly("terminal tool_call_update without toolCallId ignored; no tool_result/file_written projected (status=" + status + ")");
        return;
      }
      // 重复/乱序终态：首个到达的终态为准，后续同 toolCallId 终态忽略并留痕。
      if (terminalToolCalls.has(toolCallId)) {
        recordAnomaly("duplicate terminal tool_call_update ignored (toolCallId=" + toolCallId + ", status=" + status + ")");
        return;
      }
      terminalToolCalls.add(toolCallId);
      const known = toolCalls.get(toolCallId);
      if (!known) {
        recordAnomaly("terminal tool_call_update without a prior tool_call (toolCallId=" + toolCallId + ")");
      }
      const isError = status === "failed";
      const output = Array.isArray(update.content) ? update.content : update.content ?? null;
      const events = [];
      const command = pendingCommands.get(toolCallId);
      if (command !== undefined) {
        pendingCommands.delete(toolCallId);
        events.push(commandEvent(command, undefined, { toolCallId }));
      }
      // tool_result 以 toolCallId 为关联键（与其它后端同一约定）：失败的写调用不发
      // file_written，控制面靠这条结果关闭同一调用的写意图。
      events.push(toolResultEvent(toolCallId, output, isError));
      const pendingPath = pendingWrites.get(toolCallId);
      if (pendingPath !== undefined) {
        pendingWrites.delete(toolCallId);
        // 关联成功才发 file_written；failed 绝不发。
        if (!isError) events.push(fileWrittenEvent(pendingPath, { toolCallId }));
      }
      // 决定 0073：沙箱在工作目录上建不起来——每次启动后端进程提示一次（同一个运行
      // 被恢复重启时会再提示一次），把症状、常见原因和修法写给 Lead（system 消息
      // 不是 usable effect，不进证据链）。
      if (isError && !sandboxGrantDeniedNoted && SANDBOX_GRANT_DENIED_RE.test(toolResultText(output))) {
        sandboxGrantDeniedNoted = true;
        recordAnomaly("harness command sandbox could not be set up in the workspace (directory permissions; grantWrite denied)");
        events.push(messageEvent("system", [{ type: "text", text: SANDBOX_GRANT_DENIED_NOTE }]));
      }
      queue.push(...events);
    };

    // session/request_permission 应答（ADR-0031 §3.5 + 审计阻塞项 3）：
    // 必须应答且留审计痕，且受**会话与终态**约束——非本次绑定 sessionId、或终态
    // 已排队 → 绝不 allow，按 cancelled 应答（拒绝处理）并留痕。
    const answerPermissionRequest = (params) => {
      const options = Array.isArray(params?.options) ? params.options : [];
      const allow = options.find((option) => option?.kind === "allow_once" || option?.kind === "allow_always");
      if (allow && typeof allow.optionId === "string") {
        return { outcome: { outcome: "selected", optionId: allow.optionId } };
      }
      // 仅 reject 类 / 未知 kind：选中 reject；无可选项或无 reject 可选 → cancelled。
      // 绝不授予。
      const reject = options.find((option) =>
        typeof option?.kind === "string" && option.kind.startsWith("reject")
        && typeof option.optionId === "string");
      if (reject) return { outcome: { outcome: "selected", optionId: reject.optionId } };
      return { outcome: { outcome: "cancelled" } };
    };

    const auditPermissionAnswer = (params, decision, refusal) => {
      const options = Array.isArray(params?.options) ? params.options : [];
      const summary = {
        request: "session/request_permission",
        optionKinds: options.map((option) => (typeof option?.kind === "string" ? option.kind : null)),
        answered: decision.outcome.outcome === "selected"
          ? decision.outcome.optionId
          : decision.outcome.outcome,
      };
      if (refusal) summary.refused = refusal;
      const text = ("deepseek-acp permission answered: " + JSON.stringify(summary)).slice(0, 500);
      // system 消息进 transcript 供审计，但不是 usable effect（runEventIsUsableEffect
      // 只认 assistant 文本），不污染证据链。
      queue.push(messageEvent("system", [{ type: "text", text }]));
    };

    const handleServerRequest = (frame) => {
      if (frame.method === "session/request_permission") {
        const params = frame.params ?? {};
        // 会话绑定 + 终态约束：未绑定（含 session/new 前到达）或终态已排队 →
        // cancelled，绝不 allow（阻塞项 3：否则异 session / 死会话可借权限面越权）。
        const sessionBound = acpSessionId !== null && params.sessionId === acpSessionId;
        const refusal = !sessionBound
          ? "session_not_bound"
          : (terminalQueued ? "terminal_queued" : null);
        const decision = refusal
          ? { outcome: { outcome: "cancelled" } }
          : answerPermissionRequest(params);
        if (refusal) {
          recordAnomaly("session/request_permission refused (" + refusal + "); answered cancelled, never allow");
        }
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: decision }) + "\n", (error) => {
          if (!error) return;
          recordAnomaly("session/request_permission response write failed: " + bounded(error?.message));
        });
        auditPermissionAnswer(params, decision, refusal);
        return;
      }
      child.stdin.write(JSON.stringify({
        jsonrpc: "2.0",
        id: frame.id,
        error: { code: -32601, message: "deepseek-acp client does not support " + bounded(frame.method) },
      }) + "\n", () => {});
    };

    const processFrame = (frame) => {
      if (frame && typeof frame === "object" && Object.prototype.hasOwnProperty.call(frame, "id")) {
        if (typeof frame.method === "string") {
          handleServerRequest(frame); // 服务端→客户端请求（method + id）
          return;
        }
        const waiter = pending.get(frame.id);
        if (!waiter) return;
        pending.delete(frame.id);
        if (frame.error) {
          // dsh 的 message 常只有 "Internal error"，真正的原因在 data.details。
          const details = frame.error.data?.details;
          waiter.reject(new Error(errorText("deepseek-acp JSON-RPC error " + (frame.error.code ?? "unknown")
            + (frame.error.message ? ": " + frame.error.message : "")
            + (typeof details === "string" && details.trim() ? ` (${details})` : ""))));
        } else {
          waiter.resolve(frame.result);
        }
        return;
      }
      if (frame && typeof frame === "object" && typeof frame.method === "string") {
        if (frame.method !== "session/update") return; // 其余通知：不涉及本轮事实
        // 未绑定 sessionId（不匹配本轮 session）→ 丢弃，绝不投影为本 run 事实。
        // 回合结束后到达的更新同样丢弃：最后一条发言必须是回答。
        if (turnEnded || acpSessionId === null || frame.params?.sessionId !== acpSessionId) return;
        handleSessionUpdate(frame.params?.update);
        return;
      }
      // 合法 JSON 但非帧形状：忽略（malformed JSON 在行解析处 fail-closed）。
    };

    const lines = readline.createInterface({ input: child.stdout });
    lines.on("line", (line) => {
      try {
        processFrame(JSON.parse(line));
      } catch {
        queueTerminal(doneEvent("failed", "deepseek-acp emitted malformed JSON-RPC"));
      }
    });
    child.stderr.on("data", (chunk) => {
      stderrTail = trimTail(redactSecretShapes(redactor.redactString(stderrTail + chunk.toString("utf8"))));
    });
    child.on("close", (code, signal) => {
      // 诊断：握手期失败原先只报一句 "transport closed"，丢掉子进程的退出事实与 stderr——
      // 真实派发失败 run_202609201027165640owp8p（phase=spawn）因此无法定位根因。
      // 这里把退出码/signal 与脱敏后的 stderr 尾部一并带上（pending reject 与 done 事件都要带）。
      const exitFact = "exit code: " + (code === null ? "null" : code)
        + (signal ? ", signal: " + signal : "");
      const stderrFact = stderrTail ? "; stderr: " + stderrTail : "";
      for (const waiter of pending.values()) {
        waiter.reject(new Error("deepseek-acp transport closed (" + exitFact + ")" + stderrFact));
      }
      pending.clear();
      if (!terminalQueued) {
        // 传输先断：缓冲里的尾段思考与发言仍先于失败终态发出（终态前最后说过的话是事实）。
        flushThought();
        flushSegment();
        queue.push(doneEvent(
          "failed",
          "deepseek-acp transport closed before completion; " + exitFact + stderrFact,
        ));
        terminalQueued = true;
      }
      queue.close();
      void cleanup();
    });

    try {
      await spawned;
      const initialized = await request("initialize", {
        protocolVersion: ACP_PROTOCOL_VERSION,
        clientCapabilities: {},
        clientInfo: { name: "wao-backend", version: "1" },
      });
      const agentName = initialized?.agentInfo?.name
        ?? initialized?.agentCapabilities?.agentInfo?.name;
      if (agentName !== ACP_RUNTIME_NAME) {
        throw new Error("deepseek-acp runtime identity mismatch");
      }
      queue.push(runtimeActivityEvent("initialized"));
      // 决定 0074：车道声明了权限模式 → 把本次启动用的模式写进转录（Lead 在
      // run_activity 里看得到这次运行有没有 harness 沙箱；full-access 下不再有
      // "permission answered"记录可循）。
      if (typeof agentEnv[DSH_PERMISSION_MODE_ENV] === "string") {
        queue.push(messageEvent("system", [{
          type: "text",
          text: `deepseek-acp harness permission mode: ${agentEnv[DSH_PERMISSION_MODE_ENV]} (declared by the lane: env ${DSH_PERMISSION_MODE_ENV})`,
        }]));
      }
      // §3.6 会话建立（两分支，绝不互为回退）：
      //   - resume 轮：session/resume {sessionId, cwd, mcpServers: []}（wire 形状取自
      //     evidence/phase2-resume.json）。上游拒绝（会话已消失、canonical workspace
      //     不符等）→ request() reject → 整轮 spawn 失败——**绝不回退 session/new**
      //     （R3：静默新会话 = 静默丢上下文）。provider session id 来自 spawn 权威的
      //     transcript 绑定读取（task.priorProviderSessionId，绝不进 argv）；resume
      //     响应在 evidence 中不回显 sessionId——若某版本回显且与请求不符，拒绝，
      //     绝不采纳未关联会话。
      //   - first 轮/普通派发：session/new（既有行为，byte-compatible）。
      const resumeRouting = task?.sessionReuse?.turn === "resume" ? task.sessionReuse : null;
      let resumedConfigOptions = null;
      let newSessionConfigOptions = null;
      if (resumeRouting) {
        const priorSessionId = task.priorProviderSessionId;
        if (typeof priorSessionId !== "string" || priorSessionId.length === 0) {
          throw new Error(
            "deepseek-acp cannot resume the provider session: no transcript-recovered prior provider session id reached the backend — refusing instead of silently starting a fresh session",
          );
        }
        const resumed = await request("session/resume", {
          sessionId: priorSessionId,
          cwd: agent.cwd,
          mcpServers: [],
        });
        if (typeof resumed?.sessionId === "string" && resumed.sessionId.length > 0
          && resumed.sessionId !== priorSessionId) {
          throw new Error(
            "deepseek-acp session/resume returned a different sessionId than requested — refusing instead of adopting an unassociated session",
          );
        }
        acpSessionId = priorSessionId;
        resumedConfigOptions = Array.isArray(resumed?.configOptions) ? resumed.configOptions : null;
        // 会话内转录事实（system message 不是 usable effect，不污染证据链）：
        // 证明本轮走的是 resume 而非新会话。
        queue.push(messageEvent("system", [{
          type: "text",
          text: "deepseek-acp provider session resumed via session/resume (prior provider session recovered from the transcript SSOT through the resume routing; a resume turn never starts a fresh session)",
        }]));
      } else {
        const created = await request("session/new", {
          cwd: agent.cwd,
          mcpServers: [],
        });
        if (typeof created?.sessionId !== "string" || created.sessionId.length === 0) {
          throw new Error("deepseek-acp returned no sessionId");
        }
        acpSessionId = created.sessionId;
        // 0046 model 值域权威：session/new 时刻的广告快照（漂移前的完整闭集）。
        newSessionConfigOptions = Array.isArray(created?.configOptions)
          ? created.configOptions
          : null;
      }
      // model 下发（0046 §3/§5 第④步；wire 事实 = evidence/phase5-config-option-set.json）：
      // 值形状 = JSON.stringify([providerID, id])，provider 段原样透传（实测
      // "deepseek-official"，无任何缩写/映射转换、无 id 白名单）。**顺序纪律：先
      // model、后 effort**——设 model 会把 reasoning_effort 重置回 high（同证据文件
      // setModel 响应，即使前序已设 max），effort 必须在其后重放。**fail-closed**：
      // 值域只对 session/new 时刻的广告快照做精确字符串成员校验（漂移事实：切走后
      // 原值从广告列表消失——"设置后再查"的列表不是值域权威）；请求失败 / 快照
      // 不含目标值 / 响应未确认请求值 → 拒绝派发，不静默回退、不静默继续。
      // §3.6 resume 轮：**不发 set**（与 effort 同款——resumed 会话上的 set 无
      // 实证），改用 resume 响应 configOptions 只读核对原 model——不符即拒
      // （不静默切换模型）。拒绝文案固定、不回显请求值（坏值可能带注入载荷）；
      // 成功后的 system 转录事实回显的是已通过快照成员校验的 server 端字符串。
      const modelPolicy = agent?.model;
      let modelWire = null;
      if (modelPolicy !== undefined && modelPolicy !== null) {
        // 权威防线（spawn 内再核形状；validateAgentPolicy 是第一道门）。
        const isObject = typeof modelPolicy === "object" && modelPolicy !== null && !Array.isArray(modelPolicy);
        if (!isObject
          || typeof modelPolicy.id !== "string" || modelPolicy.id.length === 0
          || typeof modelPolicy.providerID !== "string" || modelPolicy.providerID.length === 0) {
          throw new Error(
            "deepseek-acp model policy requires both model.id and model.providerID as non-empty strings — the ACP model config option takes a provider/model pair (JSON-stringified [provider, model]), so a bare model.id cannot be expressed; refusing instead of silently ignoring",
          );
        }
        modelWire = JSON.stringify([modelPolicy.providerID, modelPolicy.id]);
      }
      if (modelWire !== null && resumeRouting) {
        const confirmedModel = findConfigOption(resumedConfigOptions, "model");
        if (confirmedModel?.currentValue !== modelWire) {
          throw new Error(
            "deepseek-acp resumed session's model does not match the configured model (expected the session/resume configOptions model currentValue to equal the configured provider/model pair, got "
            + (confirmedModel === undefined ? "no model option" : "a different value")
            + ") — refusing to dispatch instead of silently proceeding with a different model",
          );
        }
        queue.push(messageEvent("system", [{
          type: "text",
          text: "deepseek-acp model verified on the resumed session: currentValue="
            + confirmedModel.currentValue
            + " from session/resume configOptions (read-only check; matches the configured model)",
        }]));
      } else if (modelWire !== null) {
        const advertised = advertisedSelectValues(findConfigOption(newSessionConfigOptions, "model"));
        if (!advertised.has(modelWire)) {
          throw new Error(
            "deepseek-acp cannot set the configured model: the requested provider/model pair is not among the model options this session advertised at session/new (the session-new advertisement is the only value authority — no id whitelist or mapping is invented, and the advertised list drifts after sets so post-set lists are not authoritative) — refusing to dispatch instead of echoing the requested value",
          );
        }
        const modelSetResult = await request("session/set_config_option", {
          sessionId: acpSessionId,
          configId: "model",
          value: modelWire,
        });
        const confirmedModel = findConfigOption(modelSetResult?.configOptions, "model");
        if (confirmedModel?.currentValue !== modelWire) {
          throw new Error(
            "deepseek-acp session/set_config_option did not confirm the requested model (expected the model currentValue to equal the requested provider/model pair, got "
            + (confirmedModel === undefined ? "no model option" : "a different value")
            + ") — refusing to dispatch instead of silently proceeding with a different model",
          );
        }
        queue.push(messageEvent("system", [{
          type: "text",
          text: "deepseek-acp model set: requested=" + modelWire
            + ", confirmed=" + confirmedModel.currentValue
            + " via session/set_config_option (session config option id model; the value is the JSON-stringified provider/model pair)",
        }]));
      }
      // reasoning.effort 下发（Phase 5 实证通道）：生效策略带非空 effort（registry
      // 配置或 per-dispatch --reasoning 覆盖；validateAgentPolicy 已把它收窄到
      // SETTABLE_REASONING_EFFORTS）时，在会话建立之后、prompt 之前处理。
      // **fail-closed**：生效值必须与配置一致——请求失败 / 无 configOptions /
      // 选项缺失 / 生效值不符 → 拒绝派发，不静默回退、不静默继续（配置假绿 = 缺陷）。
      // effort 值来自闭集 {low,high,max}，进审计文案是安全的（非任意用户串）。
      // §3.6 resume 轮：**不发 set**（resumed 会话上的 set 无实证），改用 resume
      // 响应的 configOptions（phase2-resume.json 实证形状）做只读一致性核对——
      // 首轮已把 effort set 进该会话，且复用派发禁 override（dispatchRun
      // ModelOverride/ReasoningOverrideConflictError），故配置跨轮稳定；不符即拒。
      const effort = agent?.reasoning?.effort;
      if (typeof effort === "string" && effort.length > 0 && resumeRouting) {
        const confirmed = resumedConfigOptions
          ? resumedConfigOptions.find((option) => option?.id === "reasoning_effort")
          : undefined;
        if (confirmed?.currentValue !== effort) {
          throw new Error(
            "deepseek-acp resumed session's reasoning_effort does not match the configured effort (expected currentValue "
            + effort + ", got " + (confirmed === undefined ? "no reasoning_effort option" : JSON.stringify(confirmed.currentValue))
            + ") — refusing to dispatch instead of silently proceeding with a different effort",
          );
        }
        queue.push(messageEvent("system", [{
          type: "text",
          text: "deepseek-acp reasoning effort verified on the resumed session: currentValue="
            + confirmed.currentValue
            + " from session/resume configOptions (read-only check; matches the configured effort)",
        }]));
      } else if (typeof effort === "string" && effort.length > 0) {
        const setResult = await request("session/set_config_option", {
          sessionId: acpSessionId,
          configId: "reasoning_effort",
          value: effort,
        });
        const confirmed = Array.isArray(setResult?.configOptions)
          ? setResult.configOptions.find((option) => option?.id === "reasoning_effort")
          : undefined;
        if (confirmed?.currentValue !== effort) {
          throw new Error(
            "deepseek-acp session/set_config_option did not confirm the requested reasoning.effort (expected currentValue "
            + effort + ", got " + (confirmed === undefined ? "no reasoning_effort option" : JSON.stringify(confirmed.currentValue))
            + ") — refusing to dispatch instead of silently proceeding with a different effort",
          );
        }
        // 双读回确认（0046）：effort set 的响应同时携带 model 选项（证据文件里
        // setEffortAgain/setModel 响应均含两个选项的 currentValue）——从这最后一次
        // 响应同时核对 model 与 effort。设 model 会重置 effort（先 model 后 effort
        // 的顺序已保证重放）；反向 effort set 不应动 model——currentValue 漂移即拒。
        if (modelWire !== null) {
          const modelReconfirmed = findConfigOption(setResult?.configOptions, "model");
          if (modelReconfirmed?.currentValue !== modelWire) {
            throw new Error(
              "deepseek-acp session/set_config_option (reasoning_effort) response did not hold the already-confirmed model (expected the model currentValue to equal the confirmed provider/model pair, got "
              + (modelReconfirmed === undefined ? "no model option" : "a different value")
              + ") — refusing to dispatch instead of silently proceeding with a drifted model",
            );
          }
        }
        // 会话内转录事实（既有事件类型：system message，同权限应答审计先例——
        // system 消息不是 usable effect，不污染证据链）。
        queue.push(messageEvent("system", [{
          type: "text",
          text: "deepseek-acp reasoning effort set: requested=" + effort
            + ", confirmed=" + confirmed.currentValue
            + " via session/set_config_option (session config option id reasoning_effort)",
        }]));
      }
      const dshHome = childEnv.DSH_HOME || path.join(childEnv.USERPROFILE || os.homedir(), ".dsh");
      const usageOffset = dshSessionSize(dshHome, acpSessionId);
      // 第 312 批：逐请求从 dsh 会话文件增量读（有界异步 reader，从 usageOffset 起，
      // 在途轮询与终局共用同一份读数——偏移只前进，不重发）。只在 turn/end 确认后发 metrics。
      const requestTracker = createDshRequestTracker();
      const usageReader = createDshSessionReader({
        home: dshHome,
        sessionId: acpSessionId,
        offset: usageOffset,
        ...(this._dshOpenFn ? { openFn: this._dshOpenFn } : {}),
      });
      let turnEndSeen = false;
      // 沿用 dshSessionUsage 的 cacheRead 缺失按 0 计（实测 60 个会话 / 6573 条请求中省略多为冷启动或 0 命中）。
      const usageAcc = createDshUsageAccumulator();
      let usageDamaged = false;
      let liveDrain = null;
      const drainDshRecords = async () => {
        const events = [];
        let found = false;
        let complete = false;
        try {
          for (let rounds = 0; rounds < 32; rounds += 1) {
            const batch = await usageReader.poll();
            if (!batch.found) {
              return found ? { events, complete, damaged: usageDamaged } : null;
            }
            found = true;
            if (batch.damaged) usageDamaged = true;
            complete = batch.complete;
            for (const record of batch.records) {
              if (record?.type === "turn/end") turnEndSeen = true;
              if (record?.type === "assistant/message" && record.data?.usage) {
                accumulateDshUsage(usageAcc, record.data.usage);
              }
            }
            for (const request of extractDshModelRequests(batch.records, requestTracker)) {
              const event = modelRequestEvent(request);
              if (event !== null) events.push(event);
            }
            if (!batch.hasMore) break;
          }
          return { events, complete, damaged: usageDamaged };
        } catch {
          // 读失败：reader 已回滚到上次完整提交处，本拍之前已处理的事件/用量保留；
          // 返回 complete=false 让终局从同一偏移重试，绝不少算已读记录。
          return { events, complete: false, damaged: usageDamaged };
        }
      };
      let usagePollTimer = null;
      stopUsageRequestPolling = () => {
        if (usagePollTimer !== null) {
          clearInterval(usagePollTimer);
          usagePollTimer = null;
        }
      };
      const pollDshRequests = () => {
        // 同一时刻最多一个在途读取：慢的时候跳过本拍，不排队。
        if (terminalQueued || liveDrain !== null) return;
        liveDrain = drainDshRecords().then((result) => {
          if (result !== null && result.events.length > 0 && !terminalQueued) queue.push(...result.events);
        }).catch(() => { /* 会话文件读失败安静跳过 */ }).finally(() => { liveDrain = null; });
      };
      if (this._requestPollIntervalMs > 0) {
        usagePollTimer = setInterval(pollDshRequests, this._requestPollIntervalMs);
        usagePollTimer.unref?.();
        child.on?.("close", stopUsageRequestPolling);
      }
      // prompt 响应只在整轮结束到达：不等待响应即返回 handle（timeoutMs=0——
      // 生命周期由 WAO waitTimeout/abort 治理，不在传输层伪造死线）。
      const promptPromise = request("session/prompt", {
        sessionId: acpSessionId,
        prompt: [{ type: "text", text: task.prompt }],
      }, 0);
      promptPromise.then(async (result) => {
        stopUsageRequestPolling();
        if (liveDrain !== null) await liveDrain.catch(() => {});
        if (terminalQueued) return;
        // 回合正常结束：尾段思考与发言（最后一条非空 assistant message 即回答）先于终局
        // usage 与 done 发出。
        flushThought();
        flushSegment();
        turnEnded = true;
        const finalRequests = [];
        let complete = false;
        for (let poll = 0; poll < 20; poll += 1) {
          let drained = null;
          try {
            drained = await drainDshRecords();
          } catch { /* 半帧/读失败：下一拍重试 */ }
          if (drained === null) break; // 没有会话文件 / 读不了：与旧读法同为无用量事实
          if (drained.events.length > 0) finalRequests.push(...drained.events);
          complete = drained.complete;
          if (turnEndSeen && (complete || usageDamaged)) break;
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        if (terminalQueued) return;
        if (finalRequests.length > 0) queue.push(...finalRequests);
        // 残缺读数不发部分总量（宁可没有，也不少算）；完整且确认 turn/end 才发 metrics。
        const finalUsage = finalizeDshUsage(usageAcc);
        if (turnEndSeen && finalUsage !== null && !usageDamaged && complete) {
          queue.push({ ...metricsEvent(finalUsage.tokens), firstRequest: finalUsage.firstRequest });
        }
        queueTerminal(doneFromStopReason(result?.stopReason));
      }).catch((error) => {
        stopUsageRequestPolling();
        if (terminalQueued) return;
        queueTerminal(doneEvent("failed", "deepseek-acp session/prompt failed: " + errorText(error?.message)));
      });
    } catch (error) {
      this._kill(child);
      await cleanup();
      throw error;
    }

    return {
      backend: BACKEND_NAME,
      backendSessionId: acpSessionId,
      // session.created.hostPid（照 zcode 同款形状）：ACP 会话 id 是上游原生
      // UUID、不含 pid——settle 门 5 与 run_stop 的停止目标解析靠这个字段锚到
      // 本机进程（B92；缺它时 runner 死掉的运行收不了口）。注意 child.pid 是
      // spawn 的直接子进程：binary 解析到 .cmd 时它是 cmd.exe 包装进程而非
      // dsh 本体——按进程树击杀（taskkill /T）与树根存活判断仍成立。
      ...(Number.isInteger(child.pid) && child.pid > 0 ? { hostPid: child.pid } : {}),
      redact: (value) => redactor.redact(value),
      events: (signal) => this._events(queue, child, signal),
      abort: async () => {
        stopUsageRequestPolling();
        // F7：session/cancel 是真取消。先 best-effort 取消，再 close + kill。
        if (acpSessionId && child.exitCode === null && !child.signalCode) {
          await Promise.race([
            request("session/cancel", { sessionId: acpSessionId }, SHUTDOWN_TIMEOUT_MS).catch(() => null),
            new Promise((resolve) => setTimeout(resolve, SHUTDOWN_TIMEOUT_MS)),
          ]);
        }
        await this._shutdown(child, request, acpSessionId);
        await cleanup();
      },
      isAlive: () => child.exitCode === null && child.signalCode === null,
      // 有界留痕（重复终态/未知关联等），诊断用；不进 transcript。
      anomalies,
    };
  }

  async *_events(queue, child, signal) {
    let hasUsableEffect = false;
    const onAbort = () => this._kill(child);
    signal?.addEventListener("abort", onAbort);
    try {
      while (true) {
        for (const event of queue.drain()) {
          if (event.kind === "done" && event.reason === "completed" && !hasUsableEffect) {
            event.marker = DONE_MARKERS[0];
          } else if (runEventIsUsableEffect(event)) {
            hasUsableEffect = true;
          }
          yield event;
        }
        // 决定 0072：上一批还在被消费方处理（yield 挂起）时到达的事件没有等待者可
        // 唤醒——等之前必须先看队列，否则它会滞留到下一次推送才放出来（长命令期间
        // 下一次推送就是命令结束，在途的调用因此看不见）。
        if (queue.hasItems()) continue;
        if (queue.closed) return;
        await new Promise((resolve) => {
          queue.resolveWait = resolve;
        });
      }
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
  }

  _buildArgs(agent, rolePatchPath) {
    // WAO 固定旗标排在 agent.args 之后：compose 层后写胜出，操作者 args 不能
    // 重排/覆盖 containment 与 profile。
    const args = [...(Array.isArray(agent.args) ? agent.args : [])];
    args.push("--profile", "acp", "--patch", this._containmentPatchPath());
    if (rolePatchPath) args.push("--patch", rolePatchPath);
    return args;
  }

  _representativeRolePatchPath(hasRoleContract) {
    if (!hasRoleContract) return null;
    // mkdtemp 追加恰好 6 个随机字符；预算预检用等长代表路径（spawn 内的
    // compileInvocation 才是权威防线）。
    return path.join(os.tmpdir(), PATCH_DIR_PREFIX + "000000", ROLE_PATCH_FILE);
  }

  async _sweepOrphanPatchDirs() {
    // best-effort：只清本 backend 专属前缀且已陈旧的目录；任何失败静默放行
    // （绝不触碰 ~/.wao/runtimes、绝不删除会话存储）。
    try {
      const entries = await readdir(os.tmpdir());
      const cutoff = Date.now() - PATCH_SWEEP_STALE_MS;
      await Promise.all(entries
        .filter((name) => name.startsWith(PATCH_DIR_PREFIX))
        .map(async (name) => {
          const full = path.join(os.tmpdir(), name);
          try {
            const info = await stat(full);
            if (!info.isDirectory() || info.mtimeMs >= cutoff) return;
            await rm(full, { recursive: true, force: true });
          } catch { /* best effort */ }
        }));
    } catch { /* best effort */ }
  }

  async _compileInvocation(agent, rolePatchPath) {
    let binary = agent.binary ?? DEFAULT_BINARY;
    if (!path.isAbsolute(binary) && path.dirname(binary) === "." && this._platform === "win32") {
      try {
        const output = execFileSync("where.exe", [binary], { encoding: "utf8", windowsHide: true });
        const paths = output.split(/\r?\n/).filter(Boolean);
        binary = paths.find((value) => value.toLowerCase().endsWith(".exe"))
          ?? paths.find((value) => value.toLowerCase().endsWith(".cmd"))
          ?? paths[0]
          ?? binary;
      } catch {
        // Spawn remains authoritative and reports ENOENT without mutating config.
      }
    }
    return compileInvocation({
      binary,
      builtArgs: this._buildArgs(agent, rolePatchPath),
      platform: this._platform,
    });
  }

  async _shutdown(child, request, sessionId) {
    if (!child || child.exitCode !== null || child.signalCode) return;
    await Promise.race([
      request("session/close", sessionId ? { sessionId } : {}, SHUTDOWN_TIMEOUT_MS).catch(() => null),
      new Promise((resolve) => setTimeout(resolve, SHUTDOWN_TIMEOUT_MS)),
    ]);
    if (child.exitCode === null && !child.signalCode) this._kill(child);
  }

  _kill(child) {
    if (!child || child.exitCode !== null || child.signalCode) return;
    try {
      startKillProcessTree(child.pid);
    } catch {
      try { child.kill("SIGKILL"); } catch { /* already exited */ }
    }
  }
}
