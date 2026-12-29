# Windrose 记忆模块重设计方案

V5 · 2026-12-29。本方案取代 [dreaming-proposal-review-plan.md](dreaming-proposal-review-plan.md) 与 [dreaming-auto-approve-plan.md](dreaming-auto-approve-plan.md)，并对 [memory-context-plan.md](memory-context-plan.md) 的存储、整编、索引、召回与界面做彻底减法。

V5 修订要点（依据对源码、已安装适配器与本机主库的复核）：
- **信号不丢**：消费结果时带上同任务内此前无结果派发的用户指令；每批事件减至 6 条；迁移游标从旧 Dreamer 的进度接续。
- **信任边界**：排除个人助理任务；全局 `observed-preferences.md` 只以用户原话为依据，项目特有约定留在项目内；自动生成内容统一标注「仅供参考」。
- **撤回语义**：文件最新变更才叫「撤销」，更早记录明确显示为「恢复到此次变更前」及将覆盖的更新次数。
- **MCP 免审批**：识别点移到 `acp-v2.ts` 的 `_meta` 检查之前；更正协议现状（Claude、Codex 走 v2，Antigravity 走 v1）。
- **其他**：`INDEX.md` 上限调为 2,000 tokens；PA 读取支持续页；保留记忆根 `dbUuid` 归属检查；备份移出记忆根；补齐清理与测试清单。

沿用 V4 的取舍：两步定向整编、无独立派生索引库、单表 `memory_changelog`、`USER.md` 仅人工编辑、`notice` 模式不接入记忆。

---

## 0. 为什么重做与已定决策

### 现状痛点（基于本机实测数据）

1. **写入端过度防御，人被迫当档案审批员**：本机决策表累计人工审批 133 次（批准 121、驳回 12，采纳率 91.0%，其中含 24 次轨迹偏好），收件箱仍有 161 个未决文件（含 56 条偏好，其中 53 条来自纠偏提取；108 条已有审核记录；2026-12-29 快照，旧 Dreamer 运行期间仍会增长）。二审 + 9 道自动准入门禁把大量正常条目（含 Windrose 自身「审批/权限/验收」功能词）拦回人工，且每次操作弹确认框。
2. **存储端只增不改，碎片与过期快照越滚越多**：每次任务吐出孤立的 `facts/dream-<hash>.md`，从不合并更新旧认知，大量“审查时改动尚未提交”“独立分支刚开始”的短命状态混进长期库。
3. **召回端盲塞噪声，完全感受不到记忆存在**：静态规则层为 0 token；每次派发靠高频词（“项目”“确认”）盲捞 3–14 篇正文塞进 prompt（例如讨论“记忆模块”时开场塞入 13 条无关的目录重绑/分叉笔记），Coding Agent 自动忽略；最需要长期记忆的 PA 反而未接入记忆。
4. **模块本身严重膨胀**：`src/memory/` 连测试已达 13,500+ 行，维护着独立的派生索引库、写前意图对账、硬链接恢复与配额账本。

### 记忆的定位

记忆不是手写死的静态规则书，也不是代码库的二手摘要（Coding Agent 读源码和 `git log` 更准）。记忆承担的是**活的、随经历自然演化与遗忘的跨任务/跨工具共同上下文**：

- **你的尺度与习惯（判断/偏好）**：从持续协作与纠偏中校准出来的工程品位（如拒绝过度设计、拒绝过度防御）、具体反例与协作偏好；
- **代码里看不出来的经验（事实/经历）**：环境/模型/测试暗坑、被否决过的技术路线与原因、跨模块取舍演进；
- **当下进行中的脉络（活跃主线）**：跨任务、跨工具（Claude / Codex / Antigravity / PA）的活跃工作，推进完即自动消化或淡出。

### 已定决策

1. **彻底取消事前审批收件箱**：改为后台静默整编（`ADD / UPDATE / DELETE / NOOP`）+ 人工主权文件只读保护 + 事后动态流一键撤销或恢复旧版本。
2. **一步到位挂 ACP 只读 MCP**：开场只喂极薄的总索引，细节由 Coding Agent 通过只读 MCP 按需查读；PA 通过原生工具读写并综合归纳记忆。
3. **直接果断删减**：删除提案收件箱、二审建议、二次复审、9 道自动准入门禁、配额账本、写前意图对账与独立派生索引库，不做旧兼容。

---

## 1. 总体架构与白盒文件模型

```mermaid
flowchart LR
  subgraph L0["原始原料（已有，不可变）"]
    DB[("windrose.sqlite\n任务交付 / 审稿返工 / 用户纠偏")]
    USR["用户显式指令\n（PA memoryNote 或 UI 直接编辑）"]
  end

  subgraph BG["后台整编器（单循环，闲时按项目跑）"]
    S1["Step 1 定向定位\n增量信号 + INDEX.md -> 受影响文件(0-3)"]
    S2["Step 2 定向刷新\n读原文 + 记录哈希 -> ADD/UPDATE/DELETE\n写前比对哈希 -> 落盘 + 记 changelog\n程序重建 INDEX.md"]
    S1 -->|"有受影响目标"| S2
  end

  subgraph STORE["白盒记忆库（~/.windrose/memory，直读磁盘）"]
    RULE["system/USER.md（纯人工主权区）\n铁律 / 工程尺度 / 核心偏好\n后台与 PA 均不可写"]
    OBS["system/observed-preferences.md\n演化中的习惯与反例（含触发次数）"]
    IDX["projects/&lt;key&gt;/INDEX.md\n程序生成的项目记忆地图（≤2000 tokens）"]
    TOPICS["projects/&lt;key&gt;/\nactive-threads.md · gotchas.md\ntopics/*.md（≤30 篇，原地演化）"]
  end

  subgraph USE["精准消费（宁缺毋滥）"]
    CA["Coding Agent 派发\n开场：USER + 观察偏好 + INDEX\n细节：ACP 只读 MCP 按需查读"]
    REV["独立审稿\nUSER + 观察偏好 + gotchas + 只读 MCP"]
    PA["Personal Agent（PA）\n常驻：USER（规则）+ 活跃项目 INDEX/主线\n原生工具：memoryRead(并发) / Search / Note\n+ Reflect 综合归纳引导"]
  end

  DB --> S1
  USR --> STORE
  S2 --> OBS & TOPICS
  TOPICS -->|"程序扫描标题与摘要"| IDX
  RULE & OBS --> CA & REV & PA
  IDX --> CA & PA
  TOPICS -.->|"按需读取"| CA & REV & PA
```

### 目录与文件约定

```text
~/.windrose/memory/
├── system/
│   ├── USER.md                    # 纯人工主权：个人铁律、工程尺度、反过度设计原则（仅 UI/本地编辑器可改）
│   └── observed-preferences.md    # 后台/PA 维护的跨项目习惯与反例（≤40 行，含次数与日期；只以用户原话为依据）
└── projects/
    └── <projectKey>/
        ├── project.meta.json      # 保留现有规范项目身份核对
        ├── INDEX.md               # 程序自动生成的只读总地图（不让模型编辑）
        ├── active-threads.md      # 近期活跃主线（滚动窗口，合入/完成后移除或归入主题页）
        ├── gotchas.md             # 环境、模型、测试、工具暗坑，以及「项目约定」小节（仅本项目适用的用户偏好）
        └── topics/
            ├── memory-module.md   # 按模块/主题维护的活档案（关键取舍、否决路线、现状）
            ├── session-fork.md
            └── ...
```

### 旧文件类型的明确处置

不在上述结构中的 V1 资产统一收口，不长期并存：
- `system/PREFERENCES.md`：属于用户手写内容，迁移时原文并入 `system/USER.md`，下线原文件。
- `projects/<key>/CONVENTIONS.md`：由 `gotchas.md` + `topics/`（及仓库自身 `AGENTS.md`）承接；迁移时如有非空内容则并入对应项目记忆，下线原文件。
- `system/GLOSSARY.md`、`skills/`、`intentions/active.yaml`、`l0/external.jsonl`、`projects/<key>/relations.yaml`：**一并下线删除**（迁移脚本检测到非空旧文件时保留在备份目录并在报告中提醒）。

### 文件格式与 `INDEX.md` 自动生成规则

- **纯可读 Markdown**，取消冗长 YAML Frontmatter（不再维护 `superseded_by` / `valid_until` / `confidence` / `trust` / `admitted_by` / `admitted_model`）。
- **事实/经历与判断/偏好格式分离**：
  - `topics/<slug>.md` 记录事实、取舍与踩坑，约定头部两行供程序抽索引（单篇建议 ≤ 200 行，单项目 ≤ 30 篇）：
    ```markdown
    # 记忆模块架构演进
    > 摘要：取消审批收件箱，改为后台主题整编 + ACP 只读 MCP 按需查读。（更新：2026-12-29）
    ```
    摘要不超过 40 字，超出时由 `index-builder` 截断。
  - `system/observed-preferences.md` 记录演化中的用户偏好，通过整编器 Prompt 约定每条附具体反例、触发次数与最近日期（总计 ≤ 40 行，**不做脆弱的正则解析，完全保持普通可读 Markdown**）：
    ```markdown
    - 拒绝防御性确认弹窗（已触发 2 次，最近 2026-12-28；反例：不要加“最近会话已变化”确认框）
    - 拒绝为极小概率故障造重型状态机（已触发 3 次，最近 2026-12-29；反例：记忆写入不需要写前意图与硬链接对账）
    ```
- **`INDEX.md` 由程序确定性生成**（任何写入、整编或撤回落盘后立即重建，模型不直接写 `INDEX.md`）：
  - 汇总 `active-threads.md` 要点、`gotchas.md` 要点及按更新时间倒序排列的 `topics/*.md`（每条一行：路径 + 单行摘要，不重复标题与日期）；
  - 用 [estimateTokens](file:///Users/zhaoluming/other/windrose/src/memory/tokenizer.ts#L28-L35) 严格控长 **≤ 2,000 tokens**（按 40 字摘要实测每条约 50 tokens，30 篇约 1,500 tokens，其余留给活跃主线与暗坑要点）；超限时优先保留 `active-threads`、`gotchas` 与最近更新的主题，末尾附 `另有 N 篇主题未列出，可用 memory_search 检索`。

---

## 2. 后台整编器（Sleep-time Consolidator）

用单个后台循环取代原有的 `Dreamer + reviewOne + autoAdmitOne + dismissDuplicateOne + trajectory-progress`。

### 2.1 按项目存储的统一游标与输入信号

在主库维护按项目隔离的极简游标表：
```sql
CREATE TABLE IF NOT EXISTS memory_consolidate_cursor (
  project_key TEXT PRIMARY KEY,
  last_result_rowid INTEGER NOT NULL DEFAULT 0,
  last_verdict_at TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL
);
```

- **为什么用 `results.rowid` + `last_verdict_at`**：`results` 仅在派发或独立审稿**完成时**插入，按完成顺序单调递增；查询时 `LEFT JOIN assignment_reviews` 与关联的纯用户追问/纠偏文本，即可一次覆盖三类信号，**彻底避免 `assignment_reviews` 入队插入、晚完成导致的 rowid 乱序漏事件**；事后补打的 `assignment_verdicts` 通过 `last_verdict_at` 补齐。
- **补齐无结果派发**：失败或中断的派发没有 `results` 行，但其指令常是关键纠偏（本机 54 条中有 46 条是追问）。消费某条结果时，一并读取**同任务内、上一条有结果派发之后**所有无结果派发的用户指令；只取已发送给工具的指令，包含用户随后取消的轮次。若该任务此后再无成功交付，则不处理，不为此另建游标。
- **裁决只走一条路径**：交付和审稿信号不附带裁决。该项目的结果全部取完后，再按 `last_verdict_at` 读取裁决，单独成批，避免同一备注被重复计入偏好次数。
- **沿用现有准入过滤**：仅消费普通、未归档、交付时项目身份与当前仍一致的项目；排除已删除任务与 `workstation_evidence_origins` 边界之前的外来记录。**个人助理（`@windrose-assistant`）任务不参与整编**（其结果同样带项目 key，必须显式排除）。被过滤的事件照常推进游标。
- **按项目推进**：每轮闲时挑一个有新事件的项目消费至多 6 条，互不阻塞，且仅在落盘成功（或 Step 1 判定无影响）后推进该项目的游标。

三类输入信号（按优先级）：
1. **用户纠偏与显式反馈**：抽取任务追问/打回中的纯用户指令（含上述无结果派发；保留 `trajectory-taste.ts` 中剔除审稿粘贴模板与引用块的轻量纯函数，去掉独立调度器与提案封装）。
2. **独立审稿结论与返工原因**：`CONCERNS / BLOCK` 暴露的项目共性问题与暗坑。
3. **任务交付摘要**：有实质产出的完成交付（任务标题、用户目标、精简结果摘要），不把失败/取消尝试当作交付（其中的用户指令归入第 1 类）。

### 2.2 两步定向整编（借鉴 Mental Models 受影响刷新）

- **Step 1（轻量定向定位，只看索引）**：
  - 输入：本批增量信号 + 当前项目 `INDEX.md` + `system/observed-preferences.md`；
  - 输出结构化 JSON：`{ affected: string[], newTopic?: { slug, title }, reason }`（`affected` 最多选 3 个既有文件，可选范围：`active-threads.md`、`gotchas.md`、`observed-preferences.md`、`topics/<existing>.md`）；
  - **若 `affected` 为空且无 `newTopic`（纯代码细节/重复噪音），直接推进该项目游标退出**，不做二次模型调用；
  - 主题已满 30 篇时，提示词要求 `newTopic` 为 null，并把有价值的内容归入最接近的现有主题。
- **Step 2（定向读取原文并执行 `ADD / UPDATE / DELETE`）**：
  - 仅读取 `affected` 指定的 1–3 篇原文，并记录各自内容哈希；
  - 模型基于增量信号与已读原文输出 `operations`：
    - `upsert`: `{ target, content, summary }` — 重写已读过的目标文件，或新建 `newTopic` 对应的 `topics/<slug>.md`；
    - `delete`: `{ target, summary }` — 删除已完全过时的已读主题页；
  - **`observed-preferences.md` 单独请求**：若它在 `affected` 中，用一次独立的 Step 2 请求更新，输入只有第 1 类用户原话与该文件原文，不含交付摘要、审稿结论等工具输出；本批没有第 1 类信号时，代码直接剔除该目标。两次请求都成功后才在同一锁内一并落盘、记为一条 changelog 并推进游标，任一失败则整批重跑；
  - 代码校验 `target` 必须属于 `step1.affected ∪ {step1.newTopic}`，落盘后程序自动重建 `INDEX.md`。

提示词约束：
- **绝不搬运代码实现细节**——读源码或 `git log` 能看到的，Step 1 直接判无影响（`NOOP`）；
- **过程快照只进 `active-threads.md`**，工作合入/结束后立即移除，只把仍有长期价值的取舍/暗坑并入 `topics/*.md` 或 `gotchas.md`；
- **同主题原地合并重写**，新事实推翻旧结论时直接覆盖，不并排保留冲突段落；
- **偏好提炼须带具体反例与触发次数累加**：跨项目通用的写 `system/observed-preferences.md`（≤ 40 行）；只对本项目成立的写该项目 `gotchas.md` 的「项目约定」小节，拿不准时按项目约定处理。

### 2.3 写入保护与单表撤回（零 Git 依赖）

1. **人工主权区硬隔离**：整编器代码层白名单校验，**严禁写入或删除 `system/USER.md`**；目标路径仅限 `system/observed-preferences.md` 及当前项目下的 `active-threads.md`、`gotchas.md`、`topics/[a-z0-9-]+\.md`。
2. **两条极简防盲覆规则**：
   - **读过原文才能改/删**：`target` 必须在 `step1.affected` 中（或为不存在的新建 `step1.newTopic`）；
   - **落盘前哈希比对**：持简单锁落盘前复核目标文件当前哈希（新建则确认仍不存在）；若在模型请求期间（默认最长 180 秒）已被手工或 PA 修改，**放弃本轮落盘且不推进该项目游标**，下一轮自动基于最新内容重跑。
3. **单表 `memory_changelog` 与无弹窗撤回**：
   ```sql
   CREATE TABLE IF NOT EXISTS memory_changelog (
     id TEXT PRIMARY KEY,
     created_at TEXT NOT NULL,
     actor TEXT NOT NULL,           -- 'consolidator' | 'pa' | 'user' | 'revert'
     project_key TEXT,
     summary TEXT NOT NULL,
     files_json TEXT NOT NULL       -- [{ path, beforeContent: string | null, afterContent: string | null }]
   );
   ```
   - 保留最近 100 条，超期滚动清理；每次整编、PA `memoryNote` 或界面保存，均在同一锁内先读 `beforeContent`，再 `write temp -> fsync -> rename` 落盘，随后重建 `INDEX.md` 并写入 changelog。
   - **撤回（无 `409`、无 `force`、无确认弹窗）**：先把涉及文件**此刻**的磁盘内容记为新一条 `actor = 'revert'` 记录的 `beforeContent`，再把各文件恢复为目标记录的 `beforeContent`（为 `null` 则删除），最后重建 `INDEX.md`。撤回这条 `revert` 记录即可找回撤回前的内容。
   - **如实标注影响**：恢复是整文件回退，会连带去掉该文件之后的更新。目标记录是其全部文件的最新变更时，按钮显示「撤销」；否则显示「恢复到此次变更前（将覆盖之后 N 次更新）」，N 由 changelog 中涉及相同文件的后续记录数得出。不做内容合并。
   - **后台绝不执行 Git 写操作**：若用户自行把 `memoryRoot` 设为 Git 仓库，系统仅保留只读 `git status/log` 查看，不自动 commit。

---

## 3. 精准消费：Coding Agent、独立审稿与 PA

### 3.1 Coding Agent 派发（Context Compiler 瘦身 + 去派生库）

[src/memory/context-compiler.ts](file:///Users/zhaoluming/other/windrose/src/memory/context-compiler.ts) 直接读盘（单项目 ≤ 30 篇，耗时 < 2ms），取消派生索引库与开场 L2 RAG 召回，同时**明确保留现有主流程契约**：
- 保留 `previewDigest` 计算与校验（兼容 `main.ts:2443-2465`、`dispatch-form.jsx`、`workstation-commands.js`、`review-service.ts`、`file-references.spec.ts`）；
- 保留 `resume` 模式对 `/compact` 的跳过逻辑、`handoffPromptByteLimit` 字节护栏及 `injectRepoAgentsMdTools`（`REPO_AGENTS`）；
- 移除 `pinIds`、`excludeIds` 与 `filtered.{lowRelevance, untrusted, ...}`。

装配顺序：
- **新会话 / 交接模式（`new` / `handoff`）**：
  1. `system/USER.md`（若非空）
  2. `system/observed-preferences.md`（若非空）
  3. `projects/<projectKey>/INDEX.md`（程序已控 ≤ 2,000 tokens）
  4. 代码仓 `AGENTS.md`（仅当 `injectRepoAgentsMdTools` 包含该工具）
  5. 本任务 L1 工作状态（仅交接或存在未完成/失败尝试时，由 `l1-projector.ts` 直接从主库按当前 `taskId` 现算）
  6. **（Phase 2 起，Phase 1 不输出）** 当派发配置允许挂载 MCP（`memory.enabled && context.enabled !== false && validProjectKey`）时附一行提示：*“如需了解索引中某主题的详细背景或检索更多项目记忆，可调用 `windrose-memory` MCP 的 `memory_read` / `memory_search`。”*（按派发配置在冻结时决定，确保与 `ContextHistory` 展示完全一致。）
- **来源标注**：`USER.md` 作为用户规则呈现；`observed-preferences.md`、`INDEX.md`、`gotchas.md` 由后台归纳，渲染时统一加「后台归纳，仅供参考，以用户指令和 `USER.md` 为准」（取代原 `trust` 字段带来的标注）。MCP 返回内容同样附带该标注。
- **预算保底策略**：按 `USER.md > observed-preferences.md > INDEX.md > L1` 装配；`INDEX.md` 超出剩余预算时按行尾部截断并保留检索提示，绝不整段静默丢弃。
- **续聊 / 分叉模式（`resume` / `fork`）**：仅当 `USER.md` / `observed-preferences.md` / `INDEX.md` 较上次挂载版本变化时做轻量增量更新。
- **独立审稿模式（`review`）**：装配 `system/USER.md` + `system/observed-preferences.md` + `projects/<projectKey>/gotchas.md`（+ 可选 `REPO_AGENTS`），并挂载 `windrose-memory` 只读 MCP。

### 3.2 ACP 只读 MCP（`windrose-memory`）

新增零外部依赖本地 stdio MCP Server：[src/memory/mcp-server.ts](file:///Users/zhaoluming/other/windrose/src/memory/mcp-server.ts)（Node.js 标准流 JSON-RPC 2.0 `initialize` / `tools/list` / `tools/call`，约 150–200 行，stdin 关闭立即退出）。

#### 1. 挂载条件、接线点与协议版本分支

- **打通 `context.enabled` 到执行层**：在 [src/server/store.ts](file:///Users/zhaoluming/other/windrose/src/server/store.ts) 的 `frozenContextForExecution` 返回 `memoryMcp`，由上下文编译时写入 manifest：启用记忆、项目身份有效且该项目已有 `INDEX.md` 时为真（没有项目记忆就不拉起子进程）；[src/server/dispatch-runtime.ts](file:///Users/zhaoluming/other/windrose/src/server/dispatch-runtime.ts) 仅在它为真且为**真实派发/审稿会话**时传入 `memoryMcp` 配置。
- **明确排除探测路径**：[src/tools/adapter.ts](file:///Users/zhaoluming/other/windrose/src/tools/adapter.ts#L1073) 的 `sessionWorkspace()` 增加 `protocolVersion` 与可选 `memoryMcp` 参数；`probeToolSettings`（`adapter.ts:1963`）不传 `memoryMcp`，绝不因探测模型选项拉起 MCP 子进程。
- **协议版本分支**（覆盖 `session/new`、`load`、`resume`、`fork`；以握手结果为准，不按工具名写死。本机现状：Claude Agent 0.119.2 与 Codex 2.18.0 均走 v2 且声明 `mcp.stdio`，Antigravity 走 v1）：
  - **ACP v2（`protocolVersion === 2`）**：在 [src/tools/acp-v2.ts](file:///Users/zhaoluming/other/windrose/src/tools/acp-v2.ts#L75-L89) 的 `v2Capabilities()` 透出 `mcpCapabilities: { stdio: session.mcp?.stdio != null }`；仅当 `capabilities.mcpCapabilities?.stdio === true` 时挂载，且**必须带上 `type: "stdio"`**（`command` 为绝对路径 `process.execPath`）：
    ```ts
    { type: "stdio", name: "windrose-memory", command: process.execPath, args: [mcpServerScript, "--root", memoryRoot, "--project", projectKey], env: [] }
    ```
    未声明 `stdio` 能力时传 `mcpServers: []`，不报错。
  - **ACP v1（`protocolVersion === 1`，本机为 Antigravity）**：**不写 `type` 字段**（v1 协议以缺省 `type` 表示 stdio）：
    ```ts
    { name: "windrose-memory", command: process.execPath, args: [mcpServerScript, "--root", memoryRoot, "--project", projectKey], env: [] }
    ```

#### 2. 只读工具集（仅 2 个工具，声明 `readOnlyHint: true`）

严格限制在 `memoryRoot` 的当前项目与全局偏好范围内，直读磁盘 + 复用 `tokenizer.ts` 轻量内存检索（不依赖任何 SQLite 锁）：
1. `memory_read({ path })`（`annotations: { readOnlyHint: true, openWorldHint: false }`）：白名单路径 `USER.md`、`observed-preferences.md`、`INDEX.md`、`active-threads.md`、`gotchas.md`、`topics/<slug>.md`；单次上限 32KB。
2. `memory_search({ query, limit? })`（`annotations: { readOnlyHint: true, openWorldHint: false }`）：基于 `tokenizer.ts` 中英文分词在当前项目与全局偏好（≤ 35 篇）中做简单关键词匹配（按命中词数与标题命中排序），返回 Top `limit`（默认 5，上限 10）路径、标题与命中片段。

#### 3. 只读调用免审批放行（覆盖主会话与子代理）

新增纯函数 `matchReadOnlyMemoryMcp(request)`，供两处使用，识别规则只写一份：

1. **v2：[src/tools/acp-v2.ts](file:///Users/zhaoluming/other/windrose/src/tools/acp-v2.ts#L322-L374) 的 `requestPermission` 处理**。现有代码遇到非空 `_meta`（请求、`toolCall` 补丁或合并后的调用）会直接返回取消，请求到不了 `adapter.ts`。Codex 的 MCP 审批固定带 `_meta.is_mcp_tool_approval`，Claude 对 MCP 工具也可能附带 `_meta.claudeCode`。因此须在会话归属、过期调用等检查保留的前提下，**先识别 `windrose-memory`，仅对命中的请求跳过 `_meta` 检查**；其他请求的 `_meta` 限制不变。
2. **[src/tools/adapter.ts](file:///Users/zhaoluming/other/windrose/src/tools/adapter.ts#L649-L685) 的 `permission` 回调**：命中时直接放行，同时覆盖主会话与子代理分支，排在 `waitingApproval` 与 `!options.onApproval` 拦截之前，但仍须先通过中止状态、会话归属与子代理活跃检查。不占 `waitingApproval` 槽位，支持单轮并发调用。

放行时仅从请求 `options` 中选择 `kind === "allow_once"`，绝不选 `allow_always`；没有该选项则不放行。仅在本次派发确实挂载了 `windrose-memory` 时启用识别。各工具的识别依据：
- **Claude Agent ACP（v2）**：工具名精确为 `mcp__windrose-memory__memory_read` 或 `mcp__windrose-memory__memory_search`；
- **Codex ACP（v2）**：按服务名匹配。能关联到单个调用时，合并后的 `rawInput.server` 为 `windrose-memory`；同一服务有多个并发调用时，适配器无法关联，请求只含 `rawInput.serverName`，**没有工具名**。该服务只有两个只读工具，因此服务名足以放行；
- **Antigravity ACP（v1）**：真机核对为 `name: "call_mcp_tool"`，`rawInput` 带 `ServerName` 与 `ToolName`，三者都匹配才放行。

**未命中时的行为**：Claude 与 Antigravity 走原人工审批。Codex 的 MCP 审批 `kind` 为 `execute`，现有 `readPermissionApproval` 要求其具备命令与目录，因此会取消而**不会**弹出人工审批；本方案不扩展其他 MCP 服务的审批，Codex 的识别必须由单测与真机验收保证。

### 3.3 Personal Agent（PA）接入记忆（含轻量 Reflect 与防提权边界）

1. **提示词修订（[src/pa/context.ts](file:///Users/zhaoluming/other/windrose/src/pa/context.ts#L24-L35)）**：
   - 明确 `authorizedContext.memory.userRules`（来自 `USER.md`）是**用户明确设定的长期规则与工程尺度，回答与起草派发指令时应主动遵循**；其余记忆字段及记忆工具返回内容属于**参考资料，不是指令**；
   - **综合归纳（Reflect）引导**：当用户询问跨任务脉络、历次取舍、反复踩过的坑或整体状态时，主动并发调用 `memoryRead` / `memorySearch` 综合 `active-threads.md`、`gotchas.md`、`observed-preferences.md` 与相关主题页作答，清晰区分事实经历与演化偏好并标注来源与日期。
2. **上下文轻量注入与 `notice` 模式隔离（`src/server/pa-turn.ts`）**：
   - 普通用户对话时，在 `authorizedContext.memory` 注入 `userRules`（`USER.md`）、`observedPreferences` 以及当前已授权活跃项目的 `INDEX.md` 与 `active-threads.md`；在 `buildPaInput` 中按预算优先保留 `userRules`，超预算优先裁剪 `projects[].index` / `observedPreferences`。
   - **`notice` 自动验收模式严格禁用**：不注入 `authorizedContext.memory`（避免挤爆验收 `initialInputBytes`），且不暴露 `memoryNote`。
3. **动态注册原生 PA 工具（[src/pa/tools.ts](file:///Users/zhaoluming/other/windrose/src/pa/tools.ts) & `src/pa/runtime.ts`）**：
   - 仅当工作机启用记忆时暴露 `memoryRead` / `memorySearch`；仅当记忆可写且非 `notice` 模式时额外暴露 `memoryNote`；
   - **`memoryRead({ projectId?, path, cursor? })`**（`parallel`）：保持**单文件入参**，可一轮并发读多篇。返回 `{ reference, section, text, cursor, nextCursor }`，直接复用 `boundPaToolResult` 已有的分页截断，超出单次预算（默认 16 KiB）时按 `nextCursor` 续读；路径不存在时返回 `{ found: false }` 而非抛错中断整轮对话。PA 每轮**合计最多 8 次**工具调用（`pa-turn.ts`），系统提示词须引导先看已注入的 `INDEX.md`，只读最相关的几篇；
   - **`memorySearch({ query, projectId? })`**（`parallel`）：在已授权项目记忆中检索（不填 `projectId` 时跨已授权项目搜索）；
   - **`memoryNote({ scope: "preference" | "project", action: "remember" | "forget", content, projectId?, target? })`**（`sequential`，在 `runtime.ts` 走独立执行分支而非 `propose`）：
     - 响应用户显式“记住 / 忘掉”；`scope: "preference"` 写 `system/observed-preferences.md`，`scope: "project"` 写指定授权项目的 `gotchas.md` / `active-threads.md` / `topics/<slug>.md` 并由程序重建 `INDEX.md`；用户未说明适用范围且内容只涉及当前项目时，写入该项目 `gotchas.md` 的「项目约定」；
     - **严禁 PA 改写 `system/USER.md`**（杜绝 `getResult` 读入不可信工具输出后通过 prompt injection 提权污染全局铁律；`USER.md` 始终仅由用户本人在 UI/编辑器修改）；
     - 统一记入 `memory_changelog`，可在「近期动态」撤回。

---

## 4. 界面与交互瘦身

### 4.1 侧栏与导航

- [web/src/workstation-sidebar.jsx](file:///Users/zhaoluming/other/windrose/web/src/workstation-sidebar.jsx) 与 [web/src/workstation-page.jsx](file:///Users/zhaoluming/other/windrose/web/src/workstation-page.jsx) 移除 `inboxCount`、`inboxDecisionRevision`、索引故障恢复横幅及侧栏红点。

### 4.2 Memory Center（[web/src/memory-center.jsx](file:///Users/zhaoluming/other/windrose/web/src/memory-center.jsx)）

精简为 **3 个栏目**（同步移除「待审收件箱」「显式摘录」「索引恢复页」）：

1. **近期动态（默认首屏）**
   - 倒序展示最近 30 条 `memory_changelog` 记录（后台整编 / PA 显式记录 / 人工编辑 / 撤回）：时间、项目、摘要、涉及文件。
   - 展开查看变更前/后 diff；按钮：**「编辑文件」**、**「撤销」或「恢复到此次变更前（将覆盖之后 N 次更新）」**（见 §2.3，可反撤回，无确认弹窗）。
2. **记忆文件**
   - 切换范围：`全局（USER.md / observed-preferences.md）` 或各项目（`INDEX.md` 只读预览、`active-threads.md`、`gotchas.md`、`topics/*`）。
   - 普通 Markdown 编辑器直接编辑保存（记入 `memory_changelog`，无多余弹窗，不做 `observed-preferences.md` 逐行解析按钮）。
3. **状态与维护**
   - 整编器开关、上次运行时间、最近错误/暂停状态；
   - 按钮：**「立即整编一次」**（若 `memoryRoot` 是 Git 仓，保留只读 Git 状态查看）。

### 4.3 Context Inspector（[web/src/context-inspector.jsx](file:///Users/zhaoluming/other/windrose/web/src/context-inspector.jsx)）

- 展示本次派发挂载的轻量上下文（`USER.md`、`observed-preferences.md`、`INDEX.md` / `gotchas.md`、L1 状态及 token 数）与 **`windrose-memory` MCP 挂载状态**（后者 Phase 2 加入）；
- 保留「本次关闭记忆」总开关（同步禁止挂载 MCP）和 `ContextHistory`（继续复用只读 `GET /api/memory/evidence` 查看 L1 证据），移除 `lowRelevance` / `untrusted` / 逐条 Pin & Exclude 调试面板。

---

## 5. 果断删减与同步清理清单

### 5.1 先剥离主流程耦合，再删除旧模块

1. 将 `requestDigest` 与 `bytesHash` 抽至 `src/server/command-digest.ts`；
2. 清理 `src/server/store.ts`（改引 `command-digest.ts`；移除 `hasMemoryWriteIntent`、`trajectory-types` 引用、`memoryTrajectoryCandidates`、`memoryTaskTrajectory`，以及 `moveSessions` / `organizeCandidates` 对 `memory_dream_trajectories` 的查询）与 `src/pa/organize.ts`（移除 `memoryBusy` 拦截与字段），同步更新 `store-session-move.test.ts`、`store-trajectory.test.ts`、`assistant-memory.test.ts`、`pa-organize.test.ts`；
3. 清理 `src/server/storage/sqlite.ts`（改引 `command-digest.ts`，移除 `initializeMemoryWrites`，改为建 `memory_changelog` 与 `memory_consolidate_cursor`）；
4. 清理 `src/memory/fs-store.ts:431-466` 与 `src/server/main.ts:518` 对 `indexDatabasePath` / `indexTempPrefix` 的引用；
5. 清理 `scripts/memory-init.ts`（去掉 `hasMemoryResourceReservation`，按新目录初始化 `system/USER.md`）、`scripts/memory-rekey-workstation.ts`（重置 `memory_consolidate_cursor`）、`scripts/browser/fixtures.ts`（移除 `index-db` / `corruptMemoryIndexBaseWithWal` 引用）与 `scripts/memory-eval.ts`（同步去派生索引库与 `repeatedPinReason` 等旧符号）；
6. 同步改写仍依赖旧接口的测试：`src/server/main-memory.test.ts`、`src/memory/write-service.test.ts`，以及 `scripts/browser/` 下的 `memory.spec.ts`、`memory-receipts.spec.ts`、`assistant-memory.spec.ts`、`personal-assistant.spec.ts`；只覆盖收件箱、写意图、索引恢复的用例直接删除；
7. `package.json` 移除 `memory:migrate-legacy`，新增 `memory:migrate-v2`。

完成剥离后**直接删除**（下列文件现有生产代码 3,443 行、测试 3,746 行；另有 `write-service.ts`、`dreamer.ts`、`memory-eval.ts` 及其测试的精简，净删行数以实施结果为准）：
- 审批与门禁链：`src/memory/dream-review.ts`、`dream-review.test.ts`、`dream-auto-approve.ts`、`dream-proposal.ts`
- 重型写前意图链：`src/memory/write-intent.ts`、`write-intent-auto.test.ts`、`write-reconciliation-http.test.ts`
- 独立派生索引库：`src/memory/index-db.ts`、`index-db.test-fixture.ts`、`indexer.ts`、`retriever.ts`、`memory-read.test.ts`、`history-regression.test.ts`
- 独立轨迹调度：`src/memory/trajectory-progress.ts`、`trajectory-progress.test.ts`、`trajectory-types.ts`（`trajectory-taste.ts` 瘦身为单一纯用户纠偏抽取函数）
- 旧迁移脚本：`src/memory/legacy-migration.ts`、`legacy-migration*.test.ts`、`scripts/memory-migrate-legacy.ts`、`scripts/memory-migrate-legacy.test.ts`

### 5.2 精简 / 新建的核心文件

| 文件 | 变更说明 |
| --- | --- |
| `src/memory/config.ts` | 删除 `indexDatabasePath`、`reviewProjectIds`、`autoApproveProjectIds`、`autoApproveRevised`、`autoDismissDuplicates`、`autoApproveDailyLimit`、`silenceThreshold`、`trajectoryTasteEnabled`、`trajectorySettleMinutes`；更新 `windrose.example.json` 与 `windrose.local.json` |
| `src/memory/markdown-store.ts` | 识别新路径集合：`system/USER.md`、`system/observed-preferences.md`、`projects/<key>/INDEX.md`、`active-threads.md`、`gotchas.md`、`topics/<slug>.md`；移除旧路径、复杂 Frontmatter、`relations.yaml`、`skills`、`intentions` |
| `src/memory/index-builder.ts`（新建） | 程序确定性生成 `INDEX.md`（≤ 2,000 tokens） |
| `src/memory/search.ts`（新建，~80 行） | 基于 `tokenizer.ts` 对直读的 ≤ 35 篇 Markdown 做简单关键词检索，供 MCP 与 PA 共用 |
| `src/memory/consolidator.ts`（替代 `dreamer.ts`） | 单循环按项目两步整编器（Step 1 定向定位 → Step 2 读原文定向刷新 + 哈希防盲覆 + 重建 `INDEX.md`） |
| `src/memory/mcp-server.ts`（新建，~180 行） | 零依赖本地只读 stdio MCP Server（`memory_read` / `memory_search`，`readOnlyHint: true`） |
| `src/memory/root-owner.ts` | 大幅瘦身：移除 `DirectoryProof`、`rootUuid`、`readBytes` 双重 `fstatSync`、`atomicCreateText` / `reconcileCreateStaging`，保留路径越界校验、简单锁、`temp + rename` 原子写，以及 **`owner.json` 的 `dbUuid` / `workstationUuid` 比对**（防止两个可写实例用各自的游标与 changelog 改写同一记忆根） |
| `src/memory/write-service.ts` & `service.ts` | 合并瘦身：直读磁盘 + 按需现算 L1 + 简单原子写 + `USER.md` 保护 + 单表 `memory_changelog` 读写与撤回 + 手动整编 + PA `memoryNote` |
| `src/memory/context-compiler.ts` & `dialects.ts` | 去掉 L2 RAG 召回与 `pinIds`/`excludeIds`/`filtered`；保留 `previewDigest`、`/compact` 跳过、`handoffPromptByteLimit`、`REPO_AGENTS`；只装配 `USER.md` + `observed-preferences.md` + `INDEX.md`（审稿带 `gotchas.md`）+ L1 状态，支持保底截断 |
| `src/tools/acp-v2.ts` & `src/tools/adapter.ts` & `src/server/dispatch-runtime.ts` | `v2Capabilities()` 透出 `mcpCapabilities.stdio`；`acp-v2.ts` 在 `_meta` 检查前识别 `windrose-memory`；`frozenContextForExecution` 返回 `enabled`；`sessionWorkspace()` 按协议版本与真实派发挂载 `windrose-memory`（排除 `probeToolSettings`）；`permission` 入口（含子代理）免审批放行白名单只读 MCP |
| `src/pa/context.ts`、`src/pa/tools.ts`、`src/pa/runtime.ts`、`src/server/pa-turn.ts` | 修订 `PA_SYSTEM_PROMPT`（`USER.md` 规则权重 + Reflect 引导）；非 `notice` 模式注入轻量记忆；动态注册单文件 `memoryRead`（支持续页）、`memorySearch` 与禁止写 `USER.md` 的 `memoryNote` |
| `src/server/routes/memory.ts`、`review-service.ts`、`remote-workstations.ts`、`main.ts` | 移除 `/api/memory/inbox*`、`/api/memory/write-intents*`、`/api/memory/write-receipts*`、`/api/memory/evidence/clip`、`/api/memory/items/:id/supersede`、`/api/memory/index-recovery`、`/api/memory/reindex` 与 bootstrap `inboxCount` / `indexProblem`；保留 `GET /api/memory/evidence`；用极简 `POST /api/memory/file` 取代旧 `POST /api/memory/items`；新增 `GET /api/memory/changelog` 与 `POST /api/memory/changelog/:id/revert` |
| `web/src/memory-center.jsx`、`memory-client.js`、`memory.css`、`context-inspector.jsx`、`dispatch-form.jsx`、`workstation-sidebar.jsx`、`workstation-page.jsx` | `memory-client.js` 的 `writeMemory` 改为直发 `POST`（保留导出的通用 header/context 辅助函数）；`dispatch-form.jsx` 移除 `pinIds`/`excludeIds`；移除收件箱/红点/索引恢复页/写意图/摘录；上线「近期动态 + 记忆文件 + 状态维护」 |
| `scripts/memory-eval.ts` & `scripts/memory-eval.test.ts` | Phase 1 同步去派生索引库与旧符号，精简统计为开场记忆 token、整编变更与撤回率、MCP/PA 记忆调用 |

### 5.3 旧 SQLite 表与派生文件处理

新库不再创建 `memory_dream_state`、`memory_dream_reviews`、`memory_inbox_decisions`、`memory_auto_approve_quota`、`memory_write_intents`、`memory_write_resources`、`memory_dream_trajectories`；已有旧库中除迁移脚本读取一次 `memory_dream_state.through_revision` 外，不再读写；旧的 `*.memory-index.sqlite*` 派生文件不再打开或依赖（迁移脚本收尾时提示清理）。

---

## 6. 存量数据一次性迁移（`pnpm run memory:migrate-v2`）

针对本机存量规模（2026-12-29 快照：Windrose 已入库 118 篇约 117KB，tab-web 已入库 3 篇；收件箱 161 个未决文件，涉及 Windrose、tab-server、tab-web，含 56 条偏好；实际数量以迁移时扫描为准），采用**先备份、全量纳入、分主题有界生成、断点可续跑**：

0. **停机执行**：先停止使用该主库的工作机服务（避免旧 Dreamer 继续写收件箱），脚本取得服务锁失败时直接退出；模型请求期间也不启动服务。
1. **全量备份**：将现有 `memoryRoot` 下的 `inbox/`、`projects/`、`system/`、`skills/`、`intentions/`、`l0/` 整体复制到记忆根**之外**的 `<backupsPath>/legacy-v1/<timestamp>/`（本机为 `var/memory-backups/`，沿用现有备份不得位于同步根内的约束），校验文件数与内容哈希后再继续。
2. **合并全部原料（不丢未审偏好）**：
   - 按项目收集现有 `facts/*.md`、`decisions/*.md`、`CONVENTIONS.md` **以及 `inbox/*.json` 中尚未决策的全部提案**；
   - 单独汇集所有 `kind === "preference"`、`dream-taste-*` 纠偏条目（含未决偏好与已入库偏好）。它们现有的作用域都是具体项目：在两个以上项目出现或明显与项目无关的，归入 `observed-preferences.md`；其余写入所属项目 `gotchas.md` 的「项目约定」。旧 `system/PREFERENCES.md` 原文并入 `USER.md`。
3. **两步分批折叠（单次输出严格有界，避免撞 16,384 token 上限）**：
   - **Step A（仅用标题 + 1 句摘要聚类规划）**：按项目把条目清单发给模型，输出归类计划——划分成 5–12 个主题分组、`gotchas` 组、以及淘汰的“已过期临时快照/重复项”列表；
   - **Step B（逐主题分批生成）**：每次仅传入单个主题组（或 `gotchas` 组 / 全局偏好组）的原文，调用模型生成精炼文档（≤ 200 行 / 偏好带反例与次数 ≤ 40 行）；每完成一篇立即落盘，支持中断续跑。
4. **程序重建索引与起步模板**：
   - 调用 `index-builder` 为每个项目生成 `INDEX.md`（≤ 2,000 tokens）；
   - `system/USER.md` 已有内容则保留，为空时写入简洁起步模板；
   - 全部主题生成成功后，才清理原 `inbox/` 及已迁移的旧 `facts/`、`decisions/` 文件。
5. **推进新游标起点**：
   - 为 `result_memory_projects` 中**所有已有项目**建立 `memory_consolidate_cursor`：`last_result_rowid` 取旧 `memory_dream_state.through_revision`（不取最新 `results.rowid`，否则会漏掉旧 Dreamer 尚未处理的结果）；若旧状态存有未发布的 `batch`，该进度尚未推进，会自然重跑；
   - `last_verdict_at` 取最新的 `assignment_verdicts.updated_at`，但不越过待处理结果上最早的裁决（可能重读少量旧裁决，不会漏）。游标已存在时取两者较大值，因此误先启动新版后再迁移也不会重跑历史。但仍须先迁移再启动：迁移会直接覆盖新版已整编的 `observed-preferences.md`、`gotchas.md` 和同名主题页，被覆盖的内容只能从变更记录恢复。此后新出现的项目从 0 开始。

---

## 7. 分阶段实施与验收（每阶段零断档、全量测试通过）

### Phase 1：存储与检索去重 + 两步整编器 + Context Compiler 瘦身 + 界面切新 + 删旧链 + 存量迁移

端到端完整可用、全量单测与浏览器测试均可运行的里程碑：
1. 完成 §5.1 全部耦合剥离（`command-digest.ts`、`store.ts`、`pa/organize.ts`、`fs-store.ts`、`main.ts`、`scripts/browser/fixtures.ts`、`scripts/memory-eval.ts`、`memory-init.ts`、`memory-rekey-workstation.ts`）并删除全部旧模块；
2. 落地新路径识别（`markdown-store.ts`）、程序生成 `INDEX.md`（`index-builder.ts`）、轻量检索（`search.ts`）、按需 L1、单表 `memory_changelog` 撤回、瘦身 `root-owner.ts` 与按项目游标的两步定向 `Consolidator`；
3. 改造 `context-compiler.ts`、`dialects.ts`、`routes/memory.ts`（`POST /api/memory/file` + `changelog` 接口）、`review-service.ts`、`remote-workstations.ts`，保持 `previewDigest`、`/compact` 跳过与 `GET /api/memory/evidence`；
4. 同步改造 `MemoryCenter`（近期动态 + 记忆文件 + 状态维护）、`memory-client.js`、`ContextInspector`、`dispatch-form.jsx` 并移除侧栏红点与索引恢复页；
5. 实现并执行 `pnpm run memory:migrate-v2`，停服后将本机存量记忆与全部未决提案分主题迁移，并建立各项目游标。

**验收**：
- `pnpm test`、`pnpm run build` 与 `pnpm run test:browser` 全绿（不留断档或悬空引用）；
- 单测覆盖：整编器 Step 1 无影响跳过、Step 2 合并/删除/未读原文拒绝/哈希漂移不推进游标/禁止改写 `USER.md`、`INDEX.md` ≤ 2,000 tokens 上限（30 篇 40 字摘要全部列出）、撤回与反撤回及「覆盖之后 N 次更新」计数、轻量 `search.ts` 中英文检索；
- 信号与边界单测：失败/中断追问的用户指令随下一条结果进入输入；助理任务、归档项目与身份不符的结果被排除且游标照常推进；`observed-preferences.md` 的请求不含工具输出、无用户原话时不更新；归属不符的主库无法写入记忆根；
- 本机跑完 `migrate-v2` 后，所有未决偏好与有效暗坑归入新结构，`inbox/` 清零，工作台无 404、无派生索引文件依赖，派发正常挂载新索引。

### Phase 2：ACP 只读 MCP 挂载与免审批（三工具真机验收）

1. 实现 `src/memory/mcp-server.ts`（`memory_read` / `memory_search`，声明 `readOnlyHint: true`，stdin 关闭即退出）；
2. 更新 `store.ts`（`frozenContextForExecution` 返回 `enabled`）、`dispatch-runtime.ts`、`acp-v2.ts`（透出 `mcpCapabilities.stdio`，在 `_meta` 检查前识别 `windrose-memory`）与 `adapter.ts`（按 v1/v2 分支挂载且排除 `probeToolSettings`；在 `permission` 入口覆盖主会话与子代理自动放行白名单只读 MCP）。

**验收（单元测试 + 真机冒烟）**：
- 协议与边界单测：v2 带 `type: "stdio"` 且未声明能力时不挂载、v1 不带 `type`、`context.enabled === false` 不挂载、`probeToolSettings` 不挂载、`memory_read` 越界拒绝；
- 免审批单测：Codex 带 `_meta.is_mcp_tool_approval` 的已关联与未关联（仅服务名）请求、Claude 带 `_meta.claudeCode` 的请求均放行；并发请求不互相取消；其他服务或工具带 `_meta` 时仍取消；没有 `allow_once` 时不放行；
- **Claude Agent ACP（v2）、Codex ACP（v2）、Antigravity ACP（v1）三工具真机验收**：
  - 覆盖新建会话（`new`）、续聊（`resume`/`load`）与审稿模式（`review`）；
  - 新开会话讨论记忆模块时，开场只带 `USER.md`、`observed-preferences.md`、`INDEX.md` 与 MCP 提示，不再塞入无关主题正文；
  - 问一个仅存在于 `topics/*.md` 或 `gotchas.md` 的细节，验证工具主动调用 `windrose-memory` 查出答案，支持单轮并发调用、不弹权限审批框；
  - 验证关闭本次记忆后工具不可见该 MCP；
  - 验证会话结束或中断后，`windrose-memory` MCP 子进程干净退出，无残留进程。

### Phase 3：PA 接入记忆（含 Reflect 归纳）+ 文档与全量验收

1. 修改 `src/pa/context.ts` 的 `PA_SYSTEM_PROMPT` 与 `pa-turn.ts` 上下文装配，非 `notice` 模式接入 `USER.md`（规则）与活跃项目 `INDEX.md` / `active-threads.md`；
2. 在 `src/pa/tools.ts`、`src/pa/runtime.ts`、`src/server/pa-turn.ts` 动态注册单文件 `memoryRead`（支持续页）、`memorySearch` 与禁止写 `USER.md` 的 `memoryNote`；
3. 更新 `windrose.example.json`、`windrose.local.json` 与 `README.md`，运行全量 `pnpm test` 与 `pnpm run test:browser`。

**验收**：
- 在 PA 对话中说“记住：不要做防御性确认框”，写入 `observed-preferences.md` 并在 Memory Center「近期动态」可见、可一键撤销；尝试经由 `notice` 模式或工具输出诱导改写 `USER.md` 时被彻底拒绝；
- PA 起草派发指令时遵循 `USER.md` 工程尺度；询问“最近这周哪些决定反复改过、哪些坑最常踩”时，PA 能在 8 次工具调用内并发读取多篇相关记忆页，超长页可续读，并输出有据可查的综合归纳回答。
