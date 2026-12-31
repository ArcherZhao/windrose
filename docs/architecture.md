# Windrose 架构

浏览器按工作机访问任务台。每台工作机运行自己的 Fastify 服务，在本机 SQLite 保存任务、派发、结果和回执，在项目目录启动 ACP 工具进程。启用远程入口时，任务仍在目标工作机执行和保存。

```mermaid
flowchart LR
  Browser["React / PWA"] -->|"直连或经远程入口"| Server["工作机 Fastify"]
  Server -->|"任务详情、SSE 实时更新"| Browser
  Server -->|"读取任务、受理命令"| Database[("本机 SQLite")]
  Server --> Dispatch["派发运行"]
  Dispatch -->|"领取与结算"| Database
  Dispatch <-->|"ACP"| Tools["本机工具进程"]
```

## 浏览器

- [`web/src/entry.jsx`](../web/src/entry.jsx) 挂载 React。[`main.jsx`](../web/src/main.jsx) 管总览、工作机选择、URL 和 PWA 入口。
- [`workspace-client.js`](../web/src/workspace-client.js) 按工作机和目标绑定管理请求、草稿、待核对提交和任务状态。导航壳按作用域复用客户端，也协调跨工作机的截图草稿额度。
- [`workstation-page.jsx`](../web/src/workstation-page.jsx) 管当前工作机的任务读取、派发提交和回执恢复。任务实时更新只走 SSE，断开后自动重连并重读详情，列表和队列定时刷新。右侧栏在协作图、diff、目录和文档之间切换。
- [`workstation-content.jsx`](../web/src/workstation-content.jsx) 是工作机内容的懒加载入口，接入派发表单和会话轮次。工具中心、记忆中心和 [PA 页面](../web/src/pa/) 由 [`workstation-page.jsx`](../web/src/workstation-page.jsx) 在打开对应页面时单独加载。[`web/public/pwa/`](../web/public/pwa/) 放 Service Worker 和安装资源。

## 工作机

- [`src/server/main.ts`](../src/server/main.ts) 组装 Fastify、鉴权、API 和生命周期。[`service-config.ts`](../src/server/service-config.ts) 校验与解析配置，[`startup.ts`](../src/server/startup.ts) 负责命令行启动。常驻模板和 `pnpm start` 仍使用原服务入口。
- [`dispatch-runtime.ts`](../src/server/dispatch-runtime.ts) 负责领取、执行、会话占用和进程取消。[`store.ts`](../src/server/store.ts) 提供持久写入与查询入口。[`storage/`](../src/server/storage/) 放 SQLite 初始化、升级、总览及队列查询。文件数据库的历史搜索走独立的只读 Worker。
- [`src/tools/adapter.ts`](../src/tools/adapter.ts) 管 ACP 进程、连接、恢复和执行。[`session-discovery.ts`](../src/tools/session-discovery.ts) 管会话分页、目录发现及恢复前的归属验证。
- [`remote-workstations.ts`](../src/server/remote-workstations.ts) 负责本机入口到目标工作机的代理，只转发显式允许的操作。工具审批在工作机本机或其授权远程入口处理，代理不转发审批决定。
- [`src/memory/`](../src/memory/) 在后台把交付、审稿和纠偏整编成 Markdown 记忆，派发时编入上下文，并提供只读 MCP 查询。[`src/pa/`](../src/pa/) 是 PA 的模型与工具循环，授权、委托和持久化在 `src/server/pa-*.ts`。

## 派发与恢复

1. 浏览器用幂等键提交命令。入队等数据库写入与回执同事务提交。断线时按原工作机、原键查询回执。
2. 调度器领取最早可执行的派发，在同一事务中占用已知原生会话。新会话取得 ID 后登记。整段复制的恢复分叉先占父会话，再切到已确认的分支；已确认可并行的工具（目前为 Claude 和 Codex，已实测原会话运行中分叉）上，定点分叉只复制已完成轮次的历史，取得分支 ID 前不占用任何会话，既不等父会话，也不挡父会话。全局并发上限与工具认证期间的暂停对分叉照常生效。
3. 派发入队回执提交后才执行工具指令。运行中停止和审批决定也在各自的回执提交后生效。服务保存正式交付结果，未能确认进程结束的派发进入待核对。
4. 启动先恢复未完成派发，再启动队列。关闭时先断开流和中止执行，待派发结算后关闭数据库。

字段和状态规则见[工作机接口规格](workstation-service.md)。远程部署与真实工具验收见[路线图](roadmap.md)。

## 验证入口

日常开发只跑受影响的测试，规则见 [AGENTS.md](../AGENTS.md#测试范围)。以下两条测试命令不带文件参数时运行全量。

- `pnpm test` 运行 Node 测试，覆盖调度、回执、旧库升级、ACP 和前端状态。
- `pnpm run test:browser` 从 [`scripts/browser/`](../scripts/browser/) 发现工作区、派发、会话和 UI 用例。用例显式选择工作机测试环境，使用生产前端构建、临时数据库和受控执行器。前端每次运行只构建一次，本地最多 3 个并行，设置 `CI` 时按 CPU 核数的 70% 并行，因此不能共享端口、数据库或目录。
- `pnpm run smoke:workstation` 使用真实本机工具，需要工作机已完成工具认证。
