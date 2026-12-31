import { availableSpeeds, createHarborError, RPC_METHOD, type DefaultsRow } from '@harbor/contracts'
import { recheckAuthorization } from './requests.js'
import {
  auditSubjectForConn,
  rpcErr,
  rpcOk,
  withRequiredDep,
  type DispatcherContext,
  type RpcMethodTable
} from './rpc-helpers.js'

export function createSettingsHandlers({ deps }: DispatcherContext): RpcMethodTable {
  const { defaults, botService, agentSupervisor, eventBus, securityAudit } = deps
  const options = async (kind?: string) => (await deps.modelOptions?.(kind)) ?? []
  return {
    [RPC_METHOD.SETTINGS_READ]: withRequiredDep(
      () => defaults,
      'Settings unavailable',
      async (store, { id, params }) => {
        const discover = (params as { discoverModels?: string } | undefined)?.discoverModels
        const modelOptions = await options()
        if (discover) {
          const index = modelOptions.findIndex(
            (item) => item.kind === discover && item.onDemand && item.input === 'catalog'
          )
          if (index >= 0 && !modelOptions[index]!.models.length) {
            const found = (await options(discover)).find((item) => item.kind === discover)
            if (found) modelOptions[index] = found
          }
        }
        const codex = modelOptions.find((option) => option.kind === 'codex')?.models ?? []
        return rpcOk(id, { codex, modelOptions, rows: store.list() })
      }
    ),
    [RPC_METHOD.SETTINGS_SAVE]: withRequiredDep(
      () => defaults,
      'Settings unavailable',
      async (store, { id, params, conn }) => {
        const row = params as unknown as DefaultsRow & {
          values: DefaultsRow['values'] & { modelAgent?: string }
        }
        const invalid = () =>
          rpcErr(id, createHarborError('INVALID_ARGUMENT', 'Unsupported agent or model selection'))
        const notFound = () =>
          rpcErr(id, createHarborError('NOT_FOUND', 'Settings target unavailable'))

        const catalog = await agentSupervisor.catalog()
        const { agent, modelAgent, model, effort, speed, safetyMode, nativeLaunchMode, codexNetwork } = row.values

        let targetKind: string | undefined
        let targetBot: ReturnType<NonNullable<typeof botService>['get']> | undefined
        let normalizedValues: import('@harbor/contracts').RunDefaults

        if (row.scope === 'global') {
          if (row.id !== '') return notFound()
          if (
            model !== undefined ||
            speed !== undefined || effort !== undefined ||
            codexNetwork !== undefined ||
            safetyMode !== undefined ||
            nativeLaunchMode !== undefined ||
            modelAgent !== undefined
          ) {
            return invalid()
          }
          if (agent && !catalog.some((a) => a.kind === agent && a.supportsStructured)) {
            return invalid()
          }
          normalizedValues = {
            ...(agent ? { agent } : {})
          }
        } else if (row.scope === 'agent') {
          if (!row.id) return notFound()
          const entry = catalog.find((a) => a.kind === row.id)
          if (!entry) return notFound()
          if (!entry.supportsStructured) return invalid()
          if ((agent && agent !== row.id) || (modelAgent && modelAgent !== row.id)) {
            return invalid()
          }
          targetKind = row.id
          normalizedValues = {
            ...(model ? { model } : {}),
            ...(effort ? { effort } : {}),
            ...(speed ? { speed } : {}),
            ...(safetyMode ? { safetyMode } : {}),
            ...(nativeLaunchMode ? { nativeLaunchMode } : {})
          }
        } else {
          if (row.scope === 'workspace') {
            if (row.id === '__harbor_bots__' || !deps.workspaceService.get(row.id)) return notFound()
            if (!agent && Object.keys(row.values).length) return invalid()
          } else {
            targetBot = botService?.get(row.id)
            if (!targetBot) return notFound()
          }
          if (agent && !catalog.some((a) => a.kind === agent && a.supportsStructured)) {
            return invalid()
          }
          targetKind = agent ?? targetBot?.agentKind
          if (row.scope === 'workspace' && agent) {
            const entry = catalog.find(a => a.kind === agent)
            if (!entry?.installed || (safetyMode && entry.supportedSafetyModes &&
              !entry.supportedSafetyModes.includes(safetyMode))) return invalid()
          }
          if (modelAgent && modelAgent !== targetKind) {
            return invalid()
          }
          normalizedValues = {
            ...(model ? { model } : {}),
            ...(effort ? { effort } : {}),
            ...(speed ? { speed } : {}),
            ...(safetyMode ? { safetyMode } : {}),
            ...(nativeLaunchMode ? { nativeLaunchMode } : {})
          }
        }

        if (row.scope === 'workspace' && agent) normalizedValues.agent = agent
        if (codexNetwork !== undefined) {
          if (targetKind !== 'codex' || !['restricted', 'localhost', 'enabled'].includes(codexNetwork)) return invalid()
          normalizedValues.codexNetwork = codexNetwork
        }
        if (targetKind) {
          const catalogEntry = catalog.find((a) => a.kind === targetKind)
          if (safetyMode && nativeLaunchMode) return invalid()
          if (nativeLaunchMode) {
            if (nativeLaunchMode.agent !== targetKind) return invalid()
            if (
              !catalogEntry?.nativeLaunchModes?.some(
                (mode) => mode.value === nativeLaunchMode.value && !mode.disabled
              )
            ) {
              return rpcErr(
                id,
                createHarborError('INVALID_ARGUMENT', '该引擎未声明支持此启动模式，请在运行时选择')
              )
            }
          }

          if (model !== undefined || effort !== undefined || speed !== undefined) {
            const option = (await options(targetKind)).find((item) => item.kind === targetKind)
            if (speed && !availableSpeeds(option, model ?? (row.scope !== 'agent'
              ? store.list().find(r => r.scope === 'agent' && r.id === targetKind)?.values.model : undefined)).includes(speed)) return invalid()
            const declaredLevels =
              option?.effortLevels ??
              (catalogEntry?.effortLevels ? [...catalogEntry.effortLevels] : undefined)

            if (model !== undefined) {
              if (!option) return invalid()
              if (option.input === 'catalog') {
                const entry = option.models.find((m) => m.name === model)
                if (!entry || (effort && !entry.levels.includes(effort))) return invalid()
              } else if (effort) {
                if (!declaredLevels?.length || !declaredLevels.includes(effort)) return invalid()
              }
            } else if (effort !== undefined) {
              const inheritedModel =
                row.scope !== 'agent'
                  ? store.list().find((r) => r.scope === 'agent' && r.id === targetKind)?.values
                      .model
                  : undefined
              if (option?.input === 'catalog') {
                const matched = inheritedModel
                  ? option.models.find((m) => m.name === inheritedModel)
                  : undefined
                if (matched) {
                  if (!matched.levels.includes(effort)) return invalid()
                } else if (option.models.length > 0) {
                  if (!option.models.some((m) => m.levels.includes(effort))) return invalid()
                } else if (declaredLevels?.length) {
                  if (!declaredLevels.includes(effort)) return invalid()
                } else {
                  return invalid()
                }
              } else if (!declaredLevels?.length || !declaredLevels.includes(effort)) {
                return invalid()
              }
            }
          }
        }

        const auditTarget =
          row.scope === 'global'
            ? 'settings:global'
            : row.scope === 'agent'
              ? `agent:${row.id}`
              : `${row.scope}:${row.id}`

        const prevRow = store.list().find((r) => r.scope === row.scope && r.id === row.id)
        const isEnablingBypass = normalizedValues.safetyMode === 'bypass'
        const isLeavingBypass = prevRow?.values.safetyMode === 'bypass' && !isEnablingBypass
        const networkChanged = prevRow?.values.codexNetwork !== normalizedValues.codexNetwork
        if ((isEnablingBypass || networkChanged) && securityAudit) {
          await securityAudit.record({
            actionClass: 'privilege_increase',
            category: 'settings',
            action: isEnablingBypass ? 'settings.save.bypass' : 'settings.save.network',
            outcome: 'allowed',
            subject: auditSubjectForConn(conn),
            target: auditTarget,
            meta: {
              scope: row.scope,
              ...(networkChanged ? { codexNetwork: normalizedValues.codexNetwork ?? 'inherit' } : {}),
              safetyMode: normalizedValues.safetyMode,
              version: row.version
            }
          })
          const denied = recheckAuthorization(conn, RPC_METHOD.SETTINGS_SAVE, params, deps)
          if (denied) return rpcErr(id, denied)
        }

        const cleanRow: DefaultsRow = {
          scope: row.scope,
          id: row.id,
          version: row.version,
          values: normalizedValues
        }
        if (targetBot && targetKind) {
          if (!botService?.saveDefaults) return rpcErr(id, createHarborError('UNAVAILABLE', 'Bot settings unavailable'))
          const saved = await botService.saveDefaults(cleanRow, targetBot.agentKind, targetKind)
          if (!saved.ok) return rpcErr(id, saved.error)
        } else if (!store.save(cleanRow)) {
          return rpcErr(id, createHarborError('CONFLICT', 'Settings changed on another device'))
        }

        if (!isEnablingBypass && securityAudit) {
          await securityAudit.record({
            actionClass: isLeavingBypass ? 'privilege_reduction' : 'informational',
            category: 'settings',
            action: 'settings.save',
            outcome: 'allowed',
            subject: auditSubjectForConn(conn),
            target: auditTarget,
            meta: {
              scope: row.scope,
              safetyMode: normalizedValues.safetyMode ?? null,
              agent: normalizedValues.agent ?? targetKind ?? null,
              version: row.version
            }
          })
        }
        eventBus.publish({ kind: 'settings', payload: { type: 'settings.changed' } })
        return rpcOk(id, { ...cleanRow, version: row.version + 1 })
      }
    )
  }
}
