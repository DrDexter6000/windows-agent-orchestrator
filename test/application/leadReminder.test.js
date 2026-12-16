// test/application/leadReminder.test.js
//
// 第 310 批：等 Lead 收口的一次性提醒行。
//   C  cache    冷缓存返回 null 且只起一次刷新（同一个根同时只有一个在途）；热缓存才出一行；60 秒过期
//   O  once     本进程提过的 id 不再出现；行真正给了调用方才记账；已提集合保留到进程结束
//   N  new      候选变化后只列还没提过的
//   L  line     最多 3 件 + "另有 N 件"；整行统计到的全部候选一次记账；交付排在失败前；
//                ≤600 UTF-8 字节；没有候选 → null
//   W  worker   worker 上下文（或判定抛错）一律 null
//   P  pure     buildLeadReminderLine 与工厂同一句，不出现绝对路径
//
// 全部用手写候选与注入时钟，不读盘、不碰真实项目（缓存/已提集合都是进程内状态）。

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  LEAD_REMINDER_CACHE_TTL_MS,
  LEAD_REMINDER_ITEM_MAX,
  LEAD_REMINDER_LINE_MAX_BYTES,
  buildLeadReminderLine,
  createLeadReminder,
} from "../../src/application/leadReminder.js";

const NOW = Date.parse("2026-12-10T12:00:00.000Z");
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const isoAgo = (ms) => new Date(NOW - ms).toISOString();
/** 纯函数那一行（工厂与测试同一实现）。 */
const lineOf = (input) => buildLeadReminderLine(input)?.text ?? null;

const candidate = (runId, over = {}) => ({
  id: `delivery:${runId}`,
  runId,
  kind: "awaiting_decision",
  since: isoAgo(3 * HOUR),
  ...over,
});

/** 一次微任务/事件循环排空：后台刷新（listFn 返回已 resolve 的 promise）落缓存。 */
const flush = () => new Promise((resolve) => setImmediate(resolve));

function makeReminder({ attention = [], nowFn = () => NOW, workerContextFn = () => null, listFn } = {}) {
  const state = { attention, calls: [] };
  const reminder = createLeadReminder({
    listFn: listFn ?? ((root) => {
      state.calls.push(root);
      return Promise.resolve({ attention: state.attention });
    }),
    nowFn,
    workerContextFn,
  });
  return { reminder, state };
}

// ===== C) cache =====

test("C1: 冷缓存返回 null 且只起一次刷新（同一项目同时只有一个在途）；刷新落缓存后才出一行", async () => {
  let calls = 0;
  let resolveList = null;
  const reminder = createLeadReminder({
    listFn: () => {
      calls += 1;
      return new Promise((resolve) => { resolveList = resolve; });
    },
    nowFn: () => NOW,
    workerContextFn: () => null,
  });
  assert.equal(reminder.take("/repo/shop"), null, "冷缓存：这一次不提醒");
  assert.equal(reminder.take("/repo/shop"), null, "在途刷新期间的第二次取数也不等它");
  assert.equal(calls, 0, "取数被丢到下一轮事件循环：回执路径上零额外延迟");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls, 1, "同一项目同时只有一个在途刷新");
  resolveList({ attention: [candidate("run_a")] });
  await flush();
  const taken = reminder.take("/repo/shop");
  assert.ok(taken, "刷新落缓存后取到一行");
  assert.match(taken.text, /本项目有 1 件事等 Lead 收口（超过 60 分钟，最老 0 天）：run_a 交付未记裁决。/);
});

test("C2: 缓存 60 秒；过期时不提醒、后台再刷新一次（不阻塞），刷新后恢复", async () => {
  let now = NOW;
  const { reminder, state } = makeReminder({ attention: [candidate("run_a")], nowFn: () => now });
  assert.equal(reminder.take("/repo/shop"), null, "冷缓存");
  await flush();
  assert.ok(reminder.take("/repo/shop"), "60 秒内：热缓存");
  now += LEAD_REMINDER_CACHE_TTL_MS - 1;
  state.attention = [candidate("run_a")];
  assert.ok(reminder.take("/repo/shop"), "差一毫秒仍算热");
  now += 1;
  assert.equal(reminder.take("/repo/shop"), null, "满 60 秒：过期，这一次不提醒");
  await flush();
  assert.equal(state.calls.length, 2, "过期后在后台刷新了一次");
  assert.ok(reminder.take("/repo/shop"), "刷新后恢复");
});

test("C3: 不同项目各缓存各的（一个项目的候选不会出现在另一个项目的行里）", async () => {
  const byRoot = {
    "/repo/a": [candidate("run_a")],
    "/repo/b": [candidate("run_b", { id: "failed:run_b", kind: "failed", since: isoAgo(2 * DAY) })],
  };
  const { reminder } = makeReminder({ listFn: (root) => Promise.resolve({ attention: byRoot[root] ?? [] }) });
  assert.equal(reminder.take("/repo/a"), null);
  assert.equal(reminder.take("/repo/b"), null);
  await flush();
  assert.match(reminder.take("/repo/a").text, /run_a 交付未记裁决/);
  assert.match(reminder.take("/repo/b").text, /run_b 失败未处理/);
});

test("C4: 缓存只按规范化根存（不学 root→slug）：两个根各刷一次，但「已提过」是全局的，同一件事不会再提", async () => {
  let calls = 0;
  const { reminder } = makeReminder({
    listFn: async () => {
      calls += 1;
      return { projectSlug: "shop", attention: [candidate("run_a")] };
    },
  });
  assert.equal(reminder.take("/repo/main"), null, "冷缓存");
  await flush();
  const first = reminder.take("/repo/main");
  assert.ok(first);
  reminder.markShown(first.ids);
  assert.equal(calls, 1, "同一个根只取数一次");
  // 同一项目的另一种根写法：各刷各的（不把旧项目的事项借给新根），但全局已提集合兜住"只提一次"。
  assert.equal(reminder.take("/repo/worktree"), null);
  await flush();
  assert.equal(calls, 2, "另一个根自己刷一次（缓存不跨根共享）");
  assert.equal(reminder.take("/repo/worktree"), null, "同一件事全局只提一次");
});

// ===== O) once =====

test("O1: 同一 id 第二次不再出现；只有行真正给了调用方（markShown）才记账", async () => {
  const { reminder, state } = makeReminder({ attention: [candidate("run_a"), candidate("run_b")] });
  assert.equal(reminder.take("/repo/shop"), null);
  await flush();
  const first = reminder.take("/repo/shop");
  assert.ok(first);
  assert.deepEqual(first.ids, ["delivery:run_a", "delivery:run_b"]);
  // 取到行但没 markShown（例如回执没拼上去）→ 下一次仍会出现。
  const repeated = reminder.take("/repo/shop");
  assert.deepEqual(repeated.ids, first.ids, "没记账就还会提醒");
  reminder.markShown(first.ids);
  assert.equal(reminder.take("/repo/shop"), null, "记账后同一件事不再出现");

  // 新候选出现（刷新后）只列新的；已提过的仍在集合里。
  state.attention = [candidate("run_a"), candidate("run_b"), candidate("run_c")];
  assert.equal(reminder.take("/repo/shop"), null, "记账后没有未提过的候选");
  // 没有时钟推进（这条用例的时钟固定在 NOW）——直接构造一个新工厂验证"新候选只列新的"。
  const fresh = makeReminder({ attention: state.attention });
  assert.equal(fresh.reminder.take("/repo/shop"), null);
  await flush();
  fresh.reminder.markShown(["delivery:run_a", "delivery:run_b"]);
  const next = fresh.reminder.take("/repo/shop");
  assert.deepEqual(next.ids, ["delivery:run_c"], "只列还没提过的那件");
  assert.match(next.text, /本项目有 1 件事等 Lead 收口/, "行里的件数只数还没提过的");
  assert.ok(!next.text.includes("run_a"));
});

test("O2: 已提记录保留到进程结束：候选离开清单再回来也不再提；只有新 id 会提醒", async () => {
  let now = NOW;
  const state = { attention: [candidate("run_a")] };
  const { reminder } = makeReminder({ listFn: () => Promise.resolve({ attention: state.attention }), nowFn: () => now });
  assert.equal(reminder.take("/repo/shop"), null);
  await flush();
  const first = reminder.take("/repo/shop");
  reminder.markShown(first.ids);
  // run_a 从清单里消失（例如被裁决了）：已提集合不裁剪（保留到进程结束）。
  state.attention = [];
  now += LEAD_REMINDER_CACHE_TTL_MS;
  assert.equal(reminder.take("/repo/shop"), null);
  await flush();
  assert.equal(reminder.take("/repo/shop"), null, "清单为空仍不提醒");
  // run_a 又出现（重新变成待收口）：同一进程里已经提过，不重提。
  state.attention = [candidate("run_a")];
  now += LEAD_REMINDER_CACHE_TTL_MS;
  assert.equal(reminder.take("/repo/shop"), null);
  await flush();
  assert.equal(reminder.take("/repo/shop"), null, "同一 id 不重提（不靠裁剪）");
  // 新出现的一件才提醒。
  state.attention = [candidate("run_a"), candidate("run_b")];
  now += LEAD_REMINDER_CACHE_TTL_MS;
  assert.equal(reminder.take("/repo/shop"), null);
  await flush();
  assert.deepEqual(reminder.take("/repo/shop").ids, ["delivery:run_b"]);
});

// ===== N) new =====

test("N1: 刷新后候选有变化：只列变化后还没提过的新候选，缓存里的旧候选不再重复", async () => {
  let now = NOW;
  const state = { attention: [candidate("run_a")] };
  const { reminder } = makeReminder({ listFn: () => Promise.resolve({ attention: state.attention }), nowFn: () => now });
  assert.equal(reminder.take("/repo/shop"), null);
  await flush();
  reminder.markShown(reminder.take("/repo/shop").ids);
  state.attention = [candidate("run_a"), candidate("run_new", { since: isoAgo(90 * MINUTE) })];
  now += LEAD_REMINDER_CACHE_TTL_MS;
  assert.equal(reminder.take("/repo/shop"), null);
  await flush();
  const taken = reminder.take("/repo/shop");
  assert.deepEqual(taken.ids, ["delivery:run_new"]);
  assert.ok(!taken.text.includes("run_a "), "已提过的不再出现");
});

test("N2: 事项 id 按运行：同一交付从「验证长期没结果」变成「未记裁决」不再提一次；读不全的一轮不附", async () => {
  let now = NOW;
  const state = {
    attention: [candidate("run_x", { id: "delivery:run_x", kind: "verification_pending", since: isoAgo(4 * HOUR) })],
    complete: true,
  };
  const { reminder } = makeReminder({
    listFn: () => Promise.resolve({ attention: state.attention, complete: state.complete }),
    nowFn: () => now,
  });
  assert.equal(reminder.take("/repo/shop"), null);
  await flush();
  const first = reminder.take("/repo/shop");
  assert.deepEqual(first.ids, ["delivery:run_x"]);
  reminder.markShown(first.ids);

  // 同一次交付收口了：kind 变成 awaiting_decision，但 id 仍是 delivery:run_x → 不再提。
  state.attention = [candidate("run_x", { id: "delivery:run_x", kind: "awaiting_decision", since: isoAgo(4 * HOUR) })];
  now += LEAD_REMINDER_CACHE_TTL_MS;
  assert.equal(reminder.take("/repo/shop"), null);
  await flush();
  assert.equal(reminder.take("/repo/shop"), null, "同一运行换了种类也不重提");

  // 读不全（complete:false）的一轮：直接返回 null（不附、不记账）。
  state.attention = [candidate("run_y")];
  state.complete = false;
  now += LEAD_REMINDER_CACHE_TTL_MS;
  assert.equal(reminder.take("/repo/shop"), null);
  await flush();
  assert.equal(reminder.take("/repo/shop"), null, "读不全：这一轮不附");
  // 下一轮读全了：同一件照常提醒（上一轮没有记账）。
  state.complete = true;
  now += LEAD_REMINDER_CACHE_TTL_MS;
  assert.equal(reminder.take("/repo/shop"), null);
  await flush();
  assert.deepEqual(reminder.take("/repo/shop").ids, ["delivery:run_y"], "读全后提醒");
});

// ===== L) line =====

test("L1: 超过 3 件写「另有 N 件」；ids 是这一行统计到的全部候选；整行 ≤600 UTF-8 字节；不出现绝对路径", () => {
  const many = ["run_1", "run_2", "run_3", "run_4", "run_5"].map((runId, index) => candidate(runId, { since: isoAgo((5 - index) * HOUR) }));
  const line = lineOf({ candidates: many, now: NOW });
  assert.ok(line.startsWith(`本项目有 5 件事等 Lead 收口（超过 60 分钟，最老 0 天）：`), line);
  assert.match(line, /run_1 交付未记裁决；run_2 交付未记裁决；run_3 交付未记裁决。/);
  assert.match(line, /另有 2 件。/);
  assert.ok(!line.includes("run_4"), "第 4 件不进这一行");
  const built = buildLeadReminderLine({ candidates: many, now: NOW });
  assert.deepEqual(built.ids, many.map((item) => item.id), "ids 含「另有 2 件」里的那两件（一次记账，不分多次冒）");
  assert.ok(Buffer.byteLength(line, "utf8") <= LEAD_REMINDER_LINE_MAX_BYTES, `行 ≤${LEAD_REMINDER_LINE_MAX_BYTES} 字节：${Buffer.byteLength(line, "utf8")}`);
  assert.ok(!/[A-Za-z]:[\\/]|\/(?:Users|home|projects)\//.test(line), "不出现绝对路径");
  assert.match(line, /看全部：Owner 看板；处理后这条不再出现。$/);

  // 三件满长 runId + 中文说法也压在 600 字节内。
  const longIds = [0, 1, 2].map((index) => `${"x".repeat(59)}${index}${index}${index}`);
  const longLine = lineOf({
    candidates: longIds.map((runId) => candidate(runId, { since: isoAgo(6 * DAY) })),
    now: NOW,
  });
  assert.ok(Buffer.byteLength(longLine, "utf8") <= LEAD_REMINDER_LINE_MAX_BYTES);
  assert.match(longLine, /最老 6 天/);
  assert.ok(longIds.every((runId) => longLine.includes(runId)), "3 件都放得下");
  assert.equal(LEAD_REMINDER_ITEM_MAX, 3);
});

test("L2: 种类说法：交付未记裁决 / 验证长期没结果 / 交付收口判不清 / 失败未处理；没有候选 → null", () => {
  const kinds = [
    candidate("run_a", { kind: "awaiting_decision", since: isoAgo(4 * HOUR) }),
    candidate("run_b", { id: "delivery:run_b", kind: "verification_pending", since: isoAgo(3 * HOUR) }),
    candidate("run_c", { id: "delivery:run_c", kind: "delivery_ambiguous", since: isoAgo(2 * HOUR) }),
    candidate("run_d", { id: "failed:run_d", kind: "failed", since: isoAgo(HOUR) }),
  ];
  const line = lineOf({ candidates: kinds, now: NOW });
  assert.match(line, /run_a 交付未记裁决；run_b 验证长期没结果；run_c 交付收口判不清。/);
  assert.match(line, /另有 1 件。/);
  assert.equal(lineOf({ candidates: [], now: NOW }), null);
  assert.equal(buildLeadReminderLine({ candidates: [], now: NOW }), null);
  // 形状坏的候选整条丢弃（没有种类说法 / runId 带分隔符 / id 缺失）。
  assert.equal(lineOf({
    candidates: [
      { id: "x", runId: "run_x", kind: "mystery", since: isoAgo(HOUR) },
      { id: "y", runId: "C:/abs/path", kind: "failed", since: isoAgo(HOUR) },
      { runId: "run_z", kind: "failed", since: isoAgo(HOUR) },
    ],
    now: NOW,
  }), null);
});

test("L3: 60 分钟门槛覆盖所有候选：不满 60 分钟或 since 读不出的不进提醒；最老天数按全部候选里最老的那件算", () => {
  assert.equal(lineOf({ candidates: [candidate("run_59", { since: isoAgo(59 * MINUTE) })], now: NOW }), null,
    "59 分钟不提醒");
  assert.match(lineOf({ candidates: [candidate("run_60", { since: isoAgo(HOUR) })], now: NOW }), /run_60 交付未记裁决/,
    "满 60 分钟才提醒");
  assert.equal(lineOf({ candidates: [candidate("run_u", { since: null })], now: NOW }), null,
    "since 读不出：这一轮不进提醒");
  const line = lineOf({
    candidates: [
      candidate("run_unknown", { since: null }),
      candidate("run_old", { since: isoAgo(6 * DAY) }),
    ],
    now: NOW,
  });
  assert.match(line, /最老 6 天/);
  assert.ok(!line.includes("run_unknown"), "读不出的候选不占一行");
});

test("L4: 「另有 N 件」里的也一次记账（38 件只出一行）；新增一件只数这 1 件；交付排在失败前", async () => {
  let now = NOW;
  // 35 件失败比 3 件交付都老——排序仍是交付在前，但"最老 N 天"要按失败那件算。
  const failures = Array.from({ length: 35 }, (_, index) => candidate(`run_f${String(index).padStart(2, "0")}`, {
    id: `failed:run_f${index}`,
    kind: "failed",
    since: isoAgo(2 * DAY + index * MINUTE),
  }));
  const deliveries = [
    candidate("run_d1", { since: isoAgo(10 * HOUR) }),
    candidate("run_d2", { since: isoAgo(9 * HOUR) }),
    candidate("run_d3", { since: isoAgo(8 * HOUR) }),
  ];
  const state = { attention: [...failures, ...deliveries] };
  const { reminder } = makeReminder({ listFn: () => Promise.resolve({ attention: state.attention }), nowFn: () => now });

  assert.equal(reminder.take("/repo/shop"), null);
  await flush();
  const first = reminder.take("/repo/shop");
  assert.ok(first);
  assert.equal(first.ids.length, 38, "这一行统计到的 38 件全部计入已提");
  assert.match(first.text, /^本项目有 38 件事等 Lead 收口（超过 60 分钟，最老 2 天）：run_d1 交付未记裁决；run_d2 交付未记裁决；run_d3 交付未记裁决。另有 35 件。/);
  assert.ok(!first.text.includes("run_f"), "失败那 35 件都在「另有」里");
  reminder.markShown(first.ids);

  assert.equal(reminder.take("/repo/shop"), null, "第二次没有新候选：不会再把那 35 件分 12 批冒出来");

  // 新增一件（时间推进过缓存 TTL，后台刷新）：再出一行，只数这 1 件。
  state.attention = [...state.attention, candidate("run_new", { since: isoAgo(2 * HOUR) })];
  now += LEAD_REMINDER_CACHE_TTL_MS;
  assert.equal(reminder.take("/repo/shop"), null);
  await flush();
  const next = reminder.take("/repo/shop");
  assert.deepEqual(next.ids, ["delivery:run_new"]);
  assert.match(next.text, /^本项目有 1 件事等 Lead 收口（超过 60 分钟，最老 0 天）：run_new 交付未记裁决。/);
});

// ===== W) worker =====

test("W1: worker 上下文一律 null（热缓存也不提醒）；判定抛错同样 null", async () => {
  const { reminder } = makeReminder({ attention: [candidate("run_a")], workerContextFn: () => ({ reason: "env-marker" }) });
  assert.equal(reminder.take("/repo/shop"), null);
  await flush();
  assert.equal(reminder.take("/repo/shop"), null, "worker 上下文不提醒");

  const throwing = createLeadReminder({
    listFn: () => Promise.resolve({ attention: [candidate("run_a")] }),
    nowFn: () => NOW,
    workerContextFn: () => { throw new Error("boom"); },
  });
  assert.equal(throwing.take("/repo/shop"), null, "判定出错也按不提醒处理");
});

// ===== P) pure / factory parity =====

test("P1: 工厂出来的行与 buildLeadReminderLine 同一句；没有候选/空根/读不出都不提醒", async () => {
  const candidates = [candidate("run_a"), candidate("run_b", { id: "failed:run_b", kind: "failed", since: isoAgo(2 * DAY) })];
  const { reminder } = makeReminder({ attention: candidates });
  assert.equal(reminder.take("/repo/shop"), null);
  await flush();
  const taken = reminder.take("/repo/shop");
  assert.equal(taken.text, lineOf({ candidates, now: NOW }), "与纯函数那一行逐字相同");

  const empty = makeReminder({ attention: [] });
  assert.equal(empty.reminder.take("/repo/shop"), null);
  await flush();
  assert.equal(empty.reminder.take("/repo/shop"), null, "没有候选 → null");
  assert.equal(reminder.take(""), null, "空根不提醒");

  const failing = createLeadReminder({
    listFn: () => Promise.reject(new Error("read boom")),
    nowFn: () => NOW,
    workerContextFn: () => null,
  });
  assert.equal(failing.take("/repo/shop"), null);
  await flush();
  assert.equal(failing.take("/repo/shop"), null, "读不出不提醒，也不把上一次的结果当新数据");
});
