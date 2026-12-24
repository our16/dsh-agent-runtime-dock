/**
 * M3-B2.3.2 Host Tool Bridge · immutable DSH tool snapshot projection.
 *
 * MCP tools/list exposes the *raw* DSH toolName. OpenCode's MCP server
 * namespace adds the model-visible `dsh_` prefix itself; this module never
 * adds or removes that prefix from the wire name.
 */

import { createHash } from 'node:crypto'

/** Conservative raw-name budget: OpenCode's `dsh_` prefix then stays <= 64. */
export const HOST_TOOL_RAW_NAME_PATTERN = /^[A-Za-z0-9_-]{1,60}$/
export const HOST_TOOL_MODEL_PREFIX = 'dsh_'
export const HOST_TOOL_SERVER_NAME = 'dsh'

export class HostToolSnapshotError extends Error {
  constructor(message, options = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'HostToolSnapshotError'
    this.code = 'HOST_TOOL_SNAPSHOT_INVALID'
  }
}

/** Deterministic JSON: object keys are sorted, arrays keep order. */
export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return '[' + value.map((item) => canonicalJson(item)).join(',') + ']'
  const keys = Object.keys(value).sort()
  return '{' + keys.map((key) => JSON.stringify(key) + ':' + canonicalJson(value[key])).join(',') + '}'
}

/** Digest the MCP-visible projection only (not bookkeeping such as version). */
export function digestHostTools(tools) {
  const projection = tools.map((tool) => ({ name: tool.name, description: tool.description, inputSchema: tool.inputSchema }))
  return createHash('sha256').update(canonicalJson(projection)).digest('hex')
}

function shortName(value) {
  if (typeof value === 'string') return value.length > 200 ? value.slice(0, 200) + '…' : value
  try { return String(value).slice(0, 200) } catch { return '<unprintable>' }
}

function cloneSchema(parameters) {
  if (parameters === undefined) return { type: 'object', properties: {} }
  if (parameters === null || typeof parameters !== 'object' || Array.isArray(parameters)) return undefined
  let schema
  try { schema = JSON.parse(JSON.stringify(parameters)) } catch { return undefined }
  if (schema === null || typeof schema !== 'object' || Array.isArray(schema) || schema.type !== 'object') return undefined
  return schema
}

/**
 * Project `ctx.tools.getAll(facade)` definitions into an immutable snapshot.
 * Invalid/reserved/prefix-colliding names are skipped *visibly* (never renamed).
 * @param {Array<object>} definitions ToolDefinition[] from getAll(facade)
 * @param {{ version?: number, serverName?: string, now?: number }} options
 */
export function createHostToolSnapshot(definitions, options = {}) {
  if (!Array.isArray(definitions)) throw new TypeError('createHostToolSnapshot() requires an array of tool definitions')
  const serverName = options.serverName ?? HOST_TOOL_SERVER_NAME
  const tools = []
  const skipped = []
  const seen = new Set()
  const definitionsByName = new Map()
  for (const definition of definitions) {
    const rawName = typeof definition?.name === 'string' ? definition.name : ''
    if (rawName === '') { skipped.push({ name: shortName(definition?.name), reason: 'invalid_name' }); continue }
    if (rawName === 'run_code') { skipped.push({ name: rawName, reason: 'reserved_name' }); continue }
    if (rawName.startsWith(HOST_TOOL_MODEL_PREFIX)) { skipped.push({ name: rawName, reason: 'prefix_reserved' }); continue }
    if (!HOST_TOOL_RAW_NAME_PATTERN.test(rawName)) { skipped.push({ name: rawName, reason: 'invalid_name' }); continue }
    if (seen.has(rawName)) throw new HostToolSnapshotError('duplicate DSH host tool name: ' + rawName)
    seen.add(rawName)
    const inputSchema = cloneSchema(definition?.parameters)
    if (inputSchema === undefined) { skipped.push({ name: rawName, reason: 'invalid_schema' }); continue }
    definitionsByName.set(rawName, definition)
    tools.push({
      name: rawName,
      description: typeof definition?.description === 'string' ? definition.description : '',
      inputSchema,
      modelName: serverName + '_' + rawName,
    })
  }
  tools.sort((a, b) => a.name.localeCompare(b.name))
  skipped.sort((a, b) => a.name.localeCompare(b.name) || a.reason.localeCompare(b.reason))
  return {
    version: options.version ?? 1,
    digest: digestHostTools(tools),
    tools,
    skipped,
    // Non-serialized runtime lookup used by the Execution stage for
    // isConcurrencySafe(args). It is never included in MCP/diagnostics output.
    definitions: definitionsByName,
    loadedAt: options.now ?? Date.now(),
  }
}

/** What an MCP tools/list result may contain (never internal bookkeeping). */
export function mcpToolsList(snapshot) {
  return snapshot.tools.map((tool) => ({ name: tool.name, description: tool.description, inputSchema: structuredClone(tool.inputSchema) }))
}

/** Names only; used in diagnostics in place of full schemas. */
export function snapshotSummary(snapshot) {
  return {
    version: snapshot.version,
    digest: snapshot.digest,
    count: snapshot.tools.length,
    tools: snapshot.tools.map((tool) => ({ name: tool.name, modelName: tool.modelName })),
    skipped: snapshot.skipped.map((item) => ({ ...item })),
    loadedAt: snapshot.loadedAt,
  }
}
