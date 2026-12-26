# 本机工具认证与账号切换入口方案

工具因登录失效触发「需要身份认证」或 `auth/status` 返回未登录时，Windrose 目前只展示静态文案和「认证入口数」（[`adapter.ts`](../src/tools/adapter.ts)、[`main.ts`](../src/server/main.ts)），缺少登录、退出登录与切换账号的操作入口。本方案聚焦**工作机本机**的一键认证、退出登录与切换账号能力，补齐 ACP v1/v2 认证协议层、本机门禁与前端联动入口；远程认证留作二期。

## 1. 范围与取舍

### 首版纳入（仅限工作机本机操作）

- **本机一键认证**：
  - **Claude**（`@agentclientprotocol/claude-agent-acp`）：`claude-ai-login`（Claude 订阅）、`console-login`（Anthropic Console，需非无头/非 SSH 环境）。
  - **Codex**（`@agentclientprotocol/codex-acp`）：`chat-gpt`（本机浏览器 OAuth）、`api-key`（读取工作机环境中的 `CODEX_API_KEY` / `OPENAI_API_KEY`）。
  - **Antigravity**（`agy acp`）：`oauth-personal`（Google 账号本机浏览器 OAuth）、`gemini-api-key`、`agent-platform`。
- **退出登录与切换账号（仅限本机）**：
  - 独立提供「退出登录」（`logout` / `auth/logout`）与「切换账号」，两者均提供内联二次确认。
  - 切换账号采用「先退出再登录」顺序执行（`codex-acp` 的 `hasWorkingChatGptLogin()` 在已有有效 ChatGPT 登录时会直接返回成功而不重新拉起 OAuth，必须先 `logout` 再 `authenticate`）。
- **远程与本机中继只读提示**：
  - 所有 `/api/tools/:id/auth*` 接口仅允许本机直连（`isLocalRequest(request)`），不加入 `workspaceRoutes` 与 `deviceWorkstationRoutes`，远程与中继请求不可调用认证写/轮询接口。
  - 远程页面仍可通过既有 `GET /api/tools/:id/status` 查看登录状态与只读认证能力，界面明确提示「工具认证仅支持在工作机本机操作」并提供安全的本机终端命令提示。
- **本机权限门禁与开关解耦**：
  - 复用现有本机确认码解锁门禁（[`local-approval.ts`](../src/server/local-approval.ts) 的 `x-windrose-local-approval` 与 `LocalApprovalUnlock`），防止本机未授权页面或恶意工具进程调用回环接口修改凭据。
  - 新增可选配置 `localToolAuth?: boolean`（缺省时继承 `localToolApprovals === true`）。本机确认码门禁 `localGate` 在 `localToolApprovals || localToolAuth` 时创建，而**所有本机审批权限判定**（[`main.ts`](../src/server/main.ts#L569) `approvalEnabled()`、[L711](../src/server/main.ts#L711) `isRemoteClosing`、[L821](../src/server/main.ts#L821) `closeRemote` 审批清理、[L1059](../src/server/main.ts#L1059) `canApprove()` 本机分支、[L1282](../src/server/main.ts#L1282) `localApprovalUnlock`）均独立检查 `config.localToolApprovals === true`，同时完整保留远程审批分流（`canApproveRemotely()` 与 `bootstrap.toolApprovals`），确保单开 `localToolAuth: true` 既不隐式开放本机审批，也不影响已开启的远程审批。

### 首版不做（留作二期或明确排除）

- **暂不做远程认证**：不新增 `remoteToolAuth` 配置，不接入 `elicitation/create (mode: "url")` / Codex 设备码远程流，不做 Claude / Antigravity 远程「粘贴回调码」登录。
- 不在 Windrose 页面采集、传输或落盘原始 API Key、OAuth Token 或授权回调码；凭据仍由各工具原生存储或工作机 `tool.env` 隔离管理。
- 不接入自定义网关认证（`auth._meta.gateway`）和供应商路由（`providers/*`）。
- 不对 DeepSeek Harness（`dsh`，其 ACP `authenticate` 不校验推理凭据）和 Hermes Agent 伪造 ACP 登录/退出按钮，统一保留原生管理指引。

## 2. ACP 协议与各工具能力适配

### 2.1 客户端能力声明原则

延续「按需声明」原则：普通派发 `runTool` 不额外开放 `auth.terminal`。仅在**工具状态握手探测**（`readToolHandshake`）与**认证专用连接**（`runToolAuth` / `runToolLogout`）中声明终端认证能力：

| 协议版本 | 握手探测与认证连接声明的客户端能力 | 目的 |
| --- | --- | --- |
| ACP v1 | `clientCapabilities.auth = { terminal: true }`、`clientCapabilities._meta = { "terminal-auth": true }` | 使 `claude-agent-acp` 返回终端登录方式、`codex-acp` 与 `agy acp` 返回完整本机登录列表 |
| ACP v2 | `capabilities.auth = { terminal: {} }` | 同上（由 [`acp-v2.ts`](../src/tools/acp-v2.ts) 在 `initialize` 中从统一选项翻译为 v2 形态） |

### 2.2 v1 / v2 协议层与 `adapter.ts` 补齐

1. **[`src/tools/adapter.ts`](../src/tools/adapter.ts)**：
   - 在 `execution` 上保留原始/规范化的 `authMethodList` 与 `canLogout`，同时**保留 `ToolHandshakeResult.authMethods: number` 原字段不变**（兼容 [`main.test.ts`](../src/server/main.test.ts) 中既有 12 处 `readHandshake` mock），新增独立可选字段 `authMethodList?: AcpAuthMethod[]` 与 `canLogout?: boolean`。
   - 提供 `runToolAgentAuth`（复用 `withAgent` 的 v1/v2 协商、超时、取消与进程组清理）用于执行 `authenticate` / `logout` 及同连接内的「先退出再登录」。
2. **[`src/tools/acp-v2.ts`](../src/tools/acp-v2.ts)**：
   - `initialize` 根据 `clientCapabilities` 按需翻译 `capabilities.auth = { terminal: {} }`。
   - 在 `request()` 中新增方法分发：
     - `"authenticate"` → `agent.request(acp.methods.agent.auth.login, { methodId: params.methodId }, opts)`
     - `"logout"` → `agent.request(acp.methods.agent.auth.logout, {}, opts)`
3. **注销能力判定差异**：
   - **v1**：检查 `agentCapabilities.auth?.logout != null`（实测 `claude-agent-acp@0.118.1`、`codex-acp@2.16.1`、`agy acp 1.6.1` 在 v1 均显式返回 `agentCapabilities.auth.logout: {}`）。
   - **v2**：SDK v2 `zAgentAuthCapabilities` 仅有 `status` 字段，规范明确 `auth/login` 与 `auth/logout` 由非空 `authMethods` 隐式声明。因此 v2 在 `authMethods.length > 0`（且非屏蔽适配器）时标记可注销，调用若返回 JSON-RPC `-32601` 则转译为「当前工具不支持退出登录」。

### 2.3 认证方式规范化与执行分类（`src/tools/acp-auth.ts`）

统一解析 v1（`id`、`type?: "terminal"`、`args`）与 v2（`methodId`、`type: "agent" | "terminal"`、`args`）为 `AcpAuthMethod`，按适配器身份、运行环境与方法参数归类为 3 种执行模式：

| `executionMode` | 判定条件 | 本机行为 |
| --- | --- | --- |
| `local_agent` | `kind === "agent"`（排除 `gateway` 类与 `dsh`/`hermes-agent`），如 Codex `chat-gpt` / `api-key`、Antigravity `oauth-personal` / `gemini-api-key` / `agent-platform` | 一键调用 ACP `authenticate` / `auth/login` |
| `local_terminal_browser` | `kind === "terminal"`，命中白名单：`@agentclientprotocol/claude-agent-acp` 的 `claude-ai-login`（`["--cli", "auth", "login", "--claudeai"]`）与 `console-login`（`["--cli", "auth", "login", "--console"]`），**且**当前工作机工具环境不含 `NO_BROWSER` / `SSH_CONNECTION` / `SSH_CLIENT` / `SSH_TTY` / `CLAUDE_CODE_REMOTE`（Linux 另需存在 `DISPLAY` 或 `WAYLAND_DISPLAY`），且 `tool.args` 仅含适配器已知兼容参数（如空或 `--hide-claude-auth`） | 一键拉起 `tool.command` 执行本机浏览器 OAuth |
| `manual_terminal` | 其他 `kind === "terminal"`（含无头/SSH 下的 `claude-login` `["--cli"]` 与 `console-login`、Antigravity `terminal-login` `["--login"]`） | 不后台拉起，展示安全的本机终端命令供复制 |

**环境变量凭据前置检查**：

- `codex-acp` 无条件声明 `api-key` 方式，执行时才检查 `CODEX_API_KEY` / `OPENAI_API_KEY`（[`codex-acp`](../adapters/codex/node_modules/@agentclientprotocol/codex-acp/dist/index.js#L35818,L39377-L39387)）。
- 规范化 `methods` 时，对已知依赖环境变量的认证方式（Codex `api-key` 检查 `CODEX_API_KEY` / `OPENAI_API_KEY`；Antigravity `gemini-api-key` 检查 `GEMINI_API_KEY`）基于 `toolEnvironment(tool)` 计算布尔字段 `envConfigured: boolean`（**绝不返回变量值**）。
- 发起登录或切换（尤其是 `switchAccount: true`）前，服务端先核验目标方式的 `envConfigured !== false`；若缺失则在执行 `logout` 之前直接拒绝并返回 `409 TOOL_AUTH_ENV_MISSING`，避免先注销已有账号再发现环境变量未配置。

**安全与正确性约束**：

- **绝不信任 agent 返回的可执行路径或环境变量**：执行 `type: "terminal"` 时，一律以 Windrose 登记的 `tool.command`、参数 `[...tool.args, ...method.args]` 与 `toolEnvironment(tool)` 启动，完全忽略 `_meta["terminal-auth"].command` 和 agent 下发的 `method.env`。
- **`method.args` 与 `commandHint` 安全构造**：
  - 严格校验每项参数不含控制字符/换行（`[\u0000-\u001f\u007f]`），限制参数条数（<= 16）与单参长度（<= 256）；不合法则拒绝用于自动启动且不生成 `commandHint`。
  - `commandHint` 仅使用逻辑命令名（对项目内托管适配器如 `claude-agent-acp` 输出 `pnpm --dir adapters/claude exec claude-agent-acp ...`，对其他工具使用 `basename(tool.command)`），并对每个参数做 POSIX 单引号转义，绝不向前端暴露含用户名/目录结构的绝对路径或 `tool.env`。
- **屏蔽无关适配器**：DeepSeek Harness（`dsh`）与 Hermes（`hermes-agent`）不展示 ACP 登录/退出按钮，保留原生配置指引。
- **Claude 无 TTY 实测门禁**：本机拉起 `claude-agent-acp --cli auth login --claudeai` / `--console` 时以 `stdio: ["ignore", "pipe", "pipe"]`、`detached: true` 启动，输出缓冲上限 32 KiB，不向前端回传原始日志全文。**步骤 1 实装前先在本机实测验证**无 TTY 下原生 CLI 是否直接唤起系统浏览器并完成 localhost 回调退出；若无 TTY 会退化为要求粘贴授权码，则首版直接归类为 `manual_terminal`。

## 3. 认证运行态、并发隔离与缓存一致性（`src/server/tool-auth.ts`）

### 3.1 统一异步操作模型（登录、注销、切换共用 `202` + 轮询）

浏览器 OAuth 登录通常耗时 15 秒至数分钟，`login`、`logout`、`switch` 统一采用「`POST` 发起即返回 `202` + `GET /api/tools/:id/auth` 轮询 + `POST /api/tools/:id/auth/cancel` 取消」模式，内存维护每个 `toolId` 的 `ToolAuthOperation`：

```ts
type ToolAuthOperationState =
  | "running"
  | "succeeded"
  | "failed"
  | "cancelled";

type ToolAuthOperationView = {
  operationId: string;
  toolId: string;
  action: "login" | "logout" | "switch";
  methodId?: string;
  methodName?: string;
  state: ToolAuthOperationState;
  startedAt: string;
  updatedAt: string;
  expiresAt?: string;
  loggedOutPrevious?: boolean;   // switchAccount 已退出旧账号后置 true
  error?: string;
  authSummary?: AcpAccountSummary;
};
```

### 3.2 优雅取消时序

实测 [`codex-acp`](../adapters/codex/node_modules/@agentclientprotocol/codex-acp/dist/index.js#L38059-L38065) 的 `runAccountLogin` 仅在收到 `$/cancel_request` 触发 `signal` 中止且 `codex app-server` 尚未退出时才调用 `accountLoginCancel({ loginId })`。点击「取消」或超时触发时：

- 对 ACP `agent` 认证：先通过 `agent.request(..., { cancellationSignal })` 发送 `$/cancel_request` 并等待短暂宽限（最多 1000 ms）让适配器清理会话，再走 [`adapter.ts`](../src/tools/adapter.ts) 的托管子进程组清理（`SIGTERM` → `SIGKILL`）。
- 对 `terminal` 认证：直接向子进程组发送 `SIGTERM` → 200ms → `SIGKILL`。

### 3.3 切换账号（`switchAccount: true`）连接策略与半成功收口

- **前置检查**：若目标认证方式依赖环境变量且 `envConfigured === false`，直接返回 `409 TOOL_AUTH_ENV_MISSING`，不执行 `logout`。
- **连接复用**：
  - Codex / Antigravity（`agent` 类登录）：在**同一条 ACP 连接**内先检查 `auth/status`（若已知 `unauthenticated` 则跳过 `logout`，避免 `codex-acp` 的 `logout()` 在无已登录账号时等待 `account/updated` 阻塞），再执行 `logout` → `authenticate`/`auth/login`。
  - Claude（`terminal` 类登录）：先通过 ACP 连接执行 `logout` 并关闭该连接，再启动终端 OAuth 子进程。
- **半成功收口**：一旦 `logout` 成功，立即置 `loggedOutPrevious = true`、递增 `authEpoch`、清理账号相关缓存并将 `observedAccountCache` 更新为 `unauthenticated`（对无 `auth/status` 能力的工具则清除旧观测）。如果随后的新登录失败、超时或被取消，终态错误明确提示「原账号已退出，新登录未完成，当前处于未登录状态」，前端同步清空 `modelCatalogs` 并刷新工具状态。

### 3.4 并发互斥、调度阻塞与停机清理

- **与派发的双向互斥**：
  1. 发起 `login` / `logout` / `switch` 前，同时检查 `live` 以及 SQLite 中该 `toolId` 是否存在 `queued` / `starting` / `running` / `needs_check` 派发；存在时返回 `409`（`TOOL_AUTH_DISPATCH_ACTIVE`）。
  2. 同一 `toolId` 同时只允许一个活跃认证操作；并发发起返回 `409`（`TOOL_AUTH_BUSY`）。
  3. 认证操作活跃期间，[`store.ts`](../src/server/store.ts#L2032-L2046) 的 `claim(trackLaunch, blockedToolIds)` 在事务内 `candidate` 查询条件中直接排除正在认证的 `toolId`（[`dispatch-runtime.ts`](../src/server/dispatch-runtime.ts) 的 `drain()` 传入当前认证中的工具集合），使该工具的排队任务保持 `queued` 且**不阻塞其他工具的正常派发**；认证进入终态后立即调用 `schedule()` 恢复调度。
- **超时与停机清理**：
  - 登录与切换操作默认超时 **5 分钟（300,000 ms）**；退出登录超时 **15 秒**。
  - 服务停机时：`preClose` 中止所有活跃认证操作，`onClose` 中 `await toolAuth.close()` 确保子进程组全部回收后再退出。
  - 终态操作在内存中保留 60 秒供前端展示终态结果。

### 3.5 缓存失效与认证失败联动

- **单调代次 `authEpoch`（同时隔离在途探测复用与缓存写回，仅失效账号相关缓存）**：
  - 在 [`main.ts`](../src/server/main.ts) 为每个 `toolId` 维护单调递增的 `authEpoch`。
  - 认证成功、退出成功（含 `switchAccount` 中途退出成功）或派发因认证失败时，递增该 `toolId` 的 `authEpoch`，仅清理依赖账号/凭据的缓存：
    - `observedAccountCache`（账户与额度观测）
    - `handshakeSnapshots`（该 `toolId` 跨项目的握手与账户快照）
    - `settingsSnapshots`（[`main.ts`](../src/server/main.ts#L1805-L1827) 的 `/api/tool-options` 模型/选项目录缓存，含 5 分钟 stale 窗口）
  - 不默认清理与账号无关的协议/会话能力缓存（`resumeCapabilities`、`toolCommandsCache`）。
  - **三类在途探测均按 `authEpoch` 区分复用，并保留旧探测至结束**（[`handshakeProbes`](../src/server/main.ts#L740)、[`statusProbes`](../src/server/main.ts#L1448)、[`settingsProbes`](../src/server/main.ts#L1810)）：
    - 在途探测 key 直接纳入 `authEpoch`（不提前摘除旧代次条目）：切号后的 `status?refresh=1` 或 `/api/tool-options` 使用新 `authEpoch` 查表，绝不复用切号前未结束的旧探测；同时旧探测保留在 map 中直至自身 `finally` 清理，确保并发上限计数（[`main.ts`](../src/server/main.ts#L1813)）与现有停机等待（[`main.ts`](../src/server/main.ts#L2606) 的 `Promise.allSettled(settingsProbes.values())`，不额外扩展到 `handshakeProbes`/`statusProbes`）均不漏计、不漏等。
    - 在途探测写回缓存前校验 `startedEpoch === currentEpoch`，延迟返回的旧探测结果直接丢弃，不得反写新账号缓存。
- **派发认证失败同步更新观测（[`dispatch-runtime.ts`](../src/server/dispatch-runtime.ts)）**：
  - 单轮执行中记录 `observedAuthUnauthenticated` 与 `observedQuotaInRun`。
  - 当派发因「需要身份认证」失败且本轮未收到 `unauthenticated` 通知时，向 `onToolAccountStatus` 上报 `{ auth: { state: "unauthenticated", accounts: [] } }` 并传 `preserveQuota: observedQuotaInRun`——仅在同轮未上报新额度池时清空旧缓存额度，既解决中途 token 失效后卡片仍挂旧额度余量的问题，又完整保留 [`main-sessions.test.ts`](../src/server/main-sessions.test.ts) 既有断言。

## 4. 安全边界、配置与 HTTP API

### 4.1 配置项、审批解耦与 Bootstrap 暴露

- 在 [`src/server/service-config.ts`](../src/server/service-config.ts) 与 [`windrose.example.json`](../windrose.example.json) 新增可选布尔配置：
  - `localToolAuth?: boolean`（缺省时跟随 `localToolApprovals === true`；显式 `true` 时启用本机确认码门禁但不影响审批开关；显式 `false` 时关闭本机工具认证；示例配置默认为 `false`）。
- **本机审批与本机认证完全解耦（[`src/server/main.ts`](../src/server/main.ts)）**：
  - 设 `localToolApprovalsEnabled = config.localToolApprovals === true`、`localToolAuthEnabled = config.localToolAuth ?? localToolApprovalsEnabled`。
  - `localGate = (localToolApprovalsEnabled || localToolAuthEnabled) ? createLocalApprovalGate(...) : undefined`。
  - 所有本机审批判定均独立检查 `localToolApprovalsEnabled`（而非 `localGate !== undefined`），并**保留现有远程审批分流**：
    - `approvalEnabled()`（L569）：`remoteApprovalEnabled() || localToolApprovalsEnabled`
    - `isRemoteClosing()`（L711）：`!localToolApprovalsEnabled && !activeRemote?.listener.listening`
    - `closeRemote()`（L821）：`if (!localToolApprovalsEnabled) dispatch.cancelApprovals()`
    - `canApprove(request)`（L1057–1059）：远程分支维持 `canApproveRemotely(request)` 不变；本机分支收紧为 `localToolApprovalsEnabled && Boolean(localGate?.valid(localApprovalToken(request)))`
    - `GET /api/bootstrap`（L1281–1282）：保持 `canApprove(request) ? { toolApprovals: true }` 不变（远程审批开启且本机审批关闭时仍正常返回 `toolApprovals: true`）；仅将本机解锁提示 `localApprovalUnlock: true` 限定在 `localToolApprovalsEnabled && isLocalRequest(request)`，工具认证的解锁引导由 `capabilities.toolAuth.reason === "local_unlock_required"` 独立驱动。
  - `/api/local-approval/challenge*` 与 `DELETE /api/local-approval` 路由在 `localGate !== undefined` 时开放，供审批与工具认证复用同一本机确认码令牌。
- 在 [`src/server/local-approval.ts`](../src/server/local-approval.ts) 按实际开启的能力生成系统确认框文案（仅审批 / 仅工具认证 / 审批与工具认证），任务页既有按钮文案「允许此页面处理审批」保持不变。
- 在 `GET /api/bootstrap` 的 `capabilities` 中新增结构化字段：
  ```ts
  toolAuth: {
    enabled: boolean;
    reason?: "local_only" | "local_disabled" | "local_unlock_required";
  }
  ```

### 4.2 权限校验矩阵

所有接口一律执行 `requireTrustedRead(request)` 与 `Cache-Control: no-store`；所有 `POST` 写接口**强制校验 `x-windrose-expected-workstation` 请求头**与当前工作机 UUID 一致。

| 请求来源 | `GET /status`（仅能力，永不含 `operation`） | `GET /auth` | 登录 / 切换 / 注销 / 取消 |
| --- | --- | --- | --- |
| **本机 + `localToolAuth` 关闭** | 允许 | `403 LOCAL_TOOL_AUTH_DISABLED` | `403 LOCAL_TOOL_AUTH_DISABLED` |
| **本机 + 未解锁** | 允许 | `403 LOCAL_APPROVAL_REQUIRED` | `403 LOCAL_APPROVAL_REQUIRED` |
| **本机 + 已解锁** | 允许 | 允许 | 允许（`local_agent`、`local_terminal_browser` 及声明支持注销的工具） |
| **远程直达（经远端监听器）** | 允许（只读能力） | `403 TOOL_AUTH_LOCAL_ONLY` | `403 TOOL_AUTH_LOCAL_ONLY` |
| **本机中继 `/w/:instanceId` 与设备凭据** | 允许（只读能力） | 未注册到 `workspaceRoutes` 与 `deviceWorkstationRoutes`，中继不转发（`404`） | 未注册到 `workspaceRoutes` 与 `deviceWorkstationRoutes`，中继不转发（`404`） |

### 4.3 HTTP 接口清单

1. **`GET /api/tools/:id/status?projectId=...`**（扩展现有接口）
   - **仅返回只读认证能力，永不返回 `operation`**：
     ```ts
     auth?: {
       supported: boolean;
       canLogout: boolean;
       methods: Array<{
         id: string;
         name: string;
         description?: string;
         kind: "agent" | "terminal";
         executionMode: "local_agent" | "local_terminal_browser" | "manual_terminal";
         envConfigured?: boolean;
         commandHint?: string;
       }>;
     }
     ```
2. **`GET /api/tools/:id/auth`**（仅本机已解锁可达）
   - 读取内存中当前/最近一次 `{ operation, accountSummary? }`，不触发外部子进程探测。
3. **`POST /api/tools/:id/auth/login`**（仅本机已解锁可达）
   - 请求头必填 `x-windrose-expected-workstation`；请求体白名单：`{ methodId: string, projectId?: string, switchAccount?: boolean }`。
   - 校验工具可用、无活跃/排队/待核对派发、无进行中认证、目标方式存在且为 `local_agent` 或 `local_terminal_browser`、环境变量前置检查通过；异步启动并返回 `202` + `{ operation }`。
4. **`POST /api/tools/:id/auth/logout`**（仅本机已解锁可达）
   - 请求头必填 `x-windrose-expected-workstation`；请求体白名单：`{ projectId?: string }`。
   - 校验工具支持注销、无活跃/排队/待核对派发、无进行中认证；异步启动注销（上限 15s）并返回 `202` + `{ operation }`。
5. **`POST /api/tools/:id/auth/cancel`**（仅本机已解锁可达）
   - 请求头必填 `x-windrose-expected-workstation`；请求体白名单：`{ operationId: string }`。
   - 优雅中止对应操作并回收进程组，返回 `200` + `{ operation }`（不匹配或已结束返回 `409`）。

> [`src/server/remote-workstations.ts`](../src/server/remote-workstations.ts) 的 `workspaceRoutes` 与 `deviceWorkstationRoutes` 均不添加认证接口，不涉及 ECS 网关改动。

## 5. 前端交互设计

### 5.1 工具中心深链定位与 SPA 导航

- 在 [`web/src/workstation-scope.js`](../web/src/workstation-scope.js) 新增 `toolsLinkFor(toolId, projectId, anchor)`，生成 `${homePath}?tools&tool=<toolId>&project=<projectId>#tool-auth`。
- 同步更新 [`web/src/workstation-page.jsx`](../web/src/workstation-page.jsx) 的 `navigate()` 与重新登录链接（L624、L680、L1417），保留 `?tools&tool=...&project=...#tool-auth` 参数，通过 SPA 路由切换避免整页刷新丢失任务草稿。
- [`web/src/tool-center.jsx`](../web/src/tool-center.jsx) 在初始化与路由变化时同步更新选中工具与项目，并在带 `#tool-auth` 时聚焦认证卡片。

### 5.2 工具中心「账户认证」卡片（[`tool-center.jsx`](../web/src/tool-center.jsx)）

在工具状态网格顶部新增 `id="tool-auth"` 的「账户认证」卡片：

- **门禁与来源提示态**：
  - **远程网页或本机中继（`reason === "local_only"` 或 `workstation.targetBinding != null`）**：提示「工具认证仅支持在工作机本机操作」，展示只读状态与可复制的本机终端命令，不请求 `/api/tools/:id/auth`。
  - **本机未解锁（`reason === "local_unlock_required"`）**：复用从 [`dispatch-feedback.jsx`](../web/src/dispatch-feedback.jsx) 导出的 `LocalApprovalUnlock`（支持自定义按钮与提示文案，任务页审批按钮维持原「允许此页面处理审批」），解锁后自动刷新 bootstrap 立即开放按钮。
  - **本机未开启（`reason === "local_disabled"`）**：提示在工作机配置中开启 `localToolAuth: true`（或 `localToolApprovals: true`），同时展示可复制的本机终端命令。
- **操作态（本机已解锁）**：
  - 进入工具页时调用一次 `GET /api/tools/:id/auth` 同步是否有进行中操作；存在 `running` 时按 1.5s 轮询。
  - **未登录或状态未知**：按 `methods` 展示按钮（Codex `api-key` 旁标注「使用工作机环境变量」，若 `envConfigured === false` 则置灰提示未配置）；`manual_terminal` 展示「复制本机终端命令」。
  - **已登录**：展示当前账户摘要；支持注销时显示「退出登录」（内联二次确认）与「切换账号」（先选目标方式，再经内联二次确认并提示「将先退出当前账号，中途取消无法恢复原登录；未保存的默认设置修改将被丢弃」，确认后发 `switchAccount: true`）。
  - **环境变量凭据留存说明**：若 `logout` 成功但刷新后 `authState` 仍为 `authenticated`（如 Claude 配置了 `ANTHROPIC_API_KEY` 或 `apiKeyHelper`），明确说明当前仍由环境变量/密钥助手提供认证。
- **进行中态与终态联动**：
  - 显示「请在工作机打开的浏览器中完成登录…」或「正在退出登录…」、超时倒计时与「取消」按钮。
  - 进入终态（`succeeded`，或 `switchAccount` 中途退出后的 `failed`/`cancelled`）后停止轮询：在 [`workspace-client.js`](../web/src/workspace-client.js) 清空 `modelCatalogs` 缓存，立即触发 `GET /api/tools/:id/status?refresh=1`，并递增 `authRevision` 纳入 `ToolPreferences` 的组件 `key`（`key={JSON.stringify([snapshot.preferences ?? {}, authRevision])}`）。组件重置后自动通过 `AbortController` 取消切号前未结束的 `/api/tool-options` 请求、清空旧模型目录并退出编辑态，避免旧账号未保存草稿带入新账号触发 422 或误保存，无需额外做草稿对账状态机。
- **补全原生管理链接**：在 `toolManagement` 补充 `claude` 与 `antigravity` 文档入口。

### 5.3 派发失败卡片联动（[`conversation-assignment.jsx`](../web/src/conversation-assignment.jsx)）

- 在失败状态提示区（**位于 `!item.review` 之外**，确保独立审稿派发认证失败同样可见），当 `item.state === "failed"` 且满足以下任一条件时展示认证入口：
  1. `accountAlert?.authState === "unauthenticated"`
  2. `item.error` 命中 `需要身份认证`
- 入口采用 SPA 回调跳转至 `toolsLinkFor(item.toolId, taskProjectId, "tool-auth")`；按钮文案按当前入口自动区分：
  - 本机入口（`capabilities.toolAuth?.reason !== "local_only"` 且非中继页）→ **「前往工具认证」**
  - 远程 / 中继入口 → **「查看认证状态与本机命令」**

## 6. 实施步骤与验收清单

1. **步骤 1 · 本机实测与 ACP 协议层**：
   - 先在本机实测 `claude-agent-acp --cli auth login --claudeai` 在 `stdio: ["ignore", "pipe", "pipe"]` 下的行为（确认是否直接拉起浏览器完成 OAuth，或需归类为 `manual_terminal`）。
   - 新增 `src/tools/acp-auth.ts`，扩展 `src/tools/acp-v2.ts`、`src/tools/adapter.ts`。
   - 单元测试覆盖：v1/v2 `authMethods` 规范化与环境敏感分类、`envConfigured` 检测（不泄露变量值）、`_meta["terminal-auth"]` 路径/env 忽略、`commandHint` 消毒与转义、v1/v2 `authenticate`/`auth/login` 与 `logout`/`auth/logout`、先 `$/cancel_request` 再回收进程组、保持 `ToolHandshakeResult.authMethods: number` 兼容。
2. **步骤 2 · 服务端配置、运行时与路由**：
   - 修改 `src/server/service-config.ts`、`windrose.example.json`、`src/server/local-approval.ts`、`src/server/store.ts`、新增 `src/server/tool-auth.ts`，接入 `src/server/main.ts`、`src/server/dispatch-runtime.ts`。
   - 集成测试覆盖：
     - 本机认证与审批解耦：验证 `localToolAuth: true` + `localToolApprovals: false` 下不开放本机审批（`approvalEnabled`、`canApprove` 本机分支、`isRemoteClosing`、`closeRemote`、`localApprovalUnlock`），且在 `remoteToolApprovals: true` 时远程审批 `bootstrap.toolApprovals: true` 与远程审批决策仍正常工作；
     - 本机三态门禁、直达远程请求 `/api/tools/:id/auth*` 返回 `403 TOOL_AUTH_LOCAL_ONLY`、本机中继 `/w/:instanceId/api/tools/:id/auth*` 不转发（`404`）且不在 `workspaceRoutes` 与 `deviceWorkstationRoutes` 中、`GET /api/tools/:id/status` 永不返回 `operation`；
     - `expectedWorkstationHeader` 强制校验、`login`/`logout`/`switch` 统一 `202` 异步轮询、`switchAccount` 切 `api-key` 缺环境变量时先拒不注销；
     - `queued`/`needs_check` 冲突拦截、认证期间 `store.claim()` 排除认证中工具且不阻塞其他工具正常派发、`authEpoch` 按代次隔离 `statusProbes`/`handshakeProbes`/`settingsProbes` 复用与旧探测延迟返回防脏写、旧探测尚未结束时仍计入并发上限且停机 `onClose` 正常等待 `settingsProbes` 完成、`switchAccount` 半成功收口、认证失败回写保留同轮额度池。
3. **步骤 3 · 前端入口与交互**：
   - 修改 `web/src/workstation-scope.js`、`web/src/workspace-client.js`、`web/src/dispatch-feedback.jsx`、`web/src/tool-center.jsx`、`web/src/conversation-assignment.jsx`、`web/src/workstation-page.jsx` 及相关样式。
   - Playwright 浏览器测试覆盖：普通派发与审稿失败卡片 SPA 跳转预选工具并聚焦 `#tool-auth`、本机解锁→登录/异步注销/切换账号（含二次确认、环境变量缺省置灰与环境变量留存提示）、编辑「项目派发默认」期间切换账号重置表单并中止旧 `/api/tool-options` 请求、远程与中继页只读提示（不请求 `/auth`）、既有 `local-approval.spec.ts` 与 `approval-location.spec.ts` 回归通过。
4. **步骤 4 · 本机实机验收**：
   - 本机实测 Claude、Codex、Antigravity 的登录、退出与切换账号完整闭环。
