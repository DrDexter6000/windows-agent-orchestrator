import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execSync } from "node:child_process";
import test from "node:test";
import assert from "node:assert/strict";
import { RunManager } from "../fixtures/runManagerWithHandle.js";
import { Run } from "../../src/runManager.js";
import { DeliveryError } from "../../src/delivery.js";
import { KimiWebBackend } from "../../src/backends/kimiWeb.js";
import {
  runServer,
  KIMI_TEST_SERVE_URL,
  KIMI_TEST_TOKEN_ENV,
  KIMI_TEST_TOKEN_VALUE,
} from "../fixtures/kimiWebServe.js";

// kimi-web 假服务器（现行唯一 serve 家族后端）+ 假 bearer，绝不发真实请求。
process.env[KIMI_TEST_TOKEN_ENV] ??= KIMI_TEST_TOKEN_VALUE;
process.on("exit", () => { delete process.env[KIMI_TEST_TOKEN_ENV]; });
import { readTranscript, findState, JsonlTranscript } from "../../src/transcript.js";
import { packageDelivery } from "../../src/delivery.js";
import { createWorktree } from "../../src/isolation.js";
import { baseRepoFixture, copyGitRepo } from "../_gitRepoFixture.mjs";

// ===== Helpers =====

const RUN_ID_PREFIX = "run_delivtest";

/** Shared pristine base for this file's repos; each test copies its own. */
const repoBase = baseRepoFixture("run-delivery", async (dir) => {
  await mkdir(join(dir, "src"), { recursive: true });
  await writeFile(join(dir, "src", "a.js"), "const a = 1;\n");
  await writeFile(join(dir, ".gitignore"), "node_modules/\n*.env\n.wao-worktrees/\n");
  execSync("git add .", { cwd: dir, stdio: "ignore" });
  execSync('git commit -m "init"', { cwd: dir, stdio: "ignore" });
  return execSync("git rev-parse HEAD", {
    cwd: dir, encoding: "utf8", stdio: ["pipe", "pipe", "ignore"],
  }).trim();
});

/** Create a temp git repo with initial structure. Returns { repo, baseCommit }. */
async function makeRepo(prefix = "wao-rd-repo-") {
  const base = await repoBase;
  return { repo: copyGitRepo(base.dir, prefix), baseCommit: base.value };
}

/** Clean up with retry (Windows file lock resilience). */
async function cleanupDir(dir) {
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      await rm(dir, { recursive: true, force: true });
      return;
    } catch {
      if (attempt === 4) return;
      await new Promise((r) => setTimeout(r, 50 * (attempt + 1)));
    }
  }
}

/** Mock fetch that simulates assistant response + file_written evidence. */
function createMockFetch({ replies = ["Mock response"] } = {}) {
  // kimi-web 假服务器（现行唯一 serve 家族后端）——逐次回复队列，耗尽回 "done"。
  return runServer(KIMI_TEST_SERVE_URL, { replies: [...replies] }).fetchImpl;
}

/** Create RunManager backed by mock fetch + temp repo. */
function makeManager(runDir, repoDir, fetchImpl, opts = {}) {
  const config = {
    registry: "x",
    runDir,
    pollInterval: 10,
    waitTimeout: 5000,
    timeout: 5000,
    retries: 0,
    defaultIsolation: "none",
    ...opts.config,
  };
  const readRegistry = async () => ({
    getAgent(id, overrides = {}) {
      const defined = Object.fromEntries(
        Object.entries(overrides).filter(([, v]) => v !== undefined),
      );
      return {
        id,
        backend: "kimi-web",
        serveUrl: KIMI_TEST_SERVE_URL,
        cwd: repoDir ?? runDir,
        model: { id: "kimi-code/k3" },
        tokenEnv: KIMI_TEST_TOKEN_ENV,
        ...defined,
      };
    },
    listAgents() { return []; },
  });
  return new RunManager({
    config,
    readRegistry,
    // M11-8C: delivery mode requires role-contract support (to deliver the
    // control-owned Delivery Execution Contract). These integration tests
    // drive the packager via kimi-web——supportsRoleContract 原生声明（role 拼
    // 进 prompt 前缀），无需给假后端打能力补丁。
    backendFor: () => new KimiWebBackend({ fetchImpl, timeout: 1000, retries: 0 }),
    ...opts.manager,
  });
}

/** Valid delivery option. */
function deliveryOpts(repoDir, baseCommit, overrides = {}) {
  return {
    mode: "git_commit_v1",
    allowedPaths: ["src"],
    verificationCommands: ["npm test"],
    ...overrides,
  };
}

const norm = (p) => p.replace(/\\/g, "/");

/**
 * TD-163（ADR-0030 收口）迁移共用形状：轮询 transcript 直到指定事实落盘（有界）。
 * 这是"等确定性事实"，不是睡眠掩蔽——到期事实（run.observation_deadline_reached）
 * 由定时器回调必然写出，我们只是观察它，随后由测试显式行使 Lead 的终止决定。
 */
async function waitForTranscriptFact(filePath, type, { timeoutMs = 5000, intervalMs = 10 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const events = await readTranscript(filePath);
      if (events.some((e) => e.type === type)) return events;
    } catch { /* 文件尚不可读——继续轮询 */ }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`timed out waiting for transcript fact "${type}" in ${filePath}`);
}

/** Commit a new file on the source repo, advancing HEAD (used for TOCTOU tests). */
async function advanceHeadRepo(dir) {
  await writeFile(join(dir, "advanced.md"), "# advanced\n");
  execSync("git add advanced.md", { cwd: dir, stdio: "ignore" });
  execSync('git commit -m advanced', { cwd: dir, stdio: "ignore" });
}

// ===== Batch 3A-1: Prepare run delivery context =====

test("3A1-01: valid delivery request captures full base hash before worker mutation", async () => {
  const { repo, baseCommit } = await makeRepo();
  const runDir = await mkdtemp(join(tmpdir(), "wao-rd-01-"));
  try {
    const mgr = makeManager(runDir, repo, createMockFetch());
    const run = await mgr.start("test", {
      prompt: "hi",
      isolate: true,
      runId: "run_delivtest_01",
      delivery: deliveryOpts(repo, baseCommit),
    });

    // The Run should have a prepared delivery context with a full base hash
    assert.ok(run.deliveryContext, "Run must have deliveryContext");
    assert.match(run.deliveryContext.baseCommit, /^[0-9a-f]{40}$/);
    assert.equal(run.deliveryContext.baseCommit, baseCommit);
  } finally {
    await cleanupDir(repo);
    await cleanupDir(runDir);
  }
});

test("3A1-02: run.started.delivery contains normalized mode/base/allowedPaths/verification", async () => {
  const { repo, baseCommit } = await makeRepo();
  const runDir = await mkdtemp(join(tmpdir(), "wao-rd-02-"));
  try {
    const mgr = makeManager(runDir, repo, createMockFetch());
    const run = await mgr.start("test", {
      prompt: "hi",
      isolate: true,
      runId: "run_delivtest_02",
      delivery: deliveryOpts(repo, baseCommit),
    });

    const events = await readTranscript(run.transcript.filePath);
    const started = events.find((e) => e.type === "run.started");
    assert.ok(started.delivery, "run.started must contain delivery object");
    assert.equal(started.delivery.mode, "git_commit_v1");
    assert.equal(started.delivery.baseCommit, baseCommit);
    assert.deepEqual(started.delivery.allowedPaths, ["src"]);
    assert.deepEqual(started.delivery.verificationCommands, ["npm test"]);
  } finally {
    await cleanupDir(repo);
    await cleanupDir(runDir);
  }
});

test("3A1-03: Run receives persistent worktree path and prepared delivery input", async () => {
  const { repo, baseCommit } = await makeRepo();
  const runDir = await mkdtemp(join(tmpdir(), "wao-rd-03-"));
  try {
    const mgr = makeManager(runDir, repo, createMockFetch());
    const run = await mgr.start("test", {
      prompt: "hi",
      isolate: true,
      runId: "run_delivtest_03",
      delivery: deliveryOpts(repo, baseCommit),
    });

    assert.ok(run.deliveryContext.worktreePath, "deliveryContext must have worktreePath");
    assert.ok(existsSync(run.deliveryContext.worktreePath), "worktree must exist on disk");
    assert.equal(run.deliveryContext.isolation.type, "worktree");
    assert.equal(run.deliveryContext.isolation.strategy, "persistent");
    assert.equal(run.deliveryContext.runId, "run_delivtest_03");
  } finally {
    await cleanupDir(repo);
    await cleanupDir(runDir);
  }
});

test("3A1-04: missing delivery option preserves existing behavior and emits no delivery metadata", async () => {
  const { repo } = await makeRepo();
  const runDir = await mkdtemp(join(tmpdir(), "wao-rd-04-"));
  try {
    const mgr = makeManager(runDir, repo, createMockFetch());
    const run = await mgr.start("test", {
      prompt: "hi",
      isolate: true,
      runId: "run_delivtest_04",
    });

    assert.ok(!run.deliveryContext, "no deliveryContext for ordinary run");
    const events = await readTranscript(run.transcript.filePath);
    const started = events.find((e) => e.type === "run.started");
    assert.ok(!started.delivery, "run.started must not contain delivery for ordinary run");
  } finally {
    await cleanupDir(repo);
    await cleanupDir(runDir);
  }
});

test("3A1-05: unsupported mode rejects before backend.spawn", async () => {
  // No Git setup needed: prepareDeliveryRequest validates the mode in start()
  // preflight — before runDir/transcript/worktree/any Git call — so an empty
  // independently-owned temp dir as agent.cwd suffices. The tightened
  // DeliveryError.deliveryCode assertion would fail if a later Git/environment
  // error masked the intended rejection.
  const agentDir = await mkdtemp(join(tmpdir(), "wao-rd-05-agent-"));
  const runDir = await mkdtemp(join(tmpdir(), "wao-rd-05-"));
  let spawnCount = 0;
  try {
    const fetchImpl = createMockFetch();
    // Wrap fetch to count spawn attempts
    const countingFetch = async (...args) => {
      const urlStr = String(args[0]);
      if (urlStr.includes("/api/v1/sessions")) spawnCount++;
      return fetchImpl(...args);
    };
    const mgr = makeManager(runDir, agentDir, countingFetch);
    await assert.rejects(
      () => mgr.start("test", {
        prompt: "hi",
        isolate: true,
        runId: "run_delivtest_05",
        delivery: deliveryOpts(undefined, undefined, { mode: "patch_v1" }),
      }),
      (err) => {
        assert.ok(err instanceof DeliveryError, `must be a DeliveryError, got: ${err?.constructor?.name}`);
        assert.equal(err.deliveryCode, "invalid_mode", "must reject with the invalid_mode delivery code");
        assert.match(err.message, /git_commit_v1/);
        return true;
      },
    );
    assert.equal(spawnCount, 0, "backend.spawn must not be called for invalid delivery mode");
  } finally {
    await cleanupDir(agentDir);
    await cleanupDir(runDir);
  }
});

test("3A1-06: delivery with isolation none rejects before backend.spawn", async () => {
  // No Git setup needed: the persistent-isolation preflight check runs in
  // start() before runDir/transcript/worktree/any Git call — an empty temp dir
  // as agent.cwd suffices. The exact none-config error assertion would fail if
  // a later Git/environment error masked the intended rejection.
  const agentDir = await mkdtemp(join(tmpdir(), "wao-rd-06-agent-"));
  const runDir = await mkdtemp(join(tmpdir(), "wao-rd-06-"));
  let spawnCount = 0;
  try {
    const fetchImpl = createMockFetch();
    const countingFetch = async (...args) => {
      const urlStr = String(args[0]);
      if (urlStr.includes("/api/v1/sessions")) spawnCount++;
      return fetchImpl(...args);
    };
    const mgr = makeManager(runDir, agentDir, countingFetch);
    await assert.rejects(
      () => mgr.start("test", {
        prompt: "hi",
        isolate: false,
        runId: "run_delivtest_06",
        delivery: deliveryOpts(),
      }),
      (err) => {
        assert.match(err.message, /Delivery mode requires persistent worktree isolation/);
        assert.ok(
          err.message.includes('{"type":"none","strategy":"persistent"}'),
          `rejection must report the none isolation config, got: ${err.message}`,
        );
        return true;
      },
    );
    assert.equal(spawnCount, 0, "backend.spawn must not be called when isolation is none");
  } finally {
    await cleanupDir(agentDir);
    await cleanupDir(runDir);
  }
});

test("3A1-07: delivery with ephemeral worktree rejects before backend.spawn", async () => {
  // No Git setup needed: both rejections below fire in start() preflight —
  // prepareDeliveryRequest plus the persistent-isolation check — before
  // runDir/transcript/worktree/any Git call, so an empty temp dir as
  // agent.cwd suffices and no later Git/environment error can mask the guard.
  const agentDir = await mkdtemp(join(tmpdir(), "wao-rd-07-agent-"));
  const runDir = await mkdtemp(join(tmpdir(), "wao-rd-07-"));
  let spawnCount = 0;
  try {
    const fetchImpl = createMockFetch();
    const countingFetch = async (...args) => {
      const urlStr = String(args[0]);
      if (urlStr.includes("/api/v1/sessions")) spawnCount++;
      return fetchImpl(...args);
    };
    // (a) Agent isolation {type:"worktree",strategy:"ephemeral"} via the
    // existing makeManager opts.manager.readRegistry seam. The isolate flag is
    // deliberately OMITTED so it cannot override the agent isolation:
    // isolate:true would force persistent (no rejection) and isolate:false
    // would force none (the wrong config under test).
    const mgrEphemeral = makeManager(runDir, agentDir, countingFetch, {
      manager: {
        readRegistry: async () => ({
          getAgent(id) {
            return {
              id,
              backend: "kimi-web",
              serveUrl: KIMI_TEST_SERVE_URL,
              cwd: agentDir,
              model: { id: "kimi-code/k3" },
              tokenEnv: KIMI_TEST_TOKEN_ENV,
              isolation: { type: "worktree", strategy: "ephemeral" },
            };
          },
          listAgents() { return []; },
        }),
      },
    });
    await assert.rejects(
      () => mgrEphemeral.start("test", {
        prompt: "hi",
        runId: "run_delivtest_07",
        delivery: deliveryOpts(),
      }),
      (err) => {
        assert.match(err.message, /Delivery mode requires persistent worktree isolation/);
        assert.ok(
          err.message.includes('{"type":"worktree","strategy":"ephemeral"}'),
          `rejection must report the ephemeral agent isolation config, got: ${err.message}`,
        );
        return true;
      },
    );
    assert.equal(spawnCount, 0, "backend.spawn must not be called for ephemeral delivery isolation");

    // (b) Default-none coverage preserved: no isolate flag, no agent isolation,
    // config defaultIsolation "none" → delivery still rejects on the none config.
    const mgrDefaultNone = makeManager(runDir, agentDir, countingFetch, {
      config: { defaultIsolation: "none" },
    });
    await assert.rejects(
      () => mgrDefaultNone.start("test", {
        prompt: "hi",
        runId: "run_delivtest_07b",
        delivery: deliveryOpts(),
      }),
      (err) => {
        assert.match(err.message, /Delivery mode requires persistent worktree isolation/);
        assert.ok(
          err.message.includes('{"type":"none","strategy":"persistent"}'),
          `rejection must report the default-none isolation config, got: ${err.message}`,
        );
        return true;
      },
    );
    assert.equal(spawnCount, 0, "backend.spawn must not be called for default-none delivery isolation");
  } finally {
    await cleanupDir(agentDir);
    await cleanupDir(runDir);
  }
});

test("3A1-08: invalid allowedPaths rejects before spawn using delivery-kernel codes", async () => {
  // No Git setup needed: prepareDeliveryRequest validates allowedPaths in
  // start() preflight — before runDir/transcript/worktree/any Git call — so an
  // empty temp dir as agent.cwd suffices. The tightened DeliveryError
  // deliveryCode assertion would fail if a later Git/environment error masked
  // the intended rejection.
  const agentDir = await mkdtemp(join(tmpdir(), "wao-rd-08-agent-"));
  const runDir = await mkdtemp(join(tmpdir(), "wao-rd-08-"));
  let spawnCount = 0;
  try {
    const fetchImpl = createMockFetch();
    const countingFetch = async (...args) => {
      if (String(args[0]).includes("/api/v1/sessions")) spawnCount++;
      return fetchImpl(...args);
    };
    const mgr = makeManager(runDir, agentDir, countingFetch);
    await assert.rejects(
      () => mgr.start("test", {
        prompt: "hi",
        isolate: true,
        runId: "run_delivtest_08",
        delivery: deliveryOpts(undefined, undefined, { allowedPaths: ["../evil"] }),
      }),
      (err) => {
        assert.ok(err instanceof DeliveryError, `must be a DeliveryError, got: ${err?.constructor?.name}`);
        assert.equal(err.deliveryCode, "invalid_allowed_paths", "must reject with the invalid_allowed_paths delivery code");
        assert.match(err.message, /\.\.\/evil/);
        return true;
      },
    );
    assert.equal(spawnCount, 0, "backend.spawn must not be called");
  } finally {
    await cleanupDir(agentDir);
    await cleanupDir(runDir);
  }
});

test("3A1-09: missing or whitespace-only verification declaration rejects before spawn", async () => {
  // No Git setup needed: prepareDeliveryRequest validates the verification
  // declaration in start() preflight — before runDir/transcript/worktree/any
  // Git call — so an empty temp dir as agent.cwd suffices. The tightened
  // DeliveryError deliveryCode assertion would fail if a later Git/environment
  // error masked the intended rejection.
  const agentDir = await mkdtemp(join(tmpdir(), "wao-rd-09-agent-"));
  const runDir = await mkdtemp(join(tmpdir(), "wao-rd-09-"));
  let spawnCount = 0;
  try {
    const fetchImpl = createMockFetch();
    const countingFetch = async (...args) => {
      if (String(args[0]).includes("/api/v1/sessions")) spawnCount++;
      return fetchImpl(...args);
    };
    const mgr = makeManager(runDir, agentDir, countingFetch);

    // Whitespace-only verificationCommands
    await assert.rejects(
      () => mgr.start("test", {
        prompt: "hi",
        isolate: true,
        runId: "run_delivtest_09a",
        delivery: deliveryOpts(undefined, undefined, { verificationCommands: ["   "] }),
      }),
      (err) => {
        assert.ok(err instanceof DeliveryError, `must be a DeliveryError, got: ${err?.constructor?.name}`);
        assert.equal(err.deliveryCode, "invalid_verification", "must reject with the invalid_verification delivery code");
        return true;
      },
    );

    // Missing both commands and reason
    const delivery2 = deliveryOpts();
    delete delivery2.verificationCommands;
    await assert.rejects(
      () => mgr.start("test", {
        prompt: "hi",
        isolate: true,
        runId: "run_delivtest_09b",
        delivery: delivery2,
      }),
      (err) => {
        assert.ok(err instanceof DeliveryError, `must be a DeliveryError, got: ${err?.constructor?.name}`);
        assert.equal(err.deliveryCode, "invalid_verification", "must reject with the invalid_verification delivery code");
        return true;
      },
    );

    assert.equal(spawnCount, 0, "backend.spawn must not be called");
  } finally {
    await cleanupDir(agentDir);
    await cleanupDir(runDir);
  }
});

test("3A1-10: worktree creation failure in delivery mode is fail-closed, not source-checkout fallback", async () => {
  // Use a non-git path as agent.cwd → createWorktree will fail
  const nonGitDir = await mkdtemp(join(tmpdir(), "wao-notgit-deliv-"));
  const runDir = await mkdtemp(join(tmpdir(), "wao-rd-10-"));
  try {
    const mgr = makeManager(runDir, nonGitDir, createMockFetch());
    await assert.rejects(
      () => mgr.start("test", {
        prompt: "hi",
        isolate: true,
        runId: "run_delivtest_10",
        delivery: {
          mode: "git_commit_v1",
          allowedPaths: ["src"],
          verificationCommands: ["npm test"],
        },
      }),
    );
    // Must not have created a transcript with a worktreePath (no fallback)
    // The start should throw before spawn
  } finally {
    await cleanupDir(nonGitDir);
    await cleanupDir(runDir);
  }
});

test("3A1-11: ordinary non-delivery worktree creation retains current fallback behavior", async () => {
  // Non-delivery worktree failure should fall back to source cwd (existing behavior)
  const nonGitDir = await mkdtemp(join(tmpdir(), "wao-notgit-ord-"));
  const runDir = await mkdtemp(join(tmpdir(), "wao-rd-11-"));
  try {
    const mgr = makeManager(runDir, nonGitDir, createMockFetch());
    // Should NOT throw — falls back to source cwd (existing behavior)
    const run = await mgr.start("test", {
      prompt: "hi",
      isolate: true,
      runId: "run_delivtest_11",
    });
    const events = await readTranscript(run.transcript.filePath);
    // Should have isolation_failed but still proceed
    const isolationFailed = events.find((e) => e.type === "run.isolation_failed");
    assert.ok(isolationFailed, "non-delivery worktree failure should be recorded but not fatal");
  } finally {
    await cleanupDir(nonGitDir);
    await cleanupDir(runDir);
  }
});

test("3A1-12: base commit remains original source HEAD even after worker writes files", async () => {
  const { repo, baseCommit } = await makeRepo();
  const runDir = await mkdtemp(join(tmpdir(), "wao-rd-12-"));
  try {
    const mgr = makeManager(runDir, repo, createMockFetch());
    const run = await mgr.start("test", {
      prompt: "hi",
      isolate: true,
      runId: "run_delivtest_12",
      delivery: deliveryOpts(repo, baseCommit),
    });

    // Simulate worker writing a file to the worktree
    await writeFile(join(run.deliveryContext.worktreePath, "src", "a.js"), "modified\n");

    // baseCommit in deliveryContext must still be the original source HEAD
    assert.equal(run.deliveryContext.baseCommit, baseCommit);
  } finally {
    await cleanupDir(repo);
    await cleanupDir(runDir);
  }
});

test("3A1-13: no source checkout branch/HEAD/status mutation", async () => {
  const { repo, baseCommit } = await makeRepo();
  const runDir = await mkdtemp(join(tmpdir(), "wao-rd-13-"));
  try {
    const sourceHeadBefore = execSync("git rev-parse HEAD", {
      cwd: repo, encoding: "utf8", stdio: ["pipe", "pipe", "ignore"],
    }).trim();
    const sourceBranchBefore = execSync("git branch --show-current", {
      cwd: repo, encoding: "utf8", stdio: ["pipe", "pipe", "ignore"],
    }).trim();

    const mgr = makeManager(runDir, repo, createMockFetch());
    const run = await mgr.start("test", {
      prompt: "hi",
      isolate: true,
      runId: "run_delivtest_13",
      delivery: deliveryOpts(repo, baseCommit),
    });

    // Worker writes to worktree
    await writeFile(join(run.deliveryContext.worktreePath, "src", "a.js"), "modified\n");

    const sourceHeadAfter = execSync("git rev-parse HEAD", {
      cwd: repo, encoding: "utf8", stdio: ["pipe", "pipe", "ignore"],
    }).trim();
    const sourceBranchAfter = execSync("git branch --show-current", {
      cwd: repo, encoding: "utf8", stdio: ["pipe", "pipe", "ignore"],
    }).trim();
    const sourceStatus = execSync("git status --porcelain", {
      cwd: repo, encoding: "utf8", stdio: ["pipe", "pipe", "ignore"],
    }).trim();

    assert.equal(sourceHeadAfter, sourceHeadBefore, "source HEAD must not move");
    assert.equal(sourceBranchAfter, sourceBranchBefore, "source branch must not change");
    assert.equal(sourceStatus, "", "source status must be clean");
  } finally {
    await cleanupDir(repo);
    await cleanupDir(runDir);
  }
});

test("3A1-14: prepared context can be reconstructed from run.started for resume", async () => {
  const { repo, baseCommit } = await makeRepo();
  const runDir = await mkdtemp(join(tmpdir(), "wao-rd-14-"));
  try {
    const mgr = makeManager(runDir, repo, createMockFetch());
    const run = await mgr.start("test", {
      prompt: "hi",
      isolate: true,
      runId: "run_delivtest_14",
      delivery: deliveryOpts(repo, baseCommit),
    });

    const events = await readTranscript(run.transcript.filePath);
    const started = events.find((e) => e.type === "run.started");
    // All fields needed to reconstruct delivery input must be in run.started
    assert.ok(started.delivery.mode);
    assert.ok(started.delivery.baseCommit);
    assert.ok(started.delivery.allowedPaths);
    assert.ok(started.delivery.verificationCommands || started.delivery.verificationUnavailableReason);
    assert.ok(started.worktreePath, "worktreePath must be in run.started for resume");
    assert.ok(started.worktreeBranch, "worktreeBranch must be in run.started for resume");

    // Reconstruct the delivery input from transcript
    const reconstructed = {
      runId: "run_delivtest_14",
      worktreePath: started.worktreePath,
      baseCommit: started.delivery.baseCommit,
      allowedPaths: started.delivery.allowedPaths,
      isolation: { type: "worktree", strategy: "persistent" },
      ...(started.delivery.verificationCommands
        ? { verificationCommands: started.delivery.verificationCommands }
        : { verificationUnavailableReason: started.delivery.verificationUnavailableReason }),
    };
    // The reconstructed input should be usable by inspectDelivery
    // (just verify shape — not running full inspect here as worker hasn't done work yet)
    assert.equal(reconstructed.baseCommit, baseCommit);
    assert.equal(reconstructed.worktreePath, run.deliveryContext.worktreePath);
  } finally {
    await cleanupDir(repo);
    await cleanupDir(runDir);
  }
});

test("3A1-15: delivery-enabled resume uses worktree cwd + restores scorecard + produces correct DeliveryRef", async () => {
  const { repo, baseCommit } = await makeRepo();
  const runDir = await mkdtemp(join(tmpdir(), "wao-rd-15-"));
  try {
    const mgr = makeManagerWithPackager(
      runDir, repo, createMockFetch(),
      (input) => packageDelivery(input),
    );
    const run = await mgr.start("test", {
      prompt: "hi",
      isolate: true,
      runId: "run_delivtest_15",
      delivery: deliveryOpts(repo, baseCommit),
    });
    const originalWorktree = run.deliveryContext.worktreePath;

    // Simulate worker writing to the worktree
    const { writeFile: wf } = await import("node:fs/promises");
    await wf(join(originalWorktree, "src", "a.js"), "resume modified\n");

    // Source checkout must NOT have the worker's file
    const sourceContent = await import("node:fs/promises").then(m => m.readFile(
      join(repo, "src", "a.js"), "utf8",
    ));
    assert.equal(sourceContent, "const a = 1;\n", "source must be unchanged");

    // Resume the run
    const resumedRun = await mgr.resume("run_delivtest_15", { runDir });
    assert.ok(resumedRun, "resume must succeed for delivery-enabled run");
    assert.ok(resumedRun.deliveryContext, "resumed run must have deliveryContext");
    assert.equal(resumedRun.deliveryContext.baseCommit, baseCommit);
    assert.equal(resumedRun.deliveryContext.worktreePath, originalWorktree);
    assert.deepEqual(resumedRun.deliveryContext.allowedPaths, ["src"]);

    // Resume must use worktree as effectiveCwd, NOT source repo
    assert.equal(resumedRun.effectiveCwd, originalWorktree,
      "resumed run effectiveCwd must be worktree, not source repo");

    // Scorecard rules must be restored
    assert.ok(resumedRun.scorecardRules, "resumed run must have scorecardRules");

    // Complete the resumed run — delivery must package correctly
    const result = await resumedRun.waitForCompletion({});
    assert.equal(result.completed, true, "resumed run must complete");
    assert.ok(result.delivery, "resumed run must produce delivery");
    assert.ok(result.delivery.deliveryCommit, "delivery commit must exist");
    assert.deepEqual(result.delivery.changedFiles, ["src/a.js"]);

    // Source checkout still unchanged
    const sourceContentAfter = await import("node:fs/promises").then(m => m.readFile(
      join(repo, "src", "a.js"), "utf8",
    ));
    assert.equal(sourceContentAfter, "const a = 1;\n", "source must still be unchanged");
  } finally {
    await cleanupDir(repo);
    await cleanupDir(runDir);
  }
});

test("3A1-15b: resume fails closed when delivery worktree branch has advanced", async () => {
  const { repo, baseCommit } = await makeRepo();
  const runDir = await mkdtemp(join(tmpdir(), "wao-rd-15b-"));
  try {
    const mgr = makeManager(runDir, repo, createMockFetch());
    const run = await mgr.start("test", {
      prompt: "hi",
      isolate: true,
      runId: "run_delivtest_15b",
      delivery: deliveryOpts(repo, baseCommit),
    });
    // Advance the worktree branch past base (simulating partial commit or corruption)
    const { writeFile: wf } = await import("node:fs/promises");
    await wf(join(run.deliveryContext.worktreePath, "src", "a.js"), "advanced\n");
    execSync("git add .", { cwd: run.deliveryContext.worktreePath, stdio: "ignore" });
    execSync('git commit -m "advanced"', {
      cwd: run.deliveryContext.worktreePath, stdio: "ignore",
      env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" },
    });

    // Resume should fail closed — HEAD no longer at base
    const resumedRun = await mgr.resume("run_delivtest_15b", { runDir });
    assert.equal(resumedRun, null, "resume must fail closed when worktree HEAD != base");
  } finally {
    await cleanupDir(repo);
    await cleanupDir(runDir);
  }
});

test("3A1-16: verificationUnavailableReason is accepted in delivery mode", async () => {
  const { repo, baseCommit } = await makeRepo();
  const runDir = await mkdtemp(join(tmpdir(), "wao-rd-16-"));
  try {
    const mgr = makeManager(runDir, repo, createMockFetch());
    const delivery = deliveryOpts(repo, baseCommit);
    delete delivery.verificationCommands;
    delivery.verificationUnavailableReason = "no test suite";
    const run = await mgr.start("test", {
      prompt: "hi",
      isolate: true,
      runId: "run_delivtest_16",
      delivery,
    });

    const events = await readTranscript(run.transcript.filePath);
    const started = events.find((e) => e.type === "run.started");
    assert.ok(!started.delivery.verificationCommands, "commands should be absent");
    assert.equal(started.delivery.verificationUnavailableReason, "no test suite");
    assert.equal(run.deliveryContext.verificationUnavailableReason, "no test suite");
  } finally {
    await cleanupDir(repo);
    await cleanupDir(runDir);
  }
});

// ===== Batch 3A-2: Package before terminal completion =====

/** Dummy verifier for 3A tests that focus on packaging, not verification. */
const dummyVerifier = async (deliveryRef) => ({
  delivery: {
    ...deliveryRef,
    verification: {
      ...deliveryRef.verification,
      status: "passed",
      verifiedCommit: deliveryRef.deliveryCommit,
      results: [],
    },
  },
  outcome: "passed",
});

/** Create a manager with injectable packageDeliveryFn and verifyDeliveryFn. */
function makeManagerWithPackager(runDir, repoDir, fetchImpl, packageDeliveryFn, opts = {}) {
  const config = {
    registry: "x",
    runDir,
    pollInterval: 10,
    waitTimeout: 5000,
    timeout: 5000,
    retries: 0,
    defaultIsolation: "none",
    ...opts.config,
  };
  const readRegistry = async () => ({
    getAgent(id, overrides = {}) {
      const defined = Object.fromEntries(
        Object.entries(overrides).filter(([, v]) => v !== undefined),
      );
      return {
        id,
        backend: "kimi-web",
        serveUrl: KIMI_TEST_SERVE_URL,
        cwd: repoDir ?? runDir,
        model: { id: "kimi-code/k3" },
        tokenEnv: KIMI_TEST_TOKEN_ENV,
        ...defined,
      };
    },
    listAgents() { return []; },
  });
  return new RunManager({
    config,
    readRegistry,
    // M11-8C: delivery mode requires role-contract support (to deliver the
    // control-owned Delivery Execution Contract). kimi-web declares
    // supportsRoleContract natively（role 拼进 prompt 前缀）——无需能力补丁。
    backendFor: () => new KimiWebBackend({ fetchImpl, timeout: 1000, retries: 0 }),
    packageDeliveryFn,
    verifyDeliveryFn: opts.verifyDeliveryFn ?? dummyVerifier,
  });
}

/** Mock fetch that writes a file to the worktree at prompt submission, simulating worker output. */
function createWorkerFetch({ writePath, writeContent = "modified\n" } = {}) {
  return runServer(KIMI_TEST_SERVE_URL, { writePath, writeContent, replies: ["done"] }).fetchImpl;
}

test("3A2-01: completed backend + valid diff packages exactly one delivery commit", async () => {
  const { repo, baseCommit } = await makeRepo("wao-rd-pkg-01-");
  const runDir = await mkdtemp(join(tmpdir(), "wao-rd-pkg01-"));
  let packageCount = 0;
  try {
    const mgr = makeManagerWithPackager(
      runDir, repo,
      createMockFetch(),
      (input) => { packageCount++; return packageDelivery(input); },
    );
    const run = await mgr.start("test", {
      prompt: "hi", isolate: true, runId: "run_delivtest_p01",
      delivery: deliveryOpts(repo, baseCommit),
      // Write a file to worktree to create a diff
    });
    // Simulate worker writing to the worktree
    const { writeFile: wf } = await import("node:fs/promises");
    await wf(join(run.deliveryContext.worktreePath, "src", "a.js"), "modified\n");

    const result = await run.waitForCompletion({});
    assert.equal(packageCount, 1, "packager called exactly once");
    assert.equal(result.completed, true);
    assert.ok(result.delivery, "result must contain delivery DeliveryRef");
    assert.ok(result.delivery.deliveryCommit, "deliveryRef must have deliveryCommit");
  } finally {
    await cleanupDir(repo);
    await cleanupDir(runDir);
  }
});

// TD-163（ADR-0030 收口）迁移：本测试曾以 timed_out 为合成终结器（旧代码下
// waitTimeout(5000) 到期杀掉收尾，硬记分卡无证据失败路径从未被自然行使）。
// 迁移后为 mock 自然终态：createMockFetch 立即回 assistant 文本 → done(completed)
// → 硬记分卡（requireEvidence, hard）无证据 → 如实 failed。裸跑复跑均通过
// （见 tech-debt.md TD-163 定谳：原"裸跑挂"实为同文件 3A2-06/3A2-08 的
// timed_out 合成终结器残留把裸文件跑挂死，非本测试的竞态）。
test("3A2-04: hard scorecard failure never calls packager and leaves worker diff uncommitted", async () => {
  const { repo, baseCommit } = await makeRepo("wao-rd-pkg-04-");
  const runDir = await mkdtemp(join(tmpdir(), "wao-rd-pkg04-"));
  let packageCount = 0;
  try {
    const mgr = makeManagerWithPackager(
      runDir, repo,
      createMockFetch(),
      () => { packageCount++; return {}; },
    );
    const run = await mgr.start("test", {
      prompt: "hi", isolate: true, runId: "run_delivtest_p04",
      delivery: deliveryOpts(repo, baseCommit),
      scorecardMode: "hard",
    });
    // Don't write any files → no evidence → hard scorecard fails naturally.
    const result = await run.waitForCompletion({});
    assert.equal(packageCount, 0, "packager must not be called on hard scorecard failure");
    assert.equal(result.completed, false);
    assert.equal(result.failed, true, "hard scorecard failure must terminal as failed (natural path)");
    assert.equal(run.state, "failed");

    const events = await readTranscript(run.transcript.filePath);
    const scorecardChecked = events.find((e) => e.type === "scorecard.checked");
    assert.ok(scorecardChecked, "scorecard.checked must exist (natural hard-gate exercise)");
    assert.equal(scorecardChecked.passed, false, "hard scorecard must fail without evidence");
    assert.ok(!events.some((e) => e.type === "run.timed_out"), "no synthetic run.timed_out");
  } finally {
    await cleanupDir(repo);
    await cleanupDir(runDir);
  }
});

test("3A2-05: backend failure never calls packager", async () => {
  const { repo, baseCommit } = await makeRepo("wao-rd-pkg-05-");
  const runDir = await mkdtemp(join(tmpdir(), "wao-rd-pkg05-"));
  let packageCount = 0;
  try {
    // Mock where the transcript poll throws → streamEvents emits done(failed)
    const failingFetch = runServer(KIMI_TEST_SERVE_URL, { failTranscriptAfterSubmit: "backend gone" }).fetchImpl;
    const mgr = makeManagerWithPackager(
      runDir, repo, failingFetch,
      () => { packageCount++; return {}; },
    );
    const run = await mgr.start("test", {
      prompt: "hi", isolate: true, runId: "run_delivtest_p05",
      delivery: deliveryOpts(repo, baseCommit),
    });
    try {
      await run.waitForCompletion({ waitTimeout: 500, pollInterval: 10 });
    } catch { /* expected backend failure */ }
    assert.equal(packageCount, 0, "packager must not be called on backend failure");
  } finally {
    await cleanupDir(repo);
    await cleanupDir(runDir);
  }
});

test("3A2-09: empty diff produces run.delivery_failed, run.error phase=delivery, terminal failed, deliveryError", async () => {
  const { repo, baseCommit } = await makeRepo("wao-rd-pkg-09-");
  const runDir = await mkdtemp(join(tmpdir(), "wao-rd-pkg09-"));
  try {
    const mgr = makeManagerWithPackager(
      runDir, repo, createMockFetch(),
      (input) => packageDelivery(input), // real packager — will hit empty_diff
    );
    const run = await mgr.start("test", {
      prompt: "hi", isolate: true, runId: "run_delivtest_p09",
      delivery: deliveryOpts(repo, baseCommit),
    });
    // Don't write any files → empty diff → packaging fails

    const result = await run.waitForCompletion({});
    assert.equal(result.completed, false, "must not be completed");
    assert.equal(result.failed, true, "must be failed");
    assert.equal(result.aborted, false, "failed delivery result must include aborted:false");
    assert.ok(result.deliveryError, "must have deliveryError");
    assert.equal(result.deliveryError.code, "empty_diff");

    // Check transcript events
    const events = await readTranscript(run.transcript.filePath);
    const deliveryFailed = events.find((e) => e.type === "run.delivery_failed");
    assert.ok(deliveryFailed, "must have run.delivery_failed event");
    assert.equal(deliveryFailed.deliveryCode, "empty_diff");
    assert.equal(deliveryFailed.workerDeclared, undefined, "普通空 diff（worker 没上报停手）不带 workerDeclared");
    const runError = events.find((e) => e.type === "run.error" && e.phase === "delivery");
    assert.ok(runError, "must have run.error phase=delivery");
    assert.equal(run.state, "failed");
  } finally {
    await cleanupDir(repo);
    await cleanupDir(runDir);
  }
});

// 2026-10-12 消费者侧反馈（run_20261012103335551tyb6kp）：worker 因任务书自相矛盾
// 按交付合同停手并上报 SCOPE_EXPANSION_REQUIRED，控制面只记成 empty_diff——
// 诊断面看不出"明确拒绝并说明了原因"与"什么都没做"的区别。
test("3A2-09b: empty diff + worker reported SCOPE_EXPANSION_REQUIRED → closed-set workerDeclared on both events, extra diagnosis fact, no free text", async () => {
  const { repo, baseCommit } = await makeRepo("wao-rd-pkg-09b-");
  const runDir = await mkdtemp(join(tmpdir(), "wao-rd-pkg09b-"));
  try {
    const refusal = "`SCOPE_EXPANSION_REQUIRED: Temp — fixtures must live outside the authorized paths`\n\n- changed files: none";
    const mgr = makeManagerWithPackager(
      runDir, repo, createMockFetch({ replies: [refusal] }),
      (input) => packageDelivery(input), // real packager — empty diff
    );
    const run = await mgr.start("test", {
      prompt: "hi", isolate: true, runId: "run_delivtest_p09b",
      delivery: deliveryOpts(repo, baseCommit),
    });
    const result = await run.waitForCompletion({});
    assert.equal(result.failed, true);
    assert.equal(result.deliveryError.code, "empty_diff", "失败码闭集不变");

    const events = await readTranscript(run.transcript.filePath);
    const deliveryFailed = events.find((e) => e.type === "run.delivery_failed");
    const runError = events.find((e) => e.type === "run.error" && e.phase === "delivery");
    assert.equal(deliveryFailed.deliveryCode, "empty_diff");
    assert.equal(deliveryFailed.workerDeclared, "scope_expansion_required");
    assert.equal(runError.workerDeclared, "scope_expansion_required");
    assert.match(deliveryFailed.message, /stopped on purpose and reported SCOPE_EXPANSION_REQUIRED/);
    assert.ok(!JSON.stringify([deliveryFailed, runError]).includes("fixtures must live"),
      "worker 的路径/理由自由文本不进控制面事件");

    const { diagnoseFailure } = await import("../../src/diagnosis.js");
    const facts = diagnoseFailure(events, "run_delivtest_p09b").evidence.map((x) => x.fact);
    assert.equal(facts.length, 2);
    assert.match(facts[1], /worker stopped on purpose and reported SCOPE_EXPANSION_REQUIRED/);
    // 未绑定调用方不消费（既有 fail-closed 绑定纪律不变）；未知标记值不出第二条事实
    assert.notEqual(diagnoseFailure(events).category, "delivery_packaging_failed");
    const forged = events.map((e) => (e.type === "run.delivery_failed" ? { ...e, workerDeclared: "something_else" } : e));
    assert.equal(diagnoseFailure(forged, "run_delivtest_p09b").evidence.length, 1);
  } finally {
    await cleanupDir(repo);
    await cleanupDir(runDir);
  }
});

test("3A2-11: unknown packager exception maps to delivery_error without stack/stderr leakage", async () => {
  const { repo, baseCommit } = await makeRepo("wao-rd-pkg-11-");
  const runDir = await mkdtemp(join(tmpdir(), "wao-rd-pkg11-"));
  try {
    const mgr = makeManagerWithPackager(
      runDir, repo, createMockFetch(),
      () => { throw new Error("something broke: /secret/path api_key=123"); },
    );
    const run = await mgr.start("test", {
      prompt: "hi", isolate: true, runId: "run_delivtest_p11",
      delivery: deliveryOpts(repo, baseCommit),
    });
    // Write a file so diff is non-empty (gets past empty_diff to actual package call)
    const { writeFile: wf } = await import("node:fs/promises");
    await wf(join(run.deliveryContext.worktreePath, "src", "a.js"), "modified\n");

    const result = await run.waitForCompletion({});
    assert.equal(result.failed, true);
    assert.ok(result.deliveryError);
    assert.equal(result.deliveryError.code, "delivery_error");
    // Must not leak the stack trace or secret details
    assert.ok(!result.deliveryError.message.includes("api_key"),
      "deliveryError message must not leak secret values");
    assert.ok(!result.deliveryError.message.includes("/secret/path"),
      "deliveryError message must not leak paths");

    const events = await readTranscript(run.transcript.filePath);
    const deliveryFailed = events.find((e) => e.type === "run.delivery_failed");
    assert.ok(deliveryFailed);
    assert.equal(deliveryFailed.deliveryCode, "delivery_error");
    assert.ok(!JSON.stringify(deliveryFailed).includes("api_key"),
      "transcript must not leak secrets");
  } finally {
    await cleanupDir(repo);
    await cleanupDir(runDir);
  }
});

test("3A2-12: success result includes exact DeliveryRef returned by packager", async () => {
  const { repo, baseCommit } = await makeRepo("wao-rd-pkg-12-");
  const runDir = await mkdtemp(join(tmpdir(), "wao-rd-pkg12-"));
  try {
    const mgr = makeManagerWithPackager(
      runDir, repo, createMockFetch(),
      (input) => packageDelivery(input),
    );
    const run = await mgr.start("test", {
      prompt: "hi", isolate: true, runId: "run_delivtest_p12",
      delivery: deliveryOpts(repo, baseCommit),
    });
    const { writeFile: wf } = await import("node:fs/promises");
    await wf(join(run.deliveryContext.worktreePath, "src", "a.js"), "modified\n");

    const result = await run.waitForCompletion({});
    assert.ok(result.delivery, "result must contain delivery");
    assert.ok(result.delivery.deliveryCommit, "deliveryCommit must be set");
    assert.equal(result.delivery.schemaVersion, 1);
    assert.equal(result.delivery.kind, "git_commit");
    assert.equal(result.delivery.baseCommit, baseCommit);
    assert.equal(result.delivery.branch, "wao/run_delivtest_p12");
  } finally {
    await cleanupDir(repo);
    await cleanupDir(runDir);
  }
});

test("3A2-13: success event stores exact DeliveryRef under delivery", async () => {
  const { repo, baseCommit } = await makeRepo("wao-rd-pkg-13-");
  const runDir = await mkdtemp(join(tmpdir(), "wao-rd-pkg13-"));
  try {
    const mgr = makeManagerWithPackager(
      runDir, repo, createMockFetch(),
      (input) => packageDelivery(input),
    );
    const run = await mgr.start("test", {
      prompt: "hi", isolate: true, runId: "run_delivtest_p13",
      delivery: deliveryOpts(repo, baseCommit),
    });
    const { writeFile: wf } = await import("node:fs/promises");
    await wf(join(run.deliveryContext.worktreePath, "src", "a.js"), "modified\n");

    const result = await run.waitForCompletion({});
    const events = await readTranscript(run.transcript.filePath);
    const deliveryCreated = events.find((e) => e.type === "run.delivery_created");
    assert.ok(deliveryCreated, "must have run.delivery_created event");
    assert.ok(deliveryCreated.delivery, "event must contain delivery DeliveryRef");
    assert.equal(deliveryCreated.delivery.deliveryCommit, result.delivery.deliveryCommit);
  } finally {
    await cleanupDir(repo);
    await cleanupDir(runDir);
  }
});

test("3A2-14: event order on success is scorecard.checked -> delivery_created -> completed -> state_change", async () => {
  const { repo, baseCommit } = await makeRepo("wao-rd-pkg-14-");
  const runDir = await mkdtemp(join(tmpdir(), "wao-rd-pkg14-"));
  try {
    const mgr = makeManagerWithPackager(
      runDir, repo, createMockFetch(),
      (input) => packageDelivery(input),
    );
    const run = await mgr.start("test", {
      prompt: "hi", isolate: true, runId: "run_delivtest_p14",
      delivery: deliveryOpts(repo, baseCommit),
      scorecardMode: "warn", // default warn
    });
    const { writeFile: wf } = await import("node:fs/promises");
    await wf(join(run.deliveryContext.worktreePath, "src", "a.js"), "modified\n");

    await run.waitForCompletion({});
    const events = await readTranscript(run.transcript.filePath);
    const deliveryCreatedIdx = events.findIndex((e) => e.type === "run.delivery_created");
    const completedIdx = events.findIndex((e) => e.type === "run.completed");
    const stateChangeCompletedIdx = events.findIndex(
      (e) => e.type === "run.state_change" && e.to === "completed",
    );

    assert.ok(deliveryCreatedIdx >= 0, "delivery_created must exist");
    assert.ok(completedIdx >= 0, "run.completed must exist");
    assert.ok(stateChangeCompletedIdx >= 0, "state_change completed must exist");
    assert.ok(deliveryCreatedIdx < completedIdx, "delivery_created before run.completed");
    assert.ok(completedIdx < stateChangeCompletedIdx || completedIdx === stateChangeCompletedIdx - 1,
      "run.completed before or adjacent to state_change completed");
  } finally {
    await cleanupDir(repo);
    await cleanupDir(runDir);
  }
});

test("3A2-15: event order on packaging failure is delivery_failed -> run.error -> state_change failed", async () => {
  const { repo, baseCommit } = await makeRepo("wao-rd-pkg-15-");
  const runDir = await mkdtemp(join(tmpdir(), "wao-rd-pkg15-"));
  try {
    const mgr = makeManagerWithPackager(
      runDir, repo, createMockFetch(),
      (input) => packageDelivery(input), // will hit empty_diff
    );
    const run = await mgr.start("test", {
      prompt: "hi", isolate: true, runId: "run_delivtest_p15",
      delivery: deliveryOpts(repo, baseCommit),
    });
    // No file write → empty diff

    await run.waitForCompletion({});
    const events = await readTranscript(run.transcript.filePath);
    const deliveryFailedIdx = events.findIndex((e) => e.type === "run.delivery_failed");
    const runErrorIdx = events.findIndex((e) => e.type === "run.error" && e.phase === "delivery");
    const stateChangeFailedIdx = events.findIndex(
      (e) => e.type === "run.state_change" && e.to === "failed",
    );

    assert.ok(deliveryFailedIdx >= 0, "delivery_failed must exist");
    assert.ok(runErrorIdx >= 0, "run.error phase=delivery must exist");
    assert.ok(stateChangeFailedIdx >= 0, "state_change failed must exist");
    assert.ok(deliveryFailedIdx < runErrorIdx, "delivery_failed before run.error");
  } finally {
    await cleanupDir(repo);
    await cleanupDir(runDir);
  }
});

test("3A2-16: package function is called exactly once even if result read multiple times", async () => {
  const { repo, baseCommit } = await makeRepo("wao-rd-pkg-16-");
  const runDir = await mkdtemp(join(tmpdir(), "wao-rd-pkg16-"));
  let packageCount = 0;
  try {
    const mgr = makeManagerWithPackager(
      runDir, repo, createMockFetch(),
      (input) => { packageCount++; return packageDelivery(input); },
    );
    const run = await mgr.start("test", {
      prompt: "hi", isolate: true, runId: "run_delivtest_p16",
      delivery: deliveryOpts(repo, baseCommit),
    });
    const { writeFile: wf } = await import("node:fs/promises");
    await wf(join(run.deliveryContext.worktreePath, "src", "a.js"), "modified\n");

    await run.waitForCompletion({});
    // Reading result again or transcript multiple times should not re-package
    await readTranscript(run.transcript.filePath);
    await readTranscript(run.transcript.filePath);
    assert.equal(packageCount, 1, "packager called exactly once");
  } finally {
    await cleanupDir(repo);
    await cleanupDir(runDir);
  }
});

test("3A2-17: ordinary non-delivery completed run never calls packager and retains event shape", async () => {
  const { repo } = await makeRepo("wao-rd-pkg-17-");
  const runDir = await mkdtemp(join(tmpdir(), "wao-rd-pkg17-"));
  let packageCount = 0;
  try {
    const mgr = makeManagerWithPackager(
      runDir, repo, createMockFetch(),
      () => { packageCount++; return {}; },
    );
    const run = await mgr.start("test", {
      prompt: "hi", isolate: true, runId: "run_delivtest_p17",
      // No delivery option
    });
    const result = await run.waitForCompletion({});
    assert.equal(packageCount, 0, "packager must not be called for non-delivery run");
    assert.equal(result.completed, true);
    assert.ok(!result.delivery, "result must not contain delivery for ordinary run");
    assert.ok(!result.deliveryError, "result must not contain deliveryError");
  } finally {
    await cleanupDir(repo);
    await cleanupDir(runDir);
  }
});

test("3A2-21: source checkout remains unchanged; only wao/<runId> advances", async () => {
  const { repo, baseCommit } = await makeRepo("wao-rd-pkg-21-");
  const runDir = await mkdtemp(join(tmpdir(), "wao-rd-pkg21-"));
  try {
    const sourceHeadBefore = execSync("git rev-parse HEAD", {
      cwd: repo, encoding: "utf8", stdio: ["pipe", "pipe", "ignore"],
    }).trim();

    const mgr = makeManagerWithPackager(
      runDir, repo, createMockFetch(),
      (input) => packageDelivery(input),
    );
    const run = await mgr.start("test", {
      prompt: "hi", isolate: true, runId: "run_delivtest_p21",
      delivery: deliveryOpts(repo, baseCommit),
    });
    const { writeFile: wf } = await import("node:fs/promises");
    await wf(join(run.deliveryContext.worktreePath, "src", "a.js"), "modified\n");
    await run.waitForCompletion({});

    const sourceHeadAfter = execSync("git rev-parse HEAD", {
      cwd: repo, encoding: "utf8", stdio: ["pipe", "pipe", "ignore"],
    }).trim();
    assert.equal(sourceHeadAfter, sourceHeadBefore, "source HEAD must not move");
  } finally {
    await cleanupDir(repo);
    await cleanupDir(runDir);
  }
});

test("3A2-22: successful worktree remains persistent and clean at delivery commit", async () => {
  const { repo, baseCommit } = await makeRepo("wao-rd-pkg-22-");
  const runDir = await mkdtemp(join(tmpdir(), "wao-rd-pkg22-"));
  try {
    const mgr = makeManagerWithPackager(
      runDir, repo, createMockFetch(),
      (input) => packageDelivery(input),
    );
    const run = await mgr.start("test", {
      prompt: "hi", isolate: true, runId: "run_delivtest_p22",
      delivery: deliveryOpts(repo, baseCommit),
    });
    const { writeFile: wf } = await import("node:fs/promises");
    await wf(join(run.deliveryContext.worktreePath, "src", "a.js"), "modified\n");
    const result = await run.waitForCompletion({});

    const wtPath = run.deliveryContext.worktreePath;
    assert.ok(existsSync(wtPath), "worktree must persist after delivery");

    const wtHead = execSync("git rev-parse HEAD", {
      cwd: wtPath, encoding: "utf8", stdio: ["pipe", "pipe", "ignore"],
    }).trim();
    assert.equal(wtHead, result.delivery.deliveryCommit, "worktree HEAD = delivery commit");

    const wtStatus = execSync("git status --porcelain", {
      cwd: wtPath, encoding: "utf8", stdio: ["pipe", "pipe", "ignore"],
    }).trim();
    assert.equal(wtStatus, "", "worktree must be clean");
  } finally {
    await cleanupDir(repo);
    await cleanupDir(runDir);
  }
});

test("3A2-23: acceptance/integration remain pending; verification updated by verifier", async () => {
  const { repo, baseCommit } = await makeRepo("wao-rd-pkg-23-");
  const runDir = await mkdtemp(join(tmpdir(), "wao-rd-pkg23-"));
  try {
    const mgr = makeManagerWithPackager(
      runDir, repo, createMockFetch(),
      (input) => packageDelivery(input),
    );
    const run = await mgr.start("test", {
      prompt: "hi", isolate: true, runId: "run_delivtest_p23",
      delivery: deliveryOpts(repo, baseCommit),
    });
    const { writeFile: wf } = await import("node:fs/promises");
    await wf(join(run.deliveryContext.worktreePath, "src", "a.js"), "modified\n");
    const result = await run.waitForCompletion({});

    // Verification was run (dummy verifier → passed)
    assert.equal(result.delivery.verification.status, "passed");
    // Acceptance and integration remain pending (Phase 3C)
    assert.equal(result.delivery.acceptance.status, "pending");
    assert.equal(result.delivery.integration.status, "pending");

    // No Phase 3C acceptance/integration events
    const events = await readTranscript(run.transcript.filePath);
    assert.ok(!events.some((e) => e.type === "run.delivery_accepted"), "no acceptance event");
    assert.ok(!events.some((e) => e.type === "run.delivery_integrated"), "no integration event");
  } finally {
    await cleanupDir(repo);
    await cleanupDir(runDir);
  }
});

test("3A2-19: race — external aborted terminal wins during packaging; delivery_created as attempt fact", async () => {
  const { repo, baseCommit } = await makeRepo("wao-rd-pkg-19-");
  const runDir = await mkdtemp(join(tmpdir(), "wao-rd-pkg19-"));
  try {
    // Inject a packager that performs an external aborted transition before returning
    const racingPackager = async (input) => {
      const ref = packageDelivery(input);
      // After packaging succeeds, simulate external abort winning
      // by writing an aborted terminal state to the transcript
      const transcriptPath = run._testTranscriptPath;
      if (transcriptPath) {
        const { JsonlTranscript } = await import("../../src/transcript.js");
        const ts = new JsonlTranscript(transcriptPath, {
          runId: input.runId, agentId: "test",
        });
        await ts.transitionState("running", "aborted", "external_abort", {
          factEvents: [{ type: "run.aborted", payload: { reason: "external" } }],
        });
      }
      return ref;
    };

    const mgr = makeManagerWithPackager(runDir, repo, createMockFetch(), racingPackager);
    const run = await mgr.start("test", {
      prompt: "hi", isolate: true, runId: "run_delivtest_p19",
      delivery: deliveryOpts(repo, baseCommit),
    });
    // Expose transcript path for the racing packager
    run._testTranscriptPath = run.transcript.filePath;

    const { writeFile: wf } = await import("node:fs/promises");
    await wf(join(run.deliveryContext.worktreePath, "src", "a.js"), "modified\n");

    const result = await run.waitForCompletion({});
    // The external aborted terminal won
    assert.equal(result.aborted, true, "result must reflect aborted terminal");
    // But delivery is still present (recoverable artifact)
    assert.ok(result.delivery, "delivery must be present even on rejected race");
    assert.ok(result.delivery.deliveryCommit, "delivery commit must exist");

    // Transcript must have delivery_created as an attempt fact
    const events = await readTranscript(run.transcript.filePath);
    const deliveryCreated = events.find((e) => e.type === "run.delivery_created");
    assert.ok(deliveryCreated, "delivery_created must be in transcript");

    // Only one terminal state_change
    const terminalStateChanges = events.filter(
      (e) => e.type === "run.state_change" && ["completed", "failed", "aborted", "timed_out"].includes(e.to),
    );
    assert.equal(terminalStateChanges.length, 1, "exactly one terminal state change");
    assert.equal(terminalStateChanges[0].to, "aborted", "terminal must be aborted");
  } finally {
    await cleanupDir(repo);
    await cleanupDir(runDir);
  }
});

test("3A2-20: race — external aborted terminal wins during packaging that throws; delivery_failed as attempt fact", async () => {
  const { repo, baseCommit } = await makeRepo("wao-rd-pkg-20-");
  const runDir = await mkdtemp(join(tmpdir(), "wao-rd-pkg20-"));
  try {
    // Inject a packager that writes external aborted terminal, then throws
    const racingFailingPackager = async (input) => {
      // First simulate external abort winning
      const transcriptPath = run._testTranscriptPath;
      if (transcriptPath) {
        const { JsonlTranscript } = await import("../../src/transcript.js");
        const ts = new JsonlTranscript(transcriptPath, {
          runId: input.runId, agentId: "test",
        });
        await ts.transitionState("running", "aborted", "external_abort", {
          factEvents: [{ type: "run.aborted", payload: { reason: "external" } }],
        });
      }
      // Then throw — packaging failed
      throw new Error("packaging exploded");
    };

    const mgr = makeManagerWithPackager(runDir, repo, createMockFetch(), racingFailingPackager);
    const run = await mgr.start("test", {
      prompt: "hi", isolate: true, runId: "run_delivtest_p20",
      delivery: deliveryOpts(repo, baseCommit),
    });
    run._testTranscriptPath = run.transcript.filePath;

    const { writeFile: wf } = await import("node:fs/promises");
    await wf(join(run.deliveryContext.worktreePath, "src", "a.js"), "modified\n");

    const result = await run.waitForCompletion({});
    assert.equal(result.aborted, true, "result must reflect aborted terminal");
    assert.ok(result.deliveryError, "deliveryError must be present");

    const events = await readTranscript(run.transcript.filePath);
    const deliveryFailed = events.find((e) => e.type === "run.delivery_failed");
    assert.ok(deliveryFailed, "delivery_failed must be in transcript");

    const terminalStateChanges = events.filter(
      (e) => e.type === "run.state_change" && ["completed", "failed", "aborted", "timed_out"].includes(e.to),
    );
    assert.equal(terminalStateChanges.length, 1, "exactly one terminal state change");
    assert.equal(terminalStateChanges[0].to, "aborted", "terminal must be aborted");
  } finally {
    await cleanupDir(repo);
    await cleanupDir(runDir);
  }
});

// ===== Batch 3A-2: Missing mandatory test coverage (audit follow-up) =====

test("3A2-02: hard scorecard pass packages after scorecard.checked and before terminal completed", async () => {
  const { repo, baseCommit } = await makeRepo("wao-rd-pkg-02-");
  const runDir = await mkdtemp(join(tmpdir(), "wao-rd-pkg02-"));
  let packageCount = 0;
  try {
    const mgr = makeManagerWithPackager(
      runDir, repo, createMockFetch(),
      (input) => { packageCount++; return packageDelivery(input); },
    );
    const run = await mgr.start("test", {
      prompt: "hi", isolate: true, runId: "run_delivtest_p02",
      delivery: deliveryOpts(repo, baseCommit),
      // Explicit hard scorecard with requireAssistantText only (mock provides assistant text)
      scorecard: { rules: { requireAssistantText: true, mode: "hard" } },
    });
    const { writeFile: wf } = await import("node:fs/promises");
    await wf(join(run.deliveryContext.worktreePath, "src", "a.js"), "modified\n");

    const result = await run.waitForCompletion({});
    assert.equal(packageCount, 1, "packager called exactly once after hard scorecard pass");
    assert.equal(result.completed, true);
    assert.ok(result.delivery, "delivery must be present");

    const events = await readTranscript(run.transcript.filePath);
    // Verify hard scorecard actually passed (not warn)
    const scorecardChecked = events.find((e) => e.type === "scorecard.checked");
    assert.ok(scorecardChecked, "scorecard.checked must exist");
    assert.equal(scorecardChecked.passed, true, "hard scorecard must pass");
    // Verify scorecard.checked is before delivery_created
    const scorecardIdx = events.findIndex((e) => e.type === "scorecard.checked");
    const deliveryIdx = events.findIndex((e) => e.type === "run.delivery_created");
    assert.ok(deliveryIdx >= 0, "delivery_created must exist");
    assert.ok(scorecardIdx < deliveryIdx, "scorecard.checked before delivery_created");

    // Verify scorecard.rules persisted inside delivery metadata in run.started
    const started = events.find((e) => e.type === "run.started");
    assert.ok(started.delivery?.scorecardRules, "delivery.scorecardRules must be persisted");
    assert.equal(started.delivery.scorecardRules.mode, "hard", "persisted mode must be hard");
  } finally {
    await cleanupDir(repo);
    await cleanupDir(runDir);
  }
});

test("3A2-03: warn-mode scorecard failure records warning and still packages", async () => {
  const { repo, baseCommit } = await makeRepo("wao-rd-pkg-03-");
  const runDir = await mkdtemp(join(tmpdir(), "wao-rd-pkg03-"));
  let packageCount = 0;
  try {
    const mgr = makeManagerWithPackager(
      runDir, repo, createMockFetch(),
      (input) => { packageCount++; return packageDelivery(input); },
    );
    const run = await mgr.start("test", {
      prompt: "hi", isolate: true, runId: "run_delivtest_p03",
      delivery: deliveryOpts(repo, baseCommit),
      scorecardMode: "warn",
    });
    const { writeFile: wf } = await import("node:fs/promises");
    await wf(join(run.deliveryContext.worktreePath, "src", "a.js"), "modified\n");

    const result = await run.waitForCompletion({});
    assert.equal(packageCount, 1, "packager must be called even with warn scorecard failure");
    assert.equal(result.completed, true, "warn scorecard failure does not block completion");

    const events = await readTranscript(run.transcript.filePath);
    const scorecardWarn = events.find((e) => e.type === "scorecard.warn");
    assert.ok(scorecardWarn, "scorecard.warn event must exist");
  } finally {
    await cleanupDir(repo);
    await cleanupDir(runDir);
  }
});

// TD-163（ADR-0030 收口）迁移：原形状依赖 timed_out 合成终结器（到期杀 →
// result.timedOut===true）。新语义：到期=通知不杀——run.observation_deadline_reached
// 落盘、监督继续；终止归 Lead。迁移后：等到期事实落盘，由测试显式行使 Lead 决定
// （AbortSignal stop，M10-pre3C 外部中止臂），断言到期与 stop 都不触碰 packager，
// 且全程无 timed_out。
test("3A2-06: wait deadline expiry notifies (never kills) and never calls packager", async () => {
  const { repo, baseCommit } = await makeRepo("wao-rd-pkg-06-");
  const runDir = await mkdtemp(join(tmpdir(), "wao-rd-pkg06-"));
  let packageCount = 0;
  try {
    // transcript 轮恒 running——永不完成（到期只通知不杀的构造形状）
    const timeoutFetch = runServer(KIMI_TEST_SERVE_URL, { delayMs: Infinity }).fetchImpl;
    const mgr = makeManagerWithPackager(
      runDir, repo, timeoutFetch,
      () => { packageCount++; return {}; },
    );
    const run = await mgr.start("test", {
      prompt: "hi", isolate: true, runId: "run_delivtest_p06",
      delivery: deliveryOpts(repo, baseCommit),
    });
    const stop = new AbortController();
    const waitPromise = run.waitForCompletion({ waitTimeout: 200, pollInterval: 10, signal: stop.signal });
    // 到期事实必然落盘（通知器职责）——观察它，而非睡眠。
    await waitForTranscriptFact(run.transcript.filePath, "run.observation_deadline_reached");
    assert.equal(packageCount, 0, "packager must not be called at deadline expiry (notify, not kill)");
    // Lead 的决定：显式 stop。终态来自 Lead，不来自时钟。
    stop.abort();
    const result = await waitPromise;
    assert.equal(packageCount, 0, "packager must not be called on non-completion stop");
    assert.equal(result.completed, false, "must not be completed");
    assert.equal(result.aborted, true, "terminal comes from the Lead's stop (aborted)");
    const events = await readTranscript(run.transcript.filePath);
    assert.ok(!events.some((e) => e.type === "run.timed_out"),
      "ADR-0030: deadline expiry must never fabricate run.timed_out");
    assert.ok(!events.some((e) => e.type === "run.state_change" && e.to === "timed_out"),
      "ADR-0030: no timed_out terminal state");
  } finally {
    await cleanupDir(repo);
    await cleanupDir(runDir);
  }
});

test("3A2-07: budget failure never calls packager", async () => {
  const { repo, baseCommit } = await makeRepo("wao-rd-pkg-07-");
  const runDir = await mkdtemp(join(tmpdir(), "wao-rd-pkg07-"));
  let packageCount = 0;
  try {
    // Mock whose completed turn carries a large usage → the metrics event the
    // kimi-web backend emits（completed 轮 steps[].usage 求和）trips the budget
    // gate before done(completed) reaches packaging.
    const budgetFetch = runServer(KIMI_TEST_SERVE_URL, {
      replies: ["done"],
      usage: { inputOther: 1000, output: 1000, inputCacheRead: 0, inputCacheCreation: 0 },
    }).fetchImpl;
    const mgr = makeManagerWithPackager(
      runDir, repo, budgetFetch,
      () => { packageCount++; return {}; },
    );
    const run = await mgr.start("test", {
      prompt: "hi", isolate: true, runId: "run_delivtest_p07",
      delivery: deliveryOpts(repo, baseCommit),
    });
    // Pass token budget via waitForCompletion options
    const result = await run.waitForCompletion({ tokenBudget: 10, tokenBudgetMultiplier: 1 });
    assert.equal(packageCount, 0, "packager must not be called on budget failure");
    assert.equal(result.budgetExceeded, true, "must be budget exceeded");
  } finally {
    await cleanupDir(repo);
    await cleanupDir(runDir);
  }
});

test("3A2-08: manual abort before packaging never calls packager", async () => {
  const { repo, baseCommit } = await makeRepo("wao-rd-pkg-08-");
  const runDir = await mkdtemp(join(tmpdir(), "wao-rd-pkg08-"));
  let packageCount = 0;
  try {
    // transcript 轮恒 running——永不完成（手动 abort 的构造形状）
    const slowFetch = runServer(KIMI_TEST_SERVE_URL, { delayMs: Infinity }).fetchImpl;
    const mgr = makeManagerWithPackager(
      runDir, repo, slowFetch,
      () => { packageCount++; return {}; },
    );
    const run = await mgr.start("test", {
      prompt: "hi", isolate: true, runId: "run_delivtest_p08",
      delivery: deliveryOpts(repo, baseCommit),
    });

    await run.abort("user");
    const result = await run.waitForCompletion({ waitTimeout: 5000, pollInterval: 10 });
    assert.equal(packageCount, 0, "packager must not be called on abort");
    assert.equal(result.completed, false, "must not be completed");
  } finally {
    await cleanupDir(repo);
    await cleanupDir(runDir);
  }
});

test("3A2-10: disallowed path produces failed lifecycle with original delivery code", async () => {
  const { repo, baseCommit } = await makeRepo("wao-rd-pkg-10-");
  const runDir = await mkdtemp(join(tmpdir(), "wao-rd-pkg10-"));
  try {
    const mgr = makeManagerWithPackager(
      runDir, repo, createMockFetch(),
      (input) => packageDelivery(input),
    );
    const run = await mgr.start("test", {
      prompt: "hi", isolate: true, runId: "run_delivtest_p10",
      delivery: deliveryOpts(repo, baseCommit),
    });
    const { writeFile: wf } = await import("node:fs/promises");
    await wf(join(run.deliveryContext.worktreePath, "README.md"), "# changed\n");

    const result = await run.waitForCompletion({});
    assert.equal(result.failed, true, "must be failed");
    assert.ok(result.deliveryError, "must have deliveryError");
    assert.equal(result.deliveryError.code, "disallowed_path");

    const events = await readTranscript(run.transcript.filePath);
    const deliveryFailed = events.find((e) => e.type === "run.delivery_failed");
    assert.ok(deliveryFailed);
    assert.equal(deliveryFailed.deliveryCode, "disallowed_path");
    assert.equal(run.state, "failed");
  } finally {
    await cleanupDir(repo);
    await cleanupDir(runDir);
  }
});

test("3A2-18: external terminal wins before package gate — no Git commit and no delivery event", async () => {
  const { repo, baseCommit } = await makeRepo("wao-rd-pkg-18-");
  const runDir = await mkdtemp(join(tmpdir(), "wao-rd-pkg18-"));
  let packageCount = 0;
  try {
    // Mock that completes the turn so backend reports done:completed.
    // But we externally claim aborted before waitForCompletion reaches packaging.
    const completeFetch = runServer(KIMI_TEST_SERVE_URL, { replies: ["done"] }).fetchImpl;

    const mgr = makeManagerWithPackager(
      runDir, repo, completeFetch,
      () => { packageCount++; return {}; },
    );
    const run = await mgr.start("test", {
      prompt: "hi", isolate: true, runId: "run_delivtest_p18",
      delivery: deliveryOpts(repo, baseCommit),
    });

    const { writeFile: wf } = await import("node:fs/promises");
    await wf(join(run.deliveryContext.worktreePath, "src", "a.js"), "modified\n");

    // Deterministically claim aborted terminal BEFORE waitForCompletion.
    // The run is in "submitted" state. We claim aborted via the same transcript.
    const { JsonlTranscript } = await import("../../src/transcript.js");
    const extTs = new JsonlTranscript(run.transcript.filePath, {
      runId: "run_delivtest_p18", agentId: "test",
      initialSeq: run.transcript.seq,
    });
    const claimResult = await extTs.transitionState("submitted", "aborted", "external_stop", {
      factEvents: [{ type: "run.aborted", payload: { reason: "external" } }],
    });
    assert.equal(claimResult.accepted, true, "external aborted claim must be accepted");

    // Now waitForCompletion — it should detect the external terminal and return
    // a loser result without calling the packager.
    const result = await run.waitForCompletion({ waitTimeout: 2000, pollInterval: 10 });

    // Deterministic assertions
    assert.equal(packageCount, 0, "packager must not be called when external terminal exists");
    assert.equal(result.aborted, true, "result must reflect aborted terminal");

    // Transcript: exactly one terminal state_change, and it's aborted
    const events = await readTranscript(run.transcript.filePath);
    const terminalStateChanges = events.filter(
      (e) => e.type === "run.state_change" && ["completed", "failed", "aborted", "timed_out"].includes(e.to),
    );
    assert.equal(terminalStateChanges.length, 1, "exactly one terminal state change");
    assert.equal(terminalStateChanges[0].to, "aborted", "terminal must be aborted");

    // No delivery events at all
    assert.ok(!events.some((e) => e.type === "run.delivery_created"), "no delivery_created");
    assert.ok(!events.some((e) => e.type === "run.delivery_failed"), "no delivery_failed");
  } finally {
    await cleanupDir(repo);
    await cleanupDir(runDir);
  }
});

test("3A1-15c: resume restores hard scorecard mode (not downgraded to warn)", async () => {
  const { repo, baseCommit } = await makeRepo();
  const runDir = await mkdtemp(join(tmpdir(), "wao-rd-15c-"));
  try {
    const mgr = makeManagerWithPackager(
      runDir, repo, createMockFetch(),
      (input) => packageDelivery(input),
    );
    const run = await mgr.start("test", {
      prompt: "hi",
      isolate: true,
      runId: "run_delivtest_15c",
      delivery: deliveryOpts(repo, baseCommit),
      // Explicit hard scorecard with requireAssistantText
      scorecard: { rules: { requireAssistantText: true, mode: "hard" } },
    });
    const originalWorktree = run.deliveryContext.worktreePath;

    // Simulate worker writing to the worktree
    const { writeFile: wf } = await import("node:fs/promises");
    await wf(join(originalWorktree, "src", "a.js"), "resume hard\n");

    // Verify run.started persisted the exact hard rules
    const events = await readTranscript(run.transcript.filePath);
    const started = events.find((e) => e.type === "run.started");
    assert.ok(started.delivery?.scorecardRules, "delivery.scorecardRules must be persisted");
    assert.equal(started.delivery.scorecardRules.mode, "hard", "persisted mode must be hard");

    // Resume the run
    const resumedRun = await mgr.resume("run_delivtest_15c", { runDir });
    assert.ok(resumedRun, "resume must succeed");

    // Resumed run must have hard mode, NOT downgraded to warn
    assert.ok(resumedRun.scorecardRules, "resumed run must have scorecardRules");
    assert.equal(resumedRun.scorecardRules.mode, "hard",
      "resumed scorecard mode must be hard, not downgraded to warn");

    // Complete the resumed run — scorecard.checked should pass (assistant text present)
    const result = await resumedRun.waitForCompletion({});
    assert.equal(result.completed, true);

    // Verify scorecard.checked was written with mode hard
    const eventsAfter = await readTranscript(run.transcript.filePath);
    const scorecardChecked = eventsAfter.find((e) => e.type === "scorecard.checked");
    assert.ok(scorecardChecked, "scorecard.checked must exist on resumed run");
  } finally {
    await cleanupDir(repo);
    await cleanupDir(runDir);
  }
});

test("3A1-15d: resume fails closed when scorecard rules snapshot is missing", async () => {
  const { repo, baseCommit } = await makeRepo();
  const runDir = await mkdtemp(join(tmpdir(), "wao-rd-15d-"));
  try {
    const mgr = makeManagerWithPackager(
      runDir, repo, createMockFetch(),
      (input) => packageDelivery(input),
    );
    const run = await mgr.start("test", {
      prompt: "hi",
      isolate: true,
      runId: "run_delivtest_15d",
      delivery: deliveryOpts(repo, baseCommit),
      scorecardMode: "hard",
    });

    // Simulate worker writing
    const { writeFile: wf } = await import("node:fs/promises");
    await wf(join(run.deliveryContext.worktreePath, "src", "a.js"), "corrupt\n");

    // Corrupt the transcript: remove delivery.scorecardRules but keep scorecardConfigured=true
    const { readFile, writeFile: wfRaw } = await import("node:fs/promises");
    const raw = await readFile(run.transcript.filePath, "utf8");
    const lines = raw.trim().split("\n").map(l => {
      const ev = JSON.parse(l);
      if (ev.type === "run.started" && ev.scorecardConfigured && ev.delivery) {
        delete ev.delivery.scorecardRules;
      }
      return JSON.stringify(ev);
    });
    await wfRaw(run.transcript.filePath, lines.join("\n") + "\n");

    // Resume should fail closed — scorecard configured but rules snapshot missing
    const resumedRun = await mgr.resume("run_delivtest_15d", { runDir });
    assert.equal(resumedRun, null, "resume must fail closed when scorecard rules missing");
  } finally {
    await cleanupDir(repo);
    await cleanupDir(runDir);
  }
});

// ===== Phase 3A security: runId injection prevention =====

test("3A-SEC-01: runId with shell metacharacters rejected before worktree creation", async () => {
  // No Git setup needed: the RunManager runId preflight (isValidRunId SSOT)
  // runs before runDir/transcript/worktree/any Git call — an empty temp dir as
  // agent.cwd suffices. The exact "Invalid runId" error prefix proves the
  // preflight rejected it; a missed guard would surface a createWorktree or
  // Git ("not a git repository") error instead.
  const agentDir = await mkdtemp(join(tmpdir(), "wao-rd-sec01-agent-"));
  const runDir = await mkdtemp(join(tmpdir(), "wao-rd-sec01-"));
  let spawnCount = 0;
  try {
    const fetchImpl = createMockFetch();
    const countingFetch = async (...args) => {
      if (String(args[0]).includes("/api/v1/sessions")) spawnCount++;
      return fetchImpl(...args);
    };
    const mgr = makeManager(runDir, agentDir, countingFetch);
    await assert.rejects(
      () => mgr.start("test", {
        prompt: "hi", isolate: true,
        runId: 'run_evil"; rm -rf /',
        delivery: deliveryOpts(),
      }),
      (err) => {
        assert.match(err.message, /^Invalid runId \(contains path separators, shell metacharacters, or traversal\)/);
        return true;
      },
    );
    assert.equal(spawnCount, 0, "backend.spawn must not be called for malicious runId");
    // No worktree directory created
    assert.ok(!existsSync(join(agentDir, ".wao-worktrees", 'run_evil"; rm -rf /')),
      "no worktree directory must be created for malicious runId");
  } finally {
    await cleanupDir(agentDir);
    await cleanupDir(runDir);
  }
});

test("3A-SEC-02: runId with path traversal rejected", async () => {
  // No Git setup needed (see 3A-SEC-01): the runId preflight fires before any
  // Git call; the exact "Invalid runId" prefix is the proof.
  const agentDir = await mkdtemp(join(tmpdir(), "wao-rd-sec02-agent-"));
  const runDir = await mkdtemp(join(tmpdir(), "wao-rd-sec02-"));
  let spawnCount = 0;
  try {
    const fetchImpl = createMockFetch();
    const countingFetch = async (...args) => {
      if (String(args[0]).includes("/api/v1/sessions")) spawnCount++;
      return fetchImpl(...args);
    };
    const mgr = makeManager(runDir, agentDir, countingFetch);
    await assert.rejects(
      () => mgr.start("test", {
        prompt: "hi", isolate: true,
        runId: "run_evil../../../etc",
        delivery: deliveryOpts(),
      }),
      (err) => {
        assert.match(err.message, /^Invalid runId \(contains path separators, shell metacharacters, or traversal\)/);
        return true;
      },
    );
    assert.equal(spawnCount, 0, "backend.spawn must not be called for traversal runId");
  } finally {
    await cleanupDir(agentDir);
    await cleanupDir(runDir);
  }
});

test("3A-SEC-03: runId with path separator rejected", async () => {
  // No Git setup needed (see 3A-SEC-01): the runId preflight fires before any
  // Git call; the exact "Invalid runId" prefix is the proof.
  const agentDir = await mkdtemp(join(tmpdir(), "wao-rd-sec03-agent-"));
  const runDir = await mkdtemp(join(tmpdir(), "wao-rd-sec03-"));
  let spawnCount = 0;
  try {
    const fetchImpl = createMockFetch();
    const countingFetch = async (...args) => {
      if (String(args[0]).includes("/api/v1/sessions")) spawnCount++;
      return fetchImpl(...args);
    };
    const mgr = makeManager(runDir, agentDir, countingFetch);
    await assert.rejects(
      () => mgr.start("test", {
        prompt: "hi", isolate: true,
        runId: "run_evil/path",
        delivery: deliveryOpts(),
      }),
      (err) => {
        assert.match(err.message, /^Invalid runId \(contains path separators, shell metacharacters, or traversal\)/);
        return true;
      },
    );
    assert.equal(spawnCount, 0, "backend.spawn must not be called for separator runId");
  } finally {
    await cleanupDir(agentDir);
    await cleanupDir(runDir);
  }
});

test("3A-SEC-04: runId with ampersand rejected", async () => {
  // No Git setup needed (see 3A-SEC-01): the runId preflight fires before any
  // Git call; the exact "Invalid runId" prefix is the proof.
  const agentDir = await mkdtemp(join(tmpdir(), "wao-rd-sec04-agent-"));
  const runDir = await mkdtemp(join(tmpdir(), "wao-rd-sec04-"));
  let spawnCount = 0;
  try {
    const fetchImpl = createMockFetch();
    const countingFetch = async (...args) => {
      if (String(args[0]).includes("/api/v1/sessions")) spawnCount++;
      return fetchImpl(...args);
    };
    const mgr = makeManager(runDir, agentDir, countingFetch);
    await assert.rejects(
      () => mgr.start("test", {
        prompt: "hi", isolate: true,
        runId: "run_evil&whoami",
        delivery: deliveryOpts(),
      }),
      (err) => {
        assert.match(err.message, /^Invalid runId \(contains path separators, shell metacharacters, or traversal\)/);
        return true;
      },
    );
    assert.equal(spawnCount, 0, "backend.spawn must not be called for ampersand runId");
  } finally {
    await cleanupDir(agentDir);
    await cleanupDir(runDir);
  }
});

test("3A-SEC-05: runId with spaces rejected", async () => {
  // No Git setup needed (see 3A-SEC-01): the runId preflight fires before any
  // Git call; the exact "Invalid runId" prefix is the proof.
  const agentDir = await mkdtemp(join(tmpdir(), "wao-rd-sec05-agent-"));
  const runDir = await mkdtemp(join(tmpdir(), "wao-rd-sec05-"));
  let spawnCount = 0;
  try {
    const fetchImpl = createMockFetch();
    const countingFetch = async (...args) => {
      if (String(args[0]).includes("/api/v1/sessions")) spawnCount++;
      return fetchImpl(...args);
    };
    const mgr = makeManager(runDir, agentDir, countingFetch);
    await assert.rejects(
      () => mgr.start("test", {
        prompt: "hi", isolate: true,
        runId: "run evil spaced",
        delivery: deliveryOpts(),
      }),
      (err) => {
        assert.match(err.message, /^Invalid runId \(contains path separators, shell metacharacters, or traversal\)/);
        return true;
      },
    );
    assert.equal(spawnCount, 0, "backend.spawn must not be called for spaced runId");
  } finally {
    await cleanupDir(agentDir);
    await cleanupDir(runDir);
  }
});

test("3A-SEC-06: createWorktree directly rejects malicious names", async () => {
  const { createWorktree } = await import("../../src/isolation.js");
  // No Git setup needed: createWorktree validates the name (isValidRunId SSOT)
  // BEFORE any Git call — an empty non-Git temp dir proves every rejection
  // below is the name guard itself, not a "not a git repository" error.
  const agentDir = await mkdtemp(join(tmpdir(), "wao-rd-sec06-agent-"));
  const invalidNameError = (name) => (err) => {
    assert.match(
      err.message,
      /^Invalid worktree name \(contains path separators, shell metacharacters, or traversal\)/,
      `createWorktree must reject ${JSON.stringify(name)} via the name guard, got: ${err.message}`,
    );
    return true;
  };
  try {
    // createWorktree is async (M11-1B); invalid names reject the returned promise.
    // Shell metacharacter
    await assert.rejects(() => createWorktree(agentDir, 'evil"; rm -rf /'), invalidNameError('evil"; rm -rf /'));
    // Path traversal
    await assert.rejects(() => createWorktree(agentDir, "evil/../../../etc"), invalidNameError("evil/../../../etc"));
    // Backslash
    await assert.rejects(() => createWorktree(agentDir, "evil\\path"), invalidNameError("evil\\path"));
    // Empty
    await assert.rejects(() => createWorktree(agentDir, ""), invalidNameError(""));
    // Ampersand
    await assert.rejects(() => createWorktree(agentDir, "evil&whoami"), invalidNameError("evil&whoami"));
  } finally {
    await cleanupDir(agentDir);
  }
});

// ===== Phase 3A: Ordinary run exact-shape regression =====

test("3A-SHAPE-01: ordinary run run.started does NOT have scorecardRules at top level", async () => {
  const { repo } = await makeRepo();
  const runDir = await mkdtemp(join(tmpdir(), "wao-rd-shape01-"));
  try {
    const mgr = makeManager(runDir, repo, createMockFetch());
    const run = await mgr.start("test", {
      prompt: "hi", isolate: true, runId: "run_shape_test_01",
      scorecardMode: "warn",
    });
    const events = await readTranscript(run.transcript.filePath);
    const started = events.find((e) => e.type === "run.started");

    // Ordinary run must NOT have top-level scorecardRules
    assert.ok(!("scorecardRules" in started),
      "ordinary run.started must not have top-level scorecardRules");
    // Must NOT have delivery (no delivery option)
    assert.ok(!("delivery" in started),
      "ordinary run.started must not have delivery field");
    // scorecardConfigured is the only scorecard-related field at top level
    assert.ok("scorecardConfigured" in started,
      "scorecardConfigured must still be present");
  } finally {
    await cleanupDir(repo);
    await cleanupDir(runDir);
  }
});

test("3A-SHAPE-02: delivery run has scorecardRules inside delivery, not at top level", async () => {
  const { repo, baseCommit } = await makeRepo();
  const runDir = await mkdtemp(join(tmpdir(), "wao-rd-shape02-"));
  try {
    const mgr = makeManager(runDir, repo, createMockFetch());
    const run = await mgr.start("test", {
      prompt: "hi", isolate: true, runId: "run_shape_test_02",
      delivery: deliveryOpts(repo, baseCommit),
      scorecardMode: "warn",
    });
    const events = await readTranscript(run.transcript.filePath);
    const started = events.find((e) => e.type === "run.started");

    // Top level must NOT have scorecardRules
    assert.ok(!("scorecardRules" in started),
      "delivery run.started must not have top-level scorecardRules");
    // Delivery field must contain scorecardRules
    assert.ok(started.delivery, "delivery field must exist");
    assert.ok(started.delivery.scorecardRules,
      "delivery.scorecardRules must exist");
  } finally {
    await cleanupDir(repo);
    await cleanupDir(runDir);
  }
});

// ===== Phase 3A final closeout regression tests =====

test("3A-REG-01: isValidRunId SSOT rejects &, quotes, path separators, spaces, leading dash/dot", async () => {
  const { isValidRunId } = await import("../../src/delivery.js");
  // Rejected
  assert.equal(isValidRunId("run_evil&whoami"), false, "& must be rejected");
  assert.equal(isValidRunId('run_evil"; rm -rf /'), false, "quotes must be rejected");
  assert.equal(isValidRunId("run_evil/path"), false, "slash must be rejected");
  assert.equal(isValidRunId("run evil"), false, "spaces must be rejected");
  assert.equal(isValidRunId("-evil"), false, "leading dash must be rejected");
  assert.equal(isValidRunId(".evil"), false, "leading dot must be rejected");
  assert.equal(isValidRunId("run..evil"), false, "double dot must be rejected");
  assert.equal(isValidRunId(""), false, "empty must be rejected");
  // Accepted
  assert.equal(isValidRunId("run_abc123"), true, "safe runId must be accepted");
  assert.equal(isValidRunId("run-test_001"), true, "hyphen inside must be accepted");
});

test("3A-REG-02: RunManager rejects malicious runId with 'Invalid runId' message (not 'Invalid worktree name')", async () => {
  // No Git setup needed: the RunManager runId preflight (isValidRunId SSOT)
  // runs before runDir/transcript/worktree/any Git call — an empty temp dir as
  // agent.cwd suffices. The exact "Invalid runId" prefix (and the absence of
  // "worktree name") proves the RunManager preflight — not createWorktree and
  // not a Git error — rejected the malicious runId.
  const agentDir = await mkdtemp(join(tmpdir(), "wao-rd-reg02-agent-"));
  const runDir = await mkdtemp(join(tmpdir(), "wao-rd-reg02-"));
  try {
    const mgr = makeManager(runDir, agentDir, createMockFetch());
    // The ampersand runId: isValidRunId must reject it at RunManager level,
    // BEFORE createWorktree is called. The error message must say "runId"
    // not "worktree name" — proving RunManager preflight caught it.
    let errorMsg = null;
    try {
      await mgr.start("test", {
        prompt: "hi", isolate: true,
        runId: "run_evil&whoami",
        delivery: deliveryOpts(),
      });
    } catch (e) {
      errorMsg = e.message;
    }
    assert.ok(errorMsg, "start must throw");
    assert.match(
      errorMsg,
      /^Invalid runId \(contains path separators, shell metacharacters, or traversal\)/,
      "error must be the RunManager runId preflight rejection",
    );
    assert.ok(!errorMsg.includes("worktree name"), "error must not reference worktree name");
  } finally {
    await cleanupDir(agentDir);
    await cleanupDir(runDir);
  }
});

test("3A-REG-03: ordinary non-delivery resume does NOT produce scorecard.checked (baseline behavior)", async () => {
  const { repo } = await makeRepo();
  const runDir = await mkdtemp(join(tmpdir(), "wao-rd-reg03-"));
  try {
    const mgr = makeManager(runDir, repo, createMockFetch());
    // Start an ordinary (non-delivery) run
    const run = await mgr.start("test", {
      prompt: "hi", isolate: true, runId: "run_reg03_test",
      scorecardMode: "warn",
    });

    // Resume it
    const resumedRun = await mgr.resume("run_reg03_test", { runDir });
    assert.ok(resumedRun, "resume must succeed");

    // Complete the resumed run
    const result = await resumedRun.waitForCompletion({});
    assert.equal(result.completed, true);

    // Transcript must NOT have scorecard.checked — baseline 9e25c5c behavior
    const events = await readTranscript(run.transcript.filePath);
    const scorecardChecked = events.find((e) => e.type === "scorecard.checked");
    assert.equal(scorecardChecked, undefined,
      "ordinary resumed run must NOT have scorecard.checked (baseline behavior)");
  } finally {
    await cleanupDir(repo);
    await cleanupDir(runDir);
  }
});

// ===== Batch 3B-2: Verification integration tests =====

test("3B2-01: accepted delivery completion calls verifier exactly once", async () => {
  const { repo, baseCommit } = await makeRepo("wao-rd-3b2-01-");
  const runDir = await mkdtemp(join(tmpdir(), "wao-rd-3b201-"));
  let verifyCount = 0;
  try {
    const mgr = makeManagerWithPackager(
      runDir, repo, createMockFetch(),
      (input) => packageDelivery(input),
      { verifyDeliveryFn: async (ref) => { verifyCount++; return { delivery: { ...ref, verification: { ...ref.verification, status: "passed", verifiedCommit: ref.deliveryCommit, results: [] } }, outcome: "passed" }; } },
    );
    const run = await mgr.start("test", {
      prompt: "hi", isolate: true, runId: "run_3b2_test_01",
      delivery: deliveryOpts(repo, baseCommit),
    });
    const { writeFile: wf } = await import("node:fs/promises");
    await wf(join(run.deliveryContext.worktreePath, "src", "a.js"), "modified\n");
    await run.waitForCompletion({});
    assert.equal(verifyCount, 1, "verifier called exactly once");
  } finally {
    await cleanupDir(repo);
    await cleanupDir(runDir);
  }
});

test("3B2-04: passing verifier → event passed + returned updated ref", async () => {
  const { repo, baseCommit } = await makeRepo("wao-rd-3b2-04-");
  const runDir = await mkdtemp(join(tmpdir(), "wao-rd-3b204-"));
  try {
    const mgr = makeManagerWithPackager(
      runDir, repo, createMockFetch(),
      (input) => packageDelivery(input),
      { verifyDeliveryFn: async (ref) => ({ delivery: { ...ref, verification: { status: "passed", commands: ["echo ok"], verifiedCommit: ref.deliveryCommit, results: [{ index: 0, command: "echo ok", exitCode: 0, signal: null, timedOut: false, durationMs: 5, stdoutBytes: 3, stderrBytes: 0 }] } }, outcome: "passed" }) },
    );
    const run = await mgr.start("test", {
      prompt: "hi", isolate: true, runId: "run_3b2_test_04",
      delivery: deliveryOpts(repo, baseCommit),
    });
    const { writeFile: wf } = await import("node:fs/promises");
    await wf(join(run.deliveryContext.worktreePath, "src", "a.js"), "modified\n");
    const result = await run.waitForCompletion({});
    assert.equal(result.completed, true);
    assert.equal(result.delivery.verification.status, "passed");
    assert.equal(result.verificationFailed, false);

    const events = await readTranscript(run.transcript.filePath);
    const passed = events.find((e) => e.type === "run.delivery_verification_passed");
    assert.ok(passed, "verification_passed event must exist");
  } finally {
    await cleanupDir(repo);
    await cleanupDir(runDir);
  }
});

test("3B2-05: failing verifier → run remains completed, one terminal, event failed, verificationFailed:true", async () => {
  const { repo, baseCommit } = await makeRepo("wao-rd-3b2-05-");
  const runDir = await mkdtemp(join(tmpdir(), "wao-rd-3b205-"));
  try {
    const mgr = makeManagerWithPackager(
      runDir, repo, createMockFetch(),
      (input) => packageDelivery(input),
      { verifyDeliveryFn: async (ref) => ({ delivery: { ...ref, verification: { status: "failed", failureCode: "command_failed", verifiedCommit: ref.deliveryCommit, results: [] } }, outcome: "failed", failureCode: "command_failed" }) },
    );
    const run = await mgr.start("test", {
      prompt: "hi", isolate: true, runId: "run_3b2_test_05",
      delivery: deliveryOpts(repo, baseCommit),
    });
    const { writeFile: wf } = await import("node:fs/promises");
    await wf(join(run.deliveryContext.worktreePath, "src", "a.js"), "modified\n");
    const result = await run.waitForCompletion({});
    assert.equal(result.completed, true, "run stays completed");
    assert.equal(result.verificationFailed, true);
    assert.equal(result.delivery.verification.status, "failed");

    const events = await readTranscript(run.transcript.filePath);
    const terminals = events.filter((e) => e.type === "run.state_change" && ["completed", "failed", "aborted", "timed_out"].includes(e.to));
    assert.equal(terminals.length, 1, "exactly one terminal state_change");
    assert.equal(terminals[0].to, "completed", "terminal must be completed");

    const failed = events.find((e) => e.type === "run.delivery_verification_failed");
    assert.ok(failed, "verification_failed event must exist");
  } finally {
    await cleanupDir(repo);
    await cleanupDir(runDir);
  }
});

test("3B2-06: unavailable → event unavailable, verificationUnavailable:true", async () => {
  const { repo, baseCommit } = await makeRepo("wao-rd-3b2-06-");
  const runDir = await mkdtemp(join(tmpdir(), "wao-rd-3b206-"));
  try {
    const mgr = makeManagerWithPackager(
      runDir, repo, createMockFetch(),
      (input) => packageDelivery(input),
      { verifyDeliveryFn: async (ref) => ({ delivery: { ...ref, verification: { status: "unavailable", unavailableReason: "no test", verifiedCommit: ref.deliveryCommit, results: [] } }, outcome: "unavailable" }) },
    );
    const run = await mgr.start("test", {
      prompt: "hi", isolate: true, runId: "run_3b2_test_06",
      delivery: { mode: "git_commit_v1", allowedPaths: ["src"], verificationUnavailableReason: "no test" },
    });
    const { writeFile: wf } = await import("node:fs/promises");
    await wf(join(run.deliveryContext.worktreePath, "src", "a.js"), "modified\n");
    const result = await run.waitForCompletion({});
    assert.equal(result.completed, true);
    assert.equal(result.verificationUnavailable, true);
    assert.equal(result.delivery.verification.status, "unavailable");

    const events = await readTranscript(run.transcript.filePath);
    const unavail = events.find((e) => e.type === "run.delivery_verification_unavailable");
    assert.ok(unavail, "verification_unavailable event must exist");
  } finally {
    await cleanupDir(repo);
    await cleanupDir(runDir);
  }
});

test("3B2-07: event order is delivery_created → completed → state_change → verification", async () => {
  const { repo, baseCommit } = await makeRepo("wao-rd-3b2-07-");
  const runDir = await mkdtemp(join(tmpdir(), "wao-rd-3b207-"));
  try {
    const mgr = makeManagerWithPackager(
      runDir, repo, createMockFetch(),
      (input) => packageDelivery(input),
    );
    const run = await mgr.start("test", {
      prompt: "hi", isolate: true, runId: "run_3b2_test_07",
      delivery: deliveryOpts(repo, baseCommit),
    });
    const { writeFile: wf } = await import("node:fs/promises");
    await wf(join(run.deliveryContext.worktreePath, "src", "a.js"), "modified\n");
    await run.waitForCompletion({});
    const events = await readTranscript(run.transcript.filePath);
    const deliveryCreatedIdx = events.findIndex((e) => e.type === "run.delivery_created");
    const completedIdx = events.findIndex((e) => e.type === "run.completed");
    const stateChangeIdx = events.findIndex((e) => e.type === "run.state_change" && e.to === "completed");
    const verificationIdx = events.findIndex((e) => e.type.startsWith("run.delivery_verification"));
    assert.ok(deliveryCreatedIdx >= 0);
    assert.ok(completedIdx >= 0);
    assert.ok(stateChangeIdx >= 0);
    assert.ok(verificationIdx >= 0);
    assert.ok(deliveryCreatedIdx < completedIdx, "delivery_created before run.completed");
    assert.ok(completedIdx <= stateChangeIdx, "completed before or at state_change");
    assert.ok(stateChangeIdx < verificationIdx, "state_change before verification");
  } finally {
    await cleanupDir(repo);
    await cleanupDir(runDir);
  }
});

test("3B2-08: run.delivery_created remains pending; verification event has updated ref", async () => {
  const { repo, baseCommit } = await makeRepo("wao-rd-3b2-08-");
  const runDir = await mkdtemp(join(tmpdir(), "wao-rd-3b208-"));
  try {
    const mgr = makeManagerWithPackager(
      runDir, repo, createMockFetch(),
      (input) => packageDelivery(input),
    );
    const run = await mgr.start("test", {
      prompt: "hi", isolate: true, runId: "run_3b2_test_08",
      delivery: deliveryOpts(repo, baseCommit),
    });
    const { writeFile: wf } = await import("node:fs/promises");
    await wf(join(run.deliveryContext.worktreePath, "src", "a.js"), "modified\n");
    await run.waitForCompletion({});
    const events = await readTranscript(run.transcript.filePath);
    const created = events.find((e) => e.type === "run.delivery_created");
    assert.ok(created, "delivery_created must exist");
    assert.equal(created.delivery.verification.status, "pending", "delivery_created verification must be pending");
    const verified = events.find((e) => e.type.startsWith("run.delivery_verification"));
    assert.ok(verified, "verification event must exist");
    assert.notEqual(verified.delivery.verification.status, "pending", "verified ref must have non-pending status");
  } finally {
    await cleanupDir(repo);
    await cleanupDir(runDir);
  }
});

test("3B2-16: verifier throw maps to execution_error without raw sentinel leakage", async () => {
  const { repo, baseCommit } = await makeRepo("wao-rd-3b2-16-");
  const runDir = await mkdtemp(join(tmpdir(), "wao-rd-3b216-"));
  try {
    const mgr = makeManagerWithPackager(
      runDir, repo, createMockFetch(),
      (input) => packageDelivery(input),
      { verifyDeliveryFn: async () => { throw new Error("internal: SECRET_KEY=leaked in /secret/path"); } },
    );
    const run = await mgr.start("test", {
      prompt: "hi", isolate: true, runId: "run_3b2_test_16",
      delivery: deliveryOpts(repo, baseCommit),
    });
    const { writeFile: wf } = await import("node:fs/promises");
    await wf(join(run.deliveryContext.worktreePath, "src", "a.js"), "modified\n");
    const result = await run.waitForCompletion({});
    assert.equal(result.completed, true, "run stays completed");
    assert.equal(result.delivery.verification.status, "failed");
    assert.equal(result.delivery.verification.failureCode, "execution_error");

    const events = await readTranscript(run.transcript.filePath);
    const failed = events.find((e) => e.type === "run.delivery_verification_failed");
    assert.ok(failed);
    assert.ok(!JSON.stringify(failed).includes("SECRET_KEY"), "no secret leakage in transcript");
  } finally {
    await cleanupDir(repo);
    await cleanupDir(runDir);
  }
});

test("3B2-19: ordinary non-delivery run calls verifier zero times", async () => {
  const { repo } = await makeRepo("wao-rd-3b2-19-");
  const runDir = await mkdtemp(join(tmpdir(), "wao-rd-3b219-"));
  let verifyCount = 0;
  try {
    const mgr = makeManagerWithPackager(
      runDir, repo, createMockFetch(),
      (input) => packageDelivery(input),
      { verifyDeliveryFn: async () => { verifyCount++; return { delivery: {}, outcome: "passed" }; } },
    );
    const run = await mgr.start("test", {
      prompt: "hi", isolate: true, runId: "run_3b2_test_19",
    });
    const result = await run.waitForCompletion({});
    assert.equal(verifyCount, 0, "verifier must not be called for non-delivery run");
    assert.equal(result.completed, true);
    assert.ok(!result.delivery, "no delivery in result");
  } finally {
    await cleanupDir(repo);
    await cleanupDir(runDir);
  }
});

test("3B2-21: verifier not invoked twice if result/transcript read repeatedly", async () => {
  const { repo, baseCommit } = await makeRepo("wao-rd-3b2-21-");
  const runDir = await mkdtemp(join(tmpdir(), "wao-rd-3b221-"));
  let verifyCount = 0;
  try {
    const mgr = makeManagerWithPackager(
      runDir, repo, createMockFetch(),
      (input) => packageDelivery(input),
      { verifyDeliveryFn: async (ref) => { verifyCount++; return { delivery: { ...ref, verification: { status: "passed", verifiedCommit: ref.deliveryCommit, results: [] } }, outcome: "passed" }; } },
    );
    const run = await mgr.start("test", {
      prompt: "hi", isolate: true, runId: "run_3b2_test_21",
      delivery: deliveryOpts(repo, baseCommit),
    });
    const { writeFile: wf } = await import("node:fs/promises");
    await wf(join(run.deliveryContext.worktreePath, "src", "a.js"), "modified\n");
    await run.waitForCompletion({});
    await readTranscript(run.transcript.filePath);
    await readTranscript(run.transcript.filePath);
    assert.equal(verifyCount, 1, "verifier called exactly once");
  } finally {
    await cleanupDir(repo);
    await cleanupDir(runDir);
  }
});

test("3B2-23: no Phase 3C acceptance/integration events exist", async () => {
  const { repo, baseCommit } = await makeRepo("wao-rd-3b2-23-");
  const runDir = await mkdtemp(join(tmpdir(), "wao-rd-3b223-"));
  try {
    const mgr = makeManagerWithPackager(
      runDir, repo, createMockFetch(),
      (input) => packageDelivery(input),
    );
    const run = await mgr.start("test", {
      prompt: "hi", isolate: true, runId: "run_3b2_test_23",
      delivery: deliveryOpts(repo, baseCommit),
    });
    const { writeFile: wf } = await import("node:fs/promises");
    await wf(join(run.deliveryContext.worktreePath, "src", "a.js"), "modified\n");
    await run.waitForCompletion({});
    const events = await readTranscript(run.transcript.filePath);
    assert.ok(!events.some((e) => e.type === "run.delivery_accepted"), "no acceptance event");
    assert.ok(!events.some((e) => e.type === "run.delivery_integrated"), "no integration event");
    assert.ok(!events.some((e) => e.type === "run.delivery_rejected"), "no rejection event");
  } finally {
    await cleanupDir(repo);
    await cleanupDir(runDir);
  }
});

// ===== Phase 3B closeout: B-transcript atomicity tests (CTO RED #4) =====

/** Build a Run with a mock transcript for unit-level _verifyDeliveryResult tests. */
function makeRunWithMockTranscript({ verifyDeliveryFn, transcriptMock }) {
  return new Run({
    runId: "run_closeout_unit",
    agentId: "test",
    agent: { cwd: "." },
    backend: {},
    handle: {},
    transcript: transcriptMock,
    result: { backendSessionId: "ses_x" },
    config: {},
    onRemove: () => {},
    initialState: "completed",
    verifyDeliveryFn,
  });
}

/** A minimal committed DeliveryRef for unit tests (no real git needed). */
const UNIT_REF = {
  schemaVersion: 1,
  kind: "git_commit",
  runId: "run_closeout_unit",
  baseCommit: "b".repeat(40),
  deliveryCommit: "d".repeat(40),
  branch: "wao/run_closeout_unit",
  worktreePath: "/fake/wt",
  changedFiles: ["src/a.js"],
  verification: { status: "pending", commands: ["npm test"] },
  acceptance: { status: "pending", reviewerType: "lead_agent" },
  integration: { status: "pending", targetCommit: null },
};

/**
 * CTO RED #4: _verifyDeliveryResult sets _deliveryVerified=true before append,
 * and wraps append in the verifier's try/catch. On first append failure, the
 * second call returns a fake "passed" without ever recording to transcript.
 *
 * Expected behavior after fix:
 * - First call: verifier runs, append throws → exception propagates to caller
 * - _deliveryVerified must NOT be set (no unrecorded pass claim)
 * - Second call: verifier runs again (re-attempt), or transcript is retried
 */
test("3B-B1: first append failure propagates error, no unrecorded pass (CTO RED #4)", async () => {
  let verifyCount = 0;
  let appendCount = 0;
  const transcriptMock = {
    async append() {
      appendCount++;
      throw new Error("disk full");
    },
    filePath: "/fake/transcript.jsonl",
    context: { runId: "run_closeout_unit", agentId: "test" },
    seq: 0,
  };
  const run = makeRunWithMockTranscript({
    verifyDeliveryFn: async (ref) => {
      verifyCount++;
      return {
        delivery: { ...ref, verification: { ...ref.verification, status: "passed", verifiedCommit: ref.deliveryCommit, results: [] } },
        outcome: "passed",
      };
    },
    transcriptMock,
  });

  // First call must propagate the append error, NOT swallow it.
  await assert.rejects(
    () => run._verifyDeliveryResult(UNIT_REF),
    (err) => /disk full/.test(err.message),
    "first append failure must propagate, not be swallowed into a fake pass",
  );
  assert.equal(verifyCount, 1, "verifier called once on first attempt");
  assert.equal(appendCount, 1, "append attempted once");
});

test("3B-B2: after append failure, second call retries append without re-running verifier (CTO RED #4)", async () => {
  let verifyCount = 0;
  let appendCount = 0;
  let appendWillFail = true;
  const transcriptMock = {
    async append(type, payload) {
      appendCount++;
      if (appendWillFail) throw new Error("disk full");
      return { type, ...payload, seq: appendCount };
    },
    filePath: "/fake/transcript.jsonl",
    context: { runId: "run_closeout_unit", agentId: "test" },
    seq: 0,
  };
  const run = makeRunWithMockTranscript({
    verifyDeliveryFn: async (ref) => {
      verifyCount++;
      return {
        delivery: { ...ref, verification: { ...ref.verification, status: "passed", verifiedCommit: ref.deliveryCommit, results: [] } },
        outcome: "passed",
      };
    },
    transcriptMock,
  });

  // First call fails (append throws)
  await assert.rejects(() => run._verifyDeliveryResult(UNIT_REF), /disk full/);

  // Fix the append, retry — verifier must NOT re-run (cached result), append retries
  appendWillFail = false;
  const result = await run._verifyDeliveryResult(UNIT_REF);
  assert.equal(result.outcome, "passed");
  assert.equal(verifyCount, 1, "verifier must NOT re-run on retry (same already-computed result)");
  assert.equal(appendCount, 2, "append retried and succeeded");
});

test("3B-B3: successful verification appends exactly one outcome event and is idempotent after", async () => {
  let verifyCount = 0;
  let appendCount = 0;
  const appendedTypes = [];
  const transcriptMock = {
    async append(type, payload) {
      appendCount++;
      appendedTypes.push(type);
      return { type, ...payload, seq: appendCount };
    },
    filePath: "/fake/transcript.jsonl",
    context: { runId: "run_closeout_unit", agentId: "test" },
    seq: 0,
  };
  const run = makeRunWithMockTranscript({
    verifyDeliveryFn: async (ref) => {
      verifyCount++;
      return {
        delivery: { ...ref, verification: { ...ref.verification, status: "passed", verifiedCommit: ref.deliveryCommit, results: [] } },
        outcome: "passed",
      };
    },
    transcriptMock,
  });

  const r1 = await run._verifyDeliveryResult(UNIT_REF);
  assert.equal(r1.outcome, "passed");
  assert.equal(verifyCount, 1);
  assert.equal(appendCount, 1, "exactly one append on success");

  // Idempotent: second call after success does NOT re-run verifier or append again
  const r2 = await run._verifyDeliveryResult(UNIT_REF);
  assert.equal(r2.outcome, "passed");
  assert.equal(verifyCount, 1, "verifier not re-run after successful record");
  assert.equal(appendCount, 1, "no duplicate append after success");
  assert.deepEqual(appendedTypes, ["run.delivery_verification_passed"]);
});

test("3B-B4: verifier throw propagates, does not map to verification_failed via append", async () => {
  let appendCount = 0;
  const transcriptMock = {
    async append(type) { appendCount++; return { type, seq: appendCount }; },
    filePath: "/fake/transcript.jsonl",
    context: { runId: "run_closeout_unit", agentId: "test" },
    seq: 0,
  };
  const run = makeRunWithMockTranscript({
    verifyDeliveryFn: async () => { throw new Error("verifier exploded"); },
    transcriptMock,
  });

  // Verifier throw must propagate — the caller (waitForCompletion) decides how
  // to handle it. The transcript append for execution_error must succeed
  // (it's a different code path), but the throw itself must not be swallowed
  // by a transcript append failure.
  const result = await run._verifyDeliveryResult(UNIT_REF);
  assert.equal(result.outcome, "failed");
  assert.equal(result.failureCode, "execution_error");
  assert.equal(appendCount, 1, "execution_error event was recorded");
});

test("3B-B5: verifier throw + append failure propagates append error (not swallowed)", async () => {
  const transcriptMock = {
    async append() { throw new Error("disk full during error recording"); },
    filePath: "/fake/transcript.jsonl",
    context: { runId: "run_closeout_unit", agentId: "test" },
    seq: 0,
  };
  const run = makeRunWithMockTranscript({
    verifyDeliveryFn: async () => { throw new Error("verifier exploded"); },
    transcriptMock,
  });

  // Both verifier AND append fail — the append error must propagate.
  await assert.rejects(
    () => run._verifyDeliveryResult(UNIT_REF),
    (err) => /disk full/.test(err.message),
    "append failure during error recording must propagate, not be swallowed",
  );
});

// ===== Phase 3B concurrency final: unit-level concurrency tests =====

/**
 * Concurrency: two concurrent calls share a single failed append.
 * verifierCount===1, appendCount===1 (one attempt, shared failure).
 * After fixing the append, a third call retries append only — verifier stays at 1.
 */
test("3B-CONC1: two concurrent calls share one failed append, retry succeeds", async () => {
  let verifyCount = 0;
  let appendCount = 0;
  let appendWillFail = true;
  const transcriptMock = {
    async append(type, payload) {
      appendCount++;
      if (appendWillFail) throw new Error("disk full");
      return { type, ...payload, seq: appendCount };
    },
    filePath: "/fake/transcript.jsonl",
    context: { runId: "run_conc_unit", agentId: "test" },
    seq: 0,
  };
  let resolveVerifier;
  const barrier = new Promise((r) => { resolveVerifier = r; });
  const run = makeRunWithMockTranscript({
    verifyDeliveryFn: async (ref) => {
      verifyCount++;
      await barrier;
      return {
        delivery: { ...ref, verification: { ...ref.verification, status: "passed", verifiedCommit: ref.deliveryCommit, results: [] } },
        outcome: "passed",
      };
    },
    transcriptMock,
  });

  // Two concurrent calls while verifier is still in-flight
  const callsPromise = Promise.allSettled([
    run._verifyDeliveryResult(UNIT_REF),
    run._verifyDeliveryResult(UNIT_REF),
  ]);
  setTimeout(() => resolveVerifier(), 30);
  const results = await callsPromise;

  // Both must reject (shared append failure)
  assert.equal(results[0].status, "rejected", "first call must reject on append failure");
  assert.equal(results[1].status, "rejected", "second call must reject on append failure");
  assert.equal(verifyCount, 1, "verifier must run exactly once");
  assert.equal(appendCount, 1, "append must be attempted exactly once (shared)");

  // Fix the append, retry — verifier NOT re-run, append succeeds
  appendWillFail = false;
  const result = await run._verifyDeliveryResult(UNIT_REF);
  assert.equal(result.outcome, "passed");
  assert.equal(verifyCount, 1, "verifier must NOT re-run on retry");
  assert.equal(appendCount, 2, "append retried and succeeded");
});

/**
 * Concurrency: three or more concurrent calls still coalesce to one verifier
 * call and one outcome event.
 */
test("3B-CONC2: three concurrent calls → verifier once, one outcome event", async () => {
  let verifyCount = 0;
  let appendCount = 0;
  const transcriptMock = {
    async append(type, payload) {
      appendCount++;
      return { type, ...payload, seq: appendCount };
    },
    filePath: "/fake/transcript.jsonl",
    context: { runId: "run_conc_unit", agentId: "test" },
    seq: 0,
  };
  let resolveVerifier;
  const barrier = new Promise((r) => { resolveVerifier = r; });
  const run = makeRunWithMockTranscript({
    verifyDeliveryFn: async (ref) => {
      verifyCount++;
      await barrier;
      return {
        delivery: { ...ref, verification: { ...ref.verification, status: "passed", verifiedCommit: ref.deliveryCommit, results: [] } },
        outcome: "passed",
      };
    },
    transcriptMock,
  });

  const callsPromise = Promise.all([
    run._verifyDeliveryResult(UNIT_REF),
    run._verifyDeliveryResult(UNIT_REF),
    run._verifyDeliveryResult(UNIT_REF),
  ]);
  setTimeout(() => resolveVerifier(), 30);
  const results = await callsPromise;

  assert.equal(results.length, 3);
  for (const r of results) {
    assert.equal(r.outcome, "passed");
  }
  assert.equal(verifyCount, 1, "verifier must run exactly once even with 3 callers");
  assert.equal(appendCount, 1, "exactly one append even with 3 callers");
});

/**
 * Error classification: DeliveryError(artifact_mismatch) from the verifier
 * must be converted to a verification failed result preserving failureCode.
 * It must NOT be re-thrown (would skip the outcome event), and must NOT be
 * downgraded to execution_error.
 */
test("3B-ERR1: DeliveryError artifact_mismatch → failed result preserving failureCode, not re-thrown", async () => {
  let appendCount = 0;
  const appendedTypes = [];
  const transcriptMock = {
    async append(type) { appendCount++; appendedTypes.push(type); return { type, seq: appendCount }; },
    filePath: "/fake/transcript.jsonl",
    context: { runId: "run_closeout_unit", agentId: "test" },
    seq: 0,
  };
  const run = makeRunWithMockTranscript({
    verifyDeliveryFn: async () => {
      throw new DeliveryError("artifact_mismatch", "proof failed");
    },
    transcriptMock,
  });

  // Must NOT throw — must resolve to a failed result
  const result = await run._verifyDeliveryResult(UNIT_REF);
  assert.equal(result.outcome, "failed");
  assert.equal(result.failureCode, "artifact_mismatch",
    "DeliveryError failureCode must be preserved, not downgraded to execution_error");
  assert.equal(result.delivery.verification.status, "failed");
  assert.equal(result.delivery.verification.failureCode, "artifact_mismatch");
  assert.equal(appendCount, 1, "exactly one outcome event written");
  assert.deepEqual(appendedTypes, ["run.delivery_verification_failed"]);
});

/**
 * Strict identification: a forged error object with name="DeliveryError" and
 * deliveryCode="artifact_mismatch" but NOT instanceof DeliveryError must be
 * treated as an unknown error → execution_error.
 */
test("3B-ERR3: forged DeliveryError object (not instanceof) → execution_error", async () => {
  let appendCount = 0;
  const transcriptMock = {
    async append(type) { appendCount++; return { type, seq: appendCount }; },
    filePath: "/fake/transcript.jsonl",
    context: { runId: "run_closeout_unit", agentId: "test" },
    seq: 0,
  };
  const run = makeRunWithMockTranscript({
    verifyDeliveryFn: async () => {
      const forged = new Error("forged");
      forged.name = "DeliveryError";
      forged.deliveryCode = "artifact_mismatch";
      throw forged;
    },
    transcriptMock,
  });

  const result = await run._verifyDeliveryResult(UNIT_REF);
  assert.equal(result.outcome, "failed");
  assert.equal(result.failureCode, "execution_error",
    "forged object must NOT be accepted as DeliveryError — must be execution_error");
  assert.equal(appendCount, 1);
});

test("3B-ERR2: unknown verifier error maps to execution_error result (not re-thrown)", async () => {
  let appendCount = 0;
  const appendedTypes = [];
  const transcriptMock = {
    async append(type) { appendCount++; appendedTypes.push(type); return { type, seq: appendCount }; },
    filePath: "/fake/transcript.jsonl",
    context: { runId: "run_closeout_unit", agentId: "test" },
    seq: 0,
  };
  const run = makeRunWithMockTranscript({
    verifyDeliveryFn: async () => { throw new Error("unexpected internal error"); },
    transcriptMock,
  });

  const result = await run._verifyDeliveryResult(UNIT_REF);
  assert.equal(result.outcome, "failed");
  assert.equal(result.failureCode, "execution_error");
  assert.equal(appendCount, 1);
  assert.deepEqual(appendedTypes, ["run.delivery_verification_failed"]);
});

/**
 * Concurrency: three concurrent calls when verifier throws DeliveryError(artifact_mismatch).
 * verifierCount===1, exactly one verification_failed event, all three results
 * outcome==="failed" with failureCode==="artifact_mismatch".
 */
test("3B-CONC3: three concurrent artifact_mismatch → verifier once, one failed event, all failed/artifact_mismatch", async () => {
  const runDir = await mkdtemp(join(tmpdir(), "wao-conc3-"));
  const transcript = new JsonlTranscript(join(runDir, "run_conc3.jsonl"), {
    runId: "run_conc3",
    agentId: "test",
  });
  let verifyCount = 0;
  let resolveVerifier;
  const barrier = new Promise((r) => { resolveVerifier = r; });
  const run = new Run({
    runId: "run_conc3",
    agentId: "test",
    agent: { cwd: "." },
    backend: {},
    handle: {},
    transcript,
    result: { backendSessionId: "ses_x" },
    config: {},
    onRemove: () => {},
    initialState: "completed",
    verifyDeliveryFn: async () => {
      verifyCount++;
      await barrier;
      throw new DeliveryError("artifact_mismatch", "proof failed");
    },
  });
  try {
    const callsPromise = Promise.all([
      run._verifyDeliveryResult(UNIT_REF),
      run._verifyDeliveryResult(UNIT_REF),
      run._verifyDeliveryResult(UNIT_REF),
    ]);
    setTimeout(() => resolveVerifier(), 30);
    const results = await callsPromise;

    assert.equal(verifyCount, 1, "verifier must run exactly once even with 3 callers on mismatch");
    assert.equal(results.length, 3);
    for (const r of results) {
      assert.equal(r.outcome, "failed");
      assert.equal(r.failureCode, "artifact_mismatch");
    }

    const events = await readTranscript(transcript.filePath);
    const failedEvents = events.filter((e) => e.type === "run.delivery_verification_failed");
    assert.equal(failedEvents.length, 1, "exactly one verification_failed event");
    assert.equal(failedEvents[0].delivery.verification.failureCode, "artifact_mismatch");
    assert.equal(failedEvents[0].delivery.verification.status, "failed");
    // No raw error message/stack leakage in the event
    const eventJson = JSON.stringify(failedEvents[0]);
    assert.ok(!eventJson.includes("proof failed"), "no raw error message in event");
  } finally {
    await cleanupDir(runDir);
  }
});

// ===== Phase 3B closeout: missing 3B2 integration contracts (12 tests) =====

/**
 * 3B2-02: packager's original DeliveryRef is passed exactly to the verifier.
 * The verifier must receive the ref as returned by packageDelivery, not a
 * reconstructed or modified version.
 */
test("3B2-02: packager's original DeliveryRef passes exactly to verifier", async () => {
  const { repo, baseCommit } = await makeRepo("wao-rd-3b2-02-");
  const runDir = await mkdtemp(join(tmpdir(), "wao-rd-3b202-"));
  let capturedRef = null;
  let packagerReturnedRef = null;
  try {
    const mgr = makeManagerWithPackager(
      runDir, repo, createMockFetch(),
      (input) => {
        packagerReturnedRef = packageDelivery(input);
        return packagerReturnedRef;
      },
      {
        verifyDeliveryFn: async (ref) => {
          capturedRef = ref;
          return { delivery: { ...ref, verification: { ...ref.verification, status: "passed", verifiedCommit: ref.deliveryCommit, results: [] } }, outcome: "passed" };
        },
      },
    );
    const run = await mgr.start("test", {
      prompt: "hi", isolate: true, runId: "run_3b2_test_02",
      delivery: deliveryOpts(repo, baseCommit),
    });
    const { writeFile: wf } = await import("node:fs/promises");
    await wf(join(run.deliveryContext.worktreePath, "src", "a.js"), "modified\n");
    await run.waitForCompletion({});

    assert.ok(capturedRef, "verifier must have been called");
    assert.ok(packagerReturnedRef, "packager must have returned a ref");
    assert.deepEqual(capturedRef, packagerReturnedRef,
      "verifier must receive the exact ref returned by packager");
  } finally {
    await cleanupDir(repo);
    await cleanupDir(runDir);
  }
});

/**
 * 3B2-03: cleanup (handle.abort) completes before verifier enters.
 * Uses a deferred abort barrier: the verifier asserts at entry that the abort
 * has already completed. This locks the happens-before relationship directly,
 * not just event ordering.
 */
test("3B2-03: cleanup (handle.abort) completes before verifier enters", async () => {
  const { repo, baseCommit } = await makeRepo("wao-rd-3b2-03-");
  const runDir = await mkdtemp(join(tmpdir(), "wao-rd-3b203-"));
  try {
    let abortCompleted = false;
    let verifierEnteredAfterAbort = false;

    const mgr = makeManagerWithPackager(
      runDir, repo, createMockFetch(),
      (input) => packageDelivery(input),
      {
        verifyDeliveryFn: async (ref) => {
          // Assert at verifier entry that cleanup (abort) has completed.
          verifierEnteredAfterAbort = abortCompleted;
          return {
            delivery: { ...ref, verification: { ...ref.verification, status: "passed", verifiedCommit: ref.deliveryCommit, results: [] } },
            outcome: "passed",
          };
        },
      },
    );
    const run = await mgr.start("test", {
      prompt: "hi", isolate: true, runId: "run_3b2_test_03",
      delivery: deliveryOpts(repo, baseCommit),
    });
    const { writeFile: wf } = await import("node:fs/promises");
    await wf(join(run.deliveryContext.worktreePath, "src", "a.js"), "modified\n");

    // Instrument handle.abort to mark completion (deferred to prove ordering).
    // The real abort is called by _runCleanup before _verifyDeliveryResult.
    const realAbort = run.handle.abort?.bind(run.handle);
    run.handle.abort = async () => {
      await new Promise((r) => setTimeout(r, 20)); // simulate abort latency
      abortCompleted = true;
      if (realAbort) await realAbort();
    };

    await run.waitForCompletion({});

    assert.ok(abortCompleted, "handle.abort must have been called");
    assert.ok(verifierEnteredAfterAbort,
      "verifier must enter AFTER handle.abort completed (cleanup happens-before)");

    // Also verify event ordering as belt-and-suspenders
    const events = await readTranscript(run.transcript.filePath);
    const completedIdx = events.findIndex((e) =>
      e.type === "run.state_change" && e.to === "completed");
    const verIdx = events.findIndex((e) =>
      e.type === "run.delivery_verification_passed" ||
      e.type === "run.delivery_verification_failed" ||
      e.type === "run.delivery_verification_unavailable");
    assert.ok(completedIdx >= 0, "completed state_change must exist");
    assert.ok(verIdx >= 0, "verification event must exist");
    assert.ok(completedIdx < verIdx,
      `completed (seq ${events[completedIdx]?.seq}) must happen-before verification (seq ${events[verIdx]?.seq})`);
  } finally {
    await cleanupDir(repo);
    await cleanupDir(runDir);
  }
});

/**
 * 3B2-08: packaging failure → verifier called zero times.
 */
test("3B2-PKG-FAIL: packaging failure → verifierCount===0", async () => {
  const { repo, baseCommit } = await makeRepo("wao-rd-3b2-08-");
  const runDir = await mkdtemp(join(tmpdir(), "wao-rd-3b208-"));
  let verifyCount = 0;
  try {
    const mgr = makeManagerWithPackager(
      runDir, repo, createMockFetch(),
      () => { throw new Error("packaging exploded"); },
      { verifyDeliveryFn: async (ref) => { verifyCount++; return { delivery: ref, outcome: "passed" }; } },
    );
    const run = await mgr.start("test", {
      prompt: "hi", isolate: true, runId: "run_3b2_test_08",
      delivery: deliveryOpts(repo, baseCommit),
    });
    const { writeFile: wf } = await import("node:fs/promises");
    await wf(join(run.deliveryContext.worktreePath, "src", "a.js"), "modified\n");
    await run.waitForCompletion({});
    assert.equal(verifyCount, 0, "verifier must not be called when packaging fails");
  } finally {
    await cleanupDir(repo);
    await cleanupDir(runDir);
  }
});

/**
 * 3B2-09: backend failure → verifier called zero times.
 */
test("3B2-09: backend failure → verifierCount===0", async () => {
  const { repo, baseCommit } = await makeRepo("wao-rd-3b2-09-");
  const runDir = await mkdtemp(join(tmpdir(), "wao-rd-3b209-"));
  let verifyCount = 0;
  // transcript 轮询抛错 → streamEvents 收成 done(failed)
  const failingFetch = runServer(KIMI_TEST_SERVE_URL, { failTranscriptAfterSubmit: "backend gone" }).fetchImpl;
  try {
    const mgr = makeManagerWithPackager(
      runDir, repo, failingFetch,
      (input) => packageDelivery(input),
      { verifyDeliveryFn: async (ref) => { verifyCount++; return { delivery: ref, outcome: "passed" }; } },
    );
    const run = await mgr.start("test", {
      prompt: "hi", isolate: true, runId: "run_3b2_test_09",
      delivery: deliveryOpts(repo, baseCommit),
    });
    try { await run.waitForCompletion({ waitTimeout: 500, pollInterval: 10 }); } catch { /* expected */ }
    assert.equal(verifyCount, 0, "verifier must not be called on backend failure");
  } finally {
    await cleanupDir(repo);
    await cleanupDir(runDir);
  }
});

/**
 * 3B2-10: wait timeout → verifier called zero times.
 */
test("3B2-10: wait timeout → verifierCount===0", async () => {
  const { repo, baseCommit } = await makeRepo("wao-rd-3b2-10-");
  const runDir = await mkdtemp(join(tmpdir(), "wao-rd-3b210-"));
  let verifyCount = 0;
  // A fetch that never produces a done event — will hang until waitTimeout
  // transcript 轮恒 running——永不发出 done（将一直轮询）
  const hangingFetch = runServer(KIMI_TEST_SERVE_URL, { delayMs: Infinity }).fetchImpl;
  try {
    const mgr = makeManagerWithPackager(
      runDir, repo, hangingFetch,
      (input) => packageDelivery(input),
      { verifyDeliveryFn: async (ref) => { verifyCount++; return { delivery: ref, outcome: "passed" }; } },
    );
    const run = await mgr.start("test", {
      prompt: "hi", isolate: true, runId: "run_3b2_test_10",
      delivery: deliveryOpts(repo, baseCommit),
    });
    // TD-163（ADR-0030 收口）迁移：原形状依赖到期杀（timeout 抛出/返回）。新语义：
    // 到期=通知不杀，终止归 Lead——等到期事实落盘后由测试显式 stop（AbortSignal），
    // 断言非完成终止不触碰 verifier。
    const stop = new AbortController();
    const waitPromise = run.waitForCompletion({ waitTimeout: 300, pollInterval: 10, signal: stop.signal });
    await waitForTranscriptFact(run.transcript.filePath, "run.observation_deadline_reached");
    assert.equal(verifyCount, 0, "verifier must not be called at deadline expiry");
    stop.abort();
    const result = await waitPromise;
    assert.equal(result.aborted, true, "terminal comes from the Lead's stop");
    assert.equal(verifyCount, 0, "verifier must not be called on non-completion stop");
  } finally {
    await cleanupDir(repo);
    await cleanupDir(runDir);
  }
});

/**
 * 3B2-11: budget exceeded → verifier called zero times.
 */
test("3B2-11: budget exceeded → verifierCount===0", async () => {
  const { repo, baseCommit } = await makeRepo("wao-rd-3b2-11-");
  const runDir = await mkdtemp(join(tmpdir(), "wao-rd-3b211-"));
  let verifyCount = 0;
  try {
    const mgr = makeManagerWithPackager(
      runDir, repo, createMockFetch(),
      (input) => packageDelivery(input),
      { verifyDeliveryFn: async (ref) => { verifyCount++; return { delivery: ref, outcome: "passed" }; } },
    );
    const run = await mgr.start("test", {
      prompt: "hi", isolate: true, runId: "run_3b2_test_11",
      delivery: deliveryOpts(repo, baseCommit),
    });
    // Tiny budget → immediate budget exceeded
    try {
      await run.waitForCompletion({ tokenBudget: 1, pollInterval: 10, waitTimeout: 5000 });
    } catch { /* expected budget failure */ }
    assert.equal(verifyCount, 0, "verifier must not be called on budget exceeded");
  } finally {
    await cleanupDir(repo);
    await cleanupDir(runDir);
  }
});

/**
 * 3B2-12: user abort → verifier called zero times.
 */
test("3B2-12: user abort → verifierCount===0", async () => {
  const { repo, baseCommit } = await makeRepo("wao-rd-3b2-12-");
  const runDir = await mkdtemp(join(tmpdir(), "wao-rd-3b212-"));
  let verifyCount = 0;
  // 轮恒 running——永不发出 done
  const hangingFetch = runServer(KIMI_TEST_SERVE_URL, { delayMs: Infinity }).fetchImpl;
  try {
    const mgr = makeManagerWithPackager(
      runDir, repo, hangingFetch,
      (input) => packageDelivery(input),
      { verifyDeliveryFn: async (ref) => { verifyCount++; return { delivery: ref, outcome: "passed" }; } },
    );
    const run = await mgr.start("test", {
      prompt: "hi", isolate: true, runId: "run_3b2_test_12",
      delivery: deliveryOpts(repo, baseCommit),
    });
    const ac = new AbortController();
    const waitPromise = run.waitForCompletion({ signal: ac.signal, pollInterval: 10, waitTimeout: 10000 });
    // Abort after a short delay. The kimi abort re-checks the session after it stops the turn
    // (b109), so wait for it to finish before the run directory is removed.
    let abortPromise = null;
    setTimeout(() => { abortPromise = mgr.abort("run_3b2_test_12", "user"); }, 100);
    try { await waitPromise; } catch { /* expected abort */ }
    if (abortPromise !== null) await abortPromise.catch(() => {});
    assert.equal(verifyCount, 0, "verifier must not be called on user abort");
  } finally {
    await cleanupDir(repo);
    await cleanupDir(runDir);
  }
});

/**
 * 3B2-13: hard scorecard failure → verifier called zero times.
 */
test("3B2-13: hard scorecard failure → verifierCount===0", async () => {
  const { repo, baseCommit } = await makeRepo("wao-rd-3b2-13-");
  const runDir = await mkdtemp(join(tmpdir(), "wao-rd-3b213-"));
  let verifyCount = 0;
  try {
    const mgr = makeManagerWithPackager(
      runDir, repo, createMockFetch(),
      (input) => packageDelivery(input),
      { verifyDeliveryFn: async (ref) => { verifyCount++; return { delivery: ref, outcome: "passed" }; } },
    );
    const run = await mgr.start("test", {
      prompt: "hi", isolate: true, runId: "run_3b2_test_13",
      delivery: deliveryOpts(repo, baseCommit),
      scorecardMode: "hard",
    });
    // Don't write any files → no evidence → hard scorecard fails
    await run.waitForCompletion({});
    assert.equal(verifyCount, 0, "verifier must not be called on hard scorecard failure");
  } finally {
    await cleanupDir(repo);
    await cleanupDir(runDir);
  }
});

/**
 * 3B2-14: external-terminal race (delivery_created written but transition rejected)
 * → verifier called zero times.
 */
test("3B2-14: external-terminal race loser → verifierCount===0", async () => {
  const { repo, baseCommit } = await makeRepo("wao-rd-3b2-14-");
  const runDir = await mkdtemp(join(tmpdir(), "wao-rd-3b214-"));
  let verifyCount = 0;
  try {
    const racingPackager = async (input) => {
      // Simulate external terminal written during packaging
      const racingTranscript = run.transcript;
      await racingTranscript.append("run.state_change", { from: "running", to: "timed_out", reason: "external_race" });
      return packageDelivery(input);
    };
    const mgr = makeManagerWithPackager(
      runDir, repo, createMockFetch(),
      racingPackager,
      { verifyDeliveryFn: async (ref) => { verifyCount++; return { delivery: ref, outcome: "passed" }; } },
    );
    const run = await mgr.start("test", {
      prompt: "hi", isolate: true, runId: "run_3b2_test_14",
      delivery: deliveryOpts(repo, baseCommit),
    });
    const { writeFile: wf } = await import("node:fs/promises");
    await wf(join(run.deliveryContext.worktreePath, "src", "a.js"), "modified\n");
    const result = await run.waitForCompletion({});
    // Race loser: not completed, delivery_created was written as attemptEvent
    assert.ok(!result.completed, "race loser must not be completed");
    assert.equal(verifyCount, 0, "verifier must not be called on race loser");
  } finally {
    await cleanupDir(repo);
    await cleanupDir(runDir);
  }
});

/**
 * 3B2-15: delivery resume restores the same verification commands from transcript.
 */
test("3B2-15: delivery resume restores same verification commands and worktree", async () => {
  const { repo, baseCommit } = await makeRepo("wao-rd-3b2-15-");
  const runDir = await mkdtemp(join(tmpdir(), "wao-rd-3b215-"));
  try {
    const mgr = makeManagerWithPackager(
      runDir, repo, createMockFetch(),
      (input) => packageDelivery(input),
    );
    const run = await mgr.start("test", {
      prompt: "hi", isolate: true, runId: "run_3b2_test_15",
      delivery: deliveryOpts(repo, baseCommit, { verificationCommands: ["npm run test:unit"] }),
    });
    const originalWorktree = run.deliveryContext.worktreePath;
    const originalCommands = run.deliveryContext.verificationCommands;

    // Resume
    const resumedRun = await mgr.resume("run_3b2_test_15", { runDir });
    assert.ok(resumedRun, "resume must succeed");
    assert.ok(resumedRun.deliveryContext, "resumed run must have deliveryContext");
    assert.deepEqual(resumedRun.deliveryContext.verificationCommands, originalCommands,
      "resumed run must have same verification commands");
    assert.equal(resumedRun.deliveryContext.worktreePath, originalWorktree,
      "resumed run must use same worktree path");
    assert.equal(resumedRun.deliveryContext.baseCommit, baseCommit,
      "resumed run must have same base commit");
  } finally {
    await cleanupDir(repo);
    await cleanupDir(runDir);
  }
});

/**
 * 3B2-18: integration-level — transcript append failure during verification
 * does not produce an unrecorded pass in the result.
 * (Unit-level coverage is 3B-B1; this verifies the RunManager flow propagates.)
 */
test("3B2-18: transcript append failure in verification propagates through waitForCompletion", async () => {
  const { repo, baseCommit } = await makeRepo("wao-rd-3b2-18-");
  const runDir = await mkdtemp(join(tmpdir(), "wao-rd-3b218-"));
  try {
    const mgr = makeManagerWithPackager(
      runDir, repo, createMockFetch(),
      (input) => packageDelivery(input),
    );
    const run = await mgr.start("test", {
      prompt: "hi", isolate: true, runId: "run_3b2_test_18",
      delivery: deliveryOpts(repo, baseCommit),
    });
    const { writeFile: wf } = await import("node:fs/promises");
    await wf(join(run.deliveryContext.worktreePath, "src", "a.js"), "modified\n");

    // Sabotage the transcript append to fail on the verification event
    const realAppend = run.transcript.append.bind(run.transcript);
    let verificationAppendAttempted = false;
    run.transcript.append = async (type, payload) => {
      if (type === "run.delivery_verification_passed" || type === "run.delivery_verification_failed") {
        verificationAppendAttempted = true;
        throw new Error("simulated disk full");
      }
      return realAppend(type, payload);
    };

    // waitForCompletion should propagate the append error
    await assert.rejects(
      () => run.waitForCompletion({}),
      (err) => /simulated disk full/.test(err.message),
      "append failure during verification must propagate through waitForCompletion",
    );
    assert.ok(verificationAppendAttempted, "verification append must have been attempted");

    // Transcript must NOT contain a verification event (the append failed)
    const events = await readTranscript(run.transcript.filePath);
    const verEvent = events.find((e) =>
      e.type === "run.delivery_verification_passed" ||
      e.type === "run.delivery_verification_failed");
    assert.equal(verEvent, undefined, "no verification event must be on disk after append failure");
  } finally {
    await cleanupDir(repo);
    await cleanupDir(runDir);
  }
});

/**
 * 3B2-20: resume of a serve-backed run respects the injected verifier function.
 * The Run created on resume must carry verifyDeliveryFn from RunManager,
 * not fall back to the default. kimi-web declares replayByRespawn, so this
 * exercises the replay branch (WAO resumes by replay only).
 */
test("3B2-20: serve-backed resume respects injected verifier (CTO closeout C)", async () => {
  const { repo, baseCommit } = await makeRepo("wao-rd-3b2-20-");
  const runDir = await mkdtemp(join(tmpdir(), "wao-rd-3b220-"));
  let verifyCount = 0;
  try {
    const mgr = makeManagerWithPackager(
      runDir, repo, createMockFetch(),
      (input) => packageDelivery(input),
      {
        verifyDeliveryFn: async (ref) => {
          verifyCount++;
          return { delivery: { ...ref, verification: { ...ref.verification, status: "passed", verifiedCommit: ref.deliveryCommit, results: [] } }, outcome: "passed" };
        },
      },
    );
    const run = await mgr.start("test", {
      prompt: "hi", isolate: true, runId: "run_3b2_test_20",
      delivery: deliveryOpts(repo, baseCommit),
    });
    const originalWorktree = run.deliveryContext.worktreePath;
    const { writeFile: wf } = await import("node:fs/promises");
    await wf(join(originalWorktree, "src", "a.js"), "resume modified\n");

    // Resume（kimi-web 声明 replayByRespawn → 走 replay 重放分支；61a 迁移注）
    const resumedRun = await mgr.resume("run_3b2_test_20", { runDir });
    assert.ok(resumedRun, "resume must succeed");
    // The resumed Run must carry the injected verifier (not default)
    assert.ok(resumedRun._verifyDeliveryFn, "resumed Run must have verifyDeliveryFn");

    // Complete the resumed run — the injected verifier must be called
    const result = await resumedRun.waitForCompletion({});
    assert.equal(result.completed, true);
    assert.equal(verifyCount, 1, "injected verifier must be called exactly once on resumed run");
  } finally {
    await cleanupDir(repo);
    await cleanupDir(runDir);
  }
});

/**
 * 3B2-22: concurrent calls to _verifyDeliveryResult execute verifier at most once
 * and write at most one outcome event.
 */
test("3B2-22: concurrent _verifyDeliveryResult calls → verifier once, one outcome event", async () => {
  const { repo, baseCommit } = await makeRepo("wao-rd-3b2-22-");
  const runDir = await mkdtemp(join(tmpdir(), "wao-rd-3b222-"));
  let verifyCount = 0;
  try {
    // Deferred verifier: stays pending until released, proving that both
    // concurrent callers enter _verifyDeliveryResult while the verifier
    // is still in-flight (not yet returned).
    let resolveVerifierBarrier;
    const verifierBarrier = new Promise((r) => { resolveVerifierBarrier = r; });

    const mgr = makeManagerWithPackager(
      runDir, repo, createMockFetch(),
      (input) => packageDelivery(input),
      {
        verifyDeliveryFn: async (ref) => {
          verifyCount++;
          // Block until both callers have entered — the barrier proves overlap.
          // Release after a tick to let the second caller arrive.
          await verifierBarrier;
          return {
            delivery: { ...ref, verification: { ...ref.verification, status: "passed", verifiedCommit: ref.deliveryCommit, results: [] } },
            outcome: "passed",
          };
        },
      },
    );
    const run = await mgr.start("test", {
      prompt: "hi", isolate: true, runId: "run_3b2_test_22",
      delivery: deliveryOpts(repo, baseCommit),
    });
    const { writeFile: wf } = await import("node:fs/promises");
    await wf(join(run.deliveryContext.worktreePath, "src", "a.js"), "modified\n");

    // Package a real committed DeliveryRef (the worktree HEAD moves to delivery commit)
    const ref = packageDelivery({
      runId: "run_3b2_test_22",
      worktreePath: run.deliveryContext.worktreePath,
      baseCommit: run.deliveryContext.baseCommit,
      allowedPaths: ["src"],
      isolation: { type: "worktree", strategy: "persistent" },
      verificationCommands: ["echo ok"],
    });

    // Two truly concurrent calls — both start before the verifier resolves.
    const callsPromise = Promise.all([
      run._verifyDeliveryResult(ref),
      run._verifyDeliveryResult(ref),
    ]);

    // Release the barrier so the (single) verifier call can complete.
    setTimeout(() => resolveVerifierBarrier(), 30);

    const [r1, r2] = await callsPromise;

    assert.equal(verifyCount, 1, "verifier must be called exactly once under concurrency");
    assert.equal(r1.outcome, "passed");
    assert.equal(r2.outcome, "passed");

    // Use real JsonlTranscript to assert exactly one outcome event on disk.
    const events = await readTranscript(run.transcript.filePath);
    const outcomeEvents = events.filter((e) =>
      e.type === "run.delivery_verification_passed" ||
      e.type === "run.delivery_verification_failed" ||
      e.type === "run.delivery_verification_unavailable");
    assert.equal(outcomeEvents.length, 1, "exactly one outcome event on disk");
  } finally {
    await cleanupDir(repo);
    await cleanupDir(runDir);
  }
});

/**
 * 3B2-REAL: full integration with DEFAULT verifyDelivery kernel (no dummyVerifier).
 * Uses a real temp git repo + linked worktree + packageDelivery + the actual
 * verifyDelivery from deliveryVerification.js. Verifies the complete lifecycle
 * end-to-end: completed=true, verification=passed, exactly one verification event,
 * terminal state is completed.
 */
test("3B2-REAL: default verifyDelivery kernel end-to-end (no dummyVerifier)", async () => {
  const { repo, baseCommit } = await makeRepo("wao-rd-3b2-real-");
  const runDir = await mkdtemp(join(tmpdir(), "wao-rd-3b2real-"));
  try {
    // makeManager (no packager override) uses default packageDelivery + verifyDelivery.
    const mgr = makeManager(runDir, repo, createMockFetch());
    const run = await mgr.start("test", {
      prompt: "hi", isolate: true, runId: "run_3b2_real",
      delivery: deliveryOpts(repo, baseCommit, { verificationCommands: ["echo ok"] }),
    });
    const { writeFile: wf } = await import("node:fs/promises");
    await wf(join(run.deliveryContext.worktreePath, "src", "a.js"), "modified\n");

    const result = await run.waitForCompletion({});

    // The default verifyDelivery kernel must have run against the real commit
    assert.equal(result.completed, true, "run must complete");
    assert.ok(result.delivery, "must have delivery ref");
    assert.ok(result.delivery.deliveryCommit, "must have real delivery commit");
    assert.equal(result.delivery.verification.status, "passed",
      "default verifyDelivery kernel must verify passed");
    assert.equal(result.delivery.verification.results.length, 1,
      "one verification command result");
    assert.equal(result.delivery.verification.results[0].exitCode, 0,
      "echo ok must exit 0");
    assert.equal(result.verificationFailed, false);

    // Exactly one verification event on disk
    const events = await readTranscript(run.transcript.filePath);
    const verEvents = events.filter((e) =>
      e.type === "run.delivery_verification_passed" ||
      e.type === "run.delivery_verification_failed" ||
      e.type === "run.delivery_verification_unavailable");
    assert.equal(verEvents.length, 1, "exactly one verification event");
    assert.equal(verEvents[0].type, "run.delivery_verification_passed");

    // Terminal state is completed (not changed by verification)
    const finalState = findState(events);
    assert.equal(finalState, "completed", "terminal state must be completed");
  } finally {
    await cleanupDir(repo);
    await cleanupDir(runDir);
  }
});

/**
 * 3B2-MISMATCH: full RunManager flow with pre-verification artifact_mismatch.
 * Verifier throws DeliveryError("artifact_mismatch") — the flow must NOT throw.
 * Run terminal stays completed, result has verificationFailed:true, exactly
 * one verification_failed event, delivery_created ref remains pending (the
 * outcome event holds the updated failed ref).
 */
test("3B2-MISMATCH: pre-verification artifact_mismatch → no throw, completed+verificationFailed, one failed event", async () => {
  const { repo, baseCommit } = await makeRepo("wao-rd-3b2-mismatch-");
  const runDir = await mkdtemp(join(tmpdir(), "wao-rd-3b2mismatch-"));
  try {
    const mgr = makeManagerWithPackager(
      runDir, repo, createMockFetch(),
      (input) => packageDelivery(input),
      {
        verifyDeliveryFn: async () => {
          throw new DeliveryError("artifact_mismatch", "proof failed");
        },
      },
    );
    const run = await mgr.start("test", {
      prompt: "hi", isolate: true, runId: "run_3b2_mismatch",
      delivery: deliveryOpts(repo, baseCommit),
    });
    const { writeFile: wf } = await import("node:fs/promises");
    await wf(join(run.deliveryContext.worktreePath, "src", "a.js"), "modified\n");

    // Must NOT throw
    const result = await run.waitForCompletion({});

    assert.equal(result.completed, true, "run must complete despite verification mismatch");
    assert.equal(result.verificationFailed, true, "verificationFailed must be true");
    assert.ok(result.delivery, "must have delivery ref");
    assert.equal(result.delivery.verification.status, "failed");
    assert.equal(result.delivery.verification.failureCode, "artifact_mismatch");

    const events = await readTranscript(run.transcript.filePath);

    // Exactly one terminal state_change (completed)
    const terminals = events.filter((e) =>
      e.type === "run.state_change" && ["completed", "failed", "timed_out", "aborted"].includes(e.to));
    assert.equal(terminals.length, 1, "exactly one terminal state_change");
    assert.equal(terminals[0].to, "completed", "terminal must be completed");

    // Exactly one verification_failed event
    const verEvents = events.filter((e) => e.type === "run.delivery_verification_failed");
    assert.equal(verEvents.length, 1, "exactly one verification_failed event");
    assert.equal(verEvents[0].delivery.verification.failureCode, "artifact_mismatch");

    // delivery_created ref must still exist and remain pending
    const createdEvent = events.find((e) => e.type === "run.delivery_created");
    assert.ok(createdEvent, "delivery_created event must exist");
    assert.equal(createdEvent.delivery.verification.status, "pending",
      "delivery_created ref must remain pending; outcome event holds the failed ref");

    // No raw error message/stack in transcript
    const transcriptJson = JSON.stringify(events);
    assert.ok(!transcriptJson.includes("proof failed"), "no raw error message in transcript");
  } finally {
    await cleanupDir(repo);
    await cleanupDir(runDir);
  }
});

// ===== M12-6 (P1-A): frozen-base TOCTOU revalidation + pinned worktree base =====
//
// The server-proven frozen head is threaded to RunManager.start. start revalidates
// the source HEAD against it AS LATE AS PRACTICAL — immediately before the
// worktree/spawn that derives the delivery base — so a HEAD that moved between
// the dispatch proof and run start fails CLOSED (no worktree, no provider spawn,
// no wrong-base DeliveryRef). In delivery mode the worktree is also PINNED to the
// exact frozen commit, so a micro-race between revalidation and `git worktree add`
// cannot silently change the base.

test("M12-6 P1-A-1: stale frozenGitHead → start rejects before spawn (no wrong-base delivery)", async () => {
  const { repo, baseCommit } = await makeRepo();
  const runDir = await mkdtemp(join(tmpdir(), "wao-rd-p1a-stale-"));
  let spawnCount = 0;
  try {
    const fetchImpl = createMockFetch();
    const countingFetch = async (...a) => {
      if (String(a[0]).includes("/api/session")) spawnCount += 1;
      return fetchImpl(...a);
    };
    const mgr = makeManager(runDir, repo, countingFetch);
    // The workspace HEAD advances AFTER the dispatch proof froze it — frozenGitHead
    // is now stale. start must revalidate and fail CLOSED before worktree/spawn.
    await advanceHeadRepo(repo);
    await assert.rejects(
      () => mgr.start("test", {
        prompt: "hi", isolate: true, runId: "run_delivtest_p1a_stale",
        delivery: deliveryOpts(repo, baseCommit),
        frozenGitHead: baseCommit,
      }),
      /frozen_base_mismatch/,
    );
    assert.equal(spawnCount, 0, "no provider spawn when the frozen base is stale");
  } finally {
    await cleanupDir(repo);
    await cleanupDir(runDir);
  }
});

test("M12-6 P1-A-2: frozen base is pinned into worktree creation (survives a post-revalidation micro-race)", async () => {
  const { repo, baseCommit } = await makeRepo();
  const runDir = await mkdtemp(join(tmpdir(), "wao-rd-p1a-pin-"));
  let capturedCommitish = undefined;
  try {
    // Inject a worktree seam: capture the pinned commitish, THEN advance the
    // source HEAD (a micro-race AFTER revalidation already passed, AT worktree
    // creation), then delegate to the real createWorktree pinned to that commit.
    const racingCreateWorktree = async (sourceCwd, name, opts = {}) => {
      capturedCommitish = opts.commitish;
      await advanceHeadRepo(sourceCwd);
      return createWorktree(sourceCwd, name, opts);
    };
    const mgr = makeManager(runDir, repo, createMockFetch(), {
      manager: { createWorktreeFn: racingCreateWorktree },
    });
    const run = await mgr.start("test", {
      prompt: "hi", isolate: true, runId: "run_delivtest_p1a_pin",
      delivery: deliveryOpts(repo, baseCommit),
      frozenGitHead: baseCommit,
    });
    // The exact frozen commit was handed to worktree creation.
    assert.equal(capturedCommitish, baseCommit, "worktree creation received the exact frozen commit");
    // The delivery base is the frozen commit — NOT the raced-forward source HEAD.
    assert.equal(run.deliveryContext.baseCommit, baseCommit,
      "delivery base is the frozen commit (no wrong-base DeliveryRef despite the race)");
  } finally {
    await cleanupDir(repo);
    await cleanupDir(runDir);
  }
});

// ===== M12-6 Package 3A: cleanup/quiet-before-verification causal order + setup threading =====

// ===== 第 331a 批：worker 停手提问（只读检查 + 树原样 + 保护） =====

function gitOut(args, cwd) {
  return execSync(`git ${args}`, { cwd, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] });
}

function treeStateSnapshot(wt) {
  const indexRel = gitOut("rev-parse --git-path index", wt).trim();
  const indexPath = indexRel.match(/^[A-Za-z]:[\\/]|^\//) ? indexRel : join(wt, indexRel);
  return {
    head: gitOut("rev-parse HEAD", wt).trim(),
    branch: gitOut("symbolic-ref --short HEAD", wt).trim(),
    status: gitOut("status --porcelain=v1 --untracked-files=all", wt),
    cachedDiff: gitOut("diff --cached --binary", wt),
    worktreeDiff: gitOut("diff --binary", wt),
    index: existsSync(indexPath) ? readFileSync(indexPath).toString("base64") : null,
    srcA: existsSync(join(wt, "src", "a.js")) ? readFileSync(join(wt, "src", "a.js"), "utf8") : null,
    outside: existsSync(join(wt, "outside.txt")) ? readFileSync(join(wt, "outside.txt"), "utf8") : null,
  };
}

test("331a-1: 两个标记 × 空树 / 未暂存改动 / 已暂存改动——不打包不验证、树逐字节不变、记一条 run.worker_question", async () => {
  const markers = [
    ["LEAD_DECISION_REQUIRED: Which API shape should I use?", "lead_decision_required"],
    ["SCOPE_EXPANSION_REQUIRED: docs/x.md — needs a doc edit", "scope_expansion_required"],
  ];
  const variants = [
    ["empty", async () => {}],
    ["unstaged", async (wt) => { const { writeFile: wf } = await import("node:fs/promises"); await wf(join(wt, "src", "a.js"), "unstaged-change\n"); }],
    ["staged", async (wt) => {
      const { writeFile: wf } = await import("node:fs/promises");
      await wf(join(wt, "src", "a.js"), "staged-change\n");
      execSync("git add src/a.js", { cwd: wt, stdio: "ignore" });
    }],
  ];
  for (const [marker, kind] of markers) {
    for (const [variant, setup] of variants) {
      const { repo, baseCommit } = await makeRepo(`wao-rd-331a-${variant}-`);
      const runDir = await mkdtemp(join(tmpdir(), `wao-rd-331a-${variant}-`));
      try {
        let packageCount = 0;
        let verifyCount = 0;
        const mgr = makeManagerWithPackager(
          runDir, repo, createMockFetch({ replies: [marker] }),
          (input) => { packageCount++; return packageDelivery(input); },
          { verifyDeliveryFn: async (ref) => { verifyCount++; return dummyVerifier(ref); } },
        );
        const run = await mgr.start("test", {
          prompt: "hi", isolate: true, runId: `run_331a_${variant}_${kind.slice(0, 5)}`,
          delivery: { mode: "git_commit_v1", allowedPaths: ["src"], verificationCommands: ["npm test"] },
        });
        await setup(run.deliveryContext.worktreePath);
        const before = treeStateSnapshot(run.deliveryContext.worktreePath);
        const result = await run.waitForCompletion({});
        assert.equal(result.failed, true, `${variant}/${kind}: failed`);
        assert.equal(result.completed, false);
        assert.equal(packageCount, 0, `${variant}/${kind}: 不打包`);
        assert.equal(verifyCount, 0, `${variant}/${kind}: 不验证`);
        const events = await readTranscript(run.transcript.filePath);
        const questionEvents = events.filter((e) => e.type === "run.worker_question");
        assert.equal(questionEvents.length, 1, `${variant}/${kind}: 恰一条 run.worker_question`);
        assert.deepEqual(questionEvents[0].kind, kind);
        assert.equal(questionEvents[0].runId, run.runId, "runId 绑定");
        assert.ok(!JSON.stringify(questionEvents[0]).includes("Which API shape"), "问题原文不进事件");
        assert.ok(!JSON.stringify(questionEvents[0]).includes("docs/x.md"), "路径理由不进事件");
        const stateChanges = events.filter((e) => e.type === "run.state_change" && e.to === "failed");
        assert.equal(stateChanges.at(-1).reason, "worker_question");
        assert.ok(!events.some((e) => ["run.completed", "run.delivery_created", "run.delivery_failed"].includes(e.type)
          || e.type.startsWith("run.delivery_verification_")), `${variant}/${kind}: 不写完成/交付/验证事件`);
        const after = treeStateSnapshot(run.deliveryContext.worktreePath);
        assert.deepEqual(after, before, `${variant}/${kind}: HEAD/index/working tree/untracked 逐字节不变`);
      } finally {
        await cleanupDir(repo);
        await cleanupDir(runDir);
      }
    }
  }
});

test("331a-2: 非首行裸标记 / 引号 / 列表 / 围栏 / 占位 / 混合文本不算声明——走既有 empty_diff 失败", async () => {
  const nonDeclarations = [
    "`LEAD_DECISION_REQUIRED: quoted question`",
    "- LEAD_DECISION_REQUIRED: listed question",
    "```\nLEAD_DECISION_REQUIRED: fenced question\n```",
    "LEAD_DECISION_REQUIRED: <question>",
    "Here is my report: LEAD_DECISION_REQUIRED: mixed question",
    "SCOPE_EXPANSION_REQUIRED: <repo-relative-path> — <reason>",
  ];
  for (let i = 0; i < nonDeclarations.length; i += 1) {
    const { repo, baseCommit } = await makeRepo(`wao-rd-331a-nd-${i}-`);
    const runDir = await mkdtemp(join(tmpdir(), `wao-rd-331a-nd-${i}-`));
    try {
      let packageCount = 0;
      const mgr = makeManagerWithPackager(
        runDir, repo, createMockFetch({ replies: [nonDeclarations[i]] }),
        (input) => { packageCount++; return packageDelivery(input); },
      );
      const run = await mgr.start("test", {
        prompt: "hi", isolate: true, runId: `run_331a_nd_${i}`,
        delivery: deliveryOpts(repo, baseCommit),
      });
      const result = await run.waitForCompletion({});
      assert.equal(result.failed, true);
      assert.equal(result.deliveryError.code, "empty_diff", `case ${i}: 不是声明，走既有打包路径`);
      assert.equal(packageCount, 1, `case ${i}: packager called once`);
      const events = await readTranscript(run.transcript.filePath);
      assert.ok(!events.some((e) => e.type === "run.worker_question"), `case ${i}: 无 worker_question`);
      assert.ok(events.some((e) => e.type === "run.delivery_failed"), `case ${i}: 既有失败形状`);
    } finally {
      await cleanupDir(repo);
      await cleanupDir(runDir);
    }
  }
});

test("331a-3: 提问后已越界写入 / HEAD 漂移——按既有失败形状记录，不冒充提问", async () => {
  // (a) 越界写入
  {
    const { repo, baseCommit } = await makeRepo("wao-rd-331a-oos-");
    const runDir = await mkdtemp(join(tmpdir(), "wao-rd-331a-oos-"));
    try {
      let packageCount = 0;
      const mgr = makeManagerWithPackager(
        runDir, repo, createMockFetch({ replies: ["LEAD_DECISION_REQUIRED: Should I write outside?"] }),
        (input) => { packageCount++; return packageDelivery(input); },
      );
      const run = await mgr.start("test", {
        prompt: "hi", isolate: true, runId: "run_331a_oos",
        delivery: { mode: "git_commit_v1", allowedPaths: ["src"], verificationCommands: ["npm test"] },
      });
      const { writeFile: wf } = await import("node:fs/promises");
      await wf(join(run.deliveryContext.worktreePath, "outside.txt"), "out-of-scope\n");
      const before = treeStateSnapshot(run.deliveryContext.worktreePath);
      const result = await run.waitForCompletion({});
      assert.equal(result.failed, true);
      assert.equal(result.deliveryError.code, "disallowed_path");
      assert.equal(packageCount, 0, "不打包");
      const events = await readTranscript(run.transcript.filePath);
      assert.ok(!events.some((e) => e.type === "run.worker_question"), "越界写入不得藏在提问后面");
      const failed = events.find((e) => e.type === "run.delivery_failed");
      assert.equal(failed.deliveryCode, "disallowed_path");
      assert.deepEqual(treeStateSnapshot(run.deliveryContext.worktreePath), before, "树原样保留");
    } finally {
      await cleanupDir(repo);
      await cleanupDir(runDir);
    }
  }
  // (b) HEAD 漂移（worker 自己提交）
  {
    const { repo, baseCommit } = await makeRepo("wao-rd-331a-drift-");
    const runDir = await mkdtemp(join(tmpdir(), "wao-rd-331a-drift-"));
    try {
      const mgr = makeManagerWithPackager(
        runDir, repo, createMockFetch({ replies: ["SCOPE_EXPANSION_REQUIRED: src/a.js — need it"] }),
        (input) => packageDelivery(input),
      );
      const run = await mgr.start("test", {
        prompt: "hi", isolate: true, runId: "run_331a_drift",
        delivery: { mode: "git_commit_v1", allowedPaths: ["src"], verificationCommands: ["npm test"] },
      });
      const wt = run.deliveryContext.worktreePath;
      const { writeFile: wf } = await import("node:fs/promises");
      await wf(join(wt, "src", "a.js"), "committed-by-worker\n");
      execSync("git add src/a.js", { cwd: wt, stdio: "ignore" });
      execSync('git -c user.email=w@w -c user.name=W commit -qm worker-commit', { cwd: wt, stdio: "ignore" });
      const before = treeStateSnapshot(wt);
      const result = await run.waitForCompletion({});
      assert.equal(result.failed, true);
      assert.equal(result.deliveryError.code, "base_commit_mismatch");
      const events = await readTranscript(run.transcript.filePath);
      assert.ok(!events.some((e) => e.type === "run.worker_question"));
      const failed = events.find((e) => e.type === "run.delivery_failed");
      assert.equal(failed.deliveryCode, "base_commit_mismatch");
      assert.deepEqual(treeStateSnapshot(wt), before, "树原样保留");
    } finally {
      await cleanupDir(repo);
      await cleanupDir(runDir);
    }
  }
});

test("331a-4: 并发停止赢得终态转移 → 不写 run.worker_question", async () => {
  const { repo, baseCommit } = await makeRepo("wao-rd-331a-stop-");
  const runDir = await mkdtemp(join(tmpdir(), "wao-rd-331a-stop-"));
  try {
    const mgr = makeManagerWithPackager(
      runDir, repo, createMockFetch({ replies: ["LEAD_DECISION_REQUIRED: stop race"] }),
      (input) => packageDelivery(input),
    );
    const run = await mgr.start("test", {
      prompt: "hi", isolate: true, runId: "run_331a_stop",
      delivery: deliveryOpts(repo, baseCommit),
    });
    const origTransition = run._transition.bind(run);
    run._transition = async (from, to, reason, opts) => {
      if (reason === "worker_question") {
        await origTransition(from, "aborted", "stop_requested");
      }
      return origTransition(from, to, reason, opts);
    };
    const result = await run.waitForCompletion({});
    assert.equal(result.aborted, true);
    assert.equal(result.failed, false, "返回赢家终态 aborted");
    const events = await readTranscript(run.transcript.filePath);
    assert.ok(!events.some((e) => e.type === "run.worker_question"), "输掉转移不落 question fact");
    const terminal = events.filter((e) => e.type === "run.state_change" && ["failed", "aborted"].includes(e.to)).at(-1);
    assert.equal(terminal.to, "aborted");
  } finally {
    await cleanupDir(repo);
    await cleanupDir(runDir);
  }
});

test("331a-5: worker 提问终态 → 终态自动回收无条件留树（不读别的转录，未启动/已启动子运行都不改结果）", async () => {
  const { repo, baseCommit } = await makeRepo("wao-rd-331a-rel-");
  const runDir = await mkdtemp(join(tmpdir(), "wao-rd-331a-rel-"));
  try {
    const mgr = makeManagerWithPackager(
      runDir, repo, createMockFetch({ replies: ["LEAD_DECISION_REQUIRED: wait for Lead"] }),
      (input) => packageDelivery(input),
    );
    const runId = "run_331a_rel";
    const run = await mgr.start("test", {
      prompt: "hi", isolate: true, runId,
      delivery: deliveryOpts(repo, baseCommit),
    });
    const wt = run.deliveryContext.worktreePath;
    await run.waitForCompletion({});
    assert.ok(existsSync(wt), "未答复问题：终态自动回收留树");
    let events = await readTranscript(run.transcript.filePath);
    assert.equal(
      events.find((e) => e.type === "run.worktree_release_skipped")?.reason,
      "worker_question_unanswered",
      "留树原因是 worker_question_unanswered",
    );
    // 子运行没启动（只有首条续修事实 + pending，无 session.created）→ 仍未答复
    const pendingChild = new JsonlTranscript(join(runDir, "run_331a_child_pending.jsonl"), {
      runId: "run_331a_child_pending", agentId: "test",
    });
    await pendingChild.append("run.background_submitted", {
      background: true, cwd: repo, continuation: true, parentRunId: runId, rootRunId: runId, deliveryRequested: true,
    });
    await pendingChild.transitionState(null, "pending", "background_spawned");
    run._terminalWorktreeHandled = false;
    run._stopQuietConfirmed = true;
    await run._releaseTerminalWorktree();
    assert.ok(existsSync(wt), "未启动子运行不算答复，继续留树");
    rmSync(join(runDir, "run_331a_child_pending.jsonl"), { force: true });
    // 已启动的续修子运行（首条续修事实 + session.created + 终态）→ 不再挡自动回收
    const childId = "run_331a_child_started";
    const startedChild = new JsonlTranscript(join(runDir, `${childId}.jsonl`), { runId: childId, agentId: "test" });
    await startedChild.append("run.background_submitted", {
      background: true, cwd: repo, continuation: true, parentRunId: runId, rootRunId: runId, deliveryRequested: true,
    });
    await startedChild.transitionState(null, "pending", "background_spawned");
    await startedChild.append("run.started", {
      cwd: repo, worktreePath: wt, worktreeBranch: `wao/${runId}`, worktreeStrategy: "persistent",
    });
    await startedChild.append("session.created", { backend: "kimi-web", backendSessionId: "s2", serveUrl: null });
    await startedChild.transitionState("pending", "completed", "done");
    run._terminalWorktreeHandled = false;
    run._stopQuietConfirmed = true;
    await run._releaseTerminalWorktree();
    events = await readTranscript(run.transcript.filePath);
    assert.ok(existsSync(wt), "终态自动回收遇到 worker 提问终态始终留树（不读子运行转录）");
    assert.ok(!events.some((e) => e.type === "run.worktree_released"), "没有释放事件");
    assert.equal(
      events.filter((e) => e.type === "run.worktree_release_skipped").at(-1)?.reason,
      "worker_question_unanswered",
      "留树原因仍是 worker_question_unanswered",
    );
  } finally {
    await cleanupDir(repo);
    await cleanupDir(runDir);
  }
});

test("M126-CAUSAL: verification starts only after worker cleanup/quiet check completes", async () => {
  const { repo, baseCommit } = await makeRepo("wao-m126-causal-");
  const runDir = await mkdtemp(join(tmpdir(), "wao-m126-causal-rd-"));
  let transcriptPath = null;
  let verifierObserved = null;
  // Causal observable: _runCleanup invokes this.handle.abort() before it hands
  // control to _verifyDeliveryResult (see RunManager._runCleanup → the
  // _sessionKilled/abort path, awaited before the verifier). The serve
  // handle exposes abort(); we wrap it so the verifier can assert cleanup ran.
  // (We do NOT rely on run.stop_verified/run.cleanup_done transcript events:
  // those are backend-specific — the mock handle lacks session/messages, so the
  // quiet-check is a no-op and emits nothing. abort() is the universal signal.)
  let abortCalled = false;
  try {
    const mgr = makeManagerWithPackager(
      runDir, repo, createMockFetch(),
      (input) => packageDelivery(input),
      {
        // The verifier observes, at the moment it is invoked: (a) that worker
        // cleanup (handle.abort) already ran (proving verification runs AFTER
        // cleanup), and (b) that the DeliveryRef it receives carries the setup
        // command contract declared by the Lead.
        verifyDeliveryFn: async (ref) => {
          verifierObserved = {
            abortCalled,
            setupCommands: ref.verification?.setupCommands ?? null,
            deliveryCommit: ref.deliveryCommit,
          };
          return { delivery: { ...ref, verification: { ...ref.verification, status: "passed", verifiedCommit: ref.deliveryCommit, results: [] } }, outcome: "passed" };
        },
      },
    );
    const run = await mgr.start("test", {
      prompt: "hi", isolate: true, runId: "run_m126_causal_01",
      delivery: {
        mode: "git_commit_v1",
        allowedPaths: ["src"],
        verificationSetupCommands: ["npm ci"],
        verificationCommands: ["npm test"],
      },
    });
    transcriptPath = run.transcript.filePath;
    // Wrap the worker handle's abort so cleanup is observable to the verifier.
    const origAbort = run.handle.abort.bind(run.handle);
    run.handle.abort = async (...args) => {
      abortCalled = true;
      return origAbort(...args);
    };
    // Drive a worker change so packaging has a non-empty diff.
    const { writeFile: wf } = await import("node:fs/promises");
    await wf(join(run.deliveryContext.worktreePath, "src", "a.js"), "modified\n");

    const result = await run.waitForCompletion({});
    assert.equal(result.completed, true);

    assert.ok(verifierObserved, "verifier must have been invoked");
    assert.equal(verifierObserved.abortCalled, true,
      "worker cleanup (handle.abort) must complete before verification starts (causal order)");
    assert.deepEqual(verifierObserved.setupCommands, ["npm ci"],
      "Lead-declared setup commands must reach the verifier DeliveryRef contract");
    assert.equal(verifierObserved.deliveryCommit,
      (await readTranscript(transcriptPath)).find((e) => e.type === "run.delivery_created")?.delivery?.deliveryCommit,
      "environment facts must bind to the exact deliveryCommit");
  } finally {
    await cleanupDir(repo);
    await cleanupDir(runDir);
  }
});
