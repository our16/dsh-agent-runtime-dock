import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { hasDshPackages, registerDshResolver } from '../../test-support/dsh.mjs'
if (hasDshPackages()) registerDshResolver()
const { createTestHost } = await import('../../test-support/l1-host.mjs')
const { createFakeClaudeSdk, installClaudeTestModelServices } = await import('../../test-support/claude.mjs')
const {
  convertCanonicalInputToClaudeBlocks,
  CLAUDE_IMAGE_MEDIA_TYPES,
  CLAUDE_DOCUMENT_MEDIA_TYPES,
} = await import('../../src/drivers/claude/input-adapter.mjs')
const { readAttachmentBytes } = await import('../../src/runtime/input-adapter.mjs')
const { mapClaudeSdkMessage, claudeNativeRef, CLAUDE_RAW_RECORD_TYPE } = await import('../../src/drivers/claude/event-adapter.mjs')
const { claudeCapabilities } = await import('../../src/drivers/claude/capabilities.mjs')

const available = hasDshPackages()
const dshTest = (name, fn) => test(name, { skip: available ? false : 'DSH packages not available' }, fn)
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
async function waitFor(predicate, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await sleep(15)
  }
  return predicate()
}
function eventsOf(agent, type) {
  return agent.session.snapshotEvents().filter((event) => event.type === type)
}

const PNG_BYTES = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4])
const PNG_B64 = Buffer.from(PNG_BYTES).toString('base64')
const FILE_BYTES = Buffer.from('hello file contents')
const IMAGE_REF = { attachmentId: 'att_img_1', mediaType: 'image/png', bytes: PNG_BYTES.length, width: 2, height: 2, name: 'shot.png' }
const FILE_REF = { attachmentId: 'att_file_1', name: 'notes.txt', bytes: FILE_BYTES.length }

function makeCtx() {
  const reads = []
  const ctx = {
    attachments: {
      readImage: async (ref, signal) => { reads.push({ kind: 'image', ref, signal }); return { ref, data: PNG_BYTES } },
      readFile: async (ref, signal) => { reads.push({ kind: 'file', ref, signal }); return { ref, data: FILE_BYTES } },
    },
  }
  return { ctx, reads }
}

const ORDERED_MESSAGE = {
  role: 'user',
  content: [
    { type: 'text', text: 'before ' },
    { type: 'image', attachment: IMAGE_REF },
    { type: 'text', text: ' middle ' },
    { type: 'file', attachment: FILE_REF },
    { type: 'text', text: ' after' },
  ],
  source: { kind: 'user' },
}

test('B4 input adapter: ordered text/image/file canonical blocks -> Anthropic content blocks with base64', async () => {
  const { ctx, reads } = makeCtx()
  const blocks = await convertCanonicalInputToClaudeBlocks(ORDERED_MESSAGE, ctx)
  assert.deepEqual(blocks.map((b) => b.type), ['text', 'image', 'text', 'document', 'text'])
  assert.deepEqual(blocks[0], { type: 'text', text: 'before ' })
  assert.deepEqual(blocks[1], {
    type: 'image',
    source: { type: 'base64', media_type: 'image/png', data: PNG_B64 },
  })
  assert.deepEqual(blocks[2], { type: 'text', text: ' middle ' })
  assert.deepEqual(blocks[3], {
    type: 'document',
    source: { type: 'base64', media_type: 'text/plain', data: FILE_BYTES.toString('base64') },
  })
  assert.deepEqual(blocks[4], { type: 'text', text: ' after' })
  assert.deepEqual(reads.map((r) => r.kind), ['image', 'file'], 'ordered reads, one per attachment block')
  assert.equal(reads[0].ref.attachmentId, 'att_img_1')
  assert.equal(reads[1].ref.attachmentId, 'att_file_1')
  // JSON/pdf file names infer their media type from the DSH FileAttachmentRef name.
  const pdfCtx = { attachments: { readFile: async (ref) => ({ ref, data: Buffer.from('%PDF-1.4 fake') }) } }
  const pdf = await convertCanonicalInputToClaudeBlocks({
    role: 'user',
    content: [{ type: 'file', attachment: { attachmentId: 'att_pdf', name: 'report.pdf', bytes: 13 } }],
  }, pdfCtx)
  assert.equal(pdf[0].type, 'document')
  assert.equal(pdf[0].source.media_type, 'application/pdf')
  const json = await convertCanonicalInputToClaudeBlocks({
    role: 'user',
    content: [{ type: 'file', attachment: { attachmentId: 'att_json', name: 'data.json', bytes: 13 } }],
  }, pdfCtx)
  assert.equal(json[0].source.media_type, 'application/json')
  assert.ok(CLAUDE_IMAGE_MEDIA_TYPES.includes('image/png'))
  assert.ok(CLAUDE_DOCUMENT_MEDIA_TYPES.includes('text/markdown'))
  const textOnly = await convertCanonicalInputToClaudeBlocks('plain text', ctx)
  assert.deepEqual(textOnly, [{ type: 'text', text: 'plain text' }])
  // Image + document limits are declared by capabilities.input.mediaTypes.
  assert.ok(claudeCapabilities().input.mediaTypes.includes('application/pdf'))
})

test('B4 input adapter: invalid or unsupported input fails closed, never downgrades to text', async () => {
  const { ctx } = makeCtx()
  const rejects = (message, context, pattern) => assert.rejects(
    () => convertCanonicalInputToClaudeBlocks(message, context),
    (error) => error?.code === 'DRIVER_CAPABILITY_UNSUPPORTED' && (!pattern || pattern.test(String(error.message))),
  )
  await rejects({ role: 'user', content: [] }, ctx, /at least one/)
  await rejects({ role: 'user', content: [{ type: 'reasoning', text: 'nope' }] }, ctx, /Unsupported ContentBlock/)
  await rejects({ role: 'user', content: [{ type: 'image', attachment: { attachmentId: 'x', mediaType: 'image/svg+xml' } }] }, ctx, /invalid or unsupported|media type/)
  await rejects({ role: 'user', content: [{ type: 'image', attachment: { attachmentId: 'x' } }] }, ctx, /invalid or unsupported|media type/)
  await rejects({ role: 'user', content: [{ type: 'file', attachment: { attachmentId: 'x', name: 'payload.exe' } }] }, ctx, /media type/)
  await rejects({ role: 'user', content: [{ type: 'image', attachment: { attachmentId: 'x', mediaType: 'image/png' } }] }, {}, /could not be read|unavailable|no read/)
  await rejects({ role: 'user', content: [{ type: 'image', attachment: { attachmentId: 'x', mediaType: 'image/png' } }] }, {
    attachments: { readImage: async () => ({ data: new Uint8Array() }) },
  }, /invalid or exceed/)
  await rejects({ role: 'user', content: [{ type: 'image', attachment: { attachmentId: 'x', mediaType: 'image/png' } }] }, {
    attachments: { readImage: async () => { throw new Error('corrupt attachment') } },
  }, /could not be read/)
  await rejects({ role: 'user', content: [{ type: 'file', attachment: { attachmentId: 'x', name: 'notes.txt', mediaType: 'application/zip' } }] }, ctx, /media type/)
})

test('B4 input adapter: attachment service resolves through ctx.get when ctx.attachments needs an inject', async () => {
  const reads = []
  const service = { readImage: async (ref) => { reads.push(ref); return { ref, data: PNG_BYTES } } }
  const ctx = {
    get(name) { return name === 'attachments' ? service : undefined },
    get attachments() { throw new Error('cannot get property "attachments" without inject') },
  }
  const blocks = await convertCanonicalInputToClaudeBlocks({
    role: 'user',
    content: [{ type: 'image', attachment: IMAGE_REF }, { type: 'text', text: 'see image' }],
  }, ctx)
  assert.deepEqual(blocks.map((block) => block.type), ['image', 'text'])
  assert.equal(blocks[0].source.data, PNG_B64)
  assert.deepEqual(reads, [IMAGE_REF])
  assert.equal((await readAttachmentBytes(ctx, IMAGE_REF, undefined)).data, PNG_BYTES)
})

test('B4 output projection: assistant image/file blocks keep metadata only, base64 never reaches durable records', () => {
  const big = Buffer.alloc(400, 7).toString('base64')
  const imageBlock = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: big } }
  const documentBlock = { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: big } }
  const message = {
    type: 'assistant', uuid: 'assistant-media-1',
    message: { content: [{ type: 'text', text: 'see image' }, imageBlock, documentBlock] },
  }
  const mapped = mapClaudeSdkMessage(message, { turn: 1, step: 1 })
  assert.equal(mapped[0].type, 'agent.message.completed')
  const rawImage = mapped.find((m) => m.type === 'driver.raw' && m.payload.nativeType === 'assistant.block.image')
  const rawDoc = mapped.find((m) => m.type === 'driver.raw' && m.payload.nativeType === 'assistant.block.document')
  assert.ok(rawImage && rawDoc)
  assert.equal(rawImage.payload.media.mediaType, 'image/png')
  assert.equal(rawImage.payload.media.sourceType, 'base64')
  assert.equal(rawImage.payload.media.bytes, 400)
  assert.equal(rawDoc.payload.media.mediaType, 'application/pdf')
  const serialized = JSON.stringify(mapped) + JSON.stringify(claudeNativeRef(message))
  assert.equal(serialized.includes(big), false, 'raw base64 is stripped from canonical/native records')
  assert.ok(serialized.includes('[REDACTED_BASE64]'))
  const user = mapClaudeSdkMessage({
    type: 'user', uuid: 'user-media-1',
    message: { role: 'user', content: [{ ...imageBlock }, { type: 'text', text: 'echo' }] },
  }, { turn: 1, step: 1 })
  assert.equal(user.length, 1)
  assert.equal(user[0].payload.nativeType, 'user.block.image')
  assert.equal(JSON.stringify(user).includes(big), false)
})

async function setupHost(fakeOptions = {}) {
  const host = await createTestHost()
  await installClaudeTestModelServices(host)
  const reads = []
  host.ctx.provide('attachments', {
    readImage: async (ref, signal) => { reads.push({ kind: 'image', ref }); return { ref, data: PNG_BYTES } },
    readFile: async (ref, signal) => { reads.push({ kind: 'file', ref }); return { ref, data: FILE_BYTES } },
  })
  const sdk = createFakeClaudeSdk(fakeOptions)
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-m4-claude-mm-'))
  const mounted = await host.mountPlugin({
    claude: { sdk },
    management: { stateFile: path.join(root, 'runtimes.json'), autoDetectOnStart: false, console: { enabled: false } },
  })
  assert.equal(mounted.error, undefined)
  const dock = host.ctx.get('agentRuntimeDock')
  return { host, dock, sdk, reads, root }
}

async function createClaudeSession(host, dock, id) {
  dock.selectDriver(id, 'claude')
  return host.ctx.agents.create({
    sessionId: id,
    meta: { cwd: host.root },
    agentOptions: { provider: 'm1-ping', model: 'ping' },
  })
}

dshTest('B4 multimodal turn: ordered text/image/file blocks reach SDKUserMessage, user/message keeps refs and no base64 is persisted', async () => {
  const received = []
  const { host, dock, sdk, reads } = await setupHost({
    reply: 'GOT_MEDIA',
    deltas: ['GOT_', 'MEDIA'],
    onPrompt: async (message) => { received.push(message) },
  })
  let handle
  try {
    handle = await createClaudeSession(host, dock, 'sess-claude-mm-turn')
    handle.agent.followup(ORDERED_MESSAGE)
    await handle.agent.whenIdle()
    assert.equal(sdk.calls.length, 1)
    const prompt = sdk.calls[0].prompts[0]
    assert.equal(prompt.type, 'user')
    assert.equal(prompt.parent_tool_use_id, null)
    assert.deepEqual(prompt.message.content.map((b) => b.type), ['text', 'image', 'text', 'document', 'text'])
    assert.deepEqual(prompt.message.content[1], {
      type: 'image',
      source: { type: 'base64', media_type: 'image/png', data: PNG_B64 },
    })
    assert.deepEqual(prompt.message.content[3], {
      type: 'document',
      source: { type: 'base64', media_type: 'text/plain', data: FILE_BYTES.toString('base64') },
    })
    assert.equal(prompt.message.content[2].text, ' middle ')
    assert.equal(prompt.message.content[4].text, ' after')
    assert.deepEqual(reads.map((r) => r.kind), ['image', 'file'])
    const userEvents = eventsOf(handle.agent, 'user/message')
    assert.equal(userEvents.length, 1)
    const persisted = userEvents[0].data.message ?? userEvents[0].data
    assert.deepEqual(persisted.content.map((b) => b.type), ['text', 'image', 'text', 'file', 'text'],
      'transcript keeps the canonical ContentBlock order with attachment refs')
    assert.equal(persisted.content[1].attachment.attachmentId, 'att_img_1')
    assert.equal(persisted.content[3].attachment.attachmentId, 'att_file_1')
    assert.equal(persisted.content[1].attachment.mediaType, 'image/png')
    const durable = JSON.stringify(handle.agent.session.snapshotEvents())
    assert.equal(durable.includes(PNG_B64), false, 'no image base64 in durable session events')
    assert.equal(durable.includes(FILE_BYTES.toString('base64')), false, 'no file base64 in durable session events')
    assert.equal(durable.includes('data:'), false)
    assert.equal(eventsOf(handle.agent, 'assistant/message')[0].data.message.content[0].text, 'GOT_MEDIA')
    assert.deepEqual(eventsOf(handle.agent, 'turn/end')[0].data.reason, { kind: 'completed' })
    assert.equal(handle.runtime.ctx.adapter.canonicalEvents.some((e) => e.type === 'turn.completed'), true)
    // No provider-model call happened in the host: only the Claude SDK got the media.
    assert.equal(host.llmCalls.length, 0)
  } finally {
    await handle?.dispose?.().catch(() => {})
    await host.dispose()
  }
})

dshTest('B4 multimodal turn fail-closed: invalid attachment fails before turn/start, no SDK query is started', async () => {
  const { host, dock, sdk } = await setupHost()
  let handle
  try {
    handle = await createClaudeSession(host, dock, 'sess-claude-mm-invalid')
    handle.agent.followup({
      role: 'user',
      content: [{ type: 'text', text: 'hi' }, { type: 'image', attachment: { attachmentId: 'bad', mediaType: 'image/svg+xml', bytes: 1, width: 1, height: 1 } }],
      source: { kind: 'user' },
    })
    await handle.agent.whenIdle()
    assert.equal(sdk.calls.length, 0, 'no query starts for invalid multimodal input')
    assert.equal(eventsOf(handle.agent, 'turn/start').length, 0)
    assert.equal(eventsOf(handle.agent, 'turn/end').length, 0)
    assert.equal(eventsOf(handle.agent, 'user/message').length, 0)
    assert.equal(host.agentErrors.length, 1)
    assert.match(host.agentErrors[0].message, /unsupported/i)
    assert.equal(handle.runtime.snapshot().activeTurnId, null)
    assert.equal(handle.agent.status, 'idle')
    // The session still works for a valid text turn afterwards.
    handle.agent.followup(host.userMessage('valid text after'))
    await handle.agent.whenIdle()
    assert.equal(sdk.calls.length, 1)
    assert.equal(eventsOf(handle.agent, 'turn/end').length, 1)
  } finally {
    await handle?.dispose?.().catch(() => {})
    await host.dispose()
  }
})
