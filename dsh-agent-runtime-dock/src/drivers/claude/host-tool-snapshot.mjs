/**
 * M4-L2.1 Claude Host Tool Bridge · immutable DSH tool snapshot projection.
 *
 * Projects `ctx.tools.getAll(facade)` into the raw DSH tool names exposed by an
 * SDK in-process MCP server (`mcp__dsh__<rawName>`). Only the DSH-supported
 * JSON Schema subset is accepted and converted to a Zod schema for
 * `createSdkMcpServer`; unsupported schemas/names are skipped visibly or fail
 * closed, never silently renamed or downgraded.
 */

import { createHash } from 'node:crypto'
import * as z from 'zod'

export const CLAUDE_HOST_TOOL_SERVER_NAME = 'dsh'
export const CLAUDE_HOST_TOOL_WIRE_PREFIX = 'mcp__dsh__'
export const CLAUDE_HOST_TOOL_RAW_NAME_PATTERN = /^[A-Za-z0-9_-]{1,54}$/
export const CLAUDE_HOST_TOOL_RESERVED_NAMES = Object.freeze(new Set(['run_code']))
export const CLAUDE_HOST_TOOL_MAX_WIRE_NAME_LENGTH = 64
export const CLAUDE_HOST_TOOL_SKIP_REASONS = Object.freeze([
  'invalid_name',
  'reserved_name',
  'invalid_schema',
  'schema_unsupported',
])

export class ClaudeHostToolSnapshotError extends Error {
  constructor(message, options = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'ClaudeHostToolSnapshotError'
    this.code = 'CLAUDE_HOST_TOOL_SNAPSHOT_INVALID'
  }
}

function isPlainObject(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function shortName(value) {
  if (typeof value === 'string') return value.length > 200 ? value.slice(0, 200) + '…' : value
  try {
    return String(value).slice(0, 200)
  } catch {
    return '<unprintable>'
  }
}

/** Deterministic JSON: object keys sorted, arrays keep order. */
export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return '[' + value.map((item) => canonicalJson(item)).join(',') + ']'
  const keys = Object.keys(value).sort()
  return '{' + keys.map((key) => JSON.stringify(key) + ':' + canonicalJson(value[key])).join(',') + '}'
}

/** Digest the serializable MCP-visible projection only. */
export function digestClaudeHostTools(tools) {
  const projection = tools.map((tool) => ({
    name: tool.name,
    wireName: tool.wireName,
    description: tool.description,
    inputSchema: tool.inputSchema,
  }))
  return createHash('sha256').update(canonicalJson(projection)).digest('hex')
}

function cloneJson(value) {
  if (value === undefined) return undefined
  try {
    const text = JSON.stringify(value)
    if (text === undefined) return undefined
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

const SCHEMA_KEYS = new Set([
  'type', 'oneOf', 'properties', 'required', 'additionalProperties', 'items',
  'enum', 'const', 'description', 'title', 'default', 'examples',
])
const SCHEMA_TYPES = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null'])
const SCALAR_TYPES = new Set(['string', 'number', 'integer', 'boolean', 'null'])
const ONE_OF_SIBLING_KEYS = ['properties', 'required', 'additionalProperties', 'items', 'enum', 'const']

function isJsonScalar(value) {
  return typeof value === 'string'
    || typeof value === 'boolean'
    || value === null
    || (typeof value === 'number' && Number.isFinite(value))
}

function checkSchemaNode(node, path, violations) {
  if (!isPlainObject(node)) {
    violations.push(`${path} must be a schema object`)
    return
  }
  for (const key of Object.keys(node)) {
    if (!SCHEMA_KEYS.has(key)) {
      violations.push(`${path}.${key} is not a supported keyword`)
    }
  }
  if (Object.hasOwn(node, 'description') && typeof node.description !== 'string') {
    violations.push(`${path}.description must be a string`)
  }
  if (Object.hasOwn(node, 'title') && typeof node.title !== 'string') {
    violations.push(`${path}.title must be a string`)
  }
  if (Object.hasOwn(node, 'enum')) {
    if (!Array.isArray(node.enum) || node.enum.some((item) => !isJsonScalar(item))) {
      violations.push(`${path}.enum must be an array of JSON scalars`)
    }
  }
  if (Object.hasOwn(node, 'const') && !isJsonScalar(node.const)) {
    violations.push(`${path}.const must be a JSON scalar`)
  }

  const hasType = Object.hasOwn(node, 'type')
  const hasOneOf = Object.hasOwn(node, 'oneOf')
  if (hasType && hasOneOf) {
    violations.push(`${path} cannot declare both type and oneOf`)
    return
  }
  if (!hasType && !hasOneOf) {
    for (const key of ONE_OF_SIBLING_KEYS) {
      if (Object.hasOwn(node, key)) violations.push(`${path}.${key} requires type or oneOf`)
    }
    return
  }
  if (hasOneOf) {
    for (const key of ONE_OF_SIBLING_KEYS) {
      if (Object.hasOwn(node, key)) violations.push(`${path}.${key} is not supported beside oneOf`)
    }
    if (!Array.isArray(node.oneOf) || node.oneOf.length < 2) {
      violations.push(`${path}.oneOf must be an array of at least two schemas`)
    } else {
      node.oneOf.forEach((branch, index) => checkSchemaNode(branch, `${path}.oneOf[${index}]`, violations))
    }
    return
  }

  const type = node.type
  if (typeof type !== 'string' || !SCHEMA_TYPES.has(type)) {
    violations.push(Array.isArray(type)
      ? `${path}.type must be a single type string`
      : `${path}.type must be one of ${[...SCHEMA_TYPES].join('/')}`)
    return
  }
  const allowedFor = {
    properties: ['object'],
    required: ['object'],
    additionalProperties: ['object'],
    items: ['array'],
    enum: [...SCALAR_TYPES],
    const: [...SCALAR_TYPES],
  }
  for (const [key, types] of Object.entries(allowedFor)) {
    if (Object.hasOwn(node, key) && !types.includes(type)) {
      violations.push(`${path}.${key} is not supported on type "${type}"`)
    }
  }
  if (type === 'object') {
    if (Object.hasOwn(node, 'properties')) {
      if (!isPlainObject(node.properties)) {
        violations.push(`${path}.properties must be an object of schemas`)
      } else {
        for (const [key, child] of Object.entries(node.properties)) {
          checkSchemaNode(child, `${path}.properties.${key}`, violations)
        }
      }
    }
    if (Object.hasOwn(node, 'required')) {
      if (!Array.isArray(node.required) || node.required.some((item) => typeof item !== 'string')) {
        violations.push(`${path}.required must be an array of strings`)
      } else {
        const declared = isPlainObject(node.properties) ? node.properties : {}
        for (const key of node.required) {
          if (!Object.hasOwn(declared, key)) {
            violations.push(`${path}.required names "${key}" which is not in properties`)
          }
        }
      }
    }
    if (Object.hasOwn(node, 'additionalProperties') && typeof node.additionalProperties !== 'boolean') {
      violations.push(`${path}.additionalProperties must be a boolean`)
    }
  } else if (type === 'array') {
    if (Object.hasOwn(node, 'items')) {
      checkSchemaNode(node.items, `${path}.items`, violations)
    }
  }
  // The schema itself was cloned from JSON before validation, so annotation
  // values already survive JSON projection.
}

/** Validate the DSH-supported JSON Schema subset; returns violation strings. */
export function validateDshJsonSchema(schema) {
  const violations = []
  if (!isPlainObject(schema)) return ['$ must be a schema object']
  if (schema.type !== 'object') return ['$ must be an object-rooted schema (type "object")']
  checkSchemaNode(schema, '$', violations)
  return violations
}

/**
 * Clone and normalize a DSH ToolDefinition.parameters value.
 * @returns {{ok:true, schema:object} | {ok:false, reason:string}}
 */
function prepareInputSchema(parameters) {
  if (!isPlainObject(parameters)) return { ok: false, reason: 'invalid_schema' }
  let source = parameters
  if (Object.keys(source).length === 0) source = { type: 'object', properties: {} }
  const schema = cloneJson(source)
  if (!isPlainObject(schema)) return { ok: false, reason: 'invalid_schema' }
  if (schema.type !== 'object') return { ok: false, reason: 'invalid_schema' }
  return { ok: true, schema }
}

/**
 * Convert the DSH JSON Schema subset to the Zod schema accepted by the SDK's
 * in-process MCP server. Anything outside the DSH subset fails explicitly.
 * @param {object} schema
 * @returns {{ok:true, zodSchema:object} | {ok:false, reason:'schema_unsupported', error:string}}
 */
export function convertDshSchemaToZod(schema) {
  const violations = validateDshJsonSchema(schema)
  if (violations.length > 0) {
    return { ok: false, reason: 'schema_unsupported', error: violations.join('; ') }
  }
  try {
    const zodSchema = z.fromJSONSchema(schema)
    // Force the same JSON Schema projection MCP tools/list uses; an
    // unconvertible schema must be skipped before it reaches the SDK server.
    z.toJSONSchema(zodSchema)
    return { ok: true, zodSchema }
  } catch (error) {
    return { ok: false, reason: 'schema_unsupported', error: String(error?.message ?? error) }
  }
}

/**
 * Project `ctx.tools.getAll(facade)` definitions into an immutable snapshot.
 * @param {Array<object>} definitions
 * @param {{ version?:number, serverName?:string, now?:number }} [options]
 */
export function createClaudeHostToolSnapshot(definitions, options = {}) {
  if (!Array.isArray(definitions)) {
    throw new TypeError('createClaudeHostToolSnapshot() requires an array of tool definitions')
  }
  const serverName = options.serverName ?? CLAUDE_HOST_TOOL_SERVER_NAME
  if (typeof serverName !== 'string' || !/^[A-Za-z0-9_-]+$/.test(serverName)) {
    throw new ClaudeHostToolSnapshotError('invalid Claude host tool server name: ' + shortName(serverName))
  }
  const wirePrefix = 'mcp__' + serverName + '__'
  const maxRawLength = CLAUDE_HOST_TOOL_MAX_WIRE_NAME_LENGTH - wirePrefix.length
  if (maxRawLength < 1) {
    throw new ClaudeHostToolSnapshotError('Claude host tool server name is too long for a 64-char wire name')
  }
  const rawNamePattern = new RegExp('^[A-Za-z0-9_-]{1,' + maxRawLength + '}$')

  const tools = []
  const skipped = []
  const seenRaw = new Set()
  const seenWire = new Set()
  const byRawName = new Map()
  const byWireName = new Map()

  for (const definition of definitions) {
    const rawName = typeof definition?.name === 'string' ? definition.name : ''
    if (rawName === '') {
      skipped.push({ name: shortName(definition?.name), reason: 'invalid_name' })
      continue
    }
    if (CLAUDE_HOST_TOOL_RESERVED_NAMES.has(rawName)) {
      skipped.push({ name: rawName, reason: 'reserved_name' })
      continue
    }
    if (!rawNamePattern.test(rawName)) {
      skipped.push({ name: rawName, reason: 'invalid_name' })
      continue
    }
    if (seenRaw.has(rawName)) {
      throw new ClaudeHostToolSnapshotError('duplicate DSH host tool name: ' + rawName)
    }
    seenRaw.add(rawName)

    const prepared = prepareInputSchema(definition.parameters)
    if (!prepared.ok) {
      skipped.push({ name: rawName, reason: prepared.reason })
      continue
    }
    const converted = convertDshSchemaToZod(prepared.schema)
    if (!converted.ok) {
      skipped.push({ name: rawName, reason: converted.reason })
      continue
    }
    const wireName = wirePrefix + rawName
    if (seenWire.has(wireName)) {
      throw new ClaudeHostToolSnapshotError('duplicate Claude host tool wire name: ' + wireName)
    }
    seenWire.add(wireName)
    const entry = Object.freeze({
      name: rawName,
      wireName,
      description: typeof definition.description === 'string' ? definition.description : '',
      inputSchema: prepared.schema,
      zodSchema: converted.zodSchema,
      definition,
    })
    tools.push(entry)
    byRawName.set(rawName, entry)
    byWireName.set(wireName, entry)
  }

  tools.sort((a, b) => a.name.localeCompare(b.name))
  skipped.sort((a, b) => a.name.localeCompare(b.name) || a.reason.localeCompare(b.reason))
  const frozenTools = Object.freeze(tools)
  const frozenSkipped = Object.freeze(skipped)
  const snapshot = {
    version: options.version ?? 1,
    digest: digestClaudeHostTools(frozenTools),
    serverName,
    wirePrefix,
    loadedAt: options.now ?? Date.now(),
    tools: frozenTools,
    skipped: frozenSkipped,
    byRawName,
    byWireName,
  }
  return Object.freeze(snapshot)
}

/** What diagnostics/tests need; never includes schemas, definitions, or Zod objects. */
export function snapshotSummary(snapshot) {
  return {
    serverName: snapshot.serverName,
    count: snapshot.tools.length,
    tools: snapshot.tools.map((tool) => ({ name: tool.name, wireName: tool.wireName })),
    skipped: snapshot.skipped.map((item) => ({ ...item })),
    digest: snapshot.digest,
    loadedAt: snapshot.loadedAt,
  }
}
