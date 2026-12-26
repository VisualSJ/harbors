import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import type { Result } from '@harbor/contracts'
import { createEventBus, createSqliteStorage, createWorkspaceService, recoverWorkspaceRemovals } from '../../../../core/index.js'

function unwrap<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(result.error.message)
  return result.value
}

async function setup() {
  const root = await fs.mkdtemp(join(tmpdir(), 'hb-ws-'))
  const repoPath = join(root, 'repo')
  const removalsDir = join(root, 'removals')
  const worktreesRoot = join(root, 'trees')
  await fs.mkdir(repoPath)
  await fs.mkdir(removalsDir)
  const storage = createSqliteStorage(join(root, 'test.db'))
  const service = createWorkspaceService({ storage, eventBus: createEventBus(), worktreesRoot, removalsDir })
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repoPath })
  return { root, repoPath, storage, removalsDir, worktreesRoot, service, git }
}

let ctx: Awaited<ReturnType<typeof setup>>
beforeEach(async () => { ctx = await setup() })
afterEach(async () => {
  ctx.storage.close()
  await fs.rm(ctx.root, { recursive: true, force: true })
})

async function createTree() {
  ctx.git('init', '-q', '-b', 'main')
  await fs.writeFile(join(ctx.repoPath, '.gitignore'), 'ignored\n')
  ctx.git('add', '.gitignore')
  ctx.git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'seed')
  return unwrap(await ctx.service.create({ repoPath: ctx.repoPath, name: 'demo' }))
}

it('unregisters existing folders without removing files and rejects fake worktree creation', async () => {
  const { service, repoPath } = ctx
  const ws = unwrap(await service.registerExisting(repoPath))
  expect(ws.branch).toBe('')
  expect(await service.currentBranch!(ws.workspaceId)).toBe('')
  expect((await service.create({ repoPath, name: 'demo' })).ok).toBe(false)
  unwrap(await service.remove({ workspaceId: ws.workspaceId }))
  expect(service.list()).toEqual([])
  expect((await fs.stat(repoPath)).isDirectory()).toBe(true)
})

it.each(['.gitignore', 'untracked', 'ignored'])('protects %s even with force and preserves the tree on unregister', async file => {
  const ws = await createTree()
  const target = join(ws.path, file)
  await fs.writeFile(target, 'keep')
  const workspaceId = ws.workspaceId
  expect(await ctx.service.remove({ workspaceId, destroy: true, deleteBranch: true, force: true }))
    .toMatchObject({ ok: false, error: { code: 'CONFLICT' } })
  unwrap(await ctx.service.remove({ workspaceId }))
  expect(await fs.readFile(target, 'utf8')).toBe('keep')
})

it('destroys a clean managed Git worktree only on explicit request', async () => {
  const ws = await createTree()
  unwrap(await ctx.service.remove({ workspaceId: ws.workspaceId, destroy: true, deleteBranch: true }))
  await expect(fs.stat(ws.path)).rejects.toMatchObject({ code: 'ENOENT' })
  expect(ctx.service.list()).toEqual([])
  expect(await fs.readdir(ctx.removalsDir)).toEqual([])
  expect(ctx.git('branch', '--list', ws.branch).toString()).toBe('')
})

it('does not trust a database entry when Git no longer registers the target', async () => {
  const ws = await createTree()
  ctx.git('worktree', 'remove', ws.path)
  await fs.mkdir(ws.path)
  expect(await ctx.service.remove({ workspaceId: ws.workspaceId, destroy: true }))
    .toMatchObject({ ok: false, error: { code: 'UNSAFE_PATH' } })
  await fs.access(ws.path)
})

it('reconciles interrupted removal without replaying deletes', async () => {
  const ws = await createTree()
  const record = join(ctx.removalsDir, ws.workspaceId + '.json')
  await fs.writeFile(record, JSON.stringify(ws))
  await recoverWorkspaceRemovals(ctx)
  expect(ctx.service.get(ws.workspaceId)).toBeDefined()
  await fs.access(ws.path)
  await fs.writeFile(record, JSON.stringify(ws))
  ctx.git('worktree', 'remove', ws.path)
  await recoverWorkspaceRemovals(ctx)
  await recoverWorkspaceRemovals(ctx)
  expect(ctx.service.list()).toEqual([])
})

it('inspects the live branch without changing worktree ownership metadata', async () => {
  await createTree()
  const ws = unwrap(await ctx.service.registerExisting(ctx.repoPath))
  ctx.git('switch', '-q', '-c', 'feature')
  expect(await ctx.service.currentBranch!(ws.workspaceId)).toBe('feature')
  expect(ctx.service.get(ws.workspaceId)?.branch).toBe('main')
})
