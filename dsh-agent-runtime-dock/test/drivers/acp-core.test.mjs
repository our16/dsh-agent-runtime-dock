import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { normalizeAcpCoreConfig } from '../../src/drivers/acp/profile.mjs'
import { AcpCoreManager } from '../../src/drivers/acp/manager.mjs'
import { acpCapabilities, acpManifest, effectiveAcpCapabilities } from '../../src/drivers/acp/capabilities.mjs'
import { deriveCompatLevel, validateCapabilities, validateDriverManifest } from '../../src/protocol.mjs'
import { createAcpSubagentAdapter, mapAcpManagerResult } from '../../src/drivers/acp/subagent-adapter.mjs'
import { createCoreSubagentProvider } from '../../src/subagent/provider.mjs'

const FAKE_AGENT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../test-support/fake-acp-agent.mjs')

function core(overrides = {}) {
  return normalizeAcpCoreConfig({
    id: 'acp.test',
    command: process.execPath,
    args: [FAKE_AGENT],
    ...overrides,
  })
}

function manager(overrides = {}, options = {}) {
  return new AcpCoreManager(core(overrides), options)
}

test('ACP initialize negotiates v1 capabilities and reports effective capabilities', async () => {
  const m = manager()
  try {
    const connection = await m.ensureReady()
    assert.equal(connection.negotiatedProtocolVersion, 1)
    assert.equal(m.capabilities.session.resume, true)
    assert.equal(m.capabilities.session.close, true)
    assert.equal(m.capabilities.input.images, true)
    assert.equal(connection.stderrText, '')
  } finally {
    await m.dispose()
  }
})

test('ACP protocol version mismatch fails closed', async () => {
  const m = manager({ protocolVersion: 2 })
  try {
    await assert.rejects(() => m.ensureReady(), (error) => {
      assert.equal(error.code, 'ACP_PROTOCOL_UNSUPPORTED')
      return true
    })
  } finally {
    await m.dispose()
  }
})

test('runOneShot streams updates, returns final output and closes the temporary session', async () => {
  const m = manager()
  try {
    const run = await m.runOneShot({ prompt: [{ type: 'text', text: 'tool please' }], cwd: process.cwd() })
    const result = await run.result
    assert.equal(result.stopReason, 'completed')
    assert.deepEqual(result.output, [{ type: 'text', text: 'Hello world' }])
    assert.equal(m.activeSessions, 0)
  } finally {
    await m.dispose()
  }
})

test('runOneShot routes permission requests through the supplied handler', async () => {
  const m = manager()
  const seen = []
  try {
    const run = await m.runOneShot({
      prompt: [{ type: 'text', text: 'permission please' }],
      cwd: process.cwd(),
      onPermission: async (params) => {
        seen.push(params)
        return { outcome: 'selected', optionId: 'allow-once' }
      },
    })
    const result = await run.result
    assert.equal(seen.length, 1)
    assert.equal(seen[0].toolCall.title, 'write_file')
    assert.equal(result.stopReason, 'completed')
    assert.equal(result.output[0].text, 'permission=selected:allow-onceHello world')
  } finally {
    await m.dispose()
  }
})

test('runOneShot cancellation sends session/cancel and resolves aborted', async () => {
  const m = manager()
  try {
    const controller = new AbortController()
    const run = await m.runOneShot({
      prompt: [{ type: 'text', text: 'cancel please' }],
      cwd: process.cwd(),
      signal: controller.signal,
    })
    controller.abort()
    const result = await run.result
    assert.equal(result.stopReason, 'aborted')
    assert.equal(m.activeSessions, 0)
  } finally {
    await m.dispose()
  }
})

test('process crash resolves the run with an error result and allows a later reconnect', async () => {
  const m = manager()
  try {
    const run = await m.runOneShot({ prompt: [{ type: 'text', text: 'crash' }], cwd: process.cwd() })
    const result = await run.result
    assert.equal(result.stopReason, 'error')
    assert.match(result.diagnostic ?? '', /exited|closed|cancel/i)
    assert.equal(m.ready, false)
    const connection = await m.ensureReady()
    assert.equal(connection.ready, true)
  } finally {
    await m.dispose()
  }
})

test('prompt failure returns an error stop reason rather than a successful result', async () => {
  const m = manager()
  try {
    const run = await m.runOneShot({ prompt: [{ type: 'text', text: 'fail' }], cwd: process.cwd() })
    const result = await run.result
    assert.equal(result.stopReason, 'error')
    assert.match(result.diagnostic ?? '', /fake prompt failure/)
  } finally {
    await m.dispose()
  }
})

test('manager enforces session capacity and supports native session resume', async () => {
  const m = manager({ maxSessions: 1 })
  try {
    const first = await m.openSession({ cwd: process.cwd() })
    assert.equal(m.activeSessions, 1)
    await assert.rejects(() => m.openSession({ cwd: process.cwd() }), (error) => {
      assert.equal(error.code, 'ACP_SESSION_CREATE_FAILED')
      return true
    })
    await m.closeSession(first.sessionId)
    assert.equal(m.activeSessions, 0)
    const resumed = await m.resumeSession({ sessionId: first.sessionId, cwd: process.cwd() })
    assert.equal(resumed.sessionId, first.sessionId)
    assert.equal(resumed.method, 'session/resume')
    assert.equal(m.activeSessions, 1)
  } finally {
    await m.dispose()
  }
})


test('ACP capability profile is an honest L3: L2 host capabilities + ACP native profile', () => {
  const capabilities = acpCapabilities()
  assert.deepEqual(validateCapabilities(capabilities), [])
  assert.equal(capabilities.tools.hostBridge, 'full')
  assert.equal(capabilities.permissions.userQuestions, true)
  assert.equal(capabilities.permissions.approval, true)
  assert.equal(capabilities.permissions.callIdCorrelation, true)
  assert.equal(capabilities.models.selection, true)
  assert.equal(capabilities.models.effort, true)
  assert.equal(capabilities.lifecycle.steer, true)
  assert.equal(capabilities.lifecycle.inject, true)
  assert.equal(capabilities.lifecycle.followupQueue, true)
  assert.equal(capabilities.interaction.steerModes, 'current-turn')
  assert.equal(capabilities.transcript.alignment, 'aligned')
  assert.equal(capabilities.extension.hostToolBridge, 'full')
  assert.equal(capabilities.extension.hooks, 'partial')
  assert.equal(capabilities.extension.mcpServers, 'full')
  assert.equal(capabilities.extension.plugins, 'partial')
  assert.equal(capabilities.input.images, true)
  assert.equal(capabilities.input.attachments, true)
  assert.equal(capabilities.native.profile, 'acp')
  assert.equal(capabilities.native.mcpServers, true)
  assert.equal(capabilities.native.redaction, true)
  assert.equal(capabilities.native.uiActivityProjection, true)
  assert.equal(capabilities.native.hooks, false)
  assert.equal(capabilities.native.plugins, false)
  assert.equal(deriveCompatLevel(capabilities), 'L3')
  const manifest = acpManifest({ core: { id: 'acp.test', displayName: 'Test', protocolVersion: 1 } })
  assert.equal(manifest.compatLevel, 'L3')
  assert.deepEqual(validateDriverManifest(manifest), [])
})

test('effective ACP capabilities follow negotiated Agent capabilities', () => {
  const effective = effectiveAcpCapabilities({
    sessionCapabilities: { resume: {}, close: {} },
    promptCapabilities: { image: true, embeddedContext: true },
    mcpCapabilities: { http: true, stdio: true },
  })
  assert.equal(effective.session.resume, true)
  assert.equal(effective.session.close, true)
  assert.equal(effective.input.images, true)
  assert.equal(effective.input.attachments, true)
  assert.equal(effective.mcp.http, true)
  const minimal = effectiveAcpCapabilities({ promptCapabilities: { image: false } })
  assert.equal(minimal.session.resume, false)
  assert.equal(minimal.input.images, false)
  assert.equal(minimal.input.attachments, false)
})


test('ACP subagent adapter composes with the generic provider and maps manager results', async () => {
  const descriptor = normalizeAcpCoreConfig({
    id: 'acp.test', command: process.execPath, args: [FAKE_AGENT],
    subagent: { enabled: true, provider: 'core.acp.test', allowedParentCores: ['claude-sdk'] },
  })
  const m = new AcpCoreManager(descriptor)
  const provider = createCoreSubagentProvider({
    profile: descriptor.subagent,
    adapter: createAcpSubagentAdapter({ manager: m }),
    resolveParentCore: () => 'claude-sdk',
  })
  try {
    const run = await provider.start({
      prompt: [{ type: 'text', text: 'tool please' }], cwd: process.cwd(),
      signal: new AbortController().signal, parent: { id: 'parent-session' },
    })
    assert.match(run.id, /^acp-subagent-/)
    assert.deepEqual(await run.result, { output: [{ type: 'text', text: 'Hello world' }], stopReason: 'completed' })
    await run.dispose()
  } finally {
    await m.dispose()
  }
  assert.equal(mapAcpManagerResult({ output: [], stopReason: 'blocked' }).stopReason, 'error')
  assert.equal(mapAcpManagerResult({ output: [], stopReason: 'max-tokens' }).stopReason, 'max-tokens')
})
