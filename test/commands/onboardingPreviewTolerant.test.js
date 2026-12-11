// test/commands/onboardingPreviewTolerant.test.js
//
// 第 264 批续修：向导预览的"注册表有一处形状错误、目标车道接线本身有效"场景——
// 旧版用私有层原文的既有覆盖合成目标车道（正常预览），合成器整份失败不能连带
// 丢掉目标车道的接线（曾误报缺 binary 并拒绝）。本测试钉住：
//   - 目标车道（zcode，binary 由本机覆盖给出）在有坏的覆盖项时仍能正常预览；
//   - 只建一个真实句柄：合成失败才退回只按车道表合成的句柄；
//   - 预览结果与旧版一致（selected/previewed、machineWiring 无缺键）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runOnboarding } from "../../src/application/onboarding.js";

function tempDir(tag) {
  return mkdtempSync(join(tmpdir(), `wao-onboarding-preview-${tag}-`));
}

// 一条 zcode 车道：binary/cwd 是本机值，只写在私有层覆盖里。
const LANES = {
  ok: true,
  path: null,
  sha256: "ab".repeat(32),
  issues: [],
  rolesHint: [],
  lanes: [
    {
      id: "target",
      backend: "zcode",
      model: { id: "p1/m1" },
      reasoning: { effort: "max" },
      aliases: {},
      certification: { profile: "basic" },
    },
  ],
};

// 私有层：目标车道的既有覆盖有效；另一条覆盖项形状错误（非对象）→ 整份合成
// registry_config_invalid（旧版预览不受它影响，目标车道的接线仍在原文里）。
const PRIVATE_DOC = {
  laneOverrides: {
    // binary 用当前 node 可执行文件（绝对路径且真实存在）：旧版按私有层原文覆盖合成
    // 目标车道 → 探测通过；只有丢掉这份覆盖（备用句柄）才会报缺 binary。
    target: { binary: process.execPath, cwd: "." },
    broken: "not-an-object",
  },
  agents: {},
};

function injectedFs() {
  const raw = JSON.stringify(PRIVATE_DOC);
  return {
    existsSync: (path) => String(path).endsWith("agents.json"),
    // 只认夹具里写的那个 binary；zcode 的常见安装路径一概不存在——这样"覆盖被丢掉"
    // 才会真的落到缺 binary。
    isFile: (path) => String(path) === process.execPath,
    statSync: () => ({ isFile: () => false }),
    readFile: async (path) => {
      if (String(path).endsWith("agents.json")) return raw;
      throw new Error(`ENOENT: ${path}`);
    },
    writeFile: async () => { throw new Error("preview must not write"); },
    rename: async () => {},
    unlink: async () => {},
    mkdir: async () => {},
  };
}

test("向导预览：注册表含形状错误的覆盖项时，目标车道仍按本机覆盖合成（正常预览，不误报缺 binary）", async () => {
  const dir = tempDir("tolerant");
  try {
    const result = await runOnboarding({
      agentId: "target",
      lanesDoc: LANES,
      installRoot: dir,
      targetRegistryPath: join(dir, "agents.json"),
      reliabilitySummaryPath: join(dir, "summary.json"),
      probeEnv: { hasCli: async () => true, hasKeyEnv: async () => "missing" },
      fs: injectedFs(),
      writeOptions: { userEnvReader: async () => undefined },
    });
    assert.equal(result.outcome, "previewed", `预览应正常（实际 reason：${result.reason ?? ""}）`);
    assert.equal(result.selected, true, "目标车道被选中");
    assert.deepEqual(result.plan?.laneIds, ["target"], "预览计划=目标车道");
    assert.deepEqual(result.plan?.writtenKeys ?? [], ["binary", "cwd"], "写入键=私有层覆盖里的本机键");
    assert.deepEqual(result.plan?.added, false, "既有覆盖原样保留（不是新增）");
    assert.ok((result.recommendations?.rows ?? []).some((row) => row.id === "target"), "候选矩阵里目标车道在场");
    assert.equal(result.writes.registry, false, "预览不写盘");
    assert.equal(result.writes.endorsement, false, "预览不写背书");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
