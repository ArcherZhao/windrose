# 工具活动详情与连续活动折叠方案

状态：已实现（`d90f8ca`）。文中「现在」指改造前。

现在过程消息里的工具活动只显示「执行命令已完成」这类动作和状态，看不出具体做了什么，而且每轮最多只记 64 条活动。本方案做三件事：

- 每条活动带上工具给出的标题，例如命令原文、读取的文件。
- 连续的工具活动折叠成一行，只显示最新一条，展开后新活动在展开区里实时追加。
- 去掉 64 条活动和 128 个消息片段的上限，为此把实时推送改成增量，把已完成轮次的过程片段改成按需加载。
- 任务页的实时更新只走服务端推流，删除状态轮询。

## 现状

**活动只保留动作和状态**

- 工具通过 ACP 发来 `title`、`rawInput`、`locations`、`content`，Windrose 只保留 `kind` 和 `status`，另补一个时间。v1 的活动来自 `tool_call` 和 `tool_call_update`；v2 协议没有 `tool_call`，新调用和后续变化都走 `tool_call_update`。 [活动结构](../src/tools/tool-activity.ts) · [v2 解析](../src/tools/acp-v2-updates.ts) · [子会话解析](../src/tools/session-observations.ts)
- 前端按 `kind` 查表显示动作名，再拼接状态和时间。子会话列表已经尝试读 `activity.title`，但这个字段从没被填过。 [主会话展示](../web/src/dispatch-messages.jsx) · [子会话展示](../web/src/dispatch-feedback.jsx)

**上限从哪来**

- 每轮最多 64 条活动（`toolActivityLimit`），所有消息片段（正文、思考、活动等）合计最多 128 个（`livePartLimit`）。超出后不再写入新片段。让 `live.activity` 也停住的是 v1、v2 跟踪器的 64 条上限：撞到 128 个片段上限时，`appendLiveActivity` 仍会更新 `live.activity`。开启思考的工具常常一条思考、一条活动交替出现，所以实际上大约 64 次工具调用后两个上限会同时碰到。 [实时片段](../src/server/dispatch-runtime.ts)
- 这两个上限防的是体积问题：
  - **实时推送是整包重发**：默认的实时更新走轮询（任务事件流 `taskEvents` 默认关闭），有运行中派发时每秒请求一次 `/api/tasks/:id/status`（其他情况 2.5 秒或 12 秒，出错后 4.5 秒重试），只要片段有变化就返回这一轮的全部片段。开启事件流后同样每帧整包发送，前端单个事件上限 1MB（按字符计），超出时解析器报错并断开连接，重连后首帧照样超限，会反复重连。 [轮询](../web/src/workstation-task-reads.js) · [事件流服务端](../src/server/main.ts) · [事件流前端](../web/src/task-event-stream.js)
  - **存储占用加载额度**：完成后整轮过程存进 `assignment_metrics.process_feedback`，它的大小计入任务页一次加载的 256KB 正文额度。 [正文读取](../src/server/store.ts)
- 子会话每个最多 128 条活动，所有子会话快照合计最多 1024 条，这次不改，见「不在本次范围」。

**可以照搬的已有机制**

- 远程中转已经为事件流开了逐帧转发的路由（`remote-workstations.ts` 的 `taskEventsPath`）。前端在页面隐藏时会主动断开事件流，回到前台再重连。
- 事件流对子会话已经按订阅者做了去重，并且只保留每个订阅者最新的一帧，在真正发送时才做投影。所以按订阅者记住“上次发到哪个修订号”是可靠的。
- 服务端没有地方读存储里的过程片段：PA 结果、产物识别只读 `subagents`、`background`、`truncated`。所以片段可以单独拆出来。

**适配器发来的标题**（已核对源码）

| 工具 | 执行命令 | 其他动作 |
|---|---|---|
| Claude（claude-agent-acp 0.118.1） | 命令原文 | `Read <路径>`、等价的 grep 命令行、编辑的文件等 |
| Codex（codex-acp 2.16.1） | 去掉 shell 外壳的命令原文 | `cat`、`rg`、`ls` 这类命令会被识别成读取、搜索、列目录，标题如 `List files in '<路径>'`；MCP 调用的标题是工具名 |
| Antigravity | 闭源，需要实测 | 同左 |

## 方案

### 一、补充活动标题

**读取规则**

- `ToolActivity` 增加可选字段 `title`。
- v1 从 `tool_call` 和 `tool_call_update` 读取。v2 从 `tool_call_update` 读取，并按 v2 规范处理：省略表示不变，`null` 表示清空，字符串表示替换。`tool_call_content_chunk` 不带标题，不影响已有标题。
- 子会话解析现在只在 `status` 或 `kind` 变化时才更新活动，标题需要单独加一个分支。

**规范化**

- 换行、控制字符和双向文本控制符（U+202A–202E、U+2066–2069）换成空格。最后一类可以让命令显示成反方向，造成误导。
- 连续空白合并成一个，去掉首尾空白。
- 最多保留 200 个字符，超出的末尾加「…」。片段移出正文加载额度后（见第三节），不用再为额度压缩标题长度。
- 子会话快照里所有标题合计最多 64KB，超出部分的活动不带标题，显示动作名。子会话仍然整包推送、仍然计入正文额度，快照最多 1024 条活动，不设预算的话单个事件可能超过上限。
- 没有标题时不加这个字段，界面沿用现有的动作名。

**推送与进度**

- 只有标题变化时也推送活动更新。现有的执行进度判断只看新调用和状态变化，保持不变，所以只改标题不影响无进展提醒。
- 每次推送都会刷新 `at`，因此只改标题也会让显示的时间跳到这次更新的时刻。这一版接受。
- 事件流校验增加「`title` 必须是字符串，可以省略」。
- 标题只用于展示。核对过 PA 进度摘要、产物识别和记忆提取，它们都不读活动，不需要改。

只补标题，不保存 `rawInput`、`locations`、命令输出。两个主力适配器的命令标题已经是命令原文，足以回答“执行了什么”；其余字段体积更大、格式因工具而异，等实际用下来确实不够再加。

### 二、连续活动折叠

**分组规则**

- 组从第一条活动开始，到最后一条活动结束。夹在两条活动之间的思考过程归入组内；组前和组后的思考过程留在组外照常显示，这样运行中正在输出的最新思考不会被折叠藏起来。
- 打断分组的片段：正文消息（实时的 `text` 和落盘的 `result-text`），以及提示、上下文压缩、中途纠偏。内容为空的正文片段不打断。
- 所有动作类型都参与分组。
- 只有一条活动时不折叠，照常显示。

**折叠与展开**

- 折叠时只显示一行：最新一条活动的动作、标题、状态和时间，随新活动和状态变化滚动更新，不显示条数或失败数。
- 展开后按顺序列出组内所有活动和中间的思考过程，每条活动显示动作、标题、状态和时间。运行中有新活动时追加到展开区末尾，已有活动的状态就地更新。
- 展开状态以组内第一条活动的 id 为键，组变长时不会被收起。v2 消息修订把正文改空或改成非空，导致两组合并或拆分时，后一组的展开状态会重置，这一版接受。
- 去掉上限后一组可能有上千条活动，展开区限制高度，超出后在区内滚动。用户停在底部时跟随新活动，向上翻看时保持当前位置。

**实现位置**

分组在 `renderMessageParts` 内部完成，也就是在 `deliveredTimeline` 之后。`deliveredTimeline` 要逐个识别活动片段来决定能否穿插显示，必须仍然拿到原始片段。运行中的过程、已完成轮次的「过程消息」、过程和正式结果穿插显示，都经过这一处，行为一致。

**适用范围**

- 子会话和父会话后续工作的活动列表（都走 `SubagentBranch`）本身就是连续活动，用同一个折叠组件显示。
- 改动前存下的历史记录没有标题，仍然会折叠，只是每条显示动作名。

**展示细节**

- 折叠组用原生 `details` / `summary` 实现。`role="status"` 放在折叠行里的文字容器上，不放在可点击的元素上。展开区里的各条不再逐条播报。
- 标题单行显示，超出宽度用省略号，悬停显示全文。
- 折叠组和组内每条活动都保留 `data-activity-id`。`result-selection.js` 靠这个属性阻止选中正文时跨过活动。
- 展开区只在打开时渲染组内条目，收起时只渲染折叠行。

### 三、去掉活动和片段的条数上限

**实时片段**

- 删除 `toolActivityLimit` 和 `livePartLimit`。v1 跟踪器、v2 解析和运行时不再按条数截断活动；正文和思考继续用各自已有的字节预算（24KB、8KB），提示、压缩、纠偏继续用各自已有的条数上限。
- 正文或思考的预算用完后，不再为新消息创建空片段，新消息 id 也不再记入 `messageEdits`。原来这张表的条数是靠 128 个片段的上限间接限制的，每条最多存 24KB 或 8KB 的隐藏文本。正文和思考分开处理：不能复用现有的 `messageEditsOmitted`，它会把整条派发标成 `truncated`，思考预算用完时会让界面误显示「预览已截断」，落盘后 PA 结果也会读到这个标记。思考预算用完时只跳过新消息，不动 `truncated`；正文预算用完时本来就已经是截断状态。
- 防跑飞保护线按任务计：同一任务所有运行中派发的实时片段合计最多 4MB。正常任务碰不到；碰到后按现有方式处理：不再写入新片段、显示「工具活动已截断」，但 `live.activity` 继续更新，折叠行仍然滚动。按任务计是因为首帧会带上同一任务所有派发的片段。跟踪器里按调用 id 记的状态表也设同样量级的保护（例如 2 万个 id），防止内存无限增长。
- `appendLiveActivity` 现在每次都对全部片段做 `findIndex` 和 `filter`，条数多了以后接近平方复杂度。改成维护一张 id 到位置的索引。

**实时更新只走服务端推流**

任务页的实时更新不再轮询，只用任务事件流。不做旧页面兼容。

- **默认开启事件流**：删除 `taskEvents` 配置项和前端的 `live=poll` 参数，事件流始终开启。
- **删除状态轮询**：删除 `/api/tasks/:id/status` 接口，以及它的 `liveParts`、`liveRevisions`、`liveSubagents` 参数和只发预览文本的旧格式（服务端 `LiveProjection` 的 `legacy`、前端 `dispatch-messages.jsx` 里的 `preview` 兜底）。前端删除 `workstation-task-reads.js` 里的定时状态轮询。网页里只有任务页用这个接口；远程中转白名单（`remote-workstations.ts`）里的这条路由一并删除，测试和冒烟脚本的改动见「改动位置」。
- **轮询原来顺带做的事改由事件流完成**：
  - 详情读取：轮询循环现在负责以下详情读取，都要保留，只是不再定时：
    - 打开任务时的首次读取。
    - 本页操作后 `taskDetailRevision` 变化触发的重读（如分叉、移动会话后的刷新）。
    - `wakeTaskPoll` 的十来个调用点：派发、停止、审批、改名等操作完成后立即查一次（`workstation-page.jsx`、`workstation-commands.js`），以及「重试同步」按钮。保留一个“立即重读详情”的唤醒函数接住这些调用；「重试同步」改成重连事件流并重读详情。
    - 事件帧里 `version` 或 `resumeRevision` 变化触发的重读。
    - 读取失败时沿用现在的错误提示，并按退避间隔重试，不能等到下一次版本变化才重读。
  - 账号提醒 `accountAlerts`：现在只在轮询响应里有，加进事件帧。
  - **兜住没有主动通知的变化**：任务版本由数据库触发器维护，派发、会话、结果、指标、记忆项目、审稿、裁定这 7 张表的任何写入都会让版本加一（`storage/sqlite.ts`）。但事件流只在代码显式调用 `notifyTaskEvent` 时才推送。现在即使开着事件流，前端也每 12 秒轮询一次状态，没调用通知的写入靠它补上。去掉轮询后改为服务端兜底：对有订阅者的任务，每 2 秒比较一次任务版本、续接能力 `resumeRevision` 和账号提醒，任何一项变了就调用 `notifyTaskEvent` 推送，复用它现有的 80ms 合并和任务删除时断开订阅的逻辑。续接能力是按工具握手结果在内存里算的，不在数据库里，触发器管不到，必须单独比较。这次检查包括任务状态查询、任务用到的工具列表和续接能力计算，开销按任务算，不随打开的页面数增加。
  - **被拒工具的重新探测**：`/status` 每次会先调用 `refreshDeniedResumeAccess`，重新探测之前握手被拒的工具，这是派发之外唯一的调用点。删掉 `/status` 后，改由上面的兜底检查按工具状态缓存的有效期（`toolStatusTtlMs`）调用。
- **断线处理**：事件流断开或连接失败时，不再退回轮询，而是标记实时内容可能滞后（沿用现有的「连接中断，当前内容可能滞后」），按现有的退避间隔（2 秒起、翻倍、最长 30 秒）重连。重连成功后首帧是完整快照，并补读一次详情。
- **错误处理搬到事件流**：现在事件流遇到 401、403、404、410、501 会永久停止重试、交给轮询，由轮询的错误分支处理登录失效、工作机连接丢失、任务不存在等情况（`isWorkstationAccessLost`、`setNeedsLogin`、`clearMissingTask`）。去掉轮询后，这些分支要接到事件流的连接错误上：登录或权限失效时提示重新登录或连接错误，任务不存在时清理任务，其余错误按上面的退避重连。
  - 判断“任务不存在”只认 `isMissingTask`，即 404 且错误码为 `TASK_NOT_FOUND`，不能把所有 404 都当成任务已删除。未升级的旧版工作机没有注册事件流路由，会返回 Fastify 默认的 404（没有错误码，工作机也没有自定义 404 处理）；经中转时这个响应同样带工作机来源标记。这种情况提示“该工作机不支持实时更新，请升级”，停止重试，不清理任务。
- **需要注意的风险**：
  - 本机工作机是 HTTP/1.1，浏览器对同一地址最多同时开 6 个连接。每个可见的任务页占一个长连接；后台标签页会断开事件流，所以只有同时开很多个可见窗口时才可能占满。在本机侧栏查看远程工作机的任务时，请求经本机后端转发，同样占用 localhost 的连接名额。真碰到占满时，优先让同一浏览器的多个标签页共用一条事件流，而不是给本机上 HTTPS 和 HTTP/2。
  - 远程访问要经过 ECS 上的 Nginx 和网关，它们必须对事件流关闭缓冲、逐帧转发。仓库里的中转代码已经支持，但线上 Nginx 配置不在仓库里，需要实测确认。
- **订阅者总数上限**：工作机最多同时接受 64 个事件流订阅，超出时返回 503 和 `Retry-After: 5`。以前超限还能退回轮询，现在超限的页面会没有实时更新，只能按 `Retry-After` 等待重连。正常使用碰不到，写进风险说明。
- **订阅者积压**：现在一个订阅者积压超过 8 个结束帧会被关闭（`maximumPendingFrames`），前端会自动重连，行为不变。

**增量推送**

- 运行时给每个片段记一个内部修订号，即它最后一次变化时的 `partsRevision`。修订号存成和 `live.parts` 平行的数组，不挂在片段对象上，这样输出帧和落盘时不用逐个复制、剥字段，也不会误写进数据库。已核对所有修改片段的地方：只有追加和按位置替换，没有删除和重排；v2 重算预览时，没变的片段返回原对象，可以据此只给变化的片段升修订号。所以可以按位置打补丁。
- 事件流按订阅者记住每个派发上次发到的修订号，照现有的子会话去重来做：首帧和重连后发完整 `parts`；之后只发补丁 `partsPatch: { base, length, upserts: [{ index, part }] }`，`upserts` 是修订号大于 `base` 的片段。派发结束时的 `terminalAssignments` 也走同一套。现有的 `subagents=delta` 参数一并去掉，改成默认行为。
- 补丁和完整快照都发原始片段，包括内容为空的正文和思考片段，过滤空片段改到前端渲染时做，否则位置会对不上。
- 实现约束：帧里的片段数组要复制一份再放进去，因为 `live.parts` 会被原地追加和替换。
- 前端收到补丁时，本地 `partsRevision` 等于 `base` 才应用，按位置写入，再截断到 `length`。对不上时断开重连，拿完整快照。
- 前端事件上限从 1MB 提高到 8MB。按任务计的 4MB 保护线加上子会话快照，首帧在这个范围内。

**按需加载已完成轮次的过程片段**

- `assignment_metrics` 增加 `process_parts` 列，单独存 `parts`。`process_feedback` 保留其余字段，另存两个标记：
  - `hasProcess`：落盘时算出是否有可展示的过程内容，规则和前端现在的判断一致（`dispatch-messages.jsx` 的 `hasProcess`）：有活动、思考、提示等过程片段，或有未交付的正文片段，或带有 `truncated`、`activitiesTruncated`、`steersTruncated` 标记。只有 `result-text` 不算。只有子会话或后台结果的轮次也会落盘，但不该出现一个点开是空的「过程消息」。
  - `partsVersion`：每次写入时更新，供前端缓存判断是否过期。已交付但还有后台工作的派发会在后台工作期间反复写入过程。
- 正文额度只统计 `process_feedback`，片段不再挤占同屏能加载的轮次。
- 拆分统一在 store 里做，不放在运行时。写入 SQL 只有两处：`saveProcessFeedback` 的直接覆盖（后台停止时的 `stoppedFeedback` 和后台工作期间反复写入的 `queueFeedbackWrite` 都走它），以及 `finishMetrics` 的 `coalesce`。两处都改成同一条语句同时写两列，`coalesce` 的语义两列保持一致。
- 迁移把已有记录的 `parts` 移到新列，在一个事务里用 SQLite 的 JSON 函数完成，跳过 `json_valid` 不通过的行，避免一行坏数据导致启动失败。迁移时按同样的规则算出 `hasProcess`。
- 服务端读 `process_feedback` 的地方（PA 结果、产物识别、子会话通知）不读 `parts`，不受影响。非 compact 的任务详情会给每个派发返回 `processFeedback`，拆分后其中不再有 `parts`，片段统一走新接口。
- 新增 `GET /api/tasks/:id/assignments/:assignmentId/process-parts`，返回这一轮的片段和 `partsVersion`，权限检查和正文读取一致（`requireTrustedRead`）。远程中转只转发白名单里的路由，这条接口要加进 `remote-workstations.ts` 的 `workspaceRoutes.GET`，否则通过本机访问远程工作机时展开历史过程会失败。
- 前端：
  - 「过程消息」是否出现改为读 `hasProcess`，不再靠片段计算。
  - 用户展开「过程消息」时才请求片段，按派发和 `partsVersion` 缓存，加载中显示占位。
  - 收起状态下拿不到片段，无法判断过程能否和正式结果穿插显示，所以收起时一律直接显示正式结果；展开并加载后，能穿插就穿插，不能就沿用现有的「正式结果」分开显示。和现在相比，唯一的变化是：不能穿插的轮次在收起时不再显示「正式结果」这个小标题。

### 发布顺序

本机侧栏访问远程工作机时要经过 ECS 上的托管网关，网关按工作机导出的设备路由清单（`deviceWorkstationRoutes`）放行请求。这次清单有变化：加入 `process-parts`，删除 `/api/tasks/:id/status`。按仓库已有做法（`docs/workstation-service.md`、`docs/acp-session-and-handoff-plan.md`）：

1. 用 `node scripts/export-device-workstation-routes.ts` 导出新清单，核对托管网关的差异。
2. 先升级工作机，再用新清单重新构建并发布网关，最后发布网页。
3. 发布后验收本机侧栏访问远程工作机：实时更新正常，展开已完成轮次的「过程消息」能加载片段。

### 改动位置

- 后端：
  - `src/tools/tool-activity.ts`：类型、规范化、v1 跟踪，删除条数上限。
  - `src/tools/acp-v2-updates.ts`：读取标题，删除条数上限。
  - `src/tools/session-observations.ts`：标题分支、快照标题预算。
  - `src/server/dispatch-runtime.ts`：删除片段上限，加片段修订号、id 索引、按任务的保护线，补丁生成函数，落盘时计算 `hasProcess`。
  - `src/server/main.ts`：事件流补丁、帧里加 `accountAlerts`、删除 `taskEvents` 开关和 `/status` 接口，新的片段读取接口。
  - `docs/workstation-service.md`：更新接口表，删除 `/status` 和「任务级 SSE 默认关闭」的说明。
  - `src/server/task-event-stream.ts`、`src/server/remote-workstations.ts`：随开关删除做相应清理；中转白名单删除 `/api/tasks/:id/status`，加入 `process-parts`；事件流的转发路由不变。
  - `src/server/store.ts`：新列、迁移、两处写入 SQL 同时写两列、读取。
- 前端：
  - `web/src/task-event-stream.js`：校验标题和补丁，提高事件上限。
  - `web/src/workstation-task-reads.js`：删除状态轮询和回退逻辑，事件流成为唯一实时通道；版本变化时按需读详情；断线退避重连。
  - `web/src/dispatch-feedback-state.js`：应用补丁，修订号对不上时的处理。
  - `web/src/dispatch-messages.jsx`：标题展示、分组、折叠组件、按需加载片段。
  - `web/src/dispatch-feedback.jsx`：子会话和后续工作列表。
  - 对应样式。
- 测试和脚本中依赖轮询或事件流开关的部分要改写：
  - 调用或模拟 `/status`：`approval-location.spec.ts`、`collaboration-feedback.spec.ts`、`collaboration-identity.spec.ts`、`collaboration-optimization.spec.ts`、`collaboration.spec.ts`、`dispatch.spec.ts`、`session-features.spec.ts`、`reading-position.spec.ts`、`precise-reading-location.spec.ts`、`image-capability-cache.spec.ts`、`local-approval.spec.ts`、`notify-parent.spec.ts`、`ui.spec.ts`、`dispatch-diagnostics.test.ts`，冒烟脚本 `smoke-subagents.ts`、`smoke-background-work.ts`，基准脚本 `benchmark-collaboration.ts`、`collaboration-benchmark-probe.ts`。
  - 设置 `taskEvents` 或使用 `live=poll`：`tool-auth.spec.ts`、`task-lifecycle.spec.ts`、`session-tabs.spec.ts`、`compact-live-body.spec.ts`、`conversation.spec.ts`、`fixtures.ts`、`workbench-bench/conversation-fixture.mjs`、`session-move-http.test.ts`、`main.test.ts`（约 66 处）。
  - 配置校验：`service-config.ts` 里的 `taskEvents` 项一并删除。另外：`tool-activity.test.ts`、`acp-v2-updates.test.ts`、`session-observations.test.ts`、`acp-live-feedback.test.ts`、`main.test.ts`（事件流补丁、新接口、迁移），以及浏览器用例。`scripts/browser/conversation.spec.ts` 现在按 `[data-activity-id]` 计数和读文本，需要同步调整并补充折叠、展开和按需加载的用例；`collaboration-stream.spec.ts`、`compact-live-body.spec.ts`、`reading-position.spec.ts` 等十几个用例的模拟数据里带 `processFeedback.parts`，要改成新的结构。

## 不在本次范围

- 子会话的活动上限（每个 128 条、合计 1024 条）和子会话整包推送。子会话和主会话的数据结构不同，要去掉上限需要另做一套增量，可以等这次的机制稳定后再迁过去。
- 正文 24KB、思考 8KB 的实时预览预算。它们限制的是运行中预览，完整结果在结束后照常显示。

## 已确认的决定

1. 折叠行只显示最新一条活动并滚动更新，不显示「共 N 条」「失败 K 条」。
2. 所有动作类型都参与分组。
3. 思考过程不打断分组，展开后保留在原位置。
4. 敏感信息第一版只截断、不脱敏。
5. 去掉每轮 64 条活动的上限，配套做增量推送和过程片段按需加载。
6. 任务页实时更新只走服务端推流，删除状态轮询，不做旧页面兼容。
7. 新前端连接未升级的旧版工作机时没有实时内容，接受，不做兼容。

## 验收

- 标题：
  - 规范化：换行、双向控制符、超长截断、代理对边界。
  - v1 沿用标题；v2 省略、`null` 和字符串三种情况；content chunk 不清空标题。
  - 只改标题时推送更新，但不算执行进度。
  - 子会话标题超出 64KB 预算后不带标题。
- 分组：
  - 中间的思考过程归入组内，首尾的思考过程留在组外。
  - 正文、`result-text` 和提示会打断分组。
  - 单条活动不折叠。
  - 正文与过程穿插显示时分组正确。
- 去掉上限：
  - 500 次工具调用（思考与活动交替）全部写入片段，没有截断提示。
  - 超过 4MB 保护线后停止写入，`live.activity` 和折叠行继续更新。
  - 正文和思考预算用完后不再产生空片段，`messageEdits` 不再增长。
  - 同一任务两个派发同时运行时，保护线按两者合计生效。
- 增量推送：
  - 首帧是完整片段，之后只有补丁；状态更新和标题更新各自只带变化的片段。
  - v2 消息修订后补丁正确，前端结果与完整快照一致。
  - 修订号对不上时前端重连并恢复；两个订阅者各自的去重互不影响；派发结束帧正确。
- 去掉轮询：
  - 不配置任何开关时任务页即通过事件流实时更新，网络面板里没有 `/status` 请求。
  - 详情版本、续接能力和账号提醒变化都能通过事件帧及时反映；没有调用 `notifyTaskEvent` 的写入（例如只改指标或审稿）在 2 秒左右反映到页面。
  - 打开任务、本页分叉或移动会话后，详情照常读取和刷新。
  - 登录失效、工作机断开、任务被删除时，提示和跳转与现在一致。
  - 派发、停止、审批等操作完成后页面立即刷新；详情读取失败后按退避重试；「重试同步」能恢复。
  - 被拒工具恢复可用后，续接能力在兜底检查的周期内更新。
  - 思考预算用完、正文未满时，不显示「预览已截断」，落盘的 `truncated` 为假。
  - 断开工作机后显示「连接中断」，恢复后自动重连并补齐内容；页面切到后台再回来能恢复。
  - 现有的 `collaboration-stream.spec.ts` 等事件流用例全部通过，依赖轮询的用例改为事件流。
- 按需加载：
  - 迁移前后同一轮的过程显示一致；坏 JSON 的行被跳过，不影响启动；只有子会话或后台结果的轮次不出现空的「过程消息」。
  - 两处写入 SQL 覆盖的三种场景（正常结束的 `finishMetrics`、后台停止时的 `stoppedFeedback`、后台工作期间的反复写入）后两列都一致；后台工作期间的再次写入会让前端缓存失效。
  - 收起时不请求片段；展开后加载并正确分组、穿插。
  - 新接口的权限和正文读取一致。
  - 有大量活动的轮次不再挤占同屏加载的轮次。
- 浏览器用例：折叠行显示最新活动；展开后运行中新活动实时追加，展开状态保持，停在底部时跟随、向上翻时不跳；跨活动选中正文仍被阻止；已完成轮次展开「过程消息」时按需加载。
- 实测：Claude、Codex、Antigravity 各派发一次多命令任务，确认标题格式和上面的行为；再用一个超过 100 次工具调用的任务，确认全程没有截断，推送事件大小只随变化量增长。
- 远程配对：
  - 通过远程连接打开同一任务，确认补丁和大首帧能正常经过中转。
  - 通过本机侧栏打开远程工作机的任务，展开已完成轮次的「过程消息」，片段能加载，活动标题正常显示。
  - 打开未升级的旧版工作机上的任务，显示“不支持实时更新”，任务没有被当成已删除。
