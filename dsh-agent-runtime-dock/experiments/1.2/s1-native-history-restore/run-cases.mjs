/**
 * S1 Native History Restore Spike — single reproducible runner.
 *
 * Run from dsh-agent-runtime-dock/:
 *   node experiments/1.2/s1-native-history-restore/run-cases.mjs
 *
 * Uses fresh isolated temporary DSH_HOME per scenario, real DSH 0.3.0-rc.5
 * host/persistence/AgentRegistry/AgentLoop + production Native Driver, a
 * deterministic local mock LLM, synthetic fixtures/canaries and an optional
 * explicitly provided ephemeral S1_REAL_SMOKE_API_KEY for real provider smoke.
 * Never reads production profile/session DB/persisted Secrets.
 */

import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { hasDshPackages } from '../../../test-support/dsh.mjs'
import { assertNoProductionTouch, assertNoSecretsOrHistory } from '../shared/harness/assertions.mjs'
import { createIsolatedDshHome } from '../shared/harness/isolated-dsh-home.mjs'
import { computeOfficialDshReadOnlyDigest, computeProductionFilesDigest } from './production-guard.mjs'
import { S1_CANARIES } from './cases/fixtures.mjs'
import { sanitizeErrorText } from './cases/case-utils.mjs'
import { runRestoreCases } from './cases/restore-cases.mjs'
import { runCompatCases } from './cases/compat-cases.mjs'
import { runSeamCases } from './cases/seam-cases.mjs'
import { runProviderCases } from './cases/provider-cases.mjs'
import { runRealSmokeCases } from './cases/real-smoke.mjs'
import { runSafetyCases } from './cases/safety-cases.mjs'
import { S1_REQUEST_SEAM_FINDING } from './request-seam-spike.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const LOGS_DIR = path.join(HERE, 'logs')
const SUMMARY_PATH = path.join(LOGS_DIR, 's1-summary.json')
const SUMMARY_SHA_PATH = path.join(LOGS_DIR, 's1-summary.sha256')

const results = []
const productionDigestBefore = computeProductionFilesDigest()
const officialDshDigestBefore = computeOfficialDshReadOnlyDigest()
const originalDshHome = process.env.DSH_HOME
const isolatedHome = createIsolatedDshHome()

const context = {
  isolatedHome,
  canaries: S1_CANARIES,
  originalDshHome,
  productionDigestBefore,
  officialDshDigestBefore,
  results,
}

async function runModule(name, fn) {
  try {
    const entries = await fn(context)
    if (Array.isArray(entries)) results.push(...entries)
  } catch (error) {
    results.push({
      id: `S1-RUNNER-${name.toUpperCase()}`,
      requirement: 'S1 runner module execution',
      description: `module ${name} failed before producing case results`,
      mode: 'runner',
      status: error?.code === 'BLOCKED_ENV' ? 'BLOCKED' : 'FAIL',
      error: {
        code: typeof error?.code === 'string' ? error.code : 'RUNNER_ERROR',
        message: sanitizeErrorText(error?.message ?? error, S1_CANARIES),
      },
    })
  }
}

let cleanupOk = false
let cleanupError = null

try {
  await runModule('restore', runRestoreCases)
  await runModule('compat', runCompatCases)
  await runModule('seam', runSeamCases)
  await runModule('provider', runProviderCases)
  await runModule('real-smoke', runRealSmokeCases)
  await runModule('safety', runSafetyCases)
} finally {
  try {
    cleanupOk = isolatedHome.cleanup()
  } catch (error) {
    cleanupOk = false
    cleanupError = sanitizeErrorText(error?.message ?? error, S1_CANARIES)
  }
}

const productionDigestAfter = computeProductionFilesDigest()
const officialDshDigestAfter = computeOfficialDshReadOnlyDigest()

const canaryGate = (() => {
  try {
    const scanned = assertNoSecretsOrHistory({ cases: results }, S1_CANARIES, 'S1 summary')
    return { id: 'GATE-CANARY', status: 'PASS', scannedNodes: scanned.scannedNodes }
  } catch (error) {
    return {
      id: 'GATE-CANARY',
      status: 'FAIL',
      code: typeof error?.code === 'string' ? error.code : 'SAFETY_GATE_FAILED',
      message: sanitizeErrorText(error?.message ?? error, S1_CANARIES),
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

const officialDshGate = {
  id: 'GATE-OFFICIAL-DSH-READONLY-DIGEST',
  status: officialDshDigestAfter.digest === officialDshDigestBefore.digest ? 'PASS' : 'FAIL',
  before: officialDshDigestBefore.digest,
  after: officialDshDigestAfter.digest,
  fileCount: officialDshDigestAfter.fileCount,
}

let touchGate
try {
  assertNoProductionTouch([isolatedHome.root, isolatedHome.home, isolatedHome.paths.home], isolatedHome.root)
  touchGate = { id: 'GATE-NO-PRODUCTION-TOUCH', status: 'PASS' }
} catch (error) {
  touchGate = {
    id: 'GATE-NO-PRODUCTION-TOUCH',
    status: 'FAIL',
    code: typeof error?.code === 'string' ? error.code : 'SAFETY_GATE_FAILED',
    message: sanitizeErrorText(error?.message ?? error, S1_CANARIES),
  }
}

const cleanupGate = {
  id: 'GATE-TEMP-CLEANUP',
  status: cleanupOk ? 'PASS' : 'FAIL',
  ...(cleanupError === null ? {} : { message: cleanupError }),
}

const safetyGates = [canaryGate, productionGate, officialDshGate, touchGate, cleanupGate]
const passed = results.filter((entry) => entry.status === 'PASS').length
const failed = results.filter((entry) => entry.status === 'FAIL').length
const blocked = results.filter((entry) => entry.status === 'BLOCKED').length
const gatesFailed = safetyGates.some((gate) => gate.status !== 'PASS')
const hasBlockedEnv = results.some((entry) => entry.status === 'BLOCKED' && entry.error?.code === 'BLOCKED_ENV')
const overallStatus = failed > 0 || gatesFailed
  ? 'FAIL'
  : blocked > 0
    ? (hasBlockedEnv ? 'BLOCKED' : 'CONDITIONAL')
    : 'PASS'

const summary = {
  schemaVersion: 1,
  spike: 'S1',
  generatedAt: new Date().toISOString(),
  environment: {
    nodeVersion: process.version,
    platform: process.platform,
    dshPackagesVersion: '0.3.0-rc.5',
    dshPackagesAvailable: hasDshPackages(),
    llmProvider: 'deterministic local mock (unless explicit S1_REAL_SMOKE_API_KEY provided)',
    realSmokeCredentialProvided: typeof process.env.S1_REAL_SMOKE_API_KEY === 'string' && process.env.S1_REAL_SMOKE_API_KEY.trim().length > 0,
    productionCredentialsRead: false,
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
  seamFinding: S1_REQUEST_SEAM_FINDING,
  safetyGates,
  production: {
    digestBefore: productionDigestBefore.digest,
    digestAfter: productionDigestAfter.digest,
    unchanged: productionDigestAfter.digest === productionDigestBefore.digest,
    fileCount: productionDigestAfter.fileCount,
  },
  officialDshReadOnly: {
    digestBefore: officialDshDigestBefore.digest,
    digestAfter: officialDshDigestAfter.digest,
    unchanged: officialDshDigestAfter.digest === officialDshDigestBefore.digest,
    fileCount: officialDshDigestAfter.fileCount,
  },
  cases: results,
}

let finalSummaryScanOk = true
try {
  assertNoSecretsOrHistory(summary, S1_CANARIES, 'S1 final summary')
} catch (error) {
  finalSummaryScanOk = false
  summary.safetyGates.push({
    id: 'GATE-FINAL-SUMMARY-CANARY',
    status: 'FAIL',
    code: typeof error?.code === 'string' ? error.code : 'SAFETY_GATE_FAILED',
    message: sanitizeErrorText(error?.message ?? error, S1_CANARIES),
  })
}
if (finalSummaryScanOk) {
  summary.safetyGates.push({ id: 'GATE-FINAL-SUMMARY-CANARY', status: 'PASS' })
}
if (!finalSummaryScanOk && summary.summary.overallStatus !== 'FAIL') {
  summary.summary.overallStatus = 'FAIL'
}

fs.mkdirSync(LOGS_DIR, { recursive: true })
const summaryText = JSON.stringify(summary, null, 2) + '\n'
fs.writeFileSync(SUMMARY_PATH, summaryText, 'utf8')
const summaryDigest = `sha256:${createHash('sha256').update(summaryText).digest('hex')}`
fs.writeFileSync(SUMMARY_SHA_PATH, `${summaryDigest}  s1-summary.json\n`, 'utf8')

console.log(`S1 spike: ${summary.summary.overallStatus}`)
for (const entry of results) {
  console.log(`${entry.status} ${entry.id}`)
}
console.log(`Cases: ${summary.summary.passed}/${summary.summary.total} passed, failed=${summary.summary.failed}, blocked=${summary.summary.blocked}`)
console.log(`Provider Request Seam: ${S1_REQUEST_SEAM_FINDING.status}`)
console.log(`Real provider smoke: ${results.filter((entry) => entry.id.startsWith('S1-REAL-SMOKE')).every((entry) => entry.status === 'PASS') ? 'PASS' : 'BLOCKED'}`)
console.log('Summary: experiments/1.2/s1-native-history-restore/logs/s1-summary.json')
console.log(`Summary digest: ${summaryDigest}`)

process.exitCode = summary.summary.overallStatus === 'PASS' || summary.summary.overallStatus === 'CONDITIONAL' ? 0 : 1
