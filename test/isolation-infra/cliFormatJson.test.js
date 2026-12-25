// cliFormatJson.test.js
//
// TD-86（D2 A1）：剩余 7 个子命令的 `--format json` 机器可读输出。
//
// 背景：registry validate/check、runs list/summary/grep、wao decision list、
// wao handoff read 里 6 个此前接受 `--format json` 但静默输出纯文本（flag 被吞）；
// `wao handoff read` 未找到时已输出 JSON `{found:false}`，但找到时输出裸 markdown。
// 本文件用 spawn 级 CLI 测试锁定 JSON 契约（JSON.parse(stdout) 必须成功 + 代表字段），
// 并为 `wao decision list` / `wao handoff read` 补 CLI 级 text 路径守卫（其余 5 个
// 命令已有 CLI 级 text 测试：test/runs.test.js 与 test/isolation-infra/cli-*.test.js）。
//
// 子进程注入 WAO_SKIP_VERSION_GUARD=1（与 _cliTestHelpers.mjs 的 runCliOnPathNode 同一
// 自包含模式），验证的是 CLI 渲染行为本身，不是 version guard。

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

/**
 * spawn 级跑 repo 的 src/cli.js（guard 豁免注入），返回 {status, stdout, stderr}。
 * 用异步 spawn（不是 spawnSync）：spawnSync 会阻塞本进程事件循环。
 */
async function runCli(args, { timeout = 60_000 } = {}) {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, ["src/cli.js", ...args], {
      cwd: ROOT,
      env: { ...process.env, WAO_SKIP_VERSION_GUARD: "1" },
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      rejectRun(new Error(`runCli timeout after ${timeout}ms: ${args.join(" ")}`));
    }, timeout);
    child.stdout.on("data", (c) => { stdout += c; });
    child.stderr.on("data", (c) => { stderr += c; });
    child.on("error", (err) => { clearTimeout(timer); rejectRun(err); });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolveRun({ status: code, stdout, stderr });
    });
  });
}

function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function cleanupDir(dir) {
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
}

/** 写一个 run transcript（与 runs.test.js 的 writeJsonl 同构）。 */
function writeRunTranscript(dir, runId, events) {
  const lines = events.map((e) => JSON.stringify({ runId, agentId: "test", ...e }));
  writeFileSync(join(dir, `${runId}.jsonl`), lines.join("\n") + "\n", "utf8");
}

// =====================================================================
// TD-86 A1-1: registry validate
// =====================================================================

test("TD-86: registry validate --format json 输出 {checked,valid,agents}，维持 invalid → exit 1 契约", async () => {
  const dir = makeTempDir("wao-fmt-validate-");
  try {
    const registryPath = join(dir, "agents.json");
    writeFileSync(registryPath, JSON.stringify({
      agents: {
        coder_low: { backend: "claude-code", cwd: dir, model: { id: "deepseek-v4-flash" } },
        coder_mm: { backend: "deepseek-acp", cwd: dir, credentialEnv: "DSH_TEST_TOKEN", tokenBudget: 100000 },
        bad_worker: { backend: "claude-code", model: { id: "x" } }, // 缺 cwd → issue
      },
    }), "utf8");

    // R23-C §5 隔离：advisory 会读本机真实 runs/reliability-summary.json（主仓有、
    // worktree 无）——传空 run-dir 让 fixture 测试不依赖仓库台账状态。
    const r = await runCli(["registry", "validate", "--registry", registryPath, "--run-dir", join(dir, "runs-none"), "--format", "json"]);
    assert.equal(r.status, 1, "JSON 模式维持 exit code 契约（invalid → exit 1）");
    const parsed = JSON.parse(r.stdout);
    assert.equal(parsed.checked, 3, "checked = 处理的 agent 数");
    assert.equal(parsed.valid, false, "含错误条目 → valid:false");
    assert.ok(Array.isArray(parsed.agents), "agents 是数组");

    const low = parsed.agents.find((a) => a.id === "coder_low");
    assert.equal(low.ok, true, "合法 claude-code agent → ok:true");
    assert.deepEqual(low.issues, [], "无 issue");
    assert.deepEqual(low.warnings, [], "无 warning");

    // TD-87 的 tokenBudget 静默无效陷阱 → warnings 字段承载（非阻塞）
    const mm = parsed.agents.find((a) => a.id === "coder_mm");
    assert.equal(mm.ok, true);
    assert.deepEqual(mm.warnings, []);

    const bad = parsed.agents.find((a) => a.id === "bad_worker");
    assert.equal(bad.ok, false, "缺 cwd → ok:false");
    assert.ok(bad.issues.some((i) => /missing cwd/i.test(i)), "issues 含 missing cwd");
  } finally {
    cleanupDir(dir);
  }
});

// =====================================================================
// 初次安装毛刺修: registry validate——注册表文件不存在（ENOENT，首次安装初态）
// 不外抛裸异常栈：text 给 onboarding 提示、json 出 {checked:0,valid:false,
// agents:[],issues:[…],infos:[]}，两种模式都维持 invalid → exit 1。
// =====================================================================

test("初次安装毛刺修: registry validate 缺注册表文件（ENOENT）——json 结构化提示 + text onboarding 提示，exit 1、零异常栈", async () => {
  const dir = makeTempDir("wao-fmt-validate-enoent-");
  try {
    const missingPath = join(dir, "agents.json"); // 从不创建——首次安装的初态形状
    const rj = await runCli(["registry", "validate", "--registry", missingPath, "--run-dir", join(dir, "runs-none"), "--format", "json"]);
    assert.equal(rj.status, 1, "JSON 模式维持 exit code 契约（invalid → exit 1）");
    const parsed = JSON.parse(rj.stdout);
    assert.deepEqual(
      { checked: parsed.checked, valid: parsed.valid, agents: parsed.agents, infos: parsed.infos },
      { checked: 0, valid: false, agents: [], infos: [] },
      "JSON 契约：空校验 + valid:false（字段集不变）",
    );
    assert.equal(parsed.issues.length, 1, "恰好一条 issue");
    assert.match(parsed.issues[0], /未找到注册表文件（ENOENT）/, "issue 点名 ENOENT 初态");
    assert.match(parsed.issues[0], /npm run cli -- wao onboarding --agent <id> --apply/, "可行动的 onboarding 提示在场");
    assert.ok(!rj.stdout.includes("\n    at "), "不暴露异常栈");

    const rt = await runCli(["registry", "validate", "--registry", missingPath, "--run-dir", join(dir, "runs-none")]);
    assert.equal(rt.status, 1, "text 模式同样 exit 1");
    assert.match(rt.stdout, /✖ 未找到注册表文件（/);
    assert.match(rt.stdout, /如为首次安装，请先运行：npm run cli -- wao onboarding --agent <id> --apply/);
    assert.ok(!rt.stdout.includes("ENOENT: no such file or directory, open"), "裸系统异常文案不外抛");
    assert.ok(!rt.stdout.includes("\n    at "), "不暴露异常栈");
  } finally {
    cleanupDir(dir);
  }
});

// =====================================================================
// TD-317: registry validate——非法键名条目绝不回显键名。
// 键名是磁盘上的不可信数据（可含敏感串/换行，换行在文本模式可伪造一行）；
// 非法条目以 agents 内 1 起序号指代（JSON: id:null + position；text: ✖ #<序号>），
// 合法条目输出不变（无 position 字段）。
// =====================================================================

test("TD-317: registry validate——非法键名条目 text/json 整段输出零回显，按序号指代，合法条目不变，exit 1", async () => {
  const dir = makeTempDir("wao-fmt-validate-noecho-");
  try {
    const registryPath = join(dir, "agents.json");
    // 非法键名（含换行，可伪造一行）放第 1 位；合法条目第 2 位。
    writeFileSync(registryPath, JSON.stringify({
      agents: {
        "SECRET_SENTINEL\n[FAIL] forged": { backend: "claude-code", cwd: dir, model: { id: "x" } },
        good_worker: { backend: "claude-code", cwd: dir, model: { id: "x" } },
      },
    }), "utf8");

    // JSON 模式：整段原文不含哨兵串与载荷；非法条目 id:null + position；合法条目照常。
    const rj = await runCli(["registry", "validate", "--registry", registryPath, "--run-dir", join(dir, "runs-none"), "--format", "json"]);
    assert.equal(rj.status, 1, "非法键名条目 → invalid → exit 1 契约不变");
    assert.ok(!rj.stdout.includes("SECRET_SENTINEL"), "JSON 整段输出不得含哨兵键名");
    assert.ok(!rj.stdout.includes("forged"), "JSON 整段输出不得含键名载荷");
    const parsed = JSON.parse(rj.stdout);
    assert.equal(parsed.checked, 2, "非法键名条目仍计入 checked");
    assert.equal(parsed.valid, false);
    const bad = parsed.agents.find((a) => a.id === null);
    assert.ok(bad, "存在 id:null 条目");
    assert.equal(bad.position, 1, "position = registry 内 1 起序号（非法键名在前）");
    assert.equal(bad.ok, false);
    assert.ok(Array.isArray(bad.issues) && bad.issues.length > 0, "issues 非空（normalizeAgent 固定文案）");
    assert.deepEqual(bad.warnings, [], "非法条目 warnings 为空数组");
    const good = parsed.agents.find((a) => a.id === "good_worker");
    assert.ok(good, "合法条目照常出现");
    assert.equal(good.ok, true);
    assert.ok(!("position" in good), "合法条目不携带 position 字段");

    // 文本模式：同样零回显；✖ 行以 #<序号> 指代；合法条目 ✔ 行不变。
    const rt = await runCli(["registry", "validate", "--registry", registryPath, "--run-dir", join(dir, "runs-none")]);
    assert.equal(rt.status, 1, "text 模式 invalid → exit 1");
    assert.ok(!rt.stdout.includes("SECRET_SENTINEL"), "text 整段输出不得含哨兵键名");
    assert.ok(!rt.stdout.includes("forged"), "text 整段输出不得含键名载荷（含换行伪造行）");
    assert.match(rt.stdout, /^✖ #1\t/m, "非法键名条目以 ✖ #<序号> 行指代");
    assert.match(rt.stdout, /^✔ good_worker\t/m, "合法条目 ✔ 行不变");
    assert.match(rt.stdout, /2 agent\(s\) checked, has errors/, "汇总行不变");
  } finally {
    cleanupDir(dir);
  }
});

// =====================================================================
// batch38 会审：registry validate——条目内容不是普通对象（null/数字/字符串/
// 数组）一律记固定文案 issue（旧代码对 null 读 agent.backend 抛 TypeError、
// 整个命令崩溃；其余类型只报误导的缺字段问题）。不回显内容；合法键名照常显示 id，非法键名
// 走 TD-317 的序号指代与零回显；两种模式照常输出、exit 1。
// =====================================================================

test("batch38: registry validate——非对象条目（null/数字）text/json 都不崩、不回显非法键名，JSON 两条 ok:false，exit 1", async () => {
  const dir = makeTempDir("wao-fmt-validate-nonobj-");
  try {
    const registryPath = join(dir, "agents.json");
    writeFileSync(registryPath, JSON.stringify({
      agents: {
        ok_id: null,
        "bad key\n[FAIL] x": 42,
      },
    }), "utf8");

    // JSON 模式：stdout 可解析（= 命令没崩），两条都 ok:false，非法键名与载荷零回显。
    const rj = await runCli(["registry", "validate", "--registry", registryPath, "--run-dir", join(dir, "runs-none"), "--format", "json"]);
    assert.equal(rj.status, 1, "invalid → exit 1 契约不变（不是崩溃退出）");
    assert.ok(!rj.stdout.includes("bad key"), "JSON 整段输出不得含非法键名");
    assert.ok(!rj.stdout.includes("[FAIL] x"), "JSON 整段输出不得含键名载荷");
    const parsed = JSON.parse(rj.stdout);
    assert.equal(parsed.checked, 2, "非对象条目仍计入 checked");
    assert.equal(parsed.valid, false);
    const nullEntry = parsed.agents.find((a) => a.id === "ok_id");
    assert.ok(nullEntry, "合法键名的非对象条目照常以 id 指代");
    assert.equal(nullEntry.ok, false);
    assert.ok(nullEntry.issues.some((i) => i.includes("条目内容不是对象")), "固定文案 issue");
    const badEntry = parsed.agents.find((a) => a.id === null);
    assert.ok(badEntry, "非法键名的非对象条目以 id:null 出现");
    assert.equal(badEntry.position, 2, "position = 1 起序号（非法键名在第 2 位）");
    assert.equal(badEntry.ok, false);

    // 文本模式：汇总行照常（= 命令没崩），✖ 行两种指代都在，零回显。
    const rt = await runCli(["registry", "validate", "--registry", registryPath, "--run-dir", join(dir, "runs-none")]);
    assert.equal(rt.status, 1, "text 模式 invalid → exit 1");
    assert.ok(!rt.stdout.includes("bad key"), "text 整段输出不得含非法键名");
    assert.ok(!rt.stdout.includes("[FAIL] x"), "text 整段输出不得含键名载荷（含换行伪造行）");
    assert.match(rt.stdout, /✖ ok_id\t/, "合法键名照常以 id 指代");
    assert.match(rt.stdout, /✖ #2\t/, "非法键名以 ✖ #<序号> 指代");
    assert.match(rt.stdout, /2 agent\(s\) checked, has errors/, "汇总行照常输出");
  } finally {
    cleanupDir(dir);
  }
});

// =====================================================================
// D1-D3 终审收口（Bug#1 裁决落地）: registry validate text 模式——角色合同
// 失败路径只打一行 ✖（不再先打 ✔ 再打 ✖ 的自相矛盾两行）。
//
// 这是守卫（Lead 裁决接受新行为并钉住），非 RED：断言今天即绿；用 mutation
// 思路写——若回退到旧行为（先 ✔ 后 ✖），"无 ✔ 行 + 恰好一行 ✖" 必红。
// =====================================================================

test("D1-D3 守卫: registry validate text——角色合同失败的 agent 恰好一行 ✖（无 ✔ 行），汇总行与 exit 1 不变", async () => {
  const dir = makeTempDir("wao-fmt-validate-role-");
  try {
    const registryPath = join(dir, "agents.json");
    writeFileSync(registryPath, JSON.stringify({
      agents: {
        // codex（进程式 backend）+ 指向不存在文件的 systemPrompt → 角色合同失败路径
        bad_role: { backend: "codex", cwd: dir, systemPrompt: join(dir, "nonexistent-role.md") },
      },
    }), "utf8");

    // R23-D 隔离（存量裸调清扫）：advisory 会读主仓真实台账（裸调回落到仓库相对
    // runs/ 默认值）；同行带 --run-dir 是 staticRunsGuard validate-no-run-dir
    // 规则的单行约定。
    const r = await runCli(["registry", "validate", "--registry", registryPath, "--run-dir", join(dir, "runs-none")]);
    // 既有契约不变：invalid → exit 1；汇总行照常。
    assert.equal(r.status, 1, "角色合同失败 → exit 1 契约不变");
    assert.match(r.stdout, /1 agent\(s\) checked, has errors/, "汇总行不变");
    // 裁决钉住的新行为：该 agent 在 stdout 上恰好一行 ✖，且没有任何 ✔ 行
    // （旧行为先打 `✔ <id>...` 再打 `✖ <id>`，同一 agent 自相矛盾两行）。
    assert.equal((r.stdout.match(/✔/g) ?? []).length, 0,
      "角色合同失败的 agent 不得出现 ✔ 行（新行为：不先打成功行）");
    const crossLines = r.stdout.split(/\r?\n/).filter((l) => l.includes("✖"));
    assert.equal(crossLines.length, 1,
      `该 agent 恰好输出一行 ✖，实际 ${crossLines.length} 行：${JSON.stringify(crossLines)}`);
    assert.match(crossLines[0], /^✖ bad_role\t角色合同无效: /,
      "✖ 行形状：✖ <id>\\t角色合同无效: <原因>");
  } finally {
    cleanupDir(dir);
  }
});

// =====================================================================
// TD-86 A1-3/A1-4/A1-5: runs list / summary / grep
// =====================================================================

test("TD-86: runs list --format json 直接序列化 listRuns 结果", async () => {
  const dir = makeTempDir("wao-fmt-runslist-");
  try {
    writeRunTranscript(dir, "run_aaa", [
      { type: "run.started" },
      { type: "run.completed" },
    ]);
    writeRunTranscript(dir, "run_bbb", [
      { type: "run.started" },
    ]);

    const r = await runCli(["runs", "list", "--run-dir", dir, "--format", "json"]);
    assert.equal(r.status, 0);
    const parsed = JSON.parse(r.stdout);
    assert.ok(Array.isArray(parsed.runs), "runs 数组（listRuns 结果原样）");
    assert.equal(parsed.runs.length, 2);
    assert.equal(parsed.runs[0].runId, "run_aaa",
      "无 ts 夹具，此处不涉排序 tie-break（排序真契约 updatedAt desc / 时间戳序由 test/isolation-infra/cli-runs.test.js TD-137① + TD-153(d2) 钉承载）");
    assert.equal(parsed.runs[0].state, "completed", "代表字段 state");
    assert.equal(parsed.matchedCount, 2, "matchedCount 透传");
  } finally {
    cleanupDir(dir);
  }
});

test("TD-86: runs summary --format json 输出 {total,byState,latest}", async () => {
  const dir = makeTempDir("wao-fmt-runssum-");
  try {
    writeRunTranscript(dir, "run_aaa", [
      { type: "run.started", ts: "2026-06-12T10:00:00.000Z" },
    ]);
    writeRunTranscript(dir, "run_bbb", [
      { type: "run.started", ts: "2026-06-12T11:00:00.000Z" },
      { type: "run.state_change", from: "running", to: "completed", reason: "done", ts: "2026-06-12T11:05:00.000Z" },
    ]);

    const r = await runCli(["runs", "summary", "--run-dir", dir, "--format", "json"]);
    assert.equal(r.status, 0);
    const parsed = JSON.parse(r.stdout);
    assert.equal(parsed.total, 2);
    assert.deepEqual(parsed.byState, { completed: 1, running: 1 });
    assert.equal(parsed.latest, "2026-06-12T11:05:00.000Z", "latest = 最新事件 ts");
  } finally {
    cleanupDir(dir);
  }
});

test("TD-86: runs grep --format json 输出 {pattern,matched,matches}（每 run 首个命中）", async () => {
  const dir = makeTempDir("wao-fmt-runsgrep-");
  try {
    writeRunTranscript(dir, "run_aaa", [
      { type: "run.started", ts: "2026-06-12T10:00:00.000Z", cwd: "D:/projects/alpha" },
      { type: "messages.collected", ts: "2026-06-12T10:01:00.000Z", cwd: "D:/projects/alpha" },
    ]);
    writeRunTranscript(dir, "run_bbb", [
      { type: "run.started", ts: "2026-06-12T11:00:00.000Z", cwd: "D:/projects/beta" },
    ]);

    const r = await runCli(["runs", "grep", "alpha", "--run-dir", dir, "--format", "json"]);
    assert.equal(r.status, 0);
    const parsed = JSON.parse(r.stdout);
    assert.equal(parsed.pattern, "alpha");
    assert.equal(parsed.matched, 1);
    assert.equal(parsed.matches.length, 1, "每 run 只记首个命中（text 路径 break 语义）");
    assert.equal(parsed.matches[0].runId, "run_aaa");
    assert.equal(parsed.matches[0].type, "run.started", "首个命中事件类型");
    assert.equal(parsed.matches[0].ts, "2026-06-12T10:00:00.000Z");
  } finally {
    cleanupDir(dir);
  }
});

// =====================================================================
// TD-86 A1-6/A1-7: wao decision list / wao handoff read
// =====================================================================

/** 直接写 .wao/decisions/map.md 索引（listDecisions 只读 map，不扫正文）。 */
function writeDecisionMap(dir, entries) {
  const decisionsDir = join(dir, ".wao", "decisions");
  mkdirSync(decisionsDir, { recursive: true });
  writeFileSync(join(decisionsDir, "map.md"), entries.join("\n") + "\n", "utf8");
}

test("TD-86: wao decision list --format json 输出 {decisions:string[]}（行数组原样包装）", async () => {
  const dir = makeTempDir("wao-fmt-dec-");
  try {
    writeDecisionMap(dir, ["0001 | 状态读丰富查询", "0002 | handoff 自动化"]);

    const r = await runCli(["wao", "decision", "list", "--cwd", dir, "--format", "json"]);
    assert.equal(r.status, 0);
    const parsed = JSON.parse(r.stdout);
    assert.ok(Array.isArray(parsed.decisions), "decisions 是 string[]");
    assert.equal(parsed.decisions.length, 2);
    assert.match(parsed.decisions[0], /^0001 \| /, "索引行原样，不发明 id/title 解析");
  } finally {
    cleanupDir(dir);
  }
});

test("TD-86 守卫: wao decision list 默认 text 输出逐行索引（CLI 级守卫，防未来漂移）", async () => {
  const dir = makeTempDir("wao-fmt-dectext-");
  try {
    writeDecisionMap(dir, ["0001 | 状态读丰富查询"]);
    const r = await runCli(["wao", "decision", "list", "--cwd", dir]);
    assert.equal(r.status, 0);
    assert.equal(r.stdout.trim(), "0001 | 状态读丰富查询", "无 --format 时逐行打印，字节不变");
  } finally {
    cleanupDir(dir);
  }
});

test("wao decision：状态目录下没有 decisions/ 时 list 在 stderr 说明去向、add 明确拒绝", async () => {
  const dir = makeTempDir("wao-dec-missing-");
  try {
    mkdirSync(join(dir, ".wao"), { recursive: true });
    const list = await runCli(["wao", "decision", "list", "--cwd", dir]);
    assert.equal(list.status, 0, "list 仍是只读查询，退出码 0");
    assert.equal(list.stdout.trim(), "", "没有索引行");
    assert.match(list.stderr, /no decisions\/ under .*--state-dir <dir>/, "stderr 说明决定档可能在别处");
    const add = await runCli(["wao", "decision", "add", "--cwd", dir, "--title", "t"]);
    assert.notEqual(add.status, 0, "add 不在缺失的目录里建档");
    assert.match(add.stderr, /--state-dir <dir>/);
    assert.ok(!existsSync(join(dir, ".wao", "decisions")), "add 失败时不建 decisions/");
  } finally {
    cleanupDir(dir);
  }
});

/** 直接写一张发给 role 的交接卡（heading 需含 `# Handoff: <from> → <to> (<ts>)`）。 */
function writeHandoffCard(dir, fileName, body) {
  const handoffDir = join(dir, ".wao", "handoff");
  mkdirSync(handoffDir, { recursive: true });
  writeFileSync(join(handoffDir, fileName), body, "utf8");
}

const HANDOFF_BODY = "# Handoff: researcher → lead (20260814T120000)\n\n## Summary\n调研结论：collect --final 可行。\n\n";

test("TD-86: wao handoff read --format json（存在 handoff）输出 {found:true,role,body}", async () => {
  const dir = makeTempDir("wao-fmt-handoff-");
  try {
    writeHandoffCard(dir, "researcher-20260814T120000.md", HANDOFF_BODY);

    const r = await runCli(["wao", "handoff", "read", "lead", "--cwd", dir, "--format", "json"]);
    assert.equal(r.status, 0);
    const parsed = JSON.parse(r.stdout);
    assert.equal(parsed.found, true);
    assert.equal(parsed.role, "lead");
    assert.equal(parsed.body, HANDOFF_BODY, "body 为交接卡正文原文");
  } finally {
    cleanupDir(dir);
  }
});

test("TD-86 守卫: wao handoff read 默认 text 输出裸 markdown 正文（CLI 级守卫，防未来漂移）", async () => {
  const dir = makeTempDir("wao-fmt-handofftext-");
  try {
    writeHandoffCard(dir, "researcher-20260814T120000.md", HANDOFF_BODY);
    const r = await runCli(["wao", "handoff", "read", "lead", "--cwd", dir]);
    assert.equal(r.status, 0);
    assert.equal(r.stdout, HANDOFF_BODY + "\n", "无 --format 时打印裸正文（console.log 语义）");
  } finally {
    cleanupDir(dir);
  }
});

// =====================================================================
// R23-D（2026-08-21）：validate 迁移 advisory 的环境形状矩阵——JSON 腿。
//
// 盲区背景：validate 的 R23-C §5 advisory 接线读 <runDir>/reliability-summary.json
// （gitignored 环境状态）——主仓有真实台账、worktree 交付验证没有，裸调测试
// "全绿纯靠 fixture id 恰好不在真实台账"。本节把 advisory 的环境形状用合成台账
// 钉死（台账一律写进 temp run-dir，d368e5f 隔离模式；同行 --run-dir 是
// staticRunsGuard validate-no-run-dir 规则的单行约定）：
//   - 无台账（空 run-dir）→ 零 advisory：既有 TD-86 用例（上方 runs-none +
//     `assert.deepEqual(low.warnings, [])`）已覆盖，不重复造轮子；
//   - legacy 台账 → 每在册 lane 恰两条 advisory，文案逐字 deepEqual；
//   - corrupt 台账 → 零 advisory + exit 0（wiring 层 fail-silent，与
//     registryInventory.buildCertMap 同纪律）；
//   - 阴性对照：同台账一条 R23-C 后形状记录（providerKey + lastFullHealthyRunAt
//     在册）→ 该 lane 零 advisory（证伪"有记录就报"）。
// text 腿同矩阵在 test/registry-roles/backendCapabilityValidate.test.js（R23-D-ADV-1/2）。
// =====================================================================

/** certMigrationAdvisories 现行文案（取自 src/registry.js，逐字；顺序 = push 顺序）。 */
const R23D_LEGACY_ADVISORIES = [
  "认证记录缺少 providerKey（R23-C 第 4 身份维）——legacy 台账，该维度暂不参与比对；重跑 reliability 认证后自动补全",
  "认证记录缺少 lastFullHealthyRunAt（R23-C 全量新鲜度判据）——派发门暂回落 lastHealthyRunAt；重跑全量认证后切换",
];

test("R23-D: registry validate --format json × legacy 台账——每 legacy lane 恰两条 advisory（逐字 deepEqual），R23-C 后形状 lane 零 advisory", async () => {
  const dir = makeTempDir("wao-fmt-r23d-legacy-");
  try {
    const runDir = join(dir, "runs");
    mkdirSync(runDir, { recursive: true });
    writeFileSync(join(runDir, "reliability-summary.json"), JSON.stringify({
      workers: {
        // legacy 形状：R23-C 前台账——两条 lane 都缺 providerKey / lastFullHealthyRunAt。
        lane_legacy_a: { lastHealthyRunAt: "2026-08-20T10:00:00.000Z", casesPassed: 3 },
        lane_legacy_b: { lastHealthyRunAt: "2026-08-19T10:00:00.000Z" },
        // 阴性对照：R23-C 后形状（两新字段在册）→ 不得报 advisory。
        lane_migrated: {
          lastHealthyRunAt: "2026-08-21T09:00:00.000Z",
          providerKey: "sha256:bb22",
          lastFullHealthyRunAt: "2026-08-21T09:00:00.000Z",
        },
      },
    }), "utf8");
    const registryPath = join(dir, "agents.json");
    writeFileSync(registryPath, JSON.stringify({
      agents: {
        lane_legacy_a: { backend: "claude-code", cwd: dir },
        lane_legacy_b: { backend: "claude-code", cwd: dir },
        lane_migrated: { backend: "claude-code", cwd: dir },
      },
    }), "utf8");

    const r = await runCli(["registry", "validate", "--registry", registryPath, "--run-dir", runDir, "--format", "json"]);
    assert.equal(r.status, 0, "advisory 非阻塞：三条目全合法 → exit 0");
    const parsed = JSON.parse(r.stdout);
    assert.equal(parsed.valid, true, "advisory 不影响 valid");
    assert.equal(parsed.checked, 3);
    const byId = Object.fromEntries(parsed.agents.map((a) => [a.id, a]));

    // JSON warnings[] 无 id 前缀（id 是独立字段）——恰两条、逐字、顺序钉死。
    assert.deepEqual(byId.lane_legacy_a.warnings, R23D_LEGACY_ADVISORIES,
      "legacy lane 恰两条 advisory，文案逐字（防文案/条数静默漂移）");
    assert.deepEqual(byId.lane_legacy_b.warnings, R23D_LEGACY_ADVISORIES,
      "第二条 legacy lane 同形状（per-lane 独立取记录，不串 lane）");
    // 阴性对照：证伪"有记录就报"——R23-C 后形状记录零 advisory。
    assert.deepEqual(byId.lane_migrated.warnings, [],
      "R23-C 后形状 lane（providerKey + lastFullHealthyRunAt 在册）零 advisory");
  } finally {
    cleanupDir(dir);
  }
});

test("R23-D: registry validate --format json × corrupt 台账——零 advisory + valid:true + exit 0（wiring 层 fail-silent 形状）", async () => {
  const dir = makeTempDir("wao-fmt-r23d-corrupt-");
  try {
    const runDir = join(dir, "runs");
    mkdirSync(runDir, { recursive: true });
    writeFileSync(join(runDir, "reliability-summary.json"), "{not valid json!!", "utf8");
    const registryPath = join(dir, "agents.json");
    writeFileSync(registryPath, JSON.stringify({
      agents: {
        lane_x: { backend: "claude-code", cwd: dir },
      },
    }), "utf8");

    const r = await runCli(["registry", "validate", "--registry", registryPath, "--run-dir", runDir, "--format", "json"]);
    assert.equal(r.status, 0, "corrupt 台账不阻塞（fail-silent，与 buildCertMap 同纪律）");
    const parsed = JSON.parse(r.stdout);
    assert.equal(parsed.valid, true);
    assert.equal(parsed.checked, 1);
    assert.deepEqual(parsed.agents[0].warnings, [], "corrupt 台账 → 零 advisory（读失败按无台账处理）");
  } finally {
    cleanupDir(dir);
  }
});

// =====================================================================
// TD-318: registry validate——配置内容不经报错与文本输出原样漏出。
//   1. 坏 JSON：V8 的 JSON.parse 报错自带源文本片段（"...ENTINEL": undefined}"
//      is not valid JSON）——旧实现把它拼进 issues/文本行，registry 原文进输出。
//      解析失败必须折叠成固定文案 + 行列号（src/safeText.js safeJsonParse）。
//   2. 合法 registry 的条目值含换行：issues/warnings/✔ 行拼配置来源值，换行能
//      伪造一行检查结果——文本输出先过控制字符转义（escapeControlChars）；
//      --format json 输出不变（JSON.stringify 自带转义，原值仍可机读）。
// =====================================================================

test("TD-318: registry validate——坏 JSON（含哨兵）text/json 输出都零回显，只给固定文案", async () => {
  const dir = makeTempDir("wao-fmt-validate-badjson-");
  try {
    const registryPath = join(dir, "agents.json");
    writeFileSync(registryPath, `{"TD318_LEAK_SENTINEL": undefined}`, "utf8");

    const rj = await runCli(["registry", "validate", "--registry", registryPath, "--run-dir", join(dir, "runs-none"), "--format", "json"]);
    assert.equal(rj.status, 1, "坏 JSON → invalid → exit 1 契约不变");
    assert.ok(!rj.stdout.includes("TD318_LEAK_SENTINEL"), "JSON 整段输出不得回显源文本");
    const parsed = JSON.parse(rj.stdout);
    assert.equal(parsed.checked, 0);
    assert.equal(parsed.valid, false);
    assert.deepEqual(parsed.agents, []);
    assert.ok(Array.isArray(parsed.issues) && parsed.issues.length > 0, "顶层 issues 在场");
    assert.ok(parsed.issues.every((i) => !i.includes("TD318_LEAK_SENTINEL")), "issues 文案零源文本");
    assert.match(parsed.issues[0], /不是合法的 JSON/, "issues 是安全解析的固定文案");

    const rt = await runCli(["registry", "validate", "--registry", registryPath, "--run-dir", join(dir, "runs-none")]);
    assert.equal(rt.status, 1, "text 模式 invalid → exit 1");
    assert.ok(!rt.stdout.includes("TD318_LEAK_SENTINEL"), "text 整段输出不得回显源文本");
    assert.ok(!rt.stderr.includes("TD318_LEAK_SENTINEL"), "stderr 同样零回显");
    assert.match(rt.stdout, /✖ registry 文件不是合法的 JSON/, "文本行是安全解析的固定文案");
  } finally {
    cleanupDir(dir);
  }
});

test("TD-318: registry validate——backend 含换行的合法 registry，文本输出不出现伪造行；JSON issues 里也是可见转义", async () => {
  const dir = makeTempDir("wao-fmt-validate-forged-");
  try {
    const registryPath = join(dir, "agents.json");
    writeFileSync(registryPath, JSON.stringify({
      agents: {
        evil_worker: { backend: "evil\n[FAIL] forged", cwd: dir },
      },
    }), "utf8");

    // 文本模式：unknown-backend issue 会回显 backend 原值——换行必须转成可见
    // 写法，不得出现以 [FAIL] forged 开头的伪造行。
    const rt = await runCli(["registry", "validate", "--registry", registryPath, "--run-dir", join(dir, "runs-none")]);
    assert.equal(rt.status, 1, "unknown backend → invalid → exit 1");
    const forgedLines = rt.stdout.split(/\r?\n/).filter((l) => l.startsWith("[FAIL] forged"));
    assert.equal(forgedLines.length, 0, `文本输出不得有伪造行，实际: ${JSON.stringify(forgedLines)}`);
    assert.ok(rt.stdout.includes("evil\\n[FAIL] forged"), "backend 值以可见转义（\\n 字面量）呈现");

    // JSON 模式：未知 backend 的报错在源头（unknownBackendGuidance）就转义了
    // backend 值，issues 里同样是可见转义，没有真实换行。
    const rj = await runCli(["registry", "validate", "--registry", registryPath, "--run-dir", join(dir, "runs-none"), "--format", "json"]);
    assert.equal(rj.status, 1);
    const parsed = JSON.parse(rj.stdout);
    const bad = parsed.agents.find((a) => a.id === "evil_worker");
    assert.ok(bad, "条目在场");
    assert.equal(bad.ok, false);
    assert.ok(bad.issues.some((i) => i.includes("evil\\n[FAIL] forged")), "JSON issues 里 backend 值是可见转义（源头转义）");
    assert.ok(bad.issues.every((i) => !i.includes("\n")), "JSON issues 不含真实换行");
  } finally {
    cleanupDir(dir);
  }
});

// =====================================================================
// TD-318 会审修（补齐转义点用例，registry validate 文本模式）：✔ 行的
// model.id、⚠ warning 行的 matrix label、✖ 角色合同失败行——三处渲染点都拼
// 配置来源值，值里自带的换行必须转成可见写法，不得出现以载荷开头的伪造行
//（每条都对物理行断言"没有任何一行以伪造的那段开头"）。
// =====================================================================

test("TD-318: 合法条目 model.id 含换行——✔ 行不被伪造，值以可见转义呈现", async () => {
  const dir = makeTempDir("wao-fmt-validate-modelnl-");
  try {
    const registryPath = join(dir, "agents.json");
    writeFileSync(registryPath, JSON.stringify({
      agents: {
        ok_model: { backend: "claude-code", cwd: dir, model: { id: "glm\n[FAIL] forged" } },
      },
    }), "utf8");

    const rt = await runCli(["registry", "validate", "--registry", registryPath, "--run-dir", join(dir, "runs-none")]);
    assert.equal(rt.status, 0, "合法条目 → exit 0");
    const forgedLines = rt.stdout.split(/\r?\n/).filter((l) => l.startsWith("[FAIL] forged"));
    assert.equal(forgedLines.length, 0, `文本输出不得有伪造行，实际: ${JSON.stringify(forgedLines)}`);
    assert.match(rt.stdout, /^✔ ok_model\tclaude-code\t/m, "✔ 行照常输出");
    assert.ok(rt.stdout.includes("glm\\n[FAIL] forged"), "model.id 以可见转义（\\n 字面量）呈现");
  } finally {
    cleanupDir(dir);
  }
});

test("TD-318: INFO 行含换行（退役覆盖的键名）——ℹ 行不被伪造", async () => {
  const dir = makeTempDir("wao-fmt-validate-warnnl-");
  try {
    const registryPath = join(dir, "agents.json");
    // 第 160 批：laneOverrides 的键不在车道表 = 退役覆盖（INFO，可删）。键是磁盘上
    // 的自由配置值——文案嵌原值，文本行必须先过控制字符转义（不能伪造一行）。
    writeFileSync(registryPath, JSON.stringify({
      laneOverrides: { "evil\n[FAIL] forged": {} },
      agents: {},
    }), "utf8");

    const rt = await runCli(["registry", "validate", "--registry", registryPath, "--run-dir", join(dir, "runs-none")]);
    assert.equal(rt.status, 0, "INFO 不阻塞 → exit 0");
    const infoLines = rt.stdout.split(/\r?\n/).filter((l) => l.includes("ℹ"));
    assert.ok(infoLines.length > 0, "退役覆盖 INFO 在场");
    const forgedLines = rt.stdout.split(/\r?\n/).filter((l) => l.startsWith("[FAIL] forged"));
    assert.equal(forgedLines.length, 0, `文本输出不得有伪造行，实际: ${JSON.stringify(forgedLines)}`);
    assert.ok(rt.stdout.includes("evil\\n[FAIL] forged"), "键名以可见转义（\\n 字面量）呈现");
  } finally {
    cleanupDir(dir);
  }
});

test("TD-318: 角色合同失败行的报错（systemPrompt 指向含换行名字的不存在路径）——✖ 行不被伪造", async () => {
  const dir = makeTempDir("wao-fmt-validate-rolenl-");
  try {
    const registryPath = join(dir, "agents.json");
    writeFileSync(registryPath, JSON.stringify({
      agents: {
        bad_role: { backend: "codex", cwd: dir, systemPrompt: join(dir, "no-such\n[FAIL] forged.md") },
      },
    }), "utf8");

    const rt = await runCli(["registry", "validate", "--registry", registryPath, "--run-dir", join(dir, "runs-none")]);
    assert.equal(rt.status, 1, "角色合同失败 → exit 1 契约不变");
    const forgedLines = rt.stdout.split(/\r?\n/).filter((l) => l.startsWith("[FAIL] forged"));
    assert.equal(forgedLines.length, 0, `文本输出不得有伪造行，实际: ${JSON.stringify(forgedLines)}`);
    // 形状钉住（与 D1-D3 守卫同口径）：恰好一行 ✖、无 ✔ 行。
    const crossLines = rt.stdout.split(/\r?\n/).filter((l) => l.includes("✖"));
    assert.equal(crossLines.length, 1, `恰好一行 ✖，实际 ${crossLines.length} 行：${JSON.stringify(crossLines)}`);
    assert.match(crossLines[0], /^✖ bad_role\t角色合同无效: /, "✖ 行形状不变");
    // 现状如实标注：loadRoleContract 的报错是固定文案（不带路径——
    // src/application/roleContract.js 的文档化承诺），路径里的换行当前到不了
    // 这行渲染。本用例钉住该行的转义接线与"恰好一行 ✖"形状；若报错文案将来
    // 开始携带路径文本，转义必须已就位（去掉 escapeControlChars 时，任何携带
    // 换行的报错都会在物理行断言上翻红）。
    assert.ok(!rt.stdout.includes("no-such\n"), "路径原文（含换行）不进文本输出");
  } finally {
    cleanupDir(dir);
  }
});

// TD-318 复核：registry 条目自带的 id 字段不再生效（normalizeAgent 恒以键名为
// id）——validate 对"id 与键名不一致"给固定文案 warning，不回显那个值；条目
// 本身合法（exit 0），文本/JSON 都不出现伪造行。
test("TD-318: registry validate——条目自带 id 与键名不一致——warning 固定文案零回显，exit 0", async () => {
  const dir = makeTempDir("wao-fmt-validate-entryid-");
  try {
    const registryPath = join(dir, "agents.json");
    writeFileSync(registryPath, JSON.stringify({
      agents: {
        evil_id: { backend: "claude-code", cwd: dir, id: "evil\n[FAIL] forged" },
      },
    }), "utf8");

    const rt = await runCli(["registry", "validate", "--registry", registryPath, "--run-dir", join(dir, "runs-none")]);
    assert.equal(rt.status, 0, "条目本身合法（id 字段不生效）→ exit 0");
    const forgedLines = rt.stdout.split(/\r?\n/).filter((l) => l.startsWith("[FAIL] forged"));
    assert.equal(forgedLines.length, 0, `文本输出不得有伪造行，实际: ${JSON.stringify(forgedLines)}`);
    assert.ok(rt.stdout.includes("已按键名处理"), "不一致 warning 在场（固定文案）");
    assert.ok(!rt.stdout.includes("[FAIL] forged"), "warning 不回显条目自带的 id 值");

    const rj = await runCli(["registry", "validate", "--registry", registryPath, "--run-dir", join(dir, "runs-none"), "--format", "json"]);
    assert.equal(rj.status, 0);
    const parsed = JSON.parse(rj.stdout);
    const entry = parsed.agents.find((a) => a.id === "evil_id");
    assert.ok(entry, "JSON 面 id 是键名");
    assert.equal(entry.ok, true, "合法条目");
    assert.ok(entry.warnings.some((w) => w.includes("已按键名处理")), "JSON warnings 含固定文案");
    assert.ok(!rj.stdout.includes("[FAIL] forged"), "JSON 整段输出零回显该值");
  } finally {
    cleanupDir(dir);
  }
});
