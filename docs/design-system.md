# Windrose 设计规范

工作台的颜色、字号、圆角和阴影只从 token 取值。token 定义在 [style.css](../web/src/style.css) 开头的 `:root`，Tailwind 组件通过 [registry.css](../web/src/registry.css) 的 `@theme inline` 映射到同一组变量。组件里不写裸十六进制颜色、零散字号和临时圆角。

视觉方向是精致工具感：灰阶承担层次，品牌紫只点在主操作和选中态，彩色状态只表达任务状态。示意稿见 [Windrose 工作台视觉改版](https://claude.ai/artifact/Qhudw6gNFwWxvtSN4jtPGQ)，页面改版步骤见 [工作台改版方案](workbench-redesign-plan.md)。

## 原则

- **任务优先**：侧栏首屏留给任务列表，工具、记忆、项目、归档收到底部。
- **中性克制**：大面积只用灰阶，品牌色用于少量交互元素，界面安静、结果醒目。
- **一套尺度**：颜色、字号、圆角、阴影都引用 token，新增样式先找现有 token。
- **桌面手机同源**：同一结构自适应。侧栏在窄屏变抽屉，手机点击区不小于 38px。

## 主题

颜色 token 写成 `light-dark(浅色值, 深色值)`，随系统外观切换。在 `<html>` 上设置 `data-theme="light"` 或 `data-theme="dark"` 可固定一种主题。侧栏底部的主题开关在跟随系统、浅色和深色之间轮换，写入 `data-theme` 并存到 localStorage（`windrose.theme`），逻辑见 [theme.js](../web/src/theme.js)。Tailwind 的 `dark:` 变体遵循同一规则，见 [registry.css](../web/src/registry.css)。

构建时 Lightning CSS 会把 `light-dark()` 编译成 `--lightningcss-light` 与 `--lightningcss-dark` 回退变量，旧浏览器也能切换。PWA 的 `theme-color` 按系统外观分为 `#ffffff` 和 `#111113`，manifest 使用深色值。

## 颜色

### 灰阶

| Token | 用途 | 浅色 | 深色 |
| --- | --- | --- | --- |
| `--surface` | 页面底色 | `#ffffff` | `#111113` |
| `--sidebar` | 侧栏 | `#f7f7f8` | `#0c0c0e` |
| `--panel` | 卡片、弹窗、输入卡 | `#ffffff` | `#18181b` |
| `--raised` | 按钮、代码、气泡等抬升元素 | `#f4f4f5` | `#1f1f23` |
| `--hover` | 悬停底色 | `#ededf0` | `#26262b` |
| `--line` | 分隔线、弱描边 | `#ececef` | `#232328` |
| `--border` | 控件描边 | `#dedee3` | `#2e2e35` |
| `--border-strong` | 悬停描边 | `#c4c4cc` | `#46464f` |
| `--text` | 正文、标题 | `#18181b` | `#ededef` |
| `--muted` | 次要文字 | `#52525b` | `#a1a1aa` |
| `--subtle` | 辅助文字、占位 | `#6b6b74` | `#8a8a93` |

三级文字在各自主题的页面底色、侧栏和抬升底色上都达到 4.5:1 以上，`--subtle` 最低约 4.8:1。

### 品牌色

品牌色为灰调紫罗兰，色相 300°，用 OKLCH 定义。实心元素彩度 0.10，选中浅底彩度 0.07。

| Token | 用途 | 浅色 | 深色 |
| --- | --- | --- | --- |
| `--accent` | 链接、焦点框、选中图标和文字 | `oklch(0.5 0.1 300)` | `oklch(0.78 0.1 300)` |
| `--accent-solid` | 主按钮、发送按钮、开关等实心填充 | `oklch(0.55 0.1 300)` | 同左 |
| `--accent-solid-hover` | 实心填充悬停，两种主题都加深，白字对比度 6.25:1 | `oklch(0.5 0.1 300)` | `oklch(0.5 0.1 300)` |
| `--accent-soft` | 当前导航、选中任务、选中筛选的浅底 | `oklch(0.6 0.07 300 / 13%)` | `oklch(0.62 0.07 300 / 18%)` |
| `--accent-ink` | 实心填充上的文字 | `#ffffff` | `#ffffff` |
| `--mark` | 搜索命中高亮 | `oklch(0.86 0.07 300)` | `oklch(0.42 0.07 300)` |

`--accent-solid` 上的白字对比度约 5:1。

**用在**：主按钮（新任务、派发、发送）、当前导航和选中任务、选中的筛选与开关、键盘焦点框、文内链接、品牌标。

**不用在**：任务状态、大面积背景、正文与标题。一个视图里的实心品牌色按钮通常只有一个主操作。

### 状态色

状态色只表达任务和连接状态。标签用状态色文字，描边混入 35%，底色混入 10%，写法如 `color-mix(in srgb, var(--danger) 10%, transparent)`。列表中的状态还要配不同形状的图标，不只靠颜色区分。

| Token | 状态 | 浅色 | 深色 |
| --- | --- | --- | --- |
| `--info` | 执行中、正在启动、读取中 | `#2563eb` | `#6ea8fe` |
| `--success` | 已交付、在线 | `#15803d` | `#6fcf97` |
| `--warning` | 待核对、排队占用、离线 | `#b45309` | `#f0b35a` |
| `--warning-ink` | 警告实心底上的文字 | `#ffffff` | `#2a1d0b` |
| `--danger` | 失败、访问失效 | `#dc2626` | `#f87171` |

会话标识色 `--session-color` 是例外，由 `data-tone` 在六种色相中选取，只用于区分同一任务内的会话。品牌标使用 `--logo-*`。

排队中、已中断、已取消用 `--muted`。品牌紫与四种状态色的 OKLCH 色相至少相差约 35°，与「执行中」的蓝色最接近，品牌色不要再往蓝偏。

### 层级

| Token | 用途 |
| --- | --- |
| `--scrim` | 弹窗遮罩、手机侧栏遮罩 |
| `--shadow-sm` | 浮起的小控件 |
| `--shadow-md` | Toast |
| `--shadow-lg` | 下拉、弹出菜单、输入区浮层 |
| `--shadow-xl` | 命令菜单 |

浅色主题的阴影透明度为 8% 到 16%，深色主题为 33% 到 45%。

## 字体

字体栈为 `system-ui, -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif`，根字号 14px。

| Token | 字号 | 用途 |
| --- | --- | --- |
| `--font-xs` | 11px | 快捷键、标签、时间戳 |
| `--font-sm` | 12px | 元信息、筛选标签、次要按钮 |
| `--font-md` | 13px | 列表行、按钮、侧栏条目 |
| `--font-base` | 14px | 正文 |
| `--font-lg` | 15px | 结果小节标题、任务页标题、品牌名 |
| `--font-xl` | 22px | 页标题 |
| `--font-2xl` | 26px | 空状态大标题 |

字重只用 400、500、600。手机上的文本输入保持 16px，避免 iOS 自动缩放。

## 圆角

| Token | 值 | 用途 |
| --- | --- | --- |
| `--radius-xs` | 4px | 搜索高亮、行内代码、细指示条 |
| `--radius-sm` | 6px | 图标按钮、小标签 |
| `--radius-md` | 8px | 按钮、侧栏条目、输入框 |
| `--radius-lg` | 10px | 列表容器、弹窗、卡片 |
| `--radius-xl` | 14px | 输入卡、消息气泡 |
| `--radius-full` | 999px | 筛选标签、胶囊状态 |

圆点和头像用 `50%`。Tailwind 的 `rounded-*` 工具类读取同名变量，与手写样式一致。

## 间距与尺寸

- 间距以 4px 为基数，常用 4、8、12、16、24、32。紧凑控件内部可用 2、6、10、14px 半档，不再使用奇数间距。
- 桌面控件高度用 28、32、36、40px。
- 手机点击区不小于 38px，按钮和控件引用 `--touch-target`。总览任务行不低于 64px，侧栏任务行等单行列表不低于 44px。
- 正文内容宽度上限为 `--content-width`（960px），两侧留白为 `--content-gutter`。

## 新增样式时

1. 先在上面各表里找语义相符的 token。没有合适的，先在本文和 `:root` 里补 token，再在组件里引用。
2. 半透明色用 `color-mix()` 混入现有 token，不另写 rgba。
3. 在深浅两种主题下各看一次，包括悬停、选中、禁用和焦点态。
