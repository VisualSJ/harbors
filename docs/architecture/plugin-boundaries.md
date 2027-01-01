# 插件与模块边界规范

本规范适用于新增和修改工作台插件、Agent 适配器及工作台启动入口。与[模块依赖矩阵](../architecture/module-boundaries.md)一起执行。

## 工作台插件

功能与布局的职责划分、定制选择和评审红线见[界面框架设计规范](ui-framework.md)。

1. **组合根装配与双重隔离门禁**：在 `frontend/main.tsx` 注册内置清单。业务视图放在 `feature-*`，业务请求、订阅和轮询放在 `state-*`。禁止业务 `feature-*` 直接依赖协议客户端、宿主、页面壳或另一个 `feature-*`。`AppShell` 只负责导航、通用插件槽位承载、上下文和组合，**严禁静态导入任何业务 `feature-*` 插件**（`feature-agent`、`feature-agent-chat`、`feature-bot`、`feature-connection`、`feature-developer`、`feature-task`、`feature-terminal`，由 `.dependency-cruiser.cjs` 的 `frontend-shell-no-domain-features` 门禁强制阻断）；`feature-settings` 保持 100% 纯设置框架定位，仅依赖 `design-system` 与 `plugin-api`（由 `frontend-settings-framework-pure` 门禁强制守护）。
2. **功能与对象**。插件声明功能、根对象类型、子对象关系、浏览方式和命令。框架选择布局，业务不能按物理栏位注册。契约在 [plugin-api](../../frontend/plugin-api/index.ts)，运行时沿用 WorkbenchHost 的注册、停用、命令和订阅机制。主机级内置业务模块（`task`、`bot`）的启停通过 `daemon.plugins`（`status` / `setEnabled`）及 WS 通知与前端侧栏及设置中心实时同步。
   - **标准集合**。声明 `feature.kind = 'collection'`、图标、顺序、`root`、可选的 `children` 和 `useCollection`。提供 `items`、`empty`、可选的 `loading`、`error` 和 `commands`。同一功能内以主机和 ID 定位对象，`parent` 引用父对象。默认列表处理层次、状态、选中和打开。可单独替换 `Row` 或 `Toolbar`，也可提供完整 `Explorer`。
   - **对象视图**。通过 `objectViews` 按类型声明视图，各入口共享启用插件的视图。同一类型重复注册会被宿主拒绝。无专属视图时显示标准标题和详情。`structured` 与 `pty` 由 `sessionView` 适配到已有 `panels`，保留命令 ID、懒加载、可见性、焦点和单写入者。对象指向会话时走 `openPageNavigation`，保留来源树。
   - **入口顺序**。会话、集合、自定义功能共用 `order`，旧页面可声明 `page.order`。功能轨对已启用入口按数值升序排列，同值保留注册顺序，未声明顺序的入口排在最后。排序只作用于展示，导航和默认资源选择独立处理。
   - **会话资源**。`SessionFeature.root` 是插件声明的资源类型标识。`activeResource` 将当前导航范围和会话映射到选中资源，`resourceId` 决定会话归属，`useActions` 返回选择回调和可选的新建命令。框架提供连接状态、主机权限、打开会话和分支渲染能力。资源默认平铺会话，可声明 `delegation` 嵌套子 Worker 或单列 Worker。内置项目和 Bot 分别通过适配层获取资源列表与管理操作。新增会话集合可复用已有导航目标，无需扩展路由或在壳内增加资源类型分支。
   - **内置功能**。Bot 和项目声明 `sessions` 功能。资源行用 `ResourceBranch` 提供独立的展开、选择和创建动作，按需嵌入共用的 `SessionPicker`。任务声明 `custom` 功能，用 `FeatureContent` 交付任务树、工具栏、对象标题与操作。旧页面仍可通过 `page` 接入。适配后共用 `usePageHistory`，扩展页 URL 只保存不透明视图标识，连接变化或插件停用会清理历史。
   - **状态归属**。`useShellLayout` 管抽屉和桌面折叠，`WorkspaceSidebar` 使用 `v-divider` 和 `bindSplit` 管栏宽，`useExplorerState` 保存浏览位置和展开状态。选择对象才改变路由。`useSessionCommands` 统一资源行与任务的创建校验，异步完成时按连接、目标、挂载状态和请求序号判断是否仍应打开。`useSessionNavigation` 处理打开、等待、检查和不可用。草稿和进程仍归对应业务状态与面板实例管理。
   - **接入验证**。在[外壳集成测试](../../tests/unit/frontend/app-shell/seamless-reconnect.test.tsx)中检索 `data-only feature`，可复验三个入口共用笔记视图、命令及浏览器返回。普通功能只需增加插件清单和实现，并在组合根装配。
3. **全局贡献**。业务通过语义接口提供能力。
   - `chromeWidgets` 以 `purpose` 区分全局部件与连接控制。当前[工作台外壳](../../frontend/app-shell/internal/AppShell.tsx)把全局部件放在功能轨底部，连接控件放在独立顶栏。建立连接后该顶栏折叠，用户从「设置 → 设备与连接」管理主机。
   - `overlays`（`ShellOverlay[]`）：全局模态弹窗浮层（如 `harbor.bot` 的创建/移除/新建会话弹窗与 `harbor.agent` 的外部 CLI 会话导入弹窗）；
   - `sessionDetails`（`ShellSessionDetailSection[]`）：会话详情弹窗扩展段（如 `harbor.bot` 的 Worker 派发历史与中断核实区）；另有会话级展示契约 `SessionPresentation` 及聊天区挂件钩子（`renderComposerPerch`、`renderBotEmptyState`）均在 `plugin-api` 中声明并经 `PluginBoundary` 隔离渲染。
4. **设置中心贡献契约（`SettingSection`）**：所有业务设置均由所属插件通过 `SettingSection` 注册（ID 全局唯一），按需声明 `target: 'host' | 'bot'`、`navigation.tabs` 多子页、声明式 `aliases` 历史/快捷别名及插件自有搜索词 `keywords`（框架层绝不硬编码业务搜索词）。页面通过 `status(dirty, busy, dirtyTabs)` 汇报精确到子 Tab 的未保存草稿与提交态；提交草稿前保留原版本，冲突时保留用户输入，切换目标异步请求必须携带递增请求序号 `seqRef` 与目标一致性校验。`feature-agent` 在 [Agents](../guides/usage/agents.md) 详情页为各插件设置基础运行参数。项目主页与 `feature-bot` 分别维护项目和 Bot 的逐字段覆盖项。三者共用 `agent-ui` 的 `RunDefaultsForm` 与 Agent 选择和状态组件。禁止跨 feature 依赖内部样式。
5. **本地消息契约与校验**：本地消息契约在 `frontend/plugin-api` 统一声明。声明请求输入、结果、事件来源与校验器，插件清单再声明请求、处理、允许调用者及发布订阅。已有工作区打开命令复用工作区校验器。新权限类型单独评审，禁止将 RPC 方法、通配符或调用方提供的权限校验器直接注册为路由。宿主负责实例归属、授权、连接生命周期、超时和取消。详见[消息与诊断](../guides/contributing/messages-and-diagnostics.md)。
6. **边界验证**：验证插件缺席、注册冲突、停用、重新启用、切换会话、草稿保留及远程权限。修改消息时覆盖越权、畸形输入与迟到结果。跨模块只能导入公开 `index.ts` 入口。更新静态门禁并运行 `pnpm check`。

## Agent 运行配置

- 新增模型选择能力须在适配器 manifest 声明 `modelInput`。省略时不展示模型输入，`text` 使用协议允许的模型标识，`catalog` 由适配器实现 `listModels()`。每项只返回 `name` 与 `levels`，没有推理强度时返回空数组。普通目录并行读取，单项超时 2 秒。需要联网的适配器声明 `modelsOnDemand`，普通读取只返回本地缓存。客户端看到 `onDemand: true` 且目录为空时，可在展示配置项时通过 `settings.read` 指定 `discoverModels`，仅对目标引擎允许主动查询，超时 16 秒。失败时展示空列表及重试入口，不猜测模型值。保存时只查询选中适配器。禁止返回凭据、提示词或完整配置。
- 选择器优先显示可选的 `descriptionZh`，缺省时使用 `description`。新 Agent 不应在设置页或 RPC 处理器增加按厂商名分支。服务端保存前按实际注册的适配器重新验证，不能只依靠前端选项。
- `run_defaults` 使用 `agent`、`workspace` 和 `bot`，旧 `global` 行仅作协议兼容。[启动迁移](../../core/storage/internal/sqlite-storage.ts)处理旧行，保存时按行校验版本。默认值的解析和生效范围见[设置中心](../design/features/settings.md)。扩展前先核对老客户端、老守护进程和缺失插件的行为。需要迁移持久数据时先说明影响范围、备份与回退方法。

## 服务端及产物

- 个人任务文档、依赖图与周期规则由 `core/task` 独立提供，仅记录会话标识与快照，不持有执行器；Bot 协作与 Worker 异步回报由会话与编排服务独立协调。Server 组合根仅按业务插件槽位装配，不跨插件复制状态判定。
- CLI 本机入口与局域网入口共用 `contracts/wire` 的前端目录候选及静态文件类型规则。文件访问、认证和缓存分别留在各自入口。不得把 Node 文件系统依赖引入浏览器契约。
- 变更资源布局必须同时验证本机启动、局域网加载和独立前端构建。运行路径及覆盖规则见[运行时布局](../architecture/runtime-layout.md)。

## Agent 插件在线发布与免重启热更

正式宿主不预装 Agent 插件。官方及外部适配器使用 `.harbor-agent` 单文件包格式与记录文件 SHA-256 的索引 `agents-index.json` 实现按需免重启热更。工作台启动不自动联网检查插件。创建 Bot 时打开的普通安装窗口按需检查线上目录。用户进入商城后会检查线上目录，也可手动重试，详见 [ADR-0023](../adr/ADR-0023-agent-plugin-packaging-and-hot-update.md) 与 [动态 Agent 插件系统规范](../guides/contributing/agent-plugin-system.md)。插件不得接管宿主连接、注册额外 RPC、触碰宿主 SQLite 或绕过来源、大小和内容完整性检查。线上索引和插件包不签名，宿主发布清单的签名校验另见[发版规范](../../RELEASING.md)。修改共享 Adapter API 时必须验证已安装旧插件与新宿主的双向版本门禁兼容。
