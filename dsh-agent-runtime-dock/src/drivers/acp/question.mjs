/**
 * ACP elicitation/create -> DSH UserQuestions bridge.
 *
 * Only form-mode elicitations with a supported primitive JSON schema are
 * mapped. The DSH question UI remains the single user-visible authority; URL
 * and unknown modes are declined rather than silently accepted.
 */

import { randomUUID } from 'node:crypto'
import { createQuestionBridge, normalizeQuestionAnswer } from '../../runtime/question-bridge.mjs'

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function optionsFromSchema(prop) {
  if (Array.isArray(prop?.enum)) {
    return prop.enum.map((value) => ({ label: String(value) }))
  }
  if (Array.isArray(prop?.oneOf)) {
    const options = prop.oneOf
      .filter((entry) => isPlainObject(entry) && entry.const !== undefined)
      .map((entry) => ({
        label: String(entry.title ?? entry.const),
        ...(typeof entry.description === 'string' && entry.description.length > 0 ? { description: entry.description } : {}),
      }))
    if (options.length > 0) return options
  }
  if (prop?.type === 'boolean') return [{ label: 'true' }, { label: 'false' }]
  return undefined
}

export function mapElicitationToQuestions(params) {
  const schema = isPlainObject(params?.requestedSchema) ? params.requestedSchema : undefined
  const properties = isPlainObject(schema?.properties) ? schema.properties : undefined
  if (properties === undefined) return undefined
  const questions = []
  for (const [key, raw] of Object.entries(properties).slice(0, 20)) {
    if (!isPlainObject(raw)) return undefined
    const type = raw.type === 'array' ? 'array' : raw.type
    if (!['string', 'number', 'integer', 'boolean', 'array'].includes(type)) return undefined
    const property = type === 'array' && isPlainObject(raw.items) ? raw.items : raw
    const options = optionsFromSchema(property)
    const title = typeof raw.title === 'string' && raw.title.length > 0 ? raw.title : key
    questions.push({
      id: key,
      header: title,
      question: typeof raw.description === 'string' && raw.description.length > 0
        ? raw.description
        : (typeof params?.message === 'string' && params.message.length > 0 ? params.message : title),
      ...(options === undefined ? {} : { options }),
      ...(type === 'array' ? { multiSelect: true } : {}),
    })
  }
  if (questions.length === 0) return undefined
  return questions
}

function answerValue(question, entry, original) {
  const selected = Array.isArray(entry?.selected) ? entry.selected.map(String) : []
  const custom = typeof entry?.custom === 'string' && entry.custom.length > 0 ? entry.custom : undefined
  if (original?.type === 'array') return selected
  if (original?.type === 'boolean') {
    const text = custom ?? selected[0]
    if (text === 'true' || text === 'True') return true
    if (text === 'false' || text === 'False') return false
    return undefined
  }
  if (original?.type === 'number' || original?.type === 'integer') {
    const text = custom ?? selected[0]
    const value = Number(text)
    if (!Number.isFinite(value)) return undefined
    return original.type === 'integer' ? Math.trunc(value) : value
  }
  return custom ?? selected[0] ?? ''
}

export class AcpQuestionBridge {
  constructor(options = {}) {
    this.ctx = options.ctx
    this.agent = options.agent
    this.timeoutMs = options.timeoutMs ?? 60_000
    this.disposed = false
    this.bridge = createQuestionBridge({
      ctx: options.ctx,
      agent: options.agent,
      defaultTimeoutMs: this.timeoutMs,
      askTimed: false,
      emit: options.emit,
    })
  }

  setAgent(agent) {
    this.agent = agent
    this.bridge = createQuestionBridge({
      ctx: this.ctx,
      agent,
      defaultTimeoutMs: this.timeoutMs,
      askTimed: false,
    })
  }

  async ask(params) {
    if (this.disposed) return { action: 'cancel' }
    if (params?.mode !== 'form') return { action: 'decline' }
    const questions = mapElicitationToQuestions(params)
    if (questions === undefined) return { action: 'decline' }
    const byId = new Map(questions.map((question) => [question.id, question]))
    try {
      const result = await this.bridge.ask({
        requestId: typeof params.requestId === 'string' && params.requestId.length > 0 ? params.requestId : randomUUID(),
        questions,
        timeoutMs: this.timeoutMs,
      })
      if (result?.pending === true) return { action: 'decline' }
      const normalized = normalizeQuestionAnswer(result, questions)
      const content = {}
      for (const entry of normalized) {
        const question = byId.get(entry.id)
        const property = params.requestedSchema?.properties?.[entry.id]
        const value = answerValue(question, entry, property)
        if (value !== undefined) content[entry.id] = value
      }
      return { action: 'accept', content }
    } catch {
      return { action: 'decline' }
    }
  }

  cancelAll() {
    try { return this.bridge.cancelAll('cancelled') } catch { return [] }
  }

  dispose() {
    this.disposed = true
    this.cancelAll()
  }
}
