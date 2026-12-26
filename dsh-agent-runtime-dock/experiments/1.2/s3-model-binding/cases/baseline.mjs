/**
 * S3 baseline: record current production ModelBindingService behavior that the
 * migration spike must isolate from.
 */

import assert from 'node:assert/strict'
import { MemoryModelBindingStore, ModelBindingService } from '../../../../src/management/model-binding.mjs'
import { RuntimeModelResolver } from '../../../../src/management/model-resolver.mjs'
import { ModelAdapterRegistry } from '../../../../src/management/model-adapters.mjs'
import { assertModelBindingV1 } from '../../shared/contracts/model-binding.mjs'
import { createSpikeModelSource } from '../model-source-fixture.mjs'
import { executeCase, summarizeBinding } from './case-utils.mjs'

export async function runBaselineCases(context) {
  const caseEntry = await executeCase({
    id: 'S3-BASE-MODEL-BINDING-SERVICE',
    requirement: 'Task 1.3 baseline behavior',
    description: 'Current ModelBindingService create writes, cross-driver resume/switch are forbidden by MODEL_SWITCH_FORBIDDEN',
    mode: 'real production ModelBindingService/resolver/adapters + synthetic source + MemoryModelBindingStore',
  }, async () => {
    const { source, state } = createSpikeModelSource()
    const resolver = new RuntimeModelResolver({ source })
    const adapters = new ModelAdapterRegistry()
    const store = new MemoryModelBindingStore()
    let clock = 1_700_000_100_000
    const service = new ModelBindingService({
      store,
      resolver,
      adapters,
      now: () => clock,
      credentialStatus: (ref) => source.credentialStatus(ref),
    })
    const sessionId = 'sess-s3-baseline'

    const created = await service.resolveForSession({
      sessionId,
      runtimeId: 'claude-code',
      driverId: 'claude',
      mode: 'create',
    })
    assertModelBindingV1(created.binding)
    assert.equal(created.binding.bindingMode, 'created')
    assert.equal(created.binding.runtimeId, 'claude-code')
    assert.equal(created.binding.driverId, 'claude')
    assert.equal(store.writes.length, 1)
    const secretCanaryInResult = JSON.stringify({ created, writes: store.writes }).includes(state.secrets.DEEPSEEK_API_KEY)
    assert.equal(secretCanaryInResult, false)

    let crossDriverResumeCode = null
    try {
      await service.resolveForSession({
        sessionId,
        runtimeId: 'opencode',
        driverId: 'opencode',
        mode: 'resume',
      })
    } catch (error) {
      crossDriverResumeCode = error?.code
    }
    assert.equal(crossDriverResumeCode, 'MODEL_SWITCH_FORBIDDEN')
    assert.equal(store.writes.length, 1)

    let crossDriverSwitchCode = null
    try {
      await service.switchModel({
        sessionId,
        runtimeId: 'opencode',
        driverId: 'opencode',
        reason: 's3 baseline probe',
      })
    } catch (error) {
      crossDriverSwitchCode = error?.code
    }
    assert.equal(crossDriverSwitchCode, 'MODEL_SWITCH_FORBIDDEN')
    assert.equal(store.writes.length, 1)

    return {
      sessionId,
      createdBinding: summarizeBinding(created.binding),
      createWriteCount: 1,
      crossDriverResume: { code: crossDriverResumeCode, writesAfter: store.writes.length },
      crossDriverSwitch: { code: crossDriverSwitchCode, writesAfter: store.writes.length },
      secretCanaryInResult,
      baselineFinding: 'existing resolveForSession create writes immediately; cross-driver resume/switchModel reject with MODEL_SWITCH_FORBIDDEN',
    }
  }, context)
  return [caseEntry]
}
