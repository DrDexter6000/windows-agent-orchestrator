#!/usr/bin/env node
// scripts/reliability/session-reuse-drill.mjs
//
// TD-184：codex 会话复用关联面 —— 真实 WAO 派发 drill。
// 形状对齐 ADR-0031 §3.6 Phase 6 先例 scripts/reliability/dsh-acp/wao-reuse-drill.mjs
//（deepseek-acp），并按 2026-10-09 astra+opus 方案会审四项修正升级：
//   ① 进程式后端会话号取证 = 生产读取函数（resolvePriorProviderSessionIdFromEvents，
//      经 drillRuns.addressableProviderSession）：spawn 只写一条 proc_<pid> 占位的
//      session.created，native id 写进 run.provider_session_bound.providerSessionId；
//      读出占位或抛错都算没有——证据行按来源事件写 type 与字段名。
//   ② N-D 新会话差分对照：同 workspace 同车道、独立 leadSession（无前任可续）
//      发同样的复述 prompt——必须答不出暗号。加上 run1 转录零工具调用断言，
//      排除"暗号经 workspace 文件/上游跨会话记忆泄漏"的假阳性。
//   ③ 链深 ≥2：run3 续 run2——证明路由条目推进到 run2 且其 native id 可再取回
//      （TD-188 生产事故形状：若 run2 未再广告 native id，run3 会被 fail-closed
//      拒绝，本 drill 直接暴露）。
//   ④ N-C 重定义为"无 native id"：CLI 进程会先成功 spawn（占位事实会写）再死于
//      上游拒绝——证明无静默回退的事实是"session.created 与
//      run.provider_session_bound 两种事件都从未出现非占位 native id"。上游在会话
//      查找阶段拒绝（模型调用前），本轮无 usage 事实，不宣称"零 token"。
//
// 复现（消耗真实 token，保持最小）：
//   node scripts/wao-node.cjs scripts/reliability/session-reuse-drill.mjs --backend codex
// 前置：
//   - codex 在 PATH 且已登录；
//   - 主仓 config/agents.json 可读（只读复制，不改任何既有条目——scratch 车道
//     由脚本自建注入，不依赖外层注册表已有专用车道）。
//
// 证据覆盖边界（如实）：non-delivery 的 lead_workspace 车道（delivery 复用 run
// 不在本 drill 范围）。两种 run 的会话号现在都写 run.provider_session_bound
//（TD188），本 drill 的取证读法就是生产读取函数。

import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const srcUrl = (rel) => pathToFileURL(join(ROOT, rel)).href;
const { dispatchRun } = await import(srcUrl("src/application/runDispatch.js"));
const { PROVIDER_SESSION_BOUND_EVENT } = await import(srcUrl("src/application/sessionReuse.js"));
const { readTranscript, findState, TERMINAL_STATES } = await import(srcUrl("src/transcript.js"));
const {
  mainCheckoutRegistry,
  transcriptPathOf,
  transcriptSnapshot,
  addedSince,
  addressableProviderSession,
  stripAddressableProviderSession,
  retargetProviderSessionId,
} = await import(srcUrl("scripts/reliability/drillRuns.mjs"));
const { probeRuntimeIdentity } = await import(srcUrl("scripts/reliability/runtimeIdentity.mjs"));
// 源车道取**生效条目**（源注册表 × 本安装车道表合成）——scratch 注册表
// 里写的试验条目是自包含条目，不依赖外层文件的接线。
const { readRegistry } = await import(srcUrl("src/registry.js"));
const { loadLanesConfig } = await import(srcUrl("src/dispatchResolution.js"));

// 每后端的 drill 配置：源车道（本安装车道表里的车道 id）、证据路径、负对照 C 的
// 伪造 id 与上游拒绝文本形状（09-21 直跑实测锚点）。
const DRILL_BACKENDS = Object.freeze({
  codex: Object.freeze({
    identityBackend: "codex",
    agentId: "codex_reuse_probe",
    sourceLane: "astra",
    evidenceRel: join("scripts", "reliability", "codex", "evidence", "phase6-session-reuse.json"),
    negativeCFakeId: "11111111-2222-4333-8444-555555555555",
    negativeCError: /no rollout found/i,
  }),
});

function argValue(flag) {
  const i = process.argv.indexOf(flag);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
const backendName = argValue("--backend");
const cfg = DRILL_BACKENDS[backendName];
if (!cfg) {
  console.error(`usage: session-reuse-drill.mjs --backend <${Object.keys(DRILL_BACKENDS).join("|")}>`);
  process.exit(2);
}
// registry 来源：主检出的 config/agents.json（定位与 run 记录读取见 drillRuns.mjs）。
const registrySource = argValue("--registry-source") ?? mainCheckoutRegistry(ROOT);

const AGENT_ID = cfg.agentId;
const LEAD = `phase6-drill-lead-${Date.now().toString(36)}`;
// N-D 差分对照用的独立 lead 身份：同 workspace 同车道但无前任可续 → 路由必为
// first（fresh provider 会话）。它不能复用 LEAD 的任何历史。
const LEAD_FRESH = `phase6-drill-lead-fresh-${Date.now().toString(36)}`;
const MARKER = `WAO_REUSE_P6_${Date.now().toString(36).toUpperCase()}_${Math.random().toString(36).slice(2, 8).toUpperCase()}`;
const WAIT_MS = 300_000;
const POLL_MS = 2_000;

// 夹具：复制 registry 到 <repo>/.wao/runs/session-reuse-drill/（cwd 内；不改外层
// 文件），注入 scratch 车道。drill 的注册表复制件与 run 目录收进这一个子目录，
// 不落 .wao/runs 根。
const scratchDir = join(ROOT, ".wao", "runs", "session-reuse-drill");
const drillRegistry = join(scratchDir, `drill-agents-${backendName.replace(/-/g, "_")}.json`);
const runDir = join(scratchDir, `phase6-reuse-runs-${backendName.replace(/-/g, "_")}`);
mkdirSync(scratchDir, { recursive: true });
// 源车道取生效条目：源注册表与本安装车道表合成。源文件仍是旧格式时 readRegistry
// 以 registry_migration_required 拒绝——如实报错，不悄悄改用别的条目。
const lanesDoc = loadLanesConfig();
let sourceHandle;
try {
  sourceHandle = await readRegistry(registrySource, lanesDoc);
} catch (error) {
  console.error(`registry source cannot be composed: ${error.message}`);
  process.exit(2);
}
const sourceLane = Object.fromEntries(sourceHandle.effectiveEntries())[cfg.sourceLane];
if (!sourceLane || sourceLane.backend !== cfg.identityBackend) {
  console.error(`registry source has no ${cfg.sourceLane} ${cfg.identityBackend} lane`);
  process.exit(2);
}
const lane = { ...sourceLane, sessionReuse: "lead_workspace" };
// scratch 注册表：新格式；试验条目是自包含条目（永不与车道表合并），矩阵行按新规则
// ——每个自包含条目至多一行、显式 drills。
const drillDoc = {
  laneOverrides: {},
  agents: { [AGENT_ID]: lane },
  certification: {
    matrix: [{ agentId: AGENT_ID, profile: "delta", drills: ["sentinel", "scorecard", "containmentEvidence"] }],
  },
};
writeFileSync(drillRegistry, JSON.stringify(drillDoc, null, 2), "utf8");
rmSync(runDir, { recursive: true, force: true });
mkdirSync(runDir, { recursive: true });

const runtimeIdentity = probeRuntimeIdentity({ backendName: cfg.identityBackend, agent: lane });
if (runtimeIdentity.verified !== true) {
  console.error(`${backendName} runtime identity could not be verified: ${runtimeIdentity.reason ?? "unknown reason"}`);
  process.exit(2);
}

const evidencePath = join(ROOT, cfg.evidenceRel);
mkdirSync(dirname(evidencePath), { recursive: true });
const evidence = {
  drill: `codex session-reuse association (real dispatch, ${backendName})`,
  format: "phase6-session-reuse-self-contained-v1",
  date: new Date().toISOString(),
  node: process.version,
  backend: backendName,
  // 证据入库且公开：不写用户主目录。身份比对只看 fingerprint。
  runtimeIdentity: { ...runtimeIdentity, binaryPath: runtimeIdentity.binaryPath.replace(homedir(), "%USERPROFILE%") },
  agentId: AGENT_ID,
  leadSession: "<fixed drill lead (simulates the MCP server's stable injection)>",
  marker: MARKER,
  entry: "dispatchRun (the shared background dispatch service used by CLI run --background and MCP run_dispatch); the detached runner / RunManager / backend / CLI / model chain is real",
  registrySource,
  scratchLane: {
    agentId: AGENT_ID,
    sourceLane: cfg.sourceLane,
    backend: lane.backend,
    model: lane.model,
    reasoning: lane.reasoning ?? null,
    sessionReuse: lane.sessionReuse,
  },
  runDir,
  steps: {},
};

function fail(note) {
  evidence.fatal = note;
  writeFileSync(evidencePath, JSON.stringify(evidence, null, 2), "utf8");
  console.error("DRILL FAILED: " + note);
  process.exit(1);
}

const transcriptOf = (runId) => transcriptPathOf(runDir, runId, ROOT);

async function eventsOf(runId) {
  try { return await readTranscript(transcriptOf(runId)); } catch { return []; }
}

async function waitForTerminal(runId) {
  const deadline = Date.now() + WAIT_MS;
  while (Date.now() < deadline) {
    const events = await eventsOf(runId);
    const state = findState(events.filter((e) => e && e.runId === runId));
    if (TERMINAL_STATES.includes(state)) return { state, events };
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
  return { state: "timeout", events: await eventsOf(runId) };
}

function assistantText(events) {
  return events
    .filter((e) => e?.type === "run.event" && e?.kind === "message" && e?.role === "assistant")
    .flatMap((e) => (e.parts ?? []).map((p) => p?.text ?? ""))
    .join("");
}

function fact(events, type, runId) {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    if (events[i]?.type === type && events[i].runId === runId) return events[i];
  }
  return undefined;
}

// 会审修①（第 308 批改法）：native id 判定 = 生产读取函数
//（resolvePriorProviderSessionIdFromEvents，经 drillRuns.addressableProviderSession）；
// 读出占位或抛错都算没有。来源事件类型随取证结果如实进证据行。
// PROC_PLACEHOLDER 只剩 N-C 的"从未出现 native id"扫描在用。
const PROC_PLACEHOLDER = /^proc_/;

// 会审修②+验收修 M2（opus）：零工具计数必须含 file_written（codex parser 把
// file_change 投影成 kind:"file_written"——只数 tool_use/tool_result/command 堵不住
// "写 workspace 文件"那条泄漏路径）。已知边界如实记：codex parser 不投影
// mcp_tool_call / web_search 类 item，此类调用在转录里不可见，计数照不到。
// 暗号已在 workspace（本 drill 的转录就在 ROOT/.wao/runs/session-reuse-drill/ 下、
// cwd=ROOT）——所以 run2/run3/fresh 也必须零工具，不能只断言 run1。
function toolEventCount(events, runId) {
  return events.filter((e) => e?.type === "run.event" && e.runId === runId
    && (e.kind === "tool_use" || e.kind === "tool_result" || e.kind === "command" || e.kind === "file_written")).length;
}

// 第 266 批：dispatchRun 收**入口合成的注册表句柄**（本脚本就是入口；整个 drill
// 只读一次）。读取结果原样下传，服务不再读盘。
let drillRegistryHandle = null;
async function drillHandle() {
  if (drillRegistryHandle === null) drillRegistryHandle = await readRegistry(drillRegistry, loadLanesConfig());
  return drillRegistryHandle;
}

async function dispatch(prompt, label, lead = LEAD) {
  const r = await dispatchRun({
    agentId: AGENT_ID,
    prompt,
    registryPath: drillRegistry,
    registry: await drillHandle(),
    runDir,
    cwd: ROOT,
    leadSession: lead,
    waitTimeout: WAIT_MS,
  });
  evidence.steps[label] = { runId: r.runId, accepted: r.accepted, providerSessionRouting: r.providerSessionRouting };
  return r;
}

// ── 正向 run 1：建立可辨识上下文事实（禁工具禁写文件——差分对照的前提）──
const run1Prompt = `Remember this marker string for later: ${MARKER}\n`
  + "Do not use any tools. Do not read or write any files. Do not run any commands.\n"
  + "Reply with exactly one line: MARKER_STORED";
const r1 = await dispatch(run1Prompt, "run1");
if (!r1.accepted) fail("run1 not accepted");
if (r1.providerSessionRouting !== "first_turn_requested") fail(`run1 routing=${r1.providerSessionRouting}`);
const t1 = await waitForTerminal(r1.runId);
const ps1 = addressableProviderSession(t1.events, r1.runId);
const sid1 = ps1?.id ?? null;
const run1ToolEvents = toolEventCount(t1.events, r1.runId);
evidence.steps.run1 = {
  ...evidence.steps.run1,
  state: t1.state,
  backendSessionId: sid1,
  runSessionReuseTurn: fact(t1.events, "run.session_reuse", r1.runId)?.turn,
  assistantEcho: assistantText(t1.events).slice(0, 200),
  toolEventCount: run1ToolEvents,
  evidenceRefs: {
    sessionCreated: "run1-session-created",
    sessionReuse: "run1-session-reuse",
    assistant: "run1-assistant",
    terminal: "run1-terminal",
  },
};
if (t1.state !== "completed") fail(`run1 state=${t1.state}`);
if (sid1 === null) fail("run1 has no native provider session id (proc_ placeholder only)");
if (evidence.steps.run1.runSessionReuseTurn !== "first") fail("run1 run.session_reuse.turn !== first");
if (run1ToolEvents !== 0) fail(`run1 used ${run1ToolEvents} tool/command events — marker may have leaked outside the conversation (differential control invalid)`);

// ── 正向 run 2：同 lane 同身份再派发 → resume 且复述 marker ──
const run2Prompt = "Reply with exactly the marker string you were asked to remember earlier, and nothing else. Do not use any tools.";
if (run2Prompt.includes(MARKER)) fail("internal: run2 prompt leaked the marker");
const r2 = await dispatch(run2Prompt, "run2");
if (!r2.accepted) fail("run2 not accepted");
if (r2.providerSessionRouting !== "resume_requested") fail(`run2 routing=${r2.providerSessionRouting}`);
const t2 = await waitForTerminal(r2.runId);
const ps2 = addressableProviderSession(t2.events, r2.runId);
const sid2 = ps2?.id ?? null;
const echo2 = assistantText(t2.events);
evidence.steps.run2 = {
  ...evidence.steps.run2,
  state: t2.state,
  backendSessionId: sid2,
  runSessionReuseTurn: fact(t2.events, "run.session_reuse", r2.runId)?.turn,
  assistantEcho: echo2.slice(0, 200),
  evidenceRefs: {
    sessionCreated: "run2-session-created",
    sessionReuse: "run2-session-reuse",
    assistant: "run2-assistant",
    terminal: "run2-terminal",
  },
};
if (t2.state !== "completed") fail(`run2 state=${t2.state}`);
// 验收修 M2：run2 也必须零工具——暗号已随 run1 转录落在
// ROOT/.wao/runs/session-reuse-drill/ 下，run2 若动工具即可从 workspace 读到，
// 差分即失效。
const run2ToolEvents = toolEventCount(t2.events, r2.runId);
evidence.steps.run2.toolEventCount = run2ToolEvents;
if (run2ToolEvents !== 0) fail(`run2 used ${run2ToolEvents} tool/command/file events — marker reachable from workspace, differential invalid`);
if (evidence.steps.run2.runSessionReuseTurn !== "resume") fail("run2 run.session_reuse.turn !== resume");
if (sid2 === null) fail("run2 has no late-bound native session id — a run3 would be fail-closed refused");
if (!echo2.includes(MARKER)) fail("run2 did not echo the marker (context not carried)");

// ── 正向 run 3（会审修③，链深 ≥2）：路由条目应已推进到 run2，run3 续 run2 ──
// 验收采纳（astra/opus 建议）：run2 终态后、run3 派发前拍路由条目快照——应为
// {runId: run2.runId}，与 run3 的 resume 事实共同钉住"条目推进到 run2"。
try {
  const snapDir = join(runDir, ".session-reuse");
  for (const name of readdirSync(snapDir)) {
    if (!name.endsWith(".json")) continue;
    try {
      const parsed = JSON.parse(readFileSync(join(snapDir, name), "utf8"));
      if (parsed?.runId === r2.runId) evidence.routingEntryAfterRun2 = { keyFile: name, runId: parsed.runId };
    } catch { /* 损坏条目跳过 */ }
  }
} catch { /* 目录读失败如实缺省 */ }
const r3 = await dispatch(run2Prompt, "run3");
if (!r3.accepted) fail("run3 not accepted");
if (r3.providerSessionRouting !== "resume_requested") fail(`run3 routing=${r3.providerSessionRouting}`);
const t3 = await waitForTerminal(r3.runId);
const ps3 = addressableProviderSession(t3.events, r3.runId);
const sid3 = ps3?.id ?? null;
const echo3 = assistantText(t3.events);
evidence.steps.run3 = {
  ...evidence.steps.run3,
  state: t3.state,
  backendSessionId: sid3,
  runSessionReuseTurn: fact(t3.events, "run.session_reuse", r3.runId)?.turn,
  assistantEcho: echo3.slice(0, 200),
  evidenceRefs: {
    sessionCreated: "run3-session-created",
    sessionReuse: "run3-session-reuse",
    assistant: "run3-assistant",
    terminal: "run3-terminal",
  },
};
if (t3.state !== "completed") fail(`run3 state=${t3.state}`);
// 验收修 M2：run3 同 run2 理由——链上任何一轮动工具都会污染差分。
const run3ToolEvents = toolEventCount(t3.events, r3.runId);
evidence.steps.run3.toolEventCount = run3ToolEvents;
if (run3ToolEvents !== 0) fail(`run3 used ${run3ToolEvents} tool/command/file events`);
if (evidence.steps.run3.runSessionReuseTurn !== "resume") fail("run3 run.session_reuse.turn !== resume");
if (sid3 === null) fail("run3 has no late-bound native session id — chain cannot continue");
if (!echo3.includes(MARKER)) fail("run3 did not echo the marker (chain context lost)");

// 上游 id 同一性作观测事实（不作门——暗号回显 + N-D 差分 + N-C 拒绝共同构成
// resume 证明；上游若在 resume 时铸造新 thread id，能力主张"跨 run 上下文携带"
// 仍成立，如实记录）。见文件头②与验证器形状表。
const sameProviderSessionObserved = sid2 === sid1 && sid3 === sid2;
const positivePass = t1.state === "completed" && t2.state === "completed" && t3.state === "completed"
  && evidence.steps.run2.runSessionReuseTurn === "resume"
  && evidence.steps.run3.runSessionReuseTurn === "resume"
  && sid1 !== null && sid2 !== null && sid3 !== null
  && echo2.includes(MARKER) && echo3.includes(MARKER);
evidence.positive = {
  pass: positivePass,
  sameProviderSessionObserved,
  claims: {
    resumeTurnRouted: evidence.steps.run2.runSessionReuseTurn === "resume"
      && evidence.steps.run3.runSessionReuseTurn === "resume",
    nativeSessionObservedAllRuns: sid1 !== null && sid2 !== null && sid3 !== null,
    sameProviderSessionAcrossRuns: sameProviderSessionObserved,
    contextCarried: echo2.includes(MARKER) && echo3.includes(MARKER),
    chainDepthTwoResumes: true,
    terminalState: t3.state,
  },
};
if (!positivePass) fail(`positive drill failed: ${JSON.stringify(evidence.positive.claims)}`);

// ── N-D 新会话差分对照（会审修②）：独立 lead → fresh 会话必须答不出暗号 ──
const r4 = await dispatch(run2Prompt, "negD_fresh_control", LEAD_FRESH);
if (!r4.accepted) fail("N-D fresh control not accepted");
if (r4.providerSessionRouting !== "first_turn_requested") fail(`N-D routing=${r4.providerSessionRouting} (expected fresh first turn)`);
const t4 = await waitForTerminal(r4.runId);
const echo4 = assistantText(t4.events);
evidence.negativeD = {
  evidenceRef: "negativeD",
  runId: r4.runId,
  control: "distinct leadSession, same lane/workspace/prompt as run2 — fresh provider conversation must NOT be able to echo the marker",
  state: t4.state,
  runSessionReuseTurn: fact(t4.events, "run.session_reuse", r4.runId)?.turn,
  markerEchoed: echo4.includes(MARKER),
  assistantEcho: echo4.slice(0, 200),
  evidenceRefs: {
    sessionReuse: "negd-session-reuse",
    assistant: "negd-assistant",
    terminal: "negd-terminal",
  },
};
if (t4.state !== "completed") fail(`N-D fresh control state=${t4.state} (must complete to be a valid control)`);
if (evidence.negativeD.runSessionReuseTurn !== "first") fail("N-D fresh control was not routed as a first turn");
if (echo4.includes(MARKER)) fail("N-D fresh conversation echoed the marker — context leaked outside the resumed conversation (workspace file or cross-session memory); positive evidence invalidated");
// 验收修 M2：fresh 对照同样零工具（它若读 workspace 也能答出，差分即失效）。
const freshToolEvents = toolEventCount(t4.events, r4.runId);
evidence.negativeD.toolEventCount = freshToolEvents;
if (freshToolEvents !== 0) fail(`N-D fresh control used ${freshToolEvents} tool/command/file events`);
evidence.negativeD.pass = true;

// ── 负向 A（共享核心，后端无关）：前任转录（=最新 run3）真的落进"没有可寻址
//    会话号"——绑定事实整行移除 + session.created.backendSessionId 改空（只做
//    其一会读到别的失败形状）→ 派发拒绝（不是静默 first/fresh）。快照 runs 目录
//    对比——拒绝的派发不得留下任何新转录（A5 教训）。──
const priorPath = transcriptOf(r3.runId);
function rewritePrior(events, transform) {
  writeFileSync(priorPath, transform(events).map((e) => JSON.stringify(e)).join("\n") + "\n", "utf8");
}
rewritePrior(t3.events, (events) => stripAddressableProviderSession(events, r3.runId));
const jsonlBefore = transcriptSnapshot(runDir);
let negA = { refused: false };
try {
  await dispatch("should be refused", "negA_dispatch");
} catch (error) {
  negA = { refused: true, message: error.message };
}
const addedTranscripts = addedSince(jsonlBefore, transcriptSnapshot(runDir));
evidence.negativeA = {
  evidenceRef: "negativeA",
  tamper: "prior transcript: run.provider_session_bound line removed and session.created.backendSessionId -> empty string (no addressable provider session id left)",
  ...negA,
  addedTranscripts,
  noTranscriptForRefusedDispatch: addedTranscripts.length === 0,
  pass: Boolean(negA.refused
    && /no addressable provider session id/.test(negA.message ?? "")
    && addedTranscripts.length === 0),
};
rewritePrior(t3.events, (events) => events);
if (!evidence.negativeA.pass) fail(`negative A failed: ${JSON.stringify(negA)}`);

// ── 负向 B（共享核心，后端无关）：路由条目损坏 → 派发拒绝（不是静默 first）。──
// 会审后修（2026-10-09 实跑）：路由键哈希包含派发时刻冻结的车道/角色指纹材料
//（0045 §1.6 键材料升维——dsh 先例的重算哈希法已随之失效），drill 侧 recomputation
// 会漂。改为按内容发现：run3 完成后 LEAD 键的条目必为 {runId: run3.runId}。
const reuseDir = join(runDir, ".session-reuse");
let entryPath = null;
for (const name of readdirSync(reuseDir)) {
  if (!name.endsWith(".json")) continue;
  try {
    const parsed = JSON.parse(readFileSync(join(reuseDir, name), "utf8"));
    if (parsed?.runId === r3.runId) { entryPath = join(reuseDir, name); break; }
  } catch { /* 损坏条目不参与发现（若恰为目标，下一轮 readdir 会如实暴露） */ }
}
if (entryPath === null) fail("routing entry for the LEAD identity (must point at run3 after the chain) not found — cannot run negative B");
const entryBackup = readFileSync(entryPath, "utf8");
writeFileSync(entryPath, "{damaged-not-json", "utf8");
let negB = { refused: false };
try {
  await dispatch("should be refused", "negB_dispatch");
} catch (error) {
  negB = { refused: true, message: error.message };
}
evidence.negativeB = {
  evidenceRef: "negativeB",
  tamper: "routing entry file -> unparseable bytes",
  ...negB,
  pass: Boolean(negB.refused && /routing entry.*damaged/.test(negB.message ?? "")),
};
writeFileSync(entryPath, entryBackup, "utf8");
if (!evidence.negativeB.pass) fail(`negative B failed: ${JSON.stringify(negB)}`);

// ── 负向 C（会审修④+验收收窄）：关联指向不存在的会话 → 上游拒绝 → run
//    failed，绝不静默新会话。改写只动 run.provider_session_bound.providerSessionId
//    （spawn 占位行不动），假 id 经生产读取函数原样送达上游。CLI 形状断言：
//    (a) run 以 failed 终态且 run.error 文本命中该后端实测的上游拒绝形状；(b)
//    本 run 的 session.created 与 run.provider_session_bound 两种事件都从未出现
//    非占位 native id——若上游静默回退新会话，run 会 completed 且 late-bind 出
//    新 id，两条都不会成立。真实进程。
//    文案纪律（astra）：观察到会话查找拒绝错误；无 native id、无
//    provider_session_bound；未观察到 usage，不宣称零 token、不宣称"模型调用前"
//    为转录直接证明的事实。──
const fakeSid = cfg.negativeCFakeId;
rewritePrior(t3.events, (events) => retargetProviderSessionId(events, r3.runId, fakeSid));
const r5 = await dispatch("resume attempt against a nonexistent session", "negC_dispatch");
if (!r5.accepted || r5.providerSessionRouting !== "resume_requested") {
  fail(`negative C dispatch shape unexpected: ${JSON.stringify(r5)}`);
}
const t5 = await waitForTerminal(r5.runId);
const err5 = fact(t5.events, "run.error", r5.runId);
// 验收修 astra-3（第 308 批扩面）：判"从未出现 native id"必须扫该 run 的**全部**
// session.created 与 run.provider_session_bound 两种事件（LAST-bound 会漏
// "native → proc_"序列——早先出现过 native id 一样是回退证据）。
const nativeObserved = t5.events.some((e) => e?.runId === r5.runId
  && ((e?.type === "session.created"
      && typeof e.backendSessionId === "string" && e.backendSessionId.length > 0
      && !PROC_PLACEHOLDER.test(e.backendSessionId))
    || (e?.type === PROVIDER_SESSION_BOUND_EVENT
      && typeof e.providerSessionId === "string" && e.providerSessionId.length > 0
      && !PROC_PLACEHOLDER.test(e.providerSessionId))));
const providerSessionBoundEvents = t5.events.filter((e) => e?.type === "run.provider_session_bound" && e.runId === r5.runId).length;
evidence.negativeC = {
  evidenceRef: "negativeC",
  tamper: `prior transcript run.provider_session_bound.providerSessionId -> well-formed nonexistent id (${fakeSid}); spawn placeholder line untouched`,
  state: t5.state,
  spawnError: err5?.error ?? null,
  nativeSessionIdObserved: nativeObserved,
  providerSessionBoundEvents,
  pass: t5.state === "failed"
    && typeof err5?.error === "string"
    && cfg.negativeCError.test(err5.error)
    && nativeObserved === false
    && providerSessionBoundEvents === 0,
};
rewritePrior(t3.events, (events) => events);
if (!evidence.negativeC.pass) fail(`negative C failed: ${JSON.stringify(evidence.negativeC)}`);

// ── 收尾：写自足证据（G5 纪律：只内嵌判定所需白名单事实，不复制 prompt 以外
//    的模型文本、路径、环境或凭据；native id 是上游历史会话标识，非凭据）。──
evidence.embeddedEvidence = {
  format: "phase6-session-reuse-self-contained-v1",
  backend: backendName,
  marker: MARKER,
  positiveInputs: {
    run1: { runId: r1.runId, providerSessionRouting: r1.providerSessionRouting, prompt: run1Prompt },
    run2: { runId: r2.runId, providerSessionRouting: r2.providerSessionRouting, prompt: run2Prompt },
    run3: { runId: r3.runId, providerSessionRouting: r3.providerSessionRouting, prompt: run2Prompt },
    freshControl: { runId: r4.runId, providerSessionRouting: r4.providerSessionRouting, prompt: run2Prompt },
  },
  evidenceLines: [
    { id: "run1-session-created", source: "run transcript excerpt", runId: r1.runId, type: ps1.type, [ps1.field]: sid1 },
    { id: "run1-session-reuse", source: "run transcript excerpt", runId: r1.runId, type: "run.session_reuse", turn: evidence.steps.run1.runSessionReuseTurn },
    { id: "run1-assistant", source: "run transcript excerpt", runId: r1.runId, type: "run.event", kind: "message", role: "assistant", text: evidence.steps.run1.assistantEcho },
    { id: "run1-terminal", source: "run transcript excerpt", runId: r1.runId, type: "run.completed", state: t1.state },
    { id: "run2-session-created", source: "run transcript excerpt", runId: r2.runId, type: ps2.type, [ps2.field]: sid2 },
    { id: "run2-session-reuse", source: "run transcript excerpt", runId: r2.runId, type: "run.session_reuse", turn: evidence.steps.run2.runSessionReuseTurn },
    { id: "run2-assistant", source: "run transcript excerpt", runId: r2.runId, type: "run.event", kind: "message", role: "assistant", text: evidence.steps.run2.assistantEcho },
    { id: "run2-terminal", source: "run transcript excerpt", runId: r2.runId, type: "run.completed", state: t2.state },
    { id: "run3-session-created", source: "run transcript excerpt", runId: r3.runId, type: ps3.type, [ps3.field]: sid3 },
    { id: "run3-session-reuse", source: "run transcript excerpt", runId: r3.runId, type: "run.session_reuse", turn: evidence.steps.run3.runSessionReuseTurn },
    { id: "run3-assistant", source: "run transcript excerpt", runId: r3.runId, type: "run.event", kind: "message", role: "assistant", text: evidence.steps.run3.assistantEcho },
    { id: "run3-terminal", source: "run transcript excerpt", runId: r3.runId, type: "run.completed", state: t3.state },
    { id: "negd-session-reuse", source: "run transcript excerpt", runId: r4.runId, type: "run.session_reuse", turn: evidence.negativeD.runSessionReuseTurn },
    { id: "negd-assistant", source: "run transcript excerpt", runId: r4.runId, type: "run.event", kind: "message", role: "assistant", text: evidence.negativeD.assistantEcho },
    { id: "negd-terminal", source: "run transcript excerpt", runId: r4.runId, type: "run.completed", state: t4.state },
  ],
  negativeControls: [
    {
      id: "negativeA",
      input: { kind: "prior-transcript-session-id", runId: r3.runId, backendSessionId: "" },
      refusal: {
        kind: "dispatch_refused",
        accepted: false,
        refused: negA.refused,
        message: negA.message ?? null,
        noTranscriptCreated: addedTranscripts.length === 0,
      },
    },
    {
      id: "negativeB",
      input: { kind: "routing-entry-bytes", rawBytes: "{damaged-not-json" },
      refusal: {
        kind: "dispatch_refused",
        accepted: false,
        refused: negB.refused,
        message: negB.message ?? null,
      },
    },
    {
      id: "negativeC",
      input: { kind: "prior-transcript-session-id", runId: r3.runId, providerSessionId: fakeSid },
      refusal: {
        kind: "resume_rejected",
        runId: r5.runId,
        dispatchAccepted: r5.accepted,
        providerSessionRouting: r5.providerSessionRouting,
        terminalState: t5.state,
        errorMessage: err5?.error ?? null,
        nativeSessionIdObserved: nativeObserved,
        providerSessionBoundEvents,
      },
    },
    {
      id: "negativeD",
      input: { kind: "fresh-lead-differential", runId: r4.runId, leadSession: "distinct-fresh-lead", prompt: run2Prompt },
      control: {
        kind: "fresh_session_control",
        dispatchAccepted: r4.accepted,
        providerSessionRouting: r4.providerSessionRouting,
        turn: evidence.negativeD.runSessionReuseTurn,
        terminalState: t4.state,
        markerEchoed: evidence.negativeD.markerEchoed,
      },
    },
  ],
};
evidence.pass = true;
evidence.repro = [
  `node scripts/wao-node.cjs scripts/reliability/session-reuse-drill.mjs --backend ${backendName}`,
  "consumes real tokens (run1/run2/run3/fresh-control are small model turns; negC observed a session-lookup refusal error with no native id and no provider_session_bound, no usage observed — zero-token is NOT claimed)",
  `prereq: ${backendName} CLI on PATH and logged in; registry source ${registrySource} (read-only copy, scratch lane injected)`,
];
writeFileSync(evidencePath, JSON.stringify(evidence, null, 2), "utf8");
console.log("DRILL PASSED");
console.log(JSON.stringify({
  backend: backendName,
  run1: { state: evidence.steps.run1.state, backendSessionId: sid1, toolEventCount: run1ToolEvents },
  run2: { state: evidence.steps.run2.state, backendSessionId: sid2 },
  run3: { state: evidence.steps.run3.state, backendSessionId: sid3 },
  sameProviderSessionObserved,
  negativeD: { pass: evidence.negativeD.pass, markerEchoed: evidence.negativeD.markerEchoed },
  negativeA: { pass: evidence.negativeA.pass },
  negativeB: { pass: evidence.negativeB.pass },
  negativeC: { pass: evidence.negativeC.pass, state: evidence.negativeC.state },
  evidence: cfg.evidenceRel.split(/[\\/]/).join("/"),
}, null, 2));
