import { NodeSnapshot, type NodeOperation } from '@harbor/contracts'
import type { RpcDispatcherDeps } from '../../rpc-dispatcher/index.js'

export function nodeResources({
  admit, available = () => true,
  interactions, tasks,
  workspaceService,
  botService,
  sessionService,
  agentSupervisor,
  workers
}: Required<Pick<RpcDispatcherDeps, 'tasks' | 'workspaceService' | 'botService' | 'sessionService' | 'agentSupervisor'>> & Pick<RpcDispatcherDeps, 'workers' | 'interactions'> & {
  admit?: RpcDispatcherDeps['admitBusiness']
  available?: (id: 'task' | 'bot') => boolean
}) {
  return async (input: NodeOperation) => {
    if (input.op === 'workbench') throw Error('需要独立授权')
    if (input.op === 'list') {
      const workspaces = workspaceService.list().filter(w => w.workspaceId !== '__harbor_bots__')
      const shared = new Set(workspaces.map(w => w.workspaceId))
      return NodeSnapshot.parse({
        workspaces,
        tasks: (available('task') ? tasks.list() : []).map(t => ({ ...t, project: shared.has(t.project) ? t.project : undefined })),
        bots: available('bot') ? botService.list() : [],
        sessions: (available('bot') ? sessionService.listSessions() : []).flatMap((s) => {
          const botId = s.createdByBotId || s.botId
          if (!botId || s.management === 'archived' || s.agentMode !== 'structured') return []
          return [
            {
              sessionId: s.sessionId,
              botId,
              title: s.title,
              status: s.status,
              worker: !!s.createdByBotId,
              workspaceId: shared.has(s.workspaceId) ? s.workspaceId : undefined,
              writable: !s.createdByBotId && !!s.capabilities?.includes('send')
            }
          ]
        })
      })
    }
    if (input.op === 'task') {
      const command = input.command
      if (command.action === 'create' ? command.id !== undefined : !command.id) throw Error('任务编号无效')
      const project = command.fields?.project
      if (project && (command.action !== 'create' ||
          project === '__harbor_bots__' || !workspaceService.get(project))) throw Error('工作区不可用')
      tasks.validateActor(command, (id) => sessionService.getSession(id))
      const release = admit?.('task.change', command)
      try { tasks.command(command) } finally { release?.() }
      return true
    }
    if (!available('bot')) throw Error('Orchestration unavailable')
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
    const release = admit?.('agent.sendTurn', { sessionId: input.sessionId })
    try {
      const decision = tasks.prepareTurn(session.sessionId, session.botId, input.text)
      const sent = await agentSupervisor.sendTurn(
        session.sessionId,
        input.text,
        { decision, readOnly: !!interactions?.pending(session.sessionId) || tasks.readOnly(session.sessionId),
          workerContext: workers?.context(session.sessionId, tasks.notificationState(session.sessionId).binding) }
      )
      if (!sent.ok) throw Error(sent.error.message)
      if (decision) tasks.replySent(session.sessionId, decision.version, decision.taskId, decision.message)
    } finally { release?.() }
    return true
  }
}
