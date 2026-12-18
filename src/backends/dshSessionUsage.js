// src/backends/dshSessionUsage.js
//
// dsh 一轮的 token 用量。ACP 的 session/prompt 响应不带 usage，但 dsh 把每次模型请求的用量写进
// 自己的会话文件（dsh 0.2.2-rc.5 实测：<DSH_HOME>/sessions/<目录>/<sessionId>/session.v4.jsonl.zstd，
// 每次落盘追加一帧 zstd，assistant/message 记录带 data.usage）。inputTokens 不含缓存命中。
//
// 这不是上游承诺的接口：文件找不到、格式变了或本机 Node 没有 zstd 都返回 null，本轮就没有用量
// 事实，不影响运行结果。只取数字，会话正文不留。

import { readdirSync, statSync } from "node:fs";
import { open, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import zlib from "node:zlib";

const SESSION_FILE = "session.v4.jsonl.zstd";
const FLUSH_WAIT_MS = 100;
const FLUSH_POLLS = 20;
const READ_CHUNK_BYTES = 64 * 1024;
const MAX_PENDING_BYTES = 4 * 1024 * 1024;
const MAX_FRAME_OUTPUT_BYTES = 1024 * 1024;
const MAX_PENDING_TEXT = MAX_FRAME_OUTPUT_BYTES * 2;
const MAX_POLL_BYTES = 4 * 1024 * 1024;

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

// ===== 第 312 批：逐请求增量读与会话文件里的模型请求计时 =====

const finiteNumber = (value) => (typeof value === "number" && Number.isFinite(value) ? value : null);

async function dshSessionPathAsync(home, sessionId) {
  try {
    const root = join(home, "sessions");
    for (const dir of await readdir(root)) {
      const path = join(root, dir, sessionId, SESSION_FILE);
      const info = await stat(path).catch(() => null);
      if (info && info.isFile()) return path;
    }
  } catch { /* 目录不在或读不了 */ }
  return null;
}

/**
 * 按 zstd 帧格式算出一帧的完整字节长度；数据还不够（尾帧只写了一半）→ null；
 * 不是 zstd 帧魔数 → -1。zstdDecompressSync 对半帧不会报错而是吐出半截输出，
 * 所以必须先按帧头/块头确认整帧到齐，不能直接把半帧当完整帧消费。
 */
function zstdFrameLength(buf) {
  if (!buf || buf.length < 4) return null;
  const magic = buf.readUInt32LE(0);
  if (magic === 0xFD2FB528) {
    if (buf.length < 5) return null;
    const descriptor = buf[4];
    const fcsFlag = (descriptor >> 6) & 3;
    const singleSegment = (descriptor >> 5) & 1;
    const checksum = (descriptor >> 2) & 1;
    const dictFlag = descriptor & 3;
    const windowSize = singleSegment ? 0 : 1;
    const dictSize = [0, 1, 2, 4][dictFlag];
    const fcsSize = fcsFlag === 0 ? (singleSegment ? 1 : 0) : [0, 2, 4, 8][fcsFlag];
    let pos = 5 + windowSize + dictSize + fcsSize;
    if (buf.length < pos) return null;
    for (let guard = 0; guard < 1_000_000; guard += 1) {
      if (buf.length < pos + 3) return null;
      const header = buf[pos] | (buf[pos + 1] << 8) | (buf[pos + 2] << 16);
      pos += 3;
      const last = header & 1;
      const type = (header >> 1) & 3;
      const size = header >>> 3;
      if (type === 3) return -1;
      pos += type === 1 ? 1 : size;
      if (pos > buf.length) return null;
      if (last) {
        if (checksum) pos += 4;
        return pos <= buf.length ? pos : null;
      }
    }
    return -1;
  }
  if ((magic & 0xFFFFFFF0) === 0x184D2A50) {
    if (buf.length < 8) return null;
    const total = 8 + buf.readUInt32LE(4);
    return buf.length >= total ? total : null;
  }
  return -1;
}

/**
 * 从一段文本里顺序切出完整 JSON 值（对象/数组），支持帧内缺换行导致的两个对象
 * 粘连，也支持一个 JSON 被拆在相邻帧里：尾部没写完的留在 rest。
 */
function extractJsonValues(text) {
  const values = [];
  let index = 0;
  let bad = false;
  while (index < text.length) {
    const ch = text[index];
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
      index += 1;
      continue;
    }
    if (ch !== "{" && ch !== "[") {
      const nextLine = text.indexOf("\n", index);
      if (nextLine < 0) break;
      const line = text.slice(index, nextLine).trim();
      index = nextLine + 1;
      if (line.length === 0) continue;
      try { values.push(JSON.parse(line)); } catch { bad = true; }
      continue;
    }
    let depth = 0;
    let inString = false;
    let escaped = false;
    let end = -1;
    for (let i = index; i < text.length; i += 1) {
      const c = text[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (c === "\\") escaped = true;
        else if (c === "\"") inString = false;
        continue;
      }
      if (c === "\"") {
        inString = true;
        continue;
      }
      if (c === "{" || c === "[") depth += 1;
      else if (c === "}" || c === "]") {
        depth -= 1;
        if (depth === 0) {
          end = i + 1;
          break;
        }
      }
    }
    if (end === -1) break;
    const chunk = text.slice(index, end);
    index = end;
    try { values.push(JSON.parse(chunk)); } catch { bad = true; }
  }
  return { values, rest: text.slice(index), bad };
}

/**
 * 有界异步 zstd 帧读取器：按字节偏移分块读（每块 ≤ chunkBytes / 每次 poll ≤
 * MAX_POLL_BYTES），只解完整帧；没读完的尾帧留在 pendingRaw，后续 poll 接着拼。
 * 同一个 reader 在途轮询与终局共用（偏移只前进，不重读、不重发）。
 */
export function createDshSessionReader({
  home,
  sessionId,
  offset = 0,
  chunkBytes = READ_CHUNK_BYTES,
  openFn = open,
} = {}) {
  let filePath = null;
  let position = Number.isFinite(offset) && offset > 0 ? Math.floor(offset) : 0;
  let pendingRaw = Buffer.alloc(0);
  let textTail = "";
  let damaged = false; // 永久残缺：某帧解压失败/输出超限/坏 JSON/帧头不认识，本轮读数不可当完整总量
  const chunk = Number.isFinite(chunkBytes) && chunkBytes > 0 ? Math.floor(chunkBytes) : READ_CHUNK_BYTES;

  function isComplete() {
    return !damaged && pendingRaw.length === 0 && textTail.trim().length === 0;
  }

  function parseFrames() {
    const records = [];
    while (pendingRaw.length > 0) {
      const frameLength = zstdFrameLength(pendingRaw);
      if (frameLength === null) break; // 尾帧未写全：留着等下一块
      if (frameLength < 0) {
        damaged = true;
        pendingRaw = Buffer.alloc(0);
        break;
      }
      const frameBytes = pendingRaw.subarray(0, frameLength);
      pendingRaw = pendingRaw.subarray(frameLength);
      let frame;
      try {
        frame = zlib.zstdDecompressSync(frameBytes, {
          info: true,
          maxOutputLength: MAX_FRAME_OUTPUT_BYTES,
        });
      } catch {
        damaged = true; // 单次解压输出超限 / 帧坏：丢这一帧，标记残缺
        continue;
      }
      const text = frame.buffer.toString("utf8");
      if (textTail.length + text.length > MAX_PENDING_TEXT) {
        damaged = true;
        textTail = "";
        continue;
      }
      textTail += text;
      const parsed = extractJsonValues(textTail);
      if (parsed.bad) damaged = true;
      records.push(...parsed.values);
      textTail = parsed.rest;
    }
    return records;
  }

  return {
    get position() {
      return position;
    },
    get damaged() {
      return damaged;
    },
    /**
     * 读此刻新落盘的字节（异步、分块）；返回 { records, found, hasMore, nextOffset,
     * complete, damaged }。complete=true 表示已读字节全部解成完整记录且无坏帧/坏 JSON。
     */
    async poll({ maxBytes = MAX_POLL_BYTES } = {}) {
      if (filePath === null) {
        filePath = await dshSessionPathAsync(home, sessionId);
        if (filePath === null) {
          return { records: [], found: false, hasMore: false, nextOffset: position, complete: false, damaged };
        }
      }
      let handle;
      try {
        handle = await openFn(filePath, "r");
      } catch (error) {
        if (error?.code === "ENOENT") {
          filePath = null;
          return { records: [], found: false, hasMore: false, nextOffset: position, complete: false, damaged };
        }
        throw error;
      }
      const snapshot = { position, pendingRaw, textTail, damaged };
      try {
        const info = await handle.stat();
        const size = info.size;
        const records = [];
        let budget = Number.isFinite(maxBytes) && maxBytes >= 0 ? Math.floor(maxBytes) : MAX_POLL_BYTES;
        while (position < size && budget > 0) {
          const want = Math.min(chunk, size - position, budget);
          if (!(want > 0)) break;
          const buffer = Buffer.allocUnsafe(want);
          const { bytesRead } = await handle.read(buffer, 0, want, position);
          if (!(bytesRead > 0)) break;
          position += bytesRead;
          budget -= bytesRead;
          const piece = buffer.subarray(0, bytesRead);
          pendingRaw = pendingRaw.length === 0 ? piece : Buffer.concat([pendingRaw, piece]);
          if (pendingRaw.length > MAX_PENDING_BYTES) {
            damaged = true;
            pendingRaw = Buffer.alloc(0);
          }
          records.push(...parseFrames());
        }
        // 成功返回才算提交：偏移/未决尾帧/文本尾与本次交付的 records 一起生效。
        return {
          records,
          found: true,
          hasMore: position < size,
          nextOffset: position - pendingRaw.length,
          complete: isComplete(),
          damaged,
        };
      } catch (error) {
        // 读失败回滚到本拍开始（上次完整提交处）：下次从同一偏移重读，已解出的帧不会丢。
        position = snapshot.position;
        pendingRaw = snapshot.pendingRaw;
        textTail = snapshot.textTail;
        damaged = snapshot.damaged;
        throw error;
      } finally {
        await handle.close().catch(() => {});
      }
    },
  };
}

/** 读 offset 之后能完整解出的 zstd 帧里的记录；半帧留在 nextOffset 重新读。读不到为 null。 */
export async function readDshRecordBatch({ home, sessionId, offset = 0 } = {}) {
  const reader = createDshSessionReader({ home, sessionId, offset });
  const records = [];
  let last = { found: false, nextOffset: offset, hasMore: false, complete: false, damaged: false };
  for (let rounds = 0; rounds < 4096; rounds += 1) {
    last = await reader.poll();
    if (!last.found) return null;
    if (last.records.length > 0) records.push(...last.records);
    if (!last.hasMore) break;
  }
  return {
    records,
    nextOffset: last.nextOffset,
    complete: last.complete,
    damaged: last.damaged,
  };
}

function scalarId(value) {
  if (typeof value === "string" || typeof value === "number") return String(value);
  if (value && typeof value === "object") {
    return scalarId(value.id ?? value.stepId ?? value.turnId ?? value.index ?? null);
  }
  return null;
}

function recordKey(record) {
  const data = record?.data && typeof record.data === "object" ? record.data : {};
  const pick = (names) => {
    for (const name of names) {
      if (record?.[name] !== undefined && record[name] !== null) return scalarId(record[name]);
      if (data?.[name] !== undefined && data[name] !== null) return scalarId(data[name]);
    }
    return null;
  };
  const turn = pick(["turnId", "turn_id", "turn", "turnIndex", "turn_index"]);
  const step = pick(["stepId", "step_id", "step", "stepIndex", "step_index"]);
  if (turn === null && step === null) return null;
  return `${turn ?? ""}|${step ?? ""}`;
}

function firstTokenTimeFromStream(stream) {
  if (!Array.isArray(stream)) return null;
  let earliest = null;
  for (const entry of stream) {
    if (!entry || typeof entry !== "object") continue;
    let time = null;
    if (entry.type === "block-start") time = finiteNumber(entry.time);
    else if (typeof entry.type === "string" && entry.type.endsWith("-chunks")) time = finiteNumber(entry.time0);
    if (time !== null && (earliest === null || time < earliest)) earliest = time;
  }
  return earliest;
}

/** 逐请求解析状态：step/start 的起始时刻队列（按 turn/step 键匹配，缺键按 FIFO）。 */
export function createDshRequestTracker() {
  return { startsByKey: new Map(), startsQueue: [] };
}

function recordStepStart(tracker, record) {
  const time = finiteNumber(record?.time) ?? finiteNumber(record?.data?.time);
  if (time === null) return;
  const entry = { time, key: recordKey(record) };
  if (entry.key !== null) {
    const list = tracker.startsByKey.get(entry.key) ?? [];
    list.push(entry);
    tracker.startsByKey.set(entry.key, list);
  }
  tracker.startsQueue.push(entry);
}

function takeStepStart(tracker, record) {
  const key = recordKey(record);
  if (key !== null) {
    const list = tracker.startsByKey.get(key);
    if (Array.isArray(list) && list.length > 0) {
      const entry = list.shift();
      if (list.length === 0) tracker.startsByKey.delete(key);
      const index = tracker.startsQueue.indexOf(entry);
      if (index >= 0) tracker.startsQueue.splice(index, 1);
      return entry.time;
    }
  }
  const entry = tracker.startsQueue.shift();
  if (entry === undefined) return null;
  if (entry.key !== null) {
    const list = tracker.startsByKey.get(entry.key);
    if (Array.isArray(list)) {
      const index = list.indexOf(entry);
      if (index >= 0) list.splice(index, 1);
      if (list.length === 0) tracker.startsByKey.delete(entry.key);
    }
  }
  return entry.time;
}

/**
 * 从记录批次抽出逐请求的 decode 计时：start = 同 turn/step 的 step/start.time，
 * 首字 = 第一个 block-start.time / *-chunks.time0（最早者），end = assistant/message.time；
 * generationMs = 首字→结束，firstTokenMs = 开始→首字。字段缺失或无 firstRequest 时间则不产出。
 */
export function extractDshModelRequests(records, tracker = createDshRequestTracker()) {
  const requests = [];
  for (const record of Array.isArray(records) ? records : []) {
    if (!record || typeof record !== "object") continue;
    if (record.type === "step/start") {
      recordStepStart(tracker, record);
      continue;
    }
    if (record.type !== "assistant/message") continue;
    const startTime = takeStepStart(tracker, record);
    const endTime = finiteNumber(record?.time) ?? finiteNumber(record?.data?.time);
    const outputTokens = finiteNumber(record?.data?.usage?.outputTokens);
    const firstTokenAt = firstTokenTimeFromStream(record?.data?.stream);
    if (startTime === null || endTime === null || outputTokens === null || outputTokens < 0 || firstTokenAt === null) {
      continue;
    }
    const generationMs = endTime - firstTokenAt;
    const firstTokenMs = firstTokenAt - startTime;
    if (generationMs < 0 || firstTokenMs < 0) continue;
    requests.push({ basis: "decode", outputTokens, generationMs, firstTokenMs, endedAtMs: endTime });
  }
  return requests;
}

const numCount = (value) => (Number.isFinite(value) ? value : 0);

/**
 * dsh 用量累加器：cacheRead 缺失按 0 计（首请求与汇总均保持原样）。
 * 实测依据：读取最近 60 个真实 dsh 会话共 6573 条逐次请求用量，带 cacheReadTokens 的 6552 条
 * 中值为 0 的仅 1 条、为正的 6551 条；不带该字段的 21 条里 13 条为会话首次冷启动请求、8 条为后续请求，
 * 证明 dsh 在缓存命中为 0 时通常省略该字段而不是写 0。
 */
export function createDshUsageAccumulator() {
  return {
    tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    firstRequest: null,
  };
}

export function accumulateDshUsage(acc, usage) {
  if (!usage || typeof usage !== "object") return;
  const input = numCount(usage.inputTokens);
  const output = numCount(usage.outputTokens);
  const cacheRead = numCount(usage.cacheReadTokens);
  const cacheWrite = numCount(usage.cacheWriteTokens);
  acc.tokens.input += input;
  acc.tokens.output += output;
  acc.tokens.cacheRead += cacheRead;
  acc.tokens.cacheWrite += cacheWrite;
  acc.firstRequest ??= { input, cacheRead };
}

export function finalizeDshUsage(acc) {
  if (acc.firstRequest === null) return null;
  return { tokens: { ...acc.tokens }, firstRequest: acc.firstRequest };
}

/** 本轮用量 { tokens, firstRequest }；本轮还没有 turn/end 为 undefined，没有用量记录为 null。 */
function turnUsage(records) {
  if (!records.some((record) => record.type === "turn/end")) return undefined;
  const acc = createDshUsageAccumulator();
  for (const { type, data } of records) {
    if (type === "assistant/message" && data?.usage) accumulateDshUsage(acc, data.usage);
  }
  return finalizeDshUsage(acc);
}

/**
 * 读本轮（offset 之后）的用量，读不到为 null。prompt 响应可能先于最后一次落盘，正读到半帧也会
 * 解析失败，所以有上界地重试到本轮的 turn/end 出现。
 */
export async function readDshTurnUsage({ home, sessionId, offset = 0 }) {
  const reader = createDshSessionReader({ home, sessionId, offset });
  const records = [];
  let damaged = false;
  for (let poll = 0; poll < FLUSH_POLLS; poll += 1) {
    let batch = null;
    try {
      batch = await reader.poll();
    } catch { /* 半帧、格式不认识或读失败：下一拍重试 */ }
    if (batch !== null) {
      if (!batch.found) return null;
      if (batch.damaged) damaged = true;
      if (batch.records.length > 0) records.push(...batch.records);
      const usage = turnUsage(records);
      if (usage !== undefined) {
        return damaged || !batch.complete ? null : usage;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, FLUSH_WAIT_MS));
  }
  return null;
}
