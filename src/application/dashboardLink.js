// src/application/dashboardLink.js
//
// 第 241 批（决定 0131 第 2 条改定）：看板的长期链接口令（`#key=`）。
//
// 一个运行目录一个口令：状态目录里的 link.key，内容是 32 字节随机数写成 64 位小写十六
// 进制。本机任何浏览器、任何标签页都能用它打开看板，可以存书签；看板重启、代码升级都
// 不换口令——只有显式 `wao dashboard --rotate-link`，或端口变了（旧书签可能把口令交给
// 后来占住旧端口的别的程序）才换。
//
// 威胁模型（取舍以此为准）：
//   要防的：
//     1. 浏览器里的其他网站读看板数据（<img>/<script>/表单碰环回地址、跨源脚本、DNS 重
//        绑定）：所有数据接口都核对 Host、Sec-Fetch-Site 与 bearer（见 ownerDashboardServer）；
//        其他网站拿不到 bearer；DNS 重绑定的请求带的是攻击域名的 Host，会被拒绝。
//     2. 本机其他系统用户：口令文件放在已按用户 SID 设了 ACL 的状态目录里（dashboardAcl）。
//     3. 口令被抄走的面尽量小：页面拿到 #key= 后第一件事就是同步清掉它；换端口自动换口令；
//        泄露了用 `wao dashboard --rotate-link` 作废旧口令。
//   不防的（Owner 已接受）：
//     - 用 Owner 自己账号跑的程序：它们本来就能读状态目录、浏览器配置和进程命令行。其中
//       包括自动打开浏览器时完整链接作为进程参数（开了 Windows 进程命令行审计会被记下
//       来），以及有页面读取权限的浏览器扩展从 localStorage 拿到口令。
//     - 长期口令一旦出现在浏览器历史、同步的书签、截图或聊天里，在换口令之前都能反复使用
//       （这一点不同于旧的 60 秒一次性码）。残余风险：别的程序曾短暂占过看板的旧端口，正好
//       在那时打开带口令的书签，之后端口又回到看板手里——普通 HTTP 书签无法证明当时是谁在
//       应答。
//
// 本模块只管文件事实：读、三态检查（缺失/正常/损坏）、初次生成（同目录完整临时文件 + 不覆盖的
// 原子发布，绝不覆盖并发产生的那份、也绝不让人读到半写）、换口令（同目录临时文件 + 原子改名）、
// 逐次校验。**每次鉴权都读当前文件**（不缓存、不看 mtime）：先过请求头与 bearer 形状，再读当前
// 内容、验证格式，最后 timingSafeEqual 比较；文件缺失、损坏或读取失败一律拒绝访问。服务端永远
// 不自己改文件；只有拉起实例的一方（wao dashboard / --rotate-link）会在核对过的目录里创建或换新
// （损坏的文件由它用同一条换口令路径修好）。
//
// 架构契约：不 import src/commands/*、src/mcp/*、MCP SDK 或 zod；node:crypto/node:fs/node:path
// only。写文件只发生在调用方已核验过 ACL 的目录里（临时文件与目标同目录）。

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync, writeFileSync, renameSync, unlinkSync, linkSync } from "node:fs";

/** 口令形状：32 字节 → 恰 64 位小写十六进制。 */
export const LINK_KEY_RE = /^[0-9a-f]{64}$/;
/** 口令的熵：32 字节。 */
export const LINK_KEY_BYTES = 32;

/** 读出的文本 → 合法口令，或 null（缺失、损坏、读失败都是 null，一律不猜）。 */
function normalizeKey(text) {
  if (typeof text !== "string") return null;
  const value = text.trim();
  return LINK_KEY_RE.test(value) ? value : null;
}

/**
 * 读当前口令；文件缺失、内容损坏或读取失败一律 null。每次鉴权都走这里（不缓存）。
 *
 * @param {string} file — link.key 的绝对路径
 * @returns {string|null}
 */
export function readLinkKey(file) {
  try {
    return normalizeKey(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

/**
 * 三态检查（第 241 批续修）：absent / ok / corrupt / unreadable。拉起实例的一方用它在**起子进程
 * 之前**决定要不要换口令；服务端的鉴权不用它（服务只认 readLinkKey 的结果，损坏一律拒绝，绝不
 * 自己改文件）。
 *
 * **"损坏"只指读到了内容但格式不对**：读取出错（权限、是目录……）报 unreadable——不能因为一次
 * 一次性读取失败就把所有书签作废。
 *
 * @param {string} file
 * @returns {{status: "absent"}|{status: "ok", key: string}|{status: "corrupt"}|{status: "unreadable"}}
 */
export function inspectLinkKey(file) {
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    // 不存在 = 还没生成；读不出（权限、是目录……）= 不是损坏，是要用户重试的 I/O 错误。
    return error?.code === "ENOENT" ? { status: "absent" } : { status: "unreadable" };
  }
  const key = normalizeKey(text);
  return key === null ? { status: "corrupt" } : { status: "ok", key };
}

/**
 * 口令指纹：sha256(口令) 前 16 位十六进制。只用来证明某条端口记录确实对应当前口令，
 * 不存口令本身、也不可反推。
 *
 * @param {string} key
 * @returns {string}
 */
export function keyFingerprint(key) {
  if (typeof key !== "string" || !LINK_KEY_RE.test(key)) throw new Error("dashboardLink: keyFingerprint needs a link key");
  return createHash("sha256").update(key, "utf8").digest("hex").slice(0, 16);
}

/**
 * 校验一个出示的口令：先形状，再读当前文件、验证格式，最后 timingSafeEqual。
 * 读失败 / 文件损坏 → false（fail closed）。
 *
 * @param {string} file
 * @param {string} presented — Authorization 头里的 bearer 值
 * @returns {boolean}
 */
export function verifyLinkKey(file, presented) {
  if (typeof presented !== "string" || !LINK_KEY_RE.test(presented)) return false;
  const current = readLinkKey(file);
  if (current === null) return false;
  const got = Buffer.from(presented, "utf8");
  const want = Buffer.from(current, "utf8");
  if (got.length !== want.length) return false;
  return timingSafeEqual(got, want);
}

/**
 * 抽一个新口令（32 字节 → 64 位小写十六进制）。坏随机源重抽至多 16 次，超了就抛错——
 * 绝不无限循环。
 *
 * @param {Function} [randomBytesFn] — 注入熵源（(size) => Buffer）
 * @returns {string}
 */
export function newLinkKey(randomBytesFn = randomBytes) {
  for (let attempt = 0; attempt < 16; attempt += 1) {
    const raw = randomBytesFn(LINK_KEY_BYTES);
    if (!Buffer.isBuffer(raw) && !(raw instanceof Uint8Array)) throw new Error("dashboardLink: invalid random source");
    const bytes = Buffer.from(raw);
    if (bytes.length < LINK_KEY_BYTES) throw new Error("dashboardLink: invalid random source");
    const key = bytes.subarray(0, LINK_KEY_BYTES).toString("hex");
    if (LINK_KEY_RE.test(key)) return key;
  }
  throw new Error("dashboardLink: random source cannot produce a link key");
}

/**
 * 首次生成：已有合法口令就用它；没有就**原子发布**一个——先在同目录写一个内容完整的唯一临时
 * 文件（wx），再用 `linkSync` 不覆盖地发布（与 launch.lock 同一写法）。所以目标文件要么不存在，
 * 要么内容已经是完整的 64 位十六进制，读者永远看不到半写。
 * 并发创建时输的一方读对方那份完整文件采用之，**绝不覆盖**；已有文件却内容是坏的同样不覆盖，
 * 如实返回 { ok: false, reason: "corrupt" }（拉起的一方用换口令修它）。
 *
 * @param {string} file
 * @param {{randomBytesFn?: Function, io?: object}} [opts] — io 是测试缝（writeFileSync/linkSync/unlinkSync/readFileSync）
 * @returns {{ok: true, key: string, created: boolean}|{ok: false, reason: "corrupt"|"unreadable"|"io_error"}}
 */
export function ensureLinkKey(file, { randomBytesFn = randomBytes, io = {} } = {}) {
  const fs = { writeFileSync, linkSync, unlinkSync, readFileSync, ...io };
  const existing = inspectLinkKeyWith(fs, file);
  if (existing.status === "ok") return { ok: true, key: existing.key, created: false };
  if (existing.status === "corrupt") return { ok: false, reason: "corrupt" };
  if (existing.status === "unreadable") return { ok: false, reason: "unreadable" };
  let candidate;
  try {
    candidate = newLinkKey(randomBytesFn);
  } catch {
    return { ok: false, reason: "io_error" };
  }
  const tmp = `${file}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
  try {
    fs.writeFileSync(tmp, candidate, { flag: "wx" }); // 临时文件：内容一次写全
    fs.linkSync(tmp, file); // 不覆盖地发布（目标已存在 → EEXIST）；发布即完整
  } catch (error) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // 临时文件可能根本没建出来
    }
    if (error?.code === "EEXIST") {
      const raced = inspectLinkKeyWith(fs, file);
      if (raced.status === "ok") return { ok: true, key: raced.key, created: false };
      return { ok: false, reason: raced.status === "absent" ? "io_error" : raced.status };
    }
    return { ok: false, reason: "io_error" };
  }
  try {
    fs.unlinkSync(tmp); // 发布成功后 tmp 是同一 inode 的另一个名字
  } catch {
    // 删不掉无害
  }
  return { ok: true, key: candidate, created: true };
}

/** inspectLinkKey 的 io 可注入版本（ensureLinkKey 的测试缝）。 */
function inspectLinkKeyWith(fs, file) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    return error?.code === "ENOENT" ? { status: "absent" } : { status: "unreadable" };
  }
  const key = normalizeKey(text);
  return key === null ? { status: "corrupt" } : { status: "ok", key };
}

/**
 * 换口令：新口令先写进同目录的唯一临时文件（wx），再原子改名到 link.key。
 * 改名的瞬间就是生效点：此后开始鉴权的请求只认新值；已经发出或在途的响应不追回。
 *
 * 第 241 批续修：提交（rename）之前调用一次 `assertCommit()`——拉起实例的一方用它复核自己还
 * 持有启动锁；不持有就**不提交**（删掉临时文件、旧口令原样保留），并把这个错误抛给调用方。
 *
 * @param {string} file
 * @param {{randomBytesFn?: Function, assertCommit?: Function}} [opts]
 * @returns {{key: string}}
 */
export function rotateLinkKey(file, { randomBytesFn = randomBytes, assertCommit } = {}) {
  const key = newLinkKey(randomBytesFn);
  const tmp = `${file}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
  try {
    writeFileSync(tmp, key, { flag: "wx" });
  } catch {
    throw new Error("dashboardLink: cannot write the link key file");
  }
  try {
    if (typeof assertCommit === "function") assertCommit(); // 失去锁：抛出，不提交
    renameSync(tmp, file); // 原子替换：读者要么看到旧值，要么看到新值
  } catch (error) {
    try {
      unlinkSync(tmp);
    } catch {
      // 临时文件可能没建出来或已被别的收尾拿走
    }
    if (error?.code === "LOCK_LOST") throw error; // 锁错误的原文留给控制面识别
    throw new Error("dashboardLink: cannot write the link key file");
  }
  return { key };
}
