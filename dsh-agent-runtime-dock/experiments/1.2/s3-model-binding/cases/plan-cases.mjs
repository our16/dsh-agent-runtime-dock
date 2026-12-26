/**
 * S3 plan prototype cases: five plan outcomes, zero Binding writes, no silent
 * model substitution, explicit mapping preview metadata.
 */

import assert from 'node:assert/strict'
import { RuntimeModelResolver } from '../../../../src/management/model-resolver.mjs'
import { ModelAdapterRegistry } from '../../../../src/management/model-adapters.mjs'
import { RuntimeRegistry } from '../../../../src/management/runtime-registry.mjs'
import {
  assertPlanResult,
  modelRefFromModel,
} from '../../shared/contracts/model-binding.mjs'
import { legacyOpenCodeBindingFixture } from '../../shared/harness/fixtures.mjs'
import { DEFAULT_MAPPING_TABLE, normalizeMappingTable, planForMigration } from '../plan-spike.mjs'
import { resolveSessionModelIntent } from '../intent.mjs'
import { createSpikeModelSource } from '../model-source-fixture.mjs'
import { createBindingLogStore } from '../commit-spike.mjs'
import { executeCase, snapshotStore } from './case-utils.mjs'

const PLAN_CLOCK = 1_700_001_000_000

function selectionIntent(provider, model, reasoningEffort) {
  const data = { provider, model, ...(reasoningEffort === undefined ? {} : { reasoningEffort }) }
  return resolveSessionModelIntent(
    [{ seq: 0, time: 1_700_000_000_000, type: 'model/selection', data }],
    undefined,
    undefined,
  )
}

function createPlanHarness({ sourceOptions = {}, initialBinding = legacyOpenCodeBindingFixture() } = {}) {
  const sessionId = initialBinding.sessionId
  const { source, state } = createSpikeModelSource(sourceOptions)
  const resolver = new RuntimeModelResolver({ source })
  const adapters = new ModelAdapterRegistry()
  const runtimeRegistry = new RuntimeRegistry()
  const store = createBindingLogStore({ initialRecords: [initialBinding] })
  return { sessionId, source, state, resolver, adapters, runtimeRegistry, store }
}

async function executePlan(harness, input) {
  const { sessionId, resolver, adapters, runtimeRegistry, store } = harness
  const before = snapshotStore(store, sessionId)
  const result = await planForMigration({
    sessionId,
    resolver,
    adapters,
    runtimeRegistry,
    store,
    now: PLAN_CLOCK,
    ...input,
  })
  const after = snapshotStore(store, sessionId)
  return { before, after, result }
}

function assertZeroWrites(before, after, label) {
  assert.equal(before.counters.writeCalls, 0, `${label}: before writeCalls must be 0`)
  assert.equal(after.counters.writeCalls, 0, `${label}: plan must not call store.write`)
  assert.equal(after.counters.successfulWrites, 0, `${label}: plan must not commit any Binding`)
  assert.equal(after.counters.failedWriteCalls, 0, `${label}: plan must not attempt writes`)
  assert.deepEqual(after.latest, before.latest, `${label}: latest effective Binding must stay unchanged`)
  assert.deepEqual(after.history, before.history, `${label}: Binding history must stay unchanged`)
  assert.equal(after.history.length, 1, `${label}: old Binding record must remain the only record`)
}

function recordProduced(context, label, binding) {
  if (typeof context.recordProducedBinding === 'function') context.recordProducedBinding(label, binding)
}

export async function runPlanCases(context) {
  const results = []

  results.push(await executeCase({
    id: 'S3-PLAN-COMPATIBLE',
    requirement: 'S3-A1 / RFC §15 S3-1 compatible',
    description: 'Compatible same-model plan returns target draft Binding, mapping absent, zero Binding writes',
    mode: 'real resolver/adapters/registry/ModelBinding builder + write-spy append-only store + synthetic source',
  }, async () => {
    const harness = createPlanHarness()
    const intent = selectionIntent('deepseek-official', 'deepseek-flash')
    const intentRef = { providerId: intent.providerId, modelId: intent.modelId }
    const { before, after, result } = await executePlan(harness, {
      targetDriverId: 'claude',
      targetRuntimeId: 'claude-code',
      intent,
      mappingTable: undefined,
    })
    assertPlanResult(result, {
      sessionId: harness.sessionId,
      targetDriverId: 'claude',
      targetRuntimeId: 'claude-code',
      intentModelRef: intentRef,
    })
    assertZeroWrites(before, after, 'S3-PLAN-COMPATIBLE')
    assert.equal(result.ok, true)
    assert.equal(result.mapping, undefined)
    assert.equal(result.draftBinding.model.providerId, 'deepseek-official')
    assert.equal(result.draftBinding.model.modelId, 'deepseek-flash')
    assert.equal(result.draftBinding.bindingMode, 'switched')
    assert.equal(result.draftBinding.driverId, 'claude')
    assert.equal(result.draftBinding.runtimeId, 'claude-code')
    assert.equal(result.draftBinding.createdAt, before.latest.createdAt)
    recordProduced(context, 'S3-PLAN-COMPATIBLE:draftBinding', result.draftBinding)
    return {
      outcome: 'compatible',
      result,
      before,
      after,
      writes: { writeCalls: after.counters.writeCalls, latestUnchanged: true },
    }
  }, context))

  results.push(await executeCase({
    id: 'S3-PLAN-INCOMPATIBLE',
    requirement: 'S3-A1/S3-A3 / RFC §15 S3-1 incompatible',
    description: 'Agent target adapter rejects non-Anthropic endpoint with MODEL_INCOMPATIBLE, no draft, zero writes',
    mode: 'real Claude adapter checkCompatibility + synthetic non-Anthropic endpoint fixture + write-spy store',
  }, async () => {
    const harness = createPlanHarness({ sourceOptions: { deepseekBaseURL: 'http://127.0.0.1:11434/v1' } })
    const intent = selectionIntent('deepseek-official', 'deepseek-flash')
    const { before, after, result } = await executePlan(harness, {
      targetDriverId: 'claude',
      targetRuntimeId: 'claude-code',
      intent,
      mappingTable: [],
    })
    assertPlanResult(result)
    assertZeroWrites(before, after, 'S3-PLAN-INCOMPATIBLE')
    assert.equal(result.ok, false)
    assert.equal(result.code, 'MODEL_INCOMPATIBLE')
    assert.equal(Object.hasOwn(result, 'draftBinding'), false)
    assert.equal(result.details.model.providerId, 'deepseek-official')
    assert.equal(result.details.model.modelId, 'deepseek-flash')
    assert.equal(result.details.mappingDeclared, false)
    const endpointCheck = result.details.compatibility.checks.find((check) => check.id === 'endpoint')
    assert.equal(endpointCheck?.ok, false)
    return {
      outcome: 'incompatible',
      result,
      before,
      after,
      writes: { writeCalls: after.counters.writeCalls, latestUnchanged: true },
    }
  }, context))

  results.push(await executeCase({
    id: 'S3-PLAN-UNMAPPED',
    requirement: 'S3-A1/S3-A3 / RFC §15 S3-1 no mapping',
    description: 'Target without native provider/model support and empty default mapping returns MODEL_UNMAPPED, zero writes',
    mode: 'real production Pi adapter/registry fail-closed compatibility + empty mapping table + write-spy store',
  }, async () => {
    const harness = createPlanHarness()
    const intent = selectionIntent('deepseek-official', 'deepseek-flash')
    const { before, after, result } = await executePlan(harness, {
      targetDriverId: 'pi',
      targetRuntimeId: 'pi',
      intent,
    })
    assertPlanResult(result)
    assertZeroWrites(before, after, 'S3-PLAN-UNMAPPED')
    assert.equal(DEFAULT_MAPPING_TABLE.length, 0)
    assert.equal(normalizeMappingTable(undefined).length, 0)
    assert.equal(result.ok, false)
    assert.equal(result.code, 'MODEL_UNMAPPED')
    assert.equal(Object.hasOwn(result, 'draftBinding'), false)
    assert.equal(result.details.mappingDeclared, false)
    assert.equal(result.details.targetRuntimeId, 'pi')
    const providerCheck = result.details.compatibility.checks.find((check) => check.id === 'provider')
    assert.equal(providerCheck?.ok, false)
    return {
      outcome: 'unmapped',
      defaultMappingTableLength: DEFAULT_MAPPING_TABLE.length,
      result,
      before,
      after,
      writes: { writeCalls: after.counters.writeCalls, latestUnchanged: true },
    }
  }, context))

  results.push(await executeCase({
    id: 'S3-PLAN-CREDENTIAL-MISSING',
    requirement: 'S3-A1/S3-A3 / RFC §15 S3-1 missing credential',
    description: 'Compatible mapped model with unconfigured credential returns CREDENTIAL_MISSING and no committable draft',
    mode: 'real resolver credential flag + Claude adapter compatibility + injected credential status fixture + write-spy store',
  }, async () => {
    const harness = createPlanHarness({ sourceOptions: { credentials: { DEEPSEEK_API_KEY: false } } })
    const intent = selectionIntent('deepseek-official', 'deepseek-flash')
    const { before, after, result } = await executePlan(harness, {
      targetDriverId: 'claude',
      targetRuntimeId: 'claude-code',
      intent,
      mappingTable: [],
    })
    assertPlanResult(result)
    assertZeroWrites(before, after, 'S3-PLAN-CREDENTIAL-MISSING')
    assert.equal(result.ok, false)
    assert.equal(result.code, 'CREDENTIAL_MISSING')
    assert.equal(Object.hasOwn(result, 'draftBinding'), false)
    assert.equal(result.details.secretRef, 'DEEPSEEK_API_KEY')
    assert.equal(result.details.mappingDeclared, false)
    const credentialCheck = result.details.compatibility.checks.find((check) => check.id === 'credential')
    assert.equal(credentialCheck?.ok, false)
    return {
      outcome: 'credential-missing',
      result,
      before,
      after,
      writes: { writeCalls: after.counters.writeCalls, latestUnchanged: true },
    }
  }, context))

  results.push(await executeCase({
    id: 'S3-PLAN-EXPLICIT-MAPPING',
    requirement: 'S3-A1/S3-A3 / RFC §15 S3-1 mapped + D2 no silent substitution',
    description: 'Unsupported intent fails without mapping and only succeeds with declared mapping returning {from,to,declared:true}, zero writes',
    mode: 'real resolver/adapter compatibility + explicit experiment mapping table + write-spy store',
  }, async () => {
    const harness = createPlanHarness()
    const intent = selectionIntent('legacy-official', 'legacy-chat')
    const intentRef = { providerId: 'legacy-official', modelId: 'legacy-chat' }
    const mappingTable = [{
      from: { providerId: 'legacy-official', modelId: 'legacy-chat' },
      to: { providerId: 'deepseek-official', modelId: 'deepseek-flash' },
    }]

    // Control: empty default mapping must not silently substitute another model.
    const control = await executePlan(harness, {
      targetDriverId: 'claude',
      targetRuntimeId: 'claude-code',
      intent,
      mappingTable: DEFAULT_MAPPING_TABLE,
    })
    assertPlanResult(control.result)
    assertZeroWrites(control.before, control.after, 'S3-PLAN-EXPLICIT-MAPPING:control')
    assert.equal(control.result.ok, false)
    assert.equal(control.result.code, 'MODEL_INCOMPATIBLE')
    assert.equal(Object.hasOwn(control.result, 'draftBinding'), false)
    assert.equal(control.result.details.mappingDeclared, false)

    // Explicit declared mapping: target model differs only through the declared mapping.
    const mapped = await executePlan(harness, {
      targetDriverId: 'claude',
      targetRuntimeId: 'claude-code',
      intent,
      mappingTable,
    })
    assertPlanResult(mapped.result, {
      sessionId: harness.sessionId,
      targetDriverId: 'claude',
      targetRuntimeId: 'claude-code',
      intentModelRef: intentRef,
    })
    assertZeroWrites(mapped.before, mapped.after, 'S3-PLAN-EXPLICIT-MAPPING:mapped')
    assert.equal(mapped.result.ok, true)
    assert.deepEqual(mapped.result.mapping, {
      from: intentRef,
      to: { providerId: 'deepseek-official', modelId: 'deepseek-flash' },
      declared: true,
    })
    assert.equal(mapped.result.draftBinding.model.providerId, 'deepseek-official')
    assert.equal(mapped.result.draftBinding.model.modelId, 'deepseek-flash')
    assert.equal(modelRefFromModel(mapped.result.draftBinding.model).modelId !== intentRef.modelId, true)
    recordProduced(context, 'S3-PLAN-EXPLICIT-MAPPING:draftBinding', mapped.result.draftBinding)

    return {
      outcome: 'explicit-mapping',
      defaultMappingTableLength: DEFAULT_MAPPING_TABLE.length,
      withoutMapping: {
        result: control.result,
        before: control.before,
        after: control.after,
        writes: { writeCalls: control.after.counters.writeCalls, latestUnchanged: true },
      },
      withMapping: {
        result: mapped.result,
        before: mapped.before,
        after: mapped.after,
        writes: { writeCalls: mapped.after.counters.writeCalls, latestUnchanged: true },
      },
      silentSubstitutionObserved: false,
    }
  }, context))

  return results
}
