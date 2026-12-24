import {
  onHostId,
  resourceHost,
  type RequestParams,
  type RequestResults,
  type WorkerDispatch
} from '@harbor/contracts'
import { sharedProtocolClient as client } from '../../protocol-client/index.js'

export const botService = {
  memory: (input: RequestParams<'memory.manage'>) => {
    const host = resourceHost(input.bot)
    if (!host) return client.request('memory.manage', input)
    return client.callHost<RequestResults['memory.manage']>(host, 'memory.manage', {
      ...input,
      bot: onHostId(host, input.bot)
    })
  },
  evolutionStatus: (bot: string) => {
    const host = resourceHost(bot)
    if (!host) return client.request('evolution.status', { bot })
    return client.callHost<RequestResults['evolution.status']>(host, 'evolution.status', {
      bot: onHostId(host, bot)
    })
  },
  evolutionDismiss: (input: RequestParams<'evolution.dismiss'>) => {
    const host = resourceHost(input.bot)
    if (!host) return client.request('evolution.dismiss', input)
    return client.callHost<RequestResults['evolution.dismiss']>(host, 'evolution.dismiss', {
      ...input,
      bot: onHostId(host, input.bot)
    })
  },
  evolutionRun: (input: RequestParams<'evolution.run'>) => {
    const host = resourceHost(input.bot)
    if (!host) return client.request('evolution.run', input)
    return client.callHost<RequestResults['evolution.run']>(host, 'evolution.run', {
      ...input,
      bot: onHostId(host, input.bot)
    })
  },
  workerDispatches: async (sessionId: string, hasDelegatedHost = false) => {
    const primary = await client.call<WorkerDispatch[]>('worker.dispatches', { sessionId })
    if ((!primary.ok || !primary.value.length) && hasDelegatedHost) {
      // Cross-host delegated Bot dispatches live on the originating parent host.
      const localRows = await client.call<WorkerDispatch[]>('worker.dispatches', {
        remoteSessionId: sessionId
      })
      if (localRows.ok && localRows.value.length) return localRows
    }
    return primary
  },
  workerRead: (sessionId: string, dispatchId: string) =>
    client.call<{ summary?: { assistantReply: string } }>('worker.read', {
      sessionId,
      dispatchId
    }),
  workerResolve: (sessionId: string, dispatchId: string) =>
    client.call<unknown>('worker.resolve', {
      sessionId,
      dispatchId,
      confirm: true
    })
}
