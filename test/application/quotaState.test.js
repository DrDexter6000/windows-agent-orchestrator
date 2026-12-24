// test/application/quotaState.test.js
//
// 额度状态（src/application/quotaState.js）——纯函数，读数用 quotaRead.js 的真实
// 构造器拼，不起进程、不联网、不读文件、不读时钟（此刻由参数给）。
//
// 钉住的声称：
//   - 状态闭集：surplus/normal/tight/exhausted/unknown/untracked；no_source →
//     untracked（当正常用）；read_failed → unknown；
//   - 用尽最先判：任一窗口已用 ≥100%；余额低于停用线（美元按 usdToCny 折成人民币
//     与 CNY 停用线比；其余币种不判）；
//   - 订阅类（窗口带重置时刻）：长档 ≥1 天、短档 <1 天；只判已用有限、长度与重置
//     已知且重置未到的窗口；L=剩余%、T=剩余时间%（封顶 100%）、比值=L÷T；紧张 =
//     长档比值 <0.8 或 L<5、短档 L<20（多条紧张先长档最长在前、再短档）；富余 =
//     最长的长档比值 >1.2；0.8/1.2/5/20 边界留极小容差落正常侧；最长长档已过重置
//     不判富余（无其它档紧张给"已过重置时刻，等重读"）；只有短档时只有紧张与正常；
//   - 滚动恢复类（无重置时刻、带 nextRegen）：20/40/80 三线进出；介于 20–40 沿用
//     上一次的紧张标记（没有就算正常）；tight 只对这类有值（其余类 null）；
//   - 其余（无重置无恢复）：剩余 < 一天的量紧张，不判富余；窗口长度未知不判；
//   - 只有余额的读数没用尽算正常；
//   - routes.quota 只剩 regen / balanceStopBelow / usdToCny 可覆盖缺省，坏字段落回
//     缺省；watchBelowPct 不再是规则；
//   - low 只给"比值没低于 0.8 的 5% 底线紧张"与"20% 短档底线紧张"为 true，其余
//     一律 false；brief 用判定窗口（短档写"N 小时额度剩 X%"）。

import { test } from "node:test";
import assert from "node:assert/strict";

import { computeQuotaState, DEFAULT_QUOTA_RULES, QUOTA_STATE_VALUES, tightWordOf } from "../../src/application/quotaState.js";
import { noQuotaSource, quotaReadingFailed, quotaReadingOk, quotaWindow as w } from "../../src/backends/quotaRead.js";

const T0 = Date.parse("2026-12-21T08:00:00.000Z");
const sec = (ms) => Math.floor(ms / 1000); // nextRegen.at 的单位是 Unix 秒
const iso = (ms) => new Date(ms).toISOString();
const DAY = 86_400_000;
const HOUR = 3_600_000;

/** ok 读数：windows 一项没名字的主额度项；balances 可带。 */
const okReading = ({ windows = [w(10080, 0, T0 + 3.5 * DAY)], balances = [] } = {}) => quotaReadingOk(
  { limits: windows === null ? [] : [{ limitId: null, limitName: null, windows }], balances }, iso(T0), "fake-source",
);

const stateOf = (reading, config = null, priorTight = null) => computeQuotaState(reading, config, T0, priorTight);

test("状态闭集与 no_source/read_failed 的归宿", () => {
  assert.deepEqual([...QUOTA_STATE_VALUES], ["surplus", "normal", "tight", "exhausted", "unknown", "untracked"]);
  const untracked = stateOf(noQuotaSource(iso(T0)));
  assert.deepEqual([untracked.state, untracked.tight, untracked.rolling, untracked.low], ["untracked", null, false, false]);
  assert.equal(untracked.brief, "无数据源");
  const unknown = stateOf(quotaReadingFailed("http_error", iso(T0), "fake-source"));
  assert.deepEqual([unknown.state, unknown.tight, unknown.rolling, unknown.low], ["unknown", null, false, false]);
});

test("用尽：任一窗口已用 ≥100%（短窗口也算）；99.9% 不算用尽", () => {
  const used100 = stateOf(okReading({ windows: [w(300, 100, T0 + 5 * HOUR), w(10080, 10, T0 + 6.9 * DAY)] }));
  assert.equal(used100.state, "exhausted");
  assert.equal(used100.low, false);
  assert.match(used100.reason, /已用 100%/);
  assert.notEqual(stateOf(okReading({ windows: [w(300, 99.9, T0 + 2 * HOUR), w(10080, 10, T0 + 6.9 * DAY)] })).state, "exhausted",
    "99.9% 不跨 100% 用尽线（短档自身是否紧张另算）");
});

test("用尽：余额停用线——CNY 直比，美元按 usdToCny 折人民币，其余币种不判", () => {
  assert.equal(stateOf(okReading({ windows: null, balances: [{ currency: "CNY", total: 5 }] })).state, "exhausted");
  assert.equal(stateOf(okReading({ windows: null, balances: [{ currency: "CNY", total: 10 }] })).state, "normal", "恰在停用线不算用尽");
  const usd = (total, config = null) => stateOf(okReading({ windows: null, balances: [{ currency: "USD", total }] }), config);
  assert.equal(usd(1.0).state, "exhausted", "$1 × 6.8 = ¥6.8 < ¥10");
  assert.equal(usd(2.0).state, "normal", "$2 × 6.8 = ¥13.6 ≥ ¥10");
  assert.equal(usd(1.0, { usdToCny: 5 }).state, "exhausted", "折算率可被 routes.quota 覆盖：$1 × 5 = ¥5 < ¥10");
  assert.equal(usd(3.0, { usdToCny: 5 }).state, "normal", "$3 × 5 = ¥15 ≥ ¥10");
  assert.equal(stateOf(okReading({ windows: null, balances: [{ currency: "EUR", total: 0.1 }] })).state, "normal", "其他币种不判");
  assert.equal(stateOf(okReading({ windows: null, balances: [{ currency: "CNY", total: 15 }] }), { balanceStopBelow: { CNY: 20 } }).state, "exhausted");
  assert.equal(usd(1.0, { balanceStopBelow: { USD: 0.5 } }).state, "exhausted",
    "合并语义：CNY 缺省线仍在——$1 折 ¥6.8 < ¥10 仍触发（USD 直比线是额外加的）");
  assert.equal(stateOf(okReading({ windows: null, balances: [{ currency: "USD", total: 3 }] }), { balanceStopBelow: { USD: 0.5 } }).state,
    "normal", "$3 折 ¥20.4 ≥ ¥10：USD 直比线之上且折算线也不触发 → 不用尽");
  assert.equal(stateOf(okReading({ windows: null, balances: [{ currency: "CNY", total: 5 }] }), { balanceStopBelow: { USD: 0.5 } }).state,
    "exhausted", "只写 USD 线时 CNY 仍按缺省 ¥10 判——¥5 用尽（按币种并集，不整块覆盖）");
  assert.equal(usd(1.0).reason, "余额 $1 折 ¥6.8，低于停用线 ¥10，用尽");
  assert.equal(usd(1.0, { balanceStopBelow: { USD: 0.5 } }).reason, "余额 $1 折 ¥6.8，低于停用线 ¥10，用尽",
    "USD 直接线没触发、折算线触发：写 CNY 线，不写 $0.5");
  assert.equal(usd(0.3, { balanceStopBelow: { USD: 0.5 } }).reason, "余额 $0.3，低于停用线 $0.5，用尽");
});

test("只有余额的读数没用尽算正常（余额类）", () => {
  const normal = stateOf(okReading({ windows: null, balances: [{ currency: "CNY", total: 61.6 }] }));
  assert.equal(normal.state, "normal");
  assert.equal(normal.low, false);
  assert.equal(normal.brief, "余额 ¥61.6");
});

test("订阅类 Owner 例子表：13 条读数的判定词、low、判定窗口与文案", () => {
  const week = (left, msLeft) => w(10080, 100 - left, T0 + msLeft);
  const month = (left, elapsedDays) => w(31 * 1440, 100 - left, T0 + (31 - elapsedDays) * DAY);
  const cases = [
    { name: "周剩 75% 过 1 天", wins: [week(75, 6 * DAY)], state: "normal", low: false, mins: 10080,
      reason: "额度剩 75%、时间剩 85.71%，比值 0.875，正常", brief: "剩 75%" },
    { name: "周剩 50% 过 2 天", wins: [week(50, 5 * DAY)], state: "tight", low: false, mins: 10080,
      reason: "额度剩 50%、时间剩 71.43%，比值 0.7 < 0.8，紧张", brief: "剩 50%" },
    { name: "月剩 85% 过 3 天", wins: [month(85, 3)], state: "normal", low: false, mins: 31 * 1440 },
    { name: "月剩 45% 过 5 天", wins: [month(45, 5)], state: "tight", low: false, mins: 31 * 1440 },
    { name: "月剩 58% 过 10 天", wins: [month(58, 10)], state: "normal", low: false, mins: 31 * 1440 },
    { name: "月剩 44% 过 10 天", wins: [month(44, 10)], state: "tight", low: false, mins: 31 * 1440 },
    { name: "月剩 82.7% 过 10.5 天", wins: [month(82.7, 10.5)], state: "surplus", low: false, mins: 31 * 1440,
      reason: "额度剩 82.7%、时间剩 66.13%，比值 1.251 > 1.2，富余", brief: "剩 82.7%" },
    { name: "周剩 35% 离重置 3 天", wins: [week(35, 3 * DAY)], state: "normal", low: false, mins: 10080,
      reason: "额度剩 35%、时间剩 42.86%，比值 0.817，正常" },
    { name: "周剩 20% 离重置 1 天", wins: [week(20, 1 * DAY)], state: "surplus", low: false, mins: 10080,
      reason: "额度剩 20%、时间剩 14.29%，比值 1.4 > 1.2，富余" },
    { name: "周剩 3% 离重置 3 小时", wins: [week(3, 3 * HOUR)], state: "tight", low: true, mins: 10080,
      reason: "额度剩 3%，不足 5%，紧张", brief: "剩 3%" },
    { name: "周富余但 5 小时剩 19%", wins: [week(80, 1 * DAY), w(300, 81, T0 + 2 * HOUR)], state: "tight", low: true, mins: 300,
      reason: "5 小时额度剩 19%，不足 20%，紧张", brief: "5 小时额度剩 19%" },
    { name: "周富余、5 小时剩 45% 离重置 3 小时", wins: [week(80, 1 * DAY), w(300, 55, T0 + 3 * HOUR)], state: "surplus", low: false, mins: 10080,
      brief: "剩 80%" },
    { name: "周剩 90% 重置在 50 天后（T 封顶 100%）", wins: [week(90, 50 * DAY)], state: "normal", low: false, mins: 10080,
      reason: "额度剩 90%、时间剩 100%，比值 0.9，正常" },
  ];
  for (const row of cases) {
    const s = stateOf(okReading({ windows: row.wins }));
    assert.equal(s.state, row.state, `${row.name} → state`);
    assert.equal(s.low, row.low, `${row.name} → low`);
    assert.equal(s.rolling, false, `${row.name} → rolling=false`);
    assert.equal(s.tight, null, `${row.name} → tight=null`);
    assert.equal(row.wins[s.windowIndex]?.windowMins, row.mins, `${row.name} → 判定窗口`);
    if (row.reason) assert.equal(s.reason, row.reason, `${row.name} → reason`);
    if (row.brief) assert.equal(s.brief, row.brief, `${row.name} → brief`);
    assert.ok(!s.reason.includes("NaN") && !s.reason.includes("∞"), `${row.name} reason 无 NaN/∞`);
  }
});

test("订阅类边界留极小容差：0.8、1.2、5、20 正好在线上算正常，短档正常文案不带比值", () => {
  const r08 = stateOf(okReading({ windows: [w(10080, 60, T0 + 3.5 * DAY)] }));
  assert.deepEqual([r08.state, r08.low], ["normal", false], "比值恰 0.8 不紧张");
  assert.equal(r08.reason, "额度剩 40%、时间剩 50%，比值 0.8，正常");
  const r12 = stateOf(okReading({ windows: [w(10080, 40, T0 + 3.5 * DAY)] }));
  assert.deepEqual([r12.state, r12.low], ["normal", false], "比值恰 1.2 不富余");
  assert.equal(r12.reason, "额度剩 60%、时间剩 50%，比值 1.2，正常");
  const l5 = stateOf(okReading({ windows: [w(10080, 95, T0 + 0.35 * DAY)] }));
  assert.deepEqual([l5.state, l5.low], ["normal", false], "剩余恰 5% 不落 5% 底线");
  assert.ok(!l5.reason.includes("不足 5%"));
  // 纸面上正好在线、浮点算出来差一丝的两个点：没有容差会判错。
  assert.equal(stateOf(okReading({ windows: [w(43200, 89, T0 + 99 * HOUR)] })).state, "normal", "11% / 13.75% = 0.8");
  assert.equal(stateOf(okReading({ windows: [w(10080, 90, T0 + 14 * HOUR)] })).state, "normal", "10% / 8.33% = 1.2");
  const s20 = stateOf(okReading({ windows: [w(300, 80, T0 + 2 * HOUR)] }));
  assert.deepEqual([s20.state, s20.low], ["normal", false], "短档剩余恰 20% 不落 20% 底线");
  assert.equal(s20.reason, "5 小时额度剩 20%，正常");
  assert.equal(s20.brief, "5 小时额度剩 20%");
});

test("订阅类比值三位小数展示（1.204 不写成 1.2）；比值紧张与 5% 底线同时命中按比值判（low=false）", () => {
  const surplus = stateOf(okReading({ windows: [w(10080, 39.8, T0 + 3.5 * DAY)] })); // L=60.2, T=50
  assert.equal(surplus.state, "surplus");
  assert.equal(surplus.reason, "额度剩 60.2%、时间剩 50%，比值 1.204 > 1.2，富余");
  const both = stateOf(okReading({ windows: [w(10080, 96, T0 + 0.7 * DAY)] })); // L=4, T=10, 比值 0.4
  assert.equal(both.state, "tight");
  assert.equal(both.low, false, "比值已低于 0.8 时 low=false");
  assert.equal(both.reason, "额度剩 4%、时间剩 10%，比值 0.4 < 0.8，紧张");
});

test("订阅类短档只看 20%：只有短档的订阅只有紧张与正常，短档比值大也不富余", () => {
  const onlyNormal = stateOf(okReading({ windows: [w(300, 40, T0 + 1 * HOUR)] })); // L=60，T=20%，比值 3
  assert.equal(onlyNormal.state, "normal");
  assert.equal(onlyNormal.low, false);
  assert.equal(onlyNormal.reason, "5 小时额度剩 60%，正常");
  assert.equal(onlyNormal.brief, "5 小时额度剩 60%");
  assert.equal(onlyNormal.windowIndex, 0);
});

test("订阅类多档同时紧张：先长档（最长在前）再短档", () => {
  const monthTight = w(31 * 1440, 60, T0 + 20 * DAY); // L=40，T≈64.52%，比值≈0.62
  const weekTight = w(10080, 70, T0 + 5 * DAY); // L=30，T≈71.43%，比值 0.42
  const shortTight = w(300, 90, T0 + 1 * HOUR); // L=10
  const monthFirst = stateOf(okReading({ windows: [shortTight, weekTight, monthTight] }));
  assert.equal(monthFirst.state, "tight");
  assert.equal(monthFirst.windowIndex, 2, "月窗口最长，即便在数组末尾也先判");
  assert.match(monthFirst.reason, /^额度剩 40%/);

  const monthCalm = w(31 * 1440, 15, T0 + 28 * DAY); // L=85，比值≈0.94 正常
  const longBeforeShort = stateOf(okReading({ windows: [shortTight, weekTight, monthCalm] }));
  assert.equal(longBeforeShort.state, "tight");
  assert.equal(longBeforeShort.windowIndex, 1, "长档紧张排在短档紧张前");
  assert.equal(longBeforeShort.low, false);

  // 较长长档是 5% 底线紧张（low=true）、较短长档是比值紧张：仍按"长档最长在前"选判定窗口。
  const monthFloor = w(31 * 1440, 97, T0 + 0.9 * DAY); // 月剩 3%，T≈2.90%，比值≈1.03 → 5% 底线紧张
  const weekRatio = w(10080, 50, T0 + 5 * DAY); // 周剩 50%，比值 0.7 → 比值紧张
  const floorFirst = stateOf(okReading({ windows: [weekRatio, monthFloor] }));
  assert.equal(floorFirst.state, "tight");
  assert.equal(floorFirst.windowIndex, 1, "月档比周档长，底线紧张排在较短长档的比值紧张前");
  assert.equal(floorFirst.low, true);
  assert.equal(floorFirst.reason, "额度剩 3%，不足 5%，紧张");
});

test("订阅类紧张与富余的长档次序：较短长档紧张优先于最长长档富余；富余只看最长长档的比值", () => {
  const monthSurplus = w(31 * 1440, 20, T0 + 20 * DAY); // L=80，T≈64.52%，比值≈1.24 >1.2
  const weekTight = w(10080, 70, T0 + 5 * DAY); // L=30，比值≈0.42 <0.8
  const tightWins = stateOf(okReading({ windows: [monthSurplus, weekTight] }));
  assert.equal(tightWins.state, "tight", "任一长档紧张先于富余判");
  assert.equal(tightWins.windowIndex, 1);
  assert.equal(tightWins.low, false);

  const monthCalm = w(30 * 1440, 50, T0 + 15 * DAY); // 30 天月档：L=50，T=50%，比值 1 → 正常
  const weekHighRatio = w(10080, 10, T0 + 1 * DAY); // 周档比值 6.3，但非最长长档
  const monthPicked = stateOf(okReading({ windows: [monthCalm, weekHighRatio] }));
  assert.equal(monthPicked.state, "normal");
  assert.equal(monthPicked.windowIndex, 0, "富余比 1.2 只看最长长档，不因周档比值高而富余");
  assert.equal(monthPicked.reason, "额度剩 50%、时间剩 50%，比值 1，正常");
});

test("Kimi 的月额度读数（5 小时 0%、月 16.7%、剩约 20 天）：月窗口成为判定窗口，富余", () => {
  const result = stateOf(okReading({ windows: [w(300, 0, T0 + 5 * HOUR), w(44640, 16.73, T0 + 20 * DAY)] }));
  assert.deepEqual([result.state, result.tight, result.rolling, result.low], ["surplus", null, false, false]);
  assert.equal(result.windowIndex, 1, "判定落在月窗口（最长的长档）");
  assert.equal(result.reason, "额度剩 83.3%、时间剩 64.52%，比值 1.291 > 1.2，富余");
  assert.equal(result.brief, "剩 83.3%");
});

test("滚动恢复类：20/40/80 三线进出；介于 20–40 沿用上一次标记；tight 只对这类有值", () => {
  const rolling = (used, priorTight = null) => stateOf(
    okReading({ windows: [w(10080, used, null, { percent: 5, at: sec(T0 + 3600_000) })] }), null, priorTight,
  );
  assert.deepEqual([rolling(85).state, rolling(85).tight], ["tight", true], "剩余 15 ≤ 20 紧张");
  assert.deepEqual([rolling(80).state, rolling(80).tight], ["tight", true], "恰在 20 线上算紧张");
  assert.deepEqual([rolling(70).state, rolling(70).tight], ["normal", false], "剩余 30 介于 20–40，没有上次标记算正常");
  assert.deepEqual([rolling(70, true).state, rolling(70, true).tight], ["tight", true], "介于 20–40 沿用紧张");
  assert.deepEqual([rolling(70, false).state, rolling(70, false).tight], ["normal", false], "介于 20–40 沿用不紧张");
  assert.deepEqual([rolling(60).state, rolling(60).tight], ["normal", false], "剩余恰 40：解除紧张");
  assert.deepEqual([rolling(15).state, rolling(15).tight], ["surplus", false], "> 80 富余");
  assert.equal(rolling(85).brief, "剩 15%");
  assert.ok([85, 80, 70, 60, 15].every((used) => rolling(used).low === false), "滚动恢复类 low 恒 false");
  assert.equal(rolling(100).state, "exhausted");
});

test("其余（无重置无恢复）：剩余 < 一天的量算紧张，不判富余；窗口长度未知不判", () => {
  const tight = stateOf(okReading({ windows: [w(10080, 95, null)] }));
  assert.deepEqual([tight.state, tight.tight, tight.rolling, tight.low], ["tight", null, false, false]);
  assert.match(tight.reason, /不足一天的量 14\.29%/);
  assert.equal(stateOf(okReading({ windows: [w(10080, 85, null)] })).state, "normal", "剩余 15% ≥ 一天的量 → 正常");
  assert.equal(stateOf(okReading({ windows: [w(null, 95, null)] })).state, "normal", "窗口长度未知，不判紧张");
});

test("routes.quota 只覆盖 regen/balanceStopBelow/usdToCny；watchBelowPct 已删除、传进来也不生效", () => {
  const subscription = okReading({ windows: [w(10080, 70, T0 + 5 * DAY)] }); // L=30，比值 0.42 → tight
  assert.equal(stateOf(subscription).state, "tight");
  assert.equal(stateOf(subscription, { watchBelowPct: 1 }).state, "tight", "watchBelowPct 不再参与规则合并");
  const synthetic = okReading({ windows: [w(10080, 85, null, { percent: 5, at: sec(T0 + 3600_000) })] });
  assert.equal(stateOf(synthetic, { regen: { tightAtPct: 10, clearAtPct: 40, surplusAbovePct: 80 } }).state, "normal");
  assert.equal(stateOf(synthetic, { regen: { tightAtPct: "x" } }).state, "tight", "坏 regen 字段落回缺省");
  assert.deepEqual(DEFAULT_QUOTA_RULES, {
    tightAtPct: 20, clearAtPct: 40, surplusAbovePct: 80,
    balanceStopBelow: { CNY: 10 }, usdToCny: 6.8,
  });
});

test("订阅类：长度或重置未知的窗口不参与判定；没有长度与重置都齐的窗口按窗口长度未知正常", () => {
  const mixed = stateOf(okReading({ windows: [
    { windowMins: null, usedPercent: 20, resetsAt: sec(T0 + 5 * 3600_000), nextRegen: null },
    { windowMins: 300, usedPercent: 10, resetsAt: null, nextRegen: null },
  ] }));
  assert.equal(mixed.state, "normal");
  assert.equal(mixed.low, false);
  assert.match(mixed.reason, /窗口长度未知，按正常算/);
  assert.equal(mixed.windowIndex, null);

  const withKnown = stateOf(okReading({ windows: [
    { windowMins: null, usedPercent: 99, resetsAt: sec(T0 + 3600_000), nextRegen: null }, // 剩 1%，若误参与短档会 20% 底线紧张
    w(10080, 50, T0 + 5 * DAY), // 剩 50%，比值 0.7 → 比值紧张
  ] }));
  assert.equal(withKnown.state, "tight");
  assert.equal(withKnown.low, false);
  assert.equal(withKnown.windowIndex, 1);
  assert.equal(withKnown.reason, "额度剩 50%、时间剩 71.43%，比值 0.7 < 0.8，紧张");
});

test("订阅类：最长长档已到或已过重置时刻 → 不判富余；无其它档紧张给「已过重置时刻，等重读」", () => {
  const past = stateOf(okReading({ windows: [w(10080, 5, T0 - 3600_000)] }));
  assert.deepEqual([past.state, past.low, past.windowIndex], ["normal", false, 0]);
  assert.match(past.reason, /已过重置时刻，等重读/);
  const exact = stateOf(okReading({ windows: [w(10080, 95, T0)] }));
  assert.equal(exact.state, "normal", "恰在重置时刻同样处理");
  assert.match(exact.reason, /已过重置时刻，等重读/);

  const monthPast = w(31 * 1440, 1, T0 - 3600_000); // 最长长档已过重置（剩 99% 也不判富余）
  const shortTight = w(300, 81, T0 + 2 * HOUR); // 5 小时剩 19% 紧张
  const withShortTight = stateOf(okReading({ windows: [monthPast, shortTight] }));
  assert.equal(withShortTight.state, "tight", "最长长档已过，但别的档紧张仍判紧张");
  assert.equal(withShortTight.low, true);
  assert.equal(withShortTight.windowIndex, 1);
  assert.equal(withShortTight.reason, "5 小时额度剩 19%，不足 20%，紧张");

  const monthOnly = stateOf(okReading({ windows: [w(10080, 40, T0 + 3 * DAY), monthPast] }));
  assert.equal(monthOnly.state, "normal");
  assert.equal(monthOnly.reason, "已过重置时刻，等重读");
  assert.equal(monthOnly.windowIndex, 1, "winIndex 仍是最长的长档下标");

  const allShortPast = stateOf(okReading({ windows: [w(300, 99, T0 - 3600_000)] }));
  assert.equal(allShortPast.state, "normal");
  assert.equal(allShortPast.reason, "已过重置时刻，等重读");
});

test("usedPercent 不是数的窗口不参与判定；没有可判窗口 → unknown；理由与 brief 不出现 NaN", () => {
  const bad = { status: "ok", reasonCode: null,
    limits: [{ limitId: null, limitName: null, windows: [{ windowMins: 10080, usedPercent: NaN, resetsAt: null, nextRegen: null }] }],
    resetCredits: null, ordinaryUsageAllowed: null, balances: [], observedAt: iso(T0), source: "fake" };
  const state = stateOf(bad);
  assert.equal(state.state, "unknown");
  assert.equal(state.low, false);
  assert.ok(!state.reason.includes("NaN"), "理由里没有 NaN");
  assert.equal(state.brief, "无法判定");
  const mixed = stateOf({ ...bad, limits: [{ limitId: null, limitName: null, windows: [
    { windowMins: 10080, usedPercent: NaN, resetsAt: null, nextRegen: null },
    { windowMins: 10080, usedPercent: 50, resetsAt: sec(T0 + 5 * DAY), nextRegen: null },
  ] }] });
  assert.equal(mixed.state, "tight", "坏窗口不参与，可判的周窗口比值 0.7 紧张");
});

test("滚动恢复类不需要窗口长度：windowMins 为 null 的恢复窗口照样按剩余百分比判", () => {
  const rolling = stateOf(okReading({ windows: [{ windowMins: null, usedPercent: 85, resetsAt: null, nextRegen: { percent: 5, at: sec(T0 + 3600_000) } }] }));
  assert.deepEqual([rolling.state, rolling.tight, rolling.rolling, rolling.low], ["tight", true, true, false]);
  assert.equal(rolling.brief, "剩 15%");
});

test("computeQuotaState 带出判定窗口在主额度项窗口列表里的下标；其余 null", () => {
  const tight = stateOf(okReading({ windows: [w(300, 26, T0 + 2 * HOUR), w(10080, 50, T0 + 5 * DAY)] }));
  assert.equal(tight.windowIndex, 1, "周窗口比值 0.7 紧张（5 小时剩 74% 不紧张）→ 原列表下标 1");
  const normal = stateOf(okReading({ windows: [w(10080, 40, T0 + 3.5 * DAY)] }));
  assert.equal(normal.windowIndex, 0);
  const rolling = stateOf(okReading({ windows: [{ windowMins: null, usedPercent: 85, resetsAt: null, nextRegen: { percent: 5, at: sec(T0 + 3600_000) } }] }));
  assert.equal(rolling.windowIndex, 0);
  const unknownLength = stateOf(okReading({ windows: [
    { windowMins: null, usedPercent: 20, resetsAt: sec(T0 + 3600_000), nextRegen: null },
    { windowMins: 300, usedPercent: 10, resetsAt: null, nextRegen: null },
  ] }));
  assert.equal(unknownLength.windowIndex, null);
  const badFirst = { status: "ok", reasonCode: null,
    limits: [{ limitId: null, limitName: null, windows: [
      { windowMins: 10080, usedPercent: NaN, resetsAt: null, nextRegen: null },
      { windowMins: 10080, usedPercent: 50, resetsAt: sec(T0 + 5 * DAY), nextRegen: null },
    ] }], resetCredits: null, ordinaryUsageAllowed: null, balances: [], observedAt: iso(T0), source: "fake" };
  assert.equal(stateOf(badFirst).windowIndex, 1, "坏窗口不参与判定，但下标保持原列表位置");
  const past = stateOf(okReading({ windows: [w(10080, 5, T0 - 3600_000)] }));
  assert.deepEqual([past.state, past.windowIndex], ["normal", 0]);
  assert.equal(stateOf(okReading({ windows: null, balances: [{ currency: "CNY", total: 61.6 }] })).windowIndex, null);
  assert.equal(stateOf(quotaReadingFailed("http_error", iso(T0), "fake-source")).windowIndex, null);
  assert.equal(stateOf(noQuotaSource(iso(T0))).windowIndex, null);
});

test("computeQuotaState 每个返回都带布尔 low（非订阅底线紧张的一律 false）", () => {
  const results = [
    computeQuotaState(null, null, T0),
    stateOf(noQuotaSource(iso(T0))),
    stateOf(quotaReadingFailed("http_error", iso(T0))),
    stateOf(quotaReadingFailed("snapshot_miss", iso(T0))),
    stateOf(okReading({ windows: [w(300, 100, T0 + HOUR)] })),
    stateOf(okReading({ windows: [w(10080, 50, T0 + 5 * DAY)] })), // 比值紧张
    stateOf(okReading({ windows: [w(10080, 97, T0 + 3 * HOUR)] })), // 5% 底线紧张
    stateOf(okReading({ windows: [w(300, 81, T0 + HOUR)] })), // 20% 底线紧张
  ];
  assert.deepEqual(results.map((r) => r.low), [false, false, false, false, false, false, true, true]);
  assert.ok(results.every((r) => typeof r.low === "boolean"));
});

test("leftPct：主额度可判窗口里剩得最少的那个（最短的板）；没有可判窗口为 null", () => {
  const leftOf = (reading) => stateOf(reading).leftPct;
  assert.equal(leftOf(okReading({ windows: [w(300, 20, T0 + 2 * HOUR), w(10080, 70, T0 + 5 * DAY)] })), 30);
  assert.equal(leftOf(okReading({ windows: [w(300, 81, T0 + 2 * HOUR), w(10080, 10, T0 + 1 * DAY)] })), 19);
  assert.equal(leftOf(okReading({ windows: [w(10080, 99.2, T0 + 5 * DAY)] })), 0.8, "与展示同样两位小数，不带浮点尾巴");
  // 订阅类只认长度已知、重置未到的窗口：过期的、长度未知的读数不当"最短的板"。
  assert.equal(leftOf(okReading({ windows: [w(300, 99, T0 - HOUR), w(10080, 50, T0 + 5 * DAY)] })), 50, "已过重置时刻的不算");
  assert.equal(leftOf(okReading({ windows: [
    { windowMins: null, usedPercent: 99, resetsAt: sec(T0 + HOUR), nextRegen: null },
    w(10080, 50, T0 + 5 * DAY),
  ] })), 50, "长度未知的不算");
  assert.equal(leftOf(okReading({ windows: [w(null, 85, null, { percent: 5, at: sec(T0 + HOUR) })] })), 15, "滚动恢复类不要求长度");
  assert.equal(leftOf(okReading({ windows: [w(10080, 95, null)] })), 5, "其余类");
  // 只看主额度项。
  const twoLimits = quotaReadingOk({ limits: [
    { limitId: "main", limitName: null, windows: [w(10080, 50, T0 + 5 * DAY)] },
    { limitId: "extra", limitName: "extra", windows: [w(10080, 90, T0 + 5 * DAY)] },
  ], balances: [] }, iso(T0), "fake-source");
  assert.equal(leftOf(twoLimits), 50);
  // 没有窗口 / 没有读数 / 数据坏 → null。
  assert.equal(leftOf(okReading({ windows: null, balances: [{ currency: "CNY", total: 61.6 }] })), null, "余额类");
  assert.equal(leftOf(noQuotaSource(iso(T0))), null, "无数据源");
  assert.equal(leftOf(quotaReadingFailed("http_error", iso(T0), "fake-source")), null);
  assert.equal(computeQuotaState(null, null, T0).leftPct, null);
  assert.equal(leftOf(okReading({ windows: [w(10080, 99, T0 - HOUR)] })), null, "唯一的窗口已过重置时刻");
});

test("tightWordOf：紧张，剩 X%；读不出百分比只写紧张", () => {
  assert.equal(tightWordOf({ state: "tight", leftPct: 31 }), "紧张，剩 31%");
  assert.equal(tightWordOf({ state: "tight", leftPct: 0.8 }), "紧张，剩 0.8%");
  assert.equal(tightWordOf({ state: "tight", leftPct: null }), "紧张");
  assert.equal(tightWordOf({ state: "tight" }), "紧张");
});

test("snapshot_miss → 「快照里没有新鲜读数（未真读），状态未知」；真读失败照旧写「读取失败」", () => {
  const miss = quotaReadingFailed("snapshot_miss", iso(T0), "fake-source");
  const s = computeQuotaState(miss, null, T0, null);
  assert.equal(s.state, "unknown", "额度未知");
  assert.equal(s.reason, "快照里没有新鲜读数（未真读），状态未知", "精确匹配：不出现「读取失败」");
  assert.ok(!s.reason.includes("读取失败"), "文案不含「读取失败」");
  const timedOut = computeQuotaState(quotaReadingFailed("timeout", iso(T0), "fake-source"), null, T0, null);
  assert.equal(timedOut.reason, "额度读取失败（timeout），状态未知", "真读超时仍写读取失败（对照组）");
});
