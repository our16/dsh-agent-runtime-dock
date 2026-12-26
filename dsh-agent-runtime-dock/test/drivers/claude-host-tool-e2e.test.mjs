import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { hasDshPackages, registerDshResolver } from '../../test-support/dsh.mjs'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'

if (hasDshPackages()) registerDshResolver()

const { createTestHost } = await import('../../test-support/l1-host.mjs')
const { createFakeClaudeSdk, installClaudeTestModelServices } = await import('../../test-support/claude.mjs')
const dshTools = await import('@deepseek-ai/dsh-tools')
const dshScope = await import('@deepseek-ai/dsh-scope')

const available = hasDshPackages()
const dshTest = (name, fn) => test(name, { skip: available ? false : 'DSH packages not available' }, fn)
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function setupHost(fakeOptions = {}, pluginOptions = {}) {
  const host = await createTestHost()
  await installClaudeTestModelServices(host)
  const sdk = createFakeClaudeSdk(fakeOptions)
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-m4-l21-p34-'))
  const mounted = await host.mountPlugin({
    claude: {
      sdk,
      ...(pluginOptions.claude ?? {}),
    },
    management: { stateFile: path.join(root, 'runtimes.json'), autoDetectOnStart: false, console: { enabled: false } },
  })
  assert.equal(mounted.error, undefined)
  const dock = host.ctx.get('agentRuntimeDock')
  return { host, dock, sdk, driver: dock.getDriver('claude') }
}

async function createSession(host, dock, id) {
  dock.selectDriver(id, 'claude')
  return host.ctx.agents.create({
    sessionId: id,
    meta: { cwd: host.root },
    agentOptions: { provider: 'm1-ping', model: 'ping' },
  })
}

function defineHostTool(name, options = {}) {
  const calls = []
  const definition = dshTools.defineTool({
    name,
    description: 'P3.4 ' + name,
    parameters: { text: { type: 'string' } },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: options.render ?? ((args, value) => [{ type: 'text', text: 'P34_OK:' + value.echo }]),
    },
    ...(options.safe === true ? { isConcurrencySafe: () => true } : {}),
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    execute: async (args, exec) => {
      const record = {
        name,
        args,
        callId: exec.callId,
        agent: exec.agent,
        signal: exec.signal,
        startedAt: Date.now(),
      }
      calls.push(record)
      try {
        if (typeof options.execute === 'function') return await options.execute(args, exec, record)
        if (options.delayMs > 0) await sleep(options.delayMs)
        if (options.fail) throw new Error(options.failMessage ?? ('P34 failure: ' + name))
        return { ok: true, echo: args?.text ?? '', name }
      } finally {
        record.endedAt = Date.now()
        record.aborted = exec.signal.aborted
      }
    },
  })
  return { definition, calls }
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

async function connectClient(instance) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: 'p34-client', version: '1.0.0' })
  await Promise.all([client.connect(clientTransport), instance.connect(serverTransport)])
  return client
}

function toolCallFlow(options) {
  const { rawName, input, id = 'toolu_p34', out } = options
  return async (call) => {
    const wireName = 'mcp__dsh__' + rawName
    call.pushInit()
    call.streamToolUse({ id, name: wireName, input, index: 0 })
    call.pushAssistant([{ type: 'tool_use', id, name: wireName, input }], { stopReason: 'tool_use' })
    const permission = await call.askPermission(wireName, input, { toolUseID: id, requestId: 'req_' + id })
    out?.permissionResults.push(permission)
    if (typeof call.options.canUseTool === 'function') {
      out?.guardResults.push(await call.options.canUseTool(wireName, input, { toolUseID: id, requestId: 'guard_' + id }))
    }
    if (permission.behavior === 'allow') {
      const client = await connectClient(call.options.mcpServers.dsh.instance)
      try {
        const result = await client.callTool({ name: rawName, arguments: input })
        out?.toolResults.push(result)
        call.pushUserToolResult({ toolUseId: id, content: result.content, isError: result.isError === true })
      } finally {
        await client.close()
      }
    }
    call.pushAssistant('P34_DONE')
    call.pushResult({ result: 'P34_DONE' })
    call.end()
  }
}

dshTest('L2.1 P3.4 e2e: single Claude turn calls DSH host tool with correct projection/order and disposes bridge before turn/end', async () => {
  const out = { permissionResults: [], guardResults: [], toolResults: [] }
  const { host, dock } = await setupHost({
    onCall: toolCallFlow({ rawName: 'p34_echo', input: { text: 'hello' }, out }),
  })
  let handle; let unreg
  const observer = { toolsResults: [], turnEnds: [] }
  try {
    const tool = defineHostTool('p34_echo')
    unreg = host.ctx.tools.register(tool.definition)
    handle = await createSession(host, dock, 'p34-echo')
    host.ctx.on('tools/result', (exec, result) => {
      if (exec.name === 'p34_echo') {
        observer.toolsResults.push({
          callId: exec.callId,
          isError: result.isError,
          eventCount: handle.agent.session.snapshotEvents().length,
        })
      }
    })
    host.ctx.on('session/event', (session, event) => {
      if (session.id === handle.agent.session.id && event.type === 'turn/end') {
        const runtimeSnap = handle.runtime.snapshot()
        observer.turnEnds.push({
          type: event.type,
          hostState: runtimeSnap.hostTools?.state ?? null,
          ctxTurn: handle.runtime.ctx.hostToolTurn ?? null,
          turnEndSeq: event.seq,
        })
      }
    })
    handle.agent.followup(host.userMessage('P34 single turn'))
    await handle.agent.whenIdle()
    assert.equal(tool.calls.length, 1)
    assert.deepEqual(tool.calls[0].args, { text: 'hello' })
    assert.equal(tool.calls[0].agent, handle.agent)
    assert.match(tool.calls[0].callId, /^hostcall_/)
    assert.equal(tool.calls[0].aborted, false)
    assert.deepEqual(out.permissionResults[0], { behavior: 'allow' })
    assert.deepEqual(out.guardResults[0], { behavior: 'allow' })
    assert.deepEqual(out.toolResults[0], { content: [{ type: 'text', text: 'P34_OK:hello' }], isError: false })
    assert.equal(observer.toolsResults.length, 1)
    assert.equal(observer.toolsResults[0].callId, tool.calls[0].callId)
    assert.equal(observer.toolsResults[0].isError, false)
    assert.equal(observer.turnEnds.length, 1)
    assert.equal(observer.turnEnds[0].hostState, 'disposed')
    assert.equal(observer.turnEnds[0].ctxTurn, null)
    const turnEnd = eventsOf(handle.agent, 'turn/end')[0]
    assert.ok(turnEnd.seq > observer.toolsResults[0].eventCount, 'tool completion is recorded before turn/end')
    assert.equal(observer.turnEnds[0].turnEndSeq, turnEnd.seq)
    assert.deepEqual(turnEnd.data.reason, { kind: 'completed' })
    const runtimeSnap = handle.runtime.snapshot()
    assert.equal(runtimeSnap.hostTools.state, 'disposed')
    assert.equal(runtimeSnap.hostTools.stats.callsCompleted, 1)
    assert.equal(runtimeSnap.hostTools.stats.aborted, 0)
    assert.equal(runtimeSnap.approvals.hostToolGuard.bound, false)
    const projectedCalls = eventsOf(handle.agent, 'tool/call')
    assert.equal(projectedCalls.length, 1)
    assert.equal(projectedCalls[0].data.name, 'mcp__dsh__p34_echo')
    const projectedResults = eventsOf(handle.agent, 'tool/result')
    assert.equal(projectedResults.length, 1)
    assert.equal(projectedResults[0].data.message.toolCallId, projectedCalls[0].data.callId)
    const toolRecords = eventsOf(handle.agent, 'plugin:agent-driver/claude-tool')
    assert.equal(toolRecords.some((event) => event.data?.payload?.toolName === 'mcp__dsh__p34_echo'), true)
  } finally {
    try { unreg?.() } catch { /* ignore */ }
    await handle?.dispose?.().catch(() => {})
    await host.dispose()
  }
})

dshTest('L2.1 P3.4 e2e: multi-turn snapshots refresh; late-added tools are not exposed, removed snapshot tool fails UNKNOWN_TOOL', async () => {
  let handle; let unregOne; let unregTwo; let unregLate; let unregThree
  const observed = []
  let callIndex = 0
  const toolOne = defineHostTool('p34_one')
  const toolTwo = defineHostTool('p34_two')
  const toolLate = defineHostTool('p34_late')
  const toolThree = defineHostTool('p34_three')
  const { host, dock, sdk } = await setupHost({
    onCall: async (call) => {
      const idx = callIndex++
      call.pushInit()
      const client = await connectClient(call.options.mcpServers.dsh.instance)
      try {
        const listed = await client.listTools()
        const record = {
          idx,
          allowedTools: [...call.options.allowedTools],
          instance: call.options.mcpServers.dsh.instance,
          listed: listed.tools.map((tool) => tool.name),
          extra: {},
        }
        if (idx === 0) {
          const r = await client.callTool({ name: 'p34_one', arguments: { text: 'one' } })
          record.extra.one = r
        } else if (idx === 1) {
          record.extra.twoBeforeLate = await client.callTool({ name: 'p34_two', arguments: { text: 'two' } })
          unregLate = host.ctx.tools.register(toolLate.definition)
          const afterLate = await client.listTools()
          record.extra.listedAfterLate = afterLate.tools.map((tool) => tool.name)
          record.extra.lateCall = await client.callTool({ name: 'p34_late', arguments: { text: 'late' } })
        } else {
          unregTwo?.()
          unregTwo = undefined
          record.extra.twoAfterRemoved = await client.callTool({ name: 'p34_two', arguments: { text: 'old' } })
          unregLate?.()
          unregLate = undefined
          record.extra.lateAfterRemoved = await client.callTool({ name: 'p34_late', arguments: { text: 'gone' } })
          record.extra.three = await client.callTool({ name: 'p34_three', arguments: { text: 'three' } })
        }
        observed.push(record)
      } finally {
        await client.close()
      }
      call.pushAssistant('MULTI_DONE')
      call.pushResult({ result: 'MULTI_DONE' })
      call.end()
    },
  })
  try {
    unregOne = host.ctx.tools.register(toolOne.definition)
    handle = await createSession(host, dock, 'p34-multi')
    handle.agent.followup(host.userMessage('turn one'))
    await handle.agent.whenIdle()
    assert.deepEqual(observed[0].allowedTools, ['mcp__dsh__p34_one'])
    assert.deepEqual(observed[0].listed, ['p34_one'])
    assert.equal(observed[0].extra.one.isError, false)
    assert.equal(toolOne.calls.length, 1)

    unregOne()
    unregOne = undefined
    unregTwo = host.ctx.tools.register(toolTwo.definition)
    handle.agent.followup(host.userMessage('turn two'))
    await handle.agent.whenIdle()
    assert.deepEqual(observed[1].allowedTools, ['mcp__dsh__p34_two'])
    assert.notEqual(observed[1].instance, observed[0].instance)
    assert.deepEqual(observed[1].listed, ['p34_two'])
    assert.equal(observed[1].extra.twoBeforeLate.isError, false)
    assert.deepEqual(observed[1].extra.listedAfterLate, ['p34_two'], 'mid-turn registration must not change this turn snapshot')
    assert.equal(observed[1].extra.lateCall.isError, true)
    assert.match(observed[1].extra.lateCall.content[0].text, /not found/i)
    assert.equal(toolLate.calls.length, 0, 'late tool must not execute in the current turn')

    unregThree = host.ctx.tools.register(toolThree.definition)
    handle.agent.followup(host.userMessage('turn three'))
    await handle.agent.whenIdle()
    assert.deepEqual(observed[2].allowedTools, ['mcp__dsh__p34_late', 'mcp__dsh__p34_three', 'mcp__dsh__p34_two'])
    assert.deepEqual(observed[2].listed, ['p34_late', 'p34_three', 'p34_two'])
    assert.equal(observed[2].extra.twoAfterRemoved.isError, true)
    assert.equal(observed[2].extra.lateAfterRemoved.isError, true)
    assert.equal(observed[2].extra.three.isError, false)
    assert.equal(toolThree.calls.length, 1)
    assert.equal(toolLate.calls.length, 0, 'tool removed after snapshot must fail through ctx.tools.execute without running')
    assert.equal(sdk.calls.length, 3)
    assert.equal(handle.runtime.snapshot().hostTools.state, 'disposed')
    assert.equal(handle.runtime.snapshot().hostTools.turn, 3)
  } finally {
    try { unregOne?.() } catch { /* ignore */ }
    try { unregTwo?.() } catch { /* ignore */ }
    try { unregLate?.() } catch { /* ignore */ }
    try { unregThree?.() } catch { /* ignore */ }
    await handle?.dispose?.().catch(() => {})
    await host.dispose()
  }
})

dshTest('L2.1 P3.4 e2e: empty snapshot turn succeeds without mcpServers/allowedTools and without errors', async () => {
  const { host, dock, sdk } = await setupHost()
  let handle
  try {
    handle = await createSession(host, dock, 'p34-empty')
    handle.agent.followup(host.userMessage('no tools'))
    await handle.agent.whenIdle()
    const options = sdk.calls[0].options
    assert.equal(Object.hasOwn(options, 'mcpServers'), false)
    assert.equal(Object.hasOwn(options, 'allowedTools'), false)
    assert.equal(handle.runtime.snapshot().hostTools.state, 'disposed')
    assert.equal(handle.runtime.snapshot().hostTools.snapshot.count, 0)
    assert.deepEqual(eventsOf(handle.agent, 'turn/end').map((event) => event.data.reason), [{ kind: 'completed' }])
  } finally {
    await handle?.dispose?.().catch(() => {})
    await host.dispose()
  }
})

dshTest('L2.1 P3.4 e2e: single DSH approval pair for allowed/rejected host tools; forged prefix goes native approval', async () => {
  const permissionResults = []
  const guardResults = []
  const toolResults = []
  const approvals = []
  let preExecuteAsks = 0
  const { host, dock, sdk } = await setupHost({
    onCall: async (call) => {
      if (call.promptText.includes('ALLOW')) {
        await toolCallFlow({
          rawName: 'p34_allow',
          input: { text: 'yes' },
          id: 'toolu_allow',
          out: { permissionResults, guardResults, toolResults },
        })(call)
        return
      }
      if (call.promptText.includes('REJECT')) {
        await toolCallFlow({
          rawName: 'p34_reject',
          input: { text: 'no' },
          id: 'toolu_reject',
          out: { permissionResults, guardResults, toolResults },
        })(call)
        return
      }
      // FORGED: must not be auto-allowed by prefix.
      call.pushInit()
      const permission = await call.askPermission('mcp__dsh__forged_p34', { text: 'forged' }, { toolUseID: 'toolu_forged', requestId: 'req_forged' })
      permissionResults.push(permission)
      call.pushAssistant('FORGED_DONE')
      call.pushResult({ result: 'FORGED_DONE' })
      call.end()
    },
  })
  let handle; let unregAllow; let unregReject; let unregReal
  try {
    const allowTool = defineHostTool('p34_allow')
    const rejectTool = defineHostTool('p34_reject')
    unregAllow = host.ctx.tools.register(allowTool.definition)
    unregReject = host.ctx.tools.register(rejectTool.definition)
    host.ctx.on('tools/pre-execute', async (exec, next) => {
      if (exec.name === 'p34_allow' || exec.name === 'p34_reject') {
        preExecuteAsks += 1
        return { kind: 'ask', reason: 'P34_APPROVAL_REQUIRED' }
      }
      return next()
    })
    host.ctx.on('approval/request', (req) => {
      approvals.push({ toolName: req.toolName, callId: req.callId })
      if (req.toolName === 'p34_allow') return 'allowed-once'
      return 'rejected'
    })
    handle = await createSession(host, dock, 'p34-approval')
    handle.agent.followup(host.userMessage('ALLOW host tool'))
    await handle.agent.whenIdle()
    assert.equal(allowTool.calls.length, 1)
    assert.deepEqual(permissionResults[0], { behavior: 'allow' })
    assert.deepEqual(guardResults[0], { behavior: 'allow' })
    assert.deepEqual(toolResults[0], { content: [{ type: 'text', text: 'P34_OK:yes' }], isError: false })
    assert.equal(approvals.length, 1)
    assert.equal(approvals[0].toolName, 'p34_allow')
    assert.equal(approvals[0].callId, allowTool.calls[0].callId)
    assert.equal(eventsOf(handle.agent, 'approval/asked').length, 1)
    assert.equal(eventsOf(handle.agent, 'approval/decided').length, 1)
    assert.equal(eventsOf(handle.agent, 'approval/decided')[0].data.outcome, 'allowed-once')

    handle.agent.followup(host.userMessage('REJECT host tool'))
    await handle.agent.whenIdle()
    assert.equal(rejectTool.calls.length, 0)
    assert.equal(approvals.length, 2)
    assert.equal(approvals[1].toolName, 'p34_reject')
    assert.deepEqual(permissionResults[1], { behavior: 'allow' })
    assert.deepEqual(guardResults[1], { behavior: 'allow' })
    assert.equal(toolResults[1].isError, true)
    assert.equal(toolResults[1].content.some((block) => block.text.includes('APPROVAL_REJECTED') || block.text.includes('P34_APPROVAL_REQUIRED') || block.text.includes('rejected')), true)
    assert.equal(eventsOf(handle.agent, 'approval/asked').length, 2)
    assert.equal(eventsOf(handle.agent, 'approval/decided').length, 2)
    assert.equal(eventsOf(handle.agent, 'approval/decided')[1].data.outcome, 'rejected')

    handle.agent.followup(host.userMessage('FORGED host tool'))
    await handle.agent.whenIdle()
    assert.equal(approvals.length, 3)
    assert.equal(approvals[2].toolName, 'mcp__dsh__forged_p34')
    assert.equal(permissionResults[2].behavior, 'deny')
    assert.equal(eventsOf(handle.agent, 'approval/asked').length, 3)
    assert.equal(eventsOf(handle.agent, 'approval/asked')[2].data.toolName, 'mcp__dsh__forged_p34')
    assert.equal(eventsOf(handle.agent, 'approval/decided')[2].data.outcome, 'rejected')
    assert.equal(preExecuteAsks, 2, 'only real host tools run DSH pre-execute ask once each')
    assert.equal(sdk.calls.length, 3)
    assert.equal(handle.runtime.snapshot().hostTools.state, 'disposed')
    assert.equal(handle.runtime.snapshot().approvals.hostToolGuard.bound, false)
    void unregReal
  } finally {
    try { unregAllow?.() } catch { /* ignore */ }
    try { unregReject?.() } catch { /* ignore */ }
    try { unregReal?.() } catch { /* ignore */ }
    await handle?.dispose?.().catch(() => {})
    await host.dispose()
  }
})

dshTest('L2.1 P3.4 e2e: interrupt / cancel / timeout / query error / server failure / dispose clean up in-flight host tools', async () => {
  // interrupt while host tool running
  {
    const started = Promise.withResolvers()
    let handle; let unreg; let client
    const { host, dock } = await setupHost({
      onCall: async (call) => {
        call.pushInit()
        client = await connectClient(call.options.mcpServers.dsh.instance)
        const pending = client.callTool({ name: 'p34_slow', arguments: { text: 'slow' } }).catch((error) => ({ clientError: String(error?.message ?? error) }))
        await started.promise
        const result = await pending
        call.pushAssistant('SLOW_DONE')
        call.pushResult({ result, ...(result.isError === true ? { is_error: true } : {}) })
        call.end()
      },
    })
    try {
      const tool = defineHostTool('p34_slow', {
        execute: async (args, exec) => {
          await new Promise((resolve) => {
            if (exec.signal.aborted) resolve()
            else exec.signal.addEventListener('abort', resolve, { once: true })
          })
          started.resolve()
          return { ok: true, echo: 'slow' }
        },
      })
      // started resolves only after abort; use separate body-entry resolver.
      const bodyEntered = Promise.withResolvers()
      unreg = host.ctx.tools.register(tool.definition)
      handle = await createSession(host, dock, 'p34-interrupt')
      // Replace started trigger via wrapper tool? Keep simple: tool body records call then waits; started resolves on abort.
      handle.agent.followup(host.userMessage('interrupt running tool'))
      assert.equal(await waitFor(() => tool.calls.length === 1), true)
      await handle.runtime.interrupt()
      await handle.agent.whenIdle()
      assert.equal(tool.calls[0].aborted, true)
      assert.equal(handle.agent.session.snapshotEvents().some((event) => event.type === 'turn/end' && event.data.reason.kind === 'aborted'), true)
      assert.equal(handle.runtime.snapshot().hostTools.state, 'disposed')
      assert.equal(handle.runtime.ctx.hostToolTurn, undefined)
      void bodyEntered
    } finally {
      try { await client?.close?.() } catch { /* ignore */ }
      try { unreg?.() } catch { /* ignore */ }
      await handle?.dispose?.().catch(() => {})
      await host.dispose()
    }
  }

  // cancel while host tool running
  {
    const { host, dock } = await setupHost({
      onCall: async (call) => {
        call.pushInit()
        const client = await connectClient(call.options.mcpServers.dsh.instance)
        try {
          await client.callTool({ name: 'p34_slow_cancel', arguments: { text: 'cancel' } }).catch(() => {})
        } finally {
          await client.close().catch(() => {})
        }
        call.pushResult({ result: 'CANCEL_DONE' })
        call.end()
      },
    })
    let handle; let unreg
    try {
      const tool = defineHostTool('p34_slow_cancel', {
        execute: async (args, exec) => {
          await new Promise((resolve) => {
            if (exec.signal.aborted) resolve()
            else exec.signal.addEventListener('abort', resolve, { once: true })
          })
          return { ok: true, echo: 'cancel' }
        },
      })
      unreg = host.ctx.tools.register(tool.definition)
      handle = await createSession(host, dock, 'p34-cancel')
      handle.agent.followup(host.userMessage('cancel running tool'))
      assert.equal(await waitFor(() => tool.calls.length === 1), true)
      await handle.runtime.cancel({ kind: 'user' })
      await handle.agent.whenIdle()
      assert.equal(tool.calls[0].aborted, true)
      assert.deepEqual(eventsOf(handle.agent, 'turn/end').map((event) => event.data.reason), [{ kind: 'aborted', reason: { kind: 'user' } }])
      assert.equal(handle.runtime.snapshot().hostTools.state, 'disposed')
      assert.equal(handle.runtime.ctx.hostToolTurn, undefined)
    } finally {
      try { unreg?.() } catch { /* ignore */ }
      await handle?.dispose?.().catch(() => {})
      await host.dispose()
    }
  }

  // execution timeout while host tool running
  {
    const { host, dock } = await setupHost({
      onCall: async (call) => {
        call.pushInit()
        const client = await connectClient(call.options.mcpServers.dsh.instance)
        try {
          await client.callTool({ name: 'p34_slow_timeout', arguments: { text: 'timeout' } }).catch(() => {})
        } finally {
          await client.close().catch(() => {})
        }
        call.pushResult({ result: 'TIMEOUT_DONE' })
        call.end()
      },
    }, { claude: { executionTimeoutMs: 60 } })
    let handle; let unreg
    try {
      const tool = defineHostTool('p34_slow_timeout', {
        execute: async (args, exec) => {
          await new Promise((resolve) => {
            if (exec.signal.aborted) resolve()
            else exec.signal.addEventListener('abort', resolve, { once: true })
          })
          return { ok: true, echo: 'timeout' }
        },
      })
      unreg = host.ctx.tools.register(tool.definition)
      handle = await createSession(host, dock, 'p34-timeout')
      handle.agent.followup(host.userMessage('timeout running tool'))
      assert.equal(await waitFor(() => tool.calls.length === 1), true)
      assert.equal(await waitFor(() => eventsOf(handle.agent, 'turn/end').length === 1 && eventsOf(handle.agent, 'turn/end')[0].data.reason.kind === 'error'), true)
      await handle.agent.whenIdle()
      assert.equal(tool.calls[0].aborted, true)
      assert.equal(eventsOf(handle.agent, 'turn/end')[0].data.reason.error.code, 'CLAUDE_EXECUTION_FAILED')
      assert.equal(handle.runtime.snapshot().hostTools.state, 'disposed')
      assert.equal(handle.runtime.ctx.hostToolTurn, undefined)
    } finally {
      try { unreg?.() } catch { /* ignore */ }
      await handle?.dispose?.().catch(() => {})
      await host.dispose()
    }
  }

  // SDK query error
  {
    const { host, dock } = await setupHost({
      onCall: async (call) => { call.fail(new Error('P34 query stream exploded')) },
    })
    let handle; let unreg
    try {
      unreg = host.ctx.tools.register(defineHostTool('p34_query_error').definition)
      handle = await createSession(host, dock, 'p34-query-error')
      handle.agent.followup(host.userMessage('query error'))
      await handle.agent.whenIdle()
      assert.equal(eventsOf(handle.agent, 'turn/end')[0].data.reason.kind, 'error')
      assert.equal(handle.runtime.snapshot().hostTools.state, 'disposed')
      assert.equal(handle.runtime.ctx.hostToolTurn, undefined)
    } finally {
      try { unreg?.() } catch { /* ignore */ }
      await handle?.dispose?.().catch(() => {})
      await host.dispose()
    }
  }

  // MCP server construction failure
  {
    const { host, dock, sdk } = await setupHost({
      createSdkMcpServer: () => { throw new Error('P34 createSdkMcpServer exploded') },
    })
    let handle; let unreg
    try {
      unreg = host.ctx.tools.register(defineHostTool('p34_server_fail').definition)
      handle = await createSession(host, dock, 'p34-server-fail')
      handle.agent.followup(host.userMessage('server failure'))
      await handle.agent.whenIdle()
      assert.equal(sdk.calls.length, 0)
      assert.equal(eventsOf(handle.agent, 'turn/end')[0].data.reason.kind, 'error')
      assert.equal(eventsOf(handle.agent, 'turn/end')[0].data.reason.error.code, 'CLAUDE_HOST_TOOL_BRIDGE_FAILED')
      assert.equal(handle.runtime.snapshot().hostTools.state, 'disposed')
      assert.equal(handle.runtime.snapshot().hostTools.lastError.stage, 'start')
    } finally {
      try { unreg?.() } catch { /* ignore */ }
      await handle?.dispose?.().catch(() => {})
      await host.dispose()
    }
  }

  // dispose with in-flight host tool
  {
    const { host, dock, driver } = await setupHost({
      onCall: async (call) => {
        call.pushInit()
        const client = await connectClient(call.options.mcpServers.dsh.instance)
        try {
          await client.callTool({ name: 'p34_slow_dispose', arguments: { text: 'dispose' } }).catch(() => {})
        } finally {
          await client.close().catch(() => {})
        }
      },
    })
    let handle; let unreg
    try {
      const tool = defineHostTool('p34_slow_dispose', {
        execute: async (args, exec, record) => {
          await new Promise((resolve) => {
            if (exec.signal.aborted) resolve()
            else exec.signal.addEventListener('abort', resolve, { once: true })
          })
          await sleep(5)
          return { ok: true, echo: 'dispose' }
        },
      })
      unreg = host.ctx.tools.register(tool.definition)
      handle = await createSession(host, dock, 'p34-dispose')
      handle.agent.followup(host.userMessage('dispose running tool'))
      assert.equal(await waitFor(() => tool.calls.length === 1), true)
      await handle.dispose()
      assert.equal(tool.calls[0].aborted, true)
      assert.equal(tool.calls.length, 1)
      assert.equal(driver.inspect().activeSessions, 0)
      await sleep(30)
      assert.equal(tool.calls.length, 1, 'no background host tool after dispose')
    } finally {
      try { unreg?.() } catch { /* ignore */ }
      await handle?.dispose?.().catch(() => {})
      await host.dispose()
    }
  }
})

dshTest('L2.1 P3.4 e2e: result arriving while host tool runs waits quiescence, closes MCP server, then turn/end', async () => {
  const toolStarted = Promise.withResolvers()
  const observed = []
  let bodyAborted = false
  let bodyFinished = false
  const clientCalls = []
  const { host, dock } = await setupHost({
    onCall: async (call) => {
      call.pushInit()
      const client = await connectClient(call.options.mcpServers.dsh.instance)
      const pending = client.callTool({ name: 'p34_race', arguments: { text: 'race' } })
        .then((result) => { clientCalls.push(result); return result })
        .catch((error) => { clientCalls.push({ clientError: String(error?.message ?? error) }); return undefined })
      await toolStarted.promise
      // Simulate the SDK emitting result before the in-flight MCP tool finishes.
      call.pushResult({ result: 'EARLY_RESULT' })
      call.end()
      void client.close().catch(() => {})
      void pending
    },
  })
  let handle; let unreg
  try {
    const tool = defineHostTool('p34_race', {
      execute: async (args, exec) => {
        toolStarted.resolve()
        await new Promise((resolve) => {
          if (exec.signal.aborted) resolve()
          else exec.signal.addEventListener('abort', resolve, { once: true })
        })
        bodyAborted = exec.signal.aborted
        await sleep(10)
        bodyFinished = true
        return { ok: true, echo: 'raced' }
      },
    })
    unreg = host.ctx.tools.register(tool.definition)
    handle = await createSession(host, dock, 'p34-race')
    host.ctx.on('session/event', (session, event) => {
      if (session.id === handle.agent.session.id && event.type === 'turn/end') {
        observed.push({
          hostState: handle.runtime.snapshot().hostTools?.state ?? null,
          ctxTurn: handle.runtime.ctx.hostToolTurn ?? null,
          bodyFinished,
        })
      }
    })
    handle.agent.followup(host.userMessage('result before tool'))
    await handle.agent.whenIdle()
    assert.equal(tool.calls.length, 1)
    assert.equal(bodyAborted, true, 'result ingestion must abort/wait the still-running host tool before turn/end')
    assert.equal(bodyFinished, true)
    assert.equal(observed.length, 1)
    assert.equal(observed[0].hostState, 'disposed')
    assert.equal(observed[0].ctxTurn, null)
    assert.equal(observed[0].bodyFinished, true)
    assert.equal(handle.runtime.snapshot().hostTools.state, 'disposed')
    assert.equal(handle.runtime.snapshot().hostTools.inFlight, 0)
    assert.equal(handle.runtime.snapshot().hostTools.scheduler.running, 0)
    assert.equal(handle.runtime.snapshot().hostTools.scheduler.queued, 0)
    assert.deepEqual(eventsOf(handle.agent, 'turn/end').map((event) => event.data.reason), [{ kind: 'completed' }])
  } finally {
    try { unreg?.() } catch { /* ignore */ }
    await handle?.dispose?.().catch(() => {})
    await host.dispose()
  }
})

dshTest('L2.1 P3.4 e2e: multi-session and concurrent-turn isolation with scoped host tools', async () => {
  let toolCtx
  let handleA; let handleB; let unregA; let unregB
  const callsBySession = { A: [], B: [] }
  const releaseB = Promise.withResolvers()
  const bothStarted = Promise.withResolvers()
  let startedCount = 0
  const { host, dock, sdk } = await setupHost({
    onCall: async (call) => {
      const isA = call.promptText.includes('SESSION_A')
      const rawName = isA ? 'p34_scope_a' : 'p34_scope_b'
      const wireName = 'mcp__dsh__' + rawName
      assert.deepEqual(call.options.allowedTools, [wireName])
      call.pushInit()
      const client = await connectClient(call.options.mcpServers.dsh.instance)
      try {
        const result = await client.callTool({ name: rawName, arguments: { text: isA ? 'A' : 'B' } })
          .catch((error) => ({ isError: true, content: [{ type: 'text', text: String(error?.message ?? error) }] }))
        call.pushUserToolResult({ toolUseId: 'toolu_' + (isA ? 'a' : 'b'), content: result.content, isError: result.isError === true })
        call.pushAssistant('DONE_' + (isA ? 'A' : 'B'))
        call.pushResult({ result: 'DONE' })
        call.end()
      } finally {
        await client.close().catch(() => {})
      }
    },
  })
  try {
    toolCtx = await (async () => {
      let pluginCtx
      const fiber = host.ctx.plugin({ name: 'p34-tools-ctx', inject: ['tools'], apply(ctx) { pluginCtx = ctx } })
      await fiber
      return { ctx: pluginCtx, dispose: async () => { try { await fiber.dispose?.() } catch { /* ignore */ } } }
    })()
    const toolA = defineHostTool('p34_scope_a', {
      execute: async (args, exec, record) => {
        callsBySession.A.push(record)
        startedCount += 1
        if (startedCount === 2) bothStarted.resolve()
        await new Promise((resolve) => {
          if (exec.signal.aborted) resolve()
          else exec.signal.addEventListener('abort', resolve, { once: true })
        })
        return { ok: true, echo: 'A' }
      },
    })
    const toolB = defineHostTool('p34_scope_b', {
      execute: async (args, exec, record) => {
        callsBySession.B.push(record)
        startedCount += 1
        if (startedCount === 2) bothStarted.resolve()
        await releaseB.promise
        return { ok: true, echo: 'B' }
      },
    })
    handleA = await createSession(host, dock, 'p34-iso-a')
    handleB = await createSession(host, dock, 'p34-iso-b')
    const scopeA = dshScope.createScope(toolCtx.ctx, handleA.agent)
    const scopeB = dshScope.createScope(toolCtx.ctx, handleB.agent)
    unregA = scopeA.ctx.tools.register(toolA.definition)
    unregB = scopeB.ctx.tools.register(toolB.definition)
    handleA.agent.followup(host.userMessage('SESSION_A concurrent'))
    handleB.agent.followup(host.userMessage('SESSION_B concurrent'))
    assert.equal(await waitFor(() => startedCount === 2), true, 'both sessions start their own host tool concurrently')
    assert.equal(sdk.calls.length, 2)
    const turnA = handleA.runtime.ctx.hostToolTurn
    const turnB = handleB.runtime.ctx.hostToolTurn
    assert.notEqual(turnA, turnB)
    assert.notEqual(turnA.allowedTools[0], turnB.allowedTools[0])
    assert.equal(toolA.calls[0].agent, handleA.agent)
    assert.equal(toolB.calls[0].agent, handleB.agent)
    assert.equal(toolA.calls[0].signal === toolB.calls[0].signal, false)

    await handleA.runtime.cancel({ kind: 'user' })
    await handleA.agent.whenIdle()
    assert.equal(toolA.calls[0].aborted, true)
    assert.equal(handleA.runtime.snapshot().hostTools.state, 'disposed')
    assert.equal(handleB.runtime.snapshot().hostTools.state, 'ready', 'cancelling session A must not affect B bridge')
    assert.equal(handleB.runtime.ctx.hostToolTurn, turnB)
    assert.equal(handleB.runtime.snapshot().activeTurnId, 1)
    releaseB.resolve()
    await handleB.agent.whenIdle()
    assert.equal(toolB.calls[0].aborted, false)
    assert.equal(handleB.runtime.snapshot().hostTools.state, 'disposed')
    assert.equal(handleB.runtime.ctx.hostToolTurn, undefined)
    assert.equal(eventsOf(handleA.agent, 'turn/end')[0].data.reason.kind, 'aborted')
    assert.deepEqual(eventsOf(handleB.agent, 'turn/end').map((event) => event.data.reason), [{ kind: 'completed' }])
    assert.equal(callsBySession.A.length, 1)
    assert.equal(callsBySession.B.length, 1)
  } finally {
    releaseB.resolve()
    try { unregA?.() } catch { /* ignore */ }
    try { unregB?.() } catch { /* ignore */ }
    await handleA?.dispose?.().catch(() => {})
    await handleB?.dispose?.().catch(() => {})
    await toolCtx?.dispose?.().catch(() => {})
    await host.dispose()
  }
})
