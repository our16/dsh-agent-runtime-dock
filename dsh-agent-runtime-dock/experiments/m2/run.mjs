/**
 * M2 real-environment verification:
 *   1. CLI discovery on this machine (real PATH / npm global dirs).
 *   2. Model Resolver -> Claude adapter -> Runtime Launcher connection test
 *      (launches the real installed CLI with safe `--version` only; no model API call).
 *   3. OpenCode adapter config-generation spike (OpenCode is not installed here;
 *      adapter stays fail-closed/unverified).
 *
 * Uses a mock DSH model source so this script can run without booting DSH;
 * real DSH service integration is covered by test/management/dsh-integration.
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { AgentRuntimeManager } from '../../src/management/manager.mjs'
import { RuntimeRegistry } from '../../src/management/runtime-registry.mjs'
import { RuntimeModelResolver } from '../../src/management/model-resolver.mjs'
import { ModelAdapterRegistry, claudeModelAdapter, openCodeModelAdapter } from '../../src/management/model-adapters.mjs'
import { RuntimeLauncher } from '../../src/management/runtime-launcher.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const LOGS_DIR = path.join(HERE, 'logs')
const SECRET = 'sk-demo-model-secret-not-real-123456'
const checks = []
const check = (id, ok, detail) => {
  checks.push({ id, ok: Boolean(ok), ...(detail === undefined ? {} : { detail }) })
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${id}${ok || detail === undefined ? '' : ` — ${JSON.stringify(detail)}`}`)
}

function makeResolver() {
  const state = {
    selection: { provider: 'anthropic', model: 'claude-sonnet-test' },
    endpoint: 'https://api.anthropic.com',
    secretRef: 'DEMO_DSH_ANTHROPIC_KEY',
  }
  const source = {
    async readSelection() { return state.selection },
    async resolveModelInfo(provider, model) { return { provider, id: model, name: 'Demo Claude Model', context: { contextWindow: 200000 }, defaultMaxTokens: 8192 } },
    listConfigurableProviders() { return [{ provider: 'anthropic', displayName: 'Anthropic', settingsNs: 'demo', settingsPath: [], defaultBaseURL: state.endpoint }] },
    describeSettings() { return [{ ns: 'demo', revision: 1, value: { apiKeyEnv: state.secretRef } }] },
    getLaunchEnv() { return undefined },
    async credentialStatus(ref) { return { secretRef: ref, configured: ref === state.secretRef, source: 'mock' } },
    async resolveSecret(ref) { return ref === state.secretRef ? SECRET : undefined },
  }
  return { resolver: new RuntimeModelResolver({ source, now: () => Date.now() }), state }
}

async function main() {
  fs.mkdirSync(LOGS_DIR, { recursive: true })
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-m2-real-'))
  const registry = new RuntimeRegistry()
  const { resolver } = makeResolver()
  const adapters = new ModelAdapterRegistry([claudeModelAdapter, openCodeModelAdapter])
  const manager = new AgentRuntimeManager({
    registry,
    resolver,
    adapters,
    tempRoot: path.join(tempDir, 'launch'),
    // Real auth confirmation is intentionally not faked: unknown is the honest state.
    authProbe: () => ({ status: 'unknown' }),
    listRegisteredDrivers: () => [], // no Claude Driver exists in M2
    env: process.env,
    platform: process.platform,
  })
  try {
    const snapshot = await manager.detectAll()
    const byId = Object.fromEntries(snapshot.runtimes.map((r) => [r.id, r]))
    const claude = byId['claude-code']
    const opencode = byId['opencode']
    const pi = byId['pi']
    check('real.claude-found', claude.cli.installed === true, { path: claude.cli.executablePath, source: claude.cli.source, candidates: claude.cli.candidates?.map((c) => c.path) })
    check('real.claude-version', /^\d+\.\d+\.\d+/.test(String(claude.version ?? '')), claude.version)
    check('real.claude-auth-unknown-not-ready', claude.authentication.status === 'unknown' && claude.status === 'authentication_unknown' && claude.ready === false, { status: claude.status, auth: claude.authentication })
    check('real.claude-model-compatible', claude.model.compatibility.compatible === true && claude.model.compatibility.adapterVerified === true)
    check('real.claude-driver-not-registered', claude.driver.registered === false)
    check('real.opencode-installed-state', opencode.cli.installed === (opencode.status !== 'not_installed'), { status: opencode.status, installed: opencode.cli.installed, path: opencode.cli.executablePath })
    check('real.pi-installed-state', pi.cli.installed === (pi.status !== 'not_installed'), { status: pi.status, installed: pi.cli.installed })

    // Real CLI launch test (safe --version only) with DSH model env injected.
    let tested
    if (claude.cli.installed) {
      tested = await manager.testConnection('claude-code')
      check('real.claude-launch-test', tested.ok === true && tested.exitCode === 0, { stage: tested.stage, exitCode: tested.exitCode, stdout: tested.stdout, error: tested.error })
      check('real.claude-launch-redacts-secret', !String(tested.stdout ?? '').includes(SECRET) && !String(tested.stderr ?? '').includes(SECRET) && !JSON.stringify(tested).includes(SECRET))
    } else {
      tested = { skipped: true, reason: 'Claude CLI not installed on this machine' }
    }

    // OpenCode adapter spike: generate isolated config from a local custom endpoint.
    const opencodeConfig = openCodeModelAdapter.ensureConfig({
      version: 1,
      providerId: 'local-gateway',
      modelId: 'qwen3-coder',
      endpoint: 'http://127.0.0.1:8080/v1',
      credentials: { source: 'dsh', secretRef: 'LOCAL_GATEWAY_KEY', configured: true },
      parameters: { contextWindow: 128000, maxTokens: 16384 },
      source: { configId: 'llm-pi-ai:providers.local-gateway', revision: 'r-demo' },
      metadata: { providerName: 'Local Gateway', modelName: 'Qwen3 Coder' },
    }, { credentialConfigured: true })
    check('spike.opencode-config-model-ref', opencodeConfig.model === 'dsh-local-gateway/qwen3-coder', opencodeConfig.model)
    check('spike.opencode-config-provider-package', opencodeConfig.providers['dsh-local-gateway'].package === '@opencode/ai/providers/openai-compatible')
    check('spike.opencode-config-baseurl', opencodeConfig.providers['dsh-local-gateway'].settings.baseURL === 'http://127.0.0.1:8080/v1')
    check('spike.opencode-config-no-secret', !JSON.stringify(opencodeConfig).includes(SECRET))
    check(
      'spike.opencode-adapter-version-gated',
      openCodeModelAdapter.verified === true
        && Array.isArray(openCodeModelAdapter.testedVersions)
        && openCodeModelAdapter.testedVersions.includes('2.6.7')
        && opencode.model.compatibility.adapterVerified === false,
      { verified: openCodeModelAdapter.verified, testedVersions: openCodeModelAdapter.testedVersions, runtimeAdapterVerified: opencode.model.compatibility.adapterVerified },
    )

    const report = {
      experiment: 'm2-real-environment',
      generatedAt: new Date().toISOString(),
      platform: process.platform,
      node: process.version,
      summary: snapshot.summary,
      runtimes: snapshot.runtimes.map((r) => ({
        id: r.id, status: r.status, ready: r.ready, version: r.version,
        cli: { installed: r.cli.installed, executablePath: r.cli.executablePath, source: r.cli.source, candidates: r.cli.candidates?.map((c) => c.path), duplicates: r.cli.duplicates?.map((c) => c.path) },
        authentication: r.authentication, driver: r.driver,
        modelCompatibility: r.model.compatibility,
      })),
      connectionTest: tested,
      opencodeSpikeConfig: opencodeConfig,
      checks,
      ok: checks.every((c) => c.ok),
    }
    fs.writeFileSync(path.join(LOGS_DIR, 'm2-real-env-report.json'), JSON.stringify(report, null, 2) + '\n')
    const lines = [
      'M2 real-environment verification',
      `generated: ${report.generatedAt}`,
      `platform: ${report.platform} / node ${report.node}`,
      '',
      ...snapshot.runtimes.map((r) => `${r.id}: status=${r.status} installed=${r.cli.installed} version=${r.version ?? '-'} path=${r.cli.executablePath ?? '-'}`),
      '',
      ...checks.map((c) => `${c.ok ? 'ok  ' : 'FAIL'} ${c.id}${c.ok || c.detail === undefined ? '' : ` — ${JSON.stringify(c.detail)}`}`),
      '',
      `TOTAL: ${report.ok ? 'PASS' : 'FAIL'} — ${checks.filter((c) => c.ok).length}/${checks.length} checks`,
    ]
    fs.writeFileSync(path.join(LOGS_DIR, 'm2-real-env-report.txt'), lines.join('\n') + '\n')
    console.log(lines.at(-1))
    process.exitCode = report.ok ? 0 : 1
  } finally {
    manager.dispose()
    fs.rmSync(tempDir, { recursive: true, force: true })
  }
}

await main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
