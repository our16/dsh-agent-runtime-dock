/**
 * S3 D5 Native target binding cases.
 *
 * D5-B inspects the real production runtime/model-adapter registries and
 * proves the default skip branch. D5-A injects an experiment-only registry and
 * test adapter to validate the write branch; this is never added to
 * production defaults and is not evidence of a production Native mapping.
 */

import assert from 'node:assert/strict'
import { RuntimeModelResolver } from '../../../../src/management/model-resolver.mjs'
import { ModelAdapterRegistry } from '../../../../src/management/model-adapters.mjs'
import { RuntimeRegistry } from '../../../../src/management/runtime-registry.mjs'
import { assertModelBinding } from '../../../../src/management/model-binding.mjs'
import { hasDshPackages, registerDshResolver } from '../../../../test-support/dsh.mjs'
import {
  D5_BINDING_SKIPPED,
  D5_SKIP_CODE,
  assertD5Result,
  assertModelBindingV1,
} from '../../shared/contracts/model-binding.mjs'
import {
  legacyClaudeBindingFixture,
  S3_CANARIES,
} from '../../shared/harness/fixtures.mjs'
import { inspectNativeMapping, planNativeBinding } from '../plan-spike.mjs'
import { resolveSessionModelIntent, summarizeIntent } from '../intent.mjs'
import { createBindingLogStore, commitBinding } from '../commit-spike.mjs'
import { createSpikeModelSource } from '../model-source-fixture.mjs'
import { executeCase, summarizeBinding } from './case-utils.mjs'

const D5_CLOCK = 1_700_004_000_000

function blockedError(message) {
  const error = new Error(message)
  error.code = 'BLOCKED_ENV'
  return error
}

async function loadNativeConstants() {
  if (!hasDshPackages()) {
    throw blockedError('DSH 0.3.0-rc.5 packages are unavailable; cannot verify production Native Driver constants')
  }
  registerDshResolver()
  const native = await import('../../../../src/native-driver.mjs')
  return { NATIVE_DRIVER_ID: native.NATIVE_DRIVER_ID, NATIVE_RUNTIME_KIND: native.NATIVE_RUNTIME_KIND }
}

function makeInjectedNativeTestAdapter(targetRuntimeId) {
  const adapter = {
    id: 'native-s3-test-adapter',
    runtimeId: targetRuntimeId,
    displayName: 'Native S3 injected test adapter (experiment only)',
    verified: true,
    runtimeModes: ['embedded'],
    supportedProviders: ['deepseek-official', 'legacy-official'],
    acceptsCustomProviders: true,
    requiresEndpoint: true,
    requiresCredential: true,
    requiresTempDir: false,
    capabilities: { toolCalls: true, streaming: true },
    minContextWindow: 0,
    parameters: {
      temperature: { support: 'mapped', target: 'test-only' },
      topP: { support: 'mapped', target: 'test-only' },
      maxTokens: { support: 'mapped', target: 'test-only' },
      contextWindow: { support: 'metadata', target: 'test-only' },
      reasoningEffort: { support: 'mapped', target: 'test-only' },
    },
    checkCompatibility(config, options = {}) {
      const checks = []
      const reasons = []
      const add = (id, ok, message) => {
        checks.push({ id, ok: Boolean(ok), ...(ok ? {} : { message: message ?? `check ${id} failed` }) })
        if (!ok) reasons.push({ code: `CHECK_${id.toUpperCase()}`, message: message ?? `check ${id} failed` })
      }
      add('provider', typeof config?.providerId === 'string' && config.providerId.length > 0, 'provider is missing')
      add('endpoint', typeof config?.endpoint === 'string' && /^https?:\/\//.test(config.endpoint), 'endpoint must be http(s)')
      add('modelId', typeof config?.modelId === 'string' && config.modelId.length > 0 && !/[\s"\\]/.test(config.modelId), 'model id is invalid')
      const credentialConfigured = config?.credentials?.configured === true || options.credentialConfigured === true
      add(
        'credential',
        typeof config?.credentials?.secretRef === 'string'
          && config.credentials.secretRef.length > 0
          && credentialConfigured,
        'credential reference is missing or not configured',
      )
      add('toolCalls', adapter.capabilities.toolCalls === true)
      add('streaming', adapter.capabilities.streaming === true)
      return {
        adapterId: adapter.id,
        runtimeId: adapter.runtimeId,
        adapterVerified: true,
        compatible: reasons.length === 0,
        checks,
        reasons,
        unsupportedParameters: [],
      }
    },
    describe() {
      return {
        id: adapter.id,
        runtimeId: adapter.runtimeId,
        displayName: adapter.displayName,
        verified: true,
        runtimeModes: [...adapter.runtimeModes],
        supportedProviders: [...adapter.supportedProviders],
        acceptsCustomProviders: true,
        requiresEndpoint: true,
        requiresCredential: true,
        capabilities: { ...adapter.capabilities },
        parameters: JSON.parse(JSON.stringify(adapter.parameters)),
        injectionScope: 'experiment-only test mapping; not registered in production defaults',
      }
    },
  }
  return adapter
}

function makeInjectedNativeDefinition(runtimeId, adapterId) {
  return {
    id: runtimeId,
    name: 'Native (S3 injected test mapping)',
    description: 'Experiment-only Native management runtime used to exercise D5 write branch',
    driverId: runtimeId,
    adapterId,
    runtimeMode: 'embedded',
    supportedModes: ['embedded'],
    capabilities: {
      toolCalls: true,
      streaming: true,
      nativeSessionResume: true,
      hostToolBridge: false,
    },
  }
}

function selectionIntent() {
  return resolveSessionModelIntent(
    [{
      seq: 0,
      time: 1_700_000_000_000,
      type: 'model/selection',
      data: { provider: 'deepseek-official', model: 'deepseek-flash' },
    }],
    undefined,
    undefined,
  )
}

export async function runNativeBindingCases(context) {
  const results = []
  const nativeConstants = await loadNativeConstants()
  const nativeDriverId = nativeConstants.NATIVE_DRIVER_ID

  results.push(await executeCase({
    id: 'S3-D5-REGISTRY',
    requirement: 'S3-A5 / task 5.1 inspect real runtime registry/model adapters',
    description: 'Real production runtime/adapter registries have no Native management runtimeId or Native model adapter mapping',
    mode: 'real production RuntimeRegistry + ModelAdapterRegistry + createNativeDriver constants',
  }, async () => {
    const runtimeRegistry = new RuntimeRegistry()
    const adapters = new ModelAdapterRegistry()
    const inspection = inspectNativeMapping({ runtimeRegistry, adapters, targetDriverId: nativeDriverId })
    assert.deepEqual(inspection.runtimeIds, ['claude-code', 'opencode', 'pi'])
    assert.deepEqual(inspection.adapterIds, ['claude', 'opencode', 'pi'])
    assert.deepEqual(inspection.nativeRuntimeCandidates, [])
    assert.deepEqual(inspection.nativeAdapterCandidates, [])
    assert.equal(inspection.nativeMappingAvailable, false)
    assert.equal(nativeConstants.NATIVE_DRIVER_ID, 'native')
    assert.equal(nativeConstants.NATIVE_RUNTIME_KIND, 'dsh-native')
    assert.equal(inspection.runtimeDriverIds['claude-code'], 'claude')
    assert.equal(inspection.runtimeDriverIds.opencode, 'opencode')
    assert.equal(inspection.runtimeDriverIds.pi, 'pi')
    return {
      productionNativeDriver: {
        driverId: nativeConstants.NATIVE_DRIVER_ID,
        runtimeKind: nativeConstants.NATIVE_RUNTIME_KIND,
      },
      inspection,
      defaultD5Branch: 'skip',
      fabricationObserved: false,
    }
  }, context))

  results.push(await executeCase({
    id: 'S3-D5-A-LEGAL-MAPPING',
    requirement: 'S3-A5 / task 5.2 D5-A injected legal Native test mapping -> write v1 Binding',
    description: 'With an experiment-only configured legal Native mapping, planning writes a draft and explicit commit persists a v1-valid Native Binding',
    mode: 'real plan/validator + experiment-only injected registry/adapter + append-only store',
  }, async () => {
    const productionRuntimeRegistry = new RuntimeRegistry()
    const productionAdapters = new ModelAdapterRegistry()
    const productionBefore = inspectNativeMapping({
      runtimeRegistry: productionRuntimeRegistry,
      adapters: productionAdapters,
      targetDriverId: nativeDriverId,
    })
    assert.equal(productionBefore.nativeMappingAvailable, false)

    const injectedAdapter = makeInjectedNativeTestAdapter(nativeDriverId)
    const injectedRuntimeRegistry = new RuntimeRegistry({
      definitions: [makeInjectedNativeDefinition(nativeDriverId, injectedAdapter.id)],
    })
    const injectedAdapters = new ModelAdapterRegistry([injectedAdapter])
    const injectedInspection = inspectNativeMapping({
      runtimeRegistry: injectedRuntimeRegistry,
      adapters: injectedAdapters,
      targetDriverId: nativeDriverId,
    })
    assert.equal(injectedInspection.nativeMappingAvailable, true)
    assert.deepEqual(injectedInspection.nativeRuntimeCandidates, ['native'])
    assert.deepEqual(injectedInspection.nativeAdapterCandidates, [injectedAdapter.id])

    const { source } = createSpikeModelSource()
    const resolver = new RuntimeModelResolver({ source })
    const oldBinding = legacyClaudeBindingFixture()
    const store = createBindingLogStore({ initialRecords: [oldBinding] })
    const before = store.snapshot(oldBinding.sessionId)
    const intent = selectionIntent()

    const d5 = await planNativeBinding({
      sessionId: oldBinding.sessionId,
      targetDriverId: nativeDriverId,
      intent,
      mappingTable: [],
      resolver,
      adapters: injectedAdapters,
      runtimeRegistry: injectedRuntimeRegistry,
      store,
      now: D5_CLOCK,
    })
    assertD5Result(d5, {
      sessionId: oldBinding.sessionId,
      targetDriverId: nativeDriverId,
      targetRuntimeId: nativeDriverId,
    })
    assert.equal(d5.kind, 'write')
    assert.equal(d5.draftBinding.runtimeId, nativeDriverId)
    assert.equal(d5.draftBinding.driverId, nativeDriverId)
    assert.equal(d5.draftBinding.bindingMode, 'switched')
    assert.equal(store.counters().writeCalls, 0, 'D5 plan must not write before explicit commit')
    const beforeCommit = store.snapshot(oldBinding.sessionId)

    const committed = await commitBinding({ draftBinding: d5.draftBinding, store })
    assertModelBinding(committed, { sessionId: oldBinding.sessionId, driverId: nativeDriverId })
    assertModelBindingV1(committed, { sessionId: oldBinding.sessionId, driverId: nativeDriverId })
    const after = store.snapshot(oldBinding.sessionId)
    assert.equal(after.counters.writeCalls, 1)
    assert.equal(after.history.length, 2)
    assert.deepEqual(after.history[0], oldBinding)
    assert.deepEqual(after.latest, committed)
    assert.equal(committed.runtimeId, nativeDriverId)
    assert.equal(committed.bindingMode, 'switched')
    assert.equal(JSON.stringify(committed).includes(S3_CANARIES.secrets[0]), false)

    const productionAfter = inspectNativeMapping({
      runtimeRegistry: productionRuntimeRegistry,
      adapters: productionAdapters,
      targetDriverId: nativeDriverId,
    })
    assert.deepEqual(productionAfter, productionBefore, 'production registries must remain unchanged')
    if (typeof context.recordProducedBinding === 'function') {
      context.recordProducedBinding('S3-D5-A:committedBinding', committed)
    }
    return {
      injectedTestMapping: true,
      injectionScope: 'experiment-only runtime registry + test adapter; never registered in production defaults',
      intent: summarizeIntent(intent),
      injectedInspection,
      productionInspectionBefore: productionBefore,
      productionInspectionAfter: productionAfter,
      productionRegistriesUnchanged: true,
      d5Result: { kind: d5.kind, draftBinding: d5.draftBinding },
      before,
      beforeCommit,
      after,
      committedBinding: committed,
      validator: { productionAssertModelBinding: 'PASS', sharedV1SafetyValidator: 'PASS', noSecretFields: true },
      writes: { beforeCommitWriteCalls: beforeCommit.counters.writeCalls, afterCommitWriteCalls: after.counters.writeCalls },
    }
  }, context))

  results.push(await executeCase({
    id: 'S3-D5-B-DEFAULT-SKIP',
    requirement: 'S3-A5 / task 5.3-5.4 D5-B default no legal Native mapping -> skip + diagnostic',
    description: 'Production default registries have no legal Native mapping; planning returns skip + NATIVE_BINDING_MAPPING_UNAVAILABLE, zero writes, no fabricated runtimeId, no reuse of old binding',
    mode: 'real production RuntimeRegistry + ModelAdapterRegistry + append-only store + real plan native decision',
  }, async () => {
    const runtimeRegistry = new RuntimeRegistry()
    const adapters = new ModelAdapterRegistry()
    const inspection = inspectNativeMapping({ runtimeRegistry, adapters, targetDriverId: nativeDriverId })
    assert.equal(inspection.nativeMappingAvailable, false)

    const { source } = createSpikeModelSource()
    const resolver = new RuntimeModelResolver({ source })
    const oldBinding = legacyClaudeBindingFixture()
    const store = createBindingLogStore({ initialRecords: [oldBinding] })
    const before = store.snapshot(oldBinding.sessionId)
    const intent = selectionIntent()

    const d5 = await planNativeBinding({
      sessionId: oldBinding.sessionId,
      targetDriverId: nativeDriverId,
      intent,
      mappingTable: [],
      resolver,
      adapters,
      runtimeRegistry,
      store,
      now: D5_CLOCK,
    })
    assertD5Result(d5, { targetDriverId: nativeDriverId })
    assert.equal(d5.kind, 'skip')
    assert.equal(d5.bindingSkipped, D5_BINDING_SKIPPED)
    assert.equal(d5.diagnostic.code, D5_SKIP_CODE)
    assert.equal(Object.hasOwn(d5, 'draftBinding'), false)
    assert.equal(Object.hasOwn(d5, 'runtimeId'), false)
    assert.equal(d5.diagnostic.safeDetails.nativeMappingAvailable, false)

    const after = store.snapshot(oldBinding.sessionId)
    assert.equal(after.counters.writeCalls, 0)
    assert.equal(after.counters.successfulWrites, 0)
    assert.equal(after.counters.failedWriteCalls, 0)
    assert.equal(after.history.length, 1)
    assert.deepEqual(after.latest, oldBinding)
    assert.deepEqual(after.history, before.history)
    assert.notEqual(after.latest.runtimeId, nativeDriverId, 'old source binding must not become Native binding')
    assert.equal(after.latest.runtimeId, 'claude-code')
    assert.equal(after.latest.driverId, 'claude')

    const productionAfter = inspectNativeMapping({ runtimeRegistry, adapters, targetDriverId: nativeDriverId })
    assert.deepEqual(productionAfter, inspection, 'D5-B must not mutate registries or add an adapter')
    return {
      d5Result: d5,
      diagnosticCode: d5.diagnostic.code,
      bindingSkipped: d5.bindingSkipped,
      inspection,
      productionAfter,
      before,
      after,
      noFabricatedRuntimeId: true,
      noAdapterCreated: true,
      oldBindingNotReusedAsNative: true,
      oldBindingSummary: summarizeBinding(oldBinding),
      writes: {
        writeCalls: after.counters.writeCalls,
        successfulWrites: after.counters.successfulWrites,
        failedWriteCalls: after.counters.failedWriteCalls,
      },
    }
  }, context))

  return results
}
