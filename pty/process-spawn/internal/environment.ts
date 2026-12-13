// The child renders into Harbors' xterm.js, not the daemon's launcher (often
// TERM=dumb when started by a service). A caller may still request a specific
// terminal type, and unrelated environment preferences such as NO_COLOR survive.
export function terminalEnvironment(overrides?: Readonly<Record<string, string>>): NodeJS.ProcessEnv {
  return {
    ...process.env,
    ...overrides,
    TERM: overrides?.TERM || 'xterm-256color',
    COLORTERM: overrides?.COLORTERM || 'truecolor'
  }
}
