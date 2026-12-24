import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { tmpdir } from "node:os";

import { listRuns } from "../../src/application/runList.js";

// M12-16 (Package B): the per-history Git-proof latency is REMOVED causally.
// The authorized root is proved exactly once (construction). Per-run ownership
// identity is canonical-path equality with that proof — an absolute cwd whose
// realpath resolves to the same canonical directory is already the identical
// proven workspace, so no per-run Git subprocess can add identity information.
// These tests prove the absence of per-run Git with spies (the Git-proof
// function is the ONLY process-spawning entry point), not with a loose
// wall-clock threshold, and no second cache/index/sidecar is created.

// Distinct RAW spellings of the same proven directory. Production realpathSync
// resolves each of these to ONE canonical identity; the injectable double
// mirrors realpathSync for the fixture spellings. The spellings must be absolute
// on the running OS (the verifier rejects relative cwds before canonicalizing).
const WINDOWS = process.platform === "win32";
const ALIAS_CWDS = WINDOWS
  ? ["C:\\Target\\Repo", "C:\\TARGET\\REPO", "C:\\target\\repo", "C:/Target/Repo", "C:/TARGET/REPO/", "C:\\Target\\Repo\\"]
  : ["/Target/Repo", "/TARGET/REPO", "/target/repo", "/Target/Repo/", "/TARGET/REPO/", "/Target/Repo//"];
const [REPO, REPO_UPPER] = ALIAS_CWDS;
const OTHER = WINDOWS ? "D:\\Other\\Repo" : "/Other/Repo";
const MISSING = WINDOWS ? "C:\\Missing\\Repo" : "/Missing/Repo";
const canonicalOf = (path) => path.replace(/[\\/]+$/, "").replace(/\\/g, "/");

// Git-proof spy: the ONLY legal call is the authorized root at construction.
function authorizedOnlyProve(proofCalls, authorizedRoot) {
  return (path) => {
    proofCalls.push(path);
    if (path === authorizedRoot) {
      return { root: canonicalOf(REPO), gitHead: "a".repeat(40), dirty: false };
    }
    throw new Error("probe sentinel: per-run Git proof must not happen");
  };
}

// Canonicalization double mirroring realpathSync for the fixtures: same-directory
// spellings (case, separators, trailing separators) → one canonical identity;
// a foreign directory → its own identity; everything else → unrealpathable.
function fixtureCanonicalizer(canonicalCalls) {
  return (path) => {
    canonicalCalls.push(path);
    const norm = canonicalOf(path).toLowerCase();
    if (norm === canonicalOf(REPO).toLowerCase()) return canonicalOf(REPO);
    if (norm === canonicalOf(OTHER).toLowerCase()) return canonicalOf(OTHER);
    throw new Error("unrealpathable probe sentinel");
  };
}

function runEvents(runId, cwd, ts) {
  return [
    { type: "run.started", runId, agentId: "coder_low", ts, seq: 1 },
    { type: "run.background_submitted", runId, agentId: "coder_low", cwd, ts, seq: 2 },
    {
      type: "run.state_change",
      runId,
      agentId: "coder_low",
      from: "running",
      to: "completed",
      ts,
      seq: 3,
    },
  ];
}

test("M12-5-RED-01: one list query creates one workspace verifier and reuses it for every run", async () => {
  const runDir = mkdtempSync(join(tmpdir(), "wao-m125-list-"));
  const runIds = [
    "run_20260729170000001alpha",
    "run_20260729170000002bravo",
    "run_20260729170000003charlie",
  ];
  const eventsByFile = new Map();
  try {
    runIds.forEach((runId, index) => {
      const file = `${runId}.jsonl`;
      writeFileSync(join(runDir, file), "", "utf8");
      eventsByFile.set(
        file,
        runEvents(runId, REPO, `2026-07-29T17:00:0${index}.000Z`),
      );
    });

    let factoryCalls = 0;
    let verifierCalls = 0;
    const result = await listRuns({
      runDir,
      authorizedWorkspaceRoot: REPO,
      knownAgentIds: ["coder_low"],
      readTranscriptFn: async (filePath) => eventsByFile.get(basename(filePath)),
      createWorkspaceVerifierFn: (authorizedRoot) => {
        factoryCalls += 1;
        assert.equal(authorizedRoot, REPO);
        return (events) => {
          verifierCalls += 1;
          assert.equal(events[1].cwd, authorizedRoot);
          return { authorized: true, ownershipCwd: events[1].cwd };
        };
      },
    });

    assert.equal(factoryCalls, 1);
    assert.equal(verifierCalls, 3);
    assert.equal(result.matchedCount, 3);
    assert.deepEqual(result.runs.map((run) => run.runId), runIds.toReversed());
  } finally {
    rmSync(runDir, { recursive: true, force: true });
  }
});

test("M12-5-RED-02: verifier proves the authorized root once; ownership identity comes from canonical path equality, never Git", async () => {
  const ownership = await import("../../src/application/runWorkspaceOwnership.js");
  assert.equal(typeof ownership.createRunWorkspaceVerifier, "function");

  const proofCalls = [];
  const canonicalCalls = [];
  const verify = ownership.createRunWorkspaceVerifier(REPO, {
    proveWorkspaceFn: authorizedOnlyProve(proofCalls, REPO),
    canonicalizeWorkspacePathFn: fixtureCanonicalizer(canonicalCalls),
  });
  // Same-directory ALIAS (different casing): accepted via canonical identity —
  // the identical proven workspace, no second Git proof.
  const first = runEvents("run_20260729170000004delta", REPO_UPPER, "2026-07-29T17:00:04.000Z");
  const second = runEvents("run_20260729170000005echo", REPO_UPPER, "2026-07-29T17:00:05.000Z");

  assert.equal(verify(first).authorized, true);
  assert.equal(verify(second).authorized, true);
  assert.deepEqual(proofCalls, [REPO], "the ONLY Git proof is the authorized root at construction");
  assert.deepEqual(canonicalCalls, [REPO_UPPER], "the alias is canonicalized once, not per run");

  // A DIFFERENT canonical identity still fails closed — and still spawns no Git.
  const crossWorkspace = runEvents(
    "run_20260729170000006foxtrot",
    OTHER,
    "2026-07-29T17:00:06.000Z",
  );
  assert.throws(() => verify(crossWorkspace), /workspace mismatch/);
  assert.deepEqual(proofCalls, [REPO], "fail-closed mismatch never spawns Git");
  assert.deepEqual(canonicalCalls, [REPO_UPPER, OTHER]);
});

test("M12-5-RED-03: cached verifier keeps missing, malformed, and ambiguous ownership fail-closed", async () => {
  const ownership = await import("../../src/application/runWorkspaceOwnership.js");
  assert.equal(typeof ownership.createRunWorkspaceVerifier, "function");

  const proofCalls = [];
  const verify = ownership.createRunWorkspaceVerifier(REPO, {
    proveWorkspaceFn: authorizedOnlyProve(proofCalls, REPO),
    canonicalizeWorkspacePathFn: fixtureCanonicalizer([]),
  });

  assert.throws(() => verify([]), /missing ownership/);
  assert.throws(
    () => verify([{ type: "run.background_submitted", cwd: "" }]),
    /malformed ownership/,
  );
  assert.throws(
    () => verify([
      { type: "run.background_submitted", cwd: REPO },
      { type: "run.background_submitted", cwd: REPO },
    ]),
    /ambiguous ownership/,
  );
  assert.deepEqual(proofCalls, [REPO], "fail-closed facts never reach Git");
});

test("M12-5-RED-04: repeated unrealpathable ownership cwd is canonicalized once and remains fail-closed", async () => {
  const ownership = await import("../../src/application/runWorkspaceOwnership.js");
  const proofCalls = [];
  const canonicalCalls = [];
  const verify = ownership.createRunWorkspaceVerifier(REPO, {
    proveWorkspaceFn: authorizedOnlyProve(proofCalls, REPO),
    canonicalizeWorkspacePathFn: (path) => {
      canonicalCalls.push(path);
      if (path === MISSING) throw new Error("unrealpathable probe sentinel");
      return canonicalOf(REPO);
    },
  });
  const events = runEvents(
    "run_20260729170000007golf",
    MISSING,
    "2026-07-29T17:00:07.000Z",
  );

  assert.throws(() => verify(events), /unprovable ownership workspace/);
  assert.throws(() => verify(events), /unprovable ownership workspace/);
  assert.deepEqual(proofCalls, [REPO], "an unrealpathable cwd never reaches Git");
  assert.deepEqual(canonicalCalls, [MISSING], "the unrealpathable cwd is canonicalized exactly once");
});

test("M12-16-LAT-01: many runs with distinct raw cwds cause exactly ONE Git proof — zero per-run Git processes", async () => {
  const ownership = await import("../../src/application/runWorkspaceOwnership.js");
  const AUTHORIZED = REPO;
  const proofCalls = [];
  const canonicalCalls = [];
  const verify = ownership.createRunWorkspaceVerifier(AUTHORIZED, {
    proveWorkspaceFn: authorizedOnlyProve(proofCalls, AUTHORIZED),
    canonicalizeWorkspacePathFn: fixtureCanonicalizer(canonicalCalls),
  });

  const runIds = Array.from({ length: 36 }, (_, i) => `run_20260729170${String(i).padStart(3, "0")}m1216`);
  for (let i = 0; i < runIds.length; i++) {
    const events = runEvents(runIds[i], ALIAS_CWDS[i % ALIAS_CWDS.length], `2026-07-29T17:${String(i).padStart(2, "0")}.000Z`);
    assert.equal(verify(events, runIds[i]).authorized, true, `run ${runIds[i]}`);
  }
  assert.deepEqual(proofCalls, [AUTHORIZED], "the ONLY Git proof is the authorized root at construction");
  assert.equal(canonicalCalls.length, ALIAS_CWDS.length, "one canonicalization per DISTINCT raw cwd, not per run");

  // Repeat pass over the same runs: the raw-cwd cache means ZERO additional
  // canonicalization AND ZERO additional Git — the per-history cost is one
  // in-process canonicalization per distinct spelling, paid once.
  for (let i = 0; i < runIds.length; i++) {
    const events = runEvents(runIds[i], ALIAS_CWDS[i % ALIAS_CWDS.length], `2026-07-29T18:${String(i).padStart(2, "0")}.000Z`);
    assert.equal(verify(events, runIds[i]).authorized, true, `repeat run ${runIds[i]}`);
  }
  assert.deepEqual(proofCalls, [AUTHORIZED], "repeat pass: still no per-run Git");
  assert.equal(canonicalCalls.length, ALIAS_CWDS.length, "repeat pass: raw cwds canonicalized once in the verifier lifetime");

  // A foreign canonical identity still fails closed — with no Git either.
  const foreign = runEvents("run_20260729170999m1216zulu", OTHER, "2026-07-29T17:99:00.000Z");
  assert.throws(() => verify(foreign, "run_20260729170999m1216zulu"), /workspace mismatch/);
  assert.deepEqual(proofCalls, [AUTHORIZED], "fail-closed mismatch never spawns Git");
});

test("M12-16-LAT-02: runs_list over 40 runs with distinct raw cwds performs ZERO per-run Git proofs", async () => {
  const ownership = await import("../../src/application/runWorkspaceOwnership.js");
  const runDir = mkdtempSync(join(tmpdir(), "wao-m1216-lat-"));
  const AUTHORIZED = REPO;
  const proofCalls = [];
  const canonicalCalls = [];
  const runIds = Array.from({ length: 40 }, (_, i) => `run_2026072917000${String(i).padStart(2, "0")}nov${i}`);
  const foreignId = "run_20260729170099zulu";
  const eventsByFile = new Map();
  try {
    for (const id of [...runIds, foreignId]) writeFileSync(join(runDir, `${id}.jsonl`), "", "utf8");
    runIds.forEach((runId, i) => {
      eventsByFile.set(
        `${runId}.jsonl`,
        runEvents(runId, ALIAS_CWDS[i % ALIAS_CWDS.length], `2026-07-29T17:${String(i).padStart(2, "0")}.000Z`),
      );
    });
    eventsByFile.set(`${foreignId}.jsonl`, runEvents(foreignId, OTHER, "2026-07-29T17:59:00.000Z"));

    const result = await listRuns({
      runDir,
      authorizedWorkspaceRoot: AUTHORIZED,
      knownAgentIds: ["coder_low"],
      readTranscriptFn: async (filePath) => eventsByFile.get(basename(filePath)),
      createWorkspaceVerifierFn: (root) => ownership.createRunWorkspaceVerifier(root, {
        proveWorkspaceFn: authorizedOnlyProve(proofCalls, AUTHORIZED),
        canonicalizeWorkspacePathFn: fixtureCanonicalizer(canonicalCalls),
      }),
    });

    assert.equal(result.matchedCount, runIds.length, "all in-workspace runs matched");
    assert.ok(!result.runs.some((r) => r.runId === foreignId), "foreign-workspace run excluded");
    assert.deepEqual(proofCalls, [AUTHORIZED], "the whole inventory scan spawns exactly ONE Git proof (authorized root)");
    // 40 runs + 1 foreign run → exactly ONE canonicalization per DISTINCT raw
    // spelling (6 same-directory aliases + the foreign cwd = 7), never per run.
    const distinctCwds = [...ALIAS_CWDS, OTHER];
    assert.equal(canonicalCalls.length, distinctCwds.length, "no per-run canonicalization");
    for (const cwd of distinctCwds) {
      assert.equal(
        canonicalCalls.filter((c) => c === cwd).length,
        1,
        `raw cwd canonicalized exactly once across the full history: ${cwd}`,
      );
    }
  } finally {
    rmSync(runDir, { recursive: true, force: true });
  }
});

// The default listing (MCP runs_list / CLI) scans the full inventory and
// reports unresolvedCount. 145a: the old dashboard-only quick scope was retired
// with the legacy Owner UI, so this is now the only listing path.
test("M12-20-LAT-02: the full inventory is scanned and reports unresolvedCount", async () => {
  const ownership = await import("../../src/application/runWorkspaceOwnership.js");
  const runDir = mkdtempSync(join(tmpdir(), "wao-m1220-def-"));
  const AUTHORIZED = REPO;
  const ids = [
    "run_20260801000000001def",
    "run_20260801000000002def",
    "run_20260801000000003def",
  ];
  const eventsByFile = new Map();
  try {
    ids.forEach((runId, i) => {
      writeFileSync(join(runDir, `${runId}.jsonl`), "", "utf8");
      eventsByFile.set(`${runId}.jsonl`, runEvents(runId, AUTHORIZED, `2026-08-01T00:00:0${i}.000Z`));
    });
    const reads = [];
    const result = await listRuns({
      runDir,
      authorizedWorkspaceRoot: AUTHORIZED,
      knownAgentIds: ["coder_low"],
      nowMs: 1_700_000_000_000,
      readTranscriptFn: async (filePath) => { reads.push(basename(filePath)); return eventsByFile.get(basename(filePath)); },
      createWorkspaceVerifierFn: (root) => ownership.createRunWorkspaceVerifier(root, {
        proveWorkspaceFn: authorizedOnlyProve([], AUTHORIZED),
        canonicalizeWorkspacePathFn: fixtureCanonicalizer([]),
      }),
    });
    assert.equal(reads.length, ids.length, "the listing reads EVERY transcript (full inventory)");
    assert.equal(result.matchedCount, ids.length);
    assert.equal(typeof result.unresolvedCount, "number", "the listing reports the full-scan unresolvedCount");
  } finally {
    rmSync(runDir, { recursive: true, force: true });
  }
});
