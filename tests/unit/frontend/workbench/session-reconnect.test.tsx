// @vitest-environment happy-dom
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { constants as vmConstants, Script } from 'node:vm'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { WebSocket } from 'ws'
import { expect, it, onTestFinished, vi } from 'vitest'
import { RPC_METHOD, type Result, type SessionRecord, type WorkspaceInfo } from '@harbor/contracts'
import { connectRpcClient } from '../../../../cli/rpc-client/index.js'
import { sharedProtocolClient as client } from '../../../../frontend/protocol-client/index.js'
import { createEmptyAgentSession, useAgentsStore } from '../../../../frontend/state-agents/index.js'
import { AgentChatPane } from '../../../../frontend/feature-agent-chat/index.js'
import { WorkbenchHost } from '../../../../frontend/workbench/internal/host.js'
import { delegationFixturePlugin } from '../../../e2e/delegation-fixture.js'
import { writeTrustedSingleFilePlugin } from '../../../e2e/task-fixture.js'

function unwrap<T>(result: Result<T>) {
  if (!result.ok) throw Error(result.error.message)
  return result.value
}

it('unloads a chat view, finishes in the background and restores the draft separately from the queue', async () => {
  vi.stubGlobal('WebSocket', WebSocket)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  onTestFinished(() => {
    localStorage.clear()
    vi.unstubAllGlobals()
  })
  const harborHome = await mkdtemp(join(tmpdir(), 'hb-view-'))
  onTestFinished(() => rm(harborHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))
  await writeTrustedSingleFilePlugin(join(harborHome, 'config', 'agents'), 'fixture.mjs', delegationFixturePlugin)
  // Load the built ESM Node entry via Node's default ESM loader so happy-dom does not rewrite import.meta.url.
  const serverEntry = pathToFileURL(join(process.cwd(), 'server', 'dist', 'index.js')).href
  const nativeImport = new Script('(specifier) => import(specifier)', {
    importModuleDynamically: vmConstants.USE_MAIN_CONTEXT_DEFAULT_LOADER
  }).runInThisContext() as (
    specifier: string
  ) => Promise<typeof import('../../../../server/dist/index.js')>
  const { startHarborDaemon } = await nativeImport(serverEntry)
  const daemon = await startHarborDaemon({ harborHome, wsHost: '127.0.0.1', wsPort: 0, nodeLoopbackOnly: true })
  onTestFinished(() => daemon.shutdown())
  const cli = unwrap(await connectRpcClient({ harborHome, autoStart: false }))
  onTestFinished(() => cli.close())
  const { workspaceId } = unwrap(await cli.call<WorkspaceInfo>(RPC_METHOD.WORKSPACE_REGISTER, { repoPath: harborHome }))
  const { sessionId } = unwrap(await cli.call<SessionRecord>(RPC_METHOD.AGENT_CREATE, {
    workspaceId, agentKind: 'delegation-fixture', initialPrompt: '[HOLD_UNTIL_RELEASE]'
  }))
  const connect = async () => unwrap(await client.connect({ wsUrl: daemon.metadata.wsUrl, token: daemon.token }))
  onTestFinished(() => client.disconnect())
  await connect()
  const queue = async (action: string, version?: number, content?: string) =>
    unwrap(await client.call<{ version: number }>(RPC_METHOD.AGENT_QUEUE, { sessionId, action, version, content }))
  const added = await queue('add', (await queue('list')).version, 'queued on server')
  await queue('pause', added.version)

  const host = new WorkbenchHost()
  onTestFinished(() => { host.dispose(); useAgentsStore.getState().reset() })
  const released = vi.fn()
  const resource = { kind: 'structured' as const, sessionId, workspaceId, title: 'Chat' }
  const mount = async () => {
    const stop = host.start({
      id: 'view', label: 'nav.workspaceViews', panels: [{
        id: 'chat', kind: 'structured', commandId: 'chat.open', menu: { id: 'chat.menu', label: 'nav.workspaceViews' },
        async load(scope) {
          scope.onDispose(released)
          return () => <AgentChatPane sessionId={sessionId} />
        }
      }]
    })!
    host.sync('daemon', [resource])
    host.openSession(sessionId)
    await vi.waitFor(() => expect(host.getSnapshot().instances[0]?.phase).toBe('ready'))
    const instance = host.getSnapshot().instances[0]!
    const Panel = instance.Panel!
    const container = document.body.appendChild(document.createElement('div'))
    const root = createRoot(container)
    const session = createEmptyAgentSession(sessionId, workspaceId, { mode: 'structured' })
    useAgentsStore.setState({ bySession: { [sessionId]: session } })
    await act(async () => root.render(<Panel instanceId={instance.id} messages={instance.messages}
      resource={resource} visible focused connectionKey="daemon" />))
    const close = () => {
      stop()
      act(() => root.unmount())
      container.remove()
    }
    onTestFinished(() => { if (container.isConnected) close() })
    await vi.waitFor(() => {
      expect(container.querySelector('.hb-queue-text')?.textContent).toContain('queued on server')
    })
    return { close, input: container.querySelector('textarea')! }
  }

  const page = await mount()
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(page.input, 'unsent draft')
    page.input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  window.dispatchEvent(new Event('pagehide'))
  page.close()
  expect(released).toHaveBeenCalledOnce()
  expect(host.getSnapshot().instances).toEqual([])
  client.disconnect()
  useAgentsStore.getState().reset()
  expect(unwrap(await cli.call<SessionRecord>(RPC_METHOD.SESSION_GET, { sessionId })).status).toBe('running')
  await writeFile(join(harborHome, 'release.flag'), 'done')
  const summary = unwrap(await cli.call<{ assistantReply: string }>(RPC_METHOD.AGENT_WAIT_TURN, {
    sessionId, afterSeq: 0, timeoutMs: 5000
  }))
  expect(summary.assistantReply).toBe('Remote finished: done')
  await connect()
  expect(unwrap(await client.call<SessionRecord>(RPC_METHOD.SESSION_GET, { sessionId }))).toMatchObject({
    sessionId, management: 'active', status: 'idle'
  })
  const restored = await mount()
  expect(restored.input.value).toBe('unsent draft')
  expect(await queue('list')).toMatchObject({ items: [{ content: 'queued on server' }], paused: 'stopped' })
})
