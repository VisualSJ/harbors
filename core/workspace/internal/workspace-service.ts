import { accessibleDirectory } from './worker-directory.js'
import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createHarborError, err, isScopeIconKey, isTemporaryOrigin, ok, temporaryScope } from '@harbor/contracts'
import type {
  CreateManagedWorkerWorktreeInput,
  IEventBus,
  ISessionStorage,
  IWorkspaceService,
  ManagedWorkerWorktree,
  Result,
  SessionId,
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
import { isDangerousWorktreeRemovalPath } from './removal-safety.js'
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

function sanitizeBranchName(raw: string): string | null {
  const trimmed = raw.trim().replace(/^\/+|\/+$/g, '')
  if (!trimmed || trimmed.includes('..') || trimmed.includes('\\') || trimmed.includes('\0') || trimmed.startsWith('-')) {
    return null
  }
  const parts = trimmed
    .split('/')
    .map((p) =>
      p
        .replace(/[^a-zA-Z0-9._-]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .replace(/\.lock$/i, '')
    )
    .filter((p) => p.length > 0 && p !== '.' && p !== '..')
  if (parts.length === 0) return null
  return parts.join('/')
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
    async currentBranch(workspaceId) {
      const ws = storage.getWorkspace(workspaceId)
      if (!ws || removing.has(workspaceId)) return undefined
      const repo = await isGitRepo(ws.path)
      return repo.ok && repo.value ? getCurrentBranch(ws.path) : ''
    },

    list(): readonly WorkspaceInfo[] {
      return storage.listWorkspaces()
    },

    get(workspaceId: WorkspaceId): WorkspaceInfo | undefined {
      return removing.has(workspaceId) ? undefined : storage.getWorkspace(workspaceId)
    },

    async registerExisting(repoPath, name, icon, promotion): Promise<Result<WorkspaceInfo>> {
      if (!repoPath || repoPath.trim() === '') {
        return err(createHarborError('INVALID_ARGUMENT', 'repoPath must not be empty'))
      }
      if (icon !== undefined && icon !== null && !isScopeIconKey(icon)) {
        return err(createHarborError('INVALID_ARGUMENT', `Invalid workspace icon: "${icon}"`))
      }

      const resolvedPath = path.resolve(repoPath)
      const scope = promotion && temporaryScope(promotion.sessionId)
      const canPromote = () => {
        if (!promotion) return true
        const session = storage.getSession(promotion.sessionId)
        return session && isTemporaryOrigin(session) && session.cwd === resolvedPath &&
          session.management === 'active' && promotion.authorized()
      }
      if (promotion && (!canPromote() || await accessibleDirectory(resolvedPath) !== resolvedPath)) {
        return err(createHarborError('UNAUTHORIZED', 'Temporary session or directory unavailable'))
      }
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
        if (promotion && (!canPromote() || existing.workspaceId !== scope)) {
          return err(createHarborError('CONFLICT', 'Directory already registered or session unavailable'))
        }
        return ok(existing)
      }

      const gitRepo = await isGitRepo(resolvedPath)
      if (!gitRepo.ok) return gitRepo
      const branch = gitRepo.value ? await getCurrentBranch(resolvedPath) : ''
      const realResolved = await fs.realpath(resolvedPath).catch(() => resolvedPath)
      let isMainWorktree = true
      if (gitRepo.value) {
        const worktrees = await listGitWorktrees(resolvedPath)
        if (worktrees.length > 0 && worktrees[0] !== undefined) {
          const firstWorktree = worktrees[0]
          const firstReal = await fs
            .realpath(firstWorktree)
            .catch(() => path.resolve(firstWorktree))
          isMainWorktree = firstReal === realResolved
        }
      }

      if (promotion && (await accessibleDirectory(resolvedPath) !== resolvedPath || !canPromote())) {
        return err(createHarborError('UNAUTHORIZED', 'Temporary session or directory unavailable'))
      }
      // Another registration may have completed during Git discovery.
      const concurrent = storage.listWorkspaces().find(ws => path.resolve(ws.path) === resolvedPath)
      if (concurrent) {
        return scope && concurrent.workspaceId !== scope
          ? err(createHarborError('CONFLICT', 'Directory already registered'))
          : ok(concurrent)
      }
      const workspace: WorkspaceInfo = {
        workspaceId: scope ?? `ws_${randomUUID()}`,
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
    },

    async createManagedWorkerWorktree(
      input: CreateManagedWorkerWorktreeInput
    ): Promise<Result<ManagedWorkerWorktree>> {
      if (!input.repoPath || input.repoPath.trim() === '') {
        return err(createHarborError('INVALID_ARGUMENT', 'repoPath must not be empty'))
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

      const gitRepo = await isGitRepo(resolvedRepo)
      if (!gitRepo.ok) return gitRepo
      if (!gitRepo.value) {
        return err(
          createHarborError(
            'INVALID_ARGUMENT',
            'A Git repository is required to create a managed Worker worktree'
          )
        )
      }

      const commit = await runGit(resolvedRepo, ['rev-parse', '--verify', 'HEAD^{commit}'])
      if (!commit.ok) {
        return err(
          createHarborError('CONFLICT', 'Cannot resolve HEAD commit for worktree: ' + commit.stderr)
        )
      }
      const baseCommit = commit.stdout.trim()

      const shortId = randomUUID().slice(0, 8)
      const explicitBranch = input.branch?.trim()
      let branchName: string
      let dirName: string
      if (explicitBranch) {
        const cleanBranch = sanitizeBranchName(explicitBranch)
        if (!cleanBranch) {
          return err(
            createHarborError('INVALID_ARGUMENT', `Invalid --branch name: "${explicitBranch}"`)
          )
        }
        const refCheck = await runGit(resolvedRepo, ['check-ref-format', '--branch', cleanBranch])
        if (!refCheck.ok) {
          return err(
            createHarborError('INVALID_ARGUMENT', `Invalid Git branch name: "${explicitBranch}"`)
          )
        }
        branchName = cleanBranch
        const slug =
          sanitizeSegment(cleanBranch.replace(/\//g, '-').slice(0, 40)) ?? 'worker'
        dirName = `wt-${slug}-${shortId}`
      } else {
        const titleSlug = input.title
          ? sanitizeSegment(input.title.slice(0, 32))
          : null
        dirName = titleSlug ? `wt-${titleSlug}-${shortId}` : `wt-${shortId}`
        branchName = `harbor/${dirName}`
      }

      const repoSlug = sanitizeSegment(path.basename(resolvedRepo)) ?? 'repo'
      const repoWorktreesDir = path.resolve(worktreesRoot, repoSlug)
      const targetPath = path.resolve(repoWorktreesDir, dirName)
      if (await pathExists(targetPath)) {
        return err(
          createHarborError('CONFLICT', `Worktree target already exists: ${targetPath}`)
        )
      }

      await fs.mkdir(repoWorktreesDir, { recursive: true })
      const branchExists = await runGit(resolvedRepo, [
        'show-ref',
        '--verify',
        '--quiet',
        `refs/heads/${branchName}`
      ])
      const args = branchExists.ok
        ? ['worktree', 'add', '--', targetPath, branchName]
        : ['worktree', 'add', '-b', branchName, '--', targetPath, baseCommit]
      const added = await runGit(resolvedRepo, args)
      if (!added.ok) {
        return err(
          createHarborError(
            'CONFLICT',
            `Failed to create Git worktree: ${added.stderr.trim() || 'git worktree add failed'}`
          )
        )
      }
      const headRes = await runGit(targetPath, ['rev-parse', '--verify', 'HEAD^{commit}'])
      const effectiveBaseCommit = headRes.ok ? headRes.stdout.trim() : baseCommit
      const realTarget = await fs.realpath(targetPath).catch(() => targetPath)

      return ok({
        path: realTarget,
        branch: branchName,
        repoPath: resolvedRepo,
        baseCommit: effectiveBaseCommit,
        branchCreated: !branchExists.ok
      })
    },

    async cleanupManagedWorkerWorktree(
      worktree: ManagedWorkerWorktree,
      excludeSessionId?: SessionId
    ): Promise<{ readonly removed: boolean; readonly reason?: string }> {
      if (!worktree?.path || !worktree?.repoPath) {
        return { removed: false, reason: 'invalid_metadata' }
      }
      if (!(await pathExists(worktree.path))) {
        return { removed: true }
      }
      let rootReal: string
      let targetReal: string
      let repoReal: string
      try {
        rootReal = await fs.realpath(worktreesRoot)
        targetReal = await fs.realpath(worktree.path)
        repoReal = await fs.realpath(worktree.repoPath)
      } catch {
        return { removed: false, reason: 'path_unresolvable' }
      }

      if (
        isDangerousWorktreeRemovalPath(targetReal, repoReal, homeDir) ||
        path.dirname(path.dirname(targetReal)) !== rootReal
      ) {
        return { removed: false, reason: 'unsafe_path' }
      }

      // Never remove a worktree that is registered as a standalone project or still referenced by another active session.
      const registeredAsWorkspace = storage.listWorkspaces().some((ws) => {
        const p = path.resolve(ws.path)
        return p === targetReal || p === path.resolve(worktree.path)
      })
      if (registeredAsWorkspace) {
        return { removed: false, reason: 'registered_workspace' }
      }
      const inUseByOtherSession = storage.listSessions().some((s) => {
        if (s.sessionId === excludeSessionId || s.management === 'archived') return false
        const cwd = path.resolve(s.cwd)
        return (
          cwd === targetReal ||
          cwd.startsWith(targetReal + path.sep) ||
          s.launch?.managedWorktree?.path === worktree.path ||
          s.launch?.managedWorktree?.path === targetReal
        )
      })
      if (inUseByOtherSession) {
        return { removed: false, reason: 'in_use' }
      }

      const registeredTrees = await listGitWorktrees(repoReal)
      if (!registeredTrees.includes(targetReal) || registeredTrees[0] === targetReal) {
        return { removed: false, reason: 'not_linked_worktree' }
      }

      // 1. Must have zero uncommitted / staged / untracked changes (excluding gitignored files so normal tools don't block clean GC, while untracked files are protected by -uall).
      const status = await runGit(targetReal, [
        'status',
        '--porcelain',
        '-uall',
        '--ignore-submodules=none'
      ])
      if (!status.ok || status.stdout.trim().length > 0) {
        return { removed: false, reason: 'dirty_working_tree' }
      }

      // 2. Must have zero unique unmerged commits (either still at baseCommit, or already merged into main repo HEAD).
      const head = await runGit(targetReal, ['rev-parse', '--verify', 'HEAD^{commit}'])
      if (!head.ok) {
        return { removed: false, reason: 'head_unresolvable' }
      }
      const headCommit = head.stdout.trim()
      if (headCommit !== worktree.baseCommit) {
        const mergedIntoRepoHead = await runGit(repoReal, [
          'merge-base',
          '--is-ancestor',
          headCommit,
          'HEAD'
        ])
        if (!mergedIntoRepoHead.ok) {
          return { removed: false, reason: 'unmerged_commits' }
        }
      }

      // A user can switch branches in the worktree. Do not touch the old name in that case.
      const ref = worktree.branchCreated === true && worktree.branch
        ? await runGit(targetReal, ['symbolic-ref', '--quiet', 'HEAD'])
        : undefined

      const removed = await runGit(repoReal, ['worktree', 'remove', '--', targetReal])
      if (!removed.ok) {
        return { removed: false, reason: 'git_worktree_remove_failed' }
      }
      if (ref?.ok && ref.stdout.trim() === 'refs/heads/' + worktree.branch) {
        // Safe '-d' (never '-D') deletes the temporary branch only when Git confirms no unmerged commits remain.
        await runGit(repoReal, ['branch', '-d', '--', worktree.branch]).catch(() => {})
      }
      return { removed: true }
    }
  }
}
