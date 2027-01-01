import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { hasDshPackages, registerDshResolver } from '../../test-support/dsh.mjs'

if (hasDshPackages()) registerDshResolver()
const { createTestHost } = await import('../../test-support/l1-host.mjs')

const available = hasDshPackages()
const dshTest = (name, fn) => test(name, { skip: available ? false : 'DSH packages not available' }, fn)
const FAKE_AGENT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../test-support/fake-acp-agent.mjs')

async function waitFor(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  return predicate()
}

function fakeSubagents() {
  const providers = new Map()
  const activations = []
  return {
    providers,
    activations,
    getProvider(name) { return providers.get(name) },
    registerProvider(provider) {
      if (providers.has(provider.name)) throw new Error('duplicate provider')
      providers.set(provider.name, provider)
      return () => { providers.delete(provider.name) }
    },
    async startActivation(spec) {
      activations.push(spec)
      return { name: 'agent-1' }
    },
    maxActiveSubagents: 8,
  }
}

dshTest('plugin registers a CoreSubagentProvider and the thin selector tool through the official seam', async () => {
  const host = await createTestHost()
  try {
    const subagents = fakeSubagents()
    host.ctx.provide('subagents', subagents)
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-acp-subagent-'))
    const mounted = await host.mountPlugin({
      acp: {
        cores: [{
          id: 'acp.test',
          displayName: 'Fake ACP',
          command: process.execPath,
          args: [FAKE_AGENT],
          subagent: {
            enabled: true,
            provider: 'core.acp.test',
            description: 'Review and analysis.',
            allowedParentCores: ['native', 'claude-sdk'],
          },
        }],
      },
      management: {
        stateFile: path.join(root, 'runtimes.json'),
        autoDetectOnStart: false,
        console: { enabled: false },
      },
    })
    assert.equal(mounted.error, undefined, String(mounted.error?.stack ?? mounted.error))
    assert.equal(await waitFor(() => subagents.providers.has('core.acp.test')), true)
    const provider = subagents.providers.get('core.acp.test')
    assert.equal(provider.inheritsParentContext, false)
    assert.equal(provider.continuable, undefined)
    assert.equal(typeof provider.start, 'function')
    assert.equal(await waitFor(() => host.ctx.tools.get('subagent_core') !== undefined), true)
    const tool = host.ctx.tools.get('subagent_core')
    assert.equal(tool.name, 'subagent_core')
    assert.equal(tool.parameters.properties.core.enum[0], 'acp.test')
    assert.match(tool.description, /Review and analysis/)
  } finally {
    await host.dispose()
  }
})

dshTest('plugin does not overwrite an existing official provider with the same name', async () => {
  const host = await createTestHost()
  try {
    const subagents = fakeSubagents()
    const existing = {
      name: 'core.acp.test',
      capabilities: { agentOptions: false, agentPreset: false, depthLimit: false },
      inheritsParentContext: false,
      async start() { throw new Error('official provider must not be replaced') },
    }
    subagents.providers.set(existing.name, existing)
    host.ctx.provide('subagents', subagents)
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-acp-subagent-existing-'))
    const mounted = await host.mountPlugin({
      acp: {
        cores: [{
          id: 'acp.test',
          displayName: 'Fake ACP',
          command: process.execPath,
          args: [FAKE_AGENT],
          subagent: {
            enabled: true,
            provider: 'core.acp.test',
            description: 'Review.',
            allowedParentCores: ['native'],
          },
        }],
      },
      management: {
        stateFile: path.join(root, 'runtimes.json'),
        autoDetectOnStart: false,
        console: { enabled: false },
      },
    })
    assert.equal(mounted.error, undefined, String(mounted.error?.stack ?? mounted.error))
    await new Promise((resolve) => setTimeout(resolve, 100))
    assert.equal(subagents.providers.get('core.acp.test'), existing)
  } finally {
    await host.dispose()
  }
})


dshTest('subagentCoreSelection.enabled=false turns off both provider and selector registration', async () => {
  const host = await createTestHost()
  try {
    const subagents = fakeSubagents()
    host.ctx.provide('subagents', subagents)
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-acp-subagent-off-'))
    const mounted = await host.mountPlugin({
      acp: {
        cores: [{
          id: 'acp.test',
          displayName: 'Fake ACP',
          command: process.execPath,
          args: [FAKE_AGENT],
          subagent: {
            enabled: true,
            provider: 'core.acp.test',
            description: 'Review and analysis.',
            allowedParentCores: ['native'],
          },
        }],
      },
      subagentCoreSelection: { enabled: false },
      management: {
        stateFile: path.join(root, 'runtimes.json'),
        autoDetectOnStart: false,
        console: { enabled: false },
      },
    })
    assert.equal(mounted.error, undefined, String(mounted.error?.stack ?? mounted.error))
    await new Promise((resolve) => setTimeout(resolve, 120))
    assert.equal(subagents.providers.size, 0)
    assert.equal(host.ctx.tools.get('subagent_core'), undefined)
  } finally {
    await host.dispose()
  }
})

dshTest('plugin subagent switch toggles provider and selector through the UI API', async () => {
  const { Readable } = await import('node:stream')
  const host = await createTestHost()
  try {
    const subagents = fakeSubagents()
    host.ctx.provide('subagents', subagents)
    let handler
    host.ctx.provide('webServer', {
      register(definition) {
        handler = definition.handler
        return () => {}
      },
    })
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-acp-subagent-toggle-'))
    const mounted = await host.mountPlugin({
      acp: {
        cores: [{
          id: 'acp.test',
          displayName: 'Fake ACP',
          command: process.execPath,
          args: [FAKE_AGENT],
          subagent: {
            enabled: true,
            provider: 'core.acp.test',
            description: 'Toggleable core.',
            allowedParentCores: ['native'],
          },
        }],
      },
      management: {
        stateFile: path.join(root, 'runtimes.json'),
        autoDetectOnStart: false,
        console: { enabled: false },
      },
    })
    assert.equal(mounted.error, undefined, String(mounted.error?.stack ?? mounted.error))
    assert.equal(await waitFor(() => subagents.providers.has('core.acp.test')), true)
    assert.equal(await waitFor(() => host.ctx.tools.get('subagent_core') !== undefined), true)
    assert.equal(await waitFor(() => typeof handler === 'function'), true)
    const invoke = async (method, url, body) => {
      const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))])
      req.method = method
      req.url = url
      req.headers = body === undefined ? {} : { 'content-type': 'application/json' }
      return await new Promise((resolve) => {
        const res = {
          status: 0,
          writeHead(status) { this.status = status },
          end(text) { resolve({ status: this.status, body: JSON.parse(String(text)) }) },
        }
        Promise.resolve(handler(req, res)).catch((error) => resolve({ status: 500, error }))
      })
    }
    const initial = await invoke('GET', '/agent-runtime-dock/api/state')
    assert.equal(initial.status, 200)
    const initialDriver = initial.body.drivers.find((driver) => driver.id === 'acp.test')
    assert.equal(initialDriver.subagentSupported, true)
    assert.equal(initialDriver.subagentEnabled, true)

    const off = await invoke('POST', '/agent-runtime-dock/api/subagent-enabled', { driverId: 'acp.test', enabled: false })
    assert.equal(off.status, 200)
    assert.equal(off.body.drivers.find((driver) => driver.id === 'acp.test').subagentEnabled, false)
    assert.equal(subagents.providers.has('core.acp.test'), false)
    assert.equal(host.ctx.tools.get('subagent_core'), undefined)

    const on = await invoke('POST', '/agent-runtime-dock/api/subagent-enabled', { driverId: 'acp.test', enabled: true })
    assert.equal(on.status, 200)
    assert.equal(on.body.drivers.find((driver) => driver.id === 'acp.test').subagentEnabled, true)
    assert.equal(subagents.providers.has('core.acp.test'), true)
    assert.ok(host.ctx.tools.get('subagent_core'))
  } finally {
    await host.dispose()
  }
})
