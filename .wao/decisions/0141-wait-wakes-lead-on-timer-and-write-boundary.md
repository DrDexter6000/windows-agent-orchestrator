# 0141 等待默认每 30 分钟叫醒 Lead，带一份事实摘要；写入越界也叫醒；不数"命令重复"

- 日期：2026-11-30
- 状态：accepted
- 来源：
  - 台账 TD-139（`run_status` 看不到活动摘要）与 TD-395（运行中 Lead 看不到苗头）。第 163 批一个 deepseek worker 在同一测试上绕了 45 分钟，后台等待只在收口时退出，没人叫醒 Lead。
  - Owner 11-29：叫醒默认开启、不设开关；11-30：看了回放结果后选"默认 30 分钟定时叫醒"。
  - 方案会审：kimi，consult_20261130124933374szebm4。交付会审：sol + opus，consult_20261130145525242mc7xub；sol 续接复核三轮（consult_20261130153426615xwpvni、consult_20261130163718067tbn9cc、consult_20261130171254964zxmj9w），最后一轮 PASS_WITH_NOTES。
- 关系：用法在 `docs/usage/supervise.md`；输出闭集在 `docs/02-architecture.md`。收口、缺席证明与冲突的出口（决定 0095、0096）不变，只多一个退出码 6。

## 决定

1. **一份共用摘要**（`src/application/runAttention.js`，纯函数）：同一份可信快照上的时长、静默时长、计数、最近 3 条有内容的活动（命令带退出结果、写文件、worker 消息）、写过的文件与信号，≤2048 字节。文字先脱敏、再折叠绝对路径、再截短。`run_status`（MCP 与 `wao status` JSON）的 `activitySummary` 与等待的提前返回都用它。
2. **`runs wait --until-settled` 提前返回，退出码 6**，三种原因：
   - `check_in_due`：默认每 30 分钟，`--check-in-minutes 10–240` 改间隔；到点先按同一份快照判收口与冲突，有真实结局就按普通聚合出码；
   - `read_only_write_observed`：只读运行写了文件；
   - `outside_declared_paths`：写到 `allowedPaths` 以外，git 忽略的不算（只读 `git check-ignore -z`，5 秒超时，问不到就不叫醒）。
3. **确认**：每条信号有确定性的 `attentionId`，Lead 重挂时 `--ack` 带上，同一件事不再叫醒；MCP `run_await_result` 同样提前返回（无定时），用 `acknowledgedAttentionIds` 确认。
4. 收口、`verifier_gone`、`runner_gone`、`runner_unproven`、冲突、不可信都优先于提醒；本轮发起过缺席证明就不判提醒。多目标聚合 `4 > 5 > 3 > 6 > 0`。
5. `consult wait` 不接入。WAO 只报事实，是否纠偏由 Lead 定。

## 否决的做法

- **数"同一命令反复失败 / 反复出现"**（最初方案的两条原因）。用 11-16 到 11-30 的 916 次真实运行回放：一次也没触发，包括目标事故——那次每轮命令文字都不同（插调试代码 + 跑同一测试 + 换关键词筛输出），每条跑 6 分钟。改按"同一文件在命令里被引用"计数，正常运行里有 166 次会误叫，绕圈那次只有 8 次引用。计数分不出打转与正常调试。
- **整页活动记录定时推送**：摘要已经够判断要不要下钻，整页白耗上下文。
- **要 Lead 显式打开**：Owner 定默认开启。

## 实测

- 范围外写入回放：未过滤时 63 次，58 次是 worker 放在 git 忽略目录里的临时脚本；过滤后 5 次，都是真越界（carloha 项目的 `src/`）。只读写入 1 次。
- 第 163 批绕圈那次运行回放到第 30 分钟：摘要最近 3 条都是围着 `isValidConsultClonePath` 的命令，一眼能看出在原地打转。
- 本批开发期间 Lead 自己用分支代码挂等待，17:09（拉各斯）定时叫醒如期出现，并据此改进了"最近 3 条"只取有内容的活动。

## 已知局限

- 两个同时挂着的等待进程各自都可能叫一次；去重只保证带 `--ack` 的后续调用。
- 定时到点时判出冲突，退出码正确（4），顶层 `reason` 仍写 `check_in_due`；重挂命令的 `--run-dir` 含 `$` 时会被 PowerShell 展开（TD-400）。
- 定时叫醒的成本：两周内跑满 30 分钟的运行有 187 次；实际叫醒次数取决于 Lead 挂等待的运行。
