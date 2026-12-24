import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { connectRpcClient, type HarborRpcClient } from '../../cli/rpc-client/index.js'
import { startHarborDaemon } from '../../server/index.js'
import { nativeEsmImport } from '../unit/agent-adapters/plugin-loader/native-esm-import.js'

async function startHost(harborHome: string, cleanup: Set<() => Promise<void>>) {
  const daemon = await startHarborDaemon({
    harborHome,
    wsHost: '127.0.0.1',
    wsPort: 0,
    nodeLoopbackOnly: true,
    pluginImportModule: nativeEsmImport
  })
  let client: HarborRpcClient | undefined
  async function close() {
    if (!cleanup.delete(close)) return
    try { await client?.close() } finally { await daemon.shutdown() }
  }
  cleanup.add(close)
  const connection = await connectRpcClient({ harborHome, autoStart: false })
  if (!connection.ok) throw Error(connection.error.message)
  const rpc = connection.value
  client = rpc
  async function call<T>(method: string, params?: unknown) {
    const res = await rpc.call<T>(method, params)
    if (!res.ok) throw Object.assign(new Error(res.error.message), { code: res.error.code })
    return res.value
  }
  return { harborHome, daemon, rpc, call, close }
}

export type BootHost = (home: string) => ReturnType<typeof startHost>

export async function withTestHosts(prefix: string, run: (root: string, boot: BootHost) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), prefix))
  const cleanup = new Set<() => Promise<void>>()
  let failed = false
  try {
    await run(root, home => startHost(home, cleanup))
  } catch (error) {
    failed = true
    throw error
  } finally {
    const results = await Promise.allSettled([...cleanup].map(close => close()))
    const cleanupErrors = results
      .filter((result): result is PromiseRejectedResult => result.status === 'rejected')
      .map(result => result.reason)
    try {
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    } catch (rmError) {
      cleanupErrors.push(rmError)
    }
    if (cleanupErrors.length > 0) {
      if (!failed) {
        throw cleanupErrors.length === 1
          ? cleanupErrors[0]
          : new AggregateError(cleanupErrors, 'Failed to clean up test hosts')
      }
      console.error('[daemon-harness] Cleanup failed after test error:', cleanupErrors)
    }
  }
}
