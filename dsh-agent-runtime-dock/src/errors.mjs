/**
 * Error model for the Agent Runtime Dock.
 *
 * M0 is a pure library: these errors are local to the Dock contract and are not
 * yet mapped to DSH host error envelopes. Code strings follow
 * docs/01-agent-driver-contract.md §8.4 so later milestones can reuse them
 * unchanged.
 */

export class AgentDriverError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {{ details?: unknown, cause?: unknown }} [options]
   */
  constructor(code, message, options = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = this.constructor.name
    this.code = code
    this.details = options.details
  }
}

function defineError(className, code, defaultMessage) {
  const ErrorClass = class extends AgentDriverError {
    constructor(message = defaultMessage, options = {}) {
      super(code, message, options)
    }
  }
  Object.defineProperty(ErrorClass, 'name', { value: className })
  return ErrorClass
}

export const DriverUnknownError = defineError(
  'DriverUnknownError',
  'DRIVER_UNKNOWN',
  'The requested driver is not registered',
)
export const DriverMissingError = defineError(
  'DriverMissingError',
  'DRIVER_MISSING',
  'No driver was supplied or configured',
)
export const DriverInvalidError = defineError(
  'DriverInvalidError',
  'DRIVER_INVALID',
  'The driver does not satisfy the Dock contract',
)
export const DriverDuplicateError = defineError(
  'DriverDuplicateError',
  'DRIVER_DUPLICATE',
  'A driver with this id is already registered',
)
export const DriverSwitchForbiddenError = defineError(
  'DriverSwitchForbiddenError',
  'DRIVER_SWITCH_FORBIDDEN',
  'A bound session cannot switch drivers',
)
export const DriverLinkMissingError = defineError(
  'DriverLinkMissingError',
  'DRIVER_LINK_MISSING',
  'No persisted driver session link was found',
)
export const DriverLinkMismatchError = defineError(
  'DriverLinkMismatchError',
  'DRIVER_LINK_MISMATCH',
  'The persisted link does not match the requested driver or runtime',
)
export const DriverResumeFailedError = defineError(
  'DriverResumeFailedError',
  'DRIVER_RESUME_FAILED',
  'The native session could not be resumed',
)
export const DriverCreateFailedError = defineError(
  'DriverCreateFailedError',
  'DRIVER_CREATE_FAILED',
  'The driver session could not be created',
)
export const DriverTurnFailedError = defineError(
  'DriverTurnFailedError',
  'DRIVER_TURN_FAILED',
  'The driver turn failed',
)
export const DriverInterruptFailedError = defineError(
  'DriverInterruptFailedError',
  'DRIVER_INTERRUPT_FAILED',
  'The driver interrupt request failed',
)
export const DriverCapabilityUnsupportedError = defineError(
  'DriverCapabilityUnsupportedError',
  'DRIVER_CAPABILITY_UNSUPPORTED',
  'The driver did not declare this capability',
)
export const HostToolUnknownError = defineError(
  'HostToolUnknownError',
  'HOST_TOOL_UNKNOWN',
  'The requested host tool is not visible in this scope',
)
export const HostToolDeniedError = defineError(
  'HostToolDeniedError',
  'HOST_TOOL_DENIED',
  'The host tool call was denied',
)
export const HostToolFailedError = defineError(
  'HostToolFailedError',
  'HOST_TOOL_FAILED',
  'The host tool call failed',
)
export const ApprovalOutsideTurnError = defineError(
  'ApprovalOutsideTurnError',
  'APPROVAL_OUTSIDE_TURN',
  'Approval was requested outside an open turn',
)
export const ContractVersionUnsupportedError = defineError(
  'ContractVersionUnsupportedError',
  'CONTRACT_VERSION_UNSUPPORTED',
  'The driver contract version range is not supported',
)

export class CompatLevelMismatchError extends AgentDriverError {
  /**
   * @param {string} message
   * @param {{ driverId?: string, declaredLevel?: string, derivedLevel?: string, cause?: unknown }} [details]
   */
  constructor(message, details = {}) {
    super('COMPAT_LEVEL_MISMATCH', message, {
      cause: details.cause,
      details: {
        driverId: details.driverId,
        declaredLevel: details.declaredLevel,
        derivedLevel: details.derivedLevel,
      },
    })
  }
}

/** Every error code defined by the v0.1 contract. */
export const ERROR_CODES = Object.freeze([
  'DRIVER_UNKNOWN',
  'DRIVER_MISSING',
  'DRIVER_INVALID',
  'DRIVER_DUPLICATE',
  'DRIVER_SWITCH_FORBIDDEN',
  'DRIVER_LINK_MISSING',
  'DRIVER_LINK_MISMATCH',
  'DRIVER_RESUME_FAILED',
  'DRIVER_CREATE_FAILED',
  'DRIVER_TURN_FAILED',
  'DRIVER_INTERRUPT_FAILED',
  'DRIVER_CAPABILITY_UNSUPPORTED',
  'HOST_TOOL_UNKNOWN',
  'HOST_TOOL_DENIED',
  'HOST_TOOL_FAILED',
  'APPROVAL_OUTSIDE_TURN',
  'CONTRACT_VERSION_UNSUPPORTED',
  'COMPAT_LEVEL_MISMATCH',
])

export function isAgentDriverError(value) {
  return value instanceof AgentDriverError
}
