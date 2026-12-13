import test from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import zlib from "node:zlib";
import { dshSessionSize, readDshTurnUsage } from "../../src/backends/dshSessionUsage.js";

const ID = "11111111-2222-4333-8444-555555555555";
const request = (usage) => ({ type: "assistant/message", data: { text: "正文", usage } });
const END = { type: "turn/end", data: { turn: 1 } };

/** 会话目录夹具：append 一次 = dsh 落盘一次 = 一帧 zstd（可含多行记录）。 */
function session(t) {
  const home = mkdtempSync(join(tmpdir(), "wao-dsh-usage-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const dir = join(home, "sessions", "--D-repo--", ID);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "session.v4.jsonl.zstd");
  const append = (...records) => appendFileSync(file, zlib.zstdCompressSync(Buffer.from(records.map((r) => `${JSON.stringify(r)}\n`).join(""))));
  return { home, file, append, read: (offset) => readDshTurnUsage({ home, sessionId: ID, offset }) };
}

test("dsh 用量：跨帧逐请求求和，首个请求单列", async (t) => {
  const s = session(t);
  s.append({ type: "session" }, request({ inputTokens: 4694, outputTokens: 101, totalTokens: 4795 }));
  s.append(request({ inputTokens: 353, outputTokens: 61, totalTokens: 5022, cacheReadTokens: 4608 }));
  s.append(END);
  assert.deepEqual(await s.read(), {
    tokens: { input: 5047, output: 162, cacheRead: 4608, cacheWrite: 0 },
    firstRequest: { input: 4694, cacheRead: 0 },
  });
});

test("dsh 用量：续接轮只算 offset 之后的请求，并等到本轮 turn/end 落盘", async (t) => {
  const s = session(t);
  s.append(request({ inputTokens: 900, outputTokens: 9 }), END);
  const offset = dshSessionSize(s.home, ID);
  s.append(request({ inputTokens: 10, outputTokens: 2, cacheReadTokens: 800 }));
  setTimeout(() => s.append(request({ inputTokens: 5, outputTokens: 1, cacheReadTokens: 810 }), END), 150);
  assert.deepEqual((await s.read(offset)).tokens, { input: 15, output: 3, cacheRead: 1610, cacheWrite: 0 });
});

test("dsh 用量：没有会话文件、格式不认识、没有用量记录都返回 null", async (t) => {
  const s = session(t);
  assert.equal(dshSessionSize(s.home, ID), 0);
  assert.equal(await s.read(), null);
  s.append(END);
  assert.equal(await s.read(), null);
  appendFileSync(s.file, "not zstd");
  assert.equal(await s.read(), null);
});
