import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentEvent, IStructuredAgentSession } from '@harbor/contracts'
import { createAcpAdapter } from '../../../../agent-adapters/acp-adapter/index.js'
import {
  ANTIGRAVITY_EFFORT_LEVELS,
  buildEnhancedEnv,
  clearAntigravitySessionDiscoveryCache,
  createAgyModelReader,
  createAntigravityAdapter,
  resolveAntigravityBinary,
  resolveBinary
} from '../../../../agent-adapters/antigravity-adapter/index.js'
import { clearCliVersionCache } from '../../../../agent-adapters/event-normalizer/index.js'

const tempDirs: string[] = []
const activeSessions: IStructuredAgentSession[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  clearCliVersionCache()
  clearAntigravitySessionDiscoveryCache()
  while (activeSessions.length > 0) {
    const s = activeSessions.pop()
    if (s) {
      await s.stop().catch(() => {})
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) {
      await rm(dir, { recursive: true, force: true }).catch(() => {})
    }
  }
})

const MOCK_AGY_SCRIPT = String.raw`
const fs = require('node:fs');
const rl = require('node:readline').createInterface({ input: process.stdin });

const versionBanner = process.env.MOCK_AGY_VERSION || 'agy 1.6.4';
if (process.argv[2] === '--version') {
  process.stdout.write(versionBanner + '\n');
  process.exit(0);
}

if (process.env.MOCK_ENV_LOG) {
  fs.writeFileSync(
    process.env.MOCK_ENV_LOG,
    JSON.stringify({ AGY_CLI_DISABLE_AUTO_UPDATE: process.env.AGY_CLI_DISABLE_AUTO_UPDATE }),
    'utf8'
  );
}

if (process.argv[2] === 'models') {
  process.stdout.write([
    'gemini-2.5-pro-none\tGemini 2.5 Pro (none)',
    'gemini-2.5-pro-low\tGemini 2.5 Pro (low)',
    'gemini-2.5-pro-medium\tGemini 2.5 Pro (medium)',
    'gemini-2.5-pro-high\tGemini 2.5 Pro (high)',
    'gemini-2.5-pro-xhigh\tGemini 2.5 Pro (xhigh)',
    'gemini-2.5-pro-max\tGemini 2.5 Pro (max)'
  ].join('\n') + '\n');
  process.exit(0);
}

if (process.env.MOCK_SPAWN_COUNT_FILE) {
  const f = process.env.MOCK_SPAWN_COUNT_FILE;
  const prev = fs.existsSync(f) ? Number(fs.readFileSync(f, 'utf8')) : 0;
  fs.writeFileSync(f, String(prev + 1), 'utf8');
}

const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');
const isLegacy = versionBanner.includes('1.5.');
let currentEffort = 'medium';
let activePromptId = null;

const buildConfigOptions = () => [
  {
    id: 'thought_level',
    name: 'Thinking Level',
    category: 'thought_level',
    type: 'select',
    currentValue: currentEffort,
    options: isLegacy
      ? [
          { value: 'low', name: 'Low' },
          { value: 'medium', name: 'Medium' },
          { value: 'high', name: 'High' }
        ]
      : [
          { value: 'none', name: 'None' },
          { value: 'low', name: 'Low' },
          { value: 'medium', name: 'Medium' },
          { value: 'high', name: 'High' },
          { value: 'xhigh', name: 'XHigh' },
          { value: 'max', name: 'Max' }
        ]
  }
];

rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);

  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: { protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: true, embeddedContext: true } } }
    });
    return;
  }
  if (msg.method === 'session/list') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessions: [
          {
            sessionId: 'acp-listed-1',
            cwd: msg.params.cwd,
            title: 'ACP Listed Session',
            updatedAt: '2026-12-26T04:00:00.000Z'
          }
        ]
      }
    });
    return;
  }
  if (msg.method === 'session/new') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: 'agy-sess-1',
        configOptions: buildConfigOptions()
      }
    });
    return;
  }
  if (msg.method === 'session/set_config_option') {
    if (msg.params.configId === 'thought_level') {
      currentEffort = msg.params.value;
    }
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: { configOptions: buildConfigOptions() }
    });
    return;
  }
  if (msg.method === 'session/prompt') {
    const promptText = msg.params.prompt?.[0]?.text || '';
    if (promptText === 'elicit-choice') {
      activePromptId = msg.id;
      send({
        jsonrpc: '2.0',
        id: 901,
        method: 'elicitation/create',
        params: {
          sessionId: 'agy-sess-1',
          message: 'Select test runner configuration',
          requestedSchema: {
            type: 'object',
            properties: {
              runner: {
                type: 'string',
                description: 'Which test runner should we invoke?',
                oneOf: [
                  { const: 'vitest', title: 'Vitest', description: 'Fast unit test runner' },
                  { const: 'playwright', title: 'Playwright', description: 'Browser E2E runner' }
                ]
              }
            }
          }
        }
      });
      return;
    }
    if (promptText === 'chat-waiting-input') {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'agy-sess-1',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Please provide your branch name:' } }
        }
      });
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'waiting_input' } });
      return;
    }

    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'agy-sess-1',
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Effort=' + currentEffort + ' Reply=' + promptText } }
      }
    });
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
    return;
  }

  if (msg.id === 901 && msg.result) {
    const picked = msg.result.content?.runner || 'none';
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'agy-sess-1',
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Runner=' + picked } }
      }
    });
    send({ jsonrpc: '2.0', id: activePromptId, result: { stopReason: 'end_turn' } });
    activePromptId = null;
  }
});
`

async function createMockAgyBinary(dir: string, name = 'mock-agy'): Promise<string> {
  const binPath = path.join(dir, name)
  await writeFile(binPath, `#!${process.execPath}\n${MOCK_AGY_SCRIPT}`, { mode: 0o700 })
  await chmod(binPath, 0o700)
  return binPath
}

describe('Module 4: antigravity-adapter generational drivers (acp-modern + acp-legacy) & ACP waiting_input', () => {
  it('resolves commandOverride in resolveBinary & createAgyModelReader, supports full 1.6.4 effort levels, and injects AGY_CLI_DISABLE_AUTO_UPDATE=true by default', async () => {
    const dir = await makeTempDir('hb-agy-bin-env-')
    const customBin = await createMockAgyBinary(dir, 'custom-agy-cli')

    expect(resolveBinary).toBe(resolveAntigravityBinary)
    expect(await resolveBinary({ commandOverride: customBin, env: { PATH: '' } })).toBe(customBin)
    expect(ANTIGRAVITY_EFFORT_LEVELS).toEqual(['none', 'low', 'medium', 'high', 'xhigh', 'max'])

    // createAgyModelReader respects commandOverride even when PATH is empty (no hardcoded 'agy' failure)
    const modelReader = createAgyModelReader({
      commandOverride: customBin,
      env: { PATH: '' }
    })
    const models = await modelReader(true)
    expect(models).toEqual([
      {
        name: 'gemini-2.5-pro',
        levels: ['none', 'low', 'medium', 'high', 'xhigh', 'max']
      }
    ])

    // buildEnhancedEnv injects AGY_CLI_DISABLE_AUTO_UPDATE=true by default, without clobbering explicit user override
    const origAutoUpdate = process.env.AGY_CLI_DISABLE_AUTO_UPDATE
    delete process.env.AGY_CLI_DISABLE_AUTO_UPDATE
    try {
      expect(buildEnhancedEnv({}).AGY_CLI_DISABLE_AUTO_UPDATE).toBe('true')
      expect(
        buildEnhancedEnv({ AGY_CLI_DISABLE_AUTO_UPDATE: 'false' }).AGY_CLI_DISABLE_AUTO_UPDATE
      ).toBe('false')
    } finally {
      if (origAutoUpdate !== undefined) {
        process.env.AGY_CLI_DISABLE_AUTO_UPDATE = origAutoUpdate
      }
    }

    // Verify spawned child process actually receives AGY_CLI_DISABLE_AUTO_UPDATE=true
    const wsDir = path.join(dir, 'ws')
    await mkdir(wsDir, { recursive: true })
    const envLog = path.join(dir, 'child-env.json')
    const adapter = createAntigravityAdapter()
    const spawned = await adapter.spawnStructured({
      sessionId: 'sess-agy-env',
      workspaceId: 'ws-env',
      cwd: wsDir,
      commandOverride: customBin,
      env: { MOCK_ENV_LOG: envLog }
    })
    expect(spawned.ok).toBe(true)
    if (!spawned.ok) return
    activeSessions.push(spawned.value)

    const loggedEnv = JSON.parse(await readFile(envLog, 'utf8')) as {
      AGY_CLI_DISABLE_AUTO_UPDATE?: string
    }
    expect(loggedEnv.AGY_CLI_DISABLE_AUTO_UPDATE).toBe('true')
  })

  it('discovers external sessions instantaneously from local SQLite conversation_summaries.db without spawning agy acp, and caches ACP fallback calls', async () => {
    const dir = await makeTempDir('hb-agy-sqlite-')
    const wsDir = path.join(dir, 'target-workspace')
    const otherWsDir = path.join(dir, 'other-workspace')
    const appDataDir = path.join(dir, 'agy-appdata')
    await mkdir(wsDir, { recursive: true })
    await mkdir(otherWsDir, { recursive: true })
    await mkdir(appDataDir, { recursive: true })

    const sqlite = await import('node:sqlite')
    const dbPath = path.join(appDataDir, 'conversation_summaries.db')
    const db = new sqlite.DatabaseSync(dbPath)
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT,
        preview TEXT,
        last_modified_time TEXT,
        killed INTEGER DEFAULT 0,
        non_top_level INTEGER DEFAULT 0,
        workspace_uris TEXT
      );
    `)
    const insert = db.prepare(`
      INSERT INTO conversation_summaries (
        conversation_id, title, preview, last_modified_time, killed, non_top_level, workspace_uris
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `)
    insert.run(
      'conv-top-newer',
      'Upgrade Agent Plugins',
      'Preview newer',
      '2026-12-26T05:00:00.000Z',
      0,
      0,
      JSON.stringify([pathToFileURL(wsDir).href])
    )
    insert.run(
      'conv-top-older',
      '',
      'Fallback preview title',
      '2026-12-25T05:00:00.000Z',
      0,
      0,
      JSON.stringify([wsDir])
    )
    insert.run(
      'conv-subagent',
      'Subagent Child',
      '',
      '2026-12-26T06:00:00.000Z',
      0,
      1,
      JSON.stringify([pathToFileURL(wsDir).href])
    )
    insert.run(
      'conv-killed',
      'Killed Conversation',
      '',
      '2026-12-26T06:00:00.000Z',
      1,
      0,
      JSON.stringify([pathToFileURL(wsDir).href])
    )
    insert.run(
      'conv-other-ws',
      'Other Repo Session',
      '',
      '2026-12-26T06:00:00.000Z',
      0,
      0,
      JSON.stringify([pathToFileURL(otherWsDir).href])
    )
    db.close()

    const binDir = path.join(dir, 'bin')
    await mkdir(binDir, { recursive: true })
    const spawnCountFile = path.join(dir, 'agy-spawn-count.txt')
    await createMockAgyBinary(binDir, 'agy')

    const adapter = createAntigravityAdapter({ driverProfile: 'acp-modern' })
    const fastList = await adapter.listExternalSessions!({
      cwd: wsDir,
      env: {
        PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ''}`,
        AGY_APP_DATA_DIR: appDataDir,
        MOCK_SPAWN_COUNT_FILE: spawnCountFile
      }
    })
    expect(fastList.ok).toBe(true)
    if (!fastList.ok) return
    expect(fastList.value.map((s) => ({ id: s.externalSessionId, title: s.title }))).toEqual([
      { id: 'conv-top-newer', title: 'Upgrade Agent Plugins' },
      { id: 'conv-top-older', title: 'Fallback preview title' }
    ])
    // Zero `agy acp` subprocesses were spawned when reading conversation_summaries.db!
    await expect(readFile(spawnCountFile, 'utf8')).rejects.toThrow()

    // ACP fallback (`acp-legacy` or custom commandOverride) deduplicates concurrent calls & caches TTL
    clearAntigravitySessionDiscoveryCache()
    const customBin = path.join(binDir, 'agy')
    const legacyAdapter = createAntigravityAdapter({ driverProfile: 'acp-legacy' })
    const [r1, r2] = await Promise.all([
      legacyAdapter.listExternalSessions!({
        cwd: wsDir,
        env: {
          PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ''}`,
          MOCK_SPAWN_COUNT_FILE: spawnCountFile
        }
      }),
      legacyAdapter.listExternalSessions!({
        cwd: wsDir,
        env: {
          PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ''}`,
          MOCK_SPAWN_COUNT_FILE: spawnCountFile
        }
      })
    ])
    expect(r1.ok && r2.ok).toBe(true)
    if (r1.ok) {
      expect(r1.value[0]?.externalSessionId).toBe('acp-listed-1')
    }
    expect(await readFile(spawnCountFile, 'utf8')).toBe('1')
    // Subsequent call within TTL hits cache without spawning a second `agy acp`
    const r3 = await legacyAdapter.listExternalSessions!({
      cwd: wsDir,
      env: {
        PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ''}`,
        MOCK_SPAWN_COUNT_FILE: spawnCountFile
      }
    })
    expect(r3.ok).toBe(true)
    expect(await readFile(spawnCountFile, 'utf8')).toBe('1')
    void customBin
  })

  it('routes agy >=1.6.0 to acp-modern (full xhigh effort) and <1.6.0 to acp-legacy (graceful xhigh -> high fallback)', async () => {
    const dir = await makeTempDir('hb-agy-gen-')
    const wsDir = path.join(dir, 'ws')
    await mkdir(wsDir, { recursive: true })
    const mockAgy = await createMockAgyBinary(dir)
    const adapter = createAntigravityAdapter()

    // 1. Modern agy 1.6.4 selects `xhigh` directly
    const modernRes = await adapter.spawnStructured({
      sessionId: 'sess-agy-modern',
      workspaceId: 'ws-1',
      cwd: wsDir,
      commandOverride: mockAgy,
      effort: 'xhigh',
      env: { MOCK_AGY_VERSION: 'agy 1.6.4' }
    })
    expect(modernRes.ok).toBe(true)
    if (!modernRes.ok) return
    activeSessions.push(modernRes.value)
    const modernEvents: AgentEvent[] = []
    modernRes.value.onEvent((ev) => modernEvents.push(ev))
    expect((await modernRes.value.sendTurn('check')).ok).toBe(true)
    await vi.waitFor(() => {
      expect(modernEvents.some((e) => e.type === 'turn.finished')).toBe(true)
    })
    expect(
      modernEvents
        .filter((e): e is Extract<AgentEvent, { type: 'message.delta' }> => e.type === 'message.delta')
        .map((e) => e.delta)
        .join('')
    ).toContain('Effort=xhigh')

    // 2. Legacy agy 1.5.2 (<1.6.0) routes to acp-legacy and downgrades `xhigh` -> `high` without failing startup
    clearCliVersionCache()
    const legacyRes = await adapter.spawnStructured({
      sessionId: 'sess-agy-legacy',
      workspaceId: 'ws-1',
      cwd: wsDir,
      commandOverride: mockAgy,
      effort: 'xhigh',
      env: { MOCK_AGY_VERSION: 'agy 1.5.2' }
    })
    expect(legacyRes.ok).toBe(true)
    if (!legacyRes.ok) return
    activeSessions.push(legacyRes.value)
    const legacyEvents: AgentEvent[] = []
    legacyRes.value.onEvent((ev) => legacyEvents.push(ev))
    expect((await legacyRes.value.sendTurn('check')).ok).toBe(true)
    await vi.waitFor(() => {
      expect(legacyEvents.some((e) => e.type === 'turn.finished')).toBe(true)
    })
    expect(
      legacyEvents
        .filter((e): e is Extract<AgentEvent, { type: 'message.delta' }> => e.type === 'message.delta')
        .map((e) => e.delta)
        .join('')
    ).toContain('Effort=high')
  })

  it('handles ACP elicitation/create and stopReason="waiting_input" across antigravity and generic acp adapters', async () => {
    const dir = await makeTempDir('hb-acp-elicit-')
    const wsDir = path.join(dir, 'ws')
    await mkdir(wsDir, { recursive: true })
    const mockAgy = await createMockAgyBinary(dir)

    // 1. Antigravity elicitation/create -> waiting_input -> user reply "1" -> { action: 'accept', content: { runner: 'vitest' } }
    const agyAdapter = createAntigravityAdapter()
    const agySpawned = await agyAdapter.spawnStructured({
      sessionId: 'sess-agy-elicit',
      workspaceId: 'ws-1',
      cwd: wsDir,
      commandOverride: mockAgy
    })
    expect(agySpawned.ok).toBe(true)
    if (!agySpawned.ok) return
    activeSessions.push(agySpawned.value)

    const agyEvents: AgentEvent[] = []
    agySpawned.value.onEvent((ev) => agyEvents.push(ev))

    expect((await agySpawned.value.sendTurn('elicit-choice')).ok).toBe(true)
    await vi.waitFor(() => {
      expect(
        agyEvents.some((e) => e.type === 'session.status' && e.status === 'waiting_input')
      ).toBe(true)
    })
    expect(agyEvents.some(e => e.type === 'message.delta' && e.card?.delivery === 'sync')).toBe(true)
    expect(agyEvents.some((e) => e.type === 'turn.finished')).toBe(false)
    const renderedQ = agyEvents
      .filter((e): e is Extract<AgentEvent, { type: 'message.delta' }> => e.type === 'message.delta')
      .map((e) => e.delta)
      .join('')
    expect(renderedQ).toContain('Which test runner should we invoke?')
    expect(renderedQ).toContain('1. **Vitest**')

    expect((await agySpawned.value.sendTurn('1')).ok).toBe(true)
    await vi.waitFor(() => {
      expect(agyEvents.filter((e) => e.type === 'turn.finished')).toHaveLength(2)
    })
    expect(
      agyEvents
        .filter((e): e is Extract<AgentEvent, { type: 'message.delta' }> => e.type === 'message.delta')
        .map((e) => e.delta)
        .join('')
    ).toContain('Runner=vitest')

    // 2. Generic ACP adapter stopReason: 'waiting_input' keeps status in waiting_input until user's next turn reply
    const acpAdapter = createAcpAdapter()
    const acpSpawned = await acpAdapter.spawnStructured({
      sessionId: 'sess-generic-acp-wait',
      workspaceId: 'ws-1',
      cwd: wsDir,
      commandOverride: mockAgy,
      argsOverride: ['acp']
    })
    expect(acpSpawned.ok).toBe(true)
    if (!acpSpawned.ok) return
    activeSessions.push(acpSpawned.value)

    const acpEvents: AgentEvent[] = []
    acpSpawned.value.onEvent((ev) => acpEvents.push(ev))

    expect((await acpSpawned.value.sendTurn('chat-waiting-input')).ok).toBe(true)
    await vi.waitFor(() => {
      expect(
        acpEvents.some((e) => e.type === 'session.status' && e.status === 'waiting_input')
      ).toBe(true)
    })
    expect(acpEvents.some(e => e.type === 'message.delta' && e.card)).toBe(false)
    expect(acpEvents.some((e) => e.type === 'turn.finished')).toBe(false)

    expect((await acpSpawned.value.sendTurn('feat/new-branch')).ok).toBe(true)
    await vi.waitFor(() => {
      expect(acpEvents.filter((e) => e.type === 'turn.finished')).toHaveLength(2)
    })

    // A native request, unlike a plain waiting_input stop, provides real options.
    expect((await acpSpawned.value.sendTurn('elicit-choice')).ok).toBe(true)
    await vi.waitFor(() => {
      expect(acpEvents.some(e => e.type === 'message.delta' && e.card?.delivery === 'sync')).toBe(true)
    })
    const answer = { delivery: 'sync' as const, requestId: '901', turnId: 'turn-3', answers: [['Vitest']] }
    expect((await acpSpawned.value.sendTurn('Vitest', {
      questionReply: { ...answer, requestId: 'stale' }
    })).ok).toBe(false)
    expect((await acpSpawned.value.sendTurn('Vitest', { questionReply: answer })).ok).toBe(true)
    await vi.waitFor(() => {
      expect(acpEvents.some(e => e.type === 'message.delta' && e.delta.includes('Runner=vitest'))).toBe(true)
    })
  })
})
