// test/isolation-infra/installSmoke.test.js
//
// scripts/install-smoke.mjs 的行为：锁的两项通过；某项失败后面照跑、退出码 1、JSON 完整；
// dispatch-stop 在本机真跑一次（假 worker，零模型调用）。global-entry 与 doctor 依赖
// 本机 `npm link` 的全局状态，这里不要求它们通过。

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const SCRIPT = resolve(import.meta.dirname, "../../scripts/install-smoke.mjs");

/** 跑一遍脚本（临时目录指到 scratch）；tweak 改子进程环境。 */
function smoke(scratch, args, tweak = () => {}) {
  const env = { ...process.env, TEMP: scratch, TMP: scratch, TMPDIR: scratch };
  tweak(env);
  const result = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8", env, timeout: 150_000 });
  const lines = result.stdout.split("\n").filter((line) => line.startsWith("[install-smoke]"));
  return { ...result, lines };
}

function withScratch(fn) {
  const scratch = mkdtempSync(join(tmpdir(), "wao-ist-"));
  try {
    fn(scratch);
    // 脚本自己的 mkdtemp 结束时清掉了。
    assert.deepEqual(readdirSync(scratch).filter((name) => name.startsWith("wao-install-smoke-")), []);
  } finally {
    rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}

test("lock-two-dirs 与 lock-crash 通过，退出 0", () => withScratch((scratch) => {
  const { status, lines, stderr } = smoke(scratch, ["--only", "lock-two-dirs,lock-crash"]);
  assert.equal(status, 0, `${lines.join("\n")}\n${stderr}`);
  assert.equal(lines.length, 2);
  assert.match(lines[0], /PASS lock-two-dirs /);
  assert.match(lines[1], /PASS lock-crash /);
}));

test("某项失败后面照跑：退出 1，结果 JSON 记下每一项", () => withScratch((scratch) => {
  const out = join(scratch, "result.json");
  // PATH 上没有 wao → global-entry 必败。
  const { status, lines } = smoke(scratch, ["--only", "global-entry,lock-two-dirs,lock-crash", "--out", out], (env) => {
    for (const key of Object.keys(env)) if (key.toUpperCase() === "PATH") delete env[key];
    env.PATH = scratch;
  });
  assert.equal(status, 1);
  assert.match(lines[0], /FAIL global-entry /);
  const report = JSON.parse(readFileSync(out, "utf8"));
  assert.equal(report.ok, false);
  assert.deepEqual(report.results.map((r) => r.id), ["global-entry", "lock-two-dirs", "lock-crash"]);
  assert.equal(report.results[0].ok, false);
  for (const [i, r] of report.results.entries()) {
    assert.equal(lines[i], `[install-smoke] ${r.ok ? "PASS" : r.pending ? "PENDING" : "FAIL"} ${r.id} ${r.detail}`);
    assert.equal(typeof r.durationMs, "number");
  }
}));

test("参数里的检查项写错 → 退出 2，不能什么都没跑就算过", () => withScratch((scratch) => {
  const { status, lines, stderr } = smoke(scratch, ["--only", "lock-crsh"]);
  assert.equal(status, 2);
  assert.match(stderr, /没有这个检查项：lock-crsh/);
  assert.deepEqual(lines.filter((line) => / (PASS|FAIL) /.test(line)), []);
}));

test("dispatch-stop 真跑：后台派发 → running → stop 核实 → 进程都不在 → 收口", () => withScratch((scratch) => {
  const { status, lines, stderr } = smoke(scratch, ["--only", "dispatch-stop"], (env) => {
    // 本测试进程可能在 WAO worker 上下文里（决定 0047 会拒派发）：与其它派发族测试同一
    // 写法，只给这个子进程去掉血统标记并启用守卫自带的 Lead 豁免。
    delete env.WAO_IN_WORKER;
    env.WAO_ALLOW_NESTED_DISPATCH = "1";
    // 套件缺省钉了本进程直起 runner；删掉它，走用户装完实际走的 runner 启动路径。
    delete env.WAO_RUNNER_LAUNCH;
  });
  assert.equal(status, 0, `${lines.join("\n")}\n${stderr}`);
  assert.match(lines[0], /PASS dispatch-stop /);
}));
