import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import {
  buildUiApiErrorHint, buildUiState, createAgentRuntimeDockUiApi, persistUiConfig, readUiConfig, seedDockFromUiConfig,
  setUiDefaultDriver, setUiSessionDriver, UI_API_PREFIX, uiConfigPathFromStateFile, writeUiConfig,
} from '../../src/management/ui-api.mjs'

function makeFakeDock() {
  let defaultDriver = 'native'
  const sessionDrivers = new Map()
  const bindings = new Map()
  return {
    sessionDrivers,
    listDrivers: () => [
      { id: 'native', manifest: { displayName: 'Native Loop', compatLevel: 'L1' } },
      { id: 'claude', manifest: { displayName: 'Claude', compatLevel: 'L2', version: '0.1.0', runtime: { kind: 'claude' }, capabilities: { lifecycle: { steer: true }, permissions: { userQuestions: true }, input: { images: true }, tools: { hostBridge: 'full' } } } },
      { id: 'opencode', manifest: { displayName: 'OpenCode', compatLevel: 'L1' } },
    ],
    getDefaultDriver: () => defaultDriver,
    setDefaultDriver: (id) => { defaultDriver = id },
    getSelectedDriver: (sessionId) => sessionDrivers.get(sessionId),
    getBinding: (sessionId) => bindings.get(sessionId),
    bind(sessionId, driverId) { bindings.set(sessionId, driverId) },
    selectDriver(sessionId, driverId) {
      if (!['native', 'claude', 'opencode'].includes(driverId)) {
        throw Object.assign(new Error('Driver "' + driverId + '" is not registered'), { code: 'DRIVER_UNKNOWN' })
      }
      if (bindings.has(sessionId) && bindings.get(sessionId) !== driverId) {
        throw Object.assign(new Error('session is bound to ' + bindings.get(sessionId)), { code: 'DRIVER_SWITCH_FORBIDDEN' })
      }
      sessionDrivers.set(sessionId, driverId)
    },
    clearDriverSelection(sessionId) {
      if (bindings.has(sessionId)) {
        throw Object.assign(new Error('session is bound to ' + bindings.get(sessionId)), { code: 'DRIVER_SWITCH_FORBIDDEN' })
      }
      return sessionDrivers.delete(sessionId)
    },
  }
}

function tempConfigPath() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ui-api-'))
  return path.join(dir, 'ui-config.json')
}

test('ui-api: state exposes driver entries, default driver and a session effective/locked view', () => {
  const dock = makeFakeDock()
  const initial = buildUiState(dock)
  assert.deepEqual(initial.drivers.map((driver) => driver.id), ['native', 'claude', 'opencode'])
  assert.equal(initial.drivers[1].displayName, 'Claude')
  assert.equal(initial.drivers[1].compatLevel, 'L2')
  assert.equal(initial.drivers[1].runtimeKind, 'claude')
  assert.deepEqual(initial.drivers[1].features, ['steer', 'questions', 'images', 'host-tools'])
  assert.equal(initial.drivers[0].versionSupport.range, '>=0.4.0-rc.1 <0.5.0-0')
  assert.equal(initial.drivers[1].versionSupport.range, '>=0.0.0')
  assert.equal(initial.drivers[2].versionSupport.range, '>=0.0.0')
  assert.equal(initial.defaultDriver, 'native')
  assert.equal(initial.session, null)

  dock.sessionDrivers.set('blank-1', 'claude')
  const blank = buildUiState(dock, 'blank-1')
  assert.deepEqual(blank.session, { id: 'blank-1', selectedDriver: 'claude', bindingDriver: null, effectiveDriver: 'claude', blank: false, locked: false })
  dock.bind('bound-1', 'native')
  const bound = buildUiState(dock, 'bound-1')
  assert.equal(bound.session.locked, true)
  assert.equal(bound.session.effectiveDriver, 'native')
  assert.equal(bound.session.bindingDriver, 'native')
})

test('ui-api: blank session can switch driver and clear back to the default; bound session is refused', async () => {
  const dock = makeFakeDock()
  const configPath = tempConfigPath()
  const switched = await setUiSessionDriver(dock, configPath, 'blank-1', 'claude')
  assert.equal(switched.session.selectedDriver, 'claude')
  assert.equal(switched.session.effectiveDriver, 'claude')
  assert.equal(switched.session.locked, false)
  assert.equal(readUiConfig(configPath).sessionDrivers['blank-1'], 'claude')
  const cleared = await setUiSessionDriver(dock, configPath, 'blank-1', null)
  assert.equal(cleared.session.selectedDriver, null)
  assert.equal(cleared.session.effectiveDriver, 'native')
  assert.equal(readUiConfig(configPath).sessionDrivers['blank-1'], undefined)

  dock.bind('bound-1', 'native')
  await assert.rejects(
    () => setUiSessionDriver(dock, configPath, 'bound-1', 'claude'),
    (error) => error?.code === 'DRIVER_SWITCH_FORBIDDEN',
  )
  assert.equal(dock.getSelectedDriver('bound-1'), undefined)
  assert.equal(readUiConfig(configPath).sessionDrivers['bound-1'], undefined)
  await assert.rejects(() => setUiSessionDriver(dock, configPath, 'blank-1', 'nope'), (error) => error?.code === 'DRIVER_UNKNOWN')
})

test('ui-api: default driver mutation persists and is restored on the next start; stale selections are ignored', async () => {
  const dock = makeFakeDock()
  const configPath = tempConfigPath()
  const next = setUiDefaultDriver(dock, configPath, 'claude')
  assert.equal(next.defaultDriver, 'claude')
  assert.equal(readUiConfig(configPath).defaultDriver, 'claude')
  assert.throws(() => setUiDefaultDriver(dock, configPath, 'missing'), (error) => error?.code === 'DRIVER_UNKNOWN')
  assert.equal(readUiConfig(configPath).defaultDriver, 'claude')
  assert.equal(uiConfigPathFromStateFile(path.join(os.tmpdir(), 'x', 'runtimes.json')), path.join(os.tmpdir(), 'x', 'ui-config.json'))

  writeUiConfig(configPath, { version: 1, defaultDriver: 'opencode', sessionDrivers: { 's-1': 'claude', 's-stale': 'gone' } })
  const fresh = makeFakeDock()
  await seedDockFromUiConfig(fresh, configPath)
  assert.equal(fresh.getDefaultDriver(), 'opencode')
  assert.equal(fresh.getSelectedDriver('s-1'), 'claude')
  assert.equal(fresh.getSelectedDriver('s-stale'), undefined)
  persistUiConfig(fresh, configPath)
  assert.equal(readUiConfig(configPath).defaultDriver, 'opencode')
})

async function invoke(handler, { method = 'GET', url, body, headers = {} } = {}) {
  const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))])
  req.method = method
  req.url = url
  req.headers = headers
  return await new Promise((resolve) => {
    const res = {
      status: 0,
      writeHead(status) { this.status = status },
      end(text) { resolve({ status: this.status, body: JSON.parse(String(text)) }) },
    }
    Promise.resolve(handler(req, res)).catch((error) => resolve({ status: 500, error }))
  })
}

test('ui-api: HTTP write route rejects cross-origin and non-JSON browser requests', async () => {
  const dock = makeFakeDock()
  const configPath = tempConfigPath()
  const handler = createAgentRuntimeDockUiApi({ dock, configPath })
  const cross = await invoke(handler, {
    method: 'POST', url: UI_API_PREFIX + '/session-driver', body: { sessionId: 'blank-1', driverId: 'claude' },
    headers: { origin: 'https://evil.example', host: 'localhost:3000', 'sec-fetch-site': 'cross-site' },
  })
  assert.equal(cross.status, 403)
  assert.equal(cross.body.error.code, 'UI_API_FORBIDDEN')
  const form = await invoke(handler, {
    method: 'POST', url: UI_API_PREFIX + '/default-driver', body: { driverId: 'opencode' },
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
  })
  assert.equal(form.status, 403)
  assert.equal(dock.getSelectedDriver('blank-1'), undefined)
  assert.equal(dock.getDefaultDriver(), 'native')
  const sameOrigin = await invoke(handler, {
    method: 'POST', url: UI_API_PREFIX + '/default-driver', body: { driverId: 'opencode' },
    headers: { origin: 'http://localhost:3000', host: 'localhost:3000', 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' },
  })
  assert.equal(sameOrigin.status, 200)
})

test('ui-api: optional driverInstalled hook annotates every driver entry', async () => {
  const dock = makeFakeDock()
  const handler = createAgentRuntimeDockUiApi({
    dock,
    configPath: tempConfigPath(),
    driverInstalled: async (drivers) => Object.fromEntries(drivers.map((driver) => [driver.id, driver.id !== 'claude'])),
  })
  const state = await invoke(handler, { url: UI_API_PREFIX + '/state' })
  assert.equal(state.status, 200)
  assert.deepEqual(state.body.drivers.map((driver) => [driver.id, driver.installed]), [
    ['native', true], ['claude', false], ['opencode', true],
  ])
})

test('ui-api: HTTP route serves state, mutates default/session driver and maps forbidden to 409', async () => {
  const dock = makeFakeDock()
  const configPath = tempConfigPath()
  const handler = createAgentRuntimeDockUiApi({ dock, configPath })
  const state = await invoke(handler, { url: UI_API_PREFIX + '/state?sessionId=blank-1' })
  assert.equal(state.status, 200)
  assert.equal(state.body.defaultDriver, 'native')
  assert.equal(state.body.session.id, 'blank-1')

  const changed = await invoke(handler, { method: 'POST', url: UI_API_PREFIX + '/session-driver', body: { sessionId: 'blank-1', driverId: 'claude' } })
  assert.equal(changed.status, 200)
  assert.equal(changed.body.session.selectedDriver, 'claude')
  assert.equal(readUiConfig(configPath).sessionDrivers['blank-1'], 'claude')

  const def = await invoke(handler, { method: 'POST', url: UI_API_PREFIX + '/default-driver', body: { driverId: 'opencode' } })
  assert.equal(def.status, 200)
  assert.equal(def.body.defaultDriver, 'opencode')

  dock.bind('bound-1', 'native')
  const refused = await invoke(handler, { method: 'POST', url: UI_API_PREFIX + '/session-driver', body: { sessionId: 'bound-1', driverId: 'claude' } })
  assert.equal(refused.status, 409)
  assert.equal(refused.body.error.code, 'DRIVER_SWITCH_FORBIDDEN')
  const unknown = await invoke(handler, { method: 'POST', url: UI_API_PREFIX + '/default-driver', body: { driverId: 'nope' } })
  assert.equal(unknown.status, 400)
  assert.equal(unknown.body.error.code, 'DRIVER_UNKNOWN')
  const notFound = await invoke(handler, { url: UI_API_PREFIX + '/nope' })
  assert.equal(notFound.status, 404)
})

test('ui-api: bound blank session can rebind through hooks and is shown unlocked while blank', async () => {
  const dock = makeFakeDock()
  const configPath = tempConfigPath()
  dock.bind('new-session', 'native')
  const state = buildUiState(dock, 'new-session', { blank: true })
  assert.equal(state.session.bindingDriver, 'native')
  assert.equal(state.session.blank, true)
  assert.equal(state.session.locked, false)
  const calls = []
  const hooks = {
    isBlank: async () => true,
    rebind: async (sessionId, driverId) => {
      calls.push([sessionId, driverId])
      dock.sessionDrivers.set(sessionId, driverId)
      dock.bind(sessionId, driverId)
    },
  }
  const switched = await setUiSessionDriver(dock, configPath, 'new-session', 'claude', hooks)
  assert.deepEqual(calls, [['new-session', 'claude']])
  assert.equal(switched.session.bindingDriver, 'claude')
  assert.equal(switched.session.effectiveDriver, 'claude')
  assert.equal(switched.session.selectedDriver, null, 'binding/link is the source of truth after rebind')
  assert.equal(readUiConfig(configPath).sessionDrivers['new-session'], undefined)
})

test('ui-api: bound non-blank session still rejects; hook failure surfaces and does not persist selection', async () => {
  const dock = makeFakeDock()
  const configPath = tempConfigPath()
  dock.bind('started', 'native')
  await assert.rejects(
    () => setUiSessionDriver(dock, configPath, 'started', 'claude', { isBlank: async () => false, rebind: async () => { throw Object.assign(new Error('bound non-blank'), { code: 'DRIVER_SWITCH_FORBIDDEN' }) } }),
    (error) => error?.code === 'DRIVER_SWITCH_FORBIDDEN',
  )
  assert.equal(dock.getBinding('started'), 'native')
  assert.equal(readUiConfig(configPath).sessionDrivers, undefined)

  await assert.rejects(
    () => setUiSessionDriver(dock, configPath, 'started', 'claude', { isBlank: async () => true, rebind: async () => { throw Object.assign(new Error('rebind boom'), { code: 'REBIND_BOOM' }) } }),
    (error) => error?.code === 'REBIND_BOOM',
  )
  assert.equal(dock.getBinding('started'), 'native')
  assert.equal(dock.getSelectedDriver('started'), undefined)
})

test('ui-api: cold historical sessions stay locked and reject driver selection before their link is loaded', async () => {
  const dock = makeFakeDock()
  const configPath = tempConfigPath()
  // A cold historical session has no in-memory binding yet, but the host
  // blankness hook reports it is not blank (it has started turns).
  const cold = buildUiState(dock, 'history-1', { blank: false, knownBlank: true })
  assert.equal(cold.session.bindingDriver, null)
  assert.equal(cold.session.locked, true)

  const blank = buildUiState(dock, 'blank-1', { blank: true, knownBlank: true })
  assert.equal(blank.session.locked, false)

  const handler = createAgentRuntimeDockUiApi({
    dock,
    configPath,
    isBlank: async () => false,
    rebind: async () => { throw new Error('rebind must not run for a cold non-blank session') },
  })
  const state = await invoke(handler, { url: UI_API_PREFIX + '/state?sessionId=history-1' })
  assert.equal(state.status, 200)
  assert.equal(state.body.session.locked, true)

  const refused = await invoke(handler, {
    method: 'POST',
    url: UI_API_PREFIX + '/session-driver',
    body: { sessionId: 'history-1', driverId: 'claude' },
  })
  assert.equal(refused.status, 409)
  assert.equal(refused.body.error.code, 'DRIVER_SWITCH_FORBIDDEN')
  assert.match(refused.body.error.hint, /空白新会话/)
  assert.equal(refused.body.error.details.hint, refused.body.error.hint)
  assert.equal(dock.getSelectedDriver('history-1'), undefined)
  assert.equal(readUiConfig(configPath).sessionDrivers, undefined)
})

test('ui-api: hint builder explains model incompatibility, endpoint, parameters, credentials and lock errors', () => {
  const claudeIncompatible = Object.assign(
    new Error('DSH model opencode-go/deepseek-v4.1-flash is not compatible with the Claude runtime'),
    {
      code: 'CLAUDE_MODEL_BINDING_FAILED',
      details: { causeCode: 'MODEL_INCOMPATIBLE', providerId: 'opencode-go', modelId: 'deepseek-v4.1-flash', reasons: ['CHECK_ENDPOINT'] },
    },
  )
  const claudeHint = buildUiApiErrorHint(claudeIncompatible)
  for (const token of ['Claude Code', 'Anthropic', 'deepseek-official', 'opencode-go', 'Anthropic 网关', '自定义 baseURL', 'dsh']) {
    assert.ok(claudeHint.includes(token), 'missing Claude hint token ' + token + ': ' + claudeHint)
  }

  const opencodeParameters = Object.assign(
    new Error('DSH model opencode-go/deepseek-v4.1-flash is not compatible with the opencode runtime'),
    {
      code: 'MODEL_INCOMPATIBLE',
      details: {
        sessionId: 's-1',
        binding: {
          driverId: 'opencode', runtimeId: 'opencode',
          model: {
            providerId: 'opencode-go', modelId: 'deepseek-v4.1-flash', endpoint: 'https://opencode.ai/inference/go/openai/v1',
            parameters: { reasoningEffort: 'medium' },
            metadata: { protocol: 'openai-completions', reasoningEfforts: ['low', 'high', 'max'] },
            credentials: { source: 'dsh', secretRef: 'OPENCODE_GO_API_KEY', configured: true },
          },
        },
        compatibility: { compatible: false, reasons: [{ code: 'CHECK_PARAMETERS', message: 'unsupported model parameters: reasoningEffort' }], unsupportedParameters: ['reasoningEffort'] },
      },
    },
  )
  const parameterHint = buildUiApiErrorHint(opencodeParameters)
  for (const token of ['OpenCode', 'reasoningEffort', 'medium', 'dsh', '模型选择器']) {
    assert.ok(parameterHint.includes(token), 'missing parameter hint token ' + token + ': ' + parameterHint)
  }

  const opencodeEndpoint = Object.assign(new Error('DSH model is not compatible with the opencode runtime'), {
    code: 'MODEL_INCOMPATIBLE',
    details: {
      binding: { driverId: 'opencode', model: { providerId: 'opencode-go', modelId: 'deepseek-v4.1-flash', metadata: { protocol: 'openai-completions' }, credentials: { secretRef: 'OPENCODE_GO_API_KEY' } } },
      compatibility: { reasons: [{ code: 'CHECK_ENDPOINT', message: 'a valid http(s) endpoint is required' }] },
    },
  })
  const endpointHint = buildUiApiErrorHint(opencodeEndpoint)
  assert.match(endpointHint, /无法为当前 DSH 模型 opencode-go\/deepseek-v4\.1-flash 解析可用的 endpoint/)
  assert.match(endpointHint, /OpenAI Completions/)
  assert.match(endpointHint, /dsh/)

  const secretValue = 'sk-ui-hint-never-leak-123456'
  const credential = Object.assign(new Error('Claude Model Binding could not resolve DSH model config'), {
    code: 'CLAUDE_MODEL_BINDING_FAILED',
    secretValue,
    details: { causeCode: 'MODEL_SECRET_UNAVAILABLE', providerId: 'opencode-go', modelId: 'deepseek-v4.1-flash', secretRef: 'OPENCODE_GO_API_KEY', debug: secretValue },
  })
  const credentialHint = buildUiApiErrorHint(credential)
  for (const token of ['凭证', 'OPENCODE_GO_API_KEY', 'DSH 设置', 'API Key']) {
    assert.ok(credentialHint.includes(token), 'missing credential hint token ' + token + ': ' + credentialHint)
  }
  assert.equal(credentialHint.includes(secretValue), false)

  const forbidden = Object.assign(new Error('Session is not blank and cannot switch'), { code: 'DRIVER_SWITCH_FORBIDDEN', details: { blank: false, driverId: 'claude' } })
  assert.match(buildUiApiErrorHint(forbidden), /空白新会话/)
  const opencodeCredential = Object.assign(new Error('DSH credential is not configured for opencode-go/deepseek-v4.1-flash'), { code: 'OPENCODE_MODEL_BINDING_FAILED', details: { secretRef: 'OPENCODE_GO_API_KEY' } })
  const opencodeCredentialHint = buildUiApiErrorHint(opencodeCredential)
  assert.match(opencodeCredentialHint, /OPENCODE_GO_API_KEY/)
  assert.match(opencodeCredentialHint, /DSH 设置/)
  const unverified = Object.assign(new Error('OpenCode adapter is not verified; refusing to launch'), { code: 'OPENCODE_MODEL_BINDING_FAILED', details: { version: '2.7.0' } })
  assert.match(buildUiApiErrorHint(unverified), /不可用|未通过适配检查/)
  const unknown = Object.assign(new Error('driver unavailable'), { code: 'DRIVER_UNKNOWN' })
  assert.match(buildUiApiErrorHint(unknown), /刷新页面/)
  assert.match(buildUiApiErrorHint(new Error('unexpected failure')), /dsh/)
})

test('ui-api: failed rebind HTTP response carries a readable hint, preserves details and never adds secret values', async () => {
  const dock = makeFakeDock()
  const configPath = tempConfigPath()
  dock.bind('s-1', 'native')
  const secretValue = 'sk-rebind-secret-123456'
  const failure = Object.assign(new Error('DRIVER_CREATE_FAILED: model binding rejected'), {
    code: 'CLAUDE_MODEL_BINDING_FAILED',
    secretValue,
    details: { causeCode: 'MODEL_INCOMPATIBLE', providerId: 'opencode-go', modelId: 'deepseek-v4.1-flash', reasons: ['CHECK_ENDPOINT'] },
  })
  const handler = createAgentRuntimeDockUiApi({
    dock,
    configPath,
    isBlank: async () => true,
    rebind: async () => { throw failure },
  })
  const result = await invoke(handler, {
    method: 'POST',
    url: UI_API_PREFIX + '/session-driver',
    body: { sessionId: 's-1', driverId: 'claude' },
  })
  assert.equal(result.status, 500)
  assert.equal(result.body.error.code, 'CLAUDE_MODEL_BINDING_FAILED')
  assert.match(result.body.error.hint, /Claude Code/)
  assert.equal(result.body.error.details.causeCode, 'MODEL_INCOMPATIBLE')
  assert.deepEqual(result.body.error.details.reasons, ['CHECK_ENDPOINT'])
  assert.equal(result.body.error.details.hint, result.body.error.hint)
  assert.equal(JSON.stringify(result.body).includes(secretValue), false)
  assert.equal(dock.getBinding('s-1'), 'native')
  assert.equal(dock.getSelectedDriver('s-1'), undefined)
})

test('ui-api: subagent switch is exposed per supported driver, persists, and preserves config across other writes', async () => {
  const dock = makeFakeDock()
  const configPath = tempConfigPath()
  const enabled = new Map([['claude', true]])
  const calls = []
  const handler = createAgentRuntimeDockUiApi({
    dock,
    configPath,
    subagent: {
      supported: () => new Set(['claude', 'opencode']),
      isEnabled: (driverId) => enabled.get(driverId) !== false,
      setEnabled: async (driverId, value) => {
        calls.push({ driverId, value })
        enabled.set(driverId, value)
      },
    },
  })
  let state = await invoke(handler, { url: UI_API_PREFIX + '/state' })
  assert.equal(state.status, 200)
  const byId = Object.fromEntries(state.body.drivers.map((driver) => [driver.id, driver]))
  assert.equal(byId.native.subagentSupported, false)
  assert.equal(byId.claude.subagentSupported, true)
  assert.equal(byId.claude.subagentEnabled, true)
  assert.equal(byId.opencode.subagentSupported, true)
  assert.equal(byId.opencode.subagentEnabled, true)

  const toggled = await invoke(handler, {
    method: 'POST',
    url: UI_API_PREFIX + '/subagent-enabled',
    body: { driverId: 'claude', enabled: false },
  })
  assert.equal(toggled.status, 200)
  assert.equal(toggled.body.drivers.find((driver) => driver.id === 'claude').subagentEnabled, false)
  assert.deepEqual(calls, [{ driverId: 'claude', value: false }])
  assert.equal(readUiConfig(configPath).subagentEnabled.claude, false)

  await invoke(handler, { method: 'POST', url: UI_API_PREFIX + '/default-driver', body: { driverId: 'opencode' } })
  assert.equal(readUiConfig(configPath).defaultDriver, 'opencode')
  assert.equal(readUiConfig(configPath).subagentEnabled.claude, false)

  const unsupported = await invoke(handler, {
    method: 'POST',
    url: UI_API_PREFIX + '/subagent-enabled',
    body: { driverId: 'native', enabled: false },
  })
  assert.equal(unsupported.status, 400)
  assert.equal(unsupported.body.error.code, 'UI_API_INVALID')
})
