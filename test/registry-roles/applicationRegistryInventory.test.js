// test/applicationRegistryInventory.test.js
//
// M9-0: registry inventory application service — TDD tests.
//
// Proves that CLI can delegate to a shared, console-free, argv-free,
// MCP-free application service for registry inventory.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  getRegistryInventory,
  getRegistryInventoryWithIssues,
  projectRegistryIssues,
  normalizeInventoryResult,
  REGISTRY_ISSUES_CAP,
  REGISTRY_ISSUE_CODES,
} from "../../src/application/registryInventory.js";
// TD-283：暂停映射是句柄的一部分（车道信息唯一合成入口）——测试直接造夹具句柄。
import { registryFromDoc } from "../../src/registry.js";

// ===== Helpers =====

function makeRegistry(dir, agents) {
  const registryPath = join(dir, "agents.json");
  writeFileSync(registryPath, JSON.stringify({ agents }), "utf8");
  return registryPath;
}

function makeSummary(dir, workers) {
  const runDir = join(dir, "runs");
  mkdirSync(runDir, { recursive: true });
  writeFileSync(join(runDir, "reliability-summary.json"), JSON.stringify({ workers }), "utf8");
  return runDir;
}

function cleanupDir(dir) {
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
}

// ===== Tests =====

test("M9-0-01: summary exists → correctly merges certification status", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m90-01-"));
  try {
    const registryPath = makeRegistry(dir, {
      coder_hq: { backend: "claude-code", cwd: dir, model: { id: "glm-5.2" } },
      researcher: { backend: "claude-code", cwd: dir, model: { id: "deepseek-v4-flash" } },
    });
    const runDir = makeSummary(dir, {
      coder_hq: { status: "certified" },
      researcher: { status: "conditional" },
    });

    const result = await getRegistryInventory({ registryPath, runDir });
    assert.equal(result.length, 2);
    const hq = result.find((a) => a.id === "coder_hq");
    const res = result.find((a) => a.id === "researcher");
    assert.equal(hq.certification, "certified");
    assert.equal(res.certification, "conditional");
    assert.equal(hq.backend, "claude-code");
    assert.equal(hq.model, "glm-5.2");
  } finally {
    cleanupDir(dir);
  }
});

test("M9-0-02: summary missing → certification is null", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m90-02-"));
  try {
    const registryPath = makeRegistry(dir, {
      coder_hq: { backend: "claude-code", cwd: dir, model: { id: "glm-5.2" } },
    });
    // No summary file, runDir points to empty dir
    const runDir = join(dir, "runs");
    mkdirSync(runDir, { recursive: true });

    const result = await getRegistryInventory({ registryPath, runDir });
    assert.equal(result.length, 1);
    assert.equal(result[0].certification, null);
  } finally {
    cleanupDir(dir);
  }
});

test("M9-0-03: summary corrupted JSON → certification is null", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m90-03-"));
  try {
    const registryPath = makeRegistry(dir, {
      coder_hq: { backend: "claude-code", cwd: dir, model: { id: "glm-5.2" } },
    });
    const runDir = join(dir, "runs");
    mkdirSync(runDir, { recursive: true });
    writeFileSync(join(runDir, "reliability-summary.json"), "{ not valid json }", "utf8");

    const result = await getRegistryInventory({ registryPath, runDir });
    assert.equal(result.length, 1);
    assert.equal(result[0].certification, null);
  } finally {
    cleanupDir(dir);
  }
});

test("M9-0-04: explicit model and process backend (default) fallback", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m90-04-"));
  try {
    const registryPath = makeRegistry(dir, {
      coder_hq: { backend: "claude-code", cwd: dir, model: { id: "glm-5.2" } },
      coder_mm: { backend: "codex", cwd: dir },
      tester: { backend: "codex", cwd: dir, args: [] },
    });
    const runDir = join(dir, "runs");
    mkdirSync(runDir, { recursive: true });

    const result = await getRegistryInventory({ registryPath, runDir });
    const hq = result.find((a) => a.id === "coder_hq");
    const mm = result.find((a) => a.id === "coder_mm");
    const tester = result.find((a) => a.id === "tester");
    assert.equal(hq.model, "glm-5.2", "explicit model from --model arg");
    assert.equal(mm.model, "(default)", "codex with no model → (default)");
    assert.equal(tester.model, "(default)", "codex with no model → (default)");
  } finally {
    cleanupDir(dir);
  }
});

test("M9-0-05: service returns structured data and does not write to console", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m90-05-"));
  try {
    const registryPath = makeRegistry(dir, {
      coder_hq: { backend: "claude-code", cwd: dir, model: { id: "glm-5.2" } },
    });
    const runDir = makeSummary(dir, { coder_hq: { status: "certified" } });

    // Capture console.log to prove the service doesn't write
    const logs = [];
    const origLog = console.log;
    console.log = (...a) => { logs.push(a); };
    try {
      const result = await getRegistryInventory({ registryPath, runDir });
      assert.equal(logs.length, 0, "service must not write to console");
      assert.ok(Array.isArray(result));
      assert.ok(result[0].id);
      assert.ok(result[0].backend);
      assert.ok("model" in result[0]);
      assert.ok("certification" in result[0]);
      assert.ok("cwd" in result[0]);
    } finally {
      console.log = origLog;
    }
  } finally {
    cleanupDir(dir);
  }
});

test("M9-0-06: agent in registry but not in summary → certification null", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m90-06-"));
  try {
    const registryPath = makeRegistry(dir, {
      coder_hq: { backend: "claude-code", cwd: dir, model: { id: "glm-5.2" } },
      auditor: { backend: "claude-code", cwd: dir, model: { id: "opus" } },
    });
    const runDir = makeSummary(dir, {
      coder_hq: { status: "certified" },
      // auditor not in summary
    });

    const result = await getRegistryInventory({ registryPath, runDir });
    const auditor = result.find((a) => a.id === "auditor");
    assert.equal(auditor.certification, null, "agent not in summary → null");
  } finally {
    cleanupDir(dir);
  }
});

test("M9-0-06b: certification is not inherited after backend or model changes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m90-06b-"));
  try {
    const registryPath = makeRegistry(dir, {
      coder_low: {
        backend: "deepseek-acp",
        cwd: dir,
        credentialEnv: "DEEPSEEK_API_KEY",
        model: { id: "deepseek-v4-flash" },
      },
    });
    const runDir = makeSummary(dir, {
      coder_low: {
        status: "certified",
        backend: "claude-code",
        modelId: "deepseek-v4-flash",
      },
    });

    const [result] = await getRegistryInventory({ registryPath, runDir });
    assert.equal(result.certification, null);
  } finally {
    cleanupDir(dir);
  }
});

test("M9-0-07: fake dependency injection — no real filesystem touched", async () => {
  let readRegistryCalled = false;
  let readFileCalled = false;

  // Fake readRegistry returns an in-memory registry — no file read
  const fakeReadRegistry = async () => {
    readRegistryCalled = true;
    return {
      listAgents() {
        return [
          { id: "coder_hq", backend: "claude-code", cwd: "/fake", model: { id: "glm-5.2" } },
          { id: "researcher", backend: "claude-code", cwd: "/fake", model: { id: "opus" } },
        ];
      },
      getAgent(id) { throw new Error(`not implemented for fake: ${id}`); },
    };
  };

  // Fake readFile returns in-memory reliability summary — no file read
  const fakeReadFile = async () => {
    readFileCalled = true;
    return JSON.stringify({
      workers: {
        coder_hq: { status: "certified" },
      },
    });
  };

  const result = await getRegistryInventory({
    registryPath: "/nonexistent/registry.json",
    runDir: "/nonexistent/runs",
    readRegistryFn: fakeReadRegistry,
    readFileFn: fakeReadFile,
  });

  assert.ok(readRegistryCalled, "fake readRegistry was called (not real filesystem)");
  assert.ok(readFileCalled, "fake readFile was called for summary");

  assert.equal(result.length, 2);
  const hq = result.find((a) => a.id === "coder_hq");
  const res = result.find((a) => a.id === "researcher");
  assert.equal(hq.certification, "certified", "certification merged from fake summary");
  assert.equal(res.certification, null, "agent not in fake summary → null");
  assert.equal(hq.model, "glm-5.2");
});

// ===== Boundary test: src/application must not import from src/commands =====

test("M9-0-BOUNDARY: src/application must not import from src/commands", async () => {
  const { readdir, readFile } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const appDir = join(process.cwd(), "src", "application");

  let files;
  try {
    files = await readdir(appDir);
  } catch {
    // Directory doesn't exist yet — skip
    return;
  }

  const jsFiles = files.filter((f) => f.endsWith(".js"));
  assert.ok(jsFiles.length > 0, "src/application should have at least one .js file");

  for (const file of jsFiles) {
    const content = await readFile(join(appDir, file), "utf8");
    // Check for any import path that references commands/
    const importLines = content.split("\n").filter((l) => l.trim().startsWith("import"));
    for (const line of importLines) {
      assert.ok(
        !line.includes("../commands/") && !line.includes("/commands/"),
        `src/application/${file} must not import from commands/: ${line.trim()}`,
      );
    }
  }
});

// =====================================================================
// M12-25: partial registry inventory projection (Outcome 1).
//
// A readable registry with one malformed/unsupported entry must NOT erase the
// healthy entries. getRegistryInventoryWithIssues returns the VALID projected
// agents PLUS a bounded, safe per-entry issue list (closed code set; agentId
// projected only when canonical). A whole-file unreadable/invalid JSON registry
// is a DISTINCT failure (throws) — never faked as a partial result. The strict
// getRegistryInventory path stays strict (CLI registry list/validate unchanged);
// the partial path is a SEPARATE application projection used by MCP.
// =====================================================================

test("M12-25-INV-1: readable registry with valid + malformed entry → healthy agent + one bounded issue", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m1225-inv1-"));
  try {
    const registryPath = makeRegistry(dir, {
      good: { backend: "claude-code", cwd: dir, model: { id: "glm-5.2" } },
      // Missing backend → normalizeAgent throws → invalid_configuration.
      broken: { cwd: dir },
    });
    const result = await getRegistryInventoryWithIssues({ registryPath, runDir: join(dir, "runs") });
    assert.deepEqual(result.issues.map((i) => i.code), ["invalid_configuration"]);
    assert.equal(result.issues[0].agentId, "broken", "canonical id projected");
    assert.deepEqual(Object.keys(result.issues[0]).sort(), ["agentId", "code"], "issue shape is exactly {code, agentId}");
    assert.equal(result.agents.length, 1, "healthy entry preserved");
    assert.equal(result.agents[0].id, "good");
    assert.equal(result.issuesTruncated, false);
  } finally {
    cleanupDir(dir);
  }
});

test("M12-25-INV-2: non-canonical id → invalid_id code, agentId null (raw id never echoed)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m1225-inv2-"));
  // Contains '/' and '|' — outside the canonical alphabet; a malicious id could
  // itself be sensitive or carry an injection payload, so it must NEVER be echoed.
  const LEAK_ID = "leak-attempt/with|injection";
  try {
    const registryPath = makeRegistry(dir, {
      good: { backend: "claude-code", cwd: dir, model: { id: "glm-5.2" } },
      [LEAK_ID]: { backend: "claude-code", cwd: dir },
    });
    const result = await getRegistryInventoryWithIssues({ registryPath, runDir: join(dir, "runs") });
    const idIssue = result.issues.find((i) => i.code === "invalid_id");
    assert.ok(idIssue, "invalid_id issue present for a non-canonical id");
    assert.equal(idIssue.agentId, null, "non-canonical id is NOT projected");
    // The raw id (which could be an injection/sensitive payload) must never be echoed.
    const dumped = JSON.stringify(result);
    assert.ok(!dumped.includes(LEAK_ID), "raw malformed id never echoed in output");
    assert.equal(result.agents.length, 1, "healthy entry preserved alongside the bad id");
    assert.equal(result.agents[0].id, "good");
  } finally {
    cleanupDir(dir);
  }
});

test("M12-25-INV-3: whole-file unreadable registry → throws (distinct from per-entry issues)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m1225-inv3-"));
  try {
    const missing = join(dir, "does-not-exist.json");
    await assert.rejects(
      () => getRegistryInventoryWithIssues({ registryPath: missing, runDir: join(dir, "runs") }),
      "an unreadable registry source must throw, not be faked as a partial result",
    );
  } finally {
    cleanupDir(dir);
  }
});

test("M12-25-INV-4: whole-file invalid JSON → throws (not faked as partial)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m1225-inv4-"));
  try {
    const registryPath = join(dir, "agents.json");
    writeFileSync(registryPath, "{ this is not valid json ]", "utf8");
    await assert.rejects(
      () => getRegistryInventoryWithIssues({ registryPath, runDir: join(dir, "runs") }),
      "an invalid-JSON registry source must throw, not be faked as a partial result",
    );
  } finally {
    cleanupDir(dir);
  }
});

test("M12-25-INV-5: many malformed entries → issues capped at REGISTRY_ISSUES_CAP, truncated flag set", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m1225-inv5-"));
  try {
    const agents = {};
    // CAP + 5 malformed (all canonical ids but missing backend → invalid_configuration).
    for (let i = 0; i < REGISTRY_ISSUES_CAP + 5; i += 1) {
      agents[`broken_${i}`] = { cwd: dir };
    }
    const registryPath = makeRegistry(dir, agents);
    const result = await getRegistryInventoryWithIssues({ registryPath, runDir: join(dir, "runs") });
    assert.equal(result.issues.length, REGISTRY_ISSUES_CAP, "issues capped at the SSOT cap");
    assert.equal(result.issuesTruncated, true, "truncation flag set");
    assert.equal(result.agents.length, 0, "no healthy entries");
  } finally {
    cleanupDir(dir);
  }
});

test("M12-25-INV-6: true empty valid registry → agents [], issues [] (distinct from observed-clean-with-issues)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m1225-inv6-"));
  try {
    const registryPath = makeRegistry(dir, {});
    const result = await getRegistryInventoryWithIssues({ registryPath, runDir: join(dir, "runs") });
    assert.deepEqual(result.agents, [], "no agents");
    assert.deepEqual(result.issues, [], "no issues");
    assert.equal(result.issuesTruncated, false);
  } finally {
    cleanupDir(dir);
  }
});

test("M12-25-INV-7: strict getRegistryInventory STILL throws on a malformed entry (strict path preserved)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m1225-inv7-"));
  try {
    const registryPath = makeRegistry(dir, {
      good: { backend: "claude-code", cwd: dir, model: { id: "glm-5.2" } },
      broken: { cwd: dir }, // missing backend
    });
    // The strict path (CLI registry list/validate) must remain strict — one bad
    // entry still aborts the whole list. The partial path is SEPARATE.
    await assert.rejects(() => getRegistryInventory({ registryPath, runDir: join(dir, "runs") }));
  } finally {
    cleanupDir(dir);
  }
});

test("M12-25-INV-8: healthy agents identical to strict getRegistryInventory output (parity)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m1225-inv8-"));
  try {
    const registryPath = makeRegistry(dir, {
      coder_hq: { backend: "claude-code", cwd: dir, model: { id: "glm-5.2" } },
      researcher: { backend: "codex", cwd: dir },
    });
    const runDir = makeSummary(dir, { coder_hq: { status: "certified" } });
    const strict = await getRegistryInventory({ registryPath, runDir });
    const partial = await getRegistryInventoryWithIssues({ registryPath, runDir });
    assert.deepEqual(partial.agents, strict, "partial agents deep-equal the strict output");
    assert.deepEqual(partial.issues, []);
    assert.equal(partial.issuesTruncated, false);
  } finally {
    cleanupDir(dir);
  }
});

test("M12-25-INV-9: issue carries no raw error text / config / path / credential value", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m1225-inv9-"));
  try {
    const registryPath = makeRegistry(dir, {
      good: { backend: "claude-code", cwd: dir, model: { id: "glm-5.2" } },
      // Canonical id, malformed config carrying a sensitive-looking credential
      // sentinel + provider payload. It fails normalizeAgent; the issue must carry
      // ONLY {code, agentId} — never the config, the sentinel, or the source path.
      leaker: {
        backend: "claude-code",
        cwd: dir,
        provider: {
          protocol: "bad-protocol-SUPER_SECRET_VALUE",
          baseUrl: "https://leak.example.com/path",
          apiKeyEnv: "SUPER_SECRET_VALUE",
        },
      },
    });
    const result = await getRegistryInventoryWithIssues({ registryPath, runDir: join(dir, "runs") });
    const dumped = JSON.stringify(result);
    assert.ok(!dumped.includes("SUPER_SECRET_VALUE"), "no credential/config value leak");
    assert.ok(!dumped.includes("bad-protocol"), "no provider protocol leak");
    assert.ok(!dumped.includes("leak.example.com"), "no baseUrl leak");
    assert.ok(!dumped.includes(registryPath), "no registry source path leak");
    const issue = result.issues.find((i) => i.agentId === "leaker");
    assert.ok(issue, "leaker produced an issue");
    assert.deepEqual(Object.keys(issue).sort(), ["agentId", "code"], "issue shape is exactly {code, agentId}");
    assert.equal(result.agents.length, 1, "healthy entry preserved");
    assert.equal(result.agents[0].id, "good");
  } finally {
    cleanupDir(dir);
  }
});

test("M12-25-INV-10: REGISTRY_ISSUE_CODES is the frozen closed set", () => {
  assert.ok(Object.isFrozen(REGISTRY_ISSUE_CODES), "closed set is frozen");
  assert.deepEqual([...REGISTRY_ISSUE_CODES], ["invalid_id", "invalid_configuration"]);
});

// M12-25-INV-11: the shared SSOT projector (used by the partial projector, the
// lead_preflight aggregator, and the MCP registry_list handler) is deterministic
// and fail-closed at every boundary: cap, truncate, closed code set, canonical
// agentId-or-null, and NO injected field survives.
test("M12-25-INV-11: projectRegistryIssues bounds/truncates/sanitizes (cap + closed set + canonical id, no leaks)", () => {
  // Under cap, clean source flag → passes through, injected fields stripped.
  const under = projectRegistryIssues(
    [
      { code: "invalid_configuration", agentId: "coder_low", rawError: "leak" },
      { code: "invalid_id", agentId: "NOT CANONICAL!!", path: "/x" },
      { code: "EVIL", agentId: "also-bad" },
    ],
    false,
  );
  assert.equal(under.issuesTruncated, false, "under cap + clean flag → not truncated");
  assert.equal(under.issues.length, 3);
  assert.deepEqual(under.issues[0], { code: "invalid_configuration", agentId: "coder_low" });
  assert.equal(under.issues[1].agentId, null, "non-canonical id → null");
  assert.equal(under.issues[1].code, "invalid_id");
  assert.equal(under.issues[2].code, "invalid_configuration", "out-of-set code collapses to invalid_configuration");
  assert.equal(under.issues[2].agentId, "also-bad", "canonical id (hyphen allowed per ^[A-Za-z0-9._-]+$) passes through");

  // Over cap WITH source issuesTruncated:false → cap + truncation reported.
  const overCount = REGISTRY_ISSUES_CAP + 4;
  const over = projectRegistryIssues(
    Array.from({ length: overCount }, (_, i) => ({
      code: "invalid_configuration", agentId: "coder_low", injected: i,
    })),
    false,
  );
  assert.equal(over.issues.length, REGISTRY_ISSUES_CAP, "capped at REGISTRY_ISSUES_CAP");
  assert.equal(over.issuesTruncated, true, "over-cap array reports truncation despite source false");
  for (const issue of over.issues) {
    assert.ok(REGISTRY_ISSUE_CODES.includes(issue.code), "closed-set code only");
    assert.deepEqual(Object.keys(issue).sort(), ["agentId", "code"], "no injected field survives");
  }

  // Source reports truncation → respected even if the array is itself under cap.
  const sourceTrunc = projectRegistryIssues(
    [{ code: "invalid_id", agentId: null }],
    true,
  );
  assert.equal(sourceTrunc.issues.length, 1);
  assert.equal(sourceTrunc.issuesTruncated, true, "source truncation flag respected");

  // Non-array / null input → empty + not truncated (never throws).
  assert.deepEqual(projectRegistryIssues(null, false), { issues: [], issuesTruncated: false });
  assert.deepEqual(projectRegistryIssues(undefined, false), { issues: [], issuesTruncated: false });
});

// M12-25B: the shared inventory-result normalizer. It accepts exactly the two
// VALID shapes (legacy bare array; partial {agents, issues, issuesTruncated})
// and THROWS on null/malformed so every public adapter fails CLOSED to unknown.
// A genuinely empty-but-readable registry (empty array / {agents:[]}) stays
// observed-empty — only a null/malformed result throws.
test("M12-25B-NORM: normalizeInventoryResult accepts the two valid shapes and throws on null/malformed", () => {
  // Legacy bare array → carried as agents, no issues facet.
  assert.deepEqual(normalizeInventoryResult([{ id: "a" }]), { agents: [{ id: "a" }], issues: [], issuesTruncated: false });
  // Partial projection → agents + raw issues facet carried through (caller projects).
  assert.deepEqual(
    normalizeInventoryResult({ agents: [{ id: "a" }], issues: [{ code: "invalid_id", agentId: null }], issuesTruncated: true }),
    { agents: [{ id: "a" }], issues: [{ code: "invalid_id", agentId: null }], issuesTruncated: true },
  );
  // A genuinely empty-but-readable registry is VALID observed-empty (NOT unknown).
  assert.deepEqual(normalizeInventoryResult([]), { agents: [], issues: [], issuesTruncated: false });
  assert.deepEqual(normalizeInventoryResult({ agents: [] }), { agents: [], issues: [], issuesTruncated: false });
  // Idempotent: a normalized snapshot re-normalizes to itself.
  const norm = normalizeInventoryResult({ agents: [{ id: "a" }], issues: [], issuesTruncated: false });
  assert.deepEqual(normalizeInventoryResult(norm), norm);
  // Null / malformed → throws (fail closed). Unknown, never observed-empty.
  for (const bad of [null, undefined, { noAgentsKey: true }, { agents: "not-an-array" }, 42, "a-string"]) {
    assert.throws(() => normalizeInventoryResult(bad), `malformed inventory result must throw: ${JSON.stringify(bad)}`);
  }
});

// M12-25C (final narrow truth-boundary correction): a PRESENT-but-wrong-typed
// facet is malformed and must THROW. An injected resolver must not smuggle e.g.
// issues:"bad" or issuesTruncated:"false" through as an apparently clean
// observed inventory (the old code silently coerced a present non-array issues
// to [] and Boolean()-coerced a present non-boolean issuesTruncated). Only an
// ABSENT (undefined) optional facet defaults. null counts as present-but-wrong.
test("M12-25C-NORM: present-but-wrong-typed facets throw; missing facets default", () => {
  // Missing optional facets remain valid defaults (no issues/issuesTruncated keys).
  assert.deepEqual(
    normalizeInventoryResult({ agents: [{ id: "a" }] }),
    { agents: [{ id: "a" }], issues: [], issuesTruncated: false },
  );
  // A present EMPTY issues array is VALID (observed-clean), distinct from a
  // present NON-array issues facet which is malformed.
  assert.deepEqual(
    normalizeInventoryResult({ agents: [], issues: [] }),
    { agents: [], issues: [], issuesTruncated: false },
  );
  // Present-but-wrong-typed issues facet → malformed (string / null / number / object).
  for (const badIssues of ["bad", null, 42, {}]) {
    assert.throws(
      () => normalizeInventoryResult({ agents: [], issues: badIssues }),
      `present non-array issues must throw: ${JSON.stringify(badIssues)}`,
    );
  }
  // Present-but-wrong-typed issuesTruncated facet → malformed. String "false"
  // must NOT Boolean-coerce to a clean value; number 1 must NOT pass as truthy.
  for (const badTrunc of ["false", "true", 1, 0, null]) {
    assert.throws(
      () => normalizeInventoryResult({ agents: [], issuesTruncated: badTrunc }),
      `present non-boolean issuesTruncated must throw: ${JSON.stringify(badTrunc)}`,
    );
  }
});

// M12-25C: projectRegistryIssues must project EVERY supplied array element into
// the safe closed shape — malformed elements (null / primitive) become
// {code:"invalid_configuration", agentId:null} and must NOT disappear into a
// clean result (the old code filtered them away). Cap + truncation now count
// every projected element; stripping + closed-set + no-leak behavior preserved.
test("M12-25C-PROJ: every array element projected; malformed → invalid_configuration (none disappear)", () => {
  // Mix of malformed + valid: every element survives, malformed collapse safely.
  const mixed = projectRegistryIssues(
    [null, "x", 42, false, { code: "invalid_id", agentId: "coder_low" }],
    false,
  );
  assert.equal(mixed.issues.length, 5, "no element filtered away");
  assert.deepEqual(mixed.issues[0], { code: "invalid_configuration", agentId: null });
  assert.deepEqual(mixed.issues[1], { code: "invalid_configuration", agentId: null });
  assert.deepEqual(mixed.issues[2], { code: "invalid_configuration", agentId: null });
  assert.deepEqual(mixed.issues[3], { code: "invalid_configuration", agentId: null });
  assert.deepEqual(mixed.issues[4], { code: "invalid_id", agentId: "coder_low" }, "valid object element projected");
  for (const issue of mixed.issues) {
    assert.deepEqual(Object.keys(issue).sort(), ["agentId", "code"], "closed shape, no leak");
  }
  assert.equal(mixed.issuesTruncated, false, "under cap → not truncated");

  // All-malformed over cap: every element counted toward cap + truncation.
  const overMalformed = projectRegistryIssues(
    Array.from({ length: REGISTRY_ISSUES_CAP + 5 }, () => null),
    false,
  );
  assert.equal(overMalformed.issues.length, REGISTRY_ISSUES_CAP, "capped at REGISTRY_ISSUES_CAP");
  assert.equal(overMalformed.issuesTruncated, true, "malformed elements counted toward truncation");
  for (const issue of overMalformed.issues) {
    assert.deepEqual(issue, { code: "invalid_configuration", agentId: null });
  }
});

// =====================================================================
// R23-C F6（2026-08-21，双席会审补钉；决定 0106 改写）：buildCertMap 的
// providerKey 透传钉。
//
// matchedCertRecord 已把 providerKey 纳入身份四元组，但投影层要参与该维比对
// 就必须拿得到记录侧的值——TD-131 的 providerID 曾在 buildCertMap 被同一形状
// 的坑丢掉（透传行缺失 → certMap 记录侧 undefined → matchedCertRecord 按
// legacy 跳过该维 → 旧认证照常投影继承，静默 fail-open）。决定 0106 起当前侧
// 恒 null：记录侧非空字符串 = 0106 前的旧认证接线，必须不继承。本测试以
// mutation 思路钉死：删掉 buildCertMap 的 `providerKey: w.providerKey`
// 透传行，下面"不继承"断言必红（undefined 跳维 → 认证被继承）。
// =====================================================================

test("R23-C-F6: buildCertMap 透传 providerKey——记录侧非空旧指纹不再继承认证（决定 0106：当前侧恒 null）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-r23c-f6-"));
  try {
    const registryPath = makeRegistry(dir, {
      f6_w: { backend: "claude-code", cwd: dir, model: { id: "glm-5.2" } },
    });
    // backend/modelId 全匹配，唯独 providerKey 是 0106 前旧接入方的指纹。
    const runDir = makeSummary(dir, {
      f6_w: {
        status: "certified",
        backend: "claude-code",
        modelId: "glm-5.2",
        providerKey: "https://old-lane.example.com/v1|F6_OLD_KEY",
      },
    });
    const [swapped] = await getRegistryInventory({ registryPath, runDir });
    assert.equal(swapped.certification, null,
      "记录是 0106 前旧接入方（非空 providerKey ≠ 当前恒 null）→ 认证不可继承（透传缺失时该断言必红）");

    // 记录显式 null（0106 后的现行写入）↔ 当前侧恒 null → 继承（正面对照：
    // 值真实流过比对，不是两侧都缺省）。
    const nullRunDir = makeSummary(join(dir, "runs-null"), {
      f6_w: { status: "certified", backend: "claude-code", modelId: "glm-5.2", providerKey: null },
    });
    const [observedNone] = await getRegistryInventory({ registryPath, runDir: nullRunDir });
    assert.equal(observedNone.certification, "certified",
      "null（现行恒 null）= 当前侧 null → 照常继承");

    // legacy 容忍对照：记录缺字段（R23-C 之前）→ 跳维继承。
    const legacyRunDir = makeSummary(join(dir, "runs-legacy"), {
      f6_w: { status: "certified", backend: "claude-code", modelId: "glm-5.2" },
    });
    const [legacy] = await getRegistryInventory({ registryPath, runDir: legacyRunDir });
    assert.equal(legacy.certification, "certified", "legacy 记录缺 providerKey 字段 → 跳维继承");
  } finally {
    cleanupDir(dir);
  }
});

// ===== TD-283: dispatchHold join（CLI registry list 与 MCP registry_list 同源） =====
//
// join 规则：按条目 id（车道键条目=车道 id）从车道表取 Owner 的暂停说明；
// 无该车道、无说明、表不可用（结构红/文件缺失）一律 null。lanesDocFn 可注入。

test("TD-283-inventory: 条目按车道 id 带 dispatchHold（275 批：原话住私有注册表 lanePolicy）；无说明/非车道 → null", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-td283-inv-"));
  try {
    // 第 160 批：车道条目的四轴来自车道表，注册表只写本机差异（laneOverrides）。
    const registryPath = makeRegistry(dir, {
      held: { cwd: dir },
    });
    // 275 批：暂停说明原话写在私有注册表顶层 lanePolicy。
    writeFileSync(registryPath, JSON.stringify({
      lanePolicy: { "held-lane": { dispatchHold: "夹具：暂停说明" } },
      laneOverrides: { "held-lane": { cwd: dir }, "plain-lane": { cwd: dir } },
    }), "utf8");
    const runDir = join(dir, "runs");
    mkdirSync(runDir, { recursive: true });
    const lanesDoc = {
      ok: true, path: "fixture", sha256: "ab".repeat(32), issues: [],
      lanes: [
        { id: "held-lane", backend: "claude-code", model: { id: "glm-5.2" }, reasoning: {}, aliases: {} },
        { id: "plain-lane", backend: "claude-code", model: { id: "glm-5.2" }, reasoning: {}, aliases: {} },
      ],
    };
    const result = await getRegistryInventory({ registryPath, runDir, lanesMergeDoc: lanesDoc });
    const held = result.find((a) => a.id === "held-lane");
    const plain = result.find((a) => a.id === "plain-lane");
    assert.equal(held.dispatchHold, "夹具：暂停说明", "车道表有说明 → 原话透出");
    assert.equal(plain.dispatchHold, null, "无说明车道 → null");

    const partial = await getRegistryInventoryWithIssues({ registryPath, runDir, lanesMergeDoc: lanesDoc });
    assert.equal(partial.agents.find((a) => a.id === "held-lane").dispatchHold, "夹具：暂停说明", "partial 投影同一 join");
  } finally {
    cleanupDir(dir);
  }
});

test("TD-283-inventory: 车道表不可用（结构红/缺失）→ 全部 null，不猜", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-td283-inv2-"));
  try {
    const registryPath = join(dir, "agents.json");
    writeFileSync(registryPath, JSON.stringify({ laneOverrides: { "held-lane": { cwd: dir } } }), "utf8");
    const runDir = join(dir, "runs");
    mkdirSync(runDir, { recursive: true });
    const structurallyInvalid = {
      ok: false, path: "fixture", sha256: "cd".repeat(32),
      issues: ["lane \"x\" dispatchHold 形状不合法"],
      lanes: [{ id: "held-lane", backend: "claude-code", model: { id: "glm-5.2" }, reasoning: {}, aliases: {}, dispatchHold: "夹具：暂停说明" }],
    };
    // 第 160 批：车道表不可用 = 具名拒绝（不回退、不猜 hold），与派发/认证同一纪律。
    await assert.rejects(
      () => getRegistryInventory({ registryPath, runDir, lanesMergeDoc: structurallyInvalid }),
      /lanes_merge_unavailable/,
    );
    // 可用但无说明的车道 → null（不猜）。
    const noHold = { ok: true, path: "fixture", sha256: "ab".repeat(32), issues: [],
      lanes: [{ id: "held-lane", backend: "claude-code", model: { id: "glm-5.2" }, reasoning: {}, aliases: {} }] };
    const r2 = await getRegistryInventory({ registryPath, runDir, lanesMergeDoc: noHold });
    assert.equal(r2[0].dispatchHold, null, "无说明车道 → null");
  } finally {
    cleanupDir(dir);
  }
});

test("TD-283-inventory: 句柄的暂停映射跳过形状不合法的说明（fail-to-null；275 批：原话在 lanePolicy）", () => {
  const axes = { backend: "claude-code", model: { id: "m" }, reasoning: {} };
  const doc = {
    ok: true, sha256: "ef".repeat(32), issues: [],
    lanes: [
      { id: "ok-lane", ...axes },
      { id: "bad-blank", ...axes },
      { id: "bad-type", ...axes },
      { ...axes },
    ],
  };
  const holds = registryFromDoc({
    lanePolicy: {
      "ok-lane": { dispatchHold: "暂停" },
      "bad-blank": { dispatchHold: "   " },
      "bad-type": { dispatchHold: 7 },
    },
  }, doc).dispatchHolds();
  assert.deepEqual(holds, { "ok-lane": "暂停" });
  assert.deepEqual(registryFromDoc({}, null).dispatchHolds(), {}, "无表 → 空映射");
  assert.throws(
    () => registryFromDoc({}, { ok: false, sha256: "ef".repeat(32), lanes: doc.lanes, issues: ["结构红"] }),
    /lanes_merge_unavailable/,
    "结构红 → 合成器具名拒绝（调用面拿不到句柄，绝不猜暂停说明）",
  );
});

// ===== use 按车道 id 并进名单（与 dispatchHold 同一条句柄路径）；costTier 已退役 =====

test("307-inventory: 名单条目按车道 id 带 use；use 没设不带键；costTier 已退出；两条服务路径同一 join", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-307-inv-use-"));
  try {
    const registryPath = join(dir, "agents.json");
    writeFileSync(registryPath, JSON.stringify({
      laneOverrides: { "tiered-lane": { cwd: dir }, "plain-lane": { cwd: dir } },
      lanePolicy: {
        "tiered-lane": { costTier: 2.5, use: "  只做会审  " },
        "plain-lane": { costTier: null },
      },
    }), "utf8");
    const runDir = join(dir, "runs");
    mkdirSync(runDir, { recursive: true });
    const lanesDoc = {
      ok: true, path: "fixture", sha256: "ab".repeat(32), issues: [],
      lanes: [
        { id: "tiered-lane", backend: "claude-code", model: { id: "glm-5.2" }, reasoning: {}, aliases: {} },
        { id: "plain-lane", backend: "claude-code", model: { id: "glm-5.2" }, reasoning: {}, aliases: {} },
      ],
    };
    const result = await getRegistryInventory({ registryPath, runDir, lanesMergeDoc: lanesDoc });
    const tiered = result.find((a) => a.id === "tiered-lane");
    const plain = result.find((a) => a.id === "plain-lane");
    assert.equal("costTier" in tiered, false, "已退役的 costTier 不进名单");
    assert.equal(tiered.use, "只做会审", "用途去首尾空白后透出");
    assert.equal("costTier" in plain, false, "已退役的 costTier 不进名单（无占位）");
    assert.equal("use" in plain, false, "没设 use 不带键（无占位）");

    // 部分投影（lead_preflight.workers 的服务路径）同一 join。
    const partial = await getRegistryInventoryWithIssues({ registryPath, runDir, lanesMergeDoc: lanesDoc });
    assert.equal("costTier" in partial.agents.find((a) => a.id === "tiered-lane"), false, "partial 投影同样无 costTier");
    assert.equal(partial.agents.find((a) => a.id === "tiered-lane").use, "只做会审", "partial 投影同一 use");
    assert.equal("use" in partial.agents.find((a) => a.id === "plain-lane"), false, "partial 同样不带占位");

    // 车道表结构红 → 具名拒绝（与 dispatchHold 同一纪律：不回退、不猜）。
    await assert.rejects(
      () => getRegistryInventory({
        registryPath, runDir, lanesMergeDoc: { ok: false, sha256: "ab".repeat(32), lanes: lanesDoc.lanes, issues: ["结构红"] },
      }),
      /lanes_merge_unavailable/,
    );
  } finally {
    cleanupDir(dir);
  }
});
