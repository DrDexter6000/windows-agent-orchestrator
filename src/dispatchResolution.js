// src/dispatchResolution.js
//
// 0045 §1.4 派发目标解析（写侧第一增量，R3 会审 consult_20261005185623675eln792
// 裁定版）：车道注册表（config/lanes.json）+ lane/role 显式派发 + 老席位名别名注解。
//
// 分层契约（auditor R3 裁定）：本模块在**核心层**——应用服务与 RunManager
// 向下调用解析器（R7-AB 先例，同 matchedCertRecord 的 hosting 注释）；若放
// application/ 会让核心反向向上引用（layering 冻结，test/isolation-infra/layering.test.js）。
//
// 语义合同（两席收敛裁定）：
//   - 合法输入二选一：{agentId} 或 {lane, role}；混用/缺半/全空 = dispatch_selector_invalid
//     （空串与 null 不许靠 truthy 冒充"未提供"）。
//   - 别名路径 = **注解不执行**（H1）：agentId 命中 aliases 时仍由调用方走
//     registry 原条目（行为零变化），解析器只返回身份注记 {laneId, roleId,
//     resolvedFrom:"alias"}；b158a 起别名解析不再比对注册表轴（私有残留四轴
//     不生效），降级条件只剩接线缺席/角色未声明。
//   - explicit 路径：lane+role 均必须在册在库，且该车道在本机启用（注册表
//     laneOverrides 有这条键——生效条目由 registry.js 的合成器产出）。四轴与默认
//     接线只从车道表来，注册表两块里没有第二份可比对。
//   - 错误形状三原则（auditor R3 文案基准）：闭集码 unknown_lane / unknown_role /
//     dispatch_selector_invalid / unknown_agent；received 只回显过 canonical
//     字母表的值；choices 给完整合法全集（不截断冒充全集）。
//   - wiringAgent 过渡退役：0045 §6 第 3 步收口退出；版本绊线（0.3.0 发布时
//     lanes.json schema 仍含 wiringAgent → 下方守卫红）。
import { readFileSync, readdirSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { dirname } from "node:path";
import { createHash } from "node:crypto";
// TD-318（二）：roles/lanes 两份配置 JSON 的解析失败不许带出源文本——V8 报错
// 自带原文片段，会随 issues 进 wao lanes / validate / 派发拒绝的输出（registry
// 文件同一问题，src/safeText.js）。TD-318 复核：派发拒绝消息拼进配置来源值
//（结构 issue 明细、接线不一致的各轴值）时先过 escapeControlChars——CLI 原样
// throw、MCP 原样进 content.text，值里的换行不能在那里伪造一行。
import { safeJsonParse, escapeControlChars } from "./safeText.js";

const WAO_ROOT = resolveRoot();
function resolveRoot() {
  // <repoRoot>/src/dispatchResolution.js → 上两级；与 roleContract.js 同法。
  return join(dirname(fileURLToPath(import.meta.url)), "..");
}

// ID_RE 自 canonicalAgentId.js（shared 身份字母表 SSOT）re-export——消费面
// （roleContract 等 application 层）经原路径 import 不变。
import { ID_RE as _ID_RE } from "./canonicalAgentId.js";
export const ID_RE = _ID_RE;

/**
 * 角色库清单（config/roles/*.md 文件名 stem 排序闭集）——解析器的 roleLibrary
 * 输入源，路径权威与 loadLanesConfig 同根（WAO 安装根）。角色文件本体的加载/
 * 校验仍归 application/roleContract.js（单一权威）；此处只枚举成员。
 */
export function listRoleLibrary() {
  try {
    return readdirSync(join(WAO_ROOT, "config", "roles"))
      .filter((f) => f.endsWith(".md"))
      .map((f) => f.slice(0, -3))
      .filter((id) => ID_RE.test(id))
      .sort();
  } catch {
    return [];
  }
}

/** 解析来源闭集（§1.4）。 */
export const RESOLVED_FROM = Object.freeze(["alias", "explicit", "legacy-agent"]);

/** 错误码闭集（R3 两席词表收敛：auditor 词表为准；R4 增 lanes_config_invalid）。 */
export const DISPATCH_ERROR_CODES = Object.freeze([
  "unknown_lane", "unknown_role", "dispatch_selector_invalid", "unknown_agent",
  "lane_not_enabled", "lanes_config_invalid",
]);

/** lanes.json 键白名单（G1：未知键整文件拒——防 schema 蔓延与 smuggle）。
 *  dispatchHold 已出闭集（个人设定住私有注册表 lanePolicy）；残留只给指路观察
 *  （laneResidueObservations），不当未知键拒整表。 */
const LANE_KEYS = new Set(["id", "backend", "model", "reasoning", "aliases", "wiring", "certification"]);
/** 车道表里不读、旧文件可能残留的个人设定键（容忍；见 laneResidueObservations）。 */
const LANE_RESIDUE_KEYS = new Set(["dispatchHold"]);
const ALIAS_KEYS = new Set(["role"]);
const TOP_KEYS = new Set(["schema", "lanes", "_comment"]);

/**
 * 车道默认接线（wiring）允许的键——只收**与机器无关**的仓库默认值：
 *   cwd / args / env / credentialEnv / tokenEnv / sessionReuse。
 * 别的键出现即车道表不合法：binary / serveUrl / kimiHome / serveWorkspaceDir /
 * prependArgs 都含本机路径或本机连接事实，四轴与 certification 更是别处归属。
 */
export const LANE_WIRING_KEYS = Object.freeze([
  "cwd", "args", "env", "credentialEnv", "tokenEnv", "sessionReuse",
]);

/**
 * 车道认证档位闭集（与 scripts/reliability/matrix.mjs 的
 * defaultDrillsForProfile 分支一一对应：basic=缺省 sentinel、delta、strict、
 * certification）。拼错档位今天会落到只跑 sentinel 的分支——静默少取证，
 * 所以在车道表结构层就拒。
 */
export const LANE_CERTIFICATION_PROFILES = Object.freeze([
  "basic", "delta", "strict", "certification",
]);

const CERTIFICATION_KEYS = new Set(["profile"]);

/**
 * 一条车道的 wiring 形状 issue（纯函数；空数组=合法）。keys 白名单 + 值的类型，
 * 值与模板搬运面一一对应（不合法即整文件拒——写错一个键名不能被静默忽略）。
 */
export function validateLaneWiringIssues(lane) {
  const issues = [];
  const id = typeof lane?.id === "string" ? lane.id : "?";
  if (lane?.wiring === undefined) return issues;
  if (lane.wiring === null || typeof lane.wiring !== "object" || Array.isArray(lane.wiring)) {
    return [`lane "${id}" 的 wiring 必须是对象`];
  }
  for (const [key, value] of Object.entries(lane.wiring)) {
    if (!LANE_WIRING_KEYS.includes(key)) {
      issues.push(`lane "${id}" 的 wiring 含不允许的键 "${key}"（白名单 ${LANE_WIRING_KEYS.join("/")}——本机接线写注册表的 laneOverrides）`);
      continue;
    }
    if (key === "args") {
      if (!Array.isArray(value) || value.some((v) => typeof v !== "string")) {
        issues.push(`lane "${id}" 的 wiring.args 必须是字符串数组`);
      }
    } else if (key === "env") {
      if (value === null || typeof value !== "object" || Array.isArray(value)) {
        issues.push(`lane "${id}" 的 wiring.env 必须是对象`);
      } else {
        for (const [name, envValue] of Object.entries(value)) {
          if (typeof envValue !== "string") issues.push(`lane "${id}" 的 wiring.env.${name} 值必须是字符串`);
        }
      }
    } else if (key === "sessionReuse") {
      if (value !== null && !SESSION_REUSE_POLICIES.includes(value)) {
        issues.push(`lane "${id}" 的 wiring.sessionReuse 不在闭集 ${SESSION_REUSE_POLICIES.join("/")} 或 null`);
      }
    } else if (typeof value !== "string" || value.trim().length === 0) {
      issues.push(`lane "${id}" 的 wiring.${key} 必须是非空字符串`);
    }
  }
  return issues;
}

/**
 * 一条车道的 certification 形状 issue（纯函数；空数组=合法）：必须是
 * {profile: "<档位>"}，档位在 LANE_CERTIFICATION_PROFILES 闭集。drills 不存
 * （由档位推出），出现即未知键。**每条车道都必须声明**——认证计划只来自车道表。
 */
export function validateLaneCertificationIssues(lane) {
  const id = typeof lane?.id === "string" ? lane.id : "?";
  const cert = lane?.certification;
  if (cert === undefined) {
    return [`lane "${id}" 缺 certification（每条车道都要声明认证档位：{"profile": "${LANE_CERTIFICATION_PROFILES[1]}"}）`];
  }
  if (cert === null || typeof cert !== "object" || Array.isArray(cert)) {
    return [`lane "${id}" 的 certification 必须是对象（{"profile": "<档位>"}）`];
  }
  const issues = [];
  for (const key of Object.keys(cert)) {
    if (!CERTIFICATION_KEYS.has(key)) {
      issues.push(`lane "${id}" 的 certification 含未知键 "${key}"（只允许 profile——drills 由档位推出）`);
    }
  }
  if (typeof cert.profile !== "string" || !LANE_CERTIFICATION_PROFILES.includes(cert.profile)) {
    issues.push(`lane "${id}" 的 certification.profile 必须是 ${LANE_CERTIFICATION_PROFILES.join("/")} 之一`);
  }
  return issues;
}

function isBlank(v) { return v === undefined || v === null || (typeof v === "string" && v.trim() === ""); }

// ===== dispatchHold（Owner 的车道暂停派发说明，TD-283 语义合同） =====
//
// 它是结构化事实，不是接线轴：laneAxes 不含它，解析器不因它改变任何裁定
//（WAO 只告知、不拦截，决定权在 Lead）。原话住私有注册表
// lanePolicy[id].dispatchHold——车道表不携带；这里保留形状校验（lanePolicy 的
// 值与 advisory 行共用）与残留观察。
//
// 形状约束 = 可选字符串，去首尾空白后非空、不超过 200 字符、不含控制字符或行
// 分隔符；不合法按"未给"处理（fail-to-null，不拦任何读取面）。

/** dispatchHold 的长度上限（字符）。 */
export const DISPATCH_HOLD_MAX_CHARS = 200;

/** 形状校验（纯函数）：合法返回原值（原话照录，不 trim），否则 null。 */
export function validDispatchHold(value) {
  if (typeof value !== "string") return null;
  if (value.trim() === "" || value.length > DISPATCH_HOLD_MAX_CHARS) return null;
  if (/[\p{Cc}\u2028\u2029]/u.test(value)) return null;
  return value;
}

/**
 * 车道表残留个人设定的指路观察（纯函数）：dispatchHold 原字段还写在 lanes.json
 * 里（用户没搬完的旧文件）时，给一条说清去处的观察；车道表本身照常合法、车道
 * 照常可用——这里不读残留值，也不出 issue。
 * @param {object} doc 已解析的 lanes.json 文档对象
 * @returns {string[]}
 */
export function laneResidueObservations(doc) {
  const observations = [];
  const lanes = doc && typeof doc === "object" && Array.isArray(doc.lanes) ? doc.lanes : [];
  for (const lane of lanes) {
    if (!lane || typeof lane !== "object") continue;
    for (const key of Object.keys(lane)) {
      if (LANE_RESIDUE_KEYS.has(key)) {
        observations.push(`lane "${lane.id ?? "?"}" 的 ${key} 还在车道表里——搬到私有注册表 lanePolicy["${escapeControlChars(String(lane.id ?? "?"))}"].${key}，这里不再读`);
      }
    }
  }
  return observations;
}

/**
 * 某车道的暂停派发说明（纯读取）：**只从句柄取**（`handle.dispatchHolds()`——车道
 * 信息的唯一合成入口；不再接受原始车道表，一处事实只有这一个取法）。无该车道/
 * 无句柄视图 → null。CLI run、会审席位与 onboarding/doctor 的派发 advisory 共用本面。
 */
export function laneDispatchHold(handle, laneId) {
  if (typeof laneId !== "string") return null;
  const holds = dispatchHoldsByLane(handle);
  return Object.prototype.hasOwnProperty.call(holds, laneId) ? holds[laneId] : null;
}

/**
 * TD-283：Owner 暂停说明的 advisory 行（"只告知不拦截"——派发照常进行）。
 * 形制与资源计数 advisory 行同款；无说明/坏形状不出行。
 * @param {string} laneId
 * @param {string|null} hold 私有注册表 lanePolicy 的 dispatchHold 原话（已过 validDispatchHold）
 * @returns {string|null}
 */
export function dispatchHoldAdvisoryLine(laneId, hold) {
  const text = validDispatchHold(hold);
  if (text === null || typeof laneId !== "string") return null;
  return `[wao] advisory: lane ${laneId} dispatchHold="${text}" — Owner 的暂停派发说明，仅提示不拦截；派发照常进行，决定权在 Lead`;
}

/**
 * 车道表里全部合法 dispatchHold 的映射 {laneId: 原话}——从句柄的暂停映射取
 * （`handle.dispatchHolds()`，与 laneView 同一次合成；不再接受原始车道表）。
 * 没有该视图的瘦对象（测试注入）→ 空映射，不猜。
 */
export function dispatchHoldsByLane(handle) {
  if (handle && typeof handle.dispatchHolds === "function") {
    const holds = handle.dispatchHolds();
    if (holds && typeof holds === "object") return holds;
  }
  return {};
}

/**
 * 公开四轴读取的单一出处（backend/modelId/providerID/effort，null 归一）：
 * wao lanes、lead_preflight 与车道表重复轴校验共用，只从车道表读。
 */
export function laneAxes(lane) {
  return {
    backend: lane?.backend ?? null,
    modelId: lane?.model?.id ?? null,
    providerID: lane?.model?.providerID ?? null,
    effort: lane?.reasoning?.effort ?? null,
  };
}

/** 生效条目侧的四轴（与 laneAxes 同形；展示/身份比对共用）。 */
export function agentAxes(agent) {
  return {
    backend: agent?.backend ?? null,
    modelId: agent?.model?.id ?? null,
    providerID: agent?.model?.providerID ?? null,
    effort: agent?.reasoning?.effort ?? null,
  };
}

/**
 * 0045 R4/W4b："终局复用策略归角色"落地——config/roles.json（git 跟踪、键白名单、
 * 闭集校验）加载。文件缺失=空政策（所有角色不复用；席位兼容来源按 effectiveSessionReuse）。
 * 结构 issue 与 lanes.json 同纪律（调用方决定消费语义）。
 * @param {string} [explicitPath] 显式路径（注入缝——生产恒读安装根的
 *   config/roles.json；解析语义同 loadLanesConfig 的 explicitPath）
 */
const ROLE_POLICY_TOP_KEYS = new Set(["schema", "roles", "_comment"]);
const ROLE_POLICY_KEYS = new Set(["sessionReuse"]);
export const SESSION_REUSE_POLICIES = Object.freeze(["lead_workspace"]);

export function loadRolePolicies(explicitPath) {
  let raw;
  const path = typeof explicitPath === "string"
    ? (isAbsolute(explicitPath) ? explicitPath : join(WAO_ROOT, explicitPath))
    : join(WAO_ROOT, "config", "roles.json");
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    return { ok: true, path, roles: {}, issues: [] };
  }
  let doc;
  const issues = [];
  try {
    // TD-318（二）：解析失败只报"roles.json不是合法的 JSON（第 X 行第 Y 列）"，
    // 不携带源文本。
    doc = safeJsonParse(raw, "roles.json");
  } catch (e) {
    return { ok: false, path, roles: {}, issues: [e.message] };
  }
  if (doc.schema !== 1) issues.push("roles.json schema 必须为 1");
  for (const k of Object.keys(doc)) {
    if (!ROLE_POLICY_TOP_KEYS.has(k)) issues.push(`未知顶层键 "${k}"`);
  }
  const roles = {};
  for (const [roleId, policy] of Object.entries(doc.roles ?? {})) {
    if (!ID_RE.test(roleId)) { issues.push(`角色政策键 "${roleId}" 不合字母表`); continue; }
    if (!policy || typeof policy !== "object") { issues.push(`角色 "${roleId}" 政策必须是对象`); continue; }
    for (const k of Object.keys(policy)) {
      if (!ROLE_POLICY_KEYS.has(k)) issues.push(`角色 "${roleId}" 未知政策键 "${k}"`);
    }
    if (policy.sessionReuse !== undefined && !SESSION_REUSE_POLICIES.includes(policy.sessionReuse)) {
      issues.push(`角色 "${roleId}" sessionReuse 不在闭集 ${SESSION_REUSE_POLICIES.join("/")}`);
    }
    roles[roleId] = { sessionReuse: policy.sessionReuse ?? null };
  }
  return { ok: issues.length === 0, path, roles, issues };
}

/**
 * 生效复用策略（R4 裁定：归角色；席位字段降级为兼容来源）：
 *   ① roles.json[roleId].sessionReuse（角色政策，终局权威）；
 *   ② 缺席时：席位条目自带 sessionReuse 且派发角色=该席位原生角色
 *      （systemPrompt stem===roleId）→ 兼容生效（过渡期，席位政策随 W4d 重键消失）；
 *   ③ 其余（跨帽/显式组合/无政策）→ null（绝不把接线席位的策略继承成角色策略）。
 * @returns {"lead_workspace"|null}
 */
export function effectiveSessionReuse({ roleId, agent, rolePolicies }) {
  const policies = rolePolicies ?? loadRolePolicies().roles;
  const rolePolicy = roleId !== undefined && roleId !== null ? policies[roleId] : undefined;
  if (rolePolicy !== undefined) return rolePolicy.sessionReuse ?? null;
  if (roleId === undefined || roleId === null) {
    // 纯 legacy 调用（无角色维度）：席位字段是唯一政策源（pre-W4b 语义保持）。
    return agent?.sessionReuse ?? null;
  }
  if (agent && typeof agent.systemPrompt === "string" && agent.systemPrompt.endsWith(".md")) {
    const stem = agent.systemPrompt.split("/").pop().slice(0, -3);
    if (roleId === stem && agent.sessionReuse !== undefined) return agent.sessionReuse ?? null;
  }
  return null;
}

/**
 * 结构校验（纯函数，G1/G2）：未知键整文件拒、lane id/别名跨车道/wiringAgent/
 * 公开轴三元组全局唯一、别名值只允许 {role}、id 受字母表限制。
 * @param {object} doc 已解析的 lanes.json 文档对象
 * @returns {string[]} issues（空=结构合法）
 */
export function validateLanesStructure(doc) {
  const issues = [];
  if (!doc || typeof doc !== "object") return ["lanes.json 顶层必须是对象"];
  if (doc.schema !== 2) issues.push("schema 必须为 2（W4d：接线归注册表车道键，本表无 wiringAgent）");
  for (const k of Object.keys(doc)) {
    if (!TOP_KEYS.has(k)) issues.push(`未知顶层键 "${k}"（白名单 ${[...TOP_KEYS].join("/")}）`);
  }
  // b158a 修复一：lanes 数组缺席（如只有 {"schema":2}）= 不合法——loadLanesConfig
  // 会把缺席归一成空数组，"合法空表"与"缺 lanes"的区分只能在这层做；显式
  // lanes: [] 保持合法。
  if (doc.lanes === undefined) issues.push("lanes 数组缺席（空表须显式 lanes: []）");
  if (doc.lanes !== undefined && !Array.isArray(doc.lanes)) issues.push("lanes 必须是数组");
  const lanes = Array.isArray(doc.lanes) ? doc.lanes : [];
  const seenLaneIds = new Set();
  const seenAliases = new Map();
  const seenAxes = new Set();
  const rolesHint = new Set();
  for (const lane of lanes) {
    if (!lane || typeof lane !== "object") { issues.push("lane 条目必须是对象"); continue; }
    for (const k of Object.keys(lane)) {
      if (LANE_RESIDUE_KEYS.has(k)) continue; // 残留个人设定：指路观察（laneResidueObservations），不拒整表
      if (!LANE_KEYS.has(k)) issues.push(`lane "${lane.id ?? "?"}" 未知键 "${k}"`);
    }
    if (typeof lane.id !== "string" || !ID_RE.test(lane.id)) issues.push(`lane id "${String(lane.id)}" 不合字母表`);
    else if (seenLaneIds.has(lane.id)) issues.push(`lane id "${lane.id}" 重复`);
    else seenLaneIds.add(lane.id);
    if (lane.wiringAgent !== undefined) {
      issues.push(`lane "${lane.id}" 含 wiringAgent——W4d 终局本表禁用该过渡字段（接线=注册表车道键）`);
    }
    // 车道表一条车道的全部仓库事实——wiring（默认接线，键白名单）与
    // certification（认证档位，闭集）。拼错即整文件拒（不静默落到 sentinel 分支）。
    issues.push(...validateLaneWiringIssues(lane));
    issues.push(...validateLaneCertificationIssues(lane));
    const axesKey = JSON.stringify(laneAxes(lane));
    const prior = seenAxes.has(axesKey);
    if (prior) issues.push(`lane "${lane.id}" 公开轴与既有车道重复（G2）`);
    else seenAxes.add(axesKey);
    if (lane.aliases && typeof lane.aliases === "object") {
      for (const [alias, spec] of Object.entries(lane.aliases ?? {})) {
        if (!ID_RE.test(alias)) { issues.push(`别名 "${alias}" 不合字母表`); continue; }
        if (seenAliases.has(alias)) issues.push(`别名 "${alias}" 被 ${seenAliases.get(alias)} 与 ${lane.id} 双挂（G2 别名劫持面）`);
        else seenAliases.set(alias, lane.id);
        if (!spec || typeof spec !== "object" || Object.keys(spec).some((k) => !ALIAS_KEYS.has(k))) {
          issues.push(`别名 "${alias}" 值只允许 {role}（G3）`);
        } else if (typeof spec.role !== "string" || !ID_RE.test(spec.role)) {
          issues.push(`别名 "${alias}" role 不合字母表`);
        } else rolesHint.add(spec.role);
      }
    }
  }
  return issues;
}

/**
 * 加载并结构校验 config/lanes.json（G1/G2）。结构性错误整文件拒（返回 issues，
 * 调用方决定降级语义——alias 侧 WARN、explicit 侧拒）。文件缺失 = {lanes: []}
 * （未启用车道表，别名全走 legacy-agent——H2 换机零破坏路径）。
 * @param {string} [explicitPath] 显式车道表路径（缺省读本安装 config/lanes.json）
 */
export function loadLanesConfig(explicitPath) {
  const path = typeof explicitPath === "string"
    ? (isAbsolute(explicitPath) ? explicitPath : join(WAO_ROOT, explicitPath))
    : join(WAO_ROOT, "config", "lanes.json");
  let raw;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    return { ok: true, path, sha256: null, lanes: [], issues: [], rolesHint: [], observations: [] };
  }
  return lanesDocFromRaw(raw, { path });
}

/**
 * 由**已有字节**构造车道表读取结果（与 loadLanesConfig 同一实现与同一哈希公式）：
 * 一次性迁移要先算起始 SHA-256、随后用同一份字节解析——不再另读一遍文件。
 * `observations` 携带残留个人设定的指路观察（文件本身照常合法）。
 * @param {string} raw 文件原文（utf8 字符串）
 * @param {{path?: string|null}} [options]
 */
export function lanesDocFromRaw(raw, { path = null } = {}) {
  const sha256 = createHash("sha256").update(raw, "utf8").digest("hex");
  let doc;
  try {
    // TD-318（二）：同 loadRolePolicies——解析失败固定文案 + 行列号，不带源文本。
    doc = safeJsonParse(raw, "lanes.json");
  } catch (e) {
    return { ok: false, path, sha256, lanes: [], issues: [e.message], rolesHint: [], observations: [] };
  }
  const issues = validateLanesStructure(doc);
  // 顶层不是对象（如文件内容为 null）、lanes 不是数组或条目不是对象时，结构校验
  // 已出 issue（ok:false）。返回的 lanes 只含对象条目：本函数与下游的绑定校验、
  // 解析器都不因坏条目抛错。
  const lanes = doc && typeof doc === "object" && Array.isArray(doc.lanes)
    ? doc.lanes.filter((l) => l !== null && typeof l === "object")
    : [];
  const rolesHint = [];
  for (const lane of lanes) {
    for (const spec of Object.values(lane.aliases ?? {})) {
      if (spec && typeof spec.role === "string") rolesHint.push(spec.role);
    }
  }
  return {
    ok: issues.length === 0,
    path,
    sha256,
    lanes,
    issues,
    rolesHint: [...new Set(rolesHint)].sort(),
    observations: laneResidueObservations(doc),
  };
}

// validateLanesAgainstRegistry 删除——它校验的"每车道有接线条目 +
// 公开轴比对"属于"注册表承载接线"的旧模型。新模型下注册表只写本机差异
// （laneOverrides）与自包含条目，车道是否启用、条目是否合法由 registry validate
// （validateRegistryBlocks / 逐条 normalizeAgent）负责，没有第二份跨文件绑定校验。
/**
 * 启用一条车道的**唯一提示文案**：不要让人手写
 * `laneOverrides: {} `——有必需本机键的车道（zcode 的 binary、kimi 的 serveUrl 等）
 * 照做会让合成后的条目过不了 normalizeAgent，所有派发都失败。统一走 onboarding：
 * 它按 probeMachineWiring 的 requiredKeys 先核实/点名缺失的本机键。
 * @param {string} laneId
 * @param {string[]} [requiredKeys] 该后端必需的本机键（可用时点名）
 * @returns {string}
 */
export function laneEnableHint(laneId, requiredKeys = []) {
  const keys = Array.isArray(requiredKeys) ? requiredKeys.filter((k) => typeof k === "string" && k.length > 0) : [];
  const keyText = keys.length > 0 ? `该车道还需要本机值：${keys.join("、")}。` : "";
  return `启用它请运行：npm run cli -- wao onboarding --agent ${laneId} --apply（会先核实本机必需值）。${keyText}`;
}

/**
 * 派发目标解析（纯函数；两席裁定语义）。**只收本次请求的注册表句柄**（车道信息
 * 唯一合成入口，入口合成一次往下传）：车道表取 `handle.lanesDoc`，生效条目取
 * `handle.listAgents()`——解析器不再接原始车道表/注册表映射两套输入。
 * roleLibrary 为合法 roleId 闭集（由调用方从 config/roles/ 枚举传入——本模块不
 * 读角色目录，保持单一职责）。
 * @param {object} input.handle 本次请求的注册表句柄（可为只读面注入的任意
 *   readRegistry 形状对象；无 listAgents 时按"空注册表"解析）
 * @param {object} [input.lanesDoc] 显式车道表（可选的解析输入；缺省取句柄里的
 *   `handle.lanesDoc`。只给对象注入测试缝用，不读盘、不重建句柄）
 * @returns {{kind:"resolved", source:"alias"|"explicit"|"legacy-agent", agentId,
 *            laneId?:(string|null), roleId?:(string|null), wiringAgent?:(string|null),
 *            lanesSha256?:(string|null)}}
 *          |{kind:"error", code, message, received, choices}
 */
export function resolveDispatchTarget({ handle, lanesDoc: lanesDocOverride, agentId, lane, role, roleLibrary }) {
  // 车道表缺省随句柄（生产路径：两者本就是同一个对象）。对象注入测试缝需要"句柄
  // 按自包含语义合成、解析要真实车道表"时，调用方直接给这一张表（不再拼混合对象）。
  const lanesDoc = lanesDocOverride !== undefined ? (lanesDocOverride ?? null) : (handle?.lanesDoc ?? null);
  const registryAgents = typeof handle?.listAgents === "function"
    ? Object.fromEntries(handle.listAgents().map((a) => [a.id, a]))
    : {};
  const hasAgent = !isBlank(agentId);
  const hasLane = !isBlank(lane);
  const hasRole = !isBlank(role);
  const lanes = lanesDoc?.lanes ?? [];
  const laneIds = lanes.map((l) => l.id).sort();
  const roles = [...roleLibrary].sort();
  const aliasMap = new Map();
  for (const l of lanes) for (const a of Object.keys(l.aliases ?? {})) aliasMap.set(a, l);
  // R4（auditor_claude 红队）守卫落地：结构 issues 在派发路径上必须被消费——
  // explicit 侧整表即拒（lanes_config_invalid 新闭集码）；alias 侧降级 legacy-agent
  // （零破坏）。此前"整文件拒"只活在注释里。
  const lanesStructurallyInvalid = Array.isArray(lanesDoc?.issues) && lanesDoc.issues.length > 0;

  const safe = (v) => (typeof v === "string" && ID_RE.test(v) ? v : "<未回显：非规范字符>");

  // 输入形态闭集：{agentId} 或 {lane, role}，二选一（auditor R3）。
  if (hasAgent && (hasLane || hasRole)) {
    return {
      kind: "error", code: "dispatch_selector_invalid",
      received: { agentId: safe(agentId), lane: safe(lane), role: safe(role) },
      choices: { forms: ["agentId", "lane+role"], lanes: laneIds, roles },
      message: "dispatch_selector_invalid: 收到 agentId 与 lane/role 混用。只允许：agentId；或 lane + role。",
    };
  }
  if (hasLane !== hasRole) {
    return {
      kind: "error", code: "dispatch_selector_invalid",
      received: { lane: safe(lane), role: safe(role) },
      choices: { forms: ["agentId", "lane+role"], lanes: laneIds, roles },
      message: `dispatch_selector_invalid: lane 与 role 必须成对提供（收到 ${hasLane ? "仅 lane" : "仅 role"}）。`,
    };
  }
  if (lanesStructurallyInvalid && hasLane && hasRole) {
    return {
      kind: "error", code: "lanes_config_invalid",
      received: { lane: safe(lane), role: safe(role) },
      choices: { forms: ["agentId", "lane+role"] },
      // TD-318 复核：issue 明细携带配置来源值（未知键名等自由文本）——拼进拒绝
      // 消息前先过控制字符转义（CLI 原样 throw、MCP 原样进 content.text）。
      message: `lanes_config_invalid: config/lanes.json 结构校验未过（${lanesDoc.issues.length} 项 issue）——explicit 派发整表拒绝；修复 lanes.json 或按 agentId 派发。明细：${escapeControlChars(lanesDoc.issues.slice(0, 3).join("；"))}`,
    };
  }

  if (hasAgent) {
    const name = String(agentId).trim();
    const aliasLane = aliasMap.get(name);
    if (aliasLane && !lanesStructurallyInvalid) {
      // W4d（R5 裁定：别名=执行）：别名→车道→注册表车道键直取接线，角色=别名表
      // 声明的角色。b158a：注册表轴与车道轴不一致（H2）不再降级 legacy-agent——
      // 四轴以车道表为唯一出处，私有残留不影响解析；降级条件只剩"接线缺席/角色
      // 未声明"。
      const wiring = registryAgents?.[aliasLane.id];
      const declaredRole = aliasLane.aliases[name]?.role;
      if (wiring && declaredRole !== undefined) {
        return {
          kind: "resolved", source: "alias", agentId: aliasLane.id,
          laneId: aliasLane.id, roleId: declaredRole,
          lanesSha256: lanesDoc?.sha256 ?? null,
        };
      }
    }
    if (registryAgents?.[name]) {
      return {
        kind: "resolved", source: "legacy-agent", agentId: name,
        laneId: null, roleId: null, wiringAgent: null, lanesSha256: null,
      };
    }
    return {
      kind: "error", code: "unknown_agent",
      received: { agentId: safe(agentId) },
      choices: { aliases: [...aliasMap.keys()].sort(), lanes: laneIds, roles },
      message: `unknown_agent: 收到 agentId="${safe(agentId)}"；不在注册表、也不在车道别名表。`,
    };
  }

  if (hasLane && hasRole) {
    const laneName = String(lane).trim();
    const roleName = String(role).trim();
    const targetLane = lanes.find((l) => l.id === laneName);
    if (!targetLane) {
      return {
        kind: "error", code: "unknown_lane",
        received: { lane: safe(lane), role: safe(role) },
        choices: { lanes: laneIds, roles },
        message: registryAgents?.[laneName]
          ? `unknown_lane: 收到 lane="${safe(laneName)}"；它是私有注册表的车道，角色已写在条目里——只按 agentId 派，不带 lane/role。`
          : `unknown_lane: 收到 lane="${safe(laneName)}"；该车道未注册。`,
      };
    }
    if (!roles.includes(roleName)) {
      return {
        kind: "error", code: "unknown_role",
        received: { lane: safe(laneName), role: safe(role) },
        choices: { lanes: laneIds, roles },
        message: `unknown_role: 收到 role="${safe(roleName)}"；该角色不在角色库。`,
      };
    }
    // W4d：接线=注册表车道键条目直取（无 wiringAgent 过渡字段）。
    const wiring = registryAgents?.[targetLane.id];
    if (!wiring) {
      return {
        kind: "error", code: "lane_not_enabled",
        received: { lane: safe(laneName), role: safe(roleName) },
        choices: { lanes: laneIds, roles },
        message: `lane_not_enabled: lane "${escapeControlChars(laneName)}" 未在本机注册表启用（laneOverrides 没有键 ${escapeControlChars(targetLane.id)}）。${laneEnableHint(escapeControlChars(targetLane.id))}`,
      };
    }
    // b158a（Owner 2026-11-27 决定，退役决定 0045 G4 的"注册表赢"拒绝）：车道表
    // 是四轴唯一出处——接线条目在场即可解析，私有残留四轴与车道表不一致不再
    // 拒绝（doctor / lead_preflight / wao lanes 给事实观察，读取原始视图）。
    // "注册表里没有这条车道的接线条目"的拒绝保留（下方 lane_not_enabled）。
    return {
      kind: "resolved", source: "explicit", agentId: targetLane.id,
      laneId: targetLane.id, roleId: roleName,
      lanesSha256: lanesDoc?.sha256 ?? null,
    };
  }

  return {
    kind: "error", code: "dispatch_selector_invalid",
    received: {},
    choices: { forms: ["agentId", "lane+role"], lanes: laneIds, roles },
    message: "dispatch_selector_invalid: 未提供派发目标。只允许：agentId；或 lane + role。",
  };
}
