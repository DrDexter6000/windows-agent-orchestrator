// test/delivery/verificationTailCapture.test.js
//
// R17 / TD-130 W1: bounded failure-diagnostic output tails on delivery
// verification results.
//
// Contract under test (src/deliveryVerification.js):
//   - runVerificationCommand ALWAYS returns additive `stdoutTail`/`stderrTail`
//     string fields. They carry content ONLY on a non-success outcome
//     (non-zero exit, timeout, launch error); a green command records empty
//     strings — success keeps the byte-count-only contract pinned by
//     3B-07/3B-25 (no output body on passing results).
//   - Each tail retains at most TAIL_MAX_BYTES (8192) bytes of raw output,
//     prefixed with an explicit `…[truncated N bytes]` marker (N = exact
//     dropped byte count) when output was dropped.
//   - _recordResult (the persistence seam used for BOTH assertion and setup
//     results) passes failure tails through verbatim, normalizes missing tail
//     fields (legacy injected runners) to "", and structurally enforces the
//     green-no-tail contract even if a custom runner reports content on a
//     success-shaped result.
//   - Serialization: the whole delivery payload (tails included) rides the
//     transcript append path, which applies the existing exact-secret
//     redactor to every string — a literal secret inside a tail is rewritten
//     to its [REDACTED:NAME] marker before hitting disk.
//
// TD-490 adds a bounded TAP failure-excerpt extractor alongside the rolling
// tails: when a FAILED stream was truncated AND at least one `not ok` block
// starts in the truncated region (byte offset < dropped), those blocks are
// prepended above the `…[truncated N bytes]` marker (section D below pins the
// extractor pure-logic; section E pins the runner end-to-end, the byte-exact
// back-compat corners and the redaction of excerpt content).
//
// The MCP run_delivery boundary is NOT widened here: verificationFailureSummary
// stays the strict 8-key scalar object (guarded separately in
// m11-12b-verificationSummary.test.js).

import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execSync } from "node:child_process";
import test from "node:test";
import assert from "node:assert/strict";
import { packageDelivery } from "../../src/delivery.js";
import {
  verifyDelivery,
  runVerificationCommand,
  createTapFailureExtractor,
  FAILURE_EXCERPT_MAX_BYTES,
  FAILURE_EXCERPT_MAX_BLOCKS,
  TAP_EXCERPT_LINE_MAX_BYTES,
} from "../../src/deliveryVerification.js";
import { JsonlTranscript } from "../../src/transcript.js";

// ===== Helpers =====

const RUN_ID = "run_r17tail001";
const TAIL_MAX_BYTES = 8192;

/** Temp scratch cwd for direct runner tests (no git needed). */
async function makeScratchDir(prefix = "wao-r17-tail-") {
  return mkdtemp(join(tmpdir(), prefix));
}

/** Create a temp git repo with initial structure + a linked worktree. */
async function makeRepoWithWorktree(prefix = "wao-r17-repo-") {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  execSync("git init -b main", { cwd: dir, stdio: "ignore" });
  execSync('git config user.email "test@test"', { cwd: dir, stdio: "ignore" });
  execSync('git config user.name "test"', { cwd: dir, stdio: "ignore" });
  await mkdir(join(dir, "src"), { recursive: true });
  await writeFile(join(dir, "src", "a.js"), "const a = 1;\n");
  await writeFile(join(dir, ".gitignore"), "node_modules/\n*.log\nbuild/\n");
  execSync("git add .", { cwd: dir, stdio: "ignore" });
  execSync("git commit -m init", { cwd: dir, stdio: "ignore" });
  const baseCommit = execSync("git rev-parse HEAD", {
    cwd: dir, encoding: "utf8", stdio: ["pipe", "pipe", "ignore"],
  }).trim();
  const wtPath = join(dir, ".wao-worktrees", RUN_ID);
  execSync(`git worktree add "${wtPath}" -b wao/${RUN_ID}`, { cwd: dir, stdio: "ignore" });
  return { repo: dir, baseCommit, wtPath };
}

/** Create a committed DeliveryRef by writing to the worktree and packaging. */
function makeDeliveryRef(wtPath, baseCommit, opts = {}) {
  return packageDelivery({
    runId: RUN_ID,
    worktreePath: wtPath,
    baseCommit,
    allowedPaths: ["src"],
    isolation: { type: "worktree", strategy: "persistent" },
    verificationCommands: opts.verificationCommands ?? ["echo ok"],
    ...opts,
  });
}

/** Clean up a temp dir with bounded retry (Windows handle-release tolerance). */
async function cleanupDir(dir) {
  try { execSync("git worktree prune", { cwd: dir, stdio: "ignore" }); } catch { /* best effort */ }
  for (let attempt = 0; attempt < 5; attempt++) {
    try { await rm(dir, { recursive: true, force: true }); return; }
    catch { if (attempt === 4) return; await new Promise(r => setTimeout(r, 50 * (attempt + 1))); }
  }
}

// =====================================================================
// A. Real runner: runVerificationCommand direct (the spawn-based seam)
// =====================================================================

test("R17-T1: failing command carries distinct stdout/stderr tail content", async () => {
  const dir = await makeScratchDir("wao-r17-t1-");
  try {
    const r = await runVerificationCommand(
      'node -e "process.stdout.write(\'OUT-R17-AAA\'); process.stderr.write(\'ERR-R17-BBB\'); process.exit(3)"',
      dir,
      { timeoutMs: 30_000 },
    );
    assert.equal(r.exitCode, 3);
    assert.equal(r.timedOut, false);
    assert.ok(r.stdoutBytes > 0);
    assert.ok(r.stderrBytes > 0);
    assert.ok(r.stdoutTail.includes("OUT-R17-AAA"), "stdout tail carries stdout content");
    assert.ok(r.stderrTail.includes("ERR-R17-BBB"), "stderr tail carries stderr content");
    assert.ok(!r.stdoutTail.includes("ERR-R17-BBB"), "streams do not cross-contaminate");
    assert.ok(!r.stderrTail.includes("OUT-R17-AAA"), "streams do not cross-contaminate");
    assert.ok(!r.stdoutTail.includes("truncated"), "small output is not marked truncated");
  } finally {
    await cleanupDir(dir);
  }
});

test("R17-T2: succeeding command with output → tail fields present but EMPTY (green stays byte-counted)", async () => {
  const dir = await makeScratchDir("wao-r17-t2-");
  try {
    const r = await runVerificationCommand(
      'node -e "process.stdout.write(\'GREEN-R17-OUT\'); process.stderr.write(\'GREEN-R17-ERR\')"',
      dir,
      { timeoutMs: 30_000 },
    );
    assert.equal(r.exitCode, 0);
    assert.ok(r.stdoutBytes > 0, "byte counts still recorded");
    assert.ok(r.stderrBytes > 0, "byte counts still recorded");
    // Fields exist (additive shape) but carry no content on success.
    assert.equal(r.stdoutTail, "", "green stdout tail must be empty");
    assert.equal(r.stderrTail, "", "green stderr tail must be empty");
  } finally {
    await cleanupDir(dir);
  }
});

test("R17-T3: output beyond the cap → bounded tail + exact truncation marker", async () => {
  const dir = await makeScratchDir("wao-r17-t3-");
  try {
    const total = 20_000;
    const r = await runVerificationCommand(
      `node -e "process.stdout.write('A'.repeat(${total})); process.exit(1)"`,
      dir,
      { timeoutMs: 30_000 },
    );
    assert.equal(r.exitCode, 1);
    assert.equal(r.stdoutBytes, total, "all bytes counted");
    const marker = `…[truncated ${total - TAIL_MAX_BYTES} bytes]`;
    assert.ok(r.stdoutTail.startsWith(`${marker}\n`), `tail must start with the exact marker; got head: ${JSON.stringify(r.stdoutTail.slice(0, 60))}`);
    const body = r.stdoutTail.slice(r.stdoutTail.indexOf("\n") + 1);
    assert.equal(Buffer.byteLength(body, "utf8"), TAIL_MAX_BYTES, "retained body is exactly the cap");
    assert.ok(/^A+$/.test(body), "the LAST bytes are retained (tail semantics)");
    assert.equal(r.stderrTail, "", "stderr had no output → empty string shape");
  } finally {
    await cleanupDir(dir);
  }
});

test("R17-T4: failing command with zero output → empty-string tails (shape stability)", async () => {
  const dir = await makeScratchDir("wao-r17-t4-");
  try {
    const r = await runVerificationCommand("node -e \"process.exit(7)\"", dir, { timeoutMs: 30_000 });
    assert.equal(r.exitCode, 7);
    assert.equal(r.stdoutBytes, 0);
    assert.equal(r.stderrBytes, 0);
    assert.equal(r.stdoutTail, "");
    assert.equal(r.stderrTail, "");
  } finally {
    await cleanupDir(dir);
  }
});

test("R17-T5: timeout retains the partial output emitted before the kill", async () => {
  const dir = await makeScratchDir("wao-r17-t5-");
  try {
    const r = await runVerificationCommand(
      'node -e "process.stdout.write(\'PARTIAL-R17\'); process.stdout.write(\'-BEFORE-KILL\'); setTimeout(()=>{},60000)"',
      dir,
      { timeoutMs: 1_500 },
    );
    assert.equal(r.timedOut, true);
    assert.equal(r.exitCode, null);
    assert.ok(r.stdoutTail.includes("PARTIAL-R17-BEFORE-KILL"),
      `partial pre-kill output must survive in the tail; got ${JSON.stringify(r.stdoutTail)}`);
  } finally {
    await cleanupDir(dir);
  }
});

// =====================================================================
// B. verifyDelivery persistence seam (_recordResult) via injected runners
// =====================================================================

test("R17-T6: fake-runner failure tails pass through verbatim into verification.results", async () => {
  const { repo, baseCommit, wtPath } = await makeRepoWithWorktree("wao-r17-t6-");
  try {
    await writeFile(join(wtPath, "src", "a.js"), "modified\n");
    const ref = makeDeliveryRef(wtPath, baseCommit, { verificationCommands: ["npm test"] });
    const result = await verifyDelivery(ref, {
      runCommand: async () => ({
        exitCode: 1, signal: null, timedOut: false, durationMs: 42,
        stdoutBytes: 3, stderrBytes: 4,
        stdoutTail: "TAP-stdout-fragment", stderrTail: "TAP-stderr-fragment",
      }),
    });
    assert.equal(result.outcome, "failed");
    assert.equal(result.failureCode, "command_failed");
    const r = result.delivery.verification.results[0];
    assert.equal(r.stdoutTail, "TAP-stdout-fragment");
    assert.equal(r.stderrTail, "TAP-stderr-fragment");
    // Additive: the pre-existing scalar facts are unchanged.
    assert.equal(r.exitCode, 1);
    assert.equal(r.stderrBytes, 4);
  } finally {
    await cleanupDir(repo);
  }
});

test("R17-T7: legacy fake runner without tail fields normalizes to empty strings (same result shape)", async () => {
  const { repo, baseCommit, wtPath } = await makeRepoWithWorktree("wao-r17-t7-");
  try {
    await writeFile(join(wtPath, "src", "a.js"), "modified\n");
    const ref = makeDeliveryRef(wtPath, baseCommit, { verificationCommands: ["npm test"] });
    const result = await verifyDelivery(ref, {
      runCommand: async () => ({ exitCode: 2, signal: null, timedOut: false, durationMs: 5, stdoutBytes: 0, stderrBytes: 9 }),
    });
    assert.equal(result.outcome, "failed");
    const r = result.delivery.verification.results[0];
    assert.equal(r.stdoutTail, "");
    assert.equal(r.stderrTail, "");
    assert.ok("stdoutTail" in r && "stderrTail" in r, "fields present even when the runner omits them");
  } finally {
    await cleanupDir(repo);
  }
});

test("R17-T8: success-shaped result with reported tails records EMPTY tails (structural green gate)", async () => {
  const { repo, baseCommit, wtPath } = await makeRepoWithWorktree("wao-r17-t8-");
  try {
    await writeFile(join(wtPath, "src", "a.js"), "modified\n");
    const ref = makeDeliveryRef(wtPath, baseCommit, { verificationCommands: ["npm test"] });
    const result = await verifyDelivery(ref, {
      runCommand: async () => ({
        exitCode: 0, signal: null, timedOut: false, durationMs: 5, stdoutBytes: 10, stderrBytes: 0,
        stdoutTail: "should-not-persist", stderrTail: "neither-should-this",
      }),
    });
    assert.equal(result.outcome, "passed");
    const r = result.delivery.verification.results[0];
    assert.equal(r.stdoutTail, "", "green result must never persist output content");
    assert.equal(r.stderrTail, "", "green result must never persist output content");
    const dumped = JSON.stringify(result);
    assert.ok(!dumped.includes("should-not-persist"), "no green output body anywhere in the result");
  } finally {
    await cleanupDir(repo);
  }
});

test("R17-T10: setup-phase failure carries tails in setupResults (same seam, phase-aware)", async () => {
  const { repo, baseCommit, wtPath } = await makeRepoWithWorktree("wao-r17-t10-");
  try {
    await writeFile(join(wtPath, "src", "a.js"), "modified\n");
    const ref = makeDeliveryRef(wtPath, baseCommit, {
      verificationCommands: ["npm test"],
      verificationSetupCommands: ["npm ci"],
    });
    const result = await verifyDelivery(ref, {
      runCommand: async () => ({
        exitCode: 1, signal: null, timedOut: false, durationMs: 7, stdoutBytes: 2, stderrBytes: 5,
        stdoutTail: "", stderrTail: "setup-err-tail",
      }),
    });
    assert.equal(result.outcome, "failed");
    assert.equal(result.failureCode, "setup_failed");
    assert.equal(result.delivery.verification.setupResults[0].stderrTail, "setup-err-tail");
    // Assertions never ran → no assertion results, no tail leakage there.
    assert.deepEqual(result.delivery.verification.results, []);
  } finally {
    await cleanupDir(repo);
  }
});

// =====================================================================
// C. Serialization path: transcript append round-trip + redaction
// =====================================================================

test("R17-T9: transcript append persists tails through JSON and exact-secret-redacts them", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-r17-t9-"));
  const SECRET_NAME = "WAO_R17_TAIL_SECRET";
  const SECRET_VALUE = "r17-tail-secret-abcdef";
  process.env[SECRET_NAME] = SECRET_VALUE;
  try {
    // The transcript's redactor snapshots process.env at construction — the
    // secret must be present BEFORE the JsonlTranscript is built.
    const transcript = new JsonlTranscript(join(dir, `${RUN_ID}.jsonl`), {
      runId: RUN_ID, agentId: "lead_agent",
    });
    const delivery = {
      schemaVersion: 1,
      kind: "git_commit",
      runId: RUN_ID,
      deliveryCommit: "d".repeat(40),
      baseCommit: "b".repeat(40),
      changedFiles: ["src/a.js"],
      verification: {
        status: "failed",
        commands: ["npm test"],
        verifiedCommit: "d".repeat(40),
        timeoutMs: 300000,
        results: [{
          index: 0,
          command: "npm test",
          exitCode: 1,
          signal: null,
          timedOut: false,
          durationMs: 722709,
          stdoutBytes: 1024,
          stderrBytes: 1150,
          stdoutTail: "",
          stderrTail: `npm error boom ${SECRET_VALUE} tail-end`,
        }],
        failureCode: "command_failed",
        failedCommandIndex: 0,
      },
    };
    await transcript.append("run.delivery_verification_failed", { delivery });
    const line = readFileSync(join(dir, `${RUN_ID}.jsonl`), "utf8").trim();
    // Round-trip: the tail field survives JSON serialization.
    const event = JSON.parse(line);
    const r = event.delivery.verification.results[0];
    assert.equal(r.durationMs, 722709);
    assert.ok(r.stderrTail.includes("npm error boom"));
    assert.ok(r.stderrTail.endsWith("tail-end"));
    // Redaction: the literal secret value is rewritten, the marker survives.
    assert.ok(!line.includes(SECRET_VALUE), "literal secret inside a tail must not hit disk");
    assert.ok(r.stderrTail.includes(`[REDACTED:${SECRET_NAME}]`), "exact-secret redactor rewrites the tail in place");
  } finally {
    delete process.env[SECRET_NAME];
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
});

// =====================================================================
// D. TD-490: TAP failure-excerpt extractor (pure unit tests)
// =====================================================================

const TAP_HEADER = "[TAP failures truncated before tail]";

test("TD-490-U1: not ok line split across chunks, CRLF endings, exact byte-offset boundary", () => {
  const ex = createTapFailureExtractor();
  // "ok 0 - filler\n" is exactly 14 bytes → the not ok line starts at offset 14.
  ex.push(Buffer.from("ok 0 - filler\n"));
  ex.push(Buffer.from("not o"));
  ex.push(Buffer.from("k 1 - split line\r\n"));
  ex.push(Buffer.from("  ---\r\n  error: bo"));
  ex.push(Buffer.from("om\r\n  ...\r\n"));
  ex.push(Buffer.from("ok 2 - fine\n"));
  ex.finish();
  ex.finish(); // idempotent

  // At dropped=14 the block starts exactly AT the retained window → not prepended.
  assert.equal(ex.renderBeforeTail(14), null, "block starting exactly at dropped is NOT excerpted");
  // At dropped=15 the block start falls in the truncated region → excerpted.
  const r15 = ex.renderBeforeTail(15);
  assert.ok(r15 !== null, "block starting below dropped IS excerpted");
  assert.ok(r15.startsWith(TAP_HEADER + "\n"), "excerpt carries the header first");
  assert.ok(r15.includes("not ok 1 - split line"), "line reassembled across chunks");
  assert.ok(r15.includes("  error: boom"), "YAML context captured with CRLF endings");
  assert.ok(r15.includes("  ..."), "YAML end line closes the block");
  assert.ok(!r15.includes("ok 2 - fine"), "trailing ok line is NOT captured");
  assert.ok(!r15.includes("ok 0 - filler"), "line before the failure is NOT captured");
  assert.ok(r15.endsWith("\n"), "excerpt ends with a newline so the marker starts its own line");
  // Small untruncated stream renders nothing.
  const fresh = createTapFailureExtractor();
  fresh.push(Buffer.from("not ok 1 - tiny\n"));
  fresh.finish();
  assert.equal(fresh.renderBeforeTail(0), null, "no truncation → no excerpt");

  // CRLF split exactly between \r and \n across chunks: terminator recognized,
  // no stray \r in the captured text, offsets still exact.
  const exSplit = createTapFailureExtractor();
  exSplit.push(Buffer.from("not ok 1 - crlf-split\r")); // \r ends the chunk…
  exSplit.push(Buffer.from("\n  ---\n  error: e\n  ...\n")); // …\n opens the next one
  exSplit.finish();
  const rSplit = exSplit.renderBeforeTail(999_999);
  assert.ok(rSplit.includes("not ok 1 - crlf-split"), "line whose \\r\\n spans two chunks is captured");
  assert.ok(!rSplit.includes("\r"), "no stray CR in the captured text");
  assert.ok(rSplit.includes("  error: e"), "context after the split CRLF is captured");
});

test("TD-490-U2: over-long single line is capped, offsets stay exact past it", () => {
  const ex = createTapFailureExtractor();
  // Line 1 content = 11 + 5000 = 5011 bytes; +\n → line 2 starts at offset 5012.
  ex.push(Buffer.from(`not ok 1 - ${"X".repeat(5000)}\nnot ok 2 - after\n`));
  ex.finish();
  const rAll = ex.renderBeforeTail(999_999);
  assert.ok(rAll.includes("not ok 2 - after"), "line after the long line still captured");
  // Retained head is capped at TAP_EXCERPT_LINE_MAX_BYTES (incl. the 11-byte prefix);
  // the dropped tail is counted and noted instead of being held in memory.
  assert.ok(
    !rAll.includes("X".repeat(TAP_EXCERPT_LINE_MAX_BYTES - "not ok 1 - ".length + 1)),
    "single line retained head is capped",
  );
  assert.ok(rAll.includes(` …[+${11 + 5000 - TAP_EXCERPT_LINE_MAX_BYTES} bytes]`), "dropped line bytes are noted");
  // Byte offsets survive the per-line cap: line 2 starts exactly at 5012.
  const rAtBoundary = ex.renderBeforeTail(5012);
  assert.ok(rAtBoundary.includes("not ok 1 -"), "long line start is in the truncated region");
  assert.ok(!rAtBoundary.includes("not ok 2 - after"), "line 2 starts exactly AT dropped → excluded");
  assert.ok(ex.renderBeforeTail(5013).includes("not ok 2 - after"), "line 2 is excerpted once dropped passes its start");
});

test("TD-490-U3: total byte budget is strict; clipped block carries the clip note", () => {
  const ex = createTapFailureExtractor();
  const parts = [];
  for (let b = 1; b <= 60; b++) parts.push(`not ok ${b} - f\n  e: ${"y".repeat(500)}`);
  ex.push(Buffer.from(parts.join("\n") + "\n"));
  ex.finish();
  const r = ex.renderBeforeTail(999_999);
  assert.ok(r !== null);
  const kept = (r.match(/not ok \d+/g) || []).length;
  assert.ok(kept >= 1 && kept <= FAILURE_EXCERPT_MAX_BLOCKS, "kept block count within the block cap");
  assert.ok(r.includes(`…[more failures omitted: ${60 - kept}]`), "omission notice carries the exact omitted count");
  assert.ok(r.includes("…[excerpt truncated]"), "the block that crossed the budget is clipped with a note");
  // Blocks + their join newlines never exceed the excerpt budget (header and
  // omission notice sit on top of it, same convention as the truncation marker).
  const body = r.slice(TAP_HEADER.length + 1); // drop header line
  const noteIdx = body.indexOf("\n…[more failures omitted");
  const blocksOnly = body.slice(0, noteIdx >= 0 ? noteIdx : body.length - 1);
  const bytes = Buffer.byteLength(blocksOnly, "utf8");
  assert.ok(bytes <= FAILURE_EXCERPT_MAX_BYTES, `blocks stay within the budget; got ${bytes}`);
  assert.ok(bytes >= FAILURE_EXCERPT_MAX_BYTES - 1000, "budget is actually used, not under-collected");
});

test("TD-490-U4: block-count cap → exactly FAILURE_EXCERPT_MAX_BLOCKS kept, rest counted", () => {
  const ex = createTapFailureExtractor();
  const lines = [];
  for (let i = 1; i <= 40; i++) lines.push(`not ok ${i} - failure`);
  ex.push(Buffer.from(lines.join("\n") + "\n"));
  ex.finish();
  const r = ex.renderBeforeTail(999_999);
  assert.equal((r.match(/not ok \d+/g) || []).length, FAILURE_EXCERPT_MAX_BLOCKS, "kept is exactly the block cap");
  assert.ok(r.includes("…[more failures omitted: 20]"), "remaining 40-20 blocks counted as omitted");
  // Regional filtering only changes kept, not the global omitted count.
  const rSmall = ex.renderBeforeTail(5);
  assert.equal((rSmall.match(/not ok \d+/g) || []).length, 1, "only the block starting below dropped is kept");
  assert.ok(rSmall.includes("…[more failures omitted: 20]"), "omitted count is the cap-level count");
});

// =====================================================================
// E. TD-490: end-to-end through the real runner (and verifyDelivery)
// =====================================================================

test("TD-490-T1: TAP failures pushed out of the tail window are excerpted above the marker (both streams)", async () => {
  const dir = await makeScratchDir("wao-td490-t1-");
  try {
    // Child construction MUST mirror TAP_T1 byte-for-byte (see comment below).
    const cmd = `node -e "const fail=['not ok 12 - first-failure','  ---','  error: first-failure-diagnostics','  ...','not ok 19 - second-failure','  ---','  error: second-failure-diagnostics','  ...'].join('\\n')+'\\n'; const ok=[]; for(let i=0;i<150;i++){ok.push('ok '+(i+3)+' - green-'+'x'.repeat(48));} const s=fail+ok.join('\\n')+'\\n'; process.stdout.write(s); process.stderr.write(s); process.exit(1)"`;
    // Parent-side mirror of the child construction (byte-for-byte).
    const TAP_T1 = [
      "not ok 12 - first-failure",
      "  ---",
      "  error: first-failure-diagnostics",
      "  ...",
      "not ok 19 - second-failure",
      "  ---",
      "  error: second-failure-diagnostics",
      "  ...",
      ...Array.from({ length: 150 }, (_, i) => `ok ${i + 3} - green-${"x".repeat(48)}`),
    ].join("\n") + "\n";
    const total = Buffer.byteLength(TAP_T1, "utf8");
    assert.ok(total > TAIL_MAX_BYTES, "fixture must actually truncate");
    const r = await runVerificationCommand(cmd, dir, { timeoutMs: 30_000 });
    assert.equal(r.exitCode, 1);
    assert.equal(r.stdoutBytes, total, "byte counts unchanged by excerpting");
    const marker = `…[truncated ${total - TAIL_MAX_BYTES} bytes]\n`;
    const markerIdx = r.stdoutTail.indexOf(marker);
    assert.ok(markerIdx > 0, "exact truncation marker still present");
    assert.ok(r.stdoutTail.startsWith(TAP_HEADER + "\n"), "excerpt header comes first");
    for (const needle of [
      "not ok 12 - first-failure",
      "  error: first-failure-diagnostics",
      "not ok 19 - second-failure",
      "  error: second-failure-diagnostics",
      "  ...",
    ]) {
      const idx = r.stdoutTail.indexOf(needle);
      assert.ok(idx > 0 && idx < markerIdx, `excerpt carries ${JSON.stringify(needle)} before the marker`);
    }
    const body = r.stdoutTail.slice(markerIdx + marker.length);
    assert.equal(Buffer.byteLength(body, "utf8"), TAIL_MAX_BYTES, "retained window stays exactly the cap");
    assert.ok(!body.includes(TAP_HEADER), "tail body is raw stream bytes");
    // stderr is extracted independently by its own per-stream extractor.
    assert.ok(r.stderrTail.startsWith(TAP_HEADER + "\n"), "stderr carries its own excerpt");
    assert.ok(r.stderrTail.includes("  error: second-failure-diagnostics"), "stderr excerpt carries the diagnostics");
  } finally {
    await cleanupDir(dir);
  }
});

test("TD-490-T2: failures entirely inside the retained window are NOT duplicated above the marker", async () => {
  const dir = await makeScratchDir("wao-td490-t2-");
  try {
    const cmd = `node -e "const s='p'.repeat(12000)+'\\n'+'not ok 99 - tail-failure\\n  ---\\n  error: tail-failure-diagnostics\\n  ...\\n'; process.stdout.write(s); process.exit(1)"`;
    const total = Buffer.byteLength("p".repeat(12000) + "\nnot ok 99 - tail-failure\n  ---\n  error: tail-failure-diagnostics\n  ...\n", "utf8");
    const r = await runVerificationCommand(cmd, dir, { timeoutMs: 30_000 });
    assert.equal(r.exitCode, 1);
    const marker = `…[truncated ${total - TAIL_MAX_BYTES} bytes]\n`;
    assert.ok(r.stdoutTail.startsWith(marker), "tail unchanged: exact marker, no excerpt header");
    assert.ok(!r.stdoutTail.includes(TAP_HEADER), "no excerpt when the not ok start is inside the retained window");
    const body = r.stdoutTail.slice(r.stdoutTail.indexOf("\n") + 1);
    assert.equal(Buffer.byteLength(body, "utf8"), TAIL_MAX_BYTES, "retained window byte-exact (R17-T3 contract holds)");
    assert.ok(body.includes("not ok 99 - tail-failure"), "tail-window failure stays readable in the window");
  } finally {
    await cleanupDir(dir);
  }
});

test("TD-490-T3: 200 truncated failures → block cap, omission notice, bounded excerpt", async () => {
  const dir = await makeScratchDir("wao-td490-t3-");
  try {
    const cmd = `node -e "const parts=[]; for(let i=1;i<=200;i++){parts.push('not ok '+i+' - failure-'+i);} for(let i=0;i<200;i++){parts.push('ok '+(i+201)+' - green-'+'x'.repeat(40));} process.stdout.write(parts.join('\\n')+'\\n'); process.exit(1)"`;
    const parentParts = [];
    for (let i = 1; i <= 200; i++) parentParts.push(`not ok ${i} - failure-${i}`);
    for (let i = 0; i < 200; i++) parentParts.push(`ok ${i + 201} - green-${"x".repeat(40)}`);
    const total = Buffer.byteLength(parentParts.join("\n") + "\n", "utf8");
    const r = await runVerificationCommand(cmd, dir, { timeoutMs: 30_000 });
    assert.equal(r.exitCode, 1);
    const markerIdx = r.stdoutTail.indexOf("…[truncated ");
    assert.ok(markerIdx > 0, "truncation marker present");
    const excerpt = r.stdoutTail.slice(0, markerIdx);
    assert.ok(excerpt.startsWith(TAP_HEADER + "\n"), "excerpt header first");
    const noteLine = "…[more failures omitted: 180]";
    assert.ok(excerpt.endsWith(noteLine + "\n"), `omission notice counts 200-${FAILURE_EXCERPT_MAX_BLOCKS}`);
    const kept = (excerpt.match(/not ok \d+/g) || []).length;
    assert.equal(kept, FAILURE_EXCERPT_MAX_BLOCKS, "kept blocks are exactly the cap");
    const blocksOnly = excerpt.slice(TAP_HEADER.length + 1, excerpt.length - noteLine.length - 1);
    assert.ok(
      Buffer.byteLength(blocksOnly, "utf8") <= FAILURE_EXCERPT_MAX_BYTES,
      "excerpt blocks stay within the byte budget",
    );
    const body = r.stdoutTail.slice(r.stdoutTail.indexOf("\n", markerIdx) + 1);
    assert.equal(Buffer.byteLength(body, "utf8"), TAIL_MAX_BYTES, "retained window byte-exact");
  } finally {
    await cleanupDir(dir);
  }
});

test("TD-490-T4: green command printing `not ok` text → tails stay empty (green-no-tail holds)", async () => {
  const dir = await makeScratchDir("wao-td490-t4-");
  try {
    const r = await runVerificationCommand(
      `node -e "console.log('not ok 1 - fake-failure-printed-on-green'); process.exit(0)"`,
      dir,
      { timeoutMs: 30_000 },
    );
    assert.equal(r.exitCode, 0);
    assert.ok(r.stdoutBytes > 0, "bytes still counted");
    assert.equal(r.stdoutTail, "", "green stdout tail must stay empty");
    assert.equal(r.stderrTail, "", "green stderr tail must stay empty");
  } finally {
    await cleanupDir(dir);
  }
});

test("TD-490-T5: excerpt survives verifyDelivery into results and its literal secret is redacted on disk", async () => {
  const SECRET_NAME = "WAO_TD490_SECRET";
  const SECRET_VALUE = "td490-leak-secret-xyzzy";
  process.env[SECRET_NAME] = SECRET_VALUE; // must precede JsonlTranscript construction (redactor snapshot)
  const { repo, baseCommit, wtPath } = await makeRepoWithWorktree("wao-td490-t5-");
  let transcriptDir = null;
  try {
    await writeFile(join(wtPath, "src", "a.js"), "modified\n");
    const cmd = `node -e "const v=process.env.WAO_TD490_SECRET; const fail='not ok 1 - leak\\n  ---\\n  error: token '+v+'\\n  ...\\n'; const ok=[]; for(let i=0;i<150;i++){ok.push('ok line-'+i+' '+'x'.repeat(50));} process.stdout.write(fail+ok.join('\\n')+'\\n'); process.exit(1)"`;
    const ref = makeDeliveryRef(wtPath, baseCommit, { verificationCommands: [cmd] });
    const result = await verifyDelivery(ref, { timeoutMs: 60_000 });
    assert.equal(result.outcome, "failed");
    assert.equal(result.failureCode, "command_failed");
    const r = result.delivery.verification.results[0];
    assert.ok(r.stdoutTail.startsWith(TAP_HEADER + "\n"), "excerpt rides the persisted result");
    assert.ok(r.stdoutTail.includes(`error: token ${SECRET_VALUE}`), "literal secret present pre-persistence");
    transcriptDir = await mkdtemp(join(tmpdir(), "wao-td490-t5-tr-"));
    const transcript = new JsonlTranscript(join(transcriptDir, `${RUN_ID}.jsonl`), {
      runId: RUN_ID, agentId: "lead_agent",
    });
    await transcript.append("run.delivery_verification_failed", { delivery: result.delivery });
    const line = readFileSync(join(transcriptDir, `${RUN_ID}.jsonl`), "utf8").trim();
    const event = JSON.parse(line);
    const tail = event.delivery.verification.results[0].stdoutTail;
    assert.ok(!line.includes(SECRET_VALUE), "literal secret inside the excerpt must not hit disk");
    assert.ok(tail.includes(`[REDACTED:${SECRET_NAME}]`), "excerpt content is redacted in place");
    assert.ok(tail.includes(TAP_HEADER + "\n"), "excerpt header survives serialization");
  } finally {
    delete process.env[SECRET_NAME];
    if (transcriptDir) {
      try { rmSync(transcriptDir, { recursive: true, force: true }); } catch { /* best effort */ }
    }
    await cleanupDir(repo);
  }
});
