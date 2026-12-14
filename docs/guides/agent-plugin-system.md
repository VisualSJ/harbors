# Dynamic Agent Plugin System

Harbors supports a dynamic, pluggable agent adapter architecture so any CLI coding agent can be added without modifying core daemon code or rebuilding Harbors.

---

## 1. Built-in Adapters & Ordering

The daemon boots with five built-in adapters registered in priority order:

| Order | `kind` | Display Name | Default Binary | Structured | PTY |
| :--- | :--- | :--- | :--- | :---: | :---: |
| 1 | `antigravity` | Antigravity (agy) | `agy` | Yes (`stream-json`) | Yes |
| 2 | `codex` | Codex CLI | `codex` | Yes (`codex exec --json`) | Yes |
| 3 | `claude` | Claude Code | `claude` | Yes (`stream-json`) | Yes |
| 4 | `acp` | ACP Agent | `acp` | Yes (ACP JSON-RPC) | Yes |
| 5 | `generic` | Generic CLI (PTY) | `sh` | No | Yes |

---

## 2. Plugin Contract (`AgentAdapterPlugin` v1)

A dynamic plugin is an ES module (`.mjs` or `.js`) that exports a plugin descriptor as its `default` export (or named `plugin` export) matching `AgentAdapterPlugin` from `@harbor/contracts`:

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

Declare resume support only when the adapter consumes the external session ID and resumes the same conversation. Set interrupt support only when an empty interrupt cancels the current turn. Config support permits waking a dormant process for an explicit configuration change. See [session lifecycle](../adr/ADR-0008-session-lifecycle.md).

When Harbors loads a plugin:
1. It validates `apiVersion === 1`, all required `manifest` fields (`kind`, `displayName`, `description`, `defaultCommand`, `supportsStructured`, `supportsPty`), and `typeof createAdapter === 'function'`.
2. It calls `createAdapter()` and stamps `source: 'plugin'` onto the resulting adapter's `manifest`.
3. Per-file errors are isolated: a malformed or crashing plugin logs a warning to stderr and is skipped without interrupting daemon startup or other plugins.

---

## 3. Auto-Discovery (`~/.harbor/config/agents/`)

During daemon boot (`server/bootstrap`), Harbors ensures `$HARBOR_HOME/config/agents` (default `~/.harbor/config/agents`) exists and calls `loadAgentPluginsIntoRegistry(agentRegistry, paths.agentsConfigDir)`:

- Scans `*.mjs` and `*.js` files in lexicographical order.
- Ignores dotfiles (`.foo.mjs`), directories, and test files (`*.test.js` / `*.test.mjs`).
- Registers each valid plugin into the live `IAgentRegistry`. A plugin may also override an existing `kind` if desired.

---

## 4. Runtime Registry API (`register` / `unregister`)

`IAgentRegistry` exposes runtime mutation and inspection methods:

- `registry.register(adapter)` — registers or replaces an `IAgentAdapter` by `adapter.kind`.
- `registry.unregister(kind)` — removes an adapter at runtime (returns `true` if removed).
- `registry.listKinds()` / `registry.listManifests()` — lists active adapter kinds and manifests.
- `await registry.catalog()` — probes availability of every registered adapter's `defaultCommand` in parallel and returns `AgentCatalogEntry[]`.

---

## 5. Live Discovery via `agent.catalog` RPC

Clients (CLI and Web UI) query available agents over JSON-RPC using `agent.catalog`:

- Invokes `agentSupervisor.catalog()` → `agentRegistry.catalog()`.
- Probes each adapter's `manifest.defaultCommand` via `probeExecutableOnPath(command)`:
  - If `command` is an absolute/relative path, verifies it is an executable regular file (`X_OK`).
  - Otherwise searches `process.env.PATH` plus standard user bin directories (`~/.local/bin`, `/opt/homebrew/bin`, `/usr/local/bin`).
- Returns each `AgentAdapterManifest` augmented with `installed: boolean` and `resolvedBinaryPath: string | null`.

---

## 6. Copy-Pasteable Example Plugin

Save this file to `~/.harbor/config/agents/aider.mjs` and restart the Harbor daemon:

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

## Model selection

Structured adapters may declare `manifest.modelInput` as `text` or `catalog`. For catalog mode implement `listModels(): Promise<readonly { name: string; levels: readonly string[] }[]>` on the adapter. Omit the capability for adapters without model selection. Only names and effort identifiers are exposed. See [plugin boundaries](plugin-boundaries.md).
