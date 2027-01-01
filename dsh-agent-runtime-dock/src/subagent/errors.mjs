/** Generic Core subagent selection/provider errors. */

import { AgentDriverError } from '../errors.mjs'

export const SUBAGENT_CORE_ERROR_CODES = Object.freeze({
  NOT_ALLOWED: 'SUBAGENT_NOT_ALLOWED',
  INVALID_PROFILE: 'SUBAGENT_PROFILE_INVALID',
  ADAPTER_INVALID: 'SUBAGENT_ADAPTER_INVALID',
})

export class SubagentCoreError extends AgentDriverError {
  constructor(code, message, options = {}) {
    super(code, message, options)
    this.name = 'SubagentCoreError'
  }
}

export function subagentError(code, message, options = {}) {
  return new SubagentCoreError(code, message, options)
}

export function isSubagentCoreError(error) {
  return error instanceof SubagentCoreError
}
