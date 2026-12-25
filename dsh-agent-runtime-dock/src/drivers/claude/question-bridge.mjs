/**
 * B3 Claude Question Bridge: intercept built-in AskUserQuestion via canUseTool,
 * ask DSH through the shared ctx.userQuestions bridge, and write answers back
 * to the SDK as { behavior: 'allow', updatedInput: { answers } }.
 *
 * Blocking mode only: DSH owns the single question UI; Claude's native
 * AskUserQuestion surface never opens because canUseTool resolves the call.
 */

import { randomUUID } from 'node:crypto'
import { createQuestionBridge, normalizeQuestionAnswer } from '../../runtime/question-bridge.mjs'
import { claudeError, redactClaudeText } from './errors.mjs'

export const CLAUDE_ASK_USER_QUESTION_TOOL = 'AskUserQuestion'

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function toCanonicalQuestions(input) {
  const raw = Array.isArray(input?.questions) ? input.questions : []
  if (raw.length === 0 || raw.length > 4) return undefined
  return raw.map((item, index) => {
    if (!isPlainObject(item) || typeof item.question !== 'string' || item.question.length === 0) return undefined
    const options = Array.isArray(item.options) ? item.options : []
    if (options.length < 2 || options.length > 4) return undefined
    if (options.some((option) => !isPlainObject(option) || typeof option.label !== 'string' || option.label.length === 0)) {
      return undefined
    }
    return {
      id: typeof item.id === 'string' && item.id.length > 0 ? item.id : `q_${index}`,
      question: item.question,
      ...(typeof item.header === 'string' && item.header.length > 0 ? { header: item.header } : {}),
      ...(typeof item.description === 'string' && item.description.length > 0 ? { detail: item.description } : {}),
      options: options.map((option) => ({
        label: option.label,
        ...(typeof option.description === 'string' ? { description: option.description } : {}),
      })),
      multiSelect: item.multiSelect === true,
    }
  })
}

/** Map DSH normalized answers back to the SDK AskUserQuestion answers map. */
export function mapClaudeQuestionAnswers(answers, questions) {
  const normalized = normalizeQuestionAnswer({ answers }, questions)
  const byId = new Map(questions.map((q, index) => [q.id, q]))
  const sdkAnswers = {}
  for (const entry of normalized) {
    const question = byId.get(entry.id)
    const key = question?.question ?? entry.id
    const selected = Array.isArray(entry.selected) ? entry.selected : []
    const custom = typeof entry.custom === 'string' && entry.custom.length > 0 ? entry.custom : undefined
    sdkAnswers[key] = custom ?? selected.join(', ')
  }
  return sdkAnswers
}

/**
 * Map a failed DSH question ask to a stable internal reason.
 * Uses DSH error codes first, then the outcome recorded by the shared bridge
 * (timeout/cancelled), then falls back to a generic failure.
 */
export function classifyClaudeQuestionFailure(error) {
  const code = typeof error?.code === 'string' ? error.code : undefined
  const outcome = error?.questionOutcome
  // A local timer that already settled the question as timeout wins over the
  // ASK_ABORTED the subsequent controller abort causes inside DSH.
  if (outcome === 'timeout' || code === 'ASK_TIMED_OUT') return 'timeout'
  if (code === 'NO_PROVIDER') return 'unavailable'
  if (code === 'BAD_ANSWER' || code === 'BAD_INTENT' || code === 'EMPTY_QUESTIONS' || code === 'BAD_TIMEOUT') return 'invalid'
  if (code === 'ASK_ABORTED' || outcome === 'cancelled') return 'cancelled'
  return 'failed'
}

export function claudeQuestionDenyMessage(reason) {
  switch (reason) {
    case 'timeout': return 'DSH user question timed out'
    case 'cancelled': return 'DSH user question was cancelled'
    case 'unavailable': return 'DSH user question service is unavailable'
    case 'invalid': return 'DSH user question request is invalid'
    case 'pending-unsupported': return 'Timed question waits are not supported by the Claude Question Bridge'
    default: return 'DSH user question failed'
  }
}

export class ClaudeQuestionBridge {
  constructor(options = {}) {
    this.ctx = options.ctx
    this.agent = options.agent
    this.adapter = options.adapter
    this.dshSessionId = options.dshSessionId
    this.timeoutMs = options.timeoutMs ?? 60_000
    this.disposed = false
    this.correlations = new Map()
    this.inFlight = new Map()
    this.bridge = createQuestionBridge({
      ctx: options.ctx,
      agent: options.agent,
      defaultTimeoutMs: this.timeoutMs,
      askTimed: false,
      emit: (canonical) => this._emit(canonical),
    })
  }

  _emit(canonical) {
    try {
      this.adapter?.emitCanonical?.(canonical.type, canonical.payload, {
        runtime: 'claude-code',
        type: canonical.type === 'user.question.required' ? 'ask_user_question.required' : 'ask_user_question.answered',
      })
    } catch { /* containment */ }
  }

  /**
   * SDK canUseTool handler for AskUserQuestion. Always returns a PermissionResult.
   * Correlation preserves questionId, callId, requestId and nativeRequestId.
   */
  async ask(input, toolOptions = {}) {
    if (this.disposed) return { behavior: 'deny', message: 'Claude runtime is disposed' }
    const questions = toCanonicalQuestions(input)
    if (questions === undefined) {
      return { behavior: 'deny', message: 'AskUserQuestion input is outside the DSH shape whitelist' }
    }
    const callId = typeof toolOptions.toolUseID === 'string' && toolOptions.toolUseID.length > 0
      ? toolOptions.toolUseID
      : undefined
    const nativeRequestId = typeof toolOptions.requestId === 'string' && toolOptions.requestId.length > 0
      ? toolOptions.requestId
      : callId ?? randomUUID()
    const duplicate = this.inFlight.get(nativeRequestId)
    if (duplicate !== undefined) return duplicate
    const requestId = randomUUID()
    const promise = this._drive({ requestId, nativeRequestId, callId, questions, input, toolOptions })
    this.inFlight.set(nativeRequestId, promise)
    this.correlations.set(requestId, { requestId, nativeRequestId, callId, questionIds: questions.map((q) => q.id) })
    try {
      return await promise
    } finally {
      if (this.inFlight.get(nativeRequestId) === promise) this.inFlight.delete(nativeRequestId)
      this.correlations.delete(requestId)
    }
  }

  async _drive(request) {
    const { questions, input, toolOptions, callId, requestId, nativeRequestId } = request
    try {
      const result = await this.bridge.ask({
        requestId,
        callId,
        questions,
        timeoutMs: this.timeoutMs,
      })
      if (result?.pending === true) {
        const reason = 'pending-unsupported'
        const message = claudeQuestionDenyMessage(reason)
        this._recordRejection(requestId, callId, reason, message)
        return { behavior: 'deny', message }
      }
      const answers = mapClaudeQuestionAnswers(result?.answers, questions)
      return {
        behavior: 'allow',
        updatedInput: { ...input, answers },
        ...(callId === undefined ? {} : { toolUseID: callId }),
      }
    } catch (error) {
      const reason = classifyClaudeQuestionFailure(error)
      const message = redactClaudeText(String(error?.message ?? error))
      this._recordRejection(requestId, callId, reason, message)
      return {
        behavior: 'deny',
        message: claudeQuestionDenyMessage(reason) + ': ' + message,
      }
    }
  }

  /** Observable rejection: canonical driver.raw diagnostic carrying the reason. */
  _recordRejection(requestId, callId, reason, message) {
    try {
      this.adapter?.emitCanonical?.('driver.raw', { nativeType: 'ask_user_question.rejected' }, {
        runtime: 'claude-code',
        type: 'ask_user_question.rejected',
        id: requestId,
        raw: { requestId, ...(callId === undefined ? {} : { callId }), reason, message },
      })
    } catch { /* diagnostics are contained */ }
  }

  settleAll(status = 'cancelled') {
    return this.bridge.cancelAll(status)
  }

  snapshot() {
    return {
      active: this.bridge.active().map((entry) => ({
        requestId: entry.requestId,
        callId: entry.callId,
        questionIds: entry.questions.map((q) => q.id),
        settled: entry.settled,
      })),
      inFlight: this.inFlight.size,
      correlations: [...this.correlations.values()],
      questionModes: 'blocking',
    }
  }

  dispose() {
    if (this.disposed) return Promise.resolve()
    this.disposed = true
    this.settleAll('cancelled')
    return Promise.resolve()
  }
}
