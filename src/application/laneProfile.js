// src/application/laneProfile.js
//
// 车道画像（schemaVersion 2，决定 0087；costTier/score/ownerRules 见 0097）的
// **投影层**：把注册表句柄里的车道视图排成 lead_preflight.lanes 的紧凑形状
//（projectLaneProfiles / compactLaneRow），并给出视图共用的展示常量与"此刻"
//（peak）显示计算。
//
// 定位与边界（0087 §5；0097 修订；车道信息分层后）：
//   - 画像文件的读取与形状校验已下沉 core（src/registry.js，与句柄合成同层）：
//     本模块不再读盘、不再有第二套合成算法——输入的每条车道事实（画像条目、
//     校验结果、ratingsState）由句柄的 laneView() 提供；projectLaneProfiles 只做
//     排序/裁剪/显示投影（行序=车道表声明序、不排序不推荐）。
//   - 既有测试/嵌入缝仍可传 {lanesDoc, traitsResult}（已读到的文档对象）——两条路
//     都经 core 的 composeLaneView 合成，没有第二份合并逻辑，也不触盘。
//   - 画像不进派发解析、门禁、认证与运行时行为；投影出现在 lead_preflight.lanes
//     一处 MCP 出参里，laneFactsLine/laneRules 从同一次投影派生。
//   - WAO 不按星级排序、不推荐、不路由；未评格不折算成任何星数。
//   - 本模块除 display 计算外全部纯函数。
import { laneAxes } from "../dispatchResolution.js";
// 推断族系（0090：会审选不同族系的副审时参考；展示专用非契约，见 modelFamily.js）。
import { modelFamilyOf, familyLabel } from "./modelFamily.js";
import {
  RATING_DIMENSIONS,
  COST_TIER_SCALE_MAX_CHARS,
  OWNER_RULE_MAX_CHARS,
  QUOTA_POOL_MAX_CHARS,
  SCORE_LABEL_MAX_CHARS,
  validPeak,
  validLaneScale,
  peakMinutesOfHHMM,
  composeLaneView,
} from "../registry.js";

// ===== 闭集常量（SSOT——MCP 层的 zod enum 从本模块转出，不复制第二份清单）=====

/** 七个维度的中文名（只在本模块定义一次；视图层与投影都从这里取）。 */
export const DIMENSION_LABELS = Object.freeze({
  research: "调研整理",
  code: "写代码",
  review: "抓 bug/把关",
  design: "方案设计",
  longHorizon: "长程自主",
  writing: "文案",
  visual: "视觉设计",
});

/** 紧凑投影的行数上限（防异常膨胀；真实车道表远小于此）。 */
export const PROJECTION_ROWS_CAP = 16;

// 画像字段的上限只写在一处（core 的校验与这里的投影截断、MCP 出参 schema 引用的
// 是同一组值，不各写一份）。
/** 投影里每条待复核原因（身份不一致的原因串）的字符数。 */
export const REVIEW_REASON_MAX_CHARS = 160;
/** 投影里待复核原因的条数。 */
export const REVIEW_REASONS_CAP = 4;
// 222 批：quotaPool 的固定说明——共用额度这层后果派发前要看得见。同一句话只写
// 这一处：lead_preflight 的 lanes.quotaPoolNote 与 wao lanes 共用额度块都用它。
export const QUOTA_POOL_NOTE =
  "同一 quotaPool 的车道共用一份额度：派其中一条会消耗同池其它车道的额度，限流或用尽时多半一起受限；不同池互不影响；各池的消耗倍数未测。";
/** 投影时每格备注截到的字符数（文件里的备注上限另见 core 的 validateTraitEntry；
 *  完整投影用——lead_preflight 的紧凑行不投影 note）。 */
export const PROJECTED_NOTE_MAX_CHARS = 300;
/** lead_preflight 的 lanes 细节出口指针（208 批）：同一事实只在一处给全——
 *  预检行只带选车道时点的关键事实，注意事项/成本原文/评分出处见 wao lanes。 */
export const LANE_DETAIL_POINTER = "完整画像（注意事项、成本、评分出处）见 wao lanes";
/** 投影里刻度行的字符数。 */
export const SCALE_MAX_CHARS = 240;
/** 投影携带的画像观察条数上限（costTier/ownerRules 降级一类）。 */
export const PROJECTION_NOTICES_CAP = 8;
/** 每条投影观察的字符数。 */
export const PROJECTION_NOTICE_MAX_CHARS = 160;
// 152 批（车道高峰结构化）：peak 的时区口径只写在这里。
/** peak 的时区口径：北京时间（固定 UTC+8，无夏令时；不依赖宿主时区）。 */
export const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000;
/** 星期中文名（下标=Date.getUTCDay()，0=周日）。 */
export const WEEKDAY_LABELS = Object.freeze([
  "周日", "周一", "周二", "周三", "周四", "周五", "周六",
]);
/** 高峰/节假日口径的文字形式（投影 now.holidaysRecognized 恒 false 的人读版）。
 * 只定义这一次：laneRules 的 stderr 行与 `wao lanes` 的表头都引用它。 */
export const HOLIDAYS_NOTE = "法定节假日不识别，按工作日算";

// ===== "此刻"（peak）计算 =====
//
// 口径（Owner 2026-11-26 定）：北京时间（固定 UTC+8，无夏令时）、工作日=周一至
// 周五、法定节假日不识别按工作日算；WAO 只算"世界现在是什么样"（此刻是否高峰、
// 到几点），不算"所以该派谁"（不变量 4/6）。形状校验在 core（validPeak/
// validPeakHours，与画像读取同一份）。

/** 北京墙钟标签："周四 22:15"（固定偏移计算，宿主时区不参与）。 */
export function beijingNowLabel(nowMs) {
  const b = new Date(nowMs + BEIJING_OFFSET_MS);
  const p = (n) => String(n).padStart(2, "0");
  return `${WEEKDAY_LABELS[b.getUTCDay()]} ${p(b.getUTCHours())}:${p(b.getUTCMinutes())}`;
}

/** 边界时刻的北京 ISO 串（固定 +08:00 偏移，分钟对齐）。 */
function beijingIsoInstant(epochMs) {
  const b = new Date(epochMs + BEIJING_OFFSET_MS);
  const p = (n) => String(n).padStart(2, "0");
  return `${b.getUTCFullYear()}-${p(b.getUTCMonth() + 1)}-${p(b.getUTCDate())}`
    + `T${p(b.getUTCHours())}:${p(b.getUTCMinutes())}:00+08:00`;
}

/**
 * "此刻"（152 批）：已校验的声明高峰相对 nowMs 的状态与下一个边界。纯函数；
 * 只用 UTC 读数 + 固定偏移，宿主时区不参与。days=weekdays 按周一至周五算，
 * 法定节假日不识别。首尾相接的段在计算面合并成一段连续高峰（152 批修正一；
 * 校验仍按不重叠收）。返回 {state:"peak"|"off_peak", until:"<ISO 时刻>",
 * untilLocal:"18:00"|"周一 14:00"}——untilLocal 同一天不带星期、跨天带星期
 * （wao lanes 对照表、lead_preflight、派发回显共用这一份显示规则）；
 * peak 形状不合法或 nowMs 非有限数返回 null。
 */
export function peakNowAt(peak, nowMs) {
  if (!validPeak(peak) || !Number.isFinite(nowMs)) return null;
  const parsed = peak.hours.map((seg) => {
    const m = /^(\d{2}:\d{2})-(\d{2}:\d{2})$/.exec(seg);
    return { start: peakMinutesOfHHMM(m[1]), end: peakMinutesOfHHMM(m[2]) };
  });
  // 修正一（152 批续）：首尾相接的段在计算面合并成一段连续高峰——否则 11:59
  // 报"高峰，至 12:00"、12:00 又是高峰。校验仍按"不重叠"收（相接合法），这里
  // 只合并；不相接的段原样（DeepSeek 09:00–12:00、14:00–18:00 照旧）。
  const segs = [];
  for (const s of parsed) {
    const last = segs[segs.length - 1];
    if (last != null && s.start <= last.end) last.end = Math.max(last.end, s.end);
    else segs.push({ start: s.start, end: s.end });
  }
  const bj = new Date(nowMs + BEIJING_OFFSET_MS);
  const dayMin = bj.getUTCHours() * 60 + bj.getUTCMinutes();
  const dow = bj.getUTCDay(); // 0=周日
  // 今日（北京历日）北京零点的 epoch ms：Date.UTC 给的是同一历日的 UTC 零点，
  // 减固定偏移即北京零点。
  const todayStartEpoch = Date.UTC(bj.getUTCFullYear(), bj.getUTCMonth(), bj.getUTCDate())
    - BEIJING_OFFSET_MS;
  const boundary = (epochMs, state) => {
    const ub = new Date(epochMs + BEIJING_OFFSET_MS);
    const sameDay = ub.getUTCFullYear() === bj.getUTCFullYear()
      && ub.getUTCMonth() === bj.getUTCMonth()
      && ub.getUTCDate() === bj.getUTCDate();
    const p = (n) => String(n).padStart(2, "0");
    const time = `${p(ub.getUTCHours())}:${p(ub.getUTCMinutes())}`;
    return {
      state,
      until: beijingIsoInstant(epochMs),
      untilLocal: sameDay ? time : `${WEEKDAY_LABELS[ub.getUTCDay()]} ${time}`,
    };
  };
  if (dow >= 1 && dow <= 5) {
    for (const s of segs) {
      if (dayMin < s.start) return boundary(todayStartEpoch + s.start * 60000, "off_peak");
      if (dayMin < s.end) return boundary(todayStartEpoch + s.end * 60000, "peak");
    }
  }
  // 非工作日，或工作日已过当日最后一段：下一边界=下一个工作日第一段（合并后）
  // 高峰的开始。
  let step = 1;
  while (!((dow + step) % 7 >= 1 && (dow + step) % 7 <= 5)) step += 1;
  return boundary(todayStartEpoch + step * 86400000 + segs[0].start * 60000, "off_peak");
}

/** 把五档刻度拼成一行（视图表头与 preflight 投影共用）；末尾一句说明未评怎么表示。 */
export function buildScaleLine(scale, unratedNote = "null 未评") {
  if (!validLaneScale(scale)) return null;
  return ["5", "4", "3", "2", "1"].map((k) => `${k} ${scale[k]}`).join("；") + `；${unratedNote}`;
}

/** 车道的推断族系展示标签：由车道表的 backend 与 modelId 推断（0090）。 */
export function laneFamilyLabel(lane) {
  return laneFamilyLabelOfAxes(laneAxes(lane));
}

/** 四轴（句柄车道视图的 axes）→ 推断族系展示标签（与 laneFamilyLabel 同一推断）。 */
export function laneFamilyLabelOfAxes(axes) {
  return familyLabel(modelFamilyOf({ modelId: axes?.modelId ?? null, backend: axes?.backend ?? null }));
}

/** 内部别名（投影行统一走 axes）。 */
function familyOfAxes(axes) {
  return laneFamilyLabelOfAxes(axes);
}

/** 应用层截断：超长截成 max-1 字符加"…"（总长=max），不超长原样。 */
function clip(text, max) {
  if (text.length <= max) return text;
  return text.slice(0, max - 1) + "…";
}

/**
 * 车道事实来源：句柄优先（一次请求一份，laneView/laneProfiles 同一次合成）；
 * 测试/嵌入缝传已读到的 {lanesDoc, traitsResult} 时经 core 的同一合成函数
 * composeLaneView 得到同一形状——不读盘、不另造合并算法。
 * @private
 */
function resolveLaneSource({ handle = null, lanesDoc = null, traitsResult = null } = {}) {
  if (handle && typeof handle.laneView === "function" && typeof handle.laneProfiles === "function") {
    const view = handle.laneView();
    return {
      lanesDoc: view?.lanesDoc ?? handle.lanesDoc ?? null,
      traits: handle.laneProfiles(),
      rows: Array.isArray(view?.rows) ? view.rows : [],
    };
  }
  if (traitsResult != null) {
    return {
      lanesDoc: lanesDoc ?? null,
      traits: traitsResult,
      rows: composeLaneView(lanesDoc ?? null, traitsResult, {}),
    };
  }
  return null;
}

/**
 * lead_preflight 的紧凑投影（0087 §4；caveats 全部带上，见 0088；未评格不投影、
 * 每行带暂停说明、上下文窗口与能否看图/看视频，见 0089；推断族系见 0090；行带
 * costTier、格带 score、顶层带 costTierScale 与 ownerRules，见 0097；行带
 * peakNow、顶层带 now（"此刻"，北京时间）与 poolPeaks（同额度池合并后的高峰行，
 * 池内全部成员都声明且声明一致才合并、否则逐条车道；行序=车道表声明序），见
 * 152/156 批；行带 quotaPool（额度池名），见 153 批）。行序=
 * lanes.json 声明序；只含车道表里有画像的车道；不排序、不加推荐字段。所有
 * 字符串在应用层截到 MCP schema 上限，保证投影总能通过校验。
 * @param {object} input
 * @param {object} [input.handle] 本次请求的注册表句柄（生产路径；车道事实唯一来源）
 * @param {object} [input.lanesDoc] 车道表（测试/嵌入缝；与 traitsResult 成对）
 * @param {object} [input.traitsResult] 画像读取/校验结果（测试/嵌入缝）
 * @param {number} [input.nowMs] "此刻"的时钟参数（测试注入）；生产缺省 Date.now()。
 * @returns {{scale:string, dimensionLabels:Object, costTierScale:(string|null),
 *   ownerRules:(string[]|null), now:{beijing:string, holidaysRecognized:boolean},
 *   poolPeaks:({pool:string, lanes:string[], peakNow:object}|{lane:string, peakNow:object})[],
 *   rows:object[], omittedLaneIds:string[], notices:string[]}|null}
 *   单车道 invalid 时省略该行并把 id 放进 omittedLaneIds（供调用方写观察）；
 *   notices 携带降级观察（0097：costTier/ownerRules/costTierScale 一类，有界）；
 *   画像文件不可读/不合法或车道表不可用时返回 null。
 */
export function projectLaneProfiles({ handle = null, lanesDoc = null, traitsResult = null, nowMs = Date.now() } = {}) {
  const source = resolveLaneSource({ handle, lanesDoc, traitsResult });
  if (source === null) return null;
  const traits = source.traits;
  const lanes = source.lanesDoc;
  if (!traits || traits.state !== "ok" || traits.scale == null) return null;
  if (!lanes || lanes.ok !== true || lanes.sha256 == null || !Array.isArray(lanes.lanes)) return null;
  const scaleLine = buildScaleLine(traits.scale, "未列出的维度＝未评");
  if (scaleLine == null) return null;
  const rows = [];
  for (const laneRow of source.rows) {
    if (rows.length >= PROJECTION_ROWS_CAP) break;
    // 只投影画像在场的车道（absent/invalid/unreadable 不进行面）。
    if (laneRow?.traitsState !== "present" || laneRow.traits == null) continue;
    const entry = laneRow.traits;
    const ratings = {};
    for (const d of RATING_DIMENSIONS) {
      const cell = entry.ratings[d];
      if (cell.stars === null) continue; // 未评不投影：dimensionLabels 列全七项，缺席即未评
      ratings[d] = {
        stars: cell.stars,
        basis: cell.basis,
        n: cell.n ?? null,
        note: cell.note == null ? null : clip(cell.note, PROJECTED_NOTE_MAX_CHARS),
        ...(cell.score !== undefined ? {
          score: {
            hits: cell.score.hits,
            total: cell.score.total,
            label: clip(cell.score.label, SCORE_LABEL_MAX_CHARS),
          },
        } : {}),
      };
    }
    // 投影行自己的字段（不是车道表原文读取）。
    rows.push({
      id: laneRow.id,
      family: familyOfAxes(laneRow.axes),
      costTier: entry.costTier ?? null,
      ...(laneRow.use ? { use: laneRow.use } : {}),
      // 152 批：声明了合法 peak 的行带"此刻"状态与下一边界（WAO 只报世界现状，
      // 不算"该派谁"）；没声明的行不带该键。
      ...(entry.peak !== undefined ? { peakNow: peakNowAt(entry.peak, nowMs) } : {}),
      ratings,
      ratingsState: laneRow.ratingsState,
      reviewReasons: (laneRow.reviewReasons ?? []).slice(0, REVIEW_REASONS_CAP).map((s) => clip(s, REVIEW_REASON_MAX_CHARS)),
      caveats: [...entry.caveats],
      cost: entry.cost,
      // 153 批：额度池名（同名车道共用一份额度）；没给为 null，不造默认值。
      // 修正一（deepseek-flash 会审 Q3）：与其他字符串一样过一次 clip——生产
      // 路径先过校验不会超长，注入型调用也要截到上限，投影总能过 schema。
      quotaPool: entry.quotaPool == null ? null : clip(entry.quotaPool, QUOTA_POOL_MAX_CHARS),
      dispatchHold: laneRow.dispatchHold ?? null,
      contextWindowTokens: entry.contextWindow.tokens,
      imageInput: entry.multimodal.image,
      videoInput: entry.multimodal.video,
    });
  }
  // invalid 车道：形状错误被加载器降级的、且确实在车道表里的——省略行 + 回传 id。
  const tableIds = new Set(lanes.lanes.map((l) => l?.id).filter((x) => typeof x === "string"));
  const omittedLaneIds = (traits.invalidIds ?? []).filter((id) => tableIds.has(id));
  // 156 批（同额度池合并高峰，修正一）：同一 quotaPool 在车道表里（有画像的）**全部**
  // 成员都声明了高峰、且声明完全相同，才合并成一行 {pool, lanes, peakNow}；池内只要
  // 有一个成员没声明、或声明不一致，就对该池声明了高峰的成员逐条列出 {lane, peakNow}
  // （没声明的成员不出现）——绝不用池里第一条车道代表整个池，也不让"名单=池成员"
  // 变成隐含承诺。推导只在本投影一处——wao lanes、预检与派发回显（laneRules，156 批）
  // 都从这里取，不在任何出口各写一份。行序=车道表声明序：池行放在它第一个成员的
  // 位置，逐车道行放在各自的位置。与 rows 同受 PROJECTION_ROWS_CAP 约束（防异常
  // 膨胀，真实车道表远小于此）。
  const withTraits = source.rows.filter((r) => r?.traitsState === "present" && r.traits != null);
  const poolMembers = new Map(); // quotaPool → [{id, peak}]（表序；peak 可能 undefined）
  for (const laneRow of withTraits) {
    const entry = laneRow.traits;
    if (entry.quotaPool == null) continue;
    const members = poolMembers.get(entry.quotaPool) ?? [];
    members.push({ id: laneRow.id, peak: entry.peak });
    poolMembers.set(entry.quotaPool, members);
  }
  const peakDeclKey = (peak) => JSON.stringify([peak.days, peak.hours, peak.effect]);
  const mergedPools = new Map(); // quotaPool → {pool, lanes, peakNow}（全部声明且一致）
  for (const [pool, members] of poolMembers) {
    if (!members.every((m) => m.peak !== undefined)) continue; // 部分缺声明 → 不合并
    const consistent = members.every((m) => peakDeclKey(m.peak) === peakDeclKey(members[0].peak));
    if (!consistent) continue; // 声明冲突 → 不合并
    mergedPools.set(pool, {
      pool,
      lanes: members.map((m) => m.id),
      peakNow: peakNowAt(members[0].peak, nowMs),
    });
  }
  const poolPeaks = [];
  const emittedPools = new Set();
  for (const laneRow of withTraits) {
    if (poolPeaks.length >= PROJECTION_ROWS_CAP) break;
    const entry = laneRow.traits;
    if (entry.peak === undefined) continue; // 没声明高峰的车道/成员不出现
    const pool = entry.quotaPool;
    if (pool != null && mergedPools.has(pool)) {
      if (emittedPools.has(pool)) continue; // 合并行只占第一个成员的位置
      emittedPools.add(pool);
      poolPeaks.push(mergedPools.get(pool));
    } else {
      poolPeaks.push({ lane: laneRow.id, peakNow: peakNowAt(entry.peak, nowMs) });
    }
  }
  const notices = (traits.observations ?? [])
    .slice(0, PROJECTION_NOTICES_CAP)
    .map((s) => clip(s, PROJECTION_NOTICE_MAX_CHARS));
  return {
    scale: clip(scaleLine, SCALE_MAX_CHARS),
    dimensionLabels: { ...DIMENSION_LABELS },
    costTierScale: traits.costTierScale == null
      ? null
      : clip(traits.costTierScale, COST_TIER_SCALE_MAX_CHARS),
    ownerRules: traits.ownerRules == null
      ? null
      : [...traits.ownerRules].map((r) => clip(r, OWNER_RULE_MAX_CHARS)),
    // 152 批："此刻"（北京时间标签；同一时钟读数——行内 peakNow 与它同源）。
    now: { beijing: beijingNowLabel(nowMs), holidaysRecognized: false },
    // 156 批：同额度池合并后的高峰行（{pool,lanes,peakNow} | {lane,peakNow}），
    // 与 now 同一时钟读数；见上方推导块。
    poolPeaks,
    rows,
    omittedLaneIds,
    notices,
  };
}

/**
 * lead_preflight 的紧凑行（208 批）：完整投影行 → 预检行，只留选车道时点的
 * 事实；细节与 ownerRules 全文由顶层 detail 指针指向的 wao lanes 给全。
 * 瘦身（默认值不写）：dispatchHold 在名单 workers[] 里，行内不重复；常态
 *（current/空表/0）不带键；peakNow 只留 state/untilLocal。纯函数，不改输入。
 * @param {object} row projectLaneProfiles 的 rows[] 条目
 * @returns {object} 预检行
 */
export function compactLaneRow(row) {
  const ratings = {};
  for (const d of RATING_DIMENSIONS) {
    const cell = row?.ratings?.[d];
    if (cell == null) continue;
    ratings[d] = { stars: cell.stars, basis: cell.basis };
  }
  const state = row?.ratingsState;
  const reasons = row?.reviewReasons ?? [];
  const caveats = Array.isArray(row?.caveats) ? row.caveats : [];
  return {
    id: row?.id,
    family: row?.family,
    costTier: row?.costTier,
    ...(row?.use ? { use: row.use } : {}),
    // 152 批：声明了合法 peak 的行带"此刻"状态与下一边界（只留显示值 untilLocal
    //）；没声明的行不带该键。
    ...(row?.peakNow !== undefined ? {
      peakNow: { state: row.peakNow.state, untilLocal: row.peakNow.untilLocal },
    } : {}),
    ratings,
    ...(state !== "current" && state != null ? { ratingsState: state } : {}),
    ...(reasons.length > 0 ? { reviewReasons: reasons } : {}),
    // 208 批：注意事项原文移出预检，只留条数（常态 0 不带键）。
    ...(caveats.length > 0 ? { caveatCount: caveats.length } : {}),
    quotaPool: row?.quotaPool,
    contextWindowTokens: row?.contextWindowTokens,
    imageInput: row?.imageInput,
    videoInput: row?.videoInput,
  };
}

// ===== 从 core 转出（单一实现，消费面/测试引用路径不变）=====
//
// 画像文件的解析与形状校验归 src/registry.js（句柄合成的一部分）；本模块只转出，
// 不复制第二份清单与算法。
export {
  RATING_DIMENSIONS,
  SCORED_DIMENSIONS,
  RATING_BASES,
  RATINGS_STATES,
  CAVEATS_CAP,
  CAVEAT_MAX_CHARS,
  COST_MAX_CHARS,
  QUOTA_POOL_MAX_CHARS,
  COST_TIER_MAX,
  COST_TIER_SCALE_MAX_CHARS,
  OWNER_RULES_CAP,
  OWNER_RULE_MAX_CHARS,
  OWNER_RULES_TOTAL_MAX_CHARS,
  SCORE_LABEL_MAX_CHARS,
  PEAK_EFFECT_MAX_CHARS,
  PEAK_HOURS_CAP,
  USE_MAX_CHARS,
  EMPTY_LANE_TRAITS,
  validateTraitEntry,
  validCostTier,
  validPeak,
  validPeakHours,
  ratingsState,
} from "../registry.js";
