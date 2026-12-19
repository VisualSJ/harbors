import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createHarborError, err, isScopeIconKey, ok } from '@harbor/contracts'
import type {
  IEventBus,
  ISessionStorage,
  IWorkspaceService,
  Result,
  UpdateWorkspaceInput,
  WorkspaceId,
  WorkspaceInfo,
  WorktreeCreateInput,
  WorktreeRemoveInput
} from '@harbor/contracts'
import {
  getCurrentBranch,
  isGitRepo,
  listGitWorktrees,
  runGit
} from './git-helpers.js'
import { destroyWorktree } from './destroy.js'
import type { RuntimeDiagnostics } from '../../event-bus/index.js'

export interface WorkspaceServiceOptions {
  readonly diagnostics?: RuntimeDiagnostics
  readonly storage: ISessionStorage
  readonly eventBus: IEventBus
  readonly worktreesRoot: string
  readonly removalsDir: string
  readonly closeSession?: (id: string) => Promise<Result<void>>
  readonly homeDir?: string
}

function sanitizeSegment(input: string): string | null {
  const trimmed = input.trim()
  if (trimmed === '' || trimmed === '.' || trimmed === '..') return null
  if (trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('\0')) return null
  const slug = trimmed.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '')
  if (slug === '' || slug === '.' || slug === '..') return null
  return slug
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await fs.access(targetPath)
    return true
  } catch {
    return false
  }
}

export function createWorkspaceService(options: WorkspaceServiceOptions): IWorkspaceService {
  const { storage, eventBus, worktreesRoot } = options
  const removing = new Set<WorkspaceId>()
  const homeDir = options.homeDir ?? os.homedir()

  return {
    list(): readonly WorkspaceInfo[] {
      return storage.listWorkspaces()
    },

    get(workspaceId: WorkspaceId): WorkspaceInfo | undefined {
      return removing.has(workspaceId) ? undefined : storage.getWorkspace(workspaceId)
    },

    async registerExisting(repoPath: string, name?: string, icon?: string | null): Promise<Result<WorkspaceInfo>> {
      if (!repoPath || repoPath.trim() === '') {
        return err(createHarborError('INVALID_ARGUMENT', 'repoPath must not be empty'))
      }
      if (icon !== undefined && icon !== null && !isScopeIconKey(icon)) {
        return err(createHarborError('INVALID_ARGUMENT', `Invalid workspace icon: "${icon}"`))
      }

      const resolvedPath = path.resolve(repoPath)
      let stat: Awaited<ReturnType<typeof fs.stat>>
      try {
        stat = await fs.stat(resolvedPath)
      } catch {
        return err(createHarborError('NOT_FOUND', `Path does not exist: ${resolvedPath}`))
      }

      if (!stat.isDirectory()) {
        return err(createHarborError('INVALID_ARGUMENT', `Path is not a directory: ${resolvedPath}`))
      }

      const existing = storage
        .listWorkspaces()
        .find((ws) => path.resolve(ws.path) === resolvedPath)
      if (existing) {
        return ok(existing)
      }

      const gitRepo = await isGitRepo(resolvedPath)
      if (!gitRepo.ok) return gitRepo
      const branch = gitRepo.value ? await getCurrentBranch(resolvedPath) : 'main'
      let isMainWorktree = true
      if (gitRepo.value) {
        const worktrees = await listGitWorktrees(resolvedPath)
        if (worktrees.length > 0 && worktrees[0] !== undefined) {
          isMainWorktree = path.resolve(worktrees[0]) === resolvedPath
        }
      }

      const workspace: WorkspaceInfo = {
        workspaceId: `ws_${randomUUID()}`,
        repoPath: resolvedPath,
        path: resolvedPath,
        name: name?.trim() || path.basename(resolvedPath) || 'workspace',
        branch,
        isMainWorktree,
        ...(icon ? { icon } : {}),
        createdAtMs: Date.now()
      }

      storage.upsertWorkspace(workspace)
      eventBus.publish({
        kind: 'workspace',
        payload: { type: 'workspace.created', workspace }
      })

      return ok(workspace)
    },

    async create(input: WorktreeCreateInput): Promise<Result<WorkspaceInfo>> {
      if (!input.repoPath || input.repoPath.trim() === '') {
        return err(createHarborError('INVALID_ARGUMENT', 'repoPath must not be empty'))
      }
      if (input.icon !== undefined && input.icon !== null && !isScopeIconKey(input.icon)) {
        return err(createHarborError('INVALID_ARGUMENT', `Invalid workspace icon: "${input.icon}"`))
      }

      const safeName = sanitizeSegment(input.name)
      if (!safeName) {
        return err(
          createHarborError(
            'INVALID_ARGUMENT',
            `Invalid workspace name: "${input.name}"`
          )
        )
      }

      const resolvedRepo = path.resolve(input.repoPath)
      try {
        const stat = await fs.stat(resolvedRepo)
        if (!stat.isDirectory()) {
          return err(
            createHarborError('INVALID_ARGUMENT', `repoPath is not a directory: ${resolvedRepo}`)
          )
        }
      } catch {
        return err(createHarborError('NOT_FOUND', `repoPath does not exist: ${resolvedRepo}`))
      }

      const repoSlug = sanitizeSegment(path.basename(resolvedRepo)) ?? 'repo'
      const repoWorktreesDir = path.resolve(worktreesRoot, repoSlug)
      const targetPath = path.resolve(repoWorktreesDir, safeName)

      if (await pathExists(targetPath)) {
        return err(
          createHarborError('CONFLICT', `Worktree target already exists: ${targetPath}`)
        )
      }

      const branchName = `harbor/${safeName}`
      const gitRepo = await isGitRepo(resolvedRepo)
      if (!gitRepo.ok) return gitRepo
      if (!gitRepo.value) {
        return err(createHarborError('INVALID_ARGUMENT', 'A Git repository is required to create a worktree'))
      }
      const base = input.baseRef?.trim() || 'HEAD'
      const commit = await runGit(resolvedRepo, ['rev-parse', '--verify', '--end-of-options', base + '^{commit}'])
      if (!commit.ok) return err(createHarborError('CONFLICT', 'Cannot resolve base commit: ' + commit.stderr))
      await fs.mkdir(repoWorktreesDir, { recursive: true })
      const existing = await runGit(resolvedRepo, ['show-ref', '--verify', '--quiet', 'refs/heads/' + branchName])
      if (existing.ok && input.baseRef?.trim()) {
        return err(createHarborError('CONFLICT', 'Branch already exists: ' + branchName))
      }
      const args = existing.ok
        ? ['worktree', 'add', '--', targetPath, branchName]
        : ['worktree', 'add', '-b', branchName, '--', targetPath, commit.stdout.trim()]
      const added = await runGit(resolvedRepo, args)
      if (!added.ok) return err(createHarborError('INTERNAL', added.stderr.trim()))

      const workspace: WorkspaceInfo = {
        workspaceId: `ws_${randomUUID()}`,
        repoPath: resolvedRepo,
        path: targetPath,
        name: safeName,
        branch: branchName,
        isMainWorktree: false,
        ...(input.icon ? { icon: input.icon } : {}),
        createdAtMs: Date.now()
      }

      storage.upsertWorkspace(workspace)
      eventBus.publish({
        kind: 'workspace',
        payload: { type: 'workspace.created', workspace }
      })

      return ok(workspace)
    },

    async update(input: UpdateWorkspaceInput): Promise<Result<WorkspaceInfo>> {
      const existing = storage.getWorkspace(input.workspaceId)
      if (!existing || removing.has(input.workspaceId)) {
        return err(createHarborError('NOT_FOUND', `Workspace not found: ${input.workspaceId}`))
      }
      if (input.icon !== undefined && input.icon !== null && !isScopeIconKey(input.icon)) {
        return err(createHarborError('INVALID_ARGUMENT', `Invalid workspace icon: "${input.icon}"`))
      }
      const nextIcon = input.icon === undefined ? existing.icon : (input.icon ?? undefined)
      if (existing.icon === nextIcon) return ok(existing)
      const { icon: _prevIcon, ...rest } = existing
      const updated: WorkspaceInfo = nextIcon ? { ...rest, icon: nextIcon } : rest
      storage.upsertWorkspace(updated)
      eventBus.publish({
        kind: 'workspace',
        payload: { type: 'workspace.updated', workspace: updated }
      })
      return ok(updated)
    },

    async remove(input: WorktreeRemoveInput): Promise<Result<void>> {
      const workspace = storage.getWorkspace(input.workspaceId)
      if (!workspace) {
        return err(
          createHarborError('NOT_FOUND', `Workspace not found: ${input.workspaceId}`)
        )
      }

      if (removing.has(input.workspaceId)) return err(createHarborError('CONFLICT', 'Removal in progress'))
      if ((!input.destroy && input.deleteBranch) || (input.force && !input.deleteBranch)) {
        return err(createHarborError('INVALID_ARGUMENT', 'Branch deletion requires --destroy and --force requires --delete-branch'))
      }
      removing.add(workspace.workspaceId)
      try {
        if (input.destroy) return await destroyWorktree(options, workspace, input, homeDir)
        for (const session of storage.listSessions()) {
          if (session.workspaceId !== workspace.workspaceId || session.management === 'archived' || session.status === 'exited' || session.status === 'dormant') continue
          if (!options.closeSession) return err(createHarborError('CONFLICT', 'Close active sessions first'))
          const closed = await options.closeSession(session.sessionId)
          if (!closed.ok) return closed
        }
        storage.deleteWorkspace(workspace.workspaceId)
        return ok(undefined)
      } catch (error) {
        return err(createHarborError('INTERNAL', String(error)))
      } finally {
        removing.delete(workspace.workspaceId)
        if (!storage.getWorkspace(workspace.workspaceId)) {
          eventBus.publish({ kind: 'workspace', payload: { type: 'workspace.removed', workspaceId: workspace.workspaceId } })
        }
      }
    }
  }
}
