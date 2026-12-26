/**
 * S3 shared experiment contract for model-binding planning/commit results.
 *
 * This module contains only experiment-side contract validation. It imports
 * the real production 1.1.0 Link/Binding validators and builders without
 * modifying them, and never writes production/session state.
 */

import {
  MODEL_BINDING_RECORD_TYPE,
  MODEL_BINDING_VERSION,
  assertModelBinding,
  buildModelBinding,
  sessionModelBindingFromEvents,
} from '../../../../src/management/model-binding.mjs'
import {
  SESSION_LINK_RECORD_TYPE,
  SESSION_LINK_VERSION,
  assertDriverLink,
  buildDriverLink,
  sessionLinkFromEvents,
} from '../../../../src/link.mjs'

export {
  MODEL_BINDING_RECORD_TYPE,
  MODEL_BINDING_VERSION,
  SESSION_LINK_RECORD_TYPE,
  SESSION_LINK_VERSION,
  assertDriverLink,
  assertModelBinding,
  buildDriverLink,
  buildModelBinding,
  sessionLinkFromEvents,
  sessionModelBindingFromEvents,
}

export const PLAN_FAILURE_CODES = Object.freeze([
  'MODEL_UNMAPPED',
  'MODEL_INCOMPATIBLE',
  'CREDENTIAL_MISSING',
])

export const D5_SKIP_CODE = 'NATIVE_BINDING_MAPPING_UNAVAILABLE'
export const D5_BINDING_SKIPPED = 'native-mapping-unavailable'
export const SECRET_FIELD_NAMES = Object.freeze(['apiKey', 'secret', 'token'])

export class ModelBindingContractError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'ModelBindingContractError'
    this.code = code
  }
}

function fail(code, message) {
  throw new ModelBindingContractError(code, message)
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function assertJsonSafe(value, label, seen = new Set()) {
  if (value === null) return
  const type = typeof value
  if (type === 'string' || type === 'boolean') return
  if (type === 'number') {
    if (!Number.isFinite(value)) fail('CONTRACT_NOT_JSON_SAFE', `${label} contains a non-finite number`)
    return
  }
  if (type !== 'object') fail('CONTRACT_NOT_JSON_SAFE', `${label} contains a non-JSON value`)
  if (seen.has(value)) fail('CONTRACT_NOT_JSON_SAFE', `${label} contains a cycle`)
  seen.add(value)
  if (Array.isArray(value)) {
    for (const item of value) assertJsonSafe(item, label, seen)
  } else {
    const proto = Object.getPrototypeOf(value)
    if (proto !== Object.prototype && proto !== null) {
      fail('CONTRACT_NOT_JSON_SAFE', `${label} contains a non-plain object`)
    }
    for (const [key, entry] of Object.entries(value)) {
      if (SECRET_FIELD_NAMES.includes(key)) {
        fail('SAFE_RECORD_SECRET_FIELD', `${label} contains forbidden secret-like field "${key}"`)
      }
      assertJsonSafe(entry, label, seen)
    }
  }
  seen.delete(value)
}

/**
 * Reject secret-like field names anywhere in a produced record, not only under
 * `model.credentials`. Values are never printed in the error.
 */
export function assertNoSecretFieldsDeep(record, { label = 'record' } = {}) {
  const visit = (value, path, seen) => {
    if (value === null || typeof value !== 'object') return
    if (seen.has(value)) return
    seen.add(value)
    if (Array.isArray(value)) {
      value.forEach((item, index) => visit(item, `${path}[${index}]`, seen))
    } else {
      for (const [key, entry] of Object.entries(value)) {
        if (SECRET_FIELD_NAMES.includes(key)) {
          fail('SAFE_RECORD_SECRET_FIELD', `${label} contains forbidden secret-like field "${key}" at ${path}`)
        }
        visit(entry, `${path}.${key}`, seen)
      }
    }
    seen.delete(value)
  }
  visit(record, '$', new Set())
  return record
}

/** Validate a Binding v1 record with the real 1.1.0 validator plus safety checks. */
export function assertModelBindingV1(binding, expected = {}) {
  const validated = assertModelBinding(binding, expected)
  if (!Number.isFinite(validated.createdAt) || !Number.isFinite(validated.updatedAt)) {
    fail('MODEL_BINDING_INVALID', 'model binding createdAt/updatedAt must be finite epoch-ms numbers')
  }
  if (validated.credentialRefreshedAt !== undefined && !Number.isFinite(validated.credentialRefreshedAt)) {
    fail('MODEL_BINDING_INVALID', 'model binding credentialRefreshedAt must be a finite epoch-ms number')
  }
  assertNoSecretFieldsDeep(validated, { label: 'model binding' })
  return validated
}

/** Validate a DriverSessionLink v1 record with the real 1.1.0 validator plus safety checks. */
export function assertDriverLinkV1(link, expected = {}) {
  const validated = assertDriverLink(link, expected)
  assertNoSecretFieldsDeep(validated, { label: 'driver link' })
  return validated
}

export function assertModelRef(value, label = 'modelRef') {
  if (!isPlainObject(value)) fail('MODEL_REF_INVALID', `${label} must be a plain object`)
  if (typeof value.providerId !== 'string' || value.providerId.length === 0) {
    fail('MODEL_REF_INVALID', `${label}.providerId must be a non-empty string`)
  }
  if (typeof value.modelId !== 'string' || value.modelId.length === 0) {
    fail('MODEL_REF_INVALID', `${label}.modelId must be a non-empty string`)
  }
  for (const key of Object.keys(value)) {
    if (key !== 'providerId' && key !== 'modelId') {
      fail('MODEL_REF_INVALID', `${label} contains unexpected field "${key}"`)
    }
  }
  return value
}

export function modelRefFromModel(model) {
  if (!isPlainObject(model)) return undefined
  const providerId = model.providerId ?? model.provider
  const modelId = model.modelId ?? model.model
  if (typeof providerId !== 'string' || providerId.length === 0) return undefined
  if (typeof modelId !== 'string' || modelId.length === 0) return undefined
  return { providerId, modelId }
}

function assertMapping(mapping, draftBinding, expected = {}) {
  if (!isPlainObject(mapping)) fail('PLAN_MAPPING_INVALID', 'plan mapping must be a plain object')
  const keys = Object.keys(mapping).sort().join(',')
  if (keys !== 'declared,from,to') {
    fail('PLAN_MAPPING_INVALID', 'plan mapping must contain exactly from, to and declared')
  }
  assertModelRef(mapping.from, 'mapping.from')
  assertModelRef(mapping.to, 'mapping.to')
  if (mapping.declared !== true) fail('PLAN_MAPPING_INVALID', 'plan mapping must be explicitly declared:true')
  assertNoSecretFieldsDeep(mapping, { label: 'plan mapping' })
  if (draftBinding.model.providerId !== mapping.to.providerId || draftBinding.model.modelId !== mapping.to.modelId) {
    fail('PLAN_MAPPING_INVALID', 'draft binding model must match mapping.to')
  }
  if (expected.intentModelRef !== undefined) {
    const intentRef = assertModelRef(expected.intentModelRef, 'intentModelRef')
    if (mapping.from.providerId !== intentRef.providerId || mapping.from.modelId !== intentRef.modelId) {
      fail('PLAN_MAPPING_INVALID', 'mapping.from must match the resolved session model intent')
    }
  }
}

function assertPlanSuccess(result, expected = {}) {
  const draft = result.draftBinding
  assertModelBindingV1(draft, {
    ...(expected.sessionId === undefined ? {} : { sessionId: expected.sessionId }),
    ...(expected.driverId === undefined ? {} : { driverId: expected.driverId }),
  })
  if (draft.bindingMode !== 'switched') {
    fail('PLAN_RESULT_INVALID', 'migration draft binding must use bindingMode:"switched"')
  }
  if (expected.targetDriverId !== undefined && draft.driverId !== expected.targetDriverId) {
    fail('PLAN_RESULT_INVALID', 'draft binding driverId does not match targetDriverId')
  }
  if (expected.targetRuntimeId !== undefined && draft.runtimeId !== expected.targetRuntimeId) {
    fail('PLAN_RESULT_INVALID', 'draft binding runtimeId does not match targetRuntimeId')
  }
  if (result.mapping !== undefined) {
    assertMapping(result.mapping, draft, expected)
  } else if (expected.intentModelRef !== undefined) {
    const intentRef = assertModelRef(expected.intentModelRef, 'intentModelRef')
    if (draft.model.providerId !== intentRef.providerId || draft.model.modelId !== intentRef.modelId) {
      fail('PLAN_SILENT_SUBSTITUTION', 'draft model differs from intent without an explicit mapping')
    }
  }
  assertNoSecretFieldsDeep(result, { label: 'plan success result' })
  return result
}

function assertPlanFailure(result) {
  if (!PLAN_FAILURE_CODES.includes(result.code)) {
    fail('PLAN_RESULT_INVALID', `plan failure code must be one of ${PLAN_FAILURE_CODES.join(', ')}`)
  }
  if (Object.hasOwn(result, 'draftBinding') || Object.hasOwn(result, 'mapping')) {
    fail('PLAN_RESULT_INVALID', 'plan failure must not expose a draftBinding or mapping')
  }
  if (!isPlainObject(result.details)) fail('PLAN_RESULT_INVALID', 'plan failure details must be a plain object')
  assertJsonSafe(result.details, 'plan failure details')
  assertNoSecretFieldsDeep(result, { label: 'plan failure result' })
  return result
}

/** Validate the experiment `planForMigration` result shape. */
export function assertPlanResult(result, expected = {}) {
  if (!isPlainObject(result)) fail('PLAN_RESULT_INVALID', 'plan result must be a plain object')
  if (result.ok === true) return assertPlanSuccess(result, expected)
  if (result.ok === false) return assertPlanFailure(result)
  fail('PLAN_RESULT_INVALID', 'plan result must carry boolean ok')
}

/** Validate the D5 Native target result shape. */
export function assertD5Result(result, expected = {}) {
  if (!isPlainObject(result)) fail('D5_RESULT_INVALID', 'D5 result must be a plain object')
  if (result.kind === 'write') {
    if (Object.hasOwn(result, 'diagnostic')) {
      fail('D5_RESULT_INVALID', 'D5 write result must not carry a skip diagnostic')
    }
    const draft = result.draftBinding
    assertModelBindingV1(draft, {
      ...(expected.sessionId === undefined ? {} : { sessionId: expected.sessionId }),
      ...(expected.driverId === undefined ? {} : { driverId: expected.driverId }),
    })
    if (expected.targetDriverId !== undefined && draft.driverId !== expected.targetDriverId) {
      fail('D5_RESULT_INVALID', 'D5 draft driverId does not match targetDriverId')
    }
    if (expected.targetRuntimeId !== undefined && draft.runtimeId !== expected.targetRuntimeId) {
      fail('D5_RESULT_INVALID', 'D5 draft runtimeId does not match the configured legal mapping')
    }
    if (result.mapping !== undefined) assertMapping(result.mapping, draft, expected)
    assertNoSecretFieldsDeep(result, { label: 'D5 write result' })
    return result
  }
  if (result.kind === 'skip') {
    if (!isPlainObject(result.diagnostic)) fail('D5_RESULT_INVALID', 'D5 skip result needs a diagnostic object')
    if (result.diagnostic.code !== D5_SKIP_CODE) {
      fail('D5_RESULT_INVALID', `D5 skip diagnostic code must be ${D5_SKIP_CODE}`)
    }
    if (result.bindingSkipped !== D5_BINDING_SKIPPED) {
      fail('D5_RESULT_INVALID', `D5 skip result must set bindingSkipped:"${D5_BINDING_SKIPPED}"`)
    }
    if (Object.hasOwn(result, 'draftBinding')) fail('D5_RESULT_INVALID', 'D5 skip result must not contain a draftBinding')
    if (Object.hasOwn(result, 'runtimeId')) fail('D5_RESULT_INVALID', 'D5 skip result must not contain a fabricated runtimeId')
    if (result.diagnostic.safeDetails !== undefined && !isPlainObject(result.diagnostic.safeDetails)) {
      fail('D5_RESULT_INVALID', 'D5 skip safeDetails must be a plain object')
    }
    if (result.diagnostic.safeDetails !== undefined) {
      assertJsonSafe(result.diagnostic.safeDetails, 'D5 skip safeDetails')
    }
    assertNoSecretFieldsDeep(result, { label: 'D5 skip result' })
    return result
  }
  fail('D5_RESULT_INVALID', 'D5 result kind must be "write" or "skip"')
}
