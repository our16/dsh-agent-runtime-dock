/**
 * Resolve DSH 0.3 packages in both test hosts and real DSH profiles.
 *
 * A real DSH profile's plugin loader exposes only a subset of `@deepseek-ai/*`
 * packages as bare specifiers to out-of-tree plugins (dsh-agent-loop, dsh-llm,
 * dsh-session-store). Sibling packages such as dsh-agent and dsh-scope live in
 * the same `node_modules/@deepseek-ai` directory as dsh-agent-loop inside the
 * app.asar, so resolving them relative to dsh-agent-loop's exact URL loads the
 * same module instances DSH itself uses (critical for scope symbols).
 */

const ANCHOR = '@deepseek-ai/dsh-agent-loop'
const cache = new Map()

export async function importDshPackage(name) {
  const specifier = '@deepseek-ai/' + name
  if (cache.has(specifier)) return cache.get(specifier)
  let mod
  try {
    mod = await import(specifier)
  } catch (error) {
    if (error?.code !== 'ERR_MODULE_NOT_FOUND') throw error
    const anchorUrl = import.meta.resolve(ANCHOR)
    const sibling = new URL('../../' + name + '/lib/index.js', anchorUrl)
    mod = await import(sibling.href)
  }
  cache.set(specifier, mod)
  return mod
}