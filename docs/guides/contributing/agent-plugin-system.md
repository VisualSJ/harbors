# 动态 Agent 插件系统规范

Harbors 提供可插拔的动态 Agent 适配器架构，允许在不修改核心守护进程代码、也不重新编译 Harbors 的前提下接入任意 CLI Coding Agent。

---

## 1. 内置适配器与注册优先级

守护进程启动时按优先级顺序注册以下 5 个内置适配器：

| 顺序 | `kind` | 展示名称 | 默认可执行文件 | 结构化模式 (`Structured`) | 终端模式 (`PTY`) |
| :--- | :--- | :--- | :--- | :---: | :---: |
| 1 | `antigravity` | Antigravity (agy) | `agy` | 支持 (`stream-json`) | 支持 |
| 2 | `codex` | Codex CLI | `codex` | 支持 (`codex exec --json`) | 支持 |
| 3 | `claude` | Claude Code | `claude` | 支持 (`stream-json`) | 支持 |
| 4 | `acp` | ACP Agent | `acp` | 支持 (ACP JSON-RPC) | 支持 |
| 5 | `generic` | Generic CLI (PTY) | `sh` | 不支持 | 支持 |

---

## 2. 插件契约 (`AgentAdapterPlugin` v1)

动态插件是一个 ES 模块（`.mjs` 或 `.js`），通过 `default` 导出（或具名导出 `plugin`）暴露符合 `@harbor/contracts` 中 `AgentAdapterPlugin` 接口的插件描述符：

```ts
export interface AgentAdapterManifest {
  readonly kind: AgentKind
  readonly displayName: string
  readonly description: string
  readonly defaultCommand: string
  readonly supportsStructured: boolean
  readonly supportsPty: boolean
  readonly supportsResume?: boolean
  readonly supportsInterrupt?: boolean
  readonly supportsConfig?: boolean
  readonly supportsExternalDiscovery?: boolean
  readonly supportsQuota?: boolean
  readonly quotaMode?: 'active' | 'passive' | 'both'
  readonly installHint?: string
  readonly homepage?: string
  readonly source: 'builtin' | 'plugin'
}

export interface AgentAdapterPlugin {
  readonly apiVersion: 1
  readonly manifest: Omit<AgentAdapterManifest, 'source'>
  createAdapter(): IAgentAdapter
}
```

- 仅当适配器消费外部会话 ID 并能恢复同一段对话时，才声明 `supportsResume: true`。
- 仅当空中断请求能取消当前执行轮次时，才声明 `supportsInterrupt: true`。
- 声明 `supportsConfig: true` 允许在显式修改运行配置时唤醒休眠进程。详见[会话生命周期](../../adr/ADR-0008-session-lifecycle.md)。

Harbors 加载插件时依次执行：
1. 校验 `apiVersion === 1`、`manifest` 必填字段（`kind`、`displayName`、`description`、`defaultCommand`、`supportsStructured`、`supportsPty`）以及 `typeof createAdapter === 'function'`；
2. 调用 `createAdapter()` 并在生成的适配器 `manifest` 上标记 `source: 'plugin'`；
3. 单文件异常隔离：格式错误或抛错的插件仅向 `stderr` 输出告警并跳过，不会中断守护进程启动或其他插件加载。

---

## 3. 自动发现目录 (`~/.harbor/config/agents/`)

守护进程启动阶段（`server/bootstrap`）会确保 `$HARBOR_HOME/config/agents`（默认 `~/.harbor/config/agents`）存在，并调用 `loadAgentPluginsIntoRegistry(agentRegistry, paths.agentsConfigDir)`：

- 按字典序扫描目录下的 `*.mjs` 与 `*.js` 文件；
- 忽略隐藏文件（`.foo.mjs`）、子目录以及测试文件（`*.test.js` / `*.test.mjs`）；
- 将每个合法插件注册进运行期 `IAgentRegistry`（如有需要，插件也可覆盖同名内置 `kind`）。

---

## 4. 运行期注册表接口 (`register` / `unregister`)

`IAgentRegistry` 提供运行期动态增删与自省方法：

- `registry.register(adapter)` —— 按 `adapter.kind` 注册或替换 `IAgentAdapter`；
- `registry.unregister(kind)` —— 在运行期移除指定适配器（成功移除返回 `true`）；
- `registry.listKinds()` / `registry.listManifests()` —— 列出当前激活的适配器类型与清单；
- `await registry.catalog()` —— 并行探测所有已注册适配器 `defaultCommand` 的本机可用性，返回 `AgentCatalogEntry[]`。

---

## 5. 通过 `agent.catalog` RPC 实时探测

客户端（CLI 与 Web 工作台）通过 JSON-RPC 方法 `agent.catalog` 查询本机可用 Agent：

- 调用链路：`agentSupervisor.catalog()` → `agentRegistry.catalog()`；
- 通过 `probeExecutableOnPath(command)` 探测每个适配器的 `manifest.defaultCommand`：
  - 若 `command` 为绝对或相对路径，校验其为具有可执行权限（`X_OK`）的普通文件；
  - 否则依次检索 `process.env.PATH` 与常见用户二进制目录（`~/.local/bin`、`/opt/homebrew/bin`、`/usr/local/bin`）；
- 返回附加了 `installed: boolean` 与 `resolvedBinaryPath: string | null` 的 `AgentAdapterManifest` 列表。

---

## 6. 最小可用插件示例

将以下文件保存至 `~/.harbor/config/agents/aider.mjs` 并重启 Harbor 守护进程即可生效：

```js
// ~/.harbor/config/agents/aider.mjs
const manifest = {
  kind: 'aider',
  displayName: 'Aider',
  description: 'AI pair programming in your terminal (PTY observed mode)',
  defaultCommand: 'aider',
  supportsStructured: false,
  supportsPty: true,
  installHint: 'pip install aider-chat',
  homepage: 'https://aider.chat'
}

export default {
  apiVersion: 1,
  manifest,
  createAdapter() {
    return {
      kind: manifest.kind,
      supportsStructured: false,
      manifest: { ...manifest, source: 'plugin' },
      async spawnStructured(options) {
        return {
          ok: false,
          error: {
            code: 'UNAVAILABLE',
            message: `Aider plugin runs in PTY mode (session ${options.sessionId})`
          }
        }
      }
    }
  }
}
```

---

## 7. 模型与推理强度选择 (`modelInput`)

结构化适配器可将 `manifest.modelInput` 声明为 `text` 或 `catalog`：
- `catalog` 模式需在适配器上实现 `listModels(): Promise<readonly { name: string; levels: readonly string[] }[]>`；
- 不支持模型切换的适配器省略该字段即可；
- 接口仅暴露模型名称与推理强度标识，严禁返回凭据或完整配置。完整约束见[插件与模块边界规范](../../architecture/plugin-boundaries.md)。

---

## 8. 订阅余量查询与自定义二进制探测 (`getQuota` / `resolveBinary`)

适配器可通过统一契约接入工作台「订阅余量」弹层，无需修改 `core`、`server` 或前端代码：
- **声明能力**：在 `manifest` 中设置 `supportsQuota: true` 与 `quotaMode: 'active' | 'passive' | 'both'`；
- **主动查询**：实现可选方法 `getQuota(options?: AgentQuotaQueryOptions): Promise<Result<AgentQuotaSnapshot>>`（由 `AgentSupervisor` 统一提供 60s TTL 缓存、并发去重、8s 超时取消与旧快照降级回退）；
- **被动采集**：在结构化会话事件流中发出瞬态事件 `{ type: 'quota.updated', snapshot, mergeWindows?: true }`，由 `event-bridge` 落库前拦截并更新主机级快照及推送 `ServerEvent`（`kind: 'quota'`）；
- **自定义二进制探测**：若 CLI 默认安装路径不在常规 `PATH` 中，可实现可选方法 `resolveBinary(env)`，由 `agent.catalog` 与适配器运行期共用；
- **安全边界**：`AgentQuotaSnapshot` 严禁携带 `accountId`、邮箱、OAuth Token 或本地凭证路径等敏感信息。
