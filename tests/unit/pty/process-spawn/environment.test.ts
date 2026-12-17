import { afterEach, expect, it, vi } from 'vitest'
import { terminalEnvironment } from '../../../../pty/process-spawn/internal/environment.js'

afterEach(() => { vi.unstubAllEnvs() })

it('advertises the xterm renderer independently of the launcher, while respecting explicit choices', () => {
  vi.stubEnv('TERM', 'dumb')
  vi.stubEnv('COLORTERM', 'inherited')
  vi.stubEnv('NO_COLOR', '1')
  expect(terminalEnvironment()).toMatchObject({
    TERM: 'xterm-256color', COLORTERM: 'truecolor', NO_COLOR: '1'
  })
  expect(terminalEnvironment({ TERM: 'vt100', COLORTERM: 'custom' })).toMatchObject({
    TERM: 'vt100', COLORTERM: 'custom'
  })
  expect(process.env.TERM).toBe('dumb')
})
