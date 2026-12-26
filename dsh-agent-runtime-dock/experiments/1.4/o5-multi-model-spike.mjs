// O5 spike: can one embedded OpenCode 2.6.7 host serve model-a and model-b under
// the same provider/endpoint/credential, switching via sessions.switchModel?
// Compare against a rebuild-per-switch simulation (host create + SQLite copy).
import fs from 'node:fs'
import path from 'node:path'
import { createOpenAiMock, createHost, makeConfig, promptAndWait, createRecorder, tempRoot, removeTemp } from './spike-support.mjs'

const { results, record } = createRecorder()
const PROVIDER = 'dsh-opencode-go'
const MODEL_A = 'deepseek-v4.1-flash'
const MODEL_B = 'deepseek-v4.1-pro'
const VARIANTS = [
  { id: 'low', settings: { reasoningEffort: 'low' } },
  { id: 'high', settings: { reasoningEffort: 'high' } },
  { id: 'max', settings: { reasoningEffort: 'max' } },
]
const ITERATIONS = 5
const round = (value) => Math.round(value * 100) / 100
const median = (values) => { const sorted = [...values].sort((a, b) => a - b); return round(sorted[Math.floor(sorted.length / 2)]) }

async function runReuse(mock, verbose = false) {
  const note = verbose ? record : () => {}
  const root = tempRoot('dsh-o5-reuse-')
  // Same provider, endpoint, credential, provider package: both models in one config.
  const config = makeConfig({ providerId: PROVIDER, models: { [MODEL_A]: { variants: VARIANTS }, [MODEL_B]: { variants: VARIANTS } }, baseURL: mock.url })
  const stats = { hostCreations: 0, hostCreateMs: 0, sqliteCopies: 0, sqliteCopyMs: 0, switchModelCalls: 0, prompts: 0 }
  const started = performance.now()
  let host
  try {
    host = await createHost(root, 'reuse', config)
    stats.hostCreations += 1
    stats.hostCreateMs += host.createMs
    const created = await host.sdk.sessions.create({ location: { directory: host.configDir }, model: { providerID: PROVIDER, id: MODEL_A, variant: 'high' }, title: 'o5-reuse' })
    const sessionID = created.id
    const reqBase = mock.requests.length
    await promptAndWait(host.sdk, sessionID, 'O5_REUSE_A')
    stats.prompts += 1
    const r0 = mock.requests[reqBase]
    note('reuse.first-model-a', r0?.model === MODEL_A && r0?.reasoning_effort === 'high', { model: r0?.model, reasoning_effort: r0?.reasoning_effort })

    await host.sdk.sessions.switchModel({ sessionID, model: { providerID: PROVIDER, id: MODEL_B, variant: 'max' } })
    stats.switchModelCalls += 1
    const afterB = await host.sdk.sessions.get({ sessionID })
    const reqB = mock.requests.length
    await promptAndWait(host.sdk, sessionID, 'O5_REUSE_B')
    stats.prompts += 1
    const r1 = mock.requests[reqB]
    const bodyB = JSON.stringify(r1?.body?.messages ?? [])
    note('reuse.switch-to-model-b-request-model', r1?.model === MODEL_B, { model: r1?.model, sessionModel: afterB?.model })
    note('reuse.switch-to-model-b-variant-max', r1?.reasoning_effort === 'max', { reasoning_effort: r1?.reasoning_effort })
    note('reuse.model-b-sees-prior-history', bodyB.includes('O5_REUSE_A'), { includesFirstPrompt: bodyB.includes('O5_REUSE_A'), messageRoles: (r1?.body?.messages ?? []).map((m) => m?.role) })

    await host.sdk.sessions.switchModel({ sessionID, model: { providerID: PROVIDER, id: MODEL_A, variant: 'high' } })
    stats.switchModelCalls += 1
    const reqA2 = mock.requests.length
    await promptAndWait(host.sdk, sessionID, 'O5_REUSE_A2')
    stats.prompts += 1
    const r2 = mock.requests[reqA2]
    const bodyA2 = JSON.stringify(r2?.body?.messages ?? [])
    note('reuse.switch-back-to-model-a-request-model', r2?.model === MODEL_A && r2?.reasoning_effort === 'high', { model: r2?.model, reasoning_effort: r2?.reasoning_effort })
    note('reuse.model-a-sees-model-b-history', bodyA2.includes('O5_REUSE_B'), { includesSecondPrompt: bodyA2.includes('O5_REUSE_B') })
  } catch (error) {
    note('reuse.flow', false, { error: String(error?.message ?? error) })
  } finally {
    try { await host?.sdk.close() } catch { /* ignore */ }
    removeTemp(root)
  }
  stats.totalMs = round(performance.now() - started)
  stats.hostCreateMs = round(stats.hostCreateMs)
  stats.sqliteCopyMs = round(stats.sqliteCopyMs)
  return stats
}

// Counterfactual baseline matching the current rebuild-per-switch design in
// src/drivers/opencode/driver.mjs (_switchModel copies live data dir, starts a
// fresh SDK host with only the target model configured, then switches).
async function runRebuild(mock, verbose = false) {
  const note = verbose ? record : () => {}
  const root = tempRoot('dsh-o5-rebuild-')
  const stats = { hostCreations: 0, hostCreateMs: 0, sqliteCopies: 0, sqliteCopyMs: 0, switchModelCalls: 0, prompts: 0 }
  const started = performance.now()
  let host
  const current = {}
  try {
    const configA = makeConfig({ providerId: PROVIDER, models: { [MODEL_A]: { variants: VARIANTS } }, baseURL: mock.url })
    host = await createHost(root, 'rebuild-0', configA)
    stats.hostCreations += 1
    stats.hostCreateMs += host.createMs
    current.dataDir = host.dataDir
    current.configDir = host.configDir
    const created = await host.sdk.sessions.create({ location: { directory: host.configDir }, model: { providerID: PROVIDER, id: MODEL_A, variant: 'high' }, title: 'o5-rebuild' })
    const sessionID = created.id
    const req0 = mock.requests.length
    await promptAndWait(host.sdk, sessionID, 'O5_REBUILD_A')
    stats.prompts += 1
    note('rebuild.first-model-a', mock.requests[req0]?.model === MODEL_A, { model: mock.requests[req0]?.model })

    async function rebuildTo(index, targetModel, targetVariant, promptText) {
      // Clone live data dir (including SQLite WAL/SHM) while old host still owns it.
      const copyStarted = performance.now()
      const nextName = 'rebuild-' + index
      const nextData = path.join(root, nextName + '-data')
      const nextConfig = path.join(root, nextName + '-config')
      const nextDb = path.join(nextData, 'opencode.db')
      fs.rmSync(nextData, { recursive: true, force: true })
      fs.mkdirSync(nextData, { recursive: true })
      fs.mkdirSync(nextConfig, { recursive: true })
      fs.cpSync(current.dataDir, nextData, { recursive: true })
      stats.sqliteCopies += 1
      stats.sqliteCopyMs += performance.now() - copyStarted
      const config = makeConfig({ providerId: PROVIDER, models: { [targetModel]: { variants: VARIANTS } }, baseURL: mock.url })
      const next = await createHost(root, nextName, config, nextDb)
      stats.hostCreations += 1
      stats.hostCreateMs += next.createMs
      const old = host
      host = next
      current.dataDir = next.dataDir
      current.configDir = next.configDir
      try {
        const existing = await next.sdk.sessions.get({ sessionID })
        if (existing?.id !== sessionID) throw new Error('session not found after copy')
        await next.sdk.sessions.switchModel({ sessionID, model: { providerID: PROVIDER, id: targetModel, variant: targetVariant } })
        stats.switchModelCalls += 1
      } finally {
        try { await old.sdk.close() } catch { /* ignore */ }
      }
      const before = mock.requests.length
      await promptAndWait(next.sdk, sessionID, promptText)
      stats.prompts += 1
      return mock.requests[before]
    }

    const rB = await rebuildTo(1, MODEL_B, 'max', 'O5_REBUILD_B')
    note('rebuild.model-b-request-model', rB?.model === MODEL_B && rB?.reasoning_effort === 'max', { model: rB?.model, reasoning_effort: rB?.reasoning_effort })
    const rA = await rebuildTo(2, MODEL_A, 'high', 'O5_REBUILD_A2')
    note('rebuild.model-a-request-model', rA?.model === MODEL_A && rA?.reasoning_effort === 'high', { model: rA?.model, reasoning_effort: rA?.reasoning_effort })
  } catch (error) {
    note('rebuild.flow', false, { error: String(error?.message ?? error) })
  } finally {
    try { await host?.sdk.close() } catch { /* ignore */ }
    removeTemp(root)
  }
  stats.totalMs = round(performance.now() - started)
  stats.hostCreateMs = round(stats.hostCreateMs)
  stats.sqliteCopyMs = round(stats.sqliteCopyMs)
  return stats
}

async function main() {
  const mock = await createOpenAiMock()
  const report = { generatedAt: new Date().toISOString(), sdkVersion: '2.6.7', iterations: ITERATIONS }
  try {
    // Warm up module loading / JIT so the measured runs are comparable.
    await runReuse(mock, false)
    await runRebuild(mock, false)
    mock.requests.length = 0
    const reuseRuns = []
    const rebuildRuns = []
    for (let i = 0; i < ITERATIONS; i += 1) {
      reuseRuns.push(await runReuse(mock, i === 0))
      rebuildRuns.push(await runRebuild(mock, i === 0))
    }
    const summarize = (runs) => ({
      hostCreations: runs[0].hostCreations,
      sqliteCopies: runs[0].sqliteCopies,
      switchModelCalls: runs[0].switchModelCalls,
      prompts: runs[0].prompts,
      medianTotalMs: median(runs.map((r) => r.totalMs)),
      medianHostCreateMs: median(runs.map((r) => r.hostCreateMs)),
      medianSqliteCopyMs: median(runs.map((r) => r.sqliteCopyMs)),
      totalMsRuns: runs.map((r) => r.totalMs),
    })
    report.reuse = summarize(reuseRuns)
    report.rebuildBaseline = summarize(rebuildRuns)
    report.requestsAfterWarmup = mock.requests.map((r) => ({ model: r.model, reasoning_effort: r.reasoning_effort }))
    record('reuse.counts.one-host-zero-copies', report.reuse.hostCreations === 1 && report.reuse.sqliteCopies === 0 && report.reuse.switchModelCalls === 2 && report.reuse.prompts === 3, report.reuse)
    record('rebuild.counts.three-hosts-two-copies', report.rebuildBaseline.hostCreations === 3 && report.rebuildBaseline.sqliteCopies === 2 && report.rebuildBaseline.switchModelCalls === 2 && report.rebuildBaseline.prompts === 3, report.rebuildBaseline)
    record('perf.recorded', true, { reuseMedianTotalMs: report.reuse.medianTotalMs, rebuildMedianTotalMs: report.rebuildBaseline.medianTotalMs, deltaMs: round(report.rebuildBaseline.medianTotalMs - report.reuse.medianTotalMs), note: 'local embedded mock; prompt latency dominates; no strict threshold' })
  } catch (error) {
    report.fatal = String(error?.stack ?? error)
  } finally {
    await mock.close()
  }
  report.checks = results
  report.ok = results.length > 0 && results.every((item) => item.ok) && report.fatal === undefined
  const outDir = path.join(import.meta.dirname, 'results')
  fs.mkdirSync(outDir, { recursive: true })
  fs.writeFileSync(path.join(outDir, 'o5-multi-model-spike.json'), JSON.stringify(report, null, 2) + '\n')
  process.stdout.write('SUMMARY ' + JSON.stringify({ ok: report.ok, passed: results.filter((r) => r.ok).length, total: results.length, reuse: report.reuse, rebuild: report.rebuildBaseline, fatal: report.fatal }) + '\n')
  if (!report.ok) process.exitCode = 1
}

await main()