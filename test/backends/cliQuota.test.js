// 走命令行的额度来源（src/backends/cliQuota.js，antigravity-cli / claude-code）。子进程是真 node 跑
// 一段假命令，不起真 agy / claude；输出取自 2026-12-13 的真实应答。
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";

import { AntigravityCliBackend, projectAntigravityUsage } from "../../src/backends/antigravityCli.js";
import { ClaudeCodeBackend, projectClaudeRateLimit } from "../../src/backends/claudeCode.js";
import { quotaReadingFailed } from "../../src/backends/quotaRead.js";
import { createEnvResolver } from "../../src/application/credentialReadiness.js";

const OBSERVED_AT = "2026-12-13T09:00:00.000Z";
const SENTINEL = "wao-quota-claude-token-sentinel";
const win = (windowMins, usedPercent, resetsAt) => ({ windowMins, usedPercent, resetsAt, nextRegen: null });

const USAGE = { status: "SUCCESS", command: { name: "usage", data: { groups: [
  { name: "Gemini Models", buckets: [
    { id: "gemini-weekly", window: "weekly", remaining_fraction: 0.5083509683609009, reset_time: "2026-12-17T12:25:42Z" },
    { id: "gemini-5h", window: "5h", remaining_fraction: 1 },
  ] },
  { name: "Claude and GPT models", buckets: [{ id: "3p-weekly", window: "weekly", remaining_fraction: 1 }] },
] } } };
const rateLimit = (over = {}) => `${JSON.stringify({ type: "system" })}\n${JSON.stringify({ type: "rate_limit_event", rate_limit_info: {
  status: "allowed", resetsAt: 1797175800, rateLimitType: "five_hour",
  unifiedWindows: { five_hour: { utilization: 0.04, resetsAt: 1797175800 }, seven_day: { utilization: 0.55, resetsAt: 1797512400 } },
  ...over,
} })}\n`;

/** 起假命令读一次，并带回子进程的参数、环境与进程对象。 */
async function read(backend, script, { timeoutMs = 10_000, token = SENTINEL } = {}) {
  const agent = { backend: backend instanceof ClaudeCodeBackend ? "claude-code" : "antigravity-cli", cwd: process.cwd(), binary: process.execPath, prependArgs: ["-e", script, "--"] };
  const spawned = [];
  const spawn = backend._spawnFn;
  backend._spawnFn = (binary, args, opts) => { const child = spawn(binary, args, opts); spawned.push({ args, opts, child }); return child; };
  const context = await backend.quotaContext(agent, { resolver: createEnvResolver(async () => token) });
  const reading = await backend.readQuota(agent, { context, timeoutMs, now: () => Date.parse(OBSERVED_AT) });
  return { reading, context, ...spawned[0] };
}
const print = (text) => `process.stdin.resume().on("end",()=>process.stdout.write(${JSON.stringify(text)}))`;

test("agy：usage --json 的 Gemini 额度；三条车道同一作用域；命令正常退出", async () => {
  const { reading, context, args, child } = await read(new AntigravityCliBackend(), print(JSON.stringify(USAGE)));
  assert.deepEqual(args.slice(-2), ["usage", "--json"]);
  assert.equal(child.exitCode, 0);
  assert.equal(context.scopeKey, "antigravity:gemini");
  assert.deepEqual(reading, {
    status: "ok", reasonCode: null,
    limits: [{ limitId: null, limitName: null, windows: [win(10080, 49.2, 1797510342), win(300, 0, null)] }],
    resetCredits: null, ordinaryUsageAllowed: null, balances: [], observedAt: OBSERVED_AT, source: "antigravity-usage",
  });
});

test("claude：最小 haiku 调用，不读用户设置，一次性配置目录读完即删；作用域不含令牌", async (t) => {
  const saved = process.env.CLAUDE_CODE_OAUTH_TOKEN;
  process.env.CLAUDE_CODE_OAUTH_TOKEN = SENTINEL;
  t.after(() => { if (saved === undefined) delete process.env.CLAUDE_CODE_OAUTH_TOKEN; else process.env.CLAUDE_CODE_OAUTH_TOKEN = saved; });
  const { reading, context, args, opts } = await read(new ClaudeCodeBackend(), print(rateLimit()));
  assert.ok(args.includes("haiku") && args.includes("--setting-sources="));
  assert.match(opts.env.CLAUDE_CONFIG_DIR, /wao-claude-oauth-/);
  assert.equal(existsSync(opts.env.CLAUDE_CONFIG_DIR), false);
  assert.ok(!context.scopeKey.includes(SENTINEL) && !JSON.stringify(reading).includes(SENTINEL));
  assert.deepEqual([reading.status, reading.source, reading.ordinaryUsageAllowed, reading.limits],
    ["ok", "claude-rate-limit-event", true, [{ limitId: null, limitName: null, windows: [win(300, 4, 1797175800), win(10080, 55, 1797512400)] }]]);
});

test("claude：没有长期令牌就没有数据源，不复制登录凭据", async (t) => {
  const saved = process.env.CLAUDE_CODE_OAUTH_TOKEN;
  delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
  t.after(() => { if (saved !== undefined) process.env.CLAUDE_CODE_OAUTH_TOKEN = saved; });
  const context = await new ClaudeCodeBackend().quotaContext({ backend: "claude-code", cwd: process.cwd() },
    { resolver: createEnvResolver(async () => undefined) });
  assert.deepEqual(context, { ok: false, reasonCode: "credential_missing" });
});

test("投影：按模型另计的周额度单列并带名字；rejected = 现在不能正常用；没有事件就抛", () => {
  const facts = projectClaudeRateLimit(rateLimit({
    status: "rejected", unifiedWindows: { five_hour: { utilization: 1, resetsAt: 9 }, seven_day_opus: { utilization: 0.2 } },
  }));
  assert.deepEqual(facts, {
    ordinaryUsageAllowed: false,
    limits: [
      { limitId: null, limitName: null, windows: [win(300, 100, 9)] },
      { limitId: null, limitName: "seven_day_opus", windows: [win(10080, 20, null)] },
    ],
  });
  const unknown = projectClaudeRateLimit(rateLimit({ status: "new-word", unifiedWindows: { seven_day_opus: { utilization: 0.2 } } }));
  assert.deepEqual([unknown.ordinaryUsageAllowed, unknown.limits.map((l) => l.limitName)], [null, ["seven_day_opus"]], "不认识的状态不猜；没有主窗口就不留空项");
  assert.throws(() => projectClaudeRateLimit('{"type":"result"}'));
  assert.equal(projectAntigravityUsage(JSON.stringify(USAGE)).limits[0].windows.length, 2, "Claude / GPT 的额度不算");
});

test("读不到：不应答、起不来、坏输出、超长输出各归原因码，子进程都结束", async () => {
  for (const [label, script, reasonCode, opts] of [
    ["不应答", "setTimeout(()=>{},600000)", "timeout", { timeoutMs: 500 }],
    ["坏输出", print("RAW not json"), "unexpected_shape"],
    ["没有 Gemini 额度", print(JSON.stringify({ command: { data: { groups: [] } } })), "unexpected_shape"],
    ["超长输出", 'setInterval(()=>process.stdout.write("x".repeat(300000)),5)', "unexpected_shape"],
  ]) {
    const { reading, child } = await read(new AntigravityCliBackend(), script, opts);
    assert.deepEqual(reading, quotaReadingFailed(reasonCode, OBSERVED_AT, "antigravity-usage"), label);
    assert.ok(child.exitCode !== null || child.signalCode !== null, `${label}：子进程已结束`);
  }
  const backend = new AntigravityCliBackend();
  const agent = { backend: "antigravity-cli", cwd: process.cwd(), binary: "D:/wao-no-such/agy.exe" };
  const reading = await backend.readQuota(agent, { context: { cwd: agent.cwd, childEnv: {} }, now: () => Date.parse(OBSERVED_AT) });
  assert.deepEqual(reading, quotaReadingFailed("spawn_failed", OBSERVED_AT, "antigravity-usage"));
});
