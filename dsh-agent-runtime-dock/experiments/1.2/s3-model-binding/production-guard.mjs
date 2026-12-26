/**
 * Read-only production integrity guard for S3 evidence:
 * hashes production src/** and client.js and checks that production sources /
 * package exports do not reference the experimental harness.
 */

import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
export const PACKAGE_ROOT = path.resolve(HERE, '../../..')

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

/** SHA-256 over sorted relative paths + exact file bytes for src/** + client.js. */
export function computeProductionFilesDigest(packageRoot = PACKAGE_ROOT) {
  const files = [
    ...walkFiles(path.join(packageRoot, 'src')),
    ...(fs.existsSync(path.join(packageRoot, 'client.js')) ? [path.join(packageRoot, 'client.js')] : []),
  ].sort((a, b) => relativePosix(packageRoot, a).localeCompare(relativePosix(packageRoot, b)))
  const hash = createHash('sha256')
  for (const file of files) {
    hash.update(relativePosix(packageRoot, file))
    hash.update('\0')
    hash.update(fs.readFileSync(file))
    hash.update('\0')
  }
  return {
    digest: `sha256:${hash.digest('hex')}`,
    fileCount: files.length,
  }
}

function collectStrings(value, out = []) {
  if (typeof value === 'string') out.push(value)
  else if (Array.isArray(value)) value.forEach((entry) => collectStrings(entry, out))
  else if (value !== null && typeof value === 'object') Object.values(value).forEach((entry) => collectStrings(entry, out))
  return out
}

/** Check production src files and package exports for experiment references. */
export function scanProductionForExperiments(packageRoot = PACKAGE_ROOT) {
  const srcFiles = walkFiles(path.join(packageRoot, 'src')).filter((file) => file.endsWith('.mjs'))
  const matches = []
  for (const file of srcFiles) {
    const text = fs.readFileSync(file, 'utf8')
    if (text.includes('experiments/1.2') || text.includes('shared/harness') || text.includes('s3-model-binding')) {
      matches.push(relativePosix(packageRoot, file))
    }
  }
  const packageJson = JSON.parse(fs.readFileSync(path.join(packageRoot, 'package.json'), 'utf8'))
  const exportStrings = collectStrings(packageJson.exports ?? {})
  const exportMatches = exportStrings.filter((value) => value.includes('experiments/1.2') || value.includes('./experiments'))
  return {
    srcFilesScanned: srcFiles.length,
    srcExperimentalReferences: matches,
    packageExportsReferenceExperiments: exportMatches.length > 0,
    srcImportsExperiments: matches.length > 0,
  }
}
