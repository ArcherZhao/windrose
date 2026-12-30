# 会话产物查看方案

状态：已合入 `main`。Markdown 阅读后来并入[右侧栏](right-panel-plan.md)。文中「现状」指改造前。

答复里给出的图片、HTML、Markdown 等本地文件，工作台目前只显示一段工作机路径。原因有三：结果只保存文字，ACP 图片块被丢弃（[`adapter.ts`](../src/tools/adapter.ts) 约 1917 行）；正文的 sanitize 只放行 http/https 图片地址，并去掉 `file:` 链接（[`dispatch-markdown.jsx`](../web/src/dispatch-markdown.jsx)）；工作机也没有读取产物的接口。

本方案在结果卡列出本轮产物并提供预览。读取的是工作机上的当前文件，不复制，不做快照。

## 范围

- **可读目录**：任务所属项目的当前目录和额外目录、`os.tmpdir()`（macOS 和 Linux 另加 `/tmp`），以及主配置新增的 `artifactRoots: string[]`。`artifactRoots` 须为绝对路径、不能是文件系统根目录，在 [`service-config.ts`](../src/server/service-config.ts) 中于启动时校验，规则与额外目录一致。
- **只读当前文件**：交付后被修改的文件标「本轮之后已修改」，被删除的标「已不存在」。延迟退出的进程在交付后写入、但答复中提到的文件，也会标「已修改」，这一点接受。
- **远程入口不另设开关**：能远程派发的操作者本可以让工具输出任意文件，读取范围已由可读目录和产物列表限制。
- **首版内容**：结果卡产物条、预览抽屉、远程转发。
- **后续再做**：
  - 正文内的路径标签和本地图片内联
  - PDF 预览
  - 多图左右切换
  - Markdown 预览里的本地图片
  - 快照
  - 目录浏览
  - 工具图片块持久化
  - 任务级产物汇总
- **交付证据中的改动文件**：仍在现有的交付证据视图展示，不进产物条。

## 产物识别

- 识别逻辑放在 `src/artifact-sources.ts`，由工作机调用。前端已直接引用 `src/` 下的模块（如 [`handoff-materials.jsx`](../web/src/handoff-materials.jsx)），后续做正文标签时复用同一模块。
- 用 `mdast-util-from-markdown` 解析，并加入 `dependencies`。工作机直接从源码运行，Web 侧的库都在 devDependencies，所以不能依赖 Streamdown 间接带入的副本。不加 GFM 扩展：表格行里的链接和行内代码仍按行内节点解析，没有影响。
- `source` 取 mdast 节点的值：链接和图片取 `url`，行内代码取 `value`。
- 来源有两处：
  - 结果正文 `results.text`。
  - 父会话后续工作：`process_feedback.subagents` 中 `sessionId === parentId` 的那一条的 `text`。

  两处按解析后的绝对路径去重，正文中出现过的条目算作正文来源。后续工作的文字要等保存后才进入列表。
- 链接和图片的目标符合以下任一形式即计入，文件类型不限：
  - `file://` URL
  - 绝对路径
  - 以 `~/`、`./`、`../` 开头的路径
  - 含 `/` 且带扩展名的相对路径
- 行内代码须符合同样的形式，且文件类型为图片、HTML 或 Markdown，才计入。
- 以下内容不识别：外部 URL、围栏代码块、普通段落里的裸路径、只写文件名的情况。
- 去掉结尾的 `:行号`、`:行号:列号` 和 `#L12` 后再解析。
- `file://` 用 `fileURLToPath` 解析，它在 POSIX 上只接受空主机或 `localhost`。含 NUL 的路径拒绝。首版不支持 Windows 路径。
- 相对路径按项目当前目录解析，`~/` 展开为工作机用户主目录。
- 工作机不按派发保存执行目录。项目改绑目录后，旧结果的相对路径会指向新目录下的同名文件。
- 每条结果最多 32 项，超出时标注截断。

## 服务端

### 定位结果与项目

- 新增一条查询：按 `results → assignments.task_id = :id` 和 `tasks.lifecycle <> 'deleted'` 取 `results.text`、`finished_at` 和 `process_feedback`，**不过滤派发状态**。现有的 `store.sourceAssignment()` 要求 `state = 'succeeded'`，后台工作运行期间派发处于 `running` 或 `needs_check`，用它会返回 404。
- 项目用 `projects.list().find(p => p.id === projectId || p.previousId === projectId)` 查找，允许已归档项目。找不到项目或其目录不可用时，相对路径标为无法定位。

### 可读目录判定

- 每个可读目录保留两种写法：登记时的原写法（经 `path.resolve`）和 `realpath`。
- 路径文本预检对两种写法都比较，因为答复里通常写的是 `/tmp/a.png`、`/var/folders/...`，而 macOS 上的 `realpath` 是 `/private/...`。
- `realpath` 复核只与各目录的 `realpath` 比较。

### 私有文件

`isPrivateWorkstationFile` 已覆盖以下文件，并检查硬链接：

- 当前数据库及其附属文件
- ECS 凭据
- 远程状态目录
- 远程配置覆盖文件（`startup.ts` 经 `additionalRemoteFiles` 传入）
- 记忆文件

本次补充：

- **数据库所在目录**（`dirname(databasePath)`，默认是 `var/`）整体私有。这样可以覆盖配置备份和数据库副本，例如 `var/windrose.local.json.bak-*`、`var/before-notification-cleanup-*/windrose.sqlite`。如果该目录本身就是某个可读目录，则只把以数据库文件名开头的文件视为私有。
- **配置所在目录**中所有 `windrose.local.json*` 和 `tessera.local.json*`。主配置可能含 `tool.env` 密钥，而 Windrose 仓库本身就是登记项目。配置路径与启动时相同，由 `serviceConfigPath()` 取得；主配置无论如何命名，其同名备份也一并私有。

### 列表路由

- 两个只读路由都调用 `requireTrustedRead`，不依赖 `Accept` 头。`/api/` 已统一设置 `Cache-Control: no-store`。
- `GET /api/tasks/:id/results/:resultId/artifacts` 返回 `{ artifacts, truncated }`。
- 每项含 `source`、`name`、`kind`、`status`；可读时另带 `size`、`modifiedAt`、`changedAfterResult`。
- `kind` 按扩展名白名单分为 `image`（含 SVG）、`markdown`、`text`、`html`、`other`。
- `status` 取值为：
  - `ok`
  - `missing`
  - `outside`：包括私有文件
  - `unresolved`
  - `unsupported`：非普通文件，或超过大小上限。`other` 没有大小上限。
- 列表按以下顺序判定，结果与内容路由一致，也不会泄露范围外文件是否存在及其元数据：
  1. 路径文本预检，不在可读目录内的直接标 `outside`，不访问文件系统。
  2. 在目录内的，取 `realpath` 复核。
  3. 对 `realpath` 执行 `stat` 和 `isPrivateWorkstationFile`，各项共用一个 `memoryHardLinks` 映射。
- `changedAfterResult` 只对正文来源计算：文件修改时间晚于 `assignment_metrics.finished_at` 时为真。`finished_at` 与结果在同一事务中写入，即交付时间。只出自后续工作的条目，以及 `finished_at` 为空的结果，不带这个字段。

### 内容路由

`GET /api/tasks/:id/results/:resultId/artifacts/content?source=<原文>`：

- 只重新解析并去重 `source` 集合。`source` 不在其中时返回 404；`kind` 为 `other` 时返回 415。之后只对这一项执行以下步骤：
  1. `realpath` 须在可读目录内。
  2. 用 `O_RDONLY | O_NONBLOCK | O_NOFOLLOW` 打开。
  3. 对 fd 执行 `fstat`，确认是普通文件，并检查大小上限。
  4. 用 fd 的 stat 调用 `isPrivateWorkstationFile`。
  5. 从同一个 fd 最多读取 `fstat.size` 字节，`Content-Length` 取自 `fstat`。内容整体读入内存后再发送；读到的字节不足时返回 409，提示文件正在变化。
- 大小上限：位图 20 MiB；SVG、Markdown、文本、HTML 各 1 MiB。
- 响应类型：
  - 位图按扩展名返回 `image/png`、`image/jpeg`、`image/gif`、`image/webp`。
  - SVG 返回 `image/svg+xml`。
  - Markdown、文本、HTML 一律返回 `text/plain; charset=utf-8`。
  - 不核对文件头。前端按自己的白名单决定 blob 类型。
- 响应头设置 `X-Content-Type-Options: nosniff` 和 `Content-Security-Policy: default-src 'none'; sandbox; frame-ancestors 'none'`。路由级 CSP 会覆盖全局的 `frame-ancestors`，所以要重写一遍。
- 中文长路径经百分号编码后，请求行可能接近 Nginx 默认的 8 KB 上限。这种情况很少见，首版接受。

## 前端

- **`fetchArtifact`**：在 `workspace-client.js` 新增，经 `workstation.apiRequest` 发请求，以带上本机转发所需的绑定头。成功时读成 `ArrayBuffer` 或文本，出错时才解析 JSON。超时只限制等待响应头，读取响应体按空闲超时计算。
- **请求排队**：产物请求最多同时 3 个。遇到 503 时按 `Retry-After` 重试；没有该头时等 2 秒（工作机在 SQLite 繁忙时返回的 503 不带它）。
- **列表请求时机**：结果卡进入可见区域时请求列表，不跨卡缓存，以保证「已修改」「已不存在」标记是最新的。
- **位图**：用 `new Blob([buffer], { type })` 生成 blob 地址，`type` 取前端白名单，不用响应自带的类型。关闭预览或组件卸载时释放。
- **SVG**：转成 `data:` 地址交给 `<img>`。通过 `<img>` 加载的 SVG 本身不执行脚本；风险在于用户「在新标签页打开」时，blob 地址会以工作台的源把 SVG 当页面运行。浏览器禁止顶层导航到 `data:` 地址，所以用 `data:` 地址。
- **缩略图**：只自动加载 2 MiB 以内的图片，更大的显示图标，点击后加载。

### 结果卡

列表不为空时，结果卡显示「本轮产物 (n)」：

- 图片显示缩略图，其他文件显示图标、文件名和大小。
- 不可读的条目置灰，附原因，路径可复制。
- `changedAfterResult` 为真时，显示「本轮之后已修改」。

### 预览抽屉

桌面上从右侧打开，手机上全屏，与协作图互不影响。各类型的预览方式：

- 位图：适应窗口显示。
- SVG：用 `data:` 地址显示。
- Markdown：用 `DispatchMarkdown` 渲染，其中的本地图片显示占位。
- 文本：等宽显示，带行号。
- 其他文件：显示路径和大小。
- HTML：默认显示源码，可切换为「沙箱渲染」：
  - 使用 `<iframe sandbox srcdoc>`，不加 `allow-scripts` 和 `allow-same-origin`。
  - 在 `<head>` 内（没有 `<head>` 时在 doctype 之后）插入 `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'">`。外部和相对资源都不加载，界面上注明这一点。
  - CSP 不限制 iframe 自身的跳转：点击链接或 `meta refresh` 可能在 iframe 内打开外部地址。内容由代理写出，这一点接受。

## 远程

### 本机转发

- 两个 GET 路由加入 `workspaceRoutes.GET`，设备路由清单随之导出（[`remote-workstations.ts`](../src/server/remote-workstations.ts)）。
- 本机转发目前只透传 JSON、SSE 和 204。本次增加二进制分支，同时满足以下条件才进入：
  - 状态码为 200
  - 请求的是内容路由
  - `Content-Type` 在白名单内
  - `content-encoding` 为空或 `identity`
  - `Content-Length` 不超过 20 MiB
- 进入二进制分支后：
  - 收到响应头即清除 15 秒定时器，改用空闲超时。
  - 只转发 `Content-Type` 和 `Content-Length`，`nosniff` 和 CSP 由转发自己设置。
  - 以流的方式返回。

### ECS 网关

ECS 公网入口由 Node 网关接管（私有运维仓库 `origin/main` 的 `deploy/ecs/windrose-gateway.ts`），前面是关闭了缓冲的 Nginx。

- **浏览器登录会话**：手机 PWA 走这条链路，不用改 ECS 代码。
  - 访问 `/w/<id>/` 下的 GET 时，网关不按路径过滤，响应原样流式转发，不检查类型和大小。
  - 网关会保留 `Content-Type`、`Content-Length` 和 `nosniff`，把 `Cache-Control` 统一改为 `no-store`，并在工作机的 CSP 之外另加一个 `frame-ancestors 'none'`。
  - 等待响应头最多 10 秒，Nginx 读超时为 135 秒。
- **本机侧栏（设备凭据）**：网关只放行设备路由清单中的路由。清单在构建网关时，从固定的工作机提交导出（运维仓库 `scripts/ecs-gateway.ts`），新路径符合网关的路由段格式。ECS 须用包含新路由的工作机版本重新发布网关，侧栏才能访问。
- **并发上限**：网关对每台工作机最多同时转发 16 个非 SSE 请求，超出时返回 503 和 `Retry-After: 2`。前端把产物请求限制为同时 3 个，就是为了留出余量。

## 实施顺序

1. `src/artifact-sources.ts` 及单测。
2. 结果查询，私有文件补充数据库目录和配置文件，两个路由及单测。
3. `fetchArtifact` 与请求队列、结果卡产物条、预览抽屉。
4. 本机转发的二进制分支及测试。ECS 重新发布网关后联调。

## 验收

- **识别**：
  - 链接和图片
  - 行内代码的类型限制
  - 排除围栏代码块
  - `:行号` 和 `#L`
  - `file://` 的主机与 NUL
  - `~/` 与相对路径
  - 两处来源合并去重
  - 32 项截断
  - 排除外部链接
- **路由**：
  - 后台工作运行中也能读取
  - 已归档项目
  - 目录边界与软链接越界
  - 列表不泄露范围外文件的元数据
  - 以 `/tmp`、未带 `/private` 的 `$TMPDIR`、经过软链接的项目目录写出的路径都判为范围内
  - 私有文件：数据库目录、配置及其备份
  - FIFO
  - 已不存在的文件
  - 范围外不访问文件系统
  - `changedAfterResult` 与后续工作的例外
  - 大小上限
  - 读取中文件变短
  - 不在集合中的 `source` 返回 404，`other` 返回 415
  - `artifactRoots` 拒绝根目录
- **本机入口**：
  - 答复写出 `/tmp/...png`、`docs/x.md` 和 `file:///tmp/a.svg` 时，结果卡显示这三项。
  - 行内代码 `` `src/x.ts:12` `` 不进产物条。
  - 修改或删除文件后刷新，分别显示「本轮之后已修改」和「已不存在」。
  - 后续工作写出的文件不显示「已修改」。
- **不在可读目录内或属于私有文件的条目**：只显示 `outside`，不带大小和时间，且无法读取。用例包括 `~/.ssh/...`、`var/` 下的数据库和配置备份、`windrose.local.json`、指向范围外的软链接。
- **远程**：
  - 手机 PWA 经 ECS 公网入口、本机侧栏经 ECS 转发，都能查看图片和文本。
  - 一条结果含十几张图时，不触发网关的 503。
  - 超过上限的文件给出明确提示。
