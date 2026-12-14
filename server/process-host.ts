import { runProcessHostCli } from './process-host/index.js'

void runProcessHostCli(process.argv.slice(2)).catch((cause: unknown) => {
  const message = cause instanceof Error ? cause.stack || cause.message : String(cause)
  process.stderr.write(`Harbor process-host failed to start: ${message}\n`)
  process.exit(1)
})
