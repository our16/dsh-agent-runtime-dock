/**
 * ACP-specific one-shot adapter for the generic CoreSubagentProvider.
 *
 * It converts the official Subagent prompt into ACP content, binds approval to
 * the parent Agent, applies the Profile model mapping, and calls
 * AcpCoreManager.runOneShot. Activation lifecycle and result delivery remain
 * owned by the official ctx.subagents runtime.
 */

import { randomUUID } from 'node:crypto'
import { AcpApprovalBridge } from './approval.mjs'
import { effectiveAcpCapabilities } from './capabilities.mjs'
import { redactAcpText } from './errors.mjs'
import { convertSubagentPromptToAcp } from './input.mjs'

export function mapAcpManagerResult(result) {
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

export function createAcpSubagentAdapter(options = {}) {
  const { manager } = options
  if (manager === undefined || typeof manager.runOneShot !== 'function') {
    throw new TypeError('createAcpSubagentAdapter requires an AcpCoreManager')
  }
  return {
    async run({ request, profile }) {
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
          return mapAcpManagerResult(value)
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
        id: `acp-subagent-${randomUUID()}`,
        result,
        dispose,
      }
    },
  }
}
