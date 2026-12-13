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
export const TaskCommandSchema = z
  .object({
    action: z.enum([
      'create',
      'edit',
      'archive',
      'restore',
      'cancel',
      'start',
      'plan',
      'workflow',
      'accept',
      'reject',
      'comment',
      'schedule',
      'unschedule',
      'submit',
      'delete'
    ]),
    id: ref.optional(),
    version: ref.optional(),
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
  | 'todo'
  | 'queued'
  | 'running'
  | 'waiting'
  | 'review'
  | 'done'
  | 'failed'
  | 'cancelled'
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
  runs: TaskRun[]
  history: { time: number; action: string; note: string; author: string }[]
}
