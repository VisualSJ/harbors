import { createTrace, type IEventBus, type ServerEvent } from '@harbor/contracts'
import { eventMetadata, type RuntimeDiagnostics } from './diagnostics.js'

export interface EventBusOptions {
  readonly onListenerError?: (error: unknown, event: ServerEvent) => void
  readonly diagnostics?: RuntimeDiagnostics
}

export function createEventBus(options: EventBusOptions = {}): IEventBus {
  const listeners = new Set<(event: ServerEvent) => void>()
  const diagnostics = options.diagnostics

  function report(error: unknown, event: ServerEvent) {
    const failed = (name: string) => diagnostics?.record({
      trace: event.trace, source: 'observer', target: 'service', phase: 'failed',
      name, code: 'INTERNAL', outcome: 'error'
    })
    failed('event.listener')
    // The last-resort handler must not abort publication or create its own
    // unhandled rejection. Never report a reporter failure recursively.
    try {
      const result: unknown = options.onListenerError?.(error, event)
      if (result !== undefined) void Promise.resolve(result).catch(() => failed('event.reporter'))
    } catch {
      failed('event.reporter')
    }
  }

  function deliver(event: ServerEvent) {
    for (const listener of [...listeners]) {
      try {
        const result: unknown = listener(event)
        if (result !== undefined) void Promise.resolve(result).catch(error => report(error, event))
      } catch (error) {
        report(error, event)
      }
    }
  }

  return {
    publish(event: ServerEvent): void {
      if (!diagnostics || event.kind === 'lan') return deliver(event)
      const trace = event.trace ?? createTrace(diagnostics.current())
      diagnostics.run(trace, () => {
        diagnostics.record({
          ...eventMetadata(event), source: 'service', target: 'observer', outcome: 'ok',
          phase: event.kind === 'agent' && event.payload.event.type === 'message.delta' ? 'stream' : 'committed'
        })
        deliver({ ...event, trace })
      })
    },

    subscribe(listener: (event: ServerEvent) => void): () => void {
      listeners.add(listener)
      let active = true
      return () => {
        if (!active) return
        active = false
        listeners.delete(listener)
      }
    }
  }
}
