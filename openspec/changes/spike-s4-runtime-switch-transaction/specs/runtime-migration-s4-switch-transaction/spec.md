## ADDED Requirements

### Requirement: Runtime switch transaction mirrors the RFC state machine and commit point
The S4 experiment SHALL implement the RuntimeSwitchTransaction record and statuses (`prepared`, `committing`, `committed`, `rolling_back`, `rolled_back`, `failed`; `preparing` memory-only), allowed transitions, append ordering, and the commit point defined as the target `plugin:agent-driver/session-link` append.

#### Scenario: Prepare does not change effective state
- **WHEN** a transaction completes prepare
- **THEN** the latest effective Link and Binding SHALL still belong to the source driver and the old agent handle SHALL NOT have been disposed

#### Scenario: Commit ordering
- **WHEN** commit runs
- **THEN** the `committing` record SHALL be appended before disposing the old handle, the target Link SHALL be appended after target creation/verification, and the target Binding and `committed` record SHALL follow the commit point

#### Scenario: Invalid transition rejected
- **WHEN** a transaction attempts a transition not allowed by the RFC §8.3 table
- **THEN** the experiment SHALL reject it

### Requirement: Every fault point recovers consistently in throw and process-exit modes
The S4 experiment SHALL inject failures at every named point in `docs/1.2/fault-injection-matrix.md` in ordinary thrown mode and, for durable-write boundaries, in child-process exit mode, then run a fresh recovery process and assert a unique expected effective state.

#### Scenario: Fault before commit point
- **WHEN** a failure or crash occurs after prepare, after `committing`, after old dispose, during target creation, or before/at a failed target Link append
- **THEN** recovery SHALL keep the source Link/Binding effective, dispose target resources, restore the source driver, and reach `rolled_back` unless source restore fails

#### Scenario: Fault after commit point
- **WHEN** a failure or crash occurs after the target Link append and before the target Binding or `committed` record is complete
- **THEN** recovery SHALL forward-complete the target Binding and `committed` record using the transaction draft and SHALL NOT roll back to the source driver

#### Scenario: Repeated or interrupted recovery
- **WHEN** recovery itself crashes and a later process retries
- **THEN** recovery SHALL be idempotent and SHALL NOT append a second conflicting target Link

#### Scenario: FAILED isolation
- **WHEN** source restore or forward completion cannot be completed
- **THEN** the transaction SHALL be left `failed` with `recoveryRequired`, every routing entry point SHALL reject with `RUNTIME_SWITCH_RECOVERY_REQUIRED`, and a later retry that succeeds SHALL restore normal routing

### Requirement: Gating, concurrency, idempotency and cancel are enforced
The S4 experiment SHALL enforce per-session command gating, idle recheck, CAS on base sequence/source digest, requestId idempotency, and cancel semantics.

#### Scenario: Concurrent turn or switch
- **WHEN** a user turn or another switch arrives while a switch is active
- **THEN** the turn/switch SHALL be rejected and SHALL NOT be delivered to both old and new agents

#### Scenario: CAS conflict
- **WHEN** the effective Link/Binding changes between prepare and commit
- **THEN** commit SHALL fail with `RUNTIME_SWITCH_CONFLICT` before `committing` and write no target Link

#### Scenario: Duplicate request
- **WHEN** a switch request repeats the active `requestId`
- **THEN** the current transaction state SHALL be returned without starting a second transaction

#### Scenario: Cancel
- **WHEN** cancel is requested while `prepared`
- **THEN** the prepared resources SHALL be cleaned and the old state left untouched; after `committing` cancel SHALL NOT roll back

### Requirement: Transaction runs on a real DSH SessionData and AgentRegistry lifecycle
The S4 experiment SHALL use a real DSH host under an isolated temporary `DSH_HOME` (real `SessionData`/JSON session persistence and `AgentRegistry`) with controllable source/target driver handles and real append-only record paths, not only in-memory fakes.

#### Scenario: Real host lifecycle
- **WHEN** the transaction disposes the old handle, opens session data in write mode, and registers or creates the target handle
- **THEN** the experiment SHALL exercise the real host lifecycle and record the observed `dispose()`/open semantics in its report

#### Scenario: Non-transaction sessions
- **WHEN** a session has no transaction records
- **THEN** ordinary resume/create SHALL incur zero extra writes and recovery lookup SHALL be bounded

### Requirement: Compatibility and D9 fail-closed behavior are verified
The S4 experiment SHALL evaluate every fault/recovery state with a 1.1.0-compatible reader and assert that incomplete transaction windows never silently route to a wrong driver.

#### Scenario: Pre-commit crash window read by 1.1.0
- **WHEN** the log is read by the 1.1.0-compatible reader after a pre-commit fault
- **THEN** the latest valid Link/Binding SHALL still be the source driver

#### Scenario: Post-commit crash window read by 1.1.0
- **WHEN** the log has the target Link but not yet a complete target Binding/committed state
- **THEN** the 1.1.0-compatible read SHALL fail closed or read the target consistently and SHALL NOT silently select the source or another wrong driver

#### Scenario: Completed state read by 1.1.0
- **WHEN** a transaction completes and recovers
- **THEN** the latest target Link/Binding SHALL validate under the 1.1.0 rules

#### Scenario: D5 binding skip metadata
- **WHEN** the Native target has no legal mapping
- **THEN** the transaction SHALL record `bindingSkipped` diagnostics without fabricating a `runtimeId` and without treating the source binding as Native's binding

### Requirement: S4 evidence is reproducible, isolated and safe
The S4 experiment SHALL produce a complete fault-injection matrix and a report with reproducible commands, and SHALL pass isolated-environment, append-only, canary, and production-path assertions.

#### Scenario: Complete matrix
- **WHEN** the S4 experiment finishes
- **THEN** every row in `docs/1.2/fault-injection-matrix.md` SHALL have recorded results for its modes, and `docs/1.2/spikes/s4-runtime-switch-transaction-report.md` SHALL include the turn-guard conclusion and GO/NO-GO

#### Scenario: Safety
- **WHEN** any S4 case runs
- **THEN** no production path SHALL be touched, no Secret or full history SHALL appear in records/logs/errors/reports, and all prior DSH events SHALL remain append-only unchanged
