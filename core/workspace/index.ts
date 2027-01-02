export { listDirectories } from './internal/directories.js'
export { createWorkspaceService } from './internal/workspace-service.js'
export {
  assertSafeWorktreeRemoval,
  isDangerousWorktreeRemovalPath
} from './internal/removal-safety.js'
export { recoverWorkspaceRemovals } from './internal/destroy.js'
export { accessibleDirectory, workerDirectory } from './internal/worker-directory.js'
export {
  searchWorkspaceFiles,
  clearWorkspaceFileSearchCache
} from './internal/file-search.js'
