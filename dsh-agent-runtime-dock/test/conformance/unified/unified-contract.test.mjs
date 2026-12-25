/**
 * F4/F6 cross-driver canonical conformance suite.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { deriveCompatLevel, validateDriverManifest } from '../../../src/protocol.mjs'
import { buildCapabilityMatrix, summarizeCapabilityMatrix } from '../../../src/runtime/capability-matrix.mjs'
import { validateCanonicalInput } from '../../../src/runtime/input-adapter.mjs'
import { buildTranscriptView, buildActivityView } from '../../../src/runtime/transcript-projector.mjs'
import { DriverCapabilityUnsupportedError } from '../../../src/errors.mjs'

const manifests = [
  (await import('../../../src/drivers/opencode/capabilities.mjs')).openCodeManifest(),
  (await import('../../../src/drivers/claude/capabilities.mjs')).claudeManifest(),
]
const native = (await import('../../../src/native-driver.mjs')).createNativeDriver({
  factory: { createAgent: async () => ({}), resume: async () => ({}), createFromData: async () => ({}) },
})
manifests.push(native.manifest)
const drivers = manifests.map((manifest) => ({ manifest }))

test('F4: every driver manifest validates and does not over-claim compatLevel', () => {
  for (const manifest of manifests) {
    assert.deepEqual(validateDriverManifest(manifest), [], manifest.id)
    const derived = deriveCompatLevel(manifest.capabilities)
    const rank = { L0: 0, L1: 1, L2: 2, L3: 3 }
    assert.ok(rank[manifest.compatLevel] <= rank[derived],
      manifest.id + ' claims ' + manifest.compatLevel + ' above derived ' + derived)
  }
})

test('F6: tri-state capability matrix contains supported/partial/unsupported', () => {
  const matrix = buildCapabilityMatrix(drivers)
  const summary = summarizeCapabilityMatrix(matrix)
  assert.ok(summary.supported.length > 0)
  assert.ok(summary.unsupported.length > 0)
  for (const manifest of manifests) {
    const state = matrix[manifest.id]
    const flat = [...state.supported, ...state.partial, ...state.unsupported]
    assert.equal(new Set(flat).size, flat.length, 'no duplicate capability across states')
  }
})

test('C1/C4: canonical input and transcript rebuild invariants are driver-independent', () => {
  const textInput = { role: 'user', content: [{ type: 'text', text: 'hello' }] }
  for (const manifest of manifests) {
    assert.equal(validateCanonicalInput(textInput, { capabilities: manifest.capabilities }).text, 'hello')
    const imageInput = { role: 'user', content: [{ type: 'image', attachment: { attachmentId: 'a', mediaType: 'image/png' } }] }
    if (manifest.capabilities.input.images !== true) {
      assert.throws(() => validateCanonicalInput(imageInput, { capabilities: manifest.capabilities }), DriverCapabilityUnsupportedError)
    }
  }
  const events = [
    { seq: 1, type: 'turn/start', data: { turn: 1 } },
    { seq: 2, type: 'user/message', data: { message: textInput } },
    { seq: 3, type: 'plugin:agent-driver/claude-raw', data: { dshCallId: 'hostcall_x', status: 'completed' } },
    { seq: 4, type: 'turn/end', data: { turn: 1, reason: 'completed' } },
  ]
  assert.equal(buildTranscriptView(events).messages.length, 1)
  assert.equal(buildActivityView(events).activities.length, 3)
})
