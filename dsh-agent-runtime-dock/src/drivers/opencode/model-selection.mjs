/**
 * OpenCode Session model selection controller.
 *
 * `agent.model.select()` follows the DSH AgentModel contract: it records a
 * durable `model/selection` event synchronously and never mutates the live
 * OpenCode runtime. Validation, compatibility and runtime switching happen at
 * the next-turn preflight in `OpenCodeSessionRuntime.prepareTurn()`.
 */

import { openCodeError } from './errors.mjs'

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function normalizeSelection(selection) {
  if (!isPlainObject(selection)) {
    throw openCodeError('OPENCODE_MODEL_BINDING_FAILED', 'OpenCode model selection must be an object', {
      details: { causeCode: 'MODEL_SELECTION_INVALID' },
    })
  }
  const provider = selection.provider
  const model = selection.model
  if (typeof provider !== 'string' || provider.length === 0 || typeof model !== 'string' || model.length === 0) {
    throw openCodeError('OPENCODE_MODEL_BINDING_FAILED', 'OpenCode model selection requires provider and model', {
      details: { causeCode: 'MODEL_SELECTION_INVALID' },
    })
  }
  const normalized = { provider, model }
  if (selection.reasoningEffort !== undefined && selection.reasoningEffort !== null) {
    if (typeof selection.reasoningEffort !== 'string' || selection.reasoningEffort.length === 0) {
      throw openCodeError('OPENCODE_MODEL_BINDING_FAILED', 'OpenCode model selection has an invalid reasoningEffort', {
        details: { causeCode: 'MODEL_SELECTION_INVALID' },
      })
    }
    normalized.reasoningEffort = selection.reasoningEffort
  }
  return normalized
}

function sameSelection(left, right) {
  if (left === undefined || right === undefined) return left === right
  return left.provider === right.provider
    && left.model === right.model
    && (left.reasoningEffort ?? undefined) === (right.reasoningEffort ?? undefined)
}

/** Resolve the complete explicit provider/model selection supplied by DSH agentOptions. */
export function normalizeOpenCodeSelection(agentOptions) {
  if (!isPlainObject(agentOptions)) return undefined
  const provider = agentOptions.provider
  const model = agentOptions.model
  const hasProvider = provider !== undefined && provider !== null && provider !== ''
  const hasModel = model !== undefined && model !== null && model !== ''
  if (!hasProvider && !hasModel) return undefined
  if (!hasProvider || !hasModel || typeof provider !== 'string' || typeof model !== 'string') {
    throw openCodeError('OPENCODE_MODEL_BINDING_FAILED', 'OpenCode Model Binding requires a complete provider/model selection from DSH agentOptions', {
      details: { causeCode: 'MODEL_SELECTION_INVALID' },
    })
  }
  const selection = { provider, model }
  if (agentOptions.reasoningEffort !== undefined && agentOptions.reasoningEffort !== null) {
    if (typeof agentOptions.reasoningEffort !== 'string' || agentOptions.reasoningEffort.length === 0) {
      throw openCodeError('OPENCODE_MODEL_BINDING_FAILED', 'OpenCode Model Binding received an invalid reasoningEffort in DSH agentOptions', {
        details: { causeCode: 'MODEL_SELECTION_INVALID' },
      })
    }
    selection.reasoningEffort = agentOptions.reasoningEffort
  }
  return selection
}

/** Initial selection comes from the versioned DSH model binding/model snapshot. */
export function initialOpenCodeModelSelection(bindingOrModel) {
  const model = bindingOrModel?.model ?? bindingOrModel
  if (!isPlainObject(model) || typeof model.providerId !== 'string' || typeof model.modelId !== 'string') return undefined
  const reasoningEffort = model.parameters?.reasoningEffort ?? model.metadata?.reasoningEffort
  return {
    provider: model.providerId,
    model: model.modelId,
    ...(typeof reasoningEffort === 'string' && reasoningEffort.length > 0 ? { reasoningEffort } : {}),
  }
}

/** Whether a DSH selection already matches the current bound model snapshot. */
export function openCodeSelectionMatchesBinding(bindingOrModel, selection) {
  if (selection === undefined || selection === null) return true
  const model = bindingOrModel?.model ?? bindingOrModel
  if (!isPlainObject(model)) return false
  const boundEffort = model.parameters?.reasoningEffort ?? model.metadata?.reasoningEffort
  return selection.provider === model.providerId
    && selection.model === model.modelId
    && (selection.reasoningEffort ?? undefined) === (boundEffort ?? undefined)
}

/** Safe non-sensitive binding summary for Link/snapshot diagnostics. */
export function summarizeOpenCodeModelBinding(bindingOrModel) {
  const model = bindingOrModel?.model ?? bindingOrModel
  if (!isPlainObject(model) || typeof model.providerId !== 'string' || typeof model.modelId !== 'string') return undefined
  const reasoningEffort = model.parameters?.reasoningEffort ?? model.metadata?.reasoningEffort
  return {
    providerId: model.providerId,
    modelId: model.modelId,
    ...(typeof reasoningEffort === 'string' && reasoningEffort.length > 0 ? { reasoningEffort } : {}),
    ...(typeof model.source?.revision === 'string' && model.source.revision.length > 0 ? { revision: model.source.revision } : {}),
    ...(typeof model.credentials?.secretRef === 'string' ? { secretRef: model.credentials.secretRef } : {}),
  }
}

export class OpenCodeModelSelectionController {
  constructor(options) {
    this.facade = options.facade
    this.initialSelection = options.initialSelection === undefined ? undefined : normalizeSelection(options.initialSelection)
  }

  _recordedSelection() {
    const events = this.facade?.session?.snapshotEvents?.() ?? []
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index]
      if (event?.type === 'model/selection') return normalizeSelection(event.data)
    }
    return undefined
  }

  current() {
    const recorded = this._recordedSelection()
    const selected = recorded ?? this.initialSelection
    return selected === undefined ? undefined : { ...selected }
  }

  select(selection) {
    const normalized = normalizeSelection(selection)
    const recorded = this._recordedSelection()
    if (recorded !== undefined && sameSelection(recorded, normalized)) return
    try {
      this.facade.session.append('model/selection', { ...normalized })
    } catch (error) {
      throw openCodeError(
        'OPENCODE_MODEL_BINDING_FAILED',
        'OpenCode model selection could not be recorded: ' + String(error?.message ?? error),
        { details: { causeCode: 'MODEL_SELECTION_RECORD_FAILED' } },
      )
    }
  }
}
