import { resolve } from 'node:path'
import {
  createHarborError, pickProjectAgent, RPC_METHOD,
  type AgentCatalogEntry, type BotRecord
} from '@harbor/contracts'
import { connectRpcClient } from '../../rpc-client/index.js'
import type { ParsedArgv } from './argv-parser.js'

export async function runBot(input: Pick<ParsedArgv, 'subcommand' | 'flags' | 'positionals' | 'harborHome'>) {
  const { subcommand, flags, positionals, harborHome } = input
  const create = subcommand === 'create'
  const allowed = new Set(['home', 'json', 'name', 'purpose', create ? 'agent' : 'id'])
  const name = typeof flags.name === 'string' ? flags.name.trim() : ''
  const purpose = typeof flags.purpose === 'string' ? flags.purpose.trim() : undefined
  if ((!create && subcommand !== 'profile') || !name || positionals.length ||
      Object.keys(flags).some(key => !allowed.has(key)) ||
      (flags.purpose !== undefined && !purpose) ||
      (flags.agent !== undefined && (typeof flags.agent !== 'string' || !flags.agent.trim())) ||
      (!create && (typeof flags.id !== 'string' || !flags.id.trim() || !purpose))) {
    return { exitCode: 2, error: createHarborError('INVALID_ARGUMENT',
      'Usage: harbor bot create --name NAME [--purpose TEXT] [--agent KIND] | bot profile --id ID --name NAME --purpose TEXT') }
  }
  const sessionId = process.env.HARBOR_SESSION_ID?.trim() || process.env.HARBOR_BOT_SESSION_ID?.trim()
  const managed = Boolean(sessionId || process.env.HARBOR_MANAGED_AGENT || process.env.HARBOR_BOT_ID || process.env.HARBOR_WORKER_OWNER)
  if (managed && harborHome && (!process.env.HARBOR_HOME || resolve(harborHome) !== resolve(process.env.HARBOR_HOME))) {
    return { exitCode: 1, error: createHarborError('UNAUTHORIZED', 'Use the current session host.') }
  }
  const connection = await connectRpcClient({ harborHome,
    ...(managed ? { managedSessionId: sessionId, managedAgent: true, autoStart: false } : {})
  })
  if (!connection.ok) return { exitCode: 1, error: connection.error }
  const rpc = connection.value
  try {
    let agentKind = typeof flags.agent === 'string' ? flags.agent.trim() : undefined
    if (create && !managed) {
      const catalog = await rpc.call<AgentCatalogEntry[]>(RPC_METHOD.AGENT_CATALOG, {})
      if (!catalog.ok) return { exitCode: 1, error: catalog.error }
      const selected = pickProjectAgent(catalog.value, agentKind)
      if (!selected || (agentKind && selected !== agentKind)) {
        return { exitCode: 1, error: createHarborError('UNAVAILABLE', 'Choose an installed structured Agent on this host.') }
      }
      agentKind = selected
    }
    const result = create
      ? await rpc.call<BotRecord>(RPC_METHOD.BOT_CREATE, { name, purpose, ...(agentKind ? { agentKind } : {}) })
      : await rpc.call<BotRecord>(RPC_METHOD.BOT_UPDATE, { botId: flags.id, name, purpose })
    if (!result.ok) return { exitCode: 1, error: result.error }
    const { botId, agentKind: engine } = result.value
    return { exitCode: 0, data: { botId, agentKind: engine, name: result.value.name, purpose: result.value.purpose } }
  } finally {
    await rpc.close()
  }
}
