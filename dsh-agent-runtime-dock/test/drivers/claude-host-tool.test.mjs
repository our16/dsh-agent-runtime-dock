import test from 'node:test'
import assert from 'node:assert/strict'
import * as z from 'zod'

const {
  CLAUDE_HOST_TOOL_RAW_NAME_PATTERN,
  CLAUDE_HOST_TOOL_SERVER_NAME,
  CLAUDE_HOST_TOOL_WIRE_PREFIX,
  ClaudeHostToolSnapshotError,
  canonicalJson,
  convertDshSchemaToZod,
  createClaudeHostToolSnapshot,
  digestClaudeHostTools,
  snapshotSummary,
  validateDshJsonSchema,
} = await import('../../src/drivers/claude/host-tool-snapshot.mjs')
const { projectClaudeHostToolResult } = await import('../../src/drivers/claude/host-tool-result.mjs')

function obj(properties = {}, extra = {}) {
  return { type: 'object', properties, ...extra }
}

const pingSchema = obj(
  { text: { type: 'string', description: 'text to echo' } },
  { required: ['text'], additionalProperties: false },
)

test('L2.1 P1 snapshot: project valid DSH tools to immutable wire-name snapshot', () => {
  const definitions = [
    { name: 'ping', description: 'Ping tool', parameters: pingSchema },
    { name: 'ralph-loop', description: 'Hyphen name', parameters: obj({ n: { type: 'integer' } }) },
    { name: 'alpha', description: 'Sorted first', parameters: obj({}, { additionalProperties: true }) },
  ]
  const snapshot = createClaudeHostToolSnapshot(definitions, { now: 1234 })

  assert.equal(snapshot.serverName, CLAUDE_HOST_TOOL_SERVER_NAME)
  assert.equal(snapshot.wirePrefix, CLAUDE_HOST_TOOL_WIRE_PREFIX)
  assert.equal(snapshot.loadedAt, 1234)
  assert.equal(snapshot.version, 1)
  assert.deepEqual(snapshot.tools.map((tool) => tool.name), ['alpha', 'ping', 'ralph-loop'])
  assert.deepEqual(snapshot.tools.map((tool) => tool.wireName), [
    'mcp__dsh__alpha',
    'mcp__dsh__ping',
    'mcp__dsh__ralph-loop',
  ])
  assert.deepEqual(snapshot.skipped, [])
  assert.equal(snapshot.byRawName.get('ping').wireName, 'mcp__dsh__ping')
  assert.equal(snapshot.byWireName.get('mcp__dsh__ping').name, 'ping')
  assert.equal(snapshot.byRawName.get('ping').definition, definitions[0])
  assert.equal(snapshot.byRawName.get('ping').description, 'Ping tool')
  assert.deepEqual(snapshot.byRawName.get('ping').inputSchema, pingSchema)
  assert.equal(typeof snapshot.byRawName.get('ping').zodSchema.safeParse, 'function')
  assert.equal(Object.isFrozen(snapshot), true)
  assert.equal(Object.isFrozen(snapshot.tools), true)
  assert.equal(Object.isFrozen(snapshot.tools[0]), true)
  assert.equal(Object.isFrozen(snapshot.skipped), true)
  assert.match(snapshot.digest, /^[0-9a-f]{64}$/)
})

test('L2.1 P1 snapshot: skipped tools are visible, sorted and never renamed', () => {
  const tooLong = 'a'.repeat(55)
  const definitions = [
    null,
    { name: '', parameters: obj() },
    { name: 'bad name', parameters: obj() },
    { name: 'bad.dot', parameters: obj() },
    { name: tooLong, parameters: obj() },
    { name: 'run_code', parameters: obj() },
    { name: 'no_params' },
    { name: 'array_root', parameters: { type: 'array', items: { type: 'string' } } },
    { name: 'bad_properties', parameters: { type: 'object', properties: [] } },
    { name: 'unsupported_keyword', parameters: obj({ x: { type: 'string', format: 'uri' } }) },
    { name: 'unsupported_not', parameters: obj({ x: { not: { type: 'string' } } }) },
    { name: 'required_unknown', parameters: obj({}, { required: ['missing'] }) },
    { name: 'ping', parameters: pingSchema },
  ]
  const snapshot = createClaudeHostToolSnapshot(definitions)

  assert.deepEqual(snapshot.tools.map((tool) => tool.name), ['ping'])
  const byName = new Map(snapshot.skipped.map((item) => [item.name, item.reason]))
  assert.equal(byName.get('<unprintable>'), undefined)
  assert.equal(snapshot.skipped.find((item) => item.reason === 'invalid_name' && item.name === tooLong)?.reason, 'invalid_name')
  assert.equal(byName.get('bad name'), 'invalid_name')
  assert.equal(byName.get('bad.dot'), 'invalid_name')
  assert.equal(byName.get('run_code'), 'reserved_name')
  assert.equal(byName.get('no_params'), 'invalid_schema')
  assert.equal(byName.get('array_root'), 'invalid_schema')
  assert.equal(byName.get('bad_properties'), 'schema_unsupported')
  assert.equal(byName.get('unsupported_keyword'), 'schema_unsupported')
  assert.equal(byName.get('unsupported_not'), 'schema_unsupported')
  assert.equal(byName.get('required_unknown'), 'schema_unsupported')
  assert.ok(snapshot.skipped.some((item) => item.name === ''))
  // Sorted by name then reason.
  const sorted = [...snapshot.skipped].sort((a, b) => a.name.localeCompare(b.name) || a.reason.localeCompare(b.reason))
  assert.deepEqual(snapshot.skipped, sorted)
  // Raw name pattern budget keeps total wire name <= 64.
  assert.equal(CLAUDE_HOST_TOOL_RAW_NAME_PATTERN.test('a'.repeat(54)), true)
  assert.equal(CLAUDE_HOST_TOOL_RAW_NAME_PATTERN.test('a'.repeat(55)), false)
})

test('L2.1 P1 snapshot: duplicate raw names and invalid server names fail closed', () => {
  assert.throws(
    () => createClaudeHostToolSnapshot([
      { name: 'dup', description: 'one', parameters: obj() },
      { name: 'dup', description: 'two', parameters: obj() },
    ]),
    (error) => error instanceof ClaudeHostToolSnapshotError && error.code === 'CLAUDE_HOST_TOOL_SNAPSHOT_INVALID',
  )
  assert.throws(
    () => createClaudeHostToolSnapshot([], { serverName: 'bad server' }),
    (error) => error instanceof ClaudeHostToolSnapshotError,
  )
  assert.throws(
    () => createClaudeHostToolSnapshot('not-an-array'),
    TypeError,
  )
})

test('L2.1 P1 snapshot: input schemas are cloned and definitions are never mutated', () => {
  const parameters = obj({ text: { type: 'string' } }, { required: ['text'] })
  const definition = { name: 'ping', description: 'Ping', parameters }
  const snapshot = createClaudeHostToolSnapshot([definition])
  parameters.properties.text.type = 'number'
  parameters.required.push('extra')
  assert.equal(snapshot.byRawName.get('ping').inputSchema.properties.text.type, 'string')
  assert.deepEqual(snapshot.byRawName.get('ping').inputSchema.required, ['text'])
})

test('L2.1 P1 snapshot: empty object parameters normalize to an open object root', () => {
  const snapshot = createClaudeHostToolSnapshot([{ name: 'noargs', description: 'No args', parameters: {} }])
  assert.deepEqual(snapshot.tools[0].inputSchema, { type: 'object', properties: {} })
  assert.equal(snapshot.tools[0].zodSchema.safeParse({}).success, true)
})

test('L2.1 P1 schema: DSH-supported JSON Schema subset roundtrips through Zod', () => {
  const schema = obj(
    {
      path: { type: 'string', description: 'File path' },
      mode: { type: 'string', enum: ['read', 'write'], default: 'read' },
      count: { type: 'integer' },
      choice: {
        oneOf: [
          obj({ kind: { type: 'string', const: 'a' }, value: { type: 'string' } }, { required: ['kind', 'value'], additionalProperties: false }),
          obj({ kind: { type: 'string', const: 'b' }, value: { type: 'number' } }, { required: ['kind', 'value'], additionalProperties: false }),
        ],
      },
      items: { type: 'array', items: { type: 'string' } },
      anything: {},
      nested: obj({ flag: { type: 'boolean' } }, { additionalProperties: true }),
    },
    { required: ['path', 'choice'], additionalProperties: false },
  )

  assert.deepEqual(validateDshJsonSchema(schema), [])
  const converted = convertDshSchemaToZod(schema)
  assert.equal(converted.ok, true)
  assert.equal(converted.zodSchema.safeParse({ path: 'x', choice: { kind: 'a', value: 'y' } }).success, true)
  assert.equal(converted.zodSchema.safeParse({}).success, false)
  assert.equal(converted.zodSchema.safeParse({ path: 'x', choice: { kind: 'a' } }).success, false)
  assert.equal(converted.zodSchema.safeParse({ path: 'x', choice: { kind: 'a', value: 'y' }, count: 1.5 }).success, false)

  const roundtrip = z.toJSONSchema(converted.zodSchema)
  assert.equal(roundtrip.type, 'object')
  assert.deepEqual(roundtrip.required, ['path', 'choice'])
  assert.equal(roundtrip.additionalProperties, false)
  assert.deepEqual(roundtrip.properties.path, { type: 'string', description: 'File path' })
  assert.deepEqual(roundtrip.properties.mode.enum, ['read', 'write'])
  assert.equal(roundtrip.properties.mode.default, 'read')
  assert.equal(roundtrip.properties.choice.oneOf.length, 2)
  assert.equal(roundtrip.properties.items.type, 'array')
  assert.equal(roundtrip.properties.anything.type, undefined)
  assert.deepEqual(roundtrip.properties.nested.additionalProperties, {})
})

test('L2.1 P1 schema: unsupported DSH schema constructions fail explicitly', () => {
  const cases = [
    ['not keyword', { type: 'object', properties: { x: { not: { type: 'string' } } } }],
    ['if/then', { type: 'object', if: { properties: { x: { const: 1 } } }, then: { required: ['y'] } }],
    ['format keyword', { type: 'object', properties: { x: { type: 'string', format: 'uri' } } }],
    ['type array', { type: 'object', properties: { x: { type: ['string', 'null'] } } }],
    ['oneOf with type sibling', { type: 'object', properties: { x: { type: 'string', oneOf: [{ type: 'string' }, { type: 'number' }] } } }],
    ['oneOf single branch', { type: 'object', properties: { x: { oneOf: [{ type: 'string' }] } } }],
    ['properties on string', { type: 'object', properties: { x: { type: 'string', properties: {} } } }],
    ['additionalProperties non-boolean', { type: 'object', properties: { x: { type: 'object', additionalProperties: { type: 'string' } } } }],
    ['array root', { type: 'array', items: { type: 'string' } }],
    ['root without type', { properties: { x: { type: 'string' } } }],
    ['required non-array', { type: 'object', properties: {}, required: 'x' }],
    ['unknown keyword', { type: 'object', patternProperties: {} }],
  ]
  for (const [label, schema] of cases) {
    const converted = convertDshSchemaToZod(schema)
    assert.equal(converted.ok, false, label)
    assert.equal(converted.reason, 'schema_unsupported', label)
    assert.equal(typeof converted.error, 'string', label)
  }
})

test('L2.1 P1 digest/summary: deterministic and free of runtime objects', () => {
  const definition = { name: 'ping', description: 'Ping', parameters: pingSchema }
  const a = createClaudeHostToolSnapshot([definition], { now: 1 })
  const b = createClaudeHostToolSnapshot([definition], { now: 2 })
  assert.equal(a.digest, b.digest)
  assert.equal(digestClaudeHostTools(a.tools), a.digest)
  const changed = createClaudeHostToolSnapshot([
    { name: 'ping', description: 'Changed', parameters: pingSchema },
  ], { now: 1 })
  assert.notEqual(changed.digest, a.digest)
  assert.equal(canonicalJson({ b: 1, a: { d: 2, c: 3 } }), '{"a":{"c":3,"d":2},"b":1}')

  const summary = snapshotSummary(a)
  assert.deepEqual(summary, {
    serverName: 'dsh',
    count: 1,
    tools: [{ name: 'ping', wireName: 'mcp__dsh__ping' }],
    skipped: [],
    digest: a.digest,
    loadedAt: 1,
  })
  assert.equal('zodSchema' in summary, false)
  assert.equal('definition' in summary, false)
  assert.equal(JSON.stringify(summary).includes('"description"'), false)
})

test('L2.1 P1 result: text success maps without exposing internal value/meta', () => {
  const { callToolResult, diagnostics } = projectClaudeHostToolResult({
    isError: false,
    value: { secret: 'internal-value' },
    meta: { internal: true },
    content: [
      { type: 'text', text: 'hello' },
      { type: 'text', text: ' world' },
    ],
  })
  assert.deepEqual(callToolResult, {
    content: [{ type: 'text', text: 'hello' }, { type: 'text', text: ' world' }],
    isError: false,
  })
  assert.equal(JSON.stringify(callToolResult).includes('internal-value'), false)
  assert.equal(diagnostics.sourceIsError, false)
  assert.equal(diagnostics.mappedIsError, false)
  assert.deepEqual(diagnostics.contentKinds, ['text', 'text'])
  assert.equal(diagnostics.textBlocks, 2)
  assert.equal(diagnostics.errorMessage, null)
})

test('L2.1 P1 result: DSH failure keeps error identity/message and redacts credentials', () => {
  const { callToolResult, diagnostics } = projectClaudeHostToolResult({
    isError: true,
    error: {
      message: 'boom sk-secretvalue123 Bearer abcdefghijklmnop',
      info: { name: 'ToolTimeoutError', code: 'TOOL_TIMEOUT' },
    },
    content: [{ type: 'text', text: 'Error: boom' }],
  })
  assert.equal(callToolResult.isError, true)
  assert.deepEqual(callToolResult.content[0], { type: 'text', text: 'Error: boom' })
  assert.equal(callToolResult.content[1].type, 'text')
  assert.match(callToolResult.content[1].text, /^\[Host Tool error ToolTimeoutError\/TOOL_TIMEOUT\] /)
  assert.equal(callToolResult.content[1].text.includes('sk-secretvalue123'), false)
  assert.equal(callToolResult.content[1].text.includes('abcdefghijklmnop'), false)
  assert.equal(diagnostics.sourceIsError, true)
  assert.equal(diagnostics.mappedIsError, true)
  assert.equal(diagnostics.errorName, 'ToolTimeoutError')
  assert.equal(diagnostics.errorCode, 'TOOL_TIMEOUT')
  assert.equal(diagnostics.errorMessage.includes('sk-secretvalue123'), false)

  const fallback = projectClaudeHostToolResult({ isError: true, error: {}, content: [] })
  assert.match(fallback.callToolResult.content[0].text, /^\[Host Tool error TOOL_ERROR\] host tool failed$/)

  const stringError = projectClaudeHostToolResult({ isError: true, error: 'plain failure', content: [] })
  assert.match(stringError.callToolResult.content[0].text, /\[Host Tool error TOOL_ERROR\] plain failure$/)
})

test('L2.1 P1 result: non-text content blocks are explicit errors, never silently dropped', () => {
  const { callToolResult, diagnostics } = projectClaudeHostToolResult({
    isError: false,
    content: [
      { type: 'text', text: 'before' },
      { type: 'image', attachment: { id: 'img-1' } },
      { type: 'file', attachment: { id: 'file-1' } },
      { type: 'weird' },
    ],
  })
  assert.equal(callToolResult.isError, true)
  assert.equal(callToolResult.content.length, 5)
  assert.deepEqual(callToolResult.content[0], { type: 'text', text: 'before' })
  assert.match(callToolResult.content[1].text, /image content is not supported in v1 \(text-only\)/)
  assert.match(callToolResult.content[2].text, /file content is not supported in v1 \(text-only\)/)
  assert.match(callToolResult.content[3].text, /weird content is not supported in v1 \(text-only\)/)
  assert.equal(callToolResult.content[4].text, '[Host Tool Bridge v1 is text-only: 3 unsupported content block(s) (image, file, weird) were not delivered.]')
  assert.deepEqual(diagnostics.unsupportedContent, ['image', 'file', 'weird'])
  assert.deepEqual(diagnostics.contentKinds, ['text', 'image', 'file', 'weird'])
  assert.equal(diagnostics.mappedIsError, true)
  assert.equal(diagnostics.sourceIsError, false)
})

test('L2.1 P1 result: malformed DSH result becomes controlled error, not throw', () => {
  for (const bad of [null, undefined, 'text', 42, []]) {
    const { callToolResult, diagnostics } = projectClaudeHostToolResult(bad)
    assert.deepEqual(callToolResult, {
      content: [{ type: 'text', text: '[Host Tool Bridge] invalid DSH tool result' }],
      isError: true,
    })
    assert.equal(diagnostics.mappedIsError, true)
    assert.equal(diagnostics.errorMessage, 'invalid DSH tool result')
  }
  const empty = projectClaudeHostToolResult({ isError: false, content: [] })
  assert.deepEqual(empty.callToolResult, { content: [], isError: false })
})
