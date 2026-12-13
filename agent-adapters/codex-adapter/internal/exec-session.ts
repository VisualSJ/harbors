import { guardedCommand } from '../../review-guard/index.js'
import { spawn, type ChildProcess } from 'node:child_process'
import { constants } from 'node:fs'
import { access, stat } from 'node:fs/promises'
import path from 'node:path'
import {
  createHarborError, err, ok, type AgentEvent, type IStructuredAgentSession,
  type Result, type StructuredAgentSpawnOptions
} from '@harbor/contracts'
import { asRecord, createBufferedEventEmitter, createLineParser } from '../../event-normalizer/index.js'
import { codexConfig } from './config.js'
import { createCodexParserState, parseCodexJsonLine } from './parser.js'

type Finished = Extract<AgentEvent, { type: 'turn.finished' }>
interface Execution {
  readonly child: ChildProcess
  readonly done: Promise<void>
  readonly begin: (content: string) => void
  started: boolean
  interrupted: boolean
}

// exec resume also accepts names and may start a fresh thread for an unknown name.
// Discovery and resume must both bind a specific CLI thread.
export function isCodexThreadId(id: string): boolean {
  return /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id)
}

function execArgs(options: StructuredAgentSpawnOptions, thread?: string, configArgs?: string[]) {
  if (options.argsOverride) return options.argsOverride
  const args = thread ? ['exec', 'resume', '--json'] : ['exec', '--json']
  // Harbors creates bot homes for memory and instructions outside Git.
  if (options.isBotHome) args.push('--skip-git-repo-check')
  if (configArgs) args.push(...configArgs)
  else if (options.model) args.push('--model', options.model)
  if (thread) args.push('--', thread)
  args.push('-')
  return args
}

async function available(command: string, cwd: string, env: NodeJS.ProcessEnv) {
  const paths = command.includes(path.sep) ? [''] : (env.PATH ?? '').split(path.delimiter)
  for (const dir of paths) {
    const candidate = path.resolve(cwd, dir, command)
    try {
      await access(candidate, constants.X_OK)
      if ((await stat(candidate)).isFile()) return true
    } catch { /* keep searching PATH */ }
  }
  return false
}

async function terminate(run: Execution) {
  run.interrupted = true
  function signal(sig: NodeJS.Signals) {
    try {
      // npm launchers can leave the native child holding both pipes open.
      if (process.platform !== 'win32' && run.child.pid) process.kill(-run.child.pid, sig)
      else run.child.kill(sig)
    } catch { /* process already closed */ }
  }
  signal('SIGTERM')
  const timer = setTimeout(() => signal('SIGKILL'), 2000)
  timer.unref()
  await run.done
  clearTimeout(timer)
}

// exec consumes one raw prompt through EOF. The logical session owns at most
// one execution at a time and retains the CLI thread ID between executions.
export async function createExecSession(options: StructuredAgentSpawnOptions): Promise<Result<IStructuredAgentSession>> {
  const command = options.commandOverride ?? 'codex'
  const env = { ...process.env, ...options.env }
  const events = createBufferedEventEmitter<AgentEvent>()
  let thread = options.resumeExternalSessionId?.trim()
  let active: Execution | undefined
  let stopped = false
  let count = 0
  const unavailable = (reason: string) => err(createHarborError('UNAVAILABLE', reason))
  const conflict = (reason: string) => err(createHarborError('CONFLICT', reason))
  if (thread && !options.commandOverride && !options.argsOverride && !isCodexThreadId(thread)) {
    return err(createHarborError('INVALID_ARGUMENT', 'Expected a Codex thread UUID to resume'))
  }

  const config = options.argsOverride ? undefined : await codexConfig(env.CODEX_HOME, options.model)
  if (options.effort) config?.update('thought_level', options.effort)

  async function launch(prompt?: string): Promise<Result<void>> {
    let child: ChildProcess
    try {
      child = spawn(...guardedCommand(command, execArgs(options, thread, config?.args()), options.env), {
        cwd: options.cwd, env, stdio: ['pipe', 'pipe', 'pipe'], detached: process.platform !== 'win32'
      })
    } catch (error) {
      return unavailable('Could not start Codex: ' + String(error))
    }

    const turnId = 'codex-turn-' + (++count)
    const state = createCodexParserState(turnId)
    let finish: Finished | undefined
    let diagnostic = ''
    let failure = ''
    let settle!: () => void
    const done = new Promise<void>(resolve => { settle = resolve })
    const run: Execution = {
      child, done, started: prompt !== undefined, interrupted: false,
      begin(content) {
        run.started = true
        events.emit({ type: 'turn.started', turnId, userPrompt: content })
        events.emit({ type: 'session.status', status: 'running' })
        child.stdin!.end(content, 'utf8')
      }
    }
    active = run
    function note(text: string) {
      diagnostic = (diagnostic + text).slice(-4096)
    }
    const lines = createLineParser(raw => {
      if (!run.started || stopped || run.interrupted) return
      const record = asRecord(raw)
      if (record?.type === 'turn.started') return // emitted with the exact user input
      if (record?.type === 'error') {
        // exec may emit recoverable transport errors before completing a turn.
        note(String(record.message ?? 'Codex error'))
        return
      }
      for (const event of parseCodexJsonLine(raw, state)) {
        if (event.type === 'turn.finished') { finish = event; continue }
        if (event.type === 'session.status') continue
        if (event.type === 'agent.session_bound') thread = event.externalSessionId
        if (event.type === 'approval.requested') {
          failure = 'Codex exec cannot answer interactive approvals. Use a terminal session.'
          void terminate(run)
          return
        }
        events.emit(event)
      }
    }, note)

    child.stdout!.setEncoding('utf8').on('data', (chunk: string) => lines.push(chunk))
    child.stderr!.setEncoding('utf8').on('data', note)
    child.stdin!.on('error', error => { failure = error.message })
    const ready = new Promise<Result<void>>(resolve => {
      child.once('error', error => {
        failure = error.message
        resolve(unavailable('Failed to launch Codex: ' + failure))
      })
      child.once('spawn', () => {
        if (prompt !== undefined && !stopped) run.begin(prompt)
        resolve(ok(undefined))
      })
    })
    child.once('close', (code, signal) => {
      lines.flush()
      if (active === run) active = undefined
      if (!stopped && run.started) {
        const message = failure || diagnostic.trim() || 'Codex exited without a result (' + (signal ?? code) + ')'
        const failed: Finished = { type: 'turn.finished', turnId, outcome: 'failed', errorMessage: message }
        let result = failed
        if (!failure && run.interrupted) result = { type: 'turn.finished', turnId, outcome: 'interrupted' }
        else if (!failure && finish && (code === 0 || finish.outcome === 'failed')) result = finish
        events.emit(result)
        events.emit({ type: 'session.status', status: 'idle' })
      }
      settle()
    })
    const res = await ready
    if (!res.ok) {
      if (active === run) active = undefined
      return res
    }
    if (prompt === undefined) {
      // Explicit custom commands retain the existing startup check. Default
      // blank sessions never launch a CLI or create a waiting stdin reader.
      await Promise.race([done, new Promise<void>(resolve => setTimeout(resolve, 100))])
      if (active !== run) {
        const exit = child.signalCode ? 'signal ' + child.signalCode : 'code ' + child.exitCode
        return unavailable('Codex CLI exited during startup (' + exit + '): ' + (failure || diagnostic.trim()))
      }
    }
    return ok(undefined)
  }

  events.emit({ type: 'agent.detected', agentKind: 'codex', mode: 'structured', confidence: 1, detectedBy: 'adapter' })
  if (config) events.emit({ type: 'config.updated', options: config.options() })
  if (thread) events.emit({ type: 'agent.session_bound', externalSessionId: thread, resumable: true })
  if (options.initialPrompt?.trim() || options.argsOverride) {
    const res = await launch(options.initialPrompt?.trim() ? options.initialPrompt : undefined)
    if (!res.ok) return res
  } else if (!await available(command, options.cwd, env)) {
    return unavailable('Executable "' + command + '" was not found on PATH. Install it or specify a command override.')
  }
  return ok({
    sessionId: options.sessionId, agentKind: 'codex',
    setConfigOption: config ? async (id: string, value: string) => {
      if (stopped || active) return conflict('Codex must be idle to change settings')
      if (!config.update(id, value)) return err(createHarborError('INVALID_ARGUMENT', 'Unsupported Codex option'))
      const updated = config.options()
      events.emit({ type: 'config.updated', options: updated })
      return ok(updated)
    } : undefined,
    async sendTurn(content, request) {
      if (stopped) return conflict('Codex session has stopped')
      if (request?.interrupt) {
        if (!active?.started || active.interrupted) return conflict('No running Codex turn')
        await terminate(active)
        return ok(undefined)
      }
      if (!content.trim()) return err(createHarborError('INVALID_ARGUMENT', 'A prompt is required'))
      if (active?.started) return conflict('Codex is already running a turn')
      if (!active) return launch(content)
      active.begin(content)
      return ok(undefined)
    },
    async resolveApproval() { return conflict('Codex exec cannot answer interactive approvals') },
    async stop() {
      stopped = true
      if (active) await terminate(active)
      return ok(undefined)
    },
    onEvent: events.subscribe
  } satisfies IStructuredAgentSession)
}
