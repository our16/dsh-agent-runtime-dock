/**
 * S2 isolated local Messages endpoint for the official DeepSeek adapter.
 *
 * Loopback only, ephemeral port, per-case lifecycle. It emulates
 * `POST /v1/messages` just enough for the real official
 * `@deepseek-ai/dsh-llm-deepseek` adapter to serialize, POST, parse SSE and
 * translate the response. It independently validates the received wire body
 * against provider legality rules (roles, block types, reasoning exclusion,
 * tool_use/tool_result pairing, argument shapes) and records only safe
 * metadata/digests for evidence. No real credentials or network are used.
 */

import { createHash } from 'node:crypto'
import http from 'node:http'

function sha256Text(text) {
  return `sha256:${createHash('sha256').update(text).digest('hex')}`
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function failure(errors, message) {
  errors.push(message)
}

/**
 * Validate one Messages wire request independently of the official serializer.
 * Returns { ok, errors, summary }.
 */
export function validateMessagesWireRequest(body, { expectedModel } = {}) {
  const errors = []
  const summary = {
    model: null,
    stream: null,
    messageCount: 0,
    roleCounts: {},
    blockTypeCounts: {},
    toolUseCount: 0,
    toolResultCount: 0,
    toolNames: [],
    hasThinkingBlocks: false,
    hasUnknownBlocks: false,
    hasToolChangeBlocks: false,
    systemFieldPresent: false,
    toolsFieldPresent: false,
    toolDefinitionCount: 0,
    maxTokensPresent: false,
  }
  if (!isPlainObject(body)) {
    failure(errors, 'wire body is not a JSON object')
    return { ok: false, errors, summary }
  }
  summary.model = typeof body.model === 'string' ? body.model : null
  summary.stream = body.stream === true
  if (typeof body.model !== 'string' || body.model.length === 0) failure(errors, 'model must be a non-empty string')
  if (expectedModel !== undefined && body.model !== expectedModel) {
    failure(errors, `model mismatch: expected ${expectedModel}, got ${String(body.model)}`)
  }
  if (body.stream !== true) failure(errors, 'stream must be true')
  if (typeof body.system === 'string' && body.system.length > 0) summary.systemFieldPresent = true
  if (Array.isArray(body.tools)) {
    summary.toolsFieldPresent = true
    summary.toolDefinitionCount = body.tools.length
  }
  if (body.max_tokens !== undefined) summary.maxTokensPresent = true
  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    failure(errors, 'messages must be a non-empty array')
    return { ok: false, errors, summary }
  }
  summary.messageCount = body.messages.length

  const allowedByRole = {
    assistant: new Set(['text', 'tool_use']),
    user: new Set(['text', 'tool_result']),
    system: new Set(['text', 'tool_addition', 'tool_removal']),
  }
  const pending = new Set()
  const knownWireTypes = new Set(['text', 'tool_use', 'tool_result', 'thinking', 'redacted_thinking', 'tool_addition', 'tool_removal'])

  for (let messageIndex = 0; messageIndex < body.messages.length; messageIndex += 1) {
    const message = body.messages[messageIndex]
    if (!isPlainObject(message)) {
      failure(errors, `messages[${messageIndex}] is not an object`)
      continue
    }
    const role = message.role
    summary.roleCounts[String(role)] = (summary.roleCounts[String(role)] ?? 0) + 1
    if (!Object.hasOwn(allowedByRole, role)) {
      failure(errors, `messages[${messageIndex}] has invalid role ${String(role)}`)
      continue
    }
    if (pending.size > 0 && role !== 'user') {
      failure(errors, `messages[${messageIndex}] (${role}) appears before pending tool calls were answered`)
    }
    if (!Array.isArray(message.content) || message.content.length === 0) {
      failure(errors, `messages[${messageIndex}] content must be a non-empty array`)
      continue
    }
    for (let blockIndex = 0; blockIndex < message.content.length; blockIndex += 1) {
      const block = message.content[blockIndex]
      const location = `messages[${messageIndex}].content[${blockIndex}]`
      if (!isPlainObject(block) || typeof block.type !== 'string') {
        failure(errors, `${location} is not a typed block`)
        continue
      }
      summary.blockTypeCounts[block.type] = (summary.blockTypeCounts[block.type] ?? 0) + 1
      if (!knownWireTypes.has(block.type)) {
        summary.hasUnknownBlocks = true
        failure(errors, `${location} has unknown wire block type ${block.type}`)
        continue
      }
      if (block.type === 'thinking' || block.type === 'redacted_thinking') {
        summary.hasThinkingBlocks = true
        failure(errors, `${location} leaks reasoning/thinking into the provider wire`)
        continue
      }
      if (!allowedByRole[role].has(block.type)) {
        failure(errors, `${location} block type ${block.type} is not allowed in role ${role}`)
        continue
      }
      if (block.type === 'text') {
        if (typeof block.text !== 'string' || block.text.length === 0) {
          failure(errors, `${location} text block must be a non-empty string`)
        }
        continue
      }
      if (block.type === 'tool_use') {
        summary.toolUseCount += 1
        if (typeof block.id !== 'string' || block.id.length === 0) failure(errors, `${location} tool_use.id must be a non-empty string`)
        if (typeof block.name !== 'string' || block.name.length === 0) failure(errors, `${location} tool_use.name must be a non-empty string`)
        if (!isPlainObject(block.input)) failure(errors, `${location} tool_use.input must be a JSON object`)
        if (typeof block.name === 'string') summary.toolNames.push(block.name)
        if (typeof block.id === 'string' && block.id.length > 0) {
          if (pending.has(block.id)) failure(errors, `${location} duplicates tool_use id ${block.id}`)
          pending.add(block.id)
        }
        continue
      }
      if (block.type === 'tool_result') {
        summary.toolResultCount += 1
        if (typeof block.tool_use_id !== 'string' || block.tool_use_id.length === 0) {
          failure(errors, `${location} tool_result.tool_use_id must be a non-empty string`)
        } else if (!pending.delete(block.tool_use_id)) {
          failure(errors, `${location} tool_result has no matching tool_use (${block.tool_use_id})`)
        }
        if (!Array.isArray(block.content) || block.content.length === 0) {
          failure(errors, `${location} tool_result.content must be a non-empty array`)
        } else {
          for (const part of block.content) {
            if (!isPlainObject(part) || part.type !== 'text' || typeof part.text !== 'string' || part.text.length === 0) {
              failure(errors, `${location} tool_result content must contain only non-empty text blocks`)
            }
          }
        }
        continue
      }
      if (block.type === 'tool_addition' || block.type === 'tool_removal') {
        summary.hasToolChangeBlocks = true
        if (!isPlainObject(block.tool) || typeof block.tool.name !== 'string' || block.tool.name.length === 0) {
          failure(errors, `${location} ${block.type} must reference a tool name`)
        }
      }
    }
    if (role === 'user' && pending.size > 0) {
      const messageResults = message.content.filter((block) => isPlainObject(block) && block.type === 'tool_result')
      if (messageResults.length === 0) {
        failure(errors, `messages[${messageIndex}] user turn does not answer pending tool calls`)
      } else {
        failure(errors, `messages[${messageIndex}] leaves pending tool calls without immediate results`)
      }
    }
  }
  if (pending.size > 0) {
    failure(errors, `wire history ends with ${pending.size} unresolved tool_use call(s)`)
  }
  summary.toolNames = [...new Set(summary.toolNames)]
  return { ok: errors.length === 0, errors, summary }
}

function sseFrame(type, data) {
  return `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`
}

function buildSseReply({ model, replyText }) {
  const inputTokens = 128
  const outputChars = String(replyText).length
  return [
    sseFrame('message_start', {
      message: {
        id: 'msg_s2_local_mock',
        type: 'message',
        role: 'assistant',
        model,
        usage: { input_tokens: inputTokens, output_tokens: 1 },
      },
    }),
    sseFrame('content_block_start', { index: 0, content_block: { type: 'text', text: '' } }),
    sseFrame('content_block_delta', { index: 0, delta: { type: 'text_delta', text: String(replyText) } }),
    sseFrame('content_block_stop', { index: 0 }),
    sseFrame('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: outputChars } }),
    sseFrame('message_stop', {}),
  ].join('')
}

/**
 * Start a loopback-only Messages endpoint on an ephemeral port.
 */
export async function startProviderMockEndpoint({
  replyText = 'S2_PROVIDER_MOCK_REPLY_OK',
  expectedModel,
} = {}) {
  const state = {
    requests: [],
    invalidRequests: 0,
    validRequests: 0,
    replyText: String(replyText),
    closed: false,
  }

  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8')
      const record = {
        index: state.requests.length,
        method: req.method,
        path: req.url,
        headers: {
          contentType: req.headers['content-type'] ?? null,
          accept: req.headers['accept'] ?? null,
          anthropicVersion: req.headers['anthropic-version'] ?? null,
          sessionId: req.headers['x-deepseek-harness-session-id'] ?? null,
          hasApiKeyHeader: typeof req.headers['x-api-key'] === 'string' && req.headers['x-api-key'].length > 0,
        },
        rawBody,
        body: null,
        bodyDigest: sha256Text(rawBody),
        valid: false,
        errors: [],
        summary: null,
      }
      state.requests.push(record)

      if (req.method !== 'POST' || req.url !== '/v1/messages') {
        record.errors = [`unexpected method/path ${req.method} ${req.url}`]
        state.invalidRequests += 1
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { type: 'not_found_error', message: 'S2 local endpoint only serves POST /v1/messages' } }))
        return
      }

      let parsed
      try {
        parsed = JSON.parse(rawBody)
      } catch {
        record.errors = ['request body is not valid JSON']
        state.invalidRequests += 1
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { type: 'invalid_request_error', code: 'invalid_request_error', message: 'invalid JSON body' } }))
        return
      }
      record.body = parsed
      const validation = validateMessagesWireRequest(parsed, { expectedModel })
      record.summary = validation.summary
      record.errors = validation.errors
      if (!validation.ok) {
        record.valid = false
        state.invalidRequests += 1
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          error: {
            type: 'invalid_request_error',
            code: 'invalid_request_error',
            message: `S2 provider wire validation rejected request: ${validation.errors.slice(0, 3).join('; ')}`,
          },
        }))
        return
      }

      record.valid = true
      state.validRequests += 1
      const reply = buildSseReply({ model: typeof parsed.model === 'string' ? parsed.model : 'unknown', replyText: state.replyText })
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      })
      res.end(reply)
    })
  })

  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
  const address = server.address()
  const port = typeof address === 'object' && address !== null ? address.port : null
  if (!Number.isInteger(port) || port <= 0) {
    server.close()
    throw new Error('S2 local provider endpoint failed to bind a loopback port')
  }

  const endpoint = {
    state,
    host: '127.0.0.1',
    port,
    baseURL: `http://127.0.0.1:${port}`,
    async close() {
      if (state.closed) return
      state.closed = true
      await new Promise((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections?.()
      })
    },
    summary() {
      return {
        baseURL: `http://127.0.0.1:${port}`,
        requestCount: state.requests.length,
        validRequests: state.validRequests,
        invalidRequests: state.invalidRequests,
        requests: state.requests.map((entry) => ({
          index: entry.index,
          method: entry.method,
          path: entry.path,
          bodyDigest: entry.bodyDigest,
          valid: entry.valid,
          errors: [...entry.errors],
          summary: entry.summary === null ? null : {
            ...entry.summary,
            toolNames: [...entry.summary.toolNames],
          },
          sessionHeaderPresent: entry.headers.sessionId !== null,
          hasApiKeyHeader: entry.headers.hasApiKeyHeader,
        })),
        closed: state.closed,
      }
    },
  }
  return endpoint
}
