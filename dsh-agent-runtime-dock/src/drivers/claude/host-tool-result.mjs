/**
 * M4-L2.1 Claude Host Tool result projection (v1: text-only).
 *
 * Maps a DSH ToolExecutionResult to an MCP CallToolResult without exposing the
 * internal DSH `value`/`meta`. Non-text ContentBlocks are never silently
 * dropped: each is replaced by an explicit diagnostic text and the MCP result
 * becomes an error. DSH business failures keep their error name/code/message as
 * visible text. Error text is redacted before it reaches logs or the model.
 */

import { redactClaudeText } from './errors.mjs'

function safeBlockType(block) {
  return typeof block?.type === 'string' && block.type.length > 0 ? block.type : 'unknown'
}

function safeErrorText(value, max = 1000) {
  return redactClaudeText(String(value ?? '')).slice(0, max)
}

/**
 * @param {object} dshResult ToolExecutionResult from ctx.tools.execute()
 * @returns {{ callToolResult: { content: Array<object>, isError: boolean }, diagnostics: object }}
 */
export function projectClaudeHostToolResult(dshResult) {
  if (dshResult === null || typeof dshResult !== 'object' || Array.isArray(dshResult)) {
    return {
      callToolResult: {
        content: [{ type: 'text', text: '[Host Tool Bridge] invalid DSH tool result' }],
        isError: true,
      },
      diagnostics: {
        sourceIsError: false,
        mappedIsError: true,
        errorCode: null,
        errorName: null,
        errorMessage: 'invalid DSH tool result',
        contentKinds: [],
        unsupportedContent: [],
        textBlocks: 1,
      },
    }
  }
  const blocks = Array.isArray(dshResult.content) ? dshResult.content : []
  const content = []
  const unsupportedContent = []
  for (const block of blocks) {
    if (block?.type === 'text' && typeof block.text === 'string') {
      content.push({ type: 'text', text: block.text })
      continue
    }
    const type = safeBlockType(block)
    unsupportedContent.push(type)
    content.push({
      type: 'text',
      text: '[Host Tool result: ' + type + ' content is not supported in v1 (text-only); this block was not delivered.]',
    })
  }

  const sourceIsError = dshResult.isError === true
  const error = dshResult.error !== null && typeof dshResult.error === 'object' && !Array.isArray(dshResult.error)
    ? dshResult.error
    : undefined
  const errorInfo = error?.info !== null && typeof error?.info === 'object' && !Array.isArray(error?.info)
    ? error.info
    : undefined
  const errorName = typeof errorInfo?.name === 'string' && errorInfo.name.length > 0 ? errorInfo.name : undefined
  const errorCode = typeof errorInfo?.code === 'string' && errorInfo.code.length > 0 ? errorInfo.code : undefined
  const rawErrorMessage = typeof error?.message === 'string'
    ? error.message
    : typeof dshResult.error === 'string'
      ? dshResult.error
      : undefined

  let isError = sourceIsError
  if (sourceIsError) {
    const label = [errorName, errorCode].filter((part) => typeof part === 'string' && part.length > 0).join('/') || 'TOOL_ERROR'
    const detail = rawErrorMessage === undefined || rawErrorMessage.length === 0
      ? 'host tool failed'
      : safeErrorText(rawErrorMessage)
    content.push({ type: 'text', text: '[Host Tool error ' + label + '] ' + detail })
  }
  if (unsupportedContent.length > 0) {
    isError = true
    const types = [...new Set(unsupportedContent)].join(', ')
    content.push({
      type: 'text',
      text: '[Host Tool Bridge v1 is text-only: ' + unsupportedContent.length
        + ' unsupported content block(s) (' + types + ') were not delivered.]',
    })
  }

  return {
    callToolResult: { content, isError },
    diagnostics: {
      sourceIsError,
      mappedIsError: isError,
      errorCode: errorCode ?? null,
      errorName: errorName ?? null,
      errorMessage: rawErrorMessage === undefined ? null : safeErrorText(rawErrorMessage),
      contentKinds: blocks.map((block) => safeBlockType(block)),
      unsupportedContent,
      textBlocks: content.filter((block) => block.type === 'text').length,
    },
  }
}
