export { listDirectories } from './internal/directories.js'
export { createWorkspaceService } from './internal/workspace-service.js'
export type { WorkspaceServiceOptions } from './internal/workspace-service.js'
export {
  assertSafeWorktreeRemoval,
  isDangerousWorktreeRemovalPath
} from './internal/removal-safety.js'
export type { SafeWorktreeRemovalCheck } from './internal/removal-safety.js'
export { recoverWorkspaceRemovals } from './internal/destroy.js'
export { workerDirectory } from './internal/worker-directory.js'
export {
  searchWorkspaceFiles,
  clearWorkspaceFileSearchCache
} from './internal/file-search.js'
