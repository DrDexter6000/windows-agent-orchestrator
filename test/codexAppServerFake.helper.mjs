// test/codexAppServerFake.helper.mjs
//
// 第 220 批（TD-408 第一刀）：codex app-server 的测试替身（假 app-server）。
// test/backends/codexQuota.test.js 与 test/commands/lanesQuotaProcess.test.js 经
// 车道条目的 binary/prependArgs 把它当成 codex 可执行文件拉起——真实子进程、
// 真 node 可执行文件，但绝不启动真实 codex、绝不联网。它在 stdio 上按 JSON-RPC
// 行协议应答 initialize 与 account/rateLimits/read。
//
// 行为由环境变量选择（经车道条目的 env 传入——子进程环境由 buildChildEnv 构建）：
//   FAKE_APP_SERVER_MODE       ok（缺省）| silent | rpc_error | bad_shape | nonjson
//                              | garbage | die | noise | stderr_flood
//   FAKE_APP_SERVER_LOG        请求日志文件：启动先写一行 "#start {元数据}"，之后
//                              每收到一行 stdin 原样追加一行
//   FAKE_APP_SERVER_RESETS_AT  逗号分隔的 Unix 秒，覆盖两个窗口的 resetsAt
//
// ok 应答里故意带上 accountId 与 rateLimitUpsell 两个哨兵：读取面不得把它们带出来。
// 应答按请求的 method 匹配、沿用请求的 id——不假设调用方用哪两个 id。
import { appendFileSync, writeSync } from "node:fs";
import { createInterface } from "node:readline";

const mode = process.env.FAKE_APP_SERVER_MODE ?? "ok";
const logPath = process.env.FAKE_APP_SERVER_LOG ?? "";

function log(text) {
  if (!logPath) return;
  try {
    appendFileSync(logPath, `${text}\n`, "utf8");
  } catch {
    // 日志写不进不影响应答。
  }
}

log(`#start ${JSON.stringify({
  pid: process.pid,
  argv: process.argv.slice(2),
  mode,
  cwd: process.cwd(),
  codexHome: process.env.CODEX_HOME ?? null,
  uninherited: process.env.WAO_QUOTA_TEST_UNINHERITED ?? null,
})}`);

if (mode === "garbage") {
  // 根本不讲协议：只吐一行非 JSON 就退出。
  process.stdout.write("not a JSON-RPC server at all\n");
  process.exit(0);
}

if (mode === "stderr_flood") {
  // 同步往 stderr 灌满输出：读取面若把 stderr 接成管道却不消费，这里的 writeSync
  // 会在管道缓冲写满后阻塞，握手永远完不成、读取只能等超时；stdio 为 "ignore"
  //（或读取面持续消费）时写到 NUL，照常应答。
  const chunk = `stderr-flood ${"x".repeat(8192)}\n`;
  for (let i = 0; i < 40; i += 1) writeSync(2, chunk);
}

const send = (frame) => process.stdout.write(`${JSON.stringify(frame)}\n`);

const resetOverrides = (process.env.FAKE_APP_SERVER_RESETS_AT ?? "")
  .split(",").filter(Boolean).map(Number);
const nowSec = Math.floor(Date.now() / 1000);
const resetsAt = [resetOverrides[0] ?? nowSec + 3600, resetOverrides[1] ?? nowSec + 600];

const okRateLimits = {
  accountId: "acct-FAKE_ACCOUNT_SENTINEL",
  ordinaryUsageAllowed: true,
  rateLimitResetCredits: { availableCount: 2, credits: null },
  rateLimitUpsell: {
    header: "FAKE_UPSELL_SENTINEL",
    cta: { label: "Upgrade", url: "https://example.invalid/upsell" },
  },
  // 单桶旧视图刻意置空：读取面有 rateLimitsByLimitId 时不该读它。
  rateLimits: null,
  rateLimitsByLimitId: {
    codex: {
      limitId: "codex",
      limitName: "Codex",
      primary: { usedPercent: 37, windowDurationMins: 300, resetsAt: resetsAt[0] },
      secondary: { usedPercent: 81, windowDurationMins: 10080, resetsAt: resetsAt[1] },
      planType: "pro",
      credits: null,
    },
    review: {
      limitId: "review",
      limitName: "Code Review",
      primary: { usedPercent: 0, windowDurationMins: null, resetsAt: null },
      secondary: null,
    },
  },
};

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
lines.on("line", (line) => {
  log(line);
  if (!line.trim()) return;
  let frame;
  try {
    frame = JSON.parse(line);
  } catch {
    return;
  }
  if (frame.method === "initialize") {
    if (mode === "die") process.exit(3);
    send({
      id: frame.id,
      result: {
        userAgent: "fake-app-server/0.0.0 (test double)",
        platformFamily: "windows",
        platformOs: "windows",
        codexHome: process.env.CODEX_HOME ?? null,
      },
    });
    if (mode === "nonjson") process.stdout.write("this line is not JSON\n");
    if (mode === "noise") {
      // 四类无关帧：非 JSON 行、通知、服务端反向请求、无人发起过的 id 的应答——
      // 读取面一律忽略，也不应答反向请求。
      process.stdout.write("warning: pretend banner\n");
      send({ method: "account/rateLimits/updated", params: { accountId: "acct-FAKE_ACCOUNT_SENTINEL" } });
      send({ id: 7777, method: "item/tool/requestUserInput", params: { questions: [] } });
      send({ id: 9999, result: { unexpected: true } });
    }
    return;
  }
  if (frame.method === "account/rateLimits/read") {
    if (mode === "silent") return; // 不应答；stdin 还开着，进程保持存活
    if (mode === "rpc_error") {
      send({
        id: frame.id,
        error: { code: -32000, message: "FAKE_RAW_ERROR_TEXT: not logged in (must not be echoed)" },
      });
      return;
    }
    if (mode === "bad_shape") {
      send({ id: frame.id, result: { rateLimits: "not-an-object", ordinaryUsageAllowed: "yes" } });
      return;
    }
    send({ id: frame.id, result: okRateLimits });
  }
});
process.stdin.on("end", () => process.exit(0));
