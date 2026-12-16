import { resolve } from 'node:path'
import {
  createHarborError,
  RPC_METHOD,
  type HarborError,
  type WorkspaceDiffFile,
  type WorkspaceInfo
} from '@harbor/contracts'
import { connectRpcClient } from '../../rpc-client/index.js'

export interface WorkspaceCommandInput {
  readonly subcommand?: string
  readonly positionals: readonly string[]
  readonly flags: Readonly<Record<string, string | boolean>>
  readonly json: boolean
  readonly harborHome?: string
}

export interface WorkspaceCommandResult {
  readonly exitCode: number
  readonly data?: unknown
  readonly text?: string
  readonly error?: HarborError
}

function stringFlag(
  flags: Readonly<Record<string, string | boolean>>,
  ...names: string[]
): string | undefined {
  for (const name of names) {
    const value = flags[name]
    if (typeof value === 'string' && value.length > 0) {
      return value
    }
  }
  return undefined
}

function formatWorkspaceList(workspaces: readonly WorkspaceInfo[]): string {
  if (workspaces.length === 0) {
    return 'No workspaces found.'
  }
  return workspaces
    .map((ws) => {
      const mainTag = ws.isMainWorktree ? ' [main]' : ''
      return `${ws.workspaceId}\t${ws.name}${mainTag}\t(${ws.branch})\t${ws.path}`
    })
    .join('\n')
}

function formatWorkspaceDiff(files: readonly WorkspaceDiffFile[]): string {
  if (files.length === 0) {
    return 'No changes.'
  }
  return files
    .map((file) => {
      const header = `${file.status.toUpperCase()}\t${file.path}\t+${file.additions} -${file.deletions}`
      return file.patch ? `${header}\n${file.patch}` : header
    })
    .join('\n')
}

export async function runWorkspaceCommand(
  input: WorkspaceCommandInput
): Promise<WorkspaceCommandResult> {
  const sub = input.subcommand
  if (!sub || !['list', 'ls', 'create', 'rm', 'remove', 'diff'].includes(sub)) {
    return {
      exitCode: 2,
      error: createHarborError(
        'INVALID_ARGUMENT',
        `Unknown ws subcommand "${sub ?? ''}". Usage: harbor ws <list|create|rm|diff> [--json]`
      )
    }
  }

  if ((process.env.HARBOR_SESSION_ID || process.env.HARBOR_BOT_ID || process.env.HARBOR_WORKER_OWNER) && ['create', 'rm', 'remove'].includes(sub)) {
    return { exitCode: 1, error: createHarborError('UNAUTHORIZED',
      'Only users manage registered projects. Use git worktree add and worker start --workspace <project> --cwd <path>.') }
  }
  if (sub === 'create') {
    const name = stringFlag(input.flags, 'name') ?? input.positionals[0]
    if (!name) {
      return {
        exitCode: 2,
        error: createHarborError(
          'INVALID_ARGUMENT',
          'Missing workspace name. Usage: harbor ws create <name> [--repo <path>] [--base <ref>]'
        )
      }
    }
    const repoPath = resolve(stringFlag(input.flags, 'repo') ?? process.cwd())
    const baseRef = stringFlag(input.flags, 'base', 'base-ref')

    const clientRes = await connectRpcClient({ harborHome: input.harborHome })
    if (!clientRes.ok) return { exitCode: 1, error: clientRes.error }

    try {
      const res = await clientRes.value.call<WorkspaceInfo>(RPC_METHOD.WORKSPACE_CREATE, {
        repoPath,
        name,
        ...(baseRef ? { baseRef } : {})
      })
      if (!res.ok) return { exitCode: 1, error: res.error }
      const ws = res.value
      return {
        exitCode: 0,
        data: ws,
        text: `Created workspace ${ws.workspaceId} (${ws.name}) on ${ws.branch} at ${ws.path}`
      }
    } finally {
      await clientRes.value.close()
    }
  }

  if (sub === 'rm' || sub === 'remove') {
    const workspaceId = stringFlag(input.flags, 'ws', 'workspace') ?? input.positionals[0]
    if (!workspaceId) {
      return {
        exitCode: 2,
        error: createHarborError(
          'INVALID_ARGUMENT',
          'Missing workspaceId. Usage: harbor ws rm <workspaceId> [--destroy [--delete-branch [--force]]]'
        )
      }
    }

    const clientRes = await connectRpcClient({ harborHome: input.harborHome })
    if (!clientRes.ok) return { exitCode: 1, error: clientRes.error }

    try {
      const res = await clientRes.value.call(RPC_METHOD.WORKSPACE_REMOVE, {
        workspaceId,
        destroy: input.flags.destroy === true,
        deleteBranch: input.flags['delete-branch'] === true,
        force: input.flags.force === true
      })
      if (!res.ok) return { exitCode: 1, error: res.error }
      return {
        exitCode: 0,
        data: { workspaceId, removed: true },
        text: `Removed workspace ${workspaceId}`
      }
    } finally {
      await clientRes.value.close()
    }
  }

  if (sub === 'diff') {
    const workspaceId = stringFlag(input.flags, 'ws', 'workspace') ?? input.positionals[0]
    if (!workspaceId) {
      return {
        exitCode: 2,
        error: createHarborError(
          'INVALID_ARGUMENT',
          'Missing workspaceId. Usage: harbor ws diff <workspaceId> [--base <ref>]'
        )
      }
    }
    const baseRef = stringFlag(input.flags, 'base', 'base-ref')

    const clientRes = await connectRpcClient({ harborHome: input.harborHome })
    if (!clientRes.ok) return { exitCode: 1, error: clientRes.error }

    try {
      const res = await clientRes.value.call<readonly WorkspaceDiffFile[]>(
        RPC_METHOD.WORKSPACE_DIFF,
        {
          workspaceId,
          ...(baseRef ? { baseRef } : {})
        }
      )
      if (!res.ok) return { exitCode: 1, error: res.error }
      const files = Array.isArray(res.value) ? res.value : []
      return {
        exitCode: 0,
        data: files,
        text: formatWorkspaceDiff(files)
      }
    } finally {
      await clientRes.value.close()
    }
  }

  // list / ls
  const clientRes = await connectRpcClient({ harborHome: input.harborHome })
  if (!clientRes.ok) return { exitCode: 1, error: clientRes.error }

  try {
    const res = await clientRes.value.call<readonly WorkspaceInfo[]>(RPC_METHOD.WORKSPACE_LIST)
    if (!res.ok) return { exitCode: 1, error: res.error }
    const workspaces = Array.isArray(res.value) ? res.value : []
    return {
      exitCode: 0,
      data: workspaces,
      text: formatWorkspaceList(workspaces)
    }
  } finally {
    await clientRes.value.close()
  }
}
