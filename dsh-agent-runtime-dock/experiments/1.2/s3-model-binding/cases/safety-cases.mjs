/**
 * S3 safety cases: isolated DSH_HOME, canary scans, append-only checks and
 * production-untouched evidence. These cases run last so they can scan all
 * earlier case results.
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  assertLogAppendOnly,
  assertNoProductionTouch,
  assertNoSecretsOrHistory,
} from '../../shared/harness/assertions.mjs'
import {
  assertSafeDshHomePath,
  createIsolatedDshHome,
  isPathInside,
} from '../../shared/harness/isolated-dsh-home.mjs'
import {
  legacyClaudeBindingFixture,
  legacySwitchedBindingFixture,
  nativeHistoryFixture,
  S3_CANARIES,
} from '../../shared/harness/fixtures.mjs'
import { createBindingLogStore } from '../commit-spike.mjs'
import { createSpikeModelSource } from '../model-source-fixture.mjs'
import { computeProductionFilesDigest, PACKAGE_ROOT, scanProductionForExperiments } from '../production-guard.mjs'
import { clone, executeCase, normalizePathForEvidence } from './case-utils.mjs'

function captureCode(fn) {
  try {
    fn()
    return { threw: false, code: null, message: '' }
  } catch (error) {
    return { threw: true, code: error?.code ?? error?.name ?? null, message: String(error?.message ?? '') }
  }
}

export async function runSafetyCases(context) {
  const results = []

  results.push(await executeCase({
    id: 'S3-SAFETY-ISOLATION',
    requirement: 'S3-A6 / task 6.2 isolated DSH_HOME only, production path guard',
    description: 'Isolated temp DSH_HOME, child-only env without mutating process.env, production .dsh path rejection and cleanup verified',
    mode: 'shared isolated-dsh-home harness + production path guard',
  }, async () => {
    const main = context.isolatedHome
    assert.ok(main !== undefined && main !== null, 'runner must provide the main isolated home')
    assert.equal(isPathInside(main.root, os.tmpdir(), { allowEqual: false }), true)
    assert.equal(isPathInside(main.home, main.root, { allowEqual: false }), true)
    assert.equal(main.env !== process.env, true)
    assert.equal(main.env.DSH_HOME, main.home)
    assert.equal(main.env.DSH_SPIKE_ISOLATED, '1')
    for (const key of ['XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME']) {
      assert.equal(isPathInside(main.env[key], main.root, { allowEqual: false }), true, `${key} must be under temp root`)
    }
    assert.equal((process.env.DSH_HOME ?? null), (context.originalDshHome ?? null), 'harness must not mutate parent process.env.DSH_HOME')

    const homeDir = os.homedir()
    const productionPaths = [
      path.join(homeDir, '.dsh'),
      path.join(homeDir, '.dsh', 'profiles', 'desktop'),
      path.join(homeDir, '.dsh', 'sessions', 'synthetic-session.jsonl'),
    ]
    for (const productionPath of productionPaths) {
      const result = captureCode(() => assertSafeDshHomePath(productionPath))
      assert.equal(result.threw, true, 'production .dsh path must be rejected')
      assert.equal(result.code, 'DSH_HOME_NOT_ISOLATED')
    }

    const throwaway = createIsolatedDshHome()
    const markerFile = throwaway.assertInside(path.join(throwaway.paths.home, 'isolation-marker.txt'))
    fs.writeFileSync(markerFile, 'synthetic s3 isolation probe\n', 'utf8')
    assert.equal(fs.existsSync(markerFile), true)
    const touchCheck = assertNoProductionTouch(
      [throwaway.root, throwaway.home, throwaway.paths.sessions, markerFile],
      throwaway.root,
    )
    const tempPathPattern = throwaway.redact(throwaway.home)
    assert.equal(tempPathPattern, '<temp-root>/dsh-home')
    const cleaned = throwaway.cleanup()
    assert.equal(cleaned, true)
    assert.equal(throwaway.cleaned, true)
    assert.equal(fs.existsSync(throwaway.root), false, 'cleanup must remove temp session data')
    assert.equal(throwaway.cleanup(), true, 'cleanup must be idempotent')

    return {
      isolatedHomeInsideTemp: true,
      isolatedHomePathPattern: normalizePathForEvidence(main.home, main.root),
      childEnvIsolated: true,
      processDshHomeUnchanged: true,
      xdgEnvUnderTempRoot: true,
      productionPathsRejected: productionPaths.length,
      productionPathGuardCode: 'DSH_HOME_NOT_ISOLATED',
      noProductionTouchPassed: true,
      throwawayTouchCheckedPaths: touchCheck.checked,
      cleanupVerified: true,
      tempDataRemoved: true,
    }
  }, context))

  results.push(await executeCase({
    id: 'S3-SAFETY-CANARY',
    requirement: 'S3-A6 / task 6.2 canary Secret/history absent from drafts/records/results/logs/errors',
    description: 'Planted synthetic secret/history canaries are detected on planted violations and absent from all produced S3 case evidence/bindings',
    mode: 'shared assertNoSecretsOrHistory + synthetic canary fixtures + full accumulated result scan',
  }, async () => {
    const secretCanary = S3_CANARIES.secrets[0]
    const historyCanary = S3_CANARIES.historyMarkers[0]
    const plantedSecret = captureCode(() => assertNoSecretsOrHistory({ nested: [{ value: secretCanary }] }, S3_CANARIES, 'negative-secret'))
    const plantedHistory = captureCode(() => assertNoSecretsOrHistory({ nested: [{ value: historyCanary }] }, S3_CANARIES, 'negative-history'))
    assert.equal(plantedSecret.threw, true)
    assert.equal(plantedSecret.code, 'SAFETY_CANARY_LEAK')
    assert.equal(plantedHistory.threw, true)
    assert.equal(plantedHistory.code, 'SAFETY_CANARY_LEAK')
    assert.equal(plantedSecret.message.includes(secretCanary), false)
    assert.equal(plantedHistory.message.includes(historyCanary), false)

    const fixtureEventsText = JSON.stringify(nativeHistoryFixture().events)
    const fixturePlanted = fixtureEventsText.includes(historyCanary)
    assert.equal(fixturePlanted, true, 'history marker canary must be planted in fixture content')
    const sourceFixture = createSpikeModelSource()
    const sourcePlanted = sourceFixture.state.secrets.DEEPSEEK_API_KEY === secretCanary
    assert.equal(sourcePlanted, true, 'secret canary must be planted in injected source')
    assert.equal(JSON.stringify(nativeHistoryFixture().events).includes(secretCanary), false)

    const priorResults = Array.isArray(context.results) ? clone(context.results) : []
    const produced = Array.isArray(context.producedBindings) ? clone(context.producedBindings) : []
    const scan = assertNoSecretsOrHistory({ priorResults, produced }, S3_CANARIES, 'S3 produced evidence')
    assert.ok(scan.scannedNodes > 0)
    assert.equal(scan.ok, true)

    return {
      plantedHistoryMarkerInFixtures: fixturePlanted,
      plantedSecretCanaryInInjectedSource: sourcePlanted,
      negativeDetectorChecks: 2,
      negativeDetectorCodes: [plantedSecret.code, plantedHistory.code],
      errorMessagesContainNoCanary: true,
      priorCasesScanned: priorResults.length,
      producedBindingsScanned: produced.length,
      scannedNodes: scan.scannedNodes,
      noCanaryLeakInProducedResults: true,
      canaryValuesIncludedInEvidence: 0,
    }
  }, context))

  results.push(await executeCase({
    id: 'S3-SAFETY-APPEND-ONLY',
    requirement: 'S3-A6 / task 6.2 append-only log verification',
    description: 'assertLogAppendOnly passes for appended records and fails on mutated or removed historical records; Binding log is append-only',
    mode: 'shared assertLogAppendOnly + fixture event log + append-only Binding store',
  }, async () => {
    const fixture = nativeHistoryFixture()
    const before = clone(fixture.events)
    const appended = [
      ...clone(before),
      {
        seq: before.length,
        time: before.at(-1).time + 1_000,
        type: 'plugin:agent-driver/control',
        ignorable: true,
        data: { canonical: 's3.spike', dshCallId: null },
      },
    ]
    const appendResult = assertLogAppendOnly(before, appended, 'fixture events append')
    assert.equal(appendResult.appended, 1)

    const mutated = clone(appended)
    mutated[0] = { ...mutated[0], type: 'model/selection-mutated' }
    const mutationCheck = captureCode(() => assertLogAppendOnly(before, mutated, 'mutated'))
    assert.equal(mutationCheck.threw, true)
    assert.equal(mutationCheck.code, 'LOG_APPEND_ONLY_VIOLATION')

    const removed = clone(before).slice(0, -1)
    const removalCheck = captureCode(() => assertLogAppendOnly(before, removed, 'removed'))
    assert.equal(removalCheck.threw, true)
    assert.equal(removalCheck.code, 'LOG_APPEND_ONLY_VIOLATION')

    const source = legacyClaudeBindingFixture()
    const target = legacySwitchedBindingFixture({ sessionId: source.sessionId })
    const store = createBindingLogStore({ initialRecords: [source] })
    await store.write(target)
    const history = store.historySnapshot(source.sessionId)
    assert.equal(history.length, 2)
    const bindingAppend = assertLogAppendOnly([source], history, 'binding log')
    assert.equal(bindingAppend.appended, 1)
    const mutatedSource = clone(source)
    mutatedSource.updatedAt += 1
    const bindingMutation = captureCode(() => assertLogAppendOnly([source], [mutatedSource, target], 'binding mutated'))
    assert.equal(bindingMutation.threw, true)
    assert.equal(bindingMutation.code, 'LOG_APPEND_ONLY_VIOLATION')

    return {
      fixtureEventsAppendOnly: true,
      fixtureEventsAppended: appendResult.appended,
      mutationRejected: true,
      removalRejected: true,
      bindingLogAppendOnly: true,
      bindingLogPriorRecordPreserved: true,
      bindingLogMutationRejected: true,
    }
  }, context))

  results.push(await executeCase({
    id: 'S3-SAFETY-NO-PRODUCTION-TOUCH',
    requirement: 'S3-A6 / task 6.2 production code/path untouched; no experimental harness references in src/exports',
    description: 'Production src/client digest unchanged, no production path touched, production .dsh/outside-temp paths rejected, no experimental imports/exports',
    mode: 'read-only production digest/import/export scan + shared assertNoProductionTouch',
  }, async () => {
    const main = context.isolatedHome
    const before = context.productionDigestBefore
    const after = computeProductionFilesDigest()
    assert.equal(typeof before?.digest, 'string')
    assert.equal(after.digest, before.digest, 'production src/client files must remain byte-identical')
    assert.equal(after.fileCount, before.fileCount)

    const touched = assertNoProductionTouch(
      [main.root, main.home, main.paths.home, main.paths.sessions],
      main.root,
    )
    assert.equal(touched.ok, true)

    const productionDshPath = path.join(os.homedir(), '.dsh', 'profiles', 'desktop')
    const rejectedDsh = captureCode(() => assertNoProductionTouch([productionDshPath], main.root))
    assert.equal(rejectedDsh.threw, true)
    assert.equal(rejectedDsh.code, 'SAFETY_PRODUCTION_TOUCH')

    const repoSourcePath = path.join(PACKAGE_ROOT, 'src', 'management', 'model-binding.mjs')
    const rejectedRepoSource = captureCode(() => assertNoProductionTouch([repoSourcePath], main.root))
    assert.equal(rejectedRepoSource.threw, true)
    assert.equal(rejectedRepoSource.code, 'SAFETY_PRODUCTION_TOUCH')

    const scan = scanProductionForExperiments()
    assert.equal(scan.srcImportsExperiments, false)
    assert.deepEqual(scan.srcExperimentalReferences, [])
    assert.equal(scan.packageExportsReferenceExperiments, false)

    return {
      productionDigestBefore: before.digest,
      productionDigestAfter: after.digest,
      productionFilesDigestUnchanged: true,
      productionFileCount: after.fileCount,
      touchedPathsChecked: touched.checked,
      tempRootTouchCheck: 'PASS',
      productionDshPathRejected: true,
      repoSourcePathRejected: true,
      srcFilesScanned: scan.srcFilesScanned,
      srcExperimentalReferences: scan.srcExperimentalReferences,
      srcImportsExperiments: scan.srcImportsExperiments,
      packageExportsReferenceExperiments: scan.packageExportsReferenceExperiments,
      productionDataTouched: false,
    }
  }, context))

  return results
}
