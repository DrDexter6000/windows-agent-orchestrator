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
  createReadOnlyClone, ensureRealDirectorySegments, pathPresent, proveCloneLeafIdentity, sameRealPathIdentity,
} from "../isolation.js";
import { canonicalizeWorkspacePath } from "./sessionReuse.js";

const SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** 完整提交 SHA（40/64 位小写十六进制）。槽里记的上次检出 SHA 与目标 SHA 共用。 */
export function isCanonicalCloneSha(value) {
  return typeof value === "string" && SHA_RE.test(value);
}

const foldPath = (p) => (process.platform === "win32" ? p.toLowerCase() : p);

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

/** 计划阶段归属证明的异步读法（与 `git` 同一组 options）。 */
async function gitOutAsync(args, cwd, execFn) {
  return String(await execFn("git", args, {
    cwd, env: gitChildEnv(), encoding: "utf8", windowsHide: true, maxBuffer: 64 * 1024 * 1024,
  }));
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

function originMatches(origin, expectedSource) {
  if (typeof expectedSource !== "string" || expectedSource.length === 0) return origin.length > 0;
  if (canonicalizeWorkspacePath(origin) === canonicalizeWorkspacePath(expectedSource)) return true;
  try {
    return foldPath(realpathSync(origin)) === foldPath(realpathSync(expectedSource));
  } catch {
    return false;
  }
}

/**
 * 证明 `join(cloneRoot, cloneName)` 就是这个克隆：路径由调用方推导（ancestorDirs 是
 * 克隆根之上的各级推导目录，逐段查链接）；克隆目录、其 `.git` 都是真目录；realpath
 * 与推导路径一致；git 顶层就是它自己；当前分支等于 `branch`；origin 恰一条且是
 * expectedSource（缺省 = 只要求恰一条）；给了 expectedHead 时 HEAD 必须等于它。
 * 通过才允许更新或删除。
 *
 * @returns {Promise<{ok:true, path:string, branch:string, name:string}|{ok:false, reason:"missing_clone"|"not_owned",
 *   why?:"link"|"not_dir"|"realpath"|"toplevel"|"branch"|"origin"|"head_drift"|"git"}>}
 */
export async function provePrivateClone({
  ancestorDirs, cloneRoot, cloneName, branch, expectedSource = null, expectedHead = null, execFn = execFileSync,
}) {
  const path = join(cloneRoot, cloneName);
  if (!pathPresent(path)) return { ok: false, reason: "missing_clone" };
  // 叶目录身份（各段真目录无链接、realpath=推导路径）的单一实现在 isolation.js
  //（RunManager 采用 lead_workspace 克隆前复核的是同一份判据）。
  const leaf = proveCloneLeafIdentity({
    segmentDirs: [...ancestorDirs, cloneRoot, path, join(path, ".git")],
    clonePath: path,
    derivedPath: path,
  });
  if (!leaf.ok) return { ok: false, reason: "not_owned", why: leaf.why };
  try {
    // TD-404：顶层路径、提交与当前分支合并成一次 rev-parse。--symbolic-full-name 只
    // 改变它之后的 rev 参数输出形态（粘连），所以取提交的 HEAD 排在它前面；输出按参数
    // 顺序逐行打印，行序恒为：顶层路径、（有 expectedHead 时）提交、引用名。顶层层级/
    // 分支/HEAD 三个复核仍是同一次调用读到的同一棵仓。分离 HEAD 时引用名输出 "HEAD"
    // （不是 refs/heads/*）→ 下面照旧判 branch；git 失败（非仓库、损坏）或行数不是这个
    // 形状都按 git 失败处理（保守）。
    const revArgs = ["--no-optional-locks", "rev-parse", "--show-toplevel"];
    if (expectedHead !== null) revArgs.push("HEAD");
    revArgs.push("--symbolic-full-name", "HEAD");
    const lines = (await gitOutAsync(revArgs, path, execFn)).split(/\r?\n/).map((l) => l.trim());
    while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
    if (lines.length !== (expectedHead === null ? 2 : 3)) {
      return { ok: false, reason: "not_owned", why: "git" };
    }
    if (!sameRealPathIdentity(lines[0], path)) {
      return { ok: false, reason: "not_owned", why: "toplevel" };
    }
    if (lines[expectedHead === null ? 1 : 2] !== `refs/heads/${branch}`) {
      return { ok: false, reason: "not_owned", why: "branch" };
    }
    const origins = (await gitOutAsync(["config", "--get-all", "remote.origin.url"], path, execFn))
      .split(/\r?\n/).map((l) => l.trim()).filter((l) => l.length > 0);
    if (origins.length !== 1 || !originMatches(origins[0], expectedSource)) {
      return { ok: false, reason: "not_owned", why: "origin" };
    }
    if (expectedHead !== null && lines[1] !== expectedHead) {
      return { ok: false, reason: "not_owned", why: "head_drift" };
    }
  } catch {
    return { ok: false, reason: "not_owned", why: "git" };
  }
  return { ok: true, path, branch, name: cloneName };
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
 * @returns {Promise<{ok:true, path:string, branch:string}|{ok:false, reason:string}>}
 */
export async function ensurePrivateClone({
  ancestorDirs, cloneRoot, cloneName, branch, sourceRoot, targetSha,
  createFn = createReadOnlyClone, execFn = execFileSync,
}) {
  if (!isCanonicalCloneSha(targetSha)) return { ok: false, reason: "head_mismatch" };
  const path = join(cloneRoot, cloneName);
  if (pathPresent(path)) {
    return alignPrivateClone({ ancestorDirs, cloneRoot, cloneName, branch, sourceRoot, targetSha, execFn });
  }
  try {
    await createFn(sourceRoot, cloneName, { commitish: targetSha, destPath: path, branchName: branch });
  } catch {
    return { ok: false, reason: "missing_clone" };
  }
  const proven = await provePrivateClone({ ancestorDirs, cloneRoot, cloneName, branch, expectedSource: sourceRoot, execFn });
  if (!proven.ok) return proven;
  return cloneAtTarget(proven.path, proven.branch, targetSha, execFn)
    ? { ok: true, path: proven.path, branch: proven.branch }
    : { ok: false, reason: "head_mismatch" };
}

/**
 * 续接轮的克隆更新。顺序，任何一步失败即返回具名原因，克隆目录原样保留：
 *   1. 证明归属（各段无链接、git 顶层是它、分支是 WAO 分支、origin 恰一条且是源仓、
 *      HEAD 等于上次检出 SHA——不等 = 克隆被动过，不 reset，由调用方换代）
 *                                                         not_owned / missing_clone
 *   2. 工作区干净（含未跟踪）                               dirty
 *   3. 按 SHA 精确 fetch（失败不再拉 HEAD）                 object_missing / fetch_failed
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
  try {
    git(["checkout", "-q", "-B", proven.branch, targetSha], path, execFn);
  } catch {
    return { ok: false, reason: "checkout_failed" };
  }
  return cloneAtTarget(path, proven.branch, targetSha, execFn)
    ? { ok: true, path, branch: proven.branch }
    : { ok: false, reason: "head_mismatch" };
}
