/**
 * S3 Native fallback compatibility: an old external Binding must not block the
 * Native restore/resume path. Production Native Driver does not consult the
 * model Binding store at all.
 */

import assert from 'node:assert/strict'
import { hasDshPackages, registerDshResolver } from '../../../../test-support/dsh.mjs'
import { legacyClaudeBindingFixture, legacyClaudeLinkFixture } from '../../shared/harness/fixtures.mjs'
import { createBindingLogStore } from '../commit-spike.mjs'
import { executeCase } from './case-utils.mjs'

function blockedError(message) {
  const error = new Error(message)
  error.code = 'BLOCKED_ENV'
  return error
}

export async function runNativeFallbackCases(context) {
  const caseEntry = await executeCase({
    id: 'S3-NATIVE-FALLBACK',
    requirement: 'S3-A4 / RFC §15 S3-3 Native fallback not blocked by old external Binding',
    description: 'Native restore/resume with old external Binding in store does not read/write Binding store and never throws MODEL_SWITCH_FORBIDDEN',
    mode: 'real production createNativeDriver + fake official factory handle + write/read-spy Binding store',
  }, async () => {
    if (!hasDshPackages()) {
      throw blockedError('DSH 0.3.0-rc.5 packages are unavailable; cannot import real Native Driver seam')
    }
    registerDshResolver()
    const nativeModule = await import('../../../../src/native-driver.mjs')
    const { createNativeDriver, NATIVE_DRIVER_ID, NATIVE_RUNTIME_KIND } = nativeModule
    assert.equal(typeof createNativeDriver, 'function')

    const oldLink = legacyClaudeLinkFixture()
    const oldBinding = legacyClaudeBindingFixture()
    const store = createBindingLogStore({ initialRecords: [oldBinding] })
    const before = store.snapshot(oldBinding.sessionId)
    const calls = { createFromData: [], resume: [], dispose: 0 }

    const makeOfficialHandle = (sessionId) => ({
      agent: {
        id: sessionId,
        status: 'idle',
        session: {
          header: { id: sessionId },
          snapshotEvents: () => [],
        },
        followup() {},
        steer() {},
        inject() {},
        cancel() {},
        whenIdle: async () => {},
      },
      dispose: async () => {
        calls.dispose += 1
      },
    })

    const factory = {
      async createAgent(_ctx, _options) {
        return makeOfficialHandle(oldBinding.sessionId)
      },
      async resume(_ctx, options) {
        calls.resume.push({ resumeSessionId: options?.resumeSessionId ?? null })
        return makeOfficialHandle(options?.resumeSessionId ?? oldBinding.sessionId)
      },
      async createFromData(_ctx, data, options) {
        calls.createFromData.push({
          mode: options?.mode ?? null,
          sessionId: data?.header?.id ?? null,
        })
        return makeOfficialHandle(data?.header?.id ?? oldBinding.sessionId)
      },
    }

    const driver = createNativeDriver({ factory })
    assert.equal(driver.manifest.id, NATIVE_DRIVER_ID)
    assert.equal(NATIVE_DRIVER_ID, 'native')
    assert.equal(NATIVE_RUNTIME_KIND, 'dsh-native')
    assert.equal(driver.manifest.runtime.kind, NATIVE_RUNTIME_KIND)

    const data = {
      header: { id: oldBinding.sessionId },
      snapshotEvents: () => [{
        seq: 0,
        time: 1_700_000_000_000,
        type: 'plugin:agent-driver/session-link',
        ignorable: true,
        data: oldLink,
      }],
    }

    let thrown = null
    let restoreHandle
    let resumeHandle
    try {
      restoreHandle = await driver.createFromData({}, data, { mode: 'restore', agentOptions: {} })
      resumeHandle = await driver.resume({}, { resumeSessionId: oldBinding.sessionId, agentOptions: {} }, {
        driverId: NATIVE_DRIVER_ID,
        link: oldLink,
      })
    } catch (error) {
      thrown = { code: error?.code ?? null, modelSwitchForbidden: error?.code === 'MODEL_SWITCH_FORBIDDEN' }
    }
    assert.equal(thrown, null, `Native fallback unexpectedly failed: ${JSON.stringify(thrown)}`)
    assert.equal(typeof restoreHandle?.dispose, 'function')
    assert.equal(typeof resumeHandle?.dispose, 'function')
    assert.equal(restoreHandle.link.runtimeKind, NATIVE_RUNTIME_KIND)
    assert.equal(restoreHandle.link.nativeSessionId, oldBinding.sessionId)
    assert.equal(resumeHandle.link.runtimeKind, NATIVE_RUNTIME_KIND)
    await restoreHandle.dispose()
    await resumeHandle.dispose()
    assert.equal(calls.dispose, 2)

    const after = store.snapshot(oldBinding.sessionId)
    assert.equal(store.counters().readCalls, 0, 'Native path must not read the model Binding store')
    assert.equal(store.counters().writeCalls, 0, 'Native path must not write the model Binding store')
    assert.deepEqual(after.latest, before.latest)
    assert.deepEqual(after.history, before.history)
    assert.equal(after.latest.runtimeId, 'claude-code', 'old external Binding remains as historical record')
    assert.equal(calls.createFromData.length, 1)
    assert.equal(calls.createFromData[0].mode, 'restore')
    assert.equal(calls.resume.length, 1)

    return {
      oldBinding: before.latest,
      before,
      after,
      nativeDriver: { id: NATIVE_DRIVER_ID, runtimeKind: NATIVE_RUNTIME_KIND },
      calls: { createFromData: calls.createFromData, resume: calls.resume, dispose: calls.dispose },
      thrown,
      modelSwitchForbidden: false,
      nativePathReadsBindingStore: false,
      nativePathWritesBindingStore: false,
      bindingStoreCounters: store.counters(),
      oldExternalBindingPreserved: true,
      phase2Implication: 'RoutePolicy/phase-1 native fallback must choose Native driver without consulting old external Binding; Native restore itself does not read Binding store',
    }
  }, context)
  return [caseEntry]
}
