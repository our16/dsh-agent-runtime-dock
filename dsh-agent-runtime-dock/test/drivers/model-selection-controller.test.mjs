import test from 'node:test'
import assert from 'node:assert/strict'
import { ClaudeModelSelectionController, initialClaudeModelSelection } from '../../src/drivers/claude/model-selection.mjs'
import { OpenCodeModelSelectionController, initialOpenCodeModelSelection } from '../../src/drivers/opencode/model-selection.mjs'

function makeBinding(modelId = 'm1', reasoningEffort = 'high') {
  return {
    model: {
      providerId: 'p',
      modelId,
      ...(reasoningEffort === undefined ? {} : { parameters: { reasoningEffort } }),
      credentials: { source: 'dsh', secretRef: 'P_KEY' },
    },
  }
}

function createFacade(events = [], { appendError } = {}) {
  const facade = {
    session: {
      snapshotEvents: () => events.slice(),
      append: (type, data) => {
        if (appendError !== undefined) throw appendError
        events.push({ type, data: JSON.parse(JSON.stringify(data)) })
      },
    },
  }
  return { facade, events }
}

const variants = [
  {
    name: 'Claude',
    create: (options) => new ClaudeModelSelectionController(options),
    initial: initialClaudeModelSelection,
    errorCode: 'CLAUDE_MODEL_BINDING_FAILED',
  },
  {
    name: 'OpenCode',
    create: (options) => new OpenCodeModelSelectionController(options),
    initial: initialOpenCodeModelSelection,
    errorCode: 'OPENCODE_MODEL_BINDING_FAILED',
  },
]

for (const variant of variants) {
  test(`${variant.name} O1 controller: restored current() only uses the latest committed binding`, () => {
    const events = [
      { type: 'model/selection', data: { provider: 'p', model: 'm2', reasoningEffort: 'high' } },
    ]
    const { facade } = createFacade(events)
    const controller = variant.create({ facade, initialSelection: variant.initial(makeBinding('m1', 'high')) })
    assert.deepEqual(controller.current(), { provider: 'p', model: 'm1', reasoningEffort: 'high' })
    assert.equal(controller.ignoredPendingSelection, true, 'uncommitted historical selection must be surfaced as ignored diagnostics')
    assert.equal(events.length, 1, 'restore must not rewrite or delete historical events')

    // Selecting the baseline value in a fresh process is a no-op even though history says m2.
    controller.select({ provider: 'p', model: 'm1', reasoningEffort: 'high' })
    assert.equal(events.length, 1)
    assert.deepEqual(controller.current(), { provider: 'p', model: 'm1', reasoningEffort: 'high' })

    // A new explicit selection is appended even when it equals the stale historical selection.
    controller.select({ provider: 'p', model: 'm2', reasoningEffort: 'high' })
    assert.equal(events.length, 2)
    assert.deepEqual(events.at(-1).data, { provider: 'p', model: 'm2', reasoningEffort: 'high' })
    assert.deepEqual(controller.current(), { provider: 'p', model: 'm2', reasoningEffort: 'high' })
    assert.equal(controller.ignoredPendingSelection, false)

    // Same live selection is a no-op; selecting back to the baseline appends a new intent.
    controller.select({ provider: 'p', model: 'm2', reasoningEffort: 'high' })
    assert.equal(events.length, 2)
    controller.select({ provider: 'p', model: 'm1', reasoningEffort: 'high' })
    assert.equal(events.length, 3)
    assert.deepEqual(controller.current(), { provider: 'p', model: 'm1', reasoningEffort: 'high' })
  })

  test(`${variant.name} O1 controller: append failure keeps live selection untouched and retryable`, () => {
    let failAppend = true
    const events = []
    const { facade } = createFacade(events)
    const originalAppend = facade.session.append
    facade.session.append = (type, data) => {
      if (failAppend) throw new Error('simulated session append failure')
      originalAppend(type, data)
    }
    const controller = variant.create({ facade, initialSelection: variant.initial(makeBinding('m1')) })
    assert.throws(
      () => controller.select({ provider: 'p', model: 'm2' }),
      (error) => error?.code === variant.errorCode && error?.details?.causeCode === 'MODEL_SELECTION_RECORD_FAILED',
    )
    assert.deepEqual(controller.current(), { provider: 'p', model: 'm1', reasoningEffort: 'high' })
    assert.equal(events.length, 0)
    failAppend = false
    controller.select({ provider: 'p', model: 'm2' })
    assert.deepEqual(controller.current(), { provider: 'p', model: 'm2' })
    assert.equal(events.length, 1)
  })

  test(`${variant.name} O1 controller: invalid selections fail closed without mutating state`, () => {
    const events = []
    const { facade } = createFacade(events)
    const controller = variant.create({ facade, initialSelection: variant.initial(makeBinding('m1')) })
    for (const invalid of [null, {}, { provider: 'p' }, { provider: 'p', model: 'm2', reasoningEffort: '' }]) {
      assert.throws(
        () => controller.select(invalid),
        (error) => error?.code === variant.errorCode && error?.details?.causeCode === 'MODEL_SELECTION_INVALID',
      )
    }
    assert.equal(events.length, 0)
    assert.deepEqual(controller.current(), { provider: 'p', model: 'm1', reasoningEffort: 'high' })
  })

  test(`${variant.name} O1 controller: adoptBindingSelection keeps a pending different live selection`, () => {
    const events = []
    const { facade } = createFacade(events)
    const controller = variant.create({ facade, initialSelection: variant.initial(makeBinding('m1', 'high')) })
    controller.select({ provider: 'p', model: 'm2', reasoningEffort: 'high' })
    // A refresh of the committed baseline must not drop an uncommitted user selection.
    controller.adoptBindingSelection({ provider: 'p', model: 'm3', reasoningEffort: 'high' })
    assert.deepEqual(controller.current(), { provider: 'p', model: 'm2', reasoningEffort: 'high' })
    // Once live equals the adopted baseline it is cleared, so a later refresh is adopted.
    controller.adoptBindingSelection({ provider: 'p', model: 'm2', reasoningEffort: 'high' })
    assert.deepEqual(controller.current(), { provider: 'p', model: 'm2', reasoningEffort: 'high' })
    controller.adoptBindingSelection({ provider: 'p', model: 'm4', reasoningEffort: 'high' })
    assert.deepEqual(controller.current(), { provider: 'p', model: 'm4', reasoningEffort: 'high' })
    // Same-selection no-op after adoption.
    controller.select({ provider: 'p', model: 'm4', reasoningEffort: 'high' })
    assert.equal(events.length, 1)
  })
}
