// test/application/exclusiveLock.test.js
//
// 跨进程独占锁：两个入口的合同与各系统实现的选择。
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
// 真实进程间的互斥/被杀即放由本文件末尾的跨进程用例在当前系统上钉；
// test/transcript/transcript.test.js 另在转录追加锁上钉（同一把锁实现）。
// macOS 分支的纯逻辑用注入的 fs 测（任何系统都能跑）；它的文件独占本身只能在 macOS 上真跑。

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { constants } from "node:fs";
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
import { tryExclusiveLock } from "../../src/platform/exclusiveLockHandle.js";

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

// ── 真实子进程 ──

const LOCK_URL = new URL("../../src/exclusiveLock.js", import.meta.url).href;

/** 在 cwd 里起一个取锁子进程：拿到后执行 onHeld，没拿到打印错误码。 */
function startLockChild(cwd, name, timeoutMs, onHeld) {
  const script = `
    import { acquireExclusiveLock } from ${JSON.stringify(LOCK_URL)};
    try {
      await acquireExclusiveLock(process.argv[1], { timeoutMs: ${timeoutMs} });
      ${onHeld}
    } catch (error) {
      console.log(error.code ?? error.message);
    }
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script, name], {
    cwd, stdio: ["ignore", "pipe", "inherit"], windowsHide: true,
  });
  let out = "";
  child.stdout.on("data", (chunk) => { out += chunk; });
  return { child, output: () => out, closed: once(child, "close").then(() => out.trim()) };
}

// 持锁后再起一个活得比自己久的子进程：锁句柄若被它继承，强杀持有者后锁就放不掉。
const HOLD_AND_SPAWN = `
  const { spawn } = await import("node:child_process");
  const { tmpdir } = await import("node:os");
  const sleeper = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"],
    { cwd: tmpdir(), detached: true, stdio: "ignore", windowsHide: true });
  console.log("in " + sleeper.pid);
  setTimeout(() => {}, 30000);
`;

test("跨进程、不同工作目录同名互斥；持有者被强杀后另一进程立刻拿到", { timeout: 60_000 }, async (t) => {
  const { dir, name } = await freshLock(t);
  const cwdA = await mkdtemp(join(dir, "cwd-a-"));
  const cwdB = await mkdtemp(join(dir, "cwd-b-"));
  const holder = startLockChild(cwdA, name, 5000, HOLD_AND_SPAWN);
  let sleeperPid;
  try {
    await waitUntil(() => holder.output().includes("\n"), "持有者拿到锁", 20_000);
    sleeperPid = Number(/^in (\d+)/.exec(holder.output())?.[1]);
    assert.ok(sleeperPid > 0, `持有者拿到锁（实际输出 ${holder.output()}）`);
    assert.equal(await startLockChild(cwdB, name, 300, 'console.log("in");').closed, "EXCLUSIVE_LOCK_TIMEOUT");

    holder.child.kill("SIGKILL");
    await holder.closed;
    assert.doesNotThrow(() => process.kill(sleeperPid, 0), "持有者起的子进程还活着");
    // 这个子进程拿到后不释放，仍能自己退出：句柄不拖住事件循环。
    assert.equal(await startLockChild(cwdB, name, 1000, 'console.log("in");').closed, "in");
  } finally {
    holder.child.kill("SIGKILL");
    if (sleeperPid) {
      try { process.kill(sleeperPid, "SIGKILL"); } catch { /* 已经退出 */ }
    }
  }
});

// ── src/platform/exclusiveLockHandle.js：按系统选实现；macOS 分支用注入的 fs ──

const UID = 501;
const throwCode = (code) => () => { throw Object.assign(new Error(code), { code }); };
const dirStat = (patch) => () => ({ isDirectory: () => true, uid: UID, mode: 0o40700, ...patch });

/** 一切正常的假 fs；overrides 换掉要测的那一步。calls 记开、关。没有任何删除方法。 */
function fakeMacFs(overrides = {}) {
  const calls = [];
  const fs = {
    mkdirSync: () => {},
    lstatSync: dirStat(),
    openSync: (...args) => { calls.push(["open", ...args]); return 7; },
    futimesSync: () => {},
    fstatSync: () => ({ dev: 1n, ino: 2n }),
    statSync: () => ({ dev: 1n, ino: 2n }),
    closeSync: (fd) => { calls.push(["close", fd]); },
    ...overrides,
  };
  return { fs, calls };
}

const tryMac = (fs) => tryExclusiveLock("wao-lock-x", { platform: "darwin", fs, uid: UID });

test("按系统选实现：win32 命名管道，linux 抽象 socket（补满 sun_path），其它系统报不支持", async () => {
  const paths = [];
  const listen = async (path) => { paths.push(path); throwCode("EADDRINUSE")(); };
  assert.equal(await tryExclusiveLock("wao-lock-x", { platform: "win32", listen }), null);
  assert.equal(await tryExclusiveLock("wao-lock-x", { platform: "linux", listen }), null);
  assert.deepEqual(paths, ["\\\\.\\pipe\\wao-lock-x", "\0wao-lock-x".padEnd(108, ".")]);
  await assert.rejects(
    tryExclusiveLock("wao-lock-x", { platform: "linux", listen: async () => throwCode("EACCES")() }),
    { code: "EACCES" },
  );
  await assert.rejects(tryExclusiveLock("wao-lock-x", { platform: "freebsd", listen }), /unsupported platform freebsd/);
});

test("macOS：固定目录里独占打开锁文件，释放即关句柄", async () => {
  const { fs, calls } = fakeMacFs({ mkdirSync: throwCode("EEXIST") });
  const handle = await tryMac(fs);
  const flags = constants.O_CREAT | constants.O_RDWR | 0x4 | 0x20;
  assert.deepEqual(calls, [["open", "/tmp/wao-locks-501/wao-lock-x", flags, 0o600]]);
  await handle.release();
  assert.deepEqual(calls.at(-1), ["close", 7]);
});

test("macOS：EAGAIN / EWOULDBLOCK 当作被占，其它错误照抛", async () => {
  for (const code of ["EAGAIN", "EWOULDBLOCK"]) {
    assert.equal(await tryMac(fakeMacFs({ openSync: throwCode(code) }).fs), null, code);
  }
  await assert.rejects(tryMac(fakeMacFs({ openSync: throwCode("EACCES") }).fs), { code: "EACCES" });
});

test("macOS：拿到后路径已指向别的文件或被清掉 → 关掉，当作这次没取到", async () => {
  for (const [label, named] of [
    ["ino 不同", { dev: 1n, ino: 3n }],
    ["dev 不同", { dev: 9n, ino: 2n }],
    ["文件已删", undefined],
  ]) {
    const { fs, calls } = fakeMacFs({ statSync: () => named });
    assert.equal(await tryMac(fs), null, label);
    assert.deepEqual(calls.at(-1), ["close", 7], label);
  }
});

test("macOS：锁目录属主不对、是符号链接或权限不是 0700 → 报错拒绝，不开锁文件", async () => {
  for (const [label, patch] of [
    ["属主", { uid: 0 }],
    ["符号链接（lstat 看它不是目录）", { isDirectory: () => false }],
    ["权限", { mode: 0o40755 }],
  ]) {
    const { fs, calls } = fakeMacFs({ lstatSync: dirStat(patch) });
    await assert.rejects(tryMac(fs), /refusing lock directory/, label);
    assert.deepEqual(calls, [], label);
  }
  await assert.rejects(tryMac(fakeMacFs({ mkdirSync: throwCode("EACCES") }).fs), { code: "EACCES" });
});
