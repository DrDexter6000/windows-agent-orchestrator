// src/application/runIgnoredPaths.js
//
// 第 164 批续修（Owner 回放校准后）：`outside_declared_paths` 不再为 git 忽略
// 目录里的临时文件叫醒。跑 git 这一步需要 I/O，所以从纯投影 runAttention.js 拆
// 出来，作为一个共用小函数：等待器、run_status、run_await_result（以及 CLI
// check-in 摘要）都用它。
//
// 语义：
//   - 候选 = 同一快照里已证明可求值、且不在 delivery.allowedPaths 的 file_written
//     相对路径（runAttention.outsideDeclaredPathCandidates）；
//   - 只读 git：`git --no-optional-locks check-ignore --stdin -z`，cwd 是运行的工作树；
//     `-z` 让非 ASCII 路径不被 core.quotePath 转义；
//   - 异步 execFile + 5 秒超时：同步调用会卡住 MCP 事件循环；
//   - 返回 Set（可能为空）= git 给出了答案；返回 null = git 不可用/工作树不在/
//     超时/命令失败，调用方必须让这个信号保持沉默（摘要仍照常计数）。

import { execFile } from "node:child_process";

import { gitProbeEnv } from "../delivery.js";
import { outsideDeclaredPathCandidates } from "./runAttention.js";

const GIT_TIMEOUT_MS = 5000;

// execFile has no `input` option (unlike execFileSync); write the NUL stream to
// the child's stdin and settle on its callback.
function execWithInput(args, options, input) {
  return new Promise((resolve, reject) => {
    const child = execFile("git", args, options, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout);
    });
    if (child?.stdin) {
      child.stdin.on("error", () => { /* git may exit before consuming stdin */ });
      child.stdin.end(input);
    }
  });
}

/**
 * @param {object} input
 * @param {object[]} input.events — raw transcript snapshot
 * @param {string} input.runId
 * @param {Function} [input.execFn] — async test seam `(cmd, args, opts) => stdout`
 * @returns {Promise<Set<string>|null>} ignored relative paths, or null when unknown
 */
export async function readRunIgnoredPaths({ events, runId, execFn } = {}) {
  try {
    const { root, writes } = outsideDeclaredPathCandidates(events, { runId });
    if (root === null || writes.length === 0) return new Set();
    const paths = [...new Set(writes.map((write) => write.path))];
    const input = paths.map((path) => `${path}\0`).join("");
    const options = {
      cwd: root,
      encoding: "utf8",
      env: gitProbeEnv(),
      timeout: GIT_TIMEOUT_MS,
      windowsHide: true,
      maxBuffer: 20 * 1024 * 1024,
    };
    let stdout;
    try {
      stdout = execFn
        ? await execFn("git", ["--no-optional-locks", "check-ignore", "--stdin", "-z"], options, input)
        : await execWithInput(["--no-optional-locks", "check-ignore", "--stdin", "-z"], options, input);
    } catch (error) {
      // git check-ignore exits 1 when none of the input paths are ignored.
      // execFile reports that numeric status in error.code (not error.status).
      if (error?.code === 1 || error?.status === 1) return new Set();
      return null;
    }
    return new Set(
      String(stdout ?? "")
        .split("\0")
        .filter((path) => path.length > 0),
    );
  } catch {
    return null;
  }
}
