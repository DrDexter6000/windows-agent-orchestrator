// test/application/lineageSlotStore.test.js
//
// 第 154 批（决定 0133 修正三·3）：谱系槽写入失败不留残留，且只清自己建的东西。
//   - 写临时文件 / rename 失败（EACCES）→ 删自己的 .tmp-*，自己建的槽目录回收；
//   - 槽忙（没写任何条目）→ 回收自己建的空槽目录，别人的条目与目录不动；
//   - 成功路径照旧（槽目录保留）；
//   - 槽锁 = 命名管道独占锁（TD-398）：不建锁文件、也不建 .locks 锁目录；
//   - 槽存储失败包成 LineageSlotStorageError（message 不变），编程/校验错误原样上抛。
// 失败用 createLineageStore 的 io 注入缝确定性触发；不依赖机器的文件权限。

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdir as fsMkdir, rmdir as fsRmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  LineageSlotStorageError,
  createLineageStore,
  deriveLineageReuseKeyHash,
  releaseLineageFirstTurn,
  resolveLineageFirstTurn,
} from "../../src/application/sessionReuse.js";

const MATERIAL = { laneFingerprint: "lane:0123456789abcdef", roleSha256: "none" };
const BASE = { workspace: "D:/proj", agentId: "coder_hq", rootRunId: "run_b154_store_root", ...MATERIAL };

function withRunDir(fn) {
  const runDir = mkdtempSync(join(tmpdir(), "wao-b154-slot-"));
  return Promise.resolve(fn(runDir)).finally(() => rmSync(runDir, { recursive: true, force: true }));
}
const fsError = (code, syscall) => Object.assign(new Error(`${code}: fixture ${syscall} failure`), { code, syscall });
const leftovers = (runDir) => (existsSync(join(runDir, ".lineage-reuse"))
  ? readdirSync(join(runDir, ".lineage-reuse"), { recursive: true })
  : null);

test("rename 出 EACCES：LineageSlotStorageError（message 不变），自己的 .tmp-* 与自己建的目录都清掉，没有条目", async () => {
  await withRunDir(async (runDir) => {
    const store = createLineageStore(runDir, { rename: async () => { throw fsError("EACCES", "rename"); } });
    await assert.rejects(
      () => resolveLineageFirstTurn({ runDir, runId: "run_b154_store_root", ...BASE, reuseStore: store }),
      (error) => error instanceof LineageSlotStorageError && error.code === "EACCES" && /EACCES: fixture rename failure/.test(error.message),
    );
    assert.equal(leftovers(runDir), null, "槽目录是这次调用建的：失败后整条链回收，没有 .tmp-*、没有 .locks、没有条目");
  });
});

test("rename 出 EACCES 时槽目录已存在（别人的条目在里面）：只清自己的临时文件和自己建的 .locks，别人的条目与目录不动", async () => {
  await withRunDir(async (runDir) => {
    const slotDir = join(runDir, ".lineage-reuse");
    mkdirSync(slotDir, { recursive: true });
    writeFileSync(join(slotDir, "someone-else.json"), "{\"runId\":\"run_other\",\"updatedAt\":1}", "utf8");
    const store = createLineageStore(runDir, { rename: async () => { throw fsError("EACCES", "rename"); } });
    await assert.rejects(
      () => resolveLineageFirstTurn({ runDir, runId: "run_b154_store_root", ...BASE, reuseStore: store }),
      LineageSlotStorageError,
    );
    assert.deepEqual(readdirSync(slotDir), ["someone-else.json"], "只剩别人的条目");
  });
});

test("写临时文件失败（ENOSPC）：同样不留 .tmp-*", async () => {
  await withRunDir(async (runDir) => {
    const seen = [];
    const store = createLineageStore(runDir, {
      writeFile: async (path, ...rest) => {
        // 先真写出一半内容（留下一个临时文件），再失败——清理要把它删掉。
        if (String(path).includes(".tmp-")) {
          writeFileSync(path, "{", "utf8");
          seen.push(String(path));
          throw fsError("ENOSPC", "write");
        }
        const { writeFile } = await import("node:fs/promises");
        return writeFile(path, ...rest);
      },
    });
    await assert.rejects(
      () => resolveLineageFirstTurn({ runDir, runId: "run_b154_store_root", ...BASE, reuseStore: store }),
      (error) => error instanceof LineageSlotStorageError && error.code === "ENOSPC",
    );
    assert.equal(seen.length, 1, "夹具：确实写出过一个临时文件");
    assert.equal(leftovers(runDir), null);
  });
});

test("槽忙（没写任何条目）：回收自己建的空槽目录，别人的条目原样不动；槽目录是别人先建的就保留", async () => {
  await withRunDir(async (runDir) => {
    const slotDir = join(runDir, ".lineage-reuse");
    mkdirSync(slotDir, { recursive: true });
    const keyHash = deriveLineageReuseKeyHash(BASE);
    const file = join(slotDir, `${keyHash}.json`);
    writeFileSync(file, JSON.stringify({ runId: "run_b154_store_child", updatedAt: Date.now() }), "utf8");
    const before = readFileSync(file, "utf8");
    const result = await resolveLineageFirstTurn({ runDir, runId: "run_b154_store_root", ...BASE });
    assert.equal(result.kind, "busy");
    assert.equal(result.activeRunId, "run_b154_store_child");
    assert.equal(readFileSync(file, "utf8"), before);
    assert.deepEqual(readdirSync(slotDir), [`${keyHash}.json`], "没有空的 .locks 目录（管道锁不建目录）");
  });
});

test("成功路径照旧：条目写入、claim 凭据带回；管道锁不建锁目录（TD-398）", async () => {
  await withRunDir(async (runDir) => {
    const result = await resolveLineageFirstTurn({ runDir, runId: "run_b154_store_root", ...BASE });
    assert.equal(result.kind, "first");
    assert.equal(result.routing.mode, "run_lineage");
    assert.deepEqual(result.claim, {
      keyHash: deriveLineageReuseKeyHash(BASE), runId: "run_b154_store_root", previousEntry: null,
    });
    assert.ok(existsSync(join(runDir, ".lineage-reuse", `${result.claim.keyHash}.json`)));
    assert.equal(existsSync(join(runDir, ".lineage-reuse", ".locks")), false, "不再建锁目录/锁文件");
  });
});

test("撤回：槽仍是自己 → 恢复写入前的状态（无前任 = 删除）；已被别人接手 → 不动；撤回自己建出来的目录之外不动", async () => {
  await withRunDir(async (runDir) => {
    const claimed = await resolveLineageFirstTurn({ runDir, runId: "run_b154_store_root", ...BASE });
    const file = join(runDir, ".lineage-reuse", `${claimed.claim.keyHash}.json`);
    assert.equal(await releaseLineageFirstTurn({ runDir, claim: claimed.claim }), true);
    assert.equal(existsSync(file), false);
    assert.equal(await releaseLineageFirstTurn({ runDir, claim: claimed.claim }), false, "再撤一次 = 无操作");
    // 别人接手后撤回不动对方。
    writeFileSync(file, JSON.stringify({ runId: "run_b154_store_child", updatedAt: Date.now() }), "utf8");
    assert.equal(await releaseLineageFirstTurn({ runDir, claim: claimed.claim }), false);
    assert.match(readFileSync(file, "utf8"), /run_b154_store_child/);
    // 有前任条目的撤回：恢复前任。
    const previous = { runId: "run_b154_store_prior", updatedAt: 1 };
    const claimToken = { keyHash: claimed.claim.keyHash, runId: "run_b154_store_root", previousEntry: previous };
    writeFileSync(file, JSON.stringify({ runId: "run_b154_store_root", updatedAt: Date.now() }), "utf8");
    assert.equal(await releaseLineageFirstTurn({ runDir, claim: claimToken }), true);
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), previous);
  });
});

test("只把槽存储失败包成 LineageSlotStorageError：条目损坏算；校验/编程错误原样上抛", async () => {
  await withRunDir(async (runDir) => {
    // 条目损坏（存在但不可解析）= 存储失败。
    const slotDir = join(runDir, ".lineage-reuse");
    mkdirSync(slotDir, { recursive: true });
    writeFileSync(join(slotDir, `${deriveLineageReuseKeyHash(BASE)}.json`), "not json", "utf8");
    await assert.rejects(
      () => resolveLineageFirstTurn({ runDir, runId: "run_b154_store_root", ...BASE }),
      (error) => error instanceof LineageSlotStorageError && /damaged/.test(error.message),
    );
    // 非法 agentId = 校验错误：不是存储失败，不包装。
    await assert.rejects(
      () => resolveLineageFirstTurn({ runDir, runId: "run_b154_store_root", ...BASE, agentId: "Not A Valid Id!" }),
      (error) => !(error instanceof LineageSlotStorageError) && /agentId must be a valid canonical id/.test(error.message),
    );
  });
});

// 复核（第 188 批）：失败清理必须在放锁之前完成。旧顺序（先放锁、再删自己建的空槽目录）
// 有个窗口：同键的下一个持有者 B 在两步之间取到锁并 mkdir，A 随后把目录删掉，B 写临时文件
// 得 ENOENT。下面用屏障把时序钉死：A 的清理会等 B 建目录（旧实现：B 已能取锁 ⇒ 等到；
// 新实现：锁还在 A 手上 ⇒ 等不到），B 的写临时文件在 A 的清理之后才继续。
const sleepMs = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

test("TD-398 复核: 失败清理在放锁之前——同键的下一个持有者不会在清理窗口里被删掉槽目录（ENOENT）", async () => {
  await withRunDir(async (runDir) => {
    const keyHash = deriveLineageReuseKeyHash(BASE);
    let signalCleanupStarted;
    const cleanupStarted = new Promise((resolve) => { signalCleanupStarted = resolve; });
    let signalBDir;
    const bDirCreated = new Promise((resolve) => { signalBDir = resolve; });
    let signalRmdirDone;
    const rmdirDone = new Promise((resolve) => { signalRmdirDone = resolve; });

    const storeA = createLineageStore(runDir, {
      rename: async () => { throw fsError("EACCES", "rename"); },
      rmdir: async (p) => {
        signalCleanupStarted();
        // 旧实现：锁已放，B 会在这 400ms 内建出目录；新实现：锁还在 A 手上，等不到。
        await Promise.race([bDirCreated, sleepMs(400)]);
        await fsRmdir(p).catch(() => {});
        signalRmdirDone();
      },
    });
    const storeB = createLineageStore(runDir, {
      mkdir: async (p, opts) => {
        await fsMkdir(p, opts);
        signalBDir();
        await rmdirDone; // 把 B 写临时文件的时刻推到 A 的清理之后
      },
    });

    const aRejected = assert.rejects(
      () => resolveLineageFirstTurn({ runDir, runId: "run_b154_store_root", ...BASE, reuseStore: storeA }),
      (error) => error instanceof LineageSlotStorageError && error.code === "EACCES",
      "A 按 EACCES 失败",
    );
    const bResult = (async () => {
      await cleanupStarted; // B 只在 A 进入清理后才试着取锁
      return resolveLineageFirstTurn({ runDir, runId: "run_b154_store_childB", ...BASE, reuseStore: storeB });
    })();
    await aRejected;
    const b = await bResult;
    assert.equal(b.kind, "first", "B 拿到 first（没有拿到 ENOENT）");
    assert.ok(existsSync(join(runDir, ".lineage-reuse", `${keyHash}.json`)), "B 的条目落盘");
  });
});
