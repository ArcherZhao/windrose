# 本机工具审批

状态：已合入 `main`。「背景」指改造前。

## 背景

此前工具审批只有一个开关 `remoteToolApprovals`，并要求远程入口正在监听。本机未开启远程审批时，适配器直接回复 `cancelled` 并标记 `needsInteraction`，派发以「工具需要人工处理」失败，页面看不到请求。开启后，本机页面也只拿到 `approvalPending` 摘要，需要跳转远程工作台。

`localToolApprovals` 与远程审批相互独立。开启后，本机工作台在授权后可直接处理审批。

## 范围

- 不放开 `bypassPermissions`、`agent-full-access` 等模式和被禁止的选项 ID。持久化选项仍由 `allowPersistentToolApprovals` 控制。
- 不做自动批准。手机推送仍只随远程审批开启。
- 代理到其他工作机的页面（`targetBinding`）保持原逻辑，跳转对应远程工作台。

## 配置

```json
{ "localToolApprovals": true }
```

默认关闭。可与 `remoteToolApprovals` 同时开启，同一条请求以先提交的决定为准，沿用现有回执防重。

开启后，工具请求不再立即取消，而是最多等待 5 分钟，与远程审批一致。远程入口关闭时，本机待审批请求保留。

## 本机授权

本机入口没有登录，工具进程和浏览器一样能访问回环接口。为防止工具批准自己的请求，页面首次处理审批前，需要由人把确认码从浏览器之外带进页面。

1. 任务页顶部的待审批提醒显示「允许此页面处理审批」。点击后调用 `POST /api/local-approval/challenge`，服务端生成确认码，并在系统确认框中显示。响应只有挑战 ID 和截止时间，不含确认码。
2. 用户把确认框里的确认码填进页面，页面调用 `POST /api/local-approval/challenge/:id`。确认码 3 分钟内有效，确认框也保持 3 分钟，最多输错 5 次。确认框里点「拒绝」会直接结束这次挑战。确认框关掉后没记下确认码，可点「重新发起」：页面先用 `DELETE /api/local-approval/challenge/:id` 取消自己的挑战，再发起新的。只有持有挑战 ID 的页面能取消。挑战 ID 和截止时间存在 `sessionStorage`，键沿用页面的存储前缀；刷新页面或待审批提醒消失后再出现，页面恢复到填码状态，仍可填码或取消。挑战结束（填对、被拒、过期）后清除。
3. 确认码正确时，响应体返回令牌。页面把令牌存入 `localStorage`，之后每个请求都带上 `X-Windrose-Local-Approval` 请求头，包括状态轮询和实时流。

授权只在服务重启时失效，令牌只保存在服务内存中。`DELETE /api/local-approval` 可撤销当前令牌，目前只有接口，没有页面入口；撤销后，已经打开的实时流在下一帧起不再包含审批详情，提交审批时也会重新校验。页面里残留的旧令牌在服务端已失效，下次授权时被覆盖。

同一时间只保留一个待确认挑战，其他发起请求返回 409。每分钟最多发起 5 次。远程入口访问授权接口返回 404。 [实现](../src/server/local-approval.ts)

**为什么工具自己发起授权也没用**：发起方拿不到确认码，确认码只出现在确认框或服务终端里。确认码经 stdin 交给确认框进程，不放进命令行参数或环境变量：同一用户的进程用 `ps` 或 `/proc` 就能读到其他进程的参数和环境变量，工具可借此读出自己发起的挑战的确认码。工具发起的挑战会弹出一个用户没有发起的确认框，确认框里写明「如果你没有刚刚在页面上点『允许此页面处理审批』，请点『拒绝』」。

**为什么不用 Cookie**：浏览器 Cookie 不区分端口，访问工具启动的开发服务器（例如 `localhost:5173`）时也会带上。`localStorage` 按协议、主机和端口隔离，自定义请求头也让跨站页面无法在没有 CORS 预检的情况下附带令牌。

### 各平台的确认方式

| 平台 | 确认框 | 降级 |
| --- | --- | --- |
| macOS | `osascript` 系统对话框，按钮为「拒绝 / 好」 | 无图形会话（如 SSH 登录启动）时，在终端打印确认码 |
| Linux 桌面 | 有 `DISPLAY` 或 `WAYLAND_DISPLAY` 时，用 `zenity --text-info` 从 stdin 读正文，按钮为「拒绝 / 好」。不用 `kdialog`，它只能从参数读正文 | 无桌面会话、未安装 zenity、无法打开显示器或调用失败时，在终端打印确认码。zenity 无法打开显示器时退出码也是 1，按 stderr 中的 `open display` 区分，不当作拒绝 |
| Windows | PowerShell 调用 `WScript.Shell.Popup`，按钮为「确定 / 取消」。正文以 base64 经 stdin 传入，避免控制台代码页乱码 | `[Environment]::UserInteractive` 为假（作为服务运行，无交互桌面）时，在终端打印确认码。Windows 路径未经实机验证 |

确认码打印在启动 Windrose 的终端（stderr），不会返回给页面。不要把启动输出重定向到工具可读的文件。

### 剩余风险

- **令牌明文存在磁盘上。** Chrome 等浏览器把 `localStorage` 以未加密文件存放在用户目录下，同用户进程无需额外权限就能读到令牌。相比之下，macOS 上 Chrome 的 Cookie 会用钥匙串加密。改用 `localStorage` 修掉了跨端口泄漏，但让读取浏览器存储更容易了。令牌在服务重启前一直有效。这是已接受的取舍，见下文。
- 同用户进程还可能截屏读取确认框，或借助辅助功能权限操作界面。
- 确认码改经 stdin 传入后，同用户进程仍可能用调试接口读取确认框进程的内存，或在 Linux 上打开 `/proc/<pid>/fd` 抢读管道。这需要 ptrace 权限（Linux 的 yama `ptrace_scope` 为 0，或 macOS 关闭 SIP），与截屏属于同一类，作为已知风险接受。
- 用户在工具发起的确认框里没点「拒绝」，并把确认码填到了工具提供的地方。确认框文案对此做了提醒。
- 工具可以反复发起挑战占住名额，让用户暂时无法授权。这只妨碍使用，不会越权；本机工具本来就能直接停掉服务，这类干扰不在防护范围内。

### 令牌存放的取舍

令牌保持存放在 `localStorage`，只在服务重启时失效，不加有效期，也不改为只放在页面内存。理由是：能读浏览器存储的同用户进程同样能读文件、截屏、操作界面，有效期挡不住它，只会增加重新授权的次数；只放在页面内存则每次刷新都要重新填码。上述明文风险作为已知取舍接受。

## 服务端改动

| 位置 | 改动 |
| --- | --- |
| `service-config.ts` | 新增 `localToolApprovals`。 |
| `main.ts` | `approvalEnabled()` 改为远程或本机任一开启；新增 `canApproveRemotely()` 供推送使用；`canApprove()` 对本机请求校验请求头中的令牌；关闭远程入口时，本机审批开启则不取消待审批请求；实时流每帧按当前授权投影审批详情；bootstrap 在未授权时返回 `localApprovalUnlock`；新增三个本机授权接口。 |
| `web/src/workstation-scope.js` | 令牌存入按源隔离的 `localStorage`，请求统一附带 `X-Windrose-Local-Approval`。 |
| `local-approval.ts` | 授权挑战、令牌、频率限制和各平台确认框。 |

## 验收

自动化测试覆盖于 `src/server/local-approval.test.ts` 和 `src/server/main-sessions.test.ts`（「本机审批」）：

- 开关关闭时，bootstrap 不含 `localApprovalUnlock`，授权接口返回 404。
- 未授权时，请求保持等待，页面只看到摘要；没有令牌的回环请求无法批准。
- 发起挑战的响应不含确认码；发起方可取消自己的挑战并重新发起；填错确认码有次数限制；填对后返回令牌，不设置 Cookie。
- 持有令牌可看到命令并批准；撤销后，已打开的实时流不再推送审批详情，旧令牌提交返回 403。
- 确认框点「拒绝」结束挑战；确认框不可用时，在终端打印同一确认码。
- macOS 确认框的输出解析（「好」、超时、`-128` 取消、无交互会话）；zenity 的结果解析（无法打开显示器不当作拒绝）。
- 用 PATH 上的替身 `osascript`、`zenity`、`powershell.exe` 记录参数、环境变量和 stdin，确认确认码只出现在 stdin 中。
- 挑战 ID 按页面存储前缀存入 `sessionStorage`，其他实例读不到，过期或格式无效时丢弃（`web/src/workstation-scope.test.js`）。

浏览器测试 `scripts/browser/local-approval.spec.ts` 覆盖页面流程：发起、刷新后恢复填码状态、重新发起、填错、填对、令牌写入 `localStorage` 且挑战记录被清除、后续请求带上 `X-Windrose-Local-Approval` 并显示审批按钮。

本机已实际调用 macOS 确认框（脚本经 stdin 传入，2 秒超时），确认框正常弹出，返回 `shown`。点「拒绝」的路径未做人工点击验证。

实机验收：在本机开启 `localToolApprovals` 并重启服务，用 Antigravity 默认权限模式派发一条需要执行命令的任务，点「允许此页面处理审批」，把确认框里的确认码填进页面，再在派发卡片上批准。
