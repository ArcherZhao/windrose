# Windrose 聊天窗口重构方案

## 目标与范围

任务页按会话展示消息，同一任务内支持多会话并行和跨工具交接。工作机继续负责派发、同会话排队、独立停止、回执与正式交付。窗口使用新版 AI Elements，任务级实时读取优先复用 Vercel AI SDK 的独立 SSE 编解码 API。

## 窗口交互

- **普通消息流。** 同会话按顺序展示用户、助手和工具活动，使用官方 `MessageScroller` 跟随消息。回复操作使用官方 `MessageFooter`、`Button`、`Tooltip` 和 `DropdownMenu`。继续、交接和选段与其他常用动作在一行，导出格式集中在菜单。窄栏用图标和无障碍名称。「本轮信息」通过 Base UI `Popover` 查看。排队、失败、待核对等影响操作的状态在消息旁可见。[Chat 组件](https://ui.shadcn.com/docs/ai-elements/base/chat) · [消息操作栏](https://ui.shadcn.com/docs/ai-elements/base/message)
- **并行会话。** 只有确认执行重叠时才在同一行分栏，每栏标示会话和工具，栏内仍是普通消息流。顺序切换用分隔符。窄屏横滑会话栏，页面共用一个纵向滚动容器。某一栏结算后保留该段位置。历史仅在能确认会话身份和时间区间时重建并行段，其他记录按原顺序显示。
- **输入区。** 用官方 Base Nova registry 的 `InputGroup`、`InputGroupTextarea`、`InputGroupButton`、`Attachment` 和 `DropdownMenu` 组合 Prompt Input。在宽栏把添加、派发设置和发送放在同一行，在窄栏给设置单独一行。保留现有表单、目标会话、`@文件`、截图与文件导入、预览、草稿恢复、快捷键和中文组合输入。[输入布局](https://ui.shadcn.com/docs/ai-elements/base/prompt-input)

## 会话与消息数据

- **会话归组。** 工作机按同任务内的工具 ID 与已确认原生会话 ID 投影会话键。普通续聊可用明确目标，新会话或未确认分叉先独立占位，确认后归栏。每条派发保留原 `assignmentId`，消息身份由派发 ID 与该轮内的消息标识确定。分栏变化时按原轮次锚点保持阅读位置。已有开始和结束时间可用于判断重叠，缺少可靠结束时间的待核对记录不视为无限运行。 [会话键投影](../src/server/store.ts) · [并行会话布局](../web/src/conversation-layout.js)
- **实时消息。** 透传 ACP 的可选 `messageId` 和已观察到的 `toolCallId`。同一消息内追加正文，不同 `messageId` 分开显示。缺少 ID 时合并连续文本，按已知活动边界分段。不同工具活动保留时序，同一活动只更新自身状态。工作机保存一份有界的活动快照，达到上限时保留先前部件并提示截断。[ACP 消息 ID](https://agentclientprotocol.com/protocol/v1/prompt-turn#message-ids)
- **正式结果。** 工作机原文与 `resultId` 用于选段和交接。新结果在原记录旁保存已确认、经校验的消息 ID 与原文边界，刷新后仍按消息展示。旧记录或缺少可靠边界的记录展示整段原文。终态保留本页已经显示的过程。实时正文是正式原文的前缀且工具活动未打断正式消息时，原位展示完整正式消息。实时正文与正式原文不一致，或工具活动落在正式消息内部时，保留实时正文和工具活动的顺序，另行展示完整正式结果。重连可恢复仍在执行的有界活动。派发已结束才重新进入页面时，从持久记录恢复正式结果或错误状态，结束前未收到的过程活动可能缺失。

## 传输与依赖

官方 UI 源码放在 `web/src/components/ui/`。引入时解析 registry 的内部路径，图标选用项目已有 Lucide。外观与业务扩展写在外部组件和 CSS，可单独对照上游更新。[Base Nova registry](https://ui.shadcn.com/r/styles/base-nova/input-group.json)

工作机对同一任务提供有序部件快照。首次载入、重连和轮询回退都消费同一投影。浏览器按稳定标识更新消息，持续复用 `version` 与 `resumeRevision` 核对持久详情。窗口可先接现有读取接口，SSE 在独立阶段接入。

启用 SSE 时，一条 `GET /api/tasks/:id/events` 订阅承载当前任务的并行派发。服务端用 `JsonToSseTransformStream` 编码，浏览器用 `parseJsonEventStream` 解析并校验应用事件。客户端先接完整快照，再合并后续更新。服务器合并短时间变化。慢连接可丢弃中间实时快照，已提交终态及随附的有界末次快照要优先保留。超出发送缓冲时断开，客户端重新读取当前状态和正式结果。服务停机主动关闭 SSE 和代理连接。[SDK 编码器](https://github.com/vercel/ai/blob/main/packages/ai/src/ui-message-stream/json-to-sse-transform-stream.ts) · [SDK 解析器](https://github.com/vercel/ai/blob/main/packages/provider-utils/src/parse-json-event-stream.ts)

展示层可直接使用 `UIMessage.parts` 的部件类型。快照直接更新展示，后续若单消息已有标准增量块，再直接接 `readUIMessageStream`，以减少自己维护的归并逻辑。`useChat`、标准增量接口、逐块重放、完整工具历史和独立消息库均放在首版范围外。SDK 的 `simulateReadableStream` 用于流测试。[单消息解析](https://ai-sdk.dev/docs/reference/ai-sdk-ui/read-ui-message-stream) · [流测试](https://ai-sdk.dev/docs/ai-sdk-core/testing)

## 实施与验收

1. **上线会话窗口。** 先接现有读取与提交接口。验证同会话连续两轮、跨工具并行分栏、窄屏横滑、独立停止、历史深链和原文选段。对照旧入口逐项核对输入能力、交接与派发参数。
2. **接入有序活动快照。** 验证同一轮两条助手消息、正文与不同工具活动交错、同一活动状态更新、终态紧跟最后一段、刷新恢复和迟到数据。验证会话续接能力变化时，即使任务版本未变，页面也会更新。
3. **验证并按条件启用 SSE。** 本机直连、托管入口和本机代理远端均需保持鉴权与目标绑定。代理须显式允许新路由并透传 SSE，连接和空闲超时与普通 JSON 请求分开。验证代理不缓冲首帧、慢连接、绑定变化、旧实例回退和持有连接时正常停机。比较可见延迟、流量与断线恢复，验证后再默认启用。保留强制轮询入口，且回退不影响新窗口。[现有远端代理](../src/server/remote-workstations.ts)

每阶段都验证响应丢失后用原幂等键核对，只执行一次。刷新、关页和切会话只影响订阅，停止动作始终指向明确的派发。
