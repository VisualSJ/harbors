import {
  ADAPTER_API_VERSION, HARBOR_VERSION, WorkbenchAdapterList, WorkbenchModuleStatus,
  createHarborError, type PluginStatus, type RpcResponse
} from '@harbor/contracts'

export function adapterMetadata(id: string, params: unknown): RpcResponse {
  if (!WorkbenchAdapterList.safeParse(params).success)
    return { id, error: createHarborError('UNAUTHORIZED', 'Read-only adapter metadata') }
  // The UI loads agent.catalog separately. Do not refresh adapters or replace
  // that catalog with a second, incomplete snapshot.
  return { id, result: {
    hostApiVersion: ADAPTER_API_VERSION, harborVersion: HARBOR_VERSION,
    canManageLocal: false, rejected: [], linkedDirs: [], agentsDir: ''
  } }
}

export async function moduleStatus(
  id: string, params: unknown, read: (params: Record<string, unknown>) => Promise<unknown>
): Promise<RpcResponse> {
  const query = WorkbenchModuleStatus.safeParse(params)
  if (!query.success) return { id, error: createHarborError('UNAUTHORIZED', 'Read-only module status') }
  try {
    const rows = await read(query.data) as PluginStatus[]
    return { id, result: ['task', 'bot'].map(key => {
      const state = rows.find(row => row.id === key)?.business
      return { id: key, business: { version: 1, enabled: state?.version === 1 && state.enabled === true } }
    }) }
  } catch {
    return { id, error: createHarborError('UNAVAILABLE', 'Module status unavailable') }
  }
}
