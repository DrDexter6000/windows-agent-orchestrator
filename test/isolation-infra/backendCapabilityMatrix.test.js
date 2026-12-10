// test/isolation-infra/backendCapabilityMatrix.test.js
//
// R7-C (C-7): the preflightInvocation ⇔ local-cwd-spawn partition is a PINNED
// invariant, not an emergent coincidence.
//
// The R7-AB cwd-existence early refusal (BOTH layers — dispatchRun's C-2 gate
// and RunManager.start/resume) and the M12-14 invocation-budget preflight key
// on `typeof backend.preflightInvocation === "function"`. That key is sound
// IFF the partition holds:
//   - every backend that DECLARES preflightInvocation composes a LOCAL OS
//     invocation and spawns with cwd: agent.cwd (Node's classic
//     ENOENT-blames-the-executable trap lives there);
//   - every backend WITHOUT it never spawns a local process — it threads
//     agent.cwd as a REMOTE directory hint (HTTP serve API).
// Today the partition is exact (ProcessBackend family + deepseek-acp + zcode on
// one side, kimi-web on the other), but nothing declared the binding —
// any one-sided drift (a capability added to the HTTP backend, or removed
// from a process backend) would silently break the cwd gate's scoping. This
// matrix walks EVERY backend the shared factory (src/backends/factory.js)
// constructs and fails red on either drift.
//
// Maintenance boundary: a backend type newly added to the factory MUST get a
// case below (the hardcoded expected partitions enumerate the current factory
// branches; `registry.js` normalizeAgent's known-backend set is the same closed set).
//
// Pure group: object construction + injectable seams only. The process-family
// spawn is recorded through the established `_spawnFn` injection point and
// immediately refused by the stub child (zero real processes — the stub's
// non-null exitCode also keeps _kill's taskkill path a no-op); the HTTP
// family drives an injected fetchImpl (zero network).

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";

import { backendFor } from "../../src/backends/factory.js";

/**
 * A stub child whose spawn immediately refuses: `once("error", fn)` fires on
 * the next microtask, so the backend's `await spawned` rejects right after the
 * _spawnFn call — the SPAWN OPTIONS are what the matrix asserts; everything
 * after the spawn attempt (handshake/parsers) is deliberately short-circuited.
 * exitCode is non-null so _kill() returns without touching taskkill.
 */
function makeRefusedChild() {
  const child = {
    pid: 424242,
    exitCode: 1,
    signalCode: null,
    once(event, fn) {
      if (event === "error") {
        queueMicrotask(() => fn(new Error("matrix-stub: spawn refused")));
      }
      /* "spawn" never fires — the refusal is the point */
    },
    on() { /* recorded nowhere; the run dies at the spawn promise */ },
    kill() { /* no-op for the stub */ },
  };
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  return child;
}

/** Minimal valid agent fixtures per factory-supported backend (registry shape). */
function factoryCases(dir) {
  return [
    { key: "claude-code", agent: { backend: "claude-code", cwd: "D:/matrix/claude", binary: "node" } },
    { key: "codex", agent: { backend: "codex", cwd: "D:/matrix/codex", binary: "node" } },
    {
      key: "deepseek-acp",
      agent: {
        backend: "deepseek-acp",
        cwd: "D:/matrix/dsh-acp",
        // Absolute binary skips the where.exe probe; the spawn is stubbed anyway.
        binary: "D:/matrix/tools/dsh-acp-stub.exe",
        credentialEnv: "DSH_ACP_MATRIX_KEY",
      },
    },
    {
      // 第七成员 kimi-web：HTTP attach（`kimi web` REST）。bearer token 每请求
      // 从 env 解析——matrix 的 spawn 腿需要该 env 在场（token 值任意非空）。
      key: "kimi-web",
      agent: {
        backend: "kimi-web",
        cwd: "D:/matrix/kimi-web",
        serveUrl: "http://127.0.0.1:4310",
        model: { id: "kimi-code/k3" },
        tokenEnv: "KIMI_WEB_MATRIX_TOKEN",
      },
    },
    {
      // 第八成员 zcode（Owner 2026-10-01 批准入册）：进程式 stdio app-server。
      // 绝对 binary（registry 必填面）+ 上游原生模型 ref 形状；spawn 腿在
      // `await spawned` 处被 stub 拒绝（同其余进程式成员——opts 断言面）。
      key: "zcode",
      agent: {
        backend: "zcode",
        cwd: "D:/matrix/zcode",
        binary: "D:/matrix/tools/zcode.cjs",
        model: { id: "bigmodel-api/GLM-5.3" },
      },
    },
    {
      // 第九成员 minimax-code（Owner 批准，第 251 批）：进程式 CLI（node + 包内 cli.js）。
      // binary = node（"node" 跳过 where 探测）；prependArgs 显式给出入口，测试不依赖本机
      // npm 全局是否装了 `@minimax-ai/code`（backend 的包内 cli.js 发现只走显式注入）。
      // credentialEnv 是 registry 必填面。spawn 腿同样在 `await spawned` 处被 stub 拒绝。
      key: "minimax-code",
      agent: {
        backend: "minimax-code",
        cwd: "D:/matrix/minimax",
        binary: "node",
        prependArgs: ["D:/matrix/tools/minimax-cli.js"],
        credentialEnv: "MINIMAX_MATRIX_KEY",
        model: { id: "MiniMax-M4" },
      },
    },
    {
      // 第十成员 antigravity-cli（Owner 批准，第 252 批）：进程式官方 CLI（单个 `agy` exe）。
      // binary 写绝对路径（跳过 where 探测）；model/effort 走结构化字段。spawn 腿同样在
      // `await spawned` 处被 stub 拒绝。
      key: "antigravity-cli",
      agent: {
        backend: "antigravity-cli",
        cwd: "D:/matrix/antigravity",
        binary: "D:/matrix/tools/agy.exe",
        model: { id: "gemini-4-carbon" },
        reasoning: { effort: "medium" },
      },
    },
  ];
}

test("R7-C-7 matrix: preflightInvocation ⇔ LOCAL spawn with cwd: agent.cwd, across EVERY factory backend", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-capmatrix-"));
  // kimi-web 的 bearer token env（spawn 前每请求解析；matrix 腿在场即可）。
  const hadMatrixToken = Object.hasOwn(process.env, "KIMI_WEB_MATRIX_TOKEN");
  const prevMatrixToken = process.env.KIMI_WEB_MATRIX_TOKEN;
  process.env.KIMI_WEB_MATRIX_TOKEN = "matrix-token-value";
  try {
    // deepseek-acp's preflight proves the operator-installed containment overlay
    // matches the declared one — install the in-repo reference copy into the tmp
    // fixture dir and point the backend at it (same SSOT contract production does;
    // the real install path stays ~/.wao/runtimes/dsh-acp/, untouched by tests).
    const containmentFixture = join(dir, "wao-contain.patch.yml");
    writeFileSync(
      containmentFixture,
      readFileSync(join("scripts", "reliability", "dsh-acp", "wao-contain-safe.patch.yml"), "utf8"),
      "utf8",
    );

    const localSpawnKeys = [];
    const remoteHintKeys = [];
    for (const { key, agent } of factoryCases(dir)) {
      const fetchCalls = [];
      const backend = backendFor(agent, {
        fetchImpl: async (url) => {
          const urlStr = String(url);
          fetchCalls.push(urlStr);
          // kimi-web spawn 序列（POST /sessions → GET 会话详情（提交前静默门）→
          // GET agents/main/turns（提交前边界读）→ POST prompts）走 fail-closed
          // 形状门（A4）：turns 需 turns 数组与布尔 has_more、detail 需 id 与
          // busy/main_turn_active 在场；其余端点维持默认 `{data:{id}}` 形状。
          if (urlStr.endsWith("/agents/main/turns")) {
            const turnsBody = { data: { turns: [], has_more: false } };
            return {
              ok: true, status: 200,
              json: async () => turnsBody,
              // kimi-web 非 JSON 守卫（2026-10-02 900446c）后成功路径先
              // response.text() 再 JSON.parse——桩必须同时提供 text 与 json。
              text: async () => JSON.stringify(turnsBody),
            };
          }
          if (/\/api\/v1\/sessions\/[^/]+$/.test(urlStr)) {
            const detailBody = {
              data: { id: "sess-matrix", busy: false, main_turn_active: false, last_turn_reason: null },
            };
            return {
              ok: true, status: 200,
              json: async () => detailBody,
              text: async () => JSON.stringify(detailBody),
            };
          }
          const defaultBody = { data: { id: "sess-matrix" } };
          return { ok: true, status: 200, json: async () => defaultBody, text: async () => JSON.stringify(defaultBody) };
        },
      });
      if (agent.backend === "deepseek-acp") backend._containmentPatchPathOverride = containmentFixture;
      // antigravity-cli 的 runtimeEnv 会建 WAO 自己的 agy 主目录（生产是
      // ~/.wao/runtimes/antigravity-cli/home）：指向临时主目录，真实位置不碰。
      if (agent.backend === "antigravity-cli") backend._homeDirFn = () => dir;
      // antigravity-cli 的 spawn 前会做沙箱 git 授权（只读工作树的 .git 文件，通过才
      // icacls）——矩阵腿的 cwd 不存在 git 元数据，用替身兜住，保证这条腿绝不真改 ACL。
      // 其余后端不读该缝。
      backend._execFileFn = (file, args, options, callback) => callback(null, "", "");
      const hasPreflight = typeof backend.preflightInvocation === "function";
      if (hasPreflight) {
        const spawnCalls = [];
        backend._spawnFn = (binary, args, opts) => {
          spawnCalls.push({ binary, args, opts });
          return makeRefusedChild();
        };
        await assert.rejects(
          () => backend.spawn(agent, { prompt: "matrix" }),
          /matrix-stub/,
          `${key}: the stubbed child's spawn refusal propagates`,
        );
        assert.equal(spawnCalls.length, 1, `${key}: exactly ONE local OS spawn composed`);
        assert.equal(
          spawnCalls[0].opts.cwd,
          agent.cwd,
          `${key}: the local spawn runs with cwd = the predicted agent.cwd (the ENOENT-trap seat)`,
        );
        localSpawnKeys.push(key);
      } else {
        // The HTTP family: no local-spawn seam exists on the class at all, and
        // spawn drives the injected fetch — cwd travels as a REMOTE hint.
        assert.equal(typeof backend._spawnFn, "undefined", `${key}: no process spawn seam on this backend class`);
        const handle = await backend.spawn(agent, { prompt: "matrix" });
        assert.ok(fetchCalls.length >= 1, `${key}: spawn drove HTTP requests, not a local process`);
        assert.equal(handle.cwd, agent.cwd, `${key}: cwd threads through as the remote directory hint`);
        remoteHintKeys.push(key);
      }
    }

    // The declared partition, exactly. ANY one-sided drift — a process backend
    // losing preflightInvocation, or the HTTP backend gaining it without
    // becoming a local spawner — moves a key between these lists and goes red.
    assert.deepEqual(
      [...localSpawnKeys].sort(),
      ["antigravity-cli", "claude-code", "codex", "deepseek-acp", "minimax-code", "zcode"],
      "the local-spawn family is exactly the preflightInvocation-declaring family",
    );
    assert.deepEqual(
      remoteHintKeys,
      ["kimi-web"],
      "the remote-hint family declares no preflightInvocation",
    );
  } finally {
    if (hadMatrixToken) process.env.KIMI_WEB_MATRIX_TOKEN = prevMatrixToken;
    else delete process.env.KIMI_WEB_MATRIX_TOKEN;
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
});

test("R7-C-7 guard: the factory rejects an unknown backend (the matrix cases are the closed factory surface)", () => {
  assert.throws(
    () => backendFor({ backend: "bogus-runtime", cwd: "D:/matrix/bogus" }),
    /Unsupported backend/,
    "a backend outside the matrix cannot be constructed silently",
  );
});
