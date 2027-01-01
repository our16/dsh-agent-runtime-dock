#!/usr/bin/env node
/**
 * Minimal ACP v1 test Agent: newline-delimited JSON-RPC over stdio.
 * Deterministic prompt behaviors driven by text keywords.
 */
import { randomUUID } from 'node:crypto'

let sessionCounter = 0
const pendingPrompts = new Map()
const pendingClientRequests = new Map()
let clientRequestId = 0
let buffer = ''
const sessionMcpServers = new Map()
const sessionModels = new Map()
const sessionConfigs = new Map()

function send(message) {
  process.stdout.write(JSON.stringify(message) + '\n')
}

function respond(id, result) {
  send({ jsonrpc: '2.0', id, result })
}

function respondError(id, code, message) {
  send({ jsonrpc: '2.0', id, error: { code, message } })
}

function notification(method, params) {
  send({ jsonrpc: '2.0', method, params })
}

function update(sessionId, payload) {
  notification('session/update', { sessionId, update: payload })
}

function requestClient(method, params) {
  const id = `client-${++clientRequestId}`
  return new Promise((resolve) => {
    pendingClientRequests.set(id, resolve)
    send({ jsonrpc: '2.0', id, method, params })
  })
}

async function runPrompt(id, params) {
  const sessionId = params.sessionId
  const text = (params.prompt ?? []).filter((block) => block?.type === 'text').map((block) => block.text).join('')
  const pending = { id, sessionId, text, cancelled: false }
  pendingPrompts.set(sessionId, pending)

  if (text.includes('crash')) {
    update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'before crash' } })
    setTimeout(() => process.exit(7), 20)
    return
  }
  if (text.includes('fail')) {
    pendingPrompts.delete(sessionId)
    respondError(id, -32000, 'fake prompt failure')
    return
  }
  if (text.includes('cancel')) {
    update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'waiting for cancel' } })
    return
  }

  if (text.includes('clientfs')) {
    const filePath = text.slice(text.indexOf('clientfs') + 8).trim()
    const read = await requestClient('fs/read_text_file', { sessionId, path: filePath })
    await requestClient('fs/write_text_file', { sessionId, path: filePath + '.out', content: 'written by acp' })
    update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `read=${read?.content ?? 'none'}` } })
  }
  if (text.includes('terminal')) {
    const cwd = text.slice(text.indexOf('terminal') + 8).trim()
    const created = await requestClient('terminal/create', {
      sessionId,
      command: process.execPath,
      args: ['-e', 'process.stdout.write("TERM_OK")'],
      cwd: cwd || undefined,
      env: [],
    })
    if (created?.terminalId) {
      const exited = await requestClient('terminal/wait_for_exit', { sessionId, terminalId: created.terminalId })
      const output = await requestClient('terminal/output', { sessionId, terminalId: created.terminalId })
      await requestClient('terminal/release', { sessionId, terminalId: created.terminalId })
      update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `terminal=${output?.output ?? ''}:${exited?.exitCode ?? 'null'}` } })
    }
  }

  if (text.includes('slow')) {
    await new Promise((resolve) => setTimeout(resolve, 180))
    if (pending.cancelled) return
  }
  if (text.includes('secret')) {
    update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `secret=${process.env.ACP_TEST_SECRET ?? 'missing'}` } })
  }
  if (text.includes('modelinfo')) {
    update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `model=${sessionModels.get(sessionId) ?? 'unset'}` } })
  }
  if (text.includes('configinfo')) {
    update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `config=${sessionConfigs.get(sessionId)?.flavor ?? 'unset'}` } })
  }
  if (text.includes('effortinfo')) {
    update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `effort=${sessionConfigs.get(sessionId)?.reasoning_effort ?? 'unset'}` } })
  }

  if (text.includes('question')) {
    const response = await requestClient('elicitation/create', {
      mode: 'form',
      sessionId,
      message: 'Please provide the requested value.',
      requestedSchema: {
        type: 'object',
        properties: {
          answer: { type: 'string', title: 'Answer', description: 'The answer text.' },
          confirmed: { type: 'boolean', title: 'Confirmed' },
        },
        required: ['answer'],
      },
    })
    if (pending.cancelled) return
    update(sessionId, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: `question=${response?.action ?? 'none'}:${response?.content?.answer ?? ''}:${response?.content?.confirmed ?? ''}` },
    })
  }

  if (text.includes('hosttool')) {
    const servers = sessionMcpServers.get(sessionId) ?? []
    const server = servers.find((item) => item?.type === 'http')
    if (server === undefined) {
      update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hosttool=no-server' } })
    } else {
      const headers = { 'content-type': 'application/json' }
      for (const header of server.headers ?? []) if (header?.name) headers[header.name] = header.value
      const call = async (method, params, id, session) => {
        const h = { ...headers }
        if (session) h['mcp-session-id'] = session
        const res = await fetch(server.url, { method: 'POST', headers: h, body: JSON.stringify({ jsonrpc: '2.0', id, method, params }) })
        const body = await res.json()
        return { body, session: res.headers.get('mcp-session-id') }
      }
      const init = await call('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fake', version: '1' } }, 1)
      const mcpSession = init.session
      const listed = await call('tools/list', {}, 2, mcpSession)
      const tool = listed.body?.result?.tools?.find((item) => item.name === 'acp_echo') ?? listed.body?.result?.tools?.[0]
      let calledText = 'none'
      if (tool !== undefined) {
        const called = await call('tools/call', { name: tool.name, arguments: { text: 'HOST_TOOL' } }, 3, mcpSession)
        calledText = (called.body?.result?.content ?? []).map((item) => item.text ?? '').join('')
      }
      update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `hosttool=${calledText}` } })
    }
  }

  if (text.includes('permission')) {
    const response = await requestClient('session/request_permission', {
      sessionId,
      toolCall: {
        toolCallId: 'perm-tool-1',
        title: 'write_file',
        kind: 'edit',
        status: 'pending',
        rawInput: { path: 'example.txt' },
      },
      options: [
        { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
      ],
    })
    if (pending.cancelled) return
    update(sessionId, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: `permission=${response?.outcome?.outcome ?? 'none'}:${response?.outcome?.optionId ?? ''}` },
    })
  }

  update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hello ' } })
  if (text.includes('tool')) {
    update(sessionId, {
      sessionUpdate: 'tool_call',
      toolCallId: 'tool-1',
      title: 'read_file',
      kind: 'read',
      status: 'in_progress',
      rawInput: { path: 'README.md' },
    })
    update(sessionId, {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tool-1',
      status: 'completed',
      content: [{ type: 'content', content: { type: 'text', text: 'file body' } }],
    })
  }
  update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'world' } })
  pendingPrompts.delete(sessionId)
  respond(id, { stopReason: text.includes('max') ? 'max_tokens' : 'end_turn' })
}

function handleRequest(message) {
  const { id, method, params = {} } = message
  switch (method) {
    case 'initialize':
      respond(id, {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: false,
          sessionCapabilities: { resume: {}, close: {} },
          promptCapabilities: { image: true, embeddedContext: true },
          mcpCapabilities: { acp: false, http: true, sse: false },
        },
        agentInfo: { name: 'fake-acp', version: '1.0.0' },
        authMethods: [],
      })
      return
    case 'authenticate':
      respond(id, {})
      return
    case 'session/new': {
      const sessionId = `acp-session-${++sessionCounter}`
      sessionMcpServers.set(sessionId, Array.isArray(params.mcpServers) ? params.mcpServers : [])
      respond(id, { sessionId })
      return
    }
    case 'session/resume':
      respond(id, {})
      return
    case 'session/close':
      respond(id, {})
      return
    case 'session/set_model':
      sessionModels.set(params.sessionId, params.modelId)
      respond(id, {})
      return
    case 'session/set_config_option':
      sessionConfigs.set(params.sessionId, { ...(sessionConfigs.get(params.sessionId) ?? {}), [params.configId]: params.value })
      respond(id, {})
      return
    case 'session/prompt':
      void runPrompt(id, params)
      return
    default:
      respondError(id, -32601, `unknown method ${method}`)
  }
}

process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buffer += chunk
  const lines = buffer.split('\n')
  buffer = lines.pop() ?? ''
  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed) continue
    let message
    try { message = JSON.parse(trimmed) } catch { process.stderr.write('bad json\n'); continue }
    if (message.method === 'session/cancel') {
      const pending = pendingPrompts.get(message.params?.sessionId)
      if (pending !== undefined) {
        pending.cancelled = true
        pendingPrompts.delete(pending.sessionId)
        respond(pending.id, { stopReason: 'cancelled' })
      }
      continue
    }
    if (message.id !== undefined && message.method === undefined) {
      const resolve = pendingClientRequests.get(message.id)
      if (resolve !== undefined) {
        pendingClientRequests.delete(message.id)
        resolve(message.result)
      }
      continue
    }
    if (message.id !== undefined && message.method !== undefined) {
      handleRequest(message)
    }
  }
})
process.stdin.on('end', () => process.exit(0))
process.on('SIGTERM', () => process.exit(0))
void randomUUID
