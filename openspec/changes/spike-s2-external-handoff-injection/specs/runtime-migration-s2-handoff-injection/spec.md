## ADDED Requirements

### Requirement: Handoff packet serialization is deterministic and marks historical execution
The S2 experiment SHALL serialize a `SessionHandoffSnapshot` v1 into a deterministic target packet containing clear context boundaries, snapshot digest, and explicit historical framing for tool items, including side-effect operations described as already completed and not to be re-executed.

#### Scenario: Same snapshot produces same packet
- **WHEN** the same snapshot and budget are serialized twice for a target
- **THEN** the packet text and digest SHALL be identical

#### Scenario: Historical side-effect tool
- **WHEN** the snapshot contains a historical tool item such as a file modification, command execution, or similar side-effect operation
- **THEN** the packet SHALL state its source driver and historical status, and SHALL clearly indicate it is not a pending task to execute

#### Scenario: Truncation visible
- **WHEN** compaction drops or truncates history to fit the budget
- **THEN** the packet SHALL include a visible truncation marker and deterministic compaction statistics

### Requirement: Claude first-turn injection uses a fresh native session
The S2 experiment SHALL verify that a fresh Claude native session (no old `resume`/`forkSession`) receives the handoff packet before the real user input on its first query, and that only the real user turn is recorded in the simulated DSH projection.

#### Scenario: Fresh session injected
- **WHEN** the first real user turn is sent after handoff to Claude
- **THEN** the outbound first-turn content SHALL contain the packet followed by the real user input on a new session

#### Scenario: DSH log excludes packet text
- **WHEN** the turn is projected into the simulated DSH log
- **THEN** the `user/message` SHALL contain only the real user input and the packet text SHALL NOT appear in the DSH log or transcript

#### Scenario: Claude prepare capability answered
- **WHEN** the experiment probes whether Claude SDK can prepare/verify a session without a model request
- **THEN** the report SHALL record `canPrepareSession` with supporting evidence

### Requirement: OpenCode first-turn injection uses a fresh native session
The S2 experiment SHALL verify that a freshly created OpenCode session receives the handoff packet as the prefix of the first prompt, that session creation emits no messages/model request if claimed as pre-creatable, and that only the real user turn is recorded in the simulated DSH projection.

#### Scenario: Fresh OpenCode session injected
- **WHEN** the first real user turn is sent after handoff to OpenCode
- **THEN** the first prompt text SHALL contain the packet followed by the real user input on a newly created session

#### Scenario: DSH log excludes packet text
- **WHEN** the turn is projected into the simulated DSH log
- **THEN** the `user/message` SHALL contain only the real user input and the packet text SHALL NOT appear in the DSH log or transcript

#### Scenario: OpenCode prepare capability answered
- **WHEN** the experiment checks whether `createSession` produces messages or model requests
- **THEN** the report SHALL record the observed `canPrepareSession` result with evidence

### Requirement: At-least-once handoff recovery uses digest and pending/consumed state
The S2 experiment SHALL model handoff state with snapshot digest, base sequence, `pending`/`consumed` status, and SHALL prove that failed or crashed first-turn attempts re-inject a regenerated same-digest packet safely without duplicating DSH user messages or re-executing historical side effects.

#### Scenario: Successful first turn consumes handoff
- **WHEN** the first turn is accepted by the native runtime and consumed state is recorded
- **THEN** a subsequent resume SHALL NOT inject the packet again

#### Scenario: Failure before acceptance
- **WHEN** the first turn fails before native acceptance
- **THEN** state SHALL remain pending, no consumed record SHALL be written, and the next attempt SHALL re-inject the packet

#### Scenario: Crash after send before consumed
- **WHEN** the process terminates after native acceptance but before consumed is persisted
- **THEN** a fresh process SHALL regenerate the snapshot from the DSH log up to the base sequence, verify the digest, re-inject, and the duplicate packet SHALL be non-destructive for the next turn

#### Scenario: Digest mismatch
- **WHEN** regenerated snapshot digest differs from the pending handoff digest
- **THEN** the experiment SHALL record the fail-closed/re-plan behavior and SHALL NOT silently inject mismatched history

### Requirement: Real model injection smoke is honest and safe
The S2 experiment SHALL verify historical fact usage and non-re-execution of a completed side-effect marker tool with real models only when an ephemeral credential is explicitly provided, and SHALL report unavailability honestly.

#### Scenario: Credential available
- **WHEN** an ephemeral credential is provided, and the packet is injected into Claude or OpenCode
- **THEN** the model SHALL use a historical fact in its next answer and the side-effect marker tool invocation counter SHALL remain zero

#### Scenario: Credential unavailable
- **WHEN** no ephemeral credential is provided
- **THEN** real smoke SHALL be reported as `BLOCKED (credential unavailable)` and SHALL NOT be claimed as passed

### Requirement: S2 runs in isolation and leaks no packet content
Every S2 case SHALL use an isolated temporary environment and shared safety assertions; packet text, canary markers, and Secrets SHALL NOT appear in DSH logs, simulated records, errors, or reports.

#### Scenario: Packet containment
- **WHEN** a unique canary marker in the handoff packet is traced through the experiment
- **THEN** it SHALL appear only in the outbound request payload capture and SHALL NOT appear in any DSH log, transcript, record, or report

#### Scenario: Reproducible report
- **WHEN** the S2 experiment completes
- **THEN** one documented command SHALL reproduce all cases and `docs/1.2/spikes/s2-external-handoff-injection-report.md` SHALL list case IDs, results, capability findings, blocked items, and GO/NO-GO/CONDITIONAL
