/**
 * M1-B/C smoke experiment: real DSH 0.3 host + the production plugin entry and
 * Native Driver, without a real model (local PingAdapter).
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { hasDshPackages, registerDshResolver, dshPackagesDir } from '../../test-support/dsh.mjs'

if (!hasDshPackages()) {
  console.error('DSH 0.3 packages not found; set DSH_NODE_MODULES')
  process.exit(2)
}
registerDshResolver()
const mod = (name) => import(pathToFileURL(path.join(dshPackagesDir(), name, 'lib', 'index.js')).href)

const { Context } = await mod('cordis')
const { default: LlmRuntime, LlmAdapter, createUserMessage } = await mod('dsh-llm')
const { default: PersistedSessionDataService } = await mod('dsh-session-data-persisted')
const { default: SessionProjectionRegistry } = await mod('dsh-session-projection')
const { default: SessionStore } = await mod('dsh-session-store')
const { default: AgentRegistry } = await mod('dsh-agent')
const { default: SystemPrompt } = await mod('dsh-system-prompt')
const { default: ToolsService } = await mod('dsh-tools')
const jsonl = await mod('dsh-session-persistence-jsonl')
const ToolRegistryNative = await mod('dsh-tool-registry-native')
const { SESSION_LINK_RECORD_TYPE, sessionLinkFromEvents } = await import('../../src/link.mjs')

function userMessage(text) {
  return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
}
function pingChunks(text) {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    ...Array.from(text, (c) => ({ type: 'text-delta', index: 0, text: c })),
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'usage', usage: { inputTokens: 0, outputTokens: text.length } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}
class PingAdapter extends LlmAdapter {
  constructor(calls) { super(); this.calls = calls }
  async *stream(options) {
    this.calls.push({ provider: options.provider, model: options.model, messages: options.messages.length })
    for (const chunk of pingChunks('pong')) {
      if (options.signal?.aborted) return
      yield chunk
    }
  }
}

const ctx = new Context()
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-m1b-'))
const sessionRoot = path.join(root, 'sessions')
const llmCalls = []
const services = [
  ['LlmRuntime', LlmRuntime, undefined],
  ['PersistedSessionDataService', PersistedSessionDataService, undefined],
  ['SessionProjectionRegistry', SessionProjectionRegistry, undefined],
  ['SessionStore', SessionStore, undefined],
  ['AgentRegistry', AgentRegistry, undefined],
  ['SystemPrompt', SystemPrompt, { personaPrefix: '' }],
  ['ToolsService', ToolsService, undefined],
  ['tool-registry-native', ToolRegistryNative, undefined],
  ['session-persistence-jsonl', jsonl, { root: sessionRoot, compression: 'none' }],
]
const fibers = {}
for (const [name, plugin, config] of services) {
  const fiber = config === undefined ? ctx.plugin(plugin) : ctx.plugin(plugin, config)
  await fiber
  fibers[name] = fiber
}
ctx.llm.registerAdapter(['m1-ping'], new PingAdapter(llmCalls))

const checks = []
const check = (id, ok, detail) => { checks.push({ id, ok: Boolean(ok), detail }); console.log(`${ok ? 'ok  ' : 'FAIL'} ${id}`, ok ? '' : JSON.stringify(detail)) }

const dockModule = await import('../../src/index.mjs')
const dockFiber = ctx.plugin(dockModule, { maxParallelToolCalls: 1 })
await dockFiber
console.log('dock fiber state', dockFiber.state)
const dock = ctx.get('agentRuntimeDock')
check('dock.service-provided', Boolean(dock))
check('dock.factory-attached', dock?.factoryAttached === true)
check('dock.default-driver', dock?.getDefaultDriver() === 'native', dock?.getDefaultDriver())
check('dock.driver-registered', dock?.getDriver('native') !== undefined)
check('root-agentLoop-hidden', !ctx.get('agentLoop'))
check('dock.effects', true, dockFiber.getEffects?.().map((e) => e.label))

const handle = await ctx.agents.create({
  sessionId: 'sess-plugin-1',
  meta: { cwd: root },
  agentOptions: { provider: 'm1-ping', model: 'ping' },
})
console.log('created', handle.agent.id, 'driverId', handle.driverId, 'link', handle.link)
check('handle.driverId', handle.driverId === 'native')
check('handle.link', handle.link?.nativeSessionId === 'sess-plugin-1' && handle.link?.driverId === 'native')
const events = handle.agent.session.snapshotEvents()
const linkEvent = events.find((e) => e.type === SESSION_LINK_RECORD_TYPE)
check('session-link-record-appended', Boolean(linkEvent) && linkEvent.ignorable === true, events.map((e) => e.type))
check('session-link-readable', sessionLinkFromEvents(events)?.driverId === 'native')
handle.agent.followup(userMessage('hello'))
await handle.agent.whenIdle()
const assistant = handle.agent.session.snapshotEvents().find((e) => e.type === 'assistant/message')
check('turn-completed-pong', assistant?.data?.message?.content?.find((b) => b.type === 'text')?.text === 'pong')
check('llm-called-once', llmCalls.length === 1, llmCalls)
await handle.dispose()
check('registry-empty-after-dispose', ctx.agents.list().length === 0)

// Resume through the plugin (link read from persisted log).
const resumed = await ctx.agents.resume({ resumeSessionId: 'sess-plugin-1', agentOptions: { provider: 'm1-ping', model: 'ping' } })
console.log('resumed', resumed.agent.id, resumed.link?.bindingMode, resumed.agent.session.snapshotEvents().map((e) => e.type))
check('resume-via-plugin', ctx.agents.get('sess-plugin-1') === resumed.agent)
check('resume-history', resumed.agent.session.snapshotEvents().some((e) => e.type === 'assistant/message'))
await resumed.dispose()

// Unload and verify no residual; reload and resume again.
await dockFiber.dispose()
console.log('after dispose: factory?', !ctx.get('agentRuntimeDock'), 'loop?', !ctx.get('agentLoop'))
let noFactory
try { await ctx.agents.create({ sessionId: 'x', agentOptions: { provider: 'm1-ping', model: 'ping' } }) } catch (e) { noFactory = e }
check('unload.no-factory', /no agent factory registered/i.test(String(noFactory?.message)), noFactory?.message)
check('unload.service-gone', !ctx.get('agentRuntimeDock'))
check('unload.agentLoop-gone', !ctx.get('agentLoop'))

const dockFiber2 = ctx.plugin(dockModule, { maxParallelToolCalls: 1 })
await dockFiber2
const resumed2 = await ctx.agents.resume({ resumeSessionId: 'sess-plugin-1', agentOptions: { provider: 'm1-ping', model: 'ping' } })
check('reload-resume', resumed2.agent.id === 'sess-plugin-1' && resumed2.link.driverId === 'native')
await resumed2.dispose()
await dockFiber2.dispose()
check('reload-unload-clean', !ctx.get('agentRuntimeDock') && !ctx.get('agentLoop') && ctx.agents.list().length === 0)

await ctx.fiber.dispose().catch(() => {})
fs.rmSync(root, { recursive: true, force: true })
const failed = checks.filter((c) => !c.ok)
console.log(`TOTAL checks ${checks.length - failed.length}/${checks.length}`)
process.exitCode = failed.length === 0 ? 0 : 1
