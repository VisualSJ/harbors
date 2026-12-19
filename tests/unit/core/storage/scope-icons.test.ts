import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { NodeOperation, RPC_METHOD, type BotRecord, type WorkspaceInfo } from '@harbor/contracts'
import {
  createEventBus,
  createSessionService,
  createSqliteStorage,
  createWorkspaceService
} from '@harbor/core'
import { createRpcDispatcher } from '../../../../server/rpc-dispatcher/index.js'

const tempDirs: string[] = []
function makeTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'harbor-scope-icons-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('scope icon persistence and workspace.update RPC', () => {
  it('migrates legacy SQLite tables lacking icon columns and persists bot/workspace icons', () => {
    const dir = makeTempDir()
    const dbPath = path.join(dir, 'legacy.db')
    const legacy = new DatabaseSync(dbPath)
    legacy.exec(`
      CREATE TABLE workspaces (
        workspace_id TEXT PRIMARY KEY,
        repo_path TEXT NOT NULL,
        path TEXT NOT NULL,
        name TEXT NOT NULL,
        branch TEXT NOT NULL,
        is_main_worktree INTEGER NOT NULL,
        created_at_ms INTEGER NOT NULL
      );
      CREATE TABLE bots (
        bot_id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        purpose TEXT NOT NULL,
        agent_kind TEXT NOT NULL,
        home_path TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );
    `)
    legacy.prepare('INSERT INTO workspaces VALUES (?, ?, ?, ?, ?, ?, ?)').run(
      'ws_old', '/repo/old', '/repo/old', 'OldProj', 'main', 1, 100
    )
    legacy.prepare('INSERT INTO bots VALUES (?, ?, ?, ?, ?, ?, ?)').run(
      'bot_old', 'OldBot', 'Helper', 'codex', '/bots/old', 100, 100
    )
    legacy.close()

    const storage = createSqliteStorage(dbPath)
    try {
      const ws = storage.getWorkspace('ws_old')!
      expect(ws.icon).toBeUndefined()
      const updatedWs: WorkspaceInfo = { ...ws, icon: 'git-branch' }
      storage.upsertWorkspace(updatedWs)
      expect(storage.getWorkspace('ws_old')?.icon).toBe('git-branch')

      const bot = storage.getBot!('bot_old')!
      expect(bot.icon).toBeUndefined()
      const updatedBot: BotRecord = { ...bot, icon: 'compass', updatedAtMs: 200 }
      storage.upsertBot!(updatedBot)
      expect(storage.getBot!('bot_old')?.icon).toBe('compass')

      storage.upsertWorkspace({ ...ws, icon: null })
      expect(storage.getWorkspace('ws_old')?.icon).toBeUndefined()
    } finally {
      storage.close()
    }
  })

  it('validates workspace.update, emits workspace.updated, allows remote workbench op, and blocks managed agents', async () => {
    const dir = makeTempDir()
    const storage = createSqliteStorage(':memory:')
    const eventBus = createEventBus()
    const events: unknown[] = []
    eventBus.subscribe((e) => events.push(e))
    const workspaceService = createWorkspaceService({
      storage,
      eventBus,
      worktreesRoot: path.join(dir, 'wt'),
      removalsDir: path.join(dir, 'rm')
    })
    const registered = await workspaceService.registerExisting(dir, 'IconProj', 'terminal')
    expect(registered.ok).toBe(true)
    if (!registered.ok) return
    expect(registered.value.icon).toBe('terminal')

    const ptyStub = {
      onExit: () => () => {},
      onData: () => () => {},
      createPty: () => { throw new Error('unused') },
      getPty: () => undefined,
      listPtys: () => [],
      kill: () => {},
      closeAll: () => {}
    } as any
    const sessionService = createSessionService({
      storage,
      eventBus,
      ptyRuntime: ptyStub
    })
    const dispatcher = createRpcDispatcher({
      ptyRuntime: ptyStub,
      workspaceService,
      sessionService,
      agentSupervisor: {} as any,
      eventBus,
      getMetadata: () => { throw new Error('unused') },
      onShutdown: () => {}
    })

    const client = {
      id: 'c1',
      transport: 'ws' as const,
      clientKind: 'frontend' as const,
      capabilities: [],
      sendFrame: () => true,
      sendEvent: () => true,
      sendPtyData: () => true,
      close: () => {}
    }
    const managed = {
      ...client,
      id: 'm1',
      clientKind: 'cli' as const,
      managedAgent: true
    }

    dispatcher.handler.onConnect(client)
    dispatcher.handler.onConnect(managed)

    const bad = await dispatcher.handler.onRpcRequest(client, {
      id: 'bad',
      method: RPC_METHOD.WORKSPACE_UPDATE,
      params: { workspaceId: registered.value.workspaceId, icon: 'not-a-valid-icon' }
    })
    expect(bad.error?.code).toBe('INVALID_ARGUMENT')

    const missingIcon = await dispatcher.handler.onRpcRequest(client, {
      id: 'missing',
      method: RPC_METHOD.WORKSPACE_UPDATE,
      params: { workspaceId: registered.value.workspaceId }
    })
    expect(missingIcon.error?.code).toBe('INVALID_ARGUMENT')

    const denied = await dispatcher.handler.onRpcRequest(managed, {
      id: 'deny',
      method: RPC_METHOD.WORKSPACE_UPDATE,
      params: { workspaceId: registered.value.workspaceId, icon: 'rocket' }
    })
    expect(denied.error?.code).toBe('UNAUTHORIZED')

    const okUpdate = await dispatcher.handler.onRpcRequest(client, {
      id: 'ok1',
      method: RPC_METHOD.WORKSPACE_UPDATE,
      params: { workspaceId: registered.value.workspaceId, icon: 'rocket' }
    })
    expect(okUpdate.error).toBeUndefined()
    expect((okUpdate.result as WorkspaceInfo).icon).toBe('rocket')
    expect(events).toContainEqual({
      kind: 'workspace',
      payload: { type: 'workspace.updated', workspace: expect.objectContaining({ icon: 'rocket' }) }
    })

    const cleared = await dispatcher.handler.onRpcRequest(client, {
      id: 'ok2',
      method: RPC_METHOD.WORKSPACE_UPDATE,
      params: { workspaceId: registered.value.workspaceId, icon: null }
    })
    expect(cleared.error).toBeUndefined()
    expect((cleared.result as WorkspaceInfo).icon).toBeUndefined()

    expect(
      NodeOperation.safeParse({
        op: 'workbench',
        method: 'workspace.update',
        params: { workspaceId: registered.value.workspaceId, icon: 'code' }
      }).success
    ).toBe(true)

    storage.close()
  })
})
