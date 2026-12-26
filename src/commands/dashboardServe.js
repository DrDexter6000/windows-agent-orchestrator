// src/commands/dashboardServe.js
//
// 第 145b 批（决定 0131 第 2 条；修正一 #8/#11、修正二 #4/#5/#7 改定）：常驻看板实例进程
// （`wao dashboard serve`——内部入口，由 `wao dashboard` 拉起）。
//
// 第 272 批（Owner 12-12 决定）：本机浏览器免密打开 http://127.0.0.1:<port>/ 看到数据；
// 旧版本留下的 link.key 启动时顺手删掉（删不掉不影响启动）。
//
// LAN 批（第 1A 批）：缺省双开——`lan: true` + host "0.0.0.0"（本机免密 + 局域网口令锁，
// 见 ownerDashboardServer）；`--local-only` 显式退回 `lan: false` + "127.0.0.1"；
// `--lan-host <IPv4>` 多网卡手动指定（与 --local-only 互斥）。局域网地址在监听成功后
// 选址一次（显式给的优先），写进候选记录——启动器只抄事实进 instance.json，口令/票据/
// 会话由本进程内存持有，绝不进任何文件、环境变量、命令行或 URL。
//
// 生命周期：
//   - 两层状态目录（根/实例）核对通过后删掉旧口令文件（尽力而为），再监听；/health 回本实例 nonce。
//   - 候选记录端口、pid、nonce、OS 创建时间、监听口径（bindHost/lanHost）与**自己加载的 build**
//     （instance.json 记录的是它，不是父进程的快照）；
//   - 每秒轮询：
//       · 截止时间到了还没被发布（迟到的失败者）→ 收尾退出，但先**再读一次**记录，确实
//         不是自己才退出（启动器在截止前一刻发布的，不能因为一次读在发布前就退）；读不出
//         就下一轮再看，但截止之后一直读不出超过一个拉起期限也退出（不能永远活着）；
//       · 发布后判定"被替换"只有两种情况：读到别的代际，或**连续两次**确实不存在；
//         读出错、或读到但内容不认识，都按"下一轮再看"（记录在被别人换写的瞬间读不到是正常的）；
//       · 发现 nonce 对得上的 stop-<g>.request → 优雅退出；
//   - 每条失败路径（监听前与监听后）都走同一个收尾：写 result-<g>.json、有界关服务、
//     按退出码退出——包括读不出自己的创建时间、写候选失败、日志写失败；
//   - 优雅退出：停接收、先断流、server.close() + closeAllConnections()；close() 与
//     整体预算 DASHBOARD_STOP_BUDGET_MS 赛跑，**到点无论 close() 是否完成都退出**
//     （退出码 1；正常停机退出码 0）；最后只在 instance.json 仍是自己代际时按内容
//     核对地删掉它，并删掉自己这一代的 candidate-<g>.json 与 stop-<g>.request；
//   - 重启、代码升级都不换地址（端口优先沿用上次的，见 last-port.json）；
//   - 不开机自启、不设闲置退出。
//
// 已知局限（一句话一条）：
//   - 145b 之前的前台实例没有 instance.json，新代码发现不了也停不了它，要手动关闭。
//   - 拉起中、尚未发布时运行 `wao dashboard stop`，会报"没有实例"（还没有记录可停）。
//   - 同一台电脑上的其他账户与沙箱程序能读本机免密的看板（Owner 已接受）；局域网侧
//     有口令锁，口令强度是 40-bit 易读码。

import { resolve } from "node:path";

import { parseOptions } from "./shared.js";
import { createOwnerDashboardServer } from "../ownerDashboardServer.js";
import { createQuotaBoard } from "../application/quotaBoard.js";
// LAN 批：局域网选址（shared 平台层注入读数；serve 进程在本机跑，读真实网卡表）。
import { selectLanAddresses, isValidLanIpv4 } from "../platform/lanAddress.js";
import {
  normalizeRunDir,
  stateDirFor,
  DASHBOARD_INSTANCE_POLL_MS,
  DASHBOARD_LAUNCH_DEADLINE_MS,
  DASHBOARD_STOP_BUDGET_MS,
} from "../application/dashboardPaths.js";
import { verifyDashboardStateDir } from "../application/dashboardAcl.js";
import {
  writeResultRecord,
  writeCandidateRecord,
  readInstanceRecordEx,
  readStopRequest,
  removeInstanceRecordIfGeneration,
  removeOwnGenerationFiles,
  removeLegacyLinkKey,
  createInstanceLogger,
  instanceLogFileOf,
} from "../application/dashboardFiles.js";
import { readProcessCreatedAt, listenerPidsOfPort } from "../application/dashboardWinFacts.js";
import { buildSnapshotFromFacts } from "../application/dashboardBuild.js";
import { readServerBuildFacts } from "../application/serverBuildFacts.js";

const GENERATION_RE = /^[0-9a-f]{16}$/;

/**
 * `wao dashboard serve --run-dir <abs> --state-root <abs> --generation <16hex>
 * [--port N] [--deadline <epochMs>] [--local-only] [--lan-host <IPv4>]`（内部入口）。
 * 缺省双开（lan: true，host "0.0.0.0"）；--local-only 退回纯本机；--lan-host 与
 * --local-only 互斥，值必须是合法的局域网 IPv4（fail-closed）。
 *
 * @param {string[]} args — serve 之后的参数
 * @param {object} config — 进程配置（serve 只用显式参数，不读 config 的路径）
 * @param {object} [injections] — { createServerFn, verifyStateDirFn, readCreatedAtFn, exitFn, log,
 *   stopBudgetMs, writeCandidateFn, createLoggerFn, buildSnapshotFn, readInstanceFn,
 *   nowFn, pollMs, selectLanAddressesFn }（测试缝；exitFn 缺省是 process.exit）
 */
export async function dashboardServeCommand(args, config, injections = {}) {
  const options = parseOptions(args);
  const log = injections.log ?? (() => {});
  const createServerFn = injections.createServerFn ?? createOwnerDashboardServer;
  const verifyStateDirFn = injections.verifyStateDirFn ?? verifyDashboardStateDir;
  const readCreatedAtFn = injections.readCreatedAtFn ?? readProcessCreatedAt;
  const exitFn = injections.exitFn ?? ((code) => process.exit(code));
  const stopBudgetMs = injections.stopBudgetMs ?? DASHBOARD_STOP_BUDGET_MS;
  const writeCandidateFn = injections.writeCandidateFn ?? writeCandidateRecord;
  const createLoggerFn = injections.createLoggerFn ?? createInstanceLogger;
  const buildSnapshotFn = injections.buildSnapshotFn ?? (() => buildSnapshotFromFacts(readServerBuildFacts()));
  const readInstanceFn = injections.readInstanceFn ?? readInstanceRecordEx;
  const nowFn = injections.nowFn ?? Date.now;
  const pollMs = injections.pollMs ?? DASHBOARD_INSTANCE_POLL_MS;
  const selectLanAddressesFn = injections.selectLanAddressesFn ?? selectLanAddresses;
  // 回环归属查询（LAN 批的双开防影子核验；测试注入缝）。
  const loopbackOwnersFn = injections.loopbackOwnersFn ?? listenerPidsOfPort;

  const runDirArg = options.runDir;
  const stateRootArg = options.stateRoot;
  const generation = options.generation;
  if (typeof runDirArg !== "string" || typeof stateRootArg !== "string" || typeof generation !== "string" || !GENERATION_RE.test(generation)) {
    throw new Error("dashboard serve 需要 --run-dir、--state-root 与 16 位十六进制的 --generation");
  }
  // LAN 批：监听口径。缺省双开；--local-only 退回纯本机（无值旗标——带值或 = 形态
  // 一律 fail-closed，绝不静默开局域网）；--lan-host 多网卡手动指定
  // （parseOptions 把“旗标后面没有值”表达成 true——同样按缺值拒绝）。
  if (options.localOnly !== undefined && options.localOnly !== true) {
    throw new Error("--local-only 不带值；要纯本机监听请只写 --local-only");
  }
  if (args.some((a) => typeof a === "string" && a.startsWith("--local-only="))) {
    throw new Error("--local-only 不带值；要纯本机监听请只写 --local-only");
  }
  const localOnly = options.localOnly === true;
  const lanHostArg = options.lanHost;
  if (lanHostArg === true) throw new Error("--lan-host 后面缺一个局域网 IPv4 地址");
  if (lanHostArg !== undefined && lanHostArg !== null
    && (typeof lanHostArg !== "string" || !isValidLanIpv4(lanHostArg))) {
    throw new Error("--lan-host 需要一个合法的局域网 IPv4 地址");
  }
  if (localOnly && lanHostArg !== undefined && lanHostArg !== null) {
    throw new Error("--local-only 与 --lan-host 不能同时使用");
  }
  const lan = !localOnly;
  const bindHost = localOnly ? "127.0.0.1" : "0.0.0.0";
  // 局域网地址：显式 --lan-host 优先并传给服务端（固定进白名单与 /api/lan）；自动选址
  // 的结果**只进候选记录**（供 status 展示），不传给服务端——服务端自己按 5 秒 TTL
  // 动态刷新，避免把启动瞬间选出的 IP 永久写死进白名单。
  let lanHost = null;
  if (lan && typeof lanHostArg === "string") {
    lanHost = lanHostArg;
  } else if (lan) {
    let picked = null;
    try {
      picked = selectLanAddressesFn().primary;
    } catch {
      picked = null;
    }
    lanHost = typeof picked === "string" ? picked : null;
  }
  let port = 0;
  if (options.port !== undefined && options.port !== null && options.port !== true) {
    const n = Number(options.port);
    if (!Number.isInteger(n)) throw new Error("--port must be an integer");
    port = n;
  }
  const deadline = Number.isInteger(Number(options.deadline)) && Number(options.deadline) > 0
    ? Number(options.deadline)
    : nowFn() + DASHBOARD_LAUNCH_DEADLINE_MS;

  const runDir = normalizeRunDir(resolve(runDirArg));
  const stateRoot = resolve(stateRootArg);
  const stateDir = stateDirFor(runDir, stateRoot);

  let server = null; // 监听成功后非空；fail() 需要在声明前引用它，所以提前声明
  let serveExitCode = 0; // 本命令自己的退出码（process.exitCode 是进程级全局，测试同进程复用会串味）
  let logger = null;

  /**
   * 写一行实例日志；写失败返回 false（绝不把一次日志故障变成未捕获异常）。
   * 修正一 #8：日志写失败也是启动期失败，要走统一的收尾（写结果、关服务、按退出码退出）。
   */
  const say = (text) => {
    if (logger === null) return false;
    try {
      logger.line(text);
      return true;
    } catch {
      return false;
    }
  };

  /**
   * 统一失败收尾（修正一 #8）：写本代际的失败结果（尽力）、有界关掉已起的服务、按
   * 退出码 1 退出。监听前与监听后的每条失败路径都走这里——不抛错、不挂住。
   */
  const fail = async (reason, note) => {
    serveExitCode = 1;
    try {
      await writeResultRecord(stateDir, generation, reason);
    } catch {
      // 结果写不进（极端）：父进程按超时收口
    }
    say(`serve failed: ${reason}${note ? ` (${note})` : ""}`);
    log(`serve failed: ${reason}${note ? ` (${note})` : ""}`);
    if (server !== null) {
      await boundedClose();
    }
    exitFn(serveExitCode); // 生产：process.exit 不返回；测试缝：返回后命令收口
  };

  /** 启动期的日志：写失败按 serve_error 收口（返回 false 时调用方直接 return）。 */
  const logOrFail = async (text) => {
    if (say(text)) return true;
    await fail("serve_error", "instance log");
    return false;
  };

  /** 有界关服务：close() 与预算赛跑，到点硬断连接（真正解不开的是在途刷新的等待）。 */
  const boundedClose = async () => {
    let timer = null;
    const hard = new Promise((resolveHard) => {
      // 不 unref：close() 卡在在途刷新上时，事件循环里可能只剩这个定时器——它必须能
      // 到点把预算用尽这件事落定（否则进程会带着没关完的服务静默退出）。
      timer = setTimeout(() => {
        try { server.server?.closeAllConnections?.(); } catch { /* 已关 */ }
        resolveHard("budget");
      }, stopBudgetMs);
    });
    const closing = Promise.resolve()
      .then(() => server.close()) // 同步 throw 也归到 "closed"（关不掉不改变退出路径）
      .then(() => "closed", () => "closed");
    try {
      return await Promise.race([closing, hard]);
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  };

  // 1. 两层状态目录核对（只核对不修改；不过即拒绝）。
  const verified = await verifyStateDirFn(stateRoot, stateDir);
  if (verified.ok !== true) {
    await fail("state_dir_rejected", verified.reason);
    return;
  }

  // 1b. 旧版本留下的链接口令：新代码不读不写，还在就顺手删掉（删不掉不影响启动）。
  removeLegacyLinkKey(stateDir);

  // 2. 日志（每代重写；绝不记录 URL、请求头、口令——只喂事件词与数字）。
  try {
    logger = createLoggerFn(instanceLogFileOf(stateDir));
  } catch {
    await fail("serve_error", "instance log");
    return;
  }
  // 修正一 #8：实例日志写不进去也是启动失败——同一条收尾，不抛错、不挂住。
  if (!await logOrFail(`serve start generation ${generation} port ${port} bind ${bindHost}`)) return;

  // 3. 服务（构造即校验固定静态资源，缺了起不来）。车道页的额度面由进程配置里的
  //    注册表路径（已按安装根解析）建出来；没有配置就不建，/api/quota 应答全空、不读。
  //    LAN 批：缺省 lan:true + host 0.0.0.0（本机免密 + 局域网口令锁）；--local-only
  //    退回 lan:false + 127.0.0.1。只有显式 --lan-host 才把 lanHost 传给服务端（固定）；
  //    自动选址时不传——服务端按 5 秒 TTL 自己刷新。配置里只有监听事实，没有任何秘密。
  try {
    server = createServerFn({
      runDir, port,
      lan,
      host: bindHost,
      ...(lan && typeof lanHostArg === "string" ? { lanHost: lanHostArg } : {}),
      ...(typeof config?.registry === "string" && config.registry.length > 0
        ? { quotaBoard: createQuotaBoard({ registryPath: config.registry }) }
        : {}),
    });
  } catch {
    say("server construction failed");
    await fail("assets_missing");
    return;
  }

  // 4. 监听（端口被占 → port_in_use；不把占用者当看板，也不杀它）。
  let address;
  try {
    address = await server.listen();
  } catch (error) {
    say(`listen failed: ${typeof error?.code === "string" ? error.code : "unknown"}`);
    await fail(error?.code === "EADDRINUSE" ? "port_in_use" : "listen_failed");
    return;
  }

  // LAN 批：双开绑定的是通配地址 0.0.0.0——Windows 上通配 bind 能与既有的回环监听
  // 共存，而指向 127.0.0.1:<port> 的连接会被那个监听抢走（本机书签静默打到别人头上，
  // 健康核对也会打到它）。监听成功后立刻核对回环归属：回环口径下已经有别人（通配
  // bind 的自己不在这个口径里）→ 这条回环路由不是我们的 → 按“端口被占”收口，
  // 启动器的换端口重试照常工作。查询读不出（null）≠ 有人：如实继续（不猜）。
  if (lan) {
    let loopbackOwners = null;
    try {
      loopbackOwners = await loopbackOwnersFn(address.port, { bindHost: "127.0.0.1" });
    } catch {
      loopbackOwners = null;
    }
    if (loopbackOwners !== null && loopbackOwners.length > 0) {
      say(`loopback shadowed on port ${address.port}`);
      await fail("port_in_use", "loopback shadowed");
      return;
    }
  }
  if (!await logOrFail(`listening port ${address.port}`)) return;

  // 5. 候选：创建时间读得出、build 快照读得出才写得出（父进程按候选核对身份）。
  const processCreatedAt = await readCreatedAtFn(process.pid);
  if (typeof processCreatedAt !== "number" || !Number.isFinite(processCreatedAt)) {
    say("own creation time unreadable");
    await fail("serve_error", "creation time");
    return;
  }
  const build = await buildSnapshotFn();
  try {
    await writeCandidateFn(stateDir, generation, {
      port: address.port,
      pid: process.pid,
      nonce: server.nonce,
      processCreatedAt,
      build, // 修正一 #11：实际服务的子进程自己报告 build
      bindHost, // LAN 批：监听事实（启动器照抄进 instance.json；复用检查按它比口径）
      lanHost, // 显式 --lan-host 或自动选址；本机-only 模式固定 null
    });
  } catch (error) {
    say(`candidate write failed: ${typeof error?.code === "string" ? error.code : "unknown"}`);
    await fail("serve_error", "candidate write");
    return;
  }
  // 候选写出之后日志再坏也不该杀掉一个已经能服务的实例：只静默，不再把日志当启动门。
  say(`candidate written pid ${process.pid}`);

  // 6. 代际轮询：截止前没被发布、发布后被替换、或收到对得上的停机请求 → 退出。
  let published = false;
  let stopping = false;
  let polling = false;
  let pollTimer = null;
  let absentStreak = 0; // 发布后连续"确实不存在"的次数

  let settleStopped;
  const stopped = new Promise((resolveStopped) => { settleStopped = resolveStopped; });

  /** 看到自己的发布（只清"连续不存在"的计数；没有别的清理要启动）。 */
  function markPublished() {
    absentStreak = 0;
    published = true;
  }

  const isOwn = (read) => read.status === "present" && read.record !== null && read.record.generation === generation;

  async function poll() {
    if (stopping || polling) return;
    polling = true;
    try {
      const stopNonce = await readStopRequest(stateDir, generation);
      if (stopNonce === server.nonce) {
        await gracefulStop("stop-request", 0);
        return;
      }
      const read = await readInstanceFn(stateDir);
      if (isOwn(read)) {
        markPublished();
        return;
      }
      if (!published) {
        if (nowFn() < deadline) return; // 还在等发布：现在"没有"本来就是常态
        // 截止到了而前面那次读没看到自己的发布：再读一次——启动器可能在截止前一刻刚发布。
        // 确实不是自己才退出；读不出就下一轮再看——但不能永远看下去：截止之后一直读不出，
        // 持续超过一个拉起期限，就按"截止未发布"退出（否则这个没被发布的候选会一直活着，
        // 而且没人能说出它的 pid）。每一次成功的读都会走到上面的两条出口，所以走到这里
        // 且已超过期限，就说明截止之后每一轮都读不出。
        const again = await readInstanceFn(stateDir);
        if (isOwn(again)) {
          markPublished();
          return;
        }
        if (again.status === "error" && nowFn() - deadline <= DASHBOARD_LAUNCH_DEADLINE_MS) return;
        await gracefulStop("deadline-passed-unpublished", 0);
        return;
      }
      // 已发布，但记录不是自己的了：
      if (read.status === "error" || (read.status === "present" && read.record === null)) {
        // 读出错，或在但内容不认识（外部非原子写到一半等）= 拿不准，下一轮再看（不算"确实
        // 不存在"，也不算"别的代际"）。活进程配坏记录的收场在 `wao dashboard` 一侧（报 pid）。
        absentStreak = 0;
        return;
      }
      if (read.status === "absent") {
        // 别人原子换写的瞬间也可能读到"不存在"：连续两次确实不存在才算被替换。
        absentStreak += 1;
        if (absentStreak >= 2) await gracefulStop("superseded", 0);
        return;
      }
      await gracefulStop("superseded", 0); // 读到别的代际：被替换了
    } catch {
      // 一次轮询读失败下一轮再看
    } finally {
      polling = false;
    }
  }

  /**
   * 优雅退出（修正一 #8）：停接收、先断流（server.close 内部先 closeAll 流连接），
   * close() 与整体预算赛跑——到点无论 close() 是否完成都退出（退出码 1；正常路径 0）。
   * 最后：只在 instance.json 仍是自己代际时按内容核对地删它；删掉自己这一代的
   * candidate-<g>.json 与 stop-<g>.request。
   */
  async function gracefulStop(reason, code) {
    if (stopping) return;
    stopping = true;
    if (pollTimer !== null) clearInterval(pollTimer);
    say(`stopping: ${reason}`);
    const outcome = await boundedClose();
    if (outcome === "budget") {
      say("stop budget exhausted");
      serveExitCode = 1;
    } else {
      serveExitCode = code;
    }
    try {
      await removeInstanceRecordIfGeneration(stateDir, generation);
    } catch {
      // 删不掉：留下记录，下次启动按失效处理
    }
    try {
      await removeOwnGenerationFiles(stateDir, generation);
    } catch {
      // 同上
    }
    say("stopped");
    exitFn(serveExitCode); // 生产：到此为止；测试缝：返回后落定 stopped
    settleStopped();
  }

  pollTimer = setInterval(() => { poll(); }, pollMs);
  pollTimer.unref?.();

  // 主流程等停机：真实进程由监听句柄与定时器撑着，优雅停机经上面的收口退出。
  await stopped;
}
