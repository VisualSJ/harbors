# Harbors 设计系统规范 (Design System)

本文是 **Harbors（港口）** 前端界面视觉语言、语义化 Design Tokens、双主题体系、终端 ANSI 色彩标定与核心组件交互模式的**唯一权威设计规范（Single Source of Truth）**。

> 所有前端样式实现必须以 [`frontend/design-system/`](../../frontend/design-system/) 为唯一 Token 与原语来源，严禁在业务 Feature（`feature-*` / `app-shell`）中硬编码颜色值。模块依赖约束详见 [module-boundaries.md](../architecture/module-boundaries.md)，Agent 对话区专项交互与排版规范详见 [agent-chat-ux.md](./agent-chat-ux.md)。

---

## 1. 设计理念与视觉定位

**Harbors（港口）** 是一个面向工程团队的本地多 Agent 开发与终端编排工作台。界面设计围绕「**深港庇护（Calm） · 精密刻度（High-Precision） · 高信噪比（High-Signal）**」三项原则展开：

1. **低视觉疲劳（Calm Shelter）**
   - 借鉴 Linear、Raycast 的微阶梯表面层次（Micro-Stepped Surface Ladder）与 Flexoki 的暖纸印刷墨水哲学，**坚决拒绝纯黑（`#000000`）与刺眼纯白（`#ffffff`）画布**。
   - 界面层级主要通过细微明度阶梯与 `1px` 极细边框（Hairline Border）区分，仅在弹窗等浮层使用克制的阴影，保证长时间并行监控多个 Agent 与终端不疲劳。
2. **高信噪比状态反馈（High-Signal Telemetry）**
   - 中性底色大面积保持沉静，将高饱和度色相严格保留给**当前焦点、Agent 运行状态、人工审批提醒（Approval）与 Git Diff 变更**。
   - 6 种 Agent 生命周期状态（`idle | running | waiting_approval | waiting_input | error | exited`）各自拥有明确且互不混淆的语义色相与动效规则。
3. **工具级信息密度与排版精度（High-Precision Craft）**
   - 严格区分 **UI 无衬线体（UI Sans）** 与 **代码/终端等宽体（Code Mono）**。
   - 所有动态数值（终端 `cols × rows`、`pgid`、Token 用量、耗时 `ms`、Diff 行号与 `+/-` 统计）强制启用 `font-variant-numeric: tabular-nums`，杜绝实时刷新时的水平抖动。
4. **双主题一等公民（Dual First-Class Themes）**
   - **Harbor Dark（深港暗色 `dark`）** 与 **Harbor Warm（暖纸浅色 `warm`）** 均为完整独立标定的一等主题，包括 `xterm.js` 终端 16 色 ANSI 调色板与 Diff 配色，支持零刷新实时切换与本地持久化。

---

### 工作台布局与控件

- 任务中心独占右侧内容区，隐藏会话标签栏和面板，保留后台会话。列表、详情、新建和编辑在页内切换，定时设置使用小弹窗。按右侧可用宽度切换单列布局。

- 展开侧栏时，将品牌、折叠开关和连接状态放入侧栏，会话标签承担主区域导航。折叠或尚未取得连接时，在顶栏保留连接入口。
- 侧栏与输入区使用轻磨砂材质，正文使用不透明底色。开启减少透明度或高对比度后使用实色。参考 [Apple HIG Materials](https://developer.apple.com/design/human-interface-guidelines/materials)。
- 创建按钮以分组为上下文，使用加号、可访问名称与悬停或聚焦提示。低频工作区操作收进带文字的视图菜单。参考 [Material 3 Icon buttons](https://m3.material.io/components/icon-buttons/overview)。
- 会话正文和输入提示使用 13px，辅助信息使用 11–12px。输入区优先单行，空间不足时工具栏整体换行。窄窗口将配置收进弹层，保留发送或停止操作。

## 2. 双主题视觉人格

| 主题标识 | 中文名称 | 视觉意象与适用场景 | 核心配色策略 |
| :--- | :--- | :--- | :--- |
| `dark`（默认） | **Harbor Dark（深港暗色）** | 深夜港口控制台；暗光环境、长时间终端与多 Agent 并行编排 | 深蓝灰石板底（`#0c1017` → `#1c2433`）、极细冷灰发丝线、冷静港湾蓝主色（`#2c7be5` / `#68b5ff`）、琥珀审批灯、翡翠在线态 |
| `warm` | **Harbor Warm（暖纸浅色）** | 日间暖纸海图与手稿工作台（灵感取自 Flexoki 暖纸与砂岩）；自然光/明亮办公环境低眩光阅读与代码审阅 | 暖宣纸/亚麻底（`#f8f5ec` / `#fbf8f1` / `#f1ede1`）、温润深褐墨水字（`#1f1b16` / `#574f45`）、暖石灰发丝线、深港青蓝主色（`#1f6f6d`）与专为浅底标定的低眩光 16 色终端墨水 |

> **为什么 Warm 主题采用深港青蓝（Deep Harbor Teal `#1f6f6d`）而非赤陶色作为主强调色？**
> 赤陶色/焦橙色虽具暖调气质，但在 Agent 工作台中极易与 `waiting_approval`（琥珀警示）和 `error` / Diff 删除（朱砂红）产生视觉冲突。深港青蓝既呼应「Harbors 港口」的海洋意象，又在暖纸画布上达到 **5.6:1+** 的 WCAG AA 对比度，使主要操作、审批警告与错误三者信号彻底分离。

---

## 3. 语义 Token 架构

借鉴 Radix Colors 的**位置语义化（Positional Semantics）**思想：所有组件只消费语义变量，由 `:root, [data-theme="dark"]` 与 `[data-theme="warm"]` 在顶层完成映射切换，组件样式层零条件判断。

### 3.1 表面层级阶梯（Surface Elevation Ladder）

| Semantic Token | UI 角色与用途 | `dark`（Harbor Dark） | `warm`（Harbor Warm） |
| :--- | :--- | :--- | :--- |
| `--bg-app` | 最底层画布：终端背景、Diff 代码区、主壳底色 | `#0c1017` | `#f8f5ec` |
| `--bg-sidebar` | 导航栏、Topbar、Panel 顶栏、Composer 底栏 | `#111620` | `#f1ede1` |
| `--bg-panel` | 主内容面板底色（Agent Chat 对话流背景） | `#151b26` | `#fbf8f1` |
| `--bg-subtle` | 嵌套低权重折叠块（Thinking 思考块、系统提示） | `#121822` | `#f3efe4` |
| `--bg-elevated` | 抬升卡片、次要按钮、中性徽章、对话气泡 | `#1c2433` | `#f4efe2` |
| `--bg-hover` | 列表项、Tab、按钮悬停态 | `#232d40` | `#ebe5d6` |
| `--bg-active` | 选中工作区、活跃会话、当前 Tab | `#29364d` | `#e2dac7` |
| `--bg-input` | 文本输入框、代码片段槽（Recessed Well） | `#0a0e14` | `#fdfbf5` |
| `--backdrop-scrim` | 弹窗遮罩层 | `rgba(6, 9, 14, 0.74)` | `rgba(31, 27, 22, 0.42)` |

### 3.2 边框与焦点环（Hairline Borders & Focus）

| Semantic Token | UI 角色与用途 | `dark` | `warm` |
| :--- | :--- | :--- | :--- |
| `--border-subtle` | 区域分隔线、Panel 顶栏底边、卡片默认边框 | `#1f2838` | `#e4ddcd` |
| `--border-default` | 次要控件、分段控制器外壳边框 | `#2a364b` | `#d6cebc` |
| `--border-strong` | 输入框、活跃列表项、弹窗轮廓、悬停强化边框 | `#384761` | `#c4baa5` |
| `--border-focus` | 键盘焦点与输入框聚焦边框 | `#58a6ff` | `#1f6f6d` |
| `--focus-ring` | 全局 `:focus-visible` 键盘焦点光环 | `0 0 0 2px rgba(88, 166, 255, 0.32)` | `0 0 0 2px rgba(31, 111, 109, 0.24)` |

### 3.3 文字层级与对比度（Text Hierarchy）

| Semantic Token | UI 角色 | `dark` | `warm` | 对比度目标 |
| :--- | :--- | :--- | :--- | :--- |
| `--text-primary` | 标题、正文、终端/代码主体、活跃态文字 | `#e6edf6` | `#1f1b16` | ≥ 12:1 (AAA) |
| `--text-secondary` | 导航项、标签、工具详情、辅助说明 | `#99a7bd` | `#574f45` | ≥ 6.5:1 (AA+) |
| `--text-muted` | 时间戳、路径副标题、Placeholder、行号、空态说明 | `#6c7b93` | `#7c7264` | ≥ 4.5:1 (AA) |
| `--text-on-accent` | 主强调色按钮文字 | `#f8fbff` | `#fdfbf5` | ≥ 4.8:1 (AA) |

### 3.4 品牌与主强调色（Brand & Primary Accent）

| Semantic Token | 用途 | `dark` | `warm` |
| :--- | :--- | :--- | :--- |
| `--accent` | 主按钮实心底色、活跃指示条 | `#2c7be5` | `#1f6f6d` |
| `--accent-hover` | 主按钮悬停底色 | `#3b89f0` | `#185c5a` |
| `--accent-fg` | 强调色徽章文字、链接、高对比前景 | `#78b4ff` | `#175957` |
| `--accent-soft` | 强调色浅底（提示条、徽章背景） | `rgba(76, 141, 246, 0.14)` | `rgba(31, 111, 109, 0.11)` |
| `--accent-border` | 强调色徽章/卡片边框 | `rgba(76, 141, 246, 0.34)` | `rgba(31, 111, 109, 0.28)` |
| `--logo-gradient` | Topbar Harbors 徽标底纹 | `linear-gradient(135deg, #38bdf8 0%, #2c7be5 100%)` | `linear-gradient(135deg, #27857d 0%, #175957 100%)` |
| `--logo-fg` | Topbar Harbors 徽标图标色 | `#09131d` | `#fdfbf5` |

### 3.5 Agent 6 态语义状态色（Agent Lifecycle Status）

对应 `contracts/` 中的 `AgentStatus = 'idle' | 'running' | 'waiting_approval' | 'waiting_input' | 'error' | 'exited'`：

| AgentStatus | StatusDot Tone | 脉动动效 | Token | `dark` | `warm` | 语义含义 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `idle` | `idle` | 否 | `--status-idle` | `#34d399` | `#2d7a47` | 在线就绪 / 守护进程已连接 |
| `running` | `running` | **是** | `--status-running` | `#38bdf8` | `#1f6f8b` | Agent 推理/执行中或正在连接 |
| `waiting_approval` | `warning` | **是** | `--status-warning` | `#f59e0b` | `#b86b09` | 挂起等待人工审批（最高视觉优先级） |
| `waiting_input` | `waiting` | 否 | `--status-waiting` | `#a78bfa` | `#6d4c9f` | 等待用户补充输入 |
| `error` | `error` | 否 | `--status-error` | `#f87171` | `#b83227` | 异常终止或连接故障 |
| `exited` | `muted` | 否 | `--status-muted` | `#6c7b93` | `#857b6d` | 会话已退出或离线 |

### 3.6 语义反馈色组（Success / Warning / Danger / Info）

| 语义 | Token 组（`bg` / `border` / `fg`） | `dark` | `warm` |
| :--- | :--- | :--- | :--- |
| **Success** | `--success-bg` / `--success-border` / `--success-fg` | `rgba(52, 211, 153, 0.13)` / `rgba(52, 211, 153, 0.32)` / `#52e0a5` | `rgba(45, 122, 71, 0.11)` / `rgba(45, 122, 71, 0.28)` / `#216337` |
| **Warning** | `--warning-bg` / `--warning-border` / `--warning-fg` | `rgba(245, 158, 11, 0.14)` / `rgba(245, 158, 11, 0.36)` / `#fbbf24` | `rgba(184, 107, 9, 0.12)` / `rgba(184, 107, 9, 0.30)` / `#965405` |
| **Danger** | `--danger-bg` / `--danger-border` / `--danger-fg` | `rgba(248, 113, 113, 0.14)` / `rgba(248, 113, 113, 0.36)` / `#fca5a5` | `rgba(184, 50, 39, 0.11)` / `rgba(184, 50, 39, 0.28)` / `#9e261d` |
| **Info** | `--info-bg` / `--info-border` / `--info-fg` | `rgba(56, 189, 248, 0.13)` / `rgba(56, 189, 248, 0.32)` / `#7dd3fc` | `rgba(31, 111, 139, 0.11)` / `rgba(31, 111, 139, 0.28)` / `#185970` |

### 3.7 Git Diff 语义色组

| Semantic Token | 作用 | `dark` | `warm` |
| :--- | :--- | :--- | :--- |
| `--diff-add-bg` | 新增行背景 | `rgba(46, 160, 67, 0.14)` | `rgba(45, 122, 71, 0.11)` |
| `--diff-add-gutter` | 新增行号槽高亮 | `rgba(46, 160, 67, 0.24)` | `rgba(45, 122, 71, 0.20)` |
| `--diff-add-fg` | 新增行前景 | `#7ee787` | `#1d5932` |
| `--diff-del-bg` | 删除行背景 | `rgba(248, 81, 73, 0.14)` | `rgba(184, 50, 39, 0.10)` |
| `--diff-del-gutter` | 删除行号槽高亮 | `rgba(248, 81, 73, 0.24)` | `rgba(184, 50, 39, 0.19)` |
| `--diff-del-fg` | 删除行前景 | `#ffa198` | `#96231b` |
| `--diff-hunk-bg` | `@@ ... @@` Hunk 头背景 | `rgba(56, 139, 253, 0.12)` | `rgba(31, 111, 109, 0.10)` |
| `--diff-hunk-fg` | Hunk 头文字 | `#79c0ff` | `#175957` |

### 3.8 阴影与滚轮（Elevation & Scrollbar）

| Semantic Token | `dark` | `warm` |
| :--- | :--- | :--- |
| `--shadow-sm` | `0 1px 2px rgba(0, 0, 0, 0.35)` | `0 1px 2px rgba(31, 27, 22, 0.06)` |
| `--shadow-md` | `0 8px 24px rgba(0, 0, 0, 0.42), inset 0 1px 0 rgba(255, 255, 255, 0.04)` | `0 8px 24px rgba(31, 27, 22, 0.09)` |
| `--shadow-modal` | `0 24px 60px rgba(0, 0, 0, 0.60), inset 0 1px 0 rgba(255, 255, 255, 0.05)` | `0 24px 56px rgba(31, 27, 22, 0.16), 0 4px 12px rgba(31, 27, 22, 0.08)` |
| `--scrollbar-thumb` | `rgba(153, 167, 189, 0.20)` | `rgba(87, 79, 69, 0.20)` |
| `--scrollbar-thumb-hover` | `rgba(153, 167, 189, 0.36)` | `rgba(87, 79, 69, 0.36)` |

---

## 4. 终端 16 色 ANSI 标定方案 (`xterm.js`)

终端画布背景与 `--bg-app` **精确同色**，消除终端与界面壳之间的割裂黑框。通过 `getTerminalTheme(theme: HarborTheme)` 动态输出完整 `ITheme`，在主题切换时直接写入 `terminal.options.theme`，实现**零重连、零闪烁、不丢缓冲**的即时换肤。

> **暖纸模式 ANSI 可读性关键约束**：CLI 工具（如 `git`、`vitest`、`claude`、`codex`）常使用 ANSI Yellow（3/11）、Cyan（6/14）和 Bright White（15）。在浅底暖纸（`#f8f5ec`）上：
> - `yellow` 与 `cyan` 必须降低明度并转向赭石金（`#9e6b05`）与深松石青（`#1d7069`）；
> - `white`（7）映射为暖灰墨（`#6f675b`），`brightWhite`（15）映射为深炭墨（`#2c2720`），避免浅底白字不可见（借鉴 Flexoki Light 原则）。

| `ITheme` 字段 | ANSI 编号 | `dark`（Harbor Dark） | `warm`（Harbor Warm） |
| :--- | :--- | :--- | :--- |
| `background` | — | `#0c1017` | `#f8f5ec` |
| `foreground` | — | `#e2e8f0` | `#1f1b16` |
| `cursor` | — | `#58a6ff` | `#1f6f6d` |
| `cursorAccent` | — | `#0c1017` | `#f8f5ec` |
| `selectionBackground` | — | `rgba(88, 166, 255, 0.28)` | `rgba(31, 111, 109, 0.20)` |
| `selectionForeground` | — | `#f8fafc` | `#1f1b16` |
| `black` | 0 | `#1b2230` | `#1f1b16` |
| `red` | 1 | `#f07178` | `#af3029` |
| `green` | 2 | `#4fd18b` | `#3e6b2c` |
| `yellow` | 3 | `#e8b954` | `#9e6b05` |
| `blue` | 4 | `#60a5fa` | `#205ea6` |
| `magenta` | 5 | `#c084fc` | `#8b3a6c` |
| `cyan` | 6 | `#3ec8d8` | `#1d7069` |
| `white` | 7 | `#d6dde8` | `#6f675b` |
| `brightBlack` | 8 | `#687790` | `#7c7264` |
| `brightRed` | 9 | `#ff969b` | `#c94036` |
| `brightGreen` | 10 | `#7ee7ad` | `#4f8238` |
| `brightYellow` | 11 | `#f6d482` | `#b57d0c` |
| `brightBlue` | 12 | `#93c5fd` | `#2f72bd` |
| `brightMagenta` | 13 | `#d8b4fe` | `#a34980` |
| `brightCyan` | 14 | `#7ae2ee` | `#27857d` |
| `brightWhite` | 15 | `#f4f7fb` | `#2c2720` |

---

## 5. 排版、间距、圆角与动效规范

### 5.1 字体栈与字号阶梯

- **UI 无衬线栈（`--font-sans`）**：`'Inter', -apple-system, BlinkMacSystemFont, 'SF Pro Text', 'Segoe UI', Roboto, sans-serif`
- **代码/终端等宽栈（`--font-mono`）**：`'JetBrains Mono', 'SF Mono', 'Berkeley Mono', Menlo, Monaco, Consolas, monospace`

| 层级 | 字号 | 行高 | 字重 | 字距 | 适用场景 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| Brand / Modal Title | `14px` | `1.35` | `600–700` | `-0.015em` | Topbar 品牌名、弹窗标题 |
| Body / Chat Prose | `13px` | `1.55` | `400` | `0` | Agent 对话正文、表单输入、空状态说明 |
| Panel Title / Button `md` | `13px` | `1.4` | `500–600` | `-0.01em` | 面板标题、标准按钮、侧栏标题 |
| Control / Code / Diff | `12px` | `1.5` | `400–500` | `0` | `sm` 按钮、导航 Tab、Tool JSON、Diff 代码行 |
| Micro / Metadata / Badge | `11px` | `1.4` | `500–600` | `0.02–0.06em` | 侧栏分区头（大写）、分支名、Token 计数、`cols×rows`、`pgid` |
| Terminal Canvas | `13px` | `1.28` | `400` | `0` | `xterm.js` PTY 渲染画布 |

- **等宽数字（Tabular Numerals）**：对所有动态更新指标（尺寸、PID/PGID、Token 统计、工具耗时、Diff 行号与 `+/-` 统计、Badge 计数）应用 `font-variant-numeric: tabular-nums`（或 `.hb-tabular` 工具类）。

### 5.2 4px 间距网格（Spacing Scale）

基础步进为 `4px`：`4px`（微距） · `8px`（组件内元素间距） · `12px`（卡片/顶栏内边距） · `16px`（消息轮次与弹窗正文间距） · `24px`（空状态呼吸留白）。

### 5.3 圆角梯度（Radii）

| Token | 值 | 适用范围 |
| :--- | :--- | :--- |
| `--radius-xs` | `4px` | 迷你标签、行内代码片段 |
| `--radius-sm` | `6px` | 按钮、输入框、侧栏列表项、分段 Tab 项 |
| `--radius-md` | `8px` | 卡片、Tool/Thinking 折叠器、分段切换容器、Approval 卡片 |
| `--radius-lg` | `12px` | 弹窗面板、用户 Prompt 气泡 |
| `--radius-pill` | `999px` | Badge 胶囊、ThemeToggle 药丸、StatusDot |

### 5.4 动效与无障碍规范（Motion & Accessibility）

- **克制、瞬时反馈**：悬停与颜色使用 `--motion-fast`（120ms），选中、浮层和弹窗使用 `--motion-normal`（150ms），侧栏布局使用 `--motion-layout`（200ms），统一使用 `--ease-ui`，绝不使用拖沓的弹性动画阻塞键盘流。
- **状态脉动限制**：仅 `running` 与 `waiting_approval` 两个需要持续关注的活跃态允许 `hb-pulse` 呼吸动效（`--motion-pulse`，1.8s）。
- **尊重减弱动效**：在 `@media (prefers-reduced-motion: reduce)` 下自动关闭脉动与过渡动画。
- **键盘可见焦点**：统一使用 `:focus-visible` 搭配 `--focus-ring`，鼠标点击不产生多余外框，键盘 Tab 导航清晰可见。

---

## 6. 核心组件与界面模式

1. **ThemeToggle（暗色 / 暖纸切换器）**
   - 位于 Topbar 右侧（紧邻守护进程连接状态按钮），采用紧凑双段式 `role="radiogroup"` 切换器（`Dark` / `Warm`），带极简线性月亮/太阳图标。
   - 切换立即更新 `document.documentElement.dataset.theme`、持久化至 `localStorage['harbor.theme']`，并通过订阅机制即时同步所有已挂载的 `xterm.js` 实例。
   - `frontend/index.html` 在脚本挂载前执行防闪烁（Anti-FOUC）内联初始化，确保刷新页面无主题跳闪。
2. **AppShell Topbar & Sidebar**
   - **Topbar（`44px`）**：左侧 Harbors 港口几何徽标 + 品牌名；居中四态视图切换分段器（`Agent Chat` / `Terminal` / `Split` / `Diff`，带审批与 Diff 计数徽章）；右侧 `ThemeToggle` + Daemon 连接状态按钮。
   - **Sidebar（`272px`）**：上半区 `Workspaces`（展示工作树名、Git 分支与 `main` 标记，附带计数），下半区自适应扩展 `Sessions`（左侧 `StatusDot`、会话标题、Adapter 类型与模式、右侧待审批 Badge）；选中项左侧呈现 `2px` `--accent` 锚定指示条。
3. **AgentChatPane（原生 Agent 对话流）**
   - 对话流主体采用最大阅读宽度约束（`max-width: 840px` 居中流），兼顾超宽屏下的舒适扫读。
   - `Thinking` 思考块与 `ToolCard` 工具调用采用语义化可折叠 `<details>`，带旋转指示箭头与清晰 `Input` / `Output` 代码槽；正在运行的工具默认展开。
   - `ApprovalBanner` 固定贴靠在 Composer 上方，以琥珀边框与高对比 `Allow` / `Deny` 按钮确保人工审批不可遗漏。
4. **TerminalPane（多终端 PTY 视图）**
   - 顶栏展示实时 `StatusDot`、会话名、工作目录 `cwd`、等宽数字 `cols × rows` 与 `pgid`，并支持在 Agent 会话中一键切换 `Native Agent View`。
   - 渲染层通过 `requestAnimationFrame` 安全挂载与尺寸守卫兼容 React 19 StrictMode，避免重复附着或 `dimensions` 报错。
5. **DiffViewerPane（Git Diff 审阅视图）**
   - 左侧可拖拽文件变更列表（状态单字母徽章 `A / M / D / R / ?` + 路径 + 等宽 `+/-` 统计），右侧 Unified Patch 视图配备粘性文件头与语义化行号槽高亮。

---

## 7. 前端工程实现映射

本规范由 Level 0 模块 [`frontend/design-system/`](../../frontend/design-system/) 唯一落地：

```text
frontend/design-system/
├── index.ts                  # 唯一对外导出入口（组件 + 主题控制 API + 终端主题函数）
├── internal/
│   ├── tokens.css            # 双主题 CSS Variables + 基础排版 + 原语样式
│   ├── theme.ts              # HarborTheme 状态管理、localStorage 持久化、useHarborTheme、getTerminalTheme
│   ├── ThemeToggle.tsx       # Dark / Warm 分段切换组件
│   ├── Button.tsx            # 5 种变体 × 2 种尺寸按钮
│   ├── Badge.tsx             # 6 种语义状态徽章
│   ├── StatusDot.tsx         # 6 态生命周期指示点
│   ├── Panel.tsx             # 标准带顶栏/操作区的工作面板
│   └── SplitPane.tsx         # 支持拖拽缩放与双击复位的双分栏容器
└── __tests__/
    └── theme.test.ts         # 主题切换与 16 色终端 ANSI 映射单元测试
```

- **边界约束**：`design-system/` 属于前端 Level 0 模块，严禁引用 `protocol-client/`、`state-*`、`feature-*` 或 `app-shell/`；外部模块严禁穿透 `design-system/internal/*`。

### 工作台设置

顶部齿轮打开「设置」。界面语言、主题与终端样式在当前浏览器即时生效。终端使用本机字体及等宽后备字体，字号范围 10–24 px，可跟随界面或独立选用暗色、暖色调色板。修改时保留 xterm 实例及滚动内容，只有可写视图上报尺寸。恢复终端默认值保留界面语言和主题。本机工作台另有连接设置入口，远程浏览器沿用已配对的同源连接。

侧栏每个项目有独立的折叠按钮和新建菜单，项目标题可收起整区。Bot 行常驻齿轮进入资料、角色设定与长期记忆。修改角色指令请编辑 SOUL.md，资料简介独立保存。已创建 Bot 的驱动与主会话保持绑定。
