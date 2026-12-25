import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { hasDshPackages, registerDshResolver } from '../../test-support/dsh.mjs'
import { createTestHost } from '../../test-support/l1-host.mjs'
import { createMockLlm, FAKE_SECRET, OPENCODE_EXE, hasOpenCode } from '../../test-support/opencode.mjs'

const { convertCanonicalInputToOpenCode, OpenCodeInputStaging, OPENCODE_INPUT_CAPABILITIES } = await import('../../src/drivers/opencode/input-adapter.mjs')
const available = hasDshPackages() && hasOpenCode()
if (hasDshPackages()) registerDshResolver()
const dshTest = (name, fn) => test(name, { skip: available ? false : 'DSH packages or OpenCode 2.6.7 not available' }, fn)
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
async function waitFor(predicate, timeoutMs = 8000) { const end = Date.now() + timeoutMs; while (Date.now() < end) { if (predicate()) return true; await sleep(20) } return predicate() }

const PNG_BYTES = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64')
const FILE_BYTES = Buffer.from('hello opencode file attachment')
const IMAGE_REF = { attachmentId: 'att_img_oc', mediaType: 'image/png', bytes: PNG_BYTES.length, width: 1, height: 1, name: 'pixel.png' }
const FILE_REF = { attachmentId: 'att_file_oc', name: 'notes.txt', bytes: FILE_BYTES.length }
const ORDERED_MESSAGE = { role: 'user', content: [
  { type: 'text', text: 'describe the image ' },
  { type: 'image', attachment: IMAGE_REF },
  { type: 'text', text: ' and the file' },
  { type: 'file', attachment: FILE_REF },
], source: { kind: 'user' } }

test('OpenCode input adapter: canonical text/image/file -> prompt text + staged file: URLs (real bytes)', async () => {
  const reads = []
  const staging = new OpenCodeInputStaging({ baseDir: os.tmpdir() })
  const ctx = { attachments: {
    readImage: async (ref, signal) => { reads.push({ kind: 'image', ref }); return { ref, data: PNG_BYTES } },
    readFile: async (ref, signal) => { reads.push({ kind: 'file', ref }); return { ref, data: FILE_BYTES } },
  } }
  try {
    const out = await convertCanonicalInputToOpenCode({ message: ORDERED_MESSAGE }, ctx, { staging })
    assert.equal(out.text, 'describe the image  and the file')
    assert.equal(out.files.length, 2)
    for (const file of out.files) {
      assert.match(file.uri, /^file:\/\//)
      const filePath = new URL(file.uri)
      assert.equal(fs.existsSync(filePath), true)
    }
    const imagePath = new URL(out.files[0].uri)
    const filePath = new URL(out.files[1].uri)
    assert.deepEqual(fs.readFileSync(imagePath), PNG_BYTES)
    assert.deepEqual(fs.readFileSync(filePath), FILE_BYTES)
    assert.deepEqual(reads.map((r) => r.kind), ['image', 'file'])
    assert.ok(staging.dir && fs.existsSync(staging.dir))
    staging.cleanup()
    assert.equal(fs.existsSync(staging.dir ?? '/nonexistent'), false)
    assert.equal(fs.existsSync(imagePath), false)
  } finally { staging.cleanup() }
})

test('OpenCode input adapter: unsupported media type fails closed with INPUT_ATTACHMENT_UNSUPPORTED', async () => {
  const staging = new OpenCodeInputStaging({ baseDir: os.tmpdir() })
  const ctx = { attachments: { readImage: async () => ({ data: PNG_BYTES }), readFile: async () => ({ data: FILE_BYTES }) } }
  try {
    await assert.rejects(
      () => convertCanonicalInputToOpenCode({ message: { role: 'user', content: [{ type: 'file', attachment: { attachmentId: 'a', name: 'evil.exe', bytes: 2 } }] } }, ctx, { staging }),
      (error) => error?.code === 'INPUT_ATTACHMENT_UNSUPPORTED',
    )
    assert.equal(fs.existsSync(staging.dir ?? '/nonexistent'), false)
  } finally { staging.cleanup() }
})

async function setupHost(mockUrl) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-oc-input-host-'))
  const host = await createTestHost()
  host.ctx.llm.registerConfigurableProviders([
    { provider: 'm1-ping', displayName: 'M1 Mock', settingsNs: 'llm-m1-test', settingsPath: [], defaultBaseURL: mockUrl },
  ])
  host.ctx.provide('agentDefaultModel', { currentSelection: () => ({ provider: 'm1-ping', model: 'ping' }) })
  host.ctx.provide('settings', { describe: () => [{ ns: 'llm-m1-test', revision: 1, value: { apiKeyEnv: 'M1_DSH_KEY' } }] })
  host.ctx.provide('credentials', {
    describe: async (ref) => ({ configured: ref === 'M1_DSH_KEY', source: 'file', writable: true, masked: '****' }),
    resolve: async (ref) => (ref === 'M1_DSH_KEY' ? { value: FAKE_SECRET, source: 'file' } : undefined),
  })
  const reads = []
  host.ctx.provide('attachments', {
    readImage: async (ref, signal) => { reads.push({ kind: 'image', ref }); return { ref, data: PNG_BYTES } },
    readFile: async (ref, signal) => { reads.push({ kind: 'file', ref }); return { ref, data: FILE_BYTES } },
  })
  const mounted = await host.mountPlugin({
    management: { stateFile: path.join(root, 'runtimes.json'), autoDetectOnStart: false, console: { enabled: false } },
  })
  assert.equal(mounted.error, undefined)
  const manager = host.ctx.get('agentRuntimeManagement')
  manager.updateRuntimeConfig('opencode', { customPath: OPENCODE_EXE, enabled: true })
  await manager.detectRuntime('opencode')
  return { host, dock: host.ctx.get('agentRuntimeDock'), root, reads }
}

dshTest('OpenCode real v2.6.7: canonical image/file input reaches the LLM request (file: URI)', async () => {
  const mock = await createMockLlm()
  const { host, dock, reads } = await setupHost(mock.url)
  let handle
  try {
    dock.selectDriver('sess-oc-input', 'opencode')
    handle = await host.ctx.agents.create({ sessionId: 'sess-oc-input', meta: { cwd: host.root }, agentOptions: { provider: 'm1-ping', model: 'ping' } })
    handle.agent.followup(ORDERED_MESSAGE)
    await handle.agent.whenIdle()
    assert.equal(reads.length, 2, 'both attachments read via DSH attachment service')
    assert.ok(mock.requests.length >= 1)
    const serialized = JSON.stringify(mock.requests[0].body)
    const userMessages = mock.requests[0].body.messages.filter((m) => m.role === 'user')
    const last = userMessages[userMessages.length - 1]
    const blocks = Array.isArray(last.content) ? last.content : [{ type: 'text', text: String(last.content) }]
    const types = blocks.map((b) => b.type)
    assert.ok(types.includes('image'), 'image content block reaches the LLM request: ' + JSON.stringify(types))
    const textAll = blocks.filter((b) => b.type === 'text').map((b) => b.text).join('\n')
    assert.ok(textAll.includes('describe the image'), 'canonical text is preserved')
    assert.ok(textAll.includes('hello opencode file attachment'), 'staged file content reaches the LLM request')
    const image = blocks.find((b) => b.type === 'image')
    assert.ok(JSON.stringify(image).length > 100, 'image block carries real data')
    assert.equal(serialized.includes(Buffer.from(PNG_BYTES).toString('base64')), true, 'image bytes were sent to the model')
    assert.ok(handle.runtime.ctx.inputStaging.dir === undefined, 'staging directory cleaned after the turn')
    const persistedEvents = handle.agent.session.snapshotEvents()
    const b64 = Buffer.from(PNG_BYTES).toString('base64')
    const persisted = JSON.stringify(persistedEvents)
    assert.equal(persisted.includes(b64), false, 'base64 never persisted in DSH durable events')
    assert.ok(handle.agent.session.snapshotEvents().some((e) => e.type === 'user/message'), 'durable user/message recorded')
  } finally {
    await handle?.dispose?.().catch(() => {})
    await mock.close()
    await host.dispose()
  }
})
