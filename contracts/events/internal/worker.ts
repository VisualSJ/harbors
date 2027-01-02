export type DispatchStatus =
  | 'pending'
  | 'running'
  | 'waiting_input'
  | 'waiting_approval'
  | 'completed'
  | 'failed'
  | 'interrupted'
  | 'uncertain'

export type WorkerFailureReason =
  | 'timeout'
  | 'approval_timeout'
  | 'daemon_restart'
  | 'interrupted'
  | 'execution_error'

export interface WorkerDispatch {
  checkoutKey?: string | null
  independentReview?: number | null
  taskId?: string | null
  cycleRunId?: string | null
  dispatchId: string
  workerSessionId: string
  parentSessionId: string
  botId: string
  previousDispatchId: string | null
  requestId: string
  source: 'bot' | 'user'
  title: string
  status: DispatchStatus
  turnId: string | null
  beforeSeq: number
  startSeq: number | null
  endSeq: number | null
  errorMessage: string | null
  failureReason?: WorkerFailureReason | null
  resultSummary?: string | null
  createdAtMs: number
  startedAtMs: number | null
  finishedAtMs: number | null
}
