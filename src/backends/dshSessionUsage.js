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

/** 会话文件路径；没有时为 null。home = 子进程实际用的 DSH_HOME。 */
function findDshSessionFile(home, sessionId) {
  try {
    const root = join(home, "sessions");
    for (const dir of readdirSync(root)) {
      const path = join(root, dir, sessionId, SESSION_FILE);
      if (statSync(path, { throwIfNoEntry: false })?.isFile()) return path;
    }
  } catch { /* 目录不在或读不了 */ }
  return null;
}

/** 会话文件此刻的字节数（发 prompt 前记下，续接轮据此只读本轮新增的帧）。 */
export function dshSessionSize(home, sessionId) {
  const path = findDshSessionFile(home, sessionId);
  return path === null ? 0 : statSync(path, { throwIfNoEntry: false })?.size ?? 0;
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

/**
 * 本轮（offset 之后）的用量：{ tokens, firstRequest }，读不到为 null。prompt 响应可能先于最后一次
 * 落盘，所以等到本轮的 turn/end 出现（有上界）。
 */
export async function readDshTurnUsage({ home, sessionId, offset = 0 }) {
  const path = findDshSessionFile(home, sessionId);
  if (path === null) return null;
  try {
    for (let poll = 0; poll < FLUSH_POLLS; poll += 1) {
      const records = recordsFrom(path, offset);
      if (records.some((record) => record.type === "turn/end")) {
        const requests = records.filter((record) => record.type === "assistant/message" && record.data?.usage)
          .map(({ data: { usage } }) => ({
            input: count(usage.inputTokens), output: count(usage.outputTokens),
            cacheRead: count(usage.cacheReadTokens), cacheWrite: count(usage.cacheWriteTokens),
          }));
        if (requests.length === 0) return null;
        const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
        for (const request of requests) for (const key of Object.keys(tokens)) tokens[key] += request[key];
        return { tokens, firstRequest: { input: requests[0].input, cacheRead: requests[0].cacheRead } };
      }
      await new Promise((resolve) => setTimeout(resolve, FLUSH_WAIT_MS));
    }
  } catch { /* 格式不认识 / 没有 zstd */ }
  return null;
}
