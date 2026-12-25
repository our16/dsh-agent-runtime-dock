import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { hasDshPackages, registerDshResolver } from '../../test-support/dsh.mjs'

if (hasDshPackages()) registerDshResolver()

const { createTestHost } = await import('../../test-support/l1-host.mjs')
const { createFakeClaudeSdk, installClaudeTestModelServices } = await import('../../test-support/claude.mjs')
const dshTools = await import('@deepseek-ai/dsh-tools')

const available = hasDshPackages()
const dshTest = (name, fn) => test(name, { skip: available ? false : 'DSH packages not available' }, fn)
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function setupHost(fakeOptions = {}, pluginOptions = {}) {
  const host = await createTestHost()
  await installClaudeTestModelServices(host)
  const sdk = createFakeClaudeSdk(fakeOptions)
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-m4-l21-p31-'))
  const mounted = await host.mountPlugin({
    claude: {
      sdk,
      ...(pluginOptions.approvalTimeoutMs === undefined ? {} : { approvalTimeoutMs: pluginOptions.approvalTimeoutMs }),
      ...(pluginOptions.executionTimeoutMs === undefined ? {} : { executionTimeoutMs: pluginOptions.executionTimeoutMs }),
    },
    management: { stateFile: path.join(root, 'runtimes.json'), autoDetectOnStart: false, console: { enabled: false } },
  })
  assert.equal(mounted.error, undefined)
  const dock = host.ctx.get('agentRuntimeDock')
  return { host, dock, sdk, root }
}

async function createSession(host, dock, id) {
  dock.selectDriver(id, 'claude')
  return host.ctx.agents.create({
    sessionId: id,
    meta: { cwd: host.root },
    agentOptions: { provider: 'm1-ping', model: 'ping' },
  })
}

function defineHostTool(name) {
  return dshTools.defineTool({
    name,
    description: 'P3.1 ' + name,
    parameters: { text: { type: 'string' } },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: async (args) => ({ ok: true, echo: args?.text ?? '' }),
  })
}

function eventsOf(agent, type) {
  return agent.session.snapshotEvents().filter((event) => event.type === type)
}

async function waitFor(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await sleep(10)
  }
  return predicate()
}

dshTest('L2.1 P3.1 session: each turn gets a fresh snapshot/bridge and disposes before turn end', async () => {
  let handle
  const observed = []
  const { host, dock } = await setupHost({
    onCall: async (call) => {
      const hostTurn = handle.runtime.ctx.hostToolTurn
      observed.push({
        turn: handle.runtime.snapshot().activeTurnId,
        hostTurn,
        snapshot: hostTurn?.snapshot() ?? null,
      })
      call.pushInit()
      call.pushResult({ result: 'OK' })
      call.end()
    },
  })
  let unregFirst; let unregSecond
  try {
    unregFirst = host.ctx.tools.register(defineHostTool('p31_first'))
    handle = await createSession(host, dock, 'p31-refresh')
    handle.agent.followup(host.userMessage('first'))
    await handle.agent.whenIdle()
    assert.equal(observed.length, 1)
    assert.equal(observed[0].snapshot.state, 'ready')
    assert.equal(observed[0].snapshot.active, true)
    assert.deepEqual(observed[0].snapshot.snapshot.tools.map((tool) => tool.name), ['p31_first'])
    assert.equal(observed[0].snapshot.turn, 1)
    let runtimeSnap = handle.runtime.snapshot()
    assert.equal(runtimeSnap.hostTools.state, 'disposed')
    assert.equal(runtimeSnap.hostTools.active, false)
    assert.equal(runtimeSnap.hostTools.snapshot.count, 1)
    assert.equal(handle.runtime.ctx.hostToolTurn, undefined)
    assert.deepEqual(eventsOf(handle.agent, 'turn/end').map((event) => event.data.reason), [{ kind: 'completed' }])

    unregFirst()
    unregFirst = undefined
    unregSecond = host.ctx.tools.register(defineHostTool('p31_second'))
    handle.agent.followup(host.userMessage('second'))
    await handle.agent.whenIdle()
    assert.equal(observed.length, 2)
    assert.notEqual(observed[1].hostTurn, observed[0].hostTurn, 'each turn must create its own bridge instance')
    assert.equal(observed[1].snapshot.turn, 2)
    assert.deepEqual(observed[1].snapshot.snapshot.tools.map((tool) => tool.name), ['p31_second'])
    assert.notEqual(observed[1].snapshot.snapshot.digest, observed[0].snapshot.snapshot.digest)
    runtimeSnap = handle.runtime.snapshot()
    assert.equal(runtimeSnap.hostTools.state, 'disposed')
    assert.equal(runtimeSnap.hostTools.turn, 2)
    assert.deepEqual(runtimeSnap.hostTools.snapshot.tools.map((tool) => tool.name), ['p31_second'])
    assert.equal(handle.runtime.ctx.hostToolTurn, undefined)
    assert.equal(eventsOf(handle.agent, 'turn/end').length, 2)
  } finally {
    try { unregFirst?.() } catch { /* ignore */ }
    try { unregSecond?.() } catch { /* ignore */ }
    await handle?.dispose?.().catch(() => {})
    await host.dispose()
  }
})

dshTest('L2.1 P3.1 session: empty tool snapshot runs normally without MCP server', async () => {
  const { host, dock, sdk } = await setupHost()
  let handle
  try {
    handle = await createSession(host, dock, 'p31-empty')
    assert.equal(host.ctx.tools.getAll(handle.agent).length, 0)
    handle.agent.followup(host.userMessage('empty tools'))
    await handle.agent.whenIdle()
    assert.equal(sdk.calls.length, 1)
    const hostTools = handle.runtime.snapshot().hostTools
    assert.equal(hostTools.state, 'disposed')
    assert.equal(hostTools.snapshot.count, 0)
    assert.equal(hostTools.snapshot.tools.length, 0)
    assert.equal(hostTools.stats.failedStarts, 0)
    assert.deepEqual(eventsOf(handle.agent, 'turn/end').map((event) => event.data.reason), [{ kind: 'completed' }])
  } finally {
    await handle?.dispose?.().catch(() => {})
    await host.dispose()
  }
})

dshTest('L2.1 P3.1 session: interrupt / cancel / timeout / query error / bridge start failure all dispose the bridge', async () => {
  // interrupt
  {
    const { host, dock, sdk } = await setupHost({ autoRespond: false })
    let handle
    try {
      handle = await createSession(host, dock, 'p31-interrupt')
      handle.agent.followup(host.userMessage('interrupt'))
      assert.equal(await waitFor(() => sdk.calls.length === 1 && handle.runtime.snapshot().hostTools?.state === 'ready'), true)
      await handle.runtime.interrupt()
      await handle.agent.whenIdle()
      const snap = handle.runtime.snapshot()
      assert.equal(snap.hostTools.state, 'disposed')
      assert.equal(snap.hostTools.active, false)
      assert.equal(handle.runtime.ctx.hostToolTurn, undefined)
      assert.deepEqual(eventsOf(handle.agent, 'turn/end').map((event) => event.data.reason), [{ kind: 'aborted', reason: { kind: 'user' } }])
    } finally {
      await handle?.dispose?.().catch(() => {})
      await host.dispose()
    }
  }

  // cancel
  {
    const { host, dock, sdk } = await setupHost({ autoRespond: false })
    let handle
    try {
      handle = await createSession(host, dock, 'p31-cancel')
      handle.agent.followup(host.userMessage('cancel'))
      assert.equal(await waitFor(() => sdk.calls.length === 1 && handle.runtime.snapshot().hostTools?.state === 'ready'), true)
      await handle.runtime.cancel({ kind: 'user' })
      await handle.agent.whenIdle()
      const snap = handle.runtime.snapshot()
      assert.equal(snap.hostTools.state, 'disposed')
      assert.equal(handle.runtime.ctx.hostToolTurn, undefined)
      assert.deepEqual(eventsOf(handle.agent, 'turn/end').map((event) => event.data.reason), [{ kind: 'aborted', reason: { kind: 'user' } }])
    } finally {
      await handle?.dispose?.().catch(() => {})
      await host.dispose()
    }
  }

  // execution timeout
  {
    const { host, dock, sdk } = await setupHost({ autoRespond: false }, { executionTimeoutMs: 40 })
    let handle
    try {
      handle = await createSession(host, dock, 'p31-timeout')
      handle.agent.followup(host.userMessage('timeout'))
      assert.equal(await waitFor(() => sdk.calls.length === 1), true)
      assert.equal(await waitFor(() => eventsOf(handle.agent, 'turn/end').length === 1 && handle.runtime.snapshot().hostTools?.state === 'disposed'), true)
      await handle.agent.whenIdle()
      const snap = handle.runtime.snapshot()
      assert.equal(snap.hostTools.state, 'disposed')
      assert.equal(handle.runtime.ctx.hostToolTurn, undefined)
      assert.equal(eventsOf(handle.agent, 'turn/end')[0].data.reason.kind, 'error')
    } finally {
      await handle?.dispose?.().catch(() => {})
      await host.dispose()
    }
  }

  // SDK query error
  {
    const { host, dock } = await setupHost({
      onCall: async (call) => { call.fail(new Error('P31 SDK stream exploded')) },
    })
    let handle
    try {
      handle = await createSession(host, dock, 'p31-query-error')
      handle.agent.followup(host.userMessage('query error'))
      await handle.agent.whenIdle()
      const snap = handle.runtime.snapshot()
      assert.equal(snap.hostTools.state, 'disposed')
      assert.equal(handle.runtime.ctx.hostToolTurn, undefined)
      assert.equal(eventsOf(handle.agent, 'turn/end')[0].data.reason.kind, 'error')
    } finally {
      await handle?.dispose?.().catch(() => {})
      await host.dispose()
    }
  }

  // bridge start failure (non-empty snapshot + failing createSdkMcpServer)
  {
    const { host, dock, sdk } = await setupHost({
      createSdkMcpServer: () => { throw new Error('P31 createSdkMcpServer failed') },
    })
    let handle; let unreg
    try {
      unreg = host.ctx.tools.register(defineHostTool('p31_start_fail'))
      handle = await createSession(host, dock, 'p31-start-fail')
      handle.agent.followup(host.userMessage('start failure'))
      await handle.agent.whenIdle()
      assert.equal(sdk.calls.length, 0, 'query must not start when the host tool bridge fails to start')
      const snap = handle.runtime.snapshot()
      assert.equal(snap.hostTools.state, 'disposed')
      assert.equal(snap.hostTools.lastError.stage, 'start')
      assert.equal(snap.hostTools.stats.failedStarts, 1)
      assert.equal(handle.runtime.ctx.hostToolTurn, undefined)
      const turnEnd = eventsOf(handle.agent, 'turn/end')[0]
      assert.equal(turnEnd.data.reason.kind, 'error')
      assert.equal(turnEnd.data.reason.error.code, 'CLAUDE_HOST_TOOL_BRIDGE_FAILED')
    } finally {
      try { unreg?.() } catch { /* ignore */ }
      await handle?.dispose?.().catch(() => {})
      await host.dispose()
    }
  }
})

dshTest('L2.1 P3.1 session: two sessions never share a bridge and cancelling A leaves B active', async () => {
  const { host, dock, sdk } = await setupHost({ autoRespond: false })
  let handleA; let handleB
  try {
    handleA = await createSession(host, dock, 'p31-iso-a')
    handleB = await createSession(host, dock, 'p31-iso-b')
    handleA.agent.followup(host.userMessage('A'))
    handleB.agent.followup(host.userMessage('B'))
    assert.equal(await waitFor(() => sdk.calls.length === 2
      && handleA.runtime.snapshot().hostTools?.state === 'ready'
      && handleB.runtime.snapshot().hostTools?.state === 'ready'), true)
    const turnA = handleA.runtime.ctx.hostToolTurn
    const turnB = handleB.runtime.ctx.hostToolTurn
    assert.notEqual(turnA, turnB)
    assert.equal(turnA.snapshot().turn, 1)
    assert.equal(turnB.snapshot().turn, 1)
    assert.equal(turnA.snapshot().state, 'ready')
    assert.equal(turnB.snapshot().state, 'ready')
    await handleA.runtime.cancel({ kind: 'user' })
    await handleA.agent.whenIdle()
    assert.equal(handleA.runtime.snapshot().hostTools.state, 'disposed')
    assert.equal(handleB.runtime.snapshot().hostTools.state, 'ready', 'cancelling A must not dispose B bridge')
    assert.equal(handleB.runtime.ctx.hostToolTurn, turnB)
    assert.equal(handleB.runtime.snapshot().activeTurnId, 1)
    assert.equal(turnB.active, true)
  } finally {
    await handleA?.dispose?.().catch(() => {})
    await handleB?.dispose?.().catch(() => {})
    await host.dispose()
  }
})
