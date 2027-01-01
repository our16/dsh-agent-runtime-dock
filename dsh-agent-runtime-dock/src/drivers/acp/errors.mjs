/** Structured ACP driver errors with stable codes. */

import { AgentDriverError } from '../../errors.mjs'

export const ACP_ERROR_CODES = Object.freeze({
  PROTOCOL_UNSUPPORTED: 'ACP_PROTOCOL_UNSUPPORTED',
  CONNECTION_FAILED: 'ACP_CONNECTION_FAILED',
  CONNECTION_CLOSED: 'ACP_CONNECTION_CLOSED',
  REQUEST_TIMEOUT: 'ACP_REQUEST_TIMEOUT',
  REQUEST_FAILED: 'ACP_REQUEST_FAILED',
  SESSION_CREATE_FAILED: 'ACP_SESSION_CREATE_FAILED',
  SESSION_RESUME_FAILED: 'ACP_SESSION_RESUME_FAILED',
  SESSION_CLOSE_FAILED: 'ACP_SESSION_CLOSE_FAILED',
  EXECUTION_FAILED: 'ACP_EXECUTION_FAILED',
  INPUT_INVALID: 'ACP_INPUT_INVALID',
  APPROVAL_UNAVAILABLE: 'ACP_APPROVAL_UNAVAILABLE',
  DISPOSED: 'ACP_DISPOSED',
  MODEL_SELECTION_FAILED: 'ACP_MODEL_SELECTION_FAILED',
  SUBAGENT_NOT_ALLOWED: 'ACP_SUBAGENT_NOT_ALLOWED',
})

export class AcpDriverError extends AgentDriverError {
  constructor(code, message, options = {}) {
    super(code, message, options)
    this.name = 'AcpDriverError'
  }
}

export function acpError(code, message, options = {}) {
  return new AcpDriverError(code, message, options)
}

export function isAcpError(error) {
  return error instanceof AcpDriverError
}

/** Convert a JSON-RPC error object/message into a safe one-line diagnostic. */
export function describeRpcError(error) {
  if (error === null || error === undefined) return 'unknown JSON-RPC error'
  if (typeof error === 'string') return error.slice(0, 2000)
  if (typeof error === 'object') {
    const code = Number.isFinite(error.code) ? ` (${error.code})` : ''
    const message = typeof error.message === 'string' ? error.message : 'JSON-RPC error'
    return `${message}${code}`.slice(0, 2000)
  }
  return String(error).slice(0, 2000)
}

export function redactAcpText(text, secrets = []) {
  let value = String(text ?? '')
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length >= 4) value = value.split(secret).join('[REDACTED]')
  }
  value = value.replace(/\b(sk-[A-Za-z0-9_-]{8,}|Bearer\s+[A-Za-z0-9._~+/=-]{12,})\b/g, '[REDACTED]')
  return value.slice(0, 4000)
}
