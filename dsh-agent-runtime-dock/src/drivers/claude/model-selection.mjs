/**
 * Claude Session model selection controller (M4-L2.2 P2).
 *
 * `agent.model.select()` follows the DSH AgentModel contract: it only records
 * a durable `model/selection` event synchronously. Actual adapter/credential
 * validation and binding switching happen at the next turn preflight; a
 * failed switch leaves the previous binding untouched and starts no query.
 *
 * 1.4 O1: a restored controller derives `current()` only from the latest
 * committed Model Binding (`initialSelection`). Historical `model/selection`
 * records that were never committed (process exit or failed switch before the
 * next turn) are ignored on restore so they are not retried across restarts.
 * Selections made in this process stay live in memory so a failed switch can
 * still be retried on the next turn.
 */

import { claudeError, redactClaudeText } from './errors.mjs'

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function normalizeSelection(selection) {
  if (!isPlainObject(selection)) {
    throw claudeError('CLAUDE_MODEL_BINDING_FAILED', 'Claude model selection must be an object', {
      details: { causeCode: 'MODEL_SELECTION_INVALID' },
    })
  }
  const provider = selection.provider
  const model = selection.model
  if (typeof provider !== 'string' || provider.length === 0 || typeof model !== 'string' || model.length === 0) {
    throw claudeError('CLAUDE_MODEL_BINDING_FAILED', 'Claude model selection requires provider and model', {
      details: { causeCode: 'MODEL_SELECTION_INVALID' },
    })
  }
  const normalized = { provider, model }
  if (selection.reasoningEffort !== undefined && selection.reasoningEffort !== null) {
    if (typeof selection.reasoningEffort !== 'string' || selection.reasoningEffort.length === 0) {
      throw claudeError('CLAUDE_MODEL_BINDING_FAILED', 'Claude model selection has an invalid reasoningEffort', {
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

/** Initial selection comes from the versioned DSH binding snapshot. */
export function initialClaudeModelSelection(binding) {
  const model = binding?.model
  if (!isPlainObject(model) || typeof model.providerId !== 'string' || typeof model.modelId !== 'string') return undefined
  const reasoningEffort = model.parameters?.reasoningEffort ?? model.metadata?.reasoningEffort
  return {
    provider: model.providerId,
    model: model.modelId,
    ...(typeof reasoningEffort === 'string' && reasoningEffort.length > 0 ? { reasoningEffort } : {}),
  }
}

export class ClaudeModelSelectionController {
  constructor(options) {
    this.facade = options.facade
    this.initialSelection = options.initialSelection === undefined ? undefined : normalizeSelection(options.initialSelection)
    this.liveSelection = undefined
    this.liveSelectionSet = false
  }

  _recordedSelection() {
    const events = this.facade?.session?.snapshotEvents?.() ?? []
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index]
      if (event?.type === 'model/selection') return normalizeSelection(event.data)
    }
    return undefined
  }

  /** Read-only diagnostic: a recorded selection differs from the restored binding and is ignored. */
  get ignoredPendingSelection() {
    if (this.liveSelectionSet) return false
    const recorded = this._recordedSelection()
    return recorded !== undefined && !sameSelection(recorded, this.initialSelection)
  }

  current() {
    const selected = this.liveSelectionSet ? this.liveSelection : this.initialSelection
    return selected === undefined ? undefined : { ...selected }
  }

  select(selection) {
    const normalized = normalizeSelection(selection)
    if (!this.liveSelectionSet && sameSelection(this.initialSelection, normalized)) return
    if (this.liveSelectionSet && sameSelection(this.liveSelection, normalized)) return
    try {
      this.facade.session.append('model/selection', { ...normalized })
    } catch (error) {
      throw claudeError(
        'CLAUDE_MODEL_BINDING_FAILED',
        'Claude model selection could not be recorded: ' + redactClaudeText(error?.message ?? error),
        { details: { causeCode: 'MODEL_SELECTION_RECORD_FAILED' } },
      )
    }
    this.liveSelection = { ...normalized }
    this.liveSelectionSet = true
  }

  /** Driver-internal: adopt a refreshed committed binding as the new baseline. */
  adoptBindingSelection(selection) {
    const next = selection === undefined ? undefined : normalizeSelection(selection)
    if (this.liveSelectionSet && sameSelection(this.liveSelection, this.initialSelection)) {
      this.liveSelectionSet = false
      this.liveSelection = undefined
    }
    this.initialSelection = next
  }
}
