import { z } from 'zod'

const ref = z.number().int().positive().safe()
const title = z.string().trim().min(1).max(160)
const body = z.string().max(16000)
export const TaskFieldsSchema = z
  .object({
    title,
    description: body,
    acceptance: body,
    bot: z.string().max(256),
    priority: z.number().int().min(0).max(3),
    tags: z.array(z.string().trim().min(1).max(48)).max(20),
    parent: ref.nullable(),
    depends: z.array(ref).max(50),
    planned: z.string().date().nullable().optional(),
    due: z.number().int().nonnegative().max(8640000000000000).nullable(),
    source: z.string().max(512)
  })
  .strict()
export type TaskFields = z.infer<typeof TaskFieldsSchema>
const sessionRef = z.string().trim().min(1).max(256)
export const TaskContextSchema = z
  .object({
    session: sessionRef,
    action: z.enum(['read', 'suggest', 'dismiss', 'confirm', 'proposal']),
    proposalId: z.string().uuid().optional(),
    acceptance: body.optional(),
    title: title.optional(),
    note: body.optional(),
    author: sessionRef.optional()
  })
  .strict()
export type TaskContextRequest = z.infer<typeof TaskContextSchema>
export interface TaskContext {
  task?: TaskRecord
  previous?: Pick<TaskRecord, 'id' | 'title' | 'version'> & { closedAt: number; firstReply: boolean }
  canDiscuss?: boolean
  needsSync?: boolean
  createdId?: number
  suggestion?: { id: string; title: string; note: string; bot: string; acceptance?: string }
}
export const GoalEventSchema = z.enum([
  'stage',
  'checkpoint',
  'progress',
  'decision',
  'execution',
  'question',
  'revised',
  'resolved',
  'skipped',
  'discussed',
  'requested',
  'criteria',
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
      'answer',
      'ask',
      'discuss',
      'create',
      'edit',
      'archive',
      'restore',
      'cancel',
      'reconcile',
      'delegate',
      'reopen',
      'followup',
      'backlog',
      'take',
      'complete',
      'start',
      'plan',
      'workflow',
      'accept',
      'reject',
      'comment',
      'schedule',
      'unschedule',
      'pause',
      'resume',
      'submit',
      'delete'
    ]),
    id: ref.optional(),
    session: sessionRef.optional(),
    worker: sessionRef.optional(),
    dispatch: z.string().min(1).max(128).optional(),
    checked: z.boolean().optional(),
    fresh: z.boolean().optional(),
    decision: z.string().regex(/^D[1-9]\d*$/).max(20).optional(),
    revision: ref.optional(),
    message: z.string().uuid().optional(),
    quote: z.string().trim().min(1).max(1000).optional(),
    event: GoalEventSchema.optional(),
    steps: z.array(z.object({ title, review: z.boolean().optional() }).strict())
      .min(1).max(20).refine(items => new Set(items.map(s => s.title)).size === items.length).optional(),
    replaceChoices: z.literal(true).optional(),
    verdict: z.enum(['approve', 'revise']).optional(),
    choices: z.array(z.object({
      question: title,
      options: z.array(title).min(2).max(6).refine(items => new Set(items).size === items.length),
      reason: z.string().trim().min(1).max(500).optional()
    }).strict()).min(1).max(6).optional(),
    selections: z.array(z.union([
      z.number().int().min(0).max(5),
      z.string().trim().min(1).max(4000)
    ])).max(6).optional(),
    version: ref.optional(),
    fields: TaskFieldsSchema.partial().optional(),
    note: body.optional(),
    uploads: z.record(z.string().regex(/^[a-f0-9]{64}$/), z.string().max(5600000)).optional(),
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
export const TaskStatusSchema = z.enum([
  'todo',
  'in_progress',
  'needs_me',
  'done',
  'cancelled'
])
export type TaskStatus = z.infer<typeof TaskStatusSchema>
export const TaskPhaseSchema = z.enum([
  'queued',
  'running',
  'tracking',
  'processing',
  'discussing'
])
export type TaskPhase = z.infer<typeof TaskPhaseSchema>
export const TaskAttentionSchema = z.enum([
  'approval',
  'decision',
  'review',
  'failed'
])
export type TaskAttention = z.infer<typeof TaskAttentionSchema>
const requiredText = z.string().trim().min(1).max(8000)
const resource = z.string().min(1).max(1024)
const web = z
  .string()
  .max(2048)
  .url()
  .refine((raw) => {
    try {
      const u = new URL(raw)
      return ['http:', 'https:'].includes(u.protocol) && !u.username && !u.password
    } catch {
      return false
    }
  })
export const TaskArtifactSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('browser'), title, url: web }).strict(),
  z.object({ type: z.literal('link'), title, url: web }).strict(),
  z.object({ type: z.literal('image'), title, ref: resource }).strict(),
  z.object({ type: z.literal('markdown'), title, ref: resource, origin: resource.optional() }).strict(),
  z.object({ type: z.literal('file'), title, ref: resource }).strict(),
  z.object({ type: z.literal('comparison'), title, before: resource, after: resource }).strict()
])
export type TaskArtifact = z.infer<typeof TaskArtifactSchema>
export const TaskPackageSchema = z
  .object({
    summary: requiredText,
    artifacts: z.array(TaskArtifactSchema).max(20).optional(),
    reviewGuide: z.array(requiredText).max(50).optional(),
    limitations: z.array(requiredText).max(50).optional()
  })
  .strict()
export interface TaskDelivery {
  summary: string
  artifacts?: TaskArtifact[]
  reviewGuide?: string[]
  limitations?: string[]
  criteria?: string
}
export interface TaskRun {
  kind: 'plan' | 'work'
  bot: string
  start: number
  session?: string
  end?: number
  result?: string
  error?: string
  sending?: boolean
  uncertain?: boolean
  turnSeq?: number
  recovery?: boolean
  answerEvent?: number
  sendCursor?: { before: number; hash: string }
}
export interface TaskRecord extends TaskFields {
  followUpOf?: number
  /** Live projections for both compact and full lists. Never persisted. */
  signal?: 'approval' | 'input' | 'decision' | 'worker' | 'blocked' | 'working' | 'checkWorker'
  actionSession?: string
  /** Joined by task.list, never written into the task document. */
  workerProjects?: string[]
  workerRuns?: {failures?:string[]; failureInfo?: {id:string; reason?:string; notStarted:boolean}[]; worker:string; title:string; count:number; latest:string; status:import('../../events/index.js').DispatchStatus; blocked:boolean}[]
  /** Only for compact list rows. Never persisted by the task service. */
  attentionSummary?: string
  sending?: boolean
  uncertain?: boolean
  id: number
  version: number
  status: TaskStatus
  phase?: TaskPhase
  attention?: TaskAttention
  archived: boolean
  created: number
  author: string
  schedule?: { at: number; minutes?: number; paused?: boolean }
  delivery?: TaskDelivery
  deliveryVersion?: number
  runs: TaskRun[]
  continuation?: { session: string; reason: 'reject' | 'decision' | 'retry' | 'recovery' | 'answer'; after?: number; fromSeq?: number }
  waitReason?: string
  // Active bindings are separate from permanent provenance in history.
  linked?: string[]
  stage?: string
  steps?: { title: string; review?: boolean; approved?: boolean }[]
  checkpoint?: boolean
  pending?: string
  discussion?: string
  /** Joined by task.list from the current discussion turn only. */
  processingReply?: string
  openDecisions?: { id: string; revision: number; event: number; index: number }[]
  history: {
    decisions?: string[]
    revision?: number
    quote?: string
    dispatch?: string
    sourceSeq?: number
    replyMessage?: string
    choices?: TaskCommand['choices']
    deliveryVersion?: number
    time: number
    action: string
    note: string
    author: string
    session?: string
    worker?: string
  }[]
}

// Reconstruct the last completed cycle from the permanent operation log.
// Older versions used "session" for the initial link.
export function completedSessions(t: TaskRecord): string[] {
  if (t.status !== 'done' || !t.bot) return []
  const sessions = new Set<string>()
  for (const h of t.history) {
    if (h.action === 'reopen' || h.action === 'backlog') sessions.clear()
    const id = h.session || (h.action === 'session' ? h.note : '')
    if (!id) continue
    if (h.action === 'unlink') sessions.delete(id)
    if (['track', 'link', 'session'].includes(h.action)) sessions.add(id)
  }
  return [...sessions]
}

/** Project question text from history, including pre-decision task records. */
export function pendingDecisions(t: TaskRecord) {
  if (!t.pending && !t.discussion) return []
  const event = t.history.findLastIndex(h => h.action === 'question')
  const question = t.history[event]
  if (!question) return []
  const refs = t.openDecisions ?? Array.from({ length: question.choices?.length ?? 1 },
    (_, index) => ({ id: 'D' + (index + 1), revision: 1, event, index }))
  return refs.map(ref => {
    const entry = t.history[ref.event]!
    const choice = entry.choices?.[ref.index]
    return { ...ref, session: entry.session, question: choice?.question ?? entry.note, choice }
  })
}

const operations = new Set([
  'create', 'edit', 'criteria', 'comment', 'take', 'complete', 'cancel', 'archive', 'restore',
  'track', 'link', 'unlink', 'delegate', 'backlog', 'reopen', 'start', 'workflow', 'schedule', 'unschedule', 'pause', 'resume', 'trigger'
])

// Preserve task operations and provenance, never an answer, review or execution payload.
export function taskOperation({ time, action, author, note, session, dispatch }: TaskRecord['history'][number]): TaskRecord['history'][number] | undefined {
  if (action === 'session') return { time, action: 'link', author, note: '', session: session || note }
  if (action === 'acceptMerge' && dispatch) return
  if (action === 'accept' || action === 'acceptMerge')
    return { time, action: 'complete', author, note: '' }
  if (!operations.has(action)) return
  return { time, action, author, note, ...(session ? { session } : {}) }
}
