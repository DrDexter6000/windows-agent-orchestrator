// scripts/gen-readme-lanes.mjs
//
// 纯库：把 config/lanes.json 的车道表渲染成 README（中英）里的「预置车道」一览，写进
// 一对标记之间。进程入口是薄 CLI scripts/gen-readme-lanes-cli.mjs（npm run gen:readme-lanes）。
//
// 型号只来自车道表（model.id 取最后一个 `/` 之后）；harness 名按 backend 固定映射，
// 新 backend 没有名字时失败，不猜。harness 版本是维护者本机事实：只在运行脚本时由
// harness-inventory 的本地版本写入，拿不到的写 `—`；守卫（checkLanesBlock）不核对版本值，
// 只核对版本列的形状，其余整块逐字比对。
//
// 导入零副作用：不读盘、不探测、不 spawn；IO 与探测都经参数注入。

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { loadLanesConfig } from "../src/dispatchResolution.js";
import { extractVersion, main as inventoryMain } from "./reliability/harness-inventory.mjs";

export const LANES_START = "<!-- lanes:start -->";
export const LANES_END = "<!-- lanes:end -->";

export const README_FILES = Object.freeze([
  Object.freeze({ file: "README.md", lang: "en" }),
  Object.freeze({ file: "README.zh-CN.md", lang: "zh" }),
]);

export const HARNESS_NAMES = Object.freeze({
  "zcode": "ZCode",
  "kimi-web": "Kimi Code",
  "codex": "Codex CLI",
  "deepseek-acp": "dsh",
  "claude-code": "Claude Code",
  "minimax-code": "MiniMax Code",
  "antigravity-cli": "Antigravity CLI",
});

/** 真实派过 worker 的系统，按 harness 记：一家跑通，用它的车道都算。七家都在 Windows 上跑过；别的系统跑通一家加一家。 */
const ALSO_TESTED_ON = Object.freeze({
  codex: "Linux", "claude-code": "Linux", "kimi-web": "Linux", "deepseek-acp": "Linux", "minimax-code": "Linux", zcode: "Linux",
  "antigravity-cli": "Linux",
});

const TEXT = Object.freeze({
  en: {
    summary: "Preconfigured lanes (model + harness)",
    note: "Versions are the ones last verified on the maintainer's machine.",
    header: "| Lane | Model | Harness | Tested on |",
  },
  zh: {
    summary: "预置车道（模型 + harness）",
    note: "版本是维护者本机最近一次验证时用的。",
    header: "| 车道 | 模型 | harness | 已测试平台 |",
  },
});

const MISSING_VERSION = "—";

/** 型号显示名：model.id 去掉最后一个 `/` 之前的部分，大小写原样。 */
export function laneModelName(lane) {
  const id = lane?.model?.id;
  if (typeof id !== "string" || id === "") throw new Error(`lane ${lane?.id}: model.id missing`);
  return id.slice(id.lastIndexOf("/") + 1);
}

export function harnessName(backend) {
  if (!Object.hasOwn(HARNESS_NAMES, backend)) {
    throw new Error(`backend "${backend}" has no harness name — add it to HARNESS_NAMES in scripts/gen-readme-lanes.mjs`);
  }
  return HARNESS_NAMES[backend];
}

/** 本地版本文本 → 展示版本：ZCode 取前三段，其余去掉探针输出的多余前后缀；读不出 → null。 */
export function cleanVersion(backend, raw) {
  const parsed = typeof raw === "string" ? extractVersion(raw) : null;
  if (parsed === null) return null;
  if (backend === "zcode") return parsed.core.slice(0, 3).join(".");
  return parsed.core.join(".") + (parsed.pre === null ? "" : `-${parsed.pre.join(".")}`);
}

/** 每条车道的展示版本：优先按席位（车道 id）对行，否则该 backend 只有一行时用它；其余 null。 */
export function laneVersionsFromRows(lanes, rows) {
  const out = new Map();
  for (const lane of lanes) {
    const sameBackend = (rows ?? []).filter((row) => row?.backend === lane.backend);
    const bySeat = sameBackend.find((row) => Array.isArray(row.seats) && row.seats.includes(lane.id));
    const row = bySeat ?? (sameBackend.length === 1 ? sameBackend[0] : null);
    out.set(lane.id, row === null ? null : cleanVersion(lane.backend, row.localVersion));
  }
  return out;
}

export function testedOn(backend) {
  return Object.hasOwn(ALSO_TESTED_ON, backend) ? `Windows, ${ALSO_TESTED_ON[backend]}` : "Windows";
}

/** 标记之间的内容（不含标记行）。versions：Map<车道 id, 版本|null>。 */
export function renderLanesBlock(lanes, versions, lang) {
  const text = TEXT[lang];
  if (text === undefined) throw new Error(`unknown language "${lang}"`);
  const rows = lanes.map((lane) => {
    if (typeof lane?.id !== "string" || lane.id === "") throw new Error("lane without id");
    const version = versions.get(lane.id) ?? MISSING_VERSION;
    return `| ${lane.id} | ${laneModelName(lane)} | ${harnessName(lane.backend)} ${version} | ${testedOn(lane.backend)} |`;
  });
  return [
    "<details>",
    `<summary>${text.summary}</summary>`,
    "",
    text.note,
    "",
    text.header,
    "|---|---|---|---|",
    ...rows,
    "",
    "</details>",
  ].join("\n");
}

/** 标记位置：各一处、先开后闭、各自独占一行，否则返回错误说明。 */
function locateMarkers(text) {
  const count = (marker) => text.split(marker).length - 1;
  const starts = count(LANES_START);
  const ends = count(LANES_END);
  if (starts === 0 && ends === 0) return { error: `缺少标记 ${LANES_START} … ${LANES_END}` };
  if (starts !== 1 || ends !== 1) return { error: `标记必须各出现一次（${LANES_START} ${starts} 处，${LANES_END} ${ends} 处）` };
  const start = text.indexOf(LANES_START);
  const end = text.indexOf(LANES_END);
  if (end < start) return { error: `${LANES_END} 出现在 ${LANES_START} 之前` };
  const lineOf = (at) => {
    const from = text.lastIndexOf("\n", at) + 1;
    const to = text.indexOf("\n", at);
    return text.slice(from, to === -1 ? text.length : to);
  };
  if (lineOf(start).trim() !== LANES_START) return { error: `${LANES_START} 必须独占一行（与正文同行会被重写吞掉）` };
  if (lineOf(end).trim() !== LANES_END) return { error: `${LANES_END} 必须独占一行（与正文同行会被重写吞掉）` };
  return { start, end };
}

/** 把 block 写进标记之间；标记缺失、不成对或不独占一行时抛错。 */
export function spliceLanesBlock(text, block) {
  const at = locateMarkers(text);
  if (at.error) throw new Error(at.error);
  return `${text.slice(0, at.start + LANES_START.length)}\n${block}\n${text.slice(at.end)}`;
}

/** 标记块（含标记）换成等长空格，供型号守卫跳过；标记有问题时原样返回（由车道块检查报错）。 */
export function maskLanesBlock(text) {
  const at = locateMarkers(text);
  if (at.error) return text;
  const stop = at.end + LANES_END.length;
  return text.slice(0, at.start) + text.slice(at.start, stop).replace(/[^\r\n]/g, " ") + text.slice(stop);
}

const HARNESS_VERSION_COLUMN = new RegExp(
  `^\\|.*\\| (?:${Object.values(HARNESS_NAMES).join("|")}) (${MISSING_VERSION}|[0-9][0-9A-Za-z.+-]*) \\| (?:Windows|Linux|macOS|, )+ \\|$`,
);

/**
 * 守卫：README 标记块必须与「用车道表和块里写的版本重新渲染」的结果逐字一致。
 * 换行先统一成 `\n`；数据行第 3 列须是 `<harness 名> <版本或 —>`、第 4 列只含系统名（形状不符即失败），版本值本身不核对；
 * 其余（表头、说明句、车道 id、型号、行数、行尾、夹带正文）整块逐字比对，报出第一处不同的行。
 * 返回错误清单（空 = 通过）。
 */
export function checkLanesBlock(text, lanes, lang) {
  const normalized = text.replace(/\r\n/g, "\n");
  const at = locateMarkers(normalized);
  if (at.error) return [at.error];
  const startLine = normalized.slice(0, at.start).split("\n").length;
  const bodyFrom = normalized.indexOf("\n", at.start) + 1;
  const endLineStart = normalized.lastIndexOf("\n", at.end) + 1;
  const bodyLines = normalized.slice(bodyFrom, Math.max(bodyFrom, endLineStart - 1)).split("\n");

  // 表头与分隔行之后的 `|` 开头的行是数据行；按位置与车道对应，取出第 3 列的版本。
  const versions = new Map();
  const shapeErrors = [];
  let tableLine = 0;
  bodyLines.forEach((line, i) => {
    if (!line.startsWith("|")) return;
    tableLine += 1;
    if (tableLine <= 2) return;
    const lane = lanes[tableLine - 3];
    const match = HARNESS_VERSION_COLUMN.exec(line);
    if (match === null) {
      shapeErrors.push(`标记块第 ${i + 1} 行（README 第 ${startLine + 1 + i} 行）第 3 列须严格为「<harness 名> <版本或 ${MISSING_VERSION}>」、第 4 列只含系统名且行尾无多余文字：${line}`);
    } else if (lane !== undefined) {
      versions.set(lane.id, match[1] === MISSING_VERSION ? null : match[1]);
    }
  });
  if (shapeErrors.length > 0) return shapeErrors;

  const expectedLines = renderLanesBlock(lanes, versions, lang).split("\n");
  for (let i = 0; i < Math.max(expectedLines.length, bodyLines.length); i += 1) {
    if (expectedLines[i] === bodyLines[i]) continue;
    return [`标记块第 ${i + 1} 行（README 第 ${startLine + 1 + i} 行）与车道表现算结果不一致：README 是「${bodyLines[i] ?? "（没有这一行）"}」，应为「${expectedLines[i] ?? "（多出的行）"}」`];
  }
  return [];
}

/** 本机 harness 本地版本：跑 harness-inventory（JSON），官方最新侧全部桩掉——不查网络、不读更新器日志。
 *  注册表路径按 root（仓库根）解析，不按当前工作目录；root 下没有 config/agents.json 时用盘点命令自己的缺省兜底。 */
export async function collectLocalVersions({
  root,
  inventoryFn = inventoryMain,
  stderr = process.stderr,
  existsFn = existsSync,
} = {}) {
  const registryPath = root === undefined ? null : join(root, "config", "agents.json");
  const registryArgs = registryPath !== null && existsFn(registryPath) ? ["--registry", registryPath] : [];
  let out = "";
  const code = await inventoryFn(["--format", "json", ...registryArgs], {
    stdout: { write: (chunk) => { out += chunk; } },
    stderr,
    npmViewFn: async () => ({ tags: null, reason: "skipped" }),
    manifestFn: async () => ({ version: null, reason: "skipped" }),
    readUpdaterFn: () => ({ conclusion: null, reason: "skipped" }),
  });
  if (code !== 0) throw new Error(`harness-inventory exited with ${code}`);
  return JSON.parse(out).rows;
}

/** 车道表经仓库的车道表读取入口（loadLanesConfig）取；结构不合法或表为空（文件缺失）时失败，不拿空表生成。 */
export function readLanes(root) {
  const doc = loadLanesConfig(join(root, "config", "lanes.json"));
  if (!doc.ok) throw new Error(`config/lanes.json invalid: ${doc.issues.join("; ")}`);
  if (doc.lanes.length === 0) throw new Error("config/lanes.json has no lanes (file missing?)");
  return doc.lanes;
}

/** 重写两份 README 的标记块：先全部渲染好再写，渲染或标记出错时一个字节都不写。 */
export function generateReadmeLanes({
  root,
  lanes = readLanes(root),
  rows = [],
  readFile = (file) => readFileSync(join(root, file), "utf8"),
  writeFile = (file, text) => writeFileSync(join(root, file), text, "utf8"),
}) {
  const versions = laneVersionsFromRows(lanes, rows);
  const results = README_FILES.map(({ file, lang }) => {
    const before = readFile(file);
    return { file, before, text: spliceLanesBlock(before, renderLanesBlock(lanes, versions, lang)) };
  });
  const changed = [];
  for (const { file, text, before } of results) {
    if (text === before) continue;
    writeFile(file, text);
    changed.push(file);
  }
  return { changed, versions };
}
