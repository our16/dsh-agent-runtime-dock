/**
 * ACP session model selection controller.
 *
 * DSH AgentModel.select() records a durable model/selection event. The next
 * ACP turn maps that selection to the Agent's modelId (explicit Core mapping
 * wins, otherwise the DSH model id must match an advertised ACP model or the
 * Agent must not advertise a model directory) and calls session/set_model
 * before sending the prompt. Failures stop before any model request.
 */

import { acpError, ACP_ERROR_CODES, redactAcpText } from './errors.mjs'

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function normalizeAcpSelection(selection) {
  if (!isPlainObject(selection)) {
    throw acpError(ACP_ERROR_CODES.MODEL_SELECTION_FAILED, 'ACP model selection must be an object', {
      details: { causeCode: 'MODEL_SELECTION_INVALID' },
    })
  }
  if (typeof selection.provider !== 'string' || selection.provider.length === 0
    || typeof selection.model !== 'string' || selection.model.length === 0) {
    throw acpError(ACP_ERROR_CODES.MODEL_SELECTION_FAILED, 'ACP model selection requires provider and model', {
      details: { causeCode: 'MODEL_SELECTION_INVALID' },
    })
  }
  const normalized = { provider: selection.provider, model: selection.model }
  if (selection.reasoningEffort !== undefined && selection.reasoningEffort !== null) {
    if (typeof selection.reasoningEffort !== 'string' || selection.reasoningEffort.length === 0) {
      throw acpError(ACP_ERROR_CODES.MODEL_SELECTION_FAILED, 'ACP model selection has invalid reasoningEffort', {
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

export function initialAcpModelSelection(agentOptions) {
  if (!isPlainObject(agentOptions)) return undefined
  if (typeof agentOptions.provider !== 'string' || typeof agentOptions.model !== 'string') return undefined
  return normalizeAcpSelection({
    provider: agentOptions.provider,
    model: agentOptions.model,
    ...(agentOptions.reasoningEffort === undefined ? {} : { reasoningEffort: agentOptions.reasoningEffort }),
  })
}

export class AcpModelSelectionController {
  constructor(options = {}) {
    this.facade = options.facade
    this.initialSelection = options.initialSelection === undefined
      ? undefined
      : normalizeAcpSelection(options.initialSelection)
    this.liveSelection = undefined
    this.liveSelectionSet = false
  }

  current() {
    const selected = this.liveSelectionSet ? this.liveSelection : this.initialSelection
    return selected === undefined ? undefined : { ...selected }
  }

  select(selection) {
    const normalized = normalizeAcpSelection(selection)
    if (!this.liveSelectionSet && sameSelection(this.initialSelection, normalized)) return
    if (this.liveSelectionSet && sameSelection(this.liveSelection, normalized)) return
    try {
      this.facade.session.append('model/selection', { ...normalized })
    } catch (error) {
      throw acpError(
        ACP_ERROR_CODES.MODEL_SELECTION_FAILED,
        'ACP model selection could not be recorded: ' + redactAcpText(String(error?.message ?? error)),
        { cause: error, details: { causeCode: 'MODEL_SELECTION_RECORD_FAILED' } },
      )
    }
    this.liveSelection = { ...normalized }
    this.liveSelectionSet = true
  }
}

/**
 * Resolve the ACP modelId for a DSH selection. Explicit map keys may be
 * `provider/model` or just `model`; otherwise an advertised modelId/name must
 * match. When the Agent advertises no model directory, the modelId is used
 * as-is and the Agent decides whether to accept it.
 */
export function resolveAcpModelId(selection, core, availableModels) {
  if (selection === undefined) return undefined
  const map = isPlainObject(core?.models?.mapping) ? core.models.mapping : {}
  const keyed = map[`${selection.provider}/${selection.model}`]
    ?? map[selection.model]
  if (typeof keyed === 'string' && keyed.length > 0) return keyed
  const advertised = Array.isArray(availableModels) ? availableModels : []
  if (advertised.length === 0) return selection.model
  const match = advertised.find((model) => (
    model?.modelId === selection.model
    || (typeof model?.name === 'string' && model.name === selection.model)
  ))
  if (match !== undefined) return match.modelId
  throw acpError(
    ACP_ERROR_CODES.MODEL_SELECTION_FAILED,
    `ACP Agent has no model matching DSH selection "${selection.provider}/${selection.model}"`,
    { details: { causeCode: 'MODEL_SELECTION_UNAVAILABLE', selection } },
  )
}
