import type { AgentEventEnvelope } from '@harbor/contracts'
export interface Fact {
  topic: string
  text: string
  source: string
  files: string[]
}

export const sensitive = /token|secret|cookie|passw|auth|credential|签名|密码|密钥|凭据|私钥|key\b|bearer|https?:|@|[A-Za-z0-9_+/=-]{24,}/i
const success = /(?:^|Command output:\\n|\n)\s*\{\s*"status"\s*:\s*"(success|passed|ok|completed)"/i
const failed = /command not found|permission denied|not supported|unknown|failed|error":\s*[^n]|exited with code [1-9]|"exit_code":\s*[1-9]|"ok":\s*false/i

// Extract command vocabulary only. Never persist a shell string, arguments, or raw output.
function operation(input: unknown) {
  if (!input || typeof input !== 'object') return
  const obj = input as Record<string,unknown>
  const raw = obj.CommandLine ?? obj.command ?? obj.cmd
  if (typeof raw !== 'string' || raw.length > 8000) return
  const command = raw.replace(/^cd [^;&|\n]+&&\s*/, '').split(/&&|\||;|\n/)[0]!.trim()
  const words = command.split(/\s+/).filter(w => w !== '--json')
  const executable = words.shift()
  if (!executable || !/^[a-z][a-z0-9-]{1,24}$/.test(executable) || sensitive.test(executable)) return
  const script = executable === 'node' ? words.shift() : undefined
  if (script && (!/^[.\w/-]+\.[cm]?js$/.test(script) || script.startsWith('/') || script.includes('..'))) return
  const terms = [executable]
  for (const w of words.slice(0,4)) {
    if (!/^[a-z][a-z-]{1,18}$/.test(w) || sensitive.test(w)) break
    terms.push(w)
    if (/^(create|ensure|inspect|verify|check|test|build|validate|list|get|install|deploy)$/.test(w)) break
  }
  if (terms.length < 2 || executable === 'harbor') return
  const profile = command.match(/ --profile ([a-z][a-z-]{1,15})(?: |$)/)?.[1]
  return { label: terms.join(' '), script, profile: profile && !sensitive.test(profile) ? profile : undefined,
    light: / --light(?: |$)/.test(command), compound: /&&|\||;|\n/.test(raw.replace(/^cd [^;&|\n]+&&\s*/, '')) }
}

export function correction(prompt: string, source: string): Fact | undefined {
  const match = /^(?:项目纠正|项目记忆|Project correction)[：:]\s*([^\n]{3,240})$/i.exec(prompt.trim())
  if (!match || sensitive.test(match[1]!) || /[=\/\\`$<>]/.test(match[1]!)) return
  return { topic: 'correction', text: match[1]!, source, files: [] }
}

export function collectEvidence() {
  const calls = new Map<string, ReturnType<typeof operation>>()
  const verified = new Map<string, Fact>()
  let uncertain = ''
  let dependency = ''
  let created: Fact | undefined
  return (envelope: AgentEventEnvelope, source: string) => {
    const {event,seq} = envelope
    if (event.type === 'tool.started') calls.set(event.toolCallId, operation(event.input))
    if (event.type === 'tool.finished') {
      const op = calls.get(event.toolCallId)
      calls.delete(event.toolCallId)
      if (!op) return
      const output = event.outputSummary.slice(0, 4096).replaceAll('\\"', '"')
      const evidence = source + ' #' + seq
      if (/"status"\s*:\s*"unknown"/.test(output) && / (ensure|create)$/.test(op.label)) {
        verified.delete(op.label)
        dependency = op.script ?? ''
        uncertain = op.label + ' 返回 unknown，重试写操作前先核验实际状态。'
      }
      if (!event.ok || failed.test(output) || !success.test(output)) {
        verified.delete(op.label)
        return
      }
      if (/ (inspect|verify|get)$/.test(op.label) && created) {
        created.text += ' 同轮后续回读操作成功，关联其他资源前仍须核对目标标识。'
        created.source += ' / #' + seq
        created = undefined
      }
      if (op.compound || !/ (create|ensure|test|build|validate|check|install)$/.test(op.label)) return
      if (/ (create|ensure)$/.test(op.label) && !/"dry_run"\s*:\s*false/i.test(output)) return
      const flags = [op.profile && 'profile ' + op.profile, op.light && 'light'].filter(Boolean).join(', ')
      const fact = {topic: op.label.replaceAll(' ', '-'), source: evidence,
        text: [uncertain, '已验证操作 ' + op.label + (flags ? ' (' + flags + ')' : '') +
          '。先核对当前配置、授权和已有结果。'].filter(Boolean).join('\n'),
        files: ['package.json', dependency, op.script ?? ''].filter(Boolean)}
      if (/ (create|ensure)$/.test(op.label)) {
        uncertain = ''
        dependency = ''
      }
      verified.set(op.label, fact)
      if (/ (create|ensure)$/.test(op.label)) created = fact
    }
    if (event.type === 'turn.finished') {
      calls.clear()
      const facts = event.outcome === 'completed' ? [...verified.values()] : []
      verified.clear()
      uncertain = ''
      dependency = ''
      created = undefined
      return facts
    }
  }
}
