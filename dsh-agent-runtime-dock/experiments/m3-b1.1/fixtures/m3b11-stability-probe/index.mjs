/**
 * M3-B1.1 stability probe running inside a real DSH CLI Profile.
 * Modes: real20 (P1 real DeepSeek 20 turns), concurrency (P2).
 * Never writes credentials to report; all outputs are redacted.
 */
import fs from 'node:fs'
import path from 'node:path'
import { createUserMessage } from '@deepseek-ai/dsh-llm'

export const name = 'm3b11-stability-probe'
export const inject = ['agentRuntimeDock', 'agentRuntimeManagement', 'agents', 'llm']

function redact(text, secrets = []) {
  let out = String(text ?? '')
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length >= 4) out = out.split(secret).join('[REDACTED]')
  }
  return out.replace(/\b(sk-[A-Za-z0-9_-]{8,}|Bearer\s+[A-Za-z0-9._~+/=-]{12,})\b/g, '[REDACTED]')
}

function safe(value, secrets) {
  return JSON.parse(redact(JSON.stringify(value ?? null), secrets))
}

function assistantText(event) {
  return (event?.data?.message?.content ?? []).filter((c) => c.type === 'text').map((c) => c.text ?? '').join('')
}

export async function apply(ctx) {
  const reportPath = process.env.M3B11_REPORT_PATH
  if (!reportPath) return
  const mode = process.env.M3B11_MODE ?? 'real20'
  const secret = process.env.DEEPSEEK_API_KEY
  const secrets = [secret].filter(Boolean)
  const report = { mode, ok: false, generatedAt: new Date().toISOString(), nativeLlmCalls: 0 }
  const statuses = []
  const streamFrames = []
  ctx.on('agent/status', (payload) => statuses.push({ id: payload.agent.id, status: payload.status, at: Date.now() }))
  ctx.on('agent/assistant-stream', (payload) => streamFrames.push({ id: payload.agent.id, type: payload.frame.type, at: payload.frame.time ?? Date.now() }))

  const makeHandle = async (sessionId) => {
    const workDir = path.join(process.env.M3B11_WORK_DIR ?? process.cwd(), sessionId)
    fs.mkdirSync(workDir, { recursive: true })
    ctx.get('agentRuntimeDock').selectDriver(sessionId, 'opencode')
    return ctx.agents.create({
      sessionId, meta: { cwd: workDir },
      agentOptions: { provider: 'deepseek-official', model: 'deepseek-flash' },
    })
  }

  const runTurn = async (handle, text, index) => {
    const events = handle.agent.session.snapshotEvents()
    const before = {
      turnStart: events.filter((e) => e.type === 'turn/start').length,
      turnEnd: events.filter((e) => e.type === 'turn/end').length,
      userMessage: events.filter((e) => e.type === 'user/message').length,
      assistantMessage: events.filter((e) => e.type === 'assistant/message').length,
    }
    const statusFrom = statuses.filter((s) => s.id === handle.agent.id).length
    const frameFrom = streamFrames.filter((s) => s.id === handle.agent.id).length
    const startMs = Date.now()
    handle.agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
    await handle.agent.whenIdle()
    const endMs = Date.now()
    const all = handle.agent.session.snapshotEvents()
    const added = all.slice(before.turnStart + before.turnEnd + before.userMessage + before.assistantMessage)
    const newEvents = all.slice(events.length)
    const myStatuses = statuses.filter((s) => s.id === handle.agent.id).slice(statusFrom).map((s) => s.status)
    const myFrames = streamFrames.filter((s) => s.id === handle.agent.id).slice(frameFrom)
    const firstChunk = myFrames.find((f) => f.type === 'chunk')
    const assistant = newEvents.filter((e) => e.type === 'assistant/message')
    const turnEnds = newEvents.filter((e) => e.type === 'turn/end')
    return {
      index, prompt: text.slice(0, 240), promptLength: text.length,
      requestDurationMs: endMs - startMs,
      firstTextDeltaMs: firstChunk ? (firstChunk.at - startMs) : null,
      fullResponseMs: endMs - startMs,
      statuses: myStatuses,
      agentStatusAfter: handle.agent.status,
      turnStartCount: newEvents.filter((e) => e.type === 'turn/start').length,
      userMessageCount: newEvents.filter((e) => e.type === 'user/message').length,
      assistantMessageCount: assistant.length,
      stepStartCount: newEvents.filter((e) => e.type === 'step/start').length,
      stepEndCount: newEvents.filter((e) => e.type === 'step/end').length,
      turnEndCount: turnEnds.length,
      turnEndReason: turnEnds[0]?.data?.reason ?? null,
      assistantText: assistant.map(assistantText).join(''),
      assistantTextLength: assistant.map(assistantText).join('').length,
      streamFrameTypes: [...new Set(myFrames.map((f) => f.type))],
      pluginRecordTypes: [...new Set(newEvents.filter((e) => e.type.startsWith('plugin:')).map((e) => e.type))],
    }
  }

  try {
    const dock = ctx.get('agentRuntimeDock')
    const manager = ctx.get('agentRuntimeManagement')
    report.drivers = dock.listDrivers().map((d) => d.id)
    report.defaultDriver = dock.getDefaultDriver()
    manager.updateRuntimeConfig('opencode', { customPath: process.env.M3B11_OPENCODE_PATH, enabled: true })
    const detail = await manager.detectRuntime('opencode')
    report.detected = { version: detail.version, installed: detail.cli.installed, adapterVerified: detail.model.compatibility.adapterVerified }

    if (mode === 'real20') {
      const handle = await makeHandle('m3b11-real-20')
      report.handle = { driverId: handle.driverId, nativeSessionId: handle.link.nativeSessionId, tempDir: handle.link.extra.tempDir, serverPid: handle.link.extra.serverPid }
      const markers = Array.from({ length: 20 }, (_, i) => 'M3B11_T' + String(i + 1).padStart(2, '0'))
      const prompts = [
        markers[0] + ' Reply with exactly: ' + markers[0] + '_OK',
        markers[1] + ' Reply with exactly: ' + markers[1] + '_OK',
        'Follow-up: repeat the previous marker and add _AGAIN.',
        'Context check: what was the marker from two turns ago? Answer briefly.',
        markers[4] + ' Write one complete sentence about why session isolation matters in an agent runtime.',
        'Refer to ' + markers[4] + ' and summarize your previous sentence in one line.',
        markers[6] + ' Reply with a short numbered list of three stability risks for long-running agent sessions.',
        markers[7] + ' Which item was second in your previous list? Reply briefly.',
        markers[8] + ' Explain in 2 sentences how SSE event ordering affects incremental text rendering.',
        markers[9] + ' Reply with exactly: ' + markers[9] + '_OK',
        markers[10] + ' ' + 'Please produce a moderately long answer (about 200-300 Chinese characters) in 3 paragraphs about graceful shutdown of an external agent process, mentioning cleanup of subprocesses, event streams, and temporary files.',
        markers[11] + ' Count the paragraphs in your previous answer and name the three cleanup targets you mentioned.',
        markers[12] + ' Reply with a JSON object only: {"ok":true,"marker":"' + markers[12] + '"}',
        markers[13] + ' Continue the previous JSON discussion in one short sentence.',
        markers[14] + ' Reply with exactly: ' + markers[14] + '_OK',
        markers[15] + ' Compare completed, interrupted, failed and disposed turn outcomes in 2 short sentences.',
        markers[16] + ' Which four outcome names did you just list? Reply briefly.',
        markers[17] + ' Reply with exactly: ' + markers[17] + '_OK',
        markers[18] + ' Write one sentence that includes the marker ' + markers[18] + ' and the word STABLE.',
        markers[19] + ' Final check: reply with exactly: ' + markers[19] + '_FINAL_OK',
      ]
      report.turns = []
      for (let i = 0; i < prompts.length; i += 1) {
        try {
          const turn = await runTurn(handle, prompts[i], i + 1)
          turn.expectedMarker = (prompts[i].match(/M3B11_T\d{2}/) ?? [null])[0]
          report.turns.push(turn)
        } catch (error) {
          report.turns.push({ index: i + 1, error: safe({ code: error?.code, message: redact(error?.message ?? error, secrets) }, secrets) })
          if (/429|rate.?limit|quota/i.test(String(error?.message ?? error))) { report.rateLimited = true; break }
        }
      }
      report.agentStatusAfterAll = handle.agent.status
      const finalEvents = handle.agent.session.snapshotEvents()
      report.externalSessionLoopMarkers = {
        requestHeader: finalEvents.filter((e) => e.type === 'request/header').length,
        requestContext: finalEvents.filter((e) => e.type === 'request/context').length,
        systemMessage: finalEvents.filter((e) => e.type === 'system/message').length,
        assistantMessageProviders: [...new Set(finalEvents.filter((e) => e.type === 'assistant/message').map((e) => e.data?.message?.source?.provider))],
      }
      report.driverInspectBeforeDispose = dock.getDriver('opencode').inspect().activeSessions
      report.tempDirExistsBeforeDispose = fs.existsSync(handle.link.extra.tempDir)
      await handle.dispose()
      report.tempDirExistsAfterDispose = fs.existsSync(handle.link.extra.tempDir)
      report.driverInspectAfterDispose = dock.getDriver('opencode').inspect().activeSessions
    } else if (mode === 'concurrency') {
      report.phases = {}
      const [a, b] = await Promise.all([makeHandle('m3b11-conc-a'), makeHandle('m3b11-conc-b')])
      report.phases.handles = { a: { driverId: a.driverId, nativeSessionId: a.link.nativeSessionId, port: a.link.extra.port, tempDir: a.link.extra.tempDir }, b: { driverId: b.driverId, nativeSessionId: b.link.nativeSessionId, port: b.link.extra.port, tempDir: b.link.extra.tempDir } }
      const [ta, tb] = await Promise.all([
        runTurn(a, 'M3B11_CONC_A Reply with exactly: ALPHA_OK', 1),
        runTurn(b, 'M3B11_CONC_B Reply with exactly: BETA_OK', 1),
      ])
      report.phases.parallel = { a: ta, b: tb }
      await a.dispose()
      report.phases.afterDisposeA = {
        tempAExists: fs.existsSync(a.link.extra.tempDir),
        activeSessions: dock.getDriver('opencode').inspect().activeSessions,
        bStatus: b.agent.status,
        bTurn: await runTurn(b, 'M3B11_CONC_B2 Reply with exactly: BETA2_OK', 2),
      }
      await b.dispose()
      report.phases.afterDisposeB = { tempBExists: fs.existsSync(b.link.extra.tempDir), activeSessions: dock.getDriver('opencode').inspect().activeSessions }
      const cycles = []
      for (let i = 0; i < 5; i += 1) {
        const sid = 'm3b11-cycle-' + i
        const h = await makeHandle(sid)
        const turn = await runTurn(h, 'M3B11_CYCLE_' + i + ' Reply with exactly: CYCLE_OK', i + 1)
        const tempDir = h.link.extra.tempDir
        await h.dispose()
        cycles.push({ index: i + 1, nativeSessionId: h.link.nativeSessionId, turnEndReason: turn.turnEndReason, agentStatus: turn.agentStatusAfter, tempDirExistsAfterDispose: fs.existsSync(tempDir), activeSessions: dock.getDriver('opencode').inspect().activeSessions })
      }
      report.phases.cycles = cycles
    }
    report.ok = true
  } catch (error) {
    report.error = safe({ code: error?.code, message: redact(error?.message ?? error, secrets), stack: redact(error?.stack ?? '', secrets).slice(0, 2000) }, secrets)
  }
  fs.mkdirSync(path.dirname(reportPath), { recursive: true })
  fs.writeFileSync(reportPath, JSON.stringify(safe(report, secrets), null, 2) + '\n')
}