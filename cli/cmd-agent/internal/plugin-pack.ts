import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { chmod, lstat, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { builtinModules } from 'node:module'
import path from 'node:path'
import {
  createHarborError,
  isBuiltinAgentKind,
  isValidCustomAdapterId,
  type HarborAgentPackageV1,
  type HarborError
} from '@harbor/contracts'
import { sha256Hex } from './plugin-crypto.js'
import { isRecord, validateFolderLocally } from './plugin-validate.js'

const NODE_BUILTIN_SET = new Set([
  ...builtinModules,
  ...builtinModules.map((m) => (m.startsWith('node:') ? m.slice(5) : `node:${m}`))
])

function resolveInRepoContractsEntry(pluginDir: string, pluginId: string): string | null {
  if (!isBuiltinAgentKind(pluginId)) return null
  const parent = path.dirname(pluginDir)
  if (path.basename(parent) !== 'agent-adapters') return null
  const repoRoot = path.dirname(parent)
  const tsEntry = path.join(repoRoot, 'contracts', 'index.ts')
  if (existsSync(tsEntry)) return tsEntry
  const jsEntry = path.join(repoRoot, 'contracts', 'dist', 'index.js')
  if (existsSync(jsEntry)) return jsEntry
  return null
}

function extractStaticModuleSpecifiers(code: string): readonly string[] {
  const specs: string[] = []
  const staticRe = /(?:^|\n)\s*(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/g
  const dynamicRe = /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g
  for (const match of code.matchAll(staticRe)) {
    if (match[1]) specs.push(match[1])
  }
  for (const match of code.matchAll(dynamicRe)) {
    if (match[1]) specs.push(match[1])
  }
  return specs
}

interface MinimalEsbuildModule {
  build(options: Record<string, unknown>): Promise<{
    readonly outputFiles?: readonly { readonly text: string }[]
  }>
}

async function loadEsbuildOptional(
  customLoader?: () => Promise<unknown>
): Promise<MinimalEsbuildModule | null> {
  try {
    const pkgName = 'esbuild'
    const mod = customLoader ? await customLoader() : await import(pkgName)
    if (isRecord(mod) && typeof mod.build === 'function') {
      return mod as unknown as MinimalEsbuildModule
    }
    if (isRecord(mod) && isRecord(mod.default) && typeof mod.default.build === 'function') {
      return mod.default as unknown as MinimalEsbuildModule
    }
    return null
  } catch {
    return null
  }
}

export async function bundleCustomPluginEntry(input: {
  readonly pluginDir: string
  readonly pluginId: string
  readonly entryRealPath: string
  readonly esbuildLoader?: () => Promise<unknown>
}): Promise<
  { readonly ok: true; readonly bundle: string } | { readonly ok: false; readonly error: HarborError }
> {
  const contractsEntry = resolveInRepoContractsEntry(input.pluginDir, input.pluginId)
  const entrySource = await readFile(input.entryRealPath, 'utf8')

  if (!contractsEntry) {
    const forbidden = extractStaticModuleSpecifiers(entrySource).find((s) =>
      s.startsWith('@harbor/')
    )
    if (forbidden) {
      return {
        ok: false,
        error: createHarborError(
          'INVALID_ARGUMENT',
          `外部第三方插件禁止导入宿主内部包 "${forbidden}"（仅允许 Node 标准库与 AdapterHostContext）`
        )
      }
    }
  }

  const esbuild = await loadEsbuildOptional(input.esbuildLoader)
  if (esbuild) {
    try {
      const boundaryPlugin = {
        name: 'harbor-agent-boundary',
        setup(build: {
          onResolve(
            opts: { readonly filter: RegExp },
            cb: (args: { readonly path: string }) => unknown
          ): void
        }) {
          if (contractsEntry) {
            build.onResolve({ filter: /^@harbor\/contracts$/ }, () => ({
              path: contractsEntry
            }))
            build.onResolve({ filter: /^@harbor\// }, (args) => ({
              errors: [
                {
                  text: `内置适配器打包仅允许内联 @harbor/contracts 纯常量/辅助函数，禁止导入 "${args.path}"`
                }
              ]
            }))
          } else {
            build.onResolve({ filter: /^@harbor\// }, (args) => ({
              errors: [
                {
                  text: `外部第三方插件禁止导入宿主内部包 "${args.path}"（仅允许 Node 标准库与 AdapterHostContext）`
                }
              ]
            }))
          }
        }
      }

      const built = await esbuild.build({
        entryPoints: [input.entryRealPath],
        bundle: true,
        write: false,
        format: 'esm',
        platform: 'node',
        target: 'node22',
        logLevel: 'silent',
        external: ['node:*', ...builtinModules],
        plugins: [boundaryPlugin]
      })
      const text = built.outputFiles?.[0]?.text
      if (!text || text.trim().length === 0) {
        return {
          ok: false,
          error: createHarborError('INTERNAL', 'esbuild 打包未生成有效 ESM 代码输出')
        }
      }
      return { ok: true, bundle: text }
    } catch (cause) {
      return {
        ok: false,
        error: createHarborError(
          'INVALID_ARGUMENT',
          `esbuild 打包失败：${cause instanceof Error ? cause.message : String(cause)}`
        )
      }
    }
  }

  // Fallback when esbuild is unavailable: accept single-file .mjs/.js with zero external/relative imports
  if (!/\.(?:mjs|js)$/i.test(input.entryRealPath)) {
    return {
      ok: false,
      error: createHarborError(
        'UNAVAILABLE',
        `当前环境未安装 esbuild，无法编译 "${path.basename(input.entryRealPath)}"；请安装 esbuild 或提供零相对导入的单文件 .mjs`
      )
    }
  }
  const nonBuiltinImport = extractStaticModuleSpecifiers(entrySource).find(
    (spec) => !NODE_BUILTIN_SET.has(spec)
  )
  if (nonBuiltinImport) {
    return {
      ok: false,
      error: createHarborError(
        'UNAVAILABLE',
        `当前环境未安装 esbuild，且入口包含外部或相对导入 "${nonBuiltinImport}"；请安装 esbuild 或预编译为零外部依赖单文件 .mjs`
      )
    }
  }
  return { ok: true, bundle: entrySource }
}

export async function stagePackageIntoAgentsDir(
  agentsDir: string,
  pkg: HarborAgentPackageV1
): Promise<
  | { readonly ok: true; readonly destDir: string; readonly entryFile?: string }
  | { readonly ok: false; readonly error: HarborError }
> {
  const id = pkg.manifest.id
  await mkdir(agentsDir, { recursive: true, mode: 0o700 })
  if (process.platform !== 'win32') {
    await chmod(agentsDir, 0o700).catch(() => {})
  }
  const stagingDir = path.join(agentsDir, `.staging-${id}-${randomUUID()}`)
  const destDir = path.join(agentsDir, id)
  let entryFile: string | undefined

  try {
    await mkdir(stagingDir, { recursive: true, mode: 0o700 })
    if (process.platform !== 'win32') {
      await chmod(stagingDir, 0o700)
    }

    const driver = pkg.manifest.driver ?? 'custom'
    let diskManifest: Record<string, unknown>
    if (driver === 'custom') {
      const bundle = pkg.bundle ?? ''
      const bundleHash = sha256Hex(Buffer.from(bundle, 'utf8'))
      entryFile = `./${bundleHash}.mjs`
      const entryAbs = path.join(stagingDir, `${bundleHash}.mjs`)
      await writeFile(entryAbs, bundle, { encoding: 'utf8', mode: 0o600 })
      if (process.platform !== 'win32') {
        await chmod(entryAbs, 0o600)
      }
      diskManifest = { ...pkg.manifest, driver: 'custom', entry: entryFile }
    } else {
      diskManifest = { ...pkg.manifest, driver }
      delete diskManifest.entry
    }

    const manifestAbs = path.join(stagingDir, 'adapter.json')
    await writeFile(manifestAbs, `${JSON.stringify(diskManifest, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600
    })
    if (process.platform !== 'win32') {
      await chmod(manifestAbs, 0o600)
    }

    const validated = await validateFolderLocally(stagingDir, 'managed', {
      enforcePermissions: true,
      strictManifestSchema: false
    })
    if (!validated.ok) {
      await rm(stagingDir, { recursive: true, force: true }).catch(() => {})
      return {
        ok: false,
        error: createHarborError('INVALID_ARGUMENT', validated.diagnostic.message)
      }
    }

    const backupDir = path.join(agentsDir, `.backup-${id}-${randomUUID()}`)
    let movedOld = false
    try {
      await rename(destDir, backupDir)
      movedOld = true
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') throw cause
    }

    try {
      await rename(stagingDir, destDir)
    } catch (cause) {
      if (movedOld) {
        await rename(backupDir, destDir).catch(() => {})
      }
      throw cause
    }
    if (movedOld) {
      await rm(backupDir, { recursive: true, force: true }).catch(() => {})
    }

    return { ok: true, destDir, ...(entryFile ? { entryFile } : {}) }
  } catch (cause) {
    await rm(stagingDir, { recursive: true, force: true }).catch(() => {})
    return {
      ok: false,
      error: createHarborError(
        'INTERNAL',
        `写入受管插件目录失败：${cause instanceof Error ? cause.message : String(cause)}`
      )
    }
  }
}

export async function normalizeDirectoryPermissionsRecursive(dirPath: string): Promise<void> {
  if (process.platform === 'win32') return
  await chmod(dirPath, 0o700)
  const entries = await readdir(dirPath, { withFileTypes: true })
  for (const entry of entries) {
    const childPath = path.join(dirPath, entry.name)
    const lst = await lstat(childPath)
    if (lst.isSymbolicLink()) {
      throw new Error(`插件目录内禁止包含软链接：${childPath}`)
    }
    if (lst.isDirectory()) {
      await normalizeDirectoryPermissionsRecursive(childPath)
    } else if (lst.isFile()) {
      await chmod(childPath, 0o600)
    }
  }
}

export function deriveDefaultSlug(dirPath: string): string {
  const base = path
    .basename(path.resolve(dirPath))
    .toLowerCase()
    .replace(/[^a-z0-9-_]+/g, '-')
    .replace(/^-+|-+$/g, '')
  if (base.length >= 2 && isValidCustomAdapterId(base)) {
    return base
  }
  return 'my-custom-agent'
}

export function titleFromSlug(slug: string): string {
  return slug
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => part[0]!.toUpperCase() + part.slice(1))
    .join(' ')
}

export function renderCustomEntryTemplate(defaultCommand: string): string {
  return `import { spawn } from 'node:child_process'

export function createAdapter(ctx) {
  return {
    async spawnStructured(options) {
      const bin = options.commandOverride ?? ${JSON.stringify(defaultCommand)}
      const args = options.argsOverride ?? ['--json']
      const child = spawn(bin, args, {
        cwd: options.cwd,
        env: { ...process.env, ...options.env },
        stdio: ['pipe', 'pipe', 'pipe']
      })

      let turnSeq = 0
      let activeTurnId = 'turn-1'
      const feedLine = ctx.createJsonlLineReader((msg) => {
        if (!msg || typeof msg !== 'object') return
        if (msg.type === 'text' || msg.type === 'delta') {
          options.onEvent({
            type: 'message.delta',
            turnId: activeTurnId,
            messageId: \`\${activeTurnId}-msg\`,
            role: 'assistant',
            delta: String(msg.delta ?? msg.text ?? '')
          })
        } else if (msg.type === 'done') {
          options.onEvent({
            type: 'turn.finished',
            turnId: activeTurnId,
            outcome: 'completed'
          })
          options.onEvent({ type: 'session.status', status: 'idle' })
        }
      })

      child.stdout.on('data', feedLine)
      child.on('error', (err) => {
        ctx.logger.warn(\`spawn failed: \${err.message}\`)
        options.onEvent({ type: 'session.status', status: 'error', reason: err.message })
      })
      child.on('close', (code) => {
        feedLine.flush()
        options.onEvent({ type: 'agent.exited', exitCode: code, confirmed: true })
        options.onEvent({ type: 'session.status', status: 'exited' })
      })

      options.onEvent({ type: 'agent.detected', mode: 'structured', confidence: 1, detectedBy: 'adapter' })

      const session = {
        async sendTurn(prompt) {
          turnSeq += 1
          activeTurnId = \`turn-\${turnSeq}\`
          options.onEvent({ type: 'turn.started', turnId: activeTurnId, userPrompt: prompt })
          options.onEvent({ type: 'session.status', status: 'running' })
          child.stdin.write(JSON.stringify({ prompt }) + '\\n')
          return { ok: true, value: undefined }
        },
        async resolveApproval() {
          return { ok: true, value: undefined }
        },
        async stop() {
          child.kill('SIGTERM')
          return { ok: true, value: undefined }
        }
      }

      if (options.initialPrompt) {
        await session.sendTurn(options.initialPrompt)
      }

      return { ok: true, value: session }
    }
  }
}
`
}
