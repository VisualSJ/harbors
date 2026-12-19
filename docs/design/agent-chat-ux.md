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
| 输入区与幽灵建议 | `--chat-composer-surface`、`--chat-fg-faint` | 输入框按内容增高；顶部可叠放紧凑的划词引用预览胶囊（可逐枚 `×` 移除）；空闲空输入时内联幽灵续写建议以 `--chat-fg-faint` 单行截断呈现（附 `Tab` 键帽提示或移动端可点按胶囊），采纳后转为正常 `--chat-fg` 草稿；发送、排队和中断按状态表达，避免按钮突然换位 |
| 划词浮条与附属侧边抽屉 | 复用 `design-system` 浮层、抽屉表面与引用块语义 Token | 划词稳定后就近浮出紧凑 `[❝ 引用]` / `[💬 侧边问]` 胶囊；已发用户消息头部的引用段渲染为内嵌引用卡片（代码块保留语法高亮）；附属侧边对话在桌面以右侧轻量抽屉、在手机以底部抽屉呈现，不挤入左侧主会话列表 |
| `/` · `$` · `@` 补全弹层 | 复用 `design-system` 浮层表面与高亮行语义 Token | 紧贴输入栏上沿向内展开并限高局部滚动；每行展示主标识（`/命令` 含 `/btw`、`$技能`、`@路径`）与单行简述/类型徽标，支持键盘高亮漫游与触控点选，绝不遮挡正在输入的当前光标行 |

## 从摘要到证据

1. [推理折叠行](../../frontend/feature-agent-chat/internal/ReasoningDisclosure.tsx)显示当前活动或用时摘要。展开展示可用内容，不用活动时长推断执行成功。
2. [工具活动](../../frontend/feature-agent-chat/internal/ToolActivityRun.tsx)先给动词、简短目标、状态及可用耗时。多步操作提供汇总，展开后可辨认命令、输入和输出。长输出应在局部滚动。
3. 阅读较早内容时保留滚动锚点，回到底部入口不得清空输入。加载历史失败或记录不完整时明确提示。历史审批与当前可操作请求分开。
4. 结构化会话的空态建议与输入框内联幽灵建议（Ghost Text）分工明确：空态建议面向开场意图，内联幽灵建议面向当前上下文的下一步承接（按 `Tab / →` 或触控点按填入可编辑草稿，不直接抢发）。PTY 由[终端](features/terminal.md)承载，不能假定所有会话都能在两种模式间自由切换。

## 附件呈现

选择、粘贴和拖入共用同一组能力和大小限制，详见[附件契约](../../contracts/primitives/internal/chat-attachments.ts)。混合粘贴保留文字。上传项逐个显示准备、失败和重试，名称、移除与重试在窄屏仍应可达。需要文件读取权限时给出提示。

历史图片按需加载，放大后可用 Esc 或关闭按钮返回。文件内容不可用时保留名称，避免把失败附件静默隐去。验收参考[附件测试](../../tests/unit/frontend/feature-agent-chat/attachments.test.tsx)和[输入区测试](../../tests/unit/frontend/feature-agent-chat/composer-dock.test.tsx)。
