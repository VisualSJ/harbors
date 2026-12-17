import { expect, it } from 'vitest'
import { hostKey } from '@harbor/contracts'
import { ptyBase64, hostParams, hostReply, targetHost } from '../../../../frontend/protocol-client/internal/host.js'

const host = 'a'.repeat(64)
const other = 'b'.repeat(64)

it('routes a worker to its owner and rejects mixed local and remote resource IDs', () => {
  const input = { workspaceId: hostKey(host, 'work'), createdBySessionId: hostKey(host, 'bot') }
  expect(targetHost(input)).toBe(host)
  expect(hostParams(host, input)).toEqual({ workspaceId: 'work', createdBySessionId: 'bot' })
  expect(() => hostParams(host, { ...input, workspaceId: 'work' })).toThrow()
  expect(() => hostParams(host, { ...input, createdBySessionId: hostKey(other, 'bot') })).toThrow()
  expect(targetHost({ sessionId: 'local', content: hostKey(host, 'bot') })).toBe('')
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
    events: [{ sessionId: '1', event }]
  })
  expect(result).toEqual({
    session: { sessionId: hostKey(host, '1'), botId: hostKey(host, '1') },
    events: [{ sessionId: hostKey(host, '1'), event }]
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
