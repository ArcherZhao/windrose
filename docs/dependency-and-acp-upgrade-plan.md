# Windrose 依赖全量升级与目标版本 ACP 能力分析方案

状态：依赖升级和主要能力已实现，部分工具的实机验收未完成，见 Phase 2 验收记录。版本号为当时的目标，现行版本以 [package.json](../package.json) 和 `adapters/` 为准。运行中补充后来改用 [ACP v2 原生追加](acp-v2-native-steering-plan.md)。

> 核对日期：2026-12-18  
> 适用仓库：`windrose`（Node.js `>=26.9.0 <27`，`pnpm@10.11.0`）

## 1. 升级目标与范围

本文档规划将 Windrose 当前 [package.json](../package.json) 中所有可升级依赖以及本机外部 ACP CLI（Antigravity `agy`）升级至**当前最新稳定版**（仅取 npm `latest` 正式发行版与 CLI 稳定渠道，排除 `preview`、`beta`、`rc`、`canary` 等预发布版本），并基于**升级后的目标稳定版本**重新梳理 Codex、Claude Code、Antigravity 的 ACP 能力矩阵、协议边界与 Windrose 的务实分阶段接入方案。

先按工作机拆分可选工具依赖，再升级版本和接入新能力。Windrose 核心（包括 ACP 客户端 SDK）始终安装，Codex 与 Claude ACP 适配器由各工作机按实际使用需求分别安装，Hermes、DeepSeek、Antigravity 等外部工具继续使用本机登记的命令。Phase 0A、0B、0C 分别完成安装边界调整、核心依赖升级、工具版本升级与协议兼容验证。

> 版本策略与协议成熟度区分：下表列出的全部依赖均为各自当前的**最新稳定发行版**（例如 `codex-acp` 选用 `2.16.1` 而非 `2.16.1-preview.4`，`claude-agent-acp` 选用 `0.118.1` 而非 `0.118.1-preview.4`，`agy` 选用稳定版 `1.5.32`）。注意 `@agentclientprotocol/sdk@2.15.0` 虽然是稳定版 npm 包，但其内部按 ACP 规范分三层导出：默认主入口为 **ACP v1 Stable**，`/unstable` 为 **ACP v1 Unstable（RFD 扩展，如 `session/options`、`session/rewind`、`quota/status`）**，`/experimental/v2` 为 **ACP v2 Preview**（尚在 `v2.0.0-beta.7`，不建议现阶段切换）。

### 1.1 依赖升级总表

| 分类 | 包 / 工具 | 当前版本 | 目标版本 | 变更级别 | 升级影响评估 |
| --- | --- | --- | --- | --- | --- |
| ACP 适配器（可选） | `@agentclientprotocol/codex-acp` | `2.9.0` | **`2.16.1`** | Minor (+7) | **高**：含 `fast-mode` 枚举值破坏性变更、审批命令格式变更、版本号白名单更新；同时新增多项关键能力 |
| ACP 适配器（可选） | `@agentclientprotocol/claude-agent-acp` | `0.117.1` | **`0.118.1`** | Minor (+1) | **低**：新增标准 `session/rewind`、修复孤儿进程与探测开销，向下兼容 |
| ACP 核心 | `@agentclientprotocol/sdk` | `2.9.1` | **`2.15.0`** | Minor (+6) | **低–中**：Schema 升至 `v1.38.0 / v2.0.0-beta.7`，解析性能优化，需回归 TypeScript 类型检查 |
| 外部 CLI | `agy`（Antigravity CLI） | `1.5.14` | **`1.5.32`** | Patch (+18) | **低**：修复 `session/list`、`fork` 回滚、新增 `/usage`，升级后需重新登录并复验握手 |
| 服务端核心 | `@fastify/static` | `10.1.12` | **`11.0.0`** | **Major** | **低**：`dotfiles` 默认值由 `'allow'` 变为 `'ignore'`，符合 Windrose 安全预期 |
| 服务端核心 | `ai` | `7.0.187` | **`7.1.14`** | Minor | **低**：Windrose 仅使用 SSE/JSON 流与 schema 辅助工具，7.1 完全兼容 |
| 服务端核心 | `fastify` | `5.12.8` | **`5.12.10`** | Patch | **极低** |
| 服务端核心 | `yaml` | `2.8.3` | **`2.9.1`** | Minor | **极低** |
| 前端与构建 | `@base-ui/react` (dev) | `1.9.0` | **`1.10.0`** | Minor | **低**：前端基础组件库，Phase 0B 需回归浏览器端到端交互 |
| 前端与构建 | `vite` (dev) | `8.3.8` | **`8.4.4`** | Minor | **低** |
| 前端与构建 | `@vitejs/plugin-react` (dev) | `6.3.0` | **`6.3.1`** | Patch | **极低** |
| 前端与构建 | `lucide-react` (dev) | `1.85.0` | **`1.94.0`** | Minor | **极低** |
| 前端与构建 | `streamdown` (dev) | `2.8.1` | **`2.8.3`** | Patch | **极低** |
| 前端与构建 | `tw-animate-css` (dev) | `1.4.0` | **`1.5.0`** | Minor | **极低** |
| 测试工具 | `@playwright/test` (dev) | `1.59.1` | **`1.66.1`** | Minor | **低**：升级后需同步执行 `pnpm exec playwright install` 更新浏览器内核 |

> 其余依赖（`diff@9.0.0`、`web-push@4.0.0`、`react@19.3.1`、`react-dom@19.3.1`、`lexical@0.54.0`、`@lexical/react@0.54.0`、`@shadcn/react@0.3.1`、`tailwindcss@4.3.5`、`@tailwindcss/vite@4.3.5`、`class-variance-authority@0.7.1`、`clsx@2.1.1`、`tailwind-merge@3.7.3`）当前已为最新。

---

## 2. 依赖升级明细与破坏性适配

### 2.1 `@agentclientprotocol/codex-acp`（`2.9.0 → 2.16.1`）

跨 7 个 minor 版本（底层内置 `@openai/codex` 由 `0.171.0` 升至 `0.178.0`），有以下 **两处必须同步修改的破坏性适配点**：

#### 适配项 A：`fast-mode` 枚举值由 `off/on` 改为 `off/fast/ultrafast`（`2.16.0` `#902`）

- **上游变更**：
  - 选项 ID 保持为 `fast-mode`（名称 `"Speed"`，分类 `"speed"`），对所有 v1/v2 客户端统一为 `select` 类型（无论是否声明 `boolean` 配置能力）。
  - 合法值改为 `off`（Standard）、`fast`（Fast）、`ultrafast`（Ultrafast），仅列出当前模型支持的档位；若模型均不支持则省略该选项。
  - **破坏性行为**：继续发送旧切换值 `"on"`、`true`、`false` 会直接返回 JSON-RPC **`-32602`**（在 `session/new`/`resume` 初始 `configOptions` 中会被忽略）。
- **Windrose 受影响位置与改法**：
  1. **前端选择器** [dispatch-model-picker.jsx](../web/src/dispatch-model-picker.jsx)：
     - 当前 `binarySpeed` 写死了检查 `"on"` 与 `"off"`，`changeFastMode()` 写死了下发 `"on"`，文案回退写死了 `speedValue === "on"`。
     - 建议调整为：
       - 当 `speed.choices` 恰好只有 `off` + `fast` 两档时，若保留快捷开关按钮，下发值改为 `"fast"` / `"off"`；当出现 `ultrafast`（3 档）时自动使用已有的 `<ConfigurationSelect>` 下拉框。
       - 兜底标签同时兼容 `"fast"`（快速）、`"ultrafast"`（极速）、`"off"`（普通）。
  2. **历史持久化与回显兼容**（共三处数据源，均需覆盖）：
     - `recent_composer_settings` 表（[store.ts](../src/server/store.ts) 的 `composerDefaults()` / `recordPromptSent()`）：可能存有升级前写入的 `fastMode: "on"`。
     - `assignment_metrics.telemetry` 字段（[store.ts](../src/server/store.ts) 的 `sessionTelemetry()`）：续聊旧 Codex 会话时会读取其中的 `sessionSettings.fastMode` 回显为 `observedSpeed`。
     - `assignment_options.session_options` 字段：历史派发/草稿可能存有 `"fast-mode": "on"`。
     - 建议在读取上述来源或 [adapter.ts](../src/tools/adapter.ts) / 前端做选项校验时，当目标工具目录中 `fast-mode` 不含 `"on"` 但含 `"fast"` 时，将旧值 `"on"` 平滑归一为 `"fast"`，避免已有最近默认设置或旧会话续聊报“所选设置在当前模型上不可用”或触发 `-32602`。
  3. **标签与测试更新**：
     - [session-settings.ts](../src/tools/session-settings.ts) 中 `sessionOptionLabels["fast-mode"]` 可从 `"快速模式"` 统一为 `"速度档"`（与 [composer-model-settings.js](../web/src/composer-model-settings.js) 一致）。
     - 同步更新 [adapter.test.ts](../src/tools/adapter.test.ts)、[main.test.ts](../src/server/main.test.ts)、[dispatch.spec.ts](../scripts/browser/dispatch.spec.ts) 与 [ui.spec.ts](../scripts/browser/ui.spec.ts) 中的测试夹具。

#### 适配项 B：Codex 版本白名单与命令审批 `rawInput.command` 格式（`2.16.1` `#821`）

- **上游变更**：
  - `2.16.1` 修复了同一 `toolCallId` 在 `tool_call` 启动与 `session/request_permission` 审批中 `rawInput.command` 不一致的问题：审批请求中的 `rawInput.command` 现在**保留完整执行命令与 shell wrapper**（例如 `/bin/zsh -lc 'cat a; cat b'`），不再提前剥离 shell 前缀（仅 `title` 去掉 wrapper）。
- **Windrose 受影响位置与改法**：
  1. [approval.ts](../src/tools/approval.ts) 的 `isSupportedCodex()` 目前精确锁死 `version === "2.9.0"`。升级到 `2.16.1` 后如果不更新，会同时静默关闭：
     - Codex 会话内命令审批（[adapter.ts](../src/tools/adapter.ts) 的 `requestPermission` 处理器）
     - Codex 优雅 `session/cancel` 停止（[adapter.ts](../src/tools/adapter.ts) 的 `stopListener`）
  2. 需同步核对 `readCommandApproval()` 的字段白名单：
     - `readCommandApproval()` 对 `params`、`toolCall`、`rawInput`、`options` 使用了严格全键白名单校验，需实机核对 `2.16.1` 实际发出的审批请求字段集合（包括可选 `cwd` 是否可能省略或存在新增字段），避免任何字段差异导致审批回落为 `needsInteraction`。
     - 同步更新 `isSupportedCodex()` 至 `2.16.1`（或改为受控版本集合 + 契约测试守护）。

---

### 2.2 `@agentclientprotocol/claude-agent-acp`（`0.117.1 → 0.118.1`）

- 无破坏性 API 变更，主要收益为稳定性与标准能力对齐：
  - 新增标准 `session/rewind`（v1/v2）。
  - 修复并发会话请求重叠导致**残留孤儿 Claude Code 进程**（`#1860`），直接减轻 Windrose 托管进程清理压力。
  - 探测路径跳过 session hooks 与 MCP 启动（`#1836`），加速模型/设置探测。
  - 修复非 `diffPatch` 客户端在 Write 审批时缺少旧文本（`#1857` / `#1859`）、空会话 `fork` 失败（`#1840`）、新会话未显示实际运行模型（`#1832`）。
  - 底层 `@anthropic-ai/claude-agent-sdk` 升级至 `0.3.347`。

---

### 2.3 `@agentclientprotocol/sdk`（`2.9.1 → 2.15.0`）

- **协议 Schema 升级**：由 `v1.34.0 / v2.0.0-beta.1` 升至 **`v1.38.0 / v2.0.0-beta.7`**，补齐标准 `session/rewind`、`session/options`、`quota/status` 等最新类型与绑定。
- **性能与协议修复**：
  - `2.13.1`：重构 `session/update` 解析，按 tag 精准分发，不再为未命中分支构造 `ZodError`，高频流式输出 CPU 开销显著下降。
  - `2.13.2`：v2 完整保留服务端错误 `data` 字段（保证 `thread_active_writer` 等结构化错误诊断不丢失）。
  - `2.10.0`–`2.12.0`：完善 MCP-over-ACP 会话准入检查与取消信号。
- **Windrose 影响**：现有导入均位于 [adapter.ts](../src/tools/adapter.ts)、[session-discovery.ts](../src/tools/session-discovery.ts)、[session-settings.ts](../src/tools/session-settings.ts)、[telemetry.ts](../src/tools/telemetry.ts)、[tool-activity.ts](../src/tools/tool-activity.ts)、[delivery-evidence.ts](../src/tools/delivery-evidence.ts)，均为稳定导出或类型导入，预计无破坏性编译错误；后续调用 unstable v1 方法（如 `session/options`、`quota/status`）时从 `@agentclientprotocol/sdk/unstable` 引入。

---

### 2.4 非 ACP 依赖升级要点

- **`@fastify/static`（`10.1.12 → 11.0.0`，主版本升级）**：
  - **唯一破坏性变更**：`dotfiles` 默认值由 `'allow'` 改为 `'ignore'`（点文件与点目录请求返回 `404`）。
  - **Windrose 核对**：[main.ts](../src/server/main.ts) 仅用于托管编译后的 `dist/` 静态前端，且已有 `allowedPath` / `onFile` 拦截私有文件，不托管 `.well-known` 等点路径。默认忽略点文件是**正向安全加固**，无需传 `dotfiles: 'allow'`。回归 [pwa.test.ts](../src/server/pwa.test.ts) 即可。
- **`ai`（`7.0.187 → 7.1.14`）**：
  - Windrose 仅使用 `JsonToSseTransformStream`、`parseJsonEventStream`、`jsonSchema`、`DataUIPart`/`TextUIPart` 和测试辅助 `simulateReadableStream`（见 [task-event-stream.ts](../src/server/task-event-stream.ts)、[web/src/task-event-stream.js](../web/src/task-event-stream.js)、[dispatch-runtime.ts](../src/server/dispatch-runtime.ts)），7.1 向下兼容。
- **其余小版本依赖**：
  - `fastify`、`yaml`、`@base-ui/react`、`vite`、`@vitejs/plugin-react`、`lucide-react`、`streamdown`、`tw-animate-css` 均为常规 minor/patch 升级（`@base-ui/react@1.10.0` 随 Phase 0B 浏览器 E2E 回归弹出层、选择器等交互组件）。
  - `@playwright/test` 升至 `1.66.1` 后，需执行 `pnpm exec playwright install` 更新对应浏览器内核。
- **外部 CLI `agy`（`1.5.14 → 1.5.32`）**：
  - 执行 `agy update` 升级至 `1.5.32+`，按 [extra-tools.md](./extra-tools.md) 完成 `agy acp --login` 并重新采样 `initialize` 能力声明。

---

## 3. 目标版本 ACP 能力全景分析

以下分析基于**升级完成后的目标稳定版本**：
- **`@agentclientprotocol/codex-acp@2.16.1`** + **`@agentclientprotocol/sdk@2.15.0`**
- **`@agentclientprotocol/claude-agent-acp@0.118.1`** + **`@agentclientprotocol/sdk@2.15.0`**
- **Antigravity `agy acp`（原规划基线 `1.5.14`、目标 `1.5.32`，Phase 2 实机验收版本为 `1.6.1`）**

> 升级后最显著的变化是 **Codex `2.16.1` 与 Claude `0.118.1` 在标准 ACP 能力上大幅对齐**——此前只有 Claude 支持的 `session/options`、`quota/status`、`_session/read`、`session cursors`，以及此前仅限 AIR 的 `session/rewind`，在目标版本里都已实现双端支持；同时 `codex-acp` 在 `2.11.0+` 也补齐了 ACP v2 `session/prompt` 原生 steer。

### 3.1 目标版本能力矩阵（参考全景，非全部纳入近期排期）

本表保留制定方案时的能力分析和 Windrose 实现基线。Phase 2 的交付与实机验证进展见下文[验收记录](#phase-2-实机验收记录2026-12-20)。

| 能力域 | 协议层级 | Codex (`2.16.1`) | Claude Code (`0.118.1`) | Antigravity (`agy acp`) | Windrose 现状 | 近期排期建议 |
| --- | --- | --- | --- | --- | --- | --- |
| **执行中 Steer** | v1 预标准扩展 / v2 原生 | v1 用 `_session/steering`；v2 普通 `session/prompt` 原生 steer（斜杠命令及 review/compact 期间等待） | v1 用 `_session/steering`；v2 原生 `session/prompt` 直接 steer（有未决交互时降级排队） | 无能力声明，并发发第二条 `session/prompt`（有边界与 `-32603` 缺陷） | 未接入 | **Phase 2 核心**（v1 接 `_session/steering`） |
| **会话选项预检 `session/options`** | ACP Unstable (v1/v2) | **支持**（`2.11.0+`） | **支持** | 未声明 | `readToolSettings` 靠建空会话再关 | **Phase 1 核心** |
| **会话初始配置 `configOptions`** | ACP Unstable (v1/v2) | 支持在 `new`/`load`/`resume`/`fork` 直接传初始数组 | 支持在 `new`/`load`/`resume`/`fork` 直接传初始数组 | 未声明 | 建完会话后逐个调 `set_config_option` | **Phase 1 核心** |
| **账户额度 `quota/status`** | ACP Unstable (v1/v2) | **支持**（`2.14.0+`/`2.15.0+`，含 `quota/status_update` 与 `-32003`） | **支持**（`quota/status`、`quota/status_update`） | 无标准接口（`1.5.31+` 提供 `/usage`） | 未接入 | **Phase 1 核心** |
| **整会话分叉 `session/fork`** | ACP Unstable (v1/v2) | 支持 | 支持 | `1.6.1` 实机握手已声明 `fork`，整会话分叉实机行为待验证 | 仅对 `codex` 硬编码开放 | **Phase 1 核心**（放开 Claude） |
| **可观测事件与命令流** | ACP Stable/Unstable | `agent_thought_chunk`、`plan_update`/`plan_removed`、`compaction_update`、`notice`、`session_info_update`、`available_commands_update` | 同左，另支持 `compaction_summary_chunk`、`prompt_suggestions_update` | 文本、思考、工具、`usage_update`、`available_commands_update` | 已消费文本、工具、`usage_update`、`config_option_update`、`diff` | **Phase 1 按需补消费**（谁消费谁开能力，含 `notice`/`compaction`/命令列表） |
| **认证状态 `auth/status`** | ACP Unstable (v1/v2) | `auth/status`、`auth/status_update`、`authenticate`、`logout` | 同左 | `authenticate`、`logout` | 仅正则识别认证报错 | **Phase 1 核心**（前置工具掉登录诊断） |
| **模式与受控配置项** | ACP Stable/Unstable | `session/set_mode` + `configOptions`（含 `speed` 三档；`mode` 含 `read-only`/`workspace-write`/`agent`/`agent-full-access`） | `session/set_mode` + `configOptions`（`default`/`acceptEdits`/`plan`/`auto`/`bypassPermissions` 等） | `session/set_mode`（`default`/`accept-edits`/`plan`） | 未调 `set_mode`；白名单 `fast-mode`、`collaboration_mode` | **Phase 1 按工具白名单开放非审批依赖模式**（排除 `agent-full-access` / `bypassPermissions` 等提权模式）；**`plan` 模式随 Phase 2 计划审批同步交付** |
| **提问与权限审批** | ACP Stable/Unstable | `elicitation/create`（`form`/`url`）+ 完整权限选项 | `elicitation/create`（`form`/`url`）+ 完整权限选项 | `elicitation/create`（`mode: "form"`，单选/多选/自由文本，需声明 `elicitation.form`）+ 权限回调 | `elicitation` 固定 `decline`；审批仅放行 Codex `execute` + `allow_once` | **Phase 2 核心** |
| **历史游标与定点分叉** | ACP Unstable (v1/v2) | **支持**（`2.12.0+` `cursor_update` + `session/fork(cursorId)`） | **支持**（消息前与轮次末尾游标 + `session/fork(cursorId)`） | 未声明 | 未接入 | **Phase 2 独立小迭代** |
| **子代理会话** | ACP Unstable (v1) / v2 | v1 `clientCapabilities.subagents` + `subagent_update` + 子会话 `session/cancel` | 同左 | 内部托管 | 未订阅 | **Phase 2 独立小迭代**（落地时再开能力） |
| **只读会话跟随 `_session/read`** | 预标准扩展 | **支持**（`2.13.0+`） | **支持** | 未声明 | 未接入 | **Phase 3 远期储备**（远程只读跟看终端会话，不抢写锁） |
| **外部 MCP (`mcpServers`)** | ACP Stable/Unstable | `stdio`、`http`、`acp`（MCP-over-ACP） | 同左（另含 `sse`） | 1.5.14 未声明 | 固定传 `[]` | **区分对待**：不做通用第三方 MCP 配置器；**`type: "acp"` 保留为 Phase 3 储备**（暴露 Windrose 自身记忆/工作台能力） |
| **系统提示词 `systemPrompt`** | ACP Unstable / 扩展 | 仅 `mode: "append"`（改写会触发 detach + reload） | `append` 与 `override` 均支持 | `_meta.antigravity.systemPrompt.append: true` | 经 [dialects.ts](../src/memory/dialects.ts) 拼进正文 | **Phase 3 独立专题评估**（牵动 MemoryService 与文件引用校验） |
| **原地回退 `session/rewind`** | ACP Unstable (v1/v2) | **支持**（`2.16.0+`） | **支持**（`0.118.0+`） | 未声明 | 未接入 | **暂不纳入**（只回退对话不回滚文件，优先用定点 `fork`） |
| **提供商路由 `providers/*`** | ACP Unstable (v1/v2) | `providers/list\|set\|disable` + `_providers/models` | 同左 | 未声明 | 未接入 | **暂不纳入**（凭据与路由隔离留在工作机本机工具配置） |
| **客户端宿主 `fs/*` / `terminal/*`** | ACP Stable (v1) | 均不调用 | 仅 v1 支持 `fs/*`，不调 `terminal/create` | 未声明 | 未开启 | **暂不纳入** |

---

### 3.2 重点能力契约与边界

#### 1. 执行中 Steer（`_session/steering` 与 v2 行为）
- **能力探测**：在 `initialize` 响应的顶层 `_meta.steering.supported === true` 判断（**顶层 `_meta`，不是 `agentCapabilities._meta`**）。
- **请求体**：
  ```json
  {
    "sessionId": "<id>",
    "prompt": [{ "type": "text", "text": "..." }],
    "_meta": { "steering": { "idleBehavior": "promptRequired" } }
  }
  ```
- **固定携带 `idleBehavior: "promptRequired"`，并以实际返回 `outcome` 为唯一分流依据**：
  - 返回 `injected`：输入已由原 turn 接管，Windrose **绝不重复派发**（注意：`claude-agent-acp@0.118.1` 在存在未决权限/提问审批时仍视为运行中 turn，会将消息以 `later` 优先级延后处理并返回 `injected`）。
  - 返回 `promptRequired`（如 turn 恰好结束，或 `codex-acp@2.16.1` 在等待计划审批时返回 `{ "outcome": "promptRequired", "reason": "noRunningTurn" }`）：适配器未消费该输入且未擅自起新 turn，Windrose 保留该输入排队、先处理未决审批并等待原 `session/prompt` 返回后，再通过常规 `session/prompt` 生命周期派发，保持会话独占锁、遥测与落库一致。
- **停止竞态与防重发不变量**：若当前执行已收到停止请求（`stopRequested`），禁止把 steer 自动降级为新的排队任务；若 `_session/steering` 传输失败、超时或结果未知，按“结果未知”处理，**禁止自动重排或重复发送**，交由用户确认。
- **v2 行为说明（`2.16.1` / `0.118.1` 已对齐）**：
  - `codex-acp@2.16.1` 与 `claude-agent-acp@0.118.1` 在 ACP v2 下均由普通 `session/prompt` 直接 steer 运行中的 turn（Codex 仅斜杠命令及 review/compact 期间等待；Claude 在有未决权限/提问请求时降级为 `later` 排队）。
- **Antigravity 策略**：`agy 1.6.1` 实机握手仍未声明 `_meta.steering.supported`，继续暂缓通用 Steer，等待工具原生能力声明后再评估。

#### 2. `session/options` 与初始 `configOptions`
- **能力探测**：v1 检查 `agentCapabilities.sessionCapabilities.options`。
- **探测边界（不可完全替代非默认模型探测）**：
  - `@agentclientprotocol/sdk@2.15.0` 的 `SessionOptionsRequest` 仅接受 `cwd`、`additionalDirectories`、`sessionId`，**没有 `modelId` 参数**；且 `codex-acp@2.16.1` 模型项内嵌的 `reasoningEfforts` 元数据仅对 JetBrains AIR 客户端输出（Windrose 不伪装 AIR）。
  - 因此：`session/options` 仅用于**默认模型探测**（无 `modelId`）及**带 `sessionId` 的恢复/分叉预检**，消除该路径下“建空会话再关闭”对会话历史和 `session/list` 的污染；当用户显式选择**非默认 `modelId`** 以探测该模型对应的推理强度和速度档位时，仍保留现有 `session/new` + `setSessionModel` + `session/close` 路径。
- **初始 `configOptions` 提交与确认契约**：
  - `session/new`/`load`/`resume`/`fork` 支持一次性传入初始 `configOptions` 数组以减少串行 `set_config_option` 往返，但上游规范允许适配器**按数组顺序执行并静默忽略**未知、过期或当前模型不支持的条目（不返回 RPC 错误，也不额外发 `config_option_update`）。
  - 因此 Windrose 必须按配置依赖顺序提交（`model` → `reasoning_effort` → `fast-mode` 及其他受控选项），并在 setup 响应返回后核对**所有请求项**的实际生效值；任一请求值未被确认时立即阻断 `session/prompt` 发送，禁止静默降级执行。

#### 3. 标准账户额度 `quota/status` 与 `-32003`
- **能力探测**：v1 检查 `agentCapabilities.quota`。
- **契约**：调用 `quota/status({})`（无需建会话）返回 `{ pools: [{ poolId, label, meters: [{ meterId, label, usedPercent, window, resetsAt, ... }] }] }`，并可消费 `quota/status_update`；触发限流/预算上限时返回标准错误码 **`-32003`**（`error.data` 可带 `poolId`、`meterId`、`resetsAt`），可直接接入 Windrose 工具状态面板与失败诊断。

#### 4. `clientCapabilities` 声明原则：严格“谁落地、谁声明”
在 [adapter.ts](../src/tools/adapter.ts) 中**禁止批量预开尚未消费的 `clientCapabilities`**，否则会破坏现有行为：
- **未适配 `type: "boolean"` 前禁止声明 `session.configOptions.boolean`**：否则 Claude 等适配器会把开关项下发为 `boolean` 类型，当前只认 `type === "select"` 的 [session-settings.ts](../src/tools/session-settings.ts) 和 [adapter.ts](../src/tools/adapter.ts) 会静默丢弃或校验失败。
- **未消费 `subagent_update` 前禁止声明 `subagents: {}`**：否则适配器会把原本按普通 `tool_call` 上报的子代理切到子会话流，导致现有 [tool-activity.ts](../src/tools/tool-activity.ts) 工具活动面板丢失子代理进度。
- **未接入游标消费前无需声明 `session.cursors` / `session.rewind`**。

#### 5. 划清 JetBrains AIR 私有扩展边界
`agentFileChangeReport`、`diffPatch`、`sessionFailure`、模型项内嵌 `reasoningEfforts`、`_session/archive` / `_session/unarchive`、`_session/rename`、`_session/batch_get`、`_session/list/subscribe`、`_session/async_task/stop`、`_session/goal` 以及 Claude 侧 `sessionWriterGuard` 均硬校验客户端声明 `_meta.jetbrains.air`。**Windrose 不伪装 JetBrains AIR 客户端**，避免引入私有 tool call 渲染契约与上游易变耦合。

#### 6. ACP v1 与 ACP v2（`v2.0.0-beta.7`）选型结论
虽然 `codex-acp@2.16.1` 与 `claude-agent-acp@0.118.1` 在 v2 下均已实现原生 `session/prompt` steer，但 **ACP v2 仍处于 `beta.7` 预览阶段尚未冻结，且 Antigravity / Hermes / DeepSeek 仍仅支持 v1**。因此**现阶段坚持 ACP v1 为主协议**，配合 `@agentclientprotocol/sdk@2.15.0` 的 `/unstable` 绑定与 `_session/steering` 即可覆盖全部核心需求；待 ACP v2 正式冻结后再评估切换。

---

## 4. 务实分阶段实施路线图

### Phase 0A：拆分可选工具依赖（保持现有版本）

#### 1. 依赖边界与目录结构

根目录保留 `@agentclientprotocol/sdk@2.9.1`、服务端依赖及前端构建、测试依赖。Windrose 通过 `Tool.command`、`Tool.args` 启动 ACP 子进程，两个 ACP 适配器均可独立安装。当前根目录的 Claude 适配器会引入 Claude Agent SDK 及对应平台的 Claude Code，Codex 适配器则会引入 `@openai/codex` 及对应平台的原生程序，拆分后可按工作机选择这两条依赖链。

```text
windrose/
├── package.json
├── pnpm-lock.yaml
├── adapters/
│   ├── codex/
│   │   ├── package.json     # @agentclientprotocol/codex-acp: 2.9.0
│   │   ├── pnpm-lock.yaml
│   │   └── .npmrc
│   └── claude/
│       ├── package.json     # @agentclientprotocol/claude-agent-acp: 0.117.1
│       ├── pnpm-lock.yaml
│       └── .npmrc
└── scripts/
    └── install-tools.ts
```

- 两个适配器包均为独立的私有 pnpm 项目，固定 `packageManager: "pnpm@10.11.0"`，提交各自的 `pnpm-lock.yaml`。从根 `package.json` 移除两个适配器，根锁文件相应裁剪。各适配器先沿用现有版本及其已锁定的传递依赖，核对拆分前后的实际解析版本，避免混入未计划的升级。
- 保留各包所需的原生平台依赖。Codex 状态探测通过 `realpathSync()` 识别适配器的真实入口，需要在相应安装目录沿用当前 `.npmrc` 的 `prefer-symlinked-executables=true` 设置。
- 三份锁文件随源码提交，工作机使用 `--frozen-lockfile` 安装。独立包适合本项目按工作机选择安装的方式。pnpm 的 `optionalDependencies` 默认仍会下载，`--no-optional` 会同时排除其他依赖所需的原生平台包，见 [pnpm 安装文档](https://pnpm.io/10.x/cli/install)。

#### 2. 按工作机安装

基础安装仅安装核心依赖和前端构建依赖。可手动独立安装任一适配器（以下为拆分完成后的命令）：

```sh
pnpm install --frozen-lockfile
pnpm run build

# 在使用 Codex 的工作机执行
pnpm --dir adapters/codex install --frozen-lockfile

# 在使用 Claude 的工作机执行
pnpm --dir adapters/claude install --frozen-lockfile
```

提供 `pnpm tools:install`（调用 `scripts/install-tools.ts`），复用 [配置路径解析](../src/config-path.ts) 和 [服务配置解析](../src/server/service-config.ts)，依据实际工作机配置中的 `tools[].command` 安装项目管理的适配器：

- 根据解析后的绝对命令路径匹配本仓库 `adapters/codex/node_modules/.bin/codex-acp`、`adapters/claude/node_modules/.bin/claude-agent-acp`，去重后执行对应目录的 `pnpm install --frozen-lockfile`。仅凭工具 ID 无法判定其由项目管理，例如 `id: "codex"` 也可以配置成工作机自行安装的 ACP 命令。
- 安装脚本遵循 `WINDROSE_CONFIG` 和现有配置文件选择规则。实际配置缺失时提示先准备配置；没有项目管理的适配器时正常结束。适配器安装失败时返回非零退出码，并指出失败的工具，允许重试。
- 新增 `tools:install` 部署步骤，更新 [README.md](../README.md) 的新工作机部署、升级、Claude 认证和冒烟说明。配置文件按实际需求登记工具，存在 `review.defaultToolId`、`review.fallbackToolId` 或 `review.toolOverrides` 时需保持与已登记工具一致。Claude 登录命令迁至 `pnpm --dir adapters/claude exec claude-agent-acp --cli auth login`。
- 依赖安装由部署命令显式触发。服务启动、工具探测、派发时应直接使用已安装的工具。后续取消登记某个工具时，安装命令仅处理当前所选工具，已安装的适配器仍可由用户独立卸载。未登记的工具不出现在新派发选项中，已登记但命令不存在的工具通过现有可用性与状态诊断显示未安装或不可用，用户补装后可重新探测。其他工具仍可正常工作，历史任务、会话及凭据继续保留。

#### 3. 配置与历史会话迁移

同步更新 [windrose.example.json](../windrose.example.json) 中项目管理的适配器路径：

| 工具 | 原命令 | 新命令 |
| --- | --- | --- |
| Codex | `./node_modules/.bin/codex-acp` | `./adapters/codex/node_modules/.bin/codex-acp` |
| Claude | `./node_modules/.bin/claude-agent-acp` | `./adapters/claude/node_modules/.bin/claude-agent-acp` |

现有工作机升级前，确认无正在执行的任务，停止 Windrose 服务并备份本地配置和 SQLite 数据库。迁移使用项目管理的适配器时保留原 `tool.id`、`args`、`env` 及认证配置，仅修改命令路径，并利用已有 `previousLaunchPaths` 映射保留对旧会话的访问。`sessionScopes()` 会将绝对启动路径纳入会话作用域，因此映射必须记录该工作机的实际旧、新绝对路径，方向为**新路径到旧路径**。例如：

```json
{
  "id": "codex",
  "name": "Codex",
  "command": "./adapters/codex/node_modules/.bin/codex-acp",
  "args": [],
  "previousLaunchPaths": {
    "/实际项目目录/windrose/adapters/codex/node_modules/.bin/codex-acp": "/实际项目目录/windrose/node_modules/.bin/codex-acp"
  }
}
```

该示例中相对 `command` 仍以配置文件所在目录为基准解析。Claude 按同一规则迁移，工作机已有外部工具的命令继续沿用。

**多历史作用域兼容（Phase 0A 必须同步补齐）**：当前 [dispatch-session.ts](../src/server/dispatch-session.ts) 的 `sessionScopes()` 仅计算单个 `previousScope`，且 [service-config.ts](../src/server/service-config.ts) 的 `previousLaunchPaths` 仅接受单值字符串。若工作机此前已迁移过项目目录（配置了 `project.previousCwd`）或已迁移过一次工具路径，再叠加本次适配器拆分会出现三类会话失联：
1. `project.previousCwd` 与 `tool.previousLaunchPaths` 并存时，原实现只保留 `(previousCwd, oldCommand)`，丢失升级前刚在 `(cwd, oldCommand)` 下产生的近期会话；
2. `project.previousCwd` 未通过 `activePreviousCwd()` 校验时，原实现会直接短路返回 `{ scope }`，连带使 `tool.previousLaunchPaths` 失效；
3. 工具连续两次迁移启动路径时，第二次迁移会覆盖丢弃最早路径对应的历史作用域。

因此 Phase 0A 需复用并扩展现有作用域迁移机制：将 `sessionScopes()` 演进为返回当前 `scope` 及**升级前实际有效的历史作用域集合**（`previousScopes`），`tool.previousLaunchPaths` 支持单步路径映射对象或按完整历史版本排列的映射数组（数组每项记录一个历史版本相对当前 `[command, ...args]` 的路径替换，避免按单路径长度对齐遗漏错时迁移的中间版本），并兼顾项目目录与工具路径两种先后迁移顺序，同时确保 `project.previousCwd` 未激活时不会阻断 `tool.previousLaunchPaths` 生效；同步扩展 [store.ts](../src/server/store.ts)、[main.ts](../src/server/main.ts) 与 [dispatch-runtime.ts](../src/server/dispatch-runtime.ts) 的历史作用域匹配，确保续聊、历史预览、分叉关联与记忆继承均不丢失。

迁移配置后，执行根依赖的冻结安装、`pnpm tools:install` 和前端构建，再启动服务；安装脚本遇到旧项目内命令路径时应提示对应迁移步骤。

#### 4. 测试与工具入口调整

- [scripts/smoke-tools.ts](../scripts/smoke-tools.ts) 的 Codex 默认命令改用新路径，保留 `WINDROSE_SMOKE_CODEX` 自定义命令；[scripts/smoke-workstation.ts](../scripts/smoke-workstation.ts) 通过更新后的示例配置或指定工作机配置执行对应工具。
- [status-providers.test.ts](../src/tools/status-providers.test.ts) 目前直接使用根目录实际安装的 `codex-acp`。改为创建临时适配器入口、对应包元数据和子进程测试夹具，仍通过真实的路径识别和模拟 App Server 核对账户状态、秘密过滤及失败诊断。
- 常规 `pnpm test` 与浏览器测试只依赖核心安装及模拟工具。实际工具验证通过独立冒烟命令执行，按安装与认证情况记录每个工具的结果。
- Phase 0A 单独验收后再升级版本，详见第 5.1 节。

### Phase 0B：升级核心与构建依赖

1. 将根 [package.json](../package.json) 中 ACP 客户端 SDK（`2.9.1 → 2.15.0`）、服务端和前端构建、测试依赖升级至第 1.1 节目标稳定版，更新根锁文件，执行 `pnpm install --frozen-lockfile` 与 `pnpm exec playwright install`。
2. 使用 Phase 0A 的现有版本适配器验证 ACP v1 Stable 客户端行为，覆盖派发、续聊、设置、审批和停止。回归静态资源托管、PWA、任务事件流、工作台构建及浏览器交互，详见第 5.2 节。

### Phase 0C：逐工具升级与破坏性兼容

1. 在 `adapters/codex/package.json` 中将适配器升级至 `2.16.1`，更新该包的锁文件并完成两项破坏性适配：
   - `fast-mode` 适配 `off` / `fast` / `ultrafast`（更新 [dispatch-model-picker.jsx](../web/src/dispatch-model-picker.jsx)、[session-settings.ts](../src/tools/session-settings.ts) 及测试夹具，并兼容 `recent_composer_settings`、`assignment_metrics.telemetry`、`assignment_options.session_options` 三处历史 `"on"` 值）。
   - 更新 [approval.ts](../src/tools/approval.ts) 中 `isSupportedCodex()` 版本门禁，并实机核验 `2.16.1` 审批 `rawInput.command` 与字段白名单，验证优雅停止契约。
2. 在 `adapters/claude/package.json` 中将适配器升级至 `0.118.1`，更新该包的锁文件。使用已登记 Claude 且完成认证的工作机，单独回归握手、派发、续聊和进程清理。
3. 在登记 Antigravity 的工作机将外部 CLI `agy` 升级至 `1.5.32`，完成登录复验并留存握手快照。
4. 每个工具单独使用对应的安装版本与握手信息进行验收，全部变更合并后再运行核心全量回归。工作机按需安装，工具未安装或未认证时记录对应实机验收待完成项。各工具的新能力在完成该工具升级验收后进入 Phase 1，按已声明且实际验证的 capability 接入。

### Phase 1：高收益无状态 ACP 能力（不改子进程模型，逐项开启对应 capability）

1. **`session/options` 预检 + 初始 `configOptions`（保留确认契约）**：
   - `readToolSettings()` 区分两条探测路径：无 `modelId`（默认模型）或带 `sessionId` 预检时，在 `capabilities.sessionCapabilities?.options` 存在下调用 `session/options`（不建空会话）；指定**非默认 `modelId`** 探测其推理强度与速度档位时，保留原有 `session/new` + `setSessionModel` + `session/close` 路径（未声明 `options` 能力时同理回退）。
   - `session/new` / `resume` / `fork` 按依赖顺序（`model` → `reasoning_effort` → `fast-mode` 及其他受控选项）合并传入初始 `configOptions`，减少串行 `set_config_option` 往返；**严禁仅凭 RPC 成功即放行**，必须在收到 setup 响应后逐项核对实际返回值，确认失败或发现被静默跳过时报错并阻止发送 `session/prompt`。
2. **账户额度 `quota/status` / `quota/status_update`、认证状态 `auth/status` 与 `-32003` 诊断**：
   - 工具状态探测接入 `auth/status` 与 `quota/status`（Codex 等支持无会话直查的工具可实时读取）；针对 Claude Code 等仅在活跃会话期间产出额度的适配器（无活跃会话时 `quota/status` 返回空池），保留单 turn 进程生命周期，改为在运行中消费 `quota/status_update`（及 `auth/status_update`）并缓存最近一次观测快照（首次运行观测前允许显示暂无数据/未知）。
   - 在工具中心和任务阻塞卡片前置暴露掉登录与额度余量（基于已缓存快照，不阻塞任务详情加载），派发失败链路识别 `-32003` 与 `resetsAt`。
3. **开放 Claude Code 会话分叉（完整多工具改造）**：
   - 不只是去掉 [main.ts](../src/server/main.ts) 与 [dispatch-runtime.ts](../src/server/dispatch-runtime.ts) 的 `toolId !== "codex"` 检查，还需同步重构：
     - [main.ts](../src/server/main.ts) 的 `taskResumeAccess()`：将单工具 `forkAccess` 改为按 `toolId` 索引的映射，不再写死 `if (tool.id === "codex")`。
     - [main.ts](../src/server/main.ts) 的 `GET /api/tasks/:id`：不再写死 `config.tools.find(item => item.id === "codex")`，改为按任务内具备 `canFork` 的各个 `toolId` 分别校验 `toolHandshake` 能力。
     - [store.ts](../src/server/store.ts) 的 `taskDetail()`：入参由单个 `forkAccess` 改为按 `toolId` 查询的映射/回调。
4. **受控模式切换（按工具白名单限制，区分两条 ACP v1 路径）**：
   - **优先走 `configOptions` 路径**：当适配器通过 `configOptions` 暴露 `category: "mode"` 选项时，经 `session/set_config_option` 切换；**禁止按 `category: "mode"` 全量放开模式值**，必须按工具维护允许的模式值白名单（例如显式排除 Codex `agent-full-access`、Claude `bypassPermissions` 等高危无沙箱/免审批提权模式，除非未来增加独立安全开关）。
   - **回退 `session/set_mode` 独立 RPC**：当适配器未暴露 `category: "mode"` 的 `configOption`、但会话返回了 `modes.availableModes` 时，调用独立方法 `session/set_mode({ sessionId, modeId })`（与 `sessionOptions` 解耦，避免把 `modeId` 误塞进 `session/set_config_option`），同样受上述每工具模式白名单约束。
   - **与 Phase 2 的审批边界解耦**：Phase 1 仅开放不依赖计划审批回调的安全模式（如只读、工作区写、`default`、`accept-edits` 等）；**`plan` 模式统一推迟至 Phase 2 与计划审批（如 Claude `ExitPlanMode`）同步交付**，避免出现“进入 `plan` 模式后无法审批退出”的断层。
5. **按需补消费可观测事件与命令列表（谁消费、谁开 capability）**：
   - 消费 `agent_thought_chunk`、`session_info_update`（自动标题）、`available_commands_update`（支持远程感知 `/compact`、`/review`、`/usage` 与项目 skills）。
   - 接入对应 UI 展示时再分别声明：`plan: {}`（`plan_update` / `plan_removed`）、`session.notices: {}`（`notice` 模型回退/策略提醒）、`session.compaction: {}`（`compaction_update` / `compaction_summary_chunk`）。

### Phase 2：单 turn 生命周期内的运行中控制（解锁 Steer 与完整交互）

- **明确架构边界：仅在单 turn 运行期间暴露活跃连接句柄，不做跨 turn 常驻进程池**。
  - turn 结束后仍沿用现有 [managed-execution.ts](../src/tools/managed-execution.ts) 进程树清理与 `needs_check` 故障恢复不变量，不破坏会话独占锁，也不与外部终端争抢 `thread_active_writer` 锁。
- **核心落地项**：
  1. **执行中 Steer（`_session/steering`）**：
     - 握手时记录顶层 `_meta.steering.supported`，在运行中的 turn 句柄上暴露 `steer(prompt)` 方法（固定携带 `idleBehavior: "promptRequired"`），覆盖 Codex + Claude Code。
     - **一致性与竞态约束**：明确 steer 输入归属与落库语义，**严格以适配器实际返回的 `outcome` 分流**——返回 `injected` 时一律归属原 turn 消费、Windrose 绝不补发（包括 Claude 在未决审批期间将消息置为 `later` 延后处理并返回 `injected` 的场景）；仅当实际返回 `promptRequired` 时，由 Windrose 保持输入排队、先处理未决审批并等待原 turn 彻底结束后再按会话独占锁派发；当前执行已标记 `stopRequested` 时禁止自动降级为新排队任务；`_session/steering` 传输失败、超时或结果未知时按结果未知处理、禁止自动重排重发。
     - **验收标准**：分别验证运行中 `injected`、Claude 未决审批期间延后返回 `injected` 时不重复派发、turn 刚结束或 Codex 计划审批期间返回 `promptRequired` 后的串行补发、停止竞态下不复活新任务、以及请求结果未知时不重复执行。
  2. **通用权限审批、`plan` 模式与提问交互**：
     - 将 [approval.ts](../src/tools/approval.ts) 与 [main.ts](../src/server/main.ts) 现有二元 `allow | cancel` 审批契约升级为**绑定具体 `optionId`** 的受控决策模型，逐工具限制允许展示和放行的权限选项（明确区分普通 `allow_once`、持久化规则 `allow_always` 及计划审批中不同权限作用域的选项，如 Claude `ExitPlanMode` 的 `exitPlanDefault` / `exitPlanAcceptEdits` / `exitPlanAuto` / `exitPlanBypass`，对提权或持久化选项做显式作用域标注与策略门禁）。
     - **与 `plan` 模式同步交付**：补齐计划审批闭环后再同步开放 Claude Code / Codex / Antigravity 的 `plan` 模式，支持完整的远程“先规划、审计划、再执行”。
     - 接入 `elicitation/create`（先支持 `form` 表单问答并声明 `elicitation.form: {}`，同步覆盖 Codex、Claude Code 与 Antigravity；按需再加 `elicitation.url`）。
     - **验收标准**：分别验证按 `optionId` 精准回传审批决定、被禁高危模式/提权选项不可越权放行、`plan` 模式从规划到审批退出的端到端闭环，以及 `elicitation.form` 问答流程。
- **独立小迭代（按需推进，不与 Steer 强绑定）**：
  - **基于 `cursor_update` 的定点 `session/fork(cursorId)`**：落地时再声明 `clientCapabilities.session.cursors: {}`，替代风险更高的原地 `session/rewind`。**记忆一致性约束**：当前 [store.ts](../src/server/store.ts) 的 `beginFork()` 按分叉请求发生时刻的全局最新 `results.rowid` 与 `prompt_attempt_order` 建立继承水位；定点分叉必须改为**根据目标 `cursorId` 对应的历史 assignment 确定记忆继承截止点**，避免 `memorySessionHistory()` 错误继承游标之后才注入的父会话记忆。**验收标准**：从多轮会话的早期游标分叉后，验证新分支不会把游标之后轮次的记忆误判为“已见过”而漏注 delta。
  - **子代理独立展示与取消**：落地 `subagent_update` 消费与子会话 `session/cancel` 时再声明 `clientCapabilities.subagents: {}`。

#### Phase 2 实机验收记录（2026-12-20）

**完成状态**

核心实现及定点分叉后端已随 `93f10b4` 部署至本机与 ECS。Codex 核心交互及定点分叉真实会话历史验证通过，Antigravity 的结构化问答、一次性权限审批及跨轮计划执行流程验证通过。完整的跨工具实机验收仍有待完成项。

- 验收环境为 macOS 工作机、Node.js `26.13.1`、ACP SDK `2.15.0`，使用真实账号、独立临时 Git 项目及已登录的 ECS 公网工作台。
- 实机工具版本为 Codex ACP `2.16.1`、Antigravity `agy 1.6.1`。开启 `remoteToolApprovals`，持久化权限审批选项保持禁用。
- 两款工具均通过实际握手和普通派发。Antigravity 另通过隔离数据库的派发、入库、重启读取与同一会话续聊冒烟测试。

**已经完成的实机验收项**

| 验收项 | Codex ACP `2.16.1` | Antigravity `agy 1.6.1` |
| --- | --- | --- |
| 能力探测 | 声明 Steer、`session/list`、`session/fork`、会话恢复及 `session/options` | 声明 `session/list`、`session/fork` 与会话恢复，未声明 Steer 或 `session/options` |
| 运行中 Steer、幂等 | 公网设备中继提交返回 `200 injected`，同键重放返回同一结果。仅持久化一条纠偏记录，原轮返回 `CODEX_STEER_OK` | 本次执行期间未暴露纠偏入口，符合能力声明 |
| 计划审批期间 Steer 降级 | 实际收到 `promptRequired`，原因 `noRunningTurn`。HTTP `202 queued`，同键重放未生成第二条派发，批准原计划并完成后，下一轮串行返回 `CODEX_QUEUE_OK` | 未声明 Steer，该路径不适用 |
| 停止后禁止自动续排 | 公网设备中继停止请求返回 `202`，随后纠偏返回 `409 ASSIGNMENT_STOPPING`，原轮收敛为 `interrupted`，无新增派发 | 未声明 Steer，该路径不适用 |
| `elicitation.form` 问答 | 真实 `request_user_input` 触发单选表单，远端提交 `BLUE` 获 `202`，随后计划使用该答案 | 真实结构化提问触发单选表单，远端提交选项值 `1` 获 `202`，随后计划使用 `BLUE` |
| `plan` 模式与按 `optionId` 审批 | `workspace-write` + `collaboration_mode=plan`，远端卡片展示计划正文，登录后选择 `implement_plan`（`allow_once`），审批回执 `202`，同轮生成 `codex-phase2.txt` 且内容为 `BLUE`，返回 `CODEX_PLAN_OK` | `mode=plan` 生成计划并交付，要求用户通过续聊确认。确认后以 `default` 模式恢复同一会话，实际命令审批展示 `printf BLUE > agy-phase2.txt`，远端选择 `allow`（`allow_once`），回执 `202`，文件内容为 `BLUE`，返回 `AGY_PLAN_OK` |
| 定点 `session/fork(cursorId)` | 成功记录原轮游标，父会话后续返回 `CODEX_LATE_728D`。从早期游标分叉后获得不同的会话 ID，返回 `CODEX_STEER_OK`，验证早期对话历史分叉生效 | 虽声明整会话 `session/fork`，本次成功交付未记录可用历史游标，定点分叉暂不可用 |

测试完成后工作机执行中、排队、待核对数量均为 0，数据库完整性检查通过。两个文件仅在临时验收项目内生成，测试任务及回执保留以供复核。

**仍待验证或按需接入的能力**

- **Claude `0.118.1` 真实账号验收。** 包括 `injected`、未决审批期间延后注入且不重复派发、`ExitPlanMode` 不同权限作用域选项、表单问答、游标与定点分叉。本次未实连 Claude。模拟 ACP 与回归测试仅证明对应实现路径。
- **Steer 其余真实竞态。** turn 刚结束时返回 `promptRequired`，RPC 超时、断连或未知结果时禁止重发，以及停止与在途 Steer 的精确竞态。已覆盖模拟 ACP 和服务端自动化，本次真实工具验收覆盖运行中注入、计划审批期间排队、幂等重放及停止后拒绝纠偏。
- **权限及表单的补充实机验收。** 真实 Codex 普通命令审批 `allow_once`、拒绝/取消、持久化或提权选项的策略门禁、表单多选、自由文本及约束校验。当前已有自动化验证，真实账号本次覆盖单选和表中两种一次性批准路径。持久化审批和 `elicitation.url` 按原方案范围处理。
- **Antigravity 计划交互差异。** 本次 `agy 1.6.1` 在计划轮结束后要求续聊确认，未触发同轮原生计划审批，因此暂未验证它能否通过专用计划审批 `optionId` 在原轮退出 `plan`。已实测跨轮确认计划并通过普通命令权限审批完成执行。
- **定点分叉完整验收。** Codex 已验证真实会话历史截止及新分支身份，MemoryService 的游标后记忆 delta 不漏注已有自动化用例覆盖，真实账号结合实际记忆的继承验证尚待完成。Antigravity 整会话分叉实机验收待完成，定点分叉需等待可用游标能力。定点分叉当前通过 API 使用，网页入口按独立迭代推进。
- **子代理独立展示与取消。** 仍属可选迭代，尚未接入 `subagent_update` 与子会话取消。

### Phase 3：远期架构储备（契合远程工作台定位，但不挤占当前排期）

- **只读会话跟随（`_session/read`）**：面向“白天在工作机终端/IDE 跑长任务、离开电脑后拿手机看进展”的跨设备场景，Codex `2.16.1` 与 Claude `0.118.1` 均已支持不抢 `thread_active_writer` 写锁的只读增量跟看。
- **MCP-over-ACP（`mcpServers` `type: "acp"`）**：不做通用第三方 MCP 配置后台，但保留作为标准通道，在未来需要时把 Windrose 自身的 [MemoryService](../src/memory/service.ts)、任务历史或交接检索能力按需暴露给 ACP 工具调用，替代把大段记忆硬拼进 prompt 正文。
- **`systemPrompt` 拆分（独立专题评估）**：因涉及 [dialects.ts](../src/memory/dialects.ts) 静态/delta 上下文、[adapter.ts](../src/tools/adapter.ts) 的 `fileReferencePromptBlocks()` 强校验以及 Codex thread detach + reload 语义，待 MemoryService 与文件引用契约专门演进时再整体评估。
- **ACP v2 正式迁移**：待 ACP v2 规范冻结（GA）且 `session/inject` 标准落地后再评估从 v1 切换。

### 明确不纳入的能力（保持边界清晰）

- **`providers/list|set|disable` 与通用第三方 MCP 编排**：凭据、路由与第三方 MCP 维护在工作机本机工具配置中（符合 [tool-capability-inventory.md](./tool-capability-inventory.md) 的隔离原则），避免个人工作台重复造轮子。
- **`session/rewind`**：不回滚磁盘文件改动，在编码场景下容易造成上下文与工作区状态撕裂；优先采用定点 `session/fork(cursorId)`。
- **客户端宿主 `fs/*` / `terminal/*`**：Codex 均不调用，Claude 仅 v1 支持 `fs/*`，收益远低于维护成本。

---

## 5. Phase 0 分阶段验收清单

### 5.1 Phase 0A：可选依赖拆分验收

使用干净的测试目录、临时配置、临时数据库及独立 pnpm store 执行安装矩阵，避免本机之前安装的适配器或共享缓存掩盖真实下载行为。每组均使用提交的锁文件完成安装，在根目录及已选适配器目录分别检查 `pnpm list --depth Infinity`，同时核对适配器目录、安装日志及 store 中新增的包索引。记录核心和选中适配器的实际版本，确认仍为 Phase 0A 基线。

| 安装场景 | 执行与预期结果 |
| --- | --- |
| 仅核心 | `pnpm install --frozen-lockfile`、`pnpm run build`、`pnpm test` 和浏览器测试成功；使用无工具配置或模拟工具启动服务并访问工作台。两个适配器及各自原生程序均未下载或安装。 |
| 核心 + Codex | 使用仅登记项目内 Codex 的配置执行 `pnpm tools:install`；Codex ACP 和对应平台的 `@openai/codex` 安装成功，Claude ACP、Claude Agent SDK 及其原生程序未下载。Codex 可通过握手、状态探测、派发与续聊验收。 |
| 核心 + Claude | 使用仅登记项目内 Claude 的配置执行 `pnpm tools:install`；Claude ACP 和对应平台的 Claude Agent SDK 原生程序安装成功，Codex ACP 及 `@openai/codex` 原生程序未下载。完成认证后验证 Claude 派发、交付与续聊。 |
| 核心 + 两个适配器 | 配置同时登记项目内 Codex 和 Claude，分别安装锁定版本，两个工具均可独立使用。重复运行安装命令不改变锁文件。 |
| 仅外部工具 | 配置登记本机已有的 Hermes、DeepSeek、Antigravity 或自定义 ACP 命令；`pnpm tools:install` 正常结束，两个项目内适配器均不下载。具备认证的已登记工具可正常使用。 |
| 已登记但未安装 | 缺少的工具显示不可用，并提供可理解的原因；对该工具的派发得到明确错误，其他工具、历史任务与工作台访问正常。补装后刷新状态恢复可用。 |
| 已有工作机升级 | 从旧路径及既有会话迁至新的适配器目录，保持 `tool.id` 与认证档案，验证旧会话的历史预览、续聊、记忆继承及现有 Codex 分叉能力，确认任务数据库与会话关联正确；并补充自动化回归覆盖三类叠加迁移（已有 `project.previousCwd` 叠加 `tool.previousLaunchPaths`、`project.previousCwd` 未激活时 `previousLaunchPaths` 独立生效、以及工具路径连续两次迁移）。 |

核心回归的执行命令：

```sh
pnpm install --frozen-lockfile
pnpm run build
pnpm test
pnpm exec playwright install
pnpm run test:browser
```

按实际安装情况执行旧版本的独立工具冒烟：

```sh
pnpm run smoke:workstation codex --resume
pnpm run smoke:workstation claude --resume
pnpm run smoke:workstation hermes
```

安装脚本还需验证自定义配置路径、同一适配器多条登记的去重、工具安装失败后的非零退出与重新执行、外部命令无需下载项目内适配器。依赖锁文件在冻结安装和重复安装后应无变更。

**通过标准**：核心安装、选择性安装、工具缺失处理、路径迁移的自动化验证均成功。实际工具握手、派发及历史续聊按工具分别记录，安装矩阵的下载和依赖验证可以在未认证环境完成，真实认证或会话验证缺少环境时标记为待验收。完成本阶段的安装与迁移验证后进入 Phase 0B。

### 5.2 Phase 0B：核心依赖升级验收

```sh
# 1. 全量单元与集成测试（覆盖 adapter、approval、store、pwa、main）
pnpm test

# 2. 前端生产构建（验证 vite 8.4 + @base-ui/react 1.10 + tailwindcss + react 19）
pnpm build

# 3. 浏览器端到端测试（回归现有 composer 模型选择器及任务流程）
pnpm exec playwright install
pnpm run test:browser
```

**通过标准**：核心构建、测试和浏览器回归成功。静态资源托管拒绝 `.env` 等点文件请求（返回 `404`），PWA 与工作台页面加载正常。任务事件流、JSON/SSE 处理和现有工具设置行为保持正确。使用 Phase 0A 已安装的旧版本 ACP 适配器回归 ACP v1 握手、派发、续聊、审批及停止；记录真实工具的适配器版本、具体执行结果与未覆盖项。核心安装仍满足第 5.1 节的可选依赖边界。

### 5.3 Phase 0C：适配器升级验收

分别安装选中的目标版本适配器并执行对应测试。命令假定工作机已登记、安装并认证对应工具。冒烟脚本使用指定的工作机配置时通过 `WINDROSE_CONFIG` 传入配置路径。

```sh
# Codex 2.16.1
pnpm --dir adapters/codex install --frozen-lockfile
pnpm run smoke:workstation codex --resume

# Claude 0.118.1
pnpm --dir adapters/claude install --frozen-lockfile
pnpm run smoke:workstation claude --resume

# Antigravity 1.5.32（完成 CLI 升级与认证后）
node scripts/smoke-extra-tools.ts antigravity
pnpm run smoke:workstation antigravity --resume

# Codex 与 Hermes 交接回归（两者均可用的工作机）
pnpm run smoke:tools
pnpm run smoke:workstation

# 最终核心全量回归
pnpm test
pnpm run build
pnpm run test:browser
```

**人工核对要点**：
- Codex 派单面板能正确识别 `Standard / Fast / Ultrafast` 速度档位；`recent_composer_settings`、`assignment_metrics.telemetry`、`assignment_options.session_options` 中的历史 `"on"` 值在续聊或默认回填时不会触发 `-32602` 报错。
- Codex 触发 `execute` 命令审批时，弹窗仍能正常弹出、展示完整命令并放行 `allow_once`，点击停止时仍走优雅 `session/cancel`。
- Claude 并发取消或连续派发后无残留孤儿进程。
- Antigravity 升级后的真实 `initialize` 握手快照记录其声明的能力，完成派发、交付与续聊回归，作为后续能力接入的依据。
- `pnpm run smoke:tools` 与默认 `pnpm run smoke:workstation` 均覆盖 Codex 与 Hermes。Claude 与 Antigravity 的实际验收须执行对应工具的独立命令。工作机未安装或未认证的工具记录为实机待验收，其他工具的通过结果不能替代其验证。

**通过标准**：核心回归成功，已完成升级和认证的工具通过自身实机与破坏性契约验证；记录每个工具的实际版本、握手能力、验收结果及未验证项。继续按第 5.1 节验证仅核心与单适配器安装场景，确保版本升级后各工作机仍只下载所选工具的依赖。后续 Phase 1 能力接入以对应工具的验证结果为依据。
