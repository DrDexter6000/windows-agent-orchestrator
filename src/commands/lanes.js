// src/commands/lanes.js
//
// 0064（2026-10-12）：`wao lanes` —— 车道画像只读查询面（Owner 初心四组件的
// "暴露面"落地：接线轴 + Owner 画像 + 认证简表 + 就绪探测一屏，各栏带来源；
// 事实陈列、零排序零推荐——语义判断归 Lead，不变量 4/6）。
// 0065（0045 §1.2 终局）：seatRole 声明列删除（席位角色维退役）。
// 153 批：默认一屏只报例外（接线一致/无注意事项/常态行不占行），
// 审计出处（source/sha256）收进 --evidence；额度池结构化（quotaPool
// ——共用额度一行、成本行带池名）；"只陈列、不推荐"只在标题行说一次。
// 展示面只列硬事实：旧选车道材料（评分/成本档/规则）不在展示里。
// 220 批（TD-408 第一刀）：--quota——读各车道的额度剩余与重置时间（各家怎么读
//   见 src/backends/ 的 *Quota.js；读取与缓存在 application/laneQuota.js）。
// 343 批：派工路线（routePlan）进 `wao lanes --quota` 的顶部。
// 344 批（本批）："先给结论"——缺省（不再需要 --quota）一屏只给：此刻 + 派工路线
//   + 准则 + 一张紧凑的车道额度表 + "详情：wao lanes <车道>"；每条车道的全部细节
//   （四轴/画像硬事实/认证/就绪/细节/额度读数与状态/在路线里的位置）移到
//   `wao lanes <车道>`。派工路线的计算挪进 application/lanePlan.js（computeLanePlan
//   ——命令层与预检 lead_preflight 的 lanePlan 字段共用同一个函数，不另写）。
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
//   - 额度缺省就读（经快照，30 分钟内的读数直接用）；读取从不抛出，每条车道
//     都拿到闭集形状的读数，读失败不改退出码。config.laneQuota 是测试缝
//     （读取器/缓存/用户环境读器的注入）；派工路线与额度状态的计算在
//     application/lanePlan.js（路线状态文件路径经 config.routeStatePath 注入——
//     测试绝不碰真实路径）。
// 私有车道（注册表 agents 里的自包含条目）在额度表里照常一行，详情视图同查。

import { resolve } from "node:path";
import { readFile } from "node:fs/promises";
import { readRegistry, normalizeAgent, makeLaneFactsHandle } from "../registry.js";

import { getRegistryInventoryWithIssues } from "../application/registryInventory.js";
import { laneEnableHint, laneDispatchHold } from "../dispatchResolution.js";
import { buildRecommendations, displayWidth, wrapDisplay as wrapLines } from "../application/onboarding.js";
import { buildLanesView, peakNowAt, beijingNowLabel } from "../application/lanesView.js";
import { collectLaneQuota } from "../application/laneQuota.js";
import { computeLanePlan, quotaReadingFor } from "../application/lanePlan.js";
import { consultSeatRules, CONSULT_ROUTE_PURPOSES } from "../application/routeCheck.js";
import { tightWordOf } from "../application/quotaState.js";
import { defaultRouteStatePath } from "../application/routeState.js";
import { QUOTA_BRAND_LABELS } from "../application/quotaBoard.js";
import { quotaBrandFor } from "../backends/factory.js";
// 本次请求的车道表（一次调用读一次；不再有配对判定）。
import { lanesDocForCall } from "./shared.js";
import { probeCliOnPath, probeKeyEnvSource, probeKimiTokenFile } from "./onboarding.js";
// TD-318（三）：车道表/画像/registry/台账值是磁盘上的不可信文本——join 前逐行
// 转义，值里的换行不能再伪造一行（core 顶层叶子，commands 下向 import）。
import { escapeControlChars } from "../safeText.js";

// quotaReadingFor 随派工路线挪进 application/lanePlan.js；这里按原导出面 re-export
// （既有消费方不用改导入）。
export { quotaReadingFor };

// ── 用途的中文名（344 批；只在显示层——JSON 与 lanePlan 仍用 id）──────────────
const PURPOSE_LABELS = Object.freeze({
  "plan-review": "方案会审",
  "worker": "写代码",
  "frontend-design": "前端与设计",
  "image": "生图",
  "delivery-review": "交付审查",
});
const purposeLabel = (name) => (PURPOSE_LABELS[name] ? `${PURPOSE_LABELS[name]} ${name}` : name);

function parseOptions(args) {
  const options = { laneId: null, json: false, evidence: false, registry: undefined, runDir: undefined };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--json") options.json = true;
    else if (a === "--evidence") options.evidence = true;
    else if (a === "--quota") { /* 344 批：缺省就读额度；旗标照收（旧脚本兼容），不再有开关效果 */ }
    else if (a === "--registry") options.registry = args[++i];
    else if (a === "--run-dir") options.runDir = args[++i];
    else if (a.startsWith("-")) throw new Error(`wao lanes: unknown option "${a}"（支持：wao lanes [<车道>] [--json] [--evidence] [--quota] [--registry FILE] [--run-dir DIR]）`);
    else if (options.laneId === null) options.laneId = a;
    else throw new Error(`wao lanes: 一次只查一条车道（又给了 "${a}"）`);
  }
  return options;
}

/** 高峰列的一格（344 续修二：看整行）——合并行里任何一条声明了高峰就按声明显示；
 *  声明不一致取离此刻最近的那个边界。三档：在高峰"至 HH:MM"、今天还有一段没开始
 *  "HH:MM 起"、其余（跨天边界、peak 不合法、整行没声明）"—"。边界都是 peakNowAt
 *  给出的北京时间（untilLocal 同天不带星期、跨天带星期）。 */
function peakCellOf(members, nowMs) {
  let best = null;
  for (const row of members) {
    if (!row.traits || row.traits.peak === undefined) continue;
    const now = peakNowAt(row.traits.peak, nowMs);
    if (now == null) continue;
    const at = Date.parse(now.until);
    const score = Number.isFinite(at) ? Math.abs(at - nowMs) : Number.MAX_SAFE_INTEGER;
    if (best === null || score < best.score) best = { now, score };
  }
  if (best === null) return "—";
  if (best.now.state === "peak") return `至 ${best.now.untilLocal}`;
  return /^\d{2}:\d{2}$/.test(best.now.untilLocal) ? `${best.now.untilLocal} 起` : "—";
}

/** 显示宽感知的右补空格（中文字符占 2 列，用 displayWidth 对齐）。 */
function padDisplayEnd(text, width) {
  const w = displayWidth(text);
  return w >= width ? text : text + " ".repeat(width - w);
}

// ── 额度读数的文本写法（220 批起；详情视图沿用）──────────────────────────────

/** 月窗口：一个自然月，28–31 天。 */
const isMonthWindow = (mins) => mins >= 40320 && mins <= 44640;

// 窗口长度说人话：300 分钟="5 小时"，10080="每周"，月窗口="每月"，
// 其它写分钟数，未知如实写未知。
function windowLengthText(mins) {
  if (mins === null) return "窗口长度未知";
  if (mins === 300) return "5 小时";
  if (mins === 10080) return "每周";
  if (isMonthWindow(mins)) return "每月";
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
  if (reading.status === "read_failed") {
    // snapshot_miss（借读路径）：快照里没有新鲜读数——没发生过真读，不写成"读取失败"。
    if (reading.reasonCode === "snapshot_miss") return `快照无新鲜读数${shared}`;
    return `读取失败（${reading.reasonCode}）${shared}`;
  }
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

// ── 344 批：缺省一屏──────────────────────────────────────────────────────────

/** 头一行：北京时间与 UTC（同一时钟读数），加额度读数里最早的 observedAt（UTC
 *  HH:MM——额度都是 UTC 口径的读数）。没有一条 ok 读数就不写"额度读于"。 */
function headerLine(nowMs, quotaById) {
  const utc = new Date(nowMs);
  let line = `wao lanes — 此刻 北京 ${beijingNowLabel(nowMs)}（UTC ${pad2(utc.getUTCHours())}:${pad2(utc.getUTCMinutes())}）`;
  const observed = [];
  for (const reading of quotaById?.values() ?? []) {
    if (reading?.status !== "ok") continue;
    const ms = Date.parse(reading.observedAt);
    if (Number.isFinite(ms)) observed.push(ms);
  }
  if (observed.length > 0) {
    const at = new Date(Math.min(...observed));
    // 344 续修二：读数时刻明标时区（额度读数是 UTC 口径）——与"此刻"段的标注一致。
    line += `；额度读于 UTC ${pad2(at.getUTCHours())}:${pad2(at.getUTCMinutes())}`;
  }
  return line;
}

/** 会审两用途：一屏行在首选之后列多席候选（按 routePlan 的轮换候选序，
 *  资格判据与会审席位核对共用 consultSeatRules——fallback 借来的别用途车道、
 *  被暂停的席位不列；紧张席位标"紧张，剩 X%"，escalate 里的席位标"加码，疑难时
 *  用"（两样都有合一个括号）——会审席位用加码车道本来就不要理由。） */
const MULTI_SEAT_PURPOSES = new Set(CONSULT_ROUTE_PURPOSES);

/** 派工路线块的文本（每个用途一行；理由与"多席依次"/"加码（要理由）"同一行）。
 *  车道列只写选中的车道；"同组备用 …"（取 routePlan 算出的实际采纳格
 *  adoptedCells——fallback 借来的格也照实列）放理由段的开头（不撑宽车道列）。
 *  行太长时按本屏的显示宽折行（续行同样缩进两格），不把一屏撑出终端宽度。 */
function routePlanBlock(lanePlan, routesResult, width = 120, holdOf = null, quotaStates = {}) {
  const names = Object.keys(lanePlan.purposes);
  if (names.length === 0) {
    // 整表降级（或表里没有任何合法用途）：一行说明 + issues。
    return [
      lanePlan.issues.length > 0 ? "派工路线（路线表有问题，只陈列不计算）:" : "派工路线（路线表没有可算的用途）:",
      ...lanePlan.issues.map((issue) => `  - ${issue}`),
    ];
  }
  const rows = names.map((name) => {
    const plan = lanePlan.purposes[name];
    // 同组备用直接取已算出的实际采纳格（不再按首选车道反查本用途 order）。
    const adoptedCell = Array.isArray(lanePlan.adoptedCells?.[name]) ? lanePlan.adoptedCells[name] : [];
    const peers = plan.pick != null && adoptedCell.length > 1 && adoptedCell.includes(plan.pick)
      ? adoptedCell.filter((id) => id !== plan.pick)
      : null;
    const pickText = `→ ${plan.pick ?? "（无可用车道）"}`;
    const parts = [];
    if (peers) parts.push(`同组备用 ${peers.join("、")}`);
    if (MULTI_SEAT_PURPOSES.has(name)) {
      // 取 candidates（已含首选时不重复首选；防御性补上缺席的 pick），再按会审
      // 核对同一判据过滤：只留"实际采纳链上的唯一格成员（含进了候选的富余加码
      // 单格）∪ 本用途 escalate"里且没被暂停的席位（与 checkConsultSeats 同一份
      // consultSeatRules——fallback 借来的车道也在允许集里，一屏首选照派不会被拒）。
      const chain = Array.isArray(lanePlan.adoptedChains?.[name]) && lanePlan.adoptedChains[name].length > 0
        ? lanePlan.adoptedChains[name]
        : [name];
      const chainCells = Array.isArray(lanePlan.adoptedChainCells?.[name])
        ? lanePlan.adoptedChainCells[name]
        : null;
      const seatRules = consultSeatRules({
        purpose: name,
        routes: routesResult?.routes ?? null,
        chain,
        ...(chainCells !== null ? { chainCells } : {}),
      });
      const seats = [...plan.candidates];
      if (plan.pick != null && !seats.includes(plan.pick)) seats.unshift(plan.pick);
      const eligible = [];
      for (const seat of seats) {
        const eligibility = seatRules.check(seat, holdOf);
        if (!eligibility.accepted) continue;
        const marks = [];
        if (quotaStates[seat]?.state === "tight") marks.push(tightWordOf(quotaStates[seat]));
        if (eligibility.requiresWhy) marks.push("加码，疑难时用");
        eligible.push(marks.length > 0 ? `${seat}（${marks.join("，")}）` : seat);
      }
      if (eligible.length > 0) parts.push(`多席依次：${eligible.join("、")}`);
    }
    parts.push(plan.reason);
    if (plan.escalate.length > 0) {
      const escalateLabel = MULTI_SEAT_PURPOSES.has(name) ? "加码（疑难时用）" : "加码（要理由）";
      const pickIsSurplusEscalate = !MULTI_SEAT_PURPOSES.has(name)
        && plan.pick != null
        && plan.escalateSurplus.includes(plan.pick);
      const escalateText = plan.escalate.map((id) => (
        pickIsSurplusEscalate && id === plan.pick ? `${id}（此刻富余，已进候选）` : id
      )).join("、");
      parts.push(`${escalateLabel}：${escalateText}`);
    }
    return { label: purposeLabel(name), pickText, reason: parts.join("；") };
  });
  const labelWidth = Math.max(...rows.map((r) => displayWidth(r.label)));
  const pickWidth = Math.max(...rows.map((r) => displayWidth(r.pickText)));
  const lines = ["派工路线（照它派；偏离写理由）"];
  for (const r of rows) {
    const full = `${padDisplayEnd(r.label, labelWidth)}  ${padDisplayEnd(r.pickText, pickWidth)}  ${r.reason}`;
    for (const seg of wrapLines(full, width - 2)) lines.push(`  ${seg}`);
  }
  return lines;
}

/** 主额度项：没有名字的那项；都有名字取第一项。 */
function mainLimitOf(reading) {
  const limits = Array.isArray(reading?.limits) ? reading.limits : [];
  return limits.find((limit) => limit?.limitName === null) ?? limits[0] ?? null;
}

/** 主额度项的窗口，短的在前、长度未知的在最后——与看板 windowsOf 同一选择与排序。 */
function mainWindowsOf(reading) {
  return [...(mainLimitOf(reading)?.windows ?? [])]
    .sort((a, b) => (a.windowMins ?? Number.MAX_SAFE_INTEGER) - (b.windowMins ?? Number.MAX_SAFE_INTEGER));
}

/** 余额的展示写法（额度表列；¥/$ 有符号，其余币种写代码，两位小数）。 */
function moneyCell(balance) {
  const symbol = balance.currency === "CNY" ? "¥" : balance.currency === "USD" ? "$" : `${balance.currency} `;
  return `${symbol}${balance.total.toFixed(2)}`;
}

/** 距重置的时长说人话（344 批续修）：不到 1 小时"N 分钟后重置"、不到 1 天
 *  "N 小时后重置"、1 天以上"N.N 天后重置"；分钟与小时向上取整、天保留一位
 *  小数——永远不出现"0 分钟/0 小时/0 天"。 */
function resetDurationText(msLeft) {
  if (msLeft < 3_600_000) return `${Math.max(1, Math.ceil(msLeft / 60_000))} 分钟后重置`;
  if (msLeft < 86_400_000) return `${Math.max(1, Math.round(msLeft / 3_600_000))} 小时后重置`;
  return `${Math.round((msLeft / 86_400_000) * 10) / 10} 天后重置`;
}

/** "已用"列的一格：每个窗口的已用百分比（短的在前；列头只说 5 小时与每周，月窗口自己标"每月"）+ 最长重置窗口的重置时间，或
 *  余额，或"滚动恢复"；读不到/没有数据写 —。重置时间取最长的那条带重置时刻的
 *  窗口（通常是每周）；紧张由别的窗口判出时，写那条的并标明是哪档。时刻
 *  已过的读数不注（马上会被重读替换）。 */
function usedCellOf(reading, quotaState, nowMs) {
  if (reading.status !== "ok") return "—";
  const windows = mainWindowsOf(reading);
  if (windows.length > 0) {
    let text = windows.map((w) => `${isMonthWindow(w.windowMins) ? "每月 " : ""}${w.usedPercent}%`).join(" / ");
    const longest = windows
      .filter((w) => Number.isFinite(w.resetsAt))
      .reduce((best, w) => (best === null || (w.windowMins ?? -1) > (best.windowMins ?? -1) ? w : best), null);
    // windowIndex 是没排序的原列表的下标
    const judged = quotaState?.state === "tight" ? mainLimitOf(reading)?.windows?.[quotaState.windowIndex] : null;
    const otherTight = judged != null && judged !== longest && Number.isFinite(judged.resetsAt);
    const resetWin = otherTight ? judged : longest;
    if (resetWin !== null && resetWin.resetsAt * 1000 > nowMs) {
      text += ` · ${otherTight ? `${windowLengthText(judged.windowMins)}档 ` : ""}${resetDurationText(resetWin.resetsAt * 1000 - nowMs)}`;
    } else if (quotaState?.rolling === true) {
      text += "（滚动恢复）";
    }
    return text;
  }
  if (Array.isArray(reading.balances) && reading.balances.length > 0) {
    return reading.balances.map(moneyCell).join("、");
  }
  return "—";
}

/** "额度池"列的一格：品牌显示名（quotaBoard.QUOTA_BRAND_LABELS，唯一一处）；
 *  只有用余额判定的读数（没有窗口、有余额）加" 余额"后缀——"DeepSeek 余额"这类。
 *  认不出的品牌原样显示，没有品牌写 —。 */
function brandCell(brand, reading) {
  const label = typeof brand === "string" && brand.length > 0 ? QUOTA_BRAND_LABELS[brand] ?? brand : "—";
  if (label === "—") return "—";
  const balanceOnly = reading.status === "ok"
    && Array.isArray(reading.limits) && reading.limits.every((limit) => !Array.isArray(limit?.windows) || limit.windows.length === 0)
    && Array.isArray(reading.balances) && reading.balances.length > 0;
  return balanceOnly ? `${label} 余额` : label;
}

/** "状态"列的一词事实（闭集：暂停/紧张/用尽/富余/读不到/未接线；没有就空）。
 *  同行车道共用一份额度 → 额度状态同词；暂停按车道看（整组都暂停才标——组内
 *  个别车道的暂停在详情视图里逐条可见）。文本写字，不用颜色。 */
function statusCellOf(members, quotaStates, reading) {
  if (members.length > 0 && members.every((row) => row.dispatchHold != null)) return "暂停";
  const state = quotaStates[members[0]?.id]?.state;
  if (state === "exhausted") return "用尽";
  if (state === "tight") return "紧张";
  if (state === "surplus") return "富余";
  if (reading.status === "read_failed") return "读不到";
  return "";
}

/** 车道额度表：每条启用的车道一行（注册表私有车道在内）；共用同一份额度（同一
 *  缓存键）的合并成一行，车道名用"、"连起来。未启用的车道不进表，末尾一行
 *  "另有 N 条未启用"（条目无效的也算——它的生效条目用不了）。 */
function quotaTableBlock({ view, quotaById, quotaObservedAt, quotaCacheKeys, quotaStates, registryAgents, nowMs }) {
  const rows = [...view.lanes, ...view.registryLanes];
  const enabled = rows.filter((row) => row.wiring === "wired");
  const disabledCount = rows.length - enabled.length;
  const byKey = new Map(); // 组键（缓存键；无键车道各自一组）→ members（声明序）
  for (const row of enabled) {
    const key = typeof quotaCacheKeys?.get(row.id) === "string" ? quotaCacheKeys.get(row.id) : `lane:${row.id}`;
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push(row);
  }
  const cells = [...byKey.values()].map((members) => {
    const reading = quotaReadingFor(quotaById, members[0].id, quotaObservedAt);
    return [
      // 344 续修二：部分暂停标进车道名（X（停））；整组都暂停才在状态列写"暂停"。
      members.map((row) => (row.dispatchHold != null ? `${row.id}（停）` : row.id)).join("、"),
      brandCell(quotaBrandFor(registryAgents?.[members[0].id]), reading),
      usedCellOf(reading, quotaStates[members[0].id], nowMs),
      peakCellOf(members, nowMs),
      statusCellOf(members, quotaStates, reading),
    ];
  });
  const header = ["车道", "额度池", "已用（5小时 / 每周）或余额", "高峰", "状态"];
  const widths = header.map((h, i) => Math.max(displayWidth(h), ...cells.map((row) => displayWidth(row[i]))));
  const fmt = (row) => "  " + row.map((c, i) => padDisplayEnd(c, widths[i])).join("  ").trimEnd();
  return [
    fmt(header),
    ...cells.map(fmt),
    ...(disabledCount > 0 ? [`另有 ${disabledCount} 条未启用`] : []),
  ];
}

/** 一条车道在路线里的位置（详情视图的"路线:"行；不在任何用途里=null）。位置闭
 *  集：首选（pick）/候选 N（candidates，候选去重后的序）/可加用（escalate）/跳过
 *  （skipped，含紧张）/在路线里（在路线表原格、但被族系去重或同格代表挤出候选
 *  名单的车道——按解析结果如实给"在路线里"，不猜位次）。 */
function routeParticipationOf(laneId, lanePlan, routesResult) {
  if (!lanePlan) return null;
  const parts = [];
  for (const name of Object.keys(lanePlan.purposes)) {
    const plan = lanePlan.purposes[name];
    const label = purposeLabel(name);
    if (plan.pick === laneId) { parts.push(`${label}（首选）`); continue; }
    const idx = plan.candidates.indexOf(laneId);
    if (idx > 0) { parts.push(`${label}（候选 ${idx + 1}）`); continue; }
    if (plan.escalate.includes(laneId)) { parts.push(`${label}（可加用）`); continue; }
    if (plan.skipped.some((s) => s.lane === laneId)) { parts.push(`${label}（跳过）`); continue; }
    const route = routesResult?.routes?.purposes?.[name];
    if (route && Array.isArray(route.order) && route.order.some((cell) => (Array.isArray(cell) ? cell : [cell]).includes(laneId))) {
      parts.push(`${label}（在路线里）`);
    }
  }
  return parts.length > 0 ? parts.join("、") : null;
}

// ── 详情视图的车道块（153 批起的"只列例外"行面，344 批起归 wao lanes <车道>）──
// 153 批：细节只列例外（常态不占行）；evidence/source/sha256 是审计出处，
// 收进 --evidence。行序与各行内容不变，只少掉"人人一样"的行。
// 220 批：quota = { reading, peers }——额度行放在车道块末尾。
function renderLane(row, width, evidence, quota = null) {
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

// 注册表不可用行的括号提示：缺失（ENOENT——含首次安装尚未生成 config/agents.json
// 的正常初态）时点名 onboarding 的可行动出口；其余失败保持原"先修复"提示。
function registryUnavailableTail(registryError) {
  return /ENOENT/.test(String(registryError))
    ? "（车道表本身照常渲染；派发/认证会以上述原因拒绝。首次安装尚未生成 config/agents.json 属正常初态，可先运行 npm run cli -- wao onboarding --agent <id> --apply 启用一条车道）"
    : "（车道表本身照常渲染；派发/认证会以上述原因拒绝，先修复注册表）";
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
  // 让降级句柄也带上私有层的 lanePolicy，读不出时如实降级）。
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
  // nowMsFn（152 批）："此刻"的时钟缝；生产缺省 Date.now()。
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

  const allRows = [...view.lanes, ...view.registryLanes];

  // 位置参数给了一条车道 id：先认 id（不认识报错并列出可用 id，退出码非 0），
  // 再读它的额度与路线——查不到的车道不读取。
  const detailRow = options.laneId === null ? null : allRows.find((row) => row.id === options.laneId) ?? null;
  if (options.laneId !== null && detailRow === null) {
    throw new Error(`wao lanes: 不认识的车道 "${options.laneId}"（可用：${allRows.map((row) => row.id).join("、") || "（车道表不可用）"}）`);
  }

  // 344 批：额度缺省就读（不再需要 --quota）。读取从不抛出，每条车道都拿到
  // 闭集形状的读数（没有数据源、读失败都是读数的一种），所以这一步不改退出码，
  // 也不改其余输出。config.laneQuota 是测试缝（读取器/缓存/用户环境读器的注入）。
  const quota = await collectLaneQuota({ lanes: allRows, agents: registryAgents }, config?.laneQuota);
  const quotaById = quota?.readings ?? null;
  const quotaCacheKeys = quota?.cacheKeys ?? null;
  // 读数缺失时的兜底观测时间：与"此刻"用同一个时钟缝（同一命令一次观察）。
  const quotaObservedAt = quotaById ? new Date(nowMs).toISOString() : null;

  // 路线表解析只读一次：算路线、详情页的路线位置、一屏路线块共用同一份
  // （不再为展示面另调一次 handle.routes()）。
  let routesResult;
  try {
    routesResult = typeof laneHandle?.routes === "function"
      ? laneHandle.routes()
      : { routes: null, issues: [], meta: { issues: [], invalidPurposes: [] } };
  } catch {
    routesResult = { routes: null, issues: [], meta: { issues: [], invalidPurposes: [] } };
  }
  if (routesResult === null || typeof routesResult !== "object") {
    routesResult = { routes: null, issues: [], meta: { issues: [], invalidPurposes: [] } };
  }

  // 派工路线与额度状态（344 批起缺省算）：车道表可用时经 application/lanePlan.js
  // 的 computeLanePlan（命令层与预检共用这一个函数）。路线状态文件路径可注入
  // （config.routeStatePath 测试缝——测试绝不碰真实路径），缺省 = 本检出根下的
  // 生产路径。
  const lanePlan = view.state === "ok"
    ? await computeLanePlan({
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
      // 一屏显示也要实际采纳格/采纳链（"同组备用"与"多席依次"的允许集与核对
      // 同一判据）；内部派生字段在 --json 出口剥掉——公共 lanePlan 形状不变。
      includeAdoptedCells: true,
      routesResult,
    })
    : { plan: null, quotaStates: {} };
  const lanePlanView = lanePlan?.plan ?? null;
  const quotaStates = lanePlan?.quotaStates ?? {};

  if (options.json) {
    if (detailRow !== null) {
      // --json + 车道 id：这一条车道的对象（行 + 额度读数 + 额度状态）。
      const payload = {
        ...detailRow,
        quota: quotaReadingFor(quotaById, detailRow.id, quotaObservedAt),
        ...(quotaStates[detailRow.id] !== undefined
          ? { quotaState: { state: quotaStates[detailRow.id].state, reason: quotaStates[detailRow.id].reason } }
          : {}),
      };
      console.log(JSON.stringify(payload, null, 2));
    } else {
      // 缺省 --json：保留 --quota 时代的全部字段（行加 quota、顶层加 lanePlan），
      // 供已有消费方使用；文本版式的变化不影响 JSON。
      const payload = quotaById
        ? {
          ...view,
          ...(lanePlanView !== null
            ? { lanePlan: { purposes: lanePlanView.purposes, notes: lanePlanView.notes, issues: lanePlanView.issues } }
            : {}),
          lanes: view.lanes.map((row) => ({ ...row, quota: quotaReadingFor(quotaById, row.id, quotaObservedAt) })),
          registryLanes: view.registryLanes.map((row) => ({ ...row, quota: quotaReadingFor(quotaById, row.id, quotaObservedAt) })),
          registryPath,
        }
        : { ...view, registryPath };
      console.log(JSON.stringify(payload, null, 2));
    }
  } else if (detailRow !== null) {
    // ── wao lanes <车道>：这一条车道的全部细节 ──
    const width = 120;
    const out = [];
    out.push(`wao lanes ${detailRow.id} — 车道详情（只读；事实陈列，非推荐；出处加 --evidence）`);
    // 注册表失败独立成行（不伪装成车道表的问题）。
    if (view.registryError) {
      for (const seg of wrapLines(`注册表: 不可用——${view.registryError}`, width - 2)) out.push(`  ${seg}`);
      out.push(`  ${registryUnavailableTail(view.registryError)}`);
    }
    const isPrivate = !view.lanes.some((row) => row.id === detailRow.id);
    if (isPrivate) {
      // 私有车道：没有画像，就是原来"本机私有车道"节的那几行 + 额度。
      out.push(`  ${detailRow.id} — ${detailRow.backend ?? "?"} · ${detailRow.modelId ?? "?"} · provider ${detailRow.providerID ?? "null"} · effort ${detailRow.effort ?? "null"}`);
      const certValue = detailRow.certification === null
        ? "无匹配记录"
        : `${detailRow.certification}${detailRow.certificationLastHealthyAt ? `（lastHealthy ${detailRow.certificationLastHealthyAt}）` : ""}`;
      out.push(`    认证: ${certValue}；就绪: ${detailRow.readyState ?? "—（无探测行）"}`);
      out.push(`    额度: ${quotaValue(quotaReadingFor(quotaById, detailRow.id, quotaObservedAt), sharedQuotaPeers(detailRow, allRows, quotaCacheKeys), false)}`);
    } else {
      out.push(...renderLane(
        detailRow,
        width,
        options.evidence,
        { reading: quotaReadingFor(quotaById, detailRow.id, quotaObservedAt), peers: sharedQuotaPeers(detailRow, allRows, quotaCacheKeys) },
      ));
    }
    // 额度状态（quotaState 的 reason；额度状态随派工路线 machinery 算——路线表
    // 没写/整表降级时不备状态，这行就缺席，额度行本身照旧）。
    if (quotaStates[detailRow.id] !== undefined) {
      out.push(`  额度状态: ${quotaStates[detailRow.id].reason}`);
    }
    // 它出现在哪些用途的路线里、处于什么位置（首选/候选/可加用/跳过/在路线里）。
    const participation = routeParticipationOf(detailRow.id, lanePlanView, routesResult);
    if (participation !== null) out.push(`  路线: ${participation}`);
    // 344 批起缺省一屏不再带的表头口径收在这里（不丢事实）：sourceNotes。
    for (const [k, v] of Object.entries(view.sourceNotes)) {
      for (const seg of wrapLines(`${k}: ${v}`, width - 2)) out.push(`  ${seg}`);
    }
    if (options.evidence) {
      out.push(`lanes.json sha256=${view.lanesSha256 ?? "null"}；画像文件 ${view.traitsPath ?? "(路径未知)"} sha256=${view.traitsSha256 ?? "null"}`);
    }
    if (view.issues.length > 0) {
      out.push("");
      out.push(`issues（${view.issues.length}）:`);
      for (const i of view.issues) out.push(`  - ${i}`);
    }
    console.log(out.map(escapeControlChars).join("\n"));
  } else {
    // ── 缺省一屏：此刻 + 派工路线 + 准则 + 车道额度表 + 详情行 ──
    const width = 120;
    const out = [];
    out.push(headerLine(nowMs, quotaById));
    // 派工路线（343 批的面貌、344 批的版式）：每个用途一行（过长按显示宽折行）；
    // 没写路线表时（plan=null；仅限注册表读出成功且无 routes）在原位置打一行说明。"（同组备用 …）"用实际采纳格
    // （adoptedCells）；会审两用途在首选后列"多席依次"（candidates）；加码车道
    // 会审两用途标"加码（疑难时用）"、其余标"加码（要理由）"（worker 类首选正是
    // 富余加码车道时给它注明"此刻富余，已进候选"）。
    if (lanePlanView !== null) {
      out.push("");
      const holdOf = (laneId) => {
        try { return laneDispatchHold(laneHandle, laneId); } catch { return null; }
      };
      out.push(...routePlanBlock(lanePlanView, routesResult, width, holdOf, quotaStates));
      if (Object.keys(lanePlanView.purposes).length > 0) {
        // Owner 写给 Lead 的准则与路线表的解析提示（比如去掉了不认识的车道）。
        if (Array.isArray(lanePlanView.notes) && lanePlanView.notes.length > 0) {
          out.push("");
          out.push("准则");
          for (const note of lanePlanView.notes) out.push(`  - ${note}`);
        }
        if (Array.isArray(lanePlanView.issues) && lanePlanView.issues.length > 0) {
          out.push("");
          out.push("路线表提示");
          for (const issue of lanePlanView.issues) out.push(`  - ${issue}`);
        }
      }
    } else if (view.state === "ok" && registryError === null && !view.registryError
      && routesResult.routes === null && (routesResult.issues?.length ?? 0) === 0) {
      out.push("");
      out.push("没写路线（routes），按用途给出的派工路线不会出现、派发也不核对路线；写法见 docs/usage/lanes.md「Owner 的个人设定」。");
    }
    // 车道额度表（车道表可用时）。
    if (view.state === "ok") {
      out.push("");
      out.push(...quotaTableBlock({ view, quotaById, quotaObservedAt, quotaCacheKeys, quotaStates, registryAgents, nowMs }));
    }
    // 注册表失败独立成行（不伪装成车道表的问题）：缺失/待迁移/格式错误各自如实。
    if (view.registryError) {
      out.push("");
      for (const seg of wrapLines(`注册表: 不可用——${view.registryError}`, width - 2)) out.push(`  ${seg}`);
      out.push(`  ${registryUnavailableTail(view.registryError)}`);
    }
    // 153 批：出处（sha256 与画像路径）收进 --evidence，缺省一屏不印。
    if (options.evidence) {
      out.push(`  lanes.json sha256=${view.lanesSha256 ?? "null"}；画像文件 ${view.traitsPath ?? "(路径未知)"} sha256=${view.traitsSha256 ?? "null"}`);
    }
    if (view.state !== "ok") {
      out.push("");
      out.push(`车道表不可用（${view.state === "lanes_invalid" ? "结构非法" : "不可读"}）——不渲染正常车道面：`);
      for (const i of view.issues) out.push(`  - ${i}`);
    } else {
      // 例外如实带过来：画像/车道表/清单的 issue 在缺省一屏照样列出（行数以
      // 实际为准）。
      if (view.issues.length > 0) {
        out.push("");
        out.push(`issues（${view.issues.length}）:`);
        for (const i of view.issues) out.push(`  - ${i}`);
      }
      if (view.lanes.length === 0) {
        out.push(`  ${view.lanesStateNote}`);
      }
    }
    out.push("");
    out.push("详情：wao lanes <车道>");
    // TD-318（三）：每行元素在 join 前转义——程序自身的换行只来自 join，元素
    // 内部（配置来源值）的控制字符一律可见化。--json 不经此路径。
    console.log(out.map(escapeControlChars).join("\n"));
  }
  if (view.state !== "ok" || view.registryError) process.exitCode = 1;
}
