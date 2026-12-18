# Windrose 工作台迁移 SolidJS 的成本与性能收益

2026-12-17 · 基于 `feature/model-options-cache` 的 `17f9111` 和当时未提交的本地改动。范围为浏览器工作台全部页面，含多机总览、任务页、派发、工具、记忆和 PWA。沿用服务端、ACP、SQLite 与现有接口。

## 结论

**建议先用 2–4 人日优化 React 总览，再决定是否投入 SolidJS。** 保持功能一致并移除 React 预计需 **45–78 人日**。本机总览卡片实验中，保留归档控件的 100 行列表仅一行变化，React 通过复用未变数据、稳定回调和 `memo`，同步更新时间从 4.20–4.73 ms 降至 0.20 ms。两框架都去掉归档控件、都复用未变数据后，SolidJS 每次比优化后的 React 少约 0.025 ms。现有证据支持先减少重复渲染，尚不足以支持整站重写。

SolidJS 仍有两个值得验证的方向。大量任务状态同时变化时，它的 DOM 绑定能进一步降低更新成本。彻底移除 React 也有机会缩小入口 JS。只迁一块 UI 会引入两套运行时，尤其当输入框和 Markdown 仍依赖 React 时，包体收益不能提前计入。

## 实测结果

### 总览任务卡片

从源码副本导出实际 [TaskCard](../web/src/workspace-overview.jsx#L280)，使用同一任务集重建快照，固定行序，在“正在启动”和“执行中”之间切换。计时包含快照对象构造、可选的相等性比较、同步更新与 DOM 提交。单位为毫秒/次，范围取正序和逆序两次实验各自的中位数。每次预热 5 批、采样 30 批，以批次总时间除以更新次数。每批校验行数和状态。细小差值只看量级。

**保留菜单的 React 对照**使用实际 [TaskListRow](../web/src/task-list-row.jsx#L46) 和 Base UI 下拉菜单。菜单关闭，归档操作用空回调，未测试打开菜单或执行归档。

| 仅首行状态变化 | 原组件 | 复用数据、稳定回调并用 memo |
| --- | ---: | ---: |
| 30 行 | 1.19–1.30 | 0.080–0.085 |
| 100 行 | 4.20–4.73 | 0.20 |
| 300 行 | 15.63–17.28 | 0.25–0.30 |

**跨框架对照**都关闭归档功能，保留任务链接、标题、状态、元信息和时间。React 走原组件的无操作分支。Solid 2 原型实现本场景的等价显示，复用日期格式化函数，以任务 ID 键控列表。两版都未测试真实导航、分组重排、离线提示或队列阻塞。

| 场景 | React 原组件 | React 复用数据 + memo | Solid 仅按 ID 键控 | Solid 键控 + 复用数据 |
| --- | ---: | ---: | ---: | ---: |
| 30 行改 1 行 | 0.134–0.142 | 0.017–0.020 | 0.080 | 0.008–0.009 |
| 100 行改 1 行 | 0.440–0.475 | 0.045–0.050 | 0.260–0.295 | 0.020–0.025 |
| 300 行改 1 行 | 1.325–1.425 | 0.113–0.125 | 0.781–0.806 | 0.063 |
| 100 行全部变化 | 0.495–0.505 | 0.503–0.510 | 0.310–0.323 | 0.323–0.330 |

[单机每个分区首批 30 条](../src/server/storage/workspace-queries.ts#L42)。100、300 行用于模拟多机或翻页后的压力，不能视为用户常态。单机总览有排队或活跃任务时通常约 4.5 秒刷新一次，空闲约 12 秒，[每台工作机独立调度](../web/src/workspace-overview.jsx#L145)。只有在更新恰逢输入或滚动时，主线程耗时才可能直接影响该次交互。带菜单的 300 行原组件一次同步刷新接近 60 Hz 的一帧预算，值得优先排查。**没有测带同等菜单的 Solid，不能将两张表跨列计算迁移收益。**

另用解压后的脚本重新构建，并通过仓库 Playwright 对原先在本机提供的测试页面复测。100 行改 1 行，带菜单的 React 原组件为 4.45–5.55 ms，优化版为 0.20–0.25 ms。去掉菜单并复用数据后 React 为 0.045 ms，Solid 为 0.020 ms。绝对耗时随运行批次波动，方向一致。

运行环境为 Apple M4 Pro、Chromium Headless 143.0.7499.4、Node 26.14、Vite 8.3.8 生产构建、React 19.3.1、SolidJS 与 @solidjs/web 2.0.5。Playwright 驱动独立页面，React 用 `flushSync`，Solid 用 `flush`。批内连续更新，批间等待动画帧。未计入网络、整页关联刷新、异步调度、后续布局与绘制。结果不代表 INP、FPS、真机或生产流量。组件对照使用固定字段的浅比较，生产实现还需覆盖字段删除、嵌套数据、工作机身份和权限变化。

### 对话与流式预览

在隔离页面挂载实际 [DispatchMessages](../web/src/dispatch-messages.jsx#L86)、[反馈存储](../web/src/dispatch-feedback.jsx#L11) 和 [Streamdown](../web/src/dispatch-markdown.jsx#L68)。待 Markdown 加载完成，每次只更新一条派发的末尾数字，走合并、发布和同步提交。每组预热 5 批，采样 30 批，每批 10 次。下表是 React 基线，未实现 Solid Markdown 替代。

| 活跃消息 | 无历史 | 另挂 24 条短历史 |
| --- | ---: | ---: |
| 1 节 Markdown，约 119 B | 0.165 ms | 0.220 ms |
| 100 节 Markdown，约 12 kB | 0.430 ms | 0.405 ms |

这个样本未观察到成本随历史条数成倍增长。数值波动不足以判断 24 条历史更快或更慢。未覆盖大代码块、长表格、多路并发、布局、自动滚动、Lexical 输入或首次载入。

- 现有 [反馈合并](../web/src/dispatch-feedback-state.js#L21) 会复用未变化的对象，组件按派发 ID 订阅。普通反馈更新无需整页重绘。当前 [任务级 SSE 默认关闭](workstation-service.md#L29)，有实时派发时 [轮询在请求结束后约等 1 秒](../web/src/workstation-page.jsx#L707)，启用 SSE 后 [非终态事件合并约 80 ms](../src/server/main.ts#L680)。如果目标是更快看到回复，先分别记录模型首段、服务端发布、浏览器接收和首次绘制时间。
- [紧凑详情](../src/server/store.ts#L749) 首批正文受 [24 轮、256 KiB 预算](../src/server/store.ts#L204) 约束。元数据仍全量返回，前端仍为 [未读正文创建占位](../web/src/workstation-page.jsx#L2180)，并 [遍历全部分组](../web/src/workstation-page.jsx#L2334)。长任务打开和滚动可单独验证窗口化，保留并行列、深链、选区和阅读锚点。换框架本身不会减少已挂载节点。
- [工作机 bootstrap](../web/src/workstation-page.jsx#L550) 在有活动时通常每 3.5 秒更新，空闲约 12 秒。新工具数组可能使 [工具映射和派发分组](../web/src/workstation-page.jsx#L1884) 重算。此处是源码推断，尚未量出整页占比。

### 包体与首开

按 [当前构建配置](../web/vite.config.js) 在临时目录执行 Vite 生产构建，基于 manifest 核对静态与动态依赖。以下只计 JS，按 Vite gzip 十进制 kB 累加，未含 CSS、图标、接口响应或缓存命中。

| 加载时机 | 新增 gzip | 累计 gzip |
| --- | ---: | ---: |
| 入口和静态共享块 | 200.01 + 14.70 | 214.71 kB |
| [首次进入工作机](../web/src/main.jsx#L355) | 153.74 | 368.45 kB |
| [首次渲染 Markdown](../web/src/dispatch-messages.jsx#L9) | 156.79 | 525.24 kB |
| 如另启用 [任务事件流](../web/src/workstation-page.jsx#L629) | 19.19 | 544.43 kB |

另用相同 Vite 版本分别构建仅有计数按钮的两个入口，React 为 **68.84 kB**，Solid 为 **12.11 kB**，相差 **56.73 kB gzip**。这仅用于判断运行时量级。真实迁移会改变 UI 库、编译产物、分块和压缩率，不能从工作台入口直接减掉 56.73 kB。尚未测得完整 Solid 版包体、冷启动、内存或耗电收益。

## 工程量

[当前依赖](../package.json) 和 `web/src` 静态盘点显示，42 个 JSX、8 个 TSX 合计 13,178 行。另有 [memory-client.js](../web/src/memory-client.js#L187)、[result-selection.js](../web/src/result-selection.js#L28)、[workspace-context.js](../web/src/workspace-context.js) 直接引入 React。53 个文件合计约 13,476 行需要检查，包含可复用的业务逻辑。共 266 处 useState、131 处 useRef、76 处 useEffect、57 处 useLayoutEffect、13 处 useSyncExternalStore。仅 [工作机页](../web/src/workstation-page.jsx)、[派发表单](../web/src/dispatch-form.jsx) 和 [入口工作台](../web/src/main.jsx) 就有 4,567 行。8 个 CSS 文件约 2,961 行可大部分沿用，需适配 DOM 与控件状态属性。

以下按熟悉 Windrose 与两套框架的工程师估计，保持现有交互和视觉，包含开发与回归修复。按工作包相加，未用代码行数换算。未包含新增功能、服务端改造、长期双栈维护或学习成本。估算信心中低，最大变量是编辑器和 Markdown 替代方案的行为差距。

| 全量迁移工作包 | 人日 | 主要验收点 |
| --- | ---: | --- |
| 构建、应用壳、路由和共享状态 | 4–7 | [开发入口](../scripts/dev.ts#L63)、生产和测试构建、主题、PWA 更新、切工作机时销毁旧订阅 |
| 基础控件、侧栏、总览和搜索 | 6–10 | 键盘焦点、菜单、置顶归档、权限变化、多机乱序回包 |
| 任务页、派发状态和回执 | 7–12 | 断线重连、停止、审批、幂等重试、跨工作机隔离 |
| 输入框和派发表单 | 7–12 | 中文输入法、文件引用、图片、撤销、草稿、模型设置 |
| 消息、Markdown、滚动和交接 | 8–14 | 渲染安全、脚注、选段、并行列、定位、流式转正式交付 |
| 记忆、工具、项目、配对及其余面板 | 5–9 | 表单、权限和错误恢复 |
| 全量联调、浏览器回归与切换 | 8–14 | 桌面和移动端、离线和升级、性能对照、回滚演练 |
| **总计** | **45–78** | **单人全职约 9–16 个工作周** |

Playwright 清单有 11 个文件、249 个用例。黑盒场景可沿用，库相关 DOM 选择器需调整。[浏览器夹具](../scripts/browser/fixtures.ts#L85) 默认阻止 Service Worker，应另测 PWA。这里只枚举用例，未执行全套回归。

## 建议的投入顺序

1. **React 定向优化，2–4 人日。** 先用完整总览记录刷新、侧栏和菜单的主线程时间。按工作机身份和任务 ID 保留未变展示数据，[分区合并](../web/src/workspace-overview.js#L46) 继续处理游标和版本。把 [归档回调](../web/src/main.jsx#L563) 依赖的 busy、open、权限等变化显式传到行组件，避免缓存旧闭包。以同一批快照复测，同时验证切机、筛选、置顶、归档与焦点。
2. **如仍超预算，用 3–5 人日做带真实控件的 Solid 总览对照。** 包含归档、翻页、重排、多机离线和移动端。两边复用同一数据合并策略。按整页脚本、布局、绘制、输入到下一帧和实际传输量决策。这个试验独立于上表，尚不包含上线双框架的长期成本。
3. **建议决策线。** 若优化后的 React 在目标设备上已流畅，结束迁移评估。若仍有可复现卡顿，再看 Solid 能否在同等功能下将目标交互的 P95 至少降低 20% 且绝对改善达到一帧，并保持编辑器和滚动无回归。这是建议的投入门槛，非行业标准。若核心诉求是首开，则单独以真实冷启动耗时和整页传输量决策。

## 框架机制与依赖迁移

### SolidJS 2.x 与现有 React 的更新路径

- Solid 编译 JSX 为 DOM 操作。组件在挂载时建立响应式依赖，状态更新触发读取了该状态的绑定和计算。适合让某条任务的状态、当前回复的流式文本各自更新。若绑定仍读取整条会话，或每次重新分组、解析全部历史，相关计算仍会运行。参考 [Solid 响应式机制](https://www.solidjs.com/about/)。
- Solid 2 的 `createStore` 跟踪读取过的属性。全量快照可用 `reconcile(next, key)` 保留同 ID 项的 store 身份。列表 `<For>` 默认按对象引用识别行，2.x 也可用 `keyed={(item) => item.id}`。应让增量事件直接写对应记录或字段，并为分组和列表保留稳定身份。全量快照依然要解析和比对，已挂载的大量节点也仍有 DOM、布局和内存成本。参考 [createStore](https://docs.solidjs.com/reference/solid-js/stores/create-store/)、[reconcile](https://docs.solidjs.com/reference/solid-js/stores/reconcile/) 和 [For](https://docs.solidjs.com/reference/solid-js/components-jsx/for/)。
- React 也能缩小更新范围。把流式状态移到活跃消息，对历史行保持稳定 props 并用 `memo`，或由行通过 `useSyncExternalStore` 读取稳定的单行快照。`startTransition` 可调整非紧急 React state 的调度优先级，文本输入要保持即时。外部 store 更新有调度限制。用 `<Profiler>` 定位提交中的渲染成本，用浏览器 trace 查 Markdown、布局、绘制等其余成本。参考 [memo](https://react.dev/reference/react/memo)、[useSyncExternalStore](https://react.dev/reference/react/useSyncExternalStore)、[startTransition](https://react.dev/reference/react/startTransition) 和 [Profiler](https://react.dev/reference/react/Profiler)。
- 构建可沿用纯客户端 Vite。Solid 2 用 `@solidjs/web` 的 `render` 和 `@solidjs/vite-plugin`。查 npm 注册表时，`solid-js` 为 2.0.5，插件 3.0.1 声明 Vite 8 或 9，覆盖当前项目的 Vite 8.3.8。Solid 1 使用 `vite-plugin-solid` 和 `solid-js/web`，两代示例与插件应配套。需在项目中验证 JSX、现有 Tailwind、资源相对路径、懒加载和静态构建。参考 [Solid 2 发布说明](https://www.solidjs.com/blog/solid-2-0-the-long-hold/)、[手动接入 Vite](https://docs.solidjs.com/getting-started/manual-setup/) 和 [Vite 插件元数据](https://registry.npmjs.org/@solidjs%2fvite-plugin/3.0.1)。

### React 依赖的迁移边界

补查发现，Solid UI 已有聊天滚动与输入区示例，Lucide 也有单独的 Solid 2 官方包。可减少从零开发通用控件的工作量。上面的全量成本仍按行为等价和回归工作估算，在复杂场景验证前不扣减工时。

| 现有能力 | Solid 2 候选及适配范围 |
| --- | --- |
| Base UI、shadcn 风格控件 | 优先试 [Solid UI](https://www.solid-ui.com/docs/migration)，使用 Tailwind 4.3+ 和 [UI SDK](https://ui-sdk.dev/docs/solid/installation)。当前 Tailwind 4.3.5 满足版本要求。[@ui-sdk/solid 0.1.0-beta.25](https://registry.npmjs.org/@ui-sdk%2fsolid/0.1.0-beta.25) 仍为测试版。若只想接入无样式的菜单、选择器和弹出层，可选 [Kobalte 2](https://kobalte.dev/docs/core/overview/introduction)。两套选其一为主，统一键盘、焦点、Portal 及触屏行为。 |
| 聊天、输入区、模型选择 | [Chat](https://www.solid-ui.com/docs/ai-elements/chat)、[Prompt Input](https://www.solid-ui.com/docs/ai-elements/prompt-input) 和 [Model Selector](https://www.solid-ui.com/docs/ai-elements/model-selector) 提供组合示例。[输入区源码说明](https://github.com/stefan-karger/solid-ui/blob/main/apps/docs/src/content/docs/ai-elements/prompt-input.mdx) 使用 textarea，仍需接入项目文件引用、草稿、模型可用性与派发逻辑。 |
| Lexical 编辑器 | 首选保留 0.54 核心和 [自定义 ProjectFileNode](../web/src/instruction-editor.jsx#L27)，按 [Lexical 原生 JS 接入](https://lexical.dev/docs/getting-started/quick-start) 重接编辑区、纯文本、历史与销毁逻辑。回归中文输入法、粘贴、撤销、选区和切任务恢复。[lexical-solid 0.21](https://registry.npmjs.org/lexical-solid/0.21.0) 仍依赖 Solid 1 与 Lexical 0.30。另有 [solid-tiptap 1.0](https://registry.npmjs.org/solid-tiptap/1.0.0) 支持 Solid 2，但会增加文档模型迁移。 |
| Streamdown 消息正文 | [Solid UI Message](https://www.solid-ui.com/docs/ai-elements/message) 需自选 Markdown 渲染器。[示例源码](https://github.com/stefan-karger/solid-ui/blob/main/apps/docs/src/registry/lib/ai-demo-markdown.tsx) 使用 micromark。可试 [brookmd 的 Web Component 或 DOM 入口](https://github.com/siinghd/brookmd)，或用 [remend](https://github.com/vercel/streamdown/blob/main/packages/remend/README.md) 补全未闭合语法后接渲染器。[streamdown-solid](https://registry.npmjs.org/streamdown-solid/0.0.3)、[solid-streamdown](https://registry.npmjs.org/solid-streamdown/1.0.1) 和 [brookmd 的 Solid 绑定](https://registry.npmjs.org/brookmd/0.30.2) 声明的 peer 仍为 Solid 1。保留 [现有清洗、脚注隔离、图片按需加载](../web/src/dispatch-markdown.jsx#L1)，核对流式转正式交付、代码块和选段。 |
| shadcn MessageScroller | [Solid UI Message Scroller](https://www.solid-ui.com/docs/components/message-scroller) 支持跟随、锚点、插入历史和跳转。[实现](https://github.com/stefan-karger/solid-ui/blob/main/apps/docs/src/registry/ui/message-scroller.tsx) 基于 UI SDK Scroll Area。需适配 [当前滚动容器](../web/src/workstation-page.jsx#L2318) 的并行列、深链与手动上滚。若需虚拟列表，可单独试 [virtua/solid](https://github.com/inokawa/virtua)，其 [0.56.0](https://registry.npmjs.org/virtua/0.56.0) 声明支持 Solid 2。 |
| 图标与提示 | [Lucide 官方包清单](https://lucide.dev/packages) 为 Solid 2 提供 [@lucide/solid](https://registry.npmjs.org/@lucide%2fsolid/1.94.0)，旧包 lucide-solid 面向 Solid 1。Toast 可保留现有样式和业务逻辑，或采用 [solid-sonner 1.0](https://registry.npmjs.org/solid-sonner/1.0.0)。 |
| 服务端和传输 | [任务事件流](../web/src/task-event-stream.js#L1) 只用 ai 的 schema 和流解析，不需要引入框架专用聊天 SDK。现有接口、存储与派发协议沿用。 |

以上候选依据官方文档、发布包元数据与源码。未将替代组件接入工作台运行。建议先用一条真实派发做端到端原型，覆盖中文输入、文件引用、流式 Markdown、上滚阅读、交付替换与定位。
