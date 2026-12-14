// test/mcpRegistry.test.js
//
// M9-1: read-only MCP stdio vertical slice — the worker inventory.
// 决定 0129（第 134 批）：原 registry_list 工具已删，worker 清单并入
// lead_preflight.workers（同一 getRegistryInventory 服务、AGENT_ENTRY 同形）。
// 本文件照旧覆盖：协议 initialize、工具面形状、恰好一次服务调用、
// 不可越权改路径、错误遏制、真实 stdio 子进程往返、零 transcript 副作用、
// 干净 stdout、import 边界守卫、CLI/MCP 语义等价。
//
// Dependencies note: this test file imports the MCP SDK client/transport
// (allowed — MCP-specific tests). src/application/** and core modules must NOT.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execSync } from "node:child_process";

import { createWaoMcpServer } from "../../src/mcp/server.js";
import { REGISTRY_ISSUES_CAP, REGISTRY_ISSUE_CODES } from "../../src/application/registryInventory.js";
import { isValidCanonicalAgentId } from "../../src/canonicalAgentId.js";
// TD-168: run_dispatch 输入键集合 SSOT（安全字段边界合同——缺键/多键都该红）。
import { RUN_DISPATCH_INPUT_KEYS } from "../fixtures/mcpWireKeySets.js";

// ===== Helpers =====

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const SHIM = join(REPO_ROOT, "scripts", "wao-node.cjs");
const STDIO_ENTRY = join(REPO_ROOT, "src", "mcp", "stdio.js");
// R6-C3（席位 B）：serverInfo.version 现从 package.json 动态读取；断言读同一份
// package.json 自同步——发版后实现与测试一起跟随，不再钉死手写版本号。
const PKG_VERSION = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")).version;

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

// R10-A: a minimal bound git workspace (run_dispatch re-proves the binding
// before the dispatcher runs; a bound workspace is a precondition for the
// passthrough tests below). Same shape as the mcpRunDispatch.test.js helper.
function makeGitRepo(dir) {
  execSync("git init", { cwd: dir, stdio: "pipe" });
  execSync("git config user.email t@t.com", { cwd: dir, stdio: "pipe" });
  execSync("git config user.name t", { cwd: dir, stdio: "pipe" });
  writeFileSync(join(dir, "README.md"), "# test\n", "utf8");
  execSync("git add README.md", { cwd: dir, stdio: "pipe" });
  execSync("git commit -m init", { cwd: dir, stdio: "pipe" });
}

/**
 * Build an in-memory server+client pair (no subprocess). Returns the connected
 * client so the caller can do listTools/callTool. The caller owns cleanup.
 */
async function buildInMemoryClient(server) {
  const { Client } = await import("@modelcontextprotocol/sdk/client");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const client = new Client({ name: "wao-test-client", version: "0.0.1" }, { capabilities: {} });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return client;
}

/**
 * Spawn the real stdio MCP entrypoint as a subprocess via the repo Node shim.
 * Returns a StdioClientTransport wired to that subprocess's stdio.
 */
async function buildStdioSubprocessTransport({ registryPath, runDir, env = {} }) {
  const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
  const childEnv = { ...process.env, WAO_SKIP_VERSION_GUARD: "1", ...env };
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SHIM, STDIO_ENTRY, "--registry", registryPath, "--run-dir", runDir],
    env: childEnv,
  });
  return transport;
}

// =====================================================================
// M9-1-01: MCP initialize succeeds, server identity stable.
// =====================================================================

test("M9-1-01: MCP initialize succeeds, server identity stable", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m91-01-"));
  try {
    const registryPath = makeRegistry(dir, {
      coder_low: { backend: "claude-code", cwd: dir, model: { id: "glm-5-turbo" } },
    });
    const server = createWaoMcpServer({ registryPath, runDir: dir });
    const client = await buildInMemoryClient(server);
    try {
      // v1 Client exposes server info via getServerVersion()/getServerCapabilities().
      const serverInfo = client.getServerVersion();
      assert.ok(serverInfo, "server version available after initialize");
      assert.equal(serverInfo.name, "wao-mcp", "server name stable");
      assert.equal(serverInfo.version, PKG_VERSION, "server version tracks package.json");
      const caps = client.getServerCapabilities();
      assert.ok(caps?.tools, "server advertises tools capability");
    } finally {
      await client.close();
      await server.close();
    }
  } finally {
    cleanupDir(dir);
  }
});

// =====================================================================
// M9-1-02: listTools exposes ONLY registry_list, no write ops exposed early.
// =====================================================================

test("M9-1-02: listTools includes lead_preflight (registry_list folded away); no unauthorized write operations", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m91-02-"));
  try {
    const registryPath = makeRegistry(dir, {
      coder_low: { backend: "claude-code", cwd: dir, model: { id: "glm-5-turbo" } },
    });
    const server = createWaoMcpServer({ registryPath, runDir: dir });
    const client = await buildInMemoryClient(server);
    try {
      const result = await client.listTools();
      const names = result.tools.map((t) => t.name);
      // 决定 0129：registry_list 并入 lead_preflight.workers——幸存者在面、
      // 被并工具不在面；run_dispatch 照旧在面。
      assert.ok(names.includes("lead_preflight"), "lead_preflight present (registry_list's survivor)");
      assert.equal(names.includes("registry_list"), false, "registry_list folded away (decision 0129)");
      // Defensive: ensure no bare/unauthorized write tools leaked (the authorized
      // dispatch tool is run_dispatch, not a bare "run"/"dispatch").
      const forbidden = names.filter((n) =>
        ["run", "dispatch", "status", "delivery", "accept", "reject", "kill", "stop"].includes(n),
      );
      assert.deepEqual(forbidden, [], "no unauthorized bare write/mutation tools exposed");
    } finally {
      await client.close();
      await server.close();
    }
  } finally {
    cleanupDir(dir);
  }
});

// =====================================================================
// M9-1-03: registry_list invokes injected service exactly once, returns agents.
// =====================================================================

test("M9-1-03: lead_preflight workers calls injected service exactly once and returns structured entries", async () => {
  let callCount = 0;
  let capturedArgs = null;
  const fakeService = async (input) => {
    callCount += 1;
    capturedArgs = input;
    return [
      { id: "coder_low", backend: "claude-code", model: "glm-5-turbo", reasoningEffort: null, certification: "certified", cwd: "/repo", sessionReuse: null, credentialAvailability: "available", missingCredentialEnvNames: [], providerReadiness: { configurationStatus: "configured", authenticationStatus: "unknown", entitlementStatus: "unknown", liveCheckStatus: "not_checked", credentialAvailability: "available" } },
      { id: "researcher", backend: "claude-code", model: "opus", reasoningEffort: null, certification: null, cwd: "/repo", sessionReuse: null, credentialAvailability: "available", missingCredentialEnvNames: [], providerReadiness: { configurationStatus: "configured", authenticationStatus: "unknown", entitlementStatus: "unknown", liveCheckStatus: "not_checked", credentialAvailability: "available" } },
    ];
  };

  const server = createWaoMcpServer({
    registryPath: "/config/agents.json",
    runDir: "/runs",
    getRegistryInventoryFn: fakeService,
  });
  const client = await buildInMemoryClient(server);
  try {
    const res = await client.callTool({ name: "lead_preflight", arguments: {} });
    assert.equal(callCount, 1, "service invoked exactly once");
    assert.ok(capturedArgs, "service received its input");
    assert.equal(capturedArgs.registryPath, "/config/agents.json", "service got startup registryPath");
    assert.equal(capturedArgs.runDir, "/runs", "service got startup runDir");

    // content is always present (text JSON) per MCP spec
    assert.ok(Array.isArray(res.content), "content array present");
    const textBlock = res.content.find((b) => b.type === "text");
    assert.ok(textBlock, "a text content block exists");
    const parsed = JSON.parse(textBlock.text);
    assert.ok(Array.isArray(parsed.workers), "text JSON contains workers array");
    assert.equal(parsed.workers.length, 2, "two workers returned");
    assert.equal(parsed.workers[0].id, "coder_low");
    // 决定 0129：workers 条目与原 registry_list 的 AGENT_ENTRY 同形。
    // 瘦身（默认值不写）：恒在场的是事实键 + costTier；null/空表的
    // 默认值键（sessionReuse/missingCredentialEnvNames/dispatchHold——本夹具都没
    // 设）不再出现（cwd 是绝对临时目录，也在场）。
    for (const key of ["id", "backend", "model", "certification", "certificationLastHealthyAt", "cwd", "credentialAvailability", "costTier"]) {
      assert.ok(key in parsed.workers[0], `workers entry carries ${key} (AGENT_ENTRY shape)`);
    }
    for (const key of ["sessionReuse", "missingCredentialEnvNames", "dispatchHold"]) {
      assert.ok(!(key in parsed.workers[0]), `default-valued ${key} omitted (第 307 批瘦身)`);
    }

    // structuredContent mirrors content (if SDK supports it in this env)
    if (res.structuredContent) {
      assert.ok(Array.isArray(res.structuredContent.workers), "structuredContent.workers is array");
      assert.equal(res.structuredContent.workers.length, 2, "structuredContent has same workers");
    }
  } finally {
    await client.close();
    await server.close();
  }
});

// =====================================================================
// M9-1-04: tool input cannot override server's registryPath/runDir.
// =====================================================================

test("M9-1-04: tool input cannot override server registryPath/runDir", async () => {
  let captured = null;
  const fakeService = async (input) => {
    captured = input;
    return [];
  };

  const server = createWaoMcpServer({
    registryPath: "/startup/registry.json",
    runDir: "/startup/runs",
    getRegistryInventoryFn: fakeService,
  });
  const client = await buildInMemoryClient(server);
  try {
    // Malicious/intrusive arguments a model might try.
    let threw = false;
    let rejectedResult = null;
    try {
      const res = await client.callTool({
        name: "lead_preflight",
        arguments: {
          registryPath: "/attacker/registry.json",
          runDir: "/attacker/runs",
          registry: "/attacker2.json",
          runDirOverride: "/attacker3/runs",
        },
      });
      // Strict input validation rejects extra keys as an isError result
      // (MCP -32602 unrecognized_keys) — a result, not a thrown error.
      if (res && res.isError) rejectedResult = res;
    } catch {
      // Or a transport/protocol error, depending on SDK plumbing.
      threw = true;
    }
    // Either way the startup paths must hold: if the service ran at all, it saw
    // the startup values, never the attacker values.
    if (captured !== null) {
      assert.equal(captured.registryPath, "/startup/registry.json", "startup registryPath held");
      assert.equal(captured.runDir, "/startup/runs", "startup runDir held");
    } else {
      // Service never called — strict validation rejected the override attempt.
      // TD-168（修弱不删）：原 `threw || true` 恒真；真实不变量 = 拒绝事实本身：
      // callTool 要么抛错、要么回 isError 结果（实测 SDK 走后者：
      // MCP -32602 unrecognized_keys），二者必居其一，且 service 未跑。
      assert.ok(threw === true || rejectedResult !== null,
        "extra-arg call was rejected before service ran");
    }
  } finally {
    await client.close();
    await server.close();
  }
});

// =====================================================================
// M9-1-05: service throw → spec MCP error, no sentinel stack/secret leak.
// =====================================================================

test("M9-1-05: service throw settles workers=unknown (never observed-empty), leaks no sentinel stack or secret", async () => {
  // Use a desensitization-safe sentinel (matches the repo's ALLOW list) so the
  // secret-scan gate does not flag the fixture itself. The full message-leak
  // containment is covered by M9-1-C1 below.
  const SECRET_FIXTURE = "test-secret-sentinel-m91-05";
  const fakeService = async () => {
    const err = new Error("registry read failed");
    err.token = SECRET_FIXTURE;
    throw err;
  };

  const server = createWaoMcpServer({
    registryPath: "/startup/registry.json",
    runDir: "/startup/runs",
    getRegistryInventoryFn: fakeService,
  });
  const client = await buildInMemoryClient(server);
  try {
    // 决定 0129：registry_list 并入 preflight 后，服务抛错不再折叠成 isError——
    // workers 节如实 unknown（绝不伪造空清单），其余节照常独立结算；泄漏边界不变。
    const res = await client.callTool({ name: "lead_preflight", arguments: {} });
    assert.notEqual(res.isError, true, "sections settle independently, not a hard error");
    const sc = res.structuredContent ?? JSON.parse(res.content.find((b) => b.type === "text").text);
    assert.equal(sc.workers, null, "workers stays unknown (null), never faked empty");
    assert.equal(sc.checkStatus.workers, "unknown", "checkStatus.workers reports unknown");
    const dumped = JSON.stringify(res);
    assert.ok(!dumped.includes(SECRET_FIXTURE), "secret must not leak into result");
    const text = res.content?.map((b) => b.text ?? "").join(" ") ?? "";
    assert.ok(!/at .*\(.+:\d+:\d+\)/.test(text), "no stack frame leaked into content text");
  } finally {
    await client.close();
    await server.close();
  }
});

// =====================================================================
// M9-1-06: real stdio subprocess — initialize/listTools/callTool end-to-end.
// =====================================================================

test("M9-1-06: real stdio subprocess completes initialize/listTools/callTool", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m91-06-"));
  let client;
  try {
    const registryPath = makeRegistry(dir, {
      coder_low: { backend: "claude-code", cwd: dir, model: { id: "glm-5-turbo" } },
      researcher: { backend: "claude-code", cwd: dir, model: { id: "opus" } },
    });
    const runDir = makeSummary(dir, { coder_low: { status: "certified" } });

    const { Client } = await import("@modelcontextprotocol/sdk/client");
    client = new Client({ name: "wao-m91-06-client", version: "0.0.1" }, { capabilities: {} });
    const transport = await buildStdioSubprocessTransport({ registryPath, runDir });
    await client.connect(transport);

    const serverInfo = client.getServerVersion();
    assert.equal(serverInfo.name, "wao-mcp", "real subprocess server identity");

    const tools = await client.listTools();
    const toolNames = tools.tools.map((t) => t.name);
    assert.ok(toolNames.includes("lead_preflight"), "real subprocess lists lead_preflight");

    const res = await client.callTool({ name: "lead_preflight", arguments: {} });
    const textBlock = res.content.find((b) => b.type === "text");
    assert.ok(textBlock, "real subprocess returned text content");
    const parsed = JSON.parse(textBlock.text);
    assert.ok(Array.isArray(parsed.workers), "real subprocess returned workers array");
    assert.equal(parsed.workers.length, 2, "two workers from real subprocess");
  } finally {
    if (client) await client.close();
    cleanupDir(dir);
  }
});

// =====================================================================
// M9-1-07: real stdio result is semantically equal to direct service call.
// =====================================================================

test("M9-1-07: real stdio result matches direct getRegistryInventory() semantics", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m91-07-"));
  let client;
  try {
    const registryPath = makeRegistry(dir, {
      coder_low: { backend: "claude-code", cwd: dir, model: { id: "glm-5-turbo" } },
      tester: { backend: "codex", cwd: dir, args: [] },
    });
    const runDir = makeSummary(dir, {
      coder_low: { status: "certified" },
      tester: { status: "conditional" },
    });

    // Direct service call (the source of truth for parity).
    const { getRegistryInventory } = await import("../../src/application/registryInventory.js");
    const direct = await getRegistryInventory({ registryPath, runDir });

    const { Client } = await import("@modelcontextprotocol/sdk/client");
    client = new Client({ name: "wao-m91-07-client", version: "0.0.1" }, { capabilities: {} });
    const transport = await buildStdioSubprocessTransport({ registryPath, runDir });
    await client.connect(transport);

    const res = await client.callTool({ name: "lead_preflight", arguments: {} });
    const textBlock = res.content.find((b) => b.type === "text");
    const parsed = JSON.parse(textBlock.text);

    // 决定 0129：preflight workers 条目逐字段透传同一服务的输出（同形）。
    // 208 批：预检省略规范未探测的 providerReadiness（三个状态都是 unknown/
    // unknown/not_checked）——顶层 credentialAvailability 与一条 observation
    // 承载同一事实；其余字段仍逐字段透传。
    const expected = direct.map(({ providerReadiness, ...rest }) => {
      assert.deepEqual(providerReadiness, {
        configurationStatus: "configured",
        authenticationStatus: "unknown",
        entitlementStatus: "unknown",
        liveCheckStatus: "not_checked",
        credentialAvailability: rest.credentialAvailability,
      }, "前提：直接服务输出的是规范未探测形状");
      // 瘦身（默认值不写）：预检对 null/空表/"." 的默认值键做同一
      // 省略——直接服务输出按同一规则投影后与 wire 逐字段相等（CLI json 形状不动）。
      const slimmed = { ...rest };
      if (slimmed.certificationReasonCode == null) delete slimmed.certificationReasonCode;
      if (slimmed.sessionReuse == null) delete slimmed.sessionReuse;
      if (slimmed.dispatchHold == null) delete slimmed.dispatchHold;
      if (Array.isArray(slimmed.missingCredentialEnvNames) && slimmed.missingCredentialEnvNames.length === 0) delete slimmed.missingCredentialEnvNames;
      if (slimmed.cwd === ".") delete slimmed.cwd;
      return slimmed;
    });
    assert.deepEqual(
      parsed.workers,
      expected,
      "MCP workers array equals direct getRegistryInventory() output minus the canonical no-probe providerReadiness and default-valued keys (第 307 批瘦身)",
    );
  } finally {
    if (client) await client.close();
    cleanupDir(dir);
  }
});

// =====================================================================
// M9-1-08: real stdio call leaves no transcript/run files in runDir.
// =====================================================================

test("M9-1-08: real stdio call adds no transcript/run files to runDir", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m91-08-"));
  let client;
  try {
    const registryPath = makeRegistry(dir, {
      coder_low: { backend: "claude-code", cwd: dir, model: { id: "glm-5-turbo" } },
    });
    const runDir = makeSummary(dir, { coder_low: { status: "certified" } });

    const before = new Set(readdirSync(runDir));
    const fixtureBefore = JSON.parse(readFileSyncCompat(registryPath));

    const { Client } = await import("@modelcontextprotocol/sdk/client");
    client = new Client({ name: "wao-m91-08-client", version: "0.0.1" }, { capabilities: {} });
    const transport = await buildStdioSubprocessTransport({ registryPath, runDir });
    await client.connect(transport);
    await client.callTool({ name: "lead_preflight", arguments: {} });
    await client.close();
    client = null;

    const after = new Set(readdirSync(runDir));
    const added = [...after].filter((f) => !before.has(f));
    assert.deepEqual(added, [], "no files added to runDir after MCP call");

    const fixtureAfter = JSON.parse(readFileSyncCompat(registryPath));
    assert.deepEqual(fixtureAfter, fixtureBefore, "registry fixture unchanged");
  } finally {
    if (client) await client.close();
    cleanupDir(dir);
  }
});

// =====================================================================
// M9-1-09: subprocess stdout is protocol-pure (no banner/log/help text).
// =====================================================================

test("M9-1-09: subprocess stdout is protocol-pure, no banner/log/help text", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m91-09-"));
  let child;
  try {
    const registryPath = makeRegistry(dir, {
      coder_low: { backend: "claude-code", cwd: dir, model: { id: "glm-5-turbo" } },
    });
    const runDir = makeSummary(dir, { coder_low: { status: "certified" } });

    // Spawn the entrypoint raw and drive a minimal JSON-RPC handshake over stdin.
    // Collect every byte the process writes to stdout and stderr.
    child = spawn(
      process.execPath,
      [SHIM, STDIO_ENTRY, "--registry", registryPath, "--run-dir", runDir],
      { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, WAO_SKIP_VERSION_GUARD: "1" } },
    );
    const stdoutChunks = [];
    const stderrChunks = [];
    child.stdout.on("data", (b) => stdoutChunks.push(b));
    child.stderr.on("data", (b) => stderrChunks.push(b));

    const id = (n) => n;
    function send(obj) {
      child.stdin.write(JSON.stringify(obj) + "\n");
    }

    const initialized = new Promise((resolve) => {
      let buf = "";
      child.stdout.on("data", function onData(b) {
        buf += b.toString("utf8");
        const lines = buf.split("\n");
        buf = lines.pop();
        if (lines.length >= 1) {
          for (const line of lines) {
            if (!line.trim()) continue;
            try {
              const msg = JSON.parse(line);
              if (msg.id === id(1) && msg.result?.serverInfo) {
                child.stdout.off("data", onData);
                resolve(msg);
                return;
              }
            } catch { /* will fail in the assert below */ }
          }
        }
      });
    });

    // initialize
    send({
      jsonrpc: "2.0",
      id: id(1),
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "wao-m91-09-raw", version: "0.0.1" },
      },
    });
    const initResp = await Promise.race([
      initialized,
      new Promise((_, reject) => setTimeout(() => reject(new Error("initialize timeout")), 5000)),
    ]);
    assert.ok(initResp.result?.serverInfo?.name === "wao-mcp", "raw handshake got server identity");

    // initialized notification (no id)
    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    // tools/list
    send({ jsonrpc: "2.0", id: id(2), method: "tools/list" });
    // tools/call
    send({ jsonrpc: "2.0", id: id(3), method: "tools/call", params: { name: "lead_preflight", arguments: {} } });

    // Give the server time to respond, then close stdin to end the process.
    await new Promise((r) => setTimeout(r, 800));
    child.stdin.end();
    await new Promise((r) => {
      child.on("exit", () => r());
      setTimeout(() => { try { child.kill("SIGKILL"); } catch {} r(); }, 3000);
    });

    const stdoutRaw = Buffer.concat(stdoutChunks).toString("utf8");
    // The core assertion: every non-empty stdout line must be valid JSON-RPC.
    // A banner like "[wao-mcp] ready..." on stdout would fail JSON.parse or lack
    // the jsonrpc field, proving stdout was polluted.
    const lines = stdoutRaw.split("\n").filter((l) => l.trim().length > 0);
    assert.ok(lines.length >= 2, `stdout produced >=2 frames (got ${lines.length})`);
    for (const line of lines) {
      let msg;
      try {
        msg = JSON.parse(line);
      } catch (e) {
        assert.fail(`stdout line is not valid JSON (protocol pollution): ${line.slice(0, 120)}`);
      }
      assert.ok(
        msg.jsonrpc === "2.0",
        `stdout frame is JSON-RPC 2.0 (not banner/log): ${line.slice(0, 120)}`,
      );
    }

    // Diagnostic banner is allowed — but only on stderr, never stdout.
    const stderrRaw = Buffer.concat(stderrChunks).toString("utf8");
    assert.ok(/\[wao-mcp\]/.test(stderrRaw), "startup banner present on stderr (not stdout)");
  } finally {
    if (child) { try { child.kill("SIGKILL"); } catch {} }
    cleanupDir(dir);
  }
});

// =====================================================================
// M9-1-10: import boundary — only src/mcp/** may import MCP SDK/Zod.
// =====================================================================

test("M9-1-10: only src/mcp/** imports MCP SDK/Zod; application/core zero hits", async () => {
  const { readdir, readFile, stat } = await import("node:fs/promises");
  const { join, relative } = await import("node:path");

  // Recursively collect .js files under src/, recording any that import the
  // MCP SDK or zod. Pure JS scan — no shell, no rg quoting fragility.
  async function walkJs(dir) {
    const entries = await readdir(dir, { withFileTypes: true });
    const files = [];
    for (const e of entries) {
      const full = join(dir, e.name);
      if (e.isDirectory()) {
        files.push(...(await walkJs(full)));
      } else if (e.isFile() && e.name.endsWith(".js")) {
        files.push(full);
      }
    }
    return files;
  }

  const allJs = await walkJs(join(REPO_ROOT, "src"));
  const violations = [];
  const mcpHits = [];
  const importPattern = /(?:from\s+['"](@modelcontextprotocol[^'"]*|zod[^'"]*)['"])|(?:require\(\s*['"](@modelcontextprotocol[^'"]*|zod[^'"]*)['"]\s*\))/;

  for (const file of allJs) {
    const rel = relative(join(REPO_ROOT, "src"), file).replace(/\\/g, "/");
    const isMcp = rel.startsWith("mcp/");
    const content = await readFile(file, "utf8");
    const lines = content.split("\n");
    for (const line of lines) {
      if (importPattern.test(line)) {
        if (isMcp) {
          mcpHits.push(rel);
        } else {
          violations.push(`${rel}: ${line.trim()}`);
        }
      }
    }
  }

  assert.deepEqual(
    violations,
    [],
    "no MCP SDK / zod imports outside src/mcp/** (boundary clean)",
  );
  assert.ok(mcpHits.length > 0, "src/mcp/** imports the MCP SDK (positive confirmation)");
});

// =====================================================================
// M9-1-11: CLI registry list --format json contract unchanged (parity base).
// =====================================================================

test("M9-1-11: CLI registry list --format json contract unchanged", () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m91-11-"));
  try {
    const registryPath = makeRegistry(dir, {
      coder_low: { backend: "claude-code", cwd: dir, model: { id: "glm-5-turbo" } },
    });
    const out = execSync(
      `node src/cli.js registry list --registry ${registryPath} --run-dir ${join(dir, "runs-none")} --format json`,
      { cwd: REPO_ROOT, encoding: "utf8", env: { ...process.env, WAO_SKIP_VERSION_GUARD: "1" } },
    );
    // CLI emits a bare array (M9-0 contract), NOT wrapped in {agents:[...]}.
    const parsed = JSON.parse(out);
    assert.ok(Array.isArray(parsed), "CLI --format json still emits a bare array");
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0].id, "coder_low");
    // Field shape unchanged.
    for (const key of ["id", "backend", "model", "certification", "cwd"]) {
      assert.ok(key in parsed[0], `CLI array element has ${key}`);
    }
  } finally {
    cleanupDir(dir);
  }
});

// =====================================================================
// M9-1-12: Windows path with spaces — stdio entrypoint reads explicit paths.
// =====================================================================

test("M9-1-12: Windows path with spaces — stdio entrypoint reads explicit registry/runDir", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao m91 12 spaced dir-"));
  let client;
  try {
    const registryPath = makeRegistry(dir, {
      coder_low: { backend: "claude-code", cwd: dir, model: { id: "glm-5-turbo" } },
    });
    const runDir = makeSummary(dir, { coder_low: { status: "certified" } });
    // The path contains literal spaces; argv must be passed as discrete args (no shell join).
    assert.ok(dir.includes(" "), "fixture path contains spaces");

    const { Client } = await import("@modelcontextprotocol/sdk/client");
    client = new Client({ name: "wao-m91-12-client", version: "0.0.1" }, { capabilities: {} });
    const transport = await buildStdioSubprocessTransport({ registryPath, runDir });
    await client.connect(transport);

    const res = await client.callTool({ name: "lead_preflight", arguments: {} });
    const textBlock = res.content.find((b) => b.type === "text");
    const parsed = JSON.parse(textBlock.text);
    assert.equal(parsed.workers.length, 1, "spaced-path registry read successfully");
    assert.equal(parsed.workers[0].id, "coder_low");
    assert.equal(parsed.workers[0].certification, "certified");
  } finally {
    if (client) await client.close();
    cleanupDir(dir);
  }
});

// =====================================================================
// M9-1 audit closeout (C1–C6)
//
// These tests close the four contract gaps found in CTO audit of 92264dc:
//   C1 error-message leak (secret + absolute path in err.message)
//   C2 input validation actually rejects extra arguments (service call count 0)
//   C3 unknown tool produces a protocol error, not a success result
//   C4 real stdio stderr contains no registryPath/runDir/secret/raw message
//   C5 tool declares read-only annotations
//   C6 tool declares output schema; structuredContent matches it
// =====================================================================

// ---------------------------------------------------------------------
// C1: err.message containing secret + absolute path must not leak.
// ---------------------------------------------------------------------

test("M9-1-C1: service error with secret and absolute path leaks nothing into the settled payload", async () => {
  // Sentinels placed in the MESSAGE (not just a property) — this is the real
  // leak vector CTO reproduced. Use desensitization-safe words for the fixture.
  const SECRET_IN_MSG = "test-secret-value-in-message-c1";
  const ABS_PATH_IN_MSG = "C:\\Users\\leak\\real\\config\\agents.json";
  const fakeService = async () => {
    throw new Error(`failed to read ${ABS_PATH_IN_MSG} with key ${SECRET_IN_MSG}`);
  };

  const server = createWaoMcpServer({
    registryPath: "/startup/registry.json",
    runDir: "/startup/runs",
    getRegistryInventoryFn: fakeService,
  });
  const client = await buildInMemoryClient(server);
  try {
    // 决定 0129：经 preflight，workers 节如实 unknown（不是 isError）；原始
    // message 绝不进任何节——泄漏边界不变。
    const res = await client.callTool({ name: "lead_preflight", arguments: {} });
    assert.notEqual(res.isError, true, "settles as unknown, not a hard error");
    const sc = res.structuredContent ?? {};
    assert.equal(sc.workers, null, "workers unknown");
    assert.equal(sc.checkStatus?.workers, "unknown", "checkStatus.workers unknown");
    const dumped = JSON.stringify(res);
    assert.ok(!dumped.includes(SECRET_IN_MSG), "secret from message must not appear in result");
    assert.ok(!dumped.includes(ABS_PATH_IN_MSG), "absolute path from message must not appear");
    assert.ok(!dumped.includes("C:\\\\Users"), "no absolute-path fragment leaks");
    // The raw service message never rides the wire (sections carry facts only).
    const text = res.content?.map((b) => b.text ?? "").join(" ") ?? "";
    assert.ok(!/failed to read/.test(text), "raw service message never echoed");
    assert.ok(!/at .*\(.+:\d+:\d+\)/.test(text), "no stack frame leaked");
  } finally {
    await client.close();
    await server.close();
  }
});

// ---------------------------------------------------------------------
// C2: extra arguments must be rejected; service must NOT be called.
// ---------------------------------------------------------------------

test("M9-1-C2: lead_preflight rejects extra arguments, service call count is 0", async () => {
  let serviceCalls = 0;
  const fakeService = async () => {
    serviceCalls += 1;
    return [];
  };

  const server = createWaoMcpServer({
    registryPath: "/startup/registry.json",
    runDir: "/startup/runs",
    getRegistryInventoryFn: fakeService,
  });
  const client = await buildInMemoryClient(server);
  try {
    let result;
    let threw = false;
    try {
      result = await client.callTool({
        name: "lead_preflight",
        arguments: { registryPath: "/attacker/x", evil: true, runDir: "/attacker/y" },
      });
    } catch {
      // A protocol-level rejection is also acceptable.
      threw = true;
    }
    assert.equal(serviceCalls, 0, "service must NOT be called when input is invalid");
    // Whether thrown or returned as isError, it must not be a successful result.
    if (!threw) {
      assert.equal(result.isError, true, "invalid input yields error, not success");
    }
  } finally {
    await client.close();
    await server.close();
  }
});

// ---------------------------------------------------------------------
// C3: unknown tool must be a protocol error, not a success response.
// ---------------------------------------------------------------------

test("M9-1-C3: unknown tool rejected by SDK protocol layer, not hand-rolled result", async () => {
  const server = createWaoMcpServer({
    registryPath: "/startup/registry.json",
    runDir: "/startup/runs",
    getRegistryInventoryFn: async () => [],
  });
  const client = await buildInMemoryClient(server);
  try {
    let result = null;
    let threw = false;
    let thrownMsg = "";
    try {
      result = await client.callTool({ name: "definitely_not_a_tool", arguments: {} });
    } catch (e) {
      threw = true;
      thrownMsg = (e?.message ?? "") + "";
    }
    // The assertion has two acceptable shapes, both "protocol layer handles it":
    //  (a) SDK raises a JSON-RPC protocol error (throw) — the cleanest form.
    //  (b) SDK returns a tool-error result whose text is generated by the SDK's
    //      protocol layer (carries a -32602 code marker), NOT a hand-rolled
    //      "unknown tool: <name>" string from our own handler.
    if (threw) {
      assert.ok(/-32602|not found|Invalid params/i.test(thrownMsg), "protocol error for unknown tool");
    } else {
      assert.equal(result.isError, true, "unknown tool must be error, not success");
      const text = result.content?.map((b) => b.text ?? "").join(" ") ?? "";
      assert.ok(!text.includes('"workers"'), "must not return workers payload");
      // Must NOT be the old hand-rolled prefix; must carry a protocol code marker.
      assert.ok(!/^unknown tool:/.test(text.trim()), "not a hand-rolled 'unknown tool:' message");
      assert.ok(/-32602|not found/i.test(text), "error text carries SDK protocol-layer code marker");
    }
  } finally {
    await client.close();
    await server.close();
  }
});

// ---------------------------------------------------------------------
// C4: real stdio stderr contains no registryPath/runDir/secret/raw message.
// ---------------------------------------------------------------------

test("M9-1-C4: real stdio stderr is fixed safe text, no paths/secrets/raw messages", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao m91 c4 spaced-"));
  let child;
  try {
    const registryPath = makeRegistry(dir, {
      coder_low: { backend: "claude-code", cwd: dir, model: { id: "glm-5-turbo" } },
    });
    const runDir = makeSummary(dir, { coder_low: { status: "certified" } });
    const SECRET_HINT = "test-secret-stderr-hint-c4";
    process.env.WAO_C4_PROBE = SECRET_HINT;

    // Force a fatal path: point registry at a path that cannot be read after
    // start. Simpler: start normally and capture the ready line, then also
    // run a fatal variant with an unreadable registry to cover the fatal branch.
    child = spawn(
      process.execPath,
      [SHIM, STDIO_ENTRY, "--registry", registryPath, "--run-dir", runDir],
      { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, WAO_SKIP_VERSION_GUARD: "1" } },
    );
    const stderrChunks = [];
    child.stderr.on("data", (b) => stderrChunks.push(b));
    // Give it time to print the ready line, then close stdin to end cleanly.
    await new Promise((r) => setTimeout(r, 600));
    child.stdin.end();
    await new Promise((r) => {
      child.on("exit", () => r());
      setTimeout(() => { try { child.kill("SIGKILL"); } catch {} r(); }, 3000);
    });

    const stderr = Buffer.concat(stderrChunks).toString("utf8");
    // The ready line must not contain the real registry/runDir paths.
    assert.ok(!stderr.includes(registryPath), "stderr must not contain registryPath");
    assert.ok(!stderr.includes(runDir), "stderr must not contain runDir");
    assert.ok(!stderr.includes(dir), "stderr must not contain the temp dir path");
    assert.ok(!stderr.includes(SECRET_HINT), "stderr must not contain env secrets");
    // It must carry the fixed safe banner.
    assert.ok(/\[wao-mcp\]/.test(stderr), "fixed safe banner present");
  } finally {
    delete process.env.WAO_C4_PROBE;
    if (child) { try { child.kill("SIGKILL"); } catch {} }
    cleanupDir(dir);
  }
});

// ---------------------------------------------------------------------
// C5: tool declares read-only annotations.
// ---------------------------------------------------------------------

test("M9-1-C5: lead_preflight (registry_list's survivor) declares readOnly/destructive/idempotent/openWorld hints", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m91-c5-"));
  try {
    const registryPath = makeRegistry(dir, {
      coder_low: { backend: "claude-code", cwd: dir, model: { id: "glm-5-turbo" } },
    });
    const server = createWaoMcpServer({ registryPath, runDir: dir });
    const client = await buildInMemoryClient(server);
    try {
      const tools = await client.listTools();
      const t = tools.tools.find((x) => x.name === "lead_preflight");
      assert.ok(t, "lead_preflight present");
      assert.ok(t.annotations, "tool has annotations");
      assert.equal(t.annotations.readOnlyHint, true, "readOnlyHint:true");
      assert.equal(t.annotations.destructiveHint, false, "destructiveHint:false");
      assert.equal(t.annotations.idempotentHint, true, "idempotentHint:true");
      assert.equal(t.annotations.openWorldHint, false, "openWorldHint:false");
    } finally {
      await client.close();
      await server.close();
    }
  } finally {
    cleanupDir(dir);
  }
});

// ---------------------------------------------------------------------
// C6: tool declares output schema; structuredContent matches it and text JSON.
// ---------------------------------------------------------------------

test("M9-1-C6: output schema declared; structuredContent matches schema and text JSON", async () => {
  const fakeService = async () => [
    { id: "coder_low", backend: "claude-code", model: "glm-5-turbo", reasoningEffort: null, certification: "certified", cwd: "/r", sessionReuse: null, credentialAvailability: "available", missingCredentialEnvNames: [], providerReadiness: { configurationStatus: "configured", authenticationStatus: "unknown", entitlementStatus: "unknown", liveCheckStatus: "not_checked", credentialAvailability: "available" } },
    { id: "tester", backend: "codex", model: "(default)", reasoningEffort: null, certification: null, cwd: "/r", sessionReuse: null, credentialAvailability: "available", missingCredentialEnvNames: [], providerReadiness: { configurationStatus: "configured", authenticationStatus: "unknown", entitlementStatus: "unknown", liveCheckStatus: "not_checked", credentialAvailability: "available" } },
  ];

  const server = createWaoMcpServer({
    registryPath: "/startup/registry.json",
    runDir: "/startup/runs",
    getRegistryInventoryFn: fakeService,
  });
  const client = await buildInMemoryClient(server);
  try {
    const tools = await client.listTools();
    const t = tools.tools.find((x) => x.name === "lead_preflight");
    assert.ok(t.outputSchema, "tool declares an output schema");
    // output schema must allow certification to be null.
    const schemaText = JSON.stringify(t.outputSchema);
    assert.ok(/certification/.test(schemaText), "output schema mentions certification");
    assert.ok(/nullable|null/.test(schemaText), "output schema allows null certification");

    const res = await client.callTool({ name: "lead_preflight", arguments: {} });
    assert.ok(res.structuredContent, "structuredContent present");
    const sc = res.structuredContent;
    assert.ok(Array.isArray(sc.workers), "structuredContent.workers is array");
    const textBlock = res.content.find((b) => b.type === "text");
    const parsed = JSON.parse(textBlock.text);
    // structuredContent and text JSON must be the same payload.
    assert.deepEqual(sc, parsed, "structuredContent equals text JSON payload");
    assert.equal(sc.workers[1].certification, null, "null certification preserved");
  } finally {
    await client.close();
    await server.close();
  }
});

// ===== Utility =====

function readFileSyncCompat(p) {
  return readFileSync(p, "utf8");
}

// =====================================================================
// M12-25 (Outcome 1): registry_list surfaces a PARTIAL inventory.
//
// A readable registry with one malformed/unsupported entry must NOT erase the
// healthy entries. registry_list returns the valid agents PLUS a bounded, safe
// per-entry issue list (closed code set; agentId projected only when canonical;
// issuesTruncated flag). A whole-file invalid-JSON registry stays a hard error
// (isError) — never faked as a partial result. The output schema declares the
// closed issue shape; a bare-array injected service (legacy) is normalized to
// issues:[] so existing fakes keep working.
// =====================================================================

test("M12-25-REG-1: real subprocess preflight workers with valid + malformed → healthy workers + bounded issues", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m1225-reg1-"));
  let client;
  try {
    const registryPath = makeRegistry(dir, {
      good: { backend: "claude-code", cwd: dir, model: { id: "glm-5-turbo" } },
      // Missing backend → invalid_configuration issue; healthy entry preserved.
      broken: { cwd: dir },
    });
    const runDir = makeSummary(dir, { good: { status: "certified" } });

    const { Client } = await import("@modelcontextprotocol/sdk/client");
    client = new Client({ name: "wao-m1225-reg1", version: "0.0.1" }, { capabilities: {} });
    const transport = await buildStdioSubprocessTransport({ registryPath, runDir });
    await client.connect(transport);

    const res = await client.callTool({ name: "lead_preflight", arguments: {} });
    assert.equal(res.isError, undefined, "partial inventory is a normal (non-error) result");
    const textBlock = res.content.find((b) => b.type === "text");
    const parsed = JSON.parse(textBlock.text);
    assert.ok(Array.isArray(parsed.workers), "workers array present");
    assert.equal(parsed.workers.length, 1, "only the healthy entry is returned");
    assert.equal(parsed.workers[0].id, "good");
    assert.ok(Array.isArray(parsed.registryIssues), "registryIssues array present");
    assert.equal(parsed.registryIssues.length, 1, "one bounded issue for the malformed entry");
    assert.deepEqual(Object.keys(parsed.registryIssues[0]).sort(), ["agentId", "code"], "issue shape is exactly {code, agentId}");
    assert.equal(parsed.registryIssues[0].code, "invalid_configuration");
    assert.equal(parsed.registryIssues[0].agentId, "broken", "canonical id projected");
    assert.equal(parsed.registryIssuesTruncated, false);
    assert.equal(parsed.checkStatus.workers, "warning", "partial inventory ⇒ workers warning (complete:false)");
    // structuredContent mirrors the text JSON (schema-validated).
    if (res.structuredContent) {
      assert.deepEqual(res.structuredContent, parsed, "structuredContent equals text JSON");
    }
  } finally {
    if (client) await client.close();
    cleanupDir(dir);
  }
});

test("M12-25-REG-2: whole-file invalid JSON registry → workers unknown (NOT a partial result)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m1225-reg2-"));
  let client;
  try {
    const registryPath = join(dir, "agents.json");
    writeFileSync(registryPath, "{ not valid json at all ]", "utf8");
    const runDir = makeSummary(dir, {});

    const { Client } = await import("@modelcontextprotocol/sdk/client");
    client = new Client({ name: "wao-m1225-reg2", version: "0.0.1" }, { capabilities: {} });
    const transport = await buildStdioSubprocessTransport({ registryPath, runDir });
    await client.connect(transport);

    // 决定 0129：经 preflight，整源不可读不再 isError——workers:null +
    // checkStatus "unknown"（绝不伪造部分结果，也绝不伪造成空清单）。
    const res = await client.callTool({ name: "lead_preflight", arguments: {} });
    const sc = res.structuredContent ?? JSON.parse(res.content.find((b) => b.type === "text").text);
    assert.notEqual(res.isError, true, "sections settle independently");
    assert.equal(sc.workers, null, "unreadable/invalid-JSON registry source ⇒ workers unknown");
    assert.equal(sc.checkStatus.workers, "unknown", "checkStatus.workers reports unknown");
    assert.deepEqual(sc.registryIssues, [], "no partial issues fabricated");
  } finally {
    if (client) await client.close();
    cleanupDir(dir);
  }
});

test("M12-25-REG-3: empty valid registry → agents [], issues [] (distinct from issues present)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m1225-reg3-"));
  let client;
  try {
    const registryPath = makeRegistry(dir, {});
    const runDir = makeSummary(dir, {});

    const { Client } = await import("@modelcontextprotocol/sdk/client");
    client = new Client({ name: "wao-m1225-reg3", version: "0.0.1" }, { capabilities: {} });
    const transport = await buildStdioSubprocessTransport({ registryPath, runDir });
    await client.connect(transport);

    const res = await client.callTool({ name: "lead_preflight", arguments: {} });
    const parsed = JSON.parse(res.content.find((b) => b.type === "text").text);
    assert.deepEqual(parsed.workers, []);
    assert.deepEqual(parsed.registryIssues, []);
    assert.equal(parsed.registryIssuesTruncated, false);
    assert.equal(parsed.checkStatus.workers, "observed", "empty-but-readable is observed (distinct from unknown)");
  } finally {
    if (client) await client.close();
    cleanupDir(dir);
  }
});

test("M12-25-REG-4: lead_preflight outputSchema declares the closed issue code set + registryIssuesTruncated", async () => {
  const server = createWaoMcpServer({ registryPath: "/r.json", runDir: "/runs" });
  const client = await buildInMemoryClient(server);
  try {
    const tools = await client.listTools();
    const t = tools.tools.find((x) => x.name === "lead_preflight");
    assert.ok(t.outputSchema, "output schema declared");
    const schemaText = JSON.stringify(t.outputSchema);
    assert.ok(/registryIssues/.test(schemaText), "output schema declares registryIssues");
    assert.ok(/registryIssuesTruncated/.test(schemaText), "output schema declares registryIssuesTruncated");
    // Closed-set issue codes derived from the SSOT (no dynamic text).
    assert.ok(/invalid_id/.test(schemaText), "invalid_id code in the schema enum");
    assert.ok(/invalid_configuration/.test(schemaText), "invalid_configuration code in the schema enum");
  } finally {
    await client.close();
    await server.close();
  }
});

test("M12-25-REG-5: bare-array injected service (legacy) normalized to registryIssues:[]", async () => {
  // Backward compatibility: an injected service that returns the legacy bare
  // array shape must still work — the handler normalizes it to {agents, issues:[]}.
  const fakeService = async () => [
    { id: "coder_low", backend: "claude-code", model: "glm-5-turbo", reasoningEffort: null, certification: null, cwd: "/r", sessionReuse: null, credentialAvailability: "available", missingCredentialEnvNames: [], providerReadiness: { configurationStatus: "configured", authenticationStatus: "unknown", entitlementStatus: "unknown", liveCheckStatus: "not_checked", credentialAvailability: "available" } },
  ];
  const server = createWaoMcpServer({
    registryPath: "/r.json", runDir: "/runs", getRegistryInventoryFn: fakeService,
  });
  const client = await buildInMemoryClient(server);
  try {
    const res = await client.callTool({ name: "lead_preflight", arguments: {} });
    const parsed = JSON.parse(res.content.find((b) => b.type === "text").text);
    assert.equal(parsed.workers.length, 1);
    assert.deepEqual(parsed.registryIssues, [], "legacy bare-array service → no issues");
    assert.equal(parsed.registryIssuesTruncated, false);
  } finally {
    await client.close();
    await server.close();
  }
});

test("M12-25-REG-6: partial injected service {agents, issues} threads both through, parsed schema", async () => {
  const fakeService = async () => ({
    agents: [
      { id: "good", backend: "claude-code", model: "glm-5-turbo", reasoningEffort: null, certification: null, cwd: "/r", sessionReuse: null, credentialAvailability: "available", missingCredentialEnvNames: [], providerReadiness: { configurationStatus: "configured", authenticationStatus: "unknown", entitlementStatus: "unknown", liveCheckStatus: "not_checked", credentialAvailability: "available" } },
    ],
    issues: [{ code: "invalid_configuration", agentId: "broken", rawError: "SECRET_LEAK", path: "/etc/agents.json" }],
    issuesTruncated: false,
  });
  const server = createWaoMcpServer({
    registryPath: "/r.json", runDir: "/runs", getRegistryInventoryFn: fakeService,
  });
  const client = await buildInMemoryClient(server);
  try {
    const res = await client.callTool({ name: "lead_preflight", arguments: {} });
    assert.ok(res.structuredContent, "schema-validated structuredContent present");
    assert.equal(res.structuredContent.workers.length, 1);
    assert.equal(res.structuredContent.registryIssues.length, 1);
    assert.equal(res.structuredContent.registryIssues[0].agentId, "broken");
    assert.equal(res.structuredContent.registryIssuesTruncated, false);
    // A malicious injected issue carrying extra fields must be stripped by the
    // strict schema parse — never echoed back to the model.
    const parsed = JSON.parse(res.content.find((b) => b.type === "text").text);
    assert.deepEqual(Object.keys(parsed.registryIssues[0]).sort(), ["agentId", "code"]);
    const dumped = JSON.stringify(parsed);
    assert.ok(!dumped.includes("SECRET_LEAK"), "malicious injected issue field stripped");
    assert.ok(!dumped.includes("/etc/agents.json"), "malicious injected path stripped");
  } finally {
    await client.close();
    await server.close();
  }
});

// M12-25-REG-7: a malicious injected service returns >REGISTRY_ISSUES_CAP issues
// WITH issuesTruncated:false plus leak bait. The MCP boundary must return a
// bounded partial result (NOT a whole-registry error): the valid agent is still
// present, issues are capped, issuesTruncated becomes true, and no injected
// field/code/id leaks. Proves the shared SSOT projector bounds at the MCP edge.
test("M12-25-REG-7: injected >cap issues + issuesTruncated:false → bounded partial (valid worker kept, cap + truncate, no leak)", async () => {
  const over = REGISTRY_ISSUES_CAP + 4;
  const fakeService = async () => ({
    agents: [
      { id: "good", backend: "claude-code", model: "glm-5-turbo", reasoningEffort: null, certification: null, cwd: "/r", sessionReuse: null, credentialAvailability: "available", missingCredentialEnvNames: [], providerReadiness: { configurationStatus: "configured", authenticationStatus: "unknown", entitlementStatus: "unknown", liveCheckStatus: "not_checked", credentialAvailability: "available" } },
    ],
    issues: Array.from({ length: over }, (_, i) => ({
      code: i % 2 === 0 ? "invalid_configuration" : "EVIL_CODE",
      agentId: i % 3 === 0 ? "coder_low" : "NOT CANONICAL!!",
      rawError: `leak-${i}`,
      path: `/secret/${i}`,
    })),
    issuesTruncated: false,
  });
  const server = createWaoMcpServer({
    registryPath: "/r.json", runDir: "/runs", getRegistryInventoryFn: fakeService,
  });
  const client = await buildInMemoryClient(server);
  try {
    const res = await client.callTool({ name: "lead_preflight", arguments: {} });
    // Bounded partial result — NOT a generic whole-registry error.
    assert.equal(res.isError, undefined, "bounded partial result, not a whole-registry error");
    assert.ok(res.structuredContent, "schema-validated structuredContent present");
    assert.equal(res.structuredContent.workers.length, 1, "valid worker preserved (not erased)");
    assert.equal(res.structuredContent.workers[0].id, "good");
    assert.equal(res.structuredContent.registryIssues.length, REGISTRY_ISSUES_CAP, "capped at REGISTRY_ISSUES_CAP");
    assert.equal(res.structuredContent.registryIssuesTruncated, true, "over-cap input reports truncation despite source false");
    for (const issue of res.structuredContent.registryIssues) {
      assert.ok(REGISTRY_ISSUE_CODES.includes(issue.code), `closed-set code only: ${issue.code}`);
      assert.ok(issue.agentId === null || isValidCanonicalAgentId(issue.agentId), "canonical agentId or null");
      assert.deepEqual(Object.keys(issue).sort(), ["agentId", "code"], "no injected field survives the schema");
    }
    const dumped = JSON.stringify(res);
    assert.ok(!dumped.includes("EVIL_CODE"), "out-of-set code never leaks");
    assert.ok(!dumped.includes("rawError"), "injected field name never leaks");
    assert.ok(!dumped.includes("leak-"), "raw error text never leaks");
    assert.ok(!dumped.includes("/secret/"), "injected path never leaks");
  } finally {
    await client.close();
    await server.close();
  }
});

// M12-25B finding 2: registry_list must FAIL CLOSED on a malformed/null injected
// inventory result — return the fixed MCP error (isError), NEVER an
// observed-empty success payload (agents:[]). A null/malformed result means
// "could not read", which must stay distinct from a genuinely empty-but-readable
// registry (REG-3 observes agents:[] legitimately). Current code does
// `invResult?.agents ?? []`, so most malformed shapes collapse to [] and parse
// into an empty SUCCESS — i.e. it FAILS OPEN. This RED reproduces that and guards
// the fail-closed fix. (The legacy bare-array and valid {agents} shapes remain
// accepted — see REG-5/REG-6.)
test("M12-25-REG-8: null/malformed injected inventory → workers unknown (fail-closed, never observed-empty)", async () => {
  for (const bad of [null, undefined, { noAgentsKey: true }, 42, "a-string"]) {
    const fakeService = async () => bad;
    const server = createWaoMcpServer({
      registryPath: "/r.json", runDir: "/runs", getRegistryInventoryFn: fakeService,
    });
    const client = await buildInMemoryClient(server);
    try {
      // 决定 0129：经 preflight，"读不了"不再是 isError——workers:null + unknown
      //（fail-closed 的诚实形态：绝不把读失败伪装成空清单成功）。
      const res = await client.callTool({ name: "lead_preflight", arguments: {} });
      const sc = res.structuredContent ?? JSON.parse(res.content.find((b) => b.type === "text").text);
      assert.equal(sc.workers, null,
        `malformed injected inventory (${JSON.stringify(bad)}) must settle unknown, never observed-empty`);
      assert.equal(sc.checkStatus.workers, "unknown",
        "checkStatus.workers reports unknown (no fabricated observed-empty registry)");
    } finally {
      await client.close();
      await server.close();
    }
  }
});

// =====================================================================
// R7-C (C-4): run_dispatch collapses DispatchCwdNotFoundError to its OWN
// closed-set text (not the opaque generic dispatch failure).
// =====================================================================
// The R7-AB layer-1 cwd existence refusal is the exact configuration mistake
// that commit targets, and MCP is the Lead's primary dispatch surface — the
// generic "run_dispatch failed" carried zero actionable signal for it. Same
// closed-set discipline as CredentialMissing / ReadOnlyDeliveryConflict /
// ReuseBusy / invalid_verification_path: the literal reason code
// dispatch_cwd_not_found lets a Lead recognize the category, the guidance is
// fixed, and the resolved absolute path (which the typed error's message
// carries for CLI/local stderr) NEVER reaches the MCP wire.
test("R7-C-4: run_dispatch + DispatchCwdNotFoundError → closed-set dispatch_cwd_not_found text, no path leak", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-r7c4-"));
  try {
    // run_dispatch proves the workspace binding before calling the dispatcher —
    // a minimal git repo satisfies it (same harness shape as mcpRunDispatch).
    execSync("git init", { cwd: dir, stdio: "pipe" });
    execSync("git config user.email test@test.com", { cwd: dir, stdio: "pipe" });
    execSync("git config user.name Test", { cwd: dir, stdio: "pipe" });
    writeFileSync(join(dir, "README.md"), "# test\n", "utf8");
    execSync("git add README.md", { cwd: dir, stdio: "pipe" });
    execSync("git commit -m init", { cwd: dir, stdio: "pipe" });

    const LEAK_PATH = "D:\\definitely\\no\\such\\cwd";
    let dispatchCalls = 0;
    const fakeDispatcher = async () => {
      dispatchCalls += 1;
      // The SSOT typed error carries the resolved path in its message (for
      // CLI/local stderr). Recognized here by error.name — exactly the
      // mechanism the catch branch keys on.
      const err = new Error(
        `dispatch working directory does not exist: ${LEAK_PATH} (from the agent registry entry cwd)`,
      );
      err.name = "DispatchCwdNotFoundError";
      err.reasonCode = "dispatch_cwd_not_found";
      throw err;
    };

    const server = createWaoMcpServer({
      registryPath: "/server/registry.json",
      runDir: "/server/runs",
      workspaceRoot: dir,
      dispatchRunFn: fakeDispatcher,
    });
    const client = await buildInMemoryClient(server);
    try {
      const res = await client.callTool({ name: "run_dispatch", arguments: { agentId: "coder_low", prompt: "x", expectedWorkspaceRoot: dir } });
      assert.equal(dispatchCalls, 1, "dispatcher reached (workspace bound), then refused typed");
      assert.equal(res.isError, true, "error flagged");
      const text = res.content?.map((b) => b.text ?? "").join(" ") ?? "";
      assert.match(text, /dispatch_cwd_not_found/, "closed-set reason code surfaced");
      assert.match(text, /does not exist/, "the fact is stated");
      assert.match(text, /registry entry cwd/, "fix guidance names the registry lever");
      assert.doesNotMatch(text, /run_dispatch failed/, "NOT the opaque generic dispatch text");
      const dumped = JSON.stringify(res);
      assert.ok(!dumped.includes(LEAK_PATH), "the resolved path never reaches the MCP wire");
      assert.ok(!dumped.includes(LEAK_PATH.replace(/\\/g, "\\\\")), "no escaped-path variant either");
    } finally {
      await client.close();
      await server.close();
    }
  } finally {
    cleanupDir(dir);
  }
});

// =====================================================================
// R10-A (Owner 2026-08-17): run_dispatch additive `model` param — the MCP
// counterpart of the CLI --model flag (single dispatch, never persisted,
// replaces only the registry model's id). Pins: the additive wire shape
// (tool count/names and every prior property unchanged), the passthrough to
// the dispatcher, the SSOT shape rejection, the reuse-conflict collapse
// text, and the fact that model never leaks into the OUTPUT shape.
// =====================================================================

test("R10-A-MCP-1: run_dispatch input gains the additive `model` member; tool count/names and prior properties unchanged", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-r10a-mcp1-"));
  try {
    const registryPath = makeRegistry(dir, { coder_low: { backend: "claude-code", cwd: dir } });
    const server = createWaoMcpServer({ registryPath, runDir: dir });
    const client = await buildInMemoryClient(server);
    try {
      const tools = (await client.listTools()).tools;
      // The frozen 22-tool surface is byte-stable on names/order (the m12-10
      // SSOT); re-assert from the toolSurface SSOT that adding a property
      // changed NEITHER the count NOR the set.
      const { TOOLS } = await import("../../src/mcp/toolSurface.js");
      assert.deepEqual(tools.map((t) => t.name), TOOLS, "names/order still exactly the frozen 17-tool SSOT (0129)");
      const rd = tools.find((t) => t.name === "run_dispatch");
      const props = rd.inputSchema.properties ?? {};
      // The canonical property list = the prior closed set PLUS model (pure
      // addition — every previously documented member must still be here).
      // TD-168: 键集合改读共享 SSOT（原手抄数组逐键相同，断言语义不变）。
      assert.deepEqual(
        Object.keys(props).sort(),
        RUN_DISPATCH_INPUT_KEYS,
        "run_dispatch input: the 10 prior members + model + reasoning (additive only)",
      );
      assert.equal(rd.inputSchema.additionalProperties, false, "input stays strict");
      assert.equal((rd.inputSchema.required ?? []).includes("model"), false, "model is optional");
      const model = props.model;
      assert.equal(model.type, "string");
      assert.equal(model.minLength, 1, "SSOT min bound serializes");
      assert.equal(model.maxLength, 128, "SSOT MODEL_OVERRIDE_MAX serializes");
      assert.match(model.pattern, /\(\?!--\)/, "the SSOT no-flag-prefix pattern serializes onto the wire");
      // 决定 0129：contract_check 工具已删——就地预检忽略 model（不再有共享
      // schema 的第二载体；model 仍是 run_dispatch 独占输入）。
    } finally {
      await client.close();
      await server.close();
    }
  } finally {
    cleanupDir(dir);
  }
});

test("R10-A-MCP-2: `model` threads to the dispatcher as modelOverride; absent model → no modelOverride key", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-r10a-mcp2-"));
  try {
    makeGitRepo(dir);
    const registryPath = makeRegistry(dir, { coder_low: { backend: "claude-code", cwd: dir } });
    const captured = [];
    const fakeDispatcher = async (input) => {
      captured.push(input);
      return {
        accepted: true, runId: "run_r10a_mcp2", agentId: "coder_low", state: "pending",
        transcriptPath: "/x.jsonl", providerSessionRouting: "not_used",
      };
    };
    const server = createWaoMcpServer({
      registryPath, runDir: "/server/runs", workspaceRoot: dir, dispatchRunFn: fakeDispatcher,
    });
    const client = await buildInMemoryClient(server);
    try {
      const res = await client.callTool({
        name: "run_dispatch",
        arguments: { agentId: "coder_low", prompt: "do it", model: "gpt-5.6-sol-xhigh", expectedWorkspaceRoot: dir },
      });
      assert.equal(res.isError, undefined, "accepted dispatch");
      assert.equal(captured.length, 1);
      assert.equal(captured[0].modelOverride, "gpt-5.6-sol-xhigh", "wire model → service modelOverride");
      // The effective model never reaches the MCP OUTPUT (the handler selects
      // its exact keys) — the output stays the frozen closed shape.
      const out = res.structuredContent ?? {};
      assert.deepEqual(
        Object.keys(out).sort(),
        ["accepted", "agentId", "continuable", "label", "laneRules", "nextStep", "providerSessionRouting", "runId", "state", "workspaceProof"],
        "model is input-only on the wire (nextStep is decision 0095's additive field)",
      );
      // Absent model = byte-compatible dispatcher input (no key at all).
      await client.callTool({ name: "run_dispatch", arguments: { agentId: "coder_low", prompt: "again", expectedWorkspaceRoot: dir } });
      assert.equal(captured.length, 2);
      assert.equal("modelOverride" in captured[1], false, "ordinary dispatch threads no modelOverride");
    } finally {
      await client.close();
      await server.close();
    }
  } finally {
    cleanupDir(dir);
  }
});

test("R10-A-MCP-3: bad `model` values are rejected at the wire (SSOT shape); dispatcher never called", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-r10a-mcp3-"));
  try {
    makeGitRepo(dir);
    const registryPath = makeRegistry(dir, { coder_low: { backend: "claude-code", cwd: dir } });
    let callCount = 0;
    const fakeDispatcher = async () => {
      callCount += 1;
      return {
        accepted: true, runId: "run_r10a_mcp3", agentId: "coder_low", state: "pending",
        transcriptPath: "/x.jsonl", providerSessionRouting: "not_used",
      };
    };
    const server = createWaoMcpServer({
      registryPath, runDir: "/server/runs", workspaceRoot: dir, dispatchRunFn: fakeDispatcher,
    });
    const client = await buildInMemoryClient(server);
    try {
      for (const bad of ["--next-flag", "has space", "", "x".repeat(129)]) {
        let rejected = false;
        try {
          const res = await client.callTool({
            name: "run_dispatch",
            arguments: { agentId: "coder_low", prompt: "y", model: bad, expectedWorkspaceRoot: dir },
          });
          // If a result came back it must be an explicit error — never success.
          assert.equal(res.isError, true, `wire rejects model=${JSON.stringify(bad)}`);
          rejected = true;
        } catch {
          rejected = true; // protocol-level rejection is a valid rejection
        }
        assert.ok(rejected, `model=${JSON.stringify(bad)} rejected`);
      }
      assert.equal(callCount, 0, "dispatcher never called for a bad model");
    } finally {
      await client.close();
      await server.close();
    }
  } finally {
    cleanupDir(dir);
  }
});

test("R10-A-MCP-4: typed reuse conflict from the service collapses to the fixed model_override_reuse_conflict text", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-r10a-mcp4-"));
  try {
    makeGitRepo(dir);
    const registryPath = makeRegistry(dir, { coder_low: { backend: "claude-code", cwd: dir } });
    const fakeDispatcher = async () => {
      const err = new Error("dispatchRun: modelOverride is mutually exclusive with provider-session reuse (lead_workspace)");
      err.name = "ModelOverrideConflictError";
      err.reasonCode = "model_override_reuse_conflict";
      throw err;
    };
    const server = createWaoMcpServer({
      registryPath, runDir: "/server/runs", workspaceRoot: dir, dispatchRunFn: fakeDispatcher,
    });
    const client = await buildInMemoryClient(server);
    try {
      const res = await client.callTool({
        name: "run_dispatch",
        arguments: { agentId: "coder_low", prompt: "y", model: "glm-5.3", expectedWorkspaceRoot: dir },
      });
      assert.equal(res.isError, true, "error flagged");
      const text = res.content?.map((b) => b.text ?? "").join(" ") ?? "";
      assert.match(text, /model_override_reuse_conflict/, "closed-set reason code surfaced");
      assert.match(text, /must run one model/, "states the semantic why");
      assert.match(text, /Drop model/, "fixed actionable guidance");
      assert.doesNotMatch(text, /run_dispatch failed/, "NOT collapsed to the opaque generic dispatch text");
      assert.doesNotMatch(text, /lead_workspace/, "the internal reuse shape is not leaked");
    } finally {
      await client.close();
      await server.close();
    }
  } finally {
    cleanupDir(dir);
  }
});

// =====================================================================
// R11-1 (Owner 2026-08-17): run_dispatch additive `reasoning` param — the
// MCP counterpart of the CLI --reasoning flag (single dispatch, never
// persisted, replaces only the registry reasoning's `.effort`; composable
// with `model`). Pins: the additive wire shape (closed-set zod enum on the
// wire, prior properties unchanged), the passthrough to the dispatcher, the
// closed-set rejection, the reuse-conflict collapse text, and the fact that
// reasoning never leaks into the OUTPUT shape.
// =====================================================================

test("R11-1-MCP-1: run_dispatch input gains the additive `reasoning` enum member; tool count/names and prior properties unchanged", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-r111-mcp1-"));
  try {
    const registryPath = makeRegistry(dir, { coder_low: { backend: "claude-code", cwd: dir } });
    const server = createWaoMcpServer({ registryPath, runDir: dir });
    const client = await buildInMemoryClient(server);
    try {
      const tools = (await client.listTools()).tools;
      // The frozen 22-tool surface is byte-stable on names/order (the m12-10
      // SSOT); re-assert from the toolSurface SSOT that adding a property
      // changed NEITHER the count NOR the set.
      const { TOOLS } = await import("../../src/mcp/toolSurface.js");
      assert.deepEqual(tools.map((t) => t.name), TOOLS, "names/order still exactly the frozen 17-tool SSOT (0129)");
      const rd = tools.find((t) => t.name === "run_dispatch");
      const props = rd.inputSchema.properties ?? {};
      // The canonical property list = the prior closed set PLUS reasoning
      // (pure addition — every previously documented member must still be here).
      // TD-168: 键集合改读共享 SSOT（原手抄数组逐键相同，断言语义不变）。
      assert.deepEqual(
        Object.keys(props).sort(),
        RUN_DISPATCH_INPUT_KEYS,
        "run_dispatch input: the 11 prior members + reasoning (additive only)",
      );
      assert.equal(rd.inputSchema.additionalProperties, false, "input stays strict");
      assert.equal((rd.inputSchema.required ?? []).includes("reasoning"), false, "reasoning is optional");
      // The closed set serializes as a zod enum — exactly the six SSOT members
      // (registry.js REASONING_EFFORTS via the runDispatch re-export channel).
      const reasoning = props.reasoning;
      assert.deepEqual(
        [...reasoning.enum].sort(),
        ["high", "low", "max", "medium", "minimal", "xhigh"],
        "the wire enum IS the closed REASONING_EFFORTS set",
      );
      assert.equal("pattern" in reasoning, false, "an enum, not a regex — closed-set on the wire");
      // 决定 0129：contract_check 工具已删——就地预检忽略 reasoning（不再有
      // 共享 schema 的第二载体；reasoning 仍是 run_dispatch 独占输入）。
    } finally {
      await client.close();
      await server.close();
    }
  } finally {
    cleanupDir(dir);
  }
});

test("R11-1-MCP-2: `reasoning` threads to the dispatcher as reasoningOverride; composable with model; absent → no key", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-r111-mcp2-"));
  try {
    makeGitRepo(dir);
    const registryPath = makeRegistry(dir, { coder_low: { backend: "claude-code", cwd: dir } });
    const captured = [];
    const fakeDispatcher = async (input) => {
      captured.push(input);
      return {
        accepted: true, runId: "run_r111_mcp2", agentId: "coder_low", state: "pending",
        transcriptPath: "/x.jsonl", providerSessionRouting: "not_used",
      };
    };
    const server = createWaoMcpServer({
      registryPath, runDir: "/server/runs", workspaceRoot: dir, dispatchRunFn: fakeDispatcher,
    });
    const client = await buildInMemoryClient(server);
    try {
      const res = await client.callTool({
        name: "run_dispatch",
        arguments: { agentId: "coder_low", prompt: "do it", model: "gpt-5.6-sol-xhigh", reasoning: "xhigh", expectedWorkspaceRoot: dir },
      });
      assert.equal(res.isError, undefined, "accepted dispatch");
      assert.equal(captured.length, 1);
      assert.equal(captured[0].modelOverride, "gpt-5.6-sol-xhigh", "wire model → service modelOverride");
      assert.equal(captured[0].reasoningOverride, "xhigh", "wire reasoning → service reasoningOverride (composable)");
      // The effective reasoning never reaches the MCP OUTPUT (the handler
      // selects its exact keys) — the output stays the frozen closed shape.
      const out = res.structuredContent ?? {};
      assert.deepEqual(
        Object.keys(out).sort(),
        ["accepted", "agentId", "continuable", "label", "laneRules", "nextStep", "providerSessionRouting", "runId", "state", "workspaceProof"],
        "reasoning is input-only on the wire (nextStep is decision 0095's additive field)",
      );
      // Absent reasoning = byte-compatible dispatcher input (no key at all).
      await client.callTool({ name: "run_dispatch", arguments: { agentId: "coder_low", prompt: "again", expectedWorkspaceRoot: dir } });
      assert.equal(captured.length, 2);
      assert.equal("reasoningOverride" in captured[1], false, "ordinary dispatch threads no reasoningOverride");
      assert.equal("modelOverride" in captured[1], false, "ordinary dispatch threads no modelOverride either");
    } finally {
      await client.close();
      await server.close();
    }
  } finally {
    cleanupDir(dir);
  }
});

test("R11-1-MCP-3: values outside the closed set are rejected at the wire (zod enum); dispatcher never called", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-r111-mcp3-"));
  try {
    makeGitRepo(dir);
    const registryPath = makeRegistry(dir, { coder_low: { backend: "claude-code", cwd: dir } });
    let callCount = 0;
    const fakeDispatcher = async () => {
      callCount += 1;
      return {
        accepted: true, runId: "run_r111_mcp3", agentId: "coder_low", state: "pending",
        transcriptPath: "/x.jsonl", providerSessionRouting: "not_used",
      };
    };
    const server = createWaoMcpServer({
      registryPath, runDir: "/server/runs", workspaceRoot: dir, dispatchRunFn: fakeDispatcher,
    });
    const client = await buildInMemoryClient(server);
    try {
      for (const bad of ["ultra", "HIGH", "", "--next-flag", 42, { effort: "high" }, ["high"]]) {
        let rejected = false;
        try {
          const res = await client.callTool({
            name: "run_dispatch",
            arguments: { agentId: "coder_low", prompt: "y", reasoning: bad, expectedWorkspaceRoot: dir },
          });
          // If a result came back it must be an explicit error — never success.
          assert.equal(res.isError, true, `wire rejects reasoning=${JSON.stringify(bad)}`);
          rejected = true;
        } catch {
          rejected = true; // protocol-level rejection is a valid rejection
        }
        assert.ok(rejected, `reasoning=${JSON.stringify(bad)} rejected`);
      }
      assert.equal(callCount, 0, "dispatcher never called for a bad reasoning value");
    } finally {
      await client.close();
      await server.close();
    }
  } finally {
    cleanupDir(dir);
  }
});

test("R11-1-MCP-4: typed reuse conflict from the service collapses to the fixed reasoning_override_reuse_conflict text", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-r111-mcp4-"));
  try {
    makeGitRepo(dir);
    const registryPath = makeRegistry(dir, { coder_low: { backend: "claude-code", cwd: dir } });
    const fakeDispatcher = async () => {
      const err = new Error("dispatchRun: reasoningOverride is mutually exclusive with provider-session reuse (lead_workspace)");
      err.name = "ReasoningOverrideConflictError";
      err.reasonCode = "reasoning_override_reuse_conflict";
      throw err;
    };
    const server = createWaoMcpServer({
      registryPath, runDir: "/server/runs", workspaceRoot: dir, dispatchRunFn: fakeDispatcher,
    });
    const client = await buildInMemoryClient(server);
    try {
      const res = await client.callTool({
        name: "run_dispatch",
        arguments: { agentId: "coder_low", prompt: "y", reasoning: "high", expectedWorkspaceRoot: dir },
      });
      assert.equal(res.isError, true, "error flagged");
      const text = res.content?.map((b) => b.text ?? "").join(" ") ?? "";
      assert.match(text, /reasoning_override_reuse_conflict/, "closed-set reason code surfaced");
      assert.match(text, /must run one\s+reasoning effort/, "states the semantic why");
      assert.match(text, /Drop reasoning/, "fixed actionable guidance");
      assert.doesNotMatch(text, /run_dispatch failed/, "NOT collapsed to the opaque generic dispatch text");
      assert.doesNotMatch(text, /lead_workspace/, "the internal reuse shape is not leaked");
    } finally {
      await client.close();
      await server.close();
    }
  } finally {
    cleanupDir(dir);
  }
});

// =====================================================================
// TD-283: registry_list wire carries the lane dispatchHold (Owner's pause
// note, advisory only). The field joins by lane id in the shared inventory
// service; the schema validates+bounds it and defaults legacy service-shaped
// entries (no field) to null instead of failing the whole tool.
// =====================================================================

test("TD-283: lead_preflight workers passes dispatchHold through the output schema; legacy shape defaults to null", async () => {
  const mkEntry = (id, extra) => ({
    id, backend: "claude-code", model: "glm-5.2", reasoningEffort: null, certification: null,
    cwd: "/repo", sessionReuse: null, credentialAvailability: "available",
    missingCredentialEnvNames: [],
    providerReadiness: { configurationStatus: "configured", authenticationStatus: "unknown", entitlementStatus: "unknown", liveCheckStatus: "not_checked", credentialAvailability: "available" },
    ...extra,
  });
  let call = 0;
  const fakeService = async () => {
    call += 1;
    if (call === 1) {
      return { agents: [mkEntry("held-lane", { dispatchHold: "夹具：暂停说明" }), mkEntry("plain-lane")], issues: [], issuesTruncated: false };
    }
    // Legacy service shape: no dispatchHold key anywhere → must default to null.
    return { agents: [mkEntry("legacy-lane")], issues: [], issuesTruncated: false };
  };

  const server = createWaoMcpServer({
    registryPath: "/config/agents.json",
    runDir: "/runs",
    getRegistryInventoryFn: fakeService,
  });
  const client = await buildInMemoryClient(server);
  try {
    const res = await client.callTool({ name: "lead_preflight", arguments: {} });
    const parsed = JSON.parse(res.content.find((b) => b.type === "text").text);
    const held = parsed.workers.find((a) => a.id === "held-lane");
    const plain = parsed.workers.find((a) => a.id === "plain-lane");
    assert.equal(held.dispatchHold, "夹具：暂停说明", "wire carries the Owner note verbatim");
    // 瘦身：无暂停（常态）不带该键。
    assert.equal("dispatchHold" in plain, false, "lane without a hold omits the key (default not written)");

    const res2 = await client.callTool({ name: "lead_preflight", arguments: {} });
    const parsed2 = JSON.parse(res2.content.find((b) => b.type === "text").text);
    assert.equal("dispatchHold" in parsed2.workers[0], false, "legacy service shape (no field) omits the key, tool still succeeds");
  } finally {
    await client.close();
    await server.close();
  }
});

// =====================================================================
// 第 264 批续修：lead_preflight 一次请求只读一次注册表（失败路径也不重读）。
// 用真实处理器 + 计数注入的 readRegistryFn（server 注入口）：普通请求、明细请求、
// 坏 JSON 注册表三条路径各证一次。
// =====================================================================

test("M264-READ-ONCE-1: lead_preflight 普通与明细请求各只读一次注册表", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m264-read-once-ok-"));
  try {
    const registryPath = makeRegistry(dir, { w: { backend: "claude-code", cwd: dir } });
    const { readRegistry } = await import("../../src/registry.js");
    let reads = 0;
    const server = createWaoMcpServer({
      registryPath,
      runDir: join(dir, "runs"),
      userEnvReader: async () => undefined,
      readRegistryFn: async (path, lanesDoc) => { reads += 1; return readRegistry(path, lanesDoc); },
    });
    const client = await buildInMemoryClient(server);
    try {
      const plain = await client.callTool({ name: "lead_preflight", arguments: {} });
      assert.equal(plain.isError, undefined, "普通请求成功");
      assert.equal(reads, 1, "普通请求：恰读一次注册表（名册/画像共用句柄）");
      reads = 0;
      const detailed = await client.callTool({ name: "lead_preflight", arguments: { detail: "certificationEvidence" } });
      assert.equal(detailed.isError, undefined, "明细请求成功");
      assert.equal(reads, 1, "明细请求：仍恰读一次（名册/证据/画像共用同一句柄）");
    } finally {
      await client.close();
      await server.close();
    }
  } finally {
    cleanupDir(dir);
  }
});

test("M264-READ-ONCE-2: 注册表坏 JSON → 普通与明细请求都只在入口读一次（失败结果往下传）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m264-read-once-bad-"));
  try {
    const registryPath = join(dir, "agents.json");
    writeFileSync(registryPath, "{ not json", "utf8");
    const { readRegistry } = await import("../../src/registry.js");
    let reads = 0;
    const server = createWaoMcpServer({
      registryPath,
      runDir: join(dir, "runs"),
      userEnvReader: async () => undefined,
      readRegistryFn: async (path, lanesDoc) => { reads += 1; return readRegistry(path, lanesDoc); },
    });
    const client = await buildInMemoryClient(server);
    try {
      const res = await client.callTool({ name: "lead_preflight", arguments: {} });
      assert.equal(reads, 1, "坏注册表：普通请求只读一次（服务不重开文件）");
      const parsed = JSON.parse(res.content.find((b) => b.type === "text").text);
      assert.equal(parsed.workers, null, "workers 读不出 → null（不是空清单）");
      assert.equal(parsed.checkStatus.workers, "unknown", "workers 节 unknown");
      reads = 0;
      const detailed = await client.callTool({ name: "lead_preflight", arguments: { detail: "certificationEvidence" } });
      assert.equal(reads, 1, "坏注册表：明细请求也只读一次（同一次失败重放）");
      assert.equal(detailed.isError, true, "请求了明细但注册表读不出 → 固定错误文本");
      const text = detailed.content.find((b) => b.type === "text").text;
      assert.equal(text, "lead_preflight failed", "固定安全文本，不回显解析细节");
    } finally {
      await client.close();
      await server.close();
    }
  } finally {
    cleanupDir(dir);
  }
});