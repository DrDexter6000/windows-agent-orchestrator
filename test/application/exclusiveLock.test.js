// test/application/exclusiveLock.test.js
//
// 第 186 批（TD-398 第一步）：命名管道独占锁的"取得后返回释放函数"入口。
//
// 现有 withExclusiveLock 是回调式；转录追加锁的十几个调用点都是
// `const release = await acquireAppendLock(path); try { … } finally { await release(); }`
// 形状。新入口 acquireExclusiveLock 与 withExclusiveLock 共用同一套监听/重试/超时代码
// （不另写一份），但**两者对"重入"的判定不同**：
//   - withExclusiveLock 在其 AsyncLocalStorage.run 作用域内判重入（作用域正好覆盖回调，
//     这种用法是对的）：回调里再取同名立即报错；
//   - acquireExclusiveLock 是调用者自己的两条语句（取、放），异步上下文里写不回调用者
//     的流；用 enterWith 补标记会漏给调用者同步安排的其它任务（误报重入），所以它**不做**
//     基于异步上下文的重入判定：同一调用者重入同名 = 正常排队，等到预算耗尽抛
//     ExclusiveLockTimeoutError。
// 本文件钉住这个差别与其它合同：
//   1. 取得 → 释放 → 再取得：释放后同一名字立刻可再取，probe 与持有状态一致；
//   2. 回调入口的作用域内重入立即报错；新入口不误报，按排队到超时；
//   3. 跨异步流同名互斥：持有者不放，另一条流等满自己的预算后抛
//      ExclusiveLockTimeoutError；持有者一放立刻可取；
//   4. 取得 A 之后同步安排的独立任务：取同名 A 是排队（不是误报重入），取别的名字 B
//      完全不受影响；
//   5. 同时持有 A、B，先释放 A 后再取 A 成功（没有"集合副本仍记着 A"的假持有）；
//   6. 锁名来自 exclusiveLockName（用途 + 基目录真实路径 + 键），基目录不存在时直接
//      抛错、不静默降级。
//
// 真实进程间的互斥/被杀即放由 test/transcript/transcript.test.js 的 TD-398 用例
// 在转录追加锁上钉（同一把锁实现）。

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ExclusiveLockTimeoutError,
  acquireExclusiveLock,
  exclusiveLockName,
  probeExclusiveLock,
  withExclusiveLock,
} from "../../src/exclusiveLock.js";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitUntil(predicate, label, ms = 5000) {
  const end = Date.now() + ms;
  while (!(await predicate())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${label}`);
    await sleep(10);
  }
}

/** 每个用例一把独立的锁：临时基目录 + 固定用途；keyOf 派生同目录下的其它锁名。 */
async function freshLock(t) {
  const dir = await mkdtemp(join(tmpdir(), "wao-exclusive-lock-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return {
    dir,
    name: exclusiveLockName("test-exclusive-lock", dir, "k1"),
    keyOf: (key) => exclusiveLockName("test-exclusive-lock", dir, key),
  };
}

test("取得 → 释放 → 再取得：释放后同一名字立刻可再取，probe 与持有状态一致", async (t) => {
  const { name } = await freshLock(t);
  assert.equal(await probeExclusiveLock(name), false, "取锁前无人持有");

  const release = await acquireExclusiveLock(name);
  assert.equal(await probeExclusiveLock(name), true, "持有期间 probe 为 true（真的在持有）");
  await release();
  assert.equal(await probeExclusiveLock(name), false, "释放后 probe 为 false");

  // 立刻再取同一名字：close 之后不需要等任何"陈旧判定"。
  const again = await acquireExclusiveLock(name);
  assert.equal(await probeExclusiveLock(name), true, "再取得后再次持有");
  await again();
  assert.equal(await probeExclusiveLock(name), false);
});

test("回调入口作用域内重入仍立即报错（它的 run 作用域判定不变），报错后外层锁已释放", async (t) => {
  const { name } = await freshLock(t);
  const t0 = Date.now();
  await assert.rejects(
    withExclusiveLock(name, async () => withExclusiveLock(name, async () => {})),
    /re-entrant/,
    "withExclusiveLock 的回调里再取同名 → 立即重入报错",
  );
  assert.ok(Date.now() - t0 < 1000, `作用域内重入立即报错，不等满超时（实际 ${Date.now() - t0}ms）`);
  assert.equal(await probeExclusiveLock(name), false, "报错后外层锁已释放");
});

test("新入口不按异步上下文判重入：同一调用者重入同名 = 排队到自己的预算耗尽，不误报 re-entrant", async (t) => {
  const { name } = await freshLock(t);
  const release = await acquireExclusiveLock(name);
  try {
    await assert.rejects(
      () => acquireExclusiveLock(name, { timeoutMs: 150 }),
      (error) => {
        assert.ok(error instanceof ExclusiveLockTimeoutError,
          "重入走正常排队，预算耗尽抛超时（不是误报重入）");
        assert.equal(/re-entrant/.test(error.message), false, "错误消息里没有重入误报");
        return true;
      },
    );
  } finally {
    await release();
  }
  assert.equal(await probeExclusiveLock(name), false, "外层锁已释放");
});

test("跨异步流同名互斥：回调入口持锁时新入口等满自己的预算才抛 ExclusiveLockTimeoutError", async (t) => {
  const { name } = await freshLock(t);
  let openGate;
  const gate = new Promise((resolve) => { openGate = resolve; });
  const holder = withExclusiveLock(name, async () => { await gate; }, { timeoutMs: 5000 });
  await waitUntil(() => probeExclusiveLock(name), "持有者拿到锁");

  const t0 = Date.now();
  await assert.rejects(
    () => acquireExclusiveLock(name, { timeoutMs: 200 }),
    (error) => {
      assert.ok(error instanceof ExclusiveLockTimeoutError, "预算耗尽抛专用超时错误类型");
      assert.equal(error.code, "EXCLUSIVE_LOCK_TIMEOUT");
      return true;
    },
  );
  const waited = Date.now() - t0;
  assert.ok(waited >= 190, `等满 200ms 预算才抛（实际 ${waited}ms）`);
  assert.ok(waited < 3000, `超时有上界、不无限等（实际 ${waited}ms）`);

  openGate();
  await holder;
  const release = await acquireExclusiveLock(name, { timeoutMs: 1000 });
  await release();
  assert.equal(await probeExclusiveLock(name), false, "持有者放锁后新入口立刻取得并释放干净");
});

test("取得 A 后同步安排的独立任务取同名 A：是排队，不是误报重入", async (t) => {
  const { name } = await freshLock(t);
  const releaseA = await acquireExclusiveLock(name);
  let independent;
  try {
    // 这条微任务继承调用者的异步上下文；旧实现把"本流持有 A"的集合 enterWith 进来，
    // 会让它直接被误报成重入。
    independent = Promise.resolve().then(async () => {
      const release = await acquireExclusiveLock(name, { timeoutMs: 3000 });
      await release();
      return "acquired";
    });
    await sleep(80);
  } finally {
    await releaseA();
  }
  assert.equal(await independent, "acquired", "独立任务排队拿到同一把锁（没有假持有标记）");
  assert.equal(await probeExclusiveLock(name), false, "最后锁已释放");
});

test("取得 A 后同步安排的独立任务取别的名字 B：完全不受影响", async (t) => {
  const { name: nameA, keyOf } = await freshLock(t);
  const nameB = keyOf("k2");
  const releaseA = await acquireExclusiveLock(nameA);
  try {
    const independent = Promise.resolve().then(async () => {
      const release = await acquireExclusiveLock(nameB, { timeoutMs: 3000 });
      await release();
      return "acquired";
    });
    assert.equal(await independent, "acquired", "别的名字不受 A 的持有影响");
  } finally {
    await releaseA();
  }
  assert.equal(await probeExclusiveLock(nameA), false);
  assert.equal(await probeExclusiveLock(nameB), false);
});

test("同时持有 A、B，先释放 A 后再取 A 成功（没有集合副本留下的假持有）", async (t) => {
  const { name: nameA, keyOf } = await freshLock(t);
  const nameB = keyOf("k2");
  const releaseA = await acquireExclusiveLock(nameA);
  const releaseB = await acquireExclusiveLock(nameB);
  await releaseA();
  const releaseA2 = await acquireExclusiveLock(nameA, { timeoutMs: 1000 });
  await releaseA2();
  await releaseB();
  assert.equal(await probeExclusiveLock(nameA), false);
  assert.equal(await probeExclusiveLock(nameB), false);
});

test("锁名要求基目录真实路径存在：基目录不在 → 直接抛错，不静默降级成另一把锁", async (t) => {
  const { dir } = await freshLock(t);
  assert.throws(() => exclusiveLockName("test-exclusive-lock", join(dir, "missing-dir"), "k1"),
    (error) => error?.code === "ENOENT");
});
