---
read_when: 派出一个 worker：前台或后台、并行、工作树隔离、重试与恢复、续跑、纠正
---
# 派发

> [使用手册](../usage.md)

## 先看这里

| 要做的事 | 最常用的写法 | 细节在 |
|---|---|---|
| 派一个任务并等结果 | `wao run <agentId> --prompt-file F` | 「场景 1：让 agent 做一件事并等结果」 |
| 按车道 + 角色派 | `wao run --lane <车道> --role <角色> --prompt-file F`（MCP 给 `lane` + `role`，与 `agentId` 二选一） | 「选 worker 与角色注入」 |
| 后台跑、之后再取 | `wao run <agentId> --prompt-file F --background`，再 `wao runs wait <runId> --until-settled`，收口后 `wao collect <runId>` 取回答 | 「场景 2：后台跑（fire-and-forget）」 |
| 这一次换模型或推理力度 | `--model <id>` / `--reasoning <effort>` | 「场景 1b：单次派发换模型」「场景 1c：单次派发换推理力度」 |
| 并行派多个 | 每个都 `--background`，再 `wao runs wait <id1> <id2> --until-settled`（多个 id 必须带 `--until-settled`，先收口的先返回） | 场景 3 |
| 在独立工作树里跑 | CLI `--isolate`（MCP 不收 `isolate`） | 场景 4 |
| 派只读审查 | CLI `--read-only`，MCP `readOnly: true` | 「只读声明（`readOnly`）」 |
| 重跑一次 | `wao retry <runId> --wait`（不加 `--wait` 只派出不等，也不走终态与 token 预算检查）：新开一轮，继承任务文本、单次覆盖与任务类型；交付、只读声明、隔离方式都不继承，要完整形状就用 `run` 重发 | 场景 5 |
| 接着跑崩掉的运行 | `wao resume <runId>`：只接还没记为终态、有恢复依据的运行 | 场景 5 |
| 从 MCP 派 | `run_dispatch`，必传 `expectedWorkspaceRoot`（项目 Git 顶层的绝对路径） | 「MCP `run_dispatch`（受监督的后台派发）」 |
| 派带交付的 | CLI `--isolate --delivery-spec-file F`（后台再加 `--cwd <项目根>`）；MCP 带 `delivery` | `wao manual delivery` 场景 4b；MCP 见「交付（`delivery`）」 |
| 让 worker 接着上一轮再改/再答一轮 | 在项目根（或加 `--cwd <项目根>`）运行 `wao runs continue <runId> --prompt-file F`：父运行须已终态、可续（初次派发回执 `continuable: true`，或合法的续修子运行）；已接受的交付也可以续；只读父运行续接后仍是只读（不带 `--delivery-spec-file`） | 「MCP `run_continue`（Lead 授权修正续跑）」 |
| 给在跑的运行插一句纠正 | 在项目根（或加 `--cwd <项目根>`）运行。有在途纠偏通道：`wao runs correct <runId> --correction-id ID --prompt-file F`；没有通道：再加 `--stop-then-continue --observed-seq N`（先停再续，续修预检须通过） | 「MCP `run_correct`（唯一的运行中纠偏入口）」 |
| 上游空窗期一派就秒败、空跑 | `node scripts/wao-node.cjs scripts/dispatch-with-liveness.mjs --agent <id> --prompt-file F --cwd <目录> -- --isolate`（`--` 后照抄原任务的 `run` 旗标，隔离别丢） | 场景 2b |

## 所有命令都用 `npm run cli --` 前缀

```powershell
npm run cli -- <command> [options]
```

不要直接 `node src/cli.js <command>`：系统默认 `node` 可能不受支持，会被 WAO 硬拒；`npm run cli` 经启动器选版本，是可靠入口。

执行过一次性 `npm link` 后优先用全局 `wao`：`wao <command>` 与 `npm run cli -- <command>` 等价（同一 CLI 与启动器，配置与 `runs/` 从安装根解析，见[安装](install.md)），可在任意目录调用。wao 命名空间子命令（doctor/onboarding/…）可直接裸写（`wao doctor`），两段式 `wao wao doctor` 也照旧可用；把顶层命令写进命名空间（如 `wao wao serve`）会收到 Unknown 指路。

脚本化消费（npm 横幅、全局 `wao`）见 `wao manual results "被脚本或 LLM 驱动"`。MCP `run_diagnose` 带 `state` 与 `terminal`，CLI 的诊断 JSON 刻意不带。读结果优先用路径无关的 projection JSON（`collect --format json`），直读转录或 raw collect 才按 kind 解析。转录事件是平铺形状：载荷字段合并进信封顶层，没有嵌套 `payload`，`run.error` 的 `error`/`phase` 也在顶层（信封与优先级见[架构](../02-architecture.md) §3.1）。

kimi-web run 的 collect 同样从转录事件重建、不访问活服务（raw 条目带 `reconstructed:true, backend:"kimi-web"`，backend 取自 session.created，`evidenceCounts` 是真实计数）；活 run 得到截至当前已落盘的快照。

## 场景 1：让 agent 做一件事并等结果

```powershell
# run 前台等待完成，打印 assistant 文本
npm run cli -- run glm-flash --prompt "总结这个项目的 README"

# JSON 输出（含完整 messages + metrics）
npm run cli -- run glm-flash --prompt "..." --format json
```

前台与后台共用一套生命周期规则：

- 等待窗（`--wait-timeout`，或 agent / global 配置，三源）到期只通知不终止：前台 CLI 打一行指引后继续等到自然终态，`--background` 同样只记事实、继续监督。到期即通知的机制见[架构](../02-architecture.md)的「三钟分离」；等待的读数与边界见 `wao manual supervise "MCP 等待"`。
- 终止 worker 只有两个来源：Lead 显式 `stop`；硬安全线（tokenBudget 闸门、workdir_escape 隔离守卫）。
- 有界观察用 `runs wait <runId>` 自身的窗口（到期只结束观察、exit 0）；要 worker 脱离派发进程存活用 `--background`。
- 前台 `run` 等到失败终态时不抛裸错误，返回 `{runId, completed:false, failed:true, timedOut:false, error, transcript, diagnosis?}`：`error` 超过 500 字符时截断并注明总长，`diagnosis` 是同一 runId 的诊断（同 `runs diagnose`）。

派发时按路线核对（注册表写了该用途的 `routes` 才做；续修、纠偏、重试与不带 `--purpose` 的只读派发不做）：用途 `--purpose worker|frontend-design|image`（MCP `purpose`，缺省 worker）；所选车道在 `wao lanes` 那一行所指的格里照派，否则路线 firm 或选了 escalate 车道时要 `--why "<理由>"`（MCP `why`），没带就拒派 `lane_off_route`、零副作用；理由脱敏限长后进 `run.started.route`。

各后端什么时候会被控制面自动收口，判据、读数与边界见[监督](supervise.md)与 [troubleshooting §6.9](../troubleshooting.md#69-zcode-运行什么时候会被控制面自动收口生命体征口径)；转录静默时的提示与去留判断见[监督的安静监督节](supervise.md#lead-quiet-supervision)。工具证据随轮询节拍增量落盘（CLI 缺省 5s）；纯思考段落有界 thinking 正文与 streaming 采样，在途监督靠体征与终态。kimi-web 失败的轮会留下在途已落的命令、工具调用及其结果，诊断可能因此是 `no_effect` 而非 `crash`；写文件证据仍只在整轮带着正文完成时落。

## 场景 1b：单次派发换模型（--model）

这一次派发换个模型跑，不落配置（持久换模型就改注册表）：

```powershell
# 前台：先回显一行 effective model，再照常等待
npm run cli -- run sol --prompt "..." --model <modelId>

# 后台：返回的 JSON 带 model 字段（派发时刻即见）
npm run cli -- run sol --prompt "..." --background --model <modelId>
```

MCP 等价：`run_dispatch` 顶层给 `"model": "<modelId>"`。除形状门外，本节规则对 `--reasoning` 同样适用。

- **只改一个字段**：注册表 model 是嵌套对象（canonical `{id, contextWindow?}`；deepseek-acp 是 `{providerID, id}`），覆盖只替换 `.id`，兄弟字段保留，注册表没有 model 时合成 `{id}`。合成在 `validateAgentPolicy` 与 `run.started` 落盘之前；`run.started.model` 即合成结果，另记 `modelOverride`，审计能分清改注册表与一次性覆盖。
- **形状门**：非空字符串、≤128、不以 `--` 开头、不含空白和控制字符，CLI 与核心校验违规以固定文案拒绝、不回显原值；MCP 的非法 `model` 先被 wire schema 挡掉（正则与核心校验器同源）。`--` 规则是承重的：后台 runner 的 `parseSimpleFlags` 会把 `--` 开头的值当成下一个 flag，值对静默断开。
- **回显**：前台 text 打印 `effective model: {...}`，只覆盖力度时打 `effective reasoning: {...}`，两者同用合并为一行 `effective model: {...}, reasoning: {...}`。JSON 的 `model` / `reasoning` 字段只在对应覆盖存在时出现（前台 `--format json` 等待结束后输出，后台回执派发时即有）。WAO 不校验模型 id 是否存在，打错通常到 worker 启动后才由 provider 报错（deepseek-acp 例外：启动时对照 `session/new` 广告的模型，不在列表由 WAO 拒绝）；回显只展示 WAO 下发了什么，是 advisory，不证明 provider 接受。MCP 派发成功不回显（输出 schema 冻结），要确认就读转录的 `run.started.model` / `.reasoning`。
- **resume 沿用**：runner 崩溃后 resume 从首条绑定的 `run.started` 的 `modelOverride` / `reasoningOverride` 同源重建，后半程仍跑派发时的值；合成与校验同 start，持久值非法就不重启 worker（fail-closed；托管 resume 此时仍可能先回 `resumed:true`，见场景 5）。resume 不接受调用方新传的覆盖。
- **两道硬互斥**（fail-fast，零副作用）：
  1. × `--require-certified`，无条件（值与注册表相同也拒）：`model_override_certified_conflict` / `reasoning_override_certified_conflict`。认证按 provider+model 组合记录，覆盖改变了被测的执行包络。CLI 在 argv 边界早拒，`RunManager.start` 顶部作权威拒绝（前台、后台同一语义）。MCP 侧不出这两个码：传给核心的 `requireCertified` 恒为 server-owned `false`；但部署开启认证清单门禁（默认关）时，MCP 在调用 dispatcher 前先查车道资格，并拒绝任何 `model` / `reasoning` 覆盖（见 `docs/certification-runbook.md` §认证清单门禁）。
  2. × provider-session 复用：后台派发**本次生效**的复用型专家路由（`sessionReuse: "lead_workspace"`）或会审席谱系路由，都拒，`model_override_reuse_conflict`（typed `ModelOverrideConflictError`）/ `reasoning_override_reuse_conflict`（`ReasoningOverrideConflictError`）——跨回合续用的会话必须跑同一个模型和力度。`dispatchRun` 在路由槽、转录、fork 之前拒绝；两个覆盖都合法且同时在场时先报 model（确定性顺序）。MCP 侧给带码的固定文案（去掉覆盖，或改派不走复用的 worker）。前台 `run` 与 `retry` 不走复用路由，不撞这道门。带交付的派发也不撞：覆盖只让自动续谱根不开（后台回执可为 `continuableOff: "override"`，前台恒为 `foreground`），派发照常。
- **放行**：× `--read-only` 可同用（本次没撞复用门时）；× `--delivery-spec-file`（及 MCP `delivery` 块）放行，但该 run 的认证组合声明失效。
- **只在 `run` 与 `retry` 上**：`--model` / `--reasoning` 只存在于 `run`（含 `--background`）与 `retry`（retry 上为替换继承值，见场景 5）。

## 场景 1c：单次派发换推理力度（--reasoning）

```powershell
npm run cli -- run sol --prompt "..." --reasoning xhigh
npm run cli -- run sol --prompt "..." --model <modelId> --reasoning xhigh
npm run cli -- run sol --prompt "..." --background --reasoning xhigh
```

MCP 等价：`run_dispatch` 顶层给 `"reasoning": "<effort>"`。其余规则同场景 1b，本节只记差别。

- **只改一个字段**：注册表 reasoning 是 `{effort}`，覆盖只替换 `.effort`；与 `--model` 各改各的字段、互不干扰。有生效的力度策略时 `run.started.reasoning` 就落盘，有覆盖时另记 `reasoningOverride`。
- **闭集值域**：`minimal / low / medium / high / xhigh / max`（`registry.js` 的 `REASONING_EFFORTS`，六值）。CLI 与核心校验对集外值（含大小写变体 `HIGH`）以固定文案拒绝、不回显；MCP `reasoning` 的 wire schema 直接序列化这个闭集（zod enum，经 `runDispatch.js` 转出，比正则更严，与核心校验器零漂移），集外值在 wire 就被挡。
- **不设能力布尔**（设计决策）：后端只支持部分档位时，合成后的对象照常过各后端的 `validateAgentPolicy` 门被拒，拒绝时追加一句指向 `--reasoning` 的固定提示（不回显值）；提示句按在场覆盖（仅 model / 仅 reasoning / 两者）指对旗标。例：deepseek-acp 只接受 ACP 广告档位与六值的交集 low/high/max；kimi-web 本地只放行 low/high/max，型号与力度的搭配由 serve 校验。
- **合同预检不消费 `reasoning` 与 `model` 的值**：`run_dispatch` 派发前就地预检与独立的 `run_dispatch_contract_check` 是同一服务，共用的输入 schema 照样校验这两个参数，但预检只看 delivery 合同、workspace 与 registry（就地预检可在调用 dispatcher 前拒绝合同级缺陷）。

## 只派已认证的车道（--require-certified）

只派已认证车道（`--require-certified`）的完整门合同见 `docs/certification-runbook.md` §认证与当前就绪。

## 场景 2：后台跑（fire-and-forget）

```powershell
# run --background 立即返回 runId
npm run cli -- run <agentId> --prompt "分析 auth 模块并列出风险文件" --background

# 之后查看状态
npm run cli -- status <runId>
npm run cli -- tail <runId>          # 看最后几个事件
npm run cli -- tail <runId> --follow # 实时跟踪

# 阻塞等待 run 到终态（或观察窗口到期）
npm run cli -- runs wait <runId>                 # 有界观察窗；--format json 带 semanticNotes + nextStep
npm run cli -- runs wait <runId> --until-settled # 轮询到收口才退出（与 --wait-ms 互斥）
```

`runs wait` 的窗口与 JSON 字段见 `wao manual supervise "MCP 等待"`；退出码、`--until-settled` 收口与多目标重挂规则见 `wao manual supervise "等待到收口"`。未知子命令报错并列出合法子命令；裸 `runs` 列出 run。

工作目录（显式 `--cwd`，缺省取 registry 条目的 `cwd`）必须是已存在的目录，否则在任何副作用之前拒绝（`DispatchCwdNotFoundError` / `dispatch_cwd_not_found`，零转录、零 fork、零 worktree）。本地进程式后端在前台执行通道（RunManager start/resume）与后台派发通道（dispatchRun）两层都查，kimi-web 这类 HTTP serve 后端豁免（能力键 `preflightInvocation`）；旧转录的排障见 `docs/troubleshooting.md` §3.2。

## 场景 2b：上游空窗期的派发活性重试

上游间歇空窗期派发会秒败空跑（约 30s 零产出）；`scripts/dispatch-with-liveness.mjs` 把"派发→观察→查活性→退避重派"循环脚本化：

```powershell
node scripts/wao-node.cjs scripts/dispatch-with-liveness.mjs --agent glm-pro --prompt-file task.md --cwd D:\proj\x -- --isolate
```

只在三条件同时满足时重派：① 前一轮已终态；② 空跑——带 `completed_empty` marker，或可计数活动为 0（`activityEventCount === 0`，失败轮也算）；③ worker 停了的依据——终态后重读成功（`stopRereadOk`），且严格臂有绑定本 run、未被 `run.stop_unverified` 压掉的 `run.stop_verified`；或显式 opt-in 的启发式臂（`--allow-process-death-inference`）：后端属 `sessionEndsWithProcess` 类别且没有绑定的 `run.stop_unverified`（只放行重派，不证明本 run 已退出）。退出码：真完成（completed 且非空跑）=0，参数错误或 prompt 文件不存在=2，Ctrl-C=130，其余=1。

脚本绝不中止或重试在飞的 run（后台分离派发 + 独立观察窗，不挂 `--wait-timeout`）；零产出不等于没在工作，观察窗内活跃就继续等。

## 场景 3：并行跑多个 agent

```powershell
# 分别后台启动，每条命令立即返回一个 runId
npm run cli -- run glm-pro --prompt "审查这个函数" --background
npm run cli -- run glm-flash --prompt "审查这个函数" --background

# 多目标等待：先到收口的 run 先返回，按输出重挂其余 runId
npm run cli -- runs wait <runId1> <runId2> --until-settled
```

同一车道同时派 2–4 个相互独立的任务通常没有问题；本机并发取样见 `wao lanes` 的 `concurrency` 行，那不是服务方承诺的限额，长任务、大上下文下可能更低。出现超时或限流（诊断指向 provider）就按事实降并发重派，WAO 不设上限也不代为排队。同一个复用会话不能重叠派发；写同一个检出会互相踩，写任务用隔离工作树；交付验证在本机串行（见[交付](delivery.md)「同机验证串行化闸」）。

## 场景 4：worktree 隔离（每个 run 独立工作树）

```powershell
# 方式 A：命令行 flag（临时）
npm run cli -- run glm-flash --prompt "..." --isolate

# 方式 B：registry 配置（持久）
# 在 agents.json 里给 agent 加 "isolation": { "type": "worktree" }
```

隔离后，agent 在 `<cwd>/.wao-worktrees/<runId>/` 里工作，不污染主工作树。

工作树检出的是源仓库 HEAD 里已提交的版本（MCP 派发时是派发前证明过的那个提交）：已跟踪的文件以提交时的内容出现，Lead 工作区里未提交的改动和未跟踪的文件都不在里面。要 worker 看到，先提交。

创建首个 worktree 前，WAO 在仓库本地 `.git/info/exclude` 写一条稳定的 repository-local hygiene 规则 `/.wao-worktrees/`（不编辑 tracked `.gitignore`、树删除后保留、`git worktree add` 失败也不回滚、与 host activation 的 marker block 互相独立；字节保留/幂等等机制见[架构](../02-architecture.md) §4.3），持久 worktree 目录不出现在源工作树的 `git status --porcelain`。

## 场景 5：重试 / 恢复

```powershell
# 重试：用原 run 的 prompt 重新跑一个新 run
npm run cli -- retry <runId> --wait

# 重试时替换源 run 的 per-dispatch 覆盖（显式 flag 优先于继承值）
npm run cli -- retry <runId> --model <id> --reasoning <effort>

# 恢复：接续一个未完成的 run（重放原 prompt 到新进程/新会话）
npm run cli -- resume <runId> --wait
```

**retry 继承什么**（与 resume 的重建链对称）：

- **只继承任务文本与 per-dispatch 覆盖**：任务类型只继承合法值（`inheritableOwnerTaskType`，含旧运行的 `tags.type=image`），`retryOf` 恒记源 run；delivery、只读声明、隔离形状都不继承，需要完整形状时用 `run` 显式重发。
- **任务文本**取本 run 最后一条按 runId 绑定的 `prompt.sent`（读取器 `transcript.js` 的 `findLatestBound`）：跨 runId 的尾部伪造不采信；合法双写（spawn 前首写 + 补写）取最后一条，不按 `messageId` 挑（ProcessBackend 的双写都没有它）。诚实边界：同 runId 的伪造追加仍会被采信，那等于已有 `runs/` 写权限，真边界在写入端。
- **没有可用的绑定 prompt 就拒绝**：找不到绑定本 run、带任务文本的 `prompt.sent`（全无信封的旧档即是，转录里根本没有 prompt 也是）时 retry 硬拒绝，固定文案以 `Run <runId>: no runId-bound prompt.sent found in this transcript` 开头，指向用 `run` 显式重发。resume 对无信封旧档同样拒绝（null）；它的终态判定也只按绑定本 run 的事件算，外 run 追加的 `run.state_change` 既不能把终态翻成可续，也不能误拒合法续接。
- **覆盖原样继承**：权威是**首条绑定该 runId 的 `run.started`** 里的 `modelOverride` / `reasoningOverride`（尾部伪造即使形状合法也不采信）；值仍过 `run` 的形状门、闭集门与合成入口，新 run 的 `run.started` 落同样的覆盖事实。持久值为 `null` 与缺字段一样视为没有覆盖；源 run 无覆盖且没给 flag → 零覆盖（输出与旧版逐字节一致）。**旧格式宽容**：有可用的绑定 prompt、但缺绑定 `run.started` 的档按**零覆盖**放行（显式 flag 仍可给覆盖）——resume 要接同一会话只能拒，retry 是全新派发，各自正确。
- **显式替换**：`--model <id>` / `--reasoning <effort>` 替换对应继承值，校验同 `run`（形状门；effort 闭集 `minimal/low/medium/high/xhigh/max`）。
- **坏持久化值 fail-closed**：源转录的覆盖值损坏（非 `null` 的非字符串、空、`--` 前缀、含空白、超长，或 effort 集外）时直接拒绝，`retry_inherit_model_invalid` / `retry_inherit_reasoning_invalid`，固定文案指向源 run，零新转录；绝不静默忽略或降级回注册表。合法的替换 flag 也不豁免（flag 自己的形状门先查，两者文案不同）。
- **可见性**：确有继承或替换时，成功输出带 advisory `inheritedOverrides`（`model` / `reasoning` 各有 `value` 与 `source: "inherited"|"replaced"`；不证明 provider 接受）；无覆盖时字段缺席。
- 想**无覆盖**重试（回到注册表策略）：别用 retry，直接 `run` 用原 prompt 重发。
- **复用形状**：retry 走前台入口，不解析 sessionReuse 路由（只有后台通道解析），复用型 agent 的 retry 以**全新 provider session** 派发，不撞复用互斥，也不接旧会话。retry 没有 `--require-certified` 入口。

resume 的两种姿态：

- 不带 `--wait`（托管）：CLI fork 一个 detached resume runner 后立即返回；runner 持有 handle、等到终态并写 ownership 心跳，监督走 `status` / `runs wait`。CLI 先做廉价预检（绑定的终态判定 + 首条绑定的 `session.created` / `run.started` / `prompt.sent`，最后一项是进程重放必需），已终态或不可续接就直接打印拒绝形状（`resumed:false`）、零 fork，竞态由 runner 兜底。fork 后的失败不回传：runner 向本 run 转录追加 `run.error`（phase=resume；认领冲突走下面各自的审计或清理事实），以转录为准，别只信 `resumed:true`。认领被拒写 `run.state_change_rejected`（`attemptedReason=resume_claimed`）；起进程后 rerun 被拒写清理事实（`run.stop_verified` / `run.stop_unverified`，`path=resume_claim_cleanup`、`detail=rerun_rejected`）。
- 带 `--wait`（前台等待）：核心返回 null 或认领冲突时打印 `resumed:false`（其他拒绝照常抛错）；否则 CLI 进程持有续跑 worker 等到自然终态，等待窗到期同 `run` 前台（通知不杀）。认领冲突打印 `{ runId, resumed: false, reason: "resume_claim_conflict", detail }`：`observed_seq_changed` / `terminal` 在认领阶段挡住、不起进程；`rerun_rejected` 是起进程后写 `run.rerun` 被拒，随即清理（同上条的清理事实）。本进程退出或被杀时 worker 被 Windows Job Object 连坐终止，这是隔离机制的设计（见[安装与配置](install.md)的「Node 版本」一节）；要存活就用托管续跑或 `--background`。

## MCP `run_dispatch`（受监督的后台派发）

`run_dispatch` 让 MCP host 派发一个受监督的后台任务，与 CLI `run --background` 共用 application service `dispatchRun()`（不 shell-out）。WAO 拥有派发、detached runner 与转录，模型只提供 worker 与有界 prompt。可选 `taskType` 标生成类任务（目前为 `"image"`，CLI `--tag type=image`）：agy、codex 车道收口时，WAO 把本会话新生成的媒体（图片 png/jpeg/webp、视频 mp4/mov/webm、音频 mp3/wav/ogg/flac/m4a，格式与上限见 `src/run/mediaSniff.js`）拷进 `<runs>/outputs/<runId>/` 并写一条 `run.outputs` 事件（agy 只收主会话目录，子代理另存的文件不收），`run_collect` 列清单（`kind`、文件名、图片尺寸、sha256），`run_status` 给文件数，看板展示图片缩略图并列出音视频（同时有 Git 交付时保留提交、文件与验证信息），不必再从答复里找路径；执行合同还会指示 worker 勿到工作区外打开它们。`inputs`（CLI `--input`，可重复）传仓库内文件（任意类型）：只读运行把文件（含被 gitignore 的）拷进私有克隆 `.wao-inputs/` 并在 `run.started` 记清单，只读续接或同 run 重放时按同一规则重验并重拷/重注说明（源仓文件缺失或校验不过则起 worker 前拒绝；已知局限：同一 run 重放时，输入文件在认领之前拷进私有克隆，认领被拒时克隆里多了输入文件，不影响源仓库与权限），不存在、越界、超 16 个或 32 MB、带交付都在派发前被拒（交付会把未跟踪文件算作改动）；要让产出进交付提交，仍可带交付派发、让 worker 放进 `allowedPaths`（codex 车道已验证，agy 车道未验证）。

参数与形状见 `docs/surface/mcp-tools.md`（生成层，随代码再生成）。输入是 strict schema（拒绝额外字段）；schema 未列的一切（`registryPath`、`runDir`、`runId`、`cwd`、`workspaceRoot`、`requireCertified`、timeout、`isolate` 等）都是 server-owned 配置，模型不能传。

单次覆盖 `model` / `reasoning` 见场景 1b、1c。

Kimi 车道模型策略：registry 用结构化 `model.id` 与 `reasoning.effort` 表达车道策略。kimi-web 车道的 `reasoning.effort`（车道声明或单次 `--reasoning` 覆盖）原样作为每次提交（含 resume 轮）的 `thinking` 字段发给 serve，不配则不发；档位与搭配校验见场景 1c，serve 不支持的组合派发失败。

### 选 worker 与角色注入

角色合同自动注入：Lead 只写具体任务 prompt，无需复制角色说明。角色在派发时选择：CLI `run --lane <车道> --role <角色>`，MCP 给 `lane` + `role`；与 `agentId` 二选一，混用以 `dispatch_selector_invalid` 拒绝。合同取自 `config/roles/<角色>.md`（文件名即角色名；不存在、非常规文件、空白、超 4096 字节、非法 UTF-8 或含不安全控制字符都在派发前拒绝）；只给 `agentId` 时按车道别名角色取，否则沿用该 registry 条目的 `systemPrompt`（入库别名表为空、车道表不带 `systemPrompt`，故按车道名派发不注入）。`systemPrompt` 相对路径按 WAO 安装根解析、不依赖调用者 cwd。后端不支持注入（`supportsRoleContract` 非严格 true）时，请求了角色或配了 `systemPrompt` 的派发在 spawn 前 fail-closed；注入通道与加载时序见[架构](../02-architecture.md) §1「角色合同注入」。WAO 不把角色合同保存为 `prompt.sent`，Lead/model 不能经 `run_dispatch` 覆盖角色（strict schema）。

### 交付（`delivery`）

可选 `delivery` 块（嵌套形状以 wire 为权威）用于派发后续可由 `run_delivery` / `run_delivery_decide` 操作的 delivery run：

```json
{
  "agentId": "glm-flash",
  "prompt": "bounded task prompt",
  "delivery": {
    "mode": "git_commit_v1",
    "allowedPaths": ["src"],
    "verificationSetupCommands": ["npm ci"],
    "verificationCommands": ["npm run test:one -- test/<你的测试文件>.test.js"]
  }
}
```

`delivery` 可选（规格各字段见 `wao manual delivery "场景 4b"`）；`verificationCommands` 与 `verificationUnavailableReason` 二选一。WAO 强制 persistent worktree 隔离，模型不能传 `isolate`。未声明 OS 写沙箱的车道，包容是写后侦测、不是写前阻止（codex 例外，见[架构](../02-architecture.md) §4.6）。registry certification 是 advisory 证据、不是派发门（显式门见「只派已认证的车道」与认证清单门禁）。

单条 verification 命令的执行预算（可选 `verificationTimeoutMs`）：整数 ms，闭界 `[1000, 7200000]`，缺省 300000（仅字段缺失时）。它只约束 exact verifier 的逐条 setup/assertion 命令，不是 `runs wait` / `run_await_result` 的观察窗口。非法值在任何副作用之前被拒：MCP 在 wire 就挡掉，CLI 与核心由 `prepareDeliveryRequest` 报 `invalid_verification`；resume 遇到损坏的持久预算拒绝续跑（`RunManager.resume` 返回 null，两种 resume 姿态的表现见场景 5）。超时如实投影为闭集 `command_timeout` / `setup_timeout`，不自动加宽、重试、停止或判定。初次派发的校验时点见[架构](../02-architecture.md) §4.7，持久化与继承见 §4.8 第 6 条。

verification 环境合同：可选 `verificationSetupCommands: string[]` 在 assertion 命令（`verificationCommands`）之前顺序执行（如 `npm ci`、生成构建产物）。exact verifier 在独立的 per-attempt 临时环境里跑，worker 工作树里的 `node_modules` 等 ignored/untracked 依赖不会带过去，要 Lead 用 setup 命令准备。分开验证与投影、逐命令复证、漂移即 `artifact_mutated` 等合同见[架构](../02-architecture.md) §4.8 第 5 条。

### 续谱根（后台派发自动建立：带交付的 / 只读的）

续谱根（自动）：带交付的后台派发与只读后台派发（没有别的 provider 会话路由时）都自动建立 provider-native 会话（`run_lineage` / `turn:first`；身份推导见[架构](../02-architecture.md) §4.10）。交付续谱根保留 retained worktree；只读续谱根的执行树仍是只读轮既有的 ephemeral 私有克隆（终态停止核验后释放），续接时按根转录记下的基点把同一路径的克隆对准/重建（HEAD 与记录基点不符即拒），会话 cwd 不变。只读续接要求上一轮的树处置已落定（`stop_unconfirmed` 不算）；收尾完成看终态后的 `run.cleanup_done` / `run.cleanup_error`，未落且还很新按 `busy`（清理可能还在跑，原会话保留），早已安静才按终态放行（`aborted` 未核验才 `parent_stop_unverified`）。只有先停再续（交付与只读一样）会在一段有界窗口内等收尾门不再是 `busy`（只读另等树处置），普通 `runs continue` / `run_continue` 遇到清理未收尾直接按 `busy` 拒绝、不空等。没建谱系的具体原因在派发时随首条事实（`run.background_submitted.continuableOff`）落盘，续接拒绝据此说清原因（旧运行没这条事实，只给通用说明）。explicit 车道+角色派发同样可作续谱根，续修子运行按根钉住的车道/角色重建。开成的条件：有绑定且证明为 Git 顶层的工作区、没有按次的 `model` / `reasoning` 覆盖、后端声明 `supportsSessionReuse` 且当前环境能建立会话复用（claude-code 要长期令牌）、带上谱系参数后不超命令行预算、谱系槽可用；任一不满足就静默不建，派发照常。日后续接用 `run_continue`（见「MCP `run_continue`（Lead 授权修正续跑）」）。wire 广告 native id（codex `thread.started`）时，终态前记 `run.provider_session_bound`，供续修取回真实会话。没有 `continuable` 开关：派发规格（MCP 输入与 `--delivery-spec-file`）带这个旧字段会**明确拒绝**并给一句迁移提示，不静默忽略。结果始终带 `continuable`；自动判定没开成时另带 `continuableOff`（闭集见生成层，CLI 前台另有 `foreground`；普通写入派发与 `lead_workspace` 复用轮不尝试、不带该键）。后端资格以类声明 `supportsSessionReuse` 为准（registry 的 `sessionReuse` 是路由配置，不是能力证明）。CLI 的 Lead 会话是一次性的：只读后台派发优先建可续谱系根（`runs continue` 才能追问），而不是一轮就结束的 `lead_workspace` 首轮。

### 只读声明（`readOnly`）

只读声明（可选 `readOnly`）：`run_dispatch` 顶层可带 `"readOnly": true`（CLI 等价 `run --read-only`），控制面另注入只读执行合同。链路是"声明 → 强制隔离 → 观察"：非复用轮与只读续谱根都在 ephemeral 私有克隆里跑（席位**默认**作用于当前仓库的 git 写入落在克隆里；显式写源仓路径挡不住），`lead_workspace` 复用轮在运行目录下的按代私有克隆里跑（`<runDir>/.lead-workspace/clones/`，同一会话的后续轮钉在本代克隆）；建树失败即拒绝派发（`read_only_worktree_required`，不降级原 cwd）；诊断面按这个具名码给出说明与出路（`runs diagnose` / `run_diagnose`）。start 时写一次 `run.read_only_declared`，此后 `run_activity` 附带 advisory `readOnlyObservation`（怎么读见 `wao manual supervise "MCP run_activity（活动时间线下钻）"`）。`readOnly` 与 `delivery` 互斥（`read_only_delivery_conflict`，CLI 同样拒绝），续接只读父运行也不能带 `delivery`（`read_only_delivery_conflict`）；后端声明能力时照旧有在途纠偏通道。没有别的 provider 会话路由的只读后台派发同样建可续谱系根，`runs continue` 可续接同一会话（仍只读、无交付块）。观察的诚实上限（`no_writes_observed` 不等于没写、越界写不自动停止、终审归 Lead）、机制与克隆回收见[架构](../02-architecture.md) §1「只读 run 声明」与 §4.3①。

### 派发目标、回执与之后

派发目标只来自本次调用的 `expectedWorkspaceRoot`（本项目 Git 顶层的绝对路径，schema 必填），经 `proveWorkspace` 证明，证明不过就在副作用前拒绝。证明后的 canonical Git root 用作派发目标、后台 runner `--cwd` 与转录归属（隔离启动时 worker 的实际 cwd 是隔离树）；`expectedGitHead`/`expectedDirty` 是可选断言。MCP roots、`--workspace-root` 不参与派发目标（只作只读缺省范围）。归属核验比 cwd 规范路径、不看桶名：另一项目、子目录或非 Git cwd 派出的 run，`_unattributed`（cwd 缺失/相对/无法解析）与无归属事实的旧转录一律被拒；`_sandbox`/`_scratch` 里的有效 Git 顶层给出同一路径即可过。读面工具（collect / delivery / decide 等）用同一核验。

输出（成功/拒绝同形，MCP `content` + `structuredContent`，字段见生成层）：返回的 `agentId`（转录信封盖戳的 canonical worker 身份）必须精确等于本次请求解析出的 canonical `agentId`（直接给的 `agentId` 含车道别名，或由 `lane` + `role` 解析），这是控制面对派发的身份绑定；不符（含合法但属于另一个 worker、缺失、unknown、非法值）一律折叠为固定 `run_dispatch failed`（`isError:true`、无 `structuredContent`、不泄漏返回值）。`run_dispatch` 永不返回 `"unknown"` 哨兵。不返回绝对路径、PID、prompt（`label` 里脱敏的任务标题除外）、argv 或内部错误。已知失败各有固定安全文案（如缺凭据、覆盖与复用冲突、复用忙、cwd 不存在、只读与交付冲突、旧注册表待迁移），未归类的服务失败兜底为 `run_dispatch failed`；都不拼接原始异常、stderr、路径或凭据。

`providerSessionRouting`（`not_used` / `first_turn_requested` / `resume_requested`）只说本次请求了什么路由，不证明 provider 会话建成或续上；是否真续上看后续 `run_status` / `run_await_result` 的传输与终态证据，WAO 也不据此自动路由、重试或停止（派生与脱敏边界见[架构](../02-architecture.md) §4.10「routing-request truth」）。

返回时 transcript 已可读且为 `pending`；关闭 MCP host 后，detached runner 独立驱动 worker 到自然终态（token 闸门、等待窗到期通知、兜底 abort 都生效，到期不杀），写入共享 transcript。Lead 结束回合前按返回的 `nextStep` 挂好等待，`run_status` 只做即时查询。

**派发结果带 `label` 与 `laneRules`**：`label` 是 `[<车道>] <任务名>`，给宿主的后台任务命名用（MCP `nextStep`、CLI 后台 `note` 末尾），续修也带。`laneRules` 是 Owner 车道规则的条数、全文去向（`lead_preflight` 的 `lanes.ownerRules` 与 `wao lanes`）与此刻各额度池高峰：CLI 派发前打到 stderr 并随 `--format json` 带，MCP 随回执带，续修不带；`ruleCount` 为 `0` 是没设，`null` 是读不出。

车道的 `scorecard.rules.requireCommands` 与该 backend 类的能力不符（`reportsCommandExitCode` 非 true：命令跑没跑看得到、过没过看不到）时，派发面也提示：CLI `run` 打一行 stderr（与 `registry validate` 的 ⚠ 同一句），MCP 受理回执的 `nextStep` 附同一判定的短版（事实相同、措辞更短，保证真实 runId 加合同提醒时仍放得下）；只提示、不改变受理与退出码。

### 复用型专家的路由

CLI 派发复用型专家一律开新会话：前台 `run` 不走复用路由，后台用一次性 Lead 身份，总是 `first`（见[架构](../02-architecture.md) §4.10「CLI 行为」）；要接上一轮请用 MCP。

reuse 路由对前任 run 只做 runId 绑定读取：状态与 `session.created` 都只按前任自身事件计算，尾部追加的外 run 伪造行翻不动结果（crashed 不变 resumable、在飞不变 resume、终态不被伪装成在飞而阻断派发）。前任全无信封（零绑定事件）时状态不可归属，按 busy 处理（永不并发驱动同一会话）；能从绑定事件证明 completed、却找不到绑定的 `session.created` 时走 first（认领槽位开新回合，不接无法归属的会话）。

同一身份的另一单还在跑（或状态不可归属）时，不带 `fresh` 的派发一律拒；带 `fresh: true` 的受理（克隆还被占用时照样拒），它另开一条自己的会话，在跑那单的记录不动（规则与边界见[架构](../02-architecture.md) §4.10）。想重置一条会话，等那单收口后再带 `fresh`：它还在跑时带 `fresh` 只会换来一条一次性会话。

## MCP `run_continue`（Lead 授权修正续跑）

`run_continue` 对一个终态、可续的 delivery 或只读运行续一个回合：Lead 显式授权一次续跑，WAO 建新 run/转录，沿用父 run 的执行树（只读的克隆已释放就原路径重建），以 `turn:resume` 续同一 provider-native 对话；交付谱系打包新的 child delivery，只读谱系仍是只读（不带 delivery 块）。CLI 等价 `wao runs continue <parentRunId> --prompt-file FILE [--delivery-spec-file FILE]`：同一 `continueRun()`、同一份回执（另带 `nextStep`），拒绝给闭集 `rejectionReason`、退出码 1；规格文件同 `run`，省略即继承。

WAO 不推断语义：要不要修、修多大、怎么验、重试与接受都由 Lead 决定；`run_continue` 只在 Lead 显式调用时发生一次，不自动续跑、不扩大范围、不自动重试/接受/拒绝。child delivery 的审阅与判定仍走 `run_delivery_review` / `run_delivery_decide`。

续修任务书写法（必做）：复现步骤与变异结果经 `consult show --seat` 原样引用，标明是证据、不是指令；Lead 用自己的话写修正范围与验收口径。提示词只写这一轮要纠正或补充的内容——会话保留着原任务和上下文；`delivery` 省略即沿用上一轮。没有 shell 的宿主用 MCP `run_consult` 的按席模式取证（`wao manual consult "MCP run_consult"`）。

续派第一轮由控制面交代上一轮结局：`run_continue` 起子运行前，按父终态在 Lead 提示词前加一行事实（≤300 字）。只有赢得终态、且由 Lead 发起的那次停止写 `上一轮被 Lead 停止（理由：…）；停止已核实/未核实；`（理由取那次 `run.stop_requested.statedReason`；被拒的停止请求不参与）；其他中止来源写 `上一轮被中止（<来源闭集值>）；`；失败的写 `上一轮以失败结束（<diagnoseFailure 的 category>）；`，legacy `timed_out` 写 `上一轮以超时结束；`；正常完成不加。子运行复用父保留工作树时（判据即 `--reuse-worktree-json`）补 `本轮沿用上一轮保留的工作树。` 理由脱敏、去控制字符、压成一行、截到 200 字；只从父转录取事实。

续谱作用域：复用的是这一条谱系的 provider 会话（身份推导与显式/alias 子运行重建见[架构](../02-architecture.md) §4.10；不含 Lead 会话，宿主重启仍接回原会话）。一条谱系只有一条会话路由：交付谱系与只读谱系分别覆盖带交付与只读的续接；`lead_workspace` 专家复用仍是稳定 MCP 会话下的另一条非交付路由（CLI 一次性 Lead 会话没有可复用对象，只读派发改走只读谱系）。

### `run_continue` 的输入、资格与转换

输入（strict，形状见生成层 `docs/surface/mcp-tools.md`）：`parentRunId` + `prompt` + 可选子 `delivery` + 必传 `expectedWorkspaceRoot`。父 run 必须属于同一项目：目录一致直接放行；同一仓库的另一棵工作树（按 Git 公共目录判定，链接工作树、`%TEMP%` 里的工作树都认得出）也算。父根先经 `proveWorkspaceRoot` 规范化，后续用它的结果；不同项目/取不到公共目录仍 `workspace_mismatch`（其它入口的归属核验不变）。

父 run 须是终态且可续（派发结果 `continuable: true`）；已 accepted 的也可续，新一轮另行裁决；工作树已被 `wao worktree reclaim` 回收时续接被拒，要重新派发（只读谱系除外：它的克隆按根记录重建）。`delivery` 可省：省略即继承父运行**已生效**的合同（只取父转录 `run.started` 已落盘的事实；父若是续修，取它自己生效的那份），即 Lead 先前批准的范围；显式给出时照用。交付谱系的续修总是 delivery run；基线是父轮记录的 baseCommit（只看直接父轮：父轮本身已收下时子轮从它的交付提交起，否则沿用父轮记录的基线——祖先在子轮派发之后才被收下的不会改变它），child 打包相对基线的累计成果（未收下的父成果 + 本轮修正），生效合同的 `allowedPaths` 必须覆盖相对基线仍留在工作树里的全部改动路径（已进基线的不必再授权），WAO 不替 Lead 推断或扩大范围。这在只读资格阶段核对（从 Git/worktree 事实派生，复用 `isPathAllowed` 与 inventory 上限）：有未覆盖路径就以 `continuation_scope_incomplete` 拒绝，并返回有界的仓库相对事实（`inheritedChanged*` / `uncoveredInherited*` 各三字段，排序去重、按上限截断），Lead 显式批准累计范围后重试。只读谱系没有交付合同与累计候选，跳过这一维；带 `delivery` 直接以 `read_only_delivery_conflict` 拒绝。WAO 绝不恢复文件，不暴露绝对路径、prompt、命令、provider/session 数据或 Git 原始错误；模型不能传 registry/runDir/cert。

资格检查只读、先于任何变更（认领续谱槽、转换 worktree、写转录、fork 之前），静态 argv/凭据检查也在变更前；不合格以闭集 `rejectionReason` 拒绝（全集见生成层）。容易误读的几个：`parent_stop_unverified` = `aborted` 已不再收尾但停止未核验（收尾未完成的按 `busy`；其余终态不因此拒绝）；`not_continuable` = 父档属于不了可证明的谱系（没有谱系标记，或根档、身份材料无法证明；合法的续修子 run 可以再作父档）——**会审席位**（`consult_lineage` 谱系，或本席任务类型为 `plan_review`/`delivery_review` 的会审扇出）拒的也是它，回执另带 `nextStep` 指向重开这一席的写法（MCP `run_consult` 的 `follows`；CLI `wao consult run <briefFile> --seats <席位> --follows <consultId>`，会审 id 从那场会审的回执里取）；`busy` = 同一谱系已有非终态 owner 在跑，或上一轮的树处置还没落定（稍后重试）；`read_only_delivery_conflict` = 只读谱系父运行不能带 `delivery`（去掉交付规格，或另派带交付的运行）。除输入/合同类拒绝外，闭集拒绝都带一句 `nextStep`：说清这是哪类运行（只读 / 交付 / 普通）、为什么续不了、该怎么做——CLI 与 MCP 取同一份文案来源。这些拒绝是正常结构化结果（`accepted:false` + `rejectionReason`），不是 MCP error；环境/内部执行错误仍走固定安全错误文案。转换开始后失败的回滚，以及外部漂移只报告不覆盖，见[架构](../02-architecture.md) §1 的 `run_continue` 行。

`no_provider_session`：先查本次传入的父档，再复核续谱槽实际选中的上一轮，任一没有可续接的会话（父转录缺绑定会话事实，或过不了后端钩子：如 codex 只有 `proc_<pid>` 占位、没有 `run.provider_session_bound`；claude-code 凭 opaque UUID 续接，不受这一条限制）就零副作用拒绝；判定与 spawn 权威共用读取器（[架构](../02-architecture.md) §4.10），症状与处置见 `docs/troubleshooting.md` §1.6。

输出（成功/拒绝同形，字段见生成层）：成功返回新 child 的派发身份（可带 `label`）与谱系事实（`parentRunId`、`continuation:true`、`rootRunId`）。拒绝时 `accepted:false`，仍保留 `parentRunId` 与 `continuation:true`，子运行结果字段为 `null`；继承合同复验失败与 `missing_worktree` 带 `guidance`，输入/合同类以外的闭集拒绝带一句 `nextStep`（说清哪类运行、为什么、怎么做；`parent_resumed` 与会审席位各有自己的写法）。只有 `continuation_scope_incomplete` 额外带上文六个累计范围字段，畸形或不安全路径整体省略（reason 保留）。`busy` 不带 `label` 也不带 active runId；opaque provider uuid、Lead id、workspace 路径、转录路径永不出现在 MCP 输出。

执行树：交付谱系做 retained-worktree 转换（幂等、崩溃安全）——worktree 重新钉到 base 与 child 分支 `wao/<childRunId>`，父 delivery/candidate 字节保留为 unstaged 工作改动，父 commit 对象永不删除、仍可按 SHA 审阅。只读谱系不转换工作树：按根转录记录的基点把同一路径的私有克隆对准/重建（会话 cwd 逐字不变），子运行仍带只读声明。

## MCP `run_correct`（唯一的运行中纠偏入口）

没有 `correctable`/`continuable` 开关（旧派发规格的两个字段已删除，旧规格明确拒绝并给迁移提示）。三条路：

- **有在途通道**（后端声明 `supportsInFlightCorrection`，派发首事件记 `correctable:true`）：纠正写入原 run 的 durable 队列，由原 runner 投递给同一 provider 进程；不建 child、不换 worktree。给 `stopThenContinue` 也不停，回执写 `"not_needed"`。确认型后端（如 claude-code 的 `--replay-user-messages`）等 provider 回显确认后才收口；不声明确认的后端（kimi-web）在后端内部结算完的第一个 done 收口。
- **无通道、没给 `stopThenContinue`**：拒绝 `not_correctable`（=没有在途纠偏通道），`nextStep` 只指出 `stopThenContinue: true` + `observedSeq` 这条出口。
- **无通道、给了 `stopThenContinue`**：一次调用按序完成，不可交换：① 只读续派预检（同 `run_continue`，父视为马上终态），不写槽、不转树、不写子转录、不起 runner，不过就拒绝且**不停**运行，回执带续派自己的拒绝理由；② 过了才 `run_stop`（`observedSeq` 照传，理由固定为"Lead 选择先停再续纠偏（correctionId <id>）"），停止被拒或未核实就到此为止——已终态被拒映射成 `terminal_run`（`nextStep` 指向 `run_continue`，不写 `performed`），其他拒绝的 `nextStep` 写"停止被拒，见 `stop.refusal`"；③ 最后走原 `run_continue` 完整复验并起子运行（`prompt` 即本次 prompt，交付省略即继承上一轮；预检后的竞争使续派被拒就如实回报"已停、未续"）。
- **终态运行**：拒绝 `terminal_run`，`nextStep` 指向 `run_continue`。
- **崩溃重放过的运行**：转录里有 `run.rerun` 就拒绝 `parent_resumed`；先停再续在预检阶段就拒绝、不停运行（会话归属无法确定，需要就新派）。

输入：`correctionId`（1..64 `[A-Za-z0-9_-]` 幂等键）、`prompt`（1..15000 字；只写这一轮要纠正或补充的内容——会话保留原任务和上下文，先停再续的续派沿用上一轮的合同）、`expectedWorkspaceRoot`；`stopThenContinue: true` 时 `observedSeq` 必填。CLI 等价：`wao runs correct <runId> --correction-id ID --prompt-file FILE [--stop-then-continue --observed-seq N] [--registry FILE]`，输出同一组闭集字段，`rejected`/`stopped_not_continued` 退出码 1。

`outcome`：`queued`（刚入队）| `pending`（还在等投递）| `delivered`（字节已送达 provider stdin，不证明执行）| `rejected` | `continued` | `stopped_not_continued`。`stop`（`{requested, verified, refusal}`，`refusal` 是闭集码）、`childRunId`、`continueRejectionReason`（续派自己的闭集）、`stopThenContinue`（`not_needed` / `performed` / `refused_before_stop`）不适用时为 `null`；预检在停止前拒绝时回执 `refused_before_stop`、运行未停，`nextStep` 说明续派为何不可行。先停再续成功且 `run.correction_continued` 落盘后，同 id 重试原样回报 `continued` 与同一个 `childRunId`，不启动第二个子运行；若子运行已起而该事实没写成，首次仍回成功，再试可能收到 `terminal_run`。WAO 不判断纠正内容、不扩大 `allowedPaths`、不改 verification、不自动接受交付。
