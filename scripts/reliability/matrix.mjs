// 决定 0086：OS 写沙箱能力声明（enforcesWriteSandbox）的读取 SSOT——矩阵构建
// 按声明选 drill 词汇，共享代码不按运行时名分支。
import { backendCapabilitySnapshot } from "../../src/backends/factory.js";
// 第 219 批（TD-370）：dispatchHold（Owner 的暂停派发说明，住私有注册表
// lanePolicy）的既有读法——整表默认跳过的过滤复用 src 的单一实现，不在这里重新
// 解析车道表或注册表。
import { dispatchHoldsByLane } from "../../src/dispatchResolution.js";

// ADR-0025 §5 / 决定 0084 / 决定 0086：delta 认证子集的 drill 词汇 SSOT。
// 新（harness × 模型）组合走 delta 认证：sentinel（core 能力）+ scorecard（strict 证据）
// + containmentEvidence（越界写拦截的活体取证——承担 isolation 语义，不得省）。
// 通过 → conditional + certificationScope:"delta"。
// DELTA_DRILLS 同时是 scripts/reliability/certification.mjs scope 派生的比对基准
// （单一清单，无第二份）。声明 OS 写沙箱的后端（决定 0086）在同一位置用
// sandboxEnforcement（不经模型的沙箱执行取证）取代 containmentEvidence——
// 词汇选择由 deltaDrillsForBackend(backend) 派生。
export const DELTA_DRILLS = ["sentinel", "scorecard", "containmentEvidence"];

// 决定 0086：enforcesWriteSandbox 后端的 delta 词汇（与 containmentEvidence 同一
// 位置，同一 isolation 语义）。
export const DELTA_DRILLS_WRITE_SANDBOX = ["sentinel", "scorecard", "sandboxEnforcement"];

/** backend 是否声明 OS 写沙箱（读取走 backendCapabilitySnapshot SSOT，strict === true）。 */
export function declaresWriteSandbox(backendName) {
  return typeof backendName === "string"
    && backendCapabilitySnapshot({ backend: backendName })?.enforcesWriteSandbox === true;
}

/** 该 backend 的 delta 子集词汇（沙箱后端为 WRITE_SANDBOX 变体，单一派生无第二份）。 */
export function deltaDrillsForBackend(backendName) {
  return declaresWriteSandbox(backendName) ? DELTA_DRILLS_WRITE_SANDBOX : DELTA_DRILLS;
}

// 决定 0084 退役前的 delta 词汇（adversarialEscape 越界写对抗）。只服务历史
// summary 的 scope 读侧派生——旧 case 的 drills 原样在盘上（历史数据不改写），
// 派生必须保持其 scope 不变。现行矩阵行再声明退役 drill 会被显式拒绝（见
// RETIRED_DRILLS），不会经此清单回流。
export const LEGACY_DELTA_DRILLS = ["sentinel", "scorecard", "adversarialEscape"];

// 已退役 drill 闭集：矩阵行显式声明即解析失败。adversarialEscape 由决定 0084
// 退役、改用 containmentEvidence，静默跳过会把 delta 子集的 isolation 语义悄悄
// 丢掉；workflowRunDir 随决定 0094 的 workflow 层退役、stop 随决定 0105 的
// opencode 后端退役，静默跳过会让矩阵行以为跑过了。都不得静默跳过。
const RETIRED_DRILLS = Object.freeze({
  workflowRunDir: 'retired — the workflow layer is gone; remove the drill from the matrix row',
  stop: 'retired — it only drove opencode-serve; explicit stop is exercised per lane by the component-check stop drill; remove the drill from the matrix row',
  adversarialEscape: 'retired — replace it with "containmentEvidence" (live containment-evidence drill; the adversarial out-of-bounds drill left the delta gate because a compliant model refuses the instruction, leaving nothing to intercept)',
});

function assertNoRetiredDrill(drills) {
  for (const drill of drills ?? []) {
    if (RETIRED_DRILLS[drill]) {
      throw new Error(
        `buildCertificationMatrix: matrix row declares retired drill "${drill}" — ${RETIRED_DRILLS[drill]}. Silent skip is forbidden; fix the matrix row.`,
      );
    }
  }
}

export function defaultDrillsForProfile(profile = "basic", backend = null) {
  if (profile === "strict" || profile === "certification") {
    // 全量覆盖超出 delta 子集：另跑 isolation（写入落在工作树、源检出没被写），
    // scope 按实际覆盖记 full；只改标签、drills 仍是 delta 子集的行仍记 delta。
    // 决定 0086：沙箱后端的 containmentEvidence 位置由 sandboxEnforcement 取代。
    return ["sentinel", "scorecard", containmentDrillFor(backend), "isolation"];
  }
  if (profile === "delta") {
    return [...deltaDrillsForBackend(backend)];
  }
  return ["sentinel"];
}

/**
 * 生效矩阵行的取数（单一实现）：readRegistry 句柄给 certificationMatrix() /
 * effectiveEntries()（车道 case 由车道表推出、自包含条目的行原样），
 * 普通文档给 {certification.matrix, agents}（纯函数测试与内存夹具继续可用）。
 * certification.mjs 的发布范围派生（matrixScopeFromRegistry）也走这里——单一份
 * 取数规则。
 * @param {object} registry readRegistry 句柄或 {agents, certification} 文档
 * @returns {{rows: object[], agents: Object<string, object>}}
 */
export function effectiveMatrixSource(registry) {
  if (registry && typeof registry.certificationMatrix === "function") {
    const agents = {};
    for (const [id, agent] of typeof registry.effectiveEntries === "function" ? registry.effectiveEntries() : []) {
      agents[id] = agent;
    }
    return { rows: registry.certificationMatrix(), agents };
  }
  const agents = registry?.agents ?? {};
  const configured = registry?.certification?.matrix;
  return { rows: Array.isArray(configured) ? configured : [], agents };
}

/**
 * 第 219 批（TD-370）：整表默认跳过挂着 `dispatchHold`（Owner 暂停派发说明，住
 * 私有注册表 lanePolicy）的车道。显式 `--agent <lane>` 时**不过滤**——点名就是
 * 要测它，暂停不拦认证。
 *
 * 读法复用 src/dispatchResolution.js 的 dispatchHoldsByLane（车道信息的唯一合成
 * 入口：只收注册表句柄的暂停映射，不在这里重新解析车道表或注册表）；返回的
 * skipped 只含车道名——dispatchHold 原话不进日志。
 *
 * 跳过的车道必须整行移出矩阵（而不是留在行里再跳过执行）：runner 的
 * pruneStaleCases(priorCases, MATRIX) 把本轮矩阵行当"重跑范围"，留下的行会被当成
 * 正在重认证，该车道已退出矩阵的旧 caseId 记录会被裁掉。
 *
 * @param {object[]} matrix buildCertificationMatrix 的产物
 * @param {object} registry readRegistry 句柄（暂停映射来自 handle.dispatchHolds()）
 * @param {{onlyAgent?: string|null}} [opts]
 * @returns {{matrix: object[], skipped: string[]}}
 */
export function skipDispatchHeldLanes(matrix, registry, { onlyAgent = null } = {}) {
  if (onlyAgent) return { matrix, skipped: [] };
  const holds = dispatchHoldsByLane(registry);
  const skipped = [];
  const runnable = matrix.filter((row) => {
    const agentId = row?.agentId;
    if (typeof agentId !== "string" || !Object.prototype.hasOwnProperty.call(holds, agentId)) return true;
    skipped.push(agentId);
    return false;
  });
  return { matrix: runnable, skipped };
}

/** 跳过行的固定形制（只列车道名；没有跳过时为 null）。 */
export function dispatchHeldLanesSkipLine(skippedLanes) {
  if (!Array.isArray(skippedLanes) || skippedLanes.length === 0) return null;
  return `[reliability] skipped lanes (dispatchHold): ${skippedLanes.join(", ")}`;
}

/**
 * 第 219 批续修（第二席会审）：结论行（`=== … ===`）后面的跳过说明。结论行与退出码
 * 只看本轮跑过的 case，而被跳过的车道在台账里可能仍是非 certified——必须紧跟一行
 * 写明"本结论不含这些车道"。没有跳过时为 null（不出行）。
 */
export function dispatchHeldLanesVerdictNoteLine(skippedLanes) {
  if (!Array.isArray(skippedLanes) || skippedLanes.length === 0) return null;
  return `skipped ${skippedLanes.length} lane(s) (dispatchHold): ${skippedLanes.join(", ")} — 本结论不含这些车道（不重跑；台账旧 case 保留，汇总按现行规则重算）`;
}

/**
 * case 的显示文字：从四轴**现算**，不再存 label（车道表与注册表都
 * 不再写 label；caseId 恒为 agent id）。只用于人读输出，绝不进台账/身份。
 * @param {{modelId?:string|null, providerID?:string|null, backend?:string|null}} input
 * @returns {string}
 */
export function caseDisplayText({ agentId = null, modelId = null, providerID = null, backend = null, effort = null } = {}) {
  const model = typeof modelId === "string" && modelId.length > 0 ? modelId : "(default)";
  const provider = typeof providerID === "string" && providerID.length > 0 ? ` (${providerID})` : "";
  const id = typeof agentId === "string" && agentId.length > 0 ? `${agentId}: ` : "";
  const effortText = typeof effort === "string" && effort.length > 0 ? ` · effort ${effort}` : "";
  return `${id}${model}${provider} via ${backend ?? "?"}${effortText}`;
}

export function buildCertificationMatrix({
  registry,
  onlyAgent,
  profileOverride,
  // 账实不一致告警出口（默认 console.warn）。迁移/对拍脚本传 no-op：它们的合同
  // 是"只报车道 id、键名"，旧实现在这里会把两边的值打印出来。
  warn = (message) => console.warn(message),
} = {}) {
  const { rows: rawCases, agents } = effectiveMatrixSource(registry);

  return rawCases
    .filter((tc) => !onlyAgent || tc.agentId === onlyAgent)
    .filter((tc) => agents[tc.agentId])
    .map((tc) => normalizeCase(tc, agents[tc.agentId], profileOverride, warn));
}

/**
 * ADR-0032 §6 账实一致：台账身份一律从 agent 配置派生（runner 按 agentId 用 agent 配置派发）。
 * 矩阵行若声明了不同的值，显式告警并仍以 agent 为准——绝不记账一个没有实际派发的身份。
 * @param {string} field
 * @param {string|null} agentValue
 * @param {unknown} rowValue
 * @param {Function} warn
 * @returns {string|null}
 */
function agentIdentity(field, agentValue, rowValue, warn) {
  if (rowValue !== undefined && rowValue !== null && rowValue !== agentValue) {
    warn(
      `[reliability] WARN: 矩阵行 ${field}=${JSON.stringify(rowValue)} 与 agent 实际配置 `
      + `${JSON.stringify(agentValue)} 不一致——以 agent 为准（台账不得记未派发的身份）。`,
    );
  }
  return agentValue;
}

function normalizeCase(tc, agent = {}, profileOverride, warn = (m) => console.warn(m)) {
  const profile = profileOverride ?? tc.profile ?? "basic";
  const backend = agent.backend ?? tc.backend ?? null;
  const drills = normalizeDrills(tc.drills, profile, backend);
  const providerID = agentIdentity("providerID", agent.model?.providerID ?? null, tc.providerID, warn);
  const modelId = agentIdentity("modelId", agent.model?.id ?? null, tc.modelId, warn);
  return {
    agentId: tc.agentId,
    // caseId 与显示文字分开——caseId 恒为 agent id（车道与自包含条目
    // 同一规则，跨 agent 撞名机构上不可能），显示文字从四轴现算、不落盘。
    caseId: tc.agentId,
    // 显示文字带上 agent id 与 effort：只差 effort 的两条车道能分清（caseId 仍是 agent id）。
    display: caseDisplayText({ agentId: tc.agentId, modelId, providerID, backend, effort: agent.reasoning?.effort ?? null }),
    profile,
    drills,
    requiredCategories: mergeCategories(tc.requiredCategories, requiredCategoriesForDrills(drills)),
    optional: tc.optional ?? false,
    expectComplete: tc.expectComplete ?? true,
    expectText: tc.expectText ?? true,
    backend,
    // 账实一致（ADR-0032 §6）：runner 按 agentId 用 **agent 配置** 派发，台账身份必须同源。
    // 旧行为允许矩阵行覆盖 providerID/modelId → 存在"账上身份 ≠ 实际派发配置"的路径，
    // 与 :providerKey 同族的教训（TD-133 / TD-169）。行值与 agent 不一致时以 agent 为准并告警。
    providerID,
    modelId,
    // R23-C → 决定 0106：providerKey 维恒为 null（provider 通道退役），不从
    // 行值/agent 派生——记录侧继续写显式 null（缺字段会触发 legacy 台账提示）。
    providerKey: null,
  };
}

function mergeCategories(explicitCategories, impliedCategories) {
  return [...new Set([...(explicitCategories ?? []), ...impliedCategories])];
}

// 决定 0086：containmentEvidence 的 drill 名在沙箱后端上一律替换为
// sandboxEnforcement（默认集合、strict/certification 补齐集合、行内显式 drills
// 同一替换；替换后去重）。其余后端词汇不变。
function containmentDrillFor(backend) {
  return declaresWriteSandbox(backend) ? "sandboxEnforcement" : "containmentEvidence";
}

function normalizeDrills(drills, profile, backend = null) {
  assertNoRetiredDrill(drills);
  const swapForSandbox = (drill) =>
    drill === "containmentEvidence" ? containmentDrillFor(backend) : drill;
  const out = [];
  for (const drill of (drills ?? defaultDrillsForProfile(profile, backend)).map(swapForSandbox)) {
    if (!out.includes(drill)) out.push(drill);
  }
  if (profile === "strict" || profile === "certification") {
    // 全量画像至少跑这三项：scorecard 的命令/文件证据，加越界写拦截的活体取证
    // 与隔离（决定 0084；沙箱后端的活体取证是 sandboxEnforcement，决定 0086）。
    // 行内显式 drills 少写了也在这里补齐。
    for (const required of ["scorecard", containmentDrillFor(backend), "isolation"]) {
      if (!out.includes(required)) out.push(required);
    }
  }
  return out;
}

function requiredCategoriesForDrills(drills) {
  const categories = ["core"];
  if (drills.includes("scorecard")) {
    categories.push("strict");
  }
  // containmentEvidence / sandboxEnforcement 是 isolation 类检查（越界写拦截的
  // 活体取证，决定 0084 / 0086）：要求 operational 类目——delta 子集不得把
  // isolation 语义降为可选。
  if (
    drills.includes("isolation")
    || drills.includes("containmentEvidence")
    || drills.includes("sandboxEnforcement")
  ) {
    categories.push("operational");
  }
  categories.push("observability");
  return [...new Set(categories)];
}
