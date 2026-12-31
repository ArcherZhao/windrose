# Windrose

从浏览器把任务派给工作机上的工具，读取文字结果，再按需续聊或交给另一个工具。工作机使用 SQLite 保存任务、派发和结果。同一工具的同一会话按顺序执行，不同会话可并行运行。

## 个人助理

全局「新任务」默认选中当前工作机的个人助理。配置中保留 `"projects": []` 即可在没有项目时派发。从侧边栏项目分组新建时，目标为该项目。个人助理仅在需要确认目录时出现在项目管理中。

- 每个新任务单独开会话。回到任务页可继续原会话、分叉或跨工具交接，不能直接选择或跟看外部会话。支持历史读取的工具可为本任务已交付的会话补查分叉点，补查不返回聊天正文。
- 同机助理任务共享 `~/.windrose/assistant`（开发实例为 `~/.windrose/assistant.dev`）。不同会话可并行，避免同时改写同名文件。归档或删除任务会保留共享文件和已保存的长期记忆。
- 在「记忆 → 记忆文件」选择「个人助理」可编辑助理专属记忆。助理会话会带上助理记忆索引和全局规则，普通项目不会带上助理专属记忆。助理任务不参与后台整编。
- 同一系统账户下的多个生产实例会使用同一目录。已授权操作者可接触共享内容，工具权限仍由各工具和审批配置决定。备份时一并保存工作目录、数据库及记忆根。
- 首次使用自动绑定目录。目录丢失或被替换后暂停助理执行，请恢复原目录。`@windrose-assistant` 是内置 ID，普通项目的 `id` 和 `previousId` 均不得使用。普通项目仍可使用 `windrose-assistant`。
- macOS 上，助理绑定目录时记录卷 UUID。真实路径、inode、非零创建时间和卷 UUID 一致，仅设备号变化时，启动或派发会自动恢复。旧库在原目录身份完全匹配时补录卷 UUID。设备号变化但无法核实原卷，或明确检测到卷 UUID 变化时，请核对原目录，再到「项目管理」中的「个人助理」点击「确认原目录」。设备号和目录身份均一致时，暂时读不到卷 UUID 仍可使用。整卷复制或还原可能保留这些标识。

直接调用 API 时，个人助理新建、上下文预览、跨机转入和保存工具默认设置的请求输入需包含 `"kind":"assistant"` 和 `"projectId":"@windrose-assistant"`。查询助理记忆列表和文件时需传 `kind=assistant`。普通项目可省略 `kind`。旧开发版助理表不支持直接启动。保留原库，用独立配置指定新的 `databasePath` 和可写记忆根，详见[开发库切换](docs/personal-assistant-plan.md#开发库切换)。更新工作机后请刷新工作台。若旧请求提示目标类型变化，请先核对原回执，再明确选择目标。已受理的请求沿用原请求内容及幂等键核对，避免重复派发。任务内续聊由工作机按原任务确定目标。详见[个人助理方案](docs/personal-assistant-plan.md)。

### 本机 PA 对话与任务跟进

工作机开启 PA 后，登录远程工作台并进入该工作机，也可以使用「交给 PA」。本机和远程共享同一份对话、委托和整理建议，适用于同一所有者管理的设备。委托范围内可自动派发，委托外的操作和整理建议须逐次确认，工具审批沿用该工作机的授权设置。设备提醒开关和已删除任务的恢复核对仅在本机提供。

升级时同步更新工作机服务和网页。通过其他工作机中继时，还需更新发起端和网关的设备路由清单，本版新增 `GET /api/tasks/versions`（移动或合并会话）和 `GET /api/memory/git`（记忆维护页）。清单未更新时，经中继打开的这两处功能会报错。

PA 默认关闭。要启用，在工作机 `windrose.local.json` 顶层添加以下配置，替换端点和模型名。工作机启动环境需提供独立的 `WINDROSE_PA_API_KEY`。默认密钥名和自定义密钥名均不得在工具的 `env` 中重用，关闭 PA 后仍会检查。密钥值不写进 JSON。服务使用支持工具调用和流式回复的 OpenAI 兼容接口，地址填到 `/v1`，仅本机回环地址允许 HTTP。

```json
{
  "personalAgent": {
    "enabled": true,
    "provider": "openai-compatible",
    "baseUrl": "https://model.example.invalid/v1",
    "model": "replace-with-tool-capable-model",
    "apiKeyEnv": "WINDROSE_PA_API_KEY"
  }
}
```

也可以和 `memory.dreaming` 一样使用 `"provider": "openai"`：此时须填写 `model`，未填 `baseUrl` 时默认 `https://api.openai.com/v1`；改用其他地址时须显式填写 `apiKeyEnv`。可与 Dreaming 共用同一密钥变量，例如 `"apiKeyEnv": "WINDROSE_DREAM_API_KEY"`。

重启工作机并刷新页面，从「交给 PA」进入。PA 可以搜索、统计、查看本机所有未删除任务（含归档）和项目记忆。引用某轮只指明目标。查看的材料和最近对话会发送到配置的模型服务，更换模型后历史也可能发往新服务。请在启用前确认这些材料允许发送。

- 升级前先处理未结束的 PA 派发并移除配置中的 `followUp`。若启动时仍有未结束的旧派发，PA 暂停迁移，按提示处理后重启。迁移保留对话，旧委托停止，未确认草稿作废，原指令保留。
- 一次性新建派发需在卡片核对指令、项目、工具和权限后确认。清除闲聊会保留正在处理的消息、待处理引用和派发卡片，不删除原任务。
- 对已有任务，可引用目标轮次，请 PA 续聊、追加到当前轮、取消排队或停止执行。核对操作卡上的任务和轮次后确认。追加被拒时指令保留在队列中，若结果未知，请先核对当前轮，避免重复发送。
- “跟进这个任务”建立只读委托，按原指令验收，默认不发消息。要求 PA 自主完成目标时，先在委托卡确认项目、工具、权限、模型、目标会话和轮数。默认 3 轮、最多 10 轮，含首派。补派遵循卡片指定的会话规则，工具权限仍需本人审批。
- 验收只核对执行工具的答复及其引用，不会亲自跑测试。可暂停、停止、修改或回答待答问题。已尝试发送且结果未知时先核对原任务。设备提醒复用 PA 订阅，投递中断后可能重试。
- 可选开启会话整理建议：`"organize": { "enabled": true, "projectIds": ["项目 ID"] }`。只有列入的项目会把最近 14 天活跃任务的标题、目标摘要和各会话首条指令、最后答复摘要发给模型，PA 委托的会话不发送。工作机空闲时每 30 分钟（`intervalMinutes`）检查一次，任务没有变化时不调用模型。也可在侧栏项目菜单选择「让 PA 整理此项目」立即整理。建议显示在相关任务页顶部、整理列表和 PA 右侧「需要你处理」中，确认后才移动会话或合并任务；相关任务有变化后建议过期，不能确认。
- PA 对同一工作机主库内经 PA 确认的派发协调目录占用。普通手动任务、其他实例和编辑器仍可能修改文件。遇到冲突需在空闲后重新预览、确认。PA 发起的派发不能保留后台进程并释放会话。手动派发保留该选项，后台未核实时 PA 不自动总结。
- 关闭功能时保留模型地址和型号，将 `enabled` 设为 `false` 后重启。

## 项目管理

在目标工作机的工作台点击左侧「项目」，打开「项目管理」。可填该工作机上的绝对路径，也可选择工具，查找该工具最近使用过的目录。候选取自工具可列出的会话，同一目录只需添加一次，派发时再选择 Codex、Hermes 或其他已登记的工具。新目录或没有会话记录的目录可直接填写。

添加、改名、归档和恢复即时保存，无需重启。归档保留历史任务与结果，项目有排队、运行或待核对派发时需先处理。切换到另一份 checkout 或 worktree 时添加为独立项目。原 `windrose.local.json` 中登记的项目仍可直接使用。

升级后，早期通过网页添加的项目可能显示「确认目录」。核对当前路径仍是原项目后，在「项目管理」确认一次即可恢复派发和续聊。如果原路径已换成另一份 checkout，归档旧项目，再添加当前目录。两个项目各自保留历史。

如果启动时提示配置目录与网页项目冲突，移除重复的配置条目，再使用已有网页项目。两个登记各有自己的历史 ID，归档其中一个后也可保留它的历史。

如果已有多个启用的网页项目指向同一目录，升级后会禁止这些项目派发。在「项目管理」归档重复登记，只留一个启用项目即可继续派发。

如果保存时断线，可在「待核对的项目操作」查询原回执。项目列表显示当前状态。

项目管理默认从目标工作机的本机入口使用。如需通过已认证的远端入口管理，在目标工作机的主配置加入 `"remoteProjectManagement": true` 并重启一次。启用后，能登录该工作机远端入口的操作者也能查看目录、登记新的执行目录，在引用文件时浏览项目外的文件名，并在「diff」标签查看项目目录外的同仓库工作树。

任务页右上角的侧栏按钮打开右侧栏，用标签切换协作图、diff 和目录，一次显示一种。目录可逐层展开，项目内的 Markdown 直接在侧栏阅读，支持文档间跳转；其他文件只能复制路径。已登录的远端入口也能浏览项目目录并阅读其中的 Markdown，不能读取项目目录外的文件。目录会隐藏工作台自己的数据库、配置等私密文件；`.env` 等其他文件仍会列出文件名，但不能读取内容。 [方案](docs/right-panel-plan.md)

「diff」标签只读显示项目目录、同仓库其他工作树和额外目录的 Git 改动，可对比未提交内容或与主工作树的分叉点。工作机需安装 Git 2.36 或更高版本。 [方案](docs/git-changes-plan.md)

## 派发与续聊

输入框中用 `@` 引用项目文件。输入 `@/` 或 `@~/` 可浏览工作机上项目外的文件，选中后以绝对路径文字插入指令。工具能否读取仍由其权限和审批配置决定。

- **新开会话**用于独立派发。跨工具接力时，在任务页点「用此结果交接」，选接手工具并填写指令。
- **固定交接材料**可在发出交接前添加 diff、文本或已有测试证据。接手派发详情可回看当时的材料，复审后可将它和审查意见一并交回。Codex 派发可勾选「保留本轮工具报告的 diff 片段供交接」，待交付后从本轮候选中选取。
- **带交接新开**从失败卡片打开草稿，沿用原任务目标与本轮指令。任务有已交付结果时可带上结果。可切换接手工具，确认后提交。
- **复制历史并继续**在支持且已验证分叉的工具恢复失败时可用。目前开放给 Codex。确认提交后，工具将原会话已保存的历史复制到独立会话。两个会话共用原项目目录。
- **历史分叉**在结果下方操作栏点「分叉」打开位置菜单，选“从此分叉”或“编辑并分叉”，核对历史截止位置后发送。每个位置独立保留模型和草稿。“返回原草稿”可继续先前的续聊或交接。旧会话可尝试只读补查。位置明确失效时可取回指令重新选择。分支共用项目文件，不会回滚工作区。
- **子 Agent**在派发卡展开子任务，查看进度、回答提问和处理审批。可取消当前允许停止的子工作。
- **后台工作**指工具在本轮交付后仍在运行的工作，如转入后台的命令、开发服务、Monitor 和后台子 Agent。Claude 与 Codex 按 ACP v2 连接时会报告；锁定 v1 时不支持，后台工作仍随本轮收尾结束。答复先保存，工具进程保持运行，同一会话的后续派发排队，直到后台工作全部结束。Claude 在后台结束后自行汇报的内容显示在结果下方的「父会话后续工作」。等待最长 `backgroundWorkTimeoutMs`（默认 60 分钟），到时停止并在结果卡注明。点「停止后台工作」可立即结束全部后台工作并释放会话，答复保留。Monitor、开发服务通常不会自己结束，会占满上限，用完请手动停止，或调小上限。工作机重启时后台工作随工具结束，不会保留。
- **通知父会话**在 Windrose 停止 Codex 的直接子 Agent 后，如果父会话仍在等待，展开子任务，点“通知父会话”。工作机确认子任务已取消且父轮支持纠偏时才显示按钮。点击后只向本轮发送取消说明，不自动发送、不排入下一轮。送达后以父会话的实际输出为准。结果未知时先观察原轮，避免重复发送。
- **只读跟看**在已有会话列表打开工具已保存的记录，支持暂停与自动刷新，不抢占原终端的写入权。需要工具支持会话列表与 `_session/read`。远程读取默认关闭。确认允许已认证操作者查看该机外部会话后，设置 `"remoteSessionRead": true` 并重启。
- **交给其他工作机**从结果卡或选段选择器打开，选择目标机、项目和工具，预览结果、diff 和测试摘要。转入后在目标机写新指令，再确认提交。只携带选中的文字，不会自动同步文件。交回时可沿来源定位原任务。同一窗口后退、前进可恢复未提交的交接。材料只留在当前页内存，整页刷新会丢失。已提交但未确认的请求先查原回执，重试时重新选择相同材料。
- **最近会话**是任务页的默认续聊目标。输入框上沿可改用新会话，或切回最近会话。
- **选择已有会话**在输入框上沿按项目和工具查看可恢复会话。列表来自工作机上的 ACP 工具，会话范围取决于工具版本、本机账号和配置。
- **预览最近答复**可在选择会话时查看同一项目和工具配置下由 Windrose 保存的最近答复。
- **模型与推理**在底部派发栏展开，可按工具和所选模型调整。留空时，新会话使用工具默认值，续聊沿用该会话的设置。续聊时显式更改会话设置会影响后续轮次。
- **停止执行**可在任务页停止指定派发。工作机确认旧执行已停止后，同一会话的后续消息会自动恢复调度。自动核验无法确认时，可在工作机本机实际检查旧执行和写操作，使用「在本机确认已停止」。工具报告的后台工作见上文「后台工作」。工具未报告、但脱离工具进程独立运行的系统进程（如用 `nohup`、`setsid` 启动的服务）在收尾核验时被发现，答复照常保存，会话等这些进程退出；也可在本机选择「保留后台进程并释放会话」。取回草稿只恢复编辑内容，同会话的队列继续等待。

`tools[]` 中每个工具默认使用 `"acpVersion": "auto"`，优先协商 ACP v2。仅当握手明确选中 v1 时，Windrose 会重新启动工具并按 v1 连接。数字 `1` 或 `2` 可锁定版本。仅支持 v1 的工具可锁定 `1`，省去协商后的重启。普通派发运行中可向 Codex ACP 2.18.0 和 Claude Agent ACP 0.119.2 的 v2 会话发送纯文本补充。发送和 Enter 统一按所选会话排队。交接首轮运行中已确认会话 ID 后即可续排。整个任务的排队消息显示在输入框上方，开始执行后进入消息列表。点「立即追加」只把指令原文交给所属会话的当前轮，不携带下一轮的上下文或模型设置。工具明确拒绝后恢复排队，结果未知时不自动重发。截图、文件引用和斜杠命令不能作为补充。「已加入会话」表示工具已接收，可能在下一轮处理。跨轮答复在原派发的「父会话后续工作」中查看，不生成独立派发。v1 不提供手动补充。详见[补充指令方案](docs/acp-v2-native-steering-plan.md)和[双版本支持方案](docs/acp-v1-v2-dual-support-plan.md)。

`tools[]` 中的 `codex`、`claude`、`antigravity`、`hermes` 可设置 `"defaultMode"`，例如 Antigravity 设为 `"auto"`。派发未选择权限模式时，工作机按该值设置本轮模式，派发栏的模式选项显示「默认 · 对应模式」。显式选择优先。审稿派发不使用该值。只接受派发栏可选的模式，`plan`、`bypassPermissions`、`agent-full-access` 会导致启动报错。 [方案](docs/tool-default-mode-plan.md)

`tools[]` 中的 `codex` 和 `claude` 可设置 `"gracefulStop": true` 启用协议取消，默认关闭。先验证当前工作机的停止与进程清理，再分别启用。Claude 仅在 v2 下生效。其他工具设置该项，或保留已移除的顶层 `codexGracefulStop`、`claudeGracefulStop`，会导致启动报错。

`remoteToolApprovals` 默认关闭，仅经已认证的远程入口受理决定。启用前确认工具进程无法取得操作者凭据或绕过审批鉴权。使用本机代理时，打开对应的远程工作台处理审批。 [审批验收](docs/in-session-tool-approval.md)

`localToolApprovals` 默认关闭，开启后本机工作台可直接处理工具审批，不依赖远程入口。页面首次处理审批前，需把系统确认框中显示的确认码填进页面；没有图形桌面时，确认码显示在启动终端中。授权在服务重启前有效。 [本机审批](docs/local-tool-approval-plan.md)

## 记忆与上下文

记忆默认启用，根目录为 `~/.windrose/memory`，都是普通 Markdown 文件，无需逐条审批。

| 文件 | 内容 | 谁来写 |
| --- | --- | --- |
| `system/USER.md` | 个人铁律，每次派发和审稿都会带上 | 仅用户本人 |
| `system/observed-preferences.md` | 跨项目通用的习惯，最多 40 行 | 后台整编、PA、用户 |
| `projects/<项目>/active-threads.md` | 正在推进的工作 | 后台整编、PA、用户 |
| `projects/<项目>/gotchas.md` | 环境和工具的暗坑，以及只适用于本项目的约定 | 后台整编、PA、用户 |
| `projects/<项目>/topics/*.md` | 按主题维护的取舍、否决路线和现状，最多 30 篇 | 后台整编、PA、用户 |
| `projects/<项目>/INDEX.md` | 以上项目文件的索引 | 程序生成，不可编辑 |

运行 `pnpm run memory:init` 生成 `USER.md` 模板。已有主库时，先停用使用该库的工作机服务。

新会话和结果交接会带上 `USER.md`、观察到的偏好和项目索引。审稿以 `gotchas.md` 代替索引。项目已有记忆时，支持 MCP 的工具还会挂载只读的 `windrose-memory`，Agent 可用 `memory_read` 和 `memory_search` 按需查细节，这两个工具不弹审批。后台归纳的内容会标明仅供参考。派发栏的「上下文」可查看本次将发送的原文，也可以关闭本次记忆。`AGENTS.md` 由工具原生读取，只有写入 `memory.injectRepoAgentsMdTools` 的工具才会由 Windrose 额外挂载。

侧栏「记忆」的「近期动态」列出最近 30 次变更及差异，可以撤销，撤销本身也能再撤销。恢复较早的一条会覆盖同一文件之后的更新，按钮上会写明次数。工作机保留最近 100 次变更。

在 PA 对话中可以直接说「记住」或「忘掉」某事。PA 可查看本机项目记忆，写入仍受记忆设置限制，不能修改 `USER.md`。

在 `windrose.local.json` 中设置 `memory.readOnly: true` 可让其他主库读取同一记忆根，`memory.enabled: false` 可关闭记忆。`memory.remoteWrites: false` 会禁止从认证远端写入记忆，PA 也不再写入，因为它的消息不区分来源。

多机同步时，把记忆根独立建为 Git 仓库并使用私有远端。每台工作机使用独立签出，由操作者提交、拉取和推送。Windrose 将设备本地的 `.windrose-local/` 加入 Git 本地忽略项。任务主库和变更记录保存在本机。

Git 项目以 Git 展开并规范化后的 origin 匹配。无法确认仓库身份时，在 `projects[]` 中配置独立的 `memoryKey`，也可为明确需要共享记忆的项目配置相同的值。

#### 从旧版记忆升级

旧版的待审提案、决策和偏好文件需要迁移一次。**先停止工作机服务并完成迁移，再启动新版。** 先启动新版会让后台整编从头处理全部历史任务，之后再迁移还会覆盖它已整理的文件。

```sh
pnpm run memory:migrate-v2
```

迁移会用 `memory.dreaming` 中配置的模型，把旧条目归并为新文件。旧文件先备份到主库旁的 `memory-backups/legacy-v1/`，全部成功后才清理。中途失败时重新运行即可继续。完成后请看一眼 `observed-preferences.md`，核对哪些偏好被归为跨项目通用。

### 后台整编（默认关闭）

在 `memory.dreaming` 中启用后，工作机空闲满 `idleMinutes` 分钟时分批读取新的交付、审稿和纠偏，先根据索引判断哪些文件受影响，再改写这几篇。没有长期价值的内容不会写入。也可以在「记忆 → 状态与维护」点击「立即整编一次」。

**外发范围**　所选模型服务会收到所有未归档普通项目的用户指令、交付摘要、审稿结论、裁决理由，以及相关记忆文件原文。跨项目偏好只依据用户原话更新。启用前请确认所有当前及未来项目都允许发送这些内容。

Windrose 使用 AI SDK 直连 Chat Completions 服务。启用时须指定 `provider`。以下是两份完整的 `memory.dreaming` 配置，选一份替换该对象。

**OpenAI**。设置工作机环境变量 `WINDROSE_DREAM_API_KEY`，确认账号可使用所选模型。使用官方服务时可省略 `baseUrl`，使用自定义地址时必须显式指定 `apiKeyEnv`。

```json
{
  "enabled": true,
  "provider": "openai",
  "baseUrl": "https://api.openai.com/v1",
  "apiKeyEnv": "WINDROSE_DREAM_API_KEY",
  "model": "gpt-6.1-terra",
  "reasoningEffort": "high",
  "maxOutputTokens": 16384,
  "requestTimeoutMs": 180000,
  "idleMinutes": 5
}
```

**OpenAI-compatible**。将地址和模型改成服务实际提供的值。基础地址不含 `/chat/completions`。无认证本地服务可不设置密钥环境变量。若环境中已设置同名变量，Windrose 会将其作为凭据发送给该端点。

```json
{
  "enabled": true,
  "provider": "openai-compatible",
  "baseUrl": "http://127.0.0.1:11434/v1",
  "apiKeyEnv": "WINDROSE_LOCAL_MODEL_KEY",
  "model": "qwen2.5:14b",
  "maxOutputTokens": 8192,
  "requestTimeoutMs": 180000,
  "idleMinutes": 5
}
```

其余设置如下。

- `structuredOutput` 按工作机选择，与 `provider` 独立。省略或设为 `"text"` 时仅用提示词要求 JSON，不发送 `response_format`。只支持 JSON 模式的服务可选 `"json_object"`。支持严格 JSON Schema 的服务可选 `"json_schema"`。所有模式都会校验返回内容。
- 服务明确拒绝指定格式或报告约束未生效时，整编暂停，不会自动改用其他模式。请按该模型实际支持的能力调整 `memory.dreaming.structuredOutput`，再重启工作机。若服务静默忽略参数，客户端无法仅凭一次格式正确的响应确认服务端已启用约束。
- `apiKeyEnv` 是环境变量名，默认 `WINDROSE_DREAM_API_KEY`。该变量和显式指定的凭据变量会从 ACP 工具环境中移除，包括工具自己配置的同名变量。
- `reasoningEffort` 可省略以使用模型默认值。Windrose 统一接受 `none`、`low`、`medium`、`high`、`xhigh` 五档。所有 OpenAI 模型按同一规则处理。支持所选档位时按原值发送，SDK 已知不支持时会调整档位或省略参数，并输出提示。兼容端点需自行支持所选档位，不确定时省略。指定推理强度后不同时发送温度参数。
- `maxOutputTokens` 控制单次生成上限，OpenAI 默认 16,384，兼容服务默认 8,192。推理 token 也占用额度。响应体上限为 64 KiB。
- `requestTimeoutMs` 为单次模型请求超时，允许 1,000 至 1,800,000 毫秒的整数，默认 180,000 毫秒。

遇到缺少凭据、认证失败或明确的模型配置错误时，整编暂停。可在「记忆 → 状态与维护」查看原因，修正后重启工作机恢复。某个项目连续失败 3 次后会跳过，点击「立即整编一次」可重试。

### 记忆评测

评测 CLI 以只读连接读取任务主库，可与运行中的工作机并发使用。

```sh
pnpm run memory:eval -- stats --days 30
```

按任务创建时间选样本，报告平均派发轮次、指令长度、记忆占用、挂载 MCP 的派发数、各来源的记忆变更数及撤销率。上下文暴露以尝试发送或确认交付的持久记录为准，证据不足的任务单列。

整机迁移保留主库和两项 UUID，旧工作机保持停用。独立克隆使用排空后的主库一致快照，在目的副本首次启动前运行 `pnpm run memory:rekey-workstation -- --database <目的副本路径>`，并使用独立可写记忆签出。

## 键盘快捷键

- `⌘K` / `Ctrl+K` 打开命令菜单。总览页首项是跨机搜索，工作机页首项是当前工作机历史。可输入命令名，按方向键选择，按 `Enter` 执行。
- `⌘⌥N` / `Ctrl+Alt+N` 打开新任务。
- `⌘/` / `Ctrl+/` 查看快捷键。也可从侧栏「搜索与命令」打开命令菜单，选择「键盘快捷键」查看。列表超出窗口时可用 `PageUp` 和 `PageDown` 滚动。

默认键位集中在配置文件中，供按键匹配、界面提示和帮助列表共用。命令菜单和快捷键帮助使用配置中的关闭键，默认是 `Esc`。 [keyboard-shortcuts.js](web/src/keyboard-shortcuts.js)

## 工具状态与设置

从左侧「工具」进入工具中心，按项目和工具查看状态、账户或提供商数据、历史统计和最近派发。账单、账户额度、会话统计和上下文占用各有标注。来源未提供的字段直接显示可用状态。

新会话默认使用同一工作机、项目和工具上次发送正文时确认的模型、推理强度和快速模式。没有记录时，使用工具中心为该项目和工具保存的初始值，其余设置由工具决定。续聊优先沿用该会话的设置，本轮选择优先。设置在后台读取，仍可编辑和提交消息。工作机在投递正文前核对本轮指定的值，无法应用时保留消息和失败原因。旧选项失效时，可重新选择或点「使用工具当前设置」。

工具中心也可设置会话准备超时，涵盖启动、创建或恢复会话及应用设置。工具正式执行后，Windrose 取消本轮运行时长上限。高级配置通过工具原生入口管理。 [工具能力清单](docs/tool-capability-inventory.md)

## 在新工作机部署

首版目标为 macOS、Linux，以及通过 WSL 2 运行的 Windows。Linux 和 WSL 2 使用带 `procps` 的环境，供 Windrose 核对工具进程。在 Windows 上，将项目、Node.js 和执行工具都装在同一个 WSL 2 发行版内，并在该环境完成工具登录。Windows 浏览器通过 `http://localhost:4317` 访问，默认使用 WSL 2 的本机端口转发。[Microsoft WSL 网络说明](https://learn.microsoft.com/windows/wsl/networking)

1. 获取项目源码，在目标电脑安装 Node.js 26.9.0 及以上版本（26.x）和 pnpm 10.11.0，然后进入项目目录。
2. 运行 `pnpm install --frozen-lockfile` 安装核心与前端构建依赖。
3. 复制 `windrose.example.json` 为 `windrose.local.json`，按该工作机实际需求登记准备使用的工具（如配置了 `review.defaultToolId`、`review.fallbackToolId` 或 `review.toolOverrides`，需与已登记工具一致）。示例项目默认指向当前项目目录，也可启动后从「项目管理」添加项目，相对路径以配置文件所在目录为基准。
4. 运行 `pnpm tools:install`（按配置自动冻结安装所选的项目管理适配器，也可手动运行 `pnpm --dir adapters/codex install --frozen-lockfile` 或 `pnpm --dir adapters/claude install --frozen-lockfile`）并执行 `pnpm run build`。
5. 在该电脑完成工具认证。运行 `pnpm start`，打开 `http://127.0.0.1:4317`。

Codex 和 Claude Agent 使用各自独立的项目适配器包（`adapters/codex` 与 `adapters/claude`），每台工作机只需安装自己用到的适配器。Claude Code 的认证在工作机完成，可使用 `pnpm --dir adapters/claude exec claude-agent-acp --cli auth login` 走原生登录流程，或为工作机配置用户自己的 `ANTHROPIC_API_KEY`。Hermes 使用当前电脑安装的 `hermes-acp`。SQLite 默认写入 `var/windrose.sqlite`。实际配置、任务数据库和工具凭据由每台工作机单独管理。

### Claude 订阅使用说明

Windrose 按个人自用设计，同一所有者管理自己的多台工作机。使用 Claude Pro、Max 等订阅登录时，遵守以下约定：

- **只用官方程序登录。** Windrose 通过 ACP 适配器启动 Claude Agent SDK 自带的官方 Claude Code，不读取、保存或转发 Claude.ai 的登录凭据。请用上面的原生登录命令在工作机上登录，不要从 `~/.claude` 等位置取出令牌给其他程序使用。
- **订阅只给自己的任务用。** 邀请码和跨机派单只用于自己的工作机。不要让他人通过派单使用你的订阅。多人使用时，每人使用自己的工作机和自己的账号，或各自配置 API Key。
- **注意用量。** 订阅额度按个人日常使用设计。长时间无人值守或大批量自动派单可能触及限额，这类场景建议改用 `ANTHROPIC_API_KEY`。
- 规则以 Anthropic 官方条款为准，见 [Legal and compliance](https://code.claude.com/docs/en/legal-and-compliance) 和 [Agent SDK 概览](https://code.claude.com/docs/en/agent-sdk/overview)。

每个项目保留一个主工作目录 `cwd`。配置项目可附加 `"additionalDirectories": ["../shared", "../docs"]`，相对路径以配置文件所在目录为基准。网页登记的项目可在「项目管理」添加或编辑额外目录，每行填一个工作机上的绝对路径。支持额外目录的 ACP 工具会在新建和恢复会话时收到完整列表。

macOS 上，网页登记的主目录和额外目录各自记录卷 UUID。设备号变化时，真实路径、inode、非零创建时间和卷 UUID 全部匹配即可自动恢复。主目录在启动或派发时更新，额外目录在准备会话时核验，浏览项目列表不会扫描额外目录。若卷已变化或设备号变化后无法核实原卷，请先核对目录。主目录可在「项目管理」点击「确认原目录」，额外目录需移除失配路径并保存，再重新添加。

示例配置也包含 DeepSeek Harness 与 Antigravity。安装、授权和验证方法见[额外工具接入](docs/extra-tools.md)。

## 从 Tessera 升级

1. 等任务空闲，在旧页面中核对或结束所有待提交请求，再停止旧工作机服务。新版页面不再读取 Tessera 保存在浏览器中的待提交记录。备份旧配置与任务数据库。SQLite 若仍有 `-wal` 文件，请使用 SQLite 的 `.backup`，或连同数据库及其边车文件一起备份。
2. 更新源码，若工作机配置仍使用早期根目录适配器路径（`./node_modules/.bin/codex-acp` 或 `./node_modules/.bin/claude-agent-acp`），将其更新为 `./adapters/codex/node_modules/.bin/codex-acp` 或 `./adapters/claude/node_modules/.bin/claude-agent-acp`，并在 `tools[].previousLaunchPaths` 中登记新到旧的绝对路径映射（单次迁移填映射对象，多次迁移填映射对象数组）。随后运行 `pnpm install --frozen-lockfile`、`pnpm tools:install` 和 `pnpm run build`。保留原配置内容，可将 `tessera.local.json` 改为 `windrose.local.json`，并同步工作机服务中的 `WINDROSE_CONFIG` 和脚本路径。新配置不存在时，`pnpm start` 仍会读取同目录的旧配置。
3. **保留 `databasePath` 和现有项目 ID。** 即使数据库文件名还是 `tessera.sqlite`，也会继续读取原任务、派发、结果及命令回执。如果移动了配置目录，核对数据库的实际路径。不要用示例配置覆盖旧配置。
4. 若项目工作目录移动，更新 `projects[].cwd` 及受影响的工具路径，并把移动前的绝对路径填到该项目的 `previousCwd`。仅在旧路径已不存在，或仍指向同一项目时匹配旧会话。工具启动路径也变更时，用 `tools[].previousLaunchPaths` 逐项登记「当前绝对路径: 原绝对路径」，例如适配器可执行文件或覆盖文件。相对工具命令以配置目录解析，映射键填写解析后的路径。仅映射仍使用同一工具账号与档案的文件移动，切换账号、档案、环境或非路径参数时不能沿用旧会话。若此前已将数据库中的项目 ID 改名，可用 `previousId` 填旧 ID，使老浏览器的 pending 请求仍能指向该项目。单独修改配置 ID 不会迁移数据库。
5. 启动工作机后检查原任务、派发与回执。保留原浏览器地址，包括协议、主机和端口。关闭旧页面后在同一浏览器重新打开。启用了公网入口时，按该入口的部署说明同步升级两端。

## 常驻与远程访问

统一部署命令是 `pnpm start`。需要在 macOS 登录后常驻时，可用 [launchd 模板](deploy/com.windrose.workstation.plist)，为服务填入该电脑的 Node.js、配置和日志绝对路径。服务的警告与错误写入模板中的日志文件，不含请求记录和错误附带的响应正文。文件不会自动轮转。已有 launchd 作业需补上 `StandardOutPath` 和 `StandardErrorPath` 后重新加载。

更新源码后，等任务空闲再停止服务，依次运行 `pnpm install --frozen-lockfile`、`pnpm run build` 和 `pnpm start`，然后刷新已打开的页面。构建会为带哈希的 JS、CSS 生成 gzip 和 Brotli 副本，由服务按浏览器支持选用。单独复制 `dist/` 时需包含 `.gz` 和 `.br` 文件。

排查派发等待时，可在服务启动环境设 `WINDROSE_DISPATCH_TIMING=1` 并重启。每次执行结束向标准错误写一行 `"event":"dispatch_timing"` 的 JSON，含工具类别、协议、会话模式、结果和各阶段毫秒数，不含正文、目录或会话 ID。未经过或无法归属的阶段留空。默认关闭，用完移除变量再重启。

已有远程入口的工作机可以继续使用该入口。升级时保留主配置和同目录下的 `var/remote`，以及已有 launchd 或 systemd 作业引用的工作机路径。公开版提供工作机侧的 `pnpm run remote status` 和 `pnpm run remote run`。升级已有托管隧道时，由管理员在本机连接绑定 `var/remote/connection.json` 补齐 `relayUser` 和 `relayPort`。前者是中继 SSH 用户，后者是中继侧回环监听端口，工作机的目标端口仍由本机远程配置决定。多台工作机可以共用一个登录域名，各自保留任务数据库、队列和连接配置。

收到管理员签发的一次性邀请码后，在本机 Windrose 侧栏展开当前工作机名称，再展开「远端工作机」，点击「绑定远端」，粘贴邀请码并点击「加入」。名称默认取本机名称，可在提交前修改。本机服务在后台完成登记和连接，显示「工作机已加入」后，可从同一侧栏选择其他工作机、派单和查看回执。临时断网或关闭页面后，服务使用原申请续办。管理员撤销后，工作机会停止远程入口并清理绑定。工作机只需出站访问工作台的 HTTPS 地址和中继 SSH 端口。

已有工作机可由管理员单独签发设备凭据。将凭据文件放在静态网页目录外，由运行 Windrose 的用户持有并设为 `0600`。在主配置中填写 `remoteWorkstations.origin` 为公网工作台的 HTTPS 来源，`remoteWorkstations.credentialsFile` 指向该文件。此配置用于本机侧栏访问其他工作机。通过邀请加入的工作机会自动保存自己的设备凭据。

新机登记由远程入口管理员发起。管理员工具在工作机运行 `pnpm --silent remote prepare` 检查本机端口并取得公开材料，再经可信连接把登记配置传给 `pnpm --silent remote import` 的标准输入。两步可传入相同的 `--remote-port` 指定本机远程后端端口。初次默认 `4318`，已有绑定沿用已保存端口。私钥留在本机，登记结果保存在 `var/remote`。若工作机需要加载新配置，先等本机任务空闲，再启动或重启 Windrose。如果当前登录会话没有用户级守护服务，在 Windrose 就绪后用 `pnpm remote run` 前台连接。

## 安装为应用

- **Windrose 本机**从工作机当前使用的回环地址安装。打开后直连本机服务，通过「远端工作机」操作其他机器。
- **Windrose 远端**从已部署的远程入口首页安装。用网关账号登录后，在工作机列表选择目标。可以从侧栏退出登录。
- 在浏览器菜单安装，Safari 使用「添加到程序坞」或「添加到主屏幕」。支持的系统可打开任务快捷入口、接收通知或导入交接文件。需要关闭窗口后恢复文字时，可开启「保留文本草稿」。原窗口有未确认派发时，回原窗口核对回执。

工作机使用远程 HTTPS 来源作为推送联系地址，也可在 `windrose.local.json` 中用 `pushVapidSubject` 指定自己的 HTTPS URL 或 `mailto:` 联系邮箱。纯本机使用时，配置联系地址后即可启用通知。缺少有效地址时暂停推送，已有设备订阅可在工作台撤销。

系统 DNS 为推送服务返回代理合成地址时，可用 `pushDnsServer` 指定一个能返回公网地址的 DNS 服务器 IP。此设置只用于工作机发送 Web Push。

工具请求审批时，任务页顶部显示待审批数量和最近截止时间。点击「处理审批」，已登录的远程工作台会定位到原请求。本机和代理页面会另开远程工作台，必要时先登录，处理后原页面自动更新。本机需要已连接对应工作机的远程入口。原请求已结束或链接失效时，页面不会自动切换到下一条审批。

每条请求等待 5 分钟，到期自动取消该请求。工具随后没有返回正文时，失败信息会注明审批超时。同轮之前已执行的操作不会回滚。

PA 设备提醒仅在本机工作台开启。设定 `personalAgent.enabled` 为 `true`，配置推送联系地址并重启。浏览器打开「工作机通知」，先选择「在此设备开启」，再选择「开启此设备的 PA 提醒」。已订阅普通通知的设备只需第二步。旧版通知服务提示更新时，关闭旧工作台页面并重新打开后再试。

同一委托持续无进展时，每台已授权设备只尝试通知一次。点击通知打开对应派发，不执行任何操作。忽略本次提醒不会开始新一轮推送。设备可单独关闭 PA 提醒，撤销订阅或更换订阅密钥后需重新开启。远程工作台和中继入口无法开启。投递失败可回本机 PA 查看待处理事项。

普通系统通知不包含审批提醒。`approvalPushNotifications` 默认关闭。确认远程入口的工作机实例 ID 稳定且不可复用，再和 `remoteToolApprovals` 一起启用。每台设备需在已认证的远程工作台打开「工作机通知」，选择「开启此设备的审批通知」。 [通知部署与验收](docs/workstation-follow-up-plan.md#手机通知)

## 本地开发

用 Node.js 26.9.0+ 安装依赖并准备 `windrose.local.json` 后，运行 `pnpm dev`，打开 `http://127.0.0.1:5173`。保存前端 CSS 或 React 组件即可看到更新，无需预先构建。修改后端代码或工作机配置后，重启 `pnpm dev`。

开发服务只监听本机。文件数据库使用 `.dev` 后缀。可写记忆根同样使用 `.dev` 后缀。只读开发实例可以查看配置的记忆根。

前端提示的选用规则见[界面提示规范](docs/ui-feedback.md)。

## 验证

- 日常开发只跑受改动影响的测试，例如 `pnpm test src/server/store-append.test.ts`，选择规则见 [AGENTS.md](AGENTS.md#测试范围)。
- `pnpm test` 不带文件时运行全部本地测试（仅依赖核心安装及模拟工具，无需安装真实适配器）。
- 首次执行 `pnpm exec playwright install chromium --only-shell`，之后用 `pnpm run test:browser <用例文件>` 验证受影响的界面，不带文件时运行全部浏览器用例，包括工作机选机布局和派发恢复。测试用生产前端、临时 SQLite 和受控执行器，在回环地址运行。
- 以下真实工具冒烟需先在当前工作机安装并认证对应适配器（例如运行 `pnpm tools:install` 或 `pnpm --dir adapters/codex install --frozen-lockfile` / `pnpm --dir adapters/claude install --frozen-lockfile`）：
  - `pnpm run smoke:workstation` 通过本机 HTTP 派给 Codex 并交给 Hermes，验证重复请求、交接来源和重开服务后能查回结果。使用临时目录和 SQLite。
  - `pnpm run smoke:workstation --materials` 在临时项目验证 Codex 报告差异、Hermes 根据固定材料复审，以及重开服务后将复审结果和原材料交回 Codex。
  - `pnpm run smoke:workstation codex --image` 使用生成的随机色块检查模型实际识图。加 `--model <模型 ID>` 可验证指定的会话模型。实测结论只覆盖该次隔离项目、工具配置和输入模态。
  - `pnpm run smoke:workstation claude --resume` 验证 Claude 真实派发、结果入库，以及重开工作机服务后续接同一会话。
  - `pnpm run smoke:workstation deepseek` 或 `pnpm run smoke:workstation antigravity` 验证该工具的真实答复能通过 HTTP 入库。可用 `WINDROSE_CONFIG` 读取本机工具配置，或通过 `WINDROSE_SMOKE_CODEX`、`WINDROSE_SMOKE_HERMES`、`WINDROSE_SMOKE_DEEPSEEK`、`WINDROSE_SMOKE_ANTIGRAVITY`、`WINDROSE_SMOKE_CLAUDE` 覆盖对应工具路径。
  - `node scripts/smoke-session-features.ts codex claude --protocol both` 在隔离项目验证默认 v2、锁定 v1 的真实派发、续聊、增量跟看与历史分叉。
  - `node scripts/smoke-subagents.ts codex claude --protocol both` 验证两个子 Agent 并行、取消其中一个、父答复交付和重启后读取历史。两项脚本均会使用工具账号额度，可指定单个工具和 `--protocol auto` 或 `--protocol 1`。按各组合输出的 `outcome` 判断实际通过范围。`node scripts/smoke-background-work.ts claude codex` 按 ACP v2 验证本轮交付后后台命令继续运行、结束后收取 Claude 的后续汇报并正常结算，加 `--foreground` 验证前台命令不触发后台等待。同样使用工具账号额度，每个用例输出 `outcome`，未通过时返回非零退出码。
  - `node scripts/smoke-subagents.ts codex --protocol both --notify-parent` 在隔离项目中等父模型进入第二次原生等待，模拟用户发送取消通知，检查等待提前返回、父轮交付和同键回执。该模式只核对本次测试新建的 Codex 会话记录，未完整通过时返回非零退出码。
  - `pnpm run smoke:tools` 仅验证 Codex 和 Hermes 的 ACP 调用，便于隔离定位工具问题。

[文档索引](docs/README.md) · [架构与目录](docs/architecture.md) · [接口和状态](docs/workstation-service.md) · [发展路线图与双工作机远程验收](docs/roadmap.md)

## 贡献与许可证

欢迎从 GitHub fork 提交 PR。提交前运行 `pnpm install --frozen-lockfile`、`pnpm run build` 和[受改动影响的测试](AGENTS.md#测试范围)，并在 PR 中写明测试范围。

工作机源码采用 [Apache-2.0](LICENSE)。
