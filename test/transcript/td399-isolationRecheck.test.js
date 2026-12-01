// test/transcript/td399-isolationRecheck.test.js
//
// TD-399: 2026-11-30 第 164 批首轮 (run_20261130132539999906dvi) 把工作树内的
// test/run-lifecycle/mcpRunAwaitResult.test.js 判成 write_intent_physical_outside
// 并当场 workdir_escape；事后同一路径 realpath 正常，事件里也没记当时解析到哪里。
//
// Contract under test:
//   - physical_outside is rechecked on the same 25/100/250 ms schedule as
//     physical_unresolved. Any redo that lands inside passes; only after the
//     redos is a persistent outside confirmed (a real junction/link stays
//     outside through every redo).
//   - A redo-assisted inside verdict leaves a state-free run.event
//     kind:"isolation_recheck_passed" fact (first verdict + retry count +
//     reported relative path); the run does not fail because of it.
//   - A confirmed physical_outside records `physicalLanding` — the raw path the
//     classifier's LAST realpath call resolved (nearest existing ancestor when
//     the target does not exist) — through the same isolationDisplayPath
//     redaction/display pipeline as resolvedPath. The field is physical-only.
//   - lexical_outside is never retried (a lexical escape is not transient) and
//     never carries physicalLanding.
//   - Applies to both containment classifiers and both delivery gate branches
//     (write_intent and file_written).

import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";

import {
  Run,
  classifyReportedWriteContainment,
  classifyReportedWriteIntentContainment,
} from "../../src/runManager.js";
import { ISOLATION_DISPLAY_PATH_MAX_CHARS, isolationDisplayPath } from "../../src/diagnosis.js";
import { JsonlTranscript, readTranscript } from "../../src/transcript.js";

const RETRY_WAITS = [25, 100, 250];

function recordingSleep(sleeps) {
  return async (ms) => { sleeps.push(ms); };
}

function fsError(code) {
  return Object.assign(new Error(`synthetic ${code}`), { code });
}

// =====================================================================
// Section C — classifier: both verdict functions
// =====================================================================

test("TD-399-C1: a transient physical_outside is rechecked and passes as inside for both classifiers", async () => {
  for (const classify of [classifyReportedWriteIntentContainment, classifyReportedWriteContainment]) {
    const base = resolve(join(tmpdir(), "wao-td399-c1-worktree"));
    const target = resolve(join(base, "src", "rechecked.js"));
    const outside = resolve(join(tmpdir(), "wao-td399-c1-outside", "x.js"));
    const sleeps = [];
    const rechecks = [];
    let targetCalls = 0;
    const result = await classify(target, base, {
      realpath: (p) => {
        if (p !== target) return p;
        targetCalls += 1;
        return targetCalls === 1 ? outside : target;
      },
      lstat: () => {},
      sleep: recordingSleep(sleeps),
      onRecheckPassed: (info) => { rechecks.push(info); },
    });
    assert.deepEqual(result, { verdict: "inside" }, classify.name);
    assert.deepEqual(sleeps, [25], `${classify.name}: one redo after the first wait`);
    assert.deepEqual(rechecks, [{
      firstVerdict: "physical_outside",
      retries: 1,
      path: "src/rechecked.js",
    }], `${classify.name}: the passed recheck leaves the first verdict + redo count + relative path`);
  }
});

test("TD-399-C2: a persistent physical_outside is confirmed after all redos and carries the last landing", async () => {
  for (const classify of [classifyReportedWriteIntentContainment, classifyReportedWriteContainment]) {
    const base = resolve(join(tmpdir(), "wao-td399-c2-worktree"));
    const target = resolve(join(base, "src", "linked.js"));
    const outside = resolve(join(tmpdir(), "wao-td399-c2-outside", "landed.js"));
    const sleeps = [];
    const result = await classify(target, base, {
      realpath: (p) => (p === target ? outside : p),
      lstat: () => {},
      sleep: recordingSleep(sleeps),
    });
    assert.deepEqual(result, {
      verdict: "physical_outside",
      physicalLanding: outside,
    }, classify.name);
    assert.deepEqual(sleeps, RETRY_WAITS, `${classify.name}: three redos before an outside verdict is final`);
  }
});

test("TD-399-C3: a missing intent target records the nearest existing ancestor as the physical landing", async () => {
  const base = resolve(join(tmpdir(), "wao-td399-c3-worktree"));
  const target = resolve(join(base, "linked", "not-created.js"));
  const outsideAncestor = resolve(join(tmpdir(), "wao-td399-c3-outside", "linked"));
  const sleeps = [];
  const linkedAncestor = resolve(join(base, "linked"));
  const result = await classifyReportedWriteIntentContainment(target, base, {
    realpath: (p) => {
      if (p === target) throw fsError("ENOENT");
      if (p === linkedAncestor) return outsideAncestor;
      return p;
    },
    lstat: () => { throw fsError("ENOENT"); },
    sleep: recordingSleep(sleeps),
  });
  assert.deepEqual(result, { verdict: "physical_outside", physicalLanding: outsideAncestor });
  assert.deepEqual(sleeps, RETRY_WAITS);
});

test("TD-399-C4: an unresolved-then-inside recheck is observed with its first verdict too", async () => {
  const base = resolve(join(tmpdir(), "wao-td399-c4-worktree"));
  const target = resolve(join(base, "src", "transient.js"));
  const sleeps = [];
  const rechecks = [];
  let failuresLeft = 1;
  const result = await classifyReportedWriteIntentContainment(target, base, {
    realpath: (p) => {
      if (p !== target) return p;
      if (failuresLeft > 0) {
        failuresLeft -= 1;
        throw fsError("EBUSY");
      }
      return target;
    },
    lstat: () => {},
    sleep: recordingSleep(sleeps),
    onRecheckPassed: (info) => { rechecks.push(info); },
  });
  assert.deepEqual(result, { verdict: "inside" });
  assert.deepEqual(sleeps, [25]);
  assert.deepEqual(rechecks, [{
    firstVerdict: "physical_unresolved",
    retries: 1,
    path: "src/transient.js",
  }]);
});

test("TD-399-C5: lexical_outside is never retried and carries no physical landing", async () => {
  for (const classify of [classifyReportedWriteIntentContainment, classifyReportedWriteContainment]) {
    const base = resolve(join(tmpdir(), "wao-td399-c4-worktree"));
    const target = resolve(join(tmpdir(), "wao-td399-c4-outside", "escaped.js"));
    const sleeps = [];
    const result = await classify(target, base, {
      realpath: () => { throw new Error("realpath must not run for a lexical verdict"); },
      lstat: () => {},
      sleep: recordingSleep(sleeps),
    });
    assert.deepEqual(result, { verdict: "lexical_outside" }, classify.name);
    assert.deepEqual(sleeps, [], `${classify.name}: a lexical escape is not transient`);
  }
});

// =====================================================================
// Section R — delivery gate: durable facts
// =====================================================================

async function makeFixture({ runId, containmentDeps, redact, isolationRootsFn } = {}) {
  const root = await mkdtemp(join(tmpdir(), "wao-td399-run-"));
  const effectiveCwd = join(root, "delivery-worktree");
  await mkdir(effectiveCwd, { recursive: true });
  const runDir = join(root, "runs");
  const transcriptPath = join(runDir, `${runId}.jsonl`);
  const transcript = new JsonlTranscript(transcriptPath, { runId, agentId: "coder_hq" });
  await transcript.append("session.created", {
    backend: "claude-code",
    backendSessionId: "session_td399",
  });
  let eventFactory = async function* eventFactoryDefault() {
    yield { kind: "done", reason: "completed" };
  };
  const handle = {
    backend: "claude-code",
    backendSessionId: "session_td399",
    ...(redact ? { redact } : {}),
    events() {
      return eventFactory();
    },
    async abort() {},
  };
  const run = new Run({
    runId,
    agentId: "coder_hq",
    agent: { id: "coder_hq", cwd: effectiveCwd },
    backend: {},
    handle,
    transcript,
    result: {
      backend: "claude-code",
      backendSessionId: "session_td399",
      messageId: "message_td399",
      admittedSeq: 1,
    },
    config: { runDir },
    onRemove: () => {},
    initialState: "submitted",
    effectiveCwd,
    deliveryContext: { runId },
    ...(isolationRootsFn ? { isolationRootsFn } : {}),
    ...(containmentDeps ? { containmentDeps } : {}),
    packageDeliveryFn: async () => {
      const error = new Error("fixture stops after containment check");
      error.deliveryCode = "empty_diff";
      throw error;
    },
  });
  return {
    root,
    effectiveCwd,
    transcriptPath,
    run,
    setEvents(factory) {
      eventFactory = factory;
    },
  };
}

async function finishFixture(fixture) {
  const result = await fixture.run.waitForCompletion({ pollInterval: 1 });
  const events = await readTranscript(fixture.transcriptPath);
  const rawTranscript = await readFile(fixture.transcriptPath, "utf8");
  return { result, events, rawTranscript };
}

test("TD-399-R1: an outside-then-inside file_written passes, leaves isolation_recheck_passed, and does not fail the run", async () => {
  const fixture = await makeFixture({ runId: "run_td399_r1" });
  const target = join(fixture.effectiveCwd, "src", "inside.js");
  const outside = join(fixture.root, "outside-r1", "inside.js");
  const sleeps = [];
  let targetCalls = 0;
  try {
    fixture.setEvents(async function* events() {
      yield { kind: "file_written", path: target, toolCallId: "td399_r1_write" };
      yield { kind: "done", reason: "completed" };
    });
    fixture.run.containmentDeps = {
      realpath: (p) => {
        if (p !== target) return p;
        targetCalls += 1;
        return targetCalls === 1 ? outside : target;
      },
      lstat: () => {},
      sleep: recordingSleep(sleeps),
    };
    const output = await finishFixture(fixture);
    assert.equal(output.result.isolationViolation !== true, true, "the recheck must not fail the run");
    assert.ok(!output.events.some((event) => event.type === "run.isolation_violation"),
      "no durable isolation violation for a redo-assisted inside verdict");
    assert.deepEqual(sleeps, [25], "one redo");
    const recheck = output.events.find((event) => event.type === "run.event" && event.kind === "isolation_recheck_passed");
    assert.ok(recheck, "the passed recheck leaves a state-free fact");
    assert.equal(recheck.eventKind, "file_written");
    assert.equal(recheck.firstVerdict, "physical_outside");
    assert.equal(recheck.retries, 1);
    assert.equal(recheck.path, "src/inside.js");
    assert.ok(output.events.some((event) => event.type === "run.event" && event.kind === "file_written"),
      "the now-inside write is still persisted as telemetry");
    assert.ok(output.rawTranscript.includes("isolation_recheck_passed"));
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("TD-399-R2: a persistent file_written physical_outside fails with a redacted physicalLanding", async () => {
  const SECRET = "test-secret-td399-landing-0001";
  const redact = (value) => (typeof value === "string"
    ? value.replaceAll(SECRET, "[REDACTED:PROBE]")
    : value);
  const fixture = await makeFixture({
    runId: "run_td399_r2",
    redact,
    isolationRootsFn: () => [{ kind: "temp", path: tmpdir() }],
  });
  const target = join(fixture.effectiveCwd, "src", "escaped.js");
  const outside = join(fixture.root, "outside-r2", SECRET, "escaped.js");
  const sleeps = [];
  try {
    fixture.setEvents(async function* events() {
      yield { kind: "file_written", path: target, toolCallId: "td399_r2_write" };
      yield { kind: "done", reason: "completed" };
    });
    fixture.run.containmentDeps = {
      realpath: (p) => (p === target ? outside : p),
      lstat: () => {},
      sleep: recordingSleep(sleeps),
    };
    const output = await finishFixture(fixture);
    assert.equal(fixture.run.state, "failed");
    assert.equal(output.result.isolationViolation, true);
    assert.deepEqual(sleeps, RETRY_WAITS, "a real escape is rechecked and stays outside");
    const violation = output.events.find((event) => event.type === "run.isolation_violation");
    assert.ok(violation, "a run.isolation_violation fact is persisted");
    assert.equal(violation.code, "workdir_escape");
    assert.equal(violation.eventKind, "file_written");
    assert.equal(violation.reason, "file_written_physical_outside");
    assert.equal(violation.destination, "temp");
    assert.equal(typeof violation.physicalLanding, "string");
    assert.equal(violation.physicalLanding, isolationDisplayPath(outside, redact, homedir()));
    assert.ok(violation.physicalLanding.includes("[REDACTED:PROBE]"), "the landing goes through redaction");
    assert.ok(!violation.physicalLanding.includes(SECRET), "the raw secret never reaches the durable fact");
    assert.ok(!output.rawTranscript.includes(SECRET), "the raw secret never reaches the transcript");
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("TD-399-R3: a persistent write_intent physical_outside fails with physicalLanding (gate branch 1)", async () => {
  const fixture = await makeFixture({
    runId: "run_td399_r3",
    isolationRootsFn: () => [{ kind: "temp", path: tmpdir() }],
  });
  const target = join(fixture.effectiveCwd, "linked", "new.js");
  const outsideAncestor = join(fixture.root, "outside-r3", "linked");
  const sleeps = [];
  try {
    fixture.setEvents(async function* events() {
      yield { kind: "write_intent", path: target, toolCallId: "td399_r3_intent", correlationStatus: "tracked" };
      yield { kind: "done", reason: "completed" };
    });
    fixture.run.containmentDeps = {
      realpath: (p) => {
        if (p === target) throw fsError("ENOENT");
        if (p === join(fixture.effectiveCwd, "linked")) return outsideAncestor;
        return p;
      },
      lstat: () => { throw fsError("ENOENT"); },
      sleep: recordingSleep(sleeps),
    };
    const output = await finishFixture(fixture);
    assert.equal(output.result.isolationViolation, true);
    assert.deepEqual(sleeps, RETRY_WAITS);
    const violation = output.events.find((event) => event.type === "run.isolation_violation");
    assert.equal(violation.eventKind, "write_intent");
    assert.equal(violation.reason, "write_intent_physical_outside");
    assert.equal(violation.physicalLanding, isolationDisplayPath(outsideAncestor, (value) => value, homedir()));
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("TD-399-R5: an outside observation is never laundered by later ENOENT redos (TD-372 relaxation stays closed)", async () => {
  const fixture = await makeFixture({
    runId: "run_td399_r5",
    isolationRootsFn: () => [{ kind: "temp", path: tmpdir() }],
  });
  const target = join(fixture.effectiveCwd, "src", "mixed.js");
  const outside = join(fixture.root, "outside-r5", "mixed.js");
  const sleeps = [];
  let targetCalls = 0;
  try {
    fixture.setEvents(async function* events() {
      // Same toolCallId and byte-identical path: the intent is classified inside,
      // so the TD-372 "written then deleted" relaxation is otherwise armed.
      yield { kind: "write_intent", path: target, toolCallId: "td399_r5_mixed", correlationStatus: "tracked" };
      yield { kind: "file_written", path: target, toolCallId: "td399_r5_mixed" };
      yield { kind: "done", reason: "completed" };
    });
    fixture.run.containmentDeps = {
      realpath: (p) => {
        if (p !== target) return p;
        targetCalls += 1;
        if (targetCalls === 1) return target; // the intent is inside
        if (targetCalls === 2) return outside; // the first post-write look is outside
        throw fsError("ENOENT"); // every redo now looks like "written then deleted"
      },
      lstat: () => {},
      sleep: recordingSleep(sleeps),
    };
    const output = await finishFixture(fixture);
    assert.equal(fixture.run.state, "failed");
    assert.equal(output.result.isolationViolation, true);
    assert.deepEqual(sleeps, RETRY_WAITS, "the escape observation still gets the full recheck schedule");
    assert.ok(!output.events.some((event) => event.type === "run.event" && event.kind === "isolation_recheck_passed"),
      "an ENOENT redo is not a passed recheck");
    assert.ok(!output.events.some((event) => event.type === "run.event" && event.kind === "file_written"),
      "the write is not persisted as accepted telemetry");
    const violation = output.events.find((event) => event.type === "run.isolation_violation");
    assert.ok(violation, "the observed escape is a durable violation");
    assert.equal(violation.eventKind, "file_written");
    assert.equal(violation.reason, "file_written_physical_outside");
    assert.equal(violation.physicalLanding, isolationDisplayPath(outside, (value) => value, homedir()),
      "the landing comes from the last OUTSIDE observation, not from the later ENOENT");
    // TD-402 的输入形状：越界复核结束后目标已删，写入侧补算的 resolvedPath 只能退回
    // 工作树内（真实越界位置只留在 physicalLanding）——读侧因此要以 physicalLanding
    // 为主显示（diagnosis.test.js 的 TD-402 用例钉住读侧）。
    assert.equal(typeof violation.resolvedPath, "string");
    assert.ok(!violation.resolvedPath.includes("outside-r5"),
      "the later resolvedPath fell back inside the worktree, not to the escape location");
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("TD-399-R6: the recheck-passed path goes through the full display/redaction pipeline", async () => {
  const fixture = await makeFixture({ runId: "run_td399_r6" });
  // Secret shape + bidi control + a long segment: the raw relative path would be
  // >300 chars and would otherwise persist the token and U+202E verbatim. The
  // space ends the credential-shape value so the bidi escape is still testable.
  const REPORTED_SEGMENT = "TOKEN=placeholder-td399-secret \u202Einside.js";
  const LONG_SEGMENT = "d".repeat(320);
  const target = join(fixture.effectiveCwd, REPORTED_SEGMENT, LONG_SEGMENT);
  const outside = join(fixture.root, "outside-r6", "inside.js");
  let targetCalls = 0;
  try {
    fixture.setEvents(async function* events() {
      yield { kind: "file_written", path: target, toolCallId: "td399_r6_write" };
      yield { kind: "done", reason: "completed" };
    });
    fixture.run.containmentDeps = {
      realpath: (p) => {
        if (p !== target) return p;
        targetCalls += 1;
        return targetCalls === 1 ? outside : target;
      },
      lstat: () => {},
      sleep: async () => {},
    };
    const output = await finishFixture(fixture);
    assert.ok(!output.events.some((event) => event.type === "run.isolation_violation"));
    const recheck = output.events.find((event) => event.type === "run.event" && event.kind === "isolation_recheck_passed");
    assert.ok(recheck, "the passed recheck fact is persisted");
    assert.equal(typeof recheck.path, "string");
    assert.ok(recheck.path.length <= ISOLATION_DISPLAY_PATH_MAX_CHARS,
      `path is bounded (got ${recheck.path.length})`);
    assert.ok(!recheck.path.includes("placeholder-td399-secret"), "the credential value is redacted");
    assert.ok(recheck.path.includes("[REDACTED]"), "the supported credential shape keeps its marker");
    assert.ok(!recheck.path.includes("\u202E"), "the bidi control is escaped, not persisted raw");
    assert.ok(recheck.path.includes("\\u202e"), "the escaped bidi control stays visible");
    // Direct durable-event check: the appended line itself carries the clean form.
    const recheckLine = output.rawTranscript
      .split(/\r?\n/)
      .find((line) => line.includes("isolation_recheck_passed"));
    assert.ok(recheckLine, "the fact has its own transcript line");
    assert.ok(!recheckLine.includes("placeholder-td399-secret"));
    assert.ok(!recheckLine.includes("\u202E"));
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("TD-399-R4: a lexical outside write is rejected without any redo or physicalLanding", async () => {
  const fixture = await makeFixture({
    runId: "run_td399_r4",
    isolationRootsFn: () => [{ kind: "temp", path: tmpdir() }],
  });
  const outside = join(fixture.root, "outside-r4", "escaped.js");
  const sleeps = [];
  try {
    fixture.setEvents(async function* events() {
      yield { kind: "file_written", path: outside, toolCallId: "td399_r4_write" };
      yield { kind: "done", reason: "completed" };
    });
    fixture.run.containmentDeps = {
      realpath: () => { throw new Error("realpath must not run for a lexical verdict"); },
      lstat: () => {},
      sleep: recordingSleep(sleeps),
    };
    const output = await finishFixture(fixture);
    assert.equal(output.result.isolationViolation, true);
    assert.deepEqual(sleeps, [], "no retry for a lexical escape");
    const violation = output.events.find((event) => event.type === "run.isolation_violation");
    assert.equal(violation.reason, "file_written_lexical_outside");
    assert.ok(!Object.hasOwn(violation, "physicalLanding"), "lexical reasons never carry a physical landing");
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});
