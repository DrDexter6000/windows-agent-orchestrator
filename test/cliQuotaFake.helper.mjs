// test/cliQuotaFake.helper.mjs
//
// 额度读取（test/backends/cliQuota.test.js）的假 CLI：真 node 子进程，按车道入口
// （binary + prependArgs）起，之后接 usage / haiku 的形状。模式与载荷都经 env：
//   FAKE_QUOTA_MODE    ok（stdin 关闭后输出载荷）| silent（什么都不输出）
//                      | bad_shape（输出非 JSON）| overflow（输出超限的字节）
//   FAKE_QUOTA_PAYLOAD stdout 的载荷
//   FAKE_QUOTA_LOG     观察日志：每次运行先写一行启动元数据（pid、argv、生效的
//                      USERPROFILE/HOME、CLAUDE_CONFIG_DIR、令牌只报有无不报值），
//                      stdin 关闭后再写一行 { stdin: <收到的正文> }。
// 输出完在写出回调里退出（与真 `agy usage` / `claude -p` 同形状：一次性命令答完
// 即退；直接 process.exit 会截断管道里还没刷出的字节）。silent 模式不退出——
// 读取面的总预算到点收口并结束进程。
import { appendFileSync } from "node:fs";

const mode = process.env.FAKE_QUOTA_MODE ?? "ok";
const logPath = process.env.FAKE_QUOTA_LOG ?? "";

const tokenSeen = process.env.CLAUDE_CODE_OAUTH_TOKEN;
const startMeta = {
  pid: process.pid,
  argv: process.argv.slice(2),
  userprofile: process.env.USERPROFILE ?? null,
  home: process.env.HOME ?? null,
  configDir: process.env.CLAUDE_CONFIG_DIR ?? null,
  hasOauthToken: typeof tokenSeen === "string" && tokenSeen.length > 0,
};
if (logPath) appendFileSync(logPath, JSON.stringify(startMeta) + "\n", "utf8");

if (mode === "silent") {
  setTimeout(() => {}, 600_000);
} else {
  let input = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => { input += chunk; });
  process.stdin.on("end", () => {
    if (logPath) appendFileSync(logPath, JSON.stringify({ stdin: input }) + "\n", "utf8");
    const payload = mode === "bad_shape"
      ? "sorry, not the payload you want\n"
      : mode === "overflow" ? "x".repeat(11 * 1024 * 1024)
        : (process.env.FAKE_QUOTA_PAYLOAD ?? "");
    process.stdout.write(payload, () => process.exit(0));
  });
}
