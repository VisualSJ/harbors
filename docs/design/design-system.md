# 设计系统

视觉规范服务于三件事：辨认当前对象、读清长内容、找到下一步动作。布局与导航见[工作台](workbench.md)，控件选择见[组件库](component-library.md)，对话排版见[对话视觉](agent-chat-ux.md)。

## 主题与实现边界

界面支持 Graphite 暗色（`dark`，默认）和 Pearl 浅色（`warm`）。`warm` 是保留的主题标识。设置中心切换主题，浏览器保存 `harbor.theme`。[启动页](../../frontend/index.html)在首次绘制前读取偏好，[主题模块](../../frontend/design-system/internal/theme.ts)负责应用与通知订阅者。

业务模块使用[设计系统公开入口](../../frontend/design-system/index.ts)与语义变量。禁止在业务样式、组件或图标中硬编码色值。精确色值、字号和时长以 [tokens.css](../../frontend/design-system/internal/tokens.css) 为准。材质和降级见 [materials.css](../../frontend/design-system/internal/materials.css)，通用控件样式见 [primitives.css](../../frontend/design-system/internal/primitives.css)。

## 按视觉职责选 Token

| 场景 | 首选变量 | 判断依据 |
| --- | --- | --- |
| 外层、导航、正文 | `--bg-app`、`--bg-sidebar`、`--bg-panel`、`--bg-subtle` | 两条导航和正文靠相邻表面与细分隔线区分，避免每行再套卡片 |
| 输入、浮层 | `--bg-input`、`--bg-elevated`、`--backdrop-scrim` | 输入位置稳定，浮层可与底下的可读内容区分 |
| 悬停、选中、焦点 | `--bg-hover`、`--bg-active`、`--border-focus` | 移走鼠标后仍能识别当前对象，键盘焦点单独可见 |
| 分隔与边界 | `--border-subtle`、`--border-default`、`--border-strong` | 列间、输入边界、强分隔依次增强 |
| 正文与辅助文字 | `--text-primary`、`--text-secondary`、`--text-muted` | 标题和关键动作优先可读。路径、时间可弱化，错误原因不能只靠弱色 |
| 主动作与强调 | `--accent`、`--text-on-accent`、`--accent-fg`、`--accent-soft` | 实心按钮、强调文字、轻选中面分开处理 |
| 结果与提示 | `--success-*`、`--warning-*`、`--danger-*`、`--info-*` | 组合使用对应背景、前景与边框，辅以文字和可执行动作 |
| 代码补丁片段 | `--diff-add-*`、`--diff-del-*`、`--diff-hunk-*` | 工具卡片代码编辑补丁的行底、行号槽与文本语义，同时保留 `+` / `-` 增删符号 |
| 对话 | `--chat-*` | 用户输入、代码、工具摘要和审批各有层级，不在页面另设调色板 |

### 状态与数量

[会话状态映射](../../frontend/agent-ui/internal/status.ts)把运行状态转换为图标色调和文字。以下是现行映射。色调数量不代表业务状态数量。

| 会话展示状态 | 色调 | 视觉辅助 |
| --- | --- | --- |
| 空闲（含后台无感休眠可续聊） | `idle` | 表示随时可继续发送消息；界面不暴露内部进程休眠态 |
| 运行中 | `running` | 可脉动，保留推理或工具执行状态说明 |
| 待处理（等待工具授权） | `warning` | 可脉动，配待处理计数或原生工具审批入口 |
| 错误 | `error` | 附错误原因与重试或恢复入口 |
| 已结束（只读） | `muted` | 用于已退出纯终端或不可恢复会话，历史仍可读但不表现为可直接输入 |

设备在线、远端主机离线（安静 `muted` 灰点）和终端写入权各自使用对应事实。普通总数使用弱化数字，需用户授权的请求使用可辨识提示。只有收到确认结果后才使用成功语义。

## 排版、间距与动效

- 界面使用 `--font-sans`，命令、路径、代码与终端使用 `--font-mono`。标题、正文、控件、辅助信息依次使用 `--font-size-title`、`--font-size-body`、`--font-size-control`、`--font-size-meta`。动态数字用等宽数字，避免计数变化推挤操作。
- 以 4px 为基础间距。相关操作靠近，分组留白大于组内留白。小标记、控件、内容块和对话框按层级选 `--radius-xs` 到 `--radius-lg`，胶囊形使用 `--radius-pill`。
- 悬停、浮层、布局切换分别用 `--motion-fast`、`--motion-normal`、`--motion-layout` 和 `--ease-ui`。脉动只提示持续活动或审批。减少动效时保留静态结果，强制颜色下保留系统焦点提示。
- 正文使用实色，玻璃材质限于需要层次区分的区域。高对比度或减少透明度时检查降级。对比度需要基于实际前景、背景与叠加层测量，不能用旧版色值推断通过。

## 终端与双主题验收

xterm 使用 [getTerminalTheme](../../frontend/design-system/internal/theme.ts) 提供的独立调色板，包含前背景、光标、选区和 16 个 ANSI 色位。终端画布不要求与应用背景数值相同。[终端偏好](../../frontend/design-system/internal/terminal-preferences.ts)可跟随界面或独立固定配色，字号可选 10–24px，默认 13px。

切换界面主题后核对两种终端模式、原缓冲和滚动位置。浅色下重点查看黄色、青色、白色及其高亮版本，检查选区中仍可读。再检查工具补丁增删行、代码块、关闭按钮、焦点和禁用项。相关测试见[主题映射](../../tests/unit/frontend/design-system/theme.test.ts)与[终端偏好](../../tests/unit/frontend/design-system/terminal-preferences.test.ts)。
