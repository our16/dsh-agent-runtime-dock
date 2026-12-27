/**
 * OpenCode Question Bridge: form.created -> canonical user.question.required ->
 * DSH ctx.userQuestions.ask -> form.reply / form.cancel.
 * Only string/multiselect fields with options are mappable; anything else
 * fails closed (cancel + diagnostic), never silently dropped.
 */

import { randomUUID } from 'node:crypto'
import { PendingInteractionManager, ACTIVE_INTERACTION_STATUSES } from '../../runtime/pending-interaction-manager.mjs'

export const OPENCODE_FORM_UNSUPPORTED_MESSAGE = 'UNSUPPORTED_FIELD'
export const OPENCODE_FORM_TIMEOUT_MESSAGE = 'TIMEOUT'

function isPlainObject(value) { return value !== null && typeof value === 'object' && !Array.isArray(value) }

/**
 * Map OpenCode Form.Fields to DSH AskUserQuestionItem[]. Returns undefined when
 * any field is outside the whitelist (fail-closed).
 */
export function mapOpenCodeFormFields(fields) {
  if (!Array.isArray(fields) || fields.length === 0) return undefined
  const out = []
  for (const field of fields) {
    if (!isPlainObject(field)) return undefined
    const type = field.type
    if (type !== 'string' && type !== 'multiselect') return undefined
    const options = Array.isArray(field.options) ? field.options : undefined
    if (options === undefined || options.length === 0) return undefined
    const mappedOptions = options.map((option) => {
      if (!isPlainObject(option) || typeof option.label !== 'string') return undefined
      return { label: option.label, ...(typeof option.description === 'string' ? { description: option.description } : {}) }
    })
    if (mappedOptions.some((option) => option === undefined)) return undefined
    out.push({
      id: String(field.key ?? field.id ?? field.name ?? ''),
      question: String(field.title ?? field.question ?? field.label ?? field.key ?? ''),
      ...(typeof field.description === 'string' ? { detail: field.description } : {}),
      options: mappedOptions,
      multiSelect: type === 'multiselect',
    })
  }
  return out.every((q) => q.id.length > 0 && q.question.length > 0) ? out : undefined
}

/**
 * Accept canonical AskUserQuestionItem[] (from user.question.required payload.questions).
 * Returns undefined when the shape is not a canonical question list.
 */
export function canonicalQuestionItems(questions) {
  if (!Array.isArray(questions) || questions.length === 0) return undefined
  if (!questions.every((q) => isPlainObject(q) && typeof q.question === 'string' && q.question.length > 0
    && (q.options === undefined || Array.isArray(q.options)))) return undefined
  return questions.map((q, index) => ({
    id: String(q.id ?? ('q_' + index)),
    question: q.question,
    ...(typeof q.header === 'string' ? { header: q.header } : {}),
    ...(typeof q.detail === 'string' ? { detail: q.detail } : {}),
    ...(Array.isArray(q.options) ? { options: q.options.map((o) => ({ label: String(o.label), ...(typeof o.description === 'string' ? { description: o.description } : {}) })) } : {}),
    multiSelect: q.multiSelect === true,
  }))
}

/** Map DSH AskUserQuestionAnswer to OpenCode form answer: key -> string | string[]. */
export function mapDshAnswerToOpenCode(answerItems, dshQuestions) {
  const items = Array.isArray(answerItems) ? answerItems : Array.isArray(answerItems?.answers) ? answerItems.answers : []
  const byId = new Map()
  for (const item of items) {
    if (isPlainObject(item) && typeof item.id === 'string') byId.set(item.id, item)
  }
  const answer = {}
  for (const question of dshQuestions) {
    const item = byId.get(question.id) ?? { id: question.id, selected: [] }
    const selected = Array.isArray(item.selected) ? item.selected.map(String) : []
    const custom = typeof item.custom === 'string' && item.custom.length > 0 ? item.custom : undefined
    if (question.multiSelect === true) {
      answer[question.id] = custom === undefined ? selected : [...selected, custom]
    } else {
      answer[question.id] = custom ?? selected[0] ?? ''
    }
  }
  return answer
}

export class OpenCodeQuestionBridge {
  constructor(options = {}) {
    this.client = options.client
    this.stream = options.stream
    this.adapter = options.adapter
    this.userQuestions = options.userQuestions
    this.ctx = options.ctx
    this.facade = options.facade
    this.dshSessionId = options.dshSessionId
    this.nativeSessionId = options.nativeSessionId
    this.context = options.context
    this.disposed = false
    this.inFlight = new Map()
    this.mismatches = []
    this.manager = new PendingInteractionManager({
      defaultTimeoutMs: options.timeoutMs ?? 60_000,
      onExpire: (entry) => { void this._expire(entry) },
    })
  }

  _service() {
    if (this.userQuestions !== undefined) return this.userQuestions
    if (this.ctx !== null && this.ctx !== undefined && typeof this.ctx.get === 'function') {
      try {
        const service = this.ctx.get('userQuestions')
        if (service !== undefined && service !== null) return service
      } catch { /* fall back to direct property access */ }
    }
    try { return this.ctx?.userQuestions } catch { return undefined }
  }

  recordMismatch(detail) {
    this.mismatches.push({ ...detail, at: Date.now() })
    try {
      this.adapter?.emitCanonical?.('driver.raw', {
        nativeType: 'question-bridge.mismatch',
        native: { runtime: 'opencode', type: 'question-bridge.mismatch', raw: detail },
      })
    } catch { /* diagnostics are contained */ }
  }

  async handleQuestionRequired(canonical) {
    if (this.disposed) return undefined
    const payload = canonical?.payload ?? {}
    const formId = payload.requestId
    if (typeof formId !== 'string' || formId.length === 0) return undefined
    if (this.manager.getByNativeRequestId(formId) !== undefined) return undefined
    const rawForm = canonical?.native?.raw?.data?.form ?? canonical?.native?.raw?.form ?? canonical?.form
    const fields = rawForm?.fields ?? payload.questions
    const dshQuestions = (rawForm !== undefined && Array.isArray(rawForm.fields))
      ? mapOpenCodeFormFields(rawForm.fields)
      : (canonicalQuestionItems(payload.questions) ?? mapOpenCodeFormFields(fields))
    if (dshQuestions === undefined) {
      await this.client?.cancelForm?.(this.nativeSessionId, formId, OPENCODE_FORM_UNSUPPORTED_MESSAGE).catch(() => {})
      this.recordMismatch({ formId, reason: 'UNSUPPORTED_FORM_FIELD' })
      return undefined
    }
    const service = this._service()
    if (service === undefined || typeof service.ask !== 'function') {
      await this.client?.cancelForm?.(this.nativeSessionId, formId, 'USER_QUESTIONS_UNAVAILABLE').catch(() => {})
      this.recordMismatch({ formId, reason: 'USER_QUESTIONS_UNAVAILABLE' })
      return undefined
    }
    const entry = this.manager.create({
      interactionId: randomUUID(),
      dshSessionId: this.dshSessionId,
      nativeSessionId: this.nativeSessionId,
      nativeRequestId: formId,
      interactionType: 'question',
      title: rawForm?.title,
      dshQuestions,
    })
    const promise = this._drive(entry)
    this.inFlight.set(entry.interactionId, promise)
    void promise.finally(() => this.inFlight.delete(entry.interactionId))
    return promise
  }

  async _drive(entry) {
    try {
      this.manager.transition(entry.interactionId, 'awaiting_dsh')
      const result = await this._service().ask({
        agent: this.facade,
        questions: entry.dshQuestions,
        signal: entry.controller.signal,
      })
      if (!ACTIVE_INTERACTION_STATUSES.includes(entry.status)) return
      const items = Array.isArray(result?.answers) ? result.answers : []
      const openCodeAnswer = mapDshAnswerToOpenCode(items, entry.dshQuestions)
      this.manager.transition(entry.interactionId, 'responding', { openCodeAnswer, dshAnswer: { answers: items } })
      await this.client.replyForm(this.nativeSessionId, entry.nativeRequestId, openCodeAnswer)
      this.manager.settle(entry.interactionId, 'answered', { openCodeAnswer, dshAnswer: { answers: items } })
      this.adapter?.emitCanonical?.('user.question.answered', {
        requestId: entry.nativeRequestId,
        answers: { answers: items.map((item, index) => ({
          id: item.id ?? entry.dshQuestions[index]?.id,
          selected: Array.isArray(item.selected) ? item.selected : [],
          ...(typeof item.custom === 'string' ? { custom: item.custom } : {}),
        })) },
      })
      return openCodeAnswer
    } catch (error) {
      const entryNow = this.manager.get(entry.interactionId)
      if (entryNow && ACTIVE_INTERACTION_STATUSES.includes(entryNow.status)) {
        try { await this.client.cancelForm(this.nativeSessionId, entry.nativeRequestId, 'CANCELLED') } catch { /* ignore */ }
        this.manager.settle(entry.interactionId, 'cancelled', { error: String(error?.message ?? error) })
      }
      if (entryNow?.status !== 'timed_out') this.recordMismatch({ formId: entry.nativeRequestId, reason: 'QUESTION_FAILED', message: String(error?.message ?? error) })
      return undefined
    }
  }

  async _expire(entry) {
    this.recordMismatch({ formId: entry.nativeRequestId, reason: 'QUESTION_TIMEOUT' })
    try { await this.client.cancelForm(this.nativeSessionId, entry.nativeRequestId, OPENCODE_FORM_TIMEOUT_MESSAGE) } catch { /* ignore */ }
    this.manager.settle(entry.interactionId, 'timed_out', undefined)
  }

  async settleAll(status = 'cancelled', detail = {}) {
    const entries = this.manager.active()
    for (const entry of entries) {
      try { entry.controller.abort() } catch { /* ignore */ }
      this.manager.settle(entry.interactionId, status, detail)
      try { await this.client?.cancelForm?.(this.nativeSessionId, entry.nativeRequestId, 'CANCELLED') } catch { /* ignore */ }
    }
    return entries
  }

  async dispose() {
    if (this.disposed) return
    this.disposed = true
    await this.settleAll('cancelled', { disposed: true })
  }
}
