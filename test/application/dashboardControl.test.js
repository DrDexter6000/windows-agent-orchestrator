// test/application/dashboardControl.test.js
//
// 第 145b 批（修正一改定）：`wao dashboard` 的拉起/复用/停机状态机。
// 第 241 批：启动码退役，改为"每个运行目录一个长期链接口令"+"记住上次端口"。
//
// 两层：
//   - 纯注入 io（快照、五查、三态、文案）——probe/health/spawn 假件，判定逻辑全查；
//   - 真文件时序（修正一 #5 要求"真并发、真实文件，不能用比真实实现更强的假件"）——
//     锁/发布/清理/口令文件走真实实现（原子建锁、内容核对的接管、按代际删除、独占创建口令、
//     原子换口令），只有进程/端口/健康探测与 WMI 是假件（它们不是被测时序）。
// 真实端到端（真 WMI）在 ownerDashboardE2e.test.js。

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, readdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  launchDashboard,
  rotateDashboardLink,
  dashboardStatus,
  dashboardStop,
  dashboardRestart,
  buildServeCommandLine,
  defaultControlIo,
  DASHBOARD_CONTROL_ERRORS,
  dashboardControlErrorText,
} from "../../src/application/dashboardControl.js";
import {
  normalizeRunDir, stateDirFor, linkKeyFileOf, DASHBOARD_PUBLISH_MARGIN_MS, DASHBOARD_INSTANCE_POLL_MS, DASHBOARD_LAUNCH_DEADLINE_MS,
  DASHBOARD_LOCK_FUTURE_TOLERANCE_MS, DASHBOARD_STOP_BUDGET_MS,
} from "../../src/application/dashboardPaths.js";
import {
  readInstanceRecordEx, publishInstanceRecord, readCandidateRecord, readResultRecord, removeResultRecord,
  createLaunchLock, readLaunchLock, takeOverStaleLock, writeStopRequest, lockFileName,
  removeLaunchLockIfGeneration, removeCandidateRecord, sweepStateDirLeftovers, readLastPortRecord, writeLastPortRecord, readLaunchLockGenerationSync,
} from "../../src/application/dashboardFiles.js";
import { ensureLinkKey, inspectLinkKey, keyFingerprint, readLinkKey, rotateLinkKey, verifyLinkKey } from "../../src/application/dashboardLink.js";

const RUN_DIR = "d:/proj/runs";
const STATE_ROOT = "c:/state";
const GEN_A = "aaaaaaaaaaaaaaaa";
const NONCE = "ab".repeat(16);
const TREE = "f".repeat(40);
const BUILD = { readable: true, srcTree: TREE, dirty: false };

/** 假世界里一个个不同的口令（64 位十六进制形状，便于断言"换没换"）。 */
const hexKey = (n) => n.toString(16).padStart(64, "0");

function instanceRecord(overrides = {}) {
  return {
    protocol: 2, runDir: RUN_DIR, pid: 4242, processCreatedAt: 1_700_000_000_000,
    port: 8123, nonce: NONCE, generation: GEN_A, build: BUILD, ...overrides,
  };
}

/**
 * 一个可控的世界（纯注入 io）：所有事实都是闭包里的可变状态，时钟随 sleep 前进。
 * 默认长着一个"完美可复用"的实例；各用例按需改写。readInstanceEx 是三态读取。
 */
function makeWorld(overrides = {}) {
  const w = {
    now: 1_000_000,
    spawned: [],
    published: 0,
    resultsRemoved: 0,
    keys: [],
    rotations: 0,
    keySeq: 0,
    linkKey: hexKey(0x11),
    linkKeyState: "absent", // absent | ok | corrupt | unreadable（只有"读到坏内容"才修）
    failWriteLastPort: false,
    // 发布记录 = 最近一次成功发布的端口 + 当时口令指纹（第 241 批续修）。
    record: null,
    lastPort: null, // 兼容旧断言：writeLastPortRecord 时同步写一份端口（= record.port）
    lockGenerationOverride: undefined, // 让用例表达"提交前锁已被别人接管"
    readStatus: "present", // absent | error | present
    recordOverride: undefined, // 让 fake 能表达"raw 活着但闭集形状不合"
    candidate: null,
    result: null,
    lock: null,
    stopRequests: [],
    identity: { 4242: "same" },
    listeners: { 8123: [4242] },
    healthByPort: { 8123: { ok: true, nonce: NONCE } },
    spawnOk: true,
    buildNow: BUILD,
    spawnDelayMs: 0,
    onSpawn: null,
    released: [],        // releaseLock 收到的代际
    swept: [],           // sweepLeftovers 收到的参数
    candidatesRemoved: [],
    ...overrides,
  };
  // 旧用例用 lastPort 表达"上次发布了这个端口"：等价于一条与当前口令对得上的发布记录。
  if (w.record === null && Number.isInteger(overrides.lastPort)) {
    w.record = { port: overrides.lastPort, keyFingerprint: keyFingerprint(w.linkKey) };
  }
  const io = {
    now: () => w.now,
    sleep: async (ms) => { w.now += ms; },
    ensureStateDir: async () => ({ ok: true }),
    verifyStateDir: async () => ({ ok: true }),
    stateDirPresent: async () => true,
    readInstanceEx: async () => {
      if (w.readStatus === "absent") return { status: "absent" };
      if (w.readStatus === "error") return { status: "error" };
      const inst = w.instance ?? null;
      if (inst === null) return { status: "present", raw: null, record: null };
      return { status: "present", raw: inst, record: w.recordOverride === undefined ? inst : w.recordOverride };
    },
    publishInstance: async () => { w.published += 1; },
    readCandidate: async () => w.candidate ?? null,
    readResult: async () => w.result ?? null,
    removeResult: async () => { w.resultsRemoved += 1; w.result = null; },
    createLock: async (dir, generation, deadline) => {
      if (w.lock === null) { w.lock = { generation, deadline }; return { ok: true }; }
      return { ok: false, lock: w.lock };
    },
    readLock: async () => w.lock ?? null,
    takeOverStale: async (dir, expectedGeneration) => {
      if (w.lock !== null && w.lock.generation === expectedGeneration) { w.lock = null; return true; }
      return false;
    },
    releaseLock: async (dir, generation) => {
      w.released.push(generation);
      if (w.lock !== null && w.lock.generation === generation) { w.lock = null; return true; }
      return false;
    },
    sweepLeftovers: async (dir, opts) => { w.swept.push(opts); return 0; },
    removeCandidate: async (dir, generation) => { w.candidatesRemoved.push(generation); },
    writeStopRequest: async (dir, generation, nonce) => { w.stopRequests.push({ generation, nonce }); },
    probeIdentity: async (pid) => w.identity[pid] ?? "gone",
    listenerPids: async (port) => w.listeners[port] ?? [],
    health: async (port) => w.healthByPort[port] ?? { ok: false },
    spawnServe: async ({ generation, deadline, port }) => {
      w.spawned.push({ generation, deadline, port, at: w.now, lock: w.lock === null ? null : { ...w.lock } }); // lock：spawn 那一刻的锁（用完即删，事后看不到）；at：spawn 的时刻
      if (w.onSpawn !== null) await w.onSpawn(generation);
      if (!w.spawnOk) return { ok: false, detail: "WMI ReturnValue=8" };
      // 真子进程会绑在要求的端口上；没要求就随机。夹具按这个口径报告候选端口。
      const candidatePort = Number.isInteger(port) && port > 0 ? port : 9001;
      w.candidate ??= { port: candidatePort, pid: 777, nonce: NONCE, processCreatedAt: 1_700_000_001_000, build: BUILD };
      w.identity[777] = "same";
      w.listeners[candidatePort] = [777];
      w.healthByPort[candidatePort] = { ok: true, nonce: NONCE };
      return { ok: true, pid: 777 };
    },
    ensureLinkKey: async () => {
      if (w.linkKeyState === "corrupt") return { ok: false, reason: "corrupt" };
      if (w.linkKeyState === "unreadable") return { ok: false, reason: "unreadable" };
      const created = w.linkKeyState === "absent";
      w.linkKeyState = "ok";
      w.keys.push(w.linkKey);
      return { ok: true, key: w.linkKey, created };
    },
    rotateLinkKey: async (dir, opts = {}) => {
      if (typeof opts.assertCommit === "function") opts.assertCommit(); // 真实实现：提交前复核锁
      w.keySeq += 1;
      w.rotations += 1;
      w.linkKey = hexKey(0x100 + w.keySeq);
      w.linkKeyState = "ok";
      w.keys.push(w.linkKey);
      return { key: w.linkKey };
    },
    inspectLinkKey: async () => (w.linkKeyState === "ok" ? { status: "ok", key: w.linkKey } : { status: w.linkKeyState }),
    readLinkKey: async () => (w.linkKeyState === "ok" ? w.linkKey : null),
    lockGeneration: () => (w.lockGenerationOverride !== undefined ? w.lockGenerationOverride : (w.lock?.generation ?? null)),
    readLastPortRecord: async () => (w.record === null ? null : { ...w.record }),
    writeLastPortRecord: async (dir, record) => {
      if (w.failWriteLastPort) throw Object.assign(new Error("EACCES"), { code: "EACCES" });
      w.record = { ...record };
      w.lastPort = record.port;
    },
    buildSnapshot: async () => w.buildNow,
  };
  return { w, io };
}

const launched = (world) => world.published === 1 && world.spawned.length === 1;

// ===== 复用（三态 + 先判活） =====

test("reuse: every check passes -> reused, no spawn, the link key is ensured, build note same", async () => {
  const { w, io } = makeWorld({ instance: instanceRecord() });
  const out = await launchDashboard({ runDir: RUN_DIR, stateRoot: STATE_ROOT, io });
  assert.equal(out.outcome, "reused");
  assert.equal(out.port, 8123);
  assert.equal(out.key, w.linkKey);
  assert.equal(out.portChanged, false, "the same port as the remembered one (none yet)");
  assert.equal(w.lastPort, 8123, "the published port is remembered");
  assert.equal(out.buildNote, "same");
  assert.equal(w.spawned.length, 0);
  assert.equal(w.published, 0);
});

test("reuse (145b-fix): a LIVE instance with a foreign protocol refuses (restart hint, no link)", async () => {
  const { w, io } = makeWorld({ instance: instanceRecord({ protocol: 1 }) });
  await assert.rejects(
    () => launchDashboard({ runDir: RUN_DIR, stateRoot: STATE_ROOT, io }),
    (error) => {
      assert.equal(error.code, "protocol_incompatible");
      assert.match(error.message, /restart/);
      return true;
    },
  );
  assert.equal(w.keys.length, 0, "no link key was touched");
});

test("reuse (145b-fix): a DEAD record with a foreign protocol is stale — both launch and restart may replace it", async () => {
  const dead = makeWorld({ instance: instanceRecord({ protocol: 1 }), identity: {} }); // pid 4242 不在
  const out = await launchDashboard({ runDir: RUN_DIR, stateRoot: STATE_ROOT, io: dead.io });
  assert.equal(out.outcome, "launched", "a dead old-protocol record does not wedge the command forever");
  assert.ok(launched(dead.w));
  const dead2 = makeWorld({ instance: instanceRecord({ protocol: 1 }), identity: {} });
  const restarted = await dashboardRestart({ runDir: RUN_DIR, stateRoot: STATE_ROOT, io: dead2.io });
  assert.equal(restarted.outcome, "launched", "restart flows through stop(no_instance) into a fresh launch");
});

test("reuse (145b-fix): an UNREADABLE record is instance_unresponsive — never treated as an empty dir", async () => {
  const { w, io } = makeWorld({ readStatus: "error" });
  await assert.rejects(
    () => launchDashboard({ runDir: RUN_DIR, stateRoot: STATE_ROOT, io }),
    (error) => error.code === "instance_unresponsive",
  );
  assert.equal(w.spawned.length, 0, "no launch on an unreadable record");
});

test("reuse (145b-fix): a LIVE record whose shape is not the closed set is unresponsive, not launchable", async () => {
  const { io } = makeWorld({ instance: { ...instanceRecord(), extra: 1 }, recordOverride: null, identity: { 4242: "same" } });
  await assert.rejects(
    () => launchDashboard({ runDir: RUN_DIR, stateRoot: STATE_ROOT, io }),
    (error) => error.code === "instance_unresponsive",
  );
});

test("reuse: an explicit --port that differs from the record is a fixed error", async () => {
  const { io } = makeWorld({ instance: instanceRecord() });
  await assert.rejects(
    () => launchDashboard({ runDir: RUN_DIR, stateRoot: STATE_ROOT, port: 9999, io }),
    (error) => error.code === "port_conflict",
  );
});

test("reuse: pid/port fine but /health silent -> instance_unresponsive, never a second instance", async () => {
  const { w, io } = makeWorld({ instance: instanceRecord(), healthByPort: { 8123: { ok: false } } });
  await assert.rejects(
    () => launchDashboard({ runDir: RUN_DIR, stateRoot: STATE_ROOT, io }),
    (error) => {
      assert.equal(error.code, "instance_unresponsive");
      assert.match(error.message, /restart/);
      return true;
    },
  );
  assert.equal(w.spawned.length, 0);
});

test("reuse: a nonce mismatch on /health is unresponsive too", async () => {
  const { io } = makeWorld({ instance: instanceRecord(), healthByPort: { 8123: { ok: true, nonce: "cd".repeat(16) } } });
  await assert.rejects(
    () => launchDashboard({ runDir: RUN_DIR, stateRoot: STATE_ROOT, io }),
    (error) => error.code === "instance_unresponsive",
  );
});

test("reuse: a dead pid (or a port owned by someone else) means the record is stale -> launch", async () => {
  const dead = makeWorld({ instance: instanceRecord(), identity: {} });
  assert.equal((await launchDashboard({ runDir: RUN_DIR, stateRoot: STATE_ROOT, io: dead.io })).outcome, "launched");
  assert.ok(launched(dead.w));

  const hijacked = makeWorld({ instance: instanceRecord(), listeners: { 8123: [1337] } });
  assert.equal((await launchDashboard({ runDir: RUN_DIR, stateRoot: STATE_ROOT, io: hijacked.io })).outcome, "launched");
});

test("reuse: build notes — different tree warns, dirty/unknown stays unknown", async () => {
  const diff = makeWorld({ instance: instanceRecord(), buildNow: { readable: true, srcTree: "e".repeat(40), dirty: false } });
  assert.equal((await launchDashboard({ runDir: RUN_DIR, stateRoot: STATE_ROOT, io: diff.io })).buildNote, "different");
  const dirty = makeWorld({ instance: instanceRecord(), buildNow: { readable: true, srcTree: TREE, dirty: true } });
  assert.equal((await launchDashboard({ runDir: RUN_DIR, stateRoot: STATE_ROOT, io: dirty.io })).buildNote, "unknown");
});

// ===== 命令行纯函数（修正一 #2） =====

test("buildServeCommandLine: paths are quoted; spaces survive; a double quote refuses (path_quote)", () => {
  const base = { nodePath: "C:/Program Files/node/node.exe", cliJsPath: "D:/wao/src/cli.js", generation: "0123456789abcdef", deadline: 123456 };
  const ok = buildServeCommandLine({ ...base, runDir: "D:/my runs/data", stateRoot: "C:/Users/<you>/App Data/Local/wao/dashboard", port: 8080 });
  assert.equal(ok.ok, true);
  assert.equal(
    ok.commandLine,
    '"C:/Program Files/node/node.exe" "D:/wao/src/cli.js" dashboard serve '
    + '--run-dir "D:/my runs/data" --state-root "C:/Users/<you>/App Data/Local/wao/dashboard" '
    + '--generation 0123456789abcdef --deadline 123456 --port 8080',
  );
  const noPort = buildServeCommandLine({ ...base, runDir: "D:/r", stateRoot: "C:/s" });
  assert.ok(!noPort.commandLine.includes("--port"), "no --port when none given");
  for (const bad of [
    { ...base, runDir: 'D:/evil"quote' },
    { ...base, stateRoot: 'C:/evil"quote' },
    { ...base, nodePath: 'x"' },
    { ...base, cliJsPath: "" },
  ]) {
    const refused = buildServeCommandLine(bad);
    assert.deepEqual([refused.ok, refused.reason], [false, "path_quote"], JSON.stringify(bad));
  }
});

test("defaultControlIo (145b-fix): the serve child is quoted and its cwd is the INSTALL ROOT (src/'s parent)", async () => {
  const calls = [];
  const io = defaultControlIo({
    wmiBroker: async (input) => { calls.push(input); return { ok: true, pid: 4321 }; },
  });
  const out = await io.spawnServe({
    runDir: "d:/my runs/project",
    stateRoot: "c:/Users/<you>/App Data/Local/wao/dashboard",
    generation: "0123456789abcdef",
    port: 8080,
    deadline: Date.now() + 20_000,
  });
  assert.equal(out.ok, true);
  assert.equal(calls.length, 1);
  const installRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
  assert.equal(calls[0].cwd.toLowerCase(), installRoot.toLowerCase(), "the child runs from the install root, not src/");
  assert.ok(calls[0].commandLine.includes('--run-dir "d:/my runs/project"'), "a run dir with spaces survives quoting");
  assert.ok(
    calls[0].commandLine.includes('--state-root "c:/Users/<you>/App Data/Local/wao/dashboard"'),
    "a state root with spaces survives quoting",
  );
  assert.match(calls[0].commandLine, /^".*node(?:-v\d+)?\.exe"\s+".*cli\.js"\s+dashboard\s+serve\s/, "node and the CLI travel as quoted argv");
  assert.ok(calls[0].commandLine.startsWith(`"${process.execPath}" `), "the child runs THIS node (process.execPath), quoted");
});

test("defaultControlIo (145b-fix): an unquotable path is the fixed path_quote reason, never handed to WMI", async () => {
  let brokerCalls = 0;
  const io = defaultControlIo({ wmiBroker: async () => { brokerCalls += 1; return { ok: true, pid: 1 }; } });
  const out = await io.spawnServe({
    runDir: 'd:/evil"quote',
    stateRoot: "c:/state",
    generation: "0123456789abcdef",
    deadline: Date.now() + 20_000,
  });
  assert.deepEqual(out, { ok: false, reason: "path_quote" });
  assert.equal(brokerCalls, 0, "no process is created for an unquotable command line");
});

// ===== 拉起 =====

test("launch: candidate verified then published with the CANDIDATE's build; buildNote is computed, never hardcoded", async () => {
  const { w, io } = makeWorld();
  w.candidate = { port: 9001, pid: 777, nonce: NONCE, processCreatedAt: 1_700_000_001_000, build: { readable: true, srcTree: "e".repeat(40), dirty: false } };
  w.identity[777] = "same";
  w.listeners[9001] = [777];
  w.healthByPort[9001] = { ok: true, nonce: NONCE };
  const out = await launchDashboard({ runDir: RUN_DIR, stateRoot: STATE_ROOT, io });
  assert.equal(out.outcome, "launched");
  assert.equal(out.port, 9001);
  assert.equal(out.buildNote, "different", "the child-reported build is compared against the parent's snapshot");
  assert.equal(w.resultsRemoved, 0);
});

test("launch: a failed WMI create is wmi_create_failed", async () => {
  const { io } = makeWorld({ spawnOk: false });
  await assert.rejects(
    () => launchDashboard({ runDir: RUN_DIR, stateRoot: STATE_ROOT, io }),
    (error) => error.code === "wmi_create_failed",
  );
});

test("launch (145b-fix): an unquotable path is path_quote (a fixed configuration error), not wmi_create_failed", async () => {
  const { w, io } = makeWorld();
  io.spawnServe = async () => ({ ok: false, reason: "path_quote" });
  await assert.rejects(
    () => launchDashboard({ runDir: RUN_DIR, stateRoot: STATE_ROOT, io }),
    (error) => error.code === "path_quote",
  );
  assert.equal(w.published, 0);
});

test("locking (145b-fix): the deadline a serve receives IS the deadline of this generation's lock", async () => {
  const { w, io } = makeWorld();
  let reads = 0;
  io.readInstanceEx = async () => {
    reads += 1;
    if (reads === 2) w.now += 5_000; // 锁内第二次复用检查耗掉 5 秒
    return { status: "absent" };
  };
  const out = await launchDashboard({ runDir: RUN_DIR, stateRoot: STATE_ROOT, io });
  assert.equal(out.outcome, "launched");
  assert.equal(
    w.spawned[0].deadline,
    w.spawned[0].lock.deadline,
    "the child is bounded by the lock's deadline — spawn does not invent a later one",
  );
  assert.ok(w.spawned[0].deadline < w.now + 20_000, "no fresh 20 s deadline was started at spawn time");
});

test("locking (145b-fix): a second reuse check that crosses the lock deadline does NOT spawn — it goes back to reuse", async () => {
  const { w, io } = makeWorld();
  let reads = 0;
  io.readInstanceEx = async () => {
    reads += 1;
    if (reads === 2) { // 锁内第二次复用检查：一查就跨过这一代锁的截止
      w.now += 21_000;
      return { status: "absent" };
    }
    if (reads >= 3) return { status: "present", raw: instanceRecord(), record: instanceRecord() };
    return { status: "absent" };
  };
  const out = await launchDashboard({ runDir: RUN_DIR, stateRoot: STATE_ROOT, io });
  assert.equal(out.outcome, "reused");
  assert.equal(w.spawned.length, 0, "an expired lock never produces a serve process");
});

test("launch: the child's port_in_use result is reported verbatim and the result file is REMOVED after reading", async () => {
  const { w, io } = makeWorld();
  io.spawnServe = async () => { w.result = { reason: "port_in_use" }; return { ok: true, pid: 777 }; };
  await assert.rejects(
    () => launchDashboard({ runDir: RUN_DIR, stateRoot: STATE_ROOT, port: 8080, io }),
    (error) => error.code === "port_in_use",
  );
  assert.equal(w.published, 0);
  assert.equal(w.resultsRemoved, 1, "read-once: the launcher cleaned the result file");
});

test("launch: a candidate that fails verification is candidate_mismatch, never published", async () => {
  const mismatch = makeWorld();
  mismatch.io.spawnServe = async ({ generation }) => {
    mismatch.w.candidate = { port: 9001, pid: 777, nonce: "ff".repeat(16), processCreatedAt: 1_700_000_001_000, build: BUILD };
    mismatch.w.identity[777] = "same";
    mismatch.w.listeners[9001] = [777];
    mismatch.w.healthByPort[9001] = { ok: true, nonce: NONCE };
    return { ok: true, pid: 777 };
  };
  await assert.rejects(
    () => launchDashboard({ runDir: RUN_DIR, stateRoot: STATE_ROOT, io: mismatch.io }),
    (error) => error.code === "candidate_mismatch",
  );
  assert.equal(mismatch.w.published, 0);
});

test("launch: no candidate and no result before the deadline -> launch_timeout", async () => {
  const { io } = makeWorld();
  io.spawnServe = async () => ({ ok: true, pid: 777 });
  await assert.rejects(
    () => launchDashboard({ runId: undefined, runDir: RUN_DIR, stateRoot: STATE_ROOT, io }),
    (error) => error.code === "launch_timeout",
  );
});

test("launch (145b-fix): verification crossing the deadline defers publication — nothing is published, no dead record", async () => {
  const { w, io } = makeWorld();
  io.probeIdentity = async () => { await io.sleep(21_000); return "same"; }; // 核对跨过截止
  const firstCandidate = { port: 9001, pid: 777, nonce: NONCE, processCreatedAt: 1, build: BUILD };
  io.spawnServe = async ({ generation }) => {
    if (w.candidate === null) w.candidate = firstCandidate;
    return { ok: true, pid: 777 };
  };
  w.identity[777] = "same";
  w.listeners[9001] = [777];
  w.healthByPort[9001] = { ok: true, nonce: NONCE };
  await assert.rejects(
    () => launchDashboard({ runDir: RUN_DIR, stateRoot: STATE_ROOT, io }),
    (error) => ["launch_failed", "lock_wait_failed", "launch_timeout"].includes(error.code),
    "deferred publication retries within the overall budget and eventually reports a bounded failure",
  );
  assert.equal(w.published, 0, "the expired candidate was NEVER published — instance.json cannot point at a dying serve");
});

// ===== 锁 =====

test("lock: the second reuse check inside the lock catches an instance that appeared meanwhile", async () => {
  const { w, io } = makeWorld();
  let firstCheck = true;
  io.readInstanceEx = async () => {
    if (firstCheck) { firstCheck = false; return { status: "absent" }; }
    return { status: "present", raw: instanceRecord(), record: instanceRecord() };
  };
  const out = await launchDashboard({ runDir: RUN_DIR, stateRoot: STATE_ROOT, io });
  assert.equal(out.outcome, "reused");
  assert.equal(w.spawned.length, 0);
});

test("lock: someone else holds an unexpired lock -> bounded wait, reuse when the instance appears, never launch-after-wait", async () => {
  const { w, io } = makeWorld({ lock: { generation: "bbbbbbbbbbbbbbbb", deadline: 1_015_000 } }); // 活锁：期限不超过 now + 一代拉起期限
  io.spawnServe = async () => { throw new Error("must not spawn while waiting"); };
  const realSleep = io.sleep;
  io.sleep = async (ms) => {
    await realSleep(ms);
    if (w.now >= 1_003_000) {
      w.instance = instanceRecord();
      w.readStatus = "present";
    }
    return undefined;
  };
  const out = await launchDashboard({ runDir: RUN_DIR, stateRoot: STATE_ROOT, io });
  assert.equal(out.outcome, "reused");
  assert.equal(w.spawned.length, 0);
});

test("lock: an expired lock is taken over by the content-verified winner, who then launches", async () => {
  const { w, io } = makeWorld({ lock: { generation: "bbbbbbbbbbbbbbbb", deadline: 500 } });
  const out = await launchDashboard({ runDir: RUN_DIR, stateRoot: STATE_ROOT, io });
  assert.equal(out.outcome, "launched");
  assert.ok(launched(w));
  assert.equal(w.spawned[0].lock.generation, w.spawned[0].generation, "the winner spawned under its OWN live lock");
  assert.equal(w.lock, null, "and released it afterwards");
});

test("lock (145b-fix): a rotated lock during the wait is NOT taken over with the stale generation", async () => {
  const { w, io } = makeWorld({ lock: { generation: "bbbbbbbbbbbbbbbb", deadline: 1_010_000 } });
  let rotations = 0;
  const realSleep = io.sleep;
  io.sleep = async (ms) => {
    await realSleep(ms);
    if (rotations === 0 && w.now >= 1_001_000) {
      rotations += 1;
      w.lock = { generation: "cccccccccccccccc", deadline: w.now + 500 }; // 等待中锁被换成新一代
    }
    return undefined;
  };
  const out = await launchDashboard({ runDir: RUN_DIR, stateRoot: STATE_ROOT, io });
  // 锁换了代：回到竞争起点；新一代过期后按其内容接管，照常拉起。
  assert.equal(out.outcome, "launched");
  assert.ok(launched(w));
});

test("lock: a lost takeover goes back to waiting; a persistent foreign lock ends in lock_wait_failed", async () => {
  const { w, io } = makeWorld({ lock: { generation: "bbbbbbbbbbbbbbbb", deadline: 1_000 } });
  io.takeOverStale = async () => false;
  io.readLock = async () => ({ generation: "cccccccccccccccc", deadline: w.now + 60_000 });
  await assert.rejects(
    () => launchDashboard({ runDir: RUN_DIR, stateRoot: STATE_ROOT, io }),
    (error) => error.code === "lock_wait_failed",
  );
  assert.equal(w.spawned.length, 0, "waiting NEVER ends in a direct launch");
});

// ===== 真文件时序（修正一 #5：真并发、真实 dashboardFiles，不用更强假件） =====

/** 真实文件层的 io：锁/记录/候选/result 全走 dashboardFiles 真实现。 */
function realFilesIo(world, stateDir) {
  return {
    now: () => world.now,
    sleep: async (ms) => { world.now += ms; },
    ensureStateDir: async () => ({ ok: true }),
    verifyStateDir: async () => ({ ok: true }),
    stateDirPresent: async () => true,
    readInstanceEx: () => readInstanceRecordEx(stateDir),
    publishInstance: (dir, record) => publishInstanceRecord(stateDir, record),
    readCandidate: (dir, gen) => readCandidateRecord(stateDir, gen),
    readResult: (dir, gen) => readResultRecord(stateDir, gen),
    removeResult: (dir, gen) => removeResultRecord(stateDir, gen),
    createLock: (dir, gen, dl) => createLaunchLock(stateDir, gen, dl),
    readLock: () => readLaunchLock(stateDir),
    takeOverStale: (dir, gen) => takeOverStaleLock(stateDir, gen),
    releaseLock: (dir, gen) => removeLaunchLockIfGeneration(stateDir, gen),
    sweepLeftovers: (dir, opts) => sweepStateDirLeftovers(stateDir, { ...opts, now: () => world.wall ?? Date.now() }),
    removeCandidate: (dir, gen) => removeCandidateRecord(stateDir, gen),
    writeStopRequest: (dir, gen, nonce) => writeStopRequest(stateDir, gen, nonce),
    probeIdentity: async (pid) => world.identity[pid] ?? "gone",
    listenerPids: async (port) => (world.listeners[port] ?? []),
    health: async (port) => (world.health[port] ?? { ok: false }),
    spawnServe: async ({ generation }) => {
      world.spawned.push(generation);
      if (world.onSpawn !== null) await world.onSpawn(generation);
      const pid = 500 + world.spawned.length;
      const candidate = { port: 9001, pid, nonce: NONCE, processCreatedAt: 1_700_000_000_000 + world.spawned.length, build: BUILD };
      world.identity[pid] = "same";
      world.listeners[9001] = [pid];
      world.health[9001] = { ok: true, nonce: NONCE };
      writeFileSync(join(stateDir, `candidate-${generation}.json`), JSON.stringify(candidate));
      return { ok: true, pid };
    },
    ensureLinkKey: () => ensureLinkKey(linkKeyFileOf(stateDir)),
    rotateLinkKey: (dir, opts) => rotateLinkKey(linkKeyFileOf(stateDir), opts),
    inspectLinkKey: () => inspectLinkKey(linkKeyFileOf(stateDir)),
    readLinkKey: () => readLinkKey(linkKeyFileOf(stateDir)),
    lockGeneration: () => readLaunchLockGenerationSync(stateDir),
    readLastPortRecord: () => readLastPortRecord(stateDir),
    writeLastPortRecord: (dir, record) => writeLastPortRecord(stateDir, record),
    buildSnapshot: async () => BUILD,
  };
}

test("REAL FILES: two launchers racing on an empty state dir publish exactly ONE instance (true concurrency)", async () => {
  const base = mkdtempSync(join(tmpdir(), "wao-dash-race-"));
  try {
    const stateRoot = join(base, "state");
    const stateDir = stateDirFor(RUN_DIR, stateRoot);
    mkdirSync(stateDir, { recursive: true });
    const world = { now: 0, spawned: [], onSpawn: null, identity: {}, listeners: {}, health: {} };
    const io = realFilesIo(world, stateDir);
    const sleepReal = io.sleep;
    let wall = 0;
    io.sleep = async (ms) => { await new Promise((r) => setTimeout(r, Math.min(ms, 25))); wall += ms; sleepReal(ms); };
    // 两个启动器真并发（真锁文件、真候选、真发布）。
    const outcomes = await Promise.allSettled([
      launchDashboard({ runDir: RUN_DIR, stateRoot, io }),
      launchDashboard({ runDir: RUN_DIR, stateRoot, io }),
    ]);
    const values = outcomes.map((o) => (o.status === "fulfilled" ? o.value.outcome : `ERR:${o.reason?.code}`));
    const record = JSON.parse(readFileSync(join(stateDir, "instance.json"), "utf8"));
    assert.equal(record.protocol, 2);
    const successes = values.filter((v) => v === "launched" || v === "reused").length;
    assert.equal(successes, 2, `both callers end fine (${JSON.stringify(values)})`);
    assert.equal(values.filter((v) => v === "launched").length, 1, `exactly one launched (${JSON.stringify(values)})`);
    assert.equal(values.filter((v) => v === "reused").length, 1, `the other reused the winner (${JSON.stringify(values)})`);
    const publishedPorts = new Set(values.map((v) => v));
    assert.ok(record.pid >= 501 && record.pid <= 502, `one of the two candidates (${record.pid})`);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("REAL FILES: a corrupt (half-written-shaped) lock is takeable; a NEW generation's lock is never stolen", async () => {
  const base = mkdtempSync(join(tmpdir(), "wao-dash-lockgen-"));
  try {
    const stateRoot = join(base, "state");
    const stateDir = stateDirFor(RUN_DIR, stateRoot);
    mkdirSync(stateDir, { recursive: true });
    // 坏形状的锁（半写在原子建锁下不存在，坏内容仍可能由外部出现）：可接管。
    writeFileSync(lockFileName(stateDir), "{half-writt");
    assert.equal(await takeOverStaleLock(stateDir, "0000000000000000"), true, "corrupt lock is takeable");
    // 有效的新锁：任何旧代际的接管都必须失败且锁内容原样保留。
    await createLaunchLock(stateDir, "1111222233334444", 9_999_999);
    assert.equal(await takeOverStaleLock(stateDir, "aaaaaaaaaaaaaaaa"), false, "another generation's lock is NOT stolen");
    const lock = await readLaunchLock(stateDir);
    assert.deepEqual(lock, { generation: "1111222233334444", deadline: 9_999_999 });
    // 接管者确认后无残迹（staging 已删）。
    assert.equal(await takeOverStaleLock(stateDir, "1111222233334444"), true);
    assert.equal(await readLaunchLock(stateDir), null);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("REAL FILES: publication re-checks the lock — a lock stolen before publication defers, then retries into a good launch", async () => {
  const base = mkdtempSync(join(tmpdir(), "wao-dash-pub-"));
  try {
    const stateRoot = join(base, "state");
    const stateDir = stateDirFor(RUN_DIR, stateRoot);
    mkdirSync(stateDir, { recursive: true });
    const world = { now: 0, spawned: [], identity: {}, listeners: {}, health: {} };
    // 第一次 spawn 时，等待者"接管"了锁（换成别人的有效锁，截止很近）。
    world.onSpawn = async () => {
      world.onSpawn = null; // 只偷一次
      writeFileSync(lockFileName(stateDir), JSON.stringify({ generation: "eeeeeeeeeeeeeeee", deadline: 1 }));
    };
    const io = realFilesIo(world, stateDir);
    const realSleep = io.sleep;
    io.sleep = async (ms) => { await new Promise((r) => setTimeout(r, Math.min(ms, 20))); realSleep(ms); };
    const out = await launchDashboard({ runDir: RUN_DIR, stateRoot, io });
    assert.equal(out.outcome, "launched", "deferred once (lock not mine at publish time), then retried into a clean launch");
    assert.ok(world.spawned.length >= 2, `at least two spawns happened (${world.spawned.length})`);
    const record = JSON.parse(readFileSync(join(stateDir, "instance.json"), "utf8"));
    assert.equal(record.generation, world.spawned.at(-1), "the published record is the LAST (verified) generation");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

// ===== 修正二：坏锁形状、锁用完要删、过远的期限按过期、截止余量、码绑定代际、残余清理 =====

const stateOf = (base) => {
  const stateRoot = join(base, "state");
  const stateDir = stateDirFor(RUN_DIR, stateRoot);
  mkdirSync(stateDir, { recursive: true });
  return { stateRoot, stateDir };
};

test("REAL FILES (145b-fix2): a lock that is not the closed shape — {} / [1] / an extra key / a non-hex generation — is taken over and the launch goes through (no spin until launch_failed)", async () => {
  const bad = [
    "{}",
    "[1]",
    JSON.stringify({ generation: "0123456789abcdef", deadline: 5, pid: 1 }),
    JSON.stringify({ generation: "NOT-HEX-GENERATE", deadline: 5 }),
    JSON.stringify({ generation: "0123456789abcdef", deadline: "later" }),
  ];
  for (const content of bad) {
    const base = mkdtempSync(join(tmpdir(), "wao-dash-badlock-"));
    try {
      const { stateRoot, stateDir } = stateOf(base);
      writeFileSync(lockFileName(stateDir), content);
      const world = { now: 1_000_000, spawned: [], onSpawn: null, identity: {}, listeners: {}, health: {} };
      const out = await launchDashboard({ runDir: RUN_DIR, stateRoot, io: realFilesIo(world, stateDir) });
      assert.equal(out.outcome, "launched", `a bad lock (${content.slice(0, 40)}) never wedges the launcher`);
      assert.equal(world.spawned.length, 1);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  }
});

test("REAL FILES (145b-fix2): the launcher deletes its own lock after publishing, after a failure and after abandoning — and never another generation's lock", async () => {
  const base = mkdtempSync(join(tmpdir(), "wao-dash-release-"));
  try {
    const { stateRoot, stateDir } = stateOf(base);
    // 成功：发布后锁没了。
    const ok = { now: 1_000_000, spawned: [], onSpawn: null, identity: {}, listeners: {}, health: {} };
    assert.equal((await launchDashboard({ runDir: RUN_DIR, stateRoot, io: realFilesIo(ok, stateDir) })).outcome, "launched");
    assert.equal(existsSync(lockFileName(stateDir)), false, "published: the lock is released");

    // 失败：子进程一直报告端口监听失败（记住的端口失败 → 规则 8 用随机端口重试一次 → 仍失败）。
    // 两种结局都要把锁释放掉。
    rmSync(join(stateDir, "instance.json"), { force: true });
    const failed = { now: 2_000_000, spawned: [], onSpawn: null, identity: {}, listeners: {}, health: {} };
    const failIo = realFilesIo(failed, stateDir);
    failIo.spawnServe = async ({ generation, port }) => {
      failed.spawned.push(generation);
      // 真子进程：具体端口绑定失败是 port_in_use；随机端口的监听失败是 listen_failed。
      writeFileSync(join(stateDir, `result-${generation}.json`), JSON.stringify({ reason: port > 0 ? "port_in_use" : "listen_failed" }));
      return { ok: true, pid: 1 };
    };
    await assert.rejects(() => launchDashboard({ runDir: RUN_DIR, stateRoot, io: failIo }), (e) => e.code === "launch_failed");
    assert.equal(failed.spawned.length, 2, "remembered port failed, then one random retry (rule 8)");
    assert.equal(existsSync(lockFileName(stateDir)), false, "failed: the lock is released too");

    // 放弃（发布前锁已被别人接管）：别人的锁原样保留，最后自己的重试成功并清掉自己的锁。
    rmSync(join(stateDir, "instance.json"), { force: true });
    const stolen = { now: 3_000_000, spawned: [], identity: {}, listeners: {}, health: {} };
    const stolenIo = realFilesIo(stolen, stateDir);
    let thief = null;
    stolen.onSpawn = async () => {
      stolen.onSpawn = null;
      thief = { generation: "eeeeeeeeeeeeeeee", deadline: stolen.now + 1 };
      writeFileSync(lockFileName(stateDir), JSON.stringify(thief)); // 别人偷换了锁（期限很近）
    };
    const realSleep = stolenIo.sleep;
    let thiefStillThereAtFirstDefer = null;
    stolenIo.sleep = async (ms) => {
      if (thiefStillThereAtFirstDefer === null && thief !== null) thiefStillThereAtFirstDefer = (await readLaunchLock(stateDir))?.generation === "eeeeeeeeeeeeeeee";
      await realSleep(ms);
    };
    assert.equal((await launchDashboard({ runDir: RUN_DIR, stateRoot, io: stolenIo })).outcome, "launched");
    assert.equal(thiefStillThereAtFirstDefer, true, "the abandoning launcher never deleted the foreign lock");
    assert.equal(existsSync(lockFileName(stateDir)), false, "and the final winner released its own");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

/** 状态目录里躺着别人的活锁（代际不同、期限 = 现在 + offsetMs），启动器要拉起：返回假时钟走过了多久。 */
async function launchedUnderForeignLock(offsetMs) {
  const base = mkdtempSync(join(tmpdir(), "wao-dash-future-"));
  try {
    const { stateRoot, stateDir } = stateOf(base);
    const world = { now: 5_000_000, spawned: [], onSpawn: null, identity: {}, listeners: {}, health: {} };
    writeFileSync(lockFileName(stateDir), JSON.stringify({ generation: "bbbbbbbbbbbbbbbb", deadline: world.now + offsetMs }));
    const out = await launchDashboard({ runDir: RUN_DIR, stateRoot, io: realFilesIo(world, stateDir) });
    assert.equal(out.outcome, "launched");
    return world.now - 5_000_000;
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}

test("REAL FILES (145b-fix2/3): a lock whose deadline is beyond now + the launch deadline + a 1 s tolerance (a clock set back) counts as EXPIRED; anything within is a live lock", async () => {
  assert.equal(DASHBOARD_LOCK_FUTURE_TOLERANCE_MS, 1_000);
  // 回拨前签下的锁：期限落在"当前时间 + 1 小时"——立刻接管，不等一小时。
  assert.ok(await launchedUnderForeignLock(3_600_000) < DASHBOARD_LAUNCH_DEADLINE_MS, "taken over at once instead of waiting an hour");
  // 边界：别人刚建的锁（期限 = 它的 now + 一代拉起期限）即使我们的钟比它的钟早了 1 秒以内，仍是活锁。
  assert.ok(await launchedUnderForeignLock(DASHBOARD_LAUNCH_DEADLINE_MS) >= DASHBOARD_LAUNCH_DEADLINE_MS, "exactly now + deadline: a live lock, waited out");
  const edge = DASHBOARD_LAUNCH_DEADLINE_MS + DASHBOARD_LOCK_FUTURE_TOLERANCE_MS;
  assert.ok(await launchedUnderForeignLock(edge) >= edge, "a clock that jumped back by up to the tolerance does not turn a fresh lock into a 'future' lock");
  assert.ok(await launchedUnderForeignLock(edge + 1) < DASHBOARD_LAUNCH_DEADLINE_MS, "one millisecond beyond the tolerance: expired, taken over at once");
});
test("REAL FILES (145b-fix2): a failed launch then a second launch leaves ONLY instance.json, instance.log, link.key and last-port.json (plus the retired codes\\) — no result / candidate / tmp / rm / lock.new residue", async () => {
  const base = mkdtempSync(join(tmpdir(), "wao-dash-residue-"));
  try {
    const { stateRoot, stateDir } = stateOf(base);
    mkdirSync(join(stateDir, "codes")); // 退役的 codes\：留在原处，新代码既不读也不建
    writeFileSync(join(stateDir, "instance.log"), "log\n");
    // 第一次：候选核对不过（候选 nonce 对不上）→ 失败；"子进程"随后（启动器已走）才写出自己的 result。
    const first = { now: 1_000_000, spawned: [], onSpawn: null, identity: {}, listeners: {}, health: {} };
    const firstIo = realFilesIo(first, stateDir);
    const innerSpawn = firstIo.spawnServe;
    firstIo.spawnServe = async (input) => {
      const out = await innerSpawn(input);
      first.health[9001] = { ok: true, nonce: "ff".repeat(16) }; // 与候选里的 nonce 对不上
      return out;
    };
    await assert.rejects(() => launchDashboard({ runDir: RUN_DIR, stateRoot, io: firstIo }), (e) => e.code === "candidate_mismatch");
    const g1 = first.spawned[0];
    writeFileSync(join(stateDir, `result-${g1}.json`), JSON.stringify({ reason: "serve_error" })); // 启动器已离开后才落下的
    // 原子写失败的瞬态残留（早已没人在用）。老文件不靠回退 mtime 造（utimes 会刷新 ctime，清理按
    // max(mtime, ctime) 算年龄）——下面第二次拉起把清理用的"现在"（world.wall）往后拨两分钟。
    for (const name of ["instance.json.tmp-123-0123456789ab", "launch.lock.new-123-0123456789ab", "instance.json.rm-123-0123456789ab", "last-port.json.tmp-1-0123456789ab", "link.key.tmp-1-0123456789ab", `candidate-${g1}.json.tmp-1-0123456789ab`]) {
      writeFileSync(join(stateDir, name), "x");
    }
    assert.ok(readdirSync(stateDir).length > 3, "the residue is really there");
    // 第二次：成功。
    const second = { now: 9_000_000, wall: Date.now() + 120_000, spawned: [], onSpawn: null, identity: {}, listeners: {}, health: {} };
    assert.equal((await launchDashboard({ runDir: RUN_DIR, stateRoot, io: realFilesIo(second, stateDir) })).outcome, "launched");
    assert.deepEqual(
      readdirSync(stateDir).sort(),
      ["codes", "instance.json", "instance.log", "last-port.json", "link.key"],
      "nothing but the live files (and the retired codes\\ left alone)",
    );
    assert.match(readLinkKey(linkKeyFileOf(stateDir)), /^[0-9a-f]{64}$/, "a real 64-hex link key is on disk");
    const recorded = await readLastPortRecord(stateDir);
    assert.equal(recorded.port, 9001, "the published port is remembered");
    assert.equal(recorded.keyFingerprint, keyFingerprint(readLinkKey(linkKeyFileOf(stateDir))), "…together with the fingerprint of the key that was published");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("residue sweep (145b-fix2): runs after the lock is held and the second reuse check came back empty; keeps the own and the stale record's generation; a reuse in the lock sweeps nothing", async () => {
  const { w, io } = makeWorld({ instance: instanceRecord({ generation: "abababababababab" }), identity: {} }); // 死记录
  const out = await launchDashboard({ runDir: RUN_DIR, stateRoot: STATE_ROOT, io });
  assert.equal(out.outcome, "launched");
  assert.equal(w.swept.length, 1);
  assert.deepEqual([...w.swept[0].keepGenerations].sort(), ["abababababababab", w.spawned[0].generation].sort(), "the own generation and the stale record's generation are kept");
  assert.deepEqual(w.candidatesRemoved, [w.spawned[0].generation], "the candidate the launcher consumed is removed after publishing");

  const reuse = makeWorld({ instance: instanceRecord() });
  let firstCheck = true;
  const real = reuse.io.readInstanceEx;
  reuse.io.readInstanceEx = async (...a) => { if (firstCheck) { firstCheck = false; return { status: "absent" }; } return real(...a); };
  assert.equal((await launchDashboard({ runDir: RUN_DIR, stateRoot: STATE_ROOT, io: reuse.io })).outcome, "reused");
  assert.equal(reuse.w.swept.length, 0, "a launcher that found a live instance in the lock sweeps nothing");
});

test("locks (145b-fix2): the launcher releases its lock by ITS generation on publish, failure and deferral alike", async () => {
  const published = makeWorld();
  await launchDashboard({ runDir: RUN_DIR, stateRoot: STATE_ROOT, io: published.io });
  assert.deepEqual(published.w.released, [published.w.spawned[0].generation]);
  assert.equal(published.w.lock, null);

  const failed = makeWorld();
  failed.io.spawnServe = async () => { failed.w.result = { reason: "port_in_use" }; return { ok: true, pid: 777 }; };
  await assert.rejects(() => launchDashboard({ runDir: RUN_DIR, stateRoot: STATE_ROOT, port: 8080, io: failed.io }));
  assert.equal(failed.w.released.length, 1, "released on the failure path");
  assert.equal(failed.w.lock, null);

  const wmi = makeWorld({ spawnOk: false });
  await assert.rejects(() => launchDashboard({ runDir: RUN_DIR, stateRoot: STATE_ROOT, io: wmi.io }), (e) => e.code === "wmi_create_failed");
  assert.equal(wmi.w.released.length, 1, "released when the process could not even be created");
  assert.equal(wmi.w.lock, null);
});

test("publish margin (145b-fix2): the time is checked AFTER the lock read, and a publication needs at least one child poll + 1 s before the deadline", async () => {
  assert.equal(DASHBOARD_PUBLISH_MARGIN_MS, DASHBOARD_INSTANCE_POLL_MS + 1_000);
  const shortBy = async (remainingMs) => {
    const { w, io } = makeWorld();
    let armed = false;
    let fired = false;
    const innerSpawn = io.spawnServe;
    io.spawnServe = async (...a) => { const out = await innerSpawn(...a); armed = true; return out; };
    const innerReadLock = io.readLock;
    io.readLock = async (...a) => {
      const lock = await innerReadLock(...a);
      if (armed && !fired) { fired = true; w.now = w.lock.deadline - remainingMs; } // 读锁这一下耗到只剩 remainingMs
      return lock;
    };
    await launchDashboard({ runDir: RUN_DIR, stateRoot: STATE_ROOT, io });
    return w;
  };
  const justShort = await shortBy(DASHBOARD_PUBLISH_MARGIN_MS - 1);
  assert.equal(justShort.spawned.length, 2, "one millisecond short of the margin: NOT published — back to waiting, then a clean second launch");
  assert.equal(justShort.published, 1, "only the second (comfortable) attempt published");
  const exactly = await shortBy(DASHBOARD_PUBLISH_MARGIN_MS);
  assert.equal(exactly.spawned.length, 1, "exactly the margin is enough");
  assert.equal(exactly.published, 1);
});

/** 第一次候选就绪时，读锁这一下把假时钟耗到"离截止只剩 remainingMs"——启动器要推迟发布。 */
function deferringWorld(remainingMs, overrides = {}) {
  const { w, io } = makeWorld(overrides);
  let armed = false;
  let fired = false;
  const innerSpawn = io.spawnServe;
  io.spawnServe = async (...a) => { const out = await innerSpawn(...a); armed = true; return out; };
  const innerReadLock = io.readLock;
  io.readLock = async (...a) => {
    const lock = await innerReadLock(...a);
    if (armed && !fired) { fired = true; w.now = w.lock.deadline - remainingMs; }
    return lock;
  };
  return { w, io };
}

test("deferred publication (145b-fix3): the launcher first waits for its OWN unpublished child to be gone — no second spawn before old deadline + one instance poll + the stop budget", async () => {
  const { w, io } = deferringWorld(DASHBOARD_PUBLISH_MARGIN_MS - 1);
  const out = await launchDashboard({ runDir: RUN_DIR, stateRoot: STATE_ROOT, port: 8080, io });
  assert.equal(out.outcome, "launched");
  assert.equal(w.spawned.length, 2, "deferred once, then a clean second launch");
  const notBefore = w.spawned[0].deadline + DASHBOARD_INSTANCE_POLL_MS + DASHBOARD_STOP_BUDGET_MS;
  assert.ok(
    w.spawned[1].at >= notBefore,
    `the second child (same --port!) starts only after the first one has surely exited: ${w.spawned[1].at} >= ${notBefore}`,
  );
});

test("deferred publication (145b-fix3): the wait keeps reuse-checking — an instance that shows up meanwhile is reused, nothing more is spawned", async () => {
  const { w, io } = deferringWorld(DASHBOARD_PUBLISH_MARGIN_MS - 1);
  const innerSleep = io.sleep;
  io.sleep = async (ms) => {
    await innerSleep(ms);
    if (w.spawned.length === 1 && w.now >= w.spawned[0].deadline) w.instance = instanceRecord(); // 别的启动器这时发布了一个实例
  };
  const out = await launchDashboard({ runDir: RUN_DIR, stateRoot: STATE_ROOT, io });
  assert.equal(out.outcome, "reused");
  assert.equal(w.spawned.length, 1, "no second child");
  assert.equal(w.published, 0);
});

test("deferred publication (145b-fix3): the wait counts against the overall budget — a late deferral ends in launch_failed, not in another spawn", async () => {
  // 别人的锁一把接一把：我们 ~38.7 s 才拿到锁，这一代截止 ~58.7 s；推迟后要等到截止 + 6 s，超出 60 s 总预算。
  const { w, io } = deferringWorld(DASHBOARD_PUBLISH_MARGIN_MS - 1, { lock: { generation: "bbbbbbbbbbbbbbbb", deadline: 1_019_000 } });
  let takeovers = 0;
  io.takeOverStale = async (dir, expectedGeneration) => {
    if (w.lock === null || w.lock.generation !== expectedGeneration) return false;
    takeovers += 1;
    w.lock = takeovers === 1 ? { generation: "cccccccccccccccc", deadline: w.now + 19_000 } : null; // 另一个启动器抢先建了下一把
    return true;
  };
  await assert.rejects(
    () => launchDashboard({ runDir: RUN_DIR, stateRoot: STATE_ROOT, io }),
    (error) => error.code === "launch_failed",
  );
  assert.equal(w.spawned.length, 1, "the budget ran out while waiting — no second child was started");
});
test("link (241): a launched or reused instance keeps ONE key; the published port is remembered; the same port never rotates", async () => {
  const launchedWorld = makeWorld();
  const launchedOut = await launchDashboard({ runDir: RUN_DIR, stateRoot: STATE_ROOT, io: launchedWorld.io });
  assert.equal(launchedOut.key, launchedWorld.w.linkKey, "the first run creates the key (ensure) and hands it back");
  assert.equal(launchedWorld.w.rotations, 0, "no remembered port yet -> nothing to rotate");
  assert.equal(launchedWorld.w.lastPort, 9001, "the published port is remembered");

  const reusedWorld = makeWorld({ instance: instanceRecord(), lastPort: 8123 });
  const reusedOut = await launchDashboard({ runDir: RUN_DIR, stateRoot: STATE_ROOT, io: reusedWorld.io });
  assert.equal(reusedOut.key, reusedWorld.w.linkKey, "the existing key is reused");
  assert.equal(reusedOut.portChanged, false, "same remembered port");
  assert.equal(reusedWorld.w.rotations, 0, "the key is NOT rotated when the port did not change");
});

test("port (241): without --port the remembered port is preferred and nothing rotates; a different explicit port rotates", async () => {
  // 同样的端口：不换口令。
  const same = makeWorld({ lastPort: 9471, linkKeyState: "ok" });
  const sameOut = await launchDashboard({ runDir: RUN_DIR, stateRoot: STATE_ROOT, io: same.io });
  assert.equal(same.w.spawned[0].port, 9471, "the remembered port rides the serve command line");
  assert.equal(sameOut.port, 9471);
  assert.equal(sameOut.portChanged, false, "same port: the key stays");
  assert.equal(same.w.rotations, 0);

  // 显式 --port 9001（≠ 上次端口 9471）：先换口令再起候选。
  const changed = makeWorld({ lastPort: 9471, linkKeyState: "ok" });
  const changedOut = await launchDashboard({ runDir: RUN_DIR, stateRoot: STATE_ROOT, port: 9001, io: changed.io });
  assert.equal(changed.w.spawned[0].port, 9001);
  assert.equal(changedOut.port, 9001);
  assert.equal(changedOut.portChanged, true, "9001 ≠ 9471: the published port changed");
  assert.equal(changed.w.rotations, 1, "a port change rotates the key BEFORE the candidate starts");
  assert.notEqual(changedOut.key, hexKey(0x11), "the link carries the NEW key");

  // --port 0 是显式的随机：不知道会落在哪，按端口变了处理（先换口令）。
  const zero = makeWorld({ lastPort: 9471, linkKeyState: "ok" });
  const zeroOut = await launchDashboard({ runDir: RUN_DIR, stateRoot: STATE_ROOT, port: 0, io: zero.io });
  assert.equal(zero.w.spawned[0].port, 0, "--port 0 means random this time");
  assert.equal(zeroOut.portChanged, true, "a random port cannot be the remembered one");
  assert.equal(zero.w.rotations, 1);

  // 显式 --port 冲突照旧报错，绝不换端口。
  const explicit = makeWorld({ lastPort: 9471, linkKeyState: "ok" });
  let explicitSpawns = 0;
  const explicitPorts = [];
  explicit.io.spawnServe = async ({ port: spawnPort }) => {
    explicitSpawns += 1;
    explicitPorts.push(spawnPort);
    explicit.w.result = { reason: "port_in_use" };
    return { ok: true, pid: 777 };
  };
  await assert.rejects(
    () => launchDashboard({ runDir: RUN_DIR, stateRoot: STATE_ROOT, port: 9471, io: explicit.io }),
    (error) => error.code === "port_in_use",
  );
  assert.deepEqual([explicitSpawns, explicitPorts], [1, [9471]], "no retry with a random port for an explicit --port");
});

test("port (241): a preferred port that is really taken (EADDRINUSE) retries ONCE with a random port and succeeds", async () => {
  const { w, io } = makeWorld({ lastPort: 9471, linkKeyState: "ok" });
  let attempts = 0;
  const innerSpawn = io.spawnServe;
  io.spawnServe = async (input) => {
    attempts += 1;
    if (attempts === 1) {
      assert.equal(input.port, 9471, "the first attempt asks for the remembered port");
      w.result = { reason: "port_in_use" }; // 子进程真报 EADDRINUSE
      return { ok: true, pid: 777 };
    }
    assert.equal(input.port, 0, "the second attempt asks for a random port");
    return innerSpawn(input);
  };
  const out = await launchDashboard({ runDir: RUN_DIR, stateRoot: STATE_ROOT, io });
  assert.equal(out.outcome, "launched");
  assert.equal(attempts, 2, "exactly one retry");
  assert.equal(w.result, null, "the result file was consumed");
  assert.equal(out.portChanged, true, "the failover to a random port is a port change");
  assert.equal(w.rotations, 1, "…so the key rotates");
});

test("port (8): ANY listen failure of the remembered port falls back to a random port (EACCES / reserved range), rotating first", async () => {
  for (const reason of ["listen_failed", "port_in_use"]) {
    const { w, io } = makeWorld({ lastPort: 9471, linkKeyState: "ok" });
    let attempts = 0;
    const innerSpawn = io.spawnServe;
    io.spawnServe = async (input) => {
      attempts += 1;
      if (attempts === 1) {
        assert.equal(input.port, 9471, "the remembered port was tried first");
        w.result = { reason };
        return { ok: true, pid: 777 };
      }
      assert.equal(input.port, 0, `after ${reason}: a random port`);
      return innerSpawn(input);
    };
    const out = await launchDashboard({ runDir: RUN_DIR, stateRoot: STATE_ROOT, io });
    assert.equal(out.outcome, "launched", reason);
    assert.equal(attempts, 2, `${reason}: exactly one retry`);
    assert.equal(w.rotations, 1, `${reason}: the retry rotates the key first`);
    assert.equal(out.portChanged, true, reason);
  }
});

test("port (8): an explicit --port that cannot listen fails with a hint that --port 0 retries", async () => {
  const { w, io } = makeWorld({ lastPort: 9471, linkKeyState: "ok" });
  let spawned = 0;
  io.spawnServe = async () => { spawned += 1; w.result = { reason: "listen_failed" }; return { ok: true, pid: 777 }; };
  await assert.rejects(
    () => launchDashboard({ runDir: RUN_DIR, stateRoot: STATE_ROOT, port: 9001, io }),
    (error) => {
      assert.equal(error.code, "listen_failed");
      assert.match(error.message, /--port 0/);
      return true;
    },
  );
  assert.equal(spawned, 1, "an explicit port is never swapped behind the Owner's back");
});

test("port (8): a NON-listen failure on the remembered port is reported as is, never retried on another port", async () => {
  const { w, io } = makeWorld({ lastPort: 9471, linkKeyState: "ok" });
  let spawned = 0;
  io.spawnServe = async () => { spawned += 1; w.result = { reason: "assets_missing" }; return { ok: true, pid: 777 }; };
  await assert.rejects(
    () => launchDashboard({ runDir: RUN_DIR, stateRoot: STATE_ROOT, io }),
    (error) => error.code === "assets_missing",
  );
  assert.equal(spawned, 1, "a missing asset is not a port problem");
});

test("port (4/8): the rotate happens BEFORE the candidate starts — the old key can never answer on the new port", async () => {
  // 真文件：口令 A 存在、上次端口 9471；显式 --port 9001（端口变了）。spawn 的那一刻口令必须已经是新的。
  const base = mkdtempSync(join(tmpdir(), "wao-dash-order-"));
  try {
    const { stateRoot, stateDir } = stateOf(base);
    const keyFile = linkKeyFileOf(stateDir);
    writeFileSync(keyFile, "ab".repeat(32));
    await writeLastPortRecord(stateDir, { port: 9471, keyFingerprint: keyFingerprint("ab".repeat(32)) });
    const world = { now: 1_000_000, spawned: [], onSpawn: null, identity: {}, listeners: {}, health: {} };
    const io = realFilesIo(world, stateDir);
    const atSpawn = [];
    const innerSpawn = io.spawnServe;
    io.spawnServe = async (input) => {
      atSpawn.push({ port: input.port, key: readLinkKey(keyFile), oldStillWorks: verifyLinkKey(keyFile, "ab".repeat(32)) });
      return innerSpawn(input);
    };
    const out = await launchDashboard({ runDir: RUN_DIR, stateRoot, port: 9001, io });
    assert.equal(out.port, 9001);
    assert.equal(atSpawn.length, 1);
    assert.equal(atSpawn[0].port, 9001);
    assert.equal(atSpawn[0].oldStillWorks, false, "at the spawn instant the OLD key is already dead");
    assert.equal(atSpawn[0].key, out.key, "the candidate is born with the key the link carries");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("port (4): two launchers racing on a port change rotate ONCE — both printed links work", async () => {
  const base = mkdtempSync(join(tmpdir(), "wao-dash-race-rot-"));
  try {
    const { stateRoot, stateDir } = stateOf(base);
    const keyFile = linkKeyFileOf(stateDir);
    writeFileSync(keyFile, "ab".repeat(32));
    await writeLastPortRecord(stateDir, { port: 9471, keyFingerprint: keyFingerprint("ab".repeat(32)) });
    const world = { now: 1_000_000, spawned: [], onSpawn: null, identity: {}, listeners: {}, health: {} };
    const io = realFilesIo(world, stateDir);
    const realSleep = io.sleep;
    io.sleep = async (ms) => { await new Promise((r) => setTimeout(r, Math.min(ms, 20))); realSleep(ms); };
    let rotations = 0;
    const innerRotate = io.rotateLinkKey;
    io.rotateLinkKey = async (...a) => { rotations += 1; return innerRotate(...a); };
    const outcomes = await Promise.allSettled([
      launchDashboard({ runDir: RUN_DIR, stateRoot, port: 9001, io }),
      launchDashboard({ runDir: RUN_DIR, stateRoot, port: 9001, io }),
    ]);
    const values = outcomes.map((o) => (o.status === "fulfilled" ? o.value : { error: o.reason?.code }));
    for (const value of values) assert.equal(typeof value.key, "string", `both callers end with a key (${JSON.stringify(values)})`);
    assert.equal(values[0].key, values[1].key, "both commands print the SAME (current) key");
    assert.equal(values[0].key, readLinkKey(keyFile), "…and it is the key on disk");
    assert.equal(rotations, 1, "the launch lock serialises the rotation: exactly one for the port change");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("rotate-link (241): a new key is written whether or not an instance runs; only a verified instance gives back a port", async () => {
  const running = makeWorld({ instance: instanceRecord() });
  const out = await rotateDashboardLink({ runDir: RUN_DIR, stateRoot: STATE_ROOT, io: running.io });
  assert.equal(out.outcome, "running");
  assert.equal(out.port, 8123, "the verified instance's port comes back for the link");
  assert.equal(out.key, running.w.linkKey);
  assert.equal(running.w.rotations, 1, "the key really rotated");
  assert.equal(running.w.lastPort, 8123, "the port is remembered as the last published one");

  // 实例没在运行：照样换（下次 wao dashboard 会用新口令），但不带回端口。
  const idle = makeWorld();
  idle.w.instance = undefined;
  const idleOut = await rotateDashboardLink({ runDir: RUN_DIR, stateRoot: STATE_ROOT, io: idle.io });
  assert.equal(idleOut.outcome, "not_running");
  assert.equal("port" in idleOut, false);
  assert.equal(idle.w.rotations, 1, "the key was rotated with no instance around");
});

test("rotate-link (10): an OLD-protocol instance gets the restart hint, not 'not running'", async () => {
  const old = makeWorld({ instance: instanceRecord({ protocol: 1 }) });
  const out = await rotateDashboardLink({ runDir: RUN_DIR, stateRoot: STATE_ROOT, io: old.io });
  assert.equal(out.outcome, "incompatible", "the instance is alive but speaks an older protocol");
  assert.equal(old.w.rotations, 1, "the key was still rotated");
});

test("rotate-link (241): a state dir that will not verify is refused before the key is touched", async () => {
  const { w, io } = makeWorld({ instance: instanceRecord() });
  io.ensureStateDir = async () => ({ ok: false, reason: "acl_rejected" });
  await assert.rejects(
    () => rotateDashboardLink({ runDir: RUN_DIR, stateRoot: STATE_ROOT, io }),
    (error) => error.code === "state_dir_rejected",
  );
  assert.equal(w.rotations, 0, "nothing was rotated");
});

test("corrupt key (2): a corrupt key file is REPAIRED by a launch (atomic rotation, then the link), not a failure", async () => {
  const { w, io } = makeWorld({ linkKeyState: "corrupt" });
  const out = await launchDashboard({ runDir: RUN_DIR, stateRoot: STATE_ROOT, io });
  assert.equal(out.outcome, "launched");
  assert.equal(out.keyRepaired, true, "the command must say the file was broken and replaced");
  assert.notEqual(out.key, hexKey(0x11), "the link carries the NEW key");
  assert.equal(w.linkKeyState, "ok", "the file is valid again");
  assert.equal(w.rotations, 1, "repaired through the same rotation path");
  assert.equal(w.spawned.length, 1);
});

test("corrupt key (2): a corrupt key file is repaired on the REUSE path too (no candidate, no port change)", async () => {
  const { w, io } = makeWorld({ instance: instanceRecord(), linkKeyState: "corrupt", lastPort: 8123 });
  const out = await launchDashboard({ runDir: RUN_DIR, stateRoot: STATE_ROOT, io });
  assert.equal(out.outcome, "reused");
  assert.equal(out.keyRepaired, true);
  assert.equal(w.spawned.length, 0, "nothing is started just to repair the key");
  assert.equal(out.portChanged, false);
  assert.equal(w.linkKeyState, "ok");
});

test("key write failure (241): an unwritable key file is the fixed link_key_invalid", async () => {
  const { io } = makeWorld();
  io.ensureLinkKey = async () => ({ ok: false, reason: "io_error" });
  await assert.rejects(
    () => launchDashboard({ runDir: RUN_DIR, stateRoot: STATE_ROOT, io }),
    (error) => {
      assert.equal(error.code, "link_key_invalid");
      assert.match(error.message, /写不进去/);
      return true;
    },
  );
});

test("port record (3): a MISSING record with an existing key rotates first and says the key changed", async () => {
  const { w, io } = makeWorld({ linkKeyState: "ok", lastPort: null });
  const out = await launchDashboard({ runDir: RUN_DIR, stateRoot: STATE_ROOT, io });
  assert.equal(out.outcome, "launched");
  assert.equal(out.notice, "key", "no record to prove the old key belongs here: rotate and say so");
  assert.equal(w.rotations, 1);
  assert.equal(w.record.port, 9001, "the new port is recorded");
  assert.equal(w.record.keyFingerprint, keyFingerprint(w.linkKey));
});

test("port record (3): a write failure still publishes the link (and is reported), and the NEXT start rotates because the record cannot vouch for the key", async () => {
  // 第一次：端口没变（记录说 9001），不需要换口令；但发布记录写失败。
  const first = makeWorld({ linkKeyState: "ok", lastPort: 9001, failWriteLastPort: true });
  const out = await launchDashboard({ runDir: RUN_DIR, stateRoot: STATE_ROOT, io: first.io });
  assert.equal(out.outcome, "launched");
  assert.equal(out.notice, "none", "same port + matching fingerprint: the key stays, no bookmark is void");
  assert.equal(out.portRecorded, false, "a failed port record is NOT swallowed silently");
  assert.equal(first.w.rotations, 0);
  // 下一次：记录确实没写进去 —— 指纹证明不了，先换口令再发布，并明说旧书签作废。
  const second = makeWorld({ linkKeyState: "ok", lastPort: null, linkKey: first.w.linkKey });
  const out2 = await launchDashboard({ runDir: RUN_DIR, stateRoot: STATE_ROOT, io: second.io });
  assert.equal(out2.notice, "key");
  assert.equal(second.w.rotations, 1);
});

// ===== 第 241 批续修：一条"什么时候换口令"的规则（表驱动） =====
//
// 每条复现断言三件事：换没换口令（rotations）、发不发布提示（notice）、提示的原因（notice 的值）。
//   notice = none | repaired | port | key
//   repaired → "口令文件损坏，已换新口令"；port → "端口变了"；key → "口令换过了"。

const K1 = "11".repeat(32);
const fpOf = (key) => keyFingerprint(key);

test("the ONE key rule (table): rotate? notice? why? — every reproduction from the narrow review", async () => {
  const cases = [
    {
      name: "first ever launch: no record, no key → create, nothing to void",
      record: null, keyState: "absent", key: K1, port: undefined, expect: { rotated: 0, notice: "none" },
    },
    {
      name: "same port AND matching fingerprint → keep the key, no notice",
      record: { port: 9471, keyFingerprint: fpOf(K1) }, keyState: "ok", key: K1, port: undefined, expect: { rotated: 0, notice: "none" },
    },
    {
      name: "sol 必改 2: explicit ORIGINAL port, fingerprint matches → keep, no notice",
      record: { port: 9471, keyFingerprint: fpOf(K1) }, keyState: "ok", key: K1, port: 9471, expect: { rotated: 0, notice: "none" },
    },
    {
      name: "port differs → rotate first, say the port changed",
      record: { port: 9471, keyFingerprint: fpOf(K1) }, keyState: "ok", key: K1, port: 9001, expect: { rotated: 1, notice: "port" },
    },
    {
      name: "same port but fingerprint does NOT match (a failed start rotated it) → rotate, say the key changed",
      record: { port: 9471, keyFingerprint: fpOf(K1) }, keyState: "ok", key: "22".repeat(32), port: undefined, expect: { rotated: 1, notice: "key" },
    },
    {
      name: "record missing with an existing key → cannot prove the bookmark, rotate, say the key changed",
      record: null, keyState: "ok", key: K1, port: undefined, expect: { rotated: 1, notice: "key" },
    },
    {
      name: "corrupt key file → repair via the same rotation path, say it was replaced",
      record: { port: 9471, keyFingerprint: fpOf(K1) }, keyState: "corrupt", key: null, port: undefined, expect: { rotated: 1, notice: "repaired" },
    },
    {
      name: "reuse of a running instance: never rotate for the port; a stale fingerprint only says the key changed",
      instance: true, record: { port: 8123, keyFingerprint: fpOf(K1) }, keyState: "ok", key: "22".repeat(32),
      expect: { rotated: 0, notice: "key", outcome: "reused" },
    },
    {
      name: "reuse with a matching record: keep, no notice",
      instance: true, record: { port: 8123, keyFingerprint: fpOf(K1) }, keyState: "ok", key: K1,
      expect: { rotated: 0, notice: "none", outcome: "reused" },
    },
  ];
  for (const c of cases) {
    const overrides = { linkKeyState: c.keyState, record: c.record, lastPort: undefined };
    if (c.key !== null) overrides.linkKey = c.key;
    if (c.instance === true) overrides.instance = instanceRecord();
    const { w, io } = makeWorld(overrides);
    w.record = c.record; // 不做 lastPort 推导：表里的记录是显式事实
    const out = await launchDashboard({ runDir: RUN_DIR, stateRoot: STATE_ROOT, ...(c.port === undefined ? {} : { port: c.port }), io });
    const label = `${c.name} (${JSON.stringify(out.notice)})`;
    assert.equal(w.rotations, c.expect.rotated, `${label}: rotations`);
    assert.equal(out.notice, c.expect.notice, `${label}: notice reason`);
    if (c.expect.outcome !== undefined) assert.equal(out.outcome, c.expect.outcome, `${label}: outcome`);
    else assert.equal(out.outcome, "launched", `${label}: outcome`);
  }
});

test("sol 必改 1 (two steps): a failed record write then back to the OLD port does NOT reuse the key printed for the other port", async () => {
  // 第一步：记录 (9471, fpK1)；显式换到 9001 → 换口令 K2；发布 9001 但记录写失败。
  const first = makeWorld({ linkKeyState: "ok", linkKey: K1, record: { port: 9471, keyFingerprint: fpOf(K1) }, failWriteLastPort: true });
  const a = await launchDashboard({ runDir: RUN_DIR, stateRoot: STATE_ROOT, port: 9001, io: first.io });
  assert.equal(a.notice, "port");
  const keyB = first.w.linkKey;
  assert.notEqual(keyB, K1);
  assert.deepEqual(first.w.record, { port: 9471, keyFingerprint: fpOf(K1) }, "the record still points at the old publish");
  // 第二步：停掉、回到旧端口。指纹对不上 → 必须先换口令，旧书签（K1）和新链接（K2）都不能沿用。
  const second = makeWorld({ linkKeyState: "ok", linkKey: keyB, keySeq: 40, record: { port: 9471, keyFingerprint: fpOf(K1) } });
  const b = await launchDashboard({ runDir: RUN_DIR, stateRoot: STATE_ROOT, io: second.io });
  assert.equal(b.notice, "key", "the record cannot vouch for the current key: say the key changed");
  assert.equal(second.w.rotations, 1);
  assert.notEqual(b.key, keyB, "the key printed for the OTHER port is not reused");
  assert.notEqual(b.key, K1, "nor the old bookmark's key");
  assert.deepEqual(second.w.record, { port: 9471, keyFingerprint: fpOf(b.key) });
});

test("opus 可选 2 (two steps): a FAILED start that rotated the key makes the next publish say the old bookmarks are void", async () => {
  const base = { linkKeyState: "ok", linkKey: K1, record: { port: 9471, keyFingerprint: fpOf(K1) } };
  const failed = makeWorld(base);
  failed.io.spawnServe = async () => { failed.w.result = { reason: "port_in_use" }; return { ok: true, pid: 777 }; };
  await assert.rejects(
    () => launchDashboard({ runDir: RUN_DIR, stateRoot: STATE_ROOT, port: 9001, io: failed.io }),
    (error) => error.code === "port_in_use",
  );
  assert.equal(failed.w.rotations, 1, "the failed start rotated before spawning");
  const rotatedKey = failed.w.linkKey;
  // 下一次成功发布（回到原端口 9471）：指纹记录的还是 K1 → 先换口令，并明说旧书签作废。
  const next = makeWorld({ linkKeyState: "ok", linkKey: rotatedKey, keySeq: 40, record: { port: 9471, keyFingerprint: fpOf(K1) } });
  const out = await launchDashboard({ runDir: RUN_DIR, stateRoot: STATE_ROOT, io: next.io });
  assert.equal(out.notice, "key");
  assert.equal(next.w.rotations, 1);
  assert.notEqual(out.key, rotatedKey, "the unpublished key is rotated again, never handed to the user silently");
});

test("sol 可选 2 / opus 可选 3: corrupt key repaired AND the port falls back — the final result still says the key was replaced (not 'port changed')", async () => {
  // 记录 (7200, fpK1)，口令文件损坏；候选在 7200 监听失败（EACCES/保留端口）→ 随机端口重试。
  const { w, io } = makeWorld({ linkKeyState: "corrupt", record: { port: 7200, keyFingerprint: fpOf(K1) } });
  let spawns = 0;
  io.spawnServe = async ({ generation, port }) => {
    spawns += 1;
    w.spawned.push({ generation, port });
    if (spawns === 1) {
      w.result = { reason: "listen_failed" };
      return { ok: true, pid: 777 };
    }
    w.candidate = { port: 9001, pid: 778, nonce: NONCE, processCreatedAt: 1_700_000_001_000, build: BUILD };
    w.identity[778] = "same";
    w.listeners[9001] = [778];
    w.healthByPort[9001] = { ok: true, nonce: NONCE };
    return { ok: true, pid: 778 };
  };
  const out = await launchDashboard({ runDir: RUN_DIR, stateRoot: STATE_ROOT, io });
  assert.equal(out.outcome, "launched");
  assert.equal(out.keyRepaired, true, "the repair is remembered through the retry");
  assert.equal(out.notice, "repaired", "the corruption is the reason the old bookmarks are void");
  assert.equal(w.rotations, 2, "repair + rotation for the random port");
  assert.equal(w.record.port, 9001);
  assert.equal(w.record.keyFingerprint, fpOf(w.linkKey));
});

test("lock (3): a launcher that lost the launch lock before committing does NOT rotate — it reports lock_taken_over", async () => {
  // 记录与当前口令指纹对不上 → 必须换口令；但提交前发现锁已经是别人这一代。
  const K2 = "22".repeat(32);
  const { w, io } = makeWorld({ linkKeyState: "ok", linkKey: K1, record: { port: 9471, keyFingerprint: fpOf(K2) } });
  w.lockGenerationOverride = "ffffffffffffffff"; // 提交前发现锁已经是别人这一代
  await assert.rejects(
    () => launchDashboard({ runDir: RUN_DIR, stateRoot: STATE_ROOT, io }),
    (error) => error.code === "lock_taken_over",
  );
  assert.equal(w.rotations, 0, "the old key stays in place");
  assert.equal(w.linkKey, K1, "no key change is committed");
});

test("lock (3): two CONCURRENT reuse callers repair a corrupt key file exactly once", async () => {
  const { w, io } = makeWorld({ instance: instanceRecord(), linkKeyState: "corrupt" });
  const outcomes = await Promise.allSettled([
    launchDashboard({ runDir: RUN_DIR, stateRoot: STATE_ROOT, io }),
    launchDashboard({ runDir: RUN_DIR, stateRoot: STATE_ROOT, io }),
  ]);
  for (const outcome of outcomes) assert.equal(outcome.status, "fulfilled", JSON.stringify(outcome.reason?.code));
  assert.equal(w.rotations, 1, "the launch lock serialises the repair");
  assert.equal(outcomes[0].value.key, outcomes[1].value.key, "both publish the same repaired key");
  assert.equal(w.record.keyFingerprint, fpOf(w.linkKey), "the record matches the repaired key");
});

test("unreadable key (opus 可选 4): a READ error is not corruption — link_key_invalid, retry, NO rotation", async () => {
  const { w, io } = makeWorld({ linkKeyState: "unreadable" });
  await assert.rejects(
    () => launchDashboard({ runDir: RUN_DIR, stateRoot: STATE_ROOT, io }),
    (error) => error.code === "link_key_invalid",
  );
  assert.equal(w.rotations, 0, "a transient read error never voids every bookmark");
  // 复用路径同理。
  const reused = makeWorld({ instance: instanceRecord(), linkKeyState: "unreadable" });
  await assert.rejects(
    () => launchDashboard({ runDir: RUN_DIR, stateRoot: STATE_ROOT, io: reused.io }),
    (error) => error.code === "link_key_invalid",
  );
  assert.equal(reused.w.rotations, 0);
});

test("error mapping (4): a first launch / --port 0 keeps the specific failure reason, not a generic 'launch failed'", async () => {
  const noRecord = makeWorld();
  noRecord.io.spawnServe = async () => { noRecord.w.result = { reason: "assets_missing" }; return { ok: true, pid: 777 }; };
  await assert.rejects(
    () => launchDashboard({ runDir: RUN_DIR, stateRoot: STATE_ROOT, io: noRecord.io }),
    (error) => error.code === "assets_missing",
  );
  const zero = makeWorld();
  zero.io.spawnServe = async () => { zero.w.result = { reason: "state_dir_rejected" }; return { ok: true, pid: 777 }; };
  await assert.rejects(
    () => launchDashboard({ runDir: RUN_DIR, stateRoot: STATE_ROOT, port: 0, io: zero.io }),
    (error) => error.code === "serve_state_dir_rejected",
  );
});

test("rotate-link (round 4 / sol 必改 1): while STOPPED it never writes the publish record — the next start notices and says the key changed", async () => {
  const { w, io } = makeWorld({ linkKeyState: "ok", linkKey: K1, record: { port: 9001, keyFingerprint: fpOf(K1) } });
  const rot = await rotateDashboardLink({ runDir: RUN_DIR, stateRoot: STATE_ROOT, io });
  assert.equal(rot.outcome, "not_running");
  assert.deepEqual(w.record, { port: 9001, keyFingerprint: fpOf(K1) }, "no link was published, so the record must NOT move");
  // 下一次默认启动：目标端口还是 9001，但指纹是旧口令 → 先换口令并提示旧书签作废。
  const out = await launchDashboard({ runDir: RUN_DIR, stateRoot: STATE_ROOT, io });
  assert.equal(out.notice, "key", "the next start cannot vouch for the rotated key");
  assert.equal(w.rotations, 2, "the unused rotation is not adopted: the launch rotates again");
  assert.equal(w.record.keyFingerprint, fpOf(out.key));
});

test("rotate-link (round 4 / sol 必改 2): a record write failure while RUNNING is reported — the link still goes out and the next start self-heals", async () => {
  const { w, io } = makeWorld({ instance: instanceRecord(), linkKeyState: "ok", linkKey: K1, record: { port: 8123, keyFingerprint: fpOf(K1) }, failWriteLastPort: true });
  const out = await rotateDashboardLink({ runDir: RUN_DIR, stateRoot: STATE_ROOT, io });
  assert.equal(out.outcome, "running");
  assert.equal(out.portRecorded, false, "the failed record is surfaced like any other publish");
  assert.equal(typeof out.key, "string");
  assert.deepEqual(w.record, { port: 8123, keyFingerprint: fpOf(K1) }, "the old record is untouched");
  assert.equal(w.rotations, 1);
});

test("rotate-link (round 4 / sol 可选 2): an unreadable key file is link_key_invalid — no rotation", async () => {
  const { w, io } = makeWorld({ instance: instanceRecord(), linkKeyState: "unreadable" });
  await assert.rejects(
    () => rotateDashboardLink({ runDir: RUN_DIR, stateRoot: STATE_ROOT, io }),
    (error) => error.code === "link_key_invalid",
  );
  assert.equal(w.rotations, 0, "a read error never voids every bookmark");
});

test("rotate-link (3): --rotate-link also takes the launch lock — it waits for a held lock and only then rotates", async () => {
  const { w, io } = makeWorld({ instance: instanceRecord() });
  let attempts = 0;
  const innerCreate = io.createLock;
  io.createLock = async (dir, generation, deadline) => {
    attempts += 1;
    if (attempts < 3) return { ok: false, lock: { generation: "bbbbbbbbbbbbbbbb", deadline: w.now + 60_000 } }; // 别人持锁
    return innerCreate(dir, generation, deadline);
  };
  let rotatedWhileHeld = false;
  const innerRotate = io.rotateLinkKey;
  io.rotateLinkKey = async (...args) => {
    rotatedWhileHeld = w.lock !== null && w.lock.generation !== "bbbbbbbbbbbbbbbb";
    return innerRotate(...args);
  };
  const out = await rotateDashboardLink({ runDir: RUN_DIR, stateRoot: STATE_ROOT, io });
  assert.equal(out.outcome, "running");
  assert.ok(attempts >= 3, "it waited for the lock");
  assert.equal(rotatedWhileHeld, true, "the rotation happens while holding the launch lock");
  assert.equal(w.rotations, 1);
});

// ===== 活进程配坏形状记录：不绕成死圈（修正二第 9 条） =====

test("live process + malformed record (145b-fix2): launch says 'pid N is unresponsive, close it first' (no restart hint); stop and restart say the same and write nothing", async () => {
  const bad = () => makeWorld({ instance: { ...instanceRecord(), extra: 1 }, recordOverride: null, identity: { 4242: "same" } });
  const noRestartHint = (error) => {
    assert.equal(error.code, "instance_unresponsive");
    assert.match(error.message, /pid 4242/);
    assert.match(error.message, /请先关掉/);
    assert.doesNotMatch(error.message, /restart/, "restart would only come back to the same error");
    return true;
  };
  const a = bad();
  await assert.rejects(() => launchDashboard({ runDir: RUN_DIR, stateRoot: STATE_ROOT, io: a.io }), noRestartHint);
  assert.equal(a.w.spawned.length, 0);

  const b = bad();
  await assert.rejects(() => dashboardStop({ runDir: RUN_DIR, stateRoot: STATE_ROOT, io: b.io }), noRestartHint);
  assert.equal(b.w.stopRequests.length, 0, "no stop request is written for a record that cannot name a nonce");

  const c = bad();
  await assert.rejects(() => dashboardRestart({ runDir: RUN_DIR, stateRoot: STATE_ROOT, io: c.io }), noRestartHint);
  assert.equal(c.w.stopRequests.length, 0);
  assert.equal(c.w.spawned.length, 0, "restart stops at the same error instead of looping or starting a second instance");

  const status = await dashboardStatus({ runDir: RUN_DIR, stateRoot: STATE_ROOT, io: bad().io });
  assert.equal(status.present, true);
  assert.equal(status.failedCheck, "record-shape");
  assert.equal(status.pid, 4242);
});
// ===== status / stop / restart =====

test("status: same facts as the reuse check — it names WHICH check failed; no key", async () => {
  const { io } = makeWorld({ instance: instanceRecord() });
  const s = await dashboardStatus({ runDir: RUN_DIR, stateRoot: STATE_ROOT, io });
  assert.equal(s.present, true);
  assert.equal(s.pid, 4242);
  assert.equal(s.port, 8123);
  assert.equal(s.protocol, 2);
  assert.equal(s.build, "same");
  assert.equal(s.health, "ok");
  assert.equal(s.failedCheck, null);
  assert.equal("key" in s, false);
  assert.equal("code" in s, false);
  assert.equal("nonce" in s, false);

  const nonceBad = makeWorld({ instance: instanceRecord(), healthByPort: { 8123: { ok: true, nonce: "cd".repeat(16) } } });
  const s2 = await dashboardStatus({ runDir: RUN_DIR, stateRoot: STATE_ROOT, io: nonceBad.io });
  assert.equal(s2.health, "unresponsive");
  assert.equal(s2.failedCheck, "nonce", "the failing check is named");

  const proto = makeWorld({ instance: instanceRecord({ protocol: 1 }) });
  const s3 = await dashboardStatus({ runDir: RUN_DIR, stateRoot: STATE_ROOT, io: proto.io });
  assert.equal(s3.health, "incompatible");
  assert.equal(s3.failedCheck, "protocol");

  const none = await dashboardStatus({ runDir: RUN_DIR, stateRoot: STATE_ROOT, io: makeWorld().io });
  assert.equal(none.present, false);
});

test("status/stop on an OLD-protocol live instance still work (the migration exit)", async () => {
  const oldStatus = makeWorld({ instance: instanceRecord({ protocol: 1 }) });
  const s = await dashboardStatus({ runDir: RUN_DIR, stateRoot: STATE_ROOT, io: oldStatus.io });
  assert.equal(s.present, true, "status reports the old instance");
  assert.equal(s.protocol, 1);
  assert.equal(s.health, "incompatible");
  const oldStop = makeWorld({ instance: instanceRecord({ protocol: 1 }) });
  const realSleep = oldStop.io.sleep;
  oldStop.io.sleep = async (ms) => {
    await realSleep(ms);
    if (oldStop.w.now >= 1_001_000) oldStop.w.identity[4242] = "gone";
  };
  assert.equal((await dashboardStop({ runDir: RUN_DIR, stateRoot: STATE_ROOT, io: oldStop.io })).outcome, "stopped",
    "stop does not look at the protocol: it writes the stop request and waits");
  assert.deepEqual(oldStop.w.stopRequests, [{ generation: GEN_A, nonce: NONCE }]);
});

test("status/stop verify the state dir first — a rejected dir throws before any read or write", async () => {
  const { io } = makeWorld({ instance: instanceRecord() });
  const calls = [];
  const wrapped = { ...io, verifyStateDir: async (...a) => { calls.push("verify"); return { ok: false, reason: "reparse_point" }; }, readInstanceEx: async (...a) => { calls.push("read"); return { status: "absent" }; }, writeStopRequest: async (...a) => { calls.push("write"); } };
  await assert.rejects(() => dashboardStatus({ runDir: RUN_DIR, stateRoot: STATE_ROOT, io: wrapped }), (e) => e.code === "state_dir_rejected");
  await assert.rejects(() => dashboardStop({ runDir: RUN_DIR, stateRoot: STATE_ROOT, io: wrapped }), (e) => e.code === "state_dir_rejected");
  assert.deepEqual(calls, ["verify", "verify"], "no read, no stop-request write after a rejected dir");
});

test("status/stop on a NEVER-created state dir say 'no instance' — nothing to verify, read or write", async () => {
  const calls = [];
  const io = {
    ...makeWorld().io,
    stateDirPresent: async () => false,
    verifyStateDir: async () => { calls.push("verify"); return { ok: true }; },
    readInstanceEx: async () => { calls.push("read"); return { status: "absent" }; },
    writeStopRequest: async () => { calls.push("write"); },
  };
  assert.deepEqual(await dashboardStatus({ runDir: RUN_DIR, stateRoot: STATE_ROOT, io }), { present: false });
  assert.deepEqual(await dashboardStop({ runDir: RUN_DIR, stateRoot: STATE_ROOT, io }), { outcome: "no_instance" });
  assert.deepEqual(calls, [], "an absent state dir is reported as no instance, never verified/read/written");
});

test("stop (145b-fix): a vanished record with a LIVE pid waits until timeout — stopped only when the process is truly gone", async () => {
  const { w, io } = makeWorld({ instance: instanceRecord(), identity: { 4242: "same" } });
  const inst = instanceRecord();
  io.readInstanceEx = async () => (w.stopRequests.length > 0
    ? { status: "absent" } // 停机请求写入后，实例先删了记录
    : { status: "present", raw: inst, record: inst });
  const out = await dashboardStop({ runDir: RUN_DIR, stateRoot: STATE_ROOT, io });
  assert.equal(out.outcome, "timeout", "record gone but the pid lives on -> keep waiting");
  assert.equal(w.stopRequests.length, 1, "the request WAS written while the record existed");
});

test("stop: writes the stop request with the record's nonce; the instance's exit settles it", async () => {
  const { w, io } = makeWorld({ instance: instanceRecord() });
  const realSleep = io.sleep;
  io.sleep = async (ms) => {
    await realSleep(ms);
    if (w.now >= 1_001_000) w.identity[4242] = "gone"; // 实例随后退出
    return undefined;
  };
  assert.equal((await dashboardStop({ runDir: RUN_DIR, stateRoot: STATE_ROOT, io })).outcome, "stopped");
  assert.deepEqual(w.stopRequests, [{ generation: GEN_A, nonce: NONCE }]);
});

test("stop: no live instance -> no_instance (dead record, absent record, malformed record)", async () => {
  for (const setup of [
    makeWorld({ instance: instanceRecord(), identity: {} }), // pid 不在
    makeWorld({ readStatus: "absent" }),
    makeWorld({ instance: { pid: 42, processCreatedAt: 1 } }), // 连 pid 形状都不完整
  ]) {
    assert.equal((await dashboardStop({ runDir: RUN_DIR, stateRoot: STATE_ROOT, io: setup.io })).outcome, "no_instance");
    assert.equal(setup.w.stopRequests.length, 0);
  }
});

test("stop: a timeout keeps the record and never kills anything", async () => {
  const { w, io } = makeWorld({ instance: instanceRecord(), identity: { 4242: "same" } });
  assert.equal((await dashboardStop({ runDir: RUN_DIR, stateRoot: STATE_ROOT, io })).outcome, "timeout");
  assert.notEqual(w.instance, null, "the record is kept");
  assert.equal(w.stopRequests.length, 1);
});

test("restart: stop failure aborts — no spawn, the fixed stop-failed text", async () => {
  const { w, io } = makeWorld({ instance: instanceRecord(), identity: { 4242: "same" } });
  let spawned = 0;
  io.spawnServe = async () => { spawned += 1; return { ok: true, pid: 1 }; };
  await assert.rejects(
    () => dashboardRestart({ runDir: RUN_DIR, stateRoot: STATE_ROOT, io }),
    (error) => error.code === "stop_failed",
  );
  assert.equal(spawned, 0, "restart never starts a second instance when stop failed");
});

test("restart: a successful stop flows into a normal launch", async () => {
  const { w, io } = makeWorld({ instance: instanceRecord({ pid: 4243 }) });
  w.identity = { 4243: "gone" };
  const out = await dashboardRestart({ runDir: RUN_DIR, stateRoot: STATE_ROOT, io });
  assert.equal(out.outcome, "launched");
  assert.ok(launched(w));
});

// ===== 文案闭集 =====

test("error texts: every closed-set code has a fixed Chinese text; unknown codes are programming errors", () => {
  for (const code of DASHBOARD_CONTROL_ERRORS) {
    assert.ok(typeof dashboardControlErrorText(code) === "string" && dashboardControlErrorText(code).length > 0, code);
  }
  assert.equal(dashboardControlErrorText("no_such_code"), undefined);
  // 8：显式端口监听失败要告诉用户怎么重试。
  assert.match(dashboardControlErrorText("port_in_use"), /--port 0/);
  assert.match(dashboardControlErrorText("listen_failed"), /--port 0/);
});
