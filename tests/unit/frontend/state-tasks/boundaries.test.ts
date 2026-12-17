import { expect, it } from 'vitest'

// The shell already uses the protocol client for connections. Import rules
// alone cannot detect task operations moving back into that layer.
it('keeps task RPC calls in state-tasks and chat selectors out of task styles', () => {
  const sources = import.meta.glob<string>([
    '../../../../frontend/app-shell/internal/**/*.{ts,tsx}',
    '../../../../frontend/feature-task/internal/**/*.css'
  ], { query: '?raw', import: 'default', eager: true })
  expect(Object.keys(sources).length).toBeGreaterThan(0)
  for (const [path, text] of Object.entries(sources)) {
    if (path.endsWith('.css')) expect(text, path).not.toMatch(/\.hb-chat|\.hb-md\b/)
    else expect(text, path).not.toMatch(/\bTASK_[A-Z_]+\b|['"]task\.(list|change|context|asset|material)['"]/)
  }
})
