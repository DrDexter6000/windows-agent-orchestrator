#!/usr/bin/env node
// scripts/gen-readme-lanes-cli.mjs
//
// 薄入口：重写 README.md / README.zh-CN.md 里 `<!-- lanes:start -->` … `<!-- lanes:end -->`
// 之间的预置车道一览。渲染逻辑在纯库 scripts/gen-readme-lanes.mjs。
// 版本列取本机 harness-inventory 的本地版本（版本是维护者本机事实，发版前在本机运行）；
// 车道、型号来自 config/lanes.json，核对由 docs-consistency 守卫承担。
//
// Usage: npm run gen:readme-lanes   （不接受参数）

import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { collectLocalVersions, generateReadmeLanes } from "./gen-readme-lanes.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

if (process.argv.length > 2) {
  console.error(`[gen-readme-lanes] unexpected arguments (${process.argv.slice(2).join(" ")}) — usage: npm run gen:readme-lanes`);
  process.exit(1);
}

try {
  const rows = await collectLocalVersions({ root: ROOT });
  const { changed, versions } = generateReadmeLanes({ root: ROOT, rows });
  const missing = [...versions].filter(([, version]) => version === null).map(([id]) => id);
  console.log(`[gen-readme-lanes] ${changed.length === 0 ? "already up to date" : `wrote ${changed.join(", ")}`}`);
  if (missing.length > 0) console.log(`[gen-readme-lanes] no local version for: ${missing.join(", ")} (written as —)`);
} catch (error) {
  console.error(`[gen-readme-lanes] ${error.message}`);
  process.exit(1);
}
