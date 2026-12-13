// src/backends/dshSessionUsage.js
//
// dsh 一轮的 token 用量。ACP 的 session/prompt 响应不带 usage，但 dsh 把每次模型请求的用量写进
// 自己的会话文件（dsh 0.2.2-rc.5 实测：<DSH_HOME>/sessions/<目录>/<sessionId>/session.v4.jsonl.zstd，
// 每次落盘追加一帧 zstd，assistant/message 记录带 data.usage）。inputTokens 不含缓存命中。
//
// 这不是上游承诺的接口：文件找不到、格式变了或本机 Node 没有 zstd 都返回 null，本轮就没有用量
// 事实，不影响运行结果。只取数字，会话正文不留。

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import zlib from "node:zlib";

const SESSION_FILE = "session.v4.jsonl.zstd";
const FLUSH_WAIT_MS = 100;
const FLUSH_POLLS = 20;

/** 会话文件 { path, size }；没有或读不了为 null。home = 子进程实际用的 DSH_HOME。 */
function dshSessionFile(home, sessionId) {
  try {
    const root = join(home, "sessions");
    for (const dir of readdirSync(root)) {
      const path = join(root, dir, sessionId, SESSION_FILE);
      const size = statSync(path, { throwIfNoEntry: false })?.size;
      if (size !== undefined) return { path, size };
    }
  } catch { /* 目录不在或读不了 */ }
  return null;
}

/** 会话文件此刻的字节数（发 prompt 前记下，续接轮据此只读本轮新增的帧）。 */
export function dshSessionSize(home, sessionId) {
  return dshSessionFile(home, sessionId)?.size ?? 0;
}

function recordsFrom(path, offset) {
  const bytes = readFileSync(path);
  const records = [];
  for (let at = offset; at < bytes.length;) {
    const { buffer, engine } = zlib.zstdDecompressSync(bytes.subarray(at), { info: true });
    for (const line of buffer.toString("utf8").split("\n")) if (line.length > 0) records.push(JSON.parse(line));
    at += engine.bytesWritten; // 这一帧占的输入字节数
  }
  return records;
}

const count = (value) => (Number.isFinite(value) ? value : 0);

/** 本轮用量 { tokens, firstRequest }；本轮还没有 turn/end 为 undefined，没有用量记录为 null。 */
function turnUsage(records) {
  if (!records.some((record) => record.type === "turn/end")) return undefined;
  let firstRequest = null;
  const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  for (const { type, data } of records) {
    if (type !== "assistant/message" || !data?.usage) continue;
    firstRequest ??= { input: count(data.usage.inputTokens), cacheRead: count(data.usage.cacheReadTokens) };
    for (const key of Object.keys(tokens)) tokens[key] += count(data.usage[`${key}Tokens`]);
  }
  return firstRequest === null ? null : { tokens, firstRequest };
}

/**
 * 读本轮（offset 之后）的用量，读不到为 null。prompt 响应可能先于最后一次落盘，正读到半帧也会
 * 解析失败，所以有上界地重试到本轮的 turn/end 出现。
 */
export async function readDshTurnUsage({ home, sessionId, offset = 0 }) {
  const file = dshSessionFile(home, sessionId);
  for (let poll = 0; file !== null && poll < FLUSH_POLLS; poll += 1) {
    try {
      const usage = turnUsage(recordsFrom(file.path, offset));
      if (usage !== undefined) return usage;
    } catch { /* 半帧、格式不认识或没有 zstd */ }
    await new Promise((resolve) => setTimeout(resolve, FLUSH_WAIT_MS));
  }
  return null;
}
