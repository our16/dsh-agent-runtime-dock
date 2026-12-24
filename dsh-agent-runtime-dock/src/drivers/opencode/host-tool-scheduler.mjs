/**
 * Per-Runtime Host Tool scheduler (M3-B2.3.3).
 *
 * Each MCP tools/call is one DSH execute() call. DSH's own scheduler only
 * coordinates calls sharing one ToolBatchInput, so the Bridge queues calls
 * from independent MCP requests here: concurrency-safe calls may run in
 * parallel up to maxParallelToolCalls; an unsafe call is an exclusive barrier
 * that waits for running calls and prevents new starts until it settles.
 * FIFO admission order is preserved; no result is paired by name or ocCallId.
 */

export class HostToolScheduler {
  constructor(options = {}) {
    const maxParallel = options.maxParallel ?? 1
    if (!Number.isInteger(maxParallel) || maxParallel < 1) throw new RangeError('maxParallel must be a positive integer')
    this.maxParallel = maxParallel
    this.queue = []
    this.running = 0
    this.exclusiveActive = false
    this.completed = 0
    this.rejected = 0
    this._idleWaiters = []
  }

  /**
   * @param {{ run: () => Promise<any>, concurrencySafe?: boolean }} task
   * @returns {Promise<any>} run()'s result/rejection, without cross-call pairing
   */
  enqueue(task) {
    if (typeof task?.run !== 'function') throw new TypeError('scheduler task requires run()')
    const deferred = Promise.withResolvers()
    this.queue.push({ run: task.run, safe: task.concurrencySafe === true, deferred })
    this._drain()
    return deferred.promise
  }

  _drain() {
    if (this.exclusiveActive) return
    while (this.running < this.maxParallel) {
      const next = this.queue[0]
      if (next === undefined) break
      if (this.running > 0 && next.safe === false) break
      this.queue.shift()
      this._start(next)
      if (next.safe === false) break
    }
    this._notifyIfIdle()
  }

  _start(item) {
    this.running += 1
    if (item.safe === false) this.exclusiveActive = true
    Promise.resolve().then(() => item.run()).then(
      (value) => this._settle(item, false, value),
      (error) => this._settle(item, true, error),
    )
  }

  _settle(item, rejected, value) {
    this.running -= 1
    if (item.safe === false) this.exclusiveActive = false
    if (rejected) { this.rejected += 1; item.deferred.reject(value) } else { this.completed += 1; item.deferred.resolve(value) }
    this._drain()
  }

  _notifyIfIdle() {
    if (this.running !== 0 || this.queue.length !== 0) return
    const waiters = this._idleWaiters
    this._idleWaiters = []
    for (const resolve of waiters) resolve()
  }

  /** Resolves when no call is running or queued. */
  whenIdle() {
    if (this.running === 0 && this.queue.length === 0) return Promise.resolve()
    return new Promise((resolve) => { this._idleWaiters.push(resolve) })
  }

  snapshot() {
    return { maxParallel: this.maxParallel, running: this.running, queued: this.queue.length, exclusiveActive: this.exclusiveActive, completed: this.completed, rejected: this.rejected }
  }
}
