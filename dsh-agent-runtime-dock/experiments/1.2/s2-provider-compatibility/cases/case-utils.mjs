/**
 * S2 case result envelope, safe error sanitization, digests and summaries.
 * Evidence must never contain raw history text, canaries, or credentials.
 */

import { createHash } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { S2_CANARIES } from './fixtures.mjs'
import { sha256Stable } from '../request-seam-s2.mjs'

export function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value))
}

export function sanitizeErrorText(message, canaries = S2_CANARIES) {
  let text = typeof message === 'string' ? message : String(message ?? '')
  const tokens = [
    ...(Array.isArray(canaries?.secrets) ? canaries.secrets : []),
    ...(Array.isArray(canaries?.historyMarkers) ? canaries.historyMarkers : []),
  ]
  for (const token of tokens) {
    if (typeof token === 'string' && token.length > 0) text = text.split(token).join('[redacted-synthetic-marker]')
  }
  const home = os.homedir()
  if (typeof home === 'string' && home.length > 0) text = text.split(home).join('<home>')
  const temp = os.tmpdir()
  if (typeof temp === 'string' && temp.length > 0) text = text.split(temp).join('<os-tmp>')
  text = text.replace(/[A-Za-z]:[\\/][^\s'")]+/g, '<path>')
  if (text.length > 800) text = `${text.slice(0, 800)}...`
  return text
}

export function sha256Text(text) {
  return `sha256:${createHash('sha256').update(text).digest('hex')}`
}

export function sha256Json(value) {
  return sha256Text(JSON.stringify(value))
}

export { sha256Stable }

export async function executeCase(meta, fn, context = {}) {
  try {
    const returned = await fn()
    if (returned !== null && typeof returned === 'object' && returned.caseStatus === 'BLOCKED') {
      return {
        id: meta.id,
        requirement: meta.requirement,
        description: meta.description,
        mode: meta.mode,
        status: 'BLOCKED',
        evidence: clone(returned.evidence ?? {}),
        ...(returned.reason === undefined ? {} : { reason: returned.reason }),
      }
    }
    return {
      id: meta.id,
      requirement: meta.requirement,
      description: meta.description,
      mode: meta.mode,
      status: 'PASS',
      evidence: clone(returned ?? {}),
    }
  } catch (error) {
    const blocked = error?.code === 'BLOCKED_ENV' || error?.code === 'BLOCKED_CREDENTIAL'
    return {
      id: meta.id,
      requirement: meta.requirement,
      description: meta.description,
      mode: meta.mode,
      status: blocked ? 'BLOCKED' : 'FAIL',
      ...(blocked && error?.code === 'BLOCKED_CREDENTIAL' ? { reason: 'credential unavailable' } : {}),
      error: {
        code: typeof error?.code === 'string' ? error.code : 'ASSERTION_FAILED',
        message: sanitizeErrorText(error?.message ?? error, context.canaries ?? S2_CANARIES),
      },
    }
  }
}

export function blockCounts(messages) {
  const byRole = {}
  const blockTypes = {}
  for (const message of Array.isArray(messages) ? messages : []) {
    const role = typeof message?.role === 'string' ? message.role : 'unknown'
    byRole[role] = (byRole[role] ?? 0) + 1
    for (const block of Array.isArray(message?.content) ? message.content : []) {
      const type = typeof block?.type === 'string' ? block.type : 'unknown'
      blockTypes[type] = (blockTypes[type] ?? 0) + 1
    }
  }
  return {
    messages: Array.isArray(messages) ? messages.length : 0,
    roles: byRole,
    blockTypes,
  }
}

export function summarizeMessages(messages) {
  const counts = blockCounts(messages)
  const roles = Array.isArray(messages) ? messages.map((message) => message?.role ?? 'unknown') : []
  const ids = Array.isArray(messages) ? messages.map((message) => message?.id ?? null) : []
  return {
    messageCount: counts.messages,
    roles,
    ids,
    roleCounts: counts.roles,
    blockTypeCounts: counts.blockTypes,
    digest: sha256Stable(messages),
  }
}

export function summarizeWireRequest(record) {
  if (record === null || record === undefined) return null
  return {
    index: record.index,
    method: record.method,
    path: record.path,
    bodyDigest: record.bodyDigest,
    valid: record.valid,
    errors: Array.isArray(record.errors) ? [...record.errors] : [],
    summary: record.summary,
    sessionHeaderPresent: record.headers?.sessionId !== null && record.headers?.sessionId !== undefined,
    hasApiKeyHeader: record.headers?.hasApiKeyHeader === true,
  }
}

export function summarizeSeam(seam) {
  if (seam === null || seam === undefined) return null
  return seam.summary()
}

export function normalizePathForEvidence(value, root) {
  if (typeof value !== 'string') return value
  const absoluteRoot = path.resolve(root)
  const relative = path.relative(absoluteRoot, path.resolve(value))
  if (relative === '') return '<temp-root>'
  if (relative.startsWith('..') || path.isAbsolute(relative)) return '<outside-temp-root>'
  return path.join('<temp-root>', relative).replace(/\\/g, '/')
}
