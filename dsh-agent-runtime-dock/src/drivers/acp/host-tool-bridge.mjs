/**
 * ACP Host Tool Bridge: exposes the DSH tool snapshot to an ACP Agent through
 * the shared loopback MCP server. Tool execution always goes through
 * ctx.tools.execute({ agent: facade }) and therefore through DSH approval,
 * policy and workspace guards. The ACP Agent only transports MCP calls.
 */

import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { HostToolMcpServer, createHostToolBearerToken, McpJsonRpcError, MCP_JSONRPC_ERRORS } from '../opencode/host-tool-mcp-server.mjs'
import { createHostToolSnapshot, snapshotSummary } from '../opencode/host-tool-snapshot.mjs'
import { HostToolScheduler } from '../opencode/host-tool-scheduler.mjs'
import { projectHostToolResult } from '../opencode/host-tool-result.mjs'

export const ACP_HOST_TOOL_SERVER_NAME = 'dsh'
const STDIO_PROXY_PATH = fileURLToPath(new URL('./mcp-stdio-proxy.mjs', import.meta.url))

export class AcpHostToolBridge {
  constructor(options = {}) {
    if (options.context?.tools === undefined || typeof options.context.tools.getAll !== 'function') {
      throw new TypeError('AcpHostToolBridge requires context.tools.getAll(facade)')
    }
    if (options.facade === undefined) throw new TypeError('AcpHostToolBridge requires the Agent facade')
    this.context = options.context
    this.facade = options.facade
    this.dshSessionId = options.dshSessionId
    this.nativeSessionId = options.nativeSessionId
    this.serverName = options.serverName ?? ACP_HOST_TOOL_SERVER_NAME
    this.maxParallelToolCalls = options.maxParallelToolCalls ?? 1
    this.scheduler = new HostToolScheduler({ maxParallel: this.maxParallelToolCalls })
    this.now = options.now ?? (() => Date.now())
    this.disposed = false
    this.disposePromise = undefined
    this.subscribed = false
    this.activeSnapshot = undefined
    this.generation = 0
    this.stats = { starts: 0, refreshes: 0, toolCalls: 0, toolErrors: 0, failures: 0 }
    this.mcp = new HostToolMcpServer({
      bearerToken: options.bearerToken ?? createHostToolBearerToken(),
      getCatalog: () => ({ snapshot: this.activeSnapshot, generation: this.generation }),
      onToolCall: (params, callContext) => this._handleToolCall(params, callContext),
    })
    this._onToolsChange = () => { if (!this.disposed) void this.refresh() }
  }

  async start() {
    if (this.disposed) throw new Error('AcpHostToolBridge is disposed')
    this._subscribe()
    await this.mcp.start()
    this.activeSnapshot = createHostToolSnapshot(this.context.tools.getAll(this.facade), {
      version: 1,
      serverName: this.serverName,
      now: this.now(),
    })
    this.generation = 1
    this.stats.starts += 1
    return this
  }

  _subscribe() {
    if (this.subscribed || typeof this.context?.on !== 'function') return
    try {
      this.context.on('tools/change', this._onToolsChange)
      this.subscribed = true
    } catch { /* optional live refresh */ }
  }

  _unsubscribe() {
    if (!this.subscribed) return
    this.subscribed = false
    try { this.context.off?.('tools/change', this._onToolsChange) } catch { /* ignore */ }
  }

  async refresh() {
    if (this.disposed) return
    try {
      const definitions = this.context.tools.getAll(this.facade)
      const snapshot = createHostToolSnapshot(definitions, {
        version: (this.activeSnapshot?.version ?? 0) + 1,
        serverName: this.serverName,
        now: this.now(),
      })
      this.activeSnapshot = snapshot
      this.generation += 1
      this.stats.refreshes += 1
    } catch {
      this.stats.failures += 1
    }
  }

  /** ACP session/new mcpServers entry for this bridge. */
  mcpServerDescriptor(transport = 'http') {
    if (this.mcp.url === undefined) throw new Error('AcpHostToolBridge has not started')
    if (transport === 'stdio') {
      return {
        type: 'stdio',
        name: this.serverName,
        command: process.execPath,
        args: [STDIO_PROXY_PATH],
        env: [
          { name: 'DSH_HOST_TOOL_MCP_URL', value: this.mcp.url },
          { name: 'DSH_HOST_TOOL_MCP_TOKEN', value: this.mcp.bearerToken },
        ],
      }
    }
    return {
      type: 'http',
      name: this.serverName,
      url: this.mcp.url,
      headers: [{ name: 'Authorization', value: 'Bearer ' + this.mcp.bearerToken }],
    }
  }

  async _handleToolCall(params, callContext = {}) {
    if (this.disposed) throw new McpJsonRpcError(MCP_JSONRPC_ERRORS.INTERNAL, 'host tool bridge is disposed')
    if (params === null || typeof params !== 'object' || Array.isArray(params)) {
      throw new McpJsonRpcError(MCP_JSONRPC_ERRORS.INVALID_PARAMS, 'tools/call params must be an object')
    }
    const name = params.name
    if (typeof name !== 'string' || name.length === 0) {
      throw new McpJsonRpcError(MCP_JSONRPC_ERRORS.INVALID_PARAMS, 'tools/call name must be a non-empty string')
    }
    const snapshot = this.activeSnapshot
    const definition = snapshot?.definitions?.get?.(name)
    if (definition === undefined) {
      throw new McpJsonRpcError(MCP_JSONRPC_ERRORS.INVALID_PARAMS, 'unknown or unavailable host tool: ' + name)
    }
    const args = params.arguments === undefined || params.arguments === null ? {} : params.arguments
    if (typeof args !== 'object' || Array.isArray(args)) {
      throw new McpJsonRpcError(MCP_JSONRPC_ERRORS.INVALID_PARAMS, 'tools/call arguments must be a JSON object')
    }
    if (typeof this.context.tools.execute !== 'function') {
      throw new McpJsonRpcError(MCP_JSONRPC_ERRORS.INTERNAL, 'host tool execution is unavailable')
    }
    let concurrencySafe = false
    try { concurrencySafe = definition.isConcurrencySafe?.(args) === true } catch { concurrencySafe = false }
    const dshCallId = 'hostcall_' + randomUUID()
    this.stats.toolCalls += 1
    let output
    try {
      output = await this.scheduler.enqueue({
        concurrencySafe,
        run: async () => {
          const batch = await this.context.tools.execute({
            calls: [{ type: 'tool-call', id: dshCallId, name, arguments: JSON.stringify(args) }],
            signal: callContext.signal ?? new AbortController().signal,
            agent: this.facade,
            maxParallelToolCalls: 1,
          })
          const entry = Array.isArray(batch?.results) ? batch.results.find((item) => item?.callId === dshCallId) : undefined
          if (entry?.result === undefined) throw new Error('DSH host tool execution returned no result')
          return entry.result
        },
      })
    } catch (error) {
      this.stats.toolErrors += 1
      throw new McpJsonRpcError(MCP_JSONRPC_ERRORS.INTERNAL, 'DSH host tool execution failed: ' + String(error?.message ?? error).slice(0, 1000))
    }
    const projected = projectHostToolResult(output)
    if (projected.mcp.isError) this.stats.toolErrors += 1
    return projected.mcp
  }

  async dispose() {
    if (this.disposePromise !== undefined) return this.disposePromise
    this.disposePromise = (async () => {
      if (this.disposed) return
      this.disposed = true
      this._unsubscribe()
      try { this.mcp.abortAll('ACP host tool bridge disposed') } catch { /* ignore */ }
      try { await this.mcp.dispose() } catch { /* ignore */ }
    })()
    return this.disposePromise
  }

  snapshot() {
    const mcp = this.mcp.snapshot()
    return {
      serverName: this.serverName,
      running: mcp.running === true,
      mcp,
      catalog: snapshotSummary(this.activeSnapshot ?? { version: 0, digest: 'empty', tools: [], skipped: [], loadedAt: 0 }),
      generation: this.generation,
      stats: { ...this.stats },
    }
  }
}
