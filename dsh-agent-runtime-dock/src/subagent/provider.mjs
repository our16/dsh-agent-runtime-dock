/**
 * Core-backed official DSH SubagentProvider.
 *
 * The official ctx.subagents manager owns activation identity, capacity,
 * depth, completion notification and result delivery. This provider is a
 * one-shot external backend: it starts one Core execution and returns an
 * official SubagentRun-shaped handle ({ id, result, dispose }).
 */

import { randomUUID } from 'node:crypto'
import { AcpApprovalBridge } from '../drivers/acp/approval.mjs'
import { effectiveAcpCapabilities } from '../drivers/acp/capabilities.mjs'
import { acpError, ACP_ERROR_CODES, redactAcpText } from '../drivers/acp/errors.mjs'
import { convertSubagentPromptToAcp } from '../drivers/acp/input.mjs'

const SUBAGENT_CAPABILITIES = Object.freeze({
  agentOptions: false,
  agentPreset: false,
  depthLimit: false,
})

function normalizeParentCores(profile) {
  const allowed = Array.isArray(profile?.allowedParentCores) ? profile.allowedParentCores : []
  return new Set(allowed)
}

function isParentAllowed(profile, parentCore) {
  const allowed = normalizeParentCores(profile)
  if (allowed.has('*')) return true
  return typeof parentCore === 'string' && parentCore.length > 0 && allowed.has(parentCore)
}

function mapManagerResult(result) {
  const raw = result?.stopReason
  let stopReason = 'error'
  if (raw === 'completed') stopReason = 'completed'
  else if (raw === 'max-tokens') stopReason = 'max-tokens'
  else if (raw === 'aborted') stopReason = 'aborted'
  else if (raw === 'refusal') stopReason = 'refusal'
  else stopReason = 'error'
  return {
    output: Array.isArray(result?.output) ? result.output : [],
    stopReason,
    ...(typeof result?.diagnostic === 'string' && result.diagnostic.length > 0
      ? { diagnostic: redactAcpText(result.diagnostic).slice(0, 4096) }
      : {}),
  }
}

/**
 * @param {{
 *   profile: object,
 *   manager: object,             // AcpCoreManager
 *   approval?: object,           // DSH ApprovalService
 *   dshCtx?: object,             // DSH context for attachment reads
 *   resolveParentCore?: (agent: object) => string | undefined,
 *   makeId?: () => string,
 *   executionMs?: number,
 *   onUpdate?: (params: object) => void,
 * }} options
 */
export function createCoreSubagentProvider(options) {
  const { profile, manager } = options
  if (profile === undefined || profile.enabled !== true) {
    throw new TypeError('createCoreSubagentProvider requires an enabled SubagentProfile')
  }
  if (manager === undefined || typeof manager.runOneShot !== 'function') {
    throw new TypeError('createCoreSubagentProvider requires an AcpCoreManager-like runner')
  }
  const resolveParentCore = options.resolveParentCore ?? (() => undefined)
  const makeId = options.makeId ?? (() => `acp-subagent-${randomUUID()}`)

  const provider = {
    name: profile.provider,
    capabilities: { ...SUBAGENT_CAPABILITIES },
    inheritsParentContext: false,

    async start(request) {
      const parentCore = resolveParentCore(request?.parent)
      if (!isParentAllowed(profile, parentCore)) {
        throw acpError(
          ACP_ERROR_CODES.SUBAGENT_NOT_ALLOWED,
          `Subagent Core "${profile.coreId}" is not allowed to be called by parent Core "${String(parentCore ?? 'unknown')}"`,
          { details: { coreId: profile.coreId, parentCore, allowedParentCores: [...profile.allowedParentCores] } },
        )
      }
      if (typeof request?.cwd !== 'string' || request.cwd.length === 0) {
        throw new TypeError('ACP subagent request requires an absolute cwd')
      }
      const connection = await manager.ensureReady()
      const caps = effectiveAcpCapabilities(connection.capabilities)
      const prompt = await convertSubagentPromptToAcp(request.prompt, options.dshCtx, {
        capabilities: caps,
        driverId: profile.coreId,
        signal: request.signal,
      })
      const bridge = new AcpApprovalBridge({
        approval: options.approval,
        agent: request.parent,
        dshSessionId: request.parent?.id ?? profile.coreId,
        nativeSessionId: undefined,
        permissionMode: profile.permission,
      })
      const onPermission = (params) => bridge.request(params, request.signal)
      const onAbort = () => bridge.abortAll('subagent cancelled')
      request.signal?.addEventListener?.('abort', onAbort, { once: true })

      let modelId
      if (typeof profile.model === 'string' && profile.model.length > 0) {
        const mapping = manager.core?.models?.mapping
        modelId = typeof mapping?.[profile.model] === 'string' && mapping[profile.model].length > 0
          ? mapping[profile.model]
          : profile.model
      }
      let run
      try {
        run = await manager.runOneShot({
          prompt,
          cwd: request.cwd,
          signal: request.signal,
          ...(modelId === undefined ? {} : { modelId }),
          onPermission,
          ...(options.executionMs === undefined ? {} : { executionMs: options.executionMs }),
          ...(options.onUpdate === undefined ? {} : { onUpdate: options.onUpdate }),
        })
      } catch (error) {
        request.signal?.removeEventListener?.('abort', onAbort)
        bridge.dispose()
        throw error
      }

      const result = Promise.resolve(run.result).then(
        (value) => {
          request.signal?.removeEventListener?.('abort', onAbort)
          return mapManagerResult(value)
        },
        (error) => {
          request.signal?.removeEventListener?.('abort', onAbort)
          return {
            output: [],
            stopReason: 'error',
            diagnostic: redactAcpText(String(error?.message ?? error)).slice(0, 4096),
          }
        },
      )
      let disposePromise
      const dispose = () => (disposePromise ??= (async () => {
        request.signal?.removeEventListener?.('abort', onAbort)
        bridge.dispose()
        try { await run.dispose?.() } catch { /* cleanup is best effort */ }
      })())
      return {
        id: makeId(),
        result,
        dispose,
      }
    },
  }
  return provider
}

export function isSubagentParentAllowed(profile, parentCore) {
  return isParentAllowed(profile, parentCore)
}

export { mapManagerResult }
