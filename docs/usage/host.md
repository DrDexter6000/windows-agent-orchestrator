---
read_when: 把 MCP 服务注册进表内宿主（宿主表见该页），绑定项目；向 WAO 报缺陷（反馈收件箱）
---
# 接入宿主与绑定项目

> [使用手册](../usage.md)

## 先看这里

下表写的是开发机上的全局 `wao`（`npm link` 后才有）。第三方安装默认没有它：在 WAO 安装根下改用 `npm run cli -- <同样的参数>`（自动选受支持的 Node）；或用安装根下的 `scripts\wao-cli.cmd`，它先用 `WAO_NODE`，没设就按文件是否存在选 `%LOCALAPPDATA%\Programs\nodejs-v22`，再选 `nodejs-v24`（不查 PATH，选中的版本被拒也不再换另一个；只靠 PATH 装 Node 的用 `npm run cli`），PowerShell 里写 `& "<路径>\wao-cli.cmd" …`，cmd.exe 里直接写 `"<路径>\wao-cli.cmd" …`。

| 要做的事 | 最常用的写法 | 细节在 |
|---|---|---|
| 把 WAO 注册进一个宿主 | `wao onboarding --host <id>` 给出该宿主的一站式步骤；表内非 codex 宿主用 `wao mcp bind --host <host>` 打印精确的注册命令或片段（WAO 不写它们的配置），表外宿主只得到未经验证的通用 stdio 片段；片段里 WAO 的文件与目录参数是绝对路径 | 「各宿主怎么注册」 |
| 给 codex 做用户级注册 | `codex mcp add wao -- <argv>`（带本机绝对路径的完整命令见 `wao onboarding --host codex` 的输出） | 「各宿主怎么注册」 |
| 让 codex 在某个项目里默认绑定 | `wao mcp bind --host codex --cwd <项目 Git 根>`（写该项目的 `.codex/config.toml`；省略 `--cwd` 会先取环境变量 `WAO_TARGET_CWD`、再取当前目录，可能绑错项目，比如 WAO 安装仓本身）。项目要被 Codex 信任，Codex 才会加载这份配置；撤销用 `wao mcp unbind --host codex --cwd <项目 Git 根>` | 「Codex 项目级 bind（autoBind）」 |
| 查 WAO 在宿主里注册上了没有 | `wao mcp status`（不带 `--host` 看全部表内宿主；查单个加 `--host`，查 codex 项目配置加 `--cwd <项目 Git 根>`）。`configured` 只对应 codex 项目级绑定，其他宿主还有 `registered_other_target`、`unknown` 等状态；`registered: true` 也可能指向另一份 WAO 检出 | 「三类宿主与 `mcp status`」「`configured` 不等于 `active`」 |
| 注册了但会话里看不到 wao 工具 | 重启或重载宿主，在新会话里确认能看到并调用 `lead_preflight`；`wao mcp status --host <host>` 只能复核注册，不证明会话已加载 | 「MCP stdio 接口」 |
| 不绑定，直接用 | 每次调用带 `expectedWorkspaceRoot`（项目 Git 顶层的绝对路径；带了只认它）。哪些工具必传以生成层 `docs/surface/mcp-tools.md` 各工具 input 表的 required 列为准（派发、续修、纠偏、停止、取回答、交付决定与重打包、重验证都必传；`run_consult` 创建模式也必传）；可省略的一般走 MCP roots，再到启动配置，但 `run_status` / `run_diagnose` 省略时按 runId 直读 | 「项目级 Workspace Activation（`mcp bind`，可选）」 |
| 会话开头看一眼环境与 worker | MCP `lead_preflight`（带 `expectedWorkspaceRoot` 看该项目） | 「MCP `lead_preflight`（advisory 启动检查）」 |
| 报 WAO 的缺陷或别扭之处 | `wao feedback submit --file <md>`（第三方安装按表前说明替换入口） | 「反馈收件箱」 |

## MCP stdio 接口

WAO 是 MCP-first 控制面：一个 MCP host（如 Claude Desktop、Codex、OpenCode、其它 agent runtime）可通过 stdio 把 WAO 当作 MCP server 调用，CLI 是 fallback。每个工具直接调用共享 application service，不 shell-out CLI。工具计数、参数与形状不在本页维护，见生成层 docs/surface/mcp-tools.md。

常用 Lead 闭环：`lead_preflight`（带 `expectedWorkspaceRoot` 看该项目；workers 即 worker 清单）→ `run_dispatch` → `run_await_result`（等终态，可重复调用）→ `run_delivery`（交付事实，可带 `waitMs` 等收口）→ `run_delivery_review`（审查）→ `run_delivery_decide`（验收）。原子观察工具（`run_status` / `run_collect` / `run_activity` / `run_diagnose`）、`run_stop` / `lead_preflight` `recentRuns` 恢复入口、Lead 授权的 `run_continue` / `run_correct`，各工具的完整语义按任务分页：[派发](dispatch.md)、[监督](supervise.md)、[取结果与查历史](results.md)、[交付与验收](delivery.md)、[会审](consult.md)。

`run_await_result` 是 advisory 只读便捷工具：一次调用等待终态（waitMs 区间与默认值见[监督](supervise.md)「MCP 等待」；`waitMs:0` 为 point-in-time 读取）后返回安全 compact 结果与 run/liveness 观测，非终态时用缺省 waitMs 再调。`waitMs` 约束工具主动 sleep/poll 的总等待预算，不是给每个内部阶段各分配一份；本地 transcript 文件读取与同步 snapshot 投影不能在 JavaScript 执行中途抢占，极端存储停顿可能让实际墙钟略超预算——工具不把这种环境延迟谎报成 worker 失败。观察窗口、终止事实、读失败与 transport 恢复的完整语义见[监督](supervise.md)；终态附带的有界 `outcome` 捆绑（terminalState / diagnosis / delivery 安全事实，不含 commit id、changed paths、diff、command 文本或绝对路径）见生成层，其中 `outcome.delivery.isolationFailureCode` 的语义见[交付与验收](delivery.md)。

built-in playbook catalog 不在工具面：它是按需读取的 MCP resources（`wao://playbooks`），见[取结果与查历史](results.md)。

**Host 注册说明**：

- `npm run mcp` 只用于安装根目录手工 smoke（见 `AGENT_ONBOARDING.md` §4e）。正式 host 注册必须用**绝对路径**指向 Node shim 与 stdio entrypoint，并为 registry 和 runDir 指定绝对路径——MCP host 的启动 cwd 不保证是 WAO repo。精确片段由 `mcp bind --host <host>` 生成（见下文），本页不再手抄第二份 stdio JSON：片段即权威，宿主配置语法由 host 自己负责。
- 注册后若当前会话未发现工具，重启或重载 host。
- Provider credential 必须由 host 通过其安全 env inheritance/allowlist 提供。不把 credential value 写入 repo、worker prompt 或 MCP args。WAO 不接管 host-global auth。

### OpenCode 项目级配置（host-local）

OpenCode（`opencode-ai` npm 包，不是已废弃的 `opencode`）作为 MCP Lead host 时，**项目级配置写在目标项目根目录的 `opencode.json`（或 `opencode.jsonc`），不写在 WAO repo**。本地 MCP schema 与 `mcpServers` 那类通用 JSON 不同：`command` 是**单个字符串数组**（可执行文件 + 全部参数都在数组内）。

在**目标项目**根目录创建 `opencode.json`（路径用绝对占位符，替换为你的实际安装路径；不要写本机真实 credential 或用户目录）：

```json
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "wao": {
      "type": "local",
      "enabled": true,
      "command": [
        "node",
        "D:/absolute/path/to/wao/scripts/wao-node.cjs",
        "D:/absolute/path/to/wao/src/mcp/stdio.js",
        "--registry",
        "D:/absolute/path/to/wao/config/agents.json",
        "--run-dir",
        "D:/absolute/path/to/wao/runs",
        "--workspace-root",
        "D:/absolute/path/to/target-project"
      ]
    }
  }
}
```

要点：

- `command` 必须是数组（`["node", "<wao-node.cjs 绝对路径>", "<stdio.js 绝对路径>", ...]`）。写成单个字符串会被拒绝。第一项是 `node`，第二项是启动器 `scripts/wao-node.cjs`（系统默认 node 不在支持区间时仍能选到受支持的版本），第三项起是 stdio entrypoint 与 server-owned 参数。
- `enabled` 是官方 schema 的 optional 项；显式写 `"enabled": true` 消除配置继承歧义（省略不必然禁用，实际行为取决于 OpenCode 版本与继承链）。
- `--workspace-root` 指向**目标项目**根（不是 WAO repo），是**只读工具的缺省范围**来源之一；会动工作区的调用只认各自调用里的 `expectedWorkspaceRoot`（写类工具的 schema 已把该字段标为必填）。
- 这是 host-local 配置，含绝对路径时**默认不建议 commit**；Owner 可把它放进 `.git/info/exclude`（本地忽略，不污染 `.gitignore`）。
- **验证**：在**目标项目**根执行 `opencode --pure mcp list`，期待看到 `wao connected`。`--pure` 会禁用 OpenCode 插件（如 oh-my-openagent），用于排除插件干扰；它**不**保证禁用全局 MCP 配置，也不自动移除全局 MCP。
- **重启边界**：修改配置后，**必须启动新的 OpenCode 进程**。`opencode --pure mcp list` 显示 `wao connected` 不等于已运行的旧进程工具已热加载——旧进程仍看不到 WAO tools。
- **不要无交互使用 `opencode mcp add` 配 local stdio**：该子命令对 local stdio 是交互式入口，不是稳定脚本路径。直接维护上面的项目级 JSON。

## 冻结工具面（always-registered tools）

WAO 的 MCP 工具全部始终注册，不按宿主名分支、也不是权限层——冻结规则见 `docs/02-architecture.md`「冻结工具面」；各宿主的接入通路与能力在 `src/hostAdapters/hostDescriptors.js` 的冻结描述符表里，表外宿主用 host-neutral 片段接入。

渐进式披露（观察类工具的输出统一携带 `availableDrilldowns`）详见[取结果与查历史](results.md)。

`run_dispatch` 在派发前**就地**跑同一份合同预检（与保留的 `run_dispatch_contract_check` 工具是同一函数）：会让派发被拒的合同问题照旧在任何副作用之前按既有固定文案拒绝（权威仍是 `run_dispatch`）；只是提醒、不拦截的 advisory 码随受理回执的 `contractAdvisories` 给出（闭集码 + 固定说明，零提醒不带该键；`nextStep` 届时提醒先看它）。预检只看 delivery/profile 的机械合同，不预评 `expectedGitHead`/`expectedDirty`、续谱/后端会话资格或 worker 凭据；预检自身意外失败按 advisory 缺席处理，绝不把可派发的调用折成失败。

`run_dispatch_contract_check` 是保留的 advisory 只读预检（它独有的"只预检不派发"在 MCP 面没有等价物——worker 启动前看合同是否有效、按需改请求；省略 `executionProfileId` 时列出 `availableProfiles`（只有 id 与命令计数））。它与 `run_dispatch` 同源输入（这里 `expectedWorkspaceRoot` 可选）、同一 application 校验，返回闭集 workspace/registry/contract 视图与有界 issue 码；`contractValid` 只反映 delivery/profile 机械合同；`sections.contract:"unknown"` 表示预检本身没完成（不是合同错），派发仍由 `run_dispatch` 权威校验；可选 `expectedWorkspaceRoot` 只选本次检查的项目（`workspaceScope` 如实标注）。sections 独立 settle 为 `observed`/`unknown`，零副作用——不是门禁，`run_dispatch` 不依赖它；它**接受**顶层 `readOnly` 但**不评估**。

`run_dispatch` 的可选顶层输入 `executionProfileId`（与 `delivery` 同级）只提供验证命令、与 inline `delivery.verificationCommands`/`verificationSetupCommands`/`verificationUnavailableReason` 互斥；未知/冲突由共享 resolver 拒绝。派发细节见[派发](dispatch.md)。

legacy argv 兼容：旧 profile 参数当作普通未知 flag 忽略，既有 Host 配置无需迁移；`--registry`/`--run-dir`/`--workspace-root` 解析与 fail-closed 语义不变。

## MCP `lead_preflight` workers（worker 清单）

只读操作（CLI 对应 `wao registry list`）。参数与形状见 docs/surface/mcp-tools.md（生成层，随代码再生成）。`registryPath`/`runDir` 是启动配置，调用方不能覆盖。输出为 MCP `content`（text = JSON）+ `structuredContent`（同义对象）；`workers` 列出**全部有效席位（不截断）**，条目与 CLI `registry list --format json` 的数组元素同一形状（`id`/`backend`/`model`/`reasoningEffort`/`certification`/`certificationLastHealthyAt`/`credentialAvailability`/`costTier`，有才带 `use`）；`certificationReasonCode`/`sessionReuse`/`dispatchHold`/`missingCredentialEnvNames`/`cwd`/`providerReadiness` 为默认值时预检省略。worker 上下文不带 `costTier`/`use`。调用前后 runDir 不会有新增 transcript/run 文件。

registry 源可读但某条目无法 normalize/project 时走**部分投影**：有效 worker 照常返回，另附有界安全的 `registryIssues`（闭集码；`REGISTRY_ISSUES_CAP=32` + `registryIssuesTruncated`），不是整表失败；零有效 worker 但有 issues 不等于空 registry。整表源不可读或非法 JSON 是另一类失败：`checkStatus.workers:"unknown"`、`workers:null`（绝不伪造成部分结果）。判定与安全边界见[架构](../02-architecture.md) §2.3；WAO 不据此停派发、换 worker 或标记 healthy。

输入 `detail:"certificationEvidence"` 时多一个可选 `certificationEvidence` 数组（与 CLI `registry list --cert-evidence` 同一服务与判断）：按席位五列的只读证据行，`applicability` 三态与两本台账来源状态是闭集枚举；证据服务失败时**整次调用 fail-closed** 到固定错误文本（请求了详情却静默省略会被读成"查过了、没有"）。advisory-only：组件通过不推出组合绿，`undeterminable` 绝不算绿，绝不派生"总体可用=true"。

认证与就绪字段的语义（`certificationReasonCode`/`certificationLastHealthyAt`/`credentialAvailability`/`providerReadiness`——历史认证与当前凭据、授权、容量的区别）见 `docs/certification-runbook.md` §认证与当前就绪（唯一权威）。

## MCP `lead_preflight`（advisory 启动检查）

`lead_preflight` 让 Lead 一次调用完成 workspace 绑定 + worker credential 可用性 + active-run 查询 + 车道画像 + worker 清单 + 最近运行。`lanes` 是输出第一个键（`ownerRules` 在其最前——Owner 的选车道规则，派发前先读）；每行只带 `id`、`family`、`costTier`、`use`（设了才带）、`peakNow`（声明了高峰时，只含 state/untilLocal）、`ratings`（星级与依据类型）、`ratingsState`/`reviewReasons`/`caveatCount`（非常态才带）、`quotaPool`、`contextWindowTokens`、`imageInput`、`videoInput`；`dispatchHold` 见 workers 名单，注意事项与成本原文、评分出处在 `wao lanes`。**advisory，不是 gate**：每项检查独立结算（一项失败不吞其他），输出是事实供 Lead 判断，绝不自动中止——不产生 permit/token/approval 状态，`run_dispatch` 不依赖它曾成功。`complete` 仅表示机械事实（registry 可读、必需凭据 env 名存在/不存在、active run 可数）是否可读取，不是 authenticated/entitled/live-checked 的证明，也不是"是否应派发"的裁定。认证/授权证明边界见 `docs/certification-runbook.md` §认证与当前就绪。

输入 `expectedWorkspaceRoot` 可选（≤1024 字符的绝对路径）。提供时当场用 `proveWorkspace` 证明（canonical Git 顶层，子目录拒绝）、**只作用于这一次调用**（`workspace.source` 报 `call_target`）、不写任何共享状态——服务实例没有会话级选择可写；证明失败返回固定文案且**不展示任何项目的运行、待办等内容**（不回落到 roots/启动配置展示别的项目）。省略时按 MCP roots（client roots/list）→ 启动配置 `--workspace-root` 解析缺省绑定，两者都不可用即未绑定。`workspace.workspaceRoot` 是绑定根规范化后的绝对路径（Lead/host 已显式提交并经证明，非 credential，故返回；未绑定为 `null`）；`workspace.projectBucket` 是绑定根所属项目的非绝对标签（链接工作树取主工作树的项目；认不出项目时为 null）；其余输出不含绝对路径/credential value/prompt/command/PID/session。不返回 `PASS`/`FAIL`；check-level 状态为 `observed`/`warning`/`unknown`。`manualChecks` 指向 CLI 命令（`wao registry list` / `wao runs list`），允许 Lead 独立复核（与聚合结论不同时，Lead 可依据直接证据继续并记录 friction）。Active run、conditional worker、dirty workspace 的派发边界见 `docs/certification-runbook.md` §认证与当前就绪。

`registryIssues`/`registryIssuesTruncated` 是部分投影的闭集 issue 形状与同一快照（见上节）。`registryIssues` 非空时 `checkStatus.workers` 升为 `"warning"`（`complete:false`）并追加一条计数 warning，但有效 worker 照常返回。registry 整源不可读时 `workers` 为 `null`、`checkStatus.workers:"unknown"`、`registryIssues:[]`（unknown 绝不伪造为"零坏条目"）。

未绑定时 `workspace.unboundReason` 是闭集恢复事实（已绑定时恒为 `null`）：`"server_config_git_proof_failed"`（显式 `--workspace-root` 的 proof 失败）或 `"no_workspace_authority"`（无可用 workspace authority；mcp_root 失败折叠于此）。它只区分"哪个 authority 的证明失败"，绝不返回路径或动态错误。

`activeRuns`/`activeRunCount` 只计**经证明 active** 的 run——transcript 为**已知非终态**，且有 fresh owner heartbeat（`ownerLiveness` SSOT，默认 10s 阈值）。非终态但缺少 fresh heartbeat 的 run（如历史 stale transcript）不算 active，也不据此推断它 failed/dead/stopped（它可能仍在跑或休眠）；它计入 `unresolvedRunCount`（同一次扫描），`> 0` 时追加一条 advisory observation（不在 `activeRuns` 里，不证明失败或停止，用 `recentRuns` 查看）。`activeRunCount=0` 不等于"工作区干净"。active-run 查询不可读时 `activeRuns`/`activeRunCount`/`unresolvedRunCount` 均为 `null`（unknown，绝不伪造为 0）；`activeRuns` 为数组，其截断另由布尔字段 `activeRunsTruncated` 表示。

可选输入 `recentRuns`（对象 `{limit?: 1..100, activeOnly?: boolean}`，缺省 limit 50、activeOnly false；activeOnly 先筛后截断）让输出多一个可选 `recentRuns` 节（另带 `returnedCount`/`truncated`/`unresolvedCount`；范围随本次 `expectedWorkspaceRoot` 或缺省绑定）。不请求该输入（键缺席）就没有这个键、不多扫描；请求了但读不出或未绑定时该节为 `null`（unknown，绝不伪造空清单）——`null` 与键缺席可区分"请求了读不出"和"没请求"。它不进 `checkStatus`、不影响 `complete`；条目与活动投影的完整语义见[取结果与查历史](results.md)。

`observations` 里的 server build 一行说明服务进程跑的是哪版代码：MCP 服务只在启动时加载 WAO 代码，detached runner 加载当下检出，合入后两者可能不同。`server build: started <启动时间> at HEAD <提交>, src/ unchanged since start` 表示启动以来 `src/` 树哈希（`HEAD:src`）没变、前后都干净；HEAD 动过时 `<提交>` 后补 `(HEAD now <当前提交>)`。树哈希或干净状态变了就换成 warning `server src/ differs from server start…`（重启宿主才加载新代码）；只改 `src/` 以外的提交不触发；树哈希读不出时只给启动时间与包版本。这一行不影响 `complete`。

项目桶超过 64 个时，`observations` 多一行 `run buckets: …`（桶数与阈值；按 runId 解析要逐桶查），不影响 `complete`。

`open item:` 行是待 Lead 收口的事实行，候选集为绑定仓库的 `wao/run_*` 分支、本项目未处理的反馈、未收尾的失败（汇总一行，不限时间）与失败会审的重发/逐席关线明细，以及 unresolved 里最新 5 个、runner 经证明已不在的运行（证明见监督页 `runner_gone`）；只告知事实与去向，不动手。

### 等 Lead 收口提醒

另有 60 分钟门槛的「等 Lead 收口」提醒：只列本项目未了结的交付类事项（交付未记裁决、验证长期没结果、交付收口判不清）与满 60 分钟的失败（`since` 读不出的不列），附在 `run_dispatch`（仅受理）/`run_status`/`run_await_result`/`run_delivery` 成功回执末尾，每进程每件一次；看全部：Owner 看板。

## 项目级 Workspace Activation（`mcp bind`，可选）

正常使用不要求先 bind：读类工具按调用带 `expectedWorkspaceRoot`（带了只认它），省略时走 MCP roots，再到启动配置（`run_status`/`run_diagnose` 省略则按 runId 直读）。`mcp bind` 只是**可选的持久项目级默认**（冷启动即绑定），写入的 `--workspace-root` 属 `server_config` 来源（优先级最低）。

### 三类宿主与 `mcp status`

`mcp bind/status/unbind` 命令是各 agent harness 接入 WAO MCP 的操作面（Human Owner 面，不是 MCP 工具）：`bind` 给出或写入注册，`status` 回答"这个 harness 上 WAO 的 MCP 注册了没有"。宿主闭集与能力由 `src/hostAdapters/hostDescriptors.js` 冻结描述符表派生，三能力轴：snippet（能产出该宿主形态的注册片段）/ autoBind（`bind` 能真写该宿主配置）/ hostVerified（已在真实宿主上验证加载）。

- **autoBind 宿主（当前 = codex）**：`bind` 真写目标项目 `.codex/config.toml` 中的 WAO managed block（含 `--workspace-root` 绑定到项目 canonical Git root），提供持久项目级默认——但不是正常使用的前置条件。
- **snippet-only 宿主（当前 = claude-code、zcode、kimi-code、opencode、claude-desktop、antigravity、dsh）**：`bind` **emit 精确注册片段而非写配置**——零写入，输出明说 `SNIPPET GENERATED — NOT BOUND`（输出片段 ≠ 绑定成功）；文件式注册的宿主另带 `configFile`（要并入片段的配置文件位置）。`status` 只读探测该宿主自己的配置，返回四态之一：`registered`（生效的 wao 条目指向本安装）/ `registered_other_target`（生效条目指向另一份 WAO 安装）/ `not_registered`（没有条目，或条目被禁用）/ `unknown`（配置读不了或解析不了——只有文件确实不存在才算"没有"，权限错误、损坏的 JSON 一律 unknown，绝不折算成未注册）。多个配置来源按**该宿主自己的覆盖语义**取生效条目——Claude Code 是高优先级整条覆盖（高优先级来源读不了时整体 unknown），opencode 是各来源按键合并（任一来源读不了即 unknown），dsh 是各 profile 独立组合（任一 profile 的 `cordis.patch.yml` 或 `cordis.yml` 注册即 registered；同一 profile 内有按 id 覆盖、禁用表达式或读不出的写法时记 unknown）；`sources` 按优先级从高到低列出看过的每个位置并标出 `effective`（dsh 不排优先级，`effective` 恒 false）。`registered` 只说明配置里有条目，宿主要开新会话才加载。`unbind` 返回 `nothing_to_unbind`（WAO 从未写其配置）。
- **表外宿主**：`bind --host <任意名>` emit 通用 stdio 片段并明说 `GENERIC SNIPPET — NOT BOUND, FORMAT NOT VERIFIED`（command/args 是宿主中立事实，该宿主的配置语法自理）；`status` 返回 `unsupported_host` 并说明 WAO 对它没有探测；`unbind` 报错给出 known hosts 闭集。
- **`mcp status` 不带 `--host`** = 全宿主一览：逐个表内宿主给出 `registered`（true / false / null=查不了）与状态；codex 行把项目级绑定与用户级注册（`userRegistration`）合并判定。`detectedHost` 报出本次命令是否运行在某个可识别的宿主会话里。
- **派发 advisory**：`run` 派发发生在可识别的宿主会话里（按描述符表里核实过的环境标记识别），而该宿主上 WAO 的 MCP 未注册时，stderr 输出一行 `[wao] advisory: this is a <host> session and WAO's MCP is not registered there — you are on the CLI channel…`。命令行是合法通道，这一行只是告知 MCP 工具在该宿主上不可用：每个宿主会话、每个项目目录只判一次（会话键取宿主的会话变量，没有则按日；并发派发里只有一个进程出行）；已注册、识别不出宿主、配置读不了时都不出行；不阻塞派发。

### 各宿主怎么注册

各宿主的注册方式（`<argv>` 与片段以 `mcp bind --host <host>` 的输出为准；注册后用 `mcp status --host <host>` 核对）：

| 宿主 | 注册 | `status` 探测的位置 |
|---|---|---|
| claude-code | `claude mcp add wao --scope user -- <argv>` | 按 Claude Code 的优先级：当前目录的 local 级 > 项目 `.mcp.json` > user 级（前后两项在 `~/.claude.json`，随 `CLAUDE_CONFIG_DIR` 迁移） |
| codex | 项目级 `mcp bind --host codex --cwd <git-root>`；用户级 `codex mcp add wao -- <argv>` | 项目 `.codex/config.toml` 与用户级（经 `codex mcp list --json`，不解析 TOML） |
| zcode | 本地插件包（见下） | `~/.zcode/cli/config.json` 的启用标记 + 已安装插件副本（缓存里多个版本指向不一致时报 unknown） |
| kimi-code | 把片段的 `mcpServers.wao` 并入 `~/.kimi-code/mcp.json`（无注册子命令）；该宿主不提供 MCP roots，读类工具省略 `expectedWorkspaceRoot` 时未绑定——按调用带或配 `--workspace-root` | 同一文件 |
| opencode | 把片段的 `mcp.wao` 并入 `~/.config/opencode/opencode.json`（`opencode mcp add` 是交互式向导） | 各来源**按键合并**后的 wao 条目，覆盖顺序：`OPENCODE_CONFIG_CONTENT` 内联 > 项目根 `opencode.json(c)` > `OPENCODE_CONFIG` 指定文件 > 全局文件（合并语义按官方文档纳入，本机只核实过全局文件的形状） |
| claude-desktop | 把片段的 `mcpServers.wao` 并入 `%APPDATA%\Claude\claude_desktop_config.json`，完全退出并重启桌面端 | 同一文件 |
| antigravity | 把片段的 `mcpServers.wao` 并入 `~/.gemini/config/mcp_config.json`，重启 Antigravity | 同一文件（工作区级 `.agents/mcp_config.json` 不看） |
| dsh | 把片段的 `insert` 行并入 `~/.dsh/profiles/<profile>/cordis.patch.yml`（YAML，不是 `mcpServers` JSON）；profile 声明 `patchReload: live` 时改完立即生效，否则重启 dsh | 各 profile 的 `cordis.patch.yml` 与 `cordis.yml`（按 id 覆盖、`disabled` 表达式、flow 行记 unknown；bundle 层、`--patch` 叠加与 `cordis:include` 不在探测范围） |

表内宿主的真机加载验证状态与证据锚点以 `src/hostAdapters/hostDescriptors.js` 冻结表为唯一权威。codex 偶发某个会话看不到工具（未归因）。zcode 的接法特殊——本地插件包形态（接入步骤与排坑见下方「zcode 接入」一段）；其 `.mcp.json` 的 wao 条目携带 **`timeoutMs: 660000`**：zcode 宿主对单个工具调用的默认超时是 30000ms，会把超过 30s 的等待族调用（`run_await_result`、`run_consult`、带 `waitMs` 的 `run_delivery`）掐成假失败；660000 = 600s 最大阻塞预算 + 60s 余量。早期装机没有该字段，需重装或更新插件（或按片段手改 `.mcp.json`）。dsh 片段同样带 `toolCallTimeoutMs: 660000`（其 MCP 客户端默认单次调用超时 60s，理由同 zcode）。

**一站式指引与一行注册示例**：已装宿主时 `wao onboarding --host <id>` 给出该宿主的一站式注册指引（能力事实 + 具体步骤），指引块排在输出第一屏（先于 worker 选择）；表外宿主名也接受，给通用 stdio 路线。各宿主的一行注册示例（如 `claude mcp add wao --scope user -- node <wao-node.cjs> <stdio.js> --registry ... --run-dir ...`）由它和 `mcp bind --host <id>` 给出——示例的 flag 随宿主版本演进，权威形状 = 本页 + `src/hostAdapters/hostDescriptors.js` 冻结表，host-neutral 片段永远是兜底。

**未验证宿主的入表清单**（Owner 在场执行，可逆步骤）：宿主表只收真机验证过加载的宿主（fail-closed，不猜格式）。给新宿主入表：① 记录宿主名与版本；② 备份该宿主 MCP 配置文件；③ 把 host-neutral 片段（`mcp bind --host <id>` 输出的 mcpServers JSON）按该宿主语法追加为单键 `wao` 条目（不改动既有键）；④ 重启宿主，观察 wao server 出现并能调用只读工具（`lead_preflight`）；⑤ 无论成败还原备份，把"格式与加载结果"记录进 hostDescriptors 的证据锚点，`hostVerified` 按结果如实置位。⑤ 之前，host-neutral 片段对任何 MCP 宿主仍可直接手接。

**zcode 接入（hostVerified=true）**：ZCode 的 MCP 唯一实证通路是**插件系统**（`mcp.servers` 直配与手写注册表均无效——会话工具面只从在册插件装配）。官方接入两步：`zcode plugins marketplace add <本地名录目录>`（名录 `source` 的 kind 用 `directory`、路径写**绝对路径**）→ `zcode plugins install wao@wao-local`。名录与插件包源在 `~/.zcode/wao-local-marketplace/`（机器级资产；内容 = `.claude-plugin/plugin.json` + 根级 `.mcp.json` 扁平 server 映射，`mcp bind --host zcode` emit 同款）。新会话加载全部 WAO MCP 工具（前缀 `mcp__plugin_wao_wao__`）。排坑要点：插件注册是四件套（缺 marketplace 名录被静默跳过）、`.mcp.json` 路径须实测 spawn、查询会话工具注意插件命名空间前缀、`.dev` 不可当唯一备份位。

### Codex 项目级 bind（autoBind）

**前置条件**（仅 autoBind/codex 路径）：项目必须是 Codex trusted project（在 Codex Desktop 打开一次即建立 trust）。详见 Codex 官方文档 `.codex/config.toml (trusted projects only)`。

**真实可执行入口**（第三方安装默认没有全局 `wao` 命令；开发仓 `npm link` 后可用全局 `wao`——安装形态与定位见 `AGENT_ONBOARDING.md`）：

```powershell
# bind: 在目标项目中生成 WAO managed block
& "D:\path\to\wao\scripts\wao-cli.cmd" mcp bind --host codex --cwd "D:\path\to\repo"

# status: 查询绑定状态
& "D:\path\to\wao\scripts\wao-cli.cmd" mcp status --host codex --cwd "D:\path\to\repo"

# unbind: 移除 WAO managed block（保留用户其它配置）
& "D:\path\to\wao\scripts\wao-cli.cmd" mcp unbind --host codex --cwd "D:\path\to\repo"
```

或在 WAO repo 内：`npm run cli -- mcp bind --host codex --cwd <git-root>`。

`.cmd` 文件不能通过 `node xxx.cmd` 调用——它必须由 PowerShell 或 cmd.exe 直接执行。

**安全契约**：

- 不修改全局 `~/.codex/config.toml`，不写入 credential value。
- 只写 `.codex/config.toml`（精确路径排除进 `.git/info/exclude`，不修改 tracked `.gitignore`）。
- 同名 `[mcp_servers.wao]` 整表替换全局的 command/args；env 从全局继承。
- tracked `.codex/config.toml` → fail-closed；既有非 WAO `[mcp_servers.wao]` → fail-closed。
- managed block 含 SHA-256 checksum，外部修改后 unbind fail-closed。

### `configured` 不等于 `active`

**`configured` vs `active`**：`mcp status` 返回 `configured`（配置已正确写入），不返回 `active`。真实 Codex host 加载需要 trust + 重启/新任务——只有人在独立的 Codex Desktop 会话中才能验证 `active`。

## 反馈收件箱

宿主 Lead 发现 WAO 的缺陷或别扭之处时，写进 WAO 检出所在机器的本机收件箱。它只写本机、不会自动上报：由本机操作的人处理，需要时自己整理后上报（宿主项目名、路径与业务内容默认不出本机）。收件箱在 `.wao/inbox/`（`.gitignore` 忽略面内，不进 git）；CLI 不联网、不调用任何模型。

- 开发机（`npm link` 过、有全局 `wao`）：`wao feedback submit --file <md>`。
- 第三方安装：`& "<WAO 安装根>\scripts\wao-cli.cmd" feedback submit --file <md>`（`.cmd` 由 PowerShell 直接执行，不能 `node xxx.cmd`）。

写什么：最小复现（命令与输入）、预期与实际、WAO 版本或提交；提交前删掉凭据与业务数据（标题、正文、处理说明写盘前都过与转录同一套密钥脱敏）。

回执给 `id` 与条目的相对位置 `open/<id>.json`。处理的人用 `wao feedback list`（`--all` 含已处理）查看、`wao feedback show <id>` 看全文、`wao feedback close <id> --note <怎么处理的>` 收口。收件箱默认落在 WAO 代码所在检出的主检出（任何工作树里读到的都是同一份），`--inbox-dir DIR` 可覆盖。
