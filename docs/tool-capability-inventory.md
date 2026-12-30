# Windrose 工具状态与设置能力清单

范围为 2026-11-23 工作机注册的 Codex、Hermes Agent 和 DeepSeek Harness。后来接入的 Claude Agent 与 Antigravity 未纳入本次调研，Antigravity 见[额外工具接入](extra-tools.md)。本文记录已有能力、来源和边界，供后续选展示字段和设置入口。

- **本机实测**指已执行过对应的只读调用，或已完成原生设置后的真实派发。能力清单只保留类型、结构和验证结论。版本为项目内 Codex CLI 0.171.0 / Codex ACP 2.9.0、Hermes ACP 0.22.3、DeepSeek Harness 与 ACP npm 包 0.2.2-rc.5。Codex ACP 现已固定为 [2.18.0](../adapters/codex/package.json)，下文针对 2.9.0 的结论未逐项复核。
- **本机源码**指已从安装包或 Hermes 安装源码定位字段和调用路径，仍需独立验证真实响应。
- **上游**指官方文档或源码已有该能力，需按工作机实际工具版本、profile、认证方式和服务端授权确认。表内的能力不代表 Windrose 已接入该接口。

## 状态口径

| 状态 | 可以展示的数据 | 显示口径 |
| --- | --- | --- |
| 安装与连通 | 工具名称、入口是否可执行、版本、握手结果、协议版本、声明的能力、探测耗时和最近错误 | 可执行、ACP 可连、凭据有效、指定模型可推理各自有独立证据。目录列出模型后，服务商仍可能返回 403。 |
| 认证与路由 | 认证方式、是否已配置、是否过期、可用模型目录、实际运行的 provider / model、可选套餐 | 展示脱敏身份和状态即可。来源维持工作机的 profile 和凭据隔离。模型回退时实际路由应以运行事件为准。 |
| 轮次与工具活动 | 会话标识、工作目录、标题、状态、更新时间，以及本轮开始/完成/取消/失败、当前工具、审批等待、运行时长、队列 | ACP 日志和 Windrose 调度状态都可供展示，工作机工具子进程退出也可能对应可恢复的原生会话。 |
| 当前上下文 | 已占 token、窗口大小、比例、估算来源、压缩事件 | `usage_update.used / size` 适合上下文条。多次更新是快照。估算、压缩、会话恢复和换模型都可能让占用下降。 |
| 本轮消耗 | 输入、输出、思考、缓存命中/写入、调用数、首 token 延迟、生成速度 | 要注明是一次模型请求、一次派发还是会话累计。思考与缓存字段可能已经属于输入或输出分项，按各来源定义计算，可附取样覆盖区间。 |
| 账户额度、限流、钱包 | 额度桶、比例、窗口长度、重置时间、请求/token 配额、余额与币种、赠金、可用重置次数 | 订阅额度、API 速率、钱包和重置权益分别展示。只有核对实际计量账户与桶之后才合并跨工具数据。 |
| 历史用量与费用 | 按日期、工具、profile、provider、模型、项目或会话的用量、次数、成本 | 分清供应商账单、工具统计、Windrose 采样和按单价推算。聚合时保留覆盖期限、缺失字段、采集时间、缓存分类和币种。 |
| 宿主与附属能力 | 进程/Gateway、MCP/插件/技能、原生排程或子 Agent、工作区与配置 | 宿主健康与 provider 健康分别记录。公开状态页只说明服务端公开故障，账户和当前工作机另测。 |

ACP 的会话更新可以携带工具事件、审批请求、上下文用量等。配置项由 Agent 通过 `configOptions` 声明，类型、选项和取值以实际响应为准。未返回字段记为不可用或未采集。 [ACP 轮次与事件](https://agentclientprotocol.com/protocol/v1/prompt-turn) · [ACP 会话配置](https://agentclientprotocol.com/protocol/v1/session-config-options) · [ACP 连接初始化](https://agentclientprotocol.com/protocol/v1/initialization)

## Codex

### 可展示状态

| 项目 | 可取字段与入口 | 证据及范围 |
| --- | --- | --- |
| 进程与版本 | CLI 版本、ACP `initialize` 的适配器名称/版本和能力。App Server 初始化也可报告服务器身份和版本。 | 本机版本已核对。项目内附带的 CLI、系统 PATH 中的 CLI 和桌面内置 CLI 是不同安装。 |
| 登录、套餐和工作区 | ACP `auth/status` 及 `auth/status_update` 提供结构化状态，同时兼容旧的 `_auth/status_update`。App Server `account/read` / `account/updated` 提供认证状态、载入的模式、可选套餐和工作区路由信息。 | 本机 App Server `account/read` 已验证。可展示登录状态及认证类型，邮箱、账户 ID、工作区标识和令牌通常无需暴露。CLI 登录状态也能提供较粗粒度的诊断。 |
| ChatGPT / Codex 额度 | App Server `account/rateLimits/read`、`account/rateLimits/updated`。按桶记录 `limitId`、`limitName`、主/次窗口使用比例、窗口长度、重置时间、套餐、额度到达原因、可选工作区积分、费用控制状态、可选重置权益。 | 只读调用本机已验证。只显示服务端返回的窗口和桶，不写死窗口长度。不为空时可从 `usedPercent` 计算剩余比例。`/status` 为可读文本，也可能包含账户信息。 |
| 账户历史活动 | App Server `account/usage/read`。按日 token、累计 token（`lifetimeTokens`）、峰值日（`peakDailyTokens`）、最长轮次秒数、当前和历史最长连续活动天数。按线程字段需按版本核对。 | 本机已取得 `summary`、`dailyUsageBuckets`、`threadUsage` 的响应结构，当前查询的后者为空。上游说明同服务认证下可用，纯 API Key 和 Bedrock 通道不支持此账户接口。 |
| 当前会话及执行状态 | ACP 列会话、加载/恢复、标题和会话信息更新。App Server `thread/list`、`thread/read`、`thread/status/changed`、`turn/*`。可展示 cwd、标题、来源/归档/更新时间，已加载会话、活动/空闲/异常、审批等待等活动标志。按版本可读目标、子 Agent、计划、diff、工具调用与后台项目。 | 基础续聊已验收。其余按本机 ACP 已声明能力或 App Server 事件逐项接入。Windrose 当前不会保存所有原生过程。 |
| 模型与上下文 | ACP `configOptions` 提供当前模型、强度、支持时的快速模式、权限模式、协作模式。ACP `usage_update` 根据最近用量和模型上下文窗口形成占用快照。App Server `thread/tokenUsage/updated` 提供累计与最近用量、上下文窗口。还可观察原生模型重路由和压缩事件。 | 本机源码及模型设置实测。滚动摘要、回退和不同模型容量都会改变上下文视图。 |
| 单轮消耗 | ACP 2.9.0 将线程用量折算为本轮的 `PromptResponse.usage`，可含输入、输出、思考、缓存。适配器的 `_meta.quota` 也基于本轮 token 计数。 | 本机源码已定位 `PromptTokenUsage` 等逻辑。缺初值或计数缺失时可能没有用量。`_meta.quota` 名字易误解，归入轮次用量。 |
| 模型库存与能力 | App Server `model/list` 可按 provider 查目录，查默认项、可选推理等级、模态、速度等级等。上游 `modelProvider/capabilities/read` 提供模型/提供商能力边界。 | 本机 `model/list` 已验证。新方法、受限模型、速率等级取决于版本、账户和管理策略。 |
| 有效配置、权限、集成 | App Server `config/read`、`configRequirements/read`、特性枚举、MCP server 状态、插件/技能/Apps 清单。可见配置层来源、实际生效值、管理员锁定，MCP 连接/认证和已启用/可调用状态。 | 本机 `config/read` 已验证结构。插件、技能和 MCP 等独立接口为上游能力，版本要匹配。 |
| OpenAI API 用量、速率和费用 | 用 OpenAI API 组织的 Usage、Costs API 查询有授权的组织数据。API 响应头提供部分请求/token 速率窗口。第三方自定义提供商使用各自的状态接口。 | 提供商侧。归属 API 组织/项目和权限，不能拿来代表 ChatGPT Codex 订阅用量。账单对账使用 Costs API 或账单而非本地 token 乘单价。 |

来源为工作机 `@agentclientprotocol/codex-acp@2.9.0` 的发布包 `dist/index.js`（`createUsageUpdate`、`buildPromptUsage`、`buildQuotaMeta`、`buildStatusMessage`）、同仓 CLI 的只读联调及以下官方接口。 [Codex ACP](https://github.com/agentclientprotocol/codex-acp) · [Codex App Server](https://learn.chatgpt.com/docs/app-server) · [Codex 命令](https://learn.chatgpt.com/docs/developer-commands) · [OpenAI API 组织 Usage](https://developers.openai.com/api/reference/resources/admin/subresources/organization/subresources/usage) · [OpenAI API 组织 Costs](https://developers.openai.com/api/reference/resources/admin/subresources/organization/subresources/usage/methods/costs) · [OpenAI API 速率](https://developers.openai.com/api/docs/guides/rate-limits)

### 可设置和可操作项

| 栏目 | 设置或操作 | 作用域及入口 |
| --- | --- | --- |
| 模型和推理 | 模型、推理强度、支持时的快速服务档位、计划/默认协作模式、沙箱权限模式 | ACP 会话配置项。模型、推理、快档、协作和权限模式均已接入 Windrose，按适配器实际选项显示，不提供 `agent-full-access`。快速档也改变资源消耗口径。 |
| 轮次与会话 | 工作目录/附加目录、模型与 provider、推理/摘要或输出详细度、权限/审批策略、服务档位、会话标题、归档或分叉、上下文压缩、目标、审查、中止或引导在途轮次 | App Server 的 thread/turn API 或原生命令。部分设置只在新建/恢复或新一轮开始时生效，部分动作要求显式能力。不应跨会话应用。 |
| 默认路由与模型输出 | 默认模型与审核模型，自定义 provider 与端点、凭据来源、环境变量、请求重试和超时、上下文窗口/压缩阈值、思考摘要和输出详细度 | 个人/项目/命名配置档的 `config.toml`。App Server 可读有效配置和写个人配置项，项目配置还受信任判定。受管设置可能覆盖默认或拒绝覆盖。 |
| 权限与网络 | 审批请求和审查人、文件系统可写根、隔离档、Shell 环境继承、网络/代理与域规则、Web 搜索和工具权限 | 会话可选受约束的权限档。详细配置由本机/项目/管理规则决定。作业反馈 “允许某次请求” 与改变整个权限档是不同动作。 |
| 扩展和行为 | MCP 服务器、环境或凭据引用、插件/技能/连接器、钩子、功能开关、子 Agent 定义与并发/深度、指令文件/记忆、遥测和通知 | 多数为工具级/项目级配置，部分 App Server 方法可查询、登录或启用。App Server 的应用可见性和工具权限不等于登录到连接器。 |
| 账户动作 | 登录/取消/退出、外部认证管理、在符合资格时消费额度重置权益。组织管理员可管理 API 项目/预算权限 | 工具/账户级原生入口。刷新状态与重置/退出需分别处理。个人或组织套餐、计费和管理员配置归提供商。 |

[Codex 配置参考](https://learn.chatgpt.com/docs/config-file/config-reference) · [Codex 权限](https://learn.chatgpt.com/docs/permissions) · [Codex App Server](https://learn.chatgpt.com/docs/app-server) · [Codex ACP](https://github.com/agentclientprotocol/codex-acp)

## Hermes Agent

### 可展示状态

| 项目 | 可取字段与入口 | 证据及范围 |
| --- | --- | --- |
| 版本、profile 和 Gateway | ACP `initialize`、`hermes gateway status`、官方 dashboard `GET /api/status`。可见版本、安装类型、运行 profile、Gateway 进程/状态、版本检查、各组件状态，视运行方式可有队列/排空、依赖、宿主资源和服务连接信息。 | 本机 ACP 版本和 `hermes dashboard --status` 入口已核对。Dashboard / Gateway HTTP 字段来自安装源码及上游资料，需验证启动模式、权限和接口版本。Windrose 子进程终止与 Hermes Gateway 生命周期不同。 |
| 凭据、模型和路由 | 模型选择器、原生 profile 配置、Gateway `session.info`。可见 provider、当前/默认/备用模型、模型目录、能力、服务档、配置来源、认证提示、工具集、凭据槽或认证存在性。Dashboard 有 Portal 和工具路由状态，模型目录可能包含账户无权调用的模型。 | 本机 ACP 可读 legacy `models` 并确认设置。经许可可用 CLI/dashboard 探测，不读取或回传原始密钥。 |
| 提供商账户用量/额度 | `hermes usage --provider … --json`，无需启动会话。字段包括 provider、source、title、plan、fetched_at、各额度窗口比例/重置时间/描述、details、unavailable_reason。当前内置 fetcher 有 OpenAI Codex、Anthropic、OpenRouter，provider 插件可补。可能是订阅窗口、积分余额或其他描述。 | 本机 CLI 帮助与实现已核对。当前默认通道只读查询退出码为 1，暂无可用快照，此结果无法单独确定是否登录。每个 provider 和凭据均需验证。无快照可因不支持、缺凭据或失败，不能显示 0。此入口查询 provider 账户，其覆盖范围与 Hermes 发过的派发不同。 |
| 模型接口限流 | Gateway `session.stats` / `session.usage` 中可选 `rate_limit`。来源是 provider 响应，可能含请求或 token 等桶与重置时间。 | 本机源码。服务商没返回可靠限流信息时为空，和上一行的账户订阅量分开。 |
| 上下文与本轮数据 | ACP `usage_update` 给窗口占用。Hermes 本机的 `PromptResponse.usage` 由会话累计计数投影，含输入/输出/总量、可选思考和缓存读。Gateway 增加缓存写、调用数、压缩次数、最近轮输出、平均延迟、tokens/s、上下文估算来源、备用模型和运行子 Agent。 | 本机 0.22.3 Gateway ACP 源码。累计用量不要逐轮累加。如果做差，需要同会话、同计数段的上下边界，处理恢复、压缩、复位和路由变化。原生 `--usage-file` 是另一执行面，非当前 ACP 回包。 |
| 历史成本与会话 | Dashboard `GET /api/analytics/usage` 或 `hermes insights`。本机 `state.db` 有按 session 的输入/输出、缓存读写、推理、调用数、估算与实际成本及成本来源状态等。可按天、模型、来源看历史统计。 | 本机 schema 与 CLI 参数有证。Dashboard 资料提示其分析默认可能关闭并为局部估算，辅助模型、重试、回退和缓存写等可能覆盖不足。有 `actual_cost_usd` 字段也须确认有值和来源后再标实际。 |
| 原生会话与运行过程 | ACP 会话列表、加载/恢复/分叉、标题状态更新、文字/思考/工具进度、审批请求、diff 等。更丰富的原生 Gateway / dashboard 可查询会话历史、最新活动、provider/model、待处理请求、子 Agent、运行状态和计划。 | 本机 ACP 已验基础列表/续聊。新版 Gateway 创建的部分会话被 ACP 列表漏掉，Windrose 当前对所在项目的 ACP 会话只读补查。 |
| 管理与诊断 | Dashboard/CLI 还有启用的技能、MCP 集成、日志、排程和上次运行、消息渠道、Webhooks、Host CPU/内存/磁盘/运行时间、更新状态。 | 上游和本机源码可定位。部分页面是扩展组件，按配置启用。诊断日志需过滤敏感内容，独立于用量数据。 |

本机源码入口为 Hermes checkout 的 `acp_adapter/gateway_server.py`、`acp_adapter/gateway_session_meta.py`、`gateway/session_usage.py`、`hermes_cli/subcommands/usage.py` 和 `agent/account_usage.py`。版本对照以工作机 0.22.3 为准。 [Hermes ACP](https://hermes-agent.nousresearch.com/docs/user-guide/features/acp) · [Hermes CLI 命令](https://hermes-agent.nousresearch.com/docs/reference/cli-commands) · [Hermes Dashboard](https://hermes-agent.nousresearch.com/docs/user-guide/features/web-dashboard) · [本机版本 account_usage 源码](https://github.com/NousResearch/hermes-agent/blob/5b147ab036d6d19131bff8d20701b5001eab844a/agent/account_usage.py)

### 可设置和可操作项

| 栏目 | 设置或操作 | 作用域及入口 |
| --- | --- | --- |
| 会话模型与推理 | 主模型/提供商、推理等级、显示/隐藏推理、支持路由下 Fast 或服务档、回到 profile 默认 | ACP 模型选择器与版本限定的原生控制。Windrose 已接模型、会话级推理调整和权限模式。Hermes 0.22.3 用 `/reasoning` 查询和设置。强度是否被 provider 接收依模型和路由。显示推理与改变推理预算是两类控制。 |
| 审批与工具 | ACP Default/Accept Edits/Don't Ask 模式、单次审批、允许的执行方式、终端后端/cwd、工具集与启停、MCP 服务及客户端传入连接 | 审批和工具选择分别存在于会话、启动和 profile 范围。Dashboard、Gateway、CLI 和 ACP 可用选项不同。全局工具集变更可能影响其他界面。 |
| 会话操作 | 标题、加载/恢复/分叉、取消、压缩、归档、导出或清理，原生平台可支持排队、引导、重试与还原 | 按会话控制。ACP、Gateway 和 dashboard 支持集不同。清理等操作具有独立权限和前置状态。 |
| Provider 路由 | 默认模型/provider、端点和 API 模式、备用路由、重试、认证来源、凭据池和选择策略、速率和优先档 | 主要为每个 profile 的 `config.yaml` / CLI / dashboard，凭据通过原生认证或秘密存储配置。 |
| 辅助模型、上下文与执行 | 压缩、视觉、审查、标题等辅助模型，以及上下文长度、压缩阈值、消息保留、缓存策略、最大迭代/委派并发、默认推理和响应行为 | 绝大部分为 profile 配置。Gemini/Anthropic 等特性取决于 provider 及其模型。 |
| 能力与宿主设置 | profile/工作目录、SOUL/指令、记忆与持久化、技能、工具和 MCP、代码运行和终端、权限与确认、Web/搜索/浏览器、消息渠道、Cron/Webhook、Dashboard、日志、遥测 | profile 或安装级。桌面/Dashboard 的配置表面比 ACP 广，仍需尊重工作机两层权限。 |
| 账户与运行管理 | provider 登录/退出、切换 profile、Gateway 生命周期、插件/更新、支持时消费 Codex 账户重置权益 | 原生 CLI/dashboard 动作。仅查看 Gateway 或额度时不执行会消耗权益的动作。 |

[Hermes 配置](https://hermes-agent.nousresearch.com/docs/user-guide/configuration) · [模型与辅助模型](https://hermes-agent.nousresearch.com/docs/user-guide/configuring-models) · [Hermes Profiles](https://hermes-agent.nousresearch.com/docs/user-guide/profiles) · [Hermes ACP](https://hermes-agent.nousresearch.com/docs/user-guide/features/acp) · [Hermes CLI](https://hermes-agent.nousresearch.com/docs/user-guide/cli)

## DeepSeek Harness

### 可展示状态

| 项目 | 可取字段与入口 | 证据及范围 |
| --- | --- | --- |
| 安装、profile 与能力 | CLI/npm 版本、profile（`acp`、`web`、`headless`、`sdk` 等）、ACP 名称/协议版本/已启用能力、本机 Host 运行和版本兼容状态。可见图像输入是否启用、登录路由所公布的模型及各自的强度。 | 工作机发布包和 ACP 握手可校验。ACP 自身无登录检查，`authenticate` 成功不代表推理凭据有效。版本不满足服务端模型要求时可能收到 `CLIENT_UPGRADE_REQUIRED`。 |
| DeepSeek Account 登录 | Harness Host 的 `account/watch` 提供是否存有凭据、变更或失效。 `account/getProfile` 有昵称、头像及平台脱敏的邮箱/手机号等。可另读受账户影响的通知和下次轮询等待。 | 本机 `dsh-deepseek-account` 及官方 Web/Host Remote 合同存在。Windrose 当前用 `deepseek-account` 路由，但尚未验证这些 Remote 的真实查询。存有凭据和已校验有效各自标记。 |
| DeepSeek Account 钱包 | Harness Host Remote `account/getBalance`，按 CNY/USD 返回充值钱包和赠金钱包的 Decimal 金额。登录失效、超时、无法读取余额分别处理。 | 本机包源码与上游合同。调用处使用官方 Harness 的账号服务，ACP 没公开钱包结构。账户的钱包信息不等同于使用速率或单模型并发额度。 |
| DeepSeek API Key 钱包、速率与费用 | 直连官方 API Key 可调用公开 `GET /user/balance` 判断可用、账户币种、总额、赠金和充值。官方 API 使用数据区分输入/输出/缓存命中与未命中，部分路由提供思考和详细用量。定价、并发/限流规则和账单在 API 平台。 | **单独的鉴权和计量路径。** 本机目前验证的是 Harness Account 路由，公开 API Key 余额未做本机鉴权实测。未查到同一 ACP/Host 合同中通用的实时剩余配额桶、重置时间或逐笔账单接口。官方 API 控制台及各第三方 provider 可另核对。 |
| 模型/路由及当前上下文 | ACP `configOptions` 有 opaque provider/model、当前模型和推理级别。 `usage_update` 提供基于本地 `tokenMeter` 的当前 `used/size`，只有提供商返回用量、运行时知道窗口且计量服务可用时才发。 | 本机模型与推理实测。当前 ACP 发布包的 `session/prompt` 成功结果只回 `stopReason`，无结构化逐轮 usage/cost。应把上下文值显示为该工具的占用估算。 |
| 精确用量与性能 | Harness 原生事件中的 `assistant/message.data.usage` 及相关模型尝试/提供方响应数据可含详细 token，具体由 adapter 决定。原生 `sessionStats` 从全持久日志投影轮次、步数、LLM/工具时长、首 token 延迟及样本数、解码时长及对应输出 token。Host 会话快照、历史、实时流或只读日志可供采集。 | 本机包 `dsh-session-stats`、`dsh-api-session-controller`、`dsh-session-persistence-jsonl` 与上游文档。需核对工作 profile 是否装配、去重、失败/重试、缓存字段和是否轮次累计。可按提供商路由单价估算，不能据此生成官方账单。 |
| 任务、会话、工作区 | ACP 列会话/续聊/关闭、文字/思考、工具生命周期、一次性审批和配置更新。Web/Host 或支持的 SDK 可查询正在运行/等待/已结束的会话、队列、消息历史、模型路由、归档、工作区、后台任务及子 Agent 等状态，按装配配置决定。 | 本机 ACP 基础已验。发布包特别说明 ACP 不回放历史，也不公开原生的 todos/面板、计划、终端视图、命令、人机交互问答或原生 rich tool 卡片。部分能力经更丰富的 Host 界面可见。 |
| 集成、配置与运维 | 原生工具/插件、MCP 服务、权限、会话日志/索引、工作区、Web UI 文件和路径状态、模型目录/凭据线索、服务错误和诊断。配置目录可读 schema、插件来源和应用的 profile。 | 来源是官方配置目录和本机插件。权限与页面是不是已启动需要另验证。 `dsh --dump-config` 可能带有效配置，显示时只取允许字段。 |

本机核对了 `@deepseek-ai/dsh-acp@0.2.2-rc.5` 发布包 `lib/index.js` 的 `usageUpdate` 和轮次返回逻辑，以及 `dsh-deepseek-account`、`dsh-session-stats` 和会话控制器的包文档与接口。 [DeepSeek ACP 发布包说明](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/acp/acp/README.md) · [账号服务与 Remote](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/account/deepseek-account/README.md) · [会话统计](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/session/session-stats/README.md) · [Host 会话控制器](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/api/session-controller/README.md) · [API 钱包](https://api-docs.deepseek.com/api/get-user-balance/) · [API 定价与并发](https://api-docs.deepseek.com/quick_start/pricing/)

### 可设置和可操作项

| 栏目 | 设置或操作 | 作用域及入口 |
| --- | --- | --- |
| 每个会话的模型 | 选择 provider/model 与该模型公布的 `reasoning_effort`，例如某型号的关/低/高/最大 | 当前 ACP `session/set_config_option` 已接入 Windrose。选项值是不透明原生 ID。更改只对尚未准备的新模型步骤生效，续聊恢复会话保存的当前值。 |
| 路由与默认模型 | 默认 provider/model/effort、DeepSeek 官方 API Key 或账号登录、自定义/第三方 provider、名称、API 协议/地址、目录、密钥引用、输入模态、上下文窗口、输出上限、reasoning 映射、重试/超时/请求兼容字段、按模型特殊覆盖 | Web Settings Models 或对应 profile 的 `cordis.patch.yml`。Web 选择模型还可更新新 Web 会话的默认值，作用域与 Windrose 的 ACP 单会话选择不同。账号模型目录跟随服务端，必要时可按模型配覆盖项。 |
| 会话生命周期 | 创建时选工作目录和 MCP，支持恢复、关闭和取消。原生 Host 支持时可改标题、归档、分叉、管理队列及后台任务 | ACP 生命周期仅公开其声明的子集，结构化的 Web/Host/SDK 功能按 profile。关闭、归档和删除的生命周期含义分别处理。 |
| 权限与工具 | ACP 单次允许/拒绝、给该会话传入 stdio 或 Streamable HTTP MCP。Host 侧权限预设和工具规则、命令执行、文件系统隔离、工作区路径、MCP CRUD、工具组/技能、Shell 与 Web 搜索 | 通过原生会话/Host/配置档。当前 ACP 没提供模式切换、ACP/SSE MCP transport 或终端工具交互。能力来自启动时装配。不能把 Web UI 的权限菜单当 ACP 设置。 |
| 执行、记忆与历史 | Agent loop 步数/超时、子 Agent 预设与管理、上下文压缩、工具结果裁剪、工具日志、会话目录与持久化、索引、会话日志设置、反馈与数据共享 | 以生成的插件配置目录和 profile 为准。Web 展示、日志和遥测可配置。传输/生命周期重建由实际 profile 的热重载策略决定。 |
| 账户与 Host 设置 | 账号登录/登出、API Key 写入或删除、profile、启动路径、工作区、插件开关和启停、Host 监听/访问、界面语言与样式、通知、更新 | 支持的原生工具入口和 profile 配置。认证材料由官方存储管理，展示存在性或脱敏摘要。Web 控制不跨 profile 自动生效。 |

[DeepSeek Harness 模型设置](https://deepseek-harness.github.io/deepseek-harness/en/guide/providers) · [Harness profile 架构](https://deepseek-harness.github.io/deepseek-harness/en/reference/) · [生成配置目录](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/config-catalog.md) · [DeepSeek ACP](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/acp/acp/README.md) · [Host 会话控制器](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/api/session-controller/README.md)

## Windrose 当前采集边界

Windrose 可以读取登记工具入口可执行性、任务/派发状态、PID 与启动时间、核对状态、会话记录、失败原因与成果。派发已保存明确要求的 `modelId`、`reasoningEffort`，以及速度档、权限模式和协作模式。它们是用户设置，实际推理路由、使用量和提供商最终计费要由对应工具的运行或账户证据确认。工具可执行状态检查更轻，和模型目录探测、账户读取分开。 [工作机服务规格](workstation-service.md)

工具中心按项目和工具展示队列、运行状态及近期派发，并读取以下[原生状态](../src/tools/status-providers.ts)：

- **Codex** 通过 App Server 读取认证、订阅额度、账户用量和生效配置。启动参数或环境变量改写了配置时不读取。
- **Hermes** 通过 CLI 读取提供商额度和 Gateway 状态，并从 `state.db` 汇总当前项目的 ACP 会话用量与费用。
- **DeepSeek Harness** 只读取已安装版本和配置档。钱包、余额和历史费用标为未提供入口。
- **其他工具**暂无原生状态来源。

已有结束时间时可计算派发时长。新派发收集适配器报告的上下文、token、费用、工具调用次数和首段可见输出耗时，按工具原始口径记录。旧派发及工具未报告的字段保持缺失。完整事件流、付费账单归因和模型首 token 延迟仍需要对应工具提供证据。 [工作机服务规格](workstation-service.md) · [Codex ACP](https://github.com/agentclientprotocol/codex-acp)

状态显示至少保留工具/profile、provider 与认证路由、来源、采集时间和覆盖范围。只有明确识别出同一账号/组织、同一计量桶时才合并额度。未登录、该入口不提供、值为空、缓存过期、读取失败、实际为 0 各是可区分的显示状态。设置展示同时标明请求值、有效值、作用域和管理锁定。一个动作如果修改账户、重置权益、改全局文件、扩大权限或清理会话，需要明确它与只读状态查看的差别。
