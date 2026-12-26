/**
 * S3 Model Binding Isolation Spike — single reproducible runner.
 *
 * Run:
 *   node experiments/1.2/s3-model-binding/run-cases.mjs
 *
 * Uses a fresh isolated temporary DSH_HOME, synthetic model/credential flags,
 * no real credentials and no production session data. Emits a safe machine-
 * readable summary under experiments/1.2/s3-model-binding/logs/ (gitignored).
 */

import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { hasDshPackages } from '../../../test-support/dsh.mjs'
import { assertNoProductionTouch, assertNoSecretsOrHistory } from '../shared/harness/assertions.mjs'
import { createIsolatedDshHome } from '../shared/harness/isolated-dsh-home.mjs'
import { S3_CANARIES } from '../shared/harness/fixtures.mjs'
import { computeProductionFilesDigest } from './production-guard.mjs'
import { sanitizeErrorText } from './cases/case-utils.mjs'
import { runSeamCases } from './cases/seam.mjs'
import { runBaselineCases } from './cases/baseline.mjs'
import { runPlanCases } from './cases/plan-cases.mjs'
import { runIntentCases } from './cases/intent-cases.mjs'
import { runCommitCases } from './cases/commit-cases.mjs'
import { runNativeFallbackCases } from './cases/native-fallback.mjs'
import { runNativeBindingCases } from './cases/native-binding.mjs'
import { runCompatCases } from './cases/compat-cases.mjs'
import { runSafetyCases } from './cases/safety-cases.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const LOGS_DIR = path.join(HERE, 'logs')
const SUMMARY_PATH = path.join(LOGS_DIR, 's3-summary.json')
const SUMMARY_SHA_PATH = path.join(LOGS_DIR, 's3-summary.sha256')

const results = []
const producedBindings = []
const productionDigestBefore = computeProductionFilesDigest()
const originalDshHome = process.env.DSH_HOME
const isolatedHome = createIsolatedDshHome()

const context = {
  isolatedHome,
  canaries: S3_CANARIES,
  originalDshHome,
  productionDigestBefore,
  results,
  producedBindings,
  recordProducedBinding(label, record) {
    producedBindings.push({ label, record: JSON.parse(JSON.stringify(record)) })
  },
}

async function runModule(name, fn) {
  try {
    const entries = await fn(context)
    if (Array.isArray(entries)) results.push(...entries)
  } catch (error) {
    results.push({
      id: `S3-RUNNER-${name.toUpperCase()}`,
      requirement: 'S3 runner module execution',
      description: `module ${name} failed before producing case results`,
      mode: 'runner',
      status: error?.code === 'BLOCKED_ENV' ? 'BLOCKED' : 'FAIL',
      error: {
        code: typeof error?.code === 'string' ? error.code : 'RUNNER_ERROR',
        message: sanitizeErrorText(error?.message ?? error, S3_CANARIES),
      },
    })
  }
}

let cleanupOk = false
let cleanupError = null

try {
  await runModule('seam', runSeamCases)
  await runModule('baseline', runBaselineCases)
  await runModule('plan', runPlanCases)
  await runModule('intent', runIntentCases)
  await runModule('commit', runCommitCases)
  await runModule('native-fallback', runNativeFallbackCases)
  await runModule('native-binding', runNativeBindingCases)
  await runModule('compat', runCompatCases)
  await runModule('safety', runSafetyCases)
} finally {
  try {
    cleanupOk = isolatedHome.cleanup()
  } catch (error) {
    cleanupOk = false
    cleanupError = sanitizeErrorText(error?.message ?? error, S3_CANARIES)
  }
}

const productionDigestAfter = computeProductionFilesDigest()

const canaryGate = (() => {
  try {
    const scanned = assertNoSecretsOrHistory({ cases: results, producedBindings }, S3_CANARIES, 'S3 summary')
    return { id: 'GATE-CANARY', status: 'PASS', scannedNodes: scanned.scannedNodes }
  } catch (error) {
    return {
      id: 'GATE-CANARY',
      status: 'FAIL',
      code: typeof error?.code === 'string' ? error.code : 'SAFETY_GATE_FAILED',
      message: sanitizeErrorText(error?.message ?? error, S3_CANARIES),
    }
  }
})()

const productionGate = {
  id: 'GATE-PRODUCTION-DIGEST',
  status: productionDigestAfter.digest === productionDigestBefore.digest ? 'PASS' : 'FAIL',
  before: productionDigestBefore.digest,
  after: productionDigestAfter.digest,
  fileCount: productionDigestAfter.fileCount,
}

let touchGate
try {
  assertNoProductionTouch(
    [isolatedHome.root, isolatedHome.home, isolatedHome.paths.home],
    isolatedHome.root,
  )
  touchGate = { id: 'GATE-NO-PRODUCTION-TOUCH', status: 'PASS' }
} catch (error) {
  touchGate = {
    id: 'GATE-NO-PRODUCTION-TOUCH',
    status: 'FAIL',
    code: typeof error?.code === 'string' ? error.code : 'SAFETY_GATE_FAILED',
    message: sanitizeErrorText(error?.message ?? error, S3_CANARIES),
  }
}

const cleanupGate = {
  id: 'GATE-TEMP-CLEANUP',
  status: cleanupOk ? 'PASS' : 'FAIL',
  ...(cleanupError === null ? {} : { message: cleanupError }),
}

const safetyGates = [canaryGate, productionGate, touchGate, cleanupGate]
const passed = results.filter((entry) => entry.status === 'PASS').length
const failed = results.filter((entry) => entry.status === 'FAIL').length
const blocked = results.filter((entry) => entry.status === 'BLOCKED').length
const gatesFailed = safetyGates.some((gate) => gate.status !== 'PASS')
const overallStatus = failed > 0 || gatesFailed ? 'FAIL' : blocked > 0 ? 'BLOCKED' : 'PASS'

const summary = {
  schemaVersion: 1,
  spike: 'S3',
  generatedAt: new Date().toISOString(),
  environment: {
    nodeVersion: process.version,
    platform: process.platform,
    dshPackagesVersion: '0.3.0-rc.5',
    dshPackagesAvailable: hasDshPackages(),
    modelSource: 'synthetic injected model source (no real credentials/network)',
    realCredentialsUsed: false,
    isolatedDshHomePattern: '<os-tmp>/dsh-spike-1.2-*/dsh-home',
    tempHomeCleaned: cleanupOk,
  },
  summary: {
    total: results.length,
    passed,
    failed,
    blocked,
    overallStatus,
  },
  safetyGates,
  production: {
    digestBefore: productionDigestBefore.digest,
    digestAfter: productionDigestAfter.digest,
    unchanged: productionDigestAfter.digest === productionDigestBefore.digest,
    fileCount: productionDigestAfter.fileCount,
  },
  cases: results,
}

let finalSummaryScanOk = true
try {
  assertNoSecretsOrHistory(summary, S3_CANARIES, 'S3 final summary')
} catch (error) {
  finalSummaryScanOk = false
  summary.safetyGates.push({
    id: 'GATE-FINAL-SUMMARY-CANARY',
    status: 'FAIL',
    code: typeof error?.code === 'string' ? error.code : 'SAFETY_GATE_FAILED',
    message: sanitizeErrorText(error?.message ?? error, S3_CANARIES),
  })
}
if (finalSummaryScanOk) {
  summary.safetyGates.push({ id: 'GATE-FINAL-SUMMARY-CANARY', status: 'PASS' })
}
if (!finalSummaryScanOk) summary.summary.overallStatus = 'FAIL'
if (summary.summary.overallStatus !== overallStatus) {
  summary.summary.passed = summary.cases.filter((entry) => entry.status === 'PASS').length
  summary.summary.failed = summary.cases.filter((entry) => entry.status === 'FAIL').length
  summary.summary.blocked = summary.cases.filter((entry) => entry.status === 'BLOCKED').length
}
if (summary.summary.overallStatus !== overallStatus && overallStatus !== 'FAIL') {
  summary.summary.overallStatus = 'FAIL'
}

fs.mkdirSync(LOGS_DIR, { recursive: true })
const summaryText = JSON.stringify(summary, null, 2) + '\n'
fs.writeFileSync(SUMMARY_PATH, summaryText, 'utf8')
const summaryDigest = `sha256:${createHash('sha256').update(summaryText).digest('hex')}`
fs.writeFileSync(SUMMARY_SHA_PATH, `${summaryDigest}  s3-summary.json\n`, 'utf8')

console.log(`S3 spike: ${summary.summary.overallStatus}`)
for (const entry of results) {
  console.log(`${entry.status} ${entry.id}`)
}
console.log(`Cases: ${summary.summary.passed}/${summary.summary.total} passed, failed=${summary.summary.failed}, blocked=${summary.summary.blocked}`)
console.log(`Summary: experiments/1.2/s3-model-binding/logs/s3-summary.json`)
console.log(`Summary digest: ${summaryDigest}`)

process.exitCode = summary.summary.overallStatus === 'PASS' ? 0 : 1
