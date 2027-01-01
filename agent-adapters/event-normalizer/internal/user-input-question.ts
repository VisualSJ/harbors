import { asRecord, asString } from './normalizer.js'

export interface NormalizedQuestionOption {
  readonly label: string
  readonly description?: string
  readonly value?: string
}

export interface NormalizedUserQuestionItem {
  readonly id: string
  readonly header?: string
  readonly question: string
  readonly options?: readonly NormalizedQuestionOption[]
  readonly multiSelect?: boolean
  readonly schemaType?: 'string' | 'boolean' | 'number' | 'integer' | 'array'
}

export function parseCodexUserInputQuestions(
  params: Record<string, unknown>
): readonly NormalizedUserQuestionItem[] {
  const rawList = Array.isArray(params.questions) ? params.questions : []
  const items: NormalizedUserQuestionItem[] = []
  for (let i = 0; i < rawList.length; i += 1) {
    const rec = asRecord(rawList[i])
    if (!rec) continue
    const question = (asString(rec.question) ?? asString(rec.title))?.trim()
    if (!question) continue
    const id = asString(rec.id)?.trim() || `q_${i + 1}`
    const header = asString(rec.header)?.trim()
    const rawOptions = Array.isArray(rec.options) ? rec.options : []
    const options: NormalizedQuestionOption[] = []
    for (const opt of rawOptions) {
      const optRec = asRecord(opt)
      const label = (asString(optRec?.label) ?? asString(opt))?.trim()
      if (!label) continue
      const description = asString(optRec?.description)?.trim()
      options.push({
        label,
        ...(description ? { description } : {})
      })
    }
    items.push({
      id,
      ...(header ? { header } : {}),
      question,
      ...(rec.multiSelect === true ? { multiSelect: true } : {}),
      ...(options.length > 0 ? { options } : {})
    })
  }
  return items
}

export function parseClaudeAskUserQuestions(
  inputPayload: unknown
): readonly NormalizedUserQuestionItem[] {
  const rec = asRecord(inputPayload)
  if (!rec) return []

  const rawList = Array.isArray(rec.questions) ? rec.questions : null
  if (rawList && rawList.length > 0) {
    const items: NormalizedUserQuestionItem[] = []
    for (let i = 0; i < rawList.length; i += 1) {
      const qRec = asRecord(rawList[i])
      if (!qRec) continue
      const question = asString(qRec.question)?.trim()
      if (!question) continue
      const id = asString(qRec.id)?.trim() || question
      const header = asString(qRec.header)?.trim()
      const multiSelect = qRec.multiSelect === true || qRec.is_multi_select === true
      const rawOpts = Array.isArray(qRec.options) ? qRec.options : []
      const options: NormalizedQuestionOption[] = []
      for (const opt of rawOpts) {
        if (typeof opt === 'string' && opt.trim()) {
          options.push({ label: opt.trim() })
          continue
        }
        const optRec = asRecord(opt)
        const label = asString(optRec?.label)?.trim() ?? asString(optRec?.value)?.trim()
        if (!label) continue
        const description = asString(optRec?.description)?.trim()
        options.push({
          label,
          ...(description ? { description } : {})
        })
      }
      items.push({
        id,
        ...(header ? { header } : {}),
        question,
        ...(options.length > 0 ? { options } : {}),
        ...(multiSelect ? { multiSelect: true } : {})
      })
    }
    if (items.length > 0) return items
  }

  const singleQuestion = asString(rec.question)?.trim() ?? asString(rec.prompt)?.trim()
  if (singleQuestion) {
    return [{ id: singleQuestion, question: singleQuestion }]
  }
  return []
}

export function parseAcpElicitationQuestions(
  params: Record<string, unknown>
): readonly NormalizedUserQuestionItem[] {
  if (Array.isArray(params.questions) && params.questions.length > 0) {
    return parseClaudeAskUserQuestions(params)
  }

  const message =
    asString(params.message)?.trim() ??
    asString(params.prompt)?.trim() ??
    asString(params.question)?.trim()
  const schema = asRecord(params.requestedSchema) ?? asRecord(params.requested_schema) ?? asRecord(params.schema)
  const properties = asRecord(schema?.properties)

  if (properties && Object.keys(properties).length > 0) {
    const items: NormalizedUserQuestionItem[] = []
    const entries = Object.entries(properties)
    for (let idx = 0; idx < entries.length; idx += 1) {
      const [propKey, propVal] = entries[idx]!
      const propRec = asRecord(propVal)
      if (!propRec) continue
      const title = asString(propRec.title)?.trim()
      const desc = asString(propRec.description)?.trim()
      const rawType = asString(propRec.type)?.trim()
      const schemaType =
        rawType === 'boolean' || rawType === 'number' || rawType === 'integer' || rawType === 'array'
          ? rawType
          : 'string'

      const options: NormalizedQuestionOption[] = []
      const oneOf = Array.isArray(propRec.oneOf) ? propRec.oneOf : null
      const itemsRec = asRecord(propRec.items)
      const arrayAnyOf = Array.isArray(itemsRec?.anyOf)
        ? itemsRec!.anyOf
        : Array.isArray(itemsRec?.oneOf)
          ? itemsRec!.oneOf
          : null

      if (oneOf) {
        for (const variant of oneOf) {
          const vRec = asRecord(variant)
          const constVal = asString(vRec?.const)?.trim()
          const vTitle = asString(vRec?.title)?.trim()
          if (constVal || vTitle) {
            options.push({
              label: vTitle ?? constVal!,
              value: constVal ?? vTitle!,
              ...(asString(vRec?.description)?.trim()
                ? { description: asString(vRec?.description)!.trim() }
                : {})
            })
          }
        }
      } else if (arrayAnyOf) {
        for (const variant of arrayAnyOf) {
          const vRec = asRecord(variant)
          const constVal = asString(vRec?.const)?.trim()
          const vTitle = asString(vRec?.title)?.trim()
          if (constVal || vTitle) {
            options.push({
              label: vTitle ?? constVal!,
              value: constVal ?? vTitle!
            })
          }
        }
      } else if (Array.isArray(propRec.enum)) {
        const enumNames = Array.isArray(propRec.enumNames) ? propRec.enumNames : []
        for (let ei = 0; ei < propRec.enum.length; ei += 1) {
          const val = String(propRec.enum[ei] ?? '').trim()
          if (!val) continue
          const name = asString(enumNames[ei])?.trim()
          options.push({
            label: name ?? val,
            value: val
          })
        }
      } else if (Array.isArray(itemsRec?.enum)) {
        for (const rawEnum of itemsRec!.enum) {
          const val = String(rawEnum ?? '').trim()
          if (val) options.push({ label: val, value: val })
        }
      } else if (schemaType === 'boolean') {
        options.push({ label: 'Yes', value: 'true' }, { label: 'No', value: 'false' })
      }

      const questionText =
        desc ??
        title ??
        (idx === 0 && entries.length === 1 && message ? message : propKey)
      const header =
        idx === 0 && message && desc && message !== desc
          ? message
          : title && desc && title !== desc
            ? title
            : undefined

      items.push({
        id: propKey,
        ...(header ? { header } : {}),
        question: questionText,
        ...(options.length > 0 ? { options } : {}),
        ...(schemaType === 'array' ? { multiSelect: true } : {}),
        schemaType
      })
    }
    if (items.length > 0) return items
  }

  if (message) {
    return [{ id: 'answer', question: message, schemaType: 'string' }]
  }
  return []
}

export function summarizeUserQuestionsReason(
  questions: readonly NormalizedUserQuestionItem[],
  fallback = 'Waiting for user input'
): string {
  const first = questions[0]
  if (!first) return fallback
  const prefix = first.header ? `${first.header}: ` : ''
  const summary = `${prefix}${first.question}`.replace(/\s+/g, ' ').trim()
  return summary.length > 120 ? `${summary.slice(0, 117)}...` : summary || fallback
}

export function formatUserQuestionsMarkdown(
  questions: readonly NormalizedUserQuestionItem[]
): string {
  if (questions.length === 0) return ''
  const sections: string[] = []
  for (let i = 0; i < questions.length; i += 1) {
    const q = questions[i]!
    const prefix = questions.length > 1 ? `${i + 1}. ` : ''
    const headerTag = q.header ? `[${q.header}] ` : ''
    const lines: string[] = [`**${prefix}${headerTag}${q.question}**`]
    if (q.options && q.options.length > 0) {
      for (let oi = 0; oi < q.options.length; oi += 1) {
        const opt = q.options[oi]!
        const descSuffix = opt.description ? ` — ${opt.description}` : ''
        lines.push(`${oi + 1}. **${opt.label}**${descSuffix}`)
      }
    }
    sections.push(lines.join('\n'))
  }
  return `\n\n${sections.join('\n\n')}\n`
}

function matchSingleQuestionReply(
  q: NormalizedUserQuestionItem,
  rawReply: string
): readonly string[] {
  const trimmed = rawReply.trim()
  if (!trimmed) return ['']
  const opts = q.options
  if (!opts || opts.length === 0) {
    return [trimmed]
  }

  if (q.multiSelect) {
    const tokens = trimmed
      .split(/[,，;\n]+/)
      .map((s) => s.trim())
      .filter(Boolean)
    if (tokens.length > 0) {
      const resolved = tokens.map((tok) => {
        if (/^\d+$/.test(tok)) {
          const idx = Number.parseInt(tok, 10) - 1
          if (idx >= 0 && idx < opts.length) {
            return opts[idx]!.value ?? opts[idx]!.label
          }
        }
        const byLabel = opts.find(
          (o) =>
            o.label.toLowerCase() === tok.toLowerCase() ||
            (o.value !== undefined && o.value.toLowerCase() === tok.toLowerCase())
        )
        return byLabel ? (byLabel.value ?? byLabel.label) : tok
      })
      return resolved
    }
  }

  if (/^\d+$/.test(trimmed)) {
    const idx = Number.parseInt(trimmed, 10) - 1
    if (idx >= 0 && idx < opts.length) {
      return [opts[idx]!.value ?? opts[idx]!.label]
    }
  }

  const exact = opts.find(
    (o) =>
      o.label.toLowerCase() === trimmed.toLowerCase() ||
      (o.value !== undefined && o.value.toLowerCase() === trimmed.toLowerCase())
  )
  if (exact) {
    return [exact.value ?? exact.label]
  }

  return [trimmed]
}

function splitRepliesAcrossQuestions(
  questions: readonly NormalizedUserQuestionItem[],
  userReply: string,
  rows?: readonly (readonly string[])[]
): ReadonlyMap<string, readonly string[]> {
  const out = new Map<string, readonly string[]>()
  if (rows) {
    // Card values are literal. Never split punctuation or reinterpret numbers as option indexes.
    questions.forEach((q, i) => out.set(q.id, (rows[i] ?? []).map(
      label => q.options?.find(o => o.label === label)?.value ?? label
    )))
    return out
  }
  if (questions.length === 0) return out
  if (questions.length === 1) {
    const q = questions[0]!
    out.set(q.id, matchSingleQuestionReply(q, userReply))
    return out
  }

  const lines = userReply
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)

  for (let i = 0; i < questions.length; i += 1) {
    const q = questions[i]!
    const candidateLine =
      lines.length === questions.length
        ? lines[i]!.replace(/^\d+[.):]\s*/, '')
        : userReply
    out.set(q.id, matchSingleQuestionReply(q, candidateLine))
  }
  return out
}

export function resolveCodexUserInputAnswers(
  questions: readonly NormalizedUserQuestionItem[],
  userReply: string,
  rows?: readonly (readonly string[])[]
): { readonly answers: Readonly<Record<string, { readonly answers: readonly string[] }>> } {
  const mapped = splitRepliesAcrossQuestions(questions, userReply, rows)
  const answers: Record<string, { readonly answers: readonly string[] }> = {}
  for (const q of questions) {
    answers[q.id] = { answers: mapped.get(q.id) ?? [userReply.trim()] }
  }
  return { answers }
}

export function resolveClaudeAskUserAnswers(
  originalInput: unknown,
  questions: readonly NormalizedUserQuestionItem[],
  userReply: string,
  rows?: readonly (readonly string[])[]
): Record<string, unknown> {
  const base = asRecord(originalInput) ?? {}
  const mapped = splitRepliesAcrossQuestions(questions, userReply, rows)
  const answers: Record<string, string> = {}
  for (const q of questions) {
    const vals = mapped.get(q.id) ?? [userReply.trim()]
    const joined = vals.join(', ')
    answers[q.question] = joined
    if (q.id !== q.question) {
      answers[q.id] = joined
    }
  }
  return {
    ...base,
    answers
  }
}

export function resolveAcpElicitationResult(
  questions: readonly NormalizedUserQuestionItem[],
  userReply: string,
  rows?: readonly (readonly string[])[]
): { readonly action: 'accept'; readonly content: Record<string, unknown> } {
  const mapped = splitRepliesAcrossQuestions(questions, userReply, rows)
  const content: Record<string, unknown> = {}
  if (questions.length === 0) {
    content.answer = userReply.trim()
    return { action: 'accept', content }
  }
  for (const q of questions) {
    const vals = mapped.get(q.id) ?? [userReply.trim()]
    const first = vals[0] ?? ''
    if (q.schemaType === 'boolean') {
      const lower = first.toLowerCase()
      content[q.id] = lower === 'true' || lower === 'yes' || lower === 'y' || lower === '1' || lower === '是'
    } else if (q.schemaType === 'integer') {
      const n = Number.parseInt(first, 10)
      content[q.id] = Number.isFinite(n) ? n : first
    } else if (q.schemaType === 'number') {
      const n = Number(first)
      content[q.id] = Number.isFinite(n) ? n : first
    } else if (q.schemaType === 'array') {
      content[q.id] = vals
    } else {
      content[q.id] = vals.join(', ')
    }
  }
  return { action: 'accept', content }
}

export function matchesPendingQuestion(
  reply: import('@harbor/contracts').AgentQuestionReply,
  requestId: string | number | undefined,
  questions: readonly NormalizedUserQuestionItem[] | undefined
): boolean {
  return reply.delivery === 'sync' && requestId !== undefined && String(requestId) === reply.requestId &&
    questions?.length === reply.answers.length &&
    questions.every((q, i) => q.multiSelect || reply.answers[i]?.length === 1)
}
