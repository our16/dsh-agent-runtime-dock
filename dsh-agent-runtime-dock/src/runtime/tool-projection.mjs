/**
 * Shared projection helpers for Claude / OpenCode tool-call cards.
 *
 * Both drivers expose native tool activity as DSH `tool/call` + `tool/result`
 * events whose assistant-message `tool-call` blocks use identical ids, names
 * and JSON argument text. Keeping the serialization/result formatting here
 * prevents the two event adapters from drifting apart.
 */

export function stringifyToolArguments(value) {
  try {
    const encoded = JSON.stringify(value === undefined ? {} : value)
    if (typeof encoded === 'string') return encoded
  } catch { /* non-JSON arguments are represented as an empty object */ }
  return '{}'
}

/**
 * Normalize one canonical tool.completed/tool.failed payload into the text
 * that is stored in the DSH tool/result message. Non-text blocks remain
 * visible as explicit placeholders instead of being silently dropped.
 */
export function projectToolResult(payload, isError) {
  let text = ''
  if (Array.isArray(payload?.content)) {
    text = payload.content.map((block) => typeof block?.text === 'string'
      ? block.text
      : (typeof block?.type === 'string' ? '[' + block.type + ']' : JSON.stringify(block))).join('')
  } else if (typeof payload?.content === 'string') {
    text = payload.content
  }
  if (text.length === 0 && isError) {
    const message = typeof payload?.error === 'string' ? payload.error : payload?.error?.message
    if (typeof message === 'string') text = message
  }
  return {
    isError: isError === true,
    text: text.length > 0 ? text : (isError === true ? 'Tool failed' : 'Tool completed'),
  }
}
