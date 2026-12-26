/**
 * S2 hardened Provider Request Seam (RFC §7.3.4).
 *
 * Reuses the S1 pure compatibility adapter rules read-only and adds the S2
 * contract guarantees:
 * - each model request gets a fresh in-memory view (never cached/reused);
 * - the outer frozen loop request and Native Session History are never mutated;
 * - only LOOP-marked requests for the target session are adapted; other
 *   sessions and unmarked requests pass through with next();
 * - the re-dispatched request is a new unmarked object carrying identical
 *   non-message call configuration;
 * - any initialization error, adapter throw, or invalid adapter result fails
 *   closed with HANDOFF_HISTORY_INCOMPATIBLE; raw history is never sent.
 */

import { createHash } from 'node:crypto'
import { inspectAndAdapt } from '../s1-native-history-restore/compat-adapter-spike.mjs'

export const HANDOFF_HISTORY_INCOMPATIBLE = 'HANDOFF_HISTORY_INCOMPATIBLE'

export class HandoffHistoryIncompatibleError extends Error {
  constructor(message, options = {}) {
    super(`${HANDOFF_HISTORY_INCOMPATIBLE}: ${message}`)
    this.name = 'HandoffHistoryIncompatibleError'
    this.code = HANDOFF_HISTORY_INCOMPATIBLE
    if (options.cause !== undefined) this.cause = options.cause
  }
}

export function stableStringify(value) {
  if (value === undefined) return 'undefined'
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'function') return `[fn:${value.name || 'anonymous'}]`
    if (typeof value === 'bigint') return `${value.toString()}n`
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  const keys = Object.keys(value).sort()
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`
}

export function sha256Stable(value) {
  return `sha256:${createHash('sha256').update(stableStringify(value)).digest('hex')}`
}

export function requestConfigSnapshot(options) {
  if (options === null || typeof options !== 'object') return {}
  const snapshot = {}
  for (const key of Object.keys(options)) {
    if (key === 'messages') continue
    snapshot[key] = options[key]
  }
  return snapshot
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function validateAdaptedResult(result, expectedCount) {
  if (!isPlainObject(result)) return 'adapter result is not an object'
  if (!Array.isArray(result.messages)) return 'adapter result.messages is not an array'
  if (result.messages.length !== expectedCount) {
    return `adapter changed message count (${expectedCount} -> ${result.messages.length})`
  }
  for (let index = 0; index < result.messages.length; index += 1) {
    const message = result.messages[index]
    if (!isPlainObject(message) || typeof message.role !== 'string' || !Array.isArray(message.content) || message.content.length === 0) {
      return `adapter produced malformed message at index ${index}`
    }
  }
  if (!isPlainObject(result.stats)) return 'adapter result.stats is missing'
  return null
}

/**
 * Build a hardened adapter wrapper around a pure adapter function.
 * `initialize` runs once and may validate/replace the target profile; a throw
 * leaves the adapter permanently fail-closed.
 */
export function createHardenedAdapter({
  adapter = inspectAndAdapt,
  targetProfile = {},
  initialize,
} = {}) {
  const state = {
    ready: false,
    initError: null,
    targetProfile: null,
    targetProfileDigest: null,
    calls: 0,
    successes: 0,
    failures: 0,
    errors: [],
  }
  try {
    if (typeof adapter !== 'function') throw new TypeError('adapter must be a function')
    if (!isPlainObject(targetProfile)) throw new TypeError('targetProfile must be an object')
    let profile = { ...targetProfile }
    if (initialize !== undefined) {
      if (typeof initialize !== 'function') throw new TypeError('initialize must be a function')
      const initialized = initialize({ ...profile })
      if (initialized === false) throw new Error('adapter initialization returned false')
      if (isPlainObject(initialized)) profile = { ...initialized }
    }
    state.targetProfile = Object.freeze(profile)
    state.targetProfileDigest = sha256Stable(profile)
    state.ready = true
  } catch (error) {
    state.initError = {
      code: HANDOFF_HISTORY_INCOMPATIBLE,
      message: String(error?.message ?? error).slice(0, 300),
    }
  }

  const fail = (phase, message, cause) => {
    state.failures += 1
    const entry = { phase, code: HANDOFF_HISTORY_INCOMPATIBLE, message: String(message).slice(0, 300) }
    state.errors.push(entry)
    return new HandoffHistoryIncompatibleError(entry.message, { cause })
  }

  return {
    state,
    get ready() {
      return state.ready
    },
    adapt(messages) {
      if (!state.ready) {
        throw new HandoffHistoryIncompatibleError(`adapter initialization failed: ${state.initError?.message ?? 'unknown'}`)
      }
      if (!Array.isArray(messages)) throw fail('runtime', 'adapter input messages is not an array')
      state.calls += 1
      let result
      try {
        result = adapter(messages, state.targetProfile)
      } catch (error) {
        if (error?.code === HANDOFF_HISTORY_INCOMPATIBLE) throw error
        throw fail('runtime', `adapter threw: ${String(error?.message ?? error)}`, error)
      }
      const invalid = validateAdaptedResult(result, messages.length)
      if (invalid !== null) throw fail('runtime', invalid)
      state.successes += 1
      return result
    },
  }
}

/**
 * Contract-level preparation decision (mirrors the RFC §7.3.4 flow):
 * fast path -> allowed without seam; incompatible history -> requires an
 * available + ready seam, otherwise HANDOFF_HISTORY_INCOMPATIBLE.
 */
export function evaluateRequestPreparation({
  messages,
  targetProfile = {},
  seamAvailable = false,
  seamReady = true,
  adapter = inspectAndAdapt,
  initialize,
} = {}) {
  const hardened = createHardenedAdapter({ adapter, targetProfile, initialize })
  if (!hardened.ready) {
    return {
      allowed: false,
      code: HANDOFF_HISTORY_INCOMPATIBLE,
      reason: 'adapter-initialization-failed',
      seamRequired: true,
      adapted: false,
      inspection: null,
      initError: hardened.state.initError,
    }
  }
  let inspection
  try {
    inspection = hardened.adapt(messages)
  } catch (error) {
    return {
      allowed: false,
      code: HANDOFF_HISTORY_INCOMPATIBLE,
      reason: 'adapter-failed',
      seamRequired: true,
      adapted: false,
      inspection: null,
      error: { code: error?.code ?? 'ADAPTER_ERROR', message: String(error?.message ?? error).slice(0, 300) },
    }
  }
  const stats = inspection.stats
  if (stats.adapted !== true) {
    return {
      allowed: true,
      code: null,
      reason: 'fast-path',
      seamRequired: false,
      adapted: false,
      inspection,
    }
  }
  if (!seamAvailable || !seamReady) {
    return {
      allowed: false,
      code: HANDOFF_HISTORY_INCOMPATIBLE,
      reason: !seamAvailable ? 'seam-unavailable' : 'seam-not-ready',
      seamRequired: true,
      adapted: false,
      inspection,
    }
  }
  return {
    allowed: true,
    code: null,
    reason: 'seam-available',
    seamRequired: true,
    adapted: false,
    inspection,
  }
}

/**
 * Register a hardened per-session request-view seam on a real DSH host.
 *
 * The listener is registered even when initialization fails, so a failed seam
 * fails closed for its target session instead of silently bypassing to raw
 * history.
 */
export function createRequestSeamS2(host, {
  sessionId,
  targetProfile = {},
  adapter = inspectAndAdapt,
  initialize,
  maxErrorsRecorded = 20,
} = {}) {
  const D = host.state.modules
  if (!isPlainObject(host?.state?.modules) || typeof host.ctx?.on !== 'function') {
    throw new TypeError('createRequestSeamS2 requires a real DSH host handle')
  }
  const targetSession = typeof sessionId === 'string' && sessionId.length > 0 ? sessionId : null
  const state = {
    targetSessionId: targetSession,
    ready: false,
    failed: false,
    initError: null,
    targetProfileDigest: null,
    adapterCalls: 0,
    observations: [],
    adaptations: [],
    passthroughs: [],
    errors: [],
    dispatched: [],
  }

  let hardened = null
  if (targetSession === null) {
    state.failed = true
    state.initError = { code: HANDOFF_HISTORY_INCOMPATIBLE, message: 'target sessionId is required' }
  } else {
    try {
      hardened = createHardenedAdapter({ adapter, targetProfile, initialize })
      if (!hardened.ready) {
        state.failed = true
        state.initError = hardened.state.initError
      } else {
        state.ready = true
        state.targetProfileDigest = hardened.state.targetProfileDigest
      }
    } catch (error) {
      state.failed = true
      state.initError = { code: HANDOFF_HISTORY_INCOMPATIBLE, message: String(error?.message ?? error).slice(0, 300) }
    }
  }

  const recordError = (entry) => {
    if (state.errors.length < maxErrorsRecorded) state.errors.push(entry)
  }

  let inDispatch = false

  const dispose = host.ctx.on('llm/stream', (options, next) => {
    const isLoop = D.isAgentLoopRequest(options) === true
    const requestSession = options?.sessionId === undefined ? null : String(options.sessionId)
    const observation = {
      isAgentLoopRequest: isLoop,
      sessionId: requestSession,
      targetSessionId: state.targetSessionId,
      messageCount: Array.isArray(options?.messages) ? options.messages.length : -1,
      optionsFrozen: Object.isFrozen(options),
      messagesFrozen: Object.isFrozen(options?.messages),
      adapterReady: state.ready,
    }
    state.observations.push(observation)

    const applies = isLoop && state.targetSessionId !== null && requestSession === state.targetSessionId
    if (!applies) {
      state.passthroughs.push({
        isAgentLoopRequest: isLoop,
        sessionId: requestSession,
        messageCount: observation.messageCount,
      })
      return next()
    }

    if (!state.ready || state.failed || hardened === null) {
      const error = new HandoffHistoryIncompatibleError(
        `adapter initialization failed for session ${state.targetSessionId}`,
      )
      recordError({ phase: 'init', code: error.code, message: error.message })
      throw error
    }

    if (inDispatch) {
      const error = new HandoffHistoryIncompatibleError('recursive request-view re-dispatch detected')
      recordError({ phase: 'recursion', code: error.code, message: error.message })
      throw error
    }

    try {
      const originalMessages = options.messages
      const originalDigest = sha256Stable(originalMessages)
      const outerConfigDigest = sha256Stable(requestConfigSnapshot(options))
      const adapted = hardened.adapt(originalMessages)
      state.adapterCalls += 1

      const adaptedMessages = adapted.messages
      const adaptedDigest = sha256Stable(adaptedMessages)

      const adaptedRequest = Object.freeze({
        ...options,
        messages: Object.freeze(adaptedMessages),
      })

      // The outer loop request must be unchanged after adaptation.
      if (sha256Stable(originalMessages) !== originalDigest) {
        throw new HandoffHistoryIncompatibleError('adapter mutated the outer request messages')
      }
      if (adaptedMessages === originalMessages) {
        throw new HandoffHistoryIncompatibleError('adapter returned the outer messages array instead of a new view')
      }
      const innerConfigDigest = sha256Stable(requestConfigSnapshot(adaptedRequest))
      if (innerConfigDigest !== outerConfigDigest) {
        throw new HandoffHistoryIncompatibleError('re-dispatched request configuration differs from the outer loop request')
      }
      if (adaptedRequest.provider !== options.provider || adaptedRequest.model !== options.model
        || String(adaptedRequest.sessionId) !== String(options.sessionId)) {
        throw new HandoffHistoryIncompatibleError('re-dispatched provider/model/sessionId differs from the outer loop request')
      }

      const adaptationRecord = {
        outerRequest: options,
        adaptedRequest,
        stats: adapted.stats,
        originalDigest,
        adaptedDigest,
        configDigest: outerConfigDigest,
        outerMessageCount: originalMessages.length,
        adaptedMessageCount: adaptedMessages.length,
        outerIsAgentLoopRequest: D.isAgentLoopRequest(options) === true,
        innerIsAgentLoopRequest: D.isAgentLoopRequest(adaptedRequest) === true,
        outerFrozen: Object.isFrozen(options),
        innerFrozen: Object.isFrozen(adaptedRequest),
      }
      state.adaptations.push(adaptationRecord)
      state.dispatched.push(adaptedRequest)

      inDispatch = true
      try {
        // Re-enter the public LLM stream API with a NEW unmarked request object.
        return host.ctx.llm.stream(adaptedRequest)
      } finally {
        inDispatch = false
      }
    } catch (error) {
      const wrapped = error?.code === HANDOFF_HISTORY_INCOMPATIBLE
        ? error
        : new HandoffHistoryIncompatibleError(
          `request-view adaptation failed: ${String(error?.message ?? error)}`,
          { cause: error },
        )
      recordError({ phase: 'request', code: wrapped.code, message: wrapped.message })
      throw wrapped
    }
  })

  return {
    state,
    dispose,
    get ready() {
      return state.ready
    },
    summary() {
      return {
        targetSessionId: state.targetSessionId,
        ready: state.ready,
        failed: state.failed,
        initError: state.initError,
        targetProfileDigest: state.targetProfileDigest,
        adapterCalls: state.adapterCalls,
        adaptationCount: state.adaptations.length,
        observations: state.observations.map((entry) => ({ ...entry })),
        passthroughs: state.passthroughs.map((entry) => ({ ...entry })),
        adaptations: state.adaptations.map((entry) => ({
          originalDigest: entry.originalDigest,
          adaptedDigest: entry.adaptedDigest,
          configDigest: entry.configDigest,
          outerMessageCount: entry.outerMessageCount,
          adaptedMessageCount: entry.adaptedMessageCount,
          outerIsAgentLoopRequest: entry.outerIsAgentLoopRequest,
          innerIsAgentLoopRequest: entry.innerIsAgentLoopRequest,
          outerFrozen: entry.outerFrozen,
          innerFrozen: entry.innerFrozen,
          stats: {
            ...entry.stats,
            degradedCallIds: Array.isArray(entry.stats.degradedCallIds) ? [...entry.stats.degradedCallIds] : [],
          },
        })),
        errors: state.errors.map((entry) => ({ ...entry })),
      }
    },
  }
}
