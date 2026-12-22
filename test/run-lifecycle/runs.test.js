import { mkdtemp, mkdir, writeFile, readFile, readdir, rename } from "node:fs/promises";
import { existsSync, statSync } from "node:fs";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { execSync } from "node:child_process";
// TD-153 残余批：--state / --since 过滤的 service 层纯测试直接调 listRuns；
// RUN_STATES 从 transcript.js 导入做零漂移断言（闭集报错文案不得与 SSOT 漂移）。
import { listRuns } from "../../src/application/runList.js";
import { RUN_STATES } from "../../src/transcript.js";
// 第 270b 批：prune 的未收尾挡板（读模型失败注入缝）与"带原因关线之后可清走"。
import { runsPruneCommand } from "../../src/commands/runsQuery.js";
import { closeRunLineage } from "../../src/application/lineageClose.js";

function makeRunDir() {
  return mkdtemp(join(tmpdir(), "wao-runs-"));
}

async function writeJsonl(dir, runId, events) {
  const lines = events.map((e) => JSON.stringify({ runId, agentId: "test", ...e }));
  await writeFile(join(dir, `${runId}.jsonl`), lines.join("\n") + "\n", "utf8");
}

function cli(args, runDir) {
  const env = { ...process.env };
  if (runDir) args = [...args, "--run-dir", runDir];
  const result = execSync(`node src/cli.js ${args.join(" ")}`, {
    encoding: "utf8",
    cwd: resolve(import.meta.dirname, "../.."),
    env,
  });
  return result.trim();
}

test("runs list prints run IDs with inferred state", async () => {
  const dir = await makeRunDir();
  try {
    // run_aaa: completed via legacy event (no state_change)
    await writeJsonl(dir, "run_aaa", [
      { type: "run.started" },
      { type: "run.completed" },
    ]);
    // run_bbb: still running (no terminal event)
    await writeJsonl(dir, "run_bbb", [
      { type: "run.started" },
    ]);
    // run_ccc: has explicit state_change
    await writeJsonl(dir, "run_ccc", [
      { type: "run.started" },
      { type: "run.state_change", from: "pending", to: "failed", reason: "test" },
    ]);

    const output = cli(["runs", "list"], dir);
    const lines = output.split(/\r?\n/);
    assert.equal(lines.length, 3);
    assert.ok(lines[0].startsWith("run_aaa\tcompleted"));
    assert.ok(lines[1].startsWith("run_bbb\trunning"));
    assert.ok(lines[2].startsWith("run_ccc\tfailed"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runs list --agent 过滤：只列出该 agent 的 run", async () => {
  const dir = await makeRunDir();
  try {
    await writeJsonl(dir, "run_aaa", [{ type: "run.started" }]); // agentId=test (默认)
    // 手写带不同 agentId 的 transcript
    const { writeFile } = await import("node:fs/promises");
    // R21 夹具修正：信封 runId 与文件名 stem 对齐（生产不变量：文件名即 runId；
    // stem 权威绑定下失配文件按不可归属降级——旧夹具的 run_aaa/run_bbb/run_ccc 违反该不变量）
    await writeFile(join(dir, "run_bbb.jsonl"),
      JSON.stringify({ runId: "run_bbb", agentId: "researcher", type: "run.started" }) + "\n", "utf8");
    await writeFile(join(dir, "run_ccc.jsonl"),
      JSON.stringify({ runId: "run_ccc", agentId: "researcher", type: "run.completed" }) + "\n", "utf8");

    const output = cli(["runs", "list", "--agent", "researcher"], dir);
    const lines = output.split(/\r?\n/);
    assert.equal(lines.length, 2, "应只列出 researcher 的 2 个 run");
    assert.ok(lines.every((l) => l.startsWith("run_b") || l.startsWith("run_c")), "只含 researcher run");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runs list --latest N 只列出最近 N 个 run（按时间倒序）", async () => {
  const dir = await makeRunDir();
  try {
    // 按时间戳递增造 3 个 run（文件名含时间戳，runs list 应能按 ts 排序）
    const { writeFile } = await import("node:fs/promises");
    const ts = (n) => `2026-06-2${n}T00:00:00.000Z`;
    await writeFile(join(dir, "run_20260621100000_aaa.jsonl"),
      JSON.stringify({ runId: "run_20260621100000_aaa", agentId: "t", type: "run.started", ts: ts(1) }) + "\n", "utf8");
    await writeFile(join(dir, "run_20260622100000_bbb.jsonl"),
      JSON.stringify({ runId: "run_20260622100000_bbb", agentId: "t", type: "run.started", ts: ts(2) }) + "\n", "utf8");
    await writeFile(join(dir, "run_20260623100000_ccc.jsonl"),
      JSON.stringify({ runId: "run_20260623100000_ccc", agentId: "t", type: "run.started", ts: ts(3) }) + "\n", "utf8");

    const output = cli(["runs", "list", "--latest", "2"], dir);
    const lines = output.split(/\r?\n/);
    assert.equal(lines.length, 2, "应只列出最近 2 个 run");
    // 最近的（ccc, bbb）应在最前
    assert.ok(lines[0].startsWith("run_20260623100000_ccc"), "最近 ccc 应排第一");
    assert.ok(lines[1].startsWith("run_20260622100000_bbb"), "bbb 应排第二");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runs list prints nothing for empty directory", async () => {
  const dir = await makeRunDir();
  try {
    const output = cli(["runs", "list"], dir);
    assert.equal(output, "No runs found.");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runs list prints nothing for missing directory", async () => {
  const output = cli(["runs", "list", "--run-dir", join(tmpdir(), "wao-nonexistent-" + Date.now())]);
  assert.equal(output, "No runs found.");
});

test("runs summary aggregates counts and latest timestamp", async () => {
  const dir = await makeRunDir();
  try {
    // run_aaa: running (no terminal event)
    await writeJsonl(dir, "run_aaa", [
      { type: "run.started", ts: "2026-06-12T10:00:00.000Z" },
    ]);
    // run_bbb: completed via state_change
    await writeJsonl(dir, "run_bbb", [
      { type: "run.started", ts: "2026-06-12T11:00:00.000Z" },
      { type: "run.state_change", from: "running", to: "completed", reason: "done", ts: "2026-06-12T11:05:00.000Z" },
    ]);
    // run_ccc: completed via legacy event
    await writeJsonl(dir, "run_ccc", [
      { type: "run.started", ts: "2026-06-12T12:00:00.000Z" },
      { type: "run.completed", ts: "2026-06-12T12:01:00.000Z" },
    ]);

    const output = cli(["runs", "summary"], dir);
    const lines = output.split(/\r?\n/);
    assert.ok(lines[0].includes("Total runs: 3"));
    assert.ok(lines.some((l) => l === "running: 1"));
    assert.ok(lines.some((l) => l === "completed: 2"));
    assert.ok(lines.some((l) => l.startsWith("Latest:") && l.includes("2026-06-12T12:01")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runs summary handles empty directory", async () => {
  const dir = await makeRunDir();
  try {
    const output = cli(["runs", "summary"], dir);
    assert.equal(output, "No runs found.");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runs prune removes old runs and keeps recent ones", async () => {
  const dir = await makeRunDir();
  try {
    const oldTs = new Date(Date.now() - 8 * 86_400_000).toISOString();
    const recentTs = new Date().toISOString();
    await writeJsonl(dir, "run_old", [
      { type: "run.started", ts: oldTs },
      { type: "messages.collected", ts: oldTs },
    ]);
    await writeJsonl(dir, "run_recent", [
      { type: "run.started", ts: recentTs },
    ]);

    const output = cli(["runs", "prune", "--older-than", "7d"], dir);
    const lines = output.split(/\r?\n/);
    assert.ok(lines.some((l) => l.includes("Pruned run_old")));
    assert.ok(lines.some((l) => l.includes("Pruned 1, kept 1")));
    assert.ok(!existsSync(join(dir, "run_old.jsonl")));
    assert.ok(existsSync(join(dir, "run_recent.jsonl")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("第 312 批修订: runs prune 判龄含 model_request——较新 model_request 保护旧可见事件的转录不被删/归档", async () => {
  const dir = await makeRunDir();
  try {
    const oldTs = new Date(Date.now() - 10 * 86_400_000).toISOString();
    const freshTs = new Date().toISOString();
    await writeJsonl(dir, "run_prune_guard", [
      { type: "run.started", ts: oldTs },
      { type: "run.event", kind: "command", command: "old visible", ts: oldTs },
      { type: "run.event", kind: "model_request", basis: "step", outputTokens: 93, generationMs: 10, ts: freshTs },
    ]);
    const pruned = cli(["runs", "prune", "--older-than", "7d"], dir);
    assert.ok(pruned.includes("Pruned 0, kept 1"), "较新 model_request 把判龄拉回窗内");
    assert.ok(existsSync(join(dir, "run_prune_guard.jsonl")), "删除模式不删转录");

    const { root, runDir, archiveRoot } = await makeRunTree();
    try {
      await writeJsonl(runDir, "run_prune_guard", [
        { type: "run.started", ts: oldTs },
        { type: "run.event", kind: "command", command: "old visible", ts: oldTs },
        { type: "run.event", kind: "model_request", basis: "step", outputTokens: 93, generationMs: 10, ts: freshTs },
      ]);
      const archived = cli(["runs", "prune", "--older-than", "7d", "--archive"], runDir);
      assert.ok(archived.includes("Archived 0, skipped 0 (conflict), kept 1"), "归档模式同样不动");
      assert.ok(existsSync(join(runDir, "run_prune_guard.jsonl")), "归档模式保留原转录");
      assert.ok(!existsSync(join(archiveRoot, freshTs.slice(0, 7), "run_prune_guard.jsonl")), "不进归档目录");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runs prune requires --older-than", async () => {
  const dir = await makeRunDir();
  try {
    assert.throws(
      () => cli(["runs", "prune"], dir),
      /older-than/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runs prune rejects invalid duration format", async () => {
  const dir = await makeRunDir();
  try {
    assert.throws(
      () => cli(["runs", "prune", "--older-than", "abc"], dir),
      /Invalid duration/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- R23-B1: runs prune --archive 归档模式（移动不删除） ---
// 归档根 = dirname(runDir)/runs-archive——夹具造一个临时父目录把 runs/ 与
// runs-archive/ 圈在同一棵临时树内，归档产物随 finally 一起清理（makeRunDir
// 的裸 tmpdir 直下 runDir 会把归档根甩到系统 tmpdir 根上）。
async function makeRunTree() {
  const root = await mkdtemp(join(tmpdir(), "wao-runs-archive-"));
  const runDir = join(root, "runs");
  await mkdir(runDir, { recursive: true });
  return { root, runDir, archiveRoot: join(root, "runs-archive") };
}

test("R23-B1: runs prune --archive 移动超龄 run 到 runs-archive/<yyyy-mm>/（原文件名）", async () => {
  const { root, runDir, archiveRoot } = await makeRunTree();
  try {
    await writeJsonl(runDir, "run_old", [
      { type: "run.started", ts: "2026-03-15T00:00:00.000Z" },
      { type: "run.completed", ts: "2026-03-15T00:05:00.000Z" },
    ]);
    await writeJsonl(runDir, "run_recent", [
      { type: "run.started", ts: new Date().toISOString() },
    ]);

    const output = cli(["runs", "prune", "--older-than", "90d", "--archive"], runDir);
    const lines = output.split(/\r?\n/);
    assert.ok(lines.some((l) => l === "Archived run_old.jsonl -> runs-archive/2026-03/run_old.jsonl"), "逐文件归档行");
    assert.ok(lines.some((l) => l === "Archived 1, skipped 0 (conflict), kept 1"), "汇总行");
    // 超龄文件从 runDir 消失、出现在归档目录且文件名不变
    assert.ok(!existsSync(join(runDir, "run_old.jsonl")));
    assert.ok(existsSync(join(archiveRoot, "2026-03", "run_old.jsonl")));
    // 新龄文件留在原地、不进归档
    assert.ok(existsSync(join(runDir, "run_recent.jsonl")));
    assert.ok(!existsSync(join(archiveRoot, "2026-03", "run_recent.jsonl")));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("R23-B1: runs prune --archive 按判龄 ts 月份分层：不同月份进不同子目录", async () => {
  const { root, runDir, archiveRoot } = await makeRunTree();
  try {
    await writeJsonl(runDir, "run_march", [
      { type: "run.started", ts: "2026-03-15T00:00:00.000Z" },
    ]);
    await writeJsonl(runDir, "run_jan", [
      { type: "run.started", ts: "2026-01-10T00:00:00.000Z" },
    ]);

    const output = cli(["runs", "prune", "--older-than", "7d", "--archive"], runDir);
    assert.ok(output.includes("Archived 2, skipped 0 (conflict), kept 0"));
    assert.ok(!existsSync(join(runDir, "run_march.jsonl")));
    assert.ok(!existsSync(join(runDir, "run_jan.jsonl")));
    // 各自按判龄 ts 的月份进不同子目录，文件名不变
    assert.ok(existsSync(join(archiveRoot, "2026-03", "run_march.jsonl")));
    assert.ok(existsSync(join(archiveRoot, "2026-01", "run_jan.jsonl")));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("R23-B1: runs prune --archive 判龄与 prune 同源：新龄 kept、超龄 archived、legacy 无信封照常参与", async () => {
  const { root, runDir, archiveRoot } = await makeRunTree();
  try {
    const oldTs = new Date(Date.now() - 8 * 86_400_000).toISOString();
    await writeJsonl(runDir, "run_recent", [
      { type: "run.started", ts: new Date().toISOString() },
    ]);
    await writeJsonl(runDir, "run_old", [
      { type: "run.started", ts: oldTs },
    ]);
    // legacy 无信封（事件不带 runId）——boundReportScope 返回 null → 按末事件
    // ts 判龄（R20-C legacy 语义），照常参与归档
    await writeFile(join(runDir, "run_legacy.jsonl"),
      JSON.stringify({ type: "run.started", ts: oldTs }) + "\n", "utf8");

    const output = cli(["runs", "prune", "--older-than", "7d", "--archive"], runDir);
    assert.ok(output.includes("Archived 2, skipped 0 (conflict), kept 1"), "新龄 kept、两个超龄 archived");
    assert.ok(existsSync(join(runDir, "run_recent.jsonl")), "新龄文件留在 runDir");
    assert.ok(!existsSync(join(runDir, "run_old.jsonl")));
    assert.ok(!existsSync(join(runDir, "run_legacy.jsonl")));
    // 两个超龄（含 legacy）都进判龄 ts 当月的归档子目录
    const month = oldTs.slice(0, 7); // F10：直接取判龄 ts 的月份，消掉 CLI 执行时长内的月界微窗
    assert.ok(existsSync(join(archiveRoot, month, "run_old.jsonl")));
    assert.ok(existsSync(join(archiveRoot, month, "run_legacy.jsonl")));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("R23-B1: runs prune --archive 冲突 fail-safe：目标同名文件已存在 → 不移动不覆盖，计 skipped", async () => {
  const { root, runDir, archiveRoot } = await makeRunTree();
  try {
    await writeJsonl(runDir, "run_conflict", [
      { type: "run.started", ts: "2026-03-15T00:00:00.000Z" },
    ]);
    // 预置同名目标（marker 内容，验证不被覆盖）
    await mkdir(join(archiveRoot, "2026-03"), { recursive: true });
    const marker = JSON.stringify({ type: "run.started", ts: "2025-01-01T00:00:00.000Z", marker: "pre-existing" }) + "\n";
    await writeFile(join(archiveRoot, "2026-03", "run_conflict.jsonl"), marker, "utf8");

    const output = cli(["runs", "prune", "--older-than", "7d", "--archive"], runDir);
    const lines = output.split(/\r?\n/);
    assert.ok(
      lines.some((l) => l === "Skipped run_conflict.jsonl (conflict: runs-archive/2026-03/run_conflict.jsonl already exists)"),
      "冲突报告行",
    );
    assert.ok(lines.some((l) => l === "Archived 0, skipped 1 (conflict), kept 0"), "计入 skipped");
    // 原文件留在原地；预置目标内容未被覆盖
    assert.ok(existsSync(join(runDir, "run_conflict.jsonl")));
    const target = await readFile(join(archiveRoot, "2026-03", "run_conflict.jsonl"), "utf8");
    assert.equal(target, marker, "预置目标未被覆盖");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("R23-B1: runs prune --archive 不碰非 .jsonl 文件与子目录", async () => {
  const { root, runDir, archiveRoot } = await makeRunTree();
  try {
    await writeJsonl(runDir, "run_old", [
      { type: "run.started", ts: "2026-03-15T00:00:00.000Z" },
    ]);
    await writeFile(join(runDir, "notes.txt"), "not a transcript", "utf8");
    await mkdir(join(runDir, "subdir"));
    await writeJsonl(join(runDir, "subdir"), "run_nested", [
      { type: "run.started", ts: "2026-03-15T00:00:00.000Z" },
    ]);

    const output = cli(["runs", "prune", "--older-than", "7d", "--archive"], runDir);
    assert.ok(output.includes("Archived 1, skipped 0 (conflict), kept 0"), "只处置顶层超龄 jsonl");
    // 非 jsonl 与子目录原样留在 runDir
    assert.ok(existsSync(join(runDir, "notes.txt")));
    assert.ok(existsSync(join(runDir, "subdir", "run_nested.jsonl")));
    // 只有顶层超龄 jsonl 进归档
    assert.ok(existsSync(join(archiveRoot, "2026-03", "run_old.jsonl")));
    assert.ok(!existsSync(join(archiveRoot, "2026-03", "run_nested.jsonl")));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// --- 第 90 批：runner stderr 文件（.runner-<runId>.stderr，基础 runDir 下）随转录处置 ---

test("B90: runs prune 删超龄转录时一并删它的 runner stderr 文件；未超龄的与没有转录的不碰", async () => {
  const dir = await makeRunDir();
  try {
    const oldTs = new Date(Date.now() - 8 * 86_400_000).toISOString();
    const recentTs = new Date().toISOString();
    await writeJsonl(dir, "run_old", [{ type: "run.started", ts: oldTs }]);
    await writeJsonl(dir, "run_recent", [{ type: "run.started", ts: recentTs }]);
    await writeFile(join(dir, ".runner-run_old.stderr"), "old crash\n", "utf8");
    await writeFile(join(dir, ".runner-run_recent.stderr"), "recent warning\n", "utf8");
    await writeFile(join(dir, ".runner-run_orphan.stderr"), "no transcript\n", "utf8");

    const lines = cli(["runs", "prune", "--older-than", "7d"], dir).split(/\r?\n/);
    assert.deepEqual(lines, ["Pruned run_old.jsonl", "Pruned .runner-run_old.stderr", "Pruned 1, kept 1"]);
    assert.ok(!existsSync(join(dir, ".runner-run_old.stderr")));
    assert.ok(existsSync(join(dir, ".runner-run_recent.stderr")), "未超龄的留下");
    assert.ok(existsSync(join(dir, ".runner-run_orphan.stderr")), "没有转录的不碰");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("B90: runs prune --archive 先归档转录再移 runner stderr；stderr 目标冲突时不回滚转录并报告跳过", async () => {
  const { root, runDir, archiveRoot } = await makeRunTree();
  try {
    await writeJsonl(runDir, "run_a", [{ type: "run.started", ts: "2026-03-15T00:00:00.000Z" }]);
    await writeJsonl(runDir, "run_b", [{ type: "run.started", ts: "2026-03-16T00:00:00.000Z" }]);
    await writeFile(join(runDir, ".runner-run_a.stderr"), "a\n", "utf8");
    await writeFile(join(runDir, ".runner-run_b.stderr"), "b\n", "utf8");
    await mkdir(join(archiveRoot, "2026-03"), { recursive: true });
    await writeFile(join(archiveRoot, "2026-03", ".runner-run_b.stderr"), "pre-existing\n", "utf8");

    const lines = cli(["runs", "prune", "--older-than", "7d", "--archive"], runDir).split(/\r?\n/);
    assert.deepEqual(lines, [
      "Archived run_a.jsonl -> runs-archive/2026-03/run_a.jsonl",
      "Archived .runner-run_a.stderr -> runs-archive/2026-03/.runner-run_a.stderr",
      "Archived run_b.jsonl -> runs-archive/2026-03/run_b.jsonl",
      "Skipped .runner-run_b.stderr (conflict: runs-archive/2026-03/.runner-run_b.stderr already exists)",
      "Archived 2, skipped 0 (conflict), kept 0",
    ]);
    assert.ok(!existsSync(join(runDir, "run_b.jsonl")));
    assert.ok(existsSync(join(archiveRoot, "2026-03", "run_b.jsonl")), "转录已归档不回滚");
    assert.equal(await readFile(join(archiveRoot, "2026-03", ".runner-run_a.stderr"), "utf8"), "a\n");
    assert.ok(!existsSync(join(runDir, ".runner-run_a.stderr")));
    assert.equal(await readFile(join(runDir, ".runner-run_b.stderr"), "utf8"), "b\n", "冲突时原处保留");
    assert.equal(await readFile(join(archiveRoot, "2026-03", ".runner-run_b.stderr"), "utf8"), "pre-existing\n", "预置目标未被覆盖");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("B90: runs prune 删超龄转录后 runner stderr 删不掉时，不回滚转录并报告失败", async () => {
  const dir = await makeRunDir();
  try {
    const oldTs = new Date(Date.now() - 8 * 86_400_000).toISOString();
    await writeJsonl(dir, "run_held", [{ type: "run.started", ts: oldTs }]);
    // 用同名目录代替文件：unlink 必定失败（Windows 上是 EPERM），模拟被别的进程
    // 不带删除共享地开着的文件。
    await mkdir(join(dir, ".runner-run_held.stderr"));

    const lines = cli(["runs", "prune", "--older-than", "7d"], dir).split(/\r?\n/);
    assert.equal(lines.length, 3);
    assert.equal(lines[0], "Pruned run_held.jsonl");
    assert.match(lines[1], /^Failed to remove \.runner-run_held\.stderr: E[A-Z]+$/);
    assert.equal(lines[2], "Pruned 1, kept 0");
    assert.ok(!existsSync(join(dir, "run_held.jsonl")), "转录已删不回滚");
    assert.ok(existsSync(join(dir, ".runner-run_held.stderr")), "stderr 仍留原处");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("B90: runs prune --archive 对 projects/<slug>/ 桶里的转录，从基础 runDir 带走它的 runner stderr 文件", async () => {
  const { root, runDir, archiveRoot } = await makeRunTree();
  try {
    const bucket = join(runDir, "projects", "demo-0000aaaa");
    await mkdir(bucket, { recursive: true });
    await writeJsonl(bucket, "run_d", [{ type: "run.started", ts: "2026-03-15T00:00:00.000Z" }]);
    await writeFile(join(runDir, ".runner-run_d.stderr"), "d\n", "utf8");

    const lines = cli(["runs", "prune", "--older-than", "7d", "--archive"], runDir).split(/\r?\n/);
    assert.deepEqual(lines, [
      "Archived run_d.jsonl -> runs-archive/2026-03/run_d.jsonl",
      "Archived .runner-run_d.stderr -> runs-archive/2026-03/.runner-run_d.stderr",
      "Archived 1, skipped 0 (conflict), kept 0",
    ]);
    assert.equal(await readFile(join(archiveRoot, "2026-03", ".runner-run_d.stderr"), "utf8"), "d\n");
    assert.ok(!existsSync(join(bucket, "run_d.jsonl")));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("B90: runs prune --archive 转录因冲突被跳过时，它的 runner stderr 文件也不动", async () => {
  const { root, runDir, archiveRoot } = await makeRunTree();
  try {
    await writeJsonl(runDir, "run_c", [{ type: "run.started", ts: "2026-03-15T00:00:00.000Z" }]);
    await writeFile(join(runDir, ".runner-run_c.stderr"), "c\n", "utf8");
    await mkdir(join(archiveRoot, "2026-03"), { recursive: true });
    await writeFile(join(archiveRoot, "2026-03", "run_c.jsonl"), "{}\n", "utf8");

    const lines = cli(["runs", "prune", "--older-than", "7d", "--archive"], runDir).split(/\r?\n/);
    assert.deepEqual(lines, [
      "Skipped run_c.jsonl (conflict: runs-archive/2026-03/run_c.jsonl already exists)",
      "Archived 0, skipped 1 (conflict), kept 0",
    ]);
    assert.equal(await readFile(join(runDir, ".runner-run_c.stderr"), "utf8"), "c\n");
    assert.ok(!existsSync(join(archiveRoot, "2026-03", ".runner-run_c.stderr")));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("R23-B1: --archive 带值形状（--archive yes）仍走归档而非静默删除（auditor F3 钉）", async () => {
  // parseOptions 对 `--archive 值` 会给 options.archive 赋字符串值——实现用
  // Boolean(options.archive) 判定（宁可归档不可误删）。本测试钉住该 truthy
  // 语义：改回 === true 会让字符串形状静默落回 unlink 永久删除路径。
  const { root, runDir, archiveRoot } = await makeRunTree();
  try {
    await writeJsonl(runDir, "run_val", [
      { type: "run.started", ts: "2026-03-15T00:00:00.000Z" },
    ]);

    const output = cli(["runs", "prune", "--older-than", "7d", "--archive", "yes"], runDir);
    assert.ok(output.includes("Archived 1,"), "字符串形状仍归档（不是 Pruned）");
    assert.ok(!output.includes("Pruned run_val"), "不得走删除路径");
    assert.ok(!existsSync(join(runDir, "run_val.jsonl")), "源文件已移走");
    assert.ok(existsSync(join(archiveRoot, "2026-03", "run_val.jsonl")), "目标在归档目录");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("R23-B1: 末事件无 ts（ts=0 按最老）→ 归档月份按文件 mtime 兜底（auditor F4 钉）", async () => {
  // 可达形状：末条绑定事件缺 ts / 整份只有外 run 信封行 / 空事件——判龄 ts=0
  // 按最老处理（与删除路径同语义），月份无 ts 可用 → 文件 mtime 月。
  const { root, runDir, archiveRoot } = await makeRunTree();
  try {
    await writeJsonl(runDir, "run_nots", [
      { type: "run.started" }, // 无 ts
    ]);

    const before = new Date().toISOString().slice(0, 7);
    cli(["runs", "prune", "--older-than", "7d", "--archive"], runDir);
    const after = new Date().toISOString().slice(0, 7);
    assert.ok(!existsSync(join(runDir, "run_nots.jsonl")), "ts=0 按最老 → 已归档");
    // 归档目录下应恰有一个月份子目录；夹具刚创建，mtime 月 = 当前月
    // （若测试恰好跨月界运行，before/after 二者之一即该目录名——月界窗口
    // 属可接受环境形状，其余断言不受影响）。
    const months = (await readdir(archiveRoot)).filter((m) => m === before || m === after);
    assert.equal(months.length, 1, "恰一个 mtime 兜底月份子目录");
    assert.ok(existsSync(join(archiveRoot, months[0], "run_nots.jsonl")), "文件在 mtime 月份目录内");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("runs grep finds matching runs by pattern", async () => {
  const dir = await makeRunDir();
  try {
    await writeJsonl(dir, "run_aaa", [
      { type: "run.started", ts: "2026-06-12T10:00:00.000Z", cwd: "D:/projects/alpha" },
      { type: "messages.collected", ts: "2026-06-12T10:01:00.000Z" },
    ]);
    await writeJsonl(dir, "run_bbb", [
      { type: "run.started", ts: "2026-06-12T11:00:00.000Z", cwd: "D:/projects/beta" },
    ]);

    const output = cli(["runs", "grep", "alpha"], dir);
    const lines = output.split(/\r?\n/);
    assert.ok(lines.some((l) => l.includes("run_aaa")));
    assert.ok(!lines.some((l) => l.includes("run_bbb")));
    assert.ok(lines.some((l) => l.includes("Matched 1")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("第 312 批修订: runs grep 不匹配只给 Owner 汇总的 model_request；dashboard 时长不计它", async () => {
  const dir = await makeRunDir();
  try {
    await writeJsonl(dir, "run_owner_telemetry", [
      { type: "run.started", ts: "2026-06-12T10:00:00.000Z", cwd: "D:/projects/alpha" },
      { type: "run.state_change", from: "running", to: "completed", reason: "done", ts: "2026-06-12T10:00:05.000Z" },
      { type: "run.event", kind: "command", command: "real-visible-needle", ts: "2026-06-12T10:00:10.000Z" },
      { type: "run.event", kind: "model_request", basis: "step", outputTokens: 987654, generationMs: 123456789, ts: "2026-06-12T10:01:40.000Z" },
    ]);
    // 只出现在 model_request 里的字段/数字搜不到
    const hidden = cli(["runs", "grep", "987654", "--format", "json"], dir);
    assert.equal(JSON.parse(hidden).matched, 0, "model_request 不参与 runs grep 匹配");
    const hiddenByKind = cli(["runs", "grep", "model_request", "--format", "json"], dir);
    assert.equal(JSON.parse(hiddenByKind).matched, 0);
    // 可见事件照常搜到
    const visible = cli(["runs", "grep", "real-visible-needle", "--format", "json"], dir);
    assert.equal(JSON.parse(visible).matched, 1);

    const dash = JSON.parse(cli(["runs", "dashboard", "--format", "json"], dir));
    const row = dash.rows.find((r) => r.runId === "run_owner_telemetry");
    assert.equal(row.ageMs, 10_000, "dashboard 运行时长算到末条可见事件（10s），不含 model_request 的 100s");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runs grep requires pattern", async () => {
  assert.throws(
    () => cli(["runs", "grep"]),
    /requires/,
  );
});

test("runs metrics <runId> 显示 state/duration/tokens", async () => {
  const dir = await makeRunDir();
  try {
    await writeJsonl(dir, "run_met", [
      { type: "run.started", backend: "claude-code", ts: "2026-06-15T10:00:00.000Z" },
      { type: "run.state_change", to: "completed" },
      { type: "run.metrics", tokens: { input: 100, output: 50 }, costUsd: 0.02 },
      { type: "run.completed", ts: "2026-06-15T10:00:30.000Z" },
    ]);
    const output = cli(["runs", "metrics", "run_met"], dir);
    assert.ok(output.includes("state:    completed"));
    assert.ok(output.includes("input=100"));
    assert.ok(output.includes("output=50"));
    assert.ok(output.includes("30.0s"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runs metrics --summary 聚合多 run", async () => {
  const dir = await makeRunDir();
  try {
    await writeJsonl(dir, "run_a", [
      { type: "run.started", backend: "claude-code", ts: "2026-06-15T10:00:00.000Z" },
      { type: "run.state_change", to: "completed" },
      { type: "run.metrics", tokens: { input: 100, output: 50 } },
      { type: "run.completed", ts: "2026-06-15T10:00:30.000Z" },
    ]);
    await writeJsonl(dir, "run_b", [
      { type: "run.started", backend: "claude-code", ts: "2026-06-15T11:00:00.000Z" },
      { type: "run.state_change", to: "failed" },
      { type: "run.metrics", tokens: { input: 200, output: 0 } },
      { type: "run.completed", ts: "2026-06-15T11:00:10.000Z" },
    ]);
    const output = cli(["runs", "metrics", "--summary"], dir);
    assert.ok(output.includes("Total runs: 2"));
    assert.ok(output.includes("Success rate: 50%"));
    assert.ok(output.includes("input=300"));
    assert.ok(output.includes("output=50"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runs metrics --summary: worker 提问单独计数、不进成功率分母；没有提问时不打印提问行", async () => {
  const dir = await makeRunDir();
  try {
    await writeJsonl(dir, "run_m_done", [
      { type: "run.started", backend: "claude-code", ts: "2026-06-15T10:00:00.000Z" },
      { type: "run.state_change", to: "completed" },
      { type: "run.metrics", tokens: { input: 100, output: 50 } },
      { type: "run.completed", ts: "2026-06-15T10:00:30.000Z" },
    ]);
    await writeJsonl(dir, "run_m_question", [
      { type: "run.started", backend: "claude-code", ts: "2026-06-15T11:00:00.000Z" },
      { type: "run.state_change", from: "running", to: "failed", reason: "worker_question" },
      { type: "run.worker_question", kind: "lead_decision_required" },
    ]);
    const output = cli(["runs", "metrics", "--summary"], dir);
    assert.ok(output.includes("Total runs: 2"));
    assert.ok(output.includes("Success rate: 100%"), output);
    assert.ok(output.includes("Worker questions: 1"), output);

    // 没有提问时文本不打印这一行（JSON 里字段照旧为 0）。
    rmSync(join(dir, "run_m_question.jsonl"), { force: true });
    const plain = cli(["runs", "metrics", "--summary"], dir);
    assert.ok(!plain.includes("Worker questions"), plain);
    const json = JSON.parse(cli(["runs", "metrics", "--summary", "--format", "json"], dir));
    assert.equal(json.workerQuestions, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runs metrics --format json 输出 JSON", async () => {
  const dir = await makeRunDir();
  try {
    await writeJsonl(dir, "run_j", [
      { type: "run.started", backend: "claude-code", ts: "2026-06-15T10:00:00.000Z" },
      { type: "run.state_change", to: "completed" },
      { type: "run.metrics", tokens: { input: 10 }, costUsd: 0.001 },
      { type: "run.completed", ts: "2026-06-15T10:00:05.000Z" },
    ]);
    const output = cli(["runs", "metrics", "run_j", "--format", "json"], dir);
    const parsed = JSON.parse(output);
    assert.equal(parsed.runId, "run_j");
    assert.equal(parsed.state, "completed");
    assert.equal(parsed.tokens.input, 10);
    assert.equal(parsed.usageScope, "run");
    assert.deepEqual(parsed.selfTokens, { input: 10 });
    assert.equal(parsed.costUsd, 0.001);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runs metrics <runId> 输出自身用量、缓存占比与首个请求缓存占比", async () => {
  const dir = await makeRunDir();
  try {
    await writeJsonl(dir, "run_self", [
      { type: "run.started", backend: "kimi-web", ts: "2026-06-15T10:00:00.000Z" },
      { type: "run.state_change", to: "completed" },
      {
        type: "run.metrics",
        tokens: { input: 90, output: 10, cacheRead: 10 },
        usageScope: "run",
        firstRequest: { input: 20, cacheRead: 5 },
      },
      { type: "run.completed", ts: "2026-06-15T10:00:05.000Z" },
    ]);
    const output = cli(["runs", "metrics", "run_self"], dir);
    assert.match(output, /scope:\s+this run/);
    assert.match(output, /self:\s+input=90 output=10 cacheRead=10/);
    assert.match(output, /cache:\s+10\.0%/);
    assert.match(output, /first:\s+input=20 cacheRead=5 cache=20\.0%/);
    const parsed = JSON.parse(cli(["runs", "metrics", "run_self", "--format", "json"], dir));
    assert.equal(parsed.usageScope, "run");
    assert.deepEqual(parsed.selfTokens, { input: 90, output: 10, cacheRead: 10 });
    assert.equal(parsed.cacheRatio, 0.1);
    assert.deepEqual(parsed.firstRequest, { input: 20, cacheRead: 5 });
    assert.equal(parsed.firstRequestCacheRatio, 0.2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function lineageEvents({ rootId = "run_lin_root" } = {}) {
  const root = [
    { type: "run.started", backend: "zcode", ts: "2026-06-15T10:00:00.000Z" },
    { type: "session.created", backend: "zcode", backendSessionId: "sess_lineage" },
    { type: "run.session_reuse", mode: "run_lineage", turn: "first", rootRunId: rootId },
    {
      type: "run.metrics",
      tokens: { input: 100, output: 10, cacheRead: 0 },
      usageScope: "session",
      firstRequest: { input: 90, cacheRead: 0 },
    },
    { type: "run.completed", ts: "2026-06-15T10:00:30.000Z" },
  ];
  const child = (parentId, input, output, ts) => [
    { type: "run.started", backend: "zcode", ts },
    { type: "session.created", backend: "zcode", backendSessionId: "sess_lineage" },
    { type: "run.background_submitted", continuation: true, parentRunId: parentId, rootRunId: rootId },
    { type: "run.session_reuse", mode: "run_lineage", turn: "resume", rootRunId: rootId },
    { type: "run.metrics", tokens: { input, output, cacheRead: 0 }, usageScope: "session" },
    { type: "run.completed", ts },
  ];
  return { root, child };
}

async function seedLineage(dir) {
  const { root, child } = lineageEvents();
  await writeJsonl(dir, "run_lin_root", root);
  await writeJsonl(dir, "run_lin_child1", child("run_lin_root", 160, 12, "2026-06-15T10:01:00.000Z"));
  await writeJsonl(dir, "run_lin_child2", child("run_lin_child1", 200, 14, "2026-06-15T10:02:00.000Z"));
}

test("runs metrics --lineage 从根到最新列出各轮并给自身用量合计", async () => {
  const dir = await makeRunDir();
  try {
    await seedLineage(dir);
    const text = cli(["runs", "metrics", "run_lin_child2", "--lineage"], dir);
    const lines = text.split(/\r?\n/);
    const rootLine = lines.findIndex((line) => line.startsWith("run_lin_root"));
    const child1Line = lines.findIndex((line) => line.startsWith("run_lin_child1"));
    const child2Line = lines.findIndex((line) => line.startsWith("run_lin_child2"));
    assert.ok(rootLine >= 0 && child1Line > rootLine && child2Line > child1Line,
      "谱系从根到最新排序");
    assert.match(text, /lineage:\s+3 run\(s\)/);
    assert.match(text, /Self usage unknown: 0 run\(s\)/);

    const parsed = JSON.parse(cli(["runs", "metrics", "run_lin_child2", "--lineage", "--format", "json"], dir));
    assert.equal(parsed.rootRunId, "run_lin_root");
    assert.deepEqual(parsed.lineage.map((row) => row.runId),
      ["run_lin_root", "run_lin_child1", "run_lin_child2"]);
    assert.deepEqual(parsed.lineage.map((row) => row.selfTokens),
      [{ input: 100, output: 10, cacheRead: 0 }, { input: 60, output: 2, cacheRead: 0 }, { input: 40, output: 2, cacheRead: 0 }]);
    assert.deepEqual(parsed.total, {
      selfTokens: { input: 200, output: 14, cacheRead: 0 },
      unknownSelfUsageCount: 0,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runs metrics <runId> 会话累计续轮减父运行；父转录缺失 → 自身未知", async () => {
  const dir = await makeRunDir();
  try {
    await seedLineage(dir);
    const childText = cli(["runs", "metrics", "run_lin_child1"], dir);
    assert.match(childText, /scope:\s+session cumulative/);
    assert.match(childText, /self:\s+input=60 output=2 cacheRead=0/);

    await writeJsonl(dir, "run_lin_orphan", [
      { type: "run.started", backend: "zcode", ts: "2026-06-15T10:03:00.000Z" },
      { type: "session.created", backend: "zcode", backendSessionId: "sess_orphan" },
      { type: "run.background_submitted", continuation: true, parentRunId: "run_lin_missing", rootRunId: "run_lin_missing" },
      { type: "run.session_reuse", mode: "run_lineage", turn: "resume", rootRunId: "run_lin_missing" },
      { type: "run.metrics", tokens: { input: 300, output: 20 }, usageScope: "session" },
    ]);
    const orphanText = cli(["runs", "metrics", "run_lin_orphan"], dir);
    assert.match(orphanText, /self:\s+unknown \(no_prior_turn\)/);
    assert.match(orphanText, /cache:\s+\(unknown\)/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runs metrics --summary 按自身用量相加：会话累计三轮合计 200 不是 460", async () => {
  const dir = await makeRunDir();
  try {
    await seedLineage(dir);
    const text = cli(["runs", "metrics", "--summary"], dir);
    assert.match(text, /Tokens \(self\): input=200 output=14/);
    assert.ok(!text.includes("input=460"), "会话累计不得重复计入");
    assert.match(text, /Self usage unknown: 0 run\(s\)/);
    const parsed = JSON.parse(cli(["runs", "metrics", "--summary", "--format", "json"], dir));
    assert.equal(parsed.totalTokens.input, 200);
    assert.equal(parsed.unknownSelfUsageCount, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});


test("runs metrics --lineage 只采信 runId 与转录一致的事件（同文件无信封伪造 root 不纳入）", async () => {
  const dir = await makeRunDir();
  try {
    await seedLineage(dir);
    const otherId = "run_other";
    const lines = [
      JSON.stringify({
        type: "run.started", runId: otherId, agentId: "test", backend: "zcode",
        ts: "2026-06-15T11:00:00.000Z",
      }),
      JSON.stringify({
        type: "run.metrics", runId: otherId, agentId: "test",
        tokens: { input: 900, output: 1 }, usageScope: "run",
        ts: "2026-06-15T11:00:10.000Z",
      }),
      // 无 runId 的伪造行：声称属于根线系，但不可绑定到本转录运行。
      JSON.stringify({
        type: "run.session_reuse", mode: "run_lineage", turn: "first",
        rootRunId: "run_lin_root", ts: "2026-06-15T11:00:20.000Z",
      }),
    ];
    await writeFile(join(dir, `${otherId}.jsonl`), `${lines.join("\n")}\n`, "utf8");

    const parsed = JSON.parse(cli(["runs", "metrics", "run_lin_root", "--lineage", "--format", "json"], dir));
    assert.deepEqual(parsed.lineage.map((row) => row.runId),
      ["run_lin_root", "run_lin_child1", "run_lin_child2"],
      "无 runId 的伪造 root 事实不得把 run_other 纳入线系");
    assert.equal(parsed.total.selfTokens.input, 200, "合计仍是 100+60+40，不是 +900");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runs metrics <runId> 停止的兄弟轮无 metrics → 后续轮自身未知（按会话紧邻前一轮）", async () => {
  const dir = await makeRunDir();
  try {
    const session = (runId, ts) => ({ type: "session.created", backend: "zcode", backendSessionId: "sess_sibling", ts });
    await writeJsonl(dir, "run_sib_root", [
      { type: "run.started", backend: "zcode", ts: "2026-06-15T10:00:00.000Z" },
      session("run_sib_root", "2026-06-15T10:00:00.000Z"),
      { type: "run.session_reuse", mode: "run_lineage", turn: "first", rootRunId: "run_sib_root" },
      { type: "run.metrics", tokens: { input: 219059, output: 1 }, usageScope: "session" },
    ]);
    await writeJsonl(dir, "run_sib_stopped", [
      { type: "run.started", backend: "zcode", ts: "2026-06-15T10:01:00.000Z" },
      session("run_sib_stopped", "2026-06-15T10:01:00.000Z"),
      { type: "run.background_submitted", continuation: true, parentRunId: "run_sib_root", rootRunId: "run_sib_root" },
      { type: "run.session_reuse", mode: "run_lineage", turn: "resume", rootRunId: "run_sib_root" },
      // 被用户停止：没有 run.metrics。
    ]);
    await writeJsonl(dir, "run_sib_next", [
      { type: "run.started", backend: "zcode", ts: "2026-06-15T10:02:00.000Z" },
      session("run_sib_next", "2026-06-15T10:02:00.000Z"),
      { type: "run.background_submitted", continuation: true, parentRunId: "run_sib_root", rootRunId: "run_sib_root" },
      { type: "run.session_reuse", mode: "run_lineage", turn: "resume", rootRunId: "run_sib_root" },
      { type: "run.metrics", tokens: { input: 300948, output: 2 }, usageScope: "session" },
    ]);

    const text = cli(["runs", "metrics", "run_sib_next"], dir);
    assert.match(text, /self:\s+unknown \(prior_usage_unreadable\)/,
      "紧邻前一轮（停止的兄弟轮）没有 metrics → 未知，不拿更早的父轮冒充");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});


test("runs metrics 谱系中间轮读不出 native id → 单运行与 --lineage 都不越过它减根轮", async () => {
  const dir = await makeRunDir();
  try {
    const session = (runId, id, ts) => ({ type: "session.created", backend: "codex", backendSessionId: id, ts });
    await writeJsonl(dir, "run_stop_root", [
      { type: "run.started", backend: "codex", ts: "2026-06-15T10:00:00.000Z" },
      session("run_stop_root", "thread_stop", "2026-06-15T10:00:00.000Z"),
      { type: "run.session_reuse", mode: "run_lineage", turn: "first", rootRunId: "run_stop_root" },
      { type: "run.metrics", tokens: { input: 100 }, usageScope: "session" },
    ]);
    await writeJsonl(dir, "run_stop_middle", [
      { type: "run.started", backend: "codex", ts: "2026-06-15T10:01:00.000Z" },
      // 被停止的进程型中间轮：只剩 proc_<pid>，没有 native 绑定事实。
      session("run_stop_middle", "proc_123", "2026-06-15T10:01:00.000Z"),
      { type: "run.background_submitted", continuation: true, parentRunId: "run_stop_root", rootRunId: "run_stop_root" },
      { type: "run.session_reuse", mode: "run_lineage", turn: "resume", rootRunId: "run_stop_root" },
      // 无 metrics。
    ]);
    await writeJsonl(dir, "run_stop_next", [
      { type: "run.started", backend: "codex", ts: "2026-06-15T10:02:00.000Z" },
      session("run_stop_next", "thread_stop", "2026-06-15T10:02:00.000Z"),
      { type: "run.background_submitted", continuation: true, parentRunId: "run_stop_root", rootRunId: "run_stop_root" },
      { type: "run.session_reuse", mode: "run_lineage", turn: "resume", rootRunId: "run_stop_root" },
      { type: "run.metrics", tokens: { input: 200 }, usageScope: "session" },
    ]);

    const text = cli(["runs", "metrics", "run_stop_next"], dir);
    assert.match(text, /self:\s+unknown \(prior_session_unreadable\)/,
      "紧邻前一轮读不出会话 id → 未知，不得越过它减根轮得 100");

    const parsed = JSON.parse(cli(["runs", "metrics", "run_stop_next", "--lineage", "--format", "json"], dir));
    assert.deepEqual(parsed.lineage.map((row) => row.runId),
      ["run_stop_root", "run_stop_middle", "run_stop_next"]);
    assert.equal(parsed.lineage.find((row) => row.runId === "run_stop_next").selfTokens, null);
    assert.deepEqual(parsed.total.selfTokens, { input: 100 }, "合计只含根轮，不含下一轮的跨轮消耗");
    assert.equal(parsed.total.unknownSelfUsageCount, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runs metrics 文本缓存分母按后端声明：codex input 含缓存 → 分母写 input", async () => {
  const dir = await makeRunDir();
  try {
    await writeJsonl(dir, "run_codex_cache", [
      { type: "run.started", backend: "codex", ts: "2026-06-15T10:00:00.000Z" },
      { type: "run.metrics", tokens: { input: 200, output: 10, cacheRead: 120 }, usageScope: "session" },
    ]);
    const text = cli(["runs", "metrics", "run_codex_cache"], dir);
    assert.match(text, /cache:\s+60\.0% \(cacheRead=120 \/ input=200\)/);
    assert.ok(!text.includes("input+cacheRead=320"), "展示分母必须与算比例用的分母同源");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});


test("stop on process-type run: 不报 'no session metadata'，走 taskkill 路径", async () => {
  const dir = await makeRunDir();
  try {
    // 进程型 run：session.created 带 backendSessionId=proc_<pid>，无 serveUrl
    await writeJsonl(dir, "run_proc_stop", [
      { type: "run.started", backend: "claude-code" },
      { type: "session.created", backend: "process", backendSessionId: "proc_999999" },
      { type: "prompt.sent", prompt: "test" },
      { type: "run.submitted" },
    ]);

    // 修复前：抛 "no session metadata"。
    // 修复后：进程型走 taskkill（PID 999999 不存在，taskkill 返回非零但 stop 不抛错，
    // 写 stop_requested + state_change→aborted + 提示进程型）。
    // 决定 0069：stop 必带看到的转录位置与理由（夹具无 seq → 位置为 0；经 shell 拼接，理由不带空格）。
    const output = cli(["stop", "run_proc_stop", "--observed-seq", "0", "--reason", "test-process-stop-path"], dir);
    // 不抛错即通过；进程型 stop 应有明确提示而非 session 报错
    assert.ok(!/no session metadata/i.test(output), "进程型 run 不应报 session 错误");
    assert.match(output, /process|进程|taskkill|proc_/i, "应提示走进程型 kill 路径");
    assert.match(output, /"stopped": true/, "应标记 stopped=true");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// 注：serve stop 路径（abort+verifyStopQuiet）的正确性由 test/backends/serveStopVerify.test.js
// 守护（纯函数层）。这里不重复端到端——它要连真实 serve 才能完整验证，连假 serve 会因
// fetch 无超时挂 55s，拖慢 suite 且无额外价值。C1 的分流逻辑由上面的进程型测试覆盖。

// --- N4b 修复：collect 支持进程型 run（从 transcript 重建产出）---
// TD-77 子项 A 扩展：collect 现重建所有 run.event kind（不只 message），输出事件时间线。
test("collect on process-type run: 从 transcript 重建 message，不报 session 错误", async () => {
  const dir = await makeRunDir();
  try {
    // 进程型 run 的 transcript（N4 修复后 message 落 run.event kind=message）
    await writeJsonl(dir, "run_proc_collect", [
      { type: "run.started", backend: "claude-code" },
      { type: "session.created", backend: "process", backendSessionId: "proc_12345" },
      { type: "prompt.sent", prompt: "say hi" },
      { type: "run.submitted" },
      { type: "run.event", kind: "message", role: "assistant", parts: [{ type: "text", text: "Hello from worker" }] },
      { type: "run.event", kind: "tool_use", tool: "Read", input: { file_path: "a.txt" } },
      { type: "run.completed" },
    ]);

    // 修复前：抛 "no session metadata"。
    // TD-77A 后：进程型 run 从 transcript 重建所有 run.event kind（事件时间线），返回。
    const output = cli(["collect", "run_proc_collect"], dir);
    assert.ok(!/no session metadata/i.test(output), "进程型 run 不应报 session 错误");
    const parsed = JSON.parse(output);
    // 应返回重建的事件时间线（含 message 与非 message kind）
    const data = parsed.data ?? parsed;
    assert.ok(Array.isArray(data), "应返回重建数组");
    const assistant = data.find((m) => m.kind === "message" && m.role === "assistant");
    assert.ok(assistant, "应含 assistant message");
    const text = (assistant.parts ?? []).map((p) => p.text).filter(Boolean).join("");
    assert.equal(text, "Hello from worker", "应重建出 assistant 文字产出");
    // TD-77A：非 message kind 也应重建（旧实现会丢）
    assert.ok(data.find((m) => m.kind === "tool_use"), "应含 tool_use（TD-77A 重建所有 kind）");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- TD-102 Batch 1B: runs 聚合排除 wf_* 转录（wf_ 为归档旧文件的历史兼容，决定 0094） ---

test("TD-102: runs list excludes wf_* transcripts", async () => {
  const dir = await makeRunDir();
  try {
    await writeJsonl(dir, "run_real", [
      { type: "run.started", ts: "2026-07-10T10:00:00.000Z" },
      { type: "run.state_change", to: "completed" },
      { type: "run.completed", ts: "2026-07-10T10:01:00.000Z" },
    ]);
    await writeJsonl(dir, "wf_test", [
      { type: "workflow.started", ts: "2026-07-10T11:00:00.000Z" },
      { type: "workflow.completed", completed: false, ts: "2026-07-10T11:01:00.000Z" },
    ]);

    const output = cli(["runs", "list"], dir);
    const lines = output.split(/\r?\n/);
    // 只含 run_real，不含 wf_test
    assert.ok(lines.some((l) => l.startsWith("run_real")), "含 run_real");
    assert.ok(!lines.some((l) => l.startsWith("wf_test")), "不含 wf_* workflow transcript");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("TD-102: runs summary excludes wf_* transcripts", async () => {
  const dir = await makeRunDir();
  try {
    await writeJsonl(dir, "run_a", [
      { type: "run.started", ts: "2026-07-10T10:00:00.000Z" },
      { type: "run.state_change", to: "completed" },
      { type: "run.completed", ts: "2026-07-10T10:01:00.000Z" },
    ]);
    await writeJsonl(dir, "wf_fail", [
      { type: "workflow.started", ts: "2026-07-10T11:00:00.000Z" },
      { type: "workflow.completed", completed: false, ts: "2026-07-10T11:01:00.000Z" },
    ]);

    const output = cli(["runs", "summary"], dir);
    // 只算 1 个 run，不是 2 个
    assert.match(output, /Total runs:\s*1/, "summary 只计 1 个 run（排除 wf_*）");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("TD-102: runs metrics --summary excludes wf_* transcripts", async () => {
  const dir = await makeRunDir();
  try {
    await writeJsonl(dir, "run_x", [
      { type: "run.started", backend: "claude-code", ts: "2026-07-10T10:00:00.000Z" },
      { type: "run.state_change", to: "completed" },
      { type: "run.metrics", tokens: { input: 100, output: 50 } },
      { type: "run.completed", ts: "2026-07-10T10:01:00.000Z" },
    ]);
    await writeJsonl(dir, "wf_metrics", [
      { type: "workflow.started", ts: "2026-07-10T11:00:00.000Z" },
      { type: "workflow.completed", completed: true, ts: "2026-07-10T11:01:00.000Z" },
    ]);

    const output = cli(["runs", "metrics", "--summary"], dir);
    assert.match(output, /Total runs:\s*1/, "metrics summary 只计 1 个 run");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("TD-102: runs dashboard --format json excludes wf_* transcripts", async () => {
  const dir = await makeRunDir();
  try {
    await writeJsonl(dir, "run_d", [
      { type: "run.started", ts: "2026-07-10T10:00:00.000Z" },
      { type: "run.state_change", to: "completed" },
      { type: "run.completed", ts: "2026-07-10T10:01:00.000Z" },
    ]);
    await writeJsonl(dir, "wf_dash", [
      { type: "workflow.started", ts: "2026-07-10T11:00:00.000Z" },
      { type: "workflow.completed", completed: false, ts: "2026-07-10T11:01:00.000Z" },
    ]);

    const output = cli(["runs", "dashboard", "--format", "json"], dir);
    const parsed = JSON.parse(output);
    assert.equal(parsed.summary.total, 1, "dashboard 只含 1 个 run");
    assert.ok(parsed.rows.every((r) => !r.runId.startsWith("wf_")), "dashboard rows 无 wf_*");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("TD-102: direct status wf_* still works and reports failed for completed:false（归档旧转录的读侧兼容，决定 0094）", async () => {
  const dir = await makeRunDir();
  try {
    await writeJsonl(dir, "wf_direct", [
      { type: "workflow.started", ts: "2026-07-10T11:00:00.000Z" },
      { type: "workflow.completed", completed: false, ts: "2026-07-10T11:01:00.000Z" },
    ]);

    const output = cli(["status", "wf_direct"], dir);
    // 直接 status 应仍可用，且报告 failed（不是 completed）
    assert.match(output, /failed/i, "direct status wf_* 应报 failed（completed:false）");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ===== TD-153 残余实施批：runs list --state / --since（service 层纯测试） =====
//
// 状态枚举（WQ-02）：
//   - 正常：各闭集状态命中 / 时间窗新鲜保留、超龄排除、下界含端
//   - 缺失：runDir 不存在（校验先于扫描——非法输入照报错）、空目录（零结果）
//   - 非法输入：stateFilter 非闭集值 / sinceMs 非有限非负 / activeOnly × stateFilter
//   - 不可解析：malformed transcript 照旧静默跳过（LIST-05 同款，不因新 flag 改变）
//   - unparseable 时间：updatedAt null（绑定事件无 ts）→ --since fail-closed 排除
//   - legacy 回退：全无信封文件按末事件 ts 判窗（与 --latest 排序同语义档）
//   - 篡改探针：外 run 伪造尾条不得翻转 --state/--since 过滤结果（绑定纪律）
//   - 组合：--state × --since × --agent × --latest 任意叠加，输出形状不变
//   不适用：loading/异步态——listRuns 是单次查询，无 UI 异步状态机。

/** TD-153：固定时间基（注入 nowMs，全确定性）。 */
const TD153_NOW = Date.parse("2026-09-19T12:00:00.000Z");
const TD153_DAY = 86_400_000;
const td153Iso = (ms) => new Date(ms).toISOString();

test("TD-153: listRuns stateFilter 过滤闭集投影（failed/completed/running 各自命中；malformed 文件照旧静默跳过；unresolved 计数随过滤集）", async () => {
  const dir = await makeRunDir();
  try {
    await writeJsonl(dir, "run_fail", [
      { type: "run.started", ts: td153Iso(TD153_NOW - TD153_DAY) },
      { type: "run.state_change", from: "running", to: "failed", reason: "r", ts: td153Iso(TD153_NOW - TD153_DAY + 1000) },
    ]);
    await writeJsonl(dir, "run_done", [
      { type: "run.started", ts: td153Iso(TD153_NOW - TD153_DAY) },
      { type: "run.state_change", from: "running", to: "completed", reason: "r", ts: td153Iso(TD153_NOW - TD153_DAY + 1000) },
    ]);
    // 非终态且无 .owner 心跳（unresolved）——--state running 应保留
    await writeJsonl(dir, "run_live", [
      { type: "run.started", ts: td153Iso(TD153_NOW - TD153_DAY) },
      { type: "run.state_change", from: "pending", to: "running", reason: "r", ts: td153Iso(TD153_NOW - TD153_DAY + 1000) },
    ]);
    // malformed transcript：skip-silently 既有路径（新 flag 不改变）
    await writeFile(join(dir, "run_broken.jsonl"), "NOT VALID JSON\n", "utf8");

    const failed = await listRuns({ runDir: dir, stateFilter: "failed", knownAgentIds: [], validateAgentIds: false });
    assert.deepEqual(failed.runs.map((r) => r.runId), ["run_fail"], "--state failed 只留 failed");
    assert.equal(failed.runs[0].state, "failed");
    assert.equal(failed.matchedCount, 1);

    const done = await listRuns({ runDir: dir, stateFilter: "completed", knownAgentIds: [], validateAgentIds: false });
    assert.deepEqual(done.runs.map((r) => r.runId), ["run_done"], "--state completed 只留 completed");

    const live = await listRuns({ runDir: dir, stateFilter: "running", knownAgentIds: [], validateAgentIds: false });
    assert.deepEqual(live.runs.map((r) => r.runId), ["run_live"], "--state running 保留无心跳非终态（不是 --active 语义）");
    assert.equal(live.runs[0].activityStatus, "unresolved");
    // unresolvedCount 随过滤集（--agent 先例：被过滤掉的 run 不参与健康计数）
    assert.equal(live.unresolvedCount, 1, "入集的非终态无心跳 run 计入 unresolvedCount");
    assert.equal(failed.unresolvedCount, 0, "terminal 过滤集无 unresolved 计数");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("TD-153: listRuns stateFilter 非法值 fail-closed 报错列出闭集（与 RUN_STATES SSOT 零漂移；校验先于扫描）", async () => {
  // runDir 不存在也要先报输入错——证明校验在任何扫描/读取之前
  const missingDir = join(tmpdir(), "wao-td153-nonexistent-" + Date.now());
  await assert.rejects(
    () => listRuns({ runDir: missingDir, stateFilter: "succeeded", knownAgentIds: [] }),
    (err) => {
      assert.ok(err instanceof Error);
      assert.ok(err.message.includes("--state"), "报错点名 --state");
      for (const s of RUN_STATES) {
        assert.ok(err.message.includes(s), `闭集成员 ${s} 必须在报错文案中（SSOT 零漂移）`);
      }
      assert.ok(err.message.includes("--state failed"), "给出示例");
      return true;
    },
  );
  // 空目录 + 非法 stateFilter：输入校验仍先行报错（不静默空结果）
  const dir = await makeRunDir();
  try {
    await assert.rejects(
      () => listRuns({ runDir: dir, stateFilter: 42, knownAgentIds: [] }),
      /--state must be one of/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("TD-153: stateFilter 全闭集逐值过滤（RUN_STATES 七值一一构造命中——审计复核补齐，不再只测三值）", async () => {
  const dir = await makeRunDir();
  try {
    // 每个 RUN_STATES 成员构造一个投影恰好为该值的 run——统一经 state_change to=<v>
    // （仅 run.started 无 state_change 的 run 按投影规则是 running 不是 pending）。
    for (const v of RUN_STATES) {
      await writeJsonl(dir, `run_${v}`, [
        { type: "run.started", ts: td153Iso(TD153_NOW - TD153_DAY) },
        { type: "run.state_change", from: "running", to: v, reason: "r", ts: td153Iso(TD153_NOW - TD153_DAY + 1000) },
      ]);
    }
    for (const v of RUN_STATES) {
      const out = await listRuns({ runDir: dir, stateFilter: v, knownAgentIds: [], validateAgentIds: false });
      assert.deepEqual(out.runs.map((r) => r.runId), [`run_${v}`],
        `--state ${v} 恰好命中唯一 ${v} run（全闭集逐值）`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("TD-153: sinceMs 未来 ts 保留（时钟偏移形状，[now-since,∞) 无上界）与不可解析 ts 排除（Date.parse NaN ≠ null，两种无法定时都 fail-closed）", async () => {
  const dir = await makeRunDir();
  try {
    // 未来 ts：事件时间在 now 之后（机器时钟偏移）——窗无上界，保留不罚
    await writeJsonl(dir, "run_future", [
      { type: "run.started", ts: td153Iso(TD153_NOW + TD153_DAY) },
    ]);
    // 不可解析 ts：updatedAt 非 null 但 Date.parse 为 NaN —— 与 null 同为"无法证明在窗内"，排除
    await writeJsonl(dir, "run_badts", [
      { type: "run.started", ts: "not-a-timestamp" },
    ]);
    const out = await listRuns({
      runDir: dir, sinceMs: 7 * TD153_DAY, nowMs: TD153_NOW,
      knownAgentIds: [], validateAgentIds: false,
    });
    assert.deepEqual(out.runs.map((r) => r.runId), ["run_future"],
      "未来 ts 保留（无上界窗）；不可解析 ts 排除（NaN 与 null 同 fail-closed）");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("TD-153: activeOnly × stateFilter 一切组合 fail-closed 拒绝（含 running——activeOnly 是心跳活性投影，非 state 子集）", async () => {
  const dir = await makeRunDir();
  try {
    for (const v of ["running", "pending", "completed", "failed"]) {
      await assert.rejects(
        () => listRuns({ runDir: dir, activeOnly: true, stateFilter: v, knownAgentIds: [] }),
        /--state cannot be combined with --active/,
        `--active × --state ${v} 必须拒绝`,
      );
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("TD-153: listRuns sinceMs 时间窗（新鲜保留/超龄排除/下界含端；updatedAt 无法定时 fail-closed 排除；缺 ts 无过滤时照常列出）", async () => {
  const dir = await makeRunDir();
  try {
    await writeJsonl(dir, "run_recent", [
      { type: "run.started", ts: td153Iso(TD153_NOW - 3_600_000) },
    ]);
    await writeJsonl(dir, "run_old", [
      { type: "run.started", ts: td153Iso(TD153_NOW - 10 * TD153_DAY) },
    ]);
    // 恰在下界上（NOW - 7d）：含端保留（与 --since inclusive 语义一致）
    await writeJsonl(dir, "run_edge", [
      { type: "run.started", ts: td153Iso(TD153_NOW - 7 * TD153_DAY) },
    ]);
    // 绑定事件无 ts → updatedAt null：不能证明在窗内 → 排除
    await writeJsonl(dir, "run_nots", [
      { type: "run.started" },
    ]);

    const out = await listRuns({
      runDir: dir, sinceMs: 7 * TD153_DAY, nowMs: TD153_NOW,
      knownAgentIds: [], validateAgentIds: false,
    });
    assert.deepEqual(out.runs.map((r) => r.runId), ["run_recent", "run_edge"],
      "窗内新鲜保留（updatedAt desc），恰在含端下界也保留；超龄与无 ts 排除");
    assert.equal(out.matchedCount, 2);

    // 对照：不带 --since 时 run_nots 照常列出（新 flag 不改变无过滤行为）
    const all = await listRuns({ runDir: dir, nowMs: TD153_NOW, knownAgentIds: [], validateAgentIds: false });
    assert.equal(all.runs.length, 4);

    // 非法 sinceMs：非有限/负数 fail-closed
    await assert.rejects(
      () => listRuns({ runDir: dir, sinceMs: Number.NaN, nowMs: TD153_NOW, knownAgentIds: [] }),
      /--since must be a non-negative/,
    );
    await assert.rejects(
      () => listRuns({ runDir: dir, sinceMs: -1, nowMs: TD153_NOW, knownAgentIds: [] }),
      /--since must be a non-negative/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("TD-153: --since 对 legacy 全无信封文件保持历史读法（末事件 ts 判窗，与 --latest 排序同语义档）", async () => {
  const dir = await makeRunDir();
  try {
    // legacy 无信封（事件不带 runId）——boundReportScope 无从绑定 → 历史读法
    await writeFile(join(dir, "run_leg_old.jsonl"),
      JSON.stringify({ type: "run.started", ts: td153Iso(TD153_NOW - 10 * TD153_DAY) }) + "\n", "utf8");
    await writeFile(join(dir, "run_leg_new.jsonl"),
      JSON.stringify({ type: "run.started", ts: td153Iso(TD153_NOW - 3_600_000) }) + "\n", "utf8");

    const out = await listRuns({
      runDir: dir, sinceMs: 7 * TD153_DAY, nowMs: TD153_NOW,
      knownAgentIds: [], validateAgentIds: false,
    });
    assert.deepEqual(out.runs.map((r) => r.runId), ["run_leg_new"],
      "legacy 按末事件 ts 判窗：新鲜保留、超龄排除（不因新 flag 改变 legacy 行为）");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("TD-153 篡改探针：外 run 伪造尾条不得翻转 --state/--since 过滤结果（R20-C C-4 绑定纪律同款）", async () => {
  const dir = await makeRunDir();
  try {
    // run_victim：本 run 绑定事件止于 10 天前的 failed 终态；尾部追加外 run
    // （run_other 信封）的新鲜 ts + run.state_change→running 伪造行。
    await writeJsonl(dir, "run_victim", [
      { type: "run.started", ts: td153Iso(TD153_NOW - 10 * TD153_DAY) },
      { type: "run.state_change", from: "running", to: "failed", reason: "real", ts: td153Iso(TD153_NOW - 10 * TD153_DAY + 1000) },
      { type: "run.state_change", from: "running", to: "running", reason: "forged", ts: td153Iso(TD153_NOW - 60_000), runId: "run_other" },
    ]);

    // (a) --state failed 仍命中：伪造 running 尾条不翻绑定 state
    const st = await listRuns({ runDir: dir, stateFilter: "failed", knownAgentIds: [], validateAgentIds: false });
    assert.deepEqual(st.runs.map((r) => r.runId), ["run_victim"]);

    // (b) --state running 不命中
    const stRun = await listRuns({ runDir: dir, stateFilter: "running", knownAgentIds: [], validateAgentIds: false });
    assert.deepEqual(stRun.runs.map((r) => r.runId), []);

    // (c) --since 1h（只覆盖伪造尾条 ts 的窗）不命中：updatedAt 仍是绑定末条 ts
    const fc = await listRuns({
      runDir: dir, sinceMs: 3_600_000, nowMs: TD153_NOW,
      knownAgentIds: [], validateAgentIds: false,
    });
    assert.deepEqual(fc.runs.map((r) => r.runId), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("TD-153: --state × --since × --agent × --latest 任意叠加（行集叠加、输出形状不变）", async () => {
  const dir = await makeRunDir();
  try {
    // 交叉语料：agent × state × 时间窗（writeJsonl 默认 agentId "test"，可逐事件覆盖）
    await writeJsonl(dir, "run_a", [
      { type: "run.started", ts: td153Iso(TD153_NOW - 1_800_000) },
      { type: "run.state_change", from: "running", to: "failed", reason: "r", ts: td153Iso(TD153_NOW - 1_700_000) },
    ]);
    await writeJsonl(dir, "run_b", [
      { type: "run.started", ts: td153Iso(TD153_NOW - 10 * TD153_DAY) },
      { type: "run.state_change", from: "running", to: "failed", reason: "r", ts: td153Iso(TD153_NOW - 10 * TD153_DAY + 1000) },
    ]);
    await writeJsonl(dir, "run_c", [
      { type: "run.started", agentId: "researcher", ts: td153Iso(TD153_NOW - 7_200_000) },
      { type: "run.state_change", agentId: "researcher", from: "running", to: "failed", reason: "r", ts: td153Iso(TD153_NOW - 7_100_000) },
    ]);
    await writeJsonl(dir, "run_d", [
      { type: "run.started", ts: td153Iso(TD153_NOW - 3_600_000) },
      { type: "run.state_change", from: "running", to: "completed", reason: "r", ts: td153Iso(TD153_NOW - 3_500_000) },
    ]);

    const base = await listRuns({ runDir: dir, nowMs: TD153_NOW, knownAgentIds: [], validateAgentIds: false });
    assert.equal(base.runs.length, 4, "无过滤：交叉语料全列");

    const combo = await listRuns({
      runDir: dir, agentId: "test", stateFilter: "failed", sinceMs: 7 * TD153_DAY, latest: 5,
      nowMs: TD153_NOW, knownAgentIds: [], validateAgentIds: false,
    });
    assert.deepEqual(combo.runs.map((r) => r.runId), ["run_a"],
      "四过滤叠加：agent=test × failed × 7d 窗只剩 run_a");
    assert.equal(combo.matchedCount, 1);

    // --latest 在过滤后截取（matchedCount 是过滤后、截取前计数）
    const one = await listRuns({
      runDir: dir, stateFilter: "failed", sinceMs: 7 * TD153_DAY, latest: 1,
      nowMs: TD153_NOW, knownAgentIds: [], validateAgentIds: false,
    });
    assert.deepEqual(one.runs.map((r) => r.runId), ["run_a"], "failed × 7d 窗为 [run_a, run_c]，--latest 1 取最新");
    assert.equal(one.matchedCount, 2, "matchedCount 计过滤后截取前");

    // 输出形状稳定：顶层键集与行字段序与无过滤结果一致（过滤序不影响形状）
    assert.deepEqual(Object.keys(combo), Object.keys(base));
    assert.deepEqual(
      Object.keys(combo.runs[0]),
      Object.keys(base.runs.find((r) => r.runId === "run_a")),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ===== TD-200①②（2026-10-02 前置盘点收口批）：diagnose 非终态措辞 / summary 位置参数 =====

test("TD-200②: runs summary 拒绝位置参数（曾静默无视 runId 输出全局统计——误导单 run 查询）", async () => {
  const dir = await makeRunDir();
  try {
    await writeJsonl(dir, "run_aaa", [
      { type: "run.started", ts: "2026-06-12T10:00:00.000Z" },
    ]);
    let threw = null;
    try {
      cli(["runs", "summary", "run_aaa"], dir);
    } catch (error) {
      threw = error;
    }
    assert.ok(threw, "带位置参数必须非零退出");
    assert.match(threw.stderr ?? "", /takes no <runId>/);
    assert.match(threw.stderr ?? "", /runs diagnose <runId>/, "拒绝文案指路单 run 命令");
    // 会审补强（auditor）：指路不含 runs list（列表命令）；含 runs metrics（单 run 指标）。
    assert.doesNotMatch(threw.stderr ?? "", /runs list/);
    assert.match(threw.stderr ?? "", /runs metrics <runId>/);
    // 合法形状（无位置参数）不受影响
    const ok = cli(["runs", "summary"], dir);
    assert.match(ok, /Total runs: 1/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("TD-200①: diagnose 非终态 run 输出未终态措辞（不再误称 completed successfully）", async () => {
  const dir = await makeRunDir();
  try {
    await writeJsonl(dir, "run_nt", [
      { type: "run.started", ts: "2026-06-12T10:00:00.000Z" },
    ]);
    await writeJsonl(dir, "run_done", [
      { type: "run.started", ts: "2026-06-12T11:00:00.000Z" },
      { type: "run.state_change", from: "running", to: "completed", reason: "done", ts: "2026-06-12T11:05:00.000Z" },
    ]);
    const nt = cli(["runs", "diagnose", "run_nt"], dir);
    assert.match(nt, /not terminal \(state: running\)/, "非终态如实标注状态并指引复诊");
    assert.ok(!nt.includes("completed successfully"), "非终态不得误称 completed successfully");

    const done = cli(["runs", "diagnose", "run_done"], dir);
    assert.match(done, /no failure to diagnose — run completed successfully/, "终态+none 保持原文案");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("TD-200② R6 补强: summary 参数边界矩阵——选项前后带 runId / 缺选项值 / 未知 flag 带值", async () => {
  const dir = await makeRunDir();
  try {
    await writeJsonl(dir, "run_aaa", [{ type: "run.started", ts: "2026-06-12T10:00:00.000Z" }]);
    const expectReject = (args) => {
      let threw = null;
      try { cli(["runs", "summary", ...args], dir); } catch (e) { threw = e; }
      assert.ok(threw, `expected rejection: ${JSON.stringify(args)}`);
      assert.match(threw.stderr ?? "", /takes no <runId>|--format requires|--run-dir requires|unknown/i);
    };
    expectReject(["--format", "json", "run_aaa"]);   // 选项之后的 runId（值已跳过，runId 裸词命中）
    expectReject(["--format"]);                       // 缺选项值（parseOptions 层拒绝或本守卫拒绝）
    expectReject(["--bogus", "x"]);                   // 未知 flag 带值——值 x 被当位置参数拒绝
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Lead 体验批 Q5a: diagnose --format json 补 state/terminal（additive）", async () => {
  const dir = await makeRunDir();
  try {
    await writeJsonl(dir, "run_nt", [
      { type: "run.started", ts: "2026-06-12T10:00:00.000Z" },
    ]);
    const out = cli(["runs", "diagnose", "run_nt", "--format", "json"], dir);
    const j = JSON.parse(out);
    assert.equal(j.runId, "run_nt");
    assert.equal(j.state, "running", "JSON 消费者可分辨非终态（category:none 不再混淆）");
    assert.equal(j.terminal, false);
    assert.equal(j.category, "none");
    assert.ok(Array.isArray(j.evidence));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("b355: runs diagnose JSON/文本都带 code 与按 CLI 面渲染的 nextStep", async () => {
  const dir = await makeRunDir();
  try {
    await writeJsonl(dir, "run_b355_diagnose", [
      { type: "run.started", ts: "2026-12-22T10:00:00.000Z" },
      { type: "run.error", phase: "wait", error: "This content was flagged for possible cybersecurity risk" },
      { type: "run.state_change", from: "running", to: "failed", reason: "backend_error" },
    ]);
    const expected = "上游拒绝了这段内容，换说法不保证能过；可改派别的车道，中途消息可在 `wao tail <runId>` 里读。";
    const json = JSON.parse(cli(["runs", "diagnose", "run_b355_diagnose", "--format", "json"], dir));
    assert.equal(json.category, "provider_policy");
    assert.equal(json.code, "content_flagged");
    assert.equal(json.nextStep, expected);
    const text = cli(["runs", "diagnose", "run_b355_diagnose"], dir);
    assert.match(text, /code:\s+content_flagged/);
    assert.ok(text.includes(`nextStep: ${expected}`));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Lead 体验批 Q1: kimi-web run 的 collect 走转录重建（错适配器根修）——不触活服务、backend 如实上报", async () => {
  const dir = await makeRunDir();
  try {
    // serveUrl 指向不可达端口：旧实现曾走 serve 拉取（必失败/
    // 超时）——新实现转录重建根本不碰网络，这是天然的反向证明。
    await writeJsonl(dir, "run_kw", [
      { type: "run.started", ts: "2026-06-12T10:00:00.000Z", runId: "run_kw", agentId: "coder_mm" },
      { type: "session.created", backend: "kimi-web", backendSessionId: "session_kw1", serveUrl: "http://127.0.0.1:1", ts: "2026-06-12T10:00:01.000Z", runId: "run_kw", agentId: "coder_mm" },
      { type: "run.event", kind: "message", role: "user", parts: [{ type: "text", text: "do the task" }], ts: "2026-06-12T10:00:02.000Z", runId: "run_kw", agentId: "coder_mm" },
      { type: "run.event", kind: "tool_use", tool: "Bash", input: { command: "node x.mjs" }, ts: "2026-06-12T10:00:03.000Z", runId: "run_kw", agentId: "coder_mm" },
      { type: "run.event", kind: "message", role: "assistant", parts: [{ type: "text", text: "final answer".repeat(50) }, { type: "text", text: "" }].slice(0, 1), ts: "2026-06-12T10:00:04.000Z", runId: "run_kw", agentId: "coder_mm" },
    ]);
    const out = cli(["collect", "run_kw"], dir);
    const j = JSON.parse(out);
    assert.equal(j.reconstructed, true, "转录重建（非 serve 拉取）");
    assert.equal(j.backend, "kimi-web", "backend 身份从 session.created 派生（不再误标 process）");
    assert.ok(j.data.length >= 2, "user + assistant 消息项在场（raw 返回无 count 字段——按 data 长度断言）");
    const msgs = j.data.filter((m) => m.kind === "message");
    assert.ok(msgs.some((m) => m.role === "assistant" && /final answer/.test(JSON.stringify(m.parts))), "assistant 终稿可从转录恢复");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Lead 体验批 Q1: crash run（无 session.created）collect 仍拒绝 + 指路 diagnose（不伪装空成功）", async () => {
  const dir = await makeRunDir();
  try {
    await writeJsonl(dir, "run_crash", [
      { type: "run.started", ts: "2026-06-12T10:00:00.000Z", runId: "run_crash", agentId: "coder_mm" },
      { type: "run.error", phase: "spawn", error: "bearer token env X is not set", ts: "2026-06-12T10:00:01.000Z", runId: "run_crash", agentId: "coder_mm" },
    ]);
    let threw = null;
    try {
      cli(["collect", "run_crash"], dir);
    } catch (error) {
      threw = error;
    }
    assert.ok(threw, "crash run 拒绝 collect（诚实拒绝 > 空成功）");
    assert.match(threw.stderr ?? "", /no session metadata/);
    assert.match(threw.stderr ?? "", /runs diagnose run_crash/, "指路诊断（会审 Q2 定稿措辞：证据指路非处方）");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ===== 第 270b 批：runs prune 不清走未收尾的失败 =====
// 判定只消费 openFailures.js 的清单（读模型 → deriveOwnerAttention → openFailuresOf）；
// 本文件不另写"要不要管"的判定。清单按 prune 的整个运行目录取（所有项目）。

const DAY_MS = 86_400_000;

/** 一份 8 天前就已失败的转录（自身信封绑定 runId；末事件失败）。 */
const oldFailedEvents = (atMs) => [
  { type: "run.submitted", ts: new Date(atMs - 3_600_000).toISOString() },
  { type: "run.state_change", from: "pending", to: "running", reason: "started", ts: new Date(atMs - 3_600_000).toISOString() },
  { type: "run.error", phase: "wait", error: "boom", ts: new Date(atMs).toISOString() },
  { type: "run.state_change", from: "running", to: "failed", reason: "backend_error", ts: new Date(atMs).toISOString() },
];

/** 直接调命令（注入读模型失败的缝），返回输出行与退出码。 */
async function capturePrune(args, runDir, deps) {
  const lines = [];
  const originalLog = console.log;
  const originalExitCode = process.exitCode;
  console.log = (...parts) => { lines.push(parts.join(" ")); };
  try {
    await runsPruneCommand([...args, "--run-dir", runDir], { runDir }, deps);
    return { lines, exitCode: process.exitCode };
  } finally {
    console.log = originalLog;
    process.exitCode = originalExitCode;
  }
}

test("B270 prune: 删除模式下未收尾的失败超龄也留下（含旧平铺转录与它的 stderr）", async () => {
  const dir = await makeRunDir();
  try {
    const oldMs = Date.now() - 8 * DAY_MS;
    await writeJsonl(dir, "run_failed", oldFailedEvents(oldMs));
    await writeJsonl(dir, "run_old", [
      { type: "run.started", ts: new Date(oldMs).toISOString() },
      { type: "run.completed", ts: new Date(oldMs).toISOString() },
    ]);
    await writeJsonl(dir, "run_recent", [{ type: "run.started", ts: new Date().toISOString() }]);
    await writeFile(join(dir, ".runner-run_failed.stderr"), "stderr\n", "utf8");

    const output = cli(["runs", "prune", "--older-than", "7d"], dir);
    assert.ok(existsSync(join(dir, "run_failed.jsonl")), "未收尾的失败转录留下");
    assert.ok(existsSync(join(dir, ".runner-run_failed.stderr")), "它的 stderr 也不动");
    assert.ok(!existsSync(join(dir, "run_old.jsonl")), "别的超龄运行照常清走");
    assert.ok(existsSync(join(dir, "run_recent.jsonl")));
    assert.ok(output.includes("Pruned 1, kept 1"), output);
    assert.match(output, /1 left: unresolved failures or unreadable records/, "汇总行报出因未收尾留下几份");
    assert.ok(output.includes("wao runs lineage-close"), "并给出收尾办法");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("B270 prune --archive: 项目桶里未收尾的失败不归档（转录与 stderr 都不动）", async () => {
  const { root, runDir, archiveRoot } = await makeRunTree();
  try {
    const oldMs = Date.now() - 8 * DAY_MS;
    const bucket = join(runDir, "projects", "shop-aaaaaaa1");
    await mkdir(bucket, { recursive: true });
    await writeJsonl(bucket, "run_bucket_failed", oldFailedEvents(oldMs));
    await writeJsonl(bucket, "run_bucket_old", [
      { type: "run.started", ts: new Date(oldMs).toISOString() },
      { type: "run.completed", ts: new Date(oldMs).toISOString() },
    ]);
    await writeFile(join(runDir, ".runner-run_bucket_failed.stderr"), "stderr\n", "utf8");

    const output = cli(["runs", "prune", "--older-than", "7d", "--archive"], runDir);
    assert.ok(existsSync(join(bucket, "run_bucket_failed.jsonl")), "未收尾的失败留在桶里");
    assert.ok(existsSync(join(runDir, ".runner-run_bucket_failed.stderr")), "stderr 也不动");
    assert.ok(!existsSync(join(bucket, "run_bucket_old.jsonl")), "别的超龄转录照常归档");
    assert.ok(!existsSync(join(archiveRoot, new Date(oldMs).toISOString().slice(0, 7), "run_bucket_failed.jsonl")));
    assert.ok(output.includes("Archived 1, skipped 0 (conflict), kept 0"), output);
    assert.match(output, /1 left: unresolved failures or unreadable records/, output);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("B270 prune --archive: 旧平铺的超龄失败同样不归档", async () => {
  const { root, runDir, archiveRoot } = await makeRunTree();
  try {
    const oldMs = Date.now() - 8 * DAY_MS;
    await writeJsonl(runDir, "run_flat_failed", oldFailedEvents(oldMs));
    const output = cli(["runs", "prune", "--older-than", "7d", "--archive"], runDir);
    assert.ok(existsSync(join(runDir, "run_flat_failed.jsonl")), "旧平铺失败转录留下");
    assert.ok(!existsSync(join(archiveRoot, new Date(oldMs).toISOString().slice(0, 7), "run_flat_failed.jsonl")));
    assert.ok(output.includes("Archived 0, skipped 0 (conflict), kept 0"), output);
    assert.match(output, /1 left: unresolved failures or unreadable records/, output);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("B270 prune: 根与子都超龄时两份都留下；随后 lineage-close 真能关、关后子运行能清走", async () => {
  const root = await mkdtemp(join(tmpdir(), "wao-runs-b270-close-"));
  const runDir = join(root, "runs");
  await mkdir(runDir, { recursive: true });
  try {
    const oldMs = Date.now() - 8 * DAY_MS;
    const oldTs = new Date(oldMs).toISOString();
    const rootStartedTs = new Date(oldMs - DAY_MS).toISOString();
    // 根与子都超龄：只留失败那个会让根被清走，之后 lineage-close 只会 root_missing。
    await writeJsonl(runDir, "run_root", [
      { type: "run.started", ts: rootStartedTs },
      { type: "run.session_reuse", rootRunId: "run_root", mode: "run_lineage", turn: "first", ts: rootStartedTs },
      { type: "run.state_change", to: "completed", reason: "done", ts: oldTs },
    ]);
    await writeJsonl(runDir, "run_child", [
      { type: "run.background_submitted", continuation: true, parentRunId: "run_root", rootRunId: "run_root", ts: oldTs },
      { type: "run.session_reuse", rootRunId: "run_root", mode: "run_lineage", turn: "resume", ts: oldTs },
      ...oldFailedEvents(oldMs),
    ]);

    const before = cli(["runs", "prune", "--older-than", "7d"], runDir);
    assert.ok(existsSync(join(runDir, "run_root.jsonl")), "同一件事的根运行也留下（否则关不了线）");
    assert.ok(existsSync(join(runDir, "run_child.jsonl")), "失败的子运行留下");
    assert.match(before, /2 left: unresolved failures or unreadable records/, before);

    const closed = await closeRunLineage({ runId: "run_child", runDir, reasonText: "B270 不再追这条线", apply: true });
    assert.equal(closed.closedNow, true, "根还在，关线真的能落事实");

    const after = cli(["runs", "prune", "--older-than", "7d"], runDir);
    assert.ok(!existsSync(join(runDir, "run_child.jsonl")), "关线之后子运行按龄被清走");
    assert.ok(existsSync(join(runDir, "run_root.jsonl")), "根这次带着新写的关线事件，按龄留下");
    assert.ok(!after.includes("left:"), `关线后不再报留下：${after}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("B270 prune --archive: 根与子都超龄时两份都不归档；关线后子运行能归档", async () => {
  const { root, runDir, archiveRoot } = await makeRunTree();
  try {
    const oldMs = Date.now() - 8 * DAY_MS;
    const oldTs = new Date(oldMs).toISOString();
    const rootStartedTs = new Date(oldMs - DAY_MS).toISOString();
    await writeJsonl(runDir, "run_root", [
      { type: "run.started", ts: rootStartedTs },
      { type: "run.session_reuse", rootRunId: "run_root", mode: "run_lineage", turn: "first", ts: rootStartedTs },
      { type: "run.state_change", to: "completed", reason: "done", ts: oldTs },
    ]);
    await writeJsonl(runDir, "run_child", [
      { type: "run.background_submitted", continuation: true, parentRunId: "run_root", rootRunId: "run_root", ts: oldTs },
      { type: "run.session_reuse", rootRunId: "run_root", mode: "run_lineage", turn: "resume", ts: oldTs },
      ...oldFailedEvents(oldMs),
    ]);

    const before = cli(["runs", "prune", "--older-than", "7d", "--archive"], runDir);
    assert.ok(existsSync(join(runDir, "run_root.jsonl")), "同一件事的根运行不归档");
    assert.ok(existsSync(join(runDir, "run_child.jsonl")), "失败的子运行不归档");
    assert.match(before, /2 left: unresolved failures or unreadable records/, before);

    const closed = await closeRunLineage({ runId: "run_child", runDir, reasonText: "B270 归档前先关线", apply: true });
    assert.equal(closed.closedNow, true, "根还在，关线真的能落事实");

    const after = cli(["runs", "prune", "--older-than", "7d", "--archive"], runDir);
    const month = new Date(oldMs).toISOString().slice(0, 7);
    assert.ok(!existsSync(join(runDir, "run_child.jsonl")), "关线后子运行离开 runDir");
    assert.ok(existsSync(join(archiveRoot, month, "run_child.jsonl")), "关线后子运行按龄归档");
    assert.ok(existsSync(join(runDir, "run_root.jsonl")), "根带着新写的关线事件，按龄留下");
    assert.ok(!after.includes("left:"), `关线后不再报留下：${after}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("B270 prune: 刚失败的不因未收尾改 kept 与输出（集合只影响超龄件）", async () => {
  const dir = await makeRunDir();
  try {
    const oldMs = Date.now() - 8 * DAY_MS;
    await writeJsonl(dir, "run_old", [
      { type: "run.started", ts: new Date(oldMs).toISOString() },
      { type: "run.completed", ts: new Date(oldMs).toISOString() },
    ]);
    // 2 小时前刚失败：还在处理窗口里，不该被当成"因未收尾留下"，也不该从 kept 里消失。
    await writeJsonl(dir, "run_recent_failed", oldFailedEvents(Date.now() - 2 * 3_600_000));
    let calls = 0;
    const { lines } = await capturePrune(["--older-than", "7d"], dir, {
      pruneBlockedRunIdsForRunDirFn: async () => { calls += 1; return new Set(["run_recent_failed"]); },
    });
    assert.deepEqual(lines, ["Pruned run_old.jsonl", "Pruned 1, kept 1"]);
    assert.equal(calls, 1, "有超龄件才取一次集合");
    assert.ok(existsSync(join(dir, "run_recent_failed.jsonl")), "刚失败的照旧在 kept 里");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("B270 prune: 没有超龄运行时不取集合（计数桩为 0）", async () => {
  const dir = await makeRunDir();
  try {
    await writeJsonl(dir, "run_recent_failed", oldFailedEvents(Date.now() - 2 * 3_600_000));
    await writeJsonl(dir, "run_recent_ok", [{ type: "run.started", ts: new Date().toISOString() }]);
    let calls = 0;
    const { lines } = await capturePrune(["--older-than", "7d"], dir, {
      pruneBlockedRunIdsForRunDirFn: async () => { calls += 1; return new Set(); },
    });
    assert.equal(calls, 0, "没有超龄运行就不花这次冷读");
    assert.deepEqual(lines, ["Pruned 0, kept 2"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("B270 prune: 孪生冲突的超龄运行不清（两份副本都留）", async () => {
  const dir = await makeRunDir();
  try {
    const oldMs = Date.now() - 8 * DAY_MS;
    const oldTs = new Date(oldMs).toISOString();
    await writeJsonl(dir, "run_twin", [
      { type: "run.started", ts: oldTs },
      { type: "run.completed", ts: oldTs },
    ]);
    const bucket = join(dir, "projects", "shop-aaaaaaa1");
    await mkdir(bucket, { recursive: true });
    await writeJsonl(bucket, "run_twin", [
      { type: "run.started", ts: oldTs },
      { type: "messages.collected", ts: oldTs },
    ]);
    const output = cli(["runs", "prune", "--older-than", "7d"], dir);
    assert.ok(existsSync(join(dir, "run_twin.jsonl")), "平铺副本留下");
    assert.ok(existsSync(join(bucket, "run_twin.jsonl")), "桶内冲突副本也留下");
    // loadRunFiles 按文件名去重，prune 只枚举其中一份；它被挡住就两份都不清。
    assert.match(output, /1 left: unresolved failures or unreadable records/, output);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("B270 prune: 没有未收尾的失败时汇总行逐字不变（与现在一样）", async () => {
  const dir = await makeRunDir();
  try {
    const oldMs = Date.now() - 8 * DAY_MS;
    await writeJsonl(dir, "run_old", [
      { type: "run.started", ts: new Date(oldMs).toISOString() },
      { type: "run.completed", ts: new Date(oldMs).toISOString() },
    ]);
    await writeJsonl(dir, "run_recent", [{ type: "run.started", ts: new Date().toISOString() }]);
    const output = cli(["runs", "prune", "--older-than", "7d"], dir);
    assert.deepEqual(output.split(/\r?\n/), ["Pruned run_old.jsonl", "Pruned 1, kept 1"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("B270 prune: 读模型取不出来时拒绝清理——一份文件都不动，并带上原错误", async () => {
  const dir = await makeRunDir();
  try {
    await writeJsonl(dir, "run_old", [{ type: "run.started", ts: new Date(Date.now() - 8 * DAY_MS).toISOString() }]);
    await assert.rejects(capturePrune(["--older-than", "7d"], dir, {
      pruneBlockedRunIdsForRunDirFn: async () => { throw new Error("read model boom"); },
    }), /runs prune refused: the unresolved-failure list could not be read \(read model boom\)/);
    assert.ok(existsSync(join(dir, "run_old.jsonl")), "一份文件都不动");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("B323 prune: 删除模式随转录一并清理 <runs>/outputs/<runId>/（含收集写到一半的残余文件），被挡住或未超龄的保留", async () => {
  const dir = await makeRunDir();
  try {
    const oldIso = new Date(Date.now() - 8 * DAY_MS).toISOString();
    const newIso = new Date().toISOString();
    // 只有写到一半的残余文件、没有 run.outputs 事件的超龄运行也要清掉 outputs/<runId>/。
    await writeJsonl(dir, "run_partial_out", [
      { type: "run.started", ts: oldIso, taskType: "image" },
      { type: "run.completed", ts: oldIso },
    ]);
    await mkdir(join(dir, "outputs", "run_partial_out", "nested"), { recursive: true });
    await writeFile(join(dir, "outputs", "run_partial_out", "01-deadbeef.png.partial"), "half", "utf8");
    await writeFile(join(dir, "outputs", "run_partial_out", "nested", "extra.png"), "x", "utf8");

    // 没超龄的：转录和 outputs/<runId>/ 都留着。
    await writeJsonl(dir, "run_fresh_out", [
      { type: "run.started", ts: newIso, taskType: "image" },
      { type: "run.completed", ts: newIso },
    ]);
    await mkdir(join(dir, "outputs", "run_fresh_out"), { recursive: true });
    await writeFile(join(dir, "outputs", "run_fresh_out", "01-11223344.png"), "keep", "utf8");

    const lines = cli(["runs", "prune", "--older-than", "7d"], dir).split(/\r?\n/);
    assert.deepEqual(lines, [
      "Pruned run_partial_out.jsonl",
      "Pruned outputs/run_partial_out",
      "Pruned 1, kept 1",
    ]);
    assert.equal(existsSync(join(dir, "outputs", "run_partial_out")), false, "产出目录连同半途文件一起删掉");
    assert.equal(existsSync(join(dir, "outputs", "run_fresh_out", "01-11223344.png")), true, "未超龄产出不动");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("B323 prune --archive: 先归档转录再移 <runs>/outputs/<runId>/；产出目标冲突时不回滚转录并报告跳过", async () => {
  const { root, runDir, archiveRoot } = await makeRunTree();
  try {
    const bucket = join(runDir, "projects", "demo-0000aaaa");
    await mkdir(bucket, { recursive: true });
    await writeJsonl(bucket, "run_img_ok", [
      { type: "run.started", ts: "2026-03-15T00:00:00.000Z", taskType: "image" },
      { type: "run.completed", ts: "2026-03-15T00:05:00.000Z" },
    ]);
    await mkdir(join(runDir, "outputs", "run_img_ok"), { recursive: true });
    await writeFile(join(runDir, "outputs", "run_img_ok", "01-abcd1234.png"), "img-ok", "utf8");
    await writeFile(join(runDir, ".runner-run_img_ok.stderr"), "err\n", "utf8");

    await writeJsonl(runDir, "run_img_conflict", [
      { type: "run.started", ts: "2026-03-16T00:00:00.000Z", taskType: "image" },
      { type: "run.completed", ts: "2026-03-16T00:05:00.000Z" },
    ]);
    await mkdir(join(runDir, "outputs", "run_img_conflict"), { recursive: true });
    await writeFile(join(runDir, "outputs", "run_img_conflict", "01-ffff0000.png"), "src", "utf8");
    await mkdir(join(archiveRoot, "2026-03", "outputs", "run_img_conflict"), { recursive: true });
    await writeFile(join(archiveRoot, "2026-03", "outputs", "run_img_conflict", "existing.png"), "dst", "utf8");

    const lines = cli(["runs", "prune", "--older-than", "7d", "--archive"], runDir).split(/\r?\n/);
    assert.deepEqual(lines, [
      "Archived run_img_conflict.jsonl -> runs-archive/2026-03/run_img_conflict.jsonl",
      "Skipped outputs/run_img_conflict (conflict: runs-archive/2026-03/outputs/run_img_conflict already exists)",
      "Archived run_img_ok.jsonl -> runs-archive/2026-03/run_img_ok.jsonl",
      "Archived .runner-run_img_ok.stderr -> runs-archive/2026-03/.runner-run_img_ok.stderr",
      "Archived outputs/run_img_ok -> runs-archive/2026-03/outputs/run_img_ok",
      "Archived 2, skipped 0 (conflict), kept 0",
    ]);
    assert.equal(await readFile(join(archiveRoot, "2026-03", "outputs", "run_img_ok", "01-abcd1234.png"), "utf8"), "img-ok");
    assert.equal(existsSync(join(runDir, "outputs", "run_img_ok")), false);
    assert.equal(existsSync(join(runDir, "run_img_conflict.jsonl")), false, "转录先归档且不回滚");
    assert.equal(existsSync(join(archiveRoot, "2026-03", "run_img_conflict.jsonl")), true);
    assert.equal(await readFile(join(runDir, "outputs", "run_img_conflict", "01-ffff0000.png"), "utf8"), "src");
    assert.equal(await readFile(join(archiveRoot, "2026-03", "outputs", "run_img_conflict", "existing.png"), "utf8"), "dst");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("B323 prune: 产出处置失败时不回滚转录并报告；下次 runs prune 补删孤儿 outputs/<runId>/", async () => {
  const dir = await makeRunDir();
  try {
    const oldIso = new Date(Date.now() - 8 * DAY_MS).toISOString();
    const newIso = new Date().toISOString();
    await writeJsonl(dir, "run_fail_out", [
      { type: "run.started", ts: oldIso, taskType: "image" },
      { type: "run.completed", ts: oldIso },
    ]);
    await mkdir(join(dir, "outputs", "run_fail_out"), { recursive: true });
    await writeFile(join(dir, "outputs", "run_fail_out", "01-abcd1234.png"), "orphan-soon", "utf8");

    await writeJsonl(dir, "run_kept_out", [
      { type: "run.started", ts: newIso, taskType: "image" },
      { type: "run.completed", ts: newIso },
    ]);
    await mkdir(join(dir, "outputs", "run_kept_out"), { recursive: true });
    await writeFile(join(dir, "outputs", "run_kept_out", "01-eeeeffff.png"), "keep", "utf8");

    const first = await capturePrune(["--older-than", "7d"], dir, {
      rmFn: async () => {
        const err = new Error("locked");
        err.code = "EBUSY";
        throw err;
      },
    });
    assert.deepEqual(first.lines, [
      "Pruned run_fail_out.jsonl",
      "Failed to remove outputs/run_fail_out: EBUSY",
      "Pruned 1, kept 1",
    ]);
    assert.equal(existsSync(join(dir, "run_fail_out.jsonl")), false, "产出失败不回滚转录");
    assert.equal(existsSync(join(dir, "outputs", "run_fail_out")), true, "产出目录暂留原处");

    // 下次 prune 发现 outputs/run_fail_out 无对应活转录：删除模式补删，仍不动未超龄的 outputs/run_kept_out。
    const second = cli(["runs", "prune", "--older-than", "7d"], dir).split(/\r?\n/);
    assert.deepEqual(second, [
      "Pruned outputs/run_fail_out",
      "Pruned 0, kept 1",
    ]);
    assert.equal(existsSync(join(dir, "outputs", "run_fail_out")), false, "孤儿产出已被补删");
    assert.equal(existsSync(join(dir, "outputs", "run_kept_out", "01-eeeeffff.png")), true, "活转录产出不动");

    // 零活转录时也要能补删孤儿 outputs/<runId>/。
    rmSync(join(dir, "run_kept_out.jsonl"));
    const third = cli(["runs", "prune", "--older-than", "7d"], dir).split(/\r?\n/);
    assert.deepEqual(third, [
      "Pruned outputs/run_kept_out",
      "Pruned 0, kept 0",
    ]);
    assert.equal(existsSync(join(dir, "outputs", "run_kept_out")), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("B323 prune --archive: 产出处置失败后下次归档补搬到对应转录所在的月份目录", async () => {
  const { root, runDir, archiveRoot } = await makeRunTree();
  try {
    await writeJsonl(runDir, "run_arch_retry", [
      { type: "run.started", ts: "2026-03-10T00:00:00.000Z", taskType: "image" },
      { type: "run.completed", ts: "2026-03-10T00:05:00.000Z" },
    ]);
    await mkdir(join(runDir, "outputs", "run_arch_retry"), { recursive: true });
    await writeFile(join(runDir, "outputs", "run_arch_retry", "01-12345678.png"), "retry-img", "utf8");

    // 另放一个归档里找不到转录的孤儿目录，验证归档模式不误删无归档锚的目录。
    await mkdir(join(runDir, "outputs", "run_no_archive"), { recursive: true });
    await writeFile(join(runDir, "outputs", "run_no_archive", "01-00000000.png"), "stay", "utf8");

    const first = await capturePrune(["--older-than", "7d", "--archive"], runDir, {
      renameFn: async (src, dst) => {
        if (src.endsWith(join("outputs", "run_arch_retry"))) {
          const err = new Error("busy");
          err.code = "EBUSY";
          throw err;
        }
        return rename(src, dst);
      },
    });
    assert.deepEqual(first.lines, [
      "Archived run_arch_retry.jsonl -> runs-archive/2026-03/run_arch_retry.jsonl",
      "Failed to archive outputs/run_arch_retry: EBUSY",
      "Skipped outputs/run_no_archive (archived transcript not found in runs-archive)",
      "Archived 1, skipped 0 (conflict), kept 0",
    ]);
    assert.equal(existsSync(join(runDir, "run_arch_retry.jsonl")), false);
    assert.equal(existsSync(join(archiveRoot, "2026-03", "run_arch_retry.jsonl")), true, "转录已归档不回滚");
    assert.equal(existsSync(join(runDir, "outputs", "run_arch_retry")), true);

    const second = cli(["runs", "prune", "--older-than", "7d", "--archive"], runDir).split(/\r?\n/);
    assert.deepEqual(second, [
      "Archived outputs/run_arch_retry -> runs-archive/2026-03/outputs/run_arch_retry",
      "Skipped outputs/run_no_archive (archived transcript not found in runs-archive)",
      "Archived 0, skipped 0 (conflict), kept 0",
    ]);
    assert.equal(await readFile(join(archiveRoot, "2026-03", "outputs", "run_arch_retry", "01-12345678.png"), "utf8"), "retry-img");
    assert.equal(existsSync(join(runDir, "outputs", "run_arch_retry")), false);
    assert.equal(existsSync(join(runDir, "outputs", "run_no_archive", "01-00000000.png")), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("B323 round3: 平铺与桶内存在同名孪生转录时，删掉一份后只要盘上还有另一份就不删 outputs/<runId>/；全删完再清", async () => {
  const dir = await makeRunDir();
  try {
    const oldIso = new Date(Date.now() - 8 * DAY_MS).toISOString();
    const events = [
      { type: "run.started", ts: oldIso, taskType: "image" },
      { type: "run.completed", ts: oldIso },
    ];
    await writeJsonl(dir, "run_twin_img", events);
    const bucket = join(dir, "projects", "shop-aaaa1111");
    await mkdir(bucket, { recursive: true });
    await writeJsonl(bucket, "run_twin_img", events);
    await mkdir(join(dir, "outputs", "run_twin_img"), { recursive: true });
    await writeFile(join(dir, "outputs", "run_twin_img", "01-12345678.png"), "twin-img", "utf8");

    // 第一次 prune 只取到去重后的桶内那份并删掉，平铺副本仍在盘上：主循环与孤儿扫描都不得动 outputs/。
    const first = cli(["runs", "prune", "--older-than", "7d"], dir).split(/\r?\n/);
    assert.deepEqual(first, [
      "Pruned run_twin_img.jsonl",
      "Skipped outputs/run_twin_img (another transcript copy still exists on disk)",
      "Pruned 1, kept 0",
    ]);
    assert.equal(existsSync(join(dir, "run_twin_img.jsonl")), true, "平铺副本还在");
    assert.equal(existsSync(join(bucket, "run_twin_img.jsonl")), false);
    assert.equal(await readFile(join(dir, "outputs", "run_twin_img", "01-12345678.png"), "utf8"), "twin-img");

    // 第二次 prune 删掉最后一份转录后，产出目录才会随之一并清掉。
    const second = cli(["runs", "prune", "--older-than", "7d"], dir).split(/\r?\n/);
    assert.deepEqual(second, [
      "Pruned run_twin_img.jsonl",
      "Pruned outputs/run_twin_img",
      "Pruned 1, kept 0",
    ]);
    assert.equal(existsSync(join(dir, "run_twin_img.jsonl")), false);
    assert.equal(existsSync(join(dir, "outputs", "run_twin_img")), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("B323 round3: 任一项目桶 stat 读不出（非 ENOENT）时整轮跳过孤儿补处置并报告原因", async () => {
  const dir = await makeRunDir();
  try {
    const newIso = new Date().toISOString();
    await writeJsonl(dir, "run_recent", [{ type: "run.started", ts: newIso }]);
    const brokenBucket = join(dir, "projects", "shop-broken");
    await mkdir(brokenBucket, { recursive: true });
    await writeJsonl(brokenBucket, "run_hidden", [{ type: "run.started", ts: newIso, taskType: "image" }]);
    await mkdir(join(dir, "outputs", "run_hidden"), { recursive: true });
    await writeFile(join(dir, "outputs", "run_hidden", "01-aaaaaaaa.png"), "keep-hidden", "utf8");
    await mkdir(join(dir, "outputs", "run_other_orphan"), { recursive: true });
    await writeFile(join(dir, "outputs", "run_other_orphan", "01-bbbbbbbb.png"), "keep-safe", "utf8");

    const brokenIo = {
      statSync: (p) => {
        if (String(p).includes("shop-broken")) {
          const err = new Error("access denied");
          err.code = "EACCES";
          throw err;
        }
        return statSync(p);
      },
    };
    const first = await capturePrune(["--older-than", "7d"], dir, { bucketIo: brokenIo });
    assert.equal(first.lines.length, 2);
    assert.match(first.lines[0], /^Skipped orphan outputs cleanup \(incomplete transcript scan: .*access denied\)$/);
    assert.equal(first.lines[1], "Pruned 0, kept 1");
    assert.equal(existsSync(join(dir, "outputs", "run_hidden", "01-aaaaaaaa.png")), true, "枚举不全时不得误删看不到的桶内运行产出");
    assert.equal(existsSync(join(dir, "outputs", "run_other_orphan", "01-bbbbbbbb.png")), true, "整轮跳过孤儿补处置");

    // 连唯一可见的非桶转录都没有时（loadRunFiles 只看到空），有桶读不出也不能直接当成没转录而删 outputs/。
    rmSync(join(dir, "run_recent.jsonl"));
    const second = await capturePrune(["--older-than", "7d"], dir, { bucketIo: brokenIo });
    assert.equal(second.lines.length, 2);
    assert.match(second.lines[0], /^Skipped orphan outputs cleanup \(incomplete transcript scan: .*access denied\)$/);
    assert.equal(second.lines[1], "Pruned 0, kept 0");
    assert.equal(existsSync(join(dir, "outputs", "run_hidden", "01-aaaaaaaa.png")), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("B323 round3: 被未收尾失败挡住（blocked）的超龄运行，它的 outputs/<runId>/ 不被当成孤儿清理", async () => {
  const dir = await makeRunDir();
  try {
    const oldMs = Date.now() - 8 * DAY_MS;
    const oldIso = new Date(oldMs).toISOString();
    await writeJsonl(dir, "run_blocked_img", oldFailedEvents(oldMs));
    await mkdir(join(dir, "outputs", "run_blocked_img"), { recursive: true });
    await writeFile(join(dir, "outputs", "run_blocked_img", "01-deadbeef.png"), "blocked-img", "utf8");

    await writeJsonl(dir, "run_done_img", [
      { type: "run.started", ts: oldIso, taskType: "image" },
      { type: "run.completed", ts: oldIso },
    ]);
    await mkdir(join(dir, "outputs", "run_done_img"), { recursive: true });
    await writeFile(join(dir, "outputs", "run_done_img", "01-11112222.png"), "done-img", "utf8");

    await mkdir(join(dir, "outputs", "run_orphan_ok"), { recursive: true });
    await writeFile(join(dir, "outputs", "run_orphan_ok", "01-33334444.png"), "orphan-img", "utf8");

    const lines = cli(["runs", "prune", "--older-than", "7d"], dir).split(/\r?\n/);
    assert.equal(lines.length, 4);
    assert.deepEqual(lines.slice(0, 3), [
      "Pruned run_done_img.jsonl",
      "Pruned outputs/run_done_img",
      "Pruned outputs/run_orphan_ok",
    ]);
    assert.match(lines[3], /^Pruned 1, kept 0, 1 left: unresolved failures or unreadable records/);
    assert.equal(existsSync(join(dir, "run_blocked_img.jsonl")), true);
    assert.equal(await readFile(join(dir, "outputs", "run_blocked_img", "01-deadbeef.png"), "utf8"), "blocked-img");
    assert.equal(existsSync(join(dir, "outputs", "run_done_img")), false);
    assert.equal(existsSync(join(dir, "outputs", "run_orphan_ok")), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
