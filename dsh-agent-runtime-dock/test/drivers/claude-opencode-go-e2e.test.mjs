/**
 * 1.5.0 regression: an `opencode-go/*` DSH model selection stays the DSH
 * model, while Claude Code speaks to OpenCode Go's documented Anthropic
 * Messages gateway (Console translates Chat-Completions-native Go models).
 *
 * Uses an isolated DSH host, the real unpacked pi-ai catalog and the fake
 * Claude SDK. No real provider request or production credential is used.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { hasDshPackages, registerDshResolver, resolveDshNodeModules } from '../../test-support/dsh.mjs'
import { createTestHost } from '../../test-support/l1-host.mjs'
import { FAKE_SECRET } from '../../test-support/opencode.mjs'
import { createFakeClaudeSdk } from '../../test-support/claude.mjs'

const PI_AI_CATALOG = path.join(resolveDshNodeModules(), '@earendil-works', 'pi-ai', 'dist', 'models.generated.js')
const available = hasDshPackages() && fs.existsSync(PI_AI_CATALOG)
if (hasDshPackages()) registerDshResolver()
const e2eTest = (name, fn) => test(name, { skip: available ? false : 'DSH packages or pi-ai catalog not available' }, fn)

const GO_MODEL = 'deepseek-v4.1-flash'
const GO_SELECTION = { provider: 'opencode-go', model: GO_MODEL, reasoningEffort: 'high' }
const GO_OPENAI_ENDPOINT = 'https://opencode.ai/inference/go/openai/v1'
const GO_ANTHROPIC_ENDPOINT = 'https://opencode.ai/inference/go/anthropic'

async function setupGoHost() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-claude-go-e2e-'))
  const previousNodeModules = process.env.DSH_NODE_MODULES
  process.env.DSH_NODE_MODULES = resolveDshNodeModules()
  const host = await createTestHost()
  const restoreEnv = () => {
    if (previousNodeModules === undefined) delete process.env.DSH_NODE_MODULES
    else process.env.DSH_NODE_MODULES = previousNodeModules
  }
  try {
    const sdk = createFakeClaudeSdk()
    host.ctx.llm.registerConfigurableProviders([{
      provider: 'opencode-go', displayName: 'OpenCode Go',
      settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'opencode-go'],
    }])
    host.ctx.provide('agentDefaultModel', { currentSelection: () => ({ ...GO_SELECTION }) })
    // No baseURL override: the real pi-ai catalog supplies the per-model
    // opencode-go OpenAI route, exactly like the user's production profile.
    host.ctx.provide('settings', {
      describe: () => [{
        ns: 'llm-pi-ai', revision: 1,
        value: { providers: { 'opencode-go': { apiKeyEnv: 'OPENCODE_GO_API_KEY' } } },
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
      reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }, { id: 'max', name: 'Max' }] },
    })
    host.ctx.llm.registerAdapter(['opencode-go'], goAdapter)
    let uiHandler
    host.ctx.provide('webServer', { register(options) { uiHandler = options.handler; return () => {} } })
    const mounted = await host.mountPlugin({
      claude: { sdk },
      management: { stateFile: path.join(root, 'runtimes.json'), autoDetectOnStart: false, console: { enabled: false } },
    })
    assert.equal(mounted.error, undefined)
    return {
      host, sdk, uiHandler, root,
      dock: host.ctx.get('agentRuntimeDock'),
      manager: host.ctx.get('agentRuntimeManagement'),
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
    agentOptions: { ...GO_SELECTION },
  })
  assert.equal(created.driverId, 'native')
}

e2eTest('1.5.0 E2E: opencode-go/deepseek-v4.1-flash rebinds to Claude via the Go Anthropic gateway and completes a turn', async () => {
  let ctx
  try {
    ctx = await setupGoHost()
    const { host, sdk, dock, manager, uiHandler } = ctx
    const sessionId = 'sess-claude-go-e2e'
    await createDefaultBlankSession(host, sessionId)
    host.sessionEvents.length = 0

    const switched = await postSessionDriver(uiHandler, sessionId, 'claude')
    assert.equal(switched.status, 200, JSON.stringify(switched.body))
    assert.equal(switched.body.session.effectiveDriver, 'claude')
    assert.equal(dock.getBinding(sessionId), 'claude')
    assert.ok(dock.liveHandles.has(sessionId))
    assert.equal(JSON.stringify(switched.body).includes(FAKE_SECRET), false)

    // The DSH binding keeps the DSH-resolved model snapshot (OpenAI route for
    // this Chat-Completions-native model); only Claude's launch view is mapped.
    const binding = await manager.getModelBinding(sessionId)
    assert.equal(binding.driverId, 'claude')
    assert.equal(binding.runtimeId, 'claude-code')
    assert.equal(binding.model.providerId, 'opencode-go')
    assert.equal(binding.model.modelId, GO_MODEL)
    assert.equal(binding.model.endpoint, GO_OPENAI_ENDPOINT)
    assert.equal(binding.model.metadata.protocol, 'openai-completions')
    assert.equal(binding.model.parameters.reasoningEffort, 'high')
    assert.equal(binding.model.credentials.secretRef, 'OPENCODE_GO_API_KEY')

    const agent = host.ctx.agents.get(sessionId)
    assert.ok(agent, 'rebind must publish the Claude agent')
    agent.followup(host.userMessage('1_5_CLAUDE_GO_E2E'))
    await agent.whenIdle()
    assert.deepEqual(host.agentErrors, [])
    assert.equal(sdk.calls.length, 1)
    const call = sdk.calls[0]
    assert.equal(call.model, GO_MODEL)
    assert.equal(call.options.effort, 'high')
    assert.equal(call.options.env.ANTHROPIC_BASE_URL, GO_ANTHROPIC_ENDPOINT)
    assert.equal(call.options.env.ANTHROPIC_AUTH_TOKEN, FAKE_SECRET)
    assert.equal(call.options.env.ANTHROPIC_API_KEY, undefined)
    assert.equal(call.options.env.ANTHROPIC_MODEL, GO_MODEL)
    assert.equal(call.options.env.ANTHROPIC_DEFAULT_HAIKU_MODEL, GO_MODEL)
    assert.equal(call.options.env.ANTHROPIC_DEFAULT_SONNET_MODEL, GO_MODEL)
    assert.equal(call.options.env.ANTHROPIC_DEFAULT_OPUS_MODEL, GO_MODEL)
    assert.equal(call.options.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS, '16384')
    const events = agent.session.snapshotEvents()
    assert.ok(events.some((event) => event.type === 'turn/end' && event.data?.reason?.kind === 'completed'))

    // Default resume keeps the bound snapshot and still passes Claude's
    // compatibility check and credential-refresh identity comparison.
    const resumed = await manager.resolveModelForSession({
      sessionId, runtimeId: 'claude-code', driverId: 'claude', mode: 'resume', selection: { ...GO_SELECTION },
    })
    assert.equal(resumed.binding.driverId, 'claude')
    assert.equal(resumed.binding.model.endpoint, GO_OPENAI_ENDPOINT)
    assert.equal(resumed.compatibility.compatible, true, JSON.stringify(resumed.compatibility))
    assert.equal(resumed.switched, false)

  } finally {
    if (ctx) await ctx.cleanup()
  }
})

e2eTest('1.5.0 E2E: blank opencode-go session round-trips claude -> native and native model selection updates', async () => {
  let ctx
  try {
    ctx = await setupGoHost()
    const { host, dock, uiHandler } = ctx
    const sessionId = 'sess-claude-go-roundtrip'
    await createDefaultBlankSession(host, sessionId)
    host.sessionEvents.length = 0

    const toClaude = await postSessionDriver(uiHandler, sessionId, 'claude')
    assert.equal(toClaude.status, 200, JSON.stringify(toClaude.body))
    assert.equal(toClaude.body.session.effectiveDriver, 'claude')
    assert.equal(dock.getBinding(sessionId), 'claude')

    const back = await postSessionDriver(uiHandler, sessionId, 'native')
    assert.equal(back.status, 200, JSON.stringify(back.body))
    assert.equal(back.body.session.effectiveDriver, 'native')
    assert.equal(dock.getBinding(sessionId), 'native')

    // Host-side selection after the round-trip: the native model controller
    // updates and records model/selection (the DSH client picker is rebuilt by
    // the client reload workaround after a driver change).
    const native = host.ctx.agents.get(sessionId)
    assert.ok(native)
    native.model.select({ provider: 'opencode-go', model: GO_MODEL })
    assert.equal(native.model.current()?.provider, 'opencode-go')
    assert.equal(native.model.current()?.model, GO_MODEL)
    const selections = native.session.snapshotEvents().filter((event) => event.type === 'model/selection')
    assert.deepEqual(selections.at(-1)?.data, { provider: 'opencode-go', model: GO_MODEL })
    const projections = host.ctx.sessionProjections.getProjections(native.session, ['modelSelection'])
    assert.equal(projections.values.modelSelection.next.provider, 'opencode-go')
    assert.equal(projections.values.modelSelection.next.model, GO_MODEL)
  } finally {
    if (ctx) await ctx.cleanup()
  }
})
