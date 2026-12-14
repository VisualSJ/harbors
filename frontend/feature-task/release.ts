export { TaskCenter } from './internal/TaskCenter.js'
export { TaskEntry } from './internal/TaskEntry.js'
// Keep the export expected by older plugin hosts without mounting any chat UI.
export function ConversationGoal() { return null }
