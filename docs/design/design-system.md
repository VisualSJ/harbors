# 设计系统

[产品设计](README.md#通用设计规范) / 通用设计规范

先让用户辨认当前主机与对象，再保证长内容可读、下一步操作可见。布局见[工作台](workbench.md)，控件见[组件库](component-library.md)，消息排版见[对话视觉](agent-chat-ux.md)。

## 主题与实现边界

界面支持 Graphite 暗色（`dark`，默认）和 Pearl 浅色（`warm`）。`warm` 是保留的主题标识（在 `tokens.css`、`<meta name="color-scheme">` 与根样式上统一声明 `color-scheme: light only`，防止移动端浏览器在系统深色模式下通过 Auto Dark 强行反色压黑）。设置中心切换主题，浏览器保存 `harbor.theme`。[启动页](../../frontend/index.html)与首屏内联脚本 [theme-init.js](../../frontend/public/theme-init.js) 在首次绘制前同步写入 `data-theme`、`color-scheme` 与首屏 `<meta name="theme-color">` 兜底色（`#19191c` / `#eceef2`），[主题模块](../../frontend/design-system/internal/theme.ts)负责运行时读取 `--bg-app` 校准顶栏状态色并通知订阅者。

业务模块使用[设计系统公开入口](../../frontend/design-system/index.ts)与语义变量。禁止在业务样式、组件或图标中硬编码色值。精确色值、字号和时长以 [tokens.css](../../frontend/design-system/internal/tokens.css) 为准。材质和降级见 [materials.css](../../frontend/design-system/internal/materials.css)，通用控件样式见 [primitives.css](../../frontend/design-system/internal/primitives.css)。

[控件注册](../../frontend/design-system/internal/elements.ts)在首次 React 渲染前加载，JSX 类型只参与编译。主题模块把 `dark` 和 `warm` 分别映射至 `data-ui-theme` 的 `dark` 和 `light`，保留原有偏好键和终端色板。`tokens.css` 将语义变量映射到 `--ui-*`，`primitives.css` 通过公开的 `::part` 调整内层控件。两种本地包共用前端构建产物，启动时不联网加载控件、字体或主题。

## 按视觉职责选 Token

| 场景 | 首选变量 | 判断依据 |
| --- | --- | --- |
| 外层、导航、正文 | `--bg-app`、`--bg-sidebar`、`--bg-panel`、`--bg-subtle` | 两条导航和正文靠相邻表面与细分隔线区分，避免每行再套卡片 |
| 输入、浮层与抽屉 | `--bg-input`、`--bg-panel`、`--bg-elevated`、`--overlay-fill`、`--backdrop-scrim` | 输入位置稳定。选择列表、菜单、弹出面板、覆盖式抽屉、移动半屏底卡与模态浮层**必须使用不透明实色表面（`--bg-panel` / `--bg-elevated`）**，按需配 `--backdrop-scrim` 暗化遮罩。无论是否支持背景模糊，底层文字与轮廓均不得透出。 |
| 悬停、选中、焦点 | `--bg-hover`、`--bg-active`、`--border-focus` | 移走鼠标后仍能识别当前对象，键盘焦点单独可见 |
| 分隔与边界 | `--border-subtle`、`--border-default`、`--border-strong` | 列间、输入边界、强分隔依次增强 |
| 正文与辅助文字 | `--text-primary`、`--text-secondary`、`--text-muted` | 标题和关键动作优先可读。路径、时间可弱化，错误原因不能只靠弱色 |
| 主动作与强调 | `--accent`、`--text-on-accent`、`--accent-fg`、`--accent-soft` | 实心按钮、强调文字、轻选中面分开处理 |
| 结果与提示 | `--success-*`、`--warning-*`、`--danger-*`、`--info-*` | 组合使用对应背景、前景与边框，辅以文字和可执行动作 |
| 代码补丁片段 | `--diff-add-*`、`--diff-del-*`、`--diff-hunk-*` | 工具卡片代码编辑补丁的行底、行号槽与文本语义，同时保留 `+` / `-` 增删符号 |
| 多主机身份胶囊 | `--host-0-*` 至 `--host-5-*` | 多机模式下 `<HostLabel />` 按持久 `nodeId` 确定性防撞分配 6 档低饱和色相（避开正红与警报黄），离线节点自动回退安静灰态 |
| 对话 | `--chat-*` | 用户输入、代码、工具摘要和审批各有层级，不在页面另设调色板 |

### 状态与数量（4 色 × 闪/静正交规范）

全局所有状态小圆点严格遵循 **「4 色（绿 / 黄 / 红 / 灰）× 闪/静」** 正交语义规范（不混入天蓝或紫罗兰色点）：**颜色仅表达状态性质**（绿 = 正常健康，黄 = 需人工关注或挂起等待，红 = 错误异常，灰 = 休眠/退出/离线），**闪烁（`pulse`）仅表达动态进行中或挂起急等响应**。[会话状态映射](../../frontend/agent-ui/internal/status.ts)把运行状态统一转换为圆点色调、脉动与文字：

| 会话展示状态 | 色调与动静 | 视觉表现与辅助说明 |
| --- | --- | --- |
| 运行中（`running`） | `running` + `pulse`（**绿 · 闪**） | 提示推理、命令或后台子 Worker 正在健康运转（小机器人运行态同步使用健康绿系） |
| 在线空闲（`idle`） | `idle`（**绿 · 静**） | 列表与浮层低调标示活跃就绪；**主对话与旁路顶栏会话标题前不展示常态绿点或灰点** |
| 后台休眠（`dormant`） | `muted`（**灰 · 静**） | 后台无感休眠但发消息即自动唤醒续聊；文案仍显“空闲”，圆点降为安静灰点以消除侧栏满屏常亮绿点噪音 |
| 待处理（`waiting_approval` / `waiting_input`） | `warning` + `pulse`（**黄 · 闪**） | 挂起等待工具授权或人工回复，配待处理计数或审批入口 |
| 错误（`error`） | `error`（**红 · 静**） | 附错误原因与重试或恢复入口 |
| 已结束（`exited`） | `muted`（**灰 · 静**） | 用于已退出纯终端或不可恢复只读历史会话 |

资源浏览器的项目行与左侧功能轨仅在需要关注（黄·闪）、正在运行（绿·闪）或存在未归档错误（红·静）时显示角标，空闲/休眠不加角标；`<StatusIcon>` 在 `running` / `warning`（含 `waiting`）/ `error` 三态下将内部图标同步着色为 `--success-fg` / `--warning-fg` / `--danger-fg`（实心主按钮 `.hb-btn--primary` 内保护 `color: inherit`），而在 `idle` / `muted` 或无状态时保持中性继承色不泛绿，并通过宿主容器声明匹配的 `--status-icon-surface` 让圆点外圈 `1.5px` 描边贴合背景。网络连接与多机节点圆点遵循同一正交规则：已连接在线 `idle`（绿·静）、首次连接/鉴权中 `running` + `pulse`（绿·闪）、断线重连或对端握手/待核验 SAS `warning` + `pulse`（黄·闪）、目标主机离线 `warning`（黄·静）、鉴权失败/吊销/异常 `error`（红·静）、未连接或远端对等主机离线 `muted`（灰·静）。普通总数使用弱化数字，需用户授权的请求使用可辨识提示；只有收到确认结果后才使用成功语义。

## 排版、间距与动效

- 界面使用 `--font-sans`，命令、路径、代码与终端使用 `--font-mono`。标题、正文、控件、辅助信息依次使用 `--font-size-title`、`--font-size-body`、`--font-size-control`、`--font-size-meta`。动态数字用等宽数字，避免计数变化推挤操作。
- 以 4px 为基础间距。相关操作靠近，分组留白大于组内留白。小标记、控件、内容块和对话框按层级选 `--radius-xs` 到 `--radius-lg`，胶囊形使用 `--radius-pill`。
- 悬停、浮层、布局切换分别用 `--motion-fast`、`--motion-normal`、`--motion-layout`，配合 `--ease-ui`。具体时长统一读取 [tokens.css](../../frontend/design-system/internal/tokens.css)。脉动只提示持续活动或审批。减少动效时保留静态结果，强制颜色下保留系统焦点提示。
- 正文使用实色，玻璃材质限于需要层次区分的区域。高对比度或减少透明度时检查降级。对比度需要基于实际前景、背景与叠加层测量，不能用旧版色值推断通过。

### 资源浏览器树形行几何规范（等高框 · 全宽齐平高亮 · 12px 紧凑缩进）

任务中心、Bots 与项目的资源浏览器共用同一套树形行几何契约，消除跨模块行高不一、双重冗余缩进及竖线切穿选中圆角框的视觉割裂：

| 几何维度 | 规范取值与硬约束 |
| --- | --- |
| **统一行框高与圆角** | 资源浏览器内所有可点击/可悬停行（顶层分区折叠头、根任务行、子任务行、会话/终端行、子分组折叠头、底部固定入口）桌面端框高固定 **`32px`**，粗指针触控/窄屏（`≤ 960px`）统一放宽为 **`38px`**；Bot 和项目树根节点分两行显示名称与标记，框高为桌面端 52px、窄屏或粗指针 60px，展开箭头、头像和菜单垂直居中；圆角统一 **`--radius-sm`（`6px`）**，同组行距 **`2px`**，相邻顶层分区间距 **`8px`**，列表容器左右内边距固定 **`8px`**。分区折叠头常态保持无边框透明底（悬停轻亮 `--bg-hover`），严禁单独套厚重卡片底框 |
| **前导槽位与间距** | 折叠箭头 `⌄/›`、任务 `16px` 圆角勾选框、状态/类型图标统一居中置于 **`16px × 16px` 前导槽**；前导槽与标题间距固定 **`8px`**，框内右内边距固定 **`8px`**（标题单行省略，尾部计数、分支徽标与行菜单 `flex-shrink: 0`） |
| **全宽齐平高亮框（禁穿框竖线）** | 所有层级的行在悬停（`--bg-hover`）与选中（`--bg-active`）时，**背景高亮框的左右外边缘 100% 上下齐平**（占满容器 `8px` 内边距之间的全宽），**不绘制任何树形竖向引导线**（严禁使用 `border-left` 或伪元素竖线切进选中圆角框内部） |
| **分区零缩进与 `12px` 阶梯封顶** | 层级缩进仅通过高亮框内部的左内边距表达：`padding-left = 8px + min(depth, 3) × 12px`（单级步长固定 **`12px`**，视觉缩进至多递增到 `depth = 3` 即 `44px` 封顶防窄栏挤没标题）。顶层分区折叠头不消耗缩进层级，与根任务 / 一级资源行共享 **`depth = 0`（`8px`）** 左基准线；各模块具体层级映射见[工作台导航](workbench.md#从功能进入对象) |

### 面板与元素进退场过渡契约（拒绝生硬闪现与硬拔 DOM）

所有核心面板与动态交互元素必须具备**短促跟手（`120ms–220ms`）、有进有退、零文字重排抖动**的平滑过渡（不做超过 `300ms` 的慢动作或花哨弹跳）：

1. **抽屉、移动半屏卡与模态浮层（双向进退场 · 严禁瞬时硬拔 DOM）**：
   - 窄屏双列导航抽屉（沿 X 轴 `translateX` 滑入/滑出）、手机旁路只读问答半屏底卡（沿 Y 轴 `translateY` 滑起/滑落）、模态框与菜单弹层（`opacity` + 微缩放 `0.97 ↔ 1`）以及背景暗化遮罩（`--backdrop-scrim` 透明度淡入/淡出）**必须同时实现进场与退场过渡**；关闭时须等待退场过渡收束后再卸载 DOM（或基于 `data-state="open|closed"` 控制可见性与交互穿透），严禁使用无退场过渡的 `if (!open) return null` 导致点击关闭瞬间生硬闪断。
2. **桌面专注模式与右侧并排旁路面板（平滑列宽 + 锁内宽防抖字）**：
   - 进出专注模式（同时隐藏功能轨与资源浏览器）、以及桌面右侧并排旁路面板滑出/收起时，使用 `--motion-layout` 平滑过渡容器列宽或网格轨道；**过渡期间内部内容包裹层必须锁定自身目标定宽并配合 `overflow: hidden` 裁剪**，严禁在宽度动画的每一帧触发内部列表标题或对话正文反复重新折行抖动。
3. **对话底部输入栏「单行 ↔ 双行」伸缩与胶囊进退场**：
   - 主对话工具栏常驻，聚焦与失焦时仅过渡边框和阴影，保持按钮位置与顺序稳定。
   - 划词浮条浮现、输入框顶部的引用胶囊与附件胶囊插入/移除使用 `--motion-fast` 轻量淡入淡出与微位移。
4. **折叠列表与展开区块（`Disclosure` / 历史折叠组 / 小机器人浮层历史展开）**：
   - 资源浏览器内的 `更早 (N)`、项目 `已完成委派 (N)`、`已归档`、任务中心分区与已完成子任务折叠条、小机器人浮层内的更早历史委派展开，以及对话内推理/工具详情折叠块和底部「撤销」轻提示，展开与收起均须配合网格高度（`0fr ↔ 1fr`）与透明度柔和过渡。
5. **性能与无障碍红线**：仅针对 `transform`、`opacity`、`grid-template-rows` 与受控定宽裁剪列做过渡；在 `@media (prefers-reduced-motion: reduce)` 下统一自动关闭过渡直达终态。

## 终端与双主题验收

xterm 使用 [getTerminalTheme](../../frontend/design-system/internal/theme.ts) 提供的独立调色板，包含前背景、光标、选区和 16 个 ANSI 色位。终端画布不要求与应用背景数值相同。[终端偏好](../../frontend/feature-terminal/internal/terminal-preferences.ts)可跟随界面或独立固定配色，字号可选 10–24px，默认 13px。

切换界面主题后核对两种终端模式、原缓冲和滚动位置。浅色下重点查看黄色、青色、白色及其高亮版本，检查选区中仍可读。再检查工具补丁增删行、代码块、关闭按钮、焦点和禁用项。相关测试见[主题映射](../../tests/unit/frontend/design-system/theme.test.ts)与[终端偏好](../../tests/module/frontend/feature-terminal/terminal-preferences.test.tsx)。

[通用交互验收](checklist.md#可访问性与交付核验) · [功能地图](information-architecture.md)
