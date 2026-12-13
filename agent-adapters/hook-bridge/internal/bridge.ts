import type { AgentEvent, AgentHookPayload, IHookBridge } from '@harbor/contracts'

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>
  }
  return null
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function summarize(value: unknown, maxLength = 240): string {
  if (value === undefined || value === null) {
    return ''
  }
  const text = typeof value === 'string' ? value : JSON.stringify(value)
  const trimmed = text.trim()
  return trimmed.length <= maxLength ? trimmed : `${trimmed.slice(0, maxLength - 3)}...`
}

function normalizeHookName(raw: string): string {
  return raw.trim().toLowerCase().replace(/[-_\s]+/g, '')
}

export function parseAgentHook(raw: AgentHookPayload): readonly AgentEvent[] {
  const payload = asRecord(raw.payload) ?? {}
  const normalized = normalizeHookName(raw.hookName)

  const turnId =
    asString(payload.turn_id) ??
    asString(payload.turnId) ??
    asString(payload.turn) ??
    `hook-turn-${raw.sessionId}`

  const toolName =
    asString(payload.tool_name) ??
    asString(payload.toolName) ??
    asString(payload.tool) ??
    asString(payload.name) ??
    'unknown'

  const toolCallId =
    asString(payload.tool_use_id) ??
    asString(payload.toolCallId) ??
    asString(payload.call_id) ??
    asString(payload.id) ??
    `hook-tool-${toolName}`

  switch (normalized) {
    case 'pretooluse': {
      const input =
        payload.tool_input ?? payload.toolInput ?? payload.input ?? payload.arguments ?? {}
      return [
        {
          type: 'session.status',
          status: 'running',
          reason: `Running tool ${toolName}`
        },
        {
          type: 'tool.started',
          turnId,
          toolCallId,
          toolName,
          input
        }
      ]
    }

    case 'posttooluse':
    case 'posttoolusefailure': {
      const failed =
        normalized === 'posttoolusefailure' ||
        payload.is_error === true ||
        payload.ok === false ||
        Boolean(payload.error)
      const outputSummary = summarize(
        payload.tool_response ?? payload.toolResponse ?? payload.output ?? payload.result ?? payload.error
      )
      const durationMs = asNumber(payload.duration_ms) ?? asNumber(payload.durationMs)
      return [
        {
          type: 'tool.finished',
          turnId,
          toolCallId,
          ok: !failed,
          outputSummary,
          ...(durationMs !== undefined ? { durationMs } : {})
        }
      ]
    }

    case 'permissionrequest': {
      const requestId =
        asString(payload.request_id) ??
        asString(payload.requestId) ??
        asString(payload.tool_use_id) ??
        asString(payload.id) ??
        `perm-${raw.sessionId}-${toolName}`
      const action =
        asString(payload.action) ??
        asString(payload.tool_name) ??
        asString(payload.toolName) ??
        'permission'
      const title =
        asString(payload.title) ??
        asString(payload.message) ??
        `Permission requested for ${action}`
      const detail = payload.tool_input ?? payload.detail ?? payload.input ?? raw.payload
      return [
        {
          type: 'session.status',
          status: 'waiting_approval',
          reason: title
        },
        {
          type: 'approval.requested',
          requestId,
          turnId,
          action,
          title,
          detail
        }
      ]
    }

    case 'notification': {
      const notifType = normalizeHookName(
        asString(payload.notification_type) ??
          asString(payload.notificationType) ??
          asString(payload.type) ??
          ''
      )
      const message =
        asString(payload.message) ??
        asString(payload.title) ??
        asString(payload.body) ??
        ''

      if (notifType === 'permissionprompt' || notifType === 'approval') {
        const requestId =
          asString(payload.request_id) ??
          asString(payload.requestId) ??
          `notif-perm-${raw.sessionId}`
        const title = message || 'Approval required'
        return [
          {
            type: 'session.status',
            status: 'waiting_approval',
            reason: title
          },
          {
            type: 'approval.requested',
            requestId,
            turnId,
            action: 'permission_prompt',
            title,
            detail: raw.payload
          }
        ]
      }

      if (
        notifType === 'idleprompt' ||
        notifType === 'waitinginput' ||
        notifType === 'elicitationdialog'
      ) {
        return [
          {
            type: 'session.status',
            status: 'waiting_input',
            ...(message ? { reason: message } : {})
          }
        ]
      }

      if (message.length > 0) {
        return [
          {
            type: 'message.delta',
            turnId,
            messageId: asString(payload.id) ?? `notif-${raw.sessionId}`,
            role: 'system',
            delta: message
          }
        ]
      }
      return []
    }

    case 'stop':
    case 'subagentstop':
    case 'turncomplete':
    case 'agentturncomplete': {
      const stopReason = normalizeHookName(
        asString(payload.stop_reason) ??
          asString(payload.stopReason) ??
          asString(payload.outcome) ??
          asString(payload.reason) ??
          ''
      )
      const errorMessage = asString(payload.error) ?? asString(payload.error_message)
      const outcome: 'completed' | 'interrupted' | 'failed' =
        errorMessage !== undefined || stopReason === 'failed' || stopReason === 'error'
          ? 'failed'
          : stopReason === 'interrupted' || stopReason === 'cancelled' || stopReason === 'canceled'
            ? 'interrupted'
            : 'completed'

      return [
        {
          type: 'turn.finished',
          turnId,
          outcome,
          ...(errorMessage !== undefined ? { errorMessage } : {})
        },
        {
          type: 'session.status',
          status: outcome === 'failed' ? 'error' : 'idle',
          ...(errorMessage !== undefined ? { reason: errorMessage } : {})
        }
      ]
    }

    case 'sessionstart': {
      return [
        {
          type: 'agent.detected',
          agentKind: raw.agentKind,
          mode: 'pty',
          confidence: 1,
          detectedBy: 'hook'
        },
        {
          type: 'session.status',
          status: 'idle'
        }
      ]
    }

    case 'userpromptsubmit': {
      const prompt = asString(payload.prompt) ?? asString(payload.content)
      return [
        {
          type: 'turn.started',
          turnId,
          ...(prompt !== undefined ? { userPrompt: prompt } : {})
        },
        {
          type: 'session.status',
          status: 'running'
        }
      ]
    }

    default:
      return []
  }
}

export function createHookBridge(): IHookBridge {
  return {
    parseHook(raw: AgentHookPayload): readonly AgentEvent[] {
      return parseAgentHook(raw)
    }
  }
}
