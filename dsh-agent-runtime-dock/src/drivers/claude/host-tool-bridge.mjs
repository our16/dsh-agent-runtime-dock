/**
 * M4-L2.1 Claude Host Tool Bridge · SDK in-process MCP server construction.
 *
 * P2.1 scope: build the official `createSdkMcpServer` configuration from an
 * immutable P1 snapshot. The handler callback is injected; lifecycle and
 * execution live in the bridge core (P2.2+).
 */

import { redactClaudeText } from './errors.mjs'

export const CLAUDE_HOST_TOOL_BRIDGE_ERROR_CODE = 'CLAUDE_HOST_TOOL_BRIDGE_FAILED'

export class ClaudeHostToolBridgeError extends Error {
  constructor(message, options = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'ClaudeHostToolBridgeError'
    this.code = options.code ?? CLAUDE_HOST_TOOL_BRIDGE_ERROR_CODE
  }
}

function safeMessage(error) {
  return redactClaudeText(String(error?.message ?? error)).slice(0, 1000)
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Build the per-turn in-process MCP server from a P1 snapshot.
 *
 * @param {object} snapshot result of createClaudeHostToolSnapshot()
 * @param {object} options
 * @param {Function} options.createSdkMcpServer official SDK createSdkMcpServer
 * @param {Function} options.executeToolCall (tool, args, extra) => Promise<CallToolResult>
 * @param {boolean} [options.alwaysLoad=true]
 * @param {string} [options.serverVersion='1.0.0']
 */
export function createClaudeHostToolServer(snapshot, options = {}) {
  if (!isPlainObject(snapshot) || !Array.isArray(snapshot.tools) || typeof snapshot.serverName !== 'string') {
    throw new ClaudeHostToolBridgeError('Claude host tool server requires a valid snapshot')
  }
  if (typeof options.createSdkMcpServer !== 'function') {
    throw new ClaudeHostToolBridgeError('Claude host tool server requires the official createSdkMcpServer API')
  }
  if (typeof options.executeToolCall !== 'function') {
    throw new ClaudeHostToolBridgeError('Claude host tool server requires an executeToolCall handler')
  }

  const allowedTools = Object.freeze(snapshot.tools.map((tool) => tool.wireName))
  if (snapshot.tools.length === 0) {
    return Object.freeze({
      hasTools: false,
      mcpServers: undefined,
      allowedTools,
      instance: undefined,
      serverConfig: undefined,
      async close() {},
    })
  }

  const tools = snapshot.tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: tool.zodSchema,
    handler: (args, extra) => options.executeToolCall(tool, args, extra),
  }))

  let serverConfig
  try {
    serverConfig = options.createSdkMcpServer({
      name: snapshot.serverName,
      version: options.serverVersion ?? '1.0.0',
      alwaysLoad: options.alwaysLoad !== false,
      tools,
    })
  } catch (error) {
    throw new ClaudeHostToolBridgeError('Claude host tool MCP server construction failed: ' + safeMessage(error), { cause: error })
  }
  if (!isPlainObject(serverConfig)
    || serverConfig.type !== 'sdk'
    || serverConfig.name !== snapshot.serverName
    || !isPlainObject(serverConfig.instance)
    || typeof serverConfig.instance.connect !== 'function') {
    throw new ClaudeHostToolBridgeError('createSdkMcpServer() did not return a valid in-process SDK MCP server')
  }

  let closePromise
  const close = () => {
    closePromise ??= (async () => {
      try {
        if (typeof serverConfig.instance.close === 'function') await serverConfig.instance.close()
      } catch {
        // Best-effort close: the Query cleanup owns the transport lifecycle.
      }
    })()
    return closePromise
  }

  return Object.freeze({
    hasTools: true,
    mcpServers: Object.freeze({ [snapshot.serverName]: serverConfig }),
    allowedTools,
    instance: serverConfig.instance,
    serverConfig,
    close,
  })
}
