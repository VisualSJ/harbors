import { z } from 'zod'

const ref = z.number().int().positive().safe()
const title = z.string().trim().min(1).max(160)
const body = z.string().max(16000)

export const TaskFieldsSchema = z
  .object({
    title,
    description: body,
    acceptance: body,
    priority: z.number().int().min(0).max(3),
    tags: z.array(z.string().trim().min(1).max(48)).max(20),
    parent: ref.nullable(),
    depends: z.array(ref).max(50),
    planned: z.string().date().nullable().optional(),
    due: z.number().int().nonnegative().max(8640000000000000).nullable(),
    source: z.string().max(512),
    assigneeBotId: z.string().trim().min(1).max(256).nullable().optional(),
    sessionIds: z.array(z.string().trim().min(1).max(256)).max(32).optional()
  })
  .strict()
export type TaskFields = z.infer<typeof TaskFieldsSchema>

export const TaskStatusSchema = z.enum([
  'todo',
  'in_progress',
  'done',
  'cancelled'
])
export type TaskStatus = z.infer<typeof TaskStatusSchema>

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
      'archive',
      'restore',
      'delete'
    ]),
    id: ref.optional(),
    version: ref.optional(),
    fields: TaskFieldsSchema.partial().optional(),
    sessionId: z.string().trim().min(1).max(256).optional(),
    note: body.optional(),
    at: ref.max(8640000000000000).optional(),
    minutes: ref.max(525600).optional()
  })
  .strict()
export type TaskCommand = z.infer<typeof TaskCommandSchema>

export interface TaskSessionMirror {
  readonly state: 'running' | 'waiting_approval' | 'waiting_input' | 'idle' | 'exited' | 'error'
  readonly preview?: string
}

export interface TaskRecord extends TaskFields {
  id: number
  version: number
  status: TaskStatus
  archived: boolean
  created: number
  author: string
  sessionIds?: string[]
  sessionId?: string
  launchError?: string
  sessionMirror?: TaskSessionMirror
  sessionMirrors?: Record<string, TaskSessionMirror>
  schedule?: { at: number; minutes?: number; paused?: boolean }
  history: {
    time: number
    action: string
    note: string
    author: string
  }[]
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
  'trigger'
])

// Preserve personal task lifecycle operations and comments, stripping legacy Bot/session payloads.
export function taskOperation(entry: {
  time: number
  action: string
  author: string
  note: string
  dispatch?: string
}): TaskRecord['history'][number] | undefined {
  if (entry.action === 'acceptMerge' && entry.dispatch) return
  const accepted = entry.action === 'accept' || entry.action === 'acceptMerge'
  const action = accepted ? 'complete' : entry.action === 'criteria' ? 'edit' : entry.action
  if (!operations.has(action)) return
  const note = accepted || entry.action === 'criteria' ? '' : entry.note
  const author =
    entry.author === 'user' || entry.author === 'system' || /^schedule #\d+$/.test(entry.author)
      ? entry.author
      : 'user'
  return { time: entry.time, action, author, note }
}
