import { runProcessHostCli, stopDetachedProcessHost } from './process-host/index.js'

const command = process.argv[2] === '--stop-orphan' && process.argv[3]
  ? stopDetachedProcessHost(process.argv[3])
  : runProcessHostCli(process.argv.slice(2))
void command.catch((cause: unknown) => {
  const message = cause instanceof Error ? cause.stack || cause.message : String(cause)
  process.stderr.write(`Harbor process-host failed to start: ${message}\n`)
  process.exit(1)
})
