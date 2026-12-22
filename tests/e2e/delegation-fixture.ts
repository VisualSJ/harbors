export const delegationFixturePlugin = `
import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const manifest = {
  kind: 'delegation-fixture',
  displayName: 'Delegation Fixture',
  description: 'Verifies zero prompt injection, delegation, and human intervention',
  defaultCommand: 'node',
  supportsStructured: true,
  supportsPty: false,
  supportsResume: true,
  supportsConfig: true
}

export default {
  apiVersion: 1,
  manifest,
  createAdapter() {
    return {
      kind: manifest.kind,
      manifest,
      supportsStructured: true,
      async spawnStructured({ sessionId, cwd, env, safetyMode }) {
        let emit
        let seq = 0
        let currentMode = safetyMode || 'default'
        const polls = new Set()
        const modeOptions = () => ([{
          id: 'mode',
          name: 'Mode',
          category: 'mode',
          type: 'select',
          currentValue: currentMode,
          options: [
            { value: 'plan', name: 'Plan' },
            { value: 'default', name: 'Default' },
            { value: 'accept-edits', name: 'Accept Edits' },
            { value: 'auto', name: 'Auto' },
            { value: 'bypass', name: 'Turbo' }
          ]
        }])
        const logFile = join((env && env.HARBOR_HOME) || cwd, 'adapter-log.jsonl')
        return {
          ok: true,
          value: {
            sessionId,
            agentKind: manifest.kind,
            stop: async () => {
              for (const poll of polls) clearInterval(poll)
              polls.clear()
              return { ok: true }
            },
            async setConfigOption(id, value) {
              if (id !== 'mode') return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'unsupported' } }
              currentMode = value
              const opts = modeOptions()
              if (emit) emit({ type: 'config.updated', options: opts })
              return { ok: true, value: opts }
            },
            onEvent(listener) {
              emit = listener
              listener({
                type: 'agent.session_bound',
                externalSessionId: 'ext_' + sessionId,
                resumable: true
              })
              listener({
                type: 'config.updated',
                options: modeOptions()
              })
              return () => {}
            },
            async sendTurn(userPrompt) {
              const turnId = 'turn_' + (++seq)
              appendFileSync(
                logFile,
                JSON.stringify({
                  sessionId,
                  turnId,
                  userPrompt,
                  safetyMode: currentMode,
                  managedAgent: env && env.HARBOR_MANAGED_AGENT,
                  hasReviewRoots: Boolean(env && env.HARBOR_REVIEW_ROOTS),
                  workerOwner: env && env.HARBOR_WORKER_OWNER,
                  delegatedBy: env && env.HARBOR_DELEGATED_BY,
                  botId: env && env.HARBOR_BOT_ID
                }) + '\\n'
              )
              emit({ type: 'turn.started', turnId, userPrompt })
              if (userPrompt.includes('[WAIT_INPUT]')) {
                emit({ type: 'session.status', status: 'waiting_input', reason: 'Need user confirmation' })
                return { ok: true }
              }
              if (userPrompt.includes('[HOLD_UNTIL_RELEASE]')) {
                const releaseFile = join((env && env.HARBOR_HOME) || cwd, 'release.flag')
                const poll = setInterval(() => {
                  if (!existsSync(releaseFile)) return
                  clearInterval(poll)
                  polls.delete(poll)
                  const payload = readFileSync(releaseFile, 'utf8').trim()
                  emit({
                    type: 'message.delta',
                    turnId,
                    messageId: 'm_' + seq,
                    role: 'assistant',
                    delta: 'Remote finished: ' + payload
                  })
                  emit({ type: 'turn.finished', turnId, outcome: 'completed' })
                  emit({ type: 'session.status', status: 'idle' })
                }, 40)
                polls.add(poll)
                poll.unref()
                return { ok: true }
              }
              emit({
                type: 'message.delta',
                turnId,
                messageId: 'm_' + seq,
                role: 'assistant',
                delta: 'Echo[' + userPrompt + ']'
              })
              emit({ type: 'turn.finished', turnId, outcome: 'completed' })
              emit({ type: 'session.status', status: 'idle' })
              return { ok: true }
            }
          }
        }
      }
    }
  }
}
`
