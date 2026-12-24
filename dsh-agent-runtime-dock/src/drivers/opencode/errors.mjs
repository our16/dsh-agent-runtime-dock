/**
 * OpenCode Driver errors. Codes are stable and machine-readable; messages
 * never carry server passwords or model credentials.
 */

export const OPENCODE_ERROR_CODES = Object.freeze([
  'OPENCODE_START_FAILED',
  'OPENCODE_AUTH_FAILED',
  'OPENCODE_API_ERROR',
  'OPENCODE_SSE_DISCONNECTED',
  'OPENCODE_EXECUTION_FAILED',
  'OPENCODE_MODEL_BINDING_FAILED',
  'OPENCODE_CAPABILITY_UNSUPPORTED',
  'OPENCODE_RESUME_FAILED',
  'OPENCODE_HOST_TOOL_BRIDGE_FAILED',
  'OPENCODE_DISPOSED',
])

export class OpenCodeDriverError extends Error {
  constructor(code, message, options = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'OpenCodeDriverError'
    this.code = code
    if (options.details !== undefined) this.details = options.details
  }
}

export function openCodeError(code, message, options) {
  return new OpenCodeDriverError(code, message, options)
}