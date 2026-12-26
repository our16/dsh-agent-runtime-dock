/**
 * Read-only production and official-DSH-package integrity guard for S2.
 */

import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { dshPackagesDir } from '../../../test-support/dsh.mjs'
import { computeProductionFilesDigest } from '../s1-native-history-restore/production-guard.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
export const S2_PACKAGE_ROOT = path.resolve(HERE, '../../..')

function walkFiles(directory, out = []) {
  if (!fs.existsSync(directory)) return out
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name)
    if (entry.isDirectory()) walkFiles(full, out)
    else if (entry.isFile()) out.push(full)
  }
  return out
}

function relativePosix(root, file) {
  return path.relative(root, file).replace(/\\/g, '/')
}

function digestFiles(root, files) {
  const sorted = [...files].sort((a, b) => relativePosix(root, a).localeCompare(relativePosix(root, b)))
  const hash = createHash('sha256')
  for (const file of sorted) {
    hash.update(relativePosix(root, file))
    hash.update('\0')
    hash.update(fs.readFileSync(file))
    hash.update('\0')
  }
  return { digest: `sha256:${hash.digest('hex')}`, fileCount: sorted.length }
}

export { computeProductionFilesDigest }

/**
 * Digest official DSH source files used read-only by S1+S2 (loop, llm stream,
 * session surface/store, DeepSeek adapter serialization/transport/translation).
 */
export function computeOfficialDshReadOnlyDigestS2() {
  const dshRoot = dshPackagesDir()
  const relativeFiles = [
    'dsh-agent-loop/src/agent.ts',
    'dsh-agent/src/model-selection.ts',
    'dsh-agent/src/runtime-types.ts',
    'dsh-llm/src/index.ts',
    'dsh-llm/src/call-config.ts',
    'dsh-session/src/surface.ts',
    'dsh-session-store/src/index.ts',
    'dsh-llm-deepseek/src/adapter.ts',
    'dsh-llm-deepseek/src/serialize.ts',
    'dsh-llm-deepseek/src/translate.ts',
    'dsh-llm-deepseek/src/transport.ts',
    'dsh-llm-deepseek/src/sse.ts',
    'dsh-llm-deepseek/src/messages-api.ts',
    'dsh-llm-deepseek/lib/index.js',
  ]
  const files = relativeFiles
    .map((rel) => path.join(dshRoot, rel))
    .filter((file) => fs.existsSync(file))
  return {
    ...digestFiles(dshRoot, files),
    expectedFileCount: relativeFiles.length,
    missingFiles: relativeFiles.filter((rel) => !fs.existsSync(path.join(dshRoot, rel))),
  }
}

function collectStrings(value, out = []) {
  if (typeof value === 'string') out.push(value)
  else if (Array.isArray(value)) value.forEach((entry) => collectStrings(entry, out))
  else if (value !== null && typeof value === 'object') Object.values(value).forEach((entry) => collectStrings(entry, out))
  return out
}

export function scanProductionForExperimentsS2(packageRoot = S2_PACKAGE_ROOT) {
  const srcFiles = walkFiles(path.join(packageRoot, 'src')).filter((file) => file.endsWith('.mjs'))
  const markers = ['experiments/1.2', 'shared/harness', 's1-native-history-restore', 's2-provider-compatibility']
  const matches = []
  for (const file of srcFiles) {
    const text = fs.readFileSync(file, 'utf8')
    if (markers.some((marker) => text.includes(marker))) matches.push(relativePosix(packageRoot, file))
  }
  const clientPath = path.join(packageRoot, 'client.js')
  const clientText = fs.existsSync(clientPath) ? fs.readFileSync(clientPath, 'utf8') : ''
  const clientReferencesExperiments = markers.some((marker) => clientText.includes(marker))
  const packageJson = JSON.parse(fs.readFileSync(path.join(packageRoot, 'package.json'), 'utf8'))
  const exportMatches = collectStrings(packageJson.exports ?? {})
    .filter((value) => value.includes('experiments/1.2') || value.includes('./experiments'))
  return {
    srcFilesScanned: srcFiles.length,
    srcExperimentalReferences: matches,
    srcImportsExperiments: matches.length > 0,
    clientReferencesExperiments,
    packageExportsReferenceExperiments: exportMatches.length > 0,
  }
}
