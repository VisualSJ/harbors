// Discovery and resume must both bind a specific CLI thread UUID rather than a mutable name.
export function isCodexThreadId(id: string): boolean {
  return /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id)
}
