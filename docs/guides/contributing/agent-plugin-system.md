# 动态 Agent 插件系统规范（`.harbor-agent` 本地打包、免重启热加载与兼容契约）

Harbors 提供同构的动态 Agent 适配器架构，允许官方维护团队与外部开发者在不重启后台 `daemon`、也不中断正在生成回复的会话的前提下，通过 **`.harbor-agent` 单文件插件包**或**标准文件夹包（`adapter.json` + 可选入口模块）**接入新 CLI Coding Agent 或更新官方插件（详见 [ADR-0023](../../adr/ADR-0023-agent-plugin-packaging-and-hot-update.md)）。

---

## 1. 官方插件、按需安装与安全边界

以下五个官方插件各自发布，安装后才会在目标主机注册。

| 顺序 | `kind` (`id`) | 展示名称 | 默认可执行文件 | 结构化分代驱动 (`drivers/<profile>/`) | 终端模式 (`PTY`) |
| :--- | :--- | :--- | :--- | :--- | :---: |
| 1 | `antigravity` | Antigravity (agy) | `agy` | `acp-modern` (`>=1.6.0`) / `acp-legacy` (`<1.6.0`) | 支持 |
| 2 | `codex` | Codex CLI | `codex` | `app-server` (`>=0.110.0`) / `legacy-exec` (`<0.110.0`) | 支持 |
| 3 | `claude` | Claude Code | `claude` | `modern-stream` (`>=1.0.0`) / `legacy-stream` (`<1.0.0`) | 支持 |
| 4 | `acp` | ACP Agent | `acp` | 支持 (ACP JSON-RPC) | 支持 |
| 5 | `generic` | Generic CLI (PTY) | `sh` | 不支持 | 支持 |

### 按需安装、独立版本号与底层 CLI 分代兼容路由
- 正式和开发环境初始均为零插件。只加载当前主机已安装或明确链接的插件。克隆源码、编译宿主或安装原厂 CLI 均不会注册 Agent。
- 开发时先构建 CLI，例如执行 `pnpm build:full`，再运行 `node cli/dist/index.js agent pack agent-adapters/codex-adapter`，通过「Agents → ＋」导入生成的包。开发链接需要可加载的 JavaScript 入口，不能直接指向 TypeScript 源文件。
- 升级旧主机前，请先安装已有 Bot 和会话依赖的插件。已安装目录、链接、会话历史和配置继续保留。缺失插件的会话需要补装同 ID 插件才能继续执行，宿主不会自动联网安装。
- **底层 CLI 分代兼容（`cliCompatibility`）**：主力插件在 `adapter.json` 中声明 `cliCompatibility`（推荐版本区间 `recommended` 与按从新到旧排序的 `profiles` 档位表），并将最新协议与旧版兼容协议物理隔离在 `internal/drivers/<profile>/` 独立子目录中。运行时通过带 `mtime` 校验与短 TTL 缓存的 `probeCliVersion` 探测本机 CLI 版本（自动剥离 `-alpha.*` 等预发布后缀）匹配对应驱动，未来更高版本默认命中顶层最新驱动，握手/参数不支持时安全降级；`AgentCatalogEntry` 同步返回 `detectedCliVersion` 与 `matchedCliProfileId` 供 Agents 详情展示。
- **原厂结构化交互提问（`waiting_input`）**：当底层引擎通过原厂交互提问协议（Codex `item/tool/requestUserInput`、Claude `AskUserQuestion` `control_request`、ACP `elicitation/create` / `stopReason: "waiting_input"`）在回合中挂起等待用户回答时，适配器渲染问题与选项并发出 `session.status: "waiting_input"`（不提前结束在途派发），用户通过标准聊天输入框回复后将答案回传底层引擎继续当前回合。
- 卸载后插件从当前主机移除。取消链接保留原始目录。

### 四道真实安全防线（对齐 [ADR-0022](../../adr/ADR-0022-local-ipc.md) 与 [ADR-0023](../../adr/ADR-0023-agent-plugin-packaging-and-hot-update.md)）
1. **绝不扫描项目 Git 工作区脚本**：严禁扫描任何克隆仓库目录（如 `<repo>/.harbor/agents/`），杜绝打开陌生仓库触发 RCE。插件仅从 `$HARBOR_HOME/config/agents/`（`0o700`）或本人显式挂载写入 `$HARBOR_HOME/config/agent-links.json` 的目录加载。
2. **全树 `lstat` 禁软链与 POSIX 属主/写权限强校验**：加载前递归遍历插件整个目录树执行 `lstat`，发现任何软链接、非常规特殊文件、`uid !== process.getuid()` 或包含 `0o022` group/world 写权限即刻拒载（零代码执行）。
3. **默认纯静态零代码校验**：`harbor agent validate` 默认仅执行静态清单、路径边界与双向版本校验（零 JS 代码执行）；仅显式传入 `--exec-probe` 时才动态探测 `createAdapter(ctx)`。
4. **调用方身份与完整性**。安装、卸载和更换来源由本人通过允许的管理入口操作。本机活跃的非旁路结构化会话可检查默认源更新，也可在目录指纹未变时重载。详见[入口权限](../../security/permission-matrix.md)和[插件协议](../../protocol/wire-protocol.md)。下载时校验版本、来源、大小与文件 SHA-256，安装时核对清单和包内内容 SHA-256。索引与包均不签名。

---

## 2. `.harbor-agent` 单文件包格式、零缓存落盘与 `ctx.dataDir`

### 2.1 `HarborAgentPackageV1`（`<id>-<version>.harbor-agent`）
采用 Node 内置 `node:zlib` Gzip 压缩的 UTF-8 JSON 单文件（压缩体积上限 `2 MiB` 以适配 Hub / Peer E2EE `4 MiB` 单帧上限，解压上限 `16 MiB`）：

```json
{
  "format": "harbor-agent-v1",
  "manifest": { "...": "AgentPluginManifestJson" },
  "bundle": "export function createAdapter(ctx) { ... }",
  "sha256": "<64位 canonical payload SHA-256>"
}
```
- `driver` 为 `"acp"` 或 `"pty"` 时无需 `bundle` 字段；
- 旧包中的 `signature` 字段仅作格式兼容，不参与验证。

### 2.2 零 ESM 缓存死角落盘生命周期
安装 `.harbor-agent` 包（或受管目录安装）时：
1. 先写入临时目录 `$HARBOR_HOME/config/agents/.staging-<id>-<uuid>`（`0o700`）；
2. 单文件 `bundle` 以内容哈希命名为 `./<bundleSha256>.mjs`（`0o600`），并同步写入 `adapter.json` 的 `"entry": "./<bundleSha256>.mjs"`；
3. 通过统一静态校验后，原子替换进 `$HARBOR_HOME/config/agents/<id>/` 并清理旧目录/旧 `.mjs`（若动态初始化异常则自动回滚至上一可用版本）。由于模块文件名随内容哈希变化，Node.js 原生 `import()` 100% 零旧缓存，无需常驻 `fs.watch`。

### 2.3 插件专属持久化目录 `ctx.dataDir`
- 宿主在 `AdapterHostContext` 中为每个插件提供 `ctx.dataDir`（指向 `$HARBOR_HOME/data/plugins/<id>`，宿主确保 `0o700` 目录存在）。
- 热更升级与普通 `uninstall` 均完整保留 `dataDir`（零数据丢失且不触碰宿主 SQLite）；仅显式传入 `--purge`（或工作台勾选同时清理持久化数据目录，`purgeData: true`）时才一并删除 `dataDir`。

---

## 3. 存量会话三态平滑排空（Graceful Drain）与全端实时同步

1. **启动顺序保证**：`daemon` 启动时，`agentPluginManager.ensureFresh()` 先于 `processHost` 存活会话重附着（`attachHostedSession`）执行，确保重启交接会话直接由最新热更版 `attachStructured` 接管。
2. **`acp` 动态委托**：`driver: "acp"` 零代码插件在每次启动/重附着会话时动态委托给 `agentRegistry` 当前激活的 `acp` 实现；已安装的 `acp` 热更后，依赖它的零代码插件分别递增 `generation`。[注册表](../../../agent-adapters/adapter-registry/internal/registry.ts)按各依赖插件自己的 ID 发出通知，监督器据此定位旧句柄。见[插件加载回归](../../../tests/module/agent-adapters/plugin-loader/plugin-loader.test.ts)。
3. **三态平滑交接（`core/agent-supervisor`）**：
   - `ActiveStructuredHandle` 创建时固化 `{ adapterInstance, adapterGeneration, supportsInterrupt, supportsResume }` 快照；即使插件在会话运行中途被热更或卸载，在途会话仍凭自身快照正常支持 `interrupt` 与可恢复休眠。
   - 当某 `kind` 产出新 `generation` 或被卸载时：
     - **可回收的会话**。到达 `idle` 或 `error` 后，[监督器](../../../core/agent-supervisor/internal/agent-supervisor.ts)还要检查发送、在途轮次、审批、重试和队列。满足条件后，可恢复的空闲会话进入休眠。错误会话释放运行时并保留错误状态，无历史的空会话可直接回收。更新后下次唤醒使用新版，卸载后须先补装同 ID 插件。
     - **在途会话**。运行中、等待工具审批或等待用户回答（`waiting_input`）时保留旧句柄。轮次结束后重新检查回收条件。见[热更新交接回归](../../../tests/unit/core/agent-supervisor/graceful-drain-hot-update.test.ts)。
     - **旧版实例销毁**：旧版 `IAgentAdapter` 活跃引用计数归零后自动调用 `await prevAdapter.dispose?.()`，并同步清空该 `kind` 的 `quotaTracker` 与 `commandCache` 缓存。
4. **全端 WS 实时广播**：插件变更后，后端广播 `settings.changed`、`node.changed(topic: "catalog")`、配对节点 `nodes.publish("catalog")` 及受影响会话的 `session.updated`；前端防抖联动刷新本机与远端主机的 `loadCatalog()`、`loadPlugins(host)` 与 `modelOptions`。

---

## 4. 静态清单 `adapter.json` 与契约字段

```json
{
  "id": "cursor-agent",
  "displayName": "Cursor Agent",
  "version": "0.3.1",
  "adapterApiVersion": "1.0",
  "minHarborVersion": "0.1.0",
  "description": "Cursor CLI structured coding agent adapter",
  "descriptionZh": "Cursor CLI 结构化编码代理适配器",
  "driver": "custom",
  "entry": "./index.mjs",
  "defaultCommand": "cursor-agent",
  "defaultArgs": [],
  "supportsStructured": true,
  "supportsPty": true,
  "supportsResume": true,
  "supportsInterrupt": true,
  "supportsConfig": false,
  "attachmentCapabilities": { "images": true, "files": true },
  "modelInput": "catalog",
  "icon": "sparkles",
  "installHint": "npm install -g @cursor/agent-cli",
  "upgradeHint": "harbor agent update cursor-agent",
  "homepage": "https://example.com/cursor-harbor-adapter"
}
```

- **外部插件零宿主包依赖（Zero-Host-Import）**：外部第三方插件禁止 `import '@harbor/*'`（`harbor agent pack` 会静态与 `esbuild` 双重拦截）；宿主通过 `createAdapter(ctx: AdapterHostContext)` 注入 `{ apiVersion, harborVersion, pluginDir, dataDir, createJsonlLineReader, logger }`。
- **能力完整透传**：宿主完整透传自定义适配器的 `safetyCapabilities`、`modelsOnDemand`、`listModels(discover)`、可选 `dispose?()` 以及清单声明的 `attachmentCapabilities: { images, files }`；前端工作台仅将 `manifest.icon` 映射至 `design-system` 内置 SVG 图标白名单渲染。

---

## 5. CLI 管理与 Zero-Egress 在线热更命令 (`harbor agent`)

> **Zero-Egress 铁律（`SEC-01`）**：Harbors 绝不在启动时或后台定时轮询任何外网更新源；所有在线检查与下载仅在用户显式点击工作台按钮或执行 CLI 命令时由后端/CLI 按需发起。

- `harbor agent init <dir> [--driver custom|acp|pty] [--id <slug>]`：生成标准 `0o700`/`0o600` 插件目录模板；
- `harbor agent validate <dir> [--exec-probe] [--json]`：默认纯静态零代码校验（加 `--exec-probe` 动态探测 `createAdapter(ctx)`）；
- `harbor agent pack [dir] [-o <out>] [--json]`：将插件目录（`custom` 模式经 `esbuild` 单文件打包，无 `esbuild` 环境支持封装零外部相对导入的单文件 `.mjs`）打包为 `<id>-<version>.harbor-agent`；
- `harbor agent install <dir | file.harbor-agent> [--link] [--json]`：安装 `.harbor-agent` 单文件包或本地目录（`--link` 挂载开发目录），守护进程在线时即时零重启热切换；
- `harbor agent update [id] [--check] [--registry <url>] [--json]`。默认读取 官方仓库 `plugin-registry` 分支的 `agents-index.json`，安装包从版本化 GitHub Release 下载。仅检查时使用 `--check`，安装或更新指定插件时提供 ID。网络中断、超时、HTTP 408、429 或 5xx 时等待 400 毫秒，按原地址重试一次。请只使用可信来源，文件摘要不验证发布者身份。
- `harbor agent uninstall <id> [--purge] [--json]`：卸载插件（默认保留 `data/plugins/<id>`，传 `--purge` 一并清理）；
- `harbor agent plugins [--reload] [--json]`：查看当前已加载适配器与被拒载诊断列表。
