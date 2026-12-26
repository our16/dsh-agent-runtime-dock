/**
 * Resolve DSH 0.3 packages in both test hosts and real DSH profiles.
 *
 * In a real DSH Desktop profile the plugin's own node_modules contains a
 * separate copy of `@deepseek-ai/dsh-scope`. Its `kScope` is a per-module
 * `Symbol('dsh.scope')`, so a Scope created by that copy is NOT recognized by
 * the host's `scopeOf()` (agent-preset mounting fails with "Agent preset
 * binding requires a scoped context"). Prefer the package copy inside the
 * running host's app.asar (resourcesPath/DSH_INSTALL_DIR) so our helpers use
 * the same module instances as the host. Plain-node tests have neither path
 * set and fall back to the workspace copy, which is the same instance their
 * test host imports.
 */

import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const ANCHOR = '@deepseek-ai/dsh-agent-loop'
const cache = new Map()

export function hostPackageRoots(options = {}) {
  const env = options.env ?? process.env
  const resourcesPath = 'resourcesPath' in options ? options.resourcesPath : process.resourcesPath
  const roots = []
  const installDir = env.DSH_INSTALL_DIR
  if (typeof installDir === 'string' && installDir.length > 0) {
    // .../app.asar/dsh/node_modules/@deepseek-ai/dsh -> .../@deepseek-ai
    roots.push(path.dirname(installDir))
  }
  if (typeof resourcesPath === 'string' && resourcesPath.length > 0) {
    roots.push(path.join(resourcesPath, 'app.asar', 'dsh', 'node_modules', '@deepseek-ai'))
  }
  return [...new Set(roots)]
}

export async function importDshPackage(name) {
  const specifier = '@deepseek-ai/' + name
  if (cache.has(specifier)) return cache.get(specifier)
  let mod
  for (const root of hostPackageRoots()) {
    const entry = path.join(root, name, 'lib', 'index.js')
    try {
      if (!fs.existsSync(entry)) continue
      mod = await import(pathToFileURL(entry).href)
      break
    } catch { /* try the next resolution strategy */ }
  }
  if (mod === undefined) {
    try {
      mod = await import(specifier)
    } catch (error) {
      if (error?.code !== 'ERR_MODULE_NOT_FOUND') throw error
      const anchorUrl = import.meta.resolve(ANCHOR)
      const sibling = new URL('../../' + name + '/lib/index.js', anchorUrl)
      mod = await import(sibling.href)
    }
  }
  cache.set(specifier, mod)
  return mod
}
