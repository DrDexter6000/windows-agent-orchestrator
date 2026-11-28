// scripts/migration/registry-lane-overrides.mjs
//
// 一次性迁移——旧格式私有注册表 → 新格式两块（laneOverrides + agents）。
//
// 运行方式（缺省迁本安装默认注册表）：
//   node scripts/wao-node.cjs scripts/migration/registry-lane-overrides.mjs [--registry FILE] [--apply]
//
// 语义与改写规则见同目录 lib/laneOverridesMigration.mjs 的头注释（纯函数内核）。
// 本文件只做 I/O 与写盘护栏：
//   1. 写方串行化：同目录独占锁（src/registryFileWrite.js）——onboarding 与安装
//      脚本调用的迁移共用同一把锁与同一套写盘实现。锁已存在就退出并说明，不等待、
//      不抢占。
//   2. 逐字节备份：先写同目录临时名，完整后用**独占复制**落到正式备份名（绝不
//      覆盖已有备份，同名换号，重试有上限）；备份失败原文件不动。
//   3. 旁路文件（锁、写盘临时名、备份名）在仓库工作树内时必须被 .gitignore 覆盖
//      （git check-ignore；git 调用失败按"不能确认"拒绝，绝不当成仓库外）。
//   4. 替换前复核：写盘临时文件写完之后、改名之前，再读注册表与车道表两份文件，
//      SHA-256 任一与开始时不同就放弃（车道表的起始哈希与解析用同一份字节）。
//   5. 原子替换（临时文件 + 改名）；整份重写会改变未涉及值写法时拒绝
//      （rewritesLosslessly 预检）。
//   6. 改后校验与 `registry validate` 同一套（块级 + 逐条硬校验 + 角色合同文件）。
//   7. 幂等：已经迁完就什么都不做；纯自包含旧文件迁成新形状也算有变化。
//
// 输出只给安全内容：文件路径（注册表/备份/锁，告诉用户东西在哪）、车道 id、
// 键名、条目数、SHA-256——绝不打印任何配置值；来自用户文件的 id/键名转义控制字符；
// 校验失败只输出条目 id、字段名与固定原因，不拼接下层异常原文。
import { readFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  pairedDefaultRegistryPath,
  registryFromDoc,
  validateRegistryBlocks,
  validateEffectiveEntryIssues,
} from "../../src/registry.js";
import { lanesDocFromRaw } from "../../src/dispatchResolution.js";
import { safeJsonParse, escapeControlChars } from "../../src/safeText.js";
import { validateEntryWithRole } from "../../src/application/registryEntryValidate.js";
import { buildCertificationMatrix } from "../reliability/matrix.mjs";
import {
  rewritesLosslessly,
  sha256OfRaw,
  acquireRegistryWriteLock,
  releaseRegistryWriteLock,
  writeBackupExclusive,
  atomicReplaceRegistryFileSync,
  sidecarIgnoreVerdicts,
  registryWriteLockPath,
} from "../../src/registryFileWrite.js";
import {
  compareLaneSemantics,
  migrationStatus,
  planLaneOverridesMigration,
  plannedPlanWithLaneProfile,
  unchangedGuard,
} from "./lib/laneOverridesMigration.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

const USAGE = `用法: node scripts/wao-node.cjs scripts/migration/registry-lane-overrides.mjs [--registry FILE] [--apply]
  --registry FILE  要迁移的注册表（缺省=本安装默认注册表 ${pairedDefaultRegistryPath(ROOT)}）
  --apply          真正写盘（缺省只预览；预览零写入、零备份）
  --help           显示本帮助`;

// 中止 = 抛（不是 process.exit）——锁的 finally 必须能跑到；main 统一打印并给退出码。
class MigrationAbort extends Error {
  constructor(message, code = 2, retryable = false) {
    super(message);
    this.code = code;
    // 只有 --apply 的锁/备份/写盘失败才值得"照抄重试"；预览、注册表本身有错、
    // 行为不等再跑也没用。
    this.retryable = retryable;
  }
}
function fail(message) {
  throw new MigrationAbort(message, 2);
}

function isPlainObjectDocument(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function stampOf(date) {
  return date.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
}

const safeId = (id) => escapeControlChars(String(id ?? "(文件级)"));

/** 参数解析：`--registry` 后面缺值就报错退出，不落到默认文件。 */
function parseArgs(argv) {
  const out = { apply: false, registry: undefined, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      out.help = true;
    } else if (arg === "--apply") {
      out.apply = true;
    } else if (arg === "--registry") {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) {
        fail("--registry 后面缺文件路径（不落到默认注册表）");
      }
      out.registry = value;
      i += 1;
    } else {
      fail(`未知参数 "${escapeControlChars(arg)}"`);
    }
  }
  return out;
}

/** registry validate 同口径的硬校验；失败只给条目 id、字段名与固定原因（不带值）。 */
function entryValidationProblems(doc, lanesDoc, options = {}) {
  const problems = [];
  const blockCheck = validateRegistryBlocks(doc, lanesDoc, { registryPath: options.registryPath });
  if (blockCheck.issues.length > 0) {
    problems.push({ kind: "block", messages: blockCheck.issues });
  }
  let handle;
  try {
    handle = registryFromDoc(doc, lanesDoc);
  } catch (error) {
    problems.push({ kind: "compose", messages: [error.message] });
    return problems;
  }
  for (const [id, entry] of handle.effectiveEntries()) {
    const issues = validateEntryWithRole(id, entry).issues;
    if (issues.length === 0) continue;
    const fields = new Set();
    for (const issue of issues) {
      if (/^missing backend/.test(issue)) fields.add("backend");
      else if (/^missing cwd/.test(issue)) fields.add("cwd");
      else if (/^args /.test(issue)) fields.add("args");
      else if (/^prependArgs /.test(issue)) fields.add("prependArgs");
      else if (/^env\b/.test(issue)) fields.add("env");
      else if (/^scorecard\b/.test(issue)) fields.add("scorecard");
      else if (/角色合同/.test(issue)) fields.add("systemPrompt");
      else fields.add("entry");
    }
    problems.push({ kind: "entry", id, fields: [...fields].sort() });
  }
  return problems;
}

function reportValidationProblems(problems) {
  const lines = ["拒绝：改后过不了与 registry validate 同一套校验（一个字都没写）："];
  for (const problem of problems) {
    if (problem.kind === "entry") {
      lines.push(`  - entry=${safeId(problem.id)} fields=${problem.fields.join(",")} reason=未通过 registry validate 同口径校验`);
    } else {
      // 块级/合成错误文案是本仓库发出的固定文案（不含用户值）；仍按行转义。
      for (const message of problem.messages) lines.push(`  - ${escapeControlChars(message)}`);
    }
  }
  return lines.join("\n");
}

function resolveCompare(a, b) {
  const ra = resolve(String(a));
  const rb = resolve(String(b));
  return process.platform === "win32" ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(USAGE);
    return;
  }
  const defaultRegistry = pairedDefaultRegistryPath(ROOT);
  const registryPath = args.registry === undefined
    ? defaultRegistry
    : resolve(isAbsolute(args.registry) ? args.registry : join(process.cwd(), args.registry));
  const lanesPath = join(ROOT, "config", "lanes.json");

  let lockPath = null;
  let backupPathForReport = null;
  let exitCode = 0;
  try {
    // git check-ignore 放在拿锁之前（检查实际会用到的三个名字）。
    const earlyStamp = stampOf(new Date());
    if (args.apply) {
      const earlySidecars = sidecarIgnoreVerdicts(registryPath, earlyStamp);
      if (!earlySidecars.ok) {
        throw new MigrationAbort(
          "[migrate] 拒绝运行：注册表的旁路文件在工作树内不被 .gitignore 覆盖——"
          + earlySidecars.verdicts.map((v) => `${v.name}(${v.verdict})`).join(" ")
          + "；把这些名字加进 .gitignore 或换到仓库外再重跑（什么都不写）",
          2,
        );
      }
    }
    // 写方串行化：--apply 从读取到替换全程持同目录独占锁。
    if (args.apply) {
      try {
        lockPath = acquireRegistryWriteLock(registryPath);
      } catch (error) {
        if (error?.code === "ELOCKED") {
          throw new MigrationAbort(
            `另一个迁移写方正在运行（锁文件：${registryWriteLockPath(registryPath)}）——不等待、不抢占；确认没有别的写方后手工删掉锁文件再重跑`,
            2,
            true,
          );
        }
        throw error;
      }
    }

    // --- 读 + 起始 SHA-256（车道表用同一份字节解析，不再另读一遍）---
    let registryRaw;
    try {
      registryRaw = readFileSync(registryPath);
    } catch (error) {
      // 只有"默认注册表不存在"（ENOENT）才是新装；目录、权限不足、I/O 故障一律报错。
      if (error?.code === "ENOENT" && resolveCompare(registryPath, defaultRegistry)) {
        console.log(JSON.stringify({ verdict: "no-registry", registry: registryPath }, null, 2));
        return;
      }
      fail(`注册表读不到（${registryPath}，${error?.code ?? "unknown"}）——什么都不写`);
    }
    const registryText = registryRaw.toString("utf8");
    const registryShaStart = sha256OfRaw(registryText);
    let lanesRaw;
    try {
      lanesRaw = readFileSync(lanesPath);
    } catch {
      fail(`车道表读不到（${lanesPath}）——什么都不写`);
    }
    const lanesText = lanesRaw.toString("utf8");
    const lanesDoc = lanesDocFromRaw(lanesText, { path: lanesPath });
    if (lanesDoc.ok !== true || lanesDoc.sha256 === null) {
      fail(`车道表 config/lanes.json 不可用（结构校验未过或文件缺失）——先修表再迁移（什么都不写）`);
    }
    const lanesShaStart = lanesDoc.sha256;

    let legacyDoc;
    try {
      legacyDoc = safeJsonParse(registryText, "registry 文件");
    } catch (error) {
      fail(`${error.message}——先修语法再迁移（什么都不写）`);
    }

    const legacyDefault = resolveCompare(registryPath, defaultRegistry);
    if (!isPlainObjectDocument(legacyDoc)) {
      fail("注册表顶层必须是对象（{laneOverrides, agents, …}）——先修文件再迁移（什么都不写）");
    }

    // 判"已迁完"之前先过块级校验（{laneOverrides:{opus:null}} 这类
    // 文件必须报错并指向 registry validate，不能报已迁完）。
    {
      // 旧格式文件里"车道键在 agents / 车道矩阵行"正是迁移要处理的内容——只有
      // 新格式文件（已有 laneOverrides）才把块级校验当**先决条件**（F4：
      // {laneOverrides:{opus:null}} 必须报错而不是报已迁完）。
      const hasOverridesBlock = Object.prototype.hasOwnProperty.call(legacyDoc, "laneOverrides");
      const blockIssues = validateRegistryBlocks(legacyDoc, lanesDoc, { registryPath });
      // 矩阵里的车道行/悬空行/旧 label 都是迁移要处理的内容（两种格式都允许）；
      // registry_migration_required 在旧格式里也是迁移的对象。覆盖值形状
      // （{laneOverrides:{opus:null}}）与其它块级错误必须先修。
      const relevant = blockIssues.issues.filter(
        (issue) => !/certification\.matrix 行/.test(issue)
          && (hasOverridesBlock ? true : !/registry_migration_required/.test(issue)),
      );
      if (relevant.length > 0) {
        const lines = ["拒绝：注册表本身有配置错误（先修，别跑迁移）："];
        for (const issue of relevant.slice(0, 5)) lines.push("  - " + escapeControlChars(issue));
        lines.push("  先跑 npm run cli -- registry validate 定位并修复。");
        throw new MigrationAbort(lines.join("\n"), 2);
      }
    }

    // 已迁完：形状 + 待处理内容都要满足，才算什么都不用做。判成功之前还要跑
    // 与 registry validate 同一套的条目校验（含 systemPrompt 角色合同文件）——
    // "已迁完"不能带着坏条目报成功。
    const status = migrationStatus(legacyDoc, lanesDoc);
    if (status.migrated) {
      {
        const problems = entryValidationProblems(legacyDoc, lanesDoc, { registryPath });
        if (problems.length > 0) {
          throw new MigrationAbort(reportValidationProblems(problems), 1);
        }
      }
      console.log(JSON.stringify({
        verdict: "already-migrated",
        registry: registryPath,
        sha256: registryShaStart,
        lanes: 0,
        lanesInAgents: 0,
        laneRowsInMatrix: 0,
      }, null, 2));
      return;
    }

    const plan = planLaneOverridesMigration({ legacyDoc, lanesDoc, legacyDefault });
    if (!plan.ok) {
      const lines = ["拒绝：以下项无法在保持行为不变的前提下迁移（一个字都没写）："];
      for (const refusal of plan.refusals) {
        lines.push(`  - lane=${safeId(refusal.laneId)} field=${escapeControlChars(refusal.field)}：${refusal.reason}`);
      }
      throw new MigrationAbort(lines.join("\n"), 1);
    }
    if (!plan.changed) {
      // 形状已满足但仍有待处理内容（例如只有 label 可清）——规划器已清；若确实没
      // 变化，按无操作处理（幂等）。
      console.log(JSON.stringify({
        verdict: "already-migrated",
        registry: registryPath,
        sha256: registryShaStart,
        lanes: 0,
        lanesInAgents: 0,
        laneRowsInMatrix: 0,
      }, null, 2));
      return;
    }

    // 整份重写预检：未涉及值的写法不能被改变（数字/转义/重复键）。
    if (!rewritesLosslessly(registryText, legacyDoc)) {
      fail("注册表里有整份重写会改变写法的值（如数字写成 1.0、1e400 或超出安全整数，重复的键，字符串里的转义写法）——迁移只能整份重写，拒绝改写；请手工修改（什么都不写）");
    }

    // 自检（行为等价）：覆盖迁移前后车道的并集——新启用/被停用/接线不同/计划不同
    // 都算不等，整份拒写（只报车道 id 与字段名）。
    const comparisons = compareLaneSemantics({
      legacyDoc,
      migratedDoc: plan.doc,
      lanesDoc,
      legacyDefault,
      buildMatrix: (input) => buildCertificationMatrix({ registry: input, warn: () => {} }),
      registryFromDoc,
    });
    const unequal = comparisons.filter((row) => row.status !== "same");
    // 只是认证档位改由车道表决定（旧行档位不同、或旧文件没有该车道的矩阵行）：
    // 不拒写，输出一行说明。
    const profileNotes = [];
    const hardUnequal = [];
    const canonical = (value) => JSON.stringify(value);
    const migratedHandle = registryFromDoc(plan.doc, lanesDoc);
    const migratedEntries = Object.fromEntries(migratedHandle.effectiveEntries());
    for (const row of unequal) {
      const lane = lanesDoc.lanes.find((l) => l && l.id === row.laneId);
      const beforePlan = Array.isArray(row.planBefore) ? row.planBefore : [];
      const afterPlan = Array.isArray(row.planAfter) ? row.planAfter : [];
      // 旧文件没有这条车道的行：维持现有处理（新计划恰一条 case 视为只差档位）。
      const missingRowOnly = beforePlan.length === 0 && afterPlan.length === 1;
      let profileOnly = false;
      if (row.status === "different" && row.fields.length === 0) {
        if (missingRowOnly) {
          profileOnly = true;
        } else if (lane) {
          const trial = plannedPlanWithLaneProfile({
            legacyDoc,
            lane,
            laneId: row.laneId,
            effectiveEntry: migratedEntries[row.laneId],
            buildMatrix: (input) => buildCertificationMatrix({ registry: input, warn: () => {} }),
          });
          profileOnly = canonical(trial.map(canonical).sort()) === canonical(afterPlan.map(canonical).sort());
        }
      }
      if (profileOnly) {
        const oldProfile = (() => {
          const rows = Array.isArray(legacyDoc?.certification?.matrix) ? legacyDoc.certification.matrix : [];
          const found = [...rows].reverse().find((r) => r && r.agentId === row.laneId);
          return typeof found?.profile === "string" ? found.profile : null;
        })();
        const newProfile = typeof lane?.certification?.profile === "string" ? lane.certification.profile : "basic";
        const knownProfiles = ["basic", "delta", "strict", "certification"];
        const oldLabel = oldProfile === null
          ? "旧文件无矩阵行"
          : (knownProfiles.includes(oldProfile) ? oldProfile : "旧档位不可识别");
        const newLabel = knownProfiles.includes(newProfile) ? newProfile : "车道档位";
        profileNotes.push(`lane=${safeId(row.laneId)} certification.profile ${oldLabel} -> ${newLabel}（档位改由车道表决定，不拒写）`);
        continue;
      }
      hardUnequal.push(row);
    }
    if (hardUnequal.length > 0) {
      const lines = ["拒绝：迁移前后行为不等（一个字都没写）："];
      for (const row of hardUnequal) {
        let detail;
        if (row.status !== "different") detail = row.status;
        else if (row.fields.length === 0) detail = "认证计划不同（不只是档位）";
        else detail = `fields=${row.fields.join(",")}`;
        lines.push(`  - lane=${safeId(row.laneId)} ${detail}`);
      }
      throw new MigrationAbort(lines.join("\n"), 1);
    }

    // 改后校验：与 registry validate 同一套（块级 + 逐条硬校验）。
    const problems = entryValidationProblems(plan.doc, lanesDoc, { registryPath });
    if (problems.length > 0) {
      throw new MigrationAbort(reportValidationProblems(problems), 1);
    }

    const summary = {
      verdict: args.apply ? "migrated" : "dry-run",
      registry: registryPath,
      legacySemantics: legacyDefault ? "default-158a" : "foreign-self-contained",
      lanes: plan.lanes.length,
      laneIds: plan.lanes.map(safeId),
      preservedLaneOverrides: plan.preservedOverrides.map(safeId),
      agents: plan.agentCount,
      removedLaneRows: plan.removedLaneRows.length,
      removedDanglingRows: plan.removedDanglingRows.length,
      laneRowAgentIds: plan.removedLaneRows.map(safeId),
      danglingRowAgentIds: plan.removedDanglingRows.map(safeId),
      laneOverrideKeys: Object.fromEntries(
        Object.entries(plan.doc.laneOverrides).map(([id, value]) => [safeId(id), Object.keys(value).sort()]),
      ),
      certificationProfileNotes: profileNotes,
      sha256: registryShaStart,
      lanesSha256: lanesShaStart,
    };
    if (!args.apply) {
      console.log(JSON.stringify(summary, null, 2));
      console.log("[migrate] 预览（零写入）。确认后加 --apply 写盘。");
      return;
    }

    // --- 写盘护栏 ---
    const stamp = stampOf(new Date());
    // 三个旁路名（锁、写盘临时名、备份候选）在仓库工作树内都必须被 .gitignore 覆盖。
    const sidecars = sidecarIgnoreVerdicts(registryPath, stamp);
    if (!sidecars.ok) {
      throw new MigrationAbort(
        "[migrate] 拒绝运行：注册表的旁路文件在工作树内不被 .gitignore 覆盖——"
        + sidecars.verdicts.map((v) => `${v.name}(${v.verdict})`).join(" ")
        + "；把这些名字加进 .gitignore 或换到仓库外再重跑（什么都不写）",
        2,
      );
    }

    // 备份：先写临时名、完整后独占复制到正式名（同名换号，绝不覆盖）。
    let backupPath;
    try {
      backupPath = writeBackupExclusive(registryPath, stamp, registryRaw, {
        onCandidate: (candidate, index) => {
          // 实际选中的备份名也要过 git check-ignore（换号后名字不同）。
          const check = sidecarIgnoreVerdicts(registryPath, stamp, index);
          const name = candidate.split(/[\\/]/).pop();
          const verdict = check.verdicts.find((v) => v.name === name);
          if (verdict && verdict.verdict !== "ignored") {
            throw new MigrationAbort(
              `[migrate] 拒绝运行：备份名 ${name} 不被 .gitignore 覆盖（git check-ignore 判定：${verdict.verdict}）——什么都不写`,
              2,
            );
          }
        },
      });
    } catch (error) {
      if (error instanceof MigrationAbort) throw error;
      fail(`备份写入失败（${error?.code ?? "unknown"}）——原文件未动，什么都不写`);
    }

    backupPathForReport = backupPath;
    const nextContent = `${JSON.stringify(plan.doc, null, 2)}\n`;
    try {
      atomicReplaceRegistryFileSync(registryPath, nextContent, {
        beforeRename: () => {
          // 贴着替换做最后一次复核：两份文件的 SHA-256 任一变化就放弃。
          let registryNow;
          let lanesNow;
          try {
            registryNow = sha256OfRaw(readFileSync(registryPath).toString("utf8"));
            lanesNow = sha256OfRaw(readFileSync(lanesPath).toString("utf8"));
          } catch {
            throw new MigrationAbort("[migrate] 替换前复核读取失败——放弃（原文件未动）", 2);
          }
          const changed = unchangedGuard({
            registryStart: registryShaStart,
            registryNow,
            lanesStart: lanesShaStart,
            lanesNow,
          });
          if (changed === "registry-changed") {
            throw new MigrationAbort("[migrate] 注册表在本次运行期间被改过（SHA-256 变化）——放弃覆盖（原文件未动，写入前复核）；重跑迁移", 2);
          }
          if (changed === "lanes-changed") {
            throw new MigrationAbort("[migrate] 车道表在本次运行期间被改过（SHA-256 变化）——放弃覆盖（原文件未动）；重跑迁移", 2);
          }
        },
      });
    } catch (error) {
      if (error instanceof MigrationAbort) throw error;
      fail(`原子替换失败（${error?.code ?? "unknown"}）——原文件保留，备份在 ${backupPath}`);
    }

    summary.backup = backupPath;
    summary.newSha256 = sha256OfRaw(nextContent);
    console.log(JSON.stringify(summary, null, 2));
    console.log("[migrate] 已写盘。下一步：npm run cli -- registry validate 复核。");
  } catch (error) {
    if (error instanceof MigrationAbort) {
      console.error(`[migrate] ${error.message}`);
      if (typeof backupPathForReport === "string") {
        console.error(`[migrate] 已生成的备份：${backupPathForReport}`);
      }
      if (error.retryable === true) {
        console.error(`[migrate] 重试命令：node scripts/wao-node.cjs scripts/migration/registry-lane-overrides.mjs --apply`);
      }
      exitCode = error.code;
    } else {
      throw error;
    }
  } finally {
    releaseRegistryWriteLock(lockPath);
  }
  if (exitCode !== 0) process.exitCode = exitCode;
}

main();
