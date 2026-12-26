## ADDED Requirements

### Requirement: All spike runs use an isolated temporary DSH_HOME
Every Spike S1–S4 scenario SHALL use a fresh temporary `DSH_HOME` (or an explicitly cloned fixture) created per scenario, and SHALL NOT read or write the real production `DSH_HOME`, profile, session database, or persisted Secret store.

#### Scenario: Scenario starts
- **WHEN** a spike scenario starts
- **THEN** the harness SHALL create a unique temp root, pass child-only environment variables, and refuse any path equal to or under the user's real `.dsh` profile

#### Scenario: Production path guard
- **WHEN** a scenario attempts to use the real user `.dsh` directory as its home
- **THEN** the harness SHALL reject the configuration before running any driver or session operation

#### Scenario: Cleanup
- **WHEN** a scenario completes or fails
- **THEN** the harness SHALL attempt cleanup in `finally` and SHALL NOT copy temp session data into the repository

### Requirement: Shared handoff snapshot contract and deterministic digest
The shared harness SHALL define the `SessionHandoffSnapshot` v1 shape, reject hidden reasoning blocks, and provide canonical serialization with a deterministic `sha256:` `digest` so S1, S2, and S4 produce comparable results.

#### Scenario: Same input produces same digest
- **WHEN** the same snapshot (without `metadata.digest`) is canonicalized twice, including with object keys in different insertion order
- **THEN** the computed digest SHALL be identical

#### Scenario: History change changes digest
- **WHEN** any history item, status, source Driver, base sequence, or metadata compaction statistic changes
- **THEN** the digest SHALL change

#### Scenario: Reasoning is rejected
- **WHEN** a snapshot or raw history item contains a hidden reasoning/thinking field
- **THEN** snapshot validation SHALL fail and the item SHALL NOT be accepted as handoff content

### Requirement: Shared transaction state and recovery contract
The harness SHALL define the RFC §8 transaction record type, statuses, commit-point predicate, and a pure recovery decision helper matching the RFC §8.6 table.

#### Scenario: Commit point predicate
- **WHEN** a target `session-link` record matching the transaction exists after the transaction base sequence
- **THEN** the commit point SHALL be considered reached

#### Scenario: Recovery decisions
- **WHEN** the helper evaluates a `prepared`, `committing` with no target link, `committing` with target link but no binding, `rolling_back`, or `failed` record
- **THEN** it SHALL return `rollback`, `forward-complete`, or `fail-closed` consistent with RFC §8.6

### Requirement: Reproducible crash injection
The shared crash runner SHALL run a scenario in a child process and terminate it at a named durable-write fault point so that a fresh recovery process observes only persisted state.

#### Scenario: Crash at a named point
- **WHEN** a scenario runs with an `exit` fault at a named point
- **THEN** the child SHALL terminate at that point without cleanup, and the parent SHALL start a fresh recovery process against the same temporary home

#### Scenario: Ordinary failure
- **WHEN** a scenario runs with a `throw` fault at a named point
- **THEN** the transaction code SHALL receive the error through its normal failure path, distinct from the process-death scenario

### Requirement: Safety and immutability assertions are mandatory evidence checks
Every spike report SHALL include results from append-only log verification, Secret/history canary scans, and production-path checks.

#### Scenario: Planted secret or history leak
- **WHEN** a canary Secret token or unique conversation marker appears in a link, binding, transaction record, log, error, or UI state
- **THEN** the safety assertion SHALL fail and the spike SHALL NOT pass its gate

#### Scenario: Historical surface event mutation
- **WHEN** any pre-existing DSH event is modified, removed, or reordered during a spike scenario
- **THEN** the append-only assertion SHALL fail

#### Scenario: Production code untouched
- **WHEN** shared harness or spike files are added
- **THEN** no file under `dsh-agent-runtime-dock/src/` SHALL import the experimental harness and no package export SHALL point to it
