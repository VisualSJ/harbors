# Harbors 产品与界面设计

Harbors 是一个人的多机工作台，建立在**多机互联底座**之上，核心围绕 **项目** 与 **Bot** 组织两种最纯粹的基础会话：**原生 Agent 对话**与**持久终端**（无内置 Git Diff 面板，无工作区左右分屏，桌面端与手机端业务功能及交互模型 100% 同构）。**任务系统**作为架在核心之上的可选任务看板扩展独立运行（支持个人待办或指派 Bot 后显式启动或定时开启普通原生对话，核心层对它零感知）。

想知道“点开 Worker 后应该留在哪里”，先读[工作台](workbench.md)和 [Worker 与会话委派](features/worker.md)。想知道“这个会话在哪台主机执行、手机和桌面能力是否一致”，查[对象关系](information-architecture.md)与[多主机与跨设备](features/multi-host.md)。

## 如何使用

| 要做的事 | 先读 | 交付时核对 |
| --- | --- | --- |
| 讨论新能力和分层归属 | [产品原则](product.md)、[信息架构](information-architecture.md) | 属于多机底座、核心（Bot + 项目基础会话）还是可选扩展 |
| 改导航、搜索或视图切换 | [工作台](workbench.md)、[通用交互](interaction.md) | [响应式布局](responsive.md)、桌面与手机全功能对等 |
| 改核心业务或扩展页面 | 下方对应模块 | 模块末尾的验收场景 |
| 改颜色、控件或对话排版 | [设计系统](design-system.md)、[组件库](component-library.md)、[对话视觉](agent-chat-ux.md) | 双主题、键盘与移动端触控、辅助说明 |
| 评审和回归 | [验收清单](checklist.md) | [待讨论问题](open-questions.md)与本次范围 |

## 按层次与用户目标查找

| 层次 | 用户目标 | 主文档 | 关联路径 |
| --- | --- | --- | --- |
| **多机与跨设备底座** | 连接多台主机、在桌面或手机上全功能操作资源 | [多主机与跨设备](features/multi-host.md) | [多机互联指南](../guides/usage/multi-host-nodes.md)、[手机访问](../guides/usage/lan-access.md) |
| **核心：项目与基础会话** | 在代码目录运行原厂 Agent 对话或持久终端 | [项目工作台](features/project.md) | [Agent 对话](features/agent-chat.md)、[终端](features/terminal.md) |
| **核心：Bot 与编排** | 与常驻角色长期协作、同机派 Worker 或跨机委托 Bot | [Bot 与会话](features/bot.md)、[Worker 与会话委派](features/worker.md) | [Agent 对话](features/agent-chat.md)、[项目工作台](features/project.md) |
| **平台设置** | 修改外观、集中管理设备连接及两级运行默认值 | [设置中心](features/settings.md) | [多主机与跨设备](features/multi-host.md) |
| **可选扩展** | 记录个人待办或可选按依赖指派 Bot 开普通对话 | [任务看板（扩展）](features/task.md) | [路线图与需求池](../roadmap/backlog.md) |

## 阅读边界

- **设计规则**描述已确认的目标方向：多机互联为最底层，核心仅聚焦 **Bot + 项目** 与**两种基础会话（Agent 对话 + 终端）的单会话专注视图**，不在工作台内重造 Web IDE / Diff 面板或复杂分屏，手机与桌面业务能力完全对等。
- **验收**描述可重复检查的预期。截图来自隔离浏览器预览的模拟数据，仅说明布局结构。
- **待讨论**单独收录于 [open-questions.md](open-questions.md)，零散产品与技术演进诉求收录于 [backlog.md](../roadmap/backlog.md)，未确认前不能直接当作已实现能力。
- 文档责任与更新流程见[维护规范](../guides/contributing/documentation-rules.md)。返回[知识库首页](../README.md)。
