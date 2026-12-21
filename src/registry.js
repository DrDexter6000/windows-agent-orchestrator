import { readFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isValidCanonicalAgentId } from "./canonicalAgentId.js";
import { isValidSessionReuseMode } from "./application/sessionReuse.js";
import { isValidKimiHome, isValidServeWorkspaceDir } from "./envPolicy.js";
// 车道表读取的单一实现在 dispatchResolution（core 同层；loadLanesConfig 作
// registryFromDoc 的缺省读取——dispatchResolution 不 import registry，无环）。
// laneAxes（四轴）与 validDispatchHold/DISPATCH_HOLD_MAX_CHARS（暂停原话形状）
// 同属车道表事实（core 同层），从这里取，不造第二份读法。
import { loadLanesConfig, laneAxes, validDispatchHold, DISPATCH_HOLD_MAX_CHARS } from "./dispatchResolution.js";
// TD-318: JSON.parse 的 V8 报错自带源文本片段——registry 原文会随报错进
// CLI/MCP 输出。安全解析只抛固定文案 + 行列号（validate/doctor 同一实现）；
// unknownBackendGuidance 回显的 backend 值过控制字符转义（换行不能伪造一行）。
import { safeJsonParse, escapeControlChars } from "./safeText.js";
// env 键名的 secret-like 判定与 registry validate 同一份（迁移写出前同口径复核）。
import { isSecretEnvName } from "./secretRedaction.js";

// M11-9: canonical model/reasoning policy.
// Closed-set effort enum — the complete set of reasoning effort values WAO
// recognizes. Backends translate only these; anything else is malformed.
// R11-1: EXPORTED so the per-dispatch reasoning override SSOT
// (src/run/dispatchInputs.js isValid/assertValidReasoningOverride, re-exported downward
// through runDispatch.js for the CLI/MCP boundaries — the MODEL_OVERRIDE
// hosting precedent) validates against THIS array with zero drift; the MCP
// z.enum wire schema serializes the same six members from the same source.
export const REASONING_EFFORTS = Object.freeze([
  "minimal", "low", "medium", "high", "xhigh", "max",
]);

// 0065（0045 §1.2 终局执行）：SEAT_ROLES 闭集随席位角色维退役删除——对抗性
// 改派生事实（application/panelDerivation.js，审者×作者车道指纹）。历史：
// R10-B 引入的闭集校验为 0023 三席会审服务；0065 起 seatRole 在场=弃用
// advisory（validate 层，不拒载），归一化结果不再携带该字段（零消费面保证）。

// TD-161: backend closed set SSOT — the complete list of runtimes WAO can
// dispatch to. EXPORTED so every consumer validates against THIS array with
// zero drift (same discipline as REASONING_EFFORTS/SEAT_ROLES above): the
// unknown-backend gate in normalizeAgent below is the runtime authority, and
// the commands layer (registry validate) imports it downward (commands →
// core is a legal edge; the old hand-copied literal there is deleted).
// Adding/removing a member is an Owner decision — see ADR-0028.
// 注（auditor 2026-09-17 复核收窄）：本 SSOT 只覆盖"成员校验"面（闭集名单
// 出现的每一处都读它）；per-backend 专属字段校验分支、factory 构造器分发
// 与能力映射各自承载不同语义，不在单点修改承诺内。
export const KNOWN_BACKENDS = Object.freeze([
  "claude-code", "codex",
  // deepseek-acp：DSH ACP 集成面（dsh --profile acp，ADR-0031）。
  "deepseek-acp",
  // kimi-web：HTTP attach，`kimi web` 本地服务器的 Kimi Code 官方 REST API。
  "kimi-web",
  // zcode：进程式 stdio app-server，驱动智谱 ZCode 桌面版捆绑 CLI 的 ZCode
  // Protocol v1（ADR-0028）。
  "zcode",
  // minimax-code：MiniMax 官方 CLI「MiniMax Code」（npm 包 `@minimax-ai/code`，
  // npm bin `mcode`；WAO 用 node 起包内 cli.js）——闭集扩员经 Owner 批准。
  "minimax-code",
  // antigravity-cli：Google Antigravity 官方命令行（`agy`，单个 exe；闭集扩员经 Owner 批准）。
  "antigravity-cli",
]);

// TD-161（auditor F3 修复）：unknown-backend 指路文案的单一真相——
// normalizeAgent 的 throw 与 commands 层 validate 的 issue 共用，保证组合
// 错误路径（坏 backend + 其他硬错误，normalizeAgent 先抛别的错）下支持集
// 提示仍完整且恰好出现一次。除支持集与指路外，回显的是过 escapeControlChars
// 的 backend 值（TD-318 二：值保留便于排错，控制字符换成可见转义，不能伪造行）。
export function unknownBackendGuidance(backend) {
  return (
    `unknown backend: ${escapeControlChars(backend)} (supported: ${KNOWN_BACKENDS.join("/")}). ` +
    `To use a different model, configure the model/reasoning fields on an existing backend; ` +
    `to add a new backend (a different CLI/runtime), ask the Owner for approval — ` +
    `the steps are in docs/certification-runbook.md, section "接入新模型 / 新运行时".`
  );
}

// zcode 模型 ref 形状（<providerId>/<modelId>：恰好一个 "/"，两段非空）。形状
// 事实与 src/backends/zcode.js 的 splitZcodeModelRef 同源（2026-10-01 live：
// setModel 拆分 bigmodel-api/GLM-5.3 系 ref 直传）。此处独立实现是刻意的——
// core（registry）不上向 import backends（L4 分层）；两处由
// test/backends/zcode.test.js 的形状一致性用例互钉（拆分行为逐值对拍）。
function isZcodeModelRef(id) {
  if (typeof id !== "string" || id.length === 0) return false;
  const first = id.indexOf("/");
  return first > 0 && id.indexOf("/", first + 1) === -1 && first < id.length - 1;
}

// Flags that are MANAGED by the structured model/reasoning fields.
// If ANY of these appear in args/prependArgs, the configuration is using the
// old hand-crafted form. M11-9 CTO closeout: there is NO transparent legacy
// extraction — these flags in args/prependArgs are a fixed migration error.
// The user must migrate to structured fields explicitly.
const MANAGED_FLAGS = Object.freeze([
  "--model", "--default-model", "--effort", "--context-window",
]);

// minimax-code backend 自己拼的旗标（同款"托管旗标"纪律，按后端收窄）：权限档位固定
// `smart`、工作目录/会话/输出格式/输入源由控制面给。写在车道 args/prependArgs 里会
// 静默压过它们（例如 `--permission full` 放行工作目录外写入、`--cwd` 换掉工作树、
// `--session` 换掉续接目标）。被拒是固定文案，绝不回显值。
const MINIMAX_MANAGED_FLAGS = Object.freeze([
  "--permission", "--cwd", "--config", "--profile", "--session", "--continue",
  "--output-format", "--input", "--model", "--effort",
]);

/** 车道 args/prependArgs 里出现的第一个 minimax-code 托管旗标（无则 null；`--flag=value` 同拦）。 */
function findMinimaxManagedFlag(agent) {
  const candidates = [
    ...(Array.isArray(agent?.args) ? agent.args : []),
    ...(Array.isArray(agent?.prependArgs) ? agent.prependArgs : []),
  ];
  return MINIMAX_MANAGED_FLAGS.find((flag) => candidates.some(
    (arg) => typeof arg === "string" && (arg === flag || arg.startsWith(`${flag}=`)),
  )) ?? null;
}

// antigravity-cli backend 自己拼的旗标（同款"托管旗标"纪律，按后端收窄）：沙箱、每轮
// settings、输入/输出格式、模型/effort、会话续接与 print 模式的提示词入口都由控制面给。
// 写进车道 args/prependArgs 会静默改变接线——尤其 `--dangerously-skip-permissions`
// 会绕过 harness 的权限策略、`--add-dir` 会扩大可写工作区、`--settings` 会压过固定的
// fail-closed 策略，`-c`/`--continue` 会换掉续接目标；`--remote-agent`/`--remote-control`
// 把这一轮搬到远端、`--agent`/`--project`/`--new-project` 换执行主体或项目。被拒是固定
// 文案，绝不回显值。
const ANTIGRAVITY_MANAGED_FLAGS = Object.freeze([
  "--model", "--effort", "--sandbox", "--dangerously-skip-permissions", "--settings",
  "--input-format", "--output-format", "--json-schema", "--print", "--prompt",
  "--prompt-interactive", "-p", "-i", "--conversation", "--resume", "-r", "-c",
  "--continue", "--add-dir", "--mode", "--print-timeout", "--log-file",
  "--remote-agent", "--remote-control", "--agent", "--project", "--new-project",
]);

/** 车道 args/prependArgs 里出现的第一个 antigravity-cli 托管旗标（无则 null；`--flag=value` 同拦）。 */
function findAntigravityManagedFlag(agent) {
  const candidates = [
    ...(Array.isArray(agent?.args) ? agent.args : []),
    ...(Array.isArray(agent?.prependArgs) ? agent.prependArgs : []),
  ];
  return ANTIGRAVITY_MANAGED_FLAGS.find((flag) => candidates.some(
    (arg) => typeof arg === "string" && (arg === flag || arg.startsWith(`${flag}=`)),
  )) ?? null;
}

/**
 * Check whether an args array contains any managed flag.
 * @param {string[]} args
 * @returns {string|null} the first matching flag, or null
 */
function findManagedFlag(args) {
  if (!Array.isArray(args)) return null;
  for (const f of MANAGED_FLAGS) {
    if (args.includes(f)) return f;
  }
  return null;
}

/**
 * M11-9: Validate the canonical model/reasoning policy.
 *
 * Enforces the CTO contract:
 *   model?:     { id: string, contextWindow?: positive integer }
 *   reasoning?: { effort: "minimal"|"low"|"medium"|"high"|"xhigh"|"max" }
 *
 * Rules:
 *   - provider is retired (decision 0106): any non-null provider block is
 *     rejected with a fixed message, for every backend alike.
 *   - managed flags (--model/--default-model/--effort/--context-window) in
 *     args/prependArgs → fixed migration error. No transparent extraction.
 *   - malformed values → reject with a fixed safe error (no echo of malicious value).
 *
 * @param {string} id — agent id (for error clarity, never echoes malicious values)
 * @param {object} agent — raw agent config
 */
function normalizeModelPolicy(id, agent) {
  // --- managed-flag detection (args/prependArgs) ---
  // M11-9 CTO closeout: NO legacy extraction. Any managed flag in args/prependArgs
  // is a fixed migration error — the config must use structured fields.
  const flagInArgs = findManagedFlag(agent.args);
  const flagInPrepend = findManagedFlag(agent.prependArgs);
  if (flagInArgs || flagInPrepend) {
    throw new Error(
      `Agent ${id}: model/reasoning flags in args/prependArgs are no longer supported — ` +
      `migrate to structured model/reasoning fields (see docs/usage/lanes.md)`,
    );
  }

  // --- provider rejection (decision 0106: provider channel retired) ---
  if (agent.provider !== undefined && agent.provider !== null) {
    throw new Error(`Agent ${id}: provider is no longer supported — remove the provider block`);
  }

  // --- model validation ---
  if (agent.model !== undefined && agent.model !== null) {
    const m = agent.model;
    if (typeof m !== "object") {
      throw new Error(`Agent ${id}: model must be an object`);
    }
    if (typeof m.id !== "string" || m.id.length === 0) {
      throw new Error(`Agent ${id}: model.id must be a non-empty string`);
    }
    if (m.contextWindow !== undefined) {
      if (typeof m.contextWindow !== "number" || !Number.isInteger(m.contextWindow) || m.contextWindow <= 0) {
        throw new Error(`Agent ${id}: model.contextWindow must be a positive integer`);
      }
    }
  }

  // --- reasoning validation ---
  if (agent.reasoning !== undefined && agent.reasoning !== null) {
    const r = agent.reasoning;
    if (typeof r !== "object") {
      throw new Error(`Agent ${id}: reasoning must be an object`);
    }
    if (!REASONING_EFFORTS.includes(r.effort)) {
      throw new Error(`Agent ${id}: reasoning.effort must be one of the supported values`);
    }
  }
}

/**
 * 注册表读取入口（一个合成器，三种视图）。
 *
 * 终局语义（Owner 2026-11-28 决定）：两份文件、一条规则——
 *   - config/lanes.json：一条车道的全部仓库事实（四轴 + wiring + certification.profile）；
 *   - 注册表（任意路径，默认/外来/副本/开发工作树一视同仁）：
 *       laneOverrides：键=车道 id，值是这台机器的差异；`{}` 表示启用该车道。
 *       agents：自包含条目，永不与车道表合并。
 *   生效条目 = 车道四轴 + 车道 wiring，再用 laneOverrides[id] 的顶层键整键替换。
 *   **没有"按路径决定要不要合并"**：任何注册表都与本安装的 config/lanes.json 合成。
 *
 * 三种视图（同一个句柄）：
 *   1. listAgents / getAgent      —— 规范化生效条目（派发等严格路径；单条坏即抛）。
 *   2. effectiveEntries           —— 未规范化的生效条目（逐条容错的投影面：
 *      getRegistryInventoryWithIssues / harness inventory / runtime identity）。
 *   3. rawBlocks                  —— 原始两块（只有 registry validate、doctor 的退役
 *      覆盖诊断与一次性迁移/对拍脚本可取；test/registry-roles/laneTraits.test.js 的
 *      导入边钉守着白名单）。
 * 另给 certificationMatrix：本机启用的每条车道一个 case（profile 取车道表，drills 由
 * 档位推出）+ 自包含条目的矩阵行（原样）。
 *
 * 车道信息的唯一合成入口（个人设定住私有层顶层 ownerRules/lanePolicy/routes 三键）：
 * 同一次合成里，
 * 句柄同时携带
 *   - laneView()      —— 车道表 × 画像 × 本机覆盖 的每条车道事实（四轴、是否启用、
 *     接线条目、暂停说明、画像条目与校验结果、ratingsState）；
 *   - laneProfiles()  —— 画像文件读取/形状校验结果（scale/costTierScale/ownerRules/
 *     issues/observations/invalidIds/sha256），首次调用时读一次并缓存；
 *   - laneById(id) / dispatchHolds() —— 按车道的投影与暂停映射（每条车道一个值）；
 *     dashboardHiddenLanes() 给看板额度面要藏掉的车道 id 集合；
 *   - routes()        —— 派工路线表（私有注册表顶层 routes 的解析结果：
 *     { routes | null, issues }），两个句柄都有。
 * 只读投影面（wao lanes / registry list / lead_preflight / 派发回执 / 会审选席 /
 * onboarding / doctor）只从这里取；application 里只留投影，不再自己读盘或另算合成。
 *
 * 车道表不可用 → lanes_merge_unavailable（不回退私有旧值）。对象注入的测试缝保留：
 * 下游函数仍接受任意 readRegistry 形状句柄（注入的对象不做合成，见 backgroundRunner
 * 的 makeObjectRegistry）。
 *
 * @param {string} filePath 注册表文件路径（任意路径语义相同）
 * @param {object} [lanesDoc] 本次请求的车道表（一次请求只读一次车道表的约定不变；
 *   缺席时按本安装 config/lanes.json 现读一次）
 * @param {object} [options] `laneTraits` 给本次请求已读到的画像结果（测试/调用面注入，
 *   省掉重复读盘）；其余键原样转给 registryFromDoc
 * @returns {Promise<object>} 句柄
 */
export async function readRegistry(filePath, lanesDoc, options = {}) {
  // 空车道表只给对象注入缝（registryFromDoc(doc, null)）。文件入口传 null 是
  // 编程错误：缺省一律读本安装 config/lanes.json——否则生产读路径会静默把每条
  // 车道当成"未启用"。
  if (lanesDoc === null) {
    throw new Error(
      "readRegistry: lanesDoc=null 只允许对象注入缝（registryFromDoc）；"
      + "文件入口缺省读本安装 config/lanes.json（internal contract）",
    );
  }
  const raw = await readFile(filePath, "utf8");
  // TD-318: 安全解析——解析失败只抛"registry 文件不是合法的 JSON（第 X 行第
  // Y 列）"，不携带源文本（src/safeText.js）。
  const parsed = safeJsonParse(raw, "registry 文件");
  return registryFromDoc(parsed, lanesDoc, { ...options, registryPath: filePath });
}

/**
 * 入口一次的句柄合成（全仓执行链的**唯一读点**）：返回
 * `{ registry, error, laneFacts, lanesDoc }` 一个对象，原样往下传——下游不为自己
 * 那一层重读文件、也不为"没传句柄"再造一条读盘兜底。
 *   - 注册表可读：`registry`=句柄，`error`=null，`laneFacts`=同一个句柄（车道事实
 *     就从它投影）。
 *   - 读不出：`registry`=null，`error`=原错误，`laneFacts`=由**同一份车道表**在
 *     合成模块这里降级出的车道事实句柄（展示面照旧可用；不猜注册表条目）。
 *   - `lanesDoc`=本次请求实际用的车道表（下游需要校验/argv 哈希时从这里取，不再
 *     单收一份表）。
 * 读取失败的处理仍归使用方：要抛的（派发/续接）在原来抛的位置重放 `error`，把失败
 * 当"不可读"降级的（停止/会话释放/会审/预检）照旧降级——同一种错误、同一种文案。
 *
 * @param {string} filePath 注册表路径
 * @param {object} lanesDoc 本次请求的车道表（一次请求只读一次，入口读好传进来）
 * @param {object} [options] 见 registryFromDoc
 * @param {Function} [readFn] 读取实现（测试/调用面注入缝；缺省 readRegistry）
 * @returns {Promise<{registry: object|null, error: Error|null, laneFacts: object, lanesDoc: object}>}
 *   `lanesDoc` 恒为句柄实际用的那份（调用方没传时=本安装车道表现读的结果，不再
 *   回 undefined）。
 */
export async function readRegistryAttempt(filePath, lanesDoc, options = {}, readFn = readRegistry) {
  // 返回的 lanesDoc 恒为句柄实际用的那份：调用方没传（undefined）时这里就按本安装
  // 车道表现读一次（与 registryFromDoc 的缺省同一条读法），不再把 undefined 原样
  // 回给调用方；null 只保留给对象注入缝。
  const resolvedLanesDoc = lanesDoc === undefined ? loadLanesConfig() : lanesDoc;
  try {
    const registry = await readFn(filePath, resolvedLanesDoc, options);
    return { registry, error: null, laneFacts: registry, lanesDoc: resolvedLanesDoc };
  } catch (error) {
    // 降级句柄也带私有层个人设定（按 registryPath 宽松读一次原文）：注册表合成
    // 失败只挡执行条目，不挡车道视图的暂停说明与 Owner 规则。
    return {
      registry: null,
      error,
      laneFacts: makeLaneFactsHandle(resolvedLanesDoc, { ...options, registryPath: filePath }),
      lanesDoc: resolvedLanesDoc,
    };
  }
}

/**
 * 执行链取句柄：入口已合成则原样返回；入口那次读取失败则重放**同一个**错误
 * （不重读、不换文案）。两侧都没有 = 编程错误：句柄必须在入口合成。
 * @param {{registry?: object|null, error?: Error|null}} attempt
 * @returns {object}
 */
export function requireRegistryHandle(attempt = {}) {
  const { registry, error } = attempt ?? {};
  if (registry) return registry;
  if (error) throw error;
  throw new Error(
    "registry handle is required — it must be synthesized once at the entry "
    + "(readRegistryAttempt) and passed down (internal contract)",
  );
}

/**
 * `--lanes-merge` 规格（派发/续接 runner argv 的取值）：对象注入缝的无表句柄
 * （EMPTY_LANES_DOC）= off；其余恒为 sha256:<hex>（与 runner 的解析同形，一处判定）。
 * @param {object} registry 本次请求的注册表句柄
 * @returns {string}
 */
export function lanesMergeSpecOf(registry) {
  const doc = registry?.lanesDoc;
  if (doc === null || doc === undefined || doc === EMPTY_LANES_DOC) return "off";
  return `sha256:${doc.sha256}`;
}

/**
 * 对象注入测试缝的"无车道表"：自包含条目语义，车道表空。**只给对象注入缝用**
 * ——生产与 --registry 路径恒传本次请求的车道表（任何路径都合并）。
 */
export const EMPTY_LANES_DOC = Object.freeze({
  ok: true,
  path: null,
  sha256: "0".repeat(64),
  lanes: Object.freeze([]),
  issues: Object.freeze([]),
  rolesHint: Object.freeze([]),
});

function resolveLanesDoc(lanesDoc) {
  // undefined/缺席 → 本安装 config/lanes.json（一次请求只读一次由调用方保证）；
  // null → 对象注入缝的"无车道表"；其余原样用（含坏表：由 assert 具名拒绝）。
  if (lanesDoc === undefined) return loadLanesConfig();
  return lanesDoc ?? EMPTY_LANES_DOC;
}

/**
 * 本次请求的车道表读取面（车道表读取的唯一默认接线）：显式 seam（测试/调用面注入）
 * 优先，否则读本安装 config/lanes.json。CLI/MCP 适配层经 `lanesDocForCall` 使用——
 * 读盘函数名字面量只留在 core（句柄合成模块），不在只读面模块里当默认函数传来传去。
 * @param {Function} [loadFn] 测试/调用面的车道表加载器
 * @returns {object} 车道表（loadLanesConfig 形状）
 */
export function requestLanesDoc(loadFn) {
  return typeof loadFn === "function" ? loadFn() : loadLanesConfig();
}

/**
 * CLI 的命令面车道表入口（一次请求恰一次）：config 上的测试缝（lanesDocFn /
 * loadLanesConfigFn）优先，其次调用方显式 loadFn，最后本安装车道表。
 * 实现放在 core（唯一读盘身份）——`src/commands/shared.js` 只转出本函数。
 * @param {object} _options 解析后的 CLI 选项（当前无按选项停用的语义，保留形状）
 * @param {object} config CLI 配置对象
 * @param {Function} [loadFn] 显式加载器
 * @returns {object}
 */
export function lanesDocForCall(_options, config, loadFn) {
  const seam = typeof config?.lanesDocFn === "function" ? config.lanesDocFn
    : typeof config?.loadLanesConfigFn === "function" ? config.loadLanesConfigFn
      : loadFn;
  return requestLanesDoc(seam);
}

/**
 * 内存文档 → 同一合成器句柄（readRegistry 的内核；对象注入的测试缝与脚本复用）。
 * @param {object} doc 注册表文档（{laneOverrides, agents, certification, …}）
 * @param {object} [lanesDoc] 车道表（缺席 = 本安装 config/lanes.json；null = 无表注入缝）
 * @param {{registryPath?: string, laneTraits?: object|null}} [options] 错误提示用：
 *   `registry_migration_required` 的迁移命令才能带 `--registry <该文件>`，
 *   `laneTraits` 注入本次请求已读到的画像结果（不注入时首次取 laneProfiles() 现读）。
 * @returns {object}
 */
export function registryFromDoc(doc, lanesDoc, options = {}) {
  // 文件根必须是对象：[]、null、字符串都是配置错误（不是"空注册表"）。
  if (!isPlainObjectValue(doc)) {
    throw registryConfigShapeError(
      "注册表顶层必须是对象（{laneOverrides: {...}, agents: {...}}）——空数组/null/字符串都不行",
    );
  }
  const lanes = assertLanesMergeDocUsable(resolveLanesDoc(lanesDoc));
  const root = doc;
  const overridesRaw = root.laneOverrides;
  const agentsRaw = root.agents;
  // 形状（方案会审第 2 轮）：两块必须是对象，每条覆盖的值也必须是对象——
  // null/数组/字符串一律配置错误，不能经展开变成合法的 {} 而启用车道。
  if (overridesRaw !== undefined && !isPlainObjectValue(overridesRaw)) {
    throw registryConfigShapeError("laneOverrides 必须是对象（键=车道 id，值=本机差异；`{}` 表示启用该车道）");
  }
  if (agentsRaw !== undefined && !isPlainObjectValue(agentsRaw)) {
    throw registryConfigShapeError("agents 必须是对象（键=条目 id，值=自包含条目）");
  }
  const overrides = overridesRaw ?? {};
  for (const [id, value] of Object.entries(overrides)) {
    if (!isPlainObjectValue(value)) {
      throw registryConfigShapeError(`laneOverrides["${escapeControlChars(id)}"] 必须是对象（null/数组/字符串都不是"这台机器的差异"）`);
    }
    for (const key of Object.keys(value)) {
      if (LANE_OVERRIDE_FORBIDDEN_KEYS.includes(key)) {
        throw registryConfigShapeError(
          `laneOverrides["${escapeControlChars(id)}"] 含 "${key}"——${laneOverrideKeyHomeText(key)}，`
          + `本机覆盖只写这台机器的差异（cwd/args/env/binary/serveUrl/…）；要换 backend/型号就换车道 id`,
        );
      }
    }
  }
  const selfContained = agentsRaw ?? {};
  const lanesById = new Map();
  for (const lane of lanes.lanes) {
    if (lane && typeof lane.id === "string") lanesById.set(lane.id, lane);
  }
  // agents 键与车道 id 撞名 = 配置错误 registry_migration_required（报错按文件形状给
  // 处置）：旧格式（没有 laneOverrides）提示跑迁移命令；新格式撞上新增车道提示改名
  // 并同步它的矩阵行。绝不静默把自包含条目当车道、也不静默丢弃它的四轴。
  const colliding = Object.keys(selfContained).filter((id) => lanesById.has(id));
  if (colliding.length > 0) {
    throw registryMigrationRequiredError(
      colliding,
      !Object.prototype.hasOwnProperty.call(root, "laneOverrides"),
      options.registryPath,
    );
  }

  const entries = [];
  for (const lane of lanes.lanes) {
    if (!lane || typeof lane.id !== "string") continue;
    if (!Object.prototype.hasOwnProperty.call(overrides, lane.id)) continue;
    entries.push([lane.id, composeLaneEntry(lane, overrides[lane.id])]);
  }
  for (const [id, agent] of Object.entries(selfContained)) entries.push([id, agent]);

  // 生效认证矩阵：启用的每条车道一个 case（drills 由档位推出，不存），加自包含
  // 条目的矩阵行（显式 drills/断言原样生效）。指向不存在条目的悬空行今天不生效
  // ——照旧丢弃（迁移脚本负责删除并按 agentId 报出）。
  const matrix = [];
  for (const lane of lanes.lanes) {
    if (!lane || typeof lane.id !== "string") continue;
    if (!Object.prototype.hasOwnProperty.call(overrides, lane.id)) continue;
    matrix.push({
      agentId: lane.id,
      profile: typeof lane.certification?.profile === "string" ? lane.certification.profile : "basic",
    });
  }
  const rawMatrix = Array.isArray(root.certification?.matrix) ? root.certification.matrix : [];
  // 非法矩阵行（指向车道/悬空/同一自包含条目多行）不再静默丢弃：认证入口据此
  // 先拒绝（与 registry validate 同一判据）。这里只收集问题，不改变只读视图。
  const matrixIssues = [];
  const rowsPerAgent = new Map();
  for (const row of rawMatrix) {
    if (!isPlainObjectValue(row) || typeof row.agentId !== "string") {
      matrixIssues.push("certification.matrix 行必须是带 agentId 的对象");
      continue;
    }
    if (lanesById.has(row.agentId)) {
      matrixIssues.push(`certification.matrix 行指向车道 "${escapeControlChars(row.agentId)}"——车道 case 只从车道表来（drills 由 certification.profile 推出），删掉这行`);
      continue;
    }
    if (!Object.prototype.hasOwnProperty.call(selfContained, row.agentId)) {
      matrixIssues.push(`certification.matrix 行指向不在 agents 里的条目 "${escapeControlChars(row.agentId)}"（悬空行，删掉它）`);
      continue;
    }
    rowsPerAgent.set(row.agentId, (rowsPerAgent.get(row.agentId) ?? 0) + 1);
    matrix.push({ ...row });
  }
  for (const [id, count] of rowsPerAgent) {
    if (count > 1) {
      matrixIssues.push(`自包含条目 "${escapeControlChars(id)}" 有 ${count} 行 certification.matrix（每个自包含条目至多一行）`);
    }
  }

  // 车道视图/画像/暂停映射：挂到句柄上（与只读面同一份合成 fn）。个人设定两键在
  // 这里一次提取（坏值降级 + 观察）；暂停说明在合成时一次逐行取值：laneView 的行
  // 消费同一份逐行结果，dispatchHolds() 消费它按 id 归并出的 Map（`constructor`
  // 这类 id 不会取到原型链上的函数）——字段只校验一次。路线表的车道归属判定集
  // 比车道表宽一格：注册表私有车道（agents 的自包含条目）也算合法路线车道。
  const personal = personalFromDoc(
    root,
    new Set(lanesById.keys()),
    new Set([...lanesById.keys(), ...Object.keys(selfContained)]),
  );
  return attachLaneFacts({
    // 本次合成用的车道表（调用方别再另读一遍——一次请求一份表）。
    lanesDoc: lanes,
    listAgents() {
      return entries.map(([id, agent]) => normalizeAgent(id, agent));
    },
    getAgent(id, overridesArg = {}) {
      const found = entries.find(([entryId]) => entryId === id);
      if (!found) {
        throw new Error(`Unknown agent: ${id}`);
      }
      const definedOverrides = Object.fromEntries(
        Object.entries(overridesArg).filter(([, value]) => value !== undefined),
      );
      return normalizeAgent(id, { ...found[1], ...definedOverrides });
    },
    // 未规范化的生效条目：调用方自行逐条 normalize（单条坏条目只产一条 issue，
    // 不拖垮整份清单）。
    effectiveEntries() {
      return entries.map(([id, agent]) => [id, agent]);
    },
    // 原始两块（+ 原始 certification）：只给 schema 校验、退役覆盖诊断与迁移/对拍。
    rawBlocks() {
      return {
        laneOverrides: overrides,
        agents: selfContained,
        certification: root.certification,
      };
    },
    // 生效认证矩阵（未规范化；normalizeCase 在 scripts/reliability/matrix.mjs）。
    certificationMatrix() {
      return matrix.map((row) => ({ ...row }));
    },
    // 原始矩阵里的非法行（认证入口先拒绝；文案与 registry validate 同源）。
    certificationMatrixIssues() {
      return [...matrixIssues];
    },
  }, lanes, overrides, options, personal);
}

export function normalizeAgent(id, agent) {
  // M11-8B closeout: the agentId must be a valid canonical id (closed-set
  // alphabet A-Z/a-z/0-9/._-, 1..128). This is a configuration-validity check,
  // not a Lead workflow gate — an invalid id is rejected before any
  // transcript/spawn. The error is a FIXED SAFE SHAPE: it never echoes the
  // supplied id (a malicious id could itself be sensitive or carry an
  // injection payload into logs/errors).
  if (!isValidCanonicalAgentId(id)) {
    throw new Error("registry contains an agent with an invalid id (must match [A-Za-z0-9._-], 1..128 chars)");
  }
  if (!agent.backend) {
    throw new Error(`Agent ${id} is missing backend`);
  }
  if (!agent.cwd) {
    throw new Error(`Agent ${id} is missing cwd`);
  }
  // R7-C (C-8): a non-string truthy cwd (e.g. {} / 42 / true) used to pass
  // this truthiness check and silently skip the R7-AB cwd-existence early
  // refusal downstream (src/run/dispatchInputs.js resolvePredictedDispatchCwd only
  // recognizes strings) — fail closed at the registry SSOT instead, exactly
  // like `registry validate` surfaces every other malformed entry.
  if (typeof agent.cwd !== "string") {
    throw new Error(`Agent ${id}: cwd must be a non-empty string`);
  }
  // TD-161: unknown-backend gate — closed-set membership via the
  // KNOWN_BACKENDS SSOT above (replaces the else-arm throw that used to tail
  // the per-backend chain; the field-validation branches below are unchanged
  // and together cover every member). Fixed-safe: static supported set +
  // static guidance; only the bad value itself is echoed, with control
  // characters escaped (TD-318 二, via unknownBackendGuidance).
  // rejected backend candidates (e.g. zcode → ADR-0028) are Owner decisions;
  // pointer only, never reasons here
  if (!KNOWN_BACKENDS.includes(agent.backend)) {
    throw new Error(`Agent ${id} has ${unknownBackendGuidance(agent.backend)}`);
  }
  if (agent.backend === "kimi-web") {
    // HTTP attach 型（serveUrl = `kimi web` 本地服务器
    // 基址）。tokenEnv 是 bearer token 的 env 变量名（新增字段，按既有字符串字段
    // 的校验风格：非空非空白字符串）；model.id 必填——上游缺 model 时轮次静默
    // 秒败（backend validateAgentPolicy 同样硬拒，这里是配置层的早失败面）。
    if (!agent.serveUrl) {
      throw new Error(`Agent ${id} is missing serveUrl`);
    }
    if (!agent.model?.id) {
      throw new Error(`Agent ${id} is missing model.id`);
    }
    if (typeof agent.tokenEnv !== "string" || agent.tokenEnv.trim().length === 0) {
      throw new Error(`Agent ${id}: tokenEnv is required and must be a non-blank string`);
    }
    // 决定 0074：kimiHome 可选——worker serve 的私有 KIMI_CODE_HOME（绝对路径）。声明后
    // bearer token 取自 <kimiHome>/server.token，tokenEnv 只作名字保留、不再读取。
    if (Object.prototype.hasOwnProperty.call(agent, "kimiHome") && !isValidKimiHome(agent.kimiHome)) {
      throw new Error(`Agent ${id}: kimiHome must be an absolute path (no surrounding whitespace) when present`);
    }
    // 决定 0075：serveWorkspaceDir 可选——worker serve 的工作目录（绝对路径）。声明后，
    // 派发时发现 serve 没在跑，backend 会以它为工作目录把 serve 拉起来。
    if (Object.prototype.hasOwnProperty.call(agent, "serveWorkspaceDir") && !isValidServeWorkspaceDir(agent.serveWorkspaceDir)) {
      throw new Error(`Agent ${id}: serveWorkspaceDir must be an absolute path (no surrounding whitespace) when present`);
    }
  } else if (agent.backend === "claude-code" || agent.backend === "codex") {
    // 进程式 backend：serveUrl/model 非必填（进程自带模型配置）。
    // binary 可选（默认走 PATH 里的 claude/codex）。
  } else if (agent.backend === "deepseek-acp") {
    // ADR-0031：组合面固定为 `dsh --profile acp --patch <containment>`；
    // binary 可选（缺省 dsh）。
    if (typeof agent.credentialEnv !== "string" || agent.credentialEnv.trim().length === 0) {
      throw new Error(`Agent ${id}: credentialEnv is required and must be a non-blank string`);
    }
  } else if (agent.backend === "zcode") {
    // 第 8 个 backend「zcode」（Owner 2026-10-01 批准接线）：binary 必填 = 指向
    // 桌面版捆绑 CLI zcode.cjs 的**绝对路径**（桌面更新会改安装路径——不可缺省、
    // 不猜 PATH）；model.id 必填且为上游原生 ref 形状 `<providerId>/<modelId>`
    // （恰好一个 "/"，两段非空——backend 的 validateAgentPolicy 同形状二次硬拒，
    // per-dispatch --model 覆盖也过那道门，配置层这里是早失败面）。
    if (typeof agent.binary !== "string" || agent.binary.trim().length === 0
      || !isAbsolute(agent.binary)) {
      throw new Error(
        `Agent ${id}: zcode requires binary (an absolute path to the desktop-bundled zcode.cjs — the install path drifts across desktop updates, so it must be provided by the registry)`,
      );
    }
    if (!agent.model?.id) {
      throw new Error(`Agent ${id} is missing model.id`);
    }
    if (!isZcodeModelRef(agent.model.id)) {
      throw new Error(
        `Agent ${id}: zcode model.id must be the upstream native ref shape <providerId>/<modelId> (exactly one slash, both segments non-empty, e.g. bigmodel-api/GLM-5.3)`,
      );
    }
  } else if (agent.backend === "minimax-code") {
    // minimax-code：进程式 CLI（node 起包内 cli.js；binary = 装包时用的那个 node，
    // prependArgs 可整段覆盖入口）。credentialEnv 必填——就绪检查的凭据名面
    // （WAO 只查该 env 名在不在，不读值，也不把它传给子进程）。
    // model.id / reasoning 可选（不配时用运行时自带模型与默认档位）。
    if (typeof agent.credentialEnv !== "string" || agent.credentialEnv.trim().length === 0) {
      throw new Error(`Agent ${id}: credentialEnv is required and must be a non-blank string`);
    }
    const managedFlag = findMinimaxManagedFlag(agent);
    if (managedFlag !== null) {
      throw new Error(
        `Agent ${id}: ${managedFlag} is managed by the minimax-code backend and must not appear in args/prependArgs `
        + "(the backend composes the permission mode, workspace, session and output format — a lane-level override "
        + "would silently change them, e.g. --permission full allows writes outside the worktree)",
      );
    }
  } else if (agent.backend === "antigravity-cli") {
    // antigravity-cli：进程式官方 CLI（一个 `agy` 进程 = 一轮运行）。binary 可选（缺省
    // PATH 上的 `agy`，本机可写绝对路径）；认证在系统凭据库、与 Antigravity 桌面 App 共用
    // 登录——没有 credentialEnv/tokenEnv（不读、也不要求任何 API key env）；model.id /
    // reasoning 可选（不配时用运行时自带模型与默认档位）。
    const managedFlag = findAntigravityManagedFlag(agent);
    if (managedFlag !== null) {
      throw new Error(
        `Agent ${id}: ${managedFlag} is managed by the antigravity-cli backend and must not appear in args/prependArgs `
        + "(the backend composes the sandbox flag, the per-run settings, the model/effort, the stream-json wire, "
        + "the session and the print-mode prompt entry — a lane-level override would silently change them, "
        + "e.g. --dangerously-skip-permissions bypasses the harness permission policy)",
      );
    }
  }
  // M10-pre: validate agent.waitTimeout if present (production range).
  if (agent.waitTimeout !== undefined && agent.waitTimeout !== null) {
    const wt = Number(agent.waitTimeout);
    if (!Number.isFinite(wt) || !Number.isInteger(wt) || wt < 1000 || wt > 600000) {
      throw new Error(
        `Agent ${id} has invalid waitTimeout: must be an integer in [1000, 600000], got: ${JSON.stringify(agent.waitTimeout)}`,
      );
    }
  }
  // M11-5 Package C3: systemPrompt uses OWN-PROPERTY semantics.
  //   - property ABSENT (not an own property)  → no role contract (legitimate).
  //   - own property present, value undefined / null / blank / non-string → REJECT.
  //   - own property present, non-empty trimmed string                     → legitimate.
  // Own-property semantics distinguish "field omitted" from "field set to
  // undefined" — the latter is a malformed registry entry, not "no role".
  // The error is a FIXED SAFE SHAPE: it never echoes the supplied value, a
  // path, role content, or any sentinel (a bad value could itself be sensitive
  // or inject a payload into logs).
  if (Object.prototype.hasOwnProperty.call(agent, "systemPrompt")) {
    const sp = agent.systemPrompt;
    if (typeof sp !== "string" || sp.trim().length === 0) {
      throw new Error(`Agent ${id}: systemPrompt: must be a non-empty string when present`);
    }
  }
  // M11-11C: sessionReuse policy is a closed set. A value outside the set is a
  // malformed registry entry — rejected before any transcript/spawn. Absent is
  // legitimate (agent retains current behavior). The error is a fixed safe
  // shape; it does not echo the supplied value.
  if (agent.sessionReuse !== undefined && agent.sessionReuse !== null) {
    if (!isValidSessionReuseMode(agent.sessionReuse)) {
      throw new Error(`Agent ${id}: sessionReuse must be one of the supported modes (got an unsupported value)`);
    }
  }
  // 0065（0045 §1.2 终局）：seatRole 校验删除——字段废弃，归一化结果 strip
  // （不原地删输入对象——raw 供 validate 层出弃用 advisory；sol 条款）。
  // M11-9: canonical model/reasoning policy validation + legacy normalization.
  normalizeModelPolicy(id, agent);
  const { seatRole: _retiredSeatRole, id: _ignoredEntryId, ...rest } = agent ?? {};
  return {
    ...rest,
    // id 恒为键名（已过 isValidCanonicalAgentId 校验），条目自带的 id 字段不再
    // 生效。旧展开序 { id, ...rest } 让条目值盖掉键名——agents.good = { id:
    // "evil\n[FAIL] forged" } 归一化后身份被冒用，registry list/check 按"id 已
    // 是合法键名、无需转义"的前提直接打印的文本行也随之可被伪造。
    id,
  };
}

// ===== 车道表 × 注册表：合成器的纯函数零件 =====
//
// 语义（Owner 2026-11-28 决定，取代决定 0136 的"按路径决定要不要合并"）：
//   - 一条车道的仓库事实只写在 config/lanes.json（四轴 + wiring + certification），
//     注册表只写"这台机器的差异"（laneOverrides）与自包含条目（agents）。
//   - 任何路径的注册表都与**本安装**的车道表合成；没有外来注册表自包含的例外。
//   - laneOverrides 值里出现四轴/认证字段即配置错误；agents 键与车道 id 撞名即
//     registry_migration_required。
//
// 本节全部是纯函数（除默认路径常量与默认车道表读取外零 I/O）。

/**
 * 车道表四轴本身的结构校验（纯函数）。启用合并的表必须能让四轴安全生效：
 * backend 在 KNOWN_BACKENDS 闭集、model.id 是非空字符串、model.providerID
 * 是非空字符串或 null/缺席、reasoning 是对象或缺席（effort 在
 * REASONING_EFFORTS 闭集或为 null）。缺 lanes 数组的文档由
 * validateLanesStructure 报（loadLanesConfig 会把缺席归一成空数组，区分只
 * 能在结构层做）。返回 issue 数组（空 = 通过）；条目级结构问题（lane 不是
 * 对象等）仍归 validateLanesStructure，此处跳过。
 * @param {object} lanesDoc loadLanesConfig 的产物（或同形状注入）
 * @returns {string[]}
 */
export function validateLaneAxesIssues(lanesDoc) {
  const issues = [];
  const lanes = Array.isArray(lanesDoc?.lanes) ? lanesDoc.lanes : [];
  for (const lane of lanes) {
    if (!lane || typeof lane !== "object") continue;
    const id = typeof lane.id === "string" ? lane.id : "?";
    if (!KNOWN_BACKENDS.includes(lane.backend)) {
      issues.push(`lane "${id}" 的 backend 不在已知集合（${KNOWN_BACKENDS.join("/")}）`);
    }
    if (typeof lane.model?.id !== "string" || lane.model.id.length === 0) {
      issues.push(`lane "${id}" 的 model.id 必须是非空字符串`);
    }
    const providerID = lane.model?.providerID;
    if (providerID !== undefined && providerID !== null
      && (typeof providerID !== "string" || providerID.length === 0)) {
      issues.push(`lane "${id}" 的 model.providerID 必须是非空字符串或 null`);
    }
    // b158a 修复二：reasoning 只允许对象或缺席——显式 null 也算不合法
    // （旧实现把 null 当"缺席"，与任务书"对象或缺席"不符）。
    if (lane.reasoning === null
      || (lane.reasoning !== undefined && !isPlainObjectValue(lane.reasoning))) {
      issues.push(`lane "${id}" 的 reasoning 必须是对象或缺席`);
    }
    const effort = lane.reasoning?.effort ?? null;
    if (effort !== null && !REASONING_EFFORTS.includes(effort)) {
      issues.push(`lane "${id}" 的 reasoning.effort 必须是 ${REASONING_EFFORTS.join("/")} 之一或 null`);
    }
  }
  return issues;
}

function isPlainObjectValue(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/**
 * 旧（第 158a 批）语义的按轴合并（纯函数，不改输入）：车道表四轴覆盖私有条目的
 * 对应键。**生产合成不再走它**（合成走 composeLaneEntry：整键替换）。它留给
 * 一次性迁移脚本与对拍脚本算"迁移前语义"——旧默认注册表的生效条目就是
 * mergeLaneAxes(旧条目, 车道表条目)。
 *   - 车道侧某一轴为 null 或缺席 → 合并结果不带该键（kimi 的 effort 即此形）；
 * 仅为 null 占位的容器键（model/reasoning）删空后整键移除。
 *   - 其余字段原样保留——包括 model.contextWindow 这类与四轴同级的兄弟字段。
 *   - 键序：按私有条目原序浅拷贝后赋值（既有键位不动、新键按固定序追加），
 * 同一输入的合并结果逐字节相同（JSON.stringify 稳定）。私有四轴与车道表
 * 一致时，合并结果与私有原文 JSON 相同（兼容性测试的前提）。
 * @param {object} agent 私有条目原文
 * @param {object} lane 车道表条目（已过 validateLaneAxesIssues）
 * @returns {object} 合并后的条目原文（未过 normalizeAgent）
 */
export function mergeLaneAxes(agent, lane) {
  const merged = { ...agent };
  merged.backend = lane.backend;
  const modelId = lane.model?.id ?? null;
  const providerID = lane.model?.providerID ?? null;
  if (modelId === null && providerID === null) {
    if (isPlainObjectValue(merged.model)) {
      const m = { ...merged.model };
      delete m.id;
      delete m.providerID;
      if (Object.keys(m).length === 0) delete merged.model;
      else merged.model = m;
    }
  } else {
    const m = isPlainObjectValue(agent.model) ? { ...agent.model } : {};
    if (modelId !== null) m.id = modelId;
    if (providerID !== null) m.providerID = providerID;
    else delete m.providerID;
    merged.model = m;
  }
  const effort = lane.reasoning?.effort ?? null;
  if (effort === null) {
    if (isPlainObjectValue(merged.reasoning)) {
      const r = { ...merged.reasoning };
      delete r.effort;
      if (Object.keys(r).length === 0) delete merged.reasoning;
      else merged.reasoning = r;
    }
  } else {
    const r = isPlainObjectValue(agent.reasoning) ? { ...agent.reasoning } : {};
    r.effort = effort;
    merged.reasoning = r;
  }
  return merged;
}

// 代码安装根（src/registry.js → 上一级）——车道表与 config/default.json 同根。
const CODE_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * 本安装的默认注册表路径（本函数不依赖 process.cwd()）——只回答"默认注册表在
 * 哪里"，与"要不要合并车道表"无关（任何路径都合并）。无 config 的
 * 调用方（脚本/MCP 缺省）读代码根 config/default.json 的 registry 键——相对路径
 * 按代码根解析；配置文件或键缺席时回落代码根 config/agents.json。
 * @param {string} [codeRoot] 代码根（测试注入；缺省本安装根）
 * @returns {string} 绝对路径
 */
export function pairedDefaultRegistryPath(codeRoot = CODE_ROOT) {
  const fallback = join(codeRoot, "config", "agents.json");
  try {
    const cfg = JSON.parse(readFileSync(join(codeRoot, "config", "default.json"), "utf8"));
    const declared = cfg?.registry;
    if (typeof declared !== "string" || declared.length === 0) return fallback;
    return isAbsolute(declared) ? declared : join(codeRoot, declared);
  } catch {
    return fallback;
  }
}

/** lanePolicy.<车道> 的合法键（单一清单：未知键判定与下面的覆盖禁止键共用）。 */
const LANE_POLICY_KEYS = Object.freeze(["costTier", "dispatchHold", "hideOnDashboard", "ratings", "ratedAgainst", "use"]);

/** 本机覆盖里禁止出现的键：写进覆盖即配置错误（报错点名正确位置）。 */
export const LANE_OVERRIDE_FORBIDDEN_KEYS = Object.freeze([
  "backend", "model", "reasoning", "certification", "ownerRules", "lanePolicy", ...LANE_POLICY_KEYS,
]);

/** 禁止键的归属一句话（配置错误文案共用：registryFromDoc 的抛错与 validate 的 issue）。 */
function laneOverrideKeyHomeText(key) {
  if (key === "ownerRules") return "Owner 规则只从私有注册表顶层 ownerRules 来";
  if (key === "lanePolicy" || LANE_POLICY_KEYS.includes(key)) return `${key} 只从私有注册表顶层 lanePolicy 来`;
  return "四轴与认证档位只从车道表来";
}

// ===== 个人设定：私有注册表顶层 ownerRules / lanePolicy / routes =====
//
//   "ownerRules": ["…"]  （可选；条数 ≤上限、每条非空、无控制字符、合计 ≤总预算）
//   "lanePolicy": { "<laneId>": { "costTier": 1.5, "dispatchHold": "原话", "hideOnDashboard": true,
//                                  "use": "只做会审", "ratings": { "design": { "stars": 4, "note": "…" } },
//                                  "ratedAgainst": { "backend": "…", "modelId": "…",
//                                                    "providerID": null, "effort": "high" } } }
//                        （可选；每条车道每个字段都可缺席）
// 只进车道视图与名册 join——composeLaneEntry、后端输入、运行记录、认证指纹都
// 看不到它（hideOnDashboard 只给看板 Lanes 页的额度面挑车道，藏卡不暂停）；
// 车道是否启用仍只看 laneOverrides 的键，未启用的车道也能有
// lanePolicy。坏值只降级那一处 + 一条说清位置的话，不拦派发；validate 按
// issues/infos 分报。
// ratings 稀疏（只写要评的维度），依据恒为 owner、不写；须带 ratedAgainst（四键与
// 公开画像同一判据），缺了或坏了整块不生效，某格坏了只作废那一格。

/** ownerRules 的形状纪律（提取与消费面共用）。 */
export function validOwnerRules(value) {
  return Array.isArray(value) && value.length <= OWNER_RULES_CAP
    && value.every((r) => isStr(r, 1, OWNER_RULE_MAX_CHARS) && !traitHasControlChars(r))
    && value.reduce((sum, r) => sum + r.length, 0) <= OWNER_RULES_TOTAL_MAX_CHARS;
}

/**
 * 从（已解析的）注册表文档提取个人设定——同一套判据只走一遍（纯函数，坏值不抛）。
 * @param {object} doc 注册表文档
 * @param {Set<string>|null} [laneIds] 车道表 id 集合（null=不做孤儿判定——降级
 *   句柄的宽松读取路径没有可靠的表）
 * @param {Set<string>|null} [routeLaneIds] 路线表的车道归属判定集（车道表 ∪ 私有
 *   车道；null=不做归属判定）；缺席时与 laneIds 同值
 * @returns {{ownerRules:(string[]|null), lanePolicy:object, routes:object|null,
 *   routesIssues:string[], routesInfos:string[], issues:string[], infos:string[]}}
 *   ownerRules：缺席=合法的空 `[]`；不合法=null（"读不出/不合法"与"没设"分开）。
 *   lanePolicy：条目只带通过校验的值（读取面/暂停映射直接取用，不再二次校验）；
 *   ratings 已归一成 owner 格，恒与归一的 ratedAgainst 同在。
 *   routes/routesIssues/routesInfos：派工路线表的解析结果（routesFromDoc）——独立
 *   通道，不进 laneProfiles 的观察面。
 *   issues+infos：读取面合并当观察；`registry validate` 分别进 issues 与 infos。
 */
function personalFromDoc(doc, laneIds = null, routeLaneIds = laneIds) {
  const issues = [];
  const infos = [];
  let ownerRules = [];
  if (doc.ownerRules !== undefined) {
    ownerRules = validOwnerRules(doc.ownerRules) ? [...doc.ownerRules] : null;
    if (ownerRules === null) {
      issues.push("ownerRules（私有注册表顶层）不合法——须为至多 "
        + `${OWNER_RULES_CAP} 条、每条 1–${OWNER_RULE_MAX_CHARS} 字、合计 ≤${OWNER_RULES_TOTAL_MAX_CHARS} 字且无控制字符的字符串数组，按未给（null）处理`);
    }
  }
  const lanePolicy = {};
  if (doc.lanePolicy !== undefined) {
    if (!isPlainObjectValue(doc.lanePolicy)) {
      issues.push(`lanePolicy（私有注册表顶层）必须是对象（键=车道 id，值={${LANE_POLICY_KEYS.join(", ")}}），按未给处理`);
    } else {
      for (const [id, entry] of Object.entries(doc.lanePolicy)) {
        const shownId = escapeControlChars(id);
        if (laneIds !== null && !laneIds.has(id)) {
          infos.push(`lanePolicy["${shownId}"] 不在车道表 config/lanes.json（不生效，可删）`);
        }
        if (!isPlainObjectValue(entry)) {
          issues.push(`lanePolicy["${shownId}"] 必须是对象（{${LANE_POLICY_KEYS.join(", ")}}），按未给处理`);
          continue;
        }
        const policy = {};
        for (const key of Object.keys(entry)) {
          if (!LANE_POLICY_KEYS.includes(key)) {
            infos.push(`lanePolicy["${shownId}"].${escapeControlChars(key)} 是未知键（只认 ${LANE_POLICY_KEYS.join("/")}），不生效`);
          }
        }
        if (entry.costTier !== undefined) {
          if (validCostTier(entry.costTier)) policy.costTier = entry.costTier;
          else issues.push(`lanePolicy["${shownId}"].costTier 不合法（null 或 0.5–${COST_TIER_MAX}、步长 0.5），按未给处理`);
        }
        // 原话只读一次（来源可能是带 getter 的对象——每条车道全链路恰一次校验）。
        const rawHold = entry.dispatchHold;
        if (rawHold !== undefined) {
          const hold = validDispatchHold(rawHold);
          if (hold !== null) policy.dispatchHold = hold;
          else issues.push(`lanePolicy["${shownId}"].dispatchHold 不合法（去首尾空白后非空、≤${DISPATCH_HOLD_MAX_CHARS} 字符、无控制字符或行分隔符），按未给处理`);
        }
        // 藏看板卡片只认字面 true，其余值一条 issue 按未给处理——显示偏好，不是暂停。
        const rawHide = entry.hideOnDashboard;
        if (rawHide !== undefined) {
          if (rawHide === true) policy.hideOnDashboard = true;
          else issues.push(`lanePolicy["${shownId}"].hideOnDashboard 不合法（只有字面 true 生效），按未给处理`);
        }
        const rawUse = entry.use;
        if (rawUse !== undefined) {
          const use = validUse(rawUse);
          if (use !== null) policy.use = use;
          else issues.push(`lanePolicy["${shownId}"].use 不合法（去首尾空白后 1–${USE_MAX_CHARS} 字、无控制字符），按未给处理`);
        }
        if (entry.ratings !== undefined) {
          const raErrors = ratedAgainstFieldErrors(entry.ratedAgainst);
          if (!isPlainObjectValue(entry.ratings)) {
            issues.push(`lanePolicy["${shownId}"].ratings 必须是对象（键=维度，值={stars, note}），私有评分不生效`);
          } else if (raErrors.length > 0) {
            issues.push(`lanePolicy["${shownId}"] 有 ratings 就须带合法的打分身份（${raErrors.join("、")}），私有评分不生效`);
          } else {
            policy.ratings = {};
            policy.ratedAgainst = ratedAgainstNormalized(entry.ratedAgainst);
            for (const [dim, raw] of Object.entries(entry.ratings)) {
              const where = `lanePolicy["${shownId}"].ratings["${escapeControlChars(dim)}"]`;
              if (!RATING_DIMENSIONS.includes(dim)) {
                infos.push(`${where} 是未知维度（只认 ${RATING_DIMENSIONS.join("/")}），不生效`);
                continue;
              }
              const v = validateRatingCell(isPlainObjectValue(raw) ? { ...raw, basis: "owner" } : raw);
              if (v.ok) policy.ratings[dim] = v.cell;
              else issues.push(`${where} 不合法（${v.field}），该格不生效`);
            }
          }
        }
        lanePolicy[id] = policy;
      }
    }
  }
  const routes = routesFromDoc(doc.routes, { laneIds: routeLaneIds });
  return { ownerRules, lanePolicy, routes: routes.routes, routesIssues: routes.issues, routesInfos: routes.infos, issues, infos };
}

/** 读不出时降级句柄用的固定形：ownerRules=null（"读不出"≠"没设"），读取面不得
 *  显示成"没有暂停/没有规则"。话进 issues 通道（与提取共用同一形状）。 */
function personalUnreadable() {
  return {
    ownerRules: null, lanePolicy: {},
    routes: null, routesIssues: [], routesInfos: [],
    issues: ["私有注册表读不出：ownerRules/lanePolicy 个人设定不可用"], infos: [],
  };
}

/**
 * 私有层个人设定的一次宽松读取（注册表合成失败时的降级路径用）：原文能解析就
 * 提取两键；读不出不抛，给上面的固定降级形。
 * @param {string} filePath 注册表路径
 * @returns {{ownerRules:(string[]|null), lanePolicy:object, issues:string[], infos:string[]}}
 */
function readPersonalLanePolicy(filePath) {
  try {
    const doc = safeJsonParse(readFileSync(filePath, "utf8"), "registry 文件");
    if (!isPlainObjectValue(doc)) return personalUnreadable();
    return personalFromDoc(doc, null, null);
  } catch {
    // 缺失/不可读/坏 JSON 同一固定话——不携带解析报错（可能带源文本片段）。
    return personalUnreadable();
  }
}

// ===== 派工路线表：私有注册表顶层 routes =====
//
//   "routes": {
//     "plan-review":     { "order": ["lane-a", "lane-b"], "mode": "rotate", "escalate": ["lane-x"] },
//     "worker":          { "order": ["lane-d", ["lane-e", "lane-f"]], "mode": "first", "escalate": ["lane-y"],
//                          "fallback": "plan-review" },
//     "quota": { "watchBelowPct": 42.9, "regen": { "tightAtPct": 20, "clearAtPct": 40, "surplusAbovePct": 80 },
//                "balanceStopBelow": { "CNY": 10 }, "usdToCny": 6.8 },
//     "notes": ["至多 5 句个人准则，每句不超过 200 字"]
//   }
// 用途闭集（没写的用途不算）；order 的一格是车道 id 或一组车道 id（组内取第一条能用的）；
// mode 必填且只认 first/rotate；escalate/fallback/quota/notes 可选。fallback 指向本表里
// 写了的另一个用途，不许成环。坏法分两档：
//   - 结构坏（routes 不是对象 / 条目不是对象 / mode 非法 / order 为空或格形不对 /
//     fallback 成环或指向不存在的用途）：整张路线表降级为"只陈列"（routes=null，附 issues）；
//   - 单个车道 id 不在车道表、也不在注册表私有车道里：只把它从该路线里去掉并记一条
//     issue，路线其余部分照常。
// quota 的坏字段逐个降级落回缺省（缺省公式住 application/quotaState.js）——quota 不参与
// 结构判定。quota/notes 的缺省与上限常量住这里，消费面（routePlan/quotaState）不另抄。

/** 派工路线的用途闭集（没写的用途不算；路线计算按这个顺序输出）。 */
export const ROUTE_PURPOSES = Object.freeze([
  "plan-review", "worker", "frontend-design", "image", "delivery-review",
]);

const ROUTE_MODES = Object.freeze(["first", "rotate"]);
/** notes 的条数与单条字数上限（Owner 的个人准则，只随 lanePlan 陈列）。 */
export const ROUTE_NOTES_MAX = 5;
export const ROUTE_NOTE_MAX_CHARS = 200;

/** routes.quota 的一个数字字段（0–100 的百分比；strict 的另用 finiteOf 判）。 */
const quotaPctOf = (value) => (Number.isFinite(value) && value >= 0 && value <= 100 ? value : null);
const quotaPosOf = (value) => (Number.isFinite(value) && value > 0 ? value : null);

const ROUTE_QUOTA_KEYS = Object.freeze(["watchBelowPct", "regen", "balanceStopBelow", "usdToCny"]);
const ROUTE_REGEN_KEYS = Object.freeze(["tightAtPct", "clearAtPct", "surplusAbovePct"]);

/** routes.quota 的解析：坏字段逐个降级落回缺省（缺省在 application/quotaState.js），不参与结构判定；
 *  认不得的子键进 infos（不生效，口径同 lanePolicy）。 */
function routeQuotaFromDoc(value) {
  const config = {};
  const issues = [];
  const infos = [];
  if (value === undefined) return { config, issues, infos };
  if (!isPlainObjectValue(value)) {
    issues.push(`routes.quota 必须是对象（{${ROUTE_QUOTA_KEYS.join(", ")}}），按全缺省处理`);
    return { config, issues, infos };
  }
  for (const key of Object.keys(value)) {
    if (!ROUTE_QUOTA_KEYS.includes(key)) infos.push(`routes.quota.${escapeControlChars(key)} 是未知键（只认 ${ROUTE_QUOTA_KEYS.join("/")}），不生效`);
  }
  if (value.watchBelowPct !== undefined) {
    const pct = quotaPctOf(value.watchBelowPct);
    if (pct !== null) config.watchBelowPct = pct;
    else issues.push("routes.quota.watchBelowPct 不合法（0–100 的数），按缺省处理");
  }
  if (value.regen !== undefined) {
    if (isPlainObjectValue(value.regen)) {
      const regen = {};
      for (const key of Object.keys(value.regen)) {
        if (!ROUTE_REGEN_KEYS.includes(key)) infos.push(`routes.quota.regen.${escapeControlChars(key)} 是未知键（只认 ${ROUTE_REGEN_KEYS.join("/")}），不生效`);
      }
      for (const key of ROUTE_REGEN_KEYS) {
        if (value.regen[key] === undefined) continue;
        const pct = quotaPctOf(value.regen[key]);
        if (pct !== null) regen[key] = pct;
        else issues.push(`routes.quota.regen.${key} 不合法（0–100 的数），按缺省处理`);
      }
      if (Object.keys(regen).length > 0) config.regen = regen;
    } else issues.push("routes.quota.regen 必须是对象（{" + ROUTE_REGEN_KEYS.join(", ") + "}），按缺省处理");
  }
  if (value.balanceStopBelow !== undefined) {
    if (isPlainObjectValue(value.balanceStopBelow)) {
      const stop = {};
      for (const [currency, threshold] of Object.entries(value.balanceStopBelow)) {
        const pos = quotaPosOf(threshold);
        if (currency.length > 0 && pos !== null) stop[currency] = pos;
        else issues.push(`routes.quota.balanceStopBelow["${escapeControlChars(currency)}"] 不合法（非空币种键 + 大于 0 的数），该条按缺省处理`);
      }
      if (Object.keys(stop).length > 0) config.balanceStopBelow = stop;
    } else issues.push("routes.quota.balanceStopBelow 必须是对象（键=币种，值=大于 0 的数），按缺省处理");
  }
  if (value.usdToCny !== undefined) {
    const rate = quotaPosOf(value.usdToCny);
    if (rate !== null) config.usdToCny = rate;
    else issues.push("routes.quota.usdToCny 不合法（大于 0 的数），按缺省处理");
  }
  return { config, issues, infos };
}

/** 路线表的一格：车道 id 或车道 id 数组（组）。返回 [ids]（去掉不在车道集里的 id），
 *  格形不对给 { bad: true }。 */
function routeCellOf(cell, where, laneIds, issues) {
  if (typeof cell === "string") {
    if (cell.length === 0) {
      issues.push(`${where} 的格不能是空字符串`);
      return { bad: true };
    }
    if (laneIds !== null && !laneIds.has(cell)) {
      issues.push(`${where} 的车道 "${escapeControlChars(cell)}" 不在车道表也不在注册表私有车道，去掉`);
      return { ids: [] };
    }
    return { ids: [cell] };
  }
  if (Array.isArray(cell) && cell.length > 0 && cell.every((id) => typeof id === "string")) {
    const ids = cell.filter((id) => {
      if (id.length === 0) {
        issues.push(`${where} 的格里有空字符串车道 id`);
        return false;
      }
      if (laneIds !== null && !laneIds.has(id)) {
        issues.push(`${where} 的车道 "${escapeControlChars(id)}" 不在车道表也不在注册表私有车道，去掉`);
        return false;
      }
      return true;
    });
    return { ids };
  }
  issues.push(`${where} 的格必须是车道 id 或车道 id 数组`);
  return { bad: true };
}

/**
 * 从（已解析的）注册表文档提取派工路线表——纯函数，坏值不抛。
 * @param {object} value 注册表顶层的 routes 值（undefined=没写）
 * @param {object} [opts]
 * @param {Set<string>|null} [opts.laneIds] 合法车道 id 集（车道表 ∪ 注册表私有车道）；
 *   null=做不了归属判定（降级句柄的宽松读取），只查结构不查车道归属
 * @returns {{routes: object|null, issues: string[], infos: string[]}}
 *   routes：null=没写或整表降级（"读不出/写坏"与"没写"都走 null，靠 issues 区分）；
 *   非 null 时 = { purposes: { <用途>: { order: string[][], mode, escalate: string[], fallback: string|null } },
 *   quota: object, notes: string[] }——order 的格只带合法车道 id（可被清空）。
 */
export function routesFromDoc(value, { laneIds = null } = {}) {
  const issues = [];
  const infos = [];
  if (value === undefined) return { routes: null, issues, infos };
  if (!isPlainObjectValue(value)) {
    issues.push(`routes（私有注册表顶层）必须是对象（键=用途 ${ROUTE_PURPOSES.join("/")}，另有 quota 与 notes），整张按未给处理`);
    return { routes: null, issues, infos };
  }
  const quota = routeQuotaFromDoc(value.quota);
  issues.push(...quota.issues);
  infos.push(...quota.infos);
  let notes = [];
  if (value.notes !== undefined) {
    const ok = Array.isArray(value.notes) && value.notes.length <= ROUTE_NOTES_MAX
      && value.notes.every((n) => isStr(n, 1, ROUTE_NOTE_MAX_CHARS) && !traitHasControlChars(n));
    if (ok) notes = [...value.notes];
    else issues.push(`routes.notes 不合法（须为至多 ${ROUTE_NOTES_MAX} 条、每条 1–${ROUTE_NOTE_MAX_CHARS} 字且无控制字符的字符串数组），按未给处理`);
  }
  const purposes = {};
  const fallbacks = new Map();
  let structuralBad = false;
  for (const [key, entry] of Object.entries(value)) {
    if (key === "quota" || key === "notes") continue;
    if (!ROUTE_PURPOSES.includes(key)) {
      infos.push(`routes["${escapeControlChars(key)}"] 不是已知用途（只认 ${ROUTE_PURPOSES.join("/")}），不生效`);
      continue;
    }
    const where = `routes["${key}"]`;
    if (!isPlainObjectValue(entry)) {
      issues.push(`${where} 必须是对象（{order, mode, …}），整张路线表按未给处理`);
      structuralBad = true;
      continue;
    }
    for (const subKey of Object.keys(entry)) {
      if (!["order", "mode", "escalate", "fallback"].includes(subKey)) {
        infos.push(`${where}.${escapeControlChars(subKey)} 是未知键（只认 order/mode/escalate/fallback），不生效`);
      }
    }
    if (!ROUTE_MODES.includes(entry.mode)) {
      issues.push(`${where}.mode 不合法（只认 ${ROUTE_MODES.join("/")}），整张路线表按未给处理`);
      structuralBad = true;
      continue;
    }
    if (!Array.isArray(entry.order) || entry.order.length === 0) {
      issues.push(`${where}.order 不能为空（至少一格），整张路线表按未给处理`);
      structuralBad = true;
      continue;
    }
    const order = [];
    for (const cell of entry.order) {
      const parsed = routeCellOf(cell, where, laneIds, issues);
      if (parsed.bad) { structuralBad = true; break; }
      if (parsed.ids.length > 0) order.push(parsed.ids); // 全组不认识：格清空（不算结构坏）
    }
    let escalate = [];
    if (entry.escalate !== undefined) {
      if (!Array.isArray(entry.escalate) || !entry.escalate.every((id) => typeof id === "string" && id.length > 0)) {
        issues.push(`${where}.escalate 不合法（须为非空字符串数组），去掉`);
      } else {
        escalate = entry.escalate.flatMap((id) => routeCellOf(id, `${where}.escalate`, laneIds, issues).ids ?? []);
      }
    }
    if (entry.fallback !== undefined
      && (typeof entry.fallback !== "string" || !ROUTE_PURPOSES.includes(entry.fallback)
        || !Object.prototype.hasOwnProperty.call(value, entry.fallback))) {
      issues.push(`${where}.fallback 不合法（须为路线表里写了的另一个用途），整张路线表按未给处理`);
      structuralBad = true;
      continue;
    }
    if (entry.fallback !== undefined) fallbacks.set(key, entry.fallback);
    purposes[key] = { order, mode: entry.mode, escalate, fallback: entry.fallback ?? null };
  }
  // fallback 成环（含指向自己）：整张降级。闭集至多 5 个用途，沿链走一圈必见重复。
  for (const start of fallbacks.keys()) {
    const seen = new Set();
    let at = start;
    while (fallbacks.has(at) && !seen.has(at)) {
      seen.add(at);
      at = fallbacks.get(at);
    }
    if (seen.has(at)) {
      const chain = [...seen];
      issues.push(`routes 的 fallback 成环（${chain.slice(chain.indexOf(at)).join(" → ")} → ${at}），整张路线表按未给处理`);
      structuralBad = true;
      break;
    }
  }
  if (structuralBad) return { routes: null, issues, infos };
  return { routes: { purposes, quota: quota.config, notes }, issues, infos };
}

// ===== TD-388：生效条目键清单（写了 WAO 不读的键 → validate INFO） =====
//
// "读"的口径：派发、运行、续接、就绪探测、认证或 registry validate/
// normalizeAgent 的校验会读它并据以行事（值被消费或据以拒绝）。只在展示、
// 清单回显里出现的不算（如 `registry list` 回显的条目 certification）；通用
// 形状守卫（validateEffectiveEntryIssues 对任意键的数组/对象形状检查）不算。
// 注释 = 读者（文件即可）。改后端取字段的代码时同步改这里；validateRegistryBlocks
// 对写了清单外键的条目给 INFO（不生效提示，与退役覆盖同类，不进 issues）。
const COMMON_ENTRY_KEYS = Object.freeze({
  backend: "registry.js normalizeAgent 闭集门 + backends/factory.js 构造分发",
  cwd: "registry.js normalizeAgent + runManager 派发 cwd 门 + 各 backend 的 spawn/会话工作目录",
  model: "registry.js normalizeModelPolicy + 各 backend validateAgentPolicy + runManager 覆盖",
  reasoning: "registry.js normalizeModelPolicy + 各 backend validateAgentPolicy + runManager 覆盖",
  provider: "registry.js normalizeModelPolicy（非 null 即拒）",
  waitTimeout: "application/timeoutPolicy.js（runManager/runDispatch 派发时限）",
  silentTimeout: "run/run.js spawn 等待策略（options > agent > config 链，静默早失败）",
  tokenBudget: "run/run.js token 预算硬闸门 + commands/registry.js capabilityCrossCheckWarnings（能力交叉提示）",
  tokenBudgetMultiplier: "run/run.js token 预算硬闸门（百分比，缺省 100）",
  isolation: "runManager.js dispatchRun resolveIsolation（isolate flag > agent.isolation > config default）",
  systemPrompt: "runManager/runDispatch 角色合同源 + application/registryEntryValidate.js 校验加载",
  sessionReuse: "registry.js normalizeAgent 闭集 + dispatchResolution.effectiveSessionReuse 续接路由（控制面键）",
  scorecard: "runManager.resolveScorecardRules（registry.js validateEffectiveEntryIssues 校验形状）",
});

// 各后端在公共键之外多读的键（每个 KNOWN_BACKENDS 成员都必须有一项，哪怕为空）。
// EXPORTED（与 KNOWN_BACKENDS 同一纪律：消费者对这一份清单做断言，零漂移）。
export const BACKEND_EXTRA_ENTRY_KEYS = Object.freeze({
  "claude-code": Object.freeze({
    args: "claudeCode.js buildArgs（CLI flag 透传）",
    prependArgs: "backends/processBackend.js resolveInvocationPrefix",
    binary: "backends/processBackend.js resolveInvocationPrefix",
    env: "claudeCode.js spawn 反设剥离 + backends/processBackend.js 子进程 env",
  }),
  // codex 不读 args：buildArgs 自拼 exec 命令行（codex.js）。
  "codex": Object.freeze({
    prependArgs: "backends/processBackend.js resolveInvocationPrefix",
    binary: "backends/processBackend.js resolveInvocationPrefix",
    env: "backends/processBackend.js 子进程 env",
  }),
  "deepseek-acp": Object.freeze({
    args: "backends/deepSeekAcp.js _buildArgs",
    binary: "backends/deepSeekAcp.js _compileInvocation（缺省 dsh）",
    credentialEnv: "envPolicy.js requiredCredentialNames（registry.js normalizeAgent 必填）",
    env: "backends/deepSeekAcp.js assertPermissionModeEnv + 子进程 env",
  }),
  // kimi-web 不读 env/args/prependArgs/binary：HTTP attach，无子进程、无命令行。
  "kimi-web": Object.freeze({
    serveUrl: "backends/kimiWeb.js 各 REST 端点基址（registry.js normalizeAgent 必填）",
    tokenEnv: "backends/kimiWeb.js resolveBearerToken + envPolicy.js requiredCredentialNames（normalizeAgent 必填）",
    kimiHome: "envPolicy.js kimiServerTokenFile + backends/kimiWeb.js ensureServe（normalizeAgent 校验形状）",
    serveWorkspaceDir: "backends/kimiWeb.js ensureServe（normalizeAgent 校验形状）",
  }),
  // zcode 的 args/prependArgs 只在 validateAgentPolicy 里被读（非空即拒）。
  "zcode": Object.freeze({
    args: "backends/zcode.js validateAgentPolicy（非空即拒）",
    prependArgs: "backends/zcode.js validateAgentPolicy（非空即拒）",
    binary: "backends/zcode.js requireZcodeBinary（app-server 入口）",
    env: "backends/zcode.js probeZcodeMachineWiring + 子进程 env",
  }),
  // minimax-code：args 是 ad-hoc CLI 旗标透传（如 --no-ptc；托管旗标在下面被拒）；
  // binary = 起包内 cli.js 的 node 可执行文件（必须是装包时用的那个 node），
  // prependArgs 可整段覆盖入口（装包位置不在 npm 全局前缀时用；缺省由 backend 发现
  // 包内 cli.js）；env 是本机私有数据目录/区域；credentialEnv 是 key env 名（normalize 必填）。
  "minimax-code": Object.freeze({
    args: "backends/minimaxCode.js buildArgs（CLI flag 透传；托管旗标由 registry.js 拒绝）",
    prependArgs: "backends/minimaxCode.js resolveInvocationPrefix（整段覆盖入口）",
    binary: "backends/minimaxCode.js resolveInvocationPrefix（node 可执行文件：装包时用的那个 node；缺省 PATH 上的 node，绝不用 WAO 的 process.execPath）",
    env: "backends/minimaxCode.js probeMachineWiring + 子进程 env",
    credentialEnv: "envPolicy.js requiredCredentialNames（registry.js normalizeAgent 必填；值不传给子进程）",
  }),
  // antigravity-cli：args 是 ad-hoc CLI 旗标透传（托管旗标在 normalizeAgent 被拒）；
  // binary 是 agy 可执行文件（缺省 PATH；本机常写绝对路径）；env 是车道可加的子进程
  // 变量（AGY_CLI_DISABLE_AUTO_UPDATE 由控制面固定注入，车道覆盖不了）。
  "antigravity-cli": Object.freeze({
    args: "backends/antigravityCli.js buildArgs（CLI flag 透传；托管旗标由 registry.js 拒绝）",
    prependArgs: "backends/processBackend.js resolveInvocationPrefix",
    binary: "backends/processBackend.js resolveInvocationPrefix（agy 可执行文件；缺省 PATH 上的 agy）",
    env: "backends/processBackend.js 子进程 env",
  }),
});

/**
 * 一个后端的生效条目键清单（TD-388；公共键 + 该后端多读的键）。
 * @param {string} backend KNOWN_BACKENDS 成员
 * @returns {string[]|null} 键名数组；backend 不在清单（不在 KNOWN_BACKENDS）时 null
 */
export function entryKeysOfBackend(backend) {
  const extras = BACKEND_EXTRA_ENTRY_KEYS[backend];
  if (!extras) return null;
  return Object.freeze([...Object.keys(COMMON_ENTRY_KEYS), ...Object.keys(extras)]);
}

/**
 * TD-388：一个条目里 WAO 不读的键（纯函数）。跳过：`_` 开头的注释键、
 * skipKeys（覆盖里的四轴/档位——LANE_OVERRIDE_FORBIDDEN_KEYS 已是 issue）、
 * seatRole（弃用 advisory 在 commands/registry.js）、条目自带的 id——
 * normalizeAgent 恒以键名为 id（registry.js 归一化 strip），但值与键名不一致时
 * commands/registry.js 已有专门 warning（不重复报），一致时无任何提示、照常报。
 * @param {object} value 条目原文
 * @param {string[]} allowedKeys 该 backend 的键清单
 * @param {string[]} skipKeys 已有专门报错、不在本检查重复的键
 * @param {string} id 条目键名（id 字段去重比对用）
 * @returns {string[]}
 */
function unreadEntryKeys(value, allowedKeys, skipKeys, id) {
  return Object.keys(value).filter((key) => {
    if (key.startsWith("_")) return false;
    if (skipKeys.includes(key)) return false;
    if (key === "seatRole") return false;
    if (key === "id"
      && Object.prototype.hasOwnProperty.call(value, "id")
      && value.id !== id) return false;
    return !allowedKeys.includes(key);
  });
}

/**
 * TD-388：一条条目的"写了不生效"INFO 文案（纯函数；无不读键时 null）。
 * 键名与条目 id 过 escapeControlChars（控制字符换成可见转义，不能伪造一行）。
 */
function unreadEntryKeyInfo(prefix, backendLabel, value, allowedKeys, skipKeys, id) {
  const unread = unreadEntryKeys(value, allowedKeys, skipKeys, id);
  if (unread.length === 0) return null;
  const shown = unread.map((key) => `"${escapeControlChars(key)}"`).join("、");
  return `${prefix} 里的键 ${shown} WAO 不读，写了不生效（${backendLabel}读的键：${allowedKeys.join("、")}；以 _ 开头的键当注释）`;
}

function registryConfigShapeError(message) {
  return new Error(`registry_config_invalid: ${message}`);
}

/**
 * agents 键与车道 id 撞名：按文件形状给处置（旧格式提示迁移，新格式提示改名）。
 * 错误码沿用 registry_migration_required（第二段不再改码名）。
 * @param {string[]} ids
 * @param {boolean} legacyFormat
 * @param {string} [registryPath] 文件入口传入；不是本安装默认注册表时，迁移命令
 *   带 `--registry <该文件>`（照抄才迁对文件）。
 */
export function registryMigrationRequiredError(ids, legacyFormat, registryPath) {
  const shown = ids.slice(0, 5).map(escapeControlChars).join(", ");
  const more = ids.length > 5 ? `（共 ${ids.length} 条）` : "";
  const defaultPath = pairedDefaultRegistryPath();
  const isDefault = typeof registryPath === "string"
    && (process.platform === "win32"
      ? resolve(registryPath).toLowerCase() === resolve(defaultPath).toLowerCase()
      : resolve(registryPath) === resolve(defaultPath));
  const registryArg = typeof registryPath === "string" && !isDefault
    ? ` --registry "${escapeControlChars(registryPath)}"`
    : "";
  const guidance = legacyFormat
    ? "这份注册表还是旧格式（没有 laneOverrides），车道键仍留在 agents 里——"
      + `运行一次性迁移：node scripts/wao-node.cjs scripts/migration/registry-lane-overrides.mjs${registryArg} --apply`
    : "这份注册表已是新格式，撞名的是后来新增的车道——把试验条目改名（连同它认证矩阵行的 agentId 一起改），"
      + "自包含条目永远不与车道表合并";
  return new Error(
    `registry_migration_required: agents 里的键与车道表 config/lanes.json 的车道 id 撞名：${shown}${more}。${guidance}`,
  );
}

/**
 * 一条车道的仓库默认接线（wiring；缺省 {}）。白名单与形状由
 * validateLanesStructure（dispatchResolution.js）校验——这里只读。
 */
function laneWiringOf(lane) {
  return isPlainObjectValue(lane?.wiring) ? lane.wiring : {};
}

/**
 * 单个生效条目的硬校验（`registry validate` 与一次性迁移共用同一套——迁移写出
 * 的文件必须当场过正式校验，不能"迁完再被 validate 拒"）。
 *
 * 覆盖 registry validate 的硬检查：条目是对象、backend 闭集、cwd 必填、scorecard
 * 规则形状、args/prependArgs 数组、env {string:string} 且不含 secret-like 键名，
 * 最后跑一遍 normalizeAgent（其余 backend 专属校验在它内部）。不含 warning 面
 * （seatRole/id/台账 advisory 只属 CLI 展示）。
 *
 * @param {string} id 条目键名
 * @param {object} entry 生效条目（未规范化）
 * @returns {string[]} issue 列表（空=通过）
 */
export function validateEffectiveEntryIssues(id, entry) {
  const issues = [];
  if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
    return ["条目内容不是对象"];
  }
  if (!entry.backend) {
    issues.push("missing backend");
  } else if (!KNOWN_BACKENDS.includes(entry.backend)) {
    issues.push(unknownBackendGuidance(entry.backend));
  }
  if (!entry.cwd) {
    issues.push("missing cwd");
  }
  if (entry.scorecard) {
    const rules = entry.scorecard.rules ?? {};
    if (rules.requireCommands !== undefined && !Array.isArray(rules.requireCommands)) {
      issues.push("scorecard.rules.requireCommands must be an array");
    }
    if (rules.requireFiles !== undefined && !Array.isArray(rules.requireFiles)) {
      issues.push("scorecard.rules.requireFiles must be an array");
    }
    if (rules.requireEvidence !== undefined && typeof rules.requireEvidence !== "boolean") {
      issues.push("scorecard.rules.requireEvidence must be boolean");
    }
  }
  if (entry.args !== undefined && !Array.isArray(entry.args)) {
    issues.push("args must be an array");
  }
  if (entry.prependArgs !== undefined && !Array.isArray(entry.prependArgs)) {
    issues.push("prependArgs must be an array");
  }
  if (entry.env !== undefined) {
    if (typeof entry.env !== "object" || entry.env === null || Array.isArray(entry.env)) {
      issues.push("env must be an object");
    } else {
      for (const [k, v] of Object.entries(entry.env)) {
        if (isSecretEnvName(k)) {
          issues.push(`env.${escapeControlChars(k)} is secret-like; configure an inherited provider credential channel instead`);
        }
        if (typeof v !== "string") {
          issues.push(`env.${escapeControlChars(k)} value must be a string`);
        }
      }
    }
  }
  try {
    normalizeAgent(id, entry);
  } catch (e) {
    // 坏 backend 已单独报过（同一指路文案），不重复。
    if (e.message !== `Agent ${id} has ${unknownBackendGuidance(entry.backend)}`) {
      issues.push(e.message);
    }
  }
  return issues;
}

/**
 * 注册表两块的形状/归属校验（纯函数；`registry validate` 与 doctor 的退役覆盖
 * 诊断共用，不造第二套）。返回 {issues, infos}：
 *   - issues（配置错误）：两块不是对象、覆盖值不是对象、覆盖里出现四轴/认证字段
 *     或个人设定（ownerRules/lanePolicy 及其子键）、agents 键
 *     与车道 id 撞名（registry_migration_required）、ownerRules/lanePolicy 两键
 *     坏值、认证矩阵行指向车道或不在 agents 里、一个自包含条目多行；
 *   - infos（不生效、可删）：laneOverrides 键不在车道表——今天它不生效，派发它
 *     得 unknown_lane；写了该条目 backend 键清单（TD-388，见
 *     COMMON_ENTRY_KEYS/BACKEND_EXTRA_ENTRY_KEYS）之外的键（注释键、
 *     已有专门提示的四轴/档位/seatRole 与 id 不一致除外）。
 * @param {object} doc 注册表文档
 * @param {object} [lanesDoc] 车道表（缺席 = 本安装 config/lanes.json）
 * @returns {{issues: string[], infos: string[]}}
 */
export function validateRegistryBlocks(doc, lanesDoc, options = {}) {
  const lanes = resolveLanesDoc(lanesDoc);
  const issues = [];
  const infos = [];
  if (!isPlainObjectValue(doc)) {
    // 文件根必须是对象：[]、null、字符串是配置错误，不是"空注册表"。
    return { issues: ["注册表顶层必须是对象（{laneOverrides: {...}, agents: {...}}）——空数组/null/字符串都不行"], infos };
  }
  const root = doc;
  const laneIds = new Set(
    (Array.isArray(lanes.lanes) ? lanes.lanes : [])
      .map((lane) => (lane && typeof lane.id === "string" ? lane.id : null))
      .filter((id) => id !== null),
  );
  const overridesRaw = root.laneOverrides;
  const agentsRaw = root.agents;
  if (overridesRaw !== undefined && !isPlainObjectValue(overridesRaw)) {
    issues.push("laneOverrides 必须是对象（键=车道 id，值=本机差异）");
  }
  if (agentsRaw !== undefined && !isPlainObjectValue(agentsRaw)) {
    issues.push("agents 必须是对象（键=条目 id，值=自包含条目）");
  }
  const overrides = isPlainObjectValue(overridesRaw) ? overridesRaw : {};
  const agents = isPlainObjectValue(agentsRaw) ? agentsRaw : {};
  for (const [id, value] of Object.entries(overrides)) {
    if (!isPlainObjectValue(value)) {
      issues.push(`laneOverrides["${escapeControlChars(id)}"] 必须是对象`);
      continue;
    }
    for (const key of Object.keys(value)) {
      if (LANE_OVERRIDE_FORBIDDEN_KEYS.includes(key)) {
        issues.push(`laneOverrides["${escapeControlChars(id)}"] 含 "${key}"——${laneOverrideKeyHomeText(key)}`);
      }
    }
    if (!laneIds.has(id)) {
      infos.push(`laneOverrides["${escapeControlChars(id)}"] 不在车道表 config/lanes.json（车道表已不再提供，可删；这条不生效，派发它得到 unknown_lane）`);
    }
  }
  const colliding = Object.keys(agents).filter((id) => laneIds.has(id));
  if (colliding.length > 0) {
    issues.push(registryMigrationRequiredError(colliding, !Object.prototype.hasOwnProperty.call(root, "laneOverrides"), options.registryPath).message);
  }
  // 私有层个人设定两键（ownerRules/lanePolicy/routes）：同一套判据的提取结果按通道
  // 分报——坏值进 issues，孤儿 id 与未知子键进 INFO（不生效，与孤儿覆盖同类）。
  const personal = personalFromDoc(
    root,
    laneIds,
    new Set([...laneIds, ...Object.keys(agents)]),
  );
  issues.push(...personal.issues);
  infos.push(...personal.infos);
  issues.push(...personal.routesIssues);
  infos.push(...personal.routesInfos);
  // TD-388：写了 WAO 不读的键 → 每条目一条 INFO（不生效提示；不进 issues，
  // 不改 valid/退出码）。跳过的形状见 unreadEntryKeys 注释；车道 id 不在车道表的
  // 覆盖已有 unknown_lane INFO、backend 不在闭集的条目别处已报——都不重复。
  const lanesById = new Map(
    (Array.isArray(lanes.lanes) ? lanes.lanes : [])
      .filter((lane) => lane && typeof lane === "object")
      .map((lane) => [lane.id, lane]),
  );
  for (const [id, value] of Object.entries(overrides)) {
    if (!isPlainObjectValue(value)) continue;
    if (!laneIds.has(id)) continue;
    const backend = lanesById.get(id)?.backend;
    if (typeof backend !== "string" || !KNOWN_BACKENDS.includes(backend)) continue;
    const info = unreadEntryKeyInfo(
      `laneOverrides["${escapeControlChars(id)}"]`,
      `${backend} 车道`,
      value,
      entryKeysOfBackend(backend),
      LANE_OVERRIDE_FORBIDDEN_KEYS,
      id,
    );
    if (info !== null) infos.push(info);
  }
  for (const [id, agent] of Object.entries(agents)) {
    if (!isPlainObjectValue(agent)) continue;
    if (!isValidCanonicalAgentId(id)) continue; // 非法键名不回显（TD-317 纪律）
    const backend = agent.backend;
    if (typeof backend !== "string" || !KNOWN_BACKENDS.includes(backend)) continue;
    const info = unreadEntryKeyInfo(
      `agents["${escapeControlChars(id)}"]`,
      `${backend} 条目`,
      agent,
      entryKeysOfBackend(backend),
      [],
      id,
    );
    if (info !== null) infos.push(info);
  }
  const matrix = Array.isArray(root.certification?.matrix) ? root.certification.matrix : [];
  const rowsPerAgent = new Map();
  for (const row of matrix) {
    if (!isPlainObjectValue(row) || typeof row.agentId !== "string") {
      issues.push("certification.matrix 行必须是带 agentId 的对象");
      continue;
    }
    if (laneIds.has(row.agentId)) {
      issues.push(`certification.matrix 行指向车道 "${row.agentId}"——车道 case 只从车道表来（drills 由 certification.profile 推出），删掉这行`);
      continue;
    }
    if (!Object.prototype.hasOwnProperty.call(agents, row.agentId)) {
      issues.push(`certification.matrix 行指向不在 agents 里的条目 "${escapeControlChars(row.agentId)}"（悬空行，删掉它）`);
      continue;
    }
    rowsPerAgent.set(row.agentId, (rowsPerAgent.get(row.agentId) ?? 0) + 1);
  }
  for (const [id, count] of rowsPerAgent) {
    if (count > 1) {
      issues.push(`自包含条目 "${escapeControlChars(id)}" 有 ${count} 行 certification.matrix（每个自包含条目至多一行）`);
    }
  }
  return { issues, infos };
}

/**
 * 合成一条生效车道条目（纯函数）：
 *   车道四轴（backend / model{id,providerID?} / reasoning{effort}?）+ 车道 wiring，
 *   再用本机覆盖 laneOverrides[id] 的顶层键**整键替换**（env/args 也整键——`"args": []`
 *   就是清空默认参数）。
 *   - effort 为 null 或 model.providerID 为 null 时，生效条目里不出现对应键
 *     （kimi 没有 reasoning，即此形）。
 *   - cwd 两边都没写时补 "."。
 * @param {object} lane 车道表条目
 * @param {object} [override] laneOverrides[id]（已过形状校验）
 * @returns {object} 生效条目原文（未过 normalizeAgent）
 */
export function composeLaneEntry(lane, override = {}) {
  const merged = { ...laneWiringOf(lane), ...(isPlainObjectValue(override) ? override : {}) };
  merged.backend = lane.backend;
  const model = {};
  if (typeof lane.model?.id === "string" && lane.model.id.length > 0) model.id = lane.model.id;
  if (typeof lane.model?.providerID === "string" && lane.model.providerID.length > 0) {
    model.providerID = lane.model.providerID;
  }
  merged.model = model;
  const effort = lane.reasoning?.effort ?? null;
  if (effort !== null) merged.reasoning = { effort };
  else delete merged.reasoning;
  // cwd 只在两边都没有这个键时补 "."。显式的 42/null/"" 原样交给 normalizeAgent，
  // 照旧拒绝（补充规定：不静默改写错值）。
  if (!Object.prototype.hasOwnProperty.call(merged, "cwd")) merged.cwd = ".";
  return merged;
}

/**
 * b158a 修复一：启用合并的车道表可用性校验（纯校验、抛具名错误）。生效视图与
 * "fork 之前就要拒绝"的派发面（resume runner 的父进程）共用这一份判据——
 * 结构校验未过（ok !== true）、文件缺失或不可读（sha256 为 null）、四轴本身
 * 不合法，都抛 lanes_merge_unavailable 并指向 config/lanes.json。
 * @param {object} lanesDoc loadLanesConfig 的产物（非 null）
 * @throws {Error} lanes_merge_unavailable
 */
export function assertLanesMergeDocUsable(lanesDoc) {
  const problems = [];
  if (lanesDoc.ok !== true) {
    const structural = Array.isArray(lanesDoc.issues) ? lanesDoc.issues : [];
    problems.push(`结构校验未过（${structural.length} 项 issue）`);
  }
  if (lanesDoc.sha256 === null || lanesDoc.sha256 === undefined) {
    problems.push("文件缺失或不可读");
  }
  const axesIssues = validateLaneAxesIssues(lanesDoc);
  if (axesIssues.length > 0) problems.push(`四轴不合法（${axesIssues.length} 项 issue）`);
  if (problems.length > 0) {
    const detail = [
      ...(Array.isArray(lanesDoc.issues) ? lanesDoc.issues.slice(0, 3) : []),
      ...axesIssues.slice(0, 3),
    ].map(escapeControlChars).join("；");
    throw new Error(
      `lanes_merge_unavailable: 车道表 config/lanes.json 不可用（${problems.join("；")}）`
      + `${detail ? `——${detail}` : ""}。车道条目的四轴（backend/model.id/`
      + `model.providerID/reasoning.effort）只从车道表取，不能回退私有注册表里的`
      + `旧值；修复 config/lanes.json 后重试`,
    );
  }
  return lanesDoc;
}

/**
 * model 政策的字段级相等（b158a 续修修订；修复一改递归）：**每一层**键序无关、
 * 每一层 null ≡ 缺键、数组保持顺序、标量逐值比。取代 runContinue 对整个
 * model 的 JSON.stringify 整串比较——同一字段集合以不同嵌套键序写出的两份
 * model 不再误判 worker_configuration_changed。
 * @param {*} a
 * @param {*} b
 * @returns {boolean}
 */
export function modelPolicyEqual(a, b) {
  const left = a ?? null;
  const right = b ?? null;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    return left.every((item, i) => modelPolicyEqual(item, right[i]));
  }
  if (isPlainObjectValue(left) || isPlainObjectValue(right)) {
    if (!isPlainObjectValue(left) || !isPlainObjectValue(right)) return false;
    const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
    for (const key of keys) {
      if (!modelPolicyEqual(left[key], right[key])) return false;
    }
    return true;
  }
  return left === right;
}

/**
 * R23-C §5: half-migration visibility for certification records.
 *
 * A reliability-summary worker record written before R23-C lacks BOTH new
 * fields:
 *   - providerKey        (identity dimension #4 — retained field, always
 *                        null since decision 0106; disk records may still
 *                        carry pre-0106 strings)
 *   - lastFullHealthyRunAt (full-scope-only freshness basis; the dispatch
 *                        gate falls back to lastHealthyRunAt while absent)
 *
 * This helper states that fact as NON-BLOCKING advisories (validate output —
 * the registry entry itself is valid; only its certification ledger predates
 * the schema). Tri-state discipline, same as matchedCertRecord consumes:
 *   - field ABSENT (undefined)          → legacy record → advisory.
 *   - field present as null             → observed fact (no derivable provider
 *                                         / never full-scope green) → MIGRATED,
 *                                         no advisory.
 *   - field present as a string         → migrated → no advisory.
 * No record at all (never certified) → no advisory — there is no ledger to
 * migrate.
 *
 * Pure: takes the raw worker record object (or undefined), returns string[]
 * WITHOUT the agent-id prefix — callers render as `⚠ ${id}: ${msg}`, matching
 * the existing registry-validate warning convention. Never echoes record
 * values (disk data may be tampered).
 *
 * @param {object|undefined} workerRecord — one entry of summary.workers
 * @returns {string[]}
 */
export function certMigrationAdvisories(workerRecord) {
  const advisories = [];
  if (!workerRecord || typeof workerRecord !== "object") return advisories;
  if (workerRecord.providerKey === undefined) {
    advisories.push("认证记录缺少 providerKey（R23-C 第 4 身份维）——legacy 台账，该维度暂不参与比对；重跑 reliability 认证后自动补全");
  }
  if (workerRecord.lastFullHealthyRunAt === undefined) {
    advisories.push("认证记录缺少 lastFullHealthyRunAt（R23-C 全量新鲜度判据）——派发门暂回落 lastHealthyRunAt；重跑全量认证后切换");
  }
  return advisories;
}
// ===== 车道画像（config/lane-traits.json）：解析与形状校验（core）=====
//
// 为什么在 core：注册表句柄是同一次合成里唯一承载"车道表 × 画像 × 本机覆盖"的
// 地方，而核心层不得 import application——画像文件的读取与形状校验因此必须与
// src/registry.js 同层。src/application/laneProfile.js 只保留**投影**（把句柄里的
// 车道视图排成 lead_preflight.lanes 与 wao lanes 的形状）与展示常量，并从本模块
// 转出这些纯函数与上限（单一实现，不复制第二份清单）。
//
// 边界不变：画像不进派发解析、门禁、认证与运行时行为；读取失败不抛（unreadable /
// invalid 是事实状态），只读展示面自行降级。

/** 七个评分维度的固定键序（schemaVersion 2 闭集；行/投影都按此序）。 */
/** 评分格 note 的字符上限（画像文件与私有注册表同一口径）：写选车道要知道的结论、关键实测与版本/日期。 */
export const RATING_NOTE_MAX_CHARS = 300;

export const RATING_DIMENSIONS = Object.freeze([
  "research", "code", "review", "design", "longHorizon", "writing", "visual",
]);

/** 可带 score 的维度（0097）：计数分数只出现在这三个实测维度。MCP 出参 schema
 *  只在这三格放行 score，并从本常量派生——文件校验与 schema 同一清单。 */
export const SCORED_DIMENSIONS = Object.freeze(["research", "code", "review"]);

/** 每格依据闭集：measured=Lead 实测（带 n 与 evidence）、official=官方出处、
 *  owner=使用者自己的评分——只来自私有注册表 lanePolicy.ratings，公开画像里的
 *  owner 格按未评处理（validateTraitEntry）。 */
export const RATING_BASES = Object.freeze(["measured", "official", "owner"]);

/** ratingsState 闭集：unrated=七格全未评；current=已评且身份一致无待复核；
 *  review=身份不一致；unknown=车道侧事实不可得。 */
export const RATINGS_STATES = Object.freeze(["unrated", "current", "review", "unknown"]);

/** 每条车道的注意事项条数（lead_preflight 全部投影；取值见 0088 修订条）。 */
export const CAVEATS_CAP = 6;
/** 每条注意事项的字符数。 */
export const CAVEAT_MAX_CHARS = 120;
/** cost 的字符数。 */
export const COST_MAX_CHARS = 200;
/** quotaPool（额度池名：同名车道共用一份额度）的字符数。 */
export const QUOTA_POOL_MAX_CHARS = 40;
/** costTier 上限（Owner 相对档 0.5–5、步长 0.5；只有 Owner 改）。 */
export const COST_TIER_MAX = 5;
/** use（车道用途一句话，Owner 写在 lanePolicy）的字符数。 */
export const USE_MAX_CHARS = 24;
/** costTierScale 说明串的字符数。 */
export const COST_TIER_SCALE_MAX_CHARS = 160;
/** ownerRules 的条数上限（有序，排在前面的优先）。 */
export const OWNER_RULES_CAP = 8;
/** Owner 规则的总字数预算（159 批）：所有规则合计至多 1000 字。 */
export const OWNER_RULES_TOTAL_MAX_CHARS = 1000;
/** 单条 Owner 规则的字符数上限（=总预算：单条最长 1000；总量由总预算把关）。 */
export const OWNER_RULE_MAX_CHARS = OWNER_RULES_TOTAL_MAX_CHARS;
/** score.label 的字符数（只给同样本的实测格）。 */
export const SCORE_LABEL_MAX_CHARS = 16;
// 152 批（车道高峰结构化）：peak 字段的上限与时区口径。
/** peak.effect 的字符数。 */
export const PEAK_EFFECT_MAX_CHARS = 40;
/** peak.hours 的段数上限。 */
export const PEAK_HOURS_CAP = 4;

/** 车道级键闭集（schemaVersion 2）。出现未知键即该车道 invalid；例外键另行
 *  处理（costTier 残留在条目里=指路观察；159 批退役的 reviewPending 已除名）。 */
const LANE_ENTRY_KEYS = new Set([
  "ratings", "ratedAgainst", "cost", "quotaPool",
  "caveats", "contextWindow", "multimodal", "concurrencyNote", "effortNote",
  "peak",
]);

/** 每格键闭集。 */
const RATING_CELL_KEYS = new Set(["stars", "basis", "n", "note", "evidence", "score"]);

/** ratedAgainst 键闭集（恰好四键）。 */
const RATED_AGAINST_KEYS = Object.freeze(["backend", "modelId", "providerID", "effort"]);

/** ratedAgainst 形状校验（公开画像与私有 lanePolicy 共用）：恰好四键，backend/
 *  modelId 非空字符串，providerID/effort 字符串或 null。返回错误字段清单。 */
function ratedAgainstFieldErrors(value) {
  if (!isPlainObjectValue(value)) return ["ratedAgainst 须为对象"];
  const errors = [];
  const rk = Object.keys(value);
  for (const k of RATED_AGAINST_KEYS) if (!rk.includes(k)) errors.push(`ratedAgainst 缺 ${k}`);
  for (const k of rk) if (!RATED_AGAINST_KEYS.includes(k)) errors.push(`ratedAgainst 未知键 ${k}`);
  if (!isStr(value.backend, 1, Infinity)) errors.push("ratedAgainst.backend");
  if (!isStr(value.modelId, 1, Infinity)) errors.push("ratedAgainst.modelId");
  for (const k of ["providerID", "effort"]) {
    const v = value[k];
    if (v !== null && typeof v !== "string") errors.push(`ratedAgainst.${k}`);
  }
  return errors;
}

/** 合法 ratedAgainst 的归一形（providerID/effort 缺席补 null）。 */
function ratedAgainstNormalized(value) {
  return {
    backend: value.backend,
    modelId: value.modelId,
    providerID: value.providerID ?? null,
    effort: value.effort ?? null,
  };
}

const isStr = (v, min, max) => typeof v === "string" && v.length >= min && v.length <= max;
// 0097：ownerRules/score.label 不含控制字符（磁盘上的不可信文本，同 TD-318 的
// 纪律——不让控制字节混进投影）。
const traitHasControlChars = (v) => typeof v === "string" && /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(v);

/** costTier 合法形（0097）：null，或 0.5–5、步长 0.5 的有限数。 */
export function validCostTier(v) {
  return v === null
    || (Number.isFinite(v) && v > 0 && v <= COST_TIER_MAX && Number.isInteger(v * 2));
}

/** use 合法形：去首尾空白后 1–USE_MAX_CHARS 字、无控制字符；合法返回去首尾
 *  空白后的值（存的即展示的），否则 null。 */
export function validUse(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed.length < 1 || trimmed.length > USE_MAX_CHARS) return null;
  if (traitHasControlChars(trimmed)) return null;
  return trimmed;
}

/** "HH:MM" → 当日分钟数；形状不符返回 null（peak 校验与"此刻"计算共用）。 */
export function peakMinutesOfHHMM(s) {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(s);
  return m == null ? null : Number(m[1]) * 60 + Number(m[2]);
}

/** peak.hours 合法形：1–4 段 "HH:MM-HH:MM"，同一天内（start<end，不跨午夜）、
 *  不重叠、按时间先后排列（相邻段恰好相接不算重叠）。 */
export function validPeakHours(hours) {
  if (!Array.isArray(hours) || hours.length < 1 || hours.length > PEAK_HOURS_CAP) return false;
  let prevEnd = -1;
  for (const seg of hours) {
    if (typeof seg !== "string") return false;
    const m = /^(\d{2}:\d{2})-(\d{2}:\d{2})$/.exec(seg);
    if (m == null) return false;
    const start = peakMinutesOfHHMM(m[1]);
    const end = peakMinutesOfHHMM(m[2]);
    if (start == null || end == null || start >= end || start < prevEnd) return false;
    prevEnd = end;
  }
  return true;
}

/** peak 合法形（152 批）：恰好 {days,hours,effect} 三键；days 只取 "weekdays"；
 *  hours 见 validPeakHours；effect 是一句短文字（无控制字符）。 */
export function validPeak(peak) {
  return isPlainObjectValue(peak)
    && Object.keys(peak).length === 3
    && peak.days === "weekdays"
    && validPeakHours(peak.hours)
    && isStr(peak.effect, 1, PEAK_EFFECT_MAX_CHARS)
    && !traitHasControlChars(peak.effect);
}

/** score 合法形（0097）：恰好 {hits,total,label} 三键，只许出现在 measured 格。 */
function validScore(v) {
  return isPlainObjectValue(v)
    && Object.keys(v).length === 3
    && Number.isInteger(v.hits) && Number.isInteger(v.total)
    && v.total >= 1 && v.hits >= 0 && v.hits <= v.total
    && isStr(v.label, 1, SCORE_LABEL_MAX_CHARS) && !traitHasControlChars(v.label);
}

/** 单格形状校验：未评 {stars:null,basis:null}（不许带别的键）或已评
 *  （stars 1–5 整数、basis 必填、按 basis 的 n/evidence 规则；score 只许
 *  measured 格且形状见 validScore——不合法即整格 invalid，按现有格级纪律
 *  连带整条车道降级 invalid，投影省略该行）。
 *  返回 {ok:true, cell} 或 {ok:false, field}。 */
function validateRatingCell(cell) {
  if (!isPlainObjectValue(cell)) return { ok: false, field: "(非对象)" };
  for (const k of Object.keys(cell)) {
    if (!RATING_CELL_KEYS.has(k)) return { ok: false, field: `ratings 未知键 ${k}` };
  }
  if (cell.stars === null && cell.basis === null) {
    if ("n" in cell || "note" in cell || "evidence" in cell || "score" in cell) {
      return { ok: false, field: "未评格不许带 n/note/evidence/score" };
    }
    return { ok: true, cell: { stars: null, basis: null } };
  }
  if (!Number.isInteger(cell.stars) || cell.stars < 1 || cell.stars > 5) {
    return { ok: false, field: "stars 须为 1–5 的整数" };
  }
  if (!RATING_BASES.includes(cell.basis)) {
    return { ok: false, field: "basis 须为 measured/official/owner" };
  }
  if (cell.note !== undefined && !isStr(cell.note, 1, RATING_NOTE_MAX_CHARS)) {
    return { ok: false, field: `note 须为 1–${RATING_NOTE_MAX_CHARS} 字符` };
  }
  if (cell.evidence !== undefined && !isStr(cell.evidence, 1, 200)) {
    return { ok: false, field: "evidence 须为 1–200 字符" };
  }
  if ("score" in cell) {
    if (cell.basis !== "measured") return { ok: false, field: "score 只许出现在 measured 格" };
    if (!validScore(cell.score)) return { ok: false, field: "score 须为 {hits,total,label}（整数、total≥1、0≤hits≤total、label 无控制字符）" };
  }
  const hasN = "n" in cell;
  if (cell.basis === "measured") {
    if (!hasN || !Number.isInteger(cell.n) || cell.n < 1) {
      return { ok: false, field: "measured 须带正整数 n" };
    }
    if (cell.evidence === undefined) return { ok: false, field: "measured 须带 evidence" };
  } else {
    if (hasN) return { ok: false, field: `${cell.basis} 不许带 n` };
    if (cell.basis === "official" && cell.evidence === undefined) {
      return { ok: false, field: "official 须带 evidence" };
    }
  }
  return {
    ok: true,
    cell: {
      stars: cell.stars,
      basis: cell.basis,
      ...(hasN ? { n: cell.n } : {}),
      ...(cell.note !== undefined ? { note: cell.note } : {}),
      ...(cell.evidence !== undefined ? { evidence: cell.evidence } : {}),
      ...("score" in cell ? { score: { hits: cell.score.hits, total: cell.score.total, label: cell.score.label } } : {}),
    },
  };
}

/** traits 单车道形状校验（schemaVersion 2）。任一项不合规即整条车道降级
 *  invalid——不造默认值（与 v1 同纪律）。例外：peak 不合法只把该格降级（缺席）
 *  并记一条观察，车道照常投影；costTier 不属于画像（个人设定在私有注册表
 *  lanePolicy），残留只给指路观察；owner 格同理按未评处理。纯函数：
 *  返回 {ok:true, entry, observations:[...]} 或 {ok:false, fields:[...]}。 */
export function validateTraitEntry(id, entry) {
  const bad = [];
  const observations = [];
  if (!isPlainObjectValue(entry)) return { ok: false, fields: ["(非对象)"] };
  for (const k of Object.keys(entry)) {
    if (k === "costTier") continue; // 残留个人设定：下方给指路观察，不当未知键拒车道
    if (!LANE_ENTRY_KEYS.has(k)) bad.push(`未知键 ${k}`);
  }
  // ratings：恰好七个维度键。
  const ratings = {};
  const ownerDims = []; // 残留的个人评分：按未评处理 + 指路观察
  if (!isPlainObjectValue(entry.ratings)) bad.push("ratings");
  else {
    const keys = Object.keys(entry.ratings);
    for (const d of RATING_DIMENSIONS) {
      if (!keys.includes(d)) bad.push(`ratings 缺 ${d}`);
    }
    for (const k of keys) {
      if (!RATING_DIMENSIONS.includes(k)) bad.push(`ratings 多键 ${k}`);
    }
    if (keys.length === RATING_DIMENSIONS.length && RATING_DIMENSIONS.every((d) => keys.includes(d))) {
      for (const d of RATING_DIMENSIONS) {
        const v = validateRatingCell(entry.ratings[d]);
        if (!v.ok) bad.push(`ratings.${d}（${v.field}）`);
        else if (v.cell.score !== undefined && !SCORED_DIMENSIONS.includes(d)) {
          bad.push(`ratings.${d}（score 只许出现在 ${SCORED_DIMENSIONS.join("/")} 格）`);
        } else if (v.cell.basis === "owner") {
          ownerDims.push(d);
          ratings[d] = { stars: null, basis: null };
        } else ratings[d] = v.cell;
      }
    }
  }
  if (ownerDims.length > 0) {
    observations.push(`ratings.${ownerDims.join("/")} 的 owner 评分还在画像文件里——搬到私有注册表 lanePolicy["${escapeControlChars(id)}"].ratings，这里按未评处理`);
  }
  const anyRated = isPlainObjectValue(entry.ratings) && RATING_DIMENSIONS.some(
    (d) => isPlainObjectValue(entry.ratings[d]) && entry.ratings[d].stars !== null
      && entry.ratings[d].stars !== undefined && entry.ratings[d].basis !== "owner",
  );
  // ratedAgainst：有已评格必填（四键闭集），全未评必须为 null（只剩残留 owner 格时归一为 null）。
  if (anyRated) {
    if (!isPlainObjectValue(entry.ratedAgainst)) bad.push("ratedAgainst（有已评格时必填）");
    else bad.push(...ratedAgainstFieldErrors(entry.ratedAgainst));
  } else if (entry.ratedAgainst !== null && ownerDims.length === 0) {
    bad.push("ratedAgainst（全未评时必须显式为 null）");
  }
  if (entry.cost !== null && entry.cost !== undefined && !isStr(entry.cost, 1, COST_MAX_CHARS)) bad.push("cost");
  if (entry.cost === undefined) bad.push("cost");
  // quotaPool（153 批）：可选；给了就必须是 1–40 字的字符串——不合法按现有
  // 纪律整条车道 invalid（与 cost 同级，不像 costTier/peak 那样只降级自身）。
  if (entry.quotaPool !== undefined && !isStr(entry.quotaPool, 1, QUOTA_POOL_MAX_CHARS)) bad.push("quotaPool");
  if (!Array.isArray(entry.caveats) || entry.caveats.length > CAVEATS_CAP
    || entry.caveats.some((c) => !isStr(c, 1, CAVEAT_MAX_CHARS))) bad.push("caveats");
  // contextWindow / multimodal / effortNote / concurrencyNote：沿用 v1 规则。
  const cw = entry.contextWindow;
  if (!cw || typeof cw !== "object" || Array.isArray(cw) || !Number.isInteger(cw.tokens) || cw.tokens <= 0
    || typeof cw.source !== "string") bad.push("contextWindow");
  const mm = entry.multimodal;
  if (!mm || typeof mm !== "object" || Array.isArray(mm) || typeof mm.image !== "boolean"
    || typeof mm.video !== "boolean" || typeof mm.source !== "string") bad.push("multimodal");
  if (entry.effortNote !== undefined && typeof entry.effortNote !== "string") bad.push("effortNote");
  if (entry.concurrencyNote !== undefined && typeof entry.concurrencyNote !== "string") bad.push("concurrencyNote");
  if (bad.length > 0) return { ok: false, fields: bad };
  // costTier 属于私有注册表 lanePolicy（个人设定），画像不携带；残留只给指路
  // 观察（车道照常可用），这里不读它的值。
  if (entry.costTier !== undefined) {
    observations.push(`costTier 还在画像文件里——搬到私有注册表 lanePolicy["${escapeControlChars(id)}"].costTier，这里不再读`);
  }
  // peak（152 批）：不合法只降级为缺席（无高峰）+ 一条观察，车道不消失。
  const peakOk = entry.peak === undefined || validPeak(entry.peak);
  if (!peakOk) observations.push("peak 不合法，按未给（无高峰）处理");
  const ra = anyRated ? ratedAgainstNormalized(entry.ratedAgainst) : null;
  return {
    ok: true,
    entry: {
      ratings,
      ratedAgainst: ra,
      cost: entry.cost,
      ...(entry.quotaPool !== undefined ? { quotaPool: entry.quotaPool } : {}),
      ...(peakOk && entry.peak !== undefined
        ? { peak: { days: entry.peak.days, hours: [...entry.peak.hours], effect: entry.peak.effect } }
        : {}),
      caveats: [...entry.caveats],
      contextWindow: {
        tokens: cw.tokens,
        source: cw.source,
        ...(typeof cw.shape === "string" ? { shape: cw.shape } : {}),
      },
      multimodal: { image: mm.image, video: mm.video, source: mm.source },
      ...(entry.effortNote !== undefined ? { effortNote: entry.effortNote } : {}),
      ...(entry.concurrencyNote !== undefined ? { concurrencyNote: entry.concurrencyNote } : {}),
    },
    observations,
  };
}

/** 顶层 scale 形状：恰好 "5".."1" 五键、值非空字符串。 */
export function validLaneScale(scale) {
  if (!isPlainObjectValue(scale)) return false;
  const keys = Object.keys(scale);
  if (keys.length !== 5) return false;
  for (const k of ["5", "4", "3", "2", "1"]) {
    if (!keys.includes(k) || typeof scale[k] !== "string" || scale[k].length === 0) return false;
  }
  return true;
}

/**
 * 加载并形状校验 config/lane-traits.json（schemaVersion 2；读取根=WAO 安装根，
 * 与车道表读取同纪律；readFileFn 可注入）。三态：ok（单车道形状错误降级为该车道
 * invalid + issue + invalidIds）/ unreadable（缺失或 JSON 不可解析）/ invalid
 * （可解析但顶层形状坏——schemaVersion/scale/traits）。只读展示面：任何失败都不抛。
 * ok 时额外携带 scale（五档刻度原文）与 costTierScale（坏值只降级自身并记观察）；
 * observations 携带全部降级观察（peak/costTierScale/残留个人设定一类，供视图与
 * 投影上报）。ownerRules/costTier 属于私有注册表（顶层 ownerRules / lanePolicy），
 * 本读取面不读它们，残留只给指路观察；ownerRules 字段恒为合法的空 []（句柄合成
 * 会把私有层的值并进来）。
 */
export function readLaneTraits(explicitPath, readFileFn = null) {
  const path = typeof explicitPath === "string"
    ? (isAbsolute(explicitPath) ? explicitPath : join(CODE_ROOT, explicitPath))
    : join(CODE_ROOT, "config", "lane-traits.json");
  const read = readFileFn ?? ((p) => readFileSync(p, "utf8"));
  let raw;
  try {
    raw = read(path);
  } catch {
    return { state: "unreadable", path, sha256: null, scale: null, costTierScale: null, ownerRules: [], traits: {}, invalidIds: [], issues: [`画像文件不可读：${path}`], observations: [] };
  }
  const text = typeof raw === "string" ? raw : String(raw);
  const sha256 = createHash("sha256").update(text, "utf8").digest("hex");
  let doc;
  try {
    // TD-318（二）：解析失败只报"lane-traits.json不是合法的 JSON（第 X 行第
    // Y 列）"，不携带源文本。
    doc = safeJsonParse(text, "lane-traits.json");
  } catch (e) {
    return { state: "unreadable", path, sha256, scale: null, costTierScale: null, ownerRules: [], traits: {}, invalidIds: [], issues: [e.message], observations: [] };
  }
  if (!isPlainObjectValue(doc) || doc.schemaVersion !== 2 || !validLaneScale(doc.scale)
    || !isPlainObjectValue(doc.traits)) {
    return {
      state: "invalid", path, sha256, scale: null, costTierScale: null, ownerRules: [], traits: {}, invalidIds: [],
      issues: ["画像文件顶层形状错误（应含 schemaVersion 2、五档 scale、traits 对象）"],
      observations: [],
    };
  }
  // 顶层 costTierScale：坏值只降级自身 + 一条观察，不连累 traits（与 peak 同纪律）。
  const observations = [];
  const costTierScale = isStr(doc.costTierScale, 1, COST_TIER_SCALE_MAX_CHARS) && !traitHasControlChars(doc.costTierScale)
    ? doc.costTierScale
    : null;
  if (costTierScale === null) observations.push("costTierScale 缺失或不合法，按未给（null）处理");
  // ownerRules 属于私有注册表顶层——画像文件不读该键；残留只给指路观察，私有
  // 层的值由句柄合成并进来。
  if (doc.ownerRules !== undefined) {
    observations.push("顶层 ownerRules 还在画像文件里——搬到私有注册表顶层 ownerRules，这里不再读");
  }
  const traits = {};
  const invalidIds = [];
  const issues = [];
  for (const [id, entry] of Object.entries(doc.traits)) {
    const v = validateTraitEntry(id, entry);
    if (v.ok) {
      traits[id] = v.entry;
      for (const obs of v.observations) observations.push(`车道 ${id} 画像：${obs}`);
    } else {
      invalidIds.push(id);
      issues.push(`车道 ${id} 画像形状错误（${v.fields.join("/")}）`);
    }
  }
  return { state: "ok", path, sha256, scale: doc.scale, costTierScale, ownerRules: [], traits, invalidIds, issues, observations };
}

/**
 * 判定一条（已校验的）画像条目相对当前车道声明的评分状态。纯函数。
 * @param {object} entry validateTraitEntry 归一后的条目
 * @param {object|null} lane config/lanes.json 的车道条目（null/undefined=车道侧
 *   事实不可得——条目缺失或车道表不可读，由调用方在能区分时另行报告）
 * @returns {{state:("unrated"|"current"|"review"|"unknown"), reasons:string[]}}
 *   待复核的唯一来源是身份不一致（159 批：手写 reviewPending 已撤——全未评的
 *   车道恒 unrated，不参与身份比对）。条目带 ownerRatedAgainst（私有评分的
 *   打分身份，与公开的不同）时一并比对，原因句加"Owner 评分："前缀。
 */
export function ratingsState(entry, lane) {
  if (!isPlainObjectValue(entry) || !isPlainObjectValue(entry.ratings)) {
    return { state: "unknown", reasons: ["画像条目形状不可用——无法判定评分状态"] };
  }
  const anyRated = RATING_DIMENSIONS.some((d) => entry.ratings[d]?.stars !== null && entry.ratings[d]?.stars !== undefined);
  // 全未评的车道不参与身份比对（159 批起也没有手写待复核来源）→ 恒 unrated。
  if (!anyRated) return { state: "unrated", reasons: [] };
  if (!isPlainObjectValue(lane)) {
    return { state: "unknown", reasons: ["车道表条目缺失或不可读——无法比对打分身份"] };
  }
  const reasons = [];
  const declared = laneAxes(lane);
  const norm = (v) => (v === undefined ? null : v);
  const compareIdentity = (rated, prefix) => {
    for (const axis of RATED_AGAINST_KEYS) {
      const a = norm(rated?.[axis]);
      const b = declared[axis];
      if (a !== b) reasons.push(`${prefix}${axis}：打分时 ${a === null ? "null" : a}，现为 ${b === null ? "null" : b}`);
    }
  };
  compareIdentity(entry.ratedAgainst ?? {}, "");
  if (isPlainObjectValue(entry.ownerRatedAgainst)) compareIdentity(entry.ownerRatedAgainst, "Owner 评分：");
  return reasons.length > 0 ? { state: "review", reasons } : { state: "current", reasons: [] };
}

/** 没有画像事实时的空结果（对象注入缝的"无画像"；永不读盘）。 */
export const EMPTY_LANE_TRAITS = Object.freeze({
  state: "unreadable",
  path: null,
  sha256: null,
  scale: null,
  costTierScale: null,
  ownerRules: Object.freeze([]),
  traits: Object.freeze({}),
  invalidIds: Object.freeze([]),
  issues: Object.freeze([]),
  observations: Object.freeze([]),
});

/** 本次句柄的画像读取器：注入优先（一次请求一份），否则首次调用时现读一次并缓存。 */
function makeLaneTraitsReader(options) {
  if (options && Object.prototype.hasOwnProperty.call(options, "laneTraits")) {
    const injected = options.laneTraits;
    return () => (injected === null || injected === undefined ? EMPTY_LANE_TRAITS : injected);
  }
  let cached = null;
  return () => {
    if (cached === null) cached = readLaneTraits();
    return cached;
  };
}

/** 某车道在 lanePolicy 里的条目（自有属性判；不在=空对象）。 */
function lanePolicyEntryOf(lanePolicy, id) {
  if (!isPlainObjectValue(lanePolicy) || !Object.prototype.hasOwnProperty.call(lanePolicy, id)) return {};
  return isPlainObjectValue(lanePolicy[id]) ? lanePolicy[id] : {};
}

/**
 * 把私有层个人设定并进画像读取结果（句柄合成时一次）：ownerRules 换成私有层的
 * 值、各画像条目并上 lanePolicy 的 costTier（恒在场，未给=null——投影形状不因键
 * 缺席改变）与私有评分：公开格未评才填入私有格，已评则以公开为准并给一条 INFO；
 * 打分身份公开的为 null 时用私有的，两者不同则另带 ownerRatedAgainst。没有画像
 * 条目的车道不造假画像。issues+infos 追加在画像自己的观察后面。不改输入对象。
 * @private
 */
function mergePersonalIntoTraits(base, personal) {
  const sourceTraits = isPlainObjectValue(base?.traits) ? base.traits : {};
  const traits = {};
  const mergeInfos = [];
  for (const [id, entry] of Object.entries(sourceTraits)) {
    const policy = lanePolicyEntryOf(personal.lanePolicy, id);
    const costTier = policy.costTier;
    const merged = { ...entry, costTier: costTier === undefined ? null : costTier };
    let filled = false;
    for (const [dim, cell] of Object.entries(policy.ratings ?? {})) {
      if ((entry.ratings?.[dim]?.stars ?? null) !== null) {
        mergeInfos.push(`lanePolicy["${id}"].ratings["${dim}"] 不生效：公开画像该格已有评分`);
        continue;
      }
      merged.ratings = { ...merged.ratings, [dim]: cell };
      filled = true;
    }
    if (filled && merged.ratedAgainst == null) merged.ratedAgainst = policy.ratedAgainst;
    else if (filled && RATED_AGAINST_KEYS.some((k) => merged.ratedAgainst[k] !== policy.ratedAgainst[k])) {
      merged.ownerRatedAgainst = policy.ratedAgainst;
    }
    traits[id] = merged;
  }
  return {
    ...base,
    ownerRules: personal.ownerRules,
    traits,
    observations: [
      ...(Array.isArray(base?.observations) ? base.observations : []),
      ...(personal.issues ?? []),
      ...(personal.infos ?? []),
      ...mergeInfos,
    ],
  };
}

/**
 * 把"车道视图 + 画像结果 + 暂停映射 + 车道接线"挂到一个句柄上。注册表句柄
 * （registryFromDoc）与只读面在注册表合成失败时的"车道事实句柄"
 * （makeLaneFactsHandle）共用本函数——全仓只有这一份合成/读取算法。
 * 个人设定在挂接前由调用方提取好传入（`personalFromDoc` 的产物：lanePolicy 条目
 * 只带合法值）；暂停原话按 id 取成一张 Map，composeLaneView 的行与 dispatchHolds()
 * 共用，hideOnDashboard 车道按 id 收成一张 Set 给 dashboardHiddenLanes()（按自有
 * 属性取，id 可能叫 constructor 这类名字）。表是否"可用"由读取面
 * （dispatchHolds 的过滤）决定。
 * @private
 */
function attachLaneFacts(handle, lanesDoc, overrides, options, personal = null) {
  const traitsReader = makeLaneTraitsReader(options);
  const lanePolicy = isPlainObjectValue(personal?.lanePolicy) ? personal.lanePolicy : null;
  // 暂停原话、"成本档+用途"与藏卡集合按 id 各一份（自有属性取）：车道视图的行
  // 与各读取面共用同一次逐行取值。
  const holdsById = new Map();
  const usagesById = new Map();
  const hiddenById = new Set();
  for (const lane of (Array.isArray(lanesDoc?.lanes) ? lanesDoc.lanes : [])) {
    if (!lane || typeof lane.id !== "string") continue;
    const policyEntry = lanePolicyEntryOf(lanePolicy, lane.id);
    if (policyEntry.dispatchHold != null) holdsById.set(lane.id, policyEntry.dispatchHold);
    if (policyEntry.hideOnDashboard === true) hiddenById.add(lane.id);
    const usage = {};
    if (policyEntry.costTier !== undefined) usage.costTier = policyEntry.costTier;
    if (policyEntry.use != null) usage.use = policyEntry.use;
    if (usage.costTier !== undefined || usage.use !== undefined) usagesById.set(lane.id, usage);
  }
  // 暂停映射读取面（laneDispatchHold/onboarding/doctor/名册 join）只在车道表可用时
  // 给出条目（表结构坏/缺失=空映射，不猜）。
  const lanesUsable = Boolean(lanesDoc && lanesDoc.ok === true && Array.isArray(lanesDoc.lanes));
  const lanesById = new Map();
  for (const lane of (Array.isArray(lanesDoc?.lanes) ? lanesDoc.lanes : [])) {
    if (lane && typeof lane.id === "string") lanesById.set(lane.id, lane);
  }
  let laneProfilesCache = null;
  let laneViewCache = null;
  let holdsCache = null;
  let hiddenCache = null;
  const laneProfilesOf = () => {
    if (laneProfilesCache === null) {
      const base = traitsReader();
      // personal=null（对象注入缝，无注册表概念）→ 画像结果原样；有 personal 才并合。
      laneProfilesCache = personal ? mergePersonalIntoTraits(base, personal) : base;
    }
    return laneProfilesCache;
  };
  const laneViewOf = () => {
    if (laneViewCache === null) {
      laneViewCache = { lanesDoc, rows: composeLaneView(lanesDoc, laneProfilesOf(), overrides, holdsById, usagesById) };
    }
    return laneViewCache;
  };
  return Object.assign(handle, {
    // 车道画像文件读取/形状校验结果 + 私有层个人设定（同一次并合）：scale/
    // costTierScale/ownerRules（私有层）/issues/observations（含降级观察）/
    // invalidIds/sha256/traits（条目已并上 lanePolicy 的 costTier）。
    laneProfiles() {
      return laneProfilesOf();
    },
    // 车道表 × 画像 × 本机覆盖 × 个人设定的每条车道事实（声明序）：{id, lane,
    // axes, enabled, wiring, dispatchHold, traits, traitsState, ratingsState,
    // reviewReasons}。
    laneView() {
      return laneViewOf();
    },
    laneById(id) {
      return laneViewOf().rows.find((row) => row.id === id) ?? null;
    },
    // 一条车道合成后的生效条目（未启用也按车道 wiring 合成；未知 id=null）——
    // onboarding 的本机值探测等消费面用它，不直接调 composeLaneEntry。可选
    // override：合成失败、只按车道表建的车道事实句柄上，调用面可用私有层原文里
    // 该车道的覆盖合成（旧版预览行为；缺省=本句柄的 laneOverrides）。
    laneWiring(id, override = undefined) {
      const lane = lanesById.get(id);
      if (!lane) return null;
      const chosen = override !== undefined ? override : overrides?.[id] ?? {};
      return composeLaneEntry(lane, isPlainObjectValue(chosen) ? chosen : {});
    },
    // 暂停映射（按 id 每条车道一个值；车道表不可用时为空对象）。来自挂接时那次
    // 逐行取值派生的 Map（车道视图的行消费同一份逐行结果）；名册与 doctor/
    // onboarding 提示从这里取。
    dispatchHolds() {
      if (holdsCache === null) holdsCache = lanesUsable ? Object.fromEntries(holdsById) : {};
      return holdsCache;
    },
    // 看板 Lanes 页要藏掉的车道 id 集合（lanePolicy.hideOnDashboard=true；车道表
    // 不可用时为空集合）——只给看板额度面挑车道用，与暂停无关：dispatchHolds
    // 不含它，派发、wao lanes、lead_preflight 都照常。
    dashboardHiddenLanes() {
      if (hiddenCache === null) hiddenCache = lanesUsable ? hiddenById : new Set();
      return hiddenCache;
    },
    // 按车道的成本档与用途（lanePolicy 子投影，值 {costTier, use} 只带给过的键；
    // 车道表不可用时为空对象）——名册 join（registryInventory）与 dispatchHolds
    // 同一条路取。
    laneUsages() {
      return lanesUsable ? Object.fromEntries(usagesById) : {};
    },
    // 派工路线表（私有注册表顶层 routes 的解析结果）：{ routes | null, issues }。
    // routes=null=没写（issues 空）或整表降级（issues 说明原因——降级后读取面只
    // 陈列不算路线）；非 null = { purposes, quota, notes }（purposes 的 order 只带
    // 合法车道 id）。两个句柄（注册表句柄与降级句柄）都有；对象注入缝（无注册表
    // 概念）给 { routes: null, issues: [] }。
    routes() {
      return {
        routes: isPlainObjectValue(personal?.routes) ? personal.routes : null,
        issues: [...(personal?.routesIssues ?? [])],
      };
    },
  });
}

/**
 * "车道事实句柄"：只按车道表 + 画像 + 私有层个人设定合成（无私有注册表覆盖）。
 * 用于注册表合成失败或只需车道事实的只读面（doctor 的暂停名单、onboarding 的
 * 暂停/预览、wao lanes 的车道表坏/缺失、派发/会审回执的降级）——与注册表句柄
 * 同一个合成函数，输出与"注册表可读"时一致。容忍不可用的车道表文档（不抛：
 * 结构坏/缺失时行尽量列出，画像/暂停仍可用）。
 * 个人设定：`options.personal` 显式注入优先；否则按 `options.registryPath` 现读
 * 一次私有层原文（读不出/解析失败如实给"读不出"形——ownerRules=null + 观察，
 * 绝不显示成"没有暂停/没有规则"）。两者都没有=对象注入缝（无注册表概念），
 * ownerRules 保持注入画像的原值、无 lanePolicy。
 * @param {object} [lanesDoc] 车道表（缺席=本安装 config/lanes.json；null=无表缝）
 * @param {object} [options] `laneTraits` 注入本次请求已读到的画像结果；
 *   `registryPath` 注册表路径（降级句柄带个人设定用）；`personal` 已提取的个人设定
 * @returns {object} {lanesDoc, laneProfiles(), laneView(), laneById(), laneWiring(), dispatchHolds(), dashboardHiddenLanes(), routes()}
 */
export function makeLaneFactsHandle(lanesDoc, options = {}) {
  const doc = lanesDoc === undefined ? loadLanesConfig() : (lanesDoc ?? EMPTY_LANES_DOC);
  const personal = options.personal
    ?? (typeof options.registryPath === "string" ? readPersonalLanePolicy(options.registryPath) : null);
  return attachLaneFacts({ lanesDoc: doc }, doc, {}, options, personal);
}

/**
 * 车道视图的唯一合成函数（纯函数）：车道表 × 画像 × 本机覆盖 × 个人设定 →
 * 每条车道一行事实。句柄的 laneView() 与测试/嵌入缝都走这里——不造第二套合并/
 * 读取算法。
 *   - 行序恒=车道表声明序；
 *   - enabled=本机发生效覆盖（laneOverrides 有该键）；wiring=composeLaneEntry 的
 *     生效条目原文（未启用=null）；
 *   - dispatchHold=私有注册表 lanePolicy 的原话；use=同处的用途一句话。
 *   - traitsState：present（画像在场）/ absent（无该车道键）/ invalid（该条形状
 *     错误——invalidIds 或 issue 点名）/ unreadable（整文件读不出）——不用默认值
 *     冒充观察事实；
 *   - ratingsState/reviewReasons 只在画像在场时计算（与车道表声明身份比对）。
 * @param {object} lanesDoc 车道表（loadLanesConfig 形状）
 * @param {object} traitsResult readLaneTraits 形状（读数/校验结果；ownerRules 与
 *   条目 costTier 已由句柄合成并上私有层取值）
 * @param {object} [overrides] laneOverrides 原文
 * @param {Map<string,string>} [holdsById] 按车道的暂停原话（attachLaneFacts 与
 *   dispatchHolds() 共用的同一张 Map）。缺席（测试/嵌入缝，无注册表概念）=各行为
 *   null。
 * @param {Map<string,object>} [usagesById] 按车道的 {costTier, use}（同 holdsById）。缺席=null。
 * @returns {object[]} 每条车道一行
 */
export function composeLaneView(lanesDoc, traitsResult, overrides = {}, holdsById = null, usagesById = null) {
  const laneList = Array.isArray(lanesDoc?.lanes) ? lanesDoc.lanes : [];
  const traits = traitsResult && typeof traitsResult === "object" ? traitsResult : EMPTY_LANE_TRAITS;
  const overridesOf = isPlainObjectValue(overrides) ? overrides : {};
  const invalidIds = new Set(Array.isArray(traits.invalidIds) ? traits.invalidIds : []);
  const traitEntries = isPlainObjectValue(traits.traits) ? traits.traits : {};
  const traitsIssues = Array.isArray(traits.issues) ? traits.issues : [];
  const rows = [];
  for (const lane of laneList) {
    if (!lane || typeof lane.id !== "string") continue;
    const id = lane.id;
    const enabled = Object.prototype.hasOwnProperty.call(overridesOf, id);
    const hasTraits = traits.state === "ok" && Object.prototype.hasOwnProperty.call(traitEntries, id);
    let traitsState;
    if (traits.state === "unreadable") traitsState = "unreadable";
    else if (traits.state === "invalid") traitsState = "invalid";
    else if (hasTraits) traitsState = "present";
    else if (invalidIds.has(id)
      || traitsIssues.some((s) => typeof s === "string" && s.startsWith(`车道 ${id} 画像形状错误`))) {
      traitsState = "invalid";
    } else traitsState = "absent";
    const entry = hasTraits ? traitEntries[id] : null;
    const rating = entry === null ? null : ratingsState(entry, lane);
    // TD-283：Owner 的暂停派发说明（lanePolicy 原话），只告知不拦截；与
    // dispatchHolds() 同一张按 id 的 Map（重复 id 的两行同取一份原话）。
    const dispatchHold = holdsById?.get(id) ?? null;
    const use = usagesById?.get(id)?.use ?? null;
    rows.push({
      id,
      lane,
      axes: laneAxes(lane),
      enabled,
      // 接线条目（未启用=null）——本机覆盖整键替换后的生效条目原文。
      wiring: enabled ? composeLaneEntry(lane, overridesOf[id]) : null,
      dispatchHold,
      use,
      traits: entry,
      traitsState,
      ratingsState: rating === null ? null : rating.state,
      reviewReasons: rating === null ? [] : rating.reasons,
    });
  }
  return rows;
}
