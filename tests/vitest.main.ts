import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { defineConfig } from 'vitest/config'
import { mainPatterns } from './main-patterns.mjs'
import { shared } from '../vitest.config.js'

const sources = [
  ...[
    'retry',
    'standby',
    'bridge-policy',
    'boot-drafts',
    'boot-cache',
    'boot-channel',
    'port',
    'boot',
    'boot-loader',
    'boot-controls'
  ].map((name) => 'frontend/protocol-client/internal/' + name + '.ts'),
  'server/nodes/internal/delta-batch.ts',
  'contracts/wire/internal/host-origin.ts',
  'contracts/wire/internal/relay-codec.ts',
  'contracts/wire/internal/direct.ts',
  'contracts/wire/internal/continuity.ts',
  'contracts/wire/internal/workbench-assets.ts',
  'server/nodes/internal/direct-mdns.ts',
  'server/nodes/internal/direct-network.ts',
  'server/nodes/internal/direct-host.ts',
  'server/nodes/internal/workbench.ts',
  'server/rpc-dispatcher/internal/management-view.ts',
  'server/rpc-dispatcher/internal/workbench-reads.ts',
  'frontend/protocol-client/internal/direct-browser.ts',
  'server/auth/internal/auth.ts',
  'frontend/state-connection/internal/lan-connection.ts',
  'frontend/protocol-client/internal/host.ts',
  'core/workspace/internal/directories.ts',
  'server/rpc-dispatcher/internal/terminal-control.ts',
  'agent-adapters/event-normalizer/internal/line-parser.ts',
  'frontend/protocol-client/internal/session-reply.ts',
  'frontend/app-shell/internal/session-sync.ts',
  'core/storage/internal/event-index.ts',
  'frontend/state-agents/internal/history-projection.ts',
  'server/bootstrap/internal/bot-sync.ts',
  'core/worker/internal/outbox.ts',
  'core/task/internal/local-target.ts',
  'core/task/internal/domain.ts',
  'core/task/internal/record.ts'
]

for (const source of sources) {
  if (!existsSync(source)) throw new Error(`Missing main flow source: ${source}`)
}

export default defineConfig({
  ...shared,
  // Workspace package exports normally require a backend build.
  resolve: {
    alias: {
      '@harbor/contracts': resolve('contracts/index.ts'),
      '@harbor/core': resolve('core/index.ts'),
      '@harbor/agent-adapters': resolve('agent-adapters/index.ts'),
      '@harbor/hub': resolve('hub/index.ts'),
      '@harbor/pty': resolve('pty/index.ts')
    }
  },
  test: {
    ...shared.test,
    include: mainPatterns,
    coverage: {
      enabled: true,
      provider: 'istanbul',
      include: sources,
      all: true,
      reporter: ['text', 'json', 'json-summary'],
      thresholds: { perFile: true, lines: 100, branches: 100 }
    }
  }
})
