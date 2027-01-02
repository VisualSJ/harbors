import {
  isTemporaryScopeId,
  resourceHost,
  temporaryScope,
  RPC_METHOD,
  type Result,
  type RequestResults,
  type WorkspaceEvent,
  type WorkspaceId,
  type WorkspaceInfo
} from '@harbor/contracts'
import { useEffect, useRef } from 'react'
import { create } from 'zustand'
import { sharedProtocolClient } from '../../protocol-client/index.js'

export interface RegisterWorkspaceParams {
  readonly host?:string
  readonly repoPath: string
  readonly name?: string
  readonly icon?: string | null
}

export interface CreateWorkspaceParams {
  readonly host?:string
  readonly repoPath: string
  readonly name: string
  readonly baseRef?: string
  readonly icon?: string | null
}

export interface WorkspacesState {
  readonly workspaces: readonly WorkspaceInfo[]
  readonly activeWorkspaceId: WorkspaceId | null
  readonly loadingWorkspaces: boolean
  readonly error: string | null

  setActiveWorkspace: (workspaceId: WorkspaceId | null) => void
  loadWorkspaces: () => Promise<boolean>
  registerWorkspace: (input: RegisterWorkspaceParams | { host: string; sessionId: string; confirmRegistration: true }) => Promise<WorkspaceInfo | null>
  createWorkspace: (input: CreateWorkspaceParams) => Promise<WorkspaceInfo | null>
  updateWorkspace: (workspaceId: WorkspaceId, icon: string | null) => Promise<WorkspaceInfo | null>
  removeWorkspace: (
    workspaceId: WorkspaceId,
    options?: { readonly deleteBranch?: boolean; readonly force?: boolean }
  ) => Promise<boolean>
  listDirectories: (path?: string, offset?: number, signal?: AbortSignal,host?:string) =>
    Promise<Result<RequestResults['workspace.directories']>>
  applyWorkspaceEvent: (event: WorkspaceEvent) => void
  clearError: () => void
  reset: () => void
}

function extractWorkspaceList(raw: unknown): Map<WorkspaceId, WorkspaceInfo> | null {
  const list = raw && typeof raw === 'object' && 'workspaces' in raw ? raw.workspaces : raw
  if (!Array.isArray(list)) return null
  const records = new Map<WorkspaceId, WorkspaceInfo>()
  for (const item of list) {
    if (!item || typeof item.workspaceId !== 'string' || !item.workspaceId.trim() ||
        records.has(item.workspaceId) || typeof item.name !== 'string' ||
        typeof item.path !== 'string' || typeof item.repoPath !== 'string' ||
        typeof item.branch !== 'string' || typeof item.isMainWorktree !== 'boolean' ||
        !Number.isFinite(item.createdAtMs)) return null
    records.set(item.workspaceId, item)
  }
  return records
}

function extractWorkspaceInfo(raw: unknown): WorkspaceInfo | null {
  if (!raw || typeof raw !== 'object') return null
  if ('workspaceId' in raw) return raw as WorkspaceInfo
  if ('workspace' in raw && (raw as { workspace?: unknown }).workspace) {
    return (raw as { workspace: WorkspaceInfo }).workspace
  }
  return null
}

function upsertWorkspace(
  list: readonly WorkspaceInfo[],
  workspace: WorkspaceInfo
): readonly WorkspaceInfo[] {
  const index = list.findIndex((item) => item.workspaceId === workspace.workspaceId)
  if (index === -1) {
    return [...list, workspace]
  }
  return list.map((item, idx) => (idx === index ? workspace : item))
}

const initialState = {
  workspaces: [] as readonly WorkspaceInfo[],
  activeWorkspaceId: null as WorkspaceId | null,
  loadingWorkspaces: false,
  error: null as string | null
}

// Latest list request owns its event overlay, including removals before the first list.
let pendingList: Map<WorkspaceId, WorkspaceInfo | null> | null = null

const remoteWorkspaceListeners = new Set<(workspace: WorkspaceInfo) => void>()

export function subscribeRemoteWorkspaceUpdated(listener: (workspace: WorkspaceInfo) => void): () => void {
  remoteWorkspaceListeners.add(listener)
  return () => { remoteWorkspaceListeners.delete(listener) }
}

export const useWorkspacesStore = create<WorkspacesState>((set, get) => ({
  ...initialState,

  setActiveWorkspace: (workspaceId) => {
    set({ activeWorkspaceId: workspaceId })
  },

  loadWorkspaces: async () => {
    const changes = new Map<WorkspaceId, WorkspaceInfo | null>()
    pendingList = changes
    const connection = sharedProtocolClient.getConnectionSnapshot()
    set({ loadingWorkspaces: true, error: null })
    const res = await sharedProtocolClient.call<unknown>(RPC_METHOD.WORKSPACE_LIST)
    if (pendingList !== changes) return false
    pendingList = null
    if (connection !== sharedProtocolClient.getConnectionSnapshot()) {
      set({ loadingWorkspaces: false })
      return false
    }
    const records = res.ok ? extractWorkspaceList(res.value) : null
    if (!records) {
      set({ loadingWorkspaces: false, error: res.ok ? 'Invalid workspace.list response' : res.error.message })
      return false
    }
    for (const [id, workspace] of changes) {
      if (workspace) records.set(id, workspace)
      else records.delete(id)
    }
    const list = [...records.values()]
    const currentActive = get().activeWorkspaceId
    const activeStillExists =
      currentActive !== null &&
      (isTemporaryScopeId(currentActive) || Boolean(resourceHost(currentActive)) || list.some((w) => w.workspaceId === currentActive))
    set({
      workspaces: list,
      activeWorkspaceId: activeStillExists ? currentActive : (list[0]?.workspaceId ?? null),
      loadingWorkspaces: false
    })
    return true
  },

  registerWorkspace: async (input) => {
    const connection = sharedProtocolClient.getConnectionSnapshot()
    set({ error: null })
    const res = await sharedProtocolClient.callHost<unknown>(input.host??"",RPC_METHOD.WORKSPACE_REGISTER,
      'sessionId' in input ? { sessionId: input.sessionId, confirmRegistration: input.confirmRegistration } : {
      repoPath: input.repoPath,
      name: input.name,
      ...(input.icon !== undefined ? { icon: input.icon } : {})
    })
    if (connection !== sharedProtocolClient.getConnectionSnapshot()) return null
    if (!res.ok) {
      set({ error: res.error.message })
      return null
    }
    const created = extractWorkspaceInfo(res.value)
    const promoting = 'sessionId' in input
    if (promoting && created?.workspaceId !== temporaryScope(input.sessionId)) return null
    if (created && input.host) {
      if (!promoting) set({ activeWorkspaceId: created.workspaceId })
      for (const listener of remoteWorkspaceListeners) listener(created)
      return created
    }
    if (created) {
      pendingList?.set(created.workspaceId, created)
      set((state) => ({
        workspaces: upsertWorkspace(state.workspaces, created),
        activeWorkspaceId: promoting ? state.activeWorkspaceId : created.workspaceId
      }))
    }
    return created
  },

  createWorkspace: async (input) => {
    const connection = sharedProtocolClient.getConnectionSnapshot()
    set({ error: null })
    const res = await sharedProtocolClient.callHost<unknown>(input.host??"",RPC_METHOD.WORKSPACE_CREATE, {
      repoPath: input.repoPath,
      name: input.name,
      baseRef: input.baseRef,
      ...(input.icon !== undefined ? { icon: input.icon } : {})
    })
    if (connection !== sharedProtocolClient.getConnectionSnapshot()) return null
    if (!res.ok) {
      set({ error: res.error.message })
      return null
    }
    const created = extractWorkspaceInfo(res.value)
    if (created && input.host) {
      set({ activeWorkspaceId: created.workspaceId })
      for (const listener of remoteWorkspaceListeners) listener(created)
      return created
    }
    if (created) {
      pendingList?.set(created.workspaceId, created)
      set((state) => ({
        workspaces: upsertWorkspace(state.workspaces, created),
        activeWorkspaceId: created.workspaceId
      }))
    }
    return created
  },

  updateWorkspace: async (workspaceId, icon) => {
    const connection = sharedProtocolClient.getConnectionSnapshot()
    set({ error: null })
    const res = await sharedProtocolClient.call<unknown>(RPC_METHOD.WORKSPACE_UPDATE, {
      workspaceId,
      icon
    })
    if (connection !== sharedProtocolClient.getConnectionSnapshot()) return null
    if (!res.ok) {
      set({ error: res.error.message })
      return null
    }
    const updated = extractWorkspaceInfo(res.value)
    if (!updated) {
      set({ error: 'Invalid workspace.update response' })
      return null
    }
    if (!resourceHost(workspaceId)) {
      get().applyWorkspaceEvent({ type: 'workspace.updated', workspace: updated })
    } else {
      for (const listener of remoteWorkspaceListeners) listener(updated)
    }
    return updated
  },

  removeWorkspace: async (workspaceId, options) => {
    const connection = sharedProtocolClient.getConnectionSnapshot()
    set({ error: null })
    const res = await sharedProtocolClient.call<unknown>(RPC_METHOD.WORKSPACE_REMOVE, {
      workspaceId,
      ...options
    })
    if (connection !== sharedProtocolClient.getConnectionSnapshot()) return false
    if (!res.ok) {
      set({ error: res.error.message })
      return false
    }
    get().applyWorkspaceEvent({ type: 'workspace.removed', workspaceId })
    return true
  },

  listDirectories: (path, offset, signal,host) => host?
    sharedProtocolClient.callHost<RequestResults['workspace.directories']>(host,RPC_METHOD.WORKSPACE_DIRECTORIES,{path,offset},undefined,{signal}):
    sharedProtocolClient.request(RPC_METHOD.WORKSPACE_DIRECTORIES, { path, offset }, { signal }),

  applyWorkspaceEvent: (event) => {
    if (event.type === 'workspace.created' || event.type === 'workspace.updated') {
      pendingList?.set(event.workspace.workspaceId, event.workspace)
      set((state) => ({
        workspaces: upsertWorkspace(state.workspaces, event.workspace),
        activeWorkspaceId: state.activeWorkspaceId ?? event.workspace.workspaceId
      }))
      return
    }

    if (event.type === 'workspace.removed') {
      pendingList?.set(event.workspaceId, null)
      set((state) => {
        const nextList = state.workspaces.filter((w) => w.workspaceId !== event.workspaceId)
        const nextActive =
          state.activeWorkspaceId === event.workspaceId
            ? (nextList[0]?.workspaceId ?? null)
            : state.activeWorkspaceId
        return {
          workspaces: nextList,
          activeWorkspaceId: nextActive
        }
      })
    }
  },

  clearError: () => set({ error: null }),
  reset: () => {
    pendingList = null
    set(initialState)
  }
}))

export function useRefreshWorkspaceBranch(workspace?: WorkspaceInfo) {
  const seqRef = useRef(0)
  const mountedRef = useRef(false)
  const targetRef = useRef(workspace)
  targetRef.current = workspace
  const id = workspace?.workspaceId
  useEffect(() => {
    if (!id) return
    const seq = ++seqRef.current
    mountedRef.current = true
    const connection = sharedProtocolClient.getConnectionSnapshot()
    void sharedProtocolClient.call<unknown>(RPC_METHOD.WORKSPACE_LIST, { workspaceId: id }).then(result => {
      const current = targetRef.current
      if (!mountedRef.current || seq !== seqRef.current || current?.workspaceId !== id ||
          connection !== sharedProtocolClient.getConnectionSnapshot() || !result.ok) return
      const refreshed = extractWorkspaceList(result.value)?.get(id)
      if (!refreshed || refreshed.path !== current.path || refreshed.branch === current.branch) return
      const updated = { ...current, branch: refreshed.branch }
      if (resourceHost(id)) {
        for (const listener of remoteWorkspaceListeners) listener(updated)
      } else {
        useWorkspacesStore.getState().applyWorkspaceEvent({ type: 'workspace.updated', workspace: updated })
      }
    })
    return () => { mountedRef.current = false; seqRef.current++ }
  }, [id])
}
