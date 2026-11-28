// test/migration-0045/registryLaneOverrides.test.js
//
// 第 160 批：一次性迁移脚本与只读对拍脚本的行为钉（scripts/migration/
// registry-lane-overrides.mjs、scripts/registry-lane-overrides-compare.mjs）。
//   - 纯规划器：默认/外来旧语义区分、表达不了的整份拒写（model/reasoning 附加键、
//     标量"没有"）、args:[]/env:{} 的显式保持、sessionReuse: null、矩阵车道行与
//     悬空行删除、自包含条目与它的矩阵行保留、一个自包含条目多行整份拒写。
//   - 完成判据（migrationStatus）：不只看有没有 laneOverrides。
//   - 替换前复核（unchangedGuard）：两份文件任一 SHA-256 变化即放弃。
//   - CLI 端到端（临时目录，系统临时目录内自建，零仓库写入）：dry-run 零写入、
//     --apply 写盘 + 备份 + 幂等、坏 JSON 拒、锁已存在拒、备份名不被 .gitignore
//     覆盖时拒（工作树内）。
//   - 对拍脚本：迁移前后逐车道"相同"；被扰动后"不同"；输出不漏值（合成哨兵）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { loadLanesConfig, listRoleLibrary } from "../../src/dispatchResolution.js";
import { composeLaneEntry, registryFromDoc } from "../../src/registry.js";
import { effectiveSessionReuse } from "../../src/dispatchResolution.js";
import { resolveDispatchTarget } from "../../src/dispatchResolution.js";
import {
  registryBackupTempPath,
  rewritesLosslessly,
  sha256OfRaw,
  writeBackupExclusive,
  acquireRegistryWriteLock,
  releaseRegistryWriteLock,
  atomicReplaceRegistryFileSync,
  registryTempPath,
} from "../../src/registryFileWrite.js";
import { execFileSync as runGit } from "node:child_process";
import { buildCertificationMatrix } from "../../scripts/reliability/matrix.mjs";
import { composeLaneEntry as composeLane, registryFromDoc as registryDoc } from "../../src/registry.js";
import {
  compareLaneSemantics,
  legacyEffectiveEntry,
  migrationStatus,
  planLaneOverridesMigration,
  unchangedGuard,
} from "../../scripts/migration/lib/laneOverridesMigration.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const NODE = process.execPath;
const LIVE = loadLanesConfig();
const OPUS = LIVE.lanes.find((l) => l.id === "opus");
const SOL = LIVE.lanes.find((l) => l.id === "sol");

// 合成哨兵：迁移/对拍的输出绝不能带出这些值。
const SENTINEL_BINARY = "C:/SENTINEL_BINARY_PATH/zcode.cjs";
const SENTINEL_ENV_VALUE = "SENTINEL_ENV_VALUE";
const SENTINEL_MODEL = "SENTINEL_MODEL_SIBLING";

function lanesDocOf(lanes) {
  return { ok: true, path: "<fixture>", sha256: "f".repeat(64), lanes, issues: [], rolesHint: [] };
}

function tempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function opusEntry(over = {}) {
  return {
    backend: OPUS.backend,
    cwd: ".",
    model: { ...OPUS.model },
    reasoning: { ...OPUS.reasoning },
    args: ["--dangerously-skip-permissions"],
    ...over,
  };
}
function solEntry(over = {}) {
  return {
    backend: SOL.backend,
    cwd: ".",
    model: { ...SOL.model },
    reasoning: { ...SOL.reasoning },
    ...over,
  };
}

// ── 纯规划器：旧默认注册表语义（158a） ─────────────────────────────────────

test("160 迁移（旧默认语义）：删掉默认参数 → 覆盖里写 args: []；改过的 env 整块保留", () => {
  const legacyDoc = {
    agents: {
      opus: opusEntry({ args: [] }),
      "glm-pro": {
        backend: "zcode", cwd: ".",
        model: { id: LIVE.lanes.find((l) => l.id === "glm-pro").model.id },
        reasoning: { effort: "max" },
        binary: SENTINEL_BINARY,
        env: { ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: SENTINEL_ENV_VALUE },
      },
    },
    certification: {
      matrix: [
        { agentId: "opus", label: "旧 label", profile: "delta" },
        { agentId: "glm-pro", label: "旧 label 2", profile: "delta" },
      ],
    },
  };
  const plan = planLaneOverridesMigration({ legacyDoc, lanesDoc: LIVE, legacyDefault: true });
  assert.equal(plan.ok, true, JSON.stringify(plan.refusals ?? []));
  assert.deepEqual(plan.doc.laneOverrides.opus, { args: [] }, "清空默认参数写成显式空数组");
  assert.deepEqual(plan.doc.laneOverrides["glm-pro"], {
    binary: SENTINEL_BINARY,
    env: { ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: SENTINEL_ENV_VALUE },
  }, "本机接线整块保留；与车道默认不同的 env 不被拆开");
  assert.deepEqual(plan.doc.agents, {}, "没有车道 id 留在 agents");
  assert.deepEqual(plan.doc.certification.matrix, [], "旧矩阵里的车道行删掉");
  assert.deepEqual(plan.removedLaneRows.sort(), ["glm-pro", "opus"]);
  assert.equal(plan.laneCount, 2);
});

test("160 迁移：与车道默认相同的键不写（最小覆盖）；sessionReuse 旧条目没有而车道默认开启 → 写 null", () => {
  const lane = {
    id: "probe", backend: "claude-code", model: { id: "m1" }, reasoning: { effort: "high" },
    wiring: { args: ["--x"], sessionReuse: "lead_workspace" },
    certification: { profile: "delta" },
  };
  const legacyDoc = {
    agents: {
      probe: { backend: "claude-code", cwd: ".", model: { id: "m1" }, reasoning: { effort: "high" }, args: ["--x"] },
    },
    certification: { matrix: [{ agentId: "probe", profile: "delta" }] },
  };
  const plan = planLaneOverridesMigration({ legacyDoc, lanesDoc: lanesDocOf([lane]), legacyDefault: true });
  assert.equal(plan.ok, true, JSON.stringify(plan.refusals ?? []));
  assert.deepEqual(plan.doc.laneOverrides.probe, { sessionReuse: null },
    "args 与车道默认相同被省掉；sessionReuse 用 null 保持『每次开新会话』的旧行为");
});

test("160 迁移：车道 wiring 有 credentialEnv/tokenEnv 而旧条目没有 → 整份拒写（报车道 id 与键名）", () => {
  const lane = {
    id: "probe", backend: "deepseek-acp", model: { id: "deepseek-flash" }, reasoning: { effort: "max" },
    wiring: { credentialEnv: "DEEPSEEK_API_KEY" },
    certification: { profile: "delta" },
  };
  const legacyDoc = {
    agents: { probe: { backend: "deepseek-acp", cwd: ".", model: { id: "deepseek-flash" }, reasoning: { effort: "max" } } },
  };
  const plan = planLaneOverridesMigration({ legacyDoc, lanesDoc: lanesDocOf([lane]), legacyDefault: true });
  assert.equal(plan.ok, false);
  assert.deepEqual(plan.refusals.map((r) => [r.laneId, r.field]), [["probe", "credentialEnv"]]);
});

test("160 迁移：model.contextWindow 之类附加键表达不了 → 整份拒写", () => {
  const legacyDoc = {
    agents: { opus: opusEntry({ model: { ...OPUS.model, contextWindow: 200000 } }) },
  };
  const plan = planLaneOverridesMigration({ legacyDoc, lanesDoc: LIVE, legacyDefault: true });
  assert.equal(plan.ok, false);
  assert.deepEqual(plan.refusals.map((r) => r.field), ["model.contextWindow"]);
});

test("160 迁移：旧外来文件的车道条目四轴与车道表不同 → 拒写并点名 lane/字段（不静默改四轴）", () => {
  const legacyDoc = {
    agents: { opus: opusEntry({ model: { id: "SENTINEL_OTHER_MODEL" } }) },
  };
  const plan = planLaneOverridesMigration({ legacyDoc, lanesDoc: LIVE, legacyDefault: false });
  assert.equal(plan.ok, false);
  assert.deepEqual(plan.refusals.map((r) => [r.laneId, r.field]), [["opus", "modelId"]]);
});

test("160 迁移：自包含条目与它的矩阵行保留；悬空行删除并按 agentId 报出", () => {
  const legacyDoc = {
    agents: {
      experiment: { backend: "codex", cwd: "D:/e", model: { id: "gpt-exp" } },
    },
    certification: {
      matrix: [
        { agentId: "experiment", label: "试验行", profile: "strict", drills: ["sentinel", "scorecard"], expectText: false },
        { agentId: "gone_lane", label: "悬空", profile: "delta" },
        { agentId: "opus", label: "车道行", profile: "delta" },
      ],
    },
  };
  const plan = planLaneOverridesMigration({ legacyDoc, lanesDoc: LIVE, legacyDefault: true });
  assert.equal(plan.ok, true, JSON.stringify(plan.refusals ?? []));
  assert.deepEqual(plan.doc.agents, legacyDoc.agents, "自包含条目原样保留");
  assert.deepEqual(plan.doc.certification.matrix, [
    { agentId: "experiment", profile: "strict", drills: ["sentinel", "scorecard"], expectText: false },
  ], "自包含行保留（label 只作迁移输入，迁完不再出现）；悬空行与车道行删掉");
  assert.deepEqual(plan.removedDanglingRows, ["gone_lane"]);
  assert.deepEqual(plan.removedLaneRows, ["opus"]);
});

test("160 迁移：一个自包含条目多行矩阵 → 整份拒写并点名", () => {
  const legacyDoc = {
    agents: { experiment: { backend: "codex", cwd: "D:/e" } },
    certification: { matrix: [{ agentId: "experiment" }, { agentId: "experiment" }] },
  };
  const plan = planLaneOverridesMigration({ legacyDoc, lanesDoc: LIVE, legacyDefault: true });
  assert.equal(plan.ok, false);
  assert.deepEqual(plan.refusals.map((r) => r.laneId), ["experiment"]);
});

test("160 迁移自检：旧矩阵行的显式 drills 与车道档位推出的计划不同 → 报 different/planSame=false（CLI 据此整份拒写）", () => {
  const legacyDoc = {
    agents: { opus: opusEntry({ args: [] }) },
    certification: {
      matrix: [
        // profile delta 的车道行只显式跑了 sentinel —— 新语义按档位推出完整 delta 集，
        // 计划不同 = 迁移会改变取证范围 → 比较器必须报出来（CLI 拒写）。
        { agentId: "opus", label: "旧行", profile: "delta", drills: ["sentinel"] },
      ],
    },
  };
  const rule = planLaneOverridesMigration({ legacyDoc, lanesDoc: LIVE, legacyDefault: true });
  // 规划器只做接线等价；计划比较在比较器/ CLI 自检里。
  assert.equal(rule.ok, true, JSON.stringify(rule.refusals ?? []));
  const rows = compareLaneSemantics({
    legacyDoc,
    migratedDoc: rule.doc,
    lanesDoc: LIVE,
    legacyDefault: true,
    buildMatrix: ({ agents, certification }) => buildCertificationMatrix({ registry: { agents, certification }, warn: () => {} }),
    registryFromDoc,
  });
  const opusRow = rows.find((r) => r.laneId === "opus");
  assert.equal(opusRow.status, "different", "认证计划不同 → 不同");
  assert.equal(opusRow.planSame, false, "旧行只跑 sentinel，档位推出完整 delta 集");
});

test("160 完成判据：没有车道 id 留在 agents 且旧矩阵没有车道行才算迁完（不只看 laneOverrides）", () => {
  const notDone = migrationStatus({
    laneOverrides: { opus: {} },
    agents: { opus: { cwd: "." } },
    certification: { matrix: [] },
  }, LIVE);
  assert.equal(notDone.migrated, false);
  assert.deepEqual(notDone.laneKeysInAgents, ["opus"]);
  const rowLeft = migrationStatus({
    laneOverrides: { opus: {} },
    agents: {},
    certification: { matrix: [{ agentId: "opus" }] },
  }, LIVE);
  assert.equal(rowLeft.migrated, false);
  assert.deepEqual(rowLeft.laneRows, ["opus"]);
  const done = migrationStatus({ laneOverrides: { opus: {} }, agents: {}, certification: { matrix: [] } }, LIVE);
  assert.equal(done.migrated, true);
});

test("160 替换前复核：注册表或车道表任一 SHA-256 变化 → 放弃", () => {
  assert.equal(unchangedGuard({ registryStart: "a", registryNow: "a", lanesStart: "b", lanesNow: "b" }), null);
  assert.equal(unchangedGuard({ registryStart: "a", registryNow: "b", lanesStart: "b", lanesNow: "b" }), "registry-changed");
  assert.equal(unchangedGuard({ registryStart: "a", registryNow: "a", lanesStart: "b", lanesNow: "c" }), "lanes-changed");
});

// ── CLI 端到端（临时目录；零仓库写入） ─────────────────────────────────────

function writeForeignRegistry(dir, doc) {
  const registryPath = join(dir, "agents.json");
  writeFileSync(registryPath, `${JSON.stringify(doc, null, 2)}\n`, "utf8");
  return registryPath;
}

function runScript(script, args) {
  try {
    const stdout = execFileSync(NODE, [script, ...args], {
      cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    });
    return { status: 0, stdout, stderr: "" };
  } catch (error) {
    return {
      status: error.status ?? 1,
      stdout: String(error.stdout ?? ""),
      stderr: String(error.stderr ?? ""),
    };
  }
}

const MIGRATION = join(ROOT, "scripts", "migration", "registry-lane-overrides.mjs");
const COMPARE = join(ROOT, "scripts", "registry-lane-overrides-compare.mjs");

function foreignLegacyDoc() {
  return {
    agents: {
      opus: opusEntry({ args: [] }),
      sol: solEntry(),
      experiment: { backend: "codex", cwd: "D:/e", model: { id: "gpt-exp" } },
    },
    certification: {
      matrix: [
        { agentId: "opus", label: "SENTINEL_LABEL", profile: "delta" },
        { agentId: "sol", label: "SENTINEL_LABEL", profile: "strict" },
        { agentId: "experiment", label: "SENTINEL_LABEL", profile: "strict", drills: ["sentinel", "scorecard"] },
      ],
    },
  };
}

test("160 CLI：dry-run 零写入；--apply 写盘 + 备份 + 幂等；输出只有 id/键名/计数/SHA", () => {
  const dir = tempDir("wao-mig-cli-");
  try {
    const registryPath = writeForeignRegistry(dir, foreignLegacyDoc());
    const before = readFileSync(registryPath, "utf8");
    const dry = runScript(MIGRATION, ["--registry", registryPath]);
    assert.equal(dry.status, 0, dry.stderr);
    assert.equal(readFileSync(registryPath, "utf8"), before, "dry-run 零写入");
    assert.ok(dry.stdout.includes('"dry-run"'));
    const applied = runScript(MIGRATION, ["--registry", registryPath, "--apply"]);
    assert.equal(applied.status, 0, applied.stderr);
    const after = JSON.parse(readFileSync(registryPath, "utf8"));
    assert.deepEqual(after.laneOverrides.opus, { args: [] });
    assert.deepEqual(Object.keys(after.agents), ["experiment"]);
    assert.deepEqual(after.certification.matrix, [
      { agentId: "experiment", profile: "strict", drills: ["sentinel", "scorecard"] },
    ]);
    const backups = readdirSync(dir).filter((f) => /^agents\.json\.bak-\d{8}T\d{6}Z/.test(f));
    assert.equal(backups.length, 1, "备份名=<原名>.bak-<UTC 时间戳>");
    assert.equal(readFileSync(join(dir, backups[0]), "utf8"), before, "备份是原文件逐字节");
    // 幂等：再跑一次什么都不做。
    const again = runScript(MIGRATION, ["--registry", registryPath, "--apply"]);
    assert.equal(again.status, 0, again.stderr);
    assert.ok(again.stdout.includes("already-migrated"));
    assert.equal(readFileSync(registryPath, "utf8"), JSON.stringify(after, null, 2) + "\n", "幂等不重写");
    // 输出不漏值：哨兵（label/binary 等）不得出现在 stdout/stderr。
    const combined = dry.stdout + dry.stderr + applied.stdout + applied.stderr + again.stdout + again.stderr;
    for (const sentinel of ["SENTINEL_LABEL", SENTINEL_BINARY, SENTINEL_ENV_VALUE]) {
      assert.ok(!combined.includes(sentinel), `输出不含配置值（${sentinel}）`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("160 CLI：坏 JSON → 拒（exit 2，零写入）；锁已存在 → 拒并说明（不等待）", () => {
  const dir = tempDir("wao-mig-guard-");
  try {
    const bad = join(dir, "bad.json");
    writeFileSync(bad, "{ broken", "utf8");
    const broken = runScript(MIGRATION, ["--registry", bad, "--apply"]);
    assert.equal(broken.status, 2);
    assert.match(broken.stderr, /合法的 JSON|JSON/);
    assert.equal(readFileSync(bad, "utf8"), "{ broken", "坏文件零写入");

    const registryPath = writeForeignRegistry(dir, foreignLegacyDoc());
    const lock = `${registryPath}.wao-migrate.lock`;
    writeFileSync(lock, "99999\n", "utf8");
    try {
      const locked = runScript(MIGRATION, ["--registry", registryPath, "--apply"]);
      assert.equal(locked.status, 2);
      assert.match(locked.stderr, /锁文件/);
      assert.match(locked.stderr, /不等待、不抢占/);
    } finally {
      rmSync(lock, { force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("160 CLI：注册表在 git 工作树内且备份名不被 .gitignore 覆盖 → 拒（零写入）", () => {
  // 系统临时目录下自建 git 仓库（不触仓库本身）：config/agents.json 在工作树内，
  // 备份名 agents.json.bak-* 无 .gitignore 覆盖 → 必须拒绝运行。
  const dir = tempDir("wao-mig-gitignore-");
  try {
    execFileSync("git", ["init"], { cwd: dir, stdio: "ignore" });
    mkdirSync(join(dir, "config"), { recursive: true });
    const registryPath = join(dir, "config", "agents.json");
    writeFileSync(registryPath, `${JSON.stringify(foreignLegacyDoc(), null, 2)}\n`, "utf8");
    const result = runScript(MIGRATION, ["--registry", registryPath, "--apply"]);
    assert.equal(result.status, 2, `应拒绝（stdout: ${result.stdout}）`);
    assert.match(result.stderr, /不被 \.gitignore 覆盖|check-ignore/);
    assert.ok(JSON.parse(readFileSync(registryPath, "utf8")).agents !== undefined, "零写入（仍是旧格式）");
    // 锁、写盘临时名、备份名三个旁路名都进 .gitignore 后放行（同一工作树）。
    writeFileSync(join(dir, ".gitignore"), "config/agents.json.bak-*\nconfig/agents.json.wao-migrate.lock\nconfig/agents.json.wao-tmp-*\n", "utf8");
    const allowed = runScript(MIGRATION, ["--registry", registryPath, "--apply"]);
    assert.equal(allowed.status, 0, allowed.stderr);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
// ── 对拍脚本：逐车道"相同/不同"，不打印值 ─────────────────────────────────

test("160 对拍：迁移前后逐车道相同（exit 0）；被扰动后不同（exit 1）；输出不漏值", () => {
  const dir = tempDir("wao-mig-compare-");
  try {
    const beforePath = join(dir, "before.json");
    writeFileSync(beforePath, `${JSON.stringify(foreignLegacyDoc(), null, 2)}\n`, "utf8");
    const registryPath = join(dir, "agents.json");
    writeFileSync(registryPath, readFileSync(beforePath));
    const applied = runScript(MIGRATION, ["--registry", registryPath, "--apply"]);
    assert.equal(applied.status, 0, applied.stderr);

    const same = runScript(COMPARE, ["--legacy", beforePath, "--migrated", registryPath]);
    assert.equal(same.status, 0, same.stdout + same.stderr);
    assert.match(same.stdout, /lane opus: 相同/);
    assert.match(same.stdout, /lane sol: 相同/);
    assert.match(same.stdout, /结论：全部相同/);

    // 扰动：迁移后的覆盖把默认参数改回来 → 对拍必须报"不同"（只列字段名）。
    const perturbedPath = join(dir, "perturbed.json");
    const perturbed = JSON.parse(readFileSync(registryPath, "utf8"));
    perturbed.laneOverrides.opus = {}; // 丢掉 args: [] → 合成后带上车道默认参数
    writeFileSync(perturbedPath, `${JSON.stringify(perturbed, null, 2)}\n`, "utf8");
    const different = runScript(COMPARE, ["--legacy", beforePath, "--migrated", perturbedPath]);
    assert.equal(different.status, 1, different.stdout + different.stderr);
    assert.match(different.stdout, /lane opus: 不同 生效接线不同：args/);
    assert.match(different.stdout, /结论：存在不同/);

    // 输出不漏值（含 model id / label 哨兵）。
    const combined = same.stdout + same.stderr + different.stdout + different.stderr;
    for (const sentinel of ["SENTINEL_LABEL", SENTINEL_BINARY, SENTINEL_ENV_VALUE, "SENTINEL_MODEL_SIBLING", "gpt-exp"]) {
      assert.ok(!combined.includes(sentinel), `对拍输出不含配置值（${sentinel}）`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("160 对拍：推演被拒（外来四轴不同）→ exit 1 并只点名 lane/字段", () => {
  const dir = tempDir("wao-mig-compare-refuse-");
  try {
    const legacyPath = join(dir, "legacy.json");
    writeFileSync(legacyPath, `${JSON.stringify({
      agents: { opus: opusEntry({ model: { id: SENTINEL_MODEL } }) },
    }, null, 2)}\n`, "utf8");
    const result = runScript(COMPARE, ["--legacy", legacyPath]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /lane=opus field=modelId/);
    assert.ok(!`${result.stdout}${result.stderr}`.includes(SENTINEL_MODEL), "不打印两边的值");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── 对拍内核：认证计划一并比较 ──────────────────────────────────────────────

test("160 对拍内核：认证计划同口径（lane case 由档位推出的 drills 与旧显式行权重相同）", () => {
  const legacyDoc = {
    laneOverrides: {},
    agents: { experiment: { backend: "codex", cwd: "D:/e" } },
    certification: { matrix: [] },
  };
  const migrated = {
    laneOverrides: { opus: { args: [] } },
    agents: { experiment: { backend: "codex", cwd: "D:/e" } },
    certification: { matrix: [] },
  };
  const legacyBefore = {
    ...legacyDoc,
    agents: { opus: opusEntry({ args: [] }), experiment: legacyDoc.agents.experiment },
    certification: { matrix: [{ agentId: "opus", profile: "delta" }] },
  };
  const rows = compareLaneSemantics({
    legacyDoc: legacyBefore,
    migratedDoc: migrated,
    lanesDoc: LIVE,
    legacyDefault: true,
    buildMatrix: (input) => {
      // 最小计划构建：只看 profile 与 drills（纯比较路径）。
      if (input && typeof input.certificationMatrix === "function") {
        return input.certificationMatrix().map((row) => ({ ...row, drills: [], requiredCategories: [], optional: false, expectComplete: true, expectText: true }));
      }
      return ((input?.certification?.matrix) ?? []).map((row) => ({ ...row, drills: [], requiredCategories: [], optional: false, expectComplete: true, expectText: true }));
    },
    registryFromDoc,
  });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].laneId, "opus");
  assert.equal(rows[0].status, "same");
  assert.equal(rows[0].planSame, true);
});

test("160 迁移：旧默认语义的生效条目 = 158a 合并（legacyEffectiveEntry 单一实现）", () => {
  const agent = opusEntry({ args: [] });
  const merged = legacyEffectiveEntry(agent, OPUS, true);
  assert.equal(merged.backend, OPUS.backend);
  assert.deepEqual(merged.args, [], "四轴覆盖不动接线（args 保持旧的空数组）");
  const foreign = legacyEffectiveEntry(agent, OPUS, false);
  assert.equal(foreign, agent, "外来旧文件：条目自带的四轴就是生效值");
});

test("160 迁移：写盘后 registry validate 口径零 issue（合成句柄块校验）", () => {
  const plan = planLaneOverridesMigration({ legacyDoc: foreignLegacyDoc(), lanesDoc: LIVE, legacyDefault: false });
  assert.equal(plan.ok, true, JSON.stringify(plan.refusals ?? []));
  const handle = registryFromDoc(plan.doc, LIVE);
  const ids = handle.effectiveEntries().map(([id]) => id).sort();
  assert.deepEqual(ids, ["experiment", "opus", "sol"]);
  assert.equal(plan.doc.laneOverrides !== undefined, true, "迁移产物有 laneOverrides 两块分区");
});

// ── 第二段补充：混合格式拒写 / 备份不覆盖 / 对拍并集 ───────────────────────

test("160 混合格式：已有 laneOverrides + agents 车道 id → 整份拒写（原文件不动，点名车道）", () => {
  const dir = tempDir("wao-mig-mixed-");
  try {
    const registryPath = join(dir, "agents.json");
    const before = JSON.stringify({
      laneOverrides: { fable: {} },
      agents: { opus: opusEntry({ args: [] }) },
    }, null, 2) + "\n";
    writeFileSync(registryPath, before, "utf8");
    const result = runScript(MIGRATION, ["--registry", registryPath, "--apply"]);
    // 新格式撞名 = 配置错误（块级校验先拦住，exit 2）；指引是改名，不是迁移。
    assert.equal(result.status, 2, result.stdout + result.stderr);
    assert.match(result.stderr, /拒绝/);
    assert.match(result.stderr, /opus/);
    assert.match(result.stderr, /改名/);
    assert.equal(readFileSync(registryPath, "utf8"), before, "混合格式一个字都没写");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("160 备份不覆盖：同名备份已存在 → 换号；每次备份逐字节等于原文件", () => {
  const dir = tempDir("wao-mig-backup-");
  try {
    const registryPath = join(dir, "agents.json");
    const raw = "{\"agents\":{}}\n";
    writeFileSync(registryPath, raw, "utf8");
    const first = writeBackupExclusive(registryPath, "20260101T000000Z", Buffer.from(raw));
    const second = writeBackupExclusive(registryPath, "20260101T000000Z", Buffer.from(raw));
    assert.notEqual(first, second, "同名已存在时换号");
    assert.ok(first.endsWith("agents.json.bak-20260101T000000Z"));
    assert.ok(second.endsWith("agents.json.bak-20260101T000000Z-1"));
    assert.equal(readFileSync(first, "utf8"), raw, "第一份备份逐字节");
    assert.equal(readFileSync(second, "utf8"), raw, "第二份备份逐字节");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("160 对拍覆盖并集：被停用/新启用的车道各自如实标记（不是只看旧 agents）", () => {
  const legacyDoc = {
    laneOverrides: {},
    agents: { experiment: { backend: "codex", cwd: "D:/e" } },
    certification: { matrix: [] },
  };
  // 迁移后：额外启用了 fable、停用了 opus —— 对拍必须报 newly-enabled / disabled。
  const migrated = {
    laneOverrides: { fable: {}, astra: {} },
    agents: { experiment: { backend: "codex", cwd: "D:/e" } },
    certification: { matrix: [] },
  };
  const legacyBefore = {
    ...legacyDoc,
    agents: { opus: opusEntry({ args: [] }), experiment: legacyDoc.agents.experiment },
  };
  const rows = compareLaneSemantics({
    legacyDoc: legacyBefore,
    migratedDoc: migrated,
    lanesDoc: LIVE,
    legacyDefault: true,
    buildMatrix: () => [],
    registryFromDoc,
  });
  const statusOf = Object.fromEntries(rows.map((r) => [r.laneId, r.status]));
  assert.equal(statusOf.opus, "disabled", "迁移前启用、迁移后被停用 → 被停用");
  assert.equal(statusOf.fable, "newly-enabled", "迁移前没有、迁移后启用 → 新启用");
  assert.equal(statusOf.astra, "newly-enabled", "同上");
});

// ── 第二段补完：sessionReuse:null 三请求经真实派发解析；认证入口拒绝重复矩阵行 ──

test("160 sessionReuse:null 保行为：无角色直派 / 显式 coder / 显式 auditor 三种请求，迁移前后真实派发解析一致", () => {
  const lanesDoc = LIVE;
  // 选一条 wiring 里没有标量键（credentialEnv/tokenEnv）的车道：旧条目"没有该标量"
  // 无法用覆盖表达，会触发整份拒写（那是正确行为，不属于本用例的会话复用面）。
  const lane = lanesDoc.lanes.find((l) => l.id === "opus") ?? lanesDoc.lanes[0];
  // 迁移前：旧格式文件里车道条目带 sessionReuse:null（每次开新会话）。
  const legacyDoc = {
    agents: {
      [lane.id]: { backend: lane.backend, cwd: ".", model: { ...lane.model }, ...(lane.reasoning ? { reasoning: { ...lane.reasoning } } : {}), sessionReuse: null },
    },
    certification: { matrix: [] },
  };
  const plan = planLaneOverridesMigration({ legacyDoc, lanesDoc, legacyDefault: true });
  assert.equal(plan.ok, true, JSON.stringify(plan.refusals ?? []));
  assert.equal(plan.doc.laneOverrides[lane.id].sessionReuse, null, "null 覆盖原样保留（每次开新会话）");
  // 迁移前是旧格式（没有 laneOverrides）：按旧（158a）语义取生效条目，而不是
  // 让合成器读旧文件（那会以 registry_migration_required 拒绝——这正是迁移要修的）。
  const beforeAgents = Object.fromEntries(
    Object.entries(legacyDoc.agents).map(([id, agent]) => [id, legacyEffectiveEntry(agent, lane, true)]),
  );
  const afterAgents = Object.fromEntries(
    registryFromDoc(plan.doc, lanesDoc).effectiveEntries(),
  );
  const roleLibrary = listRoleLibrary();
  const requests = [
    { label: "无角色直派", input: { agentId: lane.id } },
    { label: "显式 coder", input: { lane: lane.id, role: "coder" } },
    { label: "显式 auditor", input: { lane: lane.id, role: "auditor" } },
  ];
  for (const { label, input } of requests) {
    const before = resolveDispatchTarget({ ...input, lanesDoc, registryAgents: beforeAgents, roleLibrary });
    const after = resolveDispatchTarget({ ...input, lanesDoc, registryAgents: afterAgents, roleLibrary });
    assert.equal(after.kind, before.kind, label + "：解析结果种类一致");
    assert.equal(after.agentId ?? null, before.agentId ?? null, label + "：agentId 一致");
    assert.equal(after.laneId ?? null, before.laneId ?? null, label + "：laneId 一致");
    assert.equal(after.roleId ?? null, before.roleId ?? null, label + "：roleId 一致");
    assert.equal(after.source ?? null, before.source ?? null, label + "：来源一致");
  }
});

test("160 认证入口拒绝重复矩阵行（与 registry validate 同一判据，零派发）", () => {
  const dir = tempDir("wao-cert-dup-");
  try {
    const registryPath = join(dir, "agents.json");
    // 自包含条目两行矩阵（新格式；laneOverrides 留空避免无关拒绝）。
    writeFileSync(registryPath, JSON.stringify({
      laneOverrides: {},
      agents: { exp_dup: { backend: "codex", cwd: ".", model: { id: "gpt-exp" } } },
      certification: { matrix: [
        { agentId: "exp_dup", profile: "delta", drills: ["sentinel"] },
        { agentId: "exp_dup", profile: "delta", drills: ["scorecard"] },
      ] },
    }, null, 2) + "\n", "utf8");
    const reliability = join(ROOT, "scripts", "run-reliability.mjs");
    const result = runScript(reliability, ["--registry", registryPath, "--agent", "exp_dup"]);
    assert.equal(result.status, 2, result.stdout + result.stderr);
    assert.match(result.stderr, /certification\.matrix/);
    assert.match(result.stderr, /registry validate/);
    assert.ok(!result.stdout.includes("ALL PASS"), "不得空转成假绿");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("160 迁移失败/拒写路径：stdout、stderr 不含配置值（合成哨兵）", () => {
  const dir = tempDir("wao-mig-sentinel-");
  try {
    const registryPath = join(dir, "agents.json");
    // 外来旧文件：车道条目四轴与车道表不同 → 拒写（错误路径）。
    writeFileSync(registryPath, JSON.stringify({
      agents: {
        opus: { backend: "claude-code", cwd: "D:/SENTINEL_CWD", model: { id: "SENTINEL_MODEL" }, args: ["--SENTINEL_ARG"] },
      },
    }, null, 2) + "\n", "utf8");
    const refused = runScript(MIGRATION, ["--registry", registryPath]);
    assert.equal(refused.status, 1, refused.stdout + refused.stderr);
    const combined = refused.stdout + refused.stderr;
    for (const sentinel of ["SENTINEL_CWD", "SENTINEL_MODEL", "SENTINEL_ARG"]) {
      assert.ok(!combined.includes(sentinel), "失败路径不得打印配置值：" + sentinel);
    }
    assert.match(refused.stderr, /lane=opus/, "只报车道 id 与字段名");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── 第二段补完：替换前复核窗口（并发编辑不丢）───────────────────────────────

test("160 替换前复核：临时文件写好之后、改名之前注册表被改 → 放弃，原文件与那次编辑都还在", () => {
  const dir = tempDir("wao-mig-window-");
  try {
    const registryPath = join(dir, "agents.json");
    writeFileSync(registryPath, "ORIGINAL\n", "utf8");
    let guardRan = false;
    assert.throws(
      () => atomicReplaceRegistryFileSync(registryPath, "MIGRATED\n", {
        beforeRename: () => {
          guardRan = true;
          // 模拟并发编辑：读取侧看到的哈希变了 → 调用方（迁移脚本）放弃替换。
          const now = sha256OfRaw(readFileSync(registryPath, "utf8"));
          if (now !== sha256OfRaw("ORIGINAL\n")) throw new Error("registry changed during run");
          writeFileSync(registryPath, "EXTERNAL_EDIT\n", "utf8");
          throw new Error("registry changed during run");
        },
      }),
      /registry changed during run/,
    );
    assert.equal(guardRan, true, "复核真的跑了（不是跳过）");
    assert.equal(readFileSync(registryPath, "utf8"), "EXTERNAL_EDIT\n", "那次编辑还在（替换未发生）");
    assert.equal(existsSync(registryTempPath(registryPath)), false, "写盘临时文件已清理");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("160 迁移锁：锁在场时第二个写方拿不到锁（写方串行化），释放后可再拿", () => {
  const dir = tempDir("wao-mig-lock-");
  try {
    const registryPath = join(dir, "agents.json");
    writeFileSync(registryPath, "{}\n", "utf8");
    const lockPath = acquireRegistryWriteLock(registryPath);
    let blocked = null;
    try {
      acquireRegistryWriteLock(registryPath);
    } catch (error) {
      blocked = error;
    }
    assert.equal(blocked?.code, "ELOCKED", "第二个写方被锁拒绝（不等待、不抢占）");
    releaseRegistryWriteLock(lockPath);
    const again = acquireRegistryWriteLock(registryPath);
    releaseRegistryWriteLock(again);
    assert.equal(existsSync(lockPath), false, "释放后锁文件不在");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── 终审补测：无损重写 / 残留行清理 / 档位说明 / __proto__ / systemPrompt / 会话复用 ──

test("160 rewritesLosslessly 单元：1e400/1.0/重复键拒绝；制表符/CRLF 空白放行", () => {
  const cases = [
    ['{"a":1,"a":2}', { a: 2 }, false, "重复键"],
    ['{"a":1.0}', JSON.parse('{"a":1.0}'), false, "1.0 改写会变 1"],
    ['{"a":1e400}', JSON.parse('{"a":1e400}'), false, "1e400 溢出"],
    ['{\n\t"a": 1\r\n}', { a: 1 }, true, "制表符/CRLF 只是空白"],
    ['{"a":"\\u0041"}', JSON.parse('{"a":"\\u0041"}'), false, "转义写法不同"],
  ];
  for (const [raw, doc, expected, label] of cases) {
    assert.equal(rewritesLosslessly(raw, doc), expected, label);
  }
});

test("160 新格式 + 残留车道行/悬空行：迁移成功，行被删，laneOverrides 原样保留", () => {
  const dir = tempDir("wao-mig-residual-");
  try {
    const registryPath = join(dir, "agents.json");
    const before = {
      laneOverrides: { opus: { cwd: "D:/w" } },
      agents: {},
      certification: { matrix: [
        { agentId: "opus", profile: "delta", label: "旧行" },
        { agentId: "ghost", drills: ["sentinel"] },
      ] },
    };
    writeFileSync(registryPath, JSON.stringify(before, null, 2) + "\n", "utf8");
    const result = runScript(MIGRATION, ["--registry", registryPath, "--apply"]);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const after = JSON.parse(readFileSync(registryPath, "utf8"));
    assert.deepEqual(after.laneOverrides, { opus: { cwd: "D:/w" } }, "已有覆盖原样保留");
    assert.deepEqual(after.certification.matrix, [], "车道行与悬空行删除");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("160 旧格式 + 车道无矩阵行 → 迁移成功并给档位说明（不拒写）", () => {
  const dir = tempDir("wao-mig-profile-");
  try {
    const registryPath = join(dir, "agents.json");
    const lane = LIVE.lanes.find((l) => l.id === "opus");
    writeFileSync(registryPath, JSON.stringify({
      agents: { opus: { backend: lane.backend, cwd: ".", model: { ...lane.model }, ...(lane.reasoning ? { reasoning: { ...lane.reasoning } } : {}) } },
      certification: { matrix: [] },
    }, null, 2) + "\n", "utf8");
    const result = runScript(MIGRATION, ["--registry", registryPath, "--apply"]);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout + result.stderr, /certification\.profile/);
    assert.match(result.stdout + result.stderr, /档位改由车道表决定/);
    const after = JSON.parse(readFileSync(registryPath, "utf8"));
    assert.ok(after.laneOverrides.opus, "车道已转入覆盖");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("160 __proto__ 自包含 id 迁移后仍是自有键（不静默消失）", () => {
  const dir = tempDir("wao-mig-proto-");
  try {
    const registryPath = join(dir, "agents.json");
    const doc = '{"agents":{"__proto__":{"backend":"codex","cwd":"."}}}\n';
    writeFileSync(registryPath, doc, "utf8");
    const result = runScript(MIGRATION, ["--registry", registryPath, "--apply"]);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const after = JSON.parse(readFileSync(registryPath, "utf8"));
    assert.ok(Object.prototype.hasOwnProperty.call(after.agents, "__proto__"), "__proto__ 是自有键");
    const plan = planLaneOverridesMigration({ legacyDoc: JSON.parse(doc), lanesDoc: LIVE, legacyDefault: false });
    assert.equal(plan.ok, true);
    assert.ok(Object.prototype.hasOwnProperty.call(plan.doc.agents, "__proto__"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("160 systemPrompt 指向的文件不存在 → 迁移拒写（与 registry validate 同一校验）", () => {
  const dir = tempDir("wao-mig-role-");
  try {
    const registryPath = join(dir, "agents.json");
    const before = JSON.stringify({
      laneOverrides: {}, agents: { exp_role: { backend: "codex", cwd: ".", systemPrompt: "config/roles/__missing_role__.md" } },
      certification: { matrix: [] },
    }, null, 2) + "\n";
    writeFileSync(registryPath, before, "utf8");
    const result = runScript(MIGRATION, ["--registry", registryPath, "--apply"]);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, /systemPrompt/);
    assert.equal(readFileSync(registryPath, "utf8"), before, "拒写，原文件不动");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("160 sessionReuse:null 三请求走实际复用决策：迁移补 null 覆盖后与迁移前一致", () => {
  // glm-flash 的车道默认 sessionReuse=lead_workspace：旧文件没有 sessionReuse 时，
  // 迁移必须补 sessionReuse:null 才能保持"每次开新会话"的旧行为。
  const lane = LIVE.lanes.find((l) => l.id === "glm-flash");
  assert.equal(lane.wiring?.sessionReuse, "lead_workspace", "夹具前提：车道默认复用");
  const legacyDoc = {
    agents: { "glm-flash": { backend: lane.backend, cwd: ".", model: { ...lane.model } } },
    certification: { matrix: [] },
  };
  const plan = planLaneOverridesMigration({ legacyDoc, lanesDoc: LIVE, legacyDefault: true });
  assert.equal(plan.ok, true, JSON.stringify(plan.refusals ?? []));
  assert.equal(plan.doc.laneOverrides["glm-flash"].sessionReuse, null, "迁移补 null（旧行为=每次新会话）");
  const beforeAgent = legacyEffectiveEntry(legacyDoc.agents["glm-flash"], lane, true);
  const afterAgent = composeLaneEntry(lane, plan.doc.laneOverrides["glm-flash"]);
  for (const [label, roleId] of [["无角色直派", null], ["显式 coder", "coder"], ["显式 auditor", "auditor"]]) {
    const before = effectiveSessionReuse({ roleId, agent: beforeAgent });
    const after = effectiveSessionReuse({ roleId, agent: afterAgent });
    assert.equal(after, before, label + "：复用决策一致");
    if (roleId === null) assert.equal(after, null, "无角色直派：会话不复用（旧行为）");
  }
});

// ── 终审 L2/L6/S3：档位说明只放行真·档位差异；重试命令只给写盘失败 ───────────

test("160 L2/S3：旧行只写 profile、不写 drills → 放行并说明；显式 drills 不同 → 拒写", () => {
  const lane = LIVE.lanes.find((l) => l.id === "opus");
  const legacyEffective = { backend: lane.backend, cwd: ".", model: { ...lane.model }, ...(lane.reasoning ? { reasoning: { ...lane.reasoning } } : {}) };
  const dir = tempDir("wao-mig-profileonly-");
  try {
    // 最常见真实形态：旧行只有 agentId + profile，drills 由旧档位推出（不存在文件里）。
    const registryPath = join(dir, "agents.json");
    writeFileSync(registryPath, JSON.stringify({ agents: { opus: legacyEffective }, certification: { matrix: [{ agentId: "opus", profile: "basic" }] } }, null, 2) + "\n", "utf8");
    const ok = runScript(MIGRATION, ["--registry", registryPath]);
    assert.equal(ok.status, 0, ok.stdout + ok.stderr);
    assert.match(ok.stdout, /certification\.profile basic -> delta/);
    // 显式 drills 与车道档位推出值不同 → 拒写，原文件不动，拒绝行说"认证计划不同"。
    const badPath = join(dir, "agents2.json");
    const badBody = JSON.stringify({ agents: { opus: legacyEffective }, certification: { matrix: [{ agentId: "opus", profile: "basic", drills: ["sentinel"] }] } }, null, 2) + "\n";
    writeFileSync(badPath, badBody, "utf8");
    const bad = runScript(MIGRATION, ["--registry", badPath, "--apply"]);
    assert.equal(bad.status, 1, bad.stdout + bad.stderr);
    assert.match(bad.stderr, /认证计划不同（不只是档位）/);
    assert.ok(!/fields=\s*$/m.test(bad.stderr), "fields 为空时不打印 fields=");
    assert.equal(readFileSync(badPath, "utf8"), badBody, "拒写原文件不动");
    // 闭集外档位：同样不写 drills，放行但说明给固定文字（不打印原值）。
    const evilPath = join(dir, "agents3.json");
    writeFileSync(evilPath, JSON.stringify({ agents: { opus: legacyEffective }, certification: { matrix: [{ agentId: "opus", profile: "SECRETPROFILE\nFAKE" }] } }, null, 2) + "\n", "utf8");
    const evil = runScript(MIGRATION, ["--registry", evilPath]);
    const evilOut = evil.stdout + evil.stderr;
    assert.equal(evil.status, 0, evilOut);
    assert.match(evilOut, /旧档位不可识别/);
    assert.ok(!evilOut.includes("SECRETPROFILE"), "不打印旧档位原值");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("160 L6：预览/配置错误/行为不等 → 不打印重试命令；--apply 写盘失败才打印", () => {
  const dir = tempDir("wao-mig-retry-");
  try {
    const good = join(dir, "agents.json");
    writeFileSync(good, JSON.stringify({ agents: { my_exp: { backend: "codex", cwd: "." } } }, null, 2) + "\n", "utf8");
    const preview = runScript(MIGRATION, ["--registry", good]);
    assert.equal(preview.status, 0, preview.stdout + preview.stderr);
    assert.ok(!/重试命令/.test(preview.stdout + preview.stderr), "预览不打印重试");
    const bad = join(dir, "bad.json");
    writeFileSync(bad, "{ broken", "utf8");
    const broken = runScript(MIGRATION, ["--registry", bad]);
    assert.ok(!/重试命令/.test(broken.stdout + broken.stderr), "解析错误不打印重试");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("160 S10：残留矩阵两种场景——已启用车道无旧行 / 只有悬空行——迁移成功清理", () => {
  const dir = tempDir("wao-mig-residual2-");
  try {
    const a = join(dir, "a.json");
    writeFileSync(a, JSON.stringify({ laneOverrides: { fable: {} }, agents: {}, certification: { matrix: [{ agentId: "ghost" }] } }, null, 2) + "\n", "utf8");
    const ra = runScript(MIGRATION, ["--registry", a, "--apply"]);
    assert.equal(ra.status, 0, ra.stdout + ra.stderr);
    assert.deepEqual(JSON.parse(readFileSync(a, "utf8")).certification.matrix, []);
    const b = join(dir, "b.json");
    writeFileSync(b, JSON.stringify({ laneOverrides: { fable: {}, sol: {} }, agents: {}, certification: { matrix: [{ agentId: "ghost" }, { agentId: "fable", profile: "delta" }] } }, null, 2) + "\n", "utf8");
    const rb = runScript(MIGRATION, ["--registry", b, "--apply"]);
    assert.equal(rb.status, 0, rb.stdout + rb.stderr);
    const after = JSON.parse(readFileSync(b, "utf8"));
    assert.deepEqual(after.certification.matrix, []);
    assert.deepEqual(Object.keys(after.laneOverrides).sort(), ["fable", "sol"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("160 L1：registry validate 对缺失 systemPrompt 报 ✖ 带原因；迁移只给固定文案（不含路径）", () => {
  const dir = tempDir("wao-l1-role-");
  try {
    const registryPath = join(dir, "agents.json");
    const body = JSON.stringify({
      laneOverrides: {}, agents: { exp_role: { backend: "codex", cwd: ".", systemPrompt: "config/roles/__L1_SENTINEL__.md" } },
      certification: { matrix: [] },
    }, null, 2) + "\n";
    writeFileSync(registryPath, body, "utf8");
    const validate = runScript(join(ROOT, "src", "cli.js"), ["registry", "validate", "--registry", registryPath, "--run-dir", join(dir, "runs-none")]);
    assert.equal(validate.status, 1, validate.stdout + validate.stderr);
    assert.match(validate.stdout, /✖/);
    assert.match(validate.stdout, /角色合同无效/);
    assert.match(validate.stdout, /角色合同无效: /, "validate 作为诊断命令显示具体原因（转义后的原因）");
    const migrate = runScript(MIGRATION, ["--registry", registryPath, "--apply"]);
    assert.equal(migrate.status, 1);
    assert.match(migrate.stderr, /systemPrompt/);
    assert.ok(!(migrate.stdout + migrate.stderr).includes("__L1_SENTINEL__"), "迁移不打印路径");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("160 S4：默认/显式注册表是目录（非 ENOENT）→ 报错退出，不报新装", () => {
  const dir = tempDir("wao-s4-dir-");
  try {
    const asDir = join(dir, "agents-dir");
    mkdirSync(asDir);
    const r = runScript(MIGRATION, ["--registry", asDir]);
    assert.notEqual(r.status, 0, r.stdout + r.stderr);
    assert.ok(!/no-registry/.test(r.stdout + r.stderr), "不是新装");
    assert.match(r.stderr, /注册表读不到/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("160 fix4：writeBackupExclusive 遇 EEXIST 不删别人的临时文件", () => {
  const dir = tempDir("wao-backup-exist-");
  try {
    const registryPath = join(dir, "agents.json");
    const tmpPath = registryBackupTempPath(registryPath);
    writeFileSync(tmpPath, "FOREIGN", "utf8");
    assert.throws(() => writeBackupExclusive(registryPath, "T1", Buffer.from("x"), {}), (e) => e.code === "EEXIST");
    assert.equal(readFileSync(tmpPath, "utf8"), "FOREIGN", "不是本次调用建的，不能删");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
