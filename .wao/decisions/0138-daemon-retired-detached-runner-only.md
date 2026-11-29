# 0138 daemon 退役：后台运行只由脱离 runner 驱动

- 日期：2026-11-29
- 状态：accepted
- 修订：2026-11-29（第 162b 批）："已知局限"里 settle 与续跑的并发窗口（TD-377）由决定 0139 处理。
- 修订：2026-11-29（v0.13.0 SSOT 核查）：决定 0060 并发写者列表里的"daemon 追加"同样随之消失。第 7 条"读侧本就不校验取值"不全对：看板的理由投影曾按写侧闭集过滤，第 162b 批加了读侧旧值清单 `LEGACY_STATE_CHANGE_REASONS`。
- 来源：
  - 台账 TD-368。第 137 批方案会审 kimi 主张退役、sol 主张保留；Owner 2026-11-28 定 v0.12.0 保留、发版后单开一批退役（"同意按以上计划修复之后发版"）。
  - 第 162a 批方案会审：kimi（consult_20261129050540821lcbp3c）判 FIX_FIRST，四条必改都收进了任务书；其中 settle 与续跑的并发窗口（TD-377）拆到第 162b 批。
- 关系：
  - 取代 0012：daemon 与命名管道 `\\.\pipe\wao-daemon` 一起退役。
  - 修订 0096、0119、0124：`runs settle` 与验证者缺席证明不再有 daemon 门，`daemon_owned` 退出两个拒绝闭集。
  - 0013、0031 的版本守卫、0093 的 keep-awake、0095 的收口提示里列举的 daemon 入口随之消失，其余不变。

## 背景

- daemon（`daemon start/run/supervise/ping/list/status/stop/health`）是 M7/P3 的常驻控制面。决定 0120 起后台运行由脱离 runner 经 WMI 代理启动，daemon 10 月以来本机零调用。
- 它独有的只剩三样：开机接管孤儿的 resume-on-start；supervisor 重启 daemon（空闲退出因自有集合漏传而恒判无运行）；每运行 IPC `stop`（没有 CLI 调用方，`daemon stop` 发的是 `shutdown`）。
- 代价：活 daemon 的命令行不带 `--run-id`、它接管的运行也不写租约，进程扫描看不见它，所以 `runs settle` 与验证者证明各留一道 daemon 门；`run_status` 与 `lead_preflight` 还拿 daemon 读取器当证明开关。

## 决定

1. **退役 daemon**：删 `src/daemon.js`、`src/daemonSupervisor.js`、`src/daemonHealth.js`、`src/commands/daemon.js` 与 CLI `daemon` 子命令；`wao daemon …` 按未知命令报错。只被 daemon 读的 `worktreeDir` 默认值与 `RunManager.list()` 一并删。
2. **resume-on-start 不替代。** runner 不在的运行由 `runs settle` 证明，之后续修还是重派由 Lead 决定（ADR 0018：WAO 只呈现，不替 Lead 决定）；每运行停止用 `wao stop` / MCP `run_stop`。
3. **`runs settle` 去掉门 6 与验证者的 daemon 门**：`daemon_owned` 退出 `SETTLE_REJECTION_REASONS` 与 `VERIFIER_GONE_REFUSALS`，`gates[]` 不再有 `daemon` 一项。门 1–5 与 `--apply` 时的 `expectedLastSeq` 复核不变。
4. **证明开关**：`run_status` 与 `lead_preflight` 见到调用方传了非 null 的 `runnerGoneDeps` 对象就开启 runner 缺席证明分支（运行仍要先过静默与心跳等前置筛选，预检还要工作区已绑定且有候选），读器缺省用 settle 的实现。做状态与预检的生产接线（CLI `status`、MCP `run_status` 与 `lead_preflight`）缺省传空对象，测试钉住默认接线确实传了对象；只取 `agentId` 的读取（MCP `run_continue` 读父运行身份）照旧不传。
5. **组件层停止演练**（`npm run component-check` 的 process-form 道）改走 Lead 实际用的路径：`run --background` → `status` → `wao stop --observed-seq`，与 serve 道同一序列。检查名不变：
   - `stopAcknowledged` 要 CLI 退出成功；回执 `stopped`、`verified` 为真，`processAliveBefore` 为真，`outcome` 是 `killed`，`processAliveAfter` 为假；有 `run.aborted` 无 `run.completed`。目标自己退出（`already_exited`）或 taskkill 出错（`taskkill_error`）都不算停住。
   - 另要 runner 已退出：在总预算内等到 `.owner-<runId>` 删除，且 settle 门 3 的同一扫描判本机没有这条运行的 runner；读不到命令行的 node 进程，只要创建于派发前 5 秒之后或创建时间读不出，就算扫描失败。这一条代替原来的"`daemon.json` 消失"。
   - `stopStateAborted` 另要终态恰一条、没有 `run.timed_out`。
   - 会话缺 `proc_`/`hostPid` 时判红，不设跳过通道。
   - stop 没验证或没等到终态时，演练重读这一个 runId 的状态：仍非终态就再停一次作收尾；已终态而停止未验证的，只在诊断里写明进程可能残留。判定都按第一次的事实。
6. **升级排干**：`install.ps1` 仍拦在跑的旧 daemon，并补认 `src/daemonSupervisor.js`。runs 根下残留的 `daemon.json`、`daemon-health.json`、`daemon-supervisor.json` 不再有 WAO 代码当 daemon 状态读，可以删；canonical runner 的 runs 目录卫生守卫照旧把它们当非套件写入。
7. **转录**：写侧理由码 `daemon_stop`、`ipc_stop` 退出闭集；读侧本就不校验取值，旧转录照读。

## 威胁模型（settle 的改动）

- 防：WAO 自己的进程在结算时仍在驱动这条运行。后台 runner 与 `--resume-run-id` runner 持租约（门 2）、命令行带 runId（门 3）；前台 `resume <runId>` 不持租约，只靠门 3 的进程扫描。
- 不防，列为已知局限：
  - 手工升级时没停旧 daemon，旧进程仍可能 resume-on-start 接管孤儿；靠 `install.ps1` 与升级须知兜。
  - settle 与续跑之间的并发窗口（TD-377）：本决定不改，第 162b 批处理。
  - 重新打包形状的进程扫描看不见验证者（命令行不带 runId），只靠租约；租约写失败被吞掉时可能误判。这是既有缺口，不是本次退役引入。

## 收窄的验证面

原停止演练经 daemon 的 `shutdown` → `abortAll` → `handle.abort()`，deepseek-acp 在这条路上先发 `session/cancel`、`session/close` 再杀进程树。新演练走 `wao stop`，直接杀进程树，真实运行时不再覆盖这段协议调用；单元测试（`test/backends/deepSeekAcp.test.js`、`test/backends/containmentChain.test.js`）仍覆盖。claude-code 与 codex 原来就是杀进程树，强度不变。

## 否决的备选

- **保留 daemon**（第 137 批 sol 的立场）：要继续维护两道 settle 门、证明开关与 daemon 演练；换来的 resume-on-start 是替 Lead 做出口决定。
- **给脱离 runner 补 resume-on-start**：同上。
- **`daemon_owned` 留作永不发出的保留码**：闭集里留一个不会出现的值只会误导读者；旧消费者匹配不到它无害。
- **加一条退役提示命令**：一次性的事，升级须知说一遍就够。
