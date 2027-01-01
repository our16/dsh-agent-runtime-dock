import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
import { createManagementConsole } from '../../src/management/console-server.mjs'
import { buildTranscriptView, buildActivityView } from '../../src/runtime/transcript-projector.mjs'
import { buildCapabilityMatrix, summarizeCapabilityMatrix } from '../../src/runtime/capability-matrix.mjs'
import {
  DOCK_SETTINGS_TREE, DOCK_SETTINGS_ENTRY_POINT, annotateSettingsTree,
  buildDockSettingsDescriptor,
} from '../../src/management/settings-descriptor.mjs'

const TOKEN = 'console-ui-token'
const SECRET = 'sk-console-ui-secret-1234567890'
const RAW_SECRET = 'console-ui-raw-secret-value'
const UI_PATH = new URL('../../ui/console.html', import.meta.url)
const PACKAGE_PATH = new URL('../../package.json', import.meta.url)
const CLIENT_PATH = new URL('../../client.js', import.meta.url)

function sessionEvents(sessionId) {
  return [
    { seq: 1, sessionId, type: 'turn/start', data: { turn: 1 } },
    { seq: 2, sessionId, type: 'user/message', data: { message: { role: 'user', content: [
      { type: 'text', text: 'hello' },
      { type: 'image', mediaType: 'image/png', attachmentId: 'att-1', width: 8, height: 8 },
    ] } } },
    { seq: 3, sessionId, type: 'step/start', data: { turn: 1, step: 1 } },
    { seq: 4, sessionId, type: 'tool/call', data: { callId: 'dsh-call-1', name: 'read_file', arguments: '{"path":"a.txt"}' } },
    { seq: 5, sessionId, type: 'plugin:agent-driver/claude-tool', data: { dshCallId: 'dsh-call-1', tool: 'read_file', phase: 'started', status: 'started', token: RAW_SECRET, apiKey: SECRET } },
    { seq: 6, sessionId, type: 'plugin:agent-driver/claude-tool', data: { dshCallId: 'dsh-call-1', tool: 'read_file', phase: 'completed', status: 'completed' } },
    { seq: 7, sessionId, type: 'tool/result', data: { callId: 'dsh-call-1', result: 'ok', isError: false } },
    { seq: 8, sessionId, type: 'approval/asked', data: { callId: 'dsh-call-1', title: 'allow read_file?' } },
    { seq: 9, sessionId, type: 'approval/decided', data: { callId: 'dsh-call-1', decision: 'allow' } },
    { seq: 10, sessionId, type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: 'done ' + SECRET }] } } },
    { seq: 11, sessionId, type: 'plugin:agent-driver/question', data: { id: 'q-1', requestId: 'q-req-1', questions: [
      { id: 'q-pick', header: 'Choice', question: 'Pick one', options: [{ label: 'A', value: 'a' }, { label: 'B', value: 'b' }], multiSelect: false },
      { id: 'q-text', header: 'Note', question: 'Why?', options: [] },
    ] } },
    { seq: 12, sessionId, type: 'user/question', data: { id: 'q-2', question: 'Free text?', answer: 'because' } },
    { seq: 13, sessionId, type: 'turn/end', data: { turn: 1, reason: 'completed' } },
  ]
}

function makeCapabilities(overrides = {}) {
  return {
    session: { create: true, resume: true, createFromData: true, importNative: false, forkNative: 'unsupported', listNative: false, deleteNative: false },
    events: { canonical: true, persistedPluginRecords: true, nativeToolActivity: true },
    tools: { hostBridge: 'full', nativeTools: true, parallelCalls: false, additionalContexts: false },
    permissions: { approval: true, callIdCorrelation: true, policyMapping: true, userQuestions: true },
    input: { text: true, images: true, attachments: true },
    models: { selection: true, dynamicDirectory: false, effort: true },
    lifecycle: { interrupt: true, steer: true, inject: true, followupQueue: true, maintenance: false, cancelOnDispose: true },
    native: { configSources: false, plugins: false, hooks: false, mcpServers: false, redaction: true, uiActivityProjection: true },
    ...overrides,
  }
}

function makeDrivers() {
  const claude = makeCapabilities({ extension: { hooks: 'partial', mcpServers: 'none', plugins: 'declared' } })
  const pi = makeCapabilities({
    tools: { hostBridge: 'declared', nativeTools: true, parallelCalls: true, additionalContexts: true },
    permissions: { approval: true, callIdCorrelation: false, policyMapping: false, userQuestions: false },
    models: { selection: false, dynamicDirectory: true, effort: false },
    lifecycle: { interrupt: true, steer: false, inject: false, followupQueue: false, maintenance: false, cancelOnDispose: true },
    extension: { hooks: 'none', mcpServers: 'none', plugins: 'none' },
  })
  return [
    { manifest: { id: 'claude', displayName: 'Claude', version: '1.0.0', compatLevel: 'L2', capabilities: claude } },
    { manifest: { id: 'pi', displayName: 'Pi', version: '1.0.0', compatLevel: 'L1', capabilities: pi } },
  ]
}

const EVIDENCE = {
  claude: { 'lifecycle.steer': 'partial', 'extension.hooks': 'partial' },
  pi: { 'extension.hooks': 'unsupported' },
}

async function withConsole(options, fn) {
  const manager = { getModelStatus: async () => ({ available: false }) }
  const handle = await createManagementConsole({ manager, host: '127.0.0.1', port: 0, token: TOKEN, ...options })
  try { return await fn(handle) } finally { await handle.close() }
}

async function getJson(handle, pathname, headers = { 'x-management-token': TOKEN }) {
  const res = await fetch(handle.url + pathname.slice(1), { headers })
  const text = await res.text()
  let body
  try { body = JSON.parse(text) } catch { body = text }
  return { status: res.status, body, text }
}

function flattenTree(tree) {
  const byId = {}
  const walk = (node) => {
    byId[node.id] = node
    for (const child of [...(node.children ?? []), ...(node.fields ?? [])]) walk(child)
  }
  for (const node of tree) walk(node)
  return byId
}

test('console-ui: transcript and activity rebuild independently from durable events and plugin records', async () => {
  const s1Events = sessionEvents('s1')
  const s2Events = sessionEvents('s2').map((event) => event.seq === 2
    ? { ...event, data: { message: { role: 'user', content: [{ type: 'text', text: 'other session message' }] } } }
    : event)
  const rawTranscript = buildTranscriptView(s1Events)
  const rawActivity = buildActivityView(s1Events)
  await withConsole({ eventSource: [...s1Events, ...s2Events] }, async (handle) => {
    const page = await fetch(handle.url)
    assert.equal(page.status, 200)
    const html = await page.text()
    assert.match(html, /data-tab="settings"/)
    assert.match(html, /\/api\/management\/transcript/)

    const first = await getJson(handle, '/api/management/transcript?sessionId=s1')
    assert.equal(first.status, 200)
    assert.equal(first.body.sessionId, 's1')
    assert.equal(first.body.rebuilt, true)
    assert.equal(first.body.available, true)
    assert.equal(first.body.eventCount, s1Events.length)
    assert.equal(first.body.messages.length, rawTranscript.messages.length)
    assert.equal(first.body.toolCalls.length, rawTranscript.toolCalls.length)
    assert.equal(first.body.questions.length, rawTranscript.questions.length)
    assert.equal(first.body.hostToolAudits.length, rawTranscript.hostToolAudits.length)
    assert.deepEqual(first.body.messages.map((message) => message.role), ['user', 'assistant'])
    assert.equal(first.body.toolCalls[0].callId, 'dsh-call-1')
    assert.equal(first.body.toolCalls[0].name, 'read_file')
    assert.equal(first.body.toolCalls[0].result, 'ok')
    assert.equal(first.body.toolCalls[0].approvalAskedSeq, 8)
    assert.equal(first.body.toolCalls[0].approvalDecidedSeq, 9)
    assert.deepEqual(first.body.hostToolAudits.map((audit) => audit.seq), [5, 6])
    assert.ok(first.body.hostToolAudits.every((audit) => audit.type === 'plugin:agent-driver/claude-tool'))
    assert.ok(JSON.stringify(first.body.messages).includes('att-1'), 'attachment metadata stays without base64')
    assert.equal(first.text.includes(SECRET), false)
    assert.equal(first.text.includes(RAW_SECRET), false)
    assert.equal(first.text.includes('other session message'), false)
    assert.equal(first.body.messages[1].message.content[0].text, 'done [REDACTED]')

    const second = await getJson(handle, '/api/management/transcript?sessionId=s1')
    assert.deepEqual(second.body, first.body)

    const activity = await getJson(handle, '/api/management/activity?sessionId=s1')
    assert.equal(activity.status, 200)
    assert.equal(activity.body.rebuilt, true)
    assert.equal(activity.body.eventCount, s1Events.length)
    assert.equal(activity.body.activities.length, rawActivity.activities.length)
    assert.ok(activity.body.activities.some((item) => item.type === 'turn/start' && item.turn === 1))
    assert.ok(activity.body.activities.some((item) => item.type === 'step/start' && item.step === 1))
    assert.ok(activity.body.activities.some((item) => item.type === 'approval/asked'))
    assert.ok(activity.body.activities.some((item) => item.type === 'approval/decided'))
    assert.ok(activity.body.activities.some((item) => item.type === 'turn/end' && item.reason === 'completed'))
    const audits = activity.body.activities.filter((item) => item.type === 'host-tool.audit')
    assert.equal(audits.length, 2)
    assert.ok(audits.every((audit) => audit.recordType === 'plugin:agent-driver/claude-tool'))
    assert.equal(activity.text.includes(SECRET), false)
    assert.equal(activity.text.includes(RAW_SECRET), false)
    assert.equal(activity.text.includes('other session message'), false)
    const again = await getJson(handle, '/api/management/activity?sessionId=s1')
    assert.deepEqual(again.body, activity.body)

    const other = await getJson(handle, '/api/management/transcript?sessionId=none')
    assert.equal(other.body.messages.length, 0)
    assert.equal(other.body.eventCount, 0)

    assert.equal((await getJson(handle, '/api/management/transcript')).status, 400)
    assert.equal((await getJson(handle, '/api/management/activity')).status, 400)
    const post = await fetch(handle.url + 'api/management/transcript?sessionId=s1', { method: 'POST', headers: { 'x-management-token': TOKEN } })
    assert.equal(post.status, 404)
    const unauthorized = await fetch(handle.url + 'api/management/transcript?sessionId=s1')
    assert.equal(unauthorized.status, 401)
  })
})

test('console-ui: question endpoint merges durable lifecycle and live questions with capability status', async () => {
  await withConsole({
    eventSource: async () => sessionEvents('s1'),
    questionSource: async (sessionId) => (sessionId === 's1' ? [
      { requestId: 'q-req-1', status: 'open', questions: [{ id: 'q-pick', header: 'Choice', question: 'Pick one', options: [{ label: 'A', value: 'a' }, { label: 'B', value: 'b' }] }], token: RAW_SECRET },
      { id: 'q-live-2', prompt: 'Continue?', options: ['yes', 'no'], multiSelect: true, status: 'pending' },
      { id: 'q-live-3', prompt: 'Timed out?', status: 'timedOut' },
    ] : []),
    drivers: makeDrivers(),
    capabilityEvidence: EVIDENCE,
  }, async (handle) => {
    const res = await getJson(handle, '/api/management/questions?sessionId=s1')
    assert.equal(res.status, 200)
    assert.equal(res.body.rebuilt, true)
    assert.equal(res.body.available, true)
    assert.equal(res.body.capability['permissions.userQuestions'].claude, 'supported')
    assert.equal(res.body.capability['permissions.userQuestions'].pi, 'unsupported')
    assert.deepEqual(res.body.questions.map((question) => question.id), ['q-1', 'q-2', 'q-live-2', 'q-live-3'])
    const byId = Object.fromEntries(res.body.questions.map((question) => [question.id, question]))
    const persisted = byId['q-1']
    assert.equal(persisted.origin, 'persisted')
    assert.equal(persisted.seq, 11)
    assert.equal(persisted.status, 'open')
    assert.equal(persisted.parts.length, 2)
    assert.equal(persisted.parts[0].prompt, 'Pick one')
    assert.deepEqual(persisted.parts[0].options.map((option) => option.label), ['A', 'B'])
    assert.equal(persisted.parts[0].multiSelect, false)
    assert.equal(persisted.parts[1].allowText, true)
    assert.equal(persisted.multiSelect, false)
    assert.equal(byId['q-2'].status, 'answered')
    assert.equal(byId['q-2'].answer, 'because')
    const liveText = byId['q-live-2']
    assert.equal(liveText.origin, 'live')
    assert.equal(liveText.status, 'open')
    assert.equal(liveText.multiSelect, true)
    assert.deepEqual(liveText.options.map((option) => option.label), ['yes', 'no'])
    assert.equal(byId['q-live-3'].status, 'timeout')
    assert.equal(res.text.includes(RAW_SECRET), false)
    assert.equal(res.text.includes(SECRET), false)

    const empty = await getJson(handle, '/api/management/questions?sessionId=none')
    assert.equal(empty.status, 200)
    assert.deepEqual(empty.body.questions, [])
    assert.equal((await getJson(handle, '/api/management/questions')).status, 400)
    const unauthorized = await fetch(handle.url + 'api/management/questions?sessionId=s1')
    assert.equal(unauthorized.status, 401)
  })
})

test('console-ui: capability endpoint returns the tri-state matrix from manifests and verified evidence', async () => {
  const drivers = makeDrivers()
  const expected = buildCapabilityMatrix(drivers, EVIDENCE)
  await withConsole({ drivers: () => drivers, capabilityEvidence: EVIDENCE }, async (handle) => {
    const res = await getJson(handle, '/api/management/capabilities')
    assert.equal(res.status, 200)
    assert.deepEqual(res.body.matrix, expected)
    assert.deepEqual(res.body.summary, summarizeCapabilityMatrix(expected))
    assert.equal(res.body.driverCount, 2)
    assert.ok(res.body.matrix.claude.supported.includes('session.create'))
    assert.ok(res.body.matrix.claude.partial.includes('lifecycle.steer'))
    assert.ok(res.body.matrix.claude.unsupported.includes('native.hooks'))
    assert.ok(res.body.matrix.pi.unsupported.includes('permissions.userQuestions'))
    assert.equal(res.body.matrix.claude.compatLevel, 'L2')
    assert.equal(res.body.matrix.pi.compatLevel, 'L1')
    assert.equal(res.text.includes(SECRET), false)
    const unauthorized = await fetch(handle.url + 'api/management/capabilities')
    assert.equal(unauthorized.status, 401)
  })
  await withConsole({}, async (handle) => {
    const res = await getJson(handle, '/api/management/capabilities')
    assert.equal(res.status, 200)
    assert.deepEqual(res.body.matrix, {})
    assert.equal(res.body.driverCount, 0)
  })
})

test('console-ui: settings descriptor extends the existing settings entry point and reports unsupported status instead of invalid options', async () => {
  const drivers = makeDrivers()
  const events = sessionEvents('s1')
  await withConsole({
    drivers,
    capabilityEvidence: EVIDENCE,
    eventSource: events,
    secrets: [RAW_SECRET],
    settingsDescriptor: async (matrix) => {
      assert.ok(matrix.claude)
      return { values: {
        model: { providerId: 'deepseek-official', modelId: 'deepseek-flash', credentials: { secretRef: 'DEEPSEEK_API_KEY', configured: true, apiKey: SECRET } },
        runtime: { envOverrides: { OPENAI_API_KEY: SECRET, HTTP_PROXY: 'http://127.0.0.1:7890' } },
        note: 'raw ' + RAW_SECRET,
      } }
    },
  }, async (handle) => {
    const res = await getJson(handle, '/api/management/settings')
    assert.equal(res.status, 200)
    const body = res.body
    assert.equal(body.entryPoint, '@deepseek-ai/dsh-client-ui-settings-agent-loop')
    assert.equal(body.namespace, 'agent-loop')
    assert.equal(body.redacted, true)
    assert.deepEqual(body.tree.map((node) => node.id), ['general', 'agent-runtime', 'models', 'tools', 'extensions', 'advanced'])
    const byId = flattenTree(body.tree)
    for (const id of ['agent-runtime.driver', 'agent-runtime.session', 'agent-runtime.behavior', 'models.providers', 'models.models', 'models.effort', 'tools.host-tools', 'tools.permissions', 'extensions.hooks', 'extensions.mcp', 'extensions.plugins']) {
      assert.ok(byId[id], 'missing settings node ' + id)
    }
    assert.equal(byId['agent-runtime.driver'].label, 'Driver')
    assert.equal(byId['agent-runtime.session'].label, 'Session')
    assert.equal(byId['agent-runtime.behavior'].label, 'Runtime Behavior')
    assert.equal(byId['models.providers'].label, 'Providers')
    assert.equal(byId['models.models'].label, 'Models')
    assert.equal(byId['models.effort'].label, 'Effort')
    assert.equal(byId['tools.host-tools'].label, 'Host Tools')
    assert.equal(byId['tools.permissions'].label, 'Permissions')
    assert.equal(byId['extensions.hooks'].label, 'Hooks')
    assert.equal(byId['extensions.mcp'].label, 'MCP Servers')
    assert.equal(byId['extensions.plugins'].label, 'Plugins')
    assert.equal(byId['session.create'].status, 'supported')
    assert.equal(byId['session.create'].editable, true)
    assert.equal(byId['lifecycle.steer'].status, 'partial')
    assert.equal(byId['lifecycle.steer'].editable, false)
    assert.match(byId['lifecycle.steer'].statusReason, /partially supported/)
    assert.equal(byId['lifecycle.inject'].status, 'partial')
    assert.equal(byId['extensions.hooks'].status, 'partial')
    assert.equal(byId['extension.hooks'].status, 'partial')
    assert.equal(byId['extensions.mcp'].status, 'unsupported')
    assert.equal(byId['extensions.mcp'].editable, false)
    assert.match(byId['extensions.mcp'].statusReason, /unsupported/)
    assert.equal(byId['extension.mcpServers'].status, 'unsupported')
    assert.equal(byId['extension.mcpServers'].editable, false)
    assert.match(byId['extension.mcpServers'].statusReason, /unsupported/)
    for (const node of Object.values(byId)) {
      if (node.status === 'unsupported' && Array.isArray(node.options)) assert.equal(node.options.length, 0)
    }
    assert.equal(res.text.includes(SECRET), false)
    assert.equal(res.text.includes(RAW_SECRET), false)
    assert.equal(body.values.runtime.envOverrides.HTTP_PROXY, 'http://127.0.0.1:7890')
    assert.equal(res.text.includes('[REDACTED]'), true)
    assert.equal(body.hostToolAudits.length, 2)
    assert.equal(body.hostToolAudits[0].data.dshCallId, 'dsh-call-1')
    assert.equal(JSON.stringify(body.hostToolAudits).includes(RAW_SECRET), false)
    assert.equal(body.values.model.credentials.secretRef, 'DEEPSEEK_API_KEY')
    assert.equal(body.values.model.credentials.apiKey, '[REDACTED]')
    assert.equal(body.values.runtime.envOverrides.OPENAI_API_KEY, '[REDACTED]')
  })
  await withConsole({}, async (handle) => {
    const res = await getJson(handle, '/api/management/settings')
    assert.equal(res.status, 200)
    assert.equal(res.body.entryPoint, '@deepseek-ai/dsh-client-ui-settings-agent-loop')
    assert.equal(res.body.tree.length, 6)
    assert.equal(res.body.hostToolAudits.length, 0)
    const runtime = res.body.tree.find((node) => node.id === 'agent-runtime')
    assert.equal(runtime.children.find((node) => node.id === 'agent-runtime.session').status, 'unsupported')
  })
})

test('console-ui: settings values use safe manager snapshots and read-only ctx.settings/configForms data', async () => {
  const manager = {
    getModelStatus: async () => ({ available: true, config: { providerId: 'deepseek-official', modelId: 'deepseek-flash', parameters: { temperature: 0.2 }, credentials: { configured: true, secretRef: 'DEEPSEEK_API_KEY', apiKey: SECRET } } }),
    registry: { list: () => [{ id: 'claude-code', name: 'Claude Code', config: { enabled: true, customPath: 'C:/x/claude.cmd', timeoutMs: 5000, exitPolicy: 'terminate', extraArgs: [], autoDetectUpdates: false, envOverrides: { OPENAI_API_KEY: SECRET, HTTP_PROXY: 'http://127.0.0.1:7890' } } }] },
    ctx: { configForms: { get: (ns) => ns === 'agent-loop' ? { snapshot: () => ({ maxParallelToolCalls: 3 }) } : undefined } },
    defaultDriver: 'claude',
  }
  const handle = await createManagementConsole({ manager, host: '127.0.0.1', port: 0, token: TOKEN })
  try {
    const res = await getJson(handle, '/api/management/settings')
    assert.equal(res.status, 200)
    assert.equal(res.body.values.model.modelId, 'deepseek-flash')
    assert.equal(res.body.values.model.credentialConfigured, true)
    assert.equal(res.body.values.model.credentials, undefined)
    assert.equal(res.body.values.runtime.timeoutMs, 5000)
    assert.equal(res.body.values.runtime.envOverrides.OPENAI_API_KEY, '[REDACTED]')
    assert.equal(res.body.values.runtime.envOverrides.HTTP_PROXY, '[REDACTED]')
    assert.deepEqual(res.body.values.runtimes[0].envOverrideKeys.sort(), ['HTTP_PROXY', 'OPENAI_API_KEY'])
    assert.equal(res.body.values.dock.defaultDriver, 'claude')
    assert.deepEqual(res.body.values.agentLoop, { maxParallelToolCalls: 3 })
    assert.equal(res.text.includes(SECRET), false)
  } finally { await handle.close() }
})

test('console-ui: settings descriptor annotates the capability matrix without requiring DSH host globals', () => {
  const matrix = buildCapabilityMatrix(makeDrivers(), EVIDENCE)
  const tree = annotateSettingsTree(matrix)
  const flat = flattenTree(tree)
  assert.equal(flat['lifecycle.steer'].status, 'partial')
  assert.equal(flat['session.create'].status, 'supported')
  assert.equal(flat['extensions.hooks'].status, 'partial')
  assert.equal(flat['extensions.mcp'].status, 'unsupported')
  assert.equal(flat['extensions.mcp'].editable, false)
  assert.equal(flat['extensions.mcp'].statusReason.includes('unsupported'), true)
  const empty = annotateSettingsTree({})
  assert.equal(empty.find((node) => node.id === 'agent-runtime').children.find((node) => node.id === 'agent-runtime.session').status, 'unsupported')
  const descriptor = buildDockSettingsDescriptor(matrix, {})
  assert.equal(descriptor.entryPoint, DOCK_SETTINGS_ENTRY_POINT)
  assert.equal(descriptor.redacted, true)
  assert.ok(descriptor.unsupported.some((item) => item.id === 'extensions.mcp'))
  assert.equal(Array.isArray(DOCK_SETTINGS_TREE), true)
  assert.equal(typeof window, 'undefined', 'module import must not require DSH host globals')
})

test('client entry: classic browser script registers the Agent Runtime settings section and session driver slots', () => {
  const source = fs.readFileSync(CLIENT_PATH, 'utf8')
  const registrations = []
  const window = { __ModuleLoader__: { load(registration) { registrations.push(registration) } } }
  vm.runInNewContext(source, { window }, { filename: 'client.js' })
  assert.equal(registrations.length, 1)
  const [registration] = registrations
  assert.equal(typeof registration.factory, 'function')
  const fakeReact = { createElement() { return null }, useState() { return [] }, useEffect() {}, useCallback: (fn) => fn }
  const plugin = registration.factory((name) => { if (name === 'react') return fakeReact; throw new Error('unexpected shared module ' + name) })
  assert.equal(typeof plugin.apply, 'function')
  // `sessions` lets the client preserve the DSH per-session projection store across
  // our blank-session rebind (feature-detected; reload fallback when unavailable).
  assert.deepEqual(Array.from(plugin.inject), ['slots', 'sessions'])
  const slots = {
    items: [],
    inject(_name, callback) { return callback() },
    register(definition, component) { this.items.push({ definition, component }); return () => {} },
  }
  plugin.apply({ slots })
  assert.deepEqual(slots.items.map((item) => item.definition.name), ['settings.section', 'conversation.session.header.actions', 'conversation.input.left'])
  for (const item of slots.items) {
    assert.equal(item.definition.id, 'agent-runtime-dock')
    assert.equal(typeof item.component, 'function')
  }
  assert.equal(slots.items[0].definition.label(), 'Agent Runtime')

  // The default-driver picker must be a dark-environment custom listbox, not
  // a native <select> whose OS popup ignores the DSH dark theme.
  assert.equal(source.includes("h('select'"), false, 'default driver must not use a native select')
  for (const token of [
    'DefaultDriverPicker',
    'agent-runtime-dock-default-driver-menu',
    "role: 'listbox'",
    "role: 'option'",
    'aria-activedescendant',
    'createPortal',
    'menuItemActive',
    'menuItemCurrentActive',
    "colorScheme: 'dark'",
    'data-driver-version-support',
    'CLI 支持范围',
  ]) {
    assert.ok(source.includes(token), 'missing custom picker token ' + token)
  }

  const pkg = JSON.parse(fs.readFileSync(PACKAGE_PATH, 'utf8'))
  assert.equal(registration.id, pkg.name)
  assert.equal(pkg.exports['./client'], './client.js')
  assert.equal(pkg.dsh.client.platform, 'web')
  assert.ok(pkg.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-settings'))
  assert.ok(pkg.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-conversation'))
  assert.ok(pkg.files.includes('client.js'))
})

function createMiniHookRuntime() {
  const slots = []
  let index = 0
  let pendingEffects = []
  const depsEqual = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((value, i) => Object.is(value, b[i]))
  const React = {
    createElement(type, props, ...children) {
      const flat = []
      const visit = (child) => {
        if (Array.isArray(child)) { for (const item of child) visit(item); return }
        if (child === null || child === undefined || child === true || child === false) return
        flat.push(child)
      }
      visit(children)
      return { type, props: props ?? {}, children: flat }
    },
    useRef(initial) {
      const i = index++
      if (!(i in slots)) slots[i] = { current: initial }
      return slots[i]
    },
    useState(initial) {
      const i = index++
      if (!(i in slots)) slots[i] = { value: typeof initial === 'function' ? initial() : initial }
      const slot = slots[i]
      return [slot.value, (next) => { slot.value = typeof next === 'function' ? next(slot.value) : next }]
    },
    useCallback(fn, deps) {
      const i = index++
      const slot = slots[i]
      if (slot && depsEqual(slot.deps, deps)) return slot.fn
      slots[i] = { fn, deps }
      return fn
    },
    useEffect(fn, deps) {
      const i = index++
      const slot = slots[i]
      if (slot && depsEqual(slot.deps, deps)) return
      slots[i] = { deps }
      pendingEffects.push({ i, fn })
    },
  }
  function render(component, props) {
    index = 0
    pendingEffects = []
    const expand = (node) => {
      if (node === null || node === undefined || typeof node !== 'object') return node
      if (Array.isArray(node)) return node.map(expand)
      if (typeof node.type === 'function') return expand(node.type(node.props ?? {}))
      return { ...node, children: (node.children ?? []).map(expand) }
    }
    const tree = expand(component(props))
    const effects = pendingEffects
    pendingEffects = []
    for (const effect of effects) {
      const slot = slots[effect.i]
      if (typeof slot.cleanup === 'function') { try { slot.cleanup() } catch { /* ignore */ } }
      const cleanup = effect.fn()
      if (typeof cleanup === 'function') slot.cleanup = cleanup
      else delete slot.cleanup
    }
    return tree
  }
  return { React, render }
}

function walkNodes(tree, predicate, found = []) {
  if (tree === null || tree === undefined || typeof tree !== 'object') return found
  if (Array.isArray(tree)) { for (const item of tree) walkNodes(item, predicate, found); return found }
  if (predicate(tree)) found.push(tree)
  for (const child of tree.children ?? []) walkNodes(child, predicate, found)
  return found
}

function textOfNode(node) {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOfNode).join('')
  if (node && typeof node === 'object') return (node.children ?? []).map(textOfNode).join('')
  return ''
}

function mountClientWidget({ React, sandboxExtra = {}, fetchImpl }) {
  const registrations = []
  const window = { innerWidth: 1024, innerHeight: 768, __ModuleLoader__: { load(registration) { registrations.push(registration) } } }
  const document = { baseURI: 'http://localhost/', addEventListener() {}, removeEventListener() {} }
  const sandbox = { window, URL, fetch: fetchImpl, document, setInterval: () => 1, clearInterval() {}, ...sandboxExtra }
  vm.runInNewContext(fs.readFileSync(CLIENT_PATH, 'utf8'), sandbox, { filename: 'client.js' })
  assert.equal(registrations.length, 1)
  const plugin = registrations[0].factory((name) => {
    if (name === 'react') return React
    throw new Error('unexpected shared module ' + name)
  })
  const slots = { items: [], inject(_name, callback) { return callback() }, register(definition, component) { this.items.push({ definition, component }); return () => {} } }
  plugin.apply({ slots })
  return { slots }
}

test('client: SessionDriverChip renders a visible, dismissible role=alert hint after a failed switch and keeps it across polling', async () => {
  const runtime = createMiniHookRuntime()
  const HINT = '当前 DSH 模型 opencode-go/deepseek-v4.1-flash 的参数不被 OpenCode 支持：reasoningEffort（当前 reasoningEffort=medium）。请在 DSH 模型选择器改用兼容模型，或改选 dsh 驱动。'
  const state = {
    drivers: [{ id: 'native', displayName: 'dsh' }, { id: 'claude', displayName: 'Claude Code' }, { id: 'opencode', displayName: 'OpenCode' }],
    defaultDriver: 'native',
    sessionDrivers: {},
    session: { id: 's-1', selectedDriver: 'native', bindingDriver: 'native', effectiveDriver: 'native', blank: true, locked: false },
  }
  let pollCallback
  const requests = []
  const fetchImpl = async (url, init) => {
    requests.push({ url: String(url), init })
    if (init && init.method === 'POST') {
      return {
        ok: false, status: 500,
        async json() {
          return { error: { code: 'MODEL_INCOMPATIBLE', message: 'DSH model opencode-go/deepseek-v4.1-flash is not compatible with the opencode runtime', hint: HINT, details: { hint: HINT } } }
        },
      }
    }
    return { ok: true, status: 200, async json() { return JSON.parse(JSON.stringify(state)) } }
  }
  const { slots } = mountClientWidget({ React: runtime.React, fetchImpl, sandboxExtra: { setInterval: (fn) => { pollCallback = fn; return 1 } } })
  const chip = slots.items.find((item) => item.definition.name === 'conversation.session.header.actions').component
  const flush = () => new Promise((resolve) => setImmediate(resolve))
  let tree = runtime.render(chip, { sessionId: 's-1' })
  await flush()
  tree = runtime.render(chip, { sessionId: 's-1' })
  assert.equal(walkNodes(tree, (node) => node.props.role === 'alert').length, 0)
  const chipButton = walkNodes(tree, (node) => node.type === 'button' && node.props['aria-haspopup'] === 'listbox')[0]
  assert.ok(chipButton, 'chip trigger button must render')
  chipButton.props.onClick()
  tree = runtime.render(chip, { sessionId: 's-1' })
  const opencodeOption = walkNodes(tree, (node) => node.props.role === 'option' && textOfNode(node).includes('opencode'))[0]
  assert.ok(opencodeOption, 'driver menu must offer opencode')
  opencodeOption.props.onClick()
  await flush()
  tree = runtime.render(chip, { sessionId: 's-1' })
  const alerts = walkNodes(tree, (node) => node.props.role === 'alert')
  assert.equal(alerts.length, 1, 'failed switch must render one visible role=alert tip')
  assert.ok(textOfNode(alerts[0]).includes(HINT), 'tip must show the server hint text, not only a title tooltip')
  assert.ok(textOfNode(alerts[0]).includes('DSH model opencode-go/deepseek-v4.1-flash is not compatible'), 'tip keeps the original error message visible')
  assert.ok(walkNodes(alerts[0], (node) => node.type === 'button' && node.props['aria-label'] === '关闭错误提示').length === 1, 'tip must expose a close button')
  // Polling session state must not silently wipe the failed-switch tip.
  assert.equal(typeof pollCallback, 'function')
  pollCallback()
  await flush()
  tree = runtime.render(chip, { sessionId: 's-1' })
  assert.equal(walkNodes(tree, (node) => node.props.role === 'alert').length, 1)
  const close = walkNodes(tree, (node) => node.type === 'button' && node.props['aria-label'] === '关闭错误提示')[0]
  close.props.onClick()
  tree = runtime.render(chip, { sessionId: 's-1' })
  assert.equal(walkNodes(tree, (node) => node.props.role === 'alert').length, 0, 'close button must dismiss the tip')
  assert.equal(requests.some((request) => request.init && request.init.method === 'POST' && JSON.parse(request.init.body).driverId === 'opencode'), true)
})

test('client: SettingsSection shows a visible, dismissible role=alert tip when changing the default driver fails', async () => {
  const runtime = createMiniHookRuntime()
  const HINT = '所选驱动未注册或当前不可用。请刷新页面后重新选择驱动。'
  const state = {
    drivers: [{ id: 'native', displayName: 'dsh', features: [] }, { id: 'claude', displayName: 'Claude Code', features: [] }],
    defaultDriver: 'native',
    sessionDrivers: {},
    session: null,
  }
  const fetchImpl = async (url, init) => {
    if (init && init.method === 'POST') {
      return { ok: false, status: 400, async json() { return { error: { code: 'DRIVER_UNKNOWN', message: 'Driver "claude" is not registered', hint: HINT } } } }
    }
    return { ok: true, status: 200, async json() { return JSON.parse(JSON.stringify(state)) } }
  }
  const { slots } = mountClientWidget({ React: runtime.React, fetchImpl })
  const settings = slots.items.find((item) => item.definition.name === 'settings.section').component
  const flush = () => new Promise((resolve) => setImmediate(resolve))
  runtime.render(settings, {})
  await flush()
  let tree = runtime.render(settings, {})
  assert.equal(walkNodes(tree, (node) => node.props.role === 'alert').length, 0)
  const trigger = walkNodes(tree, (node) => node.type === 'button' && node.props.id === 'agent-runtime-dock-default-driver')[0]
  assert.ok(trigger, 'default driver picker must render')
  trigger.props.onClick()
  tree = runtime.render(settings, {})
  const claudeOption = walkNodes(tree, (node) => node.props.role === 'option' && textOfNode(node).includes('claude'))[0]
  assert.ok(claudeOption, 'default driver menu must offer claude')
  claudeOption.props.onClick()
  await flush()
  tree = runtime.render(settings, {})
  const alerts = walkNodes(tree, (node) => node.props.role === 'alert')
  assert.equal(alerts.length, 1, 'failed default-driver change must render a visible alert tip')
  assert.ok(textOfNode(alerts[0]).includes(HINT), 'settings tip must show the server hint')
  assert.ok(textOfNode(alerts[0]).includes('Driver "claude" is not registered'), 'settings tip keeps the original error message')
  const close = walkNodes(alerts[0], (node) => node.type === 'button' && node.props['aria-label'] === '关闭错误提示')[0]
  assert.ok(close, 'settings tip must have a close button')
  close.props.onClick()
  tree = runtime.render(settings, {})
  assert.equal(walkNodes(tree, (node) => node.props.role === 'alert').length, 0, 'settings close button must dismiss the tip')
})

test('console-ui: UI HTML contains Settings, Activity, Transcript and Question panels consuming the new APIs', () => {
  const html = fs.readFileSync(UI_PATH, 'utf8')
  for (const tab of ['runtime', 'settings', 'activity', 'transcript', 'question']) {
    assert.match(html, new RegExp('data-tab="' + tab + '"'))
  }
  for (const endpoint of ['/api/management/settings', '/api/management/capabilities', '/api/management/activity?sessionId=', '/api/management/transcript?sessionId=', '/api/management/questions?sessionId=']) {
    assert.ok(html.includes(endpoint), 'missing endpoint ' + endpoint)
  }
  for (const token of ['renderCapabilityMatrix', 'renderSettingsNode', 'renderHostToolAudits', 'renderActivity', 'renderTranscript', 'renderQuestions', 'hostToolAudits', 'host-tool.audit', 'dshCallId', '不提供无效选项', 'unsupported', 'permissions.userQuestions', 'multiSelect']) {
    assert.ok(html.includes(token), 'missing UI token ' + token)
  }
  for (const token of ['支持版本范围', '版本适配', '此版本不适配', 'versionSupport', 'versionCompatibility', 'versionSupportLine', 'versionCompatBadge', 'data-version-support-range', 'data-version-incompatible']) {
    assert.ok(html.includes(token), 'missing version range UI token ' + token)
  }
  assert.equal(html.includes('harness-caps'), false)
  assert.equal(html.includes('runtimes.json'), false)
  assert.equal((html.match(/id="harness-session"/g) || []).length, 1)
})

test('console-ui: inline management console script parses cleanly', () => {
  const html = fs.readFileSync(UI_PATH, 'utf8')
  const match = /<script>([\s\S]*?)<\/script>/.exec(html)
  assert.ok(match, 'console script block must exist')
  assert.doesNotThrow(() => new vm.Script(match[1], { filename: 'console.html#script' }))
})

test('console-ui: missing management token fails closed instead of allowing anonymous API access', async () => {
  const handle = await createManagementConsole({ manager: { getModelStatus: async () => ({ available: false }) }, host: '127.0.0.1', port: 0 })
  try {
    const res = await fetch(handle.url + 'api/management/model')
    assert.equal(res.status, 401)
    assert.equal((await res.json()).error.code, 'CONSOLE_UNAUTHORIZED')
  } finally {
    await handle.close()
  }
})

test('client: SettingsSection auto-refreshes, hides session list, and toggles subagent availability', async () => {
  const runtime = createMiniHookRuntime()
  let claudeEnabled = true
  let poll
  const requests = []
  const state = () => ({
    drivers: [
      { id: 'native', displayName: 'dsh', runtimeKind: 'dsh-native', features: [] },
      { id: 'claude', displayName: 'Claude Code', features: [], subagentSupported: true, subagentEnabled: claudeEnabled },
    ],
    defaultDriver: 'native',
    sessionDrivers: { 'session-1': 'claude' },
    session: null,
  })
  const fetchImpl = async (url, init) => {
    requests.push({ url: String(url), init })
    if (init && init.method === 'POST' && String(url).endsWith('/subagent-enabled')) {
      claudeEnabled = JSON.parse(init.body).enabled
      return { ok: true, status: 200, async json() { return state() } }
    }
    return { ok: true, status: 200, async json() { return state() } }
  }
  const { slots } = mountClientWidget({
    React: runtime.React,
    fetchImpl,
    sandboxExtra: { setInterval: (fn) => { poll = fn; return 1 }, clearInterval() {} },
  })
  const settings = slots.items.find((item) => item.definition.name === 'settings.section').component
  const flush = () => new Promise((resolve) => setImmediate(resolve))
  runtime.render(settings, {})
  await flush()
  let tree = runtime.render(settings, {})
  assert.equal(textOfNode(tree).includes('会话驱动选择'), false, 'session driver selection section must not be shown')
  assert.equal(walkNodes(tree, (node) => node.type === 'button' && textOfNode(node) === '刷新').length, 0, 'manual refresh button must be removed')
  assert.equal(typeof poll, 'function', 'settings must poll automatically')
  const before = requests.length
  poll()
  await flush()
  assert.ok(requests.length > before, 'automatic refresh must request state')
  tree = runtime.render(settings, {})
  const builtin = walkNodes(tree, (node) => node.props && node.props['data-subagent-builtin'] === 'native')[0]
  assert.ok(builtin, 'native driver must show a built-in subagent badge')
  assert.equal(textOfNode(builtin), '内置子代理')
  assert.equal(builtin.type, 'span', 'built-in badge must not be interactive')
  assert.equal(walkNodes(tree, (node) => node.props && node.props['data-subagent-enabled'] === 'native').length, 0, 'native must not expose a cancellable subagent switch')
  const toggle = walkNodes(tree, (node) => node.props && node.props['data-subagent-enabled'] === 'claude')[0]
  assert.ok(toggle, 'supported driver must show a subagent switch')
  assert.equal(toggle.props.checked, true, 'subagent switch defaults on')
  toggle.props.onChange({ target: { checked: false } })
  await flush()
  const post = requests.find((request) => request.init && request.init.method === 'POST' && request.url.endsWith('/subagent-enabled'))
  assert.ok(post, 'switch must call subagent-enabled endpoint')
  assert.deepEqual(JSON.parse(post.init.body), { driverId: 'claude', enabled: false })
  tree = runtime.render(settings, {})
  const nextToggle = walkNodes(tree, (node) => node.props && node.props['data-subagent-enabled'] === 'claude')[0]
  assert.equal(nextToggle.props.checked, false)
})
