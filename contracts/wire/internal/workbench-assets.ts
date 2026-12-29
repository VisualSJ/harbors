// Both consumers live in <package>[/dist]/<module>/internal. Resolve from
// the installed module, never from a project opened by the user.
export function workbenchBuilds(moduleUrl: string): URL[] {
  return ['../../../../frontend/dist/', '../../../frontend/dist/'].map(path => new URL(path, moduleUrl))
}

export function workbenchAssetType(name: string): string | undefined {
  const extension = /^[\w-]+\.(js|css|woff2)$/.exec(name)?.[1]
  switch (extension) {
    case 'js': return 'text/javascript; charset=utf-8'
    case 'css': return 'text/css; charset=utf-8'
    case 'woff2': return 'font/woff2'
  }
}

export function extractWorkbenchHtmlBuildId(html: string): string | undefined {
  const metaMatch =
    /<meta\s+[^>]*name=["']harbor-build-id["'][^>]*content=["']([A-Za-z0-9._:@/-]{1,128})["']/i.exec(
      html
    )
  if (metaMatch?.[1]) return metaMatch[1]
  const scriptMatch = /\bsrc=["'](?:\.\/|\/)?assets\/([A-Za-z0-9._-]{1,128})\.js["']/i.exec(html)
  return scriptMatch?.[1]
}

import { z } from 'zod'

export const WORKBENCH_SAVE_LIMIT = 64 * 1024 * 1024
export const WORKBENCH_CHUNK = 96 * 1024
const asset = <T extends string>(name: T) => z.object({
  name: z.literal(name), size: z.number().int().positive().max(8 * 1024 * 1024),
  digest: z.string().regex(/^[a-f0-9]{64}$/)
}).strict()
export const WorkbenchManifest = z.object({
  nodeId: z.string().regex(/^[a-f0-9]{64}$/),
  version: z.string().regex(/^[a-zA-Z0-9._+-]{1,80}$/),
  files: z.tuple([asset('app.js'), asset('app.css')])
}).strict()

// The same strict read shapes are checked by the shell and by the dispatcher.
export const WorkbenchModuleStatus = z.object({
  action: z.literal('status'), businessVersion: z.literal(1)
}).strict()
export const WorkbenchAdapterList = z.object({ action: z.literal('list') }).strict()
