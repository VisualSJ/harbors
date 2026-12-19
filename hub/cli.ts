#!/usr/bin/env node
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runHubCli } from './server/index.js'

const isDirectEntry =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))

if (isDirectEntry) {
  runHubCli(process.argv.slice(2)).then((code) => {
    if (code !== 0) process.exitCode = code
  })
}
