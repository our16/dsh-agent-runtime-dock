/** M3-B2.3 real DSH CLI Profile probe: Host Tool discovery + execution + dynamic reconnect. */
import fs from 'node:fs'
import path from 'node:path'
import { createUserMessage } from '@deepseek-ai/dsh-llm'

export const name = 'm3b233-host-tool-probe'
export const inject = ['agentRuntimeDock', 'agentRuntimeManagement', 'agents', 'tools']

const msg = (text) => createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
function redact(text, secret) {
  let out = String(text ?? '')
  if (typeof secret === 'string' && secret.length >= 4) out = out.split(secret).join('[REDACTED]')
  return out.replace(/\b(sk-[A-Za-z0-9_-]{8,}|Bearer\s+[A-Za-z0-9._~+/=-]{12,})\b/g, '[REDACTED]')
}

export async function apply(ctx) {
  const reportPath = process.env.M3B233_REPORT_PATH
  if (!reportPath) return
  const secret = process.env.DEEPSEEK_API_KEY
  const report = { ok: false, generatedAt: new Date().toISOString() }
  let handle
  let unregEcho
  let unregDynamic
  try {
    const dock = ctx.get('agentRuntimeDock')
    const manager = ctx.get('agentRuntimeManagement')
    manager.updateRuntimeConfig('opencode', { customPath: process.env.M3B233_OPENCODE_PATH, enabled: true })
    await manager.detectRuntime('opencode')
    const echoCalls = []
    const dynamicCalls = []
    // Plain DSH ToolDefinition shape: this probe package has no direct dependency
    // on @deepseek-ai/dsh-tools, so it cannot rely on the test-only resolver hook.
    const makeTool = (name, calls, label) => ({
      name,
      description: 'M3B233 real CLI profile host tool ' + name,
      parameters: { type: 'object', properties: { text: { type: 'string' } }, additionalProperties: false },
      output: { schema: { type: 'object', additionalProperties: true }, render: (args, value) => [{ type: 'text', text: label + ':' + value.echo }] },
      execute: async (args, exec) => {
        calls.push({ name, args, callId: exec.callId, hasSignal: exec.signal instanceof AbortSignal, agentSame: handle !== undefined && exec.agent === handle.agent })
        return { echo: args?.text ?? '' }
      },
    })
    unregEcho = ctx.tools.register(makeTool('cli_echo', echoCalls, 'CLI_ECHO'))
    const workDir = path.join(process.env.M3B233_WORK_DIR ?? process.cwd())
    fs.mkdirSync(workDir, { recursive: true })
    dock.selectDriver('m3b233-profile', 'opencode')
    handle = await ctx.agents.create({ sessionId: 'm3b233-profile', meta: { cwd: workDir }, agentOptions: { provider: 'deepseek-official', model: 'deepseek-flash' } })
    const bridge = handle.runtime.ctx.hostToolBridge
    const collect = () => {
      const events = handle.agent.session.snapshotEvents()
      const toolRecords = events.filter((e) => e.type === 'plugin:agent-driver/opencode-tool')
      const sse = handle.runtime.ctx.stream.events
      return {
        status: handle.agent.status,
        turnEndReasons: events.filter((e) => e.type === 'turn/end').map((e) => e.data.reason),
        sseSuccess: sse.filter((e) => e.type === 'session.tool.success').map((e) => e.data.content),
        sseFailed: sse.filter((e) => e.type === 'session.tool.failed').map((e) => e.data.error),
        startedNames: toolRecords.filter((e) => e.data?.canonical === 'tool.started').map((e) => e.data?.payload?.toolName),
        completedNames: toolRecords.filter((e) => e.data?.canonical === 'tool.completed').map((e) => e.data?.payload?.toolName),
        nativeToolCallEvents: events.filter((e) => e.type === 'tool/call').length,
        nativeToolResultEvents: events.filter((e) => e.type === 'tool/result').length,
        hostCompletedRecords: events.filter((e) => e.type === 'plugin:agent-driver/opencode-raw' && JSON.stringify(e.data ?? '').includes('host-tool.call.completed')).length,
      }
    }
    handle.agent.followup(msg('M3B233_HOST call dsh_cli_echo with text profile'))
    await handle.agent.whenIdle()
    report.first = { ...collect(), echoCalls: [...echoCalls] }
    report.first.generation = bridge.snapshot().generation
    report.first.snapshotTools = bridge.snapshot().snapshot.tools.map((t) => t.name)
    report.first.interactions = bridge.snapshot().interactions.recent.map((r) => ({ ...r }))

    unregDynamic = ctx.tools.register(makeTool('cli_dynamic', dynamicCalls, 'CLI_DYNAMIC'))
    report.refreshReady = await bridge.waitForReady()
    report.afterDynamic = { generation: bridge.snapshot().generation, tools: bridge.snapshot().snapshot.tools.map((t) => t.name) }
    handle.agent.followup(msg('M3B233_DYNAMIC call dsh_cli_dynamic with text dynamic'))
    await handle.agent.whenIdle()
    report.second = { ...collect(), dynamicCalls: [...dynamicCalls] }
    report.second.generation = bridge.snapshot().generation
    report.bridge = bridge.snapshot()
    await handle.dispose()
    report.bridgeAfterDispose = bridge.snapshot()
    report.activeSessionsAfterDispose = dock.getDriver('opencode').inspect().activeSessions
    handle = undefined
    report.ok = true
  } catch (error) {
    report.error = { code: error?.code, message: redact(error?.stack ?? error?.message ?? error, secret) }
  } finally {
    try { await handle?.dispose?.() } catch { /* ignore */ }
    try { unregEcho?.() } catch { /* ignore */ }
    try { unregDynamic?.() } catch { /* ignore */ }
  }
  fs.mkdirSync(path.dirname(reportPath), { recursive: true })
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n')
}
