# Windrose 记忆与上下文工程实现方案（Personal Agent 演进）

本文档定义 Windrose 从「多工具任务派发工作台」升级为「模型无关的 Personal Agent 底座」的第一阶段核心能力：**Memory & Context Engineering（记忆与上下文工程）**。方案严格贴合 Windrose 现有的 Node.js 26 + 内置 `node:sqlite` + Fastify 5 + React 19 + ACP 架构，以及多工作机与无状态远程入口的运维模型。

---

## 一、已确认的核心架构决策

| 决策项 | 确认方案 |
| --- | --- |
| **仓库归属与多机同步** | 记忆引擎、上下文编译器与界面在公开工作机仓库实现。每个物理可写 `memoryRoot` 绑定唯一权威主库 `db_uuid`；工作机使用独立 Git 签出，通过私有远端同步记忆。远程入口继续无状态转发。同一 Dreaming 提案的批准与驳回只由来源工作机受理。 |
| **全局唯一工作机 UUID 与规范 `projectKey`** | 主库持久化 UUIDv4 `workstationUuid` 与 `dbUuid`，远端实例别名单独用于寻址。迁移与独立克隆按 §7.5 操作。`projectKey` 由显式共享键、规范 Git 身份或本机项目身份推导。命中目录时核对 `project.meta.json` 的完整身份，冲突时拒绝读写。 |
| **与代码仓 `AGENTS.md` 边界** | 职责分离、默认不代注入：`memoryRoot` 仅存私有个人项目公约与决策，不污染代码仓。鉴于 Codex、Hermes Agent 与 DeepSeek Harness（取决于部署 profile）均原生支持 `AGENTS.md`，Context Compiler **默认不自动注入代码仓 `AGENTS.md`**，仅提供按工具显式开启的 `injectRepoAgentsMdTools`（默认空数组 `[]`）。 |
| **版本化上下文派发与安全降级** | 依赖上下文的派发走旧版无法受理的**版本化入口**（`/api/tasks/context` 与 `/api/tasks/:id/assignments/*/context`），服务端通过 `GET /api/bootstrap` 宣告 `capabilities.contextCompiler: true`。若工作机降级，浏览器待确认请求仅查询原回执，无回执时绝不回退重发普通 POST，而是保留草稿并要求用户重新确认。 |
| **远程入口读写权限边界** | 经认证的远程入口默认允许完整读写，同时在工作机主配置提供 `memory.remoteWrites: false` 开关；关闭后统一拦截所有 `/api/memory/*` 写操作与状态变更（含编辑、标为过时、显式摘录、审批 Inbox、手动 Dreaming 与重建索引），仅保留只读预览及派发本身的单次上下文覆盖。 |
| **白盒文件写入、写前意图与 Git 协作** | **Phase 0–1** Windrose 对 `memoryRoot` 保持只读，记忆文件由用户通过外部编辑器与 Git 自主维护（Windrose 仅以 `git --no-optional-locks` + `GIT_OPTIONAL_LOCKS=0` 只读查询，预览与提交直读磁盘）；**Phase 2** 引入 UI 写入与 Dreaming 审批时，再按 §5.1 完整落地权威主库写前意图、资源预留、单根所有权与最终回执。开发实例默认隔离派生库（Phase 2 起同步隔离可写 `memoryRoot`）。 |
| **L1 定位与派生库所有权门禁** | L1 是可重建的只读派生视图。派生库按实际主库隔离。初始化前核对目标文件及同名边车，在同目录初始化临时库后以 `link` 独占发布。打开与重建均校验文件身份和主库所有权。 |
| **后台 Dreaming 模型后端** | 后台复盘提炼（Phase 2）采用 OpenAI-compatible 等轻量 HTTP 接口；Phase 0–1 先跑通零外部 LLM 依赖的纯确定性闭环。 |

---

## 二、现有资产复用与架构映射

Windrose 现有代码已具备记忆与上下文系统的多处自然扩展点，实施时优先顺势演进：

- **L0 原始证据已基本就绪**：[sqlite.ts](../src/server/storage/sqlite.ts) 已持久化 `tasks`、`assignments`、不可变 `results`、`assignment_metrics.delivery_evidence` 及 `result_handoff_candidates`。无需另建聊天记录库，以含全局唯一 `workstationUuid` 的证据 URI 直接溯源即可。
- **上下文编译器与透视面板有清晰原型**：[handoff.ts](../src/handoff.ts) 与 [store.ts](../src/server/store.ts) 中的 `prompt()` 负责交接拼装与字节校验，[handoff-preview.jsx](../web/src/handoff-preview.jsx) 和 [handoff-materials.jsx](../web/src/handoff-materials.jsx) 提供派发前预览与材料勾选。上下文编译器与 Context Inspector 将在此基础上泛化。
- **版本化入口 + 统一入队冻结 + 执行器直读**：沿用 [main.ts](../src/server/main.ts) 和 [workstation-page.jsx](../web/src/workstation-page.jsx) 对 `excerpt` / `material` / `fork` / `recent` 的防降级设计——依赖上下文的请求走独立版本化入口，底层统一收敛至 `store.createTask()` / `store.enqueue()` 的 `BEGIN IMMEDIATE` 事务冻结；[dispatch-runtime.ts](../src/server/dispatch-runtime.ts) 在所有模式下均优先发送冻结正文。
- **远端代理与私密文件防线**：新增 API 与派发路由登记到 [remote-workstations.ts](../src/server/remote-workstations.ts) 的 `workspaceRoutes`。将 `memoryRoot`、本地所有权与锁目录、派生库及其边车与初始化临时文件、覆盖前备份目录纳入 [main.ts](../src/server/main.ts) 的 `isPrivateWebFile()`，同时检查文件别名。

---

## 三、总体系统架构

```mermaid
flowchart TB
  subgraph UI["浏览器端 (React 19 / PWA)"]
    DF["DispatchForm + Context Inspector\n(Token预算 / 固定 / 剔除 / 标为过时 / 降级保护)"]
    MC["Memory Center 侧栏页\n(Dreaming 待审箱 / OCC编辑 / --no-optional-locks Git)"]
  end

  subgraph Server["工作机 Fastify 服务"]
    API["Memory & Context API\n(/api/context/preview, /api/memory/*, /*/context)"]
    CC["Context Compiler\n(直读磁盘校验 / 两段式装配 / Resume增量 / 工具方言)"]
    RET["Hybrid Retriever + Silence Gate\n(项目硬过滤 + 有效窗 + FTS5/CJK分词 + 门控)"]
    DRM["Reconciling Curator & Background Dreamer\n(事件+逐任务revision补扫 + 异步HTTP复盘 + 防投毒)"]
    DR["DispatchRuntime\n(所有模式优先发送冻结正文 + 持久发送审计)"]
  end

  subgraph Storage["存储层（权威数据与派生索引解耦）"]
    L0[("主库 effectiveDatabasePath\nL0 原始任务/派发/结果/交付证据\n+ workstation_identity\n+ assignment_contexts + memory_write_intents")]
    IDX[("派生索引库 effectiveDatabasePath.memory-index.sqlite\n校验 file identity & owner_db_uuid\nFTS5 + 只读L1派生 + L2缓存 + 向量")]
    GIT[("memoryRoot/（白盒 Markdown + 用户 Git）\nL2 语义/决策/信念 Markdown\nL3 SKILL.md & 前瞻意图\nl0/ 显式摘录 · inbox/ 待审提案区")]
  end

  DF -->|"预览(直读磁盘+previewDigest)"| API
  MC -->|"写前意图日志 + OCC原子写入"| API
  API --> CC
  CC --> RET
  RET --> IDX
  CC -->|"严格核对直读源文件"| GIT
  DF -->|"提交派发(版本化入口同事务冻结)"| DR
  DR -->|"读写事务(优先读冻结正文)"| L0
  DR -->|"结算事件(非阻塞)"| DRM
  L0 -->|"启动/定时按task_revisions逐任务补扫"| DRM
  DRM -->|"确定性刷新 L1/FTS5"| IDX
  DRM -->|"异步写提案到 inbox/"| GIT
  MC -->|"写前意图 -> 幂等落盘 -> 回执"| GIT
```

### 派生索引库的隔离、文件身份校验与所有权门禁

1. **绑定实际打开的主库路径（解决 `pnpm dev` 串库问题）**：
   - [scripts/dev.ts](../scripts/dev.ts) 运行开发服务时会将实际主库改为 `${config.databasePath}.dev`。
   - 派生索引库**默认从实际打开的 `effectiveDatabasePath` 派生**：主库为 `:memory:` 时派生库亦为 `:memory:`；主库为文件时默认为 `${effectiveDatabasePath}.memory-index.sqlite`（开发态自动隔离为 `windrose.sqlite.dev.memory-index.sqlite`）。
   - 若用户显式配置了 `memory.indexDatabasePath`，在 `dev` 模式下强制追加 `.dev` 后缀。
2. **文件身份与所有权校验**：
   - 主库在 `workstation_identity` 持久化 `db_uuid` 与 `workstation_uuid`。文件型派生库按规范目标路径取得专用锁后执行以下检查，直至该实例关闭全部索引连接才释放。初始化、正常读写和重建使用同一把锁。`:memory:` 使用独立连接，无文件发布步骤。
   - **路径检查**：规范化目标父目录并检查目标路径和 inode，拒绝主库及其 `-wal`、`-shm`、`-journal` 边车、备份目录或 `memoryRoot` 内的路径及别名。
   - **新建**：用 `lstat` 检查目标及同名 `-wal`、`-shm`、`-journal`。目标缺失但有任一边车时拒绝发布，保留原文件供核对。目标与边车均缺失时，在同目录的独占临时目录中以 `DELETE` 日志模式建表并提交 `windrose_memory_index_meta(schema_kind, owner_db_uuid, owner_db_realpath)`，关闭临时库、确认其无边车后用 `link(tmp, target)` 独占发布；`EEXIST` 时拒绝覆盖。随后删除临时链接，打开正式库并切换 WAL，在创建索引、读取记忆或提供服务前复核 `schema_kind` 和 `owner_db_uuid`。
   - **初始化恢复**：启动只在同一初始化锁下清理与本目标关联的私有暂存目录。若中断在 `link` 后、删除临时链接前，确认两者的 `dev` 和 `ino` 相同后仅移除临时链接，保留正式文件并继续所有权校验。
   - **既有库与重建**：清理已确认的初始化残留链接后，拒绝仍有额外硬链接的正式库。持专用锁、只读核对正式库的 `schema_kind = 'windrose_memory_derived_index'` 与 `owner_db_uuid` 须与当前主库匹配。无标记（含空文件）、类型或所有权失配时拒绝可写打开和重建，保留正式库与边车供核对。全量重建暂停索引读写，在已验证的库内事务重建派生表。停机迁移后可为 UUID 匹配的索引更新旧路径记录。
   - **启动恢复**：派生索引故障时，工作台继续提供任务与普通派发，暂时停用上下文编译。派生库写锁短暂重试后仍不可用时，记忆页可在锁释放后重新打开索引。基文件损坏且存在 WAL 时，持索引锁在隔离副本中验证完整性和主库归属，保留原始索引与日志备份，用 SQLite 将 WAL 写回基文件并重建索引。恢复入口仅在本机可执行，按当前故障标识确认和重试，索引是否可用由工作台状态确认。该入口无需写入任务主库。恢复成功后在当前进程恢复记忆功能。已冻结的派发上下文仍从任务主库读取。

3. **隔离写锁竞争**：独立派生库避免 FTS5 重建或补扫引发主队列 `SQLITE_BUSY`。
4. **后台增量补扫**。定时巡检逐个解析项目的 Git 身份，在项目之间让出事件循环。后台可用设备号、inode、变更时间、修改时间和大小复用未变文件的解析结果。预览和派发确认仍直读源文件并计算内容摘要。验收覆盖巡检期间能处理其他回调、未改动文件无正文读取，以及等长且保留修改时间的外部编辑仍能立即使确认摘要失效。

---

## 四、四层记忆数据架构

### L0：原始证据层（Evidence Plane）

- **主数据**：直接复用主库的 `tasks`、`assignments`、`results`、`assignment_metrics`。
- **保留既有 diff 生命周期**：[workstation-follow-up-plan.md](workstation-follow-up-plan.md#3-让交接材料稍后仍可选用) 规定 Codex 差异候选须显式开启采集，且仅保留 7 天、每机最多 128 组。只有经用户通过 `POST /api/memory/evidence/clip` 明确选中的摘录才写入 `memoryRoot/l0/external.jsonl`。每行含 `clipId`、`sourceWorkstationUuid`、`operationId`、`contentSha256`、`trust`、`createdAt` 和 `content`。`operationId` 按所属主库的 `(actor, requestId)` 唯一确定。
- **跨工作机证据引用 URI**：所有写入 `memoryRoot` 的 `evidence_refs` 强制使用主库持久化的全局唯一 UUIDv4 `workstationUuid`（远端入口实例名等展示别名独立存储于本机/映射表，不充当全局身份）：
  - `wr://<workstationUuid>/task/<taskId>/assignment/<assignmentId>`
  - `wr://<workstationUuid>/result/<resultId>#chars=<start>-<end>`
  - `wr://note/<clipId>`（存放在共享 `memoryRoot/l0/external.jsonl` 中的显式摘录）

### L1：工作记忆与任务状态层（只读自动派生视图）

按 `taskId` 锚定，作为**纯只读自动派生视图**保存在派生索引库的 `task_working_state` 表中。严格区分不同执行终态，**绝不把 `needs_check`（可能仍在运行）或排队取消（`cancelled_at IS NOT NULL`，从未执行）归为失败尝试**：

```ts
export type TaskWorkingState = {
  taskId: string;
  projectId: string;
  objective: string;
  reportedDelivery: Array<{        // 工具报告的有界交付观察（非独立复跑验证）
    assignmentId: string;
    toolId: string;
    files: string[];
    tests: Array<{ label: string; status: "completed" | "failed"; exitCode?: number }>;
    truncated: boolean;            // 保留 delivery_evidence.truncated 截断标记
    evidenceRef: string;
    recordedAt: string;
  }>;
  failedAttempts: Array<{          // 仅收录已确认失败（state === "failed"）
    assignmentId: string;
    toolId: string;
    failureStage: string | null;
    summary: string;
    error: string | null;
    evidenceRef: string;
  }>;
  interruptedAttempts: Array<{     // 仅收录已启动后被中断或核对释放（state === "interrupted" && cancelled_at === null）
    assignmentId: string;
    toolId: string;
    summary: string;
    error: string | null;
    resolution: string | null;
    evidenceRef: string;
  }>;
  pendingVerification: Array<{     // 单独记录 state === "needs_check"（可能仍在运行，不可假设已失败或已停止）
    assignmentId: string;
    toolId: string;
    summary: string;
    error: string | null;
    evidenceRef: string;
  }>;
  // 排队取消（state === "interrupted" && cancelled_at !== null）从未启动，不计入以上列表。
  lastAssignmentId: string;
  updatedAt: string;
};
```

> **证据强度区分**：[delivery-evidence.ts](../src/tools/delivery-evidence.ts) 采集的 `delivery_evidence` 可能截断、测试条目可能缺少 `exitCode`，且由工具自行上报而非 Windrose 独立复验。L1 渲染进上下文时明确标注为「工具报告的近期变更与测试（可能截断）」，并将 `pendingVerification` 明确标注为「状态待核对，切勿假定已停止或失败」。

### L2：语义、信念与双时态图谱层（白盒 Markdown + Git）

在 `memoryRoot`（默认 `~/.windrose/memory`）维护用户自主管理的本地 Git 仓库：

```text
<memoryRoot>/
├── .git/                           # 由用户自行管理 commit/push/pull；Windrose 仅以 --no-optional-locks 只读查看
├── system/                         # 全局静态前缀（跨项目、跨工作机共享）
│   ├── USER.md                     # 个人铁律（仅人工编辑/批准，永不自动覆写）
│   ├── PREFERENCES.md              # 全局风格与协作偏好
│   └── GLOSSARY.md                 # 个人术语、项目代号与缩写表
├── projects/
│   └── <projectKey>/               # 防分隔符碰撞规范键（见下方规则与完整身份核对）
│       ├── project.meta.json       # 完整规范身份（canonicalOriginUrl 或 workstationUuid+projectId）
│       ├── CONVENTIONS.md          # 私有项目公约、常用命令（静态前缀）
│       ├── decisions/              # 双时态技术决策（ADR 风格）
│       ├── facts/                  # 环境事实、踩坑记录（Pitfalls）
│       └── relations.yaml          # 轻量实体关系边（Phase 3 启用图扩展）
├── skills/                         # L3 程序性技能
│   └── <skill-slug>/
│       └── SKILL.md
├── intentions/                     # L3 前瞻意图（Pro-Memory）
│   └── active.yaml
├── l0/
│   └── external.jsonl              # 仅存用户选中的摘录，按来源工作机与操作身份幂等
└── inbox/                          # 来源工作机审批，其他同步副本可查看
    └── <proposal-id>.json
```

**防分隔符碰撞的规范 `projectKey` 与完整身份核对**（分隔符 `~` 严禁出现在任意子段中，兼顾跨平台目录安全与可读性）：
1. **显式共享 `memoryKey`**：`shared~<validatedSlug>`（仅允许 `^[a-z0-9._-]{1,64}$`，多机显式配置相同值才共享）；
2. **含 `origin` 的 Git 仓库**：`git~<safeSlug>~<sha256_12(canonicalOriginUrl)>`。以规范化仓库地址计算键与元数据；认证信息（如 HTTPS 用户凭据）、查询参数及片段不得进入同步文件。遇到无法可靠分离认证信息与仓库身份的地址，要求显式 `memoryKey`。
3. **非 Git 目录或无 `origin` 的 Git 仓库**：`local~<workstationUuid>~<sha256_16(projectId)>`（定长 UUIDv4 + 定长 `projectId` 摘要，消除跨工作机与分隔符拼接歧义）。
4. **完整规范身份核对**：
   - **尚未建目录的项目**：若 `projects/<projectKey>/` 尚不存在（且无技能/意图声明引用该 `project:<projectKey>`），视同该项目暂无项目级记忆，正常降级为仅使用全局 `system/` 记忆与 L1 状态，绝不阻塞派发。
   - **已有项目目录与脚手架**：Phase 0 提供轻量离线脚手架命令 `pnpm run memory:init [-- --project <projectId>]`，一键生成合法的 `system/USER.md`、`projects/<projectKey>/project.meta.json`（记录 `{ kind, canonicalOriginUrl?, workstationUuid?, projectId?, memoryKey? }`）与 `CONVENTIONS.md` 供用户编辑；Phase 2 起服务端在首次写入该项目条目前原子创建该元数据。项目范围的读写、检索和 Pin 均先核对 `project.meta.json`（含 `skills/` 或 `intentions/` 中声明的项目级条目）；已存在项目目录但元数据缺失、损坏或身份失配时拒绝使用该项目范围。

**L2 单条记忆 YAML Frontmatter 规范（双时态 + 信念度 + 来源信任）**：

```yaml
---
id: mem_01jex8k9m2
kind: decision            # iron_rule | decision | pitfall | fact | preference
scope: project:git~github.com-owner-windrose~9f3a1c8e2b4d
status: active            # active | superseded | archived
superseded_by: null       # 新决策推翻旧决策时指向新 id，做逻辑失效而非物理删除
valid_from: 2026-12-04T14:00:00Z
valid_until: null         # 逻辑失效时间戳（半开区间 [valid_from, valid_until)）
confidence: 0.95          # 0.0–1.0；user_explicit 默认 1.0，推测偏好 <= 0.7
trust: user_explicit      # user_explicit | local_code | tool_output | external_web
evidence_refs:
  - wr://550e8400-e29b-41d4-a716-446655440000/task/abc/assignment/def
paths:
  - src/server/storage/sqlite.ts
  - src/server/store.ts
entities:
  - sqlite
  - dispatch-queue
tags:
  - architecture
  - storage
---
派生记忆索引校验文件身份与主库所有权，不存放人工修正的唯一副本，支持随时删库无损重建。
```

### L3：程序性技能与前瞻意图层

- **程序性技能（`skills/<slug>/SKILL.md`）**：Frontmatter 包含 `name`、`description`、`scope`（`global` 或 `project:<projectKey>`）、`status`、`valid_from`、`valid_until`、`triggers`（关键词、路径 glob、适用工具列表）、`max_tokens` 与 `evidence_refs`；正文记录可复用的 SOP 与验证命令。
- **前瞻意图（`intentions/active.yaml`）**：记录 `(id, intent, scope, trigger: { type: project_open | file_touch | keyword | after_date, value }, evidence_refs, status, valid_from, valid_until)`。起止时间为 UTC 时间戳或 `null`，为空表示对应端无限制，旧条目缺省为 `null`。有效期和触发条件均满足时才提示。

---

## 五、三大核心引擎设计

### 1. 写入整理、逐任务补扫、写前意图日志与后台“做梦”

- **读写解耦 + 按任务比对 `task_revisions` 补扫**：
  - 热路径：在 `dispatch-runtime.ts` 的 `store.succeed()` 与 `store.fail()` 完成后发轻量内存事件触发异步更新，绝不阻塞调度与前端事件流。
  - **逐任务差集补扫**：派生索引库维护 `indexed_task_revisions(task_id PRIMARY KEY, revision INTEGER NOT NULL)`，在**服务启动恢复后**与**定时低频巡检**时直接将主库 `tasks LEFT JOIN task_revisions` 与 `indexed_task_revisions` 做逐任务差集对账，只重算 `revision` 变化、缺失或已删除的任务，完整覆盖进程崩溃、排队取消（`cancelQueued`）、人工核对（`resolve`）与启动恢复（`recover`）。
- **记忆目录写入所有权与外部编辑（写入契约于 Phase 2 启用，Phase 0–1 仅只读）**：
  - 每个物理 `memoryRoot` 只允许一个 `db_uuid` 写入。规范化根路径后，在该根目录的 `.windrose-local/` 内持有[跨进程锁](../src/process-lock.ts)，读取或原子初始化本地所有权标记。`memory.readOnly` 默认为 `false`（Phase 0–1 阶段服务端尚未提供写入口，视同只读），启用记忆且以可写模式打开时才可初始化标记。其他主库须显式设置 `memory.readOnly: true`，写请求在预留意图前拒绝。若 `memoryRoot` 已是 Git 仓库，锁文件和标记通过本地 `.git/info/exclude` 保留在工作机（尚未 `git init` 时跳过写入，待检测到 `.git` 后再补写并核对未被跟踪）；已被 Git 跟踪的状态文件须先修正配置。各机器使用独立 Git 签出，`pnpm dev` 默认使用 `${root}.dev`。
  - 权威写入持有根锁直到本次文件操作与回执完成。启动先校验所有权，再恢复本库待办；根归属失配的意图禁止重放。本机和远端请求均由该根的权威主库执行。只读方可维护自己的派生索引。
  - 严格预览与提交读取实际文件，核对正文摘要并用当前内容重新验证作用域与有效期。覆盖前核对 ETag，并在本地 `var/memory-backups/` 保留有界旧副本。独立编辑器或 Git 写操作可能忽略根锁，备份仅保留 Windrose 已观测到的版本；备份后、原子替换前抢写的外部版本仍可能丢失。
- **文件副作用的写前意图与结清（Phase 2 随写盘能力一同落地）**：
  - `memory_write_intents` 以 `(actor, request_id)` 为主键，保存 `request_digest`、操作类型、根身份、资源键、预期内容摘要、待写 UTF-8 正文和预定响应。状态为 `pending`、`applying`、`needs_review`、`completed` 或 `conflict`。持久预留表对规范目标路径、摘录文件或提案 ID 加唯一约束；批准同时预留提案与其目标文件。`pending`、`applying`、`needs_review` 保留资源预留。
  - `command()` 和记忆写接口共用幂等键命名空间。新请求或重试先在主库事务内查最终回执和意图；同键异摘要返回 `409`。在根锁内重新确认回执、意图和所有权，再执行下列步骤。写主库事务只包数据库操作，根锁覆盖各阶段之间的间隔。
    1. **Phase A**：在校验 `expectedEtag`、提案范围和来源、现有决定及预留后，持久化完整正文、确定性结果和所有预留，提交 `pending`。源 diff 到期或提案已删后，恢复使用这些数据。
    2. **Phase B**：在首个目标文件变更前持久化 `applying`。`pending` 阶段复核目标版本；批准同时复核提案版本与目标 ETag。批准按原子写目标、移除原提案的顺序完成，驳回只移除此意图所核对的原提案。恢复使用磁盘内容及持久化的预期目标核对效果。若同一 `proposalId` 的文件内容已变化，保留该文件并转入核对。
       - 摘录按 `(sourceWorkstationUuid, operationId)` 查找。已存在时核对完整记录，回执返回实际记录的 `clipId`；同身份携带不同内容时终止自动应用并报告冲突。追加采用验证现有 JSONL 后在同目录写全量临时文件，再原子替换，异常尾行保留并交人工核对。
       - 确认操作从未执行且前置条件已失效时，事务内保存稳定的 `409 MEMORY_FILE_CONFLICT` 回执、置 `conflict` 并释放预留。暂时性 I/O 失败保留意图供重试。已经开始落盘但结果无法核对时，置 `needs_review`；重试返回同一待核对标识，保留文件和预留，停止自动写入。
    3. **Phase C**：确认所有文件效果后，在同事务写入最终回执、必要的 `memory_inbox_decisions(proposal_id, decision, request_id, decided_at)`、`completed` 状态，释放预留并清除待写正文。同键并发重放返回已经存在的最终回执。
  - **人工结清**：持根锁重新核对当前文件和可用备份。操作者确认全部效果已落盘时，按 Phase C 结清；确认无需再应用且保留当前文件时，为原请求持久化冲突回执并释放预留。提案结清时在同事务登记唯一终态：可确认的批准或驳回照实记录，无法确认且操作者决定保留现状时登记 `abandoned`，禁止再次决定同一提案。结清操作与原请求的最终回执同事务记录，使用独立幂等键，不重新执行原写入。
- **后台 Dreaming 管道（Phase 2）**：
  - 空闲触发（`dispatch.assignments.size === 0` 超过 `idleMinutes`）或手动触发，通过 OpenAI-compatible HTTP 接口调用轻量/本地模型。
  - 提案在来源主库控制的 `memoryRoot/inbox/` 原子创建，带不可变 `proposalId` 与 `sourceWorkstationUuid`。同步副本只读展示提案，可跳转到来源工作机审批；在远端尚未 `git pull` 前，同步副本可能短暂继续展示已审批提案，跳转至来源工作机后按 `memory_inbox_decisions` 明确提示已处理（良性最终一致性）。审批 API 校验本机身份与来源一致；来源离线时保留待审状态。模型产出等待人工处理，受 `trust` 来源级别约束。后台流程不得静默覆写 `system/USER.md` 或 `CONVENTIONS.md`，不得自动晋升为 `iron_rule`。

### 2. 上下文编译器（Context Compiler）

替代 [store.ts](../src/server/store.ts) 中简单的字符串拼接，演进为统一的 `ContextCompiler`：

- **版本化派发入口与四种编译模式**：
  - 凡携带 `context`（启用自动装配或显式覆盖）的派发请求，统一使用旧版工作机不识别的**版本化入口**（见第 7.3 节），旧路径继续服务不含 `context` 的纯派发请求并保持完全兼容：
    - **新开会话**（`POST /api/tasks/context` 无 `sessionId`，或 `POST /api/tasks/:id/assignments/context` 无来源）：完整两段式装配（静态前缀 + 动态记忆预算区 + 原始目标与本次指令）。
    - **结果交接**（`/assignments/context`、`/assignments/excerpt/context`、`/assignments/material/context` 且带 `sourceResultId`）：完整两段式装配 + 保留既有 [handoff.ts](../src/handoff.ts) 格式的原始目标、用户选定前次结果/选段、固定材料与本次指令。
    - **原生续聊**（`/tasks/context` 带 `sessionId`、`/assignments/context` 带 `sessionId`/`resumeFromAssignmentId`、`/assignments/recent/context`）与**分叉**（`/assignments/fork/context`）：默认进入**增量模式（Delta Mode）**，不重复注入静态前缀与历史记忆；仅当用户在 Context Inspector 中显式 Pin 了有效的新增记忆时，附加简短 `[增量上下文更新]` 块。
  - **续聊旧记忆失效提示**：若本会话曾挂载的记忆后续被标为过时（`superseded`）或过期，Context Inspector 明确提示「原生会话历史中仍可能残留该条旧结论，建议在本次指令中显式纠偏或使用结果交接新开会话」。
- **执行器输入契约与持久化发送审计**：
  - [dispatch-runtime.ts](../src/server/dispatch-runtime.ts) 在执行**所有模式**（包括续聊与分叉）时，一律优先读取并发送 `assignment_contexts.compiled_prompt`；仅对历史无快照的旧派发回退至旧逻辑（`resume ? assignment.instruction : store.prompt(...)`）。
  - `assignment_contexts` 持久化不可删除的 `prompt_attempted_at`（在 `onPromptAttempt` 写入）与 `delivered_at`（在 `store.succeed` 写入），`fail()`、`resolve()`、`recover()` **绝不清理**这两个字段。历史审计严格按持久证据投影，绝不借 `needs_check` 或临时检查点猜测：
    - `delivered_at IS NOT NULL` → **「已确认交付」**；
    - `prompt_attempted_at IS NOT NULL` → **「已尝试发送」**；
    - `prompt_attempted_at IS NULL` 且明确处于发送前（`state IN ('queued', 'starting')`、排队取消 `cancelled_at IS NOT NULL`，或 `failure_stage IN ('starting', 'creating_session', 'resuming_session', 'configuring_session')`）→ **「已冻结（未发送）」**；
    - 其他缺少发送证据的情形（如崩溃发生在发送边界附近或历史旧记录）→ **「发送状态未知」**。
- **严格的预算裁剪与既有 128 KiB 契约兼容**：
  - **保留既有 128 KiB 适用范围**：[store.ts](../src/server/store.ts) 中 `handoffMaterialByteLimit`（32 KiB）与 `handoffPromptByteLimit`（128 KiB）**仅作用于含固定材料（`materialText`）的交接**；普通无固定材料的结果交接继续保留既有行为，不做破坏性限长收紧。
  - **受保护区（绝不裁剪）**：原始目标（`objective`）、用户选定的前次结果/选段、固定交接材料与本次指令。
  - **可裁剪区（仅限自动追加的记忆）**：静态前缀与自动召回的 L1/L2/L3 记忆受独立 `memoryTokenBudget`（默认 `8,000` tokens）约束；在含固定材料的交接场景下，额外约束“用户固定材料交接正文 + 自动记忆”不得突破 128 KiB，余量不足时自动压缩或静默自动记忆，绝不导致原本合法的用户交接派发失败。
- **两段式装配与方言后端**：
  - **Pass 1（静态可缓存前缀）**：按确定顺序拼装 `system/USER.md` → `projects/<projectKey>/CONVENTIONS.md` →（仅当目标 `toolId` 显式列于 `injectRepoAgentsMdTools` 且项目根目录存在 `AGENTS.md` 时按需挂载）→ `system/GLOSSARY.md`。
  - **Pass 2（动态记忆预算区）**：按优先级配额装配 L1 只读状态（25%）→ L2 有效决策与踩坑（45%）→ L3 匹配技能与意图（30%，技能最多 1–2 个）。
  - **`codex` 方言**：紧凑结构化标签（`<user_rules>`、`<project_conventions>`、`<task_state>`、`<relevant_decisions>`、`<active_skills>`、`<instruction>`），优先保留文件路径、硬约束、失败尝试与测试命令。
  - **`hermes` / `deepseek` / `antigravity` 方言**：清晰分节 Markdown，保留决策背景、评审维度与可溯源的跨机 L0 证据编号。
- **预览摘要强绑定与幂等回执顺序**：
  - 经 Context Inspector 预览确认的派发请求**必带 `previewDigest`**（覆盖直读磁盘编译后的最终正文摘要），提交入队时直读磁盘重新编译并核对摘要，不一致返回 `409 CONTEXT_PREVIEW_STALE` 要求刷新确认。
  - 未打开预览的快捷直发允许不带 `previewDigest`，直接按当前磁盘最新记忆编译并冻结入队。若项目尚无记忆目录则平滑仅用全局/L1；若已有项目目录但 `project.meta.json` 缺失、损坏或身份失配，预览接口返回明确诊断并跳过该项目作用域，直发请求若显式 Pin 了异常项目条目直接返 `422` 拒绝，未 Pin 则绝不混入错配记忆——跳过该项目作用域并在冻结的 `ContextManifest` 中记录告警原因。
  - 事务内**始终先校验 `command_receipts`**：同键同请求摘要直接返回原回执，确保已受理请求在断线重放时绝不因后续记忆变更而被误拒。

### 3. 混合召回与“静默门控”（Hybrid Retrieval + Silence Gate）

- **第一步：强制作用域硬过滤（Hard Scope Filter）**
  - 自动召回、预览与手动 `pinIds` **一律先硬过滤**：
    ```sql
    WHERE scope IN ('global', 'project:' || $projectKey)
    ```
  - 请求中 `pinIds` 若引用其他项目或不存在的条目，直接返回 `422` 拒绝。
- **第二步：严格双时态有效性判定（起止时间完整校验）**
  - 统一有效谓词：
    ```text
    isEffective(m, now) :=
      m.status === 'active'
      && (m.valid_from === null || m.valid_from <= now)
      && (m.valid_until === null || now < m.valid_until)
    ```
  - 尚未生效（`valid_from > now`）、已过期（`valid_until <= now`）、已替代（`superseded`）或已归档（`archived`）的条目归为**非有效项**：绝不参与召回排序，且**服务端禁止对其执行 Pin（返回 `422`）**。
- **第三步：双通道 FTS5 检索（合法语法 + 中文 2 字词完整覆盖）**
  - 英文代码符号、路径与标识符表：
    ```sql
    CREATE VIRTUAL TABLE memory_fts_code USING fts5(
      item_id UNINDEXED,
      scope UNINDEXED,
      title,
      body,
      paths,
      tokenize="unicode61 tokenchars '_-./'"
    );
    ```
  - 中文与中英混合表：使用 Node.js 26 内置 `Intl.Segmenter('zh-CN', { granularity: 'word' })` + CJK 2-gram（bigram）预处理生成空格分词文本，写入 `memory_fts_cjk`（`tokenize="unicode61"`），查询端采用相同分词器构造匹配词项。完全零原生插件，精确覆盖 2 字及以上中文词（如“主库”“回执”“续聊”）与完整代码路径。
- **第四步：多信号排序 + 静默门控**
  ```text
  score(m, q) =
      w_lex   * BM25_norm(m, q)
    + w_path  * PathAndEntityOverlap(m, q, L1)
    + w_graph * Graph1HopBoost(m, q)
    + w_rec   * exp(-lambda * age_days)
    + w_scope * ScopeBonus(project > global)   # 仅在硬过滤后的 global + current project 内部微调权重
  ```
  - 两张共享 FTS5 表用于查找候选。BM25 的语料统计只取当前可见且有效的全局与项目条目。其他项目的条目变化不影响本项目的挂载结果和预览摘要。
  - 有效候选按门控过滤：`score < silenceThreshold`（默认 `0.35`）归入 `filtered.lowRelevance[]`；`trust === 'external_web'` 归入 `filtered.untrusted[]`；超出条数或 `memoryTokenBudget` 归入 `filtered.budgetExceeded[]`。
  - 若无任何动态候选过线，保持静默，不注入边缘历史噪音。

---

## 六、前端交互设计

### 1. 上下文透视面板（Context Inspector）与降级重放保护

仅当目标工作机在 `GET /api/bootstrap` 宣告 `capabilities.contextCompiler: true` 时启用，融入 [dispatch-form.jsx](../web/src/dispatch-form.jsx) 与 [handoff-preview.jsx](../web/src/handoff-preview.jsx)：

- **派发栏轻量胶囊**：实时展示本次上下文状态（如 `上下文 · 静态 620 + 动态 3 条 (1.4k tok)` / `上下文 · 续聊增量 (0 新增)` / `上下文 · 已关闭`），平时不打断直发。面板收起时仅取胶囊所需统计，展开后才请求编译原文和确认摘要。
- **展开后的透视弹窗 / 抽屉**：
  - 自动记忆 Token 预算条（并列提示受保护的用户交接材料与指令字节数）；
  - 已挂载记忆清单：显示层级徽章、来源信任标签、Token 估算与跨机 L0 证据链接，Phase 1 支持一键 **固定（Pin）/ 本次剔除（Exclude）**，Phase 2 开放写盘后补齐 **一键标为过时（Supersede）**；
  - 续聊/分叉模式告警条：检测到本会话关联记忆已失效时，明确提醒原生会话历史中可能残留旧结论；
  - **屏蔽区明确拆分为两类**：
    - **可手动捞回（Pin）**：仅限当前作用域有效、但因 `lowRelevance`、`budgetExceeded` 或 `untrusted` 被自动拦截的条目；
    - **非有效条目（只读展示，禁止 Pin/捞回）**：尚未生效（`valid_from > now`）、已过期（`valid_until <= now`）、`superseded` 或 `archived` 的条目；
  - 最终编译原文预览：复用 `HandoffPreview` 分段浏览，用户确认后前端在提交版本化 `/context` 派发时必带本次 `previewDigest`。
- **降级场景待确认请求重放保护（对齐 [workstation-page.jsx](../web/src/workstation-page.jsx)）**：
  - 当浏览器存在指向版本化 `/context` 入口的未确认待核对请求，而目标工作机已降级（不宣告 `capabilities.contextCompiler` 或版本化入口返回 `404`）时，仅调用 `GET /api/commands/:key` 查询原回执；
  - 若原回执存在，正常恢复已受理记录；若返回 `COMMAND_RECEIPT_MISSING`，**绝不降级改发普通 POST**，而是保留草稿并提示「工作机已降级且原请求未入库，请确认是否在不带上下文的情况下重新发送」。
- **历史审计**：在 [conversation-assignment.jsx](../web/src/conversation-assignment.jsx) 派发卡片上展示该轮冻结快照，严格按持久化记录标注「已冻结（未发送）」「已尝试发送」「已确认交付」或「发送状态未知」。

### 2. 记忆中心（Memory Center）

在 [workstation-sidebar.jsx](../web/src/workstation-sidebar.jsx) 与「工具」「项目管理」并列新增「**记忆**」入口（带 Dreaming 待审数角标）：

1. **待审收件箱（Dreaming Inbox）**：对照提案和跨机 L0 证据，在来源工作机批准、编辑后批准或驳回。列表提供证据引用，展开时读取证据。同步副本展示来源及跳转链接（未 `git pull` 前短暂展示已处理提案时，跳转后按来源机决定提示「已处理」）。来源机状态查询失败时显示错误并允许重试。
2. **白盒文件浏览与编辑（L2 / L3）**：树状浏览全局与各项目记忆文件，保存时携带 `expectedEtag` 防止并发覆盖，提供基于 `git --no-optional-locks` 的只读 `status` / `diff` / `log` 视图辅助用户自主管理 Git 提交。
3. **任务工作记忆（L1 只读视图）**：分栏查看 `reportedDelivery`（附截断与退出码标识）、`failedAttempts`、`interruptedAttempts` 与 `pendingVerification`。
4. **索引与维护**：重建当前主库的派生索引、手动触发 Dreaming、查看同步状态和需要人工结清的写意图。

---

## 七、目录结构、配置、接口与回退规格

### 7.1 代码目录规划

```text
src/
├── memory/
│   ├── types.ts                  # L0/L1/L2/L3、跨机 EvidenceURI、ContextManifest 类型
│   ├── config.ts                 # memory 配置校验、workstationUuid/dbUuid 与派生库路径绑定
│   ├── project-key.ts            # 防分隔符碰撞 projectKey 编码与 project.meta.json 完整身份核对
│   ├── fs-store.ts               # 跨进程写锁、原子写入、覆盖前备份、etag、--no-optional-locks 只读 Git
│   ├── write-intent.ts           # 全局键预留、单资源互斥、持久化待写字节的三段式写前意图协议
│   ├── markdown-store.ts         # YAML Frontmatter + Markdown 解析、有效窗判定与逻辑失效
│   ├── tokenizer.ts              # Intl.Segmenter('zh-CN') + CJK 2-gram 预处理与 Token 估算
│   ├── index-db.ts               # 临时路径独占发布、文件身份防别名与 owner_db_uuid 所有权门禁
│   ├── indexer.ts                # (dev,ino,ctime,mtime,size,sha256) 增量检测、事件+逐任务补扫与安全重建
│   ├── l1-projector.ts           # 严格拆分 reportedDelivery / failed / interrupted / pendingVerification 的 L1 派生
│   ├── retriever.ts              # 作用域硬过滤 + 有效窗校验 + FTS5 混合打分 + 静默门控
│   ├── dialects.ts               # Codex vs Hermes/DeepSeek/Antigravity 方言渲染
│   ├── context-compiler.ts       # 直读磁盘核对、两段式装配、Resume/Fork 增量、受保护区不裁剪与 previewDigest
│   ├── dreamer.ts                # 后台 Dreaming 调度、防投毒提案写入 inbox/
│   ├── dreamer-runner.ts         # OpenAI-compatible HTTP 调用封装
│   └── service.ts                # 统一服务入口，接入 createApp() 与 dispatch-runtime.ts
└── server/
    └── routes/
        └── memory.ts             # Fastify 路由注册（含版本化派发与 /api/memory/*）

web/src/
├── context-inspector.jsx         # 派发栏状态胶囊与 Context Inspector 弹窗
├── memory-center.jsx             # 侧栏「记忆」中心页面
└── memory-client.js              # 前端请求封装与防抖预览 Hook
```

### 7.2 工作机配置扩展（`windrose.local.json`，完全向后兼容）

```json
{
  "memory": {
    "enabled": true,
    "root": "~/.windrose/memory",
    "readOnly": false,
    "remoteWrites": true,
    "tokenBudget": 8000,
    "silenceThreshold": 0.35,
    "injectRepoAgentsMdTools": [],
    "dreaming": {
      "enabled": false,
      "idleMinutes": 5,
      "provider": "openai-compatible",
      "baseUrl": "http://127.0.0.1:11434/v1",
      "model": "qwen2.5:14b",
      "apiKeyEnv": "WINDROSE_DREAM_API_KEY"
    }
  }
}
```

> 派生索引库默认使用 `${effectiveDatabasePath}.memory-index.sqlite`。`pnpm dev` 默认隔离主库与派生库（Phase 0–1 只读阶段可直接安全读取配置的 `memoryRoot` 便于调试；Phase 2 开放写盘后同步将可写 `memoryRoot` 默认隔离为 `${root}.dev`）。完整的索引初始化、所有权校验与工作机迁移分别见 §3、§5 和 §7.5。

### 7.3 HTTP 接口清单（同步加入 `remote-workstations.ts` 路由白名单）

| 方法与路径 | 用途 | 鉴权与写保护 |
| --- | --- | --- |
| `POST /api/tasks/context` | 携带上下文编译选项的新建任务派发（版本化入口，防旧版静默忽略） | 需 `Idempotency-Key` + 幂等回执优先 + 预览绑定 `previewDigest` |
| `POST /api/tasks/:id/assignments/context` | 携带上下文编译选项的普通续聊/结果交接/新会话派发（版本化入口） | 需 `Idempotency-Key` + 幂等回执优先 + 预览绑定 `previewDigest` |
| `POST /api/tasks/:id/assignments/recent/context` | 携带上下文编译选项的默认续聊派发（版本化入口） | 需 `Idempotency-Key` + `expectedTaskVersion` + 预览绑定 |
| `POST /api/tasks/:id/assignments/excerpt/context` | 携带上下文编译选项的选段交接派发（版本化入口） | 需 `Idempotency-Key` + 预览绑定 |
| `POST /api/tasks/:id/assignments/material/context` | 携带上下文编译选项的固定材料交接派发（版本化入口） | 需 `Idempotency-Key` + 128 KiB 保护 + 预览绑定 |
| `POST /api/tasks/:id/assignments/fork/context` | 携带上下文编译选项的分叉派发（版本化入口） | 需 `Idempotency-Key` + 预览绑定 |
| `POST /api/context/preview` | 直读磁盘实时编译。`view: "summary"` 仅返回胶囊统计，默认返回原文、`ContextManifest` 与 `previewDigest` | `requireTrustedRead` |
| `GET /api/tasks/:id/assignments/:assignmentId/context` | 读取某条历史派发冻结的上下文快照与持久化发送审计状态 | `requireTrustedRead` |
| `GET /api/memory/overview` | 记忆根所有权、可用写能力、`workstationUuid`、待结清意图和只读 Git 状态 | `requireTrustedRead` |
| `GET /api/memory/items` | 列出/检索 L2/L3 记忆（含每条内容 `etag`） | `requireTrustedRead` |
| `POST /api/memory/items` | 【Phase 2】创建/编辑白盒 Markdown 记忆（写前意图 + `expectedEtag` + 原子写盘 + 覆盖前备份） | 需 `Idempotency-Key` + OCC + 写前意图 + 受 `remoteWrites` 约束 |
| `POST /api/memory/items/:id/supersede` | 【Phase 2】一键标为过时（写前意图 + `expectedEtag` + 写入 `valid_until` / `superseded`） | 需 `Idempotency-Key` + OCC + 写前意图 + 受 `remoteWrites` 约束 |
| `POST /api/memory/evidence/clip` | 【Phase 2】显式摘录保存至 `memoryRoot/l0/external.jsonl`（写前意图绑定请求摘要，防同键异内容与重复追加） | 需 `Idempotency-Key` + 写前意图 + 受 `remoteWrites` 约束 |
| `GET /api/memory/tasks/:taskId/state` | 只读查询任务的 L1 自动派生工作记忆 | `requireTrustedRead` |
| `GET /api/memory/inbox` | 【Phase 2】获取后台 Dreaming 待审提案（附跨机 L0 证据引用与 `expectedTargetEtag`） | `requireTrustedRead` |
| `POST /api/memory/inbox/:id/decide` | 【Phase 2】在提案来源工作机批准或驳回 | 需 `Idempotency-Key`，校验根所有权、提案来源与 `remoteWrites` |
| `POST /api/memory/write-intents/:requestId/resolve` | 【Phase 2】人工结清待核对写意图并保存原请求最终回执（按当前 `actor` + `requestId` 定位） | 需独立 `Idempotency-Key`，校验根所有权、待核对状态与 `remoteWrites` |
| `POST /api/memory/dream` | 【Phase 2】手动触发一次 Dreaming 复盘 | 需 `Idempotency-Key` + 受 `remoteWrites` 约束 |
| `POST /api/memory/reindex` | 校验所有权后全量重建当前主库对应的派生索引库 | 需 `Idempotency-Key` + 受 `remoteWrites` 约束 |

### 7.4 版本回退规格（覆盖在途队列、未结算意图与浏览器待确认请求）

1. **在途派发与未结算写意图排空**：旧版工作机无法识别 `assignment_contexts`（Phase 0–1 引入）与 `memory_write_intents`（Phase 2 引入）。回退到不支持记忆与上下文编译器的旧版前，先停止接收新派发与新记忆写入，保留在途任务处理及意图恢复、人工结清入口。结清或取消在途项后，按当前所处阶段用只读方式核对主库：

```sh
# Phase 1 回退核对（主库尚未引入 memory_write_intents）
sqlite3 -readonly /path/to/windrose.sqlite "
SELECT a.id, a.state FROM assignments a
JOIN assignment_contexts c ON c.assignment_id = a.id
WHERE a.state IN ('queued', 'starting', 'running', 'needs_check');"

# Phase 2+ 回退核对（合并核对在途上下文派发与未结清写意图）
sqlite3 -readonly /path/to/windrose.sqlite "
SELECT 'assignment_context' AS kind, a.id, a.state FROM assignments a
JOIN assignment_contexts c ON c.assignment_id = a.id
WHERE a.state IN ('queued', 'starting', 'running', 'needs_check')
UNION ALL
SELECT 'memory_write_intent' AS kind, request_id, state FROM memory_write_intents
WHERE state IN ('pending', 'applying', 'needs_review');"
```

对应查询返回零行后关闭新版服务，再切换至旧版。

2. **浏览器未入库待确认请求保护**：回退 SQL 无法看到停留在浏览器本地的待核对请求。由于带上下文的派发走独立版本化 `/context` 入口，且 `GET /api/bootstrap` 降级后不再宣告 `capabilities.contextCompiler: true`，浏览器遇到未确认的 `/context` 请求时只会向旧版查询 `GET /api/commands/:key`：
   - `/api/bootstrap` 同时报出 `workstationUuid`；浏览器新建待确认请求时保存该身份。目标仍是原工作机时，已受理的请求直接找回原回执。工作机身份变更时停止自动重放，保留草稿，由用户在新工作机重新确认。已知正处于原工作机降级且旧版本不报 UUID 时，只查原目标回执。
   - 未入库（`COMMAND_RECEIPT_MISSING`）且版本化入口返回 `404` 的请求**绝不会降级重发到普通旧接口**，前端保留草稿并提示用户重新确认是否在不带上下文的情况下发送。

---

### 7.5 工作机迁移与独立克隆

- **整机迁移**：先停用旧服务并完成一致快照，迁移保留两个 UUID 和原有项目归属。确保旧机继续停用，再在目标机器恢复。可写根沿用同一主库身份，派生库可按新路径重建。
- **独立克隆**：在源库停止接收新派发及记忆写请求、活动派发和未结清写意图均为零后，取得一致快照。复制后，在目的副本首次启动前离线运行 `pnpm run memory:rekey-workstation -- --database <目的副本路径>`。命令取得目标主库进程锁，检查 `queued`、`starting`、`running`、`needs_check` 派发和 `pending`、`applying`、`needs_review` 写意图，存在任一活动项则拒绝重签。检查通过后，在副本的同一事务内生成两个新 UUID，将已复制的命令回执和已结清写意图按源 `db_uuid` 归档，清空副本的活动回执和意图命名空间。原工作机的回执、意图与证据归属保留，副本的常规重试和 `GET /api/commands/:key` 仅使用副本的新活动命名空间。整机迁移沿用原命名空间。克隆使用独立的可写 Git 签出并新建派生库，保留显式 `memoryKey` 约定的共享记忆。历史 `local~<旧 UUID>` 与旧来源提案继续归原机，克隆不接管其审批。

---

## 八、分阶段实施与验收路线

为避免前期陷入重型写盘容错内核、尽快验证 Personal Agent 的核心体感，本路线明确切分为**只读编译闭环（Phase 0–1）**与**受控写盘 + Dreaming 闭环（Phase 2）**，完整契约不缩水但按阶段渐进落地：

### Phase 0：只读白盒底座、正确分词索引与安全防线（1–2 天）

1. 扩展 [service-config.ts](../src/server/service-config.ts) 与主库 schema，初始化 `workstation_identity`（持久 `workstation_uuid` 与 `db_uuid`）与 `assignment_contexts`（含持久 `prompt_attempted_at` / `delivered_at`）；在 [main.ts](../src/server/main.ts) 将 `memoryRoot`、派生库及其边车与初始化临时路径纳入 `isPrivateWebFile()` 守卫。
2. 实现只读版的 `project-key.ts`（含 `project.meta.json` 完整身份核对与 Git URL 凭据剥离，及离线脚手架命令 `pnpm run memory:init`）、`fs-store.ts`（直读磁盘与 `git --no-optional-locks` 只读查询）、`markdown-store.ts`（Frontmatter 解析与完整 `[valid_from, valid_until)` 有效窗校验）和 `tokenizer.ts`（`Intl.Segmenter` + CJK 2-gram）。此阶段 `memoryRoot` 由用户通过外部编辑器维护，Windrose 服务运行时不写记忆文件。
3. 实现 `index-db.ts` 与 `indexer.ts`，接入专用锁、路径防别名校验、目标边车检查、临时库 `link` 独占发布、所有权核对（拒绝接管已有空文件与异主库）、两套 FTS5 表及逐任务 `task_revisions` 补扫。
4. **验收**：`pnpm test` 覆盖已有空文件及异主库拒绝接管、目标缺失伴旧边车拒绝发布、`link` 后中断可恢复、`pnpm dev` 派生库隔离、项目完整身份校验与冲突拦截、只读 Git 不刷新 `.git/index`、等长同 `mtime` 编辑直读检出、中文二字词和完整路径检索、逐任务补扫与静态文件防泄漏。

### Phase 1：零 API 成本核心体感闭环 —— 只读 L1 + 版本化全入口 Context Compiler + Context Inspector（3–5 天）

1. 实现 `l1-projector.ts`（严格区分 `reportedDelivery`、`failedAttempts`、`interruptedAttempts`、`pendingVerification`，排除排队取消）并接入 `dispatch-runtime.ts` 结算事件与启动补扫。
2. 实现 `retriever.ts`（作用域硬过滤 + 完整有效窗校验 + 禁止 Pin 非有效条目 + FTS5 混合排序 + 静默门控）、`dialects.ts`（`codex` 与通用方言 + 默认不代注入 `AGENTS.md`）与 `context-compiler.ts`（直读磁盘核对原文、两段式装配、Resume/Fork 增量、受保护区不裁剪、含固定材料不突破 128 KiB、`previewDigest`）。
3. 注册 6 个版本化 `/context` 派发入口并统一接入 `store.createTask()` / `store.enqueue()`（先核对 `command_receipts` 再直读磁盘核对 `previewDigest`）；更新 `dispatch-runtime.ts` 让所有模式优先发送冻结正文并在 `onPromptAttempt` / `succeed` 持久写入审计时间；`GET /api/bootstrap` 宣告 `capabilities.contextCompiler: true` 与 `workstationUuid`；同步登记 [remote-workstations.ts](../src/server/remote-workstations.ts) 读与派发白名单及 `POST /api/memory/reindex` 的 `remoteWrites` 保护。
4. 在 [dispatch-form.jsx](../web/src/dispatch-form.jsx) 与 [workstation-page.jsx](../web/src/workstation-page.jsx) 实现 **Context Inspector**（胶囊摘要、自动记忆预算条、单次 Pin/Exclude、非有效条目只读禁止捞回、续聊旧记忆残留告警、原文预览与 `previewDigest` 绑定提交）及降级待确认请求保护（仅查原回执、不回退普通 POST），在派发卡片补持久化发送审计视图（含「发送状态未知」）。
5. **验收**：不配任何额外 LLM API，完成「外部编辑器维护 `USER.md` / `CONVENTIONS.md` / 决策记录 → 跨项目记忆严格隔离 → 全 6 个版本化入口执行器实际发送冻结正文（含续聊 Pin）→ 经预览请求直读磁盘核对 `previewDigest`（等长同 `mtime` 修改也能检出返 409）且同键重放优先返原回执 → 持久化审计区分发送前 `needs_check`/发送后失败/未知 → 降级后未入库 `/context` 请求拒绝静默重发并保留草稿 → 回退 SQL 排空验收」的 Node 测试与 `pnpm run test:browser` 回归。

### Phase 2：受控写盘契约 + 后台 Dreaming + Memory Center UI（5–7 天）

1. 按 §5.1 完整契约在主库加入 `memory_write_intents`、资源预留表与 `memory_inbox_decisions`，并与 `store.command()` 共用幂等键预留；落地 `memoryRoot` 单主库写所有权（`.windrose-local/` + `.git/info/exclude` + `pnpm dev` 目录隔离）、`write-intent.ts`（5 态协议、覆盖前备份至 `var/memory-backups/` 及静态文件守卫扩充）与人工结清入口 `POST /api/memory/write-intents/:requestId/resolve`。
2. 开放 `POST /api/memory/items`、`POST /api/memory/items/:id/supersede`（同步点亮 Context Inspector 的一键标为过时）、`POST /api/memory/evidence/clip` 与 `remoteWrites` 全覆盖拦截；实现 `dreamer-runner.ts`（OpenAI-compatible HTTP 接口）与 `dreamer.ts`（空闲/手动触发、水位游标、`inbox/` 提案落盘与来源工作机唯一审批）。
3. 在 [workstation-sidebar.jsx](../web/src/workstation-sidebar.jsx) 新增「记忆」导航项与 `memory-center.jsx`（待审收件箱、OCC 白盒编辑与 `--no-optional-locks` 只读 Git 视图、只读 L1 面板、显式摘录入口与待核对写意图人工结清）。
4. **验收**：覆盖异主库尝试写入同一物理根、同库同提案双键相反决定互斥、待写正文在源 diff 到期或删提案后无损恢复、落盘前冲突（409）释放预留和中途崩溃后的人工结清、跨机同键摘录去重与回执可解析、同步副本跳转来源机审批与未拉取前的已处理提示、短期 diff 候选不扩大留存契约，以及含未结清写意图的 §7.4 回退排空检查。

### Phase 3：语义向量 + 实体图谱 + 前瞻意图 & 多机克隆运维（按需演进）

1. 在派生索引库增加轻量 `Float32Array` 向量列与 RRF 混合排序（个人规模下纯 JS 内存点积即可，保持零原生插件）。
2. 启用 `relations.yaml` 1-hop 实体图谱扩展与 `intentions/active.yaml` 前瞻提醒（可复用 [push-service.ts](../src/server/push-service.ts) 做移动端到期提醒）。验收覆盖旧条目缺少有效期字段时的正常提示，以及未生效和过期条目的屏蔽。
3. 实现 §7.5 的 `pnpm run memory:rekey-workstation` 离线克隆重签命令（含活动派发与未结清写意图硬拒绝、源回执与意图归档验收）；按需在主库新增权威侧表承载任务级人工硬约束，并补齐 `memoryRoot` 跨机 Git 同步引导。

## 九、第二版契约与验收

本节补充 §4 至 §7 的 L1 归属、发送、重放和差异展示契约。历史归属未确认的记忆原样保留；神经网络语义模型暂不接入，现阶段采用 **Dreaming 写时语义扩展（路线 C）**：复盘提炼提案时同步生成经白盒清洗的中英双语 `paths`、`entities` 与 `tags` 写入 Frontmatter。提案的 `paths` 仅采纳其引用证据的 `files` 列表中的项目相对路径。检索侧结合词边界敏感的 `tags` 匹配、路径和实体加权与双通道 FTS5，在检索时无需调用模型，支持跨语言与同义词召回。

1. **项目上下文的实际发送边界**。编译时冻结项目身份，领取派发时提前核验。执行器完成工具会话创建、恢复和设置后，在实际发送 `session/prompt` 前同步再次核验身份，成功后才记录 `prompt_attempted_at`。证据采纳在交付时独立核验。验收在真实 ACP 会话初始化等待期间改变项目归属，工具必须收到零次 `session/prompt`，发送时间为空，冻结原文仍可读，审计为「已冻结（未发送）」。
   - **L1 自动挂载逐条核验历史归属**。保留已有任务和只读 L1 视图，编译时用派发当时留下的可信项目身份筛选各类 L1 观察。身份匹配当前项目的观察可挂载，其他项目或缺少证明的观察仅供查阅。验收覆盖同一任务换仓后再编译、各类观察的归属、当前仓新观察可用，以及重启重建前后的预览、冻结正文和实际工具请求。
2. **已知工作机身份使用专用入口**。附带已知 UUID 的普通派发、截图上传与相应回执走旧版无法识别的路径，由目标服务在副作用前核验 UUID。工作机关闭记忆时仍按该规则绑定。版本化上下文与记忆写入口继续拒绝工作机身份变化。专用入口不可用时保留原请求与草稿，允许仅查原回执。原请求缺少已知身份、当前工作机却报告 UUID 时，只查原回执，缺回执则保留草稿供用户重新确认。只有用户对当前不报 UUID 的旧工作机明确同意普通派发后，才另用新键发起普通请求。验收覆盖首次打开已关闭记忆的工作机、已有 UUID 目标在 bootstrap 后被 `7794f09` 或等效旧服务替换、旧机断线后同地址换机，以及本机远端中继保持专用入口。
3. **未预留写入的确定拒绝由主库结清**。在原工作机用同一 actor、幂等键和请求摘要事务内重新核对回执与意图。明确的请求或来源校验拒绝（含确认缺少提案）在两者均不存在时记为稳定回执，保持短期候选正文原有保留期限。浏览器以权威终态移除待核对记录。只有回执不存在时保留未知状态。刷新后支持原键恢复短期差异摘录，仅需保存引用标识。没有足够重试信息时，允许用户显式要求终止，服务端原子地先核对在途意图与既有回执。`GET /api/memory/write-receipts` 通过查询参数接收 `requestId` 和 `digest`，`POST /api/memory/write-receipts/abandon` 通过 JSON 接收同样字段。两者都要求原工作机 UUID。验收覆盖候选到期、原请求已入库、原请求迟到、刷新与工作机切换。
4. **Git 差异核验与展示复用同一文件版本**。在 HEAD、暂存和工作区各自捕获每个路径的内容与文件模式，授权与渲染复用同一版本。外部工作区按单文件捕获。保留可见文件的补丁空白、末行和纯模式变化。有界输出达到限制时标记不完整。验收覆盖工作区元数据在读取间替换、纯模式变更、末行空格、CRLF，以及未授权两侧均不展示。

## 十、旧记忆迁移第二版契约

只读盘点、逐条认领、原件保留和人工确认继续适用。以下规则替代旧迁移的路径认领和恢复校验。

1. **认领与批间引用**。将旧项目键、明确的源 ID 或固定单例位置、已知路径、目的项目键、实际目标 ID 和路径写入原回执。移动文件但保留明确的源 ID 时沿用原认领。同一已认领路径出现新的源 ID 时进入核对。依赖路径生成 ID 的条目，需用文件实体和已确认正文证明原件仍在原处。只有路径的历史回执继续约束原路径，无法可靠识别的改名交人工核对。已完成、在途及人工保留现状的记录继续约束认领。同目标的 `superseded_by` 优先使用本批映射，其次使用已完成且经校验的目标映射。缺少可靠映射或存在同名异物时报告冲突。验收覆盖源文件改名、原路径更换 ID 或出现同名占位、旧回执升级和分批迁移引用。
2. **确认与中断恢复**。摘要绑定数据库、工作机、当前项目身份和物理记忆根。已登记的根核对 `rootUuid`，未登记但可只读读取的根使用目录实体身份，并在持锁后建立根归属。确认与回执都须在同一根使用。CLI 重放与服务恢复同步核验持久计划的项目身份、可见 ID、替代引用和登记效果，按保存的结果字节识别本次已经发布的文件。出现新冲突时进入待核对。缺少安全恢复所需数据的历史在途意图保留，交人工处理。验收覆盖同路径换签出、半写后换仓或添加相同 ID、服务启动恢复及无外部变更时的幂等续写。
3. **项目注册与作用域**。仅在注册不会顺带激活未选条目时创建目标元数据。意图与 Markdown 双向核对可见 ID 冲突，全局条目与当前项目作用域一起校验。常规编辑与标记过时按作用域和 ID 定位，保留整文件 ETag。文件含未登记旧项目时，只能按条保存。验收覆盖认领前后的可召回集合、两种创建顺序、跨项目同名条目，以及保留旧条目时的正常编辑和过时操作。
4. **有界读取**。盘点和预览先识别相关元数据，再读取需要比较或写入的正文。确认摘要绑定参与决定的内容和相关 ID 集合，无关正文变化可沿用原确认。证据同一结果的多个范围复用有界正文读取。验收覆盖无关正文超过 32 MiB 时仍可盘点与预览、无关编辑与新碰撞分别触发正确行为，以及重复证据的实际读取次数。
