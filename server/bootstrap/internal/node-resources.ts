import { NodeSnapshot, type NodeOperation } from '@harbor/contracts'
import type { RpcDispatcherDeps } from '../../rpc-dispatcher/index.js'

export function nodeResources({
  tasks,
  botService,
  sessionService,
  agentSupervisor,
  workers
}: Required<Pick<RpcDispatcherDeps, 'tasks' | 'botService' | 'sessionService' | 'agentSupervisor'>> & Pick<RpcDispatcherDeps, 'workers'>) {
  return async (input: NodeOperation) => {
    if (input.op === 'list') {
      return NodeSnapshot.parse({
        tasks: tasks.list(),
        bots: botService.list(),
        sessions: sessionService.listSessions().flatMap((s) => {
          const botId = s.createdByBotId || s.botId
          if (!botId || s.management === 'archived' || s.agentMode !== 'structured') return []
          return [
            {
              sessionId: s.sessionId,
              botId,
              title: s.title,
              status: s.status,
              worker: !!s.createdByBotId,
              writable: !s.createdByBotId && !!s.capabilities?.includes('send')
            }
          ]
        })
      })
    }
    if (input.op === 'task') {
      const command = input.command
      if (command.action === 'create' ? command.id !== undefined : !command.id) throw Error('任务编号无效')
      tasks.validateActor(command, (id) => sessionService.getSession(id))
      tasks.command(command)
      return true
    }
    const session = sessionService.getSession(input.sessionId)
    if (
      !session ||
      session.management === 'archived' ||
      session.agentMode !== 'structured' ||
      (!session.botId && !session.createdByBotId)
    )
      throw Error('会话不可用')
    if (input.op === 'progress') {
      const summary = agentSupervisor.readLatestSummary(session.sessionId)
      if (!summary.ok) throw Error('进度不可用')
      const { userPrompt, assistantReply, toolCount, status } = summary.value
      return { prompt: userPrompt ?? '', reply: assistantReply, tools: toolCount, status }
    }
    if (!session.botId || session.createdByBotId || !session.capabilities?.includes('send'))
      throw Error('无法发送')
    const decision = tasks.prepareTurn(session.sessionId, session.botId, input.text)
    const sent = await agentSupervisor.sendTurn(
      session.sessionId,
      input.text,
      { decision, readOnly: tasks.readOnly(session.sessionId),
        workerContext: workers?.context(session.sessionId, tasks.notificationState(session.sessionId).binding) }
    )
    if (!sent.ok) throw Error(sent.error.message)
    if (decision) tasks.replySent(session.sessionId, decision.version, decision.taskId)
    return true
  }
}
