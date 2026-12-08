// test/application/dashboardLink.test.js
//
// 第 241 批：每个运行目录一个长期链接口令（`#key=`），本机任何浏览器都能用。
//
//   - 口令文件的内容是 32 字节随机数写成 64 位小写十六进制；读回按格式严格校验，缺失 /
//     损坏 / 读失败一律 null（鉴权因此拒绝访问）；
//   - 首次创建用独占创建（wx）：并发产生的口令绝不覆盖——输了就改用对方写下的那份；
//     已存在但损坏同样不覆盖（要换只能显式换口令）；
//   - 换口令 = 同目录临时文件 + 原子改名：换完旧值立刻不认、新值立刻认；不留临时残迹；
//   - 校验先看形状，再读当前文件，比较用 timingSafeEqual。
//
// 真实临时目录：无网络、无子进程。

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readdirSync, readFileSync, writeFileSync, mkdirSync, linkSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";

import {
  LINK_KEY_BYTES,
  LINK_KEY_RE,
  ensureLinkKey,
  inspectLinkKey,
  keyFingerprint,
  newLinkKey,
  readLinkKey,
  rotateLinkKey,
  verifyLinkKey,
} from "../../src/application/dashboardLink.js";

const KEY_A = "a1".repeat(32);
const KEY_B = "b2".repeat(32);

function tmpDir() {
  const dir = mkdtempSync(join(tmpdir(), "wao-dash-link-"));
  return [dir, join(dir, "link.key"), () => rmSync(dir, { recursive: true, force: true })];
}

test("shape: 32 bytes → exactly 64 lowercase hex", () => {
  assert.equal(LINK_KEY_BYTES, 32);
  assert.ok(LINK_KEY_RE.test(KEY_A));
  for (const bad of ["", KEY_A.toUpperCase(), KEY_A.slice(0, 63), `${KEY_A}0`, ` ${KEY_A}`, "zz".repeat(32), null, 5]) {
    assert.equal(LINK_KEY_RE.test(bad), false, String(bad));
  }
  // 默认随机源：每次不同、形状恒对。
  const one = newLinkKey();
  const two = newLinkKey();
  assert.match(one, LINK_KEY_RE);
  assert.match(two, LINK_KEY_RE);
  assert.notEqual(one, two, "crypto-random, not constant");
});

test("read: absent / corrupt / unreadable are all null (fail closed)", () => {
  const [dir, file, done] = tmpDir();
  try {
    assert.equal(readLinkKey(file), null, "no file yet");
    for (const content of [
      "",
      "not-a-key",
      KEY_A.toUpperCase(),
      KEY_A.slice(0, 63),
      `${KEY_A}extra`,
      `${KEY_A}\n${KEY_A}`,
      JSON.stringify({ key: KEY_A }),
    ]) {
      writeFileSync(file, content);
      assert.equal(readLinkKey(file), null, `corrupt content reads as null: ${content.slice(0, 24)}`);
    }
    // 换行/空白包围的合法口令仍按同一形状读取（写入方是原子写，纯属宽容读取）。
    writeFileSync(file, `${KEY_A}\n`);
    assert.equal(readLinkKey(file), KEY_A);
    // 读到的是目录（不是文件）：读失败 → null。
    const asDir = join(dir, "as-dir");
    mkdirSync(asDir);
    assert.equal(readLinkKey(asDir), null, "unreadable file reads as null");
  } finally {
    done();
  }
});

test("verify: the current file decides — right key yes, everything else no", () => {
  const [, file, done] = tmpDir();
  try {
    assert.equal(verifyLinkKey(file, KEY_A), false, "no file: no key ever verifies");
    writeFileSync(file, KEY_A);
    assert.equal(verifyLinkKey(file, KEY_A), true);
    assert.equal(verifyLinkKey(file, KEY_B), false, "a different key is refused");
    assert.equal(verifyLinkKey(file, KEY_A.slice(0, 63)), false, "a short value is refused before any compare");
    assert.equal(verifyLinkKey(file, KEY_A.toUpperCase()), false, "shape is checked first");
    assert.equal(verifyLinkKey(file, ""), false);
    assert.equal(verifyLinkKey(file, null), false);
    assert.equal(verifyLinkKey(file, 123), false);
    // 文件被改坏：拒绝访问（不猜）。
    writeFileSync(file, "garbage");
    assert.equal(verifyLinkKey(file, KEY_A), false, "a broken file refuses even the previously right key");
  } finally {
    done();
  }
});

test("ensure: creates on first use, keeps an existing key, and NEVER overwrites a concurrently created one", () => {
  const [, file, done] = tmpDir();
  try {
    const first = ensureLinkKey(file);
    assert.equal(first.ok, true);
    assert.equal(first.created, true);
    assert.match(first.key, LINK_KEY_RE);
    assert.equal(readLinkKey(file), first.key, "the key is stored as plain 64 hex");

    // 再调用：读到已有的那一份，不覆盖、不换。
    const again = ensureLinkKey(file);
    assert.deepEqual(again, { ok: true, key: first.key, created: false });
    assert.equal(readFileSync(file, "utf8"), first.key);

    // 并发创建：随机源返回之前，对方已经把我的口令写下了——独占创建失败，改用对方那份，
    // 文件一个字节都不动。
    const rivalFile = join(tmpDir()[0], "link.key");
    const rival = ensureLinkKey(rivalFile, {
      randomBytesFn: (size) => {
        writeFileSync(rivalFile, KEY_B, { flag: "wx" });
        return Buffer.alloc(size, 0x11);
      },
    });
    assert.deepEqual(rival, { ok: true, key: KEY_B, created: false }, "the rival's key wins; the loser adopts it");
    assert.equal(readFileSync(rivalFile, "utf8"), KEY_B, "the concurrent key was not overwritten");

    // 已存在但损坏：不覆盖，如实报出来（要修只能显式换口令）。
    writeFileSync(file, "half-writt");
    const corrupt = ensureLinkKey(file);
    assert.deepEqual(corrupt, { ok: false, reason: "corrupt" });
    assert.equal(readFileSync(file, "utf8"), "half-writt", "a corrupt key file is never silently replaced");

    // 读取出错（不是"读到了坏内容"）：报 unreadable，让调用方重试，绝不换口令。
    const asDir = join(tmpDir()[0], "as-dir");
    mkdirSync(asDir);
    assert.deepEqual(ensureLinkKey(asDir), { ok: false, reason: "unreadable" });
  } finally {
    done();
  }
});

test("inspect: absent / ok / corrupt / unreadable are four different answers (only a READ succeeded but bad content is corrupt)", () => {
  const [dir, file, done] = tmpDir();
  try {
    assert.deepEqual(inspectLinkKey(file), { status: "absent" }, "no file yet (ENOENT)");
    writeFileSync(file, KEY_A);
    assert.deepEqual(inspectLinkKey(file), { status: "ok", key: KEY_A });
    writeFileSync(file, "half-writt");
    assert.deepEqual(inspectLinkKey(file), { status: "corrupt" }, "read OK, content bad = corrupt (repairable)");
    const asDir = join(dir, "as-dir");
    mkdirSync(asDir);
    assert.deepEqual(inspectLinkKey(asDir), { status: "unreadable" }, "a READ ERROR is NOT corruption (no key rotation)");
  } finally {
    done();
  }
});

test("fingerprint: sha256(key) first 16 hex — proves a record belongs to the current key without storing it", () => {
  const fp = keyFingerprint(KEY_A);
  assert.match(fp, /^[0-9a-f]{16}$/);
  assert.equal(keyFingerprint(KEY_A), fp, "stable");
  assert.notEqual(keyFingerprint(KEY_B), fp, "different keys, different fingerprints");
  assert.equal(fp, createHash("sha256").update(KEY_A).digest("hex").slice(0, 16));
  assert.throws(() => keyFingerprint("not-a-key"), /key/);
});

test("rotate: the commit is aborted when the launcher no longer holds the launch lock (old key stays, no temp)", () => {
  const [dir, file, done] = tmpDir();
  try {
    writeFileSync(file, KEY_A);
    assert.throws(
      () => rotateLinkKey(file, { randomBytesFn: () => Buffer.alloc(32, 0xb2), assertCommit: () => { throw Object.assign(new Error("lock lost"), { code: "LOCK_LOST" }); } }),
      (error) => error.code === "LOCK_LOST",
    );
    assert.equal(readLinkKey(file), KEY_A, "the old key is still in place");
    assert.deepEqual(readdirSync(dir), ["link.key"], "no temporary residue");
    // 锁还在自己手里：照常提交。
    const { key } = rotateLinkKey(file, { randomBytesFn: () => Buffer.alloc(32, 0xb2), assertCommit: () => true });
    assert.equal(key, KEY_B);
    assert.equal(readLinkKey(file), KEY_B);
  } finally {
    done();
  }
});

test("first creation publishes an ALREADY COMPLETE file (temp + non-overwriting link, like the launch lock)", () => {
  const [dir, file, done] = tmpDir();
  try {
    const seen = [];
    const result = ensureLinkKey(file, {
      io: {
        linkSync: (from, to) => {
          seen.push({ targetExists: existsSync(to), tmpContent: readFileSync(from, "utf8") });
          return linkSync(from, to);
        },
      },
    });
    assert.equal(result.ok, true);
    assert.equal(seen.length, 1, "the publish step ran once");
    assert.equal(seen[0].targetExists, false, "the target is invisible until the complete content is ready");
    assert.match(seen[0].tmpContent, LINK_KEY_RE, "the temp file holds the complete key");
    assert.equal(readLinkKey(file), result.key);
    assert.deepEqual(readdirSync(dir), ["link.key"], "no temp residue");
  } finally {
    done();
  }
});

test("concurrent creation: a rival who published first is adopted complete — never overwritten, never half-read", () => {
  const [dir, file, done] = tmpDir();
  try {
    const RIVAL = "22".repeat(32);
    const mine = ensureLinkKey(file, {
      randomBytesFn: (size) => {
        // 在"我"开始发布之前，对方已经完整发布了自己的口令（发布原子可见，不存在半写）。
        const rival = ensureLinkKey(file, { randomBytesFn: () => Buffer.alloc(32, 0x22) });
        assert.equal(rival.ok, true);
        assert.equal(rival.key, RIVAL);
        return Buffer.alloc(size, 0x33);
      },
    });
    assert.deepEqual(mine, { ok: true, key: RIVAL, created: false }, "the loser adopts the winner's complete key");
    assert.equal(readFileSync(file, "utf8"), RIVAL);
    assert.deepEqual(readdirSync(dir), ["link.key"], "no temp residue from either creator");
  } finally {
    done();
  }
});

test("rotate: atomic replace — the old key stops working the moment the new one is in place, no temp residue", () => {
  const [dir, file, done] = tmpDir();
  try {
    writeFileSync(file, KEY_A);
    const { key } = rotateLinkKey(file, { randomBytesFn: () => Buffer.alloc(32, 0xb2) });
    assert.equal(key, KEY_B, "the injected entropy decides the new key");
    assert.equal(readLinkKey(file), KEY_B, "the file now holds the new key");
    assert.equal(verifyLinkKey(file, KEY_A), false, "the old key is dead");
    assert.equal(verifyLinkKey(file, KEY_B), true, "the new key works");
    assert.deepEqual(readdirSync(dir), ["link.key"], "no temporary file is left behind");

    // 换口令不依赖文件先存在。
    const freshFile = join(dir, "fresh.key");
    const made = rotateLinkKey(freshFile, { randomBytesFn: () => Buffer.alloc(32, 0xcc) });
    assert.equal(made.key, "cc".repeat(32));
    assert.equal(readLinkKey(freshFile), made.key);
    // 临时文件与目标同目录（只在已核验 ACL 的目录里创建）。
    assert.deepEqual(readdirSync(dir).sort(), ["fresh.key", "link.key"]);
  } finally {
    done();
  }
});
