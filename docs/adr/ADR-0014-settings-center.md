# ADR-0014 统一设置入口与三层正交运行默认值

- **状态**: Accepted（部分条款由 [ADR-0021](./ADR-0021-personal-workbench.md) 取代）
- **日期**: 2026-12-13
- **2026-12 修订**: 运行默认值升级为「主机全局默认 Agent + 每个 Agent 插件独立默认配置 + Bot 逐字段覆盖」正交三层；「Agent 默认配置」合流进统一的「Agent 适配器」页

> **现行架构与体验说明**：
> 1. 设备信任与跨机设置权限已由 [ADR-0021](ADR-0021-personal-workbench.md) 统一（所有完整信任设备均可按 `target: 'host' | 'bot'` 远程管理目标主机与 Bot 配置）。
> 2. 容器形态已由早期 `1040 × 720` 浮窗升级为全屏工作面（`100vw × 100dvh`，宽屏表单阅读宽度约束 `max-width: 820px`），顶栏统一承载跨页保持上下文的 `target` 选择器，支持声明式 `aliases` 深链解析、精确到子 Tab 的脏状态圆点，以及窄屏通用入口进分类目录（`browse: true`）与深链直达详情页的分层导航。
> 3. `frontend/feature-settings`（`harbor.settings`）已彻底提纯为零业务依赖的设置中心框架（`settings: []`，仅依赖 `design-system` 与 `plugin-api`），所有业务设置已全量归位至各自领域插件（`harbor.workbench` 外观、`harbor.terminal` 终端、`harbor.connection` 设备与连接三子页、`harbor.agent` Agent 适配器与各插件运行默认项统一页、`harbor.bot` Bot 资料/设定/记忆/运行四页、`harbor.releases` 扩展与版本），现行细则见[设置中心设计](../design/features/settings.md)与[插件边界规范](../architecture/plugin-boundaries.md)。
> 4. 运行默认配置已由单槽位全局行演进为**三层正交模型**（老库启动时无损自动迁移）：
>    - **主机全局层（`scope: 'global', id: ''`）**：仅保存该主机首选默认 Agent 插件指针 `{ agent }`；切换首选 Agent 绝不清空任何插件已配好的运行参数。
>    - **Agent 插件层（`scope: 'agent', id: agentKind`）**：每个结构化 Agent 插件（`antigravity`、`codex`、`claude` 及外部 `.harbor-agent` 插件）各自独立持久化 `{ model, effort, safetyMode | nativeLaunchMode }`。
>    - **Bot 覆盖层（`scope: 'bot', id: botId`）**：Bot 绑定唯一权威 `bots.agent_kind`，默认全量继承所选插件配置并支持对 `model`、`effort`、`safetyMode | nativeLaunchMode` 逐字段独立覆盖与回退（不再整行遮蔽）。下文保留早期决策记录。
## 入口与归属

工作台始终加载 `harbor.settings`。左下角设置、连接、局域网管理和 Bot 菜单共享一个浮窗。桌面目标尺寸为 1040 × 720，内容在页内滚动。小屏使用全屏列表与详情。设置独立于布局和会话，关闭面板不会禁用对应设置。

插件通过 `WorkbenchPlugin.settings` 注册全局唯一的分区 ID、分组、翻译键及可选搜索词。简单字段参考终端的 `useFields`。复杂编辑器提供 `Page`，按需声明 `target: 'bot'`（设置中心仅包含平台全局设置与 Bot 角色设置，不设项目级配置页），并用 `status(dirty, busy)` 报告草稿和保存状态。浮窗按分区和目标保留已打开的页面，关闭时检查未保存修改。插件停用时移除对应页面。插件声明 `requests: ['settings.open']` 后可定向打开自己注册的分区。

外观、终端和连接沿用本设备存储。连接页支持离线修复。远程浏览器不显示本机连接和局域网管理，服务端继续校验管理权限。Bot 插件拥有资料、人格、记忆和统一的 Bot 默认运行配置页，记忆保存沿用原有版本检查。项目菜单直接原地提供目录路径复制、置顶与移除项目操作，不再跳转设置中心。

## 新会话如何选择配置（两级模型）

- **全局默认（`scope: 'global'`）**：定义未显式指定时的系统默认 Agent CLI、模型与推理强度。
- **项目会话（无项目级持久化配置）**：当前浏览器在首条消息发送成功后用 `localStorage`（`harbor.projectLaunchDefaults.<带主机范围的工作区 ID>`）记住该项目的 Agent CLI、模型及思考强度，不记忆权限；首次使用默认回退至全局默认值。
- **Bot 对话与同主机项目 Worker（`scope: 'bot'`）**：每个 Bot 仅维护一份自身默认运行配置（未覆盖项继承全局默认）。无论是与该 Bot 新建对话，还是该 Bot 派发同主机项目 Worker（未通过 `--kind` / `--model` 显式覆盖时），均自动继承该 Bot 自身的默认配置，不再拆分独立的 Worker 默认配置页。
- **显式选择优先**：模型和推理强度成组解析，仅使用与最终 Agent 匹配的最近一层。Codex 通过本机目录校验模型和推理强度。修改默认值仅影响新会话；会话输入区的临时选择不写回默认值。

## 存储与并发

`settings.read` 返回有效配置行（仅读取 `scope IN ('global', 'bot')`，平滑忽略存量 SQLite 库中可能遗留的历史 `workspace` / `worker` 行）和可用模型目录。授权客户端通过 `settings.save` 按 `scope`（`'global' | 'bot'`）、对象 ID 和版本提交整行。首次写入版本为 0，成功后递增。空配置表示取消该层覆盖，保留版本以检测旧草稿。版本冲突返回 `CONFLICT`，客户端保留草稿供核对。成功后广播 `settings.changed` 提醒重新读取，不在通知中携带配置内容。

配置行保存在服务端 SQLite 的 `run_defaults` 表。删除 Bot 时一并清理其对应默认配置行。配置只存运行选择，不存登录凭据或访问令牌。
