# Personal Agent · Phase A 验收记录

对应 [V2.5 的 30 项场景](personal-agent-runtime-plan.md#8-首版验收与退出)。Phase B 暂缓，PA 默认关闭。验证覆盖本机服务、Pi AI + Pi Agent Core、临时 SQLite、浏览器及受控的模型和 ACP 端点。页面测试区分模拟接口和真实本机服务。未向真实供应商发送用户材料。

## 范围与判定

30 项中 28 项本机通过，A14 和 A27 受限。

“本机通过”指下表所列路径有执行证据。“受限”标出不具备的条件或仍缺的实机证据。崩溃边界通过丢失领取、断开连接、重新加载服务及数据库模拟，未在每个 SQLite 指令处强杀进程。未将所有情形排列组合。浏览器先运行 PA 及相关助理用例，再执行全量回归。

| 编号 | 结果 | 本轮可核查证据 |
| --- | --- | --- |
| A1 | 本机通过 | [本机浏览器](../scripts/browser/pa-local.spec.ts) 与 [助理分叉](../src/server/assistant-fork.test.ts) 覆盖零项目、模型不可用时的新建、续聊、分叉。[HTTP](../src/server/pa-http.test.ts) 覆盖关闭与普通手动派发。 |
| A2 | 本机通过 | [回合测试](../src/server/pa-turn.test.ts) 验证前台与后台并行、同名目标先澄清，明确单一目标才保存草稿。 |
| A3 | 本机通过 | [服务](../src/server/pa-service.test.ts)、[执行](../src/server/pa-execution.test.ts) 和 [回合](../src/server/pa-turn.test.ts) 分别验证旧页确认、目录换向和撤权迟答。 |
| A4 | 本机通过 | [本机浏览器](../scripts/browser/pa-local.spec.ts) 双页不同请求 ID、提交后丢回执重试，[HTTP](../src/server/pa-http.test.ts) 重启回放核对同一派发及一次 ACP 指令。 |
| A5 | 本机通过 | [Runtime](../src/pa/runtime.test.ts) 检查批量参数、截断、重复和预算。[页面](../scripts/browser/pa-phase-a.spec.ts) 验证显式重试。 |
| A6 | 本机通过 | [HTTP](../src/server/pa-http.test.ts) 暂停时拒绝迟到草稿。[执行](../src/server/pa-execution.test.ts) 在收到指令后断开 ACP，重复调度仍只有一次发送。 |
| A7 | 本机通过 | [结算](../src/server/pa-settlement.test.ts) 区分交付、后台、会话、目录，重开库后扫描去重。覆盖真实服务关闭、重开库后保留后台中断原因及停止意图优先级。 |
| A8 | 本机通过 | [HTTP](../src/server/pa-http.test.ts) 捕获夹带改派要求的引用及重算后的模型、ACP 请求。[复盘隔离](../src/server/assistant-memory.test.ts) 包含混合批次及通配名单。[页面](../scripts/browser/pa-phase-a.spec.ts) 验证本机查询选择不会带入模型。[回合](../src/server/pa-turn.test.ts) 验证其他委托标题和输入不进入状态候选。 |
| A9 | 本机通过 | [页面](../scripts/browser/pa-phase-a.spec.ts) 验证窄屏、原结果链接及删除后清空。[服务](../src/server/pa-service.test.ts) 核验删除触发失效。多跳转述可定位原始结果，状态快照标注答复时间、派发入口及变化提示。 |
| A10 | 本机通过 | [执行](../src/server/pa-execution.test.ts) 覆盖默认模式变化、重开库后新增附加目录、握手换向、协议回退及缺乏严格只读能力时拒绝。 |
| A11 | 本机通过 | [HTTP](../src/server/pa-http.test.ts) 验证独立材料进入委托后撤权、重启和单独重算。[服务](../src/server/pa-service.test.ts) 拦截旧队列授权和状态回执。[回合](../src/server/pa-turn.test.ts) 覆盖旧库证据迁移、摘要和原始结果变化，阻止重预览、确认和执行。 |
| A12 | 本机通过 | [HTTP](../src/server/pa-http.test.ts) 响应前删除、型号切换和旧接收方拒绝。[回合](../src/server/pa-turn.test.ts) 拒绝中途撤权及版本变化。 |
| A13 | 本机通过 | [服务](../src/server/pa-service.test.ts) 按两个事务顺序检查旧确认失败或返回已受理派发及停止地址，重复请求不增版。 |
| A14 | 受限 | [配置](../src/server/pa-service.test.ts) 和 [执行](../src/server/pa-execution.test.ts) 验证重名拒绝、实际子进程过滤及模拟 win32 大小写。未运行真实 Windows。 |
| A15 | 本机通过 | [结算](../src/server/pa-settlement.test.ts)、[回合](../src/server/pa-turn.test.ts) 及 [HTTP](../src/server/pa-http.test.ts) 覆盖重复扫描、暂停恢复、多派发和总结提交后的服务重启。 |
| A16 | 本机通过 | [服务](../src/server/pa-service.test.ts) 和 [回合](../src/server/pa-turn.test.ts) 核对父会话报告、超时、停止、仅首答授权。后台未知时不出自动结论。 |
| A17 | 本机通过 | [HTTP](../src/server/pa-http.test.ts) 零普通项目确认助理派发并在临时目录写 trip.md。[助理派发](../src/server/assistant-dispatch.test.ts) 验证同名旧 ID、外部会话和工作区边界。 |
| A18 | 本机通过 | [服务](../src/server/pa-service.test.ts) 通过真实输入入口建立跨代依赖并重开库检查排队派发。[回合](../src/server/pa-turn.test.ts) 验证多跳引用和所选输入与答复的区分。 |
| A19 | 本机通过 | [Runtime](../src/pa/runtime.test.ts) 验证整批拒绝、部分失败调用 ID、乱序回填及保存提案后停止。[回合](../src/server/pa-turn.test.ts) 验证两个后台和一个前台的并发上限。 |
| A20 | 本机通过 | [子进程](../src/server/pa-child-process.test.ts) 捕获两处 ps、Git、审批与 SSH 的模拟启动参数。验证配对及注册辅助进程过滤自定义变量和默认变量。 |
| A21 | 本机通过 | [回合](../src/server/pa-turn.test.ts) 和 [服务](../src/server/pa-service.test.ts) 区分状态、首答、完整授权，检查后续正文来源。 |
| A22 | 本机通过 | [结算](../src/server/pa-settlement.test.ts) 覆盖自动核对空备注、人工停止、后台保留、历史记录迁移和重复恢复。临时库模拟已删除任务并通过本机 HTTP 核对释放，原任务仍不可读。 |
| A23 | 本机通过 | [续聊](../src/server/pa-continuation.test.ts) 与 [模型回合](../src/server/pa-turn.test.ts) 覆盖无外部末端时用户确认、双页及重启仅追加一次、新手动轮次阻断、显式纳入后续接及恢复会话不符。按 PA 专用约定，不保证发现外部未记录的改写。 |
| A24 | 本机通过 | [回合](../src/server/pa-turn.test.ts) 验证修订后以新条件纳入 A2，不发送 A3 或旧目标。[服务](../src/server/pa-service.test.ts) 验证幂等与跨任务拒绝。首个派发确认后无需刷新即可选择纳入。[续聊](../src/server/pa-continuation.test.ts) 验证手动补测单独记录验收行动 ID，保持手动来源。 |
| A25 | 本机通过 | [回合](../src/server/pa-turn.test.ts) 追问读取预览实际权限。[HTTP](../src/server/pa-http.test.ts) 捕获修订后的请求，确认废弃内容与编辑备注未发送。确认后再次追问不再带入原始要求。 |
| A26 | 本机通过 | [回合](../src/server/pa-turn.test.ts) 按回答、澄清、提案模拟提交前后丢失领取。[服务](../src/server/pa-service.test.ts) 连续补充继承预算及截止时间，明确替代仅针对指定未完成输入。 |
| A27 | 受限 | [服务](../src/server/pa-service.test.ts) 验证别名、主附目录父子重叠、不相交并行和冲突重放。[续聊与目录测试](../src/server/pa-continuation.test.ts) 覆盖目录搬移并重建旧路径。缺少可验证的强制只读适配器，未实测双方严格只读并行。 |
| A28 | 本机通过 | [结算](../src/server/pa-settlement.test.ts) 和 [页面](../scripts/browser/pa-phase-a.spec.ts) 验证撤权、重启、待核对、禁止保留后台及手动任务入口。[排队取消](../src/server/pa-service.test.ts) 覆盖暂停、撤权和取消前后的目录占用。关闭 PA 时仍可从本机核对已删除任务的遗留占用。来源字段损坏的 PA 队列不能按普通派发领取。 |
| A29 | 本机通过 | [HTTP](../src/server/pa-http.test.ts) 唯一引用、状态查询不增加模型请求。[回合](../src/server/pa-turn.test.ts) 同名澄清、候选防误建、明确新建委托。已暂停、已取消或已撤权的显式派发引用不重建委托。 |
| A30 | 本机通过 | [Runtime](../src/pa/runtime.test.ts) 和 [回合](../src/server/pa-turn.test.ts) 验证 UTF-8 及转义开销、完整条目分页、多级来源、版本失效、循环及撤权。[证据测试](../src/server/pa-turn.test.ts) 验证首答后报告变化、多跳来源版本变更及无关任务更新。 |

## V2.5 收敛与验证

V2.4.2 第二轮审查后，保留执行和授权约束，普通进度变化仅提示。

V2.5 初次全量回归通过。Node 测试 1357/1357，浏览器测试 505/505（3 个并行工作进程），生产构建通过。浏览器专项首跑中，双页重试用例在第三个回执返回前就读取了结果。改为等待三个回执到齐，仍核对原请求重试、同一派发 ID 和单次执行，全量复跑通过。以上数字不与专项重复累加。

- **A9、A29**。明确引用已关联派发时，直接答复只定位委托。排队变为成功后，委托卡显示当前进度。暂停或取消后隐藏手动纳入表单，仍可查看派发。[直达测试](../src/server/pa-service.test.ts) 和 [页面测试](../scripts/browser/pa-phase-a.spec.ts) 覆盖这两条路径。
- **A11、A30**。[模型回合](../src/server/pa-turn.test.ts) 验证普通状态在请求中、预览或确认前变化，旧答复仍可作为历史引用。草稿仅向页面暴露状态提示，不返回内部证据清单。确认后可领取，来源删除后禁止继续。13,900 字符输入触发历史裁剪时，被删去的报告变化不会阻止行动。保留报告时，同样变化会阻止旧确认。
- **A7、A15、A16、A28**。[后台观察](../src/tools/session-observations.test.ts) 覆盖首答返回前后台活动已清空、父会话稍后报告失败，以及无后台活动直接交付。沿用原有宽限期，不保证无限等待迟到的报告。
- **A23**。[续聊测试](../src/server/pa-continuation.test.ts) 区分回放内的历史回退、回放结束后的实时回退和已发送后回退。实时回退阻止发送，来源自身已经回退时重启后也不能据此续聊。
- **A14、A20**。[独立验收脚本](../scripts/standalone-pa-environment.test.ts) 使用临时配置、虚拟变量及本机模拟工具，分别检查启用和关闭 PA 时默认及自定义私有变量不外传，合法变量仍保留。

V2.5 首轮提交前审查发现两处实现遗漏。首次派发和续聊均须记录明确的会话回退，重启后不可从该轮发起 PA 续聊，原手动入口保留。首答已交付且后台正常结束时，来源与正文未变的草稿可直接确认或重新预览。新增失败报告、停止、超时或待核对仍使旧稿失效。旧算法在首答与结算之间生成的草稿可能需要重新生成。

浏览器以完整快照为准。增量补读派生状态、委托详情扩展、历史分页优化和额外路由指标暂缓。下一步实机试用按方案第 8 节单独记录。

## 既往复审与回归

V2.4.1 前两轮涉及局部实现问题。第一轮修复输入与答复错选、长列表游标跳项、未消费补充丢失历史与预算。第二轮修复显式引用长输入时第 800 字符后的约束丢失。最后复审确认完整输入进入请求，总预算不足时零请求、零扣次。第三轮综合审查后修订为 V2.4.2，调整目标、证据、授权、恢复和专用会话约定。

V2.4.2 降级演练使用临时 SQLite。已撤权的排队项被降级检查拦截，当前版本处理后检查放行。将关库后的副本交给 Git 版本 `7597997` 的 Store 执行恢复，只领取普通任务且可读取任务详情。未切换实际工作机。

V2.4.2 首轮复审复现两项局部偏差。手动补测在多次 PA 续聊后匹配多个验收目标，状态答复在任务完成后缺少时效提示。关联与验收共用有效目标判定。答复单独记录实际读取的状态，后续核对版本，状态列表不占用正文引用层级预算。复核原路径 2/2、定向回归 16/16 通过。

V2.4.2 本机环境为 macOS、Node.js 26.15.1。全量 Node 测试 1341/1341 通过。随后收紧分页状态冻结范围，只记录实际交给 Pi 的条目，最终 PA 定向 Node 测试 156/156 通过。生产构建和 React Compiler 两项测试通过。浏览器全量首跑 502/503 通过，续聊用例的文本定位同时匹配会话字段和快照。改用精确定位、增加状态时效用例后，PA 浏览器定向复跑 17/17 通过。全量与专项计数有重叠。真实模型、厂商 ACP 和 Windows 的结果、响应耗时与人工核对率尚无实机证据。

## 复跑

```sh
pnpm test
pnpm build
pnpm run test:browser --workers=3
```
