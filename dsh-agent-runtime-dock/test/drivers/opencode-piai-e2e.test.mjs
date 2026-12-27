/**
 * O11 end-to-end regression: default DSH model opencode-go/deepseek-v4.1-flash
 * with reasoningEffort=medium on a blank session, switched through the real UI API.
 *
 * Uses an isolated DSH host (temp DSH_HOME/state dirs), the real unpacked
 * pi-ai catalog for endpoint/protocol resolution, and a local mock LLM only.
 * No real provider, credentials or production session data is touched.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { hasDshPackages, registerDshResolver, resolveDshNodeModules } from '../../test-support/dsh.mjs'
import { createTestHost } from '../../test-support/l1-host.mjs'
import { FAKE_SECRET, OPENCODE_EXE, hasOpenCode } from '../../test-support/opencode.mjs'

const PI_AI_CATALOG = path.join(resolveDshNodeModules(), '@earendil-works', 'pi-ai', 'dist', 'models.generated.js')
const available = hasDshPackages() && hasOpenCode() && fs.existsSync(PI_AI_CATALOG)
if (hasDshPackages()) registerDshResolver()
const e2eTest = (name, fn) => test(name, { skip: available ? false : 'DSH packages, OpenCode 2.6.7 or pi-ai catalog not available' }, fn)

async function createOpenAiMock() {
  const requests = []
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      let body = {}
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { body = {} }
      requests.push({ method: req.method, url: req.url, model: body?.model, reasoning_effort: body?.reasoning_effort, body })
      if (!String(req.url).endsWith('/chat/completions')) {
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end('{}')
        return
      }
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      const chunk = (delta, finish = null) => 'data: ' + JSON.stringify({
        id: 'chatcmpl-o11', object: 'chat.completion.chunk', created: 1, model: body?.model ?? 'deepseek-v4.1-flash',
        choices: [{ index: 0, delta, finish_reason: finish, native_finish_reason: finish }],
      }) + '\n\n'
      res.write(chunk({ role: 'assistant', content: 'O11_' }))
      res.write(chunk({ content: 'OK' }))
      res.write(chunk({}, 'stop'))
      res.write('data: [DONE]\n\n')
      res.end()
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    url: 'http://127.0.0.1:' + server.address().port + '/v1',
    requests,
    close: () => new Promise((done) => { server.close(() => done()); server.closeAllConnections?.() }),
  }
}

async function setupPiaiHost(mockUrl) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-piai-e2e-'))
  const previousNodeModules = process.env.DSH_NODE_MODULES
  process.env.DSH_NODE_MODULES = resolveDshNodeModules()
  const host = await createTestHost()
  const restoreEnv = () => {
    if (previousNodeModules === undefined) delete process.env.DSH_NODE_MODULES
    else process.env.DSH_NODE_MODULES = previousNodeModules
  }
  try {
    host.ctx.llm.registerConfigurableProviders([{
      provider: 'opencode-go', displayName: 'OpenCode Go',
      settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'opencode-go'],
    }])
    host.ctx.provide('agentDefaultModel', {
      currentSelection: () => ({ provider: 'opencode-go', model: 'deepseek-v4.1-flash', reasoningEffort: 'medium' }),
    })
    host.ctx.provide('settings', {
      describe: () => [{
        ns: 'llm-pi-ai', revision: 1,
        value: { providers: { 'opencode-go': { baseURL: mockUrl, apiKeyEnv: 'OPENCODE_GO_API_KEY' } } },
      }],
    })
    host.ctx.provide('credentials', {
      describe: async (ref) => ({ configured: ref === 'OPENCODE_GO_API_KEY', source: 'file', writable: true, masked: '****' }),
      resolve: async (ref) => (ref === 'OPENCODE_GO_API_KEY' ? { value: FAKE_SECRET, source: 'file' } : undefined),
    })
    const goAdapter = new host.adapter.constructor()
    goAdapter.resolveModel = async (provider, model) => ({
      provider, id: model, name: 'DeepSeek V4.1 Flash',
      context: { contextWindow: 1000000 }, defaultMaxTokens: 16384,
      reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'medium', name: 'Medium' }, { id: 'high', name: 'High' }] },
    })
    host.ctx.llm.registerAdapter(['opencode-go'], goAdapter)
    let uiHandler
    host.ctx.provide('webServer', {
      register(options) { uiHandler = options.handler; return () => {} },
    })
    const mounted = await host.mountPlugin({
      management: { stateFile: path.join(root, 'runtimes.json'), autoDetectOnStart: false, console: { enabled: false } },
    })
    assert.equal(mounted.error, undefined)
    const dock = host.ctx.get('agentRuntimeDock')
    const manager = host.ctx.get('agentRuntimeManagement')
    manager.updateRuntimeConfig('opencode', { customPath: OPENCODE_EXE, enabled: true })
    const detail = await manager.detectRuntime('opencode')
    assert.equal(detail.version, '2.6.7')
    return {
      host, dock, manager, uiHandler, root,
      cleanup: async () => {
        try { await host.dispose() } finally {
          restoreEnv()
          fs.rmSync(root, { recursive: true, force: true })
        }
      },
    }
  } catch (error) {
    restoreEnv()
    try { await host.dispose() } catch { /* ignore */ }
    fs.rmSync(root, { recursive: true, force: true })
    throw error
  }
}

async function postSessionDriver(handler, sessionId, driverId) {
  const body = Buffer.from(JSON.stringify({ sessionId, driverId }))
  const req = Readable.from([body])
  req.method = 'POST'
  req.url = '/agent-runtime-dock/api/session-driver'
  return await new Promise((resolve) => {
    const res = {
      status: 0,
      writeHead(status) { this.status = status },
      end(text) { resolve({ status: this.status, body: JSON.parse(String(text)) }) },
    }
    Promise.resolve(handler(req, res)).catch((error) => resolve({ status: 500, error }))
  })
}

async function createDefaultBlankSession(host, sessionId) {
  const created = await host.ctx.agents.create({
    sessionId,
    meta: { cwd: host.root },
    agentOptions: { provider: 'opencode-go', model: 'deepseek-v4.1-flash', reasoningEffort: 'medium' },
  })
  assert.equal(created.driverId, 'native')
}

e2eTest('E2E O11: blank session on opencode-go/deepseek-v4.1-flash@medium rebinds to OpenCode via UI API and sends reasoning_effort=medium', async () => {
  const mock = await createOpenAiMock()
  let ctx
  let unregisterTool
  let originalMcpStart
  let originalProbe
  let mcpServerClass
  try {
    ctx = await setupPiaiHost(mock.url)
    const { host, dock, manager, uiHandler } = ctx
    const dshTools = await import('@deepseek-ai/dsh-tools')
    mcpServerClass = (await import('../../src/drivers/opencode/host-tool-mcp-server.mjs')).HostToolMcpServer
    unregisterTool = host.ctx.tools.register(dshTools.defineTool({
      name: 'o11_rebind_probe',
      description: 'O11 deferred Host Tool discovery probe',
      parameters: { text: { type: 'string' } },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      execute: async (args) => ({ ok: true, echo: args?.text ?? '' }),
    }))
    // Hold the first MCP handshake open so the deferral contract is observable:
    // the switch response returns while discovery is still running, and the
    // first turn awaits the Host Tool snapshot before prompting.
    const realMcpStart = mcpServerClass.prototype.start
    originalMcpStart = realMcpStart
    mcpServerClass.prototype.start = async function (...args) {
      await new Promise((resolve) => setTimeout(resolve, 2000))
      return realMcpStart.apply(this, args)
    }
    let probeCalls = 0
    originalProbe = manager.runProbe
    manager.runProbe = async (input) => { probeCalls += 1; return originalProbe(input) }

    const sessionId = 'sess-piai-opencode'
    await createDefaultBlankSession(host, sessionId)
    host.sessionEvents.length = 0

    const switched = await postSessionDriver(uiHandler, sessionId, 'opencode')
    assert.equal(switched.status, 200, JSON.stringify(switched.body))
    assert.equal(switched.body.session.effectiveDriver, 'opencode')
    assert.equal(dock.getBinding(sessionId), 'opencode')
    assert.ok(dock.liveHandles.has(sessionId))
    assert.equal(probeCalls, 0, 'the recent detection from setup must be reused on the switch path')
    const lazyRuntime = dock.liveHandles.get(sessionId).handle.runtime
    const lazySnapshot = lazyRuntime.snapshot()
    assert.equal(lazySnapshot.lazy, true, 'blank-session rebind stays lazy until the first message')
    assert.equal(lazySnapshot.nativeSessionId, null)
    assert.equal(lazySnapshot.sseStatus, 'not_started')
    assert.equal(lazySnapshot.hostTools, undefined, 'no Host Tool handshake runs before the host exists')
    mcpServerClass.prototype.start = originalMcpStart
    originalMcpStart = undefined

    const binding = await manager.getModelBinding(sessionId)
    assert.equal(binding.model.providerId, 'opencode-go')
    assert.equal(binding.model.modelId, 'deepseek-v4.1-flash')
    assert.equal(binding.model.endpoint, mock.url)
    assert.equal(binding.model.metadata.protocol, 'openai-completions')
    assert.deepEqual(binding.model.metadata.reasoningEfforts, ['low', 'medium', 'high'])
    assert.equal(binding.model.parameters.reasoningEffort, 'medium')

    const agent = host.ctx.agents.get(sessionId)
    assert.ok(agent, 'rebind must publish the OpenCode agent')
    agent.followup(host.userMessage('O11_OPENCODE_E2E'))
    await agent.whenIdle()
    assert.deepEqual(host.agentErrors, [])
    const chat = mock.requests.filter((request) => request.url.endsWith('/chat/completions'))
    assert.ok(chat.length >= 1, 'OpenCode must issue a mocked chat/completions request')
    assert.equal(chat.at(-1).model, 'deepseek-v4.1-flash')
    assert.equal(chat.at(-1).reasoning_effort, 'medium')
    const bridge = lazyRuntime.ctx.hostToolBridge
    assert.ok(bridge, 'the first send starts the embedded OpenCode host and bridge')
    assert.equal(bridge.snapshot().state, 'ready', 'the first send must await deferred Host Tool discovery')
    assert.ok(JSON.stringify(chat.at(-1).body).includes('dsh_o11_rebind_probe'), 'the first turn must see the deferred Host Tool snapshot')
    const events = agent.session.snapshotEvents()
    assert.ok(events.some((event) => event.type === 'turn/end' && event.data?.reason?.kind === 'completed'))
  } finally {
    if (mcpServerClass !== undefined && originalMcpStart !== undefined) mcpServerClass.prototype.start = originalMcpStart
    if (originalProbe !== undefined && ctx !== undefined) ctx.manager.runProbe = originalProbe
    try { unregisterTool?.() } catch { /* ignore */ }
    await mock.close()
    if (ctx) await ctx.cleanup()
  }
})

e2eTest('E2E O11: rebind to Claude fails closed for a custom non-Go endpoint, reports the rollback and restores a working native session', async () => {
  const mock = await createOpenAiMock()
  let ctx
  try {
    ctx = await setupPiaiHost(mock.url)
    const { host, dock, uiHandler } = ctx
    const sessionId = 'sess-piai-claude-fail'
    await createDefaultBlankSession(host, sessionId)
    host.sessionEvents.length = 0

    const failed = await postSessionDriver(uiHandler, sessionId, 'claude')
    assert.equal(failed.status, 500)
    assert.equal(failed.body.error.code, 'CLAUDE_MODEL_BINDING_FAILED')
    assert.equal(failed.body.error.details.causeCode, 'MODEL_INCOMPATIBLE')
    assert.ok(failed.body.error.details.reasons.includes('CHECK_ENDPOINT'))
    assert.equal(failed.body.error.details.hint, failed.body.error.hint)
    assert.equal(failed.body.error.details.sessionRecreated, true, 'rollback recreates the Session; the client reloads to rebuild its projection')
    assert.equal(failed.body.error.details.sessionId, sessionId)
    assert.equal(failed.body.error.details.driverId, 'claude')
    for (const token of ['Claude Code', 'Anthropic', 'deepseek-official', 'opencode-go', 'dsh']) {
      assert.ok(failed.body.error.hint.includes(token), 'missing hint token ' + token + ': ' + failed.body.error.hint)
    }
    assert.equal(JSON.stringify(failed.body).includes(FAKE_SECRET), false)

    assert.equal(dock.getBinding(sessionId), 'native')
    assert.equal(dock.getSelectedDriver(sessionId), undefined)
    assert.ok(dock.liveHandles.has(sessionId))
    const agent = host.ctx.agents.get(sessionId)
    assert.ok(agent, 'rollback must restore a live native agent')
    const lifecycle = host.sessionEvents.filter((event) => event.id === sessionId).map((event) => event.type)
    assert.equal(lifecycle.at(-1), 'session/created')

    // The rolled-back blank session can still start and complete a native turn.
    agent.followup(host.userMessage('O11_CLAUDE_ROLLBACK'))
    await agent.whenIdle()
    assert.deepEqual(host.agentErrors, [])
    const events = agent.session.snapshotEvents()
    assert.ok(events.some((event) => event.type === 'turn/start'))
    assert.ok(events.some((event) => event.type === 'turn/end' && event.data?.reason?.kind === 'completed'))
    assert.equal(mock.requests.length, 0, 'failed Claude rebind must not start an OpenCode/LLM request')
  } finally {
    await mock.close()
    if (ctx) await ctx.cleanup()
  }
})
