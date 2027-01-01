import test from 'node:test'
import assert from 'node:assert/strict'
import { convertCanonicalInputToAcpPrompt, convertSubagentPromptToAcp } from '../../src/drivers/acp/input.mjs'
import { resolveAcpModelId } from '../../src/drivers/acp/model-selection.mjs'

function attachmentContext() {
  return {
    get(name) {
      if (name !== 'attachments') return undefined
      return {
        async readFile() { return Buffer.from('hello file', 'utf8') },
        async readImage(ref) {
          return ref?.mediaType === 'image/png'
            ? Buffer.from([137, 80, 78, 71])
            : Buffer.from('hello file', 'utf8')
        },
      }
    },
  }
}

test('ACP input maps ordered text/image/file blocks and fails closed for unsupported media', async () => {
  const message = {
    role: 'user',
    content: [
      { type: 'text', text: 'first' },
      { type: 'image', attachment: { attachmentId: 'img-1', mediaType: 'image/png' } },
      { type: 'file', attachment: { attachmentId: 'file-1', mediaType: 'text/plain', name: 'note.txt' } },
    ],
  }
  const blocks = await convertCanonicalInputToAcpPrompt(message, attachmentContext(), {
    capabilities: { input: { text: true, images: true, attachments: true } },
  })
  assert.equal(blocks.length, 3)
  assert.deepEqual(blocks[0], { type: 'text', text: 'first' })
  assert.equal(blocks[1].type, 'image')
  assert.equal(blocks[1].mimeType, 'image/png')
  assert.equal(blocks[1].data, Buffer.from([137, 80, 78, 71]).toString('base64'))
  assert.equal(blocks[2].type, 'resource')
  assert.equal(blocks[2].resource.uri, 'dsh-attachment://file-1')
  assert.equal(blocks[2].resource.mimeType, 'text/plain')
  assert.equal(blocks[2].resource.text, 'hello file')
})

test('ACP subagent prompt conversion uses baseline text content', async () => {
  const blocks = await convertSubagentPromptToAcp([{ type: 'text', text: 'delegated task' }], undefined)
  assert.deepEqual(blocks, [{ type: 'text', text: 'delegated task' }])
  await assert.rejects(() => convertSubagentPromptToAcp([], undefined), /at least one/)
})

test('ACP model mapping honors explicit Core mappings and advertised model ids', () => {
  assert.equal(resolveAcpModelId(
    { provider: 'dsh', model: 'fast' },
    { models: { mapping: { 'dsh/fast': 'agent-fast' } } },
    [{ modelId: 'agent-fast', name: 'Fast' }],
  ), 'agent-fast')
  assert.equal(resolveAcpModelId(
    { provider: 'dsh', model: 'pro' },
    {},
    [{ modelId: 'pro-id', name: 'pro' }],
  ), 'pro-id')
  assert.equal(resolveAcpModelId(
    { provider: 'dsh', model: 'free' },
    {},
    [],
  ), 'free')
  assert.throws(() => resolveAcpModelId(
    { provider: 'dsh', model: 'missing' },
    {},
    [{ modelId: 'other', name: 'Other' }],
  ), (error) => error.code === 'ACP_MODEL_SELECTION_FAILED')
})
