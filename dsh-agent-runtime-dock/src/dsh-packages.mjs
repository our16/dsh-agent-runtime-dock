/**
 * Resolve DSH 0.4 packages in both test hosts and real DSH profiles.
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
const piAiCatalogCache = new Map()
const PI_AI_CATALOG_ENTRY = path.join('@earendil-works', 'pi-ai', 'dist', 'models.generated.js')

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

/**
 * Candidate `node_modules` roots that can hold the installed pi-ai catalog. Mirrors
 * `hostPackageRoots()` for Desktop app.asar installs, unpacked test fixtures, and an
 * explicit DSH_NODE_MODULES override.
 */
export function hostNodeModulesRoots(options = {}) {
  const env = options.env ?? process.env
  const resourcesPath = 'resourcesPath' in options ? options.resourcesPath : process.resourcesPath
  const roots = []
  if (typeof env.DSH_NODE_MODULES === 'string' && env.DSH_NODE_MODULES.length > 0) roots.push(env.DSH_NODE_MODULES)
  const installDir = env.DSH_INSTALL_DIR
  if (typeof installDir === 'string' && installDir.length > 0) {
    const parts = path.resolve(installDir).split(path.sep)
    const index = parts.lastIndexOf('node_modules')
    if (index >= 0) roots.push(parts.slice(0, index + 1).join(path.sep) || path.sep)
  }
  for (const pkgRoot of hostPackageRoots(options)) roots.push(path.dirname(pkgRoot))
  if (typeof resourcesPath === 'string' && resourcesPath.length > 0) {
    roots.push(path.join(resourcesPath, 'app.asar', 'dsh', 'node_modules'))
  }
  return [...new Set(roots)]
}

/**
 * Best-effort load of the installed `@earendil-works/pi-ai` chat model catalog.
 * The catalog is non-sensitive model metadata (per-model baseUrl and wire api).
 * Returns undefined when no candidate file can be imported; endpoint resolution
 * then keeps its existing fail-closed behavior.
 */
export async function importPiAiModels(options = {}) {
  const roots = Array.isArray(options.nodeModulesRoots) ? options.nodeModulesRoots : hostNodeModulesRoots(options)
  for (const root of roots) {
    if (typeof root !== 'string' || root.length === 0) continue
    const entryPath = path.resolve(root, PI_AI_CATALOG_ENTRY)
    if (piAiCatalogCache.has(entryPath)) return piAiCatalogCache.get(entryPath)
    try {
      if (!fs.existsSync(entryPath)) continue
      const mod = await import(pathToFileURL(entryPath).href)
      const models = mod?.MODELS
      if (models === null || typeof models !== 'object' || Array.isArray(models)) continue
      piAiCatalogCache.set(entryPath, models)
      return models
    } catch { /* try the next candidate; catalog enrichment is best-effort */ }
  }
  return undefined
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
