/**
 * M3-B1 real-DSH-profile probe: exercises the production OpenCode Driver
 * through the real Dock factory inside a real DSH CLI process.
 */
import fs from 'node:fs'
import path from 'node:path'
import { createUserMessage } from '@deepseek-ai/dsh-llm'

export const name = 'm3b1-opencode-probe'
export const inject = ['agentRuntimeDock', 'agentRuntimeManagement', 'agents']

function redact(text, secret) {
  let out = String(text ?? '')
  if (typeof secret === 'string' && secret.length >= 4) out = out.split(secret).join('[REDACTED]')
  return out.replace(/\b(sk-[A-Za-z0-9_-]{8,}|Bearer\s+[A-Za-z0-9._~+/=-]{12,})\b/g, '[REDACTED]')
}

export async function apply(ctx) {
  const reportPath = process.env.M3B1_REPORT_PATH
  if (!reportPath) return
  const report = { ok: false, generatedAt: new Date().toISOString() }
  const secret = process.env.DEEPSEEK_API_KEY
  try {
    const dock = ctx.get('agentRuntimeDock')
    const manager = ctx.get('agentRuntimeManagement')
    report.drivers = dock.listDrivers()
    report.defaultDriver = dock.getDefaultDriver()
    manager.updateRuntimeConfig('opencode', { customPath: process.env.M3B1_OPENCODE_PATH, enabled: true })
    const detail = await manager.detectRuntime('opencode')
    report.detected = { version: detail.version, installed: detail.cli.installed, adapterVerified: detail.model.compatibility.adapterVerified, compatible: detail.model.compatibility.compatible }
    const sessionId = 'm3b1-real-profile-opencode'
    const workDir = process.env.M3B1_WORK_DIR
    fs.mkdirSync(workDir, { recursive: true })
    dock.selectDriver(sessionId, 'opencode')
    const statuses = []
    ctx.on('agent/status', (payload) => { if (payload.agent.id === sessionId) statuses.push(payload.status) })
    const handle = await ctx.agents.create({ sessionId, meta: { cwd: workDir }, agentOptions: { provider: 'deepseek-official', model: 'deepseek-flash' } })
    report.handle = { driverId: handle.driverId, nativeSessionId: handle.link.nativeSessionId, runtimeKind: handle.link.runtimeKind, extra: { serverPid: handle.link.extra.serverPid, port: handle.link.extra.port, tempDir: handle.link.extra.tempDir, modelBinding: handle.link.extra.modelBinding } }
    handle.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'M3B1_REAL_PROFILE Reply with exactly: M3B1_OPENCODE_OK' }], source: { kind: 'user' } }))
    await handle.agent.whenIdle()
    const events = handle.agent.session.snapshotEvents()
    report.statuses = statuses
    report.agentStatus = handle.agent.status
    report.eventTypes = [...new Set(events.map((e) => e.type))]
    report.assistantText = events.filter((e) => e.type === 'assistant/message').map((e) => (e.data.message.content ?? []).filter((c) => c.type === 'text').map((c) => c.text).join('')).join('')
    report.turnEnds = events.filter((e) => e.type === 'turn/end').map((e) => e.data.reason)
    report.linkRecords = events.filter((e) => e.type === 'plugin:agent-driver/session-link').map((e) => ({ ignorable: e.ignorable, driverId: e.data?.driverId, nativeSessionId: e.data?.nativeSessionId }))
    report.tempDirExistsBeforeDispose = fs.existsSync(handle.link.extra.tempDir)
    await handle.dispose()
    report.tempDirExistsAfterDispose = fs.existsSync(handle.link.extra.tempDir)
    report.ok = report.assistantText === 'M3B1_OPENCODE_OK' && report.handle.driverId === 'opencode' && report.agentStatus === 'idle' && report.statuses.join(',') === 'running,idle' && report.tempDirExistsAfterDispose === false
  } catch (error) {
    report.error = { code: error?.code, message: redact(error?.message ?? error, secret) }
  }
  fs.mkdirSync(path.dirname(reportPath), { recursive: true })
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n')
}