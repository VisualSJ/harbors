# 插件与模块边界规范

本规范适用于新增和修改工作台插件、Agent 适配器及工作台启动入口。与[模块依赖矩阵](../architecture/module-boundaries.md)一起执行。

## 工作台插件

1. **组合根装配与双重隔离门禁**：在 `frontend/main.tsx` 注册内置清单。业务视图放在 `feature-*`，业务请求、订阅和轮询放在 `state-*`。禁止业务 `feature-*` 直接依赖协议客户端、宿主、页面壳或另一个 `feature-*`。`AppShell` 只负责导航、通用插件槽位承载、上下文和组合，**严禁静态导入任何业务 `feature-*` 插件**（`feature-agent`、`feature-agent-chat`、`feature-bot`、`feature-connection`、`feature-developer`、`feature-task`、`feature-terminal`，由 `.dependency-cruiser.cjs` 的 `frontend-shell-no-domain-features` 门禁强制阻断）；`feature-settings` 保持 100% 纯设置框架定位，仅依赖 `design-system` 与 `plugin-api`（由 `frontend-settings-framework-pure` 门禁强制守护）。
2. **主区域面板与全屏页面槽位**：会话或工作区视图贡献 `panels`。独占主区域且需要跨标签保留草稿的页面贡献 `ShellPlugin.page`（可通过 `plugin-api` 公开槽位声明可选的标准第二栏二级导航视图与统一 `44px` 顶栏标题/操作区，由 `AppShell` 统一承载进标准第二栏、专注模式与 `≤ 960px` 双列同屏抽屉，保持跨模块外壳 100% 同构且零 feature 互引）。页面可通过 `PageShellSlots.navigation` 打开选中项或在保留第二栏时呈现原生会话。宿主只维护通用选中项历史和面板，页面负责对象关系与路径展示。URL 只携带临时视图标识，切换主控台或停用插件即失效。页面首次打开才加载，隐藏时停止轮询，停用或更换后端时释放实例和订阅。关闭本地页面不删除服务端数据。
3. **外壳扩展槽位（`ShellPlugin` 四大标准槽位）**：工作台外壳周边的领域 UI 统一通过 `frontend/plugin-api` 定义的契约槽位由各业务插件自主贡献，禁止塞回 `app-shell`：
   - `sidebar`（`ShellSidebarSection[]`）：左栏业务分组区（如 `harbor.bot` 贡献的 Bot 列表、置顶排序与快捷操作）；
   - `chromeWidgets`（`ShellChromeWidget[]`，按 `area: 'topbar' | 'footer'` 投放）：顶栏右侧与左栏底栏/窄轨状态挂件（如 `harbor.connection` 贡献的配对入口、多机/远程主机状态菜单，以及 `harbor.agent` 贡献的订阅余量环状浮层）；
   - `overlays`（`ShellOverlay[]`）：全局模态弹窗浮层（如 `harbor.bot` 的创建/移除/新建会话弹窗与 `harbor.agent` 的外部 CLI 会话导入弹窗）；
   - `sessionDetails`（`ShellSessionDetailSection[]`）：会话详情弹窗扩展段（如 `harbor.bot` 的 Worker 派发历史与中断核实区）；另有会话级展示契约 `SessionPresentation` 及聊天区挂件钩子（`renderComposerPerch`、`renderBotEmptyState`）均在 `plugin-api` 中声明并经 `PluginBoundary` 隔离渲染。
4. **设置中心贡献契约（`SettingSection`）**：所有业务设置均由所属插件通过 `SettingSection` 注册（ID 全局唯一），按需声明 `target: 'host' | 'bot'`、`navigation.tabs` 多子页、声明式 `aliases` 历史/快捷别名及插件自有搜索词 `keywords`（框架层绝不硬编码业务搜索词）。页面通过 `status(dirty, busy, dirtyTabs)` 汇报精确到子 Tab 的未保存草稿与提交态；提交草稿前保留原版本，冲突时保留用户输入，切换目标异步请求必须携带递增请求序号 `seqRef` 与目标一致性校验。两级运行默认值表单 `RunDefaultsForm` 与共用 Agent 选择/状态组件统一由 `agent-ui` 提供，分别在 `feature-agent`（主机全局默认）与 `feature-bot`（Bot 默认配置）中消费。禁止跨 feature 依赖内部样式。
5. **本地消息契约与校验**：本地消息契约在 `frontend/plugin-api` 统一声明。声明请求输入、结果、事件来源与校验器，插件清单再声明请求、处理、允许调用者及发布订阅。已有工作区打开命令复用工作区校验器。新权限类型单独评审，禁止将 RPC 方法、通配符或调用方提供的权限校验器直接注册为路由。宿主负责实例归属、授权、连接生命周期、超时和取消。详见[消息与诊断](../guides/contributing/messages-and-diagnostics.md)。
6. **边界验证**：验证插件缺席、注册冲突、停用、重新启用、切换会话、草稿保留及远程权限。修改消息时覆盖越权、畸形输入与迟到结果。跨模块只能导入公开 `index.ts` 入口。更新静态门禁并运行 `pnpm check`。

## Agent 运行配置

- 新增模型选择能力须在适配器 manifest 声明 `modelInput`。省略时不展示模型输入，`text` 使用协议允许的模型标识，`catalog` 由适配器实现 `listModels()`。每项只返回 `name` 与 `levels`，没有推理强度时返回空数组。普通目录并行读取，单项超时 2 秒。需要联网的适配器声明 `modelsOnDemand`，普通读取只返回本地缓存。客户端看到 `onDemand: true` 且目录为空时，可在展示配置项时通过 `settings.read` 指定 `discoverModels`，仅对目标引擎允许主动查询，超时 16 秒。失败时展示空列表及重试入口，不猜测模型值。保存时只查询选中适配器。禁止返回凭据、提示词或完整配置。
- 选择器优先显示可选的 `descriptionZh`，缺省时使用 `description`。新 Agent 不应在设置页或 RPC 处理器增加按厂商名分支。服务端保存前按实际注册的适配器重新验证，不能只依靠前端选项。
- 既有 `run_defaults` 保存格式和版本冲突规则保持不变。配置只影响新会话。扩展前先核对老客户端、老守护进程和缺失插件的行为。需要迁移持久数据时先说明影响范围、备份与回退方法。

## 服务端及产物

- 个人任务文档、依赖图与周期规则由 `core/task` 独立提供，不持有会话或执行器引用；Bot 协作与 Worker 异步回报由会话与编排服务独立协调。Server 组合根仅按业务插件槽位装配，不跨插件复制状态判定。
- CLI 本机入口与局域网入口共用 `contracts/wire` 的前端目录候选及静态文件类型规则。文件访问、认证和缓存分别留在各自入口。不得把 Node 文件系统依赖引入浏览器契约。
- 变更资源布局必须同时验证本机启动、局域网加载和独立前端构建。运行路径及覆盖规则见[运行时布局](../architecture/runtime-layout.md)。

## 在线发布

可替换入口和交接要求见[业务插件独立发布与回滚](../guides/usage/plugin-releases.md)。插件不得接管宿主连接、注册额外 RPC、私自迁移数据或绕过签名发布。修改共享 API 时必须验证已安装旧插件与新宿主兼容。
