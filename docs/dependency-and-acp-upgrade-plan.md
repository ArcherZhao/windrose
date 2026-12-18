# Windrose 依赖全量升级与目标版本 ACP 能力分析方案

> 核对日期：2026-12-18  
> 适用仓库：`windrose`（Node.js `>=26.9.0 <27`，`pnpm@10.11.0`）

## 1. 升级目标与范围

本文档规划将 Windrose 当前 [package.json](file:///Users/zhaoluming/other/windrose/package.json) 中所有可升级依赖以及本机外部 ACP CLI（Antigravity `agy`）升级至**当前最新稳定版**（仅取 npm `latest` 正式发行版与 CLI 稳定渠道，排除 `preview`、`beta`、`rc`、`canary` 等预发布版本），并基于**升级后的目标稳定版本**重新梳理 Codex、Claude Code、Antigravity 的 ACP 能力矩阵、协议边界与 Windrose 的务实分阶段接入方案。

> 版本策略与协议成熟度区分：下表列出的全部依赖均为各自当前的**最新稳定发行版**（例如 `codex-acp` 选用 `2.16.1` 而非 `2.16.1-preview.4`，`claude-agent-acp` 选用 `0.118.1` 而非 `0.118.1-preview.4`，`agy` 选用稳定版 `1.5.32`）。注意 `@agentclientprotocol/sdk@2.15.0` 虽然是稳定版 npm 包，但其内部按 ACP 规范分三层导出：默认主入口为 **ACP v1 Stable**，`/unstable` 为 **ACP v1 Unstable（RFD 扩展，如 `session/options`、`session/rewind`、`quota/status`）**，`/experimental/v2` 为 **ACP v2 Preview**（尚在 `v2.0.0-beta.7`，不建议现阶段切换）。

### 1.1 依赖升级总表

| 分类 | 包 / 工具 | 当前版本 | 目标版本 | 变更级别 | 升级影响评估 |
| --- | --- | --- | --- | --- | --- |
| ACP 核心 | `@agentclientprotocol/codex-acp` | `2.9.0` | **`2.16.1`** | Minor (+7) | **高**：含 `fast-mode` 枚举值破坏性变更、审批命令格式变更、版本号白名单更新；同时新增多项关键能力 |
| ACP 核心 | `@agentclientprotocol/claude-agent-acp` | `0.117.1` | **`0.118.1`** | Minor (+1) | **低**：新增标准 `session/rewind`、修复孤儿进程与探测开销，向下兼容 |
| ACP 核心 | `@agentclientprotocol/sdk` | `2.9.1` | **`2.15.0`** | Minor (+6) | **低–中**：Schema 升至 `v1.38.0 / v2.0.0-beta.7`，解析性能优化，需回归 TypeScript 类型检查 |
| 外部 CLI | `agy`（Antigravity CLI） | `1.5.14` | **`1.5.32`** | Patch (+18) | **低**：修复 `session/list`、`fork` 回滚、新增 `/usage`，升级后需重新登录并复验握手 |
| 服务端核心 | `@fastify/static` | `10.1.12` | **`11.0.0`** | **Major** | **低**：`dotfiles` 默认值由 `'allow'` 变为 `'ignore'`，符合 Windrose 安全预期 |
| 服务端核心 | `ai` | `7.0.187` | **`7.1.14`** | Minor | **低**：Windrose 仅使用 SSE/JSON 流与 schema 辅助工具，7.1 完全兼容 |
| 服务端核心 | `fastify` | `5.12.8` | **`5.12.10`** | Patch | **极低** |
| 服务端核心 | `yaml` | `2.8.3` | **`2.9.1`** | Minor | **极低** |
| 前端与构建 | `vite` (dev) | `8.3.8` | **`8.4.4`** | Minor | **低** |
| 前端与构建 | `@vitejs/plugin-react` (dev) | `6.3.0` | **`6.3.1`** | Patch | **极低** |
| 前端与构建 | `lucide-react` (dev) | `1.85.0` | **`1.94.0`** | Minor | **极低** |
| 前端与构建 | `streamdown` (dev) | `2.8.1` | **`2.8.3`** | Patch | **极低** |
| 前端与构建 | `tw-animate-css` (dev) | `1.4.0` | **`1.5.0`** | Minor | **极低** |
| 测试工具 | `@playwright/test` (dev) | `1.59.1` | **`1.66.1`** | Minor | **低**：升级后需同步执行 `pnpm exec playwright install` 更新浏览器内核 |

> 其余依赖（`diff@9.0.0`、`web-push@4.0.0`、`react@19.3.1`、`react-dom@19.3.1`、`lexical@0.54.0`、`@lexical/react@0.54.0`、`@base-ui/react@1.9.0`、`@shadcn/react@0.3.1`、`tailwindcss@4.3.5`、`@tailwindcss/vite@4.3.5`、`class-variance-authority@0.7.1`、`clsx@2.1.1`、`tailwind-merge@3.7.3`）当前已为最新。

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
  1. **前端选择器** [dispatch-model-picker.jsx](file:///Users/zhaoluming/other/windrose/web/src/dispatch-model-picker.jsx)：
     - 当前 `binarySpeed` 写死了检查 `"on"` 与 `"off"`，`changeFastMode()` 写死了下发 `"on"`，文案回退写死了 `speedValue === "on"`。
     - 建议调整为：
       - 当 `speed.choices` 恰好只有 `off` + `fast` 两档时，若保留快捷开关按钮，下发值改为 `"fast"` / `"off"`；当出现 `ultrafast`（3 档）时自动使用已有的 `<ConfigurationSelect>` 下拉框。
       - 兜底标签同时兼容 `"fast"`（快速）、`"ultrafast"`（极速）、`"off"`（普通）。
  2. **历史持久化与回显兼容**（共三处数据源，均需覆盖）：
     - `recent_composer_settings` 表（[store.ts](file:///Users/zhaoluming/other/windrose/src/server/store.ts) 的 `composerDefaults()` / `recordPromptSent()`）：可能存有升级前写入的 `fastMode: "on"`。
     - `assignment_metrics.telemetry` 字段（[store.ts](file:///Users/zhaoluming/other/windrose/src/server/store.ts) 的 `sessionTelemetry()`）：续聊旧 Codex 会话时会读取其中的 `sessionSettings.fastMode` 回显为 `observedSpeed`。
     - `assignment_options.session_options` 字段：历史派发/草稿可能存有 `"fast-mode": "on"`。
     - 建议在读取上述来源或 [adapter.ts](file:///Users/zhaoluming/other/windrose/src/tools/adapter.ts) / 前端做选项校验时，当目标工具目录中 `fast-mode` 不含 `"on"` 但含 `"fast"` 时，将旧值 `"on"` 平滑归一为 `"fast"`，避免已有最近默认设置或旧会话续聊报“所选设置在当前模型上不可用”或触发 `-32602`。
  3. **标签与测试更新**：
     - [session-settings.ts](file:///Users/zhaoluming/other/windrose/src/tools/session-settings.ts) 中 `sessionOptionLabels["fast-mode"]` 可从 `"快速模式"` 统一为 `"速度档"`（与 [composer-model-settings.js](file:///Users/zhaoluming/other/windrose/web/src/composer-model-settings.js) 一致）。
     - 同步更新 [adapter.test.ts](file:///Users/zhaoluming/other/windrose/src/tools/adapter.test.ts)、[main.test.ts](file:///Users/zhaoluming/other/windrose/src/server/main.test.ts)、[dispatch.spec.ts](file:///Users/zhaoluming/other/windrose/scripts/browser/dispatch.spec.ts) 与 [ui.spec.ts](file:///Users/zhaoluming/other/windrose/scripts/browser/ui.spec.ts) 中的测试夹具。

#### 适配项 B：Codex 版本白名单与命令审批 `rawInput.command` 格式（`2.16.1` `#821`）

- **上游变更**：
  - `2.16.1` 修复了同一 `toolCallId` 在 `tool_call` 启动与 `session/request_permission` 审批中 `rawInput.command` 不一致的问题：审批请求中的 `rawInput.command` 现在**保留完整执行命令与 shell wrapper**（例如 `/bin/zsh -lc 'cat a; cat b'`），不再提前剥离 shell 前缀（仅 `title` 去掉 wrapper）。
- **Windrose 受影响位置与改法**：
  1. [approval.ts](file:///Users/zhaoluming/other/windrose/src/tools/approval.ts) 的 `isSupportedCodex()` 目前精确锁死 `version === "2.9.0"`。升级到 `2.16.1` 后如果不更新，会同时静默关闭：
     - Codex 会话内命令审批（[adapter.ts](file:///Users/zhaoluming/other/windrose/src/tools/adapter.ts) 的 `requestPermission` 处理器）
     - Codex 优雅 `session/cancel` 停止（[adapter.ts](file:///Users/zhaoluming/other/windrose/src/tools/adapter.ts) 的 `stopListener`）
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
- **Windrose 影响**：现有导入均位于 [adapter.ts](file:///Users/zhaoluming/other/windrose/src/tools/adapter.ts)、[session-discovery.ts](file:///Users/zhaoluming/other/windrose/src/tools/session-discovery.ts)、[session-settings.ts](file:///Users/zhaoluming/other/windrose/src/tools/session-settings.ts)、[telemetry.ts](file:///Users/zhaoluming/other/windrose/src/tools/telemetry.ts)、[tool-activity.ts](file:///Users/zhaoluming/other/windrose/src/tools/tool-activity.ts)、[delivery-evidence.ts](file:///Users/zhaoluming/other/windrose/src/tools/delivery-evidence.ts)，均为稳定导出或类型导入，预计无破坏性编译错误；后续调用 unstable v1 方法（如 `session/options`、`quota/status`）时从 `@agentclientprotocol/sdk/unstable` 引入。

---

### 2.4 非 ACP 依赖升级要点

- **`@fastify/static`（`10.1.12 → 11.0.0`，主版本升级）**：
  - **唯一破坏性变更**：`dotfiles` 默认值由 `'allow'` 改为 `'ignore'`（点文件与点目录请求返回 `404`）。
  - **Windrose 核对**：[main.ts](file:///Users/zhaoluming/other/windrose/src/server/main.ts) 仅用于托管编译后的 `dist/` 静态前端，且已有 `allowedPath` / `onFile` 拦截私有文件，不托管 `.well-known` 等点路径。默认忽略点文件是**正向安全加固**，无需传 `dotfiles: 'allow'`。回归 [pwa.test.ts](file:///Users/zhaoluming/other/windrose/src/server/pwa.test.ts) 即可。
- **`ai`（`7.0.187 → 7.1.14`）**：
  - Windrose 仅使用 `JsonToSseTransformStream`、`parseJsonEventStream`、`jsonSchema`、`DataUIPart`/`TextUIPart` 和测试辅助 `simulateReadableStream`（见 [task-event-stream.ts](file:///Users/zhaoluming/other/windrose/src/server/task-event-stream.ts)、[web/src/task-event-stream.js](file:///Users/zhaoluming/other/windrose/web/src/task-event-stream.js)、[dispatch-runtime.ts](file:///Users/zhaoluming/other/windrose/src/server/dispatch-runtime.ts)），7.1 向下兼容。
- **其余小版本依赖**：
  - `fastify`、`yaml`、`vite`、`@vitejs/plugin-react`、`lucide-react`、`streamdown`、`tw-animate-css` 均为常规 minor/patch 升级。
  - `@playwright/test` 升至 `1.66.1` 后，需执行 `pnpm exec playwright install` 更新对应浏览器内核。
- **外部 CLI `agy`（`1.5.14 → 1.5.32`）**：
  - 执行 `agy update` 升级至 `1.5.32+`，按 [extra-tools.md](file:///Users/zhaoluming/other/windrose/docs/extra-tools.md) 完成 `agy acp --login` 并重新采样 `initialize` 能力声明。

---

## 3. 目标版本 ACP 能力全景分析

以下分析基于**升级完成后的目标稳定版本**：
- **`@agentclientprotocol/codex-acp@2.16.1`** + **`@agentclientprotocol/sdk@2.15.0`**
- **`@agentclientprotocol/claude-agent-acp@0.118.1`** + **`@agentclientprotocol/sdk@2.15.0`**
- **Antigravity `agy acp`（本机实测 `1.5.14`，目标 `1.5.32`）**

> 升级后最显著的变化是 **Codex `2.16.1` 与 Claude `0.118.1` 在标准 ACP 能力上大幅对齐**——此前只有 Claude 支持的 `session/options`、`quota/status`、`_session/read`、`session cursors`，以及此前仅限 AIR 的 `session/rewind`，在目标版本里都已实现双端支持；同时 `codex-acp` 在 `2.11.0+` 也补齐了 ACP v2 `session/prompt` 原生 steer。

### 3.1 目标版本能力矩阵（参考全景，非全部纳入近期排期）

| 能力域 | 协议层级 | Codex (`2.16.1`) | Claude Code (`0.118.1`) | Antigravity (`agy acp`) | Windrose 现状 | 近期排期建议 |
| --- | --- | --- | --- | --- | --- | --- |
| **执行中 Steer** | v1 预标准扩展 / v2 原生 | v1 用 `_session/steering`；v2 普通 `session/prompt` 原生 steer（斜杠命令及 review/compact 期间等待） | v1 用 `_session/steering`；v2 原生 `session/prompt` 直接 steer（有未决交互时降级排队） | 无能力声明，并发发第二条 `session/prompt`（有边界与 `-32603` 缺陷） | 未接入 | **Phase 2 核心**（v1 接 `_session/steering`） |
| **会话选项预检 `session/options`** | ACP Unstable (v1/v2) | **支持**（`2.11.0+`） | **支持** | 未声明 | `readToolSettings` 靠建空会话再关 | **Phase 1 核心** |
| **会话初始配置 `configOptions`** | ACP Unstable (v1/v2) | 支持在 `new`/`load`/`resume`/`fork` 直接传初始数组 | 支持在 `new`/`load`/`resume`/`fork` 直接传初始数组 | 未声明 | 建完会话后逐个调 `set_config_option` | **Phase 1 核心** |
| **账户额度 `quota/status`** | ACP Unstable (v1/v2) | **支持**（`2.14.0+`/`2.15.0+`，含 `quota/status_update` 与 `-32003`） | **支持**（`quota/status`、`quota/status_update`） | 无标准接口（`1.5.31+` 提供 `/usage`） | 未接入 | **Phase 1 核心** |
| **整会话分叉 `session/fork`** | ACP Unstable (v1/v2) | 支持 | 支持 | 1.5.14 未声明 `fork`（1.5.32 需复测） | 仅对 `codex` 硬编码开放 | **Phase 1 核心**（放开 Claude） |
| **可观测事件与命令流** | ACP Stable/Unstable | `agent_thought_chunk`、`plan_update`/`plan_removed`、`compaction_update`、`notice`、`session_info_update`、`available_commands_update` | 同左，另支持 `compaction_summary_chunk`、`prompt_suggestions_update` | 文本、思考、工具、`usage_update`、`available_commands_update` | 已消费文本、工具、`usage_update`、`config_option_update`、`diff` | **Phase 1 按需补消费**（谁消费谁开能力，含 `notice`/`compaction`/命令列表） |
| **认证状态 `auth/status`** | ACP Unstable (v1/v2) | `auth/status`、`auth/status_update`、`authenticate`、`logout` | 同左 | `authenticate`、`logout` | 仅正则识别认证报错 | **Phase 1 核心**（前置工具掉登录诊断） |
| **模式与受控配置项** | ACP Stable/Unstable | `session/set_mode` + `configOptions`（含 `speed` 三档、模型内嵌 `reasoningEfforts`） | `session/set_mode` + `configOptions`（`plan`/`auto`/`ultracode` 等） | `session/set_mode`（`default`/`accept-edits`/`plan`） | 未调 `set_mode`；白名单 `fast-mode`、`collaboration_mode` | **Phase 1 / 1.5**（按受控 `mode` 分类开放，不盲放未知 ID） |
| **提问与权限审批** | ACP Stable/Unstable | `elicitation/create`（`form`/`url`）+ 完整权限选项 | `elicitation/create`（`form`/`url`）+ 完整权限选项 | `elicitation/create`（`mode: "form"`，单选/多选/自由文本，需声明 `elicitation.form`）+ 权限回调 | `elicitation` 固定 `decline`；审批仅放行 Codex `execute` + `allow_once` | **Phase 2 核心** |
| **历史游标与定点分叉** | ACP Unstable (v1/v2) | **支持**（`2.12.0+` `cursor_update` + `session/fork(cursorId)`） | **支持**（消息前与轮次末尾游标 + `session/fork(cursorId)`） | 未声明 | 未接入 | **Phase 2 独立小迭代** |
| **子代理会话** | ACP Unstable (v1) / v2 | v1 `clientCapabilities.subagents` + `subagent_update` + 子会话 `session/cancel` | 同左 | 内部托管 | 未订阅 | **Phase 2 独立小迭代**（落地时再开能力） |
| **只读会话跟随 `_session/read`** | 预标准扩展 | **支持**（`2.13.0+`） | **支持** | 未声明 | 未接入 | **Phase 3 远期储备**（远程只读跟看终端会话，不抢写锁） |
| **外部 MCP (`mcpServers`)** | ACP Stable/Unstable | `stdio`、`http`、`acp`（MCP-over-ACP） | 同左（另含 `sse`） | 1.5.14 未声明 | 固定传 `[]` | **区分对待**：不做通用第三方 MCP 配置器；**`type: "acp"` 保留为 Phase 3 储备**（暴露 Windrose 自身记忆/工作台能力） |
| **系统提示词 `systemPrompt`** | ACP Unstable / 扩展 | 仅 `mode: "append"`（改写会触发 detach + reload） | `append` 与 `override` 均支持 | `_meta.antigravity.systemPrompt.append: true` | 经 [dialects.ts](file:///Users/zhaoluming/other/windrose/src/memory/dialects.ts) 拼进正文 | **Phase 3 独立专题评估**（牵动 MemoryService 与文件引用校验） |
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
- **固定携带 `idleBehavior: "promptRequired"`**：当 turn 恰好结束或停在计划审批时，适配器返回 `{ "outcome": "promptRequired", "reason": "noRunningTurn" }` 而不会擅自起新 turn，由 Windrose 侧作为权威调度者改发常规 `session/prompt`，保持生命周期、遥测与落库一致。
- **v2 行为说明（`2.16.1` / `0.118.1` 已对齐）**：
  - `codex-acp@2.16.1` 与 `claude-agent-acp@0.118.1` 在 ACP v2 下均由普通 `session/prompt` 直接 steer 运行中的 turn（Codex 仅斜杠命令及 review/compact 期间等待；Claude 在有未决权限/提问请求时降级为 `later` 排队）。
- **Antigravity 策略**：继续暂缓将其纳入通用 steer，待升级 `1.5.32+` 实测后再评估。

#### 2. `session/options` 与初始 `configOptions`
- **能力探测**：v1 检查 `agentCapabilities.sessionCapabilities.options`。
- **价值**：替代 `readToolSettings()` 中“建空会话再关闭”的探测，不污染会话历史和 `session/list`，并支持带 `sessionId` 预检恢复/分叉的有效选项；在 `session/new`/`resume`/`fork` 中一次性传入初始 `configOptions` 数组，减少串行 `set_config_option` 往返；结合 `codex-acp@2.10.0+` 模型项内嵌的可用推理档位，进一步减少切模型二次探测。

#### 3. 标准账户额度 `quota/status` 与 `-32003`
- **能力探测**：v1 检查 `agentCapabilities.quota`。
- **契约**：调用 `quota/status({})`（无需建会话）返回 `{ pools: [{ poolId, label, meters: [{ meterId, label, usedPercent, window, resetsAt, ... }] }] }`，并可消费 `quota/status_update`；触发限流/预算上限时返回标准错误码 **`-32003`**（`error.data` 可带 `poolId`、`meterId`、`resetsAt`），可直接接入 Windrose 工具状态面板与失败诊断。

#### 4. `clientCapabilities` 声明原则：严格“谁落地、谁声明”
在 [adapter.ts](file:///Users/zhaoluming/other/windrose/src/tools/adapter.ts) 中**禁止批量预开尚未消费的 `clientCapabilities`**，否则会破坏现有行为：
- **未适配 `type: "boolean"` 前禁止声明 `session.configOptions.boolean`**：否则 Claude 等适配器会把开关项下发为 `boolean` 类型，当前只认 `type === "select"` 的 [session-settings.ts](file:///Users/zhaoluming/other/windrose/src/tools/session-settings.ts) 和 [adapter.ts](file:///Users/zhaoluming/other/windrose/src/tools/adapter.ts) 会静默丢弃或校验失败。
- **未消费 `subagent_update` 前禁止声明 `subagents: {}`**：否则适配器会把原本按普通 `tool_call` 上报的子代理切到子会话流，导致现有 [tool-activity.ts](file:///Users/zhaoluming/other/windrose/src/tools/tool-activity.ts) 工具活动面板丢失子代理进度。
- **未接入游标消费前无需声明 `session.cursors` / `session.rewind`**。

#### 5. 划清 JetBrains AIR 私有扩展边界
`agentFileChangeReport`、`diffPatch`、`sessionFailure`、`_session/archive` / `_session/unarchive`、`_session/rename`、`_session/batch_get`、`_session/list/subscribe`、`_session/async_task/stop`、`_session/goal` 以及 Claude 侧 `sessionWriterGuard` 均硬校验客户端声明 `_meta.jetbrains.air`。**Windrose 不伪装 JetBrains AIR 客户端**，避免引入私有 tool call 渲染契约与上游易变耦合。

#### 6. ACP v1 与 ACP v2（`v2.0.0-beta.7`）选型结论
虽然 `codex-acp@2.16.1` 与 `claude-agent-acp@0.118.1` 在 v2 下均已实现原生 `session/prompt` steer，但 **ACP v2 仍处于 `beta.7` 预览阶段尚未冻结，且 Antigravity / Hermes / DeepSeek 仍仅支持 v1**。因此**现阶段坚持 ACP v1 为主协议**，配合 `@agentclientprotocol/sdk@2.15.0` 的 `/unstable` 绑定与 `_session/steering` 即可覆盖全部核心需求；待 ACP v2 正式冻结后再评估切换。

---

## 4. 务实分阶段实施路线图

### Phase 0：依赖全量升级与破坏性兼容（最小闭环，不改连接模型）

1. 更新 [package.json](file:///Users/zhaoluming/other/windrose/package.json) 全部 13 项依赖至第 1.1 节目标稳定版，执行 `pnpm install` 与 `pnpm exec playwright install`。
2. 完成 `codex-acp@2.16.1` 两项破坏性适配：
   - `fast-mode` 适配 `off` / `fast` / `ultrafast`（更新 [dispatch-model-picker.jsx](file:///Users/zhaoluming/other/windrose/web/src/dispatch-model-picker.jsx)、[session-settings.ts](file:///Users/zhaoluming/other/windrose/src/tools/session-settings.ts) 及测试夹具，并兼容 `recent_composer_settings`、`assignment_metrics.telemetry`、`assignment_options.session_options` 三处历史 `"on"` 值）。
   - 更新 [approval.ts](file:///Users/zhaoluming/other/windrose/src/tools/approval.ts) 中 `isSupportedCodex()` 版本门禁，并实机核验 `2.16.1` 审批 `rawInput.command` 与字段白名单。
3. 升级本机 `agy` 至 `1.5.32`，完成登录并留存握手快照。
4. 跑通全量测试与冒烟验证，确保现有功能零回归。

### Phase 1：高收益无状态 ACP 能力（不改子进程模型，逐项开启对应 capability）

1. **`session/options` 预检 + 初始 `configOptions`**：
   - `readToolSettings()` 在 `capabilities.sessionCapabilities?.options` 存在时直接调用 `session/options`，未声明时回退原有 `session/new` + `close`。
   - `session/new` / `resume` / `fork` 合并传入初始 `configOptions`，减少串行 `set_config_option` 往返。
2. **账户额度 `quota/status`、认证状态 `auth/status` 与 `-32003` 诊断**：
   - 工具状态探测接入 `quota/status` 与 `auth/status`，在工具中心和任务阻塞卡片前置暴露掉登录与额度余量，派发失败链路识别 `-32003` 与 `resetsAt`。
3. **开放 Claude Code 会话分叉（完整多工具改造）**：
   - 不只是去掉 [main.ts](file:///Users/zhaoluming/other/windrose/src/server/main.ts) 与 [dispatch-runtime.ts](file:///Users/zhaoluming/other/windrose/src/server/dispatch-runtime.ts) 的 `toolId !== "codex"` 检查，还需同步重构：
     - [main.ts](file:///Users/zhaoluming/other/windrose/src/server/main.ts) 的 `taskResumeAccess()`：将单工具 `forkAccess` 改为按 `toolId` 索引的映射，不再写死 `if (tool.id === "codex")`。
     - [main.ts](file:///Users/zhaoluming/other/windrose/src/server/main.ts) 的 `GET /api/tasks/:id`：不再写死 `config.tools.find(item => item.id === "codex")`，改为按任务内具备 `canFork` 的各个 `toolId` 分别校验 `toolHandshake` 能力。
     - [store.ts](file:///Users/zhaoluming/other/windrose/src/server/store.ts) 的 `taskDetail()`：入参由单个 `forkAccess` 改为按 `toolId` 查询的映射/回调。
4. **受控模式切换（区分两条 ACP v1 路径）**：
   - **优先走 `configOptions` 路径**：当适配器通过 `configOptions` 暴露 `category: "mode"` 选项时，经 `session/set_config_option` 切换；保持 `sessionOptionLabels` 的受控白名单或按明确 `category`（如 `mode`、`speed`）扩展，不盲目放通任意未知 `configId`。
   - **回退 `session/set_mode` 独立 RPC**：当适配器未暴露 `category: "mode"` 的 `configOption`、但会话返回了 `modes.availableModes` 时，调用独立方法 `session/set_mode({ sessionId, modeId })`（与 `sessionOptions` 解耦，避免把 `modeId` 误塞进 `session/set_config_option`）。
   - 优先支持 `plan` / `accept-edits` / `workspace-write` 等会话级模式切换，服务远程“先规划、后执行”。
5. **按需补消费可观测事件与命令列表（谁消费、谁开 capability）**：
   - 消费 `agent_thought_chunk`、`session_info_update`（自动标题）、`available_commands_update`（支持远程感知 `/compact`、`/review`、`/usage` 与项目 skills）。
   - 接入对应 UI 展示时再分别声明：`plan: {}`（`plan_update` / `plan_removed`）、`session.notices: {}`（`notice` 模型回退/策略提醒）、`session.compaction: {}`（`compaction_update` / `compaction_summary_chunk`）。

### Phase 2：单 turn 生命周期内的运行中控制（解锁 Steer 与完整交互）

- **明确架构边界：仅在单 turn 运行期间暴露活跃连接句柄，不做跨 turn 常驻进程池**。
  - turn 结束后仍沿用现有 [managed-execution.ts](file:///Users/zhaoluming/other/windrose/src/tools/managed-execution.ts) 进程树清理与 `needs_check` 故障恢复不变量，不破坏会话独占锁，也不与外部终端争抢 `thread_active_writer` 锁。
- **核心落地项**：
  1. **执行中 Steer（`_session/steering`）**：握手时记录顶层 `_meta.steering.supported`，在运行中的 turn 句柄上暴露 `steer(prompt)` 方法（固定携带 `idleBehavior: "promptRequired"`），返回 `promptRequired` 时由 Windrose 调度器转入常规排队。覆盖 Codex + Claude Code。
  2. **通用权限审批与提问交互**：放开 Claude Code 与 Codex 的通用 `requestPermission`（含 `allow_always` 等选项与计划审批），接入 `elicitation/create`（先支持 `form` 表单问答并声明 `elicitation.form: {}`，同步覆盖 Codex、Claude Code 与 Antigravity；按需再加 `elicitation.url`）。
- **独立小迭代（按需推进，不与 Steer 强绑定）**：
  - **基于 `cursor_update` 的定点 `session/fork(cursorId)`**：落地时再声明 `clientCapabilities.session.cursors: {}`，替代风险更高的原地 `session/rewind`。
  - **子代理独立展示与取消**：落地 `subagent_update` 消费与子会话 `session/cancel` 时再声明 `clientCapabilities.subagents: {}`。

### Phase 3：远期架构储备（契合远程工作台定位，但不挤占当前排期）

- **只读会话跟随（`_session/read`）**：面向“白天在工作机终端/IDE 跑长任务、离开电脑后拿手机看进展”的跨设备场景，Codex `2.16.1` 与 Claude `0.118.1` 均已支持不抢 `thread_active_writer` 写锁的只读增量跟看。
- **MCP-over-ACP（`mcpServers` `type: "acp"`）**：不做通用第三方 MCP 配置后台，但保留作为标准通道，在未来需要时把 Windrose 自身的 [MemoryService](file:///Users/zhaoluming/other/windrose/docs/memory-context-plan.md)、任务历史或交接检索能力按需暴露给 ACP 工具调用，替代把大段记忆硬拼进 prompt 正文。
- **`systemPrompt` 拆分（独立专题评估）**：因涉及 [dialects.ts](file:///Users/zhaoluming/other/windrose/src/memory/dialects.ts) 静态/delta 上下文、[adapter.ts](file:///Users/zhaoluming/other/windrose/src/tools/adapter.ts) 的 `fileReferencePromptBlocks()` 强校验以及 Codex thread detach + reload 语义，待 MemoryService 与文件引用契约专门演进时再整体评估。
- **ACP v2 正式迁移**：待 ACP v2 规范冻结（GA）且 `session/inject` 标准落地后再评估从 v1 切换。

### 明确不纳入的能力（保持边界清晰）

- **`providers/list|set|disable` 与通用第三方 MCP 编排**：凭据、路由与第三方 MCP 维护在工作机本机工具配置中（符合 [tool-capability-inventory.md](file:///Users/zhaoluming/other/windrose/docs/tool-capability-inventory.md) 的隔离原则），避免个人工作台重复造轮子。
- **`session/rewind`**：不回滚磁盘文件改动，在编码场景下容易造成上下文与工作区状态撕裂；优先采用定点 `session/fork(cursorId)`。
- **客户端宿主 `fs/*` / `terminal/*`**：Codex 均不调用，Claude 仅 v1 支持 `fs/*`，收益远低于维护成本。

---

## 5. Phase 0 升级验收清单

```sh
# 1. 全量单元与集成测试（覆盖 adapter、approval、store、pwa、main）
pnpm test

# 2. 前端生产构建（验证 vite 8.4 + tailwindcss + react 19）
pnpm build

# 3. 浏览器端到端测试（验证 fast-mode 三档/开关、composer 模型选择器）
pnpm exec playwright install
pnpm run test:browser

# 4. 真实本机工具冒烟测试（验证 codex-acp@2.16.1、claude-agent-acp@0.118.1 实机握手、设置与交付）
pnpm run smoke:tools
pnpm run smoke:workstation

# 5. Antigravity 升级与认证复验（升级 agy 至 1.5.32+ 并登录后）
node scripts/smoke-extra-tools.ts antigravity
pnpm run smoke:workstation antigravity
```

**人工核对要点**：
- Codex 派单面板能正确识别 `Standard / Fast / Ultrafast` 速度档位；`recent_composer_settings`、`assignment_metrics.telemetry`、`assignment_options.session_options` 中的历史 `"on"` 值在续聊或默认回填时不会触发 `-32602` 报错。
- Codex 触发 `execute` 命令审批时，弹窗仍能正常弹出、展示完整命令并放行 `allow_once`，点击停止时仍走优雅 `session/cancel`。
- 静态资源托管拒绝 `.env` 等点文件请求（返回 `404`），PWA 与工作台页面加载正常。
- Claude 并发取消或连续派发后无残留孤儿进程。
