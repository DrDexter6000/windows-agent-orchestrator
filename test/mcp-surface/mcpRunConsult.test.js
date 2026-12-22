// test/mcp-surface/mcpRunConsult.test.js
//
// M13-r2 (decision 0039) + 0051 载荷合同 — the `run_consult` MCP tool:
// multi-seat read-only council consult on the Agent Union MCP face.
//
// Contracts under test:
//   A — create mode end-to-end: fan-out via the server's dispatch seam is
//       READ-ONLY per seat (readOnly:true + inline brief kernel + perspective
//       tail); returns a MECHANICAL RECEIPT (0051): no per-seat body text, no
//       excerpts — per-seat {runState, formatState, chars, pages, textFinal} +
//       fieldDiff markers + independence facts; receipt ≤ receipt cap serialized
//       (body-size independent); fieldDiff is marker-only (no conclusion words).
//   B — bounded-wait semantics: waitMs=0 is valid; expiry is an OBSERVATION
//       CUTOFF ONLY — a non-terminal seat stays truthfully running with
//       budgetExpired:true, textFinal:false, and the dispatch count NEVER grows
//       (0039 invariant ③); a missing transcript observes "missing" (chars=0,
//       pages=0); a failed dispatch degrades to dispatch_failed.
//   C — read mode: consultId re-renders the stored group record with ZERO
//       dispatch (receipt view). {consultId, seat, page?} returns ONE PAGE of
//       that seat's final text: each full response ≤12KiB serialized; pages
//       reassemble byte-exact (0051 losslessness); every page carries the same
//       textSha256 (version anchor — mismatch means re-read from page 1);
//       line-boundary split preferred; code-point safe (surrogate pairs never
//       split); escape-dense text paged losslessly.
//   D — closed-set input: mode mutual exclusion (fixed text), 0051 paging
//       refusals (seat/page in create mode / page without seat / unknown seat /
//       no-text seat / out-of-range page), per-seat registry existence, duplicate
//       seats, stray perspectives, waitMs schema bounds — every refusal leaves
//       the dispatch count at 0.
//   W — workspace binding: create mode dispatches with cwd = the BOUND
//       workspace root; without an injected consultsDir the records dir is
//       <root>/.wao/runs/consults. No workspace authority at all → fixed
//       "workspace not bound:" refusal, zero dispatches. Service failures
//       distinguish before/after any seat was dispatched (fixed texts).
//       决定 0111：链接工作树目标把组记录重定向到主工作树 .wao；工作树自己的
//       .wao 是读取模式的 ENOENT 回退。
//   E — surface truth: roster slot, dispatch-family annotations, description
//       semantic guards, NOT a drilldown carrier.
//   F — receipt capacity boundary: metadata-max shape ≤ receipt cap (8KiB,
//       Chinese headings + populated field values); body independence
//       (5 seats × 100KB replies → still within cap). 第 208 批：laneRules 不再
//       复制规则全文（只有 ruleCount + 指针 + 此刻高峰），回执帽与规则体量无关。
//   G — pure pager edges (paginateConsultText): empty text; envelope-over-cap
//       throws; tiny-cap hard split is code-point safe and lossless.
//
// All filesystem state is tmpdir-anchored (staticRunsGuard discipline): git
// repo + registry + runDir + consultsDir under mkdtempSync; dispatch is a
// stub through the server's injectable dispatchRunFn seam; transcripts are
// real files the service re-reads through the real readTranscript.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execSync } from "node:child_process";
import { createHash } from "node:crypto";

import {
  isValidConsultId,
  projectConsultReceipt,
  paginateConsultText,
  CONSULT_PAGE_CAP_BYTES,
  CONSULT_RECEIPT_CAP_BYTES,
  CONSULT_SEAT_CONTRACT_TEXT,
} from "../../src/application/consultService.js";
import { canonicalizeWorkspacePath } from "../../src/application/workspaceBinding.js";
import { DRILLDOWN_TOOLS } from "../../src/application/runDrilldowns.js";
// 第 156 批修正一：label 脱敏与看板同源；容量降级的两个固定原因来自 laneRules SSOT。
import { deriveOwnerTitle } from "../../src/application/ownerReadModel.js";
import { createSecretRedactor } from "../../src/secretRedaction.js";
import { buildConsultLabel } from "../../src/application/dispatchLabel.js";
import { OWNER_RULES_CAP, RULES_EMPTY_HINT, RULES_HINT, RULES_RECEIPT_CAPACITY_REASON, RULES_UNAVAILABLE_REASON } from "../../src/application/laneRules.js";

// ---- harness ----

function makeGitRepo(dir) {
  execSync("git init", { cwd: dir, stdio: "pipe" });
  execSync("git config user.email t@t.com", { cwd: dir, stdio: "pipe" });
  execSync("git config user.name t", { cwd: dir, stdio: "pipe" });
  writeFileSync(join(dir, "README.md"), "# test\n", "utf8");
  execSync("git add README.md", { cwd: dir, stdio: "pipe" });
  execSync("git commit -m init", { cwd: dir, stdio: "pipe" });
}

/** 席位注册表：seat_a 走 providerID 形（model.providerID），seat_b 裸 backend 形。 */
function makeRegistry(dir) {
  const registryPath = join(dir, "agents.json");
  writeFileSync(registryPath, JSON.stringify({
    agents: {
      seat_a: {
        backend: "deepseek-acp",
        cwd: dir,
        credentialEnv: "STUB_KEY",
        model: { id: "model-seat_a", providerID: "deepseek-official" },
      },
      seat_b: { backend: "codex", cwd: dir, model: { id: "model-seat_b" } },
    },
  }), "utf8");
  return registryPath;
}

/** transcript 事件（与 r1 consult 套件同一桩形状：只读权威 + 绑定声明 +
 *  state_change + assistant 终稿——0055 违规判定按只读观察投影读真实形状）。 */
function makeTranscript(runId, { state = "completed", finalText = "" } = {}) {
  const events = [
    { type: "run.started", worktreePath: "C:\\fake\\wt", runId, seq: 1 },
    { type: "run.read_only_declared", runId, seq: 2 },
    { type: "run.state_change", to: state, reason: "stub", runId, seq: 3 },
  ];
  if (finalText.length > 0) {
    events.push({ type: "run.event", kind: "message", role: "assistant", parts: [{ type: "text", text: finalText }], runId, seq: 4 });
  }
  return events;
}

function writeTranscript(runDir, runId, events) {
  mkdirSync(runDir, { recursive: true });
  writeFileSync(join(runDir, `${runId}.jsonl`), events.map((e) => JSON.stringify(e)).join("\n") + "\n", "utf8");
}

/**
 * 建一套 server+client。dispatch 桩经 dispatchRunFn 注入 seam 记录每次调用
 * （扇出与零派发断言的事实源）；runId 形状确定性（run_consult_stub_<agentId>）
 * 以便预置 transcript 文件。
 */
async function buildConsultClient({ dir, registryPath, runDir, consultsDir, failSeat, runConsultFn, noWorkspace, serverOptions } = {}) {
  const { createWaoMcpServer } = await import("../../src/mcp/server.js");
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const dispatchCalls = [];
  const server = createWaoMcpServer({
    registryPath,
    runDir,
    // noWorkspace：构造"服务端无任何工作区权威"的形状（无 lead 选择、客户端无
    // roots 能力、无 startup workspaceRoot）。
    ...(noWorkspace ? {} : { workspaceRoot: dir }),
    consultsDir,
    ...(runConsultFn ? { runConsultFn } : {}),
    ...(serverOptions ?? {}),
    dispatchRunFn: async (input) => {
      dispatchCalls.push(input);
      if (failSeat && input.agentId === failSeat) {
        throw new Error("stub dispatch failure");
      }
      return { accepted: true, runId: `run_consult_stub_${input.agentId}`, state: "pending" };
    },
  });
  const client = new Client({ name: "wao-consult-test", version: "0.0.1" }, { capabilities: {} });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);
  return { server, client, dispatchCalls };
}

/** callTool 包装：SDK 层输入校验拒绝会 throw——如实记 threw，不吞。 */
async function callConsult(client, args) {
  try {
    return { threw: false, res: await client.callTool({ name: "run_consult", arguments: args }) };
  } catch (e) {
    return { threw: true, res: null, err: e };
  }
}

function errText(res) {
  return (res?.content ?? []).map((c) => c.text || "").join(" ");
}

/** 整个 text 通道（=JSON.stringify(structuredContent)）的 UTF-8 字节数。 */
function wireBytes(res) {
  return Buffer.byteLength(res.content[0].text, "utf8");
}

const BRIEF = "会审任务书\n\n## Q1 方案可行吗\n\nQ2: 首选哪个\n";

const sha256 = (t) => createHash("sha256").update(t, "utf8").digest("hex");

// =====================================================================
// A — create mode end-to-end (0051 receipt contract)
// =====================================================================

test("MRC-A1: create mode fans out read-only per-seat runs and returns a capped mechanical receipt (no body text)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-mrc-a1-"));
  try {
    makeGitRepo(dir);
    const registryPath = makeRegistry(dir);
    const runDir = join(dir, "runs");
    const consultsDir = join(dir, ".wao", "runs", "consults");
    // seat_a：结构化长回复（多页体量；正文只经分页读出，回执零携带）。结论值
    // 按 0128 紧跟规则写在锚点后（Q1: A 形），长理由跟在后面。
    const longBody = "理由是成本可控。".repeat(520);
    const seatAText = `Q1: A\n${longBody}\n\nQ2: 选 B\n风险可控。\n`;
    assert.ok(seatAText.length > 4000, "测试前提：seat_a 回复超过 4000 字");
    writeTranscript(runDir, "run_consult_stub_seat_a", makeTranscript("run_consult_stub_seat_a", { finalText: seatAText }));
    writeTranscript(runDir, "run_consult_stub_seat_b", makeTranscript("run_consult_stub_seat_b", { finalText: "Q1: B\n\nQ2: 选 A\n" }));
    const { server, client, dispatchCalls } = await buildConsultClient({ dir, registryPath, runDir, consultsDir });
    try {
      const { res, threw } = await callConsult(client, {
        brief: BRIEF,
        seats: ["seat_a", "seat_b"],
        perspectives: [{ agentId: "seat_a", text: "你是成本视角：先自测预算是否闭合。" }],
        fields: { Q1: ["A", "B"] },
        expectedWorkspaceRoot: dir,
        waitMs: 0,
      });
      assert.equal(threw, false, "create mode call succeeds");
      assert.notEqual(res.isError, true, `create mode is not an error: ${errText(res)}`);

      // 扇出：每席恰好一次、只读、内联 brief 内核 + 视角尾巴。
      assert.equal(dispatchCalls.length, 2, "one dispatch per seat");
      const aCall = dispatchCalls.find((c) => c.agentId === "seat_a");
      const bCall = dispatchCalls.find((c) => c.agentId === "seat_b");
      assert.ok(aCall && bCall, "both seats dispatched");
      assert.equal(aCall.readOnly, true, "seat_a sub-run is read-only");
      assert.equal(bCall.readOnly, true, "seat_b sub-run is read-only");
      // kimi 诊断会审（2026-10-10）：席位级固定会审合同始终追加（裸车道
      // 席位此前收不到任何禁令）；brief 与视角仍逐字节保留在前。决定 0128：
      // fields 有值时，固定合同之后机械追加结论字段格式段（声明即合同）。
      // 第 344 批：固定合同整段引用常量（口径原文唯一一份，不再钉抄本）。
      const CONTRACT = `\n\n---\n【会审席边界（固定合同，席位级）】${CONSULT_SEAT_CONTRACT_TEXT}`;
      const FIELDS_CONTRACT = "\n\n【结论字段格式（声明即合同）】\n- Q1 单独起一行写成「Q1: <值>」，值只能是 A、B 之一，这一行不写别的";
      assert.equal(aCall.prompt, `${BRIEF}\n\n你是成本视角：先自测预算是否闭合。${CONTRACT}${FIELDS_CONTRACT}`, "brief 逐字节 + 视角尾巴 + 固定合同 + 声明字段格式段");
      assert.equal(bCall.prompt, `${BRIEF}${CONTRACT}${FIELDS_CONTRACT}`, "无视角席 = 纯 brief 内核 + 固定合同 + 声明字段格式段");

      const p = res.structuredContent;
      assert.equal(p.view, "receipt", "0051：create 成功 → 机械回执");
      assert.ok(isValidConsultId(p.consultId), `consultId 形状：${p.consultId}`);
      assert.equal(p.recordPath, join(consultsDir, `${p.consultId}.json`));
      assert.ok(existsSync(p.recordPath), "组记录落盘");
      const record = JSON.parse(readFileSync(p.recordPath, "utf8"));
      assert.equal(record.consultId, p.consultId);
      const mapping = Object.fromEntries(record.seats.map((s) => [s.agentId, s.runId]));
      assert.equal(mapping.seat_a, "run_consult_stub_seat_a");
      assert.equal(mapping.seat_b, "run_consult_stub_seat_b");

      // 回执零正文：finalText/attribution/正文片段一律不在（任何通道）。
      const serialized = JSON.stringify(p);
      for (const banned of ["finalText", "attribution", "理由是成本可控", "风险可控"]) {
        assert.ok(!serialized.includes(banned), `回执不得携带正文/归组拷贝：${banned}`);
      }
      // 回执分页元数据：chars=正文长度；pages≥2（长文多页）；textFinal=终态。
      const seatA = p.seats.find((s) => s.agentId === "seat_a");
      const seatB = p.seats.find((s) => s.agentId === "seat_b");
      assert.equal(seatA.chars, seatAText.length, "chars=正文 UTF-16 长度");
      assert.ok(seatA.pages >= 2, `长文席 pages≥2（实测 ${seatA.pages}）`);
      assert.equal(seatA.textFinal, true, "completed → textFinal");
      assert.equal(seatA.runState, "completed");
      assert.equal(seatA.formatState, "structured");
      assert.equal(seatA.budgetExpired, false);
      assert.ok(!("perspectiveSnippet" in seatA), "视角全文不进回执（recordPath 取——验收批 M3a）");
      assert.equal(JSON.parse(readFileSync(p.recordPath, "utf8")).seats.find((x) => x.agentId === "seat_a").perspectiveSnippet,
        "你是成本视角：先自测预算是否闭合。", "视角全文在组记录（回链锚点不丢）");
      assert.equal(seatB.pages, 1, "短文席单页");
      assert.equal(seatB.textFinal, true);

      // 0051 容量：整个 text 通道（=JSON.stringify(structuredContent)）≤回执帽。
      assert.ok(wireBytes(res) <= CONSULT_RECEIPT_CAP_BYTES,
        `回执 text 通道 ≤${CONSULT_RECEIPT_CAP_BYTES}B（实测 ${wireBytes(res)}B）`);

      // 标记即提示（0039 ②）：fieldDiff 只报 Qn；值并列；无结论词。
      assert.deepEqual(p.fieldDiff, ["Q1"]);
      assert.deepEqual(p.fieldValues.Q1, { seat_a: "A", seat_b: "B" });
      for (const word of ["agree", "disagree", "一致", "分歧"]) {
        assert.ok(!serialized.includes(word), `回执不得携带结论词：${word}`);
      }

      // 三块砖①厂族：registry 原始字段直读（providerID 形 model.providerID）。
      assert.equal(p.bricks.runtimeFacts.find((f) => f.agentId === "seat_a").provider, "deepseek-official");
      assert.equal(p.bricks.runtimeFacts.find((f) => f.agentId === "seat_b").provider, null);

      // 不进 drilldowns 目录（advisory 动作工具，非观察工具；0051 维持六工具闭集）。
      assert.equal("availableDrilldowns" in p, false, "回执不携带 availableDrilldowns");
    } finally {
      await client.close();
      await server.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// 275 续修二收口：注册表没设个人设定（ownerRules/lanePolicy 两键缺席）→ 真实
// buildLaneRules 给 ruleCount:0 + 空指针句——它必须原样过 run_consult 的回执
// schema（rulesHint 是两固定话的闭集），绝不把"没设规则"降级成"读不出"、也绝不
// 连累此刻高峰快照。
test("MRC-A2: 没设 ownerRules → create 回执 laneRules 带 ruleCount:0 + 空指针句，now 在场", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-mrc-a2-"));
  try {
    makeGitRepo(dir);
    const registryPath = makeRegistry(dir);
    const runDir = join(dir, "runs");
    const consultsDir = join(dir, ".wao", "runs", "consults");
    writeTranscript(runDir, "run_consult_stub_seat_a", makeTranscript("run_consult_stub_seat_a", { finalText: "Q1: A\n" }));
    const { server, client } = await buildConsultClient({ dir, registryPath, runDir, consultsDir });
    try {
      const { res, threw } = await callConsult(client, {
        brief: BRIEF,
        seats: ["seat_a"],
        fields: { Q1: ["A"] },
        expectedWorkspaceRoot: dir,
        waitMs: 0,
      });
      assert.equal(threw, false, "create mode call succeeds");
      assert.notEqual(res.isError, true, `create mode is not an error: ${errText(res)}`);
      const p = res.structuredContent;
      assert.equal(p.view, "receipt", "0051：create 成功 → 机械回执");
      assert.ok(p.laneRules, "laneRules 在回执里");
      assert.equal(p.laneRules.ruleCount, 0, "没设规则=合法的空，ruleCount 是 0（不是 null）");
      assert.equal(p.laneRules.rulesHint, RULES_EMPTY_HINT, "指针=空指针句（固定话闭集）");
      assert.equal("rulesReason" in p.laneRules, false, "不带不可用原因");
      assert.notEqual(p.laneRules.now, null, "此刻高峰快照不被连累");
    } finally {
      await client.close();
      await server.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// =====================================================================
// B — bounded wait / degraded views (WQ-02 state enumeration)
// =====================================================================

test("MRC-B1: waitMs=0 is valid; non-terminal seat observes truthfully (budgetExpired, textFinal:false, never re-dispatched); missing transcript and failed dispatch degrade without breaking the rest", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-mrc-b1-"));
  try {
    makeGitRepo(dir);
    const registryPath = makeRegistry(dir);
    const runDir = join(dir, "runs");
    const consultsDir = join(dir, ".wao", "runs", "consults");
    // seat_a：running（非终态）→ 到期=观察截止，状态如实。
    writeTranscript(runDir, "run_consult_stub_seat_a", makeTranscript("run_consult_stub_seat_a", { state: "running", finalText: "Q1: 初步看 A 可行，仍在核对预算。\n" }));
    // seat_b：不预置 transcript（缺席）。
    const { server, client, dispatchCalls } = await buildConsultClient({ dir, registryPath, runDir, consultsDir });
    try {
      const { res, threw } = await callConsult(client, {
        brief: BRIEF,
        seats: ["seat_a", "seat_b"],
        expectedWorkspaceRoot: dir,
        waitMs: 0,
      });
      assert.equal(threw, false);
      assert.notEqual(res.isError, true, `partial-success receipt is not an error: ${errText(res)}`);
      const p = res.structuredContent;
      const seatA = p.seats.find((s) => s.agentId === "seat_a");
      const seatB = p.seats.find((s) => s.agentId === "seat_b");
      assert.equal(p.view, "receipt");
      assert.equal(seatA.runState, "running", "到期不改写状态");
      assert.equal(seatA.budgetExpired, true, "观察截止如实标记");
      assert.equal(seatA.textFinal, false, "非终态席 textFinal=false（分页边界仍会漂移）");
      assert.ok(seatA.chars > 0 && seatA.pages >= 1, "非终态席当下文本可分页读取");
      // 半结构化：只覆盖 Q1（brief 有 Q1+Q2）→ partial，非 structured。
      assert.equal(seatA.formatState, "partial");
      assert.equal(seatB.runState, "missing", "缺席=观察事实");
      assert.equal(seatB.budgetExpired, true);
      assert.equal(seatB.formatState, "empty");
      assert.equal(seatB.chars, 0, "缺席席零正文");
      assert.equal(seatB.pages, 0, "缺席席零页");
      assert.equal(seatB.textFinal, false);
      // ③ 零自动重发：到期/缺席后派发计数不再增长。
      assert.equal(dispatchCalls.length, 2, "each seat dispatched exactly once — no re-send on expiry");
    } finally {
      await client.close();
      await server.close();
    }

    // 派发失败席：runState=dispatch_failed、runId=null，其余席照常（部分成功）。
    const { server: s2, client: c2, dispatchCalls: d2 } = await buildConsultClient({
      dir, registryPath, runDir, consultsDir, failSeat: "seat_b",
    });
    try {
      writeTranscript(runDir, "run_consult_stub_seat_a", makeTranscript("run_consult_stub_seat_a", { finalText: "Q1: A\n\nQ2: B\n" }));
      const { res, threw } = await callConsult(c2, { brief: BRIEF, seats: ["seat_a", "seat_b"], waitMs: 0, expectedWorkspaceRoot: dir });
      assert.equal(threw, false);
      assert.notEqual(res.isError, true, `dispatch-failure seat degrades, not errors: ${errText(res)}`);
      const p = res.structuredContent;
      const seatB = p.seats.find((s) => s.agentId === "seat_b");
      assert.equal(seatB.runState, "dispatch_failed");
      assert.equal(seatB.runId, null);
      assert.equal(seatB.pages, 0, "派发失败席零页");
      assert.equal(p.seats.find((s) => s.agentId === "seat_a").runState, "completed", "其余席不受连坐");
    } finally {
      await c2.close();
      await s2.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("MRC-B3: dispatch-failure reason (dispatchError) rides the create receipt, the stored record, and the read receipt; runId seats never carry it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-mrc-b3-"));
  try {
    makeGitRepo(dir);
    const registryPath = makeRegistry(dir);
    const runDir = join(dir, "runs");
    const consultsDir = join(dir, ".wao", "runs", "consults");
    writeTranscript(runDir, "run_consult_stub_seat_a", makeTranscript("run_consult_stub_seat_a", { finalText: "Q1: A\n\nQ2: B\n" }));
    const { server, client, dispatchCalls } = await buildConsultClient({
      dir, registryPath, runDir, consultsDir, failSeat: "seat_b",
    });
    try {
      // create 回执带加工后的原因；有 runId 的席位不带。
      const created = await callConsult(client, { brief: BRIEF, seats: ["seat_a", "seat_b"], waitMs: 0, expectedWorkspaceRoot: dir });
      assert.equal(created.threw, false);
      assert.notEqual(created.res.isError, true, errText(created.res));
      const receipt = created.res.structuredContent;
      const seatB = receipt.seats.find((s) => s.agentId === "seat_b");
      assert.equal(seatB.runState, "dispatch_failed");
      assert.equal(seatB.runId, null);
      assert.equal(seatB.dispatchError, "stub dispatch failure", "create 回执带原因");
      assert.ok(!("dispatchError" in receipt.seats.find((s) => s.agentId === "seat_a")), "有 runId 席位不带");
      // 收尾后的组记录同样带（读取模式的事实源）。
      const record = JSON.parse(readFileSync(receipt.recordPath, "utf8"));
      assert.equal(record.seats.find((s) => s.agentId === "seat_b").dispatchError, "stub dispatch failure");
      assert.ok(!("dispatchError" in record.seats.find((s) => s.agentId === "seat_a")));
      // 读取模式（零派发）：原因从组记录重渲染透出，同形回执。
      const readsBefore = dispatchCalls.length;
      const read = await callConsult(client, { consultId: receipt.consultId });
      assert.equal(read.threw, false);
      assert.notEqual(read.res.isError, true, errText(read.res));
      const readReceipt = read.res.structuredContent;
      assert.equal(readReceipt.view, "receipt");
      assert.equal(readReceipt.seats.find((s) => s.agentId === "seat_b").dispatchError, "stub dispatch failure", "读取回执带原因");
      assert.equal(dispatchCalls.length, readsBefore, "read mode dispatch count stays 0");
    } finally {
      await client.close();
      await server.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("MRC-B2: malformed (unstructured prose) seat — prose paged verbatim, zero re-send, no penalty", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-mrc-b2-"));
  try {
    makeGitRepo(dir);
    const registryPath = makeRegistry(dir);
    const runDir = join(dir, "runs");
    const consultsDir = join(dir, ".wao", "runs", "consults");
    const prose = "我认为方案 A 更好。\n理由一：成本低。\n理由二：周期短。\n";
    writeTranscript(runDir, "run_consult_stub_seat_a", makeTranscript("run_consult_stub_seat_a", { finalText: prose }));
    const { server, client, dispatchCalls } = await buildConsultClient({ dir, registryPath, runDir, consultsDir });
    try {
      const { res, threw } = await callConsult(client, { brief: BRIEF, seats: ["seat_a"], waitMs: 0, expectedWorkspaceRoot: dir });
      assert.equal(threw, false);
      assert.notEqual(res.isError, true, errText(res));
      const receipt = res.structuredContent;
      const seat = receipt.seats[0];
      assert.equal(seat.runState, "completed");
      assert.equal(seat.formatState, "unstructured", "completed+未结构化合法（两维分离）");
      assert.equal(seat.chars, prose.length, "散文字符数如实");
      assert.equal(seat.pages, 1, "短散文单页");
      // 正文经分页无损读出（不做句子级切分——整段散文原文）。
      const page = await callConsult(client, { consultId: receipt.consultId, seat: "seat_a", page: 1 });
      assert.notEqual(page.res.isError, true, errText(page.res));
      assert.equal(page.res.structuredContent.pageText, prose, "分页读出=整段散文原文逐字节");
      assert.equal(dispatchCalls.length, 1, "malformed 零自动重发");
    } finally {
      await client.close();
      await server.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// =====================================================================
// C — read mode: ZERO dispatch (MCP-layer invariant) + 0051 seat paging
// =====================================================================

test("MRC-C1: read mode re-renders the group record as the SAME receipt shape with ZERO dispatch; unknown consultId fails closed to the fixed error", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-mrc-c1-"));
  try {
    makeGitRepo(dir);
    const registryPath = makeRegistry(dir);
    const runDir = join(dir, "runs");
    const consultsDir = join(dir, ".wao", "runs", "consults");
    const reply = "Q1: 采纳 A\n\nQ2: B\n";
    const replyB = "Q1: 采纳 B\n\nQ2: A\n";
    writeTranscript(runDir, "run_consult_stub_seat_a", makeTranscript("run_consult_stub_seat_a", { finalText: reply }));
    writeTranscript(runDir, "run_consult_stub_seat_b", makeTranscript("run_consult_stub_seat_b", { finalText: replyB }));
    const { server, client, dispatchCalls } = await buildConsultClient({ dir, registryPath, runDir, consultsDir });
    try {
      const created = await callConsult(client, { brief: BRIEF, seats: ["seat_a", "seat_b"], fields: { Q2: ["A", "B"] }, waitMs: 0, expectedWorkspaceRoot: dir });
      assert.equal(created.threw, false);
      const consultId = created.res.structuredContent.consultId;
      const dispatchesAfterCreate = dispatchCalls.length;

      // 读取模式（无 seat）：零派发（不变式本体）+ 同一回执形状（0051：不造
      // 第三种形状——create 与 read-no-seat 共用同一投影函数）。
      const read = await callConsult(client, { consultId });
      assert.equal(read.threw, false);
      assert.notEqual(read.res.isError, true, errText(read.res));
      const p = read.res.structuredContent;
      assert.equal(p.view, "receipt", "read 无 seat = 回执重渲染");
      assert.equal(p.consultId, consultId);
      assert.equal(dispatchCalls.length, dispatchesAfterCreate, "read mode dispatch count MUST stay 0");
      const seat = p.seats.find((s) => s.agentId === "seat_a");
      assert.equal(seat.chars, reply.length, "重渲染回读席位正文长度（CLI consult show 同一内核）");
      assert.equal(seat.formatState, "structured");
      assert.deepEqual(p.fieldDiff, ["Q2"], "重渲染重新比对字段（两席 Q2 值不同）");
      assert.deepEqual(p.fieldValues.Q2, { seat_a: "B", seat_b: "A" });
      assert.ok(p.recordPath.includes(consultId));
      assert.ok(wireBytes(read.res) <= CONSULT_RECEIPT_CAP_BYTES, "read 回执同受回执帽");

      // 未知 consultId：固定错误文本（fail closed，不泄漏动态内容）。
      const unknown = await callConsult(client, { consultId: "consult_20990101000000000nonexist" });
      assert.equal(unknown.threw, false);
      assert.equal(unknown.res.isError, true);
      assert.equal(errText(unknown.res),
        "run_consult read failed: no readable consult record with this consultId — records live in "
        + "<workspace>/.wao/runs/consults (this call's expectedWorkspaceRoot, or the bound workspace; "
        + "a linked worktree uses its main worktree's .wao); check the id and pass the record's project root as expectedWorkspaceRoot");
      assert.equal(dispatchCalls.length, dispatchesAfterCreate, "unknown consultId never dispatches");
    } finally {
      await client.close();
      await server.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("MRC-C2: seat paging — every page ≤12KiB serialized, pages reassemble byte-exact, one textSha256 across pages, line-boundary preferred, default page=1", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-mrc-c2-"));
  try {
    makeGitRepo(dir);
    const registryPath = makeRegistry(dir);
    const runDir = join(dir, "runs");
    const consultsDir = join(dir, ".wao", "runs", "consults");
    // 中文密集长文（≈48KB UTF-8 → ≥4 页；每行短句 → 行边界优先可证）。
    const lines = [];
    for (let i = 0; i < 2000; i++) lines.push(`第${i}行：理由是成本可控，风险可测，边界可守。`);
    const seatAText = `Q1: 采纳 A\n${lines.join("\n")}\nQ2: 选 B\n`;
    writeTranscript(runDir, "run_consult_stub_seat_a", makeTranscript("run_consult_stub_seat_a", { finalText: seatAText }));
    const { server, client, dispatchCalls } = await buildConsultClient({ dir, registryPath, runDir, consultsDir });
    try {
      const created = await callConsult(client, { brief: BRIEF, seats: ["seat_a"], waitMs: 0, expectedWorkspaceRoot: dir });
      const receipt = created.res.structuredContent;
      const seatA = receipt.seats[0];
      assert.ok(seatA.pages >= 3, `长文席至少 3 页（实测 ${seatA.pages}）`);
      assert.ok(wireBytes(created.res) <= CONSULT_RECEIPT_CAP_BYTES, "回执不随正文膨胀（回执帽）");

      // 逐页取：每页整响应（text 通道=JSON.stringify(structuredContent)）≤12KiB。
      const pages = [];
      const shas = new Set();
      for (let n = 1; n <= seatA.pages; n++) {
        const args = { consultId: receipt.consultId, seat: "seat_a" };
        if (n > 1) args.page = n; // n=1 故意省略 page → 默认第 1 页
        const page = await callConsult(client, args);
        assert.equal(page.threw, false);
        assert.notEqual(page.res.isError, true, errText(page.res));
        const sp = page.res.structuredContent;
        assert.equal(sp.view, "seatPage");
        assert.equal(sp.page, n, "页码如实");
        assert.equal(sp.totalPages, seatA.pages, "页数与回执一致（同一把尺）");
        assert.equal(sp.textFinal, true);
        assert.ok(wireBytes(page.res) <= CONSULT_PAGE_CAP_BYTES,
          `第 ${n} 页整响应 ≤${CONSULT_PAGE_CAP_BYTES}B（实测 ${wireBytes(page.res)}B）`);
        shas.add(sp.textSha256);
        pages.push(sp.pageText);
      }
      // 无损（0051 的零截断兑现）：各页按序拼接逐字节 === 原文。
      assert.equal(pages.join(""), seatAText, "分页拼回=原文逐字节");
      // 版本锚：同一正文的全部页携带同一 sha（跨页不一致=版本变化信号）。
      assert.equal(shas.size, 1, "同版本全页同一 textSha256");
      assert.equal([...shas][0], sha256(seatAText), "textSha256=全文 sha256");
      // 行边界优先：非末页以换行收尾（fixture 全短行可达成）。
      for (let n = 0; n < pages.length - 1; n++) {
        assert.ok(pages[n].endsWith("\n"), `第 ${n + 1} 页行边界收尾`);
      }
      // 分页零派发。
      assert.equal(dispatchCalls.length, 1, "paging never dispatches");
    } finally {
      await client.close();
      await server.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("MRC-C3: hostile text fixtures — escape-dense and no-newline surrogate text page losslessly under the cap", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-mrc-c3-"));
  try {
    makeGitRepo(dir);
    const registryPath = makeRegistry(dir);
    const runDir = join(dir, "runs");
    const consultsDir = join(dir, ".wao", "runs", "consults");
    // 逃逸密集：引号/反斜杠/制表/换行混排（JSON 转义放大）。
    const dense = "引号\"反斜杠\\制表\t换行\n".repeat(900);
    // 无换行+代理对：强制码点硬切，绝不允许切开代理对。
    const emoji = "🚀🚀🚀".repeat(3000);
    writeTranscript(runDir, "run_consult_stub_seat_a", makeTranscript("run_consult_stub_seat_a", { finalText: dense }));
    writeTranscript(runDir, "run_consult_stub_seat_b", makeTranscript("run_consult_stub_seat_b", { finalText: emoji }));
    const { server, client } = await buildConsultClient({ dir, registryPath, runDir, consultsDir });
    try {
      const created = await callConsult(client, { brief: BRIEF, seats: ["seat_a", "seat_b"], waitMs: 0, expectedWorkspaceRoot: dir });
      const receipt = created.res.structuredContent;
      for (const [seatId, original] of [["seat_a", dense], ["seat_b", emoji]]) {
        const meta = receipt.seats.find((s) => s.agentId === seatId);
        const pages = [];
        for (let n = 1; n <= meta.pages; n++) {
          const page = await callConsult(client, { consultId: receipt.consultId, seat: seatId, page: n });
          assert.equal(page.threw, false);
          assert.notEqual(page.res.isError, true, errText(page.res));
          assert.ok(wireBytes(page.res) <= CONSULT_PAGE_CAP_BYTES,
            `${seatId} 第 ${n} 页 ≤${CONSULT_PAGE_CAP_BYTES}B（实测 ${wireBytes(page.res)}B）`);
          pages.push(page.res.structuredContent.pageText);
        }
        assert.equal(pages.join(""), original, `${seatId} 恶劣文本分页拼回=原文逐字节`);
        assert.ok(meta.pages >= 2, `${seatId} 多页（实测 ${meta.pages}）`);
      }
    } finally {
      await client.close();
      await server.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// =====================================================================
// D — closed-set input: every refusal leaves dispatch at 0
// =====================================================================

test("MRC-D1: mode mutual exclusion + seat refusals + 0051 paging refusals name the offender; dispatch count stays 0", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-mrc-d1-"));
  try {
    makeGitRepo(dir);
    const registryPath = makeRegistry(dir);
    const runDir = join(dir, "runs");
    const consultsDir = join(dir, ".wao", "runs", "consults");
    writeTranscript(runDir, "run_consult_stub_seat_a", makeTranscript("run_consult_stub_seat_a", { finalText: "Q1: A\n\nQ2: B\n" }));
    const { server, client, dispatchCalls } = await buildConsultClient({ dir, registryPath, runDir, consultsDir });
    try {
      // consultId 与创建字段互斥。
      const both = await callConsult(client, { consultId: "consult_20260101000000000aaaaaa", brief: "x", seats: ["seat_a"] });
      assert.equal(both.res.isError, true);
      assert.match(errText(both.res), /exactly one mode/);
      // 第 163 批：fresh 也是创建字段——读取请求带它要被拒绝，不是被接受后忽略。
      const readWithFresh = await callConsult(client, { consultId: "consult_20260101000000000aaaaaa", fresh: true });
      assert.equal(readWithFresh.res.isError, true);
      assert.match(errText(readWithFresh.res), /exactly one mode/);
      // brief 缺 seats / seats 缺 brief。
      const noSeats = await callConsult(client, { brief: "x" });
      assert.equal(noSeats.res.isError, true);
      assert.match(errText(noSeats.res), /exactly one mode/);
      const noBrief = await callConsult(client, { seats: ["seat_a"] });
      assert.equal(noBrief.res.isError, true);
      assert.match(errText(noBrief.res), /exactly one mode/);
      // 缺席席指名。
      const missing = await callConsult(client, { brief: "x", seats: ["seat_a", "ghost_seat"], expectedWorkspaceRoot: dir });
      assert.equal(missing.res.isError, true);
      assert.match(errText(missing.res), /not in registry: ghost_seat/);
      // 重复席。
      const dup = await callConsult(client, { brief: "x", seats: ["seat_a", "seat_a"], expectedWorkspaceRoot: dir });
      assert.equal(dup.res.isError, true);
      assert.match(errText(dup.res), /seats must be unique/);
      // 视角席不在 seats。
      const stray = await callConsult(client, { brief: "x", seats: ["seat_a"], perspectives: [{ agentId: "seat_b", text: "y" }], expectedWorkspaceRoot: dir });
      assert.equal(stray.res.isError, true);
      assert.match(errText(stray.res), /not in seats: seat_b/);
      // 0051：create 模式禁带分页参数。
      const pagingInCreate = await callConsult(client, { brief: "x", seats: ["seat_a"], seat: "seat_a", expectedWorkspaceRoot: dir });
      assert.equal(pagingInCreate.res.isError, true);
      assert.match(errText(pagingInCreate.res), /read-mode-only/);
      const pageInCreate = await callConsult(client, { brief: "x", seats: ["seat_a"], page: 1, expectedWorkspaceRoot: dir });
      assert.equal(pageInCreate.res.isError, true);
      assert.match(errText(pageInCreate.res), /read-mode-only/);

      // 0051 读模式分页拒绝面（先建一份真实 consult）。
      const created = await callConsult(client, { brief: BRIEF, seats: ["seat_a", "seat_b"], waitMs: 0, expectedWorkspaceRoot: dir });
      assert.equal(created.threw, false);
      const consultId = created.res.structuredContent.consultId;
      const dispatchesAfterCreate = dispatchCalls.length;
      // page 无 seat。
      const pageNoSeat = await callConsult(client, { consultId, page: 1 });
      assert.equal(pageNoSeat.res.isError, true);
      assert.match(errText(pageNoSeat.res), /page requires seat/);
      // 未知席位（不在组记录）。
      const unknownSeat = await callConsult(client, { consultId, seat: "ghost", page: 1 });
      assert.equal(unknownSeat.res.isError, true);
      assert.match(errText(unknownSeat.res), /seat not in this consult record: ghost/);
      // 无正文席（seat_b 缺席 transcript）。
      const noText = await callConsult(client, { consultId, seat: "seat_b", page: 1 });
      assert.equal(noText.res.isError, true);
      assert.match(errText(noText.res), /has no final text to page/);
      assert.match(errText(noText.res), /runState: missing/);
      // 越界页（seat_a 单页）。
      const outOfRange = await callConsult(client, { consultId, seat: "seat_a", page: 2 });
      assert.equal(outOfRange.res.isError, true);
      assert.match(errText(outOfRange.res), /page 2 out of range \(totalPages: 1\)/);
      // 拒绝后派发计数为 0（读模式拒绝同样零派发）。
      assert.equal(dispatchCalls.length, dispatchesAfterCreate, "every refusal above dispatched nothing");
      assert.equal(dispatchesAfterCreate, 2, "前置：create 恰好两席各一次");
    } finally {
      await client.close();
      await server.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("MRC-D2: waitMs and fields are wire-validated closed sets (600001 / bad fields key rejected at the schema layer)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-mrc-d2-"));
  try {
    makeGitRepo(dir);
    const registryPath = makeRegistry(dir);
    const { server, client, dispatchCalls } = await buildConsultClient({
      dir, registryPath, runDir: join(dir, "runs"), consultsDir: join(dir, ".wao", "runs", "consults"),
    });
    try {
      // SDK 输入校验拒绝呈现为 isError 结果（-32602 Input validation error）。
      const over = await callConsult(client, { brief: "x", seats: ["seat_a"], waitMs: 600001 });
      assert.equal(over.threw, false);
      assert.equal(over.res.isError, true, "waitMs=600001 rejected by the input schema");
      assert.match(errText(over.res), /Input validation error|-32602/);
      assert.match(errText(over.res), /too_big|600000/);
      const badKey = await callConsult(client, { brief: "x", seats: ["seat_a"], fields: { Qx: ["A"] } });
      assert.equal(badKey.threw, false);
      assert.equal(badKey.res.isError, true, "fields key outside Qn rejected by the input schema");
      assert.match(errText(badKey.res), /Input validation error|-32602/);
      // seat/page 同受 schema 闭集约束（负数页/空席名）。
      const badPage = await callConsult(client, { consultId: "consult_20260101000000000aaaaaa", seat: "seat_a", page: 0 });
      assert.equal(badPage.threw, false);
      assert.equal(badPage.res.isError, true, "page=0 rejected by the input schema");
      assert.match(errText(badPage.res), /Input validation error|-32602/);
      assert.equal(dispatchCalls.length, 0, "schema-rejected calls never dispatch");
    } finally {
      await client.close();
      await server.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("MRC-D3: 候选值不合格 → 专门的固定拒绝文案点名 Qn（不回显候选值），零派发（0128 续修）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-mrc-d3-"));
  try {
    makeGitRepo(dir);
    const registryPath = makeRegistry(dir);
    const { server, client, dispatchCalls } = await buildConsultClient({
      dir, registryPath, runDir: join(dir, "runs"), consultsDir: join(dir, ".wao", "runs", "consults"),
    });
    try {
      const candidate = "PASS WITH NOTES"; // 含空格——文案里不得出现候选值原文
      const { res, threw } = await callConsult(client, {
        brief: BRIEF, seats: ["seat_a"], fields: { Q2: [candidate] }, waitMs: 0, expectedWorkspaceRoot: dir,
      });
      assert.equal(threw, false);
      assert.equal(res.isError, true, "候选值不合格 → 创建被拒绝");
      const text = errText(res);
      // 点名 Qn + 说明约束的专门文案（区别于通用"零派发"文案；白名单措辞、无内部前缀）。
      assert.equal(text,
        "declared field values for Q2 must be non-empty and use only letters, digits, _ and -");
      assert.ok(!text.includes(candidate), "不回显候选值原文");
      assert.notEqual(text, "run_consult failed before any seat was dispatched", "不再淹没进通用文案");
      assert.equal(dispatchCalls.length, 0, "一次席位都不派发");
    } finally {
      await client.close();
      await server.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// =====================================================================
// W — workspace binding + failure-text discrimination
// =====================================================================

test("MRC-W1: create mode binds to the workspace — dispatch cwd = bound root; without injected consultsDir the records dir is <root>/.wao/runs/consults", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-mrc-w1-"));
  try {
    makeGitRepo(dir);
    const registryPath = makeRegistry(dir);
    const runDir = join(dir, "runs");
    writeTranscript(runDir, "run_consult_stub_seat_a", makeTranscript("run_consult_stub_seat_a", { finalText: "Q1: A\n\nQ2: B\n" }));
    // 不注入 consultsDir：记录目录取绑定工作区根下的 .wao/runs/consults。
    const { server, client, dispatchCalls } = await buildConsultClient({ dir, registryPath, runDir });
    try {
      const { res, threw } = await callConsult(client, { brief: BRIEF, seats: ["seat_a"], waitMs: 0, expectedWorkspaceRoot: dir });
      assert.equal(threw, false);
      assert.notEqual(res.isError, true, errText(res));
      assert.equal(dispatchCalls.length, 1);
      // cwd = 绑定的工作区根（canonicalizeWorkspacePath 与 proveWorkspace 同一 SSOT）。
      const root = canonicalizeWorkspacePath(dir);
      assert.equal(dispatchCalls[0].cwd, root, "每席派发 cwd = 绑定工作区根（不取服务进程当前目录）");
      const p = res.structuredContent;
      assert.equal(p.recordPath, join(root, ".wao", "runs", "consults", `${p.consultId}.json`),
        "记录目录 = <工作区根>/.wao/runs/consults");
      assert.ok(existsSync(p.recordPath), "组记录实际落在该目录");
      assert.equal(JSON.parse(readFileSync(p.recordPath, "utf8")).consultId, p.consultId);
    } finally {
      await client.close();
      await server.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("MRC-W2: no workspace authority — create works on the CALL's target (zero binding read); without a target it is refused; read mode still needs a scope", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-mrc-w2-"));
  try {
    makeGitRepo(dir);
    const registryPath = makeRegistry(dir);
    // noWorkspace：无 startup workspaceRoot；测试客户端也不声明 roots 能力
    // → 服务端无任何工作区权威。
    const { server, client, dispatchCalls } = await buildConsultClient({
      dir, registryPath, runDir: join(dir, "runs"), noWorkspace: true,
    });
    try {
      // 无任何绑定权威 + 本次调用给出目标 → 创建照常（目标只来自本次调用）。
      const withTarget = await callConsult(client, { brief: BRIEF, seats: ["seat_a"], waitMs: 0, expectedWorkspaceRoot: dir });
      assert.equal(withTarget.threw, false);
      assert.notEqual(withTarget.res.isError, true, `调用自带目标 → 创建成功：${errText(withTarget.res)}`);
      assert.equal(dispatchCalls.length, 1, "席位照常扇出");
      // 缺目标 → 固定文案拒绝（点名该传什么），零扇出。
      const noTarget = await callConsult(client, { brief: BRIEF, seats: ["seat_a"], waitMs: 0 });
      assert.equal(noTarget.threw, false);
      assert.equal(noTarget.res.isError, true, "缺目标 → isError");
      assert.match(errText(noTarget.res), /expectedWorkspaceRoot/);
      assert.equal(dispatchCalls.length, 1, "缺目标不追加扇出");
      // 读取模式无任何权威（无绑定、无注入 consultsDir）→ 仍是固定 not-bound 文案。
      const readMode = await callConsult(client, { consultId: "consult_20260101000000000aaaaaa" });
      assert.equal(readMode.threw, false);
      assert.equal(readMode.res.isError, true, "读取无范围 → isError");
      assert.ok(
        errText(readMode.res).startsWith("workspace not bound:"),
        `文案以 "workspace not bound:" 开头（实测：${errText(readMode.res)}）`,
      );
    } finally {
      await client.close();
      await server.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("MRC-W3: service failure texts distinguish before/after any seat was dispatched (fixed texts, no dynamic content)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-mrc-w3-"));
  try {
    makeGitRepo(dir);
    const registryPath = makeRegistry(dir);
    const runDir = join(dir, "runs");
    const consultsDir = join(dir, ".wao", "runs", "consults");
    // 会审服务在调用派发通道之前抛错（dispatchFn 从未被调）。
    const before = await buildConsultClient({
      dir, registryPath, runDir, consultsDir,
      runConsultFn: async () => { throw new Error("stub: service failed before dispatch"); },
    });
    try {
      const { res, threw } = await callConsult(before.client, { brief: BRIEF, seats: ["seat_a"], waitMs: 0, expectedWorkspaceRoot: dir });
      assert.equal(threw, false);
      assert.equal(res.isError, true);
      assert.equal(errText(res), "run_consult failed before any seat was dispatched");
      assert.equal(before.dispatchCalls.length, 0, "派发通道零调用");
    } finally {
      await before.client.close();
      await before.server.close();
    }
    // 会审服务在调用过派发通道之后抛错。
    const after = await buildConsultClient({
      dir, registryPath, runDir, consultsDir,
      runConsultFn: async (input) => {
        await input.dispatchFn({ agentId: "seat_a", prompt: "x", readOnly: true });
        throw new Error("stub: service failed after dispatch");
      },
    });
    try {
      const { res, threw } = await callConsult(after.client, { brief: BRIEF, seats: ["seat_a"], waitMs: 0, expectedWorkspaceRoot: dir });
      assert.equal(threw, false);
      assert.equal(res.isError, true);
      assert.ok(
        errText(res).startsWith("run_consult failed after seats were dispatched"),
        `以 after-dispatch 固定句开头（实测：${errText(res)}）`,
      );
      assert.equal(after.dispatchCalls.length, 1, "派发通道被调用过一次");
    } finally {
      await after.client.close();
      await after.server.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// =====================================================================
// W4 — 决定 0111：链接工作树目标——组记录落主工作树 .wao，读取经工作树目标找到
// =====================================================================

test("MRC-W7: linked-worktree target — records go to the MAIN worktree's .wao; read via the worktree target finds them; legacy record in the worktree is the ENOENT fallback", async () => {
  const x = mkdtempSync(join(tmpdir(), "wao-mrc-w4-x-"));
  const ybase = mkdtempSync(join(tmpdir(), "wao-mrc-w4-y-"));
  const aux = mkdtempSync(join(tmpdir(), "wao-mrc-w4-aux-"));
  try {
    makeGitRepo(x); // 会话绑定 X（另一仓）
    const y = join(ybase, "proj");
    mkdirSync(y, { recursive: true });
    execSync("git init -b main", { cwd: y, stdio: "pipe" });
    execSync("git config user.email t@t.com", { cwd: y, stdio: "pipe" });
    execSync("git config user.name t", { cwd: y, stdio: "pipe" });
    writeFileSync(join(y, "README.md"), "# t\n", "utf8");
    execSync("git add README.md", { cwd: y, stdio: "pipe" });
    execSync("git commit -m init", { cwd: y, stdio: "pipe" });
    const ywt = join(ybase, "proj-wt");
    execSync(`git -C ${JSON.stringify(y)} worktree add ${JSON.stringify(ywt)}`, { stdio: "pipe" });

    const registryPath = makeRegistry(aux);
    const { server, client, dispatchCalls } = await buildConsultClient({
      dir: x, registryPath, runDir: join(aux, "runs"),
    });
    try {
      // 创建：显式目标=另一仓 Y 的链接工作树（绑定 X 不参与）→ 记录写、读都在
      // Y 的主工作树 .wao（决定 0111）。
      const created = await callConsult(client, {
        brief: BRIEF, seats: ["seat_a"], waitMs: 0, expectedWorkspaceRoot: ywt,
      });
      assert.equal(created.threw, false);
      assert.notEqual(created.res.isError, true, errText(created.res));
      assert.equal(dispatchCalls.length, 1);
      assert.equal(dispatchCalls[0].cwd, canonicalizeWorkspacePath(ywt), "席位派发 cwd 仍是证明过的工作树根");
      const receipt = created.res.structuredContent;
      assert.equal(receipt.recordPath, join(y, ".wao", "runs", "consults", `${receipt.consultId}.json`),
        "组记录落主工作树 .wao/runs/consults");
      assert.ok(existsSync(receipt.recordPath), "组记录实际落在主工作树");
      assert.ok(!existsSync(join(ywt, ".wao")), "链接工作树不建 .wao");

      // 读取：目标仍是链接工作树 → 重定向后读得到主工作树那份。
      const read = await callConsult(client, { consultId: receipt.consultId, expectedWorkspaceRoot: ywt });
      assert.equal(read.threw, false);
      assert.notEqual(read.res.isError, true, errText(read.res));
      assert.equal(read.res.structuredContent.recordPath, receipt.recordPath, "读取回执回显主工作树位置");

      // 回退：改动前的落点（工作树自己的 .wao）有一份旧记录、主工作树没有 →
      // 经工作树目标读取时按 ENOENT 回退读到，回显工作树真实位置。
      const legacyId = "consult_20261103000000000legacy1";
      mkdirSync(join(ywt, ".wao", "runs", "consults"), { recursive: true });
      writeFileSync(join(ywt, ".wao", "runs", "consults", `${legacyId}.json`), JSON.stringify({
        consultId: legacyId,
        createdAt: "2026-11-03T00:00:00.000Z",
        brief: { path: null, sha256: "0".repeat(64) },
        budgetMs: 600000,
        elapsedMs: 1,
        questions: [{ q: 1, heading: "## Q1 方案可行吗" }],
        seats: [{ agentId: "seat_a", runId: null, runState: "dispatch_failed", formatState: "empty" }],
        fieldDiff: [],
      }), "utf8");
      const legacy = await callConsult(client, { consultId: legacyId, expectedWorkspaceRoot: ywt });
      assert.equal(legacy.threw, false);
      assert.notEqual(legacy.res.isError, true, `旧记录经回退可读：${errText(legacy.res)}`);
      assert.equal(legacy.res.structuredContent.recordPath,
        join(ywt, ".wao", "runs", "consults", `${legacyId}.json`),
        "回退读取回显工作树真实位置");
    } finally {
      await client.close();
      await server.close();
    }
  } finally {
    rmSync(x, { recursive: true, force: true });
    rmSync(ybase, { recursive: true, force: true });
    rmSync(aux, { recursive: true, force: true });
  }
});

// =====================================================================
// E — surface truth: roster slot, annotations, description guards, no drilldowns
// =====================================================================

test("MRC-E1: run_consult sits between run_dispatch_contract_check and run_continue; dispatch-family annotations; description semantic guards; NOT a drilldown carrier", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-mrc-e1-"));
  try {
    makeGitRepo(dir);
    const registryPath = makeRegistry(dir);
    const { server, client } = await buildConsultClient({
      dir, registryPath, runDir: join(dir, "runs"), consultsDir: join(dir, ".wao", "runs", "consults"),
    });
    try {
      const tools = (await client.listTools()).tools;
      const names = tools.map((t) => t.name);
      const idx = names.indexOf("run_consult");
      assert.ok(idx !== -1, "run_consult is on the surface");
      assert.equal(names[idx - 1], "run_dispatch_contract_check", "roster slot: after the dispatch precheck (0129 keeps it)");
      assert.equal(names[idx + 1], "run_continue", "roster slot: before continue");

      const entry = tools[idx];
      assert.deepEqual(entry.annotations, {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      }, "dispatch-family annotations");

      const d = entry.description;
      assert.match(d, /INLINE text/, "brief is inline text, never a file path");
      assert.match(d, /0\.\.600000/);
      assert.match(d, /default 45000/, "决定 0095：MCP 缺省 45000");
      assert.match(d, /observation cutoff only/);
      assert.match(d, /never killed or re-dispatched/);
      assert.match(d, /MECHANICAL RECEIPT/, "0051：create 返回机械回执");
      assert.match(d, /no per-seat body text, no excerpts/, "回执零正文零预览（0039 ①：预览=选择性截断）");
      assert.match(d, /12KiB serialized/, "页帽单位=整页序列化字节");
      assert.match(d, /reassemble byte-exact/, "分页无损");
      assert.match(d, /textSha256/, "版本锚");
      assert.match(d, /restart from page 1/);
      assert.match(d, /never synthesizes/);
      assert.match(d, /ZERO dispatch/);
    } finally {
      await client.close();
      await server.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  // 闭集目录：run_consult 不是 drilldown 载体（advisory 动作工具）。
  assert.equal(DRILLDOWN_TOOLS.includes("run_consult"), false,
    "run_consult must not be a drilldown carrier (it is an advisory action tool)");
});

// =====================================================================
// F — receipt capacity boundary (pure projection; body independence)
// =====================================================================

// 第 156 批修正一：F1/F2 的输入按帽合同边界重做——120 字中文题名 + 恰好 32 字
// 席位 id + 10 问，label 经真实构造函数（buildConsultLabel，与 Owner 看板同一条
// 链），不再用"恰好 80 字"的合成串。第 208 批：laneRules 只带规则条数 + 指针 +
// 此刻高峰行（不再复制规则全文）——回执体积与 Owner 规则体量无关；高峰行仍按
// 池合并/逐车道的两形夹具（当前 4 行、0097 配置上限 16 行）。
const TITLE_156_120 = "题".repeat(120);
const PEAK_NOW_156 = { state: "off_peak", until: "2026-11-26T18:00:00+08:00", untilLocal: "周五 09:00" };
const peaksFixture156 = (rows) => Array.from({ length: rows }, (_, i) => (i % 2 === 0
  ? { pool: "池".repeat(20), lanes: ["a".repeat(20), "b".repeat(20)], peakNow: PEAK_NOW_156 }
  : { lane: "c".repeat(20), peakNow: PEAK_NOW_156 }));
const laneRulesFixture156 = (count, rows) => ({
  ruleCount: count,
  rulesHint: RULES_HINT,
  now: { beijing: "周四 15:00", holidaysRecognized: false, peaks: peaksFixture156(rows) },
});
/** 现有规则条数（6 条）+ 4 行高峰——合同边界用。 */
const LANE_RULES_156_CURRENT = laneRulesFixture156(6, 4);
/** 0097 配置上限全量（8 条规则 + 16 行高峰）。 */
const LANE_RULES_156_CONFIG_MAX = laneRulesFixture156(8, 16);
/** 现有真实规模（6 条规则、2 行高峰）。 */
const LANE_RULES_156_REAL = laneRulesFixture156(6, 2);
/** 159 批：规则条数压上限（OWNER_RULES_CAP 条）；208 批起规则体量不影响回执。 */
const LANE_RULES_159_TOTAL_BUDGET = laneRulesFixture156(OWNER_RULES_CAP, 4);
const seatId156 = (i) => (i === 0 ? "s".repeat(32) : "s".repeat(31) + String(i));
const heading120 = (i) => `问题标题第${i}号`.repeat(18).slice(0, 120);
const heading70 = (i) => `问题标题第${i}号`.repeat(10);

/**
 * 156 边界夹具：120 字题名经真实 label 构造；5 席 ×32 字 id；10 问 ×120 字标题；
 * 短字段值在场；无视角原文；正文 100KB（必须不进回执）。
 */
function boundaryFixture156({ laneRules, withNextStep = false }) {
  const ids = Array.from({ length: 5 }, (_, i) => seatId156(i));
  const questions = Array.from({ length: 10 }, (_, i) => ({ q: i + 1, heading: heading120(i) }));
  const body = "正文不应进回执。".repeat(8000); // ~100KB
  const fieldDiff = questions.map((q) => `Q${q.q}`);
  const fieldValues = Object.fromEntries(fieldDiff.map((q, i) => [q, Object.fromEntries(
    Array.from({ length: 5 }, (_, j) => [`席位_${j}`, `选项${i}`]),
  )]));
  const result = {
    consultId: "consult_20260101000000000aaaaaa",
    recordPath: "x".repeat(80),
    record: { consultId: "consult_20260101000000000aaaaaa" }, // 投影必须丢弃
    label: buildConsultLabel({
      seats: ids,
      brief: `# ${TITLE_156_120}\n\n正文`,
      fallbackId: "consult_20260101000000000aaaaaa",
    }),
    laneRules,
    questions,
    brief: { path: null, sha256: "a".repeat(64) },
    budgetMs: 600000,
    elapsedMs: 123456,
    seats: ids.map((agentId, i) => ({
      agentId,
      runId: "run_20260101000000000aaaaaa",
      runState: withNextStep && i === 0 ? "running" : "completed",
      formatState: "structured",
      backend: "claude-code",
      provider: null,
      perspectiveSnippet: "视角全文不进回执。".repeat(100), // 病态长也必须被剥离
      budgetExpired: false,
      finalText: body, // 100KB 正文——投影后必须消失
      attribution: { ordered: [{ q: 1, text: body }], unclassified: "", preamble: "" },
    })),
    fieldDiff,
    fieldValues,
    bricks: {
      runtimeFacts: ids.map((agentId) => ({ agentId, backend: "claude-code", provider: null })),
      authorInSeats: null,
      reviewedAgentId: null,
      sessionIndependence: "未提供",
    },
  };
  // 与 server.js 同一信封测度（页帽语义：整页序列化字节；占位=text.length
  // 已证明上界——sol 验收修正：9999 非证明上界）。
  const measure = (seat, candidate) => Buffer.byteLength(JSON.stringify({
    view: "seatPage", consultId: result.consultId, seat: seat.agentId, runId: seat.runId,
    runState: seat.runState, formatState: seat.formatState, budgetExpired: seat.budgetExpired,
    textFinal: true, page: body.length, totalPages: body.length, totalChars: body.length,
    textSha256: "a".repeat(64), pageText: candidate,
  }), "utf8");
  return { result, body, measure };
}

test("MRC-F1: 合同边界（120 字题名×真实 label×5 席×32 字 id×10 问）回执 ≤8KiB；laneRules 只带条数+指针", () => {
  const { result, body, measure } = boundaryFixture156({ laneRules: LANE_RULES_156_CURRENT });
  const receipt = projectConsultReceipt(result, { pageMeasure: measure });
  const serialized = Buffer.byteLength(JSON.stringify(receipt), "utf8");
  assert.ok(serialized <= CONSULT_RECEIPT_CAP_BYTES,
    `合同边界回执 ≤${CONSULT_RECEIPT_CAP_BYTES}B（实测 ${serialized}B）`);
  assert.deepEqual(receipt.laneRules, LANE_RULES_156_CURRENT, "laneRules 原样（条数 + 指针 + 此刻）");
  assert.equal("rules" in receipt.laneRules, false, "208 批：回执不再复制规则全文");
  assert.deepEqual(Object.keys(receipt.laneRules).sort(), ["now", "ruleCount", "rulesHint"],
    "laneRules 恰三键（无 rules 数组）");
  assert.equal(receipt.label, result.label, "label 经真实构造进回执");
  assert.ok(receipt.label.length <= 80, `label ≤80（实测 ${receipt.label.length}）`);
  assert.ok(receipt.label.endsWith("…"), "120 字题名被截断（省略号收尾）");
  assert.ok(!JSON.stringify(receipt).includes("正文不应进回执"), "正文不进回执（body-size 无关）");
  assert.ok(!JSON.stringify(receipt).includes("视角全文不进回执"), "视角全文不进回执（病态长也被剥离）");
  assert.ok(!("record" in receipt), "组记录副本不进回执（recordPath 指针承载）");
  for (const seat of receipt.seats) {
    assert.equal(seat.chars, body.length);
    assert.ok(seat.pages >= 1, "100KB 正文页数如实（仅计数进回执）");
    assert.equal(seat.textFinal, true);
    assert.ok(!("backend" in seat) && !("provider" in seat), "backend/provider 去重（bricks 已携带）");
  }
});

test("MRC-F1b: 配置上限全量（8 条规则计 + 16 行高峰）→ 帽内：只把此刻快照换成具名容量降级，条数+指针保留", () => {
  const { result, measure } = boundaryFixture156({ laneRules: LANE_RULES_156_CONFIG_MAX, withNextStep: true });
  const receipt = projectConsultReceipt(result, { pageMeasure: measure });
  const serialized = Buffer.byteLength(JSON.stringify(receipt), "utf8");
  assert.ok(serialized <= CONSULT_RECEIPT_CAP_BYTES, `配置上限全量回执 ≤${CONSULT_RECEIPT_CAP_BYTES}B（实测 ${serialized}B）`);
  assert.deepEqual(receipt.laneRules, {
    ruleCount: LANE_RULES_156_CONFIG_MAX.ruleCount,
    rulesHint: RULES_HINT,
    rulesReason: RULES_RECEIPT_CAPACITY_REASON,
    now: null,
  }, "放不下时只略去体积大的此刻快照（条数 + 指针保留，帽不抬、名单不截断）");
  assert.equal("rules" in receipt.laneRules, false, "不复制规则全文");
  assert.equal(typeof receipt.nextStep, "string", "未终态席位仍带 nextStep");
});

// 159 批：Owner 规则按总字数预算把关（单条上限=总预算 1000）；208 批起回执只带
// 规则条数 + 指针——规则体量再大也不进回执，帽与规则无关。
test("MRC-F1c: 规则条数压上限（OWNER_RULES_CAP 条）→ 回执 ≤8KiB；laneRules 仍是条数+指针", () => {
  const { result, measure } = boundaryFixture156({ laneRules: LANE_RULES_159_TOTAL_BUDGET, withNextStep: true });
  assert.equal(LANE_RULES_159_TOTAL_BUDGET.ruleCount, OWNER_RULES_CAP, "夹具条数=Owner 规则条数上限");
  const receipt = projectConsultReceipt(result, { pageMeasure: measure });
  const serialized = Buffer.byteLength(JSON.stringify(receipt), "utf8");
  assert.ok(serialized <= CONSULT_RECEIPT_CAP_BYTES, `条数压线回执 ≤${CONSULT_RECEIPT_CAP_BYTES}B（实测 ${serialized}B）`);
  assert.deepEqual(receipt.laneRules, LANE_RULES_159_TOTAL_BUDGET, "条数 + 指针原样");
  assert.equal("rules" in receipt.laneRules, false, "规则原文不进回执");
  assert.equal(typeof receipt.nextStep, "string", "未终态席位仍带 nextStep");
});

test("MRC-F3: 现有真实规模（6 条规则 + 2 行高峰 + 2 席 + 7 问）只带条数 + 指针", () => {
  const ids = [seatId156(0), seatId156(1)];
  const questions = Array.from({ length: 7 }, (_, i) => ({ q: i + 1, heading: heading70(i) }));
  const body = "正文不应进回执。".repeat(100);
  const result = {
    consultId: "consult_20260101000000000aaaaaa",
    recordPath: "x".repeat(80),
    label: buildConsultLabel({ seats: ids, brief: `# ${TITLE_156_120}\n\n正文`, fallbackId: "c" }),
    laneRules: LANE_RULES_156_REAL,
    questions,
    brief: { path: null, sha256: "a".repeat(64) },
    budgetMs: 600000,
    elapsedMs: 123456,
    seats: ids.map((agentId, i) => ({
      agentId,
      runId: "run_20260101000000000aaaaaa",
      runState: i === 0 ? "running" : "completed",
      formatState: "structured",
      budgetExpired: false,
      finalText: body,
      attribution: { ordered: [], unclassified: "", preamble: "" },
    })),
    fieldDiff: [],
    fieldValues: {},
    bricks: {
      runtimeFacts: ids.map((agentId) => ({ agentId, backend: "claude-code", provider: null })),
      authorInSeats: null,
      reviewedAgentId: null,
      sessionIndependence: "未提供",
    },
  };
  const measure = (seat, candidate) => Buffer.byteLength(JSON.stringify({
    view: "seatPage", consultId: result.consultId, seat: seat.agentId, runId: seat.runId,
    runState: seat.runState, formatState: seat.formatState, budgetExpired: seat.budgetExpired,
    textFinal: true, page: 1, totalPages: 1, totalChars: body.length,
    textSha256: "a".repeat(64), pageText: candidate,
  }), "utf8");
  const receipt = projectConsultReceipt(result, { pageMeasure: measure });
  const serialized = Buffer.byteLength(JSON.stringify(receipt), "utf8");
  assert.ok(serialized <= CONSULT_RECEIPT_CAP_BYTES, `真实规模回执 ≤${CONSULT_RECEIPT_CAP_BYTES}B（实测 ${serialized}B）`);
  assert.deepEqual(receipt.laneRules, LANE_RULES_156_REAL, "回执只带条数 + 指针（不复制规则原文）");
  assert.equal(typeof receipt.nextStep, "string", "未终态席位 → nextStep 在场");
});

// =====================================================================
// G — pure pager edges (paginateConsultText)
// =====================================================================

test("MRC-G1: pure pager — empty text yields zero pages; envelope-over-cap throws; tiny-cap hard split is code-point safe and lossless", () => {
  const naive = (slack) => (candidate) => Buffer.byteLength(candidate, "utf8") + slack;

  // 空文本 → 零页。
  const empty = paginateConsultText("", { measure: naive(300) });
  assert.deepEqual(empty, { pages: [], totalChars: 0 });

  // 外壳自身超帽 → 如实抛（cap 配置错误，不静默）。
  assert.throws(() => paginateConsultText("x", { capBytes: 10, measure: naive(300) }), /envelope alone exceeds capBytes/);

  // 极小帽（只装得下少量码点）：码点硬切不拆代理对、无损拼回。
  const emojiText = "🚀🚀🚀🚀🚀🚀🚀🚀"; // 8 个 emoji=16 个 UTF-16 码元
  const tiny = paginateConsultText(emojiText, { capBytes: 4 + 300, measure: naive(300) });
  assert.ok(tiny.pages.length === 8, `每页恰一个 emoji（实测 ${tiny.pages.length} 页）`);
  assert.equal(tiny.pages.join(""), emojiText, "硬切无损拼回");
  for (const page of tiny.pages) {
    assert.equal(page, "🚀", "每页是完整代理对，无孤立半对");
  }

  // 行边界优先：短行文本在极小帽下仍按行切。
  const lines = "一行\n两行\n三行\n";
  const byLine = paginateConsultText(lines, { capBytes: 3 * 3 + 300, measure: naive(300) });
  assert.equal(byLine.pages.join(""), lines, "行切无损");
  assert.ok(byLine.pages.slice(0, -1).every((p) => p.endsWith("\n")), "非末页行边界收尾");

  // sol 验收反例（逐位前缀测度非单调）：JSON.stringify 把落单高位代理转义成
  // 6 字节 ud-XXX 形式，比完整代理对（4 字节 UTF-8）更大——逐位二分在三个
  // rocket、cap=6 时误判"装不下"。码点边界搜索修复后：每页恰一个完整 emoji。
  const jsonMeasure = (candidate) => Buffer.byteLength(JSON.stringify(candidate), "utf8");
  const threeRocket = "🚀🚀🚀";
  const fixed = paginateConsultText(threeRocket, { capBytes: 6, measure: jsonMeasure });
  assert.equal(fixed.pages.length, 3, "cap=6 时每页恰一个完整 emoji（非单调反例修复）");
  assert.equal(fixed.pages.join(""), threeRocket, "修复后仍无损");
});

// ===== 读取模式：不退回进程当前目录；找不到记录与渲染失败分开报；违规席位的回执能读 =====

test("MRC-W4: read mode with no workspace authority and no injected records directory refuses instead of reading the process directory", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-mrc-w4-"));
  try {
    makeGitRepo(dir);
    const registryPath = makeRegistry(dir);
    const { server, client, dispatchCalls } = await buildConsultClient({
      dir, registryPath, runDir: join(dir, "runs"), noWorkspace: true,
    });
    try {
      const { res, threw } = await callConsult(client, { consultId: "consult_20261002120000000abc123" });
      assert.equal(threw, false);
      assert.equal(res.isError, true);
      assert.ok(errText(res).startsWith("workspace not bound:"), errText(res));
      assert.equal(dispatchCalls.length, 0);
    } finally {
      await client.close();
      await server.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("MRC-W5: a seat that wrote a file (readOnlyViolation) still yields a readable receipt; a record that cannot be rendered is reported as found-but-unrenderable", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-mrc-w5-"));
  try {
    makeGitRepo(dir);
    const registryPath = makeRegistry(dir);
    const runDir = join(dir, "runs");
    const consultsDir = join(dir, ".wao", "runs", "consults");
    mkdirSync(consultsDir, { recursive: true });
    const events = makeTranscript("run_consult_stub_seat_a", { finalText: "Q1: 可行\n" });
    // 0055 判定权威=只读观察投影：工作树内的真实写入形状（run.event/file_written）。
    events.push({ type: "run.event", kind: "file_written", path: "C:\\fake\\wt\\x.txt", runId: "run_consult_stub_seat_a", seq: 99 });
    writeTranscript(runDir, "run_consult_stub_seat_a", events);
    const violationId = "consult_20261002120000000violat";
    writeFileSync(join(consultsDir, `${violationId}.json`), JSON.stringify({
      consultId: violationId,
      createdAt: "2026-10-02T12:00:00.000Z",
      brief: { path: null, sha256: sha256(BRIEF) },
      budgetMs: 180000,
      elapsedMs: 5,
      questions: [{ q: 1, heading: "Q1 方案可行吗" }],
      seats: [{ agentId: "seat_a", runId: "run_consult_stub_seat_a", runState: "completed", formatState: "partial", backend: null, provider: null }],
      fieldDiff: [],
    }), "utf8");
    const brokenId = "consult_20261002120000000broken";
    writeFileSync(join(consultsDir, `${brokenId}.json`), JSON.stringify({ consultId: brokenId, seats: 5 }), "utf8");
    const { server, client } = await buildConsultClient({ dir, registryPath, runDir, consultsDir });
    try {
      const ok = await callConsult(client, { consultId: violationId });
      assert.equal(ok.threw, false);
      assert.notEqual(ok.res.isError, true, `带违规席位的记录应当读得出来（实测：${errText(ok.res)}）`);
      assert.deepEqual(ok.res.structuredContent.seats[0].readOnlyViolation, { verdict: "FAIL", fileWrittenCount: 1 });
      const broken = await callConsult(client, { consultId: brokenId });
      assert.equal(broken.res.isError, true);
      assert.ok(errText(broken.res).startsWith("run_consult read failed: the consult record was found, but rendering it failed"), errText(broken.res));
      const missing = await callConsult(client, { consultId: "consult_20990101000000000nonexist" });
      assert.ok(errText(missing.res).startsWith("run_consult read failed: no readable consult record"), errText(missing.res));
    } finally {
      await client.close();
      await server.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// 第 136 批续修（两席复现）：98–128 字符的 consultId（入参 schema 允许到 128）让
// run_consult 读到记录却渲染失败（"found, but rendering it failed"）。CLI 半句只在
// 整句不超 480 时才加——放不下就不加，回执照常返回。
test("MRC-W8: 128 字符 consultId（入参 schema 上限）的记录照样读得出——nextStep ≤ 480，放不下的 CLI 半句不加", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-mrc-w7-"));
  try {
    makeGitRepo(dir);
    const registryPath = makeRegistry(dir);
    const runDir = join(dir, "runs");
    const consultsDir = join(dir, ".wao", "runs", "consults");
    mkdirSync(consultsDir, { recursive: true });
    writeTranscript(runDir, "run_consult_stub_seat_a", makeTranscript("run_consult_stub_seat_a", { state: "running", finalText: "Q1: 仍在核对。\n" }));
    const longId = "consult_" + "d".repeat(120);
    assert.equal(longId.length, 128);
    writeFileSync(join(consultsDir, `${longId}.json`), JSON.stringify({
      consultId: longId,
      createdAt: "2026-10-02T12:00:00.000Z",
      brief: { path: null, sha256: sha256(BRIEF) },
      budgetMs: 180000,
      elapsedMs: 5,
      questions: [{ q: 1, heading: "Q1 方案可行吗" }],
      seats: [{ agentId: "seat_a", runId: "run_consult_stub_seat_a", runState: "running", formatState: "partial", backend: null, provider: null }],
      fieldDiff: [],
    }), "utf8");
    const { server, client } = await buildConsultClient({ dir, registryPath, runDir, consultsDir });
    try {
      const read = await callConsult(client, { consultId: longId });
      assert.equal(read.threw, false);
      assert.notEqual(read.res.isError, true, `记录读得到就必须渲染得出（实测：${errText(read.res)}）`);
      const receipt = read.res.structuredContent;
      assert.equal(receipt.consultId, longId);
      assert.equal(typeof receipt.nextStep, "string", "有未终态席位 → 带 nextStep");
      assert.ok(receipt.nextStep.length <= 480, `整句 ${receipt.nextStep.length} ≤ 480`);
      assert.match(receipt.nextStep, /^1 of 1 seats are not terminal yet\. Before ending the turn, keep a wait attached: call run_await_result repeatedly with its default waitMs/);
      assert.match(receipt.nextStep, /re-read this consult with run_consult and its consultId\.$/);
      assert.ok(!receipt.nextStep.includes("wao consult wait"), "整句放不下——不加 CLI 半句");
      assert.ok(!receipt.nextStep.includes("run_consult_stub_seat_a"), "不落席位 id");
    } finally {
      await client.close();
      await server.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("MRC-W6: dispatch attempts that produced no run do not count as dispatched seats", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-mrc-w6-"));
  try {
    makeGitRepo(dir);
    const registryPath = makeRegistry(dir);
    const runDir = join(dir, "runs");
    const consultsDir = join(dir, ".wao", "runs", "consults");
    const { server, client, dispatchCalls } = await buildConsultClient({
      dir, registryPath, runDir, consultsDir, failSeat: "seat_a",
      runConsultFn: async (input) => {
        try { await input.dispatchFn({ agentId: "seat_a", prompt: "x" }); } catch { /* the seat never got a run */ }
        throw new Error("stub: record write failed");
      },
    });
    try {
      const { res } = await callConsult(client, { brief: BRIEF, seats: ["seat_a"], waitMs: 0, expectedWorkspaceRoot: dir });
      assert.equal(res.isError, true);
      assert.equal(dispatchCalls.length, 1, "派发通道被调用过一次");
      assert.equal(errText(res), "run_consult failed before any seat was dispatched", "但没有任何席位真正派出");
    } finally {
      await client.close();
      await server.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// 决定 0096：回执在有未终态席位（有 runId、非终态、非 missing）时带 nextStep。
// ═══════════════════════════════════════════════════════════════════════════

const RECEIPT_BASE_KEYS = [
  "bricks", "brief", "budgetMs", "consultId", "elapsedMs", "fieldDiff", "fieldValues",
  "questions", "recordPath", "seats", "view",
];
const RECEIPT_RUNNING_KEYS = [...RECEIPT_BASE_KEYS, "nextStep"].sort();

function receiptSeat(agentId, { runId, runState, finalText = "" }) {
  return {
    agentId,
    runId,
    runState,
    formatState: "structured",
    budgetExpired: false,
    attribution: { ordered: [], unclassified: "", preamble: "" },
    finalText,
  };
}

function receiptFixture(seats) {
  return {
    consultId: "consult_20261030071437756abc123",
    recordPath: "C:/tmp/consults/consult_20261030071437756abc123.json",
    questions: [{ q: 1, heading: "## Q1 方案可行吗" }],
    brief: { path: null, sha256: "a".repeat(64) },
    budgetMs: 600000,
    elapsedMs: 1000,
    seats,
    fieldDiff: [],
    fieldValues: {},
    bricks: { runtimeFacts: [], authorInSeats: null, reviewedAgentId: null, sessionIndependence: "未提供" },
  };
}

test("MRC-A2: 投影——只有未终态席位（有 runId、非 missing）才带 nextStep；键集钉住", () => {
  const measure = (seat, candidate) => Buffer.byteLength(candidate, "utf8") + 400;

  // 全终态 → 不带。
  const allTerminal = projectConsultReceipt(receiptFixture([
    receiptSeat("seat_a", { runId: "run_a", runState: "completed" }),
    receiptSeat("seat_b", { runId: "run_b", runState: "failed" }),
  ]), { pageMeasure: measure });
  assert.deepEqual(Object.keys(allTerminal).sort(), RECEIPT_BASE_KEYS);
  assert.equal("nextStep" in allTerminal, false, "全部终态不带 nextStep");

  // missing 与无 runId（派发未成立）都不算。
  const noneRunning = projectConsultReceipt(receiptFixture([
    receiptSeat("seat_a", { runId: "run_a", runState: "completed" }),
    receiptSeat("seat_b", { runId: "run_b", runState: "missing" }),
    receiptSeat("seat_c", { runId: null, runState: "dispatch_failed" }),
  ]), { pageMeasure: measure });
  assert.equal("nextStep" in noneRunning, false, "missing 与无 runId 席位不算在跑");

  // 一个非终态席 → 带 MCP 面 nextStep（不落席位 id；第 136 批起末尾的 CLI 半句
  // 带这场会审的 consultId）。
  const running = projectConsultReceipt(receiptFixture([
    receiptSeat("seat_a", { runId: "run_a", runState: "running" }),
    receiptSeat("seat_b", { runId: "run_b", runState: "completed" }),
  ]), { pageMeasure: measure });
  assert.deepEqual(Object.keys(running).sort(), RECEIPT_RUNNING_KEYS);
  assert.equal(running.nextStep,
    "1 of 2 seats are not terminal yet. Before ending the turn, keep a wait attached: call run_await_result repeatedly with its default waitMs on each such seat's runId (seats[].runId) until it is terminal, then re-read this consult with run_consult and its consultId. If your host has a background shell, you can instead run wao consult wait consult_20261030071437756abc123 --until-settled there; one command waits for all seats.");
  // 批 119：模板点名 run_await_result——具体席位 id 的检查用词边界（run_a 不再
  // 是子串误报：run_await_result 里 run_a 后面是 w，\b 不成立）。
  assert.ok(!/\brun_a\b/.test(running.nextStep), "不落席位 id");
  assert.equal(running.nextStep.split(running.consultId).length - 1, 1, "consultId 只出现在那条 CLI 命令里");
  assert.ok(running.nextStep.length <= 480);
});

test("MRC-A3: create 与 read 两条路径都带 nextStep；席位到终态后读回不再带", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-mrc-a3-"));
  try {
    makeGitRepo(dir);
    const registryPath = makeRegistry(dir);
    const runDir = join(dir, "runs");
    const consultsDir = join(dir, ".wao", "runs", "consults");
    writeTranscript(runDir, "run_consult_stub_seat_a", makeTranscript("run_consult_stub_seat_a", { state: "running", finalText: "Q1: 仍在核对。\n" }));
    writeTranscript(runDir, "run_consult_stub_seat_b", makeTranscript("run_consult_stub_seat_b", { state: "completed", finalText: "Q1: 可行。\n" }));
    const { server, client } = await buildConsultClient({ dir, registryPath, runDir, consultsDir });
    try {
      const created = await callConsult(client, {
        brief: BRIEF, seats: ["seat_a", "seat_b"], expectedWorkspaceRoot: dir, waitMs: 0,
      });
      assert.equal(created.threw, false);
      assert.notEqual(created.res.isError, true, errText(created.res));
      const createdReceipt = created.res.structuredContent;
      assert.match(createdReceipt.nextStep, /^1 of 2 seats are not terminal yet\./);
      assert.ok(!createdReceipt.nextStep.includes("run_consult_stub_seat_a"), "create 回执不带具体 runId");
      // 第 136 批：末尾的 CLI 半句带这场会审的 consultId（MCP 写法在前）。
      assert.match(createdReceipt.nextStep, new RegExp(
        `run_consult and its consultId\\. If your host has a background shell, you can instead run wao consult wait ${createdReceipt.consultId} --until-settled there; one command waits for all seats\\.$`));

      const readBack = await callConsult(client, { consultId: createdReceipt.consultId, expectedWorkspaceRoot: dir });
      assert.equal(readBack.threw, false);
      assert.notEqual(readBack.res.isError, true, errText(readBack.res));
      const readReceipt = readBack.res.structuredContent;
      assert.equal(readReceipt.view, "receipt");
      assert.equal(readReceipt.nextStep, createdReceipt.nextStep, "read 路径与 create 同一投影");

      // 席位到终态后读回：不再带 nextStep。
      writeTranscript(runDir, "run_consult_stub_seat_a", makeTranscript("run_consult_stub_seat_a", { state: "completed", finalText: "Q1: 已完成。\n" }));
      const settled = await callConsult(client, { consultId: createdReceipt.consultId, expectedWorkspaceRoot: dir });
      assert.equal(settled.threw, false);
      assert.equal(settled.res.structuredContent.nextStep, undefined);
      assert.ok(!("nextStep" in settled.res.structuredContent), "全部终态不带该字段");
    } finally {
      await client.close();
      await server.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("MRC-F2: 合同边界 + 未终态席位（nextStep）回执仍 ≤8KiB；laneRules 保留指针与此刻", () => {
  const { result, measure } = boundaryFixture156({ laneRules: LANE_RULES_156_CURRENT, withNextStep: true });
  const receipt = projectConsultReceipt(result, { pageMeasure: measure });
  assert.equal(typeof receipt.nextStep, "string", "有未终态席位 → 带 nextStep");
  assert.equal(typeof receipt.label, "string", "label 在回执里（真实构造）");
  assert.deepEqual(receipt.laneRules, LANE_RULES_156_CURRENT, "laneRules 原样（条数 + 指针 + 此刻）");
  assert.equal("rules" in receipt.laneRules, false, "208 批：不复制规则全文");
  const serialized = Buffer.byteLength(JSON.stringify(receipt), "utf8");
  assert.ok(serialized <= CONSULT_RECEIPT_CAP_BYTES,
    `合同边界 + nextStep 回执 ≤${CONSULT_RECEIPT_CAP_BYTES}B（实测 ${serialized}B）；帽不得抬`);
  assert.ok(!JSON.stringify(receipt).includes("正文不应进回执"), "正文仍不进回执");
});

// =====================================================================
// 156 修正一 — label 脱敏链、laneRules 出口预校验、越界/坏记录的降级
// =====================================================================

test("156 修正一: run_consult 的 label（创建回执/组记录/读取回放）走 Owner 看板同一条脱敏链；laneRules 越界值只本字段降级", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-mrc-redact-"));
  const prev = process.env.WAO_TEST_API_KEY;
  const secret = "plain-secret-15";
  process.env.WAO_TEST_API_KEY = secret;
  try {
    makeGitRepo(dir);
    const registryPath = makeRegistry(dir);
    const runDir = join(dir, "runs");
    const consultsDir = join(dir, ".wao", "runs", "consults");
    const brief = `# 修 ${secret} 的部署\n\n## Q1 方案可行吗\n`;
    const expectedTitle = deriveOwnerTitle(brief, createSecretRedactor(process.env).redactString);
    assert.ok(expectedTitle.includes("[REDACTED:WAO_TEST_API_KEY]"), "前提：看板遮住原值");
    const { server, client } = await buildConsultClient({ dir, registryPath, runDir, consultsDir });
    try {
      const created = await callConsult(client, {
        brief, seats: ["seat_a", "seat_b"], expectedWorkspaceRoot: dir, waitMs: 0,
      });
      assert.equal(created.threw, false);
      assert.notEqual(created.res.isError, true, errText(created.res));
      const receipt = created.res.structuredContent;
      const expectedLabel = buildConsultLabel({
        seats: ["seat_a", "seat_b"], brief, fallbackId: receipt.consultId,
        redactString: createSecretRedactor(process.env).redactString,
      });
      assert.equal(receipt.label, expectedLabel, "创建回执的 label 与看板逐字相同");
      assert.equal(receipt.label, `[seat_a+seat_b] ${expectedTitle}`);
      assert.ok(!receipt.label.includes(secret), "秘密原值不进 label");
      assert.ok(!created.res.content[0].text.includes(secret), "整份回执不出现秘密原值");
      // 组记录持久的是同一份 label。
      const record = JSON.parse(readFileSync(join(consultsDir, `${receipt.consultId}.json`), "utf8"));
      assert.equal(record.label, expectedLabel, "会审组记录里的 label 同一条脱敏链");
      // 读取模式回放同一份（不重算、不二次加工）。
      const read = await callConsult(client, { consultId: receipt.consultId, expectedWorkspaceRoot: dir });
      assert.equal(read.threw, false);
      assert.notEqual(read.res.isError, true, errText(read.res));
      assert.equal(read.res.structuredContent.label, expectedLabel, "读取模式回放同一份 label");
    } finally {
      await client.close();
      await server.close();
    }
  } finally {
    if (prev === undefined) delete process.env.WAO_TEST_API_KEY;
    else process.env.WAO_TEST_API_KEY = prev;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("156 修正一: run_consult 创建回执的 laneRules 注入越界值 → 会审照常，只该字段换成共享降级形", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-mrc-over-"));
  try {
    makeGitRepo(dir);
    const registryPath = makeRegistry(dir);
    const runDir = join(dir, "runs");
    const consultsDir = join(dir, ".wao", "runs", "consults");
    const NOW = { beijing: "周四 15:00", holidaysRecognized: false };
    const PEAK = { state: "off_peak", until: "2026-11-26T18:00:00+08:00", untilLocal: "18:00" };
    const OVER_BOUND = [
      ["车道 id 65 字", { ruleCount: 1, rulesHint: RULES_HINT, now: { ...NOW, peaks: [{ lane: "x".repeat(65), peakNow: PEAK }] } }],
      ["规则条数超限", { ruleCount: 9, rulesHint: RULES_HINT, now: { ...NOW, peaks: [] } }],
      ["peakNow: null", { ruleCount: 1, rulesHint: RULES_HINT, now: { ...NOW, peaks: [{ lane: "x", peakNow: null }] } }],
    ];
    for (const [label, laneRules] of OVER_BOUND) {
      const fake = async () => ({
        consultId: "consult_20260101000000000overbd",
        recordPath: join(consultsDir, "consult_20260101000000000overbd.json"),
        // 越界 label（200 字）与越界 laneRules 同时注入：两者都只降级/缺省。
        label: "长".repeat(200),
        laneRules,
        questions: [{ q: 1, heading: "Q1 可行吗" }],
        brief: { path: null, sha256: "a".repeat(64) },
        budgetMs: 0,
        elapsedMs: 0,
        seats: [{
          agentId: "seat_a", runId: "run_x", runState: "completed", formatState: "structured",
          budgetExpired: false, finalText: "", attribution: { ordered: [], unclassified: "", preamble: "" },
        }],
        fieldDiff: [],
        fieldValues: {},
        bricks: {
          runtimeFacts: [{ agentId: "seat_a", backend: "claude-code", provider: null }],
          authorInSeats: null, reviewedAgentId: null, sessionIndependence: "未提供",
        },
      });
      const { server, client } = await buildConsultClient({ dir, registryPath, runDir, consultsDir, runConsultFn: fake });
      try {
        const { res, threw } = await callConsult(client, {
          brief: "任务书\n\nQ1: 可行吗", seats: ["seat_a"], expectedWorkspaceRoot: dir, waitMs: 0,
        });
        assert.equal(threw, false);
        assert.notEqual(res.isError, true, `${label}: 会审照常（不是 run_consult failed）`);
        assert.equal(res.structuredContent.consultId, "consult_20260101000000000overbd", `${label}: consultId 在回执里`);
        assert.equal("label" in res.structuredContent, false, `${label}: 越界 label 按缺省`);
        assert.deepEqual(res.structuredContent.laneRules,
          { ruleCount: null, rulesReason: RULES_UNAVAILABLE_REASON, now: null },
          `${label}: 只有 laneRules 换成共享降级形`);
      } finally {
        await client.close();
        await server.close();
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("156 修正一: 读取模式回放被改坏的记录 label（超长/非字符串）→ 回执照常，label 缺省", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-mrc-badlabel-"));
  try {
    makeGitRepo(dir);
    const registryPath = makeRegistry(dir);
    const runDir = join(dir, "runs");
    const consultsDir = join(dir, ".wao", "runs", "consults");
    mkdirSync(consultsDir, { recursive: true });
    const cases = [
      ["超长 label", "长".repeat(200)],
      ["非字符串 label", 12345],
    ];
    const { server, client } = await buildConsultClient({ dir, registryPath, runDir, consultsDir });
    try {
      for (const [label, badValue] of cases) {
        const consultId = `consult_2026100212000000${label === "超长 label" ? "badla1" : "badla2"}`;
        writeFileSync(join(consultsDir, `${consultId}.json`), JSON.stringify({
          consultId,
          createdAt: "2026-10-02T12:00:00.000Z",
          label: badValue,
          brief: { path: null, sha256: sha256(BRIEF) },
          budgetMs: 180000,
          elapsedMs: 5,
          questions: [{ q: 1, heading: "Q1 方案可行吗" }],
          seats: [{ agentId: "seat_a", runId: null, runState: "dispatch_failed", formatState: "empty", backend: null, provider: null }],
          fieldDiff: [],
        }), "utf8");
        const read = await callConsult(client, { consultId, expectedWorkspaceRoot: dir });
        assert.equal(read.threw, false);
        assert.notEqual(read.res.isError, true, `${label}: 记录读得到就必须渲染得出（实测：${errText(read.res)}）`);
        assert.equal(read.res.structuredContent.consultId, consultId, `${label}: consultId 在`);
        assert.equal("label" in read.res.structuredContent, false, `${label}: 改坏的 label 按缺省（不回放）`);
      }
    } finally {
      await client.close();
      await server.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// b158a 修复二：run_consult 入口席位检查 / 认证门 / 服务用同一份车道表（停用也传）
// ═══════════════════════════════════════════════════════════════════════════

test("b158a 修复二 run_consult：外来注册表用车道别名——入口与服务判出同一结果（同一份表交给服务）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-mrc-fix2-alias-"));
  try {
    makeGitRepo(dir);
    const registryPath = join(dir, "agents.json");
    writeFileSync(registryPath, JSON.stringify({ laneOverrides: { lane_x: { cwd: dir } } }), "utf8");
    const aliasDoc = {
      ok: true, path: "<fixture>", sha256: "c".repeat(64), issues: [], rolesHint: [],
      lanes: [{ id: "lane_x", backend: "claude-code", model: { id: "m" }, reasoning: { effort: "high" }, aliases: { "alias-seat": { role: "coder" } } }],
    };
    let captured = null;
    let loads = 0;
    const runDir = join(dir, "runs");
    const consultsDir = join(dir, "consults");
    const { server, client } = await buildConsultClient({
      dir, registryPath, runDir, consultsDir,
      serverOptions: { loadLanesConfigFn: () => { loads += 1; return aliasDoc; } },
      runConsultFn: async (input) => { captured = input; throw new Error("stub after capture"); },
    });
    try {
      const { res } = await callConsult(client, { brief: BRIEF, seats: ["alias-seat"], waitMs: 0, expectedWorkspaceRoot: dir });
      assert.ok(captured, `入口席位检查用同一份表（旧实现空表 → 别名席位被拒、服务不被调用；实际：${errText(res)}）`);
      assert.equal(loads, 1, "一次请求恰读一次车道表");
      assert.equal(captured.registryAttempt?.registry?.lanesDoc, aliasDoc, "第 266 批：入口合成的句柄携带本次请求的车道表（服务不再读盘）");
      assert.equal(captured.registryAttempt?.registry?.laneById?.("lane_x")?.id, "lane_x", "服务收到的是完整合成的句柄（车道视图同一入口）");
    } finally { await client.close(); await server.close(); }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("b158a 修复二 run_consult：合并启用时入口/认证门/服务同一份表（同一个注册表句柄里的车道表对象）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-mrc-fix2-merged-"));
  try {
    makeGitRepo(dir);
    const registryPath = join(dir, "agents.json");
    // 私有条目去四轴：合并后才可解析。
    writeFileSync(registryPath, JSON.stringify({ laneOverrides: { lane_x: { cwd: dir } } }), "utf8");
    const aliasDoc = {
      ok: true, path: "<fixture>", sha256: "d".repeat(64), issues: [], rolesHint: [],
      lanes: [{ id: "lane_x", backend: "claude-code", model: { id: "m" }, reasoning: { effort: "high" }, aliases: { "alias-seat": { role: "coder" } } }],
    };
    let captured = null;
    let loads = 0;
    const runDir = join(dir, "runs");
    const consultsDir = join(dir, "consults");
    const { server, client } = await buildConsultClient({
      dir, registryPath, runDir, consultsDir,
      serverOptions: {
        loadLanesConfigFn: () => { loads += 1; return aliasDoc; },
      },
      runConsultFn: async (input) => { captured = input; throw new Error("stub after capture"); },
    });
    try {
      const { res } = await callConsult(client, { brief: BRIEF, seats: ["alias-seat"], waitMs: 0, expectedWorkspaceRoot: dir });
      assert.ok(captured, `合并启用时席位检查放行（实际：${errText(res)}）`);
      assert.equal(loads, 1, "一次请求恰读一次车道表");
      assert.equal(captured.registryAttempt?.registry?.lanesDoc, aliasDoc, "服务拿到本次请求的同一个句柄（合并启用）");
      assert.equal(captured.registryAttempt?.registry?.laneById?.("lane_x")?.enabled, true, "入口句柄里该车道已启用（合并生效）");
    } finally { await client.close(); await server.close(); }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// 第 163 批（TD-371）：MCP 面的 fresh 参数与谱系回执字段
//   - 创建模式把 fresh 与 expectedWorkspaceRoot（会审目标根）原样交给 service；
//   - 创建回执带本轮冻结的 targetSha，每席带 resumeOff（首轮原因闭集成员）与
//     providerSessionRelation=fresh（没有续接）；
//   - 读取模式经记录回放 resumedFrom / providerSessionRelation（续接事实）；
//   - 省略 fresh 时入参不多一个键（旧调用字节兼容）。
// ============================================================================

test("第 163 批 MRC-L1: create 模式透传 fresh（省略时不多键）与 expectedWorkspaceRoot 目标根", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-mrc-l1-"));
  try {
    makeGitRepo(dir);
    const registryPath = makeRegistry(dir);
    const runDir = join(dir, "runs");
    const consultsDir = join(dir, ".wao", "runs", "consults");
    // 省略 fresh：service 收到的输入没有 fresh 键（旧调用不变）。
    let captured = null;
    const base = await buildConsultClient({
      dir, registryPath, runDir, consultsDir,
      runConsultFn: async (input) => { captured = input; throw new Error("stub after capture"); },
    });
    try {
      await callConsult(base.client, { brief: BRIEF, seats: ["seat_a"], waitMs: 0, expectedWorkspaceRoot: dir });
      assert.ok(captured, "service 被调用");
      assert.equal(Object.hasOwn(captured, "fresh"), false, "省略 fresh = 入参不多键");
      assert.equal(String(captured.workspaceRoot).replace(/\\/g, "/"), String(dir).replace(/\\/g, "/"),
        "expectedWorkspaceRoot 作为会审目标根交给 service");
      // 入口证明一次：根与此刻 HEAD 原样交给 service（service 不再证明第二遍）。
      assert.equal(String(captured.provenWorkspace.root).replace(/\\/g, "/"), String(dir).replace(/\\/g, "/"));
      assert.match(captured.provenWorkspace.gitHead, /^[0-9a-f]{40}([0-9a-f]{24})?$/);
    } finally {
      await base.client.close();
      await base.server.close();
    }
    // 显式 fresh:true：原样透传。
    const fresh = await buildConsultClient({
      dir, registryPath, runDir, consultsDir,
      runConsultFn: async (input) => { captured = input; throw new Error("stub after capture"); },
    });
    try {
      await callConsult(fresh.client, {
        brief: BRIEF, seats: ["seat_a"], waitMs: 0, expectedWorkspaceRoot: dir, fresh: true,
      });
      assert.equal(captured.fresh, true, "fresh:true → service.fresh");
    } finally {
      await fresh.client.close();
      await fresh.server.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("第 163 批 MRC-L2: 创建回执带 targetSha + 每席 resumeOff；读取模式用同一个投影从转录重算 resumedFrom（后端确认才有），不回放手写事实", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-mrc-l2-"));
  try {
    makeGitRepo(dir);
    const registryPath = makeRegistry(dir);
    const runDir = join(dir, "runs");
    const consultsDir = join(dir, ".wao", "runs", "consults");
    const { server, client } = await buildConsultClient({ dir, registryPath, runDir, consultsDir });
    try {
      const created = await callConsult(client, {
        brief: BRIEF, seats: ["seat_a", "seat_b"], waitMs: 0, expectedWorkspaceRoot: dir,
      });
      assert.equal(created.res.isError, undefined, `create 受理失败：${errText(created.res)}`);
      const receipt = created.res.structuredContent;
      assert.match(receipt.targetSha, /^[0-9a-f]{40}([0-9a-f]{24})?$/, "回执写本轮冻结的目标 SHA");
      for (const seat of receipt.seats) {
        // 以启动事实为准：waitMs:0 的创建回执里席位刚派发，转录里还没有 provider 会话 → unknown
        // （意图是新开，事实还没落盘；落盘后重读才是 fresh）。
        assert.equal(seat.providerSessionRelation, "unknown", "首轮刚派发：启动事实还没落盘");
        assert.deepEqual(seat.resumeOff, { reason: "no_parent_round" }, "新开会话带 resumeOff.reason");
        assert.equal(Object.hasOwn(seat, "resumedFrom"), false, "没续接就不写 resumedFrom");
      }
    } finally {
      await client.close();
      await server.close();
    }

    // 读取模式：记录只写"请求过续接（resumeParent）"，确认与否由转录决定——
    // 同一个 provider 会话 → resumedFrom；换了别的会话 → resumeOff（闭集原因）。
    const parent = { runId: "run_parent_round", consultId: "consult_20261129160000000parent", round: 1 };
    const sessionEvents = (runId, sessionId) => [
      { type: "session.created", runId, backend: "codex", backendSessionId: sessionId, seq: 1 },
      { type: "run.state_change", to: "completed", runId, seq: 2 },
      { type: "run.stop_verified", runId, outcome: "verified", seq: 3 },
    ];
    writeTranscript(runDir, parent.runId, sessionEvents(parent.runId, "native-shared"));
    writeTranscript(runDir, "run_resume_confirmed", sessionEvents("run_resume_confirmed", "native-shared"));
    writeTranscript(runDir, "run_resume_switched", sessionEvents("run_resume_switched", "native-other"));
    const consultId = "consult_20261129170000000lineage";
    mkdirSync(consultsDir, { recursive: true });
    const recordSeat = (agentId, runId) => ({
      agentId, runId, runState: "completed", formatState: "structured", route: "resumed", resumeParent: parent,
    });
    writeFileSync(join(consultsDir, `${consultId}.json`), JSON.stringify({
      consultId,
      createdAt: "2026-11-29T17:00:00.000Z",
      round: 2,
      follows: parent.consultId,
      targetSha: "a".repeat(40),
      brief: { path: null, sha256: "b".repeat(64) },
      budgetMs: 0,
      elapsedMs: 1,
      questions: [{ q: 1, heading: "Q1 可行吗" }],
      seats: [recordSeat("seat_a", "run_resume_confirmed"), recordSeat("seat_b", "run_resume_switched")],
      fieldDiff: [],
    }, null, 2), "utf8");
    const read = await buildConsultClient({ dir, registryPath, runDir, consultsDir });
    try {
      const res = await callConsult(read.client, { consultId, expectedWorkspaceRoot: dir });
      assert.equal(res.res.isError, undefined, `读取失败：${errText(res.res)}`);
      const view = res.res.structuredContent;
      assert.equal(view.view, "receipt");
      assert.equal(view.targetSha, "a".repeat(40), "记录里的 targetSha 回放");
      const confirmed = view.seats.find((x) => x.agentId === "seat_a");
      assert.deepEqual(confirmed.resumedFrom, parent, "后端确认接回同一会话 → resumedFrom");
      assert.equal(Object.hasOwn(confirmed, "resumeOff"), false, "二选一");
      assert.equal(confirmed.providerSessionRelation, "resumed_own");
      const switched = view.seats.find((x) => x.agentId === "seat_b");
      assert.equal(Object.hasOwn(switched, "resumedFrom"), false, "会话换了 → 不写 resumedFrom");
      assert.deepEqual(switched.resumeOff, { reason: "resume_unconfirmed" }, "原因取闭集（schema 直接复用同一闭集）");
      assert.equal(switched.providerSessionRelation, "unknown");
    } finally {
      await read.client.close();
      await read.server.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// =====================================================================
// 第 346 批：会审席位路线核对——run_consult 入口钉。
// （席位核对本体在 routeCheck 单测与 routeGateConsult 集成钉；这里钉 wire 面：
//  why 入参穿线、拒派具名文案、route 回执字段。runConsultFn 缝替换核对面，
//  嵌套派发门显式豁免——零真实向下派发。）
// =====================================================================
process.env.WAO_ALLOW_NESTED_DISPATCH = "1";

test("route gate: run_consult threads why to the service; a LaneOffRouteError refusal names the code, the expected seats, and the why escape", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-mrc-route-"));
  try {
    const registryPath = makeRegistry(dir);
    const runDir = join(dir, "runs");
    const consultsDir = join(dir, "consults");
    makeGitRepo(dir);
    mkdirSync(runDir, { recursive: true });
    mkdirSync(consultsDir, { recursive: true });
    const seen = [];
    const before = await buildConsultClient({
      dir, registryPath, runDir, consultsDir,
      runConsultFn: async (input) => {
        seen.push(input);
        const err = new Error("stub refusal");
        err.name = "LaneOffRouteError";
        err.reasonCode = "lane_off_route";
        err.purpose = "delivery-review";
        err.expected = ["rev_1", "rev_2"];
        err.seats = ["exp_z 不在 delivery-review 路线的 order/escalate 里"];
        throw err;
      },
    });
    try {
      const { res } = await callConsult(before.client, { brief: BRIEF, seats: ["seat_a"], waitMs: 0, expectedWorkspaceRoot: dir, why: "用户指定" });
      assert.equal(res.isError, true);
      const text = errText(res);
      assert.ok(text.includes("lane_off_route"), "具名码在场");
      assert.ok(text.includes("rev_1"), "路线期望席位在场");
      assert.ok(text.includes("pass why"), "why 出路在场");
      assert.ok(!text.includes("用户指定"), "why 入参原文不回显");
      assert.equal(before.dispatchCalls.length, 0, "拒派零席位");
      assert.equal(seen[0]?.routeWhy, "用户指定", "why 穿线服务（routeWhy）");
      assert.ok(typeof seen[0]?.routeStatePath === "string", "路线状态路径穿线服务");
    } finally {
      await before.client.close();
      await before.server.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("route gate: a service result carrying the route fact projects it onto the receipt (\"ok\" string and fact object)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-mrc-route2-"));
  try {
    const registryPath = makeRegistry(dir);
    const runDir = join(dir, "runs");
    const consultsDir = join(dir, "consults");
    makeGitRepo(dir);
    const makeResult = (routeValue) => ({
      ...receiptFixture([receiptSeat("seat_a", { runId: "run_consult_stub_seat_a", runState: "completed", finalText: "Q1: 采纳" })]),
      laneRules: { ruleCount: 0, rulesHint: "x", now: null },
      ...(routeValue !== undefined ? { route: routeValue } : {}),
    });
    const ok = await buildConsultClient({
      dir, registryPath, runDir, consultsDir,
      runConsultFn: async () => makeResult("ok"),
    });
    try {
      const { res } = await callConsult(ok.client, { brief: BRIEF, seats: ["seat_a"], waitMs: 0, expectedWorkspaceRoot: dir });
      assert.equal(res.isError, undefined);
      const parsed = JSON.parse(res.content.find((b) => b.type === "text").text);
      assert.equal(parsed.route, "ok", "符合路线回执只带 \"ok\"");
    } finally {
      await ok.client.close();
      await ok.server.close();
    }
    const off = await buildConsultClient({
      dir, registryPath, runDir, consultsDir,
      runConsultFn: async () => makeResult({ verdict: "off_route_why", purpose: "delivery-review", expected: ["rev_1"], why: "用户指定" }),
    });
    try {
      const { res } = await callConsult(off.client, { brief: BRIEF, seats: ["seat_a"], waitMs: 0, expectedWorkspaceRoot: dir });
      assert.equal(res.isError, undefined);
      const parsed = JSON.parse(res.content.find((b) => b.type === "text").text);
      assert.deepEqual(parsed.route, { verdict: "off_route_why", purpose: "delivery-review", expected: ["rev_1"], why: "用户指定" });
    } finally {
      await off.client.close();
      await off.server.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("route gate: consult route notes ride the nextStep suffix channel (capped, receipt schema unchanged)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-mrc-route3-"));
  try {
    const registryPath = makeRegistry(dir);
    const runDir = join(dir, "runs");
    const consultsDir = join(dir, "consults");
    makeGitRepo(dir);
    // 未终态席位 → 回执带 nextStep → routeNotes 追加在末尾（帽内）。
    const result = {
      ...receiptFixture([receiptSeat("seat_a", { runId: "run_consult_stub_seat_a", runState: "pending", finalText: "" })]),
      laneRules: { ruleCount: 0, rulesHint: "x", now: null },
      route: { verdict: "unsure", purpose: "delivery-review", expected: ["rev_1", "rev_2"] },
      routeNotes: ["族系未知，未核对"],
    };
    const before = await buildConsultClient({
      dir, registryPath, runDir, consultsDir,
      runConsultFn: async () => result,
    });
    try {
      const { res } = await callConsult(before.client, { brief: BRIEF, seats: ["seat_a"], waitMs: 0, expectedWorkspaceRoot: dir });
      assert.equal(res.isError, undefined);
      const parsed = JSON.parse(res.content.find((b) => b.type === "text").text);
      assert.equal(parsed.route.verdict, "unsure");
      assert.ok(typeof parsed.nextStep === "string" && parsed.nextStep.includes("族系未知，未核对"),
        "提示行经既有 nextStep 通道带回（MCP 面可见没核全）");
      assert.ok(parsed.nextStep.length <= 480, "nextStep 帽不动");
      assert.equal(Object.keys(parsed).includes("routeNotes"), false, "不改 output schema（无新字段）");
    } finally {
      await before.client.close();
      await before.server.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
