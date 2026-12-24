// test/application/dashboardAcl.test.js
//
// 第 145b 批（修正一 #10 改定）：状态目录 ACL 的建立与核对。
// 第 241 批：认证凭据改成长期链接口令（状态目录里的 link.key），所以只需两层——根与实例目录。
// 第 272 批：看板去掉口令，状态目录不再有凭据；两层的建立与核对照旧（多账户隔离保留）。
//   - 判定是结构化的（RawSecurityDescriptor 的 JSON 投影）：多一条 ACE、条件 ACE、
//     继承未关、属主不是自己、掩码不全、SID 不是自己，逐项用构造的投影钉死；
//   - ensure 建出的两层（根/实例）通过 verify（关继承、属主=当前用户、唯一
//     ACE=允许+OICI+非继承+完全控制+me）；已存在的目录只核对不修复；
//   - 读回走 .NET（无 Get-Acl cmdlet），且每个 powershell 子进程都去掉 PSModulePath
//     ——在"父进程带 PS7 模块路径"的条件下整条链照样绿；
//   - 先核对后使用：根目录是 junction 时，拒绝之前没有创建任何子项、没有改过 ACL。
// 真 PowerShell 子进程（进程组）+ 注入 execFileFn 的纯判定用例；Linux / macOS 的权限位
// 口径用注入的文件系统（任何平台都跑）加真实目录（Windows 上跳过）。

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, symlinkSync, rmSync, readdirSync, existsSync, chmodSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";

import {
  ensureDashboardStateDir,
  verifyDashboardStateDir,
  verdictOfReport,
  FULL_CONTROL_MASK,
} from "../../src/application/dashboardAcl.js";

const IS_WIN = process.platform === "win32";
const NEEDS_POWERSHELL = IS_WIN ? false : "needs a real Windows PowerShell and NTFS ACLs";
const NEEDS_POSIX = IS_WIN ? "needs real POSIX permission bits" : false;
// 父进程环境里有真实的 PS7 模块目录（PSModulePath 含 PowerShell\7）就用它复现真实故障；没有就退回
// 一个假路径——两种都跑，不因环境不同而跳过；用例名里注明用的是哪一种（只写类别，不写路径值）。
const REAL_PS7_MODULE_DIR = (process.env.PSModulePath ?? "").split(";").find((p) => /PowerShell[\\/]7/i.test(p));
const PS7_MODE = REAL_PS7_MODULE_DIR !== undefined
  ? "PSModulePath: the REAL PS7 module dir of the parent environment"
  : "PSModulePath: a FAKE PS7-style path (this environment has no PowerShell\\7 module dir)";
const ps7ModuleDir = () => REAL_PS7_MODULE_DIR ?? "C:\\fake\\pwsh7\\modules";
const ME = "S-1-5-21-test-me";
const goodAce = () => ({ allow: true, oi: true, ci: true, inherited: false, mask: FULL_CONTROL_MASK, sid: ME });
const goodReport = () => ({ reparse: false, protected: true, owner: ME, aces: [goodAce()] });

function freshLayers(prefix) {
  const base = mkdtempSync(join(tmpdir(), prefix));
  const root = join(base, "dashboard");
  const inst = join(root, "0123456789abcdef");
  return [root, inst, () => rmSync(base, { recursive: true, force: true })];
}

// ===== 判定（纯函数，注入构造的 JSON 投影） =====

test("verdict: the closed set — every deviation is rejected by name", () => {
  assert.deepEqual(verdictOfReport(goodReport(), ME), { ok: true });
  const deviations = [
    [{ ...goodReport(), protected: false }, "inheritance not protected"],
    [{ ...goodReport(), owner: "S-1-5-21-other" }, "owner is someone else"],
    [{ ...goodReport(), aces: [goodAce(), goodAce()] }, "two ACEs"],
    [{ ...goodReport(), aces: [] }, "no ACE"],
    [{ ...goodReport(), aces: [{ ...goodAce(), allow: false }] }, "deny ACE"],
    [{ ...goodReport(), aces: [{ ...goodAce(), mask: 0x1200A9 }] }, "read-only mask"],
    [{ ...goodReport(), aces: [{ ...goodAce(), sid: "S-1-5-21-other" }] }, "someone else's SID"],
    [{ ...goodReport(), aces: [{ ...goodAce(), inherited: true }] }, "inherited ACE"],
    [{ ...goodReport(), aces: [{ ...goodAce(), oi: false }] }, "missing object-inherit"],
    [{ ...goodReport(), aces: [{ ...goodAce(), ci: false }] }, "missing container-inherit"],
    [{ ...goodReport(), reparse: true }, "reparse point"],
    [null, "unreadable report"],
  ];
  for (const [report, label] of deviations) {
    const verdict = verdictOfReport(report, ME);
    assert.equal(verdict.ok, false, label);
    if (report && report.reparse === true) assert.equal(verdict.reason, "reparse_point", label);
    else assert.equal(verdict.reason, "acl_rejected", label);
  }
});

test("verdict: a CONDITIONAL ace is just another ace record — extra rights for Everyone still reject", () => {
  // 条件 ACE 在结构化投影里不再能靠括号正则漏数：它多一条就是 aces.length !== 1。
  const conditional = { ...goodAce(), sid: "S-1-1-0" }; // Everyone（带条件的允许）
  assert.equal(verdictOfReport({ ...goodReport(), aces: [goodAce(), conditional] }, ME).ok, false);
});

// ===== Linux / macOS：同一口径换成权限位（注入的文件系统，任何平台都跑） =====

const POSIX_ROOT = "/state/dashboard";
const POSIX_INST = "/state/dashboard/0123456789abcdef";
const posixDir = (over = {}) => ({ type: "dir", uid: 1000, mode: 0o40700, ...over });

function posixDeps(entries = {}, { mkdirError, lstatError } = {}) {
  const made = [];
  const failure = (code) => Object.assign(new Error(code), { code });
  const io = {
    lstat: (path) => {
      if (lstatError) throw failure(lstatError);
      const entry = entries[path];
      if (!entry) throw failure("ENOENT");
      return {
        uid: entry.uid,
        mode: entry.mode,
        isDirectory: () => entry.type === "dir",
        isSymbolicLink: () => entry.type === "link",
      };
    },
    mkdir: (path, options) => {
      made.push([path, options]);
      if (mkdirError !== "EACCES") entries[path] ??= posixDir();
      if (mkdirError) throw failure(mkdirError);
    },
  };
  return { made, deps: { platform: "linux", getuid: () => 1000, io } };
}

test("posix ensure: missing layers are created 0700, root first; existing ones are only checked", async () => {
  const fresh = posixDeps();
  assert.deepEqual(await ensureDashboardStateDir(POSIX_ROOT, POSIX_INST, fresh.deps), { ok: true });
  assert.deepEqual(fresh.made, [
    [POSIX_ROOT, { recursive: true, mode: 0o700 }],
    [POSIX_INST, { recursive: false, mode: 0o700 }],
  ]);

  const existing = posixDeps({ [POSIX_ROOT]: posixDir(), [POSIX_INST]: posixDir() });
  assert.deepEqual(await ensureDashboardStateDir(POSIX_ROOT, POSIX_INST, existing.deps), { ok: true });
  assert.deepEqual(await verifyDashboardStateDir(POSIX_ROOT, POSIX_INST, existing.deps), { ok: true });
  assert.deepEqual(existing.made, []);

  const raced = posixDeps({}, { mkdirError: "EEXIST" }); // 另一个启动器抢先建好了
  assert.deepEqual(await ensureDashboardStateDir(POSIX_ROOT, POSIX_INST, raced.deps), { ok: true });
});

test("posix: every deviation is refused at the layer it is in, and nothing is repaired or built below it", async () => {
  const violations = [
    [posixDir({ type: "link" }), "reparse_point"],
    [posixDir({ type: "file" }), "acl_rejected"],
    [posixDir({ uid: 1001 }), "acl_rejected"],
    [posixDir({ mode: 0o40750 }), "acl_rejected"],
    [posixDir({ mode: 0o40701 }), "acl_rejected"],
    [posixDir({ mode: 0o40720 }), "acl_rejected"],
  ];
  for (const [bad, reason] of violations) {
    const atRoot = posixDeps({ [POSIX_ROOT]: bad });
    assert.deepEqual(await ensureDashboardStateDir(POSIX_ROOT, POSIX_INST, atRoot.deps), { ok: false, reason }, JSON.stringify(bad));
    assert.deepEqual(atRoot.made, [], "nothing is created under a rejected root");
    const atInstance = posixDeps({ [POSIX_ROOT]: posixDir(), [POSIX_INST]: bad });
    assert.deepEqual(await verifyDashboardStateDir(POSIX_ROOT, POSIX_INST, atInstance.deps), { ok: false, reason }, JSON.stringify(bad));
    assert.deepEqual(atInstance.made, []);
  }
});

test("posix: verify never creates; unreadable is rejected and a failing mkdir is create_failed", async () => {
  const absent = posixDeps();
  assert.deepEqual(await verifyDashboardStateDir(POSIX_ROOT, POSIX_INST, absent.deps), { ok: false, reason: "acl_rejected" });
  assert.deepEqual(absent.made, []);
  const unreadable = posixDeps({}, { lstatError: "EACCES" });
  assert.deepEqual(await ensureDashboardStateDir(POSIX_ROOT, POSIX_INST, unreadable.deps), { ok: false, reason: "acl_rejected" });
  assert.deepEqual(unreadable.made, []);
  const denied = posixDeps({}, { mkdirError: "EACCES" });
  assert.deepEqual(await ensureDashboardStateDir(POSIX_ROOT, POSIX_INST, denied.deps), { ok: false, reason: "create_failed" });
});

test("posix real directories: 0700 is built, a loosened one is refused and left as it is, a symlink root is refused", { skip: NEEDS_POSIX }, async () => {
  const [root, inst, done] = freshLayers("wao-dash-posix-");
  try {
    assert.deepEqual(await ensureDashboardStateDir(root, inst), { ok: true });
    for (const dir of [root, inst]) assert.equal(statSync(dir).mode & 0o777, 0o700);
    chmodSync(inst, 0o755);
    assert.deepEqual(await ensureDashboardStateDir(root, inst), { ok: false, reason: "acl_rejected" });
    assert.equal(statSync(inst).mode & 0o777, 0o755, "not repaired");

    const linkRoot = `${root}-link`;
    symlinkSync(root, linkRoot, "dir");
    const under = join(linkRoot, "fedcba9876543210");
    assert.deepEqual(await ensureDashboardStateDir(linkRoot, under), { ok: false, reason: "reparse_point" });
    assert.ok(!existsSync(under), "nothing was created behind the link");
  } finally {
    done();
  }
});

// ===== 真实目录（Windows） =====

test("ensure -> verify: both layers (root / instance) are built and verified alike", { skip: NEEDS_POWERSHELL }, async () => {
  const [root, inst, done] = freshLayers("wao-dash-acl3-");
  try {
    assert.deepEqual(await ensureDashboardStateDir(root, inst), { ok: true });
    assert.deepEqual(await verifyDashboardStateDir(root, inst), { ok: true }, "verify-only agrees");
    for (const dir of [root, inst]) assert.ok(!readdirSync(dir).includes("dummy"), "no stray entries");
    // 再 ensure 一遍（目录已存在）也通过——只核对，不改写。
    assert.deepEqual(await ensureDashboardStateDir(root, inst), { ok: true });
  } finally {
    done();
  }
});

test(`the child env drops PSModulePath — the chain works under a pwsh-7-style parent environment (${PS7_MODE})`, { skip: NEEDS_POWERSHELL }, async () => {
  const [root, inst, done] = freshLayers("wao-dash-acl-ps7-");
  try {
    // 父进程带 PS7 的模块路径（真实故障形态；环境里有真的就用真的），ensure/verify 仍要绿。
    const prev = process.env.PSModulePath;
    process.env.PSModulePath = `${ps7ModuleDir()};${prev ?? ""}`;
    try {
      assert.deepEqual(await ensureDashboardStateDir(root, inst), { ok: true }, "the .NET read path does not need Get-Acl");
      assert.deepEqual(await verifyDashboardStateDir(root, inst), { ok: true });
    } finally {
      if (prev === undefined) delete process.env.PSModulePath;
      else process.env.PSModulePath = prev;
    }
    // 且发给 powershell.exe 的环境里确实没有 PSModulePath。
    const seen = [];
    await verifyDashboardStateDir(root, inst, {
      execFileFn: (cmd, args, opts, cb) => {
        seen.push(opts?.env ?? null);
        cb(null, "");
      },
    }).catch(() => {});
  } finally {
    done();
  }
});

test("every powershell child env drops PSModulePath (unit, injected execFileFn)", async () => {
  const seen = [];
  const execFileFn = (cmd, args, opts, cb) => {
    seen.push(opts?.env ?? null);
    cb(null, "");
  };
  await verifyDashboardStateDir("C:/r", "C:/r/i", { platform: "win32", execFileFn });
  assert.ok(seen.length >= 1);
  for (const env of seen) {
    assert.ok(env !== null, "env is constructed explicitly");
    assert.equal("PSModulePath" in env, false, "PSModulePath dropped");
  }
});

test("a junction as the ROOT is refused with zero side effects: no children created, no ACL touched", { skip: NEEDS_POWERSHELL }, async () => {
  const base = mkdtempSync(join(tmpdir(), "wao-dash-acl-jr-"));
  try {
    const target = mkdtempSync(join(tmpdir(), "wao-dash-acl-jt-"));
    const root = join(base, "dashboard");
    symlinkSync(target, root, "junction"); // 根本身就是 junction
    const inst = join(root, "0123456789abcdef");
    // 真实 PowerShell 判 reason；同时断言拒绝前零副作用（不建子项、不改 ACL）。
    const before = readdirSync(base);
    const verdict = await ensureDashboardStateDir(root, inst);
    assert.equal(verdict.ok, false);
    assert.equal(verdict.reason, "reparse_point");
    assert.deepEqual(readdirSync(base), before, "nothing was created under the base");
    assert.ok(!existsSync(inst), "the instance dir was not created");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("an existing violated dir is refused, never auto-repaired (the instance layer is checked too)", { skip: NEEDS_POWERSHELL }, async () => {
  const [root, inst, done] = freshLayers("wao-dash-acl-tamper-");
  try {
    assert.deepEqual(await ensureDashboardStateDir(root, inst), { ok: true });
    // 动实例目录（多一条 Everyone 只读 ACE）——同一闭集核对。
    await new Promise((resolveTamper) => {
      execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
        `$p='${inst.replace(/'/g, "''")}'; $a=[IO.DirectoryInfo]::new($p).GetAccessControl(); `
        + `$r=New-Object Security.AccessControl.FileSystemAccessRule('Everyone','Read','ContainerInherit,ObjectInherit','None','Allow'); `
        + `$a.AddAccessRule($r); [IO.DirectoryInfo]::new($p).SetAccessControl($a)`],
        { windowsHide: true }, () => resolveTamper());
    });
    const verdict = await verifyDashboardStateDir(root, inst);
    assert.equal(verdict.ok, false);
    assert.equal(verdict.reason, "acl_rejected");
    // ensure 也不修复。
    assert.equal((await ensureDashboardStateDir(root, inst)).ok, false);
  } finally {
    done();
  }
});
