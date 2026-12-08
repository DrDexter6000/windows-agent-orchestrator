// test/application/ownerWorkerDetailBrief.test.js
//
// Batch 239: the Brief tab lists the WHOLE lineage, in time order — the original brief, every
// continuation round, and the in-flight corrections of each round.
//
// Fixture discipline: the run directory, transcripts and project record live under os.tmpdir(); the
// body is the REAL /api/worker answer (createOwnerDashboardServer over the real read model), so the
// route's own wiring of readRunEvents is under test. Only the events are hand-written inputs.
//
// Coverage:
//   - root + two continuation rounds -> three entries, time order, source and round right
//     (run_continue vs stop-then-continue are told apart by the parent's run.correction_continued);
//   - in-flight corrections: the prompt body when run.correction_requested stored it, and a
//     delivered-only correction with no body (never guessed);
//   - caps: at most OWNER_BRIEF_MAX_ENTRIES entries, at most OWNER_BRIEF_TOTAL_MAX_CHARS of kept
//     text; the OLDEST entries are the ones left out and omitted/omittedReason say so;
//   - a parent transcript that is not bound to its run (foreign envelope) is not read as that run;
//   - redaction and per-entry truncation use the same exit chain as the old briefBlock.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { rmrfRetry } from "../_rmrfHelper.mjs";
import { createOwnerDashboardServer } from "../../src/ownerDashboardServer.js";
// 第 241 批：长期链接口令（服务每次鉴权都读这个文件）与 Host 核对的固定端口。
const DASH_KEY_DIR = mkdtempSync(join(tmpdir(), "wao-brief-key-"));
const DASH_KEY_FILE = join(DASH_KEY_DIR, "link.key");
writeFileSync(DASH_KEY_FILE, "ab".repeat(32));
process.on("exit", () => { try { rmSync(DASH_KEY_DIR, { recursive: true, force: true }); } catch { /* 已不在 */ } });
const DASH_PORT = 18098;
const DASH_HOST = `127.0.0.1:${DASH_PORT}`;

import {
  OWNER_BRIEF_MAX_CHARS,
  OWNER_BRIEF_MAX_ENTRIES,
  OWNER_BRIEF_TOTAL_MAX_CHARS,
  projectWorkerDetail,
} from "../../src/application/ownerWorkerDetail.js";

const T0 = Date.parse("2026-12-07T09:00:00.000Z");
const NOW = Date.parse("2026-12-07T15:00:00.000Z");
const iso = (ms) => new Date(ms).toISOString();
const jsonl = (events) => `${events.map((e) => JSON.stringify(e)).join("\n")}\n`;
const SHAPE_SECRET = "sk-placeholder0123456789";

const SLUG = "alpha-11111111";

/** Envelope writer: payload cannot replace the envelope fields. */
function builder(runId, { agentId = "glm-pro", at = T0 } = {}) {
  const events = [];
  let seq = 0;
  let clock = at;
  const b = {
    events,
    runId,
    clock(ms) { clock = ms; return b; },
    add(type, payload = {}) {
      seq += 1;
      events.push({ ...payload, seq, ts: iso(clock), type, runId, agentId });
      return b;
    },
  };
  return b;
}

/** Dispatch head: background_submitted -> pending -> run.started -> (optional) prompt.sent. */
function head(b, { at = T0, prompt = null, parentRunId = null, rootRunId = null, key, project }) {
  b.clock(at).add("run.background_submitted", {
    background: true,
    cwd: key,
    deliveryRequested: false,
    project,
    ...(parentRunId === null ? {} : { continuation: true, parentRunId, rootRunId }),
  });
  b.add("run.state_change", { from: null, to: "pending", reason: "background_spawned" });
  b.clock(at + 1000).add("run.started", {
    backend: "claude-code", cwd: key, laneId: "glm-pro", roleId: "coder", resolvedFrom: "explicit", model: { id: "glm-5.3" },
  });
  if (prompt !== null) b.clock(at + 2000).add("prompt.sent", { prompt });
}

/** The fields every brief entry must (and may only) carry. */
const ENTRY_KEYS = ["at", "correctionId", "correctionStatus", "current", "keptChars", "present", "round", "roundComplete", "source", "text", "totalChars", "truncated"];

function makeWorld() {
  const base = mkdtempSync(join(tmpdir(), "wao-owner-brief-"));
  const runDir = join(base, "runs");
  const bucket = join(runDir, "projects", SLUG);
  const repo = join(base, "alpha-repo");
  mkdirSync(bucket, { recursive: true });
  mkdirSync(repo, { recursive: true });
  const project = { kind: "project", rulesVersion: "td190-r3", key: repo, bucket: SLUG };
  writeFileSync(join(bucket, ".project.json"), JSON.stringify({
    key: repo, slug: SLUG, displayName: "alpha 项目", rulesVersion: "td190-r3", createdAt: iso(T0), aliases: [],
  }), "utf8");
  const write = (runId, events) => writeFileSync(join(bucket, `${runId}.jsonl`), jsonl(events), "utf8");
  return { base, runDir, repo, project, write };
}

let W;
let clock = NOW;

before(async () => {
  const world = makeWorld();
  W = world;
  const h = (b, o) => head(b, { ...o, key: world.repo, project: world.project });

  // —— A. root + two continuation rounds, no corrections: three entries. ——
  {
    const root = builder("run_b_root");
    h(root, { prompt: `# 原任务书\n第一版 ${SHAPE_SECRET}` });
    root.clock(T0 + 5000).add("run.completed", {});
    root.add("run.state_change", { from: "running", to: "completed", reason: "completed" });
    world.write("run_b_root", root.events);

    const c1 = builder("run_b_c1");
    h(c1, { at: T0 + 60_000, prompt: "# 第 5–6 处\n追加两处", parentRunId: "run_b_root", rootRunId: "run_b_root" });
    c1.clock(T0 + 65_000).add("run.completed", {});
    c1.add("run.state_change", { from: "running", to: "completed", reason: "completed" });
    world.write("run_b_c1", c1.events);

    const c2 = builder("run_b_c2");
    h(c2, { at: T0 + 121_000, prompt: "# 先停再续\n换个方向", parentRunId: "run_b_c1", rootRunId: "run_b_root" });
    c2.clock(T0 + 125_000).add("run.completed", {});
    c2.add("run.state_change", { from: "running", to: "completed", reason: "completed" });
    world.write("run_b_c2", c2.events);
    // The parent of c2 records that THIS child came from stop-then-continue.
    c1.clock(T0 + 120_000).add("run.correction_continued", { correctionId: "stop_then_continue_1", childRunId: "run_b_c2" });
    world.write("run_b_c1", c1.events);
  }

  // —— B. in-flight corrections on the same run: one with a stored body, one delivered-only. ——
  {
    const root = builder("run_c_root");
    h(root, { prompt: "# C 的原任务书\n正文" });
    world.write("run_c_root", root.events);

    const c1 = builder("run_c_c1");
    h(c1, { at: T0 + 60_000, prompt: "# C 的续修\n正文", parentRunId: "run_c_root", rootRunId: "run_c_root" });
    c1.clock(T0 + 70_000).add("run.correction_requested", { correctionId: "corr_with_body", prompt: "# 在途纠偏\n把第 5 处改掉" });
    c1.clock(T0 + 70_500).add("run.correction_claimed", { correctionId: "corr_with_body" });
    c1.clock(T0 + 71_000).add("run.correction_delivered", { correctionId: "corr_with_body" });
    c1.clock(T0 + 72_000).add("run.correction_delivered", { correctionId: "corr_no_body" });
    world.write("run_c_c1", c1.events);
  }

  // —— C. count cap: 24 corrections + the original brief. ——
  {
    const root = builder("run_d_root");
    h(root, { prompt: "# D 的原任务书" });
    for (let i = 1; i <= 24; i += 1) {
      root.clock(T0 + i * 1000).add("run.correction_requested", { correctionId: `corr_d${String(i).padStart(2, "0")}`, prompt: `# 第 ${i} 次纠偏` });
      root.clock(T0 + i * 1000 + 100).add("run.correction_delivered", { correctionId: `corr_d${String(i).padStart(2, "0")}` });
    }
    world.write("run_d_root", root.events);
  }

  // —— D. byte cap: five maximum-size corrections on top of a short original. ——
  {
    const root = builder("run_e_root");
    h(root, { prompt: "# E 的原任务书" });
    for (let i = 1; i <= 5; i += 1) {
      root.clock(T0 + i * 1000).add("run.correction_requested", { correctionId: `corr_e${i}`, prompt: `# 第 ${i} 次超长纠偏\n${"y".repeat(70_000)}` });
      root.clock(T0 + i * 1000 + 100).add("run.correction_delivered", { correctionId: `corr_e${i}` });
    }
    world.write("run_e_root", root.events);
  }

  // —— S. every correction delivery state, so the tab can say whether the worker ever got it. ——
  {
    const root = builder("run_s_root");
    h(root, { prompt: "# S 的原任务书" });
    world.write("run_s_root", root.events);

    const child = builder("run_s_c1");
    h(child, { at: T0 + 60_000, prompt: "# S 的续修", parentRunId: "run_s_root", rootRunId: "run_s_root" });
    child.clock(T0 + 70_000).add("run.correction_requested", { correctionId: "corr_s_delivered", prompt: "# 已送达" });
    child.clock(T0 + 70_100).add("run.correction_delivered", { correctionId: "corr_s_delivered" });
    child.clock(T0 + 71_000).add("run.correction_requested", { correctionId: "corr_s_pending", prompt: "# 排队中" });
    child.clock(T0 + 72_000).add("run.correction_requested", { correctionId: "corr_s_claimed", prompt: "# 已领取" });
    child.clock(T0 + 72_100).add("run.correction_claimed", { correctionId: "corr_s_claimed" });
    child.clock(T0 + 73_000).add("run.correction_requested", { correctionId: "corr_s_failed", prompt: "# 送失败" });
    child.clock(T0 + 73_100).add("run.correction_delivery_failed", { correctionId: "corr_s_failed", reason: "send_failed" });
    child.clock(T0 + 74_000).add("run.correction_requested", { correctionId: "corr_s_rejected", prompt: "# 被拒" });
    child.clock(T0 + 74_100).add("run.correction_rejected", { correctionId: "corr_s_rejected", reason: "terminal_race" });
    world.write("run_s_c1", child.events);
  }

  // —— E. a parent whose transcript is not bound to its own runId: not read as that run. ——
  {
    const foreign = builder("run_foreign_envelope");
    head(foreign, { key: world.repo, project: world.project, prompt: "# 别人的任务书\n不该出现" });
    world.write("run_f_root", foreign.events);
    const child = builder("run_f_child");
    h(child, { at: T0 + 60_000, prompt: "# F 的续修\n正文", parentRunId: "run_f_root", rootRunId: "run_f_root" });
    world.write("run_f_child", child.events);
  }

  // The real HTTP route (handler only, no socket): the proof that /api/worker itself hands the read
  // model's ownership-checked reader to the projection, so a continuation shows its ancestors.
  const server = createOwnerDashboardServer({ runDir: world.runDir, env: {}, nowFn: () => clock, port: DASH_PORT, linkKeyFile: DASH_KEY_FILE });
  world.server = server;
  world.auth = { authorization: `Bearer ${server.token}` };
  assert.equal(await server.refreshNow(), "ready");
  const get = async (url) => {
    const req = { method: "GET", url, headers: { host: DASH_HOST, ...world.auth } };
    const state = { statusCode: 200, chunks: [] };
    const res = {
      setHeader() {},
      writeHead(status) { state.statusCode = status; },
      write(chunk) { if (chunk !== undefined) state.chunks.push(Buffer.from(chunk)); },
      end(chunk) { if (chunk !== undefined) this.write(chunk); },
    };
    await server.handler(req, res);
    return { status: state.statusCode, body: JSON.parse(Buffer.concat(state.chunks).toString("utf8")) };
  };
  world.worker = async (runId) => {
    const r = await get(`/api/worker?runId=${runId}`);
    assert.equal(r.status, 200, `${runId}: ${JSON.stringify(r.body)}`);
    return r.body;
  };
});

after(async () => {
  await W.server.close();
  rmrfRetry(W.base);
});

test("B239-0 the route wiring: /api/worker on a continuation run carries the root run's original brief and says the lineage is complete", async () => {
  clock = NOW;
  const d = await W.worker("run_b_c2");
  assert.equal(d.brief.complete, true, "the route handed the read model's reader to the projection");
  assert.deepEqual(d.brief.entries.map((entry) => entry.source), ["original", "continuation", "stop_then_continue"]);
  assert.ok(d.brief.entries[0].text.startsWith("# 原任务书"), "the root run's original brief is in the answer");
  assert.equal(d.brief.entries[0].round, 1);
});

test("B239-1 root + two continuation rounds: three entries in time order, sources and rounds right; the seat suffix rule is untouched", async () => {
  clock = NOW;
  const d = await W.worker("run_b_c2");
  assert.equal(d.brief.state, "present");
  assert.deepEqual(d.brief.entries.map((e) => [e.source, e.round, e.roundComplete]), [
    ["original", 1, true],
    ["continuation", 2, true],
    ["stop_then_continue", 3, true],
  ]);
  assert.deepEqual(d.brief.entries.map((e) => e.at), [iso(T0 + 2000), iso(T0 + 62_000), iso(T0 + 123_000)]);
  assert.deepEqual(d.brief.entries.map((e) => e.text), ["# 原任务书\n第一版 [REDACTED]", "# 第 5–6 处\n追加两处", "# 先停再续\n换个方向"]);
  assert.equal(d.brief.entries[0].text.includes(SHAPE_SECRET), false, "the same redaction chain as the old briefBlock");
  assert.deepEqual(Object.keys(d.brief.entries[0]).sort(), ENTRY_KEYS);
  assert.deepEqual(
    { total: d.brief.total, omitted: d.brief.omitted, omittedReason: d.brief.omittedReason, complete: d.brief.complete },
    { total: 3, omitted: 0, omittedReason: null, complete: true },
  );
  // The whole lineage from EVERY round: opening the first round shows the two later rounds too, and says
  // which round the panel is on (第 240b 批).
  const root = await W.worker("run_b_root");
  assert.deepEqual(root.brief.entries.map((e) => [e.source, e.round, e.current]), [
    ["original", 1, true],
    ["continuation", 2, false],
    ["stop_then_continue", 3, false],
  ], "opening round 1 still lists the whole lineage (its later rounds included), the open one marked");
  assert.equal(root.brief.complete, true, "all rounds were readable");
  assert.equal(root.brief.total, 3);
  // Opening the last round marks that one as current instead.
  assert.deepEqual(d.brief.entries.map((e) => e.current), [false, false, true], "the open round is the last one");
});

/** A 22-round parent chain (each round one readable prompt); returns the runs and each round's events. */
function manyRounds(rounds = 22) {
  const runs = [];
  const events = new Map();
  for (let i = 1; i <= rounds; i += 1) {
    const runId = `run_many_${i}`;
    const b = builder(runId);
    head(b, {
      at: T0 + i * 60_000, prompt: `# 第 ${i} 轮`, parentRunId: i === 1 ? null : `run_many_${i - 1}`, rootRunId: "run_many_1",
      key: W.repo, project: W.project,
    });
    events.set(runId, b.events);
    runs.push({
      runId, availability: "ok", state: "completed", terminal: true, taskType: "untyped", deliveryRequested: false,
      liveness: "terminal", stage: "terminal", project: null, failure: null, delivery: null,
      parentRunId: i === 1 ? null : `run_many_${i - 1}`, lineageRootRunId: "run_many_1",
      title: `第 ${i} 轮`, startedAt: iso(T0 + i * 60_000), terminalAt: iso(T0 + i * 60_000 + 5000),
    });
  }
  return { runs, events };
}

test("B239-1b (240b) more than 20 rounds: only the newest 20 are read, and complete says the lineage was cut by the cap", async () => {
  const { runs, events } = manyRounds();
  const d = await projectWorkerDetail({
    run: runs.at(-1), snapshot: { consults: [], runs }, runsById: new Map(runs.map((run) => [run.runId, run])),
    events: events.get("run_many_22"), now: NOW, env: {},
    readRunEvents: async (runId) => events.get(runId) ?? null,
  });
  assert.equal(d.brief.entries.length, OWNER_BRIEF_MAX_ENTRIES, "the newest 20 rounds' prompts are read");
  assert.deepEqual(d.brief.entries.map((entry) => entry.round), Array.from({ length: 20 }, (_, i) => i + 3), "the oldest rounds are the ones left out");
  assert.equal(d.brief.complete, false, "the cap is said out loud: the lineage is not complete");
  assert.equal(d.brief.entries.at(-1).current, true, "the open round is still marked");
});

test("B239-1c (240f) opening the FIRST round of 22: the round cap keeps the open round (current) and gives the other slots to the newest rounds", async () => {
  const { runs, events } = manyRounds();
  const d = await projectWorkerDetail({
    run: runs[0], snapshot: { consults: [], runs }, runsById: new Map(runs.map((run) => [run.runId, run])),
    events: events.get("run_many_1"), now: NOW, env: {},
    readRunEvents: async (runId) => events.get(runId) ?? null,
  });
  const current = d.brief.entries.filter((entry) => entry.current === true);
  assert.equal(current.length, 1, "the open round is there, marked");
  assert.equal(current[0].round, 1, "it is the first round the Owner opened");
  assert.ok(d.brief.entries.length <= OWNER_BRIEF_MAX_ENTRIES, "the count cap still holds");
  assert.equal(d.brief.entries.length, OWNER_BRIEF_MAX_ENTRIES, "the round cap fills the other 19 slots (one entry per round)");
  assert.deepEqual(d.brief.entries.map((entry) => entry.round), [1, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22], "round 1 plus the newest 19 rounds, in time order");
  assert.equal(d.brief.complete, false, "the cap is still said out loud");
});

test("B239-2 in-flight corrections: the stored prompt is given; a delivered-only correction gives its id, time and no guessed text", async () => {
  clock = NOW;
  const d = await W.worker("run_c_c1");
  assert.deepEqual(d.brief.entries.map((e) => [e.source, e.round, e.correctionId, e.present]), [
    ["original", 1, null, true],
    ["continuation", 2, null, true],
    ["correction", 2, "corr_with_body", true],
    ["correction", 2, "corr_no_body", false],
  ]);
  assert.deepEqual(d.brief.entries.map((e) => e.at), [iso(T0 + 2000), iso(T0 + 62_000), iso(T0 + 70_000), iso(T0 + 72_000)]);
  const withBody = d.brief.entries[2];
  assert.equal(withBody.text, "# 在途纠偏\n把第 5 处改掉", "the body is the one runCorrection stored in run.correction_requested.prompt");
  assert.deepEqual([withBody.truncated, withBody.keptChars, withBody.totalChars], [false, withBody.text.length, withBody.text.length]);
  const withoutBody = d.brief.entries[3];
  assert.deepEqual(
    { text: withoutBody.text, present: withoutBody.present, truncated: withoutBody.truncated, keptChars: withoutBody.keptChars, totalChars: withoutBody.totalChars },
    { text: "", present: false, truncated: false, keptChars: 0, totalChars: 0 },
    "no body on disk: the entry is kept, the text is not guessed",
  );
  assert.equal(withoutBody.correctionId, "corr_no_body");
  assert.equal(withoutBody.at, iso(T0 + 72_000));
});

test("B239-2b each correction carries its durable delivery state: delivered / pending / claimed / delivery_failed / rejected", async () => {
  clock = NOW;
  const d = await W.worker("run_s_c1");
  const corrections = d.brief.entries.filter((entry) => entry.source === "correction");
  assert.deepEqual(corrections.map((entry) => [entry.correctionId, entry.correctionStatus]), [
    ["corr_s_delivered", "delivered"],
    ["corr_s_pending", "pending"],
    ["corr_s_claimed", "claimed"],
    ["corr_s_failed", "delivery_failed"],
    ["corr_s_rejected", "rejected"],
  ]);
  assert.ok(d.brief.entries.filter((entry) => entry.source !== "correction").every((entry) => entry.correctionStatus === null), "prompt entries carry no correction state");
  assert.equal(d.brief.complete, true);
});

test("B239-3 count cap: at most 20 entries; the OLDEST are left out and the DTO says how many and why", async () => {
  clock = NOW;
  const d = await W.worker("run_d_root");
  assert.equal(d.brief.entries.length, OWNER_BRIEF_MAX_ENTRIES);
  assert.deepEqual({ total: d.brief.total, omitted: d.brief.omitted, omittedReason: d.brief.omittedReason }, {
    total: 25, omitted: 5, omittedReason: "count",
  });
  assert.equal(d.brief.entries[0].correctionId, "corr_d05", "the original and the first four corrections are the omitted oldest");
  assert.equal(d.brief.entries.at(-1).correctionId, "corr_d24", "the newest is always kept");
  assert.ok(d.brief.entries.every((e) => e.source === "correction"));
});

test("B239-4 byte cap: kept text is bounded; whole oldest entries are left out and marked", async () => {
  clock = NOW;
  const d = await W.worker("run_e_root");
  assert.equal(d.brief.entries.length, 4);
  assert.deepEqual({ total: d.brief.total, omitted: d.brief.omitted, omittedReason: d.brief.omittedReason }, {
    total: 6, omitted: 2, omittedReason: "bytes",
  });
  assert.deepEqual(d.brief.entries.map((e) => e.correctionId), ["corr_e2", "corr_e3", "corr_e4", "corr_e5"]);
  for (const entry of d.brief.entries) {
    assert.equal(entry.truncated, true, "each body hits the per-entry cap first");
    assert.equal(entry.keptChars, OWNER_BRIEF_MAX_CHARS);
    assert.ok(entry.totalChars > OWNER_BRIEF_MAX_CHARS);
  }
  assert.ok(d.brief.entries.reduce((sum, e) => sum + e.keptChars, 0) <= OWNER_BRIEF_TOTAL_MAX_CHARS, "the total cap holds");
});

test("B239-5 reading a parent transcript: it must be bound to that run; a foreign envelope is not read as its prompts", async () => {
  clock = NOW;
  const d = await W.worker("run_f_child");
  assert.deepEqual(d.brief.entries.map((e) => [e.source, e.round, e.text]), [["continuation", 2, "# F 的续修\n正文"]]);
  assert.equal(d.brief.complete, false, "the parent's record could not be read as that run");
  assert.equal(d.brief.total, 1);
  assert.equal(d.brief.omitted, 0);
});

test("B239-6 projectWorkerDetail without a reader never invents the parent's brief: only the current run's prompt, complete:false", async () => {
  clock = NOW;
  const run = {
    runId: "run_legacy_child", availability: "ok", state: "completed", terminal: true, taskType: "untyped",
    deliveryRequested: false, liveness: "terminal", stage: "terminal", project: null, failure: null, delivery: null,
    parentRunId: "run_legacy_root", lineageRootRunId: "run_legacy_root", title: "child", startedAt: iso(T0), terminalAt: iso(T0 + 5000),
  };
  const parent = { ...run, runId: "run_legacy_root", parentRunId: null, title: "root" };
  const b = builder("run_legacy_child");
  head(b, { prompt: "# 子运行\n正文", parentRunId: "run_legacy_root", rootRunId: "run_legacy_root", key: W.repo, project: W.project });
  const d = await projectWorkerDetail({
    run, snapshot: { consults: [], runs: [parent, run] }, runsById: new Map([[parent.runId, parent], [run.runId, run]]),
    events: b.events, now: NOW, env: {},
  });
  assert.deepEqual(d.brief.entries.map((e) => e.text), ["# 子运行\n正文"]);
  assert.equal(d.brief.complete, false);
  assert.equal(d.brief.entries[0].round, 2, "the round is still the run's place in the known chain");
});
