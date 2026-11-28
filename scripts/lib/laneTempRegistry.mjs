// scripts/lib/laneTempRegistry.mjs
//
// 模板退役后，"需要一个注册表来跑只读测量/盘点"的脚本不再借
// config/agents.example.json——用车道表**现场生成**一份临时的新格式注册表：
//   { laneOverrides: { <每条车道>: <本机核实到的最少值> }, agents: {} }
// 全部车道启用；本机值经 src/backends/factory.js 的通用 probeMachineWiring 探测
// （各 backend 自带实现；共享层不按后端名字分支）。只写核实过的值——找不到的键
// 不写，测量会如实显示未配置，绝不写占位。
//
// 生成物放系统临时目录，调用方用完必须调用 cleanup（删目录）。
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { loadLanesConfig } from "../../src/dispatchResolution.js";
import { composeLaneEntry } from "../../src/registry.js";
import { probeMachineWiring } from "../../src/backends/factory.js";
import { LOAD_BEARING_ENV_BY_BACKEND, resolveLoadBearingEnvFull } from "../../src/application/loadBearingEnv.js";

/**
 * 生成临时新格式注册表。
 * @param {{lanesDoc?: object, lanesPath?: string, prefix?: string, machineValues?: boolean, isFileFn?: Function}} [options]
 * @returns {Promise<{path: string, dir: string, cleanup: () => void}>}
 */
export async function createTempLaneRegistry(options = {}) {
  const lanesDoc = options.lanesDoc ?? loadLanesConfig(options.lanesPath);
  const isFileFn = options.isFileFn ?? ((p) => { try { return statSync(p).isFile(); } catch { return false; } });
  const dir = mkdtempSync(join(tmpdir(), options.prefix ?? "wao-lane-registry-"));
  const laneOverrides = {};
  for (const lane of Array.isArray(lanesDoc?.lanes) ? lanesDoc.lanes : []) {
    if (!lane || typeof lane.id !== "string") continue;
    let override = {};
    if (options.machineValues !== false) {
      const composed = composeLaneEntry(lane, {});
      const decls = LOAD_BEARING_ENV_BY_BACKEND.get(lane.backend) ?? [];
      const probe = probeMachineWiring(composed, {
        isFileFn,
        loadBearingEnvDecls: decls,
        resolveLoadBearingEnvFull,
        userEnvValues: new Map(),
      });
      override = { ...(probe?.values ?? {}) };
    }
    laneOverrides[lane.id] = override;
  }
  const doc = { laneOverrides, agents: {} };
  const path = join(dir, "agents.json");
  writeFileSync(path, JSON.stringify(doc, null, 2) + "\n", "utf8");
  return {
    path,
    dir,
    cleanup() {
      try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
    },
  };
}
