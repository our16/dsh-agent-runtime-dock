/**
 * S3 Session Model Intent resolver (RFC §4.1 precedence).
 *
 * Precedence:
 *   1. latest `model/selection` event;
 *   2. latest `request/header.header.config`;
 *   3. latest effective Binding's model snapshot (1.1.0 external sessions);
 *   4. current DSH default model.
 *
 * Pure: never mutates events, binding or default config, and never writes any
 * binding store, session log or `model/selection` event.
 */

function clone(value) {
  return JSON.parse(JSON.stringify(value))
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.length > 0
}

function normalizeRef(provider, model, reasoningEffort) {
  if (!nonEmptyString(provider) || !nonEmptyString(model)) return undefined
  return {
    providerId: provider,
    modelId: model,
    ...(nonEmptyString(reasoningEffort) ? { reasoningEffort } : {}),
  }
}

function selectionRef(data) {
  if (data === null || typeof data !== 'object') return undefined
  return normalizeRef(data.provider, data.model, data.reasoningEffort)
}

function headerRef(event) {
  const data = event?.data
  const header = data?.header
  const config = header?.config
  if (config === null || typeof config !== 'object') return undefined
  // Mirror real DSH modelSelectionProjectionDefinition: an effort materialized
  // from adapter defaults is omitted rather than pinned as an explicit choice.
  const effort = header?.adapterDefaults?.reasoningEffort === true ? undefined : config.reasoningEffort
  return normalizeRef(config.provider, config.model, effort)
}

function bindingRef(binding) {
  const model = binding?.model
  if (model === null || typeof model !== 'object') return undefined
  const effort = model.parameters?.reasoningEffort ?? model.metadata?.reasoningEffort
  return normalizeRef(model.providerId, model.modelId, effort)
}

function defaultRef(currentDefault) {
  if (currentDefault === null || typeof currentDefault !== 'object') return undefined
  const provider = currentDefault.providerId ?? currentDefault.provider
  const model = currentDefault.modelId ?? currentDefault.model
  const effort = currentDefault.reasoningEffort
    ?? currentDefault.parameters?.reasoningEffort
    ?? currentDefault.metadata?.reasoningEffort
  const ref = normalizeRef(provider, model, effort)
  if (ref === undefined) return undefined
  const hasFullConfig = currentDefault.endpoint !== undefined
    || currentDefault.credentials !== undefined
    || currentDefault.source !== undefined
  return { ref, fullConfig: hasFullConfig ? clone(currentDefault) : undefined }
}

function makeIntent(source, ref, extras = {}) {
  return {
    version: 1,
    source,
    providerId: ref.providerId,
    modelId: ref.modelId,
    ...(ref.reasoningEffort === undefined ? {} : { reasoningEffort: ref.reasoningEffort }),
    ...extras,
  }
}

/**
 * @param {object[]} events DSH session events (stored or snapshot).
 * @param {object|undefined} binding Latest effective ModelBinding v1 record.
 * @param {object|undefined} currentDefault Resolved DSH default config or model ref.
 */
export function resolveSessionModelIntent(events, binding, currentDefault) {
  if (events !== undefined && !Array.isArray(events)) {
    throw new TypeError('events must be an array when provided')
  }
  const list = events ?? []

  for (let index = list.length - 1; index >= 0; index -= 1) {
    const event = list[index]
    if (event?.type !== 'model/selection') continue
    const ref = selectionRef(event.data)
    if (ref === undefined) throw new Error('latest model/selection event is missing provider/model')
    return makeIntent('model-selection', ref)
  }

  for (let index = list.length - 1; index >= 0; index -= 1) {
    const event = list[index]
    if (event?.type !== 'request/header') continue
    const ref = headerRef(event)
    if (ref === undefined) throw new Error('latest request/header event is missing header.config provider/model')
    return makeIntent('request-header', ref)
  }

  const bound = bindingRef(binding)
  if (bound !== undefined) {
    return makeIntent('binding', bound, { binding: clone(binding) })
  }

  const fallback = defaultRef(currentDefault)
  if (fallback !== undefined) {
    return makeIntent('dsh-default', fallback.ref, fallback.fullConfig === undefined ? {} : { defaultConfig: fallback.fullConfig })
  }

  throw new Error('no session model intent source or DSH default model is available')
}

/** Safe summary for evidence/report (never includes binding snapshots/history). */
export function summarizeIntent(intent) {
  if (intent === null || typeof intent !== 'object') return undefined
  return {
    source: intent.source,
    providerId: intent.providerId,
    modelId: intent.modelId,
    ...(intent.reasoningEffort === undefined ? {} : { reasoningEffort: intent.reasoningEffort }),
  }
}
