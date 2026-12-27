import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { hasDshPackages, registerDshResolver, resolveDshNodeModules } from '../../test-support/dsh.mjs'
import { createTestHost } from '../../test-support/l1-host.mjs'
import { OPENCODE_EXE, hasOpenCode } from '../../test-support/opencode.mjs'

if (hasDshPackages()) registerDshResolver()
const available = hasDshPackages() && hasOpenCode()
const dshTest = (name, fn) => test(name, { skip: available ? false : 'DSH packages or OpenCode 2.6.7 unavailable' }, fn)

async function setupHost(options = {}) {
  const previousNodeModules = process.env.DSH_NODE_MODULES
  process.env.DSH_NODE_MODULES = resolveDshNodeModules()
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-detect-cache-'))
  const host = await createTestHost()
  let uiHandler
  if (options.webServer === true) {
    host.ctx.provide('webServer', { register(registration) { uiHandler = registration.handler; return () => {} } })
  }
  const cleanup = async () => {
    try { await host.dispose() } finally {
      if (previousNodeModules === undefined) delete process.env.DSH_NODE_MODULES
      else process.env.DSH_NODE_MODULES = previousNodeModules
      fs.rmSync(root, { recursive: true, force: true })
    }
  }
  try {
    const mounted = await host.mountPlugin({
      openCode: options.prewarm === true ? { prewarm: true, prewarmDelayMs: 60_000 } : { prewarm: false },
      management: { stateFile: path.join(root, 'runtimes.json'), autoDetectOnStart: false, console: { enabled: false } },
    })
    assert.equal(mounted.error, undefined)
    return { host, root, cleanup, uiHandler }
  } catch (error) {
    await cleanup()
    throw error
  }
}

dshTest('recent runtime detection is reused, then invalidated by config, executable change and TTL', async () => {
  const ctx = await setupHost()
  try {
    const manager = ctx.host.ctx.get('agentRuntimeManagement')
    manager.updateRuntimeConfig('opencode', { customPath: OPENCODE_EXE, enabled: true })
    let probes = 0
    const realProbe = manager.runProbe
    manager.runProbe = async (input) => { probes += 1; return realProbe(input) }

    const first = await manager.detectRuntime('opencode')
    assert.equal(first.version, '2.6.7')
    assert.equal(probes, 1)

    const reused = await manager.detectRuntime('opencode', { reuseRecentMs: 60_000 })
    assert.equal(reused.version, '2.6.7')
    assert.equal(reused.cli.executablePath, first.cli.executablePath)
    assert.equal(probes, 1, 'a recent detection must be reused without spawning the CLI probe')
    assert.notEqual(reused, first, 'reused details must be an independent copy')

    // A settings change invalidates the cached detection.
    manager.updateRuntimeConfig('opencode', { timeoutMs: 31_000 })
    await manager.detectRuntime('opencode', { reuseRecentMs: 60_000 })
    assert.equal(probes, 2, 'runtime config changes must force a fresh detection')

    // An executable replacement (mtime/size change) must also invalidate it.
    const cached = manager.recentDetections.get('opencode')
    assert.ok(cached, 'a successful full detection is remembered')
    cached.mtimeMs += 1
    await manager.detectRuntime('opencode', { reuseRecentMs: 60_000 })
    assert.equal(probes, 3, 'an executable change must force a fresh detection')

    let now = 1_000_000
    manager.now = () => now
    await manager.detectRuntime('opencode', { reuseRecentMs: 60_000 })
    assert.equal(probes, 4)
    await manager.detectRuntime('opencode', { reuseRecentMs: 60_000 })
    assert.equal(probes, 4, 'a fresh cached detection is reused inside the TTL')
    now += 60_001
    await manager.detectRuntime('opencode', { reuseRecentMs: 60_000 })
    assert.equal(probes, 5, 'an expired cached detection forces a fresh probe')
  } finally {
    await ctx.cleanup()
  }
})

dshTest('the first client state poll warms OpenCode detection without startup work', async () => {
  const ctx = await setupHost({ webServer: true, prewarm: true })
  try {
    const manager = ctx.host.ctx.get('agentRuntimeManagement')
    manager.updateRuntimeConfig('opencode', { customPath: OPENCODE_EXE, enabled: true })
    let probes = 0
    const realProbe = manager.runProbe
    manager.runProbe = async (input) => { probes += 1; return realProbe(input) }
    assert.equal(manager.recentDetections.has('opencode'), false, 'plugin startup must not run the OpenCode detection')

    const req = Readable.from([])
    req.method = 'GET'
    req.url = '/agent-runtime-dock/api/state'
    await new Promise((resolve) => {
      const res = { writeHead() {}, end() { resolve() } }
      Promise.resolve(ctx.uiHandler(req, res)).catch(() => resolve())
    })
    const deadline = Date.now() + 15_000
    while (Date.now() < deadline && !manager.recentDetections.has('opencode')) {
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    assert.equal(probes, 1, 'the first state poll triggers exactly one background detection')
    assert.ok(manager.recentDetections.has('opencode'), 'client-ready warm-up fills the recent detection cache')
    await manager.detectRuntime('opencode', { reuseRecentMs: 60_000 })
    assert.equal(probes, 1, 'the switch after warm-up reuses the cached detection')
  } finally {
    await ctx.cleanup()
  }
})
