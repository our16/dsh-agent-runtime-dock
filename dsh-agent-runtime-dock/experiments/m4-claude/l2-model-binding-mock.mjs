/**
 * M4-L2.2 P4 real official Claude Agent SDK verification — local mock endpoint.
 *
 * No paid model call and no real credentials: a local Anthropic-compatible
 * mock receives the official SDK's request and records only safe metadata
 * (model, effort/thinking, max_tokens, credential header presence). It proves:
 *   1. DSH binding model maps to the actual outbound request model.
 *   2. maxTokens maps to max_tokens and both auth env vars reach the SDK child.
 *   3. reasoningEffort high maps to output_config.effort, off maps to
 *      thinking.disabled (no effort).
 *   4. model.select() applies to the next DSH turn and commits a switched
 *      binding (real official SDK, no injected fake SDK).
 *
 * Run: node experiments/m4-claude/l2-model-binding-mock.mjs
 * Evidence: experiments/m4-claude/logs/l2-model-binding-mock.json (ignored).
 */

import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { hasDshPackages, registerDshResolver } from '../../test-support/dsh.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const LOGS = path.join(HERE, 'logs')
fs.mkdirSync(LOGS, { recursive: true })
const EVIDENCE_PATH = path.join(LOGS, 'l2-model-binding-mock.json')

const FAKE_SECRET = 'local-mock-claude-secret-xyz'
const replyText = 'MOCK_MODEL_BINDING_OK'

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))) }
      catch (error) { reject(error) }
    })
    req.on('error', reject)
  })
}

async function createMockServer() {
  const requests = []
  const server = http.createServer(async (req, res) => {
    let body
    try { body = await readJsonBody(req) } catch { body = {} }
    const auth = String(req.headers.authorization ?? '')
    const apiKey = String(req.headers['x-api-key'] ?? '')
    requests.push({
      method: req.method,
      url: req.url,
      stream: body?.stream === true,
      model: body?.model,
      maxTokens: body?.max_tokens,
      outputConfigEffort: body?.output_config?.effort,
      thinkingType: body?.thinking?.type,
      hasBearerAuth: auth === `Bearer ${FAKE_SECRET}`,
      hasApiKey: apiKey === FAKE_SECRET,
    })
    if (!String(req.url).includes('/messages')) {
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { type: 'not_found_error', message: 'unsupported path' } }))
      return
    }
    if (body?.stream === false) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        id: 'msg_mock_json', type: 'message', role: 'assistant', model: body?.model ?? 'mock-model',
        content: [{ type: 'text', text: replyText }], stop_reason: 'end_turn', stop_sequence: null,
        usage: { input_tokens: 8, output_tokens: replyText.length },
      }))
      return
    }
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' })
    const ev = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
    ev('message_start', { type: 'message_start', message: { id: 'msg_mock', type: 'message', role: 'assistant', model: body?.model ?? 'mock-model', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 8, output_tokens: 1 } } })
    ev('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })
    ev('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: replyText } })
    ev('content_block_stop', { type: 'content_block_stop', index: 0 })
    ev('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: replyText.length } })
    ev('message_stop', { type: 'message_stop' })
    res.end()
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  return {
    endpoint: `http://127.0.0.1:${server.address().port}/anthropic`,
    requests,
    close: () => new Promise((resolve) => { server.close(resolve); server.closeAllConnections?.() }),
  }
}

function assistantTexts(agent) {
  return agent.session.snapshotEvents()
    .filter((event) => event.type === 'assistant/message')
    .map((event) => event.data.message.content.filter((block) => block.type === 'text').map((block) => block.text).join(''))
}

function turnEndReasons(agent) {
  return agent.session.snapshotEvents().filter((event) => event.type === 'turn/end').map((event) => event.data.reason)
}

const evidence = {
  kind: 'm4-claude-l2-model-binding-real-sdk-mock-smoke',
  at: new Date().toISOString(),
  sdk: '@anthropic-ai/claude-agent-sdk@0.3.358',
  runtimeKind: 'claude-code',
  fakeSdkInjected: false,
  paidModelCall: false,
  credentialSource: 'local mock secretRef (not a real credential)',
  status: 'RUNNING',
}

if (!hasDshPackages()) {
  evidence.status = 'BLOCKED'
  evidence.reason = 'DSH 0.3.0-rc.5 packages are not available on this machine'
  fs.writeFileSync(EVIDENCE_PATH, JSON.stringify(evidence, null, 2))
  console.error('BLOCKED: ' + evidence.reason)
  process.exitCode = 2
} else {
  registerDshResolver()
  const { createTestHost } = await import('../../test-support/l1-host.mjs')
  const { installClaudeTestModelServices } = await import('../../test-support/claude.mjs')
  const { MODEL_BINDING_RECORD_TYPE } = await import('../../src/management/model-binding.mjs')
  const mock = await createMockServer()
  const host = await createTestHost()
  await installClaudeTestModelServices(host, {
    endpoint: mock.endpoint,
    secret: FAKE_SECRET,
    maxTokens: 4096,
  })
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-m4-l22-p4-'))
  let handle
  try {
    const mounted = await host.mountPlugin({
      claude: {
        executionTimeoutMs: 30_000,
        queryOptions: { maxTurns: 2, tools: [] },
      },
      management: { stateFile: path.join(root, 'runtimes.json'), autoDetectOnStart: false, console: { enabled: false } },
    })
    if (mounted.error !== undefined) throw mounted.error
    const dock = host.ctx.get('agentRuntimeDock')
    const manager = host.ctx.get('agentRuntimeManagement')
    dock.selectDriver('sess-m4-l22-p4-mock', 'claude')
    handle = await host.ctx.agents.create({
      sessionId: 'sess-m4-l22-p4-mock',
      meta: { cwd: host.root },
      agentOptions: { provider: 'm1-ping', model: 'mock-model', reasoningEffort: 'high' },
    })
    evidence.sdkVersion = handle.link?.extra?.sdkVersion
    evidence.driverId = handle.link?.driverId

    handle.agent.followup(host.userMessage('Reply with exactly MOCK_MODEL_BINDING_OK'))
    await handle.agent.whenIdle()
    const firstTexts = assistantTexts(handle.agent)
    const firstReasons = turnEndReasons(handle.agent)
    const firstRequests = mock.requests.length

    handle.agent.model.select({ provider: 'm1-ping', model: 'mock-model-2', reasoningEffort: 'low' })
    handle.agent.followup(host.userMessage('Reply with exactly MOCK_MODEL_BINDING_OK'))
    await handle.agent.whenIdle()
    const secondRequests = mock.requests.length

    handle.agent.model.select({ provider: 'm1-ping', model: 'mock-model-2', reasoningEffort: 'off' })
    handle.agent.followup(host.userMessage('Reply with exactly MOCK_MODEL_BINDING_OK'))
    await handle.agent.whenIdle()
    const allTexts = assistantTexts(handle.agent)
    const allReasons = turnEndReasons(handle.agent)
    const binding = await manager.getModelBinding('sess-m4-l22-p4-mock')
    const records = handle.agent.session.snapshotEvents().filter((event) => event.type === MODEL_BINDING_RECORD_TYPE)
    const snapshot = handle.runtime.snapshot()
    const durable = JSON.stringify({
      events: handle.agent.session.snapshotEvents(),
      link: handle.link,
      snapshot,
      binding,
    })

    evidence.requests = mock.requests
    evidence.firstTurn = { texts: firstTexts, reasons: firstReasons, requestCount: firstRequests }
    evidence.secondTurn = {
      texts: allTexts.slice(firstTexts.length, allTexts.length - 1),
      reasons: allReasons.slice(firstReasons.length, allReasons.length - 1),
    }
    evidence.thirdTurn = { texts: allTexts.slice(-1), reasons: allReasons.slice(-1) }
    evidence.binding = {
      version: binding?.version,
      bindingMode: binding?.bindingMode,
      providerId: binding?.model?.providerId,
      modelId: binding?.model?.modelId,
      reasoningEffort: binding?.model?.parameters?.reasoningEffort,
    }
    evidence.records = records.map((record) => ({
      version: record.data?.version,
      bindingMode: record.data?.bindingMode,
      modelId: record.data?.model?.modelId,
      reasoningEffort: record.data?.model?.parameters?.reasoningEffort,
    }))
    evidence.linkModelBinding = handle.link?.extra?.modelBinding
    evidence.snapshotModelBinding = snapshot?.modelBinding
    evidence.observedVersion = snapshot?.observedVersion
    evidence.observedModel = snapshot?.observedModel
    evidence.agentErrors = host.agentErrors
    evidence.secretLeakedInDurableData = durable.includes(FAKE_SECRET)
    evidence.llmCalls = host.llmCalls.length

    const req1 = mock.requests[0]
    const req2 = mock.requests[firstRequests]
    const req3 = mock.requests[secondRequests]
    const checks = {
      firstRequestUsesBoundModel: req1?.model === 'mock-model',
      firstRequestEffortHigh: req1?.outputConfigEffort === 'high',
      firstRequestMaxTokens: req1?.maxTokens === 4096,
      firstRequestCredentialEnv: req1?.hasBearerAuth === true && req1?.hasApiKey === true,
      firstTurnCompleted: firstReasons.length === 1 && firstReasons[0]?.kind === 'completed',
      firstTurnText: firstTexts.join('') === replyText,
      secondRequestUsesSelectedModel: req2?.model === 'mock-model-2',
      secondRequestEffortLow: req2?.outputConfigEffort === 'low',
      secondRequestMaxTokens: req2?.maxTokens === 4096,
      secondRequestCredentialEnv: req2?.hasBearerAuth === true && req2?.hasApiKey === true,
      secondTurnCompleted: allReasons.length === 3 && allReasons[1]?.kind === 'completed',
      secondTurnText: evidence.secondTurn.texts.join('') === replyText,
      thirdRequestUsesSelectedModel: req3?.model === 'mock-model-2',
      thirdRequestThinkingDisabled: req3?.thinkingType !== 'adaptive',
      thirdRequestMaxTokens: req3?.maxTokens === 4096,
      thirdTurnCompleted: allReasons.length === 3 && allReasons[2]?.kind === 'completed',
      thirdTurnText: evidence.thirdTurn.texts.join('') === replyText,
      bindingSwitched: binding?.version === 1 && binding?.bindingMode === 'switched'
        && binding?.model?.modelId === 'mock-model-2' && binding?.model?.parameters?.reasoningEffort === 'off',
      bindingRecords: records.length === 3
        && records[0]?.data?.bindingMode === 'created'
        && records[1]?.data?.bindingMode === 'switched'
        && records[2]?.data?.bindingMode === 'switched',
      linkAndSnapshotUpdated: handle.link?.extra?.modelBinding?.modelId === 'mock-model-2'
        && handle.link?.extra?.modelBinding?.reasoningEffort === 'off'
        && snapshot?.modelBinding?.modelId === 'mock-model-2'
        && snapshot?.modelBinding?.reasoningEffort === 'off',
      secretNotInDurableData: evidence.secretLeakedInDurableData === false,
      noAgentErrors: host.agentErrors.length === 0,
      noDshLlmCalls: host.llmCalls.length === 0,
    }
    evidence.checks = checks
    evidence.ok = Object.values(checks).every(Boolean)
    evidence.status = evidence.ok ? 'PASS' : 'FAIL'
  } catch (error) {
    evidence.status = 'FAIL'
    evidence.error = { code: error?.code, message: String(error?.message ?? error) }
  } finally {
    await handle?.dispose?.().catch(() => {})
    evidence.afterDispose = {
      activeSessions: host.ctx.get('agentRuntimeDock')?.getDriver('claude')?.inspect?.().activeSessions,
      agentPresent: host.ctx.agents?.get?.('sess-m4-l22-p4-mock') !== undefined,
      sdkClientClosed: handle === undefined ? undefined : handle.runtime.ctx.sdkClient.closed,
    }
    await host.dispose().catch(() => {})
    await mock.close().catch(() => {})
    fs.rmSync(root, { recursive: true, force: true })
    fs.writeFileSync(EVIDENCE_PATH, JSON.stringify(evidence, null, 2))
    if (evidence.status === 'PASS') {
      console.log('PASS: ' + EVIDENCE_PATH)
    } else {
      console.error('FAIL: ' + EVIDENCE_PATH)
      console.error(JSON.stringify(evidence.checks ?? evidence.error, null, 2))
      process.exitCode = 1
    }
  }
}
