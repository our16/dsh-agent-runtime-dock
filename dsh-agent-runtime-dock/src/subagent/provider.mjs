/**
 * Generic Core-backed official DSH SubagentProvider.
 *
 * The official ctx.subagents manager owns activation identity, capacity,
 * depth, completion notification and result delivery. This provider is a
 * one-shot external backend: it validates selection/profile policy and
 * delegates the actual Core execution to an injected adapter.
 */

import { randomUUID } from 'node:crypto'
import { SUBAGENT_CORE_ERROR_CODES, subagentError } from './errors.mjs'

const SUBAGENT_CAPABILITIES = Object.freeze({
  agentOptions: false,
  agentPreset: false,
  depthLimit: false,
})

const STOP_REASONS = new Set(['completed', 'aborted', 'error', 'max-tokens', 'refusal'])

export function isSubagentParentAllowed(profile, parentCore) {
  const allowed = Array.isArray(profile?.allowedParentCores) ? profile.allowedParentCores : []
  if (allowed.includes('*')) return true
  return typeof parentCore === 'string' && parentCore.length > 0 && allowed.includes(parentCore)
}

export function normalizeSubagentResult(value) {
  const rawReason = value?.stopReason
  const stopReason = typeof rawReason === 'string' && STOP_REASONS.has(rawReason) ? rawReason : 'error'
  const output = Array.isArray(value?.output) ? value.output : []
  const diagnostic = typeof value?.diagnostic === 'string' && value.diagnostic.length > 0
    ? value.diagnostic.slice(0, 4096)
    : undefined
  return {
    output,
    stopReason,
    ...(diagnostic === undefined ? {} : { diagnostic }),
  }
}

/**
 * @param {{
 *   profile: object,
 *   adapter: {
 *     run: (input: { request: object, profile: object, parentCore?: string }) => Promise<{
 *       id?: string,
 *       result: Promise<object>,
 *       dispose?: () => Promise<void>,
 *     }>
 *   },
 *   resolveParentCore?: (agent: object) => string | undefined,
 *   makeId?: () => string,
 * }} options
 */
export function createCoreSubagentProvider(options) {
  const { profile, adapter } = options ?? {}
  if (profile === undefined || profile.enabled !== true) {
    throw new TypeError('createCoreSubagentProvider requires an enabled SubagentProfile')
  }
  if (adapter === undefined || typeof adapter.run !== 'function') {
    throw subagentError(
      SUBAGENT_CORE_ERROR_CODES.ADAPTER_INVALID,
      'createCoreSubagentProvider requires an adapter with run()',
      { details: { coreId: profile.coreId } },
    )
  }
  const resolveParentCore = options.resolveParentCore ?? (() => undefined)
  const makeId = options.makeId ?? (() => `core-subagent-${randomUUID()}`)

  return {
    name: profile.provider,
    capabilities: { ...SUBAGENT_CAPABILITIES },
    inheritsParentContext: false,

    async start(request) {
      const parentCore = resolveParentCore(request?.parent)
      if (!isSubagentParentAllowed(profile, parentCore)) {
        throw subagentError(
          SUBAGENT_CORE_ERROR_CODES.NOT_ALLOWED,
          `Subagent Core "${profile.coreId}" is not allowed to be called by parent Core "${String(parentCore ?? 'unknown')}"`,
          { details: { coreId: profile.coreId, parentCore, allowedParentCores: [...profile.allowedParentCores] } },
        )
      }
      if (typeof request?.cwd !== 'string' || request.cwd.length === 0) {
        throw new TypeError('Core subagent request requires an absolute cwd')
      }
      const run = await adapter.run({ request, profile, parentCore })
      if (run === null || typeof run !== 'object' || run.result === undefined) {
        throw subagentError(
          SUBAGENT_CORE_ERROR_CODES.ADAPTER_INVALID,
          `Subagent adapter for "${profile.coreId}" did not return a result handle`,
          { details: { coreId: profile.coreId } },
        )
      }
      const result = Promise.resolve(run.result).then(normalizeSubagentResult)
      let disposePromise
      const dispose = () => (disposePromise ??= (async () => {
        try { await run.dispose?.() } catch { /* cleanup is best effort */ }
      })())
      return {
        id: run.id ?? makeId(),
        result,
        dispose,
      }
    },
  }
}

export { SUBAGENT_CAPABILITIES }
