#!/usr/bin/env node
import { realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runHubCli } from './server/index.js'

function isDirectHubInvocation(): boolean {
  const invoked = process.argv[1]
  if (!invoked) return false
  try {
    return realpathSync(invoked) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return resolve(invoked) === resolve(fileURLToPath(import.meta.url))
  }
}

if (isDirectHubInvocation()) {
  runHubCli(process.argv.slice(2)).then((code) => {
    if (code !== 0) process.exitCode = code
  })
}
