import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { defineConfig } from 'vitest/config'
import { shared } from '../vitest.config.js'

const sources = [
  'server/auth/internal/auth.ts',
  'frontend/app-shell/internal/lan-connection.ts',
  'frontend/protocol-client/internal/host.ts',
  'core/workspace/internal/directories.ts',
  'server/rpc-dispatcher/internal/terminal-control.ts',
  'agent-adapters/event-normalizer/internal/line-parser.ts',
  'frontend/protocol-client/internal/session-reply.ts',
  'frontend/app-shell/internal/session-sync.ts',
  'core/session/internal/interactions.ts',
  'core/storage/internal/event-index.ts',
  'frontend/state-agents/internal/history-projection.ts',
  'server/bootstrap/internal/bot-sync.ts',
  'core/worker/internal/outbox.ts',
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
      '@harbor/pty': resolve('pty/index.ts')
    }
  },
  test: {
    ...shared.test,
    include: [
      'tests/unit/server/{auth/*,bootstrap/bot-sync,rpc-dispatcher/terminal-control}.test.ts',
      'tests/unit/agent-adapters/event-normalizer/line-parser.test.ts',
      'tests/unit/frontend/{app-shell/lan-connection,app-shell/session-sync,protocol-client/host,state-agents/*}.test.ts',
      'tests/unit/core/{workspace/directories,session/interactions,storage/*,worker/*,linked-work/service,task/*}.test.ts'
    ],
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
