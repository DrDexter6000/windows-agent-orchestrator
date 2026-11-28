# 0137 车道的仓库事实只在车道表，注册表只写本机差异

- 日期：2026-11-28
- 状态：accepted
- 来源：
  - 决定 0136 之后，Owner 请 fable、kimi 与 Lead 一起头脑风暴车道配置的终局（"我非常讨厌增量补丁——应该从源头改的、就从源头改，哪怕成本高一点"）。Lead 整理成终局方案，Owner："同意终局方案，请实施"。
  - 方案会审与交付会审的记录在各次提交说明里。
- 关系：
  - 取代决定 0136 第 2 条（外来注册表自包含）与第 5 条；0136 第 1、3、4 条的机制保留，适用范围扩到任何路径的注册表。
  - 了结 0108：`registry align` 整个退役。
  - 修订 0044：模板与 `·drift` 侦测一并退役，它们要守的"模板与私有副本一致"已经没有对象。
  - 修订 0081 第 1 条：车道型号只写在 `config/lanes.json`；认证 caseId 不再由 label 兼任。
  - 修订 0064、0090 里以模板为对象的部分：`wao lanes` 显示四轴与默认接线，不再有 `--lanes-file`；车道用法仍只写在画像。

## 背景

- 0136 之后，四轴的家已经是车道表，但一条车道的其余仓库事实还散在别处：默认参数与环境（如 claude-code 的权限参数、deepseek-acp 的权限模式）写在模板里、靠用户照抄；认证档位写在私有文件的矩阵行里，caseId 还由手写的 label 兼任。
- 模板、车道表、私有文件三份要人工保持一致；外来 `--registry` 不合并车道表，开发工作树、CLI 与 MCP 选车道用的表不一样（TD-387）。

## 决定

1. **车道表是一条车道全部仓库事实的家。** 每条车道写四轴、默认接线 `wiring`（白名单：cwd、args、env、credentialEnv、tokenEnv、sessionReuse）和认证档位 `certification.profile`（闭集：basic、delta、strict、certification）。改型号、effort、默认参数或档位只改这一处，每台机器下一次请求起生效。
2. **注册表只写这台机器的差异，分两块。**
   - `laneOverrides`：键是车道 id，键在场就是启用；值里的顶层键整键替换车道的默认值（`"args": []` 清空默认参数）。四轴与档位不能写在这里。
   - `agents`：自包含的试验条目，永不与车道表合并。键与车道 id 撞名就以 `registry_migration_required` 拒绝。
3. **任何路径的注册表都与本安装的车道表合成**，没有按路径区分的语义；`readRegistry` 是唯一的合并入口。0136 的"读坏即拒"和"一次请求一份表、runner 只认表的哈希"不变。
4. **仓库默认接线随车道表到每台机器。** 原来写在模板里、照抄才生效的 `--dangerously-skip-permissions`（claude-code 车道）与 `DSH_PERMISSION_MODE=danger-full-access`（deepseek-acp 车道）现在是车道表默认值；某台机器要保留权限提示或 harness 沙箱，在覆盖里写 `"args": []` 或 `"env": {}`。
5. **认证。** 车道的认证 case 由车道表档位推出。caseId 就是条目 id（车道 id 或自包含条目的 id），不再由显示用的 label 兼任。私有文件的 `certification.matrix` 只留给自包含条目，每条至多一行。
6. **迁移与接入。**
   - 旧格式文件用一次性脚本 `scripts/migration/registry-lane-overrides.mjs` 转换：先预览；写之前按迁移前后的行为与认证计划逐车道核对，不等就一个字都不写；只是档位改由车道表决定时给说明、不拒写；写盘加锁、复核哈希、先备份。`install.ps1` 升级时先查本安装还在运行的 WAO 进程，有就停下，没有再自动预览并迁移。
   - `wao onboarding --agent <车道> --apply` 写新格式，只写它在本机核实过的值：zcode 的 `binary` 只认标准安装位置的真实文件，承重环境变量按子进程实际会收到的环境判断；kimi 没有可信的本地回环端点就显示未启用，onboarding 不替用户编端口。
7. **退役**：模板 `config/agents.example.json`、`registry align`、`wao lanes --lanes-file`、onboarding 的模板候选与 `·drift`、私有文件残留四轴的提示；`lane_wiring_mismatch` 改为 `lane_not_enabled`。

## 否决的备选

- **留模板当新手脚手架**：模板与车道表又成了两份仓库事实，0044、0108 要解决的同步问题原样回来；onboarding 从车道表现场生成即可。
- **覆盖按键深合并**（env、args 逐项合并）：用户就删不掉某个默认项，比如权限参数；整键替换让 `[]`、`{}` 有确定含义。
- **外来注册表继续自包含**：开发工作树指主检出注册表时缺接线，CLI 与 MCP 选车道的表不一致；真要自包含，放进 `agents` 块。
- **读注册表时就地自动转换旧格式**：读路径不该写盘，多个进程会同时迁；改为显式的一次性脚本，由安装器在没有 WAO 进程运行时执行。

## 已知局限

- 覆盖里拼错的键会被静默忽略，没有条目键清单可对（TD-388；第 161 批起 `registry validate` 与 `doctor` 按后端键清单提示）。
- 车道表里给一条车道换 backend 时要改用新的车道 id：各机器覆盖里的本机值（如 zcode 的 `binary`）是按旧 backend 写的。这只是约定，代码不检查。
- `install.ps1` 只认得出用绝对入口路径启动的 WAO 进程：相对路径启动的认不出；参数里顺带出现入口路径的别的进程会被误认；读不到命令行的进程（另一会话或提权的进程）只给警告、照常继续，否则会话 0 里的常驻 node 会让安装永远走不下去（TD-389）。detached HEAD 时跳过拉取。进程级的并发迁移没有端到端测试。
- onboarding 不能替用户启用 kimi：先拉起 serve，再在覆盖里手写 `serveUrl`（见 `docs/usage/lanes.md`）。
- 合入时已在运行的旧 WAO 进程读到新车道表会以 `lanes_merge_unavailable` 拒绝（第 158a 批之前、不传 `--lanes-merge` 的进程派出的 runner 报 `lanes_merge_spec_missing`），重启宿主的 WAO MCP 服务即可。认证台账的 caseId 换了形状，回滚旧代码前先恢复台账备份。
