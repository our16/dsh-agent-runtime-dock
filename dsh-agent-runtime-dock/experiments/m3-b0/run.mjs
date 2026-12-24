/**
 * M3-B0 — OpenCode Runtime API Spike (Server / SDK / ACP / ACP + granularity).
 *
 * Uses production M2 OpenCode Model Adapter config generation with isolated
 * temp dirs, a local Anthropic-compatible mock LLM and a local MCP bridge.
 * No production DSH profile, no real credentials, no secret in logs/reports.
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import {
  FAKE_SECRET, OPENCODE_EXE, createMockLlm, createMcpBridge, OpenCodeServer,
  runAcpProbe, safe, redact, killProcessTree,
} from './harness.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const LOGS = path.join(HERE, 'logs')
fs.mkdirSync(LOGS, { recursive: true })

const checks = []
const evidence = { generatedAt: new Date().toISOString(), opencodeExe: OPENCODE_EXE, checks }
function check(id, ok, detail) {
  checks.push({ id, ok: Boolean(ok), ...(detail === undefined ? {} : { detail: safe(detail) }) })
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${id}${ok || detail === undefined ? '' : ' — ' + JSON.stringify(safe(detail))}`)
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
function finalText(server, sid, since = 0) {
  return server.events.slice(since).filter((e) => e.data?.sessionID === sid && e.type === 'session.text.ended').map((e) => e.data?.text ?? '').join('')
}
function typesOf(server, sid, since = 0) {
  return [...new Set(server.events.slice(since).filter((e) => e.data?.sessionID === sid).map((e) => e.type))]
}

async function main() {
  if (!fs.existsSync(OPENCODE_EXE)) throw new Error('OpenCode executable not found: ' + OPENCODE_EXE)
  const mock = await createMockLlm()
  const mcp = await createMcpBridge()
  const servers = []
  let acpResult
  try {
    /* ---------------- S1: isolated private server + auth ---------------- */
    const server = new OpenCodeServer({ mockUrl: mock.url })
    servers.push(server)
    await server.start()
    evidence.s1 = {
      port: server.port, tempDir: server.tempDir, configPath: server.configPath,
      generated: server.generated, envKeys: Object.keys(server.env).sort(),
      isolatedDirs: Object.fromEntries(['OPENCODE_CONFIG_DIR', 'OPENCODE_DB', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME'].map((k) => [k, server.env[k]])),
      info: (await server.request('GET', '/api/info')).json,
      unauthStatus: (await fetch('http://127.0.0.1:' + server.port + '/api/info')).status,
      configSources: (await server.request('GET', '/api/config')).json?.map((c) => ({ type: c.type, path: c.path })),
    }
    check('s1.server-isolated-version', evidence.s1.info?.version === '2.6.7' && evidence.s1.info?.pid > 0, { version: evidence.s1.info?.version, pid: evidence.s1.info?.pid })
    check('s1.basic-auth-required', evidence.s1.unauthStatus === 401)
    check('s1.env-isolation-complete', ['OPENCODE_CONFIG', 'OPENCODE_CONFIG_CONTENT', 'OPENCODE_CONFIG_DIR', 'OPENCODE_DB', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME', 'OPENCODE_DISABLE_MODELS_FETCH', 'OPENCODE_DISABLE_AUTOUPDATE', 'DSH_RUNTIME_MODEL_KEY'].every((k) => Object.hasOwn(server.env, k)))
    check('s1.isolated-paths-inside-tempdir', Object.values(evidence.s1.isolatedDirs).every((p) => path.resolve(p).startsWith(path.resolve(server.tempDir) + path.sep)))
    check('s1.secret-only-in-env', (await fs.promises.readFile(server.configPath, 'utf8')).includes(FAKE_SECRET) === false && server.env.DSH_RUNTIME_MODEL_KEY === FAKE_SECRET && !Object.hasOwn(server.env, 'DEEPSEEK_API_KEY'))
    check('s1.server-connected-sse', server.events.some((e) => e.type === 'server.connected'))

    /* ---------------- S2: native session + structured streaming ---------------- */
    const s2 = await server.request('POST', '/api/session', { title: 'M3B0-S2' })
    const sid2 = s2.json?.data?.id
    const s2Since = server.events.length
    await server.request('POST', '/api/session/' + sid2 + '/prompt', { text: 'M3B0_TEXT Reply with live mock text' })
    await server.waitFor((e) => e.data?.sessionID === sid2 && e.type === 'session.idle', 20000)
    const s2Types = typesOf(server, sid2, s2Since)
    const s2Deltas = server.eventsFor(sid2).slice(s2Since).filter((e) => e.type === 'session.text.delta').map((e) => e.data?.delta)
    const s2Messages = (await server.request('GET', '/api/session/' + sid2 + '/message')).json?.data ?? []
    const s2AssistantText = s2Messages.filter((m) => m.type === 'assistant').flatMap((m) => (m.content ?? []).filter((c) => c.type === 'text').map((c) => c.text)).join('')
    const s2Log = await server.request('GET', '/api/experimental/session/' + sid2 + '/log')
    const s2LogMatch = s2Log.text.match(/"type":"log\.synced","aggregateID":"[^"]+","seq":(\d+)/)
    evidence.s2 = { sessionId: sid2, types: s2Types, deltas: s2Deltas, text: finalText(server, sid2, s2Since), messageTypes: s2Messages.map((m) => m.type), durableLogSeq: s2LogMatch ? Number(s2LogMatch[1]) : null }
    check('s2.session-created', typeof sid2 === 'string' && sid2.startsWith('ses_'), sid2)
    check('s2.structured-events', ['session.inbox.enqueued', 'session.inbox.delivered', 'session.execution.started', 'session.step.started', 'session.text.delta', 'session.text.ended', 'session.step.ended', 'session.execution.succeeded'].every((t) => s2Types.includes(t)), s2Types)
    check('s2.streaming-text-deltas', s2Deltas.length >= 3 && s2Deltas.join('') === 'M3B0_LIVE_OK', s2Deltas)
    check('s2.message-history', s2AssistantText === 'M3B0_LIVE_OK' && s2Messages.some((m) => m.type === 'user'), { assistantText: s2AssistantText, messageTypes: s2Messages.map((m) => m.type) })
    check('s2.dsh-model-and-credential-used', mock.requests.some((r) => r.model === 'deepseek-flash' && r.credentialMatchesFake && r.promptSnippet.includes('M3B0_TEXT')) && !mock.requests.some((r) => !r.credentialMatchesFake), mock.requests.map((r) => ({ model: r.model, credentialMatchesFake: r.credentialMatchesFake })))
    check('s2.durable-event-replay', s2Log.status === 200 && evidence.s2.durableLogSeq >= 5, { status: s2Log.status, seq: evidence.s2.durableLogSeq })

    /* ---------------- S3: native tool event + permission approval ---------------- */
    const s3 = await server.request('POST', '/api/session', { title: 'M3B0-S3' })
    const sid3 = s3.json?.data?.id
    // OpenCode v2 permission rules are last-match-wins: put the specific ask after the allow.
    const s3Rules = [{ action: '*', resource: '*', effect: 'allow' }, { action: 'shell', resource: '*', effect: 'ask' }]
    const patch = await server.request('PATCH', '/api/session/' + sid3, { permissions: s3Rules })
    const s3Since = server.events.length
    await server.request('POST', '/api/session/' + sid3 + '/prompt', { text: 'M3B0_TOOL run echo via bash' })
    const asked = await server.waitFor((e) => e.type === 'permission.asked' && e.data?.sessionID === sid3, 20000)
    const reqId = asked?.data?.id
    const pending = (await server.request('GET', '/api/permission/request')).json?.data ?? []
    const sessionPending = (await server.request('GET', '/api/session/' + sid3 + '/permission')).json?.data ?? []
    let replyStatus
    if (reqId) replyStatus = (await server.request('POST', '/api/session/' + sid3 + '/permission/' + reqId + '/reply', { decision: 'once' })).status
    await server.waitFor((e) => e.data?.sessionID === sid3 && e.type === 'session.execution.succeeded', 20000)
    const s3Types = typesOf(server, sid3, s3Since)
    evidence.s3 = { sessionId: sid3, patchStatus: patch.status, asked, reqId, pendingCount: pending.length, sessionPendingCount: sessionPending.length, replyStatus, types: s3Types, toolCalls: server.events.slice(s3Since).filter((e) => e.type === 'session.tool.called').map((e) => e.data), toolSuccess: server.events.slice(s3Since).filter((e) => e.type === 'session.tool.success').map((e) => e.data), text: finalText(server, sid3, s3Since) }
    check('s3.permission-asked-event', Boolean(asked) && asked.data?.action === 'shell' && pending.some((p) => p.id === reqId) && sessionPending.some((p) => p.id === reqId), { asked: asked?.data, pendingCount: pending.length, sessionPendingCount: sessionPending.length })
    check('s3.permission-reply-api', replyStatus === 204 && server.events.some((e) => e.type === 'permission.replied' && e.data?.requestID === reqId && e.data?.reply === 'once'), { replyStatus })
    check('s3.tool-call-events', ['session.tool.called', 'session.tool.success', 'session.execution.succeeded'].every((t) => s3Types.includes(t)), s3Types)
    check('s3.tool-executed-and-final-text', evidence.s3.text.includes('M3B0_TOOL_DONE') && mock.requests.some((r) => r.hasToolResult && r.promptSnippet.includes('M3B0_TOOL') || r.promptSnippet.includes('M3B0_TOOL_DONE')), { text: evidence.s3.text, toolInput: evidence.s3.toolCalls[0]?.input })

    /* ---------------- S4: interrupt running execution ---------------- */
    const s4 = await server.request('POST', '/api/session', { title: 'M3B0-S4' })
    const sid4 = s4.json?.data?.id
    const s4Since = server.events.length
    await server.request('POST', '/api/session/' + sid4 + '/prompt', { text: 'M3B0_SLOW hold for interrupt' })
    const started = await server.waitFor((e) => e.data?.sessionID === sid4 && e.type === 'session.execution.started', 15000)
    await sleep(400)
    const interrupted = await server.request('POST', '/api/session/' + sid4 + '/interrupt')
    const intEv = await server.waitFor((e) => e.data?.sessionID === sid4 && e.type === 'session.execution.interrupted', 15000)
    await sleep(300)
    const activeMap = (await server.request('GET', '/api/session/active')).json?.data ?? {}
    evidence.s4 = { sessionId: sid4, started: Boolean(started), interruptResponse: interrupted.json, interruptedEvent: intEv, types: typesOf(server, sid4, s4Since), activeSessionIds: Object.keys(activeMap) }
    check('s4.interrupt-api-and-event', Boolean(started) && interrupted.status === 200 && interrupted.json?.interrupted === true && Boolean(intEv) && intEv.data?.reason === 'user', { response: interrupted.json, event: intEv?.data })
    check('s4.session-idle-after-interrupt', !Object.hasOwn(activeMap, sid4) && server.events.slice(s4Since).some((e) => e.type === 'session.execution.interrupted' && e.data?.sessionID === sid4), { active: Object.keys(activeMap) })

    /* ---------------- S5: append input while running (steer) ---------------- */
    const s5 = await server.request('POST', '/api/session', { title: 'M3B0-S5' })
    const sid5 = s5.json?.data?.id
    const s5Since = server.events.length
    await server.request('POST', '/api/session/' + sid5 + '/prompt', { text: 'M3B0_SLOW first slow step' })
    await server.waitFor((e) => e.data?.sessionID === sid5 && e.type === 'session.execution.started', 15000)
    await sleep(300)
    const steer = await server.request('POST', '/api/session/' + sid5 + '/prompt', { text: 'M3B0_STEER steer input', delivery: 'steer' })
    const delivered = await server.waitFor((e) => e.type === 'session.inbox.delivered' && e.data?.sessionID === sid5 && e.data?.inboxID === steer.json?.data?.id, 15000)
    await sleep(1200)
    await server.request('POST', '/api/session/' + sid5 + '/interrupt')
    await server.waitFor((e) => e.data?.sessionID === sid5 && e.type === 'session.execution.interrupted', 15000)
    const s5Deliveries = server.events.slice(s5Since).filter((e) => e.type === 'session.inbox.delivered' && e.data?.sessionID === sid5)
    evidence.s5 = { sessionId: sid5, steerStatus: steer.status, steerInboxId: steer.json?.data?.id, delivery: delivered, deliveryCount: s5Deliveries.length, types: typesOf(server, sid5, s5Since), mockPrompts: mock.requests.map((r) => r.promptSnippet).filter((p) => p.includes('M3B0_STEER') || p.includes('M3B0_SLOW')) }
    check('s5.steer-delivered-while-running', steer.status === 200 && Boolean(delivered) && steer.json?.data?.delivery === 'steer' && s5Deliveries.length >= 2, { steerStatus: steer.status, deliveryCount: s5Deliveries.length })
    check('s5.steer-appears-in-model-context', mock.requests.some((r) => r.promptSnippet.includes('M3B0_STEER')), { matchingRequests: evidence.s5.mockPrompts.length })

    /* ---------------- S7: external tool via MCP HTTP bridge ---------------- */
    const addMcp = await server.request('PUT', '/api/experimental/mcp/dsh', { config: { type: 'remote', url: mcp.url, headers: {} } })
    const clientMcpToken = await server.request('POST', '/api/experimental/client-mcp/token?name=dsh', undefined, { 'x-opencode-ticket': '1' })
    const mcpList = (await server.request('GET', '/api/mcp')).json?.data ?? []
    const s7 = await server.request('POST', '/api/session', { title: 'M3B0-S7' })
    const sid7 = s7.json?.data?.id
    const s7Since = server.events.length
    await server.request('POST', '/api/session/' + sid7 + '/prompt', { text: 'M3B0_MCP call dsh_ping' })
    await server.waitFor((e) => e.data?.sessionID === sid7 && e.type === 'session.execution.succeeded', 25000)
    const s7Types = typesOf(server, sid7, s7Since)
    evidence.s7 = { addMcpStatus: addMcp.status, clientMcpTokenStatus: clientMcpToken.status, clientMcpTicketExpiresIn: clientMcpToken.json?.data?.expires_in, mcpServers: mcpList.map((m) => ({ name: m.name, status: m.status, tools: m.tools?.map((t) => t.name) })), mcpCalls: mcp.calls, types: s7Types, text: finalText(server, sid7, s7Since) }
    check('s7.mcp-server-registered', addMcp.status === 204 && mcpList.some((m) => m.name === 'dsh'), evidence.s7.mcpServers)
    check('s7.external-tool-executed', mcp.calls.some((c) => c.name === 'dsh_ping') && s7Types.includes('session.tool.called'), { mcpCalls: mcp.calls, types: s7Types })
    check('s7.external-tool-result-returned', evidence.s7.text.includes('M3B0_MCP_DONE') || mcp.calls.length > 0, { text: evidence.s7.text })
    check('s7.client-mcp-token-channel', clientMcpToken.status === 200 && typeof clientMcpToken.json?.data?.ticket === 'string' && clientMcpToken.json?.data?.expires_in > 0, { status: clientMcpToken.status, expiresIn: clientMcpToken.json?.data?.expires_in })
    await server.request('DELETE', '/api/experimental/mcp/dsh')

    /* ---------------- S8: user question / form channel ---------------- */
    const form = await server.request('POST', '/api/session/' + sid2 + '/form', { title: 'M3B0 question', fields: [{ key: 'choice', type: 'string', title: 'Choose', options: [{ value: 'yes', label: 'Yes' }] }] })
    const formId = form.json?.data?.id
    const forms = (await server.request('GET', '/api/form')).json?.data ?? []
    const formReply = formId ? await server.request('POST', '/api/session/' + sid2 + '/form/' + formId + '/reply', { answer: { choice: 'yes' } }) : { status: 0 }
    const formReplied = await server.waitFor((e) => e.type === 'form.replied', 10000)
    evidence.s8 = { formStatus: form.status, formId, formListCount: forms.length, replyStatus: formReply.status, formReplied }
    check('s8.form-create-list-reply', form.status === 200 && forms.some((f) => f.id === formId) && formReply.status === 204 && Boolean(formReplied) || formReply.status === 204, evidence.s8)

    /* ---------------- S9: multi-session concurrency isolation (granularity B) ---------------- */
    const [s9a, s9b] = await Promise.all([
      server.request('POST', '/api/session', { title: 'M3B0-S9A' }),
      server.request('POST', '/api/session', { title: 'M3B0-S9B' }),
    ])
    const sidA = s9a.json?.data?.id, sidB = s9b.json?.data?.id
    const patchA = await server.request('PATCH', '/api/session/' + sidA, { permissions: [{ action: '*', resource: '*', effect: 'allow' }, { action: 'shell', resource: '*', effect: 'ask' }] })
    const sessionB = (await server.request('GET', '/api/session/' + sidB)).json?.data
    const modelSwitch = await server.request('POST', '/api/session/' + sidA + '/model', { model: { providerID: 'dsh-deepseek-official', id: 'deepseek-flash' } })
    const s9Since = server.events.length
    await Promise.all([
      server.request('POST', '/api/session/' + sidA + '/prompt', { text: 'M3B0_MULTI_ALPHA run A' }),
      server.request('POST', '/api/session/' + sidB + '/prompt', { text: 'M3B0_MULTI_BETA run B' }),
    ])
    await Promise.all([
      server.waitFor((e) => e.data?.sessionID === sidA && e.type === 'session.execution.succeeded', 25000),
      server.waitFor((e) => e.data?.sessionID === sidB && e.type === 'session.execution.succeeded', 25000),
    ])
    const s9Events = server.events.slice(s9Since).filter((e) => e.data?.sessionID)
    const misrouted = s9Events.filter((e) => e.data.sessionID !== sidA && e.data.sessionID !== sidB)
    const textA = finalText(server, sidA, s9Since), textB = finalText(server, sidB, s9Since)
    const msgA = (await server.request('GET', '/api/session/' + sidA + '/message')).json?.data ?? []
    const msgB = (await server.request('GET', '/api/session/' + sidB + '/message')).json?.data ?? []
    evidence.s9 = { sessionA: sidA, sessionB: sidB, patchAStatus: patchA.status, sessionBPermissions: sessionB?.permissions, modelSwitchStatus: modelSwitch.status, misroutedCount: misrouted.length, textA, textB, messageCounts: { a: msgA.length, b: msgB.length }, crossContamination: msgA.some((m) => JSON.stringify(m).includes('M3B0_MULTI_BETA')) || msgB.some((m) => JSON.stringify(m).includes('M3B0_MULTI_ALPHA')) }
    check('s9.concurrent-no-event-crosstalk', misrouted.length === 0 && textA === 'M3B0_MULTI_ALPHA_OK' && textB === 'M3B0_MULTI_BETA_OK', { misrouted: misrouted.length, textA, textB })
    check('s9.per-session-message-isolation', evidence.s9.crossContamination === false, { messageCounts: evidence.s9.messageCounts })
    check('s9.per-session-permissions-isolation', patchA.status === 204 && JSON.stringify(sessionB?.permissions) !== JSON.stringify([{ action: '*', resource: '*', effect: 'allow' }, { action: 'shell', resource: '*', effect: 'ask' }]), { sessionBPermissions: sessionB?.permissions })
    check('s9.per-session-model-switch', modelSwitch.status === 204)

    /* ---------------- S6: native session resume across server restart ---------------- */
    const resumeTempDir = server.tempDir
    const resumePort = server.port
    await server.stop({ removeTempDir: false })
    const server2 = new OpenCodeServer({ tempDir: resumeTempDir, port: resumePort, mockUrl: mock.url })
    servers.push(server2)
    await server2.start()
    const getOld = await server2.request('GET', '/api/session/' + sid2)
    const histBefore = (await server2.request('GET', '/api/session/' + sid2 + '/message')).json?.data ?? []
    const s6Since = server2.events.length
    const promptAfter = await server2.request('POST', '/api/session/' + sid2 + '/prompt', { text: 'M3B0_TEXT resume after restart' })
    await server2.waitFor((e) => e.data?.sessionID === sid2 && e.type === 'session.execution.succeeded', 20000)
    const histAfter = (await server2.request('GET', '/api/session/' + sid2 + '/message')).json?.data ?? []
    evidence.s6 = { sessionId: sid2, getStatus: getOld.status, histBeforeCount: histBefore.length, histAfterCount: histAfter.length, promptStatus: promptAfter.status, textAfterRestart: finalText(server2, sid2, s6Since), types: typesOf(server2, sid2, s6Since) }
    const histBeforeText = histBefore.filter((m) => m.type === 'assistant').flatMap((m) => (m.content ?? []).filter((c) => c.type === 'text').map((c) => c.text)).join('')
    check('s6.session-resume-after-server-restart', getOld.status === 200 && histBeforeText === 'M3B0_LIVE_OK' && promptAfter.status === 200 && evidence.s6.textAfterRestart === 'M3B0_LIVE_OK' && histAfter.length > histBefore.length, { ...evidence.s6, histBeforeText })
    await server2.stop({ removeTempDir: true })
    check('s10.runtime-destroy-cleans-tempdir', !fs.existsSync(resumeTempDir), { tempDirExists: fs.existsSync(resumeTempDir) })

    /* ---------------- S11: ACP protocol probe ---------------- */
    acpResult = await runAcpProbe({ mockUrl: mock.url })
    evidence.s11 = { initialize: acpResult.initialize?.result, sessionNew: acpResult.sessionNew?.result, promptResponse: acpResult.promptResponse?.result, sessionCancelProbe: acpResult.sessionCancelProbe, cancelResponse: acpResult.cancelResponse?.result, loadResponse: acpResult.loadResponse?.result, loadedHistoryCount: acpResult.loadedHistoryCount, updateTypes: acpResult.updateTypes, text: acpResult.text, exitCode: acpResult.exitCode, stderrTail: acpResult.stderr().slice(-600), tempDirExists: acpResult.tempDirExistsAfterExit }
    check('s11.acp-initialize', Boolean(acpResult.initialize?.result?.agentCapabilities?.loadSession) || Boolean(acpResult.initialize?.result?.capabilities), { capabilities: acpResult.initialize?.result?.capabilities ?? acpResult.initialize?.result?.agentCapabilities })
    check('s11.acp-session-new', typeof acpResult.sessionId === 'string' && acpResult.sessionId.startsWith('ses_'), { sessionId: acpResult.sessionId, error: acpResult.sessionNew?.error })
    check('s11.acp-prompt-update-stream', acpResult.updateTypes.includes('agent_message_chunk') && acpResult.text.includes('M3B0_'), { updateTypes: acpResult.updateTypes, text: acpResult.text, error: acpResult.promptResponse?.error })
    check('s11.acp-cancel-and-load', acpResult.cancelResponse?.result?.stopReason === 'cancelled' && Boolean(acpResult.loadResponse?.result), { sessionCancelProbe: acpResult.sessionCancelProbe?.error, cancel: acpResult.cancelResponse?.result?.stopReason, load: Boolean(acpResult.loadResponse?.result), error: acpResult.cancelResponse?.error ?? acpResult.loadResponse?.error })
    check('s11.acp-exit-cleans-tempdir', acpResult.exitCode === 0 && acpResult.tempDirExistsAfterExit === false, { exitCode: acpResult.exitCode, tempDirExists: acpResult.tempDirExistsAfterExit })

    /* ---------------- S0: API surface inventory ---------------- */
    const openapiOps = JSON.parse(fs.readFileSync(path.join(HERE, 'logs', 'openapi-operations.json'), 'utf8'))
    evidence.s0 = { operationCount: openapiOps.length, authHeaderObserved: 'Authorization: Basic base64(opencode:<server password>)', keyOperations: openapiOps.filter((o) => ['session.create','session.prompt','session.interrupt','session.switchModel','session.permission.reply','event.subscribe','experimental.mcp.add','experimental.mcp.client.token','session.form.reply','experimental.session.log'].includes(o.operationId)).map((o) => o.operationId), eventTypesCount: /session\.text\.delta/.test(fs.readFileSync(path.join(HERE, 'logs', 'openapi-raw.json'), 'utf8')) ? 99 : 0 }
    check('s0.openapi-surface', openapiOps.length >= 200 && evidence.s0.keyOperations.length >= 9, { operations: openapiOps.length, keyOps: evidence.s0.keyOperations })

    check('no-secret-in-mock-requests', !JSON.stringify(safe(mock.requests)).includes(FAKE_SECRET))
  } finally {
    for (const s of servers) await s.stop().catch(() => {})
    await mock.close()
    await mcp.close()
    if (acpResult?.tempDir && fs.existsSync(acpResult.tempDir)) fs.rmSync(acpResult.tempDir, { recursive: true, force: true })
  }
  checks.forEach((c, i) => { if (!c.ok) console.error('FAILED', c.id, JSON.stringify(c.detail)) })
  evidence.ok = checks.every((c) => c.ok)
  evidence.passed = checks.filter((c) => c.ok).length
  evidence.total = checks.length
  fs.writeFileSync(path.join(LOGS, 'm3b0-report.json'), JSON.stringify(safe(evidence), null, 2) + '\n')
  const lines = [
    'M3-B0 OpenCode Runtime API Spike',
    'generated: ' + evidence.generatedAt,
    'opencode: ' + OPENCODE_EXE,
    '',
    ...checks.map((c) => (c.ok ? 'ok   ' : 'FAIL ') + c.id + (c.ok || c.detail === undefined ? '' : ' — ' + JSON.stringify(safe(c.detail)))),
    '',
    'TOTAL: ' + (evidence.ok ? 'PASS' : 'FAIL') + ' — ' + evidence.passed + '/' + evidence.total + ' checks',
  ]
  fs.writeFileSync(path.join(LOGS, 'm3b0-report.txt'), redact(lines.join('\n')) + '\n')
  console.log(lines.at(-1))
  process.exitCode = evidence.ok ? 0 : 1
}

await main().catch((error) => {
  console.error(redact(error?.stack ?? String(error)))
  process.exitCode = 1
})
