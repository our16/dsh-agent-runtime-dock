import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { hasDshPackages, registerDshResolver } from '../../test-support/dsh.mjs'

if (hasDshPackages()) registerDshResolver()
const { createTestHost } = await import('../../test-support/l1-host.mjs')
const { validateDriverManifest } = await import('../../src/protocol.mjs')
const dshTools = hasDshPackages() ? await import('@deepseek-ai/dsh-tools') : undefined

const available = hasDshPackages()
const dshTest = (name, fn) => test(name, { skip: available ? false : 'DSH packages not available' }, fn)
const FAKE_AGENT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../test-support/fake-acp-agent.mjs')

function eventsOf(agent, type) {
  return agent.session.snapshotEvents().filter((event) => event.type === type)
}
function assistantText(agent) {
  return eventsOf(agent, 'assistant/message')
    .map((event) => event.data.message.content.filter((block) => block.type === 'text').map((block) => block.text).join(''))
    .join('')
}
async function waitFor(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  return predicate()
}

async function setupHost(extra = {}, coreOverrides = {}) {
  const host = await createTestHost()
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-acp-test-'))
  const mounted = await host.mountPlugin({
    acp: {
      cores: [{
        id: 'acp.test',
        displayName: 'Fake ACP',
        command: process.execPath,
        args: [FAKE_AGENT],
        subagent: { enabled: false },
        ...coreOverrides,
      }],
    },
    management: {
      stateFile: path.join(root, 'runtimes.json'),
      autoDetectOnStart: false,
      console: { enabled: false },
    },
    ...extra,
  })
  assert.equal(mounted.error, undefined, String(mounted.error?.stack ?? mounted.error))
  const dock = host.ctx.get('agentRuntimeDock')
  return { host, dock, root }
}

async function createSession(host, dock, id, agentOptions = { provider: 'm1-ping', model: 'ping' }) {
  dock.selectDriver(id, 'acp.test')
  return host.ctx.agents.create({
    sessionId: id,
    meta: { cwd: host.root },
    agentOptions,
  })
}

dshTest('ACP driver registers as a selectable L1 Core and runs a text turn', async () => {
  const { host, dock } = await setupHost()
  try {
    const driver = dock.getDriver('acp.test')
    assert.ok(driver)
    assert.deepEqual(validateDriverManifest(driver.manifest), [])
    assert.equal(driver.manifest.runtime.kind, 'acp')
    const handle = await createSession(host, dock, 'sess-acp-text')
    assert.equal(handle.link.driverId, 'acp.test')
    assert.equal(handle.link.runtimeKind, 'acp')
    assert.match(handle.link.nativeSessionId, /^acp-session-/)
    handle.agent.followup(host.userMessage('hello'))
    await handle.agent.whenIdle()
    assert.equal(assistantText(handle.agent), 'Hello world')
    const ends = eventsOf(handle.agent, 'turn/end')
    assert.equal(ends.length, 1)
    assert.equal(ends[0].data.reason.kind, 'completed')
    assert.deepEqual(host.agentErrors, [])
  } finally {
    await host.dispose()
  }
})

dshTest('ACP driver projects native tool_call lifecycle into DSH tool events', async () => {
  const { host, dock } = await setupHost()
  try {
    const handle = await createSession(host, dock, 'sess-acp-tool')
    handle.agent.followup(host.userMessage('tool please'))
    await handle.agent.whenIdle()
    assert.equal(assistantText(handle.agent), 'Hello world')
    const calls = eventsOf(handle.agent, 'tool/call')
    const results = eventsOf(handle.agent, 'tool/result')
    assert.equal(calls.length, 1)
    assert.equal(results.length, 1)
    assert.equal(calls[0].data.name, 'read_file')
    const message = eventsOf(handle.agent, 'assistant/message')[0]
    assert.ok(message.data.message.content.some((block) => block.type === 'tool-call' && block.id === 'tool-1'))
  } finally {
    await host.dispose()
  }
})

dshTest('ACP permission requests use DSH ApprovalService and return the selected option', async () => {
  const { host, dock } = await setupHost()
  try {
    const approvals = []
    host.ctx.on('approval/request', async (request) => {
      approvals.push(request)
      return 'allowed-once'
    })
    const handle = await createSession(host, dock, 'sess-acp-permission')
    handle.agent.followup(host.userMessage('permission please'))
    await handle.agent.whenIdle()
    assert.equal(approvals.length, 1)
    assert.equal(approvals[0].toolName, 'write_file')
    assert.match(assistantText(handle.agent), /permission=selected:allow-once/)
    assert.ok(eventsOf(handle.agent, 'approval/asked').length >= 1)
    assert.ok(eventsOf(handle.agent, 'approval/decided').length >= 1)
    assert.deepEqual(host.agentErrors, [])
  } finally {
    await host.dispose()
  }
})

dshTest('ACP cancel sends session/cancel and closes the DSH turn as aborted', async () => {
  const { host, dock } = await setupHost()
  try {
    const handle = await createSession(host, dock, 'sess-acp-cancel')
    handle.agent.followup(host.userMessage('cancel please'))
    assert.equal(await waitFor(() => handle.runtime.activeTurnId !== null), true)
    await new Promise((resolve) => setTimeout(resolve, 30))
    handle.agent.cancel({ kind: 'user' })
    await handle.agent.whenIdle()
    const ends = eventsOf(handle.agent, 'turn/end')
    assert.equal(ends.length, 1)
    assert.equal(ends[0].data.reason.kind, 'aborted')
    assert.deepEqual(host.agentErrors, [])
  } finally {
    await host.dispose()
  }
})

dshTest('ACP native resume restores the persisted link and continues turn numbering', async () => {
  const { host, dock } = await setupHost()
  let handle
  let resumed
  try {
    handle = await createSession(host, dock, 'sess-acp-resume')
    const nativeSessionId = handle.link.nativeSessionId
    handle.agent.followup(host.userMessage('first'))
    await handle.agent.whenIdle()
    assert.equal(eventsOf(handle.agent, 'assistant/message').length, 1)
    await handle.dispose()
    handle = undefined
    resumed = await dock.resume(host.ctx, { resumeSessionId: 'sess-acp-resume' })
    assert.equal(resumed.link.nativeSessionId, nativeSessionId)
    assert.equal(resumed.link.driverId, 'acp.test')
    assert.equal(eventsOf(resumed.agent, 'assistant/message').length, 1)
    resumed.agent.followup(host.userMessage('second'))
    await resumed.agent.whenIdle()
    assert.equal(eventsOf(resumed.agent, 'assistant/message').length, 2)
    assert.deepEqual(eventsOf(resumed.agent, 'turn/start').map((event) => event.data.turn), [1, 2])
    assert.deepEqual(host.agentErrors, [])
  } finally {
    await resumed?.dispose?.().catch(() => {})
    await handle?.dispose?.().catch(() => {})
    await host.dispose()
  }
})


dshTest('ACP Host Tool Bridge exposes DSH tools through MCP and executes through ctx.tools.execute', async () => {
  const { host, dock } = await setupHost()
  let unregister
  try {
    const calls = []
    const definition = dshTools.defineTool({
      name: 'acp_echo',
      description: 'ACP host tool echo',
      parameters: { text: { type: 'string' } },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args, value) => [{ type: 'text', text: 'ECHO:' + value.echo }],
      },
      isConcurrencySafe: () => true,
      execute: async (args, exec) => {
        calls.push({ args, agent: exec.agent, callId: exec.callId })
        return { echo: args?.text ?? '' }
      },
    })
    unregister = host.ctx.tools.register(definition)
    host.ctx.on('approval/request', async () => 'allowed-once')
    const handle = await createSession(host, dock, 'sess-acp-hosttool')
    handle.agent.followup(host.userMessage('hosttool please'))
    await handle.agent.whenIdle()
    assert.match(assistantText(handle.agent), /hosttool=ECHO:HOST_TOOL/)
    assert.equal(calls.length, 1)
    assert.deepEqual(calls[0].args, { text: 'HOST_TOOL' })
    assert.equal(calls[0].agent, handle.agent)
    assert.match(calls[0].callId, /^hostcall_/)
    assert.deepEqual(host.agentErrors, [])
  } finally {
    try { unregister?.() } catch { /* ignore */ }
    await host.dispose()
  }
})

dshTest('ACP elicitation form maps to DSH UserQuestions and returns the accepted content', async () => {
  const { host, dock } = await setupHost()
  try {
    const asked = []
    host.ctx.provide('userQuestions', {
      async ask(payload) {
        asked.push(payload)
        return {
          answers: payload.questions.map((question) => ({
            id: question.id,
            selected: [question.id === 'confirmed' ? 'true' : 'yes'],
          })),
        }
      },
    })
    const handle = await createSession(host, dock, 'sess-acp-question')
    handle.agent.followup(host.userMessage('question please'))
    await handle.agent.whenIdle()
    assert.equal(asked.length, 1)
    assert.deepEqual(asked[0].questions.map((question) => question.id), ['answer', 'confirmed'])
    assert.match(assistantText(handle.agent), /question=accept:yes:true/)
    assert.deepEqual(host.agentErrors, [])
  } finally {
    await host.dispose()
  }
})


dshTest('ACP applies model selection and Core config options before the next prompt', async () => {
  const { host, dock } = await setupHost({}, {
    configOptions: { flavor: 'spicy' },
    models: { mapping: { 'm1-ping/ping': 'ping' } },
  })
  try {
    const handle = await createSession(host, dock, 'sess-acp-model-config')
    handle.agent.followup(host.userMessage('modelinfo configinfo'))
    await handle.agent.whenIdle()
    assert.match(assistantText(handle.agent), /model=ping/)
    assert.match(assistantText(handle.agent), /config=spicy/)
    assert.deepEqual(host.agentErrors, [])
  } finally {
    await host.dispose()
  }
})


dshTest('ACP redacts configured secret env values from projected messages and audit records', async () => {
  const { host, dock } = await setupHost({}, { env: { ACP_TEST_SECRET: 'supersecret-abc-123' } })
  try {
    const handle = await createSession(host, dock, 'sess-acp-secret')
    handle.agent.followup(host.userMessage('secret please'))
    await handle.agent.whenIdle()
    assert.match(assistantText(handle.agent), /secret=\[REDACTED\]/)
    const serialized = JSON.stringify(handle.agent.session.snapshotEvents())
    assert.equal(serialized.includes('supersecret-abc-123'), false)
    assert.deepEqual(host.agentErrors, [])
  } finally {
    await host.dispose()
  }
})


dshTest('ACP steer queues a next-step prompt inside the same DSH turn and commits both steps', async () => {
  const { host, dock } = await setupHost()
  try {
    const handle = await createSession(host, dock, 'sess-acp-steer')
    handle.agent.followup(host.userMessage('slow first'))
    assert.equal(await waitFor(() => handle.runtime.activeTurnId !== null), true)
    await handle.agent.steer(host.userMessage('steered second'))
    await handle.agent.whenIdle()
    const assistant = eventsOf(handle.agent, 'assistant/message')
    assert.equal(assistant.length, 2)
    assert.equal(assistantText(handle.agent), 'Hello worldHello world')
    assert.equal(eventsOf(handle.agent, 'user/message').length, 2)
    assert.equal(eventsOf(handle.agent, 'turn/end').length, 1)
    assert.equal(eventsOf(handle.agent, 'turn/end')[0].data.reason.kind, 'completed')
    assert.deepEqual(host.agentErrors, [])
  } finally {
    await host.dispose()
  }
})


dshTest('ACP inject delivers next-step context within the active DSH turn without waking a new turn', async () => {
  const { host, dock } = await setupHost()
  try {
    const handle = await createSession(host, dock, 'sess-acp-inject')
    handle.agent.followup(host.userMessage('slow inject first'))
    assert.equal(await waitFor(() => handle.runtime.activeTurnId !== null), true)
    await handle.agent.inject(host.userMessage('injected context'))
    await handle.agent.whenIdle()
    const assistant = eventsOf(handle.agent, 'assistant/message')
    assert.equal(assistant.length, 2)
    assert.equal(assistantText(handle.agent), 'Hello worldHello world')
    assert.equal(eventsOf(handle.agent, 'user/message').length, 2)
    assert.equal(eventsOf(handle.agent, 'turn/end').length, 1)
    assert.equal(eventsOf(handle.agent, 'turn/end')[0].data.reason.kind, 'completed')
    assert.deepEqual(host.agentErrors, [])
  } finally {
    await host.dispose()
  }
})


dshTest('ACP maps DSH reasoning effort to the configured ACP session config option', async () => {
  const { host, dock } = await setupHost({}, { models: { effortConfigId: 'reasoning_effort' } })
  try {
    const handle = await createSession(host, dock, 'sess-acp-effort', {
      provider: 'm1-ping', model: 'ping', reasoningEffort: 'high',
    })
    handle.agent.followup(host.userMessage('effortinfo'))
    await handle.agent.whenIdle()
    assert.match(assistantText(handle.agent), /effort=high/)
    assert.deepEqual(host.agentErrors, [])
  } finally {
    await host.dispose()
  }
})


dshTest('ACP v1 client filesystem and terminal callbacks are approval-gated and effective', async () => {
  const { host, dock } = await setupHost()
  try {
    host.ctx.on('approval/request', async () => 'allowed-once')
    const input = path.join(host.root, 'client-input.txt')
    fs.writeFileSync(input, 'client file body', 'utf8')
    const handle = await createSession(host, dock, 'sess-acp-client-services')
    handle.agent.followup(host.userMessage('clientfs ' + input))
    await handle.agent.whenIdle()
    assert.match(assistantText(handle.agent), /read=client file body/)
    assert.equal(fs.readFileSync(input + '.out', 'utf8'), 'written by acp')
    handle.agent.followup(host.userMessage('terminal ' + host.root))
    await handle.agent.whenIdle()
    assert.match(assistantText(handle.agent), /terminal=TERM_OK:0/)
    assert.deepEqual(host.agentErrors, [])
  } finally {
    await host.dispose()
  }
})


dshTest('ACP extension plugins contribute adapter lifecycle hooks (partial extension capability)', async () => {
  const calls = []
  const { host, dock } = await setupHost({}, {
    plugins: [{
      name: 'test-plugin',
      hooks: { beforeTurn: (payload) => { calls.push(payload.turn) } },
    }],
  })
  try {
    const handle = await createSession(host, dock, 'sess-acp-hook')
    handle.agent.followup(host.userMessage('hello'))
    await handle.agent.whenIdle()
    assert.deepEqual(calls, [1])
    assert.deepEqual(host.agentErrors, [])
  } finally {
    await host.dispose()
  }
})
