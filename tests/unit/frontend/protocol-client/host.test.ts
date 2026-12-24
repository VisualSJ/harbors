import { expect, it } from 'vitest'
import { hostKey } from '@harbor/contracts'
import { ptyBase64, hostParams, hostReply, targetHost } from '../../../../frontend/protocol-client/internal/host.js'

const host = 'a'.repeat(64)
const other = 'b'.repeat(64)

it('routes a worker to its owner and rejects mixed local and remote resource IDs', () => {
  const input = { workspaceId: hostKey(host, 'work'), createdBySessionId: hostKey(host, 'bot') }
  expect(targetHost(input)).toBe(host)
  expect(hostParams(host, input)).toEqual({ workspaceId: 'work', createdBySessionId: 'bot' })
  expect(
    hostParams(host, {
      action: 'create',
      fields: {
        title: 'Task',
        assigneeBotId: hostKey(host, 'bot1'),
        sessionIds: [hostKey(host, 's1'), hostKey(host, 's2')]
      }
    })
  ).toEqual({
    action: 'create',
    fields: { title: 'Task', assigneeBotId: 'bot1', sessionIds: ['s1', 's2'] }
  })
  expect(hostParams(host, { action: 'link', id: 1, sessionId: hostKey(host, 's1') })).toEqual({
    action: 'link',
    id: 1,
    sessionId: 's1'
  })
  expect(hostParams(host, { action: 'create', fields: { title: 'Personal', assigneeBotId: null } })).toEqual({
    action: 'create',
    fields: { title: 'Personal', assigneeBotId: null }
  })
  expect(() => hostParams(host, { ...input, workspaceId: 'work' })).toThrow()
  expect(() => hostParams(host, { ...input, createdBySessionId: hostKey(other, 'bot') })).toThrow()
  expect(targetHost({ sessionId: 'local', content: hostKey(host, 'bot') })).toBe('')
  expect(targetHost({ action: 'link', id: 't1', sessionId: hostKey(host, 's1') }, 'task.change')).toBe('')
  expect(targetHost({ selected: hostKey(host, 't1') }, 'task.list')).toBe('')
})

it('preserves third-party cross-host references on task.change without double-prefixing replies', () => {
  const converted = hostParams(
    host,
    {
      action: 'create',
      sessionId: hostKey(other, 's-other'),
      fields: {
        title: 'Cross-host task',
        assigneeBotId: hostKey(other, 'bot-other'),
        sessionIds: [hostKey(host, 's-local'), hostKey(other, 's-other')],
        sessionRefs: {
          [hostKey(host, 's-local')]: { title: 'On host' },
          [hostKey(other, 's-other')]: { title: 'On other' }
        }
      }
    },
    'task.change'
  )
  expect(converted).toEqual({
    action: 'create',
    sessionId: hostKey(other, 's-other'),
    fields: {
      title: 'Cross-host task',
      assigneeBotId: hostKey(other, 'bot-other'),
      sessionIds: ['s-local', hostKey(other, 's-other')],
      sessionRefs: {
        's-local': { title: 'On host' },
        [hostKey(other, 's-other')]: { title: 'On other' }
      }
    }
  })

  const reply = hostReply(host, {
    assigneeBotId: hostKey(other, 'bot-other'),
    launchSessionId: 's-launch',
    workerSessionId: hostKey(other, 'w-other'),
    sessionIds: ['s-local', hostKey(other, 's-other')],
    sessionMirrors: {
      's-local': { state: 'running' },
      [hostKey(other, 's-other')]: { state: 'idle' }
    },
    sessionRefs: {
      's-local': { title: 'Local' },
      [hostKey(other, 's-other')]: { title: 'Other' }
    },
    runs: [
      { runId: 'r1', triggeredAtMs: 1, status: 'done', sessionId: 's-local' },
      { runId: 'r2', triggeredAtMs: 2, status: 'done', sessionId: hostKey(other, 's-other') }
    ]
  })
  expect(reply).toEqual({
    assigneeBotId: hostKey(other, 'bot-other'),
    launchSessionId: hostKey(host, 's-launch'),
    workerSessionId: hostKey(other, 'w-other'),
    sessionIds: [hostKey(host, 's-local'), hostKey(other, 's-other')],
    sessionMirrors: {
      [hostKey(host, 's-local')]: { state: 'running' },
      [hostKey(other, 's-other')]: { state: 'idle' }
    },
    sessionRefs: {
      [hostKey(host, 's-local')]: { title: 'Local' },
      [hostKey(other, 's-other')]: { title: 'Other' }
    },
    runs: [
      { runId: 'r1', triggeredAtMs: 1, status: 'done', sessionId: hostKey(host, 's-local') },
      { runId: 'r2', triggeredAtMs: 2, status: 'done', sessionId: hostKey(other, 's-other') }
    ]
  })
})

it('qualifies session and bot references while preserving tool arguments and prompts', () => {
  const event = { arguments: { workspaceId: 'user text' }, prompt: 'hello' }
  const pendingApprovals = [{ sessionId: '1', workspaceId: '2', event }]
  expect(hostReply(host, { snapshot: { pendingApprovals } })).toEqual({
    snapshot: {
      pendingApprovals: [{ sessionId: hostKey(host, '1'), workspaceId: hostKey(host, '2'), event }]
    }
  })
  const result = hostReply(host, {
    session: { sessionId: '1', botId: '1' },
    queue: { sessionId: '1', version: 2, items: [{ id: 'q1', content: 'raw prompt' }] },
    events: [{ sessionId: '1', event }],
    sessionIds: ['1', '2'],
    sessionMirrors: { '1': { state: 'idle' }, '2': { state: 'waiting_approval' } }
  })
  expect(result).toEqual({
    session: { sessionId: hostKey(host, '1'), botId: hostKey(host, '1') },
    queue: { sessionId: hostKey(host, '1'), version: 2, items: [{ id: 'q1', content: 'raw prompt' }] },
    events: [{ sessionId: hostKey(host, '1'), event }],
    sessionIds: [hostKey(host, '1'), hostKey(host, '2')],
    sessionMirrors: {
      [hostKey(host, '1')]: { state: 'idle' },
      [hostKey(host, '2')]: { state: 'waiting_approval' }
    }
  })
})

it('leaves local probes and literal replies intact', () => {
  expect(targetHost(undefined)).toBe('')
  expect(hostReply(host, [null, 'ok'])).toEqual([null, 'ok'])
})

it('preserves UTF-8 and raw terminal input across chunk boundaries', () => {
  const text = '终端'.repeat(2000)
  expect(ptyBase64(text)).toBe(Buffer.from(text).toString('base64'))
  expect(ptyBase64(Uint8Array.of(0, 255))).toBe('AP8=')
})
