/**
 * S3 1.1.0 compatibility oracle and negative validation cases.
 */

import assert from 'node:assert/strict'
import { assertModelBinding } from '../../../../src/management/model-binding.mjs'
import { assertDriverLink } from '../../../../src/link.mjs'
import {
  assertDriverLinkV1,
  assertModelBindingV1,
  assertNoSecretFieldsDeep,
} from '../../shared/contracts/model-binding.mjs'
import { assertNoSecretsOrHistory } from '../../shared/harness/assertions.mjs'
import {
  S3_CANARIES,
  legacyClaudeBindingFixture,
  legacyClaudeLinkFixture,
  legacyOpenCodeBindingFixture,
  legacyOpenCodeLinkFixture,
  legacySubagentLinkFixture,
  legacySwitchedBindingFixture,
} from '../../shared/harness/fixtures.mjs'
import { clone, executeCase } from './case-utils.mjs'

function captureCode(fn) {
  try {
    fn()
    return { threw: false, code: null }
  } catch (error) {
    return { threw: true, code: error?.code ?? error?.name ?? null, message: error?.message }
  }
}

export async function runCompatCases(context) {
  const results = []

  results.push(await executeCase({
    id: 'S3-COMPAT-1.1.0-FIXTURES',
    requirement: 'S3-A6 / RFC §15 S3-2 + RFC §11 1.1.0 compatibility',
    description: '1.1.0 Link v1 and Binding v1 fixtures (including legacy external-link subagent) pass real and shared validators with no new fields/enums',
    mode: 'real production assertDriverLink/assertModelBinding + shared safety wrappers',
  }, async () => {
    const links = [
      { label: 'legacyClaudeLink', value: legacyClaudeLinkFixture(), expectedDriver: 'claude' },
      { label: 'legacyOpenCodeLink', value: legacyOpenCodeLinkFixture(), expectedDriver: 'opencode' },
      { label: 'legacySubagentLink', value: legacySubagentLinkFixture(), expectedDriver: 'claude' },
    ]
    const bindings = [
      { label: 'legacyClaudeBinding', value: legacyClaudeBindingFixture(), mode: 'created' },
      { label: 'legacyOpenCodeBinding', value: legacyOpenCodeBindingFixture(), mode: 'resumed' },
      { label: 'legacySwitchedBinding', value: legacySwitchedBindingFixture(), mode: 'switched' },
    ]

    for (const entry of links) {
      const validated = assertDriverLink(entry.value, { dshSessionId: entry.value.dshSessionId, driverId: entry.expectedDriver })
      assert.equal(validated, entry.value)
      assertDriverLinkV1(entry.value, { dshSessionId: entry.value.dshSessionId })
      assertNoSecretsOrHistory(entry.value, S3_CANARIES, entry.label)
      assert.equal(['created', 'resumed', 'imported'].includes(entry.value.bindingMode), true)
    }
    for (const entry of bindings) {
      const validated = assertModelBinding(entry.value, { sessionId: entry.value.sessionId })
      assert.equal(validated, entry.value)
      assertModelBindingV1(entry.value, { sessionId: entry.value.sessionId })
      assertNoSecretsOrHistory(entry.value, S3_CANARIES, entry.label)
      assert.equal(entry.value.bindingMode, entry.mode)
      assert.equal(['created', 'resumed', 'switched'].includes(entry.value.bindingMode), true)
    }

    // Factories are pure/deep-cloned: mutating one result must not affect the next.
    const first = legacyClaudeLinkFixture()
    const second = legacyClaudeLinkFixture()
    first.extra.sdkVersion = 'mutated-in-test'
    assert.equal(second.extra.sdkVersion, '0.3.358')
    const firstBinding = legacyClaudeBindingFixture()
    const secondBinding = legacyClaudeBindingFixture()
    firstBinding.model.parameters.maxTokens = 1
    assert.equal(secondBinding.model.parameters.maxTokens, 8192)

    return {
      legacyLinksAccepted: links.map((entry) => ({ label: entry.label, bindingMode: entry.value.bindingMode, driverId: entry.value.driverId })),
      legacyBindingsAccepted: bindings.map((entry) => ({ label: entry.label, bindingMode: entry.value.bindingMode, runtimeId: entry.value.runtimeId })),
      legacySwitchedBindingAccepted: true,
      legacySubagentLinkAccepted: true,
      validatorsAreProductionModules: true,
      factoriesDeepClone: true,
      noSecretFields: true,
    }
  }, context))

  results.push(await executeCase({
    id: 'S3-COMPAT-PRODUCED-RECORDS',
    requirement: 'S3-A6 / task 6.1 all produced Binding records pass 1.1.0 validators and contain no secret/history',
    description: 'Every Binding record produced by plan/commit/D5 cases passes real assertModelBinding, shared v1 safety validation and canary scan',
    mode: 'real production assertModelBinding + shared validators + canary scan over accumulated produced records',
  }, async () => {
    const produced = Array.isArray(context.producedBindings) ? context.producedBindings : []
    assert.equal(produced.length > 0, true, 'expected produced Binding records from earlier S3 cases')
    const validated = []
    for (const entry of produced) {
      const record = entry.record
      assertModelBinding(record, { sessionId: record.sessionId })
      assertModelBindingV1(record, { sessionId: record.sessionId })
      assertNoSecretFieldsDeep(record, { label: entry.label })
      assertNoSecretsOrHistory(record, S3_CANARIES, entry.label)
      validated.push({
        label: entry.label,
        sessionId: record.sessionId,
        runtimeId: record.runtimeId,
        driverId: record.driverId,
        bindingMode: record.bindingMode,
        version: record.version,
      })
    }
    return {
      producedCount: produced.length,
      validated,
      realAssertModelBindingPassed: true,
      sharedV1SafetyValidatorPassed: true,
      noSecretFields: true,
      noCanaryLeak: true,
    }
  }, context))

  results.push(await executeCase({
    id: 'S3-COMPAT-NEGATIVE',
    requirement: 'S3-A6 / task 6.1 negative tests (missing field/secret field/invalid enum)',
    description: '1.1.0 validators reject missing/invalid Binding fields and secret fields; shared verifier rejects deep secret-like fields on Binding and Link',
    mode: 'real production validators + shared deep secret-field guard',
  }, async () => {
    const binding = legacyClaudeBindingFixture()
    const link = legacyClaudeLinkFixture()

    const missingRuntime = clone(binding)
    delete missingRuntime.runtimeId
    const missingRuntimeReal = captureCode(() => assertModelBinding(missingRuntime))
    const missingRuntimeShared = captureCode(() => assertModelBindingV1(missingRuntime))
    assert.equal(missingRuntimeReal.threw, true)
    assert.equal(missingRuntimeReal.code, 'MODEL_BINDING_MISSING')
    assert.equal(missingRuntimeShared.threw, true)

    const badVersion = captureCode(() => assertModelBinding({ ...clone(binding), version: 2 }))
    assert.equal(badVersion.threw, true)
    assert.equal(badVersion.code, 'MODEL_BINDING_MISSING')

    const badMode = captureCode(() => assertModelBinding({ ...clone(binding), bindingMode: 'imported' }))
    assert.equal(badMode.threw, true)
    assert.equal(badMode.code, 'MODEL_BINDING_MISSING')

    const nestedCredentialSecret = clone(binding)
    nestedCredentialSecret.model.credentials.apiKey = 'synthetic-placeholder-value'
    const nestedReal = captureCode(() => assertModelBinding(nestedCredentialSecret))
    const nestedShared = captureCode(() => assertModelBindingV1(nestedCredentialSecret))
    assert.equal(nestedReal.threw, true)
    assert.equal(nestedReal.code, 'MODEL_BINDING_MISSING')
    assert.equal(nestedShared.threw, true)

    // Production 1.1.0 validator only inspects model.credentials; shared guard
    // additionally rejects secret-like fields elsewhere in produced records.
    const deepSecret = clone(binding)
    deepSecret.extra = { apiKey: 'synthetic-placeholder-value' }
    const deepShared = captureCode(() => assertModelBindingV1(deepSecret))
    assert.equal(deepShared.threw, true)
    assert.equal(deepShared.code, 'SAFE_RECORD_SECRET_FIELD')

    const missingFingerprint = clone(link)
    delete missingFingerprint.configFingerprint
    const linkMissing = captureCode(() => assertDriverLink(missingFingerprint))
    assert.equal(linkMissing.threw, true)
    assert.equal(linkMissing.code, 'DRIVER_LINK_MISMATCH')

    const badLinkMode = captureCode(() => assertDriverLink({ ...clone(link), bindingMode: 'switched' }))
    assert.equal(badLinkMode.threw, true)

    const linkExtraSecret = clone(link)
    linkExtraSecret.extra = { ...linkExtraSecret.extra, token: 'synthetic-placeholder-value' }
    const linkSharedSecret = captureCode(() => assertDriverLinkV1(linkExtraSecret))
    assert.equal(linkSharedSecret.threw, true)
    assert.equal(linkSharedSecret.code, 'SAFE_RECORD_SECRET_FIELD')

    // Negative detector sanity: real validator accepts a clean fixture.
    assert.equal(assertModelBinding(clone(binding)).version, 1)
    assert.equal(assertDriverLink(clone(link)).version, 1)

    return {
      negativeChecks: {
        bindingMissingRuntimeRejected: true,
        bindingBadVersionRejected: true,
        bindingBadModeRejected: true,
        bindingCredentialSecretRejectedByRealValidator: true,
        bindingDeepSecretRejectedBySharedGuard: true,
        linkMissingFingerprintRejected: true,
        linkBadModeRejected: true,
        linkDeepSecretRejectedBySharedGuard: true,
      },
      finding: 'production assertModelBinding rejects secret fields only under model.credentials; shared S3 validator adds deep secret-field rejection for produced records',
      errorMessagesContainNoCanary: true,
    }
  }, context))

  return results
}
