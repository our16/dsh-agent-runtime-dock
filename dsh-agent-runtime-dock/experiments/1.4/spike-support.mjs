// Shared isolated spike helpers for Phase 0 (O5/O9). Local mock LLM only.
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { OpenCode } from '@opencode/sdk'

export const FAKE_SECRET = 'sk-p0-local-mock-secret-1234567890'

export function makeConfig({ providerId, models, baseURL, packageName = '@opencode/ai/providers/openai-compatible', variants }) {
  const entries = {}
  for (const [id, spec] of Object.entries(models)) {
    entries[id] = { name: spec.name ?? id, ...(spec.variants ?? variants ? { variants: spec.variants ?? variants } : {}) }
  }
  return {
    $schema: 'https://opencode.ai/config.json',
    model: providerId + '/' + Object.keys(models)[0],
    providers: {
      [providerId]: {
        name: 'DSH P0 spike',
        package: packageName,
        settings: { baseURL, apiKey: FAKE_SECRET },
        models: entries,
      },
    },
  }
}

export async function createOpenAiMock(options = {}) {
  const requests = []
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      let body = {}
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { body = {} }
      const entry = { method: req.method, url: req.url, model: body?.model, reasoning_effort: body?.reasoning_effort, body, at: Date.now() }
      requests.push(entry)
      if (!String(req.url).endsWith('/chat/completions')) { res.writeHead(404, { 'content-type': 'application/json' }); res.end('{}'); return }
      const script = typeof options.script === 'function' ? options.script(body, requests.length - 1) : {}
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      const chunk = (delta, finish = null) => 'data: ' + JSON.stringify({ id: 'chatcmpl-p0', object: 'chat.completion.chunk', created: 1, model: body?.model ?? 'model', choices: [{ index: 0, delta, finish_reason: finish, native_finish_reason: finish }] }) + '\n\n'
      res.write(chunk({ role: 'assistant', content: script.text ?? 'P0_OK' }))
      if (Array.isArray(script.toolCalls)) {
        for (const [index, call] of script.toolCalls.entries()) {
          res.write(chunk({ tool_calls: [{ index, id: call.id ?? ('call_p0_' + index), type: 'function', function: { name: call.name, arguments: JSON.stringify(call.arguments ?? {}) } }] }))
        }
        res.write(chunk({}, 'tool_calls'))
      } else {
        res.write(chunk({}, 'stop'))
      }
      res.write('data: [DONE]\n\n')
      res.end()
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { url: 'http://127.0.0.1:' + server.address().port + '/v1', requests, close: () => new Promise((done) => { server.close(() => done()); server.closeAllConnections?.() }) }
}

export async function createHost(root, label, config, databasePath) {
  const configDir = path.join(root, label + '-config')
  const dataDir = path.join(root, label + '-data')
  fs.mkdirSync(configDir, { recursive: true })
  fs.mkdirSync(dataDir, { recursive: true })
  const dbPath = databasePath ?? path.join(dataDir, 'opencode.db')
  const started = performance.now()
  const sdk = await OpenCode.create({
    config: { content: JSON.stringify(config), directory: configDir, project: false, claude: false },
    database: { path: dbPath },
    models: { fetch: false },
    fs: { filewatcher: false, fff: false },
    events: { persist: true },
    instructions: { claude: false },
    log: { level: 'none' },
  })
  const createMs = Math.round((performance.now() - started) * 100) / 100
  return { sdk, configDir, dataDir, dbPath, createMs }
}

export async function promptAndWait(sdk, sessionID, text, options = {}) {
  const timeoutMs = typeof options === 'number' ? options : (options?.timeoutMs ?? 20000)
  const onEvent = typeof options === 'object' ? options?.onEvent : undefined
  const events = []
  const controller = new AbortController()
  const iterator = sdk.events.subscribe({ signal: controller.signal })[Symbol.asyncIterator]()
  let resolveDone
  const done = new Promise((resolve) => { resolveDone = resolve })
  const pump = (async () => {
    try {
      while (true) {
        const next = await iterator.next()
        if (next.done) break
        const event = next.value
        events.push(event)
        if (onEvent !== undefined) { try { await onEvent(event) } catch { /* observer contained */ } }
        if (event?.data?.sessionID === sessionID && (event.type === 'session.execution.succeeded' || event.type === 'session.execution.failed' || event.type === 'session.execution.interrupted')) { resolveDone(event); break }
      }
    } catch { /* aborted after completion */ }
  })()
  const timer = setTimeout(() => resolveDone({ type: 'TIMEOUT' }), timeoutMs)
  await sdk.sessions.prompt({ sessionID, text })
  const terminalEvent = await done
  clearTimeout(timer)
  controller.abort()
  try { await iterator.return?.() } catch { /* ignore */ }
  await Promise.race([pump, new Promise((resolve) => setTimeout(resolve, 1000))])
  return { terminal: terminalEvent?.type, terminalEvent, events }
}

export function createRecorder() {
  const results = []
  return {
    results,
    record(name, ok, detail) {
      results.push({ name, ok: Boolean(ok), detail })
      process.stdout.write((ok ? 'PASS ' : 'FAIL ') + name + (detail === undefined ? '' : ' :: ' + JSON.stringify(detail)) + '\n')
    },
  }
}

export function tempRoot(prefix) { return fs.mkdtempSync(path.join(os.tmpdir(), prefix)) }
export function removeTemp(root) { try { fs.rmSync(root, { recursive: true, force: true }) } catch { /* best-effort */ } }