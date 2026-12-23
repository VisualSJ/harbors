# 对话视觉与控件

本页定义消息区的层次、阅读和操作反馈。发送、排队、审批和异常流程见[对话与审批](features/agent-chat.md)，主题和状态色见[设计系统](design-system.md)。

## 消息区

助手 Markdown 直接在正文画布上排版。用户消息、代码块、工具详情、审批与输入区使用有区分度的表面。消息与输入区共用阅读轴，限宽参考 `--chat-content-max-width`。字号、色彩的实际取值见 [Token](../../frontend/design-system/internal/tokens.css)，布局见[对话样式](../../frontend/feature-agent-chat/internal/agent-chat.css)。

| 内容 | 视觉角色 | 操作反馈 |
| --- | --- | --- |
| 正文、输入 | `--chat-text-sm`、`--chat-fg`，标题靠字重区分 | 长消息分段。用户向上阅读时不强制跳到底部 |
| 用户消息 | `--chat-user-surface`、`--chat-user-border` | 长文本换行，附件独立展示 |
| 代码和命令 | `--chat-text-code` 与等宽字体，区分行内和块级表面 | 代码可横向滚动，复制反馈预留宽度 |
| 时间、计数与摘要 | `--chat-text-xs`、`--chat-text-2xs`、`--chat-text-3xs`、`--chat-fg-faint` | 次要信息不能盖过当前请求和错误 |
| 审批 | `--chat-approval-surface`、`--chat-approval-border` | 展示工具、参数与作用范围，允许与拒绝均可辨认 |
| 输入区（默认单行紧凑 ↔ 聚焦双行展开）与幽灵建议 | `--chat-composer-surface`、`--chat-fg-faint`、`--motion-normal` | 未聚焦且无草稿/引用/附件/打开弹层时收敛为 `~44px` 紧凑单行以释放阅读空间；点击或填入引用时以 `grid-template-rows: 0fr ↔ 1fr` 平滑展开第二行配置胶囊条（底栏配置行强制单行弹性截断防折成两排，打开 `Select` 下拉期间锁定双行不塌缩，清空并点外部失焦后平滑收拢）；顶部可叠放纯文本去 Markdown 标记的划词引用预览胶囊（可逐枚 `×` 移除）；空输入时内联幽灵续写建议以 `--chat-fg-faint` 单行截断呈现，采纳后转为正常 `--chat-fg` 草稿；发送、排队和中断按状态表达，避免按钮突然换位 |
| 划词浮条与旁路只读问答面板 | `--chat-canvas`、`--bg-panel`、`--bg-elevated`、`--backdrop-scrim`、`--motion-layout` 与引用块语义 Token | 划词稳定后快照锁定选区文本并平滑浮出 `[❝ 引用]` / `[旁路问]`（无 `💬+` 图标，`pointerdown` 防失焦清空选区确保一次点中生效）；旁路只读问答在桌面以右侧**实色定宽平滑并排分栏（与主对话共享 `--chat-canvas` 画布及底部输入栏基线）**、在手机以**带 `--backdrop-scrim` 淡入淡出遮罩的实色双向滑移半屏底卡（`--bg-elevated`）**呈现（严禁透明背景透字与硬拔 DOM 闪断），手机端点击 `[❝ 引用回主对话]` 自动收起半屏卡并展开聚焦主输入框 |
| `/` · `$` · `@` 补全弹层 | 复用 `design-system` 浮层表面与高亮行语义 Token | 紧贴输入栏上沿向内展开并限高局部滚动；每行展示主标识（`/命令` 含 `/btw`、`$技能`、`@路径`）与单行简述/类型徽标，支持键盘高亮漫游与触控点选，绝不遮挡正在输入的当前光标行 |

## 从摘要到证据

1. [轮次过程折叠块](../../frontend/feature-agent-chat/internal/TurnView.tsx)与[推理折叠行](../../frontend/feature-agent-chat/internal/ReasoningDisclosure.tsx)在运行中自动收拢前置步骤、仅实时展示最后一组活动，并在完结后将连续思考与工具合并收拢为单行 `用时 Xs · N 个步骤 ▸`（按需点击展开查看明细，不用活动时长推断执行成功）。
2. [工具活动](../../frontend/feature-agent-chat/internal/ToolActivityRun.tsx)先给动词、简短目标（未知工具名优先提取参数任务摘要兜底）、状态及可用耗时。多步操作提供汇总，展开后可辨认命令、输入和输出。长输出应在局部滚动。
3. 阅读较早内容时保留滚动锚点，回到底部入口不得清空输入。加载历史失败或记录不完整时明确提示。历史审批与当前可操作请求分开。
4. 结构化会话的空态建议与输入框内联幽灵建议（Ghost Text）分工明确：空态建议面向开场意图，内联幽灵建议面向当前上下文的下一步承接（按 `Tab / →` 或触控点按填入可编辑草稿，不直接抢发）。PTY 由[终端](features/terminal.md)承载，不能假定所有会话都能在两种模式间自由切换。

## 附件呈现

选择、粘贴和拖入共用同一组能力和大小限制，详见[附件契约](../../contracts/primitives/internal/chat-attachments.ts)。混合粘贴保留文字。上传项逐个显示准备、失败和重试，名称、移除与重试在窄屏仍应可达。需要文件读取权限时给出提示。

历史图片按需加载，放大后可用 Esc 或关闭按钮返回。文件内容不可用时保留名称，避免把失败附件静默隐去。验收参考[附件测试](../../tests/unit/frontend/feature-agent-chat/attachments.test.tsx)和[输入区测试](../../tests/unit/frontend/feature-agent-chat/composer-dock.test.tsx)。
