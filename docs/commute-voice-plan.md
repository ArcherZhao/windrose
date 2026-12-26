# Windrose 通勤熄屏全双工语音方案（本地算力优先）

2026-12-12 · 状态：设计 RFC

## 1. 目标与设计约束

本方案面向 Windrose 的核心移动场景——**离桌遥控与通勤熄屏全双工语音交互**，在以下四项已确认约束下设计端到端架构（前置调研见[语音输入与输出方案调研](voice-input-output-research.md)）：

1. **首要场景**：手机离桌遥控与通勤熄屏通话（4G/5G 蜂窝网、地铁/步行弱网切换、蓝牙耳机/AirPods、口袋锁屏防误触、旁人说话防误打断）。
2. **输出基线**：保留**「原文朗读」**作为基础，支持随时开口打断、按段定位与断点续播、代码块/超长 URL 友好占位跳过（口令可展开）。
3. **算力策略**：优先压榨 Mac 工作机本地 Apple Silicon 算力（目标基准为 **M4 Max + 128 GB 统一内存**，同时兼容 16–32 GB 轻量档配置），所有语音识别、声纹门控、语义断句、清洗路由与语音合成均在工作机本地完成，音频零外发至第三方语音云。
4. **客户端形态**：iOS（Swift）与 Android（Kotlin）分别原生实现极简语音壳，**深度复用现有 Windrose PWA 网页工作台**（登录、工作机总览、项目管理、派发卡片、diff 交接、记忆与工具审批）；原生层仅接管 WebView 无法稳定承载的音频采集播放、WebRTC 双向音轨、熄屏保活与锁屏/蓝牙路由控制。

---

## 2. 总体架构与三节点分工

沿用 Windrose 现有「公网 ECS 入口 + SSH 反向隧道 + 内网 Mac 工作机」的部署模式（见[工作机架构](architecture.md)与[工作机服务规格](workstation-service.md)），语音链路采用 **“ECS 纯媒体中继 + Mac 主动外连承担 100% 本地推理 + 手机双端原生壳复用 PWA”** 的三节点拓扑：

```mermaid
flowchart LR
  subgraph Phone["手机原生壳 (iOS Swift / Android Kotlin)"]
    WV["嵌入式 WebView<br/>直接加载现有 Windrose PWA"]
    BR["JS Bridge<br/>window.WindroseNativeVoice"]
    RTCClient["原生 LiveKit SDK<br/>CallKit / 前台服务 · 蓝牙 HFP · AEC"]
    WV <--> BR <--> RTCClient
  end

  subgraph ECS["现有公网 ECS (无 AI 算力负载)"]
    Entry["现有 Windrose HTTPS 入口<br/>复用登录态 · 签发短时效 Room Token"]
    LK["自托管 LiveKit Server<br/>SFU + 单端口 UDP 7882 + TURN/TLS（A 用 5349，B 用 443）"]
  end

  subgraph Mac["Mac 工作机 (M4 Max · 128 GB 统一内存)"]
    VW["Windrose 语音模块 (src/voice · 独立 Node Worker)<br/>@livekit/agents · sherpa-onnx-node · onnxruntime-node<br/>降噪 · 机主声纹门控 · Smart Turn · 状态机 · 分段朗读"]
    MR["可插拔本地推理后端 (本机回环)<br/>mlx-audio (Qwen3-ASR/TTS) · LM Studio (清洗路由)<br/>或纯 Node 档 (sherpa-onnx-node)"]
    WS["Windrose Fastify (127.0.0.1:4317)<br/>幂等派发 · SSE 事件 · SQLite · 审批"]
    ACP["ACP 工具进程<br/>(Codex / Claude Code / Hermes)"]
  end

  WV <-->|"现有 HTTPS / SSE"| Entry
  RTCClient <-->|"WebRTC Opus 双向音轨 + DataChannel"| LK
  LK <-->|"Mac 主动外连 WebRTC/WSS (免公网 IP)"| VW
  VW <-->|"本机 OpenAI 兼容 HTTP / 进程内 Addon"| MR
  VW <-->|"进程间消息 / 本机服务调用"| WS
  WS <-->|"ACP"| ACP
```

### 分工边界

- **手机原生壳**：不重写工作台页面，只维护「嵌入式 WebView + 原生音频/通话引擎 + 迷你悬浮通话条/锁屏控制」。通话中的麦克风采集、扬声器播放、WebRTC 传输、熄屏保活 100% 走原生 SDK，彻底绕开 WebView 锁屏断麦与自动播放限制。
- **公网 ECS**：只部署单机 LiveKit Server 做蜂窝网 NAT 穿透与媒体转发，**不跑任何语音模型**。单路 1v1 Opus 双向语音仅占用约 30–64 kbps 带宽与极低 CPU/内存，轻量 ECS 即可稳定运行。
- **Mac 工作机**：**不新建 Python 业务项目**，所有语音编排、状态机、声纹门控、原文分段朗读与派发联动全部收口在 Windrose 现有 Node.js / TypeScript 仓库内（`src/voice/`），运行时以独立 Node Worker 子进程或 `worker_threads` 承载，避免音频帧计算阻塞 Fastify 主事件循环；模型推理抽象为可插拔 Provider，直接复用本机 `mlx-audio` 服务（加载已有 `Qwen3-ASR` / `Qwen3-TTS` 权重）与 LM Studio，也可一键切换至纯 `sherpa-onnx-node` 无外部推理进程档。

---

## 3. 移动端方案：iOS / Android 分别原生 + 复用 PWA

### 3.1 复用策略与分层职责

| 层级 | 承载载体 | 负责能力 |
| :--- | :--- | :--- |
| **业务工作台层（约 90%）** | 现有 Windrose PWA（运行在原生 `WKWebView` / Android `WebView` 中） | 登录态、工作机选择、项目管理、任务与会话列表、派发详情、diff 交接、记忆管理、工具审批卡片、正文朗读段落高亮、触发“开始语音通话”按钮 |
| **原生语音运行时（约 10%）** | Swift（iOS）/ Kotlin（Android） | LiveKit 原生 WebRTC 音轨、CallKit / Android 前台服务熄屏保活、蓝牙 AirPods HFP 路由、来电/音频中断恢复、DataChannel 与 JS Bridge 转发、顶部迷你通话状态条 |

**关键原则**：

1. **网页随服务端即时更新**：WebView 加载已配置的 Windrose 公网 HTTPS 入口（或局域网受信任入口），日常迭代工作台界面无需重新打包发版 App。
2. **原生独占音频焦点与提示音统一混音**：开始收音、已入队派发、任务交付、待审批告警等系统提示音（Earcons）一律由 **Mac Voice Worker 直接混入下行 WebRTC 音轨**，移动端绝不另起独立播放器播放提示音，避免抢占 `AVAudioSession` 或 Android 音频焦点导致麦克风断流。
3. **WebView 挂起不影响通话**：手机熄屏后操作系统可能冻结 WebView JS 执行，但原生 LiveKit SDK 与 CallKit / 前台服务持续持有双向音轨；亮屏恢复 WebView 后，原生层通过 Bridge 同步最新快照（通话态、草稿、朗读段落索引、挂起审批），界面即时对齐。

### 3.2 Web ↔ Native JS Bridge 协议与安全边界

为屏蔽 iOS（`WKScriptMessageHandler`）与 Android（`WebViewCompat.addWebMessageListener`）底层传输差异，PWA 侧封装极薄适配层 `web/src/native-voice-bridge.js`，对上统一暴露 `window.WindroseNativeVoice`，底层采用**带 `reqId` 的结构化 JSON 消息信封**通信：

```ts
// Web -> Native 请求信封
type BridgeRequest = {
  v: 1;
  reqId: string;           // 匹配 Promise 回调
  method: "getCapabilities" | "startCall" | "stopCall" | "setMuted"
        | "updateBinding" | "sendVoiceCommand" | "getSnapshot";
  params?: Record<string, unknown>;
};

// Native -> Web 响应 / 事件信封
type BridgeResponse = { v: 1; reqId: string; ok: boolean; data?: unknown; error?: string };
type BridgeEvent    = { v: 1; event: "call_state" | "turn_state" | "draft_update"
                                   | "reading_progress" | "approval_alert" | "snapshot";
                        seq: number; payload: Record<string, unknown> };
```

#### 安全隔离铁律（防止恶意页面调用原生麦克风/通话）

1. **精确 Origin 白名单**：原生壳只允许用户显式配置的 Windrose 规范公网来源（如 `https://windrose.example.com`，精确匹配 `scheme + host + port`）绑定 Bridge；任何外链或 OAuth 跳转一律拉起系统浏览器（`SFSafariViewController` / Chrome Custom Tabs），不留在特权 WebView 内。
2. **仅限主框架（Main Frame Only）**：拦截所有 `<iframe>` 的 Bridge 调用，防止第三方嵌入内容越权。
3. **禁止原生拼接原始 JS 字符串**：iOS 侧用 `callAsyncJavaScript` 传参或先经 `JSONSerialization` 编码再派发事件；Android 侧使用 `WebViewCompat.addWebMessageListener` 的 `replyProxy.postMessage(...)`，**不使用反射风险高的 `@JavascriptInterface`**。

#### Web → Native 方法清单

| 方法 | 参数 | 行为 |
| :--- | :--- | :--- |
| `getCapabilities()` | 无 | 返回 `{ platform: "ios" \| "android", nativeVoice: true, bridgeVersion: 1, callKit: boolean, coreTelecom: boolean }`，PWA 据此渲染“通勤通话”入口 |
| `startCall(config)` | `{ voiceSessionId, livekitUrl, token, tokenExpiresAt, workstationId, projectId, taskId?, assignmentId?, displayTitle }` | 校验麦克风权限、拉起 CallKit / 前台服务并连接 LiveKit 房间；成功返回当前 `CallSnapshot` |
| `stopCall(reason?)` | `"user" \| "logout" \| "error"` | 断开 LiveKit、停轨释放音频会话、结束 CallKit / 前台服务（前端同时调 `/api/voice/sessions/:id/end`） |
| `setMuted(muted)` | `boolean` | 开关上行静音（与锁屏/通知栏静音键双向同步） |
| `updateBinding(binding)` | `{ workstationId, projectId, taskId?, sessionId? }` | 亮屏切换项目/会话后经 DataChannel 同步至 Mac 语音 Worker |
| `sendVoiceCommand(cmd)` | `{ type: "confirm_draft" \| "cancel_draft" \| "read_result" \| "pause_reading" \| "resume_reading" \| "next_segment" \| "read_code", payload? }` | 亮屏按钮与口头声控共用同一条指令通道 |
| `getSnapshot()` | 无 | WebView 从熄屏/后台恢复或刷新页面后主动拉取原生最新状态快照 |

#### Native → Web 推送事件

| `event` | 载荷关键字段 | WebView 行为 |
| :--- | :--- | :--- |
| `call_state` | `{ state: "idle" \| "connecting" \| "connected" \| "reconnecting" \| "ended", muted, audioRoute: "bluetooth" \| "speaker" \| "earpiece" \| "wired", reconnectAttempt? }` | 更新顶部迷你通话条、路由图标与弱网重连提示 |
| `turn_state` | `{ phase: "idle" \| "capturing" \| "confirm_draft" \| "dispatching" \| "reading", ducking?: boolean }` | 实时展示双工态 |
| `draft_update` | `{ draftNonce, rawText, cleanedText, expiresAt }` | 展示待确认语音草稿，支持亮屏直接点「发送」或手改 |
| `reading_progress` | `{ assignmentId, resultId, segmentIndex, segmentTotal, segmentKind, sourceOffsetStart, sourceOffsetEnd, paused }` | 按 UTF-16 偏移自动滚动并高亮当前正在朗读的原文段落 |
| `approval_alert` | `{ assignmentId, toolId, summary }` | 亮屏时直接聚焦到对应待审批卡片 |
| `snapshot` | `{ callState, turnState, binding, activeDraft?, readingProgress?, pendingApproval? }` | 页面重载或亮屏恢复后一次性对齐全量 UI 状态 |

### 3.3 iOS（Swift）原生实现要点

- **核心组件**：`WKWebView` + `WKScriptMessageHandler` + `LiveKit` Swift SDK + `CallKit`（`CXProvider` / `CXCallController`）+ `AVAudioSession`。
- **能力声明**：`Info.plist` 声明 `NSMicrophoneUsageDescription`、`UIBackgroundModes` 包含 `audio`（按需评估 `voip`；首版由用户在可见界面主动发起通话，无需 PushKit 静默拉起）。
- **WKWebView 双重来源校验**：
  - `WKNavigationDelegate.decidePolicyFor` 校验主框架 `url.scheme == "https" && url.host == allowedHost`，非白名单 URL 一律拦截并交由 `SFSafariViewController` 打开；
  - `WKScriptMessageHandler.userContentController(_:didReceive:)` 强制校验 `message.frameInfo.isMainFrame && origin.protocol == "https" && origin.host == allowedHost`，不满足直接丢弃。
- **CallKit ↔ LiveKit 音频会话黄金握手顺序（避开竞态导致 AirPods 无声）**：
  1. App 启动初始化时**先关闭 LiveKit 自动配置**，把音频会话生命周期完全交由 CallKit 驱动：
     - `AudioManager.shared.audioSession.isAutomaticConfigurationEnabled = false`
     - `try await AudioManager.shared.setEngineAvailability(.none)`
  2. 用户点「开始通话」后，先经 `CXCallController` 发起 `CXStartCallAction` 建立系统通话锚点（防止 45–60 秒熄屏被系统挂起）；
  3. 仅在 `CXProviderDelegate.provider(_:didActivate:)` 回调触发后，设置 `AVAudioSession` 为 `.playAndRecord`、模式 `.voiceChat`、选项 `[.allowBluetooth, .allowBluetoothA2DP]`（强制 AirPods 走双向 HFP 并启用硬件 AEC），依次通知 `LKRTCAudioSession.sharedInstance().audioSessionDidActivate(session)` 与 `AudioManager.shared.setEngineAvailability(.default)`；
  4. 仅在 LiveKit 房间连通且上下行音轨就绪后上报通话接通；挂断触发 `provider(_:didDeactivate:)` 时逆序关闭引擎并释放会话。
- **通勤路由与中断恢复**：监听 `AVAudioSession.routeChangeNotification` 与 `interruptionNotification`；处理单只 AirPods 摘戴、蓝牙断开回落听筒/扬声器、运营商来电打断后暂停并在挂断后恢复音轨。
- **登录态持久化**：`WKWebView` 使用默认持久化 `WKWebsiteDataStore`，与现有远程入口共享 Cookie / 会话；App 提供「配置入口域名」极简原生设置页。

### 3.4 Android（Kotlin）原生实现要点

- **核心组件**：`WebView` + **`WebViewCompat.addWebMessageListener`** + `LiveKit` Android SDK（`io.livekit:livekit-android`）+ 前台服务（优先结合 `androidx.core:core-telecom`）。
- **安全 JS Bridge**：使用 `WebViewCompat.addWebMessageListener(webView, "WindroseNativeVoiceHost", setOf(allowedOrigin), listener)`，由 Chromium 在底层强制校验 Origin，并通过 `replyProxy.postMessage(...)` 双向通信，**彻底淘汰不安全的 `@JavascriptInterface`**；`WebViewClient.shouldOverrideUrlLoading` 将非白名单外链交由 Custom Tabs 打开。
- **权限与前台服务启动顺序（Target SDK 34+ 防 WIU 静默/崩溃）**：
  - `AndroidManifest.xml` 声明 `RECORD_AUDIO`、`POST_NOTIFICATIONS`、`BLUETOOTH_CONNECT`、`FOREGROUND_SERVICE`、`FOREGROUND_SERVICE_MICROPHONE`、`FOREGROUND_SERVICE_MEDIA_PLAYBACK`（接入 `core-telecom` 时追加 `FOREGROUND_SERVICE_PHONE_CALL`）。
  - 必须在可见 Activity 获取 `RECORD_AUDIO` 后、**在初始化 LiveKit 音频采集之前或同步**启动 `VoiceCallForegroundService`（持有 LiveKit `Room` 实例），避免 Android 14+ While-in-Use 后台麦克风限制引发 `SecurityException` 或静默空轨。
- **蓝牙路由与音频焦点（避免手动 SCO 冲突）**：
  - **禁止手动调用过时的 `AudioManager.startBluetoothSco()`**，否则易与系统通信框架冲突造成掉声；
  - 优先接入 Jetpack **`androidx.core:core-telecom`（`CallsManager` / `CallControlScope`）** 交由系统统一管理音频焦点、蓝牙 HFP/BLE Audio 耳机、车载与来电打断；不接 `core-telecom` 的设备回落至 LiveKit Android SDK 内置音频路由管理，并核对 Android 17 后台音频焦点规则。
- **通知栏与国产 ROM 保活**：前台服务常驻通知展示当前绑定工作机/项目名称，带一键「静音」与「挂断」按钮；提供电池优化白名单引导入口，实测小米/华为/OPPO/Pixel 熄屏 15 分钟表现。

### 3.5 熄屏恢复与弱网重连状态同步（Snapshot Reconciliation）

通勤过程中手机常经历「熄屏冻结 WebView → 地铁进隧道断网 15 秒 → 恢复 5G → 亮屏切回 App」，三端按以下契约保持零状态撕裂：

1. **原生层持有唯一通话真相**：WebView 熄屏挂起期间，原生 SDK 持续维护 `CallSnapshot`（含当前 `callState`、最新收到的 DataChannel `turnState` / `draftUpdate` / `readingProgress` / `approvalAlert`）与单调递增 `seq`。
2. **亮屏与页面刷新零丢状态**：PWA 在 `visibilitychange (visible)` 与初始化挂载时自动调用 `getSnapshot()`；若事件 `seq` 断层则全量覆盖渲染，高亮段落与待审批卡片立刻对齐。
3. **蜂窝弱网断线与 Token 续签**：
   - LiveKit 原生 SDK 负责 ICE Restart 自动重连（默认宽限 30 秒），期间推送 `call_state: "reconnecting"`；
   - Token 距过期剩余 120 秒时，由 WebView（亮屏）或原生层带已有 Cookie（熄屏）调用 `POST /api/voice/sessions/:id/refresh` 无缝续签；
   - 重连成功后，Mac 语音 Worker 主动通过 DataChannel 重发一次完整 `snapshot`；若超过宽限期彻底断开，原生层结束 CallKit/前台服务，后台 ACP 任务继续执行并回落既有交付通知。

---

## 4. 公网 ECS 媒体层：自托管 LiveKit 与 `windrose-gateway` 集成

对照当前 ECS 实际架构（`Nginx :443 → windrose-gateway (127.0.0.1:18081) → SSH 反向隧道 → Mac 127.0.0.1:4318`，见私库 `deploy/ecs/windrose-gateway.ts` 与 `nginx.windrose-gateway.conf.template`），语音层做到 **“零破坏现有公网入口与发布/回滚流程、最小端口暴露、完整复用网关鉴权”**。

### 4.1 两种 Nginx 共存模式（零侵入首装 vs 443 全端口复用）

鉴于 ECS 开放大规模 UDP 端口段存在运维不确定性，LiveKit 采用 **单端口 UDP 复用（`rtc.udp_port: 7882`）** 替代 50000–60000 端口段，并按实际网络环境提供两档 Nginx 共存部署模式：

| 端口 | 协议 | 模式 A（首装零侵入，推荐先上） | 模式 B（严格防火墙 443 全复用） |
| :--- | :--- | :--- | :--- |
| **443** | TCP | Nginx `http {}` 直接监听：`@WINDROSE_DOMAIN@` + `bind.@WINDROSE_DOMAIN@` + **`livekit.<域名>`（WSS 代理至 `127.0.0.1:7880`）** | Nginx `stream {}` 按 SNI 分流：`turn.<域名>` → `127.0.0.1:5349`，其余域名 → `127.0.0.1:8443`（原 `http {}` 站点改听 `8443` 并开 `proxy_protocol`） |
| **7882** | UDP | LiveKit 单端口 UDP 媒体复用（蜂窝直连最低延迟） | 同左（若 UDP 被运营商/公司网封禁，自动回退 TURN/TLS） |
| **3478** | UDP | LiveKit 内置 STUN / TURN-UDP | 同左 |
| **5349** | TCP | LiveKit 原生 TURN/TLS 直连公网（需安全组放行 TCP 5349） | 仅监听 `127.0.0.1:5349`，公网经 443 SNI 透传 |
| **7881** | TCP | ICE/TCP 兜底（可选） | 可选 |

#### 模式 A：零侵入 Nginx 配置（推荐首装，完全不动现有 `nginx.windrose-gateway.conf`）

仅需为 `livekit.<域名>` 与 `turn.<域名>` 准备 DNS 与 TLS 证书（沿用现有 `/etc/windrose/tls/<域名>.fullchain.pem` 与 `0600` `.key` 规范），并新增独立站点文件 `/etc/nginx/sites-enabled/windrose-livekit.conf`：

```nginx
# /etc/nginx/sites-enabled/windrose-livekit.conf（与现有主站 443 平行，零修改主站配置）
server {
    listen 443 ssl;
    server_name livekit.@WINDROSE_DOMAIN@;
    access_log off;
    ssl_certificate /etc/windrose/tls/livekit.@WINDROSE_DOMAIN@.fullchain.pem;
    ssl_certificate_key /etc/windrose/tls/livekit.@WINDROSE_DOMAIN@.key;
    ssl_protocols TLSv1.2 TLSv1.3;
    if ($host != livekit.@WINDROSE_DOMAIN@) { return 421; }

    location / {
        proxy_pass http://127.0.0.1:7880;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Proto https;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_read_timeout 86400s;
        proxy_send_timeout 86400s;
        proxy_buffering off;
    }
}
```

对应 `livekit.yaml`（由独立 `windrose-livekit.service` 托管，`EnvironmentFile=/etc/windrose/livekit.env` 权限 `0600`）：

```yaml
port: 7880               # 仅监听回环，经 Nginx 暴露 WSS
bind_addresses:
  - 127.0.0.1

rtc:
  udp_port: 7882         # 单端口 UDP 复用
  tcp_port: 7881
  use_external_ip: true

turn:
  enabled: true
  domain: turn.windrose.example.com
  udp_port: 3478
  tls_port: 5349
  # 模式 A 由 LiveKit 直接终结 5349 TLS；切模式 B（Nginx 443 stream 透传）时同样保持 false 透传原始 TLS
  external_tls: false
  cert_file: /etc/windrose/tls/turn.windrose.example.com.fullchain.pem
  key_file: /etc/windrose/tls/turn.windrose.example.com.key
```

#### 模式 B：443 SNI 复用升级要点（仅当目标网络同时封禁 UDP 与 TCP 5349 时启用）

在 `/etc/nginx/nginx.conf` 顶层增加 `stream {}` 块按 SNI 转发，**必须开启 `proxy_protocol`**，否则主站与绑定站的 `$remote_addr` 会退化为 `127.0.0.1`，破坏现有 `nginx.windrose-gateway.conf` 的 `limit_req_zone` 与 `X-Forwarded-For`：

```nginx
stream {
    map $ssl_preread_server_name $sni_upstream {
        turn.@WINDROSE_DOMAIN@  127.0.0.1:5349;   # 原始 TLS 透传给 LiveKit TURN/TLS
        default                 127.0.0.1:8443;   # 主站、bind、livekit 统归 http 块
    }
    server {
        listen 443 reuseport;
        ssl_preread on;
        proxy_pass $sni_upstream;
        # 注意：若仅对 8443 开 proxy_protocol，可拆分两个 upstream/server 或仅在 8443 路径启用
    }
}
```

> 启用模式 B 时，所有 `http {}` 虚拟主机统一改为 `listen 127.0.0.1:8443 ssl proxy_protocol;` 并配置 `set_real_ip_from 127.0.0.1; real_ip_header proxy_protocol;`；且需确保 Nginx 已编译 `ngx_stream_core_module` 与 `ngx_stream_ssl_preread_module`（Debian 12 官方 `nginx` 包默认内置）。

### 4.2 ECS 安全组与连通性 3 分钟探测步骤

部署 LiveKit 之前，先按顺序验证 ECS 安全组与蜂窝网实际放行情况：

1. **检查 ECS 安全组与本机防火墙**：
   - 阿里云控制台 ECS 安全组入方向尝试放行：`UDP 7882`、`UDP 3478`、`TCP 5349`（模式 A 必需）、`TCP 7881`（可选）；
   - 在 ECS 检查本机规则（`sudo nft list ruleset` 或 `sudo ufw status`）确认未拦截上述端口。
2. **单向探测 UDP 7882 并核对双向媒体**
   - 在 LiveKit 尚未占用该端口时，在 ECS 临时监听 `nc -u -l -p 7882`；
   - 将 Mac 连至**手机 4G/5G 热点**（模拟真实通勤蜂窝网），执行 `echo "windrose-udp-ok" | nc -u -w 3 <ECS公网IP> 7882`；
   - ECS 收到报文仅证明此次客户端到服务器的单向可达性。结束临时监听后启动 LiveKit，发起测试通话，核对实际选中的 UDP 端口为 7882，双方收发音频字节数持续增长且能相互听清。单向探测失败时分别核查监听、路由和防火墙，并单独验证 TURN/TLS。
3. **验证 TURN/TLS 兜底与带宽余量**：
   - 启动 `livekit-server` 后，在手机蜂窝网下限制为中继候选并在测试客户端禁用 UDP，建立一次测试通话，确认经 `turn.<域名>:5349`（或模式 B 的 `:443`）可正常双向传声；
   - 实测 1 路 Opus 双向通话峰值流量（约 30–64 kbps），核对 ECS 公网带宽余量。

### 4.3 `windrose-gateway` 路由透传与鉴权契约

核对现有 `windrose-gateway.ts` 源码后，确认以下 **4 条必须严格遵守的网关边界**：

1. **只使用 `GET` 与 `POST`（网关拦截其他方法）**：
   - `windrose-gateway.ts` 对 `/w/:instanceId/*` 仅允许 `GET`、`HEAD`、`POST`（其余方法返回 `405`），且设备路由校验要求路径以 `/api/` 开头、每段匹配 `/^:?[a-zA-Z0-9_-]+$/`。
   - 因此语音接口全部采用 `GET` / `POST` 规范路径：

| 接口（工作机侧路径） | 经公网网关实际路径 | 职责与耗时约束 |
| :--- | :--- | :--- |
| `GET /api/voice/status` | `GET /w/:instanceId/api/voice/status` | 返回语音功能是否开启、本地模型后端探活状态、当前活跃会话摘要与机主声纹是否已录入 |
| `POST /api/voice/sessions` | `POST /w/:instanceId/api/voice/sessions` | 校验目标绑定后创建 `wr-voice-<uuid>` 房间、签发手机端短时效 Token（TTL 10 分钟，仅含本房间 `canPublish`/`canSubscribe`/`canPublishData`）并**异步触发**本机 `src/voice/` Worker 入房。**必须在 < 2 秒内返回**（受网关 `responseHeadersTimeoutMs = 10_000` 约束，严禁阻塞等待模型冷加载） |
| `POST /api/voice/sessions/:id/refresh` | `POST /w/:instanceId/api/voice/sessions/:id/refresh` | 长通话距过期 120 秒时续签新 Token；若会话已结束、已登出或工作机重启丢失会话，返回 `410` |
| `POST /api/voice/sessions/:id/end` | `POST /w/:instanceId/api/voice/sessions/:id/end` | 终止语音会话、指令 Worker 离房清草稿，拒绝后续来自该会话的派发 |
| `POST /api/voice/voiceprint/enroll` | **仅本机回环（不加入远端设备白名单）** | 录入/校准机主双模板声纹向量；或仅限已登录公网 Cookie 会话显式开启校准模式时使用 |

2. **工作机代理的 Cookie 会话与原生续签**
   - 浏览器/WebView 登录后的 Cookie 会话（`!usingDevice`）已默认允许访问 `/w/:instanceId/api/voice/*`，无需改动 `windrose-gateway.ts` 主转发逻辑；
   - **关键约束**：`windrose-gateway.ts` 对 `/w/:instanceId/` 下的 `POST` 请求强制校验 **`Origin: https://<公网域名>`** 与 **`X-Windrose-Instance: <instanceId>`**（缺一即返 `403`）。当手机**熄屏后 WebView 被系统冻结**、由 Swift（`URLSession`）或 Kotlin（`OkHttp`）原生层代发 `POST .../refresh` 或 `.../end` 时，必须从 WebView Cookie Store 读取 `__Host-windrose`，仅向已登录的同源 HTTPS 工作机代理发送该 Cookie，并显式附带上述两个请求头。
3. **本机工作机代理 / 设备令牌路由白名单同步**：
   - 在 [remote-workstations.ts](../src/server/remote-workstations.ts) 的 `workspaceRoutes` 中登记：
     - `GET`：`"/api/voice/status"`
     - `POST`：`"/api/voice/sessions"`、`"/api/voice/sessions/:id/refresh"`、`"/api/voice/sessions/:id/end"`
   - 在私有运维仓库将 `workstationCommit` 固定到包含这 4 条路由的已验证公开提交，再执行 `pnpm ecs gateway install`。构建使用该提交的[路由导出脚本](../scripts/export-device-workstation-routes.ts) 生成 `device-routes.json`。发布后用 `pnpm ecs gateway status` 核对版本，并验证设备令牌访问范围。
4. **登出联动与凭据隔离**：
   - 用户在 WebView 触发 `POST /logout` 时，PWA 同步调用 `window.WindroseNativeVoice.stopCall("logout")` 并在登出前调用 `POST .../end`，防止旧 LiveKit 房间在登出后残留；
   - LiveKit API Secret 仅存于 ECS 的 `/etc/windrose/livekit.env`（`0600`）与工作机受保护环境变量中，绝不返回前端、不写入 SQLite，且环境变量名登记进 [工具凭据隔离](../src/tools/tool-environment.ts)，禁止 ACP 子进程读取。

---

## 5. Mac 工作机本地语音引擎（`src/voice/` 工程规格）

### 5.1 仓库集成与目录结构

遵循 Windrose 现有 **Node 26 原生 TypeScript（`node src/server/main.ts` / `node --test`）** 以及 `src/memory/` + `src/server/routes/memory.ts` 的模块化风格，所有语音编排与状态逻辑均收口在本仓库内，**不新增独立 Python 业务项目**：

- **宿主集成点（最小侵入）**：
  - `src/server/service-config.ts`：新增可选 `voice?: Partial<VoiceConfig>`（默认 `enabled: false`；未启用时**零加载原生音频 Addon**，不影响现有工作机启动与回归测试）。
  - `src/server/routes/voice.ts`：注册语音会话与本机声纹管理接口（`POST /api/voice/sessions`、`POST /api/voice/sessions/:id/refresh`、`POST /api/voice/sessions/:id/end`、`GET /api/voice/status`，以及仅限本机回环的 `POST /api/voice/voiceprint/enroll`）。
  - `src/server/main.ts`：当 `config.voice?.enabled` 为真时挂载 `createVoiceService(...)`，接入任务交付/失败/审批回调，并在服务优雅关闭时先挂断通话、终止语音子进程再关闭 SQLite。
  - `src/tools/tool-environment.ts`：将配置的 `voice.livekit.apiKeyEnv`、`voice.livekit.apiSecretEnv` 等环境变量名纳入 ACP 子进程环境变量剥离清单。

- **`src/voice/` 目录规划**：

```text
src/voice/
├── config.ts                  # VoiceConfig 白名单校验、默认值与环境变量名解析
├── types.ts                   # 会话绑定、状态机、分段、DataChannel 与 IPC 协议类型
├── service.ts                 # 主进程 Facade：会话表、Token 签发、子进程守护与事件桥接
├── worker-supervisor.ts       # child_process.fork 生命周期、心跳保活与退避重启
├── worker-entry.ts            # 独立语音子进程入口（动态加载原生 Addon，崩溃隔离）
├── livekit-room.ts            # @livekit/rtc-node / @livekit/agents 入房、PCM 收发与 DataChannel
├── audio/
│   ├── resampler.ts           # 48kHz (WebRTC) <-> 16kHz (VAD/ASR) / 24kHz (TTS) 重采样与帧切分
│   ├── denoiser.ts            # DeepFilterNet 3 (onnxruntime-node) 可选降噪
│   ├── vad-voiceprint.ts      # Silero VAD + WeSpeaker 双模板机主声纹门控 (sherpa-onnx-node)
│   ├── turn-detector.ts       # Smart Turn v3 (onnxruntime-node) / LiveKit EOU + 长口述模式
│   └── earcons.ts             # 内置 48kHz PCM 轻提示音资产与下行混音器
├── providers/
│   ├── types.ts               # SttProvider / TtsProvider / IntentRouterProvider 统一接口
│   ├── mlx-audio-stt.ts       # 默认 STT：对接本机 mlx-audio /v1/audio/transcriptions (Qwen3-ASR)
│   ├── mlx-audio-tts.ts       # 默认 TTS：对接本机 mlx-audio /v1/audio/speech 流式 (Qwen3-TTS)
│   ├── sherpa-stt.ts          # 零外部进程备选：sherpa-onnx-node SenseVoice
│   ├── sherpa-tts.ts          # 零外部进程备选：sherpa-onnx-node Kokoro-82M
│   ├── lmstudio-router.ts     # 默认清洗路由：对接本机 LM Studio (Qwen3 8B/14B)
│   └── rule-router.ts         # 零 LLM 确定性口令路由器（超时自动降级 / 16GB 兼容）
├── dialogue/
│   ├── state-machine.ts       # 纯函数五态双工状态机（零原生依赖，毫秒级单测）
│   ├── segmenter.ts           # 原文分段朗读切分器（Verbatim-First，代码块占位与偏移映射）
│   ├── playback-queue.ts      # 可打断流式播放队列（1 句预合成滑窗 + 断点续播）
│   └── project-glossary.ts    # 从项目目录、近期派发与 voice-glossary.txt 生成上下文热词
└── *.test.ts                  # node --test 覆盖状态机、分段器、打断队列、IPC 与降级路径
```

> **分层隔离原则**：`config.ts`、`types.ts`、`dialogue/*` 与 `providers/rule-router.ts` 保持**纯 TypeScript、零原生二进制依赖**；`@livekit/rtc-node`、`sherpa-onnx-node`、`onnxruntime-node` 仅在 `worker-entry.ts` 启动时通过动态 `import()` 按需加载。

### 5.2 配置结构与本机模型资产复用

沿用 `src/server/service-config.ts` 的白名单字段校验风格，在 `windrose.local.json` 中新增可选 `voice` 配置块（密钥仅填环境变量名，不落配置文件）：

```jsonc
{
  "voice": {
    "enabled": true,
    "livekit": {
      "url": "wss://livekit.windrose.example.com",
      "apiKeyEnv": "WINDROSE_LIVEKIT_API_KEY",
      "apiSecretEnv": "WINDROSE_LIVEKIT_API_SECRET",
      "tokenTtlSeconds": 600
    },
    "audio": {
      "denoiser": "deepfilternet3",          // "deepfilternet3" | "none"
      "voiceprint": {
        "enabled": true,
        "model": "3dspeaker_speech_campplus_sv_zh_en_16k-common_advanced.onnx",
        "profilePath": "~/.windrose/voice/owner-voiceprint.json",
        "similarityThreshold": 0.45,         // 经蓝牙 HFP 信道校准的初始值（可用校准向导微调）
        "bargeInThreshold": 0.52             // 播报中打断门槛略高，防回声残留与旁人误掐断
      },
      "turnDetection": "smart-turn-v3",      // "smart-turn-v3" | "livekit-eou" | "vad-only"
      "silenceTimeoutMs": 700
    },
    "stt": {
      "provider": "mlx-audio",               // "mlx-audio" | "sherpa-onnx"
      "baseUrl": "http://127.0.0.1:8000/v1",
      "model": "Qwen3-ASR"
    },
    "tts": {
      "provider": "mlx-audio",               // "mlx-audio" | "sherpa-onnx"
      "baseUrl": "http://127.0.0.1:8000/v1",
      "model": "Qwen3-TTS",
      "voice": "default",
      "speed": 1.05,
      "prefetchSegments": 1                  // 预合成下一句，消除段间停顿
    },
    "router": {
      "provider": "lmstudio",                // "lmstudio" | "rule-only"
      "baseUrl": "http://127.0.0.1:1234/v1",
      "model": "qwen3-8b-instruct",
      "timeoutMs": 1500                      // 超时或断连自动降级 rule-only
    }
  }
}
```

**本机已有模型资产复用策略**：

- **推荐默认（M4 Max 满血档）**：本机用现成工具命令拉起 **`mlx-audio` 推理服务**（如 `uvx --from "mlx-audio[server]" mlx_audio.server --port 8000`），直接指向本机已通过 LM Studio / Hugging Face 下载好的 **`Qwen3-ASR` 与 `Qwen3-TTS` MLX 权重目录**（零重复下载、不写任何 Python 业务代码），Windrose Node.js 通过标准 OpenAI 兼容 `/v1/audio/...` 流式 HTTP 接口调用；意图路由与口癖清洗 LLM 直接复用本机 **LM Studio**（`http://127.0.0.1:1234/v1`）。
- **纯 Node 零外部进程档（16 GB Mac / 极简部署）**：将 `stt.provider` 与 `tts.provider` 切为 `sherpa-onnx`、`router.provider` 切为 `rule-only`，所有识别与合成全部在 `sherpa-onnx-node` 内完成，彻底 0 外部推理进程。
- **未来无 Python Qwen3 后端**：如需彻底去 Python 运行时，只需把 `127.0.0.1:8000` 替换为 `mlx-audio-swift` 或 Rust Candle（`qwen3-asr` / `qwen3-tts-rs`）本地服务，Windrose Node.js 侧代码零改动。

### 5.3 主进程 ↔ 语音子进程 IPC 架构（为什么选 `child_process.fork` 而非 `worker_threads`）

Windrose 历史搜索使用了 `node:worker_threads`（见 `src/server/task-history-worker.ts`），但语音引擎建议采用 **`child_process.fork(new URL("./worker-entry.ts", import.meta.url))`** 独立 Node 子进程：

1. **原生 Addon 崩溃隔离**：`@livekit/rtc-node`（Rust FFI）、`sherpa-onnx-node`、`onnxruntime-node` 均持有底层原生线程池与堆外内存。若放在 `worker_threads`，任意原生段错误或 abort 会直接拉垮 Windrose 主进程、中断在途的 Codex/ACP 派发；放在 `child_process.fork` 子进程中，即使音频运行时崩溃，**主进程、SQLite 队列和后台 ACP 任务 100% 不受影响**，守护器可在 1–2 秒内重启并自动重入活跃房间。
2. **零权限边界扩散**：子进程**不直接打开 SQLite 写连接，不持有 ACP 工具凭据**，只通过主进程受控 IPC 发起派发/停机/查询，所有写操作继续走主进程唯一事务与权限校验。
3. **心跳与优雅降级**：主进程每 5 秒检查子进程心跳；子进程异常退出按 `1s → 2s → 5s` 指数退避重启，若连续失败超过阈值则将 `/api/voice/status` 置为降级状态并通知移动端。

#### 主进程 ↔ 子进程强类型 IPC 协议（仅传控制面事件，不跨进程传原始 PCM）

| 方向 | 消息类型 | 载荷核心字段与职责 |
| :--- | :--- | :--- |
| **Main → Worker** | `session.join` | `{ voiceSessionId, roomName, livekitUrl, workerToken, binding, glossary }`，指令子进程入房 |
| **Main → Worker** | `session.updateBinding` | `{ voiceSessionId, binding, glossary }`，亮屏切换项目/会话后即时更新热词与派发目标 |
| **Main → Worker** | `session.command` | `{ voiceSessionId, command, payload? }`，转发来自 WebView 按钮的操作 |
| **Main → Worker** | `session.leave` | `{ voiceSessionId, reason }`，立刻停轨离房并清空草稿与朗读队列 |
| **Main → Worker** | `windrose.assignmentUpdate` | `{ voiceSessionId, taskId, assignmentId, status, resultId?, resultText?, error?, approval? }`，主进程把后台交付/失败/审批事件实时推入语音会话 |
| **Main → Worker** | `windrose.dispatchReply` | `{ requestId, ok, taskId?, assignmentId?, error? }`，回传派发受理回执 |
| **Worker → Main** | `worker.ready` / `worker.heartbeat` | 上报就绪态、本机 `mlx-audio` / LM Studio 探活结果与 RSS 内存 |
| **Worker → Main** | `session.stateChanged` | `{ voiceSessionId, callState, phase, readingProgress? }`，同步给 `/api/voice/status` 与日志 |
| **Worker → Main** | `windrose.dispatchRequest` | `{ voiceSessionId, requestId, idempotencyKey, draftNonce, binding, instruction }`，由主进程复核会话未撤销、目标合法后再执行既有入队事务 |
| **Worker → Main** | `windrose.stopRequest` | `{ voiceSessionId, requestId, assignmentId }`，走既有 `stop` 路径 |
| **Worker → Main** | `windrose.queryStatus` | `{ voiceSessionId, requestId, taskId }`，查询当前绑定任务或队列进度 |

### 5.4 核心 TypeScript Provider 接口契约

所有模型调用统一通过 `src/voice/providers/types.ts` 抽象，强约束 **`AbortSignal` 可中止性** 与 **超时自动降级**：

```ts
export type PcmAudioChunk = {
  samples: Int16Array;      // 单声道 16-bit PCM
  sampleRate: number;       // 如 24000 或 48000，由 resampler 统一转 48kHz
};

export interface SttProvider {
  readonly name: string;
  transcribe(input: {
    pcm16k: Int16Array;
    languageHint?: string;  // 默认 "zh"
    promptHints?: string[]; // 当前项目文件名、高频符号与个人词典
    signal: AbortSignal;
  }): Promise<{ text: string; language?: string; durationMs: number }>;
  healthCheck(): Promise<{ ok: boolean; detail?: string }>;
}

export interface TtsProvider {
  readonly name: string;
  synthesizeStream(input: {
    text: string;
    voice?: string;
    speed?: number;
    signal: AbortSignal;    // 机主打断时立即中止 HTTP 流或 ONNX 推理
  }): AsyncIterable<PcmAudioChunk>;
  healthCheck(): Promise<{ ok: boolean; detail?: string }>;
}

export type VoiceControlCommand =
  | "confirm_draft" | "cancel_draft"
  | "pause_reading" | "resume_reading" | "next_segment" | "repeat_segment" | "read_code"
  | "check_status" | "stop_task"
  | "enter_long_dictation" | "finish_long_dictation"
  | "speed_up" | "speed_down";

export type VoiceAction =
  | { kind: "control"; command: VoiceControlCommand; confidence: number }
  | { kind: "draft"; text: string; mode: "replace" | "append" }
  | { kind: "ignore"; reason: "noise" | "backchannel" };

export interface IntentRouterProvider {
  readonly name: string;
  route(input: {
    phase: VoicePhase;
    rawText: string;
    hasActiveDraft: boolean;
    isReading: boolean;
    readingHasCodeAtCursor: boolean;
    glossary: string[];
    signal: AbortSignal;
  }): Promise<VoiceAction>;
}
```

> **超时降级铁律**：`lmstudio-router.ts` 在请求超过 `router.timeoutMs`（默认 `1500 ms`）或本地服务不可达时，自动将同一输入交由 `rule-router.ts` 处理，并把降级标记写入诊断状态，绝不阻塞通话。

### 5.5 六级本地实时处理流水线

```mermaid
flowchart LR
  In["上行 48kHz Opus -> 16kHz PCM<br/>(src/voice/worker-entry.ts)"] --> S1["1. DeepFilterNet 3<br/>(onnxruntime-node)<br/>地铁/风噪/车流抑制"]
  S1 --> S2["2. Silero VAD +<br/>机主双模板声纹门控<br/>(sherpa-onnx-node WeSpeaker)"]
  S2 --> S3["3. Smart Turn v3 / LiveKit EOU<br/>(onnxruntime-node / TS 插件)<br/>原生语义断句 + 长口述"]
  S3 --> S4["4. SttProvider<br/>默认: 本机 mlx-audio (Qwen3-ASR)<br/>备选: sherpa-onnx-node (SenseVoice)"]
  S4 --> S5["5. IntentRouterProvider<br/>默认: 本机 LM Studio (Qwen3 8B/14B)<br/>超时降级: rule-router.ts"]
  S5 <-->|"Node IPC<br/>非阻塞异步派发"| WS["Windrose 主进程 (Fastify)"]
  WS -->|"item.result.text"| Seg["Verbatim-First Segmenter<br/>+ PlaybackQueue (1句预合成)"]
  Seg --> S6["6. TtsProvider + Earcons 混音<br/>默认: 本机 mlx-audio (Qwen3-TTS)<br/>备选: sherpa-onnx-node (Kokoro)"]
  S6 --> Out["下行 48kHz Opus 音轨<br/>(回传手机耳机)"]
```

- **第 1–2 级（降噪 + 机主双模板声纹门控）**：
  - `denoiser.ts` 运行 `DeepFilterNet 3` 滤除非平稳环境噪（可通过配置一键关闭，以实测比对是否影响 `Qwen3-ASR` 高频辅音识别）。
  - `vad-voiceprint.ts` 通过 `sherpa-onnx-node` 运行 Silero VAD 与 `WeSpeaker` / `3D-Speaker（CAM++）`，预存两段 5 秒机主模板（**① 安静环境原声** 与 **② AirPods 16 kHz HFP 态**），每次人声触发在 **< 10 ms** 内计算双模板最大余弦相似度，拦截地铁报站与旁人闲聊。
- **第 3 级（语义轮次检测 + 长口述模式）**：
  - `turn-detector.ts` 在静音停顿窗口运行 `Smart Turn v3` 或 LiveKit Turn Detector，区分“思考停顿”与“表达结束”；说“长口述”进入显式收口模式，直到说“说完了”再送往路由层。
- **第 4–5 级（中英混说 STT + 上下文热词 + 清洗路由）**：
  - `project-glossary.ts` 在绑定项目或切换会话时，采集项目常用文件名、最近 5 轮高频技术词与 `~/.windrose/voice-glossary.txt`，注入 `SttProvider.promptHints` 与 `IntentRouterProvider.glossary`。
  - `lmstudio-router.ts` 仅做意图分流、口癖清理、口语自我纠错（如 *“改成 10 秒，不对改 30 秒” → `30 秒`*）与术语拼写对齐，**严禁扩写需求或杜撰参数**。

### 5.6 原文分段朗读协议、双阶段打断与 Earcons 混音

#### 1. 确定性原文分段器（`dialogue/segmenter.ts`）

读取正式交付文本 `item.result.text`（不读中间预览），不改变正文语义，按结构切分为可寻址的 `ReadSegment[]`：

```ts
export type ReadSegment = {
  index: number;
  kind: "prose" | "heading" | "list_item" | "code_block" | "table";
  sourceOffsetStart: number;   // UTF-16 偏移，供 WebView 精确高亮原文
  sourceOffsetEnd: number;
  speakText: string;           // 保持原文的朗读文本（未做黑盒摘要）
  skippedByDefault: boolean;   // code_block / table 默认跳过
  skipAnnouncement?: string;   // 例："略过一段 24 行 TypeScript 代码，说读代码可展开"
  rawText: string;             // 完整原文，口令"读代码"时逐块展开朗读
};
```

- **切分与读法规则**：
  - 标题、列表项、自然段独立成段；超过 120 字的长段按中英文句末标点再切子句，兼顾首句低延迟与断点细粒度；
  - **行内代码**（`` `dispatch-runtime.ts` ``）保留在正文里原样朗读（仅去除反引号）；
  - **独立代码块（` ```lang ... ``` `）与大表格**：默认播报一句结构化元信息并跳过，记录 `lastCodeSegmentIndex`，用户随时说“读代码”可展开朗读；
  - **超长 URL / 哈希 / 深层路径**：`speakText` 缩短为域名或末级文件名（如 `commute-voice-plan.md`），`sourceOffsetStart/End` 仍精确指回原文。

#### 2. 流式播放队列与「双阶段打断」（`dialogue/playback-queue.ts`）

- **1 句预合成滑窗（`prefetchSegments = 1`）**：播放 `segments[i]` 时后台使用独立 `AbortController` 预合成 `segments[i + 1]`，消除段间停顿，又避免整篇长文预合成浪费算力。
- **双阶段打断（兼顾 <200 ms 体感与通勤防旁人误掐断）**：
  1. **阶段一 · 软压低音量（Ducking，~150 ms）**：朗读中 Silero VAD 检测到开口信号后，立即将下行 TTS 增益压低至 **15%**（不立即销毁队列），等待收集前 ~320 ms 音频做 `bargeInThreshold` 机主声纹校验；
  2. **阶段二 · 确认后硬停播 / 误触发即时恢复**：
     - 若声纹确认为**机主**：立刻 `abort()` 当前与预合成请求、调用 LiveKit `AudioSource.clearQueue()` 清空待发 PCM 缓冲，冻结断点 `{ resultId, segmentIndex: i }` 并经 DataChannel 推送 `reading_progress (paused: true)`；
     - 若判定为**旁人说话、咳嗽或报站**：100 ms 内平滑恢复 100% 音量继续无缝朗读，通勤不中断！
- **断点控制语义**：“继续读”从被打断的 `segmentIndex` 句首重播（防漏听半句）；“下一段”跳至 `segmentIndex + 1`；“重读这段”回到当前自然段首句。

#### 3. 统一提示音混音（`audio/earcons.ts`）

内置 4 段短音频（120–250 ms，48 kHz 16-bit PCM）：`listening_chime`、`dispatched_ack`、`result_ready`、`approval_alert`，直接写入下行 LiveKit `AudioSource`。移动端绝不另起本地播放器，根除抢占 `AVAudioSession` / Android 音频焦点的问题。

### 5.7 资源预算与 `node --test` 单测策略

| 档位 | 核心组件组合 | 估算常驻内存 | 预期端到端体感 |
| :--- | :--- | :--- | :--- |
| **M4 Max 满血档（本机目标）** | Node Worker（`DeepFilterNet 3` + `WeSpeaker` + `Smart Turn`）+ 本机 `mlx-audio`（**Qwen3-ASR / Qwen3-TTS**）+ 本机 LM Studio（**Qwen3 8B/14B 4-bit**） | **~8–14 GB**（占 128 GB 不足 12%） | Ducking ~150 ms / 硬停播 < 200 ms；中英混说与原文朗读自然度拉满，且不影响本地 IDE/多路 ACP |
| **16 GB 纯 Node 兼容档** | Node Worker 单进程组（`DeepFilterNet 3` + `WeSpeaker` + `Smart Turn` + **`sherpa-onnx-node` SenseVoice & Kokoro-82M** + `rule-router.ts`） | **~1.5–2.0 GB** | 零外部推理进程，极低内存占用，首音响应极快 |

**自动化测试分层（接入现有 `pnpm test`）**：

- **纯逻辑单测（CI 必跑，零原生依赖）**：
  - `dialogue/segmenter.test.ts`：覆盖中文长段、中英混排、行内代码、多行 fenced code block、表格、超长 URL 缩写及 UTF-16 偏移精确性；
  - `dialogue/state-machine.test.ts`：覆盖 5 态流转、`draftNonce` 过期与重连失效、重复确认幂等、打断播报不触发停止 ACP、审批告警中断优先级；
  - `dialogue/playback-queue.test.ts`：用 Mock `TtsProvider` 验证 1 句预合成、Ducking 误触发恢复、机主硬停播 `AbortSignal` 传递与 `segmentIndex` 断点续播；
  - `worker-supervisor.test.ts` & `routes/voice.test.ts`：验证 IPC 编解码、子进程异常退出自动重启不中断主服务、非授权/已挂断会话拒绝派发、环境变量隔离。
- **本机硬件集成测试（手动 `smoke:voice`）**：在 M4 Max 真机验证本机 `mlx-audio` + LM Studio + `sherpa-onnx-node` 声纹门控真实延迟与准确率。

### 5.8 机主双模板声纹录制、HFP 校准与存储规格

自托管环境不含商业 Krisp BVC，个人工作机采用 **阿里达摩院 3D-Speaker CAM++ 中英双语模型**（`3dspeaker_speech_campplus_sv_zh_en_16k-common_advanced.onnx`，16 kHz 单声道输入、192 维归一化向量，天然兼容中英混说）实现 `< 10 ms` 本地机主声纹门控。

#### 1. 为什么必须采用「多模板 MAX 匹配」而非单均值向量？

- 蓝牙 **HFP（Hands-Free Profile）** 为维持双向通话会降级到 8 kHz CVSD 或 16 kHz mSBC 有损压缩，频谱特征与手机直录/Mac 麦克风差异显著；直接把 HFP 音频拿去比对安静直录模板，余弦相似度往往从 `0.65+` 掉到 `0.35–0.55`。
- 两类信道在 192 维嵌入空间中呈**双峰分布**，若简单求平均向量会同时拉低两种场景的命中率。因此采用 **多模板独立存储 + 推理时取 Max Cosine Similarity（`score = max_i(dot(probe, template_i))`）**。

#### 2. 首次录制与 30 秒阈值校准流程

仅允许在**本机回环入口**（或已认证手机通话内触发的“校准模式”）调用 `POST /api/voice/voiceprint/enroll`（音频帧仅在内存提取 192 维向量，**原始录音不落盘**）：

1. **安静直录组（3 条 × 3–5 秒）**：机主用手机麦或 Mac 麦朗读 3 句含中英混说的日常指令（如*“检查一下 remote-workstations.ts 里的超时逻辑”*）；
2. **蓝牙 HFP 组（3 条 × 3–5 秒）**：机主佩戴主力通勤耳机（如 AirPods）进入 HFP 通道朗读 3 句同样长度指令；
3. **可选快速校准（EER 自动定阈）**：额外用 AirPods 读 2 句测试语（正样本）+ 播放 2 段随机播客/新闻人声（负样本），服务端自动计算正负样本分布间隔并给出推荐 `similarityThreshold`（HFP 实测经验区间 `0.42–0.50`）与 `bargeInThreshold`（`similarityThreshold + 0.06`）。

#### 3. 声纹档案存储格式（`~/.windrose/voice/owner-voiceprint.json`，权限 `0600`）

```json
{
  "version": 1,
  "modelId": "3dspeaker_campplus_zh_en_16k",
  "dimension": 192,
  "updatedAt": "2026-12-12T15:30:00.000Z",
  "thresholds": {
    "idle": 0.45,
    "bargeIn": 0.52
  },
  "templates": [
    { "id": "clean-1", "channel": "wideband", "l2Normalized": [/* 192 floats */] },
    { "id": "hfp-1",   "channel": "bluetooth_hfp", "l2Normalized": [/* 192 floats */] }
  ]
}
```

- 档案文件纳入现有 `remote-private-files.ts` 同级别私有文件权限检查（`0600`，不进入 Git 记忆同步仓，也不暴露给 ACP 子进程）。
- 推理前必须先经 Silero VAD 切掉静音段（只对有效语音帧提取向量，最低有效时长 `320 ms`），避免蓝牙丢包噪声拉低分值。

---

## 6. 通勤全双工状态机、声控口令与清洗 Prompt 规格

### 6.1 五态双工交互状态机

```mermaid
stateDiagram-v2
  [*] --> IDLE: 进房间绑定工作机 / 项目 / 会话
  IDLE --> CAPTURING: 机主开口 (通过声纹门控)
  CAPTURING --> CONFIRM_DRAFT: Smart Turn 判停 (识别为任务指令)
  CAPTURING --> IDLE: 识别为声控命令 (查进度 / 切模式 / 取消)
  CONFIRM_DRAFT --> DISPATCHING: 有效期内口头确认 ("发送" / "确认")
  CONFIRM_DRAFT --> CAPTURING: 口头修正 ("补充..." / "改成...")
  CONFIRM_DRAFT --> IDLE: 口头取消 / 超时失效
  DISPATCHING --> IDLE: 幂等入队成功 (提示音 + "已派给 Codex")
  IDLE --> READING: 后台交付完成 (提示音 + 自动/口令开始原文朗读)
  READING --> IDLE: 朗读完毕 / 机主开口打断 (保存 segmentIndex 断点)
```

### 6.2 防误操作与安全铁律

1. **草稿版本锁定（防误派发）**：
   - `CONFIRM_DRAFT` 生成一次性 `draftNonce` 与 `Idempotency-Key`，简短复述目标与正文（*“给 windrose 的 Codex 发：检查远程隧道断线重连日志，确认发送吗？”*）。
   - 仅当 15 秒有效期内收到机主确认口令（或 WebView 按钮确认）才调用 `POST /api/tasks` 或 `POST /api/tasks/{id}/assignments`；断线重连前的旧草稿、闲聊中的“好的”一律不触发提交。
2. **后台异步执行解耦（双脑模式）**：
   - 派发入队后 Voice Worker 立即播报受理并返回 `IDLE`，绝不阻塞通话等待 ACP 工具完成；后台通过任务 SSE（`GET /api/tasks/{id}/events`）或回环轮询监听状态变化。
   - 用户在等待期间可随时问“刚才那个任务进度怎么样？”或切去另一个会话派发并行任务。
3. **打断播报 ≠ 停止后台任务**：
   - 开口打断只清空当前 TTS 队列；要停止运行中的 ACP 派发，必须说出显式口令“停止当前任务”并经过一次复述确认，走既有 `POST /api/assignments/{id}/stop`。
4. **工具审批不降级安全边界**：
   - 后台 ACP 触发工具审批时，Voice Worker 立即播报专属提示音并口头播报摘要（*“Codex 请求执行一条审批操作，请亮屏核对”*），同步推送 `approval_alert` 让 WebView 聚焦到审批卡片。**熄屏纯语音默认不允许静默放行高危工具审批**，完整保留[会话内工具审批](in-session-tool-approval.md)的安全模型。
5. **音频与中间态隐私约束**：
   - 原始上行音频帧仅在 Mac 内存中流式处理，**默认不落盘、不写入 SQLite 任务主库、不写入常规应用日志**（仅在显式开启调试采样时写入受 0700 保护的临时目录并自动清理）。
   - 手机挂断或进地铁断网超过宽限期时，后台 ACP 任务继续执行，交付结果按既有 PWA 通知渠道补达。

### 6.3 声控口令词表与状态门控防误触规则

所有声控口令分 **三层风险等级**，并与五态状态机严格绑定——**同音词或任务句中夹带的关键词绝不误触发控制动作**：

| 风险等级 | `VoiceControlCommand` | 默认触发口令（含常见口语变体） | 生效状态约束与防误触硬规则 |
| :--- | :--- | :--- | :--- |
| **高风险（派发/停机）** | `confirm_draft` | `发送`、`确认发送`、`就这么发`、`发吧` | **仅在 `CONFIRM_DRAFT` 且 `draftNonce` 未过期（15s 内）生效**；且整句净长 ≤ 6 字（排除“把发送按钮改成绿色”类任务句）；空闲态说“好的/确认”一律忽略 |
| **高风险（派发/停机）** | `stop_task` | `停止当前任务`、`中止这个任务`、`别跑了停下来` | 任意态识别后**不直接执行**，必须进入二次复述确认（*“确认停止正在运行的 Codex 派发吗？”*），再次确认才调 `/api/assignments/:id/stop` |
| **中风险（草稿修改）** | `cancel_draft` | `取消`、`算了不发了`、`清空草稿`、`作废` | 仅在 `CONFIRM_DRAFT` 或 `CAPTURING` 生效，清空当前内存草稿回到 `IDLE` |
| **中风险（草稿修改）** | `enter_long_dictation` / `finish_long_dictation` | `长口述`、`听我长说` / `说完了`、`结束口述` | `enter` 后关闭自动判停超时，直到显式收到 `finish` 才汇总整段进入清洗与复述 |
| **低风险（朗读/查询）** | `pause_reading` / `resume_reading` | `暂停`、`别读了` / `继续读`、`接着读` | `pause` 仅在 `READING` 生效；`resume` 需存在有效 `bookmark`，从被打断句首重播 |
| **低风险（朗读/查询）** | `next_segment` / `repeat_segment` / `read_code` | `下一段`、`跳过` / `重读这段`、`再读一遍` / `读代码`、`展开代码` | `read_code` 仅当 `lastCodeSegmentIndex` 存在时展开对应代码块原文 |
| **低风险（朗读/查询）** | `check_status` / `speed_up` / `speed_down` | `查进度`、`跑完了吗` / `读快一点` / `读慢一点` | 任意非 `DISPATCHING` 态生效；语速在 `[0.85, 1.40]` 按步长 `0.1` 调节 |

> **零 LLM 降级规则（`rule-router.ts`）**：先剔除首尾标点与常见填充词（`呃`、`嗯`、`那个`），若净文本长度 ≤ 8 字且精确命中当前状态允许的口令集合，直接返回 `control`；若纯为单字/拟声词（`嗯`、`啊`、`哦`、`咳`），返回 `ignore (backchannel)`；其余一律归为 `draft`，保证无 LLM 时逻辑仍 100% 确定。

### 6.4 LM Studio（Qwen3）低延迟意图路由与口语清洗 Prompt 规格

M4 Max 默认由本机 LM Studio 托管 **Qwen3 8B / 14B（4-bit）** 承担意图分流与口癖清洗。要将单次路由延迟压在 **< 150 ms** 且零幻觉，必须落实三项硬配置：

#### 1. 强制关闭 Qwen3 思考模式（关键避坑）

Qwen3 默认开启 `<think>...</think>` 思考链，会带来 800 ms–2 s 额外延迟，语音实时路径必须双保险关闭：

- **模型级（LM Studio）**：在 LM Studio `My Models` → 目标 Qwen3 模型 → `Inference` → `Prompt Template (Jinja)` 首行加入 `{%- set enable_thinking = false %}` 并 Reload 模型；
- **请求级（API 参数）**：`temperature: 0.1`、`max_tokens: 256`、`stream: false`，并启用 OpenAI 兼容的 **Strict JSON Schema（Grammar 约束采样）**，迫使模型从第 1 个 Token 直接输出 `{`，杜绝废话和非法 JSON。

#### 2. Strict JSON Schema（`response_format`）

```json
{
  "type": "json_schema",
  "json_schema": {
    "name": "windrose_voice_router",
    "strict": true,
    "schema": {
      "type": "object",
      "properties": {
        "kind": { "type": "string", "enum": ["control", "draft", "ignore"] },
        "command": {
          "type": ["string", "null"],
          "enum": [
            "confirm_draft", "cancel_draft",
            "pause_reading", "resume_reading", "next_segment", "repeat_segment", "read_code",
            "check_status", "stop_task",
            "enter_long_dictation", "finish_long_dictation",
            "speed_up", "speed_down", null
          ]
        },
        "draftMode": { "type": ["string", "null"], "enum": ["replace", "append", null] },
        "cleanedText": { "type": ["string", "null"] },
        "ignoreReason": { "type": ["string", "null"], "enum": ["noise", "backchannel", null] }
      },
      "required": ["kind", "command", "draftMode", "cleanedText", "ignoreReason"],
      "additionalProperties": false
    }
  }
}
```

#### 3. System Prompt 模板与反幻觉护栏

```text
你是 Windrose 开发者工作台的语音指令路由器与口语清洗器。严格按 JSON Schema 输出，不解释、不寒暄。

【当前会话上下文】
- 状态 phase: {{phase}}
- 是否有待确认草稿 hasActiveDraft: {{hasActiveDraft}}（草稿原文：{{activeDraftText}}）
- 是否正在朗读 isReading: {{isReading}}，当前位置是否有可展开代码块 hasCodeAtCursor: {{readingHasCodeAtCursor}}
- 项目术语与文件名词典（仅用于纠错拼写，不可凭空插入未提及的词）：{{glossaryCsv}}

【路由规则】
1. 仅当用户输入是明确的短控制指令（通常不含具体编程任务内容）且在当前 phase 合法时，才输出 kind="control"：
   - confirm_draft 仅在 hasActiveDraft=true 且 phase="CONFIRM_DRAFT" 时允许；
   - 若句子包含具体开发需求（例如“把发送按钮改成蓝色”），即使含“发送/确认/取消”字样，也必须判为 kind="draft"。
2. 仅当输入是无意义语气词（“嗯、啊、哦”）或明显杂音碎片时，输出 kind="ignore"。
3. 当输出 kind="draft" 时，对原文做轻度口语清洗并填入 cleanedText：
   - 去除口癖与无意义重复（“嗯、那个、就是说”）；
   - 处理口语自我纠错（“把超时改成 10 秒，不对改 30 秒” -> “把超时改成 30 秒”）；
   - 结合项目词典修正中英混说中的文件名、标识符拼写（如把“瑞莫特沃克斯泰申”在词典匹配时纠正为 remote-workstations.ts）；
   - 若 phase="CONFIRM_DRAFT" 且用户说“补充一下/再加一句...”，设 draftMode="append"，否则设 "replace"；
   - 【铁律】严禁扩写需求、严禁补充用户没提的技术细节或参数、严禁把命令改写为问答回复。
```

#### 4. 代码侧二次护栏（永远不裸信 LLM 输出）

- 即使 LM Studio 返回了 `kind="control"`，Node 状态机仍会二次核验该 `command` 在当前 `phase` 是否合法（例如 `phase !== "CONFIRM_DRAFT"` 时收到 `confirm_draft` 直接降级丢弃）；
- 若 `cleanedText` 长度异常膨胀（超过 `rawText.length * 1.5 + 20` 字符，疑似模型擅自扩写），自动回退使用 `rawText` 并记录诊断告警；
- 请求超时 `1500 ms` 或连接异常时无感切换 `rule-router.ts`。

---

## 7. 分阶段实施与真机验收清单

建议按 3 个里程碑推进，每一阶段产出可独立度量的验收证据：

### 阶段 M1：Mac 本地语音引擎与算力基准（零公网依赖）

- **交付内容**：在 Windrose 仓库新增 `src/voice/` 独立 Node Worker 模块（`@livekit/agents` + `sherpa-onnx-node` + `onnxruntime-node`），打通本机 `mlx-audio` 服务加载已有 `Qwen3-ASR` / `Qwen3-TTS` 权重、`DeepFilterNet 3`、`WeSpeaker` 双模板声纹门控、`Smart Turn` / LiveKit EOU、本机 LM Studio 清洗路由、原文分段朗读队列与本机回环 LiveKit 联调（同步保留纯 `sherpa-onnx-node` Provider 切换验证）。
- **验收指标**：
  1. 用同一组普通话 + 中英混说 + Windrose 路径/命令样本测试：记录字错率、技术术语正确率与口癖自我纠错准确率；
  2. 朗读过程中机主开口打断，实测下行停播延迟 **< 200 ms**，且说“继续读”准确回到断点段；
  3. 播放旁人对话/地铁背景音测试声纹门控：旁人误唤醒/误打断率 **< 5%**，机主戴 AirPods HFP 误拒率 **< 5%**；
  4. 记录 M4 Max 持续通话 30 分钟的统一内存占用、GPU 占用与端到端首音延迟（目标 < 800 ms）。

### 阶段 M2：ECS 自托管 LiveKit + iOS / Android 原生壳与通勤熄屏压测

- **交付内容**：
  - 在现有 ECS 部署 LiveKit Server（验证 UDP 7882 / 3478 及 TURN/TLS 兜底，模式 A 用 TCP 5349，模式 B 用 TCP 443）与 `/api/voice/sessions` 令牌签发；
  - 分别实现 iOS（Swift + `WKWebView` + LiveKit + CallKit）与 Android（Kotlin + `WebView` + LiveKit + 前台服务）原生壳及 `window.WindroseNativeVoice` JS Bridge；
  - 在现有 PWA 前端接入极简语音入口按钮、状态条与段落高亮监听（浏览器普通访问自动隐藏原生专属入口）。
- **验收指标**：
  1. iPhone 与目标 Android 真机在 4G/5G 蜂窝网下，手动锁屏与自动熄屏连续保持 **≥ 15 分钟**（含连续静默 60 秒后突然开口）不掉线；
  2. 覆盖真实通勤切换场景：Wi-Fi ↔ 5G 切换、进电梯短暂断网 15 秒恢复、单只 AirPods 摘戴、蓝牙耳机断连回落、系统来电打断后恢复、省电模式；
  3. 在测试客户端阻断 UDP 和其他直连媒体路径，核对实际选中的中继使用 TURN/TLS（模式 A 为 5349，模式 B 为 443），并验证双向通话；
  4. 核对挂断后音轨终止、麦克风指示灯熄灭、音频会话彻底释放，且非白名单 Origin 无法调用 JS Bridge。

### 阶段 M3：接通 Windrose 派发、续聊、原文朗读与审批提醒

- **交付内容**：将 Voice Worker 接通 `127.0.0.1:4317` 完整闭环，支持选工作机/项目/会话、口头复述确认幂等派发、后台 SSE 交付监听、自动/口令触发原文分段朗读、代码块按需展开、审批口头告警与 WebView 联动。
- **验收指标**：
  1. 熄屏完整跑通「口述需求 → 听复述确认 → 幂等入队派给 Codex → 期间自由追问进度或挂断 → 交付后原文分段朗读 → 随时打断续聊」全链路；
  2. 验证断网重连前的旧草稿不会误派发、重复确认不会产生重复派发、打断播报不影响后台 ACP 执行状态；
  3. 核对工具审批触发时语音准确告警且未静默放行，亮屏即可在 WebView 原生界面一键完成审批；
  4. 核对任务数据库、常规日志和 ACP 子进程环境中均无录音数据与 LiveKit 密钥泄露。
