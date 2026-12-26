# 动态 Agent 插件系统规范（`.harbor-agent` 打包、免重启热更与兼容契约）

Harbors 提供同构的动态 Agent 适配器架构，允许官方维护团队与外部开发者在不重启后台 `daemon`、也不中断正在生成回复的会话的前提下，通过 **`.harbor-agent` 单文件插件包**或**标准文件夹包（`adapter.json` + 可选入口模块）**接入新 CLI Coding Agent 或热修内置核心引擎（详见 [ADR-0023](../../adr/ADR-0023-agent-plugin-packaging-and-hot-update.md)）。

---

## 1. 内置 5 大核心引擎、同构覆盖与安全边界

守护进程启动时注册以下 5 个编译期内置基线适配器（`builtinBaselines`）：

| 顺序 | `kind` (`id`) | 展示名称 | 默认可执行文件 | 结构化分代驱动 (`drivers/<profile>/`) | 终端模式 (`PTY`) |
| :--- | :--- | :--- | :--- | :--- | :---: |
| 1 | `antigravity` | Antigravity (agy) | `agy` | `acp-modern` (`>=1.6.0`) / `acp-legacy` (`<1.6.0`) | 支持 |
| 2 | `codex` | Codex CLI | `codex` | `app-server` (`>=0.110.0`) / `legacy-exec` (`<0.110.0`) | 支持 |
| 3 | `claude` | Claude Code | `claude` | `modern-stream` (`>=1.0.0`) / `legacy-stream` (`<1.0.0`) | 支持 |
| 4 | `acp` | ACP Agent | `acp` | 支持 (ACP JSON-RPC) | 支持 |
| 5 | `generic` | Generic CLI (PTY) | `sh` | 不支持 | 支持 |

### 同构覆盖、独立版本号与底层 CLI 分代兼容路由
- 5 个内置引擎与外部插件完全同构（各自具备独立的 `adapter.json` SemVer `version` 与 `createAdapter(ctx)` 导出，与宿主 `HARBOR_VERSION` 解耦），允许通过 `$HARBOR_HOME/config/agents/<builtin-id>/` 安装线上签名热更包或本地 `.harbor-agent` 包覆盖内置基线（`AgentCatalogEntry` 暴露 `version`、`builtinVersion` 与 `hasOverride: true`）。
- **底层 CLI 分代兼容（`cliCompatibility`）**：主力插件在 `adapter.json` 中声明 `cliCompatibility`（推荐版本区间 `recommended` 与按从新到旧排序的 `profiles` 档位表），并将最新协议与旧版兼容协议物理隔离在 `internal/drivers/<profile>/` 独立子目录中。运行时通过带 `mtime` 校验与短 TTL 缓存的 `probeCliVersion` 探测本机 CLI 版本（自动剥离 `-alpha.*` 等预发布后缀）匹配对应驱动，未来更高版本默认命中顶层最新驱动，握手/参数不支持时安全降级；`AgentCatalogEntry` 同步返回 `detectedCliVersion` 与 `matchedCliProfileId` 供设置中心可视化展示。
- **原厂结构化交互提问（`waiting_input`）**：当底层引擎通过原厂交互提问协议（Codex `item/tool/requestUserInput`、Claude `AskUserQuestion` `control_request`、ACP `elicitation/create` / `stopReason: "waiting_input"`）在回合中挂起等待用户回答时，适配器渲染问题与选项并发出 `session.status: "waiting_input"`（不提前结束在途派发），用户通过标准聊天输入框回复后将答案回传底层引擎继续当前回合。
- 对已热更覆盖的内置引擎执行 `harbor agent uninstall <builtin-id>`（或在「设置 → Agent → Agent 适配器」点击 `[恢复内置版本]`），会移除覆盖目录并**立即恢复至编译期内置基线 Adapter**；未处于覆盖态的内置基线不可卸载。

### 四道真实安全防线（对齐 [ADR-0022](../../adr/ADR-0022-local-ipc.md) 与 [ADR-0023](../../adr/ADR-0023-agent-plugin-packaging-and-hot-update.md)）
1. **绝不扫描项目 Git 工作区脚本**：严禁扫描任何克隆仓库目录（如 `<repo>/.harbor/agents/`），杜绝打开陌生仓库触发 RCE。插件仅从 `$HARBOR_HOME/config/agents/`（`0o700`）或本人显式挂载写入 `$HARBOR_HOME/config/agent-links.json` 的目录加载。
2. **全树 `lstat` 禁软链与 POSIX 属主/写权限强校验**：加载前递归遍历插件整个目录树执行 `lstat`，发现任何软链接、非常规特殊文件、`uid !== process.getuid()` 或包含 `0o022` group/world 写权限即刻拒载（零代码执行）。
3. **默认纯静态零代码校验**：`harbor agent validate` 默认仅执行静态清单、路径边界与双向版本校验（零 JS 代码执行）；仅显式传入 `--exec-probe` 时才动态探测 `createAdapter(ctx)`。
4. **调用方身份硬拦截与线上 Ed25519 强制验签**：受管 Agent 子进程（`HARBOR_MANAGED_AGENT` / `managedAgent`）及非 `fullTrust` 远端设备被硬拦截禁止执行插件打包、安装、重载、热更与卸载；在线检查与热更（`checkUpdates` / `installOnline`）强制校验官方 Ed25519 公钥环签名与压缩包 SHA-256。

---

## 2. `.harbor-agent` 单文件包格式、零缓存落盘与 `ctx.dataDir`

### 2.1 `HarborAgentPackageV1`（`<id>-<version>.harbor-agent`）
采用 Node 内置 `node:zlib` Gzip 压缩的 UTF-8 JSON 单文件（压缩体积上限 `2 MiB` 以适配 Hub / Peer E2EE `4 MiB` 单帧上限，解压上限 `16 MiB`）：

```json
{
  "format": "harbor-agent-v1",
  "manifest": { "...": "AgentPluginManifestJson" },
  "bundle": "export function createAdapter(ctx) { ... }",
  "sha256": "<64位 canonical payload SHA-256>",
  "signature": {
    "keyFingerprint": "<64位 Ed25519 SPKI SHA-256>",
    "alg": "ed25519",
    "sig": "<base64 signature>"
  }
}
```
- `driver` 为 `"acp"` 或 `"pty"` 时无需 `bundle` 字段；
- 本地 `harbor agent pack` 与本地/跨机全信任传包安装（`installPackage`）不强制要求 `signature`；线上索引与线上热更包必须携带受信任公钥环签发的 `signature`。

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
2. **`acp` 动态委托**：`driver: "acp"` 零代码插件在每次启动/重附着会话时动态委托给 `agentRegistry` 当前激活的 `acp` 实现；内置 `acp` 热更后，所有零代码 ACP 插件同步递增 `generation` 并无缝生效。
3. **三态平滑交接（`core/agent-supervisor`）**：
   - `ActiveStructuredHandle` 创建时固化 `{ adapterInstance, adapterGeneration, supportsInterrupt, supportsResume }` 快照；即使插件在会话运行中途被热更或卸载，在途会话仍凭自身快照正常支持 `interrupt` 与可恢复休眠。
   - 当某 `kind` 产出新 `generation` 或被卸载时：
     - **`online idle` 空闲存活会话**：立即静默 `hibernate` 回收旧进程，下一条消息用新版 Adapter 无感唤醒；
     - **`running` / `waiting_approval` 在途会话**：不断连，标记 `handle.draining = true`，在当前 Turn 完成回到 `idle` 边界时立即自动静默 `hibernate` 切入新版；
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
- `harbor agent pack [dir] [-o <out>] [--sign <private-key.pem>] [--json]`：将插件目录（`custom` 模式经 `esbuild` 单文件打包，无 `esbuild` 环境支持封装零外部相对导入的单文件 `.mjs`）打包为 `<id>-<version>.harbor-agent`；
- `harbor agent install <dir | file.harbor-agent> [--link] [--json]`：安装 `.harbor-agent` 单文件包或本地目录（`--link` 挂载开发目录），守护进程在线时即时零重启热切换；
- `harbor agent update [id] [--check] [--registry <url>] [--json]`：拉取并校验官方 Ed25519 签名的 `agents-index.json`（未指定 `--registry` 时默认支持 `https://itharbors.github.io/plugins/agents-index.json` 与 `https://github.com/itharbors/harbors/releases/download/agent-plugins/agents-index.json` 双源自动回退），比对版本与宿主兼容性并一键在线免重启热更；
- `harbor agent uninstall <id> [--purge] [--json]`：卸载外部插件或恢复被热更覆盖的内置引擎基线（默认保留 `data/plugins/<id>`，传 `--purge` 一并清理）；
- `harbor agent plugins [--reload] [--json]`：查看当前已加载适配器（含内置覆盖版本对比）与被拒载诊断列表。
