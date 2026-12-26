// O9 spike: are OpenCode 2.6.7 native call IDs stable and unambiguously mappable
// across tool input/called/success/failed, permission.asked, and DSH tool calls?
// Also observes what an MCP host-tool server actually receives (for Host Tool limits).
import fs from 'node:fs'
import path from 'node:path'
import { createOpenAiMock, createHost, makeConfig, promptAndWait, createRecorder, tempRoot, removeTemp } from './spike-support.mjs'

const { results, record } = createRecorder()
const PROVIDER = 'dsh-opencode-go'
const MODEL = 'deepseek-v4.1-flash'
const VARIANTS = [{ id: 'high', settings: { reasoningEffort: 'high' } }]
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const byType = (events, type, sessionID) => events.filter((e) => e?.type === type && (sessionID === undefined || e?.data?.sessionID === sessionID))
const summarizeEvents = (events, sessionID) => {
  const pick = (type) => byType(events, type, sessionID).map((e) => e.data)
  return {
    inputStarted: pick('session.tool.input.started'),
    inputEnded: pick('session.tool.input.ended'),
    called: pick('session.tool.called'),
    success: pick('session.tool.success'),
    failed: pick('session.tool.failed'),
    permissionAsked: pick('permission.asked'),
    permissionReplied: pick('permission.replied'),
    eventTypes: events.filter((e) => e?.data?.sessionID === sessionID).map((e) => e.type),
  }
}

async function runNative(mock, root) {
  const config = makeConfig({ providerId: PROVIDER, models: { [MODEL]: { variants: VARIANTS } }, baseURL: mock.url })
  // Permissions: allow by default, ask for shell/bash so permission.asked is exercised.
  config.permissions = [
    { action: '*', resource: '*', effect: 'allow' },
    { action: 'shell', resource: '*', effect: 'ask' },
    { action: 'bash', resource: '*', effect: 'ask' },
  ]
  const host = await createHost(root, 'native', config)
  const state = { replies: [], toolNames: [], permits: [], calls: 0 }
  try {
    const session = await host.sdk.sessions.create({ location: { directory: host.configDir }, model: { providerID: PROVIDER, id: MODEL, variant: 'high' }, title: 'o9-native' })
    const sessionID = session.id
    const turn = await promptAndWait(host.sdk, sessionID, 'O9_NATIVE_PROBE', {
      timeoutMs: 30000,
      onEvent: async (event) => {
        if (event?.type !== 'permission.asked' || event?.data?.sessionID !== sessionID) return
        const index = state.permits.length
        state.permits.push({ permissionID: event.data.id, action: event.data.action, source: event.data.source, resources: event.data.resources })
        const decision = index === 0 ? 'once' : 'reject'
        state.replies.push({ permissionID: event.data.id, decision })
        await host.sdk.permission.reply({ sessionID, requestID: event.data.id, decision })
      },
    })
    const events = summarizeEvents(turn.events, sessionID)
    const messageResult = await host.sdk.message.list({ sessionID }).catch((error) => ({ error: String(error?.message ?? error) }))
    const rawMessages = messageResult?.data ?? messageResult
    const messagesJSON = JSON.stringify(rawMessages ?? null)
    const info = await host.sdk.sessions.get({ sessionID }).catch(() => undefined)
    return { sessionID, terminal: turn.terminal, events, state, messages: rawMessages, messagesMention: { call1: messagesJSON.includes('call_o9_native_1'), call2: messagesJSON.includes('call_o9_native_2') }, sessionInfo: info }
  } finally { await host.sdk.close().catch(() => {}) }
}
async function runMcp(mock, root, mcpLogPath) {
  const config = makeConfig({ providerId: PROVIDER, models: { [MODEL]: { variants: VARIANTS } }, baseURL: mock.url })
  config.mcp = { servers: { o9probe: { type: 'local', command: [process.execPath, path.join(import.meta.dirname, 'o9-mcp-server.mjs')], environment: { O9_MCP_LOG: mcpLogPath }, codemode: false, timeout: { startup: 10000, catalog: 10000, execution: 15000 } } } }
  const host = await createHost(root, 'mcp', config)
  try {
    await sleep(1500)
    const session = await host.sdk.sessions.create({ location: { directory: host.configDir }, model: { providerID: PROVIDER, id: MODEL, variant: 'high' }, title: 'o9-mcp' })
    const sessionID = session.id
    await host.sdk.sessions.update({ sessionID, permissions: [{ action: '*', resource: '*', effect: 'ask' }] })
    const state = { permits: [], replies: [], toolName: undefined, toolNames: [] }
    const turn = await promptAndWait(host.sdk, sessionID, 'O9_MCP_PROBE', {
      timeoutMs: 30000,
      onEvent: async (event) => {
        if (event?.type !== 'permission.asked' || event?.data?.sessionID !== sessionID) return
        state.permits.push({ permissionID: event.data.id, action: event.data.action, source: event.data.source, resources: event.data.resources, metadata: event.data.metadata })
        state.replies.push({ permissionID: event.data.id, decision: 'once' })
        await host.sdk.permission.reply({ sessionID, requestID: event.data.id, decision: 'once' })
      },
    })
    const events = summarizeEvents(turn.events, sessionID)
    const messageResult = await host.sdk.message.list({ sessionID }).catch((error) => ({ error: String(error?.message ?? error) }))
    const rawMessages = messageResult?.data ?? messageResult
    const messagesJSON = JSON.stringify(rawMessages ?? null)
    const mcpLog = fs.existsSync(mcpLogPath) ? fs.readFileSync(mcpLogPath, 'utf8') : ''
    const mcpEntries = mcpLog.split(/\r?\n/).filter((line) => line.trim().length > 0).map((line) => { try { return JSON.parse(line) } catch { return { raw: line } } })
    return { sessionID, terminal: turn.terminal, events, state, messages: rawMessages, messagesMention: { callId: messagesJSON.includes('call_o9_mcp_1') }, mcpEntries, mcpLogRaw: mcpLog }
  } finally { await host.sdk.close().catch(() => {}) }
}

async function main() {
  const root = tempRoot('dsh-o9-spike-')
  const mcpLogPath = path.join(root, 'mcp-log.jsonl')
  const report = { generatedAt: new Date().toISOString(), sdkVersion: '2.6.7' }
  const mock = await createOpenAiMock({
    script: (body) => {
      const toolMessages = (body?.messages ?? []).filter((m) => m?.role === 'tool')
      const names = (body?.tools ?? []).map((t) => t?.function?.name).filter(Boolean)
      report.observedToolNames = [...new Set([...(report.observedToolNames ?? []), ...names])]
      const pickTool = (re) => (body?.tools ?? []).find((t) => re.test(String(t?.function?.name ?? '')))?.function?.name
      if (JSON.stringify(body?.messages ?? []).includes('O9_NATIVE_PROBE')) {
        const shellName = pickTool(/shell|bash/)
        if (toolMessages.length === 0) return { toolCalls: [{ id: 'call_o9_native_1', name: shellName, arguments: { command: 'echo O9_NATIVE_OK' } }] }
        if (toolMessages.length === 1) return { toolCalls: [{ id: 'call_o9_native_2', name: shellName, arguments: { command: 'echo O9_NATIVE_SECOND' } }] }
        return { text: 'O9_NATIVE_DONE' }
      }
      const mcpName = pickTool(/echo_probe/)
      if (mcpName !== undefined && toolMessages.length === 0) return { toolCalls: [{ id: 'call_o9_mcp_1', name: mcpName, arguments: { text: 'O9_MCP_HELLO' } }] }
      return { text: 'O9_MCP_DONE' }
    },
  })
  try {
    report.native = await runNative(mock, root)
    report.mcp = await runMcp(mock, root, mcpLogPath)

    // ---- Native tool checks ----
    const n = report.native
    const nInput = n.events.inputStarted
    const nCalled = n.events.called
    const nSuccess = n.events.success
    const nFailed = n.events.failed
    const nPerm = n.events.permissionAsked
    record('native.input.started.carries-provider-call-id', nInput.length === 2 && nInput[0].id === 'call_o9_native_1' && nInput[1].id === 'call_o9_native_2', nInput.map((d) => ({ id: d.id, name: d.name, assistantMessageID: d.assistantMessageID })))
    record('native.called.id-matches-provider-call-id', nCalled.length === 2 && nCalled[0].id === 'call_o9_native_1' && nCalled[1].id === 'call_o9_native_2', nCalled.map((d) => ({ id: d.id, assistantMessageID: d.assistantMessageID, executed: d.executed })))
    record('native.success.id-matches-provider-call-id', nSuccess.length === 1 && nSuccess[0].id === 'call_o9_native_1', nSuccess.map((d) => ({ id: d.id, assistantMessageID: d.assistantMessageID, executed: d.executed })))
    record('native.failed.id-matches-provider-call-id', nFailed.length === 1 && nFailed[0].id === 'call_o9_native_2', nFailed.map((d) => ({ id: d.id, assistantMessageID: d.assistantMessageID, error: d.error })))
    record('native.permission.source.id-matches-provider-call-id', nPerm.length === 2 && nPerm[0].source?.id === 'call_o9_native_1' && nPerm[1].source?.id === 'call_o9_native_2', nPerm.map((d) => ({ permissionID: d.id, action: d.action, source: d.source })))
    const nMsgIds = new Set([...nInput, ...nCalled, ...nSuccess, ...nFailed].map((d) => d.assistantMessageID).filter(Boolean))
    record('native.message-id-stable-per-assistant-message', nMsgIds.size >= 1 && nInput.every((d) => d.assistantMessageID === nPerm.find((p) => p.source?.id === d.id)?.source?.messageID), { assistantMessageIDs: [...nMsgIds], inputMessageIDs: nInput.map((d) => d.assistantMessageID), permissionMessageIDs: nPerm.map((p) => p.source?.messageID) })
    record('native.transcript-mentions-call-ids', n.messagesMention.call1 && n.messagesMention.call2, n.messagesMention)

    // ---- MCP host-tool checks ----
    const m = report.mcp
    const mInput = m.events.inputStarted
    const mCalled = m.events.called
    const mSuccess = m.events.success
    const mPerm = m.events.permissionAsked
    const mcpCalls = m.mcpEntries.filter((e) => e.kind === 'tools/call')
    const mcpPayloadWithoutSession = mcpCalls.map((e) => ({ params: e.request?.params, requestId: e.request?.id, extra: e.extra }))
    record('mcp.permission.asked.source.id-is-native-call-id', mPerm.length === 1 && mPerm[0].source?.id === 'call_o9_mcp_1', mPerm.map((d) => ({ permissionID: d.id, action: d.action, source: d.source, metadata: d.metadata })))
    record('mcp.native-tool-events-carry-call-id', mInput.length === 1 && mInput[0].id === 'call_o9_mcp_1' && mCalled.length === 1 && mCalled[0].id === 'call_o9_mcp_1' && mSuccess.length === 1 && mSuccess[0].id === 'call_o9_mcp_1', { input: mInput.map((d) => ({ id: d.id, name: d.name })), called: mCalled.map((d) => d.id), success: mSuccess.map((d) => d.id) })
    record('mcp.tools-call-payload-has-no-native-call-id', mcpCalls.length === 1 && !m.mcpLogRaw.includes('call_o9_mcp_1'), { mcpCallCount: mcpCalls.length, containsNativeId: m.mcpLogRaw.includes('call_o9_mcp_1'), payload: mcpPayloadWithoutSession, logBytes: m.mcpLogRaw.length })
    const mcpParams = mcpCalls[0]?.request?.params ?? {}
    record('mcp.tools-call-params-shape', typeof mcpParams.name === 'string' && mcpParams._meta?.['ai.opencode/sessionID'] === m.sessionID, { name: mcpParams.name, arguments: mcpParams.arguments, metaKeys: Object.keys(mcpParams._meta ?? {}) })
    report.observedRequests = mock.requests.map((r) => ({ model: r.model, tools: (r.body?.tools ?? []).map((t) => t?.function?.name).filter(Boolean), hasToolResult: (r.body?.messages ?? []).some((msg) => msg?.role === 'tool') }))
  } catch (error) {
    report.fatal = String(error?.stack ?? error)
  } finally {
    await mock.close()
  }
  report.checks = results
  report.ok = results.length > 0 && results.every((item) => item.ok) && report.fatal === undefined
  const outDir = path.join(import.meta.dirname, 'results')
  fs.mkdirSync(outDir, { recursive: true })
  fs.writeFileSync(path.join(outDir, 'o9-callid-spike.json'), JSON.stringify(report, null, 2) + '\n')
  process.stdout.write('SUMMARY ' + JSON.stringify({ ok: report.ok, passed: results.filter((r) => r.ok).length, total: results.length, fatal: report.fatal, observedToolNames: report.observedToolNames }) + '\n')
  removeTemp(root)
  if (!report.ok) process.exitCode = 1
}

await main()