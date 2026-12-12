// test/run-lifecycle/continuableAuto.test.js
//
// 第 154 批（决定 0133）：带交付的后台派发 continuable 三态。
//   true  = 显式开（行为不变，做不到按具名错误拒绝）
//   false = 显式关（不建谱系）
//   缺省  = 自动：带交付 + 有 cwd + 后端 supportsSessionReuse + 环境能建立复用
//           + 无 model/reasoning 覆盖，全部满足才开；任一不满足静默关闭、派发照常。
// 本文件钉：服务层判定矩阵、静默关闭与显式拒绝的对照、结果回显、后端能力查询
// （claude-code 令牌条件）、CLI 后台三态穿线与前台回显。用例名一律标明"自动"或"显式"。
// 全程假 spawn / 假后端 / 注入凭据，不调用付费运行时。

import { test } from "node:test";
import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

import {
  dispatchRun as dispatchRunService,
  CONTINUABLE_OFF_REASONS,
  CONTINUABLE_OFF_FOREGROUND,
} from "../../src/application/runDispatch.js";
import { registryFromDoc } from "../../src/registry.js";
import { loadLanesConfig } from "../../src/dispatchResolution.js";

// 第 266 批：派发服务接**入口合成的注册表句柄**（服务不再读盘）。测试入口=本包装器：
// 把盘上路径用同一个合成器换成句柄，调用形状与断言不变（车道表取本安装表，与改前
// 缺省读法同一份）。
const dispatchRun = (input) => dispatchRunService(
  input.registryPath && !input.registry
    ? { ...input, registry: registryFromDoc(JSON.parse(readFileSync(input.registryPath, "utf8")), loadLanesConfig()) }
    : input,
);
import { resolveTranscriptPath } from "../../src/projectBuckets.js";
import { readTranscript, findLatest } from "../../src/transcript.js";
import { backendFor as factoryBackendFor } from "../../src/backends/factory.js";
import { ClaudeCodeBackend } from "../../src/backends/claudeCode.js";
import { CodexBackend } from "../../src/backends/codex.js";
import { createLineageStore, deriveLineageOpaqueUuid, deriveLineageReuseKeyHash } from "../../src/application/sessionReuse.js";
import { laneFingerprint as laneFingerprintOf } from "../../src/application/identityProjection.js";
import { proveWorkspaceRoot } from "../../src/application/workspaceBinding.js";
import { composeDeliveryRoleContract, composeRoleContractWithIdentity, loadRoleContract } from "../../src/application/roleContract.js";

const DELIVERY = { mode: "git_commit_v1", allowedPaths: ["src"], verificationCommands: ["node --test"] };
const TOKEN_ENV = "CLAUDE_CODE_OAUTH_TOKEN";
const CAPABLE = () => ({ supportsSessionReuse: true });
const INCAPABLE = () => ({ supportsSessionReuse: false });
// 声明复用但当前环境建立不了——通用机制（不认运行时名）。
const NOT_READY = () => ({ supportsSessionReuse: true, sessionReuseUnavailableReason: () => "token_required" });

function makeFakeSpawn() {
  const calls = [];
  const fakeSpawn = (cmd, args, opts) => { calls.push({ cmd, args, opts }); return { unref() {} }; };
  return { fakeSpawn, calls };
}
function argVal(calls, flag) {
  const a = calls[0].args;
  const i = a.indexOf(flag);
  return i >= 0 ? a[i + 1] : undefined;
}
// .lineage-reuse 下的槽条目（*.json；.locks 目录与临时文件不算）。
function slotEntries(dir) {
  const slotDir = join(dir, ".lineage-reuse");
  return existsSync(slotDir) ? readdirSync(slotDir).filter((n) => n.endsWith(".json")) : [];
}
function jsonlFiles(dir) {
  return readdirSync(dir, { recursive: true }).filter((f) => String(f).endsWith(".jsonl"));
}

// 谱系 workspace 要过与 run_continue 同一个 Git 顶层证明（proveWorkspaceRoot），
// 所以绑定的工作区是一个真 Git 仓；整份文件共用一个（每场景只换 registry/runDir）。
let sharedRepo = null;
function repoDir() {
  if (sharedRepo === null) {
    sharedRepo = mkdtempSync(join(tmpdir(), "wao-b154-repo-"));
    makeGitRepo(sharedRepo);
  }
  return sharedRepo;
}
test.after(() => {
  if (sharedRepo !== null) rmSync(sharedRepo, { recursive: true, force: true });
});

// 一次性场景：临时目录 dir 充当 registry/runDir；绑定的工作区是共用的 Git 仓 repo；
// 回调拿到 dispatch 与 fake spawn 记录。
async function scenario(agentSpec, fn) {
  const dir = mkdtempSync(join(tmpdir(), "wao-b154-auto-"));
  const repo = repoDir();
  const { fakeSpawn, calls } = makeFakeSpawn();
  try {
    const registryPath = join(dir, "agents.json");
    writeFileSync(registryPath, JSON.stringify({ agents: { seat: { backend: "claude-code", cwd: repo, ...agentSpec } } }), "utf8");
    const dispatch = (extra = {}) => dispatchRun({
      agentId: "seat",
      prompt: "do the work",
      registryPath,
      runDir: dir,
      cwd: repo,
      leadSession: "lead-b154",
      skipCredentialCheck: true,
      spawnFn: fakeSpawn,
      ...extra,
    });
    return await fn({ dispatch, calls, dir, repo });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
async function eventsOf(dir, r) {
  return readTranscript(resolveTranscriptPath(dir, r.runId));
}
function assertRooted(r, calls, events) {
  assert.equal(r.accepted, true);
  assert.equal(r.continuable, true);
  assert.equal("continuableOff" in r, false, "开了就不带原因");
  const routing = JSON.parse(argVal(calls, "--session-reuse-json"));
  assert.equal(routing.mode, "run_lineage");
  assert.equal(routing.turn, "first");
  const evt = findLatest(events, "run.session_reuse");
  assert.equal(evt.mode, "run_lineage");
  assert.equal(evt.rootRunId, r.runId);
}
function assertOrdinary(r, calls, events) {
  assert.equal(r.accepted, true, "静默关闭，派发照常受理");
  assert.equal(r.continuable, false);
  assert.equal(argVal(calls, "--session-reuse-json"), undefined, "无谱系路由");
  assert.equal(argVal(calls, "--reuse-material-json"), undefined, "无冻结材料");
  assert.equal(findLatest(events, "run.session_reuse"), undefined, "无 session_reuse 事实");
}

// ── 自动：开 ──────────────────────────────────────────────────────────────

test("自动：带交付 + 能续的后端 + 有 cwd → 开谱系首轮，回显 continuable:true、不带 continuableOff", async () => {
  await scenario({}, async ({ dispatch, calls, dir }) => {
    const r = await dispatch({ delivery: DELIVERY, backendFor: CAPABLE });
    assertRooted(r, calls, await eventsOf(dir, r));
    assert.equal(r.providerSessionRouting, "first_turn_requested");
  });
});

test("自动：非 claude 后端（真实工厂解析器，无环境条件）→ 开", async () => {
  await scenario({ backend: "kimi-web", serveUrl: "http://127.0.0.1:1", tokenEnv: "WAO_TEST_TOKEN_B154", model: { id: "kimi-code/k3" } }, async ({ dispatch, calls, dir }) => {
    const r = await dispatch({ delivery: DELIVERY, backendFor: factoryBackendFor });
    assertRooted(r, calls, await eventsOf(dir, r));
  });
});

test("自动：非交付派发 → continuable:false，且不带 continuableOff（非交付派发不带这个键）", async () => {
  await scenario({}, async ({ dispatch, calls, dir }) => {
    const r = await dispatch({ backendFor: CAPABLE });
    assertOrdinary(r, calls, await eventsOf(dir, r));
    assert.equal("continuableOff" in r, false);
  });
});

// ── 自动：静默关闭 ────────────────────────────────────────────────────────

test("自动：后端 supportsSessionReuse 为假 → 静默关闭、派发成功、continuableOff=backend_unsupported", async () => {
  await scenario({}, async ({ dispatch, calls, dir }) => {
    const r = await dispatch({ delivery: DELIVERY, backendFor: INCAPABLE });
    assertOrdinary(r, calls, await eventsOf(dir, r));
    assert.equal(r.continuableOff, "backend_unsupported");
  });
});

test("自动：未注入能力解析器 → 回落共享工厂的真实后端判定，不再取决于调用方传没传解析器", async () => {
  // codex 席位（无环境条件）：回落工厂 → 声明可续 → 开。
  await scenario({ backend: "codex", model: { id: "fixture-model" } }, async ({ dispatch, calls, dir }) => {
    const r = await dispatch({ delivery: DELIVERY });
    assertRooted(r, calls, await eventsOf(dir, r));
  });
  // claude-code 席位：回落工厂 → 令牌条件照样生效（空串令牌 → 关，原因 session_reuse_unavailable）。
  await scenario({}, async ({ dispatch, calls, dir }) => {
    const r = await dispatch({ delivery: DELIVERY, resolvedCredentials: { [TOKEN_ENV]: "" } });
    assertOrdinary(r, calls, await eventsOf(dir, r));
    assert.equal(r.continuableOff, "session_reuse_unavailable");
  });
});

test("自动：后端声明复用但当前环境建立不了（sessionReuseUnavailableReason 非 null）→ 静默关闭，continuableOff=session_reuse_unavailable", async () => {
  await scenario({}, async ({ dispatch, calls, dir }) => {
    const r = await dispatch({ delivery: DELIVERY, backendFor: NOT_READY });
    assertOrdinary(r, calls, await eventsOf(dir, r));
    assert.equal(r.continuableOff, "session_reuse_unavailable");
  });
});

test("自动：claude-code（真实工厂后端）无令牌 → 静默关闭、派发成功；有令牌 → 开", async () => {
  // 空串令牌 = 解析结果里"令牌被清空"（压过进程环境），不依赖运行机器上有没有令牌。
  await scenario({}, async ({ dispatch, calls, dir }) => {
    const r = await dispatch({ delivery: DELIVERY, backendFor: factoryBackendFor, resolvedCredentials: { [TOKEN_ENV]: "" } });
    assertOrdinary(r, calls, await eventsOf(dir, r));
    assert.equal(r.continuableOff, "session_reuse_unavailable");
  });
  await scenario({}, async ({ dispatch, calls, dir }) => {
    const r = await dispatch({ delivery: DELIVERY, backendFor: factoryBackendFor, resolvedCredentials: { [TOKEN_ENV]: "fixture-oauth-value" } });
    assertRooted(r, calls, await eventsOf(dir, r));
  });
});

test("自动：model 覆盖 / reasoning 覆盖 → 静默关闭、派发成功、continuableOff=override（原本能派的不会变成派不出去）", async () => {
  for (const override of [{ modelOverride: "fixture-model" }, { reasoningOverride: "high" }]) {
    await scenario({}, async ({ dispatch, calls, dir }) => {
      const r = await dispatch({ delivery: DELIVERY, backendFor: CAPABLE, ...override });
      assertOrdinary(r, calls, await eventsOf(dir, r));
      assert.equal(r.continuableOff, "override");
      assert.ok(r.effectiveModel || r.effectiveReasoning, "覆盖本身照常生效");
    });
  }
});

test("自动：无绑定 cwd → 静默关闭、派发成功、continuableOff=no_workspace", async () => {
  await scenario({}, async ({ dispatch, calls, dir }) => {
    const r = await dispatch({ delivery: DELIVERY, backendFor: CAPABLE, cwd: undefined });
    assertOrdinary(r, calls, await eventsOf(dir, r));
    assert.equal(r.continuableOff, "no_workspace");
  });
});

test("第 265 批：只读派发（非交付）→ 也建可续谱系根、派发成功；只读 + 交付仍按既有错误拒绝", async () => {
  await scenario({}, async ({ dispatch, calls, dir }) => {
    const r = await dispatch({ readOnly: true, backendFor: CAPABLE });
    assertRooted(r, calls, await eventsOf(dir, r));
    assert.equal("continuableOff" in r, false, "开成了就不带原因");
    assert.ok(calls[0].args.includes("--read-only"));
  });
  await scenario({}, async ({ dispatch, calls, dir }) => {
    await assert.rejects(
      () => dispatch({ readOnly: true, delivery: DELIVERY, backendFor: CAPABLE }),
      (e) => e.name === "ReadOnlyDeliveryConflictError",
    );
    assert.equal(calls.length, 0);
    assert.deepEqual(jsonlFiles(dir), []);
  });
});

test("自动：lead_workspace 席位 × 交付 → 仍是谱系根（交付恒不走专家复用）；× 非交付 → 走专家复用，continuable:false", async () => {
  await scenario({ sessionReuse: "lead_workspace" }, async ({ dispatch, calls, dir }) => {
    const r = await dispatch({ delivery: DELIVERY, backendFor: CAPABLE });
    assertRooted(r, calls, await eventsOf(dir, r));
  });
  await scenario({ sessionReuse: "lead_workspace" }, async ({ dispatch, calls, dir }) => {
    const r = await dispatch({ backendFor: CAPABLE });
    assert.equal(r.accepted, true);
    assert.equal(r.continuable, false, "专家复用不是续修谱系");
    assert.equal(JSON.parse(argVal(calls, "--session-reuse-json")).mode, "lead_workspace");
    assert.equal("continuableOff" in r, false);
    void dir;
  });
});

test("第 165 批：服务调用里多传 continuable 不再改变行为（外部开关已删除，自动判定照旧）", async () => {
  await scenario({}, async ({ dispatch, calls, dir }) => {
    const r = await dispatch({ delivery: DELIVERY, backendFor: CAPABLE, continuable: false });
    // 旧调用方多传的键被忽略：能力满足时仍按自动规则建谱系。
    assertRooted(r, calls, await eventsOf(dir, r));
  });
});

test("第 165 批：correctable 入参不再决定通道——通道由后端能力推导", async () => {
  await scenario({}, async ({ dispatch, calls, dir }) => {
    // 后端不声明 supportsInFlightCorrection：即使旧调用方传 correctable:true，
    // 也不建立通道（argv 无 --correctable、首事件无 correctable 事实）。
    const r = await dispatch({ delivery: DELIVERY, backendFor: INCAPABLE, correctable: true });
    assert.equal(r.accepted, true);
    assert.equal(argVal(calls, "--correctable"), undefined);
    const events = await eventsOf(dir, r);
    assert.equal(findLatest(events, "run.background_submitted")?.correctable, undefined);
  });
});

test("自动：model / reasoning 覆盖不报冲突，只静默关闭 override（不再有显式 true 的 typed 冲突）", async () => {
  for (const override of [{ modelOverride: "fixture-model" }, { reasoningOverride: "high" }]) {
    await scenario({}, async ({ dispatch, calls, dir }) => {
      const r = await dispatch({ delivery: DELIVERY, backendFor: CAPABLE, ...override });
      assertOrdinary(r, calls, await eventsOf(dir, r));
      assert.equal(r.continuableOff, "override");
    });
  }
});

test("自动：普通写入派发不建谱系；只读派发建谱系（第 265 批，与带交付派发同一套机制）", async () => {
  await scenario({}, async ({ dispatch, calls, dir }) => {
    const r = await dispatch({ backendFor: CAPABLE });
    assertOrdinary(r, calls, await eventsOf(dir, r));
    assert.equal("continuableOff" in r, false, "非交付派发不带 continuableOff");
  });
  await scenario({}, async ({ dispatch, calls, dir }) => {
    const r = await dispatch({ readOnly: true, backendFor: CAPABLE });
    assertRooted(r, calls, await eventsOf(dir, r));
    assert.equal("continuableOff" in r, false, "开成了就不带原因");
  });
});

test("自动：被拒的派发（终态转录，没 fork）→ continuable:false", async () => {
  await scenario({}, async ({ dispatch, calls, dir }) => {
    const runId = "run_b154_preexist_terminal";
    const { JsonlTranscript } = await import("../../src/transcript.js");
    const t = new JsonlTranscript(resolveTranscriptPath(dir, runId), { runId, agentId: "seat" });
    await t.transitionState(null, "pending", "seed");
    await t.transitionState("pending", "failed", "seed_terminal");
    const r = await dispatch({ delivery: DELIVERY, runId, backendFor: CAPABLE });
    assert.equal(r.accepted, false);
    assert.equal(r.continuable, false);
    assert.equal(calls.length, 0);
    assert.deepEqual(slotEntries(dir), [], "仲裁被拒、没 fork：自动模式写下的槽已撤回，不留槽记录");
  });
});

// ── 旧开关删除后的迁移边界 ────────────────────────────────────────────────
//
// 第 165 批（TD-394）：`continuable` / `correctable` 不再是派发规格字段。旧规格
// 文件里的取值（包括非布尔值）由 CLI 规格解析明确拒绝并给迁移提示；服务层不再
// 有显式三态分支与对应 typed 错误。

test("第 165 批：--delivery-spec-file 里的 continuable / correctable 明确拒绝并带迁移提示", async () => {
  const { loadDeliverySpec } = await import("../../src/commands/run.js");
  const dir = mkdtempSync(join(tmpdir(), "wao-b165-spec-"));
  try {
    for (const field of ["continuable", "correctable"]) {
      const specPath = join(dir, `${field}.json`);
      writeFileSync(specPath, JSON.stringify({ ...DELIVERY, [field]: false }), "utf8");
      await assert.rejects(
        () => loadDeliverySpec({ deliverySpecFile: specPath }),
        (e) => /removed/.test(e.message) && /Remove the field/.test(e.message),
        `${field}（旧值 false）不能被静默忽略`,
      );
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── 判定矩阵（独立 oracle，与实现各算各的）────────────────────────────────

test("自动：判定矩阵——交付 × cwd × 后端能力 × 覆盖，仅全满足才开；原因取闭集", async () => {
  let combos = 0;
  for (const withDelivery of [true, false]) {
    for (const withCwd of [true, false]) {
      for (const capable of [true, false]) {
        for (const withOverride of [true, false]) {
          combos += 1;
          await scenario({}, async ({ dispatch, calls, dir }) => {
            const r = await dispatch({
              ...(withDelivery ? { delivery: DELIVERY } : {}),
              ...(withCwd ? {} : { cwd: undefined }),
              ...(withOverride ? { modelOverride: "fixture-model" } : {}),
              backendFor: capable ? CAPABLE : INCAPABLE,
            });
            const expectedOn = withDelivery && withCwd && capable && !withOverride;
            assert.equal(r.accepted, true);
            assert.equal(r.continuable, expectedOn, JSON.stringify({ withDelivery, withCwd, capable, withOverride }));
            assert.equal((argVal(calls, "--session-reuse-json") !== undefined), expectedOn);
            if (withDelivery && !expectedOn) {
              assert.ok(CONTINUABLE_OFF_REASONS.includes(r.continuableOff), `原因在闭集内：${r.continuableOff}`);
            } else {
              assert.equal("continuableOff" in r, false);
            }
            void dir;
          });
        }
      }
    }
  }
  assert.equal(combos, 16);
});

test("continuableOff 闭集：服务可产出的原因（顺序即判定先后）+ CLI 前台的 foreground", () => {
  assert.deepEqual([...CONTINUABLE_OFF_REASONS], [
    "no_workspace", "override", "backend_unsupported", "session_reuse_unavailable", "argv_budget", "lineage_slot_unavailable",
  ]);
  assert.equal(CONTINUABLE_OFF_FOREGROUND, "foreground");
});

// ── 后端能力查询 ──────────────────────────────────────────────────────────

test("claude-code 能力查询：令牌在解析结果里 → null；令牌被清空 → token_required（压过进程环境）", () => {
  const b = new ClaudeCodeBackend({ waoCliPath: "wao-cli-fixture" });
  assert.equal(b.sessionReuseUnavailableReason({ resolvedCredentials: { [TOKEN_ENV]: "fixture-oauth-value" } }), null);
  assert.equal(b.sessionReuseUnavailableReason({ resolvedCredentials: { [TOKEN_ENV.toLowerCase()]: "fixture-oauth-value" } }), null, "大小写不敏感，与 spawn 同一判定");
  const saved = process.env[TOKEN_ENV];
  try {
    process.env[TOKEN_ENV] = "fixture-env-value";
    assert.equal(b.sessionReuseUnavailableReason({ resolvedCredentials: { [TOKEN_ENV]: "" } }), "token_required");
  } finally {
    if (saved === undefined) delete process.env[TOKEN_ENV]; else process.env[TOKEN_ENV] = saved;
  }
});

test("claude-code 能力查询：解析结果里没有令牌时读进程环境——有 → null，无 → token_required", () => {
  const b = new ClaudeCodeBackend({ waoCliPath: "wao-cli-fixture" });
  const saved = process.env[TOKEN_ENV];
  try {
    process.env[TOKEN_ENV] = "fixture-env-value";
    assert.equal(b.sessionReuseUnavailableReason({ resolvedCredentials: {} }), null);
    assert.equal(b.sessionReuseUnavailableReason({}), null);
    delete process.env[TOKEN_ENV];
    assert.equal(b.sessionReuseUnavailableReason({ resolvedCredentials: {} }), "token_required");
    assert.equal(b.sessionReuseUnavailableReason(undefined), "token_required");
  } finally {
    if (saved === undefined) delete process.env[TOKEN_ENV]; else process.env[TOKEN_ENV] = saved;
  }
});

test("后端能力查询：进程式基类缺省 null（codex）；与 spawn 的令牌失败同一判定函数（claude-code 无令牌时 spawn 以 SESSION_REUSE_REQUIRES_TOKEN_ERROR 失败）", async () => {
  assert.equal(new CodexBackend({ waoCliPath: "wao-cli-fixture" }).sessionReuseUnavailableReason({}), null);
  const { SESSION_REUSE_REQUIRES_TOKEN_ERROR } = await import("../../src/backends/claudeCode.js");
  const b = new ClaudeCodeBackend({ waoCliPath: "wao-cli-fixture" });
  const task = { sessionReuse: { opaqueUuid: "00000000-0000-4000-8000-000000000000" }, resolvedCredentials: { [TOKEN_ENV]: "" } };
  assert.equal(b.sessionReuseUnavailableReason(task), "token_required");
  await assert.rejects(() => b.spawn({ id: "seat", cwd: tmpdir() }, task), (e) => e.message === SESSION_REUSE_REQUIRES_TOKEN_ERROR);
});

// ── 命令行预算（决定 0133 修正二·1）──────────────────────────────────────────
// 自动开启会给 runner 参数加谱系路由 + 身份材料参数，贴着 24000 上限的交付不能因此
// 被拒；claude-code 的 worker 启动预检也不能因 --session-id 超限而在 runner 起来后失败。

const ARGV_MAX = 24000;
const argvLen = (args) => args.reduce((sum, a) => sum + String(a).length + 1, 0);
const normArgs = (args, dir, runId) => args.map((a) => String(a)
  .split(dir).join("<DIR>").split(basename(dir)).join("<BASE>").split(runId).join("<RUN>"));
const PAD_RUN_A = "run_b154_pad_aaaa"; // 同长 runId：参数总长可比
const PAD_RUN_B = "run_b154_pad_bbbb";

// 用 --tag 填充把"自动关闭（backend_unsupported，参数与普通派发相同）的 runner
// 参数总长"标定到 target（目录名长度恒定，可跨场景复用）。
async function padTagsFor(target) {
  return scenario({}, async ({ dispatch, calls }) => {
    await dispatch({ delivery: DELIVERY, backendFor: INCAPABLE, runId: PAD_RUN_A, tags: ["pad=x"] });
    const base = argvLen(calls[0].args);
    return [`pad=${"x".repeat(1 + (target - base))}`];
  });
}
// 谱系参数（--session-reuse-json + --reuse-material-json）给 runner 参数多加的字符数：
// 同样的请求，自动开谱系的总长减自动关闭（backend_unsupported）的总长。
async function lineageExtrasLength() {
  const tags = ["pad=x"];
  const off = await scenario({}, async ({ dispatch, calls }) => {
    await dispatch({ delivery: DELIVERY, backendFor: INCAPABLE, runId: PAD_RUN_A, tags });
    return argvLen(calls[0].args);
  });
  const on = await scenario({}, async ({ dispatch, calls }) => {
    await dispatch({ delivery: DELIVERY, backendFor: CAPABLE, runId: PAD_RUN_A, tags });
    return argvLen(calls[0].args);
  });
  return on - off;
}

test("自动·命令行预算 1（runner 参数）：自动关闭放得下、加上谱系参数放不下 → 静默关闭 argv_budget，参数与自动关闭逐字节相同，且没留谱系槽", async () => {
  // 余量 30 个字符小于谱系参数的长度：真实总长超限；但不算转录目录参数的话预估会偏小
  // 而放行——所以这条同时钉"预判必须把转录目录参数算进去"（算漏了就会先建槽，下面的
  // "没有槽目录"断言变红）。
  const extras = await lineageExtrasLength();
  assert.ok(extras > 30, `夹具：谱系参数长度 ${extras}`);
  const tags = await padTagsFor(ARGV_MAX - extras + 30);
  let autoOffArgs;
  await scenario({}, async ({ dispatch, calls, dir }) => {
    const r = await dispatch({ delivery: DELIVERY, backendFor: INCAPABLE, runId: PAD_RUN_B, tags });
    assert.equal(r.accepted, true, "自动关闭放得下（原本能受理的派发）");
    assert.ok(argvLen(calls[0].args) <= ARGV_MAX, "自动关闭放得下");
    assert.ok(argvLen(calls[0].args) + extras > ARGV_MAX, "加上谱系参数就放不下（夹具成立）");
    autoOffArgs = normArgs(calls[0].args, dir, PAD_RUN_B);
  });
  await scenario({}, async ({ dispatch, calls, dir }) => {
    const r = await dispatch({ delivery: DELIVERY, backendFor: CAPABLE, runId: PAD_RUN_B, tags });
    assertOrdinary(r, calls, await eventsOf(dir, r));
    assert.equal(r.continuableOff, "argv_budget");
    assert.equal(existsSync(join(dir, ".lineage-reuse")), false, "预算预判在任何谱系槽写入之前：没有槽目录、没有槽记录");
    assert.deepEqual(normArgs(calls[0].args, dir, PAD_RUN_B), autoOffArgs, "关闭后的参数与自动关闭逐字节相同");
  });
});

test("自动·命令行预算 1：余量足够 → 照常开谱系（预判不误关）", async () => {
  const tags = await padTagsFor(ARGV_MAX - 1500);
  await scenario({}, async ({ dispatch, calls, dir }) => {
    const r = await dispatch({ delivery: DELIVERY, backendFor: CAPABLE, runId: PAD_RUN_B, tags });
    assertRooted(r, calls, await eventsOf(dir, r));
    assert.ok(argvLen(calls[0].args) <= ARGV_MAX);
  });
});

test("自动·命令行预算 2（worker 启动）：后端预检在带会话复用参数时超限、不带时能过 → 静默关闭 argv_budget，没留槽；本来就过不了的与谱系无关，不归在这里", async () => {
  const seen = [];
  const BUDGET_BACKEND = () => ({
    supportsSessionReuse: true,
    supportsRoleContract: true,
    async preflightInvocation(_agent, task) {
      seen.push(task);
      if (task.sessionReuse) throw new Error("fixture: over launch budget with session-reuse args");
    },
  });
  await scenario({}, async ({ dispatch, calls, dir }) => {
    const r = await dispatch({ delivery: DELIVERY, backendFor: BUDGET_BACKEND });
    assertOrdinary(r, calls, await eventsOf(dir, r));
    assert.equal(r.continuableOff, "argv_budget");
    assert.equal(existsSync(join(dir, ".lineage-reuse")), false, "没留谱系槽");
  });
  assert.equal(seen.length, 2, "先带复用参数试一次，超限后不带再试一次做归因");
  assert.equal(seen[0].sessionReuse.mode, "run_lineage");
  assert.equal(seen[0].sessionReuse.turn, "first");
  assert.equal(seen[1].sessionReuse, undefined);
  // 不带谱系也过不了（与谱系无关）→ 不归 argv_budget，仍开（派发在 runner 里照常失败，与关闭时一样）。
  const DOOMED = () => ({ supportsSessionReuse: true, async preflightInvocation() { throw new Error("fixture: cannot launch at all"); } });
  await scenario({}, async ({ dispatch, calls, dir }) => {
    const r = await dispatch({ delivery: DELIVERY, backendFor: DOOMED });
    assertRooted(r, calls, await eventsOf(dir, r));
  });
  // 预检通过 → 开，且只预检一次。
  const ok = [];
  await scenario({}, async ({ dispatch, calls, dir }) => {
    const r = await dispatch({ delivery: DELIVERY, backendFor: () => ({ supportsSessionReuse: true, async preflightInvocation(_a, task) { ok.push(task); } }) });
    assertRooted(r, calls, await eventsOf(dir, r));
  });
  assert.equal(ok.length, 1);
});

test("自动·命令行预算 2：交给后端预检的角色合同与 runner 同一拼法（身份头 + 角色正文 + 交付合同）", async () => {
  const seen = [];
  const PREFLIGHT = () => ({
    supportsSessionReuse: true,
    supportsRoleContract: true,
    deliveryContractSupplement: ["- fixture supplement clause."],
    async preflightInvocation(_agent, task) { seen.push(task.roleContract); },
  });
  const role = loadRoleContract("config/roles/coder.md");
  // 无车道的席位角色：无身份头。
  await scenario({ systemPrompt: "config/roles/coder.md" }, async ({ dispatch }) => {
    await dispatch({ delivery: DELIVERY, backendFor: PREFLIGHT });
  });
  assert.equal(seen[0], composeDeliveryRoleContract({
    roleContract: composeRoleContractWithIdentity({ roleContract: role, agentId: "seat" }),
    allowedPaths: ["src"],
    backendSupplement: ["- fixture supplement clause."],
  }));
  // 显式车道 + 角色：身份头用结构化 lane/role，角色取角色库文件。
  seen.length = 0;
  const researcher = loadRoleContract("config/roles/researcher.md");
  await scenario({}, async ({ dispatch }) => {
    await dispatch({ delivery: DELIVERY, backendFor: PREFLIGHT, resolvedLane: "opus", resolvedRole: "researcher" });
  });
  assert.equal(seen[0], composeDeliveryRoleContract({
    roleContract: composeRoleContractWithIdentity({ roleContract: researcher, agentId: "seat", identity: { laneId: "opus", roleId: "researcher" } }),
    allowedPaths: ["src"],
    backendSupplement: ["- fixture supplement clause."],
  }));
  // 无角色：只有交付合同。
  seen.length = 0;
  await scenario({}, async ({ dispatch }) => {
    await dispatch({ delivery: DELIVERY, backendFor: PREFLIGHT });
  });
  assert.equal(seen[0], composeDeliveryRoleContract({
    roleContract: undefined, allowedPaths: ["src"], backendSupplement: ["- fixture supplement clause."],
  }));
});

test("自动·命令行预算 2（真实 claude-code 后端，Windows .cmd 预算）：带 --session-id 超限、不带能过 → 静默关闭 argv_budget；余量足够 → 开", { skip: process.platform !== "win32" }, async () => {
  const { composeDeliveryExecutionContract } = await import("../../src/application/roleContract.js");
  const backend = new ClaudeCodeBackend({ waoCliPath: "wao-cli-fixture" });
  const agent = { id: "seat", backend: "claude-code", binary: "fixture-claude.cmd", cwd: tmpdir() };
  const routing = { mode: "run_lineage", opaqueUuid: "00000000-0000-4000-8000-000000000000", turn: "first" };
  // 一个长度逐字符可调的路径：边界扫描的粒度是 1 个字符（比会话复用参数的字数细），找得到。
  const pathsOf = (k) => ["src", `docs/${"p".repeat(k)}`];
  const passes = async (k, withRouting) => {
    try {
      await backend.preflightInvocation(agent, {
        prompt: "do the work",
        roleContract: composeDeliveryExecutionContract({ allowedPaths: pathsOf(k) }),
        // 第 165 批：correctable 由能力推导——真实派发的预检形状恒带它。
        correctable: true,
        ...(withRouting ? { sessionReuse: routing } : {}),
      });
      return true;
    } catch { return false; }
  };
  // 二分找边界：最大的 k 使"不带复用参数"能过；再 +0..N 找到"不带能过、带复用参数过不了"的 k。
  let lo = 0; let hi = 12000;
  while (lo < hi) { const mid = Math.ceil((lo + hi) / 2); if (await passes(mid, false)) lo = mid; else hi = mid - 1; }
  let boundary = -1;
  for (let k = lo; k >= Math.max(0, lo - 3); k--) {
    if (await passes(k, false) && !(await passes(k, true))) { boundary = k; break; }
  }
  assert.ok(boundary >= 0, "找到只被会话复用参数顶过线的授权路径条数");
  const dispatchWith = (k, extra) => scenario({ binary: "fixture-claude.cmd" }, async ({ dispatch, calls, dir }) => {
    const r = await dispatch({
      delivery: { ...DELIVERY, allowedPaths: pathsOf(k) }, backendFor: factoryBackendFor,
      resolvedCredentials: { [TOKEN_ENV]: "fixture-oauth-value" }, ...extra,
    });
    return { r, calls, dir, events: await eventsOf(dir, r), slotDirExists: existsSync(join(dir, ".lineage-reuse")) };
  });
  const over = await dispatchWith(boundary);
  assertOrdinary(over.r, over.calls, over.events);
  assert.equal(over.r.continuableOff, "argv_budget");
  assert.equal(over.slotDirExists, false, "没留谱系槽");
  const roomy = await dispatchWith(Math.max(0, boundary - 100));
  assertRooted(roomy.r, roomy.calls, roomy.events);
});

test("命令行预算预判的转录目录估计：不小于真实新建桶目录的长度（项目桶、保留名项目桶 0- 前缀、沙箱/草稿/未归属桶）", async () => {
  const { maxNewTranscriptDirLength, resolveRunDirForWrite } = await import("../../src/projectBuckets.js");
  const dir = mkdtempSync(join(tmpdir(), "wao-b154-bound-"));
  try {
    // 临时目录下 identifyProjectFromCwd 只会给 scratch 桶，所以项目身份直接构造：
    // 走 resolveRunDirForWrite 的项目桶分支（displayName + 哈希，保留名加 "0-"）。
    const identities = [
      { kind: "project", key: "d:/work/b154-project", displayName: "b154-project" },
      { kind: "project", key: "d:/work/aux", displayName: "aux" },
      { kind: "project", key: `d:/work/${"n".repeat(40)}`, displayName: "n".repeat(40) },
      { kind: "sandbox" }, { kind: "scratch" }, { kind: "unattributed" },
    ];
    for (const identity of identities) {
      const runDir = join(dir, `runs-${identity.kind}-${identity.displayName ?? "x"}`);
      const real = resolveRunDirForWrite(runDir, identity);
      assert.ok(
        maxNewTranscriptDirLength(runDir, identity) >= real.transcriptDir.length,
        `${identity.kind}/${identity.displayName ?? "-"}：估计 ≥ 真实长度`,
      );
      if (identity.kind === "project") {
        assert.equal(real.bucket.startsWith("0-"), identity.displayName === "aux", "保留名才加 0- 前缀");
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── 真实检查为准：转录目录估不准时自动谱系撤回自己的槽（决定 0133 修正三·1）──────

// os.tmpdir() 指向别处：临时目录下的 cwd 才会被判成"项目桶"（默认被判 scratch 桶）。
async function asProjectBucketHost(fn) {
  const elsewhere = mkdtempSync(join(tmpdir(), "wao-b154-faketmp-"));
  const names = ["TEMP", "TMP", "TMPDIR"];
  const saved = Object.fromEntries(names.map((n) => [n, process.env[n]]));
  for (const n of names) process.env[n] = elsewhere;
  try {
    return await fn();
  } finally {
    for (const n of names) {
      if (saved[n] === undefined) delete process.env[n]; else process.env[n] = saved[n];
    }
    rmSync(elsewhere, { recursive: true, force: true });
  }
}

test("自动·真实检查为准：同一项目已有的长桶让预估偏小——槽写入后真实超限，撤回自己的槽、不带谱系照常派发（argv_budget），参数与显式 false 逐字节相同", async () => {
  const { identifyProjectFromCwd, productionProjectIo, PROJECT_IDENTITY_RULES_VERSION } = await import("../../src/projectIdentity.js");
  const { PROJECT_RECORD_NAME } = await import("../../src/projectBuckets.js");
  const extras = await lineageExtrasLength();
  const prepareLongBucket = (dir, repo) => {
    const identity = asProjectIdentityOf(repo);
    // 同一项目更早建出的长桶（比新桶规则的最长形状还长）：新 run 会复用它。
    const slug = `${identity.displayName}-${"x".repeat(100)}-0123abcd`;
    const bucketDir = join(dir, "projects", slug);
    mkdirSync(bucketDir, { recursive: true });
    writeFileSync(join(bucketDir, PROJECT_RECORD_NAME), JSON.stringify({
      key: identity.key, slug, displayName: identity.displayName,
      rulesVersion: PROJECT_IDENTITY_RULES_VERSION, createdAt: new Date().toISOString(), aliases: [],
    }), "utf8");
    return bucketDir;
  };
  function asProjectIdentityOf(repo) {
    const identity = identifyProjectFromCwd(repo, productionProjectIo());
    assert.equal(identity.kind, "project", "夹具：cwd 被判成项目桶");
    return identity;
  }
  await asProjectBucketHost(async () => {
    // 先在同样的长桶里量自动关闭（backend_unsupported）的总长，再标定余量：真实
    // 总长刚好超限 1 个字符，而预估（按新桶最长形状）比真实短，预判放行。
    const baseline = await scenario({}, async ({ dispatch, calls, dir, repo }) => {
      prepareLongBucket(dir, repo);
      await dispatch({ delivery: DELIVERY, backendFor: INCAPABLE, runId: PAD_RUN_A, tags: ["pad=x"] });
      return argvLen(calls[0].args);
    });
    const tags = [`pad=${"x".repeat(1 + (ARGV_MAX + 1 - extras - baseline))}`];
    let autoOffArgs;
    await scenario({}, async ({ dispatch, calls, dir, repo }) => {
      prepareLongBucket(dir, repo);
      const r = await dispatch({ delivery: DELIVERY, backendFor: INCAPABLE, runId: PAD_RUN_B, tags });
      assert.equal(r.accepted, true, "同一请求自动关闭能受理");
      assert.ok(argvLen(calls[0].args) + extras > ARGV_MAX, "夹具：加上谱系参数后真实总长超限");
      autoOffArgs = normArgs(calls[0].args, dir, PAD_RUN_B);
    });
    await scenario({}, async ({ dispatch, calls, dir, repo }) => {
      prepareLongBucket(dir, repo);
      const r = await dispatch({ delivery: DELIVERY, backendFor: CAPABLE, runId: PAD_RUN_B, tags });
      assertOrdinary(r, calls, await eventsOf(dir, r));
      assert.equal(r.continuableOff, "argv_budget");
      assert.deepEqual(slotEntries(dir), [], "写过又撤回：没有槽残留");
      assert.deepEqual(normArgs(calls[0].args, dir, PAD_RUN_B), autoOffArgs, "回退后的参数与自动关闭逐字节相同");
      assert.ok(argvLen(calls[0].args) <= ARGV_MAX);
    });
  });
});

test("自动·撤槽只动自己的那一条：撤回前槽已被别人接手（续修子运行）→ 不动对方的记录", async () => {
  const { releaseLineageFirstTurn, resolveLineageFirstTurn } = await import("../../src/application/sessionReuse.js");
  await scenario({}, async ({ dir, repo }) => {
    const material = {
      laneFingerprint: laneFingerprintOf({ backend: "claude-code", modelId: null, providerID: null, providerKey: null }),
      roleSha256: "none",
    };
    const base = { runDir: dir, workspace: proveWorkspaceRoot(repo).root, agentId: "seat", rootRunId: "run_b154_release_root", ...material };
    const first = await resolveLineageFirstTurn({ ...base, runId: "run_b154_release_root" });
    assert.equal(first.kind, "first");
    assert.deepEqual(first.claim.previousEntry, null);
    const keyHash = deriveLineageReuseKeyHash(base);
    const file = join(dir, ".lineage-reuse", `${keyHash}.json`);
    // 别人（续修子运行）接手了槽：撤回必须按内容核对、不动它。
    writeFileSync(file, JSON.stringify({ runId: "run_b154_release_child", updatedAt: Date.now() }), "utf8");
    assert.equal(await releaseLineageFirstTurn({ runDir: dir, claim: first.claim }), false);
    assert.match(readFileSync(file, "utf8"), /run_b154_release_child/);
    // 槽还是自己的：撤回成功（没有前任条目 = 删除）；再撤一次 = 无操作。
    writeFileSync(file, JSON.stringify({ runId: "run_b154_release_root", updatedAt: Date.now() }), "utf8");
    assert.equal(await releaseLineageFirstTurn({ runDir: dir, claim: first.claim }), true);
    assert.deepEqual(slotEntries(dir), []);
    assert.equal(await releaseLineageFirstTurn({ runDir: dir, claim: first.claim }), false);
  });
});

// ── worker 启动预检带上推导出的 correctable（决定 0133 修正三·2 / 第 165 批）──────

test("自动 + correctable：后端预检在带 correctable + 会话复用参数时超限、只带 correctable 能过 → 静默关闭 argv_budget；预检入参都带 correctable", async () => {
  const seen = [];
  const CORRECTABLE_BACKEND = () => ({
    supportsSessionReuse: true,
    supportsInFlightCorrection: true,
    supportsRoleContract: true,
    async preflightInvocation(_agent, task) {
      seen.push({ correctable: task.correctable === true, reuse: Boolean(task.sessionReuse) });
      if (task.correctable === true && task.sessionReuse) throw new Error("fixture: correctable + lineage args over budget");
    },
  });
  await scenario({}, async ({ dispatch, calls, dir }) => {
    // 第 165 批：correctable 由后端能力推导——不再传派发开关。
    const r = await dispatch({ delivery: DELIVERY, backendFor: CORRECTABLE_BACKEND });
    assertOrdinary(r, calls, await eventsOf(dir, r));
    assert.equal(r.continuableOff, "argv_budget");
    assert.equal(existsSync(join(dir, ".lineage-reuse")), false, "没留谱系槽");
  });
  assert.deepEqual(seen, [{ correctable: true, reuse: true }, { correctable: true, reuse: false }]);
  // 后端不声明在途纠偏：预检入参不带 correctable（与真实 spawn 一致）。
  seen.length = 0;
  const INCORRECTABLE_BACKEND = () => ({
    supportsSessionReuse: true,
    supportsRoleContract: true,
    async preflightInvocation(_agent, task) {
      seen.push({ correctable: task.correctable === true, reuse: Boolean(task.sessionReuse) });
    },
  });
  await scenario({}, async ({ dispatch, calls, dir }) => {
    const r = await dispatch({ delivery: DELIVERY, backendFor: INCORRECTABLE_BACKEND });
    assertRooted(r, calls, await eventsOf(dir, r));
  });
  assert.deepEqual(seen, [{ correctable: false, reuse: true }]);
});

test("自动 + correctable（真实 claude-code 后端，Windows .cmd 预算）：可纠偏启动能过、带谱系的可纠偏启动超限 → 静默关闭 argv_budget", { skip: process.platform !== "win32" }, async () => {
  const { composeDeliveryExecutionContract } = await import("../../src/application/roleContract.js");
  const backend = new ClaudeCodeBackend({ waoCliPath: "wao-cli-fixture" });
  const agent = { id: "seat", backend: "claude-code", binary: "fixture-claude.cmd", cwd: tmpdir() };
  const routing = { mode: "run_lineage", opaqueUuid: "00000000-0000-4000-8000-000000000000", turn: "first" };
  // 一个长度逐字符可调的路径：边界扫描的粒度是 1 个字符（比会话复用参数的字数细），找得到。
  const pathsOf = (k) => ["src", `docs/${"p".repeat(k)}`];
  const passes = async (k, withRouting) => {
    try {
      await backend.preflightInvocation(agent, {
        prompt: "do the work",
        roleContract: composeDeliveryExecutionContract({ allowedPaths: pathsOf(k) }),
        correctable: true,
        ...(withRouting ? { sessionReuse: routing } : {}),
      });
      return true;
    } catch { return false; }
  };
  let lo = 0; let hi = 12000;
  while (lo < hi) { const mid = Math.ceil((lo + hi) / 2); if (await passes(mid, false)) lo = mid; else hi = mid - 1; }
  let boundary = -1;
  for (let k = lo; k >= Math.max(0, lo - 3); k--) {
    if (await passes(k, false) && !(await passes(k, true))) { boundary = k; break; }
  }
  assert.ok(boundary >= 0, "找到只被会话复用参数顶过线的授权路径条数（可纠偏形状）");
  // 不带 correctable 时，同样的条数能过（说明这条是 correctable 参数把它推到边上的）。
  await backend.preflightInvocation(agent, {
    prompt: "do the work",
    roleContract: composeDeliveryExecutionContract({ allowedPaths: pathsOf(boundary) }),
    sessionReuse: routing,
  });
  await scenario({ binary: "fixture-claude.cmd" }, async ({ dispatch, calls, dir }) => {
    const r = await dispatch({
      delivery: { ...DELIVERY, allowedPaths: pathsOf(boundary) }, backendFor: factoryBackendFor,
      resolvedCredentials: { [TOKEN_ENV]: "fixture-oauth-value" },
    });
    assertOrdinary(r, calls, await eventsOf(dir, r));
    assert.equal(r.continuableOff, "argv_budget");
    assert.equal(existsSync(join(dir, ".lineage-reuse")), false);
  });
});

test("RunManager.start 的启动预检带上 correctable（与真实 spawn 一致）；不可纠偏运行不带", async () => {
  const { RunManager } = await import("../fixtures/runManagerWithHandle.js");
  const { readRegistry } = await import("../../src/registry.js");
  const dir = mkdtempSync(join(tmpdir(), "wao-b154-rmcorr-"));
  try {
    const registryPath = join(dir, "agents.json");
    const repo = repoDir();
    writeFileSync(registryPath, JSON.stringify({ agents: { seat: { backend: "claude-code", cwd: repo } } }), "utf8");
    const preflights = [];
    const spawns = [];
    const fakeBackend = {
      supportsRoleContract: true,
      supportsInFlightCorrection: true,
      sessionOutlivesProcess: false,
      async preflightInvocation(_agent, task) { preflights.push(task); },
      async spawn(_agent, task) {
        spawns.push(task);
        return {
          backend: "claude-code", backendSessionId: "s1", messageId: "m1", admittedSeq: 5,
          async *events() { yield { kind: "done", reason: "completed" }; },
          abort: async () => {},
          sendCorrection: async () => ({ delivered: true }),
        };
      },
      defaultBinary() { return "node"; },
      credentialEnvNames: () => [],
    };
    const manager = new RunManager({
      config: { registry: registryPath, runDir: join(dir, "runs"), defaultIsolation: "none" },
      readRegistry: async () => readRegistry(registryPath),
      transcriptDir: join(dir, "runs"),
      backendFor: () => fakeBackend,
      userEnvReader: async () => ({}),
    });
    for (const correctable of [true, false]) {
      const run = await manager.start("seat", {
        prompt: "task", runDir: join(dir, "runs"), registry: registryPath, cwd: repo, correctable,
      });
      try { await run.waitForCompletion({ pollInterval: 1 }); } catch { /* 假后端立即完成；等待出错不影响本断言 */ }
    }
    assert.equal(preflights.length, 2);
    assert.equal(preflights[0].correctable, true);
    assert.equal(preflights[1].correctable, undefined);
    assert.equal(spawns[0].correctable, true, "真实 spawn 带 correctable——预检与它一致");
    assert.equal(spawns[1].correctable, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── 派发预判的角色合同 = runner 实际交给后端的入参（决定 0133 修正三·5）──────────

test("自动·命令行预算 2：派发预判算出的角色合同，与 RunManager.start 实际交给后端预检/spawn 的入参逐字节相同（席位角色、显式车道+角色、无角色）", async () => {
  const { RunManager } = await import("../fixtures/runManagerWithHandle.js");
  const { readRegistry } = await import("../../src/registry.js");
  const SUPPLEMENT = ["- fixture supplement clause."];
  const shapes = [
    { name: "席位角色", agent: { systemPrompt: "config/roles/coder.md" }, dispatch: {}, target: undefined },
    {
      name: "显式车道+角色", agent: {}, dispatch: { resolvedLane: "opus", resolvedRole: "researcher" },
      target: { kind: "resolved", source: "explicit", agentId: "seat", laneId: "opus", roleId: "researcher", lanesSha256: "ab".repeat(32) },
    },
    { name: "无角色", agent: {}, dispatch: {}, target: undefined },
  ];
  for (const shape of shapes) {
    const dispatchSide = { preflight: [], spawn: [] };
    const startSide = { preflight: [], spawn: [] };
    const makeBackend = (sink) => ({
      supportsSessionReuse: true,
      supportsRoleContract: true,
      sessionOutlivesProcess: false,
      deliveryContractSupplement: SUPPLEMENT,
      async preflightInvocation(_agent, task) { sink.preflight.push(task.roleContract); },
      async spawn(_agent, task) {
        sink.spawn.push(task.roleContract);
        return {
          backend: "claude-code", backendSessionId: "s1", messageId: "m1", admittedSeq: 5,
          async *events() { yield { kind: "done", reason: "completed" }; },
          abort: async () => {},
        };
      },
      defaultBinary() { return "node"; },
      credentialEnvNames: () => [],
    });
    await scenario(shape.agent, async ({ dispatch, dir, repo }) => {
      // 派发侧：预判里交给后端预检的合同（第一次调用，带谱系参数）。
      await dispatch({ delivery: DELIVERY, backendFor: () => makeBackend(dispatchSide), ...shape.dispatch });
      // runner 侧：RunManager.start 用同一份 registry / 交付 / 车道+角色。
      const registryPath = join(dir, "agents.json");
      const manager = new RunManager({
        config: { registry: registryPath, runDir: join(dir, "runs"), defaultIsolation: "none" },
        readRegistry: async () => readRegistry(registryPath),
        transcriptDir: join(dir, "runs"),
        backendFor: () => makeBackend(startSide),
        userEnvReader: async () => ({}),
      });
      const run = await manager.start("seat", {
        prompt: "do the work", runDir: join(dir, "runs"), registry: registryPath, cwd: repo, isolate: true,
        delivery: { ...DELIVERY },
        ...(shape.target ? { resolvedTarget: shape.target } : {}),
      });
      try { await run.waitForCompletion({ pollInterval: 1 }); } catch { /* 假后端立即完成 */ }
    });
    assert.ok(dispatchSide.preflight.length >= 1 && typeof dispatchSide.preflight[0] === "string", `${shape.name}：派发侧拿到合同`);
    assert.equal(startSide.preflight.length, 1);
    assert.equal(dispatchSide.preflight[0], startSide.preflight[0], `${shape.name}：派发预判与 runner 预检入参逐字节相同`);
    assert.equal(startSide.spawn[0], startSide.preflight[0], `${shape.name}：预检与真实 spawn 入参相同`);
  }
});

// ── 谱系槽忙或存储故障（决定 0133 修正二·2）────────────────────────────────

function seedActiveChildSlot(dir, repo, rootRunId) {
  const keyHash = deriveLineageReuseKeyHash({
    workspace: proveWorkspaceRoot(repo).root,
    agentId: "seat",
    rootRunId,
    laneFingerprint: laneFingerprintOf({ backend: "claude-code", modelId: null, providerID: null, providerKey: null }),
    roleSha256: "none",
  });
  const slotDir = join(dir, ".lineage-reuse");
  mkdirSync(slotDir, { recursive: true });
  const file = join(slotDir, `${keyHash}.json`);
  writeFileSync(file, JSON.stringify({ runId: "run_b154_active_child", updatedAt: Date.now() }), "utf8");
  return file;
}

test("自动：谱系槽忙（同一根 runId、同一谱系键已有活跃子运行）→ 静默关闭 lineage_slot_unavailable、派发成功、不动别人的槽", async () => {
  const RUN = "run_b154_slot_busy_a";
  await scenario({}, async ({ dispatch, calls, dir, repo }) => {
    const file = seedActiveChildSlot(dir, repo, RUN);
    const before = readFileSync(file, "utf8");
    const r = await dispatch({ delivery: DELIVERY, backendFor: CAPABLE, runId: RUN });
    assertOrdinary(r, calls, await eventsOf(dir, r));
    assert.equal(r.continuableOff, "lineage_slot_unavailable");
    assert.equal(readFileSync(file, "utf8"), before, "别人的槽记录原样保留");
    assert.equal(existsSync(join(dir, ".lineage-reuse", ".locks")), false, "槽忙时不留空的 .locks 目录");
  });
});

test("自动：谱系槽存储故障（.lineage-reuse 路径被文件占住，ENOTDIR）→ 静默关闭 lineage_slot_unavailable、派发成功", async () => {
  await scenario({}, async ({ dispatch, calls, dir }) => {
    writeFileSync(join(dir, ".lineage-reuse"), "not a directory", "utf8");
    const r = await dispatch({ delivery: DELIVERY, backendFor: CAPABLE });
    assertOrdinary(r, calls, await eventsOf(dir, r));
    assert.equal(r.continuableOff, "lineage_slot_unavailable");
  });
});

test("自动：槽写入的最后一步 rename 出 EACCES → 静默关闭 lineage_slot_unavailable、派发成功、槽目录下没有任何残留（.tmp-*、锁文件、.locks）", async () => {
  const eacces = () => Object.assign(new Error("EACCES: fixture rename failure"), { code: "EACCES", syscall: "rename" });
  // TD-398：槽锁是命名管道独占锁，没有"写锁内容失败"这一形态了（旧实现的锁文件
  // 写入注入随之删除）；只剩槽条目自己的写入失败。
  await scenario({}, async ({ dispatch, calls, dir }) => {
    const r = await dispatch({ delivery: DELIVERY, backendFor: CAPABLE, lineageStore: createLineageStore(dir, { rename: async () => { throw eacces(); } }) });
    assertOrdinary(r, calls, await eventsOf(dir, r));
    assert.equal(r.continuableOff, "lineage_slot_unavailable", "rename EACCES");
    assert.equal(existsSync(join(dir, ".lineage-reuse")), false, "rename EACCES：槽目录是这次建的，失败后整条链回收");
  });
});

test("自动：只接住槽忙与槽存储错误——槽实现里的编程错误（TypeError）照常抛出，零转录零 fork", async () => {
  await scenario({}, async ({ dispatch, calls, dir }) => {
    const store = createLineageStore(dir);
    store.readEntry = async () => { throw new TypeError("fixture programming error"); };
    await assert.rejects(
      () => dispatch({ delivery: DELIVERY, backendFor: CAPABLE, lineageStore: store }),
      (e) => e instanceof TypeError && /fixture programming error/.test(e.message),
    );
    assert.equal(calls.length, 0);
    assert.deepEqual(jsonlFiles(dir), []);
  });
});

test("自动：关闭原因的判定顺序——no_workspace > override > backend_unsupported > session_reuse_unavailable > argv_budget > lineage_slot_unavailable（复合条件钉每个确切值）", async () => {
  const tags = await padTagsFor(ARGV_MAX - 10);
  const INCAPABLE_WITH_REASON = () => ({ supportsSessionReuse: false, sessionReuseUnavailableReason: () => "token_required" });
  const RUN = PAD_RUN_B;
  const cases = [
    ["no_workspace", { cwd: undefined, modelOverride: "m", backendFor: INCAPABLE_WITH_REASON }],
    ["override", { modelOverride: "m", backendFor: INCAPABLE_WITH_REASON }],
    ["override", { reasoningOverride: "high", backendFor: NOT_READY }],
    ["backend_unsupported", { backendFor: INCAPABLE_WITH_REASON, tags, busySlot: true }],
    ["session_reuse_unavailable", { backendFor: NOT_READY, tags, busySlot: true }],
    ["argv_budget", { backendFor: CAPABLE, tags, busySlot: true }],
    ["lineage_slot_unavailable", { backendFor: CAPABLE, busySlot: true }],
  ];
  for (const [expected, { busySlot, ...extra }] of cases) {
    await scenario({}, async ({ dispatch, calls, dir, repo }) => {
      const slotFile = busySlot ? seedActiveChildSlot(dir, repo, RUN) : null;
      const r = await dispatch({ delivery: DELIVERY, runId: RUN, ...extra });
      assert.equal(r.accepted, true, `${expected}：派发成功`);
      assert.equal(r.continuable, false);
      assert.equal(r.continuableOff, expected, JSON.stringify(Object.keys(extra)));
      assert.equal(argVal(calls, "--session-reuse-json"), undefined);
      if (slotFile) assert.match(readFileSync(slotFile, "utf8"), /run_b154_active_child/, "任何关闭路径都不改别人的槽");
    });
  }
});

// ── 谱系身份：相对 --cwd（决定 0133 修正二·4）──────────────────────────────

// 续修侧（`runs continue` / MCP run_continue）的工作区：对授权路径做 proveWorkspaceRoot
// 取 .root，再按谱系材料推 uuid。首轮必须与它同源，不能是 path.resolve 的结果。
function continueSideUuid(pathVariant, runId, material) {
  return deriveLineageOpaqueUuid({
    workspace: proveWorkspaceRoot(pathVariant).root, agentId: "seat", rootRunId: runId, ...material,
  });
}
async function dispatchAndReadLineage(dispatch, calls, dir, extra) {
  const r = await dispatch({ delivery: DELIVERY, backendFor: CAPABLE, ...extra });
  assertRooted(r, calls, await eventsOf(dir, r));
  return {
    r,
    routing: JSON.parse(argVal(calls, "--session-reuse-json")),
    material: JSON.parse(argVal(calls, "--reuse-material-json")),
  };
}

test("自动 + 显式：相对 --cwd 派发，谱系 opaque uuid 与续修侧（proveWorkspaceRoot 的根）重算的一致", async () => {
  for (const mode of [{}]) {
    await scenario({}, async ({ dispatch, calls, dir, repo }) => {
      const prev = process.cwd();
      process.chdir(repo);
      try {
        const { r, routing, material } = await dispatchAndReadLineage(dispatch, calls, dir, { cwd: ".", ...mode });
        assert.equal(argVal(calls, "--cwd"), ".", "runner 参数仍是原样 --cwd（HTTP 后端把它当远端提示）");
        assert.equal(routing.opaqueUuid, continueSideUuid(process.cwd(), r.runId, material), `${JSON.stringify(mode)}：与续修侧同源`);
        assert.notEqual(
          routing.opaqueUuid,
          deriveLineageOpaqueUuid({ workspace: ".", agentId: "seat", rootRunId: r.runId, ...material }),
          "没有退回原样的相对路径",
        );
      } finally {
        process.chdir(prev);
      }
    });
  }
});

test("自动 + 显式：经 junction 路径派发，谱系 opaque uuid 与续修侧（proveWorkspaceRoot 解析 junction 后的根）重算的一致", async () => {
  for (const mode of [{}]) {
    await scenario({}, async ({ dispatch, calls, dir, repo }) => {
      const link = join(dir, "repo-link");
      symlinkSync(repo, link, "junction");
      const { r, routing, material } = await dispatchAndReadLineage(dispatch, calls, dir, { cwd: link, ...mode });
      assert.equal(routing.opaqueUuid, continueSideUuid(link, r.runId, material), `${JSON.stringify(mode)}：与续修侧同源`);
      assert.equal(routing.opaqueUuid, continueSideUuid(repo, r.runId, material), "从 junction 和从真实路径续修是同一个会话");
      assert.notEqual(
        routing.opaqueUuid,
        deriveLineageOpaqueUuid({ workspace: link, agentId: "seat", rootRunId: r.runId, ...material }),
        "没有退回 path.resolve 的 junction 路径",
      );
    });
  }
});

test("自动 + 显式：目录名大小写与盘上不同的路径派发（Windows），谱系 opaque uuid 与续修侧重算的一致", { skip: process.platform !== "win32" }, async () => {
  for (const mode of [{}]) {
    await scenario({}, async ({ dispatch, calls, dir, repo }) => {
      const variant = join(dirname(repo), basename(repo).toUpperCase());
      assert.notEqual(variant, repo, "夹具：变体拼写确实与盘上不同");
      const { r, routing, material } = await dispatchAndReadLineage(dispatch, calls, dir, { cwd: variant, ...mode });
      assert.equal(routing.opaqueUuid, continueSideUuid(variant, r.runId, material), `${JSON.stringify(mode)}：与续修侧同源`);
      assert.equal(routing.opaqueUuid, continueSideUuid(repo, r.runId, material), "大小写拼写不同也是同一个会话");
    });
  }
});

test("自动：绑定的 cwd 过不了 Git 顶层证明（非 Git 目录、Git 仓的子目录）→ 静默关闭、派发成功，continuableOff=no_workspace", async () => {
  await scenario({}, async ({ dispatch, calls, dir, repo }) => {
    const plain = join(dir, "plain");
    mkdirSync(plain);
    const sub = join(repo, "sub");
    mkdirSync(sub, { recursive: true });
    for (const cwd of [plain, sub]) {
      const r = await dispatch({ delivery: DELIVERY, backendFor: CAPABLE, cwd, runId: `run_b154_nows_${basename(cwd)}` });
      assert.equal(r.accepted, true);
      assert.equal(r.continuable, false);
      assert.equal(r.continuableOff, "no_workspace", cwd);
    }
    assert.equal(existsSync(join(dir, ".lineage-reuse")), false);
  });
});

// ── 令牌只在 Windows 用户环境（决定 0133 修正二·6）────────────────────────

test("自动：令牌只在用户环境（resolvedCredentials 为空）→ 经凭据预检解析进 finalCredentials，仍然开；用户环境也没有 → 关", async () => {
  const saved = process.env[TOKEN_ENV];
  delete process.env[TOKEN_ENV];
  try {
    await scenario({}, async ({ dispatch, calls, dir }) => {
      const r = await dispatch({
        delivery: DELIVERY, backendFor: factoryBackendFor, skipCredentialCheck: false,
        userEnvReader: async (name) => (name === TOKEN_ENV ? "fixture-oauth-value" : undefined),
      });
      assertRooted(r, calls, await eventsOf(dir, r));
    });
    await scenario({}, async ({ dispatch, calls, dir }) => {
      const r = await dispatch({
        delivery: DELIVERY, backendFor: factoryBackendFor, skipCredentialCheck: false,
        userEnvReader: async () => undefined,
      });
      assertOrdinary(r, calls, await eventsOf(dir, r));
      assert.equal(r.continuableOff, "session_reuse_unavailable");
    });
  } finally {
    if (saved === undefined) delete process.env[TOKEN_ENV]; else process.env[TOKEN_ENV] = saved;
  }
});

// ── 角色合同加载错误不被吞掉（第 165 批：correctable 已无资格拒绝码）────────────

test("角色合同加载出错是硬失败：有在途通道的后端也一样（零转录零 fork）", async () => {
  await scenario({ systemPrompt: "config/roles/b154-does-not-exist.md" }, async ({ dispatch, calls, dir }) => {
    await assert.rejects(
      () => dispatch({ delivery: DELIVERY, backendFor: () => ({ supportsSessionReuse: true, supportsInFlightCorrection: true }) }),
      /role contract file is missing or unreadable/,
    );
    assert.equal(calls.length, 0);
    assert.deepEqual(jsonlFiles(dir), []);
    assert.equal(existsSync(join(dir, ".lineage-reuse")), false);
  });
});

// ── CLI ───────────────────────────────────────────────────────────────────

function makeGitRepo(dir) {
  execSync("git init", { cwd: dir, stdio: "pipe" });
  execSync("git config user.email t@t.com", { cwd: dir, stdio: "pipe" });
  execSync("git config user.name T", { cwd: dir, stdio: "pipe" });
  writeFileSync(join(dir, "README.md"), "# t\n", "utf8");
  execSync("git add README.md", { cwd: dir, stdio: "pipe" });
  execSync("git commit -m i", { cwd: dir, stdio: "pipe" });
}

async function runCli(args, config) {
  const { runCommand } = await import("../../src/commands/run.js");
  const logs = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = (...a) => logs.push(a.join(" "));
  console.error = () => {};
  try {
    await runCommand(args, config);
    return { threw: null, logs };
  } catch (e) {
    return { threw: e.message, logs };
  } finally {
    console.log = origLog;
    console.error = origErr;
  }
}

async function cliScenario(spec, serviceResult, fn) {
  const dir = mkdtempSync(join(tmpdir(), "wao-b154-cli-"));
  try {
    const repo = join(dir, "repo");
    mkdirSync(repo, { recursive: true });
    makeGitRepo(repo);
    const registryPath = join(dir, "agents.json");
    writeFileSync(registryPath, JSON.stringify({ agents: { seat: { backend: "claude-code", cwd: repo } } }), "utf8");
    const specPath = join(dir, "delivery.json");
    writeFileSync(specPath, JSON.stringify({ allowedPaths: ["src"], verificationCommands: ["node --test"], ...spec }), "utf8");
    const captured = [];
    const config = {
      registry: registryPath,
      runDir: join(dir, "runs"),
      waitTimeout: 1000,
      pollInterval: 10,
      dispatchRunFn: async (args) => {
        captured.push(args);
        return { accepted: true, runId: "run_b154_cli_fake", agentId: args.agentId, transcriptPath: join(dir, "t.jsonl"), ...serviceResult };
      },
    };
    const bg = ["seat", "--background", "--isolate", "--cwd", repo, "--delivery-spec-file", specPath, "--prompt", "do it"];
    return await fn({ config, captured, bg, dir, repo, registryPath, specPath });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("CLI 后台·自动：规格缺省 continuable → 不给服务传 continuable（交给自动判定），传能力解析器；输出回显 continuable / continuableOff", async () => {
  await cliScenario({}, { continuable: false, continuableOff: "backend_unsupported" }, async ({ config, captured, bg }) => {
    const { threw, logs } = await runCli(bg, config);
    assert.equal(threw, null);
    assert.equal(captured.length, 1);
    assert.equal("continuable" in captured[0], false, "缺省 = 自动：键不传");
    assert.equal(typeof captured[0].backendFor, "function", "自动判定靠能力解析器，恒透传");
    const out = JSON.parse(logs.join("\n"));
    assert.equal(out.continuable, false);
    assert.equal(out.continuableOff, "backend_unsupported");
  });
  await cliScenario({}, { continuable: true }, async ({ config, bg }) => {
    const { logs } = await runCli(bg, config);
    const out = JSON.parse(logs.join("\n"));
    assert.equal(out.continuable, true);
    assert.equal("continuableOff" in out, false);
  });
});

test("CLI 后台·旧开关：规格里的 continuable / correctable（任意值）明确拒绝并给迁移提示，零派发", async () => {
  for (const field of ["continuable", "correctable"]) {
    for (const bad of [true, false, "false", null, 0]) {
      await cliScenario({ [field]: bad }, {}, async ({ config, captured, bg }) => {
        const { threw } = await runCli(bg, config);
        assert.match(threw ?? "", /removed/, `${field}=${JSON.stringify(bad)} 不能让整份规格被静默接受`);
        assert.match(threw ?? "", /Remove the field/);
        assert.equal(captured.length, 0, "零派发");
      });
    }
  }
});

test("CLI 前台·旧开关：规格里的 continuable 明确拒绝（迁移提示），不是具名的 --background 拒绝", async () => {
  await cliScenario({ continuable: true }, {}, async ({ config, repo, specPath }) => {
    const { threw } = await runCli(["seat", "--isolate", "--cwd", repo, "--delivery-spec-file", specPath, "--prompt", "do it"], config);
    assert.match(threw ?? "", /removed/);
    assert.doesNotMatch(threw ?? "", /requires --background/);
  });
});

test("`runs continue --delivery-spec-file` 共用的解析器：旧 continuable 字段同样明确拒绝", async () => {
  const { loadDeliverySpec } = await import("../../src/commands/run.js");
  const dir = mkdtempSync(join(tmpdir(), "wao-b165-spec-"));
  try {
    for (const bad of ["false", null, 0, "true"]) {
      const specPath = join(dir, "spec.json");
      writeFileSync(specPath, JSON.stringify({ allowedPaths: ["src"], verificationCommands: ["node --test"], continuable: bad }), "utf8");
      await assert.rejects(
        () => loadDeliverySpec({ deliverySpecFile: specPath }),
        /Remove the field/,
        `非布尔值 ${JSON.stringify(bad)} 不被静默忽略`,
      );
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test("CLI 后台：服务回显缺失（旧形状）→ continuable 读成 false，不虚报谱系", async () => {
  await cliScenario({}, {}, async ({ config, bg }) => {
    const { logs } = await runCli(bg, config);
    const out = JSON.parse(logs.join("\n"));
    assert.equal(out.continuable, false);
    assert.equal("continuableOff" in out, false);
  });
});

// 前台带交付的 JSON 回显：假后端立刻完成；交付验证声明不可用，不跑任何命令。
async function foregroundJson(spec) {
  const dir = mkdtempSync(join(tmpdir(), "wao-b154-fg-"));
  try {
    const repo = join(dir, "repo");
    mkdirSync(repo, { recursive: true });
    makeGitRepo(repo);
    const registryPath = join(dir, "agents.json");
    writeFileSync(registryPath, JSON.stringify({ agents: { seat: { backend: "claude-code", cwd: repo } } }), "utf8");
    const specPath = join(dir, "delivery.json");
    writeFileSync(specPath, JSON.stringify({ allowedPaths: ["src"], verificationUnavailableReason: "test fixture", ...spec }), "utf8");
    const fakeBackend = {
      supportsRoleContract: true,
      sessionOutlivesProcess: false,
      async spawn() {
        return {
          backend: "claude-code", backendSessionId: "s1", messageId: "m1", admittedSeq: 5,
          async *events() { yield { kind: "done", reason: "completed" }; },
          abort: async () => {},
        };
      },
      defaultBinary() { return "node"; },
      credentialEnvNames: () => [],
    };
    const config = {
      registry: registryPath, runDir: join(dir, "runs"), waitTimeout: 5000, pollInterval: 10,
      backendFor: () => fakeBackend, userEnvReader: async () => ({}),
    };
    const { threw, logs } = await runCli(
      ["seat", "--isolate", "--cwd", repo, "--delivery-spec-file", specPath, "--prompt", "do it", "--format", "json"],
      config,
    );
    return { threw, out: threw ? null : JSON.parse(logs.join("\n")) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("CLI 前台：带交付 → JSON 回显 continuable:false + continuableOff:foreground（前台不能建谱系）", async () => {
  const auto = await foregroundJson({});
  assert.equal(auto.threw, null);
  assert.equal(auto.out.continuable, false);
  assert.equal(auto.out.continuableOff, "foreground");
});
