import { randomUUID } from 'node:crypto'
import { chmod, cp, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import {
  ADAPTER_API_VERSION,
  createHarborError,
  evaluateOnlineAgentUpdates,
  HARBOR_VERSION,
  isBuiltinAgentKind,
  isValidAdapterId,
  isValidCustomAdapterId,
  MAX_HARBOR_AGENT_PACKAGE_BYTES,
  RPC_METHOD,
  type AgentPluginDiagnostic,
  type AgentPluginOnlineUpdateEntry,
  type AgentPluginsResult,
  type HarborAgentPackageV1,
  type HarborError
} from '@harbor/contracts'
import { connectRpcClient } from '../../rpc-client/index.js'
import { decodePackageBytes, encodePackageBytes } from './plugin-crypto.js'
import {
  downloadAndVerifyOnlinePackageLocal,
  fetchAndVerifyOnlineIndexLocal,
  readOfflineLocalVersions
} from './plugin-online.js'
import {
  bundleCustomPluginEntry,
  deriveDefaultSlug,
  normalizeDirectoryPermissionsRecursive,
  renderCustomEntryTemplate,
  stagePackageIntoAgentsDir,
  titleFromSlug
} from './plugin-pack.js'
import {
  isRecord,
  readLinksFile,
  resolveHarborHomePath,
  validateFolderLocally,
  writeLinksFileAtomic
} from './plugin-validate.js'

export interface PluginCommandInput {
  readonly subcommand?: string
  readonly positionals: readonly string[]
  readonly flags: Readonly<Record<string, string | boolean>>
  readonly json: boolean
  readonly harborHome?: string
  readonly importModule?: (moduleUrl: string) => Promise<Record<string, unknown>>
  readonly esbuildLoader?: () => Promise<unknown>
  readonly fetchImpl?: typeof fetch
}

export interface PluginCommandResult {
  readonly exitCode: number
  readonly data?: unknown
  readonly text?: string
  readonly error?: HarborError
}

function stringFlag(
  flags: Readonly<Record<string, string | boolean>>,
  ...names: string[]
): string | undefined {
  for (const name of names) {
    const value = flags[name]
    if (typeof value === 'string' && value.trim().length > 0) {
      return value.trim()
    }
  }
  return undefined
}

function formatPluginsReport(snap: AgentPluginsResult): string {
  const lines: string[] = []
  lines.push(
    `Harbors ${snap.harborVersion} · Adapter API v${snap.hostApiVersion} · Managed dir: ${snap.agentsDir}`
  )
  if (snap.rejected.length > 0) {
    lines.push('')
    lines.push(`Rejected / Incompatible Adapters (${snap.rejected.length}):`)
    for (const r of snap.rejected) {
      const title = r.displayName
        ? `${r.displayName}${r.id ? ` (${r.id})` : ''}`
        : r.id ?? path.basename(r.pluginDir)
      const ver = r.version ? ` v${r.version}` : ''
      lines.push(`  ⚠ ${title}${ver} [${r.reason}] — ${r.message}`)
      lines.push(`    path: ${r.pluginDir}`)
      if (r.upgradeHint) {
        lines.push(`    upgrade: ${r.upgradeHint}`)
      }
    }
  }
  lines.push('')
  lines.push(`Loaded Adapters (${snap.catalog.length}):`)
  for (const entry of snap.catalog) {
    const sourceBadge =
      entry.source === 'builtin'
        ? entry.hasOverride
          ? `hot-updated v${entry.version ?? HARBOR_VERSION} (builtin v${entry.builtinVersion ?? HARBOR_VERSION})`
          : `builtin v${entry.version ?? HARBOR_VERSION}`
        : entry.pluginSource === 'linked'
          ? `linked v${entry.version ?? '0.0.0'} (API ${entry.adapterApiVersion ?? '1.0'})`
          : `custom v${entry.version ?? '0.0.0'} (API ${entry.adapterApiVersion ?? '1.0'})`
    const modes = [
      entry.supportsStructured ? 'structured' : null,
      entry.supportsPty ? 'pty' : null
    ]
      .filter(Boolean)
      .join('+')
    const cliStatus = entry.installed
      ? `installed (${entry.resolvedBinaryPath})`
      : `missing "${entry.defaultCommand}"${entry.installHint ? ` — ${entry.installHint}` : ''}`
    lines.push(`  • ${entry.kind}\t${entry.displayName}\t[${sourceBadge}] (${modes})\t${cliStatus}`)
  }
  return lines.join('\n')
}

function formatUpdatesReport(updates: readonly AgentPluginOnlineUpdateEntry[]): string {
  if (updates.length === 0) {
    return '线上索引暂无可用 Agent 插件条目。'
  }
  const lines: string[] = ['Online Agent Plugin Updates:']
  for (const item of updates) {
    const localLabel = item.localVersion ? `v${item.localVersion}` : 'not installed'
    const statusLabel =
      item.status === 'update_available'
        ? `UPDATE AVAILABLE -> v${item.remoteVersion}`
        : item.status === 'available_install'
          ? `AVAILABLE -> v${item.remoteVersion}`
          : item.status === 'up_to_date'
            ? `up-to-date (v${item.remoteVersion})`
            : `INCOMPATIBLE (v${item.remoteVersion}): ${item.message ?? ''}`
    lines.push(`  • ${item.id}\t${item.displayName}\t[${localLabel}] ${statusLabel}`)
  }
  return lines.join('\n')
}

export async function runAgentPluginSubcommand(
  input: PluginCommandInput,
  isManagedEnv: boolean
): Promise<PluginCommandResult> {
  const sub = input.subcommand!

  if (
    isManagedEnv &&
    (sub === 'install' || sub === 'uninstall' || sub === 'pack' || sub === 'update')
  ) {
    return {
      exitCode: 1,
      error: createHarborError(
        'UNAUTHORIZED',
        '受管 Agent 进程无权打包、安装、热更或卸载 Agent 适配器'
      )
    }
  }

  if (sub === 'init') {
    const targetDir = input.positionals[0] ?? stringFlag(input.flags, 'dir', 'path')
    if (!targetDir) {
      return {
        exitCode: 2,
        error: createHarborError(
          'INVALID_ARGUMENT',
          'Missing target directory. Usage: harbor agent init <dir> [--driver custom|acp|pty] [--id <slug>]'
        )
      }
    }
    const driverRaw = stringFlag(input.flags, 'driver') ?? 'custom'
    if (driverRaw !== 'custom' && driverRaw !== 'acp' && driverRaw !== 'pty') {
      return {
        exitCode: 2,
        error: createHarborError(
          'INVALID_ARGUMENT',
          `Invalid --driver "${driverRaw}". Expected "custom", "acp", or "pty".`
        )
      }
    }
    const slug = stringFlag(input.flags, 'id') ?? deriveDefaultSlug(targetDir)
    const force = Boolean(input.flags.force)
    if (isBuiltinAgentKind(slug) && !force) {
      return {
        exitCode: 2,
        error: createHarborError(
          'INVALID_ARGUMENT',
          `Adapter id "${slug}" matches a built-in Harbor engine; choose another slug (or pass --force to create an override template).`
        )
      }
    }
    if (!isValidAdapterId(slug) || (!isBuiltinAgentKind(slug) && !isValidCustomAdapterId(slug))) {
      return {
        exitCode: 2,
        error: createHarborError(
          'INVALID_ARGUMENT',
          `Invalid adapter id "${slug}". Expected 2..48 lowercase alphanumeric, "-" or "_" characters.`
        )
      }
    }

    const absDir = path.resolve(targetDir)
    const manifestPath = path.join(absDir, 'adapter.json')
    if (!force) {
      const exists = await stat(manifestPath)
        .then(() => true)
        .catch(() => false)
      if (exists) {
        return {
          exitCode: 1,
          error: createHarborError(
            'CONFLICT',
            `adapter.json already exists in ${absDir} (pass --force to overwrite)`
          )
        }
      }
    }

    const displayName = stringFlag(input.flags, 'name') ?? titleFromSlug(slug)
    const defaultCommand = stringFlag(input.flags, 'command') ?? slug
    await mkdir(absDir, { recursive: true, mode: 0o700 })
    if (process.platform !== 'win32') {
      await chmod(absDir, 0o700).catch(() => {})
    }

    const manifestObj: Record<string, unknown> = {
      id: slug,
      displayName,
      version: '0.1.0',
      adapterApiVersion: ADAPTER_API_VERSION,
      minHarborVersion: HARBOR_VERSION,
      description: `${displayName} CLI coding agent adapter`,
      descriptionZh: `${displayName} CLI 编程代理适配器`,
      driver: driverRaw,
      ...(driverRaw === 'custom' ? { entry: './index.mjs' } : {}),
      defaultCommand,
      defaultArgs: driverRaw === 'acp' ? ['acp'] : [],
      supportsStructured: driverRaw !== 'pty',
      supportsPty: true,
      ...(driverRaw !== 'pty'
        ? {
            supportsResume: false,
            supportsInterrupt: driverRaw === 'acp',
            supportsConfig: driverRaw === 'acp',
            modelInput: 'text'
          }
        : {}),
      installHint: `Install "${defaultCommand}" and ensure it is available on PATH`,
      upgradeHint: `harbor agent pack ${absDir}`
    }

    await writeFile(manifestPath, `${JSON.stringify(manifestObj, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600
    })
    if (process.platform !== 'win32') {
      await chmod(manifestPath, 0o600).catch(() => {})
    }
    const filesCreated = [manifestPath]
    if (driverRaw === 'custom') {
      const entryPath = path.join(absDir, 'index.mjs')
      await writeFile(entryPath, renderCustomEntryTemplate(defaultCommand), {
        encoding: 'utf8',
        mode: 0o600
      })
      if (process.platform !== 'win32') {
        await chmod(entryPath, 0o600).catch(() => {})
      }
      filesCreated.push(entryPath)
    }

    return {
      exitCode: 0,
      data: { id: slug, driver: driverRaw, pluginDir: absDir, files: filesCreated },
      text: `Initialized ${driverRaw} Agent Adapter "${slug}" in ${absDir}`
    }
  }

  if (sub === 'validate') {
    const targetDir = input.positionals[0] ?? stringFlag(input.flags, 'dir', 'path') ?? '.'
    const execProbe = Boolean(input.flags['exec-probe'])
    const validated = await validateFolderLocally(targetDir, 'managed', {
      execProbe,
      allowTypeScriptEntry: !execProbe,
      enforcePermissions: true,
      strictManifestSchema: true,
      harborHome: input.harborHome,
      importModule: input.importModule
    })
    if (!validated.ok) {
      return {
        exitCode: 1,
        data: { valid: false, diagnostic: validated.diagnostic },
        error: createHarborError('INVALID_ARGUMENT', validated.diagnostic.message, {
          reason: validated.diagnostic.reason,
          pluginDir: validated.diagnostic.pluginDir,
          ...(validated.diagnostic.upgradeHint ? { upgradeHint: validated.diagnostic.upgradeHint } : {})
        })
      }
    }
    const cliLine = validated.binaryInstalled
      ? `CLI binary "${validated.manifest.defaultCommand}" found at ${validated.resolvedBinaryPath}`
      : `CLI binary "${validated.manifest.defaultCommand}" not currently on PATH (adapter will load with installed=false)`
    const modeLabel = execProbe ? 'static+exec-probe' : 'static-only (no code executed)'
    return {
      exitCode: 0,
      data: {
        valid: true,
        validationMode: execProbe ? 'exec-probe' : 'static',
        manifest: validated.manifest,
        binaryInstalled: validated.binaryInstalled,
        resolvedBinaryPath: validated.resolvedBinaryPath
      },
      text: `✓ Valid Agent Adapter "${validated.manifest.displayName}" (${validated.manifest.kind} v${validated.manifest.version}, API v${validated.manifest.adapterApiVersion}, driver=${validated.manifest.driver}, ${modeLabel})\n  ${cliLine}`
    }
  }

  if (sub === 'pack') {
    const targetDir = input.positionals[0] ?? stringFlag(input.flags, 'dir', 'path') ?? '.'
    const absDir = path.resolve(targetDir)
    const signKeyPath = stringFlag(input.flags, 'sign')
    const outFlag = stringFlag(input.flags, 'out')

    const validated = await validateFolderLocally(absDir, 'managed', {
      execProbe: false,
      allowTypeScriptEntry: true,
      enforcePermissions: false,
      strictManifestSchema: true,
      skipNodeModulesForBundling: true
    })
    if (!validated.ok) {
      return {
        exitCode: 1,
        error: createHarborError('INVALID_ARGUMENT', validated.diagnostic.message, {
          reason: validated.diagnostic.reason,
          pluginDir: validated.diagnostic.pluginDir
        })
      }
    }

    let bundle: string | undefined
    if ((validated.manifestJson.driver ?? 'custom') === 'custom') {
      const bundled = await bundleCustomPluginEntry({
        pluginDir: absDir,
        pluginId: validated.manifestJson.id,
        entryRealPath: validated.entryRealPath!,
        esbuildLoader: input.esbuildLoader
      })
      if (!bundled.ok) {
        return { exitCode: 1, error: bundled.error }
      }
      bundle = bundled.bundle
    }

    let privateKeyPem: string | undefined
    if (signKeyPath) {
      try {
        privateKeyPem = await readFile(path.resolve(signKeyPath), 'utf8')
      } catch (cause) {
        return {
          exitCode: 1,
          error: createHarborError(
            'INVALID_ARGUMENT',
            `无法读取签名私钥 "${signKeyPath}"：${cause instanceof Error ? cause.message : String(cause)}`
          )
        }
      }
    }

    const encoded = encodePackageBytes({
      manifest: validated.manifestJson,
      bundle,
      privateKeyPem
    })
    if (!encoded.ok) {
      return { exitCode: 1, error: encoded.error }
    }

    const defaultFileName = `${encoded.pkg.manifest.id}-${encoded.pkg.manifest.version}.harbor-agent`
    let outPath: string
    if (!outFlag) {
      outPath = path.resolve(process.cwd(), defaultFileName)
    } else {
      const candidate = path.resolve(outFlag)
      const isDir = await stat(candidate)
        .then((s) => s.isDirectory())
        .catch(() => false)
      outPath = isDir ? path.join(candidate, defaultFileName) : candidate
    }

    await mkdir(path.dirname(outPath), { recursive: true })
    await writeFile(outPath, encoded.bytes)

    return {
      exitCode: 0,
      data: {
        id: encoded.pkg.manifest.id,
        version: encoded.pkg.manifest.version,
        driver: encoded.pkg.manifest.driver ?? 'custom',
        outPath,
        size: encoded.bytes.byteLength,
        sha256: encoded.fileSha256,
        contentSha256: encoded.pkg.sha256,
        signed: Boolean(encoded.pkg.signature),
        ...(encoded.pkg.signature
          ? { keyFingerprint: encoded.pkg.signature.keyFingerprint }
          : {})
      },
      text: `Packed Agent Adapter "${encoded.pkg.manifest.id}" v${encoded.pkg.manifest.version} -> ${outPath} (${encoded.bytes.byteLength} bytes${encoded.pkg.signature ? `, signed ${encoded.pkg.signature.keyFingerprint.slice(0, 16)}` : ''})`
    }
  }

  if (sub === 'install') {
    const targetRaw = input.positionals[0] ?? stringFlag(input.flags, 'dir', 'path', 'file')
    if (!targetRaw) {
      return {
        exitCode: 2,
        error: createHarborError(
          'INVALID_ARGUMENT',
          'Missing adapter directory or .harbor-agent package file. Usage: harbor agent install <dir|file.harbor-agent> [--link]'
        )
      }
    }
    const absTarget = path.resolve(targetRaw)
    const linkMode = Boolean(input.flags.link)
    const harborHome = resolveHarborHomePath(input.harborHome)
    const agentsDir = path.join(harborHome, 'config', 'agents')
    const linksFilePath = path.join(harborHome, 'config', 'agent-links.json')

    let targetStats: import('node:fs').Stats
    try {
      targetStats = await stat(absTarget)
    } catch {
      return {
        exitCode: 1,
        error: createHarborError('NOT_FOUND', `路径不存在：${absTarget}`)
      }
    }

    // 1. Single-file .harbor-agent package installation
    if (targetStats.isFile()) {
      if (linkMode) {
        return {
          exitCode: 2,
          error: createHarborError(
            'INVALID_ARGUMENT',
            '--link 仅适用于挂载本地开发文件夹；安装 .harbor-agent 插件包请勿传 --link'
          )
        }
      }
      if (targetStats.size > MAX_HARBOR_AGENT_PACKAGE_BYTES) {
        return {
          exitCode: 1,
          error: createHarborError('INVALID_ARGUMENT', '插件包体积超出 2 MiB 安全上限')
        }
      }
      const bytes = await readFile(absTarget)
      const decoded = decodePackageBytes(bytes, false)
      if (!decoded.ok) {
        return { exitCode: 1, error: decoded.error }
      }
      const pkg = decoded.pkg

      const clientRes = await connectRpcClient({ harborHome, autoStart: false })
      if (clientRes.ok) {
        try {
          const rpcRes = await clientRes.value.call<AgentPluginsResult>(
            RPC_METHOD.AGENT_PLUGINS,
            {
              action: 'installPackage',
              packageBase64: bytes.toString('base64')
            }
          )
          if (!rpcRes.ok) return { exitCode: 1, error: rpcRes.error }
          const destDir = path.join(agentsDir, pkg.manifest.id)
          return {
            exitCode: 0,
            data: {
              id: pkg.manifest.id,
              version: pkg.manifest.version,
              mode: 'package',
              pluginDir: destDir,
              hotReloaded: true
            },
            text: `Installed Agent Adapter "${pkg.manifest.id}" v${pkg.manifest.version} from ${absTarget} (hot-loaded into running daemon)`
          }
        } finally {
          await clientRes.value.close()
        }
      }

      const staged = await stagePackageIntoAgentsDir(agentsDir, pkg)
      if (!staged.ok) return { exitCode: 1, error: staged.error }
      return {
        exitCode: 0,
        data: {
          id: pkg.manifest.id,
          version: pkg.manifest.version,
          mode: 'package',
          pluginDir: staged.destDir,
          ...(staged.entryFile ? { entry: staged.entryFile } : {}),
          hotReloaded: false
        },
        text: `Installed Agent Adapter "${pkg.manifest.id}" v${pkg.manifest.version} -> ${staged.destDir}`
      }
    }

    // 2. Directory installation (either --link or managed staging)
    if (linkMode) {
      const validated = await validateFolderLocally(absTarget, 'linked', {
        enforcePermissions: true,
        strictManifestSchema: false
      })
      if (!validated.ok) {
        return {
          exitCode: 1,
          error: createHarborError('INVALID_ARGUMENT', validated.diagnostic.message, {
            reason: validated.diagnostic.reason,
            pluginDir: validated.diagnostic.pluginDir
          })
        }
      }

      const clientRes = await connectRpcClient({ harborHome, autoStart: false })
      if (clientRes.ok) {
        try {
          const rpcRes = await clientRes.value.call<AgentPluginsResult>(RPC_METHOD.AGENT_PLUGINS, {
            action: 'installLink',
            targetPath: absTarget
          })
          if (!rpcRes.ok) return { exitCode: 1, error: rpcRes.error }
          const rejectedDiag = rpcRes.value.rejected.find(
            (r) => r.id === validated.manifest.kind || path.resolve(r.pluginDir) === absTarget
          )
          const loadedOk =
            !rejectedDiag && rpcRes.value.catalog.some((c) => c.kind === validated.manifest.kind)
          return {
            exitCode: rejectedDiag ? 1 : 0,
            data: {
              id: validated.manifest.kind,
              mode: 'linked',
              pluginDir: absTarget,
              hotReloaded: loadedOk,
              ...(rejectedDiag ? { rejected: rejectedDiag } : {})
            },
            text: rejectedDiag
              ? `Linked Agent Adapter "${validated.manifest.kind}" -> ${absTarget}, but NOT loaded: ${rejectedDiag.message}`
              : `Linked Agent Adapter "${validated.manifest.kind}" -> ${absTarget} (hot-loaded into running daemon)`,
            ...(rejectedDiag
              ? {
                  error: createHarborError('INVALID_ARGUMENT', rejectedDiag.message, {
                    reason: rejectedDiag.reason,
                    pluginDir: rejectedDiag.pluginDir
                  })
                }
              : {})
          }
        } finally {
          await clientRes.value.close()
        }
      }

      const agentsPrefix = agentsDir.endsWith(path.sep) ? agentsDir : agentsDir + path.sep
      if (absTarget === agentsDir || absTarget.startsWith(agentsPrefix)) {
        return {
          exitCode: 1,
          error: createHarborError(
            'INVALID_ARGUMENT',
            `Directory ${absTarget} is already inside ${agentsDir}; --link is only for external folders.`
          )
        }
      }
      const existing = await readLinksFile(linksFilePath)
      if (!existing.includes(absTarget)) {
        await writeLinksFileAtomic(linksFilePath, [...existing, absTarget])
      }
      return {
        exitCode: 0,
        data: {
          id: validated.manifest.kind,
          mode: 'linked',
          pluginDir: absTarget,
          hotReloaded: false
        },
        text: `Linked Agent Adapter "${validated.manifest.kind}" -> ${absTarget} in ${linksFilePath}`
      }
    }

    // Managed folder install: pack to single-file content-hashed <bundleSha256>.mjs whenever possible!
    const validated = await validateFolderLocally(absTarget, 'managed', {
      allowTypeScriptEntry: true,
      enforcePermissions: true,
      strictManifestSchema: true,
      skipNodeModulesForBundling: true
    })
    if (!validated.ok) {
      return {
        exitCode: 1,
        error: createHarborError('INVALID_ARGUMENT', validated.diagnostic.message, {
          reason: validated.diagnostic.reason,
          pluginDir: validated.diagnostic.pluginDir
        })
      }
    }

    let packedForInstall:
      | { readonly bytes: Buffer; readonly pkg: HarborAgentPackageV1 }
      | null = null
    if ((validated.manifestJson.driver ?? 'custom') !== 'custom') {
      const enc = encodePackageBytes({ manifest: validated.manifestJson })
      if (enc.ok) packedForInstall = { bytes: enc.bytes, pkg: enc.pkg }
    } else if (validated.entryRealPath) {
      const bundled = await bundleCustomPluginEntry({
        pluginDir: absTarget,
        pluginId: validated.manifestJson.id,
        entryRealPath: validated.entryRealPath,
        esbuildLoader: input.esbuildLoader
      })
      if (bundled.ok) {
        const enc = encodePackageBytes({
          manifest: validated.manifestJson,
          bundle: bundled.bundle
        })
        if (enc.ok) packedForInstall = { bytes: enc.bytes, pkg: enc.pkg }
      } else if (bundled.error.code === 'INVALID_ARGUMENT') {
        return { exitCode: 1, error: bundled.error }
      }
    }

    if (packedForInstall) {
      const clientRes = await connectRpcClient({ harborHome, autoStart: false })
      if (clientRes.ok) {
        try {
          const rpcRes = await clientRes.value.call<AgentPluginsResult>(
            RPC_METHOD.AGENT_PLUGINS,
            {
              action: 'installPackage',
              packageBase64: packedForInstall.bytes.toString('base64')
            }
          )
          if (!rpcRes.ok) return { exitCode: 1, error: rpcRes.error }
          const destDir = path.join(agentsDir, validated.manifest.kind)
          return {
            exitCode: 0,
            data: {
              id: validated.manifest.kind,
              version: validated.manifest.version,
              mode: 'managed',
              pluginDir: destDir,
              hotReloaded: true
            },
            text: `Installed Agent Adapter "${validated.manifest.kind}" v${validated.manifest.version} to ${destDir} (hot-loaded into running daemon)`
          }
        } finally {
          await clientRes.value.close()
        }
      }

      const staged = await stagePackageIntoAgentsDir(agentsDir, packedForInstall.pkg)
      if (!staged.ok) return { exitCode: 1, error: staged.error }
      return {
        exitCode: 0,
        data: {
          id: validated.manifest.kind,
          version: validated.manifest.version,
          mode: 'managed',
          pluginDir: staged.destDir,
          ...(staged.entryFile ? { entry: staged.entryFile } : {}),
          hotReloaded: false
        },
        text: `Installed Agent Adapter "${validated.manifest.kind}" v${validated.manifest.version} to ${staged.destDir}`
      }
    }

    // Fallback directory staging when esbuild is unavailable on a multi-file JS folder
    await mkdir(agentsDir, { recursive: true, mode: 0o700 })
    const destDir = path.join(agentsDir, validated.manifest.kind)
    const stagingDir = path.join(agentsDir, `.staging-${validated.manifest.kind}-${randomUUID()}`)
    try {
      await cp(absTarget, stagingDir, {
        recursive: true,
        force: true,
        verbatimSymlinks: true,
        filter: (src) => path.basename(src) !== '.git'
      })
      await normalizeDirectoryPermissionsRecursive(stagingDir)
      const recheck = await validateFolderLocally(stagingDir, 'managed', {
        enforcePermissions: true,
        strictManifestSchema: false
      })
      if (!recheck.ok) {
        await rm(stagingDir, { recursive: true, force: true }).catch(() => {})
        return {
          exitCode: 1,
          error: createHarborError('INVALID_ARGUMENT', recheck.diagnostic.message)
        }
      }
      const backupDir = path.join(agentsDir, `.backup-${validated.manifest.kind}-${randomUUID()}`)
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
        if (movedOld) await rename(backupDir, destDir).catch(() => {})
        throw cause
      }
      if (movedOld) {
        await rm(backupDir, { recursive: true, force: true }).catch(() => {})
      }
    } catch (cause) {
      await rm(stagingDir, { recursive: true, force: true }).catch(() => {})
      return {
        exitCode: 1,
        error: createHarborError(
          'INVALID_ARGUMENT',
          `复制插件目录失败：${cause instanceof Error ? cause.message : String(cause)}`
        )
      }
    }

    let hotReloaded = false
    let rejectedDiag: AgentPluginDiagnostic | undefined
    const clientRes = await connectRpcClient({ harborHome, autoStart: false })
    if (clientRes.ok) {
      try {
        const reloadRes = await clientRes.value.call<AgentPluginsResult>(
          RPC_METHOD.AGENT_PLUGINS,
          { action: 'reload' }
        )
        if (reloadRes.ok) {
          rejectedDiag = reloadRes.value.rejected.find(
            (r) =>
              r.id === validated.manifest.kind ||
              path.resolve(r.pluginDir) === path.resolve(destDir)
          )
          hotReloaded =
            !rejectedDiag && reloadRes.value.catalog.some((c) => c.kind === validated.manifest.kind)
        }
      } finally {
        await clientRes.value.close()
      }
    }

    if (rejectedDiag) {
      return {
        exitCode: 1,
        data: {
          id: validated.manifest.kind,
          mode: 'managed',
          pluginDir: destDir,
          hotReloaded: false,
          rejected: rejectedDiag
        },
        error: createHarborError('INVALID_ARGUMENT', rejectedDiag.message)
      }
    }

    return {
      exitCode: 0,
      data: {
        id: validated.manifest.kind,
        version: validated.manifest.version,
        mode: 'managed',
        pluginDir: destDir,
        hotReloaded
      },
      text: `Installed Agent Adapter "${validated.manifest.kind}" to ${destDir}${hotReloaded ? ' (hot-loaded into running daemon)' : ''}`
    }
  }

  if (sub === 'uninstall') {
    const targetId = input.positionals[0] ?? stringFlag(input.flags, 'id', 'plugin')
    if (!targetId) {
      return {
        exitCode: 2,
        error: createHarborError(
          'INVALID_ARGUMENT',
          'Missing adapter ID. Usage: harbor agent uninstall <id> [--purge]'
        )
      }
    }
    const purgeData = Boolean(input.flags.purge)
    const harborHome = resolveHarborHomePath(input.harborHome)
    const isBuiltin = isBuiltinAgentKind(targetId)

    const clientRes = await connectRpcClient({ harborHome, autoStart: false })
    if (clientRes.ok) {
      try {
        const rpcRes = await clientRes.value.call<AgentPluginsResult>(RPC_METHOD.AGENT_PLUGINS, {
          action: 'uninstall',
          pluginId: targetId,
          ...(purgeData ? { purgeData: true } : {})
        })
        if (!rpcRes.ok) return { exitCode: 1, error: rpcRes.error }
        return {
          exitCode: 0,
          data: {
            id: targetId,
            removed: true,
            restoredBuiltin: isBuiltin,
            purgedData: purgeData,
            hotReloaded: true
          },
          text: isBuiltin
            ? `Restored built-in Agent Adapter "${targetId}" to baseline (hot-reloaded in running daemon)${purgeData ? ' [dataDir purged]' : ''}`
            : `Uninstalled Agent Adapter "${targetId}" (hot-unloaded from running daemon)${purgeData ? ' [dataDir purged]' : ''}`
        }
      } finally {
        await clientRes.value.close()
      }
    }

    // Offline uninstall / built-in restore fallback
    const agentsDir = path.join(harborHome, 'config', 'agents')
    const linksFilePath = path.join(harborHome, 'config', 'agent-links.json')
    const dataRootDir = path.join(harborHome, 'data', 'plugins')
    const currentLinks = await readLinksFile(linksFilePath)
    const remainingLinks: string[] = []
    let unlinked = false
    let resolvedId: string | undefined = isValidAdapterId(targetId) ? targetId : undefined

    for (const linkedDir of currentLinks) {
      if (path.isAbsolute(targetId) && path.resolve(targetId) === linkedDir) {
        unlinked = true
        try {
          const raw = JSON.parse(
            await readFile(path.join(linkedDir, 'adapter.json'), 'utf8')
          ) as unknown
          if (isRecord(raw) && typeof raw.id === 'string' && isValidAdapterId(raw.id)) {
            resolvedId = raw.id
          }
        } catch {
          // Ignore
        }
        continue
      }
      let linkedId: string | undefined
      try {
        const raw = JSON.parse(await readFile(path.join(linkedDir, 'adapter.json'), 'utf8')) as unknown
        if (isRecord(raw) && typeof raw.id === 'string') linkedId = raw.id.trim()
      } catch {
        // Ignore broken manifest when matching by id
      }
      if (linkedId === targetId) {
        unlinked = true
        resolvedId = linkedId
        continue
      }
      remainingLinks.push(linkedDir)
    }

    const purgeIfRequested = async (id: string | undefined): Promise<void> => {
      if (!purgeData || !id || !isValidAdapterId(id)) return
      const targetDataDir = path.resolve(dataRootDir, id)
      const prefix = dataRootDir.endsWith(path.sep) ? dataRootDir : dataRootDir + path.sep
      if (targetDataDir.startsWith(prefix) && targetDataDir !== dataRootDir) {
        await rm(targetDataDir, { recursive: true, force: true }).catch(() => {})
      }
    }

    if (unlinked) {
      await writeLinksFileAtomic(linksFilePath, remainingLinks)
      await purgeIfRequested(resolvedId)
      return {
        exitCode: 0,
        data: {
          id: resolvedId ?? targetId,
          removed: true,
          restoredBuiltin: isBuiltin,
          purgedData: purgeData,
          mode: 'linked',
          hotReloaded: false
        },
        text: `Unlinked Agent Adapter "${targetId}"${purgeData ? ' [dataDir purged]' : ''}`
      }
    }

    if (isValidAdapterId(targetId)) {
      const managedTarget = path.join(agentsDir, targetId)
      const exists = await stat(managedTarget)
        .then(() => true)
        .catch(() => false)
      if (exists) {
        await rm(managedTarget, { recursive: true, force: true })
        await purgeIfRequested(targetId)
        return {
          exitCode: 0,
          data: {
            id: targetId,
            removed: true,
            restoredBuiltin: isBuiltin,
            purgedData: purgeData,
            mode: 'managed',
            hotReloaded: false
          },
          text: isBuiltin
            ? `Removed hot-update override for built-in "${targetId}" (will use built-in baseline)${purgeData ? ' [dataDir purged]' : ''}`
            : `Removed managed Agent Adapter "${targetId}" from ${managedTarget}${purgeData ? ' [dataDir purged]' : ''}`
        }
      }
    }

    if (isBuiltin) {
      return {
        exitCode: 1,
        error: createHarborError(
          'INVALID_ARGUMENT',
          `内置核心适配器 "${targetId}" 当前未安装热更覆盖版本，不可卸载内置基线`
        )
      }
    }

    return {
      exitCode: 1,
      error: createHarborError('NOT_FOUND', `未找到自定义 Agent 适配器 "${targetId}"`)
    }
  }

  if (sub === 'update') {
    const targetId = input.positionals[0] ?? stringFlag(input.flags, 'id', 'plugin')
    const checkOnly = Boolean(input.flags.check)
    const registryUrl = stringFlag(input.flags, 'registry')
    const harborHome = resolveHarborHomePath(input.harborHome)

    if (targetId && !isValidAdapterId(targetId)) {
      return {
        exitCode: 2,
        error: createHarborError('INVALID_ARGUMENT', `无效的插件 ID "${targetId}"`)
      }
    }

    const clientRes = await connectRpcClient({ harborHome, autoStart: false })
    if (clientRes.ok) {
      try {
        const checkRes = await clientRes.value.call<AgentPluginsResult>(
          RPC_METHOD.AGENT_PLUGINS,
          {
            action: 'checkUpdates',
            ...(registryUrl ? { registryUrl } : {})
          },
          30_000
        )
        if (!checkRes.ok) return { exitCode: 1, error: checkRes.error }
        const allUpdates = checkRes.value.updates ?? []
        const filtered = targetId ? allUpdates.filter((u) => u.id === targetId) : allUpdates
        if (targetId && filtered.length === 0) {
          return {
            exitCode: 1,
            error: createHarborError('NOT_FOUND', `线上索引中未找到适配器 "${targetId}"`)
          }
        }

        if (checkOnly) {
          return {
            exitCode: 0,
            data: { updates: filtered },
            text: formatUpdatesReport(filtered)
          }
        }

        if (targetId) {
          const item = filtered[0]!
          if (
            item.status === 'incompatible_host_too_old' ||
            item.status === 'incompatible_plugin_too_old'
          ) {
            return {
              exitCode: 1,
              error: createHarborError(
                'INVALID_ARGUMENT',
                item.message ?? `线上版本 v${item.remoteVersion} 与当前宿主不兼容`
              )
            }
          }
          if (item.status === 'up_to_date') {
            return {
              exitCode: 0,
              data: { updated: [], updates: filtered },
              text: `"${targetId}" 已是最新版本 (v${item.remoteVersion})`
            }
          }
          const installRes = await clientRes.value.call<AgentPluginsResult>(
            RPC_METHOD.AGENT_PLUGINS,
            {
              action: 'installOnline',
              pluginId: targetId,
              ...(registryUrl ? { registryUrl } : {})
            },
            30_000
          )
          if (!installRes.ok) return { exitCode: 1, error: installRes.error }
          return {
            exitCode: 0,
            data: {
              updated: [{ id: targetId, version: item.remoteVersion }],
              hotReloaded: true,
              snapshot: installRes.value
            },
            text: `Hot-updated "${targetId}" -> v${item.remoteVersion} (zero-restart active in daemon)`
          }
        }

        const candidates = allUpdates.filter((u) => u.status === 'update_available')
        if (candidates.length === 0) {
          return {
            exitCode: 0,
            data: { updated: [], updates: allUpdates },
            text: '所有已安装适配器均已是最新兼容版本。'
          }
        }
        const updatedList: Array<{ readonly id: string; readonly version: string }> = []
        let latestSnap = checkRes.value
        for (const cand of candidates) {
          const installRes = await clientRes.value.call<AgentPluginsResult>(
            RPC_METHOD.AGENT_PLUGINS,
            {
              action: 'installOnline',
              pluginId: cand.id,
              ...(registryUrl ? { registryUrl } : {})
            },
            30_000
          )
          if (!installRes.ok) return { exitCode: 1, error: installRes.error }
          updatedList.push({ id: cand.id, version: cand.remoteVersion })
          latestSnap = installRes.value
        }
        return {
          exitCode: 0,
          data: { updated: updatedList, hotReloaded: true, snapshot: latestSnap },
          text: `Hot-updated ${updatedList.length} adapter(s): ${updatedList.map((u) => `${u.id}@${u.version}`).join(', ')}`
        }
      } finally {
        await clientRes.value.close()
      }
    }

    // Offline update mode
    const agentsDir = path.join(harborHome, 'config', 'agents')
    const linksFilePath = path.join(harborHome, 'config', 'agent-links.json')
    const indexRes = await fetchAndVerifyOnlineIndexLocal(registryUrl, input.fetchImpl)
    if (!indexRes.ok) return { exitCode: 1, error: indexRes.error }

    const localVersions = await readOfflineLocalVersions(agentsDir, linksFilePath)
    const allUpdates = evaluateOnlineAgentUpdates(indexRes.index, localVersions)
    const filtered = targetId ? allUpdates.filter((u) => u.id === targetId) : allUpdates
    if (targetId && filtered.length === 0) {
      return {
        exitCode: 1,
        error: createHarborError('NOT_FOUND', `线上索引中未找到适配器 "${targetId}"`)
      }
    }

    if (checkOnly) {
      return {
        exitCode: 0,
        data: { updates: filtered },
        text: formatUpdatesReport(filtered)
      }
    }

    const toInstall = targetId
      ? filtered.filter(
          (u) => u.status === 'update_available' || u.status === 'available_install'
        )
      : allUpdates.filter((u) => u.status === 'update_available')

    if (targetId) {
      const single = filtered[0]!
      if (
        single.status === 'incompatible_host_too_old' ||
        single.status === 'incompatible_plugin_too_old'
      ) {
        return {
          exitCode: 1,
          error: createHarborError('INVALID_ARGUMENT', single.message ?? '版本不兼容')
        }
      }
      if (single.status === 'up_to_date') {
        return {
          exitCode: 0,
          data: { updated: [], updates: filtered },
          text: `"${targetId}" 已是最新版本 (v${single.remoteVersion})`
        }
      }
    } else if (toInstall.length === 0) {
      return {
        exitCode: 0,
        data: { updated: [], updates: allUpdates },
        text: '所有已安装适配器均已是最新兼容版本。'
      }
    }

    const updatedOffline: Array<{ readonly id: string; readonly version: string }> = []
    for (const item of toInstall) {
      const verified = await downloadAndVerifyOnlinePackageLocal(item, {
        allowLoopback: indexRes.allowLoopback,
        fetchImpl: input.fetchImpl
      })
      if (!verified.ok) return { exitCode: 1, error: verified.error }
      const staged = await stagePackageIntoAgentsDir(agentsDir, verified.pkg)
      if (!staged.ok) return { exitCode: 1, error: staged.error }
      updatedOffline.push({ id: item.id, version: item.remoteVersion })
    }

    return {
      exitCode: 0,
      data: { updated: updatedOffline, hotReloaded: false },
      text: `Updated ${updatedOffline.length} adapter(s) offline: ${updatedOffline.map((u) => `${u.id}@${u.version}`).join(', ')}`
    }
  }

  // sub === 'plugins'
  const clientRes = await connectRpcClient({ harborHome: input.harborHome })
  if (!clientRes.ok) return { exitCode: 1, error: clientRes.error }
  try {
    const action = input.flags.reload ? 'reload' : 'list'
    const res = await clientRes.value.call<AgentPluginsResult>(RPC_METHOD.AGENT_PLUGINS, {
      action
    })
    if (!res.ok) return { exitCode: 1, error: res.error }
    return {
      exitCode: 0,
      data: res.value,
      text: formatPluginsReport(res.value)
    }
  } finally {
    await clientRes.value.close()
  }
}
