/**
 * S3 real-seam check: verify actual DSH 0.3.0-rc.5 model-selection event
 * projection/validation and the production 1.1.0 validators used by the spike.
 */

import fs from 'node:fs'
import path from 'node:path'
import assert from 'node:assert/strict'
import {
  dshPackagesDir,
  hasDshPackages,
  importDshModule,
  registerDshResolver,
} from '../../../../test-support/dsh.mjs'
import { executeCase } from './case-utils.mjs'

function blockedError(message) {
  const error = new Error(message)
  error.code = 'BLOCKED_ENV'
  return error
}

function selectionState(state) {
  return {
    lastUsed: state.lastUsed === null
      ? null
      : { provider: state.lastUsed.provider, model: state.lastUsed.model },
    pending: state.pending === null
      ? null
      : { provider: state.pending.provider, model: state.pending.model },
  }
}

export async function runSeamCases(context) {
  const caseEntry = await executeCase({
    id: 'S3-SEAM-DSH-MODEL-EVENTS',
    requirement: 'Real DSH seam verification + RFC §4.1 model-selection semantics',
    description: 'Real DSH package validates model/selection and request/header events and folds modelSelectionProjectionDefinition correctly',
    mode: 'real DSH 0.3.0-rc.5 package code (read-only import)',
  }, async () => {
    if (!hasDshPackages()) {
      throw blockedError('DSH 0.3.0-rc.5 packages are unavailable in the extracted test-support location')
    }
    registerDshResolver()
    const dshSession = await importDshModule('dsh-session')
    const dshAgent = await importDshModule('dsh-agent')
    const sessionPkg = JSON.parse(fs.readFileSync(path.join(dshPackagesDir(), 'dsh-session', 'package.json'), 'utf8'))

    assert.equal(typeof dshSession.validateSessionEventData, 'function')
    assert.equal(typeof dshAgent.modelSelectionProjectionDefinition?.apply, 'function')
    const knownEventTypes = [...(dshSession.KNOWN_SESSION_EVENT_TYPES ?? [])]
    assert.equal(knownEventTypes.includes('model/selection'), true, 'KNOWN_SESSION_EVENT_TYPES must include model/selection')
    assert.equal(knownEventTypes.includes('request/header'), true, 'KNOWN_SESSION_EVENT_TYPES must include request/header')

    const selectionEvent = {
      type: 'model/selection',
      data: { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'high' },
    }
    const headerEvent = {
      type: 'request/header',
      data: {
        header: { config: { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'high' } },
        reason: 'initial',
      },
    }
    dshSession.validateSessionEventData(selectionEvent, 's3 fixture model/selection')
    dshSession.validateSessionEventData(headerEvent, 's3 fixture request/header')

    const projection = dshAgent.modelSelectionProjectionDefinition
    const initial = projection.init()
    assert.deepEqual(initial, { lastUsed: null, pending: null })
    const afterSelection = projection.apply(initial, { type: 'model/selection', data: selectionEvent.data })
    assert.equal(afterSelection.lastUsed, null)
    assert.deepEqual(afterSelection.pending, selectionEvent.data)
    const afterMatchingHeader = projection.apply(afterSelection, { type: 'request/header', data: headerEvent.data })
    assert.equal(afterMatchingHeader.pending, null)
    assert.deepEqual(afterMatchingHeader.lastUsed, {
      provider: 'deepseek-official',
      model: 'deepseek-flash',
      reasoningEffort: 'high',
    })
    const afterMismatch = projection.apply(afterSelection, {
      type: 'request/header',
      data: {
        header: { config: { provider: 'deepseek-official', model: 'deepseek-pro' } },
        reason: 'change',
      },
    })
    assert.deepEqual(afterMismatch.pending, selectionEvent.data, 'unmatched selection remains pending in real DSH projection')
    assert.deepEqual(afterMismatch.lastUsed, { provider: 'deepseek-official', model: 'deepseek-pro' })

    return {
      dshPackagesAvailable: true,
      dshSessionVersion: typeof sessionPkg.version === 'string' ? sessionPkg.version : 'unknown',
      knownEventTypesInclude: { modelSelection: true, requestHeader: true },
      validateSessionEventData: { modelSelectionAccepted: true, requestHeaderAccepted: true },
      projection: {
        initial: selectionState(initial),
        afterSelection: selectionState(afterSelection),
        afterMatchingHeader: {
          lastUsed: { provider: afterMatchingHeader.lastUsed.provider, model: afterMatchingHeader.lastUsed.model },
          pending: afterMatchingHeader.pending,
        },
        afterSelectionThenDifferentHeader: {
          lastUsed: { provider: afterMismatch.lastUsed.provider, model: afterMismatch.lastUsed.model },
          pending: { provider: afterMismatch.pending.provider, model: afterMismatch.pending.model },
        },
      },
    }
  }, context)
  return [caseEntry]
}
