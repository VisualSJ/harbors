import { z } from 'zod'

const ref = z.number().int().positive().safe()
const title = z.string().trim().min(1).max(160)
const body = z.string().max(16000)
export const TaskFieldsSchema = z
  .object({
    title,
    description: body,
    acceptance: body,
    project: z.string().max(256),
    bot: z.string().max(256),
    priority: z.number().int().min(0).max(3),
    tags: z.array(z.string().trim().min(1).max(48)).max(20),
    parent: ref.nullable(),
    depends: z.array(ref).max(50),
    due: z.number().int().nonnegative().max(8640000000000000).nullable(),
    source: z.string().max(512)
  })
  .strict()
export type TaskFields = z.infer<typeof TaskFieldsSchema>
const sessionRef = z.string().trim().min(1).max(256)
export const TaskContextSchema = z
  .object({
    session: sessionRef,
    action: z.enum(['read', 'suggest', 'dismiss']),
    title: title.optional(),
    note: body.optional(),
    author: sessionRef.optional()
  })
  .strict()
export type TaskContextRequest = z.infer<typeof TaskContextSchema>
export interface TaskContext {
  task?: TaskRecord
  suggestion?: { title: string; note: string }
}
export const GoalEventSchema = z.enum([
  'stage',
  'progress',
  'decision',
  'execution',
  'question',
  'resolved',
  'deliverable'
])
export type GoalEvent = z.infer<typeof GoalEventSchema>
export const TaskCommandSchema = z
  .object({
    action: z.enum([
      'track',
      'link',
      'unlink',
      'update',
      'create',
      'edit',
      'archive',
      'restore',
      'cancel',
      'start',
      'plan',
      'workflow',
      'accept',
      'acceptMerge',
      'reject',
      'comment',
      'schedule',
      'unschedule',
      'submit',
      'delete'
    ]),
    id: ref.optional(),
    session: sessionRef.optional(),
    worker: sessionRef.optional(),
    event: GoalEventSchema.optional(),
    version: ref.optional(),
    commit: z.string().regex(/^[a-f0-9]{40}$/).optional(),
    fields: TaskFieldsSchema.partial().optional(),
    note: body.optional(),
    at: ref.max(8640000000000000).optional(),
    minutes: ref.max(525600).optional(),
    author: z.string().max(256).optional()
  })
  .strict()
export type TaskCommand = z.infer<typeof TaskCommandSchema>
export const TaskPlanSchema = z
  .array(
    z
      .object({
        title,
        description: body.optional(),
        acceptance: body.optional(),
        after: z.array(ref).max(20).optional()
      })
      .strict()
  )
  .min(1)
  .max(20)
export type TaskStatus =
  | 'tracking'
  | 'todo'
  | 'queued'
  | 'running'
  | 'waiting'
  | 'review'
  | 'done'
  | 'failed'
  | 'cancelled'
const requiredText = z.string().trim().min(1).max(8000)
export const TaskReportSchema = z.object({
  summary: requiredText,
  artifact: requiredText,
  evidence: z.array(requiredText).min(1).max(100),
  verification: requiredText,
  risks: requiredText,
  commit: z.string().regex(/^[a-f0-9]{40}$/).optional()
}).strict()
export type TaskReport = z.infer<typeof TaskReportSchema>
export interface TaskDelivery extends TaskReport {
  historical?: boolean
  change?: { base: string; diff: string; preview?: string; file?: string }
}
export interface TaskRun {
  kind: 'plan' | 'work'
  bot: string
  start: number
  session?: string
  end?: number
  result?: string
  error?: string
}
export interface TaskRecord extends TaskFields {
  id: number
  version: number
  status: TaskStatus
  archived: boolean
  created: number
  author: string
  schedule?: { at: number; minutes?: number }
  delivery?: TaskDelivery
  runs: TaskRun[]
  // Active bindings are separate from permanent provenance in history.
  linked?: string[]
  stage?: string
  pending?: string
  history: {
    time: number
    action: string
    note: string
    author: string
    session?: string
    worker?: string
  }[]
}
