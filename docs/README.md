# 文档索引

**以代码和「现行文档」为准。** 方案和记录保留当时的设计理由与实测，正文不随代码逐条更新，其中的行号和「现在」「现状」均指写作当时，状态见各篇开头。被取代且不再有参考价值的方案直接删除，可从 git 历史查看。

## 现行文档

| 文档 | 内容 |
| --- | --- |
| [README](../README.md) | 安装、配置、使用和验证 |
| [AGENTS.md](../AGENTS.md) | 开发约定：不做旧版本兼容、测试范围 |
| [架构](architecture.md) | 模块划分、派发与恢复 |
| [工作机接口规格](workstation-service.md) | 接口、状态和存储 |
| [派发状态与处理入口](blocked-task-diagnostics.md) | 任务在等什么、怎么处理 |
| [会话内审批](in-session-tool-approval.md) | 工具审批的范围和信任边界 |
| [设计规范](design-system.md) · [界面提示规范](ui-feedback.md) · [标志](brand/README.md) | 界面尺度、提示选用和品牌资源 |
| [DeepSeek 与 Antigravity 接入](extra-tools.md) | 工具接入 |
| [路线图](roadmap.md) | 优先级和双机验收记录 |

## 未实现或待试用

- [工作机架构与性能优化](architecture-performance-plan.md)：两期已实现，待生产网关、双机和真实派发采样验收。
- [PA 上下文压缩](pa-context-compaction-plan.md)：待评审。
- [PA 重新设计](pa-task-access-plan.md)：看懂和操作任务，自己派活、盯和验收，已实现，待双机试用。
- [通勤语音](commute-voice-plan.md)：设计 RFC，依据见[语音调研](voice-input-output-research.md)。
- [PA 真实场景试用](personal-agent-trial-plan.md)：待试用。

## 已实现的方案

**ACP 与执行**

- [v1 / v2 双版本](acp-v1-v2-dual-support-plan.md)、[运行中补充指令](acp-v2-native-steering-plan.md)及其[实测](acp-v2-native-append-probe.md)
- [会话分叉、子 Agent 与跨机交接](acp-session-and-handoff-plan.md)、[后台工作保活](background-work-plan.md)、[旧执行停止](execution-stop-plan.md)
- [工具认证](tool-auth-entry-plan.md)、[默认权限模式](tool-default-mode-plan.md)、[本机审批](local-tool-approval-plan.md)
- [依赖升级](dependency-and-acp-upgrade-plan.md)

**工作台**

- [改版](workbench-redesign-plan.md)、[聊天提示](chat-notice-layout-plan.md)、[右键菜单](context-menu-plan.md)（第二期未做）、[右侧栏](right-panel-plan.md)、[工具活动详情](tool-activity-detail-plan.md)
- [Git 改动](git-changes-plan.md)、[会话产物](session-artifact-viewer-plan.md)、[文件引用](acp-file-references-plan.md)、[归档项目](project-archive-delete-plan.md)
- [多会话协作](task-collaboration-design.md)、[会话标签栏](task-collaboration/session-tabs-plan.md)、[会话跨任务归属](task-collaboration/session-task-move-plan.md)
- [React Compiler 改造](workbench-compiler-plan.md)与[性能实测](solidjs-workbench-assessment.md)

**个人助理、PA 与记忆**

- [个人助理](personal-assistant-plan.md)
- [PA 运行时](personal-agent-runtime-plan.md)、[PA 重设计](pa-redesign-plan.md)、[主动跟进](personal-agent-phase-b-plan.md)、[Phase A 验收](personal-agent-phase-a-acceptance.md)
- [记忆重设计](memory-redesign-plan.md)（已实现）
- [项目身份识别的同步 git 优化](project-identity-git-plan.md)

**远程与多机**

- [停止恢复、跨机搜索、审批与手机通知](workstation-follow-up-plan.md)
- [公网网关与邀请码](workstation-invite-plan.md)、[早期网页绑定](remote-pairing-plan.md)（用户流程已被邀请码取代）

## 调研与性能记录

- [工具能力清单](tool-capability-inventory.md)：2026-11-23 的调研，Codex 等版本结论未随升级复核。
- [输入框与对话流选型](composer-input-open-source-research.md)、[协作页组件选型](task-collaboration/selection.md)
- 协作页性能，按时间顺序：[基准](task-collaboration/performance.md)、[正文读取](task-collaboration/optimization-results.md)、[渲染](task-collaboration/rendering-results.md)、[会话切换](task-collaboration/switching-results.md)。各阶段的方案与审查记录从对应报告进入，开发审查见[记录](task-collaboration/review.md)。
