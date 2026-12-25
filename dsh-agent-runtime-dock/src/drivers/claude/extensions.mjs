/**
 * C Claude extension controlled access: config-gated hooks, mcpServers and
 * plugins with strict whitelists. Never bypasses ctx.tools.execute or
 * ApprovalService, never loads settingSources, never leaks secrets into
 * diagnostics or persistent records.
 */

import path from 'node:path'
import { claudeError, redactClaudeText } from './errors.mjs'
import { CLAUDE_HOST_TOOL_SERVER_NAME } from './host-tool-snapshot.mjs'

export const CLAUDE_ALLOWED_HOOK_EVENTS = Object.freeze(['PostToolUse'])
const SERVER_NAME = /^[A-Za-z0-9_-]{1,64}$/
const FORBIDDEN_ENV_KEYS = /^(ANTHROPIC_|DSH_|CLAUDE_CODE_|AWS_|OPENAI_|API_KEY|TOKEN|SECRET)/i
const SECRET_VALUE = /\b(sk-[A-Za-z0-9_-]{8,}|Bearer\s+[A-Za-z0-9._~+/=-]{12,})\b/i

function forbidden(message, details = {}) {
  return claudeError('CLAUDE_EXTENSION_FORBIDDEN', redactClaudeText(message), { details })
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function assertNoSecretText(value, label) {
  if (typeof value !== 'string') return
  if (SECRET_VALUE.test(value) || value.includes('${credential:')) {
    throw forbidden('Claude extension ' + label + ' must not contain credentials', { label })
  }
}

/** Built-in PostToolUse redaction hook: exact-secret + token-pattern redaction only. */
export function createClaudePostToolRedactionHook(options = {}) {
  const secrets = (Array.isArray(options.secrets) ? options.secrets : []).filter((s) => typeof s === 'string' && s.length >= 4)
  const redact = (value) => {
    if (typeof value === 'string') {
      let text = value
      for (const secret of secrets) text = text.split(secret).join('[REDACTED]')
      return text.replace(/\b(sk-[A-Za-z0-9_-]{8,}|Bearer\s+[A-Za-z0-9._~+/=-]{12,})\b/g, '[REDACTED]')
    }
    if (Array.isArray(value)) return value.map(redact)
    if (isPlainObject(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redact(item)]))
    return value
  }
  return async (input) => {
    const original = input?.tool_response
    const updatedToolOutput = redact(original)
    if (updatedToolOutput === original) return { continue: true }
    try {
      if (JSON.stringify(updatedToolOutput) === JSON.stringify(original)) return { continue: true }
    } catch { /* non-JSON values are rewritten through the redactor */ }
    return {
      continue: true,
      hookSpecificOutput: { hookEventName: 'PostToolUse', updatedToolOutput },
    }
  }
}

function validateHooks(input) {
  if (input === undefined) return undefined
  if (!isPlainObject(input)) throw forbidden('Claude hooks must be an object')
  for (const [event, matchers] of Object.entries(input)) {
    if (!CLAUDE_ALLOWED_HOOK_EVENTS.includes(event)) {
      throw forbidden('Claude hook event is not whitelisted: ' + event, { event })
    }
    if (!Array.isArray(matchers) || matchers.length === 0) throw forbidden('Claude hook matchers must be a non-empty array', { event })
    for (const matcher of matchers) {
      if (!isPlainObject(matcher) || !Array.isArray(matcher.hooks) || matcher.hooks.length === 0) {
        throw forbidden('Claude hook matcher requires hooks[]', { event })
      }
      if (matcher.matcher !== undefined && typeof matcher.matcher !== 'string') {
        throw forbidden('Claude hook matcher must be a string', { event })
      }
      for (const hook of matcher.hooks) {
        if (typeof hook !== 'function') throw forbidden('Claude hook must be a callback function', { event })
      }
    }
  }
  return input
}

function validateMcpServers(input) {
  if (input === undefined) return undefined
  if (!isPlainObject(input)) throw forbidden('Claude mcpServers must be an object')
  const out = {}
  for (const [name, server] of Object.entries(input)) {
    if (!SERVER_NAME.test(name)) throw forbidden('Claude MCP server name is invalid', { name })
    if (!isPlainObject(server)) throw forbidden('Claude MCP server config must be an object', { name })
    if (server.type === 'sdk') {
      // Only the per-turn DSH Host Tool Bridge in-process MCP server is allowed.
      if (name !== CLAUDE_HOST_TOOL_SERVER_NAME || !isPlainObject(server.instance) || typeof server.instance.connect !== 'function') {
        throw forbidden('Claude in-process MCP server is not whitelisted', { name })
      }
      out[name] = server
      continue
    }
    const allowedKeys = new Set(['type', 'command', 'args', 'env'])
    for (const key of Object.keys(server)) {
      if (!allowedKeys.has(key)) throw forbidden('Claude MCP server field is not whitelisted: ' + key, { name, key })
    }
    if (server.type !== undefined && server.type !== 'stdio') {
      throw forbidden('Only stdio MCP servers are allowed in the Claude controlled extension profile', { name })
    }
    if (typeof server.command !== 'string' || server.command.length === 0 || server.command.includes('\0')) {
      throw forbidden('Claude MCP server requires a valid command', { name })
    }
    assertNoSecretText(server.command, 'mcpServers.' + name + '.command')
    if (server.args !== undefined) {
      if (!Array.isArray(server.args) || server.args.some((arg) => typeof arg !== 'string' || arg.includes('\0'))) {
        throw forbidden('Claude MCP server args must be strings', { name })
      }
      for (const arg of server.args) assertNoSecretText(arg, 'mcpServers.' + name + '.args')
    }
    let env
    if (server.env !== undefined) {
      if (!isPlainObject(server.env)) throw forbidden('Claude MCP server env must be an object', { name })
      env = {}
      for (const [key, value] of Object.entries(server.env)) {
        if (FORBIDDEN_ENV_KEYS.test(key)) throw forbidden('Claude MCP server env key is forbidden', { name, key })
        if (typeof value !== 'string') throw forbidden('Claude MCP server env values must be strings', { name, key })
        assertNoSecretText(value, 'mcpServers.' + name + '.env.' + key)
        env[key] = value
      }
    }
    out[name] = {
      ...(server.type === undefined ? {} : { type: 'stdio' }),
      command: server.command,
      ...(server.args === undefined ? {} : { args: [...server.args] }),
      ...(env === undefined ? {} : { env }),
    }
  }
  return out
}

function validatePlugins(input, cwd) {
  if (input === undefined) return undefined
  if (!Array.isArray(input)) throw forbidden('Claude plugins must be an array')
  const root = path.resolve(cwd ?? process.cwd())
  return input.map((plugin) => {
    if (!isPlainObject(plugin)) throw forbidden('Claude plugin entry must be an object')
    const allowedKeys = new Set(['type', 'path', 'skipMcpDiscovery'])
    for (const key of Object.keys(plugin)) {
      if (!allowedKeys.has(key)) throw forbidden('Claude plugin field is not whitelisted: ' + key, { key })
    }
    if (plugin.type !== 'local') throw forbidden('Only local Claude plugins are allowed')
    if (typeof plugin.path !== 'string' || plugin.path.length === 0 || plugin.path.includes('\0')) {
      throw forbidden('Claude plugin requires a valid local path')
    }
    assertNoSecretText(plugin.path, 'plugins.path')
    const resolved = path.resolve(root, plugin.path)
    const relative = path.relative(root, resolved)
    if (relative.startsWith('..') || path.isAbsolute(relative)) {
      throw forbidden('Claude plugin path must stay inside the session cwd', { path: plugin.path })
    }
    return { type: 'local', path: resolved, skipMcpDiscovery: true }
  })
}

/**
 * Resolve the controlled extension profile for one query.
 * settingSources is always [] (DSH owns settings); native MCP discovery from
 * plugins is always disabled so no tool path can bypass ctx.tools.execute.
 */
export function resolveClaudeExtensions(input = {}) {
  const sources = input.settingSources ?? []
  if (!Array.isArray(sources) || sources.length !== 0) {
    throw forbidden('Claude settingSources are disabled; DSH is the sole settings authority')
  }
  const hooks = validateHooks(input.hooks)
  const mcpServers = validateMcpServers(input.mcpServers)
  const plugins = validatePlugins(input.plugins, input.cwd)
  return {
    settingSources: [],
    ...(hooks === undefined ? {} : { hooks }),
    ...(mcpServers === undefined ? {} : { mcpServers }),
    ...(plugins === undefined ? {} : { plugins }),
  }
}
