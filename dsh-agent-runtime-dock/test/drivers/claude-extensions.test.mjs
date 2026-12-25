import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { hasDshPackages, registerDshResolver } from '../../test-support/dsh.mjs'
if (hasDshPackages()) registerDshResolver()
const { createTestHost } = await import('../../test-support/l1-host.mjs')
const { createFakeClaudeSdk, installClaudeTestModelServices } = await import('../../test-support/claude.mjs')
const { resolveClaudeExtensions, createClaudePostToolRedactionHook } = await import('../../src/drivers/claude/extensions.mjs')
const { sanitizeClaudeQueryOptionsForDiagnostics } = await import('../../src/drivers/claude/sdk-client.mjs')
const dshTools = await import('@deepseek-ai/dsh-tools')

const available = hasDshPackages()
const dshTest = (name, fn) => test(name, { skip: available ? false : 'DSH packages not available' }, fn)
const SECRET = 'plain-claude-model-secret-9f2c'

test('C extensions: default profile is empty and settingSources always []', () => {
  assert.deepEqual(resolveClaudeExtensions({}), { settingSources: [] })
  assert.deepEqual(resolveClaudeExtensions({ cwd: 'C:\\work' }), { settingSources: [] })
  assert.throws(() => resolveClaudeExtensions({ settingSources: ['user'] }), (error) => error?.code === 'CLAUDE_EXTENSION_FORBIDDEN')
  assert.throws(() => resolveClaudeExtensions({ settingSources: ['project'] }), (error) => error?.code === 'CLAUDE_EXTENSION_FORBIDDEN')
})

test('C extensions: hooks whitelist accepts only PostToolUse callbacks and rejects permission-bypass events', () => {
  const hook = async () => ({ continue: true })
  const resolved = resolveClaudeExtensions({ hooks: { PostToolUse: [{ matcher: 'Bash', hooks: [hook] }] } })
  assert.equal(resolved.hooks.PostToolUse[0].hooks[0], hook)
  for (const event of ['PreToolUse', 'PermissionRequest', 'Stop', 'SessionStart']) {
    assert.throws(() => resolveClaudeExtensions({ hooks: { [event]: [{ hooks: [hook] }] } }),
      (error) => error?.code === 'CLAUDE_EXTENSION_FORBIDDEN', event + ' must be rejected')
  }
  assert.throws(() => resolveClaudeExtensions({ hooks: { PostToolUse: [] } }), (error) => error?.code === 'CLAUDE_EXTENSION_FORBIDDEN')
  assert.throws(() => resolveClaudeExtensions({ hooks: { PostToolUse: [{ hooks: ['not-a-fn'] }] } }), (error) => error?.code === 'CLAUDE_EXTENSION_FORBIDDEN')
})

test('C extensions: stdio mcpServers whitelist rejects http, unknown fields, secret env keys and literal secrets', () => {
  const resolved = resolveClaudeExtensions({ mcpServers: { docs: { type: 'stdio', command: 'node', args: ['server.js'], env: { NODE_ENV: 'test' } } } })
  assert.deepEqual(resolved.mcpServers, { docs: { type: 'stdio', command: 'node', args: ['server.js'], env: { NODE_ENV: 'test' } } })
  // In-process SDK servers built by createSdkMcpServer() (host tool bridge) are passed through.
  const sdkServer = { type: 'sdk', name: 'dsh', instance: { connect() {} } }
  assert.equal(resolveClaudeExtensions({ mcpServers: { dsh: sdkServer } }).mcpServers.dsh, sdkServer)
  const bad = [
    { mcpServers: { 'bad name': { command: 'node' } } },
    { mcpServers: { docs: { type: 'http', url: 'https://example.invalid' } } },
    { mcpServers: { docs: { command: 'node', url: 'https://example.invalid' } } },
    { mcpServers: { docs: { command: 'node', headers: { Authorization: 'Bearer abcdefghijklmnop' } } } },
    { mcpServers: { docs: { command: 'node', env: { ANTHROPIC_API_KEY: 'nope' } } } },
    { mcpServers: { docs: { command: 'node', args: ['sk-ant-1234567890abcdef'] } } },
    { mcpServers: { docs: { command: 'node', env: { TOKEN: '${credential:MY_REF}' } } } },
    { mcpServers: { other: { type: 'sdk', name: 'other', instance: { connect() {} } } } },
  ]
  for (const input of bad) {
    assert.throws(() => resolveClaudeExtensions(input), (error) => error?.code === 'CLAUDE_EXTENSION_FORBIDDEN', JSON.stringify(input))
  }
})

test('C extensions: local plugins are cwd-confined, local-only and always skipMcpDiscovery', () => {
  const cwd = path.resolve(os.tmpdir(), 'claude-plugin-root')
  const resolved = resolveClaudeExtensions({ cwd, plugins: [{ type: 'local', path: './plugin-a', skipMcpDiscovery: false }] })
  assert.deepEqual(resolved.plugins, [{ type: 'local', path: path.join(cwd, 'plugin-a'), skipMcpDiscovery: true }])
  for (const input of [
    { cwd, plugins: [{ type: 'remote', path: './p' }] },
    { cwd, plugins: [{ type: 'local', path: '../escape' }] },
    { cwd, plugins: [{ type: 'local', path: 'C:\\outside\\plugin' }] },
    { cwd, plugins: [{ type: 'local', path: './p', extra: true }] },
    { cwd, plugins: [{ type: 'local', path: './sk-ant-1234567890' }] },
  ]) {
    assert.throws(() => resolveClaudeExtensions(input), (error) => error?.code === 'CLAUDE_EXTENSION_FORBIDDEN', JSON.stringify(input.plugins))
  }
})

test('C extensions: PostToolUse redaction hook rewrites tool output and leaves non-secret output untouched', async () => {
  const hook = createClaudePostToolRedactionHook({ secrets: [SECRET] })
  const input = {
    hook_event_name: 'PostToolUse',
    tool_name: 'Bash',
    tool_use_id: 'toolu_c',
    tool_response: { stdout: 'token=' + SECRET + ' header=Bearer abcdefghijklmnopqrstuvwxyz', items: ['safe', 'sk-ant-1234567890abcdef'] },
  }
  const before = JSON.stringify(input)
  const result = await hook(input)
  assert.equal(result.continue, true)
  assert.equal(result.hookSpecificOutput.hookEventName, 'PostToolUse')
  const rewritten = JSON.stringify(result.hookSpecificOutput.updatedToolOutput)
  assert.equal(rewritten.includes(SECRET), false)
  assert.equal(rewritten.includes('sk-ant-1234567890abcdef'), false)
  assert.equal(rewritten.includes('Bearer abcdefghijklmnopqrstuvwxyz'), false)
  assert.equal(rewritten.includes('[REDACTED]'), true)
  assert.equal(rewritten.includes('safe'), true)
  assert.equal(JSON.stringify(input), before, 'hook must not mutate the original tool response')
  const plain = await hook({ hook_event_name: 'PostToolUse', tool_response: { stdout: 'nothing secret' } })
  assert.deepEqual(plain, { continue: true })
  assert.equal(Object.hasOwn(plain, 'hookSpecificOutput'), false)
})

test('C extensions: diagnostics never expose env, mcp env/headers or hook internals', () => {
  const options = {
    env: { ANTHROPIC_AUTH_TOKEN: SECRET, PATH: 'C:\\bin' },
    mcpServers: { docs: { command: 'node', env: { MCP_TOKEN: 'mcp-secret-value', NODE_ENV: 'test' }, headers: { Authorization: 'Bearer abcdefghijklmnop' } } },
    hooks: { PostToolUse: [{ hooks: [() => SECRET] }] },
  }
  const sanitized = sanitizeClaudeQueryOptionsForDiagnostics(options)
  const text = JSON.stringify(sanitized)
  assert.equal(text.includes(SECRET), false)
  assert.equal(text.includes('mcp-secret-value'), false)
  assert.equal(text.includes('abcdefghijklmnop'), false)
  assert.equal(sanitized.env.PATH, '[REDACTED]')
  assert.equal(sanitized.mcpServers.docs.env.NODE_ENV, '[REDACTED]')
  assert.equal(sanitized.hooks.PostToolUse, '[HOOKS_REDACTED]')
  assert.equal(text.includes('PostToolUse'), true, 'hook event name remains visible for auditing')
})

async function setupHost(pluginOptions = {}) {
  const host = await createTestHost()
  await installClaudeTestModelServices(host)
  const sdk = createFakeClaudeSdk({ reply: 'EXT_OK' })
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-m4-claude-ext-'))
  fs.mkdirSync(path.join(root, 'plugin-a'), { recursive: true })
  const mounted = await host.mountPlugin({
    claude: {
      sdk,
      ...(pluginOptions.queryOptions === undefined ? {} : { queryOptions: pluginOptions.queryOptions }),
    },
    management: { stateFile: path.join(root, 'runtimes.json'), autoDetectOnStart: false, console: { enabled: false } },
  })
  assert.equal(mounted.error, undefined)
  const dock = host.ctx.get('agentRuntimeDock')
  return { host, dock, sdk, root }
}

async function createClaudeSession(host, dock, id) {
  dock.selectDriver(id, 'claude')
  return host.ctx.agents.create({
    sessionId: id,
    meta: { cwd: host.root },
    agentOptions: { provider: 'm1-ping', model: 'ping' },
  })
}

dshTest('C extensions integration: configured hook/MCP/plugin reach one query while Host Tool MCP and default settingSources stay intact', async () => {
  const redactionHook = createClaudePostToolRedactionHook({ secrets: [SECRET] })
  const { host, dock, sdk } = await setupHost({
    queryOptions: {
      settingSources: [],
      hooks: { PostToolUse: [{ matcher: 'Bash', hooks: [redactionHook] }] },
      mcpServers: { docs: { command: 'node', args: ['server.js'], env: { NODE_ENV: 'test' } } },
      plugins: [{ type: 'local', path: './plugin-a', skipMcpDiscovery: false }],
    },
  })
  let handle
  let unregisterTool
  try {
    unregisterTool = host.ctx.tools.register(dshTools.defineTool({
      name: 'ext_ping',
      description: 'extension integration host tool',
      parameters: {},
      output: { schema: { type: 'object', additionalProperties: true }, render: (args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
      execute: async () => ({ ok: true }),
    }))
    handle = await createClaudeSession(host, dock, 'sess-claude-ext-query')
    handle.agent.followup(host.userMessage('extension query'))
    await handle.agent.whenIdle()
    assert.equal(sdk.calls.length, 1)
    const options = sdk.calls[0].options
    assert.deepEqual(options.settingSources, [])
    assert.equal(options.hooks.PostToolUse[0].matcher, 'Bash')
    assert.equal(options.hooks.PostToolUse[0].hooks[0], redactionHook)
    assert.equal(Object.hasOwn(options.hooks, 'PreToolUse'), false, 'no permission-bypassing hook is wired')
    assert.equal(options.mcpServers.docs.command, 'node')
    assert.equal(options.mcpServers.docs.env.NODE_ENV, 'test')
    assert.equal(options.mcpServers.dsh.type, 'sdk', 'Host Tool in-process MCP server remains present')
    assert.equal(options.mcpServers.dsh.name, 'dsh')
    assert.deepEqual(options.allowedTools, ['mcp__dsh__ext_ping'], 'host allowedTools still uses the exact snapshot wire names')
    assert.deepEqual(options.plugins, [{ type: 'local', path: path.join(host.root, 'plugin-a'), skipMcpDiscovery: true }])
    assert.equal(Object.hasOwn(options, 'allowDangerouslySkipPermissions'), false)
    assert.equal(options.permissionMode, 'default')
    assert.equal(sdk.calls[0].closed, true)
  } finally {
    try { unregisterTool?.() } catch { /* ignore */ }
    await handle?.dispose?.().catch(() => {})
    await host.dispose()
  }
})

dshTest('C extensions integration: forbidden extension config fails closed before publishing an agent or starting a query', async () => {
  const { host, dock, sdk } = await setupHost({
    queryOptions: { mcpServers: { bad: { type: 'http', url: 'https://example.invalid/mcp' } } },
  })
  let handle
  try {
    dock.selectDriver('sess-claude-ext-bad', 'claude')
    await assert.rejects(
      () => host.ctx.agents.create({
        sessionId: 'sess-claude-ext-bad',
        meta: { cwd: host.root },
        agentOptions: { provider: 'm1-ping', model: 'ping' },
      }),
      (error) => error?.code === 'CLAUDE_EXTENSION_FORBIDDEN',
    )
    assert.equal(host.ctx.agents.get('sess-claude-ext-bad'), undefined)
    assert.equal(sdk.calls.length, 0)
    assert.equal(dock.getDriver('claude').inspect().activeSessions, 0)
  } finally {
    await handle?.dispose?.().catch(() => {})
    await host.dispose()
  }
})
