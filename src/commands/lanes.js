// src/commands/lanes.js
//
// 0064（2026-10-12）：`wao lanes` —— 车道画像只读查询面（Owner 初心四组件的
// "暴露面"落地：接线轴 + Owner 画像 + 认证简表 + 就绪探测一屏，各栏带来源；
// 事实陈列、零排序零推荐——语义判断归 Lead，不变量 4/6）。
// 0065（0045 §1.2 终局）：seatRole 声明列删除（席位角色维退役）。
// 153 批：默认一屏只报例外（接线一致/评分当前/无注意事项/常态行不占行），
// 审计出处（evidence/source/sha256）收进 --evidence；额度池结构化（quotaPool
// ——共用额度一行、成本行带池名）；"只陈列、不推荐"只在标题行说一次。
//
// 探测与读取的现行规则：
//   - 探测复用 commands/onboarding.js 导出的同一份 probeCliOnPath/probeKeyEnvSource
//     （不复制第二套实现）；就绪口径=buildRecommendations 同引擎（onboarding 面同源）。
//   - registry 单次读取：inventory（认证）/探测输入/接线轴全部同源
//     （readRegistryFn 注入记忆化结果），防两次读取拼出前后不一致的状态。
//   - 任何 --registry 都与本安装 config/lanes.json 合成；接线三态
//     wired/unwired/invalid 决定认证与就绪是否探测。
//   - 车道表权威失败（结构非法/不可读）≠ 成功的空面：报告 issue、exitCode 1、
//     不渲染正常车道面。
//   - 本文件不出现画像文件名字面量（隔离守卫白名单只含
//     src/application/laneProfile.js）；画像路径经视图对象的 traitsPath 字段
//     展示。画像加载器经 lanesView.js 的 re-export 取得（0087 守卫边：
//     本文件不准直接引用 laneProfile.js）。
// 220 批（TD-408 第一刀）：--quota——显式带开关才读各车道的额度剩余与重置时间
//   （各家怎么读见 src/backends/ 的 *Quota.js；读取与缓存在
//   application/laneQuota.js，按后端能力取数据源）。每条车道多一行"额度"，--json
//   每条车道多一个 quota 字段；读失败不改变其余输出与退出码；不带开关时行为逐字节
//   不变。lanesView 不碰额度（保持纯函数）：额度在这里读好后随行注入。
// 私有车道（注册表 agents 里的自包含条目）单列一节，就绪探测与 --quota 同样覆盖。

import { resolve } from "node:path";
import { readFile } from "node:fs/promises";
import { readRegistry, normalizeAgent, makeLaneFactsHandle } from "../registry.js";

import { getRegistryInventoryWithIssues } from "../application/registryInventory.js";
import { laneEnableHint } from "../dispatchResolution.js";
import { buildRecommendations, displayWidth, wrapDisplay as wrapLines } from "../application/onboarding.js";
import { buildLanesView, routeLaneRows, peakNowAt, beijingNowLabel, HOLIDAYS_NOTE, QUOTA_POOL_NOTE } from "../application/lanesView.js";
import { collectLaneQuota } from "../application/laneQuota.js";
import { computeQuotaState } from "../application/quotaState.js";
import { computeRoutePlan } from "../application/routePlan.js";
import { defaultRouteStatePath, readRouteState, updateRegenTight } from "../application/routeState.js";
import { noQuotaSource } from "../backends/quotaRead.js";
// 本次请求的车道表（一次调用读一次；不再有配对判定）。
import { lanesDocForCall } from "./shared.js";
import { probeCliOnPath, probeKeyEnvSource, probeKimiTokenFile } from "./onboarding.js";
// TD-318（三）：车道表/画像/registry/台账值是磁盘上的不可信文本——join 前逐行
// 转义，值里的换行不能再伪造一行（core 顶层叶子，commands 下向 import）。
import { escapeControlChars } from "../safeText.js";

function parseOptions(args) {
  const options = { json: false, evidence: false, quota: false, registry: undefined, runDir: undefined };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--json") options.json = true;
    else if (a === "--evidence") options.evidence = true;
    else if (a === "--quota") options.quota = true;
    else if (a === "--registry") options.registry = args[++i];
    else if (a === "--run-dir") options.runDir = args[++i];
    else throw new Error(`wao lanes: unknown option "${a}"（支持：--json / --evidence / --quota / --registry FILE / --run-dir DIR）`);
  }
  return options;
}

// ── 0097 §5：开头对照表（声明序，不排序）────────────────────────────────────
// 只列三个实测维度（research/code/review）；格写法：实测 `3★ n=8`（152 批起
// 不再折算百分比——计数单位不同不能并排，具体分数见下方逐车道细节）、Owner 评
// `4★ 主观`、未评/无画像 `—`。状态列：暂停（dispatchHold）优先，其次画像缺失
// 或无效，再按 ratingsState 写待复核/未评/无法判定，current 为空。"此刻"列
// （152 批）：只报"世界现在是什么样"（此刻是否在该车道声明的高峰内、到几点，
// 北京时间），不排序不推荐——判断归 Lead（不变量 4/6）。

/** 单格写法（输入视图行里已归一的画像格；无画像给 null → "—"）。 */
function summaryCell(cell) {
  if (cell == null || cell.stars == null) return "—";
  if (cell.basis === "measured") return `${cell.stars}★ n=${cell.n ?? "?"}`;
  if (cell.basis === "owner") return `${cell.stars}★ 主观`;
  return `${cell.stars}★ official`;
}

/** "此刻"列的一格（152 批）：有声明 peak 的写状态与下一边界（显示规则共用
 *  peakNowAt 的 untilLocal：同一天不带星期、跨天带星期），没声明的写 —。 */
function peakCell(traits, nowMs) {
  if (!traits || traits.peak === undefined) return "—";
  const now = peakNowAt(traits.peak, nowMs);
  if (now == null) return "—";
  return `${now.state === "peak" ? "高峰" : "非高峰"}，至 ${now.untilLocal}`;
}

/** 状态列的一词事实：画像状态（traitsState 不是 present）与评分状态
 *  （ratingsState）各一张闭集表；"没评过"不写成"待复核"。 */
const SUMMARY_TRAITS_STATUS = { absent: "无画像", invalid: "画像无效", unreadable: "画像不可读" };
const SUMMARY_RATINGS_STATUS = { review: "待复核", unrated: "未评", unknown: "无法判定" };

/** 状态列：暂停（dispatchHold）优先，其次画像状态，再次评分状态。 */
function summaryStatus(row) {
  if (row.dispatchHold) return "暂停";
  if (row.traitsState !== "present") return SUMMARY_TRAITS_STATUS[row.traitsState] ?? "";
  return SUMMARY_RATINGS_STATUS[row.ratingsState] ?? "";
}

/** 显示宽感知的右补空格（中文字符占 2 列，用 displayWidth 对齐）。 */
function padDisplayEnd(text, width) {
  const w = displayWidth(text);
  return w >= width ? text : text + " ".repeat(width - w);
}

/** 对照表（含表头）：每行 = 车道 | 族系 | 写代码 | 把关 | 调研 | 成本档 | 此刻 | 状态。 */
function renderSummaryTable(rows, nowMs) {
  const header = ["车道", "族系", "写代码", "把关", "调研", "成本档", "此刻", "状态"];
  const table = rows.map((row) => {
    const t = row.traits;
    return [
      row.id,
      row.family ?? "—",
      summaryCell(t ? t.ratings.code : null),
      summaryCell(t ? t.ratings.review : null),
      summaryCell(t ? t.ratings.research : null),
      t && t.costTier != null ? String(t.costTier) : "—",
      peakCell(t, nowMs),
      summaryStatus(row),
    ];
  });
  const widths = header.map((h, i) => Math.max(
    displayWidth(h),
    ...table.map((cells) => displayWidth(cells[i])),
  ));
  const fmt = (cells) => "  " + cells.map((c, i) => padDisplayEnd(c, widths[i])).join("  ").trimEnd();
  return [
    "车道对照表（只列三个实测维度，其余见下方；行序=声明序）:",
    // 152 批：表头上方的"此刻"行——读表用的当前北京时间（法定节假日不识别）。
    // 156 批修正一：节假日口径引用 laneProfile.HOLIDAYS_NOTE（与 laneRules 同一常量）。
    `  此刻：北京时间 ${beijingNowLabel(nowMs)}（${HOLIDAYS_NOTE}）`,
    fmt(header),
    ...table.map(fmt),
    "  格：星级、n=样本量；主观=Owner 评；—=无评分（未评或画像不可用）；此刻列 —=车道未声明高峰时段",
  ];
}

const RATINGS_STATE_LINES = {
  current: "评分状态: 当前（打分身份与车道表一致，无待复核标记）",
  unrated: "评分状态: 未评（七格全未评——未评不折算成任何星数）",
  unknown: "评分状态: 无法判定（车道侧事实不可得）",
};

/** 153 修正一：共用额度块——一池一行（不按 120 列硬折，车道名不再被劈开）。
 *  只列两条及以上车道共用的池；池序=池内第一条车道的声明序，池内车道按声明
 *  序。没有共用池返回 null（整块不写）。222 批：标题下加一行固定说明
 *（laneProfile SSOT 同一句；lead_preflight 的 lanes.quotaPoolNote 也用它），
 *  渲染层给块内各行统一缩进，说明行与池行同缩进。 */
function sharedQuotaPoolsBlock(rows) {
  const poolOrder = [];
  const byPool = new Map();
  for (const row of rows) {
    const pool = row.traits?.quotaPool;
    if (typeof pool !== "string") continue;
    if (!byPool.has(pool)) {
      byPool.set(pool, []);
      poolOrder.push(pool);
    }
    byPool.get(pool).push(row.id);
  }
  const shared = poolOrder.filter((p) => byPool.get(p).length >= 2);
  if (shared.length === 0) return null;
  return [
    "共用额度:",
    QUOTA_POOL_NOTE,
    ...shared.map((p) => `${p}：${byPool.get(p).join("、")}`),
  ];
}

// ── 220 批：额度行（--quota）─────────────────────────────────────────────────
// 额度是给 Lead 选车道参考的事实，不改派发。读数形状的唯一定义在
// src/backends/quotaRead.js（status: ok | no_source | read_failed）。

// 窗口长度说人话：300 分钟="5 小时"，10080="每周"，其它写分钟数，未知如实写未知。
function windowLengthText(mins) {
  if (mins === null) return "窗口长度未知";
  if (mins === 300) return "5 小时";
  if (mins === 10080) return "每周";
  return `${mins} 分钟`;
}

function pad2(n) {
  return String(n).padStart(2, "0");
}

/** 本地时间 YYYY-MM-DD HH:mm。 */
function localClock(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/** 本地时间并明写偏移（读的人不用猜是哪个时区）。 */
function localDateTime(ms) {
  const offsetMin = -new Date(ms).getTimezoneOffset();
  const abs = Math.abs(offsetMin);
  return `${localClock(ms)} UTC${offsetMin >= 0 ? "+" : "-"}${pad2(Math.floor(abs / 60))}:${pad2(abs % 60)}`;
}

/** 与本车道读同一份额度的其它车道：读取时的缓存键相同（同一次读取/同一份缓存）
 *  才算。只是画像里同一个额度池、但登录目录不同的，各读了一次，不算共用。 */
function sharedQuotaPeers(row, rows, cacheKeys) {
  const key = cacheKeys?.get(row.id);
  if (typeof key !== "string" || key.length === 0) return [];
  return rows.filter((other) => other.id !== row.id && cacheKeys?.get(other.id) === key).map((other) => other.id);
}

/**
 * --quota 时一条车道的读数。读取服务对每条车道都会给读数；万一缺了（防御），兜成
 * 闭集形状的 no_source——不能让 --json 的 quota 字段整个消失、文本行也缺席。
 */
export function quotaReadingFor(quotaById, laneId, observedAtIso) {
  const reading = quotaById?.get?.(laneId);
  return reading ?? noQuotaSource(observedAtIso);
}

/** 一个窗口的重置时刻（只留本地时间并明写偏移）；一点点恢复的额度写下次恢复。 */
function windowResetText(w) {
  if (w.nextRegen) return `下次恢复 ${w.nextRegen.percent}%：${localDateTime(w.nextRegen.at * 1000)}`;
  return w.resetsAt === null ? "重置时间未知" : `重置 ${localDateTime(w.resetsAt * 1000)}`;
}

/** "额度:" 冒号后的值：读数时间、每个额度项的每个窗口、余额、重置券、可正常
 *  用量、共用注记。来源没给的项不写。额度项的名字只在车道有多个额度项时写出
 *  （单项时名字没有信息量）。 */
function quotaValue(reading, peers, notWired) {
  const shared = peers.length > 0 ? `；与 ${peers.join("、")} 共用` : "";
  if (reading.status === "read_failed") return `读取失败（${reading.reasonCode}）${shared}`;
  if (reading.status === "no_source") {
    return `无数据源${notWired ? "（车道未启用或条目无效，不读）" : ""}${shared}`;
  }
  const parts = [`读于 ${localClock(Date.parse(reading.observedAt))}`];
  const named = reading.limits.length > 1;
  for (const limit of reading.limits) {
    const windows = limit.windows.length === 0
      ? "无窗口数据"
      : limit.windows.map((w) => `${windowLengthText(w.windowMins)} 已用 ${w.usedPercent}%`
        + `（${windowResetText(w)}）`).join("，");
    parts.push(named ? `${limit.limitName ?? limit.limitId ?? "额度"}: ${windows}` : windows);
  }
  if (reading.balances.length > 0) {
    parts.push(`余额 ${reading.balances.map((b) => `${b.currency} ${b.total.toFixed(2)}`).join("、")}`);
  }
  if (reading.resetCredits !== null) parts.push(`重置券 ${reading.resetCredits} 张`);
  if (reading.ordinaryUsageAllowed !== null) {
    parts.push(`可正常用量: ${reading.ordinaryUsageAllowed ? "是" : "否"}`);
  }
  return `${parts.join("；")}${shared}`;
}

// ── 本批新增：派工路线块（--quota 且注册表写了路线表时）─────────────────────
// Owner 在私有注册表顶层写路线表（每个用途按什么顺序用哪些车道），WAO 结合额度
// 状态、高峰、暂停、轮换算出"此刻每个用途该派谁"并给一行理由。计算归
// application/routePlan.js（纯函数），这里只备车道行（lanesView.routeLaneRows）、
// 备额度状态（quotaState.js）、读写路线状态文件（routeState.js——滚动恢复类的
// 紧张标记跨轮沿用）和渲染。路线表写坏不报错退出：降级为"路线表有问题"一行加
// issues，其余输出照旧；没写路线表时不输出这一块。

/** 派工路线块的文本（最前面一块；在对照表之前）。 */
function routePlanBlock(lanePlan) {
  const names = Object.keys(lanePlan.purposes);
  if (names.length === 0) {
    // 整表降级（或表里没有任何合法用途）：一行说明 + issues。
    return [
      lanePlan.issues.length > 0 ? "派工路线（路线表有问题，只陈列不计算）:" : "派工路线（路线表没有可算的用途）:",
      ...lanePlan.issues.map((issue) => `  - ${issue}`),
    ];
  }
  const lines = ["派工路线:"];
  for (const name of names) {
    const plan = lanePlan.purposes[name];
    lines.push(`  ${name} → ${plan.pick ?? "（无可用车道）"}  ${plan.reason}`);
    if (plan.escalate.length > 0) {
      const surplusNote = plan.escalateSurplus.length > 0 ? `（${plan.escalateSurplus.join("、")} 额度富余，可多用）` : "";
      lines.push(`    可加用 ${plan.escalate.join("、")}${surplusNote}`);
    }
  }
  // Owner 写给 Lead 的准则与路线表的解析提示（比如去掉了不认识的车道）随块列出。
  if (Array.isArray(lanePlan.notes) && lanePlan.notes.length > 0) {
    lines.push("  准则：");
    for (const note of lanePlan.notes) lines.push(`    - ${note}`);
  }
  if (Array.isArray(lanePlan.issues) && lanePlan.issues.length > 0) {
    lines.push("  路线表提示：");
    for (const issue of lanePlan.issues) lines.push(`    - ${issue}`);
  }
  return lines;
}

/**
 * --quota 时的派工路线：路线表、额度状态、车道行、轮换记录 → lanePlan（routePlan
 * 的产物）。注册表没写路线表或整表降级（routes=null）时不算也不读路线状态文件
 * ——降级说明随 lanePlan.issues 透出；只有没写（无 issue）才返回 null 不出块。
 * 滚动恢复类的紧张标记按缓存键读写路线状态文件（路径可注入，缺省 = 本检出根下
 * 的生产路径）。锁等待用会走的时钟（lockClock，config.lockClockFn 缝，缺省
 * Date.now——nowMsFn 是"此刻"的观察缝，测试注入冻住的函数，不能当锁时钟）；
 * 观察时刻（nowMs，算状态用）与它分开。全程不抛：路线表/状态文件的问题都落进 lanePlan 的 issues 或降级说明，
 * 不连累 --quota 的其余输出。
 */
async function lanePlanOf({ laneHandle, view, quotaById, quotaCacheKeys, quotaObservedAt, nowMs, lockClock, routeStatePath }) {
  let routesResult;
  try {
    routesResult = typeof laneHandle?.routes === "function" ? laneHandle.routes() : { routes: null, issues: [] };
  } catch {
    routesResult = { routes: null, issues: [] };
  }
  if (routesResult.routes === null && routesResult.issues.length === 0) return null; // 没写路线表：不出块、不碰路线状态文件
  if (routesResult.routes === null) {
    // 整表降级：不算路线、不读也不写路线状态文件，降级说明随 lanePlan.issues 透出。
    return computeRoutePlan({ routes: null, routeIssues: routesResult.issues, laneRows: new Map(), rotation: {}, nowMs });
  }
  const stateDoc = readRouteState(routeStatePath);
  // 每条车道的额度状态：同缓存键的车道共用一次计算（同一份额度）；滚动恢复类
  // 的紧张标记按缓存键从路线状态文件取，标记变了写回。
  const quotaStates = {};
  const tightChanges = {};
  const byGroup = new Map();
  for (const row of [...view.lanes, ...view.registryLanes]) {
    const reading = quotaReadingFor(quotaById, row.id, quotaObservedAt);
    const cacheKey = quotaCacheKeys?.get(row.id) ?? null;
    const groupKey = cacheKey ?? `lane:${row.id}`;
    if (!byGroup.has(groupKey)) {
      const prior = cacheKey !== null && stateDoc.regenTight[cacheKey] === true;
      const computed = computeQuotaState(reading, routesResult.routes?.quota ?? null, nowMs, prior ? true : null);
      byGroup.set(groupKey, computed);
      if (computed.rolling && cacheKey !== null && computed.tight !== prior) tightChanges[cacheKey] = computed.tight;
    }
    quotaStates[row.id] = byGroup.get(groupKey);
  }
  if (Object.keys(tightChanges).length > 0) {
    try { await updateRegenTight(routeStatePath, tightChanges, { now: lockClock }); } catch { /* 写不了不连累显示 */ }
  }
  return computeRoutePlan({
    routes: routesResult.routes,
    routeIssues: routesResult.issues,
    laneRows: routeLaneRows({ view, quotaStates, nowMs }),
    rotation: stateDoc.rotation,
    nowMs,
  });
}

// 153 批：细节只列例外（常态不占行）；evidence/source/sha256 是审计出处，
// 收进 --evidence。行序与各行内容不变，只少掉"人人一样"的行。
// 220 批：quota（只在 --quota 时给）= { reading, peers }——额度行放在车道块末尾。
function renderLane(row, width, dimensionLabels, evidence, quota = null) {
  const body = width - 4; // 缩进 4 后的可用宽
  const lines = [];
  const emit = (label, value) => {
    const first = `${label}: ${value}`;
    if (displayWidth(first) <= body) {
      lines.push(`  ${first}`);
      return;
    }
    lines.push(`  ${label}:`);
    for (const seg of wrapLines(value, body - 2)) lines.push(`    ${seg}`);
  };
  lines.push(`lane ${row.id} — ${row.backend ?? "?"} · ${row.modelId ?? "?"} · effort ${row.effort ?? "null"} · 推断族系 ${row.family}`);
  // TD-283：Owner 的暂停派发说明（私有注册表 lanePolicy 的原话，与接线状态无关）——只写原话；
  // "只告知不拦截"这层意思由 sourceNotes.dispatchHold 说一次（153 批）。
  if (row.dispatchHold) emit("dispatchHold", row.dispatchHold);
  if (row.use) emit("用途", row.use);
  // 153 批：接线一致是常态不占行；条目无效、未启用照旧写。
  // drift 栏删除——四轴与默认接线只从车道表来，注册表不再有"残留"
  // 可漂移；三态 wired/unwired/invalid 仍是认证与就绪的门（未启用/无效不探测）。
  if (row.wiring === "invalid") lines.push("  接线: 条目无效（registry 条目无法解析——认证/就绪跳过；见尾部 issues）");
  else if (row.wiring === "unwired") lines.push(`  接线: 未启用——${laneEnableHint(row.id, row.requiredKeys ?? []).replace(/。$/, "")}；认证/就绪跳过`);

  if (row.traitsState === "present") {
    const t = row.traits;
    // 153 批：没评的维度不各占一行，合成一行"未评: …"；七格全没评时不铺评分
    // 块（评分状态行已说"未评"）。已评维度照原格式按维度序列出。
    const rated = [];
    const unratedDims = [];
    for (const dim of Object.keys(dimensionLabels)) {
      (t.ratings[dim].stars === null ? unratedDims : rated).push(dim);
    }
    if (rated.length > 0) {
      // 0087：七项分项星级（星数/依据/measured 附 n；note 折行）。
      lines.push("  评分（刻度见表头）:");
      for (const dim of rated) {
        const cell = t.ratings[dim];
        lines.push(`    ${dimensionLabels[dim]}: ${cell.stars} 星（${cell.basis}${cell.basis === "measured" ? `，n=${cell.n}` : ""}${cell.score ? `，${cell.score.hits}/${cell.score.total} ${cell.score.label}` : ""}）`);
        if (cell.note !== undefined) {
          for (const seg of wrapLines(`note: ${cell.note}`, body - 6)) lines.push(`      ${seg}`);
        }
        // 153 批：evidence 是审计出处——默认一屏不印，--evidence 时照旧。
        if (evidence && cell.evidence !== undefined) {
          for (const seg of wrapLines(`evidence: ${cell.evidence}`, body - 6)) lines.push(`      ${seg}`);
        }
      }
    }
    // 153 修正一（会审 FIX_FIRST）：只要有没评的维度就写一行"未评: …"——唯一
    // 例外是评分状态本身就是"未评"（那一行已写明七格全未评）。159 批起待复核
    // 只有身份不一致这一个来源（部分已评 + 待复核时），待复核与未评两条事实
    // 都要在场，不能只剩待复核。
    if (unratedDims.length > 0 && row.ratingsState !== "unrated") {
      emit("未评", unratedDims.map((d) => dimensionLabels[d]).join("、"));
    }
    // 153 批：评分状态"当前"是常态不占行；待复核、未评、无法判定照旧写。
    if (row.ratingsState === "review") {
      lines.push("  评分状态: 待复核——");
      for (const r of row.reviewReasons) {
        for (const seg of wrapLines(r, body - 4)) lines.push(`    ${seg}`);
      }
    } else if (row.ratingsState !== "current") {
      lines.push(`  ${RATINGS_STATE_LINES[row.ratingsState] ?? `评分状态: ${row.ratingsState}`}`);
    }
    // 153 批：成本行带额度池名（同池车道共用一份额度）。
    emit(t.quotaPool !== undefined ? `成本（${t.quotaPool}）` : "成本", t.cost ?? "未提供");
    // 153 批：没有注意事项不写"注意事项: 无"（只报例外）。
    if (t.caveats.length > 0) {
      lines.push("  注意事项:");
      for (const c of t.caveats) {
        for (const seg of wrapLines(`- ${c}`, body - 4)) lines.push(`    ${seg}`);
      }
    }
    // 153 批：context 与 multimodal 合一行；--evidence 时 source 跟在各自后面。
    emit("上下文", `${t.contextWindow.tokens} tokens${t.contextWindow.shape ? `（${t.contextWindow.shape}）` : ""}${evidence ? ` [source: ${t.contextWindow.source}]` : ""}`
      + ` · 图片 ${t.multimodal.image ? "是" : "否"} · 视频 ${t.multimodal.video ? "是" : "否"}${evidence ? ` [source: ${t.multimodal.source}]` : ""}`);
    if (t.effortNote) emit("effortNote", t.effortNote);
    if (t.concurrencyNote) emit("concurrency", t.concurrencyNote);
  } else if (row.traitsState === "absent") lines.push("  画像: 未提供（画像文件无该车道键）");
  else if (row.traitsState === "invalid") lines.push("  画像: 形状错误（见尾部 issues）");
  else lines.push("  画像: 文件不可读");

  if (row.wiring === "wired") {
    // 153 批：认证与就绪合一行；null 的文案收成"无匹配记录"，原因未区分的
    // 解释只在表头 sourceNotes.certification 里说一次。
    const certValue = row.certification === null
      ? "无匹配记录"
      : `${row.certification}${row.certificationLastHealthyAt ? `（lastHealthy ${row.certificationLastHealthyAt}）` : ""}`;
    emit("认证", `${certValue}；就绪: ${row.readyState ?? "—（无探测行）"}`);
    // 决定 0074：kimiHome 车道就绪按 token 文件推导——人读面点名路径（去哪看）。
    if (row.readyTokenFile) {
      lines.push(`  credential: token 文件 ${row.readyTokenFile}（kimiHome 车道凭据=server.token；缺失或为空=未就绪；doctor 同查此文件）`);
    }
  }
  if (quota) {
    emit("额度", quotaValue(quota.reading, quota.peers, row.wiring !== "wired"));
  }
  return lines;
}

export async function lanesCommand(args, config) {
  const options = parseOptions(args);
  const registryPath = resolve(options.registry ?? config?.registry ?? "config/agents.json");

  // 一次调用恰读一次车道表：同一份表既做渲染权威、又交给合成器。
  const lanesDoc = lanesDocForCall(options, config, config?.loadLanesConfigFn);
  // readLaneTraitsFn：测试缝（夹具画像注入；生产路径缺省由句柄合成器读一次）。
  // 注入的画像结果直接进本次句柄——一次请求一份画像，不另读第二遍。
  const traitsInject = typeof config?.readLaneTraitsFn === "function"
    ? { laneTraits: config.readLaneTraitsFn() }
    : {};
  // 注册表不可用（缺失/旧格式待迁移/格式错误）与车道表的问题是两件事：注册表失败
  // 只记具名原因、车道表照常渲染（表本身健康就不能显示成 lanes_invalid）。
  let registryError = null;
  let registry = null;
  try {
    registry = await readRegistry(registryPath, lanesDoc, traitsInject);
  } catch (e) {
    registryError = String(e?.message ?? e);
  }
  // 本次请求的车道事实句柄：注册表合成成功就用它（唯一合成入口）；失败时用
  // "只按车道表 + 画像 + 私有层个人设定合成"的车道事实句柄（同一合成器，画像/
  // 暂停/车道路径仍在——车道表坏或缺失时画像整块不丢、暂停原话不丢；registryPath
  // 让降级句柄也带上私有层的 ownerRules/lanePolicy，读不出时如实降级）。
  const laneHandle = registry ?? makeLaneFactsHandle(lanesDoc, { ...traitsInject, registryPath });
  const runDir = resolve(options.runDir ?? config?.runDir ?? "runs");
  let registryAgents = {};
  let inventory = { agents: [], issues: [], issuesTruncated: false };
  let ready = { rows: [] };
  if (registryError === null) {
    // 清单是逐条容错的投影面：一条坏条目只产一条 issue（wiring=invalid），不拖垮
    // 整屏；接线条目是否启用只看生效条目（车道默认值不再来自注册表）。名册与暂停
    // 映射都从同一个句柄取。
    inventory = await getRegistryInventoryWithIssues({
      registry,
      runDir,
      readFileFn: (p) => readFile(p, "utf8"),
    });
    // 就绪探测的输入=逐条 normalize 的生效条目（kimiHome 等本机字段在投影白名单
    // 之外）；单条坏条目不进探测面（其 wiring=invalid 由清单 issue 标记）。
    const normalized = [];
    for (const [id, raw] of registry.effectiveEntries()) {
      try { normalized.push(normalizeAgent(id, raw)); } catch { /* invalid —— 无探测行 */ }
    }
    registryAgents = Object.fromEntries(normalized.map((a) => [a.id, a]));
  }
  // 展示用表恒为本次请求那份车道表（注册表失败不影响车道表结构）。
  const viewLanesDoc = lanesDoc;
  // nowMsFn（152 批）：对照表"此刻"的时钟缝；生产缺省 Date.now()。
  const nowMs = (config?.nowMsFn ?? Date.now)();

  // 就绪轴：探测 registry 的有效条目，私有车道也在内（条目无效或未启用=无行）。
  if (registryError === null) {
    const candidates = (inventory.agents ?? [])
      .map((a) => ({ id: a.id, backend: a.backend, model: null }));
    ready = await buildRecommendations(
      candidates, { agents: registryAgents },
      { hasCli: probeCliOnPath, hasKeyEnv: probeKeyEnvSource, hasKimiTokenFile: probeKimiTokenFile },
      { source: "configured", sortReadyFirst: false },
    );
  }

  const view = buildLanesView({
    handle: laneHandle,
    lanesDoc: viewLanesDoc,
    ...(traitsInject.laneTraits !== undefined ? { traitsResult: traitsInject.laneTraits } : {}),
    inventory,
    registryAgents,
    readyRows: ready.rows,
    registryError,
  });

  // 220 批：额度只在显式带 --quota 时读。读取从不抛出，每条车道都拿到闭集形状的
  // 读数（没有数据源、读失败都是读数的一种），所以这一步不改退出码，也不改其余
  // 输出。config.laneQuota 是测试缝（读取器/缓存/用户环境读器的注入）。
  const quota = options.quota
    ? await collectLaneQuota({ lanes: [...view.lanes, ...view.registryLanes], agents: registryAgents }, config?.laneQuota)
    : null;
  const quotaById = quota?.readings ?? null;
  const quotaCacheKeys = quota?.cacheKeys ?? null;
  // 读数缺失时的兜底观测时间：与"此刻"用同一个时钟缝（同一命令一次观察）。
  const quotaObservedAt = quotaById ? new Date(nowMs).toISOString() : null;

  // 派工路线（本批新增）：只在 --quota、车道表可用、且注册表写了路线表（或写坏了）
  // 时算与显示；路线状态文件路径可注入（config.routeStatePath 测试缝——测试绝不碰
  // 真实路径），缺省 = 本检出根下的生产路径。
  const lanePlan = quotaById !== null && view.state === "ok"
    ? await lanePlanOf({
      laneHandle,
      view,
      quotaById,
      quotaCacheKeys,
      quotaObservedAt,
      nowMs,
      lockClock: config?.lockClockFn ?? Date.now,
      routeStatePath: typeof config?.routeStatePath === "string" && config.routeStatePath.length > 0
        ? config.routeStatePath
        : defaultRouteStatePath(),
    })
    : null;

  if (options.json) {
    const payload = quotaById
      ? {
        ...view,
        ...(lanePlan !== null ? { lanePlan } : {}),
        lanes: view.lanes.map((row) => ({ ...row, quota: quotaReadingFor(quotaById, row.id, quotaObservedAt) })),
        registryLanes: view.registryLanes.map((row) => ({ ...row, quota: quotaReadingFor(quotaById, row.id, quotaObservedAt) })),
        registryPath,
      }
      : { ...view, registryPath };
    console.log(JSON.stringify(payload, null, 2));
  } else {
    const width = 120;
    const out = [];
    // 153 批：标题行说一次"只陈列、非推荐"与细节口径（细节只列例外、出处收进
    // --evidence）——表头各注记不再重复这层意思。
    out.push("wao lanes — 车道一屏参考（只读；事实陈列，非推荐；细节只列例外，出处加 --evidence）");
    // 派工路线在最前面（对照表之前）：每个用途一行"用途 → 车道  理由"；没写
    // 路线表时不输出这一块（lanePlan=null）。
    if (lanePlan !== null) {
      out.push("");
      out.push(...routePlanBlock(lanePlan));
    }

    // 0097 §5：开头先打一屏对照表（声明序，不排序），表后列成本档说明、共用
    // 额度与 Owner 规则，再接原有细节。车道表不可用时不渲染（对照无从对照）。
    if (view.state === "ok") {
      out.push("");
      out.push(...renderSummaryTable(view.lanes, nowMs));
      if (view.costTierScale) {
        // 说明串自带"成本档：…"前缀——直接列出，不加第二个标签。
        for (const seg of wrapLines(view.costTierScale, width - 2)) out.push(`  ${seg}`);
      }
      // 153 批：额度池结构化——共用额度块（一池一行，只列两条及以上的池），
      // 在成本档说明之后、Owner 规则之前；没有共用池时整块不写。
      const poolsBlock = sharedQuotaPoolsBlock(view.lanes);
      if (poolsBlock) {
        out.push(`  ${poolsBlock[0]}`);
        for (const line of poolsBlock.slice(1)) out.push(`    ${line}`);
      }
      if (Array.isArray(view.ownerRules)) {
        out.push("  Owner 规则（排在前面的优先）:");
        if (view.ownerRules.length === 0) out.push("    无");
        for (const rule of view.ownerRules) {
          for (const seg of wrapLines(`- ${rule}`, width - 4)) out.push(`    ${seg}`);
        }
      }
      out.push("");
    }
    // 注册表失败独立成行（不伪装成车道表的问题）：缺失/待迁移/格式错误各自如实。
    if (view.registryError) {
      for (const seg of wrapLines(`注册表: 不可用——${view.registryError}`, width - 2)) out.push(`  ${seg}`);
      out.push("  （车道表本身照常渲染；派发/认证会以上述原因拒绝，先修复注册表）");
    }
    for (const [k, v] of Object.entries(view.sourceNotes)) {
      for (const seg of wrapLines(`${k}: ${v}`, width - 2)) out.push(`  ${seg}`);
    }
    // 153 批：出处（sha256 与画像路径）收进 --evidence，默认一屏不印。
    if (options.evidence) {
      out.push(`  lanes.json sha256=${view.lanesSha256 ?? "null"}；画像文件 ${view.traitsPath ?? "(路径未知)"} sha256=${view.traitsSha256 ?? "null"}`);
    }
    // 0087：表头显示一次刻度（各车道的星级都对着它读）。
    if (view.traitsScale) {
      for (const seg of wrapLines(`刻度: ${view.traitsScale}`, width - 2)) out.push(`  ${seg}`);
    }
    if (view.state === "ok" && view.lanes.length === 0) {
      out.push(`  ${view.lanesStateNote}`);
    }
    if (view.state !== "ok") {
      out.push("");
      out.push(`车道表不可用（${view.state === "lanes_invalid" ? "结构非法" : "不可读"}）——不渲染正常车道面：`);
      for (const i of view.issues) out.push(`  - ${i}`);
    } else {
      for (const row of view.lanes) {
        out.push("");
        // 带 --quota 时每条车道都有额度行：读数缺了也兜成 no_source（见 quotaReadingFor）。
        const quotaForRow = options.quota
          ? {
              reading: quotaReadingFor(quotaById, row.id, quotaObservedAt),
              peers: sharedQuotaPeers(row, [...view.lanes, ...view.registryLanes], quotaCacheKeys),
            }
          : null;
        out.push(...renderLane(row, width, view.dimensionLabels, options.evidence, quotaForRow));
      }
      if (view.issues.length > 0) {
        out.push("");
        out.push(`issues（${view.issues.length}）:`);
        for (const i of view.issues) out.push(`  - ${i}`);
      }
      if (view.registryLanes.length > 0) {
        out.push("");
        out.push("本机私有车道（注册表 agents，不在车道表，没有画像）:");
        const allRows = [...view.lanes, ...view.registryLanes];
        for (const row of view.registryLanes) {
          out.push(`  ${row.id} — ${row.backend ?? "?"} · ${row.modelId ?? "?"} · provider ${row.providerID ?? "null"} · effort ${row.effort ?? "null"}`);
          const certValue = row.certification === null
            ? "无匹配记录"
            : `${row.certification}${row.certificationLastHealthyAt ? `（lastHealthy ${row.certificationLastHealthyAt}）` : ""}`;
          out.push(`    认证: ${certValue}；就绪: ${row.readyState ?? "—（无探测行）"}`);
          if (options.quota) {
            out.push(`    额度: ${quotaValue(quotaReadingFor(quotaById, row.id, quotaObservedAt), sharedQuotaPeers(row, allRows, quotaCacheKeys), false)}`);
          }
        }
      }
    }
    // TD-318（三）：每行元素在 join 前转义——程序自身的换行只来自 join，元素
    // 内部（配置来源值）的控制字符一律可见化。--json 不经此路径。
    console.log(out.map(escapeControlChars).join("\n"));
  }
  if (view.state !== "ok" || view.registryError) process.exitCode = 1;
}
