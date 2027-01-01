/**
 * ACP native update -> canonical event -> DSH projection orchestration.
 * Reuses the generic DSH projection implementation shared with the OpenCode
 * driver, parameterized with ACP-specific ignorable plugin record types.
 */

import { normalizeCanonicalEvent, validateCanonicalEvent } from '../../protocol.mjs'
import { DshEventProjection } from '../opencode/event-adapter.mjs'
import { mapAcpUpdate, acpNativeRef } from './updates.mjs'

export const ACP_RAW_RECORD_TYPE = 'plugin:agent-driver/acp-raw'
export const ACP_TOOL_RECORD_TYPE = 'plugin:agent-driver/acp-tool'
export const ACP_LIFECYCLE_RECORD_TYPE = 'plugin:agent-driver/acp-lifecycle'
export const ACP_CONTROL_RECORD_TYPE = 'plugin:agent-driver/control'
export const ACP_QUESTION_RECORD_TYPE = 'plugin:agent-driver/question'

function redactString(value, secrets) {
  let text = value
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length >= 4) text = text.split(secret).join('[REDACTED]')
  }
  return text.replace(/\b(sk-[A-Za-z0-9_-]{8,}|Bearer\s+[A-Za-z0-9._~+/=-]{12,})\b/g, '[REDACTED]')
}

function redactValue(value, secrets, depth = 0, seen = new Set()) {
  if (typeof value === 'string') return redactString(value, secrets)
  if (value === null || typeof value !== 'object') return value
  if (depth > 12 || seen.has(value)) return '[Circular]'
  seen.add(value)
  if (Array.isArray(value)) {
    const out = value.map((item) => redactValue(item, secrets, depth + 1, seen))
    seen.delete(value)
    return out
  }
  const out = {}
  for (const [key, item] of Object.entries(value)) out[key] = redactValue(item, secrets, depth + 1, seen)
  seen.delete(value)
  return out
}

export const ACP_RECORD_TYPES = Object.freeze({
  raw: ACP_RAW_RECORD_TYPE,
  tool: ACP_TOOL_RECORD_TYPE,
  lifecycle: ACP_LIFECYCLE_RECORD_TYPE,
  control: ACP_CONTROL_RECORD_TYPE,
  question: ACP_QUESTION_RECORD_TYPE,
})

export class AcpEventAdapter {
  constructor(options) {
    this.sessionId = options.sessionId
    this.driverId = options.driverId
    this.nativeSessionId = options.nativeSessionId ?? null
    this.projection = options.projection
    this.onCanonical = options.onCanonical
    this.secrets = Array.isArray(options.secrets) ? options.secrets : []
    this.seq = 0
    this.canonicalEvents = []
    this.invalidCanonicalEvents = []
    this.state = {
      turn: 0,
      step: 1,
      messageId: null,
      reasoningId: null,
      interrupted: false,
      cancelReason: undefined,
      toolCalls: new Map(),
      stopReason: undefined,
    }
  }

  beginTurn(turn, options = {}) {
    this.state.turn = turn
    this.state.step = 1
    this.state.messageId = options.messageId ?? null
    this.state.reasoningId = options.reasoningId ?? null
    this.state.interrupted = false
    this.state.cancelReason = undefined
    this.state.toolCalls = new Map()
    this.state.stopReason = undefined
  }

  beginStep() {
    this.state.step += 1
    this.state.messageId = `acp_msg_${this.state.turn}_${this.state.step}`
    this.state.reasoningId = `acp_reasoning_${this.state.turn}_${this.state.step}`
  }

  markInterrupted(cancelReason = { kind: 'user' }) {
    this.state.interrupted = true
    this.state.cancelReason = cancelReason
  }

  emitCanonical(type, payload, native) {
    const safePayload = redactValue(payload, this.secrets)
    const safeNative = native === undefined ? undefined : redactValue(native, this.secrets)
    const normalized = normalizeCanonicalEvent({ type, payload: safePayload, ...(safeNative === undefined ? {} : { native: safeNative }) }, {
      sessionId: this.sessionId,
      driverId: this.driverId,
      nativeSessionId: this.nativeSessionId,
      runtimeKind: 'acp',
      seq: this.seq++,
      ...(this.state.turn > 0 ? { turnId: String(this.state.turn) } : {}),
      step: this.state.step,
    })
    const validation = validateCanonicalEvent(normalized)
    if (!validation.ok) {
      this.invalidCanonicalEvents.push(validation)
      return undefined
    }
    this.canonicalEvents.push(normalized)
    this.projection?.apply(normalized)
    try { this.onCanonical?.(normalized) } catch { /* contained */ }
    return normalized
  }

  handleUpdate(params) {
    const inputs = mapAcpUpdate(params, this.state)
    const envelopes = []
    for (const rawInput of inputs) {
      const input = redactValue(rawInput, this.secrets)
      const native = input.native ?? acpNativeRef(params?.update)
      const normalized = normalizeCanonicalEvent({ ...input, native }, {
        sessionId: this.sessionId,
        driverId: this.driverId,
        nativeSessionId: this.nativeSessionId,
        runtimeKind: 'acp',
        seq: this.seq++,
        ...(this.state.turn > 0 ? { turnId: String(this.state.turn) } : {}),
        step: this.state.step,
      })
      const validation = validateCanonicalEvent(normalized)
      if (!validation.ok) {
        this.invalidCanonicalEvents.push(validation)
        continue
      }
      this.canonicalEvents.push(normalized)
      this.projection?.apply(normalized)
      envelopes.push(normalized)
      try { this.onCanonical?.(normalized) } catch { /* contained */ }
    }
    return envelopes
  }

  recordStopReason(stopReason) {
    this.state.stopReason = stopReason
  }

  snapshot() {
    return {
      turn: this.state.turn,
      step: this.state.step,
      interrupted: this.state.interrupted,
      stopReason: this.state.stopReason,
      canonicalCount: this.canonicalEvents.length,
      invalidCount: this.invalidCanonicalEvents.length,
    }
  }
}

export function createAcpProjection(options) {
  return new DshEventProjection({
    session: options.session,
    dispatch: options.dispatch,
    provider: options.provider ?? 'acp',
    model: options.model ?? 'unknown',
    recordTypes: ACP_RECORD_TYPES,
    secrets: options.secrets,
    appendRecord: options.appendRecord,
  })
}
