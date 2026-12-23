import { constants } from 'node:fs'
import { open, readdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

// Only inspect the current child’s recent boot log. Never expose log text to clients.
export async function tokenRefreshNetworkFailure(pid: number, started: number): Promise<boolean> {
  if (pid <= 0) return false
  const dir = join(homedir(), '.gemini', 'antigravity-cli', 'log')
  try {
    const name = (await readdir(dir, { withFileTypes: true }))
      .filter(entry => entry.isFile() && /^acp-server-\d{8}_\d{6}-\d+\.log$/.test(entry.name) &&
        entry.name.endsWith('-' + pid + '.log'))
      .map(entry => entry.name).sort().pop()
    if (!name) return false
    const file = await open(join(dir, name), constants.O_RDONLY | constants.O_NOFOLLOW)
    try {
      const stat = await file.stat()
      if (!stat.isFile() || stat.mtimeMs < started - 2000) return false
      const buffer = Buffer.alloc(65536)
      const { bytesRead } = await file.read(buffer, 0, buffer.length, Math.max(0, stat.size - buffer.length))
      const logs = buffer.toString('utf8', 0, bytesRead)
      return logs.lastIndexOf('token refresh failed due to network error') > logs.lastIndexOf('token refreshed, new expiry')
    } finally { await file.close() }
  } catch { return false }
}
