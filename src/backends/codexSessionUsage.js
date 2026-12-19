// src/backends/codexSessionUsage.js
//
// codex 一轮里每次模型请求的生成速度。codex 把会话过程追加到自己的会话文件
// <CODEX_HOME>/sessions/YYYY/MM/DD/rollout-<本地时间>-<thread id>.jsonl（codex 0.178 实测，
// 每行一个 JSON 对象，开头的键依次是 timestamp / ordinal / type / payload）：
//   - event_msg / task_started：一次请求的候选起点（行时间戳）
//   - response_item / custom_tool_call_output、function_call_output：工具输出，之后的请求从它开始
//   - token_usage_record：一次请求结束，payload.usage.output_tokens 是该请求的生成量
//     （reasoning 已含在内），行时间戳是完成时刻
//   - event_msg / task_complete：本轮结束（终局等它确认会话文件已追上事件流）
// 一次请求：起点 = task_started 或上一条工具输出；终点 = token_usage_record；差值 > 0 才产出
// `{ basis: "step", outputTokens, generationMs, endedAtMs }`。没有起点（或上一条 usage 之后
// 还没有新起点）的 usage 不产出。
//
// 这不是上游承诺的接口：文件找不到、格式变了、打不开都只意味着没有记录，不影响运行结果。
// 只读 spawn 之后新增的字节（续接轮从 spawn 前的文件大小起读）；异步分块、内存有界。整份会话
// 很长、单行可能有几 MB：当前行只留一段有上限的缓冲，超出部分丢弃并标记 cut；到换行时
// 只看前 2 KB 的行头，只有未 cut 的 token_usage_record 行才 JSON.parse，其它行一律丢弃，
// 不留、不记日志；没写完的尾行留到下一次读。

import { readdirSync, statSync } from "node:fs";
import { open, readdir } from "node:fs/promises";
import { join } from "node:path";

const SESSIONS_DIR = "sessions";
const READ_CHUNK_BYTES = 64 * 1024;
const MAX_POLL_BYTES = 4 * 1024 * 1024;
const MAX_HEAD_BYTES = 512;
const MAX_LINE_BYTES = 64 * 1024;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEAD_RE = /^\s*\{\s*"timestamp"\s*:\s*"([^"]*)"\s*(?:,\s*"ordinal"\s*:\s*-?\d+\s*)?,\s*"type"\s*:\s*"([^"]*)"/;
const PAYLOAD_TYPE_RE = /"payload"\s*:\s*\{\s*"type"\s*:\s*"([^"]*)"/;
const TOOL_OUTPUT_PAYLOAD_TYPES = new Set(["custom_tool_call_output", "function_call_output"]);

const finiteMs = (value) => (typeof value === "number" && Number.isFinite(value) ? value : null);

function parseTimestamp(value) {
  if (typeof value !== "string" || value.length === 0) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/** UUIDv7 的前 48 位是创建时刻（epoch ms）；不是 UUID 或时间不合理 → null。 */
function threadCreatedAtMs(threadId) {
  if (typeof threadId !== "string" || !UUID_RE.test(threadId)) return null;
  const ms = Number.parseInt(threadId.slice(0, 8) + threadId.slice(9, 13), 16);
  return Number.isSafeInteger(ms) && ms > 0 ? ms : null;
}

/** 创建时刻的本地日历日，以及它的前一天、后一天（YYYY/MM/DD）。 */
function candidateDayParts(ms) {
  const day = new Date(ms);
  if (Number.isNaN(day.getTime())) return [];
  const year = day.getFullYear();
  const month = day.getMonth();
  const date = day.getDate();
  return [-1, 0, 1].map((delta) => {
    const d = new Date(year, month, date + delta);
    return [
      String(d.getFullYear()).padStart(4, "0"),
      String(d.getMonth() + 1).padStart(2, "0"),
      String(d.getDate()).padStart(2, "0"),
    ];
  });
}

function candidateSessionDirs(home, threadId) {
  if (typeof home !== "string" || home.length === 0) return [];
  const ms = threadCreatedAtMs(threadId);
  if (ms === null) return [];
  const root = join(home, SESSIONS_DIR);
  return candidateDayParts(ms).map(([year, month, date]) => join(root, year, month, date));
}

function findRolloutFileName(names, threadId) {
  if (!Array.isArray(names)) return null;
  const suffix = "-" + threadId.toLowerCase() + ".jsonl";
  const sorted = [...names].sort();
  return sorted.find((name) => {
    if (typeof name !== "string") return false;
    const lower = name.toLowerCase();
    return lower.startsWith("rollout-") && lower.endsWith(suffix);
  }) ?? null;
}

function rolloutFileIn(dir, names, threadId) {
  const name = findRolloutFileName(names, threadId);
  return name === null ? null : join(dir, name);
}

/** 续接轮 spawn 前记下的会话文件字节数（找不到/读不了为 0）；仅查 UUIDv7 当天与前后两天的目录。 */
export function codexSessionSize(home, threadId) {
  try {
    for (const dir of candidateSessionDirs(home, threadId)) {
      let names;
      try {
        names = readdirSync(dir);
      } catch {
        continue;
      }
      const file = rolloutFileIn(dir, names, threadId);
      if (file === null) continue;
      const info = statSync(file, { throwIfNoEntry: false });
      if (info && info.isFile()) return info.size;
    }
  } catch { /* 目录不在或读不了 */ }
  return 0;
}

async function findSessionFile(home, threadId) {
  for (const dir of candidateSessionDirs(home, threadId)) {
    let names;
    try {
      names = await readdir(dir);
    } catch {
      continue;
    }
    const file = rolloutFileIn(dir, names, threadId);
    if (file !== null) return file;
  }
  return null;
}

// ===== 当前行缓冲与行头分类 =====

function classifyLineHead(head) {
  const headMatch = HEAD_RE.exec(head);
  if (!headMatch) return null;
  const timestamp = headMatch[1];
  const type = headMatch[2];
  if (type === "token_usage_record") return { kind: "usage" };
  if (type !== "event_msg" && type !== "response_item") return null;
  const payload = PAYLOAD_TYPE_RE.exec(head);
  if (!payload) return null;
  const payloadType = payload[1];
  if (type === "event_msg") {
    if (payloadType === "task_started") return { kind: "event", recordType: "start", timestamp };
    if (payloadType === "task_complete") return { kind: "event", recordType: "complete", timestamp };
    return null;
  }
  if (!TOOL_OUTPUT_PAYLOAD_TYPES.has(payloadType)) return null;
  return { kind: "event", recordType: "tool_output", timestamp };
}

function pushLineBytes(line, chunk) {
  if (line.cut) return;
  line.buf = Buffer.concat([line.buf, chunk.subarray(0, MAX_LINE_BYTES + 1 - line.buf.length)]);
  // 用量行之外只要行头：行头读够就丢掉其余字节，会话正文不留在内存里。
  const usage = classifyLineHead(line.buf.subarray(0, MAX_HEAD_BYTES).toString("utf8"))?.kind === "usage";
  const keep = usage ? MAX_LINE_BYTES : MAX_HEAD_BYTES;
  if (line.buf.length <= keep) return;
  line.buf = Buffer.from(line.buf.subarray(0, MAX_HEAD_BYTES));
  line.cut = true;
}

function finishLine(line, records) {
  if (line.buf.length > 0) {
    const head = line.buf.subarray(0, MAX_HEAD_BYTES).toString("utf8");
    const classified = classifyLineHead(head);
    if (classified?.kind === "event") {
      records.push({ type: classified.recordType, atMs: parseTimestamp(classified.timestamp) });
    } else if (classified?.kind === "usage" && !line.cut) {
      try {
        const obj = JSON.parse(line.buf.toString("utf8").replace(/\r$/, ""));
        if (obj && typeof obj === "object" && obj.type === "token_usage_record") {
          const usage = obj.payload && typeof obj.payload === "object" ? obj.payload.usage : null;
          const rawOutput = usage && typeof usage === "object" ? usage.output_tokens : undefined;
          const outputTokens = typeof rawOutput === "number" && Number.isFinite(rawOutput) && rawOutput >= 0
            ? rawOutput
            : null;
          records.push({ type: "usage", atMs: parseTimestamp(obj.timestamp), outputTokens });
        }
      } catch { /* 坏 JSON 行：忽略 */ }
    }
  }
  line.buf = Buffer.alloc(0);
  line.cut = false;
}

function consumeBytes(line, chunk, records) {
  let offset = 0;
  while (offset < chunk.length) {
    const newline = chunk.indexOf(0x0a, offset);
    if (newline === -1) {
      pushLineBytes(line, chunk.subarray(offset));
      return;
    }
    pushLineBytes(line, chunk.subarray(offset, newline));
    finishLine(line, records);
    offset = newline + 1;
  }
}

/**
 * 有界异步增量读取器：从 offset 起只读新字节。threadId 可以是字符串或读取函数（新会话的
 * thread id 由解析器在 thread.started 之后才给出，首次 poll 时再解析）。
 */
export function createCodexSessionReader({ home, threadId = null, offset = 0 } = {}) {
  let filePath = null;
  let position = Number.isFinite(offset) && offset > 0 ? Math.floor(offset) : 0;
  const line = { buf: Buffer.alloc(0), cut: false };

  const resolveThreadId = () => {
    const value = typeof threadId === "function" ? threadId() : threadId;
    return typeof value === "string" && UUID_RE.test(value) ? value : null;
  };

  return {
    async poll() {
      const id = resolveThreadId();
      if (id === null) return { records: [], found: false, hasMore: false };
      if (filePath === null) {
        filePath = await findSessionFile(home, id).catch(() => null);
        if (filePath === null) return { records: [], found: false, hasMore: false };
      }
      let handle;
      try {
        handle = await open(filePath, "r");
      } catch (error) {
        if (error?.code === "ENOENT") {
          filePath = null;
          return { records: [], found: false, hasMore: false };
        }
        throw error;
      }
      const records = [];
      try {
        const size = (await handle.stat()).size;
        let budget = MAX_POLL_BYTES;
        while (position < size && budget > 0) {
          const want = Math.min(READ_CHUNK_BYTES, size - position, budget);
          const buffer = Buffer.allocUnsafe(want);
          const { bytesRead } = await handle.read(buffer, 0, want, position);
          if (!(bytesRead > 0)) break;
          position += bytesRead;
          budget -= bytesRead;
          consumeBytes(line, buffer.subarray(0, bytesRead), records);
        }
        return { records, found: true, hasMore: position < size };
      } finally {
        await handle.close().catch(() => {});
      }
    },
  };
}

/** 逐请求解析状态：当前请求的起点（task_started 或上一条工具输出的时间戳）。 */
export function createCodexRequestTracker() {
  return { startMs: null };
}

/**
 * 从记录批次抽出逐请求的 step 计时：起点 = task_started/工具输出的时间戳，终点 =
 * token_usage_record 的时间戳；usage 消耗起点（下一次要先有新起点）。时间戳坏、缺用量、
 * 差值 ≤ 0 都不产出。
 */
export function extractCodexModelRequests(records, tracker = createCodexRequestTracker()) {
  const requests = [];
  for (const record of Array.isArray(records) ? records : []) {
    if (!record || typeof record !== "object") continue;
    if (record.type === "start" || record.type === "tool_output") {
      tracker.startMs = finiteMs(record.atMs);
      continue;
    }
    if (record.type !== "usage") continue;
    const startMs = tracker.startMs;
    tracker.startMs = null;
    const endMs = finiteMs(record.atMs);
    const outputTokens = typeof record.outputTokens === "number"
      && Number.isFinite(record.outputTokens) && record.outputTokens >= 0
      ? record.outputTokens
      : null;
    if (startMs === null || endMs === null || outputTokens === null) continue;
    const generationMs = endMs - startMs;
    if (!(generationMs > 0)) continue;
    requests.push({ basis: "step", outputTokens, generationMs, endedAtMs: endMs });
  }
  return requests;
}
