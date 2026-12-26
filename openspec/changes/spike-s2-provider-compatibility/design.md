## Context

RFC `docs/09-1.2-session-runtime-migration-rfc.md` is Approved (2026-12-26) and was revised for
this round (§7.3 request-view contracts; §15 gate re-sequencing). S1 (`s1-native-history-restore`)
provided the real-DSH restore host, pure `inspectAndAdapt` adapter prototype, public `llm/stream`
re-dispatch seam finding (`AVAILABLE`, with exact-model/config preparation trade-off), fixtures,
and safety harness. S1's two real provider smoke cases are `BLOCKED (credential unavailable)` and
are formally accepted as CONDITIONAL; this round does not retry them and does not read production
profiles/DB/credentials.

Relevant S1 findings:

- Public seam: `ctx.on('llm/stream', (options, next) => ...)`; LOOP requests are deep-frozen and
  marked (`isAgentLoopRequest(options) === true`). Re-dispatch through public
  `ctx.llm.stream(newUnmarkedRequest)` re-enters the waterfall unmarked and reaches the provider.
- Adapter rule: known target tool pairs stay native; foreign/orphan/unknown tool pairs downgrade
  to historical text blocks; downgraded tool results become `user`-role text (not `tool`) to avoid
  provider `INVALID_REQUEST`; reasoning/thinking stripped; unknown blocks → visible text placeholder.
- Official DeepSeek adapter: `dsh-llm-deepseek/src/serialize.ts` rejects unknown content
  (`UNSUPPORTED_CONTENT`), unmatched tool_result / unresolved tool calls (`INVALID_REQUEST`), and
  emits `thinking` blocks from `reasoning`; `adapter.ts` POSTs JSON to
  `<baseURL>/v1/messages` and parses SSE (`translate.ts` / `sse.ts`).

## Goals / Non-Goals

**Goals:**

- Lock the Request View vs Native Session History contract in RFC/OpenSpec before code.
- Build a hardened S2 request seam that reuses S1 adapter rules read-only and enforces:
  per-request fresh view, frozen outer request, per-session filter, no recursion, call-config
  parity, fail-closed on init/run errors or invalid adapter output.
- Verify provider legality of adapted requests end-to-end through the official DeepSeek adapter's
  real serializer and HTTP/SSE path, using an isolated local Messages endpoint (no network, no
  real credential).
- Verify edge cases (tool pairing, downgrade, reasoning exclusion, unknown block, malformed/empty
  message, orphan call/result, consecutive calls) at both adapter and provider-wire levels.
- Verify Request View does not pollute DSH persisted history or `deriveMessages()`.
- Verify per-session isolation and outer/inner config consistency in a real DSH host.
- Run real provider smoke only with explicit ephemeral `S2_REAL_SMOKE_API_KEY`; else BLOCKED.
- Deliver S2 report with explicit PASS/FAIL/BLOCKED matrix and next-stage conclusion.

**Non-Goals:**

- No production `src/` implementation (no `HistoricalMessageCompatibilityAdapter` in production, no
  Native Driver integration) — that is S4 Native Integration.
- No S3 Request Lifecycle full matrix (cancellation, provider timeout, duplicate request/idempotency
  under stress) — only the S2 boundary invariants are checked here.
- No S2-H external handoff injection (`canPrepareSession`, packet serialization, pending/consumed).
- No S4-T transaction fault injection, no binding commit, no Phase 1.
- No official DSH package modification, monkey patch, or persistence change; no new dependencies.
- No reading production profile/DB/credentials; no production session data.

## Decisions

### D-1: Request View isolation contract

- The adapter is a pure function over `options.messages` (deep clone output); it must not mutate
  input, the frozen outer request, or the DSH session.
- The seam constructs a **new** frozen request object `{ ...options, messages: adaptedMessages }`
  per request; it never writes to DSH persistence, `request/header`, or surface events.
- `deriveMessages()` and snapshot events before/after must satisfy append-only with an unchanged
  prefix; adapted text (call wrappers, placeholders, unknown block text) must not appear in the
  persisted event log or new `request/header`/`user/message` content.

### D-2: Hardened fail-closed seam (reusing S1 adapter rules)

S2 module `request-seam-s2.mjs` imports `inspectAndAdapt` read-only from the S1 experiment (no S1
edits) and wraps it with a `HardenedAdapter` factory:

- initialization (`initialize(targetProfile)`) validates profile and freezes a copy; any throw
  puts the seam in `failed` state;
- a failed seam **still registers** its `llm/stream` listener; for the target session's loop
  request it throws an error with `code:'HANDOFF_HISTORY_INCOMPATIBLE'` instead of calling
  `next()` (never bypasses to raw history);
- on each loop request for the target session: call adapter in `try/catch`; validate result shape
  (`{ messages: array, stats: object }`); any throw/invalid shape → record error, throw
  `HANDOFF_HISTORY_INCOMPATIBLE`; provider call count remains 0;
- non-target or unmarked requests call `next()` untouched; an `inDispatch` flag + unmarked re-entry
  guard prevents recursion;
- before re-dispatch assert non-message call config equals the outer request's config
  (`provider/model/sessionId/system/tools` + serialized remaining options); attach
  `provider/model/sessionId` unchanged; only `messages` differs;
- state records safe metadata only (digests, counts, stats, error codes; no message text).

`evaluateRequestPreparation({ messages, targetProfile, seamAvailable, seamReady, adapter })` gives
the contract-level decision: fast path passes with `seamRequired:false`; incompatible history
requires an available, ready seam; otherwise `{ allowed:false, code:'HANDOFF_HISTORY_INCOMPATIBLE' }`.

### D-3: Official provider legality via isolated local Messages endpoint

- Start a local `node:http` server on `127.0.0.1:0` (loopback only, per-case lifecycle, closed in
  `finally`) that emulates `POST /v1/messages` for the official DeepSeek adapter.
- Configure `DeepSeekAdapter` with `baseURL = http://127.0.0.1:<port>`, a synthetic local-only key
  (`s2-local-mock-key`, never a credential, never persisted), and `adapterRoutes:
  ['deepseek-official']`.
- The endpoint independently validates the received wire JSON: `model`/`stream`; roles; allowed
  wire block types (`text`, `tool_use`, `tool_result`; no `thinking`, no unknown); `tool_use` input
  object; unique tool-use ids; each assistant tool_use batch immediately followed by matching
  tool_result in the next user message, no orphan tool_result, no unresolved calls; no empty
  invalid blocks; records body digest/counts/block summary only.
- On valid body: return valid Anthropic-style SSE frames (`message_start`,
  `content_block_start`, `content_block_delta`, `content_block_stop`, `message_delta` with
  `end_turn`, `message_stop`) that `translate.ts` accepts. On invalid body: return HTTP 400
  `invalid_request_error`, which the real adapter maps to `LlmError('INVALID_REQUEST')` → failing
  case, never silently accepted.
- Real-host cases use `createRestoreHost({ createAdapter })` with this adapter so the real DSH
  Native loop + public seam + official adapter serialize/send/receive through the local endpoint.
- Direct provider-compatibility probes call `ctx.llm.stream` (unmarked, no seam) with already
  adapted message lists for edge-case matrices that cannot pass DSH's durable surface validation
  (orphans/malformed).

### D-4: Fixtures

- Reuse S1 fixtures read-only (`allS1FixtureCases`: claude/opencode/mixed/legacy/complex) for real
  host cases.
- Add S2 `targetToolFixture()` derived from the S1 Claude fixture with the tool call retargeted to
  target tool `s1_marker_tool` (paired call/result) to prove native pair preservation through the
  provider wire.
- Edge-case message arrays constructed in memory (pure) for orphans, consecutive calls, malformed
  messages, empty messages, reasoning-only assistant messages, non-JSON arguments, unknown blocks.

### D-5: Per-session isolation and config consistency cases

- Seed/restore two incompatible sessions (Claude and OpenCode) in one isolated host with separate
  hardened seams/profiles; run a turn on each sequentially; assert each seam observed/adapted only
  its own session, each provider request contains only its own session's history, and no
  cross-session adaptation occurred.
- Add a non-target third session (or second session before its seam exists) and assert it passes
  through untouched (`next()` only, zero adaptations for it).
- Compare outer loop request config digest vs adapted request config digest vs provider-observed
  `provider/model/sessionId/tools` and assert equality except `messages`; assert `isAgentLoopRequest`
  outer true / adapted false; observer sees exactly two stream events per loop request.

### D-6: Real provider smoke (honest gate)

- Environment variable only: `S2_REAL_SMOKE_API_KEY` (+ optional `S2_REAL_SMOKE_BASE_URL`,
  `S2_REAL_SMOKE_MODEL`). Never read `~/.dsh`, DSH profiles, databases, ambient provider keys, or
  S1 credentials.
- When unset: return `BLOCKED (credential unavailable)` with `realProviderRequests:0`,
  `credentialProvided:false`, `productionCredentialsRead:false`; overall gate `CONDITIONAL`.
- When set: use isolated temp host, official `DeepSeekAdapter` with ephemeral in-memory key,
  hardened seam, complex/Claude/OpenCode fixture; send a new turn asking the model to recall the
  fixture fact without tools; assert reply references the fact and turn completes; evidence records
  provider/model/baseURL host, request/response counts, reply digest/length, token usage (if
  available), and temp cleanup — never the key or raw history text. Cost: recorded as token usage
  when provider reports it; no fabricated currency amount.

### D-7: Evidence and safety

- Every case uses shared `createIsolatedDshHome`, `assertLogAppendOnly`,
  `assertNoSecretsOrHistory`, `assertNoProductionTouch`.
- S2 `production-guard.mjs` digests production `src/**` + `client.js` and expanded official DSH
  read-only seam files (agent loop, llm stream/call-config, session surface/store, DeepSeek
  adapter/serialize/translate/transport/sse/messages-api) before/after; scans production for
  experiment references and package exports.
- Summary JSON under `experiments/1.2/s2-provider-compatibility/logs/` (gitignored) contains only
  digests/stats/IDs; final canary scan gate over the whole summary.
- Runner computes overall `PASS` only when zero FAIL, zero BLOCKED, all gates PASS; `CONDITIONAL`
  when only credential BLOCKED; `FAIL` otherwise; exit 0 only for PASS/CONDITIONAL.

### D-8: Documentation-first sequencing

- Revise RFC §7.3/§15, execution plan, spike README and add this OpenSpec change before writing
  experiment code; no production code edits at any point.

## Risks / Trade-offs

- **Re-dispatch trade-off**: same as S1 — public `llm/stream` short-circuit + `ctx.llm.stream()`
  re-dispatch re-runs adapter preparation; S2 asserts config parity and no recursion; S3 owns
  lifecycle (cancel/timeout/duplicate) verification.
- **Local mock endpoint fidelity**: validates wire legality and Anthropic-style SSE shape accepted
  by the official translator; a real provider could still enforce undocumented soft limits. Real
  smoke remains the only evidence for actual model behavior and is BLOCKED without credentials.
- **DSH persistence validation**: orphan/malformed messages cannot be persisted in fixtures;
  covered via pure adapter + direct provider wire probes; noted in report.
- **Fixture shapes**: S1 fixtures are synthetic approximations of 1.1.0 external driver output;
  unchanged from S1; no new drift introduced.
- **Environment**: Node/DSH package availability checked via `hasDshPackages()`; if unavailable,
  cases report BLOCKED, never fake PASS.

## Acceptance

See `specs/runtime-migration-s2-provider-compatibility/spec.md` and `tasks.md`.
