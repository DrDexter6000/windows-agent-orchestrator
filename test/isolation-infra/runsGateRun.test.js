import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn as realSpawn, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, join } from "node:path";
import { runsCommand } from "../../src/commands/runs.js";
import {
  VERIFICATION_GATE_HELD_ENV,
  VERIFICATION_GATE_OFF_ENV,
  createVerificationGate,
} from "../../src/verificationGate.js";

// The canonical suite runs every file while holding the gate and passes HELD=1 down; this file tests the gate
// itself, so it starts from a machine where nobody holds it and the kill switch is off (each case sets what it needs).
delete process.env[VERIFICATION_GATE_HELD_ENV];
delete process.env[VERIFICATION_GATE_OFF_ENV];

const immediate = () => new Promise((resolve) => setImmediate(resolve));
const neverSleep = () => new Promise(() => {});

function fixture(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return {
    dir,
    leasePath: join(dir, "verification.lease"),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

function realGate(fx, identity, options = {}) {
  return createVerificationGate({
    leasePath: fx.leasePath,
    sink: options.sink ?? (() => {}),
    now: options.now ?? (() => 1_000_000),
    sleep: options.sleep ?? neverSleep,
    identity,
  });
}

async function withEnv(overrides, fn) {
  const saved = new Map();
  for (const [key, value] of Object.entries(overrides)) {
    saved.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return await fn();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

async function withExitCode(fn) {
  const saved = process.exitCode;
  try {
    await fn();
    return process.exitCode;
  } finally {
    process.exitCode = saved;
  }
}

test("runs gate --run holds an isolated lease, passes HELD, forwards exit code, and releases", async () => {
  const fx = fixture("wao-runs-gate-run-");
  let identity;
  let spawned;
  try {
    await withEnv({ [VERIFICATION_GATE_HELD_ENV]: undefined, [VERIFICATION_GATE_OFF_ENV]: undefined }, async () => {
      const exitCode = await withExitCode(() => runsCommand([
        "gate", "--run", "--", process.execPath, "-e",
        `process.exit(process.env.${VERIFICATION_GATE_HELD_ENV} === "1" ? 23 : 91)`,
      ], {}, {
        createGate: (value) => {
          identity = value;
          return realGate(fx, value);
        },
        spawn: (binary, args, options) => {
          spawned = { binary, args, options };
          const lease = JSON.parse(readFileSync(fx.leasePath, "utf8"));
          assert.equal(lease.owner, "host-command");
          assert.equal(lease.agentId, basename(process.execPath));
          return realSpawn(binary, args, options);
        },
      }));
      assert.equal(exitCode, 23);
    });
    assert.equal(identity.owner, "host-command");
    assert.equal(identity.agentId, basename(process.execPath));
    assert.equal(JSON.stringify(identity).includes("-e"), false);
    assert.equal(spawned.options.cwd, process.cwd());
    assert.equal(spawned.options.stdio, "inherit");
    assert.equal(spawned.options.env[VERIFICATION_GATE_HELD_ENV], "1");
    assert.notEqual(spawned.options.shell, true);
    assert.equal(existsSync(fx.leasePath), false);
  } finally {
    fx.cleanup();
  }
});

test("runs gate --run queues behind another holder and starts only after release", async () => {
  const fx = fixture("wao-runs-gate-queue-");
  let now = 1_000_000;
  const sleeps = [];
  const sleep = (ms) => new Promise((resolve) => sleeps.push({ ms, resolve }));
  const holder = realGate(fx, { owner: "scripts/canonical-test.mjs" }, { now: () => now });
  const lines = [];
  let spawnCount = 0;
  try {
    const held = await holder.acquire();
    assert.ok(held);
    const pending = runsCommand(["gate", "--run", "--", process.execPath, "secret-argument"], {}, {
      createGate: (identity) => realGate(fx, identity, { now: () => now, sleep, sink: (line) => lines.push(line) }),
      spawn: () => {
        spawnCount += 1;
        const child = new EventEmitter();
        child.kill = () => true;
        queueMicrotask(() => child.emit("close", 0, null));
        return child;
      },
    });
    await immediate();
    assert.equal(spawnCount, 0);
    assert.equal(JSON.parse(readFileSync(fx.leasePath, "utf8")).token, held.token);
    assert.ok(lines.some((line) => line.includes("waiting") && line.includes("scripts/canonical-test.mjs")));

    await held.release();
    const waiting = sleeps.shift();
    assert.ok(waiting);
    now += waiting.ms;
    waiting.resolve();
    await pending;

    assert.equal(spawnCount, 1);
    assert.equal(lines.some((line) => line.includes("secret-argument")), false);
    assert.equal(existsSync(fx.leasePath), false);
  } finally {
    fx.cleanup();
  }
});

test("runs gate --run kill switch executes directly without creating a gate or adding HELD", async () => {
  const fx = fixture("wao-runs-gate-off-");
  try {
    await withEnv({ [VERIFICATION_GATE_OFF_ENV]: "off", [VERIFICATION_GATE_HELD_ENV]: undefined }, async () => {
      const exitCode = await withExitCode(() => runsCommand([
        "gate", "--run", "--", process.execPath, "-e",
        `process.exit(process.env.${VERIFICATION_GATE_HELD_ENV} === undefined ? 0 : 92)`,
      ], {}, {
        createGate: () => { throw new Error("gate must not be created"); },
      }));
      assert.equal(exitCode, 0);
    });
    assert.equal(existsSync(fx.leasePath), false);
  } finally {
    fx.cleanup();
  }
});

test("runs gate --run fail-open executes without adding HELD", async () => {
  await withEnv({ [VERIFICATION_GATE_OFF_ENV]: undefined, [VERIFICATION_GATE_HELD_ENV]: undefined }, async () => {
    const exitCode = await withExitCode(() => runsCommand([
      "gate", "--run", "--", process.execPath, "-e",
      `process.exit(process.env.${VERIFICATION_GATE_HELD_ENV} === undefined ? 0 : 93)`,
    ], {}, {
      createGate: () => ({ acquire: async () => null }),
    }));
    assert.equal(exitCode, 0);
  });
});

test("runs gate --run rejects a missing command and --release conflict before gate creation", async () => {
  const deps = { createGate: () => { throw new Error("gate must not be created"); } };
  await assert.rejects(() => runsCommand(["gate", "--run"], {}, deps), /requires -- <command>/);
  await assert.rejects(() => runsCommand(["gate", "--run", "--"], {}, deps), /requires -- <command>/);
  await assert.rejects(
    () => runsCommand(["gate", "--release", "--run", "--", process.execPath], {}, deps),
    /mutually exclusive/,
  );
  // --run 之后的 --release 属于命令参数，不再按 gate 旗标解析（若被当 gate 旗标，command 为空会报 requires）。
  let spawned = null;
  const exitCode = await withEnv({ [VERIFICATION_GATE_OFF_ENV]: "off", [VERIFICATION_GATE_HELD_ENV]: undefined }, async () => withExitCode(() => runsCommand([
    "gate", "--run", process.execPath, "--release",
  ], {}, {
    createGate: deps.createGate,
    spawn: (binary, args) => {
      spawned = { binary, args };
      const child = new EventEmitter();
      queueMicrotask(() => child.emit("close", 0, null));
      return child;
    },
  })));
  assert.equal(exitCode, 0);
  assert.deepEqual(spawned, { binary: process.execPath, args: ["--release"] });
});

test("runs gate --run reports spawn failure, exits nonzero, and releases", async () => {
  const fx = fixture("wao-runs-gate-spawn-error-");
  const errors = [];
  const savedError = console.error;
  try {
    console.error = (...args) => errors.push(args.join(" "));
    const exitCode = await withExitCode(() => runsCommand(["gate", "--run", "--", process.execPath], {}, {
      createGate: (identity) => realGate(fx, identity),
      spawn: () => {
        const child = new EventEmitter();
        child.kill = () => true;
        queueMicrotask(() => child.emit("error", Object.assign(new Error("synthetic ENOENT"), { code: "ENOENT" })));
        return child;
      },
    }));
    assert.equal(exitCode, 1);
    assert.ok(errors.some((line) => line.includes("failed to start") && line.includes("synthetic ENOENT")));
    assert.equal(existsSync(fx.leasePath), false);
  } finally {
    console.error = savedError;
    fx.cleanup();
  }
});

test("runs gate --run Ctrl+C kills the tree, waits for child close, releases, and exits 130", async () => {
  const fx = fixture("wao-runs-gate-sigint-");
  const listenersBefore = new Set(process.listeners("SIGINT"));
  let child;
  let killOptions;
  try {
    const pending = runsCommand(["gate", "--run", "--", process.execPath], {}, {
      createGate: (identity) => realGate(fx, identity),
      spawn: () => {
        child = new EventEmitter();
        child.pid = 424242;
        return child;
      },
      killProcessTree: (pid, options) => {
        killOptions = options;
        assert.equal(pid, 424242);
        queueMicrotask(() => child.emit("close", null, "SIGINT"));
        return { called: true, exitCode: 0 };
      },
    });
    await immediate();
    const added = process.listeners("SIGINT").filter((listener) => !listenersBefore.has(listener));
    assert.equal(added.length, 1);
    const exitCode = await withExitCode(async () => {
      added[0]();
      await pending;
    });
    assert.equal(exitCode, 130);
    assert.deepEqual(killOptions, { ownChild: true });
    assert.equal(existsSync(fx.leasePath), false);
    assert.deepEqual(process.listeners("SIGINT").filter((listener) => !listenersBefore.has(listener)), []);
  } finally {
    fx.cleanup();
  }
});

test("runs gate --run resolves a bare command to a .cmd on PATH", { skip: process.platform !== "win32" }, async () => {
  const fx = fixture("wao-runs-gate-bare-cmd-");
  const command = "wao-fake-host-command";
  const argsFile = join(fx.dir, "args.json");
  const expectedArgs = ["two words", "--grep=foo", join(fx.dir, "file.txt")];
  try {
    writeFileSync(
      join(fx.dir, `${command}.cmd`),
      `@echo off\r\n"${process.execPath}" -e "require('fs').writeFileSync(process.argv[1],JSON.stringify(process.argv.slice(2)))" "${argsFile}" %*\r\nif errorlevel 1 exit /b 91\r\nif not "%${VERIFICATION_GATE_HELD_ENV}%"=="1" exit /b 92\r\nexit /b 17\r\n`,
      "utf8",
    );
    await withEnv({
      PATH: `${fx.dir}${delimiter}${process.env.PATH ?? ""}`,
      PATHEXT: ".CMD;.BAT;.EXE",
      [VERIFICATION_GATE_HELD_ENV]: undefined,
      [VERIFICATION_GATE_OFF_ENV]: undefined,
    }, async () => {
      const exitCode = await withExitCode(() => runsCommand([
        "gate", "--run", "--", command, ...expectedArgs,
      ], {}, {
        createGate: (identity) => realGate(fx, identity),
      }));
      assert.equal(exitCode, 17);
    });
    assert.deepEqual(JSON.parse(readFileSync(argsFile, "utf8")), expectedArgs);
    assert.equal(existsSync(fx.leasePath), false);
  } finally {
    fx.cleanup();
  }
});

test("runs gate --run bare command missing from PATH fails before gate creation", async () => {
  const fx = fixture("wao-runs-gate-bare-missing-");
  const errors = [];
  const savedError = console.error;
  try {
    console.error = (...args) => errors.push(args.join(" "));
    await withEnv({
      PATH: fx.dir,
      PATHEXT: ".CMD;.BAT;.EXE",
      [VERIFICATION_GATE_HELD_ENV]: undefined,
      [VERIFICATION_GATE_OFF_ENV]: undefined,
    }, async () => {
      const exitCode = await withExitCode(() => runsCommand([
        "gate", "--run", "--", "wao-command-that-does-not-exist",
      ], {}, {
        createGate: () => { throw new Error("missing command must fail before gate creation"); },
      }));
      assert.equal(exitCode, 1);
    });
    assert.ok(errors.some((line) => line.includes("failed to start") && line.includes("not found")));
    assert.equal(existsSync(fx.leasePath), false);
  } finally {
    console.error = savedError;
    fx.cleanup();
  }
});

test("runs gate --run SIGTERM kills the tree, releases, and exits 143", async () => {
  const fx = fixture("wao-runs-gate-sigterm-");
  const listenersBefore = new Set(process.listeners("SIGTERM"));
  let child;
  try {
    const pending = runsCommand(["gate", "--run", "--", process.execPath], {}, {
      createGate: (identity) => realGate(fx, identity),
      spawn: () => {
        child = new EventEmitter();
        child.pid = 424243;
        return child;
      },
      killProcessTree: (pid) => {
        assert.equal(pid, 424243);
        queueMicrotask(() => child.emit("close", null, "SIGTERM"));
        return { called: true, exitCode: 0 };
      },
    });
    await immediate();
    const added = process.listeners("SIGTERM").filter((listener) => !listenersBefore.has(listener));
    assert.equal(added.length, 1);
    const exitCode = await withExitCode(async () => {
      added[0]();
      await pending;
    });
    assert.equal(exitCode, 143);
    assert.equal(existsSync(fx.leasePath), false);
    assert.deepEqual(process.listeners("SIGTERM").filter((listener) => !listenersBefore.has(listener)), []);
  } finally {
    fx.cleanup();
  }
});

test("runs gate --run inherited HELD bypasses gate creation", async () => {
  await withEnv({ [VERIFICATION_GATE_OFF_ENV]: undefined, [VERIFICATION_GATE_HELD_ENV]: "1" }, async () => {
    const exitCode = await withExitCode(() => runsCommand([
      "gate", "--run", "--", process.execPath, "-e",
      `process.exit(process.env.${VERIFICATION_GATE_HELD_ENV} === "1" ? 0 : 94)`,
    ], {}, {
      createGate: () => { throw new Error("inherited HELD must not create a gate"); },
    }));
    assert.equal(exitCode, 0);
  });
});

test("runs gate --run rejects gate --format only when given before --run", async () => {
  let gateCalls = 0;
  const deps = {
    createGate: () => {
      gateCalls += 1;
      return { acquire: async () => null };
    },
    spawn: () => {
      const child = new EventEmitter();
      queueMicrotask(() => child.emit("close", 0, null));
      return child;
    },
  };
  await assert.rejects(
    () => runsCommand(["gate", "--format", "json", "--run", "--", process.execPath], {}, deps),
    /--run and --format are mutually exclusive/,
  );
  assert.equal(gateCalls, 0);

  // --format 在 --run 之后属于命令，不再按 gate 旗标解析（也不与 --run 报互斥）。
  let spawned = null;
  const exitCode = await withEnv({ [VERIFICATION_GATE_OFF_ENV]: "off", [VERIFICATION_GATE_HELD_ENV]: undefined }, async () => withExitCode(() => runsCommand([
    "gate", "--run", process.execPath, "--format", "json",
  ], {}, {
    ...deps,
    spawn: (binary, args) => {
      spawned = { binary, args };
      const child = new EventEmitter();
      queueMicrotask(() => child.emit("close", 0, null));
      return child;
    },
  })));
  assert.equal(exitCode, 0);
  assert.deepEqual(spawned, { binary: process.execPath, args: ["--format", "json"] });
});

test("runs gate --run rejects unsafe .cmd arguments before gate creation", { skip: process.platform !== "win32" }, async () => {
  const unsafe = ['a"&echo INJECTED&"b', "%VAR%", "a^b", "a&b", "a|b", "a<b", "a>b", "a!b", "a\rb", "a\nb", "C:\\foo\\"];
  let gateCalls = 0;
  const deps = {
    createGate: () => {
      gateCalls += 1;
      return { acquire: async () => null };
    },
    spawn: () => {
      const child = new EventEmitter();
      queueMicrotask(() => child.emit("close", 0, null));
      return child;
    },
  };
  for (const arg of unsafe) {
    await assert.rejects(
      () => runsCommand(["gate", "--run", "--", "tool.cmd", arg], {}, deps),
      /cmd\.exe.*无法原样传递/,
      `unsafe argument should be rejected: ${JSON.stringify(arg)}`,
    );
  }
  assert.equal(gateCalls, 0);
});

test("runs gate --run passes the same special arguments through to an .exe", async () => {
  const special = ['a"&echo INJECTED&"b', "%VAR%", "a^b", "a&b", "a|b", "a<b", "a>b", "a!b", "a\rb", "a\nb", "C:\\foo\\"];
  let spawned;
  const exitCode = await withExitCode(() => runsCommand([
    "gate", "--run", "--", process.execPath, ...special,
  ], {}, {
    createGate: () => ({ acquire: async () => null }),
    spawn: (binary, args, options) => {
      spawned = { binary, args, options };
      const child = new EventEmitter();
      queueMicrotask(() => child.emit("close", 0, null));
      return child;
    },
  }));
  assert.equal(exitCode, 0);
  assert.equal(spawned.binary, process.execPath);
  assert.deepEqual(spawned.args, special);
});

test("runs gate --run treats everything after --run as the command and strips only one immediately following --", async () => {
  const cases = [
    { argv: ["gate", "--run", "--", process.execPath, "test", "x"], expected: ["test", "x"] },
    { argv: ["gate", "--run", process.execPath, "test", "x"], expected: ["test", "x"] },
    { argv: ["gate", "--run", process.execPath, "test", "--", "x"], expected: ["test", "--", "x"] },
    { argv: ["gate", "--run", "--", process.execPath, "test", "--", "x"], expected: ["test", "--", "x"] },
    { argv: ["gate", "--run", "--", process.execPath, "--", "inner"], expected: ["--", "inner"] },
  ];
  for (const c of cases) {
    let spawned = null;
    await withEnv({ [VERIFICATION_GATE_OFF_ENV]: "off", [VERIFICATION_GATE_HELD_ENV]: undefined }, async () => {
      const exitCode = await withExitCode(() => runsCommand(c.argv, {}, {
        createGate: () => { throw new Error("gate must not be created"); },
        spawn: (binary, args) => {
          spawned = { binary, args };
          const child = new EventEmitter();
          queueMicrotask(() => child.emit("close", 0, null));
          return child;
        },
      }));
      assert.equal(exitCode, 0, JSON.stringify(c.argv));
      assert.ok(spawned, `command spawned for ${JSON.stringify(c.argv)}`);
      assert.equal(spawned.binary, process.execPath);
      assert.deepEqual(spawned.args, c.expected, JSON.stringify(c.argv));
    });
  }
  await assert.rejects(
    () => runsCommand(["gate", "--release", "--run", process.execPath], {}, {}),
    /mutually exclusive/,
  );
  await assert.rejects(
    () => runsCommand(["gate", "--format", "json", "--run", process.execPath], {}, {}),
    /mutually exclusive/,
  );
});

test("runs gate --run empty command usage error mentions PowerShell and recommends --run -- <command>", async () => {
  for (const argv of [["gate", "--run"], ["gate", "--run", "--"]]) {
    await assert.rejects(
      () => runsCommand(argv, {}, { createGate: () => { throw new Error("gate must not be created"); } }),
      (error) => {
        assert.match(error.message, /requires -- <command>/);
        assert.match(error.message, /PowerShell/);
        assert.match(error.message, /always write: runs gate --run -- <command>/);
        return true;
      },
    );
  }
});

test("runs gate rejects -- before --run as a usage error without running anything", async () => {
  for (const argv of [["gate", "--", "--run", process.execPath], ["gate", "--", "--run"]]) {
    let gateCreated = false;
    let spawned = false;
    await assert.rejects(
      () => runsCommand(argv, {}, {
        createGate: () => { gateCreated = true; throw new Error("gate must not be created"); },
        spawn: () => { spawned = true; throw new Error("must not spawn"); },
      }),
      (error) => {
        assert.match(error.message, /requires -- <command>/);
        assert.match(error.message, /always write: runs gate --run -- <command>/);
        assert.match(error.message, /PowerShell/);
        return true;
      },
    );
    assert.equal(gateCreated, false);
    assert.equal(spawned, false);
  }
});

test("resolveBinaryOnPath keeps PATH directory order before PATHEXT order", { skip: process.platform !== "win32" }, async () => {
  const fx = fixture("wao-resolve-path-order-");
  const first = join(fx.dir, "first");
  const second = join(fx.dir, "second");
  try {
    mkdirSync(first);
    mkdirSync(second);
    writeFileSync(join(first, "tool.cmd"), "@echo off\r\n", "utf8");
    writeFileSync(join(second, "tool.exe"), "not a real executable", "utf8");
    await withEnv({ PATH: `${first}${delimiter}${second}${delimiter}${process.env.PATH ?? ""}`, PATHEXT: ".EXE;.CMD;.BAT;.COM" }, async () => {
      const { resolveBinaryOnPath } = await import("../../src/backends/processBackend.js");
      assert.equal(await resolveBinaryOnPath("tool"), join(first, "tool.cmd"));
      writeFileSync(join(first, "tool.exe"), "not a real executable", "utf8");
      assert.equal(await resolveBinaryOnPath("tool"), join(first, "tool.exe"));
    });
  } finally {
    fx.cleanup();
  }
});

test("resolveBinaryOnPath appends PATHEXT to a name with a non-executable suffix", { skip: process.platform !== "win32" }, async () => {
  const fx = fixture("wao-resolve-other-suffix-");
  try {
    const expected = join(fx.dir, "tool.bar.cmd");
    writeFileSync(expected, "@echo off\r\n", "utf8");
    await withEnv({ PATH: `${fx.dir}${delimiter}${process.env.PATH ?? ""}`, PATHEXT: ".EXE;.CMD;.BAT;.COM" }, async () => {
      const { resolveBinaryOnPath } = await import("../../src/backends/processBackend.js");
      assert.equal(await resolveBinaryOnPath("tool.bar"), expected);
    });
  } finally {
    fx.cleanup();
  }
});

test("host-command agentId projection keeps safe executable names only", async () => {
  const { describePendingVerificationGate } = await import("../../src/application/verificationGateView.js");
  const view = { deliveryAvailable: true, verification: { status: "pending" }, acceptance: { status: "pending" } };
  const project = (agentId) => describePendingVerificationGate(view, "run_me", {
    createGate: () => ({ status: async () => ({ free: false, holder: { owner: "host-command", agentId } }) }),
  });
  assert.equal((await project("node.exe")).holder.agentId, "node.exe");
  assert.equal((await project("npm.cmd")).holder.agentId, "npm.cmd");
  for (const agentId of ["../npm", "a/b", "a\\b", "bad name", "x".repeat(129)]) {
    assert.equal("agentId" in (await project(agentId)).holder, false, `unsafe agentId omitted: ${agentId}`);
  }
});

test("runs gate --run SIGINT kills a real .cmd grandchild before releasing", { skip: process.platform !== "win32" }, async () => {
  const fx = fixture("wao-runs-gate-real-tree-");
  const script = join(fx.dir, "grandchild.cmd");
  const pidFile = join(fx.dir, "grandchild.pid");
  const listenersBefore = new Set(process.listeners("SIGINT"));
  let directPid = null;
  let grandchildPid = null;
  let pending;
  const alive = (pid) => {
    try { process.kill(pid, 0); return true; } catch { return false; }
  };
  try {
    writeFileSync(
      script,
      `@echo off\r\n"${process.execPath}" -e "require('fs').writeFileSync(process.argv[1],String(process.pid));setInterval(()=>{},1000)" "${pidFile}"\r\n`,
      "utf8",
    );
    pending = runsCommand(["gate", "--run", "--", script], {}, {
      createGate: (identity) => realGate(fx, identity),
      spawn: (binary, args, options) => {
        const child = realSpawn(binary, args, options);
        directPid = child.pid;
        return child;
      },
    });
    const deadline = Date.now() + 5000;
    while (!existsSync(pidFile) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.ok(existsSync(pidFile), "grandchild did not write its pid");
    grandchildPid = Number(readFileSync(pidFile, "utf8"));
    assert.ok(Number.isInteger(grandchildPid) && grandchildPid > 0);
    assert.equal(alive(grandchildPid), true);
    const added = process.listeners("SIGINT").filter((listener) => !listenersBefore.has(listener));
    assert.equal(added.length, 1);
    const exitCode = await withExitCode(async () => {
      added[0]();
      await pending;
    });
    assert.equal(exitCode, 130);
    assert.equal(alive(grandchildPid), false, "grandchild must be dead before the lease is released");
    assert.equal(existsSync(fx.leasePath), false);
  } finally {
    if (directPid) spawnSync("taskkill", ["/pid", String(directPid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
    if (grandchildPid && alive(grandchildPid)) {
      try { process.kill(grandchildPid, "SIGKILL"); } catch { /* already exited */ }
    }
    if (pending) await pending.catch(() => {});
    fx.cleanup();
  }
});
