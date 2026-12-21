# 自定义 Agent Adapter 文件夹包规范、双向版本兼容门禁与免重启热发现方案

> [!NOTE]
> **归档状态**：`Done / Archived`（已于 `2026-12-19` 在 `main` 工作区完整落地并通过全量构建、7 层架构门禁与 `166/166` 文件 / `711/711` 用例回归测试）。核对**当前系统行为**请查阅终态权威文档：[动态 Agent 插件系统规范](../../guides/contributing/agent-plugin-system.md)、[设置中心](../../design/features/settings.md)、[Agent 对话与原生交互](../../design/features/agent-chat.md)、[线协议](../../protocol/wire-protocol.md)与[运行时布局](../../architecture/runtime-layout.md)。

- **状态**：`Archived`（全部代码与自动化门禁验收通过）
- **日期**：`2026-12-19`
- **关联需求**：[backlog.md](../backlog.md) 中的 `P-016`（原提交 #78 沿用已占用的 P-013，历史提交号不变）
- **基线提交**：`e4aa6c4`

---

## 1. 背景与要解决的问题

### 1.1 现状缺口

Harbors 虽已在 `agent-adapters/plugin-loader/` 预留单文件 `~/.harbor/config/agents/*.mjs` 动态加载机制，但面向外部开发者正式开放自定义 Agent Adapter 时存在 4 个核心缺口：

1. **不支持文件夹包与静态清单前置门禁**：现行加载器跳过所有子目录，仅支持单文件 `.mjs`，且必须先执行 `import()` 才能读取 `apiVersion`；若插件包含新版语法或引用不存在的接口，会在版本门禁生效前直接抛出运行期异常。
2. **版本治理粗糙，无法区分“该升插件”还是“该升 Harbors”**：现行仅校验死板整数 `apiVersion === 1`，缺乏 `<Major>.<Minor>` 次版本渐进扩展能力、插件自身 `version` 与 `minHarborVersion` 双向比对。
3. **后台静默吞错误，工作台界面零反馈**：版本不兼容或清单写错仅向后台 `daemon` 的 `stderr` 打印告警并静默跳过，用户在 Web 工作台完全看不到失败原因与升级指引。
4. **放置、开发挂载与免重启识别链路缺失**：缺少 `init / validate / install (--link)` 脚手架、任意本地开发目录免拷贝挂载以及免重启 `daemon` 的自动 `mtime` 增量重扫与热重载机制。

### 1.2 外部竞品参考与吸收

- **Zed Extensions (`extension.toml` + `ACP`)**：吸收**「独立文件夹 + 纯静态清单前置校验（不兼容绝不执行代码）」**以及**「零代码声明式 `acp / pty` 驱动（无需写 JS 解析器即可接入标准 ACP 或终端 CLI）」**。
- **VS Code (`engines.vscode`) & Obsidian (`minAppVersion`)**：吸收**双向版本定责文案**（精准区分 `插件过旧需升级插件` vs `宿主过旧需升级 Harbors`），并在设置管理页与引擎下拉选择器底部以**禁用灰态警告项**显式透出拒载原因，告别静默消失。
- **Terraform Provider (`ProtocolVersion`)**：吸收 `<Major>.<Minor>` 契约版本号与同大版本内“只增不删、新增全可选、边界统一消毒”的向前兼容铁律。

### 1.3 安全与隔离红线（Non-Goals）

- **严禁自动扫描并执行项目 Git 工作区内的脚本**（如拒绝自动加载 `<repo>/.harbor/agents/*.mjs`）：自定义 Adapter 在本机 `daemon` 进程内以当前系统用户权限运行，自动执行克隆仓库内的代码会造成远程代码执行（RCE）漏洞。所有 Adapter 必须来自本机受保护的 `$HARBOR_HOME/config/agents/`（`0o700`）或本机管理员显式通过 CLI / 本机桌面设置页批准链接的本地目录（`$HARBOR_HOME/config/agent-links.json`）。
- **默认禁止覆盖内置核心引擎 ID**：自定义 Adapter 的 `id` 严禁与 5 个内置核心引擎（`antigravity`、`codex`、`claude`、`acp`、`generic`）重名，防止第三方损坏插件把原厂引擎覆盖搞挂。

---

## 2. 物理形态、清单契约与双向版本兼容规则

### 2.1 放置位置与两种包形态

1. **受管自动发现目录**：`$HARBOR_HOME/config/agents/`（默认 `~/.harbor/config/agents/`）：
   - **标准文件夹包（推荐）**：`~/.harbor/config/agents/<adapter-id>/adapter.json`（及代码模式下的 `index.mjs`）；
   - **向下兼容单文件**：继续兼容根目录下的旧版单文件 `*.mjs` / `*.js`（整数 `apiVersion: 1` 自动归一化为 `"1.0"`）。
2. **任意本地开发目录直连（`--link` 免拷贝模式）**：
   - `$HARBOR_HOME/config/agent-links.json` 持久化保存本机用户显式链接的外部文件夹绝对路径数组（如 `~/Projects/my-cursor-adapter`）；扫描时与受管目录一并加载（同 `id` 冲突时明确报告重复 ID 诊断错误，不静默覆盖）。

### 2.2 静态清单 `adapter.json` 规范

```json
{
  "id": "cursor-agent",
  "displayName": "Cursor Agent",
  "version": "0.3.1",
  "adapterApiVersion": "1.0",
  "minHarborVersion": "0.1.0",
  "description": "Cursor CLI structured coding agent adapter",
  "driver": "custom",
  "entry": "./index.mjs",
  "defaultCommand": "cursor-agent",
  "defaultArgs": [],
  "supportsStructured": true,
  "supportsPty": true,
  "supportsResume": true,
  "supportsInterrupt": true,
  "supportsConfig": false,
  "modelInput": "text",
  "icon": "sparkles",
  "installHint": "npm install -g @cursor/agent-cli",
  "upgradeHint": "git -C ~/.harbor/config/agents/cursor-agent pull",
  "homepage": "https://example.com/cursor-harbor-adapter"
}
```

- **三种 `driver` 驱动模式**：
  - `"acp"`（**零代码模式**）：无需 `entry` JS 文件，宿主直接复用内置 ACP JSON-RPC 驱动，以 `defaultCommand` + `defaultArgs` 启动并注册为独立 `AgentKind`；
  - `"pty"`（**零代码终端模式**）：无需 `entry` JS 文件，固定 `supportsStructured: false, supportsPty: true`，启动时以预填 `defaultCommand` + `defaultArgs` 打开受管持久终端；
  - `"custom"`（**代码自定义模式**，默认）：校验 `entry`（默认 `"./index.mjs"`，必须位于当前插件文件夹内部，严禁 `..` 路径穿越或指向目录外符号链接越界）并在版本门禁通过后动态加载。

### 2.3 `<Major>.<Minor>` 双向版本兼容判定矩阵

设宿主当前契约版本为 `HOST_API = Major_H.Minor_H`（当前为 `"1.0"`，最低支持大版本 `MinMajor_H = 1`），宿主自身软件版本为 `HOST_VERSION`：

| 检查条件（按顺序在 `import()` 执行代码前静态判定） | 状态码 (`AgentPluginRejectReason`) | 是否加载 | 面向用户的标准诊断与升级提示 |
| :--- | :--- | :---: | :--- |
| `adapter.json` 语法错误、字段缺失、`id` 非法或与内置/已加载 `id` 冲突、`entry` 越界 | `invalid_manifest` | ❌ 拒载 | `未加载：清单配置无效（<具体字段错误>）` |
| `PluginMajor < MinMajor_H` | `incompatible_plugin_too_old` | ❌ 拒载 | `未加载：插件版本过旧（插件 API v<P>，当前 Harbors 需要 API v<MinMajor_H>.0+），请升级该 Adapter 插件` |
| `PluginMajor > Major_H` 或 `(PluginMajor === Major_H && PluginMinor > Minor_H)` 或 `minHarborVersion > HOST_VERSION` | `incompatible_host_too_old` | ❌ 拒载 | `未加载：当前 Harbors 版本过旧（插件需要 API v<P> / Harbors >= <min>，当前为 API v<H>），请升级 Harbors` |
| `PluginMajor === Major_H && PluginMinor <= Minor_H`（且 `minHarborVersion` 满足） | —（进入初始化） | ✅ 允许加载 | 若 `import()` 或 `createAdapter(ctx)` 抛错则降级记为 `load_error` 隔离，绝不中断守护进程 |

### 2.4 向前兼容 5 条工程铁律（保证 `1.0` 插件在 `1.x` 新宿主永久免改可用）

1. **零宿主内部包导入（Zero-Host-Import）**：外部插件严禁 `import '@harbor/*'`；宿主通过 `createAdapter(ctx: AdapterHostContext)` 注入稳定辅助上下文 `{ apiVersion, harborVersion, pluginDir, createJsonlLineReader, logger }`（不接收 `ctx` 的无参 `createAdapter()` 旧插件天然兼容）。
2. **同 `Major` 内新增能力一律 Optional**：`1.x` 后续次版本在 `IAgentAdapter` 或 `adapter.json` 新增的任何方法/字段必须可选，宿主调用前判空并提供默认降级。
3. **宿主入参宽进、插件出参边界消毒**：传给 `spawnStructured(options)` 的字段在同 `Major` 内只增不删不改义；插件回调发出的 `AgentEvent` 经宿主归一化校验，忽略未知附加属性，格式非法时仅隔离为当前会话错误而不崩溃守护进程。
4. **ESM 缓存穿透热重扫**：执行重扫加载本地 `entry` 时，使用带文件 `mtimeMs` 与重载世代号的 File URL 查询参数（`file:///.../index.mjs?mtime=<ms>&gen=<n>`）穿透 Node.js ESM 模块缓存，使开发者修改代码后无需重启 `daemon` 即可加载新版逻辑（已在运行中的存量会话保持原适配器实例不断连）。
5. **非破坏性 RPC 扩展**：保持既有 `agent.catalog` 返回 `AgentCatalogEntry[]` 数组不变（零跨机旧节点兼容破坏），新增 `agent.plugins` RPC 统一查询 `{ catalog, rejected, agentsDir, linkedDirs, hostApiVersion, harborVersion, canManageLocal }` 及本机管理操作。

---

## 3. 用户使用路径（界面与 CLI 全闭环）

### 3.1 免重启自动发现时机

1. 守护进程启动时自动扫描 `$HARBOR_HOME/config/agents/` 与 `agent-links.json`；
2. 用户每次调用 `agent.catalog` / `agent.plugins` 时，加载器轻量比对受管目录、链接表及各插件清单/入口文件的 `mtimeMs` 快照——**一旦检测到用户新拖入文件夹、删除文件夹或修改保存了文件，自动在后台完成热重扫**，0 秒识别；
3. 支持在设置页点 `[重新扫描]` 或执行 `harbor agent plugins --reload` 强制热重扫。

### 3.2 工作台界面交互

1. **设置中心 → 「平台全局 → Agent 适配器」管理页**：
   - 多机连接时顶部可通过 `Select` 切换查看不同在线主机的适配器状态；
   - 本机视图顶部展示受管目录路径 `~/.harbor/config/agents`（附 `CopyButton` 一键复制路径）、**`[添加本地文件夹]`**（输入或浏览本地插件文件夹路径直接 `--link` 挂载校验）与 **`[重新扫描]`** 按钮（手机端与跨机端只读浏览状态与诊断，隐藏本机路径挂载按钮）；
   - **已加载适配器列表**：逐项展示名称、来源徽标（`内置` / `自定义 v0.3.1 · API 1.0` / `开发链接`）、支持模式（原生对话 / 持久终端）以及**第二关本机 CLI 可执行文件探测结果**（已就绪显示二进制路径；未安装 CLI 显示 `未检测到 <cmd>` 与 `installHint` 复制按钮；自定义项提供「移除/取消链接」操作）；
   - **未加载 / 版本不兼容诊断区**（存在拒载项时置顶醒目展示）：使用警示卡片列出插件名、版本号、目录路径、精确双向定责原因（插件过旧 vs Harbors 过旧 vs 清单字段错误），以及 `upgradeHint` 一键复制按钮。
2. **对话底栏与默认配置页的引擎 `Select` 下拉框底部提示**：
   - 当会话所属主机存在被拒载（如版本不兼容）的自定义 Adapter 时，在引擎选择 `Select` 列表底部附加禁用灰态提示项（如 `⚠ Cursor Agent（版本不兼容未加载 — 去设置查看升级）`），彻底杜绝“放了文件夹却在下拉框静默消失”的困惑。

### 3.3 CLI 开发者脚手架与管理命令

```sh
# 1. 一键生成标准自定义 Adapter 文件夹骨架（默认 custom，可选零代码 acp 或 pty）
harbor agent init ./my-agent [--driver custom|acp|pty] [--id my-agent]

# 2. 本地静态清单、API 版本兼容、入口初始化与 CLI 二进制探测全套自检
harbor agent validate ./my-agent [--json]

# 3. 安装至 ~/.harbor/config/agents/（或加 --link 原地链接开发目录）并即时通知后台热加载
harbor agent install ./my-agent [--link]
harbor agent uninstall <id>

# 4. 查看当前已加载适配器与被拒载插件升级诊断（支持 --reload 强制重扫）
harbor agent plugins [--reload] [--json]
```

---

## 4. 受影响分层与验收结果 (DoD)

- **`contracts/`**：已落地 `ADAPTER_API_VERSION = '1.0'`、`<Major>.<Minor>` 与 `minHarborVersion` 双向兼容纯函数校验器（`evaluateAdapterCompatibility`）、`AgentPluginManifestJsonSchema`、`AgentPluginDiagnostic`、`RPC_METHOD.AGENT_PLUGINS`（读操作支持跨机 `nodes.ts` 白名单查看远端主机诊断；`installLink / uninstall` 严格限本机人工通道并拦截跨机、手机与受管 Agent 子进程）。
- **`agent-adapters/`**：已落地子目录 `adapter.json` 静态前置校验、零代码 `acp` / `pty` 参数化驱动、`createAdapter(ctx)` 宿主上下文注入与边界事件消毒（`sanitizePluginAgentEvent`）、5 个内置核心 ID 防覆盖保护、`..` 与软链接越界拦截、`agent-links.json` 原子读写、`mtimeMs` 指纹增量热发现与 `?mtime=<ms>&gen=<n>` Node ESM 缓存穿透（`createAgentPluginManager`）。
- **`server/` & `cli/`**：`bootstrap.ts`、`node-workbench.ts`、`dispatcher.ts`、`handlers-agent.ts` 已完整接入 `agent.plugins` 与 PTY `defaultArgs`；`cli/cmd-agent/` 已落地 `harbor agent init / validate / install [--link] / uninstall / plugins [--reload]`。
- **`frontend/`**：`state-agents` 已维护按主机隔离的 `pluginsByHost`；`feature-settings` 已新增 `AgentAdaptersPage.tsx`（「设置 → 平台全局 → Agent 适配器」）；`RunDefaults.tsx`、`AgentChatPane.tsx`、`ComposerDock.tsx` 与 `AgentPicker.tsx` 已在存在拒载插件时透出底部禁用警告提示项。
- **门禁验收记录**：
  - [x] 单元测试与集成测试完整覆盖：`custom-adapter-packages.test.ts`、`agent-plugins-cli.test.ts`、`agent-adapters-page.test.tsx`（含静态门禁拒载时 `.mjs` 零执行标记文件证明、内置 ID 防覆盖、路径与软链接越界拦截、零代码 `acp`/`pty`、ESM 缓存穿透热更新、跨机/手机/受管子进程权限拦截与 CLI 全链路）；
  - [x] `pnpm build`、`pnpm build:frontend`、`pnpm check:tests`、`pnpm check:arch`（`441` modules，`1,455` dependencies，`0` violations）、CSS 零硬编码色值检查、`pnpm test:main`（`24/24` 文件、`156/156` 用例，14 个主链路文件 `100%` lines/branches）与全量 `pnpm test`（`166/166` 文件、`711/711` 用例）全部通过。
