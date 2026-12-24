// test/registry-roles/laneAxesEffective.test.js
//
// 第 160 批：车道表 × 注册表的合成器单元与文件面机器钉。覆盖：
//   - composeLaneEntry：车道四轴 + 车道 wiring，再按 laneOverrides 顶层键整键替换
//     （env/args 整键、`"args": []` 清空默认参数、effort/providerID 为 null 时不带
//     对应键、cwd 两边都没写补 "."）；
//   - registryFromDoc 的三种视图（规范化生效 / 未规范化生效 / 原始两块）与生效
//     认证矩阵（车道 case 由档位推出 + 自包含条目行原样 + 悬空行丢弃）；
//   - 两块分区的配置错误：形状、覆盖里的四轴/认证字段、agents 撞车道 id 的
//     registry_migration_required（旧格式提示迁移、新格式提示改名）；
//   - 车道表不可用（结构/缺失/四轴不合法）→ lanes_merge_unavailable，不回退；
//   - 任意注册表路径都合成（没有"外来注册表停用"分支）；
//   - 仍保留的纯函数面：mergeLaneAxes（迁移对拍基线）、validateLaneAxesIssues、
//     pairedDefaultRegistryPath、modelPolicyEqual、车道指纹 / matchedCertRecord；
//   - TD-388：写了该 backend 键清单之外的键 → validateRegistryBlocks 的 INFO
//     （不进 issues；清单完整性、LANE_WIRING_KEYS 后端读者断言、控制字符转义）。
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mergeLaneAxes,
  composeLaneEntry,
  registryFromDoc,
  validateLaneAxesIssues,
  validateRegistryBlocks,
  pairedDefaultRegistryPath,
  modelPolicyEqual,
  normalizeAgent,
  readRegistry,
  LANE_OVERRIDE_FORBIDDEN_KEYS,
  KNOWN_BACKENDS,
  entryKeysOfBackend,
  BACKEND_EXTRA_ENTRY_KEYS,
} from "../../src/registry.js";
import { validateLanesStructure, LANE_WIRING_KEYS } from "../../src/dispatchResolution.js";
import { matchedCertRecord } from "../../src/runManager.js";
import { laneFingerprint as laneFingerprintOf } from "../../src/application/identityProjection.js";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { join, resolve, dirname } from "node:path";

// 仓库根：与 docs-consistency 同一条解析链（本文件按 import.meta 位置定根）。
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

// zcode 车道的 binary 必须是本机意义上的绝对路径。
const ZCODE_BINARY = resolve("/z/zcode.cjs");

// ── 夹具：一份结构合法、四轴齐备的车道表（loadLanesConfig 产物同形状） ──────
function lanesDocOf(lanes) {
  return {
    ok: true,
    path: "<fixture>",
    sha256: "f".repeat(64),
    lanes,
    issues: [],
    rolesHint: [],
  };
}
const ZCODE_LANE = {
  id: "glm-pro",
  backend: "zcode",
  model: { id: "bigmodel-api/GLM-5.3" },
  reasoning: { effort: "max" },
  wiring: {},
  certification: { profile: "delta" },
  aliases: {},
};
const KIMI_LANE = {
  id: "kimi",
  backend: "kimi-web",
  model: { id: "kimi-code/k3.1-pro" },
  reasoning: { effort: null },
  wiring: { tokenEnv: "KIMI_WEB_TOKEN" },
  certification: { profile: "delta" },
  aliases: {},
};
const DSH_LANE = {
  id: "deepseek-pro",
  backend: "deepseek-acp",
  model: { id: "deepseek-v4-pro", providerID: "deepseek-official" },
  reasoning: { effort: "max" },
  wiring: { credentialEnv: "DEEPSEEK_API_KEY", env: { DSH_PERMISSION_MODE: "danger-full-access" } },
  certification: { profile: "delta" },
  aliases: {},
};

// ── composeLaneEntry：整键合成的语义 ────────────────────────────────────────

test("160 合成：车道四轴 + wiring 是默认值；laneOverrides 的顶层键整键替换", () => {
  const merged = composeLaneEntry(DSH_LANE, { binary: "D:/dsh/dsh.js", args: ["--flag"] });
  assert.deepEqual(merged, {
    credentialEnv: "DEEPSEEK_API_KEY",
    env: { DSH_PERMISSION_MODE: "danger-full-access" },
    binary: "D:/dsh/dsh.js",
    args: ["--flag"],
    backend: "deepseek-acp",
    model: { id: "deepseek-v4-pro", providerID: "deepseek-official" },
    reasoning: { effort: "max" },
    cwd: ".",
  });
  // 空对象覆盖 = 用仓库默认值（启用车道的形状）
  assert.deepEqual(composeLaneEntry(ZCODE_LANE, {}), {
    backend: "zcode",
    model: { id: "bigmodel-api/GLM-5.3" },
    reasoning: { effort: "max" },
    cwd: ".",
  });
});

test("160 合成：env 与 args 也整键替换——`\"args\": []` 清空默认参数、`env: {}` 清空默认注入", () => {
  const cleared = composeLaneEntry(DSH_LANE, { env: {} });
  assert.deepEqual(cleared.env, {}, "env 整键替换（不是逐变量合并）");
  const claudeLane = {
    id: "opus", backend: "claude-code", model: { id: "claude-opus-5-5" },
    reasoning: { effort: "high" }, wiring: { args: ["--dangerously-skip-permissions"] },
    certification: { profile: "delta" },
  };
  assert.deepEqual(composeLaneEntry(claudeLane, { args: [] }).args, [], "空数组=明确清除");
  assert.deepEqual(composeLaneEntry(claudeLane, {}).args, ["--dangerously-skip-permissions"]);
});

test("160 合成：effort=null 与 providerID 缺席 → 生效条目不带对应键；cwd 两边都没写补 \".\"", () => {
  const kimi = composeLaneEntry(KIMI_LANE, { serveUrl: "http://127.0.0.1:1" });
  assert.equal("reasoning" in kimi, false, "kimi 没有 reasoning 键");
  assert.equal("providerID" in kimi.model, false);
  assert.equal(kimi.cwd, ".");
  assert.equal(kimi.serveUrl, "http://127.0.0.1:1");
  // 本机覆盖给了 cwd 就用它
  assert.equal(composeLaneEntry(KIMI_LANE, { cwd: "D:/elsewhere" }).cwd, "D:/elsewhere");
});

// ── registryFromDoc：三种视图 + 生效认证矩阵 ────────────────────────────────

test("160 句柄：只有 laneOverrides 里出现的车道是启用的；自包含条目原样并存", () => {
  const doc = {
    laneOverrides: { "glm-pro": { binary: ZCODE_BINARY } },
    agents: { experiment: { backend: "codex", cwd: "D:/e", model: { id: "gpt-experiment" } } },
  };
  const handle = registryFromDoc(doc, lanesDocOf([ZCODE_LANE, KIMI_LANE]));
  assert.deepEqual(handle.listAgents().map((a) => a.id), ["glm-pro", "experiment"]);
  // 未规范化视图：同一批条目原文（逐条容错投影面自己 normalize）
  const raw = Object.fromEntries(handle.effectiveEntries());
  assert.equal(raw["glm-pro"].backend, "zcode");
  assert.equal(raw["glm-pro"].binary, ZCODE_BINARY);
  assert.equal(raw.experiment.model.id, "gpt-experiment");
  // 原始两块：只有注册表里的东西，没有合成结果
  const blocks = handle.rawBlocks();
  assert.deepEqual(Object.keys(blocks.laneOverrides), ["glm-pro"]);
  assert.deepEqual(Object.keys(blocks.agents), ["experiment"]);
  // 本次合成用的车道表就在句柄上（一次请求只读一次）
  assert.deepEqual(handle.lanesDoc.lanes.map((l) => l.id), ["glm-pro", "kimi"]);
});

test("160 句柄：生效认证矩阵 = 启用车道的档位 case（不存 drills）+ 自包含条目的行原样", () => {
  const doc = {
    laneOverrides: { "glm-pro": {}, kimi: {} },
    agents: { experiment: { backend: "codex", cwd: "D:/e" } },
    certification: {
      matrix: [
        { agentId: "experiment", profile: "strict", drills: ["sentinel", "scorecard"], expectText: false },
        // 悬空行（指向不存在的条目）今天不生效 → 不进矩阵
        { agentId: "gone", drills: ["sentinel"] },
        // 指向车道 id 的行也不生效（车道 case 只从车道表来）
        { agentId: "glm-pro", drills: ["sentinel"] },
      ],
    },
  };
  const handle = registryFromDoc(doc, lanesDocOf([ZCODE_LANE, KIMI_LANE, DSH_LANE]));
  assert.deepEqual(handle.certificationMatrix(), [
    { agentId: "glm-pro", profile: "delta" },
    { agentId: "kimi", profile: "delta" },
    { agentId: "experiment", profile: "strict", drills: ["sentinel", "scorecard"], expectText: false },
  ]);
});

test("160 句柄：getAgent 的 Unknown agent 语义与单次覆盖（覆盖在合成之后生效）", () => {
  const doc = {
    laneOverrides: { "glm-pro": { binary: ZCODE_BINARY } },
    agents: { custom: { backend: "codex", cwd: "D:/c", model: { id: "gpt" } } },
  };
  const handle = registryFromDoc(doc, lanesDocOf([ZCODE_LANE]));
  assert.throws(() => handle.getAgent("nope"), /Unknown agent: nope/);
  // 单次 --model / --cwd 覆盖在合成之后
  assert.equal(handle.getAgent("glm-pro", { model: { id: "bigmodel-api/OTHER" } }).model.id, "bigmodel-api/OTHER");
  assert.equal(handle.getAgent("glm-pro", { cwd: "D:/elsewhere" }).cwd, "D:/elsewhere");
  // 自包含条目照旧
  assert.equal(handle.getAgent("custom").model.id, "gpt");
});

// ── 两块分区的配置错误 ──────────────────────────────────────────────────────

test("160 形状：laneOverrides/agents 必须是对象，每条覆盖的值也必须是对象（null/数组/字符串一律拒）", () => {
  const lanes = lanesDocOf([ZCODE_LANE]);
  for (const bad of [null, [], "x", 4]) {
    assert.throws(
      () => registryFromDoc({ laneOverrides: bad, agents: {} }, lanes),
      /registry_config_invalid/,
      `laneOverrides=${JSON.stringify(bad)} 拒`,
    );
  }
  assert.throws(() => registryFromDoc({ laneOverrides: { "glm-pro": null }, agents: {} }, lanes), /registry_config_invalid/);
  assert.throws(() => registryFromDoc({ laneOverrides: { "glm-pro": [] }, agents: {} }, lanes), /registry_config_invalid/);
  assert.throws(() => registryFromDoc({ laneOverrides: {}, agents: [] }, lanes), /registry_config_invalid/, "agents 数组拒");
  // 坏值不能经展开变成合法的 {} 而启用车道
  assert.throws(() => registryFromDoc({ laneOverrides: { "glm-pro": "" }, agents: {} }, lanes), /registry_config_invalid/);
});

test("160 归属：laneOverrides 值里出现 backend/model/reasoning/certification = 配置错误", () => {
  const lanes = lanesDocOf([ZCODE_LANE]);
  for (const key of LANE_OVERRIDE_FORBIDDEN_KEYS) {
    assert.throws(
      () => registryFromDoc({ laneOverrides: { "glm-pro": { [key]: "x" } }, agents: {} }, lanes),
      /registry_config_invalid/,
      `${key} 拒`,
    );
  }
});

test("160 撞名：旧格式（没有 laneOverrides）里 agents 仍有车道键 → registry_migration_required 提示跑迁移", () => {
  const lanes = lanesDocOf([ZCODE_LANE]);
  assert.throws(
    () => registryFromDoc({ agents: { "glm-pro": { backend: "zcode", cwd: "D:/w" } } }, lanes),
    (e) => String(e.message).startsWith("registry_migration_required") && String(e.message).includes("registry-lane-overrides.mjs"),
  );
});

test("160 撞名：新格式里 agents 撞上车道 id → registry_migration_required 提示改名（不提迁移命令）", () => {
  const lanes = lanesDocOf([ZCODE_LANE]);
  assert.throws(
    () => registryFromDoc({ laneOverrides: {}, agents: { "glm-pro": { backend: "codex", cwd: "D:/w" } } }, lanes),
    (e) => String(e.message).startsWith("registry_migration_required")
      && String(e.message).includes("改名")
      && !String(e.message).includes("--apply"),
  );
});

test("160 退役覆盖：laneOverrides 键不在车道表 → 不生效（不产生条目），validate 给 INFO", () => {
  const lanes = lanesDocOf([ZCODE_LANE]);
  const doc = { laneOverrides: { retired: { binary: "D:/x" } }, agents: {} };
  const handle = registryFromDoc(doc, lanes);
  assert.deepEqual(handle.listAgents(), []);
  const check = validateRegistryBlocks(doc, lanes);
  assert.deepEqual(check.issues, []);
  assert.equal(check.infos.length, 1);
  assert.match(check.infos[0], /retired/);
  assert.match(check.infos[0], /unknown_lane/);
});

// ── TD-388：写了 WAO 不读的键 → validate INFO（不进 issues） ────────────────

const TD388_CLAUDE_LANE = {
  id: "opus", backend: "claude-code", model: { id: "claude-opus-5-5" },
  reasoning: { effort: "high" }, wiring: { args: ["--dangerously-skip-permissions"] },
  certification: { profile: "delta" },
};
const TD388_CODEX_LANE = {
  id: "astra", backend: "codex", model: { id: "gpt-astra" },
  reasoning: { effort: "high" }, wiring: {},
  certification: { profile: "delta" },
};

test("TD-388：claude-code 车道覆盖写 arg（拼错）→ 恰一条 INFO 点名 arg 并列出该车道读的键（含 args）", () => {
  const lanes = lanesDocOf([TD388_CLAUDE_LANE]);
  const check = validateRegistryBlocks({ laneOverrides: { opus: { arg: [] } }, agents: {} }, lanes);
  assert.deepEqual(check.issues, []);
  assert.equal(check.infos.length, 1, `恰好一条 info，实际：${JSON.stringify(check.infos)}`);
  assert.match(check.infos[0], /^laneOverrides\["opus"\] 里的键 "arg" WAO 不读，写了不生效/);
  assert.match(check.infos[0], /claude-code 车道读的键：/);
  const listed = check.infos[0].match(/读的键：([^；]+)；/)[1].split("、");
  assert.ok(listed.includes("args"), `读键清单须含 args（关 --dangerously-skip-permissions 的正确拼法）：${check.infos[0]}`);
  assert.match(check.infos[0], /以 _ 开头的键当注释/);
});

test("TD-388：claude-code 车道覆盖写 args/env/cwd 与 _comment_x → 没有不读键 INFO", () => {
  const lanes = lanesDocOf([TD388_CLAUDE_LANE]);
  const check = validateRegistryBlocks({
    laneOverrides: { opus: { args: [], env: {}, cwd: "D:/w", _comment_x: "为什么清空" } },
    agents: {},
  }, lanes);
  assert.deepEqual(check.issues, []);
  assert.deepEqual(check.infos, []);
});

test("TD-388：codex 车道覆盖写 args → 报（codex buildArgs 自拼命令行，不读条目 args）", () => {
  const lanes = lanesDocOf([TD388_CODEX_LANE]);
  const check = validateRegistryBlocks({ laneOverrides: { astra: { args: ["--x"] } }, agents: {} }, lanes);
  assert.deepEqual(check.issues, []);
  assert.equal(check.infos.length, 1);
  assert.match(check.infos[0], /laneOverrides\["astra"\] 里的键 "args" WAO 不读/);
  assert.match(check.infos[0], /codex 车道读的键：/);
  const listed = check.infos[0].match(/读的键：([^；]+)；/)[1].split("、");
  assert.ok(listed.includes("prependArgs"), "codex 清单列 prependArgs");
  assert.ok(!listed.includes("args"), "codex 不读 args——清单不得列 args");
});

test("TD-388：kimi 车道覆盖写 serveUrl/kimiHome/serveWorkspaceDir → 不报；写 serveURL（大小写拼错）→ 报", () => {
  const lanes = lanesDocOf([KIMI_LANE]);
  const good = validateRegistryBlocks({
    laneOverrides: { kimi: { serveUrl: "http://127.0.0.1:1", kimiHome: "D:/k", serveWorkspaceDir: "D:/w" } },
    agents: {},
  }, lanes);
  assert.deepEqual(good.issues, []);
  assert.deepEqual(good.infos, []);
  const bad = validateRegistryBlocks({ laneOverrides: { kimi: { serveURL: "http://127.0.0.1:1" } }, agents: {} }, lanes);
  assert.equal(bad.infos.length, 1);
  assert.match(bad.infos[0], /"serveURL"/);
});

test("TD-388：agents 自包含条目写错键 → 恰一条 INFO 列出全部不读键，开头 agents[\"<id>\"]；id/seatRole 各按去重规则", () => {
  const lanes = lanesDocOf([TD388_CODEX_LANE]);
  const check = validateRegistryBlocks({
    laneOverrides: {},
    agents: { experiment: { backend: "codex", cwd: "D:/e", model: { id: "g" }, args: ["--x"], credentialEnv: "X" } },
  }, lanes);
  assert.deepEqual(check.issues, []);
  assert.equal(check.infos.length, 1, `每条目恰一条 info 列全部不读键：${JSON.stringify(check.infos)}`);
  assert.match(check.infos[0], /^agents\["experiment"\] 里的键 "args"、"credentialEnv" WAO 不读/);
  assert.match(check.infos[0], /codex 条目读的键：/);
  // 条目自带的 id 不生效：值=键名时没有别的提示 → 按未知键报
  const withId = validateRegistryBlocks({
    laneOverrides: {},
    agents: { experiment: { backend: "codex", cwd: "D:/e", id: "experiment" } },
  }, lanes);
  assert.equal(withId.infos.length, 1);
  assert.match(withId.infos[0], /"id"/);
  // 值≠键名时 commands/registry.js 已有专门 warning（id 不一致）→ 不重复报
  const mismatched = validateRegistryBlocks({
    laneOverrides: {},
    agents: { experiment: { backend: "codex", cwd: "D:/e", id: "someone_else" } },
  }, lanes);
  assert.deepEqual(mismatched.infos, []);
  // seatRole 已有弃用 advisory（commands/registry.js）→ 不重复报
  const withSeatRole = validateRegistryBlocks({
    laneOverrides: {},
    agents: { experiment: { backend: "codex", cwd: "D:/e", seatRole: "adversarial" } },
  }, lanes);
  assert.deepEqual(withSeatRole.infos, []);
});

test("TD-388：覆盖写 backend → 只有四轴 issue，没有不读键 INFO；条目级 certification（无处读）→ 报", () => {
  const lanes = lanesDocOf([TD388_CLAUDE_LANE]);
  const forbidden = validateRegistryBlocks({ laneOverrides: { opus: { backend: "codex" } }, agents: {} }, lanes);
  assert.equal(forbidden.issues.length, 1);
  assert.match(forbidden.issues[0], /四轴与认证档位只从车道表来/);
  assert.deepEqual(forbidden.infos, [], "四轴键已有专门 issue，不出新 info");
  const cert = validateRegistryBlocks({
    laneOverrides: {},
    agents: { experiment: { backend: "codex", cwd: "D:/e", certification: { profile: "delta" } } },
  }, lanes);
  assert.deepEqual(cert.issues, []);
  assert.equal(cert.infos.length, 1);
  assert.match(cert.infos[0], /"certification"/);
});

test("TD-388：键名带控制字符 → INFO 里是转义后的样子（不伪造一行）", () => {
  const lanes = lanesDocOf([TD388_CLAUDE_LANE]);
  const check = validateRegistryBlocks({ laneOverrides: { opus: { "arg\nx": [] } }, agents: {} }, lanes);
  assert.equal(check.infos.length, 1);
  assert.ok(check.infos[0].includes("arg\\nx"), `控制字符须转义为可见写法：${JSON.stringify(check.infos[0])}`);
  assert.ok(!check.infos[0].includes("arg\nx"), "原样控制字符不得出现");
});

test("TD-388：键清单完整性——每个 KNOWN_BACKENDS 成员一项、无重复、含公共键", () => {
  for (const backend of KNOWN_BACKENDS) {
    const keys = entryKeysOfBackend(backend);
    assert.ok(Array.isArray(keys) && keys.length > 0, `${backend} 在清单里必须有一项`);
    assert.equal(new Set(keys).size, keys.length, `${backend} 清单无重复键`);
    for (const common of [
      "backend", "cwd", "model", "reasoning", "waitTimeout", "systemPrompt", "sessionReuse", "scorecard",
      "provider", "isolation", "silentTimeout", "tokenBudget", "tokenBudgetMultiplier",
    ]) {
      assert.ok(keys.includes(common), `${backend} 清单含公共键 ${common}`);
    }
  }
  assert.equal(entryKeysOfBackend("no-such-backend"), null);
});

test("TD-388：续修一——控制面键 isolation/silentTimeout/tokenBudget/tokenBudgetMultiplier 写在覆盖里不报", () => {
  const lanes = lanesDocOf([TD388_CLAUDE_LANE]);
  const check = validateRegistryBlocks({
    laneOverrides: {
      opus: {
        isolation: "worktree",
        silentTimeout: 60000,
        tokenBudget: 200000,
        tokenBudgetMultiplier: 150,
      },
    },
    agents: {},
  }, lanes);
  assert.deepEqual(check.issues, []);
  assert.deepEqual(check.infos, [], `四个控制面键都是 WAO 读的键，不得报不读：${JSON.stringify(check.infos)}`);
});

test("TD-388：LANE_WIRING_KEYS 读者普查——五键有后端读者；sessionReuse 只有控制面读者（如实钉）", () => {
  const extrasMembers = (key) => KNOWN_BACKENDS
    .filter((backend) => Object.keys(BACKEND_EXTRA_ENTRY_KEYS[backend]).includes(key));
  assert.deepEqual(extrasMembers("args"), ["claude-code", "deepseek-acp", "zcode", "minimax-code", "antigravity-cli"], "args 的后端读者");
  assert.deepEqual(extrasMembers("env"), ["claude-code", "codex", "deepseek-acp", "zcode", "minimax-code", "antigravity-cli"], "env 的后端读者");
  assert.deepEqual(extrasMembers("credentialEnv"), ["deepseek-acp", "minimax-code"]);
  assert.deepEqual(extrasMembers("tokenEnv"), ["kimi-web"]);
  assert.equal(extrasMembers("cwd").length, 0, "cwd 在公共键段（进程式 spawn cwd / kimi 会话 cwd，全部后端消费）");
  for (const backend of KNOWN_BACKENDS) assert.ok(entryKeysOfBackend(backend).includes("cwd"));
  // 不成立（如实钉，不硬改清单凑通过）：sessionReuse 没有任何后端文件读者——
  // 它由控制面读：registry.js normalizeAgent 闭集校验与
  // dispatchResolution.effectiveSessionReuse 的续接路由（清单公共键段承载）。
  assert.deepEqual(extrasMembers("sessionReuse"), []);
});


test("160 校验：矩阵行悬空 / 指向车道 / 一个自包含条目多行 都是配置错误", () => {
  const lanes = lanesDocOf([ZCODE_LANE]);
  const agents = { experiment: { backend: "codex", cwd: "D:/e" } };
  const dangling = validateRegistryBlocks(
    { laneOverrides: {}, agents, certification: { matrix: [{ agentId: "gone" }] } }, lanes,
  );
  assert.equal(dangling.issues.length, 1);
  assert.match(dangling.issues[0], /悬空/);
  const laneRow = validateRegistryBlocks(
    { laneOverrides: {}, agents, certification: { matrix: [{ agentId: "glm-pro" }] } }, lanes,
  );
  assert.match(laneRow.issues[0], /车道/);
  const twice = validateRegistryBlocks(
    { laneOverrides: {}, agents, certification: { matrix: [{ agentId: "experiment" }, { agentId: "experiment" }] } }, lanes,
  );
  assert.match(twice.issues[0], /至多一行/);
});

// ── 车道表不可用：具名拒绝，不回退 ──────────────────────────────────────────

test("160 拒绝：表结构不合法（ok:false）→ lanes_merge_unavailable，指向 config/lanes.json", () => {
  const bad = { ...lanesDocOf([]), ok: false, issues: ["schema 必须为 2"] };
  assert.throws(
    () => registryFromDoc({ agents: {} }, bad),
    (e) => String(e.message).startsWith("lanes_merge_unavailable") && String(e.message).includes("config/lanes.json"),
  );
});

test("160 拒绝：表文件缺失/不可读（sha256:null）→ lanes_merge_unavailable（不回退私有旧值）", () => {
  const missing = { ...lanesDocOf([]), sha256: null };
  assert.throws(
    () => registryFromDoc({ laneOverrides: { "glm-pro": {} }, agents: {} }, missing),
    (e) => String(e.message).includes("不能回退私有注册表"),
  );
});

test("160 拒绝：四轴本身不合法（backend 闭集外 / model.id 空 / effort 闭集外）→ lanes_merge_unavailable", () => {
  const badBackend = lanesDocOf([{ ...ZCODE_LANE, backend: "no-such-backend" }]);
  assert.equal(validateLaneAxesIssues(badBackend).length, 1);
  assert.throws(() => registryFromDoc({ agents: {} }, badBackend), /lanes_merge_unavailable/);

  const badModelId = lanesDocOf([{ ...ZCODE_LANE, model: { id: "" } }]);
  assert.equal(validateLaneAxesIssues(badModelId).length, 1);
  assert.throws(() => registryFromDoc({ agents: {} }, badModelId), /lanes_merge_unavailable/);

  const noModel = lanesDocOf([{ ...ZCODE_LANE, model: undefined }]);
  assert.equal(validateLaneAxesIssues(noModel).length, 1, "model.id 必填");

  const badEffort = lanesDocOf([{ ...ZCODE_LANE, reasoning: { effort: "extreme" } }]);
  assert.equal(validateLaneAxesIssues(badEffort).length, 1);
  assert.throws(() => registryFromDoc({ agents: {} }, badEffort), /lanes_merge_unavailable/);

  const badProvider = lanesDocOf([{ ...ZCODE_LANE, model: { id: "bigmodel-api/GLM-5.3", providerID: 123 } }]);
  assert.equal(validateLaneAxesIssues(badProvider).length, 1, "数字 providerID 拒");
  const scalarReasoning = lanesDocOf([{ ...ZCODE_LANE, reasoning: "max" }]);
  assert.equal(validateLaneAxesIssues(scalarReasoning).length, 1, "reasoning 标量拒");
  const nullReasoning = lanesDocOf([{ ...ZCODE_LANE, reasoning: null }]);
  assert.equal(validateLaneAxesIssues(nullReasoning).length, 1, "显式 null 与『对象或缺席』不符");

  assert.deepEqual(validateLaneAxesIssues(lanesDocOf([ZCODE_LANE, KIMI_LANE, DSH_LANE])), []);
});

test("160 结构：缺 lanes 数组（如只有 {\"schema\":2}）= 不合法；显式 lanes: [] 合法", () => {
  assert.equal(validateLanesStructure({ schema: 2 }).length > 0, true, "缺 lanes 数组=结构 issue");
  assert.deepEqual(validateLanesStructure({ schema: 2, lanes: [] }), [], "显式 lanes: [] 合法");
  assert.throws(
    () => registryFromDoc({ agents: {} }, { ok: false, sha256: "a".repeat(64), lanes: [], issues: validateLanesStructure({ schema: 2 }), rolesHint: [] }),
    /lanes 数组缺席/,
  );
});

// ── 车道表新键的结构校验（wiring 白名单 + certification 档位闭集） ──────────

test("160 车道表：wiring 键白名单与 certification 档位闭集（拼错即整文件不合法）", () => {
  const lane = (extra) => ({ schema: 2, lanes: [{ ...ZCODE_LANE, ...extra }] });
  assert.deepEqual(validateLanesStructure(lane({})), []);
  // 白名单外的键（本机接线归 laneOverrides）
  for (const badKey of ["binary", "serveUrl", "kimiHome", "serveWorkspaceDir", "prependArgs", "backend"]) {
    const issues = validateLanesStructure(lane({ wiring: { [badKey]: "x" } }));
    assert.equal(issues.length, 1, `wiring.${badKey} 拒`);
  }
  // 值形状
  assert.equal(validateLanesStructure(lane({ wiring: { args: "--x" } })).length, 1);
  assert.equal(validateLanesStructure(lane({ wiring: { env: { A: 1 } } })).length, 1);
  assert.equal(validateLanesStructure(lane({ wiring: { sessionReuse: "sometimes" } })).length, 1);
  assert.deepEqual(
    validateLanesStructure(lane({ wiring: { cwd: ".", args: [], env: {}, credentialEnv: "X", tokenEnv: "Y", sessionReuse: null } })),
    [],
    "六个白名单键都合法",
  );
  // 档位闭集 + 必填 + 只允许 profile
  assert.deepEqual(validateLanesStructure(lane({ certification: { profile: "strict" } })), []);
  assert.equal(validateLanesStructure(lane({ certification: { profile: "stric" } })).length, 1, "拼错档位拒");
  assert.equal(validateLanesStructure(lane({ certification: {} })).length, 1, "profile 必填");
  assert.equal(validateLanesStructure(lane({ certification: { profile: "delta", drills: [] } })).length, 1, "drills 不存");
  const missing = validateLanesStructure({ schema: 2, lanes: [{ ...ZCODE_LANE, certification: undefined }] });
  assert.equal(missing.length, 1, "每条车道都必须声明认证档位");
});

// ── pairedDefaultRegistryPath：只回答"默认注册表在哪里" ──────────────────────

test("160 pairedDefaultRegistryPath：读代码根 config/default.json 的 registry（相对按代码根），缺省回落", () => {
  const mk = (dir, files) => {
    mkdirSync(dir, { recursive: true });
    for (const [name, content] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, name)), { recursive: true });
      writeFileSync(join(dir, name), content);
    }
  };
  const rootA = mkdtempSync(join(tmpdir(), "wao-pd-a-"));
  const rootB = mkdtempSync(join(tmpdir(), "wao-pd-b-"));
  try {
    mk(join(rootA, "config"), { "default.json": JSON.stringify({ registry: "custom/agents.custom.json" }) });
    assert.equal(pairedDefaultRegistryPath(rootA), join(rootA, "custom/agents.custom.json"), "相对键按代码根解析");
    mk(join(rootB, "config"), { "default.json": JSON.stringify({ registry: join(rootB, "abs/agents.json") }) });
    assert.equal(pairedDefaultRegistryPath(rootB), join(rootB, "abs/agents.json"));
    const rootC = mkdtempSync(join(tmpdir(), "wao-pd-c-"));
    try {
      assert.equal(pairedDefaultRegistryPath(rootC), join(rootC, "config", "agents.json"));
    } finally { rmSync(rootC, { recursive: true, force: true }); }
  } finally {
    rmSync(rootA, { recursive: true, force: true });
    rmSync(rootB, { recursive: true, force: true });
  }
});

// ── 迁移对拍基线：mergeLaneAxes 仍是第 158a 语义（旧默认注册表） ─────────────

test("158a 基线：mergeLaneAxes 保留四轴覆盖、null 轴不留键、兄弟字段保留（迁移对拍用）", () => {
  const priv = {
    backend: "zcode", cwd: "D:/w",
    model: { id: "bigmodel-api/GLM-5.3" },
    reasoning: { effort: "max" },
    binary: ZCODE_BINARY,
  };
  assert.equal(JSON.stringify(mergeLaneAxes(priv, ZCODE_LANE)), JSON.stringify(priv));
  const stripped = mergeLaneAxes({ cwd: "D:/w", binary: ZCODE_BINARY }, ZCODE_LANE);
  assert.deepEqual(stripped, {
    cwd: "D:/w", binary: ZCODE_BINARY,
    backend: "zcode", model: { id: "bigmodel-api/GLM-5.3" }, reasoning: { effort: "max" },
  });
  // kimi：effort=null → 不带 reasoning 键
  const kimi = mergeLaneAxes({ cwd: "D:/w", serveUrl: "http://127.0.0.1:1" }, KIMI_LANE);
  assert.equal("reasoning" in kimi, false);
  // 兄弟字段（contextWindow）保留
  const withWindow = mergeLaneAxes({ cwd: "D:/w", model: { contextWindow: 128000 } }, ZCODE_LANE);
  assert.equal(withWindow.model.contextWindow, 128000);
  assert.equal(withWindow.model.id, "bigmodel-api/GLM-5.3");
});

// ── 身份面：车道指纹 / 认证身份在合成前后同值 ───────────────────────────────

test("160 身份：车道指纹与 matchedCertRecord 在『仅本机差异』覆盖前后同值", () => {
  const full = {
    backend: "deepseek-acp", cwd: "D:/w", credentialEnv: "DEEPSEEK_API_KEY",
    model: { id: "deepseek-v4-pro", providerID: "deepseek-official" },
    reasoning: { effort: "max" },
  };
  const composed = composeLaneEntry(DSH_LANE, { cwd: "D:/w" });
  const identity = (a) => ({
    backend: a.backend, modelId: a.model?.id ?? null,
    providerID: a.model?.providerID ?? null, providerKey: null,
  });
  assert.equal(laneFingerprintOf(identity(composed)), laneFingerprintOf(identity(full)));
  const record = {
    backend: "deepseek-acp", modelId: "deepseek-v4-pro",
    providerID: "deepseek-official", status: "certified",
  };
  assert.equal(matchedCertRecord(normalizeAgent("deepseek-pro", composed), record), record);
  assert.equal(matchedCertRecord(normalizeAgent("deepseek-pro", full), record), record);
});

// ── modelPolicyEqual：续修的按字段比较 SSOT ────────────────────────────────

test("modelPolicyEqual：键序无关；缺键≡null；逐字段比值；null/非对象归一", () => {
  assert.equal(modelPolicyEqual({ id: "m", contextWindow: 128000 }, { contextWindow: 128000, id: "m" }), true);
  assert.equal(modelPolicyEqual({ id: "m" }, { id: "m", providerID: null }), true, "null≡缺席");
  assert.equal(modelPolicyEqual({ id: "m" }, { id: "m", providerID: "p" }), false);
  assert.equal(modelPolicyEqual({ id: "m", contextWindow: 1 }, { id: "m", contextWindow: 2 }), false);
  assert.equal(modelPolicyEqual(undefined, null), true);
  assert.equal(modelPolicyEqual({ a: { x: 1, y: 2 } }, { a: { y: 2, x: 1 } }), true, "嵌套键序无关");
  assert.equal(modelPolicyEqual({ a: { x: null } }, { a: {} }), true, "每层 null≡缺键");
  assert.equal(modelPolicyEqual({ a: [1, 2] }, { a: [2, 1] }), false, "数组保持顺序");
});

// ── 文件面：任意路径的注册表都与本安装车道表合成 ─────────────────────────────

test("160 文件面：临时注册表（laneOverrides 启用车道 + 自包含条目）走同一合成器", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-b160-"));
  try {
    const registryPath = join(dir, "agents.json");
    writeFileSync(registryPath, JSON.stringify({
      laneOverrides: { "glm-pro": { binary: ZCODE_BINARY } },
      agents: { experiment: { backend: "codex", cwd: dir, model: { id: "gpt-experiment" } } },
    }, null, 2));
    const handle = await readRegistry(registryPath);
    // 任何路径都合成：没有"外来注册表自包含/停用"分支
    assert.equal(handle.getAgent("glm-pro").backend, "zcode");
    assert.deepEqual(handle.getAgent("glm-pro").model, { id: "bigmodel-api/GLM-5.4" });
    assert.equal(handle.getAgent("experiment").model.id, "gpt-experiment");
    // 未启用的车道不在生效条目里（派发它得 unknown_agent / unknown_lane）
    assert.equal(handle.effectiveEntries().some(([id]) => id === "kimi"), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── 车道表通道形状（原厂通道事实） ─────────────────────────────────────────
// 从 docs-consistency 原样移入：这是代码/配置值钉，不是文档守卫。

test("M12 canonical value pins: 车道表的通道形状（原厂通道事实）", () => {
  const lanes = JSON.parse(readFileSync(join(REPO_ROOT, "config", "lanes.json"), "utf8")).lanes ?? [];
  const byId = new Map(lanes.map((l) => [l.id, l]));
  const flash = byId.get("glm-flash");
  assert.ok(flash && typeof flash === "object", "车道表缺 glm-flash");
  assert.equal(flash.provider, undefined, "车道条目不写 provider wrapper 块（通道由 backend 表达）");
  assert.equal(flash.wiring?.sessionReuse, "lead_workspace", "researcher 复用政策的接线承载");
  const dsp = byId.get("deepseek-pro");
  assert.equal(dsp?.model?.providerID, "deepseek-official", "ACP 双字段 model 形状");
  assert.equal(byId.get("deepseek-flash")?.model?.id, "deepseek-flash",
    "策略钉：deepseek-flash 车道用视觉档 deepseek-flash（勿配默认档 deepseek-v4-flash）——这是 Owner 裁定的档位事实");
});
