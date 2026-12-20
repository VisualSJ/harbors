# 动态 Agent 插件系统规范（自定义 Adapter 包与版本兼容契约）

Harbors 提供可插拔的动态 Agent 适配器架构，允许外部开发者在不修改核心守护进程代码、也不重新编译或重启 Harbors 的前提下，通过**标准文件夹包（`adapter.json` + 可选入口模块）**接入任意 CLI Coding Agent。

---

## 1. 内置核心适配器与防覆盖红线

守护进程启动时按优先级顺序注册以下 5 个内置核心适配器：

| 顺序 | `kind` (`id`) | 展示名称 | 默认可执行文件 | 结构化模式 (`Structured`) | 终端模式 (`PTY`) |
| :--- | :--- | :--- | :--- | :---: | :---: |
| 1 | `antigravity` | Antigravity (agy) | `agy` | 支持 (`stream-json`) | 支持 |
| 2 | `codex` | Codex CLI | `codex` | 支持 (`codex exec --json`) | 支持 |
| 3 | `claude` | Claude Code | `claude` | 支持 (`stream-json`) | 支持 |
| 4 | `acp` | ACP Agent | `acp` | 支持 (ACP JSON-RPC) | 支持 |
| 5 | `generic` | Generic CLI (PTY) | `sh` | 不支持 | 支持 |

### 安全与隔离红线
1. **禁止覆盖内置核心引擎 ID**：自定义 Adapter 的 `id`（即 `AgentKind`，须匹配 `/^[a-z0-9][a-z0-9-_]{1,47}$/`）严禁与上述 5 个内置 `kind` 重名，防止损坏的第三方插件覆盖原厂核心引擎；同 `id` 重复的外部插件亦按确定性扫描顺序拦截后加载项并记入拒载诊断列表。
2. **严禁自动扫描并执行项目 Git 工作区脚本**：自定义 Adapter 在本机 `daemon` 进程内以当前系统用户权限运行，**绝不扫描或自动加载克隆代码仓库内的目录（如拒绝 `<repo>/.harbor/agents/`）**，杜绝打开陌生仓库触发远程代码执行（RCE）。所有插件仅从本机受保护的 `$HARBOR_HOME/config/agents/`（`0o700`）或本人在可信工作台或目标主机 CLI 显式批准写入 `$HARBOR_HOME/config/agent-links.json` 的本地目录加载。

---

## 2. 放置位置、物理包形态与免重启热发现

### 2.1 两种发现来源与包形态

1. **受管自动发现目录**（`$HARBOR_HOME/config/agents/`，默认 `~/.harbor/config/agents/`）：
   - **标准文件夹包（推荐）**：`~/.harbor/config/agents/<adapter-id>/adapter.json`（及 `"driver": "custom"` 模式下的 `index.mjs` 等本地模块）；
   - **向下兼容单文件插件**：继续兼容该根目录下的单文件 `*.mjs` / `*.js`（旧整数 `apiVersion: 1` 自动归一化为 `adapterApiVersion: "1.0"`；忽略隐藏文件与 `*.test.*`）。
2. **任意本地开发目录直连（`--link` 免拷贝挂载）**：
   - `$HARBOR_HOME/config/agent-links.json` 持久化记录本人通过 `harbor agent install <dir> --link` 或任一可信工作台的目标主机「设置 → Agent 适配器 → 添加本地文件夹」显式批准的外部文件夹绝对路径列表（如 `~/Projects/my-cursor-adapter`），扫描时与受管目录一并校验加载。

### 2.2 免重启自动发现与 ESM 缓存穿透热重载

1. **启动与按需 `mtimeMs` 增量自动重扫**：`daemon` 启动时执行首次扫描；此后每当客户端请求 `agent.catalog` 或 `agent.plugins` 时，加载器轻量比对 `$HARBOR_HOME/config/agents/`、`agent-links.json` 及各插件目录内 `adapter.json` 与入口文件的 `mtimeMs` 指纹快照——一旦检测到用户新放入文件夹、移除文件夹或保存了代码改动，**自动在后台完成增量热重扫，无需重启 `daemon`**。
2. **显式强制重扫与存量会话保护**：用户可在设置中心点击 `[重新扫描]` 或执行 `harbor agent plugins --reload` 强制刷新。加载本地 `entry` 模块时附加 `?mtime=<mtimeMs>&gen=<reloadGen>` File URL 查询参数穿透 Node.js ESM 模块缓存，立即生效新版逻辑，同时保持已在运行中的存量会话继续持有原适配器实例不断连。

---

## 3. 静态清单 `adapter.json` 与三种驱动模式

每个文件夹包根目录必须包含 `adapter.json`。**加载器必须在调用动态 `import()` 执行任何 JS 代码之前，先纯静态读取并校验 `adapter.json`**（版本不兼容或字段非法时直接拦截拒载，确保零代码执行）：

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
  "modelInput": "text",
  "icon": "sparkles",
  "installHint": "npm install -g @cursor/agent-cli",
  "upgradeHint": "git -C ~/.harbor/config/agents/cursor-agent pull",
  "homepage": "https://example.com/cursor-harbor-adapter"
}
```

### 三种 `driver` 驱动模式
1. **`"acp"`（零代码 ACP 协议直连）**：无需编写任何 `.mjs` 代码（忽略 `entry`），宿主直接复用内置标准 ACP JSON-RPC 驱动，以 `defaultCommand` + `defaultArgs` 启动并注册为独立引擎选项。
2. **`"pty"`（零代码持久终端模式）**：无需编写任何 `.mjs` 代码，固定 `supportsStructured: false, supportsPty: true`，新建会话时直接按 `defaultCommand` + `defaultArgs` 拉起受管持久终端。
3. **`"custom"`（代码自定义解析模式，缺省默认值）**：校验 `entry`（默认 `"./index.mjs"`，归一化解析后必须严格位于当前插件目录内部，严禁 `..` 路径穿越或软链接越界），静态兼容门禁通过后动态 `import()` 并调用导出的 `createAdapter(ctx)`。

---

## 4. `<Major>.<Minor>` 双向版本兼容门禁与向前兼容铁律

### 4.1 双向版本判定矩阵（当前宿主 `ADAPTER_API_VERSION = "1.0"`）

设宿主当前契约版本为 `Major_H.Minor_H`（当前为 `"1.0"`，最低兼容大版本 `MinMajor_H = 1`），宿主软件版本为 `HOST_VERSION`：

| 前置检查条件（均在 `import()` 前静态执行） | 拒载原因码 (`AgentPluginRejectReason`) | 加载动作 | 面向用户的标准诊断与升级提示 |
| :--- | :--- | :---: | :--- |
| `adapter.json` JSON 损坏、必填字段缺失、`id` 非法或与内置/已加载 `id` 冲突、`entry` 路径越界或文件缺失 | `invalid_manifest` | ❌ 拒载 | `未加载：清单配置无效（<具体字段错误>）` |
| `PluginMajor < MinMajor_H` | `incompatible_plugin_too_old` | ❌ 拒载 | `未加载：插件版本过旧（插件 API v<P>，当前 Harbors 需要 API v<MinMajor_H>.0+），请升级该 Adapter 插件` |
| `PluginMajor > Major_H` 或 `(PluginMajor === Major_H && PluginMinor > Minor_H)` 或 `minHarborVersion > HOST_VERSION` | `incompatible_host_too_old` | ❌ 拒载 | `未加载：当前 Harbors 版本过旧（插件需要 API v<P> / Harbors >= <min>，当前为 API v<H>），请升级 Harbors` |
| `PluginMajor === Major_H && PluginMinor <= Minor_H`（且满足 `minHarborVersion`） | —（放行初始化） | ✅ 加载 | 若动态 `import()` 或 `createAdapter(ctx)` 运行期抛错，捕获隔离为 `load_error` 并展示堆栈摘要，绝不中断守护进程 |

### 4.2 向前兼容 5 条工程铁律（确保 `1.0` 插件在未来 `1.x` 宿主永久免改可用）

1. **零宿主内部包依赖（Zero-Host-Import）**：外部插件严禁 `import '@harbor/*'` 内部包（外部目录脱离仓库 `node_modules` 会直接解析失败）；宿主统一通过 `createAdapter(ctx: AdapterHostContext)` 注入稳定辅助工具包：
   ```ts
   export interface AdapterHostContext {
     readonly apiVersion: string // 当前 "1.0"
     readonly harborVersion: string
     readonly pluginDir: string
     createJsonlLineReader(onLine: (parsed: unknown) => void, onParseError?: (rawLine: string, err: unknown) => void): (chunk: Buffer | string) => void
     readonly logger: {
       info(msg: string): void
       warn(msg: string): void
       error(msg: string): void
     }
   }
   ```
   *(注：不接收参数的旧版 `createAdapter()` 天然兼容。)*
2. **同 `Major` 次版本只增不删、新增全可选**：`1.1`、`1.2` 等后续次版本在 `adapter.json`、`IAgentAdapter` 或 `AdapterHostContext` 上新增的任何字段与钩子方法一律为 Optional，宿主调用前判空并提供安全默认降级（如仅当声明 `supportsResume: true` 才传递外部续聊 ID；仅声明 `supportsConfig: true` 才允许休眠期改配置唤醒，详见[会话生命周期](../../adr/ADR-0008-session-lifecycle.md)）。
3. **宿主入参宽进、插件出参边界消毒**：传给 `spawnStructured(options)` 的入参在 `1.x` 周期内保持既有字段名与语义不变；插件发出的 `AgentEvent` 在进入 `event-bridge` 前由宿主执行归一化消毒，忽略未知扩展字段，非法事件仅降级为单会话错误而不崩溃 `daemon`。
4. **双关分离（插件契约加载 vs CLI 二进制探测）**：即使本机尚未安装对应的第三方 CLI（如 `cursor-agent` 不在 `PATH` 中），只要 `adapter.json` 兼容，`agent.catalog` / `agent.plugins` 仍正常加载该 Adapter 并标记 `installed: false` + 透出 `installHint`，明确区分“插件本身版本不兼容未加载”与“插件已就绪但本机未装对应 CLI 工具”。
5. **非破坏性双轨 RPC**：保持 `agent.catalog` 返回 `AgentCatalogEntry[]` 数组结构不变以兼容既有调用方与跨机旧节点；通过 `agent.plugins` RPC 返回 `{ catalog, rejected, agentsDir, linkedDirs, hostApiVersion, harborVersion, canManageLocal }`，驱动设置中心「Agent 适配器」页与引擎选择下拉框底部的禁用升级提示项。

---

## 5. 代码模式最小可用文件夹包示例

目录结构：`~/.harbor/config/agents/my-jsonl-agent/`

1. **`adapter.json`**：
```json
{
  "id": "my-jsonl-agent",
  "displayName": "My JSONL Agent",
  "version": "0.1.0",
  "adapterApiVersion": "1.0",
  "description": "Custom JSONL streaming CLI agent",
  "driver": "custom",
  "entry": "./index.mjs",
  "defaultCommand": "my-agent",
  "supportsStructured": true,
  "supportsPty": true,
  "installHint": "npm install -g my-agent-cli",
  "upgradeHint": "cd ~/.harbor/config/agents/my-jsonl-agent && git pull"
}
```

2. **`index.mjs`**（零外部 `@harbor/*` 导入，直接使用宿主注入的 `ctx`）：
```js
import { spawn } from 'node:child_process'

export function createAdapter(ctx) {
  return {
    async spawnStructured(options) {
      const bin = options.commandOverride ?? 'my-agent'
      const child = spawn(bin, ['--json'], {
        cwd: options.cwd,
        env: { ...process.env, ...options.env },
        stdio: ['pipe', 'pipe', 'pipe']
      })

      let seq = 0
      const emit = (event) => options.onEvent({ ...event, sessionId: options.sessionId, seq: ++seq, timestamp: new Date().toISOString() })
      const feedLine = ctx.createJsonlLineReader((msg) => {
        if (msg && typeof msg === 'object' && msg.type === 'text') {
          emit({ type: 'assistant.delta', text: String(msg.delta ?? '') })
        }
      })
      child.stdout.on('data', feedLine)
      child.on('error', (err) => ctx.logger.warn(`spawn failed: ${err.message}`))

      return {
        ok: true,
        value: {
          async sendTurn(prompt) {
            child.stdin.write(JSON.stringify({ prompt }) + '\n')
            return { ok: true, value: undefined }
          },
          async approve() {
            return { ok: true, value: undefined }
          },
          async dispose() {
            child.kill('SIGTERM')
          }
        }
      }
    }
  }
}
```

---

## 6. CLI 脚手架与管理闭环 (`harbor agent`)

开发者与用户无需手工拼写 JSON 或重启后台服务，直接通过 `harbor agent` 子命令完成全生命周期操作：

- `harbor agent init <dir> [--driver custom|acp|pty] [--id <slug>]`：一键生成带标准 `adapter.json` 与示例入口的文件夹模板；
- `harbor agent validate <dir> [--json]`：在本地执行静态清单 Schema 校验、`<Major>.<Minor>` 双向版本比对、入口 `createAdapter(ctx)` 试初始化与 `defaultCommand` 可执行文件探测；
- `harbor agent install <dir> [--link]`：校验通过后拷入 `$HARBOR_HOME/config/agents/<id>/`（加 `--link` 则原地写入 `agent-links.json` 免拷贝挂载开发目录），若守护进程在线则即时触发热加载；
- `harbor agent uninstall <id>`：移除受管插件目录或取消 `agent-links.json` 中的开发目录链接并即时热卸载；
- `harbor agent plugins [--reload] [--json]`：列出当前已加载适配器及所有被拒载插件的精确原因与 `upgradeHint` 升级指引。

---

## 7. 模型选择、订阅余量与自定义二进制探测扩展能力

1. **模型与推理强度选择 (`modelInput`)**：
   - 清单可将 `modelInput` 声明为 `'text'` 或 `'catalog'`（省略则不展示模型输入）；
   - `'catalog'` 模式需在适配器上实现 `listModels(): Promise<readonly { name: string; levels: readonly string[] }[]>`；接口仅暴露模型名称与推理强度标识，严禁返回凭据或完整配置。详见[插件与模块边界规范](../../architecture/plugin-boundaries.md)。
2. **订阅余量查询与自定义二进制探测 (`getQuota` / `resolveBinary`)**：
   - 在清单中声明 `supportsQuota: true` 与 `quotaMode: 'active' | 'passive' | 'both'`，即可通过可选方法 `getQuota(options?)` 或结构化事件流中的 `{ type: 'quota.updated', snapshot }` 接入工作台「订阅余量」弹层（严禁携带 `accountId`、邮箱、Token 等敏感凭据）；
   - 若 CLI 默认安装路径不在常规 `PATH` 中，可在适配器上实现可选方法 `resolveBinary(env)`，由 `agent.catalog` / `agent.plugins` 与会话启动期共用。
