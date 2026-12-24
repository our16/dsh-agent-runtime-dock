/**
 * M3-B1.1 P3/P4 — fault injection F01-F10 and resource/security checks.
 * Uses REAL OpenCode 2.6.7 processes + REAL DSH 0.3 Host + isolated local mock LLM
 * (never real credentials); every fault is executed against a real child process.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { hasDshPackages, registerDshResolver } from '../../test-support/dsh.mjs'
if (hasDshPackages()) registerDshResolver()
const { createTestHost, effectLabels } = await import('../../test-support/l1-host.mjs')
const { createMockLlm, FAKE_SECRET, OPENCODE_EXE } = await import('../../test-support/opencode.mjs')
const { AgentRuntimeManager } = await import('../../src/management/manager.mjs')
const { JsonRuntimeConfigStore, RuntimeRegistry } = await import('../../src/management/runtime-registry.mjs')
const { SessionModelBindingStore } = await import('../../src/management/session-model-binding-store.mjs')
const { createOpenCodeDriver } = await import('../../src/drivers/opencode/index.mjs')
const { OpenCodeEventStream } = await import('../../src/drivers/opencode/event-stream.mjs')

const HERE = path.dirname(fileURLToPath(import.meta.url))
const LOGS = path.join(HERE, 'logs')
fs.mkdirSync(LOGS, { recursive: true })

const results = []
const check = (id, ok, detail) => {
  results.push({ id, ok: Boolean(ok), ...(detail === undefined ? {} : { detail }) })
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${id}${ok || detail === undefined ? '' : ' — ' + JSON.stringify(detail)}`)
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
function redact(value, secrets = [FAKE_SECRET]) {
  let text = JSON.stringify(value ?? null)
  for (const s of secrets) if (typeof s === 'string' && s.length >= 4) text = text.split(s).join('[REDACTED]')
  return text.replace(/\b(sk-[A-Za-z0-9_-]{8,}|Bearer\s+[A-Za-z0-9._~+/=-]{12,})\b/g, '[REDACTED]')
}
function safe(value, secrets) { return JSON.parse(redact(value, secrets)) }
function killPid(pid) {
  if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' })
  else { try { process.kill(pid, 'SIGKILL') } catch {} }
}
function opencodeProcessCount() {
  if (process.platform !== 'win32') return 0
  const r = spawnSync('tasklist', ['/FI', 'IMAGENAME eq opencode.exe', '/NH'], { encoding: 'utf8' })
  return String(r.stdout ?? '').split(/\r?\n/).filter((l) => /opencode\.exe/i.test(l)).length
}

const testErrors = []
let handles = []
async function runFault(id, label, fn) {
  const started = Date.now()
  const handleStart = handles.length
  const entry = { id, label, expected: '', actual: '', ok: false, durationMs: 0, error: undefined, fixNeeded: false }
  try {
    const outcome = await fn()
    entry.expected = outcome.expected
    entry.actual = outcome.actual
    entry.ok = Boolean(outcome.ok)
    entry.fixNeeded = Boolean(outcome.fixNeeded)
  } catch (error) {
    entry.error = String(error?.stack ?? error).slice(0, 2500)
    entry.ok = false
    entry.fixNeeded = true
  }
  entry.durationMs = Date.now() - started
  for (const h of handles.slice(handleStart)) await h.dispose().catch(() => {})
  handles.length = handleStart
  results.push(entry)
  check(`F.${id} ${label}`, entry.ok, entry.error ? { error: entry.error } : { expected: entry.expected, actual: entry.actual, fixNeeded: entry.fixNeeded })
}

async function main() {
  const baseline = { opencodeProcesses: opencodeProcessCount(), effects: 0, tempDirs: 0, activeFetch: 0 }
  const mock = await createMockLlm({
    shouldFail: (prompt) => prompt.includes('M3B11_FAIL'),
    script: (prompt, body) => {
      if (prompt.includes('M3B11_SLOW')) return { deltas: [], tools: [], delayMs: 12000 }
      if (prompt.includes('M3B11_HANG')) return { deltas: ['HANG'], tools: [], delayMs: 30000 }
      return { deltas: ['M3B11_', 'FAULT_', 'OK'], tools: [] }
    },
  })
  const host = await createTestHost()
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-m3b11-faults-'))
  let mounted
  const origFetch = globalThis.fetch
  let activeFetch = 0
  globalThis.fetch = function countedFetch(...args) {
    activeFetch += 1
    return Promise.resolve(origFetch.apply(this, args)).finally(() => { activeFetch -= 1 })
  }
  const cleanupCounts = new Map()
  const origStop = OpenCodeEventStream.prototype.stop
  let streamStopCalls = 0
  OpenCodeEventStream.prototype.stop = function countedStop(...args) { streamStopCalls += 1; return origStop.apply(this, args) }
  try {
    host.ctx.llm.registerConfigurableProviders([{ provider: 'm1-ping', displayName: 'M1 Mock', settingsNs: 'llm-m1-test', settingsPath: [], defaultBaseURL: mock.url }])
    host.ctx.provide('agentDefaultModel', { currentSelection: () => ({ provider: 'm1-ping', model: 'ping' }) })
    host.ctx.provide('settings', { describe: () => [{ ns: 'llm-m1-test', revision: 1, value: { apiKeyEnv: 'M1_DSH_KEY' } }] })
    host.ctx.provide('credentials', {
      describe: async (ref) => ({ configured: ref === 'M1_DSH_KEY', source: 'file', writable: true, masked: '****' }),
      resolve: async (ref) => (ref === 'M1_DSH_KEY' ? { value: FAKE_SECRET, source: 'file' } : undefined),
    })
    mounted = await host.mountPlugin({ management: { stateFile: path.join(dir, 'runtimes.json'), autoDetectOnStart: false, console: { enabled: false } } })
    if (mounted.error) throw mounted.error
    const dock = host.ctx.get('agentRuntimeDock')
    const manager = host.ctx.get('agentRuntimeManagement')
    const origCleanup = manager.launcher.cleanupSpec.bind(manager.launcher)
    manager.launcher.cleanupSpec = function countedCleanup(spec) {
      const key = spec?.tempDir ?? '<none>'
      cleanupCounts.set(key, (cleanupCounts.get(key) ?? 0) + 1)
      return origCleanup(spec)
    }
    manager.updateRuntimeConfig('opencode', { customPath: OPENCODE_EXE, enabled: true })
    await manager.detectRuntime('opencode')
    baseline.effects = effectLabels(host.ctx.fiber.getEffects()).length
    baseline.tempDirs = manager.launcher.tempDirs.size
    baseline.activeFetch = activeFetch
    baseline.opencodeProcesses = opencodeProcessCount()
    const driver = dock.getDriver('opencode')

    const create = async (id) => {
      dock.selectDriver(id, 'opencode')
      const h = await host.ctx.agents.create({ sessionId: id, meta: { cwd: host.root }, agentOptions: { provider: 'm1-ping', model: 'ping' } })
      handles.push(h)
      return h
    }
    const eventsSince = (h, n) => h.agent.session.snapshotEvents().slice(n)
    const turnEnd = (h, n) => eventsSince(h, n).filter((e) => e.type === 'turn/end').map((e) => e.data.reason)
    const startTurn = (h, text) => {
      const n = h.agent.session.snapshotEvents().length
      h.agent.followup(host.userMessage(text))
      return n
    }
    const waitStatus = async (h, status, timeoutMs = 10000) => {
      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) { if (h.agent.status === status) return true; await sleep(50) }
      return false
    }
    const waitMockPrompt = async (needle, timeoutMs = 10000) => {
      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) { if (mock.requests.some((r) => r.promptSnippet.includes(needle))) return true; await sleep(50) }
      return false
    }

    /* F01 */
    await runFault('F01', 'OpenCode 启动失败', async () => {
      const stub = path.join(host.root, 'fail-serve.cmd')
      fs.writeFileSync(stub, '@echo off\r\nif "%~1"=="--version" (echo opencode v2.6.7 & exit /b 0)\r\necho simulated serve failure 1>&2 & exit /b 7\r\n')
      manager.updateRuntimeConfig('opencode', { customPath: stub, enabled: true })
      const before = manager.launcher.tempDirs.size
      let code
      try { await create('F01') } catch (e) { code = e?.code }
      manager.updateRuntimeConfig('opencode', { customPath: OPENCODE_EXE, enabled: true })
      await manager.detectRuntime('opencode')
      const ok = code === 'OPENCODE_START_FAILED' && host.ctx.agents.get('F01') === undefined && driver.inspect().activeSessions === 0 && manager.launcher.tempDirs.size === before && activeFetch === 0
      return { expected: '明确 OPENCODE_START_FAILED，无 agent，临时目录与 HTTP 清理', actual: { code, active: driver.inspect().activeSessions, tempDirs: manager.launcher.tempDirs.size - before, activeFetch }, ok }
    })

    /* F02 */
    await runFault('F02', 'OpenCode 运行中异常退出', async () => {
      const h = await create('F02')
      const n = startTurn(h, 'M3B11_SLOW F02')
      await waitMockPrompt('M3B11_SLOW F02')
      killPid(h.link.extra.serverPid)
      await h.agent.whenIdle()
      const reasons = turnEnd(h, n)
      const ok = h.agent.status === 'idle' && reasons.length === 1 && reasons[0].kind !== 'completed' && host.agentErrors.length > 0
      return { expected: '明确失败状态，turn/end 非 completed，status idle', actual: { status: h.agent.status, reasons, agentErrors: host.agentErrors.length }, ok }
    })

    /* F03 */
    await runFault('F03', 'SSE 连接中断', async () => {
      const h = await create('F03')
      const n = startTurn(h, 'M3B11_SLOW F03')
      await waitMockPrompt('M3B11_SLOW F03')
      killPid(h.link.extra.serverPid)
      const started = Date.now()
      await h.agent.whenIdle()
      const elapsed = Date.now() - started
      const reasons = turnEnd(h, n)
      const sseStatus = driver.inspect().sessions.find((s) => s.dshSessionId === 'F03')?.sseStatus
      const ok = sseStatus === 'disconnected' && elapsed < 10000 && h.agent.status === 'idle' && reasons[0]?.kind !== 'completed'
      return { expected: '及时检测断连，不无限等待，Session 明确失败', actual: { sseStatus, elapsedMs: elapsed, status: h.agent.status, reasons }, ok }
    })

    /* F04 */
    await runFault('F04', 'HTTP 请求超时', async () => {
      const timeoutDriver = createOpenCodeDriver({ manager, loopCtx: host.ctx, executionTimeoutMs: 3000 })
      const h = await timeoutDriver.createAgent(host.ctx, { sessionId: 'F04', meta: { cwd: host.root }, agentOptions: { provider: 'm1-ping', model: 'ping' } })
      handles.push(h)
      const n = startTurn(h, 'M3B11_HANG F04')
      const started = Date.now()
      await h.agent.whenIdle()
      const elapsed = Date.now() - started
      const reasons = turnEnd(h, n)
      const tempDir = h.link.extra.tempDir
      await sleep(400)
      let nativeActive = null
      try { nativeActive = (await h.runtime.ctx.client.activeSessions()).json?.data ?? null } catch { /* ignore */ }
      await h.dispose()
      const nativeStillRunning = Object.values(nativeActive ?? {}).some((v) => v?.type === 'running')
      const ok = elapsed >= 2500 && elapsed < 20000 && reasons[0]?.kind === 'error' && h.agent.status === 'idle' && nativeStillRunning === false && !fs.existsSync(tempDir) && activeFetch === 0
      return { expected: '执行超时后明确失败、释放 HTTP 与临时资源', actual: { elapsedMs: elapsed, reasons, status: h.agent.status, nativeActiveAfterDshTimeout: nativeActive, tempExists: fs.existsSync(tempDir), activeFetch }, ok }
    })

    /* F05 */
    await runFault('F05', 'dispose 时仍有请求执行', async () => {
      const h = await create('F05')
      const n = startTurn(h, 'M3B11_SLOW F05')
      await waitMockPrompt('M3B11_SLOW F05')
      const started = Date.now()
      await h.dispose()
      await h.agent.whenIdle()
      const elapsed = Date.now() - started
      const reasons = turnEnd(h, n)
      const ok = elapsed < 8000 && !fs.existsSync(h.link.extra.tempDir) && activeFetch === 0 && reasons[0]?.kind !== 'completed' && host.agentErrors.length > 0
      return { expected: '请求结束/取消，turn/end 非 completed，无残留', actual: { elapsedMs: elapsed, reasons, tempExists: fs.existsSync(h.link.extra.tempDir), activeFetch, agentErrors: host.agentErrors.length }, ok }
    })

    /* F06 */
    await runFault('F06', '模型请求失败', async () => {
      const h = await create('F06')
      const n = startTurn(h, 'M3B11_FAIL F06')
      await h.agent.whenIdle()
      const reasons = turnEnd(h, n)
      const failedText = eventsSince(h, n).filter((e) => e.type === 'assistant/message').length
      const n2 = startTurn(h, 'M3B11_OK F06 recovery')
      await h.agent.whenIdle()
      const reasons2 = turnEnd(h, n2)
      const ok = reasons[0]?.kind === 'error' && failedText === 0 && h.agent.status === 'idle' && reasons2[0]?.kind === 'completed' && eventsSince(h, n2).some((e) => e.type === 'assistant/message')
      return { expected: '失败不假装成功，后续请求可继续', actual: { failReason: reasons[0], failedAssistantMessages: failedText, recoveryReason: reasons2[0], status: h.agent.status }, ok }
    })

    /* F07 */
    await runFault('F07', 'Server 进程被强制终止', async () => {
      const h = await create('F07')
      killPid(h.link.extra.serverPid)
      const deadline = Date.now() + 8000
      let sseStatus
      while (Date.now() < deadline) {
        sseStatus = driver.inspect().sessions.find((s) => s.dshSessionId === 'F07')?.sseStatus
        if (sseStatus === 'disconnected') break
        await sleep(50)
      }
      const n = startTurn(h, 'M3B11_OK after F07 kill')
      const started = Date.now()
      await h.agent.whenIdle()
      const elapsed = Date.now() - started
      const reasons = turnEnd(h, n)
      await h.dispose()
      const errorCount = host.agentErrors.length
      const failedExplicitly = (reasons.length > 0 && reasons[0].kind !== 'completed') || (reasons.length === 0 && errorCount > 0)
      const ok = sseStatus === 'disconnected' && elapsed < 8000 && failedExplicitly && !fs.existsSync(h.link.extra.tempDir) && driver.inspect().activeSessions === 0
      return { expected: '检测异常退出，后续请求明确失败，dispose 清理', actual: { sseStatus, elapsedMs: elapsed, reasons, tempExists: fs.existsSync(h.link.extra.tempDir) }, ok }
    })

    /* F08 */
    await runFault('F08', '连续 dispose', async () => {
      const h = await create('F08')
      const tempDir = h.link.extra.tempDir
      const stopBefore = streamStopCalls
      const p1 = h.dispose(); const p2 = h.dispose(); const p3 = h.dispose()
      const shared = p1 === p2 && p2 === p3
      await Promise.all([p1, p2, p3])
      const cleanupCount = cleanupCounts.get(tempDir) ?? 0
      const stopCount = streamStopCalls - stopBefore
      const ok = shared && cleanupCount === 1 && stopCount === 1 && !fs.existsSync(tempDir) && driver.inspect().activeSessions === 0
      return { expected: 'Promise 共享，清理仅执行一次，幂等无异常', actual: { sharedPromise: shared, cleanupCount, streamStopCount: stopCount, tempExists: fs.existsSync(tempDir) }, ok, fixNeeded: !shared || cleanupCount !== 1 || stopCount !== 1 }
    })

    /* F09 */
    await runFault('F09', '并发 dispose', async () => {
      const h = await create('F09')
      const tempDir = h.link.extra.tempDir
      const stopBefore = streamStopCalls
      await Promise.all([...Array.from({ length: 5 }, () => h.dispose()), driver.dispose()])
      const cleanupCount = cleanupCounts.get(tempDir) ?? 0
      const stopCount = streamStopCalls - stopBefore
      const ok = cleanupCount === 1 && stopCount === 1 && !fs.existsSync(tempDir) && driver.inspect().activeSessions === 0 && activeFetch === 0
      return { expected: '并发 dispose 仅清理一次，无资源竞争', actual: { cleanupCount, streamStopCount: stopCount, tempExists: fs.existsSync(tempDir), activeFetch }, ok, fixNeeded: cleanupCount !== 1 || stopCount !== 1 }
    })

    /* F10 */
    await runFault('F10', 'SSE 读取过程中 dispose', async () => {
      const h = await create('F10')
      const n = startTurn(h, 'M3B11_SLOW F10')
      await waitMockPrompt('M3B11_SLOW F10')
      const started = Date.now()
      await h.dispose()
      await h.agent.whenIdle()
      const elapsed = Date.now() - started
      const reasons = turnEnd(h, n)
      const sseStatus = driver.inspect().sessions.find((s) => s.dshSessionId === 'F10')?.sseStatus
      const ok = elapsed < 8000 && !fs.existsSync(h.link.extra.tempDir) && activeFetch === 0 && reasons[0]?.kind !== 'completed' && driver.inspect().activeSessions === 0
      return { expected: 'Reader、连接与进程全部释放，turn/end 非 completed', actual: { elapsedMs: elapsed, reasons, tempExists: fs.existsSync(h.link.extra.tempDir), activeFetch, sseStatus, active: driver.inspect().activeSessions }, ok }
    })

    /* Resource & security comparison */
    await sleep(500)
    const after = {
      opencodeProcesses: opencodeProcessCount(),
      effects: effectLabels(host.ctx.fiber.getEffects()).length,
      tempDirs: manager.launcher.tempDirs.size,
      activeFetch,
      activeSessions: driver.inspect().activeSessions,
      connectedSse: driver.inspect().sessions.filter((s) => s.sseStatus === 'connected').length,
      logContainsSecret: host.trace.some((e) => JSON.stringify(e).includes(FAKE_SECRET)),
      mockLogContainsSecret: JSON.stringify(mock.requests).includes(FAKE_SECRET),
    }
    check('resource.process-cleaned', after.opencodeProcesses === baseline.opencodeProcesses, { before: baseline.opencodeProcesses, after: after.opencodeProcesses })
    check('resource.temp-dirs-cleaned', after.tempDirs === baseline.tempDirs, { before: baseline.tempDirs, after: after.tempDirs })
    check('resource.http-inflight-zero', after.activeFetch === 0, { before: baseline.activeFetch, after: after.activeFetch })
    check('resource.active-runtimes-zero', after.activeSessions === 0 && after.connectedSse === 0, after)
    check('resource.no-listener-growth', after.effects <= baseline.effects + 2, { before: baseline.effects, after: after.effects })
    check('security.no-secret-in-host-trace', after.logContainsSecret === false && after.mockLogContainsSecret === false, after)
    fs.writeFileSync(path.join(LOGS, 'faults-report.json'), JSON.stringify(safe({ baseline, after, results, cleanupCounts: [...cleanupCounts.entries()], streamStopCalls, generatedAt: new Date().toISOString() }), null, 2) + '\n')
  } finally {
    globalThis.fetch = origFetch
    OpenCodeEventStream.prototype.stop = origStop
    for (const h of handles) await h.dispose().catch(() => {})
    await mock.close()
    await host.dispose()
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

await main().catch((e) => { console.error(redact(e?.stack ?? String(e))); process.exitCode = 1 })