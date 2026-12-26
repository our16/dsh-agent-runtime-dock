## ADDED Requirements

### Requirement: Blank-session rebind preserves DSH Agent preset composition
When a blank bound session is rebound to another registered driver, the Dock SHALL pass the original session `setup` and `meta` (or an equivalent reconstructed `setup`/`meta` derived from the persisted session header) to the new agent creation path so that persona, tools, model selection, and custom DSH presets remain composed.

#### Scenario: Blank rebind keeps a custom preset
- **WHEN** a blank session was created with an `agentPreset` and a `setup` callback, and the user rebinds it from the native driver to Claude or OpenCode
- **THEN** the recreated agent SHALL have the same preset composition (persona, tools, model selection, custom preset mounts) as the original session, and the rebind SHALL succeed

#### Scenario: Original setup is unavailable but header has the preset
- **WHEN** the live handle record does not contain the original `setup` but the persisted session header contains `agentPreset`
- **THEN** the rebind SHALL reconstruct `meta` from the header and mount the recorded preset before the new agent is announced

#### Scenario: Preset cannot be mounted
- **WHEN** the recorded preset cannot be resolved or mounted during blank rebind
- **THEN** the rebind SHALL fail with a driver/setup error and SHALL restore the previous driver so the session is not left without its preset

### Requirement: OpenCode driver forwards setup and meta on create and reattach
The OpenCode driver SHALL forward `setup` and `meta` to `createExternalAgentHandle` in both new-session creation and detached-session reattachment, matching the Claude driver's composition behavior.

#### Scenario: Create OpenCode session with setup
- **WHEN** `createForSession` receives a `setup` callback and `meta`
- **THEN** the callback SHALL be invoked for the created facade and its commit hook SHALL run before the agent is announced

#### Scenario: Reattach OpenCode session with setup
- **WHEN** a detached OpenCode session is reattached and the session context has a recorded `setup` callback
- **THEN** the reattach path SHALL invoke that setup for the reattached facade

#### Scenario: Setup absent
- **WHEN** no `setup` is provided
- **THEN** OpenCode create and reattach SHALL behave as before without error

### Requirement: Existing Link and Binding records remain v1
Preserving setup and forwarding metadata SHALL NOT change the required fields, version, or enum values of `DriverSessionLink` v1 or `ModelBinding` v1.

#### Scenario: 1.1.0 reader parses a link produced after Phase 1
- **WHEN** a Link v1 record written after this change is validated with the 1.1.0 link rules
- **THEN** validation SHALL pass and the record SHALL remain JSON-safe without secret values
