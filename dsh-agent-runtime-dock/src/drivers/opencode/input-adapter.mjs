/**
 * C1 OpenCode Input Adapter: canonical DSH ContentBlock[] → OpenCode prompt
 * { text, files[] } using staged local files (file: URLs).
 *
 * OpenAPI 2.6.7 PromptInput.FileAttachment.uri accepts file:, data: or media: URLs
 * (up to 20 MB). This adapter uses an owned staging directory with plain file:
 * URLs, reads attachment bytes through the DSH attachment service only, and
 * never stores base64 in Durable Records.
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { randomUUID } from 'node:crypto'
import { openCodeError } from './errors.mjs'
import { DEFAULT_IMAGE_MEDIA_TYPES, blocksOf, readAttachmentBytes, validateCanonicalInput } from '../../runtime/input-adapter.mjs'

export const OPENCODE_IMAGE_MEDIA_TYPES = Object.freeze([...DEFAULT_IMAGE_MEDIA_TYPES])
export const OPENCODE_DOCUMENT_MEDIA_TYPES = Object.freeze([
  'application/pdf', 'text/plain', 'text/markdown', 'application/json',
])
export const OPENCODE_MEDIA_TYPES = Object.freeze([...OPENCODE_IMAGE_MEDIA_TYPES, ...OPENCODE_DOCUMENT_MEDIA_TYPES])
export const MAX_OPENCODE_ATTACHMENT_BYTES = 20 * 1024 * 1024

const FILE_EXTENSION_MEDIA_TYPES = Object.freeze({
  '.pdf': 'application/pdf', '.txt': 'text/plain', '.md': 'text/markdown',
  '.markdown': 'text/markdown', '.json': 'application/json',
})
const EXTENSION_BY_MEDIA_TYPE = Object.freeze({
  'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp', 'image/gif': '.gif',
  'application/pdf': '.pdf', 'text/plain': '.txt', 'text/markdown': '.md', 'application/json': '.json',
})

export const OPENCODE_INPUT_CAPABILITIES = Object.freeze({
  input: { text: true, images: true, attachments: true, mediaTypes: [...OPENCODE_MEDIA_TYPES] },
})

function unsupported(message, details = {}) {
  return openCodeError('INPUT_ATTACHMENT_UNSUPPORTED', message, { details: { driverId: 'opencode', ...details } })
}

function mediaTypeOf(ref) {
  if (typeof ref?.mediaType === 'string' && ref.mediaType.length > 0) return ref.mediaType
  const extension = typeof ref?.name === 'string' ? path.extname(ref.name).toLowerCase() : ''
  return FILE_EXTENSION_MEDIA_TYPES[extension]
}

function bytesOf(stored) {
  const value = stored?.data ?? stored?.bytes ?? stored
  if (value instanceof Uint8Array) return value
  if (typeof value === 'string') return Buffer.from(value, 'base64')
  if (Array.isArray(value) && value.every((item) => Number.isInteger(item) && item >= 0 && item <= 255)) return Uint8Array.from(value)
  return undefined
}

/** Owns session-scoped staging files; cleanup at turn end and at dispose. */
export class OpenCodeInputStaging {
  constructor(options = {}) {
    this.baseDir = options.baseDir ?? os.tmpdir()
    this.dir = undefined
  }

  ensureDir() {
    if (this.dir === undefined) this.dir = fs.mkdtempSync(path.join(this.baseDir, 'dsh-opencode-input-'))
    return this.dir
  }

  write(bytes, mediaType, displayName) {
    const extension = EXTENSION_BY_MEDIA_TYPE[mediaType] ?? '.bin'
    const filename = randomUUID() + extension
    const target = path.join(this.ensureDir(), filename)
    fs.writeFileSync(target, Buffer.from(bytes), { mode: 0o600 })
    return { path: target, uri: pathToFileURL(target).href, name: displayName ?? filename }
  }

  cleanup() {
    if (this.dir === undefined) return
    const dir = this.dir
    this.dir = undefined
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* best effort */ }
  }
}

/**
 * Convert one canonical input into an OpenCode prompt body fragment.
 * @returns {Promise<{text: string, files: {uri:string,name:string}[]}>}
 */
export async function convertCanonicalInputToOpenCode(input, ctx, options = {}) {
  const message = input?.message ?? input
  const blocks = blocksOf(message)
  if (blocks.length === 0) throw unsupported('OpenCode input requires at least one ContentBlock')
  const validated = validateCanonicalInput(message, {
    capabilities: options.capabilities ?? OPENCODE_INPUT_CAPABILITIES,
    driverId: 'opencode',
  })
  const files = []
  for (const block of validated.blocks) {
    if (block.type === 'text') continue
    const ref = block.attachment
    if (ref === undefined || typeof ref.attachmentId !== 'string' || ref.attachmentId.length === 0) {
      throw unsupported('OpenCode attachment block is missing attachmentId', { blockType: block.type })
    }
    const mediaType = mediaTypeOf(ref)
    const allowed = block.type === 'image' ? OPENCODE_IMAGE_MEDIA_TYPES : OPENCODE_DOCUMENT_MEDIA_TYPES
    if (typeof mediaType !== 'string' || !allowed.includes(mediaType)) {
      throw unsupported('OpenCode attachment media type is unsupported', { blockType: block.type, mediaType })
    }
    let stored
    try {
      stored = await readAttachmentBytes(ctx, ref, options.signal)
    } catch (error) {
      throw unsupported('OpenCode attachment bytes could not be read: ' + String(error?.message ?? error), {
        blockType: block.type, mediaType, attachmentId: ref.attachmentId,
      })
    }
    const bytes = bytesOf(stored)
    if (bytes === undefined || bytes.byteLength === 0 || bytes.byteLength > MAX_OPENCODE_ATTACHMENT_BYTES) {
      throw unsupported('OpenCode attachment bytes are invalid or exceed the 20 MB limit', { blockType: block.type, mediaType })
    }
    const staging = options.staging
    if (staging === undefined || typeof staging.write !== 'function') {
      throw unsupported('OpenCode input staging is not available')
    }
    const staged = staging.write(bytes, mediaType, typeof ref.name === 'string' ? ref.name : undefined)
    files.push({ uri: staged.uri, name: staged.name })
  }
  return { text: validated.text, files }
}
