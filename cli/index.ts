#!/usr/bin/env node
import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { runCli } from './entry/index.js'

export {
  runCli,
  parseArgv,
  resolveCommandRoute,
  type CommandGroup,
  type ParsedArgv,
  type CommandRoute,
  type CliCommandResult,
  type CliRunOptions
} from './entry/index.js'

function isDirectCliInvocation(): boolean {
  const invoked = process.argv[1]
  if (!invoked) return false
  try {
    return realpathSync(invoked) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

if (isDirectCliInvocation()) {
  const exitCode = await runCli(process.argv.slice(2))
  process.exitCode = exitCode
}
