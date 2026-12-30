# 输入框与对话流开源方案调研

状态：选型调研，保留当时的依据，不描述现行实现。

日期：2026-12-02

## 选型建议

**产品约束已确认。同一任务内保留并行派发和跨工具交接。** 任务是聊天窗口的组织单位，每条派发独立更新、结束和停止。交接可引用已交付结果或原文选段。

**整个聊天窗口优先采用 shadcn/ui 新版 AI Elements 的组件方案，搭配 Windrose 自有的任务与派发状态。** 消息区用无样式的 `@shadcn/react/message-scroller` 做滚动，按需采用 `Message`、`Bubble` 和工具卡。输入区按新版 `Prompt Input` 组合 `Input Group`、`Attachment` 和菜单，接入现有原生文本输入与派发命令。这个方案覆盖两个区域，并允许未来增加状态卡、交接动作和输入扩展。[新版 Chat](https://ui.shadcn.com/docs/ai-elements/base/chat) · [无样式 Message Scroller](https://ui.shadcn.com/docs/react/message-scroller) · [Prompt Input](https://ui.shadcn.com/docs/ai-elements/base/prompt-input)

聊天窗口用 Windrose 的派发状态驱动，消息传输优先验证任务级 SSE。Vercel AI SDK UI 可评估为单条派发的输出协议与解析器。assistant-ui 留作未来独立单会话页面的候选。

本次核对工作区源码、官方文档和部分发布包源码。已核对 `@shadcn/react` 0.3.1 导出 `./message-scroller`，其 React peer 范围为 `>=19`，覆盖项目的 React 19.3.1。适配代码、浏览器表现和真机输入法待原型验证。[npm 包](https://www.npmjs.com/package/@shadcn/react/v/0.3.1)

## 对话流的组件边界

Windrose 的任务页按派发展示指令、实时预览、交付结果、证据和下一步动作。一个任务可以包含多个工具会话。同一会话串行，不同会话可并行，每条派发可独立停止。客户端按派发 ID 合并 `/status` 的实时预览，详情版本变化后重新读取持久记录，并让最终结果接替预览。请求受理未知时，以原幂等键核对回执。 [工作机接口规格](workstation-service.md) · [任务刷新与回执恢复](../web/src/workstation-page.jsx) · [派发状态合并](../web/src/dispatch-feedback-state.js)

| 层 | 本轮重构的取舍 |
| --- | --- |
| 派发与存储 | 工作机继续掌握任务、原生会话、执行状态、回执和交付。前端以 `assignmentId` 归属预览、终态和停止动作，以 `resultId` 保持链接和交接来源。 |
| 对话视图 | 以派发为一轮，投影指令、结果、状态、来源和可用动作。开源组件负责滚动、布局和可插拔内容，后续的进度、证据或审批卡由对应业务数据驱动。 |
| 输入与发送 | 输入值、选区与 `@文件` 交互通过明确接口接入。发送仍读取当前目标、工具、会话、草稿版本和附件，逐步替换展示与通用交互。 |

线程级运行状态可以汇总展示。每轮预览、终态和停止由 `assignmentId` 定位，发送权限按当前目标会话计算。请求提交和回执核对按原幂等键关联，返回 `201` 表示受理，工具完成后才有正式交付。结果链接和选段交接仍以 `resultId` 和原文偏移定位。选段将同一结果内各文本块的选择位置映射回原文偏移。若新增 Markdown 展示，先保留原文选段入口，再评估富渲染内容到原文的映射。 [选段与原文偏移](../web/src/result-selection.js)

## 对话流候选对比

| 方案 | 可复用的能力 | 定制成本与结论 |
| --- | --- | --- |
| AI Elements（shadcn/ui 新版） | `MessageScroller` 接收任意行和稳定 ID，负责滚动跟随、跳转与向前加载时的阅读位置。`Message` 和 `Prompt Input` 用通用组件组合正文、附件、按钮和菜单。 | **首选。** 按 `assignmentId` 放入完整派发卡，样式可沿用现有 CSS。应用负责输入规则、发送控制和卡片语义。整套 styled 示例需适配 shadcn 主题和样式，优先使用无样式滚动包与少量所需部件。旧站公告 2026 年 11 月底弃用，采用新版入口。[迁移公告](https://elements.ai-sdk.dev/) · [Scroller API](https://ui.shadcn.com/docs/react/message-scroller) · [Vite 安装](https://ui.shadcn.com/docs/installation/vite) |
| assistant-ui | `ExternalStoreRuntime` 通过 `messages`、`convertMessage`、`onNew` 接受自有后端和消息格式。可定制消息内容、附件、线程布局和输入。 | **备选。** `isRunning` 是线程级，`onCancel()` 针对当前运行且无派发 ID。已发布的 `@assistant-ui/core` 0.3.38 用末尾消息和线程运行状态推导默认状态与占位。显式消息状态和自定义逐轮按钮可保留并行视图，发送门控和草稿仍需接管。它更适合按原生会话提供独立聊天页的场景。[ExternalStoreRuntime](https://www.assistant-ui.com/docs/runtimes/custom/external-store) · [Composer](https://www.assistant-ui.com/docs/primitives/composer) · [发布包源码](https://registry.npmjs.org/@assistant-ui/core/-/core-0.3.38.tgz) |
| Vercel AI SDK UI | `useChat` 提供消息状态、`UIMessage.parts`、自定义 `ChatTransport`、流解析和重连入口。 | 单会话串行时可作为聊天运行时。单任务多派发时可单独评估输出协议和解析器。每个 Chat 暴露一套 `status` 和当前响应的停止入口，工作机仍需管理执行、幂等和回执。见下节的架构对比。[useChat](https://ai-sdk.dev/docs/reference/ai-sdk-ui/use-chat) · [自定义传输](https://ai-sdk.dev/docs/ai-sdk-ui/transport) · [断线恢复](https://ai-sdk.dev/docs/ai-sdk-ui/chatbot-resume-streams) |

### 三库组合

| 组合 | 判断 |
| --- | --- |
| 新版 AI Elements + Windrose 状态 | 推荐。消息区以派发为行，输入区以现有表单为提交入口。开源层只持有滚动和控件状态，回执、排队、恢复与交接走现有客户端。 |
| assistant-ui + 少量 AI Elements 展示 | 可以组合。若未来有单会话聊天页，可用 `ExternalStoreRuntime` 接入，使用 assistant-ui 的视口与输入，再补 `Attachment` 或工具卡。一个消息区由同一滚动原语管理，一个输入区由同一套发送与草稿状态驱动。 |
| Vercel AI SDK UI + AI Elements 或 assistant-ui | 单会话串行页可用 `useChat` 配 AI Elements 或 assistant-ui 的官方 AI SDK runtime。统一任务页可以用 AI Elements 渲染派发卡，按需用 `UIMessage` 解析单条派发的输出。派发状态继续按独立 ID 聚合。[AI Elements Chat](https://ui.shadcn.com/docs/ai-elements/base/chat) · [assistant-ui 的 AI SDK 接入](https://www.assistant-ui.com/docs/runtimes/ai-sdk/v7) |

## 消息流是否值得重做

在保留同一任务内跨工具交接、并行派发、独立停止，以及刷新后找回已受理任务的前提下，独立派发 ID 和持久幂等回执有产品价值。现有事务把派发写入与回执一起提交。响应丢失时，客户端可用原请求键确认是否受理，避免重复启动可能修改工作区的任务。受理回执可以放进流协议的首个事件，仍要区分提交结果与执行结果，并保持幂等语义。 [命令与回执](workstation-service.md#命令查询与文字交接) · [回执事务](../src/server/store.ts)

现有刷新机制属于实现选择。轮询模式下有运行预览时，客户端在一次读取结束后等待约 1 秒再发下一次请求。预览变化时发送该轮累计预览，结果版本变化时额外获取详情。这种快照方式简单，刷新与重连容易对齐。它会带来轮询等待、重复正文和两次读取间的合并逻辑。当前源码能证明这些机制，实际延迟和流量差异待测量。 [客户端刷新](../web/src/workstation-page.jsx) · [任务状态接口](../src/server/main.ts)

| 目标架构 | 能得到什么 | 取舍 |
| --- | --- | --- |
| 一个任务对应一个 `useChat` | 通用发送、流解析与重连接入最顺畅。 | 适合产品接受每个聊天页同一时间只有一条活跃响应。源码中每个 Chat 只有一个 `activeResponse`，实验队列按响应串行。自定义传输可以送多个派发的事件，合并多个运行、独立停止的状态仍由应用实现。[Chat 源码](https://github.com/vercel/ai/blob/main/packages/ai/src/ui/chat.ts) · [useChat](https://ai-sdk.dev/docs/reference/ai-sdk-ui/use-chat) |
| 每条派发独立流，用 AI SDK 解析输出 | 可复用 `UIMessage.parts` 对文本、工具调用和数据部件的解析。传输、发布时机和重连游标可按派发演进。 | 单独用 `readUIMessageStream` 即可评估解析收益。任务页仍汇总每条派发，工作机处理受理、排队、授权和停止。官方可恢复流也要求应用提供持久化和停止端点。[流读取](https://ai-sdk.dev/docs/ai-sdk-ui/reading-ui-message-streams) · [可恢复流](https://ai-sdk.dev/docs/ai-sdk-ui/chatbot-resume-streams) |
| 工作机持久派发 + 任务级事件订阅 | **重构首选。** 一条订阅按 `assignmentId` 推送多轮进度和状态。首次进入或断线后用快照重新对齐，服务端负责最终交付。 | 优先评估 SSE，先用带版本的状态或快照事件验证体验。需要精确续传时再补增量与游标。用远端入口和移动端检验代理缓冲、掉线恢复、收敛延迟和请求量，再决定是否替代现有轮询。 |

原型用同一组场景比较现有轮询与事件订阅。两个派发并行输出，独立停止一个，页面刷新后恢复另一个。再模拟工作机已受理但浏览器未收到响应，核对原键并确认只执行一次。只有当 `UIMessage` 解析明显简化输出部件时，再把它加到派发输出层。

## 值得吸收的 AI SDK 设计

| 设计 | 用在 Windrose 的方式 |
| --- | --- |
| 有类型的内容部件与稳定 ID | 借鉴 `UIMessage.parts`。一轮可展示正文、工具活动、审批、交付证据等不同内容。用 `assignmentId` 和部件 ID 更新对应卡片，例如同一个工具调用从执行中变为完成。沿用现有派发和结果表。工具适配器已经分别输出正文、活动和用量，首版可以投影这些字段。结构化展示保留结果原文和 `resultId`，选段与交接仍走原文偏移。[自定义流数据](https://ai-sdk.dev/docs/ai-sdk-ui/streaming-data) |
| 区分实时预览、持久交付和下游输入 | SDK 将只供当前 UI 消费的通知与消息历史区分，并把 UI 消息显式转换成模型输入。Windrose 可让连接提示或瞬时活动保持临时，让可交接证据与结果一起固化。后续派发只读取显式选中的结果或证据，保持已有交接边界。SDK 的普通 data part 进入消息对象，持久化仍由应用负责。[自定义流数据](https://ai-sdk.dev/docs/ai-sdk-ui/streaming-data) · [消息持久化](https://ai-sdk.dev/docs/ai-sdk-ui/chatbot-message-persistence) |
| 审批是独立的状态变化 | 借鉴等待审批、已回应、工具执行结果这几个状态及卡片交互。Windrose 已有会话内审批设计，当前适配器仍取消许可请求。沿既有设计让工作机按 `assignmentId` 和原 ACP 请求 ID 回答存活请求。批准回执表示收到决定，结果仍以 ACP 执行为准。审批期间其余派发继续更新。[工具审批](https://ai-sdk.dev/docs/ai-sdk-ui/chatbot-tool-usage#tool-execution-approval) · [现有设计](in-session-tool-approval.md) |
| 连接恢复与执行终态分别处理 | 借鉴可恢复流对刷新、断线和主动停止的区分。订阅恢复时先用版本化快照对齐。连接关闭时保持工作机执行，停止按钮显式操作对应派发。正式交付取工作机确认的终态。先验证快照恢复，确有逐事件续传需求再加游标。[断线恢复](https://ai-sdk.dev/docs/ai-sdk-ui/chatbot-resume-streams) |
| 可复现的流测试与分段计时 | 借鉴 `simulateReadableStream`，用现有受控执行器回放两轮交错输出、迟到事件、审批过期和快照恢复。沿用已有工具首字耗时，另测从提交到受理、排队到开始，以及摘要更新或首段正文何时在浏览器可见。用这些数据比较 SSE 和轮询。依赖 AI SDK 时可直接复用模拟流函数。[SDK 测试](https://ai-sdk.dev/docs/ai-sdk-core/testing) · [SDK 遥测](https://ai-sdk.dev/docs/ai-sdk-core/telemetry) |

**直接复用的候选。** 要输出标准 `UIMessage` 时，用 `createUIMessageStream` 构造单条派发的流，用 `readUIMessageStream` 解析。只有接收 SDK 格式的历史或客户端消息时才评估 `validateUIMessages`。任务级订阅可继续推送 Windrose 的派发事件。以一个同时包含正文与工具活动的派发比较适配量，确认复用解析器确实能省代码再加依赖。[流协议](https://ai-sdk.dev/docs/ai-sdk-ui/stream-protocol) · [流解析](https://ai-sdk.dev/docs/ai-sdk-ui/reading-ui-message-streams) · [服务端校验](https://ai-sdk.dev/docs/ai-sdk-ui/chatbot-message-persistence#validating-messages-on-the-server)

首个原型优先落在稳定部件 ID、预览与最终结果分开、快照恢复和可复现测试。输出平滑留待测到跳动后再处理。可借鉴 `smoothStream` 的只对文本节流、状态及时送达及 CJK 分词，原始正文、审批和停止更新保持现有语义。[smoothStream](https://ai-sdk.dev/docs/reference/ai-sdk-core/smooth-stream)

### 首批采用的部件

- **消息流**用 `MessageScroller.Item` 承载现有一轮派发，稳定键对应 `assignmentId`。预览、进度、错误、结果和操作在同一行更新。布局层可独立增加代码块、工具活动卡、交付证据卡。新版 `Queue` 示例表达 Agent 待办，派发队列 UI 按工作机状态与操作组装。[Scroller Item](https://ui.shadcn.com/docs/react/message-scroller#messagescrolleritem) · [Queue](https://ui.shadcn.com/docs/ai-elements/base/queue)
- **输入区**用现有 `form` 承接新布局，复用文本框样式、附件卡、菜单和工具栏。`@文件` 查询、选区、快捷键、IME、附件校验与草稿版本继续由 Windrose 管理。未来新增 `/` 命令或文件芯片时，按输入数据模型另选编辑内核。[Prompt Input](https://ui.shadcn.com/docs/ai-elements/base/prompt-input)

## 原型切片与验收

先用一个已有任务验证对话区。包含一条历史交付、两条并行派发，以及从旧结果选段发起交接。接入现有数据接口，用稳定 ID 渲染指令、预览和最终结果。继续使用现有输入框发送，先对比同一场景的阅读体验。随后挑一项输入扩展验证新增功能的实际改动量，例如带项目路径和移除操作的文件引用芯片。

- 阅读旧内容或展开证据时，新输出保持阅读位置。回到最新位置后继续跟随，预览切换正式结果时同一轮不重复、不闪空。
- 两条运行可独立更新、停止和显示结果。取消排队、停止执行、受理未知、取回草稿各走原有动作，刷新和迟到回执不造成重复派发。
- 选段交接的正文与原文偏移一致，历史链接可定位。新增进度卡只增加渲染与数据映射，仍走同一套派发和回执路径。
- 输入接入后比较手机键盘与中文组合输入、快捷键、`@文件`、草稿恢复、粘贴截图和切会话，保护文字、选区与当前派发目标。

先验证 `MessageScroller` 在当前滚动容器里能接住并行更新、历史定位和移动键盘布局。通过后接入输入布局，对照会话分栏和轮询回退、旧派发正文深链、iOS 键盘视口偏移用例。最终以实际替掉的滚动和 UI 代码、加入一种状态卡的改动范围、可访问性和关键行为回归作验收。 [会话与历史用例](../scripts/browser/conversation.spec.ts) · [移动视口用例](../scripts/browser/ui.spec.ts)

## 当前实现与替换边界

### 已经是原生编辑内核

指令输入使用非受控 `<textarea>`，带有 `required`、`maxLength`、草稿初值、组合输入事件和粘贴处理。选择区通过原生 `selectionStart`、`selectionEnd`、`setSelectionRange` 和 `setRangeText` 管理。 [输入组件](../web/src/composer-input.jsx)

这意味着“自研输入框”更准确地说是**原生文本控件 + 自研 composer 业务编排**，不是自研 `contentEditable` 编辑器。

### 自研代码承担的实际职责

- 文件引用：`@` 触发、中文边界字符、512 字符查询上限、150 ms 防抖、请求取消、目录继续下钻、选中后文本替换。 [文件引用与文本替换](../web/src/composer-input.jsx)
- 草稿：按任务或项目保存，支持恢复、跨目标移动和发送失败取回。 [输入草稿同步](../web/src/composer-input.jsx) · [草稿恢复](../web/src/dispatch-form.jsx) · [失败后取回派发](../web/src/workstation-page.jsx)
- 按键与 IME：Enter 发送、Shift/Alt+Enter 换行、Ctrl+Enter 插入换行、候选上下选择，并避开组合输入。 [按键与组合输入](../web/src/composer-input.jsx)
- 附件：图片粘贴、拖放、校验、缩放、文本文件预览插入；这些与编辑器内核无关，应留在业务层。
- 布局与无障碍：输入框与文件候选、模型设置共用浮层体系；候选使用 `listbox`、`option` 和 `aria-activedescendant`。 [文件候选与无障碍属性](../web/src/composer-input.jsx)

### 外部直接依赖原生 DOM 接口

替换并不只影响 `composer-input.jsx`：

- 提交通过 `FormData` 读取 `instruction`。 [派发表单](../web/src/dispatch-form.jsx)
- 空指令使用 `setCustomValidity` 和 `reportValidity`。 [派发校验](../web/src/dispatch-form.jsx)
- 草稿恢复等路径直接读写 `inputRef.current.value`，并依赖 `dataset.draftKey` 和原生 `form`。 [派发表单恢复](../web/src/dispatch-form.jsx) · [派发回执恢复](../web/src/workstation-page.jsx)
- 浏览器测试按可访问名称定位指令输入。默认续聊用例触发组合输入事件，派发浮层用例设置原生选择区并核对阅读位置，iOS 键盘用例验证视口布局。 [输入定位](../scripts/browser/helpers.ts) · [组合输入用例](../scripts/browser/dispatch.spec.ts) · [派发浮层与视口用例](../scripts/browser/ui.spec.ts)

因此，完整替换至少需要一层稳定的 composer adapter，而不是只换 JSX 标签。

## 候选对比

版本与发布时间来自 2026-12-02 查询的 npm 官方 registry；版本只表示核查时点，不代表已经验证兼容。

| 方案 | 核查版本与许可 | 能复用什么 | 与当前需求的主要差距 | 判断 |
| --- | --- | --- | --- | --- |
| 原生 `textarea` | 平台能力 | 文本编辑、选择区、表单校验、撤销、移动端和 IME 基础行为 | `@` 与 composer 业务仍由项目负责 | 默认保留 |
| `@rc-component/mentions` | 1.14.1，MIT；React >=16.9 | textarea、前缀搜索、异步候选、键盘导航、弹层、自动高度 | 插入格式、目录下钻、显式文件选择器、现有 ref/浮层/快捷键需要适配 | 轻量 POC 首选 |
| Lexical | 0.53.0，MIT；React >=18 | Plain Text、编辑器状态、历史、选区、typeahead/mentions 基础设施 | 从 textarea 改为 contentEditable 文档树；草稿、表单、序列化和 UI 都要接 | 富文本路线首选 |
| Tiptap | 3.35.1，MIT；React 17/18/19 | React 集成、ProseMirror 编辑能力、开源 Mention 扩展 | 完整文档模型和 ProseMirror 依赖；当前只需纯文本，能力明显超出 | 富文本备选 |
| Slate | 0.147.7，MIT；React >=18.2 | React 富文本模型、mentions 示例 | 官方仍标注 beta；mentions 是示例而非直接满足需求的 composer | 不为减少自研而引入 |
| CodeMirror 6 | view 6.44.2、autocomplete 6.20.4，MIT | 代码编辑、补全、移动端代码输入能力 | 产品定位是代码编辑器，不是聊天 composer；引入额外编辑语义 | 不匹配 |
| `react-mentions` | 4.4.10，BSD-3-Clause | 名称和功能最接近 textarea mentions | latest 发布于 2023-06-30；npm 声明的 GitHub 仓库本次访问为 404 | 不选 |

## 重点候选分析

### 1. `@rc-component/mentions`：最小迁移路线，但不是即插即用

官方 README 明确定位为“React mentions textarea”，提供前缀搜索、候选过滤、键盘导航、`onSearch`、`onSelect`、`autoSize` 和弹层配置。[官方 README](https://github.com/react-component/mentions/tree/f62b71a601d6065184d4a654870083bbf596ab56#readme)

优势：

- 保留 textarea 路线，不必引入富文本 schema 和 HTML/Markdown 序列化。
- 能接管当前 `mentionAtCaret`、候选高亮和上下键/Enter 选择等通用逻辑。
- 可以继续使用项目已有的异步文件搜索；`filterOption={false}` 可关闭本地过滤，由服务端候选负责。
- Ant Design 6.7.2 当前依赖同包的 `~1.14.1`，说明它有实际组件库使用方；这不等于 Windrose 场景已验证。[antd package.json](https://github.com/ant-design/ant-design/blob/master/package.json)

已确认的适配成本：

- 官方选择逻辑会写入 `prefix + option.value + split`。当前内联引用选中文件后会把 `@query` 替换为不带 `@` 的文件路径；目录选择还需保持 `@path/` 的继续查询语义。两者不同，必须 POC 验证，不能假设 `onSelect` 能任意控制插入结果。[选择实现](https://github.com/react-component/mentions/blob/f62b71a601d6065184d4a654870083bbf596ab56/src/Mentions.tsx)、[文本替换实现](https://github.com/react-component/mentions/blob/f62b71a601d6065184d4a654870083bbf596ab56/src/util.ts)
- 组件 `onSelect` 已被定义为“选中 mention”的回调，不再是原生 textarea 的选择区事件；现有光标移动关闭候选的逻辑需交给库或另接事件。
- ref 的 `nativeElement` 是根元素；直接暴露 textarea 的 `ref.textarea` 已标为 deprecated。当前大量 `inputRef.current.value`、校验和选择区访问需要封装，不能继续无约束使用。[ref 定义](https://github.com/react-component/mentions/blob/f62b71a601d6065184d4a654870083bbf596ab56/src/Mentions.tsx)
- 自带弹层基于 `@rc-component/trigger`，不是当前 `ComposerPopover`。必须重新验证移动端 `visualViewport`、页面滚动和锚点位置。
- 工具栏“引用项目文件”可在没有 `@` 时主动打开独立搜索框。库公开 API 主要围绕前缀触发；该模式可暂时保留现有实现，不必强塞进库。

结论：**如果换库目标是少维护 `@` 通用逻辑，这是最应该先试的候选；若 POC 为保持现有行为需要大量受控值重写，就立即停止。**

### 2. Lexical：需要富文档能力时优先

官方介绍明确覆盖“带 mentions 的纯文本输入”，核心维护文档树、选区与 DOM 同步，并处理 contentEditable 的浏览器差异；应用仍负责布局、菜单、样式和存储。[Lexical Introduction](https://lexical.dev/docs/intro)

优势：

- 与 React 19.3.1 的声明范围兼容：`@lexical/react` peer 为 React/React DOM >=18。[npm @lexical/react latest](https://registry.npmjs.org/@lexical%2Freact/latest)
- 能把文件路径从普通字符升级为结构化 MentionNode，后续可做高亮、芯片、元数据和更可靠的删除行为。
- 编辑器自带状态、命令和历史体系，适合长期扩展，而不是把越来越多状态继续堆在 DOM ref 上。

代价：

- 当前后端和草稿都消费纯字符串；必须定义文档到字符串的唯一序列化规则，尤其处理 `@` 是否保留、末尾换行、粘贴和恢复。
- 文件搜索、目录下钻、弹层内容和发送快捷键仍是项目代码。
- contentEditable 并不天然比 textarea 更少 IME 风险；需要重新做中文输入法、Android 和 iOS 实测。

结论：**有明确富文本路线图时选它；仅为“成熟”而换，没有足够收益。**

### 3. Tiptap：现成 Mention 更完整，但能力偏重

Tiptap 是基于 ProseMirror 的 headless 富文本编辑器；React 官方安装包括 `@tiptap/react`、`@tiptap/pm` 和 StarterKit。[React 安装](https://tiptap.dev/docs/editor/getting-started/install/react) Mention 扩展为开源，支持自定义触发字符、异步 items 和自定义 React 弹层。[Mention 文档](https://tiptap.dev/docs/editor/extensions/nodes/mention)

它比 Slate 更接近“有现成功能组件”，但当前没有粗体、标题、表格、协作等需求。使用它会同时引入文档 schema、ProseMirror 状态和纯文本导出适配；文件引用的项目特定行为仍需开发。

结论：如果未来需求是一般富文本，且团队更偏好 ProseMirror/Tiptap 生态，可与 Lexical 做同一 POC 对比；否则不优先。

## 不推荐项

- **Slate**：官方文档明确写着仍处于 beta，高级场景可能需要提交修复，API 仍可能 breaking change；mentions 官方提供的是示例源码。它与“交给成熟库减少维护”目标冲突。[Slate Introduction](https://docs.slatejs.org/)、[mentions 示例](https://github.com/ianstormtaylor/slate/blob/main/site/examples/ts/mentions.tsx)
- **CodeMirror 6**：官方定位是 Web 代码编辑器，自动补全能力很强，但当前不是代码输入场景。[CodeMirror 首页](https://codemirror.net/)、[自动补全示例](https://codemirror.net/examples/autocompletion/)
- **Draft.js**：官方仓库已于 2023-02-06 归档，不用于新实现。[facebookarchive/draft-js](https://github.com/facebookarchive/draft-js)
- **`react-mentions`**：不要把历史上常用等同于当前可维护。npm latest 为 4.4.10、发布于 2023-06-30，且声明的原仓库本次核查不可访问。[npm registry](https://registry.npmjs.org/react-mentions)

## 现有实现值得单独处理的风险

`replaceText` 在需要保留撤销历史时先调用 `document.execCommand("insertText")`，失败后退回 `setRangeText`。MDN 将 `execCommand` 标为 deprecated 和非标准，同时说明它保留 undo buffer，某些场景尚无等价替代。 [文本替换实现](../web/src/composer-input.jsx) · [MDN execCommand](https://developer.mozilla.org/en-US/docs/Web/API/Document/execCommand)

这支持“局部处理撤销问题”，但不构成整体换编辑器的充分理由：

- 如果实际问题就是 Ctrl+Enter 或文本插入后的撤销，可先定义跨浏览器预期并测试 fallback。
- 如果必须提供稳定、应用自定义的撤销栈，再比较库的历史能力；不要把迁移扩大为无关重写。

## 独立替换输入内核的验收门槛

### 按输入需求选型

输入内核的选型由实际要改善的交互决定：

1. 文本编辑/IME/撤销；
2. `@` 检测与候选；
3. 弹层与移动视口；
4. 草稿、恢复和提交。

只有第 2 类反复产生维护成本，才启动 `@rc-component/mentions` POC；只有明确需要结构化富文本，才启动 Lexical/Tiptap POC。

### 轻量 POC 必须保持的行为

- 中文拼音、日文等组合输入期间 Enter 不发送、不误选候选，组合结束后候选状态正确。
- Enter 发送；Shift/Alt+Enter 换行；Ctrl+Enter 插入换行；长按 Enter 不重复发送。
- `@` 中文边界、转义/普通邮件文本、跨行、光标移动、Esc、blur、目录下钻、无结果、请求失败和迟到响应。
- 选中文件后的最终纯文本与现格式逐字一致；64,000 字符上限不被绕过。
- 草稿恢复、项目切换、失败取回、发送清空和 IndexedDB 历史版本不丢字。
- 图片粘贴/拖放、文本文件插入与选择区位置不变。
- 320/390/768/1280 px、移动虚拟键盘、visualViewport 滚动/缩放下候选和发送按钮可用。
- 键盘和读屏的候选导航不弱于当前 ARIA 行为。

### POC 停止条件

- 为保持现有纯文本格式，需要在每次 `onChange` 后猜测并重写库生成文本。
- 必须依赖未公开 API 或长期维护 fork 才能完成目录下钻、IME 或快捷键。
- 为适配 `inputRef` 而在业务层散布容器查询或库内部 DOM 结构。
- 移动端 IME 或弹层验证不通过。

满足以上条件时，保留现有 textarea 比引入依赖更稳妥。

## 官方事实来源

- npm 包版本、许可、peer dependencies 与发布时间：
  - [@rc-component/mentions](https://registry.npmjs.org/@rc-component%2Fmentions)
  - [Lexical](https://registry.npmjs.org/lexical)、[@lexical/react](https://registry.npmjs.org/@lexical%2Freact)
  - [@tiptap/core](https://registry.npmjs.org/@tiptap%2Fcore)、[@tiptap/react](https://registry.npmjs.org/@tiptap%2Freact)、[@tiptap/extension-mention](https://registry.npmjs.org/@tiptap%2Fextension-mention)
  - [Slate](https://registry.npmjs.org/slate)、[slate-react](https://registry.npmjs.org/slate-react)
  - [@codemirror/view](https://registry.npmjs.org/@codemirror%2Fview)、[@codemirror/autocomplete](https://registry.npmjs.org/@codemirror%2Fautocomplete)
  - [react-mentions](https://registry.npmjs.org/react-mentions)
- 原生 textarea 的标准化选择区、长度和表单能力：[WHATWG HTML Standard](https://html.spec.whatwg.org/multipage/form-elements.html#the-textarea-element)
- 项目事实：上述本地文件与行号来自当前工作区，未对实现行为做额外推断或真机验收。
