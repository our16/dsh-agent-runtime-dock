/**
 * C1 Claude Input Adapter: canonical DSH ContentBlock[] -> Anthropic Messages API
 * content blocks for SDKUserMessage, preserving block order and attachment refs.
 * Never downgrades unsupported content to text; never persists base64.
 */

import { DriverCapabilityUnsupportedError } from '../../errors.mjs'
import path from 'node:path'
import { DEFAULT_IMAGE_MEDIA_TYPES, readAttachmentBytes, validateCanonicalInput } from '../../runtime/input-adapter.mjs'
import { claudeCapabilities } from './capabilities.mjs'

export const CLAUDE_IMAGE_MEDIA_TYPES = Object.freeze([...DEFAULT_IMAGE_MEDIA_TYPES])
export const CLAUDE_DOCUMENT_MEDIA_TYPES = Object.freeze([
  'application/pdf', 'text/plain', 'text/markdown', 'application/json',
])
export const CLAUDE_MEDIA_TYPES = Object.freeze([
  ...CLAUDE_IMAGE_MEDIA_TYPES, ...CLAUDE_DOCUMENT_MEDIA_TYPES,
])
export const MAX_CLAUDE_ATTACHMENT_BYTES = 5_000_000
const FILE_EXTENSION_MEDIA_TYPES = Object.freeze({
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
  '.json': 'application/json',
})

function fileMediaType(ref) {
  if (typeof ref.mediaType === 'string' && ref.mediaType.length > 0) return ref.mediaType
  const extension = typeof ref.name === 'string' ? path.extname(ref.name).toLowerCase() : ''
  return FILE_EXTENSION_MEDIA_TYPES[extension]
}

function unsupported(message, details = {}) {
  return new DriverCapabilityUnsupportedError(message, { details: { driverId: 'claude', ...details } })
}

function bytesOf(stored) {
  const value = stored?.data ?? stored?.bytes ?? stored
  if (value instanceof Uint8Array) return value
  if (typeof value === 'string') return Buffer.from(value, 'base64')
  if (Array.isArray(value) && value.every((item) => Number.isInteger(item) && item >= 0 && item <= 255)) {
    return Uint8Array.from(value)
  }
  return undefined
}

/**
 * Convert one canonical UserMessage (or legacy text input) into an ordered
 * array of Anthropic Messages API content blocks.
 */
export async function convertCanonicalInputToClaudeBlocks(message, ctx, options = {}) {
  const capabilities = options.capabilities ?? claudeCapabilities()
  const validated = validateCanonicalInput(message, { capabilities, driverId: options.driverId ?? 'claude' })
  const blocks = []
  for (const block of validated.blocks) {
    if (block.type === 'text') {
      blocks.push({ type: 'text', text: block.text })
      continue
    }
    const ref = block.attachment
    if (ref === undefined || typeof ref.attachmentId !== 'string' || ref.attachmentId.length === 0) {
      throw unsupported('Claude attachment block is missing attachmentId', { blockType: block.type })
    }
    const mediaType = block.type === 'file' ? fileMediaType(ref) : ref.mediaType
    if (block.type === 'image') {
      if (!CLAUDE_IMAGE_MEDIA_TYPES.includes(mediaType)) {
        throw unsupported('Claude image media type is unsupported', { blockType: 'image', mediaType })
      }
    } else if (block.type === 'file') {
      if (typeof mediaType !== 'string' || !CLAUDE_DOCUMENT_MEDIA_TYPES.includes(mediaType)) {
        throw unsupported('Claude file media type is unsupported', { blockType: 'file', mediaType })
      }
    }
    let stored
    try {
      stored = await readAttachmentBytes(ctx, ref, options.signal)
    } catch (error) {
      throw unsupported('Claude attachment bytes could not be read: ' + String(error?.message ?? error), {
        blockType: block.type, mediaType, attachmentId: ref.attachmentId,
      })
    }
    const bytes = bytesOf(stored)
    if (bytes === undefined || bytes.byteLength === 0 || bytes.byteLength > MAX_CLAUDE_ATTACHMENT_BYTES) {
      throw unsupported('Claude attachment bytes are invalid or exceed the size limit', {
        blockType: block.type, mediaType, attachmentId: ref.attachmentId,
      })
    }
    const data = Buffer.from(bytes).toString('base64')
    if (block.type === 'image') {
      blocks.push({ type: 'image', source: { type: 'base64', media_type: mediaType, data } })
    } else {
      blocks.push({ type: 'document', source: { type: 'base64', media_type: mediaType, data } })
    }
  }
  if (blocks.length === 0) throw unsupported('Claude input requires at least one ContentBlock')
  return blocks
}

export function toCanonicalUserMessage(input) {
  if (input !== null && typeof input === 'object' && input.role === 'user' && Array.isArray(input.content)) {
    return input
  }
  if (input !== null && typeof input === 'object' && input.message !== undefined) {
    return toCanonicalUserMessage(input.message)
  }
  if (Array.isArray(input)) return { role: 'user', content: input }
  if (typeof input === 'string') return { role: 'user', content: [{ type: 'text', text: input }] }
  return { role: 'user', content: [{ type: 'text', text: String(input?.text ?? '') }] }
}
