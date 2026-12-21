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
const pty = 'tests/unit/pty/session-runtime/session-runtime.test.ts'

export default defineConfig({
  ...shared,
  test: {
    ...shared.test,
    projects: [
      { extends: true, test: { name: 'pty', include: [pty] } },
      {
        extends: true,
        test: {
          name: 'regression',
          sequence: { groupOrder: 1 },
          include: ['tests/unit/**/*.test.{ts,tsx}', 'tests/e2e/**/*.test.ts'],
          exclude: [pty]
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
