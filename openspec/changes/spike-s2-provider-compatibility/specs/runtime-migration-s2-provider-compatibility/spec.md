## ADDED Requirements

### Requirement: Provider Request View is independent from Native Session History
The S2 experiment SHALL treat the DSH Native Session History (`deriveMessages()`/surface/session log) as read-only and SHALL generate a fresh in-memory Provider Request View per model request without modifying the history, the frozen loop request, or persisted DSH records.

#### Scenario: Original history remains append-only and unchanged
- **WHEN** a restored session with incompatible historical tools/reasoning/unknown blocks completes a new turn through the request-view seam
- **THEN** the pre-turn persisted event prefix SHALL be structurally identical after the turn, the log SHALL be append-only, and `deriveMessages()` SHALL still return the original durable view

#### Scenario: Adapted text never lands in DSH logs
- **WHEN** the adapter converts external tool calls/results or unknown blocks into request-view text
- **THEN** that adapted text, its placeholders, and the adapted request digest SHALL NOT appear in persisted DSH events, `request/header`, `user/message`, or `deriveMessages()`

#### Scenario: Outer frozen loop request is not mutated
- **WHEN** the seam intercepts a LOOP-built request
- **THEN** the outer request SHALL remain frozen with the same message digest before and after adaptation, and the provider SHALL receive a new unmarked request object

### Requirement: Provider legality is verified through the official provider serialization path
The S2 experiment SHALL verify adapted requests through the official `@deepseek-ai/dsh-llm-deepseek` `DeepSeekAdapter` (real request serialization and SSE translation) against an isolated loopback Messages endpoint, and SHALL treat provider rejection (`INVALID_REQUEST`/`UNSUPPORTED_CONTENT`) as a failed case.

#### Scenario: Real host continuation is accepted
- **WHEN** a Claude, OpenCode, mixed or complex history is restored on the real DSH host and a new turn is sent through the hardened seam and official adapter to the local endpoint
- **THEN** the endpoint SHALL receive a valid wire request, return valid SSE events, the turn SHALL complete, and the reply SHALL be appended normally

#### Scenario: Wire request is validated independently
- **WHEN** the local endpoint receives a Messages request
- **THEN** it SHALL reject any wire body containing unknown block types, `thinking` blocks, orphan or unresolved `tool_result`, duplicate `tool_use` ids, non-object tool input, or invalid roles, and record only digests/counts

### Requirement: Tool call and result pairing and downgrade are deterministic and provider-legal
The S2 experiment SHALL verify that known paired target tools remain native `tool-call`/`tool` structures, while foreign tools, orphan calls/results, consecutive calls, and non-JSON arguments are downgraded deterministically to historical text without dropping or reordering messages, and that the downgraded view is accepted by the provider.

#### Scenario: Known target tool pair stays native
- **WHEN** the history contains a paired call/result whose tool name is in the target tool catalog with valid JSON arguments
- **THEN** the adapted view SHALL retain the `tool-call` block and `tool` role result with matching call id, and the provider wire SHALL contain a paired `tool_use`/`tool_result`

#### Scenario: Foreign tool pair is downgraded to text
- **WHEN** a tool call/result pair references a tool outside the target tool catalog
- **THEN** the call SHALL become a text block naming the source driver, call id, name and normalized arguments, the result SHALL become a `user`-role text message with status, call id, source driver and result text, and no `tool` role or `tool-call` block SHALL remain for it

#### Scenario: Orphans, consecutive calls, and malformed arguments
- **WHEN** the history contains orphan calls, orphan results, consecutive tool calls, non-JSON or non-object arguments, or malformed messages
- **THEN** the adapter SHALL keep every message position (messages out equals messages in), mark orphan/unknown status in text placeholders, normalize arguments deterministically, and the provider SHALL accept the adapted view

### Requirement: Reasoning, unknown blocks, malformed and empty messages are handled without losing turns
The S2 experiment SHALL exclude reasoning/thinking from the adapted request view and provider wire, replace unknown blocks with readable text placeholders, preserve malformed/empty/reasoning-only messages as non-empty placeholders, and keep turn boundaries intact.

#### Scenario: Hidden reasoning excluded from request and wire
- **WHEN** history contains reasoning/thinking blocks in any role
- **THEN** the adapted request view and provider wire SHALL contain no reasoning/thinking content, while the outer frozen request and durable history SHALL still contain the original blocks

#### Scenario: Unknown block placeholder
- **WHEN** an assistant/user/tool message contains an unsupported block type
- **THEN** the adapted view SHALL contain a visible text placeholder naming the block type/content, the provider SHALL accept it, and the message SHALL remain at its original index

#### Scenario: Malformed, empty, and reasoning-only messages
- **WHEN** the input contains non-object/malformed messages, empty content arrays, or assistant messages with only reasoning blocks
- **THEN** the adapter SHALL emit non-empty text placeholders with the original role (or documented safe role), keep message count/order, and the provider SHALL accept the result

### Requirement: Historical semantic content, ordering, and turn boundaries are preserved
The S2 experiment SHALL verify that the adapted request preserves historical semantic content (source driver, call id, arguments, result, status), message ordering, per-role message counts where applicable, and turn boundaries; downgraded tool results may use provider-compatible `user`-role text.

#### Scenario: Message count and order preserved
- **WHEN** any fixture or edge-case message array is adapted
- **THEN** `messagesOut` SHALL equal `messagesIn`, each original message position SHALL map to a single output message in order, and no turns SHALL be merged or dropped

#### Scenario: Tool semantics visible
- **WHEN** a foreign tool call/result pair is downgraded
- **THEN** the adapted text SHALL include source driver, call id, tool name, normalized arguments, result status, and result text

### Requirement: Provider Request Seam is fail-closed
The S2 experiment SHALL guarantee that request preparation fails closed with `HANDOFF_HISTORY_INCOMPATIBLE` whenever no seam is available, the adapter fails to initialize, the adapter throws at request time, or the adapter returns an invalid result shape; raw history SHALL never be sent to the provider in those cases.

#### Scenario: No seam and incompatible history
- **WHEN** history requires adaptation and no request-view seam is available
- **THEN** preparation SHALL return `allowed:false` with code `HANDOFF_HISTORY_INCOMPATIBLE`, while a fast-path history SHALL still be allowed without a seam

#### Scenario: Adapter initialization failure
- **WHEN** the request seam adapter fails to initialize (e.g., invalid target profile or init throw)
- **THEN** the seam SHALL remain registered in a failed state, preparation SHALL be `HANDOFF_HISTORY_INCOMPATIBLE`, and any attempted turn SHALL make zero provider requests

#### Scenario: Adapter runtime failure or invalid output
- **WHEN** the adapter throws during request-time adaptation or returns a malformed result
- **THEN** the turn SHALL fail closed with error code `HANDOFF_HISTORY_INCOMPATIBLE`, zero provider/endpoint requests SHALL be made, and raw history SHALL NOT be sent

#### Scenario: Normal re-dispatch never loops
- **WHEN** the adapted unmarked request re-enters `llm/stream`
- **THEN** the seam SHALL pass it through with `next()` without adapting it again; each loop request SHALL produce exactly one adaptation and one re-dispatch

### Requirement: Per-session isolation and outer/inner call-config consistency
The S2 experiment SHALL adapt only LOOP-built requests whose `sessionId` equals the seam's target session; other sessions and requests without a session id SHALL pass through untouched. The adapted request SHALL keep all non-message call configuration identical to the outer loop request.

#### Scenario: Two sessions do not cross-contaminate
- **WHEN** two restored sessions with incompatible histories run turns in the same host with separate per-session seams/profiles
- **THEN** each seam SHALL observe/adapt only its own session, each provider request SHALL contain only its own session's history, and neither session's adaptation count SHALL exceed one per turn

#### Scenario: Non-target session passes through
- **WHEN** a LOOP request for another session (or a request without a session id) enters the waterfall
- **THEN** the seam SHALL call `next()` without adapting or counting it

#### Scenario: Call configuration parity
- **WHEN** the seam creates the adapted request
- **THEN** `provider`, `model`, `sessionId`, `system`, `tools` and other non-message fields SHALL equal the outer request, `isAgentLoopRequest` SHALL be true for the outer request and false for the adapted request, and only `messages` SHALL differ

### Requirement: Real provider smoke is honest and uses only an explicit ephemeral credential
The S2 experiment SHALL run real provider smoke (Claude→Native and OpenCode→Native) only when an ephemeral `S2_REAL_SMOKE_API_KEY` is explicitly provided via the environment, SHALL use an isolated host and temp root, SHALL record model/request/response summary, token usage and cleanup without key or sensitive content, and SHALL report `BLOCKED (credential unavailable)` when the variable is absent.

#### Scenario: Credential available
- **WHEN** `S2_REAL_SMOKE_API_KEY` is set and the smoke runs
- **THEN** the real model reply SHALL reference the restored fixture fact and complete the turn, with only safe metadata recorded

#### Scenario: Credential unavailable
- **WHEN** `S2_REAL_SMOKE_API_KEY` is not set
- **THEN** the smoke cases SHALL report `BLOCKED (credential unavailable)` with zero real provider requests, and the overall S2 gate SHALL be `CONDITIONAL`, never `PASS`

### Requirement: S2 runs in isolation, leaves production untouched, and publishes evidence
Every S2 case SHALL use an isolated temporary DSH home and shared safety assertions; S2 SHALL NOT modify production code, official DSH packages, or persistence behavior, and SHALL publish a report with reproducible command, case matrix, revision list, risks and explicit next-stage conclusion.

#### Scenario: Production and official packages unchanged
- **WHEN** the S2 runner completes
- **THEN** digests of production `src/**` + `client.js` and official DSH seam source files SHALL be unchanged, no experiment import/reference SHALL exist in production, and package exports SHALL not reference experiments

#### Scenario: No secret/history canary leaks
- **WHEN** case results, summary, errors, and gates are scanned
- **THEN** planted secret/history/reasoning/unknown/fact canaries SHALL NOT appear, and the canary self-test SHALL detect all planted violation classes

#### Scenario: Reproducible report
- **WHEN** the S2 experiment completes
- **THEN** one documented command SHALL reproduce all cases and `docs/1.2/spikes/s2-provider-compatibility-report.md` SHALL contain the PASS/FAIL/BLOCKED matrix, real smoke outcome, isolation/security evidence, RFC/OpenSpec revision list, S3/S4 risks and dependencies, and the next-stage conclusion
