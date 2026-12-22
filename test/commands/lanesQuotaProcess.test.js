// test/commands/lanesQuotaProcess.test.js
//
// 第 220 批（TD-408 第一刀）：`wao lanes --quota` 端到端。真实的工厂
// （quotaReaderFor）、真实的 codex 后端（readQuota / quotaContext）、真实的缓存与
// 读取服务（collectLaneQuota）、真实的子进程——唯一的替身是 codex 可执行文件：
// 车道条目的 binary / prependArgs 指向假 app-server
// （test/codexAppServerFake.helper.mjs）。不注入读取器，所以"只读一次"是按假
// app-server 的启动次数数出来的。绝不启动真实 codex、绝不联网、不读真实的
// Windows 用户环境（经 config.laneQuota.userEnvReader 缝给空的读器）。
//
// 第 220 批修正轮补钉：相对路径 CODEX_HOME 按各车道 cwd 解析（两个作用域）、
// 只有缓存键相同才标共用、车道 env 的凭据形状键与派发同一道检查（credential_rejected）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { lanesCommand } from "../../src/commands/lanes.js";
import { createQuotaCache } from "../../src/application/laneQuota.js";
import { WAO_VERSION } from "../../src/version.js";

const FAKE_HELPER = join(dirname(fileURLToPath(import.meta.url)), "..", "codexAppServerFake.helper.mjs");

function cleanupDir(dir) {
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
}

const unrated = () => ({ stars: null, basis: null });
const traitWithPool = (quotaPool) => ({
  ratings: {
    research: unrated(), code: unrated(), review: unrated(), design: unrated(),
    longHorizon: unrated(), writing: unrated(), visual: unrated(),
  },
  ratedAgainst: null,
  cost: "按量计费",
  caveats: [],
  contextWindow: { tokens: 1000000, source: "official（测试）" },
  multimodal: { image: true, video: false, source: "official" },
  quotaPool,
});

/** 夹具：sol、astra（codex，车道入口 = 假 app-server）与 other（zcode）。
 *  laneEnv/laneCwd：按车道造环境变量与工作目录（相对路径 CODEX_HOME 的用例用）。
 *  privateAgent=true：注册表 agents 另带自包含条目 solo（codex，同一个假
 *  app-server；不在 lanes.json 车道表——287 批的私有车道）。 */
function makeEnv({ mode = "ok", wired = ["sol", "astra"], laneEnv = () => ({}), laneCwd = () => null, privateAgent = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "wao-lanes-quota-e2e-"));
  mkdirSync(join(dir, "runs"), { recursive: true });
  const logPath = join(dir, "fake-app-server.log");
  writeFileSync(join(dir, "lanes.json"), JSON.stringify({
    schema: 2,
    lanes: [
      { id: "sol", backend: "codex", model: { id: "gpt-test-sol" }, reasoning: { effort: "high" }, aliases: {} },
      { id: "astra", backend: "codex", model: { id: "gpt-test-astra" }, reasoning: { effort: "medium" }, aliases: {} },
      { id: "other", backend: "zcode", model: { id: "p1/m1" }, reasoning: { effort: "max" }, aliases: {} },
    ],
  }), "utf8");
  const laneOverrides = {};
  for (const id of wired) {
    laneOverrides[id] = {
      cwd: laneCwd(id, dir) ?? dir,
      binary: process.execPath,
      prependArgs: [FAKE_HELPER],
      env: { FAKE_APP_SERVER_MODE: mode, FAKE_APP_SERVER_LOG: logPath, ...laneEnv(id, dir) },
    };
  }
  laneOverrides.other = { binary: "C:/wao-test-zcode/zcode.cjs", cwd: dir };
  writeFileSync(join(dir, "agents.json"), JSON.stringify({
    laneOverrides,
    ...(privateAgent ? {
      agents: {
        solo: {
          backend: "codex", cwd: dir, binary: process.execPath, prependArgs: [FAKE_HELPER],
          model: { id: "m-fake" },
          env: { FAKE_APP_SERVER_MODE: mode, FAKE_APP_SERVER_LOG: logPath },
        },
      },
    } : {}),
  }), "utf8");
  const traitsResult = {
    state: "ok", path: join(dir, "traits.json"), sha256: "b".repeat(64),
    scale: { "5": "最强", "4": "强", "3": "堪用", "2": "弱", "1": "不适合" },
    costTierScale: null, ownerRules: [], observations: [],
    traits: { sol: traitWithPool("codex 订阅"), astra: traitWithPool("codex 订阅"), other: traitWithPool("GLM Coding Plan") },
    invalidIds: [], issues: [],
  };
  return {
    dir,
    logPath,
    // 每个夹具自己的缓存；空的读器 = 不读真实的 Windows 用户环境。
    laneQuota: { cache: createQuotaCache(), userEnvReader: async () => undefined },
    config: {
      registry: join(dir, "agents.json"), runDir: join(dir, "runs"),
      loadLanesConfigFn: () => ({
        ok: true, path: join(dir, "lanes.json"), sha256: "a".repeat(64),
        lanes: JSON.parse(readFileSync(join(dir, "lanes.json"), "utf8")).lanes, issues: [], rolesHint: [],
      }),
      readLaneTraitsFn: () => traitsResult,
    },
  };
}

async function runLanes(env, args) {
  const chunks = [];
  const origLog = console.log;
  console.log = (...a) => { chunks.push(a.join(" ")); };
  const prevExit = process.exitCode;
  process.exitCode = undefined;
  let exitCode;
  try {
    await lanesCommand(
      ["--registry", join(env.dir, "agents.json"), "--run-dir", join(env.dir, "runs"), ...args],
      { ...env.config, laneQuota: env.laneQuota },
    );
  } finally {
    exitCode = process.exitCode;
    process.exitCode = prevExit;
    console.log = origLog;
  }
  const text = chunks.join("\n");
  return { text, payload: args.includes("--json") ? JSON.parse(text) : null, exitCode };
}

/** 假 app-server 的日志：启动元数据行与它收到的请求行。 */
function fakeLog(env) {
  if (!existsSync(env.logPath)) return { starts: [], requests: [] };
  const lines = readFileSync(env.logPath, "utf8").split("\n").filter(Boolean);
  return {
    starts: lines.filter((l) => l.startsWith("#start ")).map((l) => JSON.parse(l.slice("#start ".length))),
    requests: lines.filter((l) => !l.startsWith("#start ")).map((l) => JSON.parse(l)),
  };
}

const quotaLineOf = (text, laneId) => {
  // 344 批起额度行住在详情视图（wao lanes <车道>）——按车道标题行切块。
  const block = text.split(`lane ${laneId} — `)[1]?.split("\nlane ")[0] ?? "";
  const lines = block.split("\n");
  const at = lines.findIndex((l) => l === "  额度:" || l.startsWith("  额度: "));
  assert.ok(at >= 0, `车道 ${laneId} 有额度行`);
  if (lines[at] !== "  额度:") return lines[at].slice("  额度: ".length);
  const segs = [];
  for (let i = at + 1; i < lines.length && lines[i].startsWith("    "); i++) segs.push(lines[i].slice(4));
  return segs.join("");
};

test("端到端：wao lanes（缺省即读额度）读 codex 额度——sol、astra 只起一次假 app-server，详情视图都显示并注明共用", async () => {
  const env = makeEnv();
  try {
    await runLanes(env, []);
    const { starts, requests } = fakeLog(env);
    assert.equal(starts.length, 1, "sol、astra 共用一份额度：假 app-server 只被拉起一次");
    assert.deepEqual(starts[0].argv, ["app-server"], "车道入口之后恰一个 app-server 子命令");
    assert.deepEqual(requests.map((r) => r.method), ["initialize", "initialized", "account/rateLimits/read"],
      "握手序列恰三条");
    assert.deepEqual(requests[0], { id: 1, method: "initialize", params: { clientInfo: { name: "wao", version: WAO_VERSION } } });
    assert.deepEqual(requests[2], { id: 2, method: "account/rateLimits/read", params: { excludeResetCreditDetails: true } });
    assert.ok(!requests.some((r) => /consume/.test(JSON.stringify(r))), "请求序列里从未出现 consume");

    const first = await runLanes(env, []);
    assert.equal(fakeLog(env).starts.length, 1, "一屏与详情复用同一份读数，不再起进程");
    const sol = quotaLineOf(await runLanes(env, ["sol"]).then((r) => r.text), "sol");
    const astra = quotaLineOf(await runLanes(env, ["astra"]).then((r) => r.text), "astra");
    assert.match(sol, /^读于 \d{4}-\d{2}-\d{2} \d{2}:\d{2}；Codex: 5 小时 已用 37%（重置 \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC[+-]\d{2}:\d{2}），每周 已用 81%（重置 \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC[+-]\d{2}:\d{2}）/);
    assert.ok(sol.includes("；Code Review: 窗口长度未知 已用 0%（重置时间未知）"), "每个额度项都列出");
    assert.ok(sol.includes("；重置券 2 张；可正常用量: 是"), "重置券与可正常用量");
    assert.ok(sol.endsWith("；与 astra 共用") && astra.endsWith("；与 sol 共用"), "两条都注明共用");
    assert.equal(sol.replace(/；与 astra 共用$/, ""), astra.replace(/；与 sol 共用$/, ""), "两条显示同样的额度内容");
    assert.equal(quotaLineOf(await runLanes(env, ["other"]).then((r) => r.text), "other"), "无数据源", "非 codex 车道无数据源");
    for (const text of [first.text, sol, astra]) {
      for (const sentinel of ["acct-FAKE_ACCOUNT_SENTINEL", "FAKE_UPSELL_SENTINEL", "accountId", "rateLimitUpsell"]) {
        assert.ok(!text.includes(sentinel), `文本输出不带 ${sentinel}`);
      }
    }

    // --json：读数在注入的进程内缓存里（10 分钟内），不再起进程。
    const second = await runLanes(env, ["--json"]);
    assert.equal(fakeLog(env).starts.length, 1, "缓存命中——不再起子进程");
    const byId = Object.fromEntries(second.payload.lanes.map((r) => [r.id, r.quota]));
    assert.equal(byId.sol.status, "ok");
    assert.deepEqual(byId.astra, byId.sol, "共用额度池的两条车道是同一份读数");
    assert.equal(byId.sol.source, "codex-app-server");
    assert.equal(byId.sol.limits[0].limitId, "codex");
    assert.equal(byId.sol.resetCredits, 2);
    assert.equal(byId.other.status, "no_source", "非 codex 车道无数据源");
    const serialized = JSON.stringify(second.payload);
    for (const sentinel of ["acct-FAKE_ACCOUNT_SENTINEL", "FAKE_UPSELL_SENTINEL", "accountId", "rateLimitUpsell"]) {
      assert.ok(!serialized.includes(sentinel), `--json 输出不带 ${sentinel}`);
    }
    assert.equal(first.exitCode, undefined);
    assert.equal(second.exitCode, undefined);
  } finally { cleanupDir(env.dir); }
});

test("端到端：两条 codex 车道的 CODEX_HOME 不同 → 分开读，各起一次、各用各的登录作用域", async () => {
  const env = makeEnv({
    laneEnv: (id, dir) => ({ CODEX_HOME: join(dir, id === "sol" ? "home-a" : "home-b") }),
  });
  try {
    const { text } = await runLanes(env, ["sol"]);
    const { starts } = fakeLog(env);
    assert.equal(starts.length, 2, "两个登录作用域各读一次");
    assert.deepEqual(
      starts.map((s) => s.codexHome).sort(),
      [join(env.dir, "home-a"), join(env.dir, "home-b")].sort(),
      "每次读取的子进程用的是各自车道的 CODEX_HOME",
    );
    assert.ok(!quotaLineOf(text, "sol").includes("共用"), "读的是两份：sol 详情不标共用（画像里同一个额度池也不标）");
  } finally { cleanupDir(env.dir); }
});

test("端到端：相对路径 CODEX_HOME + 两条车道 cwd 不同 → 各按自己的 cwd 解析，分开读、不标共用", async () => {
  const laneCwds = {};
  const env = makeEnv({
    laneEnv: () => ({ CODEX_HOME: "codex-home" }),
    laneCwd: (id, dir) => {
      const cwd = join(dir, `lane-${id}`);
      mkdirSync(cwd, { recursive: true });
      laneCwds[id] = cwd;
      return cwd;
    },
  });
  try {
    const { text } = await runLanes(env, ["sol"]);
    const { starts } = fakeLog(env);
    assert.equal(starts.length, 2, "同一条相对路径落在两个车道目录上：两个作用域，各读一次");
    assert.deepEqual(starts.map((s) => s.cwd).sort(), [laneCwds.sol, laneCwds.astra].sort(),
      "子进程 cwd = 车道 cwd（缓存键按它解析相对路径）");
    for (const start of starts) assert.equal(start.codexHome, "codex-home", "子进程收到的仍是那条相对路径");
    assert.ok(!quotaLineOf(text, "sol").includes("共用"), "各读各的：不标共用");
  } finally { cleanupDir(env.dir); }
});

test("端到端：车道 env 带凭据形状的键 → 读取失败（credential_rejected），不起子进程；别的车道照常", async () => {
  const env = makeEnv({ laneEnv: (id) => (id === "sol" ? { OPENAI_API_KEY: "test-secret-value" } : {}) });
  try {
    const { text, exitCode } = await runLanes(env, ["sol"]);
    assert.equal(quotaLineOf(text, "sol"), "读取失败（credential_rejected）",
      "与派发同一道检查；没起读取进程，也就没有缓存键——不标共用");
    assert.match(quotaLineOf(await runLanes(env, ["astra"]).then((r) => r.text), "astra"), /^读于 \d{4}-\d{2}-\d{2} \d{2}:\d{2}/, "另一条车道照常读到");
    assert.equal(fakeLog(env).starts.length, 1, "只有 astra 起了子进程");
    assert.ok(!text.includes("test-secret-value"), "凭据值不外泄");
    assert.equal(exitCode, undefined, "读失败不改退出码");
  } finally { cleanupDir(env.dir); }
});

test("端到端：读失败（JSON-RPC 错误）→ 两条都写读取失败（原因码），只试一次，退出码不变、原文不外泄", async () => {
  const env = makeEnv({ mode: "rpc_error" });
  try {
    const { text, exitCode } = await runLanes(env, ["sol"]);
    assert.equal(quotaLineOf(text, "sol"), "读取失败（rpc_error）；与 astra 共用", "详情视图读失败写原因码与共用注记（读取时有缓存键）");
    assert.equal(quotaLineOf(await runLanes(env, ["astra"]).then((r) => r.text), "astra"), "读取失败（rpc_error）；与 sol 共用");
    assert.equal(fakeLog(env).starts.length, 2, "同一条命令内并发只试一次（失败不缓存——第二次命令重查再试一次）");
    assert.ok(!text.includes("FAKE_RAW_ERROR_TEXT"), "错误原文不进输出");
    assert.equal(exitCode, undefined, "读失败不改退出码");
  } finally { cleanupDir(env.dir); }
});

test("端到端：codex 车道未接线 → 不起任何子进程（缺省读额度也不读未接线车道）", async () => {
  const unwired = makeEnv({ wired: [] });
  try {
    const asJson = await runLanes(unwired, ["--quota", "--json"]);
    assert.equal(existsSync(unwired.logPath), false, "未接线的 codex 车道不起进程");
    for (const row of asJson.payload.lanes) {
      assert.deepEqual(Object.keys(row.quota),
        ["status", "reasonCode", "limits", "resetCredits", "ordinaryUsageAllowed", "balances", "observedAt", "source"]);
    }
    assert.ok(asJson.payload.lanes.every((row) => row.quota.status === "no_source"));
    const asText = await runLanes(unwired, ["sol"]);
    assert.equal(quotaLineOf(asText.text, "sol"), "无数据源（车道未启用或条目无效，不读）",
      "未接线 = 没有读数、没有缓存键，也不标共用");
    assert.equal(existsSync(unwired.logPath), false);
  } finally { cleanupDir(unwired.dir); }
});

test("端到端：注册表自包含条目（私有车道）也走真实工厂读额度——与同登录的车道共用一次读取，详情视图与 --json 都如实标注", async () => {
  const env = makeEnv({ privateAgent: true });
  try {
    await runLanes(env, ["sol"]);
    // solo 与 sol、astra 同一个假 app-server 入口、同一个默认登录作用域：共用一份读数。
    assert.equal(fakeLog(env).starts.length, 1, "私有车道与车道共用同一份登录：仍只起一次假 app-server");
    const soloText = await runLanes(env, ["solo"]).then((r) => r.text);
    assert.match(soloText, /^wao lanes solo — 车道详情/m, "详情标题");
    assert.ok(soloText.includes("  solo — codex · m-fake · provider null · effort null"), "身份行（自包含条目无车道表四轴，model.id 如实）");
    assert.match(soloText, /^    认证: 无匹配记录；就绪: /m, "认证/就绪行");
    assert.match(soloText, /^    额度: 读于 \d{4}-\d{2}-\d{2} \d{2}:\d{2}；.+；与 sol、astra 共用$/m,
      "额度行与车道同一份读数，并注明与谁共用");

    const second = await runLanes(env, ["--json"]);
    assert.deepEqual(second.payload.registryLanes.map((r) => r.id), ["solo"]);
    const soloQuota = second.payload.registryLanes[0].quota;
    assert.equal(soloQuota.status, "ok");
    assert.equal(soloQuota.source, "codex-app-server");
    const solQuota = second.payload.lanes.find((r) => r.id === "sol").quota;
    assert.deepEqual(soloQuota, solQuota, "私有车道与车道拿到同一份读数（JSON 各自序列化，比内容）");
  } finally { cleanupDir(env.dir); }
});
