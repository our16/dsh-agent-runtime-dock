/**
 * S2 Provider Compatibility Spike — single reproducible runner.
 *
 * Run from dsh-agent-runtime-dock/:
 *   node experiments/1.2/s2-provider-compatibility/run-cases.mjs
 *
 * Uses fresh isolated temporary DSH_HOME per scenario, real DSH 0.3.0-rc.5
 * host/persistence/AgentRegistry/AgentLoop + production Native Driver, the
 * official DeepSeek adapter pointed at an isolated loopback Messages endpoint
 * (no real network/credentials), S1 compatibility adapter rules read-only, and
 * an optional explicitly provided ephemeral S2_REAL_SMOKE_API_KEY for real
 * provider smoke. Never reads production profile/session DB/credentials and
 * never modifies production code or official DSH packages.
 */

import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { hasDshPackages } from '../../../test-support/dsh.mjs'
import { assertNoProductionTouch, assertNoSecretsOrHistory } from '../shared/harness/assertions.mjs'
import { createIsolatedDshHome } from '../shared/harness/isolated-dsh-home.mjs'
import {
  computeOfficialDshReadOnlyDigestS2,
  computeProductionFilesDigest,
  scanProductionForExperimentsS2,
} from './production-guard.mjs'
import { S2_CANARIES } from './cases/fixtures.mjs'
import { sanitizeErrorText } from './cases/case-utils.mjs'
import { runCompatCases } from './cases/compat-cases.mjs'
import { runProviderWireCases } from './cases/provider-wire-cases.mjs'
import { runEdgeCases } from './cases/edge-cases.mjs'
import { runIsolationCases } from './cases/isolation-cases.mjs'
import { runFailClosedCases } from './cases/fail-closed-cases.mjs'
import { runRealSmokeCases } from './cases/real-smoke.mjs'
import { runSafetyCases } from './cases/safety-cases.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const LOGS_DIR = path.join(HERE, 'logs')
const SUMMARY_PATH = path.join(LOGS_DIR, 's2-summary.json')
const SUMMARY_SHA_PATH = path.join(LOGS_DIR, 's2-summary.sha256')

const results = []
const productionDigestBefore = computeProductionFilesDigest()
const officialDshDigestBefore = computeOfficialDshReadOnlyDigestS2()
const originalDshHome = process.env.DSH_HOME
const isolatedHome = createIsolatedDshHome()

const context = {
  isolatedHome,
  canaries: S2_CANARIES,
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
      id: `S2-RUNNER-${name.toUpperCase()}`,
      requirement: 'S2 runner module execution',
      description: `module ${name} failed before producing case results`,
      mode: 'runner',
      status: error?.code === 'BLOCKED_ENV' ? 'BLOCKED' : 'FAIL',
      error: {
        code: typeof error?.code === 'string' ? error.code : 'RUNNER_ERROR',
        message: sanitizeErrorText(error?.message ?? error, S2_CANARIES),
      },
    })
  }
}

let cleanupOk = false
let cleanupError = null

try {
  await runModule('compat', runCompatCases)
  await runModule('provider-wire', runProviderWireCases)
  await runModule('edge', runEdgeCases)
  await runModule('isolation', runIsolationCases)
  await runModule('fail-closed', runFailClosedCases)
  await runModule('real-smoke', runRealSmokeCases)
  await runModule('safety', runSafetyCases)
} finally {
  try {
    cleanupOk = isolatedHome.cleanup()
  } catch (error) {
    cleanupOk = false
    cleanupError = sanitizeErrorText(error?.message ?? error, S2_CANARIES)
  }
}

const productionDigestAfter = computeProductionFilesDigest()
const officialDshDigestAfter = computeOfficialDshReadOnlyDigestS2()

const canaryGate = (() => {
  try {
    const scanned = assertNoSecretsOrHistory({ cases: results }, S2_CANARIES, 'S2 summary')
    return { id: 'GATE-CANARY', status: 'PASS', scannedNodes: scanned.scannedNodes }
  } catch (error) {
    return {
      id: 'GATE-CANARY',
      status: 'FAIL',
      code: typeof error?.code === 'string' ? error.code : 'SAFETY_GATE_FAILED',
      message: sanitizeErrorText(error?.message ?? error, S2_CANARIES),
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
  expectedFileCount: officialDshDigestAfter.expectedFileCount,
  missingFiles: officialDshDigestAfter.missingFiles,
}

const productionScan = scanProductionForExperimentsS2()
const productionScanGate = {
  id: 'GATE-PRODUCTION-NO-EXPERIMENT-REF',
  status: productionScan.srcImportsExperiments === false
    && productionScan.clientReferencesExperiments === false
    && productionScan.packageExportsReferenceExperiments === false ? 'PASS' : 'FAIL',
  srcFilesScanned: productionScan.srcFilesScanned,
  srcExperimentalReferences: productionScan.srcExperimentalReferences,
  clientReferencesExperiments: productionScan.clientReferencesExperiments,
  packageExportsReferenceExperiments: productionScan.packageExportsReferenceExperiments,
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
    message: sanitizeErrorText(error?.message ?? error, S2_CANARIES),
  }
}

const cleanupGate = {
  id: 'GATE-TEMP-CLEANUP',
  status: cleanupOk ? 'PASS' : 'FAIL',
  ...(cleanupError === null ? {} : { message: cleanupError }),
}

const safetyGates = [canaryGate, productionGate, officialDshGate, productionScanGate, touchGate, cleanupGate]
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
  spike: 'S2',
  scope: 'Provider Compatibility (Native History -> Provider Request View)',
  generatedAt: new Date().toISOString(),
  environment: {
    nodeVersion: process.version,
    platform: process.platform,
    dshPackagesVersion: '0.3.0-rc.5',
    dshPackagesAvailable: hasDshPackages(),
    llmProvider: 'official @deepseek-ai/dsh-llm-deepseek DeepSeekAdapter against isolated 127.0.0.1 loopback Messages endpoint (deterministic local SSE); real provider only with explicit S2_REAL_SMOKE_API_KEY',
    providerEndpoint: 'isolated loopback 127.0.0.1:<ephemeral> per case, closed in finally',
    realSmokeCredentialProvided: typeof process.env.S2_REAL_SMOKE_API_KEY === 'string' && process.env.S2_REAL_SMOKE_API_KEY.trim().length > 0,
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
    expectedFileCount: officialDshDigestAfter.expectedFileCount,
    missingFiles: officialDshDigestAfter.missingFiles,
  },
  cases: results,
}

let finalSummaryScanOk = true
try {
  assertNoSecretsOrHistory(summary, S2_CANARIES, 'S2 final summary')
} catch (error) {
  finalSummaryScanOk = false
  summary.safetyGates.push({
    id: 'GATE-FINAL-SUMMARY-CANARY',
    status: 'FAIL',
    code: typeof error?.code === 'string' ? error.code : 'SAFETY_GATE_FAILED',
    message: sanitizeErrorText(error?.message ?? error, S2_CANARIES),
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
fs.writeFileSync(SUMMARY_SHA_PATH, `${summaryDigest}  s2-summary.json\n`, 'utf8')

console.log(`S2 spike (Provider Compatibility): ${summary.summary.overallStatus}`)
for (const entry of results) {
  console.log(`${entry.status} ${entry.id}`)
}
console.log(`Cases: ${summary.summary.passed}/${summary.summary.total} passed, failed=${summary.summary.failed}, blocked=${summary.summary.blocked}`)
console.log(`Real provider smoke: ${results.filter((entry) => entry.id.startsWith('S2-REAL-SMOKE')).every((entry) => entry.status === 'PASS') ? 'PASS' : 'BLOCKED (credential unavailable)'}`)
console.log('Summary: experiments/1.2/s2-provider-compatibility/logs/s2-summary.json')
console.log(`Summary digest: ${summaryDigest}`)

process.exitCode = summary.summary.overallStatus === 'PASS' || summary.summary.overallStatus === 'CONDITIONAL' ? 0 : 1
