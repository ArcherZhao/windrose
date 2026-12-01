# DeepSeek Harness 与 Antigravity 接入

两种工具共用 Windrose 的 ACP 适配器。在工作机完成安装和模型认证后，把条目加入本机配置的 `tools`。服务由 launchd 启动时，建议填写实际的绝对路径，并确保启动脚本可找到 Node.js。

```json
[
  { "id": "deepseek", "name": "DeepSeek Harness", "command": "dsh", "args": ["--profile", "acp"] },
  { "id": "antigravity", "name": "Antigravity", "command": "agy", "args": ["acp"] }
]
```

- **DeepSeek Harness** 使用官方 npm 包 `@deepseek-ai/dsh`。通过 `pnpm dlx @deepseek-ai/dsh web` 在本机设置 DeepSeek 模型凭据，再确认 ACP profile 可以使用该模型。若指定 `DSH_HOME`，配置与执行时使用同一目录。[官方安装](https://github.com/deepseek-ai/deepseek-harness#run-from-npm) · [模型配置](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/user/guide/providers.md) · [ACP 入口](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/acp/acp/README.md)
- **Antigravity** 安装 Google 官方 CLI，在工作机运行 `agy acp --login` 完成登录，再以 `agy acp` 启动工具。[Antigravity ACP](https://antigravity.google/docs/ide/extensions/acp/)

### 使用已有 DeepSeek 账号登录

`0.2.2-rc.5` 的 ACP profile 默认选 `deepseek-official`，该通道读取 API Key。已在 Harness 网页完成账号登录时，可为 Windrose 的 DeepSeek 启动参数追加 `--patch` 和以下补丁文件的绝对路径，使用 `deepseek-account` 通道。补丁只覆盖本次 ACP 启动的模型选择。

```yaml
- id: acp
  config:
    provider: deepseek-account
    model: deepseek-flash
```

## 复验

在 Node.js 26 环境中运行，每条命令只验证对应工具。需要显式指定二进制时，分别使用 `WINDROSE_SMOKE_DEEPSEEK` 和 `WINDROSE_SMOKE_ANTIGRAVITY`。

```sh
node scripts/smoke-extra-tools.ts deepseek
node scripts/smoke-extra-tools.ts antigravity
```

脚本创建独立的临时工作目录。只有 ACP 报告 `end_turn` 且可见文字与指定标记一致才通过。随后分别运行 `pnpm run smoke:workstation deepseek` 和 `pnpm run smoke:workstation antigravity`，验证该工具经 Windrose HTTP API 派发、入库和重开服务后查回结果。

## 本机验证记录

| 工具 | 实测 | 待验证 |
|---|---|---|
| DeepSeek Harness `0.2.2-rc.5` | 账号登录后使用 `deepseek-account` 通道，通过本机 Windrose HTTP 派单，收到真实答复并重新读取已入库结果。 | 本机验收通过。 |
| Antigravity | 此前用 `1.5.14` 完成 ACP v1 握手，创建会话返回 `-32000 Authentication required`。`1.5.15` 的 macOS arm64 官方构建已下载至工作区并校验 SHA-512。 | 按本轮范围暂缓，后续登录并验证真实派单和结果入库。 |
