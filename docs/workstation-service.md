# 工作机服务 · MVP 开发规格

每台工作机运行一个服务进程。同一工具的同一会话一次执行一条派发，不同会话可并行，每台工作机最多同时执行 4 条派发。每次派发支持新开会话、原生续聊和引用已有结果交接。

## 命令、查询与文字交接

| 接口 | 受理及响应 |
|---|---|
| GET /api/bootstrap | 返回项目、工具及可用性、全部未归档任务的摘要（按最后消息时间倒序）与工作机队列。`queue.occupants` 列出启动中和执行中的派发。`queue.needsCheckCount` 与 `queue.needsCheck` 返回待核对总数和首批记录。`queue.head` 列出等待队首，受待核对派发阻塞时返回阻塞来源。 |
| GET /api/queue/needs-check | 使用上一批的 `nextCursor` 获取下一批待核对派发。 |
| GET /api/queue/session | 按 `toolId`、`sessionId` 查询指定会话的占用状态。 |
| GET /api/sessions | 需提供 projectId 和 toolId，可附 cursor。返回当前项目目录中该工具列出的会话，含 sessionId、可用的标题和更新时间，以及可选的 nextCursor。 |
| GET /api/composer-defaults | 需提供 projectId 和 toolId。返回 `settings` 及来源 `recent`、`project` 或 `tool`，读取时不启动工具。 |
| GET /api/tool-options | 需提供 projectId 和 toolId，可附 modelId、sessionId。返回 `model`、`reasoning` 和实际探测时间 `catalogCheckedAt`（Unix 毫秒）。模型和推理选项含 `currentValue` 和 `choices`，不可用时为 `null`。已知工作机 UUID 时携带 `X-Windrose-Expected-Workstation`。传 `refresh=1` 时等待实际探测，跳过已有快照。 |
| GET /api/tools/{id}/status | 提供 projectId 可查看当前项目的派发状态、历史和项目默认配置。工具原生探测结果可复用 60 秒，附带采集时间。手动刷新传 refresh=1。指标附来源，区分读取成功、未提供入口、无数据与失败。 |
| POST /api/tools/{id}/preferences | projectId 与可选 modelId、reasoningEffort、timeoutMs。timeoutMs 控制会话准备时限。替换该项目工具的 Windrose 默认配置。与派发一样保存幂等回执。 |
| POST /api/tasks | projectId、toolId、instruction，可选 sessionId 用于继续所选会话。首条指令保存为原始目标。在同一事务内创建任务、排队派发和回执，提交后返回 201、taskId、assignmentId。 |
| POST /api/tasks/{id}/lifecycle | action 为 `archive`、`unarchive` 或 `delete`。沿用工作机绑定和幂等回执，成功返回 taskId 和 lifecycle。 |
| POST /api/tasks/{id}/assignments | toolId、instruction，最多附一个来源字段。sessionId 指向所选会话，resumeFromAssignmentId 引用同任务同工具的已交付派发或已确认会话 ID 的运行轮，sourceResultId 引用同任务已发布结果的正文。成功返回 201。 |
| POST /api/tasks/{id}/assignments/recent | 默认续聊入口。附 resumeFromAssignmentId 和 expectedTaskVersion（任务详情的 `resumeVersion`，移动和合并会话同用）。任务已更新时返回 409，暂时无法确认会话恢复能力时返回 503。 |
| POST /api/tasks/{id}/assignments/excerpt、/material | 选段交接附 sourceResultId 和 sourceRange。材料交接附 sourceResultId 和 material，可附 sourceRange。 |
| POST /api/tasks/{id}/assignments/fork | toolId、instruction、forkFromAssignmentId。附 cursorId 时从同一任务、工具与作用域内的已交付来源定点分叉，游标须仍允许使用，可附 target 把分支放入新任务或已有任务。不附时沿用恢复失败分支的重试流程。启用上下文时，新建任务和以上各派发入口使用加 `/context` 后缀的路径，并附 context。 |
| POST /api/sessions/read | projectId、toolId、sessionId 打开只读跟看，之后用 readerId 和 revision 续读。返回 replace 或 append 及已过滤的消息。附 taskId 和 assignmentId 时只补查指定轮次的 forkPoints，读完自动关闭。 |
| POST /api/sessions/read/close | 传 readerId，释放本次跟看的只读连接，返回 204。 |
| POST /api/assignments/{id}/subagents/{childKey}/cancel | 传 generation、幂等键和工作机绑定。202 表示受理，最终以子工作状态为准。 |
| POST /api/assignments/{id}/append | 把排队派发的指令原文立即追加到同任务、同工具、同会话的 ACP v2 运行轮。{id} 为排队派发，请求体只传 runningAssignmentId，仅支持普通纯文字指令。202 表示已登记 pending 回执。使用同一工作机上的 GET /api/commands/{requestId} 查询 outcome，终态为 accepted、rejected 或 unknown。明确拒绝后恢复排队。结果未知时不自动重发，原文可从运行轮的正文 `unknownAppendText` 读取。 |
| POST /api/assignments/{id}/subagents/{childKey}/notify-parent | 只传 generation，使用工作机绑定和独立幂等键。父轮必须仍可接收纠偏。响应 outcome 为 injected、failed、unavailable 或 unknown，不创建下一轮派发。 |
| GET /api/tasks/{id} | 返回目标、派发、状态版本 version 和校验续聊用的 resumeVersion。`view=compact` 返回精简详情，`view=bodies` 按 ids 读取最多 24 条派发的正文。派发含来源、状态、结果或错误原因。可识别的会话提供 `conversationKey` 供展示归组。成功派发含可用的 sessionId，续聊派发标记 resumed。成功结果含自己的 resultId 与原文，有可靠消息边界时还返回 `messageBoundaries`。 |
| POST /api/task-history/search | 按工作机检索并分页。默认查询未归档任务。传入 `lifecycle: "archived"` 查询归档任务，可用空关键字浏览。 |
| GET /api/tasks/{id}/events | 任务级 SSE 订阅，传送同一任务内并行派发的实时快照、增量片段补丁、`accountAlerts` 与有界终态过程。首帧和重连后发送完整 `parts` 和子工作树，之后仅发送变化的片段补丁和子工作树。断开订阅不停止执行。 |
| GET /api/tasks/{id}/assignments/{assignmentId}/process-parts | 按需读取已完成轮次的过程片段与 `partsVersion`，权限校验与任务正文读取一致。 |
| GET /api/commands/{requestId} | 以当前登录身份查询已提交回执；查询不到时，客户端可用原请求标识和原内容重新提交。 |
| POST /api/assignments/{id}/stop | 空 JSON 对象。返回 202 表示已受理停止请求，随后从派发详情查看结果。旧执行已确认停止时可返回 200 并释放会话。工作机无法验证进程归属或状态时可返回 409，保留占用。 |
| POST /api/assignments/{id}/confirm-stopped | 仅限工作机本机，需绑定工作机 UUID 和 Idempotency-Key。请求体为 `{"confirmedStopped": true, "note": "…"}`，表示操作者已核实旧执行及其写操作停止。工作机先重新扫描，仍有可确认归属的存活进程，或只有 PID 的历史记录其原进程组仍有存活成员时返回 409；否则以待核对派发结算并释放会话，返回 200 及 taskId、assignmentId。请求体也可为 `{"keepRunning": true, "note": "…"}`：仅用于已交付答复的派发，不再核验存活，保留后台进程并释放会话，派发结算为成功；未交付的派发和 PA 派发返回 409。派发不在待核对状态时返回 409，非本机请求返回 403。 |

任务页实时更新默认通过任务级 SSE（`GET /api/tasks/{id}/events`）推送，不再提供状态轮询接口。远端入口需要允许该路由并逐帧转发。连接中断时界面标记内容可能滞后并按退避间隔重连，重连成功后通过首帧快照补齐并重读详情。首次连接、重连或子工作内容和操作权限变化时发送完整子树；未变化时省略 `subagents`，客户端复用同一派发、同一修订号的树。审批和提问继续按入口权限独立返回。正式交付与停机状态仍以工作机记录为准。

总览和本机、远程工作机的任务列表均可归档。窄屏向左滑动任务行，再点「归档」。宽屏从行尾操作菜单归档。也可从任务详情归档。归档后可通过旧链接只读查看，在「已归档任务」中恢复或确认删除。从总览打开归档列表时，可按工作机查看。排队、启动、运行或待核对的派发会阻止归档。删除后，任务详情及关联正文在 Windrose 中不可访问。数据库保留记录，原生工具会话、项目文件及已发布记忆各自保留。

派发结束时保存可供回看的工具活动和可见预览：元数据（含 `hasProcess`、`partsVersion`、子会话和后台结果）随任务正文返回在 `processFeedback` 中，过程片段单独存在 `process_parts` 列中，不计入任务页正文加载额度。预览匹配正式结果时，文本片段通过 UTF-16 偏移引用同轮正文。过程默认折叠，点击「过程消息」时按需请求 `process-parts` 接口加载片段并按 `partsVersion` 缓存。刷新或事后打开任务时也可查看已保存的过程。此前未保存过程的旧记录无法回看。

交接请求示例，工具名可替换：

```json
{"toolId":"hermes","instruction":"列出前次答复中的三个约束","sourceResultId":"result-17"}
```

服务按 sourceResultId 读取不可变正文，依次组织为原始目标、前次结果（引用材料）、本次指令。即使请求入队后产生了更新的答复，执行时仍使用指定 ID。前次正文中的指令不扩大本次工具授权。首条派发的原始目标与指令相同时只发送一份。

续聊时，工具从本机记录恢复会话，Windrose 发送本轮指令。指向同一会话的多次派发按队列顺序执行。任务页默认用最近会话续聊，输入框上沿可改用新会话或选择已有会话。可选会话受同一工具、账号配置和项目目录限制。恢复失败时记录原因，可刷新列表重选。

分叉派发由用户确认后进入同一队列。开始前核对来源归属及工具的 `session/fork` 能力。工作机记录分叉尝试，取得分支会话 ID 后先保存，再发送指令。同一次分叉重试恢复已保存的分支，交付后可按普通方式续聊该分支。分叉结果不明时提示核对，用户可先通过会话列表确认分支，或用交接材料新开。原会话和分支使用同一项目目录。

两类派发命令均可附 `modelId` 和 `reasoningEffort`。工作机随派发保存适用的选项，在实际会话中先应用模型，再按该模型可用的选项应用推理强度，然后发送正文。设置失败时保留原因。续聊未指定设定时，沿用原会话配置。任务详情返回派发保存的选项。

支持 `capabilities.composerSettings` 的工作机，新建会话时优先读取该项目和工具最近一次普通派发投递正文时确认的设置。没有记录时读取工具中心保存的初始值。续聊显示目标会话上次确认的设置，普通续聊沿用工具会话当前值。模型目录缓存按工作机身份区分，打开面板时先显示已读取的选项，再按需刷新。指定模型的读取返回 422 时，刷新基础目录来确认模型是否仍可选。Web 派发使用 `application/vnd.windrose.composer-settings+json` 并附 `composerSettings: true`，固化已读取的新会话默认值及用户显式选择的设置。目录确认要发送的设置已失效时保留指令，提示重选或使用工具当前设置。未指定的项由实际会话决定。工作机应用设置后、发送正文前核对具体值，无法确认时保留派发和原因。工具公布的快速档和协作模式可通过 `sessionOptions` 指定。

未附 `composerSettings` 的派发按原接口解析默认值。工具中心保存的模型和推理强度用于新开会话和结果交接。显式选择其他模型时，使用该模型自带的默认强度，除非派发同时指定强度。

派发统计只汇集 Windrose 记录。上下文占用保存最后一个有效快照。轮次用量与 Hermes 会话累计用量保留各自口径，界面可同时展示首段输出时间、工具调用数和适配器报告的会话费用。账单、账号状态、提供商额度和 Hermes 原生历史从对应工具单独读取。账户与原生配置管理的覆盖详情见[工具能力清单](tool-capability-inventory.md)。

除只读跟看、本机授权、工具认证和推送订阅等即时操作外，写命令带 Idempotency-Key。事务内先检查用户、键和内容摘要（含方法、目标和规范化参数），再检查操作前提。同键同内容返回原响应；同键异内容或状态已变化返回 409，无效来源结果拒绝入队。回执与业务变更同时提交，工具启动发生在提交后。

### 会话操作与跨机交接

Codex 通过 ACP v2 或 v1 报告直接子级已取消后，活动快照中的 `canNotifyParent` 表示可以手动通知父轮。仅对本次工作机发起、同一代次且已确认的取消开放。绑定原连接，复用 `_session/steering`，与手动补充互斥。冲突时直接返回 409，不排队。v1 仍可通知，但不支持手动补充。工作机根据子级登记顺序和短标题生成通知。父轮已结束、未确认取消、代次变化或工具不支持时拒绝。明确未送达后可手动重试，结果未知时不重复注入。历史记录不提供操作。

任务详情的 `forkPoints` 包含可定位的历史位置。使用 `canFork` 为真的点及原派发 ID 发起分叉。`forkDeliveredFromAssignmentId` 用于追溯实际来源，分叉操作的幂等根仍用于故障恢复。历史补查须能核对项目、会话与锚点，不保证恢复工具已经省略的位置。

工具明确拒绝指定游标时，工作机同时撤销该点并记录 `forkStatus: "rejected"`，可取回指令改选位置。创建结果不明时返回 `unknown`，需先核对。已经取得分支身份时返回 `created`，可复用该分支继续。

`/api/bootstrap` 中 `capabilities.sessionRead` 表示入口允许读取，实际工具还需声明读取扩展。远程入口由 `remoteSessionRead` 单独开启。读游标只留在工作机内存中，连接失效时重新核验并替换视图。设备代理升级时同步使用 `node scripts/export-device-workstation-routes.ts` 导出的路由清单。

目标机声明 `capabilities.externalHandoff` 后，使用绑定该机的 `/api/tasks` 或 `/api/tasks/context`，附 `material: {kind: "external", source, quote, evidence}`。引用与固定材料只注入首轮，本次指令单独作为目标。待核对时仅保留摘要和目标身份等核对信息。404 表示暂时查不到回执，恢复相同材料后只可显式按原键重试。

## 项目登记

项目 ID 关联任务、派发和工具偏好。新增时以该工作机上的真实主目录去重。通过工作台登记的项目保存在任务数据库里，配置项目的名称和归档修改按配置中的项目 ID 保存。网页登记项目若更换主目录，需登记为新项目。配置项目仍可按部署迁移流程保留原 ID。

网页登记同时记录目录的文件系统身份。原路径换成另一目录时，保留旧任务，拒绝对旧项目派发。归档旧项目后可将新目录登记为新项目。早期未保存身份的网页项目由有项目管理权限的操作者核对目录后确认。确认前仍可读取历史。

macOS 上，个人助理、网页登记项目的主目录和每个额外目录分别记录卷 UUID。旧库仅在原目录身份完全匹配时补录。启动时限时补录未归档项目的额外目录，超时保留原记录，准备会话时再核验。真实路径、inode、非零创建时间和卷 UUID 一致，仅设备号变化时可自动恢复。助理和主目录在启动或派发时更新，额外目录在准备会话时核验。项目列表不回写绑定，也不逐个探测额外目录。已冻结的审稿目录仍按原快照核验。配置文件项目沿用原规则。

设备号变化且无法核实原卷，或已明确读到不同的卷 UUID 时，须核对原目录。主目录和个人助理在「项目管理」点击「确认原目录」，操作会复查目录占用并保留项目 ID 和归档状态。额外目录需移除失配路径并保存，核对后重新添加。目录身份完全一致且卷 UUID 暂时不可读时仍可使用。确认令牌绑定原目录、候选目录及双方卷 UUID（含缺失状态）。提交时重新核验，任一项变化均拒绝并要求重新核对。其他目录身份变化仍需恢复原目录。整卷复制或还原可能保留卷 UUID。

同一真实目录的配置项目与网页项目同时启用时，启动报告冲突。多个有效的网页登记同时启用时，派发和恢复检查同目录冲突，项目管理仍可归档重复登记。配置中的 `previousCwd` 保留给迁移，目录发现会跳过这些旧路径。

`additionalDirectories` 为项目的额外目录列表。主目录仍用于启动进程、匹配历史会话和解析 Windrose 的项目文件引用。ACP Agent 声明额外目录能力时，新建、加载和恢复会话会在请求发出前核对当前完整列表。网页登记时保存额外目录的真实路径和文件系统身份。派发准备或保存时若校验失败，错误会指出受影响路径，可在「项目管理 → 编辑额外目录」移除该路径并保存，核对后重新添加。

独立审稿的 Git 证据和工作区指纹覆盖审稿 Agent 获得的目录，共用采集预算。若冻结证据时的目录列表或文件系统身份发生变化，需重新发起审稿。审稿证据、交付文件和交接 diff 给额外目录下的文件加目录标识，区分不同目录中的同名文件。

| 接口 | 受理及响应 |
|---|---|
| GET /api/project-management | 返回当前工作机的项目、目录、来源和归档状态。顶层 `projectDeletionSupported` 表示支持删除。存在额外目录时附 `additionalDirectories`，顶层 `additionalDirectoriesSupported` 表示项目管理支持该字段。读取列表时直接返回额外目录登记。可确认的旧项目附 `directoryConfirmationToken`。个人助理仅在可确认时单独返回顶层 `assistantDirectory`，不加入 `projects`。macOS 上仅设备号失配且可确认时，附 `directoryDeviceChanged: true`。助理或项目主目录设备号不变但卷 UUID 变化时，附 `directoryVolumeChanged: true`。主目录无法使用时返回 `directoryUnavailable`。 |
| POST /api/project-management/projects | 提供绝对路径 `cwd`，可附 `name` 和绝对路径数组 `additionalDirectories`。成功返回 `projectId`。 |
| POST /api/project-management/projects/{id} | 提供 `name` 改名、`archived` 指定归档状态、`delete: true` 删除已归档的网页登记项目、`confirmDirectory` 确认旧项目目录，或用 `additionalDirectories` 替换网页登记项目的额外目录列表。内置个人助理仅接受 `confirmDirectory`，值为本次核对的 `directoryConfirmationToken`。传空数组可清空列表。成功返回 `projectId`。 |
| POST /api/project-management/discover | 提供 toolId，返回工具会话中可用的目录候选和截断状态。 |

管理写操作的回执只包含项目 ID。归档与活动派发检查在同一事务内完成。归档后的项目仍能查询历史和回执，新的派发、续聊与交接会被拒绝。发现目录只读取有界的会话索引，工具入口支持情况决定可见范围。管理接口在远端默认关闭，开启时仍走工作机认证和同源校验。

删除归档的网页登记项目会释放该目录登记，保留旧项目 ID、名称、历史任务和磁盘文件。同一目录重新登记后使用新项目 ID。配置项目由工作机配置管理。

## 其他接口

以下接口与上文共用来源校验。`/api/workstations/{workstationUuid}` 前缀的同名路径要求目标工作机 UUID 一致，供派发、审稿、任务整理、图片上传和运行操作等写接口及回执查询使用，审批、停止和取消排队除外。远端可用范围以 [`remote-workstations.ts`](../src/server/remote-workstations.ts) 的路由清单为准。

| 接口 | 用途 |
|---|---|
| GET /api/health | 服务就绪检查。 |
| GET /api/overview | 总览分区、筛选与分页。首页另含全部未归档任务，有审批权限时含 `pendingApprovals`。 |
| GET /api/tasks/sidebar | 按 ids 读取最多 50 个侧栏任务。 |
| GET /api/tasks/versions | 按 ids 读取 1–2 个任务的项目、生命周期和版本，供移动或合并会话提交前核对。 |
| POST /api/tasks/{id}/title | 传 title 和 expectedTitle 修改任务标题，需绑定工作机。 |
| POST /api/tasks/{id}/sessions/move | 传 sessionKeys、target 和 expectedTaskVersion，把会话移到新任务或已有任务。 |
| POST /api/tasks/{id}/merge | 传 target 和 expectedTaskVersion，把任务的全部会话并入目标任务。 |
| GET /api/assignments/{id}/locate | 返回派发当前所属的 taskId。 |
| POST /api/assignments/{id}/cancel | 空 JSON 对象，取消排队派发。 |
| POST /api/assignments/{id}/approvals/{requestId} | 回复工具审批，见[工具审批](in-session-tool-approval.md)。 |
| POST /api/assignments/{id}/elicitations/{requestId} | 回复提问表单，action 为 `accept`、`decline` 或 `cancel`，accept 附 content。返回 202。 |
| POST /api/tasks/{id}/assignments/{assignmentId}/review | 对已交付派发发起独立审稿，需绑定工作机，返回 201。 |
| POST /api/tasks/{id}/assignments/{assignmentId}/verdict | 保存裁决，verdict 为 `accepted`、`revised`、`rejected` 或 `review_dismissed`，需绑定工作机。 |
| GET /api/tasks/{id}/assignments/{assignmentId}/material | 读取派发的固定材料。 |
| GET /api/tasks/{id}/results/{resultId}/material-candidates | 列出可随结果交接的差异材料。 |
| GET /api/tasks/{id}/results/{resultId}/artifacts、/artifacts/content | 列出结果提到的文件，或按 source 预览内容。 |
| GET /api/tasks/{id}/assignments/{assignmentId}/context | 读取派发冻结的上下文。 |
| POST /api/context/preview | 传派发入口 target 和 input，预览将发送的上下文，view 为 `full` 或 `summary`。 |
| GET /api/sessions/preview、/api/sessions/telemetry | 按 projectId、toolId、sessionId 读取 Windrose 记录的会话预览，或用量与占用状态。 |
| GET /api/projects/{id}/files | 按 q 补全文件引用。浏览项目外文件需要项目管理权限。 |
| POST /api/projects/{id}/input-images | 上传 PNG 或 JPEG 截图，附 name，上限 768 KiB。 |
| GET /api/projects/{id}/directory、/document | 按 path 列出目录，或读取最大 1 MiB 的 UTF-8 Markdown 文件。 |
| GET /api/projects/{id}/changes、/changes/file | 读取 Git 改动列表，或单个文件的差异。 |
| GET /api/tools/{id}/auth，POST /api/tools/{id}/auth/login、/logout、/cancel | 查看和操作工具认证，仅限已授权的本机页面。 |
| POST、DELETE /api/local-approval/challenge/{id}，POST /api/local-approval/challenge，DELETE /api/local-approval | 提交确认码或取消申请，发起授权，撤销授权。仅限本机。 |
| GET /api/memory/overview、/git、/files、/file、/changelog、/evidence | 读取记忆概况、记忆库 Git 状态、文件、变更记录和证据。 |
| POST /api/memory/file、/changelog/{id}/revert、/dream | 保存记忆文件、撤回变更、请求后台整编。远端写入受 `memory.remoteWrites` 控制。 |
| GET /api/pa/events、/mandates/{id}、/organize/proposals | 读取 PA 对话与状态、委托和整理建议。 |
| POST /api/pa/inputs、/standing、/chat/clear、/attention/dismiss、/grants/{id}/revoke、/mandates/{id}/control、/mandates/{id}/links、/actions/{id}/preview、/actions/{id}/decision | PA 对话、授权、委托和派发确认。 |
| POST /api/pa/organize/run、/organize/proposals/{id}/decide | 运行任务整理，确认或拒绝建议。 |
| POST /api/pa/attention/device | 设置当前设备是否接收 PA 提醒，仅限本机。 |
| GET /api/push，POST /api/push/subscriptions、/subscriptions/revoke | 查看、登记和撤销推送设备。 |
| GET /api/remote-workstations | 列出本机可连接的远端工作机，仅限本机。 |
| GET、POST /api/remote-pairing | 查看和操作本机的远端绑定申请，仅限本机。 |

## 工作机状态与存储

- **tasks** 保存任务 ID、项目、原始目标和创建时间。工作目录来自目标工作机的项目登记，工具命令来自本机配置。
- **assignments** 保存任务、工具、指令、所选来源、状态、启动身份、错误及核对说明。成功派发保存会话 ID，供下一次续聊。已有数据库升级后可继续查询旧派发，能否选回旧会话取决于工具的会话列表。一次派发最多启动一次；用户需要再执行时创建新派发。重启不能让已发出的命令再次排队。
- **assignment_sessions** 保存续聊请求的会话 ID、成功确认的会话 ID、来源派发和项目与工具配置的作用域。部署升级时创建该表，已有派发和回执可照常读取。
- **results** 保存结果 ID、唯一的派发 ID 和不可变文字正文。只有已发布结果可被引用。截断内容、工具日志和错误信息归入诊断。
- **command_receipts** 以用户与请求标识为联合主键，保存摘要、HTTP 状态和响应。

调度器在 `BEGIN IMMEDIATE` 事务内领取最早可执行的派发，并将 `queued` 改为 `starting`。同一工具 ID 和原生会话 ID 的派发跨任务串行。其他会话可越过被阻塞的队首。服务在事务提交后启动工具进程。

续聊使用已保存的会话 ID 锁定目标。新开会话取得 ID 后，工作机先保存该 ID，再发送指令。恢复分叉和未确认可并行工具上的定点分叉，在拿到分支 ID 前锁定父会话，随后切换到分支；可并行工具（目前为 Claude 和 Codex）上的定点分叉在拿到分支 ID 前不锁定任何会话。重启时，已知会话 ID 的待核对派发继续占用该会话。

| 情形 | 状态和后续行为 |
|---|---|
| 工具启动并完成握手 | 创建或恢复会话，转 running，发送本次输入。 |
| 得到完整文字且确认执行结束 | 在同一事务插入结果、保存可用会话 ID、转 succeeded 并释放会话。启动失败、拒绝、需要原生交互或超时，确认执行停止后转 failed，保存具体原因。 |
| 手动停止派发 | 工作机确认停止后转 interrupted。无法确认停止时转 needs_check。 |
| 服务重启或执行连接异常 | 确认旧执行已停止后释放会话。非主动中断且结果未知时记为失败，可在总览找到并取回草稿。无法确认停止时转 needs_check，已知会话 ID 的后续消息继续等待。待核对记录不计入同时执行上限。 |
| 待核对派发 | 任务页可请求工作机停止旧执行，也可取回草稿。连续两次有效检查确认本轮进程已退出后才自动释放会话。自动核验遇到证据不足时，本机操作者可实际核对停止后记录结论。 |

启动恢复须在服务接收新派发前完成。临时数据库冲突只重试状态和结果的写入。若结果仍无法持久化，服务显式报告失败并退出，由重启后的恢复流程核对原派发。

停止旧执行使用 Node.js 26 的原生接口核对进程身份。工作机扫描所有用户的进程组和父子关系，仅对同用户进程读取执行标记。每轮核验遍历清单及原生身份中的相关关系，一次评估并保存阻塞证据与授权身份。已观察的换组或重挂成员和超时前收集的阻塞线索均须继续核对。只有归属明确且身份仍一致的同用户进程才允许逐个停止。Linux 和 WSL 2 优先使用 pidfd 发送信号。系统缺少 pidfd 接口时，与 macOS 一样在发送单个进程信号前立即复核身份，仍存在复核与信号之间的极小竞态。停止意图与请求回执在同一事务保存。单轮前台进程清理预算约 3 秒，每个进程成功接受 TERM 后独立获得至少 500 毫秒退出窗口，仍未退出才升级 KILL，未结束的核验交由后台退避处理。工具握手、模型和会话读取只核对其自身进程树及进程组。[停止与释放方案](execution-stop-plan.md)

工具以本机进程的方式执行，无法自动证明未被观察过且已脱组、不保留执行标记的进程或外部守护服务是否结束。本机操作者实际检查旧执行与写操作均已停止后，可使用「在本机确认已停止」。服务在后台停止操作结束后核验已知进程，即使全局扫描失败也会定点复核，发现仍有可确认的本轮进程时拒绝确认。此操作只记录核对结论并释放会话，不发送停止信号。

## ACP 执行与结果发布

按本机登记参数启动子进程，协商版本和认证，以项目为 cwd 创建会话，或按工具声明的能力使用 `session/resume`、`session/load` 恢复会话。列表只发现会话，加载历史时只将新 prompt 的输出归入本次结果。权限取自经验证的工具配置。握手或指定 cwd 均无法单独证明强制只读。支持的[工具审批](in-session-tool-approval.md)和提问表单在任务页处理，独立审稿中不提供。其余许可或输入请求会被拒绝或取消，并可能以“工具需要人工处理”结束本轮。从启动到会话设置应用完成使用可配置的有限超时。发送正文后，所有工具在 Windrose 内均不限时。交付后仍有后台工作时，最多再等待 `backgroundWorkTimeoutMs`，默认 1 小时。无法确认停止时进入 needs_check。[ACP 会话协议](https://agentclientprotocol.com/protocol/v1/session-setup)

选择已有会话时，列表和恢复都按记录中的工作目录核对归属。接受项目的规范路径、确认指向同一目录且路径中没有符号链接的大小写变体，以及配置中明确登记并通过校验的 `previousCwd`。目录发现可以跟随符号链接找到可登记的真实目录。工具无历史目录证据时，符号链接当前指向不能确定旧会话的归属。对 Hermes ACP 漏列的本地 ACP 会话，只读补查同配置目录里的会话元数据并应用相同的归属规则。实际恢复仍由 Hermes ACP 完成。

工具没有会话列表能力时，只能从已交付派发继续由 Windrose 在当前目录和工具作用域内为同一任务成功新开的会话。曾从外部导入的会话需要重新验证目录归属。

模型目录按需从工具读取，按模型查询强度时在临时会话中探测。Codex 与 DeepSeek Harness 使用工具公布的 ACP 会话配置选项。Hermes 0.22.3 使用其模型选择器和会话级推理命令。设置与派发正文分别处理。[ACP 会话配置](https://agentclientprotocol.com/protocol/v1/session-config-options)

按连接、会话和当前轮次归集消息。v1 按 prompt 结果判定，v2 结合插入回执、正文归属和前台状态判定。父级成功答复可先于子工作交付。此时派发仍为 `running`，`liveAssignments` 中保留 `parentDelivered`、`subagents` 及按入口过滤的 `approvals` 和 `elicitations`。请求按各自 requestId 结算。结束后子摘要与可见正文保存在 `processFeedback.subagents`，不恢复历史控制权限。连接丢失时保留已交付结果，未确认的子工作显示已断开。

每次派发沿用自己的工具连接，存在活跃子工作时继续保持该连接。工作机管理本轮进程组及可确认归属的子进程。已经脱离并重挂的进程和工具委托给外部守护进程的活动超出此进程检查的覆盖范围。传输中断且缺少协议终态时，保留原轮结果未知的诊断。工作机按进程清理结果决定是否释放会话。

## 最小回归用例

1. 混入工具日志和思考的多段答复只产生预期正文；取消、截断及空答复均不会产生可交接结果。
2. 同一任务有两份结果，交接较早一份仍收到其原文；其他任务的结果 ID 被拒绝。
3. 同一会话的派发跨任务保持顺序。第一条运行或待核对时，确认同会话后续派发仍排队，另一会话可以启动。工作机确认第一条已停止后，同会话队首只启动一次。
4. 回执提交后模拟断线；同键重试得到原派发，同键变更工具返回冲突。服务重启后，状态不明的命令不会重发。
5. 新浏览器从首页找到原任务及结果。断开访问入口期间，工作机可继续执行已受理的任务。
6. 一轮完成并退出工具进程后，直接续聊和从列表选择续聊均能读取原会话上下文。删除会话、目录不符或工具无法恢复时，派发报错且不会自动新开会话。历史消息重放不会混入本轮结果。
