# Harbors UI 组件库规范 (Component Library)

本文是 **Harbors（港口）** Level 0 可复用 UI 组件库 [`frontend/design-system/`](../../frontend/design-system/) 的选型与使用规范，配合 [design-system.md](./design-system.md)（Token 与双主题规范）及 [agent-chat-ux.md](./agent-chat-ux.md)（对话流专项交互规范）共同生效。

> **注册、类型和主题**
> - 仅 `frontend/design-system/` 可导入 `@itharbors/ui-core`、`@itharbors/ui-primitives` 及其公开行为和 `lucide-react`。依赖与锁定的[验证快照](../../frontend/vendor/README.md)归前端。
> - 业务直接写 `v-*`，从 `design-system/index.js` 引用组合与行为。禁止逐元素 React 代理、重复注册、事件转发和依赖私有实现。门禁见 `.dependency-cruiser.cjs`。
> - **严禁**穿透导入 `design-system/internal/*`（由 `.dependency-cruiser.cjs` 规则 `no-deep-internal-import` 强制拦截）。
> - `frontend/design-system/` 属于前端 **Level 0 纯展示层**，零 `@harbor/contracts`、零 `protocol-client`、零 `state-*` 业务依赖。

---

## 1. 组件选型

[公开入口](../../frontend/design-system/index.ts)管理控件契约。[工作台侧栏](../../frontend/app-shell/internal/WorkspaceSidebar.tsx)保存像素宽度，[工作面](../../frontend/workbench/internal/LayoutSurface.tsx)管理主视图，任务列表和详情的响应式排版归任务模块。

所有原语均原生支持 **Graphite（`dark`）** 与 **Pearl（`warm`）** 双主题，样式完全消费 [`tokens.css`](../../frontend/design-system/internal/tokens.css) 语义变量，并由 [`primitives.css`](../../frontend/design-system/internal/primitives.css) 统一承载。

| 组件 | 来源文件 | 变体 / 尺寸 | 核心 Props 摘要 | 适用场景（When to Use） | 禁止场景（When NOT to Use） |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **`v-button`** | `internal/elements.ts` | `hb-btn` 语义类和 `sm`、`md` | `disabled`、`type`、`onClick` | 普通操作、工具栏、明确的表单提交 | 不用于需要独立 Tab 顺序的漫游组 |
| **`Badge`** | `internal/Badge.tsx` | `variant`: `neutral \| accent \| info \| success \| warning \| danger` | `variant`, `children` | 状态标记（`Installed` / `Not installed` / `plugin`）、待授权计数角标、`main` 分支标签 | 可点击动作按钮（请用 `v-button`）、长段提示文案（请用 `Banner`） |
| **`StatusDot`** | `internal/StatusDot.tsx` | `tone`: `idle \| running \| warning \| waiting \| error \| muted` | `tone`, `pulse?`, `title?` | 会话生命周期指示、主机与 Daemon 在线/离线状态点 | 脱离文字说明的孤立色点（必须搭配 `title` 或相邻状态文本） |
| **`v-panel` 与 `PanelHeader`** | `internal/PanelHeader.tsx` | `padding="none"` | 标题、次标题、操作、内容 | 会话壳、侧栏、终端和开发工具，激活面板才向工作台顶栏投送操作 | 避免重复标题 |
| **`v-divider` 和 `bindSplit`** | 设计系统公开入口 | 垂直手柄 | 236–380 px，初始 282 px | 拖动、方向键、Home、End、双击复位 | 窄屏改用抽屉 |
| **`StatusIcon` / `HostLabel`** | `internal/StatusDot.tsx`、`internal/Badge.tsx` | 状态与来源 | 色调、图标、来源名称 | 给同名对象补足状态与主机上下文 | 用色点推断权限 |
| **`HistoryPager` / `PastApprovals`** | `internal/HistoryPager.tsx` | 历史阅读 | 分页状态、历史条目 | 加载更早内容、回看已记录的决定 | 处理实时审批 |
| **`PluginBoundary`** | `internal/PluginBoundary.tsx` | 错误隔离 | `fallback`, `children` | 页面和插件内容渲染失败时局部降级 | 替代业务请求校验 |
| **`v-checkbox` 和 `v-switch`** | `internal/elements.ts` | 勾选、即时开关 | `checked`、`onchange`。复选框与说明文字用同级 `label htmlFor` 和唯一 `id` 关联，避免 Firefox 触控时嵌套标签重复激活 | 归档多选、确认选项、声明式布尔偏好 | 审批、完成、归档等命令使用按钮 |
| **`ThemeToggle`** | `internal/ThemeToggle.tsx` | `dark \| warm` | `value?`, `onChange?`, `className?` | 外观设置与配对页主题切换，终端按偏好跟随 | 通用业务选项切换（请用 `SegmentedControl`） |
| **`Modal`** | `internal/Modal.tsx` | `size`: `sm \| md \| lg \| xl`<br>`surface`: `default \| security` | `open`, `onClose`, `title`, `subtitle?`, `headerLeading?`, `headerActions?`, `maximized?`, `footer?`, `size`, `surface`, `closeOnBackdrop`, `closeOnEscape`, `onSubmit?` | 连接配置、创建 Worktree、启动 Agent、统一文件预览灯箱（`size="xl"`，支持 `maximized` 近全屏切换）、安全确认弹窗（`surface="security"`）；自动 Portal、焦点锁定、Esc 关闭 | 非阻塞式行内提示（请用 `Banner`）、简单折叠配置（请用 `Disclosure`） |
| **`Field`** | `internal/FormControls.tsx` | — | `label`, `htmlFor?`, `hint?`, `error?`, `required?`, `children` | 表单字段统一包装：标签、必填星标、辅助说明与错误反馈 | 非表单展示条目或无标签的纯图标按钮 |
| **`v-input` 与 `v-number`** | `internal/elements.ts` | 文本、搜索、受限数字 | `value`、`oninput`、`onchange` | 单行草稿、实时过滤、重复任务间隔 | 安全期限保留文本原串，禁止自动夹取到合法范围 |
| **`textarea`** | 原生，按需绑定 `resizeTextarea` | `hb-textarea` 或编辑器布局 | 选区、输入法、粘贴、草稿 | 聊天、队列、任务、Bot 长文本 | 单行文本用 `v-input` |
| **`v-select`** | `internal/elements.ts` | `hb-select--default`、`hb-select--pill` | `options`、`value`、`onchange`、`onopen-changed` | 固定单选、模型和权限，空串仅用于未选择 | 禁止裸 `select`，多选关系保留独立行 |
| **`Banner`** | `internal/Banner.tsx` | `variant`: `info \| warning \| danger \| success`<br>`layout`: `card \| strip` | `variant`, `layout`, `title?`, `action?`, `children` | 顶栏全宽断连/模式告警（`layout="strip"`）、弹窗或面板内安装引导/错误卡片（`layout="card"`） | 简短状态标签（请用 `Badge`）、整页空状态（请用 `EmptyState`） |
| **`SegmentedControl`** | `internal/SegmentedControl.tsx` | `size`: `sm \| md`<br>`fullWidth?: boolean` | `options` (`{ value, label, badge?, disabled?, title? }[]`), `value`, `onChange`, `ariaLabel`, `size`, `fullWidth` | 2–4 个固定枚举的视图模式或轻量筛选切换（如任务中心的列表/看板/层级切换，或 `全部 / 重要 / 关联会话` 筛选） | 动态增长列表（如多主机选择请用 `v-select` 下拉框，第一栏不设主机分段筛选条）或带长描述的卡片选择 |
| **`EmptyState`** | `internal/EmptyState.tsx` | `compact?: boolean` | `icon?`, `title`, `description?`, `actions?`, `compact?` | 项目无会话引导、空白新对话启动建议、搜索无结果、侧栏紧凑空态（`compact`） | 运行时错误告警（请用 `Banner variant="danger"`） |
| **`CopyButton`** | `internal/CopyButton.tsx` | `size`: `sm \| md`<br>`variant`: `ButtonVariant` | `text`, `label?` (`Copy`), `copiedLabel?` (`Copied`), `size`, `variant`, `resetMs?`, `ariaLabel?`, `onCopied?` | 代码块复制、助手回复复制、命令/Token 复制 | 不涉及剪贴板的普通提交动作（请用 `v-button`） |
| **`Tooltip`** | `internal/Tooltip.tsx` | `side`: `top \| right \| bottom \| left` | `content`, `side?`, `align?`, `disabled?`, `children` | 按钮/状态图标的即时主题化悬停说明 | 长段表单校验错误（请用 `Field error` 或 `Banner`） |
| **`DropdownMenu`** | `internal/Overlays.tsx` | `side`: `top \| bottom` | `trigger`, `items` (`{ id, label, description?, icon?, danger?, onSelect }[]`), `align?`, `side?` | 更多操作菜单、右键上下文菜单 | 需要回显选中值的表单/配置选择器（请用 `v-select`） |
| **`ActionSurface`** | `internal/Overlays.tsx` | `side`: `top \| right \| bottom \| left` | `trigger`, `open?`, `onOpenChange?`, `align?`, `side?`, `children` | 轻量自定义浮层面板（设置浮窗、Slash 命令面板等） | 阻塞式确认流程（请用 `Modal`） |
| **`Icons` & 范围图标集** | `internal/Icons.tsx` (`lucide-react`) | 统一 `strokeWidth` 线宽 | `CpuIcon`, `ZapIcon`, `ShieldIcon` 及精选 Bot / 项目专属线框图标注册表（`SCOPE_ICONS` / `ScopeIconPicker`） | 全站统一线框图标，以及 Bot 与项目自选专属图标（自动跟随 Dark/Warm 双主题前景色） | 业务模块内手写内联 `<svg>` 或引入违和的彩色图片图标 |
| **`ListItem`** | `internal/ListItem.tsx` | 可选主操作 | `icon`、`title`、`status`、`summary`、`actions`、`onOpen` | 关联会话与前置依赖等信息行，标题和摘要单行省略，尾部操作独立聚焦 | 树形导航使用 `SessionTreeRow` |
| **`SidebarFooterItem`** | `internal/NavigationTree.tsx` | 左栏底部目录入口 | `label`、`icon`、`active`、`onSelect` | 全部任务和全部会话共用，作为滚动列表的同级元素 | 普通树行用 `NavigationItem` |
| **`NavigationTree` / `NavigationGroup` / `NavigationItem`** | `internal/NavigationTree.tsx` | 左栏分组导航 | `label`、`open`、`onOpenChange`、`active`、`onSelect` | Agents 和设置共用 `TreeDisclosure` 展开分组，`v-button` 行标记当前页 | 表单选项用 `v-select` |
| **`TreeDisclosure`** | `internal/Disclosure.tsx` | 受控展开 | `open`、`onOpenChange`、`summary`、`header` | 资源树和任务分组共用箭头、动画和无障碍关联，资源标题保留独立导航 | 表单单选用 `v-select` |
| **`SessionTreeRow`** | `internal/SessionTreeRow.tsx` | 会话入口 | `kind`、`tone`、`pulse`、`statusTitle` | 任务、Bot 和项目树共享会话类型和实时状态，操作菜单与入口并列 | 任务完成操作用任务模块的 `TaskCompletionButton` |
| **`Disclosure`** | `internal/Disclosure.tsx` | `variant`: `quiet \| card` | `open?`, `defaultOpen?`, `onOpenChange?`, `summary`, `trailing?`, `variant`, `disabled?`, `children` | 弹窗内高级选项折叠（如 `高级选项`）、轻量可展开详情行 | 需要模态阻断的确认流程（请用 `Modal`） |

> **主题控制 API（同从 `design-system/index.ts` 导出）**：`initTheme`、`getTheme`、`setTheme`、`toggleTheme`、`subscribeTheme`、`useHarborTheme`、`getTerminalTheme` 与类型 `HarborTheme`。

---

## 2. 强制工程规范（Strict Usage Rules）

1. **禁止手写底层控件与重复弹窗结构**
   - 统一组合弹窗、提示、空态与复制反馈。禁止业务手写模态遮罩、普通原生文本输入和原生下拉。原生单行输入仅保留文件、日期和时间选择器。
   - 漫游单选组、菜单命令需要原生按钮。抽屉遮罩、跳到最新与补全接受使用 `v-button` 并显式控制 Tab 顺序。终端键流和编辑器选区保留专用实现。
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
   - **安静回退按钮（Quiet Back-Out Actions）**：弹窗右上角关闭按钮与页脚 `Cancel` / 审批 `Deny` 使用低视觉权重的 `hb-btn--ghost`，将实心主色 `hb-btn--primary` 严格留给主确认动作（如 `Connect`、`Launch Agent`、`Allow`）。
   - **安全表面（Security Surface）**：涉及高风险权限或安全边界确认的弹窗启用 `surface="security"`，复用 Orca 风格安全表面与琥珀边框。
2. **表单语义与错误反馈（`Field` / `v-input` / `textarea` / `v-select`）**
   - 同组控件采用匹配的尺寸与圆角，键盘焦点使用可辨认的 `:focus-visible` 样式。
   - `v-input` 和 `v-number` 只在字段或外层容器显示一层焦点提示。无边框的行内编辑使用光标与占位文字变化提示焦点，强制颜色模式保留系统轮廓。
   - 使用 `Field` 绑定标签、说明与 `role="alert"` 错误，校验失败显式设置 `invalid` 和 `aria-invalid`。表单用 `connectForm`，只从 `onSubmit` 执行保存，消费回车的编辑器必须阻止默认提交。
   - 技术文本使用 `hb-input--mono` 或 `hb-textarea--mono`。自定义事件只绑定一套小写监听，实时草稿读 `oninput`，确认动作读 `onchange` 的 `detail`。焦点内程序回填、重挂和目标切换不得产生写入。
3. **零抖动状态切换（Pre-Reserved Width）**
   - `CopyButton` 采用双层叠放 CSS Grid（`Copy` 与 `Copied` 共享同一网格单元格、切换 `visibility`），确保无论自定义文案长度如何，点击复制后**水平宽度零偏移（0px layout shift）**。
4. **键盘导航与实时区域（Keyboard & Live Regions）**
   - `SegmentedControl` 使用 `role="radiogroup"` + `role="radio"`，支持 `ArrowLeft` / `ArrowRight` / `Home` / `End` 键盘漫游并自动跳过 `disabled` 项。
   - `Banner` 对 `warning` / `danger` 自动赋予 `role="alert"`，对 `info` / `success` 赋予 `role="status"`。
   - `Disclosure` 维护 `aria-expanded` 与 `aria-controls`，前导箭头展开顺时针旋转 `90°`，内容面板配合 `grid-template-rows: 0fr ↔ 1fr` 与透明度平滑展开/收起。
   - `Modal`、`ActionSurface`、`DropdownMenu`、抽屉与半屏底卡均须支持 `open ↔ closed` 双向进退场过渡（退场过渡结束后再卸载，避免无过渡瞬时消失）；侧向宽度伸缩容器须锁定内部定宽裁剪以防止动画期间文字逐帧重排折行。
   - 所有动效均使用 [`tokens.css`](../../frontend/design-system/internal/tokens.css) 中的 `--motion-*` 与 `--ease-ui` 变量，并在 `@media (prefers-reduced-motion: reduce)` 下自动关闭。

## 4. 工作台组合与验收

- 选择框的可见边界、点击区域与列表锚点对齐。把内边距放在公开的 `trigger` 部件，保持外框四边可触。按钮的图标和文字统一由宿主接收点击，避免触屏点到插槽文字时漏掉命令。
- `ActionSurface` 负责锚点、菜单或自定义内容、受控开合和测量。弹层使用 `v-popup` 和 `bindPopup`。菜单命令只绑定一次 React 点击，使用 `deferDismiss` 让委托先执行。逻辑关闭立即停用，保留内容到 `onAfterClose`。对话框通过 `bindDialog` 控制原生 `dialog`，先询问业务是否允许关闭。最内层先消费 Esc。窄屏历史、未保存确认、权限和目标一致性仍由页面决定。
- 资源与任务行保留插件插槽、滚动位置、跨主机标识和独立命令。展开、进入会话、任务完成和行内菜单各自只触发一次。当前没有单一选择模型的纯树或节点图工作面。
- 关闭许可由持有对象的页面决定。拒关时维持交互、焦点与草稿。接受后立即结束命令、焦点及历史栈处理，退场完成只负责清理显示层，重开时取消旧退场。常驻抽屉通过状态切换并立即 inert。条件卸载、跨目标切换或权限变化时，业务内容与表单立即释放，原生对话框只保留不可聚焦、不可点击、无内容的表面和遮罩完成退场。禁止复制输入、授权内容或业务回调。减少动态效果时立即移除。
- 验证时覆盖 React 严格模式、程序回填、组字回车、禁用、弹层还焦、深浅主题和窄屏返回。真实浏览器单独核对表单关联、Shadow DOM 焦点、触控和离线资源加载。
