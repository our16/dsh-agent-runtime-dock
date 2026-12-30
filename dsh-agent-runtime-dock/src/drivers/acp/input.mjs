/**
 * Canonical DSH ContentBlock[] -> ACP prompt ContentBlock[].
 * Preserves order; attachment bytes are read through DSH only when the
 * negotiated ACP prompt capability allows images. Unsupported content fails
 * closed instead of being silently downgraded.
 */

import { DriverCapabilityUnsupportedError } from '../../errors.mjs'
import { DEFAULT_IMAGE_MEDIA_TYPES, readAttachmentBytes, validateCanonicalInput } from '../../runtime/input-adapter.mjs'

const MAX_ACP_ATTACHMENT_BYTES = 5_000_000
const ACP_IMAGE_MEDIA_TYPES = Object.freeze([...DEFAULT_IMAGE_MEDIA_TYPES])
const TEXT_MEDIA_TYPES = new Set([
  'text/plain', 'text/markdown', 'text/csv', 'text/html', 'text/xml',
  'application/json', 'application/xml', 'application/yaml', 'application/javascript',
])
const EXTENSION_MEDIA_TYPES = Object.freeze({
  '.txt': 'text/plain', '.md': 'text/markdown', '.markdown': 'text/markdown',
  '.json': 'application/json', '.csv': 'text/csv', '.xml': 'application/xml',
  '.yaml': 'application/yaml', '.yml': 'application/yaml', '.js': 'application/javascript',
  '.mjs': 'application/javascript', '.ts': 'text/plain', '.py': 'text/plain',
  '.pdf': 'application/pdf',
})

function bytesOf(stored) {
  const value = stored?.data ?? stored?.bytes ?? stored
  if (value instanceof Uint8Array) return value
  if (typeof value === 'string') return Buffer.from(value, 'base64')
  if (Array.isArray(value) && value.every((item) => Number.isInteger(item) && item >= 0 && item <= 255)) {
    return Uint8Array.from(value)
  }
  return undefined
}

function unsupported(message, details = {}) {
  return new DriverCapabilityUnsupportedError(message, {
    details: { driverId: 'acp', ...details },
  })
}

function mediaTypeOf(ref) {
  if (typeof ref?.mediaType === 'string' && ref.mediaType.length > 0) return ref.mediaType
  const name = typeof ref?.name === 'string' ? ref.name.toLowerCase() : ''
  const dot = name.lastIndexOf('.')
  if (dot >= 0) return EXTENSION_MEDIA_TYPES[name.slice(dot)] ?? 'application/octet-stream'
  return 'application/octet-stream'
}

export function toCanonicalUserMessage(input) {
  if (input !== null && typeof input === 'object' && input.role === 'user' && Array.isArray(input.content)) return input
  if (input !== null && typeof input === 'object' && input.message !== undefined) return toCanonicalUserMessage(input.message)
  if (Array.isArray(input)) return { role: 'user', content: input }
  if (typeof input === 'string') return { role: 'user', content: [{ type: 'text', text: input }] }
  return { role: 'user', content: [{ type: 'text', text: String(input?.text ?? '') }] }
}

export async function convertCanonicalInputToAcpPrompt(message, ctx, options = {}) {
  const caps = options.capabilities ?? { input: { text: true, images: true, attachments: true, mediaTypes: [...ACP_IMAGE_MEDIA_TYPES] } }
  const validated = validateCanonicalInput(message, {
    capabilities: caps,
    driverId: options.driverId ?? 'acp',
  })
  const blocks = []
  for (const block of validated.blocks) {
    if (block.type === 'text') {
      blocks.push({ type: 'text', text: block.text })
      continue
    }
    if (block.type === 'file') {
      const ref = block.attachment
      if (ref === undefined || typeof ref.attachmentId !== 'string' || ref.attachmentId.length === 0) {
        throw unsupported('ACP file block is missing attachmentId', { blockType: 'file' })
      }
      let stored
      try {
        stored = await readAttachmentBytes(ctx, ref, options.signal)
      } catch (error) {
        throw unsupported('ACP file attachment could not be read: ' + String(error?.message ?? error), {
          blockType: 'file', attachmentId: ref.attachmentId,
        })
      }
      const bytes = bytesOf(stored)
      if (bytes === undefined || bytes.byteLength === 0 || bytes.byteLength > MAX_ACP_ATTACHMENT_BYTES) {
        throw unsupported('ACP file attachment bytes are invalid or exceed the size limit', {
          blockType: 'file', attachmentId: ref.attachmentId,
        })
      }
      const mimeType = mediaTypeOf(ref)
      const resource = {
        uri: 'dsh-attachment://' + encodeURIComponent(ref.attachmentId),
        mimeType,
      }
      if (TEXT_MEDIA_TYPES.has(mimeType) || mimeType.startsWith('text/')) {
        resource.text = Buffer.from(bytes).toString('utf8')
      } else {
        resource.blob = Buffer.from(bytes).toString('base64')
      }
      blocks.push({ type: 'resource', resource })
      continue
    }
    if (block.type !== 'image') {
      throw unsupported('ACP does not support this input content block', { blockType: block.type })
    }
    const ref = block.attachment
    if (ref === undefined || typeof ref.attachmentId !== 'string' || ref.attachmentId.length === 0) {
      throw unsupported('ACP image block is missing attachmentId', { blockType: 'image' })
    }
    const mimeType = typeof ref.mediaType === 'string' && ref.mediaType.length > 0 ? ref.mediaType : undefined
    if (mimeType === undefined || !ACP_IMAGE_MEDIA_TYPES.includes(mimeType)) {
      throw unsupported('ACP image media type is unsupported', { blockType: 'image', mediaType: mimeType })
    }
    let stored
    try {
      stored = await readAttachmentBytes(ctx, ref, options.signal)
    } catch (error) {
      throw unsupported('ACP image attachment could not be read: ' + String(error?.message ?? error), {
        blockType: 'image', attachmentId: ref.attachmentId,
      })
    }
    const bytes = bytesOf(stored)
    if (bytes === undefined || bytes.byteLength === 0 || bytes.byteLength > MAX_ACP_ATTACHMENT_BYTES) {
      throw unsupported('ACP image attachment bytes are invalid or exceed the size limit', {
        blockType: 'image', attachmentId: ref.attachmentId,
      })
    }
    blocks.push({
      type: 'image',
      data: Buffer.from(bytes).toString('base64'),
      mimeType,
    })
  }
  if (blocks.length === 0) throw unsupported('ACP input requires at least one content block')
  return blocks
}

/** Convert prompt blocks supplied by the official Subagent seam. */
export async function convertSubagentPromptToAcp(prompt, ctx, options = {}) {
  if (!Array.isArray(prompt) || prompt.length === 0) {
    throw unsupported('ACP subagent prompt requires at least one content block')
  }
  return convertCanonicalInputToAcpPrompt({ role: 'user', content: prompt }, ctx, options)
}

/** Convert ACP prompt blocks into plain text for diagnostics only. */
export function acpPromptText(blocks) {
  if (!Array.isArray(blocks)) return ''
  return blocks.filter((block) => block?.type === 'text' && typeof block.text === 'string').map((block) => block.text).join('')
}
