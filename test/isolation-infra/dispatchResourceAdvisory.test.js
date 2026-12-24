// test/isolation-infra/dispatchResourceAdvisory.test.js
//
// ADR 0035 S3：派发启动 advisory 资源计数行（src/dispatchResourceAdvisory.js）
// 的纯单元测试——注入 fake 子进程执行器（runDispatch spawnFn 先例），零真实
// git 子进程、零文件系统写入。
//
// 状态覆盖（WQ-02 纪律，同步单次调用无 loading/stale 态）：
//   · 正常计数（LF）→ 行出现且整行全等（仅有的动态内容 = 两个数字）；
//   · 正常计数（CRLF——Windows git 真实输出形态）→ 计数不漂；
//   · 零 wao/run_* 分支（空输出）→ waoRunBranches=0 照常成行；
//   · 执行器在 worktree 计数抛错 → null 且不抛（fail-open）；
//   · 执行器在分支计数抛错（首个调用成功）→ null；
//   · 抛超时形态错误（execSync timeout kill 的 ETIMEDOUT/killed 真实形态）→ null；
//   · 输出非字符串（不可解析）→ null（与子进程失败同待遇）；
//   · 执行器 options 携带同一有界 timeout + windowsHide（fail-open 的有界等待）。
//
// 未覆盖面（明示）：真实 git 子进程行为（cwd 非 git 仓、git 不存在、真实超时）
// 全部坍缩进同一 catch 的 fail-open 路径，由"执行器抛错 → null"等价钉死；
// runCommand 的 console.error 挂接（3 行 wiring）不在纯单测覆盖——由直接消费
// 者既有测试（readOnlyDispatch RO-C4 等真跑 runCommand）守护不回归。

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import test from "node:test";
import assert from "node:assert/strict";

import {
  renderDispatchResourceAdvisory,
  sampleDispatchResourceAdvisory,
  commitDispatchResourceAdvisory,
  ADVISORY_GIT_TIMEOUT_MS,
} from "../../src/dispatchResourceAdvisory.js";

const WORKTREE_PORCELAIN = [
  "worktree D:/proj/main",
  "HEAD 1111111111111111111111111111111111111111",
  "branch refs/heads/main",
  "",
  "worktree D:/proj/.wao-worktrees/run_x",
  "HEAD 2222222222222222222222222222222222222222",
  "branch refs/heads/wao/run_x",
  "",
].join("\n");

const BRANCH_LIST = [
  "  wao/run_x",
  "* wao/run_yyy",
  "  wao/run_z",
].join("\n");

/** 按序回放响应的 fake 执行器：Error 实例 → 抛出；否则作为 stdout 返回。 */
function makeTempStateDir() {
  return mkdtempSync(join(tmpdir(), "wao-adv-state-"));
}

function makeFakeExec(responses) {
  const calls = [];
  const fakeExec = (command, options) => {
    calls.push({ command, options });
    const next = responses.shift();
    if (next instanceof Error) throw next;
    return next;
  };
  return { fakeExec, calls };
}

test("S3-1: 正常计数 → 行出现且整行全等；两命令与 options 形状钉死", () => {
  const { fakeExec, calls } = makeFakeExec([WORKTREE_PORCELAIN, BRANCH_LIST, "D:/proj/main\n"]);
  const line = renderDispatchResourceAdvisory("D:/proj", { exec: fakeExec, stateDir: makeTempStateDir() });
  assert.equal(
    line,
    "[wao] advisory: worktrees=2 waoRunBranches=3 (reclaim: wao worktree reclaim, SOP wao manual maintenance \"批量清退\")",
  );
  assert.equal(calls.length, 3, "恰三次子进程调用（决定 0042 起第三拍 rev-parse 作状态键）");
  assert.equal(calls[0].command, "git worktree list --porcelain");
  assert.equal(calls[1].command, 'git branch --list "wao/run_*"');
  for (const c of calls) {
    assert.equal(c.options.cwd, "D:/proj");
    assert.equal(c.options.encoding, "utf8");
    assert.equal(c.options.windowsHide, true);
  }
});

test("S3-2: CRLF 输出（Windows git 真实形态）→ 计数不漂", () => {
  const { fakeExec } = makeFakeExec([
    WORKTREE_PORCELAIN.split("\n").join("\r\n"),
    BRANCH_LIST.split("\n").join("\r\n"),
    "D:/proj/main\r\n",
  ]);
  const line = renderDispatchResourceAdvisory("D:/proj", { exec: fakeExec, stateDir: makeTempStateDir() });
  assert.equal(
    line,
    "[wao] advisory: worktrees=2 waoRunBranches=3 (reclaim: wao worktree reclaim, SOP wao manual maintenance \"批量清退\")",
  );
});

test("S3-3: 零 wao/run_* 分支（空输出）→ waoRunBranches=0 照常成行", () => {
  const singleMain = "worktree D:/proj/main\nHEAD 1111\nbranch refs/heads/main\n";
  const { fakeExec } = makeFakeExec([singleMain, "\n", "D:/proj/main\n"]);
  const line = renderDispatchResourceAdvisory("D:/proj", { exec: fakeExec, stateDir: makeTempStateDir() });
  assert.equal(
    line,
    "[wao] advisory: worktrees=1 waoRunBranches=0 (reclaim: wao worktree reclaim, SOP wao manual maintenance \"批量清退\")",
  );
});

test("S3-4: 执行器在 worktree 计数抛错 → 返回 null 且不抛（fail-open 省略整行）", () => {
  const { fakeExec } = makeFakeExec([new Error("spawn git ENOENT")]);
  let line = "unset";
  assert.doesNotThrow(() => {
    line = renderDispatchResourceAdvisory("D:/not-a-repo", { exec: fakeExec });
  });
  assert.equal(line, null, "无占位文案、无错误行——整行省略");
});

test("S3-5: 执行器在分支计数抛错（首个调用成功）→ 同样省略整行", () => {
  const { fakeExec } = makeFakeExec([WORKTREE_PORCELAIN, new Error("boom")]);
  const line = renderDispatchResourceAdvisory("D:/proj", { exec: fakeExec });
  assert.equal(line, null, "任一计数失败 → 整行省略（不出现半截计数）");
});

test("S3-6: 抛超时形态错误（execSync timeout kill → ETIMEDOUT/killed）→ 同一 fail-open 路径", () => {
  const timeoutErr = Object.assign(new Error("spawn ETIMEDOUT"), {
    code: "ETIMEDOUT",
    killed: true,
    signal: "SIGTERM",
  });
  const { fakeExec } = makeFakeExec([timeoutErr]);
  const line = renderDispatchResourceAdvisory("D:/proj", { exec: fakeExec });
  assert.equal(line, null, "超时 kill 与失败同路径：整行省略");
});

test("S3-7: 输出非字符串（不可解析）→ null（与子进程失败同待遇）", () => {
  const { fakeExec } = makeFakeExec([undefined]);
  const line = renderDispatchResourceAdvisory("D:/proj", { exec: fakeExec });
  assert.equal(line, null);
});

test("S3-8: 每次调用携带同一有界 timeout（fail-open 的有界等待）+ windowsHide", () => {
  const { fakeExec, calls } = makeFakeExec([WORKTREE_PORCELAIN, BRANCH_LIST, "D:/proj/main\n"]);
  renderDispatchResourceAdvisory("D:/proj", { exec: fakeExec, stateDir: makeTempStateDir() });
  assert.equal(calls.length, 3);
  for (const c of calls) {
    assert.equal(c.options.timeout, ADVISORY_GIT_TIMEOUT_MS);
    assert.ok(
      Number.isFinite(c.options.timeout) && c.options.timeout > 0 && c.options.timeout <= 5000,
      "advisory 计数不得长时间拖住派发启动（单调用 ≤5s）",
    );
    assert.equal(c.options.windowsHide, true);
  }
});



// ===== 决定 0042（Owner 2026-10-02）：变化弹 + 帽内静默 + 超帽恒弹 =====
import { BRANCH_CAP as SRC_BRANCH_CAP } from "../../src/dispatchResourceAdvisory.js";

const ROOT_OUT = "D:/proj/main\n";

test("决定 0042 ①②: 帽内无变化 → 第二次起静默；数字变化 → 弹一次", () => {
  const dir = makeTempStateDir();
  const first = renderDispatchResourceAdvisory("D:/proj", {
    exec: makeFakeExec([WORKTREE_PORCELAIN, BRANCH_LIST, ROOT_OUT]).fakeExec,
    stateDir: dir,
  });
  assert.ok(first !== null, "首调无先前状态（=变化）→ 弹");
  const second = renderDispatchResourceAdvisory("D:/proj", {
    exec: makeFakeExec([WORKTREE_PORCELAIN, BRANCH_LIST, ROOT_OUT]).fakeExec,
    stateDir: dir,
  });
  assert.equal(second, null, "帽内且计数与上次一致 → 静默（治警报疲劳——单日 20+ 次恒弹的旧形状死了）");
  const grew = BRANCH_LIST + "\n  wao/run_new";
  const third = renderDispatchResourceAdvisory("D:/proj", {
    exec: makeFakeExec([WORKTREE_PORCELAIN, grew, ROOT_OUT]).fakeExec,
    stateDir: dir,
  });
  assert.ok(third !== null && third.includes("waoRunBranches=4"), "数字变化 → 弹一次（去重不盲）");
});

test("决定 0042 ③: 超帽恒弹（违规保持可见直至清退——帽只降不升，清退是唯一出路）", () => {
  const dir = makeTempStateDir();
  const many = Array.from({ length: SRC_BRANCH_CAP + 3 }, (_, i) => "  wao/run_" + i).join("\n");
  const over = () => renderDispatchResourceAdvisory("D:/proj", {
    exec: makeFakeExec([WORKTREE_PORCELAIN, many, ROOT_OUT]).fakeExec,
    stateDir: dir,
  });
  assert.ok(over() !== null, "超帽弹");
  assert.ok(over() !== null, "超帽且无变化仍弹——违规不因重复而隐身");
});

test("决定 0042: BRANCH_CAP 帽只降不升（≤185；上调须 Owner 明示并同步本钉）", () => {
  // 0062（2026-10-11）：185→60（存量清理 190→33 后下调——回收机制实地验证期
  // 保留棘轮报警灵敏度；记录=注释+本钉+0062）。只降方向，0042 允许。
  assert.equal(SRC_BRANCH_CAP, 60);
  assert.ok(SRC_BRANCH_CAP <= 185, "帽只降不升（决定 0042）——2026-10-02 的 175→185 系最后一次抬升");
});

// ===== 第 147 批修正一：采样只读 / 记账只在提示真正展示后 =====

test("147-1: sample 只读——不写状态，连线两次同计数都返回行；commit 后才静默", () => {
  const dir = makeTempStateDir();
  const sample = () => sampleDispatchResourceAdvisory("D:/proj", {
    exec: makeFakeExec([WORKTREE_PORCELAIN, BRANCH_LIST, ROOT_OUT]).fakeExec,
    stateDir: dir,
  });
  const first = sample();
  assert.ok(first && first.line.includes("waoRunBranches=3"), "首次采样返回行");
  assert.ok(first.state, "计数有变化 → 带待写入的 state");
  // 未 commit：同计数再采样仍然弹（提示没被吞）。
  const second = sample();
  assert.ok(second && second.line.includes("waoRunBranches=3"), "采样本身不记账——未展示的提示不会消失");
  commitDispatchResourceAdvisory(second);
  const third = sample();
  assert.equal(third, null, "记账后帽内且计数一致 → 静默（与 CLI 同一规则）");
});

test("147-1: commit(null) 与无 state 的样本都是 no-op；render = sample + 立即 commit（CLI 行为不变）", () => {
  assert.doesNotThrow(() => commitDispatchResourceAdvisory(null));
  assert.doesNotThrow(() => commitDispatchResourceAdvisory({ line: "x", state: null }));
  const dir = makeTempStateDir();
  const line = renderDispatchResourceAdvisory("D:/proj", {
    exec: makeFakeExec([WORKTREE_PORCELAIN, BRANCH_LIST, ROOT_OUT]).fakeExec,
    stateDir: dir,
  });
  assert.ok(line !== null, "CLI 入口照旧弹出");
  const next = sampleDispatchResourceAdvisory("D:/proj", {
    exec: makeFakeExec([WORKTREE_PORCELAIN, BRANCH_LIST, ROOT_OUT]).fakeExec,
    stateDir: dir,
  });
  assert.equal(next, null, "render 已立即记账（CLI 打印后即启动，行为保持原样）");
});

test("147-7: 行内不再出现 `npm run hygiene`（宿主项目没有这条命令），保留回收命令与手册指路", () => {
  const { fakeExec } = makeFakeExec([WORKTREE_PORCELAIN, BRANCH_LIST, ROOT_OUT]);
  const line = renderDispatchResourceAdvisory("D:/proj", { exec: fakeExec, stateDir: makeTempStateDir() });
  assert.ok(!line.includes("npm run hygiene"), `不含只在 WAO 仓存在的命令: ${line}`);
  assert.ok(line.includes("wao worktree reclaim"), "回收命令在场");
  assert.ok(line.includes('SOP wao manual maintenance "批量清退"'), "手册指路在场");
});

test("缺省状态目录：Windows 是 %LOCALAPPDATA%\\wao，别处是 ~/.wao-machine（不落系统临时目录）", () => {
  // 两个定位变量都指到一次性目录，不碰用户真实目录；采样只读。
  const home = makeTempStateDir();
  const saved = ["LOCALAPPDATA", "HOME"].map((name) => [name, process.env[name]]);
  for (const [name] of saved) process.env[name] = home;
  try {
    const sample = sampleDispatchResourceAdvisory("D:/proj", {
      exec: makeFakeExec([WORKTREE_PORCELAIN, BRANCH_LIST, ROOT_OUT]).fakeExec,
    });
    assert.equal(sample.state.stateDir, join(home, process.platform === "win32" ? "wao" : ".wao-machine"));
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});