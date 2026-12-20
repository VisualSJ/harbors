import { expect, it } from 'vitest'
import { resolveEffectiveSessionConfig } from '../../../../server/rpc-dispatcher/internal/rpc-helpers.js'

type Deps = Parameters<typeof resolveEffectiveSessionConfig>[1]
type Session = NonNullable<Parameters<typeof resolveEffectiveSessionConfig>[0]>

it('uses live parent selections before persisted launch settings when dispatching a Worker', () => {
  const session = { sessionId: 'parent', agentKind: 'claude', launch: {
    model: 'old', effort: 'low', safetyMode: 'bypass'
  } } as Session
  const deps = { agentSupervisor: {
    hasLiveSession: () => true,
    readAgentHistory: () => ({ configOptions: [
      { id: 'model', currentValue: 'new' },
      { id: 'thought_level', currentValue: 'high' },
      { id: 'mode', currentValue: 'default' }
    ] })
  } } as unknown as Deps
  expect(resolveEffectiveSessionConfig(session, deps)).toMatchObject({
    model: 'new', effort: 'high', safetyMode: 'default', hasExplicitSafety: true
  })
})

it('uses persisted selections when the parent is no longer live', () => {
  const session = { sessionId: 'parent', agentKind: 'claude', launch: {
    model: 'saved', effort: 'low', safetyMode: 'plan'
  } } as Session
  const deps = { agentSupervisor: { hasLiveSession: () => false,
    readAgentHistory: () => ({ configOptions: [{ id: 'mode', currentValue: 'bypass' }] })
  } } as unknown as Deps
  expect(resolveEffectiveSessionConfig(session, deps)).toMatchObject({
    model: 'saved', effort: 'low', safetyMode: 'plan'
  })
})
