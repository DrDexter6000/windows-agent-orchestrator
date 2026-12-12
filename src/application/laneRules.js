// src/application/laneRules.js
//
// 第 156 批：派发/会审回执与 CLI stderr 携带"此刻"高峰快照与 Owner 规则入口
//（结构化字段 laneRules）。选车道的依据此前只在 lead_preflight（决定 0097
// 的 laneFacts 只描述所选车道本身，且 CLI --format json 不带）——Lead 筛 JSON 时
// 看不到其他额度池此刻是否高峰；本批从结构上补齐（kimi/sol 会审定稿）。
// 第 208 批（回执瘦身）：回执不再复制 Owner 规则全文（同一事实只在一处给全：
// 预检的 lanes.ownerRules）——laneRules 只给规则条数 + 一句指针；"此刻"高峰
// 快照保留（派发时点的事实，短）。规则全文的出口仍是 lead_preflight 与 wao lanes。
//
// 契约（任务书 + 会审）：
//   - 单一构造（buildLaneRules）+ 单一 stderr 渲染（renderLaneRulesLines）；
//     四个出口（CLI run、MCP run_dispatch、CLI consult run、MCP run_consult）
//     只做序列化，不各自拼装。
//   - 内容只经 laneProfile 的投影取得（规则条数、now、同池合并的高峰行）——本
//     模块不出现画像文件名、车道名、时段或规则文字（SSOT：画像只在 core 的句柄
//     合成与 laneProfile 的投影里）。run_continue 不带（车道随谱系固定）。
//   - 车道事实只从本次请求的注册表句柄取；测试/嵌入缝可传已读到的
//     {lanesDoc, traitsResult}（经 core 同一合成函数，不读盘）。本模块不再有
//     "没传参就自己读盘"的默认值——没有来源即降级，绝不另读一版。
//   - 规则三态：有规则=条数 + 指针（rulesHint）；合法的空（私有注册表没设，含
//     缺席）=ruleCount:0 + 空指针句；读不出/不合法=ruleCount:null + 固定原因串——
//     绝不静默省略，也绝不复制规则原文。会审回执放不下"此刻"快照时，同一构造
//     只把 now 换成 null + 第二固定原因（receiptCapacityLaneRules）。
//   - 出错只降级本字段：构造/渲染的任何失败都变成 {ruleCount:null, rulesReason,
//     now:null} 或一行不可用行，绝不把已受理的派发或会审折成错误回执。
//   - 只陈列，不是推荐：WAO 自己的固定措辞不出现"更便宜/建议/应该"（不变量 4/6）。
//   - 依赖边（test/registry-roles/laneTraits.test.js 钉）：本模块只准被
//     src/commands/run.js、src/mcp/tools/run_dispatch.js、src/mcp/tools/shared.js
//     与 src/application/consultService.js 引用；本模块引用 laneProfile（画像投影的唯一归宿）。
import {
  projectLaneProfiles,
  OWNER_RULES_CAP,
  OWNER_RULE_MAX_CHARS,
  OWNER_RULES_TOTAL_MAX_CHARS,
  PROJECTION_ROWS_CAP,
  QUOTA_POOL_MAX_CHARS,
  HOLIDAYS_NOTE,
} from "./laneProfile.js";
import { escapeControlChars } from "../safeText.js";

// MCP 出参 schema 派生用的上限（laneProfile SSOT 经本模块转出，不复制第二份数值）。
export { OWNER_RULES_CAP, OWNER_RULE_MAX_CHARS, OWNER_RULES_TOTAL_MAX_CHARS, PROJECTION_ROWS_CAP, QUOTA_POOL_MAX_CHARS };
// 法定节假日口径的文字形式只有一个家（laneProfile，与投影 holidaysRecognized 同处）：
// 这里 re-export 给渲染侧与测试引用（不是第二份定义）；wao lanes 经 lanesView 取同一常量。
export { HOLIDAYS_NOTE };

// ── WAO 固定措辞：各定义一次，本模块是唯一归宿 ─────────────────────────────

/** 规则指针句（208 批）：全文只在一处给全——预检的 lanes.ownerRules 或 wao lanes。 */
export const RULES_HINT = "规则全文见 lead_preflight 的 lanes.ownerRules 或 wao lanes";
/** 规则不可用的固定原因串（读不出、不合法，或生成途中的任何失败；"没设规则"
 *  不算不可用——合法的空给 ruleCount:0 + 空指针句）。 */
export const RULES_UNAVAILABLE_REASON = "ownerRules 读不出或不合法";
/** 规则不可用时的整行固定文案。 */
export const RULES_UNAVAILABLE_LINE = `车道规则不可用：${RULES_UNAVAILABLE_REASON}`;
/** 合法的空（私有注册表没设 ownerRules，含缺席）的指针句：说明还没设规则、
 *  在哪里设——与"读不出"的不可用行分开，绝不用不可用行冒充"没设"。 */
export const RULES_EMPTY_HINT = "还没有设 Owner 规则；要设就写进私有注册表（config/agents.json）顶层的 ownerRules";
/** 会审回执容量的第二个固定原因串：整份回执放不下"此刻"高峰快照时，laneRules
 *  仍带规则条数 + 指针，只把体积大的 now 换成 null（帽不抬、不截断名单）。 */
export const RULES_RECEIPT_CAPACITY_REASON = "回执容量不足，此刻高峰快照略去；细节见 lead_preflight 的 lanes.ownerRules 或 wao lanes";
/** now.beijing 标签的 wire 上限（"周四 22:15"=7 码元；宽裕上界）。 */
export const BEIJING_LABEL_MAX_CHARS = 16;
/** peaks 行里车道键/池成员的 wire 上限（投影行 id 同界的宽裕上界）。 */
export const PEAK_LANE_ID_MAX_CHARS = 64;

/** 整字段降级形（fail-degrade：受理照常，绝不上抛）。 */
function degraded() {
  return { ruleCount: null, rulesReason: RULES_UNAVAILABLE_REASON, now: null };
}

/**
 * 降级形构造（出口对注入缝兜底用）：出口调用构造函数那一跳若意外抛错
 * （生产实现不会抛；防注入/未来改动），出口用这个拿同一降级形——仍是同一份
 * 固定措辞，不在出口各写一份。
 */
export function degradedLaneRules() {
  return degraded();
}

/**
 * 会审回执容量降级形：整份回执放不下"此刻"高峰快照时，由回执组装处
 * （projectConsultReceipt，唯一一处）换成这个——保留规则条数与指针（两个小
 * 字段），只把体积大的 now 换成 null 并给具名原因；帽不抬、名单不截断。
 */
export function receiptCapacityLaneRules(laneRules) {
  const ruleCount = Number.isInteger(laneRules?.ruleCount) ? laneRules.ruleCount : null;
  const rulesHint = typeof laneRules?.rulesHint === "string" && laneRules.rulesHint.length > 0
    ? laneRules.rulesHint
    : null;
  return {
    ruleCount,
    ...(rulesHint !== null ? { rulesHint } : {}),
    rulesReason: RULES_RECEIPT_CAPACITY_REASON,
    now: null,
  };
}

/**
 * 构造 laneRules（单一构造函数）。规则条数 + 指针句 + 此刻高峰快照，全部经
 * projectLaneProfiles 投影取得（与 wao lanes、lead_preflight 同一投影）；
 * `now` 沿用投影现有结构（beijing、holidaysRecognized）加 peaks（同池合并行，
 * 值就是投影行同格的 peakNow），不造第二种格式。任何失败 → 降级形，不抛。
 * @param {object} [opts]
 * @param {object} [opts.handle] 本次请求的注册表句柄（生产路径；车道事实唯一来源）
 * @param {object} [opts.lanesDoc] 车道表（测试/嵌入缝；与 traitsResult 成对）
 * @param {object} [opts.traitsResult] 画像读取/校验结果（测试/嵌入缝）
 * @param {Function} [opts.nowMsFn] "此刻"时钟缝（缺省 Date.now）
 * @returns {{ruleCount:number|null, rulesHint?:string, rulesReason?:string,
 *   now:{beijing:string, holidaysRecognized:boolean,
 *   peaks:({pool:string, lanes:string[], peakNow:object}|{lane:string, peakNow:object})[]}|null}}
 */
export function buildLaneRules({ handle = null, lanesDoc = null, traitsResult = null, nowMsFn = Date.now } = {}) {
  try {
    const nowMs = nowMsFn();
    const projection = projectLaneProfiles({ handle, lanesDoc, traitsResult, nowMs });
    if (projection == null) return degraded();
    const now = { ...projection.now, peaks: projection.poolPeaks };
    // 规则三态分开：有规则=条数+全文指针；合法的空（没设，含缺席）=ruleCount 0
    // + 空指针句；读不出/不合法（null）=降级形。
    if (Array.isArray(projection.ownerRules)) {
      const ruleCount = projection.ownerRules.length;
      return ruleCount > 0
        ? { ruleCount, rulesHint: RULES_HINT, now }
        : { ruleCount: 0, rulesHint: RULES_EMPTY_HINT, now };
    }
    return { ruleCount: null, rulesReason: RULES_UNAVAILABLE_REASON, now };
  } catch {
    // 时钟/读取/形状的任何意外都只降级本字段——已受理的派发/会审绝不变错误回执。
    return degraded();
  }
}

/** 单条高峰行 → 一行文字（peakNow 措辞与 laneFactsLine 的"此刻"段同一形制）。 */
function renderPeakRow(row) {
  const seg = row.peakNow?.state === "peak"
    ? `此刻高峰（至 ${row.peakNow?.untilLocal ?? "?"}）`
    : `此刻非高峰（至 ${row.peakNow?.untilLocal ?? "?"}）`;
  if (row.pool != null && Array.isArray(row.lanes)) {
    return `额度池 ${row.pool}（${row.lanes.join("、")}）：${seg}`;
  }
  return `车道 ${row.lane}：${seg}`;
}

/**
 * 渲染 stderr 的那几行（单一渲染函数；`[wao] ` 前缀由调用方加）。规则行只有
 * 一行指针（条数 + 全文去向，不再逐条打印）；"此刻"一行带北京时间与节假日口径，
 * 其后每池/每车道一行。降级时：规则行换成一行不可用行；now:null 时无此刻段。
 * 任何输入意外 → 一行不可用行（不抛）。
 * @param {object|null} laneRules buildLaneRules 的产物
 * @returns {string[]}
 */
export function renderLaneRulesLines(laneRules) {
  try {
    if (laneRules == null || typeof laneRules !== "object") return [RULES_UNAVAILABLE_LINE];
    const lines = [];
    if (Number.isInteger(laneRules.ruleCount) && laneRules.ruleCount > 0) {
      lines.push(`Owner 规则 ${laneRules.ruleCount} 条；${RULES_HINT}`);
    } else if (laneRules.ruleCount === 0) {
      lines.push(`Owner 规则 0 条；${RULES_EMPTY_HINT}`);
    } else {
      lines.push(RULES_UNAVAILABLE_LINE);
    }
    if (laneRules.now != null) {
      lines.push(`此刻（北京时间 ${laneRules.now.beijing}；${HOLIDAYS_NOTE}）：`);
      for (const row of laneRules.now.peaks ?? []) lines.push(renderPeakRow(row));
    }
    // 动态内容（磁盘上的不可信文本）可见化——不增殖行数（TD-318/319）。
    return lines.map(escapeControlChars);
  } catch {
    return [RULES_UNAVAILABLE_LINE];
  }
}
