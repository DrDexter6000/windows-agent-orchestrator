// src/backgroundRunner.js
//
// P2（M7）：后台生命周期接管 / detached runner。
//
// 06-18 事故架构洞：fire-and-forget 派发的孤儿会话脱离任何 WAO 进程——所有防线
// （token 闸门 S1-1 / 事件轮询 / 兜底 abort）全活在 waitForCompletion() 内部，
// 孤儿会话无人消费事件流 → 状态不推进 → 失控烧 token（06-18：7.4h，半周 quota）。
// TD-39 的 fire-and-forget 护栏只是拒绝无人值守，并不接管生命周期。
//
// 本模块是正解：detached runner 进程**拥有** worker handle，驱动 waitForCompletion
// （含 token 闸门 + 观察到期通知 + 兜底 abort），写共享 transcript（文件，跨进程）。
// CLI 用 --background flag fork 一个跑本模块的 detached 子进程，拿 runId 立即返回，
// runner 独立活到 run 结束。process 死即会话死；serve 类由 waitForCompletion 内的
// 三层防线兜底。runtime-agnostic（不按 backend 名分支）。
//
// ADR-0030（TD-151）：等待窗到期在 runner 内同样 = 通知不杀——waitForCompletion 只落
// run.observation_deadline_reached 事实，runner 继续监督到自然终态（TD-148 主害的钉）。
//
// 进程内核心函数 runBackground 可单测；CLI 入口 runMain 解析 argv 后调它。
// resume 模式（--resume-run-id）：`resume` 不带 --wait 的接管通道——CLI fork 本 runner
// 以 detached 形状持有续跑 worker（修复 TD-148 姊妹脸 (a)：CLI 进程被 ref'd 子管道
// 吊住静默挂起），runner 驱动续跑到自然终态。

import { RunManager, ResumeClaimConflictError, ReadOnlyWorktreeRequiredError, normalizeRouteFact } from "./runManager.js";
import { backendFor } from "./backends/factory.js";
import { getWaoCliPath } from "./waoCliPath.js";
import { readRegistry } from "./registry.js";
import { normalizeAgent } from "./registry.js";
// b158a：runner 的注册表读取接到生效视图——启用决定只认派发方显式传入的
// --lanes-merge（sha256:<hex>；对象 registry 注入缝可用 opts.lanesMergeDoc
// 显式给表）。
import { registryFromDoc } from "./registry.js";
import { appendDurableResumeFailure, durableResumeFailureCode } from "./resumeFailureFact.js";
import { resolveTranscriptPath } from "./projectBuckets.js";
import { JsonlTranscript, findLastEventSeq, findState, readTranscript, TERMINAL_STATES, STATE_CHANGE_REASON, transcriptPathFor, parseTags, persistedOwnerTaskType } from "./transcript.js";

import { checkNodeVersion } from "./nodeVersionGuard.js";
import { fileURLToPath } from "node:url";
import { isEntryModule } from "./entryPoint.js";
import { unlinkSync, statSync } from "node:fs";
import { validateSessionReuseRouting } from "./application/sessionReuse.js";
import { loadLanesConfig, resolveDispatchTarget, listRoleLibrary } from "./dispatchResolution.js";
import { laneFingerprint as laneFingerprintOf } from "./application/identityProjection.js";
import { loadRoleContract, roleContractSha256 } from "./application/roleContract.js";
import { PROMPT_STDIN_FLAG, promptDigest, readRunnerPrompt } from "./runnerPrompt.js";
// TD-341（第 89 批 A）：runner stderr 证据文件的路径 SSOT（adapters→application 下向）。
import { runnerStderrPath } from "./application/runnerStderr.js";
// B91（TD-337/TD-345）：owner 心跳租约的写/释放收进 application 层（原子替换写，
// 读法 SSOT 仍在 ownerLiveness.js）。runner 与 run_delivery_repackage 的验证
// 期间共用同一套；本文件是 adapters，下向 import 合法（runnerStderr.js 同款）。
// 租约（.owner-<runId> {pid, heartbeatAt}）供 settle、运行清单与看板判运行归属：
// 心跳新鲜 = 有监督进程还在驱动，缺席证明因此拒绝（双所有者 = 06-18 孤儿变体）。
import {
  clearOwner,
  writeOwnerHeartbeat,
  OWNER_HEARTBEAT_INTERVAL_MS,
} from "./application/ownerLeaseWrite.js";

// TD-341（第 89 批 A；二轮续修 1 收紧）：runner stderr 证据文件的进程级有序退出
// 钩子。**只在退出码为 0 且文件为空时**同步删除——非空一律留着：之前的崩溃证据
//（V8 abort 的 FATAL ERROR——resume 接管以 append 打开同一文件，接管的 runner
// 干净跑完也不能抹掉它）、本进程写的报错（appendDurableResumeFailure 写不进转录
// 时只落 stderr）、Node 警告都算。被强杀、V8 abort 不走退出钩子，文件自然留下。
// 刻意不挂在 clearOwner 上：clearOwner 也在失败路径先执行，之后顶层 catch 才写
// stderr，删早了最后的报错会写进已删除的文件。
/**
 * 退出钩子本体（导出供测试）：code === 0 **且**文件大小为 0 → 同步删除
 * .runner-<runId>.stderr。同步-only（process "exit" 钩子合同）；stat 或 unlink
 * 失败照旧吞掉（文件本就不在、删不掉：留着无害）。
 * @param {number} code
 * @param {string} runDir
 * @param {string} runId
 */
export function cleanupRunnerStderrOnExit(code, runDir, runId) {
  if (code !== 0) return;
  const path = runnerStderrPath(runDir, runId);
  try {
    if (statSync(path).size !== 0) return; // 非空：证据在，留着
  } catch {
    return; // stat 不到（不在/读不了）：不动
  }
  try { unlinkSync(path); } catch { /* 删不掉：留着无害 */ }
}

// 同一 (runDir, runId) 只注册一次（测试进程内多次调 runMain 不叠加监听器）。
const armedRunnerStderrCleanups = new Set();

/**
 * 在目标进程上挂退出钩子（runMain 调用；测试可传假 process 捕获注册动作）。
 * @param {object} targetProcess — 须有 .on("exit", fn)
 * @param {string} runDir
 * @param {string} runId
 */
export function armRunnerStderrCleanup(targetProcess, runDir, runId) {
  const key = `${runDir}\u0000${runId}`;
  if (armedRunnerStderrCleanups.has(key)) return;
  armedRunnerStderrCleanups.add(key);
  targetProcess.on("exit", (code) => cleanupRunnerStderrOnExit(code, runDir, runId));
}

// 测试用：registry 以对象形式注入时，走同一合成器构造内存句柄（readRegistry
// 形状）。对象注入=测试缝：显式给 opts.lanesMergeDoc 时与那份表合成，缺省用
// EMPTY_LANES_DOC（自包含，"off"语义只留在这里）。
function makeObjectRegistry(registryObj, lanesMergeDoc) {
  return async (path, lanesDoc) => registryFromDoc(
    registryObj,
    lanesMergeDoc !== undefined ? lanesMergeDoc : lanesDoc,
  );
}

// backend 构造收敛于共享工厂 src/backends/factory.js（runner / shared 共用）。
// 不复用 cli.js：它拉入整棵命令树；本模块是被 CLI 按路径 fork 的 detached 独立进程
// 入口，从工厂 import 构造器。

/**
 * b158a 修复一：--lanes-merge 参数的形状（off | sha256:<hex>）。
 * 返回 null = 形状不合法（调用方按 lanes_merge_spec_missing 拒绝）。
 */
export function parseLanesMergeSpec(raw) {
  if (raw === "off") return { mode: "off" };
  const m = /^sha256:([0-9a-f]{64})$/.exec(String(raw ?? ""));
  return m ? { mode: "sha256", sha256: m[1] } : null;
}

/**
 * b158a 修复一：runner 的车道合并决定——**只认派发方显式传递的 --lanes-merge**
 *（off | sha256:<hex>），不再按路径猜（旧实现的 isPairedDefaultRegistry 路径
 * 猜测会在 config.registry 自定义/大小写异拼写时与派发侧判反，普通后台运行
 * 静默用私有旧四轴起跑）。返回 { doc, refusal }：
 *   - 对象 registry（测试/嵌入注入缝）：照旧——opts.lanesMergeDoc 显式给表，
 *     缺省自包含（EMPTY_LANES_DOC），无 refusal。"off"只留在这条缝。
 *   - 字符串/缺席路径：只认 sha256:<hex>（任何路径都合并车道表，
 *     "off"不再是路径注册表的选项）——runner 自己读表，读到的哈希与传来的不同
 *     → refusal="lanes_changed_since_dispatch"（认证门/解析/预检看过的是旧表，
 *     runner 不能用新表起跑——只改 effort 也算）；缺省/形状不合法（含 off）→
 *     refusal="lanes_merge_spec_missing"（旧父进程，拒绝而非当停用）。
 *   - 表读不出/不合法：doc 原样传出，由合成器（registryFromDoc）以
 *     lanes_merge_unavailable 具名拒绝（不回退私有旧四轴）。
 */
export function runnerLanesMergeDecision(opts, loadLanesConfigFn = loadLanesConfig) {
  if (typeof opts.registry === "object" && opts.registry !== null) {
    return { doc: opts.lanesMergeDoc !== undefined ? (opts.lanesMergeDoc ?? null) : null, refusal: null };
  }
  const raw = opts["lanes-merge"] ?? opts.lanesMergeSpec;
  const spec = parseLanesMergeSpec(raw);
  // "off" 只给对象注入缝（上方分支）；路径注册表缺这份表就无法合成车道条目。
  if (spec === null || spec.mode !== "sha256") return { doc: null, refusal: "lanes_merge_spec_missing" };
  const doc = loadLanesConfigFn();
  if (doc?.sha256 !== spec.sha256) return { doc: null, refusal: "lanes_changed_since_dispatch" };
  return { doc, refusal: null };
}

/**
 * 进程内核心：驱动一个 run 到终态。可单测，也可被 detached 进程入口调用。
 * 拥有 worker handle 的完整生命周期（waitForCompletion 内的闸门/abort 都生效）。
 *
 * @param {object} opts
 * @param {string} opts.agentId
 * @param {string} opts.prompt
 * @param {object|string} opts.registry - registry 对象或路径
 * @param {string} opts.runDir
 * @param {Function} [opts.fetchImpl] - 测试注入（HTTP 家族）
 * @param {number} [opts.waitTimeout] - explicit override (becomes "explicit" tier)
 * @param {number} [opts.globalWaitTimeout] - server-owned global config.waitTimeout
 * @param {number} [opts.pollInterval]
 * @param {object} [opts.scorecardRules]
 * @param {string} [opts.modelOverride] — R10-A per-dispatch model id (--model);
 *   RunManager.start synthesizes it over the registry model policy
 * @param {string} [opts.reasoningOverride] — R11-1 per-dispatch reasoning
 *   effort (--reasoning); RunManager.start synthesizes it over the registry
 *   reasoning policy (only `.effort` replaced)
 * @param {"alias"|undefined} [opts.resolvedFrom] — 0045 W4d 身份来源注记：
 *   alias 派发也走 lane/role 执行，但 run.started.resolvedFrom 仍记 alias
 * @param {string} [opts.reuseMaterial] — 派发冻结的身份材料 JSON（runMain 从
 *   --reuse-material-json 原样转发；启动前与当前注册表重算值比对）
 * @param {Function} [opts.loadRoleContractFn] — 启动前材料复核的角色正文
 *   读取缝（缺省 loadRoleContract；测试模拟派发后正文变更，不写共享角色库）
 * @param {string} [opts.taskType] — 决定 0131 §5：派发时已知的任务类型
 *   （--task-type）；RunManager.start 校验闭集并固化进 run.started.taskType
 * @returns {Promise<{runId, completed, failed, timedOut, error, observationDeadlineReached}>}
 *   ADR-0030（TD-151）：observationDeadlineReached=true 表示等待窗到期事实已落盘
 *   （run.observation_deadline_reached）——到期不杀 worker，completed/failed 是
 *   自然终态；timedOut 只对 legacy 终态转录为 true（新 run 恒 false）。
 */

/** 0045 W3c：解析/校验类失败的具名收口（W2b 形状提炼）——run.error + failed 终态，零 spawn。 */
// D2-②b：runner 侧转录定位——已决定桶目录（--transcript-dir）时 O(1) 直取；
// 无提示（旧父进程/旧档）走读侧解析链（平铺→全桶扫描）。
function runnerTranscriptPath(runDir, transcriptDir, runId) {
  return transcriptDir ? transcriptPathFor(transcriptDir, runId) : resolveTranscriptPath(runDir, runId);
}

async function failClosedResolution(runDir, runId, agentId, code, message, transcriptDir = null) {
  // D2-②b：有已决定桶目录则写桶内（与父进程事实同址）；无则旧平铺形状。
  const transcriptPath = transcriptDir
    ? transcriptPathFor(transcriptDir, runId)
    : transcriptPathFor(runDir, runId);
  try {
    const t = new JsonlTranscript(transcriptPath, { runId, agentId: agentId ?? "unknown", initialSeq: 0 });
    // b158a 修复一：直接进程内调用（无派发侧预写转录）时先补 pending 初始化，
    // 再落 failed——run.error + 终态都是持久失败记录。父进程（runDispatch）已
    // 预写 pending 时不再重复 transition（同一账本会多一条 pending→pending）。
    let existing = null;
    try { existing = await readTranscript(transcriptPath); } catch { existing = null; }
    if (existing === null || existing.length === 0) {
      await t.transitionState(null, "pending", STATE_CHANGE_REASON.created);
    }
    await t.append("run.error", { phase: "dispatch_resolution", error: code, message });
    await t.transitionState("pending", "failed", STATE_CHANGE_REASON.dispatch_resolution_failed);
  } catch { /* best effort — the returned failure is the primary surface */ }
  return { runId, completed: false, failed: true, timedOut: false, error: `dispatch_resolution: ${code}: ${message}` };
}

export async function runBackground(opts = {}) {
  const { agentId, prompt, runDir } = opts;
  // D2-②b decide-once：父进程（runDispatch）已定的转录桶目录——收到即用，
  // 不重推（缺参=旧代码父进程 → 按旧方式写平铺，规格 §6.11-1）。
  const transcriptDir = typeof opts.transcriptDir === "string" && opts.transcriptDir.length > 0 ? opts.transcriptDir : null;
  const runId = opts.runId ?? `run_${new Date().toISOString().replace(/[-:.TZ]/g, "")}${Math.random().toString(36).slice(2, 8)}`;
  if (!agentId) throw new Error("runBackground: agentId required");
  if (!prompt) throw new Error("runBackground: prompt required");
  if (!runDir) throw new Error("runBackground: runDir required");

  // P2′（2026-10-04 双席会审 coder_mm，consult_20261004204955653fko0i0）：心跳
  // 前置到进程入口。旧实现等 manager.start() 返回才起拍——spawn 前阶段（registry
  // 读取 / 凭据桥 / worktree / backend 首个请求）挂死时零观察面：llqx3k 实证转录
  // 止于 6 事件、无 .owner 文件、run.error 缺席，一小时后被外部 +3600s 收尸。
  // 前置后"活进程 + 零转录进展"成为可观察形态（runs 巡检可见），
  // 而不是无痕消失。start() 返回后的既有起拍位保留一次即时刷新（幂等写）。
  writeOwnerHeartbeat(runDir, runId);
  const heartbeatTimer = setInterval(() => writeOwnerHeartbeat(runDir, runId), OWNER_HEARTBEAT_INTERVAL_MS);
  heartbeatTimer.unref?.();
  // 入口已起拍 ownership 心跳；spawn 前的 fail-closed 收口也必须撤拍并删
  // `.owner-<runId>`（否则死进程的心跳文件会被判活读法误当活 owner）。
  const failClosedBeforeStart = async (code, message) => {
    clearInterval(heartbeatTimer);
    clearOwner(runDir, runId);
    return failClosedResolution(runDir, runId, agentId, code, message, transcriptDir);
  };
  // 材料复核读取的角色正文缝：生产恒为 loadRoleContract；测试可注入以模拟
  // “派发后角色正文被改”，不触碰共享 config/roles。
  const loadRoleContractForRecheck = typeof opts.loadRoleContractFn === "function"
    ? opts.loadRoleContractFn
    : loadRoleContract;

  // TD-90: Windows 上指向 scripts/wao-cli.cmd（版本 shim），避免 worker shell 默认 v24 触发 guard
  const waoCliPath = getWaoCliPath();
  // registry 可是路径（生产）或对象（测试注入）。对象时构造一个内存 readRegistry。
  // b158a 修复二：readRegistryFn 是测试注入缝（计数读取次数用），缺省模块 readRegistry。
  const registryResolver = typeof opts.registry === "object" && opts.registry !== null
    ? makeObjectRegistry(opts.registry, opts.lanesMergeDoc)
    : (typeof opts.readRegistryFn === "function" ? opts.readRegistryFn : readRegistry);
  const registryPath = typeof opts.registry === "string" ? opts.registry : (opts.registry ? undefined : "config/agents.json");
  // b158a 修复二：一次起跑只读一次注册表——材料复核、显式解析与 RunManager.start
  // 共用同一个句柄（同一份快照；复核过的就是随后启动用的那份，中间不重读出另一版）。
  let cachedRegistryHandle = null;
  const readRegistryOnce = async (path) => {
    if (cachedRegistryHandle === null) cachedRegistryHandle = await registryResolver(path, lanesMerge);
    return cachedRegistryHandle;
  };
  // b158a 修复一：本 runner 的车道合并决定——只认派发方显式传递的 --lanes-merge
  //（off | sha256:<hex>；缺省=旧父进程，拒绝而非当停用）。启用时 runner 自己读
  // 表，读到的哈希与派发传来的不同 → lanes_changed_since_dispatch（认证门/解析/
  // 预检看过的是旧表——只改 effort 也算），启动 worker 之前具名拒绝并留下持久
  // 失败记录。下方全部注册表读取（材料复核 / 显式解析 / RunManager.start）共用
  // 同一份——复核过的就是随后启动用的那份，中间不重读出另一版。
  const lanesMergeDecision = runnerLanesMergeDecision(opts, opts.loadLanesConfigFn);
  if (lanesMergeDecision.refusal !== null) {
    return await failClosedBeforeStart(
      lanesMergeDecision.refusal,
      lanesMergeDecision.refusal === "lanes_changed_since_dispatch"
        ? "config/lanes.json changed between dispatch and runner start (sha256 differs — effort-only changes count); "
          + "refusing to start the worker on a table the dispatch never saw; re-dispatch"
        : "runner missing a valid --lanes-merge spec (sha256:<hex>) — this runner requires the dispatcher's "
          + "explicit lane-merge verdict; refusing to guess (old-parent dispatch process)",
    );
  }
  const lanesMerge = lanesMergeDecision.doc;

  const manager = new RunManager({
    config: {
      runDir,
      // 对象 registry 时给个占位 path（readRegistry 忽略它，从闭包对象取）；
      // 字符串时用真实路径。避免 start() 里 resolve(undefined) 抛错。
      registry: registryPath ?? (typeof opts.registry === "object" ? "." : undefined),
      pollInterval: opts.pollInterval ?? 1000,
      // M10-pre3: execution deadline (waitTimeout) is now separate from backend
      // request/poll timeout. waitTimeout may be null (disabled) — that's correct:
      // RunManager.waitForCompletion will skip the total-duration timer.
      // The backend request timeout (config.timeout) stays at its own independent
      // finite value — it bounds a single HTTP poll, not the total run duration.
      waitTimeout: opts.globalWaitTimeout ?? opts.waitTimeout,
      timeout: 30000, // independent backend request/poll timeout (not derived from deadline)
    },
    // M11-11C: test seam — an injected backendFor overrides the default
    // runtime construction (used by the causal chain test to capture the
    // compiled claude argv). Production leaves this unset.
    backendFor: opts.backendFor
      ? (agent) => opts.backendFor(agent, { fetchImpl: opts.fetchImpl, waoCliPath })
      : (agent) => backendFor(agent, { fetchImpl: opts.fetchImpl, waoCliPath }),
  });

    // 0045 W3c（R4"runner 钉前比对"）：--reuse-material-json 在场（复用/谱系路由
    // 派发）时，runner 从注册表重算车道指纹+角色 sha 并与派发冻结值比对——不
    // 等=派发与起动间注册表被改，具名 fail-closed（W2b 收口同款，零 spawn）。
    // runMain 把原始 argv 值作为 reuseMaterial 传进来；直接调用 runBackground
    // 的测试/嵌入面仍可用原 flag 键。
    const frozenMaterialRaw = opts.reuseMaterial ?? opts["reuse-material-json"];
    if (frozenMaterialRaw) {
      let frozenMaterial = null;
      try { frozenMaterial = JSON.parse(frozenMaterialRaw); } catch { frozenMaterial = null; }
      const regM = await readRegistryOnce(registryPath ?? "config/agents.json");
      const agentEntry = typeof regM.getAgent === "function" && agentId ? regM.getAgent(agentId) : null;
      if (!frozenMaterial || !agentEntry) {
        return await failClosedBeforeStart(
          "reuse_material_mismatch", "malformed --reuse-material-json or unresolvable agent");
      }
      // 0052 P0-2：与派发侧同公式——角色指纹取【本次派发的角色】（--role →
      // 角色库），席位 systemPrompt 仅 legacy 兜底。角色文件在读侧缺失/不可载
      // 同样是 wiring 漂移（fail-closed，不静默当 "none" 比对）。
      const roleShaSource = opts.role !== undefined && typeof opts.role === "string"
        ? `config/roles/${opts.role}.md`
        : (agentEntry.systemPrompt || null);
      let recomputedRoleSha;
      try {
        recomputedRoleSha = roleShaSource
          ? roleContractSha256(loadRoleContractForRecheck(roleShaSource))
          : "none";
      } catch {
        return await failClosedBeforeStart(
          "reuse_material_mismatch",
          "role contract unresolvable at runner start (dispatch-time role file changed or removed)");
      }
      const recomputed = {
        laneFingerprint: laneFingerprintOf({
          backend: agentEntry.backend,
          modelId: agentEntry.model?.id ?? null,
          providerID: agentEntry.model?.providerID ?? null,
          // 决定 0106：providerKey 维恒为 null（provider 通道退役）。
          providerKey: null,
        }),
        roleSha256: recomputedRoleSha,
      };
      if (recomputed.laneFingerprint !== frozenMaterial.laneFingerprint
        || recomputed.roleSha256 !== frozenMaterial.roleSha256) {
        return await failClosedBeforeStart(
          "reuse_material_mismatch",
          "registry wiring changed between dispatch and runner start (lane fingerprint or role content sha mismatch)");
      }
    }
    let run;
    try {
    // 0045 W2b：显式车道+角色派发的 runner 侧重解析（R3 裁定"启动前重查一致
    // 性"——CLI 派发与 runner 起动之间 lanes.json/注册表可能已变，单一真相在
    // dispatchResolution）。失败=具名 fail-closed：写 run.error + failed 终态，
    // 不留 pending 转录、不 spawn（delivery-json 解析失败的收口先例同款）。
    let startAgentId = agentId;
    let resolvedTarget = null;
    if (opts.lane !== undefined || opts.role !== undefined) {
      // b158a 修复二 + 第 266 批：注册表条目取本入口合成的**同一个句柄**。生产路径
      // （字符串注册表）里句柄的车道表就是派发方传的那份请求表，与句柄同源；
      // 对象注入缝沿用 main 的语义——句柄按 opts.lanesMergeDoc 合成（缺省空表，
      // 自包含），显式解析要真实车道表才能认出 lane/role，所以把这张表作为解析
      // 的显式输入直接传（不拼混合对象、不重读注册表、不重建句柄）。
      const lanesDoc = lanesMerge ?? loadLanesConfig();
      const reg = await readRegistryOnce(registryPath ?? "config/agents.json");
      const resolution = resolveDispatchTarget({
        // lane/role 在场时它们是唯一选择器（二选一闭集）——argv 位置 agentId 只是
        // 转录预写事实的接线提示（CLI 侧解析所得），不得进选择器（混用即拒）。
        handle: reg,
        lanesDoc,
        agentId: (opts.lane !== undefined || opts.role !== undefined) ? undefined : agentId,
        lane: opts.lane, role: opts.role,
        roleLibrary: listRoleLibrary(),
      });
      if (resolution.kind === "error") {
        const transcriptPath = runnerTranscriptPath(runDir, transcriptDir, runId);
        try {
          const t = new JsonlTranscript(transcriptPath, {
            runId, agentId: agentId ?? "unknown", initialSeq: 0,
          });
          await t.append("run.error", { phase: "dispatch_resolution", error: resolution.code, message: resolution.message });
          await t.transitionState("pending", "failed", STATE_CHANGE_REASON.dispatch_resolution_failed);
        } catch { /* best effort — the returned failure is the primary surface */ }
        return {
          runId, completed: false, failed: true, timedOut: false,
          error: `dispatch_resolution: ${resolution.code}: ${resolution.message}`,
        };
      }
      if (resolution.source === "explicit") startAgentId = resolution.agentId;
      if (resolution.source === "explicit" || resolution.source === "alias") resolvedTarget = resolution;
      // 0045 W4d：别名派发也经 --lane/--role 执行（角色必须随行），但身份注记
      // 仍是 alias——CLI 用 --resolved-from alias 显式保留来源，不让 run.started
      // 把别名派发误记成 explicit（决定 0114 的续修材料需要同一执行轴）。
      if (resolvedTarget && opts.resolvedFrom === "alias" && resolvedTarget.source === "explicit") {
        resolvedTarget = { ...resolvedTarget, source: "alias" };
      }
    }
    // 起跑用的同一个句柄（材料复核/显式解析已建的缓存；否则此处建一次——
    // RunManager.start 不再自己读盘）。读取失败原样带进 start，在它原来的读取点
    // 重放（失败也落在下面的失败转录收口里）。
    let startRegistryAttempt = { registry: null, error: null };
    try {
      startRegistryAttempt = { registry: await readRegistryOnce(registryPath ?? "config/agents.json"), error: null };
    } catch (error) {
      startRegistryAttempt = { registry: null, error };
    }
    run = await manager.start(startAgentId, {
      prompt,
      registry: registryPath,
      runDir,
      // b158a：同一个注册表句柄（车道表随句柄来，与材料复核/显式解析同一份）。
      registryHandle: startRegistryAttempt.registry,
      ...(startRegistryAttempt.error ? { registryError: startRegistryAttempt.error } : {}),
      // D2-②b：显式传入已决定桶目录（decide-once；RunManager 不重推）。
      ...(transcriptDir
        ? { transcriptDir }
        // 旧 runDispatch 父进程没给 --transcript-dir：显式声明旧平铺模式
        //（防"旧父在平铺轮询、新 runner 写桶"的孤儿形态）。
        : { transcriptLegacyFlat: true }),
      cwd: opts.cwd,
      // fireAndForget=false：runner 自己驱动 waitForCompletion，不触发护栏，不是孤儿。
      fireAndForget: false,
      // CLI --background 模式预生成 runId，传给 runner 保持一致。
      runId,
      ...(resolvedTarget ? { resolvedTarget } : {}),
      ...(opts.scorecardRules ? { scorecard: { rules: opts.scorecardRules } } : {}),
      // M8-1：透传 --scorecard-mode（默认 warn；hard/off 由 Lead 显式传）。
      ...(opts.scorecardMode ? { scorecardMode: opts.scorecardMode } : {}),
      // M9-2A：透传 --require-certified（CLI/MCP background 路径不再静默忽略认证门）。
      requireCertified: Boolean(opts.requireCertified),
      // M9-7A: delivery runs force persistent worktree isolation.
      // 隔离三态原样透传：--isolate→true / --no-isolate→false / 都不给→不传
      //（RunManager 沿用 agent/config 隔离配置；delivery/readOnly 的强制隔离
      // 由 RunManager.start 自行施加）。
      ...(opts.isolate !== undefined && opts.isolate !== null ? { isolate: opts.isolate } : {}),
      // 标签：string | string[]（"key=value"），与前台传 RunManager.start 的
      // 形状一致（parseTags 两种都收）。
      ...(opts.tags !== undefined && opts.tags !== null ? { tags: opts.tags } : {}),
      // 决定 0131 §5：任务类型原样交给 start（闭集的校验与落盘都在那里，SSOT）。
      ...(opts.taskType !== undefined && opts.taskType !== null ? { taskType: opts.taskType } : {}),
      // 第 346 批：路线核对事实交给 start（形状门已在 parseRouteFactJson 过——
      // 形状不对是 null = 不写键；absent = 没做过核对，字节不变）。
      ...(opts.routeFact !== undefined && opts.routeFact !== null ? { routeFact: opts.routeFact } : {}),
      ...(opts.delivery ? { delivery: opts.delivery } : {}),
      // M11-11C: thread the resolved reuse routing (opaque {mode, opaqueUuid,
      // turn}) to RunManager. The capability check + argv compilation happen
      // there; the opaque uuid is the only identifier reaching the provider.
      ...(opts.sessionReuse ? { sessionReuse: opts.sessionReuse } : {}),
      // M12-6 (P1-A): thread the server-proven frozen HEAD so RunManager.start
      // revalidates the source HEAD and pins the worktree base. Absent for CLI.
      ...(opts.frozenGitHead ? { frozenGitHead: opts.frozenGitHead } : {}),
      // 第 163 批：会审快照提交（执行树口径；与 frozenGitHead 互斥，RunManager.start 复核）。
      ...(opts.snapshotGitHead ? { snapshotGitHead: opts.snapshotGitHead } : {}),
      // M12-7: thread the retained parent worktree {path, branch} for a
      // Lead-authorized continuation. RunManager.start adopts it as effectiveCwd
      // (no fresh worktree). Absent for ordinary dispatch.
      ...(opts.reuseWorktree ? { reuseWorktree: opts.reuseWorktree } : {}),
      // 第 165 批（TD-394）：correctable 是派发服务按后端能力推导的内部事实；
      // RunManager.start 据此起带管道 stdin 的子进程并在 waitForCompletion 里消费
      // 纠偏队列。缺席=没有通道。
      ...(opts.correctable ? { correctable: true } : {}),
      // Round 4 Bundle B: thread the read-only declaration so RunManager.start
      // forces isolation, fails closed when the worktree cannot be created, and
      // persists the exactly-once run.read_only_declared fact. Absent for
      // ordinary dispatch (byte-compatible).
      ...(opts.readOnly ? { readOnly: true } : {}),
      // 参考文件（派发输入）：派发侧已校验的仓库相对路径；RunManager.start 在克隆建好后拷入。缺席 = 字节不变。
      ...(Array.isArray(opts.inputs) && opts.inputs.length > 0 ? { inputs: opts.inputs } : {}),
      // R10-A: thread the per-dispatch model override (--model <id> from
      // dispatchRun's argv) so RunManager.start synthesizes model.id over the
      // registry policy (siblings preserved) and persists the explicit
      // modelOverride fact on run.started. Absent for ordinary dispatch
      // (byte-compatible). The SSOT shape gate (src/run/dispatchInputs.js) forbids a
      // "--"-prefixed value, so parseSimpleFlags restores the pair exactly.
      ...(opts.modelOverride !== undefined && opts.modelOverride !== null
        ? { modelOverride: opts.modelOverride }
        : {}),
      // R11-1: thread the per-dispatch reasoning effort override (--reasoning
      // <effort> from dispatchRun's argv) so RunManager.start synthesizes
      // reasoning.effort over the registry policy (siblings preserved) and
      // persists the explicit reasoningOverride fact on run.started. Absent
      // for ordinary dispatch (byte-compatible). The closed-set gate
      // (src/run/dispatchInputs.js SSOT) forbids a "--"-prefixed value by membership, so
      // parseSimpleFlags restores the pair exactly.
      ...(opts.reasoningOverride !== undefined && opts.reasoningOverride !== null
        ? { reasoningOverride: opts.reasoningOverride }
        : {}),
    });
  } catch (error) {
    await writeStartupFailureTranscript({ runDir, runId, agentId, prompt, error, transcriptDir, tags: opts.tags, taskType: opts.taskType, routeFact: opts.routeFact });
    // P2′：入口起拍的心跳在此路径必须回收（失败也是终态——owner 不再存活）。
    clearInterval(heartbeatTimer);
    clearOwner(runDir, runId);
    return {
      runId,
      completed: false,
      failed: true,
      timedOut: false,
      error: error.message ?? String(error),
    };
  }

  // D-F3：写 ownership 心跳（settle/运行清单/看板判归属用），存活期间更新，finally 删。
  // P2′：起拍已前置到函数入口（spawn 前阶段可观察）；此处保留一次即时刷新。
  writeOwnerHeartbeat(runDir, run.runId);

  let waitResult;
  try {
    waitResult = await run.waitForCompletion({
      waitTimeout: opts.waitTimeout,
      pollInterval: opts.pollInterval ?? 1000,
    });
  } finally {
    clearInterval(heartbeatTimer);
    clearOwner(runDir, run.runId);
  }

  return {
    runId: run.runId,
    completed: waitResult.completed ?? false,
    failed: waitResult.failed ?? false,
    timedOut: waitResult.timedOut ?? false,
    error: waitResult.error,
    // ADR-0030（TD-151）：到期事实的结构化可见性（后台不杀钉：到期后终态仍是
    // 自然 completed/failed，不是 timed_out）。
    observationDeadlineReached: run.observationDeadlineReached === true,
  };
}

/**
 * TD-148 姊妹脸 (a) 修复（ADR-0030 实施批）：`resume` 不带 --wait 的接管通道。
 * 旧行为：CLI 进程内 respawn worker 子进程（ref'd stdout/stderr 管道）→ CLI 打印
 * 后被管道吊住静默挂起，且无人消费事件流。新行为：CLI 以 detached+stdio-ignore+unref
 * 形状 fork 本 runner（对齐 dispatchRun 的 spawn 形状），由 runner 持有续跑 handle、
 * 驱动 waitForCompletion（token 闸门 / 观察到期通知 / 自然终态）并写 ownership 心跳。
 * CLI 立即返回，不再持有任何 worker 管道。
 *
 * @param {object} opts
 * @param {string} opts.runId - 要续接的 run
 * @param {object|string} opts.registry - registry 对象或路径
 * @param {string} opts.runDir
 * @returns {Promise<{runId, resumed: boolean, reason?: string, completed, failed, timedOut, error?, observationDeadlineReached}>}
 */
export async function runResumeBackground(opts = {}) {
  const { runId, runDir } = opts;
  if (!runId) throw new Error("runResumeBackground: runId required");
  if (!runDir) throw new Error("runResumeBackground: runDir required");

  // P2′：心跳前置到入口（与 runBackground 同款——resume 的 start 前阶段同有
  // 挂死观察盲区）。
  writeOwnerHeartbeat(runDir, runId);
  const heartbeatTimer = setInterval(() => writeOwnerHeartbeat(runDir, runId), OWNER_HEARTBEAT_INTERVAL_MS);
  heartbeatTimer.unref?.();

  const waoCliPath = getWaoCliPath();
  const registryResolver = typeof opts.registry === "object" && opts.registry !== null
    ? makeObjectRegistry(opts.registry, opts.lanesMergeDoc)
    : readRegistry;
  const registryPath = typeof opts.registry === "string" ? opts.registry : (opts.registry ? undefined : "config/agents.json");
  // b158a 修复一：与 runBackground 同一决定（--lanes-merge 显式；缺省拒绝并留
  // 持久失败记录——后台 resume 的拒因可见）。
  const lanesMergeDecision = runnerLanesMergeDecision(opts, opts.loadLanesConfigFn);
  if (lanesMergeDecision.refusal !== null) {
    clearInterval(heartbeatTimer);
    clearOwner(runDir, runId);
    await appendDurableResumeFailure(
      runId,
      runDir,
      `resume refused before handle attach (${lanesMergeDecision.refusal}: ${lanesMergeDecision.refusal === "lanes_changed_since_dispatch" ? "config/lanes.json changed between the resume fork and runner start" : "runner missing a valid --lanes-merge spec"})`,
    );
    return {
      runId,
      resumed: false,
      reason: lanesMergeDecision.refusal,
      completed: false,
      failed: false,
      timedOut: false,
    };
  }
  const lanesMerge = lanesMergeDecision.doc;
  // 第 266 批：本 runner 进程入口合成**一次**注册表句柄，交给 resume（RunManager
  // 不再自己读盘）。读取失败原样带着——resume 在它原来的读取点重放（转录级拒绝
  // 仍先于注册表读取，顺序与 main 相同）。
  let resumeRegistryAttempt;
  try {
    resumeRegistryAttempt = {
      registry: await registryResolver(registryPath ?? "config/agents.json", lanesMerge),
      error: null,
    };
  } catch (error) {
    resumeRegistryAttempt = { registry: null, error };
  }

  const manager = new RunManager({
    config: {
      runDir,
      registry: registryPath ?? (typeof opts.registry === "object" ? "." : undefined),
      pollInterval: opts.pollInterval ?? 1000,
      // ADR-0030：waitTimeout 到期在 resume 续跑里同样是观察通知，不是终止。
      waitTimeout: opts.globalWaitTimeout ?? opts.waitTimeout,
      timeout: 30000,
    },
    transcriptDir: runDir,
    // M11-11C 同款注入缝：生产走共享工厂，测试可注入。
    backendFor: opts.backendFor
      ? (agent) => opts.backendFor(agent, { fetchImpl: opts.fetchImpl, waoCliPath })
      : (agent) => backendFor(agent, { fetchImpl: opts.fetchImpl, waoCliPath }),
  });

  // 审计 P1 闭合（TD-151 复核二轮）：resume 失败的持久可见性——null 拒绝与
  // 抛错两路都向本 run 转录追加 run.error（phase=resume，固定安全文案不回显
  // 异常原文/路径），监督侧 runs status/tail/diagnose 可见，不再只进被忽略的
  // runner std 流（父进程曾误报 resumed:true 后无从发现）。
  let run;
  try {
    run = await manager.resume(runId, {
      registryHandle: resumeRegistryAttempt.registry,
      ...(resumeRegistryAttempt.error ? { registryError: resumeRegistryAttempt.error } : {}),
    });
  } catch (e) {
    clearInterval(heartbeatTimer);
    clearOwner(runDir, runId);
    // TD-377：认领冲突是具名竞争结果，不是 resume 失败——不写 run.error（拒绝
    // 审计已在转录里：run.state_change_rejected / attemptedReason=resume_claimed）。
    // 调用方拿到 detail 的闭集 reason，活动状态不变。
    if (e instanceof ResumeClaimConflictError) {
      return {
        runId,
        resumed: false,
        reason: "resume_claim_conflict",
        detail: e.reason,
      };
    }
    // b158a 修复一/二：持久失败记录带具名原因码（不写异常原文/路径/配置值——
    // 只从固定形状的消息里取闭集代码，其余归 resume_exception）；追加用原运行的
    // 已绑定席位（appendDurableResumeFailure 内部取 canonical agentId）。
    const code = durableResumeFailureCode(e?.message);
    await appendDurableResumeFailure(runId, runDir, `resume threw before handle attach (${code})`);
    throw e;
  }
  if (!run) {
    clearInterval(heartbeatTimer);
    clearOwner(runDir, runId);
    await appendDurableResumeFailure(runId, runDir, "resume refused (terminal/not found/authority missing)");
    return {
      runId,
      resumed: false,
      reason: "terminal or not found",
      completed: false,
      failed: false,
      timedOut: false,
    };
  }

  // D-F3：与 runBackground 同款 ownership 心跳（settle/运行清单/看板判归属用）。
  // P2′：起拍已前置到函数入口；此处保留一次即时刷新。
  writeOwnerHeartbeat(runDir, run.runId);

  let waitResult;
  try {
    waitResult = await run.waitForCompletion({
      waitTimeout: opts.waitTimeout,
      pollInterval: opts.pollInterval ?? 1000,
    });
  } finally {
    clearInterval(heartbeatTimer);
    clearOwner(runDir, run.runId);
  }

  return {
    runId: run.runId,
    resumed: true,
    completed: waitResult.completed ?? false,
    failed: waitResult.failed ?? false,
    timedOut: waitResult.timedOut ?? false,
    error: waitResult.error,
    observationDeadlineReached: run.observationDeadlineReached === true,
  };
}

async function writeStartupFailureTranscript({ runDir, runId, agentId, prompt, error, transcriptDir = null, tags = undefined, taskType = null, routeFact = null }) {
  const transcriptPath = runnerTranscriptPath(runDir, transcriptDir, runId);
  let events = [];
  try {
    events = await readTranscript(transcriptPath);
  } catch {
    events = [];
  }
  const transcript = new JsonlTranscript(transcriptPath, {
    runId,
    agentId,
    initialSeq: findLastEventSeq(events),
  });

  if (!events.some((event) => event.type === "run.started")) {
    // 决定 0131 §5：runner 没能走到 RunManager.start 时，这里合成的 run.started 写入
    // 的类型要与 start 会固化的一致——同一处判定（persistedOwnerTaskType）：标签
    // type=image 优先，否则合法的 --task-type，否则不写。只靠标签的运行（本批以前
    // 的生图运行）才不会恰好在启动失败时丢掉类型。
    let taskTypeToPersist = null;
    try {
      taskTypeToPersist = persistedOwnerTaskType(tags ? parseTags(tags) : undefined, taskType);
    } catch {
      // 标签形状坏（start 可能正是因此失败的）：合成的那条不带类型，收口照常完成。
      taskTypeToPersist = null;
    }
    // 第 346 批：兜底写入点带同一个 route 键，落盘前再过一次形状门（形状
    // 不对丢整个键，绝不失败）；null/absent 都不写，字节不变。
    const routeFactValue = normalizeRouteFact(routeFact);
    await transcript.append("run.started", {
      backend: "backgroundRunner",
      ...(taskTypeToPersist !== null ? { taskType: taskTypeToPersist } : {}),
      ...(routeFactValue ? { route: routeFactValue } : {}),
    });
  }
  if (!events.some((event) => event.type === "run.state_change")) {
    // TD-99：pending 初始化走 transitionState（first-terminal-wins 仲裁）。
    // 若 rejected（runId 复用了旧终态 transcript），立即返回，不追加 startup error。
    const pendingResult = await transcript.transitionState(null, "pending", STATE_CHANGE_REASON.created);
    if (!pendingResult.accepted) return;
  }
  if (prompt && !events.some((event) => event.type === "prompt.sent")) {
    await transcript.append("prompt.sent", { prompt });
  }
  // R20 (TD-128 L3)：启动失败落盘前的终态检查绑定到本 run runId——append-only
  // 尾部的外 run 伪终态尾条不再压制启动失败的 run.error/failed 落盘（修复前
  // findState 末条胜出 → 提前 return，启动失败被静默吞掉）。不可归属（全无
  // 信封 legacy）→ pending 非终态 → 失败照常落盘（fail-closed 方向：宁可落盘
  // 失败事实，不静默吞掉）。
  if (TERMINAL_STATES.includes(findState(events.filter((event) => event && event.runId === runId)))) {
    return;
  }
  // 第 254 批：只读运行建不出隔离工作树是具名拒绝（typed error 带闭集 reasonCode）——
  // 落进 run.error 让诊断面给出具名结论与出路（此前只有一句原始消息，诊断归 unknown）。
  // 只认那个闭集类型，其余启动失败照旧只写消息；phase:"start" 表示没有任何进程起过。
  const startupReasonCode = error instanceof ReadOnlyWorktreeRequiredError ? error.reasonCode : null;
  await transcript.append("run.error", {
    phase: "start",
    error: error.message ?? String(error),
    ...(typeof startupReasonCode === "string" && startupReasonCode.length > 0 ? { reasonCode: startupReasonCode } : {}),
  });
  // TD-99：failed 终态走 transitionState——若已被外部 abort（竞态），此处 rejected，不覆盖。
  await transcript.transitionState("pending", "failed", STATE_CHANGE_REASON.startup_error);
}

/**
 * CLI 入口：解析 argv 调 runBackground（或 resume 模式的 runResumeBackground）。
 * 供 detached 子进程调用。argv 形如：
 *   node backgroundRunner.js <agentId> --prompt "..." --run-dir D --registry F [--wait-timeout N]
 *   node backgroundRunner.js --resume-run-id <runId> --run-dir D --registry F [--wait-timeout N]
 * stdin / stdout 是注入缝（与 backendFor 同款，测试用）：进程内调用时传假的，结果行
 * 不落到真标准输出。
 */
export async function runMain(argv = process.argv.slice(2), { stdin = process.stdin, stdout = process.stdout, backendFor, loadRoleContractFn, loadLanesConfigFn } = {}) {
  // TD-40：detached runner 是直接 spawn worker 子进程的点，必须拒绝不受支持的 Node
  //（判定只在 src/nodeVersionGuard.js，此处不复制规则）。
  // WAO_SKIP_VERSION_GUARD=1 绕过（仅测试用）。
  if (process.env.WAO_SKIP_VERSION_GUARD !== "1") {
    const versionGuard = checkNodeVersion(process.version);
    if (!versionGuard.ok) {
      process.stderr.write(`backgroundRunner 拒绝启动：${versionGuard.reason}（见 docs/02-architecture.md §4.3）\n`);
      process.exit(1);
    }
  }
  const args = argv.filter((a) => !a.startsWith("--"));
  const opts = parseSimpleFlags(argv);
  const agentId = args[0];
  // TD-341（第 89 批 A；续修 4 起 dispatch 与 resume 两种形状的派发侧都落此文件）：
  // 退出钩子在**退出码 0 且文件为空**时才同步删除 .runner-<runId>.stderr（二轮续修
  // 1 收紧——非空的崩溃/报错证据一律留下）。注册在解析 argv 之后、任何可能写
  // stderr 的路径之前。
  {
    const stderrRunId = opts["resume-run-id"] ?? opts["run-id"];
    const stderrRunDir = opts["run-dir"];
    if (typeof stderrRunId === "string" && stderrRunId.length > 0
      && typeof stderrRunDir === "string" && stderrRunDir.length > 0) {
      armRunnerStderrCleanup(process, stderrRunDir, stderrRunId);
    }
  }
  // 派发方经标准输入交来提示词（runDispatch / runContinue），argv 带它的摘要；直接带
  // --prompt 起 runner 的仍可用。读 stdin 出错或摘要对不上，都说明交接不完整（派发方
  // 写到一半退出），不启动 worker：落 run.error + failed 收口（delivery-json 解析失败的
  // 同款纪律），不留 pending 转录。
  let prompt = opts.prompt;
  if (argv.includes(PROMPT_STDIN_FLAG)) {
    let error = null;
    try {
      prompt = await readRunnerPrompt(stdin);
      if (promptDigest(prompt) !== opts[PROMPT_STDIN_FLAG.slice(2)]) {
        error = "prompt handoff incomplete: stdin did not match the dispatched prompt digest";
      }
    } catch {
      error = "prompt handoff incomplete: reading stdin failed";
    }
    if (error !== null) {
      const runDir = opts["run-dir"];
      const runId = opts["run-id"];
      if (runDir && runId) {
        const transcriptPath = runnerTranscriptPath(runDir, opts["transcript-dir"], runId);
        try {
          let events = [];
          try { events = await readTranscript(transcriptPath); } catch { events = []; }
          const t = new JsonlTranscript(transcriptPath, {
            runId, agentId: agentId ?? "unknown",
            initialSeq: findLastEventSeq(events),
          });
          if (!TERMINAL_STATES.includes(findState(events.filter((e) => e && e.runId === runId)))) {
            await t.append("run.error", { phase: "prompt_handoff", error });
            await t.transitionState("pending", "failed", STATE_CHANGE_REASON.startup_error);
          }
        } catch { /* best effort — don't mask the original error */ }
      }
      stdout.write(JSON.stringify({
        runId: runId ?? "unknown", completed: false, failed: true, timedOut: false, error,
      }) + "\n");
      return;
    }
  }

  // ADR-0030 实施批（TD-148 姊妹脸 (a)）：resume 接管模式。`resume <runId>` 不带
  // --wait 时 CLI 以 detached 形状 fork 本入口（--resume-run-id <runId>），runner
  // 持有续跑 handle 到自然终态。无需 delivery/reuse-worktree 解析（那是 start 派发
  // 面的输入校验；resume 的形状权威在既有 transcript）。
  if (opts["resume-run-id"]) {
    const result = await runResumeBackground({
      runId: opts["resume-run-id"],
      registry: opts.registry,
      // b158a 修复一：派发方显式传递的配对判定（off | sha256:<hex>）。
      "lanes-merge": opts["lanes-merge"],
      runDir: opts["run-dir"],
      waitTimeout: opts["wait-timeout"] !== undefined ? Number(opts["wait-timeout"]) : undefined,
      globalWaitTimeout: opts["global-wait-timeout"] !== undefined ? Number(opts["global-wait-timeout"]) : undefined,
      pollInterval: Number(opts["poll-interval"] ?? 1000),
      // 测试缝：runner 的车道表读取注入（竞变用例以"读到不同版本"
      // 驱动 lanes_changed_since_dispatch）。
      ...(typeof loadLanesConfigFn === "function" ? { loadLanesConfigFn } : {}),
    });
    stdout.write(JSON.stringify(result) + "\n");
    return;
  }

  // M9-7A closeout: parse delivery JSON before entering runBackground. If it
  // fails, fail-closed — write a safe run.error + transition to failed. Never
  // leave a pending transcript, never spawn a worker with corrupt input.
  let parsedDelivery;
  if (opts["delivery-json"]) {
    try {
      parsedDelivery = JSON.parse(opts["delivery-json"]);
    } catch {
      // Malformed delivery JSON — fail closed with a fixed safe reason.
      const runDir = opts["run-dir"];
      const runId = opts["run-id"];
      if (runDir && runId) {
        const transcriptPath = runnerTranscriptPath(runDir, opts["transcript-dir"], runId);
        try {
          let events = [];
          try { events = await readTranscript(transcriptPath); } catch { events = []; }
          const t = new JsonlTranscript(transcriptPath, {
            runId, agentId: agentId ?? "unknown",
            initialSeq: findLastEventSeq(events),
          });
          // R20 (TD-128 L3)：delivery-json 解析失败落盘前的终态检查绑定到本
          // run runId——外 run 伪终态尾条不再压制 run.error/failed 落盘。
          if (!TERMINAL_STATES.includes(findState(events.filter((e) => e && e.runId === runId)))) {
            await t.append("run.error", { phase: "delivery_parse", error: "malformed delivery JSON in runner argv" });
            await t.transitionState("pending", "failed", STATE_CHANGE_REASON.delivery_parse_error);
          }
        } catch { /* best effort — don't mask the original error */ }
      }
      const failResult = {
        runId: opts["run-id"] ?? "unknown",
        completed: false, failed: true, timedOut: false,
        error: "malformed delivery JSON in runner argv",
      };
      stdout.write(JSON.stringify(failResult) + "\n");
      return;
    }
  }

  // M12-7: parse + shape-validate the retained-worktree descriptor for a
  // Lead-authorized continuation. Malformed input fails closed — the child
  // transcript must not be left pending and no worker may spawn against a
  // corrupt descriptor. Mirrors the delivery-json fail-closed discipline.
  let parsedReuseWorktree;
  if (opts["reuse-worktree-json"]) {
    try {
      const parsed = JSON.parse(opts["reuse-worktree-json"]);
      if (!parsed || typeof parsed.path !== "string" || parsed.path.length === 0
        || typeof parsed.branch !== "string" || parsed.branch.length === 0) {
        throw new Error("shape");
      }
      parsedReuseWorktree = {
        path: parsed.path,
        branch: parsed.branch,
        // TD-441：私有克隆的源仓根（可选；缺席就不带这个键，backend 不授权、只记事实）。
        ...(typeof parsed.sourceRoot === "string" && parsed.sourceRoot.length > 0
          ? { sourceRoot: parsed.sourceRoot }
          : {}),
      };
    } catch {
      const runDir = opts["run-dir"];
      const runId = opts["run-id"];
      if (runDir && runId) {
        const transcriptPath = runnerTranscriptPath(runDir, opts["transcript-dir"], runId);
        try {
          let events = [];
          try { events = await readTranscript(transcriptPath); } catch { events = []; }
          const t = new JsonlTranscript(transcriptPath, {
            runId, agentId: agentId ?? "unknown",
            initialSeq: findLastEventSeq(events),
          });
          // R20 (TD-128 L3)：reuse-worktree 解析失败落盘前的终态检查同款绑定
          // （外 run 伪终态尾条不再压制 run.error/failed 落盘）。
          if (!TERMINAL_STATES.includes(findState(events.filter((e) => e && e.runId === runId)))) {
            await t.append("run.error", { phase: "reuse_worktree_parse", error: "malformed reuse-worktree JSON in runner argv" });
            await t.transitionState("pending", "failed", STATE_CHANGE_REASON.reuse_worktree_parse_error);
          }
        } catch { /* best effort — don't mask the original error */ }
      }
      const reuseFailResult = {
        runId: opts["run-id"] ?? "unknown",
        completed: false, failed: true, timedOut: false,
        error: "malformed reuse-worktree JSON in runner argv",
      };
      stdout.write(JSON.stringify(reuseFailResult) + "\n");
      return;
    }
  }

  const result = await runBackground({
    agentId,
    prompt,
    registry: opts.registry,
    // b158a 修复一：派发方显式传递的配对判定（off | sha256:<hex>）。
    "lanes-merge": opts["lanes-merge"],
    runDir: opts["run-dir"],
    runId: opts["run-id"],
    cwd: opts.cwd,
    // 测试缝（缺省=生产路径）：runBackground 本来支持注入 backend/loader，
    // runMain 之前没有把它们透传——材料复核/启动测试需要。
    ...(typeof backendFor === "function" ? { backendFor } : {}),
    ...(typeof loadRoleContractFn === "function" ? { loadRoleContractFn } : {}),
    ...(typeof loadLanesConfigFn === "function" ? { loadLanesConfigFn } : {}),
    transcriptDir: opts["transcript-dir"],
    waitTimeout: opts["wait-timeout"] !== undefined ? Number(opts["wait-timeout"]) : undefined,
    // M10-pre closeout: server-owned global config.waitTimeout (from --global-wait-timeout).
    // Never disguised as --wait-timeout — RunManager resolves precedence internally.
    globalWaitTimeout: opts["global-wait-timeout"] !== undefined ? Number(opts["global-wait-timeout"]) : undefined,
    pollInterval: Number(opts["poll-interval"] ?? 1000),
    scorecardRules: opts["scorecard-rules"] ? JSON.parse(opts["scorecard-rules"]) : undefined,
    scorecardMode: opts["scorecard-mode"],
    requireCertified: argv.includes("--require-certified"),
    // 0045 W2b：显式车道+角色派发（--lane/--role 从 dispatchRun argv 穿线；
    // runBackground 侧重解析后生效）。别名同样走这两个旗标；resolvedFrom
    // 只保留身份来源注记。
    lane: opts.lane,
    role: opts.role,
    resolvedFrom: opts["resolved-from"],
    // 0045 W3c/决定 0114：派发冻结的身份材料原样交给 runBackground 的启动前
    // 复核（此前只在直接调用 runBackground 的测试面可见——runMain 未转发）。
    reuseMaterial: opts["reuse-material-json"],
    delivery: parsedDelivery,
    // 隔离三态：--isolate→true / --no-isolate→false / 都不给→undefined（沿用
    // 配置）。delivery/readOnly 的强制 --isolate 走 true 分支。
    isolate: argv.includes("--isolate")
      ? true
      : (argv.includes("--no-isolate") ? false : undefined),
    // 标签：--tag key=value 可重复，parseSimpleFlags 已收齐（单个=字符串，
    // 多个=数组），按前台同形状传 RunManager.start。
    tags: opts.tag,
    // 决定 0131 §5：任务类型（值旗标，dispatchRun 的 --task-type）。缺席 = undefined，
    // 普通派发字节不变；RunManager.start 负责闭集复核与落盘。
    taskType: opts["task-type"],
    // 第 346 批：路线核对事实（--route-fact <JSON>，dispatchRun 的 routeFact）。
    // undefined = 没做过核对（字节不变）；null = 形状不对（丢键照常跑）；
    // 对象 = 归一后的 {purpose, verdict, expected, why?}。
    routeFact: parseRouteFactJson(opts["route-fact"]),
    // M11-11C: opaque reuse routing threaded from dispatchRun. A malformed
    // internal envelope fails closed: requested reuse must never silently turn
    // into a fresh conversation.
    sessionReuse: parseSessionReuseJson(opts["session-reuse-json"]),
    // M12-6 (P1-A): server-proven frozen HEAD threaded from dispatchRun. Absent
    // for CLI runs; present for MCP dispatch so RunManager.start can revalidate/
    // pin the base against a frozen-base TOCTOU.
    frozenGitHead: opts["frozen-git-head"],
    snapshotGitHead: opts["snapshot-git-head"],
    // M12-7: retained parent worktree descriptor {path, branch} for a
    // Lead-authorized continuation. Absent for ordinary dispatch.
    reuseWorktree: parsedReuseWorktree,
    // 第 165 批（TD-394）：correctable 是由派发服务按后端能力推导的内部事实
    //（不再是 Lead 开关）。runner 收到 --correctable 就让 RunManager.start 起
    // 带管道 stdin 的子进程并消费纠偏队列；缺席=没有通道（旧派发/前台）。
    correctable: argv.includes("--correctable"),
    // Round 4 Bundle B: read-only declaration (boolean flag threaded from
    // dispatchRun --isolate --read-only). The runner tells RunManager.start to
    // force isolation + persist the declaration fact. Absent for ordinary
    // dispatch (byte-compatible).
    readOnly: argv.includes("--read-only"),
    // 参考文件：派发侧的 --inputs-json（仓库相对路径的 JSON 数组）。形状不对 = runner 拒绝起跑。
    inputs: parseInputsJson(opts["inputs-json"]),
    // R10-A: per-dispatch model override (value flag threaded from dispatchRun
    // --model <id>). parseSimpleFlags yields undefined when the pair is absent
    // — the ordinary dispatch stays byte-compatible. RunManager.start owns the
    // shape re-check (SSOT) and the synthesis.
    modelOverride: opts.model,
    // R11-1: per-dispatch reasoning effort override (value flag threaded from
    // dispatchRun --reasoning <effort>). Same parseSimpleFlags semantics;
    // RunManager.start owns the closed-set re-check (SSOT) and the synthesis.
    reasoningOverride: opts.reasoning,
  });
  // detached runner 把最终结果写 stdout 一行 JSON（供调试/日志；CLI 已返回，不依赖此）
  stdout.write(JSON.stringify(result) + "\n");
}

// 导出仅为测试探针位（进程内直测参数解析）；调用面只有本文件的 runMain。
export function parseSimpleFlags(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith("--")) {
        // --tag 可重复给出：全部收齐（单个=字符串，多个=数组）；其余 flag
        // 维持单值语义。
        if (key === "tag") {
          if (opts.tag === undefined) {
            opts.tag = next;
          } else if (Array.isArray(opts.tag)) {
            opts.tag.push(next);
          } else {
            opts.tag = [opts.tag, next];
          }
        } else {
          opts[key] = next;
        }
        i += 1;
      }
    }
  }
  return opts;
}

// M11-11C: parse + shape-validate the opaque reuse routing from the runner
// argv. Absence means a normal non-reuse run. A supplied value must match the
// closed routing shape or the runner fails with a fixed safe error.
function parseSessionReuseJson(raw) {
  if (!raw) return undefined;
  try {
    return validateSessionReuseRouting(JSON.parse(raw));
  } catch {
    throw new Error("sessionReuse: invalid internal routing envelope");
  }
}

// 参考文件清单（--inputs-json）：缺席 = 没有输入；给了就必须是字符串数组（路径本身的校验
// 在 RunManager.start 里再做一遍）。
function parseInputsJson(raw) {
  if (!raw) return undefined;
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = null;
  }
  if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== "string")) {
    throw new Error("inputs: invalid internal inputs list");
  }
  return parsed;
}

// 第 346 批：路线核对事实（--route-fact <JSON>）——缺席 = undefined（不写键）；
// 形状不对（坏 JSON / 不过 normalizeRouteFact 形状门）= null（丢掉整个键）。
// 与 sessionReuse 路由的"坏了就拒"不同：核对事实的降级纪律高于事实完整性，
// 绝不让运行失败（Owner 裁决，runDispatch 入口同一条门）。
function parseRouteFactJson(raw) {
  if (!raw) return undefined;
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  return normalizeRouteFact(parsed);
}


// 直接作为入口运行时（detached 子进程）：node backgroundRunner.js ...；被 import 时不跑。
const isMain = isEntryModule(import.meta.url, { ifUnknown: false });
if (isMain) {
  runMain().catch((e) => {
    process.stderr.write(`backgroundRunner error: ${e.message}\n`);
    process.exit(1);
  });
}
