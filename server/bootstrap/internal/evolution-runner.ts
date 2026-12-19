import { randomUUID } from 'node:crypto'
import {
  createHarborError,
  err,
  ok,
  type IAgentRegistry,
  type Result
} from '@harbor/contracts'
import type { EvolutionReplyOnlyRequest, EvolutionReplyOnlyResponse } from '@harbor/core'

export async function runReplyOnlyAdapterTurn(
  registry: IAgentRegistry,
  request: EvolutionReplyOnlyRequest
): Promise<Result<EvolutionReplyOnlyResponse>> {
  const adapter = registry.getAdapter(request.agentKind)
  if (!adapter || !adapter.supportsStructured) {
    return err(
      createHarborError(
        'UNAVAILABLE',
        `Structured adapter "${request.agentKind}" is unavailable for background memory extraction`
      )
    )
  }

  const sessionId = `evo_${randomUUID()}`
  const spawned = await adapter.spawnStructured({
    sessionId,
    workspaceId: '__harbor_evolution__',
    cwd: request.cwd,
    model: request.model,
    effort: request.effort,
    safetyMode: 'plan',
    replyOnly: true
  })
  if (!spawned.ok) {
    return spawned
  }

  const live = spawned.value
  const chunks: string[] = []

  return new Promise<Result<EvolutionReplyOnlyResponse>>((resolve) => {
    let settled = false
    let unsub: (() => void) | undefined

    const finish = (result: Result<EvolutionReplyOnlyResponse>): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      unsub?.()
      void live.stop().catch(() => {})
      resolve(result)
    }

    const timer = setTimeout(() => {
      finish(
        err(
          createHarborError(
            'TIMEOUT',
            `Background memory extraction timed out after ${request.timeoutMs}ms`
          )
        )
      )
    }, request.timeoutMs)
    timer.unref?.()

    unsub = live.onEvent((event) => {
      if (event.type === 'message.delta' && event.role === 'assistant') {
        chunks.push(event.delta)
        return
      }
      if (event.type === 'turn.finished') {
        if (event.outcome === 'completed') {
          finish(ok({ text: chunks.join('') }))
        } else {
          finish(
            err(
              createHarborError(
                'INTERNAL',
                event.errorMessage || `Extractor turn ended with ${event.outcome}`
              )
            )
          )
        }
        return
      }
      if (event.type === 'agent.exited') {
        if (chunks.length > 0 && event.exitCode === 0) {
          finish(ok({ text: chunks.join('') }))
        } else {
          finish(
            err(
              createHarborError(
                'UNAVAILABLE',
                `Extractor process exited unexpectedly (code ${String(event.exitCode)})`
              )
            )
          )
        }
      }
    })

    void live.sendTurn(request.prompt, { readOnly: true }).then((sent) => {
      if (!sent.ok) {
        finish(sent)
      }
    }).catch((cause) => {
      finish(
        err(
          createHarborError(
            'INTERNAL',
            cause instanceof Error ? cause.message : String(cause)
          )
        )
      )
    })
  })
}
