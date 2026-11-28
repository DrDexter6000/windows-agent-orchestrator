// src/registryFileWrite.js
//
// 注册表私有文件的**安全写盘**零件（从 application/registryAlign.js 搬出，
// 第二段补锁/备份/旁路守卫）：一次性迁移脚本、onboarding 与 align 共用同一实现——
// 单一出处，不复制第二份。
//
// 语义：
//   - rewritesLosslessly：JSON.stringify 整份重写只允许改变空白（缩进/换行）；
//     数字写法（1.0、1e400、超安全整数）、重复键、字符串转义写法不同都判"有损"，
//     调用方必须拒写（写出的文件会改变未涉及值的写法）。
//   - sha256OfRaw：与读取侧（loadLanesConfig / 迁移脚本）同一个哈希公式。
//   - 写方串行化：同目录 `<原名>.wao-migrate.lock` 独占创建；锁已存在就抛 ELOCKED
//     （不等待、不抢占）。**所有会写注册表的写方**共用这把锁。
//   - 备份：`<原名>.bak-<stamp>[-n]`——先写同目录临时名（`<原名>.wao-tmp-<pid>`），
//     完整后用**独占复制**落到正式名（COPYFILE_EXCL）；同名就换号，绝不覆盖；
//     重试有上限。
//   - atomicReplaceRegistryFileSync：写临时文件 → beforeRename 复核 → 改名替换；
//     任何失败删临时文件并原样抛出（原文件不动）。
//   - gitIgnoreVerdict：仓库工作树内旁路文件名是否被 .gitignore 覆盖（git 失败=
//     "不能确认"，调用方按拒绝处理，绝不当成仓库外）。
//
// 本模块只用 node:fs/path/crypto/child_process（core 叶子；scripts 可下向 import）。
import { constants as fsConstants, copyFileSync, existsSync, openSync, closeSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";

/** 备份重试上限：同名备份超过这个数就放弃（不无限换号、不长期占锁）。 */
export const REGISTRY_BACKUP_MAX_ATTEMPTS = 100;

/** raw 原文（UTF-8 字符串）的 sha256 hex——与 src/dispatchResolution.js 的车道表哈希同公式。 */
export function sha256OfRaw(raw) {
  return createHash("sha256").update(raw, "utf8").digest("hex");
}

/**
 * 整份重写是否无损：原文去掉字符串外的空白后，必须与解析结果的紧凑序列化逐字相同。
 * @param {string} raw 原文
 * @param {object} doc JSON.parse(raw)
 * @returns {boolean}
 */
export function rewritesLosslessly(raw, doc) {
  let compact = "";
  let inString = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (inString) {
      compact += ch;
      if (ch === "\\") {
        compact += raw[i + 1] ?? "";
        i += 1;
      } else if (ch === "\"") {
        inString = false;
      }
    } else if (ch === "\"") {
      inString = true;
      compact += ch;
    } else if (ch !== " " && ch !== "\t" && ch !== "\n" && ch !== "\r") {
      compact += ch;
    }
  }
  return compact === JSON.stringify(doc);
}

/** 写锁路径（同目录、固定后缀）。 */
export function registryWriteLockPath(registryPath) {
  return `${registryPath}.wao-migrate.lock`;
}

/** 写盘临时文件名（同目录；固定前缀便于 git check-ignore 预判）。 */
export function registryTempPath(registryPath) {
  return `${registryPath}.wao-tmp-${process.pid}`;
}

/** 备份写临时名（与写盘临时名同前缀，可被同一条 .gitignore 规则覆盖）。 */
export function registryBackupTempPath(registryPath) {
  return `${registryTempPath(registryPath)}.backup`;
}

/** 备份候选名（n=0 无后缀）。 */
export function registryBackupName(registryPath, stamp, n = 0) {
  const base = registryPath.split(/[\\/]/).pop();
  return join(dirname(registryPath), n === 0 ? `${base}.bak-${stamp}` : `${base}.bak-${stamp}-${n}`);
}

/**
 * 独占写锁。锁已存在 → 抛 Error（code="ELOCKED"），不等待、不抢占。
 * @param {string} registryPath
 * @returns {string} 锁文件路径（交给 releaseRegistryWriteLock）
 */
export function acquireRegistryWriteLock(registryPath) {
  const lockPath = registryWriteLockPath(registryPath);
  try {
    const fd = openSync(lockPath, "wx");
    try {
      writeFileSync(fd, `${process.pid}\n`, "utf8");
    } catch (error) {
      // 写到一半失败：把已创建的锁文件清掉，不留锁。
      try { closeSync(fd); } catch { /* 已关闭 */ }
      try { unlinkSync(lockPath); } catch { /* 不在 */ }
      throw error;
    }
    closeSync(fd);
    return lockPath;
  } catch (error) {
    if (error?.code === "EEXIST") {
      const locked = new Error(`另一个写方正在运行（锁文件在场：${lockPath}）`);
      locked.code = "ELOCKED";
      throw locked;
    }
    throw error;
  }
}

/** 释放写锁（幂等）。 */
export function releaseRegistryWriteLock(lockPath) {
  if (typeof lockPath !== "string" || lockPath.length === 0) return;
  try { unlinkSync(lockPath); } catch { /* 已不在 */ }
}

/**
 * 逐字节备份：先写临时名，完整后用**独占复制**落到正式名（正式名必定完整，且绝不
 * 覆盖已有备份）；同名就换号，超过上限抛错。失败时清掉临时文件。
 * @param {string} registryPath 原文件路径
 * @param {string} stamp 时间戳片段（UTC，已去掉冒号）
 * @param {Buffer|string} buffer 原文件逐字节内容
 * @param {{maxAttempts?: number, onCandidate?: (path:string, index:number)=>void}} [options]
 *   onCandidate：逐个候选名回调（调用方用它做 git check-ignore 预判）。
 * @returns {string} 实际备份路径
 */
export function writeBackupExclusive(registryPath, stamp, buffer, options = {}) {
  const maxAttempts = options.maxAttempts ?? REGISTRY_BACKUP_MAX_ATTEMPTS;
  const tmpPath = registryBackupTempPath(registryPath);
  try {
    writeFileSync(tmpPath, buffer, { flag: "wx" });
  } catch (error) {
    // EEXIST = 这个临时名不是本次调用建的，不能删别人的文件；其它错误清掉半成品。
    if (error?.code !== "EEXIST") {
      try { unlinkSync(tmpPath); } catch { /* 不在 */ }
    }
    throw error;
  }
  try {
    for (let n = 0; n < maxAttempts; n += 1) {
      const candidate = registryBackupName(registryPath, stamp, n);
      options.onCandidate?.(candidate, n);
      try {
        copyFileSync(tmpPath, candidate, fsConstants.COPYFILE_EXCL);
        return candidate;
      } catch (error) {
        if (error?.code !== "EEXIST") throw error;
      }
    }
    throw new Error(`备份同名重试 ${maxAttempts} 次仍冲突——放弃（原文件不动）`);
  } finally {
    try { unlinkSync(tmpPath); } catch { /* 已不在 */ }
  }
}

/**
 * 原子替换：写同目录临时文件 → `beforeRename(tempPath)` 复核（抛错=放弃）→ 改名。
 * 任何失败都删临时文件、原文件不动。
 * @param {string} filePath 目标文件
 * @param {string|Buffer} content 新内容
 * @param {{beforeRename?: (tempPath:string)=>void, renameFn?: Function}} [options]
 */
export function atomicReplaceRegistryFileSync(filePath, content, options = {}) {
  const renameFn = options.renameFn ?? renameSync;
  const tmpPath = registryTempPath(filePath);
  try {
    writeFileSync(tmpPath, content, { flag: "w" });
    options.beforeRename?.(tmpPath);
    renameFn(tmpPath, filePath);
  } catch (error) {
    try { unlinkSync(tmpPath); } catch { /* 已不在 */ }
    throw error;
  }
}

/** git 目录可判定结果："outside" | "inside" | "unknown"（git 不存在/失败）。 */
export function gitWorkTreeVerdict(dir) {
  try {
    const out = execFileSync("git", ["rev-parse", "--is-inside-work-tree"], {
      cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    }).trim();
    if (out === "true") return "inside";
    if (out === "false") return "outside";
    return "unknown";
  } catch (error) {
    // `git rev-parse` 在"不在工作树内"时非零退出（stderr 有 fatal: not a git repository）。
    const stderr = String(error?.stderr ?? "");
    if (/not a git repository/i.test(stderr)) return "outside";
    return "unknown";
  }
}

/** 单个文件名是否被 .gitignore 覆盖："ignored" | "not-ignored" | "unknown"。 */
export function gitIgnoreVerdict(dir, fileName) {
  try {
    execFileSync("git", ["check-ignore", "-q", fileName], {
      cwd: dir, stdio: ["ignore", "ignore", "ignore"],
    });
    return "ignored"; // exit 0 = 被忽略
  } catch (error) {
    if (error?.status === 1) return "not-ignored";
    return "unknown";
  }
}

/**
 * 三个旁路名（锁、写盘临时名、当前备份候选）在仓库工作树内时的忽略判定。
 * 返回 {ok, verdicts}：verdicts = [{name, verdict}]；ok=false 时调用方拒绝写盘
 *（git 失败按"不能确认"拒绝，绝不当成仓库外）。
 * @param {string} registryPath
 * @param {string} stamp
 * @param {number} [backupIndex]
 */
export function sidecarIgnoreVerdicts(registryPath, stamp, backupIndex = 0) {
  const dir = dirname(registryPath);
  const workTree = gitWorkTreeVerdict(dir);
  if (workTree === "outside") return { ok: true, verdicts: [] };
  const names = [
    registryWriteLockPath(registryPath),
    registryTempPath(registryPath),
    registryBackupTempPath(registryPath),
    registryBackupName(registryPath, stamp, backupIndex),
  ].map((p) => p.split(/[\\/]/).pop());
  const verdicts = names.map((name) => ({ name, verdict: gitIgnoreVerdict(dir, name) }));
  const ok = verdicts.every((v) => v.verdict === "ignored");
  return { ok, verdicts, workTree };
}
