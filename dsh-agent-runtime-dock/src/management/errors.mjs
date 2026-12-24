/**
 * Error model for the M2 Runtime Management layer.
 *
 * Kept separate from the M0 Driver contract errors because these errors are
 * management-plane failures (discovery, config validation, model resolution,
 * process launch), not Agent Driver runtime errors.
 */

export const MANAGEMENT_ERROR_CODES = Object.freeze([
  'RUNTIME_UNKNOWN',
  'RUNTIME_INVALID',
  'RUNTIME_CONFIG_FORBIDDEN',
  'RUNTIME_NOT_ENABLED',
  'CLI_NOT_FOUND',
  'CLI_UNSUPPORTED_EXECUTABLE',
  'CLI_PROBE_FAILED',
  'MODEL_CONFIG_UNAVAILABLE',
  'MODEL_SECRET_UNAVAILABLE',
  'MODEL_INCOMPATIBLE',
  'MODEL_BINDING_MISSING',
  'MODEL_SWITCH_FORBIDDEN',
  'MODEL_ADAPTER_UNVERIFIED',
  'LAUNCH_FAILED',
  'LAUNCH_TIMEOUT',
  'CONSOLE_UNAUTHORIZED',
])

export class RuntimeManagementError extends Error {
  constructor(code, message, options = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'RuntimeManagementError'
    this.code = code
    this.details = options.details
  }
}

export function isRuntimeManagementError(value) {
  return value instanceof RuntimeManagementError
}
