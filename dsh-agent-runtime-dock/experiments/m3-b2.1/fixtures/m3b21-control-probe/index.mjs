/** M3-B2.1 real DSH CLI Profile control probe (steer + cancel). */
import fs from 'node:fs'
import path from 'node:path'
import { createUserMessage } from '@deepseek-ai/dsh-llm'

export const name = 'm3b21-control-probe'
export const inject = ['agentRuntimeDock', 'agentRuntimeManagement', 'agents']

function redact(text, secret) {
  let out = String(text ?? '')
  if (typeof secret === 'string' && secret.length >= 4) out = out.split(secret).join('[REDACTED]')
  return out.replace(/\b(sk-[A-Za-z0-9_-]{8,}|Bearer\s+[A-Za-z0-9._~+/=-]{12,})\b/g, '[REDACTED]')
}

export async function apply(ctx) {
  const reportPath = process.env.M3B21_REPORT_PATH
  if (!reportPath) return
  const secret = process.env.DEEPSEEK_API_KEY
  const report = { ok: false, generatedAt: new Date().toISOString() }
  try {
    const dock = ctx.get('agentRuntimeDock')
    const manager = ctx.get('agentRuntimeManagement')
    manager.updateRuntimeConfig('opencode', { customPath: process.env.M3B21_OPENCODE_PATH, enabled: true })
    await manager.detectRuntime('opencode')
    const sessionId = 'm3b21-profile-control'
    const workDir = path.join(process.env.M3B21_WORK_DIR ?? process.cwd(), sessionId)
    fs.mkdirSync(workDir, { recursive: true })
    dock.selectDriver(sessionId, 'opencode')
    const handle = await ctx.agents.create({ sessionId, meta: { cwd: workDir }, agentOptions: { provider: 'deepseek-official', model: 'deepseek-flash' } })
    report.handle = { driverId: handle.driverId, nativeSessionId: handle.link.nativeSessionId, tempDir: handle.link.extra.tempDir, serverPid: handle.link.extra.serverPid }
    const calls = []
    const origFollowup = handle.agent.followup.bind(handle.agent)
    const origSteer = handle.agent.steer.bind(handle.agent)
    handle.agent.followup = (m) => { calls.push('followup@' + Date.now()); return origFollowup(m) }
    handle.agent.steer = (m) => { calls.push('steer@' + Date.now()); return origSteer(m) }
    const statuses = []
    ctx.on('agent/status', (p) => { if (p.agent.id === sessionId) statuses.push(p.status + '@' + Date.now()) })

    handle.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'M3B21_SLOW start profile steer' }], source: { kind: 'user' } }))
    const start = Date.now()
    while (Date.now() - start < 10000 && handle.agent.status !== 'running') await new Promise((r) => setTimeout(r, 50))
    await new Promise((r) => setTimeout(r, 500))
    report.steerDebug = { statusBeforeSteer: handle.agent.status, activeTurnId: handle.runtime.activeTurnId, at: Date.now() }
    handle.agent.steer(createUserMessage({ content: [{ type: 'text', text: 'M3B21_STEER_1 profile' }], source: { kind: 'user' } }))
    await handle.agent.whenIdle()
    const ev1 = handle.agent.session.snapshotEvents()
    report.steer = {
      statuses,
      agentStatus: handle.agent.status,
      stepStartCount: ev1.filter((e) => e.type === 'step/start').length,
      turnEndReasons: ev1.filter((e) => e.type === 'turn/end').map((e) => e.data.reason),
      steeredTexts: ev1.filter((e) => e.type === 'plugin:agent-driver/control' && e.data?.canonical === 'input.steered').map((e) => e.data.payload.text),
    }

    const beforeCancel = ev1.length
    const statusesBefore = statuses.length
    handle.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'M3B21_SLOW cancel profile' }], source: { kind: 'user' } }))
    const start2 = Date.now()
    while (Date.now() - start2 < 10000 && handle.agent.status !== 'running') await new Promise((r) => setTimeout(r, 50))
    await new Promise((r) => setTimeout(r, 150))
    report.calls = calls
    report.cancelDebug = { at: Date.now(), statusBeforeCancel: handle.agent.status, activeTurnId: handle.runtime.activeTurnId, turnClosed: handle.runtime.turnClosed, cancelPromise: Boolean(handle.runtime.cancelPromise), interruptPromise: Boolean(handle.runtime.interruptPromise), sseStatus: handle.runtime.ctx.stream.status }
    handle.agent.cancel({ kind: 'user' })
    await new Promise((r) => setTimeout(r, 50))
    report.cancelDebugImmediate = { cancelPromise: Boolean(handle.runtime.cancelPromise), interruptPromise: Boolean(handle.runtime.interruptPromise), activeTurnId: handle.runtime.activeTurnId }
    await handle.agent.whenIdle()
    const ev2 = handle.agent.session.snapshotEvents()
    report.cancelSseTail = handle.runtime.ctx.stream.events.slice(-12).map((e) => ({ type: e.type, sid: e.data?.sessionID }))
    report.cancelCanonicalTail = handle.runtime.ctx.adapter.canonicalEvents.slice(-12).map((e) => ({ type: e.type, payload: e.payload }))
    report.cancel = {
      statusesDuringCancel: statuses.slice(statusesBefore),
      agentStatus: handle.agent.status,
      turnEndReasons: ev2.slice(beforeCancel).filter((e) => e.type === 'turn/end').map((e) => e.data.reason),
      interruptedCanonical: ev2.slice(beforeCancel).filter((e) => e.type === 'plugin:agent-driver/control' && e.data?.canonical === 'execution.interrupted').length,
    }
    let nativeActive = null
    try { nativeActive = (await handle.runtime.ctx.client.activeSessions()).json?.data ?? null } catch {}
    report.nativeActiveAfterCancel = nativeActive
    report.tempDirExistsBeforeDispose = fs.existsSync(handle.link.extra.tempDir)
    await handle.dispose()
    report.tempDirExistsAfterDispose = fs.existsSync(handle.link.extra.tempDir)
    report.activeSessionsAfterDispose = dock.getDriver('opencode').inspect().activeSessions
    report.ok = true
  } catch (error) {
    report.error = { code: error?.code, message: redact(error?.message ?? error, secret) }
  }
  fs.mkdirSync(path.dirname(reportPath), { recursive: true })
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n')
}