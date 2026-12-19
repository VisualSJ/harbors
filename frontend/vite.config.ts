import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import react from '@vitejs/plugin-react'
import { defineConfig, type Plugin } from 'vite'

function collectAssetHashes(baseDir: string, currentDir: string, out: Record<string, string>): void {
  if (!existsSync(currentDir)) return
  for (const entry of readdirSync(currentDir, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || entry.name === 'integrity-manifest.json') continue
    const abs = join(currentDir, entry.name)
    if (entry.isDirectory()) {
      collectAssetHashes(baseDir, abs, out)
    } else if (entry.isFile()) {
      const rel = relative(baseDir, abs).split(sep).join('/')
      out[rel] = createHash('sha256').update(readFileSync(abs)).digest('hex')
    }
  }
}

function integrityManifestPlugin(): Plugin {
  let outDir = resolve(fileURLToPath(new URL('.', import.meta.url)), 'dist')
  return {
    name: 'harbor-integrity-manifest',
    configResolved(config) {
      outDir = resolve(config.root, config.build.outDir)
    },
    async closeBundle() {
      if (!existsSync(join(outDir, 'index.html'))) return
      const files: Record<string, string> = {}
      collectAssetHashes(outDir, outDir, files)
      const canonical = Object.keys(files)
        .sort()
        .map((name) => `${name}:${files[name]}`)
        .join('\n')
      const rootHash = createHash('sha256').update(canonical, 'utf8').digest('hex')
      const harborVersion = process.env.npm_package_version || '0.1.0'
      const manifest: Record<string, unknown> = { version: 1, rootHash, harborVersion, files }
      const signingKeyHex = process.env.HARBOR_RELEASE_SIGNING_KEY?.trim()
      if (signingKeyHex && /^[a-f0-9]{64}$/.test(signingKeyHex)) {
        const { createPrivateKey, createPublicKey, sign } = await import('node:crypto')
        const pkcs8Prefix = Buffer.from('302e020100300506032b657004220420', 'hex')
        const privKey = createPrivateKey({
          key: Buffer.concat([pkcs8Prefix, Buffer.from(signingKeyHex, 'hex')]),
          format: 'der',
          type: 'pkcs8'
        })
        const spki = createPublicKey(privKey).export({ format: 'der', type: 'spki' })
        const pubHex = Buffer.from(spki).subarray(-32).toString('hex')
        const payload = Buffer.from(`harbor-integrity-v1:${rootHash}:${harborVersion}`, 'utf8')
        const sigHex = sign(null, payload, privKey).toString('hex')
        manifest.publisherPublicKey = pubHex
        manifest.signature = sigHex
      }
      writeFileSync(
        join(outDir, 'integrity-manifest.json'),
        JSON.stringify(manifest, null, 2) + '\n',
        'utf8'
      )
    }
  }
}

export default defineConfig({
  base: './',
  plugins: [react(), integrityManifestPlugin()],
  server: {
    host: '127.0.0.1',
    port: 5173
  },
  preview: {
    host: '127.0.0.1',
    strictPort: true,
    port: Number(process.env.HARBOR_WEB_PORT ?? 4310)
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    rollupOptions: {
      output: {
        manualChunks: { react: ['react', 'react-dom/client'] }
      }
    }
  }
})
