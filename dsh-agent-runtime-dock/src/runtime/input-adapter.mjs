/**
 * C1 Input Contract adapter: validate canonical UserMessage/ContentBlock input
 * against declared driver capabilities, preserve block order and attachment refs.
 */

import { DriverCapabilityUnsupportedError } from '../errors.mjs'

export const DEFAULT_IMAGE_MEDIA_TYPES = Object.freeze([
  'image/png', 'image/jpeg', 'image/webp', 'image/gif',
])

export function blocksOf(message) {
  if (typeof message === 'string') return [{ type: 'text', text: message }]
  if (Array.isArray(message?.content)) return message.content
  if (Array.isArray(message)) return message
  return []
}

export function textOf(message) {
  return blocksOf(message).filter((b) => b?.type === 'text').map((b) => b.text ?? '').join('')
}

export function attachmentsOf(message) {
  return blocksOf(message)
    .filter((b) => b?.type === 'image' || b?.type === 'file')
    .map((b) => ({ kind: b.type, ref: b.attachment }))
    .filter((item) => item.ref !== undefined)
}

/**
 * Fail-closed validation: never silently downgrade unsupported multimodal content.
 * @param {unknown} message canonical UserMessage or string
 * @param {{ capabilities?: object, driverId?: string }} [options]
 */
export function validateCanonicalInput(message, options = {}) {
  const caps = options.capabilities
  const blocks = blocksOf(message)
  if (blocks.length === 0) {
    throw new DriverCapabilityUnsupportedError('Input must contain at least one ContentBlock', {
      details: { driverId: options.driverId },
    })
  }
  const mediaTypes = caps?.input?.mediaTypes ?? DEFAULT_IMAGE_MEDIA_TYPES
  for (const block of blocks) {
    if (block?.type === 'text') {
      if (typeof block.text !== 'string') {
        throw new TypeError('Text ContentBlock requires string text')
      }
      continue
    }
    if (block?.type === 'image') {
      if (caps && caps.input?.images !== true) {
        throw new DriverCapabilityUnsupportedError('Driver does not support image input', {
          details: { driverId: options.driverId, blockType: 'image' },
        })
      }
      const ref = block.attachment
      if (!ref?.attachmentId || (ref.mediaType && !mediaTypes.includes(ref.mediaType))) {
        throw new DriverCapabilityUnsupportedError('Image attachment is invalid or unsupported', {
          details: { driverId: options.driverId, mediaType: ref?.mediaType },
        })
      }
      continue
    }
    if (block?.type === 'file') {
      if (caps && caps.input?.attachments !== true) {
        throw new DriverCapabilityUnsupportedError('Driver does not support file input', {
          details: { driverId: options.driverId, blockType: 'file' },
        })
      }
      if (!block.attachment?.attachmentId) {
        throw new DriverCapabilityUnsupportedError('File attachment is missing attachmentId', {
          details: { driverId: options.driverId },
        })
      }
      continue
    }
    throw new DriverCapabilityUnsupportedError('Unsupported ContentBlock type: ' + String(block?.type), {
      details: { driverId: options.driverId, blockType: block?.type },
    })
  }
  return { blocks, text: textOf(message), attachments: attachmentsOf(message) }
}

/** Read durable attachment bytes through DSH ctx.attachments when available. */
export async function readAttachmentBytes(ctx, ref, signal) {
  // Use Cordis' unchecked service accessor first: this plugin does not inject
  // `attachments`, and in the real DSH host reading `ctx.attachments` through
  // the context proxy throws "cannot get property ... without inject". Plain
  // test doubles without get() still use the direct property.
  let service
  if (typeof ctx?.get === 'function') {
    try { service = ctx.get('attachments') } catch { service = undefined }
  }
  if (service === undefined) service = ctx?.attachments
  if (service === undefined) {
    throw new DriverCapabilityUnsupportedError('Host attachment service is unavailable')
  }
  if (typeof service.readImage === 'function' && ref.mediaType) {
    return service.readImage(ref, signal)
  }
  if (typeof service.readFile === 'function') {
    return service.readFile(ref, signal)
  }
  throw new DriverCapabilityUnsupportedError('Host attachment service has no read method')
}
