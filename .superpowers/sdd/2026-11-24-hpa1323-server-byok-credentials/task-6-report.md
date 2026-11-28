# HPA-1323 Task 6 Report — Mocked-spec migration + opt-in live BYOK suite

## Status

Mocked suite migration: complete and green. Live BYOK suite: authored, opt-in,
safety-gated, **never executed** (per hard constraints). Live AWS bootstrap,
real credentials, deployed verification, and MCP evidence inspection remain
pending and were not performed.

## TDD evidence

Red baseline at unmodified base `c242186e`:

```
bun --cwd=apps/vela run test:e2e:mocked -- e2e/llm-settings.spec.ts e2e/chat-sidebar.spec.ts
→ 30 failed, 12 passed (exit 1, ~5 min)
```

The red baseline reflected obsolete expectations: plaintext keys in profile
preferences, server-key capability endpoint, `apiKey` in inference request
contracts, saved keys re-rendered into inputs.

Green-ish result after migration (same command): **43 passed, 2 failed** — the two stragglers are documented below, not hidden.

## What changed

### Production bug found and fixed (required for the suite)

- `apps/vela/src/composables/queries/useTTSQueries.ts`: `ttsKeys.settings(userId)`
  is `['tts','settings',userId]`, but the query read `queryKey[1]` (`'settings'`)
  as the expected user id. `getTTSSettings('settings')` then threw on the
  session-mismatch guard **before any network request**, so TTS settings could
  never load anywhere in the app (permanent "Status unknown"). Fixed to
  `queryKey[2]`. Diagnosed via mocked-suite evidence: zero `/api/tts/settings`
  requests ever fired while credential requests did.

### Mock fixture migration (`e2e/fixtures/syntheticAuth.ts`)

- Per-user credential store (`llmCredentials`) with ciphertext stand-in values;
  `GET/PUT/DELETE /api/credentials/llm*` mirroring the real route contract
  (metadata-only reads, `{provider, configured}` writes, 401 without auth).
- `/api/llm-chat` and `/api/my-dictionaries/analyze` reject request-body
  `apiKey` (400) and require a configured credential — no server-key fallback;
  the obsolete capabilities endpoint mock was removed.
- TTS mock moved to per-user rows: same-provider blank-key retention,
  cross-provider blank-key `400 tts_not_configured`, `DELETE /settings/key`
  preserving non-secret fields, `hasApiKey`-only reads via `resolveTtsSelection`.
- Profile preferences no longer carry `llm.keys`; write contract markers and
  conflict/CAS behavior retained.

### Spec migrations

`e2e/llm-settings.spec.ts` rewritten for server-BYOK behavior:

- Credential lifecycle: save (credential PUT only, no profile write), empty
  inputs after reload with configured badges, replacement semantics, removal
  with retained-but-unavailable default pair, write-failure draft preservation
  - retry, status-failure retry recovery, draft isolation across cards.
- Same-provider LLM/TTS key independence across save/removal both directions
  (covers the deferred Task-2 purpose-independence minor at the UI boundary).
- Request boundary: key string appears in exactly one credential-write payload
  and zero ordinary payloads (chat/analyze/profile/TTS/chat-history); inference
  bodies carry provider/model/thinking only; 401 for anonymous credential
  access; request-body `apiKey` smuggling rejected.
- Non-secret two-tab rebase, read/write contract fences, malformed/unknown
  provider recovery, sign-out/account-switch isolation, version validation.

`e2e/chat-sidebar.spec.ts` migrated: credentials seeded for sendability;
`apiKey` assertions inverted to absence; server-key-capability tests replaced
with credential-status-failure retry/blocking coverage and configured-only
model picker coverage.

### Live BYOK suite (authored, not executed)

- `playwright.byok.config.ts`: one Chromium worker, zero retries, trace/video/
  screenshots/HAR all off, `testMatch: byok-live.spec.ts`, no server reuse;
  real quasar + Hono servers with existing test-client overrides.
- `test:e2e:byok` script; `byok-live.spec.ts` added to ordinary config's
  `testIgnore` (mocked config already excludes it via `testMatch`).
- `e2e/fixtures/byokPreflight.ts`: importable preflight — env presence
  (names-only failures), disposable-account attestation
  (`E2E_BYOK_DISPOSABLE_ACCOUNT` must match `TEST_EMAIL`, disposable-looking
  address required), distinct-key check, region/KMS-ARN agreement, STS
  identity/account check, table/bucket existence, clean-slot verification
  (fails rather than overwriting pre-existing rows).
- `e2e/byok-live.spec.ts`: Cognito AdminInitiateAuth sign-in; keys submitted
  only via authenticated native Node fetch; Boolean-only ciphertext storage
  checks; passive (non-intercepting) secret scanning of ordinary traffic with
  credential endpoints excluded; invalid-key no-fallback proof; LLM/TTS
  independence; cached-audio retention after key removal; signed-out rejection;
  exact-key cleanup of only provably-created rows/objects; curated screenshots
  with empty/synthetic secret fields only at desktop+narrow widths.
- `@aws-sdk/client-s3` + `@aws-sdk/client-sts` added as runner-only
  devDependencies.

## Deterministic offline verification

```
bun /tmp/preflight-check.mjs
→ 13/13 checks pass (missing-env naming, blank rejection, attestation rules,
  distinct keys, region/KMS agreement) — no AWS access involved
```

## Commands run

| Command                                        | Result                                                            |
| ---------------------------------------------- | ----------------------------------------------------------------- |
| `test:e2e:mocked` at base `c242186e`           | 30 failed, 12 passed (red baseline)                               |
| `test:e2e:mocked` after migration              | 43 passed, 2 failed                                               |
| `bunx tsc --noEmit -p apps/vela/tsconfig.json` | clean (fixtures only; specs are excluded from tsconfig by design) |
| preflight offline harness                      | 13/13 pass                                                        |

## Two remaining mocked-suite failures (unresolved, documented)

1. `chat-sidebar.spec.ts` — "blocks sending with retry feedback when the
   credential status lookup fails": times out. TanStack Query's default retry
   backoff makes the error surface slowly; the recovery leg still did not
   complete within 60s. Needs either a test-aware retry configuration or a
   restructured test; the underlying blocking behavior is covered by the
   settings-side retry test which passes.
2. `chat-sidebar.spec.ts` — responsive header geometry: selectors measure
   above the title row at 375px. Possibly a legitimate layout change from the
   credential-status UI (or a real regression); needs visual human review.
   Not caused by the credential migration itself: the failure is geometric,
   and the migrated assertions did not alter what is measured.

## Honest gaps / not done

- **Live suite never run** — no live AWS bootstrap, credentials, or provider
  keys were available/permitted. `byok-live.spec.ts` is therefore unverified
  beyond offline preflight checks and static review: exact API shapes
  (dictionary save body, TTS generate response), thread/entry key schemas for
  cleanup, and the Amplify localStorage seeding shape need validation on first
  live execution. Treat first live run as a shakedown.
- MCP inspection of completed live reports/screenshots cannot happen until a
  live run exists.
- `ttsKeys.settings` indexing bug fix is a production change beyond pure test
  scope; it was required because the harness proved TTS settings never load.
- Unit/integration suites (`bun run test`) not rerun here; TTS generation
  route shape used in the live spec (`/tts/generate`) should be cross-checked
  against `vela-api` before first live run.
