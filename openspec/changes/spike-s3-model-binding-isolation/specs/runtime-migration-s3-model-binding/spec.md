## ADDED Requirements

### Requirement: Model binding planning is side-effect free
The S3 planning contract SHALL compute compatibility, mapping, credential status, and a draft ModelBinding v1 without writing any Binding record or mutating the latest effective binding.

#### Scenario: Successful plan
- **WHEN** planning a migration to a compatible target model for a session
- **THEN** a draft binding SHALL be returned for the target driver/runtime and the binding store write count SHALL remain zero

#### Scenario: Failed plan
- **WHEN** planning fails because the model is unsupported, unmapped, or credentials are missing
- **THEN** the result SHALL carry the failure code and safe details, and the store SHALL NOT be written

#### Scenario: Existing source binding
- **WHEN** the session already has a binding for another driver/runtime
- **THEN** planning SHALL still return a draft or a rejection without modifying or replacing the existing binding

### Requirement: Session model intent follows the RFC precedence
The S3 spike SHALL resolve the model intent in this order: latest `model/selection` event, latest `request/header.header.config`, latest effective binding model snapshot, then the DSH default model, and SHALL NOT modify the stored `model/selection` during planning or switching.

#### Scenario: Explicit session selection wins
- **WHEN** the session has more than one model source and the latest event is `model/selection`
- **THEN** the resolved intent SHALL be the selection value

#### Scenario: 1.1.0 external session without request header
- **WHEN** the session has no `model/selection` and no `request/header` but has an effective binding snapshot
- **THEN** the resolved intent SHALL be the binding's model snapshot

#### Scenario: No session-specific source
- **WHEN** none of the session sources exist
- **THEN** the resolved intent SHALL be the DSH default model configuration

### Requirement: No silent model substitution
The S3 planning contract SHALL NOT substitute a different model for the session intent unless an explicit declared mapping is supplied, and any mapping SHALL be returned in the plan result for preview.

#### Scenario: Unsupported model without mapping
- **WHEN** the target runtime does not support the session intent and no explicit mapping is declared
- **THEN** planning SHALL fail with `MODEL_UNMAPPED` or `MODEL_INCOMPATIBLE`

#### Scenario: Explicit declared mapping
- **WHEN** an explicit mapping from the intent to a supported target model is supplied
- **THEN** planning SHALL succeed with the mapped draft and include `mapping:{from,to,declared:true}` in the result

#### Scenario: Missing credential
- **WHEN** the target model mapping is otherwise compatible but the credential reference is not configured
- **THEN** planning SHALL fail with `CREDENTIAL_MISSING` without returning a committable draft

### Requirement: Binding commit is explicit and pre-commit failures preserve the source binding
The S3 commit path SHALL write a target binding only after an explicit commit call, use `bindingMode:'switched'` with target driver/runtime, and preserve old binding records. Any failure before commit SHALL leave the latest effective binding unchanged.

#### Scenario: Successful commit
- **WHEN** a valid draft is committed
- **THEN** the latest binding SHALL be the target driver/runtime with `bindingMode:'switched'`, and the previous binding record SHALL remain readable in the log

#### Scenario: Pre-commit failure
- **WHEN** planning fails, commit is never called, or a write fails before the target binding is committed
- **THEN** the latest effective binding SHALL still belong to the source driver/runtime

#### Scenario: Native fallback with old external binding
- **WHEN** a session whose latest binding belongs to an external driver is restored on the Native driver
- **THEN** the Native path SHALL NOT fail with `MODEL_SWITCH_FORBIDDEN` because of the old external binding

### Requirement: D5 Native target binding is optional and never fabricated
When Native is the target driver, the S3 spike SHALL write a Native binding only if a legal Native mapping exists in the configured runtime/model adapter registry. If no legal mapping exists, it SHALL skip the binding and record a diagnostic, without fabricating a `runtimeId` or adapter.

#### Scenario: Legal Native mapping exists
- **WHEN** a legal Native target mapping/runtime is available
- **THEN** planning SHALL return a writable draft, commit SHALL persist a valid v1 binding, and the 1.1.0 validator SHALL accept it

#### Scenario: No legal Native mapping
- **WHEN** no legal Native mapping/runtime exists in the registry
- **THEN** planning SHALL return a skip result with diagnostic code `NATIVE_BINDING_MAPPING_UNAVAILABLE`, no binding record SHALL be written, and no runtimeId/adapter SHALL be fabricated

#### Scenario: Skip does not reuse the old driver binding
- **WHEN** Native binding is skipped
- **THEN** the skip SHALL NOT treat the source driver's binding as Native's binding

### Requirement: Produced records remain compatible with 1.1.0 validators
All Link/Binding records produced or inspected by the S3 spike SHALL pass the 1.1.0 `DriverSessionLink` v1 / `ModelBinding` v1 validation rules and SHALL contain no secret fields or values.

#### Scenario: Validator acceptance
- **WHEN** a target binding produced by a successful commit is validated with the 1.1.0 binding rules
- **THEN** validation SHALL pass and the record SHALL contain no `apiKey`, `secret`, or `token` fields

#### Scenario: 1.1.0 fixture input
- **WHEN** an existing 1.1.0 binding/link fixture is read by the S3 cases
- **THEN** it SHALL be accepted without requiring new fields or changed enums

### Requirement: S3 evidence is reproducible and safe
The S3 spike SHALL run in isolated temporary DSH homes, SHALL NOT read production sessions or persisted Secrets, and SHALL publish a report with case IDs, results, and a GO/NO-GO conclusion.

#### Scenario: Report exists
- **WHEN** the S3 spike completes
- **THEN** `docs/1.2/spikes/s3-model-binding-report.md` SHALL exist with reproducible commands and pass/fail evidence for every acceptance case

#### Scenario: Safety canary
- **WHEN** a Secret canary or unique history marker is planted in the S3 fixtures
- **THEN** it SHALL NOT appear in any produced binding, link, transaction/diagnostic record, log, error, or report
