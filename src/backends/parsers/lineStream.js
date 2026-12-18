/**
 * 通用 JSONL 行流解析器（M2-2）。
 *
 * 职责：
 *   - 维护行缓冲区，feed(chunk) 按换行切分完整行
 *   - 对每完整行 try-parse JSON；parse 失败的行静默跳过（codex 容错：事件间混入非 JSON 日志行）
 *   - 子类实现 handleLine(obj) → RunEvent[]，负责把解析出的对象翻译成事件
 *
 * 不负责"什么是完成"判定——那是子类的职责。
 * 跨 chunk 的不完整行被缓冲，直到收到换行符或 flush()。
 */
export class LineStreamParser {
  constructor() {
    this.buffer = "";
    // ADR-0031 §3.6 形状的 provider 会话复用（2026-09-21）：运行时**自己**的
    // provider 会话 id，只在 wire 广告时才捕获。null = wire 没广告（绝不猜）。
    // ProcessBackend 在流结束后读取，由 runner 运行期补记进 run 转录。
    this.providerSessionId = null;
  }

  /** wire 上观察到的 provider 会话 id（运行时未广告时为 null）。 */
  sessionId() {
    return this.providerSessionId;
  }

  /**
   * 可选接口：provider 自报的失败原话（取哪一条由子类定）。基类没有这个事实 → null。
   * ProcessBackend 只在"非零退出且解析器没产出 done"的兜底路径读它，用来把运行时
   * 给出的原因本身带进 run.error；返回 null 或未覆写时，退出报错文案逐字不变。
   * 形状 { runtime, message }：runtime 是报这条原话的运行时标签，共享代码只拼接、
   * 绝不据此分支；message 不在解析器里截断——脱敏按完整密钥值匹配，任何先截都会把
   * 跨在截断点上的值切碎、前缀漏出；有界截断只由共享层在脱敏之后做（保留开头）。
   */
  failureReason() {
    return null;
  }

  feed(chunk) {
    const text = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
    this.buffer += text;
    const events = [];
    let idx;
    // 按 \n 切分（兼容 \r\n：行尾 \r 在 JSON.parse 时无害，但为干净先 strip）
    while ((idx = this.buffer.indexOf("\n")) >= 0) {
      let line = this.buffer.slice(0, idx);
      this.buffer = this.buffer.slice(idx + 1);
      line = line.replace(/\r$/, "");
      const obj = this.tryParse(line);
      if (obj !== undefined) {
        const emitted = this.handleLine(obj);
        if (emitted?.length) events.push(...emitted);
      }
    }
    return events;
  }

  flush() {
    const events = [];
    const remaining = this.buffer.replace(/\r$/, "").trim();
    this.buffer = "";
    if (remaining) {
      const obj = this.tryParse(remaining);
      if (obj !== undefined) {
        const emitted = this.handleLine(obj);
        if (emitted?.length) events.push(...emitted);
      }
    }
    return events;
  }

  tryParse(line) {
    const trimmed = line.trim();
    if (!trimmed) return undefined;
    try {
      return JSON.parse(trimmed);
    } catch {
      // 非 JSON 行（codex 的 ERROR 日志、空行等）静默跳过
      return undefined;
    }
  }

  /**
   * 子类覆写：把解析出的 JSON 对象翻译成 RunEvent[]。
   * @returns {Array} RunEvent[]（可为空）
   */
  handleLine(_obj) {
    return [];
  }
}

const finiteMs = (value) => (typeof value === "number" && Number.isFinite(value) ? value : null);

/**
 * 第 325 批：单轮工具执行区间计时与并集汇总（codex / minimax 共用）。
 *
 * 按工具项开始与结束时刻记录区间，重叠/并行只计一次（并集），未收到结束的区间
 * 截到轮结束；若发生时钟倒退或扣后 ≤ 0 / 不可信则 finishTurn 返回 null。
 */
export class TurnToolTimer {
  constructor() {
    this.reset(null);
  }

  reset(turnStartedAt = null) {
    this.turnStartedAt = finiteMs(turnStartedAt);
    this._openByKey = new Map();
    this._openAnon = new Map();
    this._closed = [];
    this._seenKeys = new Set();
    this._corrupt = false;
  }

  hasOpen(key, anonKey = null) {
    if (key !== null && key !== undefined) return this._openByKey.has(key);
    if (anonKey !== null && anonKey !== undefined) {
      const list = this._openAnon.get(anonKey);
      return Boolean(list && list.length > 0);
    }
    return false;
  }

  startTool(key, timeFn, anonKey = null) {
    if (key !== null && key !== undefined) {
      if (this._openByKey.has(key) || this._seenKeys.has(key)) return;
      const now = finiteMs(timeFn());
      if (now === null) {
        this._corrupt = true;
        return;
      }
      this._openByKey.set(key, { start: now });
      return;
    }
    if (anonKey !== null && anonKey !== undefined) {
      const now = finiteMs(timeFn());
      if (now === null) {
        this._corrupt = true;
        return;
      }
      const list = this._openAnon.get(anonKey) ?? [];
      list.push({ start: now });
      this._openAnon.set(anonKey, list);
    }
  }

  endTool(key, timeFn, anonKey = null) {
    if (key !== null && key !== undefined) {
      const entry = this._openByKey.get(key);
      if (!entry) return;
      this._openByKey.delete(key);
      this._seenKeys.add(key);
      const now = finiteMs(timeFn());
      if (now === null || now < entry.start) {
        this._corrupt = true;
        return;
      }
      this._closed.push({ start: entry.start, end: now });
      return;
    }
    if (anonKey !== null && anonKey !== undefined) {
      const list = this._openAnon.get(anonKey);
      if (!list || list.length === 0) return;
      const entry = list.shift();
      if (list.length === 0) this._openAnon.delete(anonKey);
      const now = finiteMs(timeFn());
      if (now === null || now < entry.start) {
        this._corrupt = true;
        return;
      }
      this._closed.push({ start: entry.start, end: now });
    }
  }

  finishTurn(endedAt, rawTurnMs) {
    const endMs = finiteMs(endedAt);
    if (endMs === null || this._corrupt) return null;
    if (this.turnStartedAt !== null && endMs < this.turnStartedAt) return null;

    let turnDurationMs;
    if (rawTurnMs !== undefined) {
      const raw = finiteMs(rawTurnMs);
      if (raw === null || raw <= 0) return null;
      turnDurationMs = raw;
    } else {
      if (this.turnStartedAt === null || endMs <= this.turnStartedAt) return null;
      turnDurationMs = endMs - this.turnStartedAt;
    }

    const windowStart = this.turnStartedAt !== null ? this.turnStartedAt : endMs - turnDurationMs;
    const windowEnd = endMs;
    const intervals = [];

    for (const item of this._closed) {
      if (this.turnStartedAt !== null && item.start < this.turnStartedAt) return null;
      if (item.end > windowEnd) return null;
      intervals.push(item);
    }
    const openItems = [...this._openByKey.values(), ...[...this._openAnon.values()].flat()];
    for (const item of openItems) {
      if (this.turnStartedAt !== null && item.start < this.turnStartedAt) return null;
      if (item.start > windowEnd) return null;
      intervals.push({ start: item.start, end: windowEnd });
    }

    // 轮已开始时，前面已要求工具起点不早于轮起点（绝不静默截断）。
    // 仅在没有轮起点时由时长倒推 windowStart，将起点静默截进该窗是有意兜底。
    const nonEmpty = [];
    for (const { start, end } of intervals) {
      const s = Math.max(windowStart, start);
      if (end > s) nonEmpty.push([s, end]);
    }
    nonEmpty.sort((a, b) => a[0] - b[0] || a[1] - b[1]);

    let unionMs = 0;
    let curStart = null;
    let curEnd = null;
    for (const [s, e] of nonEmpty) {
      if (curStart === null) {
        curStart = s;
        curEnd = e;
      } else if (s <= curEnd) {
        if (e > curEnd) curEnd = e;
      } else {
        unionMs += curEnd - curStart;
        curStart = s;
        curEnd = e;
      }
    }
    if (curStart !== null) unionMs += curEnd - curStart;

    const generationMs = turnDurationMs - unionMs;
    return Number.isFinite(generationMs) && generationMs > 0 ? generationMs : null;
  }
}
