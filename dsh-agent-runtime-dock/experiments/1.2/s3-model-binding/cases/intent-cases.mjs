/**
 * S3 Session Model Intent precedence cases (RFC §4.1) and event-log
 * immutability (no model/selection writes during planning or switching).
 */

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { RuntimeModelResolver } from '../../../../src/management/model-resolver.mjs'
import { ModelAdapterRegistry } from '../../../../src/management/model-adapters.mjs'
import { RuntimeRegistry } from '../../../../src/management/runtime-registry.mjs'
import { assertLogAppendOnly } from '../../shared/harness/assertions.mjs'
import {
  claudeHistoryFixture,
  legacyClaudeBindingFixture,
  mixedHistoryFixture,
  S3_FIXTURE_BASE_TIME,
} from '../../shared/harness/fixtures.mjs'
import { assertPlanResult } from '../../shared/contracts/model-binding.mjs'
import { planForMigration } from '../plan-spike.mjs'
import { resolveSessionModelIntent, summarizeIntent } from '../intent.mjs'
import { createBindingLogStore, commitBinding } from '../commit-spike.mjs'
import { createSpikeModelSource } from '../model-source-fixture.mjs'
import { clone, executeCase } from './case-utils.mjs'

const INTENT_CLOCK = 1_700_002_000_000

function pushEvent(events, type, data, extra = {}) {
  const last = events.at(-1)
  return [
    ...events,
    {
      seq: events.length,
      time: (last?.time ?? S3_FIXTURE_BASE_TIME) + 1_000,
      type,
      data: clone(data),
      ...extra,
    },
  ]
}

function hashEvents(events) {
  return createHash('sha256').update(JSON.stringify(events)).digest('hex')
}

function eventSummary(before, after) {
  const selectionCount = (list) => list.filter((event) => event.type === 'model/selection').length
  return {
    eventCountBefore: before.length,
    eventCountAfter: after.length,
    eventsUnchanged: JSON.stringify(before) === JSON.stringify(after),
    modelSelectionCountBefore: selectionCount(before),
    modelSelectionCountAfter: selectionCount(after),
    eventsDigestBefore: hashEvents(before),
    eventsDigestAfter: hashEvents(after),
  }
}

function assertEventsUnchanged(before, after, label) {
  assertLogAppendOnly(before, after, `${label} event log`)
  assert.deepEqual(after, before, `${label}: no events, including model/selection, may be added or modified`)
}

function createIntentHarness(sourceOptions = {}) {
  const { source, state } = createSpikeModelSource(sourceOptions)
  const resolver = new RuntimeModelResolver({ source })
  const adapters = new ModelAdapterRegistry()
  const runtimeRegistry = new RuntimeRegistry()
  return { source, state, resolver, adapters, runtimeRegistry }
}

export async function runIntentCases(context) {
  const results = []

  results.push(await executeCase({
    id: 'S3-INTENT-SELECTION',
    requirement: 'S3-A2 / RFC §4.1 branch 1 latest model/selection + S3-A2 no event rewrite',
    description: 'Latest model/selection wins over an older selection, later request/header and binding; plan does not modify model/selection',
    mode: 'shared fixture events + real intent resolver + real plan/resolver/adapters',
  }, async () => {
    const harness = createIntentHarness()
    const base = claudeHistoryFixture({ includeSelection: false })
    let events = base.events
    events = pushEvent(events, 'model/selection', { provider: 'deepseek-official', model: 'deepseek-flash' })
    events = pushEvent(events, 'model/selection', { provider: 'deepseek-official', model: 'deepseek-pro', reasoningEffort: 'high' })
    events = pushEvent(events, 'request/header', {
      header: { config: { provider: 'legacy-official', model: 'legacy-chat' } },
      reason: 'change',
    })
    const binding = legacyClaudeBindingFixture()
    const defaultConfig = await harness.resolver.resolveCurrent()
    const beforeEvents = clone(events)
    const intent = resolveSessionModelIntent(events, binding, defaultConfig)
    assert.deepEqual(summarizeIntent(intent), {
      source: 'model-selection',
      providerId: 'deepseek-official',
      modelId: 'deepseek-pro',
      reasoningEffort: 'high',
    })
    const store = createBindingLogStore()
    const plan = await planForMigration({
      sessionId: base.sessionId,
      targetDriverId: 'claude',
      targetRuntimeId: 'claude-code',
      intent,
      mappingTable: [],
      resolver: harness.resolver,
      adapters: harness.adapters,
      runtimeRegistry: harness.runtimeRegistry,
      store,
      now: INTENT_CLOCK,
    })
    assertPlanResult(plan, {
      sessionId: base.sessionId,
      targetDriverId: 'claude',
      targetRuntimeId: 'claude-code',
      intentModelRef: { providerId: 'deepseek-official', modelId: 'deepseek-pro' },
    })
    assert.equal(plan.ok, true)
    assert.equal(store.counters().writeCalls, 0)
    assert.equal(plan.draftBinding.model.modelId, 'deepseek-pro')
    assert.equal(plan.draftBinding.model.parameters.reasoningEffort, 'high')
    const afterEvents = clone(events)
    assertEventsUnchanged(beforeEvents, afterEvents, 'S3-INTENT-SELECTION')
    if (typeof context.recordProducedBinding === 'function') {
      context.recordProducedBinding('S3-INTENT-SELECTION:draftBinding', plan.draftBinding)
    }
    return {
      intent: summarizeIntent(intent),
      planResult: {
        ok: plan.ok,
        targetRuntimeId: plan.draftBinding.runtimeId,
        modelId: plan.draftBinding.model.modelId,
        reasoningEffort: plan.draftBinding.model.parameters.reasoningEffort,
      },
      writeCalls: store.counters().writeCalls,
      eventLog: eventSummary(beforeEvents, afterEvents),
    }
  }, context))

  results.push(await executeCase({
    id: 'S3-INTENT-REQUEST-HEADER',
    requirement: 'S3-A2 / RFC §4.1 branch 2 latest request/header',
    description: 'Without model/selection, latest request/header.header.config wins over older header, binding and DSH default',
    mode: 'shared fixture events + real intent resolver + real plan/resolver/adapters',
  }, async () => {
    const harness = createIntentHarness()
    const base = claudeHistoryFixture({ includeSelection: false })
    let events = base.events
    events = pushEvent(events, 'request/header', {
      header: { config: { provider: 'deepseek-official', model: 'deepseek-flash' } },
      reason: 'initial',
    })
    events = pushEvent(events, 'request/header', {
      header: { config: { provider: 'deepseek-official', model: 'deepseek-pro', reasoningEffort: 'high' } },
      reason: 'change',
    })
    const binding = legacyClaudeBindingFixture()
    const defaultConfig = await harness.resolver.resolveCurrent()
    const beforeEvents = clone(events)
    const intent = resolveSessionModelIntent(events, binding, defaultConfig)
    assert.deepEqual(summarizeIntent(intent), {
      source: 'request-header',
      providerId: 'deepseek-official',
      modelId: 'deepseek-pro',
      reasoningEffort: 'high',
    })
    const store = createBindingLogStore()
    const plan = await planForMigration({
      sessionId: base.sessionId,
      targetDriverId: 'claude',
      targetRuntimeId: 'claude-code',
      intent,
      mappingTable: [],
      resolver: harness.resolver,
      adapters: harness.adapters,
      runtimeRegistry: harness.runtimeRegistry,
      store,
      now: INTENT_CLOCK,
    })
    assertPlanResult(plan, {
      sessionId: base.sessionId,
      targetDriverId: 'claude',
      targetRuntimeId: 'claude-code',
      intentModelRef: { providerId: 'deepseek-official', modelId: 'deepseek-pro' },
    })
    assert.equal(plan.ok, true)
    assert.equal(plan.draftBinding.model.modelId, 'deepseek-pro')
    assert.equal(plan.draftBinding.model.parameters.reasoningEffort, 'high')
    assert.equal(store.counters().writeCalls, 0)
    const afterEvents = clone(events)
    assertEventsUnchanged(beforeEvents, afterEvents, 'S3-INTENT-REQUEST-HEADER')
    if (typeof context.recordProducedBinding === 'function') {
      context.recordProducedBinding('S3-INTENT-REQUEST-HEADER:draftBinding', plan.draftBinding)
    }
    return {
      intent: summarizeIntent(intent),
      planResult: {
        ok: plan.ok,
        targetRuntimeId: plan.draftBinding.runtimeId,
        modelId: plan.draftBinding.model.modelId,
        reasoningEffort: plan.draftBinding.model.parameters.reasoningEffort,
      },
      writeCalls: store.counters().writeCalls,
      eventLog: eventSummary(beforeEvents, afterEvents),
    }
  }, context))

  results.push(await executeCase({
    id: 'S3-INTENT-BINDING-LEGACY-1.1.0',
    requirement: 'S3-A2 / RFC §4.1 branch 3 + 1.1.0 external without request/header',
    description: 'External 1.1.0 session with no model/selection and no request/header falls back to effective Binding model snapshot, not current DSH default',
    mode: 'shared external fixture + 1.1.0 Binding fixture + real intent resolver + real plan/resolver/adapters',
  }, async () => {
    const harness = createIntentHarness({
      selection: { provider: 'deepseek-official', model: 'deepseek-pro' },
      deepseekBaseURL: 'http://127.0.0.1:11434/v1',
    })
    const base = claudeHistoryFixture({ includeSelection: false })
    assert.equal(base.events.some((event) => event.type === 'model/selection'), false)
    assert.equal(base.events.some((event) => event.type === 'request/header'), false)
    const events = base.events
    const binding = legacyClaudeBindingFixture()
    const defaultConfig = await harness.resolver.resolveCurrent()
    assert.equal(defaultConfig.modelId, 'deepseek-pro')
    assert.equal(defaultConfig.endpoint, 'http://127.0.0.1:11434/v1')
    const beforeEvents = clone(events)
    const intent = resolveSessionModelIntent(events, binding, defaultConfig)
    assert.deepEqual(summarizeIntent(intent), {
      source: 'binding',
      providerId: 'deepseek-official',
      modelId: 'deepseek-flash',
    })
    assert.deepEqual(intent.binding, binding)
    const store = createBindingLogStore({ initialRecords: [binding] })
    const beforeStore = store.snapshot(binding.sessionId)
    const plan = await planForMigration({
      sessionId: binding.sessionId,
      targetDriverId: 'claude',
      targetRuntimeId: 'claude-code',
      intent,
      mappingTable: [],
      resolver: harness.resolver,
      adapters: harness.adapters,
      runtimeRegistry: harness.runtimeRegistry,
      store,
      now: INTENT_CLOCK,
    })
    assertPlanResult(plan, {
      sessionId: binding.sessionId,
      targetDriverId: 'claude',
      targetRuntimeId: 'claude-code',
      intentModelRef: { providerId: 'deepseek-official', modelId: 'deepseek-flash' },
    })
    assert.equal(plan.ok, true)
    assert.equal(plan.draftBinding.model.modelId, 'deepseek-flash')
    assert.equal(plan.draftBinding.model.endpoint, binding.model.endpoint)
    assert.notEqual(plan.draftBinding.model.endpoint, defaultConfig.endpoint)
    const afterStore = store.snapshot(binding.sessionId)
    assert.equal(afterStore.counters.writeCalls, 0)
    assert.deepEqual(afterStore.latest, beforeStore.latest)
    assert.deepEqual(afterStore.history, beforeStore.history)
    assert.equal(afterStore.latest.runtimeId, 'claude-code')
    const afterEvents = clone(events)
    assertEventsUnchanged(beforeEvents, afterEvents, 'S3-INTENT-BINDING-LEGACY-1.1.0')
    if (typeof context.recordProducedBinding === 'function') {
      context.recordProducedBinding('S3-INTENT-BINDING-LEGACY-1.1.0:draftBinding', plan.draftBinding)
    }
    return {
      intent: summarizeIntent(intent),
      hasRequestHeader: false,
      hasModelSelection: false,
      bindingModel: {
        providerId: binding.model.providerId,
        modelId: binding.model.modelId,
        endpoint: binding.model.endpoint,
      },
      dshDefaultModel: { providerId: defaultConfig.providerId, modelId: defaultConfig.modelId, endpoint: defaultConfig.endpoint },
      planResult: {
        ok: plan.ok,
        targetRuntimeId: plan.draftBinding.runtimeId,
        modelId: plan.draftBinding.model.modelId,
        endpoint: plan.draftBinding.model.endpoint,
      },
      before: beforeStore,
      after: afterStore,
      eventLog: eventSummary(beforeEvents, afterEvents),
    }
  }, context))

  results.push(await executeCase({
    id: 'S3-INTENT-DEFAULT',
    requirement: 'S3-A2 / RFC §4.1 branch 4 DSH default',
    description: 'With no selection, header or Binding, intent falls back to current DSH default model; plan does not rewrite events',
    mode: 'shared external fixture + real resolver default config + real plan/resolver/adapters',
  }, async () => {
    const harness = createIntentHarness()
    const base = claudeHistoryFixture({ includeSelection: false })
    const events = base.events
    const defaultConfig = await harness.resolver.resolveCurrent()
    const beforeEvents = clone(events)
    const intent = resolveSessionModelIntent(events, undefined, defaultConfig)
    assert.deepEqual(summarizeIntent(intent), {
      source: 'dsh-default',
      providerId: 'deepseek-official',
      modelId: 'deepseek-flash',
    })
    const store = createBindingLogStore()
    const plan = await planForMigration({
      sessionId: base.sessionId,
      targetDriverId: 'claude',
      targetRuntimeId: 'claude-code',
      intent,
      mappingTable: [],
      resolver: harness.resolver,
      adapters: harness.adapters,
      runtimeRegistry: harness.runtimeRegistry,
      store,
      now: INTENT_CLOCK,
    })
    assertPlanResult(plan, {
      sessionId: base.sessionId,
      targetDriverId: 'claude',
      targetRuntimeId: 'claude-code',
      intentModelRef: { providerId: 'deepseek-official', modelId: 'deepseek-flash' },
    })
    assert.equal(plan.ok, true)
    assert.equal(plan.draftBinding.model.modelId, 'deepseek-flash')
    assert.equal(store.counters().writeCalls, 0)
    const afterEvents = clone(events)
    assertEventsUnchanged(beforeEvents, afterEvents, 'S3-INTENT-DEFAULT')
    if (typeof context.recordProducedBinding === 'function') {
      context.recordProducedBinding('S3-INTENT-DEFAULT:draftBinding', plan.draftBinding)
    }
    return {
      intent: summarizeIntent(intent),
      planResult: {
        ok: plan.ok,
        targetRuntimeId: plan.draftBinding.runtimeId,
        modelId: plan.draftBinding.model.modelId,
      },
      writeCalls: store.counters().writeCalls,
      eventLog: eventSummary(beforeEvents, afterEvents),
    }
  }, context))

  results.push(await executeCase({
    id: 'S3-INTENT-EVENT-LOG-IMMUTABLE',
    requirement: 'S3-A2 / task 3.2 switching never writes or modifies model/selection',
    description: 'Plan + explicit commit on mixed history leave every DSH event identical and add no model/selection event',
    mode: 'shared mixed history fixture + real plan/commit + append-only store + event-log diff',
  }, async () => {
    const harness = createIntentHarness()
    const mix = mixedHistoryFixture({ sessionId: 'sess-s3-claude' })
    const binding = legacyClaudeBindingFixture()
    const defaultConfig = await harness.resolver.resolveCurrent()
    const beforeEvents = clone(mix.events)
    const intent = resolveSessionModelIntent(mix.events, binding, defaultConfig)
    assert.equal(intent.source, 'model-selection')
    assert.equal(intent.modelId, 'deepseek-pro')
    const store = createBindingLogStore({ initialRecords: [binding] })
    const plan = await planForMigration({
      sessionId: mix.sessionId,
      targetDriverId: 'claude',
      targetRuntimeId: 'claude-code',
      intent,
      mappingTable: [],
      resolver: harness.resolver,
      adapters: harness.adapters,
      runtimeRegistry: harness.runtimeRegistry,
      store,
      now: INTENT_CLOCK,
    })
    assertPlanResult(plan, {
      sessionId: mix.sessionId,
      targetDriverId: 'claude',
      targetRuntimeId: 'claude-code',
      intentModelRef: { providerId: 'deepseek-official', modelId: 'deepseek-pro' },
    })
    assert.equal(plan.ok, true)
    assert.equal(store.counters().writeCalls, 0)
    const committed = await commitBinding({ draftBinding: plan.draftBinding, store })
    assert.equal(committed.bindingMode, 'switched')
    assert.equal(store.counters().writeCalls, 1)
    assert.equal(store.counters().successfulWrites, 1)
    const afterEvents = clone(mix.events)
    assertEventsUnchanged(beforeEvents, afterEvents, 'S3-INTENT-EVENT-LOG-IMMUTABLE')
    const history = store.historySnapshot(mix.sessionId)
    assert.equal(history.length, 2)
    assert.deepEqual(history[0], binding)
    if (typeof context.recordProducedBinding === 'function') {
      context.recordProducedBinding('S3-INTENT-EVENT-LOG-IMMUTABLE:committed', committed)
    }
    return {
      intent: summarizeIntent(intent),
      eventLog: eventSummary(beforeEvents, afterEvents),
      bindingLog: {
        beforeMode: binding.bindingMode,
        afterMode: committed.bindingMode,
        targetRuntimeId: committed.runtimeId,
        targetDriverId: committed.driverId,
        historyLength: history.length,
        oldRecordPreserved: true,
      },
      writeCalls: store.counters().writeCalls,
    }
  }, context))

  return results
}
