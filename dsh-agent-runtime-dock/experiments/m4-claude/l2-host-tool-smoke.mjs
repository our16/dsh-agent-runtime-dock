/**
 * M4-L2.1 P4 real Claude Host Tool smoke.
 *
 * Executes ONE real Claude Agent SDK query (official 0.3.358 / Claude Code
 * 2.1.358, no injected fake SDK) through the real DSH 0.3 host and plugin:
 *
 *   Claude model -> SDK query -> in-process MCP server
 *     -> mcp__dsh__host_ping -> DSH ctx.tools.execute -> host_ping
 *     -> MCP CallToolResult -> Claude final response
 *
 * Safety constraints:
 *   - single Session, single DSH turn, single tool definition (host_ping);
 *   - built-in Claude tools disabled for this smoke via `tools: []`;
 *   - host_ping has no pre-execute ask and does not touch DSH approval policy;
 *   - host_ping body refuses a second invocation;
 *   - bounded execution timeout and wall clock;
 *   - local ANTHROPIC_* env values (if present in ~/.claude/settings.json) are
 *     forwarded to the SDK child only, never logged or written to evidence.
 *
 * Run: node experiments/m4-claude/l2-host-tool-smoke.mjs
 * Evidence is written to experiments/m4-claude/logs/l2-host-tool-smoke.json
 * (ignored by git).
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { hasDshPackages, registerDshResolver } from '../../test-support/dsh.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const LOGS = path.join(HERE, 'logs')
fs.mkdirSync(LOGS, { recursive: true })
const EVIDENCE_PATH = path.join(LOGS, 'l2-host-tool-smoke.json')

const sleep = (ms) => new Promise((resolve) => { const timer = setTimeout(resolve, ms); timer.unref?.(); })
const redact = (value) => String(value ?? '')
  .replace(/\b(sk-[A-Za-z0-9_-]{8,}|Bearer\s+[A-Za-z0-9._~+/=-]{12,})\b/g, '[REDACTED]')
  .replace(/\b(oauth_token|access_token|refresh_token|api[_-]?key)\s*[:=]\s*\S+/gi, '$1=[REDACTED]')
  .slice(0, 4000)

const EXPECTED_TOOL = 'host_ping'
const EXPECTED_WIRE = 'mcp__dsh__host_ping'
const PING_TEXT = 'M4-L2.1-SMOKE'
const EXPECTED_RESULT = 'HOST_PING_OK:' + PING_TEXT
const PROMPT = [
  `Call the DSH host tool "${EXPECTED_WIRE}" exactly once with input {"text":"${PING_TEXT}"}.`,
  'Do not answer without calling that tool. Do not call any other tool.',
  'After receiving the tool result, return the exact result text and nothing else.',
].join('\n')

function classifyFailure(message) {
  const text = String(message ?? '')
  if (/authentication|not logged in|login|unauthorized|\b401\b|api key|invalid x-api-key/i.test(text)) return 'BLOCKED_AUTH'
  if (/credit|billing|quota|rate.?limit|usage limit|\b429\b/i.test(text)) return 'BLOCKED_COST'
  return 'FAIL'
}

function withTimeout(promise, ms, message) {
  let timer
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms)
      timer.unref?.()
    }),
  ]).finally(() => { clearTimeout(timer) })
}

function safeJsonParse(text) {
  if (typeof text !== 'string' || text.length === 0) return undefined
  try { return JSON.parse(text) } catch { return undefined }
}

const evidence = {
  kind: 'm4-claude-l2-host-tool-real-smoke',
  at: new Date().toISOString(),
  sdk: '@anthropic-ai/claude-agent-sdk@0.3.358',
  runtimeKind: 'claude-code',
  fakeSdkInjected: false,
  status: 'RUNNING',
  prompt: PROMPT,
  expected: {
    wireName: EXPECTED_WIRE,
    resultText: EXPECTED_RESULT,
    toolExecutionCount: 1,
    approvalEvents: 0,
  },
}

if (!hasDshPackages()) {
  evidence.status = 'BLOCKED'
  evidence.reason = 'DSH 0.3.0-rc.5 packages are not available on this machine'
  fs.writeFileSync(EVIDENCE_PATH, JSON.stringify(evidence, null, 2))
  console.error('BLOCKED: ' + evidence.reason)
  process.exitCode = 2
} else {
  registerDshResolver()
  const { createTestHost } = await import('../../test-support/l1-host.mjs')
  const dshTools = await import('@deepseek-ai/dsh-tools')

  let host
  let handle
  let unregisterPing
  const startedAt = Date.now()
  const hostPingExecutions = []
  const dshToolsResults = []
  const canUseToolCalls = []
  let canUseToolTriggered = false

  try {
    // This machine's Claude Code login lives in ~/.claude/settings.json env
    // (ANTHROPIC_* relay values), not a credentials file. Forward only to the
    // SDK child process; never log values, argv or evidence.
    const settingsFile = path.join(os.homedir(), '.claude', 'settings.json')
    const localAuthEnv = {}
    if (fs.existsSync(settingsFile)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(settingsFile, 'utf8'))
        for (const [key, value] of Object.entries(parsed?.env ?? {})) {
          if (/^ANTHROPIC_/.test(key) && typeof value === 'string' && value.length > 0) localAuthEnv[key] = value
        }
      } catch { /* report auth source only; no values */ }
    }
    evidence.authSource = Object.keys(localAuthEnv).length > 0
      ? 'local Claude Code settings env (ANTHROPIC_* forwarded to SDK child; values not logged)'
      : 'no local ANTHROPIC_* settings env found'

    host = await createTestHost()

    const pingTool = dshTools.defineTool({
      name: EXPECTED_TOOL,
      description: 'DSH host ping tool for the M4-L2.1 smoke. Call exactly once. Returns HOST_PING_OK:<text>.',
      parameters: {
        text: { type: 'string', required: true, description: 'smoke text to echo back' },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (args, value) => [{ type: 'text', text: String(value?.reply ?? '') }],
      },
      execute: async (args, exec) => {
        const execution = {
          callId: exec.callId,
          argumentsMatched: args?.text === PING_TEXT,
          hasSignal: exec.signal instanceof AbortSignal,
          agent: exec.agent,
        }
        hostPingExecutions.push(execution)
        evidence.hostPingExecutionCount = hostPingExecutions.length
        if (hostPingExecutions.length > 1) {
          throw new Error('host_ping smoke allows exactly one tool execution')
        }
        return { reply: EXPECTED_RESULT }
      },
    })
    unregisterPing = host.ctx.tools.register(pingTool)

    const mounted = await host.mountPlugin({
      claude: {
        executionTimeoutMs: 60_000,
        queryOptions: {
          maxTurns: 4,
          // This smoke has exactly one tool candidate: the real in-process MCP
          // host_ping. Built-in Claude tools are disabled for this session only.
          tools: [],
          ...(Object.keys(localAuthEnv).length > 0 ? { env: { ...process.env, ...localAuthEnv } } : {}),
        },
      },
      management: {
        stateFile: path.join(host.root, 'runtimes.json'),
        autoDetectOnStart: false,
        console: { enabled: false },
      },
    })
    if (mounted.error !== undefined) throw mounted.error
    const dock = host.ctx.get('agentRuntimeDock')
    dock.selectDriver('sess-m4-l21-host-tool-smoke', 'claude')
    handle = await host.ctx.agents.create({
      sessionId: 'sess-m4-l21-host-tool-smoke',
      meta: { cwd: host.root },
      agentOptions: { provider: 'm1-ping', model: 'ping' },
    })
    evidence.driverId = handle.driverId
    evidence.linkRuntimeKind = handle.link?.runtimeKind
    evidence.sdkVersion = handle.link?.extra?.sdkVersion

    host.ctx.on('tools/result', (exec, result) => {
      if (exec.name !== EXPECTED_TOOL) return
      dshToolsResults.push({
        callId: exec.callId,
        isError: result.isError === true,
        contentTexts: Array.isArray(result.content)
          ? result.content.map((block) => block?.type === 'text' ? String(block.text ?? '') : '[' + String(block?.type ?? 'unknown') + ']')
          : [],
        agentMatchesFacade: exec.agent === handle.agent,
      })
    })

    // Observe whether the real SDK consults canUseTool for the host wire name.
    // Input/options are intentionally not recorded.
    const approvalBridge = handle.runtime.ctx.approvalBridge
    const originalCanUseTool = approvalBridge.canUseTool.bind(approvalBridge)
    approvalBridge.canUseTool = async (toolName, toolInput, options) => {
      canUseToolTriggered = true
      let result
      try {
        result = await originalCanUseTool(toolName, toolInput, options)
      } catch (error) {
        canUseToolCalls.push({ toolName: typeof toolName === 'string' ? redact(toolName) : '<non-string>', behavior: 'threw' })
        throw error
      }
      canUseToolCalls.push({
        toolName: typeof toolName === 'string' ? redact(toolName) : '<non-string>',
        behavior: result?.behavior === 'allow' ? 'allow' : result?.behavior === 'deny' ? 'deny' : 'unknown',
      })
      return result
    }

    handle.agent.followup(host.userMessage(PROMPT))
    await withTimeout(handle.agent.whenIdle(), 65_000, 'real host tool smoke exceeded 65s wall clock')
    evidence.elapsedMsToIdle = Date.now() - startedAt

    const events = handle.agent.session.snapshotEvents()
    const typeCounts = {}
    for (const event of events) typeCounts[event.type] = (typeCounts[event.type] ?? 0) + 1
    evidence.dshEventCounts = typeCounts

    const assistant = events.filter((event) => event.type === 'assistant/message')
    evidence.assistantTexts = assistant.map((event) => {
      const content = event.data?.message?.content
      return Array.isArray(content)
        ? content.map((block) => block?.text ?? '').join('')
        : String(content ?? '')
    })
    const transcript = evidence.assistantTexts.join('')
    evidence.finalResponse = redact(transcript)
    evidence.finalResponseContainsExpected = transcript.includes(EXPECTED_RESULT)

    const turnEnds = events.filter((event) => event.type === 'turn/end')
    evidence.turnEndReasons = turnEnds.map((event) => event.data?.reason)
    evidence.turnEndCount = turnEnds.length
    evidence.agentErrorCount = host.agentErrors.length
    evidence.agentErrors = host.agentErrors.map((error) => redact(error.message))

    const rawRecords = events.filter((event) => event.type === 'plugin:agent-driver/claude-raw')
    evidence.rawNativeTypes = [...new Set(rawRecords.map((event) => event.data?.type))]
    evidence.sawSystemInit = evidence.rawNativeTypes.includes('system.init')
    const initRecord = rawRecords.find((event) => event.data?.type === 'system.init')
    const initMessage = safeJsonParse(initRecord?.data?.data)
    if (initMessage !== undefined) {
      evidence.systemInit = {
        claude_code_version: typeof initMessage.claude_code_version === 'string' ? initMessage.claude_code_version : null,
        model: typeof initMessage.model === 'string' ? initMessage.model : null,
        permissionMode: typeof initMessage.permissionMode === 'string' ? initMessage.permissionMode : null,
        tools: Array.isArray(initMessage.tools) ? initMessage.tools.filter((name) => typeof name === 'string') : null,
        mcp_servers: Array.isArray(initMessage.mcp_servers)
          ? initMessage.mcp_servers.map((server) => ({
              name: typeof server?.name === 'string' ? server.name : null,
              status: typeof server?.status === 'string' ? server.status : null,
              source: typeof server?.source === 'string' ? server.source : null,
            }))
          : null,
      }
    }

    // Actual MCP result as observed by the SDK in the user tool_result frame;
    // the event adapter records it as plugin:agent-driver/claude-tool.
    const claudeToolRecords = events.filter((event) => event.type === 'plugin:agent-driver/claude-tool')
    const toolStarted = claudeToolRecords.filter((event) => event.data?.canonical === 'tool.started')
    const toolCompleted = claudeToolRecords.filter((event) => event.data?.canonical === 'tool.completed')
    const toolFailed = claudeToolRecords.filter((event) => event.data?.canonical === 'tool.failed')
    evidence.claudeToolProjection = {
      startedToolNames: toolStarted.map((event) => event.data?.payload?.toolName),
      completedCount: toolCompleted.length,
      failedCount: toolFailed.length,
      mcpResult: toolCompleted.length > 0
        ? {
            callId: toolCompleted[0].data?.payload?.callId,
            toolName: toolCompleted[0].data?.payload?.toolName,
            content: toolCompleted[0].data?.payload?.result,
          }
        : (toolFailed.length > 0
          ? {
              callId: toolFailed[0].data?.payload?.callId,
              toolName: toolFailed[0].data?.payload?.toolName,
              error: toolFailed[0].data?.payload?.error,
            }
          : null),
    }

    evidence.hostPingExecutions = hostPingExecutions.map((execution) => ({
      callId: execution.callId,
      argumentsMatched: execution.argumentsMatched === true,
      hasSignal: execution.hasSignal === true,
      agentMatchesFacade: execution.agent === handle.agent,
    }))
    evidence.hostPingExecutionCount = hostPingExecutions.length
    evidence.dshToolsResults = dshToolsResults.map((result) => ({
      callId: result.callId,
      isError: result.isError,
      contentTexts: result.contentTexts,
      agentMatchesFacade: result.agentMatchesFacade,
    }))
    evidence.approvalEvents = {
      asked: events.filter((event) => event.type === 'approval/asked').length,
      decided: events.filter((event) => event.type === 'approval/decided').length,
    }
    evidence.canUseTool = {
      triggered: canUseToolTriggered,
      callCount: canUseToolCalls.length,
      calls: canUseToolCalls,
    }
    evidence.persistedNativeToolEvents = {
      toolCall: events.filter((event) => event.type === 'tool/call').length,
      toolResult: events.filter((event) => event.type === 'tool/result').length,
    }

    const snapshot = handle.runtime.snapshot()
    evidence.observedVersion = snapshot.observedVersion
    evidence.observedModel = snapshot.observedModel
    evidence.sessionEstablished = handle.runtime.ctx.sessionEstablished === true
    evidence.nativeSessionIdPresent = typeof snapshot.nativeSessionId === 'string' && snapshot.nativeSessionId.length > 0
    evidence.canonicalTypes = handle.runtime.ctx.adapter.canonicalEvents.reduce((acc, event) => {
      acc[event.type] = (acc[event.type] ?? 0) + 1
      return acc
    }, {})

    const hostTools = snapshot.hostTools
    evidence.hostMcpToolsList = hostTools?.snapshot === undefined || hostTools?.snapshot === null
      ? null
      : {
          serverName: hostTools.snapshot.serverName,
          count: hostTools.snapshot.count,
          tools: hostTools.snapshot.tools,
          skipped: hostTools.snapshot.skipped,
          source: 'per-turn immutable snapshot registered into official createSdkMcpServer (in-process MCP)',
        }
    evidence.hostTools = {
      state: hostTools?.state ?? null,
      active: hostTools?.active ?? null,
      turn: hostTools?.turn ?? null,
      wirePrefix: hostTools?.wirePrefix ?? null,
      inFlight: hostTools?.inFlight ?? null,
      scheduler: hostTools?.scheduler ?? null,
      stats: hostTools?.stats ?? null,
      interactionsRecent: (hostTools?.interactions?.recent ?? []).map((record) => ({
        dshCallId: record.dshCallId,
        dshToolName: record.dshToolName,
        wireName: record.wireName,
        status: record.status,
        mappedIsError: record.mappedIsError,
        dshResultIsError: record.dshResultIsError,
        errorCode: record.errorCode ?? null,
        unsupportedContent: record.unsupportedContent ?? [],
      })),
      lastError: hostTools?.lastError ?? null,
    }

    // Cost is recorded only if the SDK result exposes a numeric figure.
    const lifecycle = events.filter((event) => event.type === 'plugin:agent-driver/claude-lifecycle')
    const turnLifecycle = lifecycle.find((event) => event.data?.kind === 'turn.completed')
    const cost = turnLifecycle?.data?.native?.raw?.total_cost_usd
    if (typeof cost === 'number' && Number.isFinite(cost)) evidence.reportedCostUsd = cost

    const completed = evidence.turnEndReasons.length === 1 && evidence.turnEndReasons[0]?.kind === 'completed'
    const resultText = evidence.dshToolsResults[0]?.contentTexts?.join('') ?? ''
    const mcpResultText = JSON.stringify(evidence.claudeToolProjection.mcpResult ?? '')
    const init = evidence.systemInit ?? {}
    const mcpServerConnected = Array.isArray(init.mcp_servers)
      && init.mcp_servers.some((server) => server.name === 'dsh' && server.status === 'connected')
    // system.init.tools lists every model-visible tool, including MCP tools;
    // with built-in tools disabled it must contain ONLY the host MCP tool.
    const initTools = Array.isArray(init.tools) ? init.tools : null
    const onlyHostToolAvailable = initTools !== null
      && initTools.length === 1
      && initTools[0] === EXPECTED_WIRE
    const hostToolDiscovered = evidence.hostMcpToolsList?.count === 1
      && evidence.hostMcpToolsList.tools?.some((tool) => tool.name === EXPECTED_TOOL && tool.wireName === EXPECTED_WIRE) === true
    const onlyHostToolStarted = toolStarted.length === 1
      && toolStarted[0]?.data?.payload?.toolName === EXPECTED_WIRE
      && toolFailed.length === 0
    const canUseToolOk = !canUseToolTriggered
      || (canUseToolCalls.length > 0
        && canUseToolCalls.every((call) => call.toolName === EXPECTED_WIRE && call.behavior === 'allow'))
    const checks = {
      driverOk: evidence.driverId === 'claude' && evidence.linkRuntimeKind === 'claude-code',
      sdkVersionOk: evidence.sdkVersion === '0.3.358',
      claudeCodeVersionOk: evidence.observedVersion === '2.1.358',
      sessionEstablished: evidence.sessionEstablished === true,
      systemInitSeen: evidence.sawSystemInit === true,
      mcpServerConnected,
      onlyHostToolAvailable,
      hostMcpToolDiscovered: hostToolDiscovered,
      toolExecutionOnce: hostPingExecutions.length === 1
        && hostPingExecutions[0].argumentsMatched === true
        && hostPingExecutions[0].agent === handle.agent,
      dshToolsResultOk: dshToolsResults.length === 1
        && dshToolsResults[0].isError === false
        && dshToolsResults[0].contentTexts.join('') === EXPECTED_RESULT
        && dshToolsResults[0].callId === hostPingExecutions[0]?.callId
        && dshToolsResults[0].agentMatchesFacade === true,
      mcpResultOk: toolCompleted.length === 1
        && mcpResultText.includes(EXPECTED_RESULT)
        && evidence.claudeToolProjection.mcpResult?.toolName === EXPECTED_WIRE,
      onlyHostToolStarted,
      approvalUnique: evidence.approvalEvents.asked === 0 && evidence.approvalEvents.decided === 0,
      canUseToolOk,
      noPersistedNativeToolDuplicates: evidence.persistedNativeToolEvents.toolCall === 0
        && evidence.persistedNativeToolEvents.toolResult === 0,
      finalResponseOk: evidence.finalResponseContainsExpected === true,
      turnEndOk: completed && evidence.agentErrorCount === 0,
      bridgeDisposedOk: evidence.hostTools.state === 'disposed'
        && evidence.hostTools.active === false
        && evidence.hostTools.inFlight === 0
        && evidence.hostTools.scheduler?.running === 0
        && evidence.hostTools.scheduler?.queued === 0
        && evidence.hostTools.stats?.callsReceived === 1
        && evidence.hostTools.stats?.callsCompleted === 1
        && evidence.hostTools.stats?.callsErrored === 0
        && evidence.hostTools.stats?.aborted === 0
        && evidence.hostTools.interactionsRecent.length === 1
        && evidence.hostTools.interactionsRecent[0].status === 'completed',
    }
    evidence.checks = checks
    const failedChecks = Object.entries(checks).filter(([, value]) => value !== true).map(([name]) => name)
    if (failedChecks.length === 0) {
      evidence.status = 'PASS'
    } else {
      evidence.status = classifyFailure(JSON.stringify({ errors: evidence.agentErrors, reasons: evidence.turnEndReasons }))
      evidence.reason = 'real host tool smoke checks failed: ' + failedChecks.join(', ')
      evidence.failedChecks = failedChecks
    }

    const runtime = handle.runtime
    await handle.dispose()
    await sleep(80)
    evidence.disposed = {
      contextDisposed: runtime.ctx.disposed === true,
      sdkClientClosed: runtime.ctx.sdkClient.closed === true,
      activeQueries: runtime.ctx.sdkClient.activeQueries.size,
      activeSessions: dock.getDriver('claude').inspect().activeSessions,
      approvalActive: runtime.ctx.approvalBridge.snapshot().active.length,
      approvalInFlight: runtime.ctx.approvalBridge.snapshot().inFlight,
      hostPingExecutionCountAfterDispose: hostPingExecutions.length,
      hostToolsState: runtime.snapshot().hostTools?.state ?? null,
      hostToolsInFlight: runtime.snapshot().hostTools?.inFlight ?? null,
    }
    const disposeOk = evidence.disposed.contextDisposed === true
      && evidence.disposed.sdkClientClosed === true
      && evidence.disposed.activeQueries === 0
      && evidence.disposed.activeSessions === 0
      && evidence.disposed.approvalActive === 0
      && evidence.disposed.approvalInFlight === 0
      && evidence.disposed.hostPingExecutionCountAfterDispose === 1
      && evidence.disposed.hostToolsState === 'disposed'
      && evidence.disposed.hostToolsInFlight === 0
    evidence.checks.disposeCleanupOk = disposeOk
    if (evidence.status === 'PASS' && !disposeOk) {
      evidence.status = 'FAIL'
      evidence.reason = 'dispose left residual resources'
      evidence.failedChecks = ['disposeCleanupOk']
    }
  } catch (error) {
    const message = redact(error?.message ?? error)
    evidence.status = classifyFailure(message)
    evidence.reason = message
    evidence.errorName = error?.name
    evidence.hostPingExecutionCount = hostPingExecutions.length
    evidence.canUseTool = { triggered: canUseToolTriggered, callCount: canUseToolCalls.length, calls: canUseToolCalls }
    evidence.approvalEventCount = {
      asked: handle?.agent?.session?.snapshotEvents?.().filter((event) => event.type === 'approval/asked').length ?? null,
      decided: handle?.agent?.session?.snapshotEvents?.().filter((event) => event.type === 'approval/decided').length ?? null,
    }
    try {
      const snap = handle?.runtime?.snapshot?.()
      evidence.hostToolsAtFailure = snap?.hostTools === undefined
        ? null
        : {
            state: snap.hostTools?.state ?? null,
            active: snap.hostTools?.active ?? null,
            inFlight: snap.hostTools?.inFlight ?? null,
            scheduler: snap.hostTools?.scheduler ?? null,
            stats: snap.hostTools?.stats ?? null,
          }
    } catch { /* contained */ }
  } finally {
    try { unregisterPing?.() } catch { /* ignore */ }
    try { await handle?.dispose?.() } catch { /* ignore */ }
    try { await host?.dispose?.() } catch { /* ignore */ }
    evidence.totalElapsedMs = Date.now() - startedAt
    fs.writeFileSync(EVIDENCE_PATH, JSON.stringify(evidence, null, 2))
    console.log(JSON.stringify(evidence, null, 2))
    if (evidence.status !== 'PASS') process.exitCode = 1
  }
}
