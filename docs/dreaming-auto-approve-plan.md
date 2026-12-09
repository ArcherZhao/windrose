# Windrose Dreaming 低风险提案自动准入与事后纠偏方案

本文档承接 [Dreaming 提案审核建议方案](dreaming-proposal-review-plan.md#实施与验收) 的后续演进，解决「全量事前审批导致收件箱积压、记忆库长期冷启动」的实际使用摩擦。

核心思路是将记忆准入从**全量事前人工门控（Pre-gate）**升级为**分级自治 + 事后可逆纠偏（Tiered Auto-Admit + Post-hoc Correction）**：由来源工作机在严格程序护栏下自动放行低风险、高证据完整度的项目事实与踩坑，同时保持白盒 Markdown、Git 留痕、Context Inspector 一键过时与原有人工审批主权不变。

---

## 一、分级准入边界（安全铁律）

| 层级 | 涵盖范围 | 处置方式 | 安全边界与纠偏机制 |
| --- | --- | --- | --- |
| **Tier 1：模型自动入库** | 全部证据来源项目均显式列于 `autoApproveProjectIds`，`kind ∈ {fact, pitfall}`，后台审核（[dream-review.ts](../src/memory/dream-review.ts)）结论为 `approve` **且** `riskTier === "low"`，并通过全部程序门禁（可选：开启 `autoApproveRevised` 后涵盖 `revise` 修订稿二次复审通过） | **来源工作机后台原子独占新建**至 `projects/<projectKey>/facts/<proposalId>.md`，从收件箱移除原提案 | ① **可恢复的内核级只增不改**：暂存文件绑定到写意图，仅在 `apply()` 全部校验通过后以 `linkSync` 独占发布，目标已存在时原子返回 `EEXIST`；文件系统不支持原子链接发布时退回人工收件箱；<br>② 强制锁定 `trust: "tool_output"`、`confidence <= 0.65`、`admitted_by: "auto_review"` 与实际审核模型 `admitted_model`；<br>③ 写入后进入 Memory Center「近期自动入库」视图，支持一键「标为过时（Supersede）」或普通编辑（保留来源与信任级）；<br>④ 检索时仍受静默门控与「工具报告·仅供参考」隔离标签约束。 |
| **Tier 2：确定性噪音自动清理（可选）** | 开启 `autoDismissDuplicates: true` 后，由程序确定性判定为**完全重复**（`sameReviewContent` 命中同项目有效记忆）且全部证据来源项目均已授权的提案 | **后台自动驳回**（移除收件箱文件，记录 `actor = "dream-auto"`, `decision = "reject"`） | 仅限程序确定性重复，**不依赖模型主观判断自动删除**，避免误删有价值条目。 |
| **Tier 3：严格人工门控（永不自动放行）** | ① `system/USER.md`、`system/PREFERENCES.md`、`CONVENTIONS.md`、`iron_rule`；<br>② 全部 `decision` 与 `preference`；<br>③ 审核结论为 `defer`、审核失败/暂不可用、存在同项目冲突或需修订已有条目的提案；<br>④ 命中高风险领域（权限/授权/凭据、生产发布/生产放行/验收放行、正式数据资格、时点状态）——无论审核建议是否为 `approve`，均由双层高风险门禁拦截；<br>⑤ 共享 `memoryKey` 下任一证据来自未授权项目，或超过每日配额、或底层文件系统不支持原子独占发布的提案 | **继续留在待审收件箱（Inbox）**，沿用现有审核建议与人工审批流程 | 将「建议人工批准」与「允许机器自动入库」解耦，守住高风险决策与最高信任级控制指令边界。 |

---

## 二、配置扩展（`windrose.local.json`，完全向后兼容）

在 [config.ts](../src/memory/config.ts) 的 `memory.dreaming` 下，Phase 1 提供 `autoApproveProjectIds` 和 `autoApproveDailyLimit`。自动准入默认关闭，必须按项目显式授权。`autoApproveRevised` 和 `autoDismissDuplicates` 随 Phase 2 开放：

```json
{
  "memory": {
    "dreaming": {
      "enabled": true,
      "baseUrl": "http://127.0.0.1:8001/v1",
      "model": "Qwen4-35B-A3B-oQ8e-mtp",
      "reviewProjectIds": ["windrose"],
      "autoApproveProjectIds": ["windrose"],
      "autoApproveRevised": false,
      "autoDismissDuplicates": false,
      "autoApproveDailyLimit": 12
    }
  }
}
```

配置校验规则：
- `autoApproveProjectIds`：默认 `[]`，必须是非空项目 ID 字符串数组（去重）。**强制要求每个 ID 同时属于 `reviewProjectIds`**（否则启动直接报错，防止跳过审核直接自动放行）。
- `autoApproveRevised`：默认 `false`，布尔值。关闭时仅放行原始结论为 `approve` 的提案；开启时允许对 `revise` 产出的 `suggestedContent` 执行一次独立复审，仅当复审结果为 `approve`、`riskTier === "low"` 且全部程序门禁通过时才自动落盘。
- `autoDismissDuplicates`：默认 `false`，布尔值。仅对 `sameReviewContent` 程序确定性重复项生效。
- `autoApproveDailyLimit`：默认 `12`，允许整数范围 `1..100`。按来源工作机 **UTC 受理日** 限流（含已提交与在途占额），防止模型异常漂移或崩溃恢复时突破每日配额；满额时提案保留在 Inbox，后续空闲轮重新查询余额。

---

## 三、两阶段空闲调度（消化积压、跳过终态冲突与策略重判）

现有 [write-service.ts](../src/memory/write-service.ts#L319-L357) 的 `reviewOne()` 会跳过已存在 `status === "ready"` 审核记录的提案。为了统一消化——① 启用前已有新版 `ready` 的存量提案；② 升级前缺少 `riskTier` 的旧版 `ready` 提案；③ 当日超配额留箱、次日恢复的提案；④ 新增授权项目或重启后的积压——并避免队首终态冲突造成队列空转，将空闲后台步骤拆分为**两阶段独立扫描**（串行执行，每次空闲唤醒最多推进 1 条提案）：

1. **阶段 A：结算已有新版 `ready` 审核记录的待决提案（`autoAdmitOne()`）**
   - 扫描 `inbox/` 中属于本机、尚未在 `memory_inbox_decisions` 结清、且已有 `status === "ready"` **并包含 `riskTier`** 的提案；
   - **优先按主库持久状态跳过不可重试版本（防队首空转）**：
     - 对每条提案按确定性幂等键 `(dreamAutoActor, autoRequestId)`（`autoRequestId = "auto:" + proposalId + ":" + proposalEtag.slice(0, 16)`）查询主库：
       - 若 `memory_write_intents` 已存在该键（无论 `pending`、`applying`、`needs_review`、`completed` 还是 `conflict`——其中 `pending`/`applying` 由 `recover()` 推进，`needs_review` 等人工结清，`conflict`/`completed` 已终态），**立即跳过并继续扫描下一条提案**；
       - 若 `command_receipts` 已存在该键的终态回执（例如先前因目标 `EEXIST` 或文件系统不支持 `linkSync` 落盘的 `409` 冲突回执），**立即跳过并继续扫描下一条提案**（重启后仍生效，不依赖内存缓存）；
     - 只有当原提案文件在磁盘上更新为新 `etag`（从而产生新 `autoRequestId`）时，才重新进入自动准入评估；
   - **区分“内存跳过缓存”与“动态配置/配额条件”**：
     - 进程内维护跳过缓存，键为 `(proposalId, proposalEtag, reviewCreatedAt, policyFingerprint)`，其中 `policyFingerprint` 覆盖当前生效的 `autoApproveProjectIds`、`autoApproveRevised` 与 `autoDismissDuplicates`；
     - **配置变化自动重判**：修改 `autoApproveProjectIds` 等策略重启后，`policyFingerprint` 变化，原先因「来源项目未授权」跳过的提案（未写入 `memory_write_intents` 或 `command_receipts`）会自动重新参与评估；
     - **余额按轮直查（不做逐提案满额缓存）**：每轮阶段 A 扫描开头直接查询一次主库当日配额余额（`SELECT COUNT(*) FROM memory_auto_approve_quota WHERE quota_day = ? AND state IN ('reserved', 'committed')`），若已达 `autoApproveDailyLimit` 则本轮直接跳过阶段 A，**不写入 `memory_write_intents`、`command_receipts` 或逐提案内存跳过缓存**；这样不仅跨 UTC 日自动恢复，而且**同日内前序在途意图若确认未发布并退额（`'released'`），后续等待中的提案 B 在下一空闲周期即可立即继续受理**（最终占额仍在 Phase A 受理事务内原子校验）；
     - **内容固有拦截防空转**：同一 `(proposalId, proposalEtag, reviewCreatedAt, policyFingerprint)` 下因 `kind` 不符、`recommendation === "defer"`、`riskTier !== "low"`、高风险规则命中、`related` 冲突或对照集已过期而被拦截的提案，命中内存缓存后跳过并继续扫描后续提案。
2. **阶段 B：审核未审提案 + 升级补审旧版 `ready` 提案（`reviewOne()`）**
   - 当阶段 A 本轮未执行自动落盘时，扫描满足以下任一条件的提案（每次 1 条）：
     1. 尚无审核记录，或处于可重试的 `pending` 状态；
     2. 属于已开启 `autoApproveProjectIds` 对应项目、已有 `status === "ready"` 记录但**缺少 `riskTier` 字段**的旧版存量审核记录——对其按新版审核提示词执行**一次性重审**，覆盖更新该版本的 `memory_dream_reviews`（重审沿用原有重试上限，若失败则保留原旧版人工建议不破坏展示，并标记该版本不再重复自动补审，防止死循环）；
   - 新审核或旧版补审成功写入 `memory_dream_reviews` 后，由下一空闲周期的阶段 A 统一执行自动准入结算。

---

## 四、自动准入的 9 道硬门禁（全部通过才允许落盘）

在 `src/memory/dream-auto-approve.ts` 实现纯函数与确定性校验，以下 9 道门禁**缺一不可**：

1. **写入主权与身份核验**：当前工作机 `this.writable === true`，提案 `sourceWorkstationUuid` 等于本机 `workstationUuid`，且 `memory_inbox_decisions` 中尚无该 `proposalId` 的任何决定。
2. **文件版本一致性**：重读磁盘 `inbox/<proposalId>.json`，确认当前 `etag` 与本次审核的 `proposalEtag` 完全一致。
3. **按原始证据归属项目验证授权（防共享 `memoryKey` 越权）**：
   - 严禁仅凭提案路径或 `projectKey` 判断是否命中 `autoApproveProjectIds`；
   - 必须逐条解析提案的**全部** `evidenceRefs`，核对主库交付时冻结的 `(projectId, projectKey, projectMetadata)`（复用 [main.ts](../src/server/main.ts#L451-L462) 的证据归属核验逻辑）：
     - 每一条 `evidenceRef` 都必须可在本机读回且对应活跃未归档的注册项目；
     - 每一条 `evidenceRef` 所属的注册 `projectId` **全部**属于 `autoApproveProjectIds`，且每个来源项目的当前验证身份均与提案 `projectKey` 一致；
     - 只要有任一证据来自未授权项目或缺少可验证 `projectId`，立即拦截留给人工。
4. **路径与类型硬白名单**：
   - `proposal.path` 必须匹配 `^projects/<projectKey>/facts/[a-z0-9._-]+\.md$`；
   - `proposal.kind` 必须为 `"fact"` 或 `"pitfall"`（严禁放行 `decision`、`preference`、`iron_rule`、`skill`、`intention`）；
   - `proposal.scope` 必须等于 `project:<projectKey>`，且 `project.meta.json` 身份有效。
5. **双层高风险内容门禁（模型结构化分级 + 程序确定性护栏）**：
   - **模型侧结构化字段**：扩展 [dream-review.ts](../src/memory/dream-review.ts) 输出必填字段 `riskTier: "low" | "high"` 与可选 `riskFlags: string[]`。审核提示词明确规定：凡涉及**生产发布/生产放行/生产验收通过**、**权限/审批/授权/凭据/安全策略**、**正式数据资格/账务口径**、或**单次时点状态/进度快照**，无论是否建议人工批准，模型都**必须**标记 `riskTier = "high"`。缺少 `riskTier` 的旧版审核记录一律不得直接放行（需先经阶段 B 一次性补审）；
   - **程序侧确定性兜底**：在 `dream-auto-approve.ts` 内置保守的中英文高风险规则检测，对提案标题、正文及 `citations` 文本进行二次核验（覆盖生产放行/生产验收/上线发布/权限授权/审批放行/密钥凭据/数据资格等已知模式）。只要 `review.riskTier !== "low"` 或 `review.riskFlags?.length > 0` 或命中程序高风险模式，一律拦回人工收件箱；
   - **边界说明**：模型分级与关键词规则用于拦截已知高风险模式，不能在理论上保证零漏判；未知措辞的漏判率须在试点阶段通过人工抽查持续核验与收紧。
6. **审核结论与引用完整性**：
   - `review.status === "ready"` 且 `review.recommendation === "approve"`；
   - `review.citations.length >= 1`，且每条引用的 `ref` 均属于 `proposal.evidenceRefs`；
   - `review.related` 数组为空（模型未发现任何同项目重复或冲突）。
7. **对照集新鲜度校验（防竞态冲突）**：
   - 重新调用 `review.candidates(project, proposal)` 取得当前同项目候选列表；
   - 确认未出现 `sameReviewContent` 重复项，且 `review.compared` 中记录的已有条目 `etag` 均未变化、候选集未新增高相关条目。
8. **元数据安全收敛（准确溯源审核模型）**：
   - `savedReview()` 读取 `memory_dream_reviews` 时一并读回持久化的 **`model` 列**（[write-service.ts](../src/memory/write-service.ts#L348)）；
   - 自动准入落盘前由程序重写 Frontmatter，强制锁定：
     - `trust: "tool_output"`、`confidence: 0.65`、`admitted_by: "auto_review"`；
     - `admitted_model` **严格取自本次审核记录持久化的 `memory_dream_reviews.model`**（而非当前配置中的 `dreaming.model`，防止切换模型后旧 `ready` 记录写错审计来源）；
     - 保留原 `id`、`scope`、`kind`、`evidence_refs`、`paths`、`entities`、`tags`；
   - 若通过 `autoApproveRevised` 放行修订稿，强制核验修订稿未篡改 `id`、`scope`、`kind`、`evidence_refs`。
9. **按受理日事务内原子占额（防在途写入漏算）**：
   - 在主库新增轻量配额账本表 `memory_auto_approve_quota`（与 `memory_write_intents` 同一数据库事务维护）：
     ```sql
     CREATE TABLE IF NOT EXISTS memory_auto_approve_quota (
       request_id TEXT PRIMARY KEY,
       quota_day TEXT NOT NULL,            -- UTC 受理日 YYYY-MM-DD
       state TEXT NOT NULL CHECK(state IN ('reserved', 'committed', 'released')),
       updated_at TEXT NOT NULL
     );
     CREATE INDEX IF NOT EXISTS memory_auto_approve_quota_day
       ON memory_auto_approve_quota(quota_day, state);
     ```
   - **Phase A 受理事务内原子校验并占额**：在与 `INSERT INTO memory_write_intents` **同一事务**中查询 `SELECT COUNT(*) FROM memory_auto_approve_quota WHERE quota_day = ? AND state IN ('reserved', 'committed')`：
     - 若已达 `autoApproveDailyLimit`，事务不插入意图、不写入 `command_receipts` 终态回执，直接返回配额已满，提案留箱等待后续空闲轮查询余额；
     - 若未达上限，在同事务写入 `(request_id, todayUtc, 'reserved', now)`；
   - **恢复沿用原名额、跨日不串账**：重启恢复重跑 `pending`/`applying` 意图时直接沿用已有的 `'reserved'` 槽位，**绝不二次占额**，跨日完成仍归属原受理日 `quota_day`；
   - **终态结算（按目标文件实际发布结果决定是否退额）**：
     - 意图最终完成（`completed`，含人工结清 `applied`）→ 同事务置为 `'committed'`；
     - 人工结清 `keep_current` 时按磁盘现状判定：若保留了本次自动发布的目标记忆文件（含 `provenResult()` 已确认全部落盘、或目标文件内容与本次待写正文一致 `similarFile(root, targetFile) === "done"`），仍置为 **`'committed'`**（不退额）；仅当确认没有留下本次发布的目标文件时才置为 **`'released'`**；
     - 未发生目标发布的冲突终态（如 `EEXIST` / `ENOTSUP` / 人工抢先决策）→ 同事务置为 `'released'`，自动退还当日配额。

---

## 五、可恢复的原子独占新建、写前意图与人工结清契约

### 1. 绑定写意图的原子独占新建原语（只清理不误发 + 严格目录同步顺序）
现有 [root-owner.ts](../src/memory/root-owner.ts#L69-L87) 的 `atomicText()` 在 `verify()` 后调用 `renameSync`，会在外部并发创建同名文件时静默覆盖对方；而 `linkSync` 若在清理暂存名之前崩溃，目标文件会保留 `nlink === 2n` 并被 [root-owner.ts](../src/memory/root-owner.ts#L34-L38) 的 `regularFile()` 拒读；`O_EXCL` 直接写最终文件名则可能在中断时暴露半截 Markdown。

修正契约将**「残留暂存对账（只清理、绝不发布）」**与**「校验通过后的正式发布」**严格分离：

1. **持久化暂存路径**：
   - 在 [write-intent.ts](../src/memory/write-intent.ts) 的 `DesiredFile` 中新增 `createOnly?: boolean` 与 `stagingPath?: string`；
   - 在 Phase A 持久化 `WritePlan` 时，为每个 `createOnly: true` 的文件预先生成确定性暂存路径：`.windrose-local/staging/<sha256(actor + requestId + file.path).slice(0, 32)>.tmp`（位于已纳入 `.git/info/exclude` 与 `isMemoryPrivateFile` 的 `.windrose-local/` 内）；
2. **残留暂存对账 `reconcileCreateStaging(root, file)`（纯清理原语，严禁创建或发布任何目标文件）**：
   - 仅使用 `lstatSync(..., { bigint: true, throwIfNoEntry: false })` 检查 `stagingPath` 与目标 `filename`，按三类状态处理：
     - **Case A（`linkSync` 已成功、清理 `stagingPath` 前崩溃）**：`stagingPath` 与 `filename` 均存在且均为普通文件，两者 `(dev, ino)` 相同且 `target.nlink === 2n` → **先执行 `syncDir(dirname(filename))`** 确保目标目录项已持久化落盘，再 `unlinkSync(stagingPath)` + `syncDir(dirname(stagingPath))`，目标恢复为 `nlink === 1n`；若 `target.nlink > 2n`（存在外部额外硬链接），停止清理并保留给后续检查触发 `needs_review`；
     - **Case B（`linkSync` 前崩溃：`stagingPath` 存在而 `filename` 不存在）**：**只清理 `unlinkSync(stagingPath)` + `syncDir(dirname(stagingPath))`，绝不发布或创建 `filename`**；
     - **Case C（外部并发创建了同名目标：`stagingPath` 与 `filename` 均存在但 `(dev, ino)` 不同）**：先在原写意图中持久化冲突，再清理 `stagingPath` 及同步其目录，保留外部目标。即使终态回执写入失败，恢复也能沿用冲突结论。
3. **严格区分 `apply()` 与 `provenResult()` / `resolve()` 的职责**：
   - **仅 `apply()` 允许发布新文件**：
     1. `apply()` 入口持根锁，先对 `WritePlan` 中所有带 `stagingPath` 的文件执行 `reconcileCreateStaging()`（纯清理，零发布）；
     2. 随后完整执行既有的 `verifyPending()`（`pending` 态）或 `applyPlan()` 入口的 `similarFile()`、`removalState()`、`validGuards()` 校验（[write-intent.ts](../src/memory/write-intent.ts#L370-L376)）——若崩溃期间原提案 ETag 或任意 guard 已变化，直接中止进入 `conflict` / `needs_review`，**绝不会在校验前提前创建记忆**；
     3. **仅当全部校验通过**且目标仍处于 `expected`（尚未存在）时，`applyFile()` 才调用 `atomicCreateText(stagingPath, filename, content)`：
        - 以 `openSync(stagingPath, "wx", 0o600)` 写入完整 UTF-8 并 `fsyncSync`，再 `syncDir(dirname(stagingPath))`；
        - 调用 **`linkSync(stagingPath, filename)`** 独占发布（**无 `O_EXCL` 直写最终文件降级**）；
        - `linkSync` 成功后立即 **`syncDir(dirname(filename))`**，再 `unlinkSync(stagingPath)` + `syncDir(dirname(stagingPath))`；
        - 若 `linkSync` 抛出 `EEXIST` 或文件系统不支持错误（`ENOTSUP` / `EXDEV` / `EPERM` / `EACCES`），写意图先持久化该结果，再清理 `stagingPath`。由于未对目标产生副作用，意图收口为 `conflict` 并退额，提案留箱走人工审批。
   - **`provenResult()` 与 `resolve()` 只核实与清理，绝不发布**：
     - [write-intent.ts](../src/memory/write-intent.ts#L652) 的 `resolve()` 在核对现状前先执行 `reconcileCreateStaging()`：
       - 若崩溃在 Case A（硬链接已建立），对账先 `syncDir(targetDir)` 再清理暂存，目标恢复单链接并可由 `provenResult()` 准确核验已落盘；
       - 若崩溃在 Case B（目标从未发布），对账仅删除孤儿暂存文件，操作者选 `keep_current` 时保持目标不存在、释放全部资源并退还配额，绝不会在人工结清时意外发布正式文件。

### 2. 写前意图复用与 `needs_review` 人工结清打通
- **专用受管后台操作者**：后台自动准入与自动驳回统一使用 `export const dreamAutoActor = "dream-auto"`，确定性幂等键为 `requestId = "auto:" + proposalId + ":" + proposalEtag.slice(0, 16)`；
- **维护页列表扩展**：[write-service.ts](../src/memory/write-service.ts#L242-L255) 的 `overview().writeIntents` 同时列出 `ownerActor` 与 `dreamAutoActor` 的待核对意图，每条记录返回 `actor` 字段（UI 对 `dream-auto` 标注「后台自动准入」）；
- **人工结清接口扩展**：
  - `POST /api/memory/write-intents/:requestId/resolve` 接受可选参数 `originalActor?: string`（省略时默认当前操作者 `actor`）；
  - 服务端严格白名单校验：仅允许 `targetActor === actor || targetActor === dreamAutoActor`；
  - `resolve()` 按 `(targetActor, originalRequestId)` 查找原 `needs_review` 意图，在**同一事务**内将原 `dream-auto` 意图收口、释放 `memory_write_resources`、按实际发布结果同步更新 `memory_auto_approve_quota`（`applied` 记 `'committed'`；`keep_current` 若保留了本次自动发布的目标文件也记 `'committed'`，仅确认未留下发布结果时才记 `'released'`）、写入原意图终态回执与 `memory_inbox_decisions`，并在当前操作者 `(actor, requestId)` 下记录本次人工结清回执；
- **并发人工优先与重签兼容**：
  - 人类手动审批/驳回若先完成，根锁内检测到 `memory_inbox_decisions` 已有终态，自动准入静默退出并释放配额；
  - `memory_inbox_decisions` 保持既有 `CHECK(decision IN ('approve','reject','abandoned'))` 约束不变，[memory-rekey-workstation.ts](../scripts/memory-rekey-workstation.ts) 天然兼容。

### 3. Phase 2 重复驳回恢复修订：原子移入私有目录

重复驳回要求在一次文件系统操作中移除收件箱文件并留下该意图的执行凭据。删除前备份只记录原稿；`Inbox` 缺失也可能来自停机期间的外部同步。两者均无法单独确认后台执行过驳回。

1. **受理及执行。** 沿用现有 `dream-auto` 幂等键、根锁和资源预留。为每条重复驳回写意图持久化唯一凭据路径 `.windrose-local/inbox-removals/<proposalId>.<etag前16位>.json`，并绑定原提案完整 ETag、重复对照 ETag 和有效截止、项目身份文件 ETag。私有目录由工作机维护，排除在外部同步范围外。仅 `apply()` 可移动文件。先持久化 `applying`，在根锁内准备私有目录并同步其父目录 `.windrose-local`，重试时即使目录已存在也完成同步。确认凭据路径为空，再核对原提案和对照，随后 `renameSync()` 把原 `inbox/<proposalId>.json` 移入私有路径。`EXDEV` 或明确不支持移动时按冲突结清，原提案留箱。临时 I/O 错误保留在途，由已有恢复循环重试。
2. **恢复判定。** `pending` 核验原提案及对照后才能进入 `applying`。若 `pending` 已发现凭据，保留文件并转 `needs_review`。`applying` 优先查看私有凭据：
   - 凭据不存在、原提案仍是原版本、对照有效时，可继续尝试原子移动。凭据不存在且原提案缺失或护栏失效时，按冲突结清并释放资源，不写驳回决定。
   - 凭据与原 ETag 一致、Inbox 提案缺失时，确认移除。先持久化私有目录和 Inbox 目录的目录项变更，再提交 `completed`、`dream-auto / reject` 与回执。如果外部同步已经移除空的 Inbox 目录，同步记忆根以持久化这次目录变更。崩溃后对照变化不影响已经执行的移除。临时无法读取或同步凭据时保留 `applying`。
   - 凭据内容或文件形态与受理版本不符，或 Inbox 路径已重新出现时，转 `needs_review`。同时保留私有凭据和现有 Inbox；后台不做覆盖、自动放回或二次移除。维护页沿用现有意图资源展示私有路径供本机核对。
3. **人工结清。** `applied` 仅核实匹配的私有凭据与缺失的 Inbox，并完成目录同步和记账。`keep_current` 保持磁盘现状。已确认执行时，原写意图标记 `completed` 并写入成功驳回回执，人工操作回执单独记录 `keep_current`。证据不足时，原写意图按冲突释放资源，不写驳回或废弃决定，保留私有文件供人工找回。临时无法核对文件或目录时保留待核对意图。旧版在途重复驳回缺少私有凭据路径，进入人工核对，删除前备份不能用于确认 `applied`。
4. **凭据清理。** `reject` 和回执提交后，允许回收已核对的私有凭据。回执保存原提案完整 ETag，便于恢复轮按路径映射回同根、同操作者的已完成意图。只回收有成功回执、内容仍与原 ETag 匹配的文件；`conflict` 或 `needs_review` 的文件保留。清理失败留待现有恢复循环重试。重复驳回继续独立于入库配额。

---

## 六、白盒留痕、事后抽查与人工背书分离

### 1. Memory Center 新增「近期自动入库」事后视图（[memory-center.jsx](../web/src/memory-center.jsx)）
- 在「记忆」中心新增轻量列表：**「近期自动入库」**，按 `decided_at DESC` 展示最近 30 条由 `actor = 'dream-auto'` 批准入库且仍为 `active` 的记忆：
  - 显示标题、类型（`fact` / `pitfall`）、所属项目、审核理由摘要、证据链接、实际审核模型与入库时间；
  - 提供三个职责分离的动作：
    1. **「标为过时（Supersede）」**：复用 `POST /api/memory/items/:id/supersede`，立即止损；
    2. **「打开编辑」**：普通编辑保存**严格保留原有的 `trust: "tool_output"`、`admitted_by` 与上下文中的「工具报告（仅供参考）」来源标识**；
    3. **「确认为人工背书」**（独立显式按钮，或编辑框内默认未勾选的显式确认项）：只有用户明确确认已核实全部内容后，才将 `trust` 升格为 `user_explicit`、`confidence` 置为 `1.0` 并移除 `admitted_by`。
- 若启用了 `autoDismissDuplicates`，提供折叠计数「已自动清理重复提案 N 条」。
- 在维护页「待核对写意图」列表中清晰标识 `actor === "dream-auto"` 的异常意图，并传入 `originalActor: "dream-auto"` 完成人工结清。

### 2. 日常派发零摩擦纠偏（[context-inspector.jsx](../web/src/context-inspector.jsx)）
- 自动入库记忆被挂载时，Context Inspector 显示轻巧标签 **`自动入库`**，并继续保留 [dialects.ts](../src/memory/dialects.ts#L20-L25) 的「来源：工具报告（仅供参考）」隔离标注，用户可随时一键「本次剔除」或「标为过时」。

### 3. 离线评测与抽查口径（[scripts/memory-eval.ts](../scripts/memory-eval.ts)）
- `pnpm run memory:eval -- stats` 拆分展示：
  - **人工审批**：批准 / 驳回 / 搁置 / 采纳率（仅统计非 `dream-auto` 操作者）；
  - **自动准入**：自动入库数 / 自动清理重复数 / **自动入库事后过时数与事后过时率**（仅反映已发现并标为过时的占比，不直接等同于真实误批率）/ **被 Context Inspector 人工剔除次数**。
- **真实误批率与高风险漏判率**由试点阶段的人工抽查记录单独统计，作为是否继续扩大 `autoApproveProjectIds` 的客观依据。

---

## 七、代码改动清单

| 文件 | 改动说明 |
| --- | --- |
| [src/memory/config.ts](../src/memory/config.ts) | 扩展 `DreamingConfig` 与校验：`autoApproveProjectIds`（须为 `reviewProjectIds` 子集）、`autoApproveRevised`、`autoDismissDuplicates`、`autoApproveDailyLimit` |
| [src/memory/root-owner.ts](../src/memory/root-owner.ts) | 新增 `atomicCreateText(stagingPath, filename, content)`（`.windrose-local/staging/` 写满 `fsync` + `linkSync` + 先 `syncDir(targetDir)` 再 `unlinkSync(staging)`）与只清理不发布的 `reconcileCreateStaging()` |
| [src/memory/write-intent.ts](../src/memory/write-intent.ts) | 新增 `memory_auto_approve_quota` 表；`DesiredFile` 支持 `createOnly` 与 `stagingPath`；`apply()` 先对账再校验最后发布、`resolve()` 只核实与清理绝不发布；`list()` 支持 `[ownerActor, dreamAutoActor]`；`resolve()` 支持白名单 `originalActor` |
| [src/memory/dream-review.ts](../src/memory/dream-review.ts) | 审核结构化输出新增必填 `riskTier: "low" \| "high"` 与 `riskFlags` |
| `src/memory/dream-auto-approve.ts`（新建） | 纯函数实现 9 道自动准入门禁（含程序高风险模式兜底、来源项目授权校验、按审核记录实际 `model` 写入 `admitted_model`、Frontmatter 收敛与修订稿一致性校验） |
| [src/memory/types.ts](../src/memory/types.ts) & [src/memory/markdown-store.ts](../src/memory/markdown-store.ts) | `MemoryItem` 新增可选只读字段 `admittedBy?: "auto_review"` |
| [src/memory/write-service.ts](../src/memory/write-service.ts) & [src/server/main.ts](../src/server/main.ts) | `savedReview()` 一并返回 `model`；两阶段空闲调度（`autoAdmitOne` 跳过已有终态冲突/待核对版本的键 + 含旧版 `ready` 一次性补审的 `reviewOne`）；按证据逐条返回来源 `projectId`；新增 `recentAutoAdmissions()` 与显式人工背书升格动作 |
| [src/server/routes/memory.ts](../src/server/routes/memory.ts) & [src/server/remote-workstations.ts](../src/server/remote-workstations.ts) | 扩展 `POST /api/memory/write-intents/:requestId/resolve` 接收 `originalActor`；新增/扩展接口返回近期自动入库记录并同步远端白名单 |
| [web/src/memory-center.jsx](../web/src/memory-center.jsx) & [web/src/context-inspector.jsx](../web/src/context-inspector.jsx) | 「近期自动入库」事后抽查视图（普通编辑保留 `trust`，独立「确认为人工背书」升格）、维护页结清 `dream-auto` 待核对意图、`自动入库` 徽章 |
| [scripts/memory-eval.ts](../scripts/memory-eval.ts) | `stats` 拆分人工审批与自动准入指标，报告「自动入库事后过时率」 |

---

## 八、停用与版本回退契约

- **停用语义**：将 `memory.dreaming.autoApproveProjectIds` 置空（或关闭 `memory.dreaming.enabled`）并重启工作机后，**工作机立即停止受理任何新的自动准入与自动驳回提案；但重启前已经受理并落入 `memory_write_intents` 的在途 `dream-auto` 意图（`pending` / `applying`）仍会由 [write-service.ts](../src/memory/write-service.ts#L217-L231) 的启动恢复继续结清（或转入 `needs_review` 交人工结清）**，确保不留下半写文件或长期占用的资源锁。已自动入库的白盒 Markdown 记忆继续保留，可随时编辑或标为过时。
- **回退旧版二进制**：本方案**不破坏既有 SQLite 表与 `CHECK` 约束**；回退前沿用 [memory-context-plan.md](memory-context-plan.md#74-版本回退规格覆盖在途队列未结算意图与浏览器待确认请求) 的标准排空 SQL，先关闭 `autoApproveProjectIds`、待恢复流程跑完并核对 `memory_write_intents` 中无 `pending / applying / needs_review`（**含 `actor = 'dream-auto'`**，同时 `memory_auto_approve_quota` 中无 `reserved` 槽位）后再切换至旧版。

---

## 九、分阶段实施与验收路线（约 2–3 天）

### Phase 1：最小闭环 —— 安全自动入库 + 恢复/结清打通 + 事后视图与评测（1.5–2 天）
1. 实现 `atomicCreateText()`、只清理不发布的 `reconcileCreateStaging()`、`memory_auto_approve_quota` 事务内占额表与 `DesiredFile.createOnly / stagingPath`；打通 `write-intent.ts` / `write-service.ts` / 路由层对 `dream-auto` 待核对意图的列表展示与人工结清。
2. 扩展 `dream-review.ts` 输出 `riskTier` / `riskFlags`；`savedReview()` 返回实际 `model`；实现 `dream-auto-approve.ts` 9 道门禁与两阶段空闲调度（`autoAdmitOne` 按持久意图/回执跳过终态冲突与待核对版本 + `reviewOne` 支持旧版 `ready` 一次性补审）。
3. 补齐前端「近期自动入库」视图（普通编辑保留 `tool_output`，独立「确认为人工背书」升格）、维护页 `dream-auto` 结清入口、Context Inspector `自动入库` 标示与 `memory:eval` 分组统计。
4. **验收（`pnpm test` + `test:browser`）**：
   - **存量积压、队首冲突不阻塞与配置变化**：
     - ① 启用前已有新版 `ready` 提案自动结算；② 升级前缺 `riskTier` 的旧版 `ready` 提案经一次性重审补齐后自动结算（重审失败不死循环）；
     - ③ **「第一条冲突、第二条正常」**：第一条因目标 `EEXIST` 或 `ENOTSUP` 产生 `conflict`（写入 409 回执、无 Inbox 决定）或进入 `needs_review` 后，同一次进程及重启后的空闲周期均跳过第一条，顺利自动准入第二条正常提案，队列不空转；
     - ④ 原先因未授权跳过的提案在加入 `autoApproveProjectIds` 并重启后重新评估放行；
   - **日配额在途占额、按实发布退额与同日/跨日语义**：
     - ① 配额为 `1` 时，第一条在落盘后、提交回执前模拟崩溃中断（此时 `memory_inbox_decisions` 批准数仍为 `0`，但配额槽位为 `reserved`），重启恢复前与恢复期间第二条均不得受理，最终当日总批准数严格 `<= 1`；
     - ② **保留已发布文件不退额**：配额为 `1` 时，第一条目标记忆已发布但进入 `needs_review`，操作者选 `keep_current` 保留该已发布文件后，配额槽位结算为 `'committed'`，同日第二条仍受配额限制；
     - ③ **确认未发布退额后同日续跑**：配额为 `1` 时，第一条因 `EEXIST` / `ENOTSUP` 或 `keep_current` 确认未留下发布结果并退额 `'released'` 后，等待中的第二条提案在**同日下一轮空闲扫描**即可自动受理（无需等到次日）；超配额留箱提案不写 409 回执，跨 UTC 日后同样恢复自动受理；
   - **独占新建、只清理不对账发布与崩溃恢复**：
     - ① Case A：模拟 `linkSync` 后、清理 `stagingPath` 前崩溃（目标 `nlink === 2n`），重启恢复先 `syncDir(targetDir)` 再删暂存，目标恢复单链接并完成落盘；
     - ② Case B 保护：模拟 `linkSync` 前崩溃（有暂存、无目标）且随后原提案 ETag 变化，或操作者在 `resolve()` 选择 `keep_current`，验证**仅清理暂存、绝不创建/发布目标文件**；
     - ③ 并发覆盖防护：模拟外部在最后检查后创建同名目标，`linkSync` 返回 `EEXIST` 拒绝覆盖且清理暂存，外部文件完好、意图收口为 `conflict` 释放资源与配额；
     - ④ 不支持文件系统：模拟 `linkSync` 返回 `ENOTSUP` / `EXDEV`，自动准入安全中止且不暴露半写文件，提案留箱人工审批；
   - **意图结清、停用断点与模型审计**：
     - ① `dream-auto` 意图进入 `needs_review` 时维护页可见并可由操作者结清释放资源；
     - ② `dream-auto` 处于 `pending` 时停用 `autoApproveProjectIds` 并重启，验证不新受理其他提案，同时已受理 `pending` 意图由启动恢复正常结清；
     - ③ 切换 `dreaming.model` 后消费旧模型生成的 `ready` 记录，验证落盘 `admitted_model` 严格等于 `memory_dream_reviews.model`；
   - **共享 `memoryKey` 隔离与高风险门禁**：
     - ① A、B 共用同一 `memoryKey` 且均在 `reviewProjectIds`，仅 A 在 `autoApproveProjectIds` 时，B 产生的提案与混合证据提案均拦截留箱；
     - ② 对「生产验收通过」「具备正式放行权限」等已知高风险 `fact` 样例，验证双层门禁稳定拦回人工收件箱（同时保留人工审核建议展示）；
   - **普通编辑不静默升格与评测**：
     - ① 对自动入库记忆改字保存后仍保持 `trust: "tool_output"`、`admitted_by: "auto_review"` 及上下文中的「工具报告（仅供参考）」标识；只有显式点击「确认为人工背书」后才升格为 `user_explicit`；
     - ② 人工先审批/驳回时自动准入静默放弃；浏览器端「近期自动入库」可一键标为过时，`memory:eval -- stats` 准确拆分人工审批统计与「自动入库事后过时率」。

### Phase 2：按需增强 —— 修订稿复审自动入库、重复项自动清理与试点抽查（1 天）
1. 开放 `autoApproveRevised`：对 `revise` 提案的 `suggestedContent` 自动执行一次独立二次复审，仅当复审为 `approve`、`riskTier === "low"` 且元数据一致时自动入库。复审按原提案版本记录，结果或中断均保留初审人工建议。自动入库采用实际复审的模型和理由。
2. 开放 `autoDismissDuplicates`：对全部证据归属已授权项目的 `sameReviewContent` 确定性重复项按第五节的原子移动契约自动驳回并计数。重复清理在自动入库未推进时优先于普通审核，入库额度用尽时仍可清理。
   - 验收覆盖移动前中断且外部移走 Inbox，放回后可人工审批且清理数为零；移动后、回执提交前中断，多次启动只计一次；回执提交后、清理凭据前中断，恢复只清理凭据；私有目录的父目录同步失败时原提案留箱，重试成功后只计一次；移动后凭据短时不可读或目录同步失败，恢复可读或同步后只计一次；移动前或移动期间提案被替换，保留替代版本供人工核对；同名提案在移动后重新出现时保留两份，`keep_current` 后仍可人工审批；`keep_current` 已证实移除时，原意图有成功回执、计数为一，人工操作另有结清回执。
3. **负反馈提醒（可选联动）**：若某条 `admitted_by: "auto_review"` 的记忆在派发时累计被用户手动 Exclude ≥ 2 次，在 Memory Center 标示「建议过时」供一键清理。
4. **本机试点抽查**：在工作机 `windrose.local.json` 为目标项目开启 `reviewProjectIds` 与 `autoApproveProjectIds`，运行一周真实开发任务后进行人工抽查，独立计算**真实误批率**与**高风险漏判率**，结合 `memory:eval -- stats` 的事后过时率与召回命中率决定是否扩大启用范围。

试点开始前记录项目 ID、模型、每日入库配额和启用日期。按需分别开启 `autoApproveRevised` 和 `autoDismissDuplicates`，重启来源工作机。两项开关可独立试验。

试点结束后运行 `pnpm run memory:eval -- stats --days 7`。在记忆中心核对自动入库的标题、正文和原始证据，并对照同期留箱提案判断风险。真实误批率为「人工确认不应入库的自动入库样本数 ÷ 人工复核的自动入库样本数」。高风险漏判率为「已自动入库的高风险样本数 ÷ 人工复核确认的高风险样本数」，分母覆盖试点的留箱与自动入库样本。记录样本量，分母为零时标记无法估计。审核应包含已被标为过时的自动入库记录，以免漏掉已纠偏的条目。
