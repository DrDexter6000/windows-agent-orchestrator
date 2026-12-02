// test/isolation-infra/registryFileWrite.test.js
//
// 生产模块 src/registryFileWrite.js 的单元测试（注册表安全写盘零件：锁/备份/
// 原子替换/无损重写判定）。用例原在 test/migration/registryLaneOverrides.test.js
// （决定 0045 迁移批留下的文件），按被测模块拆出；断言原样，未改内容。
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  registryBackupTempPath,
  rewritesLosslessly,
  sha256OfRaw,
  writeBackupExclusive,
  acquireRegistryWriteLock,
  releaseRegistryWriteLock,
  atomicReplaceRegistryFileSync,
  registryTempPath,
} from "../../src/registryFileWrite.js";

function tempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

test("160 备份不覆盖：同名备份已存在 → 换号；每次备份逐字节等于原文件", () => {
  const dir = tempDir("wao-mig-backup-");
  try {
    const registryPath = join(dir, "agents.json");
    const raw = "{\"agents\":{}}\n";
    writeFileSync(registryPath, raw, "utf8");
    const first = writeBackupExclusive(registryPath, "20260101T000000Z", Buffer.from(raw));
    const second = writeBackupExclusive(registryPath, "20260101T000000Z", Buffer.from(raw));
    assert.notEqual(first, second, "同名已存在时换号");
    assert.ok(first.endsWith("agents.json.bak-20260101T000000Z"));
    assert.ok(second.endsWith("agents.json.bak-20260101T000000Z-1"));
    assert.equal(readFileSync(first, "utf8"), raw, "第一份备份逐字节");
    assert.equal(readFileSync(second, "utf8"), raw, "第二份备份逐字节");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("160 替换前复核：临时文件写好之后、改名之前注册表被改 → 放弃，原文件与那次编辑都还在", () => {
  const dir = tempDir("wao-mig-window-");
  try {
    const registryPath = join(dir, "agents.json");
    writeFileSync(registryPath, "ORIGINAL\n", "utf8");
    let guardRan = false;
    assert.throws(
      () => atomicReplaceRegistryFileSync(registryPath, "MIGRATED\n", {
        beforeRename: () => {
          guardRan = true;
          // 模拟并发编辑：读取侧看到的哈希变了 → 调用方（迁移脚本）放弃替换。
          const now = sha256OfRaw(readFileSync(registryPath, "utf8"));
          if (now !== sha256OfRaw("ORIGINAL\n")) throw new Error("registry changed during run");
          writeFileSync(registryPath, "EXTERNAL_EDIT\n", "utf8");
          throw new Error("registry changed during run");
        },
      }),
      /registry changed during run/,
    );
    assert.equal(guardRan, true, "复核真的跑了（不是跳过）");
    assert.equal(readFileSync(registryPath, "utf8"), "EXTERNAL_EDIT\n", "那次编辑还在（替换未发生）");
    assert.equal(existsSync(registryTempPath(registryPath)), false, "写盘临时文件已清理");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("160 迁移锁：锁在场时第二个写方拿不到锁（写方串行化），释放后可再拿", () => {
  const dir = tempDir("wao-mig-lock-");
  try {
    const registryPath = join(dir, "agents.json");
    writeFileSync(registryPath, "{}\n", "utf8");
    const lockPath = acquireRegistryWriteLock(registryPath);
    let blocked = null;
    try {
      acquireRegistryWriteLock(registryPath);
    } catch (error) {
      blocked = error;
    }
    assert.equal(blocked?.code, "ELOCKED", "第二个写方被锁拒绝（不等待、不抢占）");
    releaseRegistryWriteLock(lockPath);
    const again = acquireRegistryWriteLock(registryPath);
    releaseRegistryWriteLock(again);
    assert.equal(existsSync(lockPath), false, "释放后锁文件不在");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("160 rewritesLosslessly 单元：1e400/1.0/重复键拒绝；制表符/CRLF 空白放行", () => {
  const cases = [
    ['{"a":1,"a":2}', { a: 2 }, false, "重复键"],
    ['{"a":1.0}', JSON.parse('{"a":1.0}'), false, "1.0 改写会变 1"],
    ['{"a":1e400}', JSON.parse('{"a":1e400}'), false, "1e400 溢出"],
    ['{\n\t"a": 1\r\n}', { a: 1 }, true, "制表符/CRLF 只是空白"],
    ['{"a":"\\u0041"}', JSON.parse('{"a":"\\u0041"}'), false, "转义写法不同"],
  ];
  for (const [raw, doc, expected, label] of cases) {
    assert.equal(rewritesLosslessly(raw, doc), expected, label);
  }
});

test("160 fix4：writeBackupExclusive 遇 EEXIST 不删别人的临时文件", () => {
  const dir = tempDir("wao-backup-exist-");
  try {
    const registryPath = join(dir, "agents.json");
    const tmpPath = registryBackupTempPath(registryPath);
    writeFileSync(tmpPath, "FOREIGN", "utf8");
    assert.throws(() => writeBackupExclusive(registryPath, "T1", Buffer.from("x"), {}), (e) => e.code === "EEXIST");
    assert.equal(readFileSync(tmpPath, "utf8"), "FOREIGN", "不是本次调用建的，不能删");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
