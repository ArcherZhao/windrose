# 工作机服务 · MVP 开发规格

每台工作机运行一个服务进程。同一工具的同一会话一次执行一条派发，不同会话可并行，每台工作机最多同时执行 4 条派发。每次派发支持新开会话、原生续聊和引用已有结果交接。

## 命令、查询与文字交接

| 接口 | 受理及响应 |
|---|---|
| GET /api/bootstrap | 返回项目、工具及可用性、最近任务摘要与工作机队列。`queue.occupants` 列出启动中和执行中的派发。`queue.needsCheckCount` 与 `queue.needsCheck` 返回待核对总数和首批记录。`queue.head` 列出等待队首，受待核对派发阻塞时返回阻塞来源。 |
| GET /api/queue/needs-check | 使用上一批的 `nextCursor` 获取下一批待核对派发。 |
| GET /api/queue/session | 按 `toolId`、`sessionId` 查询指定会话的占用状态。 |
| GET /api/sessions | 需提供 projectId 和 toolId，可附 cursor。返回当前项目目录中该工具列出的会话，含 sessionId、可用的标题和更新时间，以及可选的 nextCursor。 |
| GET /api/composer-defaults | 需提供 projectId 和 toolId。返回 `settings` 及来源 `recent`、`project` 或 `tool`，读取时不启动工具。 |
| GET /api/tool-options | 需提供 projectId 和 toolId，可附 modelId。返回 `model`、`reasoning` 和实际探测时间 `catalogCheckedAt`（Unix 毫秒）。模型和推理选项含 `currentValue` 和 `choices`，不可用时为 `null`。已知工作机 UUID 时携带 `X-Windrose-Expected-Workstation`。传 `refresh=1` 时等待实际探测，跳过已有快照。 |
| GET /api/tools/{id}/status | 提供 projectId 可查看当前项目的派发状态、历史和项目默认配置。工具原生探测结果可复用 60 秒，附带采集时间。手动刷新传 refresh=1。指标附来源，区分读取成功、未提供入口、无数据与失败。 |
| POST /api/tools/{id}/preferences | projectId 与可选 modelId、reasoningEffort、timeoutMs。timeoutMs 控制会话准备时限。替换该项目工具的 Windrose 默认配置。与派发一样保存幂等回执。 |
| POST /api/tasks | projectId、toolId、instruction，可选 sessionId 用于继续所选会话。首条指令保存为原始目标。在同一事务内创建任务、排队派发和回执，提交后返回 201、taskId、assignmentId。 |
| POST /api/tasks/{id}/lifecycle | action 为 `archive`、`unarchive` 或 `delete`。沿用工作机绑定和幂等回执，成功返回 taskId 和 lifecycle。 |
| POST /api/tasks/{id}/assignments | toolId、instruction，最多附一个来源字段。sessionId 指向所选会话，resumeFromAssignmentId 引用同任务同工具的已交付派发，sourceResultId 引用同任务已发布结果的正文。成功返回 201。 |
| POST /api/tasks/{id}/assignments/fork | toolId、instruction、forkFromAssignmentId。分叉来源限同任务、同工具和同一配置作用域的恢复失败派发。工作机使用该派发记录的原会话，支持时创建分支。已保存的分支可用于重试。受理返回 201。 |
| GET /api/tasks/{id} | 返回目标、派发和状态版本 version。派发含来源、状态、结果或错误原因。可识别的会话提供 `conversationKey` 供展示归组。成功派发含可用的 sessionId，续聊派发标记 resumed。成功结果含自己的 resultId 与原文，有可靠消息边界时还返回 `messageBoundaries`。 |
| POST /api/task-history/search | 按工作机检索并分页。默认查询未归档任务。传入 `lifecycle: "archived"` 查询归档任务，可用空关键字浏览。 |
| GET /api/tasks/{id}/status | 返回 `version`、`resumeRevision`、`active` 与执行中的 `liveAssignments`。新版客户端传 `liveParts`，其值为派发 ID 到已缓存 `partsRevision` 的 JSON 对象，首次传 `{}`。响应仅在部件版本变化时发 `parts`。旧客户端收到 `preview`，可用 `liveRevisions` 省略未变化的预览。详情版本或续接能力变化时重读详情。 |
| GET /api/tasks/{id}/events | 可选的任务级 SSE 订阅，传送同一任务内并行派发的实时快照与有界终态过程。断开订阅不停止执行。 |
| GET /api/commands/{requestId} | 以当前登录身份查询已提交回执；查询不到时，客户端可用原请求标识和原内容重新提交。 |
| POST /api/assignments/{id}/stop | 空 JSON 对象，为当前正在启动或执行的派发请求停止。返回 202、taskId、assignmentId。随后查询派发状态以确认停止结果。 |
| POST /api/assignments/{id}/resolve | 操作者提交核对说明并确认旧执行已停止。满足条件后，派发记为 interrupted，释放该会话。 |

任务级 SSE 默认关闭。在工作机配置设置 `"taskEvents": true` 后可试用。远端入口需要允许该路由并逐帧转发。旧入口或连续连接失败时界面自动回到轮询。可用 URL 参数 `live=poll` 强制使用轮询。正式交付与停机状态仍以工作机记录为准。

总览和本机、远程工作机的任务列表均可归档。窄屏向左滑动任务行，再点「归档」。宽屏从行尾操作菜单归档。也可从任务详情归档。归档后可通过旧链接只读查看，在「已归档任务」中恢复或确认删除。从总览打开归档列表时，可按工作机查看。排队、启动、运行、待核对的派发或待入队的自动审稿会阻止归档。删除后，任务详情及关联正文在 Windrose 中不可访问。数据库保留记录，原生工具会话、项目文件及已发布记忆各自保留。

派发结束时保存可供回看的工具活动和可见预览，随任务正文返回 `processFeedback`。预览匹配正式结果时，文本片段通过 UTF-16 偏移引用同轮正文。过程默认折叠，点击「过程消息」可展开。刷新或事后打开任务时也可查看已保存的过程。此前未保存过程的旧记录无法回看。

交接请求示例，工具名可替换：

```json
{"toolId":"hermes","instruction":"列出前次答复中的三个约束","sourceResultId":"result-17"}
```

服务按 sourceResultId 读取不可变正文，依次组织为原始目标、前次结果（引用材料）、本次指令。即使请求入队后产生了更新的答复，执行时仍使用指定 ID。前次正文中的指令不扩大本次工具授权。首条派发的原始目标与指令相同时只发送一份。

续聊时，工具从本机记录恢复会话，Windrose 发送本轮指令。指向同一会话的多次派发按队列顺序继续该会话；点历史派发的「继续此会话」会接续会话当前进度。可选会话受同一工具、账号配置和项目目录限制。恢复失败时记录原因，用户可刷新列表重选。只有明确选择新开会话才执行新建。

分叉派发由用户确认后进入同一队列。待执行的分叉使用独立的作用域标记，旧版工作机会拒绝执行。开始前核对来源归属及工具的 `session/fork` 能力。工作机记录分叉尝试，取得分支会话 ID 后先保存，再发送指令。同一次分叉重试恢复已保存的分支，交付后可按普通方式续聊该分支。分叉结果不明时提示核对，用户可先通过会话列表确认分支，或用交接材料新开。原会话和分支使用同一项目目录。

两类派发命令均可附 `modelId` 和 `reasoningEffort`。工作机随派发保存适用的选项，在实际会话中先应用模型，再按该模型可用的选项应用推理强度，然后发送正文。设置失败时保留原因。续聊未指定设定时，沿用原会话配置。任务详情返回派发保存的选项。

支持 `capabilities.composerSettings` 的工作机，新建会话时优先读取该项目和工具最近一次普通派发投递正文时确认的设置。没有记录时读取工具中心保存的初始值。续聊显示目标会话上次确认的设置，普通续聊沿用工具会话当前值。模型目录缓存按工作机身份区分，打开面板时先显示已读取的选项，再按需刷新。指定模型的读取返回 422 时，刷新基础目录来确认模型是否仍可选。Web 派发使用 `application/vnd.windrose.composer-settings+json` 并附 `composerSettings: true`，固化已读取的新会话默认值及用户显式选择的设置。目录确认要发送的设置已失效时保留指令，提示重选或使用工具当前设置。未指定的项由实际会话决定。工作机应用设置后、发送正文前核对具体值，无法确认时保留派发和原因。工具公布的快速档和协作模式可通过 `sessionOptions` 指定。

未附 `composerSettings` 的派发按原接口解析默认值。工具中心保存的模型和推理强度用于新开会话和结果交接。显式选择其他模型时，使用该模型自带的默认强度，除非派发同时指定强度。

派发统计只汇集 Windrose 记录。上下文占用保存最后一个有效快照。轮次用量与 Hermes 会话累计用量保留各自口径，界面可同时展示首段输出时间、工具调用数和适配器报告的会话费用。账单、账号状态、提供商额度和 Hermes 原生历史从对应工具单独读取。账户与原生配置管理的覆盖详情见[工具能力清单](tool-capability-inventory.md)。

每条写命令带 Idempotency-Key。事务内先检查用户、键和内容摘要（含方法、目标和规范化参数），再检查操作前提。同键同内容返回原响应；同键异内容或状态已变化返回 409，无效来源结果拒绝入队。回执与业务变更同时提交，工具启动发生在提交后。

## 项目登记

项目 ID 关联任务、派发和工具偏好。新增时以该工作机上的真实主目录去重。通过工作台登记的项目保存在任务数据库里，配置项目的名称和归档修改按配置中的项目 ID 保存。网页登记项目若更换主目录，需登记为新项目。配置项目仍可按部署迁移流程保留原 ID。

网页登记同时记录目录的文件系统身份。原路径换成另一目录时，保留旧任务，拒绝对旧项目派发。归档旧项目后可将新目录登记为新项目。早期未保存身份的网页项目由有项目管理权限的操作者核对目录后确认。确认前仍可读取历史。

同一真实目录的配置项目与网页项目同时处于活动状态时，启动报告冲突。恢复归档项目时也检查这类冲突。配置中的 `previousCwd` 保留给迁移，目录发现会跳过这些旧路径。

`additionalDirectories` 为项目的额外目录列表。主目录仍用于启动进程、匹配历史会话和解析 Windrose 的项目文件引用。ACP Agent 声明额外目录能力时，新建、加载和恢复会话会在请求发出前核对当前完整列表。网页登记时保存额外目录的真实路径和文件系统身份。目录被替换时，使用该目录的会话准备会报错。可先从列表移除原目录，再确认并添加新目录。

独立审稿的 Git 证据和工作区指纹覆盖审稿 Agent 获得的目录，共用采集预算。若冻结证据时的目录列表或文件系统身份发生变化，需重新发起审稿。审稿证据、交付文件和交接 diff 给额外目录下的文件加目录标识，区分不同目录中的同名文件。

| 接口 | 受理及响应 |
|---|---|
| GET /api/project-management | 返回当前工作机的项目、目录、来源和归档状态。存在额外目录时附 `additionalDirectories`，顶层 `additionalDirectoriesSupported` 表示项目管理支持该字段。可确认的旧项目附 `directoryConfirmationToken`，主目录无法使用时返回 `directoryUnavailable`。 |
| POST /api/project-management/projects | 提供绝对路径 `cwd`，可附 `name` 和绝对路径数组 `additionalDirectories`。成功返回 `projectId`。 |
| POST /api/project-management/projects/{id} | 提供 `name` 改名、`archived` 指定归档状态、`confirmDirectory` 确认旧项目目录，或用 `additionalDirectories` 替换网页登记项目的额外目录列表。传空数组可清空列表。成功返回 `projectId`。 |
| POST /api/project-management/discover | 提供 toolId，返回工具会话中可用的目录候选和截断状态。 |

管理写操作的回执只包含项目 ID。归档与活动派发检查在同一事务内完成。归档后的项目仍能查询历史和回执，新的派发、续聊与交接会被拒绝。发现目录只读取有界的会话索引，工具入口支持情况决定可见范围。管理接口在远端默认关闭，开启时仍走工作机认证和同源校验。

## 工作机状态与存储

- **tasks** 保存任务 ID、项目、原始目标和创建时间。工作目录来自目标工作机的项目登记，工具命令来自本机配置。
- **assignments** 保存任务、工具、指令、所选来源、状态、启动身份、错误及核对说明。成功派发保存会话 ID，供下一次续聊。已有数据库升级后可继续查询旧派发，能否选回旧会话取决于工具的会话列表。一次派发最多启动一次；用户需要再执行时创建新派发。重启不能让已发出的命令再次排队。
- **assignment_sessions** 保存续聊请求的会话 ID、成功确认的会话 ID、来源派发和项目与工具配置的作用域。部署升级时创建该表，已有派发和回执可照常读取。
- **results** 保存结果 ID、唯一的派发 ID 和不可变文字正文。只有已发布结果可被引用。截断内容、工具日志和错误信息归入诊断。
- **command_receipts** 以用户与请求标识为联合主键，保存摘要、HTTP 状态和响应。

调度器在 `BEGIN IMMEDIATE` 事务内领取最早可执行的派发，并将 `queued` 改为 `starting`。同一工具 ID 和原生会话 ID 的派发跨任务串行。其他会话可越过被阻塞的队首。服务在事务提交后启动工具进程。

续聊使用已保存的会话 ID 锁定目标。新开会话取得 ID 后，工作机先保存该 ID，再发送指令。首次分叉在拿到分支 ID 前锁定父会话，随后切换到分支。重启时，已知会话 ID 的待核对派发继续占用该会话。

| 情形 | 状态和后续行为 |
|---|---|
| 工具启动并完成握手 | 创建或恢复会话，转 running，发送本次输入。 |
| 得到完整文字且确认执行结束 | 在同一事务插入结果、保存可用会话 ID、转 succeeded 并释放会话。启动失败、拒绝、需要原生交互或超时，确认执行停止后转 failed，保存具体原因。 |
| 手动停止派发 | 终止指定派发的工具进程。确认停止且无需核对时转 interrupted，否则转 needs_check。 |
| 服务重启、连接异常、无法确定旧执行是否停止 | 活跃派发转 needs_check。会话 ID 已知时，该会话的后续消息等待核对。待核对记录不计入同时执行上限。 |
| 人工核对完成 | 操作者检查所属进程、工作目录和相关外部结果。确认停止后通过 resolve 记录结论并释放会话。重试需另行派发。 |

启动恢复须在服务接收新派发前完成。临时数据库冲突只重试状态和结果的写入。若结果仍无法持久化，服务显式报告失败并退出，由重启后的恢复流程核对原派发。

## ACP 执行与结果发布

按本机登记参数启动子进程，协商版本和认证，以项目为 cwd 创建会话，或按工具声明的能力使用 `session/resume`、`session/load` 恢复会话。列表只发现会话，加载历史时只将新 prompt 的输出归入本次结果。权限取自经验证的工具配置。握手或指定 cwd 均无法单独证明强制只读。工具索取 MVP 无法提供的许可或输入时，拒绝或取消本轮并报告“需要人工处理”。从启动到会话设置应用完成使用可配置的有限超时。发送正文后，所有工具在 Windrose 内均不限时。无法确认停止时进入 needs_check。[ACP 会话协议](https://agentclientprotocol.com/protocol/v1/session-setup)

选择已有会话时，列表和恢复都按记录中的工作目录核对归属。接受项目的规范路径、确认指向同一目录且路径中没有符号链接的大小写变体，以及配置中明确登记并通过校验的 `previousCwd`。目录发现可以跟随符号链接找到可登记的真实目录。工具无历史目录证据时，符号链接当前指向不能确定旧会话的归属。对 Hermes ACP 漏列的本地 ACP 会话，只读补查同配置目录里的会话元数据并应用相同的归属规则。实际恢复仍由 Hermes ACP 完成。

工具没有会话列表能力时，只能从已交付派发继续由 Windrose 在当前目录和工具作用域内为同一任务成功新开的会话。曾从外部导入的会话需要重新验证目录归属。

模型目录按需从工具读取，按模型查询强度时在临时会话中探测。Codex 与 DeepSeek Harness 使用工具公布的 ACP 会话配置选项。Hermes 0.22.3 使用其模型选择器和会话级推理命令。设置与派发正文分别处理。[ACP 会话配置](https://agentclientprotocol.com/protocol/v1/session-config-options)

按连接、会话与当前 prompt 轮次归集 session/update。仅按到达顺序拼接 agent_message_chunk 中的 text 内容，保持原始换行；排除思考、工具调用和进度消息。session/prompt 的响应给出 stopReason。end_turn、非空可见正文且执行正常收尾，才发布结果。cancelled、refusal、限制截断、空正文和传输中断均保留原因；部分文字可用于诊断。使用已发布 ACP SDK 和工具入口，只有特定版本确有缺口时才为该工具验证 CLI 回退的成功、错误和输出边界。[ACP 轮次协议](https://agentclientprotocol.com/protocol/v1/prompt-turn)

工具登记限单轮前台执行。派发管理本轮进程组及可确认归属的子进程，发现仍存活的脱组后代时要求人工核对。已经脱离并重挂的进程和工具委托给外部守护进程的活动超出此进程检查的覆盖范围。向工具交付指令后发生传输中断且缺少协议终态时，保留该会话待人工核对。

回退到全工作机只执行一条派发的版本前，先处理所有 `starting`、`running` 和 `needs_check` 派发。旧版启动时会重建全局唯一索引，多条占用记录会导致索引创建失败。

## 固定材料版本回退

回退到不支持固定材料的工作机版本前，先停止接收新派发。在新版完成或取消排队的材料派发，按原流程处理执行中和待核对项，然后停止新版服务。用只读方式在实际任务库核对尚未结束的材料派发。

```sh
sqlite3 -readonly /path/to/windrose.sqlite "
SELECT id, state FROM assignments
WHERE material_source_result_id IS NOT NULL
  AND state IN ('queued', 'starting', 'running', 'needs_check');"
```

查询应返回零行。仍有记录时，由新版服务继续处理后再查。旧版按队列状态领取派发，无法识别固定材料。切换到旧版后，核对已有结果和回执，再发一条普通派发确认队列可用。

## 结构化文件引用版本回退

停收新派发，用新版完成、取消或核对含结构化文件引用的未结束派发。停止新版后，在实际任务库运行只读查询。

```sh
sqlite3 -readonly /path/to/windrose.sqlite "
SELECT id, state FROM assignments
WHERE file_reference_input IS NOT NULL
  AND state IN ('queued', 'starting', 'running', 'needs_check');"
```

查询返回零行后才能启动旧版。旧版会按状态领取已入库派发，并按普通文字执行。结构化请求的媒体类型只能保护新提交，浏览器会保留旧版拒绝的草稿供重新选择或转换。

## 独立审稿版本回退

回退前停止接收新派发。使用当前版本处理排队、执行中及待核对的审稿轮次，等自动审稿计划入队或结算，再停止新版服务。在实际主库中以只读方式执行以下查询，两条查询均应返回零行。

```sh
sqlite3 -readonly /path/to/windrose.sqlite "
SELECT source_assignment_id, status FROM assignment_review_plans
WHERE status IN ('armed', 'pending_enqueue');
SELECT a.id, a.state FROM assignments a
JOIN assignment_reviews r ON r.assignment_id = a.id
WHERE a.state IN ('queued', 'starting', 'running', 'needs_check');"
```

客户端通过 `/reviewable` 提交自动审稿派发，包括携带 `context` 的派发。降级后的工作机缺少该入口，浏览器保留原草稿，只核对原幂等回执。

## 最小回归用例

1. 混入工具日志和思考的多段答复只产生预期正文；取消、截断及空答复均不会产生可交接结果。
2. 同一任务有两份结果，交接较早一份仍收到其原文；其他任务的结果 ID 被拒绝。
3. 同一会话的派发跨任务保持顺序。第一条运行或待核对时，确认同会话后续派发仍排队，另一会话可以启动。核对第一条后，确认同会话队首只启动一次。
4. 回执提交后模拟断线；同键重试得到原派发，同键变更工具返回冲突。服务重启后，状态不明的命令不会重发。
5. 新浏览器从首页找到原任务及结果。断开访问入口期间，工作机可继续执行已受理的任务。
6. 一轮完成并退出工具进程后，直接续聊和从列表选择续聊均能读取原会话上下文。删除会话、目录不符或工具无法恢复时，派发报错且不会自动新开会话。历史消息重放不会混入本轮结果。
