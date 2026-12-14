// src/application/laneFactsLine.js
//
// 0097 §4（修订 0087 §5）：派发受理那一刻，把所选车道的关键事实拼成一行文字
// 回显给 Lead——CLI `wao run` 打到 stderr（带 `[wao] ` 前缀），MCP run_dispatch
// 受理回执带可选字段 laneFacts（同一行文字，不带前缀）。
//
// 契约（决定 0097；152 批增补高峰段）：
//   - 只陈列，不是推荐：不出现其他车道名，不出现"更便宜""建议""应该"一类词；
//     WAO 不排序、不路由（不变量 4/6）。只列这条车道已评的维度（Owner 评的写
//     "（Owner）"，未评的不列）；成本档 null 写"成本档未给"；评分待复核写
//     "评分待复核"。所选车道声明了 peak 时，成本档后带一段"此刻"（北京时间
//     是否在该车道声明的高峰内、到几点；显示规则共用 peakNowAt 的 untilLocal），
//     没有 peak 的车道不带这段。
//   - 一行、无换行，长度上限 LANE_FACTS_LINE_MAX_CHARS（≤480 字）。动态内容
//     （车道键等磁盘上的不可信文本）经 escapeControlChars 转义（TD-318/319）。
//   - fail-open：画像不可用或车道不在画像里返回 null，派发照常——本模块的
//     任何失败都不影响派发结果。
//   - 车道事实只从本次请求的注册表句柄取（句柄的车道视图+画像结果同一次合成）；
//     测试/嵌入缝可传已读到的 {lanesDoc, traitsResult}（经 core 同一合成函数，
//     不读盘）。本模块不再有"没传参就自己读盘"的默认值。
//   - 依赖边（test/registry-roles/laneTraits.test.js 钉）：本模块只准被
//     src/commands/run.js、src/mcp/tools/run_dispatch.js（第 230 批起处理函数所在）
//     与 src/application/consultService.js
//     （156 批：会审每席一行所选车道事实）引用；画像只经 laneProfile.js 的投影
//     （本模块不出现画像文件名字面量、不 import 读盘函数）。
import {
  projectLaneProfiles,
  RATING_DIMENSIONS,
  DIMENSION_LABELS,
} from "./laneProfile.js";
import { escapeControlChars } from "../safeText.js";

/** 回显行的长度上限（决定 0097：≤480 字）。MCP 出参 schema 引用同一常量。 */
export const LANE_FACTS_LINE_MAX_CHARS = 480;

/** 评分状态的一词事实（closed set 派生，不造第二种说法）。 */
const RATINGS_STATE_FACTS = Object.freeze({
  current: "评分当前",
  review: "评分待复核",
  unrated: "评分未评",
  unknown: "评分无法判定",
});

// 超长截成 max-1 字符加"…"（总长=max），与 laneProfile 的投影截断同一形制。
function clip(text, max) {
  if (text.length <= max) return text;
  return text.slice(0, max - 1) + "…";
}

/**
 * 所选车道一行事实（只陈列，不是推荐）。输入车道 id，输出一行文字或 null。
 * @param {string} laneId 车道键（explicit/alias 解析所得，或 agentId 直派的键）
 * @param {object} [opts]
 * @param {object} [opts.handle] 本次请求的注册表句柄（生产路径；车道事实唯一来源）
 * @param {object} [opts.lanesDoc] 车道表（测试/嵌入缝；与 traitsResult 成对）
 * @param {object} [opts.traitsResult] 画像读取/校验结果（测试/嵌入缝）
 * @param {Function} [opts.nowMsFn] "此刻"的时钟缝（152 批；缺省 Date.now）
 * @returns {string|null} 一行文字；画像不可用、车道不在画像里、任何读取失败
 *   → null（fail-open，派发照常）
 */
export function laneFactsLine(laneId, opts = {}) {
  // opts 在 try 内取——连调用方传入的异常 getter 也吞掉（fail-open 的兜底）。
  try {
    const { handle, lanesDoc, traitsResult, nowMsFn } = opts;
    if (typeof laneId !== "string" || laneId.length === 0) return null;
    const traits = handle && typeof handle.laneProfiles === "function" ? handle.laneProfiles() : traitsResult;
    const nowMs = (typeof nowMsFn === "function" ? nowMsFn : Date.now)();
    const projection = projectLaneProfiles({ handle, lanesDoc, traitsResult, nowMs });
    if (projection == null) return null;
    const row = projection.rows.find((r) => r && r.id === laneId);
    if (row == null) return null;
    const parts = [];
    parts.push(row.costTier == null
      ? "成本档未给"
      : `成本档 ${row.costTier}（Owner 相对档 0.5–5，非价格倍数）`);
    // Owner 的用途一句话（lanePolicy.use）——没设不写这段（不占位）。
    if (row.use) parts.push(`用途：${row.use}`);
    // 152 批：声明了 peak 的车道带"此刻"段（紧随成本档与用途；peakNow 与 effect
    // 来自同一条已校验画像条目——有 peakNow 必有 effect）。
    if (row.peakNow != null) {
      const effect = traits?.traits?.[laneId]?.peak?.effect;
      parts.push(row.peakNow.state === "peak"
        ? `此刻高峰（至 ${row.peakNow.untilLocal}，${effect}）`
        : `此刻非高峰（至 ${row.peakNow.untilLocal}）`);
    }
    for (const d of RATING_DIMENSIONS) {
      const cell = row.ratings[d];
      if (cell == null) continue; // 未评的维度不列
      const label = DIMENSION_LABELS[d];
      if (cell.basis === "owner") {
        parts.push(`${label} ${cell.stars}★（Owner）`);
      } else if (cell.basis === "measured") {
        const scoreText = cell.score ? `，${cell.score.hits}/${cell.score.total}` : "";
        parts.push(`${label} ${cell.stars}★（n=${cell.n ?? "?"}${scoreText}）`);
      } else {
        parts.push(`${label} ${cell.stars}★（official）`);
      }
    }
    const stateText = RATINGS_STATE_FACTS[row.ratingsState] ?? `评分状态 ${row.ratingsState}`;
    const line = `所选车道事实（只陈列，不是推荐）：${laneId} · ${parts.join(" · ")} · `
      + `${stateText}；Owner 规则见 lead_preflight 的 lanes.ownerRules`;
    return clip(escapeControlChars(line), LANE_FACTS_LINE_MAX_CHARS);
  } catch {
    // fail-open：任何失败（读文件抛错、形状意外）都只省略这一行。
    return null;
  }
}
