import { defineConfig } from 'vitest/config'

export const shared = {
  esbuild: { jsx: 'automatic' as const },
  test: {
    allowOnly: false,
    testTimeout: 15000,
    hookTimeout: 15000,
    maxWorkers: 3,
    minWorkers: 1
  }
}

// The real Python PTY has a three-second startup deadline. Start it before
// the daemon and multi-host suites compete for process launch resources.
const pty = 'tests/module/pty/session-runtime/session-runtime.test.ts'

// Keep colocated tests discoverable. Route process, service and storage suites
// before assigning the remaining files by environment.
const integration = [
  'tests/unit/{cli,pty,scripts,server}/**/*.test.{ts,tsx}',
  'tests/unit/agent-adapters/**/*.test.ts',
  'tests/unit/core/{storage,agent-supervisor,workspace}/**/*.test.ts',
  'tests/unit/frontend/workbench/session-reconnect.test.tsx'
]
const component = 'tests/{unit,module}/frontend/**/*.test.tsx'

export default defineConfig({
  ...shared,
  test: {
    ...shared.test,
    projects: [
      { extends: true, test: { name: 'pty', include: [pty] } },
      {
        extends: true,
        test: {
          name: 'unit',
          sequence: { groupOrder: 1 },
          include: ['tests/unit/**/*.test.{ts,tsx}'],
          exclude: [...integration, component]
        }
      },
      {
        extends: true,
        test: {
          name: 'component', sequence: { groupOrder: 1 },
          include: [component], exclude: integration
        }
      },
      {
        extends: true,
        test: {
          name: 'integration', sequence: { groupOrder: 1 },
          include: [...integration, 'tests/module/**/*.test.{ts,tsx}'], exclude: [pty, 'tests/module/frontend/**/*.test.tsx']
        }
      },
      {
        extends: true,
        test: {
          name: 'e2e', sequence: { groupOrder: 2 },
          include: ['tests/e2e/**/*.test.ts']
        }
      },
      {
        extends: true,
        test: {
          name: 'security',
          sequence: { groupOrder: 1 },
          include: ['tests/security/**/*.test.{ts,tsx}']
        }
      }
    ]
  }
})
