/**
 * OpenCode v2 SSE event stream with an explicit lifecycle.
 *
 * Wire format (v2.6.7): `data: {"id","type","data","location?"}\n\n`
 * plus `: heartbeat` comments. Subscription is single-shot per stream;
 * disconnect is observable and distinguished from normal close.
 */

import { openCodeError } from './errors.mjs'

const MAX_BUFFERED_EVENTS = 4096
const MAX_SEEN_IDS = 8192

export class OpenCodeEventStream {
  /**
   * @param {{ client: import('./api-client.mjs').OpenCodeApiClient, onEvent?: Function, onStatus?: Function, types?: string[] }} options
   */
  constructor(options) {
    this.client = options.client
    this.onEvent = options.onEvent
    this.onStatus = options.onStatus
    this.types = options.types
    this.status = 'idle'
    this.events = []
    this.seenIds = new Set()
    this.controller = new AbortController()
    this.response = undefined
    this.pump = undefined
    this.disconnectReason = undefined
  }

  _setStatus(status, reason) {
    if (this.status === status) return
    this.status = status
    try { this.onStatus?.(status, reason) } catch { /* contained */ }
  }

  async start() {
    if (this.status === 'connected' || this.status === 'closing') return
    if (this.status === 'closed') throw openCodeError('OPENCODE_DISPOSED', 'event stream is closed')
    const response = await this.client.openEventStream({ types: this.types, signal: this.controller.signal })
    this.response = response
    this._setStatus('connected')
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    this.pump = (async () => {
      try {
        while (true) {
          const { value, done } = await reader.read()
          if (done) break
          buffer += decoder.decode(value, { stream: true })
          const frames = buffer.split('\n\n')
          buffer = frames.pop() ?? ''
          for (const frame of frames) {
            const line = frame.split(/\r?\n/).find((item) => item.startsWith('data:'))
            if (line === undefined) continue
            let parsed
            try { parsed = JSON.parse(line.slice(5).trim()) } catch { continue }
            if (typeof parsed?.type !== 'string') continue
            if (typeof parsed.id === 'string') {
              if (this.seenIds.has(parsed.id)) continue
              this.seenIds.add(parsed.id)
              if (this.seenIds.size > MAX_SEEN_IDS) this.seenIds.delete(this.seenIds.values().next().value)
            }
            const record = { type: parsed.type, data: parsed.data, id: parsed.id, created: parsed.created, location: parsed.location }
            this.events.push(record)
            if (this.events.length > MAX_BUFFERED_EVENTS) this.events.shift()
            try { await this.onEvent?.(record) } catch { /* observer containment */ }
          }
        }
        if (this.status !== 'closing' && this.status !== 'closed') {
          this.disconnectReason = 'eof'
          this._setStatus('disconnected', 'eof')
        }
      } catch (error) {
        if (this.status !== 'closing' && this.status !== 'closed') {
          this.disconnectReason = error?.message ?? String(error)
          this._setStatus('disconnected', this.disconnectReason)
        }
      }
    })()
    return this
  }

  waitFor(predicate, timeoutMs = 15000, since = 0) {
    const start = Date.now()
    return new Promise((resolve) => {
      const poll = () => {
        const found = this.events.slice(since).find(predicate)
        if (found !== undefined) return resolve(found)
        if (this.status === 'disconnected' || this.status === 'closed' || Date.now() - start >= timeoutMs) return resolve(null)
        setTimeout(poll, 40)
      }
      poll()
    })
  }

  async stop() {
    if (this.status === 'closed') return
    this._setStatus('closing')
    try { this.controller.abort() } catch { /* ignore */ }
    try { await this.response?.body?.cancel() } catch { /* ignore */ }
    await this.pump?.catch(() => {})
    this._setStatus('closed')
  }
}