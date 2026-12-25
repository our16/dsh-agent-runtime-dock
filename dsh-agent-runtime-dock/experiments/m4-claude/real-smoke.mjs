/**
 * M4-L1 real SDK smoke (C12).
 *
 * Drives the Claude Driver through the real DSH 0.3 host and plugin with the
 * OFFICIAL `@anthropic-ai/claude-agent-sdk@0.3.358` (no injected fake SDK),
 * using the local Claude Code login already present on this machine. It sends
 * one short text-only turn in an isolated temp cwd so the cost is minimal and
 * only records redacted evidence (never credentials or env dumps).
 *
 * Run: node experiments/m4-claude/real-smoke.mjs
 * Result is written to experiments/m4-claude/logs/real-smoke.json
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { hasDshPackages, registerDshResolver } from '../../test-support/dsh.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const LOGS = path.join(HERE, 'logs')
fs.mkdirSync(LOGS, { recursive: true })

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const redact = (value) => String(value ?? '')
  .replace(/\b(sk-[A-Za-z0-9_-]{8,}|Bearer\s+[A-Za-z0-9._~+/=-]{12,})\b/g, '[REDACTED]')
  .slice(0, 4000)

function classifyFailure(message) {
  const text = String(message ?? '')
  if (/authentication|not logged in|login|unauthorized|\b401\b|api key|invalid x-api-key/i.test(text)) return 'BLOCKED_AUTH'
  if (/credit|billing|quota|rate.?limit|usage limit|\b429\b/i.test(text)) return 'BLOCKED_COST'
  return 'FAIL'
}

const evidence = {
  kind: 'm4-claude-real-sdk-smoke',
  at: new Date().toISOString(),
  sdk: '@anthropic-ai/claude-agent-sdk@0.3.358',
  runtimeKind: 'claude-code',
  fakeSdkInjected: false,
  status: 'RUNNING',
  prompt: 'Reply with exactly this text and nothing else: SMOKE_OK',
}

if (!hasDshPackages()) {
  evidence.status = 'BLOCKED'
  evidence.reason = 'DSH 0.3.0-rc.5 packages are not available on this machine'
  fs.writeFileSync(path.join(LOGS, 'real-smoke.json'), JSON.stringify(evidence, null, 2))
  console.error('BLOCKED: ' + evidence.reason)
  process.exitCode = 2
} else {
  registerDshResolver()
  const { createTestHost } = await import('../../test-support/l1-host.mjs')
  let host
  let handle
  const startedAt = Date.now()
  try {
    // This machine's Claude Code login lives in the user's Claude Code settings
    // env (a relay endpoint + auth token) rather than ~/.claude/.credentials.json.
    // The driver keeps its production default `settingSources: []` (isolated from
    // user filesystem settings), so the smoke forwards ONLY the existing local
    // ANTHROPIC_* env values to the SDK child process. Values are never logged,
    // stored in evidence, or passed on argv.
    const settingsFile = path.join(os.homedir(), '.claude', 'settings.json')
    const localAuthEnv = {}
    if (fs.existsSync(settingsFile)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(settingsFile, 'utf8'))
        for (const [key, value] of Object.entries(parsed?.env ?? {})) {
          if (/^ANTHROPIC_/.test(key) && typeof value === 'string' && value.length > 0) localAuthEnv[key] = value
        }
      } catch { /* report as unauthenticated below if env is missing */ }
    }
    evidence.authSource = Object.keys(localAuthEnv).length > 0
      ? 'local Claude Code settings env (ANTHROPIC_* forwarded to SDK child; values not logged)'
      : 'no local ANTHROPIC_* settings env found'
    host = await createTestHost()
    const mounted = await host.mountPlugin({
      claude: {
        executionTimeoutMs: 90_000,
        queryOptions: {
          maxTurns: 1,
          ...(Object.keys(localAuthEnv).length > 0 ? { env: { ...process.env, ...localAuthEnv } } : {}),
        },
      },
      management: {
        stateFile: path.join(host.root, 'runtimes.json'),
        autoDetectOnStart: false,
        console: { enabled: false },
      },
    })
    if (mounted.error !== undefined) throw mounted.error
    const dock = host.ctx.get('agentRuntimeDock')
    dock.selectDriver('sess-m4-real-smoke', 'claude')
    handle = await host.ctx.agents.create({
      sessionId: 'sess-m4-real-smoke',
      meta: { cwd: host.root },
      agentOptions: { provider: 'm1-ping', model: 'ping' },
    })
    evidence.driverId = handle.driverId
    evidence.linkRuntimeKind = handle.link?.runtimeKind
    evidence.sdkVersion = handle.link?.extra?.sdkVersion

    handle.agent.followup(host.userMessage(evidence.prompt))
    await Promise.race([
      handle.agent.whenIdle(),
      sleep(95_000).then(() => { throw new Error('real smoke exceeded 95s wall clock') }),
    ])
    evidence.elapsedMsToIdle = Date.now() - startedAt

    const events = handle.agent.session.snapshotEvents()
    const typeCounts = {}
    for (const event of events) typeCounts[event.type] = (typeCounts[event.type] ?? 0) + 1
    evidence.dshEventCounts = typeCounts
    const assistant = events.filter((e) => e.type === 'assistant/message')
    evidence.assistantTexts = assistant.map((e) => {
      const content = e.data?.message?.content
      return Array.isArray(content) ? content.map((b) => b?.text ?? '').join('') : String(content ?? '')
    })
    const turnEnds = events.filter((e) => e.type === 'turn/end')
    evidence.turnEndReasons = turnEnds.map((e) => e.data?.reason)
    evidence.agentErrorCount = host.agentErrors.length
    evidence.agentErrors = host.agentErrors.map((e) => redact(e.message))
    const rawRecords = events.filter((e) => e.type === 'plugin:agent-driver/claude-raw')
    evidence.rawNativeTypes = [...new Set(rawRecords.map((e) => e.data?.type))]
    evidence.sawSystemInit = evidence.rawNativeTypes.includes('system.init')
    evidence.sawStreamEvent = rawRecords.some((e) => e.data?.type === 'stream_event')
      || events.some((e) => e.type === 'plugin:agent-driver/claude-raw' && typeof e.data?.data === 'string' && e.data.data.includes('content_block_delta'))
    const snapshot = handle.runtime.snapshot()
    evidence.canonicalTypes = handle.runtime.ctx.adapter.canonicalEvents.reduce((acc, e) => {
      acc[e.type] = (acc[e.type] ?? 0) + 1
      return acc
    }, {})
    evidence.sessionEstablished = handle.runtime.ctx.sessionEstablished === true
    evidence.observedVersion = snapshot.observedVersion
    evidence.observedModel = snapshot.observedModel
    evidence.nativeSessionIdPresent = typeof snapshot.nativeSessionId === 'string' && snapshot.nativeSessionId.length > 0

    const transcript = evidence.assistantTexts.join('')
    const completed = evidence.turnEndReasons.length === 1 && evidence.turnEndReasons[0]?.kind === 'completed'
    const ok = evidence.agentErrorCount === 0
      && evidence.sessionEstablished
      && evidence.sawSystemInit
      && completed
      && /SMOKE_OK/.test(transcript)
      && evidence.driverId === 'claude'
      && evidence.linkRuntimeKind === 'claude-code'
    if (!ok) {
      evidence.status = classifyFailure(JSON.stringify({ errors: evidence.agentErrors, reasons: evidence.turnEndReasons }))
      evidence.reason = 'real SDK turn did not satisfy all smoke assertions'
    } else {
      evidence.status = 'PASS'
    }

    // Dispose and confirm no live queries/sessions remain.
    const runtime = handle.runtime
    await handle.dispose()
    evidence.disposed = {
      contextDisposed: runtime.ctx.disposed === true,
      sdkClientClosed: runtime.ctx.sdkClient.closed === true,
      activeQueries: runtime.ctx.sdkClient.activeQueries.size,
      activeSessions: dock.getDriver('claude').inspect().activeSessions,
      agentErrorsAfterDispose: host.agentErrors.length,
    }
    if (evidence.status === 'PASS' && !(evidence.disposed.contextDisposed
      && evidence.disposed.sdkClientClosed
      && evidence.disposed.activeQueries === 0
      && evidence.disposed.activeSessions === 0)) {
      evidence.status = 'FAIL'
      evidence.reason = 'dispose left residual resources'
    }
  } catch (error) {
    const message = redact(error?.message ?? error)
    evidence.status = classifyFailure(message)
    evidence.reason = message
    evidence.errorName = error?.name
  } finally {
    try { await handle?.dispose?.() } catch { /* ignore */ }
    try { await host?.dispose?.() } catch { /* ignore */ }
    evidence.totalElapsedMs = Date.now() - startedAt
    fs.writeFileSync(path.join(LOGS, 'real-smoke.json'), JSON.stringify(evidence, null, 2))
    console.log(JSON.stringify(evidence, null, 2))
    if (evidence.status !== 'PASS') process.exitCode = 1
  }
}
