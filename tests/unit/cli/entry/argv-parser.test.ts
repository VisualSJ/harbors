import { describe, expect, it } from 'vitest'
import { parseArgv, resolveCommandRoute, runCli } from '../../../../cli/entry/index.js'

describe('parseArgv & command routing', () => {
  it('keeps --wait boolean outside task commands', () => {
    const parsed = parseArgv(['agent', 'send', '--wait', 'message'])
    expect(parsed.flags.wait).toBe(true)
    expect(parsed.positionals).toEqual(['message'])
  })

  it('parses boolean flags, value flags, equals syntax, and positionals', () => {
    const parsed = parseArgv([
      '--json',
      'ws',
      'create',
      'feat-auth',
      '--repo',
      '/repo/app',
      '--base=main',
      '--force'
    ])

    expect(parsed.command).toBe('ws')
    expect(parsed.subcommand).toBe('create')
    expect(parsed.positionals).toEqual(['feat-auth'])
    expect(parsed.json).toBe(true)
    expect(parsed.flags).toEqual({
      json: true,
      repo: '/repo/app',
      base: 'main',
      force: true
    })
  })

  it('respects -- end-of-flags separator for raw positional arguments', () => {
    const parsed = parseArgv(['term', 'send', 'sess-1', '--', '--flag-looking-arg'])
    expect(parsed.command).toBe('term')
    expect(parsed.subcommand).toBe('send')
    expect(parsed.positionals).toEqual(['sess-1', '--flag-looking-arg'])
  })

  it('continues parsing flags after -- for daemon commands (e.g. pnpm script forwarding)', () => {
    const parsed = parseArgv([
      'daemon',
      'start',
      '--',
      '--host',
      '0.0.0.0',
      '--port',
      '4310',
      '--allowed-origins',
      'https://workbench.example.com'
    ])
    expect(parsed.command).toBe('daemon')
    expect(parsed.subcommand).toBe('start')
    expect(parsed.flags).toEqual({
      host: '0.0.0.0',
      port: '4310',
      'allowed-origins': 'https://workbench.example.com'
    })
  })

  it('normalizes command aliases and rejects unknown commands', () => {
    expect(resolveCommandRoute(parseArgv(['workspace', 'list']))).toEqual({
      kind: 'command',
      group: 'ws',
      subcommand: 'list'
    })
    expect(resolveCommandRoute(parseArgv(['terminal', 'ls']))).toEqual({
      kind: 'command',
      group: 'term',
      subcommand: 'ls'
    })
    expect(resolveCommandRoute(parseArgv(['agent', 'events']))).toEqual({
      kind: 'command',
      group: 'agent',
      subcommand: 'events'
    })
    expect(resolveCommandRoute(parseArgv(['daemon', 'status']))).toEqual({
      kind: 'command',
      group: 'daemon',
      subcommand: 'status'
    })
    expect(resolveCommandRoute(parseArgv(['unknown-cmd']))).toEqual({
      kind: 'unknown',
      command: 'unknown-cmd'
    })
  })

  it('dispatches to the matched command handler and formats JSON output', async () => {
    const stdout: string[] = []
    const stderr: string[] = []
    let capturedSubcommand: string | undefined

    const exitCode = await runCli(['ws', 'list', '--json'], {
      stdout: (line) => stdout.push(line),
      stderr: (line) => stderr.push(line),
      handlers: {
        ws: async (input) => {
          capturedSubcommand = input.subcommand
          return { exitCode: 0, data: [{ workspaceId: 'ws-1' }] }
        }
      }
    })

    expect(exitCode).toBe(0)
    expect(capturedSubcommand).toBe('list')
    expect(stderr).toEqual([])
    expect(JSON.parse(stdout[0] ?? '')).toEqual({
      ok: true,
      data: [{ workspaceId: 'ws-1' }]
    })
  })

  it('returns exit code 2 and structured JSON error for unknown commands', async () => {
    const stdout: string[] = []
    const stderr: string[] = []

    const exitCode = await runCli(['bogus', '--json'], {
      stdout: (line) => stdout.push(line),
      stderr: (line) => stderr.push(line)
    })

    expect(exitCode).toBe(2)
    expect(stdout).toEqual([])
    expect(JSON.parse(stderr[0] ?? '')).toMatchObject({
      ok: false,
      error: { code: 'INVALID_ARGUMENT' }
    })
  })
})
