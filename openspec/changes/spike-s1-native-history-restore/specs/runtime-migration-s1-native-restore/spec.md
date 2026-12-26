## ADDED Requirements

### Requirement: Native restore accepts external-project DSH history
The S1 experiment SHALL restore Claude-project, OpenCode-project, and mixed-history DSH sessions through the real DSH host `createFromData(data, { mode:'restore', setup, agentOptions })` under an isolated temporary `DSH_HOME`, and SHALL mount the session preset/setup before the agent is announced.

#### Scenario: Claude-project history restores on Native
- **WHEN** a fixture DSH log produced from Claude-driver event shapes is restored with the real host and a preset setup
- **THEN** the agent SHALL be created with the preset setup applied, `deriveMessages()` SHALL match the expected projection, and the agent SHALL be idle

#### Scenario: OpenCode-project and mixed history restore on Native
- **WHEN** an OpenCode-project fixture or a mixed multi-switch fixture is restored
- **THEN** the restore SHALL succeed with consistent turn numbering, sequence numbers, and resume markers

#### Scenario: Legacy external session without request header
- **WHEN** a 1.1.0 external session fixture without `request/header` is restored
- **THEN** the restore SHALL succeed without requiring a `request/header` record

### Requirement: Restored native session continues a new turn without mutating prior history
After a successful restore, the S1 experiment SHALL run one new user turn with a deterministic mock provider and SHALL verify that the original DSH log events are append-only unchanged.

#### Scenario: New turn continues
- **WHEN** a user turn is sent on a restored session
- **THEN** the captured provider request SHALL contain the prior history followed by the new user message, and normal turn/user/assistant/end events SHALL be appended

#### Scenario: Append-only history
- **WHEN** restore and the new turn complete
- **THEN** every pre-existing event SHALL remain structurally identical and in the same order; only appended events SHALL exist

### Requirement: Compatibility adapter converts incompatible historical messages deterministically
The S1 experiment SHALL provide a pure prototype `inspectAndAdapt(messages, targetProfile)` that preserves tool call/result pairs as clearly marked historical text, normalizes arguments, converts unknown content blocks to text placeholders, removes hidden reasoning, and never drops a turn.

#### Scenario: Compatible history fast path
- **WHEN** all tool calls are known in the target tool catalog, paired, and use supported blocks
- **THEN** the adapted messages SHALL deeply equal the input messages

#### Scenario: Foreign tool call pair
- **WHEN** historical assistant messages contain a foreign tool call paired with a tool result
- **THEN** the adapter SHALL produce a historical text block naming the source driver, arguments, result, and status, preserving the surrounding roles and turn boundaries

#### Scenario: Unknown block or reasoning
- **WHEN** a message contains an unknown content block or a reasoning/thinking block
- **THEN** the unknown block SHALL become a text placeholder with readable content, and the reasoning block SHALL NOT appear in the adapted output

#### Scenario: Orphan or edge-case tool events
- **WHEN** a tool call or result is unpaired, consecutive calls occur, or the projection is malformed
- **THEN** the adapter SHALL preserve a text placeholder marked unknown, record the statistic, and SHALL NOT drop the containing turn

#### Scenario: Determinism and purity
- **WHEN** the same messages and target profile are adapted twice
- **THEN** the output and stats SHALL be deep-equal, and the input messages array SHALL NOT be mutated

### Requirement: Native request-view seam is investigated with evidence
The S1 experiment SHALL investigate whether the DSH 0.3.0-rc.5 native loop provides a public seam to transform request messages in memory before the provider call, and SHALL either prototype it or record an explicit fail-closed conclusion.

#### Scenario: Seam available
- **WHEN** a public seam exists
- **THEN** the experiment SHALL show the mock provider receiving adapted messages with the DSH log unchanged apart from normal turn events and without modifying official packages

#### Scenario: Seam unavailable
- **WHEN** no seam exists without modifying official DSH packages
- **THEN** the report SHALL record `UNAVAILABLE-seam` with code evidence and specify the fail-closed `HANDOFF_HISTORY_INCOMPATIBLE` behavior for incompatible histories

### Requirement: S1 provider acceptance is honest and reproducible
The S1 experiment SHALL run deterministic local mock provider checks and, only when an ephemeral test credential is explicitly provided, real provider smoke tests; it SHALL report blocked smoke honestly and SHALL NOT fake a pass.

#### Scenario: Credential unavailable
- **WHEN** no ephemeral test credential is provided for real smoke
- **THEN** the report SHALL mark real smoke as `BLOCKED (credential unavailable)` and SHALL NOT claim a pass

#### Scenario: Reproducible report
- **WHEN** the S1 experiment completes
- **THEN** one documented command SHALL reproduce all cases and `docs/1.2/spikes/s1-native-history-restore-report.md` SHALL list case IDs, results, evidence, seam finding, and GO/NO-GO/CONDITIONAL

### Requirement: S1 runs in isolation and leaks no secrets or history
Every S1 case SHALL use the shared isolated temporary `DSH_HOME`, SHALL NOT touch production sessions or Secrets, and SHALL pass append-only, canary, and production-path assertions.

#### Scenario: Safety assertions
- **WHEN** any S1 case runs
- **THEN** `assertLogAppendOnly`, `assertNoSecretsOrHistory`, and `assertNoProductionTouch` SHALL pass, and no Secret or full history text SHALL appear in experiment records/logs/errors/reports
