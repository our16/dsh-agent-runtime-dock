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
  'CLAUDE_MODEL_BINDING_FAILED',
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

/**
 * Redact common credential shapes and any exact secret values supplied by the
 * caller from free text before it enters DSH/logs/errors.
 */
export function redactClaudeText(value, secrets = []) {
  let text = String(value ?? '')
  text = text.replace(/\b(sk-[A-Za-z0-9_-]{8,}|Bearer\s+[A-Za-z0-9._~+/=-]{12,})\b/g, '[REDACTED]')
  text = text.replace(/\b(oauth_token|access_token|refresh_token|api[_-]?key)\s*[:=]\s*\S+/gi, '$1=[REDACTED]')
  if (Array.isArray(secrets)) {
    for (const secret of secrets) {
      if (typeof secret !== 'string' || secret.length === 0) continue
      text = text.split(secret).join('[REDACTED]')
    }
  }
  return text
}

/**
 * Build a flat, sanitized cause with no raw stack/env references. Keeps only
 * the redacted message and a machine-readable code when present.
 */
export function sanitizeClaudeCause(error, secrets = []) {
  if (error === undefined || error === null) return undefined
  const raw = typeof error === 'string' ? error : error?.message ?? String(error)
  const safe = new Error(redactClaudeText(raw, secrets))
  safe.name = 'ClaudeSanitizedCause'
  if (typeof error?.code === 'string' && error.code.length > 0) safe.code = error.code
  return safe
}
