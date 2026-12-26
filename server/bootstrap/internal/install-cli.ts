import { execFile } from 'node:child_process'
import { homedir } from 'node:os'
import { promisify } from 'node:util'
import {
  cliInstallArgs, createHarborError, err, ok,
  type AgentPluginsParams, type AgentPluginsResult, type Result
} from '@harbor/contracts'

const execute = promisify(execFile)
let installing = false

export async function installAgentCli(
  params: AgentPluginsParams,
  trusted: boolean,
  detect: () => Promise<AgentPluginsResult>,
  run: (args: string[]) => Promise<unknown> = args => execute('npm', args, {
    cwd: homedir(), timeout: 110_000, maxBuffer: 1024 * 1024, shell: false
  })
): Promise<Result<AgentPluginsResult>> {
  const args = cliInstallArgs(params.pluginId ?? '')
  if (!trusted || !params.confirmCli || params.action !== 'installCli' || !args) {
    return err(createHarborError('UNAUTHORIZED', 'CLI installation requires approval and a supported package'))
  }
  if (installing) return err(createHarborError('UNAVAILABLE', 'Another CLI installation is in progress'))
  installing = true
  try {
    await run(args)
    return ok(await detect())
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException)?.code
    return err(createHarborError('UNAVAILABLE', code === 'ENOENT'
      ? 'npm not found on target host'
      : 'CLI installation or detection failed. Check npm permissions and network on target host.'))
  } finally {
    installing = false
  }
}
