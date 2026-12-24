import { createRequire } from 'node:module'
import path from 'node:path'

let cachedImporter: ((url: string) => Promise<Record<string, unknown>>) | undefined

export function nativeEsmImport(url: string): Promise<Record<string, unknown>> {
  if (!cachedImporter) {
    const req = createRequire(import.meta.url)
    const Mod = req('node:module') as {
      new (id: string): { _compile(code: string, filename: string): void; exports: unknown }
    }
    const helper = new Mod('harbor-test-esm-loader.cjs')
    helper._compile('module.exports = (u) => import(u)', path.join(process.cwd(), 'harbor-test-esm-loader.cjs'))
    cachedImporter = helper.exports as (url: string) => Promise<Record<string, unknown>>
  }
  return cachedImporter(url)
}
