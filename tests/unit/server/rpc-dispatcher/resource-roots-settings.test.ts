import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { FULL_DEVICE_CAPABILITIES, RPC_METHOD, type DefaultsRow } from '@harbor/contracts'
import { createSqliteStorage } from '../../../../core/storage/index.js'
import { createEventBus } from '../../../../core/event-bus/index.js'
import { createRpcDispatcher, type DispatcherConnection } from '../../../../server/rpc-dispatcher/index.js'

function createConn(overrides: Partial<DispatcherConnection> = {}): DispatcherConnection {
  return {
    id: 'conn-1',
    transport: 'ws',
    clientKind: 'frontend',
    capabilities: [],
    sendFrame: () => true,
    sendEvent: () => true,
    sendPtyData: () => true,
    close: () => {},
    ...overrides
  }
}

it('persists normalized global resourceRoots, rejects invalid or bot-scoped roots, and blocks untrusted remote devices', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hb-settings-roots-'))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  const dbPath = join(dir, 'state.db')
  const storage = createSqliteStorage(dbPath)
  onTestFinished(() => storage.close())
  const eventBus = createEventBus()

  const dispatcher = createRpcDispatcher({
    defaults: storage.defaults,
    eventBus,
    ptyRuntime: {
      onData: () => () => {},
      listSessionIds: () => [],
      resume: () => {}
    } as never,
    workspaceService: { list: () => [] } as never,
    sessionService: { listSessions: () => [], getSession: () => undefined } as never,
    agentSupervisor: { catalog: async () => [] } as never,
    botService: { get: (id: string) => (id === 'bot-1' ? { botId: 'bot-1', safetyMode: 'inherit' } : undefined) } as never,
    getMetadata: () => ({ pid: 1, bootId: 'b', protocolVersion: 1, socketPath: '', wsUrl: '', startedAtMs: 0 }),
    onShutdown: () => {}
  })

  const localUi = createConn()
  const remoteUntrusted = createConn({
    id: 'remote-1',
    clientKind: 'remote',
    deviceId: 'dev-1',
    fullTrust: false,
    deviceCapabilities: FULL_DEVICE_CAPABILITIES
  })

  // 1. Save valid global resourceRoots (trims & deduplicates)
  const saveRes = await dispatcher.handler.onRpcRequest(localUi, {
    id: 's1',
    method: RPC_METHOD.SETTINGS_SAVE,
    params: {
      scope: 'global',
      id: '',
      version: 0,
      values: { resourceRoots: ['  ~/Documents/assets  ', '/Volumes/Media', '~/Documents/assets'] }
    }
  })
  expect(saveRes.error).toBeUndefined()
  const savedRow = saveRes.result as DefaultsRow
  expect(savedRow.version).toBe(1)
  expect(savedRow.values.resourceRoots).toEqual(['~/Documents/assets', '/Volumes/Media'])

  // 2. Persisted in SQLite and returned by settings.read
  const readRes = await dispatcher.handler.onRpcRequest(localUi, {
    id: 'r1',
    method: RPC_METHOD.SETTINGS_READ,
    params: {}
  })
  expect(readRes.error).toBeUndefined()
  const rows = (readRes.result as { rows: DefaultsRow[] }).rows
  expect(rows.find((r) => r.scope === 'global')?.values.resourceRoots).toEqual(['~/Documents/assets', '/Volumes/Media'])

  // 3. Reject relative paths
  const badPath = await dispatcher.handler.onRpcRequest(localUi, {
    id: 's2',
    method: RPC_METHOD.SETTINGS_SAVE,
    params: {
      scope: 'global',
      id: '',
      version: 1,
      values: { resourceRoots: ['relative/path'] }
    }
  })
  expect(badPath.error?.code).toBe('INVALID_ARGUMENT')

  for (const path of ['/', '/tmp/..', 'C:\\']) {
    const root = await dispatcher.handler.onRpcRequest(localUi, {
      id: 'root', method: RPC_METHOD.SETTINGS_SAVE,
      params: { scope: 'global', id: '', version: 1, values: { resourceRoots: [path] } }
    })
    expect(root.error?.code).toBe('INVALID_ARGUMENT')
  }

  // 4. Reject bot-scoped resourceRoots
  const botScope = await dispatcher.handler.onRpcRequest(localUi, {
    id: 's3',
    method: RPC_METHOD.SETTINGS_SAVE,
    params: {
      scope: 'bot',
      id: 'bot-1',
      version: 0,
      values: { resourceRoots: ['/tmp/extra'] }
    }
  })
  expect(botScope.error?.code).toBe('INVALID_ARGUMENT')

  // 5. Reject non-fullTrust remote device modifying resourceRoots
  const remoteAttempt = await dispatcher.handler.onRpcRequest(remoteUntrusted, {
    id: 's4',
    method: RPC_METHOD.SETTINGS_SAVE,
    params: {
      scope: 'global',
      id: '',
      version: 1,
      values: { resourceRoots: ['/etc'] }
    }
  })
  expect(remoteAttempt.error?.code).toBe('UNAUTHORIZED')

  // 6. Clearing all roots removes the property cleanly
  const clearRes = await dispatcher.handler.onRpcRequest(localUi, {
    id: 's5',
    method: RPC_METHOD.SETTINGS_SAVE,
    params: {
      scope: 'global',
      id: '',
      version: 1,
      values: { resourceRoots: [] }
    }
  })
  expect(clearRes.error).toBeUndefined()
  expect((clearRes.result as DefaultsRow).values.resourceRoots).toBeUndefined()
})
