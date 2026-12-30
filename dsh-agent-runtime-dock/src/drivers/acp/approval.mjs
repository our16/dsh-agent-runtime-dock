/**
 * ACP session/request_permission -> DSH ApprovalService adapter.
 *
 * DSH is the sole approval authority. ACP option kinds are only mapped to the
 * single closed DSH outcome: allowed-once selects an allow_once option; every
 * other result selects reject_once, or cancels when no matching option exists.
 * "allow_always" is never chosen on the user's behalf.
 */

const DEFAULT_TIMEOUT_MS = 60_000

function optionOfKind(options, kind) {
  if (!Array.isArray(options)) return undefined
  return options.find((option) => option !== null && typeof option === 'object' && option.kind === kind)
}

export function mapAcpPermissionOutcome(options, outcome) {
  if (outcome === 'allowed-once') {
    const allow = optionOfKind(options, 'allow_once')
    if (allow !== undefined && typeof allow.optionId === 'string' && allow.optionId.length > 0) {
      return { outcome: 'selected', optionId: allow.optionId }
    }
    return { outcome: 'cancelled' }
  }
  const reject = optionOfKind(options, 'reject_once')
  if (reject !== undefined && typeof reject.optionId === 'string' && reject.optionId.length > 0) {
    return { outcome: 'selected', optionId: reject.optionId }
  }
  return { outcome: 'cancelled' }
}

export class AcpApprovalBridge {
  constructor(options = {}) {
    this.approval = options.approval
    this.agent = options.agent
    this.dshSessionId = options.dshSessionId
    this.nativeSessionId = options.nativeSessionId
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
    this.permissionMode = options.permissionMode ?? 'inherit'
    this.inFlight = new Map()
    this.aborted = false
    this.audit = []
  }

  setAgent(agent) {
    this.agent = agent
  }

  async request(params, signal) {
    const options = Array.isArray(params?.options) ? params.options : []
    if (this.aborted || signal?.aborted) return { outcome: 'cancelled' }
    if (this.permissionMode === 'unattended') {
      this.audit.push({ kind: 'denied-unattended', sessionId: params?.sessionId, toolCallId: params?.toolCall?.toolCallId })
      return { outcome: 'cancelled' }
    }
    if (this.approval === undefined || typeof this.approval.request !== 'function') {
      this.audit.push({ kind: 'approval-unavailable', sessionId: params?.sessionId })
      return { outcome: 'cancelled' }
    }
    const tool = params?.toolCall !== null && typeof params?.toolCall === 'object' ? params.toolCall : {}
    const toolName = typeof tool.title === 'string' && tool.title.length > 0
      ? tool.title
      : (typeof tool.kind === 'string' && tool.kind.length > 0 ? tool.kind : 'acp_tool')
    const callId = typeof tool.toolCallId === 'string' && tool.toolCallId.length > 0 ? tool.toolCallId : undefined
    const reason = typeof tool.title === 'string' && tool.title.length > 0 ? tool.title.slice(0, 1000) : undefined
    const controller = new AbortController()
    const key = callId ?? `${this.dshSessionId}:${Math.random().toString(36).slice(2)}`
    this.inFlight.set(key, controller)
    let timer
    if (signal !== undefined) {
      if (signal.aborted) controller.abort(signal.reason)
      else signal.addEventListener('abort', () => controller.abort(signal.reason), { once: true })
    }
    if (Number.isFinite(this.timeoutMs) && this.timeoutMs > 0) {
      timer = setTimeout(() => controller.abort(new Error('ACP permission request timed out')), this.timeoutMs)
      timer.unref?.()
    }
    let outcome
    try {
      outcome = await this.approval.request({
        agent: this.agent,
        toolName,
        ...(callId === undefined ? {} : { callId }),
        ...(reason === undefined ? {} : { reason }),
        signal: controller.signal,
      })
    } catch {
      outcome = 'unavailable'
    } finally {
      clearTimeout(timer)
      this.inFlight.delete(key)
    }
    if (this.aborted || controller.signal.aborted) return { outcome: 'cancelled' }
    const result = mapAcpPermissionOutcome(options, outcome)
    this.audit.push({
      kind: 'decided',
      sessionId: params?.sessionId,
      toolCallId: callId,
      toolName,
      outcome,
      selectedOptionId: result.outcome === 'selected' ? result.optionId : undefined,
    })
    return result
  }

  abortAll(reason = 'cancelled') {
    for (const controller of this.inFlight.values()) {
      try { controller.abort(new Error(reason)) } catch { /* ignore */ }
    }
    this.inFlight.clear()
  }

  dispose() {
    this.aborted = true
    this.abortAll('disposed')
  }

  snapshot() {
    return {
      permissionMode: this.permissionMode,
      inFlight: this.inFlight.size,
      audit: this.audit.slice(-20),
    }
  }
}
