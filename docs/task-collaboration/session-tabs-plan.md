# 会话标签栏方案

稿 3 · 分支 `feat/session-tabs` · 稿 1、稿 2 的审查意见与处理见文末

不打开协作图也能在任务的各个会话之间切换：对话区上方放一排会话标签；审稿并入被审的会话；点标签或协作图节点时，输入框同时切到该会话续聊。审稿会话的续聊（追问审稿人）不在本次范围，之后单独设计。

## 1. 与现有设计的差异

[V2 设计](../task-collaboration-design.md)中有两处规定，本方案需要修改：

- 「发送目标和阅读位置」一节：看分支、看审稿等操作只改变阅读位置。
- 第 165 行：派发输入区「不按阅读位置自动改发」。

修改后的规则：

- **点会话标签、点协作图中的节点**：阅读和发送目标一起切换（规则见第 4 节）。
- **其余跳转仍只改阅读位置**：正文里的来源、交接、同源协作、「请 X 审稿」等链接，协作图内的来源链接，审批提醒的定位，证据面板，浏览器前进后退。

另外两处一并修改：

- 原文中「审稿在正文中单独阅读」改为「审稿并入被审会话」。
- 原文第 41 行附近的「多条空键记录互相独立」改为：多条空键记录在阅读时合并为一个「待确认」分组，在协作图中仍各自是独立节点。以上修改在开发时同步写入设计文档。

## 2. 阅读分组

协作图的节点和边（`nodes`、`scopeFor`、`turns`、`incoming/outgoing`）不变，协作图仍把每次审稿显示为独立节点。阅读视图在此之上加一层分组：

| 派发 | 所属阅读分组 |
| --- | --- |
| 已确认会话的普通派发 | 该会话 |
| 审稿，来源派发可定位 | 来源派发所在的分组（来源也是审稿时继续向上找） |
| 审稿，来源不可定位（`missing`） | 「待确认」 |
| 尚未确认会话的普通派发（`type: "unassigned"`） | 「待确认」 |

- **「待确认」分组**：最多一个，放在最后，按任务顺序列出其中的派发。名称与协作图的「待确认会话」一致。
- **分组内顺序**：会话轮次按任务顺序排列，每条审稿插在被审轮次之后；同一轮有多条审稿时，按任务顺序排列。
- **分组之间的顺序**：按 `session.index` 排序，与输入框会话菜单一致。新确认的会话总是追加在末尾，已显示的标签不会移位。

### 接口

`buildCollaboration` 的变化：

- 新增 `groups`：`[{ key, session, entries }]`。每个分组的 `entries` 在构建时一次算好，渲染期间保持同一个数组。
- 新增 `groupFor(id)`。
- `entriesFor(id)` 改为返回 `groupFor(id)?.entries ?? []`。它只被阅读相关代码使用（`workstation-page.jsx:539`、`task-messages.jsx:66,76`），协作图内部不用。

### 正文读取层

正文读取层要同步改为分组语义（`task-messages.jsx`）：

- `:82` 判断 `target` 时，比较对象从 `scopeFor` 改为 `groupFor`。
- `:65-69` 的 `adjacent()` 取相邻派发时，改用 `entries.indexOf(entry)`，不再用 `turns`。

这样，组内正在执行的审稿会进入 `required`；返回时快照锚点落在内嵌审稿卡上，也能优先读取它的正文。

`selectedId` 的推导（`task-reading.jsx` 的 `readingTarget`）不变。从审批提醒、链接或 `#assignment-<审稿ID>` 打开审稿时，进入被审会话所在的分组，并定位到这张审稿卡片。

## 3. 标签栏

### 显示条件和位置

- 分组数 ≥ 2 时显示，替换 `CollaborationHeading`；只有一个分组时显示原来的「派发记录」标题。
- 标签栏放在滚动视口之外（任务标题区与 `MessageScroller.Root` 之间），不随正文滚走，也不遮挡以视口顶部为基准的阅读位置计算。
- 删除 `CollaborationHeading` 及其「当前发送目标 · …」一行，它们的作用由标签上的 ➤ 和「继续会话 N」承担。
- 「协作图」开关按钮留在原位。
- 实现时标签栏放进标题区已有的 `task-reading-actions` 行（与「返回原位置」「协作图」同行）。分组数 ≥ 2 时协作图入口本来就显示，这一行已经存在，标签栏出现不会新增一行，因此不需要调用 `reading.preserve()`。

### 标签内容

`[工具图标] 会话 N [状态符号]`，底部色条使用会话颜色（`data-tone`）。「待确认」标签用虚线框，显示「? 待确认 N」。

| 符号 | 条件 | 数据 |
| --- | --- | --- |
| 蓝色转圈 | 分组内有派发处于 `queued / starting / running`（含审稿） | `item.state` |
| 琥珀色数字 | 分组内待审批、待回答、待核对的合计；只有子 Agent 在等待时，显示不带数字的圆点 | `collaborationFeedback` 的 `countsById`，按组内派发 ID 求和 |
| 红色 `!` | 分组内最后一条普通派发为失败、中断或已取消 | `item.state`、`cancelledAt` |
| 紫色 ➤ | 该会话是输入框当前的发送目标 | `sessionsByTask.byAssignment.get(dispatchAssignmentId)` |
| 无 | 已完成、空闲 | — |

当前阅读的标签有底色和加粗色条，并带 `aria-selected="true"`。

### 详情（悬停或长按）

- **组件**：桌面和触屏共用 `@base-ui/react/popover`。触发器设 `openOnHover`，用于桌面悬停；触屏在 `pointerType === "touch"` 且按住 500ms 时打开同一个 Popover，之后抑制随后的 click，并阻止系统长按菜单。
- **内容**：
  - 会话名 · 工具名
  - 第 N 轮 · 最后一条派发的状态
  - 待处理说明（`collaborationActionLabel`）
  - 最近指令摘要
  - 来源关系（分组首个节点的 `parent` 边，例如「交接自 会话 1」）
  - 不可续聊时的原因
- 读屏用户通过 `aria-label`（会话名、工具名）和 `aria-description`（状态、待处理说明）获得同样的信息，不依赖图标或弹层。

### 溢出

- 标签栏横向滚动，两端渐隐。
- 当前标签变化时，直接修改滚动容器的 `scrollLeft`，把标签移进可见区，不调用 `scrollIntoView`。
- 在滚动事件和尺寸变化时，按各标签的 `offsetLeft` 与 `scrollLeft` 计算哪些标签在可见区外。若左侧或右侧被遮住的标签里有待处理事项，就在那一侧的渐隐处显示琥珀色圆点。
- 不做「⋯ N」溢出菜单（第 9 节说明原因）。

### 键盘

- 使用 `role="tablist"` / `role="tab"`，同一时刻只有一个标签可以用 Tab 键聚焦。
- 左右方向键、Home、End 只移动焦点；Enter 或空格才切换。
- 标签栏位于 `<main>` 内。`useTaskReading` 在 `main` 上监听 `keydown`，用来判断用户接管、放弃进行中的定位（`task-reading.jsx` 的 `stopWaiting`、`cancel`），所以这两个监听器要忽略来自 `[role=tablist]` 的方向键、Home、End。
- 切换后，焦点和现在点协作图节点一样移到正文中的目标卡片。每个标签有稳定的 `id`，切换时作为 `originId` 传入，浏览器后退时焦点会回到这个标签。

## 4. 点击时同步切换发送目标

### 入口

- 点标签：阅读目标是该分组最后一条普通派发；分组里只有审稿时（来源缺失的审稿归入「待确认」），取组内最后一条派发。
- 点协作图中的节点（`RailPoint` 主节点、「另有 N 个后续」中的节点、子 Agent 节点）：阅读目标是被点的那一条。发送目标按该派发所在的阅读分组确定：
  - 审稿节点：切到被审会话。
  - 子 Agent 节点：切到父派发所在的会话。
- 协作图内的来源链接（`SourceLink`）只切阅读，不切发送目标。

### 处理步骤

1. 调用 `navigateAssignment(id, { originId })` 切换阅读。
2. 在同一事件中按下表处理发送目标。

| 情况 | 输入框 |
| --- | --- |
| 分组会话已经是发送目标 | 不变 |
| 分组没有会话（待确认），或会话没有 `resumable` | 不变；详情里说明原因 |
| 输入框有不能丢的状态（见下方「判断条件」） | 不变；标签栏右侧显示「继续会话 N」 |
| `disableForms` 为真 | 不变 |
| 分组会话就是 `recentSessionKey`（最近会话），且 `waitingForRecent` 为空 | `setTransientSource(undefined)`，恢复自动跟随最近会话，与会话菜单的 `pickTaskSession` → `restoreRecentSession` 一致 |
| 其他可续聊的会话（包括最近会话后面还有派发在等待的情况） | `chooseSource({ assignmentId: session.resumable.item.assignmentId }, taskId, { focus: false })` |

判断条件——输入框有以下任一状态时，不自动切换：

- `taskRecovery`：从恢复记录里取回的派发草稿。切换会改写恢复记录的 `sessionMode`、`key`，结构化恢复的模型设置也会失效。
- `composerResultId`：交接或引用了某条结果。
- `dispatchForkId`：正在分叉。
- `draftReviewId`：正在带审稿意见修订。
- `chosenSessionMode !== "recent"`：用户在会话菜单里明确选了「新会话」或「已有会话」。

### 发送目标的其他规则

- 「可续聊」以 `session.resumable` 为准，与会话菜单相同。会话的最新一轮还在执行时，只要之前有已完成、可续聊的轮次，也可以切换，续聊消息会照现有逻辑排队。
- 草稿正文保留。`chooseSource` 里的 `setDraft(..., {})` 只合并字段、刷新 revision，不会清空正文（`composer-draft.js:31`）。
- `chooseSource` 增加 `{ focus }` 参数，默认为 `true`，现有调用的行为不变。

### 性能

- 切换发送目标会让输入框重新渲染，并重新挂载 `ModelPicker`；如果目标会话占用中，还会触发 `/api/queue/session` 查询。
- `chooseSource` 里的 `setDraft` 经 `DraftMap` 同步通知 `useSyncExternalStore` 订阅者，不能靠 `startTransition` 推迟。
- 先在同一事件中直接调用，用基准分开测「点标签」和「点协作图节点」两条路径。如果热切换 p50 超过 20 ms，就把整个 `chooseSource` 调用推迟到下一帧（`requestAnimationFrame`，执行前确认仍在同一任务）。

### 「继续会话 N」

以下三项同时满足时，在标签栏右侧显示：

- 当前阅读分组的会话有 `resumable`；
- 它不是当前的发送目标；
- `disableForms` 为假。

点击后调用 `chooseSource({ assignmentId })` 并聚焦输入框，与现在 `CollaborationHeading` 上的「继续此会话」行为相同。

## 5. 审稿在会话中的显示

审稿仍用现有的 `Assignment` 组件渲染，内容和各项操作不变。

### 视觉

- `article` 加上 `data-inline-review`，正文未加载时的占位 `article`（`task-messages.jsx:55-58`）也加，避免正文加载后缩进跳动。
- 整体缩进，左侧加一条竖线。

### 折叠

- 审稿结果正文（`DispatchMessages`，`conversation-assignment.jsx:135`）放进一个始终渲染、带固定 id（`review-body-<ID>`）的 `<details>`，摘要为「审稿原文」。
- 是否展开只在挂载时决定一次，之后不跟随状态变化，避免用户刚保存裁决时，正在读的原文被收起。
- 审稿满足下列任一条件时默认折叠，否则默认展开：
  - 审稿已被驳回（`item.verdict`）；
  - 已有修订派发（`projection.outgoing` 中有从这条审稿出发的 `revision` 边）；
  - 原派发已保存裁决（`reviewSource.item.verdict`），且裁决时间不早于这条审稿的完成时间（`verdict.updatedAt >= item.finishedAt`）；
  - 解析出的结论为 `PASS`。
- 执行中、失败的审稿一律展开。
- 阅读位置快照按文章内 `details` 的下标记录展开状态，这个 `details` 始终渲染，所以下标稳定。`restoreDetails` 只会展开、不会收起，所以离开前展开过的，返回后仍是展开的。

### 其他

- 被审轮次下方原有的「请 X 审稿」分支按钮保留，点击后跳到同一会话内的审稿卡片，不切换发送目标。
- 内嵌审稿可能在阅读位置上方持续输出内容。滚动锚定（`overflow-anchor` 和 `compensate`）要保证这时正文不跳动，见第 7 节第 8 条测试。

## 6. 改动文件

| 文件 | 内容 |
| --- | --- |
| `web/src/collaboration.js` | `groups`、`groupFor`；`entriesFor` 改为返回分组；标签状态汇总 `groupStatus` |
| `web/src/collaboration.test.js` | 新增：分组、排序、审稿归属、来源缺失的审稿、状态汇总。修改：`:27`、`:50` 原先断言 `entriesFor` 只返回单个节点，改为分组语义 |
| `web/src/task-messages.jsx` | `target` 判断和 `adjacent()` 改为分组语义；占位 article 加内嵌审稿标记 |
| `web/src/session-tabs.jsx`（新） | 标签栏、详情、长按、溢出提示 |
| `web/src/collaboration.css` | 标签栏和内嵌审稿的样式 |
| `web/src/collaboration.jsx` | 协作图会话节点点击时带上 `{ pickSession: true }`；删除 `CollaborationHeading` |
| `web/src/conversation-assignment.jsx` | 内嵌审稿的标记与折叠 |
| `web/src/workstation-page.jsx` | 标签栏放在滚动视口外；新增 `pickSessionFor(id)`；`chooseSource` 增加 `focus` 参数 |
| `docs/task-collaboration-design.md` | 按第 1 节修改 |
| `scripts/browser/session-tabs.spec.ts`（新） | 见第 7 节 |
| `scripts/browser/collaboration-optimization.spec.ts` | `#collaboration-heading` 的断言改为标签栏 |
| `scripts/browser/revision.spec.ts` | 原先靠「打开审稿」让原轮次卸载的用例，改为切到另一个会话标签 |
| `scripts/browser/collaboration.spec.ts` | 点审稿节点后 `.collaboration-branch` 的数量随内嵌显示调整 |
| `scripts/browser/benchmark-collaboration.ts` | 增加「点标签」路径，并分开计时阅读和发送目标的切换 |

## 7. 验证

### 单元测试（`node --test`）

- 分组：会话、审稿、来源缺失的审稿、待确认派发、来源本身也是审稿
- 分组内排序：审稿插在被审轮次之后
- 分组之间的顺序：按 `session.index`，晚确认的会话追加在末尾
- 状态汇总：执行中、待处理合计、失败、发送目标

### 浏览器测试

1. 两个会话加一条审稿，协作图收起：只显示两个标签。点会话 2 后，正文换成会话 2，输入框的发送目标变为会话 2，草稿正文保留；后退时焦点回到标签。
2. 打开 `#assignment-<审稿ID>`：选中被审会话的标签，审稿卡片出现在被审轮次之后。
3. 输入框处于交接状态，或在菜单中选了「新会话」时点标签：只切阅读，出现「继续会话 N」；点击后切换发送目标并聚焦输入框。
4. 点最近会话的标签：恢复为自动跟随最近会话。最近会话之后还有派发在等待时，点它则显式固定到这个会话，标签上出现 ➤。
5. 键盘：方向键只移动焦点，不切换；按 Enter 才切换。正文还在加载时按方向键，不会打断定位。
6. 窄视口：被遮住的标签里有待处理事项时，对应一侧出现琥珀色圆点。
7. 长按（模拟触屏）：显示详情，不触发切换。
8. 停在会话第 2 轮，上方第 1 轮的审稿持续输出：正文位置不跳动。
9. 点协作图的会话节点和审稿节点：发送目标切到对应会话。点协作图内的来源链接：发送目标不变。

### 回归与性能

- 全量运行 `pnpm test` 和 `pnpm test:browser`。
- 用[切换基准](switching-plan.md)的千轮组对比改动前后，热切换 p50 ≤ 20 ms、冷切换 p95 ≤ 60 ms 不得退化。

## 8. 不在范围

- 审稿会话续聊（追问审稿人）
- 标签快捷键
- 拖动标签排序、关闭标签
- 输入框会话菜单本身的改动

## 9. 稿 1 审查意见与处理

| 意见 | 处理 |
| --- | --- |
| 正文读取层仍按单个协作节点判断范围（阻塞） | 采纳。`entriesFor` 改为返回分组；`task-messages.jsx` 的 `target` 判断和 `adjacent()` 改为分组语义；分组数组构建时一次算好，保持稳定 |
| 「焦点留在标签上」与现有导航冲突 | 采纳。切换后焦点照常进入正文；标签作为 `originId` 传入，后退时焦点回到标签 |
| 「执行中不切换」与会话菜单不一致 | 采纳。统一以 `resumable` 为准 |
| 不自动切换的条件不完整，「最近会话」与菜单行为不同 | 采纳。`taskRecovery`、`chosenSessionMode !== "recent"` 也不自动切换；最近会话恢复为自动跟随 |
| 判断审稿「已处理」用错字段 | 采纳。同时看审稿和原派发的裁决；原派发的裁决只对它的最后一条审稿生效 |
| 折叠的对象写错，折叠实现有隐患 | 采纳。折叠对象改为 `DispatchMessages`；`details` 始终渲染、带固定 id；只在挂载时决定是否展开 |
| 标签栏会随正文滚走 | 采纳。放在滚动视口之外 |
| 阅读位置上方可能出现实时输出 | 采纳。增加第 8 条测试 |
| 遗漏了会坏掉的现有浏览器测试 | 采纳。列入第 6 节 |
| 协作图审稿节点、子 Agent 节点切到哪个会话没写 | 写明：按所在阅读分组切换（审稿节点切到被审会话，子 Agent 节点切到父会话）。这与之前和用户确认的「点审稿节点切到被审会话」一致，因此没有采纳审查给出的「只切阅读」建议 |
| 输入框重新渲染会计入切换耗时 | 采纳。用 `startTransition`；基准分开测量，超标时推迟切换 |
| 标签顺序会因会话确认中途变化 | 采纳。按 `session.index` 排序 |
| 设计文档第 165 行也冲突 | 采纳。列入第 1 节 |
| 小问题：标签跳到组内最后一条可能落在审稿上；占位 article 缺标记；「未归属」应改叫「待确认」；`taskRecovery?.handoff` 多余 | 全部采纳 |
| 简化：去掉「⋯ N」菜单和 IntersectionObserver | 采纳。改为在渐隐处显示待处理圆点。会话数一般很少，横向滚动已经够用 |
| 简化：悬停和长按共用一个 Popover | 采纳 |
| 简化：分组接口收敛 | 采纳。只新增 `groups` 和 `groupFor`，`entriesFor` 直接改为返回分组 |

## 10. 稿 2 复核意见与处理

| 意见 | 处理 |
| --- | --- |
| 最近会话后面还有派发在等待时，恢复自动跟随并不会选中这个会话 | 采纳。只有 `waitingForRecent` 为空时才恢复自动跟随，否则显式固定；测试 4 加入这个场景 |
| `startTransition` 推迟不了带草稿时的切换 | 采纳。去掉这个做法；先直接调用并实测，超标时把整个 `chooseSource` 推迟到下一帧 |
| 已有单元测试会坏；空键记录合并分组也是对设计的修改 | 采纳。列入第 6 节和第 1 节 |
| 标签栏上的方向键会中断进行中的定位 | 采纳。`main` 上的监听器忽略标签栏内的方向键、Home、End |
| 「原派发已保存裁决」可能把新审稿也误折叠 | 采纳。加上裁决时间不早于审稿完成时间的条件；修正展开状态稳定的理由 |
| 「待确认」分组可能只有审稿 | 采纳。没有普通派发时回退到组内最后一条派发 |
| 可选：标签栏首次出现时正文下移 | 实现时改为把标签栏放进已有的 `task-reading-actions` 行，分组数 ≥ 2 时这一行本来就在，不新增行高，无需 `reading.preserve()` |

## 11. 实现审查意见与处理

| 意见 | 处理 |
| --- | --- |
| 任务详情更新时，阅读锚点已补偿审稿的增高，审稿的 ResizeObserver 又补偿一次，正文跳走 | 采纳。所有锚点修正（详情更新、定位、Markdown 替换）之后都把审稿高度重新记为基线；测试 9 增加「审稿完成，由详情更新替换实时输出」一步。临时去掉修复后加日志复现了跳动（位移 −1872 px） |
| 「继续会话 N」出现时，右侧渐隐和待处理圆点画到了左边 | 采纳。渐隐移到只包住滚动区的 `.session-tabs-strip`；只在该侧确实溢出时显示 |
| 每次 DOM 变化都在整段对话里查一遍审稿卡片 | 采纳。只检查新增节点；有元素被移除时才清理断开的审稿 |
| 标签栏每次页面渲染都强制布局 | 采纳。布局 effect 只在当前标签、标签数或待处理标签变化时运行；各组状态按 `groups` 和反馈计数缓存 |
| 方向键停在某个标签后离开，再用 Tab 回来不落在当前标签 | 采纳。焦点离开标签栏时清除记录的位置 |
| 长按后没有点击跟随，下一次回车会被吞掉 | 采纳。`detail` 为 0 的键盘点击不受长按标记影响，每次点击都清除标记 |
| 在正文加载中按住标签会放弃正在进行的定位 | 采纳。标签栏内的 pointerdown、touchstart 不算接管阅读位置 |
| 「最后一条普通派发」的规则写了三份 | 部分采纳。`groupTarget` 和 `groupStatus` 合并为 `groupLatest`；`readingTarget` 处理的是原始派发数组，保持不变 |
| 取回草稿时，会话菜单里明确选的会话也会被直接替换，不再确认 | 不改。取回由用户主动发起，被替换的只是发送目标，正文和截图不会丢；给来源加标记会牵连来源比较和恢复记录 |
| 基准没有单独测点标签 | 不单独加。基准里跨会话点节点已经走 `pickSessionFor` → `chooseSource`，点标签调用的是同一个 `navigateAssignment(…, { pickSession: true })` |
| 标签没有 `aria-controls` 和 `tabpanel` | 不改，方案未要求 |

## 12. PR 审查意见与处理

| 意见 | 处理 |
| --- | --- |
| 最新一轮失败、输入框隐藏时，点非最新会话的标签会唤出输入框 | 采纳。输入框隐藏时点标签只切阅读；发送箭头也随输入框隐藏。「继续会话 N」仍可显式续聊 |
| 标签变宽（出现箭头、转圈、数字）时边缘提示不更新 | 采纳。ResizeObserver 同时观察标签列表 |
| 点标签会跳过「最近会话已变化」的确认 | 保持现状（用户确认）：点会话本身就是选择发送目标 |
| 选过「新会话」「已有会话」后，即使续上了任务会话，点标签也只切阅读 | 改（用户确认）：输入框已指向任务内的会话时，点标签恢复同步切换 |
| `existingTargetKey` 重复了输入框里的判断；`pendingAfterRecent` 每次渲染都扫描派发 | 采纳。只保留任务校验；改为点击时计算 |
| `revision.spec.ts` 用 `isVisible()` 决定分支 | 采纳。改为直接断言 |
