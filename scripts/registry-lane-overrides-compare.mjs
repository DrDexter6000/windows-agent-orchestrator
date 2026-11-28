// scripts/registry-lane-overrides-compare.mjs
//
// 迁移对拍（只读，零写入）。对同一份旧格式注册表，比较"迁移前语义的
// 生效条目"与"迁移后新语义的生效条目"，逐车道打印"相同 / 不同"——**不打印任何值**，
// 不同只列字段名。认证计划一并比较（case 数、profile、规范化 drills、
// requiredCategories、optional、expectComplete、expectText）。
//
// 用法（只读）：
//   node scripts/wao-node.cjs scripts/registry-lane-overrides-compare.mjs --legacy FILE [--migrated FILE]
//     --legacy FILE    旧格式注册表（缺省=本安装默认注册表）
//     --migrated FILE  已迁移后的新格式注册表；缺省时按迁移内核在内存里推演
//     --help
//
// 退出码：全部相同 → 0；有任何不同 → 1；读/解析/推演失败 → 2。
// 旧语义按文件区分：legacy 是本安装默认注册表 → 第 158a 语义（车道四轴盖在条目上）；
// 其余文件 → 条目自带的四轴生效（外来自包含）。
import { readFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { pairedDefaultRegistryPath, registryFromDoc } from "../src/registry.js";
import { loadLanesConfig } from "../src/dispatchResolution.js";
import { safeJsonParse, escapeControlChars } from "../src/safeText.js";
import { buildCertificationMatrix } from "./reliability/matrix.mjs";
import {
  compareLaneSemantics,
  planLaneOverridesMigration,
} from "./migration/lib/laneOverridesMigration.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const USAGE = `用法: node scripts/wao-node.cjs scripts/registry-lane-overrides-compare.mjs --legacy FILE [--migrated FILE]
  --legacy FILE    旧格式注册表（缺省=本安装默认注册表）
  --migrated FILE  已迁移的新格式注册表（缺省=按迁移内核在内存里推演）
  --help           显示本帮助`;

function argValue(flag) {
  const i = process.argv.indexOf(flag);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function fail(message) {
  console.error(`[compare] ${message}`);
  process.exit(2);
}

function readDoc(path, label) {
  let raw;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    fail(`${label}读不到（${path}）`);
  }
  try {
    return safeJsonParse(raw, label);
  } catch (error) {
    fail(`${label}解析失败：${error.message}`);
  }
  return null;
}

function resolveCompare(a, b) {
  const ra = resolve(String(a));
  const rb = resolve(String(b));
  return process.platform === "win32" ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}

function main() {
  if (process.argv.includes("--help") || process.argv.includes("-h")) {
    console.log(USAGE);
    return;
  }
  const defaultRegistry = pairedDefaultRegistryPath(ROOT);
  const legacyArg = argValue("--legacy");
  const migratedArg = argValue("--migrated");
  const legacyPath = legacyArg === undefined
    ? defaultRegistry
    : resolve(isAbsolute(legacyArg) ? legacyArg : join(process.cwd(), legacyArg));
  const legacyDefault = resolveCompare(legacyPath, defaultRegistry);

  let lanesDoc;
  try {
    lanesDoc = loadLanesConfig();
  } catch (error) {
    fail(`车道表读取失败：${error.message}`);
  }
  if (lanesDoc.ok !== true || lanesDoc.sha256 === null) {
    fail("车道表 config/lanes.json 不可用（结构校验未过或文件缺失）");
  }

  const legacyDoc = readDoc(legacyPath, "legacy 注册表");
  let migratedDoc;
  let migratedHint = "in-memory";
  if (migratedArg !== undefined) {
    const migratedPath = resolve(isAbsolute(migratedArg) ? migratedArg : join(process.cwd(), migratedArg));
    migratedDoc = readDoc(migratedPath, "migrated 注册表");
    migratedHint = migratedPath;
  } else {
    // 在内存里推演迁移（与迁移脚本同一内核；零写入）。
    const plan = planLaneOverridesMigration({ legacyDoc, lanesDoc, legacyDefault });
    if (!plan.ok) {
      console.error("[compare] 推演迁移被拒（无法在保持行为不变的前提下迁移）：");
      for (const r of plan.refusals) {
        console.error(`  - lane=${escapeControlChars(String(r.laneId ?? "(文件级)"))} field=${escapeControlChars(String(r.field))}：${r.reason}`);
      }
      process.exit(1);
    }
    migratedDoc = plan.doc;
  }

  const results = compareLaneSemantics({
    legacyDoc,
    migratedDoc,
    lanesDoc,
    legacyDefault,
    // buildCertificationMatrix 接受 {agents, certification} 文档或 readRegistry 句柄。
    buildMatrix: (input) => buildCertificationMatrix({
      registry: input,
      // 迁移/对拍的合同：只报 id/键名，绝不打印两边的值。
      warn: () => {},
    }),
    registryFromDoc: (doc, lanes) => registryFromDoc(doc, lanes),
  });

  console.log(`[compare] legacy=${legacyPath}`);
  console.log(`[compare] legacy semantics=${legacyDefault ? "default-158a" : "foreign-self-contained"}`);
  console.log(`[compare] migrated=${migratedHint}`);
  if (results.length === 0) {
    console.log("[compare] 没有车道条目可比（前后都没有启用的车道）");
  }
  let allSame = true;
  for (const row of results) {
    if (row.status !== "same") allSame = false;
    const label = {
      same: "相同",
      different: "不同",
      "newly-enabled": "新启用",
      disabled: "被停用",
    }[row.status] ?? row.status;
    let detail = "";
    if (row.status === "different") {
      detail = row.fields.length > 0 ? ` 生效接线不同：${row.fields.map((f) => escapeControlChars(String(f))).join(", ")}` : " 认证计划不同";
    }
    console.log(`  lane ${escapeControlChars(String(row.laneId))}: ${label}${detail}`);
  }
  console.log(allSame
    ? "[compare] 结论：全部相同"
    : "[compare] 结论：存在不同——迁移会改变行为，不应写盘");
  process.exit(allSame ? 0 : 1);
}

main();
