/*! harbors-business-selection-v1 */
import { realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  startHarborDaemon,
  type HarborDaemonHandle,
  type HarborRuntimePaths,
  type StartHarborDaemonOptions
} from './bootstrap/index.js'

export {
  startHarborDaemon,
  type HarborDaemonHandle,
  type HarborRuntimePaths,
  type StartHarborDaemonOptions
}

function isDirectEntry(): boolean {
  const argvEntry = process.argv[1]
  if (!argvEntry) return false
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(argvEntry))
  } catch {
    return fileURLToPath(import.meta.url) === resolve(argvEntry)
  }
}

if (isDirectEntry()) {
  void startHarborDaemon({ processHost: 'external' })
    .then((daemon) => {
      const handleSignal = (): void => {
        void daemon.shutdown().finally(() => {
          process.exit(0)
        })
      }
      process.once('SIGINT', handleSignal)
      process.once('SIGTERM', handleSignal)
    })
    .catch((cause: unknown) => {
      const message = cause instanceof Error ? cause.stack || cause.message : String(cause)
      process.stderr.write(`Harbor daemon failed to start: ${message}\n`)
      process.exit(1)
    })
}
