# 按工具配置默认权限模式

状态：已实现，配置见 [README](../README.md)。文中「现状」指改造前。

## 现状与问题

派发时不选权限模式，Windrose 不发送 `mode`，工具使用自身默认值。

- Antigravity 默认 `default`：改文件和跑命令前都请求审批。本机没开审批时，请求被自动取消，派发以「工具需要人工处理」失败。
- 表单里选的模式只对当前一轮有效，不会被记住。`windrose.local.json` 里只有审稿用的 `review.toolOverrides` 能指定模式。
- 实测：Antigravity 新建会话后切到 `accept-edits`，完成一轮后用新进程 `session/resume` 加载，模式回到 `default`。续聊不会保留上一轮选择的模式。

## 目标

`tools[]` 条目可配置 `defaultMode`。本轮派发没有指定 `sessionOptions.mode` 时，工作机把它作为本轮的权限模式。

```json
{ "id": "antigravity", "name": "Antigravity", "command": "...", "args": ["acp"], "defaultMode": "auto" }
```

## 非目标

- 不放开 `bypassPermissions`、`agent-full-access`。
- 不支持把 `plan` 设为默认（计划模式依赖审批流程）。
- 不记住表单上次的选择，也不改变派发表单提交的内容。
- 不改审批流程，与 [本机工具审批方案](local-tool-approval-plan.md) 相互独立。

## 规则

1. **校验**：`loadConfig` 中 `defaultMode` 必须是字符串，只允许在有内置模式允许列表的工具（`codex`、`claude`、`antigravity`、`hermes`）上配置，且值须在 `allowedModeValues(undefined, tool.id)` 中（不含 `plan`）。这样启动校验与运行时按工具查的允许列表一致。其他工具 ID 或不合法的值启动时报错。
2. **生效位置**：`dispatch-runtime.ts` 读取 `assignmentSettings` 之后、调用 `execute` 之前。同时满足以下条件时，补入 `sessionOptions.mode`：本轮没有 `sessionOptions.mode`、工具配置了 `defaultMode`、不是审稿派发（`reviewing` 为 false）。默认值只影响本轮执行，不写入 `assignment_options`。
   - 由执行派发的工作机套用，跨机派发时使用目标机自己的配置。
   - `runTool` 只在这里调用，新会话、续聊、分叉都走这一处。
   - 显式选择总是优先。
   - 审稿不套用默认值。审稿派发关闭了审批，现在工具一请求权限就失败；套用 `auto` 后，审稿就能执行命令、写工作区以外的文件，相当于悄悄放宽了权限。
3. **执行**：沿用适配器现有逻辑。按 `agentName` 再查一次允许列表，设置模式后核对工具回报的模式。适配器不做改动。
4. **续聊**：工具加载会话时会重置模式（见实测），所以每轮补入默认值不会覆盖已保存的选择。选择「使用工具当前设置」续聊时同样补入，因为工具加载会话后的「当前」模式本来就是它的默认模式。
5. **图片派发**：失败时追加的「发送图片前已应用本次会话设置」也会因默认模式出现。模式确实在发送前设置过，这句提示属实，不做特殊处理。

## 页面

`/api/tool-options` 响应顶层增加 `defaultMode`（工具配置了时）。派发表单的模式下拉框，空选项文案改为「默认 · <选项名>」。选项名在可选值中找不到时，直接显示配置的原值。其他选项和摘要标签不变（未选择的项本来就不进摘要）。

## 改动清单

| 文件 | 改动 |
| --- | --- |
| `src/server/service-config.ts` | `Tool` 增加 `defaultMode?`，读取并校验。 |
| `src/server/dispatch-runtime.ts` | 非审稿派发补入默认模式。 |
| `src/server/main.ts` | `/api/tool-options` 返回 `defaultMode`。 |
| `web/src/dispatch-model-picker.jsx` | 模式下拉框的空选项文案显示配置的默认值。 |
| `README.md`、`windrose.example.json` | 说明新配置项；示例中不加。 |
| 测试 | 配置校验（合法值、`plan`、bypass 类值、非字符串、未知工具 ID）；运行时补入（未选时补入、显式选择优先、未配置不补、审稿不补）；`tool-options` 返回 `defaultMode`。 |

## 验收

- 未配置 `defaultMode` 时，行为与现在一致。
- Antigravity 配置 `"defaultMode": "auto"` 后，不选模式派发一条需要改文件的任务，工具回报模式为 `auto`，派发不再因审批立即失败。
- 表单显式选 `default`，本轮仍按 `default` 执行。
- 配置 `"plan"` 或 `"bypassPermissions"` 时服务无法启动，并给出明确错误。
- 续聊同一会话不选模式，本轮模式仍为配置值。
- 审稿派发不受默认模式影响。

## 风险

- `auto` 下工具会自行执行它判断为安全的命令。不可撤销的操作仍会请求审批；本机审批没开时请求被取消，派发失败。
