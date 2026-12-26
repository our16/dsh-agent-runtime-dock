/**
 * S3 experiment: append-only Binding log store + explicit commit path.
 *
 * The store keeps every earlier Binding record readable in an append-only log
 * and counts attempted/successful/failed writes. `commitBinding` only writes
 * when explicitly called, validates the planned draft first, and never mutates
 * earlier records or session events.
 */

import { assertModelBindingV1 } from '../shared/contracts/model-binding.mjs'

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value))
}

/**
 * @param {{ initialRecords?: Record<string, object> | object[] | Map<string, object>, failNextWrite?: boolean }} options
 */
export function createBindingLogStore(options = {}) {
  /** @type {Map<string, object[]>} */
  const log = new Map()
  let writeCalls = 0
  let successfulWrites = 0
  let failedWriteCalls = 0
  let readCalls = 0
  let failNext = options.failNextWrite === true

  const appendInitial = (record) => {
    if (record === null || typeof record !== 'object' || typeof record.sessionId !== 'string') return
    const entries = log.get(record.sessionId) ?? []
    entries.push(clone(record))
    log.set(record.sessionId, entries)
  }
  const initial = options.initialRecords
  if (initial instanceof Map) {
    for (const record of initial.values()) {
      if (Array.isArray(record)) record.forEach(appendInitial)
      else appendInitial(record)
    }
  } else if (Array.isArray(initial)) {
    initial.forEach(appendInitial)
  } else if (initial !== null && typeof initial === 'object') {
    for (const value of Object.values(initial)) {
      if (Array.isArray(value)) value.forEach(appendInitial)
      else appendInitial(value)
    }
  }

  const store = {
    async read(sessionId) {
      readCalls += 1
      const entries = log.get(sessionId)
      return entries === undefined || entries.length === 0 ? undefined : clone(entries[entries.length - 1])
    },
    async write(binding) {
      writeCalls += 1
      if (failNext) {
        failNext = false
        failedWriteCalls += 1
        const error = new Error('simulated binding store write failure before durable append')
        error.code = 'SIMULATED_BINDING_WRITE_FAILURE'
        throw error
      }
      assertModelBindingV1(binding)
      const copy = clone(binding)
      const entries = log.get(copy.sessionId) ?? []
      entries.push(copy)
      log.set(copy.sessionId, entries)
      successfulWrites += 1
      return clone(copy)
    },
    async history(sessionId) {
      return clone(log.get(sessionId) ?? [])
    },
    failNextWrite() {
      failNext = true
      return store
    },
    counters() {
      return {
        writeCalls,
        successfulWrites,
        failedWriteCalls,
        readCalls,
      }
    },
    snapshot(sessionId) {
      return {
        latest: log.get(sessionId)?.at(-1) === undefined ? undefined : clone(log.get(sessionId).at(-1)),
        history: clone(log.get(sessionId) ?? []),
        counters: store.counters(),
      }
    },
    historySnapshot(sessionId) {
      return clone(log.get(sessionId) ?? [])
    },
  }
  return store
}

/**
 * Explicit commit: persist a validated planned draft only when this function is
 * called. `beforeWrite` is an experiment fault-injection hook; if it throws,
 * nothing is written and the source Binding remains effective.
 */
export async function commitBinding({ draftBinding, store, beforeWrite } = {}) {
  if (store === undefined || typeof store.write !== 'function') {
    throw new TypeError('commitBinding requires a binding store')
  }
  const validated = assertModelBindingV1(clone(draftBinding))
  if (validated.bindingMode !== 'switched') {
    throw new TypeError('commitBinding only accepts a migration draft with bindingMode:"switched"')
  }
  if (typeof beforeWrite === 'function') await beforeWrite(validated)
  const written = await store.write(validated)
  return assertModelBindingV1(written, { sessionId: validated.sessionId })
}
