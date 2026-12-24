#!/usr/bin/env node
// scripts/wao-node.cjs
//
// WAO 专用 Node 启动器（shim）。
//
// 背景：WAO 只支持 Node 22（全部小版本）与 Node 24（>= 24.23.0），区间写在
// package.json 的 engines.node；判定只在 src/nodeVersionGuard.js（单一实现）。
// 开发者机器的默认 node 常是别的版本（本机 PATH 上是 v24.13.1，低于 24.23.0
// 会被拒）。本 shim 让 WAO 的所有入口（cli/smoke/reliability/npm test）自动用
// 受支持的 node 跑，无需改全局 PATH、无需每个项目各塞一份 node.exe。
//
// 查找顺序（与 install.ps1 的 Resolve-WaoNode 同序）：
//   1. env WAO_NODE（显式覆盖；设置了就不再回退约定目录）
//   2. %LOCALAPPDATA%\Programs\nodejs-v22\node.exe（约定路径，v22 优先）
//   3. %LOCALAPPDATA%\Programs\nodejs-v24\node.exe（v22 缺位/不可用时用）
//   4. PATH 上的 node
//   5. 兜底：报错并给指引（不静默回退）
//
// 每个候选都要过 probeVersion + 守卫判定（不复制版本规则）：只看"文件存在"会让
// 约定目录里装着不受支持版本时，绕过版本守卫的入口（npm test / test:one / mcp /
// smoke）静默跑在不受支持的 node 上。分支规则：
//   - 约定目录的候选被拒或探测失败 → 跳过，试下一个（v22 坏了继续试 v24）。
//   - WAO_NODE 的候选存在但被拒/探测失败 → exit 127，报出路径、版本、守卫原因
//     （显式覆盖不静默跳过）。
//   - WAO_NODE 设了但文件不存在 → 与旧行为一致，直接看 PATH。
//   - 约定目录或 PATH 命中时：约定目录静默转发；PATH 命中向 stderr 打一行
//     using-from-PATH（stdout 保持纯净供管道消费）。
//
// 守卫判定用动态 import()（CJS 里 dynamic import ESM 可行）。guard 模块本身无 node
// 版本副作用，shim 自身进程（可能是不受支持的版本）加载它是安全的。
//
// 用法：package.json scripts 里 "cli": "node scripts/wao-node.cjs src/cli.js"
//   任何 WAO 子命令通过本 shim 转发，argv 透传。

const { spawn, spawnSync } = require("node:child_process");
const { existsSync } = require("node:fs");
const { join, delimiter: PATH_DELIMITER } = require("node:path");
const { pathToFileURL } = require("node:url");

const LOCALAPPDATA = process.env.LOCALAPPDATA || "";
// 约定安装目录（v22 先于 v24——本机默认仍是 v22）。没有 LOCALAPPDATA（Linux、macOS）
// 就没有约定目录，直接看 PATH。
const CONVENTIONAL_DIRS = LOCALAPPDATA ? ["nodejs-v22", "nodejs-v24"] : [];
const conventionalPath = (dir) => join(LOCALAPPDATA, "Programs", dir, "node.exe");

// guard 模块绝对路径 → file URL（CJS dynamic import ESM 需要）。
const GUARD_URL = pathToFileURL(
  join(__dirname, "..", "src", "nodeVersionGuard.js")
).href;

// 透传 argv：本 shim 之后的参数就是要跑的脚本 + 它的参数。
function launch(nodeExe) {
  const args = process.argv.slice(2);
  const child = spawn(nodeExe, args, { stdio: "inherit" });
  child.on("exit", (code, signal) => {
    if (signal) process.kill(process.pid, signal);
    else process.exit(code ?? 0);
  });
}

// 在 PATH 上解析 node 可执行文件的全路径（不经过 shell）。
function resolveNodeOnPath() {
  const exeName = process.platform === "win32" ? "node.exe" : "node";
  const pathVar = process.env.PATH || "";
  for (const dir of pathVar.split(PATH_DELIMITER)) {
    if (!dir) continue;
    const candidate = join(dir, exeName);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

// 探测候选 node 的版本字符串（"vX.Y.Z"）；探测失败/不可解析返回 null。
function probeVersion(nodeExe) {
  try {
    const r = spawnSync(nodeExe, ["--version"], {
      encoding: "utf8",
      timeout: 15000,
      windowsHide: true,
    });
    if (r.error || r.status !== 0 || typeof r.stdout !== "string") return null;
    const m = r.stdout.match(/v?(\d+)\.(\d+)\.(\d+)/);
    if (!m) return null;
    return `v${m[1]}.${m[2]}.${m[3]}`;
  } catch {
    return null;
  }
}

// 补救行：WAO_NODE 设了（指向不存在的文件）时约定目录不参与查找，不建议往那里装，
// 只建议改指或清掉它；没设时列出约定目录。pathHint 是 PATH 那一步的补救。
function remedyLines(pathHint) {
  if (process.env.WAO_NODE) {
    return `\n请把 env WAO_NODE 改指向受支持的 node，\n` +
      `或清掉 WAO_NODE${CONVENTIONAL_DIRS.length ? "（清掉后才会查约定目录 nodejs-v22 / nodejs-v24）" : ""}，\n` +
      `或${pathHint}。\n`;
  }
  if (CONVENTIONAL_DIRS.length === 0) {
    return `\n请${pathHint}，\n或设 env WAO_NODE 指向受支持的 node。\n`;
  }
  return `\n请把受支持的 Node 装到 ${join(LOCALAPPDATA, "Programs", "nodejs-v22")}\n` +
    `或 ${join(LOCALAPPDATA, "Programs", "nodejs-v24")}，\n` +
    `或设 env WAO_NODE 指向受支持的 node.exe，\n` +
    `或${pathHint}。\n`;
}

// 兜底指引（exit 127）。detailLines 是本次实际查过的位置及其结果——
// WAO_NODE 设了就说约定目录"已跳过"，不说它们也没找到。
function failAllMissGuidance(detailLines) {
  process.stderr.write(
    `WAO 需要 Node 22 或 Node 24（>= 24.23.0，见 package.json 的 engines.node），但没找到可用的 node：\n` +
      detailLines.map((line) => `  - ${line}\n`).join("") +
      remedyLines("把受支持的 Node 装到 PATH")
  );
  process.exit(127);
}

// 显式覆盖（WAO_NODE）存在但不可用：exit 127，报出路径/版本/守卫原因，
// 不静默跳到 PATH——用户明确指定了版本却跑在别的版本上，比报错更难查。
function failRejectedExplicitNode(nodeExe, version, reason) {
  process.stderr.write(
    `WAO 拒绝使用 env WAO_NODE 指向的 node：\n` +
      `  - ${nodeExe} → ${version ?? "(无法探测版本)"}\n` +
      `  - ${reason}\n\n` +
      `请把 WAO_NODE 指向受支持的 node（区间见 package.json 的 engines.node），\n` +
      `或清掉 WAO_NODE 改用${CONVENTIONAL_DIRS.length ? "约定目录或" : ""} PATH 上的 node。\n`
  );
  process.exit(127);
}

// PATH 腿的候选被守卫拒绝：exit 127 + 中文指引，reason 直接引用守卫文案
// （单一真相，不在 shim 复述版本规则）。
function failRejectedPathNode(pathNode, version, reason, detailLines) {
  process.stderr.write(
    `WAO 需要 Node 22 或 Node 24（>= 24.23.0），但 PATH 上的 node 版本被拒绝：\n` +
      detailLines.map((line) => `  - ${line}\n`).join("") +
      `  - ${pathNode} → ${version}\n` +
      `  - ${reason}\n` +
      remedyLines("用受支持的 Node 替换 PATH 上的默认 node（区间见 package.json 的 engines.node）")
  );
  process.exit(127);
}

// 候选池走查（guard = src/nodeVersionGuard.js 的模块）。
function runWithGuard(guard) {
  const envNode = process.env.WAO_NODE;
  const detailLines = [];

  // 腿 1：env WAO_NODE（显式覆盖）。存在就只用它，版本不合格直接报错。
  if (envNode && existsSync(envNode)) {
    const version = probeVersion(envNode);
    if (!version) {
      failRejectedExplicitNode(envNode, null, "无法探测该文件的 Node 版本（--version 失败或输出不可解析）");
      return;
    }
    const verdict = guard.checkNodeVersion(version);
    if (!verdict.ok) {
      failRejectedExplicitNode(envNode, version, verdict.reason);
      return;
    }
    launch(envNode);
    return;
  }

  if (envNode) {
    // 设置了但文件不存在：旧行为——不回退约定目录，直接看 PATH。
    detailLines.push(`env WAO_NODE = ${envNode}（文件不存在）`);
    if (CONVENTIONAL_DIRS.length) detailLines.push("约定目录（已跳过：WAO_NODE 设置后不回退约定路径）");
  } else {
    detailLines.push("env WAO_NODE = (未设置)");
    // 腿 2/3：约定目录（v22 → v24）。每个都要过守卫；被拒/探测失败就跳过。
    for (const dir of CONVENTIONAL_DIRS) {
      const candidate = conventionalPath(dir);
      if (!existsSync(candidate)) {
        detailLines.push(`${candidate}（不存在）`);
        continue;
      }
      const version = probeVersion(candidate);
      if (!version) {
        detailLines.push(`${candidate}（已跳过：无法探测版本）`);
        continue;
      }
      const verdict = guard.checkNodeVersion(version);
      if (!verdict.ok) {
        detailLines.push(`${candidate}（已跳过：${version} 不受支持）`);
        continue;
      }
      launch(candidate);
      return;
    }
  }

  // 腿 4：PATH 上有 node 且其版本被 guard 放行 → 使用之。
  const pathNode = resolveNodeOnPath();
  if (pathNode) {
    const version = probeVersion(pathNode);
    if (version) {
      const verdict = guard.checkNodeVersion(version);
      if (verdict.ok) {
        // stderr 一行（stdout 保持纯净）；版本串保持 process.version 形态。
        process.stderr.write(
          `wao-node: using node ${version} from PATH (${pathNode})\n`
        );
        launch(pathNode);
        return;
      }
      failRejectedPathNode(pathNode, version, verdict.reason, detailLines);
      return;
    }
    detailLines.push(`${pathNode}（已跳过：无法探测版本）`);
  } else {
    detailLines.push("PATH 上的 node（未找到）");
  }

  // 全不命中（含 WAO_NODE 不存在、约定目录候选全被跳过、PATH 无 node）。
  failAllMissGuidance(detailLines);
}

function main() {
  // 判定单一真相：动态 import guard，不复制版本判断逻辑。
  // guard 模块加载失败（仓损坏等）：按全不命中处理，不静默回退。
  import(GUARD_URL)
    .then((guard) => runWithGuard(guard))
    .catch(() =>
      failAllMissGuidance([
        `env WAO_NODE = ${process.env.WAO_NODE || "(未设置)"}`,
        "src/nodeVersionGuard.js 无法加载（检出损坏？）——未做任何版本判定",
      ])
    );
}

main();
