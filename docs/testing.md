# 运行 WAO 自己的测试

本页是开发 WAO 时"何时跑全量、何时跑定向测试"、"三个系统各在哪里跑"以及"怎样用真实车道试用分支代码"的唯一权威。失败的判读与处置见 `docs/troubleshooting.md` §8。

## 两种跑法

- **全量**：`npm test`。`scripts/canonical-test.mjs` 按 `test/manifest.json` 把全部测试文件分波跑完，再把失败文件单独重跑一次做隔离判定。耗时随机器负载约 15–40 分钟。在 Node 24 上运行器给子进程加 `--test-force-exit`，测试跑完后才出现的错误或残留句柄可能漏报，以 Node 22 全量为准。每个测试文件在 manifest 里恰好归入一个资源组（pure / git / worktree / process / lock / timeout / mcp），运行器按组分波；单跑复核只给首轮失败加上 `stable_fail` / `isolation_pass` / `environment_invalid` 分类，不会单凭它改判为通过（例外见下文“全量里出现失败时”）。结果写在 `test-results.json`：每个文件的 `durationMs`（文件内各测试耗时之和，不含模块加载）和复核条目的 `isolationDurationMs` 只作观测，缺失时为 `null`，不影响结论。同一台机器上的全量与交付验证共用一把串行化闸，后到者排队，排队不计入任何预算（见[交付与验收](usage/delivery.md)场景 4b）。全量期间 WAO 会向 Windows 申请保持唤醒（尽力而为；`WAO_KEEP_AWAKE=0` 关闭，行为见 `docs/02-architecture.md` §4.5）。
- **定向**：`npm run test:one -- <测试文件…>`。它与全量用同一套子进程环境与超时，文件名拼错或匹配不到会直接失败。不用它而直接调 `node --test` 时，必须带 `--test-timeout=1200000`，否则挂死的测试没有上限；子进程被版本守卫拒绝时设 `WAO_SKIP_VERSION_GUARD=1`。大批定向测试不要与全量同时在一台机器上跑。

## 一个开发批次怎么跑

| 时机 | 跑什么 |
|---|---|
| 开发中 | 改动所在的测试文件，加上直接消费被改模块的测试 |
| 送审前 | 改动涉及的测试文件，加上横切守卫组；新增、移动或删除了测试文件时再加上 `test/isolation-infra/canonicalRunner.test.js`（它核对 `test/manifest.json` 与磁盘一致） |
| 合入 main 前 | 在最终候选上跑一次全量（Windows） |
| 推送到 GitHub 前 | 见下面「三个系统」 |
| 只改文档（`.md`；会被注入 worker 的角色合同 `config/roles/*.md` 除外）的批次，合入前 | 横切守卫组，加上读这些文档的测试，不跑全量 |
| 只改画像数据（`config/lane-traits.json`）的批次，合入前 | `test/registry-roles/laneTraits.test.js`、`test/application/laneProfile.test.js` 加横切守卫组，不跑全量 |

**横切守卫组**：`test/isolation-infra/docs-consistency.test.js`、`test/isolation-infra/docsSurface.test.js`、`test/isolation-infra/staticRunsGuard.test.js`、`test/isolation-infra/desensitization.test.js`、`test/isolation-infra/controlBytes.test.js`、`test/mcp-surface/m12-10-tool-surface.test.js`、`test/isolation-infra/cliHelpCoverage.test.js`、`test/isolation-infra/workflowReachability.test.js`、`test/isolation-infra/transcriptPathGuard.test.js`、`test/isolation-infra/gitOptionalLocksGuard.test.js`、`test/isolation-infra/backendSwitchCensus.test.js`、`test/isolation-infra/platformCensus.test.js`、`test/registry-roles/laneReadSurfaceGuard.test.js`。它们检查文档与代码一致、生成层是否需要再生成、测试有没有写进仓库的 `runs/`、被跟踪文件里有没有混进控制字节或非 UTF-8 内容、有没有凭据形状的字面量、MCP 工具面的字节上限、CLI 帮助有没有漏掉实现了的子命令与旗标、每个跟踪文件是否从入口经强边或中边可达、`src/` 有没有绕过唯一入口拼转录文件名、git 参数数组有没有带 `--no-optional-locks`、后端 id 字面量、读车道表的代码、直接读系统类型或调系统命令的代码是否登记，除可达性守卫约 30 秒外都是几秒钟跑完，却最常抓到改动的连带问题。新增这类跨全仓的守卫时，把它加进这张清单。

**读这些文档的测试**：按文件名搜（`git grep -l -F '<文件名>' -- test`）列出的测试文件，不按完整路径搜，因为有的测试把路径分段拼出来；改了 `docs/usage.md` 或 `docs/usage/` 下的页面时，再加上 `git grep -l _usageDocs -- test` 列出的（它们经 `test/_usageDocs.mjs` 读整本使用手册，按路径搜不到）。新增别的读法的测试时，把它的找法补在这里。

**最终候选**是合入后 main 将会是的那一版：分支已经基于当前 main（快进合入后两者逐字节相同），或者把 worker 交付采纳进来之后、推送之前的集成结果。并行会话先合入了 main 时，先把分支更新到新的 main 再跑。全量之后又改了被跟踪的文件，它就不再是最终候选：要么把改动留到下一批，要么重跑全量；补改的只有文档时，按上表只改文档那一行跑，绿了仍算最终候选。

全局 `wao` 与宿主的 MCP 注册常常直接指向开发检出（本仓库的维护机器就是这样），main 上的错误会立刻影响正在用 WAO 的会话，所以合入前这一次全量不能省；例外只有上表只改文档、只改画像数据的两行。

## 三个系统

一份代码、一个版本号，Windows、Linux、macOS 跑同一条 `npm test`。`.github/workflows/platforms.yml` 平时只跑 Linux 与 macOS，Windows 在本机跑；发版时三个系统的全量都在 GitHub 上跑。

| 时机 | 跑什么 |
|---|---|
| 开发中 | Windows 定向测试；动到系统差异时，再在 WSL 里跑相关测试 |
| 推送到 GitHub | 把本机 main 的最新提交推到 `candidate` 分支，Linux 绿了，再把**同一个提交**推到 main；没绿的提交 GitHub 不收。只改文档或画像数据时自动跳过 |
| 改了 `src/platform/` 或 workflow | 同一次推送里加跑 macOS；红了要处理，但不拦推送 |
| 发版 | 对 `candidate` 手动运行 platforms workflow 并勾选 release；门见 `docs/milestone-discipline.md` §9 |

- 每个任务两步，互不短路：`npm run install-smoke`（从零安装后真的派发、停止、抢锁）与 `npm test`。用 Node 22。
- **待修清单** `test/platform-pending.json` 登记 Linux、macOS 上已知的红，细到单条测试和失败特征；从那个系统的全量报告用 `npm run platform-pending -- generate` 生成。install-smoke 按检查项登记（`kind:"smoke"`），手写。清单里的旧红不拦；清单外的红、同一条测试换了失败原因、超时、崩溃都拦。条目只许减不许加，由 workflow 与 main 上的清单比对；给原有条目换特征要在审查里说明原因。修好了就在同一批里删掉。
- 按系统跳过测试只用于那个系统才有的东西（`.cmd`、WMI、ACL、junction），写明理由，不拿来躲红。
- 只在某个系统出的 bug，先补一条在该系统上会红的测试，再修。
- 系统差异只放 `src/platform/`，`test/isolation-infra/platformCensus.test.js` 拦下别处的新增；碰到旧的就顺手搬进去，不专门重构。

## 用真实车道试用分支代码

测试之外要看分支代码在真实车道上的表现时，在分支工作树里这样跑：

- **CLI**：用 `npm run cli -- …`。全局 `wao` 跑的是 `npm link` 链接的那份检出（通常是主检出），不是分支。
- **注册表**：工作树里没有私有注册表。用 `--registry <主检出>/config/agents.json` 指过去，不要复制一份。任何路径的注册表都与本安装 `config/lanes.json` 合成（见[车道](usage/lanes.md)），不按路径区分语义；`wao lanes --registry <主检出>/config/agents.json` 直接看合成结果。
- **运行目录**：用 `--run-dir <主检出>/runs`。不给时 run 写进工作树自己的 `runs/`，删工作树时一起没了，提交说明里引用的 run id 就查不到。
- **目标项目**：会写文件的试验，`--cwd` 指向一个临时 Git 仓库；只读观察可以指向 WAO 仓库本身。
- **MCP**：宿主注册的 MCP 服务跑主检出的代码。要试分支的 MCP 面，在工作树里起分支的服务（`npm run mcp -- --registry <主检出>/config/agents.json --run-dir <主检出>/runs --workspace-root <目标项目>`）并经 stdio 发 JSON-RPC；或者在工作树的 `.dev/`（已被忽略）里写脚本，用 `createWaoMcpServer` 加 SDK 的 `InMemoryTransport` 直接调。合入并重启宿主后，用 `lead_preflight` 的 server build 一行确认服务进程已经加载新代码（见[宿主](usage/host.md)的 `lead_preflight` 一节）。

## 全量里出现失败时

- Windows 上只撞到单文件时间上限、没有失败子测、单跑通过的文件，运行器不算失败，打一行 `SLOW`：在提交说明里记下文件名；反复出现或与本次改动有关就去查。
- 失败文件**全部**被运行器判为单跑通过（`isolation_pass`），且这些文件与本次改动无关：在提交说明里记下文件名，放行，不整轮重跑。
- 单跑通过的文件里有与本次改动相关的，或者出现任何 `stable_fail`、`environment_invalid` 或别的失败形态：按真红处理，修好后重跑。判读见 `docs/troubleshooting.md` §8.1。
- 出现 `watchdog_timeout` 后，重跑前先按 `docs/troubleshooting.md` §8.3 清掉遗留的子进程。
- 在主检出根目录跑全量前，确认没有活跃的 worker，也没有升级时没排干的旧版 daemon（`docs/troubleshooting.md` §8.2）。

## worker 交付的验证命令

`delivery.verificationCommands` 按改动范围写：

| 交付改动的范围 | 验证命令 |
|---|---|
| 只改测试文件或文档（`*.md`、`docs/**`；角色合同 `config/roles/*.md` 除外，算共享核心），不碰公共夹具（`test/fixtures/**`、`test/_*.mjs`、`test/reporter.mjs`） | 被改的测试文件；改了文档时加上横切守卫组与读这些文档的测试；新增、移动或删除了测试文件时再加上 `test/isolation-infra/canonicalRunner.test.js` |
| 只改画像数据（`config/lane-traits.json`） | `test/registry-roles/laneTraits.test.js`、`test/application/laneProfile.test.js` 加横切守卫组 |
| 触及共享核心：测试、文档与画像数据以外的一切改动（`src/**`、`config/**`、`scripts/**` 等；公共夹具与测试运行器见下一行） | 逐个列出、不用跨文件通配：被改模块的直接测试、读被改文件的测试（按文件名搜）与横切守卫组；改了 `src/**` 时加上 `test/isolation-infra/layering.test.js`，改了角色合同时加上按目录读它们的 `test/registry-roles/roleContracts.test.js`，新增、移动或删除了测试文件时再加上 `test/isolation-infra/canonicalRunner.test.js`。批次的全量只在最终候选上跑一次 |
| 公共夹具与测试运行器（`test/fixtures/**`、`test/_*.mjs`、`test/reporter.mjs`、`scripts/canonical-test.mjs`、`scripts/test-one.mjs`） | `npm test`，并声明 `verificationTimeoutMs ≥ 3600000`（下限，按全量的实际耗时留余量） |

- 任务书把 worker 自检命令与 `verificationCommands` 分开写。worker 自检一律定向，汇报写明"这些文件通过，其余未测"。
- 交付规格的其它要求（`allowedPaths`、新增测试文件时的 manifest 登记）见[交付与验收](usage/delivery.md)场景 4b。
- `verificationUnavailableReason` 声明的是"不做验证"（结果记 unavailable），不能拿来代替缩小范围的验证。
- 交付验证失败、失败全部是 `isolation_pass` 时，按 `docs/troubleshooting.md` §8.1 处置（安静时段单发复验，再走一次 reverify），不直接拒收。
