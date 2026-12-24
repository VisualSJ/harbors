const { readdirSync } = require('node:fs')
const { join } = require('node:path')

const coreLevels = [
  ['event-bus', 'storage'],
  ['workspace', 'session'],
  ['agent-supervisor', 'worker'],
  ['bot']
]
const registered = new Set([...coreLevels.flat(), 'task', 'evolution'])
for (const entry of readdirSync(join(__dirname, 'core'), { withFileTypes: true })) {
  if (entry.isDirectory() && !['dist', 'dist-types', 'node_modules'].includes(entry.name) &&
      !registered.has(entry.name)) throw Error('Unregistered core module: ' + entry.name)
}

/** @type {import('dependency-cruiser').IConfiguration} */
module.exports = {
  forbidden: [
    {
      name: 'no-unresolved',
      severity: 'error',
      from: {},
      to: { couldNotResolve: true }
    },

    // 1. 全仓禁止任何循环依赖
    {
      name: 'no-circular',
      severity: 'error',
      comment: 'Circular dependencies are strictly forbidden across all layers and modules.',
      from: {},
      to: { circular: true }
    },

    {
      name: 'production-no-tests',
      severity: 'error',
      from: { path: '^(contracts|pty|agent-adapters|hub|core|server|cli|frontend)/' },
      to: { path: '^tests/' }
    },
    {
      name: 'harness-no-fixtures',
      severity: 'error',
      from: { path: '^tests/.*[-/]harness[.]tsx?$' },
      to: { path: '^tests/.*[-/]fixture[.]tsx?$' }
    },
    {
      name: 'helpers-no-test-cases',
      severity: 'error',
      from: { path: '^tests/.*[-/](harness|fixture)[.]tsx?$' },
      to: { path: '^tests/.*[.]test[.]tsx?$' }
    },

    // 2. 禁止跨模块穿透 internal/ 私有目录
    {
      name: 'no-deep-internal-import',
      severity: 'error',
      comment: 'Modules may only be imported through their public index.ts barrel, never internal/.',
      from: { path: '^([^/]+/[^/]+)/', pathNot: '^tests/' },
      to: { path: '^[^/]+/[^/]+/internal/', pathNot: '^$1/' }
    },

    // 3. 顶层契约层零内部依赖
    {
      name: 'contracts-zero-layer-deps',
      severity: 'error',
      comment: 'contracts/ must not depend on any other top-level layer.',
      from: { path: '^contracts/' },
      to: { path: '^(pty|agent-adapters|hub|core|server|cli|frontend)/' }
    },

    // 4. 顶层物理隔离：pty / agent-adapters / hub / core / cli / frontend 互不引用且不引用 server
    {
      name: 'isolated-layers-only-contracts',
      severity: 'error',
      comment: 'pty, agent-adapters, hub, core, cli, and frontend must never import each other or server.',
      from: { path: '^(pty|agent-adapters|hub|core|cli|frontend)/' },
      to: {
        path: '^(pty|agent-adapters|hub|core|server|cli|frontend)/',
        pathNot: '^$1/'
      }
    },

    // 4.1 hub/ 内部单向 DAG：3 个 Level 0 模块互相隔离，server 与 index 不反向依赖 cli.ts
    {
      name: 'hub-level0-isolated',
      severity: 'error',
      from: { path: '^hub/(auth-gate|router|web-host)/' },
      to: {
        path: '^hub/(auth-gate|router|web-host|server)/|^hub/cli\\.ts$',
        pathNot: '^hub/$1/'
      }
    },
    {
      name: 'hub-server-no-cli',
      severity: 'error',
      from: { path: '^hub/(server/|index\\.ts$)' },
      to: { path: '^hub/cli\\.ts$' }
    },

    // 5. server 严禁引用客户端层 (cli / frontend)
    {
      name: 'server-no-client-imports',
      severity: 'error',
      comment: 'server/ must not import cli/ or frontend/.',
      from: { path: '^server/' },
      to: { path: '^(cli|frontend)/' }
    },

    // 6. server 内部：只有 bootstrap/（唯一组合根）允许直接装配 agent-adapters/，process-host/ 允许使用 pty/ 进程启动原语
    {
      name: 'server-only-bootstrap-wires-adapters',
      severity: 'error',
      comment: 'Only server/bootstrap/ may import agent-adapters/.',
      from: { path: '^server/', pathNot: '^server/(bootstrap/|index\\.ts$)' },
      to: { path: '^agent-adapters/' }
    },
    {
      name: 'server-only-bootstrap-or-process-host-wires-pty',
      severity: 'error',
      comment: 'Only server/bootstrap/ or server/process-host/ may import pty/.',
      from: { path: '^server/', pathNot: '^server/(bootstrap/|process-host/|index\\.ts$)' },
      to: { path: '^pty/' }
    },

    // 7. contracts/ 内部单向 DAG
    {
      name: 'contracts-primitives-leaf',
      severity: 'error',
      from: { path: '^contracts/primitives/' },
      to: { path: '^contracts/(compat|events|ports|wire)/' }
    },
    {
      name: 'contracts-events-no-upward',
      severity: 'error',
      from: { path: '^contracts/events/' },
      to: { path: '^contracts/(ports|wire)/' }
    },
    {
      name: 'contracts-ports-wire-isolated',
      severity: 'error',
      from: { path: '^contracts/(ports|wire)/' },
      to: { path: '^contracts/(ports|wire)/', pathNot: '^contracts/$1/' }
    },
    {
      name: 'contracts-compat-isolated',
      severity: 'error',
      comment: 'contracts/compat/ must remain pure data and never depend on runtime/wire/events/ports modules.',
      from: { path: '^contracts/compat/' },
      to: { path: '^contracts/(primitives|events|ports|wire)/' }
    },

    // 8. pty/ 内部单向 DAG：4 个 Level 0 原子模块互不引用且不反向引用 session-runtime
    {
      name: 'pty-level0-isolated',
      severity: 'error',
      from: { path: '^pty/(process-spawn|foreground-probe|flow-control|vt-emulator)/' },
      to: {
        path: '^pty/(process-spawn|foreground-probe|flow-control|vt-emulator|session-runtime)/',
        pathNot: '^pty/$1/'
      }
    },

    // 9. agent-adapters/ 内部单向 DAG：Level 0 隔离、各 *-adapter/ 互相完全隔离
    {
      name: 'agents-level0-isolated',
      severity: 'error',
      from: { path: '^agent-adapters/(event-normalizer|process-detector|hook-bridge|plugin-loader)/' },
      to: {
        path: '^agent-adapters/([^/]+)/',
        pathNot: '^agent-adapters/$1/'
      }
    },
    {
      name: 'agents-adapters-isolated',
      severity: 'error',
      from: { path: '^agent-adapters/([^/]+-adapter)/' },
      to: {
        path: '^agent-adapters/(process-detector|hook-bridge|plugin-loader|adapter-registry|[^/]+-adapter)/',
        pathNot: '^agent-adapters/$1/'
      }
    },

    // 10. core/ 内部单向 DAG
    ...coreLevels.map((modules, level) => ({
      name: `core-level${level}-isolated`,
      severity: 'error',
      from: { path: `^core/(${modules.join('|')})/` },
      to: {
        path: `^core/(${coreLevels.slice(level).flat().join('|')})/`,
        pathNot: '^core/$1/'
      }
    })),

    {
      name: 'core-task-isolated',
      severity: 'error',
      from: { path: '^core/', pathNot: '^core/(task/|index\\.ts$)' },
      to: { path: '^core/task/' }
    },
    {
      name: 'task-no-orchestration-implementation',
      severity: 'error',
      from: { path: '^core/task/' },
      to: { path: '^core/(event-bus/|storage/|workspace/|session/|agent-supervisor/|bot/|worker/|evolution/|index\\.ts$)' }
    },
    {
      name: 'core-evolution-isolated',
      severity: 'error',
      from: { path: '^core/', pathNot: '^core/(evolution/|index\\.ts$)' },
      to: { path: '^core/evolution/' }
    },
    {
      name: 'evolution-no-core-implementation',
      severity: 'error',
      from: { path: '^core/evolution/' },
      to: { path: '^core/(event-bus/|storage/|workspace/|session/|agent-supervisor/|bot/|worker/|task/|index\\.ts$)' }
    },
    {
      name: 'orchestration-no-core-barrel',
      severity: 'error',
      from: { path: '^core/(bot|worker)/' },
      to: { path: '^core/index\\.ts$' }
    },
    {
      name: 'task-ui-no-orchestration-implementation',
      severity: 'error',
      from: { path: '^frontend/(feature-task|state-tasks)/' },
      to: { path: '^frontend/(feature-bot|state-bots)/' }
    },

    // 11. server/ 内部单向 DAG
    {
      name: 'server-level0-isolated',
      severity: 'error',
      from: { path: '^server/(auth|nodes|transport-common|socket-publisher)/' },
      to: {
        path: '^server/(auth|nodes|transport-common|socket-publisher|process-host|transport-unix|transport-ws|rpc-dispatcher|bootstrap)/',
        pathNot: '^server/$1/'
      }
    },
    {
      name: 'server-process-host-no-core',
      severity: 'error',
      comment: 'server/process-host is a thin process sidecar and must never depend on core/.',
      from: { path: '^server/process-host/' },
      to: { path: '^core/' }
    },
    {
      name: 'server-level1-isolated',
      severity: 'error',
      from: { path: '^server/(transport-unix|transport-ws|rpc-dispatcher|process-host)/' },
      to: {
        path: '^server/(transport-unix|transport-ws|rpc-dispatcher|process-host|bootstrap)/',
        pathNot: '^server/$1/'
      }
    },

    // 12. cli/ 内部单向 DAG
    {
      name: 'cli-daemon-launcher-leaf',
      severity: 'error',
      from: { path: '^cli/daemon-launcher/' },
      to: { path: '^cli/(rpc-client|cmd-[^/]+|entry)/' }
    },
    {
      name: 'cli-rpc-client-no-upward',
      severity: 'error',
      from: { path: '^cli/rpc-client/' },
      to: { path: '^cli/(cmd-[^/]+|entry)/' }
    },
    {
      name: 'cli-commands-isolated',
      severity: 'error',
      from: { path: '^cli/(cmd-[^/]+)/' },
      to: { path: '^cli/(cmd-[^/]+|entry)/', pathNot: '^cli/$1/' }
    },

    // 13. frontend/ 内部单向 DAG
    {
      name: 'frontend-release-host-only',
      severity: 'error',
      from: { path: '^frontend/[^/]+/', pathNot: '^frontend/plugin-runtime/' },
      to: { path: '^frontend/plugin-runtime/' }
    },
    {
      name: 'frontend-release-host-isolated',
      severity: 'error',
      from: { path: '^frontend/plugin-runtime/' },
      to: { path: '^frontend/', pathNot: '^frontend/(plugin-runtime|design-system|plugin-api|node_modules)/' }
    },
    {
      name: 'server-release-host-isolated',
      severity: 'error',
      from: { path: '^server/plugin-runtime/' },
      to: { path: '^(server|core)/', pathNot: '^server/(plugin-runtime|node_modules)/' }
    },
    {
      name: 'server-only-bootstrap-installs-plugins',
      severity: 'error',
      from: { path: '^server/', pathNot: '^server/(bootstrap|plugin-runtime)/' },
      to: { path: '^server/plugin-runtime/' }
    },
    {
      name: 'frontend-plugin-api-independent',
      severity: 'error',
      from: { path: '^frontend/plugin-api/' },
      to: { path: '^frontend/', pathNot: '^frontend/(plugin-api|design-system|node_modules)/' }
    },
    {
      name: 'frontend-agent-ui-independent',
      severity: 'error',
      from: { path: '^frontend/agent-ui/' },
      to: { path: '^frontend/', pathNot: '^frontend/(agent-ui|design-system|state-agents|node_modules)/' }
    },
    {
      name: 'frontend-shared-ui-no-upward',
      severity: 'error',
      from: { path: '^frontend/(design-system|protocol-client|state-[^/]+)/' },
      to: { path: '^frontend/(agent-ui|plugin-api)/' }
    },
    {
      name: 'frontend-markdown-presentation-only',
      severity: 'error',
      from: { path: '^frontend/markdown-renderer/' },
      to: { path: '^frontend/', pathNot: '^frontend/(markdown-renderer|design-system|node_modules)/' }
    },
    {
      name: 'frontend-task-composition-only',
      severity: 'error',
      from: { path: '^frontend/', pathNot: '^frontend/(main\\.tsx$|feature-task/|state-tasks/)' },
      to: { path: '^frontend/(feature-task|state-tasks)/' }
    },
    {
      name: 'frontend-markdown-consumers',
      severity: 'error',
      from: { path: '^frontend/', pathNot: '^frontend/(feature-[^/]+|markdown-renderer)/' },
      to: { path: '^frontend/markdown-renderer/' }
    },
    {
      name: 'frontend-no-composition-backdoor',
      severity: 'error',
      from: { path: '^frontend/[^/]+/' },
      to: { path: '^frontend/(index|main)\\.tsx?$' }
    },
    {
      name: 'frontend-workbench-isolated',
      severity: 'error',
      from: { path: '^frontend/workbench/' },
      to: { path: '^frontend/', pathNot: '^frontend/(workbench|plugin-api|design-system|node_modules)/' }
    },
    {
      name: 'frontend-only-shell-uses-workbench',
      severity: 'error',
      from: { path: '^frontend/[^/]+/', pathNot: '^frontend/(app-shell|workbench)/' },
      to: { path: '^frontend/workbench/' }
    },
    {
      name: 'frontend-level0-isolated',
      severity: 'error',
      from: { path: '^frontend/(design-system|protocol-client)/' },
      to: {
        path: '^frontend/(design-system|protocol-client|state-[^/]+|feature-[^/]+|app-shell)/',
        pathNot: '^frontend/$1/'
      }
    },
    {
      name: 'frontend-states-isolated',
      severity: 'error',
      from: { path: '^frontend/(state-[^/]+)/' },
      to: {
        path: '^frontend/(design-system|state-[^/]+|feature-[^/]+|app-shell)/',
        pathNot: '^frontend/$1/'
      }
    },
    {
      name: 'frontend-settings-framework-pure',
      severity: 'error',
      comment:
        'frontend/feature-settings/ must remain a pure settings framework depending only on design-system and plugin-api.',
      from: { path: '^frontend/feature-settings/' },
      to: {
        path: '^frontend/',
        pathNot: '^frontend/(feature-settings|design-system|plugin-api|node_modules)/'
      }
    },
    {
      name: 'frontend-shell-no-domain-features',
      severity: 'error',
      comment:
        'frontend/app-shell/ must not statically import any domain feature-* plugin (bot, agent, agent-chat, terminal, connection, developer, task); only feature-settings framework is allowed.',
      from: { path: '^frontend/app-shell/' },
      to: {
        path: '^frontend/feature-(agent|agent-chat|bot|connection|developer|task|terminal|[^/]+)/',
        pathNot: '^frontend/feature-settings/'
      }
    },
    {
      name: 'frontend-features-isolated',
      severity: 'error',
      from: { path: '^frontend/(feature-[^/]+)/' },
      to: {
        path: '^frontend/(protocol-client|feature-[^/]+|app-shell)/',
        pathNot: '^frontend/$1/'
      }
    },
    {
      name: 'frontend-only-design-system-imports-ui-framework',
      severity: 'error',
      comment:
        'Only frontend/design-system/ may import radix-ui or lucide-react; feature modules must compose primitives from frontend/design-system/.',
      from: { path: '^frontend/', pathNot: '^frontend/design-system/' },
      to: { path: '(^|/)(radix-ui|lucide-react)(/|$)' }
    }
  ],
  options: {
    doNotFollow: {
      path: 'node_modules'
    },
    exclude: {
      path: '(^|/)dist(-types)?(/|$)|__tests__'
    },
    tsPreCompilationDeps: true,
    tsConfig: {
      fileName: 'tsconfig.arch.json'
    },
    enhancedResolveOptions: {
      exportsFields: ['exports'],
      conditionNames: ['types', 'import', 'default']
    }
  }
}
