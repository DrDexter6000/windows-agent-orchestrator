// test/ownerDashboardCli.test.js
//
// 第 145b 批：`wao dashboard` 命令层（常驻实例启动器与运维出口的 CLI 适配）。
//
// 经注入 controlIo（假的世界）驱动 launch/status/stop/restart 的对外行为：
//   - 第 272 批：看板没有口令，打开的地址就是 http://127.0.0.1:<port>/v2/（不带页名、不带筛选）；
//   - --no-open 或打开失败时 URL 打印一次（只进 stdout）；
//   - build 三态的提示行；端口变了就提示用新地址；运行目录缺失的固定报错；
//   - status 如实；stop 超时不强杀的文案；restart 中止。
// 无真实实例、无网络、无浏览器、无 WMI——那些在 ownerDashboardE2e.test.js。
// `runs dashboard --web` 的退役墓碑仍在此处一行。

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { dashboardCommand } from "../../src/commands/dashboard.js";
import { runsDashboardCommand } from "../../src/commands/runs.js";
import { RUNS_DASHBOARD_WEB_RETIRED_MESSAGE } from "../../src/cliHelp.js";
import { normalizeRunDir } from "../../src/application/dashboardPaths.js";

/** 一个假的世界：controlIo 全可控；world.candidate 决定拉起的候选。时钟随 sleep 前进。 */
function makeIo(world) {
  let clock = 1_000_000;
  return {
    now: () => clock,
    sleep: async (ms) => { clock += ms; },
    ensureStateDir: async () => ({ ok: true }),
    verifyStateDir: async () => ({ ok: true }),
    stateDirPresent: async () => true,
    readInstanceEx: async () => (world.instance == null
      ? { status: "absent" }
      : { status: "present", raw: world.instance, record: world.badShape === true ? null : world.instance }),
    publishInstance: async (dir, record) => { world.published = record; },
    readCandidate: async () => world.candidate ?? null,
    candidateBuild: null,
    readResult: async () => world.result ?? null,
    removeResult: async () => {},
    createLock: async (d, g, dl) => {
      if (world.lock === undefined || world.lock === null) { world.lock = { generation: g, deadline: dl }; return { ok: true }; }
      return { ok: false, lock: world.lock };
    },
    readLock: async () => world.lock ?? null,
    takeOverStale: async () => false,
    releaseLock: async (dir, generation) => {
      if (world.lock !== null && world.lock !== undefined && world.lock.generation === generation) world.lock = null;
      return true;
    },
    sweepLeftovers: async () => 0,
    removeCandidate: async () => {},
    writeStopRequest: async (dir, generation, nonce) => { (world.stopRequests ??= []).push({ generation, nonce }); },
    probeIdentity: async () => world.identity ?? "same",
    listenerPids: async (port) => {
      const pids = [];
      if (world.candidate != null && port === world.candidate.port) pids.push(world.candidate.pid);
      if (world.instance != null && port === world.instance.port) pids.push(world.instance.pid);
      return pids;
    },
    health: async (port) => {
      if (world.candidate != null && port === world.candidate.port) return { ok: true, nonce: world.candidate.nonce };
      if (world.instance != null && port === world.instance.port) return { ok: true, nonce: world.instance.nonce };
      return { ok: false };
    },
    spawnServe: async ({ generation, localOnly }) => {
      world.spawned = generation;
      // 候选的监听口径随这次请求（localOnly）：发布前的交叉核对要读到一致的事实。
      world.candidate ??= {
        port: 9001, pid: 777, nonce: "ab".repeat(16), processCreatedAt: 1_700_000_000_000,
        build: { readable: true, srcTree: "f".repeat(40), dirty: false },
        bindHost: localOnly === true ? "127.0.0.1" : "0.0.0.0", lanHost: null,
      };
      return { ok: true, pid: world.candidate.pid };
    },
    readLastPortRecord: async () => {
      if (world.record !== undefined) return world.record === null ? null : { ...world.record };
      if (Number.isInteger(world.lastPort)) return { port: world.lastPort };
      return null;
    },
    writeLastPortRecord: async (dir, record) => {
      if (world.failWriteLastPort) throw Object.assign(new Error("EACCES"), { code: "EACCES" });
      world.record = { ...record };
      world.lastPort = record.port;
    },
    buildSnapshot: async () => world.buildNow ?? { readable: true, srcTree: "f".repeat(40), dirty: false },
  };
}

const runDirOf = (dir) => normalizeRunDir(resolve(dir));

function tempRunDir() {
  const dir = mkdtempSync(join(tmpdir(), "wao-dash-cli-"));
  mkdirSync(dir, { recursive: true });
  return [dir, () => rmSync(dir, { recursive: true, force: true })];
}

const HERE = dirname(fileURLToPath(import.meta.url));
const baseConfig = { runDir: "/runs", registry: "config/agents.json" };

// =====================================================================
// LAUNCH — the start-code URL, the open, the print discipline
// =====================================================================

test("LAUNCH: fresh instance — the opener gets http://127.0.0.1:<port>/v2/ once, nothing printed", async () => {
  const [dir, done] = tempRunDir();
  try {
    const world = {};
    const opened = [];
    const logs = [];
    const out = await dashboardCommand(["--run-dir", dir], baseConfig, {
      controlIo: makeIo(world),
      openUrlFn: async (url) => { opened.push(url); },
      log: (s) => logs.push(s),
    });
    assert.equal(out.outcome, "launched");
    assert.deepEqual(opened, ["http://127.0.0.1:9001/v2/"]);
    assert.ok(!opened[0].includes("?"), "no query string, no credential");
    assert.ok(!logs.some((l) => l.includes("http://")), "the URL is NOT printed when the opener worked");
    assert.ok(logs.some((l) => l.includes("已启动")));
  } finally {
    done();
  }
});

test("LAUNCH: the opened URL never carries a page fragment — --cwd inside a known project no longer adds #workers?project=…, the page lands on Now", async () => {
  const [dir, done] = tempRunDir();
  try {
    const world = {};
    const opened = [];
    await dashboardCommand(["--run-dir", dir, "--cwd", "D:/proj/shop"], baseConfig, {
      controlIo: makeIo(world),
      // The old code looked the directory up and wrote the project into the fragment; a lookup that finds one must change nothing now.
      filterIo: {
        identifyFn: () => ({ kind: "project", key: "d:/proj/shop", displayName: "shop" }),
        bucketIndexFn: () => ({ entries: { "d:/proj/shop": "shop-api" } }),
      },
      openUrlFn: async (url) => { opened.push(url); },
      log: () => {},
    });
    assert.deepEqual(opened, ["http://127.0.0.1:9001/v2/"], "no page, no project filter");
    assert.ok(!/#(?:workers|hist|now|map)/.test(opened[0]), "no page name in the fragment — the default page (Now) opens");
    assert.ok(!opened[0].includes("project="), "no project filter");
  } finally {
    done();
  }
});

test("LAUNCH: restart opens the same fragment-free URL; the old filter injection is gone from the command", async () => {
  const [dir, done] = tempRunDir();
  try {
    const opened = [];
    await dashboardCommand(["restart", "--run-dir", dir, "--cwd", "D:/proj/shop"], baseConfig, {
      controlIo: makeIo({}),
      filterIo: {
        identifyFn: () => ({ kind: "project", key: "d:/proj/shop", displayName: "shop" }),
        bucketIndexFn: () => ({ entries: { "d:/proj/shop": "shop-api" } }),
      },
      openUrlFn: async (url) => { opened.push(url); },
      log: () => {},
    });
    assert.deepEqual(opened, ["http://127.0.0.1:9001/v2/"], "even with an injected project lookup the URL has no filter");
    const source = readFileSync(join(HERE, "..", "..", "src", "commands", "dashboard.js"), "utf8");
    assert.doesNotMatch(source, /filterFragmentOf|identifyProjectFromCwd|loadBucketIndex|#workers/, "the --cwd project filter code is removed, not left dead");
  } finally {
    done();
  }
});

test("LAUNCH: --no-open prints the URL exactly once to stdout; reuse prints the build drift lines", async () => {
  const [dir, done] = tempRunDir();
  try {
    const world = {
      instance: {
        protocol: 4, bindHost: "0.0.0.0", lanHost: null, runDir: runDirOf(dir), pid: 42, processCreatedAt: 1, port: 8123,
        nonce: "ab".repeat(16), generation: "a".repeat(16),
        build: { readable: true, srcTree: "f".repeat(40), dirty: false },
      },
      buildNow: { readable: true, srcTree: "e".repeat(40), dirty: false },
    };
    const logs = [];
    const out = await dashboardCommand(["--run-dir", dir, "--no-open"], baseConfig, {
      controlIo: makeIo(world),
      log: (s) => logs.push(s),
    });
    assert.equal(out.outcome, "reused");
    const urlLines = logs.filter((l) => l === "http://127.0.0.1:8123/v2/");
    assert.equal(urlLines.length, 1, "the URL is printed exactly once");
    assert.ok(logs.some((l) => l.includes("旧版本代码")));
    const world2 = { ...world, buildNow: { readable: true, srcTree: "f".repeat(40), dirty: true } };
    const logs2 = [];
    await dashboardCommand(["--run-dir", dir, "--no-open"], baseConfig, {
      controlIo: makeIo(world2),
      log: (s) => logs2.push(s),
    });
    assert.ok(logs2.some((l) => l.includes("无法确认实例版本")));
  } finally {
    done();
  }
});

test("LAUNCH: a failing opener prints the URL once (stdout) and still completes", async () => {
  const [dir, done] = tempRunDir();
  try {
    const world = {};
    const logs = [];
    const out = await dashboardCommand(["--run-dir", dir], baseConfig, {
      controlIo: makeIo(world),
      openUrlFn: async () => { throw new Error("rundll32 missing"); },
      log: (s) => logs.push(s),
    });
    assert.equal(out.outcome, "launched");
    assert.equal(logs.filter((l) => l.includes("http://127.0.0.1:9001/v2/")).length, 1, "printed once");
    assert.ok(logs.some((l) => l.includes("无法自动打开浏览器")));
  } finally {
    done();
  }
});

test("RESTART (round 4 / opus 可选 2): an unknown build says the restart hint exactly once", async () => {
  const [dir, done] = tempRunDir();
  try {
    const logs = [];
    await dashboardCommand(["restart", "--run-dir", dir, "--no-open"], baseConfig, {
      controlIo: makeIo({ buildNow: { readable: true, srcTree: "f".repeat(40), dirty: true } }),
      log: (s) => logs.push(s),
    });
    assert.equal(logs.filter((l) => l.includes("无法确认实例版本")).length, 1, "no duplicated line");
  } finally {
    done();
  }
});

test("LAUNCH (272): a port change is reported as 'the port changed, use the new address'", async () => {
  const [dir, done] = tempRunDir();
  try {
    const logs = [];
    await dashboardCommand(["--run-dir", dir, "--port", "9001", "--no-open"], baseConfig, {
      controlIo: makeIo({ lastPort: 9471 }), // 上次端口 9471，这次显式 9001
      log: (s) => logs.push(s),
    });
    assert.ok(logs.some((l) => l.includes("端口变了，请用新地址。")), "the fixed port-change line");
    assert.ok(logs.some((l) => l === "http://127.0.0.1:9001/v2/"), "the new address is printed");
  } finally {
    done();
  }
});

test("LAUNCH (272): the retired --rotate-link is an unknown option — it is ignored and the launcher proceeds normally", async () => {
  const [dir, done] = tempRunDir();
  try {
    const logs = [];
    const opened = [];
    const out = await dashboardCommand(["--run-dir", dir, "--rotate-link", "--no-open"], baseConfig, {
      controlIo: makeIo({}),
      openUrlFn: async (url) => { opened.push(url); },
      log: (s) => logs.push(s),
    });
    assert.equal(out.outcome, "launched", "no rotation path exists any more: the normal launcher runs");
    assert.deepEqual(opened, [], "--no-open still means no browser");
    assert.ok(logs.some((l) => l === "http://127.0.0.1:9001/v2/"), "the plain address is printed");
  } finally {
    done();
  }
});

test("LAUNCH (8): an explicit --port that cannot listen prints the --port 0 escape", async () => {
  const [dir, done] = tempRunDir();
  try {
    const world = { lastPort: 9471 };
    const io = makeIo(world);
    io.spawnServe = async () => { world.result = { reason: "listen_failed" }; return { ok: true, pid: 777 }; };
    await assert.rejects(
      dashboardCommand(["--run-dir", dir, "--port", "9001", "--no-open"], baseConfig, { controlIo: io, log: () => {} }),
      /--port 0/,
    );
  } finally {
    done();
  }
});

test("LAUNCH (272): a failed port record is reported; the dashboard still starts", async () => {
  const [dir, done] = tempRunDir();
  try {
    const logs = [];
    const world = { lastPort: 9001 };
    const io = makeIo(world);
    io.writeLastPortRecord = async () => { throw Object.assign(new Error("EACCES"), { code: "EACCES" }); };
    await dashboardCommand(["--run-dir", dir, "--no-open"], baseConfig, { controlIo: io, log: (s) => logs.push(s) });
    assert.ok(logs.some((l) => l.includes("端口记录没写进去")), "the failed record is said out loud");
    assert.ok(logs.some((l) => l === "http://127.0.0.1:9001/v2/"), "the address is still printed");
  } finally {
    done();
  }
});

test("LAUNCH: a missing run directory is a fixed error before anything starts", async () => {
  const missing = join(tmpdir(), "wao-dash-cli-no-such-" + Date.now());
  let spawned = 0;
  await assert.rejects(
    dashboardCommand(["--run-dir", missing], baseConfig, {
      controlIo: { ...makeIo({}), spawnServe: async () => { spawned += 1; return { ok: true, pid: 1 }; } },
      log: () => {},
    }),
    /运行目录/,
  );
  assert.equal(spawned, 0);
});

test("LAUNCH: a protocol-incompatible (old) record refuses to start (restart hint)", async () => {
  const [dir, done] = tempRunDir();
  try {
    const world = {
      instance: {
        protocol: 2, runDir: runDirOf(dir), pid: 42, processCreatedAt: 1, port: 8123,
        nonce: "ab".repeat(16), generation: "a".repeat(16),
        build: { readable: true, srcTree: "f".repeat(40), dirty: false },
      },
    };
    await assert.rejects(
      dashboardCommand(["--run-dir", dir], baseConfig, { controlIo: makeIo(world), log: () => {} }),
      /restart/,
    );
  } finally {
    done();
  }
});

// =====================================================================
// STATUS / STOP / RESTART
// =====================================================================

test("STATUS (145b-fix): prints the reuse-check verdict and names WHICH check failed", async () => {
  const [dir, done] = tempRunDir();
  try {
    const world = {
      instance: {
        protocol: 4, bindHost: "0.0.0.0", lanHost: null, runDir: runDirOf(dir), pid: 42, processCreatedAt: 1_700_000_000_000, port: 8123,
        nonce: "ab".repeat(16), generation: "a".repeat(16),
        build: { readable: true, srcTree: "f".repeat(40), dirty: false },
      },
    };
    const logs = [];
    await dashboardCommand(["status", "--run-dir", dir], baseConfig, {
      controlIo: makeIo(world),
      log: (s) => logs.push(s),
    });
    const text = logs.join("\n");
    assert.ok(text.includes("pid 42") && text.includes("端口 8123") && text.includes("协议版本 4"));
    assert.ok(text.includes("监听：本机 + 局域网（口令锁）"), "the listen mode is reported");
    assert.ok(!text.includes("http://"), "no LAN address line when the record has no lanHost");
    assert.ok(!/[0-9a-f]{64}/.test(text), "no credential in status output");
    // 局域网地址（记录里有 lanHost）原样展示；口令绝不出现。
    const lanWorld = { instance: { ...world.instance, lanHost: "192.168.1.10" } };
    const lanLogs = [];
    await dashboardCommand(["status", "--run-dir", dir], baseConfig, {
      controlIo: makeIo(lanWorld),
      log: (s) => lanLogs.push(s),
    });
    const lanText = lanLogs.join("\n");
    assert.ok(lanText.includes("http://192.168.1.10:8123/v2/"), "the LAN address is shown");
    assert.ok(!/[0-9a-f]{64}/.test(lanText), "still no credential");
    // 本机-only 的记录说“仅本机”。
    const localWorld = { instance: { ...world.instance, bindHost: "127.0.0.1", lanHost: null } };
    const localLogs = [];
    await dashboardCommand(["status", "--run-dir", dir], baseConfig, {
      controlIo: makeIo(localWorld),
      log: (s) => localLogs.push(s),
    });
    assert.ok(localLogs.join("\n").includes("监听：仅本机"), "the local-only mode is reported");
    const empty = [];
    await dashboardCommand(["status", "--run-dir", dir], baseConfig, {
      controlIo: makeIo({}),
      log: (s) => empty.push(s),
    });
    assert.ok(empty.some((l) => l.includes("没有正在运行的看板实例")));
  } finally {
    done();
  }
});

// ---- 活进程配形状不对的记录：不绕成死圈（修正二第 9 条） ----

const badShapeWorld = (dir) => ({
  badShape: true,
  instance: { protocol: 4, bindHost: "0.0.0.0", lanHost: null, runDir: runDirOf(dir), pid: 42, processCreatedAt: 1, port: 8123, extra: true },
});
const closeItFirst = (error) => {
  assert.match(error.message, /pid 42 的看板实例无响应，请先关掉它/);
  assert.doesNotMatch(error.message, /restart/, "restart would come back to the very same error");
  return true;
};

test("LAUNCH/STOP/RESTART (145b-fix2): a LIVE pid with a malformed record is reported as 'pid N unresponsive, close it first' — never a restart hint, never a stop request", async () => {
  const [dir, done] = tempRunDir();
  try {
    for (const argv of [[], ["stop"], ["restart"]]) {
      const world = badShapeWorld(dir);
      let spawned = 0;
      const io = makeIo(world);
      io.spawnServe = async () => { spawned += 1; return { ok: true, pid: 1 }; };
      await assert.rejects(
        dashboardCommand([...argv, "--run-dir", dir, "--no-open"], baseConfig, { controlIo: io, log: () => {} }),
        closeItFirst,
        `dashboard ${argv.join(" ")}`,
      );
      assert.equal(spawned, 0, "no second instance is started");
      assert.equal(world.stopRequests, undefined, "no stop request is written");
    }
  } finally {
    done();
  }
});

test("STATUS (145b-fix2): a live pid with a malformed record says to close it first — not 'restart'", async () => {
  const [dir, done] = tempRunDir();
  try {
    const logs = [];
    await dashboardCommand(["status", "--run-dir", dir], baseConfig, { controlIo: makeIo(badShapeWorld(dir)), log: (s) => logs.push(s) });
    const text = logs.join("\n");
    assert.match(text, /pid 42/);
    assert.match(text, /请先关掉/);
    assert.doesNotMatch(text, /restart/);
  } finally {
    done();
  }
});
test("STOP: timeout reports honestly (no kill, no record deletion) with the fixed lines", async () => {
  const [dir, done] = tempRunDir();
  try {
    const world = {
      instance: {
        protocol: 4, bindHost: "0.0.0.0", lanHost: null, runDir: runDirOf(dir), pid: 42, processCreatedAt: 1, port: 8123,
        nonce: "ab".repeat(16), generation: "a".repeat(16),
        build: { readable: true, srcTree: "f".repeat(40), dirty: false },
      },
    };
    const io = makeIo(world);
    io.probeIdentity = async () => "same"; // 活着不退：等满 STOP_WAIT（注入 sleep 即时返回）
    await assert.rejects(
      dashboardCommand(["stop", "--run-dir", dir], baseConfig, { controlIo: io, log: () => {} }),
      /没有按时退出/,
    );
    assert.notEqual(world.instance, null, "the record is kept");
  } finally {
    done();
  }
});

test("RESTART: aborted when stop fails — no spawn, the fixed stop-failed text", async () => {
  const [dir, done] = tempRunDir();
  try {
    const world = {
      instance: {
        protocol: 4, bindHost: "0.0.0.0", lanHost: null, runDir: runDirOf(dir), pid: 42, processCreatedAt: 1, port: 8123,
        nonce: "ab".repeat(16), generation: "a".repeat(16),
        build: { readable: true, srcTree: "f".repeat(40), dirty: false },
      },
    };
    const io = makeIo(world);
    io.probeIdentity = async () => "same";
    let spawned = 0;
    io.spawnServe = async () => { spawned += 1; return { ok: true, pid: 1 }; };
    await assert.rejects(
      dashboardCommand(["restart", "--run-dir", dir], baseConfig, { controlIo: io, log: () => {} }),
      /没有按时退出|中止/,
    );
    assert.equal(spawned, 0, "restart never starts a second instance when stop failed");
  } finally {
    done();
  }
});

// =====================================================================
// RETIRED — `runs dashboard --web` keeps its tombstone
// =====================================================================

test("RETIRED: runs dashboard --web throws the fixed text and starts nothing", async () => {
  await assert.rejects(
    () => runsDashboardCommand(["--web"], baseConfig),
    (error) => error.message === RUNS_DASHBOARD_WEB_RETIRED_MESSAGE,
  );
});

// =====================================================================
// LAN 批：--local-only / --lan-host / 局域网连接信息块
// =====================================================================

test("LAN CLI: a successful /api/lan read prints the LAN URL, the passcode, the alternatives and the trust notice", async () => {
  const [dir, done] = tempRunDir();
  try {
    const io = makeIo({});
    const lanInfoCalls = [];
    io.lanInfo = async (port) => { lanInfoCalls.push(port); return {
      enabled: true, lanHost: "192.168.1.10", passcode: "abcd-2345",
      candidates: [{ address: "192.168.1.10", iface: "Wi-Fi", kind: "physical" }, { address: "10.0.0.5", iface: "Ethernet", kind: "physical" }],
    }; };
    const logs = [];
    await dashboardCommand(["--run-dir", dir, "--no-open"], baseConfig, { controlIo: io, log: (s) => logs.push(s) });
    assert.deepEqual(lanInfoCalls, [9001], "the LAN info is fetched over the loopback on the published port");
    const text = logs.join("\n");
    assert.ok(text.includes("局域网访问已开启：http://192.168.1.10:9001/v2/"), "the LAN address is printed");
    assert.ok(text.includes("局域网访问口令：abcd-2345"), "the passcode is printed to the OWNER's terminal");
    assert.ok(text.includes("10.0.0.5"), "the alternative NIC address is printed");
    assert.ok(!text.includes("10.0.0.5:"), "alternatives are bare addresses, not URLs");
    assert.ok(text.includes("信任当前网络"), "the trust notice is printed");
    // URL 打印纪律不变：本机地址只出现一次。
    assert.equal(logs.filter((l) => l === "http://127.0.0.1:9001/v2/").length, 1);
  } finally {
    done();
  }
});

test("LAN CLI: a failed /api/lan read says one fixed line (no invented address, no invented passcode); an io without the seam prints nothing", async () => {
  const [dir, done] = tempRunDir();
  try {
    const io = makeIo({});
    io.lanInfo = async () => null;
    const logs = [];
    await dashboardCommand(["--run-dir", dir, "--no-open"], baseConfig, { controlIo: io, log: (s) => logs.push(s) });
    const text = logs.join("\n");
    assert.ok(text.includes("局域网连接信息暂时读不到"), "the fixed fallback line");
    assert.equal(text.split("http://192.168.").length - 1, 0, "no invented LAN address");
    const plain = makeIo({});
    const plainLogs = [];
    await dashboardCommand(["--run-dir", dir, "--no-open"], baseConfig, { controlIo: plain, log: (s) => plainLogs.push(s) });
    assert.equal(plainLogs.join("\n").includes("局域网"), false, "an io without the lanInfo seam (old injection worlds) prints no LAN lines at all");
  } finally {
    done();
  }
});

test("LAN CLI: --local-only prints the local-only notice and never fetches the LAN info; the flags are validated fail-closed", async () => {
  const [dir, done] = tempRunDir();
  try {
    const io = makeIo({});
    let fetched = 0;
    io.lanInfo = async () => { fetched += 1; return { enabled: true, lanHost: "192.168.1.10", passcode: "x", candidates: [] }; };
    const logs = [];
    await dashboardCommand(["--run-dir", dir, "--no-open", "--local-only"], baseConfig, { controlIo: io, log: (s) => logs.push(s) });
    const text = logs.join("\n");
    assert.equal(fetched, 0, "--local-only never reads the LAN info");
    assert.ok(text.includes("只监听 127.0.0.1"), "the local-only notice");
    assert.ok(!text.includes("局域网访问已开启"), "no LAN block");

    await assert.rejects(
      () => dashboardCommand(["--run-dir", dir, "--local-only", "--lan-host", "192.168.1.10"], baseConfig, { controlIo: makeIo({}), log: () => {} }),
      /不能同时使用/,
    );
    // 注：--lan-host 后跟空串时 parseOptions 把它当无值旗标（falsy），空值到不了校验器。
    for (const bad of ["not-an-ip", "127.0.0.1", "192.168.001.005"]) {
      await assert.rejects(
        () => dashboardCommand(["--run-dir", dir, "--lan-host", bad], baseConfig, { controlIo: makeIo({}), log: () => {} }),
        /--lan-host/,
        `--lan-host ${JSON.stringify(bad)}`,
      );
    }
    // --lan-host 缺值（parseOptions 收到 true）同样拒绝。
    await assert.rejects(
      () => dashboardCommand(["--run-dir", dir, "--lan-host"], baseConfig, { controlIo: makeIo({}), log: () => {} }),
      /--lan-host/,
    );
  } finally {
    done();
  }
});

test("LAN CLI: a mode-mismatched live instance surfaces the control plane's mode_mismatch text (restart hint)", async () => {
  const [dir, done] = tempRunDir();
  try {
    const world = {
      instance: {
        protocol: 4, bindHost: "0.0.0.0", lanHost: null, runDir: runDirOf(dir), pid: 42, processCreatedAt: 1,
        port: 8123, nonce: "ab".repeat(16), generation: "a".repeat(16),
        build: { readable: true, srcTree: "f".repeat(40), dirty: false },
      },
    };
    await assert.rejects(
      () => dashboardCommand(["--run-dir", dir, "--local-only", "--no-open"], baseConfig, { controlIo: makeIo(world), log: () => {} }),
      /监听模式|restart/,
    );
  } finally {
    done();
  }
});

// =====================================================================
// 二维码批：终端二维码的打印纪律
//   - 支持二维码的现代 TTY + 列数够：打半高方块（ANSI 黑字白底）+ 一句提示；
//     一次性票据只编码进二维码，明文 URL 行永远不带 #code=；
//   - 非 TTY 管道：不打方块也不打降级提示（保持既有干净输出）；
//   - 窄列 / 老控制台的 TTY：只打一句降级提示。
// =====================================================================

const LAN_INFO_WITH_TICKET = {
  enabled: true, lanHost: "192.168.1.10", passcode: "abcd-2345",
  candidates: [{ address: "192.168.1.10", iface: "Wi-Fi", kind: "physical" }, { address: "10.0.0.5", iface: "Ethernet", kind: "physical" }],
  ticket: "0123456789abcdef0123456789abcdef",
  expiresAt: 1_700_000_060_000,
};

test("LAN CLI QR: a capable TTY prints the half-block QR; the plain URL line never carries #code= and the ticket never leaks as text", async () => {
  const [dir, done] = tempRunDir();
  try {
    const io = makeIo({});
    io.lanInfo = async () => ({ ...LAN_INFO_WITH_TICKET });
    const logs = [];
    await dashboardCommand(["--run-dir", dir, "--no-open"], baseConfig, {
      controlIo: io, log: (s) => logs.push(s),
      terminal: { isTTY: true, columns: 120, env: { WT_SESSION: "1" } },
    });
    const text = logs.join("\n");
    // 明文纪律：网址行不带票据，票据不以文本出现在任何行。
    assert.ok(text.includes("局域网访问已开启：http://192.168.1.10:9001/v2/"), "the plain URL line stays bare");
    assert.equal(text.includes("#code="), false, "#code= never appears as text");
    assert.equal(text.includes(LAN_INFO_WITH_TICKET.ticket), false, "the ticket itself is never printed");
    // 方块纪律：半高方块行（ANSI 黑字白底）+ 提示句。
    assert.ok(text.includes("手机扫码直达看板"), "the scan hint is printed");
    const qrLines = logs.filter((line) => line.startsWith("\x1b[30;107m"));
    assert.ok(qrLines.length >= 15, `the QR block is printed (${qrLines.length} lines)`);
    for (const line of qrLines) {
      assert.ok(line.startsWith("\x1b[30;107m") && line.endsWith("\x1b[0m"), "black-on-white ANSI wrap");
      assert.ok(!/[#a-zA-Z]/.test(line.slice("\x1b[30;107m".length, line.length - "\x1b[0m".length)), "QR rows are pure half-blocks");
    }
    assert.ok(text.includes("信任当前网络"), "the trust notice closes the block");
  } finally {
    done();
  }
});

test("LAN CLI QR: a non-TTY pipe prints no QR block and no fallback hint (clean output preserved)", async () => {
  const [dir, done] = tempRunDir();
  try {
    const io = makeIo({});
    io.lanInfo = async () => ({ ...LAN_INFO_WITH_TICKET });
    const logs = [];
    await dashboardCommand(["--run-dir", dir, "--no-open"], baseConfig, {
      controlIo: io, log: (s) => logs.push(s),
      terminal: { isTTY: false, columns: 200, env: { WT_SESSION: "1" } },
    });
    const text = logs.join("\n");
    assert.equal(text.includes("手机扫码直达看板"), false, "no QR hint on a pipe");
    assert.equal(logs.some((line) => line.startsWith("\x1b[")), false, "no ANSI rows on a pipe");
    assert.equal(text.includes("#code="), false);
    assert.ok(text.includes("局域网访问已开启：http://192.168.1.10:9001/v2/"), "the plain LAN lines are unchanged");
    // 没有注入 terminal 时同样干净（旧测试世界零破坏）。
    const io2 = makeIo({});
    io2.lanInfo = async () => ({ ...LAN_INFO_WITH_TICKET });
    const logs2 = [];
    await dashboardCommand(["--run-dir", dir, "--no-open"], baseConfig, { controlIo: io2, log: (s) => logs2.push(s) });
    assert.equal(logs2.join("\n").includes("手机扫码直达看板"), false);
    assert.equal(logs2.some((line) => line.startsWith("\x1b[")), false);
  } finally {
    done();
  }
});

test("LAN CLI QR: a narrow TTY or an old conhost degrades to one fixed hint line", async () => {
  const [dir, done] = tempRunDir();
  try {
    for (const [label, terminal] of [
      ["narrow TTY", { isTTY: true, columns: 40, env: { WT_SESSION: "1" }, platform: "win32" }],
      ["old conhost", { isTTY: true, columns: 120, env: {}, platform: "win32" }],
      ["dumb POSIX term", { isTTY: true, columns: 120, env: { TERM: "dumb" }, platform: "linux" }],
    ]) {
      const io = makeIo({});
      io.lanInfo = async () => ({ ...LAN_INFO_WITH_TICKET });
      const logs = [];
      await dashboardCommand(["--run-dir", dir, "--no-open"], baseConfig, { controlIo: io, log: (s) => logs.push(s), terminal });
      const text = logs.join("\n");
      assert.ok(text.includes("当前终端宽度/环境不支持二维码"), `${label}: the fallback hint`);
      assert.equal(logs.some((line) => line.startsWith("\x1b[")), false, `${label}: no half-block rows`);
      assert.equal(text.includes("#code="), false, `${label}: the ticket never leaks`);
    }
  } finally {
    done();
  }
});

// =====================================================================
// 审计返工回归：--local-only 绝不 fail-open；非法参数不建目录；口令不进 status
// =====================================================================

test("LAN CLI: --local-only with an extra value (or an = form) is fail-closed — never a silent LAN open", async () => {
  const [dir, done] = tempRunDir();
  try {
    await assert.rejects(
      () => dashboardCommand(["--run-dir", dir, "--local-only", "true"], baseConfig, { controlIo: makeIo({}), log: () => {} }),
      /--local-only/,
      "--local-only true",
    );
    await assert.rejects(
      () => dashboardCommand(["--run-dir", dir, "--local-only", "1"], baseConfig, { controlIo: makeIo({}), log: () => {} }),
      /--local-only/,
      "--local-only 1",
    );
    await assert.rejects(
      () => dashboardCommand(["--run-dir", dir, "--local-only=false"], baseConfig, { controlIo: makeIo({}), log: () => {} }),
      /--local-only/,
      "--local-only=false",
    );
    await assert.rejects(
      () => dashboardCommand(["restart", "--run-dir", dir, "--local-only", "true"], baseConfig, { controlIo: makeIo({}), log: () => {} }),
      /--local-only/,
      "restart --local-only true",
    );
  } finally {
    done();
  }
});

test("LAN CLI: invalid --lan-host / --local-only / --port fail BEFORE the run directory is created", async () => {
  const missing = join(tmpdir(), "wao-dash-cli-no-dir-" + Date.now());
  try {
    await assert.rejects(
      () => dashboardCommand(["--run-dir", missing, "--lan-host", "not-an-ip"], baseConfig, { controlIo: makeIo({}), log: () => {} }),
      /--lan-host/,
    );
    await assert.rejects(
      () => dashboardCommand(["restart", "--run-dir", missing, "--local-only", "oops"], baseConfig, { controlIo: makeIo({}), log: () => {} }),
      /--local-only/,
    );
    await assert.rejects(
      () => dashboardCommand(["--run-dir", missing, "--port", "nope"], baseConfig, { controlIo: makeIo({}), log: () => {} }),
      /--port/,
    );
    assert.equal(existsSync(missing), false, "no run directory was created for invalid options");
  } finally {
    rmSync(missing, { recursive: true, force: true });
  }
});

test("LAN CLI: the passcode printed at launch NEVER shows up in status output; lanHost null still prints the passcode with a clear notice", async () => {
  const [dir, done] = tempRunDir();
  try {
    const io = makeIo({
      instance: {
        protocol: 4, bindHost: "0.0.0.0", lanHost: null, runDir: runDirOf(dir), pid: 42, processCreatedAt: 1,
        port: 8123, nonce: "ab".repeat(16), generation: "a".repeat(16),
        build: { readable: true, srcTree: "f".repeat(40), dirty: false },
      },
    });
    io.lanInfo = async () => ({ enabled: true, lanHost: "192.168.1.10", passcode: "abcd-2345", candidates: [] });
    const launchLogs = [];
    await dashboardCommand(["--run-dir", dir, "--no-open"], baseConfig, { controlIo: io, log: (s) => launchLogs.push(s) });
    const launchText = launchLogs.join("\n");
    assert.ok(launchText.includes("局域网访问口令：abcd-2345"), "the passcode IS printed at launch (Owner's terminal)");
    // status 用同一个世界（口令已知）：绝不泄露口令。
    const statusLogs = [];
    await dashboardCommand(["status", "--run-dir", dir], baseConfig, { controlIo: io, log: (s) => statusLogs.push(s) });
    const statusText = statusLogs.join("\n");
    assert.ok(!statusText.includes("abcd-2345"), "the known passcode never appears in status output");
    // lanHost 为 null 的 lanInfo：口令照发 + 明确提示。
    const nullIo = makeIo({});
    nullIo.lanInfo = async () => ({ enabled: true, lanHost: null, passcode: "abcd-2345", candidates: [] });
    const nullLogs = [];
    await dashboardCommand(["--run-dir", dir, "--no-open"], baseConfig, { controlIo: nullIo, log: (s) => nullLogs.push(s) });
    const nullText = nullLogs.join("\n");
    assert.ok(nullText.includes("未检测到可用局域网 IPv4"), "the clear no-NIC notice");
    assert.ok(nullText.includes("局域网访问口令：abcd-2345"), "the passcode still prints when there is no NIC address yet");
    assert.ok(nullText.includes("信任当前网络"), "and the trust notice");
    assert.ok(!nullText.includes("http://192.168."), "no invented LAN address");
  } finally {
    done();
  }
});
