import test from 'node:test'
import assert from 'node:assert/strict'
import {
  createHostToolSnapshot, digestHostTools, mcpToolsList, snapshotSummary,
  HostToolSnapshotError, HOST_TOOL_RAW_NAME_PATTERN,
} from '../../src/drivers/opencode/host-tool-snapshot.mjs'

const def = (name, extra = {}) => ({
  name,
  description: extra.description ?? ('tool ' + name),
  parameters: extra.parameters ?? { type: 'object', properties: {}, additionalProperties: false },
})

test('B2.3.2 snapshot: MCP sees raw DSH names, OpenCode model name is auto-prefixed by convention', () => {
  const parameters = { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false }
  const snapshot = createHostToolSnapshot([def('read_file', { parameters }), def('pwsh')], { version: 3, now: 123 })
  const listed = mcpToolsList(snapshot)
  assert.deepEqual(listed.map((tool) => tool.name), ['pwsh', 'read_file'])
  assert.equal(listed.some((tool) => tool.name.startsWith('dsh_')), false, 'bridge must not add the OpenCode namespace prefix to MCP wire names')
  assert.equal(snapshot.tools.find((t) => t.name === 'read_file').modelName, 'dsh_read_file')
  assert.equal(snapshot.version, 3)
  assert.equal(snapshot.loadedAt, 123)
  assert.equal(snapshot.digest, digestHostTools(snapshot.tools))
  assert.deepEqual(listed.find((t) => t.name === 'read_file').inputSchema, parameters)
  assert.notEqual(listed.find((t) => t.name === 'read_file').inputSchema, parameters, 'schema is cloned')
  assert.equal(Object.hasOwn(listed[0], 'modelName'), false, 'internal modelName must not leak on the MCP wire')
})

test('B2.3.2 snapshot: invalid/reserved/prefix-colliding names are skipped visibly, never renamed', () => {
  const skippedDefs = [
    def('run_code'),
    def('dsh_already_prefixed'),
    def('has space'),
    def('dot.name'),
    def('x'.repeat(61)),
    { name: 'bad_schema', description: 'bad', parameters: { type: 'string' } },
    { name: 'missing_name' },
    def('good_name'),
  ]
  const snapshot = createHostToolSnapshot(skippedDefs)
  assert.deepEqual(snapshot.tools.map((t) => t.name), ['good_name', 'missing_name'])
  const reasons = Object.fromEntries(snapshot.skipped.map((s) => [s.name, s.reason]))
  assert.equal(reasons.run_code, 'reserved_name')
  assert.equal(reasons.dsh_already_prefixed, 'prefix_reserved')
  assert.equal(reasons['has space'], 'invalid_name')
  assert.equal(reasons['dot.name'], 'invalid_name')
  assert.equal(reasons['x'.repeat(61)], 'invalid_name')
  assert.equal(reasons.bad_schema, 'invalid_schema')
  assert.equal(skippedDefs.some((d) => d.name === 'renamed'), false)
  assert.equal(HOST_TOOL_RAW_NAME_PATTERN.test('x'.repeat(60)), true)
  assert.equal(HOST_TOOL_RAW_NAME_PATTERN.test('x'.repeat(61)), false)
})

test('B2.3.2 snapshot: undefined parameters fall back to an object schema; summary has no schemas', () => {
  const snapshot = createHostToolSnapshot([{ name: 'bare', description: 'bare tool' }], { version: 2 })
  assert.deepEqual(snapshot.tools[0].inputSchema, { type: 'object', properties: {} })
  const summary = snapshotSummary(snapshot)
  assert.equal(summary.count, 1)
  assert.deepEqual(summary.tools, [{ name: 'bare', modelName: 'dsh_bare' }])
  assert.equal('inputSchema' in summary.tools[0], false)
})

test('B2.3.2 snapshot: duplicate raw names fail closed', () => {
  assert.throws(() => createHostToolSnapshot([def('dup'), def('dup')]), HostToolSnapshotError)
})

test('B2.3.2 snapshot: digest is deterministic by key order and changes with schema/description', () => {
  const a = createHostToolSnapshot([{ name: 'x', description: 'x', parameters: { type: 'object', properties: { b: { type: 'string' }, a: { type: 'string' } } } }])
  const b = createHostToolSnapshot([{ name: 'x', description: 'x', parameters: { type: 'object', properties: { a: { type: 'string' }, b: { type: 'string' } } } }])
  const c = createHostToolSnapshot([{ name: 'x', description: 'changed', parameters: { type: 'object', properties: { a: { type: 'string' }, b: { type: 'string' } } } }])
  assert.equal(a.digest, b.digest)
  assert.notEqual(a.digest, c.digest)
})
