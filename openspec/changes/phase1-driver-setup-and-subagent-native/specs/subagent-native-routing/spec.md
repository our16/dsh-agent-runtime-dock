## ADDED Requirements

### Requirement: Subagent sessions are always routed to the Native driver
Any session whose origin is `subagent` SHALL use the configured native driver for `createAgent`, `createFromData` (`create` and `restore`), `resume`, blank rebind, and UI-driven driver selection. Default driver preference, per-session driver selection, and persisted external driver links SHALL be ignored for subagent routing.

#### Scenario: Subagent creation with external default driver
- **WHEN** the default driver is Claude or OpenCode and a subagent is created with `meta.origin:'subagent'`
- **THEN** the Dock SHALL route the create call to the native driver and SHALL NOT create an external runtime session

#### Scenario: Subagent restore ignores a selected external driver
- **WHEN** a subagent session is restored or resumed while a per-session selection points to an external driver
- **THEN** the Dock SHALL restore or resume it on the native driver

#### Scenario: Subagent metadata is preserved for Native
- **WHEN** a subagent create is routed to Native
- **THEN** the original `meta` (`origin`, `parentSession`, `delegationDepth`, `agentPreset`) and `setup` SHALL be passed through unchanged

### Requirement: Legacy external-link subagents fall back to Native restore
When a subagent's latest persisted link points to a non-native driver, the Dock SHALL ignore that link for routing and restore the subagent on the native driver from the DSH event log. On success it SHALL append a new Native link while preserving the old link and model-binding records as history.

#### Scenario: Claude-linked subagent is recovered on Native
- **WHEN** a persisted subagent has a latest `plugin:agent-driver/session-link` record with an external driver and its header has `origin:'subagent'`
- **THEN** the Dock SHALL restore it with the native driver, append a new Link v1 record with the native driver (`bindingMode:'resumed'` and recovery metadata in `extra`), and keep the old Link record unchanged in the log

#### Scenario: Recovery diagnostic without fabricated message
- **WHEN** a subagent is recovered from an external link to Native
- **THEN** the Dock SHALL append an ignorable `plugin:agent-runtime-dock/subagent-recovery` diagnostic record containing the previous driver and reason, and SHALL NOT create any user, assistant, or system conversation message

#### Scenario: Native recovery fails
- **WHEN** Native restore fails for a subagent that previously had an external link
- **THEN** the Dock SHALL return the native restore failure and SHALL NOT route the session back to the external driver

#### Scenario: Subsequent resume stays Native
- **WHEN** a recovered subagent is resumed again
- **THEN** the latest link is the Native link and no duplicate recovery record is appended

### Requirement: Link extra metadata is merged without overwriting driver fields
When the Dock persists a Link v1 record, it SHALL merge Dock-owned metadata (`origin`, `parentSession`, `agentPreset` when available) with driver-owned `extra` fields, keep the result JSON-safe and secret-free, and keep the record valid under Link v1 rules.

#### Scenario: OpenCode extra fields survive
- **WHEN** the OpenCode driver supplies `extra` fields (such as `driverId`, `runtimeId`, `projectDirectory`) and the session header has `origin:'subagent'`
- **THEN** the persisted Link extra SHALL contain both the OpenCode fields and the Dock metadata

#### Scenario: Claude extra fields survive
- **WHEN** the Claude driver supplies its extra fields and the session header has `parentSession` and `agentPreset`
- **THEN** the persisted Link extra SHALL contain all Claude fields and the Dock metadata

#### Scenario: Driver key conflict
- **WHEN** a Dock metadata key would collide with an existing driver-owned extra key
- **THEN** the driver value SHALL be preserved and Dock recovery metadata SHALL be placed under a Dock-owned namespace

### Requirement: Subagent sessions are locked in UI and API
The UI state and session-driver API SHALL identify subagent sessions and refuse driver selection or switching for them.

#### Scenario: Subagent state is locked
- **WHEN** UI state is built for a subagent session
- **THEN** the session SHALL report `origin:'subagent'`, `locked:true`, `lockReason:'subagent'`, and `effectiveDriver` equal to the native driver id

#### Scenario: API rejects subagent driver change
- **WHEN** `setUiSessionDriver` or the rebind hook is called for a subagent session with any driver
- **THEN** it SHALL reject with `SUBAGENT_DRIVER_LOCKED` (HTTP 409) before changing `sessionDrivers`, disposing an agent, or writing a link

#### Scenario: Clearing selection does not unlock a subagent
- **WHEN** a client clears a per-session driver selection for a subagent
- **THEN** the subagent SHALL remain routed to and displayed as Native

### Requirement: Phase 1 does not enable started-session switching
This change SHALL keep started non-subagent sessions locked to their existing driver and SHALL NOT add a transaction or handoff path.

#### Scenario: Started non-subagent session remains locked
- **WHEN** UI state is built for a started non-subagent bound session
- **THEN** the session SHALL remain `locked:true` and no driver-switch operation SHALL be offered or accepted by this change

#### Scenario: 1.1.0 sessions still resume
- **WHEN** a 1.1.0 native, Claude, or OpenCode session with valid Link v1 and Binding v1 records is resumed
- **THEN** it SHALL resume with the existing behavior without requiring new record types
