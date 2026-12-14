// src/application/privateClone.js
//
// 私有克隆的共享原语：归属证明、对齐（精确 fetch + checkout -B）、建立、克隆根校验。
//
// 抽出前它们只在 consultLineage.js 里（第 163 批 / 决定 0140 的会审谱系克隆）。本批
// （TD-310）lead_workspace 只读复用轮要用同一套建法/对齐法，只换根目录与命名，所以把
// 函数参数化成"克隆根由调用方推导"，会审与 lead_workspace 各给一份推导（路径只由
// runDir + 槽键 + 代数得出，见各自的 Path 函数）。会审侧的导出（proveConsultClone /
// alignConsultClone / ensureConsultLineageClone / ensureConsultCloneRoot）保持原签名与
// 原判据，逐字节行为不变。
//
// 判据（两处克隆共用，任何一步失败都保留原目录、绝不 reset 身份不明的目录）：
//   - 推导路径下各段（根目录、克隆目录、克隆的 .git）都是真目录，不是符号链接/联接点；
//   - realpath 等于推导路径；git 顶层就是它自己；当前分支等于推导出的 WAO 分支；
//   - origin 恰一条且指向源工作区；给了 expectedHead 时 HEAD 必须等于它（槽里记的
//     上次检出 SHA——不等就是克隆被动过）。
// 更新（续接轮）：证明 → 工作区干净 → 按 SHA 精确 fetch 源工作区 → checkout -B →
// 复核 HEAD。clone 与 checkout 都是 git 结构化参数调用，不拼 shell。
//
// Architectural contract:
//   - 不 import src/commands/*、src/mcp/*、MCP SDK、zod；不按 backend 名分支。
//   - 本模块不读转录、不认槽——只做目录与 git 的证明/更新；槽与锁归各调用方。

import { execFile, execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

import { gitChildEnv } from "../delivery.js";
import {
  createReadOnlyClone,
  ensureRealDirectorySegments,
  pathPresent,
  provePrivateClone,
} from "../isolation.js";

// 第 265 批续修 2：私有克隆归属证明下沉到 core（isolation.js），application 侧
// 保持原导出面（consultLineage / leadWorkspaceClone / runContinue 的 import 不变），
// RunManager 与这里用同一份判据。
export { provePrivateClone };

const SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** 完整提交 SHA（40/64 位小写十六进制）。槽里记的上次检出 SHA 与目标 SHA 共用。 */
export function isCanonicalCloneSha(value) {
  return typeof value === "string" && SHA_RE.test(value);
}

const git = (args, cwd, execFn) => String(execFn("git", args, {
  cwd, env: gitChildEnv(), encoding: "utf8", stdio: "pipe", windowsHide: true, maxBuffer: 64 * 1024 * 1024,
}));

const execFileAsync = promisify(execFile);

/**
 * 计划阶段的异步 git 执行缝（TD-404 第二步）：参数、env 与 windowsHide 与同步
 * `git` 同一写法，只把同步执行换成异步 execFile；归属证明因此能多克隆并发。
 * 缺省（apply / 更新路径）仍注入 execFileSync——那边的 git 调用不动。
 */
export async function gitExecAsync(cmd, args, opts) {
  const { stdout } = await execFileAsync(cmd, args, opts);
  return String(stdout);
}

export const isRealDirectory = (p) => {
  try {
    const st = lstatSync(p);
    return st.isDirectory() && !st.isSymbolicLink();
  } catch {
    return false;
  };
};

/**
 * 建克隆前：逐段 lstat 校验 `baseDir` 下的 `segments`——不在就逐级建（先 lstat 再
 * mkdir，绝不顺着链接建到别处），在就必须是真目录（不是符号链接/联接点）。
 * 逐段检查与建目录共用 isolation.js 的 ensureRealDirectorySegments（TD-397 同一规则）。
 * @returns {{ok:true, path:string}|{ok:false, reason:"unusable"|"link"}}
 */
export function ensureCloneRootDirectory(baseDir, segments) {
  const root = resolve(baseDir);
  try { mkdirSync(root, { recursive: true }); } catch { return { ok: false, reason: "unusable" }; }
  const ensured = ensureRealDirectorySegments(root, segments);
  if (!ensured.ok) {
    return { ok: false, reason: ensured.reason === "mkdir_failed" ? "unusable" : "link" };
  }
  return { ok: true, path: ensured.path };
}

/** HEAD 对准 targetSha 且在 WAO 分支上（读失败 = false）。 */
function cloneAtTarget(path, branch, targetSha, execFn) {
  try {
    return git(["rev-parse", "HEAD"], path, execFn).trim() === targetSha
      && git(["symbolic-ref", "-q", "HEAD"], path, execFn).trim() === `refs/heads/${branch}`;
  } catch {
    return false;
  }
}

/**
 * 首轮/新代：在推导路径建私有克隆并检出目标 SHA（克隆在调用方给的根目录里，不碰
 * 源仓的任何 Git 元数据）。目录已在（重试）：走下面的更新步骤对准。
 *
 * 第 265 批续修 2：结果明确带 `created` = 目录是否由**本次调用**建出——调用方据此
 * 决定失败时能不能清理（只清自己建的，绝不凭"路径存在"删别人的目录）。
 *
 * @returns {Promise<{ok:true, path:string, branch:string, created:boolean}
 *   | {ok:false, reason:string, created:boolean}>}
 */
export async function ensurePrivateClone({
  ancestorDirs, cloneRoot, cloneName, branch, sourceRoot, targetSha,
  createFn = createReadOnlyClone, execFn = execFileSync,
}) {
  if (!isCanonicalCloneSha(targetSha)) return { ok: false, reason: "head_mismatch", created: false };
  const path = join(cloneRoot, cloneName);
  if (pathPresent(path)) {
    return { ...(await alignPrivateClone({ ancestorDirs, cloneRoot, cloneName, branch, sourceRoot, targetSha, execFn })), created: false };
  }
  try {
    await createFn(sourceRoot, cloneName, { commitish: targetSha, destPath: path, branchName: branch });
  } catch {
    // createFn 抛错 = 本次没有取得这个目录：路径上若有东西，可能是检查之后别的写入方
    // 放的，不归本次所有，调用方不得删除（默认 createReadOnlyClone 失败时自己清理半建目录）。
    return { ok: false, reason: "missing_clone", created: false };
  }
  const proven = await provePrivateClone({ ancestorDirs, cloneRoot, cloneName, branch, expectedSource: sourceRoot, execFn });
  if (!proven.ok) return { ...proven, created: true };
  const atTarget = cloneAtTarget(proven.path, proven.branch, targetSha, execFn);
  return atTarget ? { ok: true, path: proven.path, branch: proven.branch, created: true }
    : { ok: false, reason: "head_mismatch", created: true };
}

/**
 * 续接轮的克隆更新。顺序，任何一步失败即返回具名原因，克隆目录原样保留：
 *   1. 证明归属（各段无链接、git 顶层是它、分支是 WAO 分支、origin 恰一条且是源仓、
 *      HEAD 等于上次检出 SHA——不等 = 克隆被动过，不 reset，由调用方换代）
 *                                                         not_owned / missing_clone
 *   2. 工作区干净（含未跟踪）                               dirty
 *   3. 克隆已有目标提交（借源仓对象库）就跳过 fetch；没有才按 SHA 精确 fetch（失败不再拉 HEAD）object_missing / fetch_failed
 *   4. checkout -B WAO 分支到 SHA（不留 detached HEAD）     checkout_failed
 *   5. 复核实际 HEAD 与分支                                 head_mismatch
 */
export async function alignPrivateClone({
  ancestorDirs, cloneRoot, cloneName, branch, sourceRoot, targetSha, expectedHead = null, execFn = execFileSync,
}) {
  if (!isCanonicalCloneSha(targetSha)) return { ok: false, reason: "head_mismatch" };
  const proven = await provePrivateClone({
    ancestorDirs, cloneRoot, cloneName, branch, expectedSource: sourceRoot, expectedHead, execFn,
  });
  if (!proven.ok) return proven;
  const { path } = proven;
  try {
    if (git(["--no-optional-locks", "status", "--porcelain"], path, execFn).trim().length > 0) {
      return { ok: false, reason: "dirty" };
    }
  } catch {
    return { ok: false, reason: "missing_clone" };
  }
  // 克隆借源仓对象库：已有目标提交就不再 fetch（游离 HEAD 提交主检出不公布，按 SHA fetch 白失败）。
  try {
    git(["cat-file", "-e", `${targetSha}^{commit}`], path, execFn);
  } catch {
    try {
      git(["fetch", "--no-tags", "--quiet", "--", realpathSync(sourceRoot), targetSha], path, execFn);
    } catch {
      try {
        git(["cat-file", "-e", `${targetSha}^{commit}`], realpathSync(sourceRoot), execFn);
      } catch {
        return { ok: false, reason: "object_missing" };
      }
      return { ok: false, reason: "fetch_failed" };
    }
  }
  try {
    git(["checkout", "-q", "-B", proven.branch, targetSha], path, execFn);
  } catch {
    return { ok: false, reason: "checkout_failed" };
  }
  return cloneAtTarget(path, proven.branch, targetSha, execFn)
    ? { ok: true, path, branch: proven.branch }
    : { ok: false, reason: "head_mismatch" };
}
