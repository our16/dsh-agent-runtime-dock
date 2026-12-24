import path from 'node:path'; import { fileURLToPath } from 'node:url'
import { createSpikeLlm, createSpikeHost, createSpikeSession, createSpikeMcpServer, registerMcpWithOpenCode, writeLog, sleep } from './spike-lib.mjs'
const HERE = path.dirname(fileURLToPath(import.meta.url)); const LOGS = path.join(HERE, 'logs')
const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/lQn4WQAAAABJRU5ErkJggg=='
const llm = await createSpikeLlm(({ prompt }) => {
  if (prompt.includes('SPIKE_Q8_IMG')) return { deltas: [], tools: [{ id: 'toolu_q8_img', name: 'dsh_spike_img', input: {} }] }
  if (prompt.includes('SPIKE_Q8_TEXT')) return { deltas: [], tools: [{ id: 'toolu_q8_text', name: 'dsh_spike_text', input: {} }] }
  return { deltas: ['Q8_DONE'], tools: [] }
})
const { host, dock } = await createSpikeHost(llm.url)
let handle; let mcp
try {
  mcp = await createSpikeMcpServer({ enableGetSse: false, tools: [{ name: 'spike_img', description: 'image-result tool', inputSchema: { type: 'object', properties: {}, additionalProperties: false } }, { name: 'spike_text', description: 'text tool', inputSchema: { type: 'object', properties: {}, additionalProperties: false } }], onCall: async (msg) => {
    if (msg.params?.name === 'spike_img') return { content: [{ type: 'text', text: 'IMG_BEFORE' }, { type: 'image', data: PNG_B64, mimeType: 'image/png' }], isError: false }
    return { content: [{ type: 'text', text: 'TEXT_OK' }], isError: false }
  } })
  handle = await createSpikeSession(host, dock, 'spike-q8')
  const ctx = handle.runtime.ctx
  console.log('REG', JSON.stringify(await registerMcpWithOpenCode(handle, mcp.url)))
  await sleep(500)
  const perTurn = async (prompt) => { const s = ctx.stream.events.length; const e0 = handle.agent.session.snapshotEvents().length; handle.agent.followup(host.userMessage(prompt)); await handle.agent.whenIdle(); return { stream: ctx.stream.events.slice(s).filter(e => e.type.startsWith('session.tool') || e.type.startsWith('session.execution') || e.type.startsWith('permission')).map(e => ({ type: e.type, data: e.data })), session: handle.agent.session.snapshotEvents().slice(e0).filter(e => e.type === 'plugin:agent-driver/opencode-tool' || e.type.startsWith('approval/') || e.type === 'assistant/message').map(e => ({ type: e.type, data: e.data })) } }
  const img = await perTurn('SPIKE_Q8_IMG call dsh_spike_img')
  const text = await perTurn('SPIKE_Q8_TEXT call dsh_spike_text')
  const ev = { llmRequests: llm.requests, imageTurn: img, textTurn: text, mcpLogs: mcp.logs.filter(x => x.kind === 'tools-call' || x.kind === 'tools-list').map(x => x.kind === 'tools-call' ? { kind: x.kind, name: x.params?.name } : x) }
  writeLog(LOGS, 'q8-image.json', ev)
  console.log('Q8 image turn tool events:', JSON.stringify(img.stream.map(e => ({ type: e.type, data: e.data })).slice(-6)))
  console.log('Q8 text turn types:', JSON.stringify(text.stream.map(e => e.type)))
} finally { await handle?.dispose?.().catch(()=>{}); await mcp?.close?.().catch(()=>{}); await llm.close(); await host.dispose() }