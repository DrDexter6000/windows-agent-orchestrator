import test from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import zlib from "node:zlib";
import {
  createDshRequestTracker,
  createDshSessionReader,
  dshSessionSize,
  extractDshModelRequests,
  readDshRecordBatch,
  readDshTurnUsage,
} from "../../src/backends/dshSessionUsage.js";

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

test("第 312 批 dsh 逐请求 decode：step/start 开始、首个 block-start/ chunks 首字、assistant/message 结束", async (t) => {
  const s = session(t);
  s.append({ type: "step/start", time: 1000, data: { turn: 1, step: 1 } });
  s.append({
    type: "assistant/message",
    time: 3000,
    data: {
      usage: { inputTokens: 10, outputTokens: 20 },
      stream: [
        { type: "block-start", time: 1200 },
        { type: "text-chunks", time0: 1250 },
      ],
    },
  });
  const batch = await readDshRecordBatch({ home: s.home, sessionId: ID, offset: 0 });
  const requests = extractDshModelRequests(batch.records, createDshRequestTracker());
  assert.deepEqual(requests, [
    { basis: "decode", outputTokens: 20, generationMs: 1800, firstTokenMs: 200, endedAtMs: 3000 },
  ], "首字优先 block-start / chunks 的最早时刻；generationMs=首字→结束");
});

test("第 312 批 dsh 增量读：从上次偏移继续，跨批次 tracker 保持 step/start；缺字段不发", async (t) => {
  const s = session(t);
  s.append({ type: "step/start", time: 500, data: { step: 7 } });
  const first = await readDshRecordBatch({ home: s.home, sessionId: ID, offset: 0 });
  assert.equal(first.records.length, 1);
  const tracker = createDshRequestTracker();
  assert.deepEqual(extractDshModelRequests(first.records, tracker), []);
  s.append({
    type: "assistant/message",
    time: 2500,
    data: {
      usage: { outputTokens: 33 },
      stream: [{ type: "text-chunks", time0: 900 }],
    },
  });
  const second = await readDshRecordBatch({ home: s.home, sessionId: ID, offset: first.nextOffset });
  assert.equal(second.records.length, 1);
  assert.deepEqual(extractDshModelRequests(second.records, tracker), [
    { basis: "decode", outputTokens: 33, generationMs: 1600, firstTokenMs: 400, endedAtMs: 2500 },
  ]);
  // 未写 stream 时间 / 没有 usage / 没有匹配 start → 不出
  s.append({ type: "assistant/message", time: 3000, data: { usage: { outputTokens: 4 } } });
  const third = await readDshRecordBatch({ home: s.home, sessionId: ID, offset: second.nextOffset });
  assert.deepEqual(extractDshModelRequests(third.records, tracker), []);
});

test("第 312 批修订 dsh 读取器：无行尾换行/相邻帧粘连/半帧尾部都能按偏移推进且不重读", async (t) => {
  const s = session(t);
  const frame = (records, trailingNewline = false) => zlib.zstdCompressSync(
    Buffer.from(records.map((r) => JSON.stringify(r)).join(trailingNewline ? "\n" : "") + (trailingNewline ? "\n" : "")),
  );
  // 两帧都不带行尾换行（夹具漏 newline 时 JSON 不能粘在一起被跳过）
  writeFileSync(s.file, Buffer.concat([
    frame([{ type: "step/start", time: 1000, data: { step: 1 } }]),
    frame([{ type: "assistant/message", time: 2000, data: { usage: { outputTokens: 5 }, stream: [{ type: "block-start", time: 1200 }] } }]),
  ]));
  const first = await readDshRecordBatch({ home: s.home, sessionId: ID, offset: 0 });
  assert.equal(first.records.length, 2, "相邻无换行帧都读到");
  assert.deepEqual(first.records.map((r) => r.type), ["step/start", "assistant/message"]);

  // 尾帧只写一半：前面的完整帧先返回；写完后再从 nextOffset 读到完整帧且不重发前帧
  const endBytes = frame([{ type: "turn/end", data: { turn: 1 } }]);
  const prefix = zlib.zstdCompressSync(Buffer.from(`${JSON.stringify({ type: "assistant/message", time: 4000, data: { usage: { outputTokens: 9 }, stream: [{ type: "text-chunks", time0: 3000 }] } })}\n`));
  writeFileSync(s.file, Buffer.concat([prefix, endBytes.subarray(0, endBytes.length - 3)]));
  const partial = await readDshRecordBatch({ home: s.home, sessionId: ID, offset: 0 });
  assert.equal(partial.records.length, 1, "完整帧已返回");
  assert.equal(partial.records[0].data.usage.outputTokens, 9);
  appendFileSync(s.file, endBytes.subarray(endBytes.length - 3));
  const rest = await readDshRecordBatch({ home: s.home, sessionId: ID, offset: partial.nextOffset });
  assert.deepEqual(rest.records.map((r) => r.type), ["turn/end"], "半帧补完后只补出尾帧，不重读前帧");

  // 同一个有界异步 reader：两次 poll 共用偏移与未读尾部
  const bBytes = zlib.zstdCompressSync(Buffer.from(`${JSON.stringify({ type: "b" })}\n`));
  const cBytes = zlib.zstdCompressSync(Buffer.from(`${JSON.stringify({ type: "c" })}\n`));
  const split = Math.floor(bBytes.length / 2);
  writeFileSync(s.file, Buffer.concat([frame([{ type: "a" }]), bBytes.subarray(0, split)]));
  const reader = createDshSessionReader({ home: s.home, sessionId: ID, offset: 0, chunkBytes: 8 });
  const poll1 = await reader.poll();
  assert.deepEqual(poll1.records.map((r) => r.type), ["a"]);
  appendFileSync(s.file, Buffer.concat([bBytes.subarray(split), cBytes]));
  const all = [];
  for (let i = 0; i < 8; i += 1) {
    const poll = await reader.poll();
    all.push(...poll.records.map((r) => r.type));
    if (!poll.hasMore) break;
  }
  assert.deepEqual(all, ["b", "c"], "后续 poll 补完半帧并继续解析后面的新帧");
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

test("第 312 批修订 dsh 读数完整标记：坏 JSON / 超限解压帧 = 残缺；完整帧 complete=true", async (t) => {
  const s = session(t);
  const frame = (text) => zlib.zstdCompressSync(Buffer.from(text));
  writeFileSync(s.file, frame(`${JSON.stringify({ type: "step/start", time: 1000, data: { step: 1 } })}\n`));
  const ok = await readDshRecordBatch({ home: s.home, sessionId: ID, offset: 0 });
  assert.equal(ok.complete, true);
  assert.equal(ok.damaged, false);

  // 坏 JSON 行不阻断同帧其它可解析记录，但整份读数标残
  writeFileSync(s.file, frame([
    JSON.stringify({ type: "step/start", time: 1000, data: { step: 1 } }),
    '{"broken":}',
    JSON.stringify({ type: "assistant/message", time: 3000, data: { usage: { outputTokens: 10 }, stream: [{ type: "block-start", time: 1200 }] } }),
  ].join("\n") + "\n"));
  const bad = await readDshRecordBatch({ home: s.home, sessionId: ID, offset: 0 });
  assert.equal(bad.damaged, true, "坏 JSON 判残缺");
  assert.equal(bad.complete, false);
  assert.equal(bad.records.length, 2, "可解析记录仍在，由上层只发读全的 model_request");

  // 单次解压输出超上限的帧整体丢弃并标残（不能裁剪文本后继续当完整读）
  const huge = { type: "assistant/message", time: 4000, data: { text: "x".repeat(2 * 1024 * 1024), usage: { outputTokens: 90 } } };
  writeFileSync(s.file, frame(`${JSON.stringify(huge)}\n`));
  const over = await readDshRecordBatch({ home: s.home, sessionId: ID, offset: 0 });
  assert.equal(over.damaged, true, "解压输出超限判残缺");
  assert.equal(over.complete, false);
  assert.equal(over.records.length, 0, "超限帧无记录");
});

test("第 312 批修订 dsh 读取器：读失败回滚到上次完整提交，下一拍重读已解帧不丢记录", async (t) => {
  const s = session(t);
  const frame = (text) => zlib.zstdCompressSync(Buffer.from(text));
  const frame1 = frame(`${JSON.stringify({ type: "a", usage: { outputTokens: 90 } })}\n`);
  const frame2 = frame(`${JSON.stringify({ type: "b", usage: { outputTokens: 3 } })}\n`);
  writeFileSync(s.file, Buffer.concat([frame1, frame2]));
  let failed = false;
  let readCalls = 0;
  const reader = createDshSessionReader({
    home: s.home,
    sessionId: ID,
    offset: 0,
    chunkBytes: frame1.length, // 第一拍先读并解出第一帧，第二帧读取时才 EIO
    openFn: async (path, flags) => {
      const handle = await open(path, flags);
      return {
        stat: (...args) => handle.stat(...args),
        close: (...args) => handle.close(...args),
        async read(...args) {
          readCalls += 1;
          if (!failed && readCalls === 2) {
            failed = true;
            const error = new Error("injected EIO");
            error.code = "EIO";
            throw error;
          }
          return handle.read(...args);
        },
      };
    },
  });
  await assert.rejects(() => reader.poll(), /EIO/);
  assert.equal(reader.position, 0, "失败回滚：偏移不前进");
  const retry = await reader.poll();
  assert.deepEqual(retry.records.map((r) => r.type), ["a", "b"], "重试后第一帧 90 与第二帧 3 一起交付");
  assert.equal(retry.complete, true);
  assert.equal(retry.records.reduce((n, r) => n + r.usage.outputTokens, 0), 93);
});

test("dsh 用量：尾帧半截时前面的完整帧不丢，补齐后拿到完整用量", async (t) => {
  const s = session(t);
  const endBytes = zlib.zstdCompressSync(Buffer.from(`${JSON.stringify(END)}\n`));
  const firstFrame = zlib.zstdCompressSync(Buffer.from(`${JSON.stringify(request({ inputTokens: 7, outputTokens: 3 }))}\n`));
  writeFileSync(s.file, Buffer.concat([firstFrame, endBytes.subarray(0, endBytes.length - 2)]));
  setTimeout(() => appendFileSync(s.file, endBytes.subarray(endBytes.length - 2)), 120);
  const usage = await s.read();
  assert.deepEqual(usage.tokens, { input: 7, output: 3, cacheRead: 0, cacheWrite: 0 });
  assert.deepEqual(usage.firstRequest, { input: 7, cacheRead: 0 });
});

test("dsh 用量：缺失与显式 0 的 cacheReadTokens 均按 0 计（与上游冷启动省略一致）", async (t) => {
  for (const rawUsage of [{ inputTokens: 12, outputTokens: 4 }, { inputTokens: 12, outputTokens: 4, cacheReadTokens: 0 }]) {
    const s = session(t);
    s.append(request(rawUsage), END);
    assert.deepEqual(await s.read(), {
      tokens: { input: 12, output: 4, cacheRead: 0, cacheWrite: 0 },
      firstRequest: { input: 12, cacheRead: 0 },
    });
  }
});
