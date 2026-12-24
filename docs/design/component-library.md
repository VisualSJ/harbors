# Harbors UI 组件库规范 (Component Library)

本文是 **Harbors（港口）** Level 0 可复用 UI 组件库 [`frontend/design-system/`](../../frontend/design-system/) 的选型与使用规范，配合 [design-system.md](./design-system.md)（Token 与双主题规范）及 [agent-chat-ux.md](./agent-chat-ux.md)（对话流专项交互规范）共同生效。

> **唯一入口（Public Barrel）与开源底层框架**：
> - Harbors 组件库以 **`radix-ui`**（无头可访问交互原语：Dialog / Select / DropdownMenu / Popover / Tooltip / Collapsible）与 **`lucide-react`**（统一图标集）为底层基础设施，在 `frontend/design-system/` 内统一封装 Graphite / Pearl 双主题视觉与交互契约。
> - 前端各业务模块（`feature-*` / `app-shell`）统一从 `../../design-system/index.js` **拼装组合**组件，**严禁**直接导入 `radix-ui` / `lucide-react`（由 `.dependency-cruiser.cjs` 规则 `frontend-only-design-system-imports-ui-framework` 强制拦截），也**严禁**手写原生 `<select>` 下拉（由 `components.test.ts` 静态守卫测试强制拦截）。
> - **严禁**穿透导入 `design-system/internal/*`（由 `.dependency-cruiser.cjs` 规则 `no-deep-internal-import` 强制拦截）。
> - `frontend/design-system/` 属于前端 **Level 0 纯展示层**，零 `@harbor/contracts`、零 `protocol-client`、零 `state-*` 业务依赖。

---

## 1. 组件选型

完整导出与类型以[公开入口](../../frontend/design-system/index.ts)为准。先确定[用户意图](interaction.md)，再决定原语。工作台侧栏调宽、主视图承载和面板内部双栏（如任务看板列表与详情并排）分别由 [ColumnResize](../../frontend/design-system/internal/ColumnResize.tsx)、[LayoutSurface](../../frontend/workbench/internal/LayoutSurface.tsx) 和 [SplitPane](../../frontend/design-system/internal/SplitPane.tsx) 处理。

所有原语均原生支持 **Graphite（`dark`）** 与 **Pearl（`warm`）** 双主题，样式完全消费 [`tokens.css`](../../frontend/design-system/internal/tokens.css) 语义变量，并由 [`primitives.css`](../../frontend/design-system/internal/primitives.css) 统一承载。

| 组件 | 来源文件 | 变体 / 尺寸 | 核心 Props 摘要 | 适用场景（When to Use） | 禁止场景（When NOT to Use） |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **`Button`** | `internal/Button.tsx` | `variant`: `primary \| secondary \| ghost \| success \| danger`<br>`size`: `sm \| md` | `variant`, `size`, `type` (默认 `button`), `disabled`, `onClick` | 所有操作按钮、弹窗提交/取消、工具栏操作 | 视图 Tab 切换（请用 `SegmentedControl`）、带复制反馈的操作（请用 `CopyButton`） |
| **`Badge`** | `internal/Badge.tsx` | `variant`: `neutral \| accent \| info \| success \| warning \| danger` | `variant`, `children` | 状态标记（`Installed` / `Not installed` / `plugin`）、待授权计数角标、`main` 分支标签 | 可点击动作按钮（请用 `Button`）、长段提示文案（请用 `Banner`） |
| **`StatusDot`** | `internal/StatusDot.tsx` | `tone`: `idle \| running \| warning \| waiting \| error \| muted` | `tone`, `pulse?`, `title?` | 会话生命周期指示、主机与 Daemon 在线/离线状态点 | 脱离文字说明的孤立色点（必须搭配 `title` 或相邻状态文本） |
| **`Panel`** | `internal/Panel.tsx` | `padded?: boolean` | `title?`, `subtitle?`, `actions?`, `padded?`, `children` | 主工作区一级容器（Chat / Terminal 单会话视图壳） | 弹窗内部小区块或轻量折叠行（请用 `Disclosure`） |
| **`ColumnResize`** | `internal/ColumnResize.tsx` | 水平调宽 | `name`, `label`, `min`, `max`, `initial` | 紧跟可调宽的前一栏，使用稳定偏好名，支持左右键和双击复位 | 移动抽屉、业务字段 |
| **`StatusIcon` / `HostLabel`** | `internal/StatusDot.tsx`、`internal/Badge.tsx` | 状态与来源 | 色调、图标、来源名称 | 给同名对象补足状态与主机上下文 | 用色点推断权限 |
| **`HistoryPager` / `PastApprovals`** | `internal/HistoryPager.tsx` | 历史阅读 | 分页状态、历史条目 | 加载更早内容、回看已记录的决定 | 处理实时审批 |
| **`PluginBoundary`** | `internal/PluginBoundary.tsx` | 错误隔离 | `fallback`, `children` | 页面和插件内容渲染失败时局部降级 | 替代业务请求校验 |
| **`SplitPane`** | `internal/SplitPane.tsx` | `direction`: `horizontal \| vertical` | `direction`, `initialRatio`, `minRatio`, `maxRatio`, `primary`, `secondary` | 支持拖拽缩放与双击复位的扩展页面内部双栏布局 | 需要独立记忆像素宽度的全局导航栏，或核心主工作区（主工作区固定为单会话视图） |
| **`ThemeToggle`** | `internal/ThemeToggle.tsx` | `dark \| warm` | `value?`, `onChange?`, `className?` | 外观设置与配对页主题切换，终端按偏好跟随 | 通用业务选项切换（请用 `SegmentedControl`） |
| **`Modal`** | `internal/Modal.tsx` (`radix-ui` Dialog) | `size`: `sm \| md \| lg \| xl`<br>`surface`: `default \| security` | `open`, `onClose`, `title`, `subtitle?`, `headerLeading?`, `headerActions?`, `maximized?`, `footer?`, `size`, `surface`, `closeOnBackdrop`, `closeOnEscape`, `onSubmit?` | 连接配置、创建 Worktree、启动 Agent、统一文件预览灯箱（`size="xl"`，支持 `maximized` 近全屏切换）、安全确认弹窗（`surface="security"`）；自动 Portal、焦点锁定、Esc 关闭 | 非阻塞式行内提示（请用 `Banner`）、简单折叠配置（请用 `Disclosure`） |
| **`Field`** | `internal/FormControls.tsx` | — | `label`, `htmlFor?`, `hint?`, `error?`, `required?`, `children` | 表单字段统一包装：标签、必填星标、辅助说明与错误反馈 | 非表单展示条目或无标签的纯图标按钮 |
| **`Input`** | `internal/FormControls.tsx` | `monospace?`, `invalid?` | 原生 `InputHTMLAttributes` + `invalid`, `monospace`, `ref` | 单行文本、路径、URL、密码/Token、命令覆盖输入 | 多行 Prompt 输入（请用 `Textarea`）、固定枚举选项（请用 `Select` 或 `SegmentedControl`） |
| **`Textarea`** | `internal/FormControls.tsx` | `monospace?`, `invalid?`, `autoResize?` | 原生 `TextareaHTMLAttributes` + `invalid`, `monospace`, `autoResize`, `maxAutoHeight`, `ref` | 表单内的多行 Prompt 或备注输入 | 单行标识符、路径或 Token 输入（请用 `Input`） |
| **`Select`** | `internal/Select.tsx` (`radix-ui` Select) | `variant`: `default \| pill`<br>`tone`: `neutral \| accent \| warning` | `value`, `onValueChange`, `options` (`{ value, label, description?, disabled? }[]`), `leadingIcon?`, `side?`, `align?`, `variant`, `tone` | 所有下拉选择（表单字段、对话底栏模型/速度/安全审核配置），Portal 浮层自动避障、支持选项描述与双主题样式 | 2–4 个高频主视图切换（请用 `SegmentedControl`）；**严禁使用原生 `<select>`** |
| **`Banner`** | `internal/Banner.tsx` | `variant`: `info \| warning \| danger \| success`<br>`layout`: `card \| strip` | `variant`, `layout`, `title?`, `action?`, `children` | 顶栏全宽断连/模式告警（`layout="strip"`）、弹窗或面板内安装引导/错误卡片（`layout="card"`） | 简短状态标签（请用 `Badge`）、整页空状态（请用 `EmptyState`） |
| **`SegmentedControl`** | `internal/SegmentedControl.tsx` | `size`: `sm \| md`<br>`fullWidth?: boolean` | `options` (`{ value, label, badge?, disabled?, title? }[]`), `value`, `onChange`, `ariaLabel`, `size`, `fullWidth` | 2–4 个固定枚举的视图模式或轻量筛选切换（如任务中心的列表/看板/层级切换，或 `全部 / 重要 / 关联会话` 筛选） | 动态增长列表（如多主机选择请用 `Select` 下拉框，第一栏不设主机分段筛选条）或带长描述的卡片选择 |
| **`EmptyState`** | `internal/EmptyState.tsx` | `compact?: boolean` | `icon?`, `title`, `description?`, `actions?`, `compact?` | 项目无会话引导、空白新对话启动建议、搜索无结果、侧栏紧凑空态（`compact`） | 运行时错误告警（请用 `Banner variant="danger"`） |
| **`CopyButton`** | `internal/CopyButton.tsx` | `size`: `sm \| md`<br>`variant`: `ButtonVariant` | `text`, `label?` (`Copy`), `copiedLabel?` (`Copied`), `size`, `variant`, `resetMs?`, `ariaLabel?`, `onCopied?` | 代码块复制、助手回复复制、命令/Token 复制 | 不涉及剪贴板的普通提交动作（请用 `Button`） |
| **`Tooltip` / `TooltipProvider`** | `internal/Tooltip.tsx` (`radix-ui` Tooltip) | `side`: `top \| right \| bottom \| left` | `content`, `side?`, `align?`, `disabled?`, `children` | 按钮/状态图标的即时主题化悬停说明 | 长段表单校验错误（请用 `Field error` 或 `Banner`） |
| **`DropdownMenu`** | `internal/Overlays.tsx` (`radix-ui` DropdownMenu) | `side`: `top \| bottom` | `trigger`, `items` (`{ id, label, description?, icon?, danger?, onSelect }[]`), `align?`, `side?` | 更多操作菜单、右键上下文菜单 | 需要回显选中值的表单/配置选择器（请用 `Select`） |
| **`Popover`** | `internal/Overlays.tsx` (`radix-ui` Popover) | `side`: `top \| right \| bottom \| left` | `trigger`, `open?`, `onOpenChange?`, `align?`, `side?`, `children` | 轻量自定义浮层面板（设置浮窗、Slash 命令面板等） | 阻塞式确认流程（请用 `Modal`） |
| **`Icons` & 范围图标集** | `internal/Icons.tsx` (`lucide-react`) | 统一 `strokeWidth` 线宽 | `CpuIcon`, `ZapIcon`, `ShieldIcon` 及精选 Bot / 项目专属线框图标注册表（`SCOPE_ICONS` / `ScopeIconPicker`） | 全站统一线框图标，以及 Bot 与项目自选专属图标（自动跟随 Dark/Warm 双主题前景色） | 业务模块内手写内联 `<svg>` 或引入违和的彩色图片图标 |
| **`Disclosure`** | `internal/Disclosure.tsx` (`radix-ui` Collapsible) | `variant`: `quiet \| card` | `open?`, `defaultOpen?`, `onOpenChange?`, `summary`, `trailing?`, `variant`, `disabled?`, `children` | 弹窗内高级选项折叠（如 `高级选项`）、轻量可展开详情行 | 需要模态阻断的确认流程（请用 `Modal`） |

> **主题控制 API（同从 `design-system/index.ts` 导出）**：`initTheme`、`getTheme`、`setTheme`、`toggleTheme`、`subscribeTheme`、`useHarborTheme`、`getTerminalTheme` 与类型 `HarborTheme`。

---

## 2. 强制工程规范（Strict Usage Rules）

1. **禁止手写底层控件与重复弹窗结构**
   - 严禁在 `feature-*` 或 `app-shell` 中手写 `.hb-modal-backdrop` / `.hb-modal`、裸 `<input>` / `<select>` / `<textarea>`（对话底栏专用无边框 Composer 除外）、重复的剪贴板计时器按钮或居中空态样式。
   - 任何新增弹窗、表单、提示横幅、分段切换、折叠区、空状态与复制按钮，**必须直接组合 `design-system/` 导出的原语**。
2. **零硬编码色彩（Zero Hardcoded Colors）**
   - 除 `frontend/design-system/internal/tokens.css`（及 `theme.ts` 的 `xterm.js` 16 色 ANSI 映射与 `index.html` 防闪烁内联脚本）外，所有 `.css` / `.tsx` 文件严禁出现十六进制色值（`#...`）、`rgb(...)`、`rgba(...)`、`hsl(...)`、`hsla(...)`。
   - SVG 图标统一使用 `stroke="currentColor"` 或 `fill="currentColor"`，自动继承 Dark / Warm 双主题前景色。
3. **单一依赖方向（Level 0 Purity）**
   - `frontend/design-system/` 不得引入 `@harbor/contracts`、`protocol-client/`、`state-*`、`feature-*` 或 `app-shell/`。
   - 如需展示业务数据（例如动态 `AgentCatalogEntry` 列表），应在 `app-shell` 或 `feature-*` 中组合 `Modal`、`Field`、`Badge`、`Banner`、`Disclosure`、`EmptyState` 等通用原语完成。

---

## 3. 交互与无障碍规范（Interaction & Accessibility）

1. **弹窗键盘与关闭礼仪（`Modal`）**
   - 必须提供 `role="dialog"`、`aria-modal="true"` 与自动关联的 `aria-labelledby`。
   - 按 `Esc` 键与点击遮罩层默认关闭弹窗；若绑定 `onSubmit`，弹窗本体渲染为 `<form>`，支持键盘 `Enter` 直接提交。
   - **安静回退按钮（Quiet Back-Out Actions）**：弹窗右上角关闭按钮与页脚 `Cancel` / 审批 `Deny` 使用低视觉权重的 `variant="ghost"`，将实心主色 `variant="primary"` 严格留给主确认动作（如 `Connect`、`Launch Agent`、`Allow`）。
   - **安全表面（Security Surface）**：涉及高风险权限或安全边界确认的弹窗启用 `surface="security"`，复用 Orca 风格安全表面与琥珀边框。
2. **表单语义与错误反馈（`Field` / `Input` / `Textarea` / `Select`）**
   - 同组控件采用匹配的尺寸与圆角，键盘焦点使用可辨认的 `:focus-visible` 样式。
   - 校验失败时传入 `invalid`（自动输出 `aria-invalid="true"` 与 `--danger-border`），并配合 `Field` 的 `error` 属性（内置 `role="alert"`）即时播报。
   - 路径、URL、Token、命令行等技术文本统一启用 `monospace` 属性。
3. **零抖动状态切换（Pre-Reserved Width）**
   - `CopyButton` 采用双层叠放 CSS Grid（`Copy` 与 `Copied` 共享同一网格单元格、切换 `visibility`），确保无论自定义文案长度如何，点击复制后**水平宽度零偏移（0px layout shift）**。
4. **键盘导航与实时区域（Keyboard & Live Regions）**
   - `SegmentedControl` 使用 `role="radiogroup"` + `role="radio"`，支持 `ArrowLeft` / `ArrowRight` / `Home` / `End` 键盘漫游并自动跳过 `disabled` 项。
   - `Banner` 对 `warning` / `danger` 自动赋予 `role="alert"`，对 `info` / `success` 赋予 `role="status"`。
   - `Disclosure` 维护 `aria-expanded` 与 `aria-controls`，前导箭头展开顺时针旋转 `90°`，内容面板配合 `grid-template-rows: 0fr ↔ 1fr` 与透明度平滑展开/收起。
   - `Modal`、`Popover`、`DropdownMenu`、抽屉与半屏底卡均须支持 `open ↔ closed` 双向进退场过渡（退场过渡结束后再卸载，避免无过渡瞬时消失）；侧向宽度伸缩容器须锁定内部定宽裁剪以防止动画期间文字逐帧重排折行。
   - 所有动效均使用 [`tokens.css`](../../frontend/design-system/internal/tokens.css) 中的 `--motion-*` 与 `--ease-ui` 变量，并在 `@media (prefers-reduced-motion: reduce)` 下自动关闭。
