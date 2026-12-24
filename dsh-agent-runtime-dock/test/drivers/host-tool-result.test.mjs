import test from 'node:test'
import assert from 'node:assert/strict'
import { projectHostToolResult } from '../../src/drivers/opencode/host-tool-result.mjs'

test('B2.3.3 result: text success preserves blocks and never exposes internal value', () => {
  const out = projectHostToolResult({ isError: false, value: { secretInternal: 1 }, content: [{ type: 'text', text: 'hello' }, { type: 'text', text: 'world' }] })
  assert.deepEqual(out.mcp, { content: [{ type: 'text', text: 'hello' }, { type: 'text', text: 'world' }], isError: false })
  assert.equal(JSON.stringify(out.mcp).includes('secretInternal'), false)
  assert.equal(out.diagnostics.sourceIsError, false)
  assert.equal(out.diagnostics.unsupportedContent.length, 0)
})

test('B2.3.3 result: DSH failure preserves error name/code/message and isError', () => {
  const out = projectHostToolResult({
    isError: true,
    content: [{ type: 'text', text: 'Error: bad args' }],
    error: { message: 'bad args detail', info: { name: 'ToolArgsError', code: 'INVALID_ARGS' } },
  })
  assert.equal(out.mcp.isError, true)
  assert.deepEqual(out.mcp.content[0], { type: 'text', text: 'Error: bad args' })
  assert.equal(out.mcp.content.some((b) => b.text.includes('[Host Tool error ToolArgsError/INVALID_ARGS] bad args detail')), true)
  assert.equal(out.diagnostics.sourceIsError, true)
  assert.equal(out.diagnostics.errorCode, 'INVALID_ARGS')
  assert.equal(out.diagnostics.errorName, 'ToolArgsError')
  assert.equal(out.diagnostics.errorMessage, 'bad args detail')
})

test('B2.3.3 result: image/file are explicitly unsupported, never silently dropped or byte-leaked', () => {
  const out = projectHostToolResult({
    isError: false,
    content: [
      { type: 'text', text: 'before' },
      { type: 'image', attachment: { attachmentId: 'att_secret_id', mediaType: 'image/png', bytes: 1, width: 1, height: 1 }, data: 'BASE64_SECRET' },
      { type: 'file', attachment: { attachmentId: 'att_file_id', name: 'secret.txt', bytes: 5 } },
    ],
  })
  assert.equal(out.mcp.isError, true, 'unsupported content must not look like a complete success')
  assert.deepEqual(out.mcp.content[0], { type: 'text', text: 'before' })
  assert.equal(out.mcp.content.some((b) => b.text.includes('image content is not supported in v1')), true)
  assert.equal(out.mcp.content.some((b) => b.text.includes('file content is not supported in v1')), true)
  assert.equal(JSON.stringify(out.mcp).includes('att_secret_id'), false)
  assert.equal(JSON.stringify(out.mcp).includes('BASE64_SECRET'), false)
  assert.deepEqual(out.diagnostics.unsupportedContent, ['image', 'file'])
  assert.equal(out.diagnostics.sourceIsError, false)
  assert.equal(out.diagnostics.mappedIsError, true)
})

test('B2.3.3 result: empty success content is allowed; unknown block types are explicitly diagnosed', () => {
  assert.deepEqual(projectHostToolResult({ isError: false, content: [] }).mcp, { content: [], isError: false })
  const unknown = projectHostToolResult({ isError: false, content: [{ type: 'wat' }] })
  assert.equal(unknown.mcp.isError, true)
  assert.equal(unknown.mcp.content[0].text.includes('wat'), true)
  assert.equal(unknown.diagnostics.unsupportedContent[0], 'wat')
})

test('B2.3.3 result: failure without structured error info still yields a visible error', () => {
  const out = projectHostToolResult({ isError: true, content: [] })
  assert.equal(out.mcp.isError, true)
  assert.equal(out.mcp.content.some((b) => b.text.includes('TOOL_ERROR') && b.text.includes('host tool failed')), true)
})
