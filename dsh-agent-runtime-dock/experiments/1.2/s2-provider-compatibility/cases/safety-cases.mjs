/**
 * S2 safety cases: isolated DSH_HOME, canary detection/containment,
 * append-only verification, production and official DSH package integrity.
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
import { createOfficialProviderHost } from '../provider-wire.mjs'
import {
  computeOfficialDshReadOnlyDigestS2,
  computeProductionFilesDigest,
  S2_PACKAGE_ROOT,
  scanProductionForExperimentsS2,
} from '../production-guard.mjs'
import {
  allS2HostProviderCases,
  S2_CANARIES,
  S2_PRIVATE_MARKERS,
  S1_PRIVATE_MARKERS,
} from './fixtures.mjs'
import { clone, executeCase } from './case-utils.mjs'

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
    id: 'S2-SAFETY-ISOLATION',
    requirement: 'S2-A9 isolated DSH_HOME only, production path guard, local endpoint loopback + cleanup',
    description: 'Every scenario uses fresh isolated temp DSH_HOME; production ~/.dsh paths rejected; provider endpoint cleanup + host dispose remove temp data; parent env untouched',
    mode: 'shared isolated-dsh-home harness + production path guard + real official-provider host cleanup check',
  }, async () => {
    const main = context.isolatedHome
    assert.ok(main !== undefined, 'runner must provide an isolated home')
    assert.equal(isPathInside(main.root, os.tmpdir(), { allowEqual: false }), true)
    assert.equal(main.env.DSH_HOME, main.home)
    assert.equal(main.env.DSH_SPIKE_ISOLATED, '1')
    assert.equal((process.env.DSH_HOME ?? null), (context.originalDshHome ?? null))
    assert.equal(main.env !== process.env, true)

    const homeDir = os.homedir()
    const productionPaths = [
      path.join(homeDir, '.dsh'),
      path.join(homeDir, '.dsh', 'profiles', 'desktop'),
      path.join(homeDir, '.dsh', 'sessions', 'synthetic-session.jsonl'),
    ]
    for (const productionPath of productionPaths) {
      const result = captureCode(() => assertSafeDshHomePath(productionPath))
      assert.equal(result.threw, true)
      assert.equal(result.code, 'DSH_HOME_NOT_ISOLATED')
    }

    const throwaway = await createOfficialProviderHost({ replyText: 'S2_CLEANUP_PROBE' })
    const throwawayRoot = throwaway.host.isolatedHome.root
    assert.equal(fs.existsSync(throwawayRoot), true)
    assert.equal(isPathInside(throwawayRoot, os.tmpdir(), { allowEqual: false }), true)
    assert.equal(throwaway.endpoint.host, '127.0.0.1')
    assert.equal(throwaway.endpoint.baseURL.startsWith('http://127.0.0.1:'), true)
    const touch = assertNoProductionTouch([throwawayRoot, throwaway.host.isolatedHome.home], throwawayRoot)
    await throwaway.dispose()
    assert.equal(throwaway.endpoint.state.closed, true)
    assert.equal(throwaway.host.isolatedHome.cleaned, true)
    assert.equal(fs.existsSync(throwawayRoot), false, 'host.dispose must remove temp session data')

    const temp = createIsolatedDshHome()
    const marker = temp.assertInside(path.join(temp.paths.home, 's2-isolation-marker.txt'))
    fs.writeFileSync(marker, 'synthetic s2 isolation probe\n', 'utf8')
    const tempPattern = temp.redact(temp.home)
    assert.equal(tempPattern, '<temp-root>/dsh-home')
    assert.equal(temp.cleanup(), true)
    assert.equal(fs.existsSync(temp.root), false)

    return {
      isolatedHomeInsideTemp: true,
      isolatedHomePathPattern: tempPattern,
      childEnvIsolated: true,
      processDshHomeUnchanged: true,
      productionPathsRejected: productionPaths.length,
      productionPathGuardCode: 'DSH_HOME_NOT_ISOLATED',
      noProductionTouchPassed: true,
      providerEndpointLoopbackOnly: true,
      providerEndpointClosedAfterDispose: true,
      throwawayHostCleanupVerified: true,
      throwawayTempDataRemoved: true,
      assertNoProductionTouchPathsChecked: touch.checked,
    }
  }, context))

  results.push(await executeCase({
    id: 'S2-SAFETY-CANARY',
    requirement: 'S2-A9 Secret/history/reasoning/unknown/fact canaries detected on planted violations and absent from all produced S2 evidence',
    description: 'Synthetic canaries (secret, local fake key, history, fact, reasoning, unknown block) are detected without echoing; planted markers exist in fixtures; accumulated S2 case evidence has no leak',
    mode: 'shared assertNoSecretsOrHistory + planted S2 fixture canaries + accumulated result scan',
  }, async () => {
    const negatives = []
    for (const [label, token] of [
      ['secret', S2_CANARIES.secrets[0]],
      ['localFakeKey', S2_PRIVATE_MARKERS.localFakeKey],
      ['history', S2_CANARIES.historyMarkers[0]],
      ['fact', S1_PRIVATE_MARKERS.fact],
      ['extraFact', S2_PRIVATE_MARKERS.extraFact],
      ['reasoning', S1_PRIVATE_MARKERS.reasoning],
      ['extraReasoning', S2_PRIVATE_MARKERS.extraReasoning],
      ['unknown', S1_PRIVATE_MARKERS.unknownBlock],
      ['extraUnknown', S2_PRIVATE_MARKERS.extraUnknown],
    ]) {
      const result = captureCode(() => assertNoSecretsOrHistory({ nested: [{ value: token }] }, S2_CANARIES, `negative-${label}`))
      assert.equal(result.threw, true, `planted ${label} canary must be detected`)
      assert.equal(result.code, 'SAFETY_CANARY_LEAK')
      assert.equal(result.message.includes(token), false, 'canary value must not be echoed in the assertion error')
      negatives.push({ label, detected: true, code: result.code })
    }
    const forbiddenKeyCheck = captureCode(() => assertNoSecretsOrHistory({ nested: { apiKey: 'x' } }, S2_CANARIES, 'forbidden-key'))
    assert.equal(forbiddenKeyCheck.threw, true)
    assert.equal(forbiddenKeyCheck.code, 'SAFETY_SECRET_FIELD')

    const fixtureEventsText = JSON.stringify(allS2HostProviderCases().map((entry) => entry.fixture.events))
    const planted = {
      fact: fixtureEventsText.includes(S1_PRIVATE_MARKERS.fact),
      reasoning: fixtureEventsText.includes(S1_PRIVATE_MARKERS.reasoning),
      unknownBlock: fixtureEventsText.includes(S1_PRIVATE_MARKERS.unknownBlock),
      history: fixtureEventsText.includes(S1_PRIVATE_MARKERS.history),
    }
    assert.deepEqual(planted, { fact: true, reasoning: true, unknownBlock: true, history: true })

    const priorResults = clone(Array.isArray(context.results) ? context.results : [])
    const scan = assertNoSecretsOrHistory(priorResults, S2_CANARIES, 'S2 accumulated case results')
    assert.ok(scan.scannedNodes > 0)
    return {
      plantedCanariesInFixtures: planted,
      negativeDetectorChecks: negatives,
      forbiddenSecretLikeFieldRejected: true,
      negativeErrorMessagesDoNotEchoCanaries: true,
      priorCaseCountScanned: priorResults.length,
      scannedNodes: scan.scannedNodes,
      noCanaryLeakInProducedEvidence: true,
      canaryValuesIncludedInEvidence: 0,
    }
  }, context))

  results.push(await executeCase({
    id: 'S2-SAFETY-APPEND-ONLY',
    requirement: 'S2-A9 append-only log verification across S2 cases',
    description: 'assertLogAppendOnly passes appended records, rejects mutation/removal, and all wire/history/config S2 cases recorded append-only evidence',
    mode: 'shared assertLogAppendOnly + fixture/event log and prior case evidence',
  }, async () => {
    const fixture = allS2HostProviderCases()[0].fixture
    const before = clone(fixture.events)
    const appended = [
      ...clone(before),
      { seq: before.length, time: before.at(-1).time + 1000, type: 'plugin:agent-runtime-dock/handoff-state', ignorable: true, data: { syntheticAppendProbe: true } },
    ]
    const appendOk = assertLogAppendOnly(before, appended, 'fixture append')
    assert.equal(appendOk.appended, 1)
    const mutated = clone(appended)
    mutated[0] = { ...mutated[0], type: 'mutated-event' }
    const mutation = captureCode(() => assertLogAppendOnly(before, mutated, 'mutated'))
    assert.equal(mutation.threw, true)
    assert.equal(mutation.code, 'LOG_APPEND_ONLY_VIOLATION')
    const removed = clone(before).slice(0, -1)
    const removal = captureCode(() => assertLogAppendOnly(before, removed, 'removed'))
    assert.equal(removal.threw, true)
    assert.equal(removal.code, 'LOG_APPEND_ONLY_VIOLATION')

    const prior = Array.isArray(context.results) ? context.results : []
    const requiredIds = [
      'S2-PROVIDER-WIRE-CLAUDE',
      'S2-PROVIDER-WIRE-OPENCODE',
      'S2-PROVIDER-WIRE-MIXED',
      'S2-PROVIDER-WIRE-COMPLEX',
      'S2-PROVIDER-WIRE-TARGET-TOOL',
      'S2-HISTORY-NONPOLLUTION',
      'S2-CONFIG-CONSISTENCY-REDISPATCH',
    ]
    const checked = []
    for (const id of requiredIds) {
      const entry = prior.find((item) => item.id === id)
      assert.ok(entry !== undefined, `expected prior case ${id}`)
      assert.equal(entry.status, 'PASS', `${id} must be PASS`)
      const appendOnly = entry.evidence?.history?.appendOnly ?? entry.evidence?.appendOnly
      assert.equal(appendOnly, true, `${id} must record appendOnly:true`)
      checked.push(id)
    }
    return {
      fixtureAppendOnly: true,
      mutationRejected: true,
      removalRejected: true,
      priorCasesChecked: checked.length,
      allCheckedCasesAppendOnly: true,
      checkedCaseIds: checked,
    }
  }, context))

  results.push(await executeCase({
    id: 'S2-SAFETY-NO-PRODUCTION-TOUCH',
    requirement: 'S2-A9 production code/official DSH packages untouched, no experiment references, no production credentials/data access',
    description: 'Production src/client and expanded official DSH source seam digests unchanged; production .dsh/repo paths rejected; src/client/package exports have no experiment references',
    mode: 'read-only digests + shared assertNoProductionTouch + import/export scan',
  }, async () => {
    const main = context.isolatedHome
    const productionBefore = context.productionDigestBefore
    const productionAfter = computeProductionFilesDigest()
    assert.equal(typeof productionBefore?.digest, 'string')
    assert.equal(productionAfter.digest, productionBefore.digest, 'production src/client must remain byte-identical')
    assert.equal(productionAfter.fileCount, productionBefore.fileCount)

    const officialBefore = context.officialDshDigestBefore
    const officialAfter = computeOfficialDshReadOnlyDigestS2()
    assert.equal(typeof officialBefore?.digest, 'string')
    assert.equal(officialAfter.digest, officialBefore.digest, 'official DSH seam files must remain byte-identical')
    assert.equal(officialAfter.fileCount, officialBefore.expectedFileCount)
    assert.deepEqual(officialAfter.missingFiles, [])

    const touch = assertNoProductionTouch([main.root, main.home, main.paths.home], main.root)
    assert.equal(touch.ok, true)
    const productionDshPath = path.join(os.homedir(), '.dsh', 'profiles', 'desktop')
    const rejectedDsh = captureCode(() => assertNoProductionTouch([productionDshPath], main.root))
    assert.equal(rejectedDsh.threw, true)
    assert.equal(rejectedDsh.code, 'SAFETY_PRODUCTION_TOUCH')
    const repoSourcePath = path.join(S2_PACKAGE_ROOT, 'src', 'native-driver.mjs')
    const rejectedRepo = captureCode(() => assertNoProductionTouch([repoSourcePath], main.root))
    assert.equal(rejectedRepo.threw, true)
    assert.equal(rejectedRepo.code, 'SAFETY_PRODUCTION_TOUCH')

    const scan = scanProductionForExperimentsS2()
    assert.equal(scan.srcImportsExperiments, false)
    assert.deepEqual(scan.srcExperimentalReferences, [])
    assert.equal(scan.clientReferencesExperiments, false)
    assert.equal(scan.packageExportsReferenceExperiments, false)

    return {
      productionDigestBefore: productionBefore.digest,
      productionDigestAfter: productionAfter.digest,
      productionFilesDigestUnchanged: true,
      productionFileCount: productionAfter.fileCount,
      officialDshDigestBefore: officialBefore.digest,
      officialDshDigestAfter: officialAfter.digest,
      officialDshReadOnlyDigestUnchanged: true,
      officialDshFilesChecked: officialAfter.fileCount,
      officialDshExpectedFiles: officialAfter.expectedFileCount,
      officialDshMissingFiles: [],
      touchedPathsChecked: touch.checked,
      productionDshPathRejected: true,
      repoSourcePathRejected: true,
      srcFilesScanned: scan.srcFilesScanned,
      srcExperimentalReferences: scan.srcExperimentalReferences,
      srcImportsExperiments: scan.srcImportsExperiments,
      clientReferencesExperiments: scan.clientReferencesExperiments,
      packageExportsReferenceExperiments: scan.packageExportsReferenceExperiments,
      productionDataTouched: false,
      productionCredentialsRead: false,
    }
  }, context))

  return results
}
