import type { AgentEventEnvelope, ISessionStorage, SessionRecord } from '@harbor/contracts'
import type { IAgentSupervisor, TaskExecutor } from '@harbor/core'

type ExecutionPort = Pick<TaskExecutor, 'start' | 'send' | 'inspect' | 'turnFinished' |
  'latestTurn' | 'turnSequence' | 'checkResume' | 'isSessionLive' | 'release'>
type Events = Pick<ISessionStorage, 'latestAgentEvent'>
interface Dependencies {
  stoppedByUser?(id: string, seq: number): boolean
  storage: Events
  supervisor: Pick<IAgentSupervisor, 'hasLiveSession' | 'hibernate' | 'readLatestSummary'>
  session(id: string): SessionRecord | undefined | null
  acquire(): () => void
  start: TaskExecutor['start']
  send: TaskExecutor['send']
}

// A sequence alone cannot identify a result: a late completion may belong to an older turn.
export function matchesTurn(start: AgentEventEnvelope | undefined, end: AgentEventEnvelope | undefined) {
  return start?.event.type === 'turn.started' && end?.event.type === 'turn.finished' &&
    start.sessionId === end.sessionId && end.seq > start.seq && start.event.turnId === end.event.turnId
}

// Private adapter for existing TaskExecutor consumers. The task service persists its
// cursor before send. This port never retries, decides acceptance or gains Git access.
export function createExecutionPort(deps: Dependencies): ExecutionPort {
  const { storage, supervisor } = deps
  function completion(start?: AgentEventEnvelope) {
    if (!start) return
    let end = storage.latestAgentEvent(start.sessionId, 'turn.finished')
    while (end && end.seq > start.seq) {
      if (matchesTurn(start, end)) return end
      const previous = storage.latestAgentEvent(start.sessionId, 'turn.finished', end.seq - 1)
      if (!previous || previous.seq >= end.seq) return
      end = previous
    }
  }
  const pending = new Set<string>()
  async function authorized<T>(call: () => Promise<T>) {
    const release = deps.acquire()
    try { return await call() } finally { release() }
  }
  return {
    start: (bot, title) => authorized(() => deps.start(bot, title)),
    async send(id, message, beforeSend) {
      if (pending.has(id)) throw Object.assign(Error('Execution already in flight'), { uncertain: true })
      pending.add(id)
      try { await authorized(() => deps.send(id, message, beforeSend)) }
      finally { pending.delete(id) }
    },
    turnFinished(id, seq) {
      const start = storage.latestAgentEvent(id, 'turn.started')
      return start?.seq === seq && !!completion(start)
    },
    latestTurn(id, through) {
      const start = storage.latestAgentEvent(id, 'turn.started', through)
      if (start?.event.type !== 'turn.started' || !start.event.userPrompt) return
      return { seq: start.seq, time: start.timestampMs, scope: start.event.decisionScope,
        prompt: start.event.userPrompt, message: start.event.decisionMessage, finished: !!completion(start) }
    },
    turnSequence: id => storage.latestAgentEvent(id, 'turn.started')?.seq ?? 0,
    checkResume(id, bot) {
      const session = deps.session(id)
      if (!session || session.management === 'archived' || session.botId !== bot)
        throw Error('提问会话不可用，请先恢复原会话')
      if (!['idle', 'dormant'].includes(session.status))
        throw Error('原会话忙碌或正在等待授权，请先查看对话')
    },
    inspect(id) {
      const session = deps.session(id)
      if (!session) return { status: 'failed', text: '会话已移除' }
      if (session.status === 'waiting_input' || session.status === 'waiting_approval')
        return { status: 'waiting' }
      const start = storage.latestAgentEvent(id, 'turn.started')
      const last = completion(start)
      if (last?.event.type === 'turn.finished') {
        if (last.event.outcome === 'interrupted' && start && deps.stoppedByUser?.(id, start.seq))
          return { status: 'stopped' }
        if (last.event.outcome !== 'completed')
          return { status: 'failed', text: last.event.errorMessage || last.event.outcome }
        const tool = storage.latestAgentEvent(id, 'tool.finished', last.seq)
        if (tool && start && tool.seq > start.seq && tool.event.type === 'tool.finished' &&
            tool.event.turnId === last.event.turnId && !tool.event.ok &&
            /sandbox_apply: Operation not permitted/i.test(tool.event.outputSummary)) {
          return { status: 'failed', text: '执行环境拒绝了最后一条命令。请查看对话核对进度，检查环境后重试，或从更多菜单在新会话继续。' }
        }
        const summary = supervisor.readLatestSummary(id, last.seq)
        return summary.ok ? { status: 'finished', text: summary.value.assistantReply }
          : { status: 'failed', text: summary.error.message }
      }
      return { status: ['error', 'exited', 'dormant'].includes(session.status) ? 'failed' : 'running' }
    },
    isSessionLive: id => supervisor.hasLiveSession(id),
    async release(id) {
      if (deps.session(id)?.status === 'idle') await supervisor.hibernate(id)
    }
  }
}
