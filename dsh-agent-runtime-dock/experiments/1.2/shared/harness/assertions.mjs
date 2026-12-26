/**
 * Mandatory safety and immutability assertions for 1.2 spikes.
 */

import os from 'node:os'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { isPathInside, productionDshRoots } from './isolated-dsh-home.mjs'

export class SafetyAssertionError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'SafetyAssertionError'
    this.code = code
  }
}

/**
 * Existing events must remain byte/structure-identical in order; only new
 * records may be appended at the end.
 */
export function assertLogAppendOnly(before, after, label = 'log') {
  if (!Array.isArray(before) || !Array.isArray(after)) {
    throw new SafetyAssertionError('LOG_APPEND_ONLY_INVALID', `${label}: both before and after must be arrays`)
  }
  if (after.length < before.length) {
    throw new SafetyAssertionError('LOG_APPEND_ONLY_VIOLATION', `${label}: events were removed`)
  }
  for (let index = 0; index < before.length; index += 1) {
    if (!isDeepStrictEqual(before[index], after[index])) {
      throw new SafetyAssertionError('LOG_APPEND_ONLY_VIOLATION', `${label}: pre-existing record at index ${index} was modified or reordered`)
    }
  }
  return { before: before.length, after: after.length, appended: after.length - before.length }
}

function normalizeCanaries(canaries) {
  if (Array.isArray(canaries)) return { secrets: canaries, historyMarkers: [], forbiddenFields: [] }
  if (canaries === null || typeof canaries !== 'object') return { secrets: [], historyMarkers: [], forbiddenFields: [] }
  const strings = (value) => Array.isArray(value) ? value.filter((item) => typeof item === 'string' && item.length > 0) : []
  return {
    secrets: strings(canaries.secrets),
    historyMarkers: strings(canaries.historyMarkers),
    forbiddenFields: strings(canaries.forbiddenFields ?? canaries.secretFields),
  }
}

/**
 * Scan any produced record/log/error/UI state for planted secret or history
 * canary values and forbidden secret-like field names. Error messages never
 * include the canary value itself.
 */
export function assertNoSecretsOrHistory(value, canaries, label = 'value') {
  const normalized = normalizeCanaries(canaries)
  const tokens = [
    ...normalized.secrets.map((token) => ({ kind: 'secret', token })),
    ...normalized.historyMarkers.map((token) => ({ kind: 'history', token })),
  ]
  const forbiddenKeys = new Set(['apiKey', 'secret', 'token', ...normalized.forbiddenFields])
  const seen = new Set()
  let scannedNodes = 0

  const scanText = (text, location) => {
    scannedNodes += 1
    for (const { kind, token } of tokens) {
      if (text.includes(token)) {
        throw new SafetyAssertionError(
          'SAFETY_CANARY_LEAK',
          `${label}: ${kind} canary leaked at ${location}`,
        )
      }
    }
  }

  const visit = (entry, location) => {
    if (entry === null || entry === undefined) return
    const type = typeof entry
    if (type === 'string') {
      scanText(entry, location)
      return
    }
    if (type === 'number' || type === 'boolean' || type === 'bigint') return
    if (type === 'function' || type === 'symbol') return
    if (seen.has(entry)) return
    seen.add(entry)
    if (entry instanceof Error) {
      scanText(String(entry.name ?? 'Error'), `${location}.name`)
      scanText(String(entry.message ?? ''), `${location}.message`)
      if (typeof entry.stack === 'string') scanText(entry.stack, `${location}.stack`)
      for (const key of Object.keys(entry)) visit(entry[key], `${location}.${key}`)
      seen.delete(entry)
      return
    }
    if (entry instanceof Map) {
      for (const [key, item] of entry.entries()) {
        if (typeof key === 'string') scanText(key, `${location}.<map-key>`)
        visit(item, `${location}.<map-value>`)
      }
      seen.delete(entry)
      return
    }
    if (entry instanceof Set) {
      let index = 0
      for (const item of entry.values()) visit(item, `${location}[${index++}]`)
      seen.delete(entry)
      return
    }
    if (Array.isArray(entry)) {
      entry.forEach((item, index) => visit(item, `${location}[${index}]`))
      seen.delete(entry)
      return
    }
    for (const [key, item] of Object.entries(entry)) {
      if (forbiddenKeys.has(key)) {
        throw new SafetyAssertionError(
          'SAFETY_SECRET_FIELD',
          `${label}: forbidden secret-like field "${key}" at ${location}`,
        )
      }
      scanText(key, `${location}.<key>`)
      visit(item, `${location}.${key}`)
    }
    seen.delete(entry)
  }

  visit(value, '$')
  return { scannedNodes, ok: true }
}

/**
 * Ensure every path reported/touched by a scenario is inside its isolated temp
 * root and never inside the real production `.dsh` profile tree.
 */
export function assertNoProductionTouch(paths, tempRoot, options = {}) {
  if (typeof tempRoot !== 'string' || tempRoot.length === 0) {
    throw new SafetyAssertionError('SAFETY_PRODUCTION_TOUCH', 'tempRoot must be a non-empty path')
  }
  const root = path.resolve(tempRoot)
  const forbidden = productionDshRoots({ userHome: options.userHome, envDshHome: options.envDshHome })
  for (const forbiddenRoot of forbidden) {
    if (isPathInside(root, forbiddenRoot) || isPathInside(forbiddenRoot, root)) {
      throw new SafetyAssertionError('SAFETY_PRODUCTION_TOUCH', 'tempRoot points at the production .dsh tree')
    }
  }
  const list = Array.isArray(paths) ? paths : [paths]
  for (const item of list) {
    if (typeof item !== 'string' || item.length === 0) {
      throw new SafetyAssertionError('SAFETY_PRODUCTION_TOUCH', 'touched path must be a non-empty string')
    }
    const candidate = path.resolve(item)
    for (const forbiddenRoot of forbidden) {
      if (isPathInside(candidate, forbiddenRoot) || isPathInside(forbiddenRoot, candidate)) {
        throw new SafetyAssertionError('SAFETY_PRODUCTION_TOUCH', 'touched path is inside the production .dsh tree')
      }
    }
    if (!isPathInside(candidate, root, { allowEqual: true })) {
      throw new SafetyAssertionError('SAFETY_PRODUCTION_TOUCH', 'touched path escapes the isolated temporary root')
    }
  }
  return { checked: list.length, rootPattern: '<temp-root>', ok: true }
}
