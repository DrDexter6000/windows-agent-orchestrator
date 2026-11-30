// src/application/consultSeatRoute.js
//
// 第 163 批（TD-371）：每个会审席位的 provider 会话路由接线——会审服务只调这里。
//   prepareConsultSeat  能力判定 → 认领槽 → 谱系克隆（建/更新，在槽锁内）→ 登记，产出派发所需事实
//   settleFailedConsultSeat  派发没成立：只在确认没启动后才撤回认领
//   resolveSeatResumeFacts   回执的 resumedFrom / resumeOff / providerSessionRelation：只由绑定到
//                       本轮的后端确认事实与启动事实生成（创建与重读共用同一个投影）
// 键/槽/锁/克隆合同的唯一定义处是 consultLineage.js。
//
// 原则：会审只走一条路。能力在**生效凭据预检之后**判定（与 dispatchRun 同一份预检），
// 明确不支持就照常新开（普通只读派发，不带复用信封、也不捡回席位自己的 lead_workspace
// 策略）并写 resumeOff；"不确定"（锁/槽报错、归属或写入拿不准、克隆根被换成链接）一律
// 零派发，不退回普通派发。

import { assessWorkerReadiness, createEnvResolver } from "./credentialReadiness.js";
import { inheritedEnvNames } from "../envPolicy.js";
import { laneFingerprint } from "./identityProjection.js";
import { loadRoleContract, roleContractSha256 } from "./roleContract.js";
import { readTranscript } from "../transcript.js";
import {
  CONSULT_NEW_SESSION_REASONS,
  CONSULT_RESUME_OFF_REASONS,
  alignConsultClone,
  attachConsultSeatClone,
  consultLineageClonePath,
  ensureConsultCloneRoot,
  ensureConsultLineageClone,
  readConsultRunFacts,
  releaseConsultSeatClaim,
  resolveConsultSeatTurn,
  switchConsultSeatToFresh,
  withConsultSlotLock,
} from "./consultLineage.js";

/** 席位键材料（车道内容指纹 + 角色正文 sha256）；解不出 = null（该席不建键）。 */
export function seatLineageKeyMaterial({ agent, roleId }) {
  if (!agent) return null;
  const fp = laneFingerprint({
    backend: agent.backend,
    modelId: agent.model?.id ?? null,
    providerID: agent.model?.providerID ?? null,
    // 决定 0106：providerKey 维恒为 null（provider 通道退役）。
    providerKey: null,
  });
  const roleSource = roleId ? `config/roles/${roleId}.md` : (agent.systemPrompt || null);
  if (!roleSource) return { laneFingerprint: fp, roleSha256: "none" };
  try {
    return { laneFingerprint: fp, roleSha256: roleContractSha256(loadRoleContract(roleSource)) };
  } catch {
    return null;
  }
}

/**
 * 与 dispatchRun 同一份生效凭据预检（同一个 assessWorkerReadiness）：能力判定看的是
 * 它解析出的凭据，不是空对象。缺必需凭据时返回空表（派发自己会以具名错误拒绝）。
 */
export async function effectiveSeatCredentials(agent, userEnvReader) {
  try {
    const readiness = await assessWorkerReadiness({
      agent, resolver: createEnvResolver(userEnvReader), names: inheritedEnvNames(agent),
    });
    return Object.fromEntries(
      Object.entries(readiness.resolvedEnv ?? {}).filter(([, v]) => typeof v === "string" && v.length > 0),
    );
  } catch {
    return {};
  }
}

/** 后端续接能力事实（只读能力声明，不按运行时名分支）。 */
function backendFacts(backend, resolvedCredentials) {
  let unavailableReason = null;
  try {
    const r = typeof backend?.sessionReuseUnavailableReason === "function"
      ? backend.sessionReuseUnavailableReason({ resolvedCredentials })
      : null;
    if (typeof r === "string" && r.length > 0) unavailableReason = r;
  } catch {
    unavailableReason = "capability_probe_failed";
  }
  return {
    supports: backend?.supportsSessionReuse === true,
    unavailableReason,
    canResume: typeof backend?.canResumeWithRecoveredSessionId === "function"
      ? (id) => backend.canResumeWithRecoveredSessionId(id)
      : null,
  };
}

const NOT_DISPATCHED = Object.freeze(["busy", "parent_superseded", "resume_uncertain"]);

/**
 * @param {object} ctx 一场会审共享：{runDir, sourceRoot|null, offReason, rootConsultId, consultId, round,
 *   targetSha|null, fresh, store, now, readTranscriptFn, runIdFn, parentTargetSha}
 * @param {object} seat {agentId, agent, roleId, backend, credentials, parent}
 * @returns {Promise<object>} {outcome:"not_dispatched", route, resumeOff} |
 *   {outcome:"dispatch", route, routing|null, clone|null, seatRunId|null, claim|null,
 *    resumeParent|null, resumeOff|null, cloneUpdateReason|null}
 */
export async function prepareConsultSeat(ctx, seat) {
  const ordinary = (reason, extra = {}) => ({
    outcome: "dispatch", route: "first", routing: null, clone: null, seatRunId: null, claim: null,
    resumeParent: null, resumeOff: { reason }, cloneUpdateReason: null, ...extra,
  });
  const stop = (route, reason) => ({
    outcome: "not_dispatched", route, resumeOff: { reason: route }, routeReason: reason ?? null,
  });
  if (!ctx.sourceRoot || !ctx.targetSha) return ordinary(ctx.offReason ?? "workspace_unresolved");
  const material = seatLineageKeyMaterial({ agent: seat.agent, roleId: seat.roleId });
  if (!material) return ordinary("identity_unresolved");
  const facts = backendFacts(seat.backend, seat.credentials);
  if (!facts.supports) return ordinary("backend_unsupported");
  if (facts.unavailableReason) {
    return ordinary(facts.unavailableReason === "token_required" ? "claude_token_mode_off" : "backend_unsupported");
  }
  // 建克隆前先逐段校验 runDir 下的克隆根：遇到链接就零派发（克隆会顺着链接建到别处）。
  const cloneRoot = ensureConsultCloneRoot(ctx.runDir);
  if (!cloneRoot.ok) return stop("resume_uncertain", cloneRoot.reason);

  const base = {
    rootConsultId: ctx.rootConsultId, workspace: ctx.sourceRoot, agentId: seat.agentId, ...material,
  };
  const seatRunId = ctx.runIdFn();
  const store = ctx.store;
  const release = async (claim) => {
    try { await releaseConsultSeatClaim({ runDir: ctx.runDir, claim, store }); return true; } catch { return false; }
  };
  let route;
  try {
    route = await resolveConsultSeatTurn({
      runDir: ctx.runDir, ...base, seatAgentId: seat.agentId, consultId: ctx.consultId, round: ctx.round,
      runId: seatRunId, parent: seat.parent, parentTargetSha: ctx.parentTargetSha, fresh: ctx.fresh,
      backend: { canResume: facts.canResume }, store, now: ctx.now(), readTranscriptFn: ctx.readTranscriptFn,
    });
  } catch {
    // 锁/槽存储报错：认领状态不确定，零派发（不退回普通派发）。
    return stop("resume_uncertain", "slot_store_unavailable");
  }
  if (NOT_DISPATCHED.includes(route.kind)) return stop(route.kind, route.reason);

  let { claim, routing, kind } = route;
  let branch = route.branch;
  let resumeOff = route.resumeOff ?? null;
  let cloneUpdateReason = null;
  let clone = null;
  // 克隆的建立/更新与登记都在槽锁内做（与回收的删除互斥）。锁拿不到 = 状态不确定，零派发。
  const locked = async (fn) => {
    try { return { ok: true, value: await withConsultSlotLock(store, route.keyHash, fn) }; } catch { return { ok: false }; }
  };
  const lockFailed = async () => {
    await release(claim);
    return stop("resume_uncertain", "slot_lock_failed");
  };
  // 克隆目录本身（或其 .git）是链接：顺着它建/更新会写到别处——零派发，不退回普通派发。
  const cloneLinked = async () => {
    await release(claim);
    return stop("resume_uncertain", "clone_root_link");
  };
  const cloneNameFor = (b) => consultLineageClonePath({ runDir: ctx.runDir, keyHash: route.keyHash, branch: b }).name;
  if (kind === "resumed") {
    const aligned = route.slotHasClone
      ? await locked(() => alignConsultClone({
        runDir: ctx.runDir, sourceRoot: ctx.sourceRoot, cloneName: cloneNameFor(branch), targetSha: ctx.targetSha,
        expectedHead: route.slotCloneHead,
      }))
      : { ok: true, value: { ok: false, reason: "missing_clone" } };
    if (!aligned.ok) return lockFailed();
    if (aligned.value.why === "link") return cloneLinked();
    if (aligned.value.ok) {
      clone = aligned.value;
    } else {
      // 保留原目录，在新路径新开：槽换代（旧代连同克隆进 prior），回执写原因。克隆 HEAD 不是槽里
      // 记的 SHA（被动过）= 槽记录对不上这个克隆：不 reset，按 slot_unusable 换代。
      cloneUpdateReason = aligned.value.reason;
      const drifted = aligned.value.why === "head_drift";
      let switched = null;
      try {
        switched = await switchConsultSeatToFresh({
          runDir: ctx.runDir, claim, base, store, now: ctx.now(),
        });
      } catch { switched = null; }
      if (!switched) {
        await release(claim);
        return stop("resume_uncertain", "slot_lost");
      }
      ({ claim, routing, branch } = switched);
      kind = "fresh";
      resumeOff = { reason: drifted ? "slot_unusable" : "clone_unusable" };
    }
  }
  if (!clone) {
    const created = await locked(() => ensureConsultLineageClone({
      runDir: ctx.runDir, sourceRoot: ctx.sourceRoot, keyHash: route.keyHash, branch, targetSha: ctx.targetSha,
    }));
    if (!created.ok) return lockFailed();
    if (created.value.why === "link") return cloneLinked();
    if (!created.value.ok) {
      // 建不出克隆：不续接、不冒充谱系——撤回认领，照常新开（普通只读派发）。
      if (!(await release(claim))) return stop("resume_uncertain", "slot_release_failed");
      return ordinary("clone_unusable", { cloneUpdateReason: cloneUpdateReason ?? created.value.reason });
    }
    clone = created.value;
  }
  let attached = false;
  try {
    attached = await attachConsultSeatClone({ runDir: ctx.runDir, claim, store, head: ctx.targetSha });
  } catch { attached = false; }
  if (!attached) {
    // 登记没成立：槽归属或写入不确定——还没派发，撤回认领后零派发。
    await release(claim);
    return stop("resume_uncertain", "slot_write_uncertain");
  }
  return {
    outcome: "dispatch", route: kind, routing, clone, seatRunId, claim,
    resumeParent: kind === "resumed" ? route.parent : null,
    resumeOff: kind === "resumed" ? null : resumeOff,
    cloneUpdateReason,
  };
}

/**
 * 派发没成立（抛错或 accepted:false）之后：只有确认本轮没启动才撤回认领。本轮转录
 * 不存在，或存在但没有 run.started/session.created 且已终态（启动前就失败了）= 没启动；
 * 读不出、仍非终态或已有启动事实 = 可能在跑，保留认领。返回是否撤回了。
 */
export async function settleFailedConsultSeat(ctx, prepared) {
  if (!prepared?.claim) return false;
  const facts = await readConsultRunFacts(ctx.runDir, prepared.claim.runId, ctx.readTranscriptFn);
  let notStarted = facts.status === "absent";
  if (facts.status === "ok") {
    const mine = facts.events.filter((e) => e && e.runId === prepared.claim.runId);
    notStarted = facts.terminal && !mine.some((e) => e.type === "run.started" || e.type === "session.created");
  }
  if (!notStarted) return false;
  try {
    return await releaseConsultSeatClaim({ runDir: ctx.runDir, claim: prepared.claim, store: ctx.store });
  } catch {
    return false;
  }
}

/**
 * 回执的会话关系：每席二选一 {resumedFrom} / {resumeOff:{reason}}。
 * resumedFrom 只在后端确认接回**同一** provider 会话后才有：本轮与父轮各自绑定的
 * provider 会话 id（后端报的，非进程占位）相等。claude-code 的绑定 id 只有在它报告的
 * session_id 等于派发给它的 UUID 时才由后端写入，所以这里的相等就是按 UUID 核对。
 *
 * @param {{status:string, terminal?:boolean, completed?:boolean, binding?:object}} seatFacts readConsultRunFacts 结果
 * @param {object|null} parentFacts 父轮的同形事实
 * @param {{runId:string, consultId:string|null, round:number|null}} requested 请求续接的父轮
 */
export function projectSeatResume(seatFacts, parentFacts, requested) {
  const off = (reason) => ({ resumeOff: { reason } });
  if (seatFacts.status === "unreadable") return off("resume_unconfirmed");
  if (seatFacts.status === "absent") return off("resume_awaiting_confirmation");
  const sb = seatFacts.binding;
  const pb = parentFacts?.status === "ok" ? parentFacts.binding : null;
  if (sb.kind === "damaged" || pb?.kind === "damaged") return off("resume_unconfirmed");
  if (sb.kind === "bound" && !sb.placeholder && pb?.kind === "bound" && !pb.placeholder) {
    return sb.id === pb.id ? { resumedFrom: { ...requested } } : off("resume_unconfirmed");
  }
  if (!seatFacts.terminal) return off("resume_awaiting_confirmation");
  return off(seatFacts.completed ? "resume_unconfirmed" : "resume_rejected");
}

/**
 * 席位会话关系：确认续接 = resumed_own；已按新会话模式启动（新开原因 **且** 启动事实——转录里
 * 已有绑定的 session.created——在场）= fresh；其余（零派发、没启动、等待/未确认）= unknown。
 */
export function seatSessionRelation({ resumedFrom, resumeOff }, started = false) {
  if (resumedFrom) return "resumed_own";
  return resumeOff && CONSULT_NEW_SESSION_REASONS.includes(resumeOff.reason) && started === true ? "fresh" : "unknown";
}

const asParent = (v) => (v && typeof v === "object" && typeof v.runId === "string" && v.runId.length > 0
  ? {
    runId: v.runId,
    consultId: typeof v.consultId === "string" ? v.consultId : null,
    round: Number.isInteger(v.round) && v.round >= 1 ? v.round : null,
  }
  : null);

/**
 * 一个席位的会话关系事实（创建收集与重读共用的唯一入口）：
 *   记录里已定格的 resumedFrom → 原样（确认只增不减）；
 *   请求过续接（resumeParent）且有本轮 runId → 读本轮与父轮转录投影；
 *   其余 → 记录里的 resumeOff（形状与闭集检查后才回放；dispatch_failed 等也保留）；
 * providerSessionRelation 以启动事实为准（见 seatSessionRelation）。
 * @param {{runDir:string, runId:string|null, recorded:object, readTranscriptFn?:Function}} input
 * @returns {Promise<{resumedFrom?:object, resumeOff?:{reason:string}, providerSessionRelation:string}>}
 */
export async function resolveSeatResumeFacts({ runDir, runId, recorded, readTranscriptFn = readTranscript }) {
  const hasRun = typeof runId === "string" && runId.length > 0;
  const seatFacts = hasRun ? await readConsultRunFacts(runDir, runId, readTranscriptFn) : { status: "absent" };
  const started = seatFacts.status === "ok" && seatFacts.started === true;
  let facts;
  const resumedFrom = asParent(recorded?.resumedFrom);
  const requested = asParent(recorded?.resumeParent);
  if (resumedFrom) {
    facts = { resumedFrom };
  } else if (requested && hasRun) {
    facts = projectSeatResume(seatFacts, await readConsultRunFacts(runDir, requested.runId, readTranscriptFn), requested);
  } else {
    const reason = recorded?.resumeOff?.reason;
    facts = CONSULT_RESUME_OFF_REASONS.includes(reason) ? { resumeOff: { reason } } : {};
  }
  return { ...facts, providerSessionRelation: seatSessionRelation(facts, started) };
}
