# Agent Chat UI 与交互体验规范（对齐 Orca Native Chat）

本文是 [design-system.md](./design-system.md) 在 `frontend/feature-agent-chat/` 场景下的专项交互与视觉细则，核心范式直接对标 `stablyai/orca` 的 Native Chat 设计语言，并完全适配 Harbors 的 **Harbor Dark（深港暗色）** 与 **Harbor Warm（暖纸浅色）** 双主题体系。

---

## 1. 核心视觉哲学：去框化编辑流（Quiet Editorial Transcript）

1. **助手正文无外框**：助手的 Markdown 回复直接铺在 `--chat-canvas` 主画布上，不套圆角卡片外框。把边框与抬升底色留给真正需要视觉隔离的元素：**用户消息气泡、代码块、展开的工具详情、权限审批安全卡、底部输入坞**。
2. **与输入坞同宽的居中列**：消息流与底部输入坞共享同一最大宽度（`--chat-content-max-width: 760px`），视觉纵轴对齐，避免宽屏下行长失控。
3. **静默克制的状态语言**：默认中性色承载界面骨架，色彩只留给真实状态（活跃脉动、待审批琥珀警告、错误红、Diff 增删）。UI 文案不夸大结果，进行中用过程词（`Running…` / `Thinking…`），仅在收到确认事件后用结果词（`Completed` / `Denied`）。

---

## 2. Chat 专属字号与色彩阶梯

所有聊天区域元素严格使用以下 5 档字号（禁止在组件内随意写散落像素值）：

| Token | 尺寸 | 用途 |
| :--- | :--- | :--- |
| `--chat-text-sm` | `13px` (行高 `1.6` 正文 / `20px` 单行) | 助手正文、用户气泡、工具/思考单行摘要、输入框正文 |
| `--chat-text-xs` | `12px` | 标签、耗时、Token 计数、折叠次级信息 |
| `--chat-text-2xs` | `11px` | 区块标题、代码语言标识、属性标签 |
| `--chat-text-3xs` | `10px` | 微型状态徽章与角标 |
| `--chat-text-code` | `12px` (等宽字体) | 行内代码、代码块、命令行输入、工具输出 |

色彩角色（均在 `frontend/design-system/internal/tokens.css` 的 `dark` 与 `warm` 中成对定义）：
- `--chat-canvas`：主画布底色
- `--chat-fg` / `--chat-fg-strong` / `--chat-fg-faint`：正文主字色 / 标题与强调字色 / 思考与工具摘要次级字色（Markdown 粗体与标题保持正文色系、靠字重区分）
- `--chat-user-surface` / `--chat-user-border`：用户消息气泡（`max-width: 80%`、`rounded-xl`、`10px 14px`）
- `--chat-inline-code-surface` / `--chat-code-surface` / `--chat-code-border`：行内代码胶囊与代码块表面
- `--chat-row-hover`：单行可折叠活动行的轻悬停底色
- `--chat-focus-ring`：滚动容器内整行控件采用 **inset 内嵌焦点环**，防裁剪

---

## 3. 五大核心交互组件规范

### 3.1 富 Markdown 与代码块渲染
- 支持标题（`h1`–`h4`）、段落、有序/无序列表、粗体/斜体/删除线、行内代码胶囊、引用块、表格、分割线与围栏代码块。
- 代码块顶部带语言标签与一键 `Copy` 按钮（复制后短暂反馈 `Copied` 并预留按钮宽度，避免抖动）。
- 已完成的助手回复下方提供轻量操作条（`Copy response`、若有工作区变更提供 `Review Diff` 快捷入口），流式生成中隐藏。

### 3.2 Reasoning / Thinking 极简折叠行
- 单行紧凑呈现，左置折叠箭头（常态微弱/悬停或展开时显现，展开旋转 90°）：
  - 进行中：`Thinking…`（带温和闪烁微动效，遵守 `prefers-reduced-motion`）；
  - 完成后：自动折叠为 `Thought for X.Xs`（或字符数摘要）。
- 点击展开后内容以 `--chat-fg-faint` 缩进显示，并限制最大高度（`max-height: 260px` 内部滚动），绝不把对话流无限拉长。

### 3.3 工具执行行（Tool Line）与多步聚合（Tool Run）
- **单行句子化描述**（`min-height: 26px`）：`[折叠箭头] [图标] [动词] [精简目标] [耗时/状态]`：
  - `Bash` → `Ran` + 命令摘要
  - `Read` / `ReadFile` → `Read` + 文件名
  - `Edit` / `Write` → `Edited` / `Wrote` + 文件名
  - `Grep` / `Search` → `Searched` + 关键词
- **多步自动聚合**：同一回合出现 2 个及以上工具调用时，自动归入一个可折叠 **Activity Run**（展示汇总如 `3 tool calls · 1.4s`；运行中/待审批时展开可见当前步骤，回合结束后可一键折叠为单行）。
- **按需展开详情**：点击任意单条工具行才挂载并展开缩进的 `Command / Input` 与有界滚动 `Output` 代码块（`max-height: 240px`）。

### 3.4 底部联合停靠坞（Joined Bottom Dock）与悬浮“回到底部”圆钮
- **悬浮毛玻璃 `Jump to latest` 圆钮**（`32×32px` 圆形，`backdrop-filter: blur`）：
  - 仅在用户主动向上滚动离开底部时平滑淡入；
  - 鼠标按下执行 `preventDefault()`，点击回到底部时**绝不抢走输入框焦点**。
- **权限审批安全卡（Approval Dock）**：
  - 紧贴输入框正上方停靠（Joined Card），使用独立安全边框与微抬升表面；
  - 展示工具徽章、操作说明、等宽命令/参数预览；
  - 视觉权重遵循 Orca UX 规则：**主确认动作 `Allow` 使用高辨识主按钮，回退动作 `Deny` 保持克制不抢视觉重心**。
- **会话附件**
  - hello.chatAttachments 与会话 attachmentCapabilities 共同决定入口。可选择、粘贴或拖入附件，混合粘贴保留文字。仅文件会话拒绝图片并提示原因。
  - 每次最多 8 项、合计 20 MiB。PNG、JPEG、WebP 每张最多 4 MiB，支持的文本文件与 PDF 每份最多 10 MiB。支持列表以 contracts 为准。
  - 加入即上传。上传中或失败时禁止发送，可移除或重试失败项。按响应状态提示格式、权限、会话或大小问题。PDF 和超过 256 KiB 的文本提示 Agent 需要文件读取权限。全部就绪后可仅发附件。草稿按会话保留在内存中，成功后只移除已发送项。
  - 附件条支持横滑。历史图片接近可视区时才请求原图并缩小展示，点击放大，按 Esc 或关闭按钮返回。远离可视区时释放未打开的预览，浏览器不支持 IntersectionObserver 时直接加载。普通文件点击下载，内容不可用时保留名称并允许重试。
- **悬浮圆角输入坞（Floating Composer）**：
  - 居中限宽 `760px`，内部自动撑高多行输入区（`Enter` 发送、`Shift+Enter` 换行）；
  - 底栏左侧放 Agent/模式状态胶囊（如 `claude · structured`）与工作区标识；
  - 底栏右侧为**固定占位的单主动作按钮**：空闲态显示发送箭头（`Send`），Agent 运行中平滑切换为终止/打断按钮（`Stop`，调用 `sendTurn(..., { interrupt: true })` 或中断请求）。

### 3.5 空态启动引导与双轨切换
- 当结构化会话尚未开始首轮对话时，展示克制的居中空态与 3 个可点击的 **Starter Prompt** 快捷胶囊，点击直接填入或触发首轮对话。
- 当会话处于 `pty` 或 `none` 模式时，明确说明当前运行轨道并提供单步切换至 `Terminal` / `Split` 的直达按钮。
