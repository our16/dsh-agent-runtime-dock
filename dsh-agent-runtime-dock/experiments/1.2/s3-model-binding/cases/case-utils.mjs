/**
 * S3 case helpers: case result envelope + safe error sanitization.
 */

import os from 'node:os'
import path from 'node:path'

export function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value))
}

export function sanitizeErrorText(message, canaries) {
  let text = typeof message === 'string' ? message : String(message ?? '')
  const secrets = Array.isArray(canaries?.secrets) ? canaries.secrets : []
  const markers = Array.isArray(canaries?.historyMarkers) ? canaries.historyMarkers : []
  for (const token of secrets) {
    if (typeof token === 'string' && token.length > 0) text = text.split(token).join('[redacted-synthetic-secret]')
  }
  for (const token of markers) {
    if (typeof token === 'string' && token.length > 0) text = text.split(token).join('[redacted-synthetic-history]')
  }
  const home = os.homedir()
  if (typeof home === 'string' && home.length > 0) text = text.split(home).join('<home>')
  const temp = os.tmpdir()
  if (typeof temp === 'string' && temp.length > 0) text = text.split(temp).join('<os-tmp>')
  text = text.replace(/[A-Za-z]:[\\/][^\s'")]+/g, '<path>')
  text = text.replace(/\b[A-Za-z0-9_-]{24,}\b/g, (match) => (
    secrets.includes(match) || markers.includes(match) ? '[redacted]' : match
  ))
  if (text.length > 700) text = `${text.slice(0, 700)}...`
  return text
}

export async function executeCase(meta, fn, context = {}) {
  try {
    const evidence = await fn()
    return {
      id: meta.id,
      requirement: meta.requirement,
      description: meta.description,
      mode: meta.mode,
      status: 'PASS',
      evidence: clone(evidence ?? {}),
    }
  } catch (error) {
    const blocked = error?.code === 'BLOCKED_ENV'
    return {
      id: meta.id,
      requirement: meta.requirement,
      description: meta.description,
      mode: meta.mode,
      status: blocked ? 'BLOCKED' : 'FAIL',
      error: {
        code: typeof error?.code === 'string' ? error.code : 'ASSERTION_FAILED',
        message: sanitizeErrorText(error?.message ?? error, context.canaries),
      },
    }
  }
}

export function snapshotStore(store, sessionId) {
  if (typeof store.snapshot === 'function') return clone(store.snapshot(sessionId))
  return { latest: undefined, history: undefined, counters: undefined }
}

export function summarizeBinding(binding) {
  if (binding === null || typeof binding !== 'object') return undefined
  return {
    version: binding.version,
    sessionId: binding.sessionId,
    runtimeId: binding.runtimeId,
    driverId: binding.driverId,
    bindingMode: binding.bindingMode,
    model: {
      providerId: binding.model?.providerId,
      modelId: binding.model?.modelId,
      endpoint: binding.model?.endpoint,
      secretRef: binding.model?.credentials?.secretRef,
    },
    createdAt: binding.createdAt,
    updatedAt: binding.updatedAt,
  }
}

export function normalizePathForEvidence(value, root) {
  if (typeof value !== 'string') return value
  const absoluteRoot = path.resolve(root)
  const relative = path.relative(absoluteRoot, path.resolve(value))
  if (relative === '') return '<temp-root>'
  if (relative.startsWith('..') || path.isAbsolute(relative)) return '<outside-temp-root>'
  return path.join('<temp-root>', relative).replace(/\\/g, '/')
}
