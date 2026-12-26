/**
 * S1 request-view seam investigation/prototype for DSH 0.3.0-rc.5.
 *
 * Finding (source + runtime evidence recorded in the S1 report):
 * - The Native loop builds a deep-frozen, process-marked request from
 *   `session.deriveMessages()` and dispatches it through the public
 *   `llm/stream` waterfall; the loop request cannot be mutated in place.
 * - `agent/pre-step` can only replace new admitted user messages (which would
 *   append them to the DSH log), and `agent/request` can only replace call
 *   configuration, not messages.
 * - The public `llm/stream` waterfall permits a listener to short-circuit and
 *   yield its own stream. A listener can therefore build a NEW in-memory
 *   request copy with adapted messages and dispatch it through the public
 *   `ctx.llm.stream(...)` API. No official package is modified/monkey-patched.
 *   Trade-off: this re-dispatches a hand-built request and therefore re-runs
 *   adapter model/config preparation; it is a prototype seam, not an in-place
 *   rewrite of the frozen loop request.
 */

import { createHash } from 'node:crypto'
import { inspectAndAdapt } from './compat-adapter-spike.mjs'

function digestJson(value) {
  return `sha256:${createHash('sha256').update(JSON.stringify(value)).digest('hex')}`
}

export const S1_REQUEST_SEAM_FINDING = Object.freeze({
  status: 'AVAILABLE',
  mechanism: 'public llm/stream waterfall short-circuit + public ctx.llm.stream() re-dispatch of a new in-memory request',
  directInPlaceRewriteHook: false,
  loopRequestFrozenAndMarked: true,
  publicDocsSayListenersReadNeverRewrite: true,
  requiresRedispatchOfNewRequest: true,
  officialPackageModified: false,
  monkeyPatchUsed: false,
  tradeoff: 're-dispatches a hand-built request, so adapter exact-model/config preparation runs again; caller must keep call configuration identical',
})

/**
 * Contract simulation for a future Phase 2 preparation check: a fast-path
 * history needs no seam; an incompatible history is allowed when the request
 * view seam is available, otherwise preparation must fail closed with
 * HANDOFF_HISTORY_INCOMPATIBLE (never silently drop/modify history).
 */
export function evaluateHistoryPreparation({ messages, targetProfile = {}, seamAvailable = false } = {}) {
  const inspection = inspectAndAdapt(messages, targetProfile)
  const incompatible = inspection.stats.adapted === true
  if (!incompatible) {
    return {
      allowed: true,
      code: null,
      seamRequired: false,
      adapted: false,
      stats: inspection.stats,
    }
  }
  if (seamAvailable) {
    return {
      allowed: true,
      code: null,
      seamRequired: true,
      adapted: false,
      stats: inspection.stats,
    }
  }
  return {
    allowed: false,
    code: 'HANDOFF_HISTORY_INCOMPATIBLE',
    seamRequired: true,
    adapted: false,
    stats: inspection.stats,
  }
}

/**
 * Register a per-session request-view seam backed by the public Cordis
 * `llm/stream` waterfall. Only LOOP-built requests for `sessionId` are adapted;
 * the hand-built adapted request re-enters `llm/stream` as an unmarked request
 * and reaches the provider adapter unchanged.
 */
export function createRequestSeam(host, { sessionId, targetProfile = {}, adapter = inspectAndAdapt } = {}) {
  const D = host.state.modules
  const state = {
    targetProfile: { ...targetProfile },
    observations: [],
    adaptations: [],
    dispatched: [],
    originalMessagesDigests: new Map(),
    errors: [],
  }

  const dispose = host.ctx.on('llm/stream', (options, next) => {
    const isLoop = D.isAgentLoopRequest(options)
    const observation = {
      isAgentLoopRequest: isLoop,
      sessionId: options.sessionId === undefined ? null : String(options.sessionId),
      messageCount: Array.isArray(options.messages) ? options.messages.length : -1,
      optionsFrozen: Object.isFrozen(options),
      messagesFrozen: Object.isFrozen(options.messages),
    }
    state.observations.push(observation)
    if (!isLoop) return next()
    if (options.sessionId === undefined || String(options.sessionId) !== String(sessionId)) return next()

    try {
      const originalDigest = digestJson(options.messages)
      if (!state.originalMessagesDigests.has(options)) {
        state.originalMessagesDigests.set(options, originalDigest)
      }
      const adapted = adapter(options.messages, state.targetProfile)
      const adaptedMessages = adapted.messages
      const adaptedRequest = Object.freeze({
        ...options,
        messages: Object.freeze(adaptedMessages),
      })
      state.adaptations.push({
        request: options,
        adaptedRequest,
        stats: adapted.stats,
        originalDigest,
        adaptedDigest: digestJson(adaptedMessages),
      })
      state.dispatched.push(adaptedRequest)
      // Re-enter the public LLM stream API with a NEW unmarked request object;
      // the listener above ignores it because isAgentLoopRequest(new) === false.
      return host.ctx.llm.stream(adaptedRequest)
    } catch (error) {
      state.errors.push({ message: String(error?.message ?? error), code: error?.code ?? null })
      throw error
    }
  })

  return {
    state,
    dispose,
    setTargetProfile(profile) {
      state.targetProfile = { ...profile }
    },
    summary() {
      return {
        observations: state.observations.map((entry) => ({ ...entry })),
        adaptationCount: state.adaptations.length,
        adaptations: state.adaptations.map((entry) => ({
          originalDigest: entry.originalDigest,
          adaptedDigest: entry.adaptedDigest,
          stats: {
            ...entry.stats,
            degradedCallIds: [...entry.stats.degradedCallIds],
          },
        })),
        errors: state.errors.map((entry) => ({ ...entry })),
      }
    },
  }
}
