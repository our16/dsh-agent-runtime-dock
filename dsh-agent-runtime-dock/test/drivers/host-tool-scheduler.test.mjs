import test from 'node:test'
import assert from 'node:assert/strict'
import { HostToolScheduler } from '../../src/drivers/opencode/host-tool-scheduler.mjs'

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

test('B2.3.3 scheduler: concurrency-safe calls run in parallel up to maxParallel', async () => {
  const scheduler = new HostToolScheduler({ maxParallel: 2 })
  const gates = new Map()
  const started = []
  const enqueue = (id) => {
    const gate = Promise.withResolvers(); gates.set(id, gate)
    return scheduler.enqueue({ concurrencySafe: true, run: async () => { started.push(id); await gate.promise; return 'result-' + id } })
  }
  const p1 = enqueue('a'); const p2 = enqueue('b'); const p3 = enqueue('c')
  await tick()
  assert.deepEqual(started, ['a', 'b'])
  assert.equal(scheduler.snapshot().running, 2)
  assert.equal(scheduler.snapshot().queued, 1)
  gates.get('b').resolve(); assert.equal(await p2, 'result-b')
  await tick(); assert.deepEqual(started, ['a', 'b', 'c'])
  gates.get('a').resolve(); gates.get('c').resolve()
  assert.deepEqual(await Promise.all([p1, p3]), ['result-a', 'result-c'])
  assert.equal(scheduler.snapshot().completed, 3)
  await scheduler.whenIdle()
})

test('B2.3.3 scheduler: unsafe call is an exclusive barrier and FIFO blocks later safe calls', async () => {
  const scheduler = new HostToolScheduler({ maxParallel: 2 })
  const gates = new Map()
  const started = []
  const enqueue = (id, safe) => {
    const gate = Promise.withResolvers(); gates.set(id, gate)
    return scheduler.enqueue({ concurrencySafe: safe, run: async () => { started.push(id); await gate.promise; return id } })
  }
  const safe1 = enqueue('safe1', true)
  await tick()
  const unsafe = enqueue('unsafe', false)
  const safe2 = enqueue('safe2', true)
  await tick()
  assert.deepEqual(started, ['safe1'], 'unsafe must wait for running safe call; later safe must not pass the barrier')
  gates.get('safe1').resolve(); await safe1; await tick()
  assert.deepEqual(started, ['safe1', 'unsafe'])
  assert.equal(scheduler.snapshot().exclusiveActive, true)
  gates.get('unsafe').resolve(); await unsafe; await tick()
  assert.deepEqual(started, ['safe1', 'unsafe', 'safe2'])
  gates.get('safe2').resolve(); await safe2
  await scheduler.whenIdle()
})

test('B2.3.3 scheduler: maxParallel=1 serializes all calls; invalid limits rejected', async () => {
  assert.throws(() => new HostToolScheduler({ maxParallel: 0 }), RangeError)
  assert.throws(() => new HostToolScheduler({ maxParallel: 1.5 }), RangeError)
  const scheduler = new HostToolScheduler({ maxParallel: 1 })
  const order = []
  const gates = []
  const tasks = ['a', 'b'].map((id) => scheduler.enqueue({ concurrencySafe: true, run: async () => { order.push('start-' + id); await new Promise((resolve) => gates.push(resolve)); order.push('end-' + id); return id } }))
  await tick(); assert.deepEqual(order, ['start-a'])
  gates.shift()(); await tasks[0]; await tick(); assert.deepEqual(order, ['start-a', 'end-a', 'start-b'])
  gates.shift()(); assert.equal(await tasks[1], 'b')
})

test('B2.3.3 scheduler: rejection settles only its own task and does not break later tasks', async () => {
  const scheduler = new HostToolScheduler({ maxParallel: 1 })
  const bad = scheduler.enqueue({ concurrencySafe: true, run: async () => { throw new Error('boom') } })
  const good = scheduler.enqueue({ concurrencySafe: true, run: async () => 'ok' })
  await assert.rejects(() => bad, /boom/)
  assert.equal(await good, 'ok')
  assert.equal(scheduler.snapshot().rejected, 1)
  assert.equal(scheduler.snapshot().completed, 1)
  await scheduler.whenIdle()
})

test('B2.3.3 scheduler: non-boolean concurrencySafe is treated as unsafe; whenIdle waits for queued work', async () => {
  const scheduler = new HostToolScheduler({ maxParallel: 3 })
  const gate = Promise.withResolvers()
  const p1 = scheduler.enqueue({ concurrencySafe: true, run: () => gate.promise })
  const p2 = scheduler.enqueue({ concurrencySafe: 'yes', run: async () => 'not-parallel' })
  let idle = false
  scheduler.whenIdle().then(() => { idle = true })
  await tick()
  assert.equal(idle, false)
  assert.equal(scheduler.snapshot().running, 1)
  gate.resolve('first'); await Promise.all([p1, p2])
  await tick(); assert.equal(idle, true)
})
