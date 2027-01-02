import type { AgentCommandInput, AgentCommandResult } from './command-types.js'
import { runHandoff } from './handoff.js'
import { resolve } from 'node:path'
import { runAgentPluginSubcommand } from './plugin-cmd.js'
import { replayHistory } from './replay.js'
import {
  createHarborError,
  decodeJsonPayload,
  FRAME_KIND,
  RPC_METHOD,
  RPC_POLICIES,
  type AgentEventEnvelope,
  type ServerEvent,
  type SessionRecord,
  type WorkspaceInfo
} from '@harbor/contracts'
import { connectRpcClient, type HarborRpcClient } from '../../rpc-client/index.js'

const BOT_INTERNAL_WORKSPACE_ID = '__harbor_bots__'
const DEFAULT_WAIT_TIMEOUT_MS = 180_000

interface CliTurnSummary {
  readonly sessionId: string
  readonly workspaceId: string
  readonly title: string
  readonly agentKind: string | null
  readonly execution?: SessionRecord['execution']
  readonly status: string
  readonly createdBySessionId?: string | null
  readonly createdByBotId: string | null
  readonly turnId: string | null
  readonly userPrompt: string | null
  readonly assistantReply: string
  readonly toolCount: number
  readonly pendingApprovals: number
  readonly errorMessage?: string
  readonly lastSeq: number
}

function stringFlag(
  flags: Readonly<Record<string, string | boolean>>,
  ...names: string[]
): string | undefined {
  for (const name of names) {
    const value = flags[name]
    if (typeof value === 'string' && value.length > 0) {
      return value
    }
  }
  return undefined
}

function formatAgentEventLine(envelope: AgentEventEnvelope): string {
  const { seq, sessionId, event } = envelope
  switch (event.type) {
    case 'message.delta':
      return `[#${seq}] ${sessionId} ${event.type} (${event.role}): ${event.delta}`
    case 'tool.started':
      return `[#${seq}] ${sessionId} ${event.type}: ${event.toolName} (${event.toolCallId})`
    case 'tool.finished':
      return `[#${seq}] ${sessionId} ${event.type}: ${event.toolCallId} ok=${event.ok} ${event.outputSummary}`
    case 'approval.requested':
      return `[#${seq}] ${sessionId} ${event.type}: ${event.requestId} ${event.action} - ${event.title}`
    case 'approval.resolved':
      return `[#${seq}] ${sessionId} ${event.type}: ${event.requestId} -> ${event.decision} (${event.resolvedBy})`
    case 'session.status':
      return `[#${seq}] ${sessionId} ${event.type}: ${event.status}${event.reason ? ` (${event.reason})` : ''}`
    case 'turn.finished':
      return `[#${seq}] ${sessionId} ${event.type}: ${event.turnId} ${event.outcome}`
    default:
      return `[#${seq}] ${sessionId} ${event.type}`
  }
}

function parseNonNegativeIntFlag(
  flags: Readonly<Record<string, string | boolean>>,
  name: string
): { readonly ok: true; readonly value?: number } | { readonly ok: false; readonly message: string } {
  const raw = flags[name]
  if (raw === undefined) return { ok: true }
  if (typeof raw !== 'string' || !/^\d+$/.test(raw.trim())) {
    return { ok: false, message: `Invalid --${name} value: expected non-negative integer` }
  }
  const parsed = Number.parseInt(raw.trim(), 10)
  return Number.isSafeInteger(parsed) && parsed >= 0
    ? { ok: true, value: parsed }
    : { ok: false, message: `Invalid --${name} value: expected non-negative integer` }
}

function parsePositiveIntFlag(
  flags: Readonly<Record<string, string | boolean>>,
  name: string
): number | undefined {
  const raw = stringFlag(flags, name)
  if (!raw) return undefined
  const parsed = Number.parseInt(raw, 10)
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined
}

async function resolveWorkspaceTarget(
  client: HarborRpcClient,
  rawTarget: string
): Promise<string> {
  const listRes = await client.call<readonly WorkspaceInfo[]>(RPC_METHOD.WORKSPACE_LIST)
  if (!listRes.ok || !Array.isArray(listRes.value)) {
    return rawTarget
  }
  const exactId = listRes.value.find((ws) => ws.workspaceId === rawTarget)
  if (exactId) {
    return exactId.workspaceId
  }
  const exactName = listRes.value.find((ws) => ws.name === rawTarget)
  if (exactName) {
    return exactName.workspaceId
  }
  const lower = rawTarget.toLowerCase()
  const caseInsensitive = listRes.value.find((ws) => ws.name.toLowerCase() === lower)
  if (caseInsensitive) {
    return caseInsensitive.workspaceId
  }
  return rawTarget
}

function formatSessionList(sessions: readonly SessionRecord[]): string {
  if (sessions.length === 0) {
    return 'No sessions found.'
  }
  return sessions
    .map((s) => {
      const kind = s.sessionKind === 'terminal' ? 'terminal' : s.agentKind ?? 'terminal'
      const archived = s.management === 'archived' ? ' [archived]' : ''
      const origin = s.createdBySessionId ? ' from:' + s.createdBySessionId : ''
      const botTag = s.createdByBotId ? ` [bot:${s.createdByBotId}${origin}]` : ''
      return `${s.sessionId}\t${s.workspaceId}\t${kind}\t${s.execution?.status ?? s.status}\t${s.title}${botTag}${archived}`
    })
    .join('\n')
}

function formatTurnSummary(summary: CliTurnSummary): string {
  const header = `[${summary.sessionId}] ${summary.title} (${summary.agentKind ?? 'agent'} · ${summary.execution?.status ?? summary.status}, tools=${summary.toolCount})`
  if (summary.errorMessage) {
    return `${header}\nError: ${summary.errorMessage}`
  }
  if (summary.assistantReply) {
    return `${header}\n${summary.assistantReply}`
  }
  return header
}

const SESSION_METHODS = new Map([
  ['get', RPC_METHOD.SESSION_GET],
  ['capabilities', RPC_METHOD.SESSION_CAPABILITIES],
  ['rename', RPC_METHOD.SESSION_RENAME],
  ['archive', RPC_METHOD.SESSION_ARCHIVE],
  ['restore', RPC_METHOD.SESSION_RESTORE],
  ['delete', RPC_METHOD.SESSION_DELETE],
  ['stop', RPC_METHOD.SESSION_STOP],
  ['kill', RPC_METHOD.SESSION_STOP]
])

export async function runAgentCommand(
  input: AgentCommandInput
): Promise<AgentCommandResult> {
  const sub = input.subcommand
  if (!input.worker && (sub === 'child' || sub === 'dispatch')) {
    const [operation, ...positionals] = input.positionals
    const allowed = sub === 'child'
      ? ['start', 'list', 'get', 'send', 'stop', 'dispatches', 'read', 'wait']
      : ['bots', 'start', 'send', 'read', 'wait']
    if (!operation || !allowed.includes(operation) ||
        (sub === 'child' && (input.flags.all || input.flags.scope === 'bot')) ||
        (operation === 'start' && (sub === 'dispatch') !== Boolean(stringFlag(input.flags, 'bot', 'target-bot')))) {
      return { exitCode: 2, error: createHarborError('INVALID_ARGUMENT',
        'Usage: harbor session child start --workspace NAME --prompt TEXT | session dispatch start --bot BOT --prompt TEXT') }
    }
    return runAgentCommand({ ...input, worker: true, relation: sub, subcommand: operation, positionals })
  }
  const envHome = process.env.HARBOR_HOME?.trim()
  const sameHome = !input.harborHome || !envHome || resolve(input.harborHome) === resolve(envHome)
  const isManagedEnv =
    sameHome &&
    Boolean(
      process.env.HARBOR_MANAGED_AGENT?.trim() ||
        process.env.HARBOR_SESSION_ID?.trim() ||
        process.env.HARBOR_BOT_SESSION_ID?.trim() ||
        process.env.HARBOR_WORKER_OWNER?.trim()
    )
  const isLeafManagedEnv =
    sameHome &&
    (Boolean(process.env.HARBOR_WORKER_OWNER?.trim()) ||
      (isManagedEnv && !process.env.HARBOR_BOT_ID?.trim()))
  if (isManagedEnv && sub === 'approve') {
    return {
      exitCode: 1,
      error: createHarborError(
        'UNAUTHORIZED',
        '受管 Agent 进程无权自行或代为批准工具权限（agent.approve）'
      )
    }
  }
  if (isLeafManagedEnv && (input.worker || sub === 'start' || sub === 'send')) {
    return {
      exitCode: 1,
      error: createHarborError('CONFLICT', 'Nested session control is not allowed')
    }
  }
  const parent= (sameHome ? process.env.HARBOR_BOT_SESSION_ID : undefined) || (input.worker?stringFlag(input.flags,'parent'):undefined)
  if (input.flags['independent-review'] !== undefined &&
      (input.flags['independent-review'] !== true || !input.worker || sub !== 'start' ||
       input.flags.bot !== undefined || input.flags['target-bot'] !== undefined)) {
    return { exitCode: 2, error: createHarborError('INVALID_ARGUMENT', 'Use --independent-review only for a project Worker start') }
  }
  const taskId = stringFlag(input.flags, 'task', 'task-id')
  if (input.worker && (input.flags.task !== undefined || input.flags['task-id'] !== undefined) && !taskId?.trim()) {
    return { exitCode: 2, error: createHarborError('INVALID_ARGUMENT', 'Expected --task ID') }
  }
  if(input.worker && sub!=='start' && sub!=='send'){
    const methods:Record<string,string>={bots:'worker.bots',list:'worker.list',get:'worker.get',stop:'worker.stop',
      dispatches:'worker.dispatches',read:'worker.read',wait:'worker.wait'}
    if(!sub||!Object.hasOwn(methods,sub))return {exitCode:2,error:createHarborError('INVALID_ARGUMENT','Unknown session operation')}
    const scopeFlag = stringFlag(input.flags, 'scope')
    if (scopeFlag !== undefined && scopeFlag !== 'session' && scopeFlag !== 'bot') {
      return {
        exitCode: 2,
        error: createHarborError('INVALID_ARGUMENT', `Invalid --scope "${scopeFlag}". Expected "session" or "bot".`)
      }
    }
    const offsetParsed = parseNonNegativeIntFlag(input.flags, 'offset')
    if (!offsetParsed.ok) {
      return { exitCode: 2, error: createHarborError('INVALID_ARGUMENT', offsetParsed.message) }
    }
    let limitVal: number | undefined
    if (input.flags.limit !== undefined) {
      limitVal = parsePositiveIntFlag(input.flags, 'limit')
      if (limitVal === undefined) {
        return {
          exitCode: 2,
          error: createHarborError('INVALID_ARGUMENT', 'Invalid --limit value: expected positive integer')
        }
      }
    }
    const allFlag = input.flags.all === true
    if (sub === 'stop') {
      const targets = [...input.positionals]
      if (input.flags.id !== undefined) targets.push(stringFlag(input.flags, 'id') ?? '')
      if (allFlag ? targets.length !== 0 : targets.length !== 1 || !targets[0]?.trim()) {
        return {
          exitCode: 2,
          error: createHarborError('INVALID_ARGUMENT', 'Usage: harbor worker stop <--id ID | --all>')
        }
      }
    }
    const rawDispatch = stringFlag(input.flags, 'dispatch')
    const rawDispatchTokens = (rawDispatch ? rawDispatch.split(',') : input.positionals)
      .map((s) => s.trim())
      .filter(Boolean)
    const dispatchIds =
      sub === 'wait' && rawDispatchTokens.length > 1 ? rawDispatchTokens : undefined
    const singleDispatch =
      dispatchIds === undefined ? (rawDispatch ?? input.positionals[0]) : undefined
    const client=await connectRpcClient({harborHome:input.harborHome})
    if(!client.ok)return {exitCode:1,error:client.error}
    try{
      const timeoutMs=parsePositiveIntFlag(input.flags,'timeout-ms')??DEFAULT_WAIT_TIMEOUT_MS
      const workspace=stringFlag(input.flags,'workspace','project')
      const envBotId = sameHome ? process.env.HARBOR_BOT_ID?.trim() : undefined
      const botId = stringFlag(input.flags, 'bot') ?? (scopeFlag === 'bot' || allFlag ? envBotId : undefined)
      const result=await client.value.call(methods[sub]!,{
        ...(input.relation ? { relation: input.relation } : {}),
        ...(sub !== 'wait' && sub !== 'read'
          ? { sessionId: stringFlag(input.flags, 'id') ?? (!allFlag ? input.positionals[0] : undefined) }
          : { ...(stringFlag(input.flags, 'id') ? { sessionId: stringFlag(input.flags, 'id') } : {}) }),
        ...(singleDispatch && (sub !== 'stop' || rawDispatch) ? { dispatchId: singleDispatch } : {}),
        ...(sub === 'stop' && taskId ? { taskId } : {}),
        ...(dispatchIds ? { dispatchIds } : {}),
        ...(allFlag ? { all: true } : {}),
        ...(scopeFlag ? { scope: scopeFlag } : {}),
        ...(botId ? { botId } : {}),
        ...(offsetParsed.value !== undefined ? { offset: offsetParsed.value } : {}),
        ...(limitVal !== undefined ? { limit: limitVal } : {}),
        parentSessionId:parent,fromBotSession: sameHome ? process.env.HARBOR_BOT_SESSION_ID : undefined,
        workspaceId:workspace?await resolveWorkspaceTarget(client.value,workspace):undefined,
        timeoutMs
      },timeoutMs+10000)
      return result.ok?{exitCode:0,data:result.value,text:JSON.stringify(result.value,null,2)}:{exitCode:1,error:result.error}
    }finally{await client.value.close()}
  }
  const pluginSubs = ['init', 'validate', 'pack', 'install', 'uninstall', 'update', 'plugins']
  if (!input.worker && sub && pluginSubs.includes(sub)) {
    return runAgentPluginSubcommand(input, isManagedEnv)
  }

  if (sub === 'handoff') return runHandoff(input)
  const validSubs = [
    'start',
    'send',
    'list',
    'ls',
    'read',
    'history',
    'status',
    'hibernate',
    ...SESSION_METHODS.keys(),
    'approve',
    'events',
    ...pluginSubs
  ]
  if (!sub || !validSubs.includes(sub)) {
    return {
      exitCode: 2,
      error: createHarborError(
        'INVALID_ARGUMENT',
        `Unknown agent/session subcommand "${sub ?? ''}". Usage: harbor session <${validSubs.join('|')}> [--json]`
      )
    }
  }

  if (sub === 'start') {
    const rawWorkspace = stringFlag(input.flags, 'project', 'ws', 'workspace')
    const delegateTargetBot = input.worker ? stringFlag(input.flags, 'bot', 'target-bot') : undefined
    const delegateTargetHost = input.worker ? stringFlag(input.flags, 'host', 'target-host') : undefined

    if (input.worker && delegateTargetBot) {
      if (rawWorkspace) {
        return {
          exitCode: 2,
          error: createHarborError(
            'INVALID_ARGUMENT',
            'Specify either --workspace (same-host project child session) or --bot (Bot delegation), not both.'
          )
        }
      }
      if (input.flags.worktree !== undefined || input.flags.branch !== undefined) {
        return {
          exitCode: 2,
          error: createHarborError(
            'INVALID_ARGUMENT',
            'Bot delegation runs in the target Bot home directory and does not accept --worktree or --branch.'
          )
        }
      }
      if (process.env.HARBOR_DELEGATED_BY?.trim()) {
        return {
          exitCode: 1,
          error: createHarborError('CONFLICT', '受委派的子 Bot 会话不能再次向其他 Bot 转包委派（限 1 跳）')
        }
      }
      const initialPrompt = stringFlag(input.flags, 'prompt')
      if (!initialPrompt) {
        return {
          exitCode: 2,
          error: createHarborError(
            'INVALID_ARGUMENT',
            'Missing --prompt <text>. Usage: harbor session dispatch start --bot <botIdOrName> [--host <hostIdOrName>] --prompt <text>'
          )
        }
      }
      const title = stringFlag(input.flags, 'title')
      if (input.flags.safety !== undefined) {
        return {
          exitCode: 2,
          error: createHarborError(
            'INVALID_ARGUMENT',
            'harbor session dispatch start does not accept --safety; permissions use the target default and can be changed in the workbench'
          )
        }
      }
      if (
        input.flags.agent !== undefined ||
        input.flags.kind !== undefined ||
        input.flags.model !== undefined ||
        input.flags.speed !== undefined || input.flags.effort !== undefined
      ) {
        return {
          exitCode: 2,
          error: createHarborError(
            'INVALID_ARGUMENT',
            'Delegating to another Bot uses that Bot\'s own configuration; do not pass --agent, --model, --effort, or --speed'
          )
        }
      }
      const shouldWait = Boolean(input.flags.wait)
      const waitTimeoutMs =
        parsePositiveIntFlag(input.flags, 'timeout-ms') ?? DEFAULT_WAIT_TIMEOUT_MS
      const clientRes = await connectRpcClient({ harborHome: input.harborHome })
      if (!clientRes.ok) return { exitCode: 1, error: clientRes.error }
      try {
        const res = await clientRes.value.call<SessionRecord & { readonly dispatchId?: string }>(
          RPC_METHOD.WORKER_START,
          {
            parentSessionId: parent,
            fromBotSession: sameHome ? process.env.HARBOR_BOT_SESSION_ID : undefined,
            taskId, targetBotId: delegateTargetBot,
            ...(delegateTargetHost ? { targetHost: delegateTargetHost } : {}),
            requestId: stringFlag(input.flags, 'request-id'),
            ...(title ? { title } : {}),
            initialPrompt
          },
          RPC_POLICIES[RPC_METHOD.WORKER_START].timeoutMs
        )
        if (!res.ok) return { exitCode: 1, error: res.error }
        const session = res.value
        if (shouldWait && session.dispatchId) {
          const waitRes = await clientRes.value.call<{
            readonly dispatch: unknown
            readonly summary?: CliTurnSummary
          }>(
            RPC_METHOD.WORKER_WAIT,
            {
              dispatchId: session.dispatchId,
              parentSessionId: parent,
              fromBotSession: process.env.HARBOR_BOT_SESSION_ID,
              timeoutMs: waitTimeoutMs
            },
            waitTimeoutMs + 10_000
          )
          if (!waitRes.ok) return { exitCode: 1, error: waitRes.error }
          return {
            exitCode: 0,
            data: { sessionId: session.sessionId, dispatchId: session.dispatchId, ...waitRes.value },
            text: waitRes.value.summary ? formatTurnSummary(waitRes.value.summary) : JSON.stringify(waitRes.value, null, 2)
          }
        }
        return {
          exitCode: 0,
          data: session,
          text: `Delegated task to Bot session ${session.sessionId}${session.dispatchId ? ` (${session.dispatchId})` : ''}`
        }
      } finally {
        await clientRes.value.close()
      }
    }

    if (!rawWorkspace) {
      if (input.worker && delegateTargetHost) {
        return {
          exitCode: 2,
          error: createHarborError(
            'INVALID_ARGUMENT',
            'Cross-host delegation requires --bot <botIdOrName> along with --host <hostIdOrName>; project child sessions only run on the current host.'
          )
        }
      }
      return {
        exitCode: 2,
        error: createHarborError(
          'INVALID_ARGUMENT',
          'Missing --project <nameOrId> (or --ws <workspaceId>). Usage: harbor session start --project <nameOrId> [--kind <antigravity|codex|claude>] [--title <title>] [--prompt <text>] [--wait]'
        )
      }
    }
    if (input.worker && delegateTargetHost) {
      return {
        exitCode: 2,
        error: createHarborError(
          'INVALID_ARGUMENT',
          '项目子会话 仅限在当前 Bot 所在主机启动；跨主机协作请使用 --bot <botIdOrName> --host <hostIdOrName>'
        )
      }
    }

    const envBotId = sameHome ? process.env.HARBOR_BOT_ID?.trim() : undefined
    const createdByBotId = envBotId || stringFlag(input.flags, 'bot')
    const createdBySessionId = envBotId && envBotId === createdByBotId
      ? process.env.HARBOR_BOT_SESSION_ID?.trim() : undefined
    if (input.flags.safety !== undefined) {
      return {
        exitCode: 2,
        error: createHarborError(
          'INVALID_ARGUMENT',
          'harbor session child start does not accept --safety; permissions inherit automatically and can be changed in the workbench'
        )
      }
    }
    const explicitAgent = stringFlag(input.flags, 'agent') ?? stringFlag(input.flags, 'kind') ?? input.positionals[0]
    const defaultKind = createdByBotId ? 'antigravity' : 'claude'
    const agentKind = explicitAgent ?? defaultKind
    const modeFlag = stringFlag(input.flags, 'mode') ?? 'structured'
    if (modeFlag !== 'structured' && modeFlag !== 'pty') {
      return {
        exitCode: 2,
        error: createHarborError(
          'INVALID_ARGUMENT',
          `Invalid --mode "${modeFlag}". Expected "structured" or "pty".`
        )
      }
    }

    const title = stringFlag(input.flags, 'title')
    const initialPrompt = stringFlag(input.flags, 'prompt')
    const model = stringFlag(input.flags, 'model')
    const effort = stringFlag(input.flags, 'effort')
    const useWorktree = Boolean(input.flags.worktree)
    const reuseSessionId = stringFlag(input.flags, 'session')
    if (input.worker && input.flags.session !== undefined && (!reuseSessionId || input.flags.new || useWorktree)) {
      return { exitCode: 2, error: createHarborError('INVALID_ARGUMENT', 'Expected --session ID without --new or --worktree') }
    }
    const branchFlag =
      stringFlag(input.flags, 'branch') ??
      (typeof input.flags.worktree === 'string' && input.flags.worktree.trim().length > 0
        ? input.flags.worktree.trim()
        : undefined)
    if (!useWorktree && input.flags.branch !== undefined) {
      return {
        exitCode: 2,
        error: createHarborError(
          'INVALID_ARGUMENT',
          '--branch requires --worktree. Usage: harbor session child start --workspace <project> --worktree [--branch <name>] --prompt <text>'
        )
      }
    }
    if (!input.worker && useWorktree) {
      return {
        exitCode: 2,
        error: createHarborError(
          'INVALID_ARGUMENT',
          '--worktree is a harbor session child start option; for standalone project worktrees use harbor ws create'
        )
      }
    }
    const shouldWait = Boolean(input.flags.wait)
    const waitTimeoutMs =
      parsePositiveIntFlag(input.flags, 'timeout-ms') ?? DEFAULT_WAIT_TIMEOUT_MS

    const clientRes = await connectRpcClient({ harborHome: input.harborHome })
    if (!clientRes.ok) return { exitCode: 1, error: clientRes.error }

    try {
      const workspaceId = await resolveWorkspaceTarget(clientRes.value, rawWorkspace)
      const method = input.worker ? RPC_METHOD.WORKER_START : RPC_METHOD.AGENT_CREATE
      const res = await clientRes.value.call<SessionRecord & { readonly dispatchId?: string }>(
        method,
        {
          workspaceId,
          cwd: stringFlag(input.flags, 'cwd'),
          ...(useWorktree ? { worktree: true } : {}),
          ...(branchFlag ? { branch: branchFlag } : {}),
          ...(input.worker ? { parentSessionId: parent, taskId, independentReview: input.flags['independent-review'] === true, reuseSessionId, newSession: Boolean(input.flags.new) } : {}),
          requestId:stringFlag(input.flags,'request-id'),
          ...(explicitAgent || !input.worker ? { agentKind } : {}),
          ...(!explicitAgent ? { useDefaultAgent: true } : {}),
          mode: modeFlag,
          ...(title ? { title } : {}),
          ...(initialPrompt ? { initialPrompt } : {}),
          ...(model ? { model } : {}),
          speed: stringFlag(input.flags, 'speed'),
          ...(effort ? { effort } : {}),
          ...(createdBySessionId ? { createdBySessionId } : {}),
          ...(createdByBotId ? { createdByBotId } : {})
        },
        RPC_POLICIES[method].timeoutMs
      )
      if (!res.ok) return { exitCode: 1, error: res.error }
      const session = res.value

      if (shouldWait && modeFlag === 'structured') {
        if (input.worker && session.dispatchId) {
          const waitRes = await clientRes.value.call<{
            readonly dispatch: unknown
            readonly summary?: CliTurnSummary
          }>(
            RPC_METHOD.WORKER_WAIT,
            {
              dispatchId: session.dispatchId,
              parentSessionId: parent,
              fromBotSession: sameHome ? process.env.HARBOR_BOT_SESSION_ID : undefined,
              timeoutMs: waitTimeoutMs
            },
            waitTimeoutMs + 10_000
          )
          if (!waitRes.ok) return { exitCode: 1, error: waitRes.error }
          return {
            exitCode: 0,
            data: {
              sessionId: session.sessionId,
              workspaceId: session.workspaceId,
              dispatchId: session.dispatchId,
              session,
              ...waitRes.value
            },
            text: waitRes.value.summary
              ? formatTurnSummary(waitRes.value.summary)
              : JSON.stringify(waitRes.value, null, 2)
          }
        }
        const waitRes = await clientRes.value.call<CliTurnSummary>(
          RPC_METHOD.AGENT_WAIT_TURN,
          {
            sessionId: session.sessionId,
            fromBotSession: createdBySessionId,
            afterSeq: 0,
            timeoutMs: waitTimeoutMs
          },
          waitTimeoutMs + 10_000
        )
        if (!waitRes.ok) return { exitCode: 1, error: waitRes.error }
        return {
          exitCode: 0,
          data: {
            sessionId: session.sessionId,
            workspaceId: session.workspaceId,
            session,
            summary: waitRes.value
          },
          text: formatTurnSummary(waitRes.value)
        }
      }

      return {
        exitCode: 0,
        data: session,
        text: `Started ${session.agentKind ?? agentKind} agent session ${session.sessionId} in workspace ${session.workspaceId} (${session.agentMode})`
      }
    } finally {
      await clientRes.value.close()
    }
  }

  if (sub === 'send') {
    const sessionId = stringFlag(input.flags, 'id', 'session') ?? input.positionals[0]
    const content =
      stringFlag(input.flags, 'prompt', 'message', 'text') ??
      (typeof input.flags.id === 'string' || typeof input.flags.session === 'string'
        ? input.positionals[0]
        : input.positionals[1])

    if (!sessionId || !content) {
      return {
        exitCode: 2,
        error: createHarborError(
          'INVALID_ARGUMENT',
          'Missing --id <sessionId> or --prompt <text>. Usage: harbor session send --id <sessionId> --prompt <text> [--wait]'
        )
      }
    }

    const shouldWait = Boolean(input.flags.wait)
    const interrupt = Boolean(input.flags.interrupt)
    const waitTimeoutMs =
      parsePositiveIntFlag(input.flags, 'timeout-ms') ?? DEFAULT_WAIT_TIMEOUT_MS

    const clientRes = await connectRpcClient({ harborHome: input.harborHome })
    if (!clientRes.ok) return { exitCode: 1, error: clientRes.error }

    try {
      const method = input.worker ? RPC_METHOD.WORKER_SEND : RPC_METHOD.AGENT_SEND_TURN
      const sendRes = await clientRes.value.call<{
        readonly sessionId: string
        readonly sent: boolean
        readonly beforeSeq?: number
        readonly dispatchId?: string
      }>(
        method,
        {
          sessionId,
          ...(input.worker ? { taskId, parentSessionId: parent, relation: input.relation, dispatchId: stringFlag(input.flags, 'dispatch') } : {}),
          requestId:stringFlag(input.flags,'request-id'),
          content,
          ...(process.env.HARBOR_BOT_SESSION_ID ? { fromBotSession: process.env.HARBOR_BOT_SESSION_ID } : {}),
          ...(interrupt ? { interrupt: true } : {})
        },
        RPC_POLICIES[method].timeoutMs
      )
      if (!sendRes.ok) return { exitCode: 1, error: sendRes.error }

      if (shouldWait) {
        if (input.worker && sendRes.value.dispatchId) {
          const dispatchId = sendRes.value.dispatchId
          const waitRes = await clientRes.value.call<{
            readonly dispatch: unknown
            readonly summary?: CliTurnSummary
          }>(
            RPC_METHOD.WORKER_WAIT,
            {
              dispatchId,
              parentSessionId: parent,
              fromBotSession: process.env.HARBOR_BOT_SESSION_ID,
              timeoutMs: waitTimeoutMs
            },
            waitTimeoutMs + 10_000
          )
          if (!waitRes.ok) return { exitCode: 1, error: waitRes.error }
          return {
            exitCode: 0,
            data: waitRes.value.summary ?? waitRes.value,
            text: waitRes.value.summary ? formatTurnSummary(waitRes.value.summary) : JSON.stringify(waitRes.value, null, 2)
          }
        }
        const waitRes = await clientRes.value.call<CliTurnSummary>(
          RPC_METHOD.AGENT_WAIT_TURN,
          {
            sessionId,
            fromBotSession: process.env.HARBOR_BOT_SESSION_ID,
            afterSeq: sendRes.value.beforeSeq ?? 0,
            timeoutMs: waitTimeoutMs
          },
          waitTimeoutMs + 10_000
        )
        if (!waitRes.ok) return { exitCode: 1, error: waitRes.error }
        return {
          exitCode: 0,
          data: waitRes.value,
          text: formatTurnSummary(waitRes.value)
        }
      }

      return {
        exitCode: 0,
        data: sendRes.value,
        text: `Sent prompt to session ${sessionId}`
      }
    } finally {
      await clientRes.value.close()
    }
  }

  if (sub === 'list' || sub === 'ls') {
    const rawWorkspace = stringFlag(input.flags, 'project', 'ws', 'workspace')
    const includeInternal = Boolean(input.flags.all)

    const clientRes = await connectRpcClient({ harborHome: input.harborHome })
    if (!clientRes.ok) return { exitCode: 1, error: clientRes.error }

    try {
      const workspaceId = rawWorkspace
        ? await resolveWorkspaceTarget(clientRes.value, rawWorkspace)
        : undefined
      const res = await clientRes.value.call<readonly SessionRecord[]>(
        RPC_METHOD.SESSION_LIST,
        {
          ...(workspaceId ? { workspaceId } : {}),
          ...(input.flags['include-archived'] === true ? { includeArchived: true } : {})
        }
      )
      if (!res.ok) return { exitCode: 1, error: res.error }
      const filtered = includeInternal
        ? res.value
        : res.value.filter((s) => s.workspaceId !== BOT_INTERNAL_WORKSPACE_ID && !s.botId)
      return {
        exitCode: 0,
        data: filtered,
        text: formatSessionList(filtered)
      }
    } finally {
      await clientRes.value.close()
    }
  }

  if (sub === 'history') {
    const owner = process.env.HARBOR_SESSION_ID?.trim() || process.env.HARBOR_BOT_SESSION_ID?.trim()
    const sessionId = stringFlag(input.flags, 'id', 'session') ?? input.positionals[0] ?? owner
    if ((owner || process.env.HARBOR_MANAGED_AGENT || process.env.HARBOR_WORKER_OWNER || process.env.HARBOR_BOT_ID) &&
        (!sameHome || !owner)) {
      return { exitCode: 1, error: createHarborError('UNAUTHORIZED', '回查历史需要本机受管会话身份') }
    }
    if (!sessionId) return { exitCode: 2, error: createHarborError('INVALID_ARGUMENT', 'Missing session id') }
    const query: Record<string, unknown> = { sessionId, search: input.flags.search }
    for (const key of ['from', 'to', 'recent', 'detail', 'limit', 'before', 'offset']) {
      const raw = input.flags[key]
      if (raw === undefined) continue
      if (typeof raw !== 'string' || !/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw))) {
        return { exitCode: 2, error: createHarborError('INVALID_ARGUMENT', 'Invalid --' + key) }
      }
      query[key] = Number(raw)
    }
    const client = await connectRpcClient({ harborHome: input.harborHome })
    if (!client.ok) return { exitCode: 1, error: client.error }
    try {
      const res = await client.value.call<{
        items: { seq: number; endSeq: number; role: string; text: string; truncated: boolean; nextDetail?: number }[]
        nextBefore?: number
        incomplete: boolean
      }>(RPC_METHOD.SESSION_HISTORY, query)
      if (!res.ok) return { exitCode: 1, error: res.error }
      const lines = res.value.items.map(row =>
        `[#${row.seq}–${row.endSeq}] ${row.role}: ${JSON.stringify(row.text)}` +
        (row.nextDetail ? ` … --detail ${row.nextDetail} --offset 0` : row.truncated ? ` … --detail ${row.seq} --offset ${Number(query.offset ?? 0) + row.text.length}` : ''))
      if (res.value.nextBefore) lines.push('More: --before ' + res.value.nextBefore)
      if (res.value.incomplete) lines.push('Incomplete history')
      return { exitCode: 0, data: res.value, text: lines.join('\n') }
    } finally {
      await client.value.close()
    }
  }

  if (sub === 'read' || sub === 'status') {
    const sessionId = stringFlag(input.flags, 'id', 'session') ?? input.positionals[0]
    if (!sessionId) {
      return {
        exitCode: 2,
        error: createHarborError(
          'INVALID_ARGUMENT',
          'Missing --id <sessionId>. Usage: harbor session read --id <sessionId> [--json]'
        )
      }
    }

    const clientRes = await connectRpcClient({ harborHome: input.harborHome })
    if (!clientRes.ok) return { exitCode: 1, error: clientRes.error }

    try {
      const res = await clientRes.value.call<CliTurnSummary>(RPC_METHOD.AGENT_READ_SUMMARY, {
        fromBotSession: process.env.HARBOR_BOT_SESSION_ID,
        sessionId
      })
      if (!res.ok) return { exitCode: 1, error: res.error }
      return {
        exitCode: 0,
        data: res.value,
        text: formatTurnSummary(res.value)
      }
    } finally {
      await clientRes.value.close()
    }
  }

  if (sub === 'hibernate') {
    const sessionId = stringFlag(input.flags, 'id', 'session') ?? input.positionals[0]
    if (!sessionId) {
      return {
        exitCode: 2,
        error: createHarborError(
          'INVALID_ARGUMENT',
          'Missing --id <sessionId>. Usage: harbor session hibernate --id <sessionId> [--json]'
        )
      }
    }

    const clientRes = await connectRpcClient({ harborHome: input.harborHome })
    if (!clientRes.ok) return { exitCode: 1, error: clientRes.error }

    try {
      const res = await clientRes.value.call<{ readonly session: SessionRecord }>(
        RPC_METHOD.AGENT_HIBERNATE,
        { sessionId }
      )
      if (!res.ok) return { exitCode: 1, error: res.error }
      return {
        exitCode: 0,
        data: {
          sessionId,
          status: res.value.session.status,
          session: res.value.session
        },
        text: `Hibernated session ${sessionId} (status=${res.value.session.status})`
      }
    } finally {
      await clientRes.value.close()
    }
  }

  const method = SESSION_METHODS.get(sub)
  if (method) {
    const invalid = (message: string) => ({
      exitCode: 2, error: createHarborError('INVALID_ARGUMENT', message)
    })
    if (input.flags.remove !== undefined) {
      return invalid('The --remove option was retired. Archive first, then use session delete <id> --confirm.')
    }
    const ids = [stringFlag(input.flags, 'id'), stringFlag(input.flags, 'session'), ...input.positionals]
      .filter(Boolean)
    const sessionId = ids[0]
    if (!sessionId?.trim() || ids.length !== 1) return invalid('Specify exactly one session ID.')
    const title = stringFlag(input.flags, 'title')?.trim()
    if (sub === 'rename' && !title) return invalid('Specify the new session name with --title <name>.')
    if (sub === 'delete' && input.flags.confirm !== true) {
      return invalid('Permanent deletion of an archived session requires --confirm.')
    }

    const clientRes = await connectRpcClient({ harborHome: input.harborHome })
    if (!clientRes.ok) return { exitCode: 1, error: clientRes.error }

    try {
      const res = await clientRes.value.call(method, {
        sessionId,
        ...(sub === 'rename' ? { title } : {}),
        ...(sub === 'delete' ? { confirm: true } : {})
      })
      if (!res.ok) return { exitCode: 1, error: res.error }
      return {
        exitCode: 0,
        data: res.value,
        text: method === RPC_METHOD.SESSION_STOP ? `Stopped session ${sessionId}` : undefined
      }
    } finally {
      await clientRes.value.close()
    }
  }

  if (sub === 'approve') {
    const sessionId = stringFlag(input.flags, 'session') ?? input.positionals[0]
    const requestId =
      stringFlag(input.flags, 'request') ??
      (typeof input.flags.session === 'string' ? input.positionals[0] : input.positionals[1])

    if (!sessionId || !requestId) {
      return {
        exitCode: 2,
        error: createHarborError(
          'INVALID_ARGUMENT',
          'Missing sessionId or requestId. Usage: harbor agent approve <sessionId> <requestId> [--decision <allow|deny>|--deny] [--reason <text>]'
        )
      }
    }

    const decisionFlag = stringFlag(input.flags, 'decision')
    const decision = input.flags.deny ? 'deny' : (decisionFlag ?? 'allow')
    if (decision !== 'allow' && decision !== 'deny') {
      return {
        exitCode: 2,
        error: createHarborError(
          'INVALID_ARGUMENT',
          `Invalid decision "${decision}". Expected "allow" or "deny".`
        )
      }
    }

    const reason = stringFlag(input.flags, 'reason')

    const clientRes = await connectRpcClient({ harborHome: input.harborHome })
    if (!clientRes.ok) return { exitCode: 1, error: clientRes.error }

    try {
      const res = await clientRes.value.call(RPC_METHOD.AGENT_APPROVE, {
        sessionId,
        requestId,
        decision,
        ...(reason ? { reason } : {})
      })
      if (!res.ok) return { exitCode: 1, error: res.error }
      return {
        exitCode: 0,
        data: { sessionId, requestId, decision, ...(reason ? { reason } : {}) },
        text: `Resolved approval ${requestId} on ${sessionId} with decision "${decision}"`
      }
    } finally {
      await clientRes.value.close()
    }
  }

  // events
  const sessionId = stringFlag(input.flags, 'session') ?? input.positionals[0] ?? 'all'
  const afterRaw = stringFlag(input.flags, 'after')
  let afterSeq: number | undefined
  if (afterRaw !== undefined) {
    afterSeq = Number.parseInt(afterRaw, 10)
    if (Number.isNaN(afterSeq) || afterSeq < 0) {
      return {
        exitCode: 2,
        error: createHarborError('INVALID_ARGUMENT', `Invalid --after value: ${afterRaw}`)
      }
    }
  }

  const limitRaw = stringFlag(input.flags, 'limit')
  let limit: number | undefined
  if (limitRaw !== undefined) {
    limit = Number.parseInt(limitRaw, 10)
    if (Number.isNaN(limit) || limit <= 0) {
      return {
        exitCode: 2,
        error: createHarborError('INVALID_ARGUMENT', `Invalid --limit value: ${limitRaw}`)
      }
    }
  }

  const clientRes = await connectRpcClient({ harborHome: input.harborHome })
  if (!clientRes.ok) return { exitCode: 1, error: clientRes.error }
  const client = clientRes.value

  const writeOut = input.stdout ?? ((line: string) => process.stdout.write(`${line}\n`))

  return new Promise<AgentCommandResult>((resolveEvents) => {
    let count = 0
    let finished = false

    const finish = async (result: AgentCommandResult): Promise<void> => {
      if (finished) return
      finished = true
      process.removeListener('SIGINT', onSignal)
      process.removeListener('SIGTERM', onSignal)
      unsubFrame()
      unsubClose()
      await client.close()
      resolveEvents(result)
    }

    const onSignal = (): void => {
      void finish({ exitCode: 0, streamed: true })
    }

    const cursors = new Map<string, number>()
    const pending: AgentEventEnvelope[] = []
    let pendingBytes = 0
    let replaying = true
    const emitEnvelope = (envelope: AgentEventEnvelope): void => {
      if (finished || envelope.seq <= (cursors.get(envelope.sessionId) ?? afterSeq ?? 0)) return
      cursors.set(envelope.sessionId, envelope.seq)
      if (sessionId !== 'all' && envelope.sessionId !== sessionId) return
      if (input.json) {
        writeOut(JSON.stringify(envelope))
      } else {
        writeOut(formatAgentEventLine(envelope))
      }
      count += 1
      if (limit !== undefined && count >= limit) {
        void finish({ exitCode: 0, streamed: true })
      }
    }

    const unsubFrame = client.onFrame((frame) => {
      if (frame.kind !== FRAME_KIND.CTRL_EVENT) return
      const decoded = decodeJsonPayload<ServerEvent | AgentEventEnvelope>(frame.payload)
      if (!decoded.ok) return
      const payload = decoded.value
      if ('kind' in payload && payload.kind === 'agent.historyGap') {
        process.stderr.write(`Incomplete live event ${payload.payload.sessionId} #${payload.payload.seq}\n`)
        return
      }
      const envelope = 'kind' in payload && payload.kind === 'agent' ? payload.payload
        : 'event' in payload && 'sessionId' in payload ? payload : undefined
      if (!envelope || (sessionId !== 'all' && envelope.sessionId !== sessionId)) return
      if (!replaying) emitEnvelope(envelope)
      else if ((pendingBytes += frame.payload.byteLength) <= 8 * 1024 * 1024) pending.push(envelope)
      else void finish({ exitCode: 1, error: createHarborError('BACKPRESSURE', 'Live events overtook replay. Resume with --after.') })
    })

    const unsubClose = client.onClose(() => {
      void finish({ exitCode: 0, streamed: true })
    })

    process.once('SIGINT', onSignal)
    process.once('SIGTERM', onSignal)

    void replayHistory(client, sessionId, afterSeq ?? 0, emitEnvelope, () => finished)
      .then(error => {
        if (error) return finish({ exitCode: 1, error })
        replaying = false
        for (const event of pending) emitEnvelope(event)
        pending.length = 0
      })
      .catch(() => finish({ exitCode: 1, error: createHarborError('INTERNAL', 'Agent history replay failed') }))
  })
}
