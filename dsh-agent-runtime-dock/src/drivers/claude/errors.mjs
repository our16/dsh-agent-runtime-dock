/**
 * Claude Driver errors. Codes are stable and machine-readable; messages never
 * carry credentials or raw SDK secrets.
 */

export const CLAUDE_ERROR_CODES = Object.freeze([
  'CLAUDE_SDK_UNAVAILABLE',
  'CLAUDE_START_FAILED',
  'CLAUDE_EXECUTION_FAILED',
  'CLAUDE_INTERRUPT_FAILED',
  'CLAUDE_DISPOSED',
  'CLAUDE_CAPABILITY_UNSUPPORTED',
  'CLAUDE_RESUME_FAILED',
  'CLAUDE_APPROVAL_FAILED',
  'CLAUDE_HOST_TOOL_BRIDGE_FAILED',
])

export class ClaudeDriverError extends Error {
  constructor(code, message, options = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'ClaudeDriverError'
    this.code = code
    if (options.details !== undefined) this.details = options.details
  }
}

export function claudeError(code, message, options) {
  return new ClaudeDriverError(code, message, options)
}

/** Redact common credential shapes from free text before it enters DSH/logs. */
export function redactClaudeText(value) {
  let text = String(value ?? '')
  text = text.replace(/\b(sk-[A-Za-z0-9_-]{8,}|Bearer\s+[A-Za-z0-9._~+/=-]{12,})\b/g, '[REDACTED]')
  text = text.replace(/\b(oauth_token|access_token|refresh_token|api[_-]?key)\s*[:=]\s*\S+/gi, '$1=[REDACTED]')
  return text
}
