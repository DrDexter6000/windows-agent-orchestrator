// src/application/dashboardLanAuth.js
//
// 看板局域网模式的口令 / 一次性票据 / 会话（第 1A 批：后端安全边界）。
//
// 纯内存凭据纪律（不可妥协）：口令、票据、会话、限流计数全部只存在于本进程内存，
// 不落盘、不进环境变量、不进命令行、不进 URL、不进 instance.json / 候选 / 日志。
// 看板进程一退出（重启、升级、停机）全部凭据随之消失——"每次重启口令刷新、旧会话
// 全部失效"就是这一句话的自然推论，不需要任何清理代码。
//
//   - 口令：8 位 Crockford Base32 易读码（字符集去掉 0/O/1/I/L），格式 xxxx-xxxx；
//     校验时忽略大小写、空格与横杠，用 sha256 摘要 + timingSafeEqual 恒定时间比对
//     （摘要等长，比对时间与输入长度无关）。
//   - 一次性票据：128-bit 随机十六进制，10 分钟 TTL，验过即删（防重放）；
//     Map 上限 32 条（先清过期，再淘汰最旧）。
//   - 会话：256-bit 随机十六进制，12 小时 TTL，Map 上限 64 条；浏览器只拿到
//     Cookie 属性由服务端拼好的 Set-Cookie（HttpOnly + SameSite=Strict + Path=/，
//     不加 Secure——局域网是明文 HTTP，加了浏览器就不肯回传了；也不加 Domain）。
//   - 按归一化客户端 IP 限流：60 秒窗口内失败 5 次 → 拒绝（带 Retry-After）；
//     验证成功清零；IP Map 上限 1024 条。
//
// 随机源纪律（与 ownerDashboardServer.issueHex 同一口径）：注入源抛错、给的不是
// Buffer/Uint8Array、或不足请求字节数都固定抛 "invalid random source"（fail-closed，
// 绝不退回弱随机）；一次给多了取前 N 字节（测试的定源可复用）。
//
// 架构契约：不 import src/commands/*、src/mcp/*、MCP SDK 或 zod；不读
// process.platform、不碰文件系统、不起子进程。

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

/** 口令字符集：Crockford Base32（去掉 0/O/1/I/L 的易读子集）。 */
export const LAN_PASSCODE_ALPHABET = "23456789abcdefghjkmnpqrstuvwxyz";
/** 口令的字符数与分组展示（xxxx-xxxx）。 */
export const LAN_PASSCODE_CHARS = 8;
export const LAN_PASSCODE_GROUP = 4;
/** 一次性票据：128-bit 十六进制；TTL 与 Map 上限。 */
export const LAN_TICKET_BYTES = 16;
export const LAN_TICKET_TTL_MS = 600_000;
export const LAN_TICKETS_MAX = 32;
/** 会话：256-bit 十六进制；TTL、Map 上限与 Cookie 的 Max-Age（秒）。 */
export const LAN_SESSION_BYTES = 32;
export const LAN_SESSION_TTL_MS = 43_200_000;
export const LAN_SESSIONS_MAX = 64;
export const LAN_COOKIE_NAME = "wao_dash_sid";
export const LAN_COOKIE_MAX_AGE_SECONDS = 43_200;
/** 限流窗口与失败上限；IP Map 上限。 */
export const LAN_RATE_WINDOW_MS = 60_000;
export const LAN_RATE_MAX_FAILURES = 5;
export const LAN_RATE_IPS_MAX = 1024;
/** /api/auth 请求体的字节上限（超限拒绝；服务端另设更大的"丢弃上限"防滥用洪流）。 */
export const LAN_BODY_MAX_BYTES = 256;
/** 校验随机源（见文件头）并取前 bytes 字节。 */
function randomOf(randomBytesFn, bytes) {
  const rand = typeof randomBytesFn === "function" ? randomBytesFn : randomBytes;
  let raw;
  try {
    raw = rand(bytes);
  } catch {
    throw new Error("invalid random source");
  }
  if (!Buffer.isBuffer(raw) && !(raw instanceof Uint8Array)) throw new Error("invalid random source");
  const buffer = Buffer.from(raw);
  if (buffer.length < bytes) throw new Error("invalid random source");
  return buffer.subarray(0, bytes);
}

/**
 * 口令的展示形：8 个易读字符，中间一个横杠。字符集 31 个字符（0-9 去掉 0/1、a-z
 * 去掉 i/l/o）：每字符取一个字节的低 5 位、拒绝 31（1/32 的抽取重来）——均匀分布、
 * 8 字符 ≈ 39.6 bit 熵。拒绝抽样带 256 次硬上限：坏随机源（比如恒回 0xff）绝不
 * 死循环，固定抛 "invalid random source" fail-closed。
 */
const PASSCODE_DRAW_MAX = 256;

function generatePasscodeChars(randomBytesFn) {
  const chars = [];
  for (let draws = 0; chars.length < LAN_PASSCODE_CHARS; draws += 1) {
    if (draws >= PASSCODE_DRAW_MAX) throw new Error("invalid random source");
    const index = randomOf(randomBytesFn, 1)[0] & 31;
    if (index < LAN_PASSCODE_ALPHABET.length) chars.push(LAN_PASSCODE_ALPHABET[index]);
  }
  return chars;
}

function formatPasscode(chars) {
  return `${chars.slice(0, LAN_PASSCODE_GROUP).join("")}-${chars.slice(LAN_PASSCODE_GROUP).join("")}`;
}

/** 校验前的规范化：小写、剥掉全部空白与横杠；形状不对给 null。 */
export function normalizePasscodeText(value) {
  if (typeof value !== "string") return null;
  const flat = value.toLowerCase().replace(/[\s-]+/g, "");
  if (flat.length !== LAN_PASSCODE_CHARS) return null;
  for (const char of flat) {
    if (!LAN_PASSCODE_ALPHABET.includes(char)) return null;
  }
  return flat;
}

/** 恒定时间比对：两边都先过 sha256（摘要 32 字节定长，时间与输入长度无关）。 */
function digestEqual(a, b) {
  const left = createHash("sha256").update(a).digest();
  const right = createHash("sha256").update(b).digest();
  return timingSafeEqual(left, right);
}

/** 票据/会话 token 的形状（小写十六进制、定长）。 */
const hexOfLength = (bytes) => new RegExp(`^[0-9a-f]{${bytes * 2}}$`);
const TICKET_TOKEN_RE = hexOfLength(LAN_TICKET_BYTES);
const SESSION_TOKEN_RE = hexOfLength(LAN_SESSION_BYTES);

/**
 * 建 LAN 凭据状态（仅 lan: true 的看板进程构造；纯内存）。注入缝：randomBytesFn、
 * nowFn（测试拨钟）。
 *
 * @param {{randomBytesFn?: Function, nowFn?: Function}} [deps]
 */
export function createLanAuth(deps = {}) {
  const randomBytesFn = typeof deps.randomBytesFn === "function" ? deps.randomBytesFn : randomBytes;
  const nowFn = typeof deps.nowFn === "function" ? deps.nowFn : Date.now;

  const normalized = normalizePasscodeText(formatPasscode(generatePasscodeChars(randomBytesFn)));
  if (normalized === null) throw new Error("invalid random source"); // 理论不可达（拒绝抽样保证字符集）；fail-closed 兜底
  const passcode = `${normalized.slice(0, LAN_PASSCODE_GROUP)}-${normalized.slice(LAN_PASSCODE_GROUP)}`;

  const tickets = new Map(); // token → expiresAt
  const sessions = new Map(); // token → expiresAt
  const failures = new Map(); // ip → { count, windowStart }

  /** 清掉过期的票据（Map 插入序即签发序，从头扫最旧）。 */
  function pruneExpired(map, now) {
    for (const [token, expiresAt] of map) {
      if (expiresAt <= now) map.delete(token);
    }
  }

  /** 容量纪律：先清过期，超上限再淘汰最旧（Map 插入序）。 */
  function admit(map, token, expiresAt, cap) {
    const now = nowFn();
    pruneExpired(map, now);
    while (map.size >= cap) {
      const oldest = map.keys().next().value;
      map.delete(oldest);
    }
    map.set(token, expiresAt);
  }

  return {
    /** 展示形的口令（"xxxx-xxxx"；只经 /api/lan 发给真本机）。 */
    passcode,
    normalizedPasscode: normalized,

    /** 口令校验：规范化后恒定时间比对；形状不对直接 false。 */
    validatePasscode(input) {
      const flat = normalizePasscodeText(input);
      if (flat === null) return false;
      return digestEqual(flat, normalized);
    },

    /** 签发一枚一次性票据（10 分钟）。 */
    issueTicket() {
      const token = randomOf(randomBytesFn, LAN_TICKET_BYTES).toString("hex");
      const expiresAt = nowFn() + LAN_TICKET_TTL_MS;
      admit(tickets, token, expiresAt, LAN_TICKETS_MAX);
      return { ticket: token, expiresAt };
    },

    /** 一次性消费：有效未过期才删掉并返回 true（重放、过期、未知都 false）。 */
    consumeTicket(input) {
      if (typeof input !== "string" || !TICKET_TOKEN_RE.test(input)) return false;
      const now = nowFn();
      pruneExpired(tickets, now);
      const expiresAt = tickets.get(input);
      if (expiresAt === undefined || expiresAt <= now) return false;
      tickets.delete(input); // 验过即删：同一张票第二次消费必须失败
      return true;
    },

    /** 签发一个会话（12 小时）。 */
    issueSession() {
      const token = randomOf(randomBytesFn, LAN_SESSION_BYTES).toString("hex");
      const expiresAt = nowFn() + LAN_SESSION_TTL_MS;
      admit(sessions, token, expiresAt, LAN_SESSIONS_MAX);
      return { token, expiresAt };
    },

    /** 会话是否有效（存在且未过期；顺手清过期）。 */
    validateSession(token) {
      if (typeof token !== "string" || !SESSION_TOKEN_RE.test(token)) return false;
      const now = nowFn();
      pruneExpired(sessions, now);
      const expiresAt = sessions.get(token);
      return expiresAt !== undefined && expiresAt > now;
    },

    /** Set-Cookie 值（服务端拼好；不加 Secure——局域网是明文 HTTP；不加 Domain）。 */
    sessionCookie(token) {
      if (typeof token !== "string" || !SESSION_TOKEN_RE.test(token)) {
        throw new TypeError("sessionCookie: a valid session token is required");
      }
      return `${LAN_COOKIE_NAME}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${LAN_COOKIE_MAX_AGE_SECONDS}`;
    },

    /** 该 IP 当前是否被限流。 */
    isLimited(ip) {
      if (typeof ip !== "string") return false;
      const entry = failures.get(ip);
      if (entry === undefined) return false;
      if (nowFn() - entry.windowStart >= LAN_RATE_WINDOW_MS) return false; // 窗口已过（读不顺手清，避免写放大）
      return entry.count >= LAN_RATE_MAX_FAILURES;
    },

    /** 限流解除还差几秒（至少 1；未限流给 0）。 */
    retryAfterSeconds(ip) {
      const entry = failures.get(ip);
      if (entry === undefined) return 0;
      const remaining = entry.windowStart + LAN_RATE_WINDOW_MS - nowFn();
      return remaining > 0 ? Math.max(1, Math.ceil(remaining / 1000)) : 0;
    },

    /** 记一次失败：窗口外重开窗口；IP Map 有上限（淘汰最旧）。 */
    registerFailure(ip) {
      if (typeof ip !== "string") return;
      const now = nowFn();
      let entry = failures.get(ip);
      if (entry === undefined || now - entry.windowStart >= LAN_RATE_WINDOW_MS) {
        entry = { count: 0, windowStart: now };
        while (failures.size >= LAN_RATE_IPS_MAX) {
          failures.delete(failures.keys().next().value);
        }
        failures.set(ip, entry);
      }
      entry.count += 1;
    },

    /** 验证成功：清零该 IP 的失败计数。 */
    clearFailures(ip) {
      if (typeof ip === "string") failures.delete(ip);
    },

    /** 全量清扫（过期票据/会话/限流窗口）；服务端周期复核时调用。 */
    sweep() {
      const now = nowFn();
      pruneExpired(tickets, now);
      pruneExpired(sessions, now);
      for (const [ip, entry] of failures) {
        if (now - entry.windowStart >= LAN_RATE_WINDOW_MS) failures.delete(ip);
      }
    },

    /** 测试观察缝：各类条目数。 */
    stats() {
      return { tickets: tickets.size, sessions: sessions.size, limitedIps: failures.size };
    },
  };
}

/** PASSCODE_RAW_LENGTH 只在注释里用；导出一个自检防漂移。 */
export const LAN_PASSCODE_FORMAT_RE = new RegExp(
  `^[${LAN_PASSCODE_ALPHABET}]{${LAN_PASSCODE_GROUP}}-[${LAN_PASSCODE_ALPHABET}]{${LAN_PASSCODE_CHARS - LAN_PASSCODE_GROUP}}$`,
);
