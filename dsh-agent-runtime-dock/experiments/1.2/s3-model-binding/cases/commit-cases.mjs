/**
 * S3 commit and pre-commit isolation cases.
 */

import assert from 'node:assert/strict'
import { RuntimeModelResolver } from '../../../../src/management/model-resolver.mjs'
import { ModelAdapterRegistry } from '../../../../src/management/model-adapters.mjs'
import { RuntimeRegistry } from '../../../../src/management/runtime-registry.mjs'
import { assertModelBinding } from '../../../../src/management/model-binding.mjs'
import { assertModelBindingV1, assertPlanResult } from '../../shared/contracts/model-binding.mjs'
import { assertLogAppendOnly } from '../../shared/harness/assertions.mjs'
import {
  legacyOpenCodeBindingFixture,
  openCodeHistoryFixture,
  S3_CANARIES,
} from '../../shared/harness/fixtures.mjs'
import { planForMigration } from '../plan-spike.mjs'
import { resolveSessionModelIntent, summarizeIntent } from '../intent.mjs'
import { createBindingLogStore, commitBinding } from '../commit-spike.mjs'
import { createSpikeModelSource } from '../model-source-fixture.mjs'
import { clone, executeCase, summarizeBinding } from './case-utils.mjs'

const COMMIT_CLOCK = 1_700_003_000_000

async function createCommitHarness({ sourceOptions = {}, sourceBinding = legacyOpenCodeBindingFixture() } = {}) {
  const { source, state } = createSpikeModelSource(sourceOptions)
  const resolver = new RuntimeModelResolver({ source })
  const adapters = new ModelAdapterRegistry()
  const runtimeRegistry = new RuntimeRegistry()
  const events = openCodeHistoryFixture({ sessionId: sourceBinding.sessionId, includeSelection: true }).events
  const defaultConfig = await resolver.resolveCurrent()
  const intent = resolveSessionModelIntent(events, sourceBinding, defaultConfig)
  const store = createBindingLogStore({ initialRecords: [sourceBinding] })
  return { source, state, resolver, adapters, runtimeRegistry, events, defaultConfig, intent, store, sourceBinding }
}

async function planMigration(harness) {
  return planForMigration({
    sessionId: harness.sourceBinding.sessionId,
    targetDriverId: 'claude',
    targetRuntimeId: 'claude-code',
    intent: harness.intent,
    mappingTable: [],
    resolver: harness.resolver,
    adapters: harness.adapters,
    runtimeRegistry: harness.runtimeRegistry,
    store: harness.store,
    now: COMMIT_CLOCK,
  })
}

function recordProduced(context, label, binding) {
  if (typeof context.recordProducedBinding === 'function') context.recordProducedBinding(label, binding)
}

export async function runCommitCases(context) {
  const results = []

  results.push(await executeCase({
    id: 'S3-COMMIT-SUCCESS',
    requirement: 'S3-A4 / RFC §15 S3-2 explicit commit success + 1.1.0 validator',
    description: 'Explicit commit writes target Binding (bindingMode switched, target driver/runtime), preserves old record, 1.1.0 validator accepts it',
    mode: 'real plan/resolvers/adapters + real assertModelBinding validator + append-only write-spy store',
  }, async () => {
    const harness = await createCommitHarness()
    const sessionId = harness.sourceBinding.sessionId
    const before = harness.store.snapshot(sessionId)
    assert.deepEqual(before.latest, harness.sourceBinding)
    assert.equal(before.history.length, 1)
    assert.equal(harness.intent.source, 'model-selection')
    assert.equal(summarizeIntent(harness.intent).modelId, 'deepseek-flash')

    const plan = await planMigration(harness)
    assertPlanResult(plan, {
      sessionId,
      targetDriverId: 'claude',
      targetRuntimeId: 'claude-code',
      intentModelRef: { providerId: 'deepseek-official', modelId: 'deepseek-flash' },
    })
    assert.equal(plan.ok, true)
    assert.equal(plan.draftBinding.bindingMode, 'switched')
    assert.equal(harness.store.counters().writeCalls, 0, 'plan must not write before explicit commit')
    const beforeCommit = harness.store.snapshot(sessionId)
    assert.deepEqual(beforeCommit.latest, harness.sourceBinding)

    const committed = await commitBinding({ draftBinding: plan.draftBinding, store: harness.store })
    assertModelBinding(committed, { sessionId })
    assertModelBindingV1(committed, { sessionId, driverId: 'claude' })
    assert.equal(committed.bindingMode, 'switched')
    assert.equal(committed.driverId, 'claude')
    assert.equal(committed.runtimeId, 'claude-code')
    assert.equal(committed.model.providerId, 'deepseek-official')
    assert.equal(committed.model.modelId, 'deepseek-flash')
    assert.equal(committed.createdAt, harness.sourceBinding.createdAt)
    assert.equal(Number.isFinite(committed.updatedAt), true)
    assert.equal(JSON.stringify(committed).includes(S3_CANARIES.secrets[0]), false)

    const after = harness.store.snapshot(sessionId)
    assert.equal(after.counters.writeCalls, 1)
    assert.equal(after.counters.successfulWrites, 1)
    assert.equal(after.counters.failedWriteCalls, 0)
    assert.equal(after.history.length, 2)
    assert.deepEqual(after.history[0], harness.sourceBinding, 'old Binding record must remain readable in append-only log')
    assert.deepEqual(after.latest, committed)
    assert.deepEqual(after.history[1], committed)
    recordProduced(context, 'S3-COMMIT-SUCCESS:draftBinding', plan.draftBinding)
    recordProduced(context, 'S3-COMMIT-SUCCESS:committedBinding', committed)

    return {
      intent: summarizeIntent(harness.intent),
      before,
      beforeCommit,
      after,
      committedBinding: committed,
      validator: {
        productionAssertModelBinding: 'PASS',
        sharedV1SafetyValidator: 'PASS',
        oldRecordPreserved: true,
        noSecretFields: true,
        secretCanaryAbsent: true,
      },
      writes: {
        beforeCommitWriteCalls: beforeCommit.counters.writeCalls,
        afterCommitWriteCalls: after.counters.writeCalls,
      },
    }
  }, context))

  results.push(await executeCase({
    id: 'S3-COMMIT-PLAN-FAILURE',
    requirement: 'S3-A4 / RFC §15 S3-3 pre-commit failure (plan fails)',
    description: 'Failed plan never commits; latest Binding and log remain source driver/runtime',
    mode: 'real plan/resolvers/adapters + append-only store',
  }, async () => {
    const harness = await createCommitHarness({
      sourceOptions: { deepseekBaseURL: 'http://127.0.0.1:11434/v1' },
    })
    const sessionId = harness.sourceBinding.sessionId
    const before = harness.store.snapshot(sessionId)
    const plan = await planMigration(harness)
    assertPlanResult(plan)
    assert.equal(plan.ok, false)
    assert.equal(plan.code, 'MODEL_INCOMPATIBLE')
    assert.equal(Object.hasOwn(plan, 'draftBinding'), false)
    const after = harness.store.snapshot(sessionId)
    assert.equal(after.counters.writeCalls, 0)
    assert.equal(after.counters.successfulWrites, 0)
    assert.equal(after.history.length, 1)
    assert.deepEqual(after.latest, harness.sourceBinding)
    assert.deepEqual(after.history, before.history)
    assert.equal(after.latest.runtimeId, 'opencode')
    assert.equal(after.latest.driverId, 'opencode')
    return {
      planFailure: plan,
      before,
      after,
      sourceStillEffective: true,
      targetRecordAbsent: true,
      writes: { writeCalls: after.counters.writeCalls },
    }
  }, context))

  results.push(await executeCase({
    id: 'S3-COMMIT-NOT-CALLED',
    requirement: 'S3-A4 / RFC §15 S3-3 pre-commit failure (commit never called)',
    description: 'Successful plan without explicit commit leaves latest Binding and log on source driver/runtime',
    mode: 'real plan/resolvers/adapters + append-only store',
  }, async () => {
    const harness = await createCommitHarness()
    const sessionId = harness.sourceBinding.sessionId
    const before = harness.store.snapshot(sessionId)
    const plan = await planMigration(harness)
    assertPlanResult(plan, {
      sessionId,
      targetDriverId: 'claude',
      targetRuntimeId: 'claude-code',
      intentModelRef: { providerId: 'deepseek-official', modelId: 'deepseek-flash' },
    })
    assert.equal(plan.ok, true)
    const after = harness.store.snapshot(sessionId)
    assert.equal(after.counters.writeCalls, 0)
    assert.equal(after.counters.successfulWrites, 0)
    assert.equal(after.history.length, 1)
    assert.deepEqual(after.latest, harness.sourceBinding)
    assert.deepEqual(after.history, before.history)
    assert.equal(after.latest.runtimeId, 'opencode')
    assert.equal(after.latest.driverId, 'opencode')
    recordProduced(context, 'S3-COMMIT-NOT-CALLED:draftBinding', plan.draftBinding)
    return {
      planDraft: plan.draftBinding,
      before,
      after,
      explicitCommitCalled: false,
      sourceStillEffective: true,
      targetRecordAbsent: true,
      writes: { writeCalls: after.counters.writeCalls },
    }
  }, context))

  results.push(await executeCase({
    id: 'S3-COMMIT-WRITE-FAILURE',
    requirement: 'S3-A4 / RFC §15 S3-3 pre-commit failure (write fails before target append)',
    description: 'Simulated store write failure before durable append leaves latest Binding on source and no partial target record',
    mode: 'real plan/resolvers/adapters + fault-injected append-only store',
  }, async () => {
    const harness = await createCommitHarness()
    const sessionId = harness.sourceBinding.sessionId
    const before = harness.store.snapshot(sessionId)
    const plan = await planMigration(harness)
    assertPlanResult(plan, {
      sessionId,
      targetDriverId: 'claude',
      targetRuntimeId: 'claude-code',
      intentModelRef: { providerId: 'deepseek-official', modelId: 'deepseek-flash' },
    })
    assert.equal(plan.ok, true)
    const beforeCommit = harness.store.snapshot(sessionId)
    harness.store.failNextWrite()
    let failureCode = null
    let failureMessage = null
    try {
      await commitBinding({ draftBinding: plan.draftBinding, store: harness.store })
    } catch (error) {
      failureCode = error?.code
      failureMessage = error?.message
    }
    assert.equal(failureCode, 'SIMULATED_BINDING_WRITE_FAILURE')
    assert.equal(typeof failureMessage, 'string')
    const after = harness.store.snapshot(sessionId)
    assert.equal(after.counters.writeCalls, 1)
    assert.equal(after.counters.successfulWrites, 0)
    assert.equal(after.counters.failedWriteCalls, 1)
    assert.equal(after.history.length, 1)
    assert.deepEqual(after.latest, harness.sourceBinding)
    assert.deepEqual(after.history, before.history)
    assertLogAppendOnly(before.history, after.history, 'binding log after failed commit')
    assert.equal(after.latest.runtimeId, 'opencode')
    assert.equal(after.latest.driverId, 'opencode')
    return {
      planOk: true,
      before,
      beforeCommit,
      after,
      writeFailure: { code: failureCode, message: failureMessage },
      sourceStillEffective: true,
      noPartialTargetRecord: true,
      writes: {
        attempted: after.counters.writeCalls,
        successful: after.counters.successfulWrites,
        failed: after.counters.failedWriteCalls,
      },
    }
  }, context))

  return results
}
