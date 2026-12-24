/** M3-B2.2.1 real DSH CLI Profile Approval Bridge probe: allow + timeout. */
import fs from 'node:fs'
import path from 'node:path'
import { createUserMessage } from '@deepseek-ai/dsh-llm'

export const name = 'm3b22-approval-probe'
export const inject = ['agentRuntimeDock', 'agentRuntimeManagement', 'agents', 'approval']

const msg = (text) => createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
function redact(text, secret) {
  let out = String(text ?? '')
  if (typeof secret === 'string' && secret.length >= 4) out = out.split(secret).join('[REDACTED]')
  return out.replace(/\b(sk-[A-Za-z0-9_-]{8,}|Bearer\s+[A-Za-z0-9._~+/=-]{12,})\b/g, '[REDACTED]')
}

export async function apply(ctx) {
  const reportPath = process.env.M3B22_REPORT_PATH
  if (!reportPath) return
  const secret = process.env.DEEPSEEK_API_KEY
  const report = { ok: false, generatedAt: new Date().toISOString() }
  let mode = 'allow'
  try {
    const dock = ctx.get('agentRuntimeDock')
    const manager = ctx.get('agentRuntimeManagement')
    manager.updateRuntimeConfig('opencode', { customPath: process.env.M3B22_OPENCODE_PATH, enabled: true })
    await manager.detectRuntime('opencode')
    ctx.on('approval/request', async (req) => {
      report.answererCalls = [...(report.answererCalls ?? []), { toolName: req.toolName, callId: req.callId, mode, hasSignal: Boolean(req.signal) }]
      if (mode === 'allow') return 'allowed-once'
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 10000)
        timer.unref?.()
        req.signal?.addEventListener('abort', () => { clearTimeout(timer); resolve('allowed-once') }, { once: true })
      })
      return 'allowed-once'
    })
    const workDir = path.join(process.env.M3B22_WORK_DIR ?? process.cwd())
    fs.mkdirSync(workDir, { recursive: true })
    const runScenario = async (sessionId, prompt, expected) => {
      dock.selectDriver(sessionId, 'opencode')
      const handle = await ctx.agents.create({ sessionId, meta: { cwd: workDir }, agentOptions: { provider: 'deepseek-official', model: 'deepseek-flash' } })
      try {
        await handle.runtime.ctx.client.request('PATCH', '/api/session/' + encodeURIComponent(handle.link.nativeSessionId), {
          permissions: [{ action: '*', resource: '*', effect: 'allow' }, { action: 'shell', resource: '*', effect: 'ask' }],
        })
        const t0 = Date.now()
        handle.agent.followup(msg(prompt))
        await handle.agent.whenIdle()
        const elapsedMs = Date.now() - t0
        const events = handle.agent.session.snapshotEvents()
        const asked = events.filter((e) => e.type === 'approval/asked')
        const decided = events.filter((e) => e.type === 'approval/decided')
        const approvalsTool = events.filter((e) => e.type === 'plugin:agent-driver/opencode-tool' && (e.data?.canonical === 'tool.completed' || e.data?.canonical === 'tool.failed'))
        const interrupted = events.filter((e) => e.type === 'plugin:agent-driver/control' && e.data?.canonical === 'execution.interrupted').length
        return {
          sessionId, elapsedMs, status: handle.agent.status,
          askedCount: asked.length, decidedCount: decided.length,
          asked: asked.map((e) => ({ id: e.data.id, toolName: e.data.toolName, callId: e.data.callId })),
          decided: decided.map((e) => ({ id: e.data.id, outcome: e.data.outcome })),
          turnEndReasons: events.filter((e) => e.type === 'turn/end').map((e) => e.data.reason),
          toolOutcomes: approvalsTool.map((e) => e.data?.canonical),
          interrupted,
          bridge: handle.runtime.ctx.approvalBridge?.snapshot(),
        }
      } finally {
        await handle.dispose().catch(() => {})
      }
    }
    mode = 'allow'
    report.allow = await runScenario('m3b22-allow', 'M3B22_APPROVAL_ALLOW run echo approval allow', 'allowed')
    mode = 'timeout'
    report.timeout = await runScenario('m3b22-timeout', 'M3B22_APPROVAL_TIMEOUT run echo approval timeout', 'timeout')
    report.activeSessionsAfterDispose = dock.getDriver('opencode').inspect().activeSessions
    report.ok = true
  } catch (error) {
    report.error = { code: error?.code, message: redact(error?.stack ?? error?.message ?? error, secret) }
  }
  fs.mkdirSync(path.dirname(reportPath), { recursive: true })
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n')
}