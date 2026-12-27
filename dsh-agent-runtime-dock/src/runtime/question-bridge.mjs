/**
 * C2 Question Bridge: canonical Agent question -> DSH ctx.userQuestions ->
 * Driver native answer writeback, with stable ID correlation, timeout, cancel,
 * and concurrency isolation through PendingInteractionManager.
 */

import { randomUUID } from 'node:crypto'
import { DriverCapabilityUnsupportedError } from '../errors.mjs'

export function normalizeQuestionRequest(request = {}) {
  const questions = Array.isArray(request.questions) ? request.questions : []
  if (questions.length === 0) {
    throw new TypeError('Question request requires at least one question')
  }
  return questions.map((q, index) => ({
    id: String(q.id ?? `q_${index}`),
    question: String(q.question ?? ''),
    ...(q.header === undefined ? {} : { header: String(q.header) }),
    ...(q.detail === undefined ? {} : { detail: String(q.detail) }),
    ...(Array.isArray(q.options) ? { options: q.options.map((o) => ({
      label: String(o.label), ...(o.description === undefined ? {} : { description: String(o.description) }),
    })) } : {}),
    ...(q.multiSelect === undefined ? {} : { multiSelect: Boolean(q.multiSelect) }),
    ...(q.intent === undefined ? {} : { intent: q.intent }),
  }))
}

export function normalizeQuestionAnswer(answer, questions) {
  const answers = Array.isArray(answer?.answers) ? answer.answers : []
  const byId = new Map()
  for (const item of answers) {
    if (!item || typeof item.id !== 'string') continue
    const selected = Array.isArray(item.selected) ? item.selected.map(String) : []
    const custom = typeof item.custom === 'string' && item.custom.length > 0 ? item.custom : undefined
    byId.set(item.id, { id: item.id, selected, ...(custom === undefined ? {} : { custom }) })
  }
  return questions.map((q) => byId.get(q.id) ?? { id: q.id, selected: [] })
}

/**
 * Resolve the host userQuestions service without requiring it in the plugin's
 * inject list. Reading `ctx.userQuestions` through the Cordis proxy fails with
 * "cannot get property ... without inject"; `ctx.get()` is the unchecked,
 * inject-free service accessor (same pattern as attachment reads).
 */
function resolveUserQuestions(ctx) {
  if (ctx === null || ctx === undefined) return undefined
  if (typeof ctx.get === 'function') {
    try {
      const service = ctx.get('userQuestions')
      if (service !== undefined && service !== null) return service
    } catch { /* fall back to direct property access */ }
  }
  try { return ctx.userQuestions } catch { return undefined }
}

export function createQuestionBridge(options = {}) {
  const { ctx, agent, defaultTimeoutMs, askTimed = false, emit } = options
  const pending = new Map()
  const settle = (requestId, outcome, value) => {
    const entry = pending.get(requestId)
    if (!entry || entry.settled) return undefined
    entry.settled = true
    entry.outcome = outcome
    pending.delete(requestId)
    clearTimeout(entry.timer)
    entry.controller.abort()
    emit?.({ type: 'user.question.answered', payload: { requestId, answers: outcome === 'answered' ? value?.answers ?? {} : {}, outcome } })
    return { entry, outcome, value }
  }
  const cancelAll = (reason = 'cancelled') => {
    const ids = [...pending.keys()]
    return ids.map((id) => settle(id, reason, undefined)).filter(Boolean)
  }
  return {
    async ask(request = {}) {
      const service = resolveUserQuestions(ctx)
      if (service === undefined || typeof service.ask !== 'function') {
        throw new DriverCapabilityUnsupportedError('Host userQuestions service is unavailable')
      }
      const questions = normalizeQuestionRequest(request)
      const requestId = request.requestId ?? randomUUID()
      const controller = new AbortController()
      const timeoutMs = request.timeoutMs ?? defaultTimeoutMs
      const entry = { requestId, questions, callId: request.callId, controller, settled: false, timer: undefined }
      pending.set(requestId, entry)
      if (timeoutMs > 0) {
        entry.timer = setTimeout(() => settle(requestId, 'timeout', undefined), timeoutMs)
        entry.timer.unref?.()
      }
      emit?.({ type: 'user.question.required', payload: { requestId, questions, ...(request.callId ? { callId: request.callId } : {}) } })
      const payload = { agent, questions, signal: controller.signal }
      if (askTimed && typeof service.askTimed === 'function') {
        payload.timeoutMs = timeoutMs
      } else if (typeof request.callId === 'string' && request.callId.length > 0) {
        // DSH 0.4: key the Client card by the tool call so it renders in the
        // composer and can be reopened from the tool row. Our local timer still
        // enforces timeoutMs through the abort signal (the Host union does not
        // allow `wait` together with `timeoutMs`).
        payload.wait = { callId: request.callId }
      } else if (timeoutMs > 0) {
        payload.timeoutMs = timeoutMs
      }
      try {
        const result = await (askTimed && typeof service.askTimed === 'function' ? service.askTimed(payload) : service.ask(payload))
        if (result?.pending === true) {
          settle(requestId, 'continued', result)
          return result
        }
        const answers = normalizeQuestionAnswer(result, questions)
        settle(requestId, 'answered', { answers })
        return { answers }
      } catch (error) {
        settle(requestId, 'cancelled', undefined)
        if (error !== null && typeof error === 'object' && error.questionOutcome === undefined) {
          try { error.questionOutcome = entry.outcome ?? 'cancelled' } catch { /* frozen error object */ }
        }
        throw error
      }
    },
    settle,
    cancelAll,
    active(dshSessionId) {
      return [...pending.values()].filter((e) => !e.settled && (dshSessionId === undefined || e.dshSessionId === dshSessionId))
    },
  }
}
