#!/usr/bin/env node
// scripts/platform-pending.mjs — maintain test/platform-pending.json.
//
//   generate --platform linux|darwin --report <test-results.json> [--out <list>]
//   check --base <old list>      exits 1 if the current list gained any entry
//
// All decisions live in scripts/platformPending.mjs.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import {
  PLATFORM_PENDING_NAME,
  comparePlatformPending,
  describeEntry,
  regeneratePlatformPending,
  validatePlatformPending,
} from "./platformPending.mjs";

const USAGE = `usage: npm run platform-pending -- generate --platform linux|darwin --report <test-results.json> [--out <list>]
       npm run platform-pending -- check --base <old list>`;

const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));

function assertValid(list, manifestFiles, label) {
  const { ok, errors } = validatePlatformPending(list, manifestFiles);
  if (!ok) throw new Error(`${label}: ${errors.join("; ")}`);
  return list;
}

/** Returns the exit code: 0 ok, 1 the list gained entries, 2 bad usage or input. */
export function runPlatformPendingCli(argv, {
  testDir = join(dirname(fileURLToPath(import.meta.url)), "..", "test"),
  log = (line) => console.log(line),
  error = (line) => console.error(line),
} = {}) {
  try {
    const { values, positionals } = parseArgs({
      args: argv,
      allowPositionals: true,
      options: { platform: { type: "string" }, report: { type: "string" }, out: { type: "string" }, base: { type: "string" } },
    });
    const [command] = positionals;
    const manifestFiles = new Set(Object.values(readJson(join(testDir, "manifest.json")).groups).flat());
    const listPath = join(testDir, PLATFORM_PENDING_NAME);

    if (command === "generate" && values.platform && values.report) {
      const out = values.out ? resolve(values.out) : listPath;
      const current = existsSync(out) ? assertValid(readJson(out), manifestFiles, out) : { schemaVersion: 1, entries: [] };
      const { list, unregistered } = regeneratePlatformPending(current, readJson(resolve(values.report)), values.platform);
      assertValid(list, manifestFiles, "generated list");
      writeFileSync(out, JSON.stringify(list, null, 2) + "\n", "utf8");
      for (const file of unregistered) error(`[platform-pending] nothing to register for failed file: ${file}`);
      log(`[platform-pending] ${values.platform}: ${list.entries.filter((e) => e.platform === values.platform).length} entries → ${out}`);
      return 0;
    }

    if (command === "check" && values.base) {
      const current = assertValid(readJson(listPath), manifestFiles, listPath);
      const basePath = resolve(values.base);
      if (!existsSync(basePath)) {
        log(`[platform-pending] no base list at ${basePath} — first list, nothing to compare`);
        return 0;
      }
      const base = assertValid(readJson(basePath), null, basePath);
      const { added, changed, removed } = comparePlatformPending(base.entries, current.entries);
      for (const e of added) log(`[platform-pending] ADDED ${describeEntry(e)}`);
      for (const { before, after } of changed) {
        log(`[platform-pending] CHANGED ${describeEntry(after)} operator=${JSON.stringify(before.operator)}→${JSON.stringify(after.operator)} signature=${JSON.stringify(before.signature)}→${JSON.stringify(after.signature)}`);
      }
      log(`[platform-pending] added=${added.length} changed=${changed.length} removed=${removed.length}`);
      return added.length > 0 ? 1 : 0;
    }

    error(USAGE);
    return 2;
  } catch (err) {
    error(`[platform-pending] ${err.message}`);
    return 2;
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  process.exitCode = runPlatformPendingCli(process.argv.slice(2));
}
