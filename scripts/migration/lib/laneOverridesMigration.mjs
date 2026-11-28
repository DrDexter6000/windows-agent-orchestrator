// scripts/migration/lib/laneOverridesMigration.mjs
//
// 旧格式私有注册表 → 新格式（laneOverrides + agents 两块）的一次性迁移
// 内核（纯函数，零 I/O）。迁移脚本与只读对拍脚本共用同一实现。
//
// 旧语义按文件区分（迁移前基线）：
//   - 旧的**默认**注册表：第 158a 语义——车道四轴盖在条目上（mergeLaneAxes）；
//   - 旧的**外来**文件：条目自带的四轴生效。它的车道 id 条目只有四轴与车道表完全
//     相同时才能转进 laneOverrides；不同就拒写，提示改名后作为自包含条目保留。
//
// 改写规则：
//   - 车道 id 条目 → laneOverrides[id]，只保留与合成结果不同的顶层键；车道 wiring 有
//     而旧条目没有的键，写成保持旧行为的显式值（args: []、env: {}、sessionReuse: null）。
//   - 表达不了的整份不写，报出车道 id 和键名（标量要"没有"，或 model/reasoning 里
//     有附加键）。
//   - 旧矩阵里车道行删掉（按 agentId 报出）；悬空行删掉（按 agentId 报出）；自包含
//     条目的行保留。
//   - 迁移完成的判据：没有车道 id 留在 agents，旧矩阵里没有车道行。
//   - 自检是**行为等价**，不是对象相等：逐车道比较迁移前后的生效接线，再比较规范化
//     后的认证计划（case 数、profile、drills、requiredCategories、optional、
//     expectComplete、expectText）。任何一项不等就一个字不写。
import { composeLaneEntry, mergeLaneAxes } from "../../../src/registry.js";
// "已迁完"判据与 onboarding 共用同一实现（纯函数，放在 application 层）。
import { migrationStatus } from "../../../src/application/laneOverridesStatus.js";
export { migrationStatus };
import { defaultDrillsForProfile, declaresWriteSandbox } from "../../reliability/matrix.mjs";

const WIRING_SCALARS = ["credentialEnv", "tokenEnv"];

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function deepEqual(a, b) {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, i) => deepEqual(item, b[i]));
  }
  if (isPlainObject(a) || isPlainObject(b)) {
    if (!isPlainObject(a) || !isPlainObject(b)) return false;
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    for (const key of keys) {
      if (!deepEqual(a[key], b[key])) return false;
    }
    return true;
  }
  return false;
}

/** 键序无关的规范化字符串（仅用于比较，不用于输出）。 */
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (isPlainObject(value)) {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

/**
 * 行为等价规范化（比较用）：忽略 `_comment*`；`args` 缺席 ≡ []、`env` 缺席 ≡ {}；
 * 其余键原样（逐值比较）。与 spawn 的实际处理一致（processBackend / claudeCode 都把
 * 缺席当空数组/空对象）。
 */
function normalizeEntryForCompare(entry) {
  const out = {};
  for (const [key, value] of Object.entries(entry ?? {})) {
    if (key.startsWith("_comment")) continue;
    if (key === "args" && (value === undefined || (Array.isArray(value) && value.length === 0))) continue;
    if (key === "env" && (value === undefined || (isPlainObject(value) && Object.keys(value).length === 0))) continue;
    // sessionReuse: null ≡ 缺席（null = 每次开新会话 = 没有复用政策）。
    if (key === "sessionReuse" && (value === undefined || value === null)) continue;
    if (key === "model" && isPlainObject(value)) {
      // model.providerID: null ≡ 缺席（normalizeAgent 两者同义；合成器按缺席写）。
      const model = {};
      for (const [mk, mv] of Object.entries(value)) {
        if (mk === "providerID" && (mv === undefined || mv === null)) continue;
        model[mk] = mv;
      }
      out[key] = model;
      continue;
    }
    out[key] = value;
  }
  return out;
}

/** 两个生效条目的差异字段名（不含值；只报键路径）。 */
export function differingFields(before, after) {
  const a = normalizeEntryForCompare(before);
  const b = normalizeEntryForCompare(after);
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  const differing = [];
  for (const key of keys) {
    if (!deepEqual(a[key], b[key])) {
      if (key === "model" && isPlainObject(a.model) && isPlainObject(b.model)) {
        const modelKeys = new Set([...Object.keys(a.model), ...Object.keys(b.model)]);
        for (const mk of modelKeys) {
          if (!deepEqual(a.model[mk], b.model[mk])) differing.push(`model.${mk}`);
        }
      } else if (key === "reasoning" && isPlainObject(a.reasoning) && isPlainObject(b.reasoning)) {
        const reasoningKeys = new Set([...Object.keys(a.reasoning), ...Object.keys(b.reasoning)]);
        for (const rk of reasoningKeys) {
          if (!deepEqual(a.reasoning[rk], b.reasoning[rk])) differing.push(`reasoning.${rk}`);
        }
      } else {
        differing.push(key);
      }
    }
  }
  return differing.sort();
}

/** 车道四轴（按 null 归一比较）。 */
function laneAxesOf(lane) {
  return {
    backend: lane.backend ?? null,
    modelId: lane.model?.id ?? null,
    providerID: lane.model?.providerID ?? null,
    effort: lane.reasoning?.effort ?? null,
  };
}
function entryAxesOf(agent) {
  return {
    backend: agent?.backend ?? null,
    modelId: agent?.model?.id ?? null,
    providerID: agent?.model?.providerID ?? null,
    effort: agent?.reasoning?.effort ?? null,
  };
}
function axesFieldsDiffering(a, b) {
  return ["backend", "modelId", "providerID", "effort"].filter((k) => a[k] !== b[k]);
}

/**
 * 一条旧条目的生效条目（迁移前基线，按文件语义）。纯函数。
 * @param {object} agent 旧条目
 * @param {object} lane 车道表条目
 * @param {boolean} legacyDefault 是否旧的默认注册表（158a 语义：车道四轴盖在条目上）
 */
export function legacyEffectiveEntry(agent, lane, legacyDefault) {
  return legacyDefault ? mergeLaneAxes(agent, lane) : agent;
}

/**
 * 规范化后的认证计划（逐 case；drills 按 backend 规范化——与 matrix.normalizeDrills
 * 同一替换规则：含 sandboxEnforcement 的后端把 containmentEvidence 换掉）。
 * @param {object[]} rows buildCertificationMatrix 的行
 * @param {string} agentId
 * @returns {object[]}
 */
export function normalizedPlanOf(rows, agentId) {
  return rows
    .filter((row) => row.agentId === agentId)
    .map((row) => ({
      profile: row.profile ?? null,
      drills: [...(row.drills ?? [])],
      requiredCategories: [...(row.requiredCategories ?? [])],
      optional: row.optional ?? false,
      expectComplete: row.expectComplete ?? true,
      expectText: row.expectText ?? true,
    }));
}

function planComparable(plan) {
  return plan.map((c) => canonical(c)).sort();
}

/**
 * 由车道表 profile 推出的默认 drills（车道派生 case 的 drills 不存，由档位推出）。
 * 与 matrix.defaultDrillsForProfile 同一实现（本例用作纯计划比较的兜底）。
 */
export function drillsForLaneProfile(profile, backend) {
  const drills = defaultDrillsForProfile(profile, backend);
  const swap = (d) => (d === "containmentEvidence" && declaresWriteSandbox(backend) ? "sandboxEnforcement" : d);
  const out = [];
  for (const drill of drills.map(swap)) if (!out.includes(drill)) out.push(drill);
  return out;
}

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

/** 文件是否已是"新格式"（有 laneOverrides 键）。 */
export function hasLaneOverridesBlock(doc) {
  return isPlainObject(doc) && hasOwn(doc, "laneOverrides");
}

/**
 * 规划迁移（纯函数，零 I/O）。
 *
 * 语义（第二段）：
 *   - **已有 laneOverrides 的文件原样保留，绝不重建或清空**；同一车道 id 既在
 *     agents 又在 laneOverrides → 整份拒写（点名车道 id）。
 *   - 文件已有 laneOverrides 时按新格式处理：agents 里的车道 id 一律拒写（提示
 *     改名），不套第 158a 批语义。
 *   - 旧格式（没有 laneOverrides）：默认注册表按第 158a 语义迁移（四轴盖在条目
 *     上）；外来文件的车道条目四轴必须与车道表一致才能转进覆盖。
 *   - 表达不了的整份不写，报出车道 id 和键名。
 *   - 矩阵：删车道行与悬空行（按 agentId 报出）、自包含行去掉旧 label、
 *     同一自包含条目多行整份拒写。
 *   - two blocks 不是对象（[]、字符串）→ 拒写。
 *
 * @returns {{ok:true, doc:object, lanes:string[], preservedOverrides:string[],
 *            removedLaneRows:string[], removedDanglingRows:string[],
 *            laneCount:number, agentCount:number, changed:boolean}
 *          |{ok:false, refusals:Array<{laneId:string|null, field:string, reason:string}>}}
 */
export function planLaneOverridesMigration({ legacyDoc, lanesDoc, legacyDefault }) {
  const refusals = [];
  const refuse = (laneId, field, reason) => refusals.push({ laneId, field, reason });
  if (!isPlainObject(legacyDoc)) {
    return { ok: false, refusals: [{ laneId: null, field: "<root>", reason: "注册表顶层必须是对象（空数组/null/字符串都不是注册表）" }] };
  }
  const root = legacyDoc;
  const hasOverrides = hasLaneOverridesBlock(root);
  const overridesRaw = root.laneOverrides;
  const agentsRaw = root.agents;
  if (hasOverrides && !isPlainObject(overridesRaw)) {
    refuse(null, "laneOverrides", "laneOverrides 必须是对象");
  }
  if (agentsRaw !== undefined && !isPlainObject(agentsRaw)) {
    refuse(null, "agents", "agents 必须是对象");
  }
  if (refusals.length > 0) return { ok: false, refusals };

  const lanes = Array.isArray(lanesDoc?.lanes) ? lanesDoc.lanes.filter((l) => isPlainObject(l) && typeof l.id === "string") : [];
  const laneById = new Map(lanes.map((l) => [l.id, l]));
  const legacyAgents = isPlainObject(agentsRaw) ? agentsRaw : {};

  // 已有覆盖：逐条形状校验后原样保留（含不在车道表的退役键——不静默删除）。
  const laneOverrides = {};
  const preservedOverrides = [];
  for (const [id, value] of Object.entries(isPlainObject(overridesRaw) ? overridesRaw : {})) {
    if (!isPlainObject(value)) {
      refuse(id, "laneOverrides", "laneOverrides 的值必须是对象");
      continue;
    }
    laneOverrides[id] = value;
    preservedOverrides.push(id);
  }

  const agents = {};
  const agentEntries = [];
  // 悬空判断用集合（普通对象会被 __proto__ 赋值吞掉自有键）。
  const agentIds = new Set();
  const migrated = [];
  for (const [id, agent] of Object.entries(legacyAgents)) {
    const lane = laneById.get(id);
    if (!lane) {
      // 自包含条目：永不与车道表合并——原样保留（entries 数组防 __proto__ 被
      // 普通对象赋值当原型吞掉）。
      agents[id] = agent;
      agentEntries.push([id, agent]);
      agentIds.add(id);
      continue;
    }
    // 新格式文件（已有 laneOverrides）：agents 里的车道 id 是配置错误，
    // 不猜测它是不是旧车道条目。
    if (hasOverrides) {
      refuse(id, "agents", "文件已有 laneOverrides（新格式），agents 里不能再有车道 id——把试验条目改名并同步它的矩阵行");
      continue;
    }
    if (!isPlainObject(agent)) {
      refuse(id, "条目", "车道条目的旧值不是对象");
      continue;
    }
    if (!legacyDefault) {
      const differing = axesFieldsDiffering(entryAxesOf(agent), laneAxesOf(lane));
      if (differing.length > 0) {
        refuse(id, differing[0], "外来旧文件的车道条目四轴与车道表不同——改名后作为自包含条目保留，不自动转换");
        continue;
      }
    }
    const modelSiblings = isPlainObject(agent.model)
      ? Object.keys(agent.model).filter((k) => k !== "id" && k !== "providerID")
      : [];
    const reasoningSiblings = isPlainObject(agent.reasoning)
      ? Object.keys(agent.reasoning).filter((k) => k !== "effort")
      : [];
    if (modelSiblings.length > 0) refuse(id, `model.${modelSiblings[0]}`, "四轴的附加键无法在车道表表达（model 整块只从车道表来）");
    if (reasoningSiblings.length > 0) refuse(id, `reasoning.${reasoningSiblings[0]}`, "四轴的附加键无法在车道表表达（reasoning 整块只从车道表来）");
    if (modelSiblings.length > 0 || reasoningSiblings.length > 0) continue;

    const { backend: _b, model: _m, reasoning: _r, ...machine } = agent;
    const override = {};
    for (const [key, value] of Object.entries(machine)) override[key] = value;

    const wiring = isPlainObject(lane.wiring) ? lane.wiring : {};
    let unrepresentable = false;
    for (const key of Object.keys(wiring)) {
      if (hasOwn(machine, key)) continue;
      if (key === "args") override.args = [];
      else if (key === "env") override.env = {};
      else if (key === "sessionReuse") override.sessionReuse = null;
      else if (key === "cwd") continue;
      else if (WIRING_SCALARS.includes(key)) {
        refuse(id, key, "车道默认有该标量、旧条目没有——\"没有\"无法用覆盖表达");
        unrepresentable = true;
      } else {
        refuse(id, key, "车道默认有该键、旧条目没有——无法用覆盖表达");
        unrepresentable = true;
      }
    }
    if (!hasOwn(override, "cwd")) {
      refuse(id, "cwd", "旧条目没有 cwd——旧配置无法解析出工作目录，无法迁移");
      unrepresentable = true;
    } else if (override.cwd === "." && (wiring.cwd ?? ".") === ".") {
      delete override.cwd;
    }
    for (const key of Object.keys(override)) {
      if (hasOwn(wiring, key) && deepEqual(override[key], wiring[key])) delete override[key];
    }
    if (unrepresentable) continue;
    const before = legacyEffectiveEntry(agent, lane, legacyDefault);
    const after = composeLaneEntry(lane, override);
    const differing = differingFields(before, after);
    if (differing.length > 0) {
      for (const field of differing) refuse(id, field, "迁移前后生效接线不等（行为等价自检）");
      continue;
    }
    if (hasOwn(laneOverrides, id)) {
      refuse(id, "laneOverrides", "同一个车道 id 既在 agents 又在 laneOverrides——整份拒写");
      continue;
    }
    laneOverrides[id] = override;
    migrated.push(id);
  }

  // 矩阵：车道行与悬空行删除；自包含行去 label；同一自包含条目多行拒写。
  const legacyMatrix = Array.isArray(root.certification?.matrix) ? root.certification.matrix : [];
  const removedLaneRows = [];
  const removedDanglingRows = [];
  const keptRows = [];
  const rowsPerAgent = new Map();
  for (const row of legacyMatrix) {
    if (!isPlainObject(row) || typeof row.agentId !== "string") {
      removedDanglingRows.push("?");
      continue;
    }
    if (laneById.has(row.agentId)) {
      removedLaneRows.push(row.agentId);
      continue;
    }
    if (!agentIds.has(row.agentId)) {
      removedDanglingRows.push(row.agentId);
      continue;
    }
    rowsPerAgent.set(row.agentId, (rowsPerAgent.get(row.agentId) ?? 0) + 1);
    const { label: _label, ...rest } = row;
    keptRows.push(rest);
  }
  for (const [id, count] of rowsPerAgent) {
    if (count > 1) refuse(id, "certification.matrix", `旧自包含条目有 ${count} 行矩阵（新格式至多一行）——整份拒写`);
  }

  if (refusals.length > 0) return { ok: false, refusals };

  const out = {};
  for (const [key, value] of Object.entries(root)) {
    if (key === "laneOverrides" || key === "agents" || key === "certification") continue;
    out[key] = value;
  }
  // 用 Object.fromEntries 重新落成**普通对象**——它按 CreateDataProperty
  // 写入，自包含 id 叫 __proto__ 时是普通自有键（不会被静默吞掉），同时不改变
  // 对象的原型链（普通 {} 语义，deepEqual 友好）。
  out.laneOverrides = Object.fromEntries(Object.entries(laneOverrides));
  // 自包含条目走 entries 数组（__proto__ 也能落成普通自有键）。
  out.agents = Object.fromEntries(agentEntries);
  if ("certification" in root) {
    out.certification = { ...root.certification, matrix: keptRows };
  }

  return {
    ok: true,
    doc: out,
    lanes: migrated,
    preservedOverrides,
    removedLaneRows: [...new Set(removedLaneRows)],
    removedDanglingRows: [...new Set(removedDanglingRows)],
    laneCount: Object.keys(laneOverrides).length,
    agentCount: Object.keys(agents).length,
    changed: JSON.stringify(out) !== JSON.stringify(root),
  };
}

/**
 * 替换前复核（纯函数）：注册表与车道表两份文件的 SHA-256 任一变化 → 返回原因，
 * 否则 null。
 */
export function unchangedGuard({ registryStart, registryNow, lanesStart, lanesNow }) {
  if (registryNow !== registryStart) return "registry-changed";
  if (lanesNow !== lanesStart) return "lanes-changed";
  return null;
}

/**
 * "只差档位"判据（纯函数，唯一一处）：取旧文件里该车道的**原始矩阵行**，只把
 * profile 换成车道表档位，其余字段（drills 等）原样保留；用同一个 buildMatrix
 * 重新算这条车道的计划。返回规范化计划（调用方与迁移后的计划全等比较）。
 * @param {object} input
 * @param {object} input.legacyDoc 旧文件
 * @param {object} input.lane 车道表条目
 * @param {string} input.laneId
 * @param {object} input.effectiveEntry 迁移后的生效条目（供 buildMatrix 派生身份）
 * @param {Function} input.buildMatrix 计划构建（迁移脚本注入）
 * @returns {Array<object>} 规范化计划（该车道）
 */
export function plannedPlanWithLaneProfile({ legacyDoc, lane, laneId, effectiveEntry, buildMatrix }) {
  const rawRows = Array.isArray(legacyDoc?.certification?.matrix) ? legacyDoc.certification.matrix : [];
  const laneRows = rawRows.filter((row) => isPlainObject(row) && row.agentId === laneId);
  const profile = typeof lane?.certification?.profile === "string" ? lane.certification.profile : "basic";
  // 只换 profile，其余字段原样保留（显式 drills 带着；没写的不补）。
  const mutated = laneRows.map((row) => ({ ...row, profile }));
  const rows = buildMatrix({
    agents: { [laneId]: effectiveEntry ?? {} },
    certification: { ...(legacyDoc?.certification ?? {}), matrix: mutated },
  });
  return normalizedPlanOf(rows, laneId);
}

/**
 * 对拍（只读，纯函数）：比较"迁移前语义的生效条目"与"迁移后新语义的生效条目"。
 * 覆盖**前后车道的并集**——新启用（newly-enabled）、被停用（disabled）都报出来。
 * "迁移前"的认证计划用迁移前**实际生效**的条目构造（旧默认文件按第 158a 批合并后
 * 的条目；已带 laneOverrides 的文件按它自己的合成结果）。
 *
 * @param {object} input
 * @param {object} input.legacyDoc 迁移前文档
 * @param {object} input.migratedDoc 迁移后文档
 * @param {object} input.lanesDoc 车道表
 * @param {boolean} input.legacyDefault 旧文件是否本安装默认注册表
 * @param {Function} input.buildMatrix 计划构建：({agents, certification} | handle) => rows
 * @param {Function} input.registryFromDoc 句柄构造（注入）
 * @returns {Array<{laneId:string, status:"same"|"different"|"newly-enabled"|"disabled",
 *                  fields:string[], planSame:boolean}>}
 */
export function compareLaneSemantics({ legacyDoc, migratedDoc, lanesDoc, legacyDefault, buildMatrix, registryFromDoc }) {
  const lanes = Array.isArray(lanesDoc?.lanes) ? lanesDoc.lanes.filter((l) => isPlainObject(l) && typeof l.id === "string") : [];
  const laneById = new Map(lanes.map((l) => [l.id, l]));
  const legacyAgents = isPlainObject(legacyDoc?.agents) ? legacyDoc.agents : {};
  const legacyHasOverrides = hasLaneOverridesBlock(legacyDoc);

  // 迁移前生效条目 + 迁移前启用车道的集合。
  const beforeEntries = new Map();
  let beforeHandle = null;
  if (legacyHasOverrides) {
    // 迁移前已经是新格式：按它自己的合成结果（laneOverrides 原样 + agents 自包含）。
    try {
      beforeHandle = registryFromDoc(legacyDoc, lanesDoc);
      for (const [id, entry] of beforeHandle.effectiveEntries()) beforeEntries.set(id, entry);
    } catch {
      // 旧文档本身不合法时退回逐条旧语义（调用方会因合成失败另报；这里只为对拍）。
      for (const [id, agent] of Object.entries(legacyAgents)) beforeEntries.set(id, agent);
    }
  } else {
    for (const [id, agent] of Object.entries(legacyAgents)) {
      const lane = laneById.get(id);
      beforeEntries.set(id, lane ? legacyEffectiveEntry(agent, lane, legacyDefault) : agent);
    }
  }
  const beforeEnabled = new Set(
    [...beforeEntries.keys()].filter((id) => laneById.has(id)),
  );

  const afterHandle = registryFromDoc(migratedDoc, lanesDoc);
  const afterEntries = new Map(afterHandle.effectiveEntries());
  const afterEnabled = new Set([...afterEntries.keys()].filter((id) => laneById.has(id)));

  // "迁移前"的认证计划从迁移前文件**合成后的句柄**算（不能直接拿原始矩阵行：
  // 新格式文件里残留的车道行/悬空行/旧 label 不算旧计划的一部分）。
  const oldRows = legacyHasOverrides && beforeHandle !== null
    ? buildMatrix(beforeHandle)
    : buildMatrix({
      agents: Object.fromEntries(beforeEntries),
      certification: legacyDoc?.certification,
    });
  const newRows = buildMatrix(afterHandle);

  const union = [...new Set([...beforeEnabled, ...afterEnabled])].sort();
  const out = [];
  for (const laneId of union) {
    const inBefore = beforeEnabled.has(laneId);
    const inAfter = afterEnabled.has(laneId);
    if (!inBefore) {
      out.push({ laneId, status: "newly-enabled", fields: [], planSame: false });
      continue;
    }
    if (!inAfter) {
      out.push({ laneId, status: "disabled", fields: [], planSame: false });
      continue;
    }
    const fields = differingFields(beforeEntries.get(laneId), afterEntries.get(laneId));
    const planBeforeRaw = normalizedPlanOf(oldRows, laneId);
    const planAfterRaw = normalizedPlanOf(newRows, laneId);
    const planBefore = planComparable(planBeforeRaw);
    const planAfter = planComparable(planAfterRaw);
    const planSame = canonical(planBefore) === canonical(planAfter);
    out.push({
      laneId,
      status: fields.length === 0 && planSame ? "same" : "different",
      fields,
      planSame,
      // 原始规范化计划（CLI 用它判断"只差档位"：把旧档位换成车道表档位后必须
      // 完全相等；不相等就照旧拒写）。
      planBefore: planBeforeRaw,
      planAfter: planAfterRaw,
    });
  }
  return out;
}