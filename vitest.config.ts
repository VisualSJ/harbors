import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    environment: 'node',
    include: [
      'contracts/**/__tests__/**/*.test.ts',
      'pty/**/__tests__/**/*.test.ts',
      'agent-adapters/**/__tests__/**/*.test.ts',
      'core/**/__tests__/**/*.test.ts',
      'server/**/__tests__/**/*.test.ts',
      'cli/**/__tests__/**/*.test.ts',
      'frontend/**/__tests__/**/*.test.{ts,tsx}',
      'tests/e2e/**/*.test.ts'
    ],
    testTimeout: 15000,
    hookTimeout: 15000
  }
})
