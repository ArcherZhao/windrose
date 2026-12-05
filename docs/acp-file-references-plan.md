# Windrose 项目文件引用方案

建议首版把选中的项目文件保存为结构化引用，通过 ACP v1 `resource_link` 发送。引用指向执行工作机上的当前文件。Windrose 在这一操作中发送路径和元数据，工具仍可按各自规则读取正文。保留「插入指令」作为显式发送文本正文的入口。

## 文件引用的目标绑定

同一个地址可能接入新的工作机。同一个工作机也可以为原项目 ID 更换目录。草稿存储键覆盖页面作用域，文件引用还需要保存每次选择时的目标证明。

- 项目文件候选请求绑定页面已核对的工作机 UUID。工作机回传 `fileReferenceBinding`，包含工作机 UUID、项目 ID 和不透明目录标识。目录标识由服务端根据实际项目根路径和目录身份生成。
- 行内引用的来源随编辑器撤销历史、浏览器草稿、待核对命令及派发历史保存。无法证明原目标，或当前工作机及项目与原目标不符时，用户可以转换为普通路径或重新选择文件。相同文本中的引用只有在来源一致时才可以一起发送。
- 预览和提交必须同时持有片段和原绑定，服务端比较当前目标并拒绝不匹配的请求。项目根目录换址或原地更换后必须重新选文件。执行前再次核验入队时的项目目录身份和文件路径。已受理请求的回执按原摘要查回。纯文本使用现有流程。
- 验收覆盖同地址换工作机、同工作机换项目目录、项目与工作机切换、删改和撤销引用、恢复待核对命令，以及提交前后目录变化。旧二进制回退使用工作机服务文档中的清队列步骤。

## ACP 格式

| 内容块 | 发送内容 | 能力要求 |
| --- | --- | --- |
| `text` | 普通文本或 Markdown | ACP v1 基线 |
| `resource_link` | `uri` 和 `name`，可选 `mimeType`、`size` 等元数据 | ACP v1 基线，无单独的握手字段 |
| `resource` | `resource: { uri, text }` 或 `resource: { uri, blob }`，`blob` 是 base64 | `agentCapabilities.promptCapabilities.embeddedContext === true` |

ACP 允许客户端在 `session/prompt.params.prompt` 中发送有序内容块。规范推荐在需要将正文直接交给 Agent 时使用 `resource`。Windrose 当前的 ACP 客户端没有声明 `fs/read_text_file`，同一工作机上的工具可用自己的文件读取能力。首版无需增加 ACP 文件读取接口。[ACP Content](https://agentclientprotocol.com/protocol/v1/content) · [ACP Initialization](https://agentclientprotocol.com/protocol/v1/initialization#prompt-capabilities) · [Windrose ACP 握手](../src/tools/adapter.ts#L344)

## 工具支持

| 工具 | `resource_link` 的处理 | `resource` 的处理 | 证据 |
| --- | --- | --- | --- |
| Codex ACP `2.9.0` | 转成 Codex App Server 文本输入里的 Markdown 文件链接。适配器在这一步不读正文，也不生成 Codex 原生 `mention`。 | 声明 `embeddedContext: true`。文本资源转成含链接和 `<context>` 正文的文本输入。 | 固定版本源码及本机包的离线映射验证。[握手](https://github.com/agentclientprotocol/codex-acp/blob/v2.9.0/src/CodexAcpServer.ts#L884-L889) · [映射](https://github.com/agentclientprotocol/codex-acp/blob/v2.9.0/src/CodexAcpClient.ts#L1674-L1703) |
| Hermes Agent `0.22.3` | 转换 `file://` 链接时直接打开本机文件。文本最多读取 512 KiB，超限标注截断。可处理的限额内图片可能随提示发送。 | 握手只声明图片能力。源码虽有资源解包分支，Windrose 不应依赖该分支发送 `resource`。 | 固定版本源码和本机转换器离线验证。[文件链接转换](https://github.com/NousResearch/hermes-agent/blob/v0.22.3/acp_adapter/content.py#L147-L216) · [握手](https://github.com/NousResearch/hermes-agent/blob/v0.22.3/acp_adapter/server.py#L537-L548) |
| DeepSeek Harness `0.2.2-rc.5` | 转成模型提示中的 `[resource_link name=… uri=…]`，读取正文由模型按需使用工具完成。 | 声明 `embeddedContext: false`，显式拒绝 `resource`。 | 已核对本机安装包 `@deepseek-ai/dsh-acp/lib/index.js` 第 89 至 149、1118 至 1132 行并完成 ACP v1 握手。该包握手报告的 Agent 版本 `0.0.1` 与 npm 包版本分开记录。[官方 ACP 说明](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/acp/acp/README.md#prompt-content) |
| Antigravity CLI `1.5.15` | 官方发布说明确认对提示中的文件链接有处理。本机未验证收到链接后是否读取正文、如何呈现给模型。 | 本机 ACP v1 握手返回 `embeddedContext: true`，官方发行说明也确认支持嵌入文件上下文。 | 本机握手和官方发布说明。[Antigravity CLI 发布说明](https://antigravity.google/docs/changelog/?ide=vscode&tab=extensions) |

本次没有向真实模型发起文件引用提示。Antigravity 隔离探测完成了握手，未创建可用的模型会话。已有的普通文本派发验证不能作为结构化引用的验收证据。[Windrose 现有工具验证记录](extra-tools.md#本机验证记录)

## 数据与交互

使用有序指令片段表示正文和引用。文件片段只存项目相对路径，路径所在位置由片段顺序表示。以下是输入模型的示例。

```json
{
  "instructionParts": [
    { "type": "text", "text": "比较 " },
    { "type": "project_file", "path": "src/a.ts" },
    { "type": "text", "text": " 和 " },
    { "type": "project_file", "path": "src/b.ts" }
  ],
  "fileReferenceBinding": {
    "workstationUuid": "0c5d5e95-0db7-40d9-bf80-f9b635525b80",
    "projectId": "project",
    "directoryToken": "bcddc3373f512f1afd8572c6913e0ca8ecdd58a569f6cc7a8967b120f90ebee5"
  }
}
```

- 选中文件把 `@` 查询替换为行内文件引用，可键盘删除和撤销。目录候选继续下钻。手打和粘贴的路径留在文字片段中。草稿恢复使用同一片段模型，继续由项目、工作机和会话对应的草稿键隔离。
- 每条指令最多引用 32 个不同的文件。选文件时按替换选区后的实际引用计数，同一路径重复出现只占一个名额。文本和文件引用合计最多 129 个片段，编辑时超限会即时提示并禁止提交，合并超限时保留两份原草稿。
- 在可发送的文件引用旁提示「工具可能读取引用文件，正文或图片可能随提示发送」。提示适用于自定义工具 ID。用户可以将引用转为普通路径文字。
- 先用 Lexical 的纯文本模式验证中文输入法、手机选区、撤销和原有发送快捷键。引用节点只保存相对路径。编辑器内部 JSON 不进入派发协议。文件搜索、候选菜单、图片与文本导入继续沿用现有逻辑。[输入区技术调研](composer-input-open-source-research.md) · [现有文件补全](../web/src/composer-input.jsx#L210)
- 现有 `instruction` 继续承载由片段生成的可读文本，供任务标题、列表、检索、交接和现有文本接口使用。结构化请求可附带 `instructionParts`，服务端验证可读文本与片段一致。存储一份可空的片段 JSON，与 `instruction` 在同一派发事务内写入。旧记录按原文本读回。
- 新任务、续聊和手动交接走共用的指令解析。草稿、待恢复命令和幂等摘要保留完整片段。上下文预览按相对路径列出引用，摘要覆盖规范化片段。纯文本和引用即使显示相同，也能触发重新确认。工作台通过明确的 API 能力字段判断目标工作机能否接收片段，旧工作机应提示用户将引用转为路径文本后再提交，避免服务器丢弃未知字段。[派发表单](../web/src/dispatch-form.jsx#L814) · [待恢复命令存储](../web/src/pending-commands.js#L31) · [上下文预览校验](../src/server/main.ts#L1174)

## 工作机校验与 ACP 编码

1. 提交、准备 ACP 会话和发送前分别检查引用。以派发绑定的工作机、项目和实际会话目录为准。已有会话恢复或分叉后，如需更改设置，在第一次写入设置前复查。要求规范化项目相对路径，拒绝目录、越界路径、符号链接及非普通文件。文件消失或项目目录身份变化时给出可恢复错误。已入库的幂等回执仍按原请求摘要重放。新请求才执行入队前文件校验。[项目文件补全](../src/server/project-files.ts#L15) · [派发运行时](../src/server/dispatch-runtime.ts#L299)
2. ACP 适配器按本次指令的 `instructionParts` 顺序交错发送 `text` 和 `resource_link`。同一文件在句中出现多次时，每处引用各发一个链接。提示中的原始目标、记忆和交接材料保留为文本，截图仍作为最后的 `image` 块。数据库和 UI 保存相对路径，发送时用 `pathToFileURL` 生成工作机上的绝对 URI，并将相对路径作为 `name`。工具如何向模型呈现链接由工具决定。自动读取链接的工具可能对重复引用多次展开同一份正文。[ACP 编码](../src/tools/adapter.ts)
3. 把引用定义为当前文件的定位信息。排队期间文件被编辑时，工具可能读到更新后的正文。若后续需要固定发送某版正文，另加显式的「嵌入正文」操作，预览并限制字节数，将提交的正文版本绑定到确认记录，并在本次连接声明 `embeddedContext` 时发送。连接拒绝或发送结果不明时，禁止自动改用另一格式重发，以免重复触发任务。

ACP 发送示例，省略 JSON-RPC 外层。

```json
[
  { "type": "text", "text": "比较 " },
  { "type": "resource_link", "uri": "file:///workspace/project/src/a.ts", "name": "src/a.ts" },
  { "type": "text", "text": " 和 " },
  { "type": "resource_link", "uri": "file:///workspace/project/src/b.ts", "name": "src/b.ts" }
]
```

## 实施顺序与验收

1. 先落指令模型、存储和 ACP 映射，用受控 Agent 捕获请求。断言 `text`、`resource_link` 和可选 `image` 的顺序，检查 URI 转义、重复引用、旧纯文本任务、预览与幂等摘要、排队后的路径替换和恢复命令。
2. 接入行内引用，覆盖键盘确认与撤销、中文输入法、手机、草稿恢复、跨项目切换和旧工作机。用浏览器沿实际派发链路核对显示、HTTP 片段和工具收到的 ACP 块。
3. 用临时项目中的随机标记文件逐工具验证真实引用派发。记录工具和包版本、握手能力和文件读取证据。区分收到链接、实际读到正文和自动内联。Antigravity 在已授权的工作机上补足登录后端到端验证。
