# 任务协作页开源组件调研

2026-12-22 · V2 · [返回设计方案](../task-collaboration-design.md) · [交互设计稿](index.html)

**建议首版不加运行时依赖。** 复用 Windrose 现有消息组件和 Base UI，用普通按钮承载节点，局部 SVG 绘制分支与回流。右栏的主要操作是找到对应原文，用户无需在画布里拖动、缩放或编辑关系。

## 可以直接复用的部分

| 场景 | 仓库已有依赖 | 建议用法和边界 |
| --- | --- | --- |
| 连续阅读 | `@shadcn/react` 0.3.1，MIT | [现有导入](../../web/src/workstation-content.jsx) 已提供 `MessageScroller`。本地类型声明包含 `scrollToMessage`、`preserveScrollOnPrepend` 和可见消息 ID。使用派发 ID 做定位，先切换阅读范围并挂载目标，再执行滚动。路由记录锚点与入口，MessageScroller 执行一次定位，避免重复补偿 |
| 分支摘要、交接材料 | `@base-ui/react` 1.10.0，[MIT](https://github.com/mui/base-ui) | [Collapsible](https://base-ui.com/react/components/collapsible) 适合原位展开材料和更多分支。进入完整接手会话用单独的按钮，避免把导航和折叠塞进同一次点击 |
| 窄屏协作图 | 同一 Base UI 包 | [Drawer](https://base-ui.com/react/components/drawer) 支持侧向滑动和关闭手势。只在抽屉内启用，保留可见关闭按钮。验证触屏滚动、文字选择和焦点返回。已有对话框可用 [Dialog](https://base-ui.com/react/components/dialog) 复用相同内容 |
| 操作与状态 | `lucide-react` 1.94.0，包清单标注 ISC | 沿用 [回复操作](../../web/src/message-actions.jsx) 和 [会话标签](../../web/src/session-menu.jsx)。配合现有工具图标、状态文字和主题变量，不额外引入图标包 |

核对依据为 [package.json](../../package.json)、[锁文件](../../pnpm-lock.yaml)、本机安装包的导出、许可标记、类型声明及 Node 导入。项目 React 为 19.3.1，位于上述两个 UI 包声明的 React peer 范围内。实际导入成功的入口是 `@shadcn/react/message-scroller`、`@base-ui/react/drawer`、`@base-ui/react/collapsible`、`@base-ui/react/dialog`。本地导入成功仅说明模块可用。设计稿为离线演示，实际使用原生 `dialog` 和 `details`，尚未验证产品中 React 组件组合的行为。

### 组件卸载前的职责

消息和抽屉组件只订阅任务级交互状态。折叠、跨会话跳转或虚拟化都不能销毁未决提交、原幂等键和表单输入。复用 [反馈存储](../../web/src/dispatch-feedback.jsx)、[审批目标解析](../../web/src/approval-target.js) 和现有路由，按权限展示摘要或明细。普通关系按派发派生，只为现有记录无法表达的修订增加归因证据。无需独立图数据库、逐会话订阅或并行维护多套返回栈。完整约定见[设计方案](../task-collaboration-design.md)。

## 协作关系图候选

比较同一个场景：312 px 右栏内，同一交付产生验证和审稿两个分支，审稿意见回到后续修订轮次，父轮下另有两个子 Agent。状态变化时，阅读者需要继续看得见原来选中的节点。

| 方案 | 已核实的能力 | 本项目取舍 |
| --- | --- | --- |
| HTML 按钮、CSS、SVG | [本设计稿](design.js) 用文档流承载文字与按钮，左侧小块 SVG 画线 | **首选。** 节点次序由任务事实决定，直接保留原生焦点、换行与读屏顺序。需自己处理折叠、行高变化和跨行连接 |
| [D3 shape](https://d3js.org/d3-shape/link) · [ISC](https://github.com/d3/d3-shape) | `linkVertical` 与 `linkHorizontal` 可从两个端点生成贝塞尔曲线路径 | 若手工路径分支太多，优先试这一个模块。仍要自行分配列、确定端点和避让其他线条 |
| [React Flow](https://reactflow.dev/learn/concepts/the-viewport) · [MIT](https://github.com/xyflow/xyflow) | React 节点与边、平移和缩放，可配合[外部布局算法](https://reactflow.dev/learn/layouting/layouting) | 若增加独立的全屏关系探索页，优先试 `@xyflow/react`。只读右栏无需拖动和画布交互。按[官方性能建议](https://reactflow.dev/learn/advanced-use/performance)隔离高频数据，避免所有节点订阅完整消息集合 |
| [Dagre](https://github.com/dagrejs/dagre) · MIT | 有向图自动布局。需要节点尺寸，返回节点位置。[React Flow 布局对照](https://reactflow.dev/learn/layouting/layouting)列出跨子图连接限制 | 适用于结构较简单、可接受重新排布的全图。若试用，先用跨分支回流和字体放大样本测试位置稳定性。它本身不提供正文导航 |
| [ELK.js](https://github.com/kieler/elkjs) · [EPL-2.0](https://raw.githubusercontent.com/kieler/elkjs/master/LICENSE.md) | 提供可配置的图布局算法，可使用 Worker。渲染由调用侧负责 | 多层分组、跨组边密集且简单布局难读时再比较。需核对 Worker 的构建路径、旧计算结果丢弃、分发许可及加载开销 |
| [Gitgraph.js](https://github.com/nicoespeon/gitgraph.js/) · MIT | 专门绘制 Git 提交、分支和合并图，仓库已于 2024-07-13 归档 | 借鉴视觉语言。审稿意见、仅存草稿和子 Agent 审批都不能直接等同 Git 合并，维护状态也不适合新增依赖 |

### 为什么首选固定顺序

节点表示“哪一轮发生了什么”。同一个会话可在不同时间接收多份结果，按会话名做一棵树会丢失来源。应先在业务层解析具体轮次之间的关系，再决定哪些节点需要展示。更换绘图库不会补出缺失的修订来源。

- 节点文本及操作使用 DOM，连线只作装饰。先确定可见节点和稳定顺序，再用每行实际高度算中心点。设计稿的固定 64 px 行距和手写路径只服务于当前样例，生产代码需按数据生成。
- 只在节点增删、折叠、可用宽度或行高变化时重算相关路径。流式正文在阅读区更新，单个状态变化不重排整图。
- 窄栏中同时存在多条交叉回流时，仅突出选中路径，其他关系保留可定位的文字来源。先解决可读性，再决定是否需要全屏画布。

## 长列表与评估方法

[TanStack Virtual](https://github.com/TanStack/virtual)（MIT）提供无样式列表虚拟化。[Virtualizer API](https://tanstack.com/virtual/latest/docs/api/virtualizer) 支持按元素测量动态高度。适合大量可见节点造成挂载或布局开销的情况。建议先评估右栏。正文含流式 Markdown、选段、展开项和深链，若虚拟化，需先让目标进入渲染范围，再恢复位置。应明确唯一的滚动控制者，避免与 MessageScroller 重复校正。

使用同一批输入对照现有布局和 V2，后续实验按实测需要开展。

1. 当前并行分栏，记录真实基线。
2. 任务级保留待办发现、未决交互和操作身份，仅挂载当前会话的消息正文。右栏使用固定顺序和 SVG。比较长分支切换、后台输出、超大正文分批读取、旧结果定位、审批展开与原操作恢复。
3. 仅在第 2 版测到明确瓶颈后，针对右栏挂载量试虚拟化，针对跨线拥挤试自动布局。两类问题分开测量。

保持同一固定输入和浏览器条件，记录交互延迟、长任务、DOM 数量、传输字节、构建增量和阅读位置偏移。交互验收还需检查返回原位、键盘遍历、手机滚动、深色模式和字号放大。现阶段只有文档与仓库核对、现有模块导入和独立设计稿验证，没有对候选库做包体或性能排名。
