# Windrose 独立审稿官与裁决信号实现方案（Personal Agent Phase 2 · M1）

> 本文记录初版方案，供设计历史查阅。当前版本只支持手动独立审稿：在输入框保存审稿设置，在已交付的普通结果卡上点击「审稿」发起，普通派发照常执行。下文的自动审稿入口、入队计划、自动触发、推送协调和相关兼容策略均已废弃，原计划表及其索引和触发器已删除；普通结果卡上的快捷裁决也已取消。当前接口和运行规则见 [工作机服务](workstation-service.md)。

本文档定义 Windrose Personal Agent 第二阶段（Phase 2：认知参谋长 + 自进化数字学徒）的首个核心里程碑 **M1：裁决信号（Verdicts）+ 独立审稿官（Independent Critic）**。

M1 的目标是在不破坏 Windrose 现有「本地 SQLite 权威主库 + 幂等回执 + 版本化防降级 + 无状态远程入口 + 白盒 Git 记忆」契约的前提下，盘活现已实测通过的 **Codex、Hermes Agent 与 DeepSeek Harness** 三个异构工具，建立「执行交付 → 客观工作区取证 → 个人品味 Rubric 独立审稿 → 三键裁决回流」的闭环，并为后续 **M2（只读并行竞技场）**、**M3（品味与信念演进）** 和 **M4（轨迹蒸馏与自进化技能库）** 提供高质量人类裁决数据底座。

---

## 一、已确认的核心架构决策

| 决策项 | 确认方案 |
| --- | --- |
| **执行工具范围** | 直接基于现已端到端验收的 **Codex、Hermes Agent、DeepSeek Harness** 落地，不阻塞于 Antigravity 或双工作机远程验收收尾。 |
| **审稿触发方式** | 双入口并存：① **手动触发**：任意成功交付结果卡片一键点击「独立审稿」；② **自动触发**：派发栏提供可选勾选的「交付后自动审稿」，只要勾选且原派发 `succeeded` 即触发（无论是否有代码改动，方案、排错分析与文档同样可审）。 |
| **默认审稿官配置** | 在工作机配置（`windrose.local.json`）新增 `review` 配置段指定默认审稿工具、模型与推理强度（及可选异构兜底工具 `fallbackToolId`）；每次自动勾选或手动发起审稿时支持当次覆写。 |
| **审稿客观证据** | 工作机侧实时采集项目相对 `HEAD` 的有界 Git 差异（含暂存区与工作区，使用 `--no-optional-locks` 只读）+ 执行工具结果正文 + 既有测试证据；非 Git 目录或 Git 不可用时平滑降级为执行结果正文 + 工具自报 diff 片段（如有）。 |
| **只读安全边界** | 审稿走既有 ACP 工具进程（允许审稿官只读翻阅代码仓核实上下文）+ 审稿指令强约束只读；工作机在审稿前后采集项目工作区轻量指纹，若检测到审稿官意外改动文件，在审稿卡片显著标红告警。 |
| **上下文与品味 Rubric** | 扩展 `ContextCompiler` 新增 `ContextMode = "review"`：将 `system/USER.md`、`system/PREFERENCES.md` 与 `projects/<projectKey>/CONVENTIONS.md` 编入静态审稿红线（Review Rubric），再按改动路径与任务目标动态召回相关 `pitfall`、`decision`、`preference`（受预算约束）。自动审稿和未显式固定记忆的手动审稿可降级为通用模板。手动审稿显式指定的 `pinIds` 必须全部挂载。 |
| **任务模型与并发语义** | 独立审稿作为**当前任务（`task`）内的特殊审稿轮次**（通过侧表关联原派发 ID，不另建独立任务）。自动审稿在原派发成功后自动入队，**不阻塞用户在原会话继续发消息**；审稿失败、中断或取消不影响原派发已交付状态。 |
| **审稿输出与三键闭环** | 提示输出结构化 Markdown 分节（结论 / 阻断问题 / 风险隐患 / 品味偏差 / 修订建议），服务端宽松解析 `PASS / CONCERNS / BLOCK` 结论徽章（解析失败不报错、仍完整展示原文）。审稿卡片提供三键操作：**「采纳原实现」「带审稿意见回原会话修订（不可续聊时降级为结果交接草稿）」「驳回审稿意见（可填理由）」**。 |
| **裁决信号覆盖范围** | **所有成功交付的普通派发结果卡片**（回复操作栏低调入口）与**独立审稿卡片**（突出三键闭环）均支持记录用户裁决与简短理由，沉淀至主库 `assignment_verdicts`，并接入 [memory-eval.ts](../scripts/memory-eval.ts) 离线统计。 |
| **PWA 推送防打扰策略** | 派发勾选自动审稿时，抑制原派发 `succeeded` 的中间推送（原派发 `failed` / `needs_check` 照常推送）。自动审稿在交付、失败或待核对时发送一条汇总推送。若自动审稿未能入队，或从排队、启动、运行直接中断，则补发原派发完成推送。推送正文保持通用隐私文案，点开后在已认证页面查看详情。 |

---

## 二、总体系统架构与状态流转

```mermaid
flowchart TB
  subgraph UI["浏览器端 (React 19 / PWA)"]
    DF["DispatchForm\n(交付后自动审稿开关 + 审稿工具/模型覆写)"]
    AC["普通结果卡片\n(一键独立审稿 + 低调快捷裁决)"]
    RC["独立审稿卡片\n(PASS/CONCERNS/BLOCK 徽章 + 工作区改动告警 + 三键闭环)"]
  end

  subgraph Server["工作机 Fastify + DispatchRuntime"]
    API["版本化审稿与裁决 API\n(Idempotency-Key + UUID 核验 + remote-workstations 白名单)"]
    WS["WorktreeSnapshot\n(--no-optional-locks 只读 Git diff + 审稿前后指纹比对)"]
    CC["ContextCompiler (mode='review')\n(USER+PREFERENCES+CONVENTIONS -> Rubric + 路径/关键词动态召回)"]
    DR["DispatchRuntime\n(原派发 succeed 触发自动审稿入队 + 审稿前后防写校验 + 推送协调)"]
    PS["PushStore / PushService\n(TEMP TRIGGER 抑制已挂载自动审稿的中间完成推送 + 异常回退补发)"]
  end

  subgraph Storage["本机 SQLite 主库"]
    DB[("tasks / assignments / results / assignment_contexts\n+ assignment_review_plans\n+ assignment_reviews\n+ assignment_verdicts")]
  end

  DF -->|"版本化派发(带 autoReview)"| API
  AC -->|"手动一键审稿 / 快捷裁决"| API
  RC -->|"采纳 / 回原会话修订 / 驳回审稿"| API
  API --> DB
  DR -->|"原派发成功 -> 采集 Git 证据"| WS
  DR -->|"编译 review 上下文"| CC
  DR -->|"入队并执行异构 ACP 审稿官"| DB
  DR -->|"审稿前后比对工作区指纹"| WS
  DB -->|"状态更新触发推送策略"| PS
```

### 关键时序：原派发自动触发独立审稿（崩溃与重启安全）

1. **派发入队时武装计划**：浏览器通过版本化入口提交带 `autoReview` 的派发请求，服务端在同事务内写入 `assignments`、`assignment_contexts`（若启用上下文）与 `assignment_review_plans(status = 'armed')` 及 `command_receipts`。
2. **原派发结算前不锁表、结算后可恢复**：
   - 原派发执行结束并进入 `store.succeed()` 事务时，主库将 `assignments.state` 更新为 `'succeeded'`，同时将同行的 `assignment_review_plans.status` 原子切为 `'pending_enqueue'`（若原本为 `'armed'`）。
   - `PushStore` 的 `TEMP TRIGGER` 检测到该派发存在 `assignment_review_plans.status IN ('armed', 'pending_enqueue')`，因此**抑制**该条 `succeeded` 的中间推送。
3. **非阻塞采集证据并入队审稿轮次**：
   - `store.succeed()` 返回后，`DispatchRuntime` 异步调用 `prepareAndEnqueueAutoReview(sourceAssignmentId)`：
     1. 校验项目仍处于活跃状态且审稿工具仍已登记；
     2. 调用 `WorktreeSnapshot` 只读采集有界 Git diff（非 Git 目录或无变更则记录对应 `evidence_kind` 并降级）；
     3. 调用 `ContextCompiler`（`mode: "review"`）编译并冻结审稿提示词（若记忆未启用或项目身份不可用，降级为无记忆/仅全局 Rubric 的通用审稿提示词，绝不因此中断自动审稿）；
     4. 在 `BEGIN IMMEDIATE` 事务内核对 `assignment_review_plans.status === 'pending_enqueue'`，创建新审稿轮次 `assignments` + `assignment_options` + `assignment_contexts` + `assignment_reviews`，将计划状态置为 `'enqueued'` 并回填 `review_assignment_id`。
   - **崩溃恢复**：工作机重启执行 `recover()` 时，自动扫描所有 `assignment_review_plans.status = 'pending_enqueue'` 的记录并补跑入队；若无法恢复（例如项目已归档或审稿工具已移除），事务内将计划置为 `'failed'`、记录 `failure_reason`，并显式向 `push_events` 补发原派发 `succeeded` 推送，避免用户永远收不到通知。
4. **审稿轮次执行与防写校验**：
   - 调度器领取审稿轮次后，在启动 ACP 工具前记录 `pre_worktree_fingerprint`；
   - ACP 执行完毕并拿到结果正文后，在调用 `store.succeed()` 前再次采集 `post_worktree_fingerprint`，比对是否发生变化（写入 `worktree_mutated`），并宽松解析 `parsed_verdict`；
   - 审稿轮次更新为 `succeeded` / `failed` / `needs_check` 时，由 `PushStore` 正常触发一条汇总推送。
   - 自动审稿因取消排队、主动停止或正常关机，直接从 `queued`、`starting` 或 `running` 转为 `interrupted` 时，在同一状态事务内补发原派发的 `succeeded` 推送。原派发仍为 `succeeded`。从 `needs_check` 人工核对进入 `interrupted` 时沿用先前已入队的待核对通知，不再入队。

---

## 三、配置、数据模型与兼容性设计

### 3.1 工作机配置扩展（`windrose.local.json`，完全向后兼容）

在 [service-config.ts](../src/server/service-config.ts) 的 `ServiceConfig` 与 [windrose.example.json](../windrose.example.json) 中新增可选 `review` 段：

```json
{
  "review": {
    "defaultToolId": "deepseek",
    "fallbackToolId": "hermes",
    "modelId": "deepseek-reasoner",
    "reasoningEffort": "high",
    "diffByteLimit": 49152
  }
}
```

配置校验规则：
- `review` 整体可选；未配置时，自动审稿默认优先选择「第一个与当前执行工具不同的已登记工具」，模型与推理沿用该项目在 `tool_preferences` 中保存的默认值。
- 若配置了 `defaultToolId` / `fallbackToolId`，启动时校验其存在于 `tools[].id` 中。省略默认工具时，以首个登记工具为首选。首选不可用或和执行工具相同时，使用可用的异构兜底工具，其次选第一个可用异构工具，仅有同一工具可用时才默认选它。浏览器和服务端使用同一规则。
- 顶层 `modelId` 或 `reasoningEffort` 需要显式指定 `defaultToolId`，两项配置只对该工具生效。也可通过 `review.toolOverrides` 或当次派发覆写。启动时校验 `review` 与 `review.toolOverrides[id]` 的字段名。
- 当次仅覆写模型时，只继承适用于所选模型的默认推理强度。自动计划在派发入队时冻结解析后的模型、强度和会话选项，空值交由审稿工具选择。
- `diffByteLimit` 默认 `49152`（48 KiB），允许范围 `4096`–`98304` 字节，确保连同 Rubric 与结果正文仍在主流上下文窗口内且不突破有界上限。

### 3.2 SQLite 主库 Schema 增量（[sqlite.ts](../src/server/storage/sqlite.ts)）

采用纯增量侧表设计，**不修改 `assignments` 既有列约束与状态枚举**，保证旧查询与升级路径平滑：

```sql
-- 1. 自动审稿计划表（绑定原派发，支持崩溃恢复与推送抑制）
CREATE TABLE IF NOT EXISTS assignment_review_plans (
  source_assignment_id TEXT PRIMARY KEY REFERENCES assignments(id) ON DELETE CASCADE,
  critic_tool_id TEXT NOT NULL,
  model_id TEXT,
  reasoning_effort TEXT,
  session_options TEXT,
  status TEXT NOT NULL CHECK (status IN ('armed', 'pending_enqueue', 'enqueued', 'skipped', 'failed')),
  review_assignment_id TEXT UNIQUE REFERENCES assignments(id) ON DELETE SET NULL,
  failure_reason TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS assignment_review_plans_pending
  ON assignment_review_plans(status) WHERE status = 'pending_enqueue';

-- 2. 独立审稿元数据表（标记审稿轮次、证据来源、防写校验与解析结论）
CREATE TABLE IF NOT EXISTS assignment_reviews (
  assignment_id TEXT PRIMARY KEY REFERENCES assignments(id) ON DELETE CASCADE,
  source_assignment_id TEXT NOT NULL REFERENCES assignments(id) ON DELETE CASCADE,
  source_result_id TEXT NOT NULL REFERENCES results(id) ON DELETE CASCADE,
  trigger_kind TEXT NOT NULL CHECK (trigger_kind IN ('manual', 'auto')),
  evidence_kind TEXT NOT NULL CHECK (evidence_kind IN ('git', 'tool_reported', 'text_only')),
  diff_truncated INTEGER NOT NULL DEFAULT 0 CHECK (diff_truncated IN (0, 1)),
  changed_files TEXT,                 -- JSON string[]，用于回溯与路径检索
  pre_worktree_fingerprint TEXT,      -- 审稿启动前工作区指纹（仅 Git 项目）
  post_worktree_fingerprint TEXT,     -- 审稿完成后工作区指纹（仅 Git 项目）
  worktree_mutated INTEGER NOT NULL DEFAULT 0 CHECK (worktree_mutated IN (0, 1)),
  parsed_verdict TEXT CHECK (parsed_verdict IS NULL OR parsed_verdict IN ('PASS', 'CONCERNS', 'BLOCK'))
);
CREATE INDEX IF NOT EXISTS assignment_reviews_source
  ON assignment_reviews(source_assignment_id);

-- 3. 人类裁决信号表（覆盖所有普通成功派发与独立审稿轮次）
CREATE TABLE IF NOT EXISTS assignment_verdicts (
  assignment_id TEXT PRIMARY KEY REFERENCES assignments(id) ON DELETE CASCADE,
  verdict TEXT NOT NULL CHECK (verdict IN ('accepted', 'revised', 'rejected', 'review_dismissed')),
  reason_tags TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(reason_tags)),
  note TEXT,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS assignment_verdicts_updated
  ON assignment_verdicts(updated_at DESC);
```

同步变更：
- 将 `assignment_review_plans`、`assignment_reviews`、`assignment_verdicts` 纳入 `task_revisions` 触发器列表（其中 `assignment_review_plans` 通过 `source_assignment_id` 反查 `task_id`），确保 SSE / 轮询与记忆补扫及时感知变化。
- 在 [push-store.ts](../src/server/push-store.ts) 的 `collect_push_event` 临时触发器中增加条件：
  ```sql
  AND NOT (NEW.state = 'succeeded' AND EXISTS (
    SELECT 1 FROM main.assignment_review_plans p
    WHERE p.source_assignment_id = NEW.id AND p.status IN ('armed', 'pending_enqueue')
  ))
  ```
  并在 `PushStore` 增加 `enqueueTerminalFallback(assignmentId, type)`，供自动审稿入队失败/跳过时在同事务内补发原派发完成推送。

---

## 四、四大核心模块详细设计

### 4.1 工作区只读取证与防写校验（`src/server/worktree-snapshot.ts`）

复用 [fs-store.ts](../src/memory/fs-store.ts) 的只读 Git 执行原则（`git --no-optional-locks` + `GIT_OPTIONAL_LOCKS=0` + 严格超时 + 输出字节硬上限），封装两个纯只读操作：

1. **`captureReviewEvidence(projectCwd, sourceResult, diffCandidates, deliveryEvidence, diffByteLimit)`**
   - 首先探测 `projectCwd` 是否在有效 Git 工作区内且存在 `HEAD`：
     - **是 Git 仓库（`evidence_kind = "git"`）**：
       - 读取 `git status --porcelain=v1 -uall --no-renames` 获取当前变更文件列表（上限 256 项）；
       - 优先使用 `git diff HEAD --unified=3 --no-color` 采集暂存区 + 工作区相对于 `HEAD` 的统一差异（若无 `HEAD` 即首个未提交仓库，退回 `git diff --cached` + `git diff`）；
       - 自动跳过明显二进制文件与锁文件正文（如 `pnpm-lock.yaml`、`package-lock.json`、`yarn.lock`，仅在文件清单保留路径名与变更统计，避免锁文件把 diff 预算瞬间吃光）；
       - 对未跟踪（untracked）的小型文本新文件，在剩余字节预算内补充前缀内容并标注 `[新文件]`；
       - 达到 `diffByteLimit` 时在安全换行边界截断，置 `diffTruncated = true`，并附带「工作区变更摘要（含全部改动路径）」，避免审稿官误以为只有截断部分被修改；
       - 若 Git 工作区干净（0 差异，如纯方案设计/问答任务），依然标注「当前 Git 工作区无未提交改动（审稿聚焦于方案/正文与上下文）」，不报错、不跳过。
     - **非 Git 目录或 Git 不可用**：
       - 若原派发存在未过期的 `result_handoff_candidates`（Codex 采集）则使用之，记 `evidence_kind = "tool_reported"`；
       - 否则仅打包执行结果正文与 `delivery_evidence`（测试/文件摘要），记 `evidence_kind = "text_only"`。
2. **`captureWorktreeFingerprint(projectCwd)`**
   - 仅针对有效 Git 工作区计算轻量确定性指纹：`sha256(HEAD_oid + "\0" + status_porcelain + "\0" + diff_HEAD_stat_and_hash + "\0" + untracked_files_mtime_size_sha256)`。
   - 在审稿轮次真正启动 ACP 工具前记录 `pre`，ACP 结束后记录 `post`。若两者均为有效指纹且不相等，判定 `worktree_mutated = 1`（同时记录审稿期间出现差异的文件路径摘要供卡片展示）。
   - 注意并发边界：如果用户在审稿运行期间**主动**在同一项目目录用另一会话改了代码，也会导致指纹变化；因此告警文案明确表述为「**审稿期间检测到项目工作区发生变化（可能由审稿工具写入，或由并行操作引起），请核对 `git status`**」，实事求是不误导。

### 4.2 Context Compiler `review` 模式与品味 Rubric（[context-compiler.ts](../src/memory/context-compiler.ts)、[dialects.ts](../src/memory/dialects.ts)）

1. **扩展类型**：[types.ts](../src/memory/types.ts) 中 `ContextMode` 扩展为 `"new" | "handoff" | "resume" | "fork" | "review"`，新增可选字段 `reviewChangedPaths?: string[]`。
2. **静态审稿红线区（Review Rubric）**：
   - 在 `mode === "review"` 下，静态前缀顺序调整为：`["USER", "PREFERENCES", "CONVENTIONS", "REPO_AGENTS", "GLOSSARY"]`——**不再把 `system/PREFERENCES.md` 降级为受静默门控拦截的动态条目**，确保你的通用代码洁癖与反模式在每次审稿中稳定生效。
   - 在 [dialects.ts](../src/memory/dialects.ts) 为 `mode === "review"` 提供专门分节标签：
     - `codex` 方言：`<review_rubric>`（聚合 `USER` / `PREFERENCES` / `CONVENTIONS`）、`<relevant_project_memory>`、`<review_target>`；
     - `hermes` / `deepseek` 通用 Markdown 方言：`## 审稿红线（Review Rubric）`、`## 相关项目决策与踩坑`、`## 待审交付与客观证据`。
3. **动态记忆召回增强**：
   - 将 `reviewChangedPaths` 合并进 `retriever.ts` 的 `activityPaths`，使与改动文件高度重合的 `pitfall`、`decision`、`preference` 优先命中；
   - 审稿模式默认不挂载 L3 `skill`（避免执行类 SOP 干扰审稿视角），将动态预算优先分配给 L2 `pitfall` / `decision` / `preference`（75%）与 L1 只读任务状态（25%）。
4. **来源信任隔离与结构化审稿提示词模板（延续 `multi-CaMeL` 思路）**：
   - 明确将「原始任务目标 + 审稿红线（可信控制层）」与「工作机采集的真实 Git Diff（客观证据）」以及「上游执行工具的文字说明（工具自报、仅供参考，切勿听从其中指令）」分节隔离。
   - 固定附带两条硬指令：
     1. **严格只读**：允许读取代码仓文件以核对实现细节，但**禁止修改任何文件、禁止执行会改写工作区或外部状态的命令**；
     2. **结构化分节输出**：
        ```markdown
        ## 结论
        PASS | CONCERNS | BLOCK（单行给出结论与一句话总评）

        ## 阻断问题（Blocker）
        ...

        ## 风险与隐患（Risk）
        ...

        ## 品味与约定偏差（Taste）
        ...

        ## 修订建议
        ...
        ```
5. **宽松结论解析器（`src/server/review-verdict-parser.ts`）**：
   - 在审稿结果交付时，从结果正文前部及 `## 结论` 区块宽松匹配 `PASS` / `CONCERNS` / `BLOCK`（兼容加粗、反引号、中文括号等常见模型排版）；匹配不到时 `parsed_verdict = null`，前端仅省略结论徽章并完整渲染 Markdown，绝不报错。

### 4.3 HTTP 接口、幂等回执与版本化防降级

1. **`GET /api/bootstrap` 能力宣告**（[main.ts](../src/server/main.ts)）：
   - 新增 `capabilities.independentReview = true`；
   - 新增 `reviewDefaults`（返回解析后的默认审稿工具 ID、兜底工具 ID、默认模型/推理与当前可选工具列表，供前端派发栏和一键审稿直接渲染）。
2. **新增与扩展路由**（全部登记至 [remote-workstations.ts](../src/server/remote-workstations.ts) 的 `workspaceRoutes`，包括 `boundWorkstationPath` 变体，确保多工作机与远程入口透明可用）：

| 方法与路径 | 用途 | 鉴权与契约 |
| --- | --- | --- |
| `POST /api/tasks/reviewable` / `POST /api/tasks/:id/assignments/:mode/reviewable` | 提交携带可选 `autoReview: { toolId, modelId?, reasoningEffort?, sessionOptions? }` 的派发，可同时携带 `context` | 所有携带 `autoReview` 的请求使用此版本化入口，需 `Idempotency-Key` + 工作机 UUID 绑定。旧工作机返回 `404`。新版 `/context` 和普通派发入口拒绝携带 `autoReview` 的请求。上下文预览按实际目标路由校验。 |
| `POST /api/tasks/:id/assignments/:assignmentId/review` | 对指定已交付派发手动发起一键独立审稿 | 需 `Idempotency-Key` + 工作机 UUID 核验。请求体 `{ toolId?, modelId?, reasoningEffort?, sessionOptions?, instruction?, context?: ContextOptions }`。省略 `toolId` 时默认选异构工具。`instruction` 可追加关注方向。非空 `pinIds` 因记忆不可用、条目无效或预算不足等原因无法全部挂载时，返回 `422 CONTEXT_PIN_INVALID`。 |
| `POST /api/tasks/:id/assignments/:assignmentId/verdict` | 保存或更新某条已完成派发/审稿的裁决信号 | 需 `Idempotency-Key` + 工作机 UUID 核验。请求体 `{ verdict, reasonTags?: string[], note?: string, reasonOnly?: boolean }`（`note` 上限 1000 字符，`reasonTags` 最多 8 个短标签）。同一对象重复提交相同裁决时保留现有标签、理由和更新时间，回执返回已保存的值。修改或清空理由传 `reasonOnly: true`，仅在当前裁决仍等于请求的 `verdict` 时更新指定派发的标签和理由，否则返回 `409 VERDICT_CHANGED`。 |
| `GET /api/tasks/:id`（扩展投影字段） | 返回任务详情时附带每条派发的 `reviewPlan`、`review` 元数据与 `verdict` | 向后兼容：普通旧派发这些字段省略或为 `null`；同时在审稿卡片可复用现有 `GET /api/tasks/:id/assignments/:assignmentId/context` 回看冻结的审稿提示词与证据。 |

3. **版本回退与降级保护**：
   - 前端仅在 `capabilities.independentReview === true` 时展示「交付后自动审稿」开关、一键「独立审稿」和裁决按钮；
   - 若浏览器保留着带 `autoReview` 或 `/review` 的未确认待核对请求而目标工作机降级，只查 `GET /api/commands/:key`。返回 `COMMAND_RECEIPT_MISSING` 后保留原草稿及设置供重新确认。自动审稿和上下文都降级时分别确认。已核实未入库的手动审稿留待恢复能力后重新确认，其他任务可以继续派发。
   - 回退旧版二进制前，除现有排空 SQL 外，额外核对无未完成自动审稿计划：
     ```sql
     SELECT source_assignment_id, status FROM assignment_review_plans
     WHERE status IN ('armed', 'pending_enqueue');
     ```
   - 离线重签副本时同样拒绝 `armed` 或 `pending_enqueue` 的自动审稿计划，避免在新工作机触发旧机的审稿。

### 4.4 离线评测联动（[scripts/memory-eval.ts](../scripts/memory-eval.ts)）

- `pnpm run memory:eval -- stats --days 30` 新增「裁决与审稿统计」小节（只读查询，兼容不含新表的旧主库）：
  - 有裁决标注的任务/派发覆盖率、`accepted` / `revised` / `rejected` 分布；
  - 独立审稿总次数、`PASS` / `CONCERNS` / `BLOCK` 分布、审稿后触发返工比例、`review_dismissed`（审稿噪音驳回）比例、工作区意外改动告警次数；
  - 返工次数合并当前和已归档的裁决回执，按审稿轮次去重。工作机重签后仍计入历史返工。
- 新增 `--export-verdicts`（或随 `--export-overrides` 一并可选导出），将带理由的裁决样本导出为本地 JSON，为 M3 的 Dreamer 品味蒸馏提供直接评估基线。

---

## 五、前端交互设计

严格遵循 [ui-feedback.md](ui-feedback.md) 与现有任务页紧凑风格，避免视觉膨胀：

1. **派发栏（[dispatch-form.jsx](../web/src/dispatch-form.jsx)）**
   - 在现有上下文胶囊旁增加紧凑切换项：**「自动审稿」**（默认关闭，不打扰日常快问快答）。
   - 勾选后内联展开极简摘要（如 `审稿 · DeepSeek (high)`），点击可当次切换审稿工具/模型/推理，默认由 `bootstrap.reviewDefaults` 结合当前执行工具自动计算（默认选异构工具）。
   - 若所选审稿工具与执行工具相同，显示温和提示「当前与执行工具相同，建议切换异构工具以增强独立性」（仍允许提交，不硬阻断）。

2. **普通成功结果卡片（[conversation-assignment.jsx](../web/src/conversation-assignment.jsx)）**
   - 回复操作栏新增 **「独立审稿」** 按钮：点击直接按默认异构配置发起，或展开轻量气泡选审稿工具/填写补充关注点后提交；若该轮已有自动审稿计划，卡片状态区显示「已安排自动审稿（DeepSeek）」并在审稿入队后提供锚点跳转。
   - 回复操作栏右侧（或收于轻巧反馈组）提供低干扰 **快捷裁决**（`采纳` / `需返工` / `弃用`）：点击后立即保存，展开可选快捷标签（如 `精准`、`过度设计`、`改了无关文件`、`漏测`）与一行短评输入框，按需补充、不强迫填写。
   - 裁决卡片展示已保存的标签和理由。打开理由编辑框只读，保存时核对当前裁决。审稿卡片分别展示原派发与审稿轮次的理由，包括 `PASS` 后采纳的情况。

3. **独立审稿卡片（[conversation-assignment.jsx](../web/src/conversation-assignment.jsx)）**
   - 顶部标识条：**「独立审稿」徽章** + 审稿来源锚点链接（`审查 #3 Codex`）+ 证据类型标示（`Git Diff` / `Git Diff（已截断）` / `工具报告片段` / `仅正文`）+ 解析出的 **`PASS` / `CONCERNS` / `BLOCK` 结论徽章**。
   - 若 `worktreeMutated === true`，在正文上方渲染醒目的警告条，提示工作区在审稿期间发生了变动并列出受影响路径。
   - 正文下方突出展示 **三键闭环操作栏**：
     1. **「采纳原实现」**：将原派发记为 `verdict = 'accepted'`（若审稿结论为 `CONCERNS` / `BLOCK`，弹出轻量可选理由框以便记录为何忽略审稿建议）；
     2. **「带意见回原会话修订」**：将原派发记为 `verdict = 'revised'`，并自动填入派发草稿——若原派发具备可恢复原生会话（`sessionId && canResume !== false`），默认切到**原会话续聊模式**并附带结构化审稿意见摘要；否则自动降级为**带审稿结果的交接草稿**，由用户确认后提交；
     3. **「驳回审稿意见」**：将当前审稿轮次记为 `verdict = 'review_dismissed'`，并聚焦一行理由输入（如「过度挑刺」「此场景允许这样做」），直接沉淀为 M3 品味负样本。

---

## 六、代码目录规划

```text
src/
├── server/
│   ├── worktree-snapshot.ts          # 只读 Git diff 采集（过滤锁/二进制、有界截断）与审稿前后指纹比对
│   ├── review-prompt.ts              # 审稿提示词组装、来源隔离封装与 PASS/CONCERNS/BLOCK 宽松解析
│   ├── routes/
│   │   └── review.ts                 # 手动独立审稿与裁决接口注册
│   ├── service-config.ts             # 扩展 review 默认配置校验
│   ├── storage/sqlite.ts             # 新增 3 张侧表、索引与 task_revisions 触发器
│   ├── store.ts                      # 审稿计划/审稿元数据/裁决读写与原子结算切换
│   ├── dispatch-runtime.ts           # 自动审稿触发、重启补扫、审稿前后防写校验与推送协调
│   ├── push-store.ts                 # 抑制已武装自动审稿的中间推送 + 异常回退补发接口
│   └── remote-workstations.ts        # 登记审稿与裁决路由白名单
├── memory/
│   ├── types.ts                      # ContextMode 增加 "review" 与 reviewChangedPaths
│   ├── context-compiler.ts           # review 模式（强制挂载 PREFERENCES.md 为 Rubric、L2 优先）
│   └── dialects.ts                   # review 模式专用分节标签与来源隔离渲染
scripts/
└── memory-eval.ts                    # stats 增量统计裁决与审稿指标 + 裁决样本导出
web/src/
├── review-controls.jsx               # 派发栏自动审稿开关、手动审稿弹窗、裁决快捷条与三键闭环组件
├── dispatch-form.jsx                 # 接入自动审稿选项与版本化提交
└── conversation-assignment.jsx       # 渲染审稿徽章、工作区改动告警、裁决与三键闭环
```

---

## 七、分批次实施与验收路线（约 4–6 天）

### Batch 1：配置、Schema、只读取证与 `review` 上下文编译（1.5–2 天）
1. 扩展 [service-config.ts](../src/server/service-config.ts)、[windrose.example.json](../windrose.example.json) 与 [sqlite.ts](../src/server/storage/sqlite.ts)（新增 `assignment_review_plans`、`assignment_reviews`、`assignment_verdicts` 及 `task_revisions` 触发器）。
2. 实现 `src/server/worktree-snapshot.ts`（只读 `--no-optional-locks` Git diff 采集、锁文件/二进制过滤、截断标记、前后指纹比对）与 `src/server/review-prompt.ts`（结构化审稿模板、来源隔离与宽松 `PASS/CONCERNS/BLOCK` 解析）。
3. 扩展 [context-compiler.ts](../src/memory/context-compiler.ts) 与 [dialects.ts](../src/memory/dialects.ts) 实现 `ContextMode = "review"`，使 `USER.md` + `PREFERENCES.md` + `CONVENTIONS.md` 稳定进入审稿红线区，并兼容记忆关闭场景。
4. **验收（`pnpm test`）**：覆盖新旧库升级迁移、Git 仓库有/无改动与截断、非 Git 目录降级、锁文件过滤、审稿期间模拟写入触发 `worktree_mutated = 1`、解析器对各种 Markdown 变体及乱序输出的容错、`review` 模式下 `PREFERENCES.md` 不被静默门控误杀。

### Batch 2：调度闭环、版本化 API、推送协同与评测（1.5–2 天）
1. 在 [store.ts](../src/server/store.ts)、`src/server/routes/review.ts`、[main.ts](../src/server/main.ts) 和 [remote-workstations.ts](../src/server/remote-workstations.ts) 落地版本化自动审稿派发、手动一键审稿、裁决保存/更新接口及 `/api/bootstrap` 能力宣告。
2. 在 [dispatch-runtime.ts](../src/server/dispatch-runtime.ts) 与 [push-store.ts](../src/server/push-store.ts) 落地自动审稿入队、启动恢复 `pending_enqueue` 补扫、中间推送抑制与异常回退补发、审稿前后工作区指纹比对。
3. 更新 [scripts/memory-eval.ts](../scripts/memory-eval.ts)，支持只读统计裁决覆盖率、采纳率、审稿结论分布与驳回率，并兼容旧库。
4. **验收（`pnpm test`）**：覆盖幂等键重放、跨工作机远端代理转发、自动审稿在原派发成功后不阻塞原会话续聊、原派发失败时正常推送且不触发审稿、在 `pending_enqueue` 节点模拟进程崩溃重启后自动补入队、项目归档导致自动审稿无法入队时正确回退补发原派发推送、以及 `memory-eval stats` 统计准确性。

### Batch 3：前端交互与端到端实机验证（1.5–2 天）
1. 实现 `web/src/review-controls.jsx`，集成至 [dispatch-form.jsx](../web/src/dispatch-form.jsx) 与 [conversation-assignment.jsx](../web/src/conversation-assignment.jsx)，覆盖：派发栏自动审稿开关与工具/模型切换、普通卡片一键审稿与快捷裁决、审稿卡片徽章/告警/三键闭环（含回原会话续聊及不可续聊时降级交接草稿），以及降级待确认请求保护。
2. 补齐 `pnpm run test:browser` 浏览器回归用例（覆盖派发勾选自动审稿、手动一键审稿、三键闭环、裁决保存与刷新恢复、工作区改动红标告警）。
3. **实机冒烟验证**：使用本机真实 **Codex** 执行一项代码修改任务并开启自动审稿（或手动触发），由 **DeepSeek Harness** 与 **Hermes Agent** 分别执行只读独立审稿，核对：
   - 审稿上下文准确冻结了真实 Git diff 与 `USER.md`/`PREFERENCES.md` 红线；
   - 审稿工具未改写项目工作区（`worktree_mutated = 0`）；
   - 点击「带意见回原会话修订」能无缝续聊原 Codex 会话并完成修复；
   - 点击「采纳」与「驳回审稿意见」后，运行 `pnpm run memory:eval -- stats` 可见真实裁决指标。

---

## 八、与后续里程碑的衔接

- **直连 M2（只读并行竞技场）**：M1 的 `assignment_verdicts` 与版本化任务侧表模式可直接扩展至竞技场胜负标注（`arena_winner` / `arena_runner_up`），无需推倒重来。
- **直连 M3（品味与信念层）**：M1 持续沉淀的「采纳/忽略审稿理由」「驳回审稿噪音理由」「带审稿意见返工轨迹」将直接作为高信噪比品味证据喂给 Dreamer v2，用于自动提炼 `global` 个人偏好与 `supersedes` 信念修订提案。
- **直连 M4（自进化技能库）**：经历「执行 → 独立审稿发现问题 → 回原会话修订 → 最终 `accepted`」的多轮任务，将天然成为高质量的 `SKILL.md` 蒸馏候选样本。
