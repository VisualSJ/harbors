import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { CLIENT_CAPABILITIES, hostKey, RPC_METHOD, type ServerEvent, type SessionQueueSnapshot } from '@harbor/contracts'
import { openNodeWorkbench } from '../../../server/bootstrap/internal/node-workbench.js'
import { createNodes } from '../../../server/nodes/index.js'
import * as peer from '../../../server/nodes/internal/peer-e2ee.js'
import { type DispatcherConnection } from '../../../server/rpc-dispatcher/index.js'

import { createHarness } from './reliable-send-fixture.js'

describe('Instant persistent enqueue, serial dormant wakeup, idempotency & process/queue reliability', () => {
  it('forwards real-time session and queue events over node-workbench and qualifies @<peerNodeId>/ IDs in nodes.ts', async () => {
    const h = createHarness()
    const peerEvents: unknown[] = []
    const peerNodeId = 'c'.repeat(64)

    const wb = openNodeWorkbench(
      h.dispatcher.handler,
      peerNodeId,
      (ev) => peerEvents.push(ev),
      h.attachments
    )
    onTestFinished(() => wb.close())

    // Trigger a session creation and queue update on target node -> both session and queue events reach peer stream!
    const created = await h.supervisor.createStructuredAgent({
      workspaceId: 'ws-1',
      cwd: h.dir,
      kind: 'codex',
      lazy: true
    })
    if (!created.ok) throw new Error('create failed')
    const sid = created.value.sessionId

    await h.rpc(RPC_METHOD.AGENT_QUEUE, {
      sessionId: sid,
      action: 'add',
      version: 0,
      content: 'cross-host queued'
    })

    expect(peerEvents.some((e) => (e as ServerEvent).kind === 'session')).toBe(true)
    expect(peerEvents.some((e) => (e as ServerEvent).kind === 'queue')).toBe(true)

    // Verify nodes.ts stream packet qualification prefixes @<peerNodeId>/ on both session and queue events
    const nodesDir = mkdtempSync(join(tmpdir(), 'hb-nodes-qualify-'))
    const managerSpy = vi.spyOn(peer, 'createPeerHandshakeManager')
    const nodes = createNodes({
      dataDir: nodesDir,
      loopbackOnly: true,
      lanLoopbackOnly: true,
      changed: () => {},
      execute: async () => ({}),
      openWorkbench: () => ({ call: async () => ({ result: {} }), close: () => {} })
    })
    try {
      await nodes.restore()
      await nodes.manageHub({ action: 'setLan', enabled: true })
      const callbacks = managerSpy.mock.calls[0]![0]
      const peerKey = 'd'.repeat(64)
      callbacks.onAutoPairWithInvite(peerNodeId, peerKey, 'peer')
      const route: peer.PeerRouteLink = {
        hubId: 'lan',
        channelId: 'ch-1',
        peerNodeId,
        peerPublicKey: peerKey,
        workbench: true,
        supportsControl: true,
        syncTasks: false,
        isReady: () => true,
        sendPermissions: () => true,
        sendStream: () => true,
        sendRelease: () => true,
        call: async () => ({ result: {} }),
        close() {
          callbacks.onRouteClosed(this)
        }
      }
      callbacks.onRouteEstablished(route)

      const forwarded: ServerEvent[] = []
      const browserConn = {
        id: 'browser-1',
        deviceId: 'dev-1',
        sendEvent: (ev: ServerEvent) => {
          forwarded.push(ev)
          return true
        },
        sendPtyData: () => true
      }
      await nodes.request(
        'node.call',
        {
          nodeId: peerNodeId,
          input: { op: 'workbench', method: 'session.list', params: {}, channel: 'browser-1' }
        },
        browserConn
      )

      callbacks.onStreamPacket(peerNodeId, 'browser-1', {
        kind: 'queue',
        payload: {
          type: 'queue.updated',
          sessionId: 's-remote',
          queue: { version: 2, turn: 1, items: [{ id: 'i1', content: 'hi' }] }
        }
      })
      callbacks.onStreamPacket(peerNodeId, 'browser-1', {
        kind: 'session',
        payload: {
          type: 'session.updated',
          session: {
            sessionId: 's-remote',
            workspaceId: 'ws-remote',
            botId: 'bot-remote',
            sideOfSessionId: 's-parent',
            cwd: '/repo',
            title: 'Remote',
            agentMode: 'structured',
            status: 'running',
            cols: 80,
            rows: 24,
            createdAtMs: 1,
            updatedAtMs: 2
          }
        }
      })

      expect(forwarded).toHaveLength(2)
      expect(forwarded[0]).toEqual({
        kind: 'queue',
        payload: {
          type: 'queue.updated',
          sessionId: hostKey(peerNodeId, 's-remote'),
          queue: { version: 2, turn: 1, items: [{ id: 'i1', content: 'hi' }] }
        }
      })
      expect(forwarded[1]).toMatchObject({
        kind: 'session',
        payload: {
          type: 'session.updated',
          session: {
            sessionId: hostKey(peerNodeId, 's-remote'),
            workspaceId: hostKey(peerNodeId, 'ws-remote'),
            botId: hostKey(peerNodeId, 'bot-remote'),
            sideOfSessionId: hostKey(peerNodeId, 's-parent')
          }
        }
      })
    } finally {
      await nodes.close()
      managerSpy.mockRestore()
      rmSync(nodesDir, { recursive: true, force: true })
    }
  })

  it('allows remote E2EE connections (clientKind: "remote") to enqueue turns and manage agent.queue', async () => {
    const h = createHarness({ pauseSpawn: true, manualTurnFinish: true })
    const created = await h.supervisor.createStructuredAgent({
      workspaceId: 'ws-1',
      cwd: h.dir,
      kind: 'codex',
      lazy: true
    })
    if (!created.ok) throw new Error('create failed')
    const sid = created.value.sessionId

    const mobileEvents: ServerEvent[] = []
    const mobileRemoteConn: DispatcherConnection = {
      id: 'mobile-e2ee-1',
      clientKind: 'remote',
      transport: 'ws',
      trusted: true,
      capabilities: CLIENT_CAPABILITIES,
      sendFrame: () => true,
      sendEvent: (ev) => {
        mobileEvents.push(ev)
        return true
      },
      sendPtyData: () => true,
      close: () => {}
    }
    h.dispatcher.handler.onConnect(mobileRemoteConn)
    onTestFinished(() => h.dispatcher.handler.onDisconnect(mobileRemoteConn))

    const sendReply = (await h.dispatcher.handler.onRpcRequest(mobileRemoteConn, {
      id: 'm-1',
      method: RPC_METHOD.AGENT_SEND_TURN,
      params: {
        sessionId: sid,
        content: 'mobile turn 1',
        enqueue: true,
        clientMessageId: 'cm-mobile-1'
      }
    })) as { result?: { accepted?: boolean; queued?: boolean }; error?: { message: string } }
    expect(sendReply.error).toBeUndefined()
    expect(sendReply.result?.queued).toBe(true)

    const queueReply = (await h.dispatcher.handler.onRpcRequest(mobileRemoteConn, {
      id: 'm-2',
      method: RPC_METHOD.AGENT_QUEUE,
      params: {
        sessionId: sid,
        action: 'add',
        version: h.queues.get(sid).version,
        content: 'mobile turn 2',
        clientMessageId: 'cm-mobile-2'
      }
    })) as { result?: SessionQueueSnapshot; error?: { message: string } }
    expect(queueReply.error).toBeUndefined()
    expect(queueReply.result?.items.map((it) => it.content)).toContain('mobile turn 2')

    expect(h.delivered).toHaveLength(0)
    h.releaseSpawn()
    await vi.waitFor(() => {
      expect(h.pendingTurns).toHaveLength(1)
    })
    h.pendingTurns[0]!.finish('completed')
    await vi.waitFor(() => {
      expect(h.pendingTurns).toHaveLength(2)
    })
    h.pendingTurns[1]!.finish('completed')
    await vi.waitFor(() => {
      expect(h.queues.get(sid).items).toHaveLength(0)
    })
    expect(h.delivered.map((d) => d.content)).toEqual(['mobile turn 1', 'mobile turn 2'])

    // Verify event-bridge sanitizes malformed adapter attachments before SQLite commit so readAgentHistory never produces gaps
    h.emitAdapterEvent(sid, {
      type: 'turn.started',
      turnId: 't-corrupt-bridge',
      userPrompt: '',
      attachments: [{} as never]
    })
    const historyPage = h.storage.readAgentHistory(sid, { maxBytes: 2 * 1024 * 1024 })
    expect(historyPage.gaps).toEqual([])
    const bridgedTurn = historyPage.events.find(
      (e) => e.event.type === 'turn.started' && e.event.turnId.endsWith('t-corrupt-bridge')
    )
    expect(bridgedTurn?.event).toMatchObject({
      type: 'turn.started',
      userPrompt: '[附件]'
    })
    expect(bridgedTurn && 'attachments' in bridgedTurn.event).toBe(false)
  })
})
