// src/application/quotaState.js
//
// 额度状态（本批新增）：一份额度读数（quotaRead.js 闭集形状）+ quota 规则 + 此刻
// + 这份额度上一次的紧张标记 → 一个闭集状态、一行中文依据、给 Lead 看的短语，
// 以及新的紧张标记（只对滚动恢复类有意义）。
//
// 纯函数：不读文件、不读时钟（此刻由参数给）、不出现任何后端身份。调用方
// （wao lanes 的派工路线、看板的订阅面）各自传入读数与规则——规则的缺省值
// （Owner 定的通用公式缺省）只定义在这里这一份，注册表 routes.quota 里写了的
// 合法字段逐个覆盖，没写的字段落回缺省。
//
// 状态闭集：
//   surplus / normal / tight / exhausted / unknown / untracked
//   - untracked：该车道没有额度来源（no_source）——当正常用，不算"数据不完整"；
//   - unknown：读失败（read_failed），或窗口在场但剩余百分比不是数（数据坏）；
//   - exhausted：任一窗口已用 ≥100%，或余额低于停用线（美元按 usdToCny 折成
//     人民币与 CNY 停用线比；其余币种不判）；
//   - 订阅类（窗口带重置时刻）：只在同时有重置时刻和窗口长度的窗口里取最长的
//     一个（长度未知的不参与；5 小时这类短窗口只在用尽时算），比值 = 剩余% ÷
//     (100 ÷ 窗口天数 × 离重置天数)；富余 = 照平均速度用到重置还会多出至少一天
//     的量，即 剩余% − (100 ÷ 窗口天数 × 离重置天数) ≥ 100 ÷ 窗口天数；紧张 =
//     剩余 < watchBelowPct 且比值 < 1；离重置已到或已过不判富余，按正常（理由
//     "已过重置时刻，等重读"——读数马上会被重读替换）；其余正常。
//   - 滚动恢复类（窗口没有重置时刻、带 nextRegen）：不需要窗口长度（windowMins
//     为 null 照样按剩余百分比判）；剩余 ≤ tightAtPct 紧张、≥ clearAtPct 解除、
//     介于两者沿用上一次的紧张标记（没有上一次算正常）；剩余 > surplusAbovePct
//     富余。
//   - 其余（窗口既没有重置时刻也没有恢复信息）：剩余 < 一天的量（100 ÷ 窗口天数）
//     算紧张，不判富余；只有余额的读数没用尽就算正常。
//   - usedPercent 不是有限数的窗口不参与判定；没有可判的窗口就按 unknown；理由
//     与 brief 里不出现 NaN 或 ∞。
// brief 用判定时用的同一个窗口；返回值另带 `window`（该窗口的 {windowMins, resetsAt}，
// 没有就是 null）——看板投影订阅窗口时用它标 `behind`（只对订阅类的重置窗口标）。

/** 状态闭集（注册表/路线计算/看板页面共用同一份词表）。 */
export const QUOTA_STATE_VALUES = Object.freeze([
  "surplus", "normal", "tight", "exhausted", "unknown", "untracked",
]);

/** 通用公式的缺省值（Owner 定；注册表 routes.quota 的合法字段逐个覆盖它们）。 */
export const DEFAULT_QUOTA_RULES = Object.freeze({
  watchBelowPct: 42.9,
  tightAtPct: 20,
  clearAtPct: 40,
  surplusAbovePct: 80,
  balanceStopBelow: Object.freeze({ CNY: 10 }),
  usdToCny: 6.8,
});

const DAY_MS = 86_400_000;
const isPlainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const finiteOf = (value) => (Number.isFinite(value) ? value : null);

/** 配置 → 生效规则：合法字段覆盖缺省，缺的/坏的字段落回缺省（形状校验归注册表，这里只兜底）。 */
function rulesOf(config) {
  const raw = isPlainObject(config) ? config : {};
  const regen = isPlainObject(raw.regen) ? raw.regen : {};
  const stopBelow = isPlainObject(raw.balanceStopBelow) ? raw.balanceStopBelow : {};
  return {
    watchBelowPct: finiteOf(raw.watchBelowPct) ?? DEFAULT_QUOTA_RULES.watchBelowPct,
    tightAtPct: finiteOf(regen.tightAtPct) ?? DEFAULT_QUOTA_RULES.tightAtPct,
    clearAtPct: finiteOf(regen.clearAtPct) ?? DEFAULT_QUOTA_RULES.clearAtPct,
    surplusAbovePct: finiteOf(regen.surplusAbovePct) ?? DEFAULT_QUOTA_RULES.surplusAbovePct,
    // 按币种并进缺省：只写了美元那条，人民币仍按缺省判（整块覆盖会把人民币放掉）。
    balanceStopBelow: { ...DEFAULT_QUOTA_RULES.balanceStopBelow, ...stopBelow },
    usdToCny: finiteOf(raw.usdToCny) ?? DEFAULT_QUOTA_RULES.usdToCny,
  };
}

const clampLeft = (usedPercent) => Math.min(100, Math.max(0, 100 - usedPercent));

/** 数字的展示写法：最多两位小数，去掉尾零（42.9 → "42.9"，30 → "30"）。 */
const trimNum = (value) => String(Number(value.toFixed(2)));

/** 余额的展示写法：¥ / $ 两个有名字的符号，其余币种写代码。 */
const moneyWord = (balance) => {
  const symbol = balance.currency === "CNY" ? "¥" : balance.currency === "USD" ? "$" : `${balance.currency} `;
  return `${symbol}${trimNum(balance.total)}`;
};

/** 主额度项（没有名字的那项；都有名字取第一项）的窗口——与看板 windowsOf 同一选择。 */
function mainWindowsOf(reading) {
  const limits = Array.isArray(reading?.limits) ? reading.limits : [];
  const main = limits.find((limit) => limit?.limitName === null) ?? limits[0] ?? null;
  return Array.isArray(main?.windows) ? main.windows : [];
}

/** 参与判定的窗口：usedPercent 是有限数（缺失/NaN/null 的窗口不判定）。 */
const judgable = (w) => w != null && Number.isFinite(w?.usedPercent);

/**
 * 用尽判定：任一窗口已用 ≥100%，或余额低于停用线。返回一句话（没到线=null）。
 * 停用线：balanceStopBelow 按币种直接比；美元余额按 usdToCny 折成人民币后与
 * CNY 的停用线比；其余币种不判。
 */
/** 一条余额是否低于停用线（与 quotaState=exhausted 同一套判定：
 *  balanceStopBelow 按币种直接比，美元按 usdToCny 折成人民币与 CNY 线比，其余币种不判）。 */
function balanceBelowStopLine(balance, rules) {
  if (!isPlainObject(balance) || !Number.isFinite(balance.total)) return false;
  const stop = rules.balanceStopBelow;
  const direct = finiteOf(stop?.[balance.currency]);
  if (direct !== null && balance.total < direct) return true;
  if (balance.currency === "USD") {
    const cnyStop = finiteOf(stop?.CNY);
    if (cnyStop !== null && balance.total * rules.usdToCny < cnyStop) return true;
  }
  return false;
}

function exhaustedReasonOf(reading, rules) {
  for (const limit of Array.isArray(reading?.limits) ? reading.limits : []) {
    for (const w of Array.isArray(limit?.windows) ? limit.windows : []) {
      if (judgable(w) && w.usedPercent >= 100) {
        return `已用 ${trimNum(w.usedPercent)}%（≥100%），用尽`;
      }
    }
  }
  for (const balance of Array.isArray(reading?.balances) ? reading.balances : []) {
    if (balanceBelowStopLine(balance, rules)) {
      const stop = rules.balanceStopBelow;
      const direct = finiteOf(stop?.[balance.currency]);
      // 理由写真正触发的那条线：本币种的直接线按原币种写；否则是美元折人民币后低于
      // CNY 线——余额写"折 ¥…"，停用线写 CNY 那条（与 balanceBelowStopLine 同一判定顺序）。
      if (direct !== null && balance.total < direct) {
        return `余额 ${moneyWord(balance)}，低于停用线 ${moneyWord({ currency: balance.currency, total: direct })}，用尽`;
      }
      return `余额 ${moneyWord(balance)} 折 ¥${trimNum(balance.total * rules.usdToCny)}，低于停用线 ¥${trimNum(finiteOf(stop?.CNY))}，用尽`;
    }
  }
  return null;
}

/**
 * 每条余额是否低于停用线（与 quotaState=exhausted 同一套判定，看板投影给余额行标
 * `stopped` 用——页面不自己反推阈值）。与 reading.balances 对齐的布尔数组。
 */
export function stoppedBalanceFlags(reading, config = null) {
  const rules = rulesOf(config);
  return (Array.isArray(reading?.balances) ? reading.balances : [])
    .map((balance) => balanceBelowStopLine(balance, rules));
}

/** 订阅类（窗口带重置时刻）：只在重置时刻与窗口长度都已知的最长窗口上算比值。 */
function subscriptionState(windows, rules, nowMs) {
  // 只在重置时刻与窗口长度都齐的窗口里取最长（长度缺失的不参与）。
  const win = windows.filter((entry) => entry.w?.resetsAt != null && entry.w?.windowMins != null)
    .reduce((best, entry) => (best === null || entry.w.windowMins > best.w.windowMins ? entry : best), null);
  if (win === null) {
    return { state: "normal", tight: null, reason: "窗口长度未知，按正常算", winIndex: null };
  }
  const left = clampLeft(win.w.usedPercent);
  if (win.w.resetsAt * 1000 <= nowMs) {
    // 已到/已过重置：不判富余（也不按旧比值判紧张）——读数马上会被重读替换。
    return { state: "normal", tight: null, reason: "已过重置时刻，等重读", winIndex: win.i };
  }
  const windowDays = win.w.windowMins / 1440;
  const daysLeft = (win.w.resetsAt * 1000 - nowMs) / DAY_MS;
  const perDay = 100 / windowDays;
  const needed = perDay * daysLeft;
  const ratio = needed > 0 ? left / needed : NaN;
  if (!Number.isFinite(ratio)) {
    return { state: "normal", tight: null, reason: "比值算不出，按正常算", winIndex: win.i };
  }
  const ratioText = trimNum(ratio);
  // 照平均速度用到重置还会多出至少一天的量：两边同乘窗口天数后比较
  // （剩余 × 窗口天数 − 100 × 离重置天数 ≥ 100），避开浮点误差；留极小容差。
  const extraDaysRaw = (left * windowDays - 100 * daysLeft) / 100;
  if (extraDaysRaw >= 1 - 1e-9) {
    const extraDays = trimNum(Math.round(Math.max(1, extraDaysRaw) * 10) / 10);
    return { state: "surplus", tight: null, reason: `剩余 ${trimNum(left)}%，照平均速度到重置只需 ${trimNum(needed)}%，多出约 ${extraDays} 天的量，富余`, winIndex: win.i };
  }
  if (left < rules.watchBelowPct && ratio < 1) {
    return { state: "tight", tight: null, reason: `剩余 ${trimNum(left)}% < ${trimNum(rules.watchBelowPct)}%，比值 ${ratioText} < 1，紧张`, winIndex: win.i };
  }
  return { state: "normal", tight: null, reason: `剩余 ${trimNum(left)}%，比值 ${ratioText}，正常`, winIndex: win.i };
}

/** 滚动恢复类（窗口没有重置时刻、带 nextRegen）：20/40/80 三线 + 沿用上次标记。
 *  不需要窗口长度——windowMins 为 null 的恢复窗口照样按剩余百分比判。 */
function rollingState(windows, rules, priorTight) {
  const regenEntries = windows.filter((entry) => entry.w?.nextRegen != null);
  const win = regenEntries.filter((entry) => entry.w.windowMins != null)
    .reduce((best, entry) => (best === null || entry.w.windowMins > best.w.windowMins ? entry : best), null)
    ?? regenEntries[0] ?? null;
  if (win === null) {
    return { state: "normal", tight: priorTight === true, reason: "没有可判的恢复窗口，沿用", winIndex: null };
  }
  const left = clampLeft(win.w.usedPercent);
  if (left > rules.surplusAbovePct) {
    return { state: "surplus", tight: false, reason: `剩余 ${trimNum(left)}% > ${trimNum(rules.surplusAbovePct)}%，富余`, winIndex: win.i };
  }
  if (left >= rules.clearAtPct) {
    return { state: "normal", tight: false, reason: `剩余 ${trimNum(left)}% ≥ ${trimNum(rules.clearAtPct)}%，解除紧张`, winIndex: win.i };
  }
  if (left <= rules.tightAtPct) {
    return { state: "tight", tight: true, reason: `剩余 ${trimNum(left)}% ≤ ${trimNum(rules.tightAtPct)}%，紧张`, winIndex: win.i };
  }
  if (priorTight === true) {
    return { state: "tight", tight: true, reason: `剩余 ${trimNum(left)}%，介于 ${trimNum(rules.tightAtPct)}–${trimNum(rules.clearAtPct)}%，沿用上次紧张标记`, winIndex: win.i };
  }
  return { state: "normal", tight: false, reason: `剩余 ${trimNum(left)}%，介于 ${trimNum(rules.tightAtPct)}–${trimNum(rules.clearAtPct)}%，正常`, winIndex: win.i };
}

/** 其余（窗口既没有重置时刻也没有恢复信息）：剩余 < 一天的量算紧张，不判富余。 */
function otherState(windows) {
  const win = windows.filter((entry) => entry.w?.windowMins != null)
    .reduce((best, entry) => (best === null || entry.w.windowMins > best.w.windowMins ? entry : best), null);
  if (win === null) return { state: "normal", tight: null, reason: "窗口长度未知，按正常算", winIndex: null };
  const left = clampLeft(win.w.usedPercent);
  const windowDays = win.w.windowMins / 1440;
  const perDay = 100 / windowDays;
  if (left < perDay) {
    return { state: "tight", tight: null, reason: `剩余 ${trimNum(left)}%，不足一天的量 ${trimNum(perDay)}%（窗口 ${trimNum(windowDays)} 天），紧张`, winIndex: win.i };
  }
  return { state: "normal", tight: null, reason: `剩余 ${trimNum(left)}%，正常`, winIndex: win.i };
}

/** 给 Lead 的短语（路线理由里拼一句）：剩多少，一眼能读。用判定时的同一个窗口。 */
function briefOf(state, win, reading) {
  if (state === "untracked") return "无数据源";
  if (state === "unknown") return "无法判定";
  const parts = [];
  if (win != null) parts.push(`剩 ${trimNum(clampLeft(win.usedPercent))}%`);
  const balances = Array.isArray(reading?.balances) ? reading.balances : [];
  const balance = balances.find((b) => b?.currency === "CNY") ?? balances[0];
  if (isPlainObject(balance) && Number.isFinite(balance.total)) parts.push(`余额 ${moneyWord(balance)}`);
  return parts.join("，");
}

/**
 * 一份读数的额度状态。读数是 quotaRead.js 闭集形状；config 是注册表 routes.quota
 * 的解析结果（可空=全按缺省）；priorTight 是这份额度上一次的紧张标记（只有滚动
 * 恢复类消费它；没有传 null）。
 * @returns {{state: string, reason: string, brief: string, tight: boolean|null, rolling: boolean,
 *   window: {windowMins: number|null, resetsAt: number|null}|null}}
 *   tight=新的紧张标记（只对滚动恢复类有意义，其余类恒 null）；rolling=是否按滚动
 *   恢复类判定（调用方只对这类读写紧张标记）；window=判定时用的那个窗口的
 *   {windowMins, resetsAt}（订阅类与滚动恢复类各是它们选中的窗口；其余 null）。
 */
export function computeQuotaState(reading, config = null, nowMs = Date.now(), priorTight = null) {
  if (!reading || typeof reading !== "object") {
    return { state: "unknown", reason: "没有读数，状态未知", brief: "无法判定", tight: null, rolling: false, windowIndex: null };
  }
  if (reading.status === "no_source") {
    return { state: "untracked", reason: "没有额度来源，当正常用", brief: "无数据源", tight: null, rolling: false, windowIndex: null };
  }
  if (reading.status !== "ok") {
    // snapshot_miss（借读路径）：快照里没有新鲜读数——没发生过真读，不写成"读取失败"。
    if (reading.reasonCode === "snapshot_miss") {
      return { state: "unknown", reason: "快照里没有新鲜读数（未真读），状态未知", brief: "无法判定", tight: null, rolling: false, windowIndex: null };
    }
    return { state: "unknown", reason: `额度读取失败（${reading.reasonCode ?? "unknown"}），状态未知`, brief: "无法判定", tight: null, rolling: false, windowIndex: null };
  }
  const rules = rulesOf(config);
  const exhausted = exhaustedReasonOf(reading, rules);
  const allWindows = mainWindowsOf(reading);
  // 可判窗口带原列表下标（windowIndex 按原列表算，投影排序后仍能对上）。
  const windows = allWindows.map((w, i) => ({ w, i })).filter((entry) => judgable(entry.w));
  const rolling = windows.length > 0
    && windows.every((entry) => entry.w?.resetsAt == null)
    && windows.some((entry) => entry.w?.nextRegen != null);
  // 用尽最先判；窗口全在场但剩余都不是数（数据坏）→ unknown；没有窗口（余额类）
  // 没用尽算正常；其余按窗口形状分三类。
  const result = exhausted !== null
    ? { state: "exhausted", reason: exhausted, tight: null, rolling: false, win: null }
    : windows.length === 0
      ? allWindows.length > 0
        ? { state: "unknown", reason: "窗口剩余数据不是数，无法判定", tight: null, rolling: false, win: null }
        : { state: "normal", reason: "余额未到停用线，正常", tight: null, rolling: false, win: null }
      : windows.some((entry) => entry.w?.resetsAt != null)
        ? { ...subscriptionState(windows, rules, nowMs), rolling: false }
        : rolling
          ? { ...rollingState(windows, rules, priorTight), rolling: true }
          : { ...otherState(windows), rolling: false };
  const win = result.winIndex == null ? null : windows.find((entry) => entry.i === result.winIndex)?.w ?? null;
  return {
    state: result.state,
    reason: result.reason,
    brief: briefOf(result.state, win, reading),
    tight: result.tight,
    rolling: result.rolling,
    windowIndex: result.winIndex ?? null,
  };
}
