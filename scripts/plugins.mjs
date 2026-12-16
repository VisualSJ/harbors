import { build } from 'esbuild'
import { generateKeyPairSync, sign } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { PluginManifest, pluginIds, pluginProtocol } from '../contracts/dist/index.js'

const { positionals: [action, target, version, side = 'both'], values } = parseArgs({
  allowPositionals: true, options: { business: { type: 'boolean' }, key: { type: 'string' }, home: { type: 'string' }, out: { type: 'string' } }
})
const front = {
  diff: 'frontend/feature-diff/index.ts', task: 'frontend/feature-task/release.ts',
  chat: 'frontend/feature-agent-chat/index.ts', bot: 'frontend/feature-bot/release.ts'
}
const back = {
  diff: 'core/workspace/release.ts', task: 'core/task/index.ts',
  bot: 'core/bot/index.ts', ...Object.fromEntries(['codex', 'claude', 'antigravity', 'acp']
    .map(id => [id, 'agent-adapters/' + id + '-adapter/index.ts']))
}

// Resolve React and mutable stores to the running host, never to a second singleton.
const sdk = {
  name: 'harbor-sdk',
  setup(builder) {
    builder.onResolve({ filter: /^(react(?:\/jsx-runtime)?|\.\.\/\.\.\/(?:state-[\w-]+|design-system|agent-ui|plugin-api)\/index\.js)$/ },
      ({ path }) => ({ path: path.startsWith('.') ? path.split('/')[2] : path, namespace: 'sdk' }))
    builder.onLoad({ filter: /.*/, namespace: 'sdk' }, ({ path }) => ({
      contents: 'module.exports = globalThis.__harborSDK[' + JSON.stringify(path) + ']'
    }))
  }
}

async function bundle(entry, browser) {
  const result = await build({
    entryPoints: [entry], bundle: true, minify: true, write: false, outdir: 'dist',
    alias: { '@harbor/contracts': resolve('contracts/index.ts') },
    ...(browser ? { platform: 'browser', format: 'iife', globalName: '__harborCandidate',
      target: 'es2023', jsx: 'automatic', plugins: [sdk] } :
      { platform: 'node', target: 'node22', format: 'esm' })
  })
  const text = ext => result.outputFiles.find(file => file.path.endsWith(ext))?.text ?? ''
  return browser ? { js: text('.js'), css: text('.css') } : text('.js')
}

async function main() {
  if (action === 'keygen') {
    if (!target) throw Error('Specify a new private key path outside the repository')
    const pair = generateKeyPairSync('ed25519')
    await writeFile(target, pair.privateKey.export({ type: 'pkcs8', format: 'pem' }), { flag: 'wx', mode: 0o600 })
    await writeFile(target + '.pub', pair.publicKey.export({ type: 'spki', format: 'pem' }), { flag: 'wx' })
    return
  }
  if (action === 'build') {
    if (!pluginIds.includes(target) || !version || !values.key || !['both', 'frontend', 'backend'].includes(side)) {
      throw Error('build <id> <x.y.z> [frontend|backend|both] --key <private-key> [--out <file>]')
    }
    const manifest = PluginManifest.parse({
      id: target, version, sdk: 1, protocol: pluginProtocol(target),
      frontend: side !== 'backend' && front[target] ? await bundle(front[target], true) : undefined,
      backend: side !== 'frontend' && back[target] ? await bundle(back[target], false) : undefined
    })
    const payload = JSON.stringify(manifest)
    const signature = sign(null, Buffer.from(payload), await readFile(values.key)).toString('base64')
    const out = values.out ?? 'dist/' + target + '-' + version + '-' + side + '.harbor'
    await mkdir(resolve(out, '..'), { recursive: true })
    await writeFile(out, JSON.stringify({ payload, signature }))
    console.log(out)
    return
  }
  const { connectRpcClient, resolveHarborHome } = await import('../cli/dist/rpc-client/index.js')
  const harborHome = resolve(values.home ?? resolveHarborHome())
  if (action === 'trust') {
    const directory = join(harborHome, 'config')
    await mkdir(directory, { recursive: true, mode: 0o700 })
    const { createPublicKey } = await import('node:crypto')
    const key = createPublicKey(await readFile(target))
    if (key.asymmetricKeyType !== 'ed25519') throw Error('Expected an Ed25519 public key')
    await writeFile(join(directory, 'publisher.pem'), key.export({ format: 'pem', type: 'spki' }), { flag: 'wx' })
    return
  }
  if (action === 'check-downgrade') {
    const { checkBusinessCompatibility } = await import('../cli/dist/daemon-launcher/index.js')
    const result = await checkBusinessCompatibility(harborHome)
    if (!result.ok) throw Error(result.error.message)
    return
  }
  const toggle = action === 'enable' || action === 'disable'
  if (toggle && !['bot', 'task'].includes(target)) throw Error('Expected task or bot')
  if (!toggle && !['install', 'status', 'rollback', 'restart', 'uninstall'].includes(action)) {
    throw Error('Expected keygen, trust, build, install, status, restart, rollback, uninstall, enable, disable or check-downgrade')
  }
  let params = action === 'install' ? { action, archive: await readFile(target, 'utf8') } : { action, id: target, side: action === 'restart' ? version : undefined }
  const result = await connectRpcClient({ harborHome, autoStart: !(toggle || (action === 'status' && values.business)) })
  if (!result.ok) throw Error(result.error.message)
  try {
    if (toggle || (action === 'status' && values.business)) {
      const status = await result.value.call('daemon.plugins', { action: 'status', businessVersion: 1 })
      if (!status.ok) throw Error(status.error.message)
      if (!toggle) return console.log(JSON.stringify(status.value, null, 2))
      const row = status.value.find(item => item.id === target)
      if (row?.business?.version !== 1 || typeof row.business.generation !== 'string' ||
          !row.business.generation || !row.revision) throw Error('Host does not support business control v1')
      params = { action: 'setEnabled', businessVersion: 1, id: target, enabled: action === 'enable',
        generation: row.business.generation, revision: row.revision }
    }
    const reply = await result.value.call('daemon.plugins', params)
    if (!reply.ok) throw Error(reply.error.message)
    console.log(JSON.stringify(reply.value, null, 2))
  } finally { await result.value.close() }
}
main().catch(error => { console.error(error.message); process.exitCode = 1 })
