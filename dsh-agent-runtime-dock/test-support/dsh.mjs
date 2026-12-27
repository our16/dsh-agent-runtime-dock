/**
 * Test/experiment helper for loading the official DSH 0.4 packages unpacked
 * from the Desktop app.asar without vendoring them into this repository.
 *
 * `registerDshResolver()` installs a Node resolve hook mapping bare
 * `@deepseek-ai/<pkg>` imports (used by src/plugin.mjs and src/native-driver.mjs)
 * to the unpacked `node_modules`. The repository's pure modules never need it.
 *
 * `hasDshPackages()` additionally verifies that the resolved install is inside
 * the supported DSH compatibility range, so a leftover 0.3 unpack is reported
 * as unavailable instead of failing deep inside plugin startup.
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
import { satisfiesRange } from '../src/protocol.mjs'
import { DSH_COMPAT_RANGE } from '../src/version-support.mjs'

export const DEFAULT_DSH_NODE_MODULES =
  path.join(os.tmpdir(), 'opencode', 'dsh-0.4.0-rc.1-asar', 'dsh', 'node_modules')

export function resolveDshNodeModules(env = process.env) {
  return env.DSH_NODE_MODULES ?? DEFAULT_DSH_NODE_MODULES
}

export function dshPackagesDir(env = process.env) {
  return path.join(resolveDshNodeModules(env), '@deepseek-ai')
}

export function dshHostVersion(env = process.env) {
  try {
    const manifest = JSON.parse(fs.readFileSync(
      path.join(dshPackagesDir(env), 'dsh-agent-loop', 'package.json'),
      'utf8',
    ))
    return typeof manifest?.version === 'string' ? manifest.version : undefined
  } catch {
    return undefined
  }
}

export function hasDshPackages(env = process.env) {
  try {
    if (!fs.statSync(path.join(dshPackagesDir(env), 'dsh-agent-loop', 'lib', 'index.js')).isFile()) return false
    const version = dshHostVersion(env)
    return typeof version === 'string' && satisfiesRange(version, DSH_COMPAT_RANGE)
  } catch {
    return false
  }
}

let registered = false

export function registerDshResolver(env = process.env) {
  if (registered) return
  registered = true
  const root = path.resolve(resolveDshNodeModules(env))
  const rootUrl = pathToFileURL(root + path.sep).href
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier.startsWith('@deepseek-ai/')) {
        const parts = specifier.split('/')
        const packageName = `${parts[0]}/${parts[1]}`
        const subpath = parts.slice(2).join('/')
        if (subpath === '' || subpath === 'package.json') {
          const packageDir = path.join(root, packageName)
          if (subpath === 'package.json') {
            return { url: pathToFileURL(path.join(packageDir, 'package.json')).href, shortCircuit: true }
          }
          const manifest = JSON.parse(fs.readFileSync(path.join(packageDir, 'package.json'), 'utf8'))
          const main = typeof manifest.main === 'string' ? manifest.main : './lib/index.js'
          return { url: pathToFileURL(path.join(packageDir, main)).href, shortCircuit: true }
        }
      }
      return nextResolve(specifier, context)
    },
  })
  void rootUrl
}

export async function importDshModule(packageName, env = process.env) {
  const packageDir = path.join(dshPackagesDir(env), packageName)
  return import(pathToFileURL(path.join(packageDir, 'lib', 'index.js')).href)
}
