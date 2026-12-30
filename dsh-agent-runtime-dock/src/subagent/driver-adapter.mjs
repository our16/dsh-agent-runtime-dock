/**
 * Driver-backed one-shot adapter for the generic CoreSubagentProvider.
 *
 * Claude Code and OpenCode are DSH Standard Drivers: their execution features
 * (model binding, tools, approvals, questions, transcript) live in a DSH
 * Session. A subagent run therefore creates a short-lived child DSH Session
 * through the existing Driver, sends one prompt, collects the final assistant
 * result, and disposes the child Session. The official ctx.subagents activation
 * still owns completion notification and result delivery.
 */

import { randomUUID } from 'node:crypto'

function assistantText(events) {
  let text = ''
  for (const event of events) {
    if (event?.type !== 'assistant/message') continue
    const content = event.data?.message?.content
    if (typeof content === 'string' && content.length > 0) {
      text = content
      continue
    }
    if (!Array.isArray(content)) continue
    const joined = content
      .filter((block) => block?.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text)
      .join('')
    if (joined.length > 0) text = joined
  }
  return text
}

function finalStopReason(events, signal) {
  let raw
  for (const event of events) {
    if (event?.type !== 'turn/end') continue
    const kind = event.data?.reason?.kind
    if (typeof kind === 'string' && kind.length > 0) raw = kind
  }
  if (raw === 'completed' || raw === 'max-tokens' || raw === 'max_tokens') {
    return raw === 'max_tokens' ? 'max-tokens' : raw
  }
  if (raw === 'aborted' || raw === 'cancelled' || raw === 'interrupted') return 'aborted'
  if (raw === 'refusal') return 'refusal'
  if (signal?.aborted === true) return 'aborted'
  return 'error'
}

function parseModelSelection(model) {
  if (typeof model !== 'string' || model.length === 0) return undefined
  const slash = model.indexOf('/')
  if (slash <= 0 || slash === model.length - 1) return undefined
  return { provider: model.slice(0, slash), model: model.slice(slash + 1) }
}

function parentModelSelection(parent) {
  const options = parent?.options
  if (options === null || typeof options !== 'object') return undefined
  if (typeof options.provider !== 'string' || typeof options.model !== 'string') return undefined
  if (options.provider.length === 0 || options.model.length === 0) return undefined
  return {
    provider: options.provider,
    model: options.model,
    ...(typeof options.reasoningEffort === 'string' && options.reasoningEffort.length > 0
      ? { reasoningEffort: options.reasoningEffort }
      : {}),
  }
}

/**
 * @param {{
 *   driver: object,
 *   ctx: object,
 *   manager?: object,
 *   createUserMessage: (input: object) => object,
 *   driverId?: string,
 * }} options
 */
export function createDriverSubagentAdapter(options) {
  const { driver, ctx, manager, createUserMessage } = options ?? {}
  if (driver === undefined || typeof driver.createAgent !== 'function') {
    throw new TypeError('createDriverSubagentAdapter requires a Standard Driver')
  }
  if (typeof createUserMessage !== 'function') {
    throw new TypeError('createDriverSubagentAdapter requires createUserMessage')
  }
  const driverId = options.driverId ?? driver.driverId ?? driver.manifest?.id ?? 'core'

  return {
    async run({ request, profile }) {
      const sessionId = `${driverId}-subagent-${randomUUID()}`
      const selection = parseModelSelection(profile?.model) ?? parentModelSelection(request.parent)
      const handle = await driver.createAgent(ctx, {
        sessionId,
        meta: {
          cwd: request.cwd,
          origin: 'subagent',
          ...(typeof request.parent?.id === 'string' && request.parent.id.length > 0
            ? { parentSession: request.parent.id }
            : {}),
        },
        ...(selection === undefined ? {} : { agentOptions: selection }),
        ...(request.signal === undefined ? {} : { signal: request.signal }),
      })

      const onAbort = () => {
        try { handle.agent?.cancel?.({ kind: 'parent' }) } catch { /* best effort */ }
        try { void handle.runtime?.cancel?.({ kind: 'parent' }, {}) } catch { /* best effort */ }
      }
      if (request.signal !== undefined) {
        if (request.signal.aborted) onAbort()
        else request.signal.addEventListener('abort', onAbort, { once: true })
      }

      const content = Array.isArray(request.prompt) ? request.prompt : [{ type: 'text', text: String(request.prompt ?? '') }]
      const message = createUserMessage({ content, source: { kind: 'user' } })
      try {
        handle.agent.followup(message)
      } catch (error) {
        request.signal?.removeEventListener?.('abort', onAbort)
        await Promise.resolve(handle.dispose?.()).catch(() => {})
        throw error
      }

      const result = Promise.resolve(handle.agent.whenIdle()).then(
        () => {
          const events = handle.agent.session.snapshotEvents()
          const text = assistantText(events)
          return {
            output: text.length > 0 ? [{ type: 'text', text }] : [],
            stopReason: finalStopReason(events, request.signal),
          }
        },
        (error) => ({
          output: [],
          stopReason: request.signal?.aborted === true ? 'aborted' : 'error',
          diagnostic: String(error?.message ?? error).slice(0, 4096),
        }),
      ).finally(() => {
        request.signal?.removeEventListener?.('abort', onAbort)
      })

      let disposePromise
      const dispose = () => (disposePromise ??= (async () => {
        request.signal?.removeEventListener?.('abort', onAbort)
        try { await handle.dispose?.() } catch { /* cleanup is best effort */ }
        try { manager?.discardModelBinding?.(sessionId) } catch { /* best effort */ }
      })())
      return { id: `driver-subagent-${driverId}-${randomUUID()}`, result, dispose }
    },
  }
}
