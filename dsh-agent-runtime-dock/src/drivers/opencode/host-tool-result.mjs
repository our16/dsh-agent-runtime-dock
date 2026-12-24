/**
 * M3-B2.3.3 Host Tool result projection (v1: text-only).
 *
 * Maps a DSH ToolExecutionResult to an MCP CallToolResult without exposing
 * the internal DSH `value`. Non-text ContentBlocks are never silently dropped:
 * each is replaced by an explicit diagnostic and the MCP result is an error.
 * DSH business failures keep their error type/message as visible text.
 */

function safeBlockType(block) { return typeof block?.type === 'string' ? block.type : 'unknown' }

/**
 * @param {object} dshResult ToolExecutionResult from ctx.tools.execute()
 * @returns {{ mcp: {content: Array<object>, isError: boolean}, diagnostics: object }}
 */
export function projectHostToolResult(dshResult) {
  if (dshResult === null || typeof dshResult !== 'object') throw new TypeError('host tool result must be an object')
  const blocks = Array.isArray(dshResult.content) ? dshResult.content : []
  const content = []
  const unsupportedContent = []
  for (const block of blocks) {
    if (block?.type === 'text' && typeof block.text === 'string') { content.push({ type: 'text', text: block.text }); continue }
    const type = safeBlockType(block)
    unsupportedContent.push(type)
    content.push({ type: 'text', text: '[Host Tool result: ' + type + ' content is not supported in v1 (text-only); this block was not delivered.]' })
  }
  const sourceIsError = dshResult.isError === true
  const error = dshResult.error !== null && typeof dshResult.error === 'object' ? dshResult.error : undefined
  const errorInfo = error?.info !== null && typeof error?.info === 'object' ? error.info : undefined
  const errorName = typeof errorInfo?.name === 'string' ? errorInfo.name : undefined
  const errorCode = typeof errorInfo?.code === 'string' ? errorInfo.code : undefined
  const errorMessage = typeof error?.message === 'string' ? error.message : typeof error === 'string' ? error : undefined
  let isError = sourceIsError
  if (sourceIsError) {
    const label = [errorName, errorCode].filter((part) => typeof part === 'string' && part.length > 0).join('/') || 'TOOL_ERROR'
    const detail = errorMessage ?? 'host tool failed'
    content.push({ type: 'text', text: '[Host Tool error ' + label + '] ' + detail })
  }
  if (unsupportedContent.length > 0) {
    isError = true
    content.push({ type: 'text', text: '[Host Tool Bridge v1 is text-only: ' + unsupportedContent.length + ' unsupported content block(s) (' + [...new Set(unsupportedContent)].join(', ') + ') were not delivered.]' })
  }
  return {
    mcp: { content, isError },
    diagnostics: {
      sourceIsError,
      mappedIsError: isError,
      errorCode: errorCode ?? null,
      errorName: errorName ?? null,
      errorMessage: errorMessage === undefined ? null : errorMessage.slice(0, 1000),
      contentKinds: blocks.map((block) => safeBlockType(block)),
      unsupportedContent,
      textBlocks: content.filter((b) => b.type === 'text').length,
    },
  }
}
