import { createHarborError, err, type TraceContext, type Result, type WorkspaceDiffFile, type WorkspaceId } from '@harbor/contracts'
import { useWorkspacesStore } from '../../state-workspaces/index.js'

export type DiffResult = Result<readonly WorkspaceDiffFile[]>

// One effect owns one reply. Abort only this read on disposal.
export function requestDiff(workspaceId: WorkspaceId, receive: (result: DiffResult) => void, parent?: TraceContext) {
  const controller = new AbortController()
  let disposed = false
  // StrictMode immediately tears down its probe mount. Skip that request entirely.
  queueMicrotask(async () => {
    if (disposed) return
    let result: DiffResult
    try {
      result = await useWorkspacesStore.getState().loadDiff(workspaceId, parent, controller.signal)
    } catch (cause) {
      result = err(createHarborError('INTERNAL', String(cause)))
    }
    if (!disposed) receive(result)
  })
  return () => { disposed = true; controller.abort() }
}
