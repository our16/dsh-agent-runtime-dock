# S2 Provider Compatibility Spike (1.2)

Scope: lock and verify the boundary between **Native Session History** and the **Provider Request
View** before S3 Request Lifecycle and S4 Native Integration (RFC §7.3 / §15, OpenSpec
`spike-s2-provider-compatibility`).

- Contracts were revised first: `docs/09-1.2-session-runtime-migration-rfc.md` §7.3/§7.4/§15,
  `docs/1.2/execution-plan.md`, `docs/1.2/spikes/README.md`.
- S1 files are consumed read-only (compat adapter rules, restore host, fixtures, production guard).
  The S1 report and S1 experiment evidence are unchanged.
- No production `src/` changes, no official DSH package changes, no monkey patch, no new
  dependencies, no commit/push/publish.
- Report: `docs/1.2/spikes/s2-provider-compatibility-report.md`.

## Reproduce

From `dsh-agent-runtime-dock/`:

```powershell
& 'C:\Program Files\nodejs\node.exe' experiments/1.2/s2-provider-compatibility/run-cases.mjs
```

or with `node` on PATH:

```bash
node experiments/1.2/s2-provider-compatibility/run-cases.mjs
```

Machine-readable output (gitignored `**/logs/`):

- `experiments/1.2/s2-provider-compatibility/logs/s2-summary.json`
- `experiments/1.2/s2-provider-compatibility/logs/s2-summary.sha256`

Exit code `0` for `PASS` or `CONDITIONAL`; `1` for `FAIL`/`BLOCKED`.

## Environment and isolation

- Node `v25.1.0` (win32), DSH packages `0.3.0-rc.5` resolved via `test-support/dsh.mjs`
  (`hasDshPackages()` must be true; otherwise cases report BLOCKED, never fake PASS).
- Each host scenario uses a fresh isolated `DSH_HOME` under `<os-tmp>/dsh-spike-1.2-*/dsh-home`
  via the shared harness; host `dispose()` cleans it and the runner verifies cleanup.
- Provider legality uses the **official** `@deepseek-ai/dsh-llm-deepseek` `DeepSeekAdapter`
  (real serialization + HTTP request + SSE translation) pointed at an isolated loopback
  `127.0.0.1:<ephemeral>` Messages endpoint per case (`provider-mock-endpoint.mjs`). The endpoint
  independently validates wire legality and returns Anthropic-style SSE; it records digests and
  summaries only. No network, no real credential; the adapter receives a synthetic local-only key
  header.
- Real provider smoke runs only when `S2_REAL_SMOKE_API_KEY` is explicitly set (optional
  `S2_REAL_SMOKE_BASE_URL`, `S2_REAL_SMOKE_MODEL`). Never reads `~/.dsh`, DSH profiles, session
  DBs, ambient provider keys or S1 env credentials. Without the variable the two smoke cases are
  `BLOCKED (credential unavailable)`.

## Layout

| File | Purpose |
|---|---|
| `request-seam-s2.mjs` | Hardened per-session request seam, adapter wrapper, `evaluateRequestPreparation`, config parity helpers |
| `provider-mock-endpoint.mjs` | Loopback Messages endpoint emulator + independent wire validator + SSE reply |
| `provider-wire.mjs` | Official DeepSeek adapter wiring, real-host + endpoint helper, direct wire probe |
| `production-guard.mjs` | Read-only production (`src/**`+`client.js`) and expanded official DSH seam digests + scan |
| `run-cases.mjs` | Single runner, safety gates, summary JSON + SHA-256 |
| `cases/fixtures.mjs` | Reused S1 fixtures read-only, target-tool native pair fixture, pure edge message matrices, S2 canaries |
| `cases/case-utils.mjs` | Result envelope, error sanitization, digests/summaries |
| `cases/compat-cases.mjs` | Pure adapter semantics matrix (pairing/downgrade, reasoning, unknown, orphans, order, determinism) |
| `cases/provider-wire-cases.mjs` | Real-host wire cases (Claude/OpenCode/mixed/legacy/complex/target-tool) |
| `cases/edge-cases.mjs` | Direct provider-wire edge probes through official adapter + local endpoint |
| `cases/isolation-cases.mjs` | History non-pollution, per-session isolation, config parity/re-dispatch |
| `cases/fail-closed-cases.mjs` | Fail-closed contract + init/runtime/invalid-output/mutating-adapter real-host cases |
| `cases/real-smoke.mjs` | Real provider smoke (explicit ephemeral credential only) |
| `cases/safety-cases.mjs` | Isolation, canary, append-only, production/official integrity |

## Case matrix (29 cases)

| Case ID | Focus |
|---|---|
| `S2-COMPAT-PAIRING-DOWNGRADE` | Foreign paired tools downgraded with source driver/callId/args/result/status; reasoning/unknown blocks handled |
| `S2-COMPAT-ORPHANS-MALFORMED-DETAIL` | Orphan call/result, consecutive calls, non-JSON args, malformed/empty/reasoning-only at exact positions |
| `S2-COMPAT-REASONING-UNKNOWN-ALL-ROLES` | Reasoning/thinking stripped in user/assistant/tool/reasoning-only; unknown blocks in all roles |
| `S2-COMPAT-ORDER-TURN-BOUNDARY` | Two-turn mixed history position-by-position mapping, no merge/drop |
| `S2-COMPAT-DETERMINISM-PURITY` | Determinism, frozen input immutability, key-order normalization, catalog sensitivity, fast path |
| `S2-PROVIDER-WIRE-CLAUDE/OPENCODE/MIXED/LEGACY/COMPLEX` | Real DSH host + seam + official adapter + endpoint: wire valid, downgraded, history isolated |
| `S2-PROVIDER-WIRE-TARGET-TOOL` | Known target tool pair stays native `tool_use`/`tool_result` and is accepted |
| `S2-PROVIDER-WIRE-EDGE-MIXED` | Foreign + native pair + reasoning + unknown block accepted on wire |
| `S2-PROVIDER-WIRE-EDGE-ORPHAN-MALFORMED` | Orphans/malformed/empty/reasoning-only accepted on wire |
| `S2-PROVIDER-WIRE-EDGE-LONG-TRUNCATION` | Deterministic truncation markers accepted on wire |
| `S2-PROVIDER-WIRE-EDGE-NATIVE-FASTPATH` | Fast path deep-equal clone accepted as native tool pair |
| `S2-HISTORY-NONPOLLUTION` | Append-only prefix, only `session/end-seed` on restore, `deriveMessages()` original, adapted text never persisted |
| `S2-SESSION-ISOLATION` | Two sessions in one host; per-session seams; pass-through untouched; no cross-contamination |
| `S2-CONFIG-CONSISTENCY-REDISPATCH` | Two turns: one adaptation/re-dispatch each, config parity, fresh view per request, no recursion |
| `S2-FAILCLOSED-CONTRACT` | Preparation decision matrix incl. no seam / not ready / init / adapter failures |
| `S2-FAILCLOSED-INIT-FAILURE` | Init failure → `HANDOFF_HISTORY_INCOMPATIBLE`, zero provider requests, no bypass |
| `S2-FAILCLOSED-RUNTIME-THROW` | Adapter throw → fail-closed, zero provider requests |
| `S2-FAILCLOSED-INVALID-OUTPUT` | Adapter output drops a message → rejected fail-closed |
| `S2-FAILCLOSED-MUTATING-ADAPTER` | Adapter tries to mutate frozen outer request → fail-closed |
| `S2-REAL-SMOKE-CLAUDE/OPENCODE` | Real provider smoke only with explicit `S2_REAL_SMOKE_API_KEY`; else BLOCKED |
| `S2-SAFETY-ISOLATION/CANARY/APPEND-ONLY/NO-PRODUCTION-TOUCH` | Safety gates over isolated home, canaries, append-only and digests |

## Evidence rules

- Evidence records only digests, counts, boolean assertions and stat summaries; no raw history
  text, no canary values, no credentials.
- The runner scans all case results and the final summary with `assertNoSecretsOrHistory`, compares
  production/official DSH digests before/after, checks production source/exports for experiment
  references, validates temp root handling, and requires temp home cleanup.
- See the S2 report for the latest run matrix, summary digest, real smoke outcome and next-stage
  conclusion.
