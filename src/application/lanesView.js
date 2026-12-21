// src/application/lanesView.js
//
// 车道画像读取面（wao lanes，决定 0064、0087）的纯投影层。画像的读取、形状校验
// 与 ratingsState 判定归注册表句柄（core：src/registry.js 的 laneView/
// laneProfiles——车道信息的唯一合成入口）；本模块只做视图投影。
//
// 契约（会审 consult_202610121021490657ur8lp 双席 P1 全采纳；0087 增补）：
//   - 事实陈列，零排序零推荐：行序恒=lanes.json 声明序（不按 readyState 重排）。
//   - 0065（0045 §1.2 终局）：seatRole 声明列删除（席位角色维退役——对抗性改
//     派生事实，wao stage --reviewed-run；registry 归一化已 strip 该字段）。
//   - certification=null 不等于"无记录"——无记录/身份不匹配/台账缺失或不可读
//     三种原因未区分，展示层如实标注（sol P1-3）；状态值原样透传（不止
//     certified/conditional 两态）。
//   - 接线三态：unwired（车道未在本机注册表启用）/ wired（生效条目
//     过校验）/ invalid（启用但条目无法解析）——drift 栏随"私有残留四轴"删除。
//   - 画像降级三态分开：absent（无该车道键）/ invalid（形状错误）/ unreadable
//     （整文件不可读）——不用默认值冒充观察事实（sol P1-4）。
//   - 本模块纯函数：所有 IO（读文件/探测/registry）由调用方注入；零 env 读取。
//     画像的读取与校验发生在句柄合成里（core），本模块不再读盘、不另做合成。

// 车道事实的合成函数（core 同层唯一实现）：测试/嵌入缝直接传 {lanesDoc,
// traitsResult} 时与句柄走同一条路（不读盘、不造第二套合并算法）。找不到视图行
// 时的兜底行只带车道表轴，暂停说明=null（原话住私有注册表，缝里没有注册表概念）。
import { composeLaneView, EMPTY_LANE_TRAITS } from "../registry.js";
import { laneAxes } from "../dispatchResolution.js";
import {
  buildScaleLine,
  laneFamilyLabelOfAxes,
  DIMENSION_LABELS,
  // 152 批：对照表的"此刻"列与表头行共用的计算（WAO 只算现状，不算"该派谁"）。
  peakNowAt,
  beijingNowLabel,
  // 156 批修正一：节假日口径的文字形式（唯一家在 laneProfile）。
  HOLIDAYS_NOTE,
  // 222 批：共用额度的固定说明（唯一家在 laneProfile）。
  QUOTA_POOL_NOTE,
} from "./laneProfile.js";

// 命令层（src/commands/lanes.js）经本模块取"此刻"计算与展示常量——它不准直接
// 引用 laneProfile.js（0087 §5 守卫边）。画像读取/校验已归句柄（core），不再转出。
export { peakNowAt, beijingNowLabel, HOLIDAYS_NOTE, QUOTA_POOL_NOTE };

/** 画布常量：derived issues 上限（诚实截断标志，防 registry 异常膨胀刷屏）。 */
const DERIVED_ISSUE_CAP = 16;

/**
 * 纯投影：把四路输入合成为一屏车道视图。所有输入由命令层单次读取后注入
 * （registry 只读一次——会审 P1：inventory/探测输入/接线轴同源，防两次读取
 * 拼出前后不一致的状态）。
 *
 * 车道事实来自本次请求的注册表句柄（handle.laneView() 的车道视图 + handle.
 * laneProfiles() 的画像结果——同一次合成）；测试/嵌入缝传 {lanesDoc, traitsResult}
 * 时经 core 的同一合成函数 composeLaneView 得到同一形状（不读盘）。
 *
 * @param {object} input
 * @param {object} [input.handle]       本次请求的注册表句柄（生产路径）
 * @param {object} [input.lanesDoc]     loadLanesConfig() 结果（测试/嵌入缝；车道声明序权威）
 * @param {object} [input.traitsResult] 画像读取/校验结果（测试/嵌入缝）
 * @param {object} input.inventory      getRegistryInventoryWithIssues() 结果
 * @param {Object<string, object>} input.registryAgents 同一次合成读取的**生效条目**
 *   映射（接线有效性与认证/就绪门槛都以生效条目判定；0065 起归一化不含 seatRole）
 * @param {object[]} input.readyRows    buildRecommendations(...).rows（就绪轴；
 *   未启用/无效车道无行=readyState null）
 * @returns {object} 视图对象（--json 白名单投影的同源单对象）
 */
export function buildLanesView({ handle = null, lanesDoc = null, traitsResult = null, inventory, registryAgents, readyRows, registryError = null }) {
  // 车道事实来源：句柄优先；否则走 core 的同一合成函数（测试/嵌入缝，不读盘）。
  const laneRows = (() => {
    if (handle && typeof handle.laneView === "function" && typeof handle.laneProfiles === "function") {
      return { lanesDoc: handle.laneView()?.lanesDoc ?? handle.lanesDoc ?? null, traits: handle.laneProfiles(), rows: handle.laneView()?.rows ?? [] };
    }
    if (traitsResult != null) return { lanesDoc: lanesDoc ?? null, traits: traitsResult, rows: composeLaneView(lanesDoc ?? null, traitsResult, {}) };
    return { lanesDoc: lanesDoc ?? null, traits: EMPTY_LANE_TRAITS, rows: [] };
  })();
  const resolvedLanesDoc = laneRows.lanesDoc ?? lanesDoc ?? null;
  const traits = laneRows.traits ?? EMPTY_LANE_TRAITS;
  const issues = [];
  const pushIssue = (detail) => {
    if (issues.length < DERIVED_ISSUE_CAP) issues.push(detail);
    else if (issues.length === DERIVED_ISSUE_CAP) issues.push(`（其余 issue 截断——共超 ${DERIVED_ISSUE_CAP} 条）`);
  };

  // 车道表权威失败 ≠ 成功的空面（sol P1-2）：ok:false（结构坏）或
  // ok:true && sha256===null（文件缺失）都不产出正常车道面；合法空表（有 sha、
  // 零车道）产出空面 + 注记。
  const lanesUnavailable = !resolvedLanesDoc?.ok;
  const lanesUnreadable = resolvedLanesDoc?.ok === true && resolvedLanesDoc.sha256 === null;
  const laneList = Array.isArray(resolvedLanesDoc?.lanes) ? resolvedLanesDoc.lanes : [];
  if (lanesUnavailable) {
    for (const i of (resolvedLanesDoc?.issues ?? []).slice(0, 3)) pushIssue(`lanes.json 结构非法：${i}`);
    if ((resolvedLanesDoc?.issues ?? []).length > 3) pushIssue(`lanes.json 另有 ${resolvedLanesDoc.issues.length - 3} 项结构 issue`);
  }
  if (lanesUnreadable) pushIssue("lanes.json 不可读");
  // 车道表里的残留个人设定（dispatchHold 原字段）——指路观察，不拦读取。
  for (const obs of (Array.isArray(resolvedLanesDoc?.observations) ? resolvedLanesDoc.observations : [])) {
    pushIssue(`lanes.json 观察：${obs}`);
  }

  const laneIds = new Set(laneList.map((l) => l?.id).filter((id) => typeof id === "string"));
  // registry 侧无效条目（normalizeAgent 抛出 → inventory issue）≠ 未接线：
  // agentId 命中车道键的标 invalid，其余原样上报。
  const invalidIds = new Set(
    (inventory?.issues ?? [])
      .filter((i) => i?.code === "invalid_configuration" && typeof i.agentId === "string")
      .map((i) => i.agentId),
  );
  const invAgents = new Map((inventory?.agents ?? []).map((a) => [a.id, a]));
  const readyMap = new Map((readyRows ?? []).map((r) => [r.id, r]));

  // 私有车道：注册表 agents 里的自包含条目，不在车道表、没有画像。车道表不可用时分不清
  // 谁是私有的，整组省略。
  const registryLanes = lanesUnavailable || lanesUnreadable ? [] : Object.keys(registryAgents ?? {})
    .filter((id) => !laneIds.has(id))
    .map((id) => {
      const agent = registryAgents[id];
      const inv = invAgents.get(id) ?? null;
      return {
        id,
        backend: agent?.backend ?? null,
        modelId: agent?.model?.id ?? null,
        providerID: agent?.model?.providerID ?? null,
        effort: agent?.reasoning?.effort ?? null,
        wiring: "wired",
        certification: inv?.certification ?? null,
        certificationLastHealthyAt: inv?.certificationLastHealthyAt ?? null,
        readyState: readyMap.get(id)?.readyState ?? null,
      };
    });

  const rows = [];
  // 车道视图行（声明序）与车道表一一对应；画像三态与 ratingsState 已由合成器
  // 判定（句柄的核心合成，唯一实现）——这里只排成视图形状。**按行**配对（不用
  // id 做键）：手改出重复 id 时两行各显示自己的型号与暂停原话（旧版行为）。
  // 找不到对应行时按车道表原值兜底：四轴走现有 laneAxes、暂停说明走
  // validDispatchHold（不手写四轴、不把暂停写死成 null）。
  const laneEntries = laneList.filter((lane) => lane && typeof lane.id === "string");
  for (let index = 0; index < laneEntries.length; index++) {
    const lane = laneEntries[index];
    const id = lane.id;
    const laneRow = laneRows.rows[index] ?? {
      axes: laneAxes(lane),
      traits: null,
      traitsState: "absent",
      ratingsState: null,
      reviewReasons: [],
      dispatchHold: null,
    };
    const declared = laneRow.axes;
    const agent = registryAgents?.[id] ?? null;

    // 接线三态（sol P1-1；语义）：unwired（车道未在本机注册表启用——
    // laneOverrides 没有该键）/ invalid（启用但生效条目无法解析）/ wired（生效条目
    // 过校验）。三态决定认证与就绪是否探测；drift 栏随"私有残留四轴"一起删除。
    let wiring = "unwired";
    if (invalidIds.has(id)) wiring = "invalid";
    else if (agent) wiring = "wired";

    // 画像轴三态（sol P1-4）：上一步已由合成器区分 present/absent/invalid/
    // unreadable（present 时附评分状态与待复核原因；159 批起待复核只有身份不一致
    // 这一个来源，全文不截断）。
    const inv = invAgents.get(id) ?? null;
    const wiredForAxes = wiring === "wired";
    rows.push({
      id,
      // lanes.json 声明轴（接线漂移时与 registry 轴并排可见）
      backend: declared.backend,
      modelId: declared.modelId,
      providerID: declared.providerID,
      effort: declared.effort,
      // 0090：推断族系（会审选不同族系的副审时参考；展示专用非契约）。
      family: laneFamilyLabelOfAxes(declared),
      wiring,
      traitsState: laneRow.traitsState,
      ...(laneRow.traits ? {
        traits: laneRow.traits,
        ratingsState: laneRow.ratingsState,
        reviewReasons: laneRow.reviewReasons,
      } : {}),
      // 认证轴：inventory 简表口径原样透传（null=未取得匹配认证，原因未区分）
      certification: wiredForAxes ? (inv?.certification ?? null) : null,
      certificationLastHealthyAt: wiredForAxes ? (inv?.certificationLastHealthyAt ?? null) : null,
      certificationNote: wiredForAxes && (inv?.certification ?? null) === null
        ? "unmatched_reason_unspecified" : null,
      // 就绪轴：探测权威只吃 registry 有效条目（未接线/无效=无探测行）
      readyState: wiredForAxes ? (readyMap.get(id)?.readyState ?? null) : null,
      // 决定 0074：kimiHome 车道就绪按 token 文件推导——就绪输入事实点名路径
      //（人读面与 --json 同源；未接线/无效/非 kimiHome 车道=null）。
      readyTokenFile: wiredForAxes ? (readyMap.get(id)?.requiresTokenFile ?? null) : null,
      // TD-283：私有注册表 lanePolicy 里的 Owner 暂停派发说明（与接线状态无关；
      // 无该字段=null）。只告知不拦截。
      dispatchHold: laneRow.dispatchHold ?? null,
      ...(laneRow.use ? { use: laneRow.use } : {}),
    });
  }

  // 画像加载器的 issue（某车道形状错误及其字段、整文件不可读或顶层形状错误）
  // 原样上报——行面写"见尾部 issues"，原因就得在尾部。
  for (const i of (traits.issues ?? [])) pushIssue(i);
  // 交叉报告（不静默丢弃）：孤儿画像键（traits 有、lanes 无）。
  if (traits.state === "ok") {
    for (const key of Object.keys(traits.traits ?? {})) {
      if (!laneIds.has(key)) pushIssue(`画像孤儿键：${key}（不在 lanes.json 车道表）`);
    }
    // 0097：降级观察（costTier/ownerRules/costTierScale 一类）如实上报——降级
    // 不吞掉，也不连累行面。
    for (const obs of (traits.observations ?? [])) pushIssue(`画像观察：${obs}`);
  }
  // inventory 侧没有落到某一行上的 issue 在这里报。
  for (const i of (inventory?.issues ?? [])) {
    if (i?.code === "invalid_id") pushIssue(`registry 条目 id 非法（不可回显）`);
    if (i?.code === "invalid_configuration" && laneIds.size > 0 && !laneIds.has(i.agentId)) pushIssue(`私有车道 ${i.agentId} 的条目无效，未列出`);
  }

  return {
    state: lanesUnavailable ? "lanes_invalid"
      : lanesUnreadable ? "lanes_unreadable"
        : "ok",
    ...(laneList.length === 0 && !lanesUnavailable && !lanesUnreadable
      ? { lanesStateNote: "车道表为空（lanes.json 合法但零车道）" } : {}),
    lanes: rows,
    registryLanes,
    issues,
    lanesSha256: resolvedLanesDoc?.sha256 ?? null,
    // 注册表失败是独立事实（缺失/待迁移/格式错误）：不混进车道表 state，也不把
    // 健康的车道表报成 lanes_invalid。文案是本仓库发出的具名原因。
    registryError: registryError === null ? null : String(registryError),
    traitsSha256: traits.sha256 ?? null,
    traitsPath: traits.path ?? null,
    // 0087：表头刻度行（一次）与七个维度的中文名（视图层从 laneProfile 取，
    // 中文名只有一个归宿）。
    traitsScale: traits.state === "ok" ? buildScaleLine(traits.scale) : null,
    // 0097：顶层两键原样投影（costTierScale 来自画像文件；ownerRules 来自私有
    // 注册表顶层，由句柄合成并进画像结果）。读不出/不合法时 null/[]——不造
    // 默认值冒充观察事实。
    costTierScale: traits.state === "ok" ? traits.costTierScale ?? null : null,
    ownerRules: traits.state === "ok" ? traits.ownerRules ?? null : null,
    // 222 批：共用额度的固定说明（laneProfile SSOT 同一句；--json 顶层与 wao
    // lanes 共用额度块共用）——固定事实，不随车道表状态变化。
    quotaPoolNote: QUOTA_POOL_NOTE,
    dimensionLabels: { ...DIMENSION_LABELS },
    // 头部事实来源（人读面与 --json 同源；渲染层只投影不加工）。153 批：order
    // 删除（对照表标题已说行序）、panel 删除（会审对抗性是 wao stage 的事，其
    // 帮助自己说明）；"只陈列、不推荐"只在标题行说一次。
    sourceNotes: {
      profile: "画像=分项星级与依据（measured 是 Lead 实测，owner 是 Owner 写在私有注册表的评分；有实测的维度以实测为准）；与车道表身份不一致即待复核",
      certification: "认证=reliability 台账简表口径（不比较 effort，非当前执行画像适用性结论）；无匹配记录的原因未区分：无记录/身份不匹配/台账缺失或不可读",
      readyState: "就绪=环境探测（口径同 wao onboarding；未接线/条目无效=跳过探测）",
      dispatchHold: "暂停说明=私有注册表 lanePolicy 的 dispatchHold（Owner 原话；只告知不拦截，派发决定权在 Lead）",
    },
  };
}

// ── 派工路线的车道行准备（本批新增）────────────────────────────────────────
// routePlan 是纯函数：族系、高峰、暂停、额度状态都由调用方备好。车道行只在这里
// 造（族系用 laneFamilyLabelOfAxes、高峰用 peakNowAt——laneProfile 的唯一实现），
// 命令层不自己推断。

/** 没有额度状态时的车道行兜底：untracked（没有来源=当正常用）。 */
const UNTRACKED_QUOTA = Object.freeze({
  state: "untracked", reason: "没有额度来源，当正常用", brief: "无数据源", tight: null, rolling: false,
});

/**
 * 给 routePlan 备车道行：视图的车道行（有画像的带高峰声明）+ 注册表私有车道
 * （没有画像=没有高峰声明，就是"无高峰"；族系按它的模型推断，可以未知；私有
 * 车道今天挂不了暂停说明，held 恒 false）。额度状态由调用方按车道注入（同缓存
 * 键的车道同一份结果）；没注入的兜成 untracked。
 * @param {object} input
 * @param {object} input.view        buildLanesView() 的产物（本模块自己的投影）
 * @param {object} [input.quotaStates] 车道 id → computeQuotaState 的结果（quotaState.js）
 * @param {number} input.nowMs       此刻（纯函数：时钟由参数给）
 * @returns {Map<string, object>} 车道 id → { id, family, held, peak, quota }
 */
export function routeLaneRows({ view, quotaStates = {}, nowMs } = {}) {
  const rows = new Map();
  for (const row of Array.isArray(view?.lanes) ? view.lanes : []) {
    const traits = row.traits ?? null;
    const peak = traits != null && traits.peak !== undefined ? peakNowAt(traits.peak, nowMs) : null;
    rows.set(row.id, {
      id: row.id,
      family: row.family ?? null,
      held: row.dispatchHold != null,
      peak,
      quota: quotaStates[row.id] ?? UNTRACKED_QUOTA,
    });
  }
  for (const row of Array.isArray(view?.registryLanes) ? view.registryLanes : []) {
    if (rows.has(row.id)) continue; // 车道表与私有车道按构造不相交；防御重复
    rows.set(row.id, {
      id: row.id,
      family: laneFamilyLabelOfAxes({ backend: row.backend ?? null, modelId: row.modelId ?? null }),
      held: false, // 私有车道不在 lanePolicy 的暂停映射里（dispatchHolds 只收车道表的车道）
      peak: null, // 没有画像=没有高峰声明：永远不在高峰
      quota: quotaStates[row.id] ?? UNTRACKED_QUOTA,
    });
  }
  return rows;
}
