/**
 * Resolve the host dsh-session-store module instance that owns a live Session.
 *
 * Windows app.asar can be loaded through short (8.3) and long path aliases.
 * Each alias is a distinct ESM module instance; Session's private brand check
 * rejects a Session created by another alias. Resolve the exact instance that
 * owns the live Session before appending plugin records.
 */

import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { hostPackageRoots, importDshPackage } from './dsh-packages.mjs'

const fallback = await importDshPackage('dsh-session-store')
const byCtor = new WeakMap()

export async function resolveSessionStoreFor(session) {
  const ctor = session?.constructor
  if (typeof ctor === 'function' && byCtor.has(ctor)) return byCtor.get(ctor)
  const roots = []
  for (const root of hostPackageRoots()) {
    roots.push(root)
    try { roots.push(fs.realpathSync.native(root)) } catch { /* ignore */ }
  }
  for (const root of new Set(roots)) {
    const entry = path.join(root, 'dsh-session-store', 'lib', 'index.js')
    try {
      const mod = await import(pathToFileURL(entry).href)
      if (mod.Session === ctor) {
        if (typeof ctor === 'function') byCtor.set(ctor, mod)
        return mod
      }
    } catch { /* try the next alias */ }
  }
  // The live Session's own method stack carries the exact host module URL.
  // Probe with a non-JSON payload; it throws before committing any event.
  try {
    session.append('plugin:agent-runtime-dock/__probe__', { bad: 1n })
  } catch (error) {
    const match = /\((file:\/\/[^)]*dsh-session-store[^)]*\/lib\/index\.js):\d+:\d+\)/.exec(error?.stack ?? '')
    if (match !== null) {
      try {
        const mod = await import(match[1])
        if (mod.Session === ctor) {
          if (typeof ctor === 'function') byCtor.set(ctor, mod)
          return mod
        }
      } catch { /* fall through */ }
    }
  }
  return fallback
}

export async function createPluginRecordAppender(session) {
  const store = await resolveSessionStoreFor(session)
  return (type, data) => store.appendPluginRecord(session, type, data)
}
