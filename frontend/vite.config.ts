import { createHash } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve, sep } from 'node:path'
import react from '@vitejs/plugin-react'
import { defineConfig, type Plugin } from 'vite'

function isLocalAssetUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim()
  if (!trimmed) return false
  if (/^(?:https?:)?\/\//i.test(trimmed)) return false
  if (/^(?:data|blob|javascript):/i.test(trimmed)) return false
  return true
}

function resolveDistAsset(distDir: string, rawUrl: string): string | null {
  const cleanUrl = rawUrl.split('#', 1)[0]!.split('?', 1)[0]!.trim()
  const rel = cleanUrl.replace(/^\.\//, '').replace(/^\/+/, '')
  if (!rel) return null
  const candidate = resolve(distDir, rel)
  const prefix = distDir.endsWith(sep) ? distDir : distDir + sep
  if (!candidate.startsWith(prefix)) return null
  return existsSync(candidate) ? candidate : null
}

function computeSriSha384(filePath: string): string {
  const bytes = readFileSync(filePath)
  return 'sha384-' + createHash('sha384').update(bytes).digest('base64')
}

function injectIntegrityAttr(attrs: string, sri: string): string {
  const withoutIntegrity = attrs.replace(/\s+integrity\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
  return `${withoutIntegrity} integrity="${sri}"`
}

function sriIntegrityPlugin(): Plugin {
  let outDir = 'dist'
  let rootDir = process.cwd()
  return {
    name: 'harbor-sri-integrity',
    apply: 'build',
    configResolved(config) {
      rootDir = config.root
      outDir = config.build.outDir
    },
    closeBundle() {
      const distDir = resolve(rootDir, outDir)
      const htmlPath = resolve(distDir, 'index.html')
      if (!existsSync(htmlPath)) return
      let html = readFileSync(htmlPath, 'utf8')

      // Inject SRI for local <script src="..."></script>
      html = html.replace(/<script\b([^>]*)>/gi, (full, attrs: string) => {
        const srcMatch = /\bsrc\s*=\s*["']([^"']+)["']/i.exec(attrs)
        if (!srcMatch || !isLocalAssetUrl(srcMatch[1]!)) return full
        const assetPath = resolveDistAsset(distDir, srcMatch[1]!)
        if (!assetPath) {
          throw new Error(`SRI generation failed: missing local script asset "${srcMatch[1]}"`)
        }
        return `<script${injectIntegrityAttr(attrs, computeSriSha384(assetPath))}>`
      })

      // Inject SRI for local CSS and modulepreload <link ...>
      html = html.replace(/<link\b([^>]*?)(\/?)>/gi, (full, attrs: string, selfClose: string) => {
        const relMatch = /\brel\s*=\s*["']([^"']+)["']/i.exec(attrs)
        const relValue = (relMatch?.[1] ?? '').trim().toLowerCase()
        const relTokens = relValue.split(/\s+/)
        if (!relTokens.includes('stylesheet') && !relTokens.includes('modulepreload')) return full
        const hrefMatch = /\bhref\s*=\s*["']([^"']+)["']/i.exec(attrs)
        if (!hrefMatch || !isLocalAssetUrl(hrefMatch[1]!)) return full
        const assetPath = resolveDistAsset(distDir, hrefMatch[1]!)
        if (!assetPath) {
          throw new Error(`SRI generation failed: missing local link asset "${hrefMatch[1]}"`)
        }
        return `<link${injectIntegrityAttr(attrs, computeSriSha384(assetPath))}${selfClose}>`
      })

      writeFileSync(htmlPath, html, 'utf8')
    }
  }
}

export default defineConfig({
  base: './',
  plugins: [react(), sriIntegrityPlugin()],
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
