/**
 * M1-D test-only mock LLM provider (never shipped in the Dock package).
 * Registers provider `m1-ping` with a deterministic local reply so the real
 * DSH headless CLI can drive the Dock-owned Native Driver without API keys.
 */

import { LlmAdapter } from '@deepseek-ai/dsh-llm'

export const name = 'm1-mock-llm'
export const inject = ['llm']

function chunks(text) {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    ...Array.from(text, (c) => ({ type: 'text-delta', index: 0, text: c })),
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'usage', usage: { inputTokens: 0, outputTokens: text.length } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

class MockAdapter extends LlmAdapter {
  constructor(reply) {
    super()
    this.reply = reply
    this.calls = 0
  }

  async *stream(options) {
    this.calls += 1
    for (const chunk of chunks(this.reply)) {
      if (options.signal?.aborted) return
      yield chunk
    }
  }
}

export function apply(ctx, config = {}) {
  const reply = config.reply ?? 'pong from m1 mock'
  ctx.llm.registerAdapter(['m1-ping'], new MockAdapter(reply))
  if (typeof ctx.provide === 'function') {
    ctx.provide('m1MockLlm', { reply, adapter: true })
  }
  // Cordis treats a plugin apply() return value as an effect; return nothing.
}
