## 1. Documentation Contracts First (No Production Code)

- [x] 1.1 Revise RFC §7.3: Provider Request View vs Native Session History separation, fail-closed flow and prohibited bypasses, clarified "roles preserved" wording, public `llm/stream` re-dispatch trade-off, Native Restore `session/end-seed` and first-turn `reason=initial` behaviors. Files: `docs/09-1.2-session-runtime-migration-rfc.md`.
- [x] 1.2 Revise RFC §15 and `docs/1.2/execution-plan.md`, `docs/1.2/spikes/README.md`: re-sequence S2 Provider Compatibility → S3 Request Lifecycle → S4 Native Integration; keep S2-H/S3-MB/S4-T legacy gates labeled. Files: same + `docs/1.2/execution-plan.md`, `docs/1.2/spikes/README.md`.
- [x] 1.3 Add OpenSpec change `openspec/changes/spike-s2-provider-compatibility/` (proposal, design, tasks, spec, README, `.openspec.yaml`) and mark `spike-s2-external-handoff-injection` as deferred S2-H. Files: `openspec/changes/**`.

## 2. S2 Harness, Fixtures and Hardened Seam

- [x] 2.1 Create S2 experiment README with scope, case matrix, reproduction command and environment notes. Files: `dsh-agent-runtime-dock/experiments/1.2/s2-provider-compatibility/README.md`.
- [x] 2.2 Build S2 production/official-DSH read-only digest guard covering adapter/serialize/translate/transport/sse/messages-api in addition to S1 seam files. Files: `.../s2-provider-compatibility/production-guard.mjs`.
- [x] 2.3 Build S2 fixtures: reuse S1 fixtures read-only; add target-tool native pair fixture and pure edge-case message factories (orphans, consecutive calls, malformed/empty, reasoning-only, non-JSON args, unknown blocks). Files: `.../cases/fixtures.mjs`.
- [x] 2.4 Implement hardened fail-closed request seam reusing S1 `inspectAndAdapt` rules read-only: init validation, failed-state listener, runtime throw/invalid-shape handling, per-session filter, recursion guard, config-parity assertion, safe metadata state. Files: `.../request-seam-s2.mjs`.
- [x] 2.5 Implement contract-level preparation evaluation (`evaluateRequestPreparation`) with `HANDOFF_HISTORY_INCOMPATIBLE` fail-closed. Files: `.../request-seam-s2.mjs`, `.../cases/fail-closed-cases.mjs`.

## 3. Official Provider Wire Legality (Local Isolated Endpoint)

- [x] 3.1 Implement loopback Messages endpoint emulator with independent wire validation and Anthropic-style SSE responses accepted by official `DeepSeekAdapter`/`translate.ts`; record digests/counts only. Files: `.../provider-mock-endpoint.mjs`.
- [x] 3.2 Real-host provider-wire cases: Claude, OpenCode, mixed, complex histories restored on real DSH host + hardened seam + official `DeepSeekAdapter` + local endpoint; assert turn completes, wire valid, no reasoning/unknown/foreign tool blocks, adapted historical text present, reply appended. Files: `.../cases/provider-wire-cases.mjs`.
- [x] 3.3 Real-host native tool pair case: target tool pair preserved as native `tool_use`/`tool_result` in provider wire and accepted. Files: `.../cases/provider-wire-cases.mjs`.
- [x] 3.4 Direct provider-wire edge probes (pure adapted messages → official adapter → local endpoint): orphans, malformed/empty/reasoning-only, unknown blocks, consecutive calls, non-JSON args; provider accepts and wire contains expected blocks. Files: `.../cases/edge-cases.mjs`.

## 4. Adapter Semantics Matrix

- [x] 4.1 Tool pairing/downgrade case: known native pair preserved, foreign pairs downgraded with source driver/callId/args/result/status, no `tool-call`/`tool` remnants for foreign pairs. Files: `.../cases/compat-cases.mjs`.
- [x] 4.2 Reasoning exclusion, unknown blocks, malformed/empty messages, orphans, consecutive calls, non-JSON args cases. Files: `.../cases/compat-cases.mjs`.
- [x] 4.3 Order/semantics/turn-boundary and determinism/immutability cases (`messagesOut === messagesIn`, same order, input deep-frozen unchanged, repeated runs deep-equal). Files: `.../cases/compat-cases.mjs`.

## 5. Isolation, Config Consistency and Fail-Closed

- [x] 5.1 History non-pollution case: DSH log prefix unchanged/append-only, `deriveMessages()` unchanged, adapted text/placeholder not persisted, original reasoning/unknown retained in durable view. Files: `.../cases/isolation-cases.mjs`.
- [x] 5.2 Per-session isolation case: two incompatible sessions in one host with separate seams, sequential turns; no cross-session adaptation/contamination; non-target session untouched. Files: `.../cases/isolation-cases.mjs`.
- [x] 5.3 Config consistency / re-dispatch case: outer vs adapted vs provider request config parity (`provider/model/sessionId/system/tools`), only `messages` differs; one adaptation/re-dispatch per loop request; no recursion. Files: `.../cases/isolation-cases.mjs`.
- [x] 5.4 Fail-closed cases: no seam, adapter init failure, adapter runtime throw, invalid adapter result — `HANDOFF_HISTORY_INCOMPATIBLE`, zero provider requests, raw history never sent. Files: `.../cases/fail-closed-cases.mjs`.

## 6. Real Provider Smoke (Explicit Ephemeral Credential Only)

- [x] 6.1 Implement Claude→Native and OpenCode→Native real smoke using only `S2_REAL_SMOKE_API_KEY` (optional base URL/model), isolated host, hardened seam, official adapter; record model/request/response summary/token usage/cleanup, never key or sensitive content. Files: `.../cases/real-smoke.mjs`.
- [x] 6.2 When credential unavailable: return `BLOCKED (credential unavailable)` honestly; no production credential reads; gate `CONDITIONAL`.

## 7. Safety, Runner, Report and Gate

- [x] 7.1 Safety cases: canary self-test/detection, append-only assertion self-test, production/official digest guard, no production touch, temporary home cleanup. Files: `.../cases/safety-cases.mjs`.
- [x] 7.2 Single reproducible runner printing PASS/FAIL/BLOCKED matrix and writing gitignored `logs/s2-summary.json` + `.sha256`, with final canary and digest gates. Files: `.../run-cases.mjs`.
- [x] 7.3 Run the full S2 suite; capture command, environment, summary digest, case results and gates. Files: `logs/s2-summary.json` (gitignored), report.
- [x] 7.4 Publish `docs/1.2/spikes/s2-provider-compatibility-report.md` with PASS/FAIL/BLOCKED matrix, real smoke result, Request View isolation/security evidence, RFC/OpenSpec revision list, S3/S4 risks/dependencies, and explicit next-stage conclusion.

## Acceptance Gate (S2 Provider Compatibility)

- [x] S2-A1 Provider legality verified through official DeepSeek adapter serialization + isolated local Messages endpoint (real host continuations + edge probes).
- [x] S2-A2 Tool pair/downgrade semantics verified (native pair retained, foreign/orphan/consecutive/non-JSON downgraded, no dropped messages).
- [x] S2-A3 Reasoning/thinking excluded; unknown blocks, malformed/empty/reasoning-only messages preserved as text placeholders and accepted by provider.
- [x] S2-A4 Semantic content, ordering, and turn boundaries preserved (`messagesOut === messagesIn`).
- [x] S2-A5 Request View does not pollute Native Session History (append-only, unchanged prefix/`deriveMessages()`, no adapted text persisted).
- [x] S2-A6 Per-session isolation and outer/inner model/config consistency verified; no recursion.
- [x] S2-A7 Fail-closed on no seam / adapter init failure / adapter throw / invalid output → `HANDOFF_HISTORY_INCOMPATIBLE`, zero provider requests.
- [x] S2-A8 Real provider smoke passed with explicit ephemeral credential, or honestly `BLOCKED (credential unavailable)` with gate `CONDITIONAL`.
- [x] S2-A9 Safety gates pass (isolated home, no production/official package changes, no canary/secret leaks, cleaned temp home); report published with reproducible command and explicit conclusion.
