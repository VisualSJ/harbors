import type { AgentsIndexV1 } from '@harbor/contracts'

type Entry = AgentsIndexV1['plugins'][number]
export function selectPublished(index: unknown, tag: string, repo: string): Entry[]
export function mergePublished(current: unknown, updates: readonly Entry[]): AgentsIndexV1 | null
