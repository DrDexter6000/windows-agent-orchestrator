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
//   - 订阅类（窗口带重置时刻）：取重置时刻已知的最长窗口，比值 = 剩余% ÷
//     (100 ÷ 窗口天数 × 离重置天数)；富余 = 照平均速度用到重置还会多出至少一天
//     的量（剩余% − 需用% ≥ 一天的量）；紧张 = 剩余 < 42.9%（可被 routes.quota
//     覆盖）且比值 < 1；边界（42.9 线、比值恰 1）都落在"正常"；5 小时这类短
//     窗口不参与富余/紧张，只在用尽时算；
//   - 滚动恢复类（无重置时刻、带 nextRegen）：20/40/80 三线进出；介于 20–40 沿用
//     上一次的紧张标记（没有就算正常）；tight 只对这类有值（其余类 null）；
//   - 其余（无重置无恢复）：剩余 < 一天的量紧张，不判富余；窗口长度未知不判；
//   - 只有余额的读数没用尽算正常；
//   - routes.quota 的合法字段逐个覆盖缺省，坏字段落回缺省；
//   - brief 给路线理由用的短语。

import { test } from "node:test";
import assert from "node:assert/strict";

import { computeQuotaState, DEFAULT_QUOTA_RULES, QUOTA_STATE_VALUES } from "../../src/application/quotaState.js";
import { noQuotaSource, quotaReadingFailed, quotaReadingOk, quotaWindow as w } from "../../src/backends/quotaRead.js";

const T0 = Date.parse("2026-12-21T08:00:00.000Z");
const sec = (ms) => Math.floor(ms / 1000); // nextRegen.at 的单位是 Unix 秒
const iso = (ms) => new Date(ms).toISOString();
const DAY = 86_400_000;

/** ok 读数：windows 一项没名字的主额度项；balances 可带。 */
const okReading = ({ windows = [w(10080, 0, T0 + 3.5 * DAY)], balances = [] } = {}) => quotaReadingOk(
  { limits: windows === null ? [] : [{ limitId: null, limitName: null, windows }], balances }, iso(T0), "fake-source",
);

const stateOf = (reading, config = null, priorTight = null) => computeQuotaState(reading, config, T0, priorTight);

test("状态闭集与 no_source/read_failed 的归宿", () => {
  assert.deepEqual([...QUOTA_STATE_VALUES], ["surplus", "normal", "tight", "exhausted", "unknown", "untracked"]);
  const untracked = stateOf(noQuotaSource(iso(T0)));
  assert.deepEqual([untracked.state, untracked.tight, untracked.rolling], ["untracked", null, false]);
  assert.equal(untracked.brief, "无数据源");
  const unknown = stateOf(quotaReadingFailed("http_error", iso(T0), "fake-source"));
  assert.deepEqual([unknown.state, unknown.tight, unknown.rolling], ["unknown", null, false]);
});

test("用尽：任一窗口已用 ≥100%（短窗口也算）；99.9% 不算用尽", () => {
  const used100 = stateOf(okReading({ windows: [w(300, 100, T0 + 5 * 3600_000), w(10080, 10, T0 + 6.9 * DAY)] }));
  assert.equal(used100.state, "exhausted");
  assert.match(used100.reason, /已用 100%/);
  // 99.9% 不跨线：订阅类按周窗口判 → 正常。
  assert.equal(stateOf(okReading({ windows: [w(300, 99.9, T0 + 2 * 3600_000), w(10080, 10, T0 + 6.9 * DAY)] })).state, "normal");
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
  // 停用线覆盖：CNY 线抬高到 20。
  assert.equal(stateOf(okReading({ windows: null, balances: [{ currency: "CNY", total: 15 }] }), { balanceStopBelow: { CNY: 20 } }).state, "exhausted");
  // 按币种并进缺省：只写了 USD 那条，CNY 仍按缺省 ¥10 判（¥5 用尽）。
  assert.equal(usd(1.0, { balanceStopBelow: { USD: 0.5 } }).state, "exhausted",
    "合并语义：CNY 缺省线仍在——$1 折 ¥6.8 < ¥10 仍触发（USD 直比线是额外加的）");
  assert.equal(stateOf(okReading({ windows: null, balances: [{ currency: "USD", total: 3 }] }), { balanceStopBelow: { USD: 0.5 } }).state,
    "normal", "$3 折 ¥20.4 ≥ ¥10：USD 直比线之上且折算线也不触发 → 不用尽");
  assert.equal(stateOf(okReading({ windows: null, balances: [{ currency: "CNY", total: 5 }] }), { balanceStopBelow: { USD: 0.5 } }).state,
    "exhausted", "只写 USD 线时 CNY 仍按缺省 ¥10 判——¥5 用尽（按币种并集，不整块覆盖）");
  // 理由写真正触发的那条线：折算触发写 CNY 线，直接线触发写本币种线。
  assert.equal(usd(1.0).reason, "余额 $1 折 ¥6.8，低于停用线 ¥10，用尽");
  assert.equal(usd(1.0, { balanceStopBelow: { USD: 0.5 } }).reason, "余额 $1 折 ¥6.8，低于停用线 ¥10，用尽",
    "USD 直接线没触发、折算线触发：写 CNY 线，不写 $0.5");
  assert.equal(usd(0.3, { balanceStopBelow: { USD: 0.5 } }).reason, "余额 $0.3，低于停用线 $0.5，用尽");
});

test("只有余额的读数没用尽算正常（余额类）", () => {
  const normal = stateOf(okReading({ windows: null, balances: [{ currency: "CNY", total: 61.6 }] }));
  assert.equal(normal.state, "normal");
  assert.equal(normal.brief, "余额 ¥61.6");
});

test("订阅类：42.9 线与比值 1 的边界都落在正常；紧张与富余各在其侧", () => {
  // 窗口 7 天，离重置 3.5 天：一天可用 100/7，分母 50。剩余 40 → 比值 0.8 < 1 且 < 42.9 → 紧张。
  const tight = stateOf(okReading({ windows: [w(10080, 60, T0 + 3.5 * DAY)] }));
  assert.deepEqual([tight.state, tight.tight, tight.rolling], ["tight", null, false]);
  assert.match(tight.reason, /剩余 40% < 42\.9%/);
  assert.match(tight.reason, /比值 0\.8 < 1/);
  // 剩余恰 42.9（不小于线）→ 正常；比值恰 1 → 既不紧张也不富余 → 正常。
  assert.equal(stateOf(okReading({ windows: [w(10080, 57.1, T0 + 3.5 * DAY)] })).state, "normal");
  assert.equal(stateOf(okReading({ windows: [w(10080, 50, T0 + 3.5 * DAY)] })).state, "normal", "比值恰 1 不是紧张");
  // 富余：照平均速度到重置只需 100/7×0.5≈7.14%，剩余 80%，多出远超一天的量。
  const surplus = stateOf(okReading({ windows: [w(10080, 20, T0 + 0.5 * DAY)] }));
  assert.deepEqual([surplus.state, surplus.tight], ["surplus", null]);
  assert.match(surplus.reason, /富余/);
  // 剩余 5%、离重置 1 天：多余量为负 → 不富余（比值 0.35 < 1 且 5 < 42.9 → 紧张）。
  assert.equal(stateOf(okReading({ windows: [w(10080, 95, T0 + 1 * DAY)] })).state, "tight");
  // 比值恰 1 且离重置半天：不富余 → 正常（窗口 5 天、剩 10%，分母 20×0.5=10）。
  assert.equal(stateOf(okReading({ windows: [w(7200, 90, T0 + 0.5 * DAY)] })).state, "normal");
});

test("订阅类新富余线（周窗口夹具）：剩余 − 平均到重置需用 ≥ 一天的量（14.3%）才算富余", () => {
  // 今天这组读数：周窗口（7 天，一天的量 100/7 ≈ 14.29%）。
  const weekly = (left, daysLeft) => stateOf(okReading({ windows: [w(10080, 100 - left, T0 + daysLeft * DAY)] }));
  // 剩 98%、离重置 2.5 天：需用 35.71%，多出 4.4 天的量 → 富余（去掉"离重置不到 1 天"后也判）。
  const s98 = weekly(98, 2.5);
  assert.deepEqual([s98.state, s98.tight], ["surplus", null]);
  assert.equal(s98.reason, "剩余 98%，照平均速度到重置只需 35.71%，多出约 4.4 天的量，富余");
  // 剩 52%、离重置 2.3 天：需用 32.86%，多出约 1.3 天 → 富余。
  const s52 = weekly(52, 2.3);
  assert.equal(s52.state, "surplus");
  assert.equal(s52.reason, "剩余 52%，照平均速度到重置只需 32.86%，多出约 1.3 天的量，富余");
  // 剩 37%、离重置 2.2 天：多出约 0.41 天（不到一天）→ 不富余，比值 > 1 → 正常。
  const s37 = weekly(37, 2.2);
  assert.equal(s37.state, "normal");
  assert.ok(!s37.reason.includes("富余"));
  // 剩 29%、离重置 2.2 天：不富余；按不变的紧张规则（29 < 42.9 且比值 0.92 < 1）是紧张。
  const s29 = weekly(29, 2.2);
  assert.equal(s29.state, "tight");
  assert.ok(!s29.reason.includes("富余"));
  // 剩 51%、离重置 4.6 天：需用 65.71%，不够 → 不富余；比值 < 1 但 ≥ 42.9 线 → 正常。
  const s51 = weekly(51, 4.6);
  assert.equal(s51.state, "normal");
  assert.ok(!s51.reason.includes("富余"));
  // 已过重置：按正常（等重读），不判富余。
  const past = stateOf(okReading({ windows: [w(10080, 2, T0 - 3600_000)] }));
  assert.equal(past.state, "normal");
  assert.match(past.reason, /已过重置时刻，等重读/);
});

test("订阅类富余线边界不受浮点误差影响：正好多出一天量算富余，略低不算，略高算", () => {
  const weekly = (left, daysLeft) => stateOf(okReading({ windows: [w(10080, 100 - left, T0 + daysLeft * DAY)] }));
  // 周窗口剩 50%、离重置正好 2.5 天：50×7 − 100×2.5 = 100 = 一天量的 100（精确边界）。
  const exact = weekly(50, 2.5);
  assert.equal(exact.state, "surplus", "正好多出一天的量（浮点误差不能把它判成正常）");
  assert.equal(exact.reason, "剩余 50%，照平均速度到重置只需 35.71%，多出约 1 天的量，富余");
  // 略低于：49.9×7 − 250 = 99.3 < 100 → 不富余（比值 > 1 且 ≥42.9 → 正常）。
  const below = weekly(49.9, 2.5);
  assert.equal(below.state, "normal");
  assert.ok(!below.reason.includes("富余"));
  // 略高于：50.1×7 − 250 = 100.7 > 100 → 富余。
  const above = weekly(50.1, 2.5);
  assert.equal(above.state, "surplus");
  assert.match(above.reason, /多出约 1 天的量，富余/);
});

test("订阅类：取重置时刻已知的最长窗口；5 小时短窗口只在用尽时算", () => {
  // 5 小时窗口剩 5%，周窗口剩 90%：紧张/富余都按周窗口算 → 90/98.57 比值 < 1 但 ≥ 42.9 → 正常。
  const both = stateOf(okReading({ windows: [w(300, 95, T0 + 2 * 3600_000), w(10080, 10, T0 + 6.9 * DAY)] }));
  assert.equal(both.state, "normal");
  assert.match(both.reason, /比值/);
  assert.equal(both.brief, "剩 90%");
  // 周窗口缺重置时刻、5 小时窗口有：取有重置的最长（=5 小时）。
  // 5 小时剩 1%，离重置 1 小时：比值 0.05 < 1 且 1% < 42.9 → 紧张（判给短窗口）。
  const onlyShort = stateOf(okReading({ windows: [w(300, 99, T0 + 3600_000), w(10080, 30, null)] }));
  assert.equal(onlyShort.state, "tight");
});

test("Kimi 的月额度读数（5 小时 0%、月 16.73%、剩约 20 天）：月窗口自然成为判定窗口，富余", () => {
  const result = stateOf(okReading({ windows: [w(300, 0, T0 + 5 * 3600_000), w(44640, 16.73, T0 + 20 * DAY)] }));
  assert.deepEqual([result.state, result.tight, result.rolling], ["surplus", null, false]);
  assert.equal(result.windowIndex, 1, "判定落在月窗口（重置与长度都齐的最长窗口）");
  // 剩 83.3%，离重置 20 天：需用 64.52%，多出约 5.8 天的量 → 富余。
  assert.equal(result.reason, "剩余 83.3%，照平均速度到重置只需 64.52%，多出约 5.8 天的量，富余");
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
  // 已用 100% 先判用尽。
  assert.equal(rolling(100).state, "exhausted");
});

test("其余（无重置无恢复）：剩余 < 一天的量算紧张，不判富余；窗口长度未知不判", () => {
  // 周窗口剩 5%：一天的量 14.3% → 紧张。
  const tight = stateOf(okReading({ windows: [w(10080, 95, null)] }));
  assert.deepEqual([tight.state, tight.tight, tight.rolling], ["tight", null, false]);
  assert.match(tight.reason, /不足一天的量 14\.29%/);
  assert.equal(stateOf(okReading({ windows: [w(10080, 85, null)] })).state, "normal", "剩余 15% ≥ 一天的量 → 正常");
  assert.equal(stateOf(okReading({ windows: [w(null, 95, null)] })).state, "normal", "窗口长度未知，不判紧张");
});

test("routes.quota 的合法字段覆盖缺省；坏字段落回缺省", () => {
  // 覆盖 watchBelowPct=30：剩余 35（比值 < 1）在缺省下紧张，覆盖后正常。
  const reading = okReading({ windows: [w(10080, 65, T0 + 3.5 * DAY)] });
  assert.equal(stateOf(reading).state, "tight");
  assert.equal(stateOf(reading, { watchBelowPct: 30 }).state, "normal");
  // 坏字段（非数字）落回缺省：剩余 40 < 42.9 仍紧张。
  assert.equal(stateOf(reading, { watchBelowPct: "高" }).state, "tight");
  // regen 三线可覆盖：tightAtPct=10 → 剩余 15 不再紧张。
  const synthetic = okReading({ windows: [w(10080, 85, null, { percent: 5, at: sec(T0 + 3600_000) })] });
  assert.equal(stateOf(synthetic, { regen: { tightAtPct: 10, clearAtPct: 40, surplusAbovePct: 80 } }).state, "normal");
  assert.equal(stateOf(synthetic, { regen: { tightAtPct: "x" } }).state, "tight", "坏 regen 字段落回缺省");
  // config 缺省常量本身是题目给的数。
  assert.deepEqual(DEFAULT_QUOTA_RULES, {
    watchBelowPct: 42.9, tightAtPct: 20, clearAtPct: 40, surplusAbovePct: 80,
    balanceStopBelow: { CNY: 10 }, usdToCny: 6.8,
  });
});

// ── 续修第二轮：边界修正 ─────────────────────────────────────────────────────

test("订阅类：只在重置时刻与窗口长度都齐的窗口里取最长（反例：长度缺失的窗口不参与）", () => {
  // 反例（续修前会误判"富余、比值 ∞"）：长度缺失的重置窗口 + 有长度的无重置窗口。
  const mixed = stateOf(okReading({ windows: [
    { windowMins: null, usedPercent: 20, resetsAt: sec(T0 + 5 * 3600_000), nextRegen: null },
    { windowMins: 300, usedPercent: 10, resetsAt: null, nextRegen: null },
  ] }));
  assert.equal(mixed.state, "normal");
  assert.match(mixed.reason, /窗口长度未知，按正常算/);
  // 长度齐的窗口在场时取它们里最长的（不管长度缺失的窗口多长）。
  const withKnown = stateOf(okReading({ windows: [
    { windowMins: 10080, usedPercent: 60, resetsAt: T0 + 3.5 * DAY, nextRegen: null },
    { windowMins: null, usedPercent: 5, resetsAt: T0 + 3600_000, nextRegen: null },
  ] }));
  assert.equal(withKnown.state, "tight", "取重置+长度齐的周窗口：剩 40%、比值 0.8 → 紧张");
  assert.match(withKnown.reason, /剩余 40% < 42\.9%/);
});

test("订阅类：重置时刻已到或已过 → 不判富余，按正常（已过重置时刻，等重读）", () => {
  const past = stateOf(okReading({ windows: [w(10080, 5, T0 - 3600_000)] }));
  assert.equal(past.state, "normal", "剩 90%、离重置为负：不判富余");
  assert.match(past.reason, /已过重置时刻，等重读/);
  const exact = stateOf(okReading({ windows: [w(10080, 95, T0)] }));
  assert.equal(exact.state, "normal", "恰在重置时刻同样处理");
  assert.match(exact.reason, /已过重置时刻，等重读/);
});

test("usedPercent 不是数的窗口不参与判定；没有可判窗口 → unknown；理由与 brief 不出现 NaN", () => {
  // 手工拼读数（绕开 quotaReadingOk 的闭集收口——本函数对坏字段是防御式的）。
  const bad = { status: "ok", reasonCode: null,
    limits: [{ limitId: null, limitName: null, windows: [{ windowMins: 10080, usedPercent: NaN, resetsAt: null, nextRegen: null }] }],
    resetCredits: null, ordinaryUsageAllowed: null, balances: [], observedAt: iso(T0), source: "fake" };
  const state = stateOf(bad);
  assert.equal(state.state, "unknown");
  assert.ok(!state.reason.includes("NaN"), "理由里没有 NaN");
  assert.equal(state.brief, "无法判定");
  // 一个可判 + 一个坏：按可判的判。
  const mixed = stateOf({ ...bad, limits: [{ limitId: null, limitName: null, windows: [
    { windowMins: 10080, usedPercent: NaN, resetsAt: null, nextRegen: null },
    { windowMins: 10080, usedPercent: 60, resetsAt: T0 + 3.5 * DAY, nextRegen: null },
  ] }] });
  assert.equal(mixed.state, "tight", "坏窗口不参与，可判的周窗口紧张");
});

test("滚动恢复类不需要窗口长度：windowMins 为 null 的恢复窗口照样按剩余百分比判", () => {
  const rolling = stateOf(okReading({ windows: [{ windowMins: null, usedPercent: 85, resetsAt: null, nextRegen: { percent: 5, at: sec(T0 + 3600_000) } }] }));
  assert.deepEqual([rolling.state, rolling.tight, rolling.rolling], ["tight", true, true]);
  assert.equal(rolling.brief, "剩 15%");
});

// ── 续修第三轮：判定窗口字段（看板投影 behind 用）────────────────────────────

test("computeQuotaState 带出判定窗口在主额度项窗口列表里的下标；其余 null", () => {
  // 订阅类：选中的是重置+长度齐的最长窗口 → 原列表下标 1（第一个是 300min）。
  const tight = stateOf(okReading({ windows: [w(300, 26, T0 + 2 * 3600_000), w(10080, 60, T0 + 3.5 * DAY)] }));
  assert.equal(tight.windowIndex, 1);
  // 富余、正常同样带出判定窗口下标。
  const normal = stateOf(okReading({ windows: [w(10080, 50, T0 + 3.5 * DAY)] }));
  assert.equal(normal.windowIndex, 0);
  // 滚动恢复类：选中的恢复窗口下标（resetsAt 为 null——投影不会把它当订阅类 behind）。
  const rolling = stateOf(okReading({ windows: [{ windowMins: null, usedPercent: 85, resetsAt: null, nextRegen: { percent: 5, at: sec(T0 + 3600_000) } }] }));
  assert.equal(rolling.windowIndex, 0);
  // 窗口长度未知（没有重置+长度齐的窗口）→ null。
  const unknownLength = stateOf(okReading({ windows: [
    { windowMins: null, usedPercent: 20, resetsAt: T0 + 3600_000, nextRegen: null },
    { windowMins: 300, usedPercent: 10, resetsAt: null, nextRegen: null },
  ] }));
  assert.equal(unknownLength.windowIndex, null);
  // 坏窗口占着下标 0 时不偏移：可判窗口的下标按原列表算。
  const badFirst = { status: "ok", reasonCode: null,
    limits: [{ limitId: null, limitName: null, windows: [
      { windowMins: 10080, usedPercent: NaN, resetsAt: null, nextRegen: null },
      { windowMins: 10080, usedPercent: 60, resetsAt: T0 + 3.5 * DAY, nextRegen: null },
    ] }], resetCredits: null, ordinaryUsageAllowed: null, balances: [], observedAt: iso(T0), source: "fake" };
  assert.equal(stateOf(badFirst).windowIndex, 1, "坏窗口不参与判定，但下标保持原列表位置");
  // 已过重置时刻：判定窗口下标仍带出（状态 normal）。
  const past = stateOf(okReading({ windows: [w(10080, 5, T0 - 3600_000)] }));
  assert.deepEqual([past.state, past.windowIndex], ["normal", 0]);
  // 余额类 / unknown / untracked → null。
  assert.equal(stateOf(okReading({ windows: null, balances: [{ currency: "CNY", total: 61.6 }] })).windowIndex, null);
  assert.equal(stateOf(quotaReadingFailed("http_error", iso(T0), "fake-source")).windowIndex, null);
  assert.equal(stateOf(noQuotaSource(iso(T0))).windowIndex, null);
});

// ── 344 续修三：snapshot_miss（借读路径）的理由不写"读取失败" ─────────────────

test("344 续修三：snapshot_miss → 「快照里没有新鲜读数（未真读），状态未知」；真读失败照旧写「读取失败」", () => {
  const miss = quotaReadingFailed("snapshot_miss", iso(T0), "fake-source");
  const s = computeQuotaState(miss, null, T0, null);
  assert.equal(s.state, "unknown", "额度未知");
  assert.equal(s.reason, "快照里没有新鲜读数（未真读），状态未知", "精确匹配：不出现「读取失败」");
  assert.ok(!s.reason.includes("读取失败"), "文案不含「读取失败」");
  const timedOut = computeQuotaState(quotaReadingFailed("timeout", iso(T0), "fake-source"), null, T0, null);
  assert.equal(timedOut.reason, "额度读取失败（timeout），状态未知", "真读超时仍写读取失败（对照组）");
});
