## 1. Setup and Baseline

- [ ] 1.1 Read RFC §4.1, §9, D2, D5 and record the exact plan/commit input-output contract in the experiment README. Files: `dsh-agent-runtime-dock/experiments/1.2/s3-model-binding/README.md`.
- [ ] 1.2 Consume shared harness prerequisites (isolated DSH_HOME, fixtures, assertions, model-binding contract). Depends on `spike-common-contracts-and-harness` tasks 1.3, 2.1, 3.1–3.2, 5.1.
- [ ] 1.3 Record baseline behavior of `ModelBindingService` with isolated temp store/spy: `resolveForSession` create writes; cross-driver resume throws `MODEL_SWITCH_FORBIDDEN`; `switchModel` rejects runtime/driver change. Files: `dsh-agent-runtime-dock/experiments/1.2/s3-model-binding/cases/baseline.mjs`.

## 2. Plan Prototype (No Writes)

- [ ] 2.1 Implement experiment `planForMigration({ sessionId, targetDriverId, targetRuntimeId, intent, mappingTable })` using existing `RuntimeModelResolver`/model adapters/credential configured flags and `buildModelBinding`-equivalent construction in memory. Files: `dsh-agent-runtime-dock/experiments/1.2/s3-model-binding/plan-spike.mjs`.
- [ ] 2.2 Wrap the binding store in a write spy and assert zero writes for every plan outcome (success and all failures). Files: `dsh-agent-runtime-dock/experiments/1.2/s3-model-binding/run-cases.mjs`.
- [ ] 2.3 Implement and run the five plan cases: (a) compatible same model, (b) target adapter incompatible, (c) no explicit mapping for unsupported model, (d) credential not configured, (e) explicit declared mapping exists. Evidence includes result code, mapping metadata, non-sensitive details, `writeCalls=0`. Files: `dsh-agent-runtime-dock/experiments/1.2/s3-model-binding/cases/plan-cases.mjs`.
- [ ] 2.4 Verify default mapping table is empty and no silent substitution occurs (D2); target model differs only with an explicit `{ from, to, declared:true }` mapping. Files: same cases.

## 3. Session Model Intent Precedence

- [ ] 3.1 Implement `resolveSessionModelIntent(events, binding, currentDefault)` per RFC §4.1 and run cases: latest `model/selection`; fallback `request/header.header.config`; fallback latest effective Binding (1.1.0 external without request/header); fallback DSH default. Files: `dsh-agent-runtime-dock/experiments/1.2/s3-model-binding/intent.mjs`, `cases/intent-cases.mjs`.
- [ ] 3.2 Confirm switching never writes/modifies `model/selection` and that intent is derived from the expected source in each fixture. Evidence: event-log diff before/after plan.

## 4. Commit and Pre-Commit Isolation

- [ ] 4.1 Implement experiment commit path that writes a planned draft only when explicitly called, with `bindingMode:'switched'`, target `driverId`/`runtimeId`, preserving previous records append-only. Files: `dsh-agent-runtime-dock/experiments/1.2/s3-model-binding/commit-spike.mjs`.
- [ ] 4.2 Success case: plan → commit; latest binding is target with `switched`; old binding records remain; 1.1.0 validator accepts target binding and fixture; no Secret fields (`apiKey`/`secret`/`token`) appear. Files: `cases/commit-cases.mjs`.
- [ ] 4.3 Pre-commit failure cases: plan failure; never-called commit; simulated write failure before commit; assert latest effective binding remains source and no target binding exists in log/store. Files: `cases/commit-cases.mjs`.
- [ ] 4.4 Native-fallback compatibility: with an old external binding as latest, verify Native restore path does not read/require the binding store and does not fail with `MODEL_SWITCH_FORBIDDEN`; document the Phase 2 contract implication. Files: `cases/native-fallback.mjs`.

## 5. D5 Native Target Binding Rule

- [ ] 5.1 Inspect the actual runtime registry/model adapters for a legal Native management runtime mapping; record existence/absence with evidence (do not fabricate one). Files: `cases/native-binding.mjs`, report.
- [ ] 5.2 Case D5-A (legal mapping available, injected test mapping): plan returns write with a legal `runtimeId`, commit writes a valid v1 binding, 1.1.0 validator passes. Files: same.
- [ ] 5.3 Case D5-B (no legal mapping, default): plan returns skip with diagnostic `NATIVE_BINDING_MAPPING_UNAVAILABLE`; no Binding record written; no fabricated runtimeId/adapter created; skip recorded in experiment transaction/result metadata. Files: same.
- [ ] 5.4 Assert D5-B does not fall back to the old source driver's binding as if it were Native's. Files: same.

## 6. 1.1.0 Compatibility and Safety

- [ ] 6.1 Run 1.1.0-compatible validation over all produced Link/Binding records and over 1.1.0 fixture records; include negative tests (missing field/secret field). Files: `cases/compat-cases.mjs`.
- [ ] 6.2 Run shared safety assertions: isolated DSH_HOME only, no production path touch, canary Secret/history absent from drafts/records/results, no changes to `src/`. Files: `run-cases.mjs`.
- [ ] 6.3 Add a single command to reproduce all S3 cases and emit a machine-readable pass/fail summary. Files: `run-cases.mjs`, `README.md`.

## 7. Report and Gate

- [ ] 7.1 Write `docs/1.2/spikes/s3-model-binding-report.md` per `docs/1.2/spikes/README.md`: environment, case IDs/results, evidence digests/paths, D5 default branch finding, limitations, go/no-go.
- [ ] 7.2 Gate check: cases 1–5 of RFC §15 S3 all pass; report explicitly marks S3 PASS/FAIL. If FAIL, list blocking issues and proposed contract changes; do not start Phase 2 binding implementation.

## Acceptance Gate (S3 Pass)

- [ ] S3-A1 Planning is side-effect free for all five outcomes (zero store writes).
- [ ] S3-A2 Intent precedence matches RFC §4.1 across all four branches, including 1.1.0 external fixture.
- [ ] S3-A3 No silent model substitution; explicit mapping only and preview-visible mapping metadata.
- [ ] S3-A4 Commit writes target `bindingMode:'switched'`; pre-commit failure leaves source binding effective; Native fallback not blocked by old external binding.
- [ ] S3-A5 D5: write only with legal Native mapping; otherwise skip + diagnostic, no fabricated runtimeId.
- [ ] S3-A6 1.1.0 compatibility oracle passes; no secrets/history leaks; isolated environment only.
- [ ] S3-A7 Report published with reproducible command and GO/NO-GO conclusion.
