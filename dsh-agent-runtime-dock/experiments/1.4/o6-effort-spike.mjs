// O6 spike: does OpenCode 2.6.7 honor model variants and map them to provider effort?
// Isolated local mock LLM only; no real provider or production DSH data is touched.
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { OpenCode } from '@opencode/sdk'

const FAKE_SECRET = 'sk-o6-local-mock-secret-1234567890'
const results = []

function record(name, ok, detail) {
  results.push({ name, ok: Boolean(ok), detail })
  process.stdout.write((ok ? 'PASS ' : 'FAIL ') + name + (detail === undefined ? '' : ' :: ' + JSON.stringify(detail)) + '\n')
}

async function createOpenAiMock() {
  const requests = []
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      let body = {}
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { body = {} }
      requests.push({ method: req.method, url: req.url, model: body?.model, reasoning_effort: body?.reasoning_effort, reasoning: body?.reasoning, body })
      if (!String(req.url).endsWith('/chat/completions')) { res.writeHead(404, { 'content-type': 'application/json' }); res.end('{}'); return }
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      const chunk = (delta, finish = null) => 'data: ' + JSON.stringify({ id: 'chatcmpl-o6', object: 'chat.completion.chunk', created: 1, model: body?.model ?? 'deepseek-v4.1-flash', choices: [{ index: 0, delta, finish_reason: finish, native_finish_reason: finish }] }) + '\n\n'
      res.write(chunk({ role: 'assistant', content: 'O6_' }))
      res.write(chunk({ content: 'OK' }))
      res.write(chunk({}, 'stop'))
      res.write('data: [DONE]\n\n')
      res.end()
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { url: 'http://127.0.0.1:' + server.address().port + '/v1', requests, close: () => new Promise((done) => { server.close(() => done()); server.closeAllConnections?.() }) }
}

async function createAnthropicMock() {
  const requests = []
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      let body = {}
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { body = {} }
      requests.push({ method: req.method, url: req.url, model: body?.model, effort: body?.output_config?.effort, output_config: body?.output_config, thinking: body?.thinking, body })
      if (!String(req.url).endsWith('/messages')) { res.writeHead(404, { 'content-type': 'application/json' }); res.end('{}'); return }
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      const ev = (event, data) => res.write('event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n')
      ev('message_start', { type: 'message_start', message: { id: 'msg_o6', type: 'message', role: 'assistant', model: body?.model ?? 'deepseek-v4.1-flash', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } })
      ev('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })
      ev('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'O6_OK' } })
      ev('content_block_stop', { type: 'content_block_stop', index: 0 })
      ev('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 2 } })
      ev('message_stop', { type: 'message_stop' })
      res.end()
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { url: 'http://127.0.0.1:' + server.address().port + '/anthropic', requests, close: () => new Promise((done) => { server.close(() => done()); server.closeAllConnections?.() }) }
}

function makeConfig({ providerId, modelId, baseURL, packageName, variants, modelSettings }) {
  return {
    $schema: 'https://opencode.ai/config.json',
    model: providerId + '/' + modelId,
    providers: {
      [providerId]: {
        name: 'DSH O6 spike',
        package: packageName,
        settings: { baseURL, apiKey: FAKE_SECRET },
        models: {
          [modelId]: {
            name: 'DeepSeek-V4.1-Flash',
            ...(variants === undefined ? {} : { variants }),
            ...(modelSettings === undefined ? {} : modelSettings),
          },
        },
      },
    },
  }
}

async function createHost(root, label, config, databasePath) {
  const configDir = path.join(root, label + '-config')
  const dataDir = path.join(root, label + '-data')
  fs.mkdirSync(configDir, { recursive: true })
  fs.mkdirSync(dataDir, { recursive: true })
  const dbPath = databasePath ?? path.join(dataDir, 'opencode.db')
  const sdk = await OpenCode.create({
    config: { content: JSON.stringify(config), directory: configDir, project: false, claude: false },
    database: { path: dbPath },
    models: { fetch: false },
    fs: { filewatcher: false, fff: false },
    events: { persist: true },
    instructions: { claude: false },
    log: { level: 'none' },
  })
  return { sdk, configDir, dataDir, dbPath }
}

async function promptAndWait(sdk, sessionID, text, timeoutMs = 15000) {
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
  return { terminal: terminalEvent?.type, terminalEvent, events: events.map((e) => e?.type) }
}

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-o6-spike-'))
  const openAi = await createOpenAiMock()
  const anthropic = await createAnthropicMock()
  const report = { generatedAt: new Date().toISOString(), sdkVersion: '2.6.7', checks: results, openAi: {}, anthropic: {}, autoVariants: {} }
  try {
    // Case A: explicit variants with typed `settings.reasoningEffort` on openai-compatible.
    const providerId = 'dsh-opencode-go'
    const modelId = 'deepseek-v4.1-flash'
    const variants = [
      { id: 'low', settings: { reasoningEffort: 'low' } },
      { id: 'high', settings: { reasoningEffort: 'high' } },
      { id: 'max', settings: { reasoningEffort: 'max' } },
    ]
    const configA = makeConfig({ providerId, modelId, baseURL: openAi.url, packageName: '@opencode/ai/providers/openai-compatible', variants })
    let hostA = await createHost(root, 'openai', configA)
    try {
      const created = await hostA.sdk.sessions.create({ location: { directory: hostA.configDir }, model: { providerID: providerId, id: modelId, variant: 'high' }, title: 'o6-high' })
      const sessionID = created.id
      report.openAi.sessionID = sessionID
      report.openAi.createdModel = created.model ?? null
      const turn1 = await promptAndWait(hostA.sdk, sessionID, 'O6_HELLO_HIGH')
      const r1 = openAi.requests[0]
      report.openAi.firstRequest = r1 === undefined ? null : { url: r1.url, model: r1.model, reasoning_effort: r1.reasoning_effort, bodyKeys: Object.keys(r1.body ?? {}) }
      record('openai.create.variant-high.request.reasoning_effort', r1?.reasoning_effort === 'high' && r1?.model === modelId, { reasoning_effort: r1?.reasoning_effort, model: r1?.model, turn: turn1.terminal, createdModel: created.model })

      // switchModel to max variant
      await hostA.sdk.sessions.switchModel({ sessionID, model: { providerID: providerId, id: modelId, variant: 'max' } })
      const afterSwitch = await hostA.sdk.sessions.get({ sessionID })
      report.openAi.afterSwitchModel = afterSwitch?.model ?? null
      const turn2 = await promptAndWait(hostA.sdk, sessionID, 'O6_HELLO_MAX')
      const r2 = openAi.requests[1]
      report.openAi.secondRequest = r2 === undefined ? null : { model: r2.model, reasoning_effort: r2.reasoning_effort }
      record('openai.switchModel.variant-max.request.reasoning_effort', r2?.reasoning_effort === 'max' && afterSwitch?.model?.variant === 'max', { reasoning_effort: r2?.reasoning_effort, sessionModel: afterSwitch?.model, turn: turn2.terminal })

      // switchModel to low variant
      await hostA.sdk.sessions.switchModel({ sessionID, model: { providerID: providerId, id: modelId, variant: 'low' } })
      const beforeLow = openAi.requests.length
      const turnLow = await promptAndWait(hostA.sdk, sessionID, 'O6_HELLO_LOW')
      const rLow = openAi.requests[beforeLow]
      report.openAi.lowRequest = rLow === undefined ? null : { model: rLow.model, reasoning_effort: rLow.reasoning_effort }
      record('openai.switchModel.variant-low.request.reasoning_effort', rLow?.reasoning_effort === 'low', { reasoning_effort: rLow?.reasoning_effort, turn: turnLow.terminal })
      await hostA.sdk.sessions.switchModel({ sessionID, model: { providerID: providerId, id: modelId, variant: 'max' } })

      // invalid variant: switchModel itself does not validate; prompt-time must fail closed.
      let invalidSwitchError = null
      try { await hostA.sdk.sessions.switchModel({ sessionID, model: { providerID: providerId, id: modelId, variant: 'ultra' } }) } catch (error) { invalidSwitchError = { name: error?.name, tag: error?._tag, message: String(error?.message ?? error).slice(0, 300) } }
      const afterInvalid = await hostA.sdk.sessions.get({ sessionID })
      const invalidTurn = await promptAndWait(hostA.sdk, sessionID, 'O6_INVALID_VARIANT')
      const invalidTerminal = invalidTurn.terminalEvent
      report.openAi.invalidVariant = { switchError: invalidSwitchError, sessionModel: afterInvalid?.model ?? null, terminal: invalidTurn.terminal, terminalData: invalidTerminal?.data ?? null }
      record('openai.switchModel.invalid-variant.does-not-validate-at-switch', invalidSwitchError === null && afterInvalid?.model?.variant === 'ultra', { switchError: invalidSwitchError, sessionModel: afterInvalid?.model ?? null })
      record('openai.prompt.invalid-variant.fails-closed', invalidTurn.terminal === 'session.execution.failed', { terminal: invalidTurn.terminal, error: JSON.stringify(invalidTerminal?.data ?? null).slice(0, 400) })
      const requestsAfterInvalid = openAi.requests.length
      record('openai.prompt.invalid-variant.no-provider-request', requestsAfterInvalid === 3, { requests: requestsAfterInvalid })
      // Restore a valid variant before closing; recovery must not rely on the invalid state.
      await hostA.sdk.sessions.switchModel({ sessionID, model: { providerID: providerId, id: modelId, variant: 'max' } })
      const afterRestore = await hostA.sdk.sessions.get({ sessionID })
      record('openai.switchModel.restore-valid-variant', afterRestore?.model?.variant === 'max', afterRestore?.model ?? null)
    } finally {
      await hostA.sdk.close().catch(() => {})
    }

    // Case B: restart/reopen same database; is variant persisted and used on next prompt?
    let hostB = await createHost(root, 'openai-reopen', configA, hostA.dbPath)
    try {
      const sessionID = report.openAi.sessionID
      const reopened = await hostB.sdk.sessions.get({ sessionID })
      report.openAi.reopenedModel = reopened?.model ?? null
      const before = openAi.requests.length
      const turn3 = await promptAndWait(hostB.sdk, sessionID, 'O6_REOPEN_PROMPT')
      const r3 = openAi.requests[before]
      report.openAi.reopenRequest = r3 === undefined ? null : { model: r3.model, reasoning_effort: r3.reasoning_effort }
      record('openai.reopen.variant-persisted-in-session', reopened?.model?.variant === 'max', reopened?.model ?? null)
      record('openai.reopen.prompt-uses-persisted-variant', r3?.reasoning_effort === 'max', { reasoning_effort: r3?.reasoning_effort, turn: turn3.terminal })
      // Simulate the legacy resume path which calls switchModel WITHOUT variant.
      await hostB.sdk.sessions.switchModel({ sessionID, model: { providerID: providerId, id: modelId } })
      const afterNoVariant = await hostB.sdk.sessions.get({ sessionID })
      report.openAi.afterSwitchWithoutVariant = afterNoVariant?.model ?? null
      const before4 = openAi.requests.length
      await promptAndWait(hostB.sdk, sessionID, 'O6_SWITCH_NO_VARIANT')
      const r4 = openAi.requests[before4]
      report.openAi.noVariantRequest = r4 === undefined ? null : { model: r4.model, reasoning_effort: r4.reasoning_effort }
      record('openai.resume.switchModel-without-variant.info', true, { sessionModel: afterNoVariant?.model ?? null, request: r4 === undefined ? null : { reasoning_effort: r4.reasoning_effort } })
    } finally {
      await hostB.sdk.close().catch(() => {})
    }

    // Case C: variant body overlay (raw wire field) on openai-compatible.
    const bodyVariants = [
      { id: 'high', body: { reasoning_effort: 'high' } },
      { id: 'max', body: { reasoning_effort: 'max' } },
    ]
    const configC = makeConfig({ providerId, modelId, baseURL: openAi.url, packageName: '@opencode/ai/providers/openai-compatible', variants: bodyVariants })
    const hostC = await createHost(root, 'openai-body', configC)
    try {
      const created = await hostC.sdk.sessions.create({ location: { directory: hostC.configDir }, model: { providerID: providerId, id: modelId, variant: 'high' } })
      const before = openAi.requests.length
      await promptAndWait(hostC.sdk, created.id, 'O6_BODY_VARIANT')
      const r = openAi.requests[before]
      report.openAi.bodyVariantRequest = r === undefined ? null : { model: r.model, reasoning_effort: r.reasoning_effort }
      record('openai.variant.body.reasoning_effort', r?.reasoning_effort === 'high', { reasoning_effort: r?.reasoning_effort })
    } finally { await hostC.sdk.close().catch(() => {}) }

    // Case D: no variant selected -> does server inject any effort?
    const hostD = await createHost(root, 'openai-novariant', configA)
    try {
      const created = await hostD.sdk.sessions.create({ location: { directory: hostD.configDir }, model: { providerID: providerId, id: modelId } })
      const before = openAi.requests.length
      await promptAndWait(hostD.sdk, created.id, 'O6_NO_VARIANT')
      const r = openAi.requests[before]
      report.openAi.noVariantSelectedRequest = r === undefined ? null : { model: r.model, reasoning_effort: r.reasoning_effort }
      record('openai.no-variant.request-has-no-effort', r !== undefined && r.reasoning_effort === undefined, { reasoning_effort: r?.reasoning_effort })
    } finally { await hostD.sdk.close().catch(() => {}) }

    // Case E: auto variants from capabilities.reasoning (typed settings generated by OpenCode).
    const autoConfig = makeConfig({
      providerId, modelId, baseURL: openAi.url, packageName: '@opencode/ai/providers/openai-compatible',
      modelSettings: { capabilities: { reasoning: { supported: true, effort: ['low', 'high', 'max'] } } },
    })
    const hostE = await createHost(root, 'openai-auto', autoConfig)
    try {
      const created = await hostE.sdk.sessions.create({ location: { directory: hostE.configDir }, model: { providerID: providerId, id: modelId, variant: 'high' } })
      const before = openAi.requests.length
      await promptAndWait(hostE.sdk, created.id, 'O6_AUTO_VARIANT')
      const r = openAi.requests[before]
      report.autoVariants.request = r === undefined ? null : { model: r.model, reasoning_effort: r.reasoning_effort }
      record('openai.capabilities.reasoning.auto-variant', r?.reasoning_effort === 'high', { reasoning_effort: r?.reasoning_effort, createdModel: created.model })
    } catch (error) {
      report.autoVariants.error = String(error?.message ?? error)
      record('openai.capabilities.reasoning.auto-variant', false, report.autoVariants.error)
    } finally { await hostE.sdk.close().catch(() => {}) }

    // Case F: anthropic-compatible with explicit variant settings { effort } only.
    const anthropicVariants = [
      { id: 'high', settings: { effort: 'high' } },
      { id: 'max', settings: { effort: 'max' } },
    ]
    const configF = makeConfig({ providerId, modelId, baseURL: anthropic.url, packageName: '@opencode/ai/providers/anthropic-compatible', variants: anthropicVariants })
    const hostF = await createHost(root, 'anthropic', configF)
    try {
      const created = await hostF.sdk.sessions.create({ location: { directory: hostF.configDir }, model: { providerID: providerId, id: modelId, variant: 'high' } })
      const turn = await promptAndWait(hostF.sdk, created.id, 'O6_ANTHROPIC_HIGH')
      const r = anthropic.requests[0]
      report.anthropic.firstRequest = r === undefined ? null : { url: r.url, model: r.model, effort: r.effort, output_config: r.output_config, thinking: r.thinking }
      record('anthropic.create.variant-high.request.effort', r?.effort === 'high' && r?.model === modelId, { effort: r?.effort, model: r?.model, thinking: r?.thinking, turn: turn.terminal })
      await hostF.sdk.sessions.switchModel({ sessionID: created.id, model: { providerID: providerId, id: modelId, variant: 'max' } })
      const before = anthropic.requests.length
      await promptAndWait(hostF.sdk, created.id, 'O6_ANTHROPIC_MAX')
      const r2 = anthropic.requests[before]
      report.anthropic.secondRequest = r2 === undefined ? null : { model: r2.model, effort: r2.effort, output_config: r2.output_config }
      record('anthropic.switchModel.variant-max.request.effort', r2?.effort === 'max', { effort: r2?.effort, output_config: r2?.output_config })
    } finally { await hostF.sdk.close().catch(() => {}) }
  } catch (error) {
    report.fatal = String(error?.stack ?? error)
  } finally {
    await Promise.all([openAi.close(), anthropic.close()])
    try { fs.rmSync(root, { recursive: true, force: true }) } catch { /* best-effort */ }
  }
  report.ok = results.length > 0 && results.every((item) => item.ok) && report.fatal === undefined
  const outDir = path.join(import.meta.dirname, 'results')
  fs.mkdirSync(outDir, { recursive: true })
  fs.writeFileSync(path.join(outDir, 'o6-effort-spike.json'), JSON.stringify(report, null, 2) + '\n')
  process.stdout.write('SUMMARY ' + JSON.stringify({ ok: report.ok, passed: results.filter((r) => r.ok).length, total: results.length, fatal: report.fatal }) + '\n')
  if (!report.ok) process.exitCode = 1
}

await main()