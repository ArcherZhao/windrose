# 工具后台工作保活方案

状态：已实现，仅支持 ACP v2。「根因」指改造前。

工具在一轮里把命令转入后台（Claude Code 的 `run_in_background`、Codex 的后台终端），本轮交付后 Windrose 立即关闭工具进程，后台工作随之被工具自身结束。「续聊框会话区分」任务中两次后台全量浏览器测试都只跑了几条就中断，派发仍显示成功。本方案让这类后台工作在本轮交付后继续运行，直到结束、超出等待上限、被手动停止或工作机重启。

## 根因

- 每次派发启动一个 ACP 进程，交付后进入收尾：关闭 stdin，再按 [停止方案](execution-stop-plan.md) 清理原进程组。
- 后台命令由工具进程托管。Claude Code 的 Bash 命令在独立进程组中运行，Windrose 的普通收尾不会向它发信号；但适配器在 stdin 关闭后释放会话，工具退出时会结束自己的后台命令。Codex 相同。
- Windrose 已有“父答复先交付、进程保持运行”的路径（`adapter.ts` 中 `onParentDelivered` 后等待 `subagents.wait()`），判断依据是 `Subagents.hasWork()`。ACP v2 的根会话 `state_update.background` 列出 `terminal`、`tool_call`、`subagent` 三类后台项，`hasWork()` 对根会话只统计 `subagent`（`session-observations.ts:366`），后台终端被忽略，派发直接收尾。子会话一侧统计任意 `background`，两侧不一致。
- ACP v1 没有 `state_update.background`，Windrose 也未声明 AIR `asyncTasks`，后台工作完全不可见。本方案只修 v2（见“范围取舍”）。
- 现有“正常交付后仍有后台进程”的待核对路径只覆盖脱离工具进程、能在工具退出后存活的系统进程（如 `nohup` 加 `setsid` 启动的服务）。工具托管的后台工作在核验扫描前就已随工具退出，派发结算为成功。

### 复现证据（2026-12-22）

用 `scripts/probe-background-work.ts` 直接驱动本机适配器，不经过 Windrose，每次向工具发送一条短指令。v2 握手与 Windrose（`acp-v2.ts`）一致，不声明额外的客户端能力。后台命令按 `ps` 中的完整命令行精确匹配。复现命令：

```sh
node scripts/probe-background-work.ts --tool claude --protocol 2 --mode close
node scripts/probe-background-work.ts --tool codex --protocol 2 --mode close --seconds 612
node scripts/probe-background-work.ts --tool claude --protocol 2 --mode open --seconds 9
node scripts/probe-background-work.ts --tool claude --protocol 1 --mode close
node scripts/probe-background-work.ts --tool codex --protocol 1 --mode close --seconds 612
node scripts/probe-background-work.ts --tool claude --protocol 1 --mode open --async-tasks --seconds 9
node scripts/probe-background-work.ts --tool codex --protocol 1 --mode open --async-tasks --seconds 9
```

| 场景 | 结果 |
|---|---|
| Claude（claude-agent-acp 0.118.1），v2：后台 `sleep` 后结束本轮 | 根会话最后一条状态为 `idle end_turn`，`background = [{"type":"terminal",...}]`。2 秒后后台命令仍在运行 |
| 同上，随后只关闭 stdin，不发任何信号 | 4 秒内适配器退出，后台命令消失 |
| Codex（codex-acp 2.16.1），v2：同样的场景 | 根会话最后一条状态同为 `idle end_turn`，`background` 只有一条 `terminal`。关闭 stdin 后适配器退出，后台命令消失 |
| Claude，v2，保持连接，后台命令 9 秒后结束 | 14.7 秒：`idle`，`background = []`；15.7 秒：`running`，开始后续轮并输出答复；17.0 秒：`idle end_turn`。后台清空到后续轮开始之间约 1 秒，这段时间根会话既不在运行，也没有后台项 |
| Claude，v1：关闭 stdin | 同 v2，后台命令消失 |
| Codex，v1：关闭 stdin | 同 v2，后台命令消失 |
| Claude，v1，声明 `asyncTasks` 并保持连接，后台命令 9 秒后结束 | 先收到 `async_task_state_update: completed`，再收到 `async_task_spawned`（`taskType: "turn"`），两者在探针的 0.1 秒精度下同一时刻到达（均为 14.9 秒）；约 1 秒后才收到后续轮的第一个消息块 |
| Codex，v1，声明 `asyncTasks` 并保持连接，后台命令 9 秒后结束 | 收到 `async_task_spawned`（`taskType: "shell"`）和 `completed`，之后没有后续轮 |

v2 实测中，根会话结束时 `background` 只有 `terminal` 一项，正是 `hasWork()` 漏算的类型，根因由此直接证实。出问题的两次派发（f9f8dab9、1d05cd4b）在数据库中记录为 `acp_version = 2`、指令已受理；`state_update` 和后台项没有落库，无法从历史记录进一步还原，结论以上表复现为准。

## 目标和边界

- 工具托管的后台工作在本轮交付后继续运行。答复照常保存，会话保持占用，直到全部后台工作结束、超出等待上限、被手动停止或工作机重启。
- 后台结束后工具自行开启的后续轮次（Claude）被收取并醒目展示。Codex 不会自行开启后续轮，后台结束后派发正常结算。
- 覆盖 ACP v2 下的 Claude 与 Codex（两者默认按 v2 连接）。其他 v2 工具按其是否报告后台工作自动生效，未报告时维持现状。锁定 v1 的工具维持现状，后台工作仍会在交付后随工具结束。
- 等待上限默认 60 分钟、可以配置，同样约束后台子 Agent。现在父答复交付后会清除计时器（`adapter.ts:1988` 的 `readerReady()`），后台子 Agent 没有时间上限。改为共用一个上限，这是对现有子 Agent 行为的明确变更，已于 2026-12-22 确认。
- 独立审核派发除外。审核派发不设置 `onParentDelivered`（`dispatch-runtime.ts:872`），交付后仍立即收尾。审核需要在交付时得到确定结论，不应等待后台。
- **不保证跨工作机重启。** 工具进程的传输与工作机进程绑定，重启即结束后台工作，重启后按现有恢复规则核验并结算。
- 不改变脱组系统进程的待核对规则。工具托管的后台工作不提供「保留后台进程并释放会话」，因为释放就要关闭工具进程，后台工作会随之结束。
- 不做单条停止和等待期间直接续聊，见“范围取舍”。

## 术语

| 术语 | 含义 |
|---|---|
| 后台工作 | 工具报告的、在前台轮结束后继续运行的工作。即根会话 `state_update.background` 的条目，另含仍在运行的后台子 Agent。 |
| 后台等待 | 父答复已保存、工具进程保持运行、等待后台工作结束的阶段，沿用现有 `parentDelivered` 状态。 |
| 后续轮 | 本轮交付后由工具自行开启的轮次，Windrose 未发送新指令。现有跟踪器中称“父会话后续工作”（`followup`）。 |

## 1. 识别 v2 后台工作

- `Subagents.hasWork()` 对根会话改为统计全部后台项：`this.rootBackground.length > 0`，与子会话一致。
- 跟踪器对外提供后台工作数量，供阶段文案使用，不保存逐条详情。
- `background` 省略或为 `null` 表示未报告，沿用上次列表；`[]` 表示全部结束。每次派发启动新进程，启动时没有旧后台项。
- **收尾宽限。** 后台清空后，工具要过一会儿才开启后续轮。实测 v2 约 1 秒（单次样本），5 秒宽限给出数倍余量。现在的 `Subagents.wait()` 一旦 `hasWork()` 为假就立即返回，后续轮会随收尾丢失。改为：`hasWork()` 连续 5 秒为假才返回，期间出现任何工作（根会话 `running`、新后台项、`followup`、子会话活动）就继续等待。宽限计入第 2 节的上限。现有的后台子 Agent 等待同样受益。
  - 代价：没有后续轮的派发（如 Codex）结算推迟约 5 秒。
  - 已知局限：工具在后台清空 5 秒之后才开启后续轮时，这一轮不会被收取。以实测约 1 秒计，余量充足。
- 后台等待沿用现有 `onParentDelivered` 路径：答复事务写入结果，派发保持 `running`，会话占用；后台工作和后续轮全部结束后进入现有收尾与核验，经 `finishDeliveredExecution` 结算为 `succeeded`。
- 后续轮沿用跟踪器的 `followup`，随 `processFeedback` 落库（`completedProcessFeedback` 包含子任务快照）。答复保存的仍是父答复正文，不改写已交付的结果。

## 2. 等待上限

- 新增主配置 `backgroundWorkTimeoutMs`，默认 `3600000`（60 分钟），取值规则与 `timeoutMs` 相同（1 至 2147483647 的整数），非法时启动报错。随 README 和 `windrose.example.json` 说明。
- 派发运行时在 `saveParent` 保存父答复后启动计时，派发结算时清除。后续轮和其中新开的后台工作不重置计时，避免链式延长占用。
- **到期时的停止意图。** 用现有的 `store.recordTimeoutStop` 写入 `stop_requested = 2`（执行超时同款，已是 `1` 时保持手动停止优先），不新增取值。不设置 `current.stopRequested`，避免界面显示成"手动停止中"；改设 `current.backgroundTimedOut`，阶段文案显示"后台等待超时，正在停止"。随后调用 `stopController.abort()` 发出信号，收尾和核验走现有停止路径。关闭传输后工具会自行结束全部后台工作（见复现证据），不需要逐条取消。重启后，恢复器按 `stopRequested` 真值继续停止；已有结果时结算为 `succeeded`（`finishCheckedExecution`，`store.ts:2355`）。
- **后台结果落库。** 成功结算时 `error` 会被写成 NULL：`finishDeliveredExecution` 的成功分支（`store.ts:2245`）和恢复路径 `finishCheckedExecution` 都如此，现有 `note` 参数只在 `needs_check` 分支生效。因此后台结果不写 `error`，改写进 `processFeedback`，新增字段 `background: { outcome: "timeout" | "stopped", limitMs?: number }`。只记录 Windrose 主动停止的两种结果；后台正常结束不写（见下文“不记正常结束”）。
  - **只有一个来源。** `saveProcessFeedback`（`store.ts:2219`）每次整体替换 JSON，不合并；结算（`store.fail` → `finishDeliveredExecution`，`store.ts:2233`）和子 Agent 进入 idle 时（`dispatch-runtime.ts:600-603`）都会重写。所以后台结果存在内存的 `LiveDispatch.background` 上，由 `completedProcessFeedback`（`dispatch-runtime.ts:384`）输出。此后任何一次整体写入都会带上它，不会被冲掉。
  - **提前返回要算上它。** `completedProcessFeedback` 在没有过程片段、也没有子 Agent 时返回 `undefined`（第 390 行），这个判断要把 `background` 算进去。否则没有过程片段的派发写不进超时或停止结果。
  - **写入时再组装。** 所有 `processFeedback` 写入改为在排队执行时调用 `completedProcessFeedback`，不在入队时提前组装。现有子 Agent idle 写入是在入队时组装（第 601 行），要改成在 `feedbackWrites` 的回调里组装。否则先入队的旧快照可能晚于新状态落库，覆盖后来设置的 `background`。
  - **不记正常结束。** 2026-12-23 简化：原设计在后台和后续轮结束时写 `outcome: "completed"`，但“正常结束”要在工具自行退出、只剩子 Agent 等多条路径上分别判断，审稿反复发现误记。正常结束时 Claude 的后续汇报已显示在答复下方，这一行信息量很小，因此删除。超时和手动停止都由 Windrose 触发，写入时机明确，保留。
  - **超时。** 依次执行：设置 `current.background = { outcome: "timeout", limitMs }`（已是 `stopped` 时不改）→ 经 `feedbackWrites` 写入 `processFeedback` 并等待完成 → `recordTimeoutStop` → `stopController.abort()`。前两步落库后，即使收尾前工作机重启，恢复路径（不改动 `processFeedback`）也会保留超时结果。
  - **手动停止。** `requestStop` 是同步调用，内部立即 `abort()`（`dispatch-runtime.ts:1148`），中间没有写库的位置。所以写入放在 `main.ts:2105` 停止回执的同一事务里：派发处于后台等待（`current.parentDelivered`）时，与 `recordLiveStop` 一起写入带 `outcome: "stopped"` 的 `processFeedback`。由派发运行时提供 `stoppedFeedback(current)`，内部调用同一个 `completedProcessFeedback`。事务提交后再设置 `current.background = { outcome: "stopped" }`，然后调用 `requestStop`。
  - **手动停止优先。** 与 `stop_requested` 的 SQL 规则一致，`outcome` 一旦为 `stopped`，超时路径不再改写。超时的那次写入在执行时才读取 `current.background`，即使它入队早于手动停止，落库的也是 `stopped`。
  - **展示。** 2026-12-22 用户确认保留。结果卡在后续轮下方显示一行：“后台工作等待超过 60 分钟，已停止”（按实际配置显示时长）或“已手动停止后台工作”。后台正常结束时不显示。
  - 派发仍为 `succeeded`，答复保留。核验无法确认停止时，沿用现有 `needs_check` 规则，`processFeedback` 中的后台结果保留。
- Adapter 中父答复交付后的等待已被 `Promise.race([..., stopped])` 覆盖（`adapter.ts:814`），停止信号能让等待退出并进入收尾，预计无需改动，用测试确认。

## 3. ACP v1（不做）

2026-12-23 用户确认 Claude、Codex 只需支持 v2，v1 的 `asyncTasks` 接入撤出范围，已实现的代码一并删除。复现证据中的 v1 探测保留作参考。

## 4. 界面

- 阶段文案由“父答复已交付 · 子 Agent 仍在运行”改为按数量显示，如“父答复已交付 · 2 项后台工作运行中”。数量为 0 时，仍有子 Agent 运行则显示“父答复已交付 · 子 Agent 仍在运行”，否则（宽限期或后续轮运行中）显示“父答复已交付 · 等待工具收尾”。
- 后台等待期间，「停止执行」按钮文案改为「停止后台工作」，确认文案写明会结束全部后台工作、答复保留。
- **排队原因统一走 blocker。** 侧栏（`workstation-sidebar.jsx:66`）和总览（`workspace-overview.jsx:330`）已经通过 `queuedSessionBlocker` 显示排队原因和跳转。改动如下：
  - 服务端：`src/server/storage/workspace-queries.ts` 的 `queuedOccupancy` 在占用派发上增加 `backgroundWaiting`，取值为占用派发 `state = 'running'` 且已有结果，用 SQL `EXISTS` 判断，不新增列。
  - `queuedSessionBlocker`：`backgroundWaiting` 时，原因显示“等待同一会话 · 上一条派发的后台工作运行中”，操作显示“查看并停止后台工作”。
  - 任务页（`conversation-assignment.jsx:189`）的“等待调度。”改为使用同一个 blocker，三处界面保持一致。任务页目前没有占用信息（`web/src/conversation*.jsx` 未使用 `activeSessionOccupant` 和 `blockerTaskId`），需补上：把 `queuedOccupancy` 改为 Store 的公开方法，实现时放在 `Store.taskDetail` 的读事务内，`GET /api/tasks/:id` 对排队中的派发附上 `activeSessionOccupant`（含 `backgroundWaiting`）或 `blockerTaskId`、`blockerAssignmentId`，字段与总览一致。
- 后续轮（“父会话后续工作”）默认展开，显示在答复下方。后台完成后的汇报（如测试结果）是用户最关心的内容。没有任何文字或活动、且已结束的后续轮不显示（Codex 实测会出现这种空轮）。

## 5. 文档

- README「派发与续聊」：“子 Agent”与“停止执行”两条改写为工具后台工作的统一说明，写明以下内容：
  - 留下后台命令、开发服务、Monitor 的派发会占用会话，最长到上限，同会话续聊会排队。
  - 可以停止后台工作来释放会话，也可以调小上限。
  - 工作机重启后后台工作不保留。
- [停止方案](execution-stop-plan.md)：区分工具托管的后台工作（保持工具进程并等待）与脱组系统进程（待核对），并注明「保留后台进程并释放会话」只适用于后者。

## 实施顺序

第 1、2、4、5 节一次完成：修复 Claude 与 Codex 的 v2 路径，加上等待上限、界面和文档。

## 范围取舍

评审（2026-12-22）认为原先四项扩展中有三项过度设计，与用户确认后调整：

| 项目 | 处理 | 理由 | 重新考虑的条件 |
|---|---|---|---|
| v1 `asyncTasks` | 不做（2026-12-23 调整） | 先保留并实现，后经用户确认 Claude、Codex 只需支持 v2，代码删除 | 需要锁定 v1 使用后台工作时 |
| 单独停止某条后台工作 | 不做 | 少见场景，需要新接口、受理回执、远端白名单和界面行；停止全部已够用 | 经常出现“只想停其中一条”的需求 |
| 等待期间同会话新消息直接发进运行中的进程 | 不做 | 只省一次排队，排队不导致错误结果；实现要拆分 Adapter 的连接级和轮次级状态、迁移执行所有权，触及停止与恢复的核验规则 | 排队经常打断工作时，先做“停止后台工作并立即发送”，仍不够再评估 |
| 到期前逐条取消、`stop_requested` 新增取值 | 不做 | 关闭传输即可结束后台工作；超时意图复用现有 `stop_requested = 2`，后台结果写入 `processFeedback` | — |

## 风险

- **Monitor 这类常驻后台工作会占满上限。** 它通常不会自己结束，用过的派发会占用会话 60 分钟，除非手动停止。README 写明。如果实际使用中经常遇到，再考虑对常驻类后台工作设置更短的上限，或在交付时提示。

## 验收场景

| 场景 | 预期 |
|---|---|
| Claude v2，后台跑测试后交付 | 答复保存，会话占用，测试跑完；后续轮答复默认展开显示；派发结算为成功 |
| Codex v2，后台终端运行后交付 | 同上，无后续轮 |
| 后台清空后约 1 秒才开启后续轮 | 宽限期内继续等待，后续轮被完整收取 |
| 后台清空后 5 秒内没有新工作 | 收尾，结算为成功，不写后台结果 |
| 后台启动开发服务不退出 | 到上限后收尾，结算为成功，结果卡显示后台等待超时；`stop_requested` 为 `2`；配置改为 5 分钟时按 5 分钟执行 |
| 后续轮又启动后台工作 | 继续等待，不重置计时 |
| 后台子 Agent 运行超过上限 | 同样收尾，答复保留，结果卡显示后台等待超时 |
| 等待中手动停止 | 全部后台工作结束，答复保留，结果卡显示已手动停止 |
| 超时与手动停止并发（任一先后顺序） | 只结算一次，`stop_requested` 为 `1`，`background.outcome` 为 `stopped`，答复保留 |
| 停止后子 Agent 进入 idle，触发一次 `processFeedback` 重写 | 重写内容仍带后台结果 |
| 没有任何过程片段、也没有子 Agent 的派发在后台等待中超时 | `processFeedback` 写入 `background.outcome = "timeout"` |
| 超时后收尾核验无法确认进程已停止 | 转入待核对，沿用现有规则；`processFeedback` 中的后台结果保留 |
| 超时意图和后台结果已落库、收尾前工作机重启 | 恢复器继续停止，结算为成功，结果卡仍显示后台等待超时 |
| 等待中工作机重启（未超时） | 后台工作随工具结束；恢复按现有规则结算，答复保留 |
| 同会话续聊排队中 | 侧栏、总览、任务页一致显示“上一条派发的后台工作运行中”，可跳转过去停止 |
| 独立审核派发留下后台命令 | 仍在交付后收尾，与现在相同 |
| 工具未报告任何后台工作 | 行为与现在相同 |
| 脱组的 `nohup`、`setsid` 服务 | 仍走待核对路径，可保留后台进程并释放会话 |

### 测试

- 单元：根会话只有 `terminal` 后台项时判定为有工作；`null` 与 `[]` 的区别；`wait()` 在宽限期内遇到新工作不返回、宽限期满才返回；`queuedSessionBlocker` 的后台等待原因。
- Adapter：用 `src/tools/testdata` 的假 ACP agent 覆盖：交付后报告后台工作时进入等待并调用 `onParentDelivered`；列表清空后收尾；停止信号让等待退出。
- 派发运行时（`main-sessions.test.ts`）：
  - 超时写入 `stop_requested = 2`，且不设 `stopRequested`；后台结果先于 `abort()` 写入 `processFeedback`。
  - 超时和手动停止都走失败路径结算（`store.fail` → `finishDeliveredExecution`），结算后 `background` 仍在。
  - 子 Agent idle 触发的重写之后，`background` 仍在；先入队的旧写入不会覆盖新结果。
  - 没有任何过程片段、也没有子 Agent 的派发，能写入超时结果；后台正常结束时不写后台结果。
  - 手动停止在停止回执事务内写入 `stopped`，早于 `abort()`。
  - 超时与手动停止并发，两种先后顺序下 `outcome` 都为 `stopped`、`stop_requested` 都为 `1`。
  - 子 Agent 超时；重启恢复后答复和后台结果都保留。
  - 占用查询返回 `backgroundWaiting`；`GET /api/tasks/:id` 对排队派发附带占用信息。
- 浏览器：阶段文案、停止按钮文案、排队提示与跳转、后续轮默认展开，宽屏和窄屏都要覆盖。
- 真实冒烟：Claude 与 Codex 各跑一次后台命令派发，确认后台命令存活、等待结束后正常结算；Claude 确认收到后续轮。脚本为 `scripts/smoke-background-work.ts`（只测 v2；`--foreground` 验证前台命令不会触发后台等待；每个用例输出 `outcome`，未通过时返回非零退出码）。
