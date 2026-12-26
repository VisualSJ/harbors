# ADR-0023: Agent 插件 `.harbor-agent` 单文件打包与免重启在线/本地热更机制

- **状态**: Accepted
- **日期**: 2026-12-25
- **相关文档**: [动态 Agent 插件系统](../guides/contributing/agent-plugin-system.md)、[发版规范](../../RELEASING.md)
- **关联决策**: [ADR-0008](./ADR-0008-session-lifecycle.md), [ADR-0015](./ADR-0015-detached-process-host-handover.md), [ADR-0020](./ADR-0020-two-package-protocol-compatibility.md), [ADR-0021](./ADR-0021-personal-workbench.md), [ADR-0022](./ADR-0022-local-ipc.md)

---

## 1. 背景与问题

第三方 CLI Coding Agent（Codex、Claude Code、Antigravity 及兼容 ACP/JSONL 的外部工具）自身的流式协议字段、权限标志与配额接口演进极快，往往快于 Harbors 宿主自身的双包正式发版节奏。原有架构存在三项痛点：

1. **旧 `plugins-v1` 前后端局部代码热补丁复杂度高且边界脆弱**：早期实验性的 `/api/plugins/*.js` 动态 `<script>` 注入、`globalThis.__harborSDK`、每 3 秒 HTTP 轮询与后端 `Object.assign` 半截替换与前端 CSP / SRI 安全门禁存在张力；同时 `task` / `bot` 停用后前端未联动隐藏入口与停止 `task.list` 轮询。
2. **本地 `trusted-plugins.json` 属于同 UID 下的伪安全门禁**：根据 [ADR-0022](./ADR-0022-local-ipc.md)，`$HARBOR_HOME`（`0o700`）已处于当前 OS 用户信任边界内，要求本机用户安装或修改本地插件后再额外维护同目录下的 `trusted-plugins.json` SHA-256 白名单不仅无法防御同 UID 进程，反而造成开发与热更摩擦。
3. **内置 5 大引擎无法免重启热修且 Node ESM 模块缓存难以彻底清理**：内置引擎原本编译死在宿主镜像内，遇到上游 CLI 紧急破坏性变更时必须等待完整宿主发版并重启 Daemon；同时在途对话若直接卸载旧适配器，容易出现 `interrupt` 失效或可恢复进程误判为永久 `exited`。

---

## 2. 核心决策

### 2.1 退役旧 `plugins-v1` 动态代码热补丁与 `trusted-plugins.json`

1. **保留 V1 协议兼容的内置业务模块开关**：彻底移除 `frontend/plugin-runtime`、`server/plugin-runtime`、`/api/plugins` HTTP 脚本路由与 3 秒轮询；保留 `daemon.plugins` V1 RPC 协议外壳（遵守 [ADR-0020](./ADR-0020-two-package-protocol-compatibility.md)），底层仅服务内置 `task` 与 `bot` 模块的 `status` 与 `setEnabled` 持久化开关（`config/business-v1.json`），并在前端收到变更通知时动态隐藏对应入口及停止 `task.list` 轮询。
2. **以真实文件系统与进程身份边界替代 `trusted-plugins.json`**：移除 `trusted-plugins.json` 与 `harbor agent trust`，坚守四道真实防线：
   - 绝不扫描任何项目 Git 工作区目录；
   - 全目录树递归 `lstat` 禁软链越界，强制校验 POSIX `uid === process.getuid()` 且目录/文件无 `0o022` group/world 写权限（`0o700` / `0o600`）；
   - `harbor agent validate` 默认纯静态零代码执行（仅显式 `--exec-probe` 才动态执行入口）；
   - RPC 与 CLI 严格校验调用方身份，硬拦截受管 Agent 子进程（`HARBOR_MANAGED_AGENT` / `managedAgent`）及未获 `fullTrust` 的远端连接。

### 2.2 统一 `.harbor-agent` 单文件包、内置引擎同构覆盖与 `ctx.dataDir`

1. **`HarborAgentPackageV1`（`<id>-<version>.harbor-agent`）**：采用 `node:zlib` Gzip 压缩的 UTF-8 JSON 单文件（压缩上限 `2 MiB` 以保证 Base64 编码后安全低于 Hub / Peer E2EE `4 MiB` 帧上限，解压上限 `16 MiB` 防解压炸弹）：
   `{ format: "harbor-agent-v1", manifest, bundle?, sha256, signature? }`。
   本地打包（`harbor agent pack`）与本地/跨机全信任传包安装（`installPackage`）校验内容 `sha256` 但不强制要求签名；线上更新通道（`checkUpdates` / `installOnline`）**强制校验官方发布公钥环（Official Ed25519 Keyring）的规范化 JSON 数字签名**。
2. **内置 5 大引擎同构化与零缓存覆盖/恢复**：
   - `antigravity`、`codex`、`claude`、`acp`、`generic` 全部补齐 `adapter.json` 与 `createAdapter(ctx)` 导出；各内置插件从自身 `adapter.json` 读取独立 SemVer 版本号（与宿主 `bump-version.mjs` 版本号解耦，允许单插件独立发布补丁版本如 `0.1.1`），外部第三方插件打包时由 `esbuild` 拦截任何 `@harbor/*` 内部包导入。
   - **底层 CLI 分代兼容路由（`cliCompatibility` + `drivers/<profile>/` 物理隔离）**：清单支持可选 `cliCompatibility` 元数据（`recommended` 推荐区间与按从新到旧排序的 `profiles` 档位表）。各主力适配器内部将最新主力协议与历史旧版 CLI 协议物理拆分为独立 `internal/drivers/<profile>/` 子模块（如 `codex` 的 `app-server` / `legacy-exec`、`claude` 的 `modern-stream` / `legacy-stream`、`antigravity` 的 `acp-modern` / `acp-legacy`），运行时按探测到的本机 CLI 版本（含预发布后缀归一化与 `mtime` 缓存）自动路由，未来更高版本默认走最新主力驱动并在握手不支持时安全降级。
   - 安装时先在 `.staging-<id>-<uuid>` 临时目录落盘静态校验，将 `bundle` 以内容哈希命名为 `./<bundleSha256>.mjs` 并写入 `adapter.json`，再原子 `rename` 至 `$HARBOR_HOME/config/agents/<id>/`。每次代码变化均生成全新模块文件名，从根源消除 Node.js 原生 ESM URL 缓存残留，且无需 `fs.watch` 常驻监听。
   - `AdapterRegistry` 保留编译期 `builtinBaselines` 备份：允许 `$HARBOR_HOME/config/agents/<builtin-id>/` 热更覆盖内置引擎；执行 `uninstall <builtin-id>`（或工作台点击 `[恢复内置版本]`）时删除覆盖目录并**立即恢复编译期内置基线**。
   - `driver: "acp"` 零代码插件动态委托给 `agentRegistry` 当前激活的 `acp` 适配器，内置 `acp` 热更后所有零代码 ACP 插件同步生效。
3. **专属持久化数据目录 `ctx.dataDir`**：在 `AdapterHostContext` 注入 `$HARBOR_HOME/data/plugins/<id>`（`0o700`）。升级热更与常规卸载均保留 `dataDir` 不触碰宿主 SQLite，仅显式传 `--purge` / `purgeData: true` 时物理清理。

### 2.3 存量会话三态平滑排空（Graceful Drain）与 Zero-Egress 在线热更

1. **启动顺序**：Daemon 启动时，`agentPluginManager.ensureFresh()` 必须在 `processHost` 存活会话重附着（`attachHostedSession`）之前完成，确保热交接会话由最新热更版 `attachStructured` 接管。
2. **句柄快照与三态排空**：`ActiveStructuredHandle` 在创建时固化 `{ adapterInstance, adapterGeneration, supportsInterrupt, supportsResume }` 快照：
   - **`online idle` 会话**（无在途 Turn 且无待决审批）：适配器产出新 `generation` 时立即静默 `hibernate` 回收旧子进程，下一条消息自动用新版 Adapter 唤醒；
   - **`running` / `waiting_approval` 在途会话**：不断连、不杀进程，标记 `draining = true` 并凭自身句柄快照保留 `interrupt` 与可恢复退出语义，待当前 Turn 正常结束回到 `idle` 边界时立即自动 `hibernate` 切入新版；
   - **引用归零销毁**：旧版 `IAgentAdapter` 的活跃句柄与在途创建引用归零后调用 `await prevAdapter.dispose?.()`，并清理该 `kind` 的配额与命令缓存。
3. **严守 `SEC-01` Zero-Egress 的按需在线热更与双源自动回退**：严禁任何启动自检或后台定时轮询外网；仅在用户显式点击工作台 `[检查线上更新]` / `[热更至 vX.Y.Z]` 或执行 `harbor agent update` 时，由后端 Daemon 按 HTTPS（`redirect: "manual"` 逐跳防回环/内网降级，仅初始回环测试源放行回环 `http:`）拉取 `<= 1 MiB` 的签名索引 `agents-index.json` 与 `<= 2 MiB` 的签名 `.harbor-agent` 包。未显式指定自定义 `registryUrl` / `HARBOR_AGENT_PLUGIN_REGISTRY_URL` 时，默认优先请求 `https://itharbors.github.io/plugins/agents-index.json`，若该静态站不可用（如 404 或网络不可达）则自动回退至同仓滚动 Release 资产 `https://github.com/itharbors/harbors/releases/download/agent-plugins/agents-index.json`（两处均强制通过同一套内置官方 Ed25519 公钥环验签，若返回内容验签失败则立即拒绝不回退），验签通过后原子热切换并向全端广播 `settings.changed`、`node.changed(topic: "catalog")` 与受影响会话的 `session.updated`。

---

## 3. 影响与代价

- **收益**：彻底消除动态前端脚本注入与同 UID 伪白名单维护成本；5 大内置引擎与第三方插件共用一套毫秒级免重启热更、回退与三态会话无损排空机制，同时 100% 满足 `SEC-01` 零默认外联与 `ADR-0020` V1 协议兼容。
- **代价与约束**：`task` 与 `bot` 两个内置业务模块不再支持脱离宿主发版的任意前后端 JS 代码热替换（仅保留主机级启停开关），业务界面与核心领域模型随宿主标准双包发布演进。
