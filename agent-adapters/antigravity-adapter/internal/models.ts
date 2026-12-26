import { execFile } from 'node:child_process'
import { resolveAntigravityBinary } from './binary.js'
import { buildEnhancedEnv } from './process.js'

type Model = { name: string; levels: string[] }

export const ANTIGRAVITY_EFFORT_LEVELS = [
  'none',
  'low',
  'medium',
  'high',
  'xhigh',
  'max'
] as const

const ALL_VARIANT_LEVELS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

// The CLI lists variants. ACP exposes the same family as model + thought_level.
export function parseAgyModels(stdout: string): Model[] {
  const grouped = new Map<string, Set<string>>()
  for (const line of stdout.split(/\r?\n/)) {
    const [id, label, extra] = line.split('\t')
    if (!id || !label || extra !== undefined || !/^[\w][\w.:/-]{0,127}$/.test(id)) continue
    const suffix = id.slice(id.lastIndexOf('-') + 1)
    const variant =
      ALL_VARIANT_LEVELS.includes(suffix) && label.toLowerCase().endsWith('(' + suffix + ')')
    const name = variant ? id.slice(0, -suffix.length - 1) : id
    const set = grouped.get(name) ?? new Set<string>()
    if (variant) set.add(suffix)
    grouped.set(name, set)
  }
  return Array.from(grouped, ([name, set]) => ({
    name,
    levels: ALL_VARIANT_LEVELS.filter((level) => set.has(level))
  }))
}

export interface AgyModelReaderOptions {
  readonly commandOverride?: string
  readonly env?: Readonly<Record<string, string | undefined>>
}

export function createAgyModelReader(readerOptions?: AgyModelReaderOptions) {
  let pending: Promise<Model[]> | undefined
  let last: Model[] = []
  let expires = 0
  return (discover = false): Promise<Model[]> => {
    if (Date.now() < expires) return Promise.resolve(last)
    if (!discover) return Promise.resolve([])
    return (pending ??= (async () => {
      const enhancedEnv = buildEnhancedEnv(readerOptions?.env)
      const resolved =
        (await resolveAntigravityBinary({
          commandOverride: readerOptions?.commandOverride,
          env: enhancedEnv
        })) ??
        readerOptions?.commandOverride?.trim() ??
        'agy'
      return new Promise<Model[]>((resolve) => {
        execFile(
          resolved,
          ['models'],
          {
            env: enhancedEnv,
            timeout: 15000,
            maxBuffer: 256 * 1024,
            windowsHide: true
          },
          (error, stdout) => {
            const models = error ? [] : parseAgyModels(stdout)
            if (models.length) {
              last = models
              expires = Date.now() + 60000
            }
            resolve(models)
          }
        )
      })
    })().finally(() => {
      pending = undefined
    }))
  }
}
