export { effectiveTaskOwner } from '@harbor/contracts'
export { taskDocument } from './internal/record.js'
export {
  add,
  blockers,
  buildTaskPromptContext,
  managedTaskScope,
  taskHasSession,
  findAndBreakCycles,
  formatTaskPrompt,
  log,
  requireTask,
  resolveTaskRef,
  validateGraph,
  type TaskPromptContext
} from './internal/domain.js'
export {
  createTaskService,
  type TaskCommandActor,
  type TaskServiceOptions,
  type TaskSyncApplyResult
} from './internal/service.js'
export {
  BOT_CATCH_UP_MAX_LAG_MS,
  ON_TIME_WINDOW_MS,
  STALE_CUTOFF_MS,
  computeAfterCompletionAt,
  daysInMonth,
  effectiveDayOfMonth,
  formatScheduledRunLabel,
  getZonedParts,
  isRecurringSchedule,
  latestDueCalendarOccurrence,
  nextCalendarOccurrenceAtOrAfter,
  resetChecklistChecks,
  zonedLocalToUtcMs
} from './internal/recurrence.js'
