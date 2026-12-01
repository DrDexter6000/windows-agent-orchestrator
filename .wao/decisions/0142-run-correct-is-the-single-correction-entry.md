# 0142 去掉 correctable / continuable 外部开关；`run_correct` 成为唯一纠偏入口

- 日期：2026-12-01
- 状态：accepted
- 来源：
  - 台账 TD-394。Owner 11-29：所有会话都应默认可续派、可插话，开关没有意义；原生能插话的车道直接插，不能插的由 Lead 选先停再续，一次调用做完。
  - 方案会审：kimi，consult_20261130180313737n8ld0u。
  - 交付会审：
    - 第 1 轮：sol + opus，consult_20261130214322667ly7ygv；
    - 之后 sol 续接复核四轮：consult_202611302331164201lo9xl、consult_20261201004645236lnu8za、consult_20261201014700661waopxi、consult_20261201022505712zenx40，最后一轮 PASS_WITH_NOTES。
- 关系：
  - 修订 0133：自动规则保留，显式开、关两态删除。
  - 与 0139 的互斥规则一致，未另加锁。
  - 纠偏正文在 `docs/usage/dispatch.md`。

## 决定

1. **派发不再接受 `correctable`、`continuable`。** 旧规格里带这两个字段会被明确拒绝，并给出迁移提示。内部事实保留，由后端能力推导：
   - 后台运行只要后端声明 `supportsInFlightCorrection`，就建立在途纠偏通道；
   - 带交付的运行按 0133 的自动规则成为谱系根；
   - 续派子运行和崩溃重放后的进程同样继承纠偏通道。
2. **`run_correct` 是唯一纠偏入口。**
   - 运行有在途通道：排队送达。
   - 没有通道：拒绝，并指出可以加 `stopThenContinue: true` 和 `observedSeq`。加上之后，一次调用依次做完以下几步，算法都复用现有的 `continueRun` / `stopRun`：
     1. 只读预检能否续派，不能续就不停；
     2. 停止运行，停止被拒或未核实就不续；
     3. 续派。
   - 回执 outcome 新增 `continued` / `stopped_not_continued`。
   - 父转录记一条 `run.correction_continued`，同一 correctionId 重试时原样回报。
   - 必须经过与 `run_continue` 相同的防向下派发门和认证清单门。
3. **续派第一轮由控制面先交代上一轮的结局。**
   - Lead 停止的：写理由，以及停止是否已核实；
   - 其他中止：写来源；
   - 失败或超时：写诊断类别；
   - 正常完成：不加。
   - 写法提示（"只写这一轮的纠偏或补充"）放在 `run_continue` 与 `run_correct` 的 `prompt` 说明里。
4. **claude-code 按 uuid 对账收口。**
   - 可纠偏运行加 `--replay-user-messages`，每条 stdin 帧都带 WAO 生成的 uuid。
   - 已送达、但还没见到同一 uuid 回显的纠偏清空之后，才收口。
   - 越过某个 done 继续等之后，只有后面再出现的 done 能成功收口。
   - 这条规则按能力位 `acknowledgesCorrections` 生效；kimi-web 不声明，行为不变。
5. **运行中途拿到 provider 会话 id 就立即落 `run.provider_session_bound`**，不写第二条 `session.created`。
6. **父运行是 aborted 时，要求本次停止已核实才能续派**（`parent_stop_unverified`）。
7. **经过崩溃重放（`run.rerun`）的运行不能续派**（`parent_resumed`）。检查对象包括请求的父运行，以及谱系槽解析出的实际前任。

## 否决的做法

- **按"每条纠偏多一个 result"计数收口。** 真实冒烟里，claude 和 kimi 都把运行中途送达的纠偏并进当前这一轮，只给一个 result，计数规则会一直等、挂住。
- **按回显条数计数。** claude 的后台任务完成通知等也会以 `isReplay` 回显，数多了就会提前收口，把纠偏悄悄吞掉。
- **为崩溃重放写会话选择逻辑。** 连续两轮复核都在这条罕见路径上修出新的边角，改成直接拒绝续派。

## 实测

- **claude `-p --input-format stream-json` 的行为**（haiku）：
  - 回答完后不退出，一直等下一条输入；
  - 加 `--replay-user-messages` 后，每条进入 stdin 的消息被吸收时，都会原样回显它的 uuid；
  - 纠偏并进当前轮时，回显出现在 result 之前；另起一轮时，回显出现在上一个 result 之后。
- **真实车道冒烟，全部通过**：
  - sonnet：不插话；中途插话；起了后台任务后再插话。
  - kimi：中途插话。
  - glm-flash 与 sol：先停再续接回同一 provider 会话，事实前缀正确，worker 按纠偏完成了任务。
  - 已终态的运行：走 `terminal_run`。
- **修复前抓到的两处**：claude 插话后挂住；codex 运行中途拿不到会话 id，无法先停再续。

## 已知局限（TD-401）

- 先停再续成功后，`run.correction_continued` 恰好写入失败时，同一 id 重试拿不回子运行。
- 回看一个已被重放过的后继所取代的旧交付，提示里仍可能写"可续派"。
- CLI 等待交付的 JSON 多出内部字段 `resumedHint`。
- 前台 CLI 运行不在这套纠偏机制内。
