## Context

- `docs/09-1.2-session-runtime-migration-rfc.md` is Approved (2026-12-26): D2 (no silent model substitution), D5 (Native Binding only with legal mapping, otherwise skip + diagnostic), §4.1 intent precedence, §9 binding pipeline.
- `ModelBindingService` v1 currently:
  - `resolveForSession({ mode:'create' })` or no existing binding writes a new binding (`store.write`);
  - `mode:'resume'` with an existing binding for another `runtimeId`/`driverId` throws `MODEL_SWITCH_FORBIDDEN`;
  - `switchModel` rejects changing runtime/driver with the model;
  - credential refresh/`allowSwitch` paths can write during resolution.
- Registered management runtimes in `src/management/model-adapters.mjs` are `claude-code`, `opencode`, and unverified `pi`; there is no Native management runtime adapter/runtimeId. D5 therefore must support a skip path when no legal Native mapping exists.
- The existing model resolver (`RuntimeModelResolver`), model adapters (`checkCompatibility`), and credential status (`credentialStatus`) are the sources of truth for capability/credential checks.

## Goals / Non-Goals

**Goals:**

- Prototype and validate a `planForMigration` contract that performs capability/mapping/credential checks and returns a draft Binding v1 without any store writes.
- Validate explicit commit after a commit point; produce records acceptable to 1.1.0 validators.
- Validate that pre-commit failure/rollback leaves the latest effective binding on the source driver and does not block Native fallback.
- Validate RFC §4.1 intent precedence including legacy 1.1.0 external sessions.
- Validate D5 both ways: legal Native mapping → valid Binding; no legal mapping → skip with diagnostic and no fabricated runtimeId.
- Produce reproducible evidence and a go/no-go report.

**Non-Goals:**

- No production implementation/refactor of `ModelBindingService` or `ModelCompatibilityResolver` (Phase 2).
- No real model API calls; credential checks only test configured/available flags.
- No changes to v1 schema/enums; no `bindingMode` additions.
- No session switching or transaction state machine (S4).
- No dependency installation.

## Decisions

### D-1: Experiment reuses real adapters but writes to a temp/spy store

- Build the experiment against real `RuntimeModelResolver`, model adapter compatibility, and `ModelBindingService` semantics using a temp isolated DSH_HOME or an in-memory store wrapped with a write counter.
- `planForMigration` prototype:
  ```js
  // experiment shape
  planForMigration({ sessionId, targetDriverId, targetRuntimeId, intent, mappingTable })
  // -> { ok: true, draftBinding, mapping? } | { ok: false, code, details }
  ```
  It SHALL call compatibility/credential checks and build a `ModelBinding` v1 object in memory but SHALL NOT call `store.write` or `resolveForSession`.
- The test wraps store with `writeCalls` and asserts `writeCalls === 0` after each plan outcome.

### D-2: Intent resolution

- Implement the experiment precedence from RFC §4.1 over fixture event logs:
  1. latest `model/selection` event;
  2. latest `request/header.header.config`;
  3. latest effective Binding's `model` snapshot (fallback for 1.1.0 external sessions without `request/header`);
  4. DSH default model config.
- Fixtures include: native with request/header; external with no model/selection; external with model/selection; mixed history with both selection and header; session with only old binding.

### D-3: No silent substitution (D2)

- Default explicit mapping table is empty. Plan returns `ok:false` with `MODEL_UNMAPPED` when target doesn't natively accept the intent and no explicit mapping is declared.
- If an explicit test mapping is supplied, result includes `mapping:{ from, to, declared:true }`; the draft's model snapshot uses the mapped config and records the mapping metadata needed by preview. No implicit alias fallback.
- Incompatible model → `MODEL_INCOMPATIBLE`; credential not configured → `CREDENTIAL_MISSING`; failure details contain non-sensitive identifiers only.

### D-4: Commit and isolation

- Commit prototype takes a draft Binding only after an explicit `commit()` call and writes it with `bindingMode:'switched'`, target driver/runtime, and previous `createdAt` rules per existing builder (`buildModelBinding`), preserving old records by append-only logging.
- Pre-commit failure cases: plan fails; commit never called; simulated store write error before success. Assert latest effective Binding remains source; no partial target binding is left.
- Native fallback check: a session whose latest Binding belongs to old external driver still plans/restores Native without `MODEL_SWITCH_FORBIDDEN` (native doesn't consult binding store) — verify the experiment's routing assumption and record the behavior for Phase 2.

### D-5: Native target binding rule

- The experiment explicitly checks whether a legal Native target mapping/runtimeId exists in the current runtime registry/model adapters.
- Case D5-A (mapping available, injected for experiment): plan returns `{ kind:'write', draftBinding }` with a legal existing runtimeId; commit writes it; 1.1.0 validator accepts it.
- Case D5-B (default/no legal mapping): plan returns `{ kind:'skip', diagnostic:{ code:'NATIVE_BINDING_MAPPING_UNAVAILABLE' } }`; no Binding record is written; transaction/diagnostic metadata (in experiment) records the skip; assert no fabricated runtimeId or adapter is created.
- Report records which branch the current codebase actually takes by default, with evidence.

### D-6: 1.1.0 compatibility oracle

- Run the existing 1.1.0-compatible `assertModelBinding`/`assertDriverLink` rules against every produced record (or an exact local copy of those rules in experiment if needed) and test fixture records created by 1.1.0.
- Check that `bindingMode:'switched'` is accepted, required fields present, timestamps finite, no secret fields (`apiKey`, `secret`, `token`) present.

### D-7: Safety and evidence

- Use shared harness isolated DSH_HOME and canary assertions; no real credentials or conversation content; reports include case IDs, pass/fail, and no Secret values.
- Run cases deterministically; print machine-readable summary and write report manually/templated per `docs/1.2/spikes/README.md`.

## Risks / Trade-offs

- **Prototype diverges from future production resolver**: keep the experiment function small and driven by existing resolver/adapters; Phase 2 task must port and add conformance tests using the same cases.
- **Native mapping may never exist**: D5-B is expected default; report must not "fix" this by inventing a runtimeId. If product later adds Native model adapter/runtimeId, S3 should be re-run for D5-A with the real mapping.
- **Credential checks can be environment-dependent**: use explicit injected credential status in cases; do not rely on local real credentials; never read real Secret values.
- **1.1.0 validator copy drift**: import the real validators if possible without modifying production code; otherwise assert fixture compatibility and mark as copied oracle in report.

## Acceptance

See `specs/runtime-migration-s3-model-binding/spec.md` and task checklist. Report must end with `GO`, `NO-GO`, or `CONDITIONAL` with explicit remaining items.
