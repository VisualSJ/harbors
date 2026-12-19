import { z } from 'zod'
import type { PermissionTier } from '../../events/index.js'

export const TaskUidSchema = z.string().trim().min(1).max(128)
export type TaskUid = z.infer<typeof TaskUidSchema>

export const TaskRefSchema = z.union([
  TaskUidSchema,
  z.number().int().positive().safe().transform(String)
])

const title = z.string().trim().min(1).max(160)
const body = z.string().max(16000)
const positiveInt = z.number().int().positive().safe()

export const TaskSessionStateSchema = z.enum([
  'running',
  'waiting_approval',
  'waiting_input',
  'idle',
  'exited',
  'error'
])

export const TaskSessionSnapshotSchema = z
  .object({
    hostId: z.string().trim().max(128).optional(),
    hostName: z.string().trim().max(120).optional(),
    scopeName: z.string().trim().max(160).optional(),
    title: z.string().trim().max(240).optional(),
    kind: z.enum(['project', 'bot', 'worker', 'terminal']).optional(),
    lastState: TaskSessionStateSchema.optional()
  })
  .strict()
export type TaskSessionSnapshot = z.infer<typeof TaskSessionSnapshotSchema>

export const TaskFieldsSchema = z
  .object({
    title,
    description: body,
    acceptance: body,
    priority: z.number().int().min(0).max(3),
    tags: z.array(z.string().trim().min(1).max(48)).max(20),
    parent: TaskRefSchema.nullable(),
    depends: z.array(TaskRefSchema).max(50),
    planned: z.string().date().nullable().optional(),
    due: z.number().int().nonnegative().max(8640000000000000).nullable(),
    source: z.string().max(512),
    assigneeBotId: z.string().trim().min(1).max(256).nullable().optional(),
    sessionIds: z.array(z.string().trim().min(1).max(256)).max(32).optional(),
    sessionRefs: z.record(z.string(), TaskSessionSnapshotSchema).optional()
  })
  .strict()
export type TaskFields = z.infer<typeof TaskFieldsSchema>
export type TaskFieldsInput = z.input<typeof TaskFieldsSchema>

export const TaskStatusSchema = z.enum([
  'todo',
  'in_progress',
  'done',
  'cancelled'
])
export type TaskStatus = z.infer<typeof TaskStatusSchema>

export const TaskRecurrenceModeSchema = z.enum(['calendar', 'after_completion'])
export type TaskRecurrenceMode = z.infer<typeof TaskRecurrenceModeSchema>

export const TaskRecurrenceFrequencySchema = z.enum([
  'daily',
  'weekdays',
  'weekly',
  'monthly',
  'custom_minutes'
])
export type TaskRecurrenceFrequency = z.infer<typeof TaskRecurrenceFrequencySchema>

export const TaskRecurrenceMissedPolicySchema = z.enum([
  'catch_up_once',
  'remind_only',
  'skip'
])
export type TaskRecurrenceMissedPolicy = z.infer<typeof TaskRecurrenceMissedPolicySchema>

export const TaskRecurrenceSafetySchema = z.enum([
  'plan',
  'default',
  'accept-edits',
  'auto',
  'bypass'
])

export const TaskRecurrenceSchema = z
  .object({
    mode: TaskRecurrenceModeSchema,
    frequency: TaskRecurrenceFrequencySchema.optional(),
    interval: z.number().int().min(1).max(365).optional(),
    daysOfWeek: z.array(z.number().int().min(1).max(7)).min(1).max(7).optional(),
    dayOfMonth: z.union([z.number().int().min(1).max(31), z.literal('last')]).optional(),
    minutes: positiveInt.max(525600).optional(),
    afterDays: z.number().int().min(1).max(365).optional(),
    timeOfDay: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/).optional(),
    timeZone: z.string().trim().min(1).max(100).optional(),
    missedPolicy: TaskRecurrenceMissedPolicySchema.optional(),
    launchSafetyMode: TaskRecurrenceSafetySchema.optional()
  })
  .strict()
export type TaskRecurrence = z.infer<typeof TaskRecurrenceSchema>

export const TaskCommandSchema = z
  .object({
    action: z.enum([
      'create',
      'edit',
      'start',
      'take',
      'backlog',
      'reopen',
      'complete',
      'cancel',
      'comment',
      'link',
      'unlink',
      'schedule',
      'unschedule',
      'pause',
      'resume',
      'runNow',
      'confirmMissedRun',
      'archive',
      'restore',
      'delete'
    ]),
    id: TaskRefSchema.optional(),
    version: positiveInt.optional(),
    fields: TaskFieldsSchema.partial().optional(),
    sessionId: z.string().trim().min(1).max(256).optional(),
    sessionSnapshot: TaskSessionSnapshotSchema.optional(),
    note: body.optional(),
    at: positiveInt.max(8640000000000000).optional(),
    minutes: positiveInt.max(525600).optional(),
    recurrence: TaskRecurrenceSchema.optional(),
    keepCurrentInstance: z.boolean().optional()
  })
  .strict()
export type TaskCommand = z.input<typeof TaskCommandSchema>
export type ParsedTaskCommand = z.infer<typeof TaskCommandSchema>

export interface TaskSessionMirror {
  readonly state: z.infer<typeof TaskSessionStateSchema>
  readonly preview?: string
}

export interface TaskSchedule {
  at: number
  anchor?: number
  minutes?: number
  recurrence?: TaskRecurrence
  paused?: boolean
}

export function isRecurringSchedule(schedule?: Pick<TaskSchedule, 'minutes' | 'recurrence'>): boolean {
  return Boolean(schedule && (schedule.recurrence || schedule.minutes))
}

export interface TaskRecord extends TaskFields {
  id: string
  legacyLocalId?: number
  originNodeId?: string
  deletedHlc?: string | null
  sourceRuleId?: TaskUid
  missedScheduleAtMs?: number
  launchSafetyMode?: PermissionTier
  version: number
  status: TaskStatus
  archived: boolean
  created: number
  author: string
  sessionIds?: string[]
  sessionId?: string
  sessionRefs?: Record<string, TaskSessionSnapshot>
  launchError?: string
  waitingForHost?: string
  sessionMirror?: TaskSessionMirror
  sessionMirrors?: Record<string, TaskSessionMirror>
  schedule?: TaskSchedule
  history: {
    time: number
    action: string
    note: string
    author: string
    mutationKey?: string
  }[]
}

export const HLC_MAX_DRIFT_MS = 5 * 60 * 1000

export interface ParsedHlc {
  readonly ms: number
  readonly counter: number
  readonly nodeId: string
}

export function formatHlc(ms: number, counter: number, nodeId: string): string {
  const safeMs = Math.max(0, Math.floor(ms))
  const safeCounter = Math.max(0, Math.floor(counter))
  return `${String(safeMs).padStart(15, '0')}:${String(safeCounter).padStart(6, '0')}:${nodeId}`
}

export function parseHlc(hlc: string): ParsedHlc | null {
  const match = /^(\d{15}):(\d{6}):([A-Za-z0-9_-]{1,128})$/.exec(hlc)
  if (!match) return null
  const ms = Number(match[1])
  const counter = Number(match[2])
  if (!Number.isSafeInteger(ms) || !Number.isSafeInteger(counter)) return null
  return { ms, counter, nodeId: match[3]! }
}

export function compareHlc(a: string, b: string): number {
  if (a === b) return 0
  return a < b ? -1 : 1
}

export function nextHlc(prevHlc: string | undefined, nowMs: number, nodeId: string): string {
  const prev = prevHlc ? parseHlc(prevHlc) : null
  if (!prev || nowMs > prev.ms) {
    return formatHlc(nowMs, 0, nodeId)
  }
  return formatHlc(prev.ms, prev.counter + 1, nodeId)
}

export function advanceHlcWithRemote(
  prevHlc: string | undefined,
  remoteHlc: string,
  nowMs: number,
  nodeId: string
): { readonly ok: true; readonly hlc: string } | { readonly ok: false; readonly driftMs: number } {
  const remote = parseHlc(remoteHlc)
  if (!remote) return { ok: false, driftMs: 0 }
  const driftMs = remote.ms - nowMs
  if (driftMs > HLC_MAX_DRIFT_MS) {
    return { ok: false, driftMs }
  }
  const prev = prevHlc ? parseHlc(prevHlc) : null
  const maxMs = Math.max(nowMs, prev?.ms ?? 0, remote.ms)
  if (maxMs === prev?.ms && maxMs === remote.ms) {
    return { ok: true, hlc: formatHlc(maxMs, Math.max(prev.counter, remote.counter) + 1, nodeId) }
  }
  if (maxMs === prev?.ms) {
    return { ok: true, hlc: formatHlc(maxMs, prev.counter + 1, nodeId) }
  }
  if (maxMs === remote.ms) {
    return { ok: true, hlc: formatHlc(maxMs, remote.counter + 1, nodeId) }
  }
  return { ok: true, hlc: formatHlc(maxMs, 0, nodeId) }
}

export function taskIdPrefix(nodeId: string): string {
  return nodeId.replace(/[^a-fA-F0-9]/g, '').toLowerCase().slice(0, 8).padEnd(8, '0')
}

export function taskReservedSessionId(taskUid: string): string {
  const safe = taskUid.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 120)
  return `sess_task_${safe}`
}

export const TaskMutationOpSchema = z.enum([
  'set_scalar',
  'elem_add',
  'elem_remove',
  'task_delete',
  'task_restore',
  'comment_add'
])
export type TaskMutationOp = z.infer<typeof TaskMutationOpSchema>

export const TaskMutationSchema = z
  .object({
    originNodeId: z.string().trim().min(1).max(128),
    originSeq: z.number().int().positive().safe(),
    hlc: z.string().min(20).max(200),
    taskUid: TaskUidSchema,
    opKind: TaskMutationOpSchema,
    fieldOrSet: z.string().max(64),
    payloadJson: z.string().max(64000)
  })
  .strict()
export type TaskMutation = z.infer<typeof TaskMutationSchema>

export const VersionVectorSchema = z.record(z.string().min(1).max(128), z.number().int().nonnegative().safe())
export type VersionVector = z.infer<typeof VersionVectorSchema>

export const TaskSyncDeltaSchema = z
  .object({
    versionVector: VersionVectorSchema,
    mutations: z.array(TaskMutationSchema).max(500),
    hasMore: z.boolean().optional(),
    clockDriftMs: z.number().int().nonnegative().optional()
  })
  .strict()
export type TaskSyncDelta = z.infer<typeof TaskSyncDeltaSchema>

export interface TaskMergeCycleFix {
  readonly taskUid: string
  readonly kind: 'depends' | 'parent'
  readonly targetUid: string
  readonly targetTitle: string
  readonly addedHlc: string
}

export interface TaskMergeBatch {
  readonly batchId: string
  readonly peerNodeId: string
  readonly peerNameSnapshot: string
  readonly appliedAtMs: number
  readonly insertedCount: number
  readonly updatedCount: number
  readonly cycleFixes: readonly TaskMergeCycleFix[]
  readonly rolledBackAtMs?: number | null
}

export interface TaskSyncPeerState {
  readonly peerNodeId: string
  readonly enabled: boolean
  readonly versionVector: VersionVector
  readonly updatedAtMs: number
}

export interface TaskSyncLogResponse {
  readonly nodeId: string
  readonly localName?: string
  readonly batches: readonly TaskMergeBatch[]
  readonly peers: readonly TaskSyncPeerState[]
  readonly clockDrifts: readonly { readonly peerNodeId: string; readonly driftMs: number }[]
}

export const TaskUnmergeRequestSchema = z
  .object({
    batchId: z.string().trim().min(1).max(128).optional(),
    fromNodeId: z.string().trim().min(1).max(128).optional(),
    keepDirty: z.boolean().optional(),
    stopSessions: z.boolean().optional()
  })
  .strict()
  .refine((v) => Boolean(v.batchId || v.fromNodeId), {
    message: 'Specify batchId or fromNodeId'
  })
export type TaskUnmergeRequest = z.infer<typeof TaskUnmergeRequestSchema>

export interface TaskUnmergePreviewItem {
  readonly taskUid: string
  readonly title: string
  readonly originNodeId: string
  readonly category: 'purely_introduced' | 'dirty_locally' | 'updated_existing'
  readonly sessionIds: readonly string[]
}

export interface TaskUnmergePreview {
  readonly batchIds: readonly string[]
  readonly peerNodeIds: readonly string[]
  readonly purelyIntroduced: readonly TaskUnmergePreviewItem[]
  readonly dirtyLocally: readonly TaskUnmergePreviewItem[]
  readonly updatedExisting: readonly TaskUnmergePreviewItem[]
  readonly activeLocalSessions: readonly string[]
}

export interface TaskUnmergeResult {
  readonly purgedTasks: number
  readonly restoredTasks: number
  readonly keptDirtyTasks: number
  readonly disabledPeers: readonly string[]
  readonly stoppedSessions: readonly string[]
}

const operations = new Set([
  'create',
  'edit',
  'comment',
  'link',
  'unlink',
  'take',
  'start',
  'backlog',
  'reopen',
  'complete',
  'cancel',
  'archive',
  'restore',
  'schedule',
  'unschedule',
  'pause',
  'resume',
  'run_now',
  'confirm_missed_run',
  'trigger',
  'cycle_fix'
])

// Preserve personal task lifecycle operations and comments, stripping legacy Bot/session payloads.
export function taskOperation(entry: {
  time: number
  action: string
  author: string
  note: string
  mutationKey?: string
  dispatch?: string
}): TaskRecord['history'][number] | undefined {
  if (entry.action === 'acceptMerge' && entry.dispatch) return
  const accepted = entry.action === 'accept' || entry.action === 'acceptMerge'
  const action = accepted ? 'complete' : entry.action === 'criteria' ? 'edit' : entry.action
  if (!operations.has(action)) return
  const note = accepted || entry.action === 'criteria' ? '' : entry.note
  const author =
    entry.author === 'user' ||
    entry.author === 'system' ||
    /^schedule (?:#\d+|[A-Za-z0-9_-]+)$/.test(entry.author)
      ? entry.author
      : 'user'
  return {
    time: entry.time,
    action,
    author,
    note,
    ...(entry.mutationKey ? { mutationKey: entry.mutationKey } : {})
  }
}
