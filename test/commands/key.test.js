import { EventEmitter } from "node:events";
import test from "node:test";
import assert from "node:assert/strict";

import { waoKeyCommand, shellEnvHint, KEY_USAGE_TEXT } from "../../src/commands/key.js";
import { readWindowsUserEnvState } from "../../src/application/credentialReadiness.js";
import { renderErrorText } from "../../src/safeText.js";

const NAME = "WAO_TEST_KEY_SET_SENTINEL";
const SECRET = "wao-key-set-test-secret-9f8e7d6c";
const INVALID_INPUT_MESSAGE = "输入里有方向键、Esc、空格、输入法字符等，已中止，未写入；请重新运行，直接粘贴或输入 key";
const ABSENT = Object.freeze({ status: "absent" });
const valueState = (value) => ({ status: "value", value });

class FakeTty extends EventEmitter {
  constructor(groups, { isTTY = true, rawMode = "ok" } = {}) {
    super();
    this.groups = groups.map((group) => Array.isArray(group) ? group : [group]);
    this.isTTY = isTTY;
    this.index = 0;
    this.paused = true;
    this.rawMode = false;
    this.rawModeHistory = [];
    if (rawMode === "missing") this.setRawMode = undefined;
    else if (rawMode === "throw") this.setRawMode = () => { throw new Error("raw mode unavailable"); };
  }

  setEncoding() {}

  setRawMode(enabled) {
    this.rawMode = enabled;
    this.rawModeHistory.push(enabled);
  }

  resume() {
    this.paused = false;
    let groupOffset = 0;
    for (const group of this.groups) {
      for (const item of group) {
        const data = typeof item === "string" ? item : item.data;
        const delayMs = groupOffset + (typeof item === "string" ? 0 : (item.delayMs ?? 0));
        const emit = () => {
          if (!this.paused) this.emit("data", data);
        };
        if (delayMs === 0) queueMicrotask(emit);
        else setTimeout(emit, delayMs);
      }
      groupOffset += 30;
    }
  }

  pause() {
    this.paused = true;
  }
}

function fakeOutput() {
  return {
    text: "",
    write(chunk) {
      this.text += String(chunk);
      return true;
    },
  };
}

function fakeSpawn(f, { closeCode = 0, spawnError = false, killed = false, deferClose = false } = {}) {
  return (command, argv, options) => {
    const call = { command, argv, options, stdin: undefined };
    f.calls.push(call);
    const child = new EventEmitter();
    child.killed = killed;
    child.stdin = new EventEmitter();
    child.stdin.end = (value) => {
      call.stdin = value;
      if (deferClose) return;
      queueMicrotask(() => {
        if (spawnError) child.emit("error", new Error(`spawn failed while handling ${SECRET}`));
        else child.emit("close", closeCode, null);
      });
    };
    child.kill = () => { child.killed = true; };
    f.children.push(child);
    return child;
  };
}

function fixture({
  inputGroups = [[`${SECRET}\r`]],
  reads = [ABSENT, valueState(SECRET)],
  platform = "win32",
  isTTY = true,
  rawMode = "ok",
  closeCode = 0,
  spawnError = false,
  killed = false,
  deferClose = false,
  processEnv = {},
  registryEntries = [],
  registryError = false,
  pasteWindowMs = 15,
} = {}) {
  const stdin = new FakeTty(inputGroups, { isTTY, rawMode });
  const stdout = fakeOutput();
  const remainingReads = [...reads];
  const processEvents = new EventEmitter();
  const f = {
    stdin,
    stdout,
    processEvents,
    calls: [],
    children: [],
    args: ["set", NAME],
    config: {
      registry: "fixture-agents.json",
      loadLanesConfigFn: () => ({ ok: true, lanes: [], issues: [] }),
    },
    deps: {},
  };
  f.deps = {
    stdin,
    stdout,
    processEvents,
    platform,
    pasteWindowMs,
    env: processEnv,
    userEnvStateReader: async () => remainingReads.length > 1 ? remainingReads.shift() : remainingReads[0],
    userEnvReader: async () => undefined,
    spawnFn: fakeSpawn(f, { closeCode, spawnError, killed, deferClose }),
    readRegistryAttemptFn: async () => registryError
      ? { registry: null, error: new Error("unreadable") }
      : { registry: { effectiveEntries: () => registryEntries }, error: null },
  };
  return f;
}

async function run(f) {
  return waoKeyCommand(f.args, f.config, f.deps);
}

async function failureOf(promise) {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  assert.fail("命令应当拒绝");
}

async function waitFor(predicate) {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  assert.fail("等待条件超时");
}

function assertNoSecret(text) {
  assert.ok(!text.includes(SECRET), `输出或异常里出现了凭据值：${text}`);
}

function assertTerminalRestored(f) {
  assert.equal(f.stdin.rawMode, false);
  assert.equal(f.stdin.listenerCount("data"), 0);
  assert.equal(f.stdin.listenerCount("close"), 0);
}

test("wao key set：变量名必须符合 1–64 位环境变量名规则", async () => {
  for (const name of ["1BAD", "BAD-NAME", "BAD NAME", "A".repeat(65)]) {
    const f = fixture();
    f.args = ["set", name];
    const error = await failureOf(run(f));
    assert.match(error.message, /变量名必须匹配 \^\[A-Za-z_\]\[A-Za-z0-9_\]\{0,63\}\$/);
    assert.equal(f.calls.length, 0);
    assert.equal(f.stdout.text, "");
  }
});

test("wao key set：系统变量名不分大小写拒绝", async () => {
  const names = ["PATH", "pathext", "Temp", "TMP", "PSMODULEPATH", "COMSPEC", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "HOMEDRIVE", "HOMEPATH", "SYSTEMROOT", "WINDIR"];
  for (const name of names) {
    const f = fixture();
    f.args = ["set", name];
    await assert.rejects(run(f), new RegExp(`${name} 是系统变量名，拒绝修改`));
    assert.equal(f.calls.length, 0);
  }
});

test("wao key set：stdin 非 TTY 时点名可用终端", async () => {
  const f = fixture({ isTTY: false });
  await assert.rejects(run(f), /请在 PowerShell 或 Windows Terminal 里运行；Git Bash（mintty）里 stdin 不是终端，也会被拒/);
  assert.equal(f.calls.length, 0);
  assert.equal(f.stdout.text, "");
});

test("wao key set：空输入拒绝", async () => {
  const f = fixture({ inputGroups: [["\r"]] });
  await assert.rejects(run(f), new RegExp(`${NAME} 的值不能为空`));
  assert.equal(f.calls.length, 0);
  assert.equal(f.stdout.text, `输入 ${NAME} 的值（不回显，回车结束）：\n`);
  assertTerminalRestored(f);
});

test("wao key set：所有非可见 ASCII 和编辑控制字符立即中止", async () => {
  const inputs = ["\x1b", "\x1b[A", "\x1b[3~", "\x04", "\t", " ", "\x00", "中文", "clé"];
  for (const input of inputs) {
    const f = fixture({ inputGroups: [[`abc${input}`]] });
    const error = await failureOf(run(f));
    assert.equal(error.message, INVALID_INPUT_MESSAGE, `输入 ${JSON.stringify(input)}`);
    assert.equal(f.calls.length, 0);
    assertTerminalRestored(f);
    assertNoSecret(f.stdout.text + error.message + error.stack);
  }
});

test("wao key set：超过 4096 个可见 ASCII 中止，边界长度可写", async () => {
  const tooLong = "A".repeat(4097);
  const f = fixture({ inputGroups: [[`${tooLong}\r`]] });
  await assert.rejects(run(f), /值超过 4096 个字符，已中止，未写入/);
  assert.equal(f.calls.length, 0);
  assertTerminalRestored(f);

  const longest = "A".repeat(4096);
  const ok = fixture({ inputGroups: [[`${longest}\r`]], reads: [ABSENT, valueState(longest)] });
  await run(ok);
  assert.equal(ok.calls[0].stdin.length, 4096);
});

test("wao key set：括号粘贴标记跨分片识别并丢弃，CRLF 不算第二行", async () => {
  const f = fixture({
    inputGroups: [[
      "\x1b[20",
      { data: `0~${SECRET}\r\n`, delayMs: 1 },
      { data: "\x1b[20", delayMs: 2 },
      { data: "1~", delayMs: 3 },
    ]],
  });
  await run(f);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].stdin, SECRET);
  assert.doesNotMatch(f.stdout.text, /多行/);
});

test("wao key set：回车后同一分片有剩余内容判多行并排空输入", async () => {
  const f = fixture({
    inputGroups: [[`${SECRET}\recho SHOULD_NOT_RUN`, { data: "more-input", delayMs: 2 }]],
  });
  const error = await failureOf(run(f));
  assert.equal(error.message, "粘贴的内容有多行，未写入");
  assert.equal(f.calls.length, 0);
  assertTerminalRestored(f);
  assert.equal(f.stdin.paused, true);
});

test("wao key set：回车后等待窗内到达的第二行也判多行", async () => {
  const f = fixture({
    pasteWindowMs: 30,
    inputGroups: [[
      `${SECRET}\r`,
      { data: "second-line\r", delayMs: 3 },
    ]],
  });
  await assert.rejects(run(f), /粘贴的内容有多行，未写入/);
  assert.equal(f.calls.length, 0);
  assertTerminalRestored(f);
});

test("wao key set：每块输入都重置静默计时，最后一块静默后才报多行", async () => {
  const f = fixture({
    pasteWindowMs: 40,
    inputGroups: [[
      `${SECRET}\r`,
      { data: "first", delayMs: 5 },
      { data: "second", delayMs: 25 },
    ]],
  });
  const started = Date.now();
  await assert.rejects(run(f), /粘贴的内容有多行，未写入/);
  assert.ok(Date.now() - started >= 55, "不能在最后一块输入后不足约 300ms 就恢复终端");
  assert.equal(f.calls.length, 0);
  assertTerminalRestored(f);
});

test("wao key set：确认提示也等最后一块输入静默后才报多行", async () => {
  const f = fixture({
    pasteWindowMs: 40,
    reads: [valueState("old-value")],
    inputGroups: [[
      "yes\r",
      { data: "first", delayMs: 5 },
      { data: "second", delayMs: 25 },
    ]],
  });
  const started = Date.now();
  await assert.rejects(run(f), /粘贴的内容有多行，未写入/);
  assert.ok(Date.now() - started >= 55);
  assert.equal(f.calls.length, 0);
  assertTerminalRestored(f);
});

test("wao key set：User 读失败时拒绝，避免误覆盖", async () => {
  const f = fixture({ reads: [{ status: "failed" }] });
  await assert.rejects(run(f), /读不到现有值，为免误覆盖，未写入/);
  assert.equal(f.calls.length, 0);
  assert.equal(f.stdout.text, "");
});

test("wao key set：仅进程环境有值时说明临时值不受影响", async () => {
  const f = fixture({ processEnv: { [NAME]: "process-only-value" } });
  await run(f);
  assert.ok(f.stdout.text.startsWith("当前终端另有同名临时值，不会改它\n"));
  assert.equal(f.calls.length, 1);
  assertNoSecret(f.stdout.text);
});

test("wao key set：覆盖确认隐藏整行读取，其他回答和直接回车不覆盖", async () => {
  for (const answer of ["n\r", "\r", "no\r", "yolo\r", " \r"]) {
    const f = fixture({ inputGroups: [[answer]], reads: [valueState("old-value")] });
    await run(f);
    assert.equal(f.calls.length, 0);
    assert.equal(f.stdout.text, `${NAME} 已有值，覆盖吗？(y/N) \n未覆盖 ${NAME}。\n`);
    assertTerminalRestored(f);
  }
});

test("wao key set：y/yes 整行回车才覆盖，确认后紧接着粘贴 key 共用缓冲且不回显", async () => {
  for (const answer of ["y\r", "Y\r", "yes\r", "YeS\r", " yes \t\r"]) {
    const f = fixture({
      inputGroups: [[answer], [`${SECRET}\r`]],
      reads: [valueState("old-value"), valueState(SECRET)],
    });
    await run(f);
    assert.equal(f.calls.length, 1, `确认输入 ${JSON.stringify(answer)}`);
    assert.equal(f.calls[0].stdin, SECRET);
    assert.equal(f.stdin.rawModeHistory.filter((enabled) => enabled).length, 1, "两个提示共用一次输入会话");
    assert.ok(f.stdout.text.startsWith(`${NAME} 已有值，覆盖吗？(y/N) \n输入 ${NAME}`));
    assertNoSecret(f.stdout.text);
  }
});

test("wao key set：确认行里的多行粘贴中止且不写入", async () => {
  const f = fixture({
    inputGroups: [["yes\rno\r"]],
    reads: [valueState("old-value")],
  });
  await assert.rejects(run(f), /粘贴的内容有多行，未写入/);
  assert.equal(f.calls.length, 0);
  assertTerminalRestored(f);
});

test("wao key set：值只走 stdin，写后内存核对一致才报成功", async () => {
  const f = fixture();
  await run(f);
  assert.equal(f.calls.length, 1);
  const [call] = f.calls;
  assert.equal(call.command, "powershell.exe");
  assert.deepEqual(call.argv.slice(0, 3), ["-NoProfile", "-NonInteractive", "-EncodedCommand"]);
  assert.equal(call.argv.length, 4);
  assert.equal(call.options.env.WAO_KEY_NAME, NAME);
  assert.deepEqual(call.options.stdio, ["pipe", "ignore", "ignore"]);
  assert.equal(call.stdin, SECRET);
  assertNoSecret(JSON.stringify(call.argv));
  const script = Buffer.from(call.argv[3], "base64").toString("utf16le");
  assertNoSecret(script);
  assert.match(script, /\[Console\]::In\.ReadToEnd\(\)/);
  assert.match(script, /\[Environment\]::SetEnvironmentVariable\(\$name, \$value, 'User'\)/);
  assert.equal(
    f.stdout.text,
    `输入 ${NAME} 的值（不回显，回车结束）：\n`
      + `已写入并核对一致 ${NAME}（Windows 用户级环境变量）\n`
      + "已打开的终端要重开才看得到；WAO 派发不用重开\n"
      + `注册表里没有车道声明 ${NAME}（若用在别处可忽略；请检查拼写）\n`,
  );
  assertNoSecret(f.stdout.text);
});

test("wao key set：注册表四种用法任一命中就不提示拼写检查", async () => {
  const cases = [
    { name: NAME, agent: { backend: "deepseek-acp", credentialEnv: NAME } },
    { name: NAME, agent: { backend: "kimi-web", tokenEnv: NAME.toLowerCase() } },
    { name: NAME, agent: { backend: "codex", env: { [NAME]: "from-registry" } } },
    { name: "CLAUDE_CODE_OAUTH_TOKEN", agent: { backend: "claude-code" } },
  ];
  for (const item of cases) {
    const value = item.name === NAME ? SECRET : "oauth-token-test-secret";
    const f = fixture({
      inputGroups: [[`${value}\r`]],
      reads: [ABSENT, valueState(value)],
      registryEntries: [["lane", item.agent]],
    });
    f.args = ["set", item.name];
    await run(f);
    assert.doesNotMatch(f.stdout.text, /注册表里没有车道声明/);
  }
});

test("wao key set：注册表读不到时不猜使用情况", async () => {
  const f = fixture({ registryError: true });
  await run(f);
  assert.doesNotMatch(f.stdout.text, /注册表里没有车道声明/);
});

test("wao key set：写后不一致时报失败，输出和异常栈不含任何一边", async () => {
  const f = fixture({ reads: [ABSENT, valueState("different-test-secret")] });
  const error = await failureOf(run(f));
  assert.match(error.message, new RegExp(`写入 ${NAME} 后核对不一致`));
  assertNoSecret(f.stdout.text + error.message + error.stack);
  assert.ok(!`${f.stdout.text}${error.message}${error.stack}`.includes("different-test-secret"));
});

test("wao key set：PowerShell 失败或超时但回读一致时如实报成功", async () => {
  for (const options of [{ closeCode: 1 }, { killed: true, closeCode: null }, { spawnError: true }]) {
    const f = fixture(options);
    await run(f);
    assert.match(f.stdout.text, new RegExp(`已写入 ${NAME}（PowerShell 回报失败，但核对一致）`));
    assertNoSecret(f.stdout.text);
  }
});

test("wao key set：PowerShell 失败且回读不一致才报写入失败", async () => {
  for (const options of [{ closeCode: 1 }, { spawnError: true }]) {
    const f = fixture({ ...options, reads: [ABSENT, ABSENT] });
    const error = await failureOf(run(f));
    assert.match(error.message, new RegExp(`写入 ${NAME} 失败：`));
    if (options.closeCode) assert.match(error.message, /PowerShell 退出码 1/);
    else assert.match(error.message, /无法启动 PowerShell/);
    assertNoSecret(f.stdout.text + error.message + error.stack);
  }
});

test("wao key set：写后回读本身失败单列无法确认，不冒充不一致", async () => {
  for (const options of [{ closeCode: 0 }, { closeCode: 1 }]) {
    const f = fixture({ ...options, reads: [ABSENT, { status: "failed" }] });
    const error = await failureOf(run(f));
    assert.equal(error.message, "已尝试写入，但读不回来，无法确认；请重跑 wao doctor 核对");
    assert.doesNotMatch(error.message, /不一致|写入 .* 失败/);
    assertNoSecret(f.stdout.text + error.message + error.stack);
  }
});

test("wao key set：非 Windows 拒绝", async () => {
  const f = fixture({ platform: "linux" });
  await assert.rejects(run(f), (error) => {
    assert.equal(error.message, `只支持 Windows。请${shellEnvHint(NAME)}。`);
    assert.match(error.message, /shell 的启动文件里设置环境变量 WAO_TEST_KEY_SET_SENTINEL，重开终端并重启宿主后再跑 wao doctor/);
    return true;
  });
  assert.equal(f.calls.length, 0);
});

test("wao key set：Ctrl+C、Ctrl+Break 和 close 都恢复终端且不写入", async () => {
  for (const kind of ["ctrl-c", "ctrl-break", "close"]) {
    const f = fixture({ inputGroups: [] });
    const pending = run(f);
    await waitFor(() => f.stdout.text.includes("输入"));
    if (kind === "ctrl-c") f.stdin.emit("data", "\u0003");
    else if (kind === "ctrl-break") f.processEvents.emit("SIGBREAK");
    else f.stdin.emit("close");
    const error = await failureOf(pending);
    if (kind === "close") assert.match(error.message, /无法读取终端输入/);
    else assert.match(error.message, /已中止，未写入/);
    assert.equal(f.calls.length, 0);
    assertTerminalRestored(f);
  }
});

test("wao key set：进程退出路径恢复 raw mode", async () => {
  const f = fixture({ inputGroups: [] });
  const pending = run(f);
  await waitFor(() => f.stdout.text.includes("输入"));
  f.processEvents.emit("exit");
  assert.equal(f.stdin.rawMode, false);
  f.stdin.emit("close");
  await failureOf(pending);
  assertTerminalRestored(f);
});

test("wao key set：raw mode 缺失或报错时不读取秘密", async () => {
  for (const rawMode of ["missing", "throw"]) {
    const f = fixture({ rawMode });
    await assert.rejects(run(f), /无法关闭终端回显，未写入/);
    assert.equal(f.calls.length, 0);
  }
});

test("wao key set：写入阶段 Ctrl+C 等子进程结束后仍回读核对", async () => {
  const f = fixture({ deferClose: true });
  let settled = false;
  const pending = run(f).then(() => { settled = true; });
  await waitFor(() => f.calls[0]?.stdin === SECRET);
  f.processEvents.emit("SIGINT");
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(settled, false);
  f.children[0].emit("close", 0, null);
  await pending;
  assert.match(f.stdout.text, /已写入并核对一致/);
  assert.equal(f.processEvents.listenerCount("SIGINT"), 0);
});

test("wao key set：用法错误用 linesError 保留多行", async () => {
  const f = fixture();
  f.args = ["set"];
  const error = await failureOf(run(f));
  assert.deepEqual(error.lines, KEY_USAGE_TEXT.split("\n"));
  assert.equal(renderErrorText(error), KEY_USAGE_TEXT);
  assert.equal(f.calls.length, 0);
});

test("wao key set --help：说明可见 ASCII、交互输入和命令行安全性质", async () => {
  const f = fixture({ platform: "linux", isTTY: false });
  f.args = ["set", "--help"];
  await run(f);
  assert.equal(f.stdout.text, `${KEY_USAGE_TEXT}\n`);
  assert.match(f.stdout.text, /可见 ASCII/);
  assert.match(f.stdout.text, /输入不回显/);
  assert.match(f.stdout.text, /值不进命令行或子进程参数/);
  assert.equal(f.calls.length, 0);
});

test("readWindowsUserEnvState：区分有值、确认缺席和读取失败，值只经返回值内存传递", {
  skip: process.platform !== "win32" && "读的是 Windows 用户级环境变量（别的系统一律返回 unsupported）",
}, async () => {
  const exec = (stdout, error = null) => (_command, _argv, _options, callback) => callback(error, stdout);
  assert.deepEqual(await readWindowsUserEnvState(NAME, exec("abc\r\n")), valueState("abc"));
  assert.deepEqual(await readWindowsUserEnvState(NAME, exec("\r\n")), ABSENT);
  assert.deepEqual(await readWindowsUserEnvState(NAME, exec("", new Error("failed"))), { status: "failed" });
});


test("wao key set：回车后到写入前收到 Ctrl+C 一律中止，已判多行则报多行", async () => {
  const interrupted = fixture({
    pasteWindowMs: 50,
    inputGroups: [[`${SECRET}\r`, { data: "\u0003", delayMs: 3 }]],
  });
  await assert.rejects(run(interrupted), /已中止，未写入/);
  assert.equal(interrupted.calls.length, 0);
  assertTerminalRestored(interrupted);

  const multiline = fixture({
    pasteWindowMs: 50,
    inputGroups: [[
      `${SECRET}\r`,
      { data: "second-line", delayMs: 2 },
      { data: "\u0003", delayMs: 3 },
    ]],
  });
  await assert.rejects(run(multiline), /粘贴的内容有多行，未写入/);
  assert.equal(multiline.calls.length, 0);
  assertTerminalRestored(multiline);
});
