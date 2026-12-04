// test/registry-roles/reliabilityArgs.test.js
//
// 2026-09-17 friction 批次 1（f1）dry 钉：reliability 入口参数解析纯函数。
// 事故背景：旧 getArg 纯查表，传 --help 被静默当"无参数"直接跑全量认证
// 矩阵（真实 token 损耗）。本文件钉住：帮助路径、未知/缺值/重复/裸位置
// 参数全部拒绝、合法调用逐字段解析——不跑真实 provider（纯函数 dry 测试，
// containmentEvidence.mjs ↔ reliabilityDelta.test.js 同款先例）。

import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseReliabilityArgs, USAGE } from "../../scripts/reliability/args.mjs";
// 第 219 批（TD-370）：入口启动预检——并发实例槽（真实命名管道锁，不是 mock）。
import {
  RELIABILITY_SLOT_COUNT,
  acquireReliabilitySlot,
  clearDirectoryContents,
  prepareSlotDirectory,
  reliabilitySlotDir,
  reliabilitySlotResidueLine,
  reliabilitySlotsBusyLine,
  slotPathOccupiedLine,
} from "../../scripts/reliability/slots.mjs";

test("f1: --help / -h → help 路径，零消耗退出", () => {
  assert.equal(parseReliabilityArgs(["--help"]).help, true);
  assert.equal(parseReliabilityArgs(["-h"]).help, true);
  assert.equal(parseReliabilityArgs(["--agent", "auditor", "--help"]).help, true);
});

test("f1: 未知 flag 拒绝（事故复现：--help 旧版被静默吞掉跑全量）", () => {
  for (const bad of ["--agents", "--help-me", "--verbose"]) {
    const r = parseReliabilityArgs([bad]);
    assert.equal(r.help, false);
    assert.match(r.error, /unknown option/);
  }
});

test("f1: 缺值 / 值像 flag / 重复 / 裸位置参数全部拒绝", () => {
  assert.match(parseReliabilityArgs(["--agent"]).error, /requires a value/);
  assert.match(parseReliabilityArgs(["--agent", "--profile"]).error, /requires a value/);
  assert.match(parseReliabilityArgs(["--agent", "a", "--agent", "b"]).error, /duplicate/);
  assert.match(parseReliabilityArgs(["auditor"]).error, /positional/);
  assert.match(parseReliabilityArgs([42]).error, /positional|argv/);
});

test("f1: 合法调用逐字段解析（增量形态）", () => {
  const r = parseReliabilityArgs(["--agent", "auditor", "--profile", "delta", "--wait-timeout", "300000"]);
  assert.equal(r.help, false);
  assert.equal(r.error, null);
  assert.deepEqual(r.values, {
    agent: "auditor",
    profile: "delta",
    "wait-timeout": "300000",
  });
});

test("f1: 空参数=全量意图合法（调用方负责提示成本），USAGE 含关键用法", () => {
  const r = parseReliabilityArgs([]);
  assert.equal(r.help, false);
  assert.equal(r.error, null);
  assert.deepEqual(r.values, {});
  assert.ok(USAGE.includes("--agent") && USAGE.includes("--profile") && USAGE.includes("消耗 token"));
});

// TD-318（二）：入口读 registry 的解析失败只报固定文案 + 行列号——V8 报错自带
// 源文本片段，顶层抛出走 Node 的未捕获输出也不带 registry 原文。静态钉（不
// 启动真实认证）；读运行产生的汇总数据（summaryPath）仍走 JSON.parse。
test("TD-318（二）结构钉: registry 读取走 safeJsonParse；运行数据 JSON.parse 不动", () => {
  const entry = readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), "..", "..", "scripts", "run-reliability.mjs"),
    "utf8",
  );
  // 第 160 批：读取收敛到 readRegistry（安全解析在它内部）。
  assert.match(
    entry,
    /await readRegistry\(REGISTRY, loadLanesConfig\(\)\)/,
    "registry 读取走合成器（安全解析在 readRegistry 内部）",
  );
  assert.match(
    entry,
    /JSON\.parse\(readFileSync\(summaryPath, "utf8"\)\)/,
    "汇总数据（运行产物）不走安全解析",
  );
});

// ════ 第 219 批（TD-370）：可靠性门的并发实例槽 ════
//
// 事故形态：单个 scripts/reliability-tmp 既当 worker 的 --cwd 又放哨兵文件，收尾
// 整个删除重建。两个实例同时跑 → 哨兵互相覆盖，先结束的删掉另一个还在用的目录。
// 根修：根目录永不删除；每实例在根下取一个槽（命名管道锁，进程退出/被杀自动
// 释放），哨兵与 --cwd 都落自己的槽；四个都忙 = 拒跑（零 case）。
// 本组用真实锁与 os.tmpdir() 下的真实目录（不碰真实的 scripts/reliability-tmp/）。

function withTempRoot(prefix) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

async function releaseAll(held) {
  for (const handle of held.splice(0)) {
    try { await handle?.release(); } catch { /* 已释放 */ }
  }
}

test("第 219 批（TD-370）: 两个实例拿到不同槽——哨兵/--cwd 不再共用一个目录", async () => {
  const { root, cleanup } = withTempRoot("wao-reliability-slot-");
  const held = [];
  try {
    const first = await acquireReliabilitySlot({ rootDir: root });
    held.push(first);
    const second = await acquireReliabilitySlot({ rootDir: root });
    held.push(second);
    assert.ok(first && second, "两个实例都取到槽");
    assert.equal(first.slot, 1, "第一个实例取 slot-1（依次试，取第一个空闲的）");
    assert.equal(second.slot, 2, "第二个实例取 slot-2");
    assert.notEqual(first.dir, second.dir, "两个实例的槽目录必须不同");
    assert.equal(first.dir, join(root, "slot-1"));
    assert.equal(second.dir, join(root, "slot-2"));
    // 开跑前的清空：建槽目录、保留目录本身。
    assert.deepEqual(clearDirectoryContents(first.dir), []);
    assert.equal(existsSync(first.dir), true, "清空内容后槽目录仍在（worker 会话的 cwd 不能消失）");
    assert.equal(existsSync(root), true, "根目录保留（永不删除）");
  } finally {
    await releaseAll(held);
    cleanup();
  }
});

test("第 219 批（TD-370）: 四个槽都被占 → 第五个拒跑；放掉一个立刻能再取", async () => {
  const { root, cleanup } = withTempRoot("wao-reliability-slot-busy-");
  const held = [];
  try {
    for (let i = 0; i < RELIABILITY_SLOT_COUNT; i += 1) {
      const handle = await acquireReliabilitySlot({ rootDir: root });
      assert.ok(handle, `第 ${i + 1} 个实例取到槽`);
      held.push(handle);
    }
    assert.deepEqual(held.map((h) => h.slot), [1, 2, 3, 4], "槽按顺序分给四个实例");
    const started = Date.now();
    const fifth = await acquireReliabilitySlot({ rootDir: root });
    assert.equal(fifth, null, "槽全被占时第五个实例拿不到槽（调用方据此拒跑、零 case）");
    assert.ok(Date.now() - started < 2000, "拒跑判定要快（每槽 50ms 预算，不排队等满默认 30s）");
    const line = reliabilitySlotsBusyLine(RELIABILITY_SLOT_COUNT);
    assert.match(line, /已有 4 个可靠性门实例在跑/, "固定一句拒跑说明");
    assert.doesNotMatch(line, /\n/, "只打印一行");
    // 锁是唯一的门：放掉一个槽，下一个实例立刻能取到（进程退出/被杀时系统自动释放）。
    await held.pop().release();
    const again = await acquireReliabilitySlot({ rootDir: root });
    held.push(again);
    assert.equal(again?.slot, 4, "放出的槽立即可复用");
  } finally {
    await releaseAll(held);
    cleanup();
  }
});

test("第 219 批（TD-370）: 槽目录只清内容不清目录（上个持有者被强杀后开跑前也能清）", () => {
  const { root, cleanup } = withTempRoot("wao-reliability-slot-clear-");
  try {
    const slotDir = reliabilitySlotDir(root, 3);
    // 上一个持有者被强杀：目录里留着哨兵与 drill 残渣。
    mkdirSync(join(slotDir, "runs"), { recursive: true });
    writeFileSync(join(slotDir, "sent_a.txt"), "STALE_SENTINEL");
    writeFileSync(join(slotDir, "runs", "leftover.jsonl"), "{}\n");
    assert.deepEqual(clearDirectoryContents(slotDir), [], "清空成功");
    assert.deepEqual(readdirSync(slotDir), [], "内容清空（不积累残渣）");
    assert.equal(existsSync(slotDir), true, "槽目录本身保留");
    assert.equal(existsSync(root), true, "根目录保留");
    // 目录不存在时同样安全（首次启动）：建出来并返回空失败集。
    assert.deepEqual(clearDirectoryContents(reliabilitySlotDir(root, 4)), []);
  } finally {
    cleanup();
  }
});

// —— 第 219 批续修（第二席会审）：开跑前清不干净就拒跑 / 槽路径被普通文件占了 ——

test("第 219 批续修（TD-370）: 开跑前清空有残留（注入清理返回残留）→ 拒跑判定 + 残留/槽路径说明", () => {
  const { root, cleanup } = withTempRoot("wao-reliability-slot-residue-");
  try {
    const slotDir = reliabilitySlotDir(root, 1);
    // 注入清理函数：模拟上一轮残留（如半个 .git）清不掉。
    const prepared = prepareSlotDirectory(slotDir, { clear: () => [".git", "sent_a.txt"] });
    assert.equal(prepared.ok, false, "有残留 ≠ 准备好");
    assert.deepEqual(prepared.residue, [".git", "sent_a.txt"], "残留条目名原样报出（注入缝生效）");
    const line = reliabilitySlotResidueLine(slotDir, prepared.residue);
    assert.ok(line.includes(slotDir), "说明行带槽路径");
    assert.match(line, /\.git/, "说明行带残留条目名");
    assert.match(line, /拒跑，不跑任何 case/);
    // 清得干净 = 准备好（正常路径不受影响）。
    assert.deepEqual(prepareSlotDirectory(slotDir), { ok: true, residue: [] });
  } finally {
    cleanup();
  }
});

test("第 219 批续修（TD-370）: slot-1 被普通文件占用 → 跳过并说明一行，取到 slot-2", async () => {
  const { root, cleanup } = withTempRoot("wao-reliability-slot-occupied-");
  const held = [];
  try {
    const blocked = reliabilitySlotDir(root, 1);
    writeFileSync(blocked, "not a directory\n");
    const warnings = [];
    const handle = await acquireReliabilitySlot({ rootDir: root, warn: (line) => warnings.push(line) });
    held.push(handle);
    assert.equal(handle?.slot, 2, "普通文件占位的槽不能 mkdir（ENOTDIR），跳过它取下一个");
    assert.equal(handle.dir, reliabilitySlotDir(root, 2));
    assert.equal(warnings.length, 1, "跳过槽时说明一行");
    assert.match(warnings[0], /slot-1/);
    assert.match(warnings[0], /跳过这个槽/);
    assert.equal(slotPathOccupiedLine(blocked), warnings[0], "说明行由纯函数成形");
    assert.equal(existsSync(blocked), true, "占位文件原样不动（不是我们的东西）");
  } finally {
    await releaseAll(held);
    cleanup();
  }
});

test("第 219 批（TD-370）源级钉: 入口先取槽再跑；槽全忙非零退出且零 case；根/槽目录永不整体删除", () => {
  const entry = readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), "..", "..", "scripts", "run-reliability.mjs"),
    "utf8",
  );
  const acquireAt = entry.indexOf("acquireReliabilitySlot({ rootDir: TMP_ROOT })");
  assert.ok(acquireAt > 0, "入口取实例槽");
  // 槽全占 → 非零退出（一个 case 都不跑）。
  assert.match(
    entry,
    /if \(!RELIABILITY_SLOT\) \{\s*console\.error\(reliabilitySlotsBusyLine\(RELIABILITY_SLOT_COUNT\)\);\s*process\.exit\(2\);\s*\}/s,
    "槽全占时按固定文案报错并非零退出",
  );
  const refuseAt = entry.indexOf("if (!RELIABILITY_SLOT)");
  assert.ok(acquireAt < refuseAt);
  assert.ok(
    refuseAt < entry.indexOf('writeFileSync(join(TMP_DIR, "sent_a.txt")'),
    "拒跑在写哨兵之前（不跑任何 case）",
  );
  assert.ok(refuseAt < entry.indexOf("for (const tc of MATRIX)"), "拒跑在矩阵循环之前");
  // 所有原来共用 TMP_DIR 的地方都改指本实例槽目录（哨兵、worker --cwd、drills tmpDir）。
  assert.match(entry, /const TMP_DIR = RELIABILITY_SLOT\.dir;/, "TMP_DIR = 本实例槽目录");
  assert.match(entry, /tmpDir: TMP_DIR,/, "drills 注入的 tmpDir 也是槽目录");
  assert.match(entry, /"--cwd", TMP_DIR,/, "worker 的 --cwd 也是槽目录");
  // 根目录/槽目录永不整体删除：入口不再有任何 rmSync 调用（开跑前与收尾都只清空内容）。
  assert.doesNotMatch(
    entry,
    /(?:^|\n)[ \t]*rmSync[ \t]*\(/,
    "入口不得整体删除根目录/槽目录（只清空内容，目录必须留下）",
  );
  // 续修：开跑前清空槽目录的返回值不再丢掉——有残留就打印槽路径+条目名并拒跑（零 case）。
  assert.match(entry, /prepareSlotDirectory\(RELIABILITY_SLOT\.dir\)/, "开跑前先准备自己的槽");
  assert.match(
    entry,
    /if \(!SLOT_PREPARATION\.ok\) \{\s*console\.error\(reliabilitySlotResidueLine\(RELIABILITY_SLOT\.dir, SLOT_PREPARATION\.residue\)\);\s*process\.exit\(2\);\s*\}/s,
    "清不干净 → 说明 + 非零退出",
  );
  assert.ok(refuseAt < entry.indexOf('writeFileSync(join(TMP_DIR, "sent_a.txt")'), "拒跑在写哨兵之前");
  const residueExitAt = entry.indexOf("reliabilitySlotResidueLine(RELIABILITY_SLOT.dir");
  assert.ok(residueExitAt > 0);
  assert.ok(residueExitAt < entry.indexOf("for (const tc of MATRIX)"), "残留拒跑在矩阵循环之前（零 case）");
  assert.match(entry, /clearDirectoryContents\(TMP_DIR\)/, "收尾只清空本槽内容");
});
